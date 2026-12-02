"""Record completed renders without losing concurrent shots or previous takes."""

import json
import sys
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

if sys.platform == "win32":
    import msvcrt
else:
    import fcntl


@contextmanager
def file_lock(path: Path, *, wait: bool = True) -> Iterator[None]:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as handle:
        handle.seek(0)
        try:
            if sys.platform == "win32":
                msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK if wait else msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except OSError as exc:
            raise ValueError(f"另一个进程正在写入 {path.parent}") from exc
        yield


def read_metrics(folder: Path) -> dict[str, Any]:
    path = folder / "generation-metrics.json"
    return json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else {}


def record_render(folder: Path, entry: dict[str, Any]) -> None:
    with file_lock(folder / ".generation-metrics.lock"):
        report = read_metrics(folder)
        report.setdefault("runs", []).append(entry)
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as handle:
            temp = Path(handle.name)
        try:
            temp.write_text(
                json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf8"
            )
            temp.replace(folder / "generation-metrics.json")
        finally:
            temp.unlink(missing_ok=True)
