"""tlembed sidecar — loopback-only embedding service for the DSH host.

Design constraints (plan 2026-11-05-tlembed.md §7 T1):
  * stdlib `http.server` only — no web framework, no new dependency.
  * bind 127.0.0.1 on a *random* port; the port is published to the parent
    process on stdout as one JSON handshake line.
  * a 32-byte token is generated per process, written to
    %TEMP%\\tlembed-<pid>.token, and required in the `x-token` header.
  * `POST /embed {"texts":[...]}` -> {"model","dim","vectors":[[...]]}
    `GET  /health`             -> {"ok":true,"model","dim","pid","idle_seconds"}
  * idle self-exit after --idle-timeout seconds (default 600) so the host does
    not keep ~250MB of RSS resident between turns.

Manual check:
  python sidecar/server.py --model-dir C:\\Models\\bge-small-zh-v1.5 --port 0
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import signal
import socket
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from embedder import Embedder, ModelMissing, resolve_model_dir  # noqa: E402

MAX_BODY_BYTES = 4 * 1024 * 1024  # 64 条中文断言远小于此，超限一律当作攻击
TOKEN_HEADER = "x-token"


class State:
    """进程内共享状态：模型、token、最近活跃时间、退出闩锁。"""

    def __init__(self, embedder: Embedder, token: str, idle_timeout: float) -> None:
        self.embedder = embedder
        self.token = token
        self.idle_timeout = idle_timeout
        self.last_activity = time.monotonic()
        self.in_flight = 0
        self.lock = threading.Lock()
        self.stopping = threading.Event()

    def touch(self) -> None:
        self.last_activity = time.monotonic()

    def enter(self) -> None:
        with self.lock:
            self.in_flight += 1
            self.last_activity = time.monotonic()

    def leave(self) -> None:
        with self.lock:
            self.in_flight = max(0, self.in_flight - 1)
            self.last_activity = time.monotonic()

    def idle_seconds(self) -> float:
        return time.monotonic() - self.last_activity


def make_handler(state: State):
    class Handler(BaseHTTPRequestHandler):
        server_version = "tlembed/1.0"
        protocol_version = "HTTP/1.1"

        # ---- plumbing ---------------------------------------------------
        def log_message(self, fmt: str, *args) -> None:  # noqa: A003
            # 安静模式：宿主把 stderr 收进日志时不要把每条请求都灌进去
            if os.environ.get("TLEMBED_VERBOSE"):
                sys.stderr.write("tlembed: " + (fmt % args) + "\n")

        def _send(self, status: int, payload: dict) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _authorized(self) -> bool:
            provided = self.headers.get(TOKEN_HEADER, "")
            # hmac.compare_digest 防时序侧信道；长度不同直接 False
            return secrets.compare_digest(provided, state.token)

        def _read_json(self) -> dict | None:
            try:
                length = int(self.headers.get("content-length", "0"))
            except ValueError:
                return None
            if length <= 0 or length > MAX_BODY_BYTES:
                return None
            raw = self.rfile.read(length)
            try:
                return json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                return None

        # ---- routes -----------------------------------------------------
        def do_GET(self) -> None:  # noqa: N802
            if self.path.split("?")[0] == "/health":
                self._send(
                    200,
                    {
                        "ok": True,
                        "model": state.embedder.model_id,
                        "dim": state.embedder.dim,
                        "pid": os.getpid(),
                        "idle_seconds": round(state.idle_seconds(), 3),
                        "idle_timeout": state.idle_timeout,
                    },
                )
                return
            self._send(404, {"error": "not found"})

        def do_POST(self) -> None:  # noqa: N802
            if self.path.split("?")[0] != "/embed":
                self._send(404, {"error": "not found"})
                return
            if not self._authorized():
                self._send(401, {"error": "bad token"})
                return

            payload = self._read_json()
            if payload is None:
                self._send(400, {"error": "bad json"})
                return
            texts = payload.get("texts")
            if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
                self._send(400, {"error": "texts must be an array of strings"})
                return
            if len(texts) > 512:
                self._send(413, {"error": "too many texts (max 512 per request)"})
                return

            state.enter()
            try:
                vectors = state.embedder.encode(texts)
                self._send(
                    200,
                    {
                        "model": state.embedder.model_id,
                        "dim": int(vectors.shape[1]),
                        "vectors": [[round(float(v), 6) for v in row] for row in vectors],
                    },
                )
            except Exception as exc:  # 侧车的任何异常都必须变成 5xx，让宿主看得见
                self._send(500, {"error": f"{type(exc).__name__}: {exc}"})
            finally:
                state.leave()

    return Handler


def start_watchdog(state: State, httpd: ThreadingHTTPServer) -> threading.Thread:
    def loop() -> None:
        # 每 5s 检查一次；只在「无在途请求」时允许空闲退出 ——
        # 否则一次 64 条的批量重建会被自己的看门狗腰斩
        while not state.stopping.wait(5.0):
            with state.lock:
                idle = state.idle_seconds()
                busy = state.in_flight > 0
            if idle >= state.idle_timeout and not busy:
                state.stopping.set()
                httpd.shutdown()
                return
        return

    thread = threading.Thread(target=loop, name="tlembed-watchdog", daemon=True)
    thread.start()
    return thread


def write_token_file(token: str, explicit: str | None) -> str:
    path = explicit or os.path.join(tempfile.gettempdir(), f"tlembed-{os.getpid()}.token")
    # 0o600：同机的其它用户读不到 token（Windows 上由 ACL 决定，此处尽力而为）
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(token)
    return path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="tlembed embedding sidecar")
    parser.add_argument("--model-dir", default=None)
    parser.add_argument("--port", type=int, default=0, help="0 = 由内核分配随机端口")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--idle-timeout", type=float, default=600.0)
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--token-file", default=None)
    args = parser.parse_args(argv)

    token = secrets.token_hex(32)  # 32 字节（hex 表示 64 字符）
    try:
        model_dir = resolve_model_dir(args.model_dir)
        embedder = Embedder(model_dir, threads=args.threads)
    except ModelMissing as exc:
        # 退出码 3 = 模型缺失（宿主据此显示「模型缺失」而不是「崩溃」）
        sys.stderr.write(f"tlembed: {exc}\n")
        return 3

    token_path = write_token_file(token, args.token_file)
    state = State(embedder, token, args.idle_timeout)
    httpd = ThreadingHTTPServer((args.host, args.port), make_handler(state))
    httpd.daemon_threads = True
    port = httpd.server_address[1]

    # 安全：只绑回环。显式复核一次，避免有人用 --host 0.0.0.0 把模型暴露到局域网
    bound_ip = httpd.server_address[0]
    if not (str(bound_ip).startswith("127.") or bound_ip == "::1"):
        sys.stderr.write(f"tlembed: refusing non-loopback bind {bound_ip}\n")
        return 4

    # 握手行：父进程按行读 stdout，拿端口与 token 路径
    handshake = {
        "ready": True,
        "host": bound_ip,
        "port": port,
        "pid": os.getpid(),
        "model": embedder.model_id,
        "dim": embedder.dim,
        "model_dir": model_dir,
        "token_path": token_path,
    }
    sys.stdout.write(json.dumps(handshake, ensure_ascii=False) + "\n")
    sys.stdout.flush()

    def on_signal(_signum, _frame):
        state.stopping.set()
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, on_signal)
        except (ValueError, OSError):
            pass

    start_watchdog(state, httpd)
    try:
        httpd.serve_forever(poll_interval=0.25)
    finally:
        httpd.server_close()
        try:
            os.remove(token_path)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
