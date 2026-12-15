"""T0 spike — prove this machine can produce one 512-d vector in well under a second.

Acceptance (plan 2026-11-05-tlembed.md §7 T0):
  * single-item latency < 80ms
  * peak RSS < 600MB
  * dim == 512

Run:  python scripts/spike_embed.py
"""

from __future__ import annotations

import os
import statistics
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "sidecar"))

from embedder import Embedder, resolve_model_dir  # noqa: E402


def peak_rss_mb() -> float:
    """当前进程的峰值 RSS（Windows 用 PSAPI，POSIX 用 resource）。"""
    try:
        import ctypes
        from ctypes import wintypes

        class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]

        # 必须显式声明 argtypes/restype：GetCurrentProcess() 返回伪句柄 -1，
        # ctypes 默认按 c_int 截断成 32 位后调用必然失败并静默返回 0（实测踩过）。
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        fn = kernel32.K32GetProcessMemoryInfo
        fn.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESS_MEMORY_COUNTERS), wintypes.DWORD]
        fn.restype = wintypes.BOOL

        counters = PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(counters)
        if not fn(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
            return float("nan")
        return counters.PeakWorkingSetSize / (1024 * 1024)
    except Exception:
        try:
            import resource
            import platform

            rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            return rss / (1024 if platform.system() == "Darwin" else 1024)
        except Exception:
            return float("nan")


TEXTS = [
    "橡木蛋糕卷是匹诺康尼的苦行僧点心",
    "端口冲突怎么排查",
    "撤回上一个版本的操作记录",
    "sqlite 的 WAL 模式在 Windows 上的锁行为",
    "记忆检索字面不重合就必定失败",
    "侧车进程空闲十分钟自动退出",
    "pnpm 的 workspace 过滤参数",
    "nginx 配置改动前先备份再语法校验",
    "失熵症让身体一点点变轻",
    "筑梦边境天台的秘密基地",
    "向量量化到 int8 之后余弦分数会漂移",
    "如何在 Node 里避免原生模块的 ABI 不匹配",
    "护甲限制器解除之后展开六片绿色光翼",
    "磁盘只剩十九个 G 的时候先清缓存",
    "把语义检索当成候选通道而不是唯一真相",
    "角色扮演模式下每轮无条件注入置顶记忆",
    "FTS5 trigram 只认三个字以上的词",
    "格拉默铁骑的编号刻在锁骨下面",
    "把最近的提交压成一个补丁",
    "进程崩溃后最多自动重启两次",
]


def main() -> int:
    model_dir = resolve_model_dir(None)
    t0 = time.perf_counter()
    embedder = Embedder(model_dir)
    load_ms = (time.perf_counter() - t0) * 1000

    # 预热一次：首个 batch 含 ORT 的图首次执行开销，不计入延迟统计
    embedder.encode(["预热"])

    latencies: list[float] = []
    vectors = None
    for text in TEXTS:
        started = time.perf_counter()
        vectors = embedder.encode([text])
        latencies.append((time.perf_counter() - started) * 1000)

    assert vectors is not None
    dim = int(vectors.shape[1])

    # 批内自洽性：归一化后自身点积必须约等于 1
    self_dot = float((vectors[0] * vectors[0]).sum())

    print(f"model_dir   {model_dir}")
    print(f"load        {load_ms:.0f} ms")
    print(f"dim         {dim}")
    print(f"latency     mean {statistics.mean(latencies):.1f} ms | "
          f"p95 {sorted(latencies)[int(len(latencies) * 0.95) - 1]:.1f} ms | "
          f"max {max(latencies):.1f} ms | n={len(latencies)}")
    print(f"peak_rss    {peak_rss_mb():.0f} MB")
    print(f"self_dot    {self_dot:.4f} (expect ~1.0)")

    ok = dim == 512 and max(latencies) < 80 and peak_rss_mb() < 600
    print(f"verdict     {'PASS' if ok else 'FAIL'}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
