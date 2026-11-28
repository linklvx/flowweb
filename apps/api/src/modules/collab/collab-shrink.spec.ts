// apps/api/src/modules/collab/collab-shrink.spec.ts
// Y0b-4 T8（Q-G）——REST shrink：影子预演（不达标不写活 doc）/TOCTOU 读+算+删同一同步段/
// 纯 recalibrate（空体同语义）/thaw 回灌（truth<0.6×MAX）/全局信号量并发 1+排队超时 503/
// gc pin（gc:false=删除不收壳=瘦身静默失效）/@Throttle 5/min 独立桶。
// 装置：gateway 直构（quota-truth.spec 先例）+真 Y.Doc 手动挂 documents（shutdown.spec
// seedPendingDoc 先例——connections/saveMutex/getConnections 库 Document 形状补齐）；
// withDoc mock 直透 fn(doc) 且守卫回调全同步（withDoc transact 语义——collab-document.service.ts:53）。
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BadRequestException, ForbiddenException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import * as Y from 'yjs';
import { register } from 'prom-client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CANVAS_DOC_SCHEMA_VERSION, QUOTA_DEFAULTS, toReadModel } from '@flowweb/shared';
import { exportTimelineView, stableStringify } from './collab-canary-semantic';   // Y4a T9：exportFreshRun timelines 逐字节断言消费单源
import { CollabGateway, TRUTH_COOLDOWN_MS, type QuotaConfig } from './collab.gateway';
import { CollabShrinkService, SHRINK_QUEUE_TIMEOUT_MS } from './collab-shrink.service';
import { CollabMaintenanceService } from './collab-maintenance.service';   // Y1c T27：vacuum 委托单换代入口
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabNotServingFilter } from './collab-not-serving.filter';
import { CollabSpoolService } from './collab-spool.service';
import { spoolForTest } from '../../test-utils/erasure-fixtures';
import { createMockRepo, type MockRepo } from '../../test-utils/mock-repo';
import { makeSpoolDir } from '../../test-utils/spool-dir';
import { createLeaseStub } from './test-utils/lease-stub';
import { gatewayFacade } from './test-utils/collab-gateway-test-facade';   // Y0c T39b 波 2：内部状态访问经 façade（check-collab-test-facade 门禁）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resetHeapPressure, stubHeapMeasure } from './heap-pressure';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

let spoolDir: string;
let spoolCleanup: () => Promise<void> = async () => {};
beforeEach(async () => {
  // Y4a T12 红门⑦测试隔离根修：heap-pressure 闸（DR loadDocument :488 !documents.has+双采样
  // tripped→拒新装载）读真实 process.memoryUsage().rss——本文件 struct 密度用例把 worker RSS 顶到
  // 850MB+（Windows 不退空闲页）误拦红门⑦两次 loadDocument。测量源钉在 server-profile F1 基线
  // 138.8MB 附近（heap 比例远离 0.8——两臂都安全；heap-pressure.spec.ts:24 先例同款注入）；生产闸
  // 本身正确（与 max_memory_restart 1G 一套算术），禁动 heap-pressure.ts 任何数值。
  resetHeapPressure();
  stubHeapMeasure({ heapUsed: 200 * MiB, heapLimit: 4 * GiB, rss: 139 * MiB });
  const d = await makeSpoolDir('y0b4-shrink-');
  spoolDir = d.dir;
  spoolCleanup = d.cleanup;
});
afterEach(async () => {
  await spoolCleanup();
  vi.restoreAllMocks();
  // 模块态不留给同文件后续用例：stubHeapMeasure(null)=测量抛错档（fail-open→tripped 恒 false，
  // 对 heap 闸功能等价于「永不 tripped」的安全基线——本 util 无真测量还原口，恢复语义按此落地）；
  // 再 resetHeapPressure() 清迟滞布尔（pendingTrip/trippedState）。
  stubHeapMeasure(null);
  resetHeapPressure();
});

/** 直构 gateway（quota-truth.spec 先例）：quota 注入受控 maxDocBytes */
function buildGateway(quota?: Partial<QuotaConfig>): CollabGateway {
  const repo = createMockRepo();
  const spool = spoolForTest(spoolDir);
  spool.setOwner('shrink-owner');
  const gateway = new CollabGateway(
    {} as any, new EventEmitter2() as any, repo as any, createLeaseStub() as any,
    { resolve: vi.fn() } as any,
    0,
    undefined, undefined, undefined, spool,
    quota,
  );
  gatewayFacade(gateway).forceCollabState('serving');
  return gateway;
}

/** 库 Document 形状补齐+挂载（shutdown.spec seedPendingDoc 先例）——thawQuota 经 documents.get 取 doc */
function attachDoc(gateway: CollabGateway, doc: Y.Doc, pid: string, conns: Array<Record<string, any>> = []): void {
  Object.assign(doc, {
    saveMutex: { runExclusive: <T,>(fn: () => Promise<T>) => fn() },
    connections: new Map(conns.map((c) => [c, null])),
    getConnections: () => conns.map((c) => ({ socketId: c.socketId })),
  });
  gateway.server.hocuspocus.documents.set(`project:${pid}`, doc as any);
}

function makeConn(): Record<string, any> {
  return {
    readOnly: false,
    socketId: 'sock-' + Math.random().toString(36).slice(2, 8),
    sendStateless: vi.fn(),
    send: vi.fn(),
    messageAddress: 'project:p1',
    webSocket: { close: vi.fn() },
    context: {},
  };
}

/** vacuum 族连接（writeFreeze 条目按 conn.document.name 取 pid——purge/abort 按键过滤依赖） */
function makeVacuumConn(pid: string): Record<string, any> {
  const c = makeConn();
  c.document = { name: `project:${pid}` };
  return c;
}

function seedDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.getMap('meta').set('schemaVersion', CANVAS_DOC_SCHEMA_VERSION);
  return doc;
}

function addNode(doc: Y.Doc, id: string, payloadBytes = 0): void {
  const m = new Y.Map();
  m.set('type', 'videoGen');
  const data = new Y.Map();
  if (payloadBytes > 0) data.set('blob', 'x'.repeat(payloadBytes));
  m.set('data', data);
  doc.getMap('nodes').set(id, m);
}

function addEdge(doc: Y.Doc, id: string, source: string, target: string): void {
  const m = new Y.Map();
  m.set('source', source);
  m.set('target', target);
  doc.getMap('edges').set(id, m);
}

/** service 直构：perm mock+docs stub（Y4a T5：shrink 活写改走 withSession read 档+显式
 *  assertWriteAdmitted——stub 透传 fn(doc) 且守卫回调全同步〔TOCTOU 契约〕）。
 *  T9：canvas/prisma 默认 mock（exportFresh 消费——源元数据 {name:'源画布',teamId:'t1',folderId:'f1'}
 *  /新 project 'p-new'）+docsByPid 可选多 doc 路由（源/新副本分档——缺省全透传 doc）。 */
function buildSvc(
  gateway: CollabGateway,
  doc: Y.Doc,
  opts?: { canvas?: any; prisma?: any; docsByPid?: Map<string, Y.Doc> },
) {
  const perm = { assertEditorWithTeam: vi.fn().mockResolvedValue({ role: 'PROJECT_EDITOR', teamId: 't1' }) };
  const docs = {
    // Y4a T5：shrink 活写走不包外层事务的会话（withSession read 档直执行 fn——无 SERVER_TRANSACT_ORIGIN
    // 外层包裹；写受理门=调用方显式调 assertWriteAdmitted——stub 透传恒过）
    assertWriteAdmitted: vi.fn(),
    withSession: vi.fn(async (_pid: string, fn: (d: Y.Doc) => unknown, _opts?: unknown) => {
      const r = fn(opts?.docsByPid?.get(_pid) ?? doc);
      if (r instanceof Promise) throw new Error('withSession 回调必须全同步（TOCTOU 契约——read 档直执行语义）');
      return r;
    }),
    withDoc: vi.fn(async (_pid: string, fn: (d: Y.Doc) => unknown) => {
      const r = fn(opts?.docsByPid?.get(_pid) ?? doc);
      if (r instanceof Promise) throw new Error('withDoc 回调必须全同步（TOCTOU 契约——transact 同步段语义）');
      return r;
    }),
  };
  const canvas = opts?.canvas ?? {
    create: vi.fn(async () => ({ projectId: 'p-new', name: '源画布(瘦身副本)', teamId: 't1' })),
  };
  const prisma = opts?.prisma ?? {
    canvasProject: { findUnique: vi.fn(async () => ({ id: 'p1', name: '源画布', teamId: 't1', templates: [{ folderId: 'f1' }] })) },
  };
  const svc = new CollabShrinkService(perm as any, docs as any, gateway, canvas, prisma, createMockRepo() as any);
  return { svc, perm, docs, canvas, prisma };
}

/** prom-client 计数增量断言（quota-truth.spec 同款） */
async function counterDelta(name: string, labels: Record<string, string>, fn: () => Promise<unknown> | unknown): Promise<number> {
  const metric: any = register.getSingleMetric(name);
  const countOf = async () =>
    (await metric.get()).values.find((s: any) => Object.entries(labels).every(([k, v]) => s.labels[k] === v))?.value ?? 0;
  const before = await countOf();
  await fn();
  return (await countOf()) - before;
}

/** histogram _count 观测增量（collab_doc_shrink_duration_seconds） */
async function histogramCountDelta(name: string, fn: () => Promise<unknown> | unknown): Promise<number> {
  const metric: any = register.getSingleMetric(name);
  const countOf = async () => (await metric.get()).values.find((v: any) => v.metricName === `${name}_count`)?.value ?? 0;
  const before = await countOf();
  await fn();
  return (await countOf()) - before;
}

/** histogram count/sum 双增量（Y0b-5 T10——yjs_doc_bytes 锚③断言用） */
async function histogramDelta(name: string, fn: () => Promise<unknown> | unknown): Promise<{ count: number; sum: number }> {
  const metric: any = register.getSingleMetric(name);
  const read = async () => {
    const vs = (await metric.get()).values;
    return {
      count: vs.find((v: any) => v.metricName === `${name}_count`)?.value ?? 0,
      sum: vs.find((v: any) => v.metricName === `${name}_sum`)?.value ?? 0,
    };
  };
  const before = await read();
  await fn();
  const after = await read();
  return { count: after.count - before.count, sum: after.sum - before.sum };
}

const nextTick = () => new Promise<void>((r) => setImmediate(() => r()));

describe('POST /api/collab/doc/:projectId/shrink（Q-G）', () => {
  it('EDITOR 403/未登录 401/预演超限→422 {bytes,limit} 活 doc 零变更（影子先算不达标不写——预演超限不写活 doc）', async () => {
    const gateway = buildGateway({ maxDocBytes: 2048 });
    const doc = seedDoc();
    addNode(doc, 'n1', 64);
    addNode(doc, 'n2', 4096);   // 保留侧大内容——删 n1 后编码仍 >2048
    addEdge(doc, 'e1', 'n1', 'n2');
    const { svc, perm, docs } = buildSvc(gateway, doc);

    // ① 权限拒绝（VIEWER/未登录同门——assertEditorWithTeam 恒先于 doc 访问）：403 且 withSession 零调用
    perm.assertEditorWithTeam.mockRejectedValueOnce(new ForbiddenException('无项目编辑权限'));
    await expect(svc.shrink('p1', 'u-viewer', { deleteNodeIds: ['n1'] })).rejects.toThrow(ForbiddenException);
    expect(docs.withSession).not.toHaveBeenCalled();
    // 未登录 401 由全局 AuthGuard 承载（/api/collab 不在 PUBLIC_PREFIXES——默认受保护，见 controller 源文本锚用例）

    // ② 预演超限：422 {code,bytes,limit}+活 doc 零变更（不删 n1/e1、不校准 truth、不 thaw）
    const thawSpy = vi.spyOn(gateway, 'thawQuota');
    const before = Y.encodeStateAsUpdate(doc);
    let err: any;
    const stillOver = await counterDelta('collab_doc_shrink_total', { result: 'still-over' }, async () => {
      err = await svc.shrink('p1', 'u1', { deleteNodeIds: ['n1'] }).catch((e) => e);
    });
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse()).toMatchObject({ code: 'SHRINK_STILL_OVER', limit: 2048 });
    expect(typeof err.getResponse().bytes).toBe('number');   // 预演编码值（影子 doc 实测）
    expect(stillOver).toBe(1);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);      // 活 doc 零变更（字节级）
    expect(gatewayFacade(gateway).docTruthHas('p1')).toBe(false); // 未校准（calibrateTruth 未被触达——docTruth 无键）
    expect(thawSpy).not.toHaveBeenCalled();
  });

  it('body 校验：deleteNodeIds 与 keepNodeIds 都传→400（二选一）', async () => {
    const gateway = buildGateway();
    const doc = seedDoc();
    const { svc } = buildSvc(gateway, doc);
    await expect(svc.shrink('p1', 'u1', { deleteNodeIds: ['n1'], keepNodeIds: ['n2'] })).rejects.toThrow(BadRequestException);
  });

  it('TOCTOU：读+算+删同一同步事务段（并发新增边/节点不留悬挂——事务外 victims 重算=红相；断言 withDoc 回调全同步）', async () => {
    const gateway = buildGateway();
    const doc = seedDoc();
    addNode(doc, 'n1', 32);
    addNode(doc, 'n2', 32);
    addEdge(doc, 'e1', 'n1', 'n2');
    const { svc, docs } = buildSvc(gateway, doc);

    // keepNodeIds 反推：victims=fn 内读到的全集−keep。withSession mock 在调 fn 前一刻塞并发新增（n3+悬挂边）
    // ——同步段内不可达的并发写以"fn 开始前最后落 doc"形态模拟；victims 若在事务外预解析（红相）
    // 则只含 n1，会漏 n3/悬挂边 e2 留在活 doc。
    const originalWithSession = docs.withSession.getMockImplementation()!;
    docs.withSession.mockImplementationOnce(async (_pid: string, fn: (d: Y.Doc) => unknown, _opts?: unknown) => {
      addNode(doc, 'n3', 32);            // 并发新增节点（keep 反推必须纳入——fn 内重算）
      addEdge(doc, 'e2', 'n1', 'n3');    // 并发新增边（引用 victim n1——悬挂边防护）
      addEdge(doc, 'e3', 'n3', 'n2');    // 并发新增边（n3 本身也是 victim——同删）
      return originalWithSession(_pid, fn, _opts);
    });

    const r = await svc.shrink('p1', 'u1', { keepNodeIds: ['n2'] });
    expect(r.result).toBe('ok');
    expect(new Set(r.deletedIds)).toEqual(new Set(['n1', 'n3']));   // victims=fn 内最新全集−keep
    const nodes = doc.getMap('nodes');
    const edges = doc.getMap('edges');
    expect(nodes.has('n1')).toBe(false);
    expect(nodes.has('n3')).toBe(false);
    expect(nodes.has('n2')).toBe(true);
    expect(edges.size).toBe(0);           // e1 不存在（装置未加）+e2/e3 全删——零悬挂边
    // withSession 回调全同步由 buildSvc 默认实现守卫（fn 返回 Promise 即 throw）——本用例走同守卫
    // 透传（originalWithSession），shrink 成功即证同步段契约成立。
  });

  it('Y0b-5 T10 锚③：shrink 活文档再编码 → yjs_doc_bytes observe truth 值（白名单点③同一编码——零新增）', async () => {
    const gateway = buildGateway({ maxDocBytes: 1 * MiB });
    const doc = seedDoc();
    addNode(doc, 'n1', 64);
    addNode(doc, 'n2', 128);
    const { svc } = buildSvc(gateway, doc);
    let watermark = 0;
    const d = await histogramDelta('yjs_doc_bytes', async () => {
      const r = await svc.shrink('p1', 'u1', { deleteNodeIds: ['n1'] });
      watermark = r.watermark!;
    });
    expect(d.count).toBe(1);
    expect(d.sum).toBe(watermark);   // observe 值=活文档再编码真值（与 calibrateTruth 同值同点）
  });

  it('纯 recalibrate：body {recalibrate:true} 或空体——不删内容也校准+滞回评估（假冻结出口：truth≥softExit 不 thaw）', async () => {
    // 档一：truth<softExit 且未冻结 → thawed=false（T8 外审 Concern ①：thaw 冻结前置——未冻结
    // doc 校准成功≠冻结出口，不得触发 thawQuota）；body {recalibrate:true}
    const gateway = buildGateway({ maxDocBytes: 1 * MiB });
    const doc = seedDoc();
    addNode(doc, 'n1', 4096);
    gatewayFacade(gateway).seedDocTruth('p1', 12345);   // 预置陈旧 truth——校准应覆写
    gatewayFacade(gateway).seedDocDelta('p1', 999);
    const { svc } = buildSvc(gateway, doc);
    const expectWatermark = Y.encodeStateAsUpdate(doc).byteLength;
    let r1: any;
    const recalibrated = await counterDelta('collab_doc_shrink_total', { result: 'recalibrated' }, async () => {
      r1 = await svc.shrink('p1', 'u1', { recalibrate: true });
    });
    expect(r1.result).toBe('recalibrated');
    expect(r1.watermark).toBe(expectWatermark);
    expect(r1.deletedIds).toEqual([]);
    expect(doc.getMap('nodes').has('n1')).toBe(true);                    // 不删内容
    expect(gatewayFacade(gateway).docTruthOf('p1')).toBe(expectWatermark);   // 校准=truth 覆写
    expect(gatewayFacade(gateway).docDeltaOf('p1')).toBe(0);                 // delta 归零
    expect(recalibrated).toBeGreaterThan(0);
    expect(r1.thawed).toBe(false);                                       // 未冻结 doc——thaw 冻结前置（Concern ①）后无出口

    // 档二：空体（三字段全无）=纯 recalibrate 同语义
    const r2 = await svc.shrink('p1', 'u1', {});
    expect(r2.result).toBe('recalibrated');

    // 档三：假冻结出口——truth≥softExit（大 doc 校准）thawed=false 且 thawQuota 零调用
    const gw2 = buildGateway({ maxDocBytes: 8 * 1024 });   // softExit=0.6×8KB=4915
    const big = seedDoc();
    addNode(big, 'big', 8192);
    gatewayFacade(gw2).seedDocTruth('p1', 1);   // 装载播种态（真实路径 withDoc 装载播种——校准覆写前提，T3"未装载不复活"守卫）
    const s2 = buildSvc(gw2, big);
    const thawSpy = vi.spyOn(gw2, 'thawQuota');
    const r3 = await s2.svc.shrink('p1', 'u1', {});
    expect(r3.result).toBe('recalibrated');
    expect(r3.watermark!).toBeGreaterThan(Math.floor(8 * 1024 * QUOTA_DEFAULTS.softExitRatio));
    expect(r3.thawed).toBe(false);          // 滞回带/以上——不 thaw（假冻结出口）
    expect(thawSpy).not.toHaveBeenCalled();

    // 档四：noop——显式空 delete 集（deleteNodeIds:[]）非 recalibrate：不校准直接返回
    const noop = await counterDelta('collab_doc_shrink_total', { result: 'noop' }, () =>
      s2.svc.shrink('p1', 'u1', { deleteNodeIds: [] }));
    const r4 = await s2.svc.shrink('p1', 'u1', { deleteNodeIds: [] });
    expect(r4.result).toBe('noop');
    expect(r4.thawed).toBe(false);
    expect(noop).toBeGreaterThan(0);
    expect(gatewayFacade(gw2).docTruthOf('p1')).toBe(r3.watermark);   // noop 不校准（truth 保持上次值）
  });

  it('成功：truth=活文档再编码（白名单点③）+thaw（truth<0.6×MAX 时 SyncStep1 回灌）+广播 rev++/ok/deletedIds', async () => {
    const gateway = buildGateway({ maxDocBytes: 1 * MiB });
    const doc = seedDoc();
    addNode(doc, 'n1', 500 * 1024);   // 大节点——删除后 truth 显著 <softExit
    addNode(doc, 'n2', 2048);
    addEdge(doc, 'e1', 'n1', 'n2');
    addEdge(doc, 'e2', 'n2', 'n1');
    const conn = makeConn();
    attachDoc(gateway, doc, 'p1', [conn]);
    const g = gatewayFacade(gateway);
    g.seedDocTruth('p1', 1);   // 装载播种态（真实路径 withDoc 装载播种——校准覆写前提，T3"未装载不复活"守卫）
    gateway.docRegistry.freezeQuota('p1');    // W3a：DR 公有化直调（cast 消失——偏离 64② 核销兑现）——预冻结：broadcast over+setImmediate 落地（quotaFrozenDocs+readOnly）
    await nextTick();
    expect(g.quotaFrozenHas('p1')).toBe(true);
    expect(conn.readOnly).toBe(true);
    const overRev = g.docStatusRevOf('p1')!;   // 非空断言=纯类型面（R3——any 时代宽松不红；运行时语义零变化）
    expect(overRev).toBe(2);   // 无装载播种（直构）——首翻 over：SEED(1)+1

    const { svc } = buildSvc(gateway, doc);
    let r: any;
    const okDelta = await counterDelta('collab_doc_shrink_total', { result: 'ok' }, async () => {
      r = await svc.shrink('p1', 'u1', { deleteNodeIds: ['n1'] });
    });
    expect(okDelta).toBe(1);

    // 删除语义：n1+两关联边删、n2 留、零悬挂
    expect(doc.getMap('nodes').has('n1')).toBe(false);
    expect(doc.getMap('nodes').has('n2')).toBe(true);
    expect(doc.getMap('edges').size).toBe(0);

    // truth=活文档再编码（白名单③——非预演值）+校准落地
    const liveBytes = Y.encodeStateAsUpdate(doc).byteLength;
    expect(r.watermark).toBe(liveBytes);
    expect(g.docTruthOf('p1')).toBe(liveBytes);
    expect(g.docDeltaOf('p1')).toBe(0);
    expect(liveBytes).toBeLessThan(Math.floor(1 * MiB * QUOTA_DEFAULTS.softExitRatio));   // 前置：出口阈值内

    // thaw：冻结解除+readOnly 复位+SyncStep1 回灌帧+广播 ok（rev++）
    expect(r.thawed).toBe(true);
    expect(g.quotaFrozenHas('p1')).toBe(false);
    expect(conn.readOnly).toBe(false);
    expect(conn.send).toHaveBeenCalledTimes(1);   // thaw 回灌一帧 SyncStep1（writeFirstSyncStepFor）
    const okBroadcasts = conn.sendStateless.mock.calls
      .map((c: any[]) => JSON.parse(c[0]))
      .filter((m: any) => m?.type === 'doc-status' && m?.quota?.state === 'ok');
    expect(okBroadcasts.length).toBeGreaterThanOrEqual(1);
    expect(okBroadcasts[0].rev).toBe(overRev + 1);   // 翻转自增
    expect(g.docStatusRevOf('p1')).toBe(overRev + 1);

    // deletedIds 响应携带（客户端 undoManager.clear 数据源——Q-G）
    expect(r.deletedIds).toEqual(['n1']);
  });

  it('thaw 冻结前置（Concern ①）：未冻结 doc shrink 成功 → thawQuota 零调用+exit 计数零增量+零 SyncStep1+冷却窗零污染；冻结 doc → 照常 thaw', async () => {
    // 臂一：未冻结 doc（truth<softExit 的成功删除）——原实现无条件 thawQuota=exit 虚高+全连接
    // 冗余 SyncStep1+thawCooldown 30s 污染（活 doc+真连接形态——thawQuota 的 !document 早退不救）
    const gateway = buildGateway({ maxDocBytes: 1 * MiB });
    const doc = seedDoc();
    addNode(doc, 'n1', 4096);
    const conn = makeConn();
    attachDoc(gateway, doc, 'p1', [conn]);
    gatewayFacade(gateway).seedDocTruth('p1', 12345);
    const { svc } = buildSvc(gateway, doc);
    const thawSpy = vi.spyOn(gateway, 'thawQuota');
    let r1: any;
    const exitDelta = await counterDelta('collab_quota_soft_threshold_total', { action: 'exit' }, async () => {
      r1 = await svc.shrink('p1', 'u1', { deleteNodeIds: ['n1'] });
    });
    expect(r1.result).toBe('ok');
    expect(r1.thawed).toBe(false);                                  // 未冻结——无 thaw 出口
    expect(thawSpy).not.toHaveBeenCalled();                         // thawQuota 零调用
    expect(exitDelta).toBe(0);                                      // soft_threshold{exit} 零增量
    expect(conn.send).not.toHaveBeenCalled();                       // 冗余 SyncStep1 零往返
    expect(gatewayFacade(gateway).thawCooldownHas('p1')).toBe(false);    // 30s 冷却窗零污染
    expect(gatewayFacade(gateway).quotaFrozenHas('p1')).toBe(false);

    // 臂二：冻结 doc → 照常 thaw（exit 计数配对+冷却窗播种——enter/exit 对账不虚高）
    gateway.docRegistry.freezeQuota('p1');   // W3a：DR 公有化直调（cast 消失）
    await nextTick();
    expect(gatewayFacade(gateway).quotaFrozenHas('p1')).toBe(true);
    let r2: any;
    const exitDelta2 = await counterDelta('collab_quota_soft_threshold_total', { action: 'exit' }, async () => {
      r2 = await svc.shrink('p1', 'u1', { recalibrate: true });
    });
    expect(r2.thawed).toBe(true);
    expect(thawSpy).toHaveBeenCalledWith('p1');
    expect(exitDelta2).toBe(1);                                     // 冻结出口——配对计数
    expect(gatewayFacade(gateway).thawCooldownHas('p1')).toBe(true);
    expect(gatewayFacade(gateway).quotaFrozenHas('p1')).toBe(false);
  });

  it('thaw 冻结前置收窄（T8 外审 Minor）：freezePending 确认窗内 shrink 达标 → thawQuota 零调用（真冻结 quotaFrozenDocs 才 thaw）+pending 定时器自收敛（到期实测<soft→calibrate+ok，不 freezeQuota）', async () => {
    vi.useFakeTimers();   // fake timers 下 buildGateway/attachDoc 先例=auth-defense.spec I-1/I-2
    try {
      const gateway = buildGateway({ maxDocBytes: 1 * MiB });
      const doc = seedDoc();
      addNode(doc, 'n1', 64);   // shrink 删 n1 后 truth 极小 <softExit——达标语境
      const conn = makeConn();
      attachDoc(gateway, doc, 'p1', [conn]);   // pending 定时器到期 documents.get 可达+连接可观测
      gatewayFacade(gateway).seedDocTruth('p1', 999_000);   // 陈旧大 truth（账面触阈语境）
      const { svc } = buildSvc(gateway, doc);
      const thawSpy = vi.spyOn(gateway, 'thawQuota');
      const g = gatewayFacade(gateway);
      gateway.docRegistry.scheduleFreezePending('p1');   // W3a：DR 公有化直调（cast 消失）——账面触阈：broadcast over+挂 2s 确认定时器（两态分离——未冻结）
      expect(g.freezePendingHas('p1')).toBe(true);
      expect(g.quotaFrozenHas('p1')).toBe(false);

      let r: any;
      const exitDelta = await counterDelta('collab_quota_soft_threshold_total', { action: 'exit' }, async () => {
        r = await svc.shrink('p1', 'u1', { deleteNodeIds: ['n1'] });
      });
      expect(r.result).toBe('ok');
      expect(r.thawed).toBe(false);                   // 红相：改前 isQuotaFrozen=quotaStateOf 含 freezePending → thawed=true
      expect(thawSpy).not.toHaveBeenCalled();         // thawQuota 零调用（真冻结才 thaw）
      expect(exitDelta).toBe(0);                      // 无 enter 不出 exit——计数配对干净
      expect(g.freezePendingHas('p1')).toBe(true);   // shrink 不碰 pending——定时器自收敛（下方推进验证）

      await vi.advanceTimersByTimeAsync(TRUTH_COOLDOWN_MS);   // pending 定时器自收敛
      expect(g.freezePendingHas('p1')).toBe(false);
      expect(g.quotaFrozenHas('p1')).toBe(false);        // 未 freezeQuota（实测<soft→calibrate+ok 分支）
      expect(conn.readOnly).toBe(false);                      // 全程未冻结——连接可写
    } finally {
      vi.useRealTimers();
    }
  });

  it('shrink 成功未 thaw force 广播 bytes（偏差③）：truth 实际变化 → 跳过 dedup rev++/bytes=watermark；truth 未变 → 不广播；滞回带冻结 doc → over 态 force 广播', async () => {
    // 臂一：未冻结 doc 删除成功（truth 变化）——上次广播同态（dedup 键 {state}:{frozen} 命中，
    // 非 force 会被吞——其他客户端 localDocBytes 拿不到新 truth 即红相）
    const gateway = buildGateway({ maxDocBytes: 1 * MiB });
    const doc = seedDoc();
    addNode(doc, 'n1', 64 * 1024);
    addNode(doc, 'n2', 2048);
    const conn = makeConn();
    attachDoc(gateway, doc, 'p1', [conn]);
    const g = gatewayFacade(gateway);
    g.seedDocTruth('p1', Y.encodeStateAsUpdate(doc).byteLength);   // prevTruth=删除前真值
    g.seedDocStatusRev('p1', 1);            // 装载播种形态
    g.seedDocStatusState('p1', 'ok:false'); // 上次广播同态（state/frozen 均未变——dedup 命中面）
    const rev0 = g.docStatusRevOf('p1');
    const { svc } = buildSvc(gateway, doc);
    const r = await svc.shrink('p1', 'u1', { deleteNodeIds: ['n1'] });
    expect(r.result).toBe('ok');
    expect(r.thawed).toBe(false);                                 // 未冻结（Concern ①）——走 force 广播支
    expect(g.docStatusRevOf('p1')).toBe(rev0! + 1);              // 跳过 dedup——rev++（无 force 时被吞=rev 不变）
    const statuses = conn.sendStateless.mock.calls
      .map((c: any[]) => JSON.parse(c[0]))
      .filter((m: any) => m?.type === 'doc-status');
    expect(statuses.length).toBe(1);
    expect(statuses[0].quota.state).toBe('ok');
    expect(statuses[0].quota.bytes).toBe(r.watermark);            // 新 truth（滞回带/未冻结客户端的校准源）

    // 臂二：truth 未变（recalibrate 校准同值）→ 不广播（bytes 无变化——dedup 语义反而正确）
    const rev1 = g.docStatusRevOf('p1');
    conn.sendStateless.mockClear();
    const r2 = await svc.shrink('p1', 'u1', { recalibrate: true });
    expect(r2.result).toBe('recalibrated');
    expect(r2.watermark).toBe(r.watermark);                       // truth 未变（同 doc 再编码同值）
    expect(g.docStatusRevOf('p1')).toBe(rev1);                  // 零 rev 变化
    expect(conn.sendStateless).not.toHaveBeenCalled();            // 零广播

    // 臂三：滞回带冻结 doc——shrink 成功落在 [softExit, softEnter) → 不 thaw+over 态 force 广播新 bytes
    const gw2 = buildGateway({ maxDocBytes: 8192 });   // softExit=4915/softEnter=6553
    const doc2 = seedDoc();
    addNode(doc2, 'big', 6400);
    addNode(doc2, 'keep', 5500);
    const conn2 = makeConn();
    attachDoc(gw2, doc2, 'p2', [conn2]);
    const g2 = gatewayFacade(gw2);
    g2.seedDocTruth('p2', Y.encodeStateAsUpdate(doc2).byteLength);
    gw2.docRegistry.freezeQuota('p2');   // W3a：DR 公有化直调（cast 消失——gw2 工厂变体逃逸面同批消灭）
    await nextTick();
    expect(g2.quotaFrozenHas('p2')).toBe(true);
    const overRev = g2.docStatusRevOf('p2');   // freeze 的 over 广播后（dedup 态=over:true）
    conn2.sendStateless.mockClear();
    const s2 = buildSvc(gw2, doc2);
    const r3 = await s2.svc.shrink('p2', 'u1', { deleteNodeIds: ['big'] });
    expect(r3.result).toBe('ok');
    expect(r3.watermark!).toBeGreaterThanOrEqual(Math.floor(8192 * QUOTA_DEFAULTS.softExitRatio));
    expect(r3.watermark!).toBeLessThan(Math.floor(8192 * QUOTA_DEFAULTS.softEnterRatio));   // 滞回带
    expect(r3.thawed).toBe(false);                    // 冻结但 truth≥softExit——不 thaw（假冻结出口保持）
    expect(g2.quotaFrozenHas('p2')).toBe(true);  // 冻结不解除
    expect(conn2.readOnly).toBe(true);
    expect(conn2.send).not.toHaveBeenCalled();        // 无 thaw——零 SyncStep1
    expect(g2.docStatusRevOf('p2')).toBe(overRev! + 1);   // over 态 force（dedup 键未变——非 force 被吞）
    const st3 = conn2.sendStateless.mock.calls
      .map((c: any[]) => JSON.parse(c[0]))
      .filter((m: any) => m?.type === 'doc-status');
    expect(st3.length).toBe(1);
    expect(st3[0].quota.state).toBe('over');
    expect(st3[0].quota.bytes).toBe(r3.watermark);    // 冻结期客户端也拿到新 truth
  });

  it('全局信号量并发 1：第二并发 shrink 请求等待（非 429——排队）+时长直方图可见', async () => {
    const gateway = buildGateway();
    const doc = seedDoc();
    addNode(doc, 'n1', 64);
    const { svc, docs } = buildSvc(gateway, doc);

    // withSession 注入 30ms 延迟：第一请求在 async 间隙（openDirectConnection 等价窗）时第二请求排队
    const order: string[] = [];
    docs.withSession.mockImplementation(async (_pid: string, fn: (d: Y.Doc) => unknown, _opts?: unknown) => {
      order.push('enter');
      await new Promise((r) => setTimeout(r, 30));
      const r = fn(doc);
      if (r instanceof Promise) throw new Error('fn must be sync');
      order.push('exit');
      return r;
    });
    const observed = await histogramCountDelta('collab_doc_shrink_duration_seconds', () =>
      Promise.all([svc.shrink('p1', 'u1', {}), svc.shrink('p1', 'u1', {})]));
    expect(order).toEqual(['enter', 'exit', 'enter', 'exit']);   // 串行——第二请求等待而非拒绝
    expect(observed).toBe(2);   // 时长直方图可见（两次同步段各 observe 一次——排队等待不计入）
  });

  it('排队 10s 超时→503 {code:SHRINK_BUSY}+Retry-After（超时请求不占队列执行位）', async () => {
    const gateway = buildGateway();
    const doc = seedDoc();
    const { svc, docs } = buildSvc(gateway, doc);
    expect(SHRINK_QUEUE_TIMEOUT_MS).toBe(10_000);

    vi.useFakeTimers();
    try {
      let releaseFirst!: (v: unknown) => void;
      docs.withSession.mockImplementationOnce(() => new Promise((r) => { releaseFirst = r; }));   // 第一请求占位挂起
      const p1 = svc.shrink('p1', 'u1', {});
      const p2 = svc.shrink('p1', 'u1', {});   // 排队
      const p2caught = p2.catch((x) => x);     // 立即挂 handler（reject 发生在下一断言前——防 unhandled rejection 窗）
      await vi.advanceTimersByTimeAsync(0);    // flush microtasks：p2 完成 perm await 后进入等待队列
      await vi.advanceTimersByTimeAsync(SHRINK_QUEUE_TIMEOUT_MS);
      const e = await p2caught;
      expect(e).toBeInstanceOf(ServiceUnavailableException);
      expect(e.getResponse()).toMatchObject({ code: 'SHRINK_BUSY' });
      // 超时请求不占执行位：释放第一请求后队列已空（p2 未执行 withSession——零第二进入）
      releaseFirst({ result: 'recalibrated', thawed: false });
      await expect(p1).resolves.toMatchObject({ result: 'recalibrated' });
      expect(docs.withSession).toHaveBeenCalledTimes(1);   // p2 从未进 withSession（不占执行位）
    } finally {
      vi.useRealTimers();
    }

    // Retry-After 头：CollabNotServingFilter 认 SHRINK_BUSY 码（COLLAB_NOT_SERVING 同族——503 语义化）
    const res = { status: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis(), json: vi.fn() };
    const host: any = { switchToHttp: () => ({ getResponse: () => res }) };
    const body = { code: 'SHRINK_BUSY', retryAfterSeconds: 10 };
    new CollabNotServingFilter().catch(Object.assign(new ServiceUnavailableException(body), { getResponse: () => body }) as any, host);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '10');
    expect(res.json).toHaveBeenCalledWith(body);
  });

  it('gc pin：本 spec 读回 yDocOptions:{gc:true}（gc:false=删除不收壳=瘦身静默失效）', () => {
    const gateway = buildGateway();
    const yDocOptions = (gateway.server.configuration as any).yDocOptions;
    expect(yDocOptions.gc).toBe(true);   // 库默认 true——显式 pin 防升级翻转（P24 文档锚先例）
    expect(yDocOptions.gcFilter).toBeInstanceOf(Function);
    expect(yDocOptions.gcFilter()).toBe(true);
  });

  it('@Throttle 5/min 独立桶+未登录面全局 AuthGuard 承载（源文本锚——video-work.controller.spec 先例）', () => {
    const src = readFileSync(resolve(__dirname, 'collab-doc.controller.ts'), 'utf8');
    expect(src).toContain('@Throttle({ default: { limit: 5, ttl: 60_000 } })');   // 独立桶覆盖全局 300/min
    expect(src).not.toContain('@SkipThrottle');                                    // 不豁免全局限流
    expect(src).toContain("@Controller('api/collab/doc')");                        // 路由前缀（PUBLIC_PREFIXES 外=默认受保护——401 由全局 AuthGuard 承载）
  });

  // ── Y4a T5（spec §0 条 4）：服务端逐块化——影子预演量整份文档字节（8MB 配额）保持；活写走
  //    不包外层事务的会话、由调用方逐块开事务；任一块过不了 validateFrameDeny 或 262144 活文档
  //    一笔都不写。writeBatch deleteNodes 遇非空片段时间轴拒 timeline-chunk-required（writer spec）。 ──
  it('Y4a T5 逐块化：无时间轴节点档=原语义不变（单事务删+影子预演整份字节口径保持）；帧 origin=SERVER_TRANSACT_ORIGIN 每块单独一层', async () => {
    const gateway = buildGateway({ maxDocBytes: 1 * MiB });
    const doc = seedDoc();
    addNode(doc, 'n1', 64);
    addNode(doc, 'n2', 32);
    addEdge(doc, 'e1', 'n1', 'n2');
    // 逐块事务观测：每块=最外层事务（无 withDoc 包裹的连续单事务——origin 逐块注入）
    const origins: unknown[] = [];
    doc.on('afterTransaction', (tr: Y.Transaction) => { if (tr.origin != null) origins.push(tr.origin); });
    const { svc } = buildSvc(gateway, doc);
    const r = await svc.shrink('p1', 'u1', { deleteNodeIds: ['n1'] });
    expect(r.result).toBe('ok');
    expect(r.deletedIds).toEqual(['n1']);
    expect(doc.getMap('nodes').has('n1')).toBe(false);
    expect(doc.getMap('edges').has('e1')).toBe(false);
    expect(r.watermark).toBe(Y.encodeStateAsUpdate(doc).byteLength);   // truth=活文档再编码（口径不变）
    // 活写逐块：无剪辑节点=最后一笔一笔（nodes+edges 同事务——单块）；非 SERVER_TRANSACT_ORIGIN 的
    // withDoc 外层事务包裹形态不再出现（origins 只含本调用产出的最外层 origin）
    expect(origins.length).toBe(1);
    expect(origins.every((o) => o === 'server')).toBe(true);   // 每块单独一层 SERVER_TRANSACT_ORIGIN（='server'）
  });

  it('Y4a T5 剪辑节点逐块：先按块预算删片段（每块单独一层）、壳节点+边+已变小 timelines 键进最后一笔；块帧全 ≤262144', async () => {
    const gateway = buildGateway({ maxDocBytes: 8 * MiB });
    const doc = seedDoc();
    // 剪辑节点+两片段（subtitle text 撑大——两片段合计超 262144、单片段各 ~150KB 两帧合法）
    doc.transact(() => {
      const n = new Y.Map();
      n.set('type', 'videoEdit');
      doc.getMap('nodes').set('vc', n);
      const tl = new Y.Map();
      tl.set('version', 1); tl.set('fps', 30);
      const track = new Y.Map();
      track.set('type', 'video'); track.set('name', '视频');
      track.set('muted', false); track.set('hidden', false); track.set('order', '5000');
      const tracks = new Y.Map();
      tracks.set('vc:video', track);
      tl.set('tracks', tracks);
      const clips = new Y.Map();
      for (let i = 0; i < 2; i++) {
        const clip = new Y.Map();
        clip.set('type', 'subtitle');
        clip.set('span', { trackId: 'vc:video', start: i, duration: 1 });
        clip.set('text', 'x'.repeat(150_000));
        clip.set('visible', true);
        clip.set('style', { fontSize: 16, letterSpacing: 0, color: '#fff' });
        clips.set(`c${i}`, clip);
      }
      tl.set('clips', clips);
      doc.getMap('timelines').set('vc', tl);
      addNode(doc, 'keep', 32);
    }, 'seed');
    // 每块两帧过 validateFrameDeny 且 ≤262144 断言（块观测——update 帧全收）
    const frames: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => frames.push(u));
    const { svc } = buildSvc(gateway, doc);
    const r = await svc.shrink('p1', 'u1', { deleteNodeIds: ['vc'] });
    expect(r.result).toBe('ok');
    expect(doc.getMap('nodes').has('vc')).toBe(false);
    expect(doc.getMap('timelines').has('vc')).toBe(false);   // 已变小的 timelines 键进最后一笔
    expect(doc.getMap('nodes').has('keep')).toBe(true);
    for (const f of frames) {
      expect(f.byteLength).toBeLessThanOrEqual(524_288);   // 每帧不过硬闸（262144 软闸按块预检——观测帧为合成后真帧）
    }
    // 至少 3 帧：两片段块（单笔全量超软闸→切块两笔）+最后一笔壳删除；块数≥片段块数+1
    expect(frames.length).toBeGreaterThanOrEqual(3);
  });

  it('Y4a T5 块闸 fail-closed：任一块过不了 262144（单片段逆操作超限）→活文档一笔都不写+删除中止', async () => {
    const gateway = buildGateway({ maxDocBytes: 8 * MiB });
    const doc = seedDoc();
    doc.transact(() => {
      const n = new Y.Map();
      n.set('type', 'videoEdit');
      doc.getMap('nodes').set('huge', n);
      const tl = new Y.Map();
      tl.set('version', 1); tl.set('fps', 30);
      const track = new Y.Map();
      track.set('type', 'video'); track.set('name', '视频');
      track.set('muted', false); track.set('hidden', false); track.set('order', '5000');
      const tracks = new Y.Map();
      tracks.set('huge:video', track);
      tl.set('tracks', tracks);
      const clips = new Y.Map();
      const clip = new Y.Map();
      clip.set('type', 'subtitle');
      clip.set('span', { trackId: 'huge:video', start: 0, duration: 1 });
      clip.set('text', 'x'.repeat(400_000));   // 单片段逆操作仍超 262144
      clip.set('visible', true);
      clip.set('style', { fontSize: 16, letterSpacing: 0, color: '#fff' });
      clips.set('c0', clip);
      tl.set('clips', clips);
      doc.getMap('timelines').set('huge', tl);
    }, 'seed');
    const before = Y.encodeStateAsUpdate(doc);
    const frames: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => frames.push(u));
    const { svc } = buildSvc(gateway, doc);
    const r = await svc.shrink('p1', 'u1', { deleteNodeIds: ['huge'] });
    expect(r.result).toBe('noop');   // 删除整批拒——活文档零写（noop 语义=未删未校准）
    expect(frames.length).toBe(0);   // 活文档一笔都不写
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);   // 字节级零变更
    expect(doc.getMap('nodes').has('huge')).toBe(true);
    expect(doc.getMap('timelines').has('huge')).toBe(true);
  });

  // T5 评审 I#1（spec §0 条 4「任一块过不了 validateFrameDeny 或 262144」——validateFrameDeny 闸补齐）：
  // 构造 struct 密度超限块（1000 片段×20 个微小键——整笔 undo 309227B>262144 走切块、贪心箱
  // ~821 片段 undo ~254K 字节过预算、undo 帧 structs ~17.2K>FRAME_MAX_STRUCTS(16000)）。
  // 修前红相：planner 只查 262144 字节、该箱字节合法照写活 doc（deny 拒失明）。
  it('Y4a T5 块闸 deny 档（评审 I#1）：struct 密度超限块（字节预算内、structs>16000）→活文档一笔不写+noop', async () => {
    const gateway = buildGateway({ maxDocBytes: 8 * MiB });
    const doc = seedDoc();
    doc.transact(() => {
      const n = new Y.Map();
      n.set('type', 'videoEdit');
      doc.getMap('nodes').set('dense', n);
      const tl = new Y.Map();
      tl.set('version', 1); tl.set('fps', 30);
      tl.set('tracks', new Y.Map());
      const clips = new Y.Map();
      for (let i = 0; i < 1000; i++) {
        const clip = new Y.Map();
        for (let k = 0; k < 20; k++) clip.set(String.fromCharCode(97 + (k % 26)), 1);   // 20 个微小键（1 字符键/整数值）——装回帧 struct 密度 0.0758/B
        clips.set(`c${i}`, clip);
      }
      tl.set('clips', clips);
      doc.getMap('timelines').set('dense', tl);
    }, 'seed');
    const before = Y.encodeStateAsUpdate(doc);
    const frames: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => frames.push(u));
    const { svc } = buildSvc(gateway, doc);
    const r = await svc.shrink('p1', 'u1', { deleteNodeIds: ['dense'] });
    expect(r.result).toBe('noop');   // deny 拒——活文档一笔不写（修前红：字节过闸照写=result 'ok'）
    expect(frames.length).toBe(0);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);   // 字节级零变更
    expect(doc.getMap('nodes').has('dense')).toBe(true);
    expect((doc.getMap('timelines').get('dense') as Y.Map<unknown>).get('clips')).toBeTruthy();   // 片段原样
  });
});

describe('POST /api/collab/doc/:projectId/export-fresh（Q-H——真实签名/团队归属/latch）', () => {
  it('真实签名 create(name, folderId, userId, teamId)：显式传源 teamId/folderId/派生名——不传 teamId=落默认团队（协作者失访=红相：断言 create 第四参===源项目 teamId）', async () => {
    const gateway = buildGateway();
    const doc = seedDoc();
    addNode(doc, 'n1', 64);
    const canvas = { create: vi.fn(async () => ({ projectId: 'p-new', name: '源画布(瘦身副本)', teamId: 't1' })) };
    const { svc, prisma } = buildSvc(gateway, doc, { canvas });
    const r = await svc.exportFresh('p1', 'u1');
    expect(prisma.canvasProject.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'p1' } }));
    expect(canvas.create).toHaveBeenCalledTimes(1);
    // 四参真实签名（canvas.service.ts:17）：派生名〈原名〉(瘦身副本)/源 folderId（template 行）/发起人/源项目 teamId
    expect(canvas.create).toHaveBeenCalledWith('源画布(瘦身副本)', 'f1', 'u1', 't1');
    expect(r.result).toBe('ok');
    expect(r.projectId).toBe('p-new');
  });

  it('fillDoc(doc, records, edges) 干净编码（墓碑场景：新 doc 编码显著小于源+records 等价——真实签名 fillDoc 三参数）+落地后编码校验（超限 warning 不阻断——响应带 warning 字段）', async () => {
    // 墓碑主导源：反复写删（gc:true 删除收壳但 delete set/GC 壳随事务线性累积 ~19.7B/事务——
    // v4 实测口径；探针校准：200 对+2×512B keep ⇒ src≈4.7KB / fillFresh≈1.2KB，余量 ~50%）
    const makeSrc = (): Y.Doc => {
      const src = seedDoc();
      for (let i = 0; i < 200; i++) {
        addNode(src, 'tmp' + i, 64);
        src.getMap('nodes').delete('tmp' + i);
      }
      addNode(src, 'keep1', 512);
      addNode(src, 'keep2', 512);
      return src;
    };
    const bytesOf = (d: Y.Doc) => Y.encodeStateAsUpdate(d).byteLength;

    // 档一：限内——干净编码（墓碑不随行）+records 等价（readRecordsFromMaps 单源互证）+零 warning
    const gw1 = buildGateway({ maxDocBytes: 1 * MiB });
    const src1 = makeSrc();
    const fresh1 = new Y.Doc();
    const s1 = buildSvc(gw1, src1, { docsByPid: new Map([['p1', src1], ['p-new', fresh1]]) });
    const r1 = await s1.svc.exportFresh('p1', 'u1');
    expect(r1.result).toBe('ok');
    expect(r1.bytes).toBe(bytesOf(fresh1));                      // 落地编码校验值=新 doc 真实编码
    expect(r1.bytes).toBeLessThan(bytesOf(src1) / 2);            // 新 doc 编码显著小于源
    expect(toReadModel(fresh1)).toEqual(toReadModel(src1));   // records 等价（Y1c T4 起读出口=doc-codec toReadModel）
    expect(r1.warning).toBeUndefined();                          // 限内无 warning

    // 档二：新副本编码仍超限（内容真大）——不阻断+响应带 warning 字段
    const gw2 = buildGateway({ maxDocBytes: 1024 });
    const src2 = makeSrc();
    const fresh2 = new Y.Doc();
    const s2 = buildSvc(gw2, src2, { docsByPid: new Map([['p1', src2], ['p-new', fresh2]]) });
    const r2 = await s2.svc.exportFresh('p1', 'u1');
    expect(r2.result).toBe('ok');                                // 超限不阻断
    expect(r2.bytes).toBeGreaterThan(1024);                      // 前置：确实超限
    expect(typeof r2.warning).toBe('string');                    // warning 字段（Q-H——超限告知不阻断）
    expect(r2.projectId).toBe('p-new');
  });

  // Y4a T9（spec §0 条 7 重建三路②档）：exportFreshRun 路径 → 瘦身副本含 timelines
  // （rebuildDocFaithful 单源链——gateway 转发 DR 唯一拷贝器；「toReadModel+fillDoc 直写」旧形态
  // 丢整棵时间轴=禁形，本档回归锁）。装置=buildSvc 真 gateway（DR 直构经 gateway 装配链）。
  it('Y4a T9 ②exportFreshRun：源 doc 带 timelines 工程 ⇒ 瘦身副本 timelines 逐字节随行（stableStringify 相等——重建单路不丢时间轴）', async () => {
    const gateway = buildGateway();
    const src = seedDoc();
    addNode(src, 'n1', 64);
    // timelines.n1 工程子树（clip c1 mediaId=m-ef-1——T2-B 同族形态）
    const entry = new Y.Map<unknown>();
    entry.set('version', 1);
    entry.set('fps', 30);
    const clips = new Y.Map<unknown>();
    clips.set('c1', new Y.Map<unknown>([['type', 'video'], ['mediaId', 'm-ef-1'], ['span', { trackId: 'n1:video', start: 0, duration: 5 }]]));
    entry.set('clips', clips);
    src.getMap('timelines').set('n1', entry);
    const fresh = new Y.Doc();
    const { svc } = buildSvc(gateway, src, { docsByPid: new Map([['p1', src], ['p-new', fresh]]) });
    const r = await svc.exportFresh('p1', 'u1');
    expect(r.result).toBe('ok');
    // 瘦身副本 timelines 逐字节断言（exportTimelineView 单源视图+stableStringify 序列化——Y.Map 实例不可 toEqual）
    const tlOut = fresh.getMap('timelines').get('n1');
    expect(tlOut).toBeInstanceOf(Y.Map);
    expect(stableStringify(exportTimelineView(fresh.getMap('timelines')))).toBe(stableStringify(exportTimelineView(src.getMap('timelines'))));
    const clipsOut = (tlOut as Y.Map<unknown>).get('clips') as Y.Map<unknown>;
    expect((clipsOut.get('c1') as Y.Map<unknown>).get('mediaId')).toBe('m-ef-1');
  });

  it('in-flight latch：并发两请求新 project 数=1（第二请求复用同 Promise——create 调用数=1 不变量；指标分列 ok/in-flight 各一）', async () => {
    const gateway = buildGateway();
    const doc = seedDoc();
    addNode(doc, 'n1', 64);
    let release!: () => void;
    const canvas = {
      create: vi.fn(() => new Promise<any>((r) => {
        release = () => r({ projectId: 'p-new', name: '源画布(瘦身副本)', teamId: 't1' });
      })),
    };
    const { svc } = buildSvc(gateway, doc, { canvas });
    const read = async (result: string) => {
      const m = register.getSingleMetric('collab_doc_export_fresh_total') as any;
      return (await m?.get())?.values.find((s: any) => s.labels.result === result)?.value ?? 0;   // ?. 容错=红阶段指标未注册时红在 exportFresh 缺失本身
    };
    const [ok0, if0] = [await read('ok'), await read('in-flight')];

    const p1 = svc.exportFresh('p1', 'u1');
    const p2 = svc.exportFresh('p1', 'u1');   // 同 user:pid——在飞窗内（p1 挂在 canvas.create）
    await nextTick();                          // p1 过 perm/withDoc/prisma 挂上 create；p2 命中 latch
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(canvas.create).toHaveBeenCalledTimes(1);   // 新 project 数=1（不变量——用户最焦虑时刻不制造垃圾数据）
    expect(r2).toBe(r1);                              // 复用同结果对象（同 Promise）
    expect(await read('ok')).toBe(ok0 + 1);           // 主请求 ok
    expect(await read('in-flight')).toBe(if0 + 1);    // 并发去重命中 in-flight
  });

  // T9 质量审查遗留①：latch 失败契约——失败终态必须完全清账（两并发者同错误+键已清+重试可达）
  it('latch 失败契约：create reject → 两并发者同错误 → exportInFlight 键已清 → 重试可达（create 第二次调用成功）', async () => {
    const gateway = buildGateway();
    const doc = seedDoc();
    addNode(doc, 'n1', 64);
    let calls = 0;
    let release!: () => void;
    const canvas = {
      create: vi.fn(() => {
        calls += 1;
        return new Promise<any>((res, rej) => {
          if (calls === 1) { setTimeout(() => rej(new Error('boom')), 10); }   // 首次延迟失败——p2 可命中 latch
          else release = () => res({ projectId: 'p-new', name: '源画布(瘦身副本)', teamId: 't1' });
        });
      }),
    };
    const { svc } = buildSvc(gateway, doc, { canvas });
    const p1 = svc.exportFresh('p1', 'u1');
    await nextTick();                          // p1 挂上 latch（perm await 后 set）
    const p2 = svc.exportFresh('p1', 'u1');   // 在飞窗内——复用同 Promise
    const [e1, e2] = await Promise.allSettled([p1, p2]);
    expect(e1.status).toBe('rejected');
    expect(e2.status).toBe('rejected');                       // 两并发者同错误（复用同 Promise）
    expect((e1 as PromiseRejectedResult).reason.message).toBe('boom');
    expect((svc as any).exportInFlight.size).toBe(0);         // finally 清键——失败终态完全清账
    const retry = svc.exportFresh('p1', 'u1');
    await nextTick();
    release();
    const r = await retry;
    expect(r.result).toBe('ok');                              // 重试可达
    expect(canvas.create).toHaveBeenCalledTimes(2);           // create 第二次调用
  });
});

// ===== Y0b-4 T9a（Q-U v6）：vacuum 文档代际替换 =====
// 装置：gateway 直构（buildGateway 复用）+prisma mock（canvasDoc/canvasDocUpdate/$transaction
// 直透回调——canvas-doc-update.repository.spec 先例）+真 Y.Doc 手动挂 documents（attachDoc 复用）。
// 真连形态（SV 代际门三向/terminal close/WS serving 门）在 collab-quota-gate.spec。

/** vacuum 专用 repo mock：④ 装载读（loadForHydration——契约 1 唯一入口）+⑥ 代际替换事务桩 */
function buildVacuumRepo(state: Buffer | null, updates: Buffer[] = [], maintenanceTx?: unknown) {
  // Y1c T27：vacuumReplace 五参形态——inTx 钩（SWITCHING stage 写与换代 DB 族同事务；mock 转发到
  // maintenance harness prisma 的 maintenanceOperation.updateMany——事务回滚模拟=不调 inTx）
  const vacuumReplace = vi.fn(async (_pid: string, _state: Buffer, _n: number, _g: number, inTx?: (tx: unknown) => Promise<void>) => {
    if (inTx && maintenanceTx != null) await inTx(maintenanceTx);
    return { generation: 1 };
  });
  const repo = {
    loadForHydration: vi.fn(async () => ({ state, updates, stateSeq: 0n })),
    // Y6 T17：漂移口径=全项目行数（shrink buildRebuildPayload 消费 `docRepo.count(pid)`）——本 mock
    // 无真库行，口径等价面=装载尾长度（用例逐档覆写即改口径）
    count: vi.fn(async () => updates.length),
    vacuumReplace,
    // Y6 T15：postSwitchActions 换代后 prune 收敛面（mock 随生产面：repo 增消费点——缺省 no-op）
    pruneSnapshots: vi.fn(async () => undefined),
  };
  return { repo, vacuumReplace };
}

/** Y1c T27：maintenance harness prisma mock（真 CollabMaintenanceService over mock——vacuum 委托
 *  协议驱动面：maintenanceOperation 行存储〔updateMany 语义含 attempt increment/drainedAt〕+
 *  $queryRaw 双面〔REQUESTED 行级关闸 UPDATE...RETURNING/countInFlight〕+审计行存储〔VERIFYING 基准〕）。 */
function buildMaintenancePrisma(opts: { inFlight?: () => number } = {}) {
  const ops: Array<Record<string, any>> = [];
  const audits: Array<Record<string, any>> = [];
  const h = { requested: false };   // REQUESTED 提交后 true（inFlight 注入面消费——request 检查先于 create）
  const applyData = (row: Record<string, any>, data: Record<string, any>) => {
    for (const [k, v] of Object.entries(data)) {
      if (v != null && typeof v === 'object' && 'increment' in (v as Record<string, unknown>)) row[k] = (row[k] ?? 0) + (v as { increment: number }).increment;
      else if (k === 'drainedAt') row[k] = new Date();
      else row[k] = v;
    }
  };
  const prisma: any = {
    maintenanceOperation: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.idempotencyKey != null) return ops.find((o) => o.idempotencyKey === where.idempotencyKey) ?? null;
        return ops.find((o) => o.maintenanceId === where.maintenanceId) ?? null;
      }),
      findFirst: vi.fn(async ({ where }: any) => ops.find((o) => o.projectId === where.projectId) ?? null),
      findMany: vi.fn(async () => ops.filter((o) => !['COMPLETED', 'FAILED', 'ABORTED'].includes(o.stage))),
      create: vi.fn(async ({ data }: any) => { ops.push({ ...data }); h.requested = true; return data; }),   // REQUESTED 提交标志（request 前置检查 vs drain 轮询时序分离面）
      update: vi.fn(async ({ where, data }: any) => { const r = ops.find((o) => o.maintenanceId === where.maintenanceId); if (r) applyData(r, data); return r; }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const o of ops) {
          if (o.maintenanceId !== where.maintenanceId) continue;
          if (where.stage != null) {
            const w = where.stage as { in?: string[] } | string;
            if (typeof w === 'string' ? o.stage !== w : !(w.in ?? []).includes(o.stage)) continue;
          }
          applyData(o, data); count += 1;
        }
        return { count };
      }),
    },
    canvasDoc: {
      findUnique: vi.fn(async () => ({ generation: 0 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    docAuditEvent: {
      create: vi.fn(async ({ data }: any) => { audits.push({ ...data }); return data; }),
      findFirst: vi.fn(async ({ where }: any) => [...audits].reverse().find((a) => a.requestId === where.requestId) ?? null),
    },
    $transaction: null as unknown,
    $queryRaw: vi.fn(async (...args: unknown[]) => {
      const sql = String(args[0]);
      if (sql.includes('UPDATE "CanvasDoc"')) return [{ generation: 0, pgSeq: 0n, schemaVersion: CANVAS_DOC_SCHEMA_VERSION }];
      if (sql.includes('COUNT(*)')) return [{ n: opts.inFlight?.() ?? 0 }];
      return [];
    }),
  };
  prisma.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));   // 直透（repository.spec:37 先例）
  // C4-b（R15 fence 接线）：maintenance.request 首句 lockProject——advisory $executeRaw 直通
  // （fenceProject lifecycleState 读走上方 $queryRaw 缺省档 [] → 折 ACTIVE 放行）
  (prisma as any).$executeRaw = vi.fn(async () => 0);
  return { prisma, ops, audits, h };
}

/** vacuum ⑥ 事务 prisma mock（tx 直透——canvas-doc-update.repository.spec:37 先例；事务纪律
 *  测试以真 CanvasDocUpdateRepository 包裹消费） */
function buildVacuumPrismaTx(rows: Array<{ id: string; seq: bigint }>) {
  const upsert = vi.fn(async (_args: unknown) => ({}));
  const updateDeleteMany = vi.fn(async (_where: unknown) => ({ count: rows.length }));
  const txExecRaw = vi.fn(async (..._q: unknown[]) => 1);
  const snapUpsert = vi.fn(async (_args: unknown) => ({}));
  const tx = {
    $executeRaw: txExecRaw,
    // C2-1：vacuumReplace 前置 OpsGate 两行 FOR SHARE 校验（lockProject 后首读——repo 生产面
    // 增查随线：C3-0 评审「mock 随生产面」惯例）：两行 OPEN pass-through。
    // C2-2a：canary pin 存活谓词读（gate 后首读）；C2-2b（P1 骑手）：gate 与 pin 探测之间
    // CanvasDoc FOR UPDATE 行锁读——按 SQL 形状分派；未知形状 throw（Minor#6 fail-loud 同款）。
    $queryRaw: vi.fn(async (strings: unknown) => {
      const sql = Array.isArray(strings) ? (strings as string[]).join('?') : String(strings);
      if (sql.includes('"CollabOpsGate"')) {
        return [
          { projectId: '', state: 'OPEN' },
          { projectId: 'p1', state: 'OPEN' },
        ];
      }
      if (sql.includes('FROM "CanvasDoc"') && sql.includes('FOR UPDATE')) {
        return [{ generation: 0 }];
      }
      if (sql.includes('"CanaryPin"')) {
        return [];   // 零 pin 放行（红⑤-b defer 档归 int 真 PG 面）
      }
      if (sql.includes('FROM "CanvasProject"')) {
        return [{ lifecycleState: 'ACTIVE' }];   // C4-b fenceProject FOR SHARE 读（ACTIVE 放行）
      }
      throw new Error(`buildVacuumPrismaTx 未知 SQL 形状（mock 随生产面——新增查询须补分派）: ${sql}`);
    }),
    canvasDocUpdate: { findMany: vi.fn(async () => rows), deleteMany: updateDeleteMany },
    // Y1c T11 快照权威：canvasDoc.findUnique=generation/schemaVersion/vacuumEpoch/currentSnapshotRev
    // （doc 态列已退役）；指针快照 stateSeq 经 canvasDocSnapshot.findUnique 读（零行基准）
    canvasDoc: { findUnique: vi.fn(async () => ({ generation: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION, vacuumEpoch: 0, currentSnapshotRev: 0n })), upsert },
    canvasDocSnapshot: {
      findUnique: vi.fn(async () => ({ stateSeq: 0n })),
      upsert: snapUpsert,
    },
    // C3-0 评审 I-1：vacuumReplace 换代侧表同域随删（tx.canvasDocCoalesced.deleteMany——repo.spec 同款
    // mock 随生产面；本 mock 漏面为 C3-0 批遗留红，此处补齐委托面）
    canvasDocCoalesced: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    // Y1c T27：SWITCHING inTx 钩消费面（stage 写与换代 DB 族同事务——真空 tx mock 增面）
    maintenanceOperation: { updateMany: vi.fn(async () => ({ count: 1 })) },
    docAuditEvent: { create: vi.fn(async () => ({})) },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(tx)),
  };
  return { prisma, upsert, updateDeleteMany, txExecRaw, snapUpsert };
}

/** vacuum 专用 service 直构（buildSvc 的 docs mock 缺 invalidateSnapshotCache——本族需要；
 *  repo=④/⑥ 消费面〔契约 1/10：repository 单源〕） */
function buildVacuumSvc(gateway: CollabGateway, repo: any, harnessOpts: { inFlight?: () => number } = {}) {
  const perm = { assertEditorWithTeam: vi.fn().mockResolvedValue({ role: 'PROJECT_EDITOR', teamId: 't1' }) };
  const docs = {
    withDoc: vi.fn(async (_pid: string, fn: (d: Y.Doc) => unknown) => fn(new Y.Doc())),
    invalidateSnapshotCache: vi.fn(),
  };
  // Y1c T27：真 CollabMaintenanceService over mock prisma（vacuum 委托协议面）+gateway 生产接线形态
  // adapter（docConnections/hardClose/thaw/release/switchWal——gateway bindHost 同源 1 行转发族）
  const m = buildMaintenancePrisma(harnessOpts);
  void m;
  // buildVacuumRepo mock 的 inTx 转发（SWITCHING stage 写同事务模拟——真 repo 透传面由其自身
  // passthrough 携带 inTx 到真 $transaction，本 patch 只覆盖 mock 形态）
  if ((repo.vacuumReplace as unknown as { getMockImplementation?: unknown })?.getMockImplementation != null) {
    const impl = (repo.vacuumReplace as ReturnType<typeof vi.fn>).getMockImplementation()!;
    (repo.vacuumReplace as ReturnType<typeof vi.fn>).mockImplementation(async (pid: string, st: Buffer, n: number, g: number, inTx?: (tx: unknown) => Promise<void>) => {
      if (inTx) await inTx(m.prisma);
      return impl(pid, st, n, g) as Promise<{ generation: number }>;
    });
  }
  const maintenance = new CollabMaintenanceService(m.prisma as any, repo as any, null, null, null);
  maintenance.bindHost({
    logger: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as never,
    docConnections: (pid: string) => [...(gateway.server.hocuspocus.documents.get(gateway.docRegistry.liveDocName(pid))?.connections.keys() ?? [])],
    hardClose: (conn, code, reason) => gateway.sessionGuard.hardClose(conn as never, code, reason),
    thawQuotaAndWait: async (pid: string) => { if (gateway.docRegistry.isQuotaFrozen(pid)) gateway.docRegistry.thawQuota(pid); },
    isQuotaFrozen: (pid: string) => gateway.docRegistry.isQuotaFrozen(pid),
    releaseResidentDoc: async (pid: string) => {
      await gateway.docRegistry.tryReleaseResidentSession(pid, 'maintenance').catch(() => {});
      gateway.docRegistry.purgeDocState(pid);
    },
    switchWalGeneration: (pid: string, generation: number) => gateway.switchWalGeneration(pid, generation),
    // Y4a T2：rebuildDocFaithful 单源缝（canonical 重建委托 DR 唯一拷贝器——gateway 转发同源）
    rebuildDocFaithful: (source) => gateway.rebuildDocFaithful(source),
    // Y6 T9：恢复档等价断言缝（同一 DR 单源）
    vacuumEquivalent: (oldDoc, newDoc) => gateway.vacuumEquivalent(oldDoc, newDoc),
  });
  const svc = new CollabShrinkService(perm as any, docs as any, gateway, {} as any, {} as any, repo, maintenance);
  return { svc, perm, docs, maintenance, m };
}

/** exec 根条目写入（writeExecStatus 形态——nodeId→Y.Map 逐键） */
function addExecEntry(doc: Y.Doc, nodeId: string, patch: Record<string, unknown>): void {
  const m = new Y.Map();
  for (const [k, v] of Object.entries(patch)) m.set(k, v);
  doc.getMap('exec').set(nodeId, m);
}

describe('POST /api/collab/doc/:projectId/vacuum（Q-U v6——七步协议 try/finally+SV 代际门）', () => {
  it('红门⑦ 代际一致性：vacuum 完成→重连写入新编辑→再重载⇒全部 keys 完整+pendingStructs/pendingDs==null+meta 零键（T18——版本=PG 列）+exec 死根不搬运（Y1c T32——doc.exec 读写链退役，旧档残留随真空消亡）', async () => {
    const gateway = buildGateway();
    const src = seedDoc();
    addNode(src, 'n1', 64);
    addNode(src, 'n2', 128);
    addEdge(src, 'e1', 'n1', 'n2');
    addExecEntry(src, 'node-a', { status: 'done', attempts: 1, result: 'ok-text' });
    const state = Buffer.from(Y.encodeStateAsUpdate(src));
    const { repo, vacuumReplace } = buildVacuumRepo(state);
    const { svc } = buildVacuumSvc(gateway, repo);

    const r = await svc.vacuum('p1', 'u1');
    expect(r.result).toBe('ok');
    expect(r.generation).toBe(1);                       // ⑥ generation n+1（n=0）
    expect(vacuumReplace).toHaveBeenCalledTimes(1);
    const vacuumed: Buffer = vacuumReplace.mock.calls[0]![1];   // 真空编码落库（⑥ 第二参）
    expect(vacuumed.length).toBeGreaterThan(0);

    // 模拟新代装载（旧代已卸载——直构无库：直接清 documents 后经 loadDocument 装载）
    gateway.server.hocuspocus.documents.delete('project:p1');
    (gatewayFacade(gateway).repoRef() as unknown as MockRepo).hydrateWithRecovery.mockResolvedValueOnce({ state: vacuumed, updates: [] as Buffer[], stateSeq: 5n });   // mock 链 cast=合法面（repoRef 身份引用——同一 mock 对象）
    const reloaded = new Y.Doc();
    await gateway.docRegistry.loadDocument({ document: reloaded, documentName: 'project:p1' } as any);   // W3a：DR 公有化直调（cast 消失）
    expect(reloaded.store.pendingStructs).toBe(null);      // 因果链干净（真空重建——红门⑦ 核心）
    expect(reloaded.store.pendingDs).toBe(null);
    expect([...reloaded.getMap('meta').keys()].sort()).toEqual([...src.getMap('meta').keys()].sort());   // T18：meta 深拷贝透明搬运（键集与源逐位相等——零写零删；版本=PG 列与 doc 内容正交）
    expect([...reloaded.getMap('nodes').keys()].sort()).toEqual(['n1', 'n2']);
    expect([...reloaded.getMap('edges').keys()]).toEqual(['e1']);
    expect(reloaded.getMap('exec').size).toBe(0);   // Y1c T32：exec 死根不搬运（重建 skip——执行状态权威=RuntimeEvent feed）

    // 重连写入新编辑（新 clientID）→再重载⇒新旧 keys 全在（模拟 store 落 PG 后的装载重放）
    reloaded.getMap('nodes').set('post-vac', new Y.Map([['type', 'videoGen']]));
    const q = gatewayFacade(gateway).pendingQueueRef('p1')!;
    expect(q.length).toBe(1);                             // update 监听收帧（装载后监听已挂）
    const editFrame = q[0];
    gateway.server.hocuspocus.documents.delete('project:p1');
    reloaded.destroy();
    (gatewayFacade(gateway).repoRef() as unknown as MockRepo).hydrateWithRecovery.mockResolvedValueOnce({ state: vacuumed, updates: [Buffer.from(editFrame)], stateSeq: 6n });
    const again = new Y.Doc();
    await gateway.docRegistry.loadDocument({ document: again, documentName: 'project:p1' } as any);   // W3a：DR 公有化直调（cast 消失）
    expect(again.store.pendingStructs).toBe(null);
    expect([...again.getMap('nodes').keys()].sort()).toEqual(['n1', 'n2', 'post-vac']);   // 新旧编辑共存
    expect(again.getMap('exec').size).toBe(0);                                            // exec 死根跨重载恒空（T32）
  });

  it('全根复制断言：vacuum 后 doc.share 根类型集合与源一致（nodes/edges/meta+未知 Map 根——未来新增根 map 不可能被静默丢弃；Y1c T32：exec 死根豁免）；构造 Y.Text 型根 ⇒ result=unsupported-root 拒绝且 DB 零变更', async () => {
    const gateway = buildGateway();
    const src = seedDoc();
    addNode(src, 'n1', 32);
    src.getMap('exec');                       // exec 根（空）
    src.getMap('extra').set('k', 'v');        // 未知 Map 根——必须随行（全根复制断言）
    // 根集合断言口径=键名集合（yjs wire 重建后根为 AbstractType 占位——类型不随 wire 承载，
    // constructor 不可比；类型保型由 rebuild 全 Y.Map 重建结构性保证——规约化后逐根 Y.Map）
    const shapeOf = (d: Y.Doc) => [...d.share.keys()].sort().join('|');
    const { repo, vacuumReplace } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
    const { svc } = buildVacuumSvc(gateway, repo);

    const r = await svc.vacuum('p1', 'u1');
    expect(r.result).toBe('ok');
    const vacuumed: Buffer = vacuumReplace.mock.calls[0]![1];
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, new Uint8Array(vacuumed));
    // 有内容的根全随行（nodes/extra/meta——Y1c T32：exec 根已除名豁免〔死根不搬运——shape 断言
    // 两侧行过滤同产线语义〕）；vacuum 后 src 读侧建了空 edges 根（readRecords 副作用）——fresh
    // 解码侧无（同为空根），断言取内容根集合。
    expect(shapeOf(fresh)).toBe('extra|meta|nodes');
    expect(fresh.getMap('extra').get('k')).toBe('v');     // 未知 Map 根内容随行
    expect(fresh.getMap('extra')).toBeInstanceOf(Y.Map);  // 规约化后 Map 型

    // 臂二：Y.Text 型根 ⇒ unsupported-root+DB 零变更（upsert/deleteMany 零调用）
    const gw2 = buildGateway();
    const src2 = seedDoc();
    addNode(src2, 'n1', 32);
    src2.getText('weird').insert(0, 'text-root');         // 非 Map 根——vacuum 不支持（降级导出通道）
    const m2 = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src2)));
    const s2 = buildVacuumSvc(gw2, m2.repo);
    const r2 = await s2.svc.vacuum('p1', 'u1');
    expect(r2.result).toBe('unsupported-root');
    expect(m2.vacuumReplace).not.toHaveBeenCalled();      // DB 零变更
  });

  it('等价断言扩全根：readRecords 深比+根类型集合相等+exec 键集合相等+meta 键（T18 退役——版本=PG 列）；stub rebuild 缺内容 ⇒ equivalence-failed+DB 零变更', async () => {
    const gateway = buildGateway();
    const src = seedDoc();
    addNode(src, 'n1', 64);
    addNode(src, 'n2', 32);
    addExecEntry(src, 'node-a', { status: 'done', attempts: 2 });
    const { repo, vacuumReplace } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
    const { svc } = buildVacuumSvc(gateway, repo);

    // 等价断言四条在成功路径的隐式验证（ok 即证 readRecords 深比+根集合+exec 键集全过）
    const ok = await svc.vacuum('p1', 'u1');
    expect(ok.result).toBe('ok');

    // stub rebuildVacuumDoc 复制后丢 n1 ⇒ readRecords 不等 ⇒ equivalence-failed+DB 零变更
    const gw2 = buildGateway();
    const src2 = seedDoc();
    addNode(src2, 'n1', 64);
    addNode(src2, 'n2', 32);
    const m2 = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src2)));
    const s2 = buildVacuumSvc(gw2, m2.repo);
    const orig = (gw2 as any).rebuildVacuumDoc.bind(gw2);
    vi.spyOn(gw2 as any, 'rebuildVacuumDoc').mockImplementation((...args: any[]) => {
      const d = orig(...args);
      d.getMap('nodes').delete('n1');      // 把信任 fillDoc 变成验证 fillDoc——复制缺内容必须被截获
      return d;
    });
    const r2 = await s2.svc.vacuum('p1', 'u1');
    expect(r2.result).toBe('equivalence-failed');
    expect(m2.vacuumReplace).not.toHaveBeenCalled();      // DB 零变更（中止先于 ⑥）
  });

  it('quiesce 红门+硬前置（T27 委托形态——drain 判据=in-flight 五面）：in-flight 在场 ⇒ 等待（不吞不降级）；归零 ⇒ 续走 ok；持续在场超预算 ⇒ quiesce-timeout 中止（禁降级继续）', async () => {
    // 臂一：in-flight=1 ⇒ vacuum 等待；归零 ⇒ 续走 ok（vacuumReplace 恰一次）
    vi.useFakeTimers();
    try {
      const gateway = buildGateway();
      const src = seedDoc();
      addNode(src, 'n1', 32);
      // REQUEST 前置=无在飞（v5.4⑲——request 档过）；REQUESTED 提交后（m.h.requested）新执行入场
      // =drain 等待面（竞态窗形态）；手动放行门=在飞归零（终态/换代 fence 拒绝）
      const { repo, vacuumReplace } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
      const hold = { v: true };
      const kit = buildVacuumSvc(gateway, repo, { inFlight: () => (kit.m.h.requested && hold.v ? 1 : 0) });
      let settled: string | null = null;
      const vac = kit.svc.vacuum('p1', 'u1').then((r) => { settled = r.result; return r; });
      await vi.advanceTimersByTimeAsync(500);           // DRAINING 轮询若干拍（requested 已置——hold 在场）
      expect(settled).toBe(null);                        // 等待中（in-flight 不吞不降级）
      expect(vacuumReplace).not.toHaveBeenCalled();
      hold.v = false;                                     // 在飞归零（终态/换代 fence 拒绝）
      await vi.advanceTimersByTimeAsync(1_100);           // drain 轮询拍推进（fake timers——下一 poll 见归零）
      const r = await vac;
      expect(r.result).toBe('ok');
      expect(settled).toBe('ok');
      expect(vacuumReplace).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    // 臂二：in-flight 持续在场 ⇒ 30s 预算耗尽 ⇒ quiesce-timeout（abort 解冻——禁降级继续+⑥ 零调用）
    vi.useFakeTimers();
    try {
      const gateway = buildGateway();
      const src = seedDoc();
      addNode(src, 'n1', 32);
      const { repo, vacuumReplace } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
      const kit = buildVacuumSvc(gateway, repo, { inFlight: () => (kit.m.h.requested ? 1 : 0) });
      const vac = kit.svc.vacuum('p1', 'u1');
      await vi.advanceTimersByTimeAsync(31_000);         // request 过后在飞持续在场（终态不可达形态）
      const r = await vac;
      expect(r.result).toBe('quiesce-timeout');
      expect(vacuumReplace).not.toHaveBeenCalled();      // 禁降级继续（⑥ 零调用）
      expect(kit.maintenance.isFrozen('p1')).toBe(false);   // abort 解冻（中止恢复——P1-2）
    } finally {
      vi.useRealTimers();
    }
  });

  it('drain 超时净 abort（T27 委托形态——旧 I-3/I-4 tryRelease 轮询模式随七步协议退役）：in-flight 恒在 ⇒ quiesce-timeout+状态机 ABORTED（解冻恢复）+maintenanceId 清——比不 vacuum 更糟的只读滞留不允许存在', async () => {
    vi.useFakeTimers();
    try {
      const gateway = buildGateway();
      const src = seedDoc();
      addNode(src, 'n1', 32);
      const conn = makeVacuumConn('p1');
      attachDoc(gateway, src, 'p1', [conn]);             // 常驻 doc 在（drain 段 releaseResidentDoc 释放面）
      const { repo, vacuumReplace } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
      const kit = buildVacuumSvc(gateway, repo, { inFlight: () => (kit.m.h.requested ? 1 : 0) });
      const vac = kit.svc.vacuum('p1', 'u1');
      await vi.advanceTimersByTimeAsync(31_000);         // request 过后在飞恒在（drain 预算耗尽面）
      const r = await vac;
      expect(r.result).toBe('quiesce-timeout');
      expect(vacuumReplace).not.toHaveBeenCalled();      // DB 零变更（先于 ⑥）
      expect(kit.m.ops[0]!.stage).toBe('ABORTED');        // 状态机净 abort（onDrainTimeout='abort'——vacuum 面）
      expect(kit.m.prisma.canvasDoc.updateMany).toHaveBeenCalled();   // ABORTED 清 maintenanceId（解冻恢复）
      expect(conn.readOnly).toBe(false);                 // 中止恢复终态（可写恢复）
    } finally {
      vi.useRealTimers();
    }
  });

  it('中止恢复：equivalence-failed/unsupported-root/quiesce-timeout 三路中止 ⇒ freeze 已恢复可写（Y1c T32：vacuuming 门随 era 族死码删除——中止恢复=T27 状态机 ABORTED 承载）', async () => {
    // 臂一：equivalence-failed（① freeze+close 连接）。Y0c T17 Z104 后 quiesce 首轮即过（doc 挂载
    // 不再是等待动因）⇒全程快进——freeze 中间态断言结构性不可达（原 nextTick+readOnly=true 时点
    // 在改造前=quiesce 等待窗内），freeze 生效由「close 后 writeFreeze 清理+readOnly 恢复」终态承载。
    {
      const gateway = buildGateway();
      const src = seedDoc();
      addNode(src, 'n1', 64);
      const conn = makeVacuumConn('p1');
      attachDoc(gateway, src, 'p1', [conn]);
      const { repo } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
      const { svc } = buildVacuumSvc(gateway, repo);
      const orig = (gateway as any).rebuildVacuumDoc.bind(gateway);
      vi.spyOn(gateway as any, 'rebuildVacuumDoc').mockImplementation((...args: any[]) => {
        const d = orig(...args);
        d.getMap('nodes').delete('n1');
        return d;
      });
      const vac = svc.vacuum('p1', 'u1');
      await nextTick();                                               // ⓪①② 同步段完成（未冻结——无 thaw 等待）
      const r = await vac;
      expect(r.result).toBe('equivalence-failed');
      expect(conn.readOnly).toBe(false);                               // freeze 恢复可写（中止恢复终态）
      expect(gatewayFacade(gateway).writeFreezeHas(conn)).toBe(false);
    }
    // 臂二：unsupported-root
    {
      const gateway = buildGateway();
      const src = seedDoc();
      addNode(src, 'n1', 32);
      src.getText('weird').insert(0, 'x');
      const conn = makeVacuumConn('p1');
      attachDoc(gateway, src, 'p1', [conn]);
      const { repo } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
      const { svc } = buildVacuumSvc(gateway, repo);
      const vac = svc.vacuum('p1', 'u1');
      await nextTick();
      gateway.server.hocuspocus.documents.delete('project:p1');
      const r = await vac;
      expect(r.result).toBe('unsupported-root');
      expect(conn.readOnly).toBe(false);
    }
    // 臂三：quiesce-timeout（Y0c T17 Z104 后超时动因=三态滞后度——批恒在（去抖窗永不排空形态）；
    // doc 挂载不再是超时动因）
    vi.useFakeTimers();
    try {
      const gateway = buildGateway();
      const src = seedDoc();
      addNode(src, 'n1', 32);
      const conn = makeVacuumConn('p1');
      attachDoc(gateway, src, 'p1', [conn]);
      // T27 委托形态：drain 判据=in-flight 五面（pendingQueues 旧 store 链已退役不参与）——恒在场形态
      const { repo } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
      const kit = buildVacuumSvc(gateway, repo, { inFlight: () => (kit.m.h.requested ? 1 : 0) });
      const vac = kit.svc.vacuum('p1', 'u1');
      await vi.advanceTimersByTimeAsync(31_000);         // request 过后在飞恒在（drain 耗尽面）
      const r = await vac;
      expect(r.result).toBe('quiesce-timeout');
      expect(conn.readOnly).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('事务纪律：⑥ 单事务首行取 pg_advisory_xact_lock(hashtext(pid))（与 append/compact 同键）+取号基准=被删行最大 seq（非 0 非 GREATEST）+preVacuumSv/generation 同事务落列+按实读行 id deleteMany+行集漂移守卫', async () => {
    const gateway = buildGateway();
    const src = seedDoc();
    addNode(src, 'n1', 64);
    const update = Buffer.from(Y.encodeStateAsUpdate(src));
    const rows = [
      { id: 'row-1', seq: 3n },
      { id: 'row-2', seq: 5n },
      { id: 'row-3', seq: 7n },
    ];
    // ⑥ 走真 CanvasDocUpdateRepository.vacuumReplace（契约 1/10——repository 单源）：prisma $transaction
    // 直透 mock（repository.spec:37 先例）；④ 装载读 mock（state+三真实帧——CRDT 幂等重复 apply 无害）
    const { prisma, upsert, updateDeleteMany, txExecRaw, snapUpsert } = buildVacuumPrismaTx(rows);
    const docRepo = new CanvasDocUpdateRepository(prisma as any);
    const repo = {
      loadForHydration: vi.fn(async () => ({ state: update, updates: [update, update, update], stateSeq: 0n })),
      // Y6 T17：漂移口径=全项目行数（buildRebuildPayload 消费 docRepo.count）——本档三行布景 ⇒ 3
      count: vi.fn(async () => rows.length),
      vacuumReplace: (pid: string, st: Buffer, n: number, expectedGeneration: number, inTx?: (tx: unknown) => Promise<void>) => docRepo.vacuumReplace(pid, st, n, expectedGeneration, inTx as never),   // T12 收口 I1.2+T27：透传含 inTx（stage 写与换代同事务）
      pruneSnapshots: vi.fn(async () => undefined),   // Y6 T15：postSwitchActions 换代后 prune（mock 随生产面——no-op）
    };
    const { svc } = buildVacuumSvc(gateway, repo);

    const r = await svc.vacuum('p1', 'u1');
    expect(r.result).toBe('ok');
    // 事务首行=同键咨询锁（P23/V26——与 append/compact lockProject 同键单源）
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const firstCall = txExecRaw.mock.calls[0]!;
    expect(String(firstCall[0])).toContain('pg_advisory_xact_lock(hashtext');
    expect(String(firstCall[1])).toBe('p1');
    const allSql = txExecRaw.mock.calls.map((c) => String(c[0])).join(';');
    expect(allSql).not.toContain('GREATEST');            // insert-ratchet 红线——禁 GREATEST 包装
    // Y1c T11 快照权威：取号基准=被删行最大 seq 落 **新代快照 (g+1, rev 0)** 的 stateSeq（非 0——
    // 取号基准错=快照水位谎话）；CanvasDoc 头行 upsert 零 doc 态列（指针/purgeBelowSeq 换代重置）
    const snapArg = snapUpsert.mock.calls[0]![0] as any;
    expect(snapArg.where).toEqual({ projectId_generation_snapshotRev: { projectId: 'p1', generation: 1, snapshotRev: 0n } });
    expect(snapArg.create.stateSeq).toBe(7n);
    expect(snapArg.create.stateSeq).not.toBe(0n);
    // Q-I2（T11 双评审）跨代连续 seq 语义锚：现行=新代快照 stateSeq 承接旧代 maxSeq（vacuumReplace
    // 不重起 walSeq——readConsistent 尾谓词 seq>stateSeq 跨代单调自洽）；「换代自 1 重起」为零生产
    // 调用方的 spool.switchGeneration 形态，T12 接线硬输入见 repository.vacuumReplace 头注。
    expect(snapArg.create.state).toBeInstanceOf(Buffer);   // 真空态字节落新代快照（唯一去处——禁双写）
    expect(snapArg.create.stateHash).toMatch(/^[0-9a-f]{64}$/);
    const upsertArg = upsert.mock.calls[0]![0] as any;
    expect(upsertArg.update.generation).toBe(1);         // n+1 同事务落列
    expect(upsertArg.update.currentSnapshotRev).toBe(0n);   // 指针指新代快照
    expect(upsertArg.update.purgeBelowSeq).toBeNull();      // Q-I2 勘误：义务清档（行已同事务整删）——非「新代 walSeq 自 1 重起/跨代阈值不承继」（现行=跨代连续 seq）
    expect(upsertArg.update.preVacuumSv).toBeUndefined();   // Y1c T12：preVacuumSv 列随 SV 代际门退役（迁移 20261024160000）——禁回写锚
    expect(upsertArg.update.vacuumEpoch).toBe(1);           // Y1c T12：遥测计数列每真空 +1（无行为分支）
    expect(upsertArg.update.stateSeq).toBeUndefined();   // 旧 doc 态列退役（禁双写锚）
    // Y1c T9 新表形态：锁内实读=该项目全部行——deleteMany 按 projectId 整删（行集=被删集等价）
    expect(updateDeleteMany).toHaveBeenCalledWith({ where: { projectId: 'p1' } });

    // 行集漂移守卫：④ 读 3 行⇒锁内 4 行（④ 读后有并发 append）⇒ throw（DB 零变更——upsert 未再调）
    const drifted = buildVacuumPrismaTx([...rows, { id: 'row-4', seq: 9n }]);
    const docRepo2 = new CanvasDocUpdateRepository(drifted.prisma as any);
    const g2 = buildGateway();
    const src2 = seedDoc();
    addNode(src2, 'n1', 32);
    const s2 = buildVacuumSvc(g2, {
      loadForHydration: vi.fn(async () => ({ state: Buffer.from(Y.encodeStateAsUpdate(src2)), updates: [update, update, update], stateSeq: 0n })),
      // Y6 T17：口径=锁外 count（3 行=读时真值）——锁内实读 4 行 ⇒ 守卫照常抛（漂移面不变）
      count: vi.fn(async () => rows.length),
      vacuumReplace: (pid: string, st: Buffer, n: number, expectedGeneration: number, inTx?: (tx: unknown) => Promise<void>) => docRepo2.vacuumReplace(pid, st, n, expectedGeneration, inTx as never),   // T12 收口 I1.2+T27：透传含 inTx
      pruneSnapshots: vi.fn(async () => undefined),   // Y6 T15：postSwitchActions 换代后 prune（mock 随生产面——no-op）
    });
    // T27 委托形态：漂移 throw 经维护状态机 catch → generation-drift 净 abort 档（SWITCHING 前
    // abortable——不再 throw 到 REST 500；DB 零变更语义保持）
    const caught = s2.svc.vacuum('p1', 'u1');   // 立即持 promise（unhandled 防护）
    await nextTick();
    g2.server.hocuspocus.documents.delete('project:p1');
    await expect(caught).resolves.toMatchObject({ result: 'generation-drift' });   // 漂移=换代竞态窗中止档
    expect(drifted.upsert).not.toHaveBeenCalled();       // 锁内守卫先于 upsert——DB 零变更
  });

  it('共享状态普查（I-1 反射式——防漏方向倒转）：vacuum 完成后枚举 gateway 自有属性中值类型 Map/Set 的容器均无该 pid 键（新增容器默认纳入——pid 与 project:pid 两键形态）+SnapshotDocCache 失效（防旧代记账污染新代）', async () => {
    const gateway = buildGateway();
    const src = seedDoc();
    addNode(src, 'n1', 64);
    const conn = makeVacuumConn('p1');
    attachDoc(gateway, src, 'p1#g3', [conn]);   // Y1c T12：docGeneration 播种 3 ⇒ canonical wire 名 #g3（beginVacuumEra liveDocName 寻址——裸名挂载 miss=freeze/close 面漏施）
    const g = gatewayFacade(gateway);
    // 预播种全部按 pid 键控状态（模拟长期运行后的记账面）
    g.seedDocTruth('p1', 1234);
    g.seedDocDelta('p1', 56);
    g.seedTruthMeasuredAt('p1', Date.now());
    g.addDegradedDoc('p1');
    g.addQuotaFrozen('p1');
    g.addFreezePending('p1');
    g.seedRecheckRounds('p1', 9);
    g.seedThawCooldown('p1', Date.now());
    g.seedDocStatusRev('p1', 7);
    g.seedDocStatusState('p1', 'over:true');
    g.seedDocGeneration('p1', 3);
    g.seedDocResidue('p1', 999);
    g.backdateLastCompactAt('p1', Date.now());
    g.seedOverPush(conn.socketId, { count: 5, bytes: 100, firstAt: 1, lastAt: 2 });
    const { repo } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
    const { svc, docs } = buildVacuumSvc(gateway, repo);

    const vac = svc.vacuum('p1', 'u1');
    await nextTick();                                            // ⓪（thaw——settled 零等待）①② 完成
    gateway.server.hocuspocus.documents.delete('project:p1');    // ① close 的卸载后果（直构模拟）
    const r = await vac;
    expect(r.result).toBe('ok');
    // 普查表（反射式）：豁免表=非 pid 键控容器（键型注明——新增豁免必须给理由）；
    // 其余 Map/Set 一律受检（两键形态——documentName 键控的陈旧电平/退避梯同受 project:p1 检）。
    const NON_PID_CONTAINERS = new Set([
      'writeFreeze',          // conn 键（条目值含 pid——purge 逐原因解除，下方单独断言）
      'overPush',             // socketId 键（purge 经 writeFreeze 条目 pid 反查连带清，下方单独断言）
      'refusalCache',         // 拒绝缓存：token 键
      'authAttemptBuckets',   // 认证尝试桶：ip/身份键
      'connEstablishedAt',    // socketId 键
      'clientIdOwner',        // clientId（number）键
      'ownedClientIds',       // socketId 键
      'socketIdentity',       // socketId 键
      'awarenessDriftLogged', // socketId 键（漂移去重——断连清理）
      'docStuckRounds',       // documentName 键观测轮次——非代际敏感态（stuck 判定 n≥2 自清），不属旧代记账污染面
    ]);
    const checked: string[] = [];
    // 反射面=gateway+persistence+docRegistry 三对象自有属性（T40 B1 双对象锚〔偏离 68〕→T41 W3a
    // 三对象扩面〔§0.6 偏离 70⑤〕——15 个 pid 键控容器随域迁 gateway.docRegistry，防漏方向/
    // must 锚 23 名单/豁免表语义逐字零变化；overPush/docStuckRounds 豁免行随迁 DR 对象仍豁免）
    for (const owner of [gateway, gateway.persistence, gateway.docRegistry]) {
      for (const [name, v] of Object.entries(owner)) {
        if (!(v instanceof Map || v instanceof Set) || NON_PID_CONTAINERS.has(name)) continue;
        checked.push(name);
        expect((v as Map<string, unknown>).has('p1'), `${name} 应无该 pid 键`).toBe(false);
        expect((v as Map<string, unknown>).has('project:p1'), `${name} 应无该 documentName 键`).toBe(false);
      }
    }
    // 防退化锚：已知 pid 键控族必须全部出现在反射枚举中（改名/移除→此处红，豁免表滥用同红）
    for (const must of ['docTruth', 'docDelta', 'truthMeasuredAt', 'degradedDocs', 'quotaFrozenDocs', 'freezePending',
      'freezePendingTimers',
      'recheckRounds', 'thawCooldown', 'docStatusRev', 'docStatusState', 'docGeneration', 'docResidue',
      'lastCompactAt', 'pendingQueues', 'inFlightProjects', 'flushScheduled',
      'deletedProjects', 'persistUnhealthy', 'persistRetry', 'retryingPersistDocs']) {   // Y1c T32：vacuumingDocs/vacuumEraGen 两容器随 era 族死码删除（反射普查表同步收窄）
      expect(checked, `反射枚举应覆盖 ${must}（改名或误入豁免表=红）`).toContain(must);
    }
    expect(g.overPushHas(conn.socketId)).toBe(false);   // writeFreeze 条目 pid 过滤连带清
    expect(g.writeFreezeHas(conn)).toBe(false);
    expect(docs.invalidateSnapshotCache).toHaveBeenCalledWith('p1');   // SnapshotDocCache 该 pid 条目（TTL 30s 否则供旧代投影）
  });

  it('REST 出口与权限门：perm 先行（VIEWER 403）+成功响应 {result,generation,bytes}+collab_doc_vacuum_total{result=ok} 计数', async () => {
    const gateway = buildGateway();
    const src = seedDoc();
    addNode(src, 'n1', 64);
    const { repo } = buildVacuumRepo(Buffer.from(Y.encodeStateAsUpdate(src)));
    const { svc, perm } = buildVacuumSvc(gateway, repo);

    perm.assertEditorWithTeam.mockRejectedValueOnce(new ForbiddenException('无项目编辑权限'));
    await expect(svc.vacuum('p1', 'u-viewer')).rejects.toThrow(ForbiddenException);   // 权限恒先于 vacuum 协议

    let res: any;
    const okDelta = await counterDelta('collab_doc_vacuum_total', { result: 'ok' }, async () => {
      res = await svc.vacuum('p1', 'u1');
    });
    expect(okDelta).toBe(1);                              // 结果审计计数
    expect(res.result).toBe('ok');
    expect(res.generation).toBe(1);
    expect(typeof res.bytes).toBe('number');              // 真空编码字节（新代尺寸）
    expect(res.bytes).toBeGreaterThan(0);
  });
});
