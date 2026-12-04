"""Validate an uploaded BGM before persisting it or binding it to a project."""

import io
import shutil
import subprocess
import tempfile
import wave
from pathlib import Path

from .errors import AppError
from .liblib.assets import media_extension

_UNREADABLE = "无法读取有效音轨，请重新导出 MP3、WAV、OGG 或 M4A 后上传。"


def validate_bgm(data: bytes, ffmpeg: str) -> None:
    ext = media_extension("audio", data)
    if ext == "wav":
        try:
            with wave.open(io.BytesIO(data)) as audio:
                frames = audio.getnframes()
                expected = frames * audio.getnchannels() * audio.getsampwidth()
                if not frames or audio.getframerate() <= 0 or expected > len(data):
                    raise AppError("bgm_decode", _UNREADABLE, 400)
                if len(audio.readframes(frames)) != expected:
                    raise AppError("bgm_decode", _UNREADABLE, 400)
                return
        except (EOFError, wave.Error) as exc:
            # Compressed or float WAVs require the same decoder as the other formats.
            if "unknown" not in str(exc).lower() or "format" not in str(exc).lower():
                raise AppError("bgm_decode", _UNREADABLE, 400) from exc
    binary = shutil.which(ffmpeg)
    if not binary:
        raise AppError(
            "bgm_decoder_unavailable",
            "此音频需要 FFmpeg 解码，请安装 FFmpeg 或上传标准 PCM WAV。",
            503,
        )
    demuxer = {"wav": "wav", "mp3": "mp3", "ogg": "ogg", "m4a": "mov"}[ext]
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp) / ("music." + ext)
        path.write_bytes(data)
        try:
            completed = subprocess.run(
                [
                    binary,
                    "-nostdin",
                    "-v",
                    "error",
                    "-xerror",
                    "-abort_on",
                    "empty_output",
                    "-err_detect",
                    "explode",
                    "-f",
                    demuxer,
                    "-protocol_whitelist",
                    "file,pipe",
                    "-i",
                    str(path),
                    "-map",
                    "0:a:0",
                    "-vn",
                    "-f",
                    "null",
                    "-",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=60,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise AppError("bgm_decode", "音频校验超时，请裁剪或重新导出后上传。", 400) from exc
        except OSError as exc:
            raise AppError(
                "bgm_decoder_unavailable", "无法启动音频解码器，请检查 FFmpeg 配置。", 503
            ) from exc
        if completed.returncode:
            raise AppError("bgm_decode", _UNREADABLE, 400)
