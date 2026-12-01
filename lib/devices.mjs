// 本机模拟的三类设备：工位（光谱仪主机）、调参终端 desk、封存端 sealer。
// 每台设备持有自己的只增链式回执日志；工位另持久化启动编号、断网状态与待发缓存。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Journal } from './journal.mjs';
import { randomId } from './util.mjs';

function loadState(file, fallback) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
}

// 工位：仪器安装在 A 或 B 时的主机。boot 是主机启动编号，用于槽位抗重放。
export class Station {
  constructor(id, dir, key, { maxOfflinePerStation = 2 } = {}) {
    this.id = id;
    mkdirSync(dir, { recursive: true });
    this.journal = new Journal(join(dir, 'journal.jsonl'), id, key);
    this.stateFile = join(dir, 'state.json');
    this.maxOffline = maxOfflinePerStation;
    this.state = loadState(this.stateFile, {
      boot: 0,
      online: true,
      installed: null,
      outbox: [],
      grants: [],
      offlineUsed: 0,
      syncedBoot: 0,
      syncSeq: 0,
    });
  }

  save() {
    writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
  }

  reboot() {
    this.state.boot += 1;
    // 重启清空当前装载（必须重新 install 才有读回），但缓存日志保留可重发。
    this.state.installed = null;
    this.save();
    return this.state.boot;
  }

  setOnline(online) {
    this.state.online = online;
    this.save();
  }

  // prepare 只表示拟装载，不构成装载读回。
  prepare(slot) {
    return this.journal.append('prepare', { slot }).entry.receipt;
  }

  // install 才是仪器实测的装载读回：物理条码 material、孔位别名 alias、角色、试验代号。
  install(slot) {
    const required = ['material', 'alias', 'role', 'round'];
    for (const f of required) if (!slot[f]) throw new Error(`装载读回缺字段 ${f}`);
    const readback = { boot: this.state.boot, ...slot };
    const { entry } = this.journal.append('install', readback);
    this.state.installed = readback;
    this.state.outbox.push({ channel: 'events', idempotencyKey: entry.hash, record: entry.receipt });
    this.save();
    return entry.receipt;
  }

  // 授权只有在线时才能收到；是否生效由引擎依据装载读回另行判定。
  receiveGrant(grant) {
    if (!this.state.online) throw new Error(`${this.id} 断网中，无法接收授权 ${grant.grantId}`);
    this.state.grants.push({ ...grant, state: 'awaiting-readback' });
    this.save();
  }

  // 一次曝光。role 来自当前装载读回：blind → sealed 通道（仅封存端可读），
  // tune → spectrum 通道（调参端本地可读，即已具备读取能力）。
  expose({ id, photons }) {
    const slot = this.state.installed;
    if (!slot) throw new Error(`${this.id} 没有装载读回，拒绝曝光 ${id}`);
    const grant = this.state.grants.find(
      (g) => g.material === slot.material && g.role === slot.role && g.state === 'effective',
    );
    let backing;
    if (grant) {
      backing = { kind: 'grant', grantId: grant.grantId, deskMark: grant.mark };
    } else if (this.state.offlineUsed < this.maxOffline) {
      this.state.offlineUsed += 1;
      backing = { kind: 'offline-quota', quota: this.maxOffline };
    } else {
      throw new Error(`${this.id} 离线配额用尽且无生效授权，拒绝曝光 ${id}`);
    }
    const kind = slot.role === 'tune' ? 'spectrum' : 'sealed';
    const payload = { id, boot: slot.boot, round: slot.round, photons, slot, backing };
    const { entry } = this.journal.append(kind, payload, { idempotencyKey: `${this.id}:${id}` });
    const channel = kind === 'sealed' ? 'sealed' : 'events';
    this.state.outbox.push({ channel, idempotencyKey: entry.hash, record: entry.receipt });
    this.save();
    return entry.receipt;
  }

  // 重连后重发缓存；接收端按 idempotencyKey 去重。断网时调用直接失败但不丢缓存。
  // send 必须返回在帧送达并被处理后才 resolve 的 Promise。返回每一帧送达时的同步序号。
  async flush(send) {
    if (!this.state.online) return { delivered: [], skipped: 'offline' };
    const delivered = [];
    const syncSeqs = [];
    for (const item of this.state.outbox) {
      this.state.syncSeq += 1;
      const syncSeq = this.state.syncSeq;
      await send({ channel: item.channel, session: this.id, record: item.record },
        item.idempotencyKey);
      delivered.push(item);
      syncSeqs.push(syncSeq);
    }
    this.state.outbox = [];
    if (delivered.length) this.state.syncedBoot = this.state.boot;
    this.save();
    return {
      delivered: delivered.map((d, i) => ({ record: d.record, syncSeq: syncSeqs[i] })),
      skipped: null,
    };
  }

  // 缓存清空且在线时，工位出具当前已同步水位的证明。
  attestSynced() {
    if (this.state.outbox.length || !this.state.online) return null;
    this.state.syncedBoot = this.state.boot;
    this.save();
    return {
      device: this.id,
      kind: 'syncAttest',
      boot: this.state.boot,
      syncSeq: this.state.syncSeq,
    };
  }
}

// 调参终端：所有回执共用单调本地水位 mark；锁定标记只能递增。
export class Desk {
  constructor(dir, key) {
    mkdirSync(dir, { recursive: true });
    this.journal = new Journal(join(dir, 'journal.jsonl'), 'desk', key);
  }

  get mark() {
    return this.journal.receipts().length;
  }

  append(kind, payload = {}, options = {}) {
    const mark = this.mark + 1;
    return this.journal.append(kind, { mark, ...payload }, options).entry.receipt;
  }

  tuningInput({ id, material, photons }) {
    return this.append('tuningInput', { id, material, photons });
  }

  // view 才是确知读数实际展示；没有 view 但存在 tune 渠道时按“有机会读”处理。
  view(exposureId) {
    return this.append('view', { exposureId });
  }

  authorize({ material, role, window = 'next' }) {
    return this.append('authorize', { grantId: randomId('g'), material, role, window });
  }

  // 锁定：冻结参数标识、训练样本，并记下锁定前的 desk 水位。
  lock({ params, training = [], volume }) {
    const receipts = this.journal.receipts();
    if (receipts.some((r) => r.kind === 'lock' && r.mark >= this.mark + 1)) {
      throw new Error('锁定水位必须单调递增');
    }
    return this.append('lock', {
      params,
      training,
      volume,
      watermark: this.mark, // 本回执之前 desk 上出现过的全部读数机会都在该水位内
    });
  }

  unseal(capture) {
    return this.append('unseal', { capture: [...capture] });
  }

  verifyMonotonic() {
    const marks = this.journal.receipts().map((r) => r.mark);
    return marks.every((m, i) => m === i + 1);
  }
}

// 封存端：sealed 通道的唯一读取方。desk 在开盲流程完成前读取一律拒绝。
export class Sealer {
  constructor() {
    this.vault = new Map();
  }

  accept(frame) {
    if (frame.channel !== 'sealed') throw new Error('封存端只接收 sealed 通道');
    const { record } = frame;
    if (this.vault.has(record.id)) return { duplicated: true, id: record.id };
    this.vault.set(record.id, record);
    return { duplicated: false, id: record.id };
  }

  // 开盲前任何调参侧读取都被拒绝；这是“仅供封存端读取”的强制点。
  read(id, caller) {
    if (caller !== 'unseal') throw new Error(`sealed 结果 ${id} 拒绝 ${caller} 读取`);
    return this.vault.get(id);
  }

  unseal(ids) {
    const missing = ids.filter((id) => !this.vault.has(id));
    if (missing.length) throw new Error(`封存端无这些曝光：${missing.join(', ')}`);
    return ids.map((id) => this.read(id, 'unseal'));
  }
}
