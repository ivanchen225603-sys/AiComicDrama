"""部署级设置：对外地址（视频生成的前提）。

为什么单独一组用例：这个值同时被三处消费——Provider 拼首帧 URL、Host 白名单放行、
页面上的提示。三处不一致时的现象是「上游说图片不可访问」，从应用日志里看不出因果，
所以每一条入口都要有断言钉住。
"""

from __future__ import annotations

from pathlib import Path

import httpx
import pytest

from comicdrama.app import create_app
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.providers.mock import MockDramaProvider
from comicdrama.providers.remote import RemoteDramaConfig
from comicdrama.service import DramaService
from comicdrama.store import DramaStore

TUNNEL = "https://demo-abc123.trycloudflare.com"
AK, SK = "ak-demo-0123456789", "sk-demo-abcdefghijk"


@pytest.fixture
def service(tmp_path: Path) -> DramaService:
    svc = DramaService(tmp_path / "deploy" / "drama.sqlite", MockDramaProvider(), autopump=False)
    svc.store.install()
    return svc


# ---------------------------------------------------------------- 存取
def test_deploy_value_round_trips_and_clears(tmp_path: Path):
    path = tmp_path / "store" / "drama.sqlite"
    store = DramaStore(path)
    store.install()
    assert store.deploy_value("public_base_url") == ""
    store.set_deploy_value("public_base_url", TUNNEL)
    assert store.deploy_value("public_base_url") == TUNNEL
    store.close()

    # 重启后仍在：这是部署事实，不该随进程消失
    again = DramaStore(path)
    again.install()
    assert again.deploy_value("public_base_url") == TUNNEL
    # 空串 = 清除，不留空行（「没配过」与「配了空值」必须同义）
    again.set_deploy_value("public_base_url", "")
    assert again.deploy_value("public_base_url") == ""
    again.close()


def test_page_value_is_used_when_env_is_empty(service: DramaService):
    service.set_remote_template(RemoteDramaConfig(llm_base_url="", llm_model=""))
    assert service.public_base_url_source() == "missing"
    service.save_deploy("local", {"public_base_url": TUNNEL + "/"})
    assert service.effective_public_base_url() == TUNNEL  # 尾部斜杠被归一化
    assert service.public_base_url_source() == "saved"


def test_env_wins_over_the_page_value(service: DramaService):
    """部署方写死在环境变量里的地址，不能被管理员在页面上悄悄改掉。"""
    service.set_remote_template(
        RemoteDramaConfig(llm_base_url="", llm_model="", public_base_url="https://env.example.com")
    )
    service.save_deploy("local", {"public_base_url": TUNNEL})
    assert service.effective_public_base_url() == "https://env.example.com"
    assert service.public_base_url_source() == "env"


def test_saving_rejects_non_https_and_requires_admin(service: DramaService):
    with pytest.raises(AppError) as caught:
        service.save_deploy("local", {"public_base_url": "http://demo.example.com"})
    assert caught.value.code == "invalid_public_base_url"

    with pytest.raises(AppError) as forged:
        service.save_deploy("local", {"public_base_url": "https://"})
    assert forged.value.code == "invalid_public_base_url"

    # 非管理员既读不到也改不了
    with pytest.raises(AppError) as denied:
        service.save_deploy("mallory", {"public_base_url": TUNNEL})
    assert denied.value.code == "forbidden"


def test_provider_built_for_the_account_uses_the_saved_address(
    service: DramaService, monkeypatch: pytest.MonkeyPatch
):
    """Provider 是按账号构造的，地址必须在那时现取——隧道域名会变。"""
    service.save_deploy("local", {"public_base_url": TUNNEL})
    service.credentials.save("local", {"liblib_access_key": AK, "liblib_secret_key": SK})
    provider = service.provider_for("local")
    assert provider.media.cfg.public_base_url == TUNNEL


# ---------------------------------------------------------------- Host 白名单
async def test_public_address_host_is_allowed_without_restart(tmp_path: Path):
    """填完地址立刻生效：否则上游拿到的是 400，现象却只是「图片不可访问」。"""
    settings = Settings(data_dir=tmp_path / "api", drama_autopump=False)
    app = create_app(settings)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1:8001",
        ) as session,
    ):
        host = TUNNEL.split("://", 1)[1]
        assert (await session.get("/health/live", headers={"Host": host})).status_code == 400

        saved = await session.put("/api/v1/drama/deploy", json={"public_base_url": TUNNEL})
        assert saved.status_code == 200, saved.text
        assert saved.json()["public_base_url"] == TUNNEL
        assert saved.json()["source"] == "saved"

        # 不重启：同一个域名立刻放行
        allowed = await session.get("/health/live", headers={"Host": host})
        assert allowed.status_code == 200
        # 别的域名仍然被拒（白名单没有变宽）
        assert (
            await session.get("/health/live", headers={"Host": "evil.example.com"})
        ).status_code == 400

        # 清掉之后同一个域名重新被拒
        cleared = await session.put("/api/v1/drama/deploy", json={"public_base_url": ""})
        assert cleared.status_code == 200
        assert cleared.json()["public_base_url"] == ""
        assert (await session.get("/health/live", headers={"Host": host})).status_code == 400


async def test_config_exposes_address_and_source(tmp_path: Path):
    settings = Settings(data_dir=tmp_path / "cfg", drama_autopump=False)
    app = create_app(settings)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1:8001",
        ) as session,
    ):
        cfg = (await session.get("/api/v1/drama/config")).json()
        assert cfg["public_base_url"] == ""
        assert cfg["public_base_url_source"] == "missing"
        assert cfg["public_base_url_set"] is False

        await session.put("/api/v1/drama/deploy", json={"public_base_url": TUNNEL})
        cfg = (await session.get("/api/v1/drama/config")).json()
        assert cfg["public_base_url"] == TUNNEL
        assert cfg["public_base_url_source"] == "saved"
        assert cfg["public_base_url_set"] is True
