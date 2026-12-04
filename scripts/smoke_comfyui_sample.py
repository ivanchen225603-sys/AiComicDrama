"""Generate the Fog Harbor sample, or run one stage against the configured ComfyUI."""

from __future__ import annotations

import argparse
import hashlib
import json
import secrets
import subprocess
import sys
import tempfile
import time
from contextlib import nullcontext
from pathlib import Path
from typing import Any

# Direct execution by path also works in a checkout without an editable install.
# ruff: noqa: E402
ROOT = Path(__file__).resolve().parents[1]
if __package__ in (None, ""):
    sys.path.insert(0, str(ROOT))

from comicdrama.compose import FilmPlan, render_film
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.generation_metrics import file_lock, read_metrics, record_render
from comicdrama.liblib.assets import media_extension
from comicdrama.media_store import DramaMediaStore
from comicdrama.providers.comfyui import ComfyUIProvider
from comicdrama.providers.remote import RemoteDramaConfig
from comicdrama.shot_review import continuity_notes, revision_prompt
from scripts.sample_review import archive_video, digest, pending_frames, reviews

CHARACTERS = {
    "林砚": ("lin-yan", "女性，深灰风衣，齐肩短发，左眉小疤", 3),
    "周叙": ("zhou-xu", "男性，藏青大衣，金丝眼镜，身形偏高", 7),
}
LOOK = {
    "style": "冷调写实漫剧，电影灯光，人物服装与五官保持一致",
    "res": "576x1024",
    "ratio": "9:16",
}


def save_file(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temp = Path(handle.name)
    try:
        temp.write_bytes(data)
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)
    print(f"已保存 {path}", flush=True)


def read_storyboard(path: Path) -> list[dict[str, Any]]:
    shots = json.loads(path.read_text(encoding="utf-8-sig"))["shots"]
    cast = set()
    if not 1 <= len(shots) <= 24 or sum(s["dur"] for s in shots) != 30:
        raise ValueError("《雾港来信》输入应有 1 至 24 个镜头，总时长为 30 秒")
    for index, shot in enumerate(shots, 1):
        refs = shot["refs"]
        roles = [r.removeprefix("@角色:") for r in refs if r.startswith("@角色:")]
        if (
            not roles
            or set(roles) - CHARACTERS.keys()
            or not any(r.startswith("@场景:") for r in refs)
        ):
            raise ValueError(f"镜头 {index} 缺少有效的角色或场景引用")
        if not shot["prompt"].strip() or type(shot["dur"]) is not int or shot["dur"] < 1:
            raise ValueError(f"镜头 {index} 缺少画面提示或有效时长")
        opening_roles = shot.get("opening_roles", roles)
        if (
            not isinstance(opening_roles, list)
            or (not opening_roles and not shot.get("visual_refs"))
            or any(r not in roles for r in opening_roles)
        ):
            raise ValueError(f"镜头 {index} 的起始画面角色必须属于本镜出场角色")
        for ref in shot.get("visual_refs", []):
            if (
                not isinstance(ref, dict)
                or type(ref.get("shot")) is not int
                or not 1 <= ref["shot"] < index
                or not isinstance(ref.get("use"), str)
                or not ref["use"].strip()
            ):
                raise ValueError(f"镜头 {index} 的画面参考须指定先前镜头编号和用途")
        if "handoff" in shot:
            beats = shot["handoff"]
            if (
                not isinstance(beats, dict)
                or set(beats) != {"place", "take"}
                or any(
                    not isinstance(beat, dict)
                    or type(beat.get("seconds")) is not int
                    or beat["seconds"] < 1
                    or type(beat.get("seed")) is not int
                    or not isinstance(beat.get("prompt"), str)
                    or not beat["prompt"].strip()
                    for beat in beats.values()
                )
                or sum(beat["seconds"] for beat in beats.values()) != shot["dur"]
            ):
                raise ValueError(
                    f"镜头 {index} 的放信和收信动作须分别指定动作、种子和时长，合计本镜时长"
                )
        cast.update(roles)
    if cast != CHARACTERS.keys():
        raise ValueError("分镜应包含林砚和周叙")
    return shots


def smoke(
    provider: ComfyUIProvider,
    stage: str,
    storyboard: Path,
    output: Path,
    ffmpeg: str,
    selected: set[int] | None = None,
    seed_override: int | None = None,
    bgm: Path | None = None,
) -> None:
    stats = provider.system_stats()
    print("ComfyUI", stats.get("system", {}).get("comfyui_version", ""), flush=True)
    for device in stats["devices"]:
        print(
            f"{device['name']}  显存 {(device.get('vram_free') or 0) / 2**30:.1f} GiB 可用 / "
            f"{(device.get('vram_total') or 0) / 2**30:.1f} GiB 总量",
            flush=True,
        )
    if stage == "health":
        return
    shots = read_storyboard(storyboard)
    for note in continuity_notes(shots):
        print(note)
    if selected and (min(selected) < 1 or max(selected) > len(shots)):
        raise ValueError(f"镜头编号超出 1 至 {len(shots)}")
    anchors = {role: output / "anchors" / (meta[0] + ".png") for role, meta in CHARACTERS.items()}
    frames = [output / "keyframes" / f"{i:02}.png" for i in range(1, len(shots) + 1)]
    videos = [output / "videos" / f"{i:02}.mp4" for i in range(1, len(shots) + 1)]
    owner = "fog-harbor"

    def seed_for(shot: dict[str, Any], stage_name: str) -> int:
        if seed_override is not None:
            return seed_override
        saved = shot.get(stage_name + "_seed", shot.get("seed"))
        return secrets.randbits(53) if saved is None else int(saved)

    def media_path(packet: dict[str, Any], kind: str) -> Path:
        url = packet["payload"][kind + "_url"]
        source = provider.media_store.path_for_url(owner, url)
        if not source:
            raise ValueError(f"无法读取已生成的素材 {url}")
        return source

    def export(packet: dict[str, Any], kind: str, path: Path) -> None:
        data = media_path(packet, kind).read_bytes()
        if "." + media_extension(kind, data) != path.suffix:
            raise ValueError(f"工作流返回的格式与 {path.suffix} 不符")
        save_file(path, data)

    if stage in ("all", "anchor"):
        for role, (_, description, seed) in CHARACTERS.items():
            if anchors[role].exists():
                continue
            asset = {
                "name": role,
                "seed": seed,
                "project_settings": LOOK,
                "prompt": f"单人定妆照，{role}，{description}。中性背景，正面半身，面部清晰，无文字。",
            }
            packet = provider.asset_candidates(asset, owner=owner)
            export(packet, "image", anchors[role])
            record_render(
                output,
                {
                    "stage": "anchor",
                    "role": role,
                    "seed": seed,
                    "prompt_id": packet["payload"].get("prompt_id"),
                },
            )

    if stage in ("all", "keyframe"):
        for path in anchors.values():
            if not path.is_file():
                raise ValueError(f"缺少 {path}，请先运行 --stage anchor")
        ids = {
            name: provider.media_store.store(owner, "image", p.read_bytes())["asset_id"]
            for name, p in anchors.items()
        }
        for i, shot in enumerate(shots):
            if selected and i + 1 not in selected:
                continue
            if not selected and frames[i].is_file():
                continue
            roles = [r.removeprefix("@角色:") for r in shot["refs"] if r.startswith("@角色:")]
            roles = shot.get("opening_roles", roles)
            direction = "；".join(
                f"参考图 {n} 为{r}（{CHARACTERS[r][1]}）" for n, r in enumerate(roles, 1)
            )
            ref_ids = [ids[r] for r in roles]
            for ref in shot.get("visual_refs", []):
                source = ref["shot"]
                image = frames[source - 1].read_bytes()
                ref_ids.append(provider.media_store.store(owner, "image", image)["asset_id"])
                direction += f"；参考图 {len(ref_ids)}：{ref['use']}"
            if roles:
                direction += "。保持人物相貌和服装"
            first_frame = provider.media_store.resolve(owner, ref_ids[0]).read_bytes()
            request = {
                **shot,
                "id": str(i + 1),
                "seed": seed_for(shot, "keyframe"),
                "project_settings": LOOK,
                "prompt": f"{direction}。{shot['prompt']}",
                "first_frame_asset_id": ref_ids[0],
                "anchor_media_ids": ref_ids,
            }
            start = time.monotonic()
            request["prompt"] = revision_prompt(
                {**shot, "takeReviews": reviews(output, i + 1)},
                "image",
                digest(frames[i]) if frames[i].is_file() else "",
                request["prompt"],
            )
            packet = provider.keyframe(request, owner=owner, first_frame=first_frame)
            export(packet, "image", frames[i])
            record_render(
                output,
                {
                    "stage": "keyframe",
                    "shot": i + 1,
                    "seed": request["seed"],
                    "prompt_id": packet["payload"].get("prompt_id"),
                    "elapsed_seconds": round(time.monotonic() - start, 3),
                    "sha256": hashlib.sha256(frames[i].read_bytes()).hexdigest(),
                },
            )

    if stage in ("all", "video"):
        for n, path in enumerate(frames, 1):
            if (not selected or n in selected) and not path.is_file():
                raise ValueError(f"缺少 {path}，请先运行 --stage keyframe")
        if provider.active_video_profile == "wan22_14b_fp8":
            pending = pending_frames(output, selected or set(range(1, len(shots) + 1)))
            if pending:
                msg = f"14B 首帧待审 {pending}。请先用 scripts/review_fog_harbor.py board 审图。"
                if stage == "all":
                    print(msg)
                    return
                raise ValueError(msg)
        for i, shot in enumerate(shots):
            if selected and i + 1 not in selected:
                continue
            if (
                not selected
                and videos[i].is_file()
                and video_is_current(output, i + 1, provider.active_video_profile)
            ):
                continue
            start = time.monotonic()
            request = {
                **shot,
                "id": str(i + 1),
                "seed": seed_for(shot, "video"),
                "project_settings": LOOK,
                "prompt": shot.get("motion_prompt")
                or f"{shot['desc']}。{shot['prompt']}。镜头运动：{shot.get('move', '固定')}。",
            }
            request["prompt"] = revision_prompt(
                {**shot, "takeReviews": reviews(output, i + 1)},
                "video",
                digest(videos[i]) if videos[i].is_file() else "",
                request["prompt"],
            )
            first_frame = frames[i].read_bytes()
            beats = {}
            if "handoff" in shot:
                clips = []
                # Both actions start with the exact same unheld prop. Reverse the sender's
                # reach so the first piece ends in the state where the receiver starts.
                for name in ("place", "take"):
                    beat = shot["handoff"][name]
                    beat_seed = (
                        beat["seed"]
                        if seed_override is None
                        else (seed_override + len(clips)) % 2**64
                    )
                    motion = revision_prompt(
                        {**shot, "takeReviews": reviews(output, i + 1)},
                        "video",
                        digest(videos[i]) if videos[i].is_file() else "",
                        beat["prompt"],
                    )
                    packet = provider.image_to_video(
                        {
                            **request,
                            "dur": beat["seconds"],
                            "seed": beat_seed,
                            "prompt": motion,
                        },
                        "9:16",
                        owner=owner,
                        first_frame=first_frame,
                    )
                    beats[name] = {
                        "seed": beat_seed,
                        "motion_sha256": hashlib.sha256(motion.encode()).hexdigest(),
                        "seconds": beat["seconds"],
                        "execution_seconds": packet["payload"].get("execution_seconds"),
                        "prompt_id": packet["payload"].get("prompt_id"),
                    }
                    clips.append(media_path(packet, "video"))
                save_file(videos[i], join_handoff(ffmpeg, clips[0], clips[1]))
            else:
                packet = provider.image_to_video(
                    request, "9:16", owner=owner, first_frame=first_frame
                )
                export(packet, "video", videos[i])
            record_render(
                output,
                {
                    "stage": "video",
                    "shot": i + 1,
                    "seed": beats["place"]["seed"] if beats else request["seed"],
                    "beats": beats,
                    "video_profile": packet["payload"].get("video_profile"),
                    "prompt_id": packet["payload"].get("prompt_id"),
                    "elapsed_seconds": round(time.monotonic() - start, 3),
                    "execution_seconds": packet["payload"].get("execution_seconds")
                    if not beats
                    else sum(b["execution_seconds"] for b in beats.values())
                    if all(b["execution_seconds"] is not None for b in beats.values())
                    else None,
                    "first_frame_sha256": hashlib.sha256(first_frame).hexdigest(),
                    "video_sha256": archive_video(output, videos[i]),
                    "motion_sha256": hashlib.sha256(
                        (
                            json.dumps(
                                [
                                    (b["motion_sha256"], b["seconds"], b["seed"])
                                    for b in beats.values()
                                ]
                            )
                            if beats
                            else request["prompt"]
                        ).encode()
                    ).hexdigest(),
                },
            )
    if stage in {"all", "video"}:
        if all(p.is_file() and video_is_current(output, n) for n, p in enumerate(videos, 1)):
            compose_shots(shots, output, ffmpeg, bgm)
        else:
            print("单镜已保存，待其余镜头的视频就绪后自动合成。")
    elif stage == "keyframe":
        print("请检查关键帧，确认后运行 --stage video；可用 --shot 单独重绘。")


def video_is_current(output: Path, shot: int, profile: str | None = None) -> bool:
    entries = [r for r in read_metrics(output).get("runs", []) if r.get("shot") == shot]
    latest = next((r for r in reversed(entries) if r["stage"] == "video"), None)
    if latest is None:
        # Untracked legacy clips remain usable until their keyframe is redrawn.
        return profile != "wan22_14b_fp8" and not any(r["stage"] == "keyframe" for r in entries)
    if profile is not None and latest.get("video_profile") != profile:
        return False
    frame = output / "keyframes" / f"{shot:02}.png"
    return (
        frame.is_file()
        and latest["first_frame_sha256"] == hashlib.sha256(frame.read_bytes()).hexdigest()
    )


def join_handoff(ffmpeg: str, place: Path, take: Path) -> bytes:
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "handoff.mp4"
        cmd = [
            ffmpeg,
            "-v",
            "error",
            "-i",
            str(place),
            "-i",
            str(take),
            "-filter_complex",
            "[0:v]reverse,setpts=PTS-STARTPTS[a];[1:v]setpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=1:a=0[v]",
            "-map",
            "[v]",
            "-an",
            "-c:v",
            "libx264",
            "-crf",
            "16",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(out),
        ]
        result = subprocess.run(cmd, capture_output=True)
        if result.returncode:
            raise ValueError(f"交接动作合成失败：{result.stderr.decode(errors='replace')[-800:]}")
        return out.read_bytes()


def check_bgm(path: Path, ffmpeg: str) -> Path:
    path = path.expanduser().resolve()
    if not path.is_file():
        raise ValueError(f"背景音乐文件不存在或不是文件：{path}")
    # Decode a short audio window before an --all run can submit its first paid job.
    cmd = [
        ffmpeg,
        "-nostdin",
        "-v",
        "error",
        "-i",
        str(path),
        "-map",
        "0:a:0",
        "-t",
        "0.1",
        "-ac",
        "1",
        "-ar",
        "8000",
        "-f",
        "s16le",
        "pipe:1",
    ]
    try:
        check = subprocess.run(cmd, capture_output=True, timeout=15)
    except OSError as exc:
        raise ValueError(f"无法使用 {ffmpeg} 检查背景音乐 {path}：{exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise ValueError(f"读取背景音乐超时：{path}") from exc
    if check.returncode or not check.stdout:
        raise ValueError(f"背景音乐文件没有可解码的音轨：{path}")
    return path


def compose_shots(
    shots: list[dict[str, Any]], output: Path, ffmpeg: str, bgm: Path | None = None
) -> None:
    videos = [output / "videos" / f"{n:02}.mp4" for n in range(1, len(shots) + 1)]
    for n, path in enumerate(videos, 1):
        if not video_is_current(output, n):
            raise ValueError(f"第 {n} 镜的视频与当前首帧不一致，请重跑 --stage video --shot {n:02}")
        if not path.is_file():
            raise ValueError(f"合成缺少镜头 {path}")
    plan = FilmPlan(
        clips=[p.resolve() for p in videos],
        clip_seconds=[s["dur"] for s in shots],
        total_seconds=30,
        bgm=bgm,
        levels={"bgm": 100},
    )
    save_file(output / "fog-harbor-30s.mp4", render_film(plan, ffmpeg=ffmpeg, ai_label="AI 生成"))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--stage",
        choices=["health", "anchor", "keyframe", "video", "compose", "all"],
        default="all",
    )
    parser.add_argument(
        "--storyboard", type=Path, default=ROOT / "scripts/storyboards/fog-harbor-10x3.json"
    )
    parser.add_argument("--out", type=Path, default=ROOT / "out/fog-harbor-10x3")
    parser.add_argument(
        "--bgm", type=Path, help="合成时使用的本地背景音乐（compose、all 或 video）"
    )
    parser.add_argument("--env-file", type=Path, default=ROOT / ".env", help="生成通道配置文件")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--shot", type=int, help="重绘单镜，如 05")
    parser.add_argument("--seed", type=int, help="单镜重绘的固定种子；省略时重新抽取")
    group.add_argument(
        "--shots",
        type=int,
        nargs="+",
        help="仅重做指定镜头（keyframe / video）",
    )
    args = parser.parse_args()
    if args.seed is not None and (args.shot is None or not 0 <= args.seed < 2**64):
        parser.error("--seed 需要 --shot 且范围为 0 至 2^64-1")
    if args.shot is not None:
        args.shots = [args.shot]
        if args.seed is None:
            args.seed = secrets.randbits(53)
    if args.shots and args.stage not in {"keyframe", "video"}:
        parser.error("--shots 仅适用于 keyframe 或 video")
    if args.bgm and args.stage not in {"compose", "all", "video"}:
        parser.error("--bgm 仅适用于会合成成片的 compose、all 或 video 阶段")
    try:
        settings = Settings(_env_file=args.env_file)
        bgm = check_bgm(args.bgm, settings.drama_ffmpeg) if args.bgm else None
        if args.stage == "compose":
            shots = read_storyboard(args.storyboard)
            with file_lock(args.out / ".render.lock", wait=False):
                compose_shots(shots, args.out, settings.drama_ffmpeg, bgm)
            return 0
        if not settings.drama_comfyui_url:
            raise ValueError(f"请在 {args.env_file} 中设置 COMFYUI_BASE_URL")
        config = RemoteDramaConfig(
            llm_base_url="",
            llm_model="",
            require_llm=False,
            require_liblib_media=False,
            shot_seconds=settings.drama_shot_seconds,
            media_timeout=settings.drama_media_timeout,
            poll_seconds=settings.drama_poll_seconds,
        )
        with tempfile.TemporaryDirectory() as tmp:
            provider = ComfyUIProvider(
                config,
                DramaMediaStore(Path(tmp)),
                settings.drama_comfyui_url,
                workflows={
                    "t2i": settings.drama_comfyui_t2i_workflow,
                    "i2i": settings.drama_comfyui_i2i_workflow,
                    "i2v": settings.drama_comfyui_i2v_workflow,
                },
                video_timeout=settings.drama_comfyui_video_timeout,
                video_profile=settings.drama_comfyui_video_profile,
            )
            lock = (
                nullcontext()
                if args.stage == "health"
                else file_lock(args.out / ".render.lock", wait=False)
            )
            with lock:
                smoke(
                    provider,
                    args.stage,
                    args.storyboard,
                    args.out,
                    settings.drama_ffmpeg,
                    set(args.shots or []),
                    args.seed,
                    bgm,
                )
    except (AppError, ValueError, OSError, KeyError) as exc:
        print(f"样片验证失败：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
