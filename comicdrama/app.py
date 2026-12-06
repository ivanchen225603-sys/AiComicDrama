"""应用装配：服务、账户、支付、HTTP 路由与前端静态页。"""

import asyncio
import hmac
import ipaddress
import json
import logging
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, PlainTextResponse, Response
from pydantic import ValidationError
from starlette.staticfiles import StaticFiles
from starlette.types import ASGIApp, Receive, Scope, Send

from . import obs
from .accounts import SESSION_COOKIE, AccountStore
from .accounts_http import mount_account_routes
from .body_limit import BodyLimit
from .config import Settings
from .errors import AppError
from .http import mount_drama_routes
from .models import Principal
from .payments import PaymentService
from .payments_http import mount_payment_routes
from .providers import MockDramaProvider
from .providers.comfyui import ComfyUIProvider
from .providers.hybrid import HybridDramaProvider
from .providers.remote import RemoteDramaConfig, RemoteDramaProvider
from .service import DramaService
from .store import SCHEMA_VERSION

logger = logging.getLogger("comicdrama")
WEB_ROOT = Path(__file__).parent / "web"
CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; "
    "frame-ancestors 'none'"
)


def _admins(settings: Settings) -> frozenset[str]:
    # 显式配置优先；本机演示模式默认本机账号为管理员；bearer 模式不配置就没有管理员。
    return frozenset(settings.credit_admins) or (
        frozenset({"local"}) if settings.auth_mode == "local" else frozenset()
    )


def _hostname(value: str) -> str:
    """从 `host:port` / `[::1]:port` 里取出主机名（端口不参与白名单比较）。"""
    text = str(value or "").strip()
    if not text:
        return ""
    if text.startswith("["):
        return text.split("]", 1)[0] + "]"
    return text.split(":", 1)[0]


class HostGate:
    """Host 白名单，允许列表**可热刷新**。

    为什么不用 Starlette 的 `TrustedHostMiddleware`：它只在启动时读一次列表，
    而「上游拉首帧用的对外地址」是运行期在页面上填的（隧道域名每次启动都变）。
    只读一次的话，用户填完地址仍然会从上游那边得到 400 `Invalid host header`，
    而现象只是「图片不可访问」，几乎无法排查。

    语义与 TrustedHost 保持一致：精确匹配 + 可选 `*.example.com` 通配，
    不在列表里一律 400（纯文本，和 Starlette 的响应一致）。
    """

    def __init__(self, app: ASGIApp, allowed) -> None:
        self.app = app
        self._allowed = allowed

    def _matches(self, host: str) -> bool:
        for pattern in self._allowed():
            if not pattern:
                continue
            if pattern.startswith("*."):
                # 只允许子域，`example.com` 本身不算匹配 "*.example.com"。
                if host.endswith(pattern[1:]) and host != pattern[2:]:
                    return True
            elif host == pattern:
                return True
        return False

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        host = ""
        for key, value in scope.get("headers") or []:
            if key == b"host":
                host = _hostname(value.decode("latin-1"))
                break
        if not self._matches(host):
            response = PlainTextResponse("Invalid host header", status_code=400)
            await response(scope, receive, send)
            return
        await self.app(scope, receive, send)


def _build_service(settings: Settings, admins: frozenset[str]) -> DramaService:
    drama = DramaService(
        settings.data_dir / "drama.sqlite",
        admins=admins,
        daily_cap=settings.drama_daily_cap,
        autopump=settings.drama_autopump,
        external_video_worker=settings.drama_external_video_worker,
        pump_seconds=settings.drama_pump_seconds,
        asset_wait_seconds=settings.drama_media_timeout,
        media_quota=settings.drama_media_quota_mb * 1024 * 1024,
        upload_body_cap=settings.request_bytes
        if "request_bytes" in settings.model_fields_set
        else None,
        ai_label=settings.drama_ai_label,
        ai_disclosure=settings.drama_ai_disclosure,
        ai_label_positions=settings.drama_ai_label_positions,
        audit_provider=settings.drama_audit_provider,
        audit_blocklist=settings.drama_audit_blocklist,
        audit_reject_action=settings.drama_audit_reject_action,
        retention_days=settings.drama_media_retention_days,
        # 回收阈值必须大于「最长一次出网」，否则会把正在跑的长任务误判成孤儿、
        # 转成待复核（用户的生成明明成功了，却看到 409）。真实出网的上限就是
        # 媒体超时（最长 3600s），所以取两者较大值而不是相信配置里的小数字。
        in_flight_seconds=max(
            settings.drama_in_flight_seconds,
            settings.drama_media_timeout * 2,
            settings.drama_comfyui_video_timeout * 2,
        ),
        dev_tools=settings.drama_dev_tools,
    )
    if settings.drama_acestep_backend == "comfyui" and settings.drama_comfyui_url:
        from .providers.comfy_music import ComfyMusicProvider

        drama.music.provider = ComfyMusicProvider(settings.drama_comfyui_url)
    elif settings.drama_acestep_backend == "rest" and settings.drama_acestep_base_url:
        import os

        from .providers.acestep import AceStepProvider

        drama.music.provider = AceStepProvider(
            settings.drama_acestep_base_url, os.environ.get(settings.drama_acestep_key_env, "")
        )
    if settings.drama_provider == "mock" and settings.drama_mock_fault:
        drama.set_provider(MockDramaProvider(faults=settings.drama_mock_fault))
    # 用户在页面填写自有密钥时使用的公共配置：只含部署方掌握的东西
    # （公网地址、超时、FFmpeg、标识文案、配音端点），不含任何密钥。
    drama.set_remote_template(
        RemoteDramaConfig(
            llm_base_url="",
            llm_model="",
            require_llm=False,
            llm_timeout=settings.drama_llm_timeout,
            shot_seconds=settings.drama_shot_seconds,
            tts_url=settings.drama_tts_url,
            tts_key_env=settings.drama_tts_key_env,
            tts_timeout=settings.drama_tts_timeout,
            libtv_base_url=settings.libtv_base_url,
            t2i_channel="official",
            i2v_channel="official",
            t2i_official_template_uuid=settings.drama_t2i_official_template_uuid,
            t2i_official_model=settings.drama_t2i_official_model,
            t2i_official_submit_path=settings.drama_t2i_official_submit_path,
            t2i_official_max_refs=settings.drama_t2i_official_max_refs,
            t2i_size_policy=settings.drama_t2i_size_policy,
            i2v_official_template_uuid=settings.drama_i2v_official_template_uuid,
            i2v_model=settings.drama_i2v_model,
            i2v_mode=settings.drama_i2v_mode,
            i2v_sound=settings.drama_i2v_sound,
            public_base_url=settings.drama_public_base_url,
            media_timeout=settings.drama_media_timeout,
            poll_seconds=settings.drama_poll_seconds,
            ffmpeg=settings.drama_ffmpeg,
            ai_label=settings.drama_ai_label,
            ai_disclosure=settings.drama_ai_disclosure,
        )
    )
    if settings.drama_provider == "selfhosted":
        cfg = replace(
            drama.remote_template,
            llm_base_url=settings.drama_llm_base_url,
            llm_model=settings.drama_llm_model,
            llm_key_env=settings.drama_llm_key_env,
            use_llm_auth=bool(settings.drama_llm_key_env.strip()),
            require_liblib_media=False,
        )
        remote = RemoteDramaProvider(cfg, drama.media_store)
        media = (
            ComfyUIProvider(
                cfg,
                drama.media_store,
                settings.drama_comfyui_url,
                video_timeout=settings.drama_comfyui_video_timeout,
                video_profile=settings.drama_comfyui_video_profile,
                metrics_dir=settings.data_dir / "generation",
                workflows={
                    "t2i": settings.drama_comfyui_t2i_workflow,
                    "i2i": settings.drama_comfyui_i2i_workflow,
                    "i2v": settings.drama_comfyui_i2v_workflow,
                },
            )
            if settings.drama_comfyui_url
            else drama.provider
        )
        drama.set_provider(
            HybridDramaProvider(
                media,
                drama.provider,
                text=remote if cfg.llm_model else None,
                tts=remote if cfg.tts_url else None,
            )
        )
    if settings.drama_provider == "remote":
        drama.set_provider(
            RemoteDramaProvider(
                RemoteDramaConfig(
                    llm_base_url=settings.drama_llm_base_url,
                    llm_model=settings.drama_llm_model,
                    llm_key_env=settings.drama_llm_key_env,
                    llm_timeout=settings.drama_llm_timeout,
                    shot_seconds=settings.drama_shot_seconds,
                    tts_url=settings.drama_tts_url,
                    tts_key_env=settings.drama_tts_key_env,
                    tts_timeout=settings.drama_tts_timeout,
                    libtv_base_url=settings.libtv_base_url,
                    access_key_env=settings.libtv_access_key_env,
                    secret_key_env=settings.libtv_secret_key_env,
                    t2i_template_uuid=settings.drama_t2i_template_uuid,
                    t2i_prompt_node=settings.drama_t2i_prompt_node,
                    t2i_reference_node=settings.drama_t2i_reference_node,
                    t2i_reference_field=settings.drama_t2i_reference_field,
                    t2i_extra_nodes=json.loads(settings.drama_t2i_extra_nodes),
                    t2i_channel=settings.drama_t2i_channel,
                    t2i_official_template_uuid=settings.drama_t2i_official_template_uuid,
                    t2i_official_model=settings.drama_t2i_official_model,
                    t2i_official_submit_path=settings.drama_t2i_official_submit_path,
                    t2i_official_max_refs=settings.drama_t2i_official_max_refs,
                    t2i_size_policy=settings.drama_t2i_size_policy,
                    t2i_prompt_rewrite_url=settings.drama_t2i_prompt_rewrite_url,
                    i2v_template_uuid=settings.drama_i2v_template_uuid,
                    i2v_prompt_node=settings.drama_i2v_prompt_node,
                    i2v_extra_nodes=json.loads(settings.drama_i2v_extra_nodes),
                    i2v_first_frame_node=settings.drama_i2v_first_frame_node,
                    i2v_first_frame_field=settings.drama_i2v_first_frame_field,
                    i2v_channel=settings.drama_i2v_channel,
                    i2v_official_template_uuid=settings.drama_i2v_official_template_uuid,
                    i2v_model=settings.drama_i2v_model,
                    i2v_mode=settings.drama_i2v_mode,
                    i2v_sound=settings.drama_i2v_sound,
                    public_base_url=settings.drama_public_base_url,
                    media_timeout=settings.drama_media_timeout,
                    poll_seconds=settings.drama_poll_seconds,
                    ffmpeg=settings.drama_ffmpeg,
                    ai_label=settings.drama_ai_label,
                    ai_disclosure=settings.drama_ai_disclosure,
                ),
                drama.media_store,
            )
        )
    return drama


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    # 结构化日志只装一次（重复调用无副作用）。刻意放在 create_app 而不是
    # __main__：`uvicorn app:app` 这类启动方式会绕过 __main__，而它恰恰最需要
    # 带 request_id 的日志。
    if settings.json_logs:
        obs.install()
    admins = _admins(settings)
    drama = _build_service(settings, admins)
    # 账户、会话与充值订单与项目数据共用同一个数据库。
    accounts = AccountStore(drama.store)
    payments = PaymentService(drama.store, drama)

    @asynccontextmanager
    async def lifespan(app):
        await drama.start()
        app.state.drama = drama
        try:
            yield
        finally:
            await drama.close()

    app = FastAPI(title="AI Comic Drama Studio", version="0.1.0", lifespan=lifespan)
    app.add_middleware(
        BodyLimit,
        max_bytes=settings.request_bytes,
        upload_bytes={kind: rule["max_bytes"] for kind, rule in drama.upload_limits.items()},
    )

    def allowed_hosts() -> set[str]:
        """启动时固定的本机/配置域名 + 运行期可变的对外地址域名。"""
        hosts = {settings.host, "127.0.0.1", "localhost", "[::1]", *settings.allowed_hosts}
        public = drama.effective_public_base_url()
        if public:
            # 对外地址形如 https://demo.trycloudflare.com，上游来拉图时 Host 就是它。
            hosts.add(_hostname(urlsplit(public).netloc))
        return {host for host in hosts if host}

    app.add_middleware(HostGate, allowed=allowed_hosts)
    rate: dict[str, tuple[int, float]] = {}

    async def same_origin(request: Request) -> None:
        """拒绝跨站请求，以及试图通过请求头自报身份的请求。"""
        origin = request.headers.get("origin")
        if origin and origin.rstrip("/") != str(request.base_url).rstrip("/"):
            raise AppError("origin_forbidden", "cross-origin API access denied", 403)
        if any(
            name in request.headers for name in ("x-principal", "x-owner", "x-role", "x-scopes")
        ):
            raise AppError(
                "identity_spoof", "identity headers cannot grant principal or permissions", 403
            )

    async def authenticate(request: Request) -> Principal:
        await same_origin(request)
        session_token = request.cookies.get(SESSION_COOKIE, "")
        if session_token:
            owner = await asyncio.to_thread(accounts.owner_for_session, session_token)
            if owner:
                return Principal(owner=owner)
        if settings.require_login:
            # 公网部署：没有有效会话就不能回退成本机账号。
            raise AppError("account_session_required", "请先登录", 401)
        if settings.auth_mode == "local":
            if not request.client or not ipaddress.ip_address(request.client.host).is_loopback:
                raise AppError("local_only", "local identity requires a loopback peer", 403)
            return Principal(owner="local")
        token = request.headers.get("authorization", "")
        if not token.startswith("Bearer "):
            raise AppError("unauthorized", "server-configured bearer token required", 401)
        owner = next(
            (v for k, v in settings.bearer_principals.items() if hmac.compare_digest(k, token[7:])),
            None,
        )
        if not owner:
            raise AppError("unauthorized", "invalid bearer token", 401)
        return Principal(owner=owner)

    async def require_session(request: Request) -> str:
        """账户类动作必须有有效会话，不能回退到本机账号。"""
        await same_origin(request)
        token = request.cookies.get(SESSION_COOKIE, "")
        owner = await asyncio.to_thread(accounts.owner_for_session, token) if token else None
        if not owner:
            raise AppError("account_session_required", "请先登录", 401)
        return owner

    async def principal(request: Request) -> Principal:
        identity = await authenticate(request)
        # 绑进日志上下文：此后同一请求里的每条日志都带 owner，不需要逐层传参。
        obs.bind(owner=identity.owner)
        now = time.monotonic()
        count, start = rate.get(identity.owner, (0, now))
        if now - start >= 60:
            count, start = 0, now
        if count >= settings.rate_per_minute:
            raise AppError("rate_limit", "principal rate quota exceeded", 429)
        rate[identity.owner] = count + 1, start
        request.state.principal = identity.owner
        return identity

    @app.middleware("http")
    async def correlate(request, call_next):
        request.state.request_id = uuid.uuid4().hex
        # request_id 在这里进上下文：service 里经 asyncio.to_thread 跑的动作
        # 会复制 contextvars，所以「这一条日志属于哪个请求」不用一路传参。
        token = obs.bind(
            request_id=request.state.request_id,
            method=request.method,
            path=request.url.path,
        )
        started = time.monotonic()
        status = 500
        try:
            response = await call_next(request)
            status = response.status_code
            response.headers["X-Request-ID"] = request.state.request_id
            response.headers["X-Content-Type-Options"] = "nosniff"
            response.headers["Content-Security-Policy"] = CSP
            if request.url.path in ("/", "/index.html"):
                response.headers["Cache-Control"] = "no-cache"
            return response
        finally:
            # 访问日志补上耗时：原来只有 method/status，排查「哪一步慢」时
            # 只能去猜，而本项目最慢的一步恰恰是几分钟的外部调用。
            logger.info(
                "http request",
                extra={
                    "status": status,
                    "duration_ms": round((time.monotonic() - started) * 1000, 1),
                },
            )
            obs.reset(token)

    @app.exception_handler(AppError)
    async def app_error(request, exc):
        return JSONResponse(
            {
                "error": exc.code,
                "message": exc.message,
                "retryable": exc.retryable,
                "request_id": getattr(request.state, "request_id", None),
            },
            status_code=exc.status,
            headers={"Retry-After": "1"} if exc.status in (429, 503) else None,
        )

    @app.exception_handler(RequestValidationError)
    @app.exception_handler(ValidationError)
    async def validation_error(request, exc):
        return JSONResponse(
            {
                "error": "validation_error",
                "details": [{"loc": x["loc"], "type": x["type"]} for x in exc.errors()],
            },
            status_code=422,
        )

    @app.exception_handler(TimeoutError)
    async def timeout(request, exc):
        return JSONResponse(
            {"error": "deadline_exceeded", "message": "total request deadline exceeded"},
            status_code=408,
        )

    @app.get("/health/live", include_in_schema=False)
    async def live():
        return {"live": True}

    @app.get("/health/ready", include_in_schema=False)
    async def ready():
        """就绪探针：库可读**且可写**、结构版本与程序一致。

        与 `/health/live` 的区别是它真的碰数据库：容器把只读卷挂上来、磁盘写满、
        目录权限丢了，这些情况下 liveness 一定还是 200，而 ready 会变 503。
        """
        try:
            version = await asyncio.to_thread(drama.store.probe)
        except Exception as exc:  # noqa: BLE001
            return JSONResponse(
                {"ready": False, "error": "database_unavailable", "detail": type(exc).__name__},
                status_code=503,
            )
        ok = version == SCHEMA_VERSION
        return JSONResponse(
            {
                "ready": ok,
                "schema_version": version,
                "expected_schema_version": SCHEMA_VERSION,
                # 「钱有没有悬着」的两个观察点，放在就绪页最容易被看见。
                "pending_review_reaped": drama.reaped_total,
                "pump_ticks": drama.pump_ticks,
            },
            status_code=200 if ok else 503,
        )

    @app.get("/metrics", include_in_schema=False)
    async def metrics():
        """Prometheus 文本格式。刻意不要求登录，所以只输出聚合量。

        抓取端（Prometheus / VictoriaMetrics）不会带会话 Cookie，要求鉴权等于
        让这个端点不可用；而这里没有 owner、项目名或请求体，泄露即无害。
        这个取舍写在 `obs.py` 顶部第 3 条，改的时候别只改一边。
        """
        samples = await drama.metrics_samples()
        return Response(obs.render(samples), media_type="text/plain; version=0.0.4; charset=utf-8")

    mount_drama_routes(app, lambda: drama, principal)
    mount_account_routes(app, accounts, same_origin, require_session, admins)
    mount_payment_routes(app, payments, principal)
    # 前端静态页挂在根路径，必须放在所有 API 路由之后。
    app.mount("/", StaticFiles(directory=WEB_ROOT, html=True), name="web")
    return app
