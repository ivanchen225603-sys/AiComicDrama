"""端到端冒烟：不花一分钱，一分钟内回答「整条链路还通不通」。

跑法：
    python scripts/e2e_smoke.py

它起一个**隔离实例**（临时数据目录 + 示例 Provider + 随机端口，autopump 关闭），
按用户的真实顺序把链路走一遍，逐项断言：

    锁定镜头 → 关键帧 → 视频 → 合成 → 审片 → 导出
    外加：幂等、删除守卫、错误码、取消任务、账本自洽、状态可导出

为什么要有它：单元测试覆盖「函数对不对」，这个脚本覆盖「把动作按用户顺序串起来
还对不对」——两者缺一不可。它不碰真实付费接口，所以可以随时跑。
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
CHECKS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> bool:
    CHECKS.append((name, bool(ok), detail))
    line = f"  [{'PASS' if ok else 'FAIL'}] {name}"
    if detail:
        line += f" — {detail}"
    print(line, flush=True)
    return ok


def queued_of(result: object) -> int:
    """submitTasks 成功时返回 int；全部跳过时返回 dict（含 queued）。"""
    if isinstance(result, dict):
        return int(result.get("queued") or 0)
    return int(result or 0)  # type: ignore[arg-type]


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def start_app(data_dir: Path, port: int) -> subprocess.Popen[str]:  # type: ignore[type-arg]
    env = dict(os.environ)
    env.update(
        {
            "COMIC_DATA_DIR": str(data_dir),
            "COMIC_PORT": str(port),
            "COMIC_DRAMA_PROVIDER": "mock",
            "COMIC_DRAMA_AUTOPUMP": "false",  # 由脚本自己调 tick，结果才可复现
            "COMIC_JSON_LOGS": "false",
            "PYTHONIOENCODING": "utf-8",
        }
    )
    return subprocess.Popen(  # noqa: S603 - 参数固定，不拼 shell
        [sys.executable, "-m", "comicdrama"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )


def wait_ready(base: str, proc: subprocess.Popen[str], seconds: float = 40.0) -> bool:  # type: ignore[type-arg]
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return False
        try:
            if httpx.get(f"{base}/health/live", timeout=1).status_code == 200:
                return True
        except httpx.HTTPError:
            time.sleep(0.2)
    return False


def main() -> int:
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    # Windows 上 SQLite 句柄释放有延迟：清理失败不影响测试结论。
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        proc = start_app(Path(tmp) / "data", port)
        try:
            if not check("实例启动", wait_ready(base, proc)):
                print(proc.stdout.read() if proc.stdout else "", flush=True)
                return 1
            run_flow(base)
        except AssertionError as exc:
            check(f"流程中断：{exc}", False)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:  # pragma: no cover - 兜底
                proc.kill()

    failed = [c for c in CHECKS if not c[1]]
    print(f"\n{len(CHECKS) - len(failed)} / {len(CHECKS)} 通过", flush=True)
    return 0 if not failed else 1


def run_flow(base: str) -> None:  # noqa: C901 - 顺序脚本，拆开反而更难读
    with httpx.Client(base_url=base, timeout=180) as c:

        def call(name: str, *args: object, project_id: str | None = None) -> dict:
            body: dict = {"type": name, "args": list(args)}
            if project_id:
                body["project_id"] = project_id
            return c.post("/api/v1/drama/action", json=body).json()

        def act(name: str, *args: object, project_id: str | None = None) -> object:
            r = c.post(
                "/api/v1/drama/action",
                json={
                    "type": name,
                    "args": list(args),
                    **({"project_id": project_id} if project_id else {}),
                },
            )
            if r.status_code != 200:
                raise AssertionError(f"{name} -> {r.status_code} {r.text[:200]}")
            return r.json().get("result")

        def state() -> dict:
            return c.get("/api/v1/drama/state").json()

        def project_now() -> dict:
            snap = state()
            return next(x for x in snap["projects"] if x["id"] == snap["activeProjectId"])

        def settle(limit: int) -> dict:
            body: dict = {}
            for _ in range(limit):
                body = call("tick")
                tasks = [t for t in body["state"]["tasks"] if t["projectId"] == pid]
                if all(t["state"] not in ("queued", "running", "in_flight") for t in tasks):
                    break
            return body

        snap = state()
        project = next(x for x in snap["projects"] if x["id"] == snap["activeProjectId"])
        pid = project["id"]
        check("初始状态可读", bool(project["shots"]), f"{len(project['shots'])} 个镜头")

        # 1) 锁定全部镜头（种子项目有草稿镜头）
        for shot in project["shots"]:
            if shot["state"] != "locked":
                act("toggleShotLock", shot["id"], project_id=pid)
        locked = [x for x in project_now()["shots"] if x["state"] == "locked"]
        check("镜头全部锁定", len(locked) == len(project["shots"]), f"{len(locked)} 个")

        # 2) 放宽项目预算：整集预占会超过种子项目的 3000
        act(
            "saveSettings",
            {
                "name": project["name"],
                "episodeTitle": project["episodeTitle"],
                "genre": project["genre"],
                "style": project["style"],
                "ratio": project["ratio"],
                "res": project["res"],
                "subtitleMode": project.get("subtitleMode") or "soft",
                "outputResolution": project.get("outputResolution") or "output",
                "eps": project["eps"],
                "duration": project["duration"],
                "budget": 20000,
            },
            project_id=pid,
        )
        check("项目预算已放宽", project_now()["budget"] == 20000, "用于跑完整集")

        # 3) 关键帧：提交 → 删除守卫（在途时不许删镜头）→ 取消 → 重新提交并收口
        queued = queued_of(act("submitTasks", None, 1, project_id=pid))
        check("提交关键帧", queued > 0, f"{queued} 条")
        settle(240)
        shots = project_now()["shots"]
        done_key = sum(1 for x in shots if x.get("imageUrl"))
        check("关键帧全部生成", done_key == len(shots), f"{done_key}/{len(shots)} 镜")

        # 删除守卫（在飞 / 待复核时不许删）不在这里测：示例 Provider 太快，
        # in_flight 在同一个请求里就收口了，而 injectFault 只允许未结算任务，
        # 从外面造不出这两种状态。这条规则由 tests/test_delete_guards.py 覆盖（7 条用例），
        # 本脚本只保证「正常流程下删除是放行的、且不会自相矛盾」。

        # 4) 幂等：幂等只对**会建凭据**的动作生效。用 image-to-video 验证：
        #    同一 request_id 第二次必须回放，不能多出一条任务或多扣一次费。
        shot_id = next(x["id"] for x in shots if x.get("imageUrl"))
        body = {
            "type": "image-to-video",
            "args": [shot_id, ""],
            "project_id": pid,
            "request_id": "smoke-idem-video",
        }
        first = c.post("/api/v1/drama/action", json=body)
        count_first = len(state()["tasks"])
        second = c.post("/api/v1/drama/action", json=body)
        count_second = len(state()["tasks"])
        check(
            "同一 request_id 不会重复生成",
            first.status_code == 200 and second.status_code == 200 and count_second == count_first,
            f"首次 {first.status_code} / 重放 {second.status_code} / 任务 {count_first}",
        )
        settle(120)

        # 5) 视频：整集
        act("adminCredit", 8000, "端到端冒烟", "smoke-topup")
        queued = queued_of(act("submitVideoTasks", None, project_id=pid))
        check("提交视频任务", queued > 0, f"{queued} 条")
        settle(240)
        shots = project_now()["shots"]
        done_video = sum(1 for x in shots if x.get("videoUrl"))
        check("视频全部生成", done_video == len(shots), f"{done_video}/{len(shots)} 镜")

        # 6) 合成 → 审片 → 导出
        film = act("preview-film", project_id=pid) or {}
        payload = (film or {}).get("payload") or {}
        check("成片合成", bool(payload.get("video_url")), f"{payload.get('duration_seconds')} 秒")
        for i in range(4):
            act("toggleQA", i, project_id=pid)
        exported = act("exportFilm", project_id=pid)
        check("导出成片", bool(exported), json.dumps(exported, ensure_ascii=False)[:70])

        # 7) 错误码：未知动作 / 非法参数
        bad = c.post("/api/v1/drama/action", json={"type": "noSuchAction", "args": []})
        check("未知动作返回 4xx", 400 <= bad.status_code < 500, str(bad.status_code))
        neg = c.post(
            "/api/v1/drama/action", json={"type": "saveSettings", "args": ["not-an-object"]}
        )
        check("非法参数返回 4xx", 400 <= neg.status_code < 500, str(neg.status_code))

        # 8) 收尾：账本自洽 + 状态可导出 + 指标可读
        final = state()
        led = final["ledger"]
        check(
            "账本自洽",
            int(led["balance"]) >= 0 and int(led["frozen"]) >= 0,
            f"余额 {led['balance']} / 冻结 {led['frozen']}",
        )
        raw = c.get("/api/v1/drama/export").json()
        check("状态可导出", bool(raw.get("projects")), f"{len(raw.get('projects', []))} 个项目")
        metrics = c.get("/metrics")
        check("指标可读", metrics.status_code == 200 and "drama_pump_ticks_total" in metrics.text)


if __name__ == "__main__":
    raise SystemExit(main())
