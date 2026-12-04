// scripts/verify-chain.test.mjs —— T-prep 元测试（plan 2026-10-12-y0b-5 Step 1 ①②③⑤⑥；裁定 24⑶ 三正交轴）
// 消费形态：verify 链 scripts-node-test 步列举本文件（node --test，非 glob——空 glob 假绿已修）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERIFY_STEPS, FAST_PREFIX_LEN, selectSteps } from './verify-manifest.mjs';
import { parseArgs } from './verify-chain.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ids = VERIFY_STEPS.map((s) => s.id);

// ③ 引入时 25 步基线常量（改门禁=改常量=有意识动作——防步骤被无声增删/重排；
//   Y0b-5 T12 授权插两步：immutability 紧随 additive、fresh-replay 紧随 migrate-diff；
//   Y0c T39b B0 授权插一步：check-collab-test-facade 紧随 check-collab-census〔façade 门禁
//   进 verify 链——plan T39b「B0 步门」，census 邻位=本批新门禁全在 fast 外惯例〕=26 步；
//   Y0c T42 B3 授权插一步：check-collab-module-size 紧随 check-collab-test-facade〔行数防倒退锚
//   进 verify 链——plan T42「B3 步门」，fast 外惯例同款〕=27 步；
//   CI 修复 R4a' 授权插一步：api-test-heavy 紧随 api-test〔heavy 串行套件——B10 根因
//   （rate-gate 8MB 分配与 idle-anchor 90s 实时等待同池并行互抢），fast 外=索引 19〕=28 步；
//   Y1a T0 授权插一步：check-exact-pins 紧随 check-collab-module-size〔exact pin 门禁进 verify 链
//   ——plan Y1a T0，fast 外惯例同款邻位〕=29 步；
//   Y1a T3 授权插一步：check-plan-census 紧随 check-exact-pins〔plan 契约 census——键集单源四处
//   一致/DocNodeRecord 零残留/execSeq 裸比较禁令，fast 外惯例同款邻位〕=30 步；
//   Y1c T5c 授权移位：check-collab-census 自 check-spec-consistency 邻位前移至 api-tsc-scripts 后
//   〔census 静态门进 verify fast——plan T5c 配套节六组新检查；步骤总数 30 不变、fast 15→16——
//   原「check-collab-test-facade 紧随 check-collab-census」邻位随移位解除，façade 门独立执法不变〕；
//   C3a-7 授权插一步：check-media-binding-writers 紧随 check-plan-census〔MediaBinding 静态单写者
//   门禁——spec 2026-11-11-foundation-batch §3.2-4/§4，fast 外惯例同款邻位〕=32 步；
//   C1-2 授权插一步：check-rebaseline-delta 紧随 check-media-binding-writers〔三向 allowlist 对象门
//   ——spec 2026-11-11-foundation-batch §3.3-3/§4，db:true 真重放依赖，fast 外惯例同款邻位〕=33 步；
//   C1-4 授权插两步：check-schema-timestamptz + check-raw-sql-time 紧随 check-media-binding-writers
//   〔spec §3.3-5 三门禁中的两个静态门——schema DateTime 必带 Timestamptz(3)+raw SQL 时间语义
//   （extract(epoch)/三参 date_trunc(tz) 放行）；第三门=双时区 int spec，随 test:int 池。
//   M6（C1-4 质量评审）：两静态门前移——排在 db 门 check-rebaseline-delta 之前；总数 35 不变〕；
//   C1-5 授权插一步：check-updated-at-triggers 紧随 check-rebaseline-delta〔updatedAt 触发器 coverage
//   门——spec §3.3-2「每个 updatedAt 表必挂，新增表漏挂即红」；DB introspection 实测已挂且启用，
//   db:true 真库依赖，fast 外惯例同款邻位〕=36 步）
const BASELINE_IDS = [
  'doc-gate', 'verify-indexes', 'check-migration-additive', 'check-migration-immutability', 'check-migrate-diff',
  'check-fresh-replay', 'check-pricing-coverage', 'check-ledger-single-writer', 'check-nginx-budget', 'shared-build',
  'shared-typecheck', 'shared-test', 'web-tsc', 'api-tsc', 'api-tsc-scripts', 'check-collab-census',
  'api-nest-build', 'check-no-testutils-in-dist', 'web-test', 'api-test', 'api-test-heavy', 'bench-load-smoke',
  'web-lint', 'check-ecosystem', 'check-spec-consistency', 'check-collab-test-facade',
  'check-paid-queue-attempts', 'check-collab-module-size', 'check-exact-pins', 'check-plan-census', 'check-media-binding-writers',
  'check-schema-timestamptz', 'check-raw-sql-time', 'check-rebaseline-delta', 'check-updated-at-triggers',
  'scripts-node-test', 'api-eslint',
];

test('③ full 的 id 序列逐字等于引入时的 37 步基线常量（R4a\' +api-test-heavy；Y1a T0 +check-exact-pins；Y1a T3 +check-plan-census；Y1c T5c census 移位 fast；C3a-7 +check-media-binding-writers；C1-2 +check-rebaseline-delta；C1-4 +check-schema-timestamptz/+check-raw-sql-time；C1-5 +check-updated-at-triggers）', () => {
  assert.deepEqual(ids, BASELINE_IDS);
});

test('① 每个步骤 id 唯一', () => {
  assert.equal(new Set(ids).size, ids.length);
});

test('① cmd 引用的 scripts/*.mjs 存在（防拼写漂移）', () => {
  for (const s of VERIFY_STEPS) {
    for (const m of s.cmd.matchAll(/[A-Za-z0-9._/-]*scripts\/[A-Za-z0-9._/-]+\.mjs/g)) {
      assert.ok(fs.existsSync(path.join(ROOT, m[0])), `${s.id}: 引用的 ${m[0]} 不存在`);
    }
  }
});

test('① pnpm --filter 目标均为 workspace 包名', () => {
  const names = new Set();
  for (const dir of ['apps', 'packages']) {
    for (const ent of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const pj = path.join(ROOT, dir, ent.name, 'package.json');
      if (fs.existsSync(pj)) names.add(JSON.parse(fs.readFileSync(pj, 'utf8')).name);
    }
  }
  for (const s of VERIFY_STEPS) {
    for (const m of s.cmd.matchAll(/--filter\s+(\S+)/g)) {
      assert.ok(names.has(m[1]), `${s.id}: --filter 目标 ${m[1]} 不在 workspace 包名集`);
    }
  }
});

test('② fast 的 id 序列逐字等于 full.slice(0, N)——前缀切片结构（两档不可能漂移）', () => {
  assert.deepEqual(selectSteps({ tier: 'fast' }).map((s) => s.id), ids.slice(0, FAST_PREFIX_LEN));
});

test('② nest build 与 check-no-testutils-in-dist 同档（fail-open 修复后拆开即空转/必红）', () => {
  const inFast = (id) => ids.indexOf(id) < FAST_PREFIX_LEN;
  assert.equal(inFast('api-nest-build'), inFast('check-no-testutils-in-dist'),
    'api-nest-build 与 check-no-testutils-in-dist 必须同在 fast 内或同在 fast 外');
});

test('db:true 恰为七步 DB 硬依赖（无 DATABASE_URL 即非零退出——口径"非零"：verify-indexes 是 throw exit 1；Y1c T33 +bench-load-smoke 真装置自拉 api 依赖 PG；C1-2 +check-rebaseline-delta 临时库重放；C1-5 +check-updated-at-triggers 真库目录 introspection）', () => {
  assert.deepEqual(ids.filter((_, i) => VERIFY_STEPS[i].db),
    ['verify-indexes', 'check-migrate-diff', 'check-fresh-replay', 'check-pricing-coverage', 'bench-load-smoke', 'check-rebaseline-delta', 'check-updated-at-triggers']);
});

test('skip-db(full)===full.filter(s=>!s.db)——db 轴独立于前缀轴', () => {
  assert.deepEqual(
    selectSteps({ tier: 'full', skipDb: true }).map((s) => s.id),
    VERIFY_STEPS.filter((s) => !s.db).map((s) => s.id),
  );
});

test('② --static-only=fast∩skip-db（组合快捷）+ 默认 full + 参数矛盾拒绝', () => {
  assert.deepEqual(parseArgs([]), { tier: 'full', skipDb: false });
  assert.deepEqual(parseArgs(['--tier=fast', '--static-only']), { tier: 'fast', skipDb: true });
  assert.deepEqual(parseArgs(['--skip-db']), { tier: 'full', skipDb: true });
  assert.throws(() => parseArgs(['--tier=full', '--static-only']), /static-only.*fast/);
  assert.deepEqual(
    selectSteps(parseArgs(['--tier=fast', '--static-only'])).map((s) => s.id),
    selectSteps({ tier: 'fast', skipDb: true }).map((s) => s.id),
  );
});

test('⑤ plans/specs 无未跟踪 md（未跟踪的 plan 无门禁——本文件首 commit 即自证）', () => {
  const out = execSync('git ls-files --others --exclude-standard -- docs/superpowers/plans docs/superpowers/specs',
    { cwd: ROOT, encoding: 'utf8' }).trim();
  assert.equal(out, '', `未跟踪的计划/规格文档（门禁盲区）：\n${out}`);
});

test('⑥ scripts-node-test 列举集合 === 磁盘实际集合（根 scripts/+apps/api/scripts/ 双目录——空 glob 假绿修复的防漂移面）', () => {
  const dirs = ['scripts', 'apps/api/scripts'];
  const onDisk = dirs.flatMap((d) =>
    fs.readdirSync(path.join(ROOT, d))
      .filter((f) => f.endsWith('.test.mjs'))
      .map((f) => `${d}/${f}`))
    .sort();
  const step = VERIFY_STEPS.find((s) => s.id === 'scripts-node-test');
  const listed = step.cmd.split(/\s+/)
    .filter((t) => t.endsWith('.test.mjs'))
    .map((t) => t.replace(/^\.\//, ''))
    .sort();
  assert.deepEqual(listed, onDisk, '列举与磁盘漂移——新增/删除 *.test.mjs 未同步 manifest');
});
