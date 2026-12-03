"""真实付费冒烟：一条视频，约 250 积分。默认**不跑**，必须显式确认。

用法（对着已经在跑的真实实例）：

    # 1) 先看它会花多少、会做什么（不花钱）
    python scripts/e2e_real_video.py --shot S2-local

    # 2) 真的跑（两道门：命令行 --yes + 环境变量 COMIC_SPEND_OK=1）
    $env:COMIC_SPEND_OK = "1"; python scripts/e2e_real_video.py --shot S2-local --yes

它会做的事：挑一个**有关键帧**的镜头 → 提交图生视频 → 轮询到收口 →
打印上游扣费与余额 → 校验产物可下载。失败不扣费（上游明确拒绝），
所以最坏情况是「0 元换一个错误码」，最好情况是「250 分换一条真视频」。
"""

from __future__ import annotations

import argparse
import os
import sys
import time

import httpx

BASE = "http://127.0.0.1:8001"
SPEND_POINTS = 250


def state(client: httpx.Client) -> dict:
    return client.get("/api/v1/drama/state", timeout=60).json()


def active_project(snap: dict) -> dict:
    return next(p for p in snap["projects"] if p["id"] == snap["activeProjectId"])


def main() -> int:
    parser = argparse.ArgumentParser(description="真实付费冒烟（默认 dry-run）")
    parser.add_argument("--shot", default="", help="镜头 id；留空则自动挑第一个有关键帧的")
    parser.add_argument("--yes", action="store_true", help="真的花积分执行")
    parser.add_argument("--timeout", type=float, help="覆盖默认 HTTP 等待上限（秒）")
    args = parser.parse_args()

    with httpx.Client(base_url=BASE, timeout=120) as client:
        config = client.get("/api/v1/drama/config").json()
        video_timeout = config.get("comfyui_video_timeout_seconds")
        timeout = (
            args.timeout
            if args.timeout is not None
            else (video_timeout + 60 if video_timeout else 900.0)
        )
        if config.get("offline") is not False:
            print("当前是示例模式，没有真实通道可测。先在「模型设置」里填 Liblib 密钥。")
            return 2
        snapshot = state(client)
        project = active_project(snapshot)
        shots = project["shots"]
        ready = [s for s in shots if s.get("imageUrl")]
        if not ready:
            print("没有带关键帧的镜头：先跑一次关键帧。")
            return 2
        shot = next((s for s in shots if s["id"] == args.shot), ready[0])
        if not shot.get("imageUrl"):
            print(f"镜头 {shot['id']} 还没有关键帧，不能做图生视频。")
            return 2

        print(
            f"目标：{project['name']} / 镜头 {shot['id']}（{shot.get('size')} {shot.get('dur')}s）"
        )
        print(f"预计花费：约 {SPEND_POINTS} 积分（失败不扣费）")
        print(f"上游余额：{config.get('upstream_balance') or '未知'}")

        if not args.yes:
            print("\n这是 dry-run。确认要花钱请加 --yes 并设置 COMIC_SPEND_OK=1。")
            return 0
        if os.environ.get("COMIC_SPEND_OK") != "1":
            print("\n缺少 COMIC_SPEND_OK=1：这道门是防止误触把积分花掉。")
            return 2

        started = time.time()
        response = client.post(
            "/api/v1/drama/action",
            json={
                "type": "image-to-video",
                "args": [shot["id"], shot.get("imageUrl") or ""],
                "project_id": project["id"],
            },
            timeout=timeout,
        )
        print(f"提交：HTTP {response.status_code}，耗时 {time.time() - started:.1f}s")
        if response.status_code != 200:
            body = response.json()
            print(f"失败：{body.get('error')} — {str(body.get('message'))[:300]}")
            print("（明确拒绝不扣费；如果提示结果未知，请到「积分与账单」确认这笔凭据。）")
            return 1

        final = active_project(state(client))
        target = next(s for s in final["shots"] if s["id"] == shot["id"])
        charge = next(
            (c for c in reversed(state(client)["charges"]) if c.get("action") == "image-to-video"),
            {},
        )
        points = charge.get("upstreamPoints")
        balance = charge.get("upstreamBalance")
        print(
            f"上游扣费：{points if points is not None else '未回报'} 积分，余额 {balance or '未知'}"
        )
        if not target.get("videoUrl"):
            print("没有拿到视频地址：请检查任务页的错误信息。")
            return 1
        media = client.get(target["videoUrl"], timeout=120)
        ok = media.status_code == 200 and media.headers.get("content-type", "").startswith("video/")
        print(
            f"产物：{target['videoUrl']} -> {media.status_code} {media.headers.get('content-type')} "
            f"{len(media.content)} bytes"
        )
        print("结果：" + ("通过" if ok else "失败"))
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
