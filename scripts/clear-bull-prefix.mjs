#!/usr/bin/env node
// Y7：事故恢复清 BullMQ 键——循环 SCAN MATCH bull:*，每批 DEL，直到一整轮为空；最后再扫一次断言 0。
// 禁止整库清空（同一 REDIS_URL 上还有认证键）；禁按 queue.constants 点名（team/storyboard 队列不在其中）。
// REDIS_URL 自己找：环境已有就用它；没有则读 apps/api/.env 的 REDIS_URL= 行（不打印口令——
// 事故第 9 步是 systemctl stop 之后手工执行，systemd 的环境注入不在）。
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function parseRedisUrl(raw) {
  const u = new URL(raw);
  const db = u.pathname && u.pathname !== '/' ? Number(u.pathname.slice(1)) : 0;
  return {
    host: u.hostname || '127.0.0.1',
    port: Number(u.port || 6379),
    db: Number.isInteger(db) ? db : 0,
    password: u.password ? decodeURIComponent(u.password) : null,
  };
}

/** 抹掉 URL 的 userinfo（口令）——报错路径只打脱敏串，绝不输出原文。
 *  有 @ 时贪婪匹配到最后一个 @（口令可能含裸 @）；无 @ 时遮蔽 // 之后全部（畸形串也可能含口令）。 */
export const redact = (s) => String(s).replace(/\/\/.*@/, '//***@').replace(/^((?:[a-z+]+:)?\/\/)[^@]*$/, '$1***');

/** 环境已有用环境；没有则读 apps/api/.env 的 REDIS_URL= 行（只把值放进进程环境，不打印）。
 *  两处都没有返回 { error }——CLI 按此退出 2。deps 可注入（env/readEnvFile），测试不碰真文件。
 *  注意 ?? 的优先级低于调用：必须先决定函数再调用——`readEnvFile ?? (() => {...})()` 在传入
 *  注入函数时会把函数本身当成返回值，测试夹具必红。 */
function readRedisUrlFromApiEnv() {
  const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/api/.env');
  let text; try { text = readFileSync(envPath, 'utf8'); } catch { return null; }
  return text.split('\n').map((l) => l.trim()).find((l) => l.startsWith('REDIS_URL=')) ?? null;
}

export function resolveRedisUrl({ env = process.env, readEnvFile } = {}) {
  const read = readEnvFile ?? readRedisUrlFromApiEnv;
  // 注入夹具给的是整行（REDIS_URL=...），默认读文件也是整行——规范化只在这一处做。
  const normalize = (v) => (v == null ? '' : String(v).replace(/^REDIS_URL=/, '').trim().replace(/^"|"$/g, ''));
  const fromEnv = normalize(env.REDIS_URL);
  const raw = fromEnv || normalize(read()) || null;
  if (!raw) return { error: 'no-redis-url' };
  return { raw };
}

/** 循环到一整轮 SCAN 结果为空。scan(cursor)→{cursor,keys}；del(keys)→删除数。返回总删除数。
 *  末次复查也走「游标走回 0 的一整轮」——空页且 cursor 非 0 时后面还有键；复查只读，绝不删。 */
export async function clearBullPrefix({ scan, del, log = () => {} }) {
  let total = 0;
  for (;;) {
    let cursor = '0';
    let roundKeys = 0;
    do {
      const { cursor: next, keys } = await scan(cursor);
      cursor = next;
      roundKeys += keys.length;
      if (keys.length) total += await del(keys);
    } while (cursor !== '0');
    log(`scan round: ${roundKeys} keys, total deleted ${total}`);
    if (roundKeys === 0) break;
  }
  let cursor = '0';
  do {
    const page = await scan(cursor);
    if (page.keys.length !== 0) throw new Error(`bull:* 仍有 ${page.keys.length} 键（清零失败）`);
    cursor = page.cursor;
  } while (cursor !== '0');
  return total;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const resolved = resolveRedisUrl();
  if (resolved.error) { console.error('缺 REDIS_URL（环境与 apps/api/.env 都没有）'); process.exit(2); }
  let parsed;
  try { parsed = parseRedisUrl(resolved.raw); }
  catch { console.error('clear-bull-prefix: REDIS_URL 不可解析（不回显原文——可能含口令）'); process.exit(2); }
  const { host, port, db, password } = parsed;
  const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/api/package.json'));
  const { default: Redis } = require('ioredis');          // 锚 apps/api 依赖（root 无 ioredis）
  const redis = new Redis({ host, port, db, ...(password ? { password } : {}) });
  redis.on('error', (e) => { console.error(`redis error: ${redact(e.message)}`); process.exitCode = 2; });
  clearBullPrefix({
    scan: async (cursor) => {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'bull:*', 'COUNT', 500);
      return { cursor: next, keys };
    },
    del: async (keys) => redis.del(...keys),
    log: (m) => console.log(m),
  }).then((n) => { console.log(`clear-bull-prefix: 删除 ${n} 键，bull:* = 0`); redis.quit(); })
    .catch((e) => { console.error(`clear-bull-prefix FAIL: ${redact(e.message)}`); process.exitCode = 1; redis.quit(); });
}
