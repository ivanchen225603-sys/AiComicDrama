"""Structured prop continuity and version-specific creative review."""

from __future__ import annotations

import math
from typing import Any

PROP_FIELDS = ("prop", "location", "state", "visibility", "change")
DECISIONS = {"通过", "人物要改", "道具要改", "动作要改", "剪辑要改"}


def prop_beats(value: Any) -> list[dict[str, str]]:
    if not isinstance(value, list) or len(value) > 32:
        raise ValueError("每镜可记录至多 32 个道具")
    items = []
    seen = set()
    for row in value:
        if not isinstance(row, dict):
            raise ValueError("道具记录格式错误")
        fields = {k: row.get(k, "") for k in PROP_FIELDS}
        if not all(isinstance(v, str) and len(v) <= 200 for v in fields.values()):
            raise ValueError("每项道具说明须为 200 字以内的文本")
        item = {k: v.strip() for k, v in fields.items()}
        for k in ("endLocation", "endState", "transition"):
            v = row.get(k, "")
            if not isinstance(v, str) or len(v) > 200:
                raise ValueError("道具出镜状态和变化依据各不超过 200 字")
            if v.strip():
                item[k] = v.strip()
        if (
            not all(item[k] for k in ("prop", "location", "state"))
            or item["visibility"] not in ("可见", "画外")
            or item["prop"] in seen
        ):
            raise ValueError("每件道具须有唯一名称、所在位置、状态和可见性")
        seen.add(item["prop"])
        items.append(item)
    return items


def continuity_notes(shots: list[dict[str, Any]]) -> list[str]:
    previous: dict[str, tuple[int, dict[str, str]]] = {}
    notes = []
    for number, shot in enumerate(shots, 1):
        for item in prop_beats(shot.get("propBeats", [])):
            prop = item["prop"]
            if any(
                item.get(end, item[start]) != item[start]
                for start, end in (("location", "endLocation"), ("state", "endState"))
            ) and not item.get("transition"):
                notes.append(f"第 {number} 镜，{prop} 的镜内状态改变，请注明动作或剪辑依据。")
            if prop in previous and not item["change"]:
                old_number, old = previous[prop]
                differences = [
                    f"{before} → {item[k]}"
                    for k, end in (("location", "endLocation"), ("state", "endState"))
                    if (before := old.get(end, old[k])) != item[k]
                ]
                if differences:
                    notes.append(
                        f"第 {old_number} → {number} 镜，{prop}：{'、'.join(differences)}。请补充变化原因。"
                    )
            previous[prop] = (number, item)
    return notes


def make_review(kind: Any, version: str, data: dict[str, Any], duration: float) -> dict[str, Any]:
    if not isinstance(duration, (int, float)) or not math.isfinite(duration) or duration <= 0:
        raise ValueError("审片时长无效")
    decision = data.get("decision")
    fix = data.get("fix", "")
    keep = data.get("keep", "")
    at = data.get("at")
    if (
        not isinstance(kind, str)
        or kind not in {"image", "video"}
        or not version
        or not isinstance(decision, str)
        or decision not in DECISIONS
    ):
        raise ValueError("请选择有效的素材和审看结论")
    if any(not isinstance(v, str) or len(v) > 600 for v in (fix, keep)):
        raise ValueError("修改与保留说明各不超过 600 字")
    if decision != "通过" and not fix.strip():
        raise ValueError("请说明需要修改的地方")
    if at is not None and (
        kind != "video"
        or type(at) not in (int, float)
        or not math.isfinite(at)
        or not 0 <= at <= duration
    ):
        raise ValueError("问题时间点须在本镜时长内")
    return {
        "kind": kind,
        "version": version,
        "decision": decision,
        "fix": fix.strip(),
        "keep": keep.strip(),
        "at": at,
        "duration": duration,
    }


def current_review(shot: dict[str, Any], kind: str, version: str) -> dict[str, Any] | None:
    return next(
        (
            r
            for r in reversed(shot.get("takeReviews", []))
            if r["kind"] == kind and r["version"] == version
        ),
        None,
    )


def revision_prompt(shot: dict[str, Any], kind: str, version: str, prompt: str) -> str:
    review = current_review(shot, kind, version)
    if review and review["decision"] not in {"通过", "剪辑要改"}:
        prompt += "\n本镜修改：" + review["fix"]
        if review["keep"]:
            prompt += "\n保持不变：" + review["keep"]
    beats = prop_beats(shot.get("propBeats", []))
    if beats:
        prompt += "\n道具连续性：" + "；".join(
            f"{r['prop']}（{r['visibility']}），{r['location']}，{r['state']}"
            + (
                f"；镜末 {r.get('endLocation', r['location'])}，{r.get('endState', r['state'])}"
                + (f"，{r['transition']}" if r.get("transition") else "")
                if kind == "video" and (r.get("endLocation") or r.get("endState"))
                else ""
            )
            for r in beats
        )
    return prompt


def record_take(shot: dict[str, Any], kind: str, payload: dict[str, Any]) -> None:
    if not payload.get("prompt_id"):
        return
    stats = shot.setdefault("renderStats", {}).setdefault(kind, {})
    if stats.get("last_job") == payload["prompt_id"]:
        return
    stats.update(last_job=payload["prompt_id"], count=stats.get("count", 0) + 1)
    for field in ("elapsed_seconds", "execution_seconds"):
        value = payload.get(field)
        if (
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(value)
            and value >= 0
        ):
            stats[field] = round(stats.get(field, 0) + value, 3)
            stats[field + "_count"] = stats.get(field + "_count", 0) + 1
    url = payload.get("video_url" if kind == "video" else "image_url")
    if url:
        stats["takes"] = [
            *stats.get("takes", []),
            {
                "n": stats["count"],
                "url": url,
                "profile": payload.get("video_profile"),
                "seed": payload.get("seed"),
                "execution_seconds": payload.get("execution_seconds"),
            },
        ][-100:]
    if payload.get("video_profile"):
        stats["last_profile"] = payload["video_profile"]


def validate_stats(stats: Any) -> None:
    if not isinstance(stats, dict) or set(stats) - {"keyframe", "video"}:
        raise ValueError("渲染统计格式无效")
    for item in stats.values():
        if not isinstance(item, dict):
            raise ValueError("渲染统计格式无效")
        for key, value in item.items():
            if key == "takes":
                valid = (
                    isinstance(value, list)
                    and len(value) <= 100
                    and all(
                        isinstance(t, dict)
                        and type(t.get("n")) is int
                        and t["n"] > 0
                        and isinstance(t.get("url"), str)
                        and len(t["url"]) <= 256
                        and (t.get("profile") is None or isinstance(t["profile"], str))
                        and (t.get("seed") is None or type(t["seed"]) is int)
                        and (
                            t.get("execution_seconds") is None
                            or (
                                type(t["execution_seconds"]) in (int, float)
                                and math.isfinite(t["execution_seconds"])
                                and t["execution_seconds"] >= 0
                            )
                        )
                        for t in value
                    )
                )
            elif key in {"count", "elapsed_seconds_count", "execution_seconds_count"}:
                valid = type(value) is int and value >= 0
            elif key in {"execution_seconds", "elapsed_seconds"}:
                valid = type(value) in (int, float) and math.isfinite(value) and value >= 0
            else:
                valid = key in {"last_profile", "last_job"} and isinstance(value, str)
            if not valid:
                raise ValueError("渲染统计包含无效字段或数值")


def video_review_ready(provider: Any, shot: dict[str, Any], version: str) -> bool:
    if getattr(getattr(provider, "media", provider), "active_video_profile", "") != "wan22_14b_fp8":
        return True
    approved = current_review(shot, "image", version)
    return bool(approved and approved["decision"] == "通过" and version == shot.get("imageUrl"))
