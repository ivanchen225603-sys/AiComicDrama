"""Per-shot video candidates and explicit editing decisions."""

from __future__ import annotations

import math
import re
from typing import Any

from .errors import AppError

LOCAL_VIDEO = re.compile(r"/api/v1/drama/assets/[0-9a-f]{16}")
ISSUES = {"人物", "手部动作", "道具", "运镜", "连续性", "其他"}


def is_preview_take(entry: dict[str, Any] | None) -> bool:
    """Return True when a take or payload represents a quick-preview render."""
    if not isinstance(entry, dict):
        return False
    if str(entry.get("quality") or "").strip().lower() == "preview":
        return True
    source = entry.get("videoInput")
    if isinstance(source, dict) and str(source.get("quality") or "").strip().lower() == "preview":
        return True
    profile = str(entry.get("profile") or entry.get("video_profile") or "").strip().lower()
    return profile.endswith(":preview")


def shot_uses_preview_video(shot: dict[str, Any]) -> bool:
    """Return True when the shot's adopted timeline videoUrl is a preview render."""
    url = str(shot.get("videoUrl") or "")
    if not url:
        return False
    for take in shot.get("videoTakes") or []:
        if take.get("url") == url:
            return is_preview_take(take)
    return False


def input_record(request: dict[str, Any]) -> dict[str, Any]:
    record: dict[str, Any] = {
        "frame": request.get("first_frame_url") or "",
        "prompt": request.get("prompt") or request.get("desc") or "",
        "duration": request.get("dur"),
        "size": request.get("size") or "",
        "move": request.get("move") or "",
        "seed": str(request["seed"]) if request.get("seed") is not None else None,
    }
    if str(request.get("quality") or "").strip().lower() == "preview":
        record["quality"] = "preview"
    return record


def add_take(
    shot: dict[str, Any], payload: dict[str, Any], provider: str, *, candidate_only: bool = False
) -> bool:
    """First formal output fills an empty timeline. Previews and subsequent takes stay candidates."""
    url = payload["video_url"]
    takes = shot.setdefault("videoTakes", [])
    current = shot.get("videoUrl")
    if current and not any(t["url"] == current for t in takes):
        takes.append({"url": current})
    preview = is_preview_take(payload)
    if not any(t["url"] == url for t in takes):
        source = payload.get("videoInput") or {}
        profile = str(payload.get("video_profile") or provider)
        if preview and not profile.endswith(":preview"):
            profile = f"{profile}:preview"
        entry: dict[str, Any] = {
            **source,
            "url": url,
            "profile": profile,
            "seed": str(payload["seed"]) if payload.get("seed") is not None else source.get("seed"),
            "job": payload.get("prompt_id"),
            "elapsed": payload.get("elapsed_seconds"),
            "execution": payload.get("execution_seconds"),
        }
        if preview:
            entry["quality"] = "preview"
        takes.append(entry)
    if (
        candidate_only
        or preview
        or shot.get("videoUrl")
        or (
            payload.get("videoInput", {}).get("currentFrame") is not None
            and payload["videoInput"]["currentFrame"] != (shot.get("imageUrl") or "")
        )
    ):
        return False
    shot["videoUrl"] = url
    return True


def decide_take(shot: dict[str, Any], data: dict[str, Any]) -> str:
    current = shot.get("videoUrl") or ""
    if data.get("current") != current:
        raise AppError("stale_take", "时间线的采用版已变化，请重新比较", 409)
    action, url = data.get("action"), data.get("url")
    reason, issue = data.get("reason", ""), data.get("issue", "")
    if not isinstance(reason, str) or len(reason) > 600:
        raise AppError("invalid_reason", "选片备注不能超过 600 字", 400)
    events = shot.setdefault("videoSelections", [])
    if action == "undo":
        last = next((e for e in reversed(events) if e["action"] in {"adopt", "undo"}), None)
        if (
            not last
            or last["action"] != "adopt"
            or current != last["url"]
            or url != last["previous"]
        ):
            raise AppError("stale_take", "没有与当前版本对应的采用记录可以撤回", 409)
    elif action in ("adopt", "reject"):
        if not any(t["url"] == url for t in shot.get("videoTakes", [])) and any(
            h.get("kind") == "video" and h.get("url") == url for h in shot.get("mediaHistory", [])
        ):
            shot.setdefault("videoTakes", []).append({"url": url})
        if not any(t["url"] == url for t in shot.get("videoTakes", [])) or url == current:
            raise AppError("invalid_take", "请选择本镜尚未采用的视频候选", 400)
        take = next(t for t in shot["videoTakes"] if t["url"] == url)
        if (
            action == "adopt"
            and take.get("frame")
            and take["frame"] != shot.get("imageUrl")
            and (
                "acknowledgeFrame" not in data
                or data["acknowledgeFrame"] != (shot.get("imageUrl") or "")
            )
        ):
            raise AppError("different_frame", "候选使用了另一张首帧，请先核对后采用", 409)
        if action == "reject" and (not isinstance(issue, str) or issue not in ISSUES):
            raise AppError("invalid_issue", "请选择弃用原因类别", 400)
    else:
        raise AppError("invalid_decision", "选片操作无效", 400)
    default_reason = (
        str(issue) if action == "reject" else ("撤回上次采用" if action == "undo" else "采用此版")
    )
    stored_reason = reason.strip() or default_reason
    events.append(
        {
            "action": action,
            "url": url,
            "previous": current,
            "reason": stored_reason,
            "issue": issue if action == "reject" else "",
        }
    )
    if action in ("adopt", "undo"):
        shot["videoUrl"] = url
    return shot.get("videoUrl") or ""


def validate_takes(shot: dict[str, Any]) -> None:
    def url(value: Any) -> bool:
        return isinstance(value, str) and bool(LOCAL_VIDEO.fullmatch(value))

    for name in ("videoTakes", "videoSelections"):
        rows = shot.get(name, [])
        if not isinstance(rows, list):
            raise ValueError("视频候选记录须为数组")
        for r in rows:
            if not isinstance(r, dict) or not (
                url(r.get("url"))
                or (name == "videoSelections" and r.get("action") == "undo" and r.get("url") == "")
            ):
                raise ValueError("视频候选素材地址无效")
            if name == "videoSelections":
                if (
                    r.get("action") not in ("adopt", "undo", "reject")
                    or not (r.get("previous") == "" or url(r.get("previous")))
                    or not isinstance(r.get("reason"), str)
                    or len(r["reason"]) > 600
                    or r.get("issue", "") not in ("", *ISSUES)
                ):
                    raise ValueError("选片记录无效")
            elif (
                (r.get("frame") and not url(r["frame"]))
                or any(
                    r.get(k) is not None and not isinstance(r[k], str)
                    for k in ("prompt", "job", "profile", "seed")
                )
                or any(
                    r.get(k) is not None
                    and (type(r[k]) not in (float, int) or not math.isfinite(r[k]) or r[k] < 0)
                    for k in ("elapsed", "execution", "duration")
                )
            ):
                raise ValueError("视频候选参数无效")
