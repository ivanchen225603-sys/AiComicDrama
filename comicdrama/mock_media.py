"""本地 mock 生成能力：让前端每个按钮都有真实的服务端执行结果，但不调用任何模型。

事实分级（不要改写）：
- 这里全部是**确定性本地规则 / 占位数据**，不是 LLM / TTS / 图生视频 / 渲染结果。
- 每个返回值都带 provider="mock" 与明确的占位说明，前端据此展示，不得写成「模型已生成」。
- 可插拔 Provider 抽象已就位（comicdrama/providers/）：DramaService 的 10 个
  生成动作统一走 DramaProvider，本文件由 MockDramaProvider 逐方法转发；真实实现
  RemoteDramaProvider 只在显式配置 drama_provider=remote 时装配。
  下方 CAPABILITIES 的 switch 值是「按能力切分」的设计命名，实际实现收敛在一个
  RemoteDramaProvider 里，并没有这 6 个独立类。
- 剩下的「最后一公里」= 付费开通 + 填凭据 + 按首次实测核对上游响应形状与计费字段。
  动作签名、状态机与积分口径保持不变。
"""

from __future__ import annotations

import re
from typing import Any

from .errors import AppError
from .script_format import SILENT_SCRIPT, dialogue_line, scene_headings

_PROVIDER = "mock"
_DISCLAIMER = "本地规则 / 占位生成，不是模型输出；付费开通真实模型后由 Provider 替换"

# 每个能力对应：前端动作名 -> 依赖的真实模型 -> 真实实现所在位置。
# 注意 `switch` 一律写真实类名：实际实现只有 MockDramaProvider 与
# RemoteDramaProvider 两个，不存在下面这种「按能力切分的 6 个类」——
# 旧版把设计命名单列成类名，读起来像已经有 6 个可切换实现，属于误导。
CAPABILITIES: tuple[dict[str, str], ...] = (
    {
        "action": "script-doctor",
        "name": "运行剧本医生",
        "model": "LLM 剧本诊断",
        "switch": "RemoteDramaProvider.script_doctor",
        "cost": "LLM 调用",
    },
    {
        "action": "creative-start",
        "name": "创作三选一「使用」",
        "model": "LLM 剧本扩写",
        "switch": "RemoteDramaProvider.creative_start",
        "cost": "LLM 调用",
    },
    {
        "action": "extract-assets",
        "name": "从剧本抽取",
        "model": "LLM 实体抽取",
        "switch": "RemoteDramaProvider.extract_assets",
        "cost": "LLM 调用",
    },
    {
        "action": "resplit-shots-v2",
        "name": "换一版分镜",
        "model": "LLM 分镜拆分",
        "switch": "RemoteDramaProvider.resplit_shots",
        "cost": "LLM 调用",
    },
    {
        "action": "tts-preview",
        "name": "试听",
        "model": "TTS 语音合成",
        "switch": "RemoteDramaProvider.tts_preview",
        "cost": "TTS 调用",
    },
    {
        "action": "change-voice",
        "name": "换音色",
        # 旧版写「TTS 音色库」是错的：这条走的是 LLM 文本推荐，不调 TTS。
        "model": "LLM 音色推荐（不调用 TTS）",
        "switch": "RemoteDramaProvider.change_voice",
        "cost": "LLM 调用",
    },
    {
        "action": "mark-audio-done",
        "name": "标记完成",
        "model": "无（纯本地状态写入）",
        "switch": "服务端本地动作",
        "cost": "免费",
    },
    {
        "action": "preview-film",
        "name": "预览成片",
        "model": "本地 FFmpeg 合成（非模型）",
        "switch": "RemoteDramaProvider._compose",
        "cost": "免费（本地 CPU）",
    },
    {
        "action": "image-to-video",
        "name": "图生视频",
        "model": "图生视频 / videos[] 节点",
        "switch": "RemoteDramaProvider.image_to_video",
        "cost": "媒体生成",
    },
    {
        "action": "generateAssetCandidates",
        "name": "生成候选锚点图",
        "model": "文生图",
        "switch": "RemoteDramaProvider.asset_candidates",
        "cost": "媒体生成",
    },
)

LAST_MILE: tuple[str, ...] = (
    "用户在「模型设置」填写自己的 Liblib / 文本模型 / 配音密钥后即切换为真实生成；未填写时使用本机示例素材",
    "Liblib 文生图（星流 seedreamV4）与图生视频（可灵）按官方接口实现；仓库内测试全部使用本地模拟服务，不含真实付费调用记录",
    "文本模型需支持 JSON 输出；不同厂商的响应包装形态需在首次接入时核对",
    "上游单次真实计费以平台账单为准；本系统积分按内部定价表计算",
    "视频生成的首帧会先上传到上游 OSS（官方文件上传接口），不需要自建公网入口；只有无凭据或上传失败时才回退到部署方配置的 https 公网地址",
    "上游返回的素材链接有时效（约 7 天），生成后立即转存到本机",
    "内容审核只做文本关键词检查；图片与视频的画面审核需接入专门的审核服务",
)

_VOICE_CANDIDATES = (
    "声线 A · 清冷女中音",
    "声线 B · 低沉男声",
    "声线 C · 中性旁白",
    "声线 D · 少年感",
    "声线 E · 温润女声",
)


def _result(kind: str, label: str, payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "provider": _PROVIDER,
        "kind": kind,
        "label": label,
        "payload": payload,
        "note": _DISCLAIMER,
    }


def script_doctor(layers: dict[str, Any]) -> dict[str, Any]:
    """确定性规则检查：不产生任何「AI 建议」的假象，只做可枚举的结构检查。"""
    body = str(layers.get("body") or "")
    outline = str(layers.get("outline") or "")
    logline = str(layers.get("logline") or "")
    scenes = re.findall(r"【场景\s*([^】]+)】", body)
    lines = [x for x in body.splitlines() if x.strip()]
    dialogue = [x for x in lines if dialogue_line(x)]
    findings: list[str] = []
    if len(logline) < 12:
        findings.append("故事设定少于 12 字，建议补清「谁 / 想要什么 / 障碍」")
    if not scenes:
        findings.append("剧本正文未发现【场景 …】标记，无法按场景拆分分镜")
    silent = SILENT_SCRIPT.search("\n".join((logline, outline, body)))
    if len(dialogue) < 2 and not silent:
        findings.append("可识别对白少于 2 条，配音与字幕轨会接近空轨")
    if outline and len(outline) < 20:
        findings.append("分集大纲过短，建议按「起 / 承 / 转 / 合」补齐")
    if len(scenes) >= 2:
        findings.append(f"共识别 {len(scenes)} 个场景、{len(dialogue)} 条对白，可按场景边界拆分")
    if not findings:
        findings.append("结构检查未发现明显缺口；本结果只是规则检查，不是模型审美判断")
    return _result(
        "script-doctor",
        "剧本结构检查（本地规则）",
        {
            "scenes": scenes,
            "dialogue_count": len(dialogue),
            "findings": findings,
            "checked_chars": len(body),
        },
    )


def creative_start(
    kind: str, text: str, *, context: dict[str, Any] | None = None
) -> dict[str, Any]:
    """按入口类型把用户输入套进三层剧本模板；不做任何生成式扩写。"""
    seed = text.strip()
    if not seed:
        raise ValueError("请输入创意或原文")
    script = scene_headings(text if kind == "script" else seed)
    events = [
        part.strip()
        for part in re.split(r"(?<=[。！？])|\r?\n", seed)
        if part.strip() and not re.match(r"^(?:【场景|场景\s*\d*\s*[:：])", part.strip())
    ]
    premise = events[0] if events else seed
    settings = context or {}
    ep = f"第 {settings['episode']} 集" if settings.get("episode") else ""
    if ep and settings.get("eps"):
        ep += f" / 共 {settings['eps']} 集"
    if settings.get("duration"):
        ep += f"（{settings['duration']} 秒）"
    ep = " · ".join(
        filter(
            None, (str(settings.get("genre") or ""), ep, str(settings.get("episodeTitle") or ""))
        )
    )
    outline = "\n".join(dict.fromkeys(events)) or premise
    if kind == "idea":
        script += "\n（取景）先交代人物所在的空间，再切近景呈现关键动作。"
    layers = {"logline": premise, "outline": f"{ep}\n{outline}".strip(), "body": script}
    return _result(
        "creative-start",
        "创作起点骨架（本地模板）",
        {
            "kind": kind,
            "layers": layers,
            "hint": "模板只是可编辑起点；真实扩写需付费开通 LLM Provider",
        },
    )


_SCRIPT_ROLE_LABELS = re.compile(
    r"男生|女生|新娘|新郎|男主角|女主角|母亲|父亲|奶奶|爷爷|老师|医生|护士|店员|保安|司机"
)
_CAST_LINE = re.compile(r"^[（(]?出镜角色\s*[:：]\s*(.+?)[）)]?$")
_NON_SPEAKER_LABELS = {"场景", "声音", "音效", "配乐", "字幕", "画面", "出镜角色"}


def _script_characters(layers: dict[str, Any]) -> list[str]:
    """提取明确列出的角色、对白说话人和叙述里的常见身份称谓。"""
    roles: dict[str, None] = {}
    for line in str(layers.get("body") or "").splitlines():
        line = line.strip()
        if cast := _CAST_LINE.fullmatch(line):
            names = re.split(r"[、，,]", cast[1])
            roles.update(
                (name, None) for part in names if (name := part.strip()) and len(name) <= 32
            )
        elif speaker := re.match(r"^([^\s：（）【】]{2,6})：", line):
            if speaker[1] not in _NON_SPEAKER_LABELS:
                roles[speaker[1]] = None

    for field in ("body", "outline", "logline"):
        for line in str(layers.get(field) or "").splitlines():
            line = line.strip()
            if line.startswith(("【场景", "（", "(")):
                continue
            if field == "body" and re.match(r"^(声音|音效|配乐|字幕|出镜角色)\s*[:：]", line):
                continue
            roles.update((match[0], None) for match in _SCRIPT_ROLE_LABELS.finditer(line))
    return list(roles)


def extract_assets(layers: dict[str, Any]) -> dict[str, Any]:
    """从剧本正文里做确定性的实体抽取（正则 + 白名单），不调用 LLM。"""
    body = str(layers.get("body") or "")
    scenes = re.findall(r"【场景\s*\d+\s*·\s*([^·】]+)", body)
    roles = _script_characters(layers)
    props = [w for w in ("信", "信封", "伞", "灯", "钥匙", "照片") if w in body]
    unique_scenes = list(dict.fromkeys(s.strip() for s in scenes))
    found = {
        "characters": [{"name": r, "prompt": f"角色 {r} 外形锚点（待补）"} for r in roles],
        "scenes": [{"name": s, "prompt": f"场景 {s} 冷调锚点（待补）"} for s in unique_scenes],
        "props": [{"name": p, "prompt": f"道具 {p} 特写锚点（待补）"} for p in props],
    }
    return _result(
        "extract-assets",
        "剧本实体抽取（本地正则）",
        {
            "found": found,
            "counts": {k: len(v) for k, v in found.items()},
            "hint": "抽取结果是候选清单，需要人工确认后才会写入资产库",
        },
    )


def resplit_shots(layers: dict[str, Any]) -> dict[str, Any]:
    """按【场景】边界与对白行确定性拆出分镜草稿；不调用模型，也不自动覆盖已锁定镜头。"""
    body = str(layers.get("body") or "")
    if not body.strip():
        raise ValueError("剧本正文为空，无法拆分分镜")
    scenes = re.split(r"(?=【场景)", body)
    shots: list[dict[str, Any]] = []
    for block in scenes:
        block = block.strip()
        if not block:
            continue
        header = re.match(r"【场景\s*\d+\s*·\s*([^】]+)】", block)
        place = header.group(1).strip() if header else "未标注场景"
        lines = [x.strip() for x in block.splitlines() if x.strip()]
        for line in lines[1:] or [lines[0]]:
            is_dialogue = dialogue_line(line)
            shots.append(
                {
                    "dur": 3 if is_dialogue else 2,
                    "size": "中近景" if is_dialogue else "全景",
                    "desc": f"{place} · {line[:40]}",
                    "prompt": f"{place} {'对白近景' if is_dialogue else '环境镜头'} 冷调 电影感",
                    "line": line if is_dialogue else "",
                    "move": "微推" if is_dialogue else "缓慢横移",
                    "refs": [],
                }
            )
    if "shot_count" in layers or "total_seconds" in layers or "shot_seconds" in layers:
        count = int(layers.get("shot_count", min(len(shots), 60)))
        total = int(layers.get("total_seconds", count * layers.get("shot_seconds", 3)))
        if not 1 <= count <= 60 or total < count:
            raise AppError("invalid_storyboard_timing", "每镜至少 1 秒，镜头数须为 1 至 60", 422)
        seconds, extra = divmod(total, count)
        # 本地规则只分配已有内容。镜头不足时以同场空镜补齐，不能反复朗读同一句。
        timed = []
        for index in range(count):
            start = index * len(shots) // count
            end = (index + 1) * len(shots) // count
            group = shots[start:end]
            item = dict(shots[start], dur=seconds + int(index < extra))
            if group:
                item["desc"] = "；".join(row["desc"] for row in group)
                item["line"] = "\n".join(row["line"] for row in group if row["line"])
            else:
                place = item["desc"].split(" · ", 1)[0]
                item.update(
                    desc=f"{place} · 环境空镜", line="", size="全景", prompt=f"{place} 环境空镜"
                )
            timed.append(item)
        shots = timed
    return _result(
        "resplit-shots",
        "分镜草稿（本地按场景拆分）",
        {
            "shots": shots[:60],
            "count": min(len(shots), 60),
            "hint": "草稿不覆盖已锁定镜头；需人工确认后逐条替换",
        },
    )


def tts_preview(character: str, voice: str, text: str) -> dict[str, Any]:
    return _result(
        "tts-preview",
        f"示例试听 · {character}",
        {
            "character": character,
            "voice": voice,
            "text": text[:80],
            "duration_seconds": round(max(1.0, len(text) * 0.18), 1),
            "audio_url": None,
            "hint": "离线产出确定性示例语音（本机合成音，不是 TTS）；URL 由 Provider 落盘后写回",
        },
    )


def change_voice(character: str, current: str) -> dict[str, Any]:
    candidates = [v for v in _VOICE_CANDIDATES if v != current]
    chosen = candidates[0] if candidates else _VOICE_CANDIDATES[0]
    return _result(
        "change-voice",
        f"音色候选 · {character}",
        {
            "character": character,
            "from": current,
            "to": chosen,
            "candidates": list(_VOICE_CANDIDATES),
            "hint": "候选来自本地固定音色表，不是上游音色库",
        },
    )


def mark_audio_done(
    voices: list[dict[str, Any]], subtitles: list[dict[str, Any]]
) -> dict[str, Any]:
    checked = sum(1 for s in subtitles if s.get("checked"))
    return _result(
        "mark-audio-done",
        "配音与字幕配置完成（本地状态）",
        {
            "voices": len(voices),
            "subtitles": len(subtitles),
            "checked_subtitles": checked,
            "audio_files": 0,
            "hint": "只标记本地配置完成，未生成任何音频轨文件",
        },
    )


def preview_film(project: dict[str, Any]) -> dict[str, Any]:
    shots = project.get("shots") or []
    total = sum(int(s.get("dur", 0)) for s in shots)
    audio = project.get("audio") or {}
    return _result(
        "preview-film",
        "示例成片 · 本机 FFmpeg 合成",
        {
            "name": project.get("name", ""),
            "clips": len(shots),
            "duration_seconds": total,
            "tracks": {
                "video": len(shots),
                "voice": len(audio.get("voices") or []),
                "subtitle": len(audio.get("subtitles") or []),
                "bgm": (audio.get("bgm") or {}).get("name", "未设置"),
            },
            "video_url": None,
            "hint": "离线走与真实模式相同的本机 FFmpeg 合成链；URL 由 Provider 落盘后写回",
        },
    )


def image_to_video(shot: dict[str, Any], size: str) -> dict[str, Any]:
    return _result(
        "image-to-video",
        "示例视频轨 · " + str(shot.get("id", "")),
        {
            "shot_id": shot.get("id"),
            "size": size,
            "duration_seconds": int(shot.get("dur", 3)),
            "video_url": None,
            "cover_url": None,
            "hint": "离线产出确定性静态画面短视频；URL 由 Provider 落盘后写回",
        },
    )


def asset_candidates(asset: dict[str, Any]) -> dict[str, Any]:
    seed = int(asset.get("seed", 1)) + 7
    return _result(
        "asset-candidates",
        "示例锚点图 · " + str(asset.get("name", "")),
        {
            "asset_id": asset.get("id"),
            "seed": seed,
            "count": 1,
            "hint": "离线产出确定性示例图；URL 由 Provider 落盘后写回",
        },
    )


def keyframe(shot: dict[str, Any]) -> dict[str, Any]:
    """关键帧示例图。签名与 mock_media 其它函数一致，URL 由 Provider 落盘后写回。

    `count` 原样回显本次请求的候选张数（真的产出几张由 Provider 决定并写进
    payload.image_urls）：payload 里的数字必须和用户付的钱对得上，不能写死 1。
    """
    return _result(
        "keyframe",
        "示例关键帧 · " + str(shot.get("id", "")),
        {
            "shot_id": shot.get("id"),
            "image_url": None,
            "count": max(1, min(4, int(shot.get("count") or 1))),
            "hint": "离线产出确定性示例关键帧图；URL 由 Provider 落盘后写回",
        },
    )
