"""硬字幕烧录与输出分辨率选项的验收用例（全部真跑本机 ffmpeg）。

覆盖两类新能力，以及「默认路径一个字节都不能变」的回归锁：
- `subtitle_mode=burn`：字幕进画面、输出不再有字幕流、视频轨必须重编码；
- `resolution=720p/1080p`：只缩不放，短边（竖屏宽度）不超过上限；
- 两者同时开启：两条滤镜一起生效，顺序是「先缩放再烧字幕」；
- `render_film` 的直通捷径（只看有没有配音/BGM/字幕就原样返回 concat 结果）在需要
  重编码时必须被绕开，否则用户选的分辨率会被静默丢弃。

事实分级：本文件断言的都是「已实测」的本机行为——期望值（720/1280、无字幕流、
烧录帧的亮度上限）全部按实测算出的固定值写死，不做前后自比。
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
from array import array
from pathlib import Path
from typing import Any

import pytest

from comicdrama.compose import (
    DEFAULT_RESOLUTION,
    DEFAULT_SUBTITLE_MODE,
    RESOLUTION_CAPS,
    SUBTITLE_MODES,
    FilmPlan,
    VoiceCue,
    mux_args,
    needs_reencode,
    parse_resolution,
    parse_subtitle_mode,
    render_film,
    scale_filter,
    srt_text,
    subtitle_filter,
)


@pytest.mark.parametrize("end", [None, "00:01:58", "00:01:59"])
def test_srt_falls_back_to_three_seconds_after_the_start(end):
    assert srt_text([{"in": "00:01:59", "out": end, "text": "听见了"}]) == (
        "1\n00:01:59,000 --> 00:02:02,000\n听见了\n"
    )


FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")
needs_ffmpeg = pytest.mark.skipif(FFMPEG is None, reason="硬字幕/分辨率验收必须真跑 ffmpeg")
needs_probe = pytest.mark.skipif(FFPROBE is None, reason="需要 ffprobe 核验轨道与分辨率")

SUBTITLE_TEXT = "烧进画面的字幕 HARDSUB 123"


def _run(args: list[str]) -> subprocess.CompletedProcess[bytes]:
    proc = subprocess.run(args, capture_output=True, check=False)
    assert proc.returncode == 0, proc.stderr.decode("utf-8", errors="replace")[-800:]
    return proc


def _make_clip(path: Path, width: int, height: int, seconds: float = 2.0) -> Path:
    """生成纯色竖屏素材：底色全是黑，烧字幕后的像素统计才能证明字真的进了画面。"""
    _run(
        [
            FFMPEG or "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"color=c=black:s={width}x{height}:d={seconds:.3f}:r=25",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=44100:cl=stereo",
            "-t",
            f"{seconds:.3f}",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(path),
        ]
    )
    return path


def _write_srt(path: Path) -> Path:
    path.write_text(f"1\n00:00:00,000 --> 00:00:02,000\n{SUBTITLE_TEXT}\n", encoding="utf-8")
    return path


def _streams(path: Path) -> list[dict[str, Any]]:
    proc = _run([FFPROBE or "ffprobe", "-v", "error", "-show_streams", "-of", "json", str(path)])
    streams: list[dict[str, Any]] = json.loads(proc.stdout.decode("utf-8"))["streams"]
    return streams


def _codec_types(path: Path) -> list[str]:
    return [str(item["codec_type"]) for item in _streams(path)]


def _video_size(path: Path) -> tuple[int, int]:
    stream = next(item for item in _streams(path) if item["codec_type"] == "video")
    return int(stream["width"]), int(stream["height"])


def _frame_luma(path: Path, at: float = 1.0) -> dict[str, float]:
    """取指定时刻一帧的 YMIN/YMAX：纯黑画面 YMIN=YMAX=16，白字烧进去 YMAX 会逼近 235。"""
    proc = _run(
        [
            FFMPEG or "ffmpeg",
            "-loglevel",
            "info",
            "-ss",
            f"{at:.3f}",
            "-i",
            str(path),
            "-frames:v",
            "1",
            "-vf",
            "signalstats,metadata=print",
            "-f",
            "null",
            "-",
        ]
    )
    stats: dict[str, float] = {}
    for line in proc.stderr.decode("utf-8", errors="replace").splitlines():
        if "lavfi.signalstats." not in line:
            continue
        key, _, value = line.split("lavfi.signalstats.", 1)[1].partition("=")
        if key in {"YMIN", "YMAX", "YAVG"}:
            stats[key] = float(value.strip())
    return stats


def _pairs(args: list[str]) -> set[tuple[str, str]]:
    """把参数序列折成相邻 (选项, 值) 对，便于断言某个选项确实配了某个值。"""
    return {(args[index], args[index + 1]) for index in range(len(args) - 1)}


@needs_ffmpeg
@pytest.mark.parametrize("level", [100, 25, 0])
def test_music_loop_keeps_selected_gain_after_round_trip(tmp_path: Path, level: int) -> None:
    binary = FFMPEG or "ffmpeg"
    base = _make_clip(tmp_path / "shot.mp4", 96, 128)
    music = tmp_path / "theme.wav"
    _run([binary, "-f", "lavfi", "-i", "sine=f=400:d=0.5", "-ac", "2", str(music)])
    result = tmp_path / "film.mp4"
    _run(mux_args(binary, base, result, bgm=music, levels={"bgm": level}, total_seconds=2))

    def energy(path: Path, start: str) -> float:
        samples = array("f")
        samples.frombytes(
            _run(
                [
                    binary,
                    "-ss",
                    start,
                    "-i",
                    str(path),
                    "-t",
                    "0.15",
                    "-vn",
                    "-ac",
                    "1",
                    "-ar",
                    "8000",
                    "-f",
                    "f32le",
                    "-",
                ]
            ).stdout
        )
        assert len(samples) == 1200
        return math.sqrt(sum(value * value for value in samples) / len(samples))

    expected = energy(music, "0.15") * level / 100
    # Check the original phrase and a later loop against the input's actual amplitude.
    for start in ("0.15", "1.65"):
        assert energy(result, start) == pytest.approx(expected, rel=0.025, abs=0.00001)


def _mux(base: Path, output: Path, srt: Path, **kwargs: Any) -> list[str]:
    args = mux_args(
        FFMPEG or "ffmpeg",
        base,
        output,
        subtitles=[{"in": "00:00", "out": "00:02", "text": SUBTITLE_TEXT}],
        srt=srt,
        total_seconds=2.0,
        **kwargs,
    )
    _run(args)
    return args


# ---------------------------------------------------------------- 纯函数：常量与归一化
def test_parsers_fall_back_to_defaults_without_raising():
    """非法值（空、None、大写的感叹号、未支持的 4k）一律退回默认，绝不抛异常。"""
    assert SUBTITLE_MODES == ("soft", "burn")
    assert RESOLUTION_CAPS == {"720p": 720, "1080p": 1080}
    assert DEFAULT_SUBTITLE_MODE == "soft"
    assert DEFAULT_RESOLUTION == "source"

    for raw in ("", None, "BURN!", "4k", 123, "  "):
        assert parse_subtitle_mode(raw) == "soft", raw
    assert parse_subtitle_mode("burn") == "burn"
    assert parse_subtitle_mode(" SOFT ") == "soft"

    for raw in ("", None, "BURN!", "4k", 0, "  "):
        assert parse_resolution(raw) == "source", raw
    assert parse_resolution("720p") == "720p"
    assert parse_resolution("1080P") == "1080p"


def test_scale_filter_only_shrinks_and_keeps_even_height():
    """按短边限幅且只缩不放；另一边用 -2 取偶数（H.264 要求）。"""
    assert scale_filter("source") == ""
    assert (
        scale_filter("720p")
        == "scale='if(lte(iw,ih),min(iw,720),-2)':'if(gt(iw,ih),min(ih,720),-2)':flags=lanczos"
    )
    assert (
        scale_filter("1080p")
        == "scale='if(lte(iw,ih),min(iw,1080),-2)':'if(gt(iw,ih),min(ih,1080),-2)':flags=lanczos"
    )
    # 非法分辨率等价于 source：不缩放，也不该让参数变脏。
    assert scale_filter("4k") == ""

    assert needs_reencode("soft", "source") is False
    assert needs_reencode("burn", "source") is True
    assert needs_reencode("soft", "720p") is True
    assert needs_reencode("burn", "1080p") is True
    assert needs_reencode("BURN!", "4k") is False


# ---------------------------------------------------------------- 回归锁：默认参数不变
def test_default_mode_keeps_stream_copy_and_soft_subtitle_mapping(tmp_path: Path):
    """默认（soft + source）仍是「视频直通 + 字幕软封装」，一个新开关都不许漏出来。"""
    args = mux_args(
        "ffmpeg",
        tmp_path / "base.mp4",
        tmp_path / "out.mp4",
        subtitles=[{"in": "00:00", "out": "00:02", "text": SUBTITLE_TEXT}],
        srt=tmp_path / "subs.srt",
        total_seconds=2.0,
    )
    pairs = _pairs(args)
    # 无配音、无 BGM 时：base=0、srt=1、静音底轨=2。
    assert ("-map", "1:s") in pairs, "软字幕轨仍要封进容器"
    assert ("-c:s", "mov_text") in pairs
    assert ("-c:v", "copy") in pairs, "默认不重编码"
    assert "-vf" not in args, "默认不该有视频滤镜"
    assert "libx264" not in args
    assert "-movflags" not in args
    # 末尾那条 -t 才是输出时长锁（前面 lavfi 输入也有一个 -t，不能直接 index）。
    assert args[-3:] == ["-t", "2.000", str(tmp_path / "out.mp4")]


@pytest.mark.needs_ffmpeg
@needs_ffmpeg
@needs_probe
@pytest.mark.parametrize("resolution", ["720p", "1080p"])
def test_scaled_soft_export_keeps_mov_text_subtitle_track(tmp_path: Path, resolution: str):
    base = _make_clip(tmp_path / "base.mp4", 1152, 1296)
    output = tmp_path / "soft.mp4"
    args = _mux(base, output, _write_srt(tmp_path / "subs.srt"), resolution=resolution)
    assert ("-map", "1:s") in _pairs(args)
    assert ("-c:s", "mov_text") in _pairs(args)
    assert "-vf" in args
    assert _video_size(output)[0] == int(resolution[:-1])
    assert [
        stream["codec_name"] for stream in _streams(output) if stream["codec_type"] == "subtitle"
    ] == ["mov_text"]


# ---------------------------------------------------------------- 烧录
@needs_ffmpeg
@needs_probe
def test_burn_mode_removes_subtitle_stream_and_reencodes_video(tmp_path: Path):
    """burn：字幕进画面，输出不能再有字幕流，视频轨必须是重编码而不是 direct copy。"""
    base = _make_clip(tmp_path / "base.mp4", 1080, 1920)
    srt = _write_srt(tmp_path / "subs.srt")

    soft_out = tmp_path / "soft.mp4"
    soft_args = _mux(base, soft_out, srt)
    assert "-c:s" in soft_args
    assert "subtitle" in _codec_types(soft_out), "软字幕应当作为一条独立字幕轨存在"
    soft_luma = _frame_luma(soft_out)
    assert soft_luma["YMAX"] <= 30, "软字幕不进画面：画面仍是纯黑（YMAX 实测 16）"

    burn_out = tmp_path / "burn.mp4"
    burn_args = _mux(base, burn_out, srt, subtitle_mode="burn")
    assert "subtitle" not in _codec_types(burn_out), "烧录后不该再有一条重复的软字幕轨"
    assert ("-c:v", "copy") not in _pairs(burn_args)
    assert "-c:v" in burn_args and "libx264" in burn_args
    assert "-movflags" in burn_args and "+faststart" in burn_args
    burn_luma = _frame_luma(burn_out)
    assert burn_luma["YMAX"] >= 200, "白字烧进画面后亮度上限应接近 235（实测 243）"
    assert _video_size(burn_out) == (1080, 1920), "burn 不改分辨率"


# ---------------------------------------------------------------- 分辨率
@needs_ffmpeg
@needs_probe
def test_resolution_cap_downscales_and_never_upscales(tmp_path: Path):
    """1080 宽竖屏压到 720 宽；720 宽素材选 1080p 不会被放大（仍 720 宽）。"""
    big = _make_clip(tmp_path / "big.mp4", 1080, 1920)
    small = _make_clip(tmp_path / "small.mp4", 720, 1280)
    srt = _write_srt(tmp_path / "subs.srt")

    to_720 = tmp_path / "to_720.mp4"
    _mux(big, to_720, srt, resolution="720p")
    assert _video_size(to_720) == (720, 1280), "1080x1920 按短边上限缩到 720x1280"

    to_1080 = tmp_path / "to_1080.mp4"
    _mux(small, to_1080, srt, resolution="1080p")
    assert _video_size(to_1080) == (720, 1280), "小素材不放大：宽度仍是 720"

    source = tmp_path / "source.mp4"
    _mux(big, source, srt, resolution="source")
    assert _video_size(source) == (1080, 1920), "source 保持原始分辨率"


# ---------------------------------------------------------------- 两者同时开启
@needs_ffmpeg
@needs_probe
def test_burn_with_720p_applies_both_scale_and_subtitle(tmp_path: Path):
    """burn + 720p：分辨率对、字也真的进画面，不能只有一个生效。

    顺序必须是「先缩放再烧字幕」：反过来字会跟着画面一起缩小，字号看起来小一圈。
    """
    base = _make_clip(tmp_path / "base.mp4", 1080, 1920)
    srt = _write_srt(tmp_path / "subs.srt")
    out = tmp_path / "burn720.mp4"
    args = _mux(base, out, srt, subtitle_mode="burn", resolution="720p")

    vf = args[args.index("-vf") + 1]
    assert vf.index("scale=") < vf.index("subtitles="), "先缩放再烧字幕"
    assert _video_size(out) == (720, 1280)
    assert "subtitle" not in _codec_types(out)
    assert _frame_luma(out)["YMAX"] >= 200, "缩放后字幕仍要画在画面里"


# ---------------------------------------------------------------- 路径转义
def test_subtitle_filter_escapes_windows_drive_colon():
    srt = Path("C:/字幕 目录 with space/subs file.srt")
    assert subtitle_filter(srt) == r"subtitles='C\:/字幕 目录 with space/subs file.srt'"


@needs_ffmpeg
@needs_probe
def test_burn_subtitles_from_path_with_spaces(tmp_path: Path):
    """用本机临时路径验证含空格与中文的字幕文件能烧进画面。"""
    folder = tmp_path / "字幕 目录 with space"
    folder.mkdir()
    srt = _write_srt(folder / "subs file.srt")

    base = _make_clip(tmp_path / "base.mp4", 320, 240)
    out = tmp_path / "spaced.mp4"
    args = _mux(base, out, srt, subtitle_mode="burn")
    assert subtitle_filter(srt) in args[args.index("-vf") + 1]
    assert _frame_luma(out)["YMAX"] >= 200


# ---------------------------------------------------------------- render_film 直通捷径
@needs_ffmpeg
@needs_probe
def test_render_film_bypasses_passthrough_when_reencode_is_needed(tmp_path: Path):
    """没有配音/BGM/字幕时 render_film 原本直接返回 concat 结果（只搬 bytes）。

    这条捷径不会重编码，所以「只改分辨率」的请求一旦踩上去就会被静默忽略；
    需要重编码时必须绕开它。烧字幕时因为有字幕项本来就走 mux，这里一并验证字节确实变了。
    """
    clip = _make_clip(tmp_path / "clip.mp4", 1080, 1920)
    plan = FilmPlan(clips=[clip], total_seconds=2.0)

    passthrough = render_film(plan, ffmpeg=FFMPEG or "ffmpeg")
    passthrough_path = tmp_path / "passthrough.mp4"
    passthrough_path.write_bytes(passthrough)
    assert _video_size(passthrough_path) == (1080, 1920)

    scaled = render_film(plan, ffmpeg=FFMPEG or "ffmpeg", resolution="720p")
    scaled_path = tmp_path / "scaled.mp4"
    scaled_path.write_bytes(scaled)
    assert _video_size(scaled_path) == (720, 1280), "分辨率必须真的生效，不能被直通吞掉"
    assert scaled != passthrough

    plan.subtitles = [{"in": "00:00", "out": "00:02", "text": SUBTITLE_TEXT}]
    burned = render_film(plan, ffmpeg=FFMPEG or "ffmpeg", subtitle_mode="burn")
    burned_path = tmp_path / "burned.mp4"
    burned_path.write_bytes(burned)
    assert burned != clip.read_bytes()
    assert "subtitle" not in _codec_types(burned_path)
    assert _frame_luma(burned_path)["YMAX"] >= 200


def test_concat_listing_uses_absolute_paths(tmp_path, monkeypatch):
    """concat 列表必须写绝对路径。

    真实整集踩到过：数据目录是相对路径 `.runtime/...` 时，列表里的相对条目会被
    concat 解复用器按「列表文件所在目录」解析成 `<临时目录>/.runtime/...`，
    ffmpeg 报 `Impossible to open`，16 次生成全部白等。测试里用 pytest 的绝对
    tmp_path 一直没暴露，所以这里专门用相对路径断言。
    """
    import comicdrama.compose as compose_mod
    from comicdrama.compose import FilmPlan

    monkeypatch.chdir(tmp_path)
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"0" * 16)
    relative = Path("clip.mp4")  # 相对当前目录

    captured: dict[str, str] = {}

    def fake_run(args):
        if "concat" in args:
            listing = Path(args[args.index("-i") + 1])
            captured["content"] = listing.read_text(encoding="utf-8")
        # 后续步骤会读产出的文件：把假输出写到最后那个路径上。
        Path(args[-1]).write_bytes(b"out")
        return b"out"

    monkeypatch.setattr(compose_mod, "_run", fake_run)
    plan = FilmPlan(clips=[relative], total_seconds=2.0)
    compose_mod.render_film(plan, ffmpeg="ffmpeg")

    content = captured["content"]
    assert str(clip.resolve().as_posix()) in content.replace("\\", "/")
    assert "file 'clip.mp4'" not in content, "相对路径会让 ffmpeg 按列表目录解析"


@needs_ffmpeg
@needs_probe
@pytest.mark.parametrize(
    "sound,subtitle_mode",
    [("original", "none"), ("original", "soft"), ("original", "burn"), ("mix", "soft")],
)
def test_mixed_shots_keep_canvas_timestamps_frames_and_audio(
    tmp_path: Path, sound: str, subtitle_mode: str
):
    binary = FFMPEG or "ffmpeg"
    first, second = tmp_path / "portrait.mp4", tmp_path / "wide.mp4"
    _run(
        [
            binary,
            "-f",
            "lavfi",
            "-i",
            "color=red:s=160x288:r=24:d=1",
            "-c:v",
            "libx264",
            "-video_track_timescale",
            "24000",
            str(first),
        ]
    )
    # The second shot is too short for its slot. It has a different aspect ratio, FPS, time base,
    # and an audio track, while the first shot has no original audio.
    _run(
        [
            binary,
            "-f",
            "lavfi",
            "-i",
            "color=blue:s=160x96:r=16:d=0.75",
            "-f",
            "lavfi",
            "-i",
            "sine=f=600:d=0.75",
            "-c:v",
            "libx264",
            "-video_track_timescale",
            "16384",
            "-c:a",
            "aac",
            str(second),
        ]
    )
    plan = FilmPlan(clips=[first, second], clip_seconds=[1, 1], total_seconds=2)
    if sound == "mix":
        for name, frequency in [("music", 300), ("voice", 900)]:
            _run(
                [
                    binary,
                    "-f",
                    "lavfi",
                    "-i",
                    f"sine=f={frequency}:d=0.5",
                    str(tmp_path / f"{name}.wav"),
                ]
            )
        plan.bgm = tmp_path / "music.wav"
        plan.voices = [VoiceCue(tmp_path / "voice.wav", 1000, 500)]
        plan.levels = {"voice": 100, "bgm": 35}
    if subtitle_mode != "none":
        plan.subtitles = [{"in": "00:01", "out": "00:02", "text": "ending"}]
    result = tmp_path / "mixed.mp4"
    result.write_bytes(render_film(plan, subtitle_mode=subtitle_mode))
    streams = _streams(result)
    assert [s["codec_type"] for s in streams] == (
        ["video", "audio", "subtitle"] if subtitle_mode == "soft" else ["video", "audio"]
    )
    assert [float(s["duration"]) for s in streams[:2]] == pytest.approx([2, 2], abs=0.025)
    frames = json.loads(
        _run(
            [
                FFPROBE or "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_frames",
                "-show_entries",
                "frame=width,height,best_effort_timestamp_time",
                "-of",
                "json",
                str(result),
            ]
        ).stdout
    )["frames"]
    assert len(frames) == 48
    assert {(f["width"], f["height"]) for f in frames} == {(160, 288)}
    assert [float(f["best_effort_timestamp_time"]) for f in frames] == pytest.approx(
        [i / 24 for i in range(48)], abs=0.000002
    )

    raw = _run(
        [
            binary,
            "-v",
            "error",
            "-i",
            str(result),
            "-map",
            "0:v:0",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "-",
        ]
    ).stdout

    def pixel(frame: int, x: int, y: int) -> bytes:
        start = 3 * (frame * 160 * 288 + y * 160 + x)
        return raw[start : start + 3]

    assert pixel(23, 80, 10)[0] > 235  # First shot fills the canvas up to its last frame.
    for index in (24, 47):
        assert (
            max(pixel(index, 80, 10)) < 8
        )  # Full landscape image is letterboxed and held until the cut.
        assert pixel(index, 4, 144)[2] > 235

    samples = array("f")
    samples.frombytes(
        _run(
            [
                binary,
                "-v",
                "error",
                "-i",
                str(result),
                "-map",
                "0:a:0",
                "-ar",
                "8000",
                "-ac",
                "1",
                "-f",
                "f32le",
                "-",
            ]
        ).stdout
    )

    def amplitude(at: float, frequency: int) -> float:
        block = samples[round(at * 8000) : round(at * 8000) + 800]
        return (
            2
            * math.hypot(
                sum(x * math.cos(2 * math.pi * frequency * i / 8000) for i, x in enumerate(block)),
                sum(x * math.sin(2 * math.pi * frequency * i / 8000) for i, x in enumerate(block)),
            )
            / len(block)
        )

    if sound == "mix":
        assert amplitude(0.25, 300) > 0.02 and amplitude(1.8, 300) > 0.02  # BGM loops to the end.
        assert (
            amplitude(0.25, 900) < 0.002 and amplitude(1.2, 900) > 0.07
        )  # Voice enters at its cue.
        assert amplitude(1.2, 600) < 0.002  # The selected mix replaces original sound.
    else:
        assert amplitude(0.25, 600) < 0.002 and amplitude(1.2, 600) > 0.07
        assert amplitude(1.87, 600) < 0.002  # Silent padding for the short clip.


@needs_ffmpeg
@needs_probe
def test_matching_streams_keep_original_copy_command(tmp_path: Path, monkeypatch):
    import comicdrama.compose as compose

    first, second = (_make_clip(tmp_path / f"{i}.mp4", 96, 128, 1) for i in range(2))
    original = compose._run
    calls = []

    def record(args):
        calls.append(args)
        original(args)

    monkeypatch.setattr(compose, "_run", record)
    assert render_film(FilmPlan(clips=[first, second], clip_seconds=[1, 1], total_seconds=2))
    assert len(calls) == 1
    assert ("-f", "concat") in _pairs(calls[0]) and ("-c", "copy") in _pairs(calls[0])


@needs_ffmpeg
@needs_probe
def test_different_time_base_alone_cannot_enter_copy_path(tmp_path: Path):
    first = _make_clip(tmp_path / "a.mp4", 96, 128, 1)
    second = tmp_path / "b.mp4"
    _run(
        [
            FFMPEG or "ffmpeg",
            "-i",
            str(first),
            "-c",
            "copy",
            "-video_track_timescale",
            "90000",
            str(second),
        ]
    )
    result = tmp_path / "timebase.mp4"
    result.write_bytes(
        render_film(FilmPlan(clips=[first, second], clip_seconds=[1, 1], total_seconds=2))
    )
    assert [float(s["duration"]) for s in _streams(result)] == pytest.approx([2, 2], abs=0.025)
    frames = json.loads(
        _run(
            [
                FFPROBE or "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_frames",
                "-show_entries",
                "frame=best_effort_timestamp_time",
                "-of",
                "json",
                str(result),
            ]
        ).stdout
    )["frames"]
    assert [float(f["best_effort_timestamp_time"]) for f in frames] == pytest.approx(
        [i / 25 for i in range(50)], abs=0.000002
    )


@needs_ffmpeg
@needs_probe
def test_landscape_720p_export_caps_short_edge_and_animatic_reads_chinese_ratio(tmp_path: Path):
    from comicdrama.animatic import render_animatic
    from comicdrama.sample_media import sample_image_bytes

    wide = _make_clip(tmp_path / "wide.mp4", 1920, 1080, 1)
    scaled_out = tmp_path / "wide_720p.mp4"
    _mux(wide, scaled_out, _write_srt(tmp_path / "subs.srt"), resolution="720p")
    assert _video_size(scaled_out) == (1280, 720)

    img = tmp_path / "frame.png"
    img.write_bytes(sample_image_bytes("wide", width=128, height=72))
    animatic_out = tmp_path / "animatic.mp4"
    animatic_out.write_bytes(render_animatic([{"dur": 1}], [img], ratio="16:9 横屏"))
    assert _video_size(animatic_out) == (640, 360)


@needs_ffmpeg
@needs_probe
def test_motion_clip_and_bgm_ducking_afade_compose(tmp_path: Path):
    from comicdrama.animatic import _motion_zoompan, render_motion_clip
    from comicdrama.sample_media import sample_image_bytes

    img = tmp_path / "keyframe.png"
    zoom, x, y = _motion_zoompan("缓慢横移", 96)
    assert "on" in x and "on" not in y and "on" not in zoom
    img.write_bytes(sample_image_bytes("motion", width=180, height=320))
    for move in ("推进", "左摇"):
        raw = render_motion_clip(img, duration=4, width=360, height=640, move=move)
        clip = tmp_path / f"{move}.mp4"
        clip.write_bytes(raw)
        assert _video_size(clip) == (360, 640)
        assert {"video", "audio"} <= set(_codec_types(clip))

    voice = tmp_path / "voice.wav"
    bgm = tmp_path / "bgm.wav"
    _run(
        [
            FFMPEG or "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=f=440:d=1",
            str(voice),
        ]
    )
    _run(
        [
            FFMPEG or "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=f=220:d=4",
            str(bgm),
        ]
    )
    clip = tmp_path / "推进.mp4"
    args = mux_args(
        FFMPEG or "ffmpeg",
        clip,
        tmp_path / "ducked.mp4",
        voices=[VoiceCue(voice, 0, 1000)],
        bgm=bgm,
        total_seconds=4.0,
    )
    joined = " ".join(args)
    assert "sidechaincompress" in joined and "afade=" in joined
    rendered = render_film(
        FilmPlan(
            clips=[clip],
            clip_seconds=[4],
            voices=[VoiceCue(voice, 0, 1000)],
            bgm=bgm,
            total_seconds=4.0,
        )
    )
    assert len(rendered) > 1024
