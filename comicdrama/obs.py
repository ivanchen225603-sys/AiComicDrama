"""可观测性：请求上下文、结构化日志、Prometheus 文本导出。

刻意**不引入** prometheus_client / structlog / opentelemetry：
多一个依赖换不来本项目真正需要的两个答案——「现在有没有钱悬着」与
「哪一步慢了」。三十行手写格式足够，而且和「零构建、零额外依赖」的
项目基调一致。

三条约束写在最前面，改这个文件时不要破坏：

1. **上下文只在边界处绑定**：HTTP 中间件绑 request_id，鉴权后绑 owner，
   `DramaService.action` 绑 action 名。业务函数不再自己拼日志前缀。
2. **`asyncio.to_thread` 会复制 contextvars**，所以 service 里那些
   `to_thread` 的同步函数也能读到当前请求上下文，不需要一路传参。
3. **/metrics 只输出聚合数字**：不带 owner、不带项目名、不带请求体。
   任何人都能抓取（Prometheus 抓取端本来就不带会话），所以这里必须是
   「即使泄露也无害」的量。
"""

from __future__ import annotations

import contextlib
import json
import logging
import time
from collections.abc import Iterator
from contextvars import ContextVar, Token
from typing import Any

_CTX: ContextVar[dict[str, Any] | None] = ContextVar("comicdrama_ctx", default=None)


def _values() -> dict[str, Any]:
    # 默认值刻意是 None 而不是 {}：可变默认值会被所有上下文共享（B039），
    # 一个请求写进去的字段会漏到另一个请求的日志里。
    return dict(_CTX.get() or {})


# 日志里由 record 自身决定的键，不能从 `extra` 里覆盖，否则 JSON 会出现
# 两个 `message` 或把 `levelname` 顶掉。
_RESERVED = frozenset(
    {
        "args",
        "asctime",
        "created",
        "exc_info",
        "exc_text",
        "filename",
        "funcName",
        "levelname",
        "levelno",
        "lineno",
        "module",
        "msecs",
        "message",
        "msg",
        "name",
        "pathname",
        "process",
        "processName",
        "relativeCreated",
        "stack_info",
        "taskName",
        "thread",
        "threadName",
    }
)


def bind(**values: Any) -> Token:
    """把若干字段并进当前上下文。返回的 token 必须交给 `reset` 还原。"""
    merged = {**_values(), **{k: v for k, v in values.items() if v is not None}}
    return _CTX.set(merged)


def reset(token: Token) -> None:
    with contextlib.suppress(ValueError):
        _CTX.reset(token)


@contextlib.contextmanager
def bound(**values: Any) -> Iterator[None]:
    """`with bound(owner=...)`：进入时绑定，退出时还原。"""
    token = bind(**values)
    try:
        yield
    finally:
        reset(token)


def current() -> dict[str, Any]:
    return _values()


class JsonFormatter(logging.Formatter):
    """一行一个 JSON 对象；上下文与 `extra=` 的字段平铺在同一层。

    刻意不用 `logging.Formatter` 的默认文本格式：文本日志里 request_id 只能
    靠字符串拼接，检索时既不能按字段过滤，也没法直接喂给日志平台。
    """

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": round(record.created, 3),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
            **_values(),
        }
        for key, value in record.__dict__.items():
            if key not in _RESERVED and key not in payload and not key.startswith("_"):
                payload[key] = value
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return json.dumps(payload, ensure_ascii=False, default=str)


def install(level: int = logging.INFO) -> None:
    """给 `comicdrama` 这个 logger 装一次性结构化输出。重复调用无副作用。

    刻意只改"comicdrama"而**不碰 root**：一是 uvicorn 自己会配 root，清掉它的
    handler 等于让访问日志消失；二是 pytest 的 caplog 挂在 root 上，清 root
    会让测试里再也看不到日志（本项目就靠它验证 request_id 有没有贯穿）。

    为什么在 `create_app` 里调而不是只在 `__main__` 里调：`uvicorn app:app`
    之类的启动方式会绕过 `__main__`，那类部署最需要结构化日志却恰好拿不到。
    """
    logger = logging.getLogger("comicdrama")
    if any(getattr(handler, "_comicdrama_json", False) for handler in logger.handlers):
        return
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    handler._comicdrama_json = True  # type: ignore[attr-defined]
    logger.addHandler(handler)
    logger.setLevel(level)


def render(samples: list[tuple[str, str, dict[str, str], float]]) -> str:
    """把 (名字, 说明, 标签, 值) 渲染成 Prometheus 文本格式。

    同名指标的 help/type 只输出一次（重复 HELP 会被抓取端判为畸形）。
    整数用整数写法：`3` 而不是 `3.0`，肉眼读起来与 Grafana 里一致。
    """
    lines: list[str] = []
    seen: set[str] = set()
    for name, help_text, labels, value in samples:
        if name not in seen:
            seen.add(name)
            lines.append(f"# HELP {name} {help_text}")
            lines.append(f"# TYPE {name} gauge")
        label_text = ""
        if labels:
            body = ",".join(f'{key}="{_escape(str(val))}"' for key, val in sorted(labels.items()))
            label_text = "{" + body + "}"
        number = int(value) if float(value).is_integer() else float(value)
        lines.append(f"{name}{label_text} {number}")
    return "\n".join(lines) + "\n"


def _escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


class Counter:
    """进程内计数器：只在内存里累加，重启归零。

    刻意不落库：这些数衡量的是「本次进程做了多少」，与业务状态机里的凭据
    不同——凭据要跨重启活着，计数器不需要。
    """

    def __init__(self) -> None:
        self._values: dict[str, int] = {}
        self._since = time.time()

    def bump(self, key: str, amount: int = 1) -> None:
        self._values[key] = self._values.get(key, 0) + amount

    def get(self, key: str) -> int:
        return self._values.get(key, 0)

    def items(self) -> list[tuple[str, int]]:
        return sorted(self._values.items())

    @property
    def started_at(self) -> float:
        return self._since
