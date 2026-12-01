// Lab：本机模拟整个实验室。持有 A/B 工位、调参终端、封存端与领域引擎，
// 设备之间只通过回环 TCP 交换 NDJSON 帧；另维护一份按到达顺序的事件归档用于状态重建。
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { canonical, hmacHex, randomId } from './util.mjs';
import { Journal } from './journal.mjs';
import { Station, Desk, Sealer } from './devices.mjs';
import { Engine } from './engine.mjs';
import { openClient, startRelay } from './wire.mjs';

// 模拟设备密钥；真实环境由密钥分发服务下发，这里在数据目录内本地生成。
function loadKeys(dir) {
  const file = join(dir, 'keys.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  // bus 是现场总线归档的独立身份，从建班起就与设备密钥分开。
  const keys = Object.fromEntries(
    ['A', 'B', 'desk', 'sealer', 'bus'].map((d) => [d, randomId('key')]));
  writeFileSync(file, JSON.stringify(keys, null, 2));
  return keys;
}

export class Lab {
  constructor(root = 'data/lab') {
    mkdirSync(root, { recursive: true });
    this.root = root;
    this.keys = loadKeys(root);
    this.sealer = new Sealer();
    this.desk = new Desk(join(root, 'desk'), this.keys.desk);
    this.stations = new Map();
    this.rounds = new Map();
    this.trays = new Map();
    // 归档是独立的“现场总线”只增日志，用自己的身份键，与封存端金库密钥分开。
    this.archive = new Journal(join(root, 'archive.jsonl'), 'bus', this.keys.bus);
    this.engine = null;
    this.server = null;
    this.client = null;
  }

  #config() {
    return JSON.parse(readFileSync(join(this.root, 'config.json'), 'utf8'));
  }

  // 首次建班：两个工位 + 对照与容差。
  async open({ deskVolumes = {}, comparison, maxOfflinePerStation = 2 } = {}) {
    const config = { deskVolumes, comparison, maxOfflinePerStation };
    writeFileSync(join(this.root, 'config.json'), JSON.stringify(config, null, 2));
    for (const id of ['A', 'B']) {
      this.stations.set(id,
        new Station(id, join(this.root, 'stations', id), this.keys[id],
          { maxOfflinePerStation }));
    }
    this.engine = new Engine(this.sealer, { deskVolumes, comparison });
    this.#wireGrantChanges();
    await this.#startRelay();
    return this;
  }

  // 重开：从归档事件流重建引擎与封存金库（设备自己的链式日志独立留存）。
  async resume() {
    const config = this.#config();
    for (const id of ['A', 'B']) {
      this.stations.set(id,
        new Station(id, join(this.root, 'stations', id), this.keys[id],
          { maxOfflinePerStation: config.maxOfflinePerStation }));
    }
    this.engine = new Engine(this.sealer, config);
    this.#wireGrantChanges();
    for (const entry of this.archive.entries) {
      const frame = entry.receipt;
      const key = entry.receipt.idempotencyKey ?? entry.hash;
      if (frame.channel === 'sealed') {
        this.sealer.accept(frame);
        this.engine.ingest(frame.record, { idempotencyKey: key });
      } else {
        this.engine.ingest(frame.record, { idempotencyKey: key });
      }
    }
    this.rounds = existsSync(join(this.root, 'rounds.json'))
      ? new Map(Object.entries(JSON.parse(readFileSync(join(this.root, 'rounds.json'), 'utf8'))))
      : new Map();
    if (existsSync(join(this.root, 'trays.json'))) {
      this.trays = new Map(Object.entries(JSON.parse(
        readFileSync(join(this.root, 'trays.json'), 'utf8'))));
    }
    await this.#startRelay();
    return this;
  }

  // 引擎是授权状态的唯一权威；它把授权置为生效时，回写工位本地状态，
  // 这样工位在断网曝光时能认出已生效授权。
  #wireGrantChanges() {
    const engine = this.engine;
    for (const grant of engine.grants) this.#mirrorGrant(grant);
    const originalIngest = engine.ingest.bind(engine);
    engine.ingest = (record, opts) => {
      const result = originalIngest(record, opts);
      for (const grant of engine.grants) this.#mirrorGrant(grant);
      return result;
    };
  }

  #mirrorGrant(grant) {
    const deviceId = grant.record.device;
    const station = this.stations.get(deviceId);
    if (!station) return;
    const local = station.state.grants.find((g) => g.grantId === grant.record.grantId);
    if (local && local.state !== grant.state) {
      local.state = grant.state;
      station.save();
    }
  }

  async #startRelay() {
    // 回环服务器收到帧后经 #route 落引擎/金库，并回确认帧；客户端 drain 等到全部处理完。
    this.server = await startRelay((frame) => {
      const result = this.#route(frame);
      return {
        channel: 'ack',
        ackFor: frame.idempotencyKey
          ?? `${frame.channel}:${frame.session ?? '?'}:${frame.record?.kind ?? '?'}`,
        ok: true,
        result: result ?? null,
      };
    });
    const { port } = this.server.address();
    this.client = openClient(port, () => {});
  }

  async close() {
    await this.client?.end().catch(() => {});
    await new Promise((r) => this.server.close(r));
  }

  #route(frame) {
    if (!frame || !frame.channel) throw new Error('非法帧：缺少 channel');
    if (frame.channel === 'sealed') {
      const result = this.sealer.accept(frame);
      this.engine.ingest(frame.record); // 证据表登记，但原始读数仍只在金库可读
      this.archive.append('sealed-frame', frame, { idempotencyKey: frame.record.id });
      return result;
    }
    const key = frame.idempotencyKey
      ?? `evt:${frame.channel}:${frame.session ?? '?'}:${this.archive.entries.length}`;
    const r = this.engine.ingest(frame.record, { idempotencyKey: key });
    this.archive.append('event-frame', frame, { idempotencyKey: key });
    return r;
  }

  // 新托盘再开一轮：物理身份 material 不可补制，alias 只在托盘内有意义。
  newRound({ round, trayId, materials, stationId }) {
    if ([...this.rounds.values()].some((r) => r.round === round)) {
      throw new Error(`试验代号 ${round} 已存在`);
    }
    const tray = {
      trayId,
      slots: materials.map((material, i) => ({
        material,
        alias: `${trayId}/${i + 1}`,
        role: 'blind',
        round,
      })),
    };
    this.trays.set(trayId, tray);
    const roundInfo = { round, trayId, materials, openedAt: this.engine.sequence, stationId };
    this.rounds.set(randomId('round'), roundInfo);
    writeFileSync(join(this.root, 'rounds.json'),
      JSON.stringify(Object.fromEntries(this.rounds), null, 2));
    writeFileSync(join(this.root, 'trays.json'),
      JSON.stringify(Object.fromEntries(this.trays), null, 2));
    return { tray, round: roundInfo };
  }

  station(id) {
    const s = this.stations.get(id);
    if (!s) throw new Error(`未知工位 ${id}`);
    return s;
  }

  prepare(id, slot) {
    return this.station(id).prepare(slot);
  }

  async install(id, slot) {
    const station = this.station(id);
    const receipt = station.install(slot); // 先落工位日志与待发缓存
    if (station.state.online) await this.flush(id); // 在线：装载读回立即上总线
    return receipt;
  }

  authorize(id, { material, role, window }) {
    const grant = this.desk.authorize({ material, role, window });
    const withDevice = { ...grant, device: id };
    this.station(id).receiveGrant(withDevice);
    this.#route({ channel: 'events', session: 'desk', record: withDevice });
    return grant;
  }

  expose(id, req) {
    return this.station(id).expose(req); // 先落工位日志/缓存，flush 时才联网
  }

  async flush(id) {
    const station = this.station(id);
    const result = await station.flush((frame, idempotencyKey) => {
      this.client.send({ ...frame, idempotencyKey });
      return this.client.drain();
    });
    const attest = station.attestSynced();
    if (attest) this.#route({ channel: 'events', session: id, record: attest });
    // 把每帧送达时的工位同步序号登记给引擎，供签发时判定同步水位。
    for (const { record, syncSeq } of result.delivered) {
      this.engine.noteDelivery({ device: id, kind: record.kind, id: record.id, syncSeq });
    }
    return result;
  }

  tuningInput(req) {
    const record = this.desk.tuningInput(req);
    this.#route({ channel: 'events', session: 'desk', record });
    return record;
  }

  view(exposureId) {
    const record = this.desk.view(exposureId);
    this.#route({ channel: 'events', session: 'desk', record });
    return record;
  }

  lock(params, training = []) {
    const volume = this.#config().deskVolumes[params];
    if (!volume) throw new Error(`参数 ${params} 没有校正倍率，无法锁定`);
    const record = this.desk.lock({ params, training, volume });
    this.#route({ channel: 'events', session: 'desk', record });
    return record;
  }

  unseal(capture) {
    const record = this.desk.unseal(capture);
    const result = this.#route({ channel: 'events', session: 'desk', record });
    return result;
  }

  issue() {
    return this.engine.issue();
  }

  // 工位证明本启动轮次以前的缓存已全部同步；走总线归档，resume 后仍有效。
  attest(id) {
    const record = this.station(id).attestSynced();
    if (!record) throw new Error(`${id} 仍有待发缓存或处于断网，不能出具同步证明`);
    this.#route({ channel: 'events', session: id, record });
    return record;
  }

  reReview() {
    return this.engine.reReview();
  }

  nextFor(id, round) {
    return this.engine.nextForStation(id, round);
  }

  trace(exposureId) {
    return this.engine.trace(exposureId);
  }

  reconcile() {
    return this.engine.reconcile();
  }

  status() {
    return {
      sequence: this.engine.sequence,
      locks: this.engine.locks.map((l) => ({ mark: l.record.mark, params: l.record.params })),
      unseals: this.engine.unseals.map((u) => ({
        opened: u.opened, blocked: u.blocked,
      })),
      evidence: [...this.engine.evidence.keys()],
      taintedMaterials: [...this.engine.taint.keys()],
      grants: this.engine.grants.map((g) => ({
        grantId: g.record.grantId, material: g.record.material, state: g.state,
      })),
      vault: [...this.sealer.vault.keys()],
      stations: [...this.stations.values()].map((s) => ({
        id: s.id, boot: s.state.boot, online: s.state.online,
        outbox: s.state.outbox.length, offlineUsed: s.state.offlineUsed,
      })),
    };
  }

  // 导入同结构资料目录（fixtures）：按 events 原顺序回放，sealed 同时入封存金库与引擎，
  // 并全部落现场总线归档，保证 resume 后状态可完整重建。
  importRecords(records) {
    const report = [];
    records.events.forEach((record, i) => {
      const frame = {
        channel: record.kind === 'sealed' ? 'sealed' : 'events',
        session: record.device ?? 'fixture',
        record,
        idempotencyKey: `import:${i}:${record.kind}:${record.id ?? record.mark ?? ''}`,
      };
      report.push(this.#route(frame));
    });
    return report;
  }

  static reset(root) {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }

  // 便于测试检查帧签名链。
  archiveReceipts() {
    return this.archive.receipts();
  }

  verifyFrameSignature(entry) {
    const signed = { prev: entry.prev, receipt: entry.receipt };
    return hmacHex(this.keys.bus, canonical(signed)) === entry.sig;
  }

  listData() {
    return readdirSync(this.root, { recursive: true }).sort();
  }
}
