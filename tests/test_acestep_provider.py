import io
import json
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.error import HTTPError
from urllib.parse import urlsplit

import pytest

from comicdrama.errors import AppError
from comicdrama.providers import acestep
from comicdrama.providers.acestep import AceStepProvider


class Reply(io.BytesIO):
    def __init__(self, data, declared=None):
        super().__init__(data)
        self.headers = {} if declared is None else {"Content-Length": str(declared)}


def envelope(data):
    return Reply(json.dumps({"code": 200, "error": None, "data": data}).encode())


@pytest.fixture
def api(monkeypatch):
    def setup(*replies, key=""):
        client = AceStepProvider("https://music.example/ace/", key, timeout=12)
        calls = []
        remaining = iter(replies)

        def send(request, timeout):
            assert timeout == 12
            calls.append(request)
            reply = next(remaining)
            if isinstance(reply, Exception):
                raise reply
            return reply

        monkeypatch.setattr(client._opener, "open", send)
        return client, calls

    return setup


@pytest.mark.needs_ffmpeg
def test_native_instrumental_lifecycle_in_proxy_mount(api):
    mp3 = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=24000:cl=mono",
            "-t",
            "0.2",
            "-f",
            "mp3",
            "pipe:1",
        ]
    )
    health = {
        "service": "ACE-Step API",
        "status": "ok",
        "version": "1.0",
        "models_initialized": True,
        "loaded_model": "acestep-v15-turbo",
    }
    file = "/v1/audio?path=%2Ftmp%2Fscore%2B1.mp3"
    result = [{"file": file, "status": 1, "seed_value": "24", "dit_model": "acestep-v15-turbo"}]
    client, calls = api(
        envelope(health),
        envelope({"task_id": "music-1", "queue_position": 1}),
        envelope([{"task_id": "music-1", "status": 0, "result": "[]"}]),
        envelope([{"task_id": "music-1", "status": 1, "result": json.dumps(result)}]),
        Reply(mp3, len(mp3)),
        key="test-token",
    )
    assert client.health() == health
    task_id = client.submit("  Restrained piano, slow tempo.  ", 30)
    assert client.status(task_id) == {"state": "running"}
    status = client.status(task_id)
    assert status == {"state": "ready", "file": file, "seed": "24", "model": "acestep-v15-turbo"}
    assert client.download(status["file"]) == mp3
    assert [(req.get_method(), urlsplit(req.full_url).path) for req in calls] == [
        ("GET", "/ace/health"),
        ("POST", "/ace/release_task"),
        ("POST", "/ace/query_result"),
        ("POST", "/ace/query_result"),
        ("GET", "/ace/v1/audio"),
    ]
    assert all(req.get_header("Authorization") == "Bearer test-token" for req in calls)
    assert json.loads(calls[1].data) == {
        "task_type": "text2music",
        "prompt": "Restrained piano, slow tempo.",
        "lyrics": "[Instrumental]",
        "thinking": False,
        "sample_mode": False,
        "use_format": False,
        "audio_duration": 30,
        "audio_format": "mp3",
        "batch_size": 1,
    }
    assert json.loads(calls[2].data) == {"task_id_list": ["music-1"]}
    assert calls[-1].full_url.endswith(file)


@pytest.mark.parametrize(
    ("reply", "code"),
    [
        (TimeoutError(), "acestep_submit_unknown"),
        (HTTPError("http://localhost", 503, "busy", {}, None), "acestep_submit_unknown"),
        (HTTPError("http://localhost", 429, "queue full", {}, None), "acestep_rejected"),
        (HTTPError("http://localhost", 401, "unauthorized", {}, None), "acestep_rejected"),
        (envelope({}), "acestep_submit_unknown"),
        (envelope({"task_id": ""}), "acestep_submit_unknown"),
        (Reply(b"reverse-proxy page"), "acestep_submit_unknown"),
        (Reply(b"", acestep._JSON_LIMIT + 1), "acestep_submit_unknown"),
    ],
)
def test_ambiguous_submit_never_reposts(api, reply, code):
    client, calls = api(reply)
    with pytest.raises(AppError) as error:
        client.submit("piano", 30)
    assert error.value.code == code
    assert [c.get_method() for c in calls] == ["POST"]
    assert calls[0].get_header("Authorization") is None


@pytest.mark.parametrize(
    ("prompt", "duration"),
    [(" ", 30), ("x" * 513, 30), ("x", 9), ("x", 601), ("x", True), ("x", 30.1)],
)
def test_invalid_request_never_submits(api, prompt, duration):
    client, calls = api()
    with pytest.raises(AppError):
        client.submit(prompt, duration)
    assert not calls


def test_health_requires_native_service(api):
    client, _ = api(envelope({"status": "ok", "service": "reverse proxy"}))
    with pytest.raises(AppError) as error:
        client.health()
    assert error.value.code == "acestep_health"


def test_failures_and_unrelated_receipts(api):
    client, calls = api(
        envelope([{"task_id": "test", "status": 2}]),
        envelope([{"task_id": "unrelated", "status": 1}]),
        envelope([]),
        envelope([{"task_id": "test", "status": 1, "result": "[]"}]),
        envelope([{"task_id": "test", "status": 1, "result": "{"}]),
        envelope([{"task_id": "test", "status": 5}]),
    )
    assert client.status("test")["state"] == "failed"
    for code in [
        "acestep_receipt",
        "acestep_receipt",
        "acestep_response",
        "acestep_response",
        "acestep_response",
    ]:
        with pytest.raises(AppError) as error:
            client.status("test")
        assert error.value.code == code
    assert all(c.full_url.endswith("/query_result") for c in calls)


@pytest.mark.parametrize(
    "locator",
    [
        "https://other.example/v1/audio?path=one.mp3",
        "//other.example/v1/audio?path=one.mp3",
        "http://music.example/v1/audio?path=one.mp3",
        "https://music.example:999/v1/audio?path=one.mp3",
        "https://user@music.example/v1/audio?path=one.mp3",
        "/somewhere?path=one.mp3",
        "/v1/audio?path=",
        "/v1/audio?path=one&path=two",
        "/v1/audio?path=one#extra",
    ],
)
def test_untrusted_file_is_never_fetched(api, locator):
    client, calls = api()
    with pytest.raises(AppError) as error:
        client.download(locator)
    assert error.value.code == "acestep_file" and calls == []


@pytest.mark.parametrize(
    "locator",
    [
        "/v1/audio",
        "v1/audio",
        "/ace/v1/audio",
        "https://music.example/ace/v1/audio",
        "https://music.example:443/v1/audio",
    ],
)
def test_native_result_variants_keep_proxy_mount(api, locator):
    client, _ = api(
        envelope(
            [{"task_id": "t", "status": 1, "result": [{"file": locator + "?path=%2Fdata%2Fx.mp3"}]}]
        )
    )
    assert client.status("t")["file"] == "/v1/audio?path=%2Fdata%2Fx.mp3"


@pytest.mark.parametrize(
    ("reply", "code"),
    [
        (Reply(b"", "x"), "acestep_size"),
        (Reply(b"", 33), "acestep_size"),
        (Reply(bytes(33)), "acestep_size"),
        (Reply(b"x", 10), "acestep_transport"),
        (Reply(b"<html>please reconnect"), "acestep_audio"),
        (Reply(b"RIFF0000WAVE"), "acestep_audio"),
    ],
)
def test_download_rejects_oversize_truncated_and_wrong_media(api, monkeypatch, reply, code):
    monkeypatch.setattr(acestep, "MAX_AUDIO_BYTES", 32)
    client, _ = api(reply)
    with pytest.raises(AppError) as error:
        client.download("/v1/audio?path=/tmp/song.mp3")
    assert error.value.code == code


@pytest.mark.needs_ffmpeg
def test_mp3_magic_alone_cannot_be_adopted(api):
    client, _ = api(Reply(b"ID3" + bytes(128)))
    with pytest.raises(AppError) as error:
        client.download("/v1/audio?path=corrupt.mp3")
    assert error.value.code == "acestep_audio"


def test_refuses_redirect_without_forwarding_bearer():
    paths = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            paths.append((self.path, self.headers.get("Authorization")))
            self.send_response(302)
            self.send_header("Location", "/unexpected")
            self.end_headers()

        def log_message(self, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        try:
            client = AceStepProvider(f"http://127.0.0.1:{server.server_port}/ace", "test-token")
            with pytest.raises(AppError) as error:
                client.download("/v1/audio?path=one")
            assert error.value.code == "acestep_http"
        finally:
            server.shutdown()
            thread.join()
    assert paths == [("/ace/v1/audio?path=one", "Bearer test-token")]
