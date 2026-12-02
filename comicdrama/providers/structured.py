"""Normalize model output before it enters project state."""

from __future__ import annotations

import re
from typing import Any

from ..references import PREFIXES as ASSET_REF_PREFIXES
from ..references import reference_needs
from ..shot_review import prop_beats

THOUGHT_TAG = re.compile(r"<(/?)think\b[^>]*>", re.I)
FENCE = re.compile(r"^\s*```(?:json)?\s*(.*?)\s*```\s*$", re.I | re.S)


def answer_content(content: str) -> str:
    parts: list[str] = []
    depth = start = 0
    for tag in THOUGHT_TAG.finditer(content):
        if tag[1]:
            if depth == 0:
                # Some R1 templates omit the opening tag and emit only the closing delimiter.
                parts.clear()
            depth = max(0, depth - 1)
        else:
            if depth == 0:
                parts.append(content[start : tag.start()])
            depth += 1
        start = tag.end()
    if depth == 0:
        parts.append(content[start:])
    clean = "".join(parts).strip()
    match = FENCE.fullmatch(clean)
    return match.group(1) if match else clean


def text_field(value: Any) -> str:
    """Render structured outlines and dialogue lines as editable multiline text."""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list):
        return "\n".join(filter(None, (text_field(item) for item in value)))
    if isinstance(value, dict):
        lines = []
        for key, item in value.items():
            rendered = text_field(item)
            if rendered:
                lines.append(f"{key}：{rendered}")
        return "\n".join(lines)
    return ""


def opening(data: dict[str, Any]) -> dict[str, str]:
    layers = data.get("layers")
    if not isinstance(layers, dict):
        raise ValueError("layers 必须是对象")
    fields = {key: text_field(layers.get(key)) for key in ("logline", "outline", "body")}
    if not all(fields.values()):
        raise ValueError("logline、outline、body 均须为非空文本")
    return fields


def asset_catalog(project: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {
            "id": str(item["id"]),
            "ref": f"{prefix}:{item['name']}",
            **(
                {
                    "availableViews": [
                        {"look": v["look"], "view": v["view"]}
                        for v in item["referenceViews"]
                        if v.get("approved")
                    ]
                }
                if item.get("referenceViews")
                else {}
            ),
        }
        for bucket, prefix in ASSET_REF_PREFIXES.items()
        for item in project.get("assets", {}).get(bucket, [])
        if item.get("id") and item.get("name")
    ]


def storyboard(data: dict[str, Any], request: dict[str, Any]) -> list[dict[str, Any]]:
    items = data.get("shots")
    if not isinstance(items, list) or not 1 <= len(items) <= 24:
        raise ValueError("shots 必须为含 1 至 24 个镜头的数组")
    if request.get("shot_count") and len(items) != request["shot_count"]:
        raise ValueError(f"必须生成 {request['shot_count']} 个镜头")
    aliases = {}
    for entry in request.get("asset_catalog", []):
        aliases[entry["id"]] = aliases[entry["ref"]] = entry["ref"]
    required = {ref.split(":", 1)[0] for ref in aliases.values()} & {"@角色", "@场景"}
    shots = []
    for index, item in enumerate(items, 1):
        if not isinstance(item, dict):
            raise ValueError(f"镜头 {index} 必须是对象")
        defaults = {"desc": "", "prompt": "", "line": "", "size": "中近景", "move": "微推"}
        shot: dict[str, Any] = {k: text_field(item.get(k)) or v for k, v in defaults.items()}
        if not shot["desc"] or not shot["prompt"]:
            raise ValueError(f"镜头 {index} 需要 desc 与 prompt")
        dur = re.fullmatch(r"(\d+)(?:\.0+)?\s*(?:秒|s)?", str(item.get("dur", 3)).strip())
        if not dur or int(dur[1]) < 1:
            raise ValueError(f"镜头 {index} 的 dur 须为正整数秒")
        shot["dur"] = int(dur[1])
        if request.get("durations") and shot["dur"] != request["durations"][index - 1]:
            raise ValueError(f"镜头 {index} 应为 {request['durations'][index - 1]} 秒")
        refs = item.get("refs", [])
        if not isinstance(refs, list):
            raise ValueError(f"镜头 {index} 的 refs 须为数组")
        known: list[str] = []
        for ref in refs:
            token = str(ref).strip().replace("：", ":", 1)
            if token not in aliases:
                raise ValueError(f"镜头 {index} 的引用 {token[:80]} 不在资产清单")
            if aliases[token] not in known:
                known.append(aliases[token])
        required_here = required - (
            {"@角色"} if item.get("framing") in ("空镜", "道具特写") else set()
        )
        if required_here - {ref.split(":", 1)[0] for ref in known}:
            raise ValueError(f"镜头 {index} 必须引用清单中的出镜角色和所在场景")
        if "propBeats" in item:
            shot["propBeats"] = prop_beats(item["propBeats"])
        if "referenceNeeds" in item:
            ids = {
                token: e["id"]
                for e in request.get("asset_catalog", [])
                if e["ref"] in known and not e["ref"].startswith("@场景:")
                for token in (e["ref"], e["id"])
            }
            shot["referenceNeeds"] = reference_needs(item["referenceNeeds"], ids)
        shot["refs"] = known
        shots.append(shot)
    if request.get("total_seconds") and sum(s["dur"] for s in shots) != request["total_seconds"]:
        raise ValueError(f"镜头总时长必须为 {request['total_seconds']} 秒")
    return shots
