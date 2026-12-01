// 领域引擎：按到达顺序消费设备回执，维护物理材料身份、曝光证据、污染台账与锁定/开盲状态。
// 引擎是纯逻辑：不直接碰文件，全部状态可由事件流重建；sealed 内容只存在封存端金库。
import { verdict } from './spectrum.mjs';

export class Engine {
  constructor(sealer, { deskVolumes = {}, comparison } = {}) {
    this.sealer = sealer;
    this.deskVolumes = deskVolumes;
    this.comparison = comparison; // { tolerancePct, controls }
    this.aliases = new Map(); // alias -> material（alias 可换，material 不变）
    this.installs = new Map(); // `${device}:${boot}` -> 最新装载读回
    this.materialInstalls = new Map(); // material -> [读回]
    this.evidence = new Map(); // exposureId -> 证据
    this.taint = new Map(); // material -> [{ exposureId, round, deskMark, arrivedAfterLock, reason }]
    this.locks = [];
    this.unseals = [];
    this.grants = [];
    this.attestations = [];
    this.reviews = []; // 结论重审记录
    this.seenFrames = new Map(); // 帧幂等键 -> 已返回结果
    this.deliverySeq = new Map(); // `${device}:${exposureId}` -> 送达时工位同步序号
    this.sequence = 0;
  }

  // 登记一帧送达总线时工位的同步序号。
  noteDelivery({ device, kind, id, syncSeq }) {
    if (id !== undefined && (kind === 'sealed' || kind === 'spectrum')) {
      this.deliverySeq.set(`${device}:${id}`, syncSeq);
    }
  }

  get currentLock() {
    return this.locks.at(-1) ?? null;
  }

  // 主入口：events 通道的一条记录。
  ingest(record, { arrivedAt = ++this.sequence, idempotencyKey = null } = {}) {
    if (idempotencyKey && this.seenFrames.has(idempotencyKey)) {
      return { kind: 'duplicate-frame', idempotencyKey };
    }
    const result = this.#dispatch(record, arrivedAt);
    if (idempotencyKey) this.seenFrames.set(idempotencyKey, result);
    return result;
  }

  #dispatch(record, arrivedAt) {
    const stamp = { arrivedAt, record };
    switch (record.kind) {
      case 'prepare':
        this.aliases.set(record.alias, record.material);
        return { kind: 'prepare', material: record.material };
      case 'install':
        return this.#ingestInstall(record, arrivedAt);
      case 'sealed':
        return this.#ingestSealed(record, arrivedAt);
      case 'spectrum':
        return this.#ingestSpectrum(record, arrivedAt);
      case 'tuningInput':
        return this.#ingestTuningInput(record, arrivedAt);
      case 'view':
        return this.#ingestView(record);
      case 'authorize':
        return this.#ingestAuthorize(record, arrivedAt);
      case 'lock':
        return this.#ingestLock(record);
      case 'unseal':
        return this.#ingestUnseal(record, arrivedAt);
      case 'syncAttest':
        this.attestations.push(stamp);
        return { kind: 'syncAttest', device: record.device, boot: record.boot };
      default:
        throw new Error(`未知回执种类 ${record.kind}`);
    }
  }

  #ingestInstall(record, arrivedAt) {
    this.aliases.set(record.alias, record.material);
    const key = `${record.device}:${record.boot}`;
    const prior = this.installs.get(key);
    this.installs.set(key, record);
    const list = this.materialInstalls.get(record.material) ?? [];
    list.push({ arrivedAt, record });
    this.materialInstalls.set(record.material, list);
    // 同工位同材料同角色的待生效授权，在装载读回到达后才转为生效。
    for (const g of this.grants) {
      if (g.state === 'awaiting-readback' && g.record.material === record.material
        && g.record.role === record.role
        && (!g.record.device || g.record.device === record.device)) {
        g.state = 'effective';
        g.satisfiedBy = key;
      }
    }
    return { kind: 'install', material: record.material, replaced: Boolean(prior) };
  }

  #materialForSealed(record) {
    const install = this.installs.get(`${record.device}:${record.boot}`);
    if (!install) {
      throw new Error(`sealed 曝光 ${record.id} 找不到 ${record.device} boot=${record.boot} 的装载读回，无法收束到物理批`);
    }
    if (install.round !== record.round) {
      throw new Error(`sealed 曝光 ${record.id} 的试验代号 ${record.round} 与装载读回 ${install.round} 不符`);
    }
    return install;
  }

  #ingestSealed(record, arrivedAt) {
    const existing = this.evidence.get(record.id);
    if (existing) {
      if (JSON.stringify(existing.photons) !== JSON.stringify(record.photons)) {
        throw new Error(`曝光 id ${record.id} 内容冲突，疑似重放攻击`);
      }
      existing.replays.push(arrivedAt);
      return { kind: 'replay', id: record.id };
    }
    const install = this.#materialForSealed(record);
    const ev = {
      id: record.id,
      channel: 'sealed',
      device: record.device,
      boot: record.boot,
      round: record.round,
      material: install.material,
      alias: install.alias,
      role: install.role,
      photons: record.photons,
      backing: record.backing ?? null,
      arrivedAt,
      replays: [],
      unsealedAt: null,
      conclusion: null,
    };
    this.evidence.set(record.id, ev);
    return { kind: 'sealed', id: record.id, material: ev.material };
  }

  #ingestSpectrum(record, arrivedAt) {
    const existing = this.evidence.get(record.id);
    if (existing) {
      existing.replays.push(arrivedAt);
      return { kind: 'replay', id: record.id };
    }
    // tune 角色的端上有本地读能力；无法证明是否实际读出时，按已暴露处理。
    const install = this.installs.get(`${record.device}:${record.boot}`);
    const material = record.slot?.material ?? install?.material;
    const round = record.slot?.round ?? install?.round ?? record.round;
    if (!material) throw new Error(`spectrum ${record.id} 无法确定物理材料`);
    const ev = {
      id: record.id,
      channel: 'spectrum',
      device: record.device,
      boot: record.boot,
      round,
      material,
      alias: record.slot?.alias ?? install?.alias ?? null,
      role: 'tune',
      photons: record.photons,
      deskMark: record.deskMark ?? null,
      arrivedAt,
      replays: [],
      viewed: false,
    };
    this.evidence.set(record.id, ev);
    this.#markTaint(ev, arrivedAt, 'tune-role-local-read-capability');
    return { kind: 'spectrum', id: record.id, material };
  }

  #ingestTuningInput(record, arrivedAt) {
    const ev = {
      id: record.id,
      channel: 'tuningInput',
      device: 'desk',
      material: record.material,
      photons: record.photons,
      deskMark: record.mark,
      arrivedAt,
      viewed: true,
      replays: [],
    };
    this.evidence.set(record.id, ev);
    this.taint.set(record.material, [
      ...(this.taint.get(record.material) ?? []),
      {
        exposureId: record.id,
        round: null,
        deskMark: record.mark,
        arrivedAt,
        arrivedAfterLock: this.#arrivedAfterLock(arrivedAt),
        reason: 'tuning-input-on-desk',
      },
    ]);
    return { kind: 'tuningInput', id: record.id, material: record.material };
  }

  #ingestView(record) {
    // view 是确知已读：按 exposureId 或训练 id 找到证据。
    const ev = this.evidence.get(record.exposureId);
    if (ev) ev.viewed = true;
    return { kind: 'view', exposureId: record.exposureId, confirmedRead: Boolean(ev) };
  }

  #ingestAuthorize(record, arrivedAt) {
    const entry = { record, arrivedAt, state: 'awaiting-readback', satisfiedBy: null };
    this.grants.push(entry);
    // 补判：授权到达前若已有同材料同角色的装载读回（有来源时还要求同工位），立即生效。
    for (const install of this.installs.values()) {
      if (install.material === record.material && install.role === record.role
        && (!record.device || install.device === record.device)) {
        entry.state = 'effective';
        entry.satisfiedBy = `${install.device}:${install.boot}`;
      }
    }
    return { kind: 'authorize', grantId: record.grantId ?? `mark-${record.mark}`, state: entry.state };
  }

  #ingestLock(record) {
    if (this.locks.some((l) => l.record.mark >= record.mark)) {
      throw new Error(`锁定水位 ${record.mark} 非单调递增`);
    }
    const lock = {
      record,
      arrivedAt: this.sequence + 1,
      trainingMaterials: (record.training ?? [])
        .map((id) => this.evidence.get(id)?.material)
        .filter(Boolean),
    };
    this.locks.push(lock);
    // 锁定即冻结：把锁定时已知的全部污染固化到该版参数上。
    for (const t of this.taint.values()) {
      for (const item of t) item.knownAtLock = item.arrivedAt <= lock.arrivedAt;
    }
    return { kind: 'lock', params: record.params, mark: record.mark };
  }

  #ingestUnseal(record, arrivedAt) {
    if (!this.currentLock) throw new Error('负责人尚未锁定参数，禁止开盲');
    const lock = this.currentLock;
    const opened = [];
    const blocked = [];
    for (const id of record.capture) {
      const ev = this.evidence.get(id);
      if (!ev || ev.channel !== 'sealed') {
        blocked.push({ id, reason: 'not-a-sealed-exposure' });
        continue;
      }
      if (ev.unsealedAt !== null) {
        opened.push(ev); // 同轮按规程重复开盲：幂等认可，不重判
        continue;
      }
      const problems = this.#blindnessProblems(ev, lock, arrivedAt);
      if (problems.length) {
        blocked.push({ id, material: ev.material, reasons: problems });
        continue;
      }
      ev.unsealedAt = arrivedAt;
      // 此刻才真正从封存端金库取出原始读数。
      this.sealer.read(id, 'unseal');
      opened.push(ev);
    }
    const unseal = { record, arrivedAt, opened: opened.map((e) => e.id), blocked };
    this.unseals.push(unseal);
    return { kind: 'unseal', opened: unseal.opened, blocked };
  }

  #arrivedAfterLock(arrivedAt) {
    const lock = this.currentLock;
    return Boolean(lock && arrivedAt > lock.arrivedAt);
  }

  #markTaint(ev, arrivedAt, reason) {
    const lock = this.currentLock;
    this.taint.set(ev.material, [
      ...(this.taint.get(ev.material) ?? []),
      {
        exposureId: ev.id,
        round: ev.round,
        deskMark: ev.deskMark ?? null,
        arrivedAt,
        arrivedAfterLock: Boolean(lock && arrivedAt > lock.arrivedAt),
        reason,
      },
    ]);
  }

  // 一份盲样证据对某版锁定参数是否仍独立。
  #blindnessProblems(ev, lock, atArrival) {
    const problems = [];
    const items = this.taint.get(ev.material) ?? [];
    for (const t of items) {
      // 1) 任一更早/其它试验轮次进入过调参渠道 → 永久失去盲样资格（物理身份为准，换编号无效）。
      if (t.round !== null && t.round !== ev.round) {
        problems.push(`material-${ev.material}-tuned-in-other-round-${t.round}`);
      }
      // 2) 同轮、且在开盲判定前已经到达的污染，desk 水位早于锁定水位 → 锁定前有读取机会。
      if (t.round === ev.round && t.arrivedAt <= atArrival
        && t.deskMark !== null && t.deskMark < lock.record.mark) {
        problems.push('desk-had-read-opportunity-before-lock');
      }
    }
    if (lock.trainingMaterials.includes(ev.material)) {
      problems.push('material-used-in-locked-training-set');
    }
    return [...new Set(problems)];
  }

  // 开盲后签发验证结论；在回执延迟时区分“可独立比较”与“待核查”。
  issue(lock = this.currentLock) {
    if (!lock) throw new Error('尚无锁定参数');
    const volume = lock.record.volume ?? this.deskVolumes[lock.record.params];
    if (!volume) throw new Error(`参数 ${lock.record.params} 缺少校正倍率`);
    const { tolerancePct, controls } = this.comparison;
    const independent = [];
    const pending = [];
    for (const ev of this.evidence.values()) {
      if (ev.channel !== 'sealed' || ev.unsealedAt === null) continue;
      const v = verdict(ev.photons, volume, controls[ev.material], tolerancePct);
      const problems = this.#blindnessProblems(ev, lock, this.sequence);
      // 同步判定：实时帧按送达序号与证明水位比较；无送达追踪（资料回放/测试）
      // 时，只要该工位出具过同步证明即视为已同步。
      const deliveredSeq = this.deliverySeq.get(`${ev.device}:${ev.id}`);
      const deviceAttests = this.attestations
        .filter((a) => a.record.device === ev.device)
        .map((a) => a.record);
      const attest = deliveredSeq === undefined
        ? deviceAttests.at(-1)
        : deviceAttests.filter((a) => a.syncSeq >= deliveredSeq).at(-1);
      const synced = Boolean(attest);
      const base = {
        exposureId: ev.id,
        material: ev.material,
        round: ev.round,
        corrected: v.corrected,
        channels: v.channels,
        numericPass: v.pass,
      };
      if (problems.length) {
        pending.push({ ...base, status: 'blocked', reasons: problems });
      } else if (!synced) {
        // 工位尚未证明该证据所在水位以前的缓存已同步：可能还有晚到的调参回执。
        pending.push({ ...base, status: 'pending-sync-attestation', device: ev.device });
      } else {
        independent.push({ ...base, status: 'final', verdict: v.pass ? 'pass' : 'fail' });
      }
    }
    return {
      params: lock.record.params,
      lockMark: lock.record.mark,
      issuedAt: this.sequence,
      independent,
      pending,
      sealedNotUnsealed: [...this.evidence.values()]
        .filter((e) => e.channel === 'sealed' && e.unsealedAt === null)
        .map((e) => ({ exposureId: e.id, material: e.material, round: e.round })),
    };
  }

  // 晚到回执到达后调用：说明先前签发中哪些结论需要重审。
  reReview() {
    const lock = this.currentLock;
    if (!lock) return { reviews: [] };
    const changes = [];
    for (const ev of this.evidence.values()) {
      if (ev.channel !== 'sealed' || ev.unsealedAt === null) continue;
      const problems = this.#blindnessProblems(ev, lock, this.sequence);
      const prior = ev.conclusion;
      if (problems.length && prior?.status !== 'contaminated') {
        ev.conclusion = { status: 'contaminated', reasons: problems, at: this.sequence };
        changes.push({
          exposureId: ev.id,
          material: ev.material,
          previousVerdict: prior?.verdict ?? 'independent-pending',
          action: 'withdraw-independence',
          reasons: problems,
        });
      } else if (!problems.length && prior?.status === 'contaminated') {
        ev.conclusion = null;
        changes.push({ exposureId: ev.id, material: ev.material, action: 'restore' });
      }
    }
    const review = { at: this.sequence, lockMark: lock.record.mark, changes };
    this.reviews.push(review);
    return review;
  }

  // 某工位挂起时下一步还能采什么：未污染、未在当前轮占用、且授权/离线配额允许。
  nextForStation(deviceId, round) {
    const knownMaterials = new Set([...this.materialInstalls.keys()]);
    const tainted = new Set([...this.taint.keys()]);
    const inRound = new Set(
      [...this.materialInstalls.entries()]
        .flatMap(([material, list]) =>
          list.some((x) => x.record.round === round && x.record.device === deviceId)
            ? [material] : []),
    );
    const candidates = [...knownMaterials]
      .filter((m) => !tainted.has(m))
      .map((material) => {
        const grant = this.grants.find(
          (g) => g.record.device === deviceId && g.record.material === material
            && g.record.role === 'blind',
        );
        const alreadyPlanned = inRound.has(material);
        return {
          material,
          alreadyPlannedThisRound: alreadyPlanned,
          grantState: grant ? grant.state : 'none',
          canExposeNow: alreadyPlanned
            ? 'already-installed'
            : grant
              ? (grant.state === 'effective' ? 'yes' : 'awaiting-readback')
              : 'offline-quota-only',
        };
      });
    return { device: deviceId, round, candidates };
  }

  // 一份旧结论依赖哪些真实曝光，以及光谱怎样独立重算。
  trace(exposureId) {
    const ev = this.evidence.get(exposureId);
    if (!ev) throw new Error(`未知曝光 ${exposureId}`);
    const install = this.installs.get(`${ev.device}:${ev.boot}`);
    const lock = this.currentLock;
    const volume = lock?.record.volume ?? this.deskVolumes[lock?.record.params];
    return {
      exposure: {
        id: ev.id,
        channel: ev.channel,
        device: ev.device,
        boot: ev.boot,
        round: ev.round,
        material: ev.material,
        backing: ev.backing,
        replays: ev.replays.length,
      },
      loadReadback: install ?? null,
      sameMaterialAllReadbacks: this.materialInstalls.get(ev.material)?.map((x) => x.record) ?? [],
      taint: this.taint.get(ev.material) ?? [],
      recomputation: lock && this.comparison.controls[ev.material]
        ? verdict(ev.photons, volume, this.comparison.controls[ev.material],
          this.comparison.tolerancePct)
        : null,
      lock: lock ? { params: lock.record.params, mark: lock.record.mark } : null,
    };
  }

  // 断网读数与返回时实际装载信息收束到同一物理批：返回每个 sealed 证据的绑定核对。
  reconcile() {
    return [...this.evidence.values()]
      .filter((e) => e.channel === 'sealed')
      .map((e) => {
        const install = this.installs.get(`${e.device}:${e.boot}`);
        return {
          exposureId: e.id,
          device: e.device,
          boot: e.boot,
          round: e.round,
          material: e.material,
          boundAlias: install?.alias ?? null,
          consistent: Boolean(install && install.material === e.material
            && install.round === e.round),
          replays: e.replays.length,
        };
      });
  }
}
