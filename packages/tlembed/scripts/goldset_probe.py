"""packages/tlembed/scripts/goldset_probe.py

离线探针：只测「向量通道单独」在 gold set 上的 recall@5，用来在改融合逻辑之前
先把「文档端文本怎么拼」这件事定下来。

它不碰 FTS、不碰 RRF —— 那些在 vitest 的 recall-goldset.spec.ts 里测。
本脚本把「文本拼接方式」这一变量隔离出来做对照，每种拼法都要重算 1451 条文档向量。

用法：
  python scripts/goldset_probe.py [--db PATH] [--variants a,b,c]
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
PKG = HERE.parent
sys.path.insert(0, str(PKG / "sidecar"))

from embedder import Embedder, resolve_model_dir  # noqa: E402

GOLD = PKG.parent.parent / "doc" / "plans" / "tlembed-goldset.json"
DEFAULT_DB = Path(os.path.expanduser("~")) / ".dsh" / "tlmemory.db"


def _f(row: dict, key: str) -> str:
    return str(row.get(key) or "")


VARIANTS = {
    # 当前线上拼法：path \n name \n content \n keywords \n tags
    "current": lambda r: "\n".join([_f(r, "path"), _f(r, "name"), _f(r, "content"), _f(r, "keywords"), _f(r, "tags")]),
    "content": lambda r: _f(r, "content"),
    "title": lambda r: "\n".join([_f(r, "path"), _f(r, "name")]),
    "name-content": lambda r: "\n".join([_f(r, "name"), _f(r, "content")]),
    # 标题重复三次，把短查询的语义重心压在「这条记忆在讲什么」而不是长正文的细节上
    "title-x3": lambda r: "\n".join([_f(r, "name"), _f(r, "name"), _f(r, "name"), _f(r, "path"), _f(r, "content")]),
    # 正文截断：BGE-small 的有效上下文有限，长正文后半段会稀释标题语义
    "truncated": lambda r: "\n".join([_f(r, "path"), _f(r, "name"), _f(r, "content")[:120]]),
}


def load_leaves(db_path: Path) -> list[dict]:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        """SELECT id, tree_type, path, name, COALESCE(content,'') AS content,
                  COALESCE(keywords,'') AS keywords, COALESCE(tags,'') AS tags
             FROM nodes
            WHERE is_leaf = 1 AND status NOT IN ('pending','merged','superseded')"""
    ).fetchall()
    conn.close()
    return [dict(row) for row in rows]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default=str(DEFAULT_DB))
    parser.add_argument("--variants", default="current,content,title,name-content,title-x3,truncated")
    args = parser.parse_args()

    db_path = Path(args.db)
    if not db_path.exists():
        print(f"数据库不存在：{db_path}")
        return 2

    model_dir = resolve_model_dir(None)
    embedder = Embedder(model_dir, threads=2)
    leaves = load_leaves(db_path)
    gold = json.loads(GOLD.read_text(encoding="utf-8"))["queries"]
    targets = {
        entry["id"]: {int(row["id"]) for row in leaves if entry["expect"] in _f(row, "content")}
        for entry in gold
    }
    query_vecs = {entry["id"]: embedder.encode([entry["query"]], batch_size=1)[0] for entry in gold}
    print(f"模型 {model_dir} / dim {embedder.dim} / 叶子 {len(leaves)} 条 / 查询 {len(gold)} 条")

    groups = ["synonym", "literal", "short"]
    for name in [item.strip() for item in args.variants.split(",") if item.strip()]:
        builder = VARIANTS[name]
        doc_vecs = embedder.encode([builder(row) for row in leaves], batch_size=16)
        doc_ids = np.array([int(row["id"]) for row in leaves])
        stats = {group: [0, 0] for group in groups}
        misses: list[str] = []
        for entry in gold:
            scores = doc_vecs @ query_vecs[entry["id"]]
            ranked = doc_ids[np.argsort(-scores)][:5]
            hit = any(int(node_id) in targets[entry["id"]] for node_id in ranked)
            bucket = stats[entry["group"]]
            bucket[1] += 1
            if hit:
                bucket[0] += 1
            else:
                misses.append(entry["id"])
        summary = " | ".join(f"{group} {hit}/{total}" for group, (hit, total) in stats.items())
        print(f"[{name}] {summary}")
        if misses:
            print("    未命中：" + ", ".join(misses))

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
