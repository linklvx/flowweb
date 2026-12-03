// scripts/check-collab-health.test.mjs —— Y0b-5 T15 红测（plan 四 it + parser 面钉）。
// 消费形态：verify 链 scripts-node-test 步列举（node --test 非 glob——空 glob 假绿已修）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectMetricFiles, extractMetricNames } from './check-spec-consistency.mjs';
import { THRESHOLDS, resolveSpoolCapacityBytes, AUDIT_WORKER_CHECKS, OPS_GATE_CHECKS, CANARY_CHECKS, WORKER_PRESENCE_CHECK, WORKER_METRIC_CHECKS } from './collab-health-thresholds.mjs';
import { parsePromText, evaluate, runCheck as runCheckReal, readBackupMtimes, makePsqlRunner, readAlertSmsToFromDb, makeSmsSender } from './check-collab-health.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Y7：健康基建默认夹具——归档增量 0、last_archived 60s 前、daily/base 1h 前。 */
const runCheck = (opts) => runCheckReal({
  archiver: async () => ({ failedCount: 0, lastArchivedAtMs: opts.now - 60_000, archiveTimeoutS: 300, checkpointTimeoutS: 300 }),
  backups: async () => ({ dailyMaxMtimeMs: opts.now - 3_600_000, baseMaxMtimeMs: opts.now - 3_600_000 }),
  ...opts,
});

// ===== it 1：阈值表单源断言（机器派生禁手抄） =====

test('阈值表单源断言：THRESHOLDS 键 ⊆ 实际注册指标名（*.metrics.ts 机器提取）+T14 四键覆盖+资金 P0 面在场', () => {
  const registered = new Set(extractMetricNames(collectMetricFiles().map((f) => fs.readFileSync(f, 'utf8')).join('\n')));
  const stray = Object.keys(THRESHOLDS).filter((k) => !registered.has(k));
  assert.deepEqual(stray, [], `THRESHOLDS 含未注册指标名（手抄漂移）：${stray.join(', ')}`);
  // T14 四键（degraded dirtyDocs/oldestUnflushed/spoolDepth/stuckDocs 的指标同源面——ready.service 注释口径）
  const t14 = Object.entries(THRESHOLDS).map(([k, v]) => v.t14Key).filter(Boolean);
  assert.deepEqual([...new Set(t14)].sort(), ['dirtyDocs', 'oldestUnflushed', 'spoolDepth', 'stuckDocs'],
    'T14 四键注解（t14Key）必须齐且恰四——巡检与 ready token 视图同源');
  // 资金不变量 P0 面（plan T15 P0 清单钉——名字从 THRESHOLDS 读，测试只钉键名契约）
  for (const m of ['intent_frozen_stranded_total', 'intent_reconcile_mismatch_total', 'ai_artifact_discarded_total', 'yjs_spool_capacity_total']) {
    assert.equal(THRESHOLDS[m]?.level, 'P0', `${m} 必须在 THRESHOLDS 且 P0`);
  }
  // Y0c T20：heap 闸按常驻重标（Z73/Z126①——常驻集=预期态：冷 doc 拒绝期 tripped=1 是合法降级非异常，
  // P0「静默降级」定性不再成立——降 P1 分诊面；双进程阈值重标归片 D 内存实测）
  assert.equal(THRESHOLDS['collab_overload_state']?.level, 'P1', 'collab_overload_state 重标 P1（常驻化后合法降级面）');
  // C3（doc-append-gap-alert）：charter 阈值钉——increase(doc_append_gap_total[5m])>0 ⇒ P0 counter-delta delta:0
  //（声明面=THRESHOLDS〔api 3000 恒 0 死键——source=worker 3002，retention 同款〕；操作判定路径=evaluate
  // AUDIT_WORKER_CHECKS 段读 worker 3002 采集——两指标语义注记 runbook §6）
  assert.equal(THRESHOLDS['doc_append_gap_total']?.level, 'P0', 'doc_append_gap_total 必须 P0（charter 0 丢失口径）');
  assert.equal(THRESHOLDS['doc_append_gap_total']?.kind, 'counter-delta');
  assert.equal(THRESHOLDS['doc_append_gap_total']?.delta, 0);
  assert.equal(THRESHOLDS['collab_doc_append_gap_current']?.level, 'P1', 'collab_doc_append_gap_current 持续阈值 P1');
  assert.equal(THRESHOLDS['collab_append_audit_purge_stale_total']?.level, 'P1', 'purge 义务年龄告警 P1');
  assert.equal(AUDIT_WORKER_CHECKS.gapCounter, 'doc_append_gap_total');
  assert.equal(AUDIT_WORKER_CHECKS.currentGauge, 'collab_doc_append_gap_current');
  assert.equal(AUDIT_WORKER_CHECKS.purgeStaleCounter, 'collab_append_audit_purge_stale_total');
  assert.equal(AUDIT_WORKER_CHECKS.lastRunGauge, 'collab_append_audit_last_run_unix_seconds');
  // C2-1（OpsGate 主体）：frozen_age age-tier 两级（P1@1h/P0@6h）+操作判定段参数单源
  assert.equal(THRESHOLDS['collab_ops_gate_frozen_age']?.kind, 'age-tier', 'frozen_age 分级形态=age-tier（绝对秒两档）');
  assert.deepEqual(
    THRESHOLDS['collab_ops_gate_frozen_age']?.tiers?.map((t) => [t.value, t.level]),
    [[OPS_GATE_CHECKS.p1Ms / 1000, 'P1'], [OPS_GATE_CHECKS.p0Ms / 1000, 'P0']],
    '两级恰 P1@1h/P0@6h（值与 OPS_GATE_CHECKS 单源——tiers 从参数派生禁手抄）');
  assert.equal(OPS_GATE_CHECKS.gauge, 'collab_ops_gate_frozen_age');
  assert.equal(OPS_GATE_CHECKS.p1Ms, 3_600_000, 'P1 阈=1h');
  assert.equal(OPS_GATE_CHECKS.p0Ms, 21_600_000, 'P0 阈=6h');
  // Y6 T18（spec §3.5 健康阈值 + §3.4 建议档）：胖表两 `_max` 挂无标签聚合名（带 label 的三表 gauge
  // 只到任意一 series=假门禁）+ 采集失败计数 + GC 壳候选增量（只计数不触发自动动作）。
  // 每条都钉 level（M-3：只钉 kind/值会让 level 漂移静默通过）。
  const T18_THRESHOLDS = [
    ['collab_relations_dead_tup_max', { level: 'P1', kind: 'gauge-max', value: 100_000 }],
    ['collab_relations_last_autovacuum_seconds_max', { level: 'P1', kind: 'gauge-max', value: 86_400 }],
    ['collab_relations_stats_fail_total', { level: 'P1', kind: 'counter-delta', delta: 0 }],
    ['collab_gc_shell_rebuild_candidate_total', { level: 'P1', kind: 'counter-delta', delta: 0 }],
  ];
  for (const [name, want] of T18_THRESHOLDS) {
    const t = THRESHOLDS[name];
    assert.ok(t, `Y6 T18 阈值条目缺失：${name}`);
    for (const [k, v] of Object.entries(want)) assert.equal(t[k], v, `${name}.${k} 期望 ${v}（实得 ${t[k]}）`);
  }
  // I-1：GC 壳计数由 api+worker 双发——3002 面必须由 WORKER_METRIC_CHECKS 承接（counter-delta，禁
  // gauge-max：单调累计值恒 > 小阈值=永久假阳性）；THRESHOLDS 同名条目只读 api 3000。
  const gcWorker = WORKER_METRIC_CHECKS.collab_gc_shell_rebuild_candidate_total;
  assert.ok(gcWorker, 'I-1：WORKER_METRIC_CHECKS 必须含 GC 壳候选（worker 3002 面）');
  assert.equal(gcWorker.kind, 'counter-delta', 'I-1：worker 面单调计数必须按窗口增量判');
  assert.equal(gcWorker.delta, 0);
  assert.equal(gcWorker.level, 'P1');
  assert.match(gcWorker.note, /source=worker 3002|worker 3002/, 'I-1：note 需点名 3002 面');
  assert.match(THRESHOLDS['collab_gc_shell_rebuild_candidate_total'].note, /api 3000/, 'I-1：api 条目 note 需点名 api 3000');
  // M-3 闭集：`labelNames: ['table']` 的 gauge 恰三个（多一个=新胖表面未登记；少一个=三表少采）
  const relationsSrc = fs.readFileSync(path.join(ROOT, 'apps/api/src/modules/collab/collab-relations.metrics.ts'), 'utf8');
  const tableLabelGauges = [...relationsSrc.matchAll(/new Gauge\(\{[\s\S]*?labelNames: \['table'\]/g)];
  assert.equal(tableLabelGauges.length, 3, `labelNames:['table'] 的 gauge 必须恰 3 个（实得 ${tableLabelGauges.length}）`);
  const gaugeNames = [...relationsSrc.matchAll(/new Gauge\(\{\s*\n\s*name: '([a-z0-9_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(gaugeNames.sort(), [
    'collab_relations_dead_tup', 'collab_relations_dead_tup_max', 'collab_relations_last_autovacuum_seconds',
    'collab_relations_last_autovacuum_seconds_max', 'collab_relations_live_tup',
  ], 'Y6 T18 gauge 闭集=三表×3 + 两个 _max（新增/改名须同批改本断言）');
  for (const t of ['CanvasDocUpdate', 'CanvasDocSnapshot', 'CanvasDocCoalesced']) {
    assert.ok(relationsSrc.includes(`'${t}'`), `collab-relations.metrics.ts 必须含表名 ${t}`);
  }
});

// ===== it 1b：付费队列名单单源断言（2026-11-14 巡检 P0 假阳性事故根修——T12 退役 ai-result-download
// 时漏改本名单，服务器自部署起每 5min 恒 P0。名单唯一权威=api 侧 PAID_QUEUE_NAMES（QUEUE_NAMES
// 派生），本表禁手抄双源——退役/新增队列必须同批同步） =====

test('WORKER_PRESENCE_CHECK.queues ≡ api 侧 PAID_QUEUE_NAMES（queue.constants 派生禁手抄）', () => {
  const svc = fs.readFileSync(path.join(ROOT, 'apps', 'api', 'src', 'modules', 'worker-presence', 'worker-presence.service.ts'), 'utf8');
  const paidBlock = svc.match(/export const PAID_QUEUE_NAMES = \[([\s\S]*?)\]/)?.[1] ?? '';
  const keys = [...paidBlock.matchAll(/QUEUE_NAMES\.(\w+)/g)].map((m) => m[1]);
  assert.ok(keys.length > 0, 'PAID_QUEUE_NAMES 源文本提取零命中（worker-presence.service.ts 形态漂移——正则随形态更新）');
  const consts = fs.readFileSync(path.join(ROOT, 'apps', 'api', 'src', 'config', 'queue.constants.ts'), 'utf8');
  const values = keys.map((k) => {
    const m = consts.match(new RegExp(`${k}:\\s*'([^']+)'`));
    assert.ok(m, `QUEUE_NAMES.${k} 在 queue.constants.ts 未找到（键漂移——两侧同批同步）`);
    return m[1];
  });
  assert.deepEqual(WORKER_PRESENCE_CHECK.queues, values,
    '巡检付费队列名单与 api 侧 PAID_QUEUE_NAMES 双源漂移（T12 退役漏改形态——恒 P0 假阳性；必须同批同步）');
});

// ===== it 2：P0 命中→exit 2+SMS 恰一条+per-check 节流 =====

/** 健康基线 prom 文本（叠加 overrides：{seriesId: value}——缺席序列按 0 处理） */
function promText(overrides = {}) {
  const base = {
    'collab_overload_state{state="ok"}': 1,
    'collab_overload_state{state="tripped"}': 0,
    intent_frozen_stranded_total: 0,
    intent_reconcile_mismatch_total: 0,
    'ai_artifact_discarded_total{cause="node-deleted"}': 0,
    'ai_artifact_discarded_total{cause="precall-miss"}': 0,
    yjs_spool_capacity_total: 0,
    yjs_spool_depth_bytes: 0,
    yjs_doc_stuck_total: 0,
    yjs_zero_conn_docs: 0,
    'collab_auth_reject_total{reason="rate",source="bucket"}': 0,
    yjs_doc_bytes_over_threshold_total: 0,
    yjs_pending_projects: 0,
    yjs_oldest_unflushed_age_seconds: 0,
    awareness_states: 0,
    'collab_ws_close_total{code="1000",reason="x"}': 0,
    'collab_ws_close_total{code="4410",reason="y"}': 0,
    'collab_ws_close_total{code="4404",reason="z"}': 0,
    // Y0c T20（Z122④ 四稳态+Z92 面）零基线
    yjs_shutdown_direct_leak_total: 0,
    'collab_doc_vacuum_total{result="quiesce-timeout"}': 0,
    collab_vacuum_autotrigger_stacked_total: 0,
    yjs_release_with_pending_total: 0,
    yjs_resident_bytes: 0,
    'yjs_resident_over_limit_total{kind="bytes"}': 0,
    'yjs_doc_evicted_total{reason="lru"}': 0,
    // C2-2b（canary poll_tick 族+wal 观测基线——skip-lag 序列缺席由 sum 折 0 不误报）
    'collab_canary_poll_tick_total{result="captured"}': 0,
    wal_pending_bytes: 0,
    ...overrides,
  };
  return Object.entries(base).map(([k, v]) => `${k} ${v}`).join('\n') + '\n';
}

/** Y0c T29-II（Z130）：ready token 档 workers 维度健康基线（付费队列 registered≥1+waiting 0；
 *  名单随 T12 退役对齐双队列——it 1b 单源断言绑定） */
const HEALTHY_WORKERS = {
  execution: { registered: 1, waiting: 0 },
  'ai-image-edit': { registered: 1, waiting: 0 },
};

/** worker 3002 端点健康 prom 文本（Z116 分集：所读族样本恒带 role="worker"；
 *  C3-1 审计族健康基线——last_run unix s=1000 ⇒ 样本年龄 age=now(1_000_000ms)−1000s×1000=0 恒 fresh；
 *  C2-1 OpsGate 族健康基线——frozen_age 0=无 FROZEN 行）。 */
function workerPromText(overrides = {}) {
  const base = {
    'nodejs_eventloop_lag_seconds{role="worker"}': 0.002,
    'process_tree_rss_bytes{role="worker"}': 209715200,
    // C3-1（AUDIT_WORKER_CHECKS）：append 审计族健康基线
    'collab_append_audit_last_run_unix_seconds{role="worker"}': 1000,
    'doc_append_gap_total{role="worker"}': 0,
    'collab_doc_append_gap_current{role="worker"}': 0,
    'collab_append_audit_purge_stale_total{role="worker"}': 0,
    // C2-1（OPS_GATE_CHECKS）：OpsGate frozen_age 健康基线（0=无冻结行）
    'collab_ops_gate_frozen_age{role="worker"}': 0,
    // C2-2b（CANARY_CHECKS）：canary verify 族健康基线（last_check_age 0=全覆盖新鲜；freeze_total
    // 0=无 mismatch 冻结——worker 3002 声明面族缺席=unobservable P1）
    'collab_canary_last_check_age{role="worker"}': 0,
    'collab_canary_freeze_total{reason="semantic-mismatch",role="worker"}': 0,
    // Y6 T18 评审 I-1：worker 3002 GC 壳候选计数健康基线（0=无候选；族缺席=unobservable P1）
    'collab_gc_shell_rebuild_candidate_total{role="worker"}': 0,
    ...overrides,
  };
  return Object.entries(base).map(([k, v]) => `${k} ${v}`).join('\n') + '\n';
}

/** fetch 注入（url 末段分派 /metrics 与 /api/ready；Y0c T29-II：:3002 分派 worker 端点——
 *  workerMetricsText=null 模拟 3002 无监听/进程死〔R8 出口判据构造〕） */
function makeFetch({ metricsText, readyBody = { ready: true, workers: HEALTHY_WORKERS }, workerMetricsText = workerPromText() }) {
  return async (url) => {
    const u = String(url);
    if (u.includes(':3002')) {
      if (workerMetricsText === null) throw new Error('worker 3002 unreachable');
      return { ok: true, status: 200, text: async () => workerMetricsText };
    }
    if (u.endsWith('/metrics')) {
      if (metricsText === null) throw new Error('metrics unreachable');
      return { ok: true, status: 200, text: async () => metricsText };
    }
    if (u.endsWith('/api/ready')) return { ok: true, status: 200, json: async () => readyBody };
    throw new Error(`unexpected url ${url}`);
  };
}

test('P0 命中→exit 2+SMS 恰一条+per-check 节流（同 check 重跑不重发、异 check 各发）', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const sent = [];
  const smsSender = async (check, text) => { sent.push({ check, text }); };
  const env = {};
  let metricsText = promText();

  // run1：首跑建基线（增量类 insufficient→exit 1——it 3 覆盖；此处只取基线副作用）
  const r1 = await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText }), stateDir, env, smsSender });
  assert.equal(r1.exitCode, 1);
  assert.equal(sent.length, 0, 'P1/insufficient 不发 SMS');

  // run2：spool 容量熔断 0→1（P0 硬停面）——恰一条 SMS
  metricsText = promText({ yjs_spool_capacity_total: 1 });
  const r2 = await runCheck({ now: 1_000_000 + 300_000, fetchImpl: makeFetch({ metricsText }), stateDir, env, smsSender });
  assert.equal(r2.exitCode, 2, 'P0 命中 exit 2');
  const p0 = r2.findings.filter((f) => f.level === 'P0');
  assert.equal(p0.length, 1, `本样本恰一个 P0（实得 ${JSON.stringify(p0)}）`);
  assert.equal(p0[0].check, 'yjs_spool_capacity_total');
  assert.equal(sent.length, 1, 'SMS 恰一条');
  assert.match(sent[0].text, /yjs_spool_capacity_total/);

  // run3：同 check 再命中（capacity 1→2 再增，5min 后节流窗内）——不重发，exit 仍 2
  metricsText = promText({ yjs_spool_capacity_total: 2 });
  const r3 = await runCheck({ now: 1_000_000 + 600_000, fetchImpl: makeFetch({ metricsText }), stateDir, env, smsSender });
  assert.equal(r3.exitCode, 2);
  assert.equal(sent.length, 1, '同 check 节流窗内不重发');

  // run4：新 P0（资金不变量 intent_frozen_stranded_total 0→5）——不被旧 P0 吞，各发各的
  metricsText = promText({ yjs_spool_capacity_total: 3, intent_frozen_stranded_total: 5 });
  const r4 = await runCheck({ now: 1_000_000 + 900_000, fetchImpl: makeFetch({ metricsText }), stateDir, env, smsSender });
  assert.equal(r4.exitCode, 2);
  assert.deepEqual(r4.findings.filter((f) => f.level === 'P0').map((f) => f.check),
    ['intent_frozen_stranded_total', 'yjs_spool_capacity_total']);
  assert.equal(sent.length, 2, '异 check 各发——新 P0 不被旧 P0 节流吞');
  assert.equal(sent[1].check, 'intent_frozen_stranded_total');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('节流窗过期后同 check 复发可再发（SMS_THROTTLE_MS 边界）', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const sent = [];
  const env = {};
  const withCap = promText({ yjs_spool_capacity_total: 1 });
  await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText: promText() }), stateDir, env, smsSender: async (c, t) => sent.push({ check: c }) });
  await runCheck({ now: 1_000_000 + 300_000, fetchImpl: makeFetch({ metricsText: withCap }), stateDir, env, smsSender: async (c, t) => sent.push({ check: c }) });
  await runCheck({ now: 1_000_000 + 300_000 + 16 * 60_000, fetchImpl: makeFetch({ metricsText: promText({ yjs_spool_capacity_total: 2 }) }), stateDir, env, smsSender: async (c, t) => sent.push({ check: c }) });
  assert.equal(sent.length, 2, '超过 15min 节流窗后复发重发');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ===== it 3：样本不足（首跑）→P1+insufficient-samples 标注 =====

test('样本不足（首跑）→P1+insufficient-samples 标注；二次 run 增量可判→健康 exit 0', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const metricsText = promText();
  const r1 = await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText }), stateDir, env: {}, smsSender: async () => { throw new Error('P1 不应发 SMS'); } });
  assert.equal(r1.exitCode, 1, '首跑 exit 1（plan 字面：样本不足→P1）');
  const insuff = r1.findings.filter((f) => f.insufficient);
  assert.ok(insuff.length >= 5, `增量类 check 全部标注（实得 ${insuff.length} 条）`);
  assert.ok(insuff.every((f) => f.level === 'P1'));

  // 状态持久化自证：last.json + heartbeat 落盘
  assert.ok(fs.existsSync(path.join(stateDir, 'collab-health-last.json')), 'last.json 落盘');
  assert.ok(fs.existsSync(path.join(stateDir, 'collab-health-heartbeat.txt')), 'heartbeat.txt 落盘');

  const r2 = await runCheck({ now: 1_000_000 + 300_000, fetchImpl: makeFetch({ metricsText }), stateDir, env: {}, smsSender: async () => { throw new Error('健康不应发 SMS'); } });
  assert.equal(r2.exitCode, 0, '二次 run 健康样本 exit 0');
  assert.deepEqual(r2.findings, []);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ===== it 4：外部整机可达性探测 = runbook 行（巡检脚本无法自证整机死亡） =====

test('外部整机可达性探测：runbook §6 行（第二机探测+crontab */5+心跳外层判据）', () => {
  const runbook = fs.readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  const s6 = runbook.split('## §6')[1]?.split('## §7')[0] ?? '';
  assert.ok(s6.includes('check-collab-health.mjs'), '§6 载明巡检脚本');
  assert.ok(s6.includes('*/5'), '§6 crontab */5 行（复制即用）');
  assert.ok(/第二机|uptime/.test(s6), '§6 第二机/第三方 uptime 外部探测行');
  assert.ok(/heartbeat[\s\S]{0,200}-mmin \+15|-mmin \+15|>15min/.test(s6), '§6 心跳外层停更>15min=P0 判据行');
});

// ===== P0/P1 逐面钉（evaluate 纯函数——runCheck 之外的可判性） =====

test('evaluate：not-serving>1min→P0；其余 ready=false reason→P1', () => {
  const base = parsePromText(promText());
  const e1 = evaluate({ metricsOk: true, metrics: base, readyOk: true, ready: { ready: false, reason: 'not-serving' } },
    { ts: 0, counters: {}, overload_tripped: 0, not_serving_since: 1_000_000 - 120_000, rounds: {} }, 1_000_000, {});
  assert.ok(e1.findings.some((f) => f.level === 'P0' && f.check.includes('not-serving')), '持续 not-serving>1min → P0');
  const e2 = evaluate({ metricsOk: true, metrics: base, readyOk: true, ready: { ready: false, reason: 'pg-down' } }, null, 1_000_000, {});
  assert.ok(e2.findings.some((f) => f.level === 'P1' && f.check === 'ready-false' && /pg-down/.test(f.detail)));
});

test('evaluate：heap 闸 tripped 连续两样本→P1（Y0c T20 常驻重标——原 P0）；spool 深度 50%/80% 预阈值 P1+满仓 P0', () => {
  const tripped = parsePromText(promText({ 'collab_overload_state{state="ok"}': 0, 'collab_overload_state{state="tripped"}': 1 }));
  const last = { ts: 0, counters: {}, overload_tripped: 1, not_serving_since: null, rounds: {} };
  const e = evaluate({ metricsOk: true, metrics: tripped, readyOk: true, ready: { ready: true } }, last, 1_000_000, {});
  assert.ok(e.findings.some((f) => f.level === 'P1' && f.check === 'collab_overload_state'), 'tripped 连续 → P1（常驻重标）');

  const cap = resolveSpoolCapacityBytes({});
  const half = parsePromText(promText({ yjs_spool_depth_bytes: Math.floor(cap * 0.5) + 1 }));
  const f50 = evaluate({ metricsOk: true, metrics: half, readyOk: true, ready: { ready: true } }, null, 1_000_000, {});
  assert.ok(f50.findings.some((f) => f.level === 'P1' && f.check.includes('50%')), '≥50% 预阈值 P1');
  const deep = parsePromText(promText({ yjs_spool_depth_bytes: Math.floor(cap * 0.8) + 1 }));
  const f80 = evaluate({ metricsOk: true, metrics: deep, readyOk: true, ready: { ready: true } }, null, 1_000_000, {});
  assert.ok(f80.findings.some((f) => f.level === 'P1' && f.check.includes('80%')), '≥80% 预阈值 P1');
  assert.ok(!f80.findings.some((f) => f.check.includes('50%')), '同指标高档命中不叠发低档（一条 SMS 面）');
  const full = parsePromText(promText({ yjs_spool_depth_bytes: cap }));
  const f100 = evaluate({ metricsOk: true, metrics: full, readyOk: true, ready: { ready: true } }, null, 1_000_000, {});
  assert.ok(f100.findings.some((f) => f.level === 'P0' && f.check.includes('full')), '满仓 P0');
});

test('evaluate：T14 四键（dirtyDocs/oldestUnflushed）越阈 P1+stuck 增量连续 2 轮 P1+ws_close 4410/4404 占比 P1', () => {
  const dirty = parsePromText(promText({ yjs_pending_projects: 21, yjs_oldest_unflushed_age_seconds: 121 }));
  const e = evaluate({ metricsOk: true, metrics: dirty, readyOk: true, ready: { ready: true } }, null, 1_000_000, {});
  assert.ok(e.findings.some((f) => f.level === 'P1' && f.check === 'yjs_pending_projects'), 'dirtyDocs 越阈 P1');
  assert.ok(e.findings.some((f) => f.level === 'P1' && f.check === 'yjs_oldest_unflushed_age_seconds'), 'oldestUnflushed 越阈 P1');

  // stuck 增量：第 1 轮记录、第 2 轮（连续）才 P1
  const s1 = parsePromText(promText({ yjs_doc_stuck_total: 1 }));
  const e1 = evaluate({ metricsOk: true, metrics: s1, readyOk: true, ready: { ready: true } },
    { ts: 0, counters: { yjs_doc_stuck_total: 0 }, overload_tripped: 0, not_serving_since: null, rounds: {} }, 1_000_000, {});
  assert.ok(!e1.findings.some((f) => f.check === 'yjs_doc_stuck_total' && !f.insufficient), '第 1 轮 stuck 增量不即红（连续 2 轮=10min 口径）');
  const s2 = parsePromText(promText({ yjs_doc_stuck_total: 2 }));
  const e2 = evaluate({ metricsOk: true, metrics: s2, readyOk: true, ready: { ready: true } }, e1.nextLast, 1_000_000 + 300_000, {});
  assert.ok(e2.findings.some((f) => f.level === 'P1' && f.check === 'yjs_doc_stuck_total'), '连续第 2 轮 stuck 增量 → P1');

  // ws_close 占比：4410+4404 占 6/7 ≥ 0.2 且 ≥5 次 → P1
  const ws = parsePromText(promText({
    'collab_ws_close_total{code="1000",reason="x"}': 1,
    'collab_ws_close_total{code="4410",reason="y"}': 4,
    'collab_ws_close_total{code="4404",reason="z"}': 2,
  }));
  const ew = evaluate({ metricsOk: true, metrics: ws, readyOk: true, ready: { ready: true } },
    { ts: 0, counters: { 'collab_ws_close_total': 0 }, overload_tripped: 0, not_serving_since: null, rounds: {} }, 1_000_000, {});
  assert.ok(ew.findings.some((f) => f.level === 'P1' && f.check === 'collab_ws_close_total'), '4410/4404 占比 ≥20% 且 ≥5 次 → P1');
});

test('evaluate：counter 进程重启回落=重基线不误报；metrics 不可达→P1+全增量 insufficient', () => {
  const afterRestart = parsePromText(promText({ yjs_spool_capacity_total: 0 }));
  const e = evaluate({ metricsOk: true, metrics: afterRestart, readyOk: true, ready: { ready: true } },
    { ts: 0, counters: { yjs_spool_capacity_total: 3 }, overload_tripped: 0, not_serving_since: null, rounds: {} }, 1_000_000, {});
  assert.ok(!e.findings.some((f) => f.check === 'yjs_spool_capacity_total' && !f.insufficient), 'counter 回落（进程重启）不判增量');

  const dead = evaluate({ metricsOk: false, metrics: null, readyOk: true, ready: { ready: true } }, null, 1_000_000, {});
  assert.ok(dead.findings.some((f) => f.level === 'P1' && f.check === 'metrics-unreachable'), 'metrics 拉取失败 → P1');
  assert.ok(dead.findings.filter((f) => f.insufficient).length >= 5, '全增量类 insufficient');
});

test('parsePromText：带标签/无标签/缺席序列语义', () => {
  const p = parsePromText('collab_overload_state{state="ok"} 1\nintent_frozen_stranded_total 0\n');
  assert.equal(p.get('collab_overload_state', { state: 'ok' }), 1);
  assert.equal(p.get('collab_overload_state', { state: 'tripped' }), null, '缺席 label 组合 → null');
  assert.equal(p.get('intent_frozen_stranded_total'), 0);
  assert.equal(p.get('yjs_spool_capacity_total'), null, '缺席序列 → null（调用面折 0）');
  assert.equal(p.sum('collab_overload_state'), 1);
});

// ===== T15 审查修复钉（spec 审查实测三缺陷：zero_conn 死代码/share 分子基线/label 族求和） =====

test('T15R1：zero_conn 恒值不回落连跑 3 轮→P1（zero_conn_last 持久化——死代码复活）', () => {
  const sample = { metricsOk: true, metrics: parsePromText(promText({ yjs_zero_conn_docs: 5 })), readyOk: true, ready: { ready: true } };
  const e1 = evaluate(sample, null, 1_000_000, {});
  const e2 = evaluate(sample, e1.nextLast, 1_000_000 + 300_000, {});
  const e3 = evaluate(sample, e2.nextLast, 1_000_000 + 600_000, {});
  assert.ok(e3.findings.some((f) => f.level === 'P1' && f.check === 'yjs_zero_conn_docs' && !f.insufficient),
    'zero_conn=5 恒值 3 轮 → P1（现状 zero_conn_last 恒 null——prevV!==null 不可达，P1 永不触发）');
});

test('T15R2：share 分子=同口径窗口增量（历史 4410 累计不折分子）+首跑标 insufficient', () => {
  // run1 建基线：4410 历史累计 1000
  const c1 = parsePromText(promText({ 'collab_ws_close_total{code="4410",reason="y"}': 1000 }));
  const e1 = evaluate({ metricsOk: true, metrics: c1, readyOk: true, ready: { ready: true } }, null, 1_000_000, {});
  assert.ok(e1.findings.some((f) => f.check === 'collab_ws_close_total' && f.insufficient),
    'share 首跑标 insufficient（份额基线未建）——现状静默跳过');
  // run2：新窗族总量 +5（全为正常 code=1000）、4410 累计不动 → 分子应为 0（现状=绝对累计 1000/5=20000% 误报 P1）
  const c2 = parsePromText(promText({ 'collab_ws_close_total{code="4410",reason="y"}': 1000, 'collab_ws_close_total{code="1000",reason="x"}': 5 }));
  const e2 = evaluate({ metricsOk: true, metrics: c2, readyOk: true, ready: { ready: true } }, e1.nextLast, 1_000_000 + 300_000, {});
  assert.ok(!e2.findings.some((f) => f.check === 'collab_ws_close_total' && !f.insufficient),
    '分子分母同口径窗口增量——历史累计不折分子，新窗仅 5 次正常关闭不误报');
  // run3 正路径：新窗 4410 +5 / 总量 +5 → 100% ≥ 20% 触发（防退化钉）
  const c3 = parsePromText(promText({ 'collab_ws_close_total{code="4410",reason="y"}': 1005, 'collab_ws_close_total{code="1000",reason="x"}': 5 }));
  const e3 = evaluate({ metricsOk: true, metrics: c3, readyOk: true, ready: { ready: true } }, e2.nextLast, 1_000_000 + 600_000, {});
  assert.ok(e3.findings.some((f) => f.level === 'P1' && f.check === 'collab_ws_close_total'),
    '同口径窗口增量正路径仍触发（4410 新窗 5/5=100%）');
});

test('T15R3：无 labels counter-delta 对 labelNames 族求和（非首 series 增量不漏报 P0）', () => {
  const b1 = parsePromText(promText());   // 基线含 node-deleted（首 series）+precall-miss 双 cause
  const e1 = evaluate({ metricsOk: true, metrics: b1, readyOk: true, ready: { ready: true } }, null, 1_000_000, {});
  const b2 = parsePromText(promText({ 'ai_artifact_discarded_total{cause="precall-miss"}': 5 }));   // 仅非首 series +5
  const e2 = evaluate({ metricsOk: true, metrics: b2, readyOk: true, ready: { ready: true } }, e1.nextLast, 1_000_000 + 300_000, {});
  assert.ok(e2.findings.some((f) => f.level === 'P0' && f.check === 'ai_artifact_discarded_total'),
    '非首 series（cause=precall-miss）+5 → P0（现状 m.get 只取 prom 文本首个 series——漏报）');
});

// ===== T15 质量审查修复钉（C1 metrics 闪断基线毒化伪造资金 P0 / I1 状态 JSON 容错 / M3 节流戳时机） =====

test('T15Q-C1：metrics 闪断→恢复→零新增事件不告 P0/P1（基线保留非毒化为 0）+share 分子基线同保留', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const sent = [];
  const smsSender = async (check) => { sent.push(check); };
  // run1 建基线：资金不变量历史累计 3 + ws_close 4410 历史累计 1000（首跑 insuff → 重基线在累计值）
  const hist = promText({
    intent_frozen_stranded_total: 3,
    'collab_ws_close_total{code="4410",reason="y"}': 1000,
    'collab_ws_close_total{code="1000",reason="x"}': 2,
  });
  const r1 = await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText: hist }), stateDir, env: {}, smsSender });
  assert.equal(r1.exitCode, 1, '首跑 insuff（预期 P1）');
  assert.equal(sent.length, 0);
  // run2 闪断：/metrics 瞬时不可达（本轮 P1 属预期）——旧码将已建基线毒化为 0
  const r2 = await runCheck({ now: 1_000_000 + 300_000, fetchImpl: makeFetch({ metricsText: null }), stateDir, env: {}, smsSender });
  assert.equal(r2.exitCode, 1, '闪断轮 metrics-unreachable P1（预期）');
  // run3 恢复：各 counter 累计不动（零新增事件）→ 不得伪造 P0/P1/SMS
  const r3 = await runCheck({ now: 1_000_000 + 600_000, fetchImpl: makeFetch({ metricsText: hist }), stateDir, env: {}, smsSender });
  assert.equal(r3.exitCode, 0, '恢复轮零新增——基线被毒化为 0 时此处伪造 intent_frozen_stranded_total P0（delta=3-0）+SMS');
  assert.deepEqual(r3.findings, []);
  assert.equal(sent.length, 0, '零新增事件不得发 SMS');
  // run4：恢复后首个真实增量窗=5 次正常关闭（4410 历史不动）→ 分子基线保留则分子=0 不告
  const plus5 = promText({
    intent_frozen_stranded_total: 3,
    'collab_ws_close_total{code="4410",reason="y"}': 1000,
    'collab_ws_close_total{code="1000",reason="x"}': 7,
  });
  const r4 = await runCheck({ now: 1_000_000 + 900_000, fetchImpl: makeFetch({ metricsText: plus5 }), stateDir, env: {}, smsSender });
  assert.equal(r4.exitCode, 0, 'share 分子基线毒化为 0 时 1000/5=20000% 伪造 share P1');
  assert.deepEqual(r4.findings, []);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('T15Q-C1：evaluate 闪断轮 nextLast 保留基线（counters 主键/share 分子键/zero_conn_last 不写 0）', () => {
  const last = {
    ts: 0, overload_tripped: 0, not_serving_since: null, zero_conn_last: 5,
    counters: { intent_frozen_stranded_total: 3, collab_ws_close_total: 1002, 'collab_ws_close_total{code="4410"}': 1000 },
    rounds: {},
  };
  const e = evaluate({ metricsOk: false, metrics: null, readyOk: true, ready: { ready: true } }, last, 1_000_000, {});
  assert.equal(e.nextLast.counters.intent_frozen_stranded_total, 3, 'counter 主基线保留（不写 0）');
  assert.equal(e.nextLast.counters['collab_ws_close_total{code="4410"}'], 1000, 'share 分子基线保留（不写 0）');
  assert.equal(e.nextLast.zero_conn_last, 5, 'zero_conn_last 保留（不毒化为 0）');
});

test('T15Q-I1：状态 JSON 损坏（torn write）→视同首跑重基线（非结构性 exit 2）；次轮健康自愈', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const metricsText = promText();
  await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText }), stateDir, env: {}, smsSender: null });
  // 撕裂写（写一半/截断）——旧码 JSON.parse throw → 每轮结构性 exit 2 无 SMS 无自愈
  fs.writeFileSync(path.join(stateDir, 'collab-health-last.json'), '{"ts":1000000,"counters":{');
  fs.writeFileSync(path.join(stateDir, 'collab-health-sms-throttle.json'), '{"yjs_');
  const r2 = await runCheck({ now: 1_000_000 + 300_000, fetchImpl: makeFetch({ metricsText }), stateDir, env: {}, smsSender: null });
  assert.equal(r2.exitCode, 1, '损坏态视同首跑——insuff P1（不 throw 结构性 exit 2）');
  const r3 = await runCheck({ now: 1_000_000 + 600_000, fetchImpl: makeFetch({ metricsText }), stateDir, env: {}, smsSender: null });
  assert.equal(r3.exitCode, 0, '重基线后次轮健康 exit 0（自愈闭环）');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('T15Q-M3：SMS 发送失败不消耗节流窗——同 check 节流窗内下轮重试可发', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const sent = [];
  let smsDown = true;
  const smsSender = async (check) => { if (smsDown) throw new Error('sms down'); sent.push(check); };
  const env = {};
  await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText: promText() }), stateDir, env, smsSender });   // 基线
  // run2：P0 命中但 SMS 发送失败——旧码节流戳已写 → 窗内复发被吞
  await runCheck({ now: 1_000_000 + 300_000, fetchImpl: makeFetch({ metricsText: promText({ yjs_spool_capacity_total: 1 }) }), stateDir, env, smsSender });
  assert.equal(sent.length, 0, 'run2 发送失败');
  smsDown = false;
  // run3：5min 后（节流窗 15min 内）同 check 复发——节流戳未消耗应重试发送
  await runCheck({ now: 1_000_000 + 600_000, fetchImpl: makeFetch({ metricsText: promText({ yjs_spool_capacity_total: 2 }) }), stateDir, env, smsSender });
  assert.equal(sent.length, 1, '失败轮未写节流戳——窗内复发重试发送（不被失败消耗）');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ===== Y0c T20（Z122④ 四稳态判据扩表+Z92 改形+heap 闸按常驻重标——先红：改造前无这些 check 即红） =====

const LAST_ZERO = { ts: 0, counters: {}, overload_tripped: 0, not_serving_since: null, rounds: {} };
const evalOk = (metrics, last, now = 1_000_000) =>
  evaluate({ metricsOk: true, metrics, readyOk: true, ready: { ready: true } }, last, now, {});

test('T20 四稳态（Z122④）：destroy_timeout 面/quiesce-timeout/stacked 增量→P1；release_with_pending 连续 2 轮才 P1（T17 评审观察项：refCount>0 瞬态 tick≠三出口病理——读数排除交织窗）', () => {
  const STEADY_ZERO = {
    ts: 0, overload_tripped: 0, not_serving_since: null, rounds: {},
    counters: {
      yjs_shutdown_direct_leak_total: 0,
      'collab_doc_vacuum_total{result="quiesce-timeout"}': 0,
      collab_vacuum_autotrigger_stacked_total: 0,
      yjs_release_with_pending_total: 0,
    },
  };
  const s1 = parsePromText(promText({
    yjs_shutdown_direct_leak_total: 1,
    'collab_doc_vacuum_total{result="quiesce-timeout"}': 1,
    collab_vacuum_autotrigger_stacked_total: 1,
    yjs_release_with_pending_total: 1,
  }));
  const e1 = evalOk(s1, STEADY_ZERO);
  for (const c of ['yjs_shutdown_direct_leak_total', 'collab_doc_vacuum_total', 'collab_vacuum_autotrigger_stacked_total']) {
    assert.ok(e1.findings.some((f) => f.level === 'P1' && f.check === c), `${c} 增量→P1（改造前无此 check——先红）`);
  }
  assert.ok(!e1.findings.some((f) => f.check === 'yjs_release_with_pending_total' && !f.insufficient),
    'release_with_pending 第 1 轮增量不即红（交织窗排除——rounds 2）');
  const s2 = parsePromText(promText({
    yjs_shutdown_direct_leak_total: 1,
    'collab_doc_vacuum_total{result="quiesce-timeout"}': 1,
    collab_vacuum_autotrigger_stacked_total: 1,
    yjs_release_with_pending_total: 2,
  }));
  const e2 = evalOk(s2, e1.nextLast, 1_000_000 + 300_000);
  assert.ok(e2.findings.some((f) => f.level === 'P1' && f.check === 'yjs_release_with_pending_total'),
    '连续第 2 轮增量 → P1（持续拒绝=三出口病理面）');
});

test('T20 Z92 两分支（非恒真改形）：超限时必有 over_limit/evicted 计数（两轮——tick ≤15s 滞后窗排除）；执法响应在场不告；上限内 over_limit 增量连续 2 轮才告', () => {
  const limit = 402_653_184;   // resolveMaxResidentBytes({}) 默认 384MiB（residency 使用点默认同源）
  const GUARD_ZERO = { ts: 0, counters: { yjs_resident_over_limit_total: 0 }, overload_tripped: 0, not_serving_since: null, rounds: {} };   // 分支 B 基线预建（stuck 用例同形态）
  // 分支 A：bytes 超限 ∧ over_limit=0 ∧ evicted=0 → 首 2 轮后 P1（约束死键=假门禁形态——v5「≤上限恒真」的改形）
  const over = parsePromText(promText({ yjs_resident_bytes: limit + 1 }));
  const a1 = evalOk(over, LAST_ZERO);
  assert.ok(!a1.findings.some((f) => f.check === 'yjs_resident_bytes' && !f.insufficient), '分支 A 首轮记录不即红（reaper tick ≤15s 滞后窗）');
  const a2 = evalOk(over, a1.nextLast, 1_000_000 + 300_000);
  assert.ok(a2.findings.some((f) => f.level === 'P1' && f.check === 'yjs_resident_bytes' && /超限/.test(f.detail)),
    '持续超限零执法响应 → P1');
  // 分支 A'：超限但 evicted>0（over_limit 同步在场）→ 执法响应在场不告
  const overEv = parsePromText(promText({ yjs_resident_bytes: limit + 1, 'yjs_resident_over_limit_total{kind="bytes"}': 3, 'yjs_doc_evicted_total{reason="lru"}': 2 }));
  const r1 = evalOk(overEv, LAST_ZERO);
  const r2 = evalOk(overEv, r1.nextLast, 1_000_000 + 300_000);
  assert.ok(!r2.findings.some((f) => f.check === 'yjs_resident_bytes'), '超限但有 over_limit/evicted 执法响应——不告（响应面非病理面）');
  // 分支 B：上限内 over_limit 增量——第 1 轮记录、连续第 2 轮才 P1；稳定（或回落重基线）不告
  const b1 = parsePromText(promText({ 'yjs_resident_over_limit_total{kind="bytes"}': 1 }));
  const bb1 = evalOk(b1, GUARD_ZERO);
  assert.ok(!bb1.findings.some((f) => f.check === 'yjs_resident_bytes' && !f.insufficient), '上限内增量首轮不即红（样本间瞬态超限已恢复属机制工作）');
  const b2 = parsePromText(promText({ 'yjs_resident_over_limit_total{kind="bytes"}': 2 }));
  const bb2 = evalOk(b2, bb1.nextLast, 1_000_000 + 300_000);
  assert.ok(bb2.findings.some((f) => f.level === 'P1' && f.check === 'yjs_resident_bytes'), '上限内连续 2 轮增量 → P1（判据漂移/持续超限回摆形态）');
  const b3 = parsePromText(promText({ 'yjs_resident_over_limit_total{kind="bytes"}': 2 }));
  const bb3 = evalOk(b3, bb2.nextLast, 1_000_000 + 600_000);
  assert.ok(!bb3.findings.some((f) => f.check === 'yjs_resident_bytes'), '计数稳定（历史已恢复episode）不告');
});

test('T20 heap 闸按常驻重标：tripped 持续两样本 → P1 非 P0（常驻集=预期态——冷 doc 拒绝期 tripped=1 是 Z126① 合法降级；A2 单进程段面，双进程阈值重标归片 D 实测）', () => {
  const tripped = parsePromText(promText({ 'collab_overload_state{state="ok"}': 0, 'collab_overload_state{state="tripped"}': 1 }));
  const last = { ts: 0, counters: {}, overload_tripped: 1, not_serving_since: null, rounds: {} };
  const e = evalOk(tripped, last);
  const f = e.findings.find((x) => x.check === 'collab_overload_state');
  assert.ok(f && f.level === 'P1', `tripped 连续两样本 → P1（原 P0 重标——先红）；实得 ${JSON.stringify(f)}`);
});

// ===== Y0c T29-II（Z130/Z148②④/Z116 分集/R6/R8）：worker 存活侦测→动作闭环 =====

/** evaluate 直调用 worker 健康样本包装（api 面健康基线+worker 3002 健康文本） */
const workerSample = (workerText, over = {}) => ({
  metricsOk: true, metrics: parsePromText(promText()), readyOk: true, ready: { ready: true, workers: HEALTHY_WORKERS },
  workerOk: true, workerMetrics: parsePromText(workerText), workerSkipped: false, ...over,
});

test('T29-II R8（出口判据先红构造）：worker 3002 不可达（kill worker≡死端口）⇒ P0+exit 2；健康轮同构造 exit 0 对照', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  // 对照轮：双端点健康——run1 insuff（exit 1）→ run2 exit 0
  await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText: promText() }), stateDir, env: {} });
  const ok = await runCheck({ now: 1_000_000 + 300_000, fetchImpl: makeFetch({ metricsText: promText() }), stateDir, env: {} });
  assert.equal(ok.exitCode, 0, '双端点健康 exit 0（对照——实现前 worker 面不读也恒 0，无判别力）');
  // kill worker 构造：3002 无监听（fetch throw）⇒ 非零退出+P0
  const dead = await runCheck({ now: 1_000_000 + 600_000, fetchImpl: makeFetch({ metricsText: promText(), workerMetricsText: null }), stateDir, env: {} });
  assert.equal(dead.exitCode, 2, 'worker 3002 不可达 ⇒ exit 2（实现前此处 0=红）');
  assert.ok(dead.findings.some((f) => f.level === 'P0' && f.check === 'worker-metrics-unreachable'),
    `P0 worker-metrics-unreachable 在场（实得 ${JSON.stringify(dead.findings)}）`);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('T29-II R6a：worker 端点健康——两族带 role="worker" 且阈值内 ⇒ 零 worker findings；超阈 ⇒ P1', () => {
  const healthy = evaluate(workerSample(workerPromText()), null, 1_000_000, {});
  assert.ok(!healthy.findings.some((f) => f.check.startsWith('nodejs_eventloop_lag_seconds') || f.check.startsWith('process_tree_rss_bytes')),
    `健康文本零 worker 族 findings（实得 ${JSON.stringify(healthy.findings)}）`);
  const lag = evaluate(workerSample(workerPromText({ 'nodejs_eventloop_lag_seconds{role="worker"}': 5 })), null, 1_000_000, {});
  assert.ok(lag.findings.some((f) => f.level === 'P1' && f.check === 'nodejs_eventloop_lag_seconds'), 'lag 5s 超阈 → P1');
  const rss = evaluate(workerSample(workerPromText({ 'process_tree_rss_bytes{role="worker"}': 500 * 1024 * 1024 })), null, 1_000_000, {});
  assert.ok(rss.findings.some((f) => f.level === 'P1' && f.check === 'process_tree_rss_bytes'), 'RSS 500MiB 超 480M 口径 → P1');
});

test('T29-II Z116 分集：worker 端点所读族缺 role="worker"（漏调 setDefaultLabels 运行时侦测面）⇒ 红；族缺席 ⇒ 红', () => {
  // 缺 role 标签（裸族名样本）
  const noRole = evaluate(workerSample('nodejs_eventloop_lag_seconds 0.002\nprocess_tree_rss_bytes{role="worker"} 1000\n'), null, 1_000_000, {});
  assert.ok(noRole.findings.some((f) => f.level === 'P1' && f.check === 'nodejs_eventloop_lag_seconds' && /role/.test(f.detail)),
    `缺 role 样本 → P1（实得 ${JSON.stringify(noRole.findings)}）`);
  // role 异值（api 族样本混入 worker 端点=分集破坏）
  const wrongRole = evaluate(workerSample('nodejs_eventloop_lag_seconds{role="api"} 0.002\nprocess_tree_rss_bytes{role="worker"} 1000\n'), null, 1_000_000, {});
  assert.ok(wrongRole.findings.some((f) => f.level === 'P1' && f.check === 'nodejs_eventloop_lag_seconds' && /role/.test(f.detail)), 'role="api" 混入 → P1');
  // 族缺席（MetricsCore 未装配面）
  const absent = evaluate(workerSample('nodejs_eventloop_lag_seconds{role="worker"} 0.002\n'), null, 1_000_000, {});
  assert.ok(absent.findings.some((f) => f.level === 'P1' && f.check === 'process_tree_rss_bytes' && /缺席/.test(f.detail)), '族缺席 → P1');
});

test('T29-II R6b：COLLAB_HEALTH_SKIP_WORKER=1 ⇒ 跳过全部 worker 端点检查（3002 死也零 worker findings——COLLAB_ROLE=all 降级出口）', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const env = { COLLAB_HEALTH_SKIP_WORKER: '1' };
  await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText: promText(), workerMetricsText: null }), stateDir, env });
  const r2 = await runCheck({ now: 1_000_000 + 300_000, fetchImpl: makeFetch({ metricsText: promText(), workerMetricsText: null }), stateDir, env });
  assert.ok(!r2.findings.some((f) => f.check === 'worker-metrics-unreachable'), 'skip 档零 worker 端点 findings');
  assert.equal(r2.exitCode, 0, 'skip 档 3002 死仍健康 exit 0（api 面健康时）');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('T29-II R6c：ready workers 维度（token 档）——registered=0/维度缺失/探测 null ⇒ P0；waiting>5 ⇒ P1', () => {
  // registered=0（worker 静默死亡面——enqueue fail-closed 已拒，巡检升 P0）
  const zero = { ...HEALTHY_WORKERS, execution: { registered: 0, waiting: 0 } };
  const e1 = evaluate({ metricsOk: true, metrics: parsePromText(promText()), readyOk: true, ready: { ready: true, workers: zero }, workerOk: true, workerMetrics: parsePromText(workerPromText()), workerSkipped: false }, null, 1_000_000, {});
  assert.ok(e1.findings.some((f) => f.level === 'P0' && f.check === 'ready-workers[execution].registered'), `registered=0 → P0（实得 ${JSON.stringify(e1.findings)}）`);
  // 维度缺失（token 未带/api 版本旧——巡检配置红 fail-closed）
  const e2 = evaluate({ metricsOk: true, metrics: parsePromText(promText()), readyOk: true, ready: { ready: true }, workerOk: true, workerMetrics: parsePromText(workerPromText()), workerSkipped: false }, null, 1_000_000, {});
  assert.ok(e2.findings.some((f) => f.level === 'P0' && f.check === 'ready-workers-missing'), 'workers 维度缺失 → P0');
  // 探测失败 null（Redis 错降级——fail-closed 告）
  const nul = { ...HEALTHY_WORKERS, 'ai-image-edit': null };
  const e3 = evaluate({ metricsOk: true, metrics: parsePromText(promText()), readyOk: true, ready: { ready: true, workers: nul }, workerOk: true, workerMetrics: parsePromText(workerPromText()), workerSkipped: false }, null, 1_000_000, {});
  assert.ok(e3.findings.some((f) => f.level === 'P0' && f.check === 'ready-workers[ai-image-edit].registered'), 'registered=null → P0');
  // waiting 阈值 5（消费滞后——worker 活但吞吐不足；T12 后名单双队列——用 execution 触发）
  const wait = { ...HEALTHY_WORKERS, execution: { registered: 1, waiting: 6 } };
  const e4 = evaluate({ metricsOk: true, metrics: parsePromText(promText()), readyOk: true, ready: { ready: true, workers: wait }, workerOk: true, workerMetrics: parsePromText(workerPromText()), workerSkipped: false }, null, 1_000_000, {});
  assert.ok(e4.findings.some((f) => f.level === 'P1' && f.check === 'ready-workers[execution].waiting'), 'waiting=6>5 → P1');
  assert.ok(!e4.findings.some((f) => f.level === 'P0' && f.check.startsWith('ready-workers')), 'waiting 超阈不升 P0（worker 在场）');
});

test('T29-II 裁决③：/api/ready 请求携带 x-prometheus-token（与 /metrics 同款 headers——token 档 workers 维度可读面）', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url: String(url), headers: opts?.headers });
    const u = String(url);
    if (u.includes(':3002')) return { ok: true, status: 200, text: async () => workerPromText() };
    if (u.endsWith('/metrics')) return { ok: true, status: 200, text: async () => promText() };
    return { ok: true, status: 200, json: async () => ({ ready: true, workers: HEALTHY_WORKERS }) };
  };
  await runCheck({ now: 1_000_000, fetchImpl, stateDir, env: { PROMETHEUS_TOKEN: 'tok' } });
  const readyReq = seen.find((s) => s.url.endsWith('/api/ready'));
  assert.deepEqual(readyReq.headers, { 'x-prometheus-token': 'tok' }, '/api/ready 带 token header（实现前 undefined=红）');
  const workerReq = seen.find((s) => s.url.includes(':3002'));
  assert.deepEqual(workerReq.headers, { 'x-prometheus-token': 'tok' }, 'worker 3002 同源 token');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('T29-II C-1：两 token 异值时 ready 请求带 COLLAB_ADMIN_TOKEN（controller 回退链镜像）、metrics/3002 维持 PROMETHEUS_TOKEN', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url: String(url), headers: opts?.headers });
    const u = String(url);
    if (u.includes(':3002')) return { ok: true, status: 200, text: async () => workerPromText() };
    if (u.endsWith('/metrics')) return { ok: true, status: 200, text: async () => promText() };
    return { ok: true, status: 200, json: async () => ({ ready: true, workers: HEALTHY_WORKERS }) };
  };
  await runCheck({ now: 1_000_000, fetchImpl, stateDir, env: { PROMETHEUS_TOKEN: 'prom-tok', COLLAB_ADMIN_TOKEN: 'admin-tok' } });
  // collab-ready.controller.ts:31-32 授权档 token=COLLAB_ADMIN_TOKEN ?? PROMETHEUS_TOKEN——admin 已设
  // 时 PROMETHEUS_TOKEN 不被接受；错配⇒公开五键档⇒workers 缺失⇒ready-workers-missing 永久 P0 误报
  const readyReq = seen.find((s) => s.url.endsWith('/api/ready'));
  assert.deepEqual(readyReq.headers, { 'x-prometheus-token': 'admin-tok' }, '/api/ready 带 admin token（现实现带 prom-tok=红）');
  const metricsReq = seen.find((s) => s.url.endsWith('/metrics') && !s.url.includes(':3002'));
  assert.deepEqual(metricsReq.headers, { 'x-prometheus-token': 'prom-tok' }, '/metrics 只认 PROMETHEUS_TOKEN 不动');
  const workerReq = seen.find((s) => s.url.includes(':3002'));
  assert.deepEqual(workerReq.headers, { 'x-prometheus-token': 'prom-tok' }, 'worker 3002 只认 PROMETHEUS_TOKEN 不动');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('T29-II R6d：collab_worker_absent_total counter-delta——窗口增量>0 ⇒ P1（enqueue fail-closed 拒绝面）', () => {
  const last = { ts: 0, counters: { collab_worker_absent_total: 0 }, overload_tripped: 0, not_serving_since: null, rounds: {} };
  const s = parsePromText(promText({ 'collab_worker_absent_total{queue="execution"}': 2 }));
  const e = evaluate({ metricsOk: true, metrics: s, readyOk: true, ready: { ready: true, workers: HEALTHY_WORKERS }, workerOk: true, workerMetrics: parsePromText(workerPromText()), workerSkipped: false }, last, 1_000_000, {});
  assert.ok(e.findings.some((f) => f.level === 'P1' && f.check === 'collab_worker_absent_total'), `增量 +2 → P1（实得 ${JSON.stringify(e.findings)}）`);
});

test('T29-II R6e（Z148④）：yjs_degraded_docs >0 单轮 WARN（P1）/连续 2 轮 ERROR（P0）；yjs_updates_rows_total 超阈 WARN（观测项 Z125）', () => {
  const base = { metricsOk: true, readyOk: true, ready: { ready: true, workers: HEALTHY_WORKERS }, workerOk: true, workerMetrics: parsePromText(workerPromText()), workerSkipped: false };
  const degraded = parsePromText(promText({ yjs_degraded_docs: 2 }));
  const r1 = evaluate({ ...base, metrics: degraded }, { ts: 0, counters: {}, overload_tripped: 0, not_serving_since: null, rounds: {} }, 1_000_000, {});
  const w = r1.findings.find((f) => f.check === 'yjs_degraded_docs' && !f.insufficient);
  assert.ok(w && w.level === 'P1', `>0 首见 → WARN P1（实得 ${JSON.stringify(w)}）`);
  const r2 = evaluate({ ...base, metrics: degraded }, r1.nextLast, 1_000_000 + 300_000, {});
  assert.ok(r2.findings.some((f) => f.level === 'P0' && f.check === 'yjs_degraded_docs'), '连续第 2 轮 → ERROR P0（持续 N 分钟口径=2 样本）');
  // 回落即解除（rounds 清零）
  const back = evaluate({ ...base, metrics: parsePromText(promText({ yjs_degraded_docs: 0 })) }, r2.nextLast, 1_000_000 + 600_000, {});
  assert.ok(!back.findings.some((f) => f.check === 'yjs_degraded_docs' && !f.insufficient), '回落 0 → 解除');
  // yjs_updates_rows_total（gauge-max 无 rounds——瞬时 WARN）
  const rows = evaluate({ ...base, metrics: parsePromText(promText({ yjs_updates_rows_total: 100_001 })) }, null, 1_000_000, {});
  assert.ok(rows.findings.some((f) => f.level === 'P1' && f.check === 'yjs_updates_rows_total'), '行数超阈 → P1 预警（观测项非机制项）');
});

// ===== C3-1（doc-append-gap-alert）：worker 3002 审计族检查（AUDIT_WORKER_CHECKS 消费面——红⑥⑦ 先红） =====

/** C3 审计族跨 run 基线（w3002: 键=worker 3002 审计段状态；无前缀同名键=api 侧 THRESHOLDS 循环基线
 *  〔api 3000 无此族折 0〕——两段同名指标状态键以 w3002: 前缀隔离，两侧基线都预建） */
const C3_LAST = (over = {}) => ({
  ts: 0, overload_tripped: 0, not_serving_since: null, zero_conn_last: null,
  counters: {
    'w3002:doc_append_gap_total': 0, 'w3002:collab_append_audit_purge_stale_total': 0,
    doc_append_gap_total: 0, collab_append_audit_purge_stale_total: 0,   // api 侧 THRESHOLDS 循环（0 采样折 0）
    ...over,
  },
  rounds: {},
});

test('C3 红⑥：audit 族缺席（audit worker 未装配）⇒ P1 缺样本 unobservable；last_run 样本年龄>15min ⇒ P1 stale（worker 停跑半死面→health 红 exit 1；进程死=worker-metrics-unreachable P0 既有承担）；fresh ⇒ 零 audit findings', () => {
  // ① 族缺席（worker.module 缺 CollabAppendAuditWorker 注册形态——3002 无审计族）
  const absentText = 'nodejs_eventloop_lag_seconds{role="worker"} 0.002\nprocess_tree_rss_bytes{role="worker"} 209715200\n';
  const absent = evaluate(workerSample(absentText), null, 1_000_000, {});
  assert.ok(absent.findings.some((f) => f.level === 'P1' && /unobservable/.test(f.detail)),
    `audit 族缺席 ⇒ P1 缺样本 unobservable（实得 ${JSON.stringify(absent.findings)}）`);
  // ② 样本年龄：last_run=99（s）→ age=901s > 15min ⇒ P1（worker 进程活而审计 tick 死——红⑥ 半死面；
  //    进程死=worker-metrics-unreachable P0 既有承担——exit 2+SMS，本档=审计链专用侦测）
  const stale = evaluate(workerSample(workerPromText({ 'collab_append_audit_last_run_unix_seconds{role="worker"}': 99 })), null, 1_000_000, {});
  assert.ok(stale.findings.some((f) => f.level === 'P1' && f.check === 'collab-append-audit-stale'),
    `样本年龄>15min ⇒ P1 stale（实得 ${JSON.stringify(stale.findings)}）`);
  // ③ fresh（=1000s ⇒ age 0）+ 两侧基线已建 ⇒ 零 audit findings（age/stale/current/gap/purge 全静默）
  const fresh = evaluate(workerSample(workerPromText()), C3_LAST(), 1_000_000, {});
  const auditFindings = fresh.findings.filter((f) => /append|doc_append|append_audit/.test(f.check + f.detail));
  assert.deepEqual(auditFindings, [], `fresh 审计族零 findings（实得 ${JSON.stringify(auditFindings)}）`);
});

test('C3 红⑦：doc_append_gap_total 窗口增量 ⇒ P0；counter 回落（worker 重启）重基线不误报；current>0 连续 2 轮 ⇒ P1+回落解除；purge_stale 增量 ⇒ P1', () => {
  // 窗口增量 +1 ⇒ P0（charter increase([5m])>0——0 丢失口径）
  const g = evaluate(workerSample(workerPromText({ 'doc_append_gap_total{role="worker"}': 1 })), C3_LAST(), 1_000_000, {});
  assert.ok(g.findings.some((f) => f.level === 'P0' && f.check === 'doc_append_gap_total'), `窗口增量 ⇒ P0（实得 ${JSON.stringify(g.findings)}）`);
  // 回落（基线 3 → 当前 0=worker 重启）重基线不误报
  const back = evaluate(workerSample(workerPromText()), C3_LAST({ 'w3002:doc_append_gap_total': 3 }), 1_000_000, {});
  assert.ok(!back.findings.some((f) => f.check === 'doc_append_gap_total' && !f.insufficient), '回落重基线不误报');
  // current>0：第 1 轮记录不即红、第 2 轮 P1、回落解除
  const cur = workerPromText({ 'collab_doc_append_gap_current{role="worker"}': 2 });
  const c1 = evaluate(workerSample(cur), C3_LAST(), 1_000_000, {});
  assert.ok(!c1.findings.some((f) => f.check === 'collab_doc_append_gap_current' && !f.insufficient), 'current 第 1 轮不即红（悬而未决排除瞬态）');
  const c2 = evaluate(workerSample(cur), c1.nextLast, 1_000_000 + 300_000, {});
  assert.ok(c2.findings.some((f) => f.level === 'P1' && f.check === 'collab_doc_append_gap_current'), 'current 持续第 2 轮 ⇒ P1');
  const c3 = evaluate(workerSample(workerPromText()), c2.nextLast, 1_000_000 + 600_000, {});
  assert.ok(!c3.findings.some((f) => f.check === 'collab_doc_append_gap_current' && !f.insufficient), 'current 回落解除');
  // purge 义务年龄窗口增量 ⇒ P1（红②——独立告警通道）
  const p = evaluate(workerSample(workerPromText({ 'collab_append_audit_purge_stale_total{role="worker"}': 1 })), C3_LAST(), 1_000_000, {});
  assert.ok(p.findings.some((f) => f.level === 'P1' && f.check === 'collab_append_audit_purge_stale_total'), 'purge 义务年龄增量 ⇒ P1');
});

test('C3 红⑦：P0 → exit 2+SMS 恰一条（[P0]doc_append_gap_total——阈值触发→真实发送链路穿 runCheck；SMS 实弹=服务器侧测试号码+演练标签，runbook §6 演练行）', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-c3-'));
  const sent = [];
  const smsSender = async (check, text) => { sent.push({ check, text }); };
  // run1 建基线（双端点健康——审计族 fresh）
  const r1 = await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText: promText(), workerMetricsText: workerPromText() }), stateDir, env: {}, smsSender });
  assert.equal(r1.exitCode, 1, '首跑 insuff（预期 P1）');
  // run2：worker 3002 doc_append_gap_total 0→1（新 gap 边沿）⇒ P0 → SMS 恰一条
  const r2 = await runCheck({ now: 1_000_000 + 300_000, fetchImpl: makeFetch({ metricsText: promText(), workerMetricsText: workerPromText({ 'doc_append_gap_total{role="worker"}': 1 }) }), stateDir, env: {}, smsSender });
  assert.equal(r2.exitCode, 2, 'P0 ⇒ exit 2');
  const p0 = r2.findings.filter((f) => f.level === 'P0');
  assert.equal(p0.length, 1, `恰一个 P0（实得 ${JSON.stringify(p0)}）`);
  assert.equal(p0[0].check, 'doc_append_gap_total');
  assert.equal(sent.length, 1, 'SMS 恰一条');
  assert.match(sent[0].text, /doc_append_gap_total/);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ===== C2-1（OpsGate 主体——frozen_age 分级 P1@1h/P0@6h；source=worker 3002 操作判定段） =====

test('C2-1：frozen_age ≥6h ⇒ P0（取最高档不叠发）；≥1h<6h ⇒ P1；<1h/0 ⇒ 零 findings；族缺席（gate 维护面破）⇒ P1 unobservable', () => {
  // ① ≥6h：P0 高档命中不叠发 P1（一条 SMS 面——gauge-tier 同语义）
  const over6h = evaluate(workerSample(workerPromText({ 'collab_ops_gate_frozen_age{role="worker"}': OPS_GATE_CHECKS.p0Ms / 1000 })), null, 1_000_000, {});
  const gate6 = over6h.findings.filter((f) => f.check.includes('collab_ops_gate_frozen_age'));
  assert.equal(gate6.length, 1, `恰一条（实得 ${JSON.stringify(gate6)}）`);
  assert.equal(gate6[0].level, 'P0', '≥6h ⇒ P0（canary 冻结 6h 未 ack=磁盘不一致悬置面升级）');
  // ② ≥1h<6h ⇒ P1
  const over1h = evaluate(workerSample(workerPromText({ 'collab_ops_gate_frozen_age{role="worker"}': OPS_GATE_CHECKS.p1Ms / 1000 })), null, 1_000_000, {});
  assert.ok(over1h.findings.some((f) => f.level === 'P1' && f.check.includes('collab_ops_gate_frozen_age')), '≥1h ⇒ P1（分诊+解冻 ack 处置序 runbook §14）');
  // ③ <1h/0 ⇒ 零 gate findings（fresh 基线=0 无冻结行）
  const fresh = evaluate(workerSample(workerPromText()), null, 1_000_000, {});
  assert.deepEqual(fresh.findings.filter((f) => f.check.includes('collab_ops_gate_frozen_age')), [], 'fresh 零 findings');
  // ④ 族缺席（OpsGate 维护面破——worker 未装配/未注册）⇒ P1 缺样本 unobservable（audit 族先例同判）
  const absentText = 'nodejs_eventloop_lag_seconds{role="worker"} 0.002\nprocess_tree_rss_bytes{role="worker"} 209715200\ncollab_append_audit_last_run_unix_seconds{role="worker"} 1000\n';
  const absent = evaluate(workerSample(absentText), null, 1_000_000, {});
  assert.ok(absent.findings.some((f) => f.level === 'P1' && /collab_ops_gate_frozen_age/.test(f.check) && /unobservable|缺席/.test(f.detail)),
    `族缺席 ⇒ P1 unobservable（实得 ${JSON.stringify(absent.findings)}）`);
});

test('C2-1：frozen_age P0（≥6h）→ exit 2+SMS 恰一条（[P0]collab_ops_gate_frozen_age——阈值触发→真实发送链路穿 runCheck；冻结处置序=runbook §14 归 C2-3）', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-c21-'));
  const sent = [];
  const smsSender = async (check, text) => { sent.push({ check, text }); };
  // run1 建基线（双端点健康——gate 族 fresh 0）
  const r1 = await runCheck({ now: 1_000_000, fetchImpl: makeFetch({ metricsText: promText(), workerMetricsText: workerPromText() }), stateDir, env: {}, smsSender });
  assert.equal(r1.exitCode, 1, '首跑 insuff（预期 P1）');
  // run2：worker 3002 frozen_age 0→7h（canary 冻结未 ack 6h+）⇒ P0 → SMS 恰一条
  const r2 = await runCheck({
    now: 1_000_000 + 300_000,
    fetchImpl: makeFetch({ metricsText: promText(), workerMetricsText: workerPromText({ 'collab_ops_gate_frozen_age{role="worker"}': 7 * 3600 }) }),
    stateDir, env: {}, smsSender,
  });
  assert.equal(r2.exitCode, 2, 'P0 ⇒ exit 2');
  const p0 = r2.findings.filter((f) => f.level === 'P0');
  assert.equal(p0.length, 1, `恰一个 P0（实得 ${JSON.stringify(p0)}）`);
  assert.match(p0[0].check, /collab_ops_gate_frozen_age/);
  assert.equal(sent.length, 1, 'SMS 恰一条');
  assert.match(sent[0].text, /collab_ops_gate_frozen_age/);
  fs.rmSync(stateDir, { recursive: true, force: true });
});


// ===== C2-2b（replay-canary 比对侧——红⑧ skip_lag 分层兜底组合判定+freeze 实弹+覆盖 SLO） =====

/** C2-2b canary 族跨 run 基线（api 侧 skip-lag 序列键〔THRESHOLDS 持续档通用循环〕+worker 3002
 *  freeze 键〔CANARY 段 w3002: 前缀〕——两段状态键同 run 建齐） */
const C22B_LAST = (over = {}) => ({
  ts: 0, overload_tripped: 0, not_serving_since: null, zero_conn_last: null,
  counters: {
    'collab_canary_poll_tick_total{result="skip-lag"}': 0,
    'w3002:collab_canary_freeze_total': 0,
    ...over,
  },
  rounds: {},
});

test('C2-2b 红⑧-组合档：当轮 skip-lag 增量 ∧ yjs_oldest_unflushed_age_seconds>30s ⇒ 即时 P0（不待持续档 3 轮窗）；单判据（skip-lag 无/未 flush≤30s）零命中', () => {
  // api sample 形态（evaluate 直构——workerSkipped 跳 3002 段：本档判据全在 api 3000 面）
  const apiSample = (metricsText, over = {}) => ({
    metricsOk: true, metrics: parsePromText(metricsText), readyOk: true, ready: { ready: true, workers: HEALTHY_WORKERS },
    workerSkipped: true, ...over,
  });
  const lagText = promText({ 'collab_canary_poll_tick_total{result="skip-lag"}': 2, yjs_oldest_unflushed_age_seconds: 45 });
  const g = evaluate(apiSample(lagText), C22B_LAST(), 1_000_000, {});
  assert.ok(g.findings.some((f) => f.level === 'P0' && f.check === 'canary-skip-lag+unflushed'),
    `组合档即时 P0（实得 ${JSON.stringify(g.findings)}）`);
  // 单判据负控①：skip-lag 增量而 unflushed=8s（正常链）⇒ 不发组合档（持续档 rounds 承接）
  const n1 = evaluate(apiSample(promText({ 'collab_canary_poll_tick_total{result="skip-lag"}': 2, yjs_oldest_unflushed_age_seconds: 8 })), C22B_LAST(), 1_000_000, {});
  assert.ok(!n1.findings.some((f) => f.check === 'canary-skip-lag+unflushed'), 'unflushed≤30s 不发组合档');
  // 单判据负控②：无 skip-lag 增量而 unflushed=45s ⇒ 不发组合档（T14 既有 P1@120s 条目独立承接）
  const n2 = evaluate(apiSample(promText({ yjs_oldest_unflushed_age_seconds: 45 })), C22B_LAST(), 1_000_000, {});
  assert.ok(!n2.findings.some((f) => f.check === 'canary-skip-lag+unflushed'), '无 skip-lag 不发组合档');
});

test('C2-2b 红⑧-持续档：skip-lag 连续 3 轮（spec §3 C2「skip_lag 连续 3→P0」——载体=counter+rounds 轮级承接）⇒ P0；中断清零重计', () => {
  const apiSample = (metricsText) => ({
    metricsOk: true, metrics: parsePromText(metricsText), readyOk: true, ready: { ready: true, workers: HEALTHY_WORKERS },
    workerSkipped: true,
  });
  const lag = (v) => promText({ 'collab_canary_poll_tick_total{result="skip-lag"}': v });
  const r1 = evaluate(apiSample(lag(1)), C22B_LAST(), 1_000_000, {});
  assert.ok(!r1.findings.some((f) => f.check === 'collab_canary_poll_tick_total' && !f.insufficient), '第 1 轮不即红');
  const r2 = evaluate(apiSample(lag(2)), r1.nextLast, 1_000_000 + 300_000, {});
  assert.ok(!r2.findings.some((f) => f.check === 'collab_canary_poll_tick_total' && !f.insufficient), '第 2 轮不即红');
  const r3 = evaluate(apiSample(lag(3)), r2.nextLast, 1_000_000 + 600_000, {});
  assert.ok(r3.findings.some((f) => f.level === 'P0' && f.check === 'collab_canary_poll_tick_total'),
    `连续第 3 轮 ⇒ P0（实得 ${JSON.stringify(r3.findings)}）`);
  // 中断清零：回落一轮再起不拼接旧窗
  const r4 = evaluate(apiSample(lag(3)), r3.nextLast, 1_000_000 + 900_000, {});
  assert.ok(!r4.findings.some((f) => f.check === 'collab_canary_poll_tick_total' && !f.insufficient), '零增量轮 rounds 清零');
  const r5 = evaluate(apiSample(lag(4)), r4.nextLast, 1_000_000 + 1_200_000, {});
  assert.ok(!r5.findings.some((f) => f.check === 'collab_canary_poll_tick_total' && !f.insufficient), '清零后重计（第 1 轮）');
});

test('C2-2b 红⑧-wal 高位档：wal_pending_bytes 持续 2 轮 ⇒ P1；单轮不即红（瞬态 PG 批延迟排除）', () => {
  const apiSample = (metricsText) => ({
    metricsOk: true, metrics: parsePromText(metricsText), readyOk: true, ready: { ready: true, workers: HEALTHY_WORKERS },
    workerSkipped: true,
  });
  const hi = promText({ wal_pending_bytes: 17 * 1024 * 1024 });
  const w1 = evaluate(apiSample(hi), C22B_LAST(), 1_000_000, {});
  assert.ok(!w1.findings.some((f) => f.check === 'wal_pending_bytes' && !f.insufficient), '首见不即红');
  const w2 = evaluate(apiSample(hi), w1.nextLast, 1_000_000 + 300_000, {});
  assert.ok(w2.findings.some((f) => f.level === 'P1' && f.check === 'wal_pending_bytes'), '持续第 2 轮 ⇒ P1');
});

test('C2-2b：freeze 实弹窗口增量 ⇒ P0（worker 3002）；last_check_age>24h ⇒ P1（覆盖 SLO 破）；canary 族缺席 ⇒ P1 unobservable（verify worker 未装配）', () => {
  // freeze 0→1 ⇒ P0
  const fz = evaluate(workerSample(workerPromText({ 'collab_canary_freeze_total{reason="semantic-mismatch",role="worker"}': 1 })), C22B_LAST(), 1_000_000, {});
  assert.ok(fz.findings.some((f) => f.level === 'P0' && f.check === 'collab_canary_freeze_total'),
    `freeze 实弹增量 ⇒ P0（实得 ${JSON.stringify(fz.findings)}）`);
  // last_check_age 90k s ⇒ P1
  const age = evaluate(workerSample(workerPromText({ 'collab_canary_last_check_age{role="worker"}': 90_000 })), C22B_LAST(), 1_000_000, {});
  assert.ok(age.findings.some((f) => f.level === 'P1' && f.check === 'collab_canary_last_check_age>24h'), '覆盖 SLO 破 ⇒ P1');
  // 族缺席 ⇒ unobservable P1
  const absentText = 'nodejs_eventloop_lag_seconds{role="worker"} 0.002\nprocess_tree_rss_bytes{role="worker"} 209715200\ncollab_append_audit_last_run_unix_seconds{role="worker"} 1000\ncollab_ops_gate_frozen_age{role="worker"} 0\n';
  const absent = evaluate(workerSample(absentText), null, 1_000_000, {});
  assert.ok(absent.findings.some((f) => f.level === 'P1' && /collab_canary_last_check_age/.test(f.check) && /unobservable|缺/.test(f.detail)),
    `canary 族缺席 ⇒ P1 unobservable（实得 ${JSON.stringify(absent.findings)}）`);
});

test('C2-2b 阈值表形状：skip_lag 持续档 rounds 单源 CANARY_CHECKS+freeze/last_check_age THRESHOLDS 声明面在位', () => {
  assert.equal(THRESHOLDS['collab_canary_poll_tick_total']?.level, 'P0');
  assert.equal(THRESHOLDS['collab_canary_poll_tick_total']?.kind, 'counter-delta');
  assert.equal(THRESHOLDS['collab_canary_poll_tick_total']?.rounds, CANARY_CHECKS.skipLagRounds, 'rounds 与 CANARY_CHECKS 单源');
  assert.deepEqual(THRESHOLDS['collab_canary_poll_tick_total']?.labels, CANARY_CHECKS.skipLagLabel);
  assert.equal(THRESHOLDS['wal_pending_bytes']?.level, 'P1');
  assert.equal(THRESHOLDS['collab_canary_last_check_age']?.value, CANARY_CHECKS.lastCheckP1Sec, 'last_check_age 阈值单源');
  assert.equal(THRESHOLDS['collab_canary_freeze_total']?.level, 'P0');
  assert.equal(CANARY_CHECKS.unflushedP0Seconds, 30);
  assert.equal(CANARY_CHECKS.unflushedGauge, 'yjs_oldest_unflushed_age_seconds');
});

// ===== Y6 T18 评审 I-1：GC 壳候选 worker 3002 面（单调计数=窗口增量，禁 gauge-max） =====

test('Y6 T18 I-1：worker 3002 GC 壳计数——首轮 insuff、增量>0 ⇒ P1、零增量不告、回落=重启重基线不误报', () => {
  const gcText = (v) => workerPromText({ 'collab_gc_shell_rebuild_candidate_total{role="worker"}': v });
  const BASE = C22B_LAST();
  // ① 首轮（无基线）⇒ insuff，不告 P1。同名指标由 api THRESHOLDS 段与 worker 3002 段各判一次
  //   （两进程两面：api 条目读 3000、本段读 3002）——首轮两条 insuff 均属预期。
  const r1 = evaluate(workerSample(gcText(3)), BASE, 1_000_000, {});
  const f1 = r1.findings.filter((f) => f.check === 'collab_gc_shell_rebuild_candidate_total');
  assert.ok(f1.length >= 1, `首轮至少一条 insuff（实得 ${JSON.stringify(f1)}）`);
  assert.ok(f1.every((f) => f.insufficient === true), '首轮全部 insuff（两样本差不可算），不判 P1');
  assert.ok(f1.some((f) => /worker 3002/.test(f.detail)), 'worker 面 insuff 在场（I-1 新段已接）');
  // ② 增量 +2 ⇒ P1（worker 面 detail 点名 3002）
  const r2 = evaluate(workerSample(gcText(5)), r1.nextLast, 1_000_000 + 300_000, {});
  const f2 = r2.findings.filter((f) => f.level === 'P1' && f.check === 'collab_gc_shell_rebuild_candidate_total' && !f.insufficient);
  assert.ok(f2.some((f) => /worker 3002/.test(f.detail)), `worker 增量 +2 ⇒ P1（实得 ${JSON.stringify(r2.findings)}）`);
  // ③ 零增量 ⇒ 不告
  const r3 = evaluate(workerSample(gcText(5)), r2.nextLast, 1_000_000 + 600_000, {});
  assert.ok(!r3.findings.some((f) => f.check === 'collab_gc_shell_rebuild_candidate_total' && !f.insufficient),
    '零增量不告（gauge-max 实现会因累计值 5>0 永久告）');
  // ④ worker 重启：累计回落 5→0 且下一轮 0→1 ⇒ 重基线后只把 +1 当增量（不把 5 当增量）
  const r4 = evaluate(workerSample(gcText(0)), r3.nextLast, 1_000_000 + 900_000, {});
  assert.ok(!r4.findings.some((f) => f.check === 'collab_gc_shell_rebuild_candidate_total' && !f.insufficient), '回落后重基线不误报');
  const r5 = evaluate(workerSample(gcText(1)), r4.nextLast, 1_000_000 + 1_200_000, {});
  assert.ok(r5.findings.some((f) => f.level === 'P1' && f.check === 'collab_gc_shell_rebuild_candidate_total'),
    '重启后首次真实增量 +1 ⇒ P1');
  // ⑤ 族缺席 ⇒ unobservable P1
  const absent = evaluate(workerSample('nodejs_eventloop_lag_seconds{role="worker"} 0.002\nprocess_tree_rss_bytes{role="worker"} 1000\n'), BASE, 1_000_000, {});
  assert.ok(absent.findings.some((f) => f.check === 'collab_gc_shell_rebuild_candidate_total' && /缺席/.test(f.detail)),
    '族缺席 ⇒ 缺样本（worker 未跑 compact 也要有 0 序列）');
});

// ===== Y7 运维批 Task 6：四条备份/归档 finding（pg-archiver-failed/stalled、backup-age/base-backup-age） =====

test('pg-archiver-failed：窗口增量 >0 记 P1；回落只重基线', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const base = (now, failedCount) => ({ now, stateDir, env: {}, smsSender: async () => {}, archiver: async () => ({ failedCount, lastArchivedAtMs: now - 60_000, archiveTimeoutS: 300, checkpointTimeoutS: 300 }), fetchImpl: makeFetch({ metricsText: promText() }) });
  await runCheck(base(1_000_000, 0));
  const r = await runCheck(base(1_300_000, 2));
  assert.ok(r.findings.some((f) => f.check === 'pg-archiver-failed' && f.level === 'P1' && !f.insufficient));
  const back = await runCheck(base(1_600_000, 1));
  assert.ok(!back.findings.some((f) => f.check === 'pg-archiver-failed'), '计数回落只重基线');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('pg-archiver-stalled：last_archived_time 为空记 insuff 不记告警；prev === undefined 才是首跑；prev 为 0 不是首跑；增量 0 且超阈值才 P1', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const mk = (now, failedCount, lastArchivedAtMs) => ({ now, stateDir, env: {}, smsSender: async () => {}, archiver: async () => ({ failedCount, lastArchivedAtMs, archiveTimeoutS: 300, checkpointTimeoutS: 300 }), fetchImpl: makeFetch({ metricsText: promText() }) });
  const first = await runCheck(mk(1_000_000, 0, 1_000_000 - 60_000));        // 首跑：prev 未定义（last_archived_time 有值）⇒ insuff
  assert.ok(first.findings.some((f) => f.check === 'pg-archiver-stalled' && f.insufficient), '首跑基线 insuff');
  const nullAgain = await runCheck(mk(1_300_000, 0, null));                    // 基线已在，但 last_archived_time 为空
  assert.ok(nullAgain.findings.some((f) => f.check === 'pg-archiver-stalled' && f.insufficient), '为空仍是 insuff');
  assert.ok(!nullAgain.findings.some((f) => f.check === 'pg-archiver-stalled' && !f.insufficient), '为空不记告警');
  const ok = await runCheck(mk(1_600_000, 0, 1_600_000 - 60_000));
  assert.ok(!ok.findings.some((f) => f.check === 'pg-archiver-stalled'));
  const stalled = await runCheck(mk(1_900_000, 0, 1_900_000 - 700_000));      // 700s > 2×300，failed_count 仍 0
  assert.ok(stalled.findings.some((f) => f.check === 'pg-archiver-stalled' && f.level === 'P1' && !f.insufficient));
  assert.ok(!stalled.findings.some((f) => f.check === 'pg-archiver-failed' && !f.insufficient), '基线 0 不是首跑——不得与失败增量同报');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('两项采集各自独立：归档采集抛错、备份 27h 过期 ⇒ observability 且 backup-age+base-backup-age 均在（备份采集真跑过）；备份采集抛错、归档健康 ⇒ 只有 observability，归档不告', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const now = 1_000_000;
  const base = { now, stateDir, env: {}, smsSender: async () => {}, fetchImpl: makeFetch({ metricsText: promText() }) };
  const a = await runCheck({ ...base,
    archiver: async () => { throw new Error('psql: command not found'); },
    backups: async () => ({ dailyMaxMtimeMs: now - 27 * 3_600_000, baseMaxMtimeMs: now - 27 * 3_600_000 }) });
  assert.ok(a.findings.some((f) => f.check === 'backup-observability-unavailable' && f.level === 'P1'));
  assert.ok(a.findings.some((f) => f.check === 'backup-age' && f.level === 'P1'), '归档抛错不阻止备份维度判定——27h 过期必须告 age');
  assert.ok(a.findings.some((f) => f.check === 'base-backup-age' && f.level === 'P1'), 'base 维度同样独立判定');
  assert.ok(!a.findings.some((f) => f.check === 'pg-archiver-failed' || f.check === 'pg-archiver-stalled'), '归档无数据不合成告警');
  const b = await runCheck({ ...base,
    backups: async () => { throw new Error('EACCES'); },
    archiver: async () => ({ failedCount: 0, lastArchivedAtMs: now - 60_000, archiveTimeoutS: 300, checkpointTimeoutS: 300 }) });
  assert.ok(b.findings.some((f) => f.check === 'backup-observability-unavailable'));
  assert.ok(!b.findings.some((f) => f.check.startsWith('pg-archiver') && !f.insufficient), '归档按自己的数据判定——健康即不告');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('backup-age/base-backup-age：超 26h 或无文件记 P1；未过期不告', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const mk = (now, dailyMaxMtimeMs, baseMaxMtimeMs) => ({ now, stateDir, env: {}, smsSender: async () => {}, backups: async () => ({ dailyMaxMtimeMs, baseMaxMtimeMs }), fetchImpl: makeFetch({ metricsText: promText() }) });
  await runCheck(mk(1_000_000, 1_000_000 - 3_600_000, 1_000_000 - 3_600_000));
  const old = await runCheck(mk(1_300_000, 1_000_000 - 27 * 3_600_000, 1_000_000 - 27 * 3_600_000));
  assert.ok(old.findings.some((f) => f.check === 'backup-age' && f.level === 'P1'));
  assert.ok(old.findings.some((f) => f.check === 'base-backup-age' && f.level === 'P1'));
  const none = await runCheck(mk(1_600_000, null, null));
  assert.ok(none.findings.some((f) => f.check === 'backup-age'));
  assert.ok(none.findings.some((f) => f.check === 'base-backup-age'));
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ===== Y7 Task 6 评审 fix round 1：判别力补强（三个变异各自可红） =====

test('pg-archiver-stalled 阈值=2×max(archive,checkpoint)：不对称注入 300/600 ⇒ 700s 不告、1300s 才告（钉死「2×max」与读注入值）', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  // 不对称值：2×max(300,600)=1200s。旧实现写死 300_000ms 或误取 min(600s) 都会被下面两条断言区分开。
  const mk = (now, lastArchivedAtMs) => ({ now, stateDir, env: {}, smsSender: async () => {}, archiver: async () => ({ failedCount: 0, lastArchivedAtMs, archiveTimeoutS: 300, checkpointTimeoutS: 600 }), fetchImpl: makeFetch({ metricsText: promText() }) });
  await runCheck(mk(1_000_000, 1_000_000 - 60_000));                       // 建基线（prev=0）
  const under = await runCheck(mk(1_300_000, 1_300_000 - 700_000));        // 700s < 1200s
  assert.ok(!under.findings.some((f) => f.check === 'pg-archiver-stalled' && !f.insufficient),
    '700s 未超 2×max(300,600)=1200s 不得告（写死 300_000ms 的实现会误告）');
  const over = await runCheck(mk(1_600_000, 1_600_000 - 1_300_000));       // 1300s > 1200s
  assert.ok(over.findings.some((f) => f.check === 'pg-archiver-stalled' && f.level === 'P1' && !f.insufficient),
    '1300s > 1200s 必须告（用 min 档 600s 的实现也会误告 700s 那条，本条同时钉死上限取 max）');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('backups 真实实现 readBackupMtimes：base-* 目录被识别（不按 isFile 过滤）、daily-*.dump 识别、.partial 等无关项排除', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-backup-dir-'));
  const old = new Date(2026, 0, 1, 0, 0, 0);
  const daily = path.join(dir, 'daily-2026-01-01.dump');
  const base = path.join(dir, 'base-2026-01-01');
  const partial = path.join(dir, '.base-2026-01-02.partial');
  fs.writeFileSync(daily, 'x');
  fs.mkdirSync(base);                       // base-* 是目录——isFile() 过滤会漏掉它
  fs.writeFileSync(partial, 'x');           // . 前缀 / 非 base- 前缀——不得识别为 base
  fs.utimesSync(daily, old, old); fs.utimesSync(base, old, old); fs.utimesSync(partial, new Date(), new Date());
  const r = readBackupMtimes(dir);
  assert.equal(r.dailyMaxMtimeMs, fs.statSync(daily).mtimeMs, 'daily-*.dump 命中');
  assert.equal(r.baseMaxMtimeMs, fs.statSync(base).mtimeMs,
    'base-* 目录被识别（旧实现若用 isFile 过滤此处置 null=红）');
  assert.notEqual(r.baseMaxMtimeMs, fs.statSync(partial).mtimeMs, '.base-*.partial 不得被当作 base 备份（前缀不匹配）');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('archiver 缺省 SQL 不做 COALESCE 空串强转（NULL 末列由 -tA 输出空字段，JS 侧折 null）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/check-collab-health.mjs'), 'utf8');
  assert.ok(!/COALESCE\s*\(\s*extract\(epoch from last_archived_time\)[\s\S]{0,80}?''\s*\)/i.test(src),
    "archiver SQL 不得把 NULL 时间戳 COALESCE 成 ''（unknown→numeric 计划期 invalid input syntax；生产 archive 恒 null ⇒ 归档两条 finding 永不产出）");
  assert.match(src, /extract\(epoch from last_archived_time\)\*1000 FROM pg_stat_archiver/,
    'SQL 须直接取 epoch ms（NULL 时 -tA 输出空字段——末列尾分隔符 split 仍得 4 段）');
});

// ===== admin-ops-console Task 6：巡检收件号改读 SystemSetting（psql helper/收件号四面/源码断言） =====

test('收件号四面：有号码/空/空白/查询失败（失败留一行固定日志，不带认证原文）', async () => {
  assert.equal(readAlertSmsToFromDb(() => '13800000000\n'), '13800000000');
  assert.equal(readAlertSmsToFromDb(() => '\n'), null);
  assert.equal(readAlertSmsToFromDb(() => '   \n'), null);
  // 查询失败：返回 null + console.error 一行固定文案；不拼接异常对象/message/stderr
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.map(String).join(' '));
  try {
    assert.equal(readAlertSmsToFromDb(() => { throw new Error('psql: password authentication failed'); }), null);
  } finally { console.error = orig; }
  assert.equal(logged.length, 1);
  assert.equal(logged[0], 'check-collab-health: sms recipient lookup failed');
  assert.ok(!logged.join('\n').includes('password'), '日志不得带认证原文');
  const req = () => ({ sms: { v20210111: { Client: class { SendSms = async () => ({ SendStatusSet: [{ Code: 'Ok' }] }); } } } });
  const env = { TENCENT_SMS_SECRET_ID: 'a', TENCENT_SMS_SECRET_KEY: 'b', TENCENT_SMS_SDK_APP_ID: 'c', TENCENT_SMS_SIGN_NAME: 'd' };
  assert.equal(makeSmsSender(env, req, null), null, 'alertTo 为空必须返回 null（不发短信）');
  assert.notEqual(makeSmsSender(env, req, '13800000000'), null);
  // 非 null 发送器实调一次：PhoneNumberSet 必须钉死为 [alertTo]（不是 env 里的任何值）
  const sentReqs = [];
  const reqRecording = () => ({ sms: { v20210111: { Client: class { SendSms = async (r) => { sentReqs.push(r); return { SendStatusSet: [{ Code: 'Ok' }] }; }; } } } });
  await makeSmsSender(env, reqRecording, '13800000000')('chk', 'txt');
  assert.equal(sentReqs.length, 1, 'SendSms 恰调用一次');
  assert.deepEqual(sentReqs[0].PhoneNumberSet, ['13800000000'], 'PhoneNumberSet=[alertTo]（收件号来自 SystemSetting 查询值）');
});

test('psql helper：argv 含 -X -tA -F |，环境继承 HOME，超时 10s', () => {
  const calls = [];
  const run = makePsqlRunner({ execFileFn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return 'x'; } });
  run('SELECT 1');
  assert.equal(calls[0].cmd, '/usr/bin/psql');
  assert.deepEqual(calls[0].args, ['-X', '-tA', '-F', '|', '-c', 'SELECT 1']);
  assert.equal(calls[0].opts.timeout, 10_000);
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe'], 'stdio 显式捕获 psql stderr（不转发——cron 2>&1 日志面不得带认证原文）');
  assert.equal(Object.hasOwn(calls[0].opts.env, 'HOME'), Object.hasOwn(process.env, 'HOME'), 'HOME 键继承性必须与父进程一致（.pgpass 由 libpq 读）');
  assert.equal(calls[0].opts.env.HOME, process.env.HOME, 'HOME 必须继承（.pgpass 由 libpq 读）');
  assert.equal(calls[0].opts.env.PGHOST, process.env.PGHOST?.trim() || '127.0.0.1');
  assert.equal(calls[0].opts.env.PGPORT, process.env.PGPORT?.trim() || '5432');
  assert.equal(calls[0].opts.env.PGDATABASE, process.env.PGDATABASE?.trim() || 'flowweb');
  assert.equal(calls[0].opts.env.PGUSER, process.env.PGUSER?.trim() || 'flowweb_backup');
});

test('源码断言：ENV_KEYS 数组体不含该键；禁两种 env 读法；SQL 键名保留', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/check-collab-health.mjs'), 'utf8');
  const body = src.match(/const ENV_KEYS = \[([\s\S]*?)\];/)?.[1] ?? '';
  assert.ok(!body.includes('ALERT_SMS_TO'), 'ENV_KEYS 数组体不得含 ALERT_SMS_TO');
  assert.ok(!/env\.ALERT_SMS_TO|process\.env\.ALERT_SMS_TO/.test(src), '禁止两种 env 读法（含注释）');
  assert.match(src, /SystemSetting 表无号码/, '头注口径');
  assert.match(src, /SELECT value FROM "SystemSetting" WHERE key = 'ALERT_SMS_TO'/, '收件号查询 SQL 原文（单条 autocommit SELECT——键名保留）');
});

test('runbook：号码在运维看板写入；.env 与 ALERT_SMS_TO 不得同行', () => {
  const rb = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  assert.match(rb, /SystemSetting|运维看板/, '新来源必须写进 runbook');
  for (const line of rb.split('\n')) {
    assert.ok(!(line.includes('.env') && line.includes('ALERT_SMS_TO')), `同行出现 .env 与 ALERT_SMS_TO：${line}`);
  }
  // 看板按整行全等比对 cron：runbook 的「复制即用」行必须与现网/Y7 §2.1 那一行逐字相同
  assert.ok(rb.includes('*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs >> .data/collab-health.log 2>&1'),
    'runbook 的 cron 复制行必须带 /usr/bin/node（与 CRON_HEALTH 全等）');
  assert.ok(!rb.includes('cd /home/ubuntu/flowweb && node scripts/check-collab-health.mjs'),
    '不得留裸 node 版本（按 runbook 重装后看板会一直显示不在）');
});

test('采集 catch 只留错误码：psql 认证失败原文（socket/角色名）与备份绝对路径都不进 opsError detail', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const now = 1_000_000;
  const base = { now, stateDir, env: {}, smsSender: async () => {}, fetchImpl: makeFetch({ metricsText: promText() }) };
  const detailOf = (r) => r.findings.find((f) => f.check === 'backup-observability-unavailable')?.detail ?? '';

  // ① 有 code：留码，不留原文（原文含 flowweb_backup 与 FATAL）
  const a = await runCheck({ ...base,
    archiver: async () => { throw Object.assign(new Error('psql: FATAL: role "flowweb_backup" does not exist'), { code: 'ECONNREFUSED' }); },
    backups: async () => ({ dailyMaxMtimeMs: now - 60_000, baseMaxMtimeMs: now - 60_000 }) });
  const da = detailOf(a);
  assert.ok(da.includes('ECONNREFUSED'), `detail 应含错误码：${da}`);
  assert.ok(!da.includes('flowweb_backup'), `detail 不得含角色名：${da}`);
  assert.ok(!da.includes('FATAL'), `detail 不得含认证原文：${da}`);

  // ② 备份采集：留 ENOENT，不留绝对路径
  const b = await runCheck({ ...base,
    archiver: async () => ({ failedCount: 0, lastArchivedAtMs: now - 60_000, archiveTimeoutS: 300, checkpointTimeoutS: 300 }),
    backups: async () => { throw Object.assign(new Error('ENOENT: no such file or directory, scandir /home/ubuntu/backups'), { code: 'ENOENT' }); } });
  const db = detailOf(b);
  assert.ok(db.includes('ENOENT'), `detail 应含错误码：${db}`);
  assert.ok(!db.includes('/home/ubuntu/backups'), `detail 不得含绝对路径：${db}`);

  // ③ 无 code（psql 认证失败的真实形态）：退成 unknown，原文不外泄
  const c = await runCheck({ ...base,
    archiver: async () => { throw new Error('Command failed: /usr/bin/psql\npsql: error: FATAL: role "ubuntu" does not exist'); },
    backups: async () => ({ dailyMaxMtimeMs: now - 60_000, baseMaxMtimeMs: now - 60_000 }) });
  const dc = detailOf(c);
  assert.ok(dc.includes('unknown'), `无 code 应退成 unknown：${dc}`);
  assert.ok(!dc.includes('ubuntu'), `detail 不得含角色名：${dc}`);
  assert.ok(!dc.includes('psql: error'), `detail 不得含 stderr 原文：${dc}`);

  fs.rmSync(stateDir, { recursive: true, force: true });
});
