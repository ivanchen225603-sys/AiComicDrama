"""Submit the bundled API graphs to a subpath HTTP fixture through the standalone CLI."""

import http.client
import io
import json
import subprocess
import sys
import threading
import urllib.error
from array import array
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

import pytest

from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.media_store import DramaMediaStore
from comicdrama.providers.comfyui import ComfyUIProvider, _ComfyHTTPSConnection
from comicdrama.providers.remote import RemoteDramaConfig
from comicdrama.sample_media import sample_audio_bytes, sample_image_bytes, sample_video_bytes

ROOT = Path(__file__).resolve().parents[1]


def test_dotenv_alias_and_packaged_defaults(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".env").write_text(
        "COMIC_DRAMA_PROVIDER=selfhosted\nCOMFYUI_BASE_URL=https://live.invalid\n"
    )
    defaults = Settings()
    assert defaults.drama_provider == "mock"
    assert defaults.drama_comfyui_url == ""
    env = tmp_path / "test.env"
    env.write_text("COMFYUI_BASE_URL=https://sample.test/comfyui/\n")
    settings = Settings(_env_file=env, drama_provider="selfhosted")
    assert settings.drama_comfyui_url == "https://sample.test/comfyui/"
    assert settings.drama_comfyui_video_timeout == 600


@pytest.fixture
def provider(tmp_path):
    return ComfyUIProvider(
        RemoteDramaConfig(
            llm_base_url="",
            llm_model="",
            require_llm=False,
            require_liblib_media=False,
            poll_seconds=0.001,
        ),
        DramaMediaStore(tmp_path),
        "http://comfy.test/comfyui/",
    )


def test_node_validation_details_and_execution_errors(provider, monkeypatch, caplog):
    def reject(req, timeout):
        report = {
            "node_errors": {
                "5": {
                    "class_type": "VAELoader",
                    "errors": [
                        {"message": "Value not in list", "details": "wan2.2_vae.safetensors"}
                    ],
                }
            }
        }
        raise urllib.error.HTTPError(
            req.full_url, 400, "Bad Request", {}, io.BytesIO(json.dumps(report).encode())
        )

    monkeypatch.setattr(provider._opener, "open", reject)
    with pytest.raises(AppError, match="5 VAELoader.*wan2.2_vae"):
        provider.keyframe({"prompt": "fog"}, owner="test")
    history = {
        "job": {
            "status": {
                "status_str": "error",
                "messages": [
                    [
                        "execution_error",
                        {
                            "node_id": "9",
                            "node_type": "KSampler",
                            "exception_message": "CUDA out of memory",
                        },
                    ]
                ],
            }
        }
    }
    monkeypatch.setattr(
        provider,
        "_http",
        lambda path, **kw: json.dumps(
            {"prompt_id": "job"} if path == "/prompt" else history
        ).encode(),
    )
    with pytest.raises(AppError, match="job.*9 KSampler.*CUDA out of memory"):
        provider.keyframe({"prompt": "fog"}, owner="test")
    assert "CUDA out of memory" in caplog.text


def test_transient_poll_failure_keeps_job_and_times_out(provider, monkeypatch):
    provider.video_timeout = 0.02
    calls = []

    def wait(path, **kwargs):
        calls.append(path)
        if path == "/upload/image":
            return b'{"name":"frame.png"}'
        if path == "/prompt":
            return b'{"prompt_id":"already-queued"}'
        raise AppError("drama_generation_held", "gateway", 502, retryable=True)

    monkeypatch.setattr(provider, "_http", wait)
    with pytest.raises(AppError, match="already-queued.*超时"):
        provider.image_to_video(
            {"prompt": "雨", "dur": 5}, "9:16", owner="local", first_frame=b"\x89PNG\r\n\x1a\n"
        )
    assert calls.count("/prompt") == 1
    assert calls.count("/history/already-queued") >= 1


def validate_video_graph(graph, profile):
    # ComfyUI native node socket contracts used by these API graphs. Inputs connect
    # to typed output indices, especially WanImageToVideo's two conditions and latent.
    nodes = {
        "UNETLoader": ({}, ["MODEL"]),
        "CLIPLoader": ({}, ["CLIP"]),
        "VAELoader": ({}, ["VAE"]),
        "LoadImage": ({}, ["IMAGE", "MASK"]),
        "CLIPTextEncode": ({"clip": "CLIP"}, ["CONDITIONING"]),
        "ModelSamplingSD3": ({"model": "MODEL"}, ["MODEL"]),
        "Wan22ImageToVideoLatent": ({"vae": "VAE", "start_image": "IMAGE"}, ["LATENT"]),
        "WanImageToVideo": (
            {
                "vae": "VAE",
                "start_image": "IMAGE",
                "positive": "CONDITIONING",
                "negative": "CONDITIONING",
            },
            ["CONDITIONING", "CONDITIONING", "LATENT"],
        ),
        "VAEDecode": ({"samples": "LATENT", "vae": "VAE"}, ["IMAGE"]),
        "ImageFromBatch": ({"image": "IMAGE"}, ["IMAGE"]),
        "CreateVideo": ({"images": "IMAGE"}, ["VIDEO"]),
        "SaveVideo": ({"video": "VIDEO"}, []),
    }
    for sampler in ["KSampler", "KSamplerAdvanced"]:
        nodes[sampler] = (
            {
                "model": "MODEL",
                "positive": "CONDITIONING",
                "negative": "CONDITIONING",
                "latent_image": "LATENT",
            },
            ["LATENT"],
        )
    for node in graph.values():
        required, _ = nodes[node["class_type"]]
        links = {k: v for k, v in node["inputs"].items() if isinstance(v, list)}
        assert links.keys() == required.keys()
        for name, (source, index) in links.items():
            assert nodes[graph[source]["class_type"]][1][index] == required[name]
    inputs = {k: n["inputs"] for k, n in graph.items()}
    assert inputs["2"]["clip_name"] == "umt5_xxl_fp8_e4m3fn_scaled.safetensors"
    assert all(
        s in inputs["8"]["text"]
        for s in ("fingers", "anatomy", "clipping", "face", "melting", "gravity")
    )
    assert inputs["6"]["shift"] == 5
    if profile == "wan22_5b":
        assert inputs["1"]["unet_name"] == "wan2.2_ti2v_5B_fp16.safetensors"
        assert inputs["3"]["vae_name"] == "wan2.2_vae.safetensors"
        assert graph["5"]["class_type"] == "Wan22ImageToVideoLatent"
        assert inputs["9"]["steps"] == 28 and inputs["9"]["cfg"] == 5
        return
    assert inputs["1"]["unet_name"] == "wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors"
    assert inputs["14"]["unet_name"] == "wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors"
    assert inputs["3"]["vae_name"] == "wan_2.1_vae.safetensors"
    high, low = inputs["9"], inputs["16"]
    assert inputs["6"]["model"] == ["1", 0] and inputs["15"]["model"] == ["14", 0]
    assert high["model"] == ["6", 0] and low["model"] == ["15", 0]
    for sampler in (high, low):
        assert sampler["positive"] == ["5", 0] and sampler["negative"] == ["5", 1]
        assert sampler["sampler_name"] == "euler" and sampler["scheduler"] == "simple"
    assert inputs["5"]["positive"] == ["7", 0] and inputs["5"]["negative"] == ["8", 0]
    assert high["steps"] == low["steps"] == low["end_at_step"] == 40
    assert high["end_at_step"] == low["start_at_step"] == 15 and high["start_at_step"] == 0
    assert high["add_noise"] == high["return_with_leftover_noise"] == "enable"
    assert low["add_noise"] == low["return_with_leftover_noise"] == "disable"
    assert low["latent_image"] == ["9", 0] and inputs["10"]["samples"] == ["16", 0]
    assert high["noise_seed"] == low["noise_seed"] and high["cfg"] == low["cfg"] == 3.5


@pytest.mark.needs_ffmpeg
@pytest.mark.parametrize("profile", ["wan22_5b", "wan22_14b_fp8"])
def test_sample_cli_health_stages_and_complete_film(tmp_path, profile):
    png = sample_image_bytes("anchor", width=128, height=192)
    mp4 = sample_video_bytes("clip", width=128, height=192, seconds=3)
    graphs = []
    png_next = png
    uploads = []
    paths = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, data):
            body = data if isinstance(data, bytes) else json.dumps(data).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            paths.append(self.path)
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path == "/comfyui/upload/image":
                assert b'name="image"' in raw and b"PNG" in raw
                name = f"upload{len(uploads)}.png"
                uploads.append(name)
                self.reply({"name": name})
            elif self.path == "/comfyui/prompt":
                graphs.append(json.loads(raw)["prompt"])
                self.reply({"prompt_id": str(len(graphs))})
            else:
                self.send_error(404)

        def do_GET(self):
            url = urlsplit(self.path)
            paths.append(url.path)
            if url.path == "/comfyui/system_stats":
                self.reply(
                    {
                        "system": {"comfyui_version": "fixture"},
                        "devices": [{"name": "fixture GPU", "vram_total": 40 * 2**30}],
                    }
                )
            elif url.path.startswith("/comfyui/history/"):
                job = url.path.rsplit("/", 1)[1]
                video = graphs[int(job) - 1]["13"]["class_type"] == "SaveVideo"
                file = {
                    "filename": "clip.mp4" if video else "still.png",
                    "type": "output",
                    "subfolder": "fog harbor",
                }
                self.reply(
                    {
                        job: {
                            "status": {"status_str": "success"},
                            "outputs": {"13": {"images": [file]}},
                        }
                    }
                )
            elif url.path == "/comfyui/view":
                q = parse_qs(url.query)
                assert q["subfolder"] == ["fog harbor"]
                self.reply(
                    mp4 if q["filename"] == ["clip.mp4"] else png_next + str(len(graphs)).encode()
                )
            else:
                self.send_error(404)

    dst = tmp_path / "sample"
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        env_file = tmp_path / "sample.env"
        env_file.write_text(
            f"COMFYUI_BASE_URL=http://127.0.0.1:{server.server_port}/comfyui/\n"
            f"COMFYUI_VIDEO_PROFILE={profile}\n",
            encoding="utf-8",
        )
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:

            def cli(stage, *args):
                return subprocess.run(
                    [
                        sys.executable,
                        "-X",
                        "utf8",
                        str(ROOT / "scripts/smoke_comfyui_sample.py"),
                        "--env-file",
                        str(env_file),
                        "--stage",
                        stage,
                        "--out",
                        str(dst),
                        *args,
                    ],
                    cwd=tmp_path,
                    capture_output=True,
                    encoding="utf-8",
                    timeout=60,
                )

            health = cli("health")
            assert health.returncode == 0 and "fixture GPU" in health.stdout and not graphs
            missing = cli("video")
            assert missing.returncode == 1 and "--stage keyframe" in missing.stderr and not graphs
            for stage in ("anchor", "keyframe", "keyframe", "anchor"):
                result = cli(stage)
                assert result.returncode == 0, result.stderr
            assert len(graphs) == 12
            from scripts.sample_review import decide, digest

            def approve(n):
                decide(
                    dst, n, "image", digest(dst / f"keyframes/{n:02}.png"), {"decision": "通过"}, 3
                )

            if profile == "wan22_14b_fp8":
                denied = cli("video")
                assert denied.returncode == 1 and "首帧待审" in denied.stderr and len(graphs) == 12
                for n in range(1, 11):
                    approve(n)
            result = cli("video")
            assert result.returncode == 0, result.stderr
            assert len(graphs) == 22 and (dst / "fog-harbor-30s.mp4").exists()
            original = [(f, f.stat().st_mtime_ns) for f in dst.rglob("*.png") if f.name != "05.png"]
            unchanged = [
                (f, f.stat().st_mtime_ns)
                for f in (dst / "videos").glob("*.mp4")
                if f.name != "05.mp4"
            ]
            png_next = sample_image_bytes("new-keyframe", width=128, height=192)
            redraw = cli("keyframe", "--shot", "05", "--seed", "0")
            assert redraw.returncode == 0, redraw.stderr
            assert len(graphs) == 23 and graphs[-1]["9"]["inputs"]["noise_seed"] == 0
            stale = cli("compose")
            assert stale.returncode == 1 and "首帧" in stale.stderr
            film = dst / "fog-harbor-30s.mp4"
            previous = film.stat().st_mtime_ns
            if profile == "wan22_14b_fp8":
                denied = cli("video", "--shot", "05")
                assert denied.returncode == 1 and len(graphs) == 23
                approve(5)
            redraw = cli("video", "--shot", "05", "--seed", "67890")
            assert redraw.returncode == 0, redraw.stderr
            assert len(graphs) == 24 and film.stat().st_mtime_ns != previous
            assert all(f.stat().st_mtime_ns == ts for f, ts in original + unchanged)
            runs = json.loads((dst / "generation-metrics.json").read_text(encoding="utf8"))["runs"]
            assert (runs[-2]["stage"], runs[-2]["shot"], runs[-2]["seed"]) == ("keyframe", 5, 0)
            assert (runs[-1]["shot"], runs[-1]["seed"], runs[-1]["video_profile"]) == (
                5,
                67890,
                profile,
            )
            music = tmp_path / "礼堂 配乐.wav"
            music.write_bytes(sample_audio_bytes("score", seconds=1.25))
            again = cli("all", *(["--bgm", str(music)] if profile == "wan22_14b_fp8" else []))
            assert again.returncode == 0 and len(graphs) == 24
            if profile == "wan22_5b":
                composed = cli("compose", "--bgm", str(music))
                assert composed.returncode == 0, composed.stderr
                assert len(graphs) == 24
        finally:
            server.shutdown()
            worker.join()
    assert all(p.startswith("/comfyui/") for p in paths)
    for graph in graphs:
        assert "$" not in json.dumps(graph)
        for node in graph.values():
            for value in node["inputs"].values():
                if isinstance(value, list):
                    assert value[0] in graph
    multi = graphs[2 + 8]
    assert multi["ref1_17"]["inputs"]["conditioning"] == ["17", 0]
    for graph in graphs[12:22] + [graphs[-1]]:
        assert (
            graph["5"]["inputs"]["start_image"] == ["4", 0] and graph["5"]["inputs"]["length"] == 73
        )
        assert graph["11"]["inputs"]["length"] == 72 and graph["12"]["inputs"]["fps"] == 24
        validate_video_graph(graph, profile)
    key = "noise_seed" if profile == "wan22_14b_fp8" else "seed"
    assert graphs[-1]["9"]["inputs"][key] == 67890
    assert len(list((dst / "anchors").glob("*.png"))) == 2
    assert len(list((dst / "keyframes").glob("*.png"))) == 10
    assert len(list((dst / "videos").glob("*.mp4"))) == 10
    duration = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "csv=p=0",
            str(dst / "fog-harbor-30s.mp4"),
        ],
        text=True,
    )
    assert float(duration) == pytest.approx(30, abs=0.08)
    # The short score must still be audible near the end, after looping through the native mix.
    audio = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-ss",
            "27",
            "-i",
            str(film),
            "-map",
            "0:a:0",
            "-t",
            "1",
            "-ac",
            "1",
            "-ar",
            "8000",
            "-f",
            "s16le",
            "pipe:1",
        ]
    )
    assert max(abs(sample) for sample in array("h", audio)) > 100


@pytest.mark.parametrize("file_exists", [pytest.param(True, marks=pytest.mark.needs_ffmpeg), False])
def test_invalid_score_stops_all_before_contacting_provider(
    tmp_path, monkeypatch, capsys, file_exists
):
    from scripts.smoke_comfyui_sample import main

    path = tmp_path / "invalid.wav"
    if file_exists:
        path.write_bytes(b"not audio")
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "smoke",
            "--stage",
            "all",
            "--env-file",
            str(tmp_path / "test.env"),
            "--bgm",
            str(path),
            "--out",
            str(tmp_path / "out"),
        ],
    )
    assert main() == 1
    message = capsys.readouterr().err
    assert "背景音乐" in message and str(path) in message
    assert not (tmp_path / "out").exists()


def test_download_retries_same_view_after_truncated_body(provider, monkeypatch):
    image = b"\x89PNG\r\n\x1a\n" + b"image-bytes"

    class Response(io.BytesIO):
        headers = {"Content-Length": str(len(image))}

    urls = []

    def read(req, timeout):
        urls.append(req.full_url)
        return Response(image[:4] if len(urls) == 1 else image)

    monkeypatch.setattr(provider._opener, "open", read)
    assert provider._download_output("filename=still.png", "image", "done") == image
    assert urls == ["http://comfy.test/comfyui/view?filename=still.png"] * 2


def test_https_retries_before_request_and_restores_read_timeout(monkeypatch):
    attempts = []
    sock = Mock()

    def connect(conn):
        attempts.append(conn.timeout)
        if len(attempts) == 1:
            raise TimeoutError("connect")
        conn.sock = sock

    monkeypatch.setattr(http.client.HTTPSConnection, "connect", connect)
    connection = _ComfyHTTPSConnection("example.test", timeout=120)
    sock.makefile.return_value = io.BytesIO(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
    connection.request("GET", "/system_stats")
    with connection.getresponse() as response:
        assert response.status == 200 and response.read() == b"{}"
    assert attempts == [10, 10]
    sock.settimeout.assert_called_once_with(120)
    assert connection.timeout == 120
    connection.close()


def test_upload_retry_keeps_identical_filename_and_bytes(provider, monkeypatch):
    bodies = []

    def upload(req, timeout):
        bodies.append(req.data)
        if len(bodies) == 1:
            raise ConnectionResetError("tunnel closed")
        return io.BytesIO(b'{"name":"frame.png"}')

    monkeypatch.setattr(provider._opener, "open", upload)
    assert provider._upload(b"\x89PNG\r\n\x1a\n" + b"image") == "frame.png"
    assert len(bodies) == 2 and bodies[0] == bodies[1]


def test_revision_handoff_reuses_one_prop_frame_for_both_hands(tmp_path, monkeypatch):
    from scripts.smoke_comfyui_sample import smoke

    board = ROOT / "scripts/storyboards/fog-harbor-revised.json"
    shot = json.loads(board.read_text(encoding="utf-8"))["shots"][5]
    png = b"\x89PNG\r\n\x1a\n"
    media = DramaMediaStore(tmp_path / "assets")
    provider = Mock(media_store=media)
    provider.system_stats.return_value = {"devices": []}
    for folder in ("anchors", "keyframes", "videos"):
        (tmp_path / folder).mkdir()
    for name in ("lin-yan", "zhou-xu"):
        (tmp_path / "anchors" / (name + ".png")).write_bytes(png + name.encode())
    (tmp_path / "keyframes" / "02.png").write_bytes(png + b"envelope")

    def keyframe(req, *, owner, first_frame):
        assert req["id"] == "6" and req["seed"] == shot["keyframe_seed"]
        assert shot["prompt"] in req["prompt"]
        assert first_frame == png + b"envelope"
        assert len(req["anchor_media_ids"]) == 1
        assert media.resolve(owner, req["anchor_media_ids"][-1]).read_bytes() == png + b"envelope"
        return {"payload": {"image_url": media.store(owner, "image", png + b"selected")["url"]}}

    provider.keyframe.side_effect = keyframe

    takes = iter(["place", "take"])

    def video(req, size, *, owner, first_frame):
        name = next(takes)
        beat = shot["handoff"][name]
        assert (req["prompt"], req["seed"], req["dur"]) == (
            beat["prompt"],
            beat["seed"],
            beat["seconds"],
        )
        assert first_frame == png + b"selected"
        data = b"\0\0\0\x18ftypisom" + name.encode()
        return {"payload": {"video_url": media.store(owner, "video", data)["url"]}}

    def join(ffmpeg, place, take):
        assert place.read_bytes().endswith(b"place") and take.read_bytes().endswith(b"take")
        return b"joined"

    monkeypatch.setattr("scripts.smoke_comfyui_sample.join_handoff", join)
    provider.image_to_video.side_effect = video
    smoke(provider, "keyframe", board, tmp_path, "ffmpeg", {6})
    smoke(provider, "video", board, tmp_path, "ffmpeg", {6})
    assert [f.name for f in (tmp_path / "videos").iterdir()] == ["06.mp4"]
    assert (tmp_path / "videos" / "06.mp4").read_bytes() == b"joined"

    (tmp_path / "keyframes" / "03.png").write_bytes(png + b"walk")
    provider.image_to_video.side_effect = None
    provider.image_to_video.return_value = {
        "payload": {"video_url": media.store("fog-harbor", "video", b"\0\0\0\x18ftypisom")["url"]}
    }
    smoke(provider, "video", board, tmp_path, "ffmpeg", {3})
    req = provider.image_to_video.call_args.args[0]
    walk = json.loads(board.read_text(encoding="utf8"))["shots"][2]
    assert req["prompt"] == walk["motion_prompt"] and req["seed"] == walk["video_seed"]


@pytest.mark.needs_ffmpeg
def test_handoff_reverses_placement_and_plays_collection_forward(tmp_path):
    from scripts.smoke_comfyui_sample import join_handoff

    # Each frame in the tiny source has a distinguishable level of grey.
    src = tmp_path / "ramp.mkv"
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=black:s=32x32:r=24,geq=lum='30+40*N':cb=128:cr=128",
            "-frames:v",
            "3",
            "-c:v",
            "ffv1",
            str(src),
        ],
        check=True,
    )
    clip = tmp_path / "result.mp4"
    clip.write_bytes(join_handoff("ffmpeg", src, src))
    frames = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(clip),
            "-vf",
            "scale=1:1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "-",
        ]
    )
    assert len(frames) == 6
    assert frames[0] > frames[1] > frames[2]
    assert abs(frames[2] - frames[3]) <= 2
    assert frames[3] < frames[4] < frames[5]


def test_switch_video_profile_invalidates_only_tracked_preview(tmp_path):
    import hashlib

    from comicdrama.generation_metrics import record_render
    from scripts.smoke_comfyui_sample import video_is_current

    frame = tmp_path / "keyframes/01.png"
    frame.parent.mkdir()
    frame.write_bytes(b"reviewed")
    record_render(
        tmp_path,
        {
            "stage": "video",
            "shot": 1,
            "video_profile": "wan22_5b",
            "first_frame_sha256": hashlib.sha256(b"reviewed").hexdigest(),
        },
    )
    assert video_is_current(tmp_path, 1, "wan22_5b")
    assert not video_is_current(tmp_path, 1, "wan22_14b_fp8")
    assert video_is_current(tmp_path, 1)  # mixed-profile assembly
