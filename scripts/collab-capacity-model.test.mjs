// scripts/collab-capacity-model.test.mjs —— Y6 T19 红测（spec §3.6 用例 26/27 的脚本半边）。
// 消费形态：verify 链 scripts-node-test 步点名（Task 21 归 verify-manifest.mjs——本文件先按
// node --test 单跑形态落盘）。
// 数值面纪律：样本取非整数字面量（错公式无法凑巧通过）；除整数除法外一律 exact（同一双精度表达式），
// 仅 CLI 子进程档读回 JSON 后按 stringify 恒等断言。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeDerived } from './collab-capacity-model.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'collab-capacity-model.mjs');
const UPPER = 10_485_760;   // 10 MiB 上界（CLI/envUpperBounds 同一注入面）

/** 固定样本（prom 文本形态=api:3000/metrics⊕worker:3002/metrics 拼接后的子集）：
 *  role 缺省标签行 + # HELP/# TYPE 注释 + 非指标行（parser 须跳过）；rss 故意在场——
 *  memoryUsageRatio 分子必须取 yjs_loaded_doc_bytes（doc-bytes 口径），rss 只作该 gauge 缺席时兜底。 */
const SAMPLE = `# HELP yjs_loaded_doc_bytes 装载 doc 真值总和
# TYPE yjs_loaded_doc_bytes gauge
process_resident_memory_bytes{role="api"} 999999997
yjs_loaded_doc_bytes{role="api"} 7340517
yjs_loaded_documents{role="api"} 7
yjs_connection_count{role="api"} 19
yjs_doc_bytes_sum{role="api"} 5000001
yjs_doc_bytes_count{role="api"} 13
yjs_compact_deleted_rows_sum{role="api"} 4097
yjs_compact_deleted_rows_count{role="api"} 5
yjs_updates_rows_total{role="api"} 12345
not-a-metric-line
`;

test('① 固定样本 → 五派生量公式正确（非圆整数：错公式不能凑巧通过）', () => {
  const d = computeDerived(SAMPLE, { COLLAB_MAX_RESIDENT_DOC_BYTES: UPPER });
  assert.equal(d.memoryUsageRatio, 7340517 / UPPER, '内存占用率分子=doc-bytes gauge（非 rss）');
  assert.equal(d.avgBytesPerDoc, 7340517 / 7, '单 doc 平均字节=doc-bytes/loaded_documents');
  assert.equal(d.connectionDensity, 19 / 7, '连接密度=connections/loaded_documents');
  assert.equal(d.compactWriteAmplification, 5000001 / 4097,
    'compact 写放大=yjs_doc_bytes_sum/max(1, yjs_compact_deleted_rows_sum)');
  assert.equal(d.incrementalRowSlope, 12345 / 7, '增量行斜率=updates_rows/loaded_documents');
  for (const v of Object.values(d)) assert.equal(typeof v, 'number');
});

test('①b 标签族多 series 求和（role=api+worker 拼接文本）；rss 仅在上限存在时参与占用率', () => {
  const text = `yjs_loaded_doc_bytes{role="api"} 100
yjs_loaded_doc_bytes{role="worker"} 0
yjs_loaded_documents{role="api"} 4
yjs_updates_rows_total{role="api"} 40
yjs_updates_rows_total{role="worker"} 10
`;
  const d = computeDerived(text, { COLLAB_MAX_RESIDENT_DOC_BYTES: 1000 });
  assert.equal(d.memoryUsageRatio, 100 / 1000);
  assert.equal(d.avgBytesPerDoc, 100 / 4);
  assert.equal(d.incrementalRowSlope, 50 / 4, '两 series 求和（40+10）');
  // 缺上界 → 内存占用率 null，其余照算
  const noUpper = computeDerived(text, {});
  assert.equal(noUpper.memoryUsageRatio, null);
  assert.equal(noUpper.avgBytesPerDoc, 25);
  // 上界 <= 0 → null（不产出 Infinity/负数占用率）
  assert.equal(computeDerived(text, { COLLAB_MAX_RESIDENT_DOC_BYTES: 0 }).memoryUsageRatio, null);
});

test('② loaded_documents=0 → 除零保护返回 0（avgBytesPerDoc/connectionDensity/incrementalRowSlope），无 NaN/Infinity', () => {
  const text = `yjs_loaded_doc_bytes 1000
yjs_loaded_documents 0
yjs_connection_count 0
yjs_updates_rows_total 500
yjs_compact_deleted_rows_count 0
`;
  const d = computeDerived(text, { COLLAB_MAX_RESIDENT_DOC_BYTES: UPPER });
  assert.equal(d.avgBytesPerDoc, 0, '零 doc ⇒ 0（spec「返回 0 或 null」——本脚本选 0，见脚本头注）');
  assert.equal(d.connectionDensity, 0);
  assert.equal(d.incrementalRowSlope, 0);
  assert.equal(d.memoryUsageRatio, 1000 / UPPER, '不依赖 loaded_documents 的项仍计算');
  assert.equal(d.compactWriteAmplification, null, '_count=0 ⇒ 无 compact 样本 ⇒ null');
  for (const [k, v] of Object.entries(d)) {
    if (v !== null) assert.ok(Number.isFinite(v), `${k} 必须有限（实得 ${v}）`);
  }
  assert.ok(!JSON.stringify(d).includes('NaN') && !JSON.stringify(d).includes('Infinity'));
});

test('③ 缺指标 → 该项 null 不整体崩；rss 兜底仅在 doc-bytes gauge 缺席时生效', () => {
  // 仅 loaded_documents + updates_rows：其余四项 null，斜率照算
  const partial = computeDerived('yjs_loaded_documents 4\nyjs_updates_rows_total 100\n',
    { COLLAB_MAX_RESIDENT_DOC_BYTES: UPPER });
  assert.equal(partial.avgBytesPerDoc, null);
  assert.equal(partial.connectionDensity, null);
  assert.equal(partial.compactWriteAmplification, null);
  assert.equal(partial.memoryUsageRatio, null);
  assert.equal(partial.incrementalRowSlope, 25);

  // doc-bytes gauge 缺席 + rss 在场 → 内存占用率走 rss 兜底（口径见脚本头注）
  const rssOnly = computeDerived('process_resident_memory_bytes 5242880\nyjs_loaded_documents 2\n',
    { COLLAB_MAX_RESIDENT_DOC_BYTES: UPPER });
  assert.equal(rssOnly.memoryUsageRatio, 5242880 / UPPER);
  assert.equal(rssOnly.avgBytesPerDoc, null, '兜底只作用于占用率分子——不伪造 doc 级均值');

  // 全空文本 → 五项全 null，绝不 throw
  const empty = computeDerived('', { COLLAB_MAX_RESIDENT_DOC_BYTES: UPPER });
  assert.deepEqual(empty, {
    memoryUsageRatio: null, avgBytesPerDoc: null, connectionDensity: null,
    compactWriteAmplification: null, incrementalRowSlope: null,
  });
});

test('④ CLI：无参数 → exit 2 + usage 落 stderr；给临时 metrics 文件 → exit 0 + 可解析 JSON（派生值+原始输入）', () => {
  const noArgs = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(noArgs.status, 2, `无参数必须 exit 2（stderr=${noArgs.stderr}）`);
  assert.match(noArgs.stderr, /--metrics-file/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-capacity-'));
  const file = path.join(dir, 'metrics.txt');
  fs.writeFileSync(file, SAMPLE, 'utf8');
  try {
    const ok = spawnSync(process.execPath,
      [SCRIPT, '--metrics-file', file, '--max-resident-doc-bytes', String(UPPER)], { encoding: 'utf8' });
    assert.equal(ok.status, 0, `带文件必须 exit 0（stderr=${ok.stderr}）`);
    const json = JSON.parse(ok.stdout);
    assert.equal(json.derived.memoryUsageRatio, 7340517 / UPPER);
    assert.equal(json.derived.avgBytesPerDoc, 7340517 / 7);
    assert.equal(json.derived.compactWriteAmplification, 5000001 / 4097);
    assert.equal(json.inputs.loadedDocuments, 7, '原始输入随输出（运维对拍面）');
    assert.equal(json.inputs.compactDeletedRowsCount, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
