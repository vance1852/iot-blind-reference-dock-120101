// 设备本地的只增回执日志：每条回执携带前一条哈希形成哈希链，并由设备私钥做 HMAC。
// 读链时可以检测重放（同 idempotencyKey 拒绝二次写入）与篡改（链断或签名不符）。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonical, hmacHex, sha256 } from './util.mjs';

export class Journal {
  constructor(file, deviceId, key) {
    this.file = file;
    this.deviceId = deviceId;
    this.key = key;
    this.entries = [];
    if (existsSync(file)) {
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      let prev = null;
      for (const line of lines) {
        const entry = JSON.parse(line);
        if (entry.prev !== prev) throw new Error(`${deviceId} 回执链断裂`);
        const signed = { prev: entry.prev, receipt: entry.receipt };
        if (hmacHex(key, canonical(signed)) !== entry.sig) {
          throw new Error(`${deviceId} 回执签名不符：${entry.receipt.kind}`);
        }
        this.entries.push(entry);
        prev = entry.hash;
      }
    } else {
      mkdirSync(dirname(file), { recursive: true });
    }
  }

  get head() {
    return this.entries.length ? this.entries[this.entries.length - 1].hash : null;
  }

  // 返回 true 表示新写入；返回已有条目表示幂等重放。
  append(kind, payload = {}, { seq, at, idempotencyKey } = {}) {
    if (idempotencyKey) {
      const dup = this.entries.find((e) => e.receipt.idempotencyKey === idempotencyKey);
      if (dup) return { duplicated: true, entry: dup };
    }
    const receipt = {
      device: this.deviceId,
      kind,
      seq: seq ?? this.entries.length + 1,
      at: at ?? new Date().toISOString(),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...payload,
    };
    const body = { prev: this.head, receipt };
    const hash = sha256(canonical(body));
    const sig = hmacHex(this.key, canonical(body));
    const entry = { ...body, hash, sig };
    appendFileSync(this.file, JSON.stringify(entry) + '\n');
    this.entries.push(entry);
    return { duplicated: false, entry };
  }

  receipts() {
    return this.entries.map((e) => e.receipt);
  }
}
