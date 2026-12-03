import subprocess

import pytest

from comicdrama.audio_upload import validate_bgm
from comicdrama.errors import AppError
from comicdrama.sample_media import sample_audio_bytes


@pytest.mark.needs_ffmpeg
@pytest.mark.parametrize("extension", ["mp3", "wav", "ogg", "m4a"])
def test_supported_music_formats_contain_decodable_audio(tmp_path, extension):
    audio = tmp_path / ("score." + extension)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=duration=0.2", str(audio)],
        check=True,
    )
    validate_bgm(audio.read_bytes(), "ffmpeg")


@pytest.mark.needs_ffmpeg
def test_video_only_mp4_is_rejected_as_music(tmp_path):
    video = tmp_path / "video.mp4"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=64x64:d=0.2", "-an", str(video)],
        check=True,
    )
    with pytest.raises(AppError) as exc:
        validate_bgm(video.read_bytes(), "ffmpeg")
    assert exc.value.code == "bgm_decode"


def test_wav_can_be_checked_without_ffmpeg(tmp_path):
    path = str(tmp_path / "no-ffmpeg")
    audio = sample_audio_bytes("music", seconds=0.2)
    validate_bgm(audio, path)
    with pytest.raises(AppError) as exc:
        validate_bgm(audio[:-128], path)
    assert exc.value.code == "bgm_decode"
    with pytest.raises(AppError) as exc:
        validate_bgm(b"ID3" + bytes(16), path)
    assert exc.value.code == "bgm_decoder_unavailable"
