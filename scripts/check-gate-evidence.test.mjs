// scripts/check-gate-evidence.test.mjs —— T34 release 门装置元测试（node:test；verify 链
// scripts-node-test 步消费——防漂移面：清单/判据/负控）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGateEvidence, GATE_MANIFESTS, EVIDENCE_FILES, main as gateMain } from './check-gate-evidence.mjs';
import { decideGateEvidence } from './lib/gate-decision.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const A40 = 'a'.repeat(40);
const B40 = 'b'.repeat(40);

/** 最小绿 manifest 工厂（可覆盖字段）。 */
const green = (over = {}) => ({ gate: 'G1', commit: A40, skipped: 0, cases: [{ id: 'C1', status: 'pass', artifacts: [] }], invariants: [{ id: 'I1' }], ...over });

/** 六门全绿入参工厂（单门覆盖用）。gate 名自文件名提取（g1.json→G1、g6a.json→G6a）。 */
const gateOf = (f) => 'G' + f.match(/g([\w-]+)\.json$/)[1];
const args = (mutateOne) => ({
  manifests: Object.fromEntries(Object.keys(GATE_MANIFESTS).map((f, i) => [f, mutateOne ? mutateOne(f, i) : green({ gate: gateOf(f) })])),
  artifactsExists: () => true,
  isAncestor: () => true,
  prodDrift: () => [],
});

test('绿形态全过（六门 pass+skipped 0+commit 祖先+零漂移+artifact 齐）', () => {
  assert.deepEqual(checkGateEvidence(args()), []);
});

test('skipped 非 0 即红（缺证据=不发布）', () => {
  const v = checkGateEvidence(args((f) => (f.endsWith('g2.json') ? green({ gate: 'G2', skipped: 1 }) : green({ gate: gateOf(f) }))));
  assert.equal(v.length, 1);
  assert.match(v[0], /skipped=1（必须 0）/);
});

test('case 非 pass 即红（invariant 全过口径=零 fail case）', () => {
  const v = checkGateEvidence(args((f) => (f.endsWith('g3.json') ? green({ gate: 'G3', cases: [{ id: 'C1', status: 'pass' }, { id: 'C2', status: 'fail' }, { id: 'C3', status: 'skipped' }] }) : green({ gate: gateOf(f) }))));
  assert.equal(v.length, 1);
  assert.match(v[0], /2 case 非 pass（C2, C3）/);
});

test('artifact 缺失即红', () => {
  const manifests = Object.fromEntries(Object.keys(GATE_MANIFESTS).map((f) => [f, green({ gate: gateOf(f), cases: [{ id: 'C1', status: 'pass', artifacts: ['gate-evidence/missing.txt'] }] })]));
  const v = checkGateEvidence({ ...args(), manifests, artifactsExists: () => false });
  assert.equal(v.length, 6);
  assert.match(v[0], /artifact 缺失：gate-evidence\/missing\.txt/);
});

test('invariants 空即红', () => {
  const v = checkGateEvidence(args((f) => (f.endsWith('g4.json') ? green({ gate: 'G4', invariants: [] }) : green({ gate: gateOf(f) }))));
  assert.equal(v.length, 1);
  assert.match(v[0], /invariants 空/);
});

test('commit 非 40-hex / 非祖先 / 生产码漂移 三档红（manifest==最终代码裁定机器化）', () => {
  const mk = (over) => args((f) => (f.endsWith('g5.json') ? green({ gate: 'G5', ...over }) : green({ gate: gateOf(f) })));
  assert.match(checkGateEvidence(mk({ commit: 'fc6a4d68' }))[0], /须 40-hex/);
  const notAncestor = mk({ commit: B40 });
  assert.match(checkGateEvidence({ ...notAncestor, isAncestor: () => false })[0], /不在当前 HEAD 历史上/);
  const drift = mk({});
  assert.match(checkGateEvidence({ ...drift, prodDrift: () => ['apps/api/src/x.ts', 'packages/shared/src/y.ts'] })[0], /生产码漂移 2 文件/);
});

test('清单冻结：六门+四证据文件（卡文 G1-G6a 与 T30b/T31/T33/flake 台账逐字）', () => {
  assert.deepEqual(Object.keys(GATE_MANIFESTS), ['gate-evidence/g1.json', 'gate-evidence/g2.json', 'gate-evidence/g3.json', 'gate-evidence/g4.json', 'gate-evidence/g5.json', 'gate-evidence/g6a.json']);
  assert.deepEqual(EVIDENCE_FILES, ['gate-evidence/t30b-cutover-drill.txt', 'gate-evidence/t31-fault-drill.txt', 'gate-evidence/t33-load-benchmark.txt', 'gate-evidence/registered-flakes.md']);
});

test('decideGateEvidence：空违规 pass；production 违规 fail 阻塞；dev-test/beta 违规 red-honest 放行；非法档 fail 阻塞', () => {
  const empty = decideGateEvidence('production', []);
  assert.equal(empty.verdict, 'pass');
  assert.equal(empty.blocking, false);
  assert.equal(decideGateEvidence('dev-test', []).verdict, 'pass');
  const honest = decideGateEvidence('dev-test', ['x']);
  assert.equal(honest.verdict, 'red-honest');
  assert.equal(honest.blocking, false);
  const beta = decideGateEvidence('beta', ['x']);
  assert.equal(beta.verdict, 'red-honest', 'beta 有违规=red-honest');
  assert.equal(beta.blocking, false, 'beta 不阻塞');
  const fail = decideGateEvidence('production', ['x']);
  assert.equal(fail.verdict, 'fail');
  assert.equal(fail.blocking, true);
  const bogus = decideGateEvidence('bogus-tier', []);
  assert.equal(bogus.verdict, 'fail');
  assert.equal(bogus.blocking, true);
});

test('main() 夹具退出码：violations 非空 dev-test→0；beta→0；production→1；production 无违规→0；非法档→1', () => {
  assert.equal(gateMain({ charter: { trafficTier: 'dev-test' }, violations: ['v'] }), 0);
  assert.equal(gateMain({ charter: { trafficTier: 'beta' }, violations: ['v'] }), 0);
  assert.equal(gateMain({ charter: { trafficTier: 'production' }, violations: ['v'] }), 1);
  assert.equal(gateMain({ charter: { trafficTier: 'production' }, violations: [] }), 0);
  assert.equal(gateMain({ charter: { trafficTier: 'nope' }, violations: [] }), 1);
});

test('main() 不传 charter 依赖时读 charter 文件；退出码随实档与违规组合（不静默当 production）', () => {
  // 不注入 charter ⇒ 必须从 scripts/production-charter.json 读 trafficTier，而不是硬编码缺省档。
  // 断言与实档自洽（不硬钉历史 dev-test 值——改档是显式留痕的独立一笔，硬钉会让改档本身红）：
  // 无违规恒 0；有违规时 dev-test/beta=red-honest 0、production=fail 1。production 档要 0 的前提
  // 是六门零违规（由 check-gate-evidence.mjs 本体在真实仓库上执法，不属于本夹具断言面）。
  const realTier = JSON.parse(readFileSync(path.join(ROOT, 'scripts/production-charter.json'), 'utf8')).trafficTier;
  assert.equal(gateMain({ violations: [] }), 0);
  assert.equal(gateMain({ violations: ['v'] }), realTier === 'production' ? 1 : 0);
});
