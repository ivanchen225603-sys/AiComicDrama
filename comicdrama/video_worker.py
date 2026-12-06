"""Execute opt-in ComfyUI shot video tasks using the studio's SQLite database."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import logging
import os
import uuid
from typing import Any

from .app import _admins, _build_service
from .config import Settings
from .errors import AppError
from .service import DramaService

log = logging.getLogger(__name__)


def _render(
    service: DramaService,
    key: tuple[str, str, str],
    token: str,
    resuming: bool,
) -> dict[str, Any]:
    owner, task_id, ticket = key
    state = service.store.state(owner)
    task = next(t for t in state["tasks"] if (t["id"], t["idem"]) == (task_id, ticket))
    task["_workerToken"] = token
    receipt = service.store.render_receipt(owner, task)
    if (resuming or receipt) and not ((receipt or {}).get("job") or (receipt or {}).get("marker")):
        raise AppError("drama_generation_held", "尝试可能已提交，但没有原任务凭证，需核对", 502)
    provider = service.provider_for(owner)
    if getattr(provider, "media_name", provider.name) != "comfyui":
        raise AppError("drama_generation_held", "请连接原 ComfyUI 实例", 502)
    source = task["videoInput"]
    if not receipt and source["profile"] != getattr(provider, "active_video_profile", ""):
        raise AppError("video_profile_changed", "视频工作流已变更，请发起新的生成请求", 409)
    ctx = {"owner": owner}
    req, frame, project, _ = service._keyframe_request(service, ctx, state, task)
    result = service._invoke_task(ctx, provider, task, req, frame, project)
    url = (result.get("payload") or {}).get("video_url", "")
    service._film_file_spec(owner, url)
    return result


async def _renew(
    service: DramaService,
    key: tuple[str, str, str],
    token: str,
    lease_seconds: float,
) -> None:
    while True:
        await asyncio.sleep(lease_seconds / 3)
        await asyncio.to_thread(service.store.renew_video_lease, key, token, lease_seconds)


async def run_once(service: DramaService, lease_seconds: float) -> bool:
    token = uuid.uuid4().hex
    work = await asyncio.to_thread(service.store.claim_video_work, token, lease_seconds)
    if work is None:
        return False
    key = work["owner"], work["id"], work["idem"]
    heartbeat = asyncio.create_task(_renew(service, key, token, lease_seconds))
    try:
        try:
            result = await asyncio.to_thread(
                _render, service, key, token, bool(work["prior_token"])
            )
        except AppError as exc:
            outcome = {"error": {"code": exc.code, "message": exc.message, "status": exc.status}}
        except Exception:
            log.exception("Video Worker failed processing %s", work["id"])
            outcome = {
                "error": {
                    "code": "drama_generation_held",
                    "message": "执行异常，请检查原任务结果",
                    "status": 502,
                },
            }
        else:
            outcome = {"result": result}
        await asyncio.to_thread(service.store.finish_video_work, key, token, outcome)
    except AppError as exc:
        if exc.code != "video_lease_lost":
            raise
        log.warning("Discarding expired Worker result for %s", work["id"])
    finally:
        heartbeat.cancel()
        with contextlib.suppress(asyncio.CancelledError, AppError):
            await heartbeat
    return True


async def _run(settings: Settings, lease_seconds: float) -> None:
    service = _build_service(settings, _admins(settings))
    try:
        service.store.install()
        log.info("Video Worker ready (PID %s)", os.getpid())
        while True:
            if not await run_once(service, lease_seconds):
                await asyncio.sleep(settings.drama_pump_seconds)
    finally:
        service.store.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lease-seconds", type=float, default=30)
    args = parser.parse_args()
    if not 1 <= args.lease_seconds <= 300:
        parser.error("--lease-seconds must be between 1 and 300")
    settings = Settings()
    if not settings.drama_external_video_worker:
        parser.error("Set COMIC_DRAMA_EXTERNAL_VIDEO_WORKER=true for the API and Worker")
    if settings.drama_provider != "selfhosted" or not settings.drama_comfyui_url:
        parser.error(
            "The video Worker requires COMIC_DRAMA_PROVIDER=selfhosted and COMFYUI_BASE_URL"
        )
    logging.basicConfig(level=logging.INFO)
    try:
        asyncio.run(_run(settings, args.lease_seconds))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
