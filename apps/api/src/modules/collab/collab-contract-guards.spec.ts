// apps/api/src/modules/collab/collab-contract-guards.spec.ts
// Y0a-1 契约守卫（spec §4.3-1/2/5/10）。范围=collab 目录全部非 spec 生产文件（repository 自身=唯一入口，
// 豁免"禁直查"三条）；契约 5 只留否定断言（正向断言锚死内部写法——Y0a-2 合法重构会误红）。
// Y0a-2 Task 7 扩面：①prodFiles 收集递归化（Y0a-1 登记②——collab/ 子目录如未来 spool/ 拆分不静默失明）；
// ②mergeUpdates 出 WS 路径结构锚（X10——update 回调体零 merge 编码）；③契约 5 负向后顾（Y0a-1 登记①
// ——maybeCompact/repo.compact 裸语句形态）；④project.gone 载荷键一致（Task 6 Minor 2——emit/on 双侧锚定，
// 扫描域扩到 apps/api/src 全量生产文件）。
// 注释提及被禁 token 同判（含 stateSeq 词汇本身）——命名即耦合面，有意强 tripwire，勿加注释豁免逻辑。
// __dirname 可用性：collab.gateway.sweep.spec.ts 同款先例（spec tsconfig commonjs 下 import.meta 被
// tsc 拒绝，__dirname 恒可用）。
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SRC = __dirname;
const API_SRC = join(SRC, '..', '..');   // apps/api/src——project.gone 全仓 emit/on 扫描域
const repoSrc = readFileSync(join(SRC, 'canvas-doc-update.repository.ts'), 'utf8');

/** Y0a-1 登记②收口（Task 7）：递归收集（Node 20 readdirSync recursive 选项）——collab/ 子目录
 *  生产文件不再静默失明（doc-shape-single-source.guard 同形先例）。 */
const prodFiles = readdirSync(SRC, { recursive: true })
  .map((p) => String(p).split('\\').join('/'))
  .filter((p) => p.endsWith('.ts') && !p.includes('.spec.'))
  .filter((p) => p !== 'canvas-doc-update.repository.ts')
  .map((p) => ({ name: p, src: readFileSync(join(SRC, p), 'utf8') }));

describe('Y0a-1 冻结契约扫描', () => {
  // ── Y1c T7 登记（勘误方案 B）：载体族新面豁免——豁免≠放开，配正向形态锚（下方各 it）：
  //  ① canvas-doc-head.ts=缺头三态读面（只读 v1.7 头行水位列族——非装载读，契约 1 豁免）；
  //  ② canvas-doc-genesis.ts=genesis 建头（旧 project.service 种子写移入共双路复用——契约 1/10 豁免，
  //     stateSeq token 仅允许建行字面形态）。拆除时点：state 列族随 T9/T10/T11 拆除切片同步收口豁免。 ──
  const Y1C_CARRIER_HEAD_READER = 'canvas-doc-head.ts';
  const Y1C_GENESIS = 'canvas-doc-genesis.ts';
  // C2-2a 登记：canary 捕获协议读面——stateSeq token=pin 坐标语义（快照选择 SELECT 列+CanaryPin
  // 坐标列——快照权威读非 CanvasDoc 态列写者，正向形态锚见下 it）。
  const C2_CANARY_CAPTURE = 'collab-replay-canary.service.ts';
  // C2-2b 登记：canary worker verify 读面——stateSeq token=pin 坐标随读列+readAt 快照水位锚定比对
  //（skip-prune 判据：readAt.stateSeq≠pin.stateSeq=pin 过期窗 prune 竞态——非 CanvasDoc 态列写者，
  // 正向形态锚见下 it）。
  const C2_CANARY_VERIFY = 'collab-canary-verify.worker.ts';
  // Y6 T6 登记：恢复请求面——stateSeq token=快照行内容水位（readSnapshotRow 点读列抄进
  // MaintenanceOperation.restoreStateSeq 人读列，spec §3.3.3）——非 CanvasDoc 态列写者、
  // 非增量尾装载拼装（正向形态锚见下 it）。
  const Y6_RESTORE_REQUEST = 'collab-maintenance.service.ts';
  // Y6 T3 登记（pre-existing——T3 落 collab-compact-gate.ts 时未同批豁免）：stateSeq token=段一出参
  // 形状字段（CompactFoldHead.stateSeq——readCompactFoldHead 指针快照水位，段二谓词入参）——
  // 纯函数零 DB、非 CanvasDoc 态列写者（正向形态锚见下 it）。
  const Y6_COMPACT_GATE = 'collab-compact-gate.ts';
  // Y6 T12 登记：恢复控制器目录端点——stateSeq token=**快照行目录读列**（spec §3.3.7 原文 SQL 的
  // SELECT 投影列，BigInt 转字符串返回人读目录）；只读 SELECT、零 CanvasDoc 态列写、零装载拼装
  //（正向形态锚见下 it）。
  const Y6_RESTORE_CONTROLLER = 'collab-restore.controller.ts';
  // Y6 T14 登记：compact 门限两段式的两个调用方——stateSeq token=**段一出参形状字段的消费位**
  //（CompactFoldHead.stateSeq 原样转发给 repo.readCompactFoldBytes 的 aboveSeq 入参；T3 纯函数本体
  // 已登记同族）。评审 I-1 收口：**不豁免整文件**——契约 10 主循环只剥这一处消费形（CONSUME_FORM_RE），
  // 残余仍 whole-file 判；写点由下方整族负向腿 + 正向锚双向锁（契约意图=「不得新增 stateSeq 写点」）。
  const Y6_COMPACT_PERSISTENCE = 'collab-persistence.service.ts';
  const Y6_COMPACT_POLLER = 'collab-compact.poller.ts';
  /** 唯一允许的 stateSeq 消费形：作为 readCompactFoldBytes 第三实参的 `head.stateSeq`（两侧同形）。 */
  const CONSUME_FORM_RE = /readCompactFoldBytes\([^)]*?\.stateSeq/g;

  it('契约 1：装载读唯一入口——collab 生产文件（repository 外）不得直查 CanvasDoc+CanvasDocUpdate 拼装载', () => {
    for (const f of prodFiles) {
      if (f.name === Y1C_CARRIER_HEAD_READER || f.name === Y1C_GENESIS) continue;   // Y1c T7 登记（豁免面=载体族水位/建头——形态锚见下两 it）
      expect(f.src, f.name).not.toMatch(/canvasDocUpdate\.findMany|canvasDoc\.findUnique/);
    }
  });
  it('契约 1 Y1c T7 正向锚：canvas-doc-head.ts 只读 v1.7 头行水位列族——零 state/增量尾装载面（非第二装载实现）', () => {
    const head = prodFiles.find((f) => f.name === Y1C_CARRIER_HEAD_READER)!;
    expect(head.src).toMatch(/canvasDoc\.findUnique/);                            // 三态读面在位
    expect(head.src).not.toMatch(/state:\s*true|preVacuumSv|canvasDocUpdate/);    // 禁装载列/增量尾（装载单源=repository 不动摇）
  });
  it('契约 1 Y1c T7 正向锚：canvas-doc-genesis.ts 不拼装载（无 findMany/findUnique——只 upsert 建行）', () => {
    const gen = prodFiles.find((f) => f.name === Y1C_GENESIS)!;
    expect(gen.src).not.toMatch(/canvasDocUpdate\.findMany|canvasDoc\.findUnique|canvasDocSnapshot\.findMany/);
  });
  it('契约 2：append 唯一入口——生产代码不得绕过 repo.append 直插 CanvasDocUpdate', () => {
    for (const f of prodFiles) expect(f.src, f.name).not.toMatch(/canvasDocUpdate\.create/);
  });
  it('契约 5：compact 禁 fire-and-forget（否定断言——调用形态自由，void 形态零容忍）', () => {
    for (const f of prodFiles) expect(f.src, f.name).not.toMatch(/void\s+this\.(maybeCompact|repo\.compact)\(/);
  });
  it('契约 10：stateSeq 唯一写者=compact 事务——repository 外零引用', () => {
    for (const f of prodFiles) {
      if (f.name === Y1C_GENESIS) continue;   // Y1c T7 登记：genesis 建头（形态锚见下 it——仅建行字面）
      if (f.name === C2_CANARY_CAPTURE) continue;   // C2-2a 登记：canary 坐标读面（形态锚见下 it）
      if (f.name === C2_CANARY_VERIFY) continue;   // C2-2b 登记：canary verify 坐标读面（形态锚见下 it）
      if (f.name === Y6_RESTORE_REQUEST) continue;   // Y6 T6 登记：恢复请求面快照行水位抄列（形态锚见下 it）
      if (f.name === Y6_COMPACT_GATE) continue;   // Y6 T3 登记：段一出参形状字段（形态锚见下 it）
      if (f.name === Y6_RESTORE_CONTROLLER) continue;   // Y6 T12 登记：目录端点快照行读列（形态锚见下 it）
      if (f.name === Y6_COMPACT_PERSISTENCE || f.name === Y6_COMPACT_POLLER) {
        // Y6 T14：**只剥消费形**（评审 I-1——不豁免整文件）：段一出参原样转发进
        // readCompactFoldBytes(...) 的那一处 `head.stateSeq` 剥掉后，残余仍按 whole-file 判——
        // 任何其它 stateSeq token（含 `{ stateSeq }` 写载荷/新增引用）照旧红。
        expect(f.src.replace(CONSUME_FORM_RE, ''), f.name).not.toMatch(/stateSeq/);
        continue;
      }
      expect(f.src, f.name).not.toMatch(/stateSeq/);
    }
  });
  it('契约 10 Y6 T14 双向锚：maybeCompact/poller 的 stateSeq token=段一出参原样转发（aboveSeq 入参）——整族写点（CanvasDoc/CanvasDocSnapshot 的 create|update|upsert 与 raw INSERT/UPDATE）零命中', () => {
    for (const name of [Y6_COMPACT_PERSISTENCE, Y6_COMPACT_POLLER]) {
      const f = prodFiles.find((x) => x.name === name)!;
      // 正向腿：消费形态在位——head.stateSeq 作为 readCompactFoldBytes 的第三实参（段二复用段一水位，不重读快照行）
      expect(f.src, name).toMatch(CONSUME_FORM_RE);
      // 负向腿（T12 :114 同族整族形态，评审 I-1）：stateSeq 任何写点/直查点零容忍——
      // `prisma.canvasDoc.update({ data: { stateSeq } })` 与 raw `UPDATE "CanvasDocSnapshot"` 均在此咬住；
      // 契约意图=「repository 外不得新增 stateSeq 写点」。`update(?!Many)`：persistence:620 的
      // `canvasDoc.updateMany({ data: { bindingsDirty } })` 是 binding 域既有置脏写（非 stateSeq 载体），
      // 不在删除域；updateMany 的 data 键由下方残余 token 判兜底（写 stateSeq 仍红）。
      expect(f.src, name).not.toMatch(/canvasDoc\.update(?!Many)|canvasDocSnapshot\.(create|update|upsert)|UPDATE "CanvasDoc"|INSERT INTO "CanvasDocSnapshot"|UPDATE "CanvasDocSnapshot"/);
    }
  });
  it('契约 10 Y6 T3 正向锚：collab-compact-gate.ts 的 stateSeq token=段一出参形状字段——纯函数零 DB、零 CanvasDoc 态列写', () => {
    const f = prodFiles.find((f) => f.name === Y6_COMPACT_GATE)!;
    expect(f.src).toMatch(/stateSeq: bigint;/);                                  // 形状字段声明在位
    expect(f.src).not.toMatch(/prisma|\$queryRaw|\$executeRaw|canvasDoc\.|canvasDocUpdate\./);   // 纯函数零 DB
  });
  it('契约 10 Y6 T12 正向锚：collab-restore.controller.ts 的 stateSeq token=目录端点快照行 SELECT 投影列（§3.3.7）——只读、零 CanvasDoc 态列写、零装载拼装', () => {
    const f = prodFiles.find((f) => f.name === Y6_RESTORE_CONTROLLER)!;
    // 目录 SQL 投影列在位（spec §3.3.7 原文——BigInt 转字符串返回）
    expect(f.src).toMatch(/SELECT\s+generation,\s+"snapshotRev",\s+"stateSeq",/);
    // 只读目录：零 CanvasDoc 态列写/零增量尾装载/零 delegate 直查（raw SELECT 是 spec 原文形态）
    expect(f.src).not.toMatch(/INSERT INTO "CanvasDoc"|UPDATE "CanvasDoc"|canvasDocUpdate|canvasDoc\.find|canvasDocSnapshot\.find/);
  });
  it('契约 10 Y6 T6 正向锚：collab-maintenance.service.ts 的 stateSeq token=快照行内容水位点读抄列（restoreStateSeq）——零 CanvasDoc 态列写、快照读经 repo.readSnapshotRow* 单源（Y6 T7 起=FOR SHARE 带 tx 形态）', () => {
    const f = prodFiles.find((f) => f.name === Y6_RESTORE_REQUEST)!;
    // 点读取列在位（readSnapshotRow* 单源——禁第二装载实现/禁直读 canvasDocSnapshot 拼装）。
    // Y6 T7：校验 #3 升级为 readSnapshotRowForShare（A5 锁面）——正向锚随锁面收紧：必须是
    // **显式传调用方 tx** 的形态（自开事务=锁在返回前释放，等于没锁）。
    expect(f.src).toMatch(/this\.repo\.readSnapshotRowForShare\(\s*tx,/);
    // 反向锚**只辖 validateRestorePointInTx 方法体**：A5 的锁面不得被 plain 读悄悄换回；
    // 同文件的其它读面（T9 的 buildRestorePayload 按 spec 用 plain readSnapshotRow——零锁需求，
    // 在事务外/REBUILDING 段消费）不受本条约束，故不做全文件否定断言。
    const validateBody = /private async validateRestorePointInTx\([\s\S]*?\n {2}\}/.exec(f.src)?.[0] ?? '';
    expect(validateBody, 'validateRestorePointInTx 方法体必须可定位（锚失效=守卫失真）').not.toBe('');
    expect(validateBody).toMatch(/this\.repo\.readSnapshotRowForShare\(\s*tx,/);
    expect(validateBody, 'A5：方法体内不得回退 plain 读').not.toMatch(/this\.repo\.readSnapshotRow\(/);
    expect(f.src).not.toMatch(/canvasDocSnapshot\./);
    // 抄列形态在位：快照行 stateSeq → MaintenanceOperation.restoreStateSeq（人读记录列）
    expect(f.src).toMatch(/return \{ stateSeq: snapshot\.stateSeq \}/);
    expect(f.src).toMatch(/restoreStateSeq: stateSeq/);
    // 非 CanvasDoc 态列写者：gate UPDATE 语句体不触碰 stateSeq（水位列唯一写者=compact 事务不动摇）
    expect(f.src).not.toMatch(/UPDATE "CanvasDoc"[\s\S]{0,200}stateSeq/);
  });
  it('契约 10 C2-2b 正向锚：collab-canary-verify.worker.ts 的 stateSeq token=pin 坐标读面（选择 SQL 随读列+readAt 水位锚定）——零 CanvasDoc 态列写、零装载拼装（readAt 单源消费）', () => {
    const f = prodFiles.find((f) => f.name === C2_CANARY_VERIFY)!;
    // pin 坐标随读在位（选择 SQL 投影列）
    expect(f.src).toMatch(/pin\."stateSeq"/);
    // skip-prune 水位锚定判据在位（readAt.stateSeq≠pin.stateSeq=prune 竞态档）
    expect(f.src).toMatch(/read\.stateSeq !== pin\.stateSeq/);
    // 非 CanvasDoc 态列写者；增量尾重放经 repo.readAt 单源（无直查拼装）
    expect(f.src).not.toMatch(/INSERT INTO "CanvasDoc"|UPDATE "CanvasDoc"|canvasDocUpdate\.|canvasDocSnapshot\./);
    // 装载单源=repository：verify 消费面=readAt 方法调用（无第二装载实现）
    expect(f.src).toMatch(/this\.repo\.readAt\(/);
  });
  it('契约 10 C2-2a 正向锚：collab-replay-canary.service.ts 的 stateSeq token=pin 坐标读面（快照选择 SELECT+CanaryPin 坐标列）——零 CanvasDoc 态列写、零装载拼装', () => {
    const f = prodFiles.find((f) => f.name === C2_CANARY_CAPTURE)!;
    // 快照坐标选择在位（stateSeq≤pgSeqAt 谓词——C2-2 捕获协议②）
    expect(f.src).toMatch(/"stateSeq" <= \$\{args\.pgSeqAt\}::bigint/);
    // 非 CanvasDoc 态列写者（无 CanvasDoc INSERT/UPDATE）；非第二装载实现（无增量尾装载拼装）
    expect(f.src).not.toMatch(/INSERT INTO "CanvasDoc"|UPDATE "CanvasDoc"|canvasDocUpdate/);
  });
  it('契约 10 Y1c T7 形态锚（Y1c T11 快照权威收口）：canvas-doc-genesis.ts 的 stateSeq token 全部=建行字面 `stateSeq: 0n,`（无读/无 CAS 更新/无注释提及）', () => {
    const gen = prodFiles.find((f) => f.name === Y1C_GENESIS)!;
    const tokens = gen.src.match(/stateSeq/g) ?? [];
    const literals = gen.src.match(/stateSeq: 0n\s*[,}]/g) ?? [];
    expect(tokens, 'stateSeq token 数必须=字面数（token 出现即建行字面——注释/读/更新零容忍）').toHaveLength(literals.length);
    // T11 起 CanvasDoc 头行零 doc 态列（state/stateSeq 退役——禁双写）：唯一字面=CanvasDocSnapshot(g,0,0)
    expect(literals.length, '恰一处：CanvasDocSnapshot(g,0,0) 建行字面（CanvasDoc 头行旧种子随快照权威切换删除）').toBe(1);
  });
  it('loadUpdates 已删（唯一入口靠删除保证）', () => {
    expect(repoSrc).not.toMatch(/async loadUpdates/);
  });

  it('扫描递归化（Y0a-1 登记②收口）：prodFiles 递归收集 ≥ 平铺数量（子目录文件不静默失明）', () => {
    const flatCount = readdirSync(SRC)
      .filter((f) => f.endsWith('.ts') && !f.includes('.spec.') && f !== 'canvas-doc-update.repository.ts').length;
    expect(prodFiles.length).toBeGreaterThanOrEqual(flatCount);
    expect(prodFiles.length).toBeGreaterThan(0);
  });

  it('契约 mergeUpdates 出 WS 路径（Y0a-2 X10 结构锚；T40 B1 锚随迁：回调体随 loadDocument 监听注册块迁 collab-persistence.service observeDocument——缩进档位随新宿主嵌套深度 8→6，断言本体逐字保留，§0.6 偏离 66②）：update 回调体内零 merge 编码（回调体只 push+计数阈）', () => {
    const svc = readFileSync(join(SRC, 'collab-persistence.service.ts'), 'utf8');
    const cb = /document\.on\('update',[\s\S]*?\n {6}\}\);/.exec(svc)?.[0] ?? '';
    expect(cb, 'update 回调体定位失败').not.toBe('');
    expect(cb).not.toMatch(/mergeUpdates/);
  });

  it('契约 5 扩负向后顾（Y0a-1 登记①）：maybeCompact/repo.compact 调用行无 await 前缀即红（裸语句形态盲区）', () => {
    for (const f of prodFiles) {
      f.src.split('\n').forEach((line, i) => {
        if (/this\.(maybeCompact|repo\.compact)\(/.test(line) && !/\bawait\b/.test(line) && !/^\s*(\*|\/\/|\/\*)/.test(line)) {
          throw new Error(`${f.name}:${i + 1} compact 调用缺 await：${line.trim()}`);
        }
      });
    }
  });

  it('契约 project.gone 载荷键一致（Task 6 Minor 2 结构锚）：恰 1 订阅+≥1 emit+emit 侧 { projectIds 字面与订阅侧 payload.projectIds 读取共存', () => {
    const all: { name: string; src: string }[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts') && !e.name.includes('.spec.') && !e.name.endsWith('.d.ts')) all.push({ name: p, src: readFileSync(p, 'utf8') });
      }
    };
    walk(API_SRC);
    const subscribers = all.filter((f) => /\.on\(\s*'project\.gone'/.test(f.src));
    const emitters = all.filter((f) => /emitAsync?\(\s*'project\.gone'/.test(f.src));
    expect(subscribers).toHaveLength(1);                                   // 恰 1 订阅（单点收敛——V11）
    expect(subscribers[0].name).toBe(join(SRC, 'collab.gateway.ts'));
    expect(emitters.length).toBeGreaterThanOrEqual(1);
    for (const f of emitters) {
      expect(f.src, `${f.name}: emit 载荷必须是 { projectIds: ... } 字面`).toMatch(/'project\.gone',\s*\{\s*projectIds/);
    }
    expect(subscribers[0].src, '订阅侧必须读取 payload.projectIds').toMatch(/payload\.projectIds/);
  });
});
