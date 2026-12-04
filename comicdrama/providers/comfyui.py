"""ComfyUI 本地服务适配器。工作流由部署方导出为 API 格式，按节点输入绑定参数。"""

from __future__ import annotations

import hashlib
import http.client
import json
import logging
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from ..config import COMFYUI_VIDEO_TIMEOUTS
from ..errors import AppError
from ..generation_metrics import record_render
from ..liblib.assets import media_extension
from ..liblib.contracts import ASSET_LIMITS
from ..media_store import DramaMediaStore
from .base import result
from .comfy_progress import PromptProgress, progress_socket
from .remote import RemoteDramaConfig, RemoteDramaProvider

log = logging.getLogger(__name__)
WORKFLOWS = Path(__file__).with_name("workflows")
VIDEO_FPS = 24
VIDEO_NEGATIVE = (
    "extra fingers, missing fingers, severed fingers, fused digits, malformed hands, "
    "incorrect human anatomy, twisted limbs, intersecting limbs, body clipping through objects, "
    "disfigured face, identity drift, melting frames, temporal tearing, flicker, "
    "floating objects, impossible gravity, foot sliding, duplicated props, jitter, subtitles, watermark"
)


def _node_error(report: dict[str, Any]) -> str:
    messages = []
    for node, info in (report.get("node_errors") or {}).items():
        for error in info.get("errors", []):
            messages.append(
                f"{node} {info.get('class_type', '')}: {error.get('message', '')} {error.get('details', '')}"
            )
    for event, data in (report.get("status") or {}).get("messages", []):
        if event in {"execution_error", "execution_interrupted"}:
            messages.append(
                f"{data.get('node_id', '')} {data.get('node_type', '')}: {data.get('exception_type', event)} {data.get('exception_message', '')}"
            )
    if not messages and isinstance(report.get("error"), dict):
        messages.append(str(report["error"].get("message", "")))
    return " | ".join(" ".join(m.split()) for m in messages)[:1200]


class _ComfyHTTPSConnection(http.client.HTTPSConnection):
    """Retry timeouts during connection establishment, before sending the HTTP request."""

    def connect(self) -> None:
        original_timeout = self.timeout
        if original_timeout is None:
            super().connect()
            return
        deadline = time.monotonic() + original_timeout
        try:
            for attempt in range(3):
                self.timeout = min(10.0, max(0.01, deadline - time.monotonic()))
                try:
                    super().connect()
                except TimeoutError:
                    # connect() runs inside send(); HTTPConnection.close() would reset
                    # its pending request to Idle before getresponse() can consume it.
                    if self.sock is not None:
                        self.sock.close()
                        self.sock = None
                    if attempt == 2 or time.monotonic() >= deadline:
                        raise
                    log.warning("Retrying timed-out ComfyUI HTTPS connection")
                else:
                    assert self.sock is not None
                    self.sock.settimeout(original_timeout)
                    return
        finally:
            self.timeout = original_timeout


class _ComfyHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_ComfyHTTPSConnection, req)


class ComfyUIProvider(RemoteDramaProvider):
    name = "comfyui"

    def __init__(
        self,
        config: RemoteDramaConfig,
        media_store: DramaMediaStore,
        base_url: str,
        *,
        workflows: dict[str, str] | None = None,
        video_timeout: float | None = None,
        video_profile: str = "wan22_5b",
        metrics_dir: Path | None = None,
    ) -> None:
        super().__init__(config, media_store)
        self._opener = urllib.request.build_opener(_ComfyHTTPSHandler())
        self.base_url = base_url.rstrip("/")
        parsed = urllib.parse.urlsplit(self.base_url)
        if (
            parsed.scheme not in {"https", "http"}
            or not parsed.netloc
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("ComfyUI URL 需要 HTTP(S) 主机和可选子路径")
        self.workflows = {mode: str(WORKFLOWS / (mode + ".json")) for mode in ("t2i", "i2i", "i2v")}
        if video_profile not in COMFYUI_VIDEO_TIMEOUTS:
            raise ValueError(f"未知 ComfyUI 视频档位 {video_profile}")
        self.video_profile = video_profile
        self.metrics_dir = metrics_dir
        self.video_template = WORKFLOWS / (
            "i2v_14b_fp8.json" if video_profile == "wan22_14b_fp8" else "i2v.json"
        )
        self.workflows["i2v"] = str(self.video_template)
        self.workflows.update({k: v for k, v in (workflows or {}).items() if v})
        self.video_timeout = (
            COMFYUI_VIDEO_TIMEOUTS[video_profile] if video_timeout is None else video_timeout
        )

    @property
    def active_video_profile(self) -> str:
        return self.video_profile if self._uses_bundled_workflow("i2v") else "custom"

    def _uses_bundled_workflow(self, mode: str) -> bool:
        template = self.video_template if mode == "i2v" else WORKFLOWS / f"{mode}.json"
        return Path(self.workflows[mode]).resolve() == template.resolve()

    @property
    def channels(self) -> dict[str, str]:
        return {"keyframe": self.name, "image-to-video": self.name}

    @property
    def preview_capabilities(self) -> dict[str, bool]:
        """关键帧是否使用参考图在执行时决定，因此两个工作流都须支持预览。"""
        return {
            "keyframe": self._uses_bundled_workflow("t2i") and self._uses_bundled_workflow("i2i"),
            "image-to-video": self._uses_bundled_workflow("i2v"),
        }

    def _http(
        self,
        path: str,
        *,
        timeout: float,
        data: bytes | None = None,
        content_type: str = "application/json",
        limit: int = 4 * 1024 * 1024,
    ) -> bytes:
        req = urllib.request.Request(
            self.base_url + path, data=data, headers={"Content-Type": content_type}
        )
        try:
            with self._opener.open(req, timeout=timeout) as resp:
                raw = resp.read(limit + 1)
                headers = getattr(resp, "headers", {})
                length = headers.get("Content-Length")
                if length and len(raw) < min(limit + 1, int(length)):
                    raise http.client.IncompleteRead(raw, int(length) - len(raw))
        except urllib.error.HTTPError as exc:
            if path == "/prompt" and exc.code in (400, 422):
                try:
                    detail = _node_error(self._response(exc.read(65536)))
                except AppError:
                    detail = ""
                log.warning("ComfyUI rejected prompt: %s", detail)
                raise AppError(
                    "drama_config", f"ComfyUI 拒绝了工作流：{detail or exc.reason}", 422
                ) from exc
            raise AppError(
                "drama_generation_held",
                f"ComfyUI 返回 HTTP {exc.code}",
                502,
                retryable=exc.code in (429, 502, 503, 504),
            ) from exc
        except (OSError, http.client.IncompleteRead) as exc:
            raise AppError(
                "drama_generation_held",
                f"ComfyUI 请求失败 ({path.split('?')[0]})：{exc}",
                502,
                retryable=True,
            ) from exc
        if len(raw) > limit:
            raise AppError("asset_too_large", "ComfyUI 响应超出大小限制", 502)
        return raw

    @staticmethod
    def _response(raw: bytes) -> dict[str, Any]:
        try:
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError
            return data
        except ValueError as exc:
            raise AppError("drama_generation_held", "ComfyUI 未返回有效的 JSON 对象", 502) from exc

    def system_stats(self) -> dict[str, Any]:
        stats = self._response(self._http("/system_stats", timeout=20))
        if not isinstance(stats.get("devices"), list):
            raise AppError("drama_config", "system_stats 缺少设备列表，请检查 ComfyUI 子路径", 502)
        return stats

    def _workflow(self, mode: str) -> tuple[dict[str, Any], str]:
        try:
            spec = json.loads(Path(self.workflows[mode]).read_text(encoding="utf-8-sig"))
            if "prompt" in spec and "output_node" in spec:
                graph, node = spec["prompt"], str(spec["output_node"])
            else:
                graph = spec
                output_type = "SaveVideo" if mode == "i2v" else "SaveImage"
                (node,) = [k for k, v in graph.items() if v.get("class_type") == output_type]
            if node not in graph or not all(isinstance(n["inputs"], dict) for n in graph.values()):
                raise ValueError
            tokens = {v for n in graph.values() for v in n["inputs"].values() if isinstance(v, str)}
            if "$prompt" not in tokens or (mode != "t2i" and "$image" not in tokens):
                raise ValueError
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            raise AppError(
                "drama_config", f"请配置有效的 ComfyUI {mode} 工作流及输出节点", 503
            ) from exc
        return graph, node

    def _upload(self, frame: bytes) -> str:
        ext = media_extension("image", frame)
        boundary = uuid.uuid4().hex
        mime = "jpeg" if ext == "jpg" else ext
        header = (
            f'--{boundary}\r\nContent-Disposition: form-data; name="image"; '
            f'filename="{uuid.uuid4().hex}.{ext}"\r\nContent-Type: image/{mime}\r\n\r\n'
        )
        # The UUID filename and the complete body remain identical on a transport retry.
        raw = self._transfer(
            "/upload/image",
            data=header.encode() + frame + f"\r\n--{boundary}--\r\n".encode(),
            content_type=f"multipart/form-data; boundary={boundary}",
            timeout=120,
        )
        info = self._response(raw)
        name = info.get("name")
        if not isinstance(name, str) or not name:
            raise AppError("drama_config", "ComfyUI 未接收参考图", 422)
        return "/".join(filter(None, (info.get("subfolder"), name)))

    def _render(
        self,
        mode: str,
        item: dict[str, Any],
        owner: str,
        frame: bytes | None,
        *,
        stage: str,
        submit_only: bool = False,
    ) -> dict[str, Any]:
        start = time.monotonic()
        graph, output_node = self._workflow(mode)
        settings = dict(item.get("project_settings") or {})
        bundled = self._uses_bundled_workflow(mode)
        quality = (
            "preview"
            if bundled and str(item.get("quality") or "").strip().lower() == "preview"
            else "final"
        )
        width, height = self._dimensions(settings)
        prompt = self._prompt_with_settings(
            str(item.get("prompt") or item.get("desc") or item.get("name") or ""), settings
        )
        if bundled:
            step = 32 if mode == "i2v" else 16
            width, height = (max(step, round(n / step) * step) for n in (width, height))
            if quality == "preview":
                width, height = (max(256, round(n * 0.75 / step) * step) for n in (width, height))
        duration = int(item.get("dur") or self.cfg.shot_seconds)
        frames = duration * VIDEO_FPS
        # The video VAE represents 4n+1 frames. Trim decoded frames before muxing.
        seed = item.get("seed")
        if seed is None:
            seed = secrets.randbits(53)
        if type(seed) is not int or not 0 <= seed < 2**64:
            raise ValueError("seed 必须是 0 至 2^64-1 的整数")
        values = {
            "$prompt": prompt,
            "$seed": seed,
            "$negative_prompt": VIDEO_NEGATIVE,
            "$width": width,
            "$height": height,
            "$duration": duration,
            "$fps": VIDEO_FPS,
            "$latent_frames": ((frames - 1 + 3) // 4) * 4 + 1,
            "$output_frames": frames,
        }
        if frame:
            values["$image"] = self._upload(frame)
        if mode == "i2i" and bundled:
            # Extend the bundled positive/negative conditioning chain for ensemble shots.
            additional = dict.fromkeys(item.get("anchor_media_ids") or [])
            additional.pop(item.get("first_frame_asset_id"), None)
            for index, asset_id in enumerate(additional, 1):
                image = self._upload(self.media_store.resolve(owner, asset_id).read_bytes())
                self._add_reference(graph, index, image)
        for node in graph.values():
            for key, value in node["inputs"].items():
                if isinstance(value, str) and value in values:
                    node["inputs"][key] = values[value]
        if quality == "preview":
            if mode == "i2v":
                for node in graph.values():
                    ctype = node.get("class_type")
                    inputs = node["inputs"]
                    if ctype == "KSampler":
                        inputs["steps"] = max(8, round(int(inputs["steps"]) * 0.45))
                    elif ctype == "KSamplerAdvanced":
                        orig_steps = max(1, int(inputs["steps"]))
                        preview_steps = max(12, round(orig_steps * 0.4))
                        start_at = int(inputs.get("start_at_step", 0))
                        end_at = int(inputs.get("end_at_step", orig_steps))
                        inputs["steps"] = preview_steps
                        inputs["start_at_step"] = min(
                            preview_steps, round(start_at * preview_steps / orig_steps)
                        )
                        inputs["end_at_step"] = max(
                            inputs["start_at_step"] + 1,
                            min(preview_steps, round(end_at * preview_steps / orig_steps)),
                        )
            elif mode in ("t2i", "i2i"):
                for node in graph.values():
                    if node.get("class_type") == "Flux2Scheduler":
                        node["inputs"]["steps"] = max(2, int(node["inputs"]["steps"]) // 2)
        checkpoint = item.get("_comfy_checkpoint")
        marker = uuid.uuid4().hex if submit_only or checkpoint else ""
        samplers = {}
        if mode == "i2v" and bundled and self.video_profile == "wan22_14b_fp8":
            for name, node in graph.items():
                if node["class_type"] == "KSamplerAdvanced":
                    inputs = node["inputs"]
                    start_at, end_at = inputs["start_at_step"], inputs["end_at_step"]
                    samplers[name] = [start_at, end_at - start_at, inputs["steps"]]
        effective_profile = (
            f"{self.active_video_profile}:preview"
            if mode == "i2v" and quality == "preview"
            else self.active_video_profile
        )
        receipt = {
            "node": output_node,
            "base": self.base_url,
            "profile": effective_profile,
            "quality": quality,
            "seed": seed,
            "input": item.get("_video_input", {}),
            "started": time.time(),
            "marker": marker,
            "mode": mode,
            "samplers": samplers,
        }
        if checkpoint:
            receipt["input"] = {**item.get("_video_input", {}), "effectivePrompt": prompt}
            checkpoint(receipt)
        request: dict[str, Any] = {"prompt": graph}
        if marker:
            request["extra_data"] = {"comicdrama_attempt": marker}
        if checkpoint:
            request["client_id"] = marker
            with progress_socket(self.base_url, marker) as socket:
                job_id = self._submit_prompt(request, self.cfg.media_timeout)
                checkpoint({**receipt, "job": job_id})
                tracker = PromptProgress(socket, job_id, samplers, item["_comfy_progress"])
                asset = self._collect_job(job_id, output_node, mode, owner, tracker=tracker)
        else:
            job_id = self._submit_prompt(
                request,
                min(15, self.cfg.media_timeout) if submit_only else self.cfg.media_timeout,
            )
            if submit_only:
                return {
                    "job": job_id,
                    "node": output_node,
                    "seed": seed,
                    "source": self.asset_job_source,
                    "marker": marker,
                }
            asset = self._collect_job(job_id, output_node, mode, owner)
        info = {
            "seed": seed,
            "prompt_id": job_id,
            "elapsed_seconds": round(time.monotonic() - start, 3),
            "execution_seconds": asset.get("execution_seconds"),
            "stage": stage,
            "quality": quality,
            "video_profile": effective_profile if mode == "i2v" else None,
        }
        if self.metrics_dir is not None:
            record_render(
                self.metrics_dir / owner,
                {
                    **info,
                    "project_id": item.get("project_id"),
                    "shot_id": item.get("id"),
                    "asset_id": asset["asset_id"],
                },
            )
        return {**asset, **info}

    def _submit_prompt(self, request: dict[str, Any], timeout: float) -> str:
        reply = self._http("/prompt", data=json.dumps(request).encode(), timeout=timeout)
        job_id = self._response(reply).get("prompt_id")
        if not isinstance(job_id, str) or not job_id:
            raise AppError("drama_generation_held", "ComfyUI 未返回任务编号", 502)
        return job_id

    @staticmethod
    def _add_reference(graph: dict[str, Any], index: int, filename: str) -> None:
        # Nodes 14..18 are the bundled LoadImage → scale → VAEEncode → ReferenceLatent pair.
        guider = graph["10"]["inputs"]
        ids = {str(n): f"ref{index}_{n}" for n in range(14, 19)}
        for original, new in ids.items():
            inputs = dict(graph[original]["inputs"])
            for k, v in inputs.items():
                if isinstance(v, list) and v[0] in ids:
                    inputs[k] = [ids[v[0]], v[1]]
            graph[new] = {"class_type": graph[original]["class_type"], "inputs": inputs}
        graph[ids["14"]]["inputs"]["image"] = filename
        for key, n in (("positive", "17"), ("negative", "18")):
            graph[ids[n]]["inputs"]["conditioning"] = guider[key]
            guider[key] = [ids[n], 0]

    def _collect_job(
        self, job: str, node: str, mode: str, owner: str, *, tracker: PromptProgress | None = None
    ) -> dict[str, Any]:
        try:
            return self._wait_for_output(job, node, mode, owner, tracker=tracker)
        except AppError as exc:
            if exc.code == "drama_generation_failed" or exc.status >= 500:
                raise
            raise AppError(
                "drama_generation_held", f"任务 {job} 已提交，暂未取回结果：{exc.message}", 502
            ) from exc

    def _wait_for_output(
        self,
        job_id: str,
        output_node: str,
        mode: str,
        owner: str,
        *,
        tracker: PromptProgress | None = None,
    ) -> dict[str, Any]:
        deadline = time.monotonic() + (
            self.video_timeout if mode == "i2v" else self.cfg.media_timeout
        )
        kind = "video" if mode == "i2v" else "image"
        failures = 0
        while (remaining := deadline - time.monotonic()) > 0:
            try:
                history = self._history(job_id, timeout=min(15, remaining))
            except AppError as exc:
                if not exc.retryable:
                    raise
                failures += 1
                if tracker:
                    tracker.report("reconnecting")
                if tracker and failures >= 3:
                    raise
            else:
                failures = 0
                if history and tracker:
                    tracker.report("collecting")
                if asset := self._job_output(history, job_id, output_node, kind, owner):
                    return asset
                if tracker and (tracker.socket is None or not tracker.last):
                    try:
                        status, _ = self._queued_job(lambda row: self._row_id(row) == job_id)
                    except AppError:
                        pass
                    else:
                        if status and tracker.last.get("stage") != "collecting":
                            tracker.report(status)
            wake = min(deadline, time.monotonic() + self.cfg.poll_seconds)
            while (wait := wake - time.monotonic()) > 0:
                if not tracker or not tracker.read(wait):
                    time.sleep(wait)
                    break
        raise AppError("drama_generation_timeout", f"等待 ComfyUI 任务 {job_id} 超时", 504)

    def _history(self, job_id: str, *, timeout: float = 10) -> Any:
        try:
            return self._response(
                self._http("/history/" + urllib.parse.quote(job_id, safe=""), timeout=timeout)
            ).get(job_id)
        except AppError as exc:
            if isinstance(exc.__cause__, urllib.error.HTTPError) and exc.__cause__.code == 404:
                return None
            raise

    @staticmethod
    def _row_id(row: Any) -> str:
        return row[1] if isinstance(row, list) and len(row) > 1 and isinstance(row[1], str) else ""

    def _queued_job(self, matches: Any) -> tuple[str, str]:
        queue = self._response(self._http("/queue", timeout=5))
        for field, stage in (("queue_running", "running"), ("queue_pending", "queued")):
            for row in queue.get(field, []):
                if self._row_id(row) and matches(row):
                    return stage, self._row_id(row)
        return "", ""

    def _job_output(
        self, history: Any, job_id: str, output_node: str, kind: str, owner: str
    ) -> dict[str, Any] | None:
        if history:
            status = history.get("status") or {}
            if status.get("status_str") == "error" or any(
                isinstance(event, list) and event and event[0] == "execution_interrupted"
                for event in status.get("messages", [])
            ):
                detail = _node_error(history) or "未返回节点详情"
                log.error("ComfyUI prompt %s failed: %s", job_id, detail)
                raise AppError(
                    "drama_generation_failed", f"ComfyUI 任务 {job_id} 执行失败：{detail}", 422
                )
            outputs = history.get("outputs")
            if not isinstance(outputs, dict):
                raise AppError("drama_generation_held", f"任务 {job_id} 的结果暂时无法解析", 502)
            output = outputs.get(output_node, {})
            fields = ("videos", "gifs", "images") if kind == "video" else ("images",)
            for field in fields:
                for file in output.get(field, []):
                    if file.get("type") != "output" or not file.get("filename"):
                        continue
                    query = urllib.parse.urlencode(
                        {k: file[k] for k in ("filename", "subfolder", "type") if k in file}
                    )
                    media = self._download_output(query, kind, job_id)
                    asset = self._persist(owner, kind, media)
                    events = {}
                    for event in (history.get("status") or {}).get("messages", []):
                        if (
                            isinstance(event, list)
                            and len(event) == 2
                            and isinstance(event[1], dict)
                        ):
                            ts = event[1].get("timestamp")
                            if (
                                event[0] in ("execution_start", "execution_success")
                                and isinstance(ts, (int, float))
                                and not isinstance(ts, bool)
                            ):
                                events[event[0]] = ts
                    if (
                        "execution_start" in events
                        and "execution_success" in events
                        and events["execution_success"] >= events["execution_start"]
                    ):
                        asset["execution_seconds"] = round(
                            (events["execution_success"] - events["execution_start"]) / 1000, 3
                        )
                    return asset
            raise AppError("drama_generation_held", "ComfyUI 输出节点未返回预期的媒体", 502)
        return None

    def _download_output(self, query: str, kind: str, job_id: str) -> bytes:
        try:
            return self._transfer("/view?" + query, timeout=120, limit=ASSET_LIMITS[kind])
        except AppError as exc:
            raise AppError(
                exc.code, f"ComfyUI 任务 {job_id} 下载失败：{exc.message}", exc.status
            ) from exc

    def _transfer(self, path: str, **kwargs: Any) -> bytes:
        # Only media transfers are replayable. A lost /prompt reply may already have queued work.
        for attempt in range(3):
            try:
                return self._http(path, **kwargs)
            except AppError as exc:
                if not exc.retryable or attempt == 2:
                    raise
                log.warning("Retrying ComfyUI %s transfer (%s)", path.split("?")[0], exc)
                time.sleep(self.cfg.poll_seconds)
        raise AssertionError("unreachable")

    def keyframe(
        self, shot: dict[str, Any], *, owner: str, first_frame: bytes | None = None
    ) -> dict[str, Any]:
        image = self._render(
            "i2i" if first_frame else "t2i", shot, owner, first_frame, stage="keyframe"
        )
        return self._keyframe_result(shot, image)

    def _keyframe_result(self, shot: dict[str, Any], image: dict[str, Any]) -> dict[str, Any]:
        return result(
            self.name,
            "keyframe",
            "ComfyUI 关键帧",
            {
                "shot_id": shot.get("id"),
                "seed": image["seed"],
                "prompt_id": image["prompt_id"],
                "elapsed_seconds": image.get("elapsed_seconds"),
                "execution_seconds": image.get("execution_seconds"),
                "image_url": image["url"],
                "image_urls": [image["url"]],
                "assets": [image],
                "channel": self.name,
            },
            "ComfyUI 工作流",
        )

    def asset_candidates(self, asset: dict[str, Any], *, owner: str) -> dict[str, Any]:
        image = self._render("t2i", asset, owner, None, stage="anchor")
        return self._asset_result(asset.get("id"), image)

    @property
    def asset_job_source(self) -> str:
        return hashlib.sha256(self.base_url.encode()).hexdigest()

    def submit_asset_job(
        self, asset: dict[str, Any], *, owner: str, first_frame: bytes | None = None
    ) -> dict[str, Any]:
        # Probe before POST so a known offline service can release the reservation immediately.
        try:
            self._response(self._http("/queue", timeout=5))
        except AppError as exc:
            raise AppError("asset_service_unavailable", "图片生成服务暂时连接不上", 503) from exc
        return self._render(
            "i2i" if first_frame else "t2i",
            asset,
            owner,
            first_frame,
            stage="anchor",
            submit_only=True,
        )

    def check_asset_job(self, receipt: dict[str, Any], *, owner: str) -> dict[str, Any]:
        same_endpoint = receipt["source"] == self.asset_job_source
        job = receipt["job"]

        def matches(row: Any) -> bool:
            if not (isinstance(row, list) and len(row) > 1 and row[1] == job):
                return False
            if same_endpoint:
                return True
            # A new tunnel must actually expose the original submission.
            marker = receipt.get("marker")
            return bool(
                marker
                and len(row) > 3
                and isinstance(row[3], dict)
                and row[3].get("comicdrama_attempt") == marker
            )

        history = self._response(
            self._http("/history/" + urllib.parse.quote(job, safe=""), timeout=10)
        ).get(job)
        if history and (same_endpoint or matches(history.get("prompt"))):
            image = self._job_output(history, job, receipt["node"], "image", owner)
            if image:
                return {
                    "result": self._asset_result(
                        receipt["assetId"], {**image, "seed": receipt["seed"], "prompt_id": job}
                    )
                }
        queue = self._response(self._http("/queue", timeout=5))
        for key, status in (("queue_running", "running"), ("queue_pending", "queued")):
            if any(matches(row) for row in queue.get(key, [])):
                return {"status": status}
        return {"status": "reconnecting"}

    def _asset_result(self, asset_id: str | None, image: dict[str, Any]) -> dict[str, Any]:
        return result(
            self.name,
            "asset-candidates",
            "ComfyUI 锚点图",
            {
                "asset_id": asset_id,
                "seed": image["seed"],
                "prompt_id": image["prompt_id"],
                "elapsed_seconds": image.get("elapsed_seconds"),
                "execution_seconds": image.get("execution_seconds"),
                "image_url": image["url"],
                "count": 1,
                "assets": [image],
            },
            "ComfyUI 工作流",
        )

    def image_to_video(
        self, shot: dict[str, Any], size: str, *, owner: str, first_frame: bytes | None = None
    ) -> dict[str, Any]:
        if not first_frame:
            raise AppError("missing_first_frame", "ComfyUI 图生视频需要首帧", 422)
        video = self._render("i2v", shot, owner, first_frame, stage="video")
        video["videoInput"] = {
            **shot.get("_video_input", {}),
            "effectivePrompt": self._prompt_with_settings(
                str(shot.get("prompt") or shot.get("desc") or ""),
                dict(shot.get("project_settings") or {}),
            ),
        }
        return self._video_result(video, shot, size)

    def recover_render(
        self, receipt: dict[str, Any], shot: dict[str, Any], size: str, *, owner: str
    ) -> dict[str, Any]:
        job_id = receipt.get("job")
        marker = receipt.get("marker")
        node = receipt["node"]
        mode = receipt.get("mode") or "i2v"
        kind = "video" if mode == "i2v" else "image"
        local = receipt.get("base") == self.base_url

        def matches(row: Any) -> bool:
            upstream_id = self._row_id(row)
            if not upstream_id or (job_id and upstream_id != job_id):
                return False
            if marker:
                return (
                    len(row) > 3
                    and isinstance(row[3], dict)
                    and row[3].get("comicdrama_attempt") == marker
                )
            if len(row) <= 2 or not isinstance(row[2], dict) or node not in row[2]:
                return False
            return bool(job_id) and any(
                receipt["seed"] in (entry["inputs"].get("seed"), entry["inputs"].get("noise_seed"))
                for entry in row[2].values()
                if isinstance(entry, dict) and isinstance(entry.get("inputs"), dict)
            )

        # A known UUID on its original server is enough for legacy receipts. A
        # new tunnel must expose the original submission marker or legacy graph.
        history = self._history(job_id) if job_id else None
        verified = (not marker and local) or (history and matches(history.get("prompt")))
        if job_id and history and verified:
            asset = self._job_output(history, job_id, node, kind, owner)
        else:
            status, found = self._queued_job(
                lambda row: (
                    (local and not marker and job_id and self._row_id(row) == job_id)
                    or matches(row)
                )
            )
            if not found and marker and not job_id:
                recent = self._response(self._http("/history?max_items=100", timeout=10))
                for candidate, record in recent.items():
                    if isinstance(record, dict) and matches(record.get("prompt")):
                        history, found = record, candidate
                        break
            if not found:
                raise AppError(
                    "drama_generation_held",
                    "当前 ComfyUI 的队列和历史未找到可确认的原任务，冻结积分继续保留",
                    502,
                )
            job_id = found
            shot["_comfy_checkpoint"]({**receipt, "job": job_id})
            if status:
                with progress_socket(self.base_url, marker or uuid.uuid4().hex) as socket:
                    tracker = PromptProgress(
                        socket, job_id, receipt.get("samplers", {}), shot["_comfy_progress"]
                    )
                    tracker.report(status)
                    asset = self._collect_job(job_id, node, mode, owner, tracker=tracker)
            else:
                asset = self._job_output(history, job_id, node, kind, owner)
        if not asset:
            raise AppError("drama_generation_held", "原任务没有可领取的产物", 502)
        output = {**asset, "seed": receipt["seed"], "prompt_id": job_id}
        if mode == "i2v":
            output.update(video_profile=receipt["profile"], videoInput=receipt["input"])
            return self._video_result(output, shot, size)
        return self._keyframe_result(shot, output)

    def _video_result(
        self, video: dict[str, Any], shot: dict[str, Any], size: str
    ) -> dict[str, Any]:
        return result(
            self.name,
            "image-to-video",
            "ComfyUI 图生视频",
            {
                "shot_id": shot.get("id"),
                "size": size,
                "seed": video["seed"],
                "prompt_id": video["prompt_id"],
                "elapsed_seconds": video.get("elapsed_seconds"),
                "execution_seconds": video.get("execution_seconds"),
                "video_profile": video["video_profile"],
                "video_url": video["url"],
                "videoInput": video["videoInput"],
                "duration_seconds": int(shot.get("dur") or self.cfg.shot_seconds),
                "assets": [video],
            },
            "ComfyUI 工作流",
        )
