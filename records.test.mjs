import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("同一物理条码跨托盘别名出现，晚到旧装载轮次携带调参曝光。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.pool.trays.red[0], records.pool.trays.blue[0]);
  assert.notEqual(records.events[1].alias, records.events[7].alias);
  assert.equal(records.events[7].role,'tune');
  assert.deepEqual(records.events[3], records.events[9]);
});
