"""tlembed embedder: load bge-small-zh-v1.5 (int8 ONNX) and encode text.

Why this module exists at all / why Python:
  * The Node side of this machine has no ONNX runtime at all (it would mean a
    native module compiled against a *different* Node ABI than the Electron
    carrier's — the exact failure recorded in packages/tlmemory/src/sqlite.ts).
  * Python already has onnxruntime 1.23.2 + numpy 1.26.1 + tokenizers 0.23.1,
    all pure wheels. So the model lives in a sidecar process, and the host
    talks to it over loopback HTTP (see server.py).

Contract (kept deliberately dumb):
  Embedder(model_dir).encode(list[str]) -> numpy.ndarray[n, dim] float32, L2-normalized.
"""

from __future__ import annotations

import os
from typing import Iterable

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

# BGE 的中文小模型对单条短文本在 CPU 上已经很快；把线程数锁死在 2 是
# 为了不跟宿主（DSH + IDE）抢满核，本机只是 8 核且内存吃紧。
DEFAULT_THREADS = 2
MAX_TOKENS = 512


class ModelMissing(RuntimeError):
    """模型文件缺失或不可读 —— 侧车必须显式报这个，而不是静默返回零向量。"""


def _require(path: str) -> str:
    if not os.path.isfile(path):
        raise ModelMissing(f"missing model file: {path}")
    return path


class Embedder:
    def __init__(self, model_dir: str, threads: int = DEFAULT_THREADS) -> None:
        self.model_dir = model_dir
        model_path = _require(os.path.join(model_dir, "model.onnx"))
        tokenizer_path = _require(os.path.join(model_dir, "tokenizer.json"))

        self.tokenizer = Tokenizer.from_file(tokenizer_path)
        self.tokenizer.enable_truncation(max_length=MAX_TOKENS)

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, int(threads))
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        # 关掉 ORT 的 arena 预留：RSS 上限是硬约束（600MB），arena 会把峰值抬上去
        opts.enable_cpu_mem_arena = False
        self.session = ort.InferenceSession(
            model_path, opts, providers=["CPUExecutionProvider"]
        )
        self._input_names = {i.name for i in self.session.get_inputs()}
        self._output_names = [o.name for o in self.session.get_outputs()]
        self.dim = int(self.session.get_outputs()[0].shape[-1])
        self.model_id = "bge-small-zh-v1.5"

    # ------------------------------------------------------------------ encode
    def encode(self, texts: Iterable[str], batch_size: int = 16) -> np.ndarray:
        items = [("" if t is None else str(t)) for t in texts]
        if not items:
            return np.zeros((0, self.dim), dtype=np.float32)
        out: list[np.ndarray] = []
        for start in range(0, len(items), batch_size):
            out.append(self._encode_batch(items[start : start + batch_size]))
        return np.vstack(out)

    def _encode_batch(self, batch: list[str]) -> np.ndarray:
        # 动态 padding 到本批最长（固定长度 padding 会白算 512 个位置）
        self.tokenizer.enable_padding(length=None)
        encodings = self.tokenizer.encode_batch([t if t.strip() else "空" for t in batch])
        ids = np.asarray([e.ids for e in encodings], dtype=np.int64)
        mask = np.asarray([e.attention_mask for e in encodings], dtype=np.int64)
        types = np.asarray([e.type_ids for e in encodings], dtype=np.int64)

        feeds: dict[str, np.ndarray] = {}
        if "input_ids" in self._input_names:
            feeds["input_ids"] = ids
        if "attention_mask" in self._input_names:
            feeds["attention_mask"] = mask
        if "token_type_ids" in self._input_names:
            feeds["token_type_ids"] = types

        outputs = self.session.run(None, feeds)
        # BGE 的句向量取 CLS（last_hidden_state[:, 0]），再做 L2 归一化；
        # pooler_output 在部分导出里是 tanh(dense(cls))，与官方用法不一致，不用它。
        hidden = outputs[self._output_names.index("last_hidden_state")] if "last_hidden_state" in self._output_names else outputs[0]
        cls = np.asarray(hidden[:, 0, :], dtype=np.float32)
        return _l2_normalize(cls)


def _l2_normalize(mat: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return mat / norms


def resolve_model_dir(explicit: str | None) -> str:
    """模型目录解析顺序：显式参数 > TLEMBED_MODEL_DIR > C:\\Models\\bge-small-zh-v1.5。"""
    candidates = [
        explicit or "",
        os.environ.get("TLEMBED_MODEL_DIR", ""),
        os.path.join("C:" + os.sep, "Models", "bge-small-zh-v1.5"),
    ]
    for candidate in candidates:
        if candidate and os.path.isdir(candidate):
            return candidate
    tried = ", ".join(c for c in candidates if c)
    raise ModelMissing(f"no model directory found (tried: {tried})")
