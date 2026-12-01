import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Sealer } from '../lib/devices.mjs';
import { Engine } from '../lib/engine.mjs';

// 晚到事件：B 的 boot3 调参（deskMark 37/39 早于锁定水位 41）与 a4 重放。
const LATE_INDEXES = new Set([7, 8, 9]);

async function buildEngine({ includeLate = true } = {}) {
  const records = JSON.parse(await readFile(
    new URL('../fixtures/records.json', import.meta.url), 'utf8'));
  const sealer = new Sealer();
  const engine = new Engine(sealer, {
    deskVolumes: records.deskVolumes,
    comparison: records.comparison,
  });
  const result = { sealed: [], events: [] };
  const feed = (record) => {
    if (record.kind === 'sealed') {
      result.sealed.push(sealer.accept({ channel: 'sealed', session: record.device, record }));
      result.events.push(engine.ingest(record));
    } else {
      result.events.push(engine.ingest(record));
    }
  };
  records.events.forEach((record, i) => {
    if (!LATE_INDEXES.has(i)) feed(record);
  });
  if (includeLate) records.events.forEach((record, i) => {
    if (LATE_INDEXES.has(i)) feed(record);
  });
  return { records, sealer, engine, result };
}

test('sealed 通道只有封存端能读，开盲前 desk 读取被拒', async () => {
  const { sealer } = await buildEngine();
  assert.throws(() => sealer.read('a4', 'desk'), /拒绝 desk/);
  assert.deepEqual(sealer.read('a4', 'unseal').photons, [102, 94, 120]);
});

test('重复曝光是重放而非新数据，且内容冲突会被发现', async () => {
  const { result, engine } = await buildEngine();
  const replays = result.events.filter((r) => r.kind === 'replay');
  assert.equal(replays.length, 1);
  assert.equal(replays[0].id, 'a4');
  assert.equal(engine.evidence.size, 5); // a4 b8 old4 new1 t8，重放不新增
  assert.throws(() => engine.ingest({
    device: 'A', kind: 'sealed', boot: 8, round: 2, id: 'a4', photons: [1, 1, 1],
  }), /内容冲突/);
});

test('装载读回把曝光收束到物理材料；prepare 不构成读回', async () => {
  const { engine } = await buildEngine();
  const bound = Object.fromEntries(engine.reconcile().map((r) => [r.exposureId, r]));
  assert.equal(bound.a4.material, 'X7');
  assert.equal(bound.a4.boundAlias, 'red/1');
  assert.equal(bound.b8.material, 'X8');
  assert.equal(bound.new1.material, 'X9');
  assert.ok(bound.a4.consistent && bound.b8.consistent && bound.new1.consistent);
  assert.throws(() => new Engine(new Sealer()).ingest({
    device: 'A', kind: 'sealed', boot: 99, round: 1, id: 'x', photons: [1, 2, 3],
  }), /找不到.*装载读回/);
});

test('同一物理条码跨托盘换别名，污染仍按材料身份生效', async () => {
  const { engine } = await buildEngine();
  // X7 先以 red/1 盲样出现，后以 blue/1 调参角色出现
  assert.equal(engine.aliases.get('red/1'), 'X7');
  assert.equal(engine.aliases.get('blue/1'), 'X7');
  const taint = engine.taint.get('X7');
  assert.ok(taint.some((t) => t.exposureId === 'old4' && t.round === 4));
  assert.ok(taint.some((t) => t.reason === 'tune-role-local-read-capability'));
});

test('有调参读取能力但无法证明实际读出，按已暴露处理', async () => {
  const { engine } = await buildEngine();
  const old4 = engine.evidence.get('old4');
  assert.equal(old4.channel, 'spectrum');
  assert.equal(old4.viewed, false); // 没有任何 view 回执
  assert.ok(engine.taint.get('X7').some((t) => t.exposureId === 'old4'));
});

test('没有装载读回的授权保持未生效', async () => {
  const { engine } = await buildEngine();
  const x9 = engine.grants.find((g) => g.record.material === 'X9');
  assert.equal(x9.state, 'awaiting-readback');
  assert.equal(x9.satisfiedBy, null);
});

test('锁定水位单调，开盲只接受锁定后的捕获', async () => {
  const { engine } = await buildEngine();
  assert.throws(() => engine.ingest({ device: 'desk', kind: 'lock', mark: 40, params: 'px', training: [] }),
    /非单调/);
  const unseal = engine.unseals.at(-1);
  assert.deepEqual(unseal.opened, ['a4', 'b8']);
  assert.deepEqual(unseal.blocked, []);
});

test('锁定前晚到的调参回执使同材料盲样失去独立性，开盲被拦', async () => {
  const sealer = new Sealer();
  const engine = new Engine(sealer);
  engine.ingest({ device: 'B', kind: 'install', boot: 5, material: 'X9', alias: 'blue/2', role: 'blind', round: 1 });
  engine.ingest({ device: 'B', kind: 'sealed', boot: 5, round: 1, id: 'new1', photons: [111, 101, 121] });
  // 锁定先发生
  engine.ingest({ device: 'desk', kind: 'lock', mark: 41, params: 'p3', training: [], volume: [1, 1, 1] });
  // 晚到：desk 水位 39 早于锁定，但到达晚
  engine.ingest({ device: 'B', kind: 'install', boot: 3, material: 'X9', alias: 'blue/1', role: 'tune', round: 1, deskMark: 37 });
  const r = engine.ingest({
    device: 'B', kind: 'spectrum', boot: 3, round: 1, id: 'old9',
    photons: [104, 95, 116], deskMark: 39,
    slot: { material: 'X9', alias: 'blue/1', role: 'tune', round: 1, boot: 3 },
  });
  assert.equal(r.kind, 'spectrum');
  const out = engine.ingest({ device: 'desk', kind: 'unseal', mark: 42, capture: ['new1'] });
  assert.equal(out.opened.length, 0);
  assert.ok(out.blocked[0].reasons.some((x) => x.includes('read-opportunity')));
});

test('同轮规程开盲不取消对已锁参数的独立性；其它轮次调参永久污染', async () => {
  const sealer = new Sealer();
  const engine = new Engine(sealer, {
    deskVolumes: { p3: [1, 1, 1] },
    comparison: { tolerancePct: [50, 50, 50], controls: { X8: [100, 100, 100] } },
  });
  engine.ingest({ device: 'B', kind: 'install', boot: 4, material: 'X8', alias: 'red/2', role: 'blind', round: 1 });
  engine.ingest({ device: 'B', kind: 'sealed', boot: 4, round: 1, id: 'b8', photons: [99, 106, 110] });
  engine.ingest({ device: 'desk', kind: 'lock', mark: 41, params: 'p3', training: [], volume: [1, 1, 1] });
  engine.ingest({ device: 'desk', kind: 'unseal', mark: 42, capture: ['b8'] });
  // 同轮开盲后再出现同轮调参（水位在锁定后）不追溯污染
  engine.ingest({ device: 'B', kind: 'install', boot: 9, material: 'X8', alias: 'r2', role: 'tune', round: 1, deskMark: 50 });
  engine.ingest({
    device: 'B', kind: 'spectrum', boot: 9, round: 1, id: 'later', deskMark: 51,
    photons: [1, 2, 3],
    slot: { material: 'X8', alias: 'r2', role: 'tune', round: 1, boot: 9 },
  });
  const trace = engine.trace('b8');
  // b8 本身仍是干净盲样；污染条目存在但属于锁定后同轮，不进开盲阻断条件
  assert.ok(trace.taint.every((t) => t.arrivedAfterLock));
  const out = engine.ingest({ device: 'desk', kind: 'unseal', mark: 52, capture: ['b8'] });
  // 已开盲过的 b8 再次开盲会再次通过闸门（同轮规程开盲不取消独立性）
  assert.deepEqual(out.opened, ['b8']);
});

test('签发给出独立可比较部分与待核查部分，数值判定按锁定倍率重算', async () => {
  const { engine } = await buildEngine({ includeLate: false });
  // 两个工位都出具同步证明后，a4/b8 才可定稿
  engine.ingest({ device: 'A', kind: 'syncAttest', boot: 8 });
  engine.ingest({ device: 'B', kind: 'syncAttest', boot: 5 });
  const report = engine.issue();
  const byId = Object.fromEntries(report.independent.map((r) => [r.exposureId, r]));
  assert.deepEqual(report.independent.map((r) => r.exposureId).sort(), ['a4', 'b8']);
  // a4 第三通道 120*0.98=117.6 对照 114，偏差 3.16% > 3% → fail
  assert.equal(byId.a4.verdict, 'fail');
  assert.equal(byId.a4.channels[2].pass, false);
  // b8 各通道在容差内 → pass
  assert.equal(byId.b8.verdict, 'pass');
  // new1 已封存未开盲，只在待开盲清单
  assert.deepEqual(report.sealedNotUnsealed.map((r) => r.exposureId), ['new1']);
});

test('没有同步证明时结论保持待核查', async () => {
  const { engine } = await buildEngine({ includeLate: false });
  const report = engine.issue();
  assert.equal(report.independent.length, 0);
  assert.deepEqual(report.pending.map((p) => p.exposureId).sort(), ['a4', 'b8']);
  assert.ok(report.pending.every((p) => p.status === 'pending-sync-attestation'));
});

test('实时帧按送达序号与证明水位比较：水位不足时待核查，追上后定稿', () => {
  const sealer = new Sealer();
  const engine = new Engine(sealer, {
    deskVolumes: { p3: [1, 1, 1] },
    comparison: { tolerancePct: [50, 50, 50], controls: { X8: [100, 100, 100] } },
  });
  engine.ingest({ device: 'A', kind: 'install', boot: 0, material: 'X8', alias: 'r/1', role: 'blind', round: 1 });
  engine.ingest({ device: 'A', kind: 'sealed', boot: 0, round: 1, id: 'b1', photons: [99, 106, 110] });
  engine.noteDelivery({ device: 'A', kind: 'sealed', id: 'b1', syncSeq: 5 });
  engine.ingest({ device: 'desk', kind: 'lock', mark: 1, params: 'p3', training: [], volume: [1, 1, 1] });
  engine.ingest({ device: 'desk', kind: 'unseal', mark: 2, capture: ['b1'] });
  engine.ingest({ device: 'A', kind: 'syncAttest', boot: 0, syncSeq: 3 });
  let report = engine.issue();
  assert.equal(report.independent.length, 0);
  assert.equal(report.pending[0].status, 'pending-sync-attestation');
  engine.ingest({ device: 'A', kind: 'syncAttest', boot: 0, syncSeq: 5 });
  report = engine.issue();
  assert.equal(report.independent.length, 1);
});

test('晚到污染触发重审，说明先前哪些结论需要撤回', async () => {
  const sealer = new Sealer();
  const engine = new Engine(sealer, {
    deskVolumes: { p3: [1.02, 1.01, 0.98] },
    comparison: {
      tolerancePct: [3, 4, 3],
      controls: { X7: [104, 97, 114], X8: [102, 108, 108] },
    },
  });
  const base = [
    { device: 'A', kind: 'install', boot: 8, material: 'X7', alias: 'red/1', role: 'blind', round: 2 },
    { device: 'B', kind: 'install', boot: 4, material: 'X8', alias: 'red/2', role: 'blind', round: 1 },
    { device: 'A', kind: 'sealed', boot: 8, round: 2, id: 'a4', photons: [102, 94, 120] },
    { device: 'B', kind: 'sealed', boot: 4, round: 1, id: 'b8', photons: [99, 106, 110] },
    { device: 'desk', kind: 'lock', mark: 41, params: 'p3', training: [], volume: [1.02, 1.01, 0.98] },
    { device: 'desk', kind: 'unseal', mark: 42, capture: ['a4', 'b8'] },
    { device: 'A', kind: 'syncAttest', boot: 8 },
    { device: 'B', kind: 'syncAttest', boot: 4 },
  ];
  for (const r of base) {
    if (r.kind === 'sealed') {
      sealer.accept({ channel: 'sealed', session: r.device, record: r });
      engine.ingest(r);
    } else engine.ingest(r);
  }
  const first = engine.issue();
  assert.equal(first.independent.length, 2);
  // 晚到的 B boot3 调参：X7 在另一轮进入调参渠道
  engine.ingest({ device: 'B', kind: 'install', boot: 3, material: 'X7', alias: 'blue/1', role: 'tune', round: 4, deskMark: 37 });
  engine.ingest({
    device: 'B', kind: 'spectrum', boot: 3, round: 4, id: 'old4', deskMark: 39,
    photons: [104, 95, 116],
    slot: { material: 'X7', alias: 'blue/1', role: 'tune', round: 4, boot: 3 },
  });
  const review = engine.reReview();
  const change = review.changes.find((c) => c.exposureId === 'a4');
  assert.ok(change, 'a4 的独立性结论必须被撤回');
  assert.equal(change.action, 'withdraw-independence');
  // b8 不受影响
  assert.ok(!review.changes.some((c) => c.exposureId === 'b8'));
});

test('trace 给出结论依赖的真实曝光、全部同材料读回与独立重算', async () => {
  const { engine } = await buildEngine();
  const trace = engine.trace('a4');
  assert.equal(trace.exposure.material, 'X7');
  assert.equal(trace.loadReadback.alias, 'red/1');
  assert.ok(trace.sameMaterialAllReadbacks.length >= 2); // red/1 与 blue/1
  assert.equal(trace.recomputation.corrected[2], 117.6);
  assert.equal(trace.lock.params, 'p3');
});

test('挂起工位的下一步采样排除已污染材料与未生效授权', async () => {
  const { engine } = await buildEngine();
  // 新一轮视角：X9 尚未装载，授权没有装载读回，只能走离线配额
  const next = engine.nextForStation('B', 2);
  const materials = next.candidates.map((c) => c.material);
  assert.ok(!materials.includes('X7'), 'X7 已污染，不可再作盲样');
  const x9 = next.candidates.find((c) => c.material === 'X9');
  assert.equal(x9.grantState, 'none'); // fixtures 授权不带工位来源
  assert.equal(x9.canExposeNow, 'offline-quota-only');
  // 同一轮里已装载的材料在原轮查询中如实标注 already-installed
  const round1 = engine.nextForStation('B', 1).candidates.find((c) => c.material === 'X9');
  assert.equal(round1.alreadyPlannedThisRound, true);
});
