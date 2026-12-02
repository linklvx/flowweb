import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SH = readFileSync(path.join(ROOT, 'deploy.sh'), 'utf8');

// R12：与 check-ecosystem.extractBashFunction 同语义——配平计数前剔除整行注释与行尾 # 注释，
// 防函数体内含花括号的注释把深度算歪（提取器本身也这么做）。
function fnBody(name) {
  const start = SH.indexOf(`${name}()`);
  assert.ok(start >= 0, `${name} 必须存在`);
  const brace = SH.indexOf('{', start);
  const lineStart = SH.lastIndexOf('\n', brace) + 1;
  let depth = 0;
  const body = [];
  for (const line of SH.slice(lineStart).split('\n')) {
    body.push(line);
    const code = line.replace(/(^\s*#.*$)|(\s#.*$)/, '');
    for (const ch of code) { if (ch === '{') depth++; else if (ch === '}') depth--; }
    if (depth === 0) return body.join('\n');
  }
  throw new Error(`${name} 函数体未闭合`);
}

test('bits-only 函数体不含 migrate/pm2/cutover/deploy_web 调用/ecosystem 上传/scripts tar，且换目录只有正向三步', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(!body.includes('migrate deploy'), '体内不得出现 migrate deploy');
  assert.ok(!body.includes('startOrReload'), '体内不得出现 pm2 startOrReload');
  assert.ok(!body.includes('cutover_api'), '体内不得调用 cutover_api');
  assert.ok(!/\bdeploy_web\b/.test(body), '体内不得调用 deploy_web（它从脚本所在仓构建——集合不一致时会变成旧 API 配新 web）');
  assert.ok(!body.includes('ecosystem.config.cjs'), '不得上传 ecosystem.config.cjs（旧 revision 会把 nice 带回去）');
  assert.ok(!/-C\s+\S*scripts\b/.test(body), '体内不得 tar scripts/（旧修订会冲掉 clear-bull-prefix.mjs）');
  for (const d of ['dist', 'prisma', 'src']) assert.ok(!body.includes(`mv ${d}.prev ${d}`), `发布方向不得把 ${d}.prev 搬回（那是回滚形态）`);
  assert.ok(body.includes('rm -rf dist.prev') && body.includes('mv dist.next dist'), '正向三步在体内');
  assert.ok(body.includes('[ ! -d dist ] || mv dist dist.prev; mv dist.next dist'), '三步用分号配 set -e，不收成 && 链');
  assert.ok(body.includes('ActiveState'), '远端先验 unit inactive');
  assert.ok(body.includes('df --output=pcent'), '上传前磁盘水位');
  assert.ok(body.includes('dist.next') && body.includes('prisma.next') && body.includes('src.next'), '只上传到 .next');
  // I2-3/I2-9：换目录那条 ssh 行必须是带 set -e 的独立语句，且 dist/prisma/src/shared 四句都在同一行内。
  const swapLine = body.split('\n').find((l) => l.includes('set -e; cd $REMOTE_DIR/apps/api;'));
  assert.ok(swapLine, '四目录换目录 ssh 必须带 "set -e; cd $REMOTE_DIR/apps/api;" 前缀');
  assert.ok(swapLine.includes('mv dist.next dist') && swapLine.includes('mv prisma.next prisma') && swapLine.includes('mv src.next src'),
    '换目录行必须同时换 dist/prisma/src 与 shared dist（删任一句即红——上传到 .next 不算）');
  assert.equal(swapLine.split('mv dist.next dist').length - 1, 2, 'dist.next→dist 出现 2 次（apps/api + packages/shared）');
});

test('bits-only 产物源=--bits-src：git -C 取 SHA、check-no-testutils 带路径参数、lockfile sha 读 BITS_SRC', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(body.includes('BITS_SRC'), '必须有 BITS_SRC（deploy.sh:16 的 cd 会把相对路径钉在脚本所在仓）');
  assert.ok(body.includes('git -C "$BITS_SRC"'), 'build-info 的 git 用 git -C "$BITS_SRC" rev-parse --short HEAD');
  assert.ok(body.includes('check-no-testutils-in-dist.mjs --require-dist "$BITS_SRC/apps/api/dist"'), 'check-no-testutils 必须扫 $BITS_SRC 的 dist（脚本缺省只扫自己的仓）——旗标被位置参数解析丢掉，路径仍命中');
  const shaLocal = body.indexOf('sha256sum "$BITS_SRC/pnpm-lock.yaml"');
  assert.ok(shaLocal >= 0, 'lockfile sha 读 $BITS_SRC 的 pnpm-lock.yaml');
  assert.ok(!body.includes("sha256sum pnpm-lock.yaml |"), '不得用脚本所在仓的 lockfile 算 sha（cd 锚）');
  assert.ok(body.includes('"$BITS_SRC/apps/web/dist"'), 'web 产物从 $BITS_SRC 取');
  assert.ok(body.includes('"$BITS_SRC/package.json"'), '清单文件从 $BITS_SRC 取');
});

test('bits-only 上传前先 ssh 只读比对服务器恢复库：SELECT 在 ssh 远端命令串里、先于任何 tar、两边都 tr -d "\\r"', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(body.includes('finished_at IS NOT NULL'), '体内必须有恢复库已完成迁移的只读 SELECT');
  // I2-1：RESTORED 必须以 ssh 远端命令串开头——搬去本地裸 psql（无 ssh）即红（本机无 sudo -u postgres，读错库）。
  const restoredAt = body.indexOf('RESTORED=$(ssh -i "$KEY" "$SERVER"');
  assert.ok(restoredAt >= 0, 'RESTORED 必须以 RESTORED=$(ssh -i "$KEY" "$SERVER" 字面开头');
  const restoredLine = body.slice(restoredAt, body.indexOf('\n', restoredAt));
  assert.match(restoredLine, /tr -d '\\r'/, 'RESTORED 同一条管道必须带 tr -d "\\r"（I2-2）');
  // I2-2：LOCAL_SET 定位到字面行（不能靠更早的 LOCAL_HEAD 行满足 tr -d '\r' 断言）。
  const localSetAt = body.indexOf('LOCAL_SET=$(ls -1 "$BITS_SRC/apps/api/prisma/migrations"');
  assert.ok(localSetAt >= 0, 'LOCAL_SET 必须以 LOCAL_SET=$(ls -1 "$BITS_SRC/apps/api/prisma/migrations" 字面开头');
  const localSetLine = body.slice(localSetAt, body.indexOf('\n', localSetAt));
  assert.match(localSetLine, /tr -d '\\r'/, 'LOCAL_SET 同一条管道必须带 tr -d "\\r"');
  // 比对必须打在 ssh 远端——deploy.sh 在操作者机器上跑（本机 Windows 无 sudo -u postgres），本机裸调读错库。
  const selIdx = body.indexOf('finished_at IS NOT NULL');
  assert.ok(selIdx > 0 && body.lastIndexOf('ssh -i "$KEY" "$SERVER"', selIdx) > 0, '集合 SELECT 必须出现在某条 ssh 远端命令串里');
  // 两边都剥 \r——操作机是 Windows，ls | sort 进命令替换会带上 \r，只剥远端会把对齐的库判成不等。
  const localAt = body.indexOf("ls -1 \"$BITS_SRC/apps/api/prisma/migrations\"");
  assert.ok(localAt > 0, 'LOCAL_SET 必须读 $BITS_SRC 的迁移目录');
  const localLine = body.slice(localAt, body.indexOf('\n', localAt));
  assert.match(localLine, /tr -d '\\r'/, 'LOCAL_SET 同一条管道必须带 tr -d "\\r"');
  const compareAt = selIdx;
  const tarAt = body.indexOf('tar czf');
  assert.ok(tarAt > compareAt, '集合比对必须发生在任何 tar 之前（先比再传）');
  assert.ok(body.includes('集合不等') || body.includes('全等失败'), '不等时退出消息可见');
  const secondAt = body.indexOf('finished_at IS NOT NULL', compareAt + 1);
  assert.ok(secondAt > 0, 'install 之后必须再做同一次 ssh 只读 SELECT 复查（写进函数，不靠人记得比）');
  // I2-1：复查同样以 ssh 远端命令串开头。
  assert.ok(body.includes('RESTORED2=$(ssh -i "$KEY" "$SERVER"'), 'RESTORED2 必须以 ssh 远端命令串开头');
});

test('bits-only web 在 BITS_SRC 构建、解包与换上两次 set -e ssh——没有 && 链后接分号三步的形态', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(body.includes('"$BITS_SRC/apps/web"'), 'web 必须在 $BITS_SRC/apps/web 里构建（新鲜 worktree 没有现成 dist）');
  assert.ok(body.includes('vite build'), '构建命令在（与 deploy_web 同源的 rm -rf dist && npx vite build）');
  // tar 失败后 && 链停住、分号后面的换目录照样执行——会把不完整的 dist.next 换上正在服务的 web。
  assert.ok(!/tar xzf - &&[^\n]*;\s*\[ ! -d dist \]/.test(body), '解包与换上不得在同一条命令里用 && 接分号三步');
  const webSwap = body.indexOf('set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.prev; [ ! -d dist ] || mv dist dist.prev; mv dist.next dist');
  assert.ok(webSwap > 0, '换上是一次独立的 set -e ssh（正向三步，I2-4：去掉 set -e 前缀即红）');
  const webUntar = body.indexOf('"$BITS_SRC/apps/web/dist"');
  const firstSsh = body.indexOf('set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.next && mkdir -p dist.next && cd dist.next && tar xzf -');
  assert.ok(firstSsh > webUntar, '解包是单独一次 set -e ssh，且在构建产物之后');
});

test('bits-only 四目录换完接条件 install：五个清单文件先 cp .prev，体内有 pnpm install --frozen-lockfile', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(body.includes('pnpm install --frozen-lockfile'), '体内必须有条件 install（运行时依赖在服务器 node_modules）');
  assert.ok(body.includes('.installed-lock-sha'), '按 .installed-lock-sha 判断（原样抄 deploy_api）');
  assert.ok(body.includes('prisma generate'), 'install 两分支各带 generate');
  // I2-6：两分支各一次 generate（skip 分支删掉即红）。
  assert.equal(body.split('npx prisma generate').length - 1, 2, 'npx prisma generate 必须恰 2 次（两分支各一）');
  // I2-5：条件本身是行为锚（改坏条件=两条路径都跑或都不跑）。
  assert.ok(body.includes('if [[ -n "$LOCK_DONE" && "$LOCK_LOCAL" == "$LOCK_DONE" ]]; then'), '条件必须逐字为 [[ -n "$LOCK_DONE" && "$LOCK_LOCAL" == "$LOCK_DONE" ]]');
  // C1：install 那条 ssh 后必须接显式 || { ...; exit 1; }，且回写 sha 是独立语句（不能 && 链——非末位失败被 set -e 吞）。
  assert.ok(body.includes('install/generate 失败——unit 保持停止，restore.lock 保持不删'), 'install 失败必须显式退出消息');
  assert.ok(!/pnpm install --frozen-lockfile[^"]*"\s*\\\n\s*&& ssh/.test(body), 'install 后不得用 && 接 sha 回写（非末位 && 失败被 set -e 吞=假绿）');
  for (const f of ['package.json', 'apps/api/package.json', 'apps/web/package.json', 'packages/shared/package.json', 'pnpm-lock.yaml']) {
    assert.ok(body.includes(f), `清单文件 ${f} 必须上传`);
  }
  assert.ok(body.includes('cp -p'), '覆盖前先 cp 成 .prev');
  const swapAt = body.indexOf('mv dist.next dist');
  const installAt = body.indexOf('pnpm install --frozen-lockfile');
  assert.ok(swapAt >= 0 && installAt > swapAt, 'install 必须在四目录换完之后');
});

test('--bits-only 只配 api：配 --rollback / web / full / ffprobe 都退出 1 且不触网；--bits-src 不配 --bits-only 也退出 1；case 其余分支不动', () => {
  const combos = [
    ['api', '--bits-only', '--rollback'],
    ['web', '--bits-only'],
    ['full', '--bits-only'],
    ['ffprobe', '--bits-only'],
    ['api', '--bits-src', '/tmp/somewhere'],
  ];
  for (const argv of combos) {
    const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), ...argv], { encoding: 'utf8', timeout: 60_000 });
    assert.notEqual(r.status, 0, `${argv.join(' ')} 必须非零退出`);
    assert.match(`${r.stdout}${r.stderr}`, /--bits-only|--bits-src/);
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /未知旗标/, '--bits-only/--bits-src 是已识别旗标，不是未知旗标');
  }
  // I2-8：rollback 组合必须命中「只允许」那条校验（删掉 $ROLLBACK == 1 条件即红——泛匹配 --bits-only 挡不住）。
  const rb = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--rollback'], { encoding: 'utf8', timeout: 60_000 });
  assert.match(`${rb.stdout}${rb.stderr}`, /只允许/, 'api --bits-only --rollback 必须被组合校验拒（只允许 api --bits-only）');
  const head = SH.slice(SH.indexOf('case "$MODE" in'));
  for (const br of ['web)', 'full)', 'ffprobe)']) {
    const start = head.indexOf(br);
    assert.ok(start >= 0, `${br} 分支必须存在`);
    assert.ok(!head.slice(start, head.indexOf(';;', start)).includes('BITS_ONLY'), `${br} 分支不动`);
  }
});

test('api 分支内 bits-only 先于 preflight（同一分支块内比较位置）；分派行一行——api) 行内同时有 bits-only 与 ROLLBACK（check-ecosystem 的 [^\\n] 锚不跨行）', () => {
  const head = SH.slice(SH.indexOf('case "$MODE" in'));
  const start = head.indexOf('api)');
  assert.ok(start >= 0, 'case 必须有 api 分支');
  const branch = head.slice(start, head.indexOf(';;', start));
  const bits = branch.indexOf('deploy_api_bits_only');
  const pre = branch.indexOf('preflight');
  assert.ok(bits >= 0, 'api 分支必须调用 deploy_api_bits_only');
  assert.ok(pre < 0 || bits < pre, `bits-only 必须先于 preflight（bits=${bits} pre=${pre}）`);
  // check-ecosystem.mjs:198 用 /api\)[^\n]*ROLLBACK/ 钉回滚快路径——[^\n] 不跨行，
  // --bits-only 分支把 api) 拆成第二行会让那条锚在批末 pnpm verify 红（Task 4 单测自己看不到）。
  const apiLine = head.slice(start, head.indexOf('\n', start));
  assert.match(apiLine, /api\)[^\n]*BITS_ONLY[^\n]*ROLLBACK/, 'api) 分派必须一行：--bits-only/--rollback/正常三分支同行');
  // I2-7：bits-only 分支必须 exit 0——删掉即落入 rollback/preflight 分派。
  assert.ok(branch.includes('deploy_api_bits_only; exit 0;'), 'bits-only 分派必须以 deploy_api_bits_only; exit 0; 结尾');
});

test('--bits-only 缺 --migration-head 时立即非零退出（不触网）', () => {
  const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only'], { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(r.status, 0, '必须非零退出');
  assert.match(`${r.stdout}${r.stderr}`, /migration-head/);
});

test('--migration-head 缺值时非零退出', () => {
  const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--migration-head'], { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /缺值/);
});

test('--bits-src 缺值时非零退出；--bits-src 指向不存在/非 git 目录时非零退出（不触网）', () => {
  const noVal = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--bits-src'], { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(noVal.status, 0);
  assert.match(`${noVal.stdout}${noVal.stderr}`, /缺值/);
  const bad = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--migration-head', 'x', '--bits-src', '/definitely/not/a/repo'],
    { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(bad.status, 0, 'BITS_SRC 不存在必须非零退出');
  assert.match(`${bad.stdout}${bad.stderr}`, /bits-src|BITS_SRC/);
});

test('C2 旗标吞值：--migration-head/--bits-src 的下一个参数是旗标时视为缺值退出 1（不得把 --bits-only 吃成值）', () => {
  for (const argv of [
    ['api', '--migration-head', '--bits-only'],
    ['api', '--bits-only', '--migration-head', '--bits-src', '/tmp/x'],
    ['api', '--bits-only', '--migration-head', 'x', '--bits-src', '--rollback'],
  ]) {
    const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), ...argv], { encoding: 'utf8', timeout: 60_000 });
    assert.notEqual(r.status, 0, `${argv.join(' ')} 必须非零退出（值位置不得吞旗标）`);
    assert.match(`${r.stdout}${r.stderr}`, /缺值/, `${argv.join(' ')} 必须报缺值`);
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /=== 发布前置|=== 快回滚|=== 部署完成/, '不得进入部署流');
  }
});

test('I3 --bits-src 必须是绝对路径：相对路径非零退出且输出含「绝对路径」', () => {
  for (const rel of ['relative/path', './apps', '../x']) {
    const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--migration-head', 'x', '--bits-src', rel],
      { encoding: 'utf8', timeout: 60_000 });
    assert.notEqual(r.status, 0, `${rel} 必须非零退出`);
    assert.match(`${r.stdout}${r.stderr}`, /绝对路径/, `${rel} 必须报绝对路径`);
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /=== bits-only：磁盘水位|=== bits-only：本地构建/, '不得进入构建/上传段');
  }
});

test('I1 bits-only 失败提示如实：SWITCH_BEGUN/SWITCHED 在四目录换/web 换上处设置，trap 有 bits-only 分支（不改既有 full/api 文案）', () => {
  const body = fnBody('deploy_api_bits_only');
  const swapAt = body.indexOf('set -e; cd $REMOTE_DIR/apps/api;');
  const begunAt = body.indexOf('SWITCH_BEGUN=1');
  const webSwapAt = body.indexOf('set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.prev;');
  const switchedAt = body.indexOf('SWITCHED=1');
  assert.ok(begunAt >= 0, '体内必须设 SWITCH_BEGUN=1');
  assert.ok(begunAt < swapAt, 'SWITCH_BEGUN=1 必须在四目录换目录之前');
  assert.ok(switchedAt >= 0, '体内必须设 SWITCHED=1');
  assert.ok(switchedAt > webSwapAt, 'SWITCHED=1 必须在 web 换上之后');
  // trap 新增 bits-only 分支（在既有 full/api 三个文案之前判定，bits-only 失败绝不命中误导文案）；
  // 既有 full/api 三句文案逐字保留。
  assert.ok(SH.includes('if [ "$BITS_ONLY" == 1 ]; then'), 'trap 必须有 bits-only 分支');
  assert.ok(SH.includes('bits-only 通道中止'), 'bits-only 分支必须有可见提示');
  const bitsTrapAt = SH.indexOf('if [ "$BITS_ONLY" == 1 ]; then');
  assert.ok(bitsTrapAt < SH.indexOf('新构建已上线但 post/冒烟未过'), 'bits-only 分支必须先于既有 SWITCHED 文案判定');
  assert.ok(SH.includes('旧构建仍在跑（dist 未切换）——修复后重跑即可；若已 drain：60s 自动解除（SV12）可安全重试'), 'trap 既有 else 文案不得改');
  assert.ok(SH.includes('切换半途失败（dist 可能已 mv 走、dist.next 未就位）——**勿重启 pm2**：跑 ./deploy.sh api --rollback 或人工补 mv dist.next dist'), 'trap 既有 SWITCH_BEGUN 文案不得改');
  assert.ok(SH.includes('新构建已上线但 post/冒烟未过——快回滚：./deploy.sh api --rollback（30s；跳过 preflight）；或修复后重新部署；若败于⑤ ready 门：worker 仍为旧代码在消费（混跑窗勿过夜——runbook §3.1 ⑤中断态）'), 'trap 既有 SWITCHED 文案不得改');
});

test('C1 install 失败必须显式退出：install 那条 ssh 后不得 && 接 sha 回写，回写是独立语句', () => {
  const body = fnBody('deploy_api_bits_only');
  const installAt = body.indexOf('pnpm install --frozen-lockfile');
  assert.ok(installAt >= 0, 'install 必须存在');
  const afterInstall = body.slice(installAt);
  // install 行到该 ssh 结尾：不得出现 `\n      && ssh`（非末位 && 被 set -e 吞=假绿）。
  assert.ok(!/^\s*&& ssh -i "\$KEY"/m.test(afterInstall), 'install 的 ssh 后不得以 && 接 sha 回写');
  // 显式失败退出：install 行后紧跟 `|| { echo "install/generate 失败..."; exit 1; }`。
  assert.ok(afterInstall.includes('install/generate 失败——unit 保持停止，restore.lock 保持不删'), 'install 失败必须带显式退出消息');
  // 回写是独立语句（不是 && 列表成员）：定位 sha 回写行，其行首不得是 && 续行。
  const shaAt = body.indexOf('sha256sum $REMOTE_DIR/pnpm-lock.yaml');
  assert.ok(shaAt > installAt, 'sha 回写在 install 之后');
  const lineStart = body.lastIndexOf('\n', shaAt) + 1;
  assert.doesNotMatch(body.slice(lineStart, shaAt), /&&/, 'sha 回写行首不得是 && 续行——必须是独立语句');
});

test('--migration-head 比对 $BITS_SRC 迁移末项：不匹配即退出且不说「上传」', () => {
  const head = execFileSync('bash', ['-c', "ls -1 apps/api/prisma/migrations | grep -v '^migration_lock' | sort | tail -1"], { cwd: ROOT, encoding: 'utf8' }).trim();
  assert.ok(/^\d{14}_/.test(head), `迁移末项形态（实得 ${head}）`);
  // --bits-src 缺省=脚本所在仓 ⇒ 这条用例同时钉死「比对对象是 BITS_SRC 而不是硬编码仓」
  const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--migration-head', '19990101000000_definitely_not_a_migration'],
    { encoding: 'utf8', timeout: 120_000, env: { ...process.env, HOME: process.env.HOME } });
  assert.notEqual(r.status, 0, '不匹配必须非零退出');
  assert.match(`${r.stdout}${r.stderr}`, /≠ --migration-head|不匹配|什么都不上传/);
});

test('C1 行为复现：install 的 ssh 桩成 255 时函数必须非零退出且不打「完成」（旧形态 && 吞错=假绿）', () => {
  // 桩满函数所有外部依赖（ssh/scp/pnpm/npx/node/git/rm），从 deploy.sh 提取函数体后直跑。
  // 失真面仅限：本地构建与上传为桩，install 与远端状态判定按桩返回——被测点=install 失败的退出语义。
  // 装置目录在 bash 内建（Windows 的 os.tmpdir() 是 C:\...，过不了 I3 的 `/` 开头绝对路径闸）。
  const script = `
set -eo pipefail
ROOT="$1"; HEAD="20260101000000_test"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/src/apps/api/prisma/migrations" "$TMP/src/apps/api/dist" "$TMP/src/apps/api/prisma" "$TMP/src/apps/api/src" "$TMP/src/apps/web/dist" "$TMP/src/packages/shared/dist"
: > "$TMP/src/apps/api/prisma/migrations/$HEAD"
: > "$TMP/src/apps/api/prisma/migrations/migration_lock.toml"
: > "$TMP/src/pnpm-lock.yaml"
KEY=/tmp/fake-key; SERVER=fake-server; REMOTE_DIR=/home/ubuntu/flowweb
MIGRATION_HEAD="$HEAD"; BITS_SRC="$TMP/src"; BITS_ONLY=1; SWITCHED=0; SWITCH_BEGUN=0
# ssh/scp 桩必须抽干 stdin：tar czf - | ssh 形态下，桩立即返回会让 tar 吃到 SIGPIPE(141)，pipefail 抢在 install 判断之前中止——CI 快机必现、本机小数据常写完才遇
ssh() { cat >/dev/null 2>&1 || true; local cmd="\${!#}"; case "$cmd" in
  *"systemctl show"*) echo inactive ;;
  *"SELECT migration_name"*) echo "$HEAD" ;;
  *"df --output=pcent"*) echo "40" ;;
  *"pnpm install --frozen-lockfile"*) return 255 ;;
  *) : ;;
esac; }
scp() { cat >/dev/null 2>&1 || true; }
pnpm() { :; }
npx() { :; }
node() { :; }
git() { echo deadbeef; }
rm() { :; }
eval "$(awk '/^deploy_api_bits_only\\(\\) \\{/{f=1} f{print} f&&/^\\}$/{exit}' "$ROOT/deploy.sh")"
deploy_api_bits_only
echo "HARNESS-RC=0"
`;
  const r = spawnSync('bash', ['-c', script, 'bash', ROOT], { encoding: 'utf8', timeout: 60_000 });
  const out = `${r.stdout}${r.stderr}`;
  assert.notEqual(r.status, 0, 'install 255 时函数必须让脚本非零退出（旧形态 && 吞错=exit 0 假绿）');
  assert.match(out, /install\/generate 失败/, 'install 失败必须打印显式退出消息');
  assert.doesNotMatch(out, /bits-only 完成/, '失败路径不得打印完成');
  assert.doesNotMatch(out, /HARNESS-RC=0/, '不得走到函数结尾');
});

test('check-no-testutils-in-dist.mjs 只认不以 -- 开头的位置参数；--require-dist 不被当成路径；带参时扫目标目录', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/check-no-testutils-in-dist.mjs'), 'utf8');
  assert.ok(src.includes("!a.startsWith('--')"), '参数解析必须过滤 -- 开头的旗标（argv[2] 直读会把 --require-dist 当路径）');
  // 只带 --require-dist（verify 链的真实调用形态）：既不得把 --require-dist 解析成目录，也不得误报 dist 缺失。
  // R11：本机 apps/api/dist 已构建——双分支断言（0=OK 行 / 非 0=dist not built），任何情况下不得把旗标当路径。
  const flagOnly = spawnSync('node', [path.join(ROOT, 'scripts/check-no-testutils-in-dist.mjs'), '--require-dist'], { encoding: 'utf8' });
  const flagOut = `${flagOnly.stdout}${flagOnly.stderr}`;
  if (flagOnly.status === 0) assert.match(flagOut, /OK: no test-utils in dist/, '退出 0 时必须输出 OK 行（dist 已构建档）');
  else assert.match(flagOut, /dist not built/, '非 0 时必须是 dist 缺失档（--require-dist 既有行为）');
  assert.ok(!flagOut.includes('--require-dist is not a directory'), '不得把旗标当路径');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'no-testutils-'));
  try {
    fs.mkdirSync(path.join(tmp, 'test-utils'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'test-utils', 'leak.js'), '');
    const bad = spawnSync('node', [path.join(ROOT, 'scripts/check-no-testutils-in-dist.mjs'), tmp], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0, '传入含 test-utils 的目录必须红');
    const goodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-testutils-ok-'));
    try {
      fs.writeFileSync(path.join(goodDir, 'main.js'), '');
      const good = spawnSync('node', [path.join(ROOT, 'scripts/check-no-testutils-in-dist.mjs'), goodDir], { encoding: 'utf8' });
      assert.equal(good.status, 0, '干净目录必须绿');
    } finally { fs.rmSync(goodDir, { recursive: true, force: true }); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('deploy.sh 语法可解析（bash -n）', () => {
  execFileSync('bash', ['-n', path.join(ROOT, 'deploy.sh')]);
});
