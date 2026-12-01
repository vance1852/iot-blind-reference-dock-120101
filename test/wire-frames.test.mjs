import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecoder, encodeFrame, openClient, shard, startRelay } from '../lib/wire.mjs';

test('分片边界没有消息含义，解码器跨包重组 NDJSON', () => {
  const records = [
    { channel: 'events', session: 'A', record: { kind: 'install', material: 'X7' } },
    { channel: 'sealed', session: 'B', record: { kind: 'sealed', id: 'b8' } },
  ];
  const seen = [];
  const decoder = createDecoder((r) => seen.push(r));
  // 把两条记录各自切成不规则分片，再逐字节喂入
  for (const rec of records) {
    for (const hex of shard(rec, [3, 1, 7])) decoder.push(Buffer.from(hex, 'hex'));
  }
  decoder.flush();
  assert.deepEqual(seen, records);
});

test('回环服务器确认每帧，客户端 drain 等到全部处理完才返回', async () => {
  const handled = [];
  const server = await startRelay((frame) => {
    handled.push(frame);
    return { channel: 'ack', ok: true, id: frame.record.id };
  });
  const { port } = server.address();
  const acks = [];
  const client = openClient(port, (ack) => acks.push(ack));
  client.send({ channel: 'events', session: 'A', record: { id: 'a', kind: 'sealed' } });
  client.send({ channel: 'events', session: 'A', record: { id: 'b', kind: 'sealed' } });
  await client.drain(); // 必须在两帧都被服务器处理后才 resolve
  assert.deepEqual(handled.map((f) => f.record.id), ['a', 'b']);
  assert.deepEqual(acks.map((a) => a.id), ['a', 'b']);
  await client.end();
  await new Promise((r) => server.close(r));
});

test('半条帧滞留时 flush 报错，防止把残缺数据当完整记录', () => {
  const decoder = createDecoder(() => {});
  const full = encodeFrame({ a: 1 });
  decoder.push(full.subarray(0, 4)); // 不含换行
  assert.throws(() => decoder.flush(), /不完整帧/);
});
