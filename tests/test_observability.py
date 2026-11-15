"""可观测性与资金闭环：结构化日志、/metrics、/health/ready、孤儿 in_flight 回收。

这些用例针对的是「进程活着，但一笔冻结再也不会有人收口」这一类故障。
它不是崩溃恢复：崩溃有启动扫描兜底，而这里覆盖的是**不重启**的那些出口。
"""

from __future__ import annotations

import json
import logging
import sqlite3
import time
from typing import Any

import httpx
import pytest

from comicdrama import obs
from comicdrama.app import create_app
from comicdrama.config import Settings
from comicdrama.service import DramaService
from comicdrama.store import SCHEMA_VERSION


def _charge(*, cap: int, created: float, state: str = "in_flight") -> dict[str, Any]:
    return {
        "id": f"CH-test-{state}-{int(created * 1000)}",
        "projectId": "p-demo",
        "action": "image-to-video",
        "requestId": "",
        "target": "shot:S1",
        "price": 300,
        "cap": cap,
        "cost": 0,
        "state": state,
        "result": None,
        "note": "测试构造",
        "createdAt": created,
        "day": time.strftime("%Y-%m-%d", time.localtime()),
        "sourceProvider": "mock",
        "upstreamTaskId": None,
        "upstreamPoints": None,
        "upstreamBalance": None,
    }


def _reserve(svc: DramaService, *, cap: int, created: float, owner: str = "local") -> str:
    """按 `_charged` 的口径落一条预占：余额转冻结 + 流水 + in_flight 凭据。

    刻意走 `store.replace_in`（唯一写入口）而不是直接 INSERT：
    测试若不经过业务写路径，就测不到 `replace_in` 把凭据整表重写的行为。
    """
    state = svc.store.state(owner)
    ledger = state["ledger"]
    ledger["balance"] -= cap
    ledger["frozen"] += cap
    DramaService._tx(state, "reserve", "测试预占", -cap, "测试用：模拟出网前的预占")
    charge = _charge(cap=cap, created=created)
    state.setdefault("charges", []).append(charge)
    svc.store.run(lambda db: svc.store.replace_in(db, owner, state))
    return str(charge["id"])


def _charges(svc: DramaService, owner: str = "local") -> dict[str, dict[str, Any]]:
    return {str(c["id"]): c for c in svc.store.state(owner).get("charges", [])}


@pytest.fixture
def svc(tmp_path):
    service = DramaService(
        tmp_path / "reaper" / "drama.sqlite",
        autopump=False,
        # 阈值压到 60 秒，用例才能用「1 小时前创建」造出一条孤儿。
        in_flight_seconds=60,
    )
    service.store.install()
    yield service
    service.store.close()


@pytest.fixture
async def api(tmp_path):
    settings = Settings(
        data_dir=tmp_path / "obs",
        drama_autopump=False,
        drama_daily_cap=100000,
    )
    app = create_app(settings)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1:8001",
        ) as session,
    ):
        yield session, app


# ---------------------------------------------------------------- 孤儿回收
async def test_reaper_returns_orphan_in_flight_charge_to_review(svc):
    """超龄的 in_flight 凭据必须转成 pending_review，且**钱一分不动**。"""
    charge_id = _reserve(svc, cap=360, created=time.time() - 3600)
    before = svc.store.state("local")["ledger"]

    assert await svc.reap_stale_in_flight() == 1

    after_state = svc.store.state("local")
    charge = _charges(svc)[charge_id]
    assert charge["state"] == "pending_review"
    # 待复核的 cost 恒为 0：结算与否由管理员决定，预占仍全额冻结。
    assert charge["cost"] == 0
    assert after_state["ledger"]["frozen"] == before["frozen"] == 360
    assert after_state["ledger"]["balance"] == before["balance"]
    assert svc.reaped_total == 1
    # 守恒没有被这次改库破坏：下一个动作不会被 409 拦住。
    await svc.action("local", "tick", [], None, None)


async def test_reaper_leaves_a_fresh_in_flight_charge_alone(svc):
    """刚预占的凭据是**正常**中间态，回收器绝不能碰它（否则长任务必被抓走）。"""
    charge_id = _reserve(svc, cap=360, created=time.time())

    assert await svc.reap_stale_in_flight() == 0
    assert _charges(svc)[charge_id]["state"] == "in_flight"


async def test_reaper_skips_an_owner_that_is_currently_running_an_action(svc):
    """该账号正持锁执行动作时跳过：那条凭据可能正是它要续跑的。"""
    charge_id = _reserve(svc, cap=360, created=time.time() - 3600)

    lock = await svc._lock_for("local")
    async with lock:
        assert await svc.reap_stale_in_flight() == 0
        assert _charges(svc)[charge_id]["state"] == "in_flight"

    # 锁放开后再来一轮，孤儿照常收口（说明上一轮只是「让」，不是「漏」）。
    assert await svc.reap_stale_in_flight() == 1


async def test_promote_charge_is_scoped_by_state_and_age(svc):
    """单条更新也必须带 state + 年龄条件，不能只按 id 改。"""
    fresh = _reserve(svc, cap=100, created=time.time())
    cutoff = time.time() - 60

    assert svc.store.promote_charge_for_review("local", fresh, "x", cutoff) == 0
    assert _charges(svc)[fresh]["state"] == "in_flight"


async def test_ready_probe_writes_and_reports_schema_version(tmp_path):
    """探针必须真的经过一次写事务：只读 SELECT 发现不了只读挂载。"""
    from comicdrama.store import DramaStore

    store = DramaStore(tmp_path / "probe" / "drama.sqlite")
    store.install()
    assert store.probe() == SCHEMA_VERSION
    store.close()


# ---------------------------------------------------------------- HTTP 端点
async def test_metrics_endpoint_returns_prometheus_text_without_leaking_owner(api):
    session, _ = api
    response = await session.get("/metrics")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")
    body = response.text
    assert "# TYPE drama_uptime_seconds gauge" in body
    # 固定的状态序列必须存在（值为 0 也要在），否则告警表达式没有可比对象。
    assert 'drama_charge_oldest_age_seconds{state="pending_review"} 0' in body
    assert 'drama_charges{state="settled"} 0' in body
    # 聚合量里不能出现账号标识。
    assert "local" not in body


async def test_metrics_reflects_reserved_points_held_by_state(api):
    session, app = api
    drama = app.state.drama
    _reserve(drama, cap=360, created=time.time() - 5)

    body = (await session.get("/metrics")).text
    assert 'drama_charges{state="in_flight"} 1' in body
    assert 'drama_charge_reserved_points{state="in_flight"} 360' in body
    # 最老时长 > 0：说明这条凭据确实在等，而不是被当成已完成。
    line = next(
        row
        for row in body.splitlines()
        if row.startswith('drama_charge_oldest_age_seconds{state="in_flight"}')
    )
    assert float(line.rsplit(" ", 1)[1]) > 0


async def test_health_ready_reports_schema_version(api):
    session, _ = api
    response = await session.get("/health/ready")
    assert response.status_code == 200
    payload = response.json()
    assert payload["ready"] is True
    assert payload["schema_version"] == SCHEMA_VERSION
    assert payload["expected_schema_version"] == SCHEMA_VERSION


async def test_health_ready_returns_503_when_database_cannot_be_written(api, monkeypatch):
    session, app = api

    def broken() -> int:
        raise sqlite3.OperationalError("attempt to write a readonly database")

    monkeypatch.setattr(app.state.drama.store, "probe", broken)
    response = await session.get("/health/ready")
    assert response.status_code == 503
    assert response.json() == {
        "ready": False,
        "error": "database_unavailable",
        "detail": "OperationalError",
    }


# ---------------------------------------------------------------- 日志贯穿
class _JsonCapture(logging.Handler):
    """按真实格式化器抓日志行。

    刻意不用 `caplog.records` 直接读字段：request_id / owner / action 是经
    contextvar 注入的，只在**格式化那一刻**存在（中间件退出时就 reset 了）。
    先落成 JSON 再断言，测的才是「用户真正会看到的那一行」。
    """

    def __init__(self) -> None:
        super().__init__()
        self.rows: list[dict[str, Any]] = []
        self.setFormatter(obs.JsonFormatter())

    def emit(self, record: logging.LogRecord) -> None:
        self.rows.append(json.loads(self.format(record)))


@pytest.fixture
def capture():
    handler = _JsonCapture()
    logger = logging.getLogger("comicdrama")
    logger.addHandler(handler)
    previous = logger.level
    logger.setLevel(logging.INFO)
    try:
        yield handler
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous)


def _rows(capture: _JsonCapture, message: str) -> list[dict[str, Any]]:
    return [row for row in capture.rows if row.get("message") == message]


async def test_access_log_carries_request_id_and_duration(api, capture):
    session, _ = api
    response = await session.get("/health/live")
    request_id = response.headers["X-Request-ID"]
    assert request_id

    rows = _rows(capture, "http request")
    assert rows, "访问日志没有落下来"
    row = rows[-1]
    assert row["request_id"] == request_id
    assert row["method"] == "GET"
    assert row["path"] == "/health/live"
    assert row["status"] == 200
    assert isinstance(row["duration_ms"], float)


async def test_action_log_carries_owner_action_and_outcome(api, capture):
    """一条动作日志要能独立回答「谁、做了什么、结果、多久」。"""
    session, _ = api
    response = await session.post(
        "/api/v1/drama/action", json={"type": "no-such-action", "args": []}
    )
    assert response.status_code == 404

    rows = _rows(capture, "drama action unknown_action")
    assert rows
    row = rows[-1]
    assert row["owner"] == "local"
    assert row["action"] == "no-such-action"
    assert row["outcome"] == "unknown_action"
    # request_id 由 HTTP 中间件绑定，动作日志要能顺着它落回访问日志。
    assert row["request_id"] == response.headers["X-Request-ID"]


def test_json_formatter_emits_one_line_with_context():
    """格式化器自己也要测：上下文没进去，前面那些断言就都是空的。"""
    token = obs.bind(request_id="rid-1", owner="alice")
    try:
        record = logging.LogRecord(
            "comicdrama", logging.INFO, __file__, 1, "hello %s", ("x",), None
        )
        line = obs.JsonFormatter().format(record)
    finally:
        obs.reset(token)
    assert "\n" not in line
    payload = json.loads(line)
    assert payload["message"] == "hello x"
    assert payload["request_id"] == "rid-1"
    assert payload["owner"] == "alice"
    assert payload["level"] == "INFO"
