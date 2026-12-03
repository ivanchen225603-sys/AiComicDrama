import json
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pytest

from comicdrama.errors import AppError
from comicdrama.providers.comfy_music import ComfyMusicProvider, music_graph


@pytest.mark.needs_ffmpeg
def test_comfy_submission_recovers_and_downloads_one_real_mp3():
    audio = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=330",
            "-t",
            "0.2",
            "-f",
            "mp3",
            "pipe:1",
        ]
    )
    requests = []
    graph = {}
    file = {"filename": "score_001.mp3", "type": "output", "subfolder": "audio"}

    class Handler(BaseHTTPRequestHandler):
        def reply(self, data):
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            requests.append(("POST", self.path))
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            graph.update(payload["prompt"])
            self.reply(b'{"prompt_id":"ace-1","node_errors":{}}')

        def do_GET(self):
            url = urlsplit(self.path)
            requests.append(("GET", url.path))
            if url.path.endswith("/view"):
                assert parse_qs(url.query) == {k: [v] for k, v in file.items()}
                self.reply(audio)
            elif requests.count(("GET", "/comfyui/history/ace-1")) == 1:
                self.reply(b"{}")
            else:
                self.reply(
                    json.dumps(
                        {
                            "ace-1": {
                                "status": {"status_str": "success", "completed": True},
                                "outputs": {"111": {"audio": [file]}},
                            }
                        }
                    ).encode()
                )

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{server.server_port}/comfyui"
            first = ComfyMusicProvider(base)
            jid = first.submit("Solo piano, 82 BPM, no vocals", 30)
            second = ComfyMusicProvider(base)
            assert first.source == second.source
            assert second.status(jid) == {"state": "running"}
            result = second.status(jid)
            assert result["state"] == "ready"
            assert second.download(result["file"]) == audio
        finally:
            server.shutdown()
            thread.join(2)
    assert requests == [
        ("POST", "/comfyui/prompt"),
        ("GET", "/comfyui/history/ace-1"),
        ("GET", "/comfyui/history/ace-1"),
        ("GET", "/comfyui/view"),
    ]
    encoder = graph["94"]["inputs"]
    assert encoder["seed"] == graph["3"]["inputs"]["seed"]
    assert encoder["lyrics"] == "[Instrumental]" and encoder["bpm"] == 82
    assert encoder["duration"] == graph["98"]["inputs"]["seconds"] == 30
    assert graph["98"]["inputs"]["batch_size"] == 1
    assert graph["111"]["class_type"] == "SaveAudioMP3" and graph["111"]["inputs"]["audio"] == [
        "18",
        0,
    ]
    assert graph["104"]["inputs"]["unet_name"] == "acestep_v1.5_xl_turbo_bf16.safetensors"


@pytest.mark.parametrize(
    ("reply", "code"),
    [
        ({"error": {"type": "invalid_prompt"}}, "acestep_rejected"),
        ({"prompt_id": ""}, "acestep_submit_unknown"),
        (AppError("acestep_transport", "timeout", 502), "acestep_submit_unknown"),
        (AppError("acestep_rejected", "HTTP 400", 502), "acestep_rejected"),
    ],
)
def test_submit_failure_is_never_replayed(monkeypatch, reply, code):
    client = ComfyMusicProvider("http://127.0.0.1:9")
    issued = []

    def packet(endpoint, body):
        issued.append(endpoint)
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(client, "_packet", packet)
    with pytest.raises(AppError) as failure:
        client.submit("Piano", 10)
    assert failure.value.code == code and issued == ["/prompt"]


@pytest.mark.parametrize(
    "url",
    [
        "https://example.net/music.mp3",
        "/view?filename=..%2Fx.mp3&subfolder=&type=output",
        "/view?filename=x.mp3&subfolder=../a&type=output",
        "/view?filename=x.mp3&subfolder=&type=input",
        "/view?filename=x.wav&subfolder=&type=output",
    ],
)
def test_unsafe_outputs_never_fetch(url):
    client = ComfyMusicProvider("http://127.0.0.1:9")
    with pytest.raises(AppError) as failure:
        client.download(url)
    assert failure.value.code == "acestep_file"


def test_known_execution_failure_and_missing_output(monkeypatch):
    client = ComfyMusicProvider("http://127.0.0.1:9")
    records = iter(
        [
            {"status": {"status_str": "error", "completed": False, "messages": []}},
            {
                "status": {"status_str": "success", "completed": True},
                "outputs": {"42": {"audio": []}},
            },
        ]
    )
    monkeypatch.setattr(client, "_packet", lambda path: {"job": next(records)})
    assert client.status("job")["state"] == "failed"
    with pytest.raises(AppError, match="MP3"):
        client.status("job")


def test_health_checks_graph_and_requires_installed_weights(monkeypatch):
    client = ComfyMusicProvider("http://127.0.0.1:9")
    graph = music_graph("test", 10)
    info = {
        node["class_type"]: {"input": {"required": {key: ["STRING"] for key in node["inputs"]}}}
        for node in graph.values()
    }
    monkeypatch.setattr(client, "_packet", lambda path, limit: info)
    assert client.health()["workflow_available"]
    info["UNETLoader"]["input"]["required"]["unet_name"] = [["another_model.safetensors"]]
    with pytest.raises(AppError, match="缺少"):
        client.health()
