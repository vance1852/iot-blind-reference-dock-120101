// 基础原语：规范 JSON、SHA-256、HMAC 回执签名。全部只用 Node 标准库。
import { createHash, createHmac, randomBytes } from 'node:crypto';

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function hashCanonical(value) {
  return sha256(canonical(value));
}

export function hmacHex(key, value) {
  return createHmac('sha256', key).update(value).digest('hex');
}

export function randomId(prefix) {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

// 把浮点比较稳定到固定小数位，避免回执里出现一长串尾数。
export function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}
