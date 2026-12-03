"""ACE-Step XL Turbo via the ComfyUI prompt/history API.

Graph reference: https://github.com/Comfy-Org/workflow_templates/blob/main/templates/audio_ace_step1_5_xl_turbo.json
"""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import urllib.request
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit

from ..errors import AppError
from .acestep import AceStepProvider, _NoRedirect
from .comfyui import WORKFLOWS, _ComfyHTTPSHandler

OUTPUT_NODE = "111"


def music_graph(prompt: str, duration: int) -> dict[str, Any]:
    if not isinstance(prompt, str) or not 1 <= len(prompt.strip()) <= 512:
        raise AppError("acestep_prompt", "配乐描述需为 1 至 512 个字符", 400)
    if type(duration) is not int or not 10 <= duration <= 600:
        raise AppError("acestep_duration", "配乐时长需为 10 至 600 整秒", 400)
    graph: dict[str, Any] = json.loads(
        (WORKFLOWS / "acestep_xl_turbo.json").read_text(encoding="utf-8")
    )
    seed = secrets.randbits(53)
    encoder = graph["94"]["inputs"]
    encoder.update(tags=prompt.strip(), seed=seed, duration=float(duration))
    tempo = re.search(r"\b(\d{2,3})\s*bpm\b", prompt, re.IGNORECASE)
    if tempo and 10 <= int(tempo[1]) <= 300:
        encoder["bpm"] = int(tempo[1])
    graph["98"]["inputs"]["seconds"] = float(duration)
    graph["3"]["inputs"]["seed"] = seed
    return graph


class ComfyMusicProvider(AceStepProvider):
    name = "acestep-comfyui"

    def __init__(self, base_url: str, api_key: str = "", *, timeout: float = 30) -> None:
        super().__init__(base_url, api_key, timeout=timeout)
        self._opener = urllib.request.build_opener(_NoRedirect(), _ComfyHTTPSHandler())
        self.source = hashlib.sha256(("comfyui:" + self.base_url).encode()).hexdigest()

    def _packet(
        self, endpoint: str, body: dict[str, Any] | None = None, *, limit: int = 1024 * 1024
    ) -> dict[str, Any]:
        try:
            result = json.loads(self._request(endpoint, body=body, limit=limit))
        except (ValueError, RecursionError) as exc:
            raise AppError("acestep_response", "ComfyUI 未返回有效的 JSON 回执", 502) from exc
        if not isinstance(result, dict):
            raise AppError("acestep_response", "ComfyUI 回执格式无效", 502)
        return result

    def health(self) -> dict[str, Any]:
        specs = self._packet("/object_info", limit=24 * 1024 * 1024)
        for node in music_graph("Instrumental film score", 10).values():
            kind = node["class_type"]
            definition = specs.get(kind)
            if not isinstance(definition, dict):
                raise AppError("acestep_health", f"ComfyUI 缺少配乐节点 {kind}", 502)
            declared = definition["input"]["required"] | definition["input"].get("optional", {})
            if not set(definition["input"]["required"]) <= node["inputs"].keys():
                raise AppError("acestep_health", f"ComfyUI 节点 {kind} 的所需参数已改变", 502)
            for key, value in node["inputs"].items():
                prop = declared.get(key)
                if not prop:
                    raise AppError("acestep_health", f"ComfyUI 节点 {kind} 不支持 {key}", 502)
                choices = (
                    prop[0]
                    if isinstance(prop[0], list)
                    else (prop[1].get("options") if len(prop) > 1 and prop[0] == "COMBO" else None)
                )
                if choices is not None and value not in choices:
                    raise AppError("acestep_health", f"ComfyUI 节点 {kind} 缺少 {value}", 502)
        return {"status": "ok", "service": "ComfyUI ACE-Step XL Turbo", "workflow_available": True}

    def submit(self, prompt: str, duration: int) -> str:
        graph = music_graph(prompt, duration)
        try:
            packet = self._packet("/prompt", {"prompt": graph})
            if packet.get("error") or packet.get("node_errors"):
                raise AppError(
                    "acestep_rejected", "ComfyUI 拒绝了配乐工作流，请检查节点与权重", 502
                )
            jid = packet.get("prompt_id")
            if isinstance(jid, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", jid):
                return jid
        except AppError as exc:
            if exc.code == "acestep_rejected":
                raise
            raise AppError(
                "acestep_submit_unknown", "ComfyUI 可能已接收配乐，请先核对队列", 502
            ) from exc
        raise AppError("acestep_submit_unknown", "ComfyUI 未返回有效的配乐任务编号", 502)

    def _audio_file(self, locator: Any) -> str:
        invalid = AppError("acestep_file", "ComfyUI 未返回本任务的 MP3 输出文件", 502)
        if not isinstance(locator, str) or not locator.startswith("/view?") or len(locator) > 2048:
            raise invalid
        try:
            url = urlsplit(locator)
            pairs = parse_qsl(
                url.query, keep_blank_values=True, strict_parsing=True, max_num_fields=3
            )
        except ValueError as exc:
            raise invalid from exc
        args = dict(pairs)
        if (
            url.fragment
            or set(args) != {"filename", "subfolder", "type"}
            or args["type"] != "output"
        ):
            raise invalid
        if not re.fullmatch(r"[\w .-]{1,240}\.mp3", args["filename"], re.IGNORECASE):
            raise invalid
        if args["subfolder"] and any(
            not re.fullmatch(r"[\w -][\w .-]{0,127}", p) for p in args["subfolder"].split("/")
        ):
            raise invalid
        return "/view?" + urlencode(args)

    def status(self, task_id: str) -> dict[str, Any]:
        if not isinstance(task_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", task_id):
            raise AppError("acestep_receipt", "ComfyUI 配乐编号无效", 400)
        record = self._packet("/history/" + task_id).get(task_id)
        if not record:
            return {"state": "running"}
        if not isinstance(record, dict) or not isinstance(record.get("status"), dict):
            raise AppError("acestep_response", "ComfyUI 配乐任务状态暂不可读", 502)
        status = record["status"]
        for event in status.get("messages") or []:
            if not isinstance(event, list) or len(event) != 2 or not isinstance(event[1], dict):
                continue
            if event[0] == "execution_interrupted":
                return {"state": "failed", "message": "ComfyUI 配乐执行已中断。"}
            if event[0] == "execution_error":
                failure = str(event[1].get("exception_type") or "")
                if "OutOfMemory" in failure:
                    return {"state": "failed", "message": "ComfyUI 生成配乐时显存不足。"}
                return {"state": "failed", "message": "ComfyUI 配乐节点执行失败。"}
        if status.get("status_str") == "error":
            return {"state": "failed", "message": "ComfyUI 配乐节点执行失败。"}
        if not status.get("completed"):
            return {"state": "running"}
        outputs = record.get("outputs")
        output = outputs.get(OUTPUT_NODE) if isinstance(outputs, dict) else None
        files = output.get("audio") if isinstance(output, dict) else None
        if not isinstance(files, list) or len(files) != 1 or not isinstance(files[0], dict):
            raise AppError("acestep_audio", "ComfyUI 输出节点没有返回一首 MP3", 502)
        item = files[0]
        locator = self._audio_file(
            "/view?" + urlencode({k: item.get(k, "") for k in ("filename", "subfolder", "type")})
        )
        return {"state": "ready", "file": locator, "model": "ACE-Step 1.5 XL Turbo"}
