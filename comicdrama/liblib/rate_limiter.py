"""上游节流：官方 /apis 页面条款为 QPS-1、并发-5。

全局令牌间隔 + 并发信号量，两个维度都按客户端整体计，而不是按单个任务。
退避 jitter 只用于 poll/fetch 的可重试读，submit 永不重试。
"""

from __future__ import annotations

import asyncio
import math
import random
import threading
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager


def bounded_backoff(attempt: int, *, base: float = 0.2, cap: float = 2.0) -> float:
    """有界指数退避 + 抖动，避免多客户端同步重试。"""
    return min(cap, base * (2**attempt)) * (0.8 + 0.4 * random.random())


class RateLimiter:
    def __init__(self, *, qps: float = 1.0, concurrency: int = 5):
        if not math.isfinite(qps) or qps <= 0 or type(concurrency) is not int or concurrency < 1:
            raise ValueError("qps must be positive and concurrency a positive integer")
        self.qps = qps
        self.concurrency = concurrency
        self._interval = 1.0 / qps
        self._gate = threading.Lock()
        self._active = 0
        self._waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = set()
        self._next_at = 0.0

    @asynccontextmanager
    async def slot(self) -> AsyncIterator[None]:
        loop = asyncio.get_running_loop()
        while True:
            with self._gate:
                if self._active < self.concurrency:
                    self._active += 1
                    break
                available = asyncio.Event()
                waiter = (loop, available)
                self._waiters.add(waiter)
            try:
                await available.wait()
            finally:
                with self._gate:
                    self._waiters.remove(waiter)
        try:
            while True:
                with self._gate:
                    now = time.monotonic()
                    delay = self._next_at - now
                    if delay <= 0:
                        self._next_at = now + self._interval
                        break
                await asyncio.sleep(delay)
            yield
        finally:
            with self._gate:
                self._active -= 1
                waiters = tuple(self._waiters)
            for waiting_loop, available in waiters:
                try:
                    waiting_loop.call_soon_threadsafe(available.set)
                except RuntimeError:
                    # 等待者可能已取消，并在释放锁后关闭了它的事件循环。
                    continue
