"""Human review records for a local sample. The caller holds the output's render lock."""

import hashlib
import json
import os
import shutil
import tempfile
from pathlib import Path
from typing import Any

from comicdrama.shot_review import current_review, make_review


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def reviews(output: Path, number: int) -> list[dict[str, Any]]:
    path = output / "creative-review.json"
    if not path.exists():
        return []
    return json.loads(path.read_text(encoding="utf8")).get(str(number), [])


def decide(
    output: Path, number: int, kind: str, expected: str, data: dict[str, Any], dur: int
) -> None:
    source = output / (
        f"keyframes/{number:02}.png" if kind == "image" else f"videos/{number:02}.mp4"
    )
    raw = source.read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError("素材已更新，请重新打开审图板确认版本")
    record = make_review(kind, expected, data, dur)
    path = output / "creative-review.json"
    all_reviews = json.loads(path.read_text(encoding="utf8")) if path.exists() else {}
    archive = output / "review" / "versions" / (expected + source.suffix)
    if not archive.exists():
        archive.parent.mkdir(parents=True, exist_ok=True)
        archive.write_bytes(raw)
    all_reviews[str(number)] = [*all_reviews.get(str(number), []), record][-100:]
    with tempfile.NamedTemporaryFile(dir=output, delete=False) as f:
        temp = Path(f.name)
    try:
        temp.write_text(
            json.dumps(all_reviews, ensure_ascii=False, indent=2) + "\n", encoding="utf8"
        )
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def pending_frames(output: Path, selected: set[int]) -> list[int]:
    pending = []
    for n in sorted(selected):
        frame = output / f"keyframes/{n:02}.png"
        verdict = (
            current_review({"takeReviews": reviews(output, n)}, "image", digest(frame))
            if frame.exists()
            else None
        )
        if not verdict or verdict["decision"] != "通过":
            pending.append(n)
    return pending


def archive_video(output: Path, source: Path) -> str:
    version = digest(source)
    archive = output / "review" / "versions" / (version + ".mp4")
    if not archive.is_file():
        archive.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.link(source, archive)
        except OSError:
            shutil.copyfile(source, archive)
    return version
