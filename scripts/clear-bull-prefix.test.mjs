import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRedisUrl, resolveRedisUrl, clearBullPrefix } from './clear-bull-prefix.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('parseRedisUrl：库号/口令/缺省', () => {
  assert.deepEqual(parseRedisUrl('redis://localhost:6379/0'), { host: 'localhost', port: 6379, db: 0, password: null });
  assert.deepEqual(parseRedisUrl('redis://:s3cret@127.0.0.1:6380/3'), { host: '127.0.0.1', port: 6380, db: 3, password: 's3cret' });
  assert.equal(parseRedisUrl('redis://127.0.0.1:6379').db, 0, '无库号落 0');
  assert.equal(parseRedisUrl('redis://127.0.0.1:6379').password, null, '无口令=null（不设空串 auth）');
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
    prefix: 'bull:',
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
    prefix: 'bull:',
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

test('resolveRedisUrl：环境已有用环境；环境没有读 apps/api/.env；两处都没有报错——不打印口令', () => {
  const line = 'REDIS_URL=redis://:s3cret@127.0.0.1:6379/2';
  const envOnly = resolveRedisUrl({ env: { REDIS_URL: 'redis://h:6379/1' }, readEnvFile: () => { throw new Error('不应读文件'); } });
  assert.equal(envOnly.raw, 'redis://h:6379/1', '环境已有就不读文件');
  const fileOnly = resolveRedisUrl({ env: {}, readEnvFile: () => line });
  assert.equal(fileOnly.raw, 'redis://:s3cret@127.0.0.1:6379/2', '环境缺则读 .env 的 REDIS_URL 行');
  assert.equal(resolveRedisUrl({ env: {}, readEnvFile: () => null }).error, 'no-redis-url', '两处都没有=报错（CLI 按此退出 2）');
});
