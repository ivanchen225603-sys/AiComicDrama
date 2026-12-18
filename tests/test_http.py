"""漫剧工作台 HTTP 边界：同源静态资源、CSP、服务端动作分发、资金守恒与事实分级。

边界（务必与产品文档保持一致）：
- 全程零付费、零公网、零真实凭据；所有「生成」结果来自 comicdrama/mock_media.py
  的确定性本地规则，绝不代表上游真实漫剧模型已接通。
- 数据落在 drama.sqlite。
- 「最后一公里」= 付费开通上游真实模型、填凭据、显式切到 remote Provider，
  并按首次实测核对上游响应形状与真实计费字段（抽象层与素材转存已实现）。
"""

from __future__ import annotations

import re
import struct
from typing import Any

import httpx
import pytest

from comicdrama.app import create_app
from comicdrama.config import Settings
from comicdrama.media_store import DramaMediaStore
from comicdrama.providers.mock import MockDramaProvider
from comicdrama.sample_media import prompt_with_settings, sample_audio_bytes
from comicdrama.service import DramaService
from tests.conftest import ROOT

BASE = "/api/v1/drama"
WEB = ROOT / "comicdrama" / "web"
SERVICE = ROOT / "comicdrama" / "service.py"
CORE_JS = WEB / "js" / "core.js"


@pytest.fixture
def studio(tmp_path):
    settings = Settings(
        _env_file=None,
        drama_provider="mock",
        data_dir=tmp_path / "api",
        # 这些用例全部显式调 tick 推进状态机：关掉自走才能断言中间态，
        # 否则后台 pump 会在断言与断言之间把任务推过去（自走能力单独有专门用例）。
        drama_autopump=False,
        # 流水线用例要逐镜图生视频（300 积分/镜、预占 360），默认单日上限 500 下
        # 第 2 个镜头就 409。日上限本身另有专门用例（test_residuals.py），
        # 这里放开是为了让「全部动作可达」这条端到端断言能跑完。
        drama_daily_cap=100000,
    )
    return create_app(settings)


@pytest.fixture
async def client(tmp_path, studio):
    async with (
        studio.router.lifespan_context(studio),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=studio, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1:8001",
        ) as session,
    ):
        yield session, tmp_path


def project(state: dict[str, Any]) -> dict[str, Any]:
    return next(p for p in state["projects"] if p["id"] == state["activeProjectId"])


async def act(
    session: httpx.AsyncClient,
    name: str,
    *args: Any,
    project_id: str | None = None,
    expected: int = 200,
) -> dict[str, Any]:
    response = await session.post(
        f"{BASE}/action",
        json={"type": name, "args": list(args), "project_id": project_id},
    )
    assert response.status_code == expected, f"{name}: {response.status_code} {response.text[:300]}"
    return response.json()


# ---------------------------------------------------------------- 静态与配置
async def test_drama_asset_route_serves_only_locally_stored_media(client):
    """真实 Provider 转存的素材必须能被同源取回，且不采信外来/伪造的路径。"""
    session, tmp_path = client
    # 与 create_app 用的是同一个目录；不碰 httpx 的私有 transport 属性。
    store = DramaMediaStore(tmp_path / "api" / "drama_media")
    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
    saved = store.store("local", "image", png)
    response = await session.get(saved["url"])
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("image/png")
    assert response.content == png
    assert (await session.get(f"{BASE}/assets/../../secret")).status_code in (400, 404)
    assert (await session.get(f"{BASE}/assets/0000000000000000")).status_code == 404


async def test_drama_static_pages_and_csp(client):
    session, _ = client
    for path in (
        "/",
        "/index.html",
        "/assets/styles.css",
        "/assets/workspace.css",
        "/assets/production.css",
        "/assets/operations.css",
        "/js/core.js",
        "/js/store.js",
        "/js/datasource.js",
        "/js/ui.js",
        "/js/character_prompts.js",
        "/js/asset_prompts.js",
        "/js/pages.js",
        "/js/app.js",
    ):
        response = await session.get(path)
        assert response.status_code == 200, path
    page = (await session.get("/")).text
    assert (await session.get("/index.html")).headers["cache-control"] == "no-cache"
    csp = (await session.get("/")).headers["content-security-policy"]
    assert "script-src 'self'" in csp
    assert "connect-src 'self'" in csp
    assert not re.search(r"<script[^>]*>[^<]+</script>", page), "不能有内联脚本"
    assert not re.search(r"\son[a-z]+\s*=", page), "不能有内联事件处理器"
    assert not re.search(r"https?://(?!127\.0\.0\.1)", page), "不能有外链资源"


async def test_mock_creative_start_preserves_wedding_source_and_silent_track(client):
    session, _ = client
    await act(session, "saveSettings", {"genre": "当代婚礼", "duration": 30})
    idea = "男生在大学礼堂重逢新娘。全片无对白。"
    started = await act(session, "creative-start", "idea", idea)
    layers = started["result"]["payload"]["layers"]
    assert layers["logline"] == "男生在大学礼堂重逢新娘。"
    assert "30 秒" in layers["outline"] and idea in layers["body"]
    assert layers["body"].startswith("【场景 1 · 大学礼堂】")
    assert "甲：" not in layers["body"] and "收到信" not in layers["body"]
    raw = "场景：大学礼堂\n男生翻过嘉宾卡。\n声音：远处的蝉鸣。\n字幕：毕业四年。\n（全片无对白）"
    imported = await act(session, "creative-start", "script", raw)
    assert imported["result"]["payload"]["layers"]["body"] == raw.replace(
        "场景：大学礼堂", "【场景 1 · 大学礼堂】"
    )
    report = (await act(session, "script-doctor"))["result"]["payload"]
    assert len(report["scenes"]) == 1 and report["dialogue_count"] == 0
    assert all("对白少于" not in finding for finding in report["findings"])
    novel = "他打开礼堂的大门。\n" + "男生在过道停步。" * 30 + "新娘收好花束。"
    adapted = await act(session, "creative-start", "novel", novel)
    assert novel in adapted["result"]["payload"]["layers"]["body"]


async def test_character_prompt_preview_uses_project_style_without_spending(client):
    session, _ = client
    await act(session, "saveSettings", {"style": "3D 国漫"})
    before = (await session.get(f"{BASE}/state")).json()
    pid = before["activeProjectId"]
    prompt = (
        "【风格】\n仿真人写实\n自然肤色。\n\n【人物】\n穿深灰衬衫的男生，正面半身。"
        "\n\n【构图】\n正面全身照。\n\n【技术】\n左前方柔光。\n\n【保证】\n同一发型。"
    )
    response = await session.post(
        f"{BASE}/character-prompt-preview", json={"project_id": pid, "prompt": prompt}
    )
    assert response.status_code == 200
    effective = response.json()["prompt"]
    assert effective.startswith("【风格】\n画风：3D 国漫")
    assert effective.count("【风格】") == 1 and "仿真人写实" not in effective
    assert "穿深灰衬衫的男生" in effective and "左前方柔光" in effective
    assert "正面全身照" in effective and "正面半身" not in effective
    after = (await session.get(f"{BASE}/state")).json()
    assert after["ledger"] == before["ledger"]
    assert after["charges"] == before["charges"]


@pytest.mark.parametrize(
    ("character_prompt", "lighting"),
    [
        ("黑色短发，眼下有轻微阴影。浅暖灰纯色背景，左前方柔和自然光。", "左前方柔和自然光"),
        (
            "【人物】\n黑色短发，眼下有轻微阴影。\n\n【构图】\n全身照，浅暖灰纯色背景。"
            "\n\n【技术】\n右前方柔和主光。\n\n【保证】\n保持内双。",
            "右前方柔和主光",
        ),
        ("黑色短发，眼下有轻微阴影。浅暖灰纯色背景。", "50mm 标准镜头感"),
    ],
)
async def test_portrait_reference_preview_separates_five_sections(
    client, character_prompt, lighting
):
    session, _ = client
    before = (await session.get(f"{BASE}/state")).json()
    pid = before["activeProjectId"]
    upload = await session.post(
        f"{BASE}/uploads",
        params={
            "kind": "reference",
            "name": "男生.png",
            "asset_type": "characters",
            "project_id": pid,
        },
        content=b"\x89PNG\r\n\x1a\n" + b"\x00" * 24,
    )
    assert upload.status_code == 200
    uploaded = upload.json()["uploaded"]
    await act(
        session,
        "updateAsset",
        "characters",
        uploaded["assetId"],
        {"prompt": character_prompt},
        project_id=pid,
    )
    preview = await session.post(
        f"{BASE}/asset-prompt-preview",
        json={
            "project_id": pid,
            "asset_type": "characters",
            "asset_id": uploaded["assetId"],
            "options": {"template": "portrait", "source": uploaded["url"]},
        },
    )
    assert preview.status_code == 200
    body = re.split(r"(?m)^【([^】]+)】\n", preview.json()["prompt"])
    assert body[1::2] == ["风格", "人物", "构图", "技术", "保证"]
    assert "画风：精致国漫" in body[2]
    assert "眼下有轻微阴影" in body[4] and "背景" not in body[4] and lighting not in body[4]
    assert "浅暖灰纯色背景" in body[6] and "取景到腰部" in body[6] and "全身照" not in body[6]
    assert "画幅：" in body[6] and preview.json()["prompt"].count("画幅：") == 1
    assert lighting in body[8] and "背景" not in body[8]
    assert "参考图用于保持同一人物" in body[10]
    if "保持内双" in character_prompt:
        assert "保持内双" in body[10]
    after = (await session.get(f"{BASE}/state")).json()
    assert after["charges"] == before["charges"]


@pytest.mark.parametrize(
    ("typ", "template", "change"),
    [
        ("characters", "portrait", ""),
        ("characters", "view", ""),
        ("scenes", "lighting", "切换到夜晚"),
        ("props", "state", "封口打开"),
    ],
)
async def test_uploaded_reference_template_preview_and_queue(client, typ, template, change):
    session, _ = client
    initial = (await session.get(f"{BASE}/state")).json()
    pid = initial["activeProjectId"]
    upload = await session.post(
        f"{BASE}/uploads",
        params={"kind": "reference", "name": "qa.png", "asset_type": typ, "project_id": pid},
        content=b"\x89PNG\r\n\x1a\n" + b"\x00" * 24,
    )
    assert upload.status_code == 200
    uploaded = upload.json()["uploaded"]
    assert uploaded["assetType"] == typ and uploaded["assetId"]
    assert upload.json()["ledger"] == initial["ledger"]
    options = {"template": template, "source": uploaded["url"], "change": change, "view": "背面"}
    body = {
        "project_id": pid,
        "asset_type": typ,
        "asset_id": uploaded["assetId"],
        "options": options,
    }
    preview = await session.post(f"{BASE}/asset-prompt-preview", json=body)
    assert preview.status_code == 200
    packet = preview.json()
    assert "画风：精致国漫" in packet["prompt"]
    if change:
        assert change in packet["prompt"]
    if typ != "characters":
        parts = re.split(r"(?m)^【([^】]+)】\n", packet["prompt"])
        sections = dict(zip(parts[1::2], parts[2::2], strict=True))
        assert ("动画场景美术" if typ == "scenes" else "动画道具设计") in sections["风格"]
        assert "画幅：9:16" in sections["构图"] and packet["prompt"].count("画幅：") == 1
        assert "参考图用于保持" in sections["保证"] and "画幅" not in sections["保证"]
    fields = {**options, "purpose": "template", "previewKey": packet["previewKey"]}
    await act(session, "saveSettings", {"style": "仿真人写实"}, project_id=pid)
    rejected = await act(
        session,
        "queueAssetGeneration",
        typ,
        uploaded["assetId"],
        fields,
        project_id=pid,
        expected=409,
    )
    assert rejected["error"] == "stale_preview"
    refreshed = await session.post(f"{BASE}/asset-prompt-preview", json=body)
    assert "画风：仿真人写实" in refreshed.json()["prompt"]
    fields["previewKey"] = refreshed.json()["previewKey"]
    queued = await act(
        session, "queueAssetGeneration", typ, uploaded["assetId"], fields, project_id=pid
    )
    charge = next(c for c in queued["state"]["charges"] if c["id"] == queued["result"]["id"])
    job = charge["result"]["assetGeneration"]
    assert job["status"] == "waiting" and job["assetType"] == typ
    assert job["input"]["first_frame_url"] == uploaded["url"]


@pytest.mark.parametrize(
    ("kind", "name", "template", "detail", "change"),
    [
        ("characters", "林峥", "portrait", "深灰衬衫", ""),
        ("scenes", "西楼礼堂", "lighting", "百扇高窗", "黄昏"),
        ("props", "怀表", "state", "黄铜", "表盖打开"),
    ],
)
async def test_name_only_asset_inherits_script_and_project_before_queue(
    client, kind, name, template, detail, change
):
    session, _ = client
    pid = (await session.get(f"{BASE}/state")).json()["activeProjectId"]
    await act(session, "saveSettings", {"style": "仿真人写实"}, project_id=pid)
    await act(session, "addAsset", "characters", {"name": "何川"}, project_id=pid)
    script = "【场景 1 · 西楼礼堂 · 内】\n两侧有百扇高窗。林峥看着何川穿上黑西装。林峥穿深灰衬衫。台上搁着一只黄铜怀表。"
    await act(session, "saveScript", {"body": script}, project_id=pid)
    added = await act(session, "addAsset", kind, {"name": name}, project_id=pid)
    aid = added["result"]["id"]
    options = {"template": template, "basis": "description", "change": change}
    body = {"project_id": pid, "asset_type": kind, "asset_id": aid, "options": options}
    packet = (await session.post(f"{BASE}/asset-prompt-preview", json=body)).json()
    assert packet["subjectSource"] == "script"
    assert packet["prompt"].startswith("【风格】\n画风：仿真人写实")
    assert detail in packet["prompt"] and "黑西装" not in packet["prompt"]
    assert "参考图" not in packet["prompt"]
    if kind == "characters":
        editor = await session.post(
            f"{BASE}/character-prompt-preview",
            json={"project_id": pid, "asset_name": name, "prompt": "", "purpose": "brief"},
        )
        assert editor.json()["prompt"] == packet["prompt"]
        no_view = await session.post(
            f"{BASE}/asset-prompt-preview",
            json={**body, "options": {**options, "template": "view"}},
        )
        assert no_view.status_code == 400
    else:
        required = await session.post(
            f"{BASE}/asset-prompt-preview", json={**body, "options": {**options, "change": ""}}
        )
        assert required.status_code == 400
        assert change in packet["prompt"]
    current = (await session.get(f"{BASE}/state")).json()
    assert current["charges"] == added["state"]["charges"]
    assert current["ledger"] == added["state"]["ledger"]
    req = {**options, "purpose": "template", "previewKey": packet["previewKey"]}
    queued = await act(session, "queueAssetGeneration", kind, aid, req, project_id=pid)
    charge = next(c for c in queued["state"]["charges"] if c["id"] == queued["result"]["id"])
    job = charge["result"]["assetGeneration"]
    assert job["status"] == "waiting"
    assert job["input"]["first_frame_url"] == ""
    assert (
        prompt_with_settings(job["input"]["prompt"], job["input"]["project_settings"])
        == packet["prompt"]
    )


@pytest.mark.parametrize(
    ("style", "scene_medium", "prop_medium"),
    [
        ("仿真人写实", "实景电影摄影", "实物电影摄影"),
        ("精致国漫", "中国动画场景美术", "中国动画道具设计"),
        ("3D 国漫", "中国三维动画布景", "中国三维动画道具造型"),
        ("2D 日式动漫", "二维动画背景", "赛璐璐动画道具"),
        ("复古武侠", "武侠电影布景", "武侠电影道具"),
    ],
)
def test_scene_and_prop_styles_replace_legacy_formatting(style, scene_medium, prop_medium):
    for heading, medium in (("场景", scene_medium), ("道具", prop_medium)):
        old = (
            f"【风格】\n水墨。\n\n【{heading}】\n嘉宾席\n\n【构图】\n正面居中。\n"
            "画幅：9:16 竖屏\n\n【技术】\n清楚对焦。\n\n【保证】\n保持比例一致。；画幅：9:16 竖屏"
        )
        settings = {"style": style, "ratio": "16:9 横屏"}
        effective = prompt_with_settings(old, settings)
        parts = re.split(r"(?m)^【([^】]+)】\n", effective)
        sections = dict(zip(parts[1::2], parts[2::2], strict=True))
        assert sections.keys() == {"风格", heading, "构图", "技术", "保证"}
        assert style in sections["风格"] and medium in sections["风格"]
        assert sections["构图"].strip() == "正面居中。\n画幅：16:9 横屏"
        assert sections["保证"].strip() == "保持比例一致。"
        assert effective.count("画幅：") == 1
        assert "水墨" not in effective and "9:16" not in effective
        assert prompt_with_settings(effective, settings) == effective


async def test_character_sheet_from_name_and_change_without_retyping_card(client):
    session, _ = client
    pid = (await session.get(f"{BASE}/state")).json()["activeProjectId"]
    added = await act(session, "addAsset", "characters", {"name": "阿晴"}, project_id=pid)
    aid = added["result"]["id"]
    opts = {"template": "sheet", "basis": "description", "change": "袖口扣好"}
    body = {"project_id": pid, "asset_type": "characters", "asset_id": aid, "options": opts}
    first = (await session.post(f"{BASE}/asset-prompt-preview", json=body)).json()
    assert first["subjectSource"] == "name"
    assert all(term in first["prompt"] for term in ("阿晴", "袖口扣好", "16:9", "正背面"))
    await act(session, "updateAsset", "characters", aid, {"prompt": "低马尾"}, project_id=pid)
    stale = await act(
        session,
        "queueAssetGeneration",
        "characters",
        aid,
        {**opts, "purpose": "template", "previewKey": first["previewKey"]},
        project_id=pid,
        expected=409,
    )
    assert stale["error"] == "stale_preview"
    second = (await session.post(f"{BASE}/asset-prompt-preview", json=body)).json()
    assert second["subjectSource"] == "card"
    assert "低马尾" in second["prompt"] and "阿晴" in second["prompt"]


async def test_reference_upload_requires_confirmation_of_current_base_image(client):
    session, _ = client
    before = (await session.get(f"{BASE}/state")).json()
    params = {
        "kind": "reference",
        "name": "portrait.png",
        "asset_name": "替换测试",
        "asset_type": "characters",
        "project_id": before["activeProjectId"],
    }
    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
    first = await session.post(f"{BASE}/uploads", params=params, content=png)
    assert first.status_code == 200
    uploaded = first.json()["uploaded"]
    for expected in ("", "/api/v1/drama/assets/0123456789abcdef"):
        refused = await session.post(
            f"{BASE}/uploads", params={**params, "expected_image_url": expected}, content=png
        )
        assert refused.status_code == 409 and refused.json()["error"] == "asset_changed"
    unchanged = (await session.get(f"{BASE}/state")).json()
    assert unchanged["uploads"] == first.json()["uploads"]
    replacement = await session.post(
        f"{BASE}/uploads",
        params={**params, "expected_image_url": uploaded["url"]},
        content=png + b"new",
    )
    assert replacement.status_code == 200
    updated = replacement.json()["uploaded"]
    assert updated["assetId"] == uploaded["assetId"] and updated["url"] != uploaded["url"]
    assert replacement.json()["charges"] == before["charges"]


async def test_config_declares_mock_and_last_mile(client):
    session, _ = client
    config = (await session.get(f"{BASE}/config")).json()
    assert config["provider"] == "mock"
    assert config["offline"] is True
    assert config["owner"] == "local"
    # 含 BGM / 参考图上传与删除两个端点（raw body，不依赖 python-multipart）。
    assert len(config["endpoints"]) == 10
    assert any("drama/assets/{asset_id}" in e for e in config["endpoints"])
    assert any("POST /api/v1/drama/uploads" in e for e in config["endpoints"])
    assert any("DELETE /api/v1/drama/uploads/{upload_id}" in e for e in config["endpoints"])
    # 离线示例标识与上传限制由 config 下发，前端角标 / 页面文案与服务端同源。
    assert config["sample_label"] == "示例，非模型生成"
    assert config["offline_demo"] is True
    assert config["upload_limits"]["bgm"]["max_bytes"] == 20 * 1024 * 1024
    assert config["upload_limits"]["reference"]["max_count"] == 24
    assert len(config["capabilities"]) == 10
    assert len(config["last_mile"]) == 7
    joined = " ".join(config["last_mile"])
    for word in ("模型设置", "模拟服务", "JSON 输出", "公网", "7 天", "画面审核"):
        assert word in joined, word
    # config 不得泄露任何真实凭据或暗示模型已接通
    assert not any(k in config for k in ("access_key", "secret_key", "api_key", "token"))
    assert "drama.sqlite" in config["storage"]


def test_remote_actions_match_server_branches():
    """前端声明的在线动作名必须全部有服务端分支，防止后续改动漂移。"""
    core = CORE_JS.read_text(encoding="utf-8")
    block = core.split("App.REMOTE_ACTS", 1)[1].split("];", 1)[0]
    remote = set(re.findall(r'"([^"]+)"', block))
    service = SERVICE.read_text(encoding="utf-8")
    branches: set[str] = set(re.findall(r'name\s*==\s*"([^"]+)"', service))
    for group in re.findall(r"name\s+in\s+\(([^)]*)\)", service):
        branches.update(re.findall(r'"([^"]+)"', group))
    assert len(remote) == 69
    assert remote <= branches, f"服务端缺分支：{sorted(remote - branches)}"


# ---------------------------------------------------------------- 完整业务链路
@pytest.mark.needs_ffmpeg
async def test_all_actions_reachable_in_one_pipeline(client, studio):
    """按真实用户顺序验证在线动作在满足前置条件时返回 200。

    例外：`resolveCharge` 需要一条「上游结果未知」的待复核凭据，mock Provider 造不出来，
    由 test_residuals.py 用会超时的桩 Provider 单独覆盖（见该文件）。
    """
    session, _ = client
    state = (await session.get(f"{BASE}/state")).json()
    pid = state["activeProjectId"]
    called: list[str] = []

    async def do(name: str, *args: Any) -> dict[str, Any]:
        nonlocal state, pid
        body = await act(session, name, *args, project_id=pid)
        called.append(name)
        state = body["state"]
        pid = state["activeProjectId"]
        # 服务端每个动作后都做资金守恒断言；这里再独立算一遍。
        # 成本有两个来源，漏一个就会算成「凭空少钱」：
        #   1) 已结算的关键帧任务（drama_tasks）；
        #   2) 直接结算的生成动作（drama_charge）+ 随项目删除而退役的成本。
        cost = sum(t["cost"] for t in state["tasks"] if t["settled"])
        cost += sum(c["cost"] for c in state.get("charges", []) if c["state"] == "settled")
        cost += state["ledger"].get("retiredCost", 0)
        credits = sum(
            x["amount"] for x in state["ledger"]["tx"] if x["kind"] == "credit" and not x["seed"]
        )
        assert 980 + credits - cost == state["ledger"]["balance"] + state["ledger"]["frozen"], name
        return body

    def new_id(before: set[str], items: list[dict[str, Any]]) -> str:
        return next(x["id"] for x in items if x["id"] not in before)

    # --- 项目与设定 ---
    await do("createProject", {"name": "联调项目", "genre": "古风"})
    await do(
        "saveSettings",
        {
            "genre": "古风",
            "style": "精致国漫",
            "ratio": "9:16 竖屏",
            "eps": 8,
            "duration": 90,
            "budget": 2000,
        },
    )
    await do("restoreDefaults")
    # 新价下这条流水线要逐镜图生视频（300 积分/镜、单镜预占 360）：种子 980 和
    # 默认预算 3000 都撑不住 8 个镜头。这里先补足余额与预算——日上限/预算闸门
    # 本身另有专门用例，本用例只证明「每个动作都能通过 HTTP 走通」。
    await do("adminCredit", 20000, "流水线夹具", "req-pipeline-seed")
    await do("saveSettings", {"budget": 100000})
    await do(
        "saveScript",
        {
            "logline": "一封迟到的信在雨夜被重新送回",
            "outline": "开场：线索出现；推进：人物回到旧地；收束：留一盏灯",
            "body": "【场景 1 · 旧地 · 夜】\n甲：你还是来了。\n【场景 2 · 门廊 · 夜】\n乙：我收到信了。",
        },
    )
    version = (await do("newScriptVersion"))["result"]
    await do("freezeScript", None)
    await do("rollbackScript", version["id"])
    # 版本对比：纯读动作，不写库、不动冻结状态，所以放在回滚之后也安全。
    # 这里比的是「刚回滚的那一版 vs 当前草稿」——刚刚才把这一版盖回来，
    # 两者内容必然一致，所以 changed 必须是 False（这条同时证明确实读到了版本）。
    diff = (await do("diffScriptVersions", version["id"], ""))["result"]
    assert diff["summary"]["changed"] is False
    assert [f["field"] for f in diff["fields"]] == ["logline", "outline", "body"]
    await do("markDirtyByScript")
    await do("resplitShots")
    await do("script-doctor")
    await do("creative-start", "idea", "一封迟到的信")
    await do("extract-assets")
    await do("resplit-shots-v2")
    assert project(state)["shots"], "按场景拆分后应有分镜草稿"

    # --- 资产 ---
    before = {a["id"] for a in project(state)["assets"]["characters"]}
    await do("addAsset", "characters", {"name": "联调角色", "sub": "测试", "prompt": "冷调"})
    asset_id = new_id(before, project(state)["assets"]["characters"])
    await do("updateAsset", "characters", asset_id, {"name": "改名角色", "prompt": "暖调"})
    await do("toggleAssetLock", "characters", asset_id)
    await do("generateAssetCandidates", "characters", asset_id)
    previous = next(
        a["imageUrl"] for a in project(state)["assets"]["characters"] if a["id"] == asset_id
    )
    role_job = (await do("queueAssetGeneration", "characters", asset_id))["result"]["id"]
    await do("stopAssetGeneration", role_job)
    role_job = (await do("queueAssetGeneration", "characters", asset_id))["result"]["id"]
    service = studio.state.drama
    [(job_id, job)] = service._plan_asset_steps("local")
    assert job_id == role_job
    await service._run_asset_step("local", job_id, job)
    await do("decideAssetGeneration", role_job, "adopt", previous)
    await do("deleteAsset", "characters", asset_id)

    # --- 分镜 ---
    before = {s["id"] for s in project(state)["shots"]}
    await do("addShot", {"dur": 3, "size": "中景", "desc": "联调镜头", "prompt": "冷调"})
    shot_id = new_id(before, project(state)["shots"])
    await do("insertShotBefore", shot_id)
    inserted = new_id(before | {shot_id}, project(state)["shots"])
    await do("deleteShot", inserted)
    await do("updateShot", shot_id, {"desc": "改过的镜头"})
    await do("moveShot", shot_id, 1)
    await do("toggleShotLock", shot_id)

    # --- 配音 / 字幕 ---
    await do(
        "addVoice", {"character": "联调角色", "voice": "声线 A", "lines": 2, "duration": "00:06"}
    )
    voice_id = project(state)["audio"]["voices"][-1]["id"]
    await do("tts-preview", voice_id)
    await do("change-voice", voice_id)
    await do("addSubtitle", {"in": "00:00", "out": "00:03", "text": "联调字幕"})
    subtitle_id = project(state)["audio"]["subtitles"][-1]["id"]
    await do("updateSubtitle", subtitle_id, {"in": "00:01", "out": "00:04", "text": "改过的字幕"})
    await do("toggleSubtitle", subtitle_id)
    await do("deleteSubtitle", subtitle_id)
    await do("syncSubtitlesFromShots")
    await do("saveBgm", {"name": "雨声", "voiceLevel": 100, "bgmLevel": 25, "ambient": "雨"})
    await do("mark-audio-done")
    await do("deleteVoice", voice_id)

    # --- 时间线 / 质检 / 导出 / 视频占位 ---
    await do("addNote", "联调批注")
    await do("moveClip", shot_id, 1)
    await do("preview-film")
    await do("image-to-video", shot_id)
    # 每个镜头都要有视频轨：缺镜头的成片不完整，导出会被拒（film_incomplete）。
    for other in [x["id"] for x in project(state)["shots"] if not x.get("videoUrl")]:
        await do("image-to-video", other)
    # 批量生成视频：此时每个镜头都有视频轨，所以会真的排任务（不是全跳过）。
    # 只点一个镜头，避免把整批 360 × N 的预占塞进这条用例。
    batch = (await do("submitVideoTasks", [shot_id]))["result"]
    assert batch["queued"] == 1 and batch["reserve"] > 0
    assert batch["skipped"] == []
    # 必须当场推进到结算：`submitTasks` 判断「镜头是否已有在途任务」时**不区分 kind**，
    # 留着一条 queued 的视频任务会让后面的关键帧提交被判成 no_pending。
    for _ in range(3):
        await do("tick")
    video_task = next(t for t in state["tasks"] if t["kind"] == "video")
    assert video_task["state"] == "succeeded" and video_task["settled"] is True
    # 产物回退：视频结算后镜头必然留有产物历史，用最新一条恢复一次。
    # 这是「历史可回退」的端到端证据——以前视频产物只有原地覆盖，没有历史。
    history = next(s for s in project(state)["shots"] if s["id"] == shot_id)["mediaHistory"]
    previous_video = next(h["url"] for h in history if h["kind"] == "video")
    active = next(s for s in project(state)["shots"] if s["id"] == shot_id)
    candidate = next(t for t in active["videoTakes"] if t["url"] != active["videoUrl"])
    await do(
        "decideVideoTake",
        shot_id,
        {
            "action": "adopt",
            "url": candidate["url"],
            "current": active["videoUrl"],
            "reason": "剪接更自然",
        },
    )
    await do("restoreShotMedia", shot_id, previous_video)
    # 导出记录现在必须指向真实文件：先逐镜产出视频轨，再走一次本机 FFmpeg 合成。
    # 第一次 preview-film 发生在视频轨之前，只会返回「尚无可合成的视频轨」提示。
    await do("preview-film")
    for i in range(4):
        await do("toggleQA", i)
    await do("exportFilm")
    await do("returnForReshoot", shot_id, "联调退回原因")

    # --- 素材清理（管理员动作，默认只预览，不删文件） ---
    purge = (await do("purgeMedia", 7, True))["result"]
    assert purge["dry_run"] is True
    assert purge["files"] >= 0 and "storage" in purge

    # --- 账本与任务状态机 ---
    await do("adminCredit", 100, "联调充值", "req-1")
    await do("saveCreditLimits", {"single": "", "total": ""})
    await do("savePricing", {"t2i": 10, "cap": 12, "qps": 1, "concurrency": 5})
    # 用户主动取消：提交后立刻取消，预占必须全额回到可用余额
    await do("submitTasks", [shot_id])
    cancel_id = state["tasks"][-1]["id"]
    reserve = state["tasks"][-1]["reserve"]
    frozen_before = state["ledger"]["frozen"]
    await do("cancelTask", cancel_id, "联调取消")
    cancelled = next(t for t in state["tasks"] if t["id"] == cancel_id)
    assert cancelled["state"] == "cancelled" and cancelled["settled"] is False
    assert state["ledger"]["frozen"] == frozen_before - reserve
    # 取消过的镜头可以重新提交（不能被当成「仍有在途任务」而卡住）
    await do("submitTasks", [shot_id])
    task_id = state["tasks"][-1]["id"]
    assert task_id != cancel_id
    for _ in range(6):
        await do("tick")
    settled = next(t for t in state["tasks"] if t["id"] == task_id)
    assert settled["state"] == "succeeded" and settled["settled"] is True
    # 关键帧不再写死 4 张模拟帧：frames 里是 Provider 真正产出的关键帧图片地址。
    assert len(settled["frames"]) == 1
    assert settled["frames"][0].startswith("/api/v1/drama/assets/")
    await do("pickFrame", task_id, 0)
    await do("renderMotionClip", shot_id)
    frame = next(s["imageUrl"] for s in project(state)["shots"] if s["id"] == shot_id)
    await do("reviewShotTake", shot_id, {"kind": "image", "version": frame, "decision": "通过"})
    await do("rerollTask", task_id)
    reroll_id = state["tasks"][-1]["id"]
    assert reroll_id != task_id
    # 明确拒绝 -> failed + 自动退还；重试 -> 重新预占；响应丢失 -> held；带原因释放
    await do("injectFault", reroll_id, "reject")
    assert next(t for t in state["tasks"] if t["id"] == reroll_id)["state"] == "failed"
    await do("retryTask", reroll_id)
    await do("injectFault", reroll_id, "lost")
    await do("releaseHeld", reroll_id, "管理员确认上游未执行")
    assert next(t for t in state["tasks"] if t["id"] == reroll_id)["state"] == "released"

    # --- 项目复制 / 归档 / 恢复 / 删除 ---
    source_id = pid
    clone = (await do("copyProject", source_id))["result"]
    assert clone["id"] != source_id
    src_ids = {v["id"] for v in project_by_id(state, source_id)["script"]["versions"]}
    clone_ids = {v["id"] for v in clone["script"]["versions"]}
    assert src_ids.isdisjoint(clone_ids), "复制项目必须重生成子对象 id"
    await do("archiveProject", clone["id"])
    await do("unarchiveProject", clone["id"])
    await do("deleteProject", clone["id"])
    pid = source_id
    next_ep = (await do("createNextEpisode", source_id))["result"]
    assert next_ep["episode"] == 2
    pid = source_id
    await do("deleteProject", next_ep["id"])
    assert state["activeProjectId"] in {x["id"] for x in state["projects"]}

    # 覆盖前端声明的全部在线动作；tick / toggleQA 等会重复调用，故用集合比对
    core = CORE_JS.read_text(encoding="utf-8")
    block = core.split("App.REMOTE_ACTS", 1)[1].split("];", 1)[0]
    remote = set(re.findall(r'"([^"]+)"', block))
    assert set(called) == remote - {"resolveCharge"}, (
        f"未覆盖 {sorted(remote - set(called))} / 多余 {sorted(set(called) - remote)}"
    )

    # media 日志带 provider=mock，绝不写成模型输出
    assert state["media"]
    assert all(m["provider"] == "mock" for m in state["media"])


def project_by_id(state: dict[str, Any], pid: str) -> dict[str, Any]:
    return next(p for p in state["projects"] if p["id"] == pid)


# ---------------------------------------------------------------- 边界与隔离
async def test_unknown_action_owner_isolation_and_reset(client):
    session, _ = client
    unknown = await act(session, "not_a_real_action", project_id=None, expected=404)
    assert unknown["error"] == "unknown_action"

    # 请求体里的 owner 被 StrictModel 严格拒绝，身份一律取服务端 principal
    response = await session.post(
        f"{BASE}/action",
        json={"type": "tick", "args": [], "owner": "someone-else"},
    )
    assert response.status_code == 422
    assert (await session.get(f"{BASE}/config")).json()["owner"] == "local"

    # 加余额幂等：同一 requestId 第二次必须被拒
    await act(session, "adminCredit", 50, "幂等测试", "dup-key")
    duplicate = await act(session, "adminCredit", 50, "幂等测试", "dup-key", expected=409)
    assert duplicate["error"] == "duplicate_request"

    exported = (await session.get(f"{BASE}/export")).json()
    assert exported["version"] == 1
    assert exported["ledger"]["balance"] == 1030
    imported = await session.post(f"{BASE}/import", json={"doc": exported})
    assert imported.status_code == 200
    assert imported.json()["ledger"]["balance"] == 1030
    invalid = await session.post(f"{BASE}/import", json={"doc": {"bad": 1}})
    assert invalid.status_code == 400
    assert invalid.json()["error"] == "invalid_import"

    reset = await session.post(f"{BASE}/reset")
    assert reset.status_code == 200
    assert reset.json()["ledger"]["balance"] == 980


async def test_first_admin_import_restores_pricing_and_preview_keyframe(client, studio):
    session, tmp_path = client
    source = DramaService(tmp_path / "source.sqlite", MockDramaProvider(), autopump=False)
    await source.start()
    try:
        p = project(await source.state("local"))
        shot = p["shots"][0]
        if shot["state"] != "locked":
            await source.action("local", "toggleShotLock", [shot["id"]], p["id"])
        await source.action("local", "submitTasks", [[shot["id"]], 1, "preview"], p["id"])
        doc = await source.export_doc("local")
    finally:
        await source.close()

    assert doc["tasks"][-1]["videoInput"] == {"quality": "preview"}
    doc["pricing"]["qps"] = 2
    assert studio.state.drama.store._fetchone("SELECT 1 FROM drama_pricing") is None
    response = await session.post(f"{BASE}/import", json={"doc": doc})
    assert response.status_code == 200, response.text
    assert response.json()["pricing"]["qps"] == 2
    exported = (await session.get(f"{BASE}/export")).json()
    assert exported["tasks"][-1]["videoInput"] == {"quality": "preview"}


@pytest.mark.parametrize("kind, quality", [("video", "preview"), ("keyframe", "draft")])
async def test_import_rejects_invalid_quality_only_snapshot(client, kind, quality):
    session, _ = client
    p = project((await session.get(f"{BASE}/state")).json())
    shot = p["shots"][0]
    if shot["state"] != "locked":
        await act(session, "toggleShotLock", shot["id"])
    await act(session, "submitTasks", [shot["id"]], 1)
    doc = (await session.get(f"{BASE}/export")).json()
    task = doc["tasks"][0]
    task.update(kind=kind, videoInput={"quality": quality})
    response = await session.post(f"{BASE}/import", json={"doc": doc})
    assert response.status_code == 400, response.text
    assert "任务的视频输入快照无效" in response.json()["message"]


async def test_reconcile_view_is_read_only(client):
    """账本概览只读，不动任何一张表。"""
    session, _ = client
    before = (await session.get(f"{BASE}/state")).json()["ledger"]
    response = await session.get(f"{BASE}/reconcile")
    assert response.status_code == 200
    doc = response.json()
    assert doc["drama"]["unit"] == "整数积分"
    assert doc["drama"]["balance"] == before["balance"]

    after = (await session.get(f"{BASE}/state")).json()["ledger"]
    assert after == before, "对账视图不该改动账本"


@pytest.mark.needs_ffmpeg
async def test_autopump_settles_a_task_without_any_tick_call(tmp_path):
    """HTTP 层证明「服务端驱动」真的存在：一次 tick 都不调，任务自己跑完并结算。"""
    import asyncio

    settings = Settings(
        data_dir=tmp_path / "auto",
        drama_autopump=True,
        drama_pump_seconds=0.2,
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
        state = (await session.get(f"{BASE}/state")).json()
        pid = state["activeProjectId"]
        shot = project(state)["shots"][0]["id"]
        await session.post(f"{BASE}/action", json={"type": "toggleShotLock", "args": [shot]})
        submitted = await session.post(
            f"{BASE}/action", json={"type": "submitTasks", "args": [shot], "project_id": pid}
        )
        task_id = submitted.json()["state"]["tasks"][-1]["id"]

        final = None
        for _ in range(40):
            await asyncio.sleep(0.15)
            row = next(
                t
                for t in (await session.get(f"{BASE}/state")).json()["tasks"]
                if t["id"] == task_id
            )
            if row["state"] in ("succeeded", "failed", "held"):
                final = row
                break
        assert final is not None, "服务端 pump 没有推进任务"
        assert final["state"] == "succeeded" and final["settled"] is True
        cfg = (await session.get(f"{BASE}/config")).json()
        assert cfg["autopump"] is True
        assert cfg["pump_ticks"] > 0


async def test_upstream_timeout_leaves_pending_review_over_http(tmp_path):
    """HTTP 层复现「超时不留记录、换 requestId 就扣两次」并证明已修好。

    用 `drama_mock_fault="script-doctor"` 让 mock Provider 第一次调用就抛 504
    （结果未知），整条链路走真实请求：504 -> 待复核凭据落库 -> 冻结保留 ->
    同动作被 409 挡住 -> 管理员 resolveCharge 复核 -> 恢复可用。
    """
    settings = Settings(
        data_dir=tmp_path / "pending",
        drama_autopump=False,
        drama_mock_fault="script-doctor",
    )
    app = create_app(settings)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1:8001",
        ) as session,
    ):
        before = (await session.get(f"{BASE}/state")).json()["ledger"]

        timeout = await session.post(
            f"{BASE}/action",
            json={"type": "script-doctor", "args": [], "request_id": "e2e-timeout-1"},
        )
        assert timeout.status_code == 504, timeout.text
        assert timeout.json()["error"] == "upstream_unknown"

        state = (await session.get(f"{BASE}/state")).json()
        pending = [c for c in state["charges"] if c["state"] == "pending_review"]
        assert len(pending) == 1, "超时必须在库里留下待复核凭据"
        charge = pending[0]
        assert charge["action"] == "script-doctor" and charge["cost"] == 0
        # 钱不退：可能已经付给上游。冻结保留、余额仍少 cap。
        assert state["ledger"]["frozen"] == before["frozen"] + charge["cap"]
        assert state["ledger"]["balance"] == before["balance"] - charge["cap"]

        # 换 requestId 再点：挡住，且不能真的再打一次上游。
        again = await session.post(
            f"{BASE}/action",
            json={"type": "script-doctor", "args": [], "request_id": "e2e-timeout-2"},
        )
        assert again.status_code == 409, again.text
        assert again.json()["error"] == "pending_review"

        resolved = await session.post(
            f"{BASE}/action",
            json={"type": "resolveCharge", "args": [charge["id"], "failed"]},
        )
        assert resolved.status_code == 200, resolved.text
        after = (await session.get(f"{BASE}/state")).json()
        assert [c for c in after["charges"] if c["state"] == "pending_review"] == []
        # 金额回到原点（流水当然会多出预占/释放两条，这是留痕，不是钱变了）。
        assert after["ledger"]["balance"] == before["balance"]
        assert after["ledger"]["frozen"] == before["frozen"] == 0

        # 故障只注入一次，复核后同一个动作恢复可用。
        ok = await session.post(
            f"{BASE}/action",
            json={"type": "script-doctor", "args": [], "request_id": "e2e-timeout-3"},
        )
        assert ok.status_code == 200, ok.text


class _MisconfiguredProvider:
    """真实形态：密钥环境变量没配，Provider 在出网前就抛 503。

    这是 remote 适配器在缺 `DRAMA_LLM_KEY` 时的真实行为（`drama_credentials` 503）。
    它也是 5xx，但上游一个字节都没收到 —— 不能和「超时、结果未知」同一种处理。
    """

    name = "misconfigured"

    def __init__(self, inner: Any) -> None:
        self._inner = inner

    def __getattr__(self, item: str) -> Any:
        return getattr(self._inner, item)

    def script_doctor(self, layers: dict[str, Any], *, owner: str) -> dict[str, Any]:
        from comicdrama.errors import AppError

        raise AppError("drama_credentials", "未配置 DRAMA_LLM_KEY", 503)


@pytest.fixture
async def misconfigured_client(tmp_path):
    settings = Settings(
        data_dir=tmp_path / "api-misconf",
        drama_autopump=False,
    )
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        # 换掉 Provider 只影响本用例：模拟「首单漏配一项」的真实情形。
        app.state.drama.provider = _MisconfiguredProvider(app.state.drama.provider)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1:8001",
        ) as session:
            yield session


async def test_misconfigured_provider_does_not_freeze_the_action(misconfigured_client):
    """配置没配好：原样报 503、不落待复核、动作立刻可重试。

    复测指出按状态码一刀切（502/503/504 → 待复核）会把「密钥没配」也算成
    「上游可能已执行」：首单漏配一项，对应动作就被冻结 + 上锁，要管理员逐条
    复核才能再试。资金上是安全的，但首单会多几次没必要的操作。
    """
    session = misconfigured_client
    before = (await session.get(f"{BASE}/state")).json()["ledger"]

    first = await session.post(
        f"{BASE}/action",
        json={"type": "script-doctor", "args": [], "request_id": "misconf-1"},
    )
    assert first.status_code == 503, first.text
    assert first.json()["error"] == "drama_credentials", "必须原样透出配置错误码"

    state = (await session.get(f"{BASE}/state")).json()
    assert [c for c in state["charges"] if c["state"] == "pending_review"] == []
    assert all(c["state"] != "in_flight" for c in state["charges"]), "不能留下悬空预占"
    assert state["ledger"]["frozen"] == before["frozen"] == 0
    assert state["ledger"]["balance"] == before["balance"], "配置错误不扣费"

    # 关键：动作没有被锁住 —— 换个 requestId 仍然报同一个配置错误，而不是 409 待复核。
    second = await session.post(
        f"{BASE}/action",
        json={"type": "script-doctor", "args": [], "request_id": "misconf-2"},
    )
    assert second.status_code == 503, second.text
    assert second.json()["error"] == "drama_credentials"


# ---------------------------------------------------------------- 第四项：上传端点
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
WAV = sample_audio_bytes("upload", seconds=0.2)


async def test_streamed_bgm_uses_advertised_limit_and_retains_json_limit(client):
    session, _ = client
    config = (await session.get(f"{BASE}/config")).json()
    limit = config["upload_limits"]["bgm"]["max_bytes"]
    assert limit == 20 * 1024 * 1024

    async def audio_chunks(size):
        header = bytearray(WAV[:44])
        struct.pack_into("<I", header, 4, size - 8)
        struct.pack_into("<I", header, 40, size - len(header))
        yield bytes(header)
        remaining = size - len(header)
        chunk = bytes(256 * 1024)
        while remaining:
            part = chunk[:remaining]
            yield part
            remaining -= len(part)

    upload = f"{BASE}/uploads?kind=bgm&name=track.wav"
    response = await session.post(upload, content=audio_chunks(5_760_044))
    assert response.status_code == 200, response.text
    rejected = await session.post(upload, content=audio_chunks(limit + 1))
    assert rejected.status_code == 413 and rejected.json()["error"] == "body_limit"
    ordinary = await session.post(
        f"{BASE}/action",
        headers={"Content-Type": "application/json"},
        content=b" " * 65536 + b"{}",
    )
    assert ordinary.status_code == 413 and ordinary.json()["error"] == "body_limit"


async def test_upload_endpoints_accept_raw_body_without_charging(client):
    """raw-body 上传不依赖 python-multipart；上传不扣积分；非法文件有清晰错误码。"""
    session, _ = client
    before = (await session.get(f"{BASE}/state")).json()["ledger"]

    response = await session.post(
        f"{BASE}/uploads?kind=reference&name=%E6%9E%97%E7%A0%9A.png"
        "&asset_type=characters&asset_name=%E6%9E%97%E7%A0%9A",
        content=PNG,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert response.status_code == 200, response.text
    state = response.json()
    upload = state["uploads"][0]
    assert upload["url"].startswith("/api/v1/drama/assets/")
    assert upload["assetId"], "参考图应绑定 / 新建资产"
    assert state["ledger"] == before, "上传本身不扣积分、不动冻结"

    asset = await session.get(upload["url"])
    assert asset.status_code == 200 and asset.content == PNG

    bad_kind = await session.post(
        f"{BASE}/uploads?kind=video&name=clip.mp4",
        content=WAV,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert bad_kind.status_code == 400
    assert bad_kind.json()["error"] == "upload_kind"

    for corrupt in (b"ID3" + bytes(128), b"RIFF" + bytes(4) + b"WAVE" + bytes(64)):
        rejected = await session.post(f"{BASE}/uploads?kind=bgm&name=broken.wav", content=corrupt)
        assert rejected.status_code in (400, 503)
        assert rejected.json()["error"] in ("bgm_decode", "bgm_decoder_unavailable")
    after_rejection = (await session.get(f"{BASE}/state")).json()
    assert after_rejection["uploads"] == state["uploads"]
    assert after_rejection["projects"][0]["audio"]["bgm"] == state["projects"][0]["audio"]["bgm"]
    assert after_rejection["ledger"] == before

    bad_format = await session.post(
        f"{BASE}/uploads?kind=bgm&name=fake.wav",
        content=b"definitely-not-audio" * 8,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert bad_format.status_code == 400
    assert bad_format.json()["error"] == "upload_format"

    # BGM 也能传；删除后记录与引用一起消失，重复删除 404。
    bgm = await session.post(
        f"{BASE}/uploads?kind=bgm&name=rain.wav",
        content=WAV,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert bgm.status_code == 200
    upload_id = next(x for x in bgm.json()["uploads"] if x["kind"] == "bgm")["id"]
    assert (await session.delete(f"{BASE}/uploads/{upload_id}")).status_code == 200
    assert (await session.delete(f"{BASE}/uploads/{upload_id}")).status_code == 404


async def test_upload_endpoints_isolate_bearer_owners(tmp_path):
    """跨用户访问：另一个 principal 看不到上传记录、下载不到文件、也删不掉。"""
    settings = Settings(
        data_dir=tmp_path / "bearer-api",
        auth_mode="bearer",
        bearer_principals={"a" * 24: "alice", "b" * 24: "bob"},
        drama_autopump=False,
    )
    app = create_app(settings)
    alice = {"Authorization": "Bearer " + "a" * 24, "Content-Type": "application/octet-stream"}
    bob = {"Authorization": "Bearer " + "b" * 24}
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1:8001",
        ) as session,
    ):
        created = await session.post(
            f"{BASE}/uploads?kind=reference&name=a.png", content=PNG, headers=alice
        )
        assert created.status_code == 200, created.text
        upload = created.json()["uploads"][0]

        assert (await session.get(f"{BASE}/state", headers=bob)).json()["uploads"] == []
        assert (await session.get(upload["url"], headers=bob)).status_code == 404
        assert (
            await session.delete(f"{BASE}/uploads/{upload['id']}", headers=bob)
        ).status_code == 404
        assert (await session.get(upload["url"], headers=alice)).status_code == 200
        assert (
            await session.delete(f"{BASE}/uploads/{upload['id']}", headers=alice)
        ).status_code == 200


async def test_config_exposes_dev_tools_for_the_offline_tutorial(client):
    """示例模式要把演示工具打开（教程要演示「上游超时 -> 待复核」），

    但真实模式必须默认关闭：把正常任务打进人工复核是危险动作，
    不该出现在日常界面里。
    """
    session, _ = client
    config = (await session.get(f"{BASE}/config")).json()
    assert config["dev_tools"] is True, "mock 模式默认开启演示工具"


async def test_config_self_check_reports_what_is_missing(client):
    """首次使用自检：只做本地探测，不发网络请求；缺什么必须一眼看出。"""
    session, _ = client
    config = (await session.get(f"{BASE}/config")).json()
    check = config["self_check"]
    for key in ("ffmpeg", "ffprobe", "liblib_keys", "llm_keys", "tts_keys", "ready"):
        assert key in check, f"自检缺少 {key}"
    assert isinstance(check["ffmpeg"], bool)
    assert check["provider"] == config["provider"]
    # 示例模式且没有密钥：ready 必须是 False，否则首屏会假装「可以开跑」。
    assert check["ready"] is False


async def test_tasks_carry_a_numeric_creation_time(client):
    """前端要算「已等待 X」：`createdAt` 是展示字符串，必须另有数值时间。"""
    session, _ = client
    await session.post(f"{BASE}/action", json={"type": "submitTasks", "args": [None, 1]})
    state = (await session.get(f"{BASE}/state")).json()
    task = state["tasks"][0]
    assert isinstance(task["createdSeconds"], float)
    assert task["createdSeconds"] > 0


async def test_moving_a_clip_up_and_down_swaps_the_order(client):
    """上移（offset=-1）曾经被 `_as_int` 的下限拦成 400：本地乐观移动后又被回滚，
    用户看到的是「参数不合法」且顺序没变。"""
    session, _ = client
    state = (await session.get(f"{BASE}/state")).json()
    project = next(x for x in state["projects"] if x["id"] == state["activeProjectId"])
    order = list(project["timeline"]["order"])
    moving = order[1]

    up = await session.post(f"{BASE}/action", json={"type": "moveClip", "args": [moving, -1]})
    assert up.status_code == 200, up.text
    after = (await session.get(f"{BASE}/state")).json()
    project = next(x for x in after["projects"] if x["id"] == after["activeProjectId"])
    assert project["timeline"]["order"][:2] == [order[1], order[0]]

    down = await session.post(f"{BASE}/action", json={"type": "moveClip", "args": [moving, 1]})
    assert down.status_code == 200, down.text
    back = (await session.get(f"{BASE}/state")).json()
    project = next(x for x in back["projects"] if x["id"] == back["activeProjectId"])
    assert project["timeline"]["order"][:2] == [order[0], order[1]]


async def test_dragging_a_clip_to_target_index_reorders_timeline_and_shots(client):
    session, _ = client
    state = (await session.get(f"{BASE}/state")).json()
    project = next(x for x in state["projects"] if x["id"] == state["activeProjectId"])
    order = list(project["timeline"]["order"])
    assert len(order) >= 3

    moved = await session.post(
        f"{BASE}/action", json={"type": "moveClip", "args": [order[0], 0, 2]}
    )
    assert moved.status_code == 200, moved.text
    after = (await session.get(f"{BASE}/state")).json()
    p_after = next(x for x in after["projects"] if x["id"] == after["activeProjectId"])
    assert p_after["timeline"]["order"][:3] == [order[1], order[2], order[0]]
    assert [s["id"] for s in p_after["shots"][:3]] == [order[1], order[2], order[0]]

    # Also test submitting preview quality tasks via HTTP action.
    for shot in p_after["shots"]:
        await session.post(f"{BASE}/action", json={"type": "toggleShotLock", "args": [shot["id"]]})
    sub = await session.post(
        f"{BASE}/action", json={"type": "submitTasks", "args": [[order[0]], 1, "preview"]}
    )
    assert sub.status_code == 200, sub.text
    tasks = (await session.get(f"{BASE}/state")).json()["tasks"]
    assert any(
        "预览" in t["type"] and (t.get("videoInput") or {}).get("quality") == "preview"
        for t in tasks
    )


async def test_reorder_syncs_subtitles_and_tts_while_bgm_unchanged(client):
    session, _ = client
    state = (await session.get(f"{BASE}/state")).json()
    project = next(x for x in state["projects"] if x["id"] == state["activeProjectId"])
    for old_sub in list(project["audio"]["subtitles"]):
        await session.post(
            f"{BASE}/action", json={"type": "deleteSubtitle", "args": [old_sub["id"]]}
        )
    shots = list(project["shots"])
    assert len(shots) >= 4
    d0 = int(shots[0]["dur"])
    d1 = int(shots[1]["dur"])
    d2 = int(shots[2]["dur"])

    await session.post(
        f"{BASE}/action",
        json={"type": "saveBgm", "args": [{"name": "全片配乐", "voiceLevel": 90, "bgmLevel": 30}]},
    )
    await session.post(
        f"{BASE}/action",
        json={
            "type": "addSubtitle",
            "args": [
                {
                    "in": "00:00",
                    "out": f"00:{min(59, max(1, d0)):02d}",
                    "text": "第一镜开场旁白",
                }
            ],
        },
    )
    await session.post(
        f"{BASE}/action",
        json={
            "type": "addSubtitle",
            "args": [
                {
                    "in": f"00:{min(59, d0):02d}",
                    "out": f"00:{min(59, d0 + max(1, d1)):02d}",
                    "text": "第二镜对白",
                }
            ],
        },
    )
    # 拖动第 1 镜到第 4 位（index 3）
    moved = await session.post(
        f"{BASE}/action", json={"type": "moveClip", "args": [shots[0]["id"], 0, 3]}
    )
    assert moved.status_code == 200, moved.text
    after = (await session.get(f"{BASE}/state")).json()
    p_after = next(x for x in after["projects"] if x["id"] == after["activeProjectId"])
    assert p_after["timeline"]["order"][:4] == [
        shots[1]["id"],
        shots[2]["id"],
        shots[3]["id"],
        shots[0]["id"],
    ]
    subs = {x["text"]: x for x in p_after["audio"]["subtitles"]}
    expected_start = d1 + d2 + int(shots[3]["dur"])
    assert subs["第二镜对白"]["in"] == "00:00"
    assert subs["第一镜开场旁白"]["in"] == f"{expected_start // 60:02d}:{expected_start % 60:02d}"
    assert [x["text"] for x in p_after["audio"]["subtitles"]] == [
        "第二镜对白",
        "第一镜开场旁白",
    ]
    assert p_after["audio"]["bgm"]["name"] == "全片配乐"


@pytest.mark.needs_ffmpeg
async def test_preview_video_stays_candidate_and_allows_formal_batch(client):
    session, _ = client
    state = (await session.get(f"{BASE}/state")).json()
    project = next(x for x in state["projects"] if x["id"] == state["activeProjectId"])
    shots = list(project["shots"])
    sid = shots[0]["id"]
    for extra in shots[1:]:
        await session.post(f"{BASE}/action", json={"type": "deleteShot", "args": [extra["id"]]})
    if shots[0]["state"] != "locked":
        await session.post(f"{BASE}/action", json={"type": "toggleShotLock", "args": [sid]})

    await session.post(f"{BASE}/action", json={"type": "submitTasks", "args": [[sid], 1, "final"]})
    for _ in range(8):
        await session.post(f"{BASE}/action", json={"type": "tick", "args": []})
        cur = (await session.get(f"{BASE}/state")).json()
        p_cur = next(x for x in cur["projects"] if x["id"] == cur["activeProjectId"])
        if p_cur["shots"][0].get("imageUrl"):
            break
    assert p_cur["shots"][0].get("imageUrl")

    # 快速预览成功后只进候选，不自动占用正式 videoUrl，也不触发自动合成
    prev = await session.post(
        f"{BASE}/action",
        json={"type": "submitVideoTasks", "args": [[sid], {"quality": "preview"}]},
    )
    assert prev.status_code == 200, prev.text
    assert prev.json()["result"]["queued"] == 1
    for _ in range(8):
        await session.post(f"{BASE}/action", json={"type": "tick", "args": []})
        cur = (await session.get(f"{BASE}/state")).json()
        p_cur = next(x for x in cur["projects"] if x["id"] == cur["activeProjectId"])
        target_shot = p_cur["shots"][0]
        if target_shot.get("videoTakes"):
            break
    assert target_shot.get("videoUrl", "") == ""
    assert any(":preview" in str(t.get("profile") or "") for t in target_shot["videoTakes"])
    assert not (p_cur.get("film") or {}).get("videoUrl")

    # 切换正式渲染后批量提交同一镜头，不应被 preview 任务挡成 busy
    batch = await session.post(
        f"{BASE}/action", json={"type": "submitVideoTasks", "args": [[sid], {"quality": "final"}]}
    )
    assert batch.status_code == 200, batch.text
    assert batch.json()["result"]["queued"] == 1
    for _ in range(8):
        await session.post(f"{BASE}/action", json={"type": "tick", "args": []})
        cur = (await session.get(f"{BASE}/state")).json()
        p_cur = next(x for x in cur["projects"] if x["id"] == cur["activeProjectId"])
        target_shot = p_cur["shots"][0]
        if target_shot.get("videoUrl"):
            break
    assert target_shot.get("videoUrl")

    # 手动采用预览版并合成后，导出必须被 film_preview_only 拒绝
    preview_take = next(
        t for t in target_shot["videoTakes"] if ":preview" in str(t.get("profile") or "")
    )
    adopt = await session.post(
        f"{BASE}/action",
        json={
            "type": "decideVideoTake",
            "args": [
                sid,
                {
                    "action": "adopt",
                    "url": preview_take["url"],
                    "current": target_shot["videoUrl"],
                    "acknowledgeFrame": target_shot.get("imageUrl") or "",
                    "reason": "验证预览不可导出",
                },
            ],
        },
    )
    assert adopt.status_code == 200, adopt.text
    for idx in range(4):
        await session.post(f"{BASE}/action", json={"type": "toggleQA", "args": [idx]})
    comp = await session.post(f"{BASE}/action", json={"type": "preview-film", "args": []})
    assert comp.status_code == 200, comp.text
    after_comp = (await session.get(f"{BASE}/state")).json()
    p_comp = next(x for x in after_comp["projects"] if x["id"] == after_comp["activeProjectId"])
    assert p_comp["film"]["previewOnly"] is True
    exp = await session.post(f"{BASE}/action", json={"type": "exportFilm", "args": []})
    assert exp.status_code == 409
    assert exp.json()["error"] == "film_preview_only"


async def test_cross_shot_or_overflowing_subtitle_flags_realign_hint(client):
    session, _ = client
    state = (await session.get(f"{BASE}/state")).json()
    project = next(x for x in state["projects"] if x["id"] == state["activeProjectId"])
    shots = list(project["shots"])
    for extra in shots[3:]:
        await session.post(f"{BASE}/action", json={"type": "deleteShot", "args": [extra["id"]]})
    for old_sub in list(project["audio"]["subtitles"]):
        await session.post(
            f"{BASE}/action", json={"type": "deleteSubtitle", "args": [old_sub["id"]]}
        )
    # 设定 3 个镜头各 3 秒（总计 9 秒），构造跨第一/二镜的 00:02–00:05 对白
    for s in shots[:3]:
        await session.post(
            f"{BASE}/action", json={"type": "updateShot", "args": [s["id"], {"dur": 3}]}
        )
    await session.post(
        f"{BASE}/action",
        json={"type": "addSubtitle", "args": [{"in": "00:02", "out": "00:05", "text": "跨镜台词"}]},
    )
    sub_id = (await session.get(f"{BASE}/state")).json()["projects"][0]["audio"]["subtitles"][0][
        "id"
    ]
    await session.post(f"{BASE}/action", json={"type": "toggleSubtitle", "args": [sub_id]})

    # 交换第二与第三镜：首镜位置未变，但 00:02–00:05 覆盖的后半段画面已换镜，应标出重对齐提示
    swapped = await session.post(
        f"{BASE}/action", json={"type": "moveClip", "args": [shots[1]["id"], 1]}
    )
    assert swapped.status_code == 200, swapped.text
    assert swapped.json()["result"]["realignWarnings"]
    after_swap = (await session.get(f"{BASE}/state")).json()
    p_swap = next(x for x in after_swap["projects"] if x["id"] == after_swap["activeProjectId"])
    sub_swap = next(x for x in p_swap["audio"]["subtitles"] if x["id"] == sub_id)
    assert sub_swap["in"] == "00:02" and sub_swap["out"] == "00:05"
    assert sub_swap["checked"] is False
    assert "画面已变化" in sub_swap["realignHint"]

    # 仅改字幕文字、起止时间未变时，必须保留 realignHint
    text_only = await session.post(
        f"{BASE}/action",
        json={
            "type": "updateSubtitle",
            "args": [sub_id, {"in": "00:02", "out": "00:05", "text": "只改文案"}],
        },
    )
    assert text_only.status_code == 200, text_only.text
    after_text = (await session.get(f"{BASE}/state")).json()
    p_text = next(x for x in after_text["projects"] if x["id"] == after_text["activeProjectId"])
    sub_text = next(x for x in p_text["audio"]["subtitles"] if x["id"] == sub_id)
    assert sub_text["text"] == "只改文案"
    assert "realignHint" in sub_text

    # 将首镜拖到第 3 位，触发超出总时长提示；再修改时间后清除
    moved = await session.post(
        f"{BASE}/action", json={"type": "moveClip", "args": [shots[0]["id"], 0, 2]}
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["result"]["realignWarnings"]

    after = (await session.get(f"{BASE}/state")).json()
    p_after = next(x for x in after["projects"] if x["id"] == after["activeProjectId"])
    sub = next(x for x in p_after["audio"]["subtitles"] if x["id"] == sub_id)
    assert sub["in"] == "00:08" and sub["out"] == "00:11"
    assert sub["checked"] is False
    assert "超出总时长" in sub["realignHint"]

    # 用户手动重新对齐后，重对齐提示应清除
    upd = await session.post(
        f"{BASE}/action",
        json={
            "type": "updateSubtitle",
            "args": [sub["id"], {"in": "00:06", "out": "00:09", "text": "跨镜台词"}],
        },
    )
    assert upd.status_code == 200, upd.text
    cleaned = (await session.get(f"{BASE}/state")).json()
    p_clean = next(x for x in cleaned["projects"] if x["id"] == cleaned["activeProjectId"])
    sub_clean = next(x for x in p_clean["audio"]["subtitles"] if x["id"] == sub_id)
    assert "realignHint" not in sub_clean

    # /config 暴露 preview_capabilities
    cfg = (await session.get(f"{BASE}/config")).json()
    assert cfg["preview_capabilities"] == {"keyframe": True, "image-to-video": True}


async def test_phase1_project_ratio_stale_keyframe_camera_and_subtitle_sync(client):
    from comicdrama.sample_media import shot_camera_prompt
    from comicdrama.service import DramaService

    session, _ = client
    state0 = (await session.get(f"{BASE}/state")).json()
    default_id = state0["activeProjectId"]
    p0 = next(x for x in state0["projects"] if x["id"] == default_id)
    shots = list(p0["shots"])

    # 验证 keyframe 任务构造不再回喂旧 shot.imageUrl，并注入景别/运镜提示词
    prompt_kf = shot_camera_prompt("雨夜街头", {"size": "特写", "move": "推进"})
    prompt_vid = shot_camera_prompt("雨夜街头", {"size": "特写", "move": "推进"}, include_move=True)
    assert "景别：特写" in prompt_kf and "运镜：" not in prompt_kf
    assert "景别：特写" in prompt_vid and "运镜：推进" in prompt_vid

    # 检查改时长 / 插入 / 删除镜头会同步字幕时间轴
    await act(session, "addSubtitle", {"in": "00:03", "out": "00:05", "text": "第二镜台词"})
    before_state = (await session.get(f"{BASE}/state")).json()
    p_before = next(x for x in before_state["projects"] if x["id"] == default_id)
    sub_id = next(s["id"] for s in p_before["audio"]["subtitles"] if s["text"] == "第二镜台词")
    await act(session, "updateShot", shots[0]["id"], {"dur": int(shots[0]["dur"]) + 2})
    after_dur = (await session.get(f"{BASE}/state")).json()
    p_dur = next(x for x in after_dur["projects"] if x["id"] == default_id)
    sub_dur = next(s for s in p_dur["audio"]["subtitles"] if s["id"] == sub_id)
    assert sub_dur["in"] == "00:05" and sub_dur["out"] == "00:07"

    await act(session, "insertShotBefore", shots[0]["id"])
    after_ins = (await session.get(f"{BASE}/state")).json()
    p_ins = next(x for x in after_ins["projects"] if x["id"] == default_id)
    sub_ins = next(s for s in p_ins["audio"]["subtitles"] if s["id"] == sub_id)
    assert sub_ins["in"] == "00:08" and sub_ins["out"] == "00:10"

    await act(session, "deleteShot", shots[1]["id"])
    after_del = (await session.get(f"{BASE}/state")).json()
    p_del = next(x for x in after_del["projects"] if x["id"] == default_id)
    sub_del = next(s for s in p_del["audio"]["subtitles"] if s["id"] == sub_id)
    assert sub_del["checked"] is False
    assert "原所属镜头已删除" in sub_del["realignHint"]

    # 直接检查 _shot_request(include_shot_image=False) 不再带入旧 imageUrl，且 _film_signature 感知交付格式
    fake_url = "/api/v1/drama/assets/0000000000000009"
    req_kf, _ = DramaService._shot_request(
        {**shots[0], "imageUrl": fake_url},
        p_del,
        None,
        include_shot_image=False,
    )
    req_vid, _ = DramaService._shot_request(
        {**shots[0], "imageUrl": fake_url},
        p_del,
        None,
        include_shot_image=True,
    )
    assert req_kf["first_frame_asset_id"] != "0000000000000009"
    assert req_vid["first_frame_asset_id"] == "0000000000000009"

    sig_soft = DramaService._film_signature(
        {**p_del, "subtitleMode": "soft", "outputResolution": "source"}
    )
    sig_burn = DramaService._film_signature(
        {**p_del, "subtitleMode": "burn", "outputResolution": "source"}
    )
    sig_720 = DramaService._film_signature(
        {**p_del, "subtitleMode": "soft", "outputResolution": "720p"}
    )
    assert sig_soft != sig_burn and sig_soft != sig_720

    created = await act(
        session,
        "createProject",
        {"name": "横屏新剧", "ratio": "16:9 横屏", "duration": 90},
    )
    wide = next(
        x for x in created["state"]["projects"] if x["id"] == created["state"]["activeProjectId"]
    )
    assert wide["res"] == "1920 × 1080 / 24fps"
    square = await act(
        session,
        "createProject",
        {"name": "方形新剧", "ratio": "1:1 方形", "duration": 60},
    )
    sq = next(
        x for x in square["state"]["projects"] if x["id"] == square["state"]["activeProjectId"]
    )
    assert sq["res"] == "1080 × 1080 / 24fps"


@pytest.mark.needs_ffmpeg
async def test_phase2_motion_sync_bgm_ducking_srt_episode_and_scene_views(client, studio):
    from comicdrama.sample_media import sample_image_bytes
    from comicdrama.video_takes import shot_uses_preview_video

    session, _ = client
    state = (await session.get(f"{BASE}/state")).json()
    pid = state["activeProjectId"]
    proj = next(p for p in state["projects"] if p["id"] == pid)
    shot = proj["shots"][0]
    scene = proj["assets"]["scenes"][0]

    # 1. 场景多视角上传（时段/构图）
    png = sample_image_bytes("scene-night", width=128, height=72)
    up = await session.post(
        f"{BASE}/uploads",
        params={
            "kind": "reference",
            "name": "night.png",
            "asset_type": "scenes",
            "view_asset_id": scene["id"],
            "look": "雨夜",
            "view": "码头全景",
            "project_id": pid,
        },
        content=png,
    )
    assert up.status_code == 200, up.text
    upd_scene = next(
        s for s in up.json()["projects"][0]["assets"]["scenes"] if s["id"] == scene["id"]
    )
    assert any(v["look"] == "雨夜" and v["view"] == "码头全景" for v in upd_scene["referenceViews"])

    # 2. 从分镜同步台词并绑定角色音色，导出 SRT，清除 BGM
    await act(session, "addVoice", {"character": "旁白", "voice": "沉稳旁白"})
    synced = await act(session, "syncSubtitlesFromShots", project_id=pid)
    assert synced["result"]["count"] >= 1
    srt_resp = await session.get(f"{BASE}/projects/{pid}/subtitles.srt")
    assert srt_resp.status_code == 200
    assert "00:00:00,000 -->" in srt_resp.text

    # 上传有效 WAV BGM 并测试清除
    import io
    import wave

    wav_buf = io.BytesIO()
    with wave.open(wav_buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(b"\x00\x00" * 1600)
    bgm_up = await session.post(
        f"{BASE}/uploads",
        params={"kind": "bgm", "name": "demo.wav", "project_id": pid},
        content=wav_buf.getvalue(),
    )
    assert bgm_up.status_code == 200, bgm_up.text
    bgm_id = next(x["id"] for x in bgm_up.json()["uploads"] if x["kind"] == "bgm")
    await act(session, "saveBgm", {"uploadId": bgm_id, "bgmLevel": 30}, project_id=pid)
    await act(session, "saveBgm", {"clear": True}, project_id=pid)
    st_bgm = (await session.get(f"{BASE}/state")).json()
    assert next(x for x in st_bgm["projects"] if x["id"] == pid)["audio"]["bgm"]["url"] == ""

    # 3. 静态图动态漫（0 积分正式片段）
    shot["imageUrl"] = studio.state.drama.media_store.store("local", "image", png)["url"]
    cur_state = studio.state.drama.store.state("local")
    updated_state = {
        **cur_state,
        "projects": [
            {
                **p,
                "shots": [
                    {**s, "imageUrl": shot["imageUrl"]} if s["id"] == shot["id"] else s
                    for s in p["shots"]
                ],
            }
            if p["id"] == pid
            else p
            for p in cur_state["projects"]
        ],
    }
    studio.state.drama.store.run(
        lambda db: studio.state.drama.store.replace_in(db, "local", updated_state)
    )
    bal_before = (await session.get(f"{BASE}/state")).json()["ledger"]["balance"]
    motion = await act(session, "renderMotionClip", shot["id"], "推进", project_id=pid)
    assert motion["result"]["videoUrl"].startswith("/api/v1/drama/assets/")
    after_motion = (await session.get(f"{BASE}/state")).json()
    assert after_motion["ledger"]["balance"] == bal_before
    m_shot = next(
        s
        for p_i in after_motion["projects"]
        if p_i["id"] == pid
        for s in p_i["shots"]
        if s["id"] == shot["id"]
    )
    assert m_shot["videoUrl"] == motion["result"]["videoUrl"]
    assert shot_uses_preview_video(m_shot) is False
    assert motion["result"]["adopted"] is True
    other = await act(session, "renderMotionClip", shot["id"], "后拉", project_id=pid)
    assert other["result"]["adopted"] is False
    updated = project(other["state"])["shots"][0]
    assert updated["videoUrl"] == m_shot["videoUrl"]
    assert other["result"]["videoUrl"] in {take["url"] for take in updated["videoTakes"]}
    assert other["state"]["ledger"]["balance"] == bal_before

    # 4. 新建下一集继承资产（含场景多视角）与音色，清空分镜/字幕；60 镜分镜上限校验
    nxt = await act(session, "createNextEpisode", pid, project_id=pid)
    ep2 = nxt["result"]
    assert ep2["episode"] == 2 and ep2["shots"] == [] and ep2["audio"]["subtitles"] == []
    assert any(
        v["look"] == "雨夜" for s in ep2["assets"]["scenes"] for v in s.get("referenceViews") or []
    )
    assert any(v["character"] == "旁白" for v in ep2["audio"]["voices"])

    too_many = await act(
        session, "resplit-shots-v2", {"shot_count": 61}, project_id=ep2["id"], expected=400
    )
    assert too_many["error"] == "invalid_request"
    await act(session, "saveScript", {"body": "雨夜码头重逢，两人拔剑对峙。"}, project_id=ep2["id"])
    thirty = await act(
        session,
        "resplit-shots-v2",
        {"shot_count": 30, "total_seconds": 90},
        project_id=ep2["id"],
    )
    drafts = thirty["result"]["payload"]["shots"]
    assert len(drafts) == 30 and sum(row["dur"] for row in drafts) == 90
    assert sum(bool(row["line"]) for row in drafts) <= 1
    timed = await act(
        session, "resplit-shots-v2", {"shot_count": 60, "total_seconds": 600}, project_id=ep2["id"]
    )
    assert [shot["dur"] for shot in timed["result"]["payload"]["shots"]] == [10] * 60
    await act(
        session,
        "resplit-shots-v2",
        {"shot_count": 60, "total_seconds": 59},
        project_id=ep2["id"],
        expected=422,
    )


@pytest.mark.needs_ffmpeg
async def test_subtitle_voice_window_and_sync_remove_obsolete_audio(client, studio):
    from comicdrama.compose import build_plan

    session, _ = client
    await act(session, "addVoice", {"character": "角色甲", "voice": "温柔"})
    response = await act(session, "addVoice", {"character": "角色乙", "voice": "低沉"})
    first, second = project(response["state"])["audio"]["voices"][-2:]
    form = {
        "text": "这是一句很长的测试台词，早上好。",
        "in": "00:00",
        "out": "00:01",
        "voiceId": first["id"],
    }
    result = await act(session, "addSubtitle", form)
    sid = project(result["state"])["audio"]["subtitles"][-1]["id"]

    async def line(action, *args):
        audio = project((await act(session, action, *args))["state"])["audio"]
        return next(row for row in audio["subtitles"] if row["id"] == sid)

    voiced = await line("tts-preview", first["id"], sid)
    assert voiced["durationWarning"]
    extended = await line("updateSubtitle", sid, {**form, "out": "00:25"})
    assert extended["audio_url"] == voiced["audio_url"] and "durationWarning" not in extended
    assert (await line("updateSubtitle", sid, form))["durationWarning"]
    rebound = await line("updateSubtitle", sid, {**form, "voiceId": second["id"]})
    assert rebound["voiceId"] == second["id"]
    assert not {"audioCharacter", "audioDuration", "audio_url", "durationWarning"}.intersection(
        rebound
    )
    assert (await line("tts-preview", "", sid))["audioCharacter"] == "角色乙"
    synced = project((await act(session, "syncSubtitlesFromShots"))["state"])
    assert all(row["id"] != sid for row in synced["audio"]["subtitles"])
    assert not build_plan(synced, studio.state.drama.media_store, "local").voices
