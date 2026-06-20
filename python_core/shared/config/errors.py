"""Runtime error type for HTTP responses."""

from __future__ import annotations


class RuntimeErrorResponse(Exception):
    """Raised when remote server or local validation returns an error response."""

    def __init__(self, status_code: int, detail: str, detail_obj=None) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail
        # 上游返回的结构化 detail（FastAPI HTTPException detail 为 dict 时）。
        # 保留对象本体，让下游（如 chat stream 代理）能把 error code / 字段透传给前端，
        # 而不是被 str() 拍平成 python repr 字符串（前端就拿不到 detail.error 弹窗了）。
        self.detail_obj = detail_obj
