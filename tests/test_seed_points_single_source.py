"""初始积分只有一个真源：`wallet.SEED_POINTS`。

改动前开户写死 `980`（store._seed）、守恒自检也写死 `980`
（service._assert_conservation）。两处字面量的后果不是"重复"，而是
**改一处就等于全站瘫痪**：把常量改成别的值，开户余额跟着变、断言还按 980 算，
于是任何动作的第一件事——守恒自检——直接 409，连保存剧本都做不了。

下面三条合起来锁住这件事：
1. 开户金额跟着常量走；
2. 守恒式跟着常量走（改常量后正常动作不会 409）；
3. 两处不同步时**必须**被检出（否则第 2 条只是"恰好都对"）。
"""

from __future__ import annotations

import pytest

from comicdrama import service as service_module
from comicdrama import store as store_module
from comicdrama.errors import AppError
from comicdrama.service import DramaService
from comicdrama.store import DramaStore


def test_opening_balance_follows_the_single_constant(tmp_path, monkeypatch):
    monkeypatch.setattr(store_module, "SEED_POINTS", 500)
    store = DramaStore(tmp_path / "seed" / "drama.sqlite")
    store.install()
    store.ensure_owner("local")
    try:
        assert store.state("local")["ledger"]["balance"] == 500
    finally:
        store.close()


async def test_conservation_follows_the_same_constant(tmp_path, monkeypatch):
    """改常量后，正常动作仍然能过守恒自检（两端用同一个名字）。"""
    monkeypatch.setattr(store_module, "SEED_POINTS", 500)
    monkeypatch.setattr(service_module, "SEED_POINTS", 500)
    service = DramaService(tmp_path / "seed2" / "drama.sqlite", autopump=False)
    service.store.install()
    try:
        await service.action("local", "tick", [], None, None)
        assert service.store.state("local")["ledger"]["balance"] == 500
    finally:
        service.store.close()


async def test_mismatched_seed_constants_are_rejected(tmp_path, monkeypatch):
    """唯一的反例：开户用 500、断言仍按 980 —— 必须 409，而不是默默记错账。"""
    monkeypatch.setattr(store_module, "SEED_POINTS", 500)
    service = DramaService(tmp_path / "seed3" / "drama.sqlite", autopump=False)
    service.store.install()
    try:
        with pytest.raises(AppError) as failure:
            await service.action("local", "tick", [], None, None)
        assert failure.value.code == "ledger_invariant"
    finally:
        service.store.close()
