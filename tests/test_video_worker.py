from __future__ import annotations

import asyncio
import hashlib
import json
import subprocess
import sys
import threading
import time
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest

from comicdrama.app import _build_service
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.sample_media import sample_image_bytes

COLORS = ("red", "lime", "blue", "yellow", "magenta", "cyan", "white", "black")


class DemoComfy:
    def __init__(self) -> None:
        self.history: dict[str, dict[str, Any]] = {}
        self.submissions: Counter[str] = Counter()
        self.downloads: Counter[str] = Counter()
        self.clips: dict[str, bytes] = {}
        self.unavailable = {"demo-5"}
        self.hide_receipt = False
        self.allow_submit_reply = threading.Event()

    @contextmanager
    def serve(self) -> Iterator[str]:
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def reply(self, body: bytes | dict, status: int = 200) -> None:
                if isinstance(body, dict):
                    body = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                data = self.rfile.read(int(self.headers["Content-Length"]))
                if self.path == "/upload/image":
                    self.reply({"name": "frame.png"})
                    return
                assert self.path == "/prompt"
                packet = json.loads(data)
                job = f"demo-{len(fake.history) + 1}"
                fake.submissions[job] += 1
                fake.history[job] = {
                    "prompt": [0, job, packet["prompt"], packet["extra_data"]],
                    "status": {"status_str": "success"},
                    "outputs": {
                        "9": {"videos": [{"filename": job + ".mp4", "type": "output"}]},
                    },
                }
                if fake.hide_receipt:
                    fake.allow_submit_reply.wait(timeout=15)
                else:
                    self.reply({"prompt_id": job})

            def do_GET(self) -> None:
                parts = urlsplit(self.path)
                if parts.path == "/queue":
                    self.reply({"queue_running": [], "queue_pending": []})
                elif parts.path == "/history":
                    self.reply({} if fake.hide_receipt else fake.history)
                elif parts.path.startswith("/history/"):
                    job = parts.path.rsplit("/", 1)[1]
                    self.reply({job: fake.history[job]})
                elif parts.path == "/view":
                    job = parse_qs(parts.query)["filename"][0].removesuffix(".mp4")
                    fake.downloads[job] += 1
                    if job in fake.unavailable:
                        self.reply({}, 503)
                    else:
                        self.reply(fake.clips[job])
                else:
                    self.reply({}, 404)

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                yield f"http://127.0.0.1:{server.server_port}"
            finally:
                fake.allow_submit_reply.set()
                server.shutdown()
                thread.join()


@contextmanager
def worker(tmp_path: Path, label: str) -> Iterator[subprocess.Popen]:
    with (tmp_path / f"{label}.log").open("wb") as log:
        task = subprocess.Popen(
            [sys.executable, "-m", "comicdrama.video_worker", "--lease-seconds", "2"],
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 10
            while b"Video Worker ready" not in Path(log.name).read_bytes():
                assert task.poll() is None or pytest.fail(
                    Path(log.name).read_text(errors="replace")
                )
                if time.monotonic() >= deadline:
                    pytest.fail("Worker did not open its database")
                time.sleep(0.02)
            yield task
        finally:
            if task.poll() is None:
                task.kill()
            task.wait(timeout=10)


def setup_studio(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, upstream: str):
    workflow = tmp_path / "i2v.json"
    workflow.write_text(
        json.dumps(
            {
                "1": {"class_type": "Demo", "inputs": {"prompt": "$prompt", "seed": "$seed"}},
                "2": {"class_type": "LoadImage", "inputs": {"image": "$image"}},
                "9": {"class_type": "SaveVideo", "inputs": {}},
            }
        ),
        encoding="utf-8",
    )
    env = {
        "COMIC_DATA_DIR": str(tmp_path),
        "COMIC_DRAMA_EXTERNAL_VIDEO_WORKER": "true",
        "COMIC_DRAMA_PROVIDER": "selfhosted",
        "COMFYUI_BASE_URL": upstream,
        "COMIC_DRAMA_COMFYUI_I2V_WORKFLOW": str(workflow),
        "COMIC_DRAMA_PUMP_SECONDS": "0.2",
        "COMIC_DRAMA_POLL_SECONDS": "0.2",
        "COMIC_DRAMA_DAILY_CAP": "0",
        "COMIC_DRAMA_LLM_MODEL": "",
        "COMIC_DRAMA_TTS_URL": "",
        "COMIC_DRAMA_ACESTEP_BACKEND": "rest",
        "COMIC_DRAMA_FFMPEG": "ffmpeg",
    }
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    service = _build_service(Settings(_env_file=None), frozenset({"local"}))
    service.store.install()
    return service


def demo_clips(tmp_path: Path) -> dict[str, bytes]:
    clips = {}
    for number, color in enumerate(COLORS, 1):
        name = f"demo-{number}"
        path = tmp_path / (name + ".mp4")
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                f"color={color}:s=90x160:r=24:d=1",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "libx264",
                "-threads",
                "1",
                str(path),
            ],
            check=True,
            timeout=15,
        )
        clips[name] = path.read_bytes()
    return clips


async def wait_for(service, process, check, *, tick: bool = False):
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        assert process.poll() is None
        if tick:
            await service.action("local", "tick", [])
        state = service.store.state("local")
        if check(state):
            return state
        await asyncio.sleep(0.08)
    summary = [(t["shotId"], t["state"], t["note"]) for t in state["tasks"]]
    pytest.fail(f"Worker did not reach expected checkpoint: {summary}")


def read_pixel(path: Path, seconds: float) -> bytes:
    return subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-ss",
            str(seconds),
            "-i",
            str(path),
            "-frames:v",
            "1",
            "-vf",
            "crop=2:2,scale=1:1",
            "-pix_fmt",
            "rgb24",
            "-threads",
            "1",
            "-f",
            "rawvideo",
            "-",
        ],
        check=True,
        stdout=subprocess.PIPE,
        timeout=15,
    ).stdout


@pytest.mark.needs_ffmpeg
async def test_shot_five_worker_restart_and_full_export(tmp_path, monkeypatch):
    fake = DemoComfy()
    fake.clips = demo_clips(tmp_path)
    with fake.serve() as upstream:
        service = setup_studio(tmp_path, monkeypatch, upstream)
        try:

            async def act(name, *args):
                return await service.action("local", name, list(args))

            await act("adminCredit", 6000, "离线验收积分", "video-worker-demo")
            initial = service.store.state("local")
            project = initial["projects"][0]
            shots = project["shots"]
            assert len(shots) == 8
            frame = service.media_store.store(
                "local", "image", sample_image_bytes("demo", width=80, height=144)
            )["url"]
            for shot in shots:
                shot.update(dur=1, imageUrl=frame, videoUrl="", videoTakes=[])
            character = project["assets"]["characters"][0]
            character["referenceViews"] = [
                {"look": "默认", "view": "正面", "approved": frame, "pending": ""},
            ]
            shots[4]["referenceNeeds"] = [
                {"assetId": character["id"], "look": "默认", "view": "正面"},
            ]
            ids = [shot["id"] for shot in shots]
            project["timeline"]["order"] = ids
            project["audio"]["subtitles"] = []
            project["audio"]["voices"] = []
            service.store.run(lambda db: service.store.replace_in(db, "local", initial))
            assert (await act("submitVideoTasks", ids))["result"]["queued"] == 8
            await act("tick")
            assert not fake.submissions  # The old execution entry cannot consume these tasks.
            with pytest.raises(AppError, match="已有视频任务"):
                await act("image-to-video", ids[4])

            def task_five(state):
                return next(t for t in state["tasks"] if t["shotId"] == ids[4])

            def hashes(state):
                return {
                    shot["id"]: hashlib.sha256(
                        service.media_store.path_for_url("local", shot["videoUrl"]).read_bytes()
                    ).hexdigest()
                    for shot in state["projects"][0]["shots"]
                    if shot["videoUrl"]
                }

            with worker(tmp_path, "first") as first:
                paused = await wait_for(
                    service,
                    first,
                    lambda s: (
                        task_five(s)["state"] == "held"
                        and sum(t["settled"] for t in s["tasks"]) == 7
                    ),
                    tick=True,
                )
                failed = task_five(paused)
                receipt = service.store.render_receipt("local", failed)
                assert receipt["job"] == "demo-5" and failed["canRecover"]
                assert any(
                    ref["status"] == "已确认" and ref["url"] == frame
                    for ref in receipt["input"]["references"]
                )
                assert "下载失败" in failed["note"]
                before = hashes(paused)
                assert set(before) == set(ids) - {ids[4]}
                assert paused["ledger"]["frozen"] == failed["reserve"]
            assert first.returncode != 0

            changed = service.store.state("local")
            view = changed["projects"][0]["assets"]["characters"][0]["referenceViews"][0]
            view["approved"] = service.media_store.store(
                "local", "image", sample_image_bytes("updated", width=80, height=144)
            )["url"]
            service.store.run(lambda db: service.store.replace_in(db, "local", changed))
            fake.unavailable.clear()
            await act("retryTask", failed["id"])
            await act("retryTask", failed["id"])
            with worker(tmp_path, "second") as second:
                assert second.pid != first.pid
                staged = await wait_for(
                    service,
                    second,
                    lambda s: bool(task_five(s)["workerAsset"]),
                )
                assert hashes(staged) == before and not task_five(staged)["settled"]
                assert service.media_store.path_for_url("local", task_five(staged)["workerAsset"])
            assert second.returncode != 0

            with worker(tmp_path, "third") as third:
                assert third.pid not in (first.pid, second.pid)
                done = await wait_for(service, third, lambda s: task_five(s)["settled"], tick=True)
                await act("tick")
                await act("retryTask", failed["id"])
            final = service.store.state("local")
            restored = task_five(final)
            assert restored["upstreamTaskId"] == receipt["job"]
            assert service.store.render_receipt("local", restored)["input"] == receipt["input"]
            assert restored["videoInput"] == failed["videoInput"]
            assert fake.submissions == Counter({f"demo-{i}": 1 for i in range(1, 9)})
            assert fake.downloads["demo-5"] >= 2
            assert final["ledger"]["frozen"] == 0
            settled = [
                row
                for row in final["ledger"]["tx"]
                if row["kind"] == "settle" and row.get("taskId") == failed["id"]
            ]
            assert len(settled) == 1
            assert hashes(done) == before
            restored_shot = final["projects"][0]["shots"][4]
            assert not restored_shot["videoUrl"]
            [take] = restored_shot["videoTakes"]
            assert take["references"] == receipt["input"]["references"]
            recovered_url = take["url"]
            await act(
                "decideVideoTake",
                ids[4],
                {
                    "action": "adopt",
                    "url": recovered_url,
                    "current": "",
                    "reason": "已核对原版参考",
                },
            )
            await act(
                "reviewShotTake",
                ids[4],
                {"kind": "video", "version": recovered_url, "decision": "通过"},
            )
            film_result = await act("preview-film")
            assert film_result["result"]["payload"]["composed_clips"] == 8
            for index in range(4):
                await act("toggleQA", index)
            export = (await act("exportFilm"))["result"]
            assert (export["shots"], export["duration"]) == (8, 8.0)
            film = service.media_store.path_for_url("local", export["filmUrl"])
            for number in range(1, 9):
                expected = read_pixel(tmp_path / f"demo-{number}.mp4", 0.5)
                actual = read_pixel(film, number - 0.5)
                assert len(actual) == len(expected) == 3
                assert max(abs(a - b) for a, b in zip(actual, expected, strict=True)) <= 12
            print(
                f"offline: workers {first.pid} -> {second.pid} -> {third.pid}; "
                "demo-5 submits=1, settles=1; unchanged=7; verified video segments=8"
            )
        finally:
            service.store.close()


async def test_expired_video_lease_cannot_write(tmp_path, monkeypatch):
    service = setup_studio(tmp_path, monkeypatch, "http://127.0.0.1:1")
    try:
        state = service.store.state("local")
        shot = state["projects"][0]["shots"][0]
        shot["imageUrl"] = "/api/v1/drama/assets/0000000000000001"
        service.store.run(lambda db: service.store.replace_in(db, "local", state))
        queued = await service.action("local", "submitVideoTasks", [[shot["id"]]])
        task = queued["state"]["tasks"][-1]
        key = "local", task["id"], task["idem"]
        store = service.store
        assert store.claim_video_work("old", 60)["id"] == task["id"]
        assert store.claim_video_work("new", 60) is None
        store.run(
            lambda db: db.execute(
                "UPDATE drama_video_jobs SET worker_until=0 WHERE (owner,task,ticket)=(?,?,?)", key
            )
        )
        assert store.claim_video_work("new", 60)["prior_token"] == "old"
        with pytest.raises(AppError, match="租约已失效"):
            store.checkpoint_render("local", {**task, "_workerToken": "old"}, {"job": "old-job"})
        with pytest.raises(AppError, match="租约已失效"):
            store.finish_video_work(key, "old", {"result": "old"})
        store.checkpoint_render("local", {**task, "_workerToken": "new"}, {"job": "original"})
        assert store.render_receipt("local", task)["job"] == "original"
    finally:
        service.store.close()


async def test_no_upstream_receipt_does_not_resubmit(tmp_path, monkeypatch):
    fake = DemoComfy()
    fake.hide_receipt = True
    with fake.serve() as upstream:
        service = setup_studio(tmp_path, monkeypatch, upstream)
        try:
            state = service.store.state("local")
            shot = state["projects"][0]["shots"][0]
            shot["imageUrl"] = service.media_store.store(
                "local", "image", sample_image_bytes("demo", width=80, height=144)
            )["url"]
            service.store.run(lambda db: service.store.replace_in(db, "local", state))
            await service.action("local", "submitVideoTasks", [[shot["id"]]])
            with worker(tmp_path, "first") as first:
                sent = await wait_for(service, first, lambda s: bool(fake.submissions))
                task = sent["tasks"][-1]
                assert task["upstreamTaskId"] is None and task["canRecover"]
                assert task["workerClaimed"] and task["state"] == "queued"
            assert first.returncode != 0
            fake.allow_submit_reply.set()
            with worker(tmp_path, "second") as second:
                held = await wait_for(
                    service, second, lambda s: s["tasks"][-1]["state"] == "held", tick=True
                )
            assert held["ledger"]["frozen"] == task["reserve"]
            assert fake.submissions == Counter({"demo-1": 1}) and not fake.downloads
            with pytest.raises(AppError, match="不能取消"):
                await service.action("local", "cancelTask", [task["id"]])
        finally:
            service.store.close()


async def test_claimed_worker_task_blocks_delete_and_resplit(tmp_path, monkeypatch):
    fake = DemoComfy()
    with fake.serve() as upstream:
        service = setup_studio(tmp_path, monkeypatch, upstream)
        try:
            state = service.store.state("local")
            shot = state["projects"][0]["shots"][0]
            shot["state"] = "draft"
            shot["imageUrl"] = service.media_store.store(
                "local", "image", sample_image_bytes("demo", width=80, height=144)
            )["url"]
            service.store.run(lambda db: service.store.replace_in(db, "local", state))
            await service.action("local", "submitVideoTasks", [[shot["id"]]])
            with pytest.raises(AppError, match="运镜"):
                await service.action("local", "renderMotionClip", [shot["id"]])
            assert service.store.claim_video_work("worker-guard", 60) is not None
            claimed = service.store.state("local")
            assert claimed["tasks"][-1]["workerClaimed"] is True
            with pytest.raises(AppError, match="运镜"):
                await service.action("local", "renderMotionClip", [shot["id"]])
            with pytest.raises(AppError, match="Worker"):
                await service.action("local", "deleteShot", [shot["id"]])
            with pytest.raises(AppError, match="Worker"):
                await service.action("local", "resplit-shots-v2", [{"discardGenerated": True}])
            task = claimed["tasks"][-1]
            source = task["videoInput"]
            assert (source["size"], source["move"]) == (shot["size"], shot["move"])
            await service.action("local", "updateShot", [shot["id"], {"size": "极远景"}])
            changed = service.store.state("local")["projects"][0]
            assert (
                service._video_source_version(changed, changed["shots"][0])
                != source["sourceVersion"]
            )
            await service.action("local", "updateShot", [shot["id"], {"move": "向右横移"}])
            req, _, _, _ = service._keyframe_request(
                service, {"owner": "local"}, service.store.state("local"), task
            )
            assert (req["size"], req["move"]) == (shot["size"], shot["move"])
        finally:
            service.store.close()
