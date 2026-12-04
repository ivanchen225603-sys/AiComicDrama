"""Keep source wording while making scene breaks usable by downstream tools."""

import re

SILENT_SCRIPT = re.compile(
    r"(?:全片|全剧|本集|全程|整部短片|(?:^|[。；;，,！？!?\n（(])\s*(?:要求|请)?)"
    r"\s*(?:都|均)?(?:无|没有|不设|不加|不要)(?:对白|台词)"
    r"|无对白(?:短片|短剧|影片)"
)


def scene_headings(text: str) -> str:
    """Convert plain scene labels; keep correctly formatted scripts verbatim."""
    number = 0

    def heading(match: re.Match[str]) -> str:
        nonlocal number
        if match["existing"]:
            number = int(match["existing"])
            return match[0]
        number = int(match["number"]) if match["number"] else number + 1
        return f"【场景 {number} · {match['place'].strip()}】"

    script = re.sub(
        r"(?m)^[ \t]*(?:【场景\s*(?P<existing>\d+)\s*·[^】\r\n]+】"
        r"|【?场景[ \t]*(?P<number>\d*)[ \t]*[:：·][ \t]*(?P<place>[^】\r\n]+)】?)",
        heading,
        text,
    )
    if number:
        return script
    place = re.search(
        r"(?:回到|走进|来到|站在|坐在|在)([\u3400-\u9fff]{0,10}?(?:礼堂|教室|操场|剧院|车站|站台|码头|商场|餐厅|办公室|病房|街口|广场))",
        text,
    )
    return f"【场景 1 · {place[1] if place else '开场'}】\n{script}"


def dialogue_line(line: str) -> bool:
    """Only speaker lines count toward a dialogue track."""
    match = re.match(r"^([^\s：（）【】]{1,12})(?:（[^）\n]*）)?[：:]\s*\S", line.strip())
    return bool(
        match
        and match[1]
        not in {"场景", "声音", "音效", "配乐", "字幕", "画面", "出镜角色", "旁白", "画外音"}
        and not match[1].startswith("镜头")
    )
