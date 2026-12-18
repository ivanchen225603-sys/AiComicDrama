import asyncio
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient

from comicdrama.app import create_app
from comicdrama.config import Settings
from comicdrama.errors import AppError
from comicdrama.sample_media import sample_image_bytes
from comicdrama.service import DramaService
from comicdrama.shot_review import (
    continuity_notes,
    record_take,
    revision_prompt,
    validate_stats,
    video_review_ready,
)


@pytest.fixture
def service(tmp_path):
    svc = DramaService(tmp_path / "drama.sqlite", admins=frozenset({"local"}), autopump=False)
    svc.store.install()
    yield svc
    svc.store.close()


def test_continuity_offscreen_and_transitions():
    board = json.loads(
        (Path(__file__).parents[1] / "scripts/storyboards/fog-harbor-10x3.json").read_text(
            encoding="utf8"
        )
    )
    shots = board["shots"]
    assert continuity_notes(shots) == []
    shots[8]["propBeats"][1]["change"] = ""
    assert "第 8 → 9 镜，旧信封" in continuity_notes(shots)[0]


async def test_review_survives_reload_but_does_not_follow_new_image(service):
    doc = await service.export_doc("local")
    project = doc["projects"][0]
    shot = project["shots"][0]
    version = "/api/v1/drama/assets/1234567890abcdef"
    shot.update(imageUrl=version, videoUrl=version, dur=5)
    await service.import_doc("local", doc)

    async def act(name, *args):
        return await service.action("local", name, list(args), project["id"], None)

    review = {
        "kind": "image",
        "version": version,
        "decision": "道具要改",
        "fix": "伞尖朝下",
        "keep": "保留风衣",
    }
    await act("reviewShotTake", shot["id"], review)
    state = await service.export_doc("local")
    current = state["projects"][0]["shots"][0]
    assert current["takeReviews"][-1]["version"] == version
    assert "保留风衣" in revision_prompt(current, "image", version, "码头")
    assert revision_prompt(current, "video", version, "固定") == "固定"
    with pytest.raises(AppError, match="版本"):
        await act("reviewShotTake", shot["id"], dict(review, version="old"))
    await act("reviewShotTake", shot["id"], dict(review, kind="video", at=4.5))
    await act("updateShot", shot["id"], {"dur": 3})
    doc = await service.export_doc("local")
    assert doc["projects"][0]["shots"][0]["takeReviews"][-1]["duration"] == 5
    await service.import_doc("local", doc)
    await act("reviewShotTake", shot["id"], dict(review, kind="video", at=4.5, keep="保留光线"))
    provider = SimpleNamespace(active_video_profile="wan22_14b_fp8")
    assert not video_review_ready(provider, current, version)
    await act("reviewShotTake", shot["id"], dict(review, decision="通过"))
    current = (await service.export_doc("local"))["projects"][0]["shots"][0]
    assert video_review_ready(provider, current, version)
    assert not video_review_ready(provider, current, "other")


def test_costs_separate_unknown_execution_time_and_retries():
    shot = {}
    payload = {
        "prompt_id": "a",
        "video_url": "asset1",
        "execution_seconds": 0,
        "elapsed_seconds": 2,
        "seed": 0,
    }
    record_take(shot, "video", payload)
    record_take(shot, "video", payload)
    record_take(
        shot, "video", dict(payload, prompt_id="b", video_url="asset2", execution_seconds=None)
    )
    stats = shot["renderStats"]["video"]
    assert (
        stats["count"] == 2
        and stats["execution_seconds_count"] == 1
        and stats["elapsed_seconds"] == 4
    )
    assert stats["takes"][0]["seed"] == 0
    validate_stats(shot["renderStats"])
    with pytest.raises(ValueError):
        validate_stats({"video": {"count": "2"}})


@pytest.mark.needs_ffmpeg
async def test_animatic_endpoint_uses_reviewed_stills_and_timeline(tmp_path):
    app = create_app(
        Settings(_env_file=None, data_dir=tmp_path, drama_provider="mock", drama_autopump=False)
    )
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://localhost") as http,
    ):
        base = "/api/v1/drama"
        doc = (await http.get(base + "/export")).json()
        p = doc["projects"][0]
        p["shots"] = p["shots"][:2]
        for idx, s in enumerate(p["shots"]):
            data = sample_image_bytes(str(idx), width=120, height=160)
            s.update(
                imageUrl=app.state.drama.media_store.store("local", "image", data)["url"],
                dur=idx + 1,
                line="雾港来信",
            )
        p["timeline"]["order"] = [s["id"] for s in reversed(p["shots"])]
        assert (await http.post(base + "/import", json={"doc": doc})).is_success
        assert (await http.post(base + "/projects/missing/animatic")).status_code == 404
        result = await http.post(base + "/projects/" + p["id"] + "/animatic")
        assert result.is_success, result.text
        packet = result.json()
        assert packet["seconds"] == 3 and packet["count"] == 2
        clip = tmp_path / "preview.mp4"
        clip.write_bytes((await http.get(packet["url"])).content)
        meta = json.loads(
            await asyncio.to_thread(
                subprocess.check_output,
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "stream=nb_frames,width,height",
                    "-of",
                    "json",
                    str(clip),
                ],
            )
        )
        assert int(meta["streams"][0]["nb_frames"]) == 72


def test_candidate_comparison_requires_the_same_frame_motion_and_seed(tmp_path):
    from scripts.review_fog_harbor import candidate_history
    from scripts.sample_review import archive_video

    source = tmp_path / "candidate.mp4"
    source.write_bytes(b"5b")
    run = {
        "shot": 5,
        "first_frame_sha256": "first",
        "motion_sha256": "move",
        "seed": 0,
        "video_profile": "wan22_5b",
        "video_sha256": archive_video(tmp_path, source),
    }
    next_source = tmp_path / "another.mp4"
    next_source.write_bytes(b"14b")
    other = dict(
        run, video_profile="wan22_14b_fp8", video_sha256=archive_video(tmp_path, next_source)
    )
    folder = tmp_path / "review"
    assert "对照同一首帧" in candidate_history([run, other], folder)
    for key, value in [("first_frame_sha256", "other"), ("motion_sha256", "new"), ("seed", 1)]:
        assert "对照同一首帧" not in candidate_history([run, dict(other, **{key: value})], folder)


def test_recovered_take_from_old_frame_waits_for_editor_even_with_empty_timeline():
    from comicdrama.video_takes import add_take, decide_take, validate_takes

    old_frame = "/api/v1/drama/assets/1111111111111111"
    video = "/api/v1/drama/assets/2222222222222222"
    shot = {"videoUrl": ""}
    payload = {
        "video_url": video,
        "videoInput": {"currentFrame": old_frame, "frame": old_frame, "seed": "0"},
    }
    assert not add_take(shot, payload, "wan22_5b")
    choice = {"action": "adopt", "url": video, "current": "", "reason": "已核对道具"}
    with pytest.raises(AppError, match="核对"):
        decide_take(shot, choice)
    assert decide_take(shot, dict(choice, acknowledgeFrame="")) == video
    assert decide_take(shot, dict(choice, action="undo", current=video, url="")) == ""
    validate_takes(shot)


def test_preview_take_stays_candidate_and_flags_adopted_shot():
    from comicdrama.video_takes import (
        add_take,
        decide_take,
        is_preview_take,
        shot_uses_preview_video,
    )

    preview_url = "/api/v1/drama/assets/3333333333333333"
    final_url = "/api/v1/drama/assets/4444444444444444"
    shot: dict[str, object] = {"videoUrl": "", "imageUrl": "/api/v1/drama/assets/1111111111111111"}
    preview_payload = {
        "video_url": preview_url,
        "quality": "preview",
        "videoInput": {"currentFrame": shot["imageUrl"], "frame": shot["imageUrl"], "seed": "1"},
    }
    assert not add_take(shot, preview_payload, "comfyui")
    assert shot["videoUrl"] == ""
    assert len(shot["videoTakes"]) == 1
    assert is_preview_take(shot["videoTakes"][0])
    assert not shot_uses_preview_video(shot)

    assert (
        decide_take(
            shot, {"action": "adopt", "url": preview_url, "current": "", "reason": "先看动态"}
        )
        == preview_url
    )
    assert shot_uses_preview_video(shot)

    # 已有视频时不覆盖；手动采用正式版后不再视为仅预览。
    assert not add_take(
        shot,
        {
            "video_url": final_url,
            "videoInput": {
                "currentFrame": shot["imageUrl"],
                "frame": shot["imageUrl"],
                "seed": "2",
            },
        },
        "comfyui",
    )
    assert (
        decide_take(
            shot,
            {
                "action": "adopt",
                "url": final_url,
                "current": preview_url,
                "reason": "换正式渲染版本",
            },
        )
        == final_url
    )
    assert not shot_uses_preview_video(shot)


def test_decide_take_allows_empty_reason_with_defaults():
    from comicdrama.errors import AppError
    from comicdrama.video_takes import decide_take

    url_a = "/api/v1/drama/assets/5555555555555555"
    url_b = "/api/v1/drama/assets/6666666666666666"
    shot: dict[str, object] = {
        "videoUrl": "",
        "videoTakes": [{"url": url_a}, {"url": url_b}],
    }
    assert (
        decide_take(shot, {"action": "adopt", "url": url_a, "current": "", "reason": ""}) == url_a
    )
    assert shot["videoSelections"][-1]["reason"] == "采用此版"
    assert (
        decide_take(
            shot,
            {"action": "reject", "url": url_b, "current": url_a, "issue": "运镜", "reason": "   "},
        )
        == url_a
    )
    assert shot["videoSelections"][-1]["reason"] == "运镜"
    assert decide_take(shot, {"action": "undo", "url": "", "current": url_a, "reason": ""}) == ""
    assert shot["videoSelections"][-1]["reason"] == "撤回上次采用"
    with pytest.raises(AppError, match="600"):
        decide_take(shot, {"action": "adopt", "url": url_a, "current": "", "reason": "x" * 601})
