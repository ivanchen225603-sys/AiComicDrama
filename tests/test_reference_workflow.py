from unittest.mock import Mock

import pytest
from httpx import ASGITransport, AsyncClient

from comicdrama.app import create_app
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.providers.structured import asset_catalog, storyboard
from comicdrama.references import reference_plan
from comicdrama.sample_media import sample_image_bytes
from comicdrama.service import DramaService
from comicdrama.shot_review import continuity_notes, revision_prompt


def beat(location="包内", state="合拢", **fields):
    return dict(prop="罗盘", location=location, state=state, visibility="可见", change="") | fields


def test_cut_compares_previous_end_and_reports_unexplained_motion():
    first = {"propBeats": [beat(endLocation="柜台", endState="打开", transition="置于台面后掀盖")]}
    off = {"propBeats": [beat("柜台", "打开", visibility="画外")]}
    next_shot = {"propBeats": [beat("柜台", "打开")]}
    assert not continuity_notes([first, off, next_shot])
    next_shot["propBeats"][0]["location"] = "向导左手"
    assert "柜台 → 向导左手" in continuity_notes([first, off, next_shot])[0]
    next_shot["propBeats"][0]["change"] = "省略取物"
    assert not continuity_notes([first, off, next_shot])
    del first["propBeats"][0]["transition"]
    assert "镜内" in continuity_notes([first])[0]
    assert "镜末" not in revision_prompt(first, "image", "", "室内")
    assert "镜末 柜台，打开" in revision_prompt(first, "video", "", "室内")


def test_model_storyboard_views_are_scoped_to_visible_assets():
    assets = {
        "characters": [{"name": "向导", "id": "C"}],
        "props": [{"name": "罗盘", "id": "P"}],
        "scenes": [{"name": "营地", "id": "S"}],
    }
    req = {"asset_catalog": asset_catalog({"assets": assets})}
    row = {
        "desc": "罗盘特写",
        "prompt": "俯拍",
        "refs": ["P", "S"],
        "framing": "道具特写",
        "referenceNeeds": [
            {"assetId": "@道具:罗盘", "view": "刻度", "look": "打开"},
            {"assetId": "@场景:营地", "view": "全景", "look": "雨夜"},
        ],
        "propBeats": [beat()],
    }
    shot = storyboard({"shots": [row]}, req)[0]
    assert shot["referenceNeeds"][0]["assetId"] == "P"
    plan = reference_plan(assets, shot)
    assert {v["assetId"] for v in plan} == {"P", "S"}
    scene = next(v for v in plan if v["assetId"] == "S")
    assert (scene["look"], scene["view"]) == ("雨夜", "全景")
    shot["propBeats"][0]["visibility"] = "画外"
    assert [r["assetId"] for r in reference_plan(assets, shot)] == ["S"]
    assets["props"][0]["referenceViews"] = [
        {
            "look": "打开",
            "view": "刻度",
            "approved": "/api/v1/drama/assets/aaaaaaaaaaaaaaaa",
            "pending": "",
        }
    ]
    inferred = reference_plan(assets, {"desc": "刻度特写", "propBeats": [beat(state="打开")]})[0]
    assert [inferred[k] for k in ("look", "view", "status")] == ["打开", "刻度", "已确认"]
    assert reference_plan(assets, {"propBeats": [beat()]})[0]["status"] == "缺参考图"
    row["referenceNeeds"][0]["assetId"] = "C"
    with pytest.raises(ValueError, match="参考"):
        storyboard({"shots": [row]}, req)
    assert reference_plan({}, {"propBeats": [beat()]})[0]["status"] == "缺道具卡"
    solo = {"refs": ["@角色:向导"], "desc": "向导的背影"}
    assert reference_plan(assets, solo)[0]["view"] == "背面"


async def test_reviewed_images_bind_to_keyframe_and_survive_copy_and_import(tmp_path, monkeypatch):
    svc = DramaService(tmp_path / "reference.db", admins=frozenset({"local"}), autopump=False)
    svc.store.install()

    async def act(name, *args):
        return await svc.action("local", name, list(args), pid, None)

    try:
        doc = await svc.export_doc("local")
        p = doc["projects"][0]
        pid, sid = p["id"], p["shots"][0]["id"]
        actor, prop = p["assets"]["characters"][0], p["assets"]["props"][0]
        aid, prop_id = actor["id"], prop["id"]
        original = sample_image_bytes("基础", width=96, height=128)
        uploaded = sample_image_bytes("刻度", width=96, height=128)
        base = svc.media_store.store("local", "image", original)["url"]
        actor["imageUrl"] = base
        p["shots"][0].update(refs=[], imageUrl=base)
        await svc.import_doc("local", doc)
        with pytest.raises(AppError, match="基础图"):
            await act(
                "generateAssetCandidates",
                "characters",
                aid,
                {"look": "旧装", "view": "背面", "source": "invalid"},
            )
        assert not (await svc.state("local"))["projects"][0]["assets"]["characters"][0][
            "referenceViews"
        ]
        pose = {"look": "冬装", "view": "侧面"}
        detail = {"look": "打开", "view": "刻度"}
        await act(
            "updateShot",
            sid,
            {"referenceNeeds": [{**pose, "assetId": aid}, {**detail, "assetId": prop_id}]},
        )
        media = svc.provider_for("local")
        render = Mock(wraps=media.keyframe)
        monkeypatch.setattr(media, "keyframe", render)
        response = await act("generateAssetCandidates", "characters", aid, {**pose, "source": base})
        assert render.call_args.kwargs["first_frame"] == original
        assert "冬装" in render.call_args.args[0]["prompt"]
        current = response["state"]["projects"][0]
        candidate = current["assets"]["characters"][0]["referenceViews"][0]["pending"]
        assert current["assets"]["characters"][0]["imageUrl"] == base
        assert current["shots"][0]["referencePlan"][0]["url"] == ""
        with pytest.raises(AppError, match="版本"):
            await act(
                "updateAsset",
                "characters",
                aid,
                {"reviewView": {**pose, "url": base, "decision": "采用"}},
            )
        await act(
            "updateAsset",
            "characters",
            aid,
            {"reviewView": {**pose, "url": candidate, "decision": "采用"}},
        )
        state = await svc.upload(
            "local",
            "reference",
            "细节.png",
            uploaded,
            asset_type="props",
            view_asset_id=prop_id,
            **detail,
        )
        url = state["uploads"][-1]["url"]
        result = await act(
            "updateAsset",
            "props",
            prop_id,
            {"reviewView": {**detail, "url": url, "decision": "采用"}},
        )
        current = result["state"]["projects"][0]
        plan = current["shots"][0]["referencePlan"]
        assert [v["url"] for v in plan] == [candidate, url]
        assert all(v["status"] == "已确认" for v in plan)
        assert {"look": "冬装", "view": "侧面"} in asset_catalog(current)[0]["availableViews"]
        await act("submitTasks", [sid])
        for _ in range(12):
            await act("tick")
            if render.call_count > 1:
                break
        request = render.call_args.args[0]
        assert request["anchor_media_ids"] == [svc._media_id(candidate), svc._media_id(url)]
        assert (
            render.call_args.kwargs["first_frame"]
            == svc.media_store.path_for_url("local", candidate).read_bytes()
        )
        assert request["first_frame_asset_id"] == svc._media_id(candidate)
        assert "侧面" in request["prompt"] and "刻度" in request["prompt"]
        copy = (await act("copyProject", pid))["state"]["projects"][-1]
        assert copy["shots"][0]["referencePlan"][0]["url"] == candidate
        assert copy["shots"][0]["referenceNeeds"][0]["assetId"] != aid
        await svc.import_doc("local", await svc.export_doc("local"))
        assert svc._media_id(url) in svc._live_asset_ids(await svc.state("local"))
        await svc.delete_upload("local", state["uploads"][-1]["id"])
        current = (await svc.state("local"))["projects"][0]
        assert current["assets"]["props"][0]["referenceViews"] == []
    finally:
        svc.store.close()


@pytest.mark.parametrize("explicit_limit", [False, True])
async def test_raw_reference_upload_has_media_limit_and_respects_explicit_configuration(
    tmp_path, explicit_limit
):
    options = {"request_bytes": 65536} if explicit_limit else {}
    app = create_app(
        Settings(
            _env_file=None,
            data_dir=tmp_path,
            drama_provider="mock",
            drama_autopump=False,
            **options,
        )
    )
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://localhost") as http,
    ):
        root = "/api/v1/drama"
        limits = (await http.get(root + "/config")).json()["upload_limits"]
        assert limits["bgm"]["max_bytes"] == (65536 if explicit_limit else 20 * 1024 * 1024)
        assert limits["reference"]["max_bytes"] == (65536 if explicit_limit else 8 * 1024 * 1024)
        state = (await http.get(root + "/state")).json()
        asset = state["projects"][0]["assets"]["props"][0]
        image = sample_image_bytes("俯视", width=96, height=128) + b" " * 65536
        query = {
            "kind": "reference",
            "name": "俯视.png",
            "asset_type": "props",
            "view_asset_id": asset["id"],
            "view": "俯视",
        }
        response = await http.post(root + "/uploads", params=query, content=image)
        assert response.status_code == (413 if explicit_limit else 200), response.text
        if not explicit_limit:
            card = response.json()["projects"][0]["assets"]["props"][0]
            assert card["referenceViews"][0]["pending"] and card["imageUrl"] == asset["imageUrl"]
        assert (await http.post(root + "/action", content=image)).status_code == 413
