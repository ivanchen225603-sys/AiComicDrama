import asyncio

import httpx
import pytest

from comicdrama.app import create_app
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.music_jobs import project_score
from comicdrama.sample_media import sample_audio_bytes
from comicdrama.service import DramaService


class MusicStub:
    source = "original-installation"

    def __init__(self):
        self.submissions = []
        self.queries = []
        self.result = {"state": "ready", "file": "candidate"}
        self.submit_error = None

    def submit(self, prompt, duration):
        self.submissions.append((prompt, duration))
        if self.submit_error:
            raise self.submit_error
        return "ace-1"

    def status(self, task_id):
        self.queries.append(task_id)
        if isinstance(self.result, Exception):
            raise self.result
        return self.result

    def download(self, file):
        assert file == "candidate"
        return sample_audio_bytes("music", seconds=0.1)


@pytest.fixture
async def studio(tmp_path):
    svc = DramaService(tmp_path / "music.sqlite", autopump=False)
    await svc.start()
    svc.music.provider = MusicStub()
    state = await svc.state("local")
    try:
        yield svc, state["activeProjectId"]
    finally:
        await svc.close()


def due(svc, jid):
    svc.store.run(
        lambda db: db.execute("UPDATE drama_music_jobs SET next_poll=0 WHERE id=?", (jid,))
    )


async def queue(svc, pid, token="request-1", direction=""):
    return await svc.music_action("local", pid, "queue", request_id=token, direction=direction)


async def test_candidate_is_private_preview_until_adopted(studio):
    svc, pid = studio
    previous = await svc.state("local")
    bgm = next(p["audio"]["bgm"] for p in previous["projects"] if p["id"] == pid)
    first, second = await asyncio.gather(queue(svc, pid), queue(svc, pid, "request-2"))
    assert first["job"]["id"] == second["job"]["id"]
    jid = first["job"]["id"]
    assert first["job"]["status"] == "queued"
    assert svc.music.provider.submissions == []
    with pytest.raises(AppError, match="还不能采用"):
        await svc.music_action("local", pid, "adopt", job_id=jid)
    assert svc.music.step()
    assert not svc.music.step()
    running = (await svc.state("local"))["musicJobs"][0]
    assert running["upstreamTaskId"] == "ace-1" and running["status"] == "running"
    assert set(running).isdisjoint({"source", "request_id", "owner", "base_url", "api_key"})
    due(svc, jid)
    assert svc.music.step()
    state = await svc.state("local")
    candidate = state["musicJobs"][0]
    assert candidate["status"] == "ready"
    assert svc.media_store.path_for_url("local", candidate["url"]).is_file()
    assert svc.media_store.path_for_url("another", candidate["url"]) is None
    assert svc.media_store.asset_id_of_url(candidate["url"]) in svc._live_asset_ids(state)
    assert next(p["audio"]["bgm"] for p in state["projects"] if p["id"] == pid) == bgm
    for token in ("request-1", "request-2"):
        assert (await queue(svc, pid, token))["job"]["id"] == jid
    assert len(svc.music.provider.submissions) == 1
    with pytest.raises(AppError, match="已更改"):
        await svc.music_action("local", pid, "adopt", job_id=jid, expected_url="stale-selection")
    adopted = await svc.music_action(
        "local", pid, "adopt", job_id=jid, expected_url=bgm.get("url", "")
    )
    reused = await svc.music_action("local", pid, "adopt", job_id=jid, expected_url="")
    assert reused == adopted
    updated = next(p["audio"]["bgm"] for p in adopted["state"]["projects"] if p["id"] == pid)
    assert updated["url"] == candidate["url"] and updated["bgmLevel"] == bgm["bgmLevel"]
    assert [r["url"] for r in adopted["state"]["uploads"]] == [candidate["url"]]
    assert adopted["state"]["ledger"] == previous["ledger"]
    with pytest.raises(AppError, match="不能丢弃"):
        await svc.music_action("local", pid, "dismiss", job_id=jid)
    new = await queue(svc, pid, "request-3")
    assert new["job"]["id"] != jid
    state = await svc.delete_upload("local", updated["uploadId"])
    assert next(j["status"] for j in state["musicJobs"] if j["id"] == jid) == "dismissed"


async def test_unknown_submission_never_sends_again(studio):
    svc, pid = studio
    provider = svc.music.provider
    provider.submit_error = AppError("acestep_submit_unknown", "ambiguous", 502)
    jid = (await queue(svc, pid))["job"]["id"]
    assert svc.music.step()
    result = (await queue(svc, pid, "retry"))["job"]
    assert result["id"] == jid and result["status"] == "unknown"
    assert not svc.music.step()
    with pytest.raises(AppError, match="缺少"):
        await svc.music_action("local", pid, "resume", job_id=jid)
    other = await svc.state("another")
    assert other["musicJobs"] == []
    with pytest.raises(AppError, match="没有这条"):
        await svc.music_action("another", other["activeProjectId"], "dismiss", job_id=jid)
    for _ in range(2):
        assert (await svc.music_action("local", pid, "dismiss", job_id=jid))["job"][
            "status"
        ] == "dismissed"
    assert (await queue(svc, pid, "retry"))["job"]["id"] == jid
    assert (await queue(svc, pid, "new"))["job"]["id"] != jid
    assert len(provider.submissions) == 1


async def test_recover_original_receipt_after_query_failure_or_restart(studio):
    svc, pid = studio
    client = svc.music.provider
    jid = (await queue(svc, pid))["job"]["id"]
    svc.music.step()
    client.result = AppError("acestep_transport", "network", 502, retryable=True)
    due(svc, jid)
    svc.music.step()
    assert (await svc.state("local"))["musicJobs"][0]["status"] == "running"
    client.source = "different-installation"
    due(svc, jid)
    svc.music.step()
    unknown = (await svc.state("local"))["musicJobs"][0]
    assert unknown["status"] == "unknown" and unknown["upstreamTaskId"] == "ace-1"
    with pytest.raises(AppError, match="原音乐服务"):
        await svc.music_action("local", pid, "resume", job_id=jid)
    client.source = "original-installation"
    client.result = {"state": "ready", "file": "candidate"}
    assert (await svc.music_action("local", pid, "resume", job_id=jid))["job"][
        "status"
    ] == "running"
    svc.music.step()
    assert (await svc.state("local"))["musicJobs"][0]["status"] == "ready"
    assert len(client.submissions) == 1 and client.queries == ["ace-1", "ace-1"]


async def test_crashed_submit_and_resets_do_not_resubmit(studio):
    svc, pid = studio
    jid = (await queue(svc, pid))["job"]["id"]
    svc.store.run(
        lambda db: db.execute(
            "UPDATE drama_music_jobs SET status='submitting',next_poll=0 WHERE id=?", (jid,)
        )
    )
    assert not svc.music.step()
    assert (await svc.state("local"))["musicJobs"][0]["status"] == "unknown"
    doc = svc.store.export_doc("local")
    assert "musicJobs" not in doc
    svc.store.import_doc("local", doc)
    assert not (await svc.state("local"))["musicJobs"]
    assert (await queue(svc, pid))["job"]["id"] != jid
    svc.store.reset("local")
    assert not (await svc.state("local"))["musicJobs"]
    assert not svc.music.provider.submissions


def test_project_score_follows_edit_with_direction_and_bounded_input():
    p = {
        "name": "嘉宾",
        "genre": "剧情",
        "duration": 100,
        "shots": [{"dur": 3}] * 10,
        "script": {"layers": {"logline": "婚礼当天下午" + "甲" * 600}},
    }
    prompt, duration = project_score(p, "")
    assert "婚礼当天下午" in prompt and "钢琴" in prompt and duration == 30
    prompt, duration = project_score(p, "低音提琴")
    assert "低音提琴" in prompt and len(prompt) <= 512
    with pytest.raises(AppError, match="240"):
        project_score(p, "字" * 241)
    assert project_score({"duration": 2}, "")[1] == 10


async def test_http_music_previews_then_explicitly_adopts(tmp_path):
    app = create_app(Settings(data_dir=tmp_path, drama_autopump=False))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        svc = app.state.drama
        base = "/api/v1/drama"
        assert not (await client.get(base + "/config")).json()["music_generation"]["configured"]
        state = (await client.get(base + "/state")).json()
        url = f"{base}/projects/{state['activeProjectId']}/music"
        assert (await client.post(url, json={"request_id": "id"})).status_code == 503
        svc.music.provider = MusicStub()
        assert (await client.get(base + "/config")).json()["music_generation"]["configured"]
        assert (await client.post(url, json={"direction": "x"})).status_code == 422
        assert (await client.post(url, json={"request_id": "  "})).status_code == 422
        r = await client.post(url, json={"request_id": "id"})
        assert r.status_code == 200, r.text
        jid = r.json()["job"]["id"]
        svc.music.step()
        assert (await client.post(f"{url}/{jid}/dismiss")).status_code == 409
        due(svc, jid)
        svc.music.step()
        ready = (await client.get(base + "/state")).json()["musicJobs"][0]
        assert (await client.get(ready["url"])).content.startswith(b"RIFF")
        assert (
            await client.post(f"{url}/{jid}/adopt", json={"expected_url": ""})
        ).status_code == 200
        assert (await client.post(f"{url}/{jid}/resume")).status_code == 409


async def test_pump_recovers_after_restart_without_submitting_twice(tmp_path, monkeypatch):
    path = tmp_path / "studio.sqlite"
    original = DramaService(path, autopump=False)
    client = MusicStub()
    original.music.provider = client
    await original.start()
    try:
        pid = (await original.state("local"))["activeProjectId"]
        jid = (await queue(original, pid))["job"]["id"]
        original.music.step()
        due(original, jid)
    finally:
        await original.close()
    recovered = DramaService(path, autopump=True, pump_seconds=0.2)
    recovered.music.provider = client
    saved = asyncio.Event()
    loop = asyncio.get_running_loop()
    original_step = recovered.music.step

    def observe_step():
        result = original_step()
        if result:
            loop.call_soon_threadsafe(saved.set)
        return result

    monkeypatch.setattr(recovered.music, "step", observe_step)
    await recovered.start()
    try:
        await asyncio.wait_for(saved.wait(), timeout=5)
        assert (await recovered.state("local"))["musicJobs"][0]["status"] == "ready"
        assert client.queries == ["ace-1"] and len(client.submissions) == 1
    finally:
        await recovered.close()


async def test_known_remote_failure_and_poll_deadline(studio):
    svc, pid = studio
    client = svc.music.provider
    client.result = {"state": "failed"}
    jid = (await queue(svc, pid))["job"]["id"]
    svc.music.step()
    due(svc, jid)
    svc.music.step()
    assert (await svc.state("local"))["musicJobs"][0]["status"] == "failed"
    jid = (await queue(svc, pid, "new"))["job"]["id"]
    svc.music.step()
    svc.store.run(
        lambda db: db.execute(
            "UPDATE drama_music_jobs SET next_poll=0,deadline=0 WHERE id=?", (jid,)
        )
    )
    svc.music.step()
    result = (await svc.state("local"))["musicJobs"][0]
    assert result["status"] == "unknown" and result["upstreamTaskId"] == "ace-1"


async def test_config_reads_local_key_reference_without_exposing_secret(tmp_path, monkeypatch):
    dotenv = tmp_path / "test.env"
    dotenv.write_text(
        "ACESTEP_BASE_URL=http://127.0.0.1:9/music\nCOMIC_DRAMA_ACESTEP_KEY_ENV=LOCAL_SCORE_KEY\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("LOCAL_SCORE_KEY", "test-key-local-only")
    calls = []

    def make_provider(url, key):
        calls.append((url, key))
        return MusicStub()

    monkeypatch.setattr("comicdrama.providers.acestep.AceStepProvider", make_provider)
    app = create_app(Settings(_env_file=dotenv, data_dir=tmp_path, drama_autopump=False))
    async with app.router.lifespan_context(app):
        config = await app.state.drama.config("local")
        assert config["music_generation"] == {"provider": "ACE-Step 1.5", "configured": True}
        assert calls == [("http://127.0.0.1:9/music", "test-key-local-only")]
        assert "test-key-local-only" not in str(config) and ":9/music" not in str(config)


async def test_comfy_music_selects_its_own_origin_and_rest_stays_compatible(tmp_path, monkeypatch):
    from comicdrama.providers.acestep import AceStepProvider
    from comicdrama.providers.comfy_music import ComfyMusicProvider

    monkeypatch.setenv("ACESTEP_BACKEND", "comfyui")
    monkeypatch.setenv("COMFYUI_BASE_URL", "http://127.0.0.1:9/comfyui")
    monkeypatch.setenv("ACESTEP_BASE_URL", "http://127.0.0.1:9/standalone")
    monkeypatch.setenv("ACESTEP_API_KEY", "private-standalone-key")
    app = create_app(Settings(data_dir=tmp_path, drama_autopump=False))
    async with app.router.lifespan_context(app):
        provider = app.state.drama.music.provider
        assert isinstance(provider, ComfyMusicProvider)
        assert provider.base_url.endswith("/comfyui") and not provider._api_key
        assert provider.source != AceStepProvider(provider.base_url).source
        assert provider.source == ComfyMusicProvider(provider.base_url + "/").source
    monkeypatch.setenv("ACESTEP_BACKEND", "rest")
    app = create_app(Settings(data_dir=tmp_path, drama_autopump=False))
    async with app.router.lifespan_context(app):
        provider = app.state.drama.music.provider
        assert type(provider) is AceStepProvider and provider.base_url.endswith("/standalone")
