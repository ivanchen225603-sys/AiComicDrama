import io
import json
from urllib.parse import urlsplit

import pytest

from comicdrama.app import _build_service
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.providers.comfyui import ComfyUIProvider
from comicdrama.sample_media import sample_image_bytes


@pytest.fixture
def service(tmp_path):
    opts = {}
    for mode in ("t2i", "i2i", "i2v"):
        path = tmp_path / (mode + ".json")
        graph = {
            "1": {"inputs": {"text": "$prompt", "seed": "$seed", "seconds": "$duration"}},
            "9": {"inputs": {"samples": ["1", 0]}},
        }
        if mode != "t2i":
            graph["2"] = {"inputs": {"image": "$image"}}
        path.write_text(json.dumps({"prompt": graph, "output_node": "9"}))
        opts["drama_comfyui_" + mode + "_workflow"] = str(path)
    settings = Settings(
        _env_file=None,
        data_dir=tmp_path,
        drama_provider="selfhosted",
        drama_comfyui_url="http://comfy.test",
        **opts,
    )
    svc = _build_service(settings, frozenset())
    svc.store.install()
    yield svc
    svc.store.close()


@pytest.mark.parametrize("mode", ["t2i", "i2i", "i2v"])
def test_comfy_native_http_contract_and_storage(service, monkeypatch, mode, tmp_path):
    service.credentials.save(
        "local", {"llm_base_url": "http://text.test/v1", "llm_api_key": "test", "llm_model": "r1"}
    )
    provider = service.provider_for("local")
    assert isinstance(provider.media, ComfyUIProvider) and provider.media is service.provider.media
    assert provider.channels["text"] == "llm" and provider.channels["keyframe"] == "comfyui"
    image = sample_image_bytes("anchor", width=80, height=120)
    output = b"\0\0\0\x18ftypisom" if mode == "i2v" else image
    file = {"filename": "output 1", "subfolder": "", "type": "output"}
    paths = []

    def respond(req, timeout):
        path = urlsplit(req.full_url).path
        paths.append(path)
        if path == "/upload/image":
            assert image in req.data and b'name="image"' in req.data
            payload = {"name": "frame.png", "subfolder": "input-dir"}
        elif path == "/prompt":
            graph = json.loads(req.data)["prompt"]
            assert graph["1"]["inputs"]["seed"] == 7
            assert "收信" in graph["1"]["inputs"]["text"] and graph["1"]["inputs"]["seconds"] == 5
            if mode != "t2i":
                assert graph["2"]["inputs"]["image"] == "input-dir/frame.png"
            payload = {"prompt_id": "work"}
        elif path == "/history/work":
            payload = {
                "work": {
                    "status": {"status_str": "success"},
                    "outputs": {"9": {"gifs" if mode == "i2v" else "images": [file]}},
                }
            }
        else:
            assert path == "/view" and "filename=output+1" in req.full_url
            return io.BytesIO(output)
        return io.BytesIO(json.dumps(payload).encode())

    monkeypatch.setattr(service.provider.media._opener, "open", respond)
    shot = {"id": "s1", "prompt": "收信", "dur": 5, "seed": 7}
    packet = (
        provider.image_to_video(shot, "9:16", owner="local", first_frame=image)
        if mode == "i2v"
        else provider.keyframe(shot, owner="local", first_frame=image if mode == "i2i" else None)
    )
    assert paths == (["/upload/image"] if mode != "t2i" else []) + [
        "/prompt",
        "/history/work",
        "/view",
    ]
    url = packet["payload"]["video_url" if mode == "i2v" else "image_url"]
    assert service.media_store.path_for_url("local", url).read_bytes() == output
    assert packet["provider"] == "comfyui" and packet["payload"]["seed"] == 7
    row = json.loads(
        (tmp_path / "generation/local/generation-metrics.json").read_text(encoding="utf8")
    )["runs"][-1]
    assert (row["shot_id"], row["seed"], row["prompt_id"]) == ("s1", 7, "work")
    assert row["stage"] == ("video" if mode == "i2v" else "keyframe")


def test_missing_frame_and_missing_workflow_fail_before_submit(service, monkeypatch):
    def no_http(*a, **kw):
        pytest.fail("unexpected HTTP request")

    monkeypatch.setattr(service.provider.media._opener, "open", no_http)
    with pytest.raises(AppError, match="首帧"):
        service.provider.image_to_video({}, "16:9", owner="local")
    service.provider.media.workflows["t2i"] = ""
    with pytest.raises(AppError, match="工作流"):
        service.provider.keyframe({}, owner="local")


@pytest.mark.parametrize("reply,expected", [(b"not JSON", "JSON 对象"), (b"{}", "任务编号")])
def test_invalid_submit_response_does_not_resubmit(service, monkeypatch, reply, expected):
    paths = []

    def respond(req, timeout):
        paths.append(urlsplit(req.full_url).path)
        return io.BytesIO(reply)

    monkeypatch.setattr(service.provider.media._opener, "open", respond)
    with pytest.raises(AppError, match=expected):
        service.provider.keyframe({"prompt": "信"}, owner="local")
    assert paths == ["/prompt"]


def test_tasks_use_stage_seed_and_keep_project_provenance(service):
    shot = {"id": "s1", "refs": [], "keyframe_seed": 0, "video_seed": 12345}
    project = {"id": "p1", "shots": [shot], "assets": {}}
    for kind, expected in (("keyframe", 0), ("video", 12345)):
        task = {"shotId": "s1", "projectId": "p1", "kind": kind}
        req, *_ = service._keyframe_request(
            service, {"owner": "local"}, {"projects": [project]}, task
        )
        assert req["seed"] == expected and req["project_id"] == "p1"
        task["seed"] = 7
        req, *_ = service._keyframe_request(
            service, {"owner": "local"}, {"projects": [project]}, task
        )
        assert req["seed"] == 7


def test_unseeded_comfy_task_keeps_seed_across_worker_retry(service):
    project = {"id": "p", "shots": [{"id": "s", "refs": []}], "assets": {}}
    task = {"id": "T-101", "sourceProvider": "comfyui", "projectId": "p", "shotId": "s"}

    def submit():
        req, *_ = service._keyframe_request(
            service, {"owner": "local"}, {"projects": [project]}, task
        )
        return req["seed"]

    first = submit()
    assert type(first) is int and first == submit()
    task["id"] = "T-102"
    assert first != submit()


@pytest.mark.parametrize("failure", ["lost-history", "malformed-history", "lost-post-reply"])
async def test_candidate_reconnect_uses_original_prompt_and_reserve(
    service, monkeypatch, tmp_path, failure
):
    # Local transport stub: count every POST, simulate a tunnel drop, then open a fresh service.
    known = failure != "lost-post-reply"
    calls = []
    first = True

    def http(self, path, **kwargs):
        nonlocal first
        calls.append(path)
        if path == "/upload/image":
            return b'{"name":"keyframe.png"}'
        if path == "/prompt":
            if not known:
                raise AppError("drama_generation_held", "lost reply", 502)
            return b'{"prompt_id":"original-job"}'
        if path == "/history/original-job":
            if first:
                first = False
                if failure == "malformed-history":
                    return b'{"original-job":{"outputs":null}}'
                raise AppError("drama_generation_held", "lost connection", 502)
            return json.dumps(
                {
                    "original-job": {
                        "outputs": {
                            "9": {"videos": [{"filename": "original.mp4", "type": "output"}]}
                        }
                    }
                }
            ).encode()
        if path.startswith("/view?"):
            return bytes.fromhex("000000186674797069736f6d")
        raise AssertionError(path)

    monkeypatch.setattr(ComfyUIProvider, "_http", http)
    doc = await service.export_doc("local")
    proj = doc["projects"][0]
    shot = proj["shots"][0]
    sid = shot["id"]
    shot["imageUrl"] = service.media_store.store(
        "local", "image", sample_image_bytes("key", width=64, height=64)
    )["url"]
    shot["videoUrl"] = service.media_store.store(
        "local", "video", bytes.fromhex("000000186674797069736f6d")
    )["url"]
    old = shot["videoUrl"]
    service.store.import_doc("local", doc)

    async def run(svc, name, *args):
        return await svc.action("local", name, list(args), proj["id"], None)

    options = {
        "mode": "candidate",
        "seed": "18446744073709551615",
        "prompt": "保持右手稳定",
        "token": "one-click",
        "current": old,
    }
    before = (await service.state("local"))["ledger"]["balance"]
    queued = await run(service, "submitVideoTasks", [sid], options)
    tid = queued["state"]["tasks"][-1]["id"]
    repeat = await run(service, "submitVideoTasks", [sid], options)
    assert repeat["result"]["existing"] == tid and len(repeat["state"]["tasks"]) == len(
        queued["state"]["tasks"]
    )
    held = await run(service, "tick")
    assert held["state"]["tasks"][-1]["state"] == "held"
    assert calls.count("/prompt") == 1
    settings = Settings(
        _env_file=None,
        data_dir=tmp_path,
        drama_provider="selfhosted",
        drama_comfyui_url="http://comfy.test",
        drama_autopump=False,
    )
    reopened = _build_service(settings, frozenset())
    reopened.store.install()
    try:
        with pytest.raises(AppError):
            await reopened.action("other", "retryTask", [tid], None, None)
        if not known:
            with pytest.raises(AppError, match="任务号"):
                await run(reopened, "retryTask", tid)
            assert calls.count("/prompt") == 1
            assert (await reopened.state("local"))["ledger"]["frozen"] == held["state"]["ledger"][
                "frozen"
            ]
            return
        assert held["state"]["tasks"][-1]["upstreamTaskId"] == "original-job"
        await run(reopened, "retryTask", tid)
        with pytest.raises(AppError, match="已提交"):
            await run(reopened, "cancelTask", tid)
        result = await run(reopened, "tick")
        state = result["state"]
        t = state["tasks"][-1]
        current = state["projects"][0]["shots"][0]
        assert t["settled"] and t["picked"] is None
        assert current["videoUrl"] == old and calls.count("/prompt") == 1
        candidate = next(v for v in current["videoTakes"] if v["url"] != old)
        assert candidate["seed"] == options["seed"] and candidate["job"] == "original-job"
        assert candidate["prompt"] == options["prompt"] and candidate["frame"] == shot["imageUrl"]
        assert state["ledger"]["balance"] == before - t["cost"] and state["ledger"]["frozen"] == 0
        decide = {
            "action": "adopt",
            "url": candidate["url"],
            "reason": "手腕更稳定",
            "current": old,
        }
        picked = await run(reopened, "decideVideoTake", sid, decide)
        assert picked["state"]["projects"][0]["shots"][0]["videoUrl"] == candidate["url"]
        with pytest.raises(AppError, match="采用版已变化"):
            await run(reopened, "decideVideoTake", sid, decide)
        reverted = await run(
            reopened,
            "decideVideoTake",
            sid,
            dict(decide, action="undo", current=candidate["url"], url=old),
        )
        assert reverted["state"]["projects"][0]["shots"][0]["videoUrl"] == old
        assert reverted["state"]["ledger"] == state["ledger"]
        assert len([p for p in calls if p.startswith("/view?")]) == 1
    finally:
        reopened.store.close()
