// 批 A：执行按钮三态文案纯函数——两个判据分工（spec §0.4）：
// 是否显示剩余次数只看 intentId/execSeq 双缺（无行档，校验失败一律如此）；
// 剩余次数数值只在有行档时用 attempts 计算（attempts 是意图行现值，不是判据）。
import type { ExecStatusEntry } from '@/stores/execStatusView';

export function retryLabelOf(entry: ExecStatusEntry | undefined): string | undefined {
  if (entry?.status !== 'error') return undefined;
  if (entry.intentId === undefined && entry.execSeq === undefined) return '重试';
  return `重试（剩 ${Math.max(0, 3 - (entry.attempts ?? 1))} 次）`;
}
