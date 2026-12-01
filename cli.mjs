#!/usr/bin/env node
// 双工位采样与开盲工具的命令行入口。所有设备交互均在本机回环模拟。
import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { Lab } from './lib/lab.mjs';
import { readInput } from './input.mjs';

const ROOT = process.env.LAB_DATA ?? 'data/lab';

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function kv(args) {
  const out = {};
  for (const pair of args) {
    const [k, ...rest] = pair.split('=');
    out[k] = rest.join('=');
  }
  return out;
}

async function getLab() {
  const lab = new Lab(ROOT);
  return existsSync(ROOT + '/config.json') ? lab.resume() : lab;
}

const HELP = `
命令（LAB_DATA 可改数据目录，默认 data/lab）：
  init [--fixtures=目录]                 建班；给 fixtures 时同时回放合成记录
  round --round=N --tray=T --station=A --materials=X7,X8   新托盘再开一轮
  prepare --station=A --material=X7 --alias=red/1 --role=blind --round=2
  install ...（参数同 prepare，另记 --boot 实测启动编号）  装载读回
  grant --station=B --material=X9 --role=blind            在线曝光授权
  expose --station=A --id=a4 --photons=102,94,120         曝光（断网可缓存）
  online|offline --station=A           工位联网状态切换
  reboot --station=A                   重启（清装载、留缓存）
  flush --station=A                    重连后重发缓存
  tuning --id=t8 --material=K2 --photons=118,115,100      调参输入
  view --exposure=old4                  确知调参端已读出
  lock --params=p3 --training=t8        负责人锁定参数（单调水位）
  unseal --capture=a4,b8                开盲
  issue                                 签发验证（区分可独立比较/待核查）
  attest --station=A                    工位出具缓存已同步证明
  review                                晚到回执后的重审
  next --station=B --round=1            挂起工位下一步可采什么
  trace --exposure=a4                   旧结论依赖的真实曝光与独立重算
  reconcile                             断网读数与装载信息的物理批收束
  status                                当前全部状态
`;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries([
      'fixtures', 'round', 'tray', 'station', 'material', 'alias', 'role',
      'boot', 'id', 'photons', 'params', 'training', 'capture', 'exposure',
      'materials', 'window',
    ].map((o) => [o, { type: 'string' }])),
  });
  const cmd = positionals[0];
  if (!cmd || cmd === 'help') return console.log(HELP);

  if (cmd === 'init') {
    Lab.reset(ROOT);
    const lab = new Lab(ROOT);
    if (values.fixtures) {
      const { records } = await readInput(values.fixtures);
      await lab.open({
        deskVolumes: records.deskVolumes,
        comparison: records.comparison,
        maxOfflinePerStation: records.pool.maxOfflinePerStation,
      });
      print({ imported: lab.importRecords(records).length, root: ROOT });
    } else {
      await lab.open();
      print({ opened: ROOT });
    }
    return lab.close();
  }

  const lab = await getLab();
  try {
    switch (cmd) {
      case 'round':
        return print(lab.newRound({
          round: Number(values.round),
          trayId: values.tray,
          stationId: values.station,
          materials: values.materials.split(','),
        }));
      case 'prepare':
      case 'install': {
        const slot = {
          material: values.material, alias: values.alias,
          role: values.role ?? 'blind', round: Number(values.round),
        };
        return print(cmd === 'prepare'
          ? lab.prepare(values.station, slot) : await lab.install(values.station, slot));
      }
      case 'grant':
        return print(lab.authorize(values.station, {
          material: values.material, role: values.role ?? 'blind',
          window: values.window ?? 'next',
        }));
      case 'expose':
        return print(lab.expose(values.station, {
          id: values.id, photons: values.photons.split(',').map(Number),
        }));
      case 'online':
      case 'offline':
        lab.station(values.station).setOnline(cmd === 'online');
        return print({ station: values.station, online: cmd === 'online' });
      case 'reboot':
        return print({ station: values.station, boot: lab.station(values.station).reboot() });
      case 'flush':
        return print(await lab.flush(values.station));
      case 'tuning':
        return print(lab.tuningInput({
          id: values.id, material: values.material,
          photons: values.photons.split(',').map(Number),
        }));
      case 'view':
        return print(lab.view(values.exposure));
      case 'lock':
        return print(lab.lock(values.params, values.training?.split(',') ?? []));
      case 'unseal':
        return print(lab.unseal(values.capture.split(',')));
      case 'issue':
        return print(lab.issue());
      case 'attest':
        return print(lab.attest(values.station));
      case 'review':
        return print(lab.reReview());
      case 'next':
        return print(lab.nextFor(values.station, Number(values.round)));
      case 'trace':
        return print(lab.trace(values.exposure));
      case 'reconcile':
        return print(lab.reconcile());
      case 'status':
        return print(lab.status());
      default:
        console.error(`未知命令 ${cmd}`);
        console.log(HELP);
        process.exitCode = 1;
    }
  } finally {
    await lab.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
