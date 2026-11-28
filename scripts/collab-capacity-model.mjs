#!/usr/bin/env node
// scripts/collab-capacity-model.mjs —— Y6 T19（spec §3.6 容量模型 + §0.4-5）：collab 容量派生量纯读 CLI。
// 输入=两进程 /metrics 文本拼接（api:3000/metrics ⊕ worker:3002/metrics）+ 运维显式给出的上界；
// 输出=派生量 JSON。**纯读**（不连库不发请求）；除零保护（never NaN/Infinity/throw）。
// 形态=check-* 家族：export 纯 helper 供 node:test 导入，isMain 才跑 CLI（缺 --metrics-file ⇒ usage+exit 2）。
//
// 口径裁定（写死，勿二次解读）：
//  ① memoryUsageRatio 分子=yjs_loaded_doc_bytes（本系统自身驻留真值聚合口径）；仅当该族整族缺席时
//     回退 process_resident_memory_bytes（进程 RSS 兜底档——含堆外/非 collab 面，只在 gauge 未装配时用）。
//     分母=COLLAB_MAX_RESIDENT_DOC_BYTES（--max-resident-doc-bytes）。缺任一侧或分母≤0 ⇒ null。
//  ② avgBytesPerDoc / connectionDensity / incrementalRowSlope 的 loaded_documents=0 ⇒ **返回 0**
//     （spec §3.6「返回 0 或 null」二选一——选 0：零 doc 时「每 doc 均值」的运维语义是 0 而非未知）。
//  ③ compactWriteAmplification（compact 写放大）**定义=重写字节÷删除行数**：
//     yjs_doc_bytes_sum / max(1, yjs_compact_deleted_rows_sum)。
//     **局限（诚实登记）**：仓库内没有「compact 删除字节」直方图（yjs_compact_deleted_rows 只有行数），
//     故分母是「删除行数」而非删除字节——本量纲=bytes/row（近似行均重写成本），不是严格的无量纲放大率；
//     yjs_compact_deleted_rows_count=0（无 compact 样本）⇒ null。不得为本量发明不存在的指标名。
//  ④ incrementalRowSlope=累计增量行数÷活 doc 数（rows/doc——每活 doc 承载的 WAL 行量）。
//
// 退出码：0=已输出；2=结构性错误（缺 --metrics-file / 文件不可读 / 参数不合法）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parsePromText } from './check-collab-health.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * 纯函数：metrics 文本 + env 上界 → 五派生量（缺失项 null）。
 * envUpperBounds: { COLLAB_MAX_RESIDENT_DOC_BYTES?: number }
 * 返回 { memoryUsageRatio, avgBytesPerDoc, connectionDensity, compactWriteAmplification, incrementalRowSlope }
 */
export function computeDerived(metricsText, envUpperBounds = {}) {
  const m = parsePromText(metricsText);
  const present = (name) => m.samples.some((s) => s.name === name);
  const family = (name) => (present(name) ? m.sum(name) : null);

  const loadedDocBytes = family('yjs_loaded_doc_bytes');
  const rssBytes = family('process_resident_memory_bytes');
  const loadedDocs = family('yjs_loaded_documents');
  const connections = family('yjs_connection_count');
  const updatesRows = family('yjs_updates_rows_total');
  const snapshotBytesSum = family('yjs_doc_bytes_sum');
  const compactDeletedSum = family('yjs_compact_deleted_rows_sum');
  const compactDeletedCount = family('yjs_compact_deleted_rows_count');

  // ① 内存占用率（分子=doc-bytes gauge；族缺席才回退 RSS）
  const numerator = loadedDocBytes ?? rssBytes;
  const upper = num(envUpperBounds?.COLLAB_MAX_RESIDENT_DOC_BYTES);
  const memoryUsageRatio = numerator === null || upper === null || upper <= 0 ? null : numerator / upper;

  // ② 单 doc 平均字节（零 doc ⇒ 0——见头注②）
  const avgBytesPerDoc = loadedDocBytes === null || loadedDocs === null
    ? null
    : (loadedDocs === 0 ? 0 : loadedDocBytes / loadedDocs);

  // ③ 连接密度（零 doc ⇒ 0）
  const connectionDensity = connections === null || loadedDocs === null
    ? null
    : (loadedDocs === 0 ? 0 : connections / loadedDocs);

  // ④ compact 写放大（定义/局限见头注③；_count=0 或无样本 ⇒ null）
  const compactWriteAmplification = snapshotBytesSum === null
    || compactDeletedCount === null || compactDeletedCount === 0
    || compactDeletedSum === null
    ? null
    : snapshotBytesSum / Math.max(1, compactDeletedSum);

  // ⑤ 增量行斜率（零 doc ⇒ 0）
  const incrementalRowSlope = updatesRows === null || loadedDocs === null
    ? null
    : (loadedDocs === 0 ? 0 : updatesRows / loadedDocs);

  return { memoryUsageRatio, avgBytesPerDoc, connectionDensity, compactWriteAmplification, incrementalRowSlope };
}

/** 解析原始输入（CLI 输出对拍面——运维可见「派生自哪五个数」）。 */
export function extractInputs(metricsText) {
  const m = parsePromText(metricsText);
  const family = (name) => (m.samples.some((s) => s.name === name) ? m.sum(name) : null);
  return {
    loadedDocBytes: family('yjs_loaded_doc_bytes'),
    residentMemoryBytes: family('process_resident_memory_bytes'),
    loadedDocuments: family('yjs_loaded_documents'),
    connectionCount: family('yjs_connection_count'),
    updatesRowsTotal: family('yjs_updates_rows_total'),
    docBytesSum: family('yjs_doc_bytes_sum'),
    docBytesCount: family('yjs_doc_bytes_count'),
    compactDeletedRowsSum: family('yjs_compact_deleted_rows_sum'),
    compactDeletedRowsCount: family('yjs_compact_deleted_rows_count'),
  };
}

const USAGE = 'usage: node scripts/collab-capacity-model.mjs --metrics-file <path> [--max-resident-doc-bytes <n>]\n'
  + '  <path>=api:3000/metrics ⊕ worker:3002/metrics 拼接文本（纯读；不读 env 文件——上界由运维显式给）';

function parseArgs(argv) {
  const out = { metricsFile: null, maxResidentDocBytes: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--metrics-file') out.metricsFile = argv[++i] ?? null;
    else if (a === '--max-resident-doc-bytes') {
      const raw = argv[++i];
      if (raw === undefined || !Number.isFinite(Number(raw))) return { error: `--max-resident-doc-bytes 需要数字（实得 ${raw}）` };
      out.maxResidentDocBytes = Number(raw);
    } else return { error: `未知参数 ${a}` };
  }
  if (!out.metricsFile) return { error: '缺 --metrics-file' };
  return out;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(`collab-capacity-model: ${args.error}\n${USAGE}`);
    process.exit(2);
  }
  let text;
  try {
    text = fs.readFileSync(path.resolve(args.metricsFile), 'utf8');
  } catch (e) {
    console.error(`collab-capacity-model: 结构性错误（exit 2）——metrics 文件不可读 ${args.metricsFile}: ${e.message}\n${USAGE}`);
    process.exit(2);
  }
  const derived = computeDerived(text, { COLLAB_MAX_RESIDENT_DOC_BYTES: args.maxResidentDocBytes });
  console.log(JSON.stringify({
    generatedAt: new Date().toISOString(),
    metricsFile: path.relative(ROOT, path.resolve(args.metricsFile)).replace(/\\/g, '/'),
    maxResidentDocBytes: args.maxResidentDocBytes,
    inputs: extractInputs(text),
    derived,
  }, null, 2));
}
