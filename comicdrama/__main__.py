import uvicorn

from .app import create_app
from .config import Settings


def main() -> None:
    # 日志由 `create_app` 里的 `obs.install()` 配置（结构化 JSON、只作用于
    # "comicdrama" 这个 logger）。这里不再 `logging.basicConfig`：root 上有
    # 第二个 handler 会让每条业务日志打印两遍。
    settings = Settings()
    uvicorn.run(
        create_app(settings), host=settings.host, port=settings.port, workers=1, access_log=False
    )


if __name__ == "__main__":
    main()
