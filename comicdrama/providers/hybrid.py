"""按能力组合文本、配音和媒体服务。每笔费用与素材归属由实际处理该能力的 Provider 决定。"""

from __future__ import annotations

from typing import Any

from ..errors import AppError


class HybridDramaProvider:
    name = "remote"

    def __init__(self, media: Any, fallback: Any, *, text: Any = None, tts: Any = None) -> None:
        self.media = media
        self.fallback = fallback
        self.text = text
        self.tts = tts

    @property
    def media_name(self) -> str:
        return str(self.media.name)

    @property
    def source_names(self) -> dict[str, str]:
        return {
            "llm": self._text().name,
            "tts": self.tts.name if self.tts else self.name,
            "liblib": self.media_name,
        }

    @property
    def channels(self) -> dict[str, str]:
        base = dict(getattr(self.media, "channels", {}) or {})
        if self.media.name == "mock":
            base.update({"keyframe": "mock", "image-to-video": "mock"})
        base["text"] = "llm" if self.text is not None else "builtin"
        base["voice"] = "tts" if self.tts is not None else "builtin"
        return base

    @property
    def preview_capabilities(self) -> dict[str, bool]:
        caps = getattr(self.media, "preview_capabilities", None)
        if isinstance(caps, dict):
            return {
                "keyframe": bool(caps.get("keyframe")),
                "image-to-video": bool(caps.get("image-to-video")),
            }
        return {"keyframe": False, "image-to-video": False}

    def _text(self) -> Any:
        return self.text if self.text is not None else self.fallback

    # ---- 文本 ----
    def script_doctor(self, layers: dict[str, Any], *, owner: str) -> dict[str, Any]:
        return self._text().script_doctor(layers, owner=owner)

    def creative_start(
        self, kind: str, text: str, *, owner: str, context: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        return self._text().creative_start(kind, text, owner=owner, context=context)

    def extract_assets(self, layers: dict[str, Any], *, owner: str) -> dict[str, Any]:
        return self._text().extract_assets(layers, owner=owner)

    def resplit_shots(self, layers: dict[str, Any], *, owner: str) -> dict[str, Any]:
        return self._text().resplit_shots(layers, owner=owner)

    def change_voice(self, character: str, current: str, *, owner: str) -> dict[str, Any]:
        return self._text().change_voice(character, current, owner=owner)

    # ---- 配音 ----
    def tts_preview(self, character: str, voice: str, text: str, *, owner: str) -> dict[str, Any]:
        if self.tts is None:
            # 真实模式下不再用示例提示音冒充配音：明确告知，成片只带字幕与背景音乐。
            raise AppError("drama_tts_config", "未配置配音服务", 503)
        return self.tts.tts_preview(character, voice, text, owner=owner)

    def mark_audio_done(
        self, voices: list[dict[str, Any]], subtitles: list[dict[str, Any]], *, owner: str
    ) -> dict[str, Any]:
        return self.media.mark_audio_done(voices, subtitles, owner=owner)

    # ---- 图片 / 视频 / 成片 ----
    def preview_film(self, project: dict[str, Any], *, owner: str) -> dict[str, Any]:
        return self.media.preview_film(project, owner=owner)

    def image_to_video(
        self, shot: dict[str, Any], size: str, *, owner: str, first_frame: bytes | None = None
    ) -> dict[str, Any]:
        return self.media.image_to_video(shot, size, owner=owner, first_frame=first_frame)

    def asset_candidates(self, asset: dict[str, Any], *, owner: str) -> dict[str, Any]:
        return self.media.asset_candidates(asset, owner=owner)

    def keyframe(
        self, shot: dict[str, Any], *, owner: str, first_frame: bytes | None = None
    ) -> dict[str, Any]:
        return self.media.keyframe(shot, owner=owner, first_frame=first_frame)

    def __getattr__(self, name: str) -> Any:
        # 其他可选能力（如 keyframe 的多候选参数探测）沿用真实 Provider 的实现。
        return getattr(self.media, name)
