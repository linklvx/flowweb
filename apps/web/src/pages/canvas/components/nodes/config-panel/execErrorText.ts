// 批 A：节点面板错误行取句——只读投影里的封闭句（服务端 assembleExecStatusPayload 已把表外句换成
// 「生成失败」）。不按 errorCode 另造句子，不 import FEED_SENTENCES（文档与屏幕同一套句子）。
import type { ExecStatusEntry } from '@/stores/execStatusView';

export function execErrorText(entry: ExecStatusEntry | undefined): string | null {
  if (entry?.status !== 'error') return null;
  if (typeof entry.error === 'string' && entry.error !== '') return entry.error;
  return null;
}
