"""删除类动作必须避开「上游可能已经在跑」的对象。

产品决定：**上游已经开始工作的镜头不允许被删除**。理由不是"怕用户后悔"，
而是删掉之后产物没有落点、钱却可能已经在上游花掉 —— 这正是
「续跑 404 → 退款 → 上游白干」那条资金错位的根因。

另一半同样重要：**排队中（queued）**的任务还没出网，删它只是把预占退回余额，
所以删项目仍然要允许；否则用户会被一个自己删不掉的项目困住，而原因并不成立。
这条边界就是本文件的主体。
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from comicdrama.errors import AppError
from comicdrama.providers.mock import MockDramaProvider
from comicdrama.service import DramaService


def make(tmp_path) -> DramaService:
    service = DramaService(
        tmp_path / "guards" / "drama.sqlite", MockDramaProvider(), autopump=False
    )
    service.store.install()
    return service


async def act(service: DramaService, name: str, *args: Any, project_id: str | None = None):
    return await service.action("local", name, list(args), project_id, None)


def _active(state: dict[str, Any]) -> dict[str, Any]:
    return next(p for p in state["projects"] if p["id"] == state["activeProjectId"])


def _put_charge(service: DramaService, *, target: str, state_name: str) -> str:
    """按 `_charged` 的口径落一条凭据：余额转冻结 + 凭据行。"""
    snapshot = service.store.state("local")
    cap = 360
    ledger = snapshot["ledger"]
    ledger["balance"] -= cap
    ledger["frozen"] += cap
    DramaService._tx(snapshot, "reserve", "测试预占", -cap, "测试用：模拟出网前的预占")
    charge = {
        "id": f"CH-guard-{state_name}-{int(time.time() * 1000)}",
        "projectId": snapshot["activeProjectId"],
        "action": "image-to-video",
        "requestId": "",
        "target": target,
        "price": 300,
        "cap": cap,
        "cost": 0,
        "state": state_name,
        "result": None,
        "note": "测试构造",
        "createdAt": time.time(),
        "day": time.strftime("%Y-%m-%d", time.localtime()),
        "sourceProvider": "mock",
        "upstreamTaskId": None,
        "upstreamPoints": None,
        "upstreamBalance": None,
    }
    snapshot.setdefault("charges", []).append(charge)
    service.store.run(lambda db: service.store.replace_in(db, "local", snapshot))
    return str(charge["id"])


def _settle_charge(service: DramaService, charge_id: str, *, cost: int = 300) -> None:
    """把一条凭据按 `_settle_pending_charge` 的口径真正结算掉。

    只改 state 字段而不同时动账本会让守恒自检 409——那正是它在起作用，
    所以这里连账本一起改（frozen 减 cap、余额退差）。
    """
    snapshot = service.store.state("local")
    charge = next(c for c in snapshot["charges"] if c["id"] == charge_id)
    cap = int(charge["cap"])
    ledger = snapshot["ledger"]
    ledger["frozen"] = max(0, int(ledger["frozen"]) - cap)
    ledger["balance"] += cap - cost
    charge["state"], charge["cost"] = "settled", cost
    DramaService._tx(snapshot, "settle", "测试结算", 0, "冻结内核销")
    service.store.run(lambda db: service.store.replace_in(db, "local", snapshot))


# ---------------------------------------------------------------- 镜头
async def test_shot_deletion_is_refused_while_its_generation_is_in_flight(tmp_path):
    service = make(tmp_path)
    try:
        state = await service.state("local")
        shot_id = _active(state)["shots"][0]["id"]
        _put_charge(service, target=f"shot:{shot_id}", state_name="in_flight")

        with pytest.raises(AppError) as caught:
            await act(service, "deleteShot", shot_id)
        assert caught.value.code == "target_busy"
        assert caught.value.status == 409
        # 镜头还在：拒绝必须是无副作用的（不能"删一半"）。
        still = _active(await service.state("local"))
        assert any(s["id"] == shot_id for s in still["shots"])
    finally:
        await service.close()


async def test_shot_deletion_is_refused_while_a_pending_review_charge_holds_it(tmp_path):
    """待复核也是"上游可能执行过"：钱还没收口，镜头不能先没。"""
    service = make(tmp_path)
    try:
        state = await service.state("local")
        shot_id = _active(state)["shots"][0]["id"]
        _put_charge(service, target=f"shot:{shot_id}", state_name="pending_review")

        with pytest.raises(AppError) as caught:
            await act(service, "deleteShot", shot_id)
        assert caught.value.code == "target_busy"
    finally:
        await service.close()


async def test_shot_deletion_works_once_the_charge_is_settled(tmp_path):
    """收口之后必须放行，否则守卫会变成"永远删不掉"。"""
    service = make(tmp_path)
    try:
        state = await service.state("local")
        shot_id = _active(state)["shots"][0]["id"]
        charge_id = _put_charge(service, target=f"shot:{shot_id}", state_name="in_flight")
        _settle_charge(service, charge_id)

        await act(service, "deleteShot", shot_id)
        assert all(s["id"] != shot_id for s in _active(await service.state("local"))["shots"])
    finally:
        await service.close()


# ---------------------------------------------------------------- 资产
async def test_asset_deletion_is_refused_while_candidates_are_in_flight(tmp_path):
    service = make(tmp_path)
    try:
        state = await service.state("local")
        asset = _active(state)["assets"]["characters"][0]
        _put_charge(service, target=f"asset:{asset['id']}", state_name="in_flight")

        with pytest.raises(AppError) as caught:
            await act(service, "deleteAsset", "characters", asset["id"])
        assert caught.value.code == "target_busy"
        kept = _active(await service.state("local"))["assets"]["characters"]
        assert any(a["id"] == asset["id"] for a in kept)
    finally:
        await service.close()


# ---------------------------------------------------------------- 分镜重拆
async def test_resplit_is_refused_while_a_draft_shot_is_in_flight(tmp_path):
    """换一版分镜会整批替换未锁定镜头，替换掉就等于钱花了、产物没了。"""
    service = make(tmp_path)
    try:
        state = await service.state("local")
        drafts = [s for s in _active(state)["shots"] if s["state"] != "locked"]
        assert drafts, "种子项目应当有未锁定镜头"
        _put_charge(service, target=f"shot:{drafts[0]['id']}", state_name="in_flight")

        with pytest.raises(AppError) as caught:
            await act(service, "resplit-shots-v2", {})
        assert caught.value.code == "target_busy"
    finally:
        await service.close()


# ---------------------------------------------------------------- 项目
async def _second_project(service: DramaService) -> str:
    """建一个新项目并把 active 让给它；返回**新项目**的 id。"""
    await act(service, "createProject", {"name": "第二个项目"})
    return (await service.state("local"))["activeProjectId"]


async def test_project_deletion_is_refused_while_a_task_is_held(tmp_path):
    """held = 上游可能已经执行：项目不能先把这条账的落点抹掉。"""
    service = make(tmp_path)
    try:
        state = await service.state("local")
        seed_project = state["activeProjectId"]
        await _second_project(service)  # 让种子项目变成"非唯一"，才可以被删

        submitted = await act(service, "submitTasks", None, project_id=seed_project)
        task = submitted["state"]["tasks"][0]
        await act(service, "injectFault", task["id"], "lost", project_id=seed_project)

        with pytest.raises(AppError) as caught:
            await act(service, "deleteProject", seed_project)
        assert caught.value.code == "project_busy"

        # 自己有出口：先释放，再删。
        await act(service, "releaseHeld", task["id"], "上游确认未执行", project_id=seed_project)
        after = await act(service, "deleteProject", seed_project)
        assert all(p["id"] != seed_project for p in after["state"]["projects"])
    finally:
        await service.close()


async def test_queued_tasks_do_not_block_project_deletion(tmp_path):
    """排队中的任务还没出网：删项目照旧自动退还预占，而不是把用户困住。"""
    service = make(tmp_path)
    try:
        seed_project = (await service.state("local"))["activeProjectId"]
        await _second_project(service)

        submitted = await act(service, "submitTasks", None, project_id=seed_project)
        assert submitted["state"]["ledger"]["frozen"] > 0
        mine = [t for t in submitted["state"]["tasks"] if t["projectId"] == seed_project]
        assert mine and all(t["state"] == "queued" for t in mine)

        after = await act(service, "deleteProject", seed_project)
        assert after["state"]["ledger"]["frozen"] == 0
        assert after["state"]["ledger"]["balance"] == 980
        assert "release" in [t["kind"] for t in after["state"]["ledger"]["tx"]]
    finally:
        await service.close()
