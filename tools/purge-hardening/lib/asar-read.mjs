// 只读 asar 解析：不引入 @electron/asar 依赖，直接读 pickle 头 + 索引 JSON。
// 用于从 resources/app.asar.bak 取回 DSH 官方原始字节（dsh-purge 的回滚基线）。
import fs from "node:fs";
import path from "node:path";

const HEADER_PROBE_BYTES = 16 * 1024 * 1024; // 索引 JSON 实测 ~4.8MB，16MB 足够

export class AsarArchive {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
    this._readHeader();
  }

  _readHeader() {
    const fd = fs.openSync(this.filePath, "r");
    try {
      const probe = Buffer.alloc(HEADER_PROBE_BYTES);
      const read = fs.readSync(fd, probe, 0, probe.length, 0);
      if (read < 16) throw new Error(`asar 头过短: ${this.filePath}`);
      // pickle: [uint32 = 4][uint32 headerSize][uint32 jsonLen][json…]
      const headerSize = probe.readUInt32LE(4);
      const jsonLen = probe.readUInt32LE(12);
      if (jsonLen <= 0 || jsonLen > read - 16) {
        throw new Error(`asar 索引长度异常: jsonLen=${jsonLen} read=${read}`);
      }
      this.dataStart = 8 + headerSize;
      this.jsonLen = jsonLen;
      this.index = JSON.parse(probe.subarray(16, 16 + jsonLen).toString("utf8"));
      this.size = fs.statSync(this.filePath).size;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** 按 asar 内部路径（'/' 分隔）取文件条目；不存在返回 null。 */
  entry(p) {
    const parts = String(p).split("/").filter(Boolean);
    let node = this.index;
    for (const part of parts) {
      if (!node || !node.files) return null;
      node = node.files[part];
      if (!node) return null;
    }
    return node && !node.files ? node : null;
  }

  has(p) {
    return this.entry(p) != null;
  }

  /** 读回文件字节；unpacked 条目走外置目录。 */
  readFile(p) {
    const ent = this.entry(p);
    if (!ent) throw new Error(`asar 内无此条目: ${p}`);
    // asar 索引里 offset 可能是字符串（超出 2^31 时序列化为 string），统一成数值。
    const offsetNum = typeof ent.offset === "number" ? ent.offset : Number(ent.offset);
    if (!Number.isFinite(offsetNum)) throw new Error(`条目无 offset（目录或异常条目）: ${p}`);
    const size = ent.size || 0;
    if (ent.unpacked) {
      const unpackedDir = `${this.filePath}.unpacked`;
      const fp = path.join(unpackedDir, ...String(p).split("/"));
      return fs.readFileSync(fp);
    }
    const buf = Buffer.alloc(size);
    if (size === 0) return buf;
    const fd = fs.openSync(this.filePath, "r");
    try {
      const got = fs.readSync(fd, buf, 0, size, this.dataStart + offsetNum);
      if (got !== size) throw new Error(`短读 ${p}: got=${got} want=${size}`);
    } finally {
      fs.closeSync(fd);
    }
    return buf;
  }

  readText(p) {
    return this.readFile(p).toString("utf8");
  }
}

export function openAsar(filePath) {
  return new AsarArchive(filePath);
}
