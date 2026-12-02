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
    width, height = {
        "16:9": (640, 360),
        "1:1": (480, 480),
        "4:3": (640, 480),
        "3:4": (480, 640),
    }.get(ratio, (360, 640))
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
