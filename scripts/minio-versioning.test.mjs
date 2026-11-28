// scripts/minio-versioning.test.mjs —— Y6 T20 红测（spec §3.7-B / 用例 29 的脚本半边）。
// 五档（全 mock，零网络；--live 档只验失败面=不写证据文件）：
//  ① 六步调用序：recording mock 的 command 构造名序 == 期望序列（多一步/少一步/乱序皆红）；
//  ② capability 闸：GetBucketVersioning 两次都报未开（RustFS 能力门 P1）→ 抛错点名 versioning/RustFS，
//    且**零 PutObject**（不往下走）；
//  ③ 清理：为创建的版本发 DeleteObjects；开跑前是 Unversioned 时补一条 Status='Suspended' 复原
//     （S3 无「回到 Unversioned」API——Suspended 是唯一关闭通道，见脚本头注）；
//  ④ CLI 结构错误：无参 → exit 2 + usage 落 stderr；--live 缺 --out → exit 2；
//  ⑤ --live 不可达端点 → exit 非零 + 清晰消息 + **目标证据文件不存在**（失败不落假证据）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SIX_STEP_NAMES, runSixStepVersioningProbe,
} from './minio-versioning.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'minio-versioning.mjs');

const nameOf = (cmd) => cmd?.constructor?.name ?? '<none>';

/** Recording mock：按构造名应答（可覆写单步响应/抛错），并记录每次 send 的构造名+入参。 */
function makeMockSender({ versioning = 'Enabled', versions = 2, failOn = null, onSend = null } = {}) {
  const calls = [];
  return {
    calls,
    async send(command) {
      const name = nameOf(command);
      calls.push({ name, input: command?.input });
      if (onSend) await onSend(name, command);
      if (failOn === name) throw new Error(`mock injected failure at ${name}`);
      switch (name) {
        case 'GetBucketVersioningCommand':
          return versioning === 'Unversioned' ? {} : { Status: versioning };
        case 'PutBucketVersioningCommand':
          return {};
        case 'PutObjectCommand':
          return { VersionId: `v-${calls.filter((c) => c.name === 'PutObjectCommand').length}` };
        case 'ListObjectVersionsCommand':
          return { Versions: Array.from({ length: versions }, (_, i) => ({ Key: command.input.Prefix + `obj-${i}`, VersionId: `ver-${i}` })) };
        case 'DeleteObjectsCommand':
          return {};
        default:
          return {};
      }
    },
  };
}

test('① 六步调用序：recording mock 观测到的 command 名序 == SIX_STEP_NAMES（多/少/乱序皆红）', async () => {
  assert.deepEqual(SIX_STEP_NAMES, [
    'GetBucketVersioningCommand',
    'PutBucketVersioningCommand',
    'GetBucketVersioningCommand',
    'PutObjectCommand',
    'PutObjectCommand',
    'ListObjectVersionsCommand',
  ], '六步序=spec §3.7-B 原文（探测→启用→复验→首版→次版→枚举版本）');

  const mock = makeMockSender();
  const r = await runSixStepVersioningProbe(mock, { bucket: 'bkt', keyPrefix: 'y6-versioning-probe/test/' });

  // 六步 + 清理（DeleteObjects）在尾——把六步前缀单独对拍，清理面在 ③ 单独断言
  assert.deepEqual(mock.calls.slice(0, 6).map((c) => c.name), SIX_STEP_NAMES, '前六步=固定序');
  assert.deepEqual(r.steps, SIX_STEP_NAMES, '返回的 steps 与观测序同源');
  assert.equal(r.versioningBefore, 'Enabled');
  assert.equal(r.versioningAfter, 'Enabled');
  assert.equal(r.versionsFound, 2);
  assert.equal(r.allStepsObserved, true);
  assert.equal(r.cleanedUp, true);

  // 两次 PutObject 必须同 key + body 不同（否则「第二版本」前提不成立）
  const puts = mock.calls.filter((c) => c.name === 'PutObjectCommand');
  assert.equal(puts.length, 2);
  assert.equal(puts[0].input.Key, puts[1].input.Key, '第二版本写同 key');
  assert.notDeepEqual(puts[0].input.Body, puts[1].input.Body, '两版 body 必须不同');
  // ListObjectVersions 用该 key 前缀（不是全桶扫）
  const list = mock.calls.find((c) => c.name === 'ListObjectVersionsCommand');
  assert.equal(list.input.Prefix, 'y6-versioning-probe/test/');
});

test('② capability 闸：两次 GetBucketVersioning 都 Unversioned → 抛错点名 versioning/RustFS，且零 PutObject', async () => {
  const mock = makeMockSender({ versioning: 'Unversioned' });
  await assert.rejects(
    () => runSixStepVersioningProbe(mock, { bucket: 'bkt', keyPrefix: 'p/' }),
    (err) => {
      assert.match(err.message, /versioning/i, '消息点名 versioning');
      assert.match(err.message, /RustFS/i, '消息点名 RustFS 能力门（P1）');
      return true;
    },
  );
  assert.equal(mock.calls.filter((c) => c.name === 'PutObjectCommand').length, 0, '闸后不写对象');
  assert.equal(mock.calls.filter((c) => c.name === 'ListObjectVersionsCommand').length, 0, '闸后不读版本');
});

test("③ 清理：为创建版本发 DeleteObjects；开跑前 Unversioned → 末尾发 Status='Suspended' 复原", async () => {
  // ③a 开跑前已 Enabled：不清 versioning（只删对象版本）
  const enabled = makeMockSender({ versioning: 'Enabled', versions: 3 });
  const r1 = await runSixStepVersioningProbe(enabled, { bucket: 'bkt', keyPrefix: 'p/' });
  const del1 = enabled.calls.filter((c) => c.name === 'DeleteObjectsCommand');
  assert.equal(del1.length, 1, '恰一次批量删');
  assert.equal(del1[0].input.Delete.Objects.length, 3, '3 个版本全删（非只删现行）');
  for (const o of del1[0].input.Delete.Objects) assert.ok(o.VersionId, '逐 VersionId 删（版本化桶语义）');
  const restores1 = enabled.calls.filter((c) => c.name === 'PutBucketVersioningCommand' && c.input.VersioningConfiguration.Status === 'Suspended');
  assert.equal(restores1.length, 0, '开跑前 Enabled 不得降级');
  assert.equal(r1.cleanedUp, true);

  // ③b 开跑前未开版（但第 3 步复验读 Enabled=刚开通）→ 末尾必须 Suspended 复原
  let first = true;
  const mock = makeMockSender({
    versioning: 'Enabled',
    onSend: async (name) => {
      if (name === 'GetBucketVersioningCommand') { if (first) first = false; }
    },
  });
  // 用 versioningBefore 显式注入「开跑前=Unversioned」形态（mock 的应答只覆盖运行中观测）
  const r2 = await runSixStepVersioningProbe(mock, { bucket: 'bkt', keyPrefix: 'p/', versioningBefore: 'Unversioned' });
  const restores2 = mock.calls.filter((c) => c.name === 'PutBucketVersioningCommand' && c.input.VersioningConfiguration.Status === 'Suspended');
  assert.equal(restores2.length, 1, '开跑前 Unversioned ⇒ 末尾 Suspended 复原（S3 无 Unversioned 回退 API）');
  assert.equal(r2.versioningBefore, 'Unversioned');
  assert.equal(r2.cleanedUp, true);
});

test('④ CLI：无参数 → exit 2 + usage 落 stderr；--live 缺 --out → exit 2', () => {
  const noArgs = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(noArgs.status, 2, `无参数必须 exit 2（stderr=${noArgs.stderr}）`);
  assert.match(noArgs.stderr, /usage/i);
  assert.match(noArgs.stderr, /--live/);

  const liveNoOut = spawnSync(process.execPath, [SCRIPT, '--live'], { encoding: 'utf8' });
  assert.equal(liveNoOut.status, 2, `--live 缺 --out 必须 exit 2（stderr=${liveNoOut.stderr}）`);
  assert.match(liveNoOut.stderr, /--out/);
});

test('⑤ --live 不可达端点 → exit 非零 + 清晰消息 + 不写证据文件（失败不落假证据）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minio-versioning-'));
  const outFile = path.join(dir, 'evidence.json');
  try {
    const r = spawnSync(process.execPath, [SCRIPT, '--live', '--out', outFile, '--endpoint', 'http://127.0.0.1:1'], {
      encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, MINIO_ACCESS_KEY: 'probe-access', MINIO_SECRET_KEY: 'probe-secret', MINIO_BUCKET: 'probe-bucket' },
    });
    assert.notEqual(r.status, 0, `不可达端点必须非零退出（stderr=${r.stderr}）`);
    assert.match(String(r.stderr), /minio-versioning/i, '错误消息带脚本名');
    assert.equal(fs.existsSync(outFile), false, '失败时证据文件必须不存在（禁假证据）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
