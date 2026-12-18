"""Per-shot reference selection for reusable character looks and prop states."""

from __future__ import annotations

import re
from typing import Any

PREFIXES = {"characters": "@角色", "scenes": "@场景", "props": "@道具"}
DEFAULT_LOOK = "默认"
BASE_VIEW = "基础图"
LOCAL_IMAGE = re.compile(r"/api/v1/drama/assets/[0-9a-f]{16}")
MAX_VIEWS = 64


def view_key(data: Any) -> tuple[str, str]:
    if not isinstance(data, dict):
        raise ValueError("参考需求须包含造型或状态和视角")
    look, view = data.get("look", DEFAULT_LOOK), data.get("view")
    if (
        not isinstance(look, str)
        or not isinstance(view, str)
        or any(not v.strip() or len(v) > 64 for v in (look, view))
    ):
        raise ValueError("造型、状态与视角须为 1 至 64 字的文本")
    return look.strip(), view.strip()


def validate_views(rows: Any) -> None:
    if not isinstance(rows, list) or len(rows) > MAX_VIEWS:
        raise ValueError("每项资产最多保存 64 个参考视图")
    keys = set()
    for row in rows:
        key = view_key(row)
        urls = [row.get(k, "") for k in ("approved", "pending")]
        if (
            key in keys
            or not any(urls)
            or any(
                not isinstance(url, str) or (url and not LOCAL_IMAGE.fullmatch(url)) for url in urls
            )
        ):
            raise ValueError("参考视图重复或图片地址无效")
        keys.add(key)


def view_slot(
    asset: dict[str, Any], key: tuple[str, str], *, create: bool = True
) -> dict[str, Any]:
    rows = asset.setdefault("referenceViews", [])
    for row in rows:
        if (row["look"], row["view"]) == key:
            return row
    if len(rows) >= MAX_VIEWS:
        raise ValueError("每项资产最多保存 64 个参考视图")
    row = {"look": key[0], "view": key[1], "approved": "", "pending": ""}
    if create:
        rows.append(row)
    return row


def reference_needs(value: Any, aliases: dict[str, str]) -> list[dict[str, str]]:
    if not isinstance(value, list) or len(value) > 32:
        raise ValueError("每镜最多指定 32 项角色、场景或道具参考")
    needs, seen = [], set()
    for row in value:
        look, view = view_key(row)
        token = row.get("assetId")
        aid = aliases.get(token) if isinstance(token, str) else None
        if not aid or aid in seen:
            raise ValueError("所需参考须为本项目的角色、场景或道具，每项资产每镜只选一个视图")
        needs.append({"assetId": aid, "look": look, "view": view})
        seen.add(aid)
    return needs


def asset_aliases(assets: dict[str, Any]) -> dict[str, str]:
    return {
        token: item["id"]
        for kind in ("characters", "scenes", "props")
        for item in assets.get(kind, [])
        for token in (item["id"], f"{PREFIXES[kind]}:{item['name']}")
    }


def reference_plan(assets: dict[str, Any], shot: dict[str, Any]) -> list[dict[str, str]]:
    needs = {row["assetId"]: row for row in shot.get("referenceNeeds", [])}
    refs = [str(ref).replace("：", ":", 1).strip() for ref in shot.get("refs", [])]
    refs = [":".join(part.strip() for part in ref.split(":", 1)) for ref in refs]
    beats = {row["prop"]: row for row in shot.get("propBeats", [])}
    description = str(shot.get("desc", ""))
    solo = sum(ref.startswith("@角色:") for ref in set(refs)) == 1
    entries = []
    for kind, prefix in PREFIXES.items():
        for asset in assets.get(kind, []):
            name, aid = asset["name"], asset["id"]
            token = f"{prefix}:{name}"
            beat = beats.get(name) if kind == "props" else None
            if beat and beat["visibility"] == "画外":
                continue
            need = needs.get(aid)
            if not (need or beat or token in refs):
                continue
            look, view = view_key(need) if need else (DEFAULT_LOOK, BASE_VIEW)
            if not need and kind == "characters" and solo:
                for key, words in (
                    ("背面", ("背影", "背面", "背对镜头")),
                    ("侧面", ("侧脸", "侧面")),
                    ("脸部近景", ("面部特写", "脸部特写")),
                ):
                    if any(word in description for word in words):
                        view = key
                        break
            if not need and beat:
                views = asset.get("referenceViews", [])
                state = beat["state"]
                if len(state) <= 64 and any(r["look"] != DEFAULT_LOOK for r in views):
                    look = state
                # A state can have several views. An unambiguous existing view is safe to reuse.
                possible = [r["view"] for r in views if r["look"] == look]
                mentioned = [v for v in possible if v in description]
                if len(mentioned) == 1:
                    view = mentioned[0]
                elif len(possible) == 1:
                    view = possible[0]
            match: dict[str, str] = next(
                (
                    r
                    for r in asset.get("referenceViews", [])
                    if (r["look"], r["view"]) == (look, view)
                ),
                {},
            )
            base = asset.get("imageUrl") or ""
            url = match.get("approved") or (base if look == DEFAULT_LOOK else "")
            if not isinstance(url, str) or not LOCAL_IMAGE.fullmatch(url):
                url = ""
            status = (
                "已确认"
                if match.get("approved") and url
                else (
                    "使用基础图"
                    if url and view == BASE_VIEW
                    else "缺视图，暂用基础图"
                    if url
                    else "缺参考图"
                )
            )
            if match.get("pending") and not match.get("approved"):
                status = "待审，暂用基础图" if url else "待审核"
            entries.append(
                {
                    "assetId": aid,
                    "type": kind,
                    "ref": token,
                    "look": look,
                    "view": view,
                    "url": url,
                    "status": status,
                }
            )
    registered_props = {a["name"] for a in assets.get("props", [])}
    for name, beat in beats.items():
        if name not in registered_props and beat["visibility"] == "可见":
            entries.append(
                {
                    "assetId": "",
                    "type": "props",
                    "ref": f"@道具:{name}",
                    "look": DEFAULT_LOOK,
                    "view": BASE_VIEW,
                    "url": "",
                    "status": "缺道具卡",
                }
            )
    # Keep @-reference order within each group for first-image-only providers.
    return sorted(
        entries,
        key=lambda e: (
            e["type"] != "characters",
            refs.index(e["ref"]) if e["ref"] in refs else len(refs),
        ),
    )
