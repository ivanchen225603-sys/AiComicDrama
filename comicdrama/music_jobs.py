"""Durable ACE-Step jobs. Network calls run outside the database transaction."""

from __future__ import annotations

import logging
import sqlite3
import time
import uuid
from typing import TYPE_CHECKING, Any

from .errors import AppError

if TYPE_CHECKING:
    from .media_store import DramaMediaStore
    from .providers.acestep import AceStepProvider
    from .store import DramaStore

logger = logging.getLogger(__name__)
MUSIC_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS drama_music_jobs (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, project_id TEXT NOT NULL, request_id TEXT NOT NULL,
    source TEXT NOT NULL, status TEXT NOT NULL, prompt TEXT NOT NULL, duration INTEGER NOT NULL,
    name TEXT NOT NULL, upstream_id TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '', created REAL NOT NULL, updated REAL NOT NULL,
    next_poll REAL NOT NULL, deadline REAL NOT NULL, UNIQUE(owner,project_id,request_id))""",
    "CREATE INDEX IF NOT EXISTS drama_music_due ON drama_music_jobs(status,next_poll)",
    """CREATE TABLE IF NOT EXISTS drama_music_requests (
    owner TEXT NOT NULL, project_id TEXT NOT NULL, request_id TEXT NOT NULL, job_id TEXT NOT NULL,
    PRIMARY KEY(owner,project_id,request_id))""",
    """CREATE TRIGGER IF NOT EXISTS drama_music_forget_requests AFTER DELETE ON drama_music_jobs
    BEGIN DELETE FROM drama_music_requests WHERE job_id=OLD.id; END""",
)
PUBLIC = (
    "id, project_id AS projectId, status, prompt, duration, name, upstream_id AS upstreamTaskId, "
    "url, message, created AS createdAt, updated AS updatedAt"
)


def music_rows(db: sqlite3.Connection, owner: str) -> list[dict[str, Any]]:
    return [
        dict(row)
        for row in db.execute(
            f"SELECT {PUBLIC} FROM drama_music_jobs WHERE owner=? ORDER BY created DESC", (owner,)
        )
    ]


def project_score(project: dict[str, Any], direction: str) -> tuple[str, int]:
    story = project.get("script", {}).get("layers", {})
    context = str(story.get("logline") or story.get("outline") or story.get("body") or "").strip()
    seconds = sum(int(s.get("dur") or 0) for s in project.get("shots", []))
    duration = max(10, min(600, seconds or int(project.get("duration") or 30)))
    request = direction.strip()
    if len(request) > 240:
        raise AppError("music_direction", "请将配乐要求控制在 240 字以内", 400)
    if not request:
        if any(term in context for term in ("婚礼", "新郎", "新娘")):
            request = "克制温柔的钢琴主题，轻弦乐在中段加入，放慢收束，为片尾留白。"
        elif any(term in (project.get("genre") or "") for term in ("悬疑", "惊悚", "犯罪")):
            request = "稀疏低音弦乐、轻脉冲，逐步增加张力，转折处留出停顿。"
        else:
            request = "为故事建立简短的乐器主题，随情节逐步展开，尾声自然淡出。"
    title = str(project.get("name") or "短片")[:48]
    genre = str(project.get("genre") or "")[:24]
    prompt = f"Instrumental film score, no vocals. 《{title}》 {genre}。{request}"
    if context:
        prompt += " 故事背景：" + " ".join(context.split())[:130]
    return prompt[:512], duration


class MusicJobs:
    def __init__(self, store: DramaStore, media: DramaMediaStore) -> None:
        self.store = store
        self.media = media
        self.provider: AceStepProvider | None = None

    def queue(
        self,
        db: sqlite3.Connection,
        owner: str,
        project: dict[str, Any],
        request_id: str,
        direction: str,
    ) -> str:
        request_id = request_id.strip()
        if not 1 <= len(request_id) <= 64:
            raise AppError("music_request_id", "缺少有效的配乐请求编号", 400)
        pid = project["id"]
        replay = db.execute(
            "SELECT job_id FROM drama_music_requests WHERE owner=? AND project_id=? AND request_id=?",
            (owner, pid, request_id),
        ).fetchone()
        if replay:
            return str(replay["job_id"])
        known = db.execute(
            "SELECT id FROM drama_music_jobs WHERE owner=? AND project_id=? AND "
            "(request_id=? OR status IN ('queued','submitting','running','unknown')) "
            "ORDER BY (request_id=?) DESC LIMIT 1",
            (owner, pid, request_id, request_id),
        ).fetchone()
        if known:
            db.execute(
                "INSERT INTO drama_music_requests(owner,project_id,request_id,job_id) VALUES(?,?,?,?)",
                (owner, pid, request_id, known["id"]),
            )
            return str(known["id"])
        if self.provider is None:
            raise AppError(
                "music_unconfigured", "尚未配置 ACE-Step 音乐服务，可以上传背景音乐", 503
            )
        prompt, duration = project_score(project, direction)
        jid, now = uuid.uuid4().hex, time.time()
        db.execute(
            "INSERT INTO drama_music_jobs(id,owner,project_id,request_id,source,status,prompt,"
            "duration,name,created,updated,next_poll,deadline) VALUES(?,?,?,?,?,'queued',?,?,?,?,?,?,?)",
            (
                jid,
                owner,
                pid,
                request_id,
                self.provider.source,
                prompt,
                duration,
                f"{project['name']} · 配乐",
                now,
                now,
                now,
                now + 1800,
            ),
        )
        return jid

    def update(
        self,
        db: sqlite3.Connection,
        owner: str,
        project: dict[str, Any],
        uploads: list[dict[str, Any]],
        jid: str,
        operation: str,
        expected_url: str,
    ) -> bool:
        job = db.execute(
            "SELECT * FROM drama_music_jobs WHERE id=? AND owner=? AND project_id=?",
            (jid, owner, project["id"]),
        ).fetchone()
        if job is None:
            raise AppError("music_missing", "当前项目没有这条配乐任务", 404)
        status = job["status"]
        bgm = project["audio"].setdefault("bgm", {})
        current = bgm.get("url") or ""
        now = time.time()
        if operation == "adopt":
            if status != "ready" or not job["url"]:
                raise AppError("music_not_ready", "这版配乐还不能采用", 409)
            path = self.media.path_for_url(owner, job["url"])
            if path is None:
                raise AppError("music_file_missing", "试听文件已丢失，请重新生成配乐", 410)
            if current == job["url"]:
                return False
            if current != expected_url:
                raise AppError("music_changed", "当前配乐已更改，请刷新后再采用", 409)
            row = next((r for r in uploads if r["kind"] == "bgm" and r["url"] == job["url"]), None)
            if row is None:
                row = {
                    "id": "up-" + uuid.uuid4().hex,
                    "kind": "bgm",
                    "name": job["name"],
                    "url": job["url"],
                    "bytes": path.stat().st_size,
                    "assetType": "",
                    "assetId": "",
                    "createdAt": time.strftime("%m-%d %H:%M", time.localtime(now)),
                }
                uploads.append(row)
            bgm.update(name=job["name"], url=row["url"], uploadId=row["id"])
            return True
        if operation == "dismiss":
            if status == "dismissed":
                return False
            if status in ("submitting", "running") or (job["url"] and current == job["url"]):
                raise AppError("music_in_use", "正在生成或正在使用的配乐不能丢弃", 409)
            db.execute(
                "UPDATE drama_music_jobs SET status='dismissed', message=?,url='',updated=? WHERE id=?",
                ("已放弃这条配乐任务。", now, jid),
            )
        elif operation == "resume":
            if status == "running":
                return False
            if status != "unknown" or not job["upstream_id"]:
                raise AppError("music_no_receipt", "缺少可继续查询的远端任务编号", 409)
            if self.provider is None or self.provider.source != job["source"]:
                raise AppError("music_source_changed", "请恢复原音乐服务地址再查询", 409)
            db.execute(
                "UPDATE drama_music_jobs SET status='running',message=?,updated=?,next_poll=?,deadline=? WHERE id=?",
                ("继续查询原远端任务。", now, now, now + 1800, jid),
            )
        else:
            raise AppError("music_operation", "不支持的配乐操作", 400)
        return False

    def _claim(self, db: sqlite3.Connection, now: float) -> dict[str, Any] | None:
        db.execute(
            "UPDATE drama_music_jobs SET status='unknown',message=?,updated=? "
            "WHERE status='submitting' AND next_poll<=?",
            ("提交中断，尚未收到远端编号，请先核对远端记录。", now, now),
        )
        row = db.execute(
            "SELECT * FROM drama_music_jobs WHERE status IN ('queued','running') "
            "AND next_poll<=? ORDER BY next_poll,created LIMIT 1",
            (now,),
        ).fetchone()
        if not row:
            return None
        status = "submitting" if row["status"] == "queued" else "running"
        db.execute(
            "UPDATE drama_music_jobs SET status=?,next_poll=?,updated=? WHERE id=?",
            (status, now + 120, now, row["id"]),
        )
        return dict(row)

    def _finish(
        self,
        job: dict[str, Any],
        status: str,
        message: str = "",
        upstream: str = "",
        url: str = "",
        delay: int = 4,
    ) -> bool:
        now = time.time()
        return bool(
            self.store.run(
                lambda db: (
                    db.execute(
                        "UPDATE drama_music_jobs SET status=?,message=?,upstream_id=?,url=?,updated=?,next_poll=? "
                        "WHERE id=? AND owner=? AND status IN ('running','submitting','unknown')",
                        (
                            status,
                            message,
                            upstream or job["upstream_id"],
                            url,
                            now,
                            now + delay,
                            job["id"],
                            job["owner"],
                        ),
                    ).rowcount
                )
            )
        )

    def step(self) -> bool:
        due = self.store.read(
            lambda db: db.execute(
                "SELECT 1 FROM drama_music_jobs WHERE status IN ('queued','running','submitting') "
                "AND next_poll<=? LIMIT 1",
                (time.time(),),
            ).fetchone()
        )
        if not due:
            return False
        job = self.store.run(lambda db: self._claim(db, time.time()))
        if job is None:
            return False
        client, upstream = self.provider, job["upstream_id"]
        if not client or job["source"] != client.source:
            self._finish(
                job, "unknown" if upstream else "failed", "音乐服务地址已更换，请核对原任务。"
            )
            return True
        if time.time() >= job["deadline"]:
            self._finish(
                job, "unknown" if upstream else "failed", "等待超时，可查询原任务是否完成。"
            )
            return True
        try:
            if not upstream:
                receipt = client.submit(job["prompt"], job["duration"])
                self._finish(job, "running", "远端已接单，正在等待配乐。", upstream=receipt)
                return True
            remote = client.status(upstream)
            if remote["state"] == "failed":
                self._finish(
                    job, "failed", remote.get("message") or "远端生成失败，可以重新创建配乐。"
                )
            elif remote["state"] == "ready":
                data = client.download(remote["file"])
                saved = self.media.store(job["owner"], "audio", data)
                if not self._finish(job, "ready", "配乐已生成，可试听后采用。", url=saved["url"]):
                    self.media.remove(job["owner"], saved["url"])
            else:
                self._finish(job, "running", "已收到远端编号，正在等待结果。")
        except AppError as exc:
            if upstream and (exc.retryable or exc.code in ("acestep_response", "acestep_http")):
                self._finish(job, "running", "暂时无法取回结果，稍后继续查询原任务。", delay=15)
            elif upstream or exc.code != "acestep_submit_unknown":
                self._finish(job, "failed", exc.message)
            else:
                self._finish(job, "unknown", "远端未确认是否收到请求，请先核对记录。")
        except Exception:
            logger.exception("Music generation step failed for job %s", job["id"])
            self._finish(
                job,
                "running" if upstream else "unknown",
                "音乐服务连接中断，待核对结果。",
                delay=15,
            )
        return True
