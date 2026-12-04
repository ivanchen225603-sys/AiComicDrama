import io
import json
import sys
import time
import urllib.error
from contextlib import nullcontext
from threading import Thread
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest
from websockets.sync.server import serve

from comicdrama.app import _build_service
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.media_store import DramaMediaStore
from comicdrama.providers import comfyui
from comicdrama.providers.comfy_progress import PromptProgress, progress_socket
from comicdrama.providers.comfyui import ComfyUIProvider
from comicdrama.providers.remote import RemoteDramaConfig
from comicdrama.sample_media import sample_image_bytes
from scripts import smoke_comfyui_sample


@pytest.mark.parametrize(
    ("profile", "dotenv_timeout", "env_timeout", "expected"),
    [
        (None, None, None, 600),
        ("wan22_5b", None, None, 600),
        ("wan22_14b_fp8", None, None, 3600),
        ("wan22_14b_fp8", 600, None, 600),
        ("wan22_14b_fp8", 1800, 1500, 1500),
        ("wan22_5b", None, 120, 120),
    ],
)
async def test_effective_video_timeout_matches_app_and_smoke_cli(
    tmp_path, monkeypatch, profile, dotenv_timeout, env_timeout, expected
):
    lines = ["COMIC_DRAMA_PROVIDER=selfhosted", "COMFYUI_BASE_URL=http://127.0.0.1:9"]
    key = "COMIC_DRAMA_COMFYUI_VIDEO_TIMEOUT"
    if profile:
        lines.append(f"COMFYUI_VIDEO_PROFILE={profile}")
    if dotenv_timeout is not None:
        lines.append(f"{key}={dotenv_timeout}")
    if env_timeout is not None:
        monkeypatch.setenv(key, str(env_timeout))
    dotenv = tmp_path / "studio.env"
    dotenv.write_text("\n".join(lines), encoding="utf-8")
    settings = Settings(_env_file=dotenv, data_dir=tmp_path / "data")
    assert settings.drama_comfyui_video_timeout == expected
    svc = _build_service(settings, frozenset())
    svc.store.install()
    try:
        provider = svc.provider_for("local").media
        assert provider.video_timeout == expected
        assert svc.in_flight_seconds >= 2 * expected
        assert (await svc.config("local"))["comfyui_video_timeout_seconds"] == expected
        if dotenv_timeout is None and env_timeout is None:
            direct = ComfyUIProvider(
                provider.cfg,
                svc.media_store,
                provider.base_url,
                video_profile=provider.video_profile,
            )
            assert direct.video_timeout == expected
    finally:
        svc.store.close()
    # Capture the real CLI's constructed adapter before its first request.
    observed = []
    monkeypatch.setattr(
        smoke_comfyui_sample, "smoke", lambda adapter, *_: observed.append(adapter.video_timeout)
    )
    monkeypatch.setattr(
        sys, "argv", ["smoke_comfyui_sample.py", "--stage", "health", "--env-file", str(dotenv)]
    )
    assert smoke_comfyui_sample.main() == 0 and observed == [expected]


def test_long_14b_sample_keeps_polling_one_job_at_twenty_minutes(service, monkeypatch):
    default = service.provider_for("local").media
    provider = ComfyUIProvider(
        default.cfg, service.media_store, default.base_url, video_profile="wan22_14b_fp8"
    )
    now = 0.0

    def advance(seconds):
        nonlocal now
        now += seconds

    clock = SimpleNamespace(monotonic=lambda: now, sleep=advance)
    monkeypatch.setattr(comfyui, "time", clock)
    history = {"known-job": {"status": {"completed": True}}}

    def local_history(path, **kwargs):
        assert path == "/history/known-job"
        return json.dumps(history if now >= 1260 else {}).encode()

    monkeypatch.setattr(provider, "_http", local_history)
    monkeypatch.setattr(
        provider, "_job_output", lambda record, *args: {"result": "clip"} if record else None
    )
    assert provider._wait_for_output("known-job", "9", "i2v", "local") == {"result": "clip"}
    assert 1260 <= now < 3600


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


def _role_job(state, task_id):
    charge = next(c for c in state["charges"] if c["id"] == task_id)
    return charge, charge["result"]["assetGeneration"]


async def _advance_role_jobs(service):
    for task_id, job in service._plan_asset_steps("local"):
        await service._run_asset_step("local", task_id, job)


def _role_clock(now):
    return SimpleNamespace(time=lambda: now, localtime=time.localtime, strftime=time.strftime)


def test_two_expert_progress_combines_steps_and_ignores_other_jobs():
    updates = []
    tracker = PromptProgress(None, "ours", {"9": [0, 15, 40], "16": [15, 25, 40]}, updates.append)

    def event(job, node, value, total):
        tracker.update(
            {
                "type": "progress",
                "data": {"prompt_id": job, "node": node, "value": value, "max": total},
            }
        )

    event("other", "9", 10, 15)
    event("ours", "9", 15, 15)
    event("ours", "16", 1, 25)
    event("ours", "9", 4, 15)
    event("ours", "16", 25, 25)
    assert [(row["step"], row["total"]) for row in updates] == [(15, 40), (16, 40), (40, 40)]


def test_progress_websocket_uses_the_configured_base_path():
    requests = []
    updates = []

    def handler(ws):
        requests.append(ws.request.path)
        ws.send(b"binary image")
        ws.send("not JSON")
        ws.send(json.dumps({"type": "execution_start", "data": {"prompt_id": "ours"}}))
        ws.send(
            json.dumps(
                {
                    "type": "progress",
                    "data": {
                        "prompt_id": "ours",
                        "node": "9",
                        "value": 1,
                        "max": 4,
                    },
                }
            )
        )

    with serve(handler, "127.0.0.1", 0) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        host, port = server.socket.getsockname()
        try:
            with progress_socket(f"http://{host}:{port}/comfyui", "client-test") as socket:
                assert socket is not None
                tracker = PromptProgress(socket, "ours", {"9": [0, 4, 4]}, updates.append)
                for _ in range(4):
                    assert tracker.read(1)
        finally:
            server.shutdown()
            worker.join(timeout=2)
    assert requests == ["/comfyui/ws?clientId=client-test"]
    assert updates == [{"stage": "running"}, {"stage": "sampling", "step": 1, "total": 4}]


@pytest.mark.parametrize("outcome", ["success", "failed", "wrong-job"])
async def test_keyframe_progress_and_frozen_points_after_disconnect(service, monkeypatch, outcome):
    owner = "local"
    provider = service.provider_for(owner).media
    provider.cfg = SimpleNamespace(media_timeout=2, poll_seconds=0.03)
    original = {}
    posts = 0
    reads = 0
    steady = False
    output = sample_image_bytes("recovered", width=64, height=64)
    reported = []

    def read_events():
        yield json.dumps(
            {
                "type": "progress",
                "data": {
                    "prompt_id": "original-frame",
                    "node": "2",
                    "value": 4,
                    "max": 8,
                },
            }
        )
        reported.append(service.store.state(owner)["tasks"][-1]["remoteProgress"])
        raise OSError("WebSocket disconnected")

    events = iter(read_events())
    socket = SimpleNamespace(recv=lambda **__: next(events))
    monkeypatch.setattr(comfyui, "progress_socket", lambda *args: nullcontext(socket))

    def upstream(path, **kwargs):
        nonlocal posts, reads
        if path == "/prompt":
            posts += 1
            original.update(json.loads(kwargs["data"]))
            assert original["client_id"] == original["extra_data"]["comicdrama_attempt"]
            return b'{"prompt_id":"original-frame"}'
        if path == "/queue":
            return b'{"queue_running":[],"queue_pending":[]}'
        if path == "/history/original-frame":
            reads += 1
            if not steady:
                if reads == 1:
                    return b"{}"
                raise AppError(
                    "drama_generation_held", "local test disconnect", 502, retryable=True
                )
            marker = {} if outcome == "wrong-job" else original["extra_data"]
            return json.dumps(
                {
                    "original-frame": {
                        "prompt": [0, "original-frame", {}, marker],
                        "status": {"status_str": "error" if outcome == "failed" else "success"},
                        "outputs": {"9": {"images": [{"filename": "frame.png", "type": "output"}]}},
                    }
                }
            ).encode()
        assert path.startswith("/view?") and outcome == "success"
        return output

    monkeypatch.setattr(provider, "_http", upstream)
    before = await service.state(owner)
    project = before["projects"][0]
    shot = project["shots"][0]
    queued = await service.action(owner, "submitTasks", [[shot["id"]]], project["id"])
    task = queued["state"]["tasks"][-1]
    held = (await service.action(owner, "tick", [], project["id"]))["state"]
    assert reported == [{"stage": "node", "node": "2", "step": 4, "total": 8}]
    assert held["tasks"][-1]["state"] == "held" and held["tasks"][-1]["canRecover"]
    assert held["ledger"]["frozen"] == before["ledger"]["frozen"] + task["reserve"]
    assert reads == 4 and posts == 1

    steady = True
    provider.base_url = "http://new-tunnel.test"
    await service.action(owner, "retryTask", [task["id"]], project["id"])
    checked = (await service.action(owner, "tick", [], project["id"]))["state"]
    current = checked["tasks"][-1]
    if outcome == "wrong-job":
        assert current["state"] == "held"
        assert checked["ledger"]["frozen"] == held["ledger"]["frozen"]
        checked = (
            await service.action(
                owner, "releaseHeld", [task["id"], "已和远端核实未执行"], project["id"]
            )
        )["state"]
        with pytest.raises(AppError, match="只有 held"):
            await service.action(owner, "releaseHeld", [task["id"], "再次点击"], project["id"])
    elif outcome == "failed":
        assert current["state"] == "failed" and current["reserve"] == 0
    else:
        assert current["state"] == "succeeded" and current["settled"]
        url = checked["projects"][0]["shots"][0]["imageUrl"]
        assert service.media_store.path_for_url(owner, url).read_bytes() == output
        with pytest.raises(AppError, match="只有失败或待复核"):
            await service.action(owner, "retryTask", [task["id"]], project["id"])
    assert posts == 1 and checked["ledger"]["frozen"] == before["ledger"]["frozen"]
    charge = task["cost"] if outcome == "success" else 0
    assert checked["ledger"]["balance"] == before["ledger"]["balance"] - charge


@pytest.mark.parametrize("purpose", ["back", "sheet"])
async def test_character_view_and_sheet_send_new_composition(service, monkeypatch, purpose):
    owner = "local"
    initial = await service.state(owner)
    role = initial["projects"][0]["assets"]["characters"][0]
    image = sample_image_bytes("reference", width=64, height=64)
    await service.upload(
        owner, "reference", "base.png", image, asset_type="characters", asset_name=role["name"]
    )
    state = await service.state(owner)
    current = state["projects"][0]["assets"]["characters"][0]["imageUrl"]
    prompt = "【人物】\n穿白色缎面婚纱，平视镜头。\n\n【构图】\n正面半身，眼睛看向相机。"
    await service.action(owner, "updateAsset", ["characters", role["id"], {"prompt": prompt}])
    await service.action(owner, "saveSettings", [{"style": "3D 国漫"}])
    paths = []

    def respond(req, timeout):
        path = urlsplit(req.full_url).path
        paths.append(path)
        if path == "/queue":
            payload = {"queue_running": [], "queue_pending": []}
        elif path == "/upload/image":
            assert image in req.data
            payload = {"name": "base.png", "subfolder": ""}
        elif path == "/prompt":
            graph = json.loads(req.data)["prompt"]
            sent = graph["1"]["inputs"]["text"]
            assert graph["2"]["inputs"]["image"] == "base.png"
            assert "白色缎面婚纱" in sent and "画风：3D 国漫" in sent
            assert "正面半身" not in sent and "平视镜头" not in sent
            if purpose == "sheet":
                assert "左侧约三分之二" in sent and "2 列 3 行" in sent and "16:9 横屏" in sent
            else:
                assert "相机在人物正后方" in sent and "后脑、后颈、后背" in sent
            payload = {"prompt_id": "asset-job"}
        elif path == "/history/asset-job":
            payload = {
                "asset-job": {
                    "outputs": {"9": {"images": [{"filename": "role.png", "type": "output"}]}}
                }
            }
        else:
            assert path == "/view"
            return io.BytesIO(sample_image_bytes("result", width=64, height=64))
        return io.BytesIO(json.dumps(payload).encode())

    monkeypatch.setattr(service.provider.media._opener, "open", respond)
    if purpose == "sheet":
        enqueued = await service.action(
            owner, "queueAssetGeneration", ["characters", role["id"], {"purpose": "sheet"}]
        )
        task_id = enqueued["result"]["id"]
        assert not paths
        await _advance_role_jobs(service)
        await _advance_role_jobs(service)
        state = await service.state(owner)
        charge, job = _role_job(state, task_id)
        assert charge["state"] == "settled" and job["purpose"] == "sheet" and job["url"]
        with pytest.raises(AppError, match="独立记录"):
            await service.action(owner, "decideAssetGeneration", [task_id, "adopt", current])
    else:
        response = await service.action(
            owner,
            "generateAssetCandidates",
            ["characters", role["id"], {"look": "默认", "view": "背面", "source": current}],
        )
        state = response["state"]
        view = state["projects"][0]["assets"]["characters"][0]["referenceViews"][0]
        assert view["view"] == "背面" and view["pending"]
    assert paths.count("/prompt") == 1
    assert state["projects"][0]["assets"]["characters"][0]["imageUrl"] == current


@pytest.mark.parametrize("end_wait", [None, "timeout", "stop"])
async def test_background_role_image_lifecycle(service, monkeypatch, end_wait):
    media = service.provider.media
    initial = await service.state("local")
    role = initial["projects"][0]["assets"]["characters"][0]
    balance = initial["ledger"]["balance"]
    await service.action("local", "saveSettings", [{"style": "仿真人写实"}])
    await service.action(
        "local",
        "updateAsset",
        [
            "characters",
            role["id"],
            {"prompt": "【人物】\n深炭灰色衬衫。日系动漫风格，左前方柔光。"},
        ],
    )
    paths = []
    remote = {"matching": False}

    def respond(req, timeout):
        path = urlsplit(req.full_url).path
        paths.append(path)
        if path == "/prompt":
            packet = json.loads(req.data)
            prompt = packet["prompt"]["1"]["inputs"]["text"]
            assert "深炭灰色衬衫" in prompt and "左前方柔光" in prompt
            assert "日系动漫" not in prompt
            assert prompt.count("画风：仿真人写实") == 1
            assert prompt.startswith("【风格】\n画风：仿真人写实")
            remote["marker"] = packet["extra_data"]["comicdrama_attempt"]
            payload = {"prompt_id": "role-job"}
        elif path == "/queue":
            payload = {"queue_running": [], "queue_pending": []}
        elif path == "/history/role-job":
            marker = remote["marker"] if remote["matching"] else "another-task"
            payload = {
                "role-job": {
                    "prompt": [0, "role-job", {}, {"comicdrama_attempt": marker}],
                    "outputs": {"9": {"images": [{"filename": "role.png", "type": "output"}]}},
                }
            }
        else:
            assert path == "/view"
            return io.BytesIO(sample_image_bytes("candidate", width=64, height=64))
        return io.BytesIO(json.dumps(payload).encode())

    monkeypatch.setattr(media._opener, "open", respond)
    args = ["characters", role["id"]]
    response = await service.action("local", "queueAssetGeneration", args, request_id="req-role")
    task_id = response["result"]["id"]
    assert not paths and response["state"]["ledger"]["frozen"] == 36
    replay = await service.action("local", "queueAssetGeneration", args, request_id="req-role")
    assert replay["result"]["id"] == task_id
    with pytest.raises(AppError, match="正在生成"):
        await service.action("local", "queueAssetGeneration", args, request_id="another")

    await _advance_role_jobs(service)
    service._sweep_in_flight()
    charge, job = _role_job(await service.state("local"), task_id)
    assert charge["upstreamTaskId"] == "role-job" and job["status"] == "queued"
    assert charge["state"] == "in_flight"

    monkeypatch.setattr(media, "base_url", "http://new-tunnel.test")
    await _advance_role_jobs(service)
    _, job = _role_job(await service.state("local"), task_id)
    assert job["status"] == "reconnecting" and "/view" not in paths
    if end_wait == "stop":
        for _ in range(2):
            stopped = await service.action("local", "stopAssetGeneration", [task_id])
            assert stopped["result"]["status"] == "stopped"
            assert stopped["state"]["ledger"]["balance"] == balance
    now = job["deadline"] if end_wait == "timeout" else job["nextPoll"]
    remote["matching"] = True
    with monkeypatch.context() as clock:
        clock.setattr("comicdrama.service.time", _role_clock(now + 1))
        await _advance_role_jobs(service)

    state = await service.state("local")
    charge, job = _role_job(state, task_id)
    assert charge["state"] == ("released" if end_wait else "settled")
    assert job["status"] == ("late" if end_wait else "ready")
    expected = balance if end_wait else balance - 30
    assert state["ledger"]["balance"] == expected and state["ledger"]["frozen"] == 0
    assert state["projects"][0]["assets"]["characters"][0]["imageUrl"] == role["imageUrl"]
    assert paths.count("/prompt") == 1
    assert service._media_id(job["url"]) in service._live_asset_ids(state)

    await service.action("local", "decideAssetGeneration", [task_id, "keep"])
    with pytest.raises(AppError, match="已更新"):
        await service.action("local", "decideAssetGeneration", [task_id, "adopt", "stale-url"])
    adopted = await service.action(
        "local", "decideAssetGeneration", [task_id, "adopt", role["imageUrl"]]
    )
    assert adopted["state"]["projects"][0]["assets"]["characters"][0]["imageUrl"] == job["url"]
    assert adopted["state"]["ledger"]["balance"] == expected


@pytest.mark.parametrize("during_submit", [False, True])
async def test_role_image_network_failures_never_repost(service, monkeypatch, during_submit):
    media = service.provider.media
    initial = await service.state("local")
    role = initial["projects"][0]["assets"]["characters"][0]
    paths = []

    def respond(req, timeout):
        path = urlsplit(req.full_url).path
        paths.append(path)
        if during_submit and path == "/queue":
            return io.BytesIO(b'{"queue_running":[],"queue_pending":[]}')
        raise urllib.error.URLError("tunnel offline")

    monkeypatch.setattr(media._opener, "open", respond)
    request = await service.action("local", "queueAssetGeneration", ["characters", role["id"]])
    task_id = request["result"]["id"]
    await _advance_role_jobs(service)
    state = await service.state("local")
    charge, job = _role_job(state, task_id)
    if during_submit:
        assert job["status"] == "reconnecting" and charge["state"] == "in_flight"
        expiry = job["deadline"] + 1
        monkeypatch.setattr("comicdrama.service.time", _role_clock(expiry))
        await _advance_role_jobs(service)
        state = await service.state("local")
        charge, job = _role_job(state, task_id)
        assert job["status"] == "timed_out"
    else:
        assert job["status"] == "failed"
    assert charge["state"] == "released"
    assert state["ledger"]["balance"] == initial["ledger"]["balance"]
    assert state["ledger"]["frozen"] == 0
    assert paths == (["/queue", "/prompt"] if during_submit else ["/queue"])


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
    original = {}

    def history():
        return {
            "prompt": [1, "original-job", original["prompt"], original["extra_data"]],
            "outputs": {"9": {"videos": [{"filename": "original.mp4", "type": "output"}]}},
        }

    def http(self, path, **kwargs):
        nonlocal first
        calls.append(path)
        if path == "/upload/image":
            return b'{"name":"keyframe.png"}'
        if path == "/prompt":
            original.update(json.loads(kwargs["data"]))
            if not known:
                raise AppError("drama_generation_held", "lost reply", 502)
            return b'{"prompt_id":"original-job"}'
        if path == "/history/original-job":
            if first:
                running = service.store.state("local")["tasks"][-1]
                assert running["state"] == "in_flight"
                assert running["upstreamTaskId"] == "original-job"
                assert "_video_receipt" not in running
                first = False
                if failure == "malformed-history":
                    return b'{"original-job":{"outputs":null}}'
                raise AppError("drama_generation_held", "lost connection", 502)
            return json.dumps({"original-job": history()}).encode()
        if path == "/queue":
            return b'{"queue_running":[],"queue_pending":[]}'
        if path == "/history?max_items=100":
            return json.dumps({"original-job": history()}).encode()
        if path.startswith("/view?"):
            return bytes.fromhex("000000186674797069736f6d")
        raise AssertionError(path)

    monkeypatch.setattr(ComfyUIProvider, "_http", http)
    monkeypatch.setattr(comfyui, "progress_socket", lambda *args: nullcontext(None))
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
        drama_comfyui_url="http://new-tunnel.test",
        drama_autopump=False,
    )
    reopened = _build_service(settings, frozenset())
    reopened.store.install()
    try:
        with pytest.raises(AppError):
            await reopened.action("other", "retryTask", [tid], None, None)
        assert held["state"]["tasks"][-1]["upstreamTaskId"] == ("original-job" if known else None)
        await run(reopened, "retryTask", tid)
        with pytest.raises(AppError, match="已提交"):
            await run(reopened, "cancelTask", tid)
        result = await run(reopened, "tick")
        state = result["state"]
        t = state["tasks"][-1]
        current = state["projects"][0]["shots"][0]
        assert t["settled"] and t["picked"] is None
        assert t["upstreamTaskId"] == "original-job"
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


def test_preview_quality_scales_only_bundled_workflows(tmp_path, monkeypatch):
    default_cfg = Settings(_env_file=None, data_dir=tmp_path)
    store = DramaMediaStore(tmp_path / "media")
    posted: list[tuple[str, dict]] = []

    def fake_render(profile: str, mode: str, quality: str, workflows: dict[str, str] | None = None):
        provider = ComfyUIProvider(
            RemoteDramaConfig(
                llm_base_url="",
                llm_model="",
                require_llm=False,
                require_liblib_media=False,
                media_timeout=10,
                poll_seconds=0.01,
            ),
            store,
            "http://127.0.0.1:9",
            video_profile=profile,
            workflows=workflows,
        )
        monkeypatch.setattr(provider, "_upload", lambda data: "uploaded.png")

        def fake_prompt(request, timeout):
            posted.append((f"{profile}:{mode}:{quality}", request["prompt"]))
            return f"job-{len(posted)}"

        monkeypatch.setattr(provider, "_submit_prompt", fake_prompt)
        monkeypatch.setattr(
            provider,
            "_collect_job",
            lambda job_id, output_node, m, owner, tracker=None: {
                "asset_id": "0" * 16,
                "url": "/api/v1/drama/assets/" + "0" * 16,
                "execution_seconds": 1.2,
            },
        )
        req = {
            "prompt": "咖啡厅窗边特写",
            "dur": 4,
            "seed": 123,
            "quality": quality,
            "project_settings": {"ratio": "9:16 竖屏", "res": "1080 × 1920 / 24fps"},
        }
        return provider._render(
            mode, req, "local", None if mode == "t2i" else sample_image_bytes("frame"), stage=mode
        )

    assert default_cfg is not None
    t2i_final = fake_render("wan22_5b", "t2i", "final")
    t2i_prev = fake_render("wan22_5b", "t2i", "preview")
    assert t2i_final["quality"] == "final" and t2i_prev["quality"] == "preview"
    assert posted[0][1]["7"]["inputs"]["steps"] == 4
    assert posted[1][1]["7"]["inputs"]["steps"] == 2
    assert posted[1][1]["6"]["inputs"]["width"] < posted[0][1]["6"]["inputs"]["width"]

    i2v_5b_final = fake_render("wan22_5b", "i2v", "final")
    i2v_5b_prev = fake_render("wan22_5b", "i2v", "preview")
    assert i2v_5b_final["video_profile"] == "wan22_5b"
    assert i2v_5b_prev["video_profile"] == "wan22_5b:preview"
    assert posted[2][1]["9"]["inputs"]["steps"] == 28
    assert posted[3][1]["9"]["inputs"]["steps"] < 28
    assert posted[3][1]["5"]["inputs"]["width"] < posted[2][1]["5"]["inputs"]["width"]

    i2v_14b_prev = fake_render("wan22_14b_fp8", "i2v", "preview")
    assert i2v_14b_prev["video_profile"] == "wan22_14b_fp8:preview"
    g14 = posted[4][1]
    assert g14["9"]["inputs"]["steps"] == 16 and g14["16"]["inputs"]["steps"] == 16
    assert g14["9"]["inputs"]["end_at_step"] == g14["16"]["inputs"]["start_at_step"]
    assert g14["16"]["inputs"]["end_at_step"] == 16

    custom_i2i = tmp_path / "custom-i2i.json"
    custom_i2i.write_bytes((comfyui.WORKFLOWS / "i2i.json").read_bytes())
    workflows = {"i2i": str(custom_i2i)}
    assert fake_render("wan22_5b", "i2i", "final", workflows)["quality"] == "final"
    assert fake_render("wan22_5b", "i2i", "preview", workflows)["quality"] == "final"
    assert posted[-1][1] == posted[-2][1]


@pytest.mark.parametrize("media_kind", ["liblib", "custom_i2i"])
async def test_preview_capabilities_restricted_to_supported_providers(tmp_path, media_kind):
    from comicdrama.providers.hybrid import HybridDramaProvider
    from comicdrama.providers.mock import MockDramaProvider
    from comicdrama.providers.remote import RemoteDramaProvider
    from comicdrama.service import DramaService

    rcfg = RemoteDramaConfig(
        llm_base_url="",
        llm_model="",
        require_llm=False,
        require_liblib_media=False,
    )
    assert MockDramaProvider().preview_capabilities == {"keyframe": True, "image-to-video": True}
    custom_wf = tmp_path / "custom.json"
    custom_wf.write_text("{}", encoding="utf-8")
    bundled = ComfyUIProvider(rcfg, DramaMediaStore(tmp_path / "m"), "http://127.0.0.1:8188")
    custom = ComfyUIProvider(
        rcfg,
        DramaMediaStore(tmp_path / "m2"),
        "http://127.0.0.1:8188",
        workflows={"i2v": str(custom_wf)},
    )
    custom_i2i = ComfyUIProvider(
        rcfg,
        DramaMediaStore(tmp_path / "custom-i2i"),
        "http://127.0.0.1:8188",
        workflows={"i2i": str(custom_wf)},
    )
    assert bundled.preview_capabilities == {"keyframe": True, "image-to-video": True}
    assert custom.preview_capabilities == {"keyframe": True, "image-to-video": False}
    assert custom_i2i.preview_capabilities == {"keyframe": False, "image-to-video": True}

    remote = RemoteDramaProvider(
        rcfg,
        DramaMediaStore(tmp_path / "r"),
    )
    assert remote.preview_capabilities == {"keyframe": False, "image-to-video": False}
    media = remote if media_kind == "liblib" else custom_i2i
    hybrid = HybridDramaProvider(media, MockDramaProvider())

    # LibLib / 自定义流程提交 preview 档位时，后端收口回正式渲染且 /config 如实下发 preview_capabilities
    service = DramaService(tmp_path / "db.sqlite", provider=hybrid, autopump=False)
    await service.start()
    try:
        cfg = await service.config("local")
        assert cfg["preview_capabilities"] == {
            "keyframe": False,
            "image-to-video": media_kind == "custom_i2i",
        }
        state = await service.state("local")
        pid = state["activeProjectId"]
        proj = next(p for p in state["projects"] if p["id"] == pid)
        sid = proj["shots"][0]["id"]
        if proj["shots"][0]["state"] != "locked":
            await service.action("local", "toggleShotLock", [sid], pid)
        await service.action("local", "submitTasks", [[sid], 1, "preview"], pid)
        task = (await service.state("local"))["tasks"][-1]
        assert "预览" not in task["type"]
        assert (task.get("videoInput") or {}).get("quality") != "preview"
    finally:
        await service.close()
