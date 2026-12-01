import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRedisUrl, resolveRedisUrl, clearBullPrefix, redact } from './clear-bull-prefix.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('parseRedisUrl：库号/口令/缺省', () => {
  assert.deepEqual(parseRedisUrl('redis://localhost:6379/0'), { host: 'localhost', port: 6379, db: 0, password: null });
  assert.deepEqual(parseRedisUrl('redis://:s3cret@127.0.0.1:6380/3'), { host: '127.0.0.1', port: 6380, db: 3, password: 's3cret' });
  assert.equal(parseRedisUrl('redis://127.0.0.1:6379').db, 0, '无库号落 0');
  assert.equal(parseRedisUrl('redis://127.0.0.1:6379').password, null, '无口令=null（不设空串 auth）');
  assert.equal(parseRedisUrl('redis://h:6379/abc').db, 0, '非数字库号落 0（不传 NaN 给 ioredis）');
});

test('parseRedisUrl：畸形 URL 抛错；redact 抹掉 userinfo 隐匿口令', () => {
  assert.throws(() => parseRedisUrl('redis://:s3cret@127.0.0.1:notaport/0'));
  const masked = redact('redis://:s3cret@h:1/0');
  assert.ok(!masked.includes('s3cret'), `redact 后不得含口令，实得 ${masked}`);
  assert.match(masked, /\/\/\*\*\*@/, 'userinfo 应被 *** 替换');
});

test('CLI：畸形 REDIS_URL 时 exit 2 且 stderr/stdout 均不含口令', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/clear-bull-prefix.mjs')], {
    env: { ...process.env, REDIS_URL: 'redis://:s3cret@127.0.0.1:notaport/0' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 2, `exit 应为 2，实得 ${r.status}；stderr=${r.stderr}`);
  assert.ok(!r.stderr.includes('s3cret'), `stderr 泄漏口令：${r.stderr}`);
  assert.ok(!r.stdout.includes('s3cret'), `stdout 泄漏口令：${r.stdout}`);
});

test('redact：无 @ 的畸形 URL（//之后全遮蔽）仍不含口令', () => {
  const masked = redact('redis://:s3cret');
  assert.ok(!masked.includes('s3cret'), `redact 后不得含口令，实得 ${masked}`);
});

test('redact：口令含裸 @ 时按最后一个 @ 切分，前半段（含 myP）与 ssw0rd 都不外露', () => {
  const masked = redact('redis://:myP@ssw0rd!@127.0.0.1:notaport/0');
  assert.ok(!masked.includes('ssw0rd'), `不得含 ssw0rd，实得 ${masked}`);
  assert.ok(!masked.includes('myP'), `不得含 myP，实得 ${masked}`);
});

test('CLI：无 @ 畸形 URL（redis://:s3cret）exit 2 且不泄漏口令', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/clear-bull-prefix.mjs')], {
    env: { ...process.env, REDIS_URL: 'redis://:s3cret' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 2, `exit 应为 2，实得 ${r.status}；stderr=${r.stderr}`);
  assert.ok(!r.stderr.includes('s3cret'), `stderr 泄漏口令：${r.stderr}`);
  assert.ok(!r.stdout.includes('s3cret'), `stdout 泄漏口令：${r.stdout}`);
});

test('CLI：口令含裸 @ 的畸形 URL exit 2 且不泄漏 ssw0rd', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/clear-bull-prefix.mjs')], {
    env: { ...process.env, REDIS_URL: 'redis://:myP@ssw0rd!@127.0.0.1:notaport/0' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 2, `exit 应为 2，实得 ${r.status}；stderr=${r.stderr}`);
  assert.ok(!r.stderr.includes('ssw0rd'), `stderr 泄漏口令：${r.stderr}`);
  assert.ok(!r.stdout.includes('ssw0rd'), `stdout 泄漏口令：${r.stdout}`);
});

test('clearBullPrefix：循环直到一整轮 SCAN 为空；末次复查也走完整轮，最后断言 0', async () => {
  const pages = [
    { cursor: '7', keys: ['bull:a', 'bull:b'] },
    { cursor: '0', keys: ['bull:c'] },
    { cursor: '0', keys: [] },   // 第二轮从头扫：一整轮空 ⇒ 清空循环停
    { cursor: '0', keys: [] },   // 末次复查的一整轮：空页且 cursor=0 ⇒ 0
  ];
  let page = 0;
  const deleted = [];
  const calls = [];
  const n = await clearBullPrefix({
    scan: async (cursor) => { calls.push(cursor); return pages[page++] ?? { cursor: '0', keys: [] }; },
    del: async (keys) => { deleted.push(...keys); return keys.length; },
  });
  assert.deepEqual(deleted, ['bull:a', 'bull:b', 'bull:c']);
  assert.equal(n, 3);
  assert.deepEqual(calls, ['0', '7', '0', '0']);   // 首轮 0→7→0；清空轮 0；末次复查 0
  assert.equal(page, 4);                            // 末次复查取走了第 4 页
});

test('clearBullPrefix：末次复查时游标非 0 的空页要继续走完一整轮，仍在即有键就抛', async () => {
  // 只测「一整轮」语义本身：构造一次清空轮返回空、但末次复查首叶 cursor 非 0 且后续有键。
  const pages = [
    { cursor: '0', keys: [] },              // 清空轮：一整轮空
    { cursor: '9', keys: [] },              // 末次复查第 1 叶：空页但 cursor≠0
    { cursor: '0', keys: ['bull:late'] },   // 末次复查第 2 叶：仍有键
  ];
  let page = 0;
  let delCalls = 0;
  await assert.rejects(() => clearBullPrefix({
    scan: async () => pages[page++] ?? { cursor: '0', keys: [] },
    del: async (keys) => { delCalls += 1; return keys.length; },
  }), /bull:\* 仍有 1 键/);
  assert.equal(delCalls, 0, '末次复查不得删除');
});

test('脚本源不含 flush，且只按前缀 scan', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/clear-bull-prefix.mjs'), 'utf8');
  assert.ok(!/flushdb|flushall/i.test(src), '禁任何 flush');
  assert.match(src, /scan\(/, '必须用 SCAN');
  assert.match(src, /MATCH.*bull:/, '必须按 bull 前缀 MATCH');
});

// 2026-12-01 本机 dev Redis 误清事故（137 个 bull:* 键、dump.rdb 已成空快照、无 AOF）：
// 该禁令此前只在被 .gitignore 忽略的 .superpowers 台账里，仓库文档接不住——下个会话照抄 runbook 就会再犯。
// 三处仓库文档必须同时写明「只许单测夹具或临时端口 ≥16399」，且必须是 unit inactive 之外的另一道互斥。
test('仓库文档红线：禁对 localhost:6379 / 真实 Redis 跑 clear-bull-prefix，只许夹具或临时端口 ≥16399', () => {
  const docs = {
    'docs/superpowers/full-stack-backup.md': readFileSync(path.join(ROOT, 'docs/superpowers/full-stack-backup.md'), 'utf8'),
    'docs/superpowers/collab-ops-runbook.md': readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8'),
    'docs/superpowers/specs/2026-11-30-y7-pre-launch-ops-design.md': readFileSync(path.join(ROOT, 'docs/superpowers/specs/2026-11-30-y7-pre-launch-ops-design.md'), 'utf8'),
  };
  for (const [name, doc] of Object.entries(docs)) {
    assert.match(doc, /16399/, `${name} 必须写明临时端口下界 16399`);
    assert.match(doc, /localhost:6379/, `${name} 必须点名 localhost:6379 这一具体误清目标`);
    assert.match(doc, /真实 Redis|任何真实实例/, `${name} 必须把禁令范围写到「任何真实 Redis 实例」而不是只点名 localhost`);
    assert.match(doc, /单测夹具|单元测试夹具/, `${name} 必须写明唯一合法执行面是单测夹具`);
  }
});

test('resolveRedisUrl：环境已有用环境；环境没有读 apps/api/.env；两处都没有报错——不打印口令', () => {
  const line = 'REDIS_URL=redis://:s3cret@127.0.0.1:6379/2';
  const envOnly = resolveRedisUrl({ env: { REDIS_URL: 'redis://h:6379/1' }, readEnvFile: () => { throw new Error('不应读文件'); } });
  assert.equal(envOnly.raw, 'redis://h:6379/1', '环境已有就不读文件');
  const fileOnly = resolveRedisUrl({ env: {}, readEnvFile: () => line });
  assert.equal(fileOnly.raw, 'redis://:s3cret@127.0.0.1:6379/2', '环境缺则读 .env 的 REDIS_URL 行');
  assert.equal(resolveRedisUrl({ env: {}, readEnvFile: () => null }).error, 'no-redis-url', '两处都没有=报错（CLI 按此退出 2）');
});

test('resolveRedisUrl：规范化后为空视同没有（空白环境值回退文件；空值行=报错）', () => {
  assert.equal(resolveRedisUrl({ env: { REDIS_URL: '  ' }, readEnvFile: () => 'REDIS_URL=' }).error, 'no-redis-url', '空白环境值与空值行都不算有 URL');
  assert.equal(resolveRedisUrl({ env: { REDIS_URL: '  ' }, readEnvFile: () => 'REDIS_URL=redis://h:6379/1' }).raw, 'redis://h:6379/1', '空白环境值回退文件');
});
