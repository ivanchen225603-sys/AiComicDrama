"""Composition presets for generating a new image from a bound reference."""

import re
from typing import Any

ASSET_TEMPLATES = {
    "characters": {
        "portrait": ("正面定妆", ""),
        "wardrobe": ("全身服装", "单人正面全身，头顶至鞋底完整入画，服装剪裁、配饰和鞋清楚可见。"),
        "view": ("补指定视角", ""),
        "sheet": ("角色设定板", ""),
    },
    "scenes": {
        "establishing": ("空景参考", "单张空景，广角展示可行走区域和入口，主要建筑轮廓清楚。"),
        "layout": ("空间布局", "宽景清晰展示门窗、通道、前后景和主要陈设的位置关系。"),
        "lighting": ("昼夜转换", "保留参考图的机位和陈设布局，按本次要求改变时段、灯光和阴影。"),
    },
    "props": {
        "catalog": ("标准展示", "单件道具居中，主体完整入画，背景干净，轮廓和尺寸关系清楚。"),
        "material": ("材质特写", "突出道具的材质纹理、边缘和工艺细节，焦点落在指定部位。"),
        "state": ("状态变化", "画面集中展示道具改变后的状态，保留其可识别的形状和比例。"),
    },
}

REFERENCE_ANCHORS = {
    "characters": "参考图用于保持同一人物的脸型、发型、服装和配饰。",
    "scenes": "参考图用于保持门窗、通道和主要陈设之间的空间关系。",
    "props": "参考图用于保持道具的轮廓、比例、材质和标志性细节。",
}

TEXT_ANCHORS = {
    "characters": "同一角色的脸型、发型、服装版型和配饰保持一致。",
    "scenes": "保持门窗、通道、前后景和主要陈设的空间关系一致。",
    "props": "保持物件轮廓、比例、材质与标志性细节一致。",
}


def asset_subject(item: dict[str, Any], project: dict[str, Any], kind: str) -> tuple[str, str]:
    """Use the artist's brief, or find a named detail in this project's script."""
    name = str(item["name"]).strip()
    saved = str(item.get("prompt") or "").strip()
    if saved and not re.fullmatch(
        r"(?:角色|场景|道具)\s*" + re.escape(name) + r"\s*(?:外形|冷调|特写)锚点（待补）",
        saved,
    ):
        if kind in ("scenes", "props") and saved.startswith("【"):
            heading = "场景" if kind == "scenes" else "道具"
            section = re.search(rf"(?:^|\n)【{heading}】\s*(.*?)(?=\n\s*【|$)", saved, re.S)
            if section and section[1].strip():
                saved = section[1].strip()
        if name in saved or saved.startswith("【"):
            return saved, "card"
        return f"{name}。{saved}", "card"
    layers = (project.get("script") or {}).get("layers") or {}
    body = str(layers.get("body") or "")
    if kind == "scenes":
        # Each heading owns the action up to the next heading. Keep a setting
        # detail from that scene, without bringing actors into an empty set.
        scenes = re.split(r"(?m)^[ \t]*【场景\s*\d*\s*[·：:]\s*([^】\n]+)】", body)
        fixtures = (
            "东侧",
            "西侧",
            "南侧",
            "北侧",
            "四周",
            "两侧",
            "四壁",
            "天花板",
            "墙上",
            "屋顶",
            "大厅",
            "窗边",
            "门口",
            "舞台",
        )
        for heading, action in zip(scenes[1::2], scenes[2::2], strict=True):
            if name not in heading:
                continue
            for sentence in re.split(r"[。！？；;\n]", action):
                detail = sentence.strip()
                if detail.startswith(fixtures) and not any(
                    a["name"] in detail for a in project["assets"]["characters"]
                ):
                    return f"{heading.strip()}。{detail[:120]}", "script"
            return heading.strip(), "script"
        for heading in re.findall(r"(?m)^场景[：:]\s*([^\n]+)", body):
            if name in heading:
                return heading.strip()[:150], "script"
    else:
        # Keep one detail about this asset. A group shot is a poor identity description.
        peers = [a["name"] for a in project["assets"][kind] if a["name"] != name]
        visual = (
            r"穿|戴|短发|长发|身着|体型|脸型|肤色"
            if kind == "characters"
            else r"色|纹|材质|金属|铜|钢|银|木|纸|布|玻璃|陶瓷|塑料|裂|磨损|封口|边缘"
        )
        for fragment in re.split(r"[。！？；;\n]", body):
            start = fragment.find(name)
            if start < 0 or any(other in fragment for other in peers):
                continue
            # Cut shot labels and framing before the character's name, but preserve
            # modifiers before a prop (e.g. “一只磨旧的黄铜怀表”).
            detail = fragment[start:] if kind == "characters" else fragment.rsplit("：", 1)[-1]
            if name in detail and re.search(visual, detail):
                return detail.strip()[:150], "script"
    return name, "name"


_PORTRAIT_SECTIONS = re.compile(r"(?m)^[ \t]*【(风格|人物|构图|技术|保证)】[ \t]*")
_PORTRAIT_CLAUSES = re.compile(r"(?<=[，,。；;！？!?])|\n+")
_PORTRAIT_TECHNIQUE = re.compile(
    r"光线|光源|主光|补光|自然光|侧光|柔光|侧逆光|色温|景深|焦段|对焦|"
    r"低饱和|眼部清晰|细微皮肤纹理|真实肤质|^画面(?:干净|锐利|有颗粒)|^[左右]侧.*阴影"
)


def character_portrait_prompt(subject: str, ratio: str, *, has_reference: bool = True) -> str:
    """Build portrait framing from structured or earlier free-text character details."""
    parts = _PORTRAIT_SECTIONS.split(subject)
    sections = dict(zip(parts[1::2], parts[2::2], strict=True))
    person: list[str] = []
    background: list[str] = []
    technique: list[str] = []
    for part in _PORTRAIT_CLAUSES.split(sections.get("人物", parts[0])):
        clause = part.strip()
        if "背景" in clause or "底色" in clause:
            background.append(clause)
        elif _PORTRAIT_TECHNIQUE.search(clause):
            technique.append(clause)
        elif clause:
            person.append(clause)

    given_background = [
        part.strip()
        for part in _PORTRAIT_CLAUSES.split(sections.get("构图", ""))
        if "背景" in part or "底色" in part
    ]
    backdrop = "".join(given_background or background).rstrip("，,。；;") or "浅灰纯色背景"
    framing = (
        "单人正面半身，从头顶取景到腰部。相机与眼睛齐平，人物平视镜头，双肩放松，"
        f"双手自然垂在画框外。脸、发际线和领口清楚可见。{backdrop}。"
    )
    if ratio:
        framing += f"\n画幅：{ratio}"
    lighting = (
        sections.get("技术", "").strip()
        or "".join(technique).rstrip("，,；;")
        or "50mm 标准镜头感，中浅景深。左前方柔和主光，中性色温，双眼清楚对焦。"
    )
    continuity = sections.get("保证", "").strip() or (
        "面部结构清楚，保留自然的五官比例，可见手部结构自然"
    )
    anchors = REFERENCE_ANCHORS if has_reference else TEXT_ANCHORS
    return (
        f"【人物】\n{''.join(person).rstrip('，,；;')}\n\n"
        f"【构图】\n{framing}\n\n"
        f"【技术】\n{lighting}\n\n"
        f"【保证】\n{anchors['characters']}{continuity.rstrip('。')}。"
    )
