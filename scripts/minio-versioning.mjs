#!/usr/bin/env node
// scripts/minio-versioning.mjs —— Y6 T20（spec §3.7-B / 用例 29）：对象存储版本化能力六步探针。
//
// 用途：证明「版本化桶上的旧版本可枚举」这一恢复前提（RustFS 能力门 P1——不成立则 CI 只留 mock）。
// 六步调用序（**固定序，不可增删**——runSixStepVersioningProbe 单函数承载，mock 逐名对拍）：
//   ① GetBucketVersioning   读当前状态（Enabled/Suspended/Unversioned）
//   ② PutBucketVersioning   Status=Enabled（幂等开启）
//   ③ GetBucketVersioning   复验必须是 Enabled——仍报未开=`versioning` 能力缺失（RustFS P1 门）⇒ 抛
//   ④ PutObject             同 key 的第一版
//   ⑤ PutObject             同 key 的第二版（body 不同）
//   ⑥ ListObjectVersions    按该 key 前缀枚举 ≥2 个版本
// 清理（best-effort，非六步之内）：为枚举到的版本发 DeleteObjects（逐 VersionId——版本化桶只删现行会
// 留旧版本=假清洁）；开跑前**非 Enabled** 时补一条 PutBucketVersioning Status='Suspended' 复原原状态。
// **S3 无「回到 Unversioned」API**——Suspended 是唯一关闭版本化的通道（开启后桶即永久保留版本语义），
// 故复原面=Suspended 并在此如实记录。
//
// 形态：export 纯 helper 供 node:test 导入；isMain 才跑 CLI。`--live` 才触网（默认零网络）。
// 连接参数只从 apps/api/.env 读（--live 时；MINIO_ENDPOINT/ACCESS_KEY/SECRET_KEY/BUCKET），
// 解析口径与 scripts/collab-renumber-layer.mjs loadDatabaseUrl 同款（剥可选引号）。
// 证据纪律：`--live --out <path>` 时**仅当六步全过且清理成功**才写 JSON 证据；任何失败 exit 非零且
// **不写文件**（失败不落假证据——出口⑤的判据是文件存在且内容成立）。
// 退出码：0=成功（或非 live 的纯 helper 导入）；1=运行失败（含端点不可达/能力门不成立/清理失败）；
// 2=结构性错误（缺参/未知参数——usage 落 stderr）。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 六步调用序（单源——mock 断言与返回载荷同引本常量）。 */
export const SIX_STEP_NAMES = [
  'GetBucketVersioningCommand',
  'PutBucketVersioningCommand',
  'GetBucketVersioningCommand',
  'PutObjectCommand',
  'PutObjectCommand',
  'ListObjectVersionsCommand',
];

const nameOf = (cmd) => cmd?.constructor?.name ?? '<none>';

/** GetBucketVersioning 应答 → 三值状态（S3 对未开启版本化的桶返回空对象即 {}）。 */
function versioningStatusOf(res) {
  const s = res?.Status;
  return s === 'Enabled' || s === 'Suspended' ? s : 'Unversioned';
}

/**
 * 六步版本化探针（sender={send(command)}——生产=S3Client，测试=recording mock）。
 * opts: { bucket, keyPrefix, versioningBefore? }（versioningBefore 仅测试注入「开跑前真值」）。
 * 返回 { steps, versioningBefore, versioningAfter, versionsFound, cleanedUp, cleanupError? }。
 * 能力门（第③步）不成立直接 throw（消息点名 versioning 与 RustFS）——不写对象、不枚举版本。
 */
export async function runSixStepVersioningProbe(sender, opts) {
  const { bucket, keyPrefix } = opts;
  if (!bucket || !keyPrefix) throw new Error('runSixStepVersioningProbe 需要 bucket 与 keyPrefix');
  const s3 = sdkOf();
  const now = () => new Date().toISOString();
  const steps = [];
  /** 发一条命令并登记其构造名（steps=实际发送序，非期望序的自我复述）。 */
  const send = async (command) => {
    steps.push(nameOf(command));
    return sender.send(command);
  };

  // ① 读当前状态
  const first = await send(new s3.GetBucketVersioningCommand({ Bucket: bucket }));
  const versioningBefore = opts.versioningBefore ?? versioningStatusOf(first);

  // ② 幂等开启
  await send(new s3.PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }));

  // ③ 复验：必须真的 Enabled（RustFS 能力门 P1——报空/Suspended 都算不成立）
  const verify = await send(new s3.GetBucketVersioningCommand({ Bucket: bucket }));
  const versioningAfter = versioningStatusOf(verify);
  if (versioningAfter !== 'Enabled') {
    throw new Error(
      `versioning 能力门不成立：开启后 GetBucketVersioning 仍报 ${versioningAfter}（期望 Enabled）——`
      + 'RustFS 版本化支持未验（spec P1），降级=CI 只留 mock；禁止以该桶继续恢复演练',
    );
  }

  // ④⑤ 同 key 两版（body 不同——第二版本的前提）
  const key = `${keyPrefix}object`;
  await send(new s3.PutObjectCommand({ Bucket: bucket, Key: key, Body: `first-version-${now()}` }));
  await send(new s3.PutObjectCommand({ Bucket: bucket, Key: key, Body: `second-version-${now()}-${randomUUID()}` }));

  // ⑥ 枚举该前缀版本（≥2 才证明旧版本可枚举）
  const listed = await send(new s3.ListObjectVersionsCommand({ Bucket: bucket, Prefix: keyPrefix, MaxKeys: 1000 }));
  const versions = (listed?.Versions ?? []).filter((v) => typeof v?.VersionId === 'string' && v.VersionId.length > 0);
  if (versions.length < 2) {
    throw new Error(`ListObjectVersions 只见到 ${versions.length} 个版本（期望 ≥2）——第二版本未被版本化承载（能力门不成立）`);
  }

  // 清理（best-effort）：逐版本删 + 复原原版本化状态
  let cleanedUp = true;
  let cleanupError;
  const cleanupActions = [];
  try {
    if (versions.length > 0) {
      await sender.send(new s3.DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: versions.map((v) => ({ Key: v.Key, VersionId: v.VersionId })), Quiet: true },
      }));
      cleanupActions.push(`DeleteObjects(${versions.length} versions)`);
    }
    // S3 无回到 Unversioned 的 API：开跑前非 Enabled ⇒ Suspended 复原（文档化口径）
    if (versioningBefore !== 'Enabled') {
      await sender.send(new s3.PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Suspended' } }));
      cleanupActions.push('PutBucketVersioning(Suspended)');
    }
  } catch (e) {
    cleanedUp = false;
    cleanupError = e?.message ?? String(e);
  }

  return {
    steps,
    versioningBefore,
    versioningAfter,
    versionsFound: versions.length,
    cleanedUp,
    cleanupActions,
    ...(cleanupError ? { cleanupError } : {}),
    allStepsObserved: steps.length === SIX_STEP_NAMES.length && steps.every((n, i) => n === SIX_STEP_NAMES[i]),
  };
}

// ── SDK 懒加载（mock 档零依赖；live 档经 apps/api 的依赖树解析——根 package.json 无该依赖） ──
let cachedSdk = null;
function sdkOf() {
  if (cachedSdk) return cachedSdk;
  const apiRequire = createRequire(path.join(ROOT, 'apps/api/package.json'));
  const m = apiRequire('@aws-sdk/client-s3');
  cachedSdk = {
    S3Client: m.S3Client,
    GetBucketVersioningCommand: m.GetBucketVersioningCommand,
    PutBucketVersioningCommand: m.PutBucketVersioningCommand,
    PutObjectCommand: m.PutObjectCommand,
    ListObjectVersionsCommand: m.ListObjectVersionsCommand,
    DeleteObjectsCommand: m.DeleteObjectsCommand,
    HeadBucketCommand: m.HeadBucketCommand,
    CreateBucketCommand: m.CreateBucketCommand,
  };
  return cachedSdk;
}

/** apps/api/.env 读数（剥引号口径=scripts/collab-renumber-layer.mjs loadDatabaseUrl 同款）。 */
function loadEnvFile() {
  let raw = '';
  try { raw = fs.readFileSync(path.join(ROOT, 'apps/api/.env'), 'utf8'); } catch { return {}; }
  const env = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*"?([^"\r\n]*)"?\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

const USAGE = 'usage: node scripts/minio-versioning.mjs --live --out <path> [--endpoint <url>] [--bucket <name>]\n'
  + '  --live       触网（连接参数取 apps/api/.env 的 MINIO_*；默认不触网）\n'
  + '  --out        证据 JSON 落盘路径（仅六步全过且清理成功才写）\n'
  + '  --endpoint   覆盖 MINIO_ENDPOINT（探针/演练用）\n'
  + '  --bucket     覆盖 MINIO_BUCKET';

function parseArgs(argv) {
  const out = { live: false, out: null, endpoint: null, bucket: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--live') out.live = true;
    else if (a === '--out') out.out = argv[++i] ?? null;
    else if (a === '--endpoint') out.endpoint = argv[++i] ?? null;
    else if (a === '--bucket') out.bucket = argv[++i] ?? null;
    else return { error: `未知参数 ${a}` };
  }
  if (!out.live) return { error: '本脚本只在 --live 模式运行（纯 helper 面由 node:test 导入）' };
  if (!out.out) return { error: '--live 需要 --out <证据路径>' };
  return out;
}

/** endpoint 去凭据（证据文件不得含凭据）。 */
function publicEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return endpoint;
  }
}

/** 桶前置（NoSuchBucket ⇒ CreateBucket）：属 setup，不是第七步——setupActions 单独记账。 */
async function ensureBucket(client, s3, bucket, setupActions) {
  try {
    await client.send(new s3.HeadBucketCommand({ Bucket: bucket }));
  } catch (e) {
    const code = e?.name ?? '';
    const status = e?.$metadata?.httpStatusCode;
    if (code === 'NotFound' || code === 'NoSuchBucket' || status === 404) {
      await client.send(new s3.CreateBucketCommand({ Bucket: bucket }));
      setupActions.push(`CreateBucket(${bucket})`);
      return;
    }
    throw e;
  }
}

function writeEvidence(outPath, evidence) {
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(path.resolve(outPath), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(`minio-versioning: ${args.error}\n${USAGE}`);
    process.exit(2);
  }
  const fileEnv = loadEnvFile();
  const env = {
    endpoint: args.endpoint ?? process.env.MINIO_ENDPOINT ?? fileEnv.MINIO_ENDPOINT ?? null,
    accessKey: process.env.MINIO_ACCESS_KEY ?? fileEnv.MINIO_ACCESS_KEY ?? null,
    secretKey: process.env.MINIO_SECRET_KEY ?? fileEnv.MINIO_SECRET_KEY ?? null,
    bucket: args.bucket ?? process.env.MINIO_BUCKET ?? fileEnv.MINIO_BUCKET ?? null,
  };
  if (!env.endpoint || !env.accessKey || !env.secretKey || !env.bucket) {
    console.error('minio-versioning: 连接参数缺失（需 MINIO_ENDPOINT/MINIO_ACCESS_KEY/MINIO_SECRET_KEY/MINIO_BUCKET——env 或 apps/api/.env）');
    process.exit(1);
  }
  const s3 = sdkOf();
  const client = new s3.S3Client({
    endpoint: env.endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    maxAttempts: 1,   // 探针不重试：失败要快（不可达端点立即非零退出）
    credentials: { accessKeyId: env.accessKey, secretAccessKey: env.secretKey },
  });
  (async () => {
    const setupActions = [];
    await ensureBucket(client, s3, env.bucket, setupActions);
    const keyPrefix = `y6-versioning-probe/${randomUUID()}/`;
    const result = await runSixStepVersioningProbe(client, { bucket: env.bucket, keyPrefix });
    if (!result.allStepsObserved) throw new Error(`六步序不完整：${JSON.stringify(result.steps)}`);
    if (!result.cleanedUp) throw new Error(`清理失败（不得落假证据）：${result.cleanupError ?? 'unknown'}`);
    const evidence = {
      generatedAt: new Date().toISOString(),
      endpoint: publicEndpoint(env.endpoint),
      bucket: env.bucket,
      versioningBefore: result.versioningBefore,
      versioningAfter: result.versioningAfter,
      steps: result.steps,
      versionsFound: result.versionsFound,
      allStepsObserved: result.allStepsObserved,
      cleanup: true,
      cleanupActions: result.cleanupActions,
      setupActions,
    };
    writeEvidence(args.out, evidence);
    console.log(JSON.stringify(evidence, null, 2));
  })().catch((e) => {
    console.error(`minio-versioning: FAIL ${e?.message ?? e}`);
    process.exit(1);
  });
}
