import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Lab } from '../lib/lab.mjs';

const COMPARISON = {
  tolerancePct: [3, 4, 3],
  controls: {
    X7: [104, 97, 114],
    X8: [102, 108, 108],
    X9: [110, 101, 117],
  },
};
const VOLUMES = { p3: [1.02, 1.01, 0.98] };

async function withLab(fn) {
  const root = await mkdtemp(join(tmpdir(), 'lab-e2e-'));
  const lab = await new Lab(root).open({
    deskVolumes: VOLUMES, comparison: COMPARISON, maxOfflinePerStation: 2,
  });
  try {
    await fn(lab, root);
  } finally {
    await lab.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('断网可完成先前获准曝光，重连后缓存经回环重发且幂等', async () => {
  await withLab(async (lab) => {
    lab.newRound({ round: 1, trayId: 'red', stationId: 'A', materials: ['X8'] });
    await lab.install('A', { material: 'X8', alias: 'red/1', role: 'blind', round: 1 });
    lab.authorize('A', { material: 'X8', role: 'blind' });
    // 断网：已生效授权仍可曝光，结果进本地缓存（install 在线时已上总线）
    lab.station('A').setOnline(false);
    const rec = lab.expose('A', { id: 'b8', photons: [99, 106, 110] });
    assert.equal(rec.backing.kind, 'grant');
    assert.equal(lab.station('A').state.outbox.length, 1); // 仅 sealed
    const offline = await lab.flush('A');
    assert.equal(offline.skipped, 'offline');
    // 重连重发
    lab.station('A').setOnline(true);
    const flushed = await lab.flush('A');
    assert.equal(flushed.delivered.length, 1);
    assert.equal(lab.station('A').state.outbox.length, 0);
    // 再 flush 不会产生重复证据
    await lab.flush('A');
    assert.equal(lab.engine.evidence.size, 1);
    assert.deepEqual(lab.reconcile().map((r) => [r.exposureId, r.material, r.consistent]),
      [['b8', 'X8', true]]);
  });
});

test('重启后缓存保留可重发；无装载读回的授权不生效，拒绝曝光', async () => {
  await withLab(async (lab) => {
    lab.station('B').setOnline(false);
    // 没有授权也没有装载：直接拒绝
    assert.throws(() => lab.expose('B', { id: 'x', photons: [1, 1, 1] }), /没有装载读回/);
    await lab.install('B', { material: 'X9', alias: 'blue/2', role: 'blind', round: 1 });
    // 离线配额内允许两次
    lab.expose('B', { id: 'n1', photons: [111, 101, 121] });
    lab.expose('B', { id: 'n2', photons: [110, 100, 120] });
    assert.throws(() => lab.expose('B', { id: 'n3', photons: [1, 1, 1] }), /离线配额/);
    // 重启：装载清空、boot 增加、缓存仍在
    const boot = lab.station('B').reboot();
    assert.equal(boot, 1);
    assert.equal(lab.station('B').state.installed, null);
    assert.ok(lab.station('B').state.outbox.length >= 3);
    assert.throws(() => lab.expose('B', { id: 'n4', photons: [1, 1, 1] }), /没有装载读回/);
    // 在线收到授权但没有重新 install：授权挂起
    lab.station('B').setOnline(true);
    lab.authorize('B', { material: 'X9', role: 'blind' });
    const g = lab.engine.grants.at(-1);
    assert.equal(g.state, 'awaiting-readback');
    assert.throws(() => lab.expose('B', { id: 'n4', photons: [1, 1, 1] }), /没有装载读回/);
    // 重新装载读回后授权生效
    await lab.install('B', { material: 'X9', alias: 'blue/2', role: 'blind', round: 1 });
    assert.equal(lab.engine.grants.at(-1).state, 'effective');
    lab.expose('B', { id: 'n4', photons: [109, 101, 117] });
    await lab.flush('B');
    assert.equal(lab.engine.evidence.has('n4'), true);
  });
});

test('完整锁定-开盲-签发-晚到污染-重审闭环', async () => {
  await withLab(async (lab) => {
    await lab.install('A', { material: 'X7', alias: 'red/1', role: 'blind', round: 2 });
    await lab.install('B', { material: 'X8', alias: 'red/2', role: 'blind', round: 1 });
    lab.expose('A', { id: 'a4', photons: [102, 94, 120] });
    lab.expose('B', { id: 'b8', photons: [99, 106, 110] });
    await lab.flush('A');
    await lab.flush('B');
    // 未锁定先开盲被拒
    assert.throws(() => lab.unseal(['a4']), /尚未锁定/);
    lab.lock('p3', []);
    const out = lab.unseal(['a4', 'b8']);
    assert.deepEqual(out.opened, ['a4', 'b8']);
    // 同步证明后签发：a4 数值 fail、b8 pass，都仍独立
    lab.attest('A');
    lab.attest('B');
    const report = lab.issue();
    assert.deepEqual(report.independent.map((r) => [r.exposureId, r.verdict]).sort(),
      [['a4', 'fail'], ['b8', 'pass']]);
    // 晚到：X7 在另一轮以 tune 角色装载并产出读数（无 view，按有机会读处理）
    lab.station('B').reboot();
    await lab.install('B', { material: 'X7', alias: 'blue/1', role: 'tune', round: 4 });
    lab.expose('B', { id: 'old4', photons: [104, 95, 116] });
    await lab.flush('B');
    const review = lab.reReview();
    assert.deepEqual(review.changes.map((c) => c.exposureId), ['a4']);
    assert.equal(review.changes[0].action, 'withdraw-independence');
    // b8 结论不动
    const again = lab.issue();
    assert.deepEqual(again.independent.map((r) => r.exposureId), ['b8']);
    assert.ok(again.pending.some((p) => p.exposureId === 'a4' && p.status === 'blocked'));
  });
});

test('调参端锁定水位单调，锁定标记不能倒退', async () => {
  await withLab(async (lab) => {
    lab.lock('p3', []);
    assert.throws(() => lab.engine.ingest({
      device: 'desk', kind: 'lock', mark: 1, params: 'p2', training: [],
    }), /非单调/);
    assert.ok(lab.desk.verifyMonotonic());
  });
});

test('sealed 帧经真实回环送达，归档哈希链与 HMAC 可验，篡改会被发现', async () => {
  await withLab(async (lab, root) => {
    await lab.install('A', { material: 'X8', alias: 'red/1', role: 'blind', round: 1 });
    lab.expose('A', { id: 'b8', photons: [99, 106, 110] });
    await lab.flush('A');
    const entries = lab.archive.entries;
    assert.ok(entries.length >= 2);
    for (const entry of entries) assert.equal(lab.verifyFrameSignature(entry), true);
    // 篡改工位日志文件后重新打开应被哈希链/签名发现
    const journalFile = join(root, 'stations', 'A', 'journal.jsonl');
    const lines = (await readFile(journalFile, 'utf8')).split('\n').filter(Boolean);
    const tampered = JSON.parse(lines[0]);
    tampered.receipt.boot = 99;
    await writeFile(journalFile, JSON.stringify(tampered) + '\n' + lines.slice(1).join('\n') + '\n');
    await assert.rejects(async () => {
      const reopened = new Lab(root);
      await reopened.resume();
    }, /回执链断裂|签名不符/);
  });
});

test('从归档重建 Lab 后状态一致，新托盘可再开一轮', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lab-resume-'));
  try {
    const lab = await new Lab(root).open({
      deskVolumes: VOLUMES, comparison: COMPARISON, maxOfflinePerStation: 2,
    });
    lab.newRound({ round: 1, trayId: 'red', stationId: 'A', materials: ['X8'] });
    await lab.install('A', { material: 'X8', alias: 'red/1', role: 'blind', round: 1 });
    lab.expose('A', { id: 'b8', photons: [99, 106, 110] });
    await lab.flush('A');
    await lab.close();

    const lab2 = await new Lab(root).resume();
    try {
      assert.equal(lab2.engine.evidence.has('b8'), true);
      assert.equal(lab2.sealer.vault.has('b8'), true);
      const next = lab2.nextFor('A', 1);
      assert.deepEqual(next.candidates.map((c) => c.material), ['X8']);
      // 新托盘、新一轮
      const r = lab2.newRound({ round: 2, trayId: 'blue', stationId: 'B', materials: ['X9'] });
      assert.equal(r.tray.slots[0].alias, 'blue/1');
      assert.equal(lab2.status().vault.includes('b8'), true);
    } finally {
      await lab2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('trace 与 reconcile 可追溯旧结论的真实曝光和重算依据', async () => {
  await withLab(async (lab) => {
    await lab.install('A', { material: 'X7', alias: 'red/1', role: 'blind', round: 2 });
    lab.expose('A', { id: 'a4', photons: [102, 94, 120] });
    await lab.flush('A');
    lab.lock('p3', []);
    lab.unseal(['a4']);
    const trace = lab.trace('a4');
    assert.equal(trace.loadReadback.material, 'X7');
    assert.equal(trace.recomputation.corrected[2], 117.6);
    assert.equal(trace.recomputation.pass, false);
    assert.equal(lab.reconcile()[0].consistent, true);
  });
});
