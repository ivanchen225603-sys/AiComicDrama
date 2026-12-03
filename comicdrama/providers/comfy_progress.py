"""Read prompt-scoped ComfyUI progress events without relying on server logs."""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any
from urllib.parse import urlencode, urlsplit

from websockets.exceptions import WebSocketException
from websockets.sync.client import ClientConnection, connect


@contextmanager
def progress_socket(base: str, client_id: str) -> Iterator[ClientConnection | None]:
    url = urlsplit(base)
    scheme = "wss" if url.scheme == "https" else "ws"
    query = urlencode({"clientId": client_id})
    socket = None
    try:
        socket = connect(
            f"{scheme}://{url.netloc}{url.path}/ws?{query}",
            open_timeout=2,
            close_timeout=1,
            max_size=8 * 1024 * 1024,
        )
    except (OSError, WebSocketException):
        pass
    try:
        yield socket
    finally:
        if socket is not None:
            try:
                socket.close()
            except (OSError, WebSocketException):
                pass


class PromptProgress:
    def __init__(
        self,
        socket: ClientConnection | None,
        job_id: str,
        samplers: dict[str, list[int]],
        publish: Callable[[dict[str, Any]], None],
    ) -> None:
        self.socket = socket
        self.job_id = job_id
        self.samplers = samplers
        self.publish = publish
        self.last: dict[str, Any] = {}

    def report(self, stage: str, **steps: Any) -> None:
        data = {"stage": stage, **steps}
        if data != self.last:
            self.publish(data)
            self.last = data

    def read(self, timeout: float) -> bool:
        if self.socket is None:
            return False
        try:
            raw = self.socket.recv(timeout=timeout)
        except TimeoutError:
            return True
        except (OSError, WebSocketException):
            self.socket = None
            return False
        if isinstance(raw, str):
            try:
                event = json.loads(raw)
            except ValueError:
                return True
            self.update(event)
        return True

    def update(self, event: Any) -> None:
        if not isinstance(event, dict) or not isinstance(event.get("data"), dict):
            return
        data = event["data"]
        if data.get("prompt_id") != self.job_id:
            return
        kind = event.get("type")
        if self.last.get("stage") == "collecting":
            return
        if kind == "execution_success" or (kind == "executing" and data.get("node") is None):
            self.report("collecting")
        elif kind == "execution_start" and self.last.get("stage") in (
            None,
            "queued",
            "reconnecting",
        ):
            self.report("running")
        elif (
            kind == "executing"
            and self.last.get("stage") == "sampling"
            and (self.last.get("step") == self.last.get("total"))
        ):
            self.report("encoding")
        elif kind == "progress":
            current, total = data.get("value"), data.get("max")
            if type(current) is not int or type(total) is not int or not 0 < current <= total:
                return
            node = str(data.get("node"))
            steps = self.samplers.get(node)
            if steps and total == steps[1]:
                done, total = steps[0] + current, steps[2]
                if done >= self.last.get("step", 0):
                    self.report("sampling", step=done, total=total)
            else:
                self.report("node", node=node, step=current, total=total)
