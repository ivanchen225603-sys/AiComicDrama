"""Client for the ACE-Step 1.5 native asynchronous REST API.

Contract: https://github.com/ACE-Music/ACE-Step-1.5/blob/v0.1.8/docs/en/API.md
Callers persist the task ID before polling. Only submit() creates a job.
"""

from __future__ import annotations

import hashlib
import http.client
import json
import math
import re
import subprocess
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit

from ..errors import AppError
from ..liblib.assets import media_extension
from ..liblib.contracts import MAX_AUDIO_BYTES

_JSON_LIMIT = 1024 * 1024


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class AceStepProvider:
    name = "acestep"

    def __init__(self, base_url: str, api_key: str = "", *, timeout: float = 30) -> None:
        self.base_url = base_url.strip().rstrip("/")
        origin = urlsplit(self.base_url)
        if (
            origin.scheme not in {"http", "https"}
            or not origin.hostname
            or origin.username is not None
            or origin.password is not None
            or "?" in self.base_url
            or "#" in self.base_url
            or any(ord(c) <= 32 or c == "\\" for c in self.base_url)
        ):
            raise ValueError("ACE-Step 需要 HTTP(S) 服务地址，可带代理子路径")
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("ACE-Step 请求超时必须为正数")
        if any(ord(c) < 32 or ord(c) > 126 for c in api_key):
            raise ValueError("ACE-Step API key 包含无效字符")
        self._origin = (
            origin.scheme,
            origin.hostname,
            origin.port or (443 if origin.scheme == "https" else 80),
        )
        self._mount = origin.path
        self._api_key = api_key
        self.timeout = timeout
        self.source = hashlib.sha256(self.base_url.encode()).hexdigest()
        self._opener = urllib.request.build_opener(_NoRedirect())

    def _request(
        self, endpoint: str, *, body: dict[str, Any] | None = None, limit: int = _JSON_LIMIT
    ) -> bytes:
        headers = {
            "Accept": "audio/*"
            if endpoint.startswith(("/v1/audio?", "/view?"))
            else "application/json"
        }
        if self._api_key:
            headers["Authorization"] = "Bearer " + self._api_key
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body, ensure_ascii=False).encode()
        request = urllib.request.Request(self.base_url + endpoint, data=data, headers=headers)
        try:
            with self._opener.open(request, timeout=self.timeout) as response:
                declared = response.headers.get("Content-Length")
                if declared is not None and (
                    len(declared) > 20 or not declared.isdecimal() or int(declared) > limit
                ):
                    raise AppError("acestep_size", "ACE-Step 返回的数据超出大小限制或长度无效", 502)
                payload = response.read(limit + 1)
                if len(payload) > limit:
                    raise AppError("acestep_size", "ACE-Step 返回的数据超出大小限制", 502)
                if declared is not None and len(payload) != int(declared):
                    raise AppError(
                        "acestep_transport", "ACE-Step 响应传输不完整", 502, retryable=True
                    )
                return payload
        except urllib.error.HTTPError as exc:
            exc.close()
            if endpoint in {"/release_task", "/prompt"} and exc.code in {
                400,
                401,
                403,
                404,
                405,
                413,
                415,
                422,
                429,
            }:
                raise AppError(
                    "acestep_rejected", f"ACE-Step 拒绝提交（HTTP {exc.code}）", 502
                ) from exc
            raise AppError(
                "acestep_http",
                f"ACE-Step 请求失败（HTTP {exc.code}）",
                502,
                retryable=exc.code >= 500 or exc.code in {408, 429},
            ) from exc
        except (OSError, http.client.HTTPException) as exc:
            raise AppError(
                "acestep_transport", "连接 ACE-Step 失败或响应中断", 502, retryable=True
            ) from exc

    def _json(self, endpoint: str, body: dict[str, Any] | None = None) -> Any:
        try:
            packet = json.loads(self._request(endpoint, body=body))
        except (ValueError, RecursionError) as exc:
            raise AppError(
                "acestep_response", "ACE-Step 响应不是有效 JSON，请核对原生 API 路径", 502
            ) from exc
        if (
            not isinstance(packet, dict)
            or packet.get("code") != 200
            or packet.get("error")
            or "data" not in packet
        ):
            raise AppError("acestep_response", "ACE-Step 未返回成功的 API 回执", 502)
        return packet["data"]

    def health(self) -> dict[str, Any]:
        data = self._json("/health")
        if (
            not isinstance(data, dict)
            or data.get("service") != "ACE-Step API"
            or data.get("status") != "ok"
        ):
            raise AppError("acestep_health", "该地址还没有返回 ACE-Step 原生服务健康状态", 502)
        return data

    def submit(self, prompt: str, duration: int) -> str:
        if not isinstance(prompt, str) or not 1 <= len(prompt.strip()) <= 512:
            raise AppError("acestep_prompt", "配乐描述需为 1 至 512 个字符", 400)
        if type(duration) is not int or not 10 <= duration <= 600:
            raise AppError("acestep_duration", "ACE-Step 配乐时长需为 10 至 600 整秒", 400)
        body = {
            "task_type": "text2music",
            "prompt": prompt.strip(),
            "lyrics": "[Instrumental]",
            "thinking": False,
            "sample_mode": False,
            "use_format": False,
            "audio_duration": duration,
            "audio_format": "mp3",
            "batch_size": 1,
        }
        try:
            data = self._json("/release_task", body)
            task_id = data.get("task_id") if isinstance(data, dict) else None
            if isinstance(task_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", task_id):
                return task_id
        except AppError as exc:
            if exc.code == "acestep_rejected":
                raise
            raise AppError(
                "acestep_submit_unknown", "未收到有效任务编号，ACE-Step 可能已接收本次生成", 502
            ) from exc
        raise AppError("acestep_submit_unknown", "ACE-Step 提交回执缺少有效任务编号", 502)

    def _audio_file(self, locator: Any) -> str:
        invalid = AppError("acestep_file", "ACE-Step 未返回本站的音频下载地址", 502)
        if (
            not isinstance(locator, str)
            or len(locator) > 16384
            or locator.startswith("//")
            or any(ord(c) < 32 for c in locator)
        ):
            raise invalid
        try:
            url = urlsplit(locator)
            if url.scheme or url.netloc:
                origin = (
                    url.scheme,
                    url.hostname,
                    url.port or (443 if url.scheme == "https" else 80),
                )
                if origin != self._origin or url.username is not None or url.password is not None:
                    raise invalid
            if url.path not in {"v1/audio", "/v1/audio", self._mount + "/v1/audio"} or url.fragment:
                raise invalid
            args = parse_qsl(
                url.query, keep_blank_values=True, strict_parsing=True, max_num_fields=1
            )
            if len(args) != 1 or args[0][0] != "path" or not args[0][1] or "\x00" in args[0][1]:
                raise invalid
            return "/v1/audio?" + urlencode(args)
        except ValueError as exc:
            raise invalid from exc

    def status(self, task_id: str) -> dict[str, Any]:
        data = self._json("/query_result", {"task_id_list": [task_id]})
        if (
            not isinstance(data, list)
            or len(data) != 1
            or not isinstance(data[0], dict)
            or data[0].get("task_id") != task_id
        ):
            raise AppError(
                "acestep_receipt",
                "ACE-Step 未返回该任务的状态，请按原编号再次查询",
                502,
                retryable=True,
            )
        row = data[0]
        state = str(row.get("status"))
        if state == "0":
            return {"state": "running"}
        if state == "2":
            return {"state": "failed", "message": "ACE-Step 报告配乐生成失败"}
        if state != "1":
            raise AppError("acestep_response", "ACE-Step 返回未知任务状态", 502)
        result = row.get("result")
        if isinstance(result, str):
            try:
                result = json.loads(result)
            except (ValueError, RecursionError) as exc:
                raise AppError("acestep_response", "ACE-Step 音频结果格式错误", 502) from exc
        if not isinstance(result, list) or not result or not isinstance(result[0], dict):
            raise AppError("acestep_response", "ACE-Step 成功回执缺少音频", 502)
        first = result[0]
        return {
            "state": "ready",
            "file": self._audio_file(first.get("file")),
            "model": first.get("dit_model"),
            "seed": first.get("seed_value"),
        }

    def download(self, file: str) -> bytes:
        data = self._request(self._audio_file(file), limit=MAX_AUDIO_BYTES)
        try:
            extension = media_extension("audio", data)
        except AppError as exc:
            raise AppError("acestep_audio", "ACE-Step 未返回可识别的音频文件", 502) from exc
        if extension != "mp3":
            raise AppError("acestep_audio", "ACE-Step 输出与请求的 MP3 格式不一致", 502)
        try:
            probe = subprocess.run(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-protocol_whitelist",
                    "pipe",
                    "-f",
                    "mp3",
                    "-i",
                    "pipe:0",
                    "-select_streams",
                    "a:0",
                    "-show_entries",
                    "stream=codec_name",
                    "-of",
                    "csv=p=0",
                ],
                input=data,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=20,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise AppError("acestep_probe", "无法使用 ffprobe 校验配乐文件", 503) from exc
        if probe.returncode or probe.stdout.strip() != b"mp3":
            raise AppError("acestep_audio", "配乐文件未包含可识别的 MP3 音轨", 502)
        return data
