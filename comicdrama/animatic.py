"""Local timed keyframe preview, independent of video inference."""

import tempfile
from pathlib import Path
from typing import Any

from .compose import FilmPlan, VoiceCue, _binary, _run, render_film


def render_animatic(
    shots: list[dict[str, Any]],
    images: list[Path],
    *,
    ffmpeg: str = "ffmpeg",
    ratio: str = "9:16",
    voices: list[VoiceCue] | None = None,
) -> bytes:
    if not shots or len(images) != len(shots):
        raise ValueError("预演需要每镜一张首帧")
    duration = [s["dur"] for s in shots]
    if any(type(n) is not int or n < 1 for n in duration):
        raise ValueError("镜头时长须为正整数秒")
    for n, image in enumerate(images, 1):
        if not image.is_file():
            raise ValueError(f"第 {n} 镜缺少首帧")
    ratio_key = str(ratio or "9:16").strip().split()[0]
    width, height = {
        "16:9": (640, 360),
        "1:1": (480, 480),
        "4:3": (640, 480),
        "3:4": (480, 640),
    }.get(ratio_key, (360, 640))
    scale = f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1"
    with tempfile.TemporaryDirectory() as tmp:
        plan = FilmPlan(total_seconds=sum(duration), voices=voices or [])
        start = 0
        for n, (shot, image, seconds) in enumerate(zip(shots, images, duration, strict=True), 1):
            clip = Path(tmp) / f"{n:03}.mp4"
            _run(
                [
                    _binary(ffmpeg),
                    "-nostdin",
                    "-v",
                    "error",
                    "-loop",
                    "1",
                    "-framerate",
                    "24",
                    "-i",
                    str(image),
                    "-map",
                    "0:v:0",
                    "-an",
                    "-vf",
                    scale,
                    "-frames:v",
                    str(seconds * 24),
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-pix_fmt",
                    "yuv420p",
                    str(clip),
                ]
            )
            plan.clips.append(clip)
            plan.clip_seconds.append(seconds)
            if shot.get("line"):
                plan.subtitles.append(
                    {"in": str(start), "out": str(start + seconds), "text": shot["line"]}
                )
            start += seconds
        return render_film(plan, ffmpeg=ffmpeg, ai_label="AI 分镜预演", subtitle_mode="burn")


def _motion_zoompan(move: str, frames: int) -> tuple[str, str, str]:
    denom = max(1, frames - 1)
    text = str(move or "").strip()
    center_x = "iw/2-(iw/zoom/2)"
    center_y = "ih/2-(ih/zoom/2)"
    if "固定" in text:
        return "1.0", "0", "0"
    if "拉" in text:
        return f"max(1.0,1.12-0.12*on/{denom})", center_x, center_y
    if "左" in text:
        return "1.12", f"(iw-iw/zoom)*(1-on/{denom})", center_y
    if "右" in text or "横移" in text or "横摇" in text:
        return "1.12", f"(iw-iw/zoom)*(on/{denom})", center_y
    if "上" in text:
        return "1.12", center_x, f"(ih-ih/zoom)*(1-on/{denom})"
    if "下" in text:
        return "1.12", center_x, f"(ih-ih/zoom)*(on/{denom})"
    return f"min(1.12,1+0.12*on/{denom})", center_x, center_y


def render_motion_clip(
    image: Path,
    *,
    duration: int,
    width: int,
    height: int,
    move: str = "微推",
    fps: int = 24,
    ffmpeg: str = "ffmpeg",
) -> bytes:
    """将单张关键帧通过 FFmpeg zoompan 合成为 Ken Burns 动态漫镜头（0 积分）。"""
    if not image.is_file():
        raise ValueError("缺少关键帧文件")
    if type(duration) is not int or duration < 1:
        raise ValueError("镜头时长须为正整数秒")
    even_w = max(16, width - (width % 2))
    even_h = max(16, height - (height % 2))
    frames = max(1, duration * fps)
    z_expr, x_expr, y_expr = _motion_zoompan(move, frames)
    scale_w = even_w * 2
    scale_h = even_h * 2
    vf = (
        f"scale={scale_w}:{scale_h}:force_original_aspect_ratio=increase,"
        f"crop={scale_w}:{scale_h},"
        f"zoompan=z='{z_expr}':x='{x_expr}':y='{y_expr}':d={frames}:s={even_w}x{even_h}:fps={fps},"
        "format=yuv420p"
    )
    with tempfile.TemporaryDirectory() as tmp:
        output = Path(tmp) / "motion.mp4"
        _run(
            [
                _binary(ffmpeg),
                "-y",
                "-nostdin",
                "-v",
                "error",
                "-loop",
                "1",
                "-framerate",
                "1",
                "-i",
                str(image),
                "-f",
                "lavfi",
                "-t",
                str(duration),
                "-i",
                "anullsrc=r=44100:cl=stereo",
                "-vf",
                vf,
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
                "-t",
                str(duration),
                str(output),
            ]
        )
        return output.read_bytes()
