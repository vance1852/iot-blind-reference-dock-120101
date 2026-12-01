// 光谱的独立重算与容差判定。
// 重算只依赖封存端持有的原始 photons 与锁定参数自带的校正倍率 deskVolumes，
// 不读取调参终端产出的任何结果，因此可以独立复核。
import { round6 } from './util.mjs';

// 锁定参数的逐通道倍率校正：corrected[c] = photons[c] * volume[c]
export function recompute(photons, volume) {
  if (photons.length !== volume.length) {
    throw new Error(`通道数不一致：photons=${photons.length} volume=${volume.length}`);
  }
  return photons.map((p, i) => round6(p * volume[i]));
}

// 与对照值逐通道比较，返回每个通道的偏差百分比与是否通过。
export function compareChannels(corrected, control, tolerancePct) {
  return corrected.map((value, i) => {
    const diffPct = round6((Math.abs(value - control[i]) / control[i]) * 100);
    return {
      channel: i,
      corrected: value,
      control: control[i],
      diffPct,
      tolerancePct: tolerancePct[i],
      pass: diffPct <= tolerancePct[i],
    };
  });
}

export function verdict(photons, volume, control, tolerancePct) {
  const corrected = recompute(photons, volume);
  const channels = compareChannels(corrected, control, tolerancePct);
  return {
    corrected,
    channels,
    pass: channels.every((c) => c.pass),
  };
}
