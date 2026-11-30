// Y0a-1：dist 内禁 test-utils（廉价保险——故障注入已不入 src 生产面；防未来误放）
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Y7：只认不以 -- 开头的位置参数——verify 链的调用是 `--require-dist`（verify-manifest.mjs），
// 把 argv[2] 直读成路径会把旗标解析成不存在的目录、按「dist 未构建」退出 1，pnpm verify 必红。
const positional = process.argv.slice(2).find((a) => !a.startsWith('--'));
const dist = positional
  ? path.resolve(positional)
  : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'api', 'dist');
const distDrill = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'api', 'dist-drill');   // R1'：drill 独立输出根同扫（tsconfig.drill exclude 已剔 test-utils/spec——扫描=防 include 泄漏回潮）
let distBuilt = existsSync(dist);
if (!distBuilt) {
  // T-prep fail-open 修复：verify 链传 --require-dist（dist 缺失即红——链上 nest build 同档先行构建，
  // 缺失=异常非未构建；无旗标保留 SKIP 0 供独立快检）。
  if (process.argv.includes('--require-dist')) { console.error('FAIL: dist not built（--require-dist）'); process.exit(1); }
  console.log('SKIP: dist not built');
}
const bad = [];
function walk(d) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(path.join(d, e.name));
    // 路径段相等匹配（防祖先路径含 test-utils 子串的检出目录误报）覆盖 mock-repo/db-fixtures/poll-until
    // 等无魔法串文件名单独泄漏；文件名匹配兜底文件名本身含魔法串的形态
    else if (d.split(path.sep).includes('test-utils') || e.name.includes('test-utils') || e.name.includes('failing-repo') || e.name.includes('dual-client')) bad.push(path.join(d, e.name));
  }
}
if (distBuilt) walk(dist);
// Y7：带位置参数（--bits-src 目标目录）=只扫该目录——不上传 drill 产物；无位置参数行为不变。
if (!positional && existsSync(distDrill)) walk(distDrill);   // drill 产物随 drill 编译时序出现——缺失时静默跳过（CI drill 步先编译）
if (bad.length) { console.error('FAIL: test-utils leaked into dist:\n' + bad.join('\n')); process.exit(1); }
if (distBuilt) console.log('OK: no test-utils in dist');
