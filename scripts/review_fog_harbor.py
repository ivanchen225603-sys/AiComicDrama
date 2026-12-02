"""Prepare an offline shot review, animatic or version-bound review decision."""

import argparse
import json
import subprocess
import sys
from html import escape
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if __package__ in (None, ""):
    sys.path.insert(0, str(ROOT))

# ruff: noqa: E402
from comicdrama.animatic import render_animatic
from comicdrama.compose import VoiceCue
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.generation_metrics import file_lock, read_metrics
from comicdrama.shot_review import DECISIONS, continuity_notes, current_review
from scripts.sample_review import decide, digest, reviews
from scripts.smoke_comfyui_sample import read_storyboard, save_file


def inspect_clip(clip, folder, ffmpeg):
    probe = Path(ffmpeg).with_name("ffprobe" + Path(ffmpeg).suffix)
    pts = json.loads(
        subprocess.check_output(
            [
                str(probe),
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_frames",
                "-show_entries",
                "frame=best_effort_timestamp_time",
                "-of",
                "json",
                str(clip),
            ]
        )
    )
    frames = pts["frames"]
    if not frames:
        raise ValueError(f"{clip.name} 没有可解码的视频帧")
    selects = [0, (len(frames) - 1) // 2, len(frames) - 1]
    output = []
    for label, index in zip(("首", "中", "尾"), selects, strict=True):
        target = folder / f"{clip.stem}-{label}.jpg"
        subprocess.run(
            [
                ffmpeg,
                "-v",
                "error",
                "-y",
                "-i",
                str(clip),
                "-vf",
                f"select=eq(n\\,{index}),scale=180:-2",
                "-frames:v",
                "1",
                "-q:v",
                "3",
                str(target),
            ],
            check=True,
        )
        pts = float(frames[index]["best_effort_timestamp_time"]) - float(
            frames[0]["best_effort_timestamp_time"]
        )
        output.append(
            f'<button type="button" data-seek="{pts:.6f}"><img alt="{label}帧" src="{target.name}"><span>{label} · {pts:.3f}s</span></button>'
        )
    return "".join(output)


def candidate_history(runs, folder):
    entries = []
    profiles = {}
    for run in runs:
        digest_value = run.get("video_sha256", "")
        if len(digest_value) != 64 or any(c not in "0123456789abcdef" for c in digest_value):
            continue
        url = f"versions/{digest_value}.mp4"
        if not (folder / url).is_file():
            continue
        profile = str(run.get("video_profile", "未知档位"))
        seconds = run.get("execution_seconds")
        elapsed = f"{seconds:.1f} 秒" if isinstance(seconds, (int, float)) else "未采集"
        key = (run.get("first_frame_sha256"), run.get("motion_sha256"), run.get("seed"))
        entries.append(
            f'<li><a href="{url}">{escape(profile)}</a> · seed {escape(str(key[2]))} · 执行 {elapsed}</li>'
        )
        if all(key[:2]) and key[2] is not None:
            profiles.setdefault(key, {})[profile] = (url, elapsed)
    if not entries:
        return ""
    html = "<details><summary>视频候选与耗时</summary><ul>" + "".join(entries) + "</ul></details>"
    for (_, _, seed), pair in profiles.items():
        if {"wan22_5b", "wan22_14b_fp8"} <= pair.keys():
            html += f"<details><summary>对照同一首帧、动作提示与种子 {seed}</summary>"
            for profile in ("wan22_5b", "wan22_14b_fp8"):
                url, elapsed = pair[profile]
                html += f'<figure><figcaption>{profile} · 执行 {elapsed}</figcaption><video controls playsinline preload="none" src="{url}"></video></figure>'
            html += "</details>"
    return html


def version_line(path, kind, history, n, rework):
    version = digest(path)
    r = current_review({"takeReviews": history}, kind, version) or {}
    label = escape(r.get("decision", "待审"))
    if r and r["decision"] != "通过":
        rework.append(
            {
                "shot": n,
                "action": "edit"
                if r["decision"] == "剪辑要改"
                else "keyframe"
                if kind == "image"
                else "video",
                **r,
            }
        )
    fields = " · ".join(escape(r[k]) for k in ("fix", "keep") if r.get(k))
    return f"<details><summary>{label} · 查看版本</summary><code>{version}</code><p>{fields}</p></details>"


def export_board(shots, output, ffmpeg):
    folder = output / "review"
    folder.mkdir(exist_ok=True, parents=True)
    cards = []
    all_runs = read_metrics(output).get("runs", [])
    rework = []
    for n, s in enumerate(shots, 1):
        frame = output / f"keyframes/{n:02}.png"
        clip = output / f"videos/{n:02}.mp4"
        history = reviews(output, n)

        picture = (
            (
                f'<img class="still" src="../keyframes/{n:02}.png" alt="第 {n} 镜首帧">'
                + version_line(frame, "image", history, n, rework)
            )
            if frame.is_file()
            else '<p class="missing">首帧待生成</p>'
        )
        props = "".join(
            "<li>"
            + escape(
                " · ".join(r[k] for k in ("prop", "location", "state", "visibility"))
                + ((" · " + r["change"]) if r["change"] else "")
            )
            + "</li>"
            for r in s.get("propBeats", [])
        )
        prev = next(
            (
                r
                for r in reversed(history)
                if r["kind"] == "image" and frame.exists() and r["version"] != digest(frame)
            ),
            None,
        )
        if prev:
            picture += f'<details><summary>对照上次审看的首帧</summary><img class="still" src="versions/{escape(prev["version"])}.png" alt="上次首帧"></details>'
        video = ""
        if clip.is_file():
            video = (
                f'<video controls playsinline loop preload="metadata" src="../videos/{n:02}.mp4"></video><div class="frames">'
                + inspect_clip(clip, folder, ffmpeg)
                + "</div>"
                + version_line(clip, "video", history, n, rework)
            )
        video += candidate_history([r for r in all_runs if r.get("shot") == n], folder)
        cards.append(
            f"<article><h2>{n:02}　{escape(s['size'])} · {s['dur']} 秒</h2>{picture}<p>{escape(s['desc'])}</p><ul>{props}</ul>{video}</article>"
        )
    save_file(
        folder / "rework.json", (json.dumps(rework, ensure_ascii=False, indent=2) + "\n").encode()
    )
    warnings = "".join("<p>" + escape(w) + "</p>" for w in continuity_notes(shots))
    anchors = "".join(
        f'<figure><img src="../anchors/{name}.png" alt="{role}定妆图"><figcaption>{role}</figcaption></figure>'
        for role, name in (("林砚", "lin-yan"), ("周叙", "zhou-xu"))
        if (output / f"anchors/{name}.png").is_file()
    )
    metrics = read_metrics(output)
    attempts = [r for r in metrics.get("runs", []) if r.get("stage") == "video"]
    legacy = [r for r in metrics.get("assets", []) if str(r.get("item", "")).startswith("i2v/")]
    times = [
        r[k]
        for rows, k in ((attempts, "execution_seconds"), (legacy, "comfy_execution_seconds"))
        for r in rows
        if isinstance(r.get(k), (int, float))
    ]
    summary = (
        f"已记录视频生成 {len(attempts) + len(legacy)} 次"
        + (
            f"，其中 {len(times)} 次的 ComfyUI 执行合计 {sum(times):.1f} 秒"
            if times
            else "，执行耗时未采集"
        )
        if attempts or legacy
        else "此目录没有视频生成耗时记录"
    )
    link = '<a href="animatic.mp4">播放首帧预演</a>' if (folder / "animatic.mp4").exists() else ""
    style = """body{background:#101719;color:#e7efed;font:16px/1.5 system-ui;margin:0 auto;padding:32px;max-width:1440px}h1,h2{font-weight:650}a,summary{color:#a5d9cf}small,figcaption{color:#b2c2c0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:16px}article{background:#1d292d;padding:16px;border-radius:8px}h2{font-size:18px;margin:0 0 12px}.still,video{width:100%;max-height:340px;object-fit:contain;background:#101516}.frames,.anchors{display:flex;gap:5px}.anchors figure{margin:0 8px 20px 0}.anchors img{max-width:140px;max-height:180px}.frames button{flex:1;min-width:0;padding:2px;border:0;color:inherit;background:#29383e;cursor:pointer}.frames img{width:100%}code{overflow-wrap:anywhere}ul{padding-left:1.1em}.missing{color:#bed1ca}"""
    page = f'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>雾港来信 · 逐镜审看</title><style>{style}</style><main><h1>雾港来信 · 逐镜审看</h1><p>{len(shots)} 镜 · {sum(s["dur"] for s in shots)} 秒　{link}</p><div class="anchors">{anchors}</div><p>{summary}</p>{warnings}<section class="grid">{"".join(cards)}</section></main><script>document.onclick=e=>{{const b=e.target.closest("[data-seek]");if(b){{const v=b.closest("article").querySelector("video");v.pause();v.currentTime=Number(b.dataset.seek);}}}};</script></html>'
    save_file(folder / "index.html", page.encode())


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("action", choices=["board", "animatic", "decide"])
    ap.add_argument(
        "--storyboard", type=Path, default=ROOT / "scripts/storyboards/fog-harbor-10x3.json"
    )
    ap.add_argument("--out", type=Path, default=ROOT / "out/fog-harbor-10x3")
    ap.add_argument("--shot", type=int)
    ap.add_argument("--kind", choices=["image", "video"], default="image")
    ap.add_argument("--version")
    ap.add_argument("--decision", choices=sorted(DECISIONS))
    ap.add_argument("--fix", default="")
    ap.add_argument("--keep", default="")
    ap.add_argument("--at", type=float)
    ap.add_argument("--voices", type=Path, help="可选本地临时对白目录，按镜号命名 01.wav、02.wav")
    a = ap.parse_args()
    try:
        shots = read_storyboard(a.storyboard)
        ffmpeg = Settings(_env_file=ROOT / ".env").drama_ffmpeg
        with file_lock(a.out / ".render.lock", wait=False):
            if a.action == "decide":
                if not a.shot or not 1 <= a.shot <= len(shots) or not a.version or not a.decision:
                    ap.error("审看须指定 --shot、--version 和 --decision")
                decide(a.out, a.shot, a.kind, a.version, vars(a), shots[a.shot - 1]["dur"])
                print(f"第 {a.shot} 镜：{a.decision}")
            elif a.action == "animatic":
                images = [a.out / f"keyframes/{n:02}.png" for n in range(1, len(shots) + 1)]
                voices = []
                start = 0
                for n, s in enumerate(shots, 1):
                    if a.voices and s["line"]:
                        wav = a.voices / f"{n:02}.wav"
                        if not wav.is_file():
                            raise ValueError(f"缺少第 {n} 镜临时对白 {wav}")
                        voices.append(VoiceCue(wav, start, s["dur"] * 1000, f"镜{n}"))
                    start += s["dur"] * 1000
                save_file(
                    a.out / "review/animatic.mp4",
                    render_animatic(shots, images, ffmpeg=ffmpeg, voices=voices),
                )
            else:
                export_board(shots, a.out, ffmpeg)
    except (ValueError, OSError, AppError, subprocess.SubprocessError) as e:
        print(f"审片失败：{e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
