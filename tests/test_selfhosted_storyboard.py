import io
import json
import urllib.error
from pathlib import Path
from unittest.mock import Mock

import pytest

from comicdrama.app import _build_service
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.providers.remote import RemoteDramaProvider
from comicdrama.providers.structured import answer_content
from comicdrama.sample_media import sample_image_bytes
from comicdrama.service import DramaService


@pytest.fixture
def svc(tmp_path):
    service = DramaService(tmp_path / "test.sqlite", admins=frozenset({"local"}), autopump=False)
    service.store.install()
    service.credentials.save(
        "local", {"llm_base_url": "http://llm.test/v1", "llm_model": "r1", "llm_api_key": "test"}
    )
    yield service
    service.store.close()


def envelope(content):
    return io.BytesIO(
        json.dumps(
            {"choices": [{"message": {"content": content, "reasoning_content": "ignored"}}]}
        ).encode()
    )


def test_opening_repairs_invalid_json_and_coerces_layers(svc, monkeypatch):
    data = {
        "layers": {"logline": "雨夜", "outline": ["开门", "收信"], "body": [{"林砚": "你来了"}]}
    }
    responses = [
        envelope("分析</THINK>invalid"),
        envelope(
            "<THINK>一<think>二</think>三</think>\n"
            + chr(96) * 3
            + "JSON\n"
            + json.dumps(data)
            + "\n"
            + chr(96) * 3
        ),
    ]
    network = Mock(side_effect=responses)
    monkeypatch.setattr("urllib.request.urlopen", network)
    result = svc.provider_for("local").creative_start("idea", "来信", owner="local")
    assert result["payload"]["layers"] == {
        "logline": "雨夜",
        "outline": "开门\n收信",
        "body": "林砚：你来了",
    }
    assert network.call_count == 2
    assert "校验" in json.loads(network.call_args.args[0].data)["messages"][0]["content"]
    assert answer_content("<think>没有结束") == ""
    assert answer_content("推理</think>正文") == "正文"


def test_opening_retries_bad_schema_once_and_skips_transport_retry(svc, monkeypatch):
    provider = svc.provider_for("local")
    replies = Mock(side_effect=lambda *a, **kw: envelope('{"layers":{"logline":false,"body":42}}'))
    monkeypatch.setattr("urllib.request.urlopen", replies)
    with pytest.raises(AppError, match="非空文本"):
        provider.creative_start("idea", "雨夜", owner="local")
    assert replies.call_count == 2
    replies.reset_mock()
    replies.side_effect = urllib.error.URLError("offline")
    with pytest.raises(AppError, match="LLM request failed"):
        provider.creative_start("idea", "雨夜", owner="local")
    assert replies.call_count == 1


@pytest.mark.parametrize("count", [6, 8])
async def test_generated_refs_reach_media_provider_as_real_anchor_bytes(svc, monkeypatch, count):
    doc = await svc.export_doc("local")
    p = doc["projects"][0]
    p["shots"] = []
    p["timeline"]["order"] = []
    actors = p["assets"]["characters"][:2]
    scene = p["assets"]["scenes"][0]
    frames = {}
    for a in [*actors, scene]:
        frames[a["id"]] = sample_image_bytes(a["id"], width=96, height=128)
        a["imageUrl"] = svc.media_store.store("local", "image", frames[a["id"]])["url"]
    await svc.import_doc("local", doc)

    def reply(request, timeout):
        args = json.loads(request.data)["messages"]
        submitted = json.loads(args[-1]["content"])
        assert {"id": scene["id"], "ref": "@场景:" + scene["name"]} in submitted["asset_catalog"]
        assert submitted["shot_count"] == count
        refs = [[scene["id"], actors[i % 2]["id"]] for i in range(count)]
        if "上次输出" not in args[0]["content"]:
            refs[-1] = ["不存在的角色"]
        return envelope(
            json.dumps(
                {
                    "shots": [
                        {"dur": "5秒", "desc": "交信", "prompt": ["雨夜", "码头"], "refs": r}
                        for r in refs
                    ]
                }
            )
        )

    http = Mock(side_effect=reply)
    monkeypatch.setattr("urllib.request.urlopen", http)
    await svc.action(
        "local", "resplit-shots-v2", [{"shot_count": count, "total_seconds": count * 5}], None, None
    )
    assert http.call_count == 2
    state = await svc.state("local")
    assert state["charges"][-1]["sourceProvider"] == "remote"
    p = state["projects"][0]
    assert len(p["shots"]) == count
    await svc.action("local", "adminCredit", [5000, "分镜验证", "storyboard-test"], None, None)
    media = svc.provider_for("local").media
    capture = Mock(
        return_value={
            "provider": "mock",
            "kind": "image-to-video",
            "label": "test",
            "payload": {"assets": []},
            "note": "",
        }
    )
    monkeypatch.setattr(media, "image_to_video", capture)
    for i, shot in enumerate(p["shots"]):
        actor = actors[i % 2]
        assert shot["refs"] == ["@场景:" + scene["name"], "@角色:" + actor["name"]]
        await svc.action("local", "image-to-video", [shot["id"]], None, None)
        req = capture.call_args.args[0]
        assert req["anchor_asset_id"] == actor["id"]
        assert req["anchor_media_ids"] == [svc._media_id(a["imageUrl"]) for a in (actor, scene)]
        assert capture.call_args.kwargs["first_frame"] == frames[actor["id"]]
    assert (await svc.state("local"))["charges"][-1]["sourceProvider"] == "mock"


@pytest.mark.parametrize("entry", [{"dur": "abc"}, {"refs": ["r"]}, {"refs": ["r", "s", "ghost"]}])
def test_invalid_storyboard_fails_without_partial_result(svc, entry, monkeypatch):
    real = svc.provider_for("local").text
    chat = Mock(
        return_value={
            "shots": [{"dur": 5, "prompt": "信", "desc": "近景", "refs": ["r", "s"]} | entry]
        }
    )
    monkeypatch.setattr(real, "_chat", chat)
    request = {"asset_catalog": [{"id": "r", "ref": "@角色:甲"}, {"id": "s", "ref": "@场景:邮局"}]}
    with pytest.raises(AppError) as err:
        real.resplit_shots(request, owner="local")
    assert err.value.code == "drama_llm_payload" and chat.call_count == 2


def test_text_only_deployment_accepts_empty_liblib_settings(tmp_path: Path):
    cfg = Settings(
        _env_file=None,
        data_dir=tmp_path,
        drama_provider="selfhosted",
        drama_llm_base_url="http://localhost/v1",
        drama_llm_model="r1",
        drama_t2i_official_template_uuid="",
    )
    svc = _build_service(cfg, frozenset())
    assert isinstance(svc.provider.text, RemoteDramaProvider)
    assert svc.provider.channels["keyframe"] == "mock"
    assert svc.provider.channels["text"] == "llm"


@pytest.mark.parametrize("constraints", [{"shot_count": 6}, {"total_seconds": 30}])
def test_storyboard_rejects_wrong_length(svc, monkeypatch, constraints):
    real = svc.provider_for("local").text
    reply = Mock(return_value={"shots": [{"desc": "门前", "prompt": "雨", "dur": 5}]})
    monkeypatch.setattr(real, "_chat", reply)
    with pytest.raises(AppError) as exc:
        real.resplit_shots(constraints, owner="local")
    assert exc.value.code == "drama_llm_payload" and reply.call_count == 2


@pytest.mark.parametrize(
    ("options", "expected"),
    [({}, [3] * 10), ({"shot_seconds": 5}, [5] * 6), ({"total_seconds": 8}, [3, 3, 2])],
)
def test_deepseek_balances_short_shots_and_retries_per_shot_duration(
    svc, monkeypatch, options, expected
):
    provider = svc.provider_for("local").text
    attempts = []

    def reply(system, user, keys):
        assert "漫剧轻动态约束" in system and "特写与人物近景" in system
        assert json.loads(user)["durations"] == expected
        durations = list(expected)
        if not attempts:
            durations[0] += 1
            durations[1] -= 1
        attempts.append(durations)
        return {"shots": [{"desc": "雨夜", "prompt": "缓推", "dur": n} for n in durations]}

    monkeypatch.setattr(provider, "_chat", reply)
    result = provider.resplit_shots(options, owner="local")
    assert [s["dur"] for s in result["payload"]["shots"]] == expected and len(attempts) == 2
