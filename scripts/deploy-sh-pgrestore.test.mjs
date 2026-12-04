// scripts/deploy-sh-pgrestore.test.mjs —— deploy.sh REBUILD_DB 契约测试。
// 历史（T18 spec 评审 P1#1）：REBUILD_DB 段持有 dump fail-fast+pg_restore 命令打印+bash -n 三件
// （commit edc09fb8 虚报面钉进 verify 链防再犯）。
// Y1c T30 收口（2026-11-03，评审 spec C1/I1）：REBUILD_DB 内嵌形态整体退役——reset-collab 前提=
// 消费者全停 vs deploy.sh cutover 链前提=api 在线（①drain/③.5 spool 迁移均要求 api 在线）结构性
// 互斥；且 ssh 非交互 shell 不带 ecosystem env（COLLAB_SPOOL_DIR 唯一注入载体）——内嵌形态的
// quarantine/verify 必假绿。T18 前两件（dump fail-fast/restore 命令打印）随内嵌 DROP 步退役
// （保护对象不存在）；破坏性 reset 唯一入口=runbook §16 人工序，本契约改钉「指引退出不触 DB」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SH = readFileSync(path.join(ROOT, 'deploy.sh'), 'utf8');

test('T30 收口①：--rebuild-db=指引退出——打印 §16 人工序+reset-collab 命令后 exit 1，不执行任何部署/DB 操作', () => {
  // 指引三要素：退役声明+§16 指向+可直接复制的 reset-collab 命令（文本非执行）
  assert.match(SH, /REBUILD_DB 已退役/, '退役声明在档');
  assert.match(SH, /runbook §16 人工序/, '指向 §16 人工序（唯一权威入口）');
  assert.match(SH, /node scripts\/reset-collab\.mjs --rebuild-db --confirm/, '指引含 reset-collab 命令（文本面）');
  // 微批 spec M-1：箭头序与 §16 步号对拍——「维护关写+drain 后」前提不漏（①freeze/②drain），
  // 步序=④备份→⑤reset→⑥部署新构建→⑦起序（消除旧文本「先 reset→按步 4-7」与括注 ④ 在 ⑤ 前的自相矛盾）
  assert.match(SH, /维护关写\+drain 后/, '指引首句含 ①维护关写+②drain 前提（不漏前提直跳停消费者）');
  assert.match(SH, /按 runbook §16 步 ④-⑦ 起序（④备份→⑤reset-collab --rebuild-db --confirm→⑥部署新构建→⑦起序）/, '箭头序与 §16 步号一一对应');
  // 指引后 exit 1（旗标=硬退出非警告——不落入后续 preflight/build/upload/cutover）
  const guidance = SH.match(/REBUILD_DB 已退役[\s\S]{0,600}?exit 1/);
  assert.ok(guidance, '指引块内含 exit 1');
  // 「不触 DB/部署」负向锚：deploy.sh 不得再经 ssh 执行 reset-collab/rebuild-db，REBUILD_DB 专属 dump fail-fast 退役
  assert.ok(!/ssh[^\n]*reset-collab/.test(SH), '不得经 ssh 执行 reset-collab（内嵌退役）');
  assert.ok(!/ssh[^\n]*rebuild-db\.mjs/.test(SH), '不得经 ssh 执行 rebuild-db.mjs（T30 起收编且禁直调）');
  assert.ok(!SH.includes('REBUILD_DB FAIL-FAST'), 'REBUILD_DB dump fail-fast 随内嵌 DROP 步退役（②常规备份 pg_dump 不属本断言对象——保留）');
  // 指引位置=flag 解析后即退（先于 cutover_api 定义/preflight——结构性互斥面在此闭死）
  assert.ok(SH.indexOf('REBUILD_DB 已退役') < SH.indexOf('cutover_api()'), '指引退出先于 cutover 链定义（不进部署链）');
  // 旗标仍被识别（老调用形态得指引非「未知旗标」）
  assert.match(SH, /--rebuild-db\) REBUILD_DB=1 ;;/, 'flag 解析保留（老调用得指引退出）');
});

test('③ deploy.sh 语法可解析（bash -n）', () => {
  execFileSync('bash', ['-n', path.join(ROOT, 'deploy.sh')]);   // 解析失败即抛=测试红
});

test('pg_dump 不使用 DATABASE_URL 命令行；dump 与迁移前备份走 PGUSER=flowweb_backup + .pgpass', () => {
  const dump = readFileSync(path.join(ROOT, 'scripts/pg-dump-daily.sh'), 'utf8');
  assert.ok(!dump.includes('pg_dump -Fc "$DSN"'), 'dump 脚本不得把 DSN 拼进命令行');
  assert.ok(!/DATABASE_URL=/.test(dump), 'dump 脚本不再读 DATABASE_URL');
  assert.match(dump, /PGUSER:-flowweb_backup/);
  assert.match(dump, /PGHOST/);
  const pre = SH.split('\n').find((l) => l.includes('pre-migrate-'));
  assert.ok(pre && pre.includes('PGUSER=flowweb_backup'), 'deploy.sh ② 迁移前备份改用备份角色');
  assert.ok(pre && !/pg_dump -Fc "\$DSN"/.test(pre), 'deploy.sh ② 不再拼 DSN');
});

test('gate-evidence 挂在 charter 门之后、gate-collab 之前，受 --skip-preflight 约束', () => {
  const charter = SH.indexOf('check-production-charter.mjs');
  const evid = SH.indexOf('check-gate-evidence.mjs');
  const collab = SH.indexOf('gate-collab.mjs');
  assert.ok(charter >= 0 && evid > charter && collab > evid, `顺序 charter<evidence<gate-collab（实得 ${charter}/${evid}/${collab}）`);
  const line = SH.slice(SH.lastIndexOf('\n', evid) + 1, SH.indexOf('\n', evid));
  assert.match(line, /SKIP_PREFLIGHT.*==.*1.*\|\|.*check-gate-evidence/);
});

test('pg-basebackup-daily.sh 契约：-Fp -X stream、无 --no-slot、.partial 转正、24hex 解析、保留 2、archivecleanup、先清 .partial 再探水位、连接只走环境变量', () => {
  const p = path.join(ROOT, 'scripts/pg-basebackup-daily.sh');
  const s = readFileSync(p, 'utf8');
  assert.match(s, /pg_basebackup -D "\$PARTIAL" -Fp -X stream/);
  assert.ok(!/\s-z\b|--compress/.test(s), '不得用 -z/--compress（plain 格式）');
  assert.ok(!s.includes('--no-slot'), '不加 --no-slot（wal_keep_size=0 会让长备份失败）');
  assert.ok(!s.includes('--dbname'), '连接只走 PGHOST/PGPORT/PGDATABASE/PGUSER——不带 --dbname/URL');
  assert.ok(!/DATABASE_URL/.test(s), '不读 DATABASE_URL');
  assert.match(s, /PGUSER:-flowweb_backup/);
  assert.match(s, /START WAL LOCATION/);
  assert.match(s, /\^\[0-9A-F\]\{24\}|\[0-9A-F\]\{24\}/, '24 位段名解析');
  assert.match(s, /KEEP_BASE=2|保留 2/);
  assert.match(s, /pg_archivecleanup/);
  assert.match(s, /ARCHIVECLEANUP/, 'archivecleanup 走变量+兜底路径（cron PATH=/usr/bin:/bin 上没有它）');
  assert.match(s, /die "pg_archivecleanup 不在 PATH，也不在 \/usr\/lib\/postgresql\/16\/bin/, '二进制缺失即 die、不开始备份');
  assert.match(s, /85/, '水位门');
  assert.match(s, /\(\( used <= WATERMARK_PCT \)\) \|\| die/, '超水位必须 die（不是只记日志）');
  const acAt = s.indexOf('ARCHIVECLEANUP=$(command -v');
  const bbAt = s.indexOf('pg_basebackup -D');
  assert.ok(acAt > 0 && bbAt > 0 && acAt < bbAt, 'pg_archivecleanup 二进制检查必须在 pg_basebackup 之前（找不到即 die、不开始备份）');
  const rmAt = s.indexOf('rm -rf "$BACKUP_DIR"/.base-*.partial');
  const probeAt = s.indexOf('used=$(df --output=pcent');
  assert.ok(rmAt >= 0 && probeAt >= 0 && rmAt < probeAt, '先 rm .partial 再探水位——失败的 plain 目录自己就能顶过 85%，先探测后删除会让下一次运行永远删不掉它');
  assert.match(s, /\[\[ \$used =~ \^\[0-9\]\+\$ \]\] \|\| die/, 'used 不是整数就 die（探测失败不当成 0）');
  assert.ok(!/used=0\b/.test(s), '不得把 used 设成 0 继续');
  assert.match(s, /\[\[ -f \$label \]\] \|\| die "缺 backup_label/, '缺 backup_label 即 die');
  assert.match(s, /\[\[ \$seg =~ \^\[0-9A-F\]\{24\}\$ \]\] \|\| die "START WAL LOCATION 解析失败/, '24hex 不符即 die');
  assert.match(s, /mv "\$PARTIAL" "\$FINAL"/, '发布动作必须存在（.partial → base-<ts>）');
  assert.match(s, /\.partial/);
  execFileSync('bash', ['-n', p]);
});

test('unit MemoryMax=2200M（2306867200）；nice 段不再是「禁删」；runbook 现行核对值同步', () => {
  const unit = readFileSync(path.join(ROOT, 'deploy/flowweb-pm2.service'), 'utf8');
  assert.match(unit, /^MemoryMax=2200M$/m);
  assert.ok(!unit.includes('MemoryMax=1150M'));
  assert.match(unit, /2306867200/);
  const runbook = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  assert.ok(!runbook.includes('禁删'), 'runbook 不再把 nice 写成禁删');
  // 现行段=§1.1（T32 历史段 :461/:483 的 1150M 是旧机叙述、按 spec V5 保留不动——断言面只钉现行口径）
  const current = runbook.split('### §1.1')[1]?.split('## §2')[0] ?? '';
  assert.ok(!current.includes('MemoryMax=1150M'), '§1.1 现行段不得仍是 1150M');
  assert.ok(current.includes('2306867200'), '§1.1 现行核对命令写本机 2306867200');
  assert.ok(!runbook.includes('1205862400'), 'runbook 现行核对值不得仍是旧机 1150M 的字节数（旧机 1967MB 的 T32 段落是历史叙述，现行 §1.1 核对命令必须写本机的 2306867200）');
  assert.ok(/2306867200/.test(runbook), 'runbook 的 systemctl show 期望值必须写 2306867200');
});

test('99-y7-pitr.conf：archive_mode/timeout；文件 sync 在 mv 前、目录 sync 只有一处且在 fi 之后；旧模板已退役', () => {
  const p = path.join(ROOT, 'deploy/postgres/99-y7-pitr.conf');
  const s = readFileSync(p, 'utf8');
  assert.match(s, /^wal_level = replica$/m);
  assert.match(s, /^archive_mode = on$/m);
  assert.match(s, /^archive_timeout = 300$/m);
  const cmd = s.split('\n').find((l) => l.startsWith('archive_command ='));
  assert.ok(cmd, 'archive_command 必须在');
  const fileSyncAt = cmd.indexOf('/bin/sync "$F.tmp"');
  const mvAt = cmd.indexOf('/bin/mv "$F.tmp" "$F"');
  const fiAt = cmd.indexOf('; fi && ');
  const dirSyncAt = cmd.indexOf('/bin/sync /var/lib/postgresql/wal-archive');
  assert.ok(fileSyncAt > 0 && mvAt > fileSyncAt, '文件 sync 必须早于 mv');
  assert.ok(fiAt > mvAt && dirSyncAt > fiAt, '目录 sync 必须在 fi 之后（cmp 成功也刷目录）');
  assert.equal(cmd.split('/bin/sync /var/lib/postgresql/wal-archive').length - 1, 1, '目录 sync 只有一处');
  assert.ok(!/\/bin\/mv "\$F\.tmp" "\$F" && \/bin\/sync/.test(cmd), '目录 sync 不许挂在 mv 的 && 链上（那是 else 里的旧形态）');
  assert.ok(!existsSync(path.join(ROOT, 'deploy/postgres/pitr-template.conf')), '旧模板删除');
});

test('权威文档事故工序：十二步锚 + postgres DO 块 + 集合全等 + 不 bump 锁探针 + 客户端三档', () => {
  const bk = readFileSync(path.join(ROOT, 'docs/superpowers/full-stack-backup.md'), 'utf8');
  const rb = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  for (const doc of [bk, rb]) {
    assert.match(doc, /restore\.lock/);
    assert.match(doc, /sudo -u postgres psql/, 'bump 走 postgres，不是 flowweb_backup');
    assert.ok(!/flowweb_backup[\s\S]{0,200}DO \$\$/.test(doc), 'flowweb_backup 不得出现在 DO 块上下文');
    assert.match(doc, /_prisma_migrations/, '迁移集合比对');
    assert.match(doc, /--bits-only --migration-head/);
    assert.match(doc, /--bits-src/, '产物源参数必须进权威文档（deploy.sh:16 的 cd 锚）');
    assert.match(doc, /clear-bull-prefix\.mjs/);
    assert.match(doc, /ActiveState/);
    assert.match(doc, /第二闸本次无对象/, '锁探针的代码前提必须写进文档');
    assert.match(doc, /rm -rf [A-Za-z./]*\.prev/, '换目录正向三步在文档里（发布方向）');
    assert.match(doc, /回滚形态|中途回滚/, '回滚方向有显式标注，不和发布方向混写');
    assert.match(doc, /pnpm install --frozen-lockfile/, 'bits-only 带条件 install（旧 dist 不配新依赖）');
    assert.match(doc, /--bits-src/, 'bits-only 产物源参数必须在文档里（deploy.sh:16 的 cd 锚）');
    assert.match(doc, /\^\(PM2\|pm2\) /, '进程检查正则行首单列 PM2 God 进程');
    assert.match(doc, /fi && \/bin\/sync \/var\/lib\/postgresql\/wal-archive/, 'archive_command 目录 sync 在 fi 之后');
    assert.match(doc, /只在 unit `inactive` 时跑/, '清队列只在 unit inactive 时跑');
    assert.match(doc, /\| B 锁探针 \|/, '预演四段表逐字进文档（spec §14 第 11 步）');
    assert.match(doc, /recovery\.signal/, '段 C 可写实例的前提必须可见（不放 recovery.signal——pause 态只读）');
  }
  assert.match(rb, /handleClientOutdatedRecovery|4406/);
  assert.match(rb, /purgePidDbFamily/);   // 无差分才清库这一档
  assert.match(bk, /未设防/);   // RPO 第三行
});

test('T11 fix round 1：两文档补 api) 分派一行/绝对路径/竖线转义/临时集群端口/pg_ctl 全路径', () => {
  const bk = readFileSync(path.join(ROOT, 'docs/superpowers/full-stack-backup.md'), 'utf8');
  const rb = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  for (const doc of [bk, rb]) {
    // C1：--bits-only 两条准入要点（api) 分派一行 + case 只改 api 支）
    assert.match(doc, /`api\)`/, 'api) 分派一行必须写进准入段');
    assert.match(doc, /check-ecosystem\.mjs:198/, 'api) 不能拆两行的理由（[^\\n] 不跨行）必须可见');
    assert.match(doc, /case.*只改.*`api\)`|只改 `api\)`/, 'case 只改 api 这一支必须写明');
    // C2：--bits-src 绝对路径 + 缺省
    assert.match(doc, /--bits-src <绝对路径>/, '绝对路径形态必须写明');
    assert.match(doc, /缺省=脚本所在仓|缺省是脚本所在仓/, '缺省值必须写明');
    assert.match(doc, /相对路径会被拒|只认 \/ 开头|必须是绝对路径/, '相对路径被拒必须写明理由');
    // I2：逻辑恢复打临时集群端口
    assert.match(doc, /-p 55433|PGPORT=55433/, '逻辑恢复必须指定临时集群端口');
    // I4：pg_ctl 全路径 + psql socket
    assert.ok(!/sudo -u postgres pg_ctl/.test(doc), 'pg_ctl 必须用 /usr/lib/postgresql/16/bin 全路径');
    assert.match(doc, /\/usr\/lib\/postgresql\/16\/bin\/pg_ctl/, 'pg_ctl 全路径必须在文档里');
    // I4 补（fix round 2）：任何不带前缀的 `pg_ctl <...>` 都不许出现——可复制命令必须写全路径。
    // 形态：`pg_ctl` 前面不是 `/` 也不是字母数字（排除 /usr/lib/.../pg_ctl）；`pg_ctl` 后面跟空白（含反引号包裹会豁免——
    // 叙述性提及写作 `pg_ctl` 不留空白，可复制命令形态才命中）。
    assert.ok(
      !/(^|[^/\w])pg_ctl\s/.test(doc),
      '所有 pg_ctl 调用必须写 /usr/lib/postgresql/16/bin/pg_ctl 全路径（裸 pg_ctl 在 sudo secure_path 上 command not found）',
    );
    assert.match(doc, /psql -d flowweb -h \/tmp -p|psql -h \/tmp -p/, 'psql 演练实例补 -h /tmp');
    // I5：禁句里不得出现 RTO 实测结论原文
    assert.ok(!doc.includes('RTO ≤ 30 分钟已实测'), '禁止句不得字面包含被禁结论串');
    // I1：四段表 C 行竖线转义
    assert.match(doc, /ss -tln \\\| grep -q ':55432 '/, '段 C 的 ss 竖线必须转义（裸 | 会把 C 行切成 7 列）');
    // I3：行锚
    assert.ok(!doc.includes('deploy.sh:148'), 'prisma migrate deploy 行锚过期（真实 172）');
    assert.ok(!doc.includes(':163-165'), 'pm2 startOrReload 行锚过期（真实 187/189）');
    assert.ok(!doc.includes('`:254`'), 'src 上线行锚过期（真实 354）');
    assert.ok(!doc.includes('`:263`'), 'prisma 清空替换行锚过期（真实 363）');
    assert.ok(!doc.includes('deploy.sh:267-276'), 'bits-only 条件 install 行锚过期（真实 311-320）');
    assert.match(doc, /deploy\.sh:172/, 'prisma migrate deploy 行锚 172');
    assert.match(doc, /deploy\.sh:187/, 'pm2 --only flowweb-api 行锚 187');
    assert.match(doc, /deploy\.sh:189/, 'pm2 --only flowweb-worker 行锚 189');
    assert.match(doc, /deploy\.sh:354/, 'deploy_api src 上线行锚 354');
    assert.match(doc, /deploy\.sh:363/, 'prisma 清空替换行锚 363');
    assert.match(doc, /deploy\.sh:309-320/, 'bits-only 条件 install 行锚 309-320（LOCK_LOCAL 起）');
    assert.match(doc, /deploy\.sh:367-376/, 'deploy_api 条件 install 行锚 367-376');
  }
});

test('spec §1 快照表已按 Y7 实现树重锚（deploy.sh 现行行号与文件一致）', () => {
  const spec = readFileSync(path.join(ROOT, 'docs/superpowers/specs/2026-11-30-y7-pre-launch-ops-design.md'), 'utf8');
  // 表头声明：行号已重锚（T4 新增 --bits-only 使 deploy.sh 行号整体下移）
  assert.match(spec, /## §1 基线快照（2026-11-30 实测，基线 HEAD=`daacbb9e`；`deploy\.sh` 的行号已按 Y7 实现树重锚至 2026-12-01/, '§1 表头必须声明 deploy.sh 行号已重锚');
  // 新锚在现行正文（§0.3 第 13 条 + §1 锚表 + §3.7 第 8 步）
  assert.match(spec, /deploy\.sh:172/, '§1/§0.3-13 必须写现行 migrate deploy 行号 172');
  assert.match(spec, /deploy\.sh:187` 与 `:189`|deploy\.sh:187/, '§0.3-13/§3.7-8 必须写现行 pm2 行号 187（+worker 189）');
  assert.match(spec, /deploy\.sh:354/, '§3.7-8 必须写现行 src 上线行号 354');
  assert.match(spec, /deploy\.sh:363/, '§3.7-8 必须写现行 prisma 清空替换行号 363');
  assert.match(spec, /`deploy\.sh:81-112`/, '§1 锚表 preflight 现行行号 81-112');
  assert.match(spec, /`deploy\.sh:161-217`/, '§1 锚表 cutover_api 现行行号 161-217');
  assert.match(spec, /`deploy\.sh:332-379`/, '§1 锚表 deploy_api 现行行号 332-379');
  // 旧锚不得留在现行正文：§0.3 第 13 条与 §3.7 第 8 步独有的连写形态（changelog 行以 `| 2026-` 开头，先剥掉再断言）
  const currentOnly = spec.split('\n').filter((l) => !/^\|\s*2026-/.test(l)).join('\n');
  assert.ok(!currentOnly.includes('（`deploy.sh:148`）再 `pm2 startOrReload`（`:163-165`）'), '§0.3-13 旧锚 148/163-165 不得留在现行正文');
  assert.ok(!currentOnly.includes('（`deploy.sh:148`），随后 `pm2 startOrReload`（`:163-165`）'), '§3.7-8 旧锚 148/163-165 不得留在现行正文');
  assert.ok(!currentOnly.includes('（`:254`）、清空并替换 `prisma/migrations`（`:263`）'), '§3.7-8 旧锚 254/263 不得留在现行正文');
  // changelog 历史值明确保留（§16 表里的 148/163 是历史记录，不被上文断言误伤）
  assert.match(spec, /^\| 2026-11-30 \|.*deploy\.sh:148.*\|$/m, '§16 changelog 的历史值 148 保留不动');
});

test('charter 四项 evidence 整段换新且不含作废标记', () => {
  const c = JSON.parse(readFileSync(path.join(ROOT, 'scripts/production-charter.json'), 'utf8'));
  for (const id of ['pitr', 'pg-sync-commit', 'minio-versioning', 'restore-drill']) {
    const it = c.items.find((x) => x.id === id);
    assert.ok(it, `${id} 必须存在`);
    assert.equal(it.status, 'passed', `${id} 窗口后应为 passed`);
    assert.ok(!it.evidence.includes('证据作废'), `${id} evidence 不得含作废标记`);
    assert.match(it.evidence, /gate-evidence\/y7-/, `${id} 引用 y7 证据文件`);
  }
  // 档位取值防漂移：只断言合法档（不硬钉历史值——改档是显式留痕的独立一笔；硬钉 dev-test 会
  // 让改档提交本身把本测试打红、CI 无法绿）。未知档的 fail-closed 由 deploy-guard.test 三档枚举
  // 覆盖；production 档全项过由 check-production-charter 在 deploy preflight 执法。
  assert.ok(['dev-test', 'beta', 'production'].includes(c.trafficTier), `trafficTier 合法值，实得 ${c.trafficTier}`);
});

test('两份 y7 证据文件在位且不含作废/RTO 实测宣称', () => {
  for (const f of ['gate-evidence/y7-pitr-server-window.txt', 'gate-evidence/y7-minio-versioning-probe.txt']) {
    const p = path.join(ROOT, f);
    assert.ok(existsSync(p), `${f} 必须在盘`);
    const s = readFileSync(p, 'utf8');
    assert.ok(!s.includes('证据作废'), `${f} 不得含作废标记`);
    assert.ok(!s.includes('RTO ≤ 30 分钟已实测'), `${f} 不得宣称 RTO 实测（本窗口不做生产数据目录对换）`);
  }
  const win = readFileSync(path.join(ROOT, 'gate-evidence/y7-pitr-server-window.txt'), 'utf8');
  assert.match(win, /archive_mode=on/, '窗口证据含 archive_mode=on');
  assert.match(win, /recovery_target_action=pause|pause 轨/, '窗口证据含 pause 轨');
  assert.match(win, /第二闸本次无对象/, '窗口证据含锁探针判据');
  assert.match(win, /删除 42 键|bull:\* = 0/, '窗口证据含清队列结果');
  const minio = readFileSync(path.join(ROOT, 'gate-evidence/y7-minio-versioning-probe.txt'), 'utf8');
  assert.match(minio, /Versioning: Enabled/, 'MinIO 证据含版本化已启用');
  assert.match(minio, /未设防/, 'MinIO 证据含主机丢失未设防口径');
});

test('批末五条：在线库 pg_restore 禁形态 / 第 9 步显式 REDIS_URL / 服务器发布物列表 / PITR 已启用', () => {
  const bk = readFileSync(path.join(ROOT, 'docs/superpowers/full-stack-backup.md'), 'utf8');
  const rb = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  const docs = { 'full-stack-backup.md': bk, 'collab-ops-runbook.md': rb };

  // M1/M2：对在线库的 `pg_restore -c --if-exists` / `--clean --if-exists -d "$DSN"` 只允许作为「# 禁止：」反例。
  // 判据：含恢复目标（-d/backups/）且不含临时集群端口/socket 的行=命令行；该行必须标注「禁止」。
  // 叙述性提及（无恢复目标，如「`pg_restore -c --if-exists` 从不打正在服务的库」）不算命令行。
  for (const [name, doc] of Object.entries(docs)) {
    const offenders = doc.split('\n').filter((line) => {
      if (!/pg_restore/.test(line)) return false;
      if (!/-c --if-exists|--clean --if-exists/.test(line)) return false;
      if (/55433|55432|-h \/tmp/.test(line)) return false;   // 临时集群形态=安全形态
      if (!/(^|\s)-d\s|backups\//.test(line)) return false;   // 无恢复目标=叙述性提及
      return !/禁止/.test(line);
    });
    assert.deepEqual(offenders, [], `${name} 不得含未标注禁止的在线库 pg_restore -c --if-exists：\n${offenders.join('\n')}`);
  }
  // M1：runbook §5 指向事故工序的临时集群做法，旧命令保留为禁止形态。
  const rb5 = rb.split('## §5 回滚')[1]?.split('## §6')[0] ?? '';
  assert.ok(rb5.length > 0, 'runbook §5 可定位');
  assert.match(rb5, /§20\.0/, 'runbook §5 指向 §20.0 事故恢复顺序的临时集群步骤');
  assert.match(rb5, /冻结契约 §0\.3-4/, 'runbook §5 写明冻结契约（pg_restore 从不打正在服务的库）');
  assert.match(rb5, /# 禁止：/, 'runbook §5 原命令保留为「# 禁止：」反例');
  // M2：backup §6 方式 A 标注禁止，恢复示例改临时集群 createdb + pg_restore -p 55433。
  const bk6 = bk.split('## 6 手动全栈快照')[1]?.split('## 7')[0] ?? '';
  assert.ok(bk6.length > 0, 'backup §6 可定位');
  assert.match(bk6, /# 禁止：/, 'backup §6 在线库命令标为「# 禁止：」反例');
  assert.match(bk6, /§7 第 3[–-]7 步|§7 第 3-7 步|§7 第 3–7 步/, 'backup §6 指向 §7 事故工序的临时集群做法');
  assert.match(bk6, /createdb[^\n]*55433/, 'backup §6 保留 createdb 到临时集群的恢复示例');
  assert.match(bk6, /pg_restore[^\n]*-p 55433/, 'backup §6 保留 pg_restore 打 55433 的安全形态');
  // 方式 B（纯文本 SQL）同样不得留在线形态：可执行行（非 # 行）出现 `psql -h localhost … flowweb_plain.sql` 即红。
  const psqlOnline = bk6.split('\n').filter((l) => !l.trimStart().startsWith('#')
    && /psql\s+-h\s+localhost[^\n]*flowweb_plain\.sql/.test(l));
  assert.deepEqual(psqlOnline, [], `backup §6 方式 B 不得留在线形态（必须 -h /tmp -p 55433）：\n${psqlOnline.join('\n')}`);

  // M3：两文档第 9 步都含显式 REDIS_URL 的**可执行命令行**（不是只在注释里）——事故窗 apps/api/.env 没有 REDIS_URL= 键。
  const redisCmd = /REDIS_URL=redis:\/\/127\.0\.0\.1:6379\/0\s+node\s+scripts\/clear-bull-prefix\.mjs/;
  const bk9 = bk.split('9. **清掉 `REDIS_URL`')[1]?.split('10. **删锁')[0] ?? '';
  const rb9 = rb.split('9. **清掉 `REDIS_URL`')[1]?.split('10. **删锁')[0] ?? '';
  for (const [name, s9] of [['full-stack-backup.md', bk9], ['collab-ops-runbook.md', rb9]]) {
    assert.ok(s9.length > 0, `${name} 第 9 步段落可定位`);
    const cmdLine = s9.split('\n').find((l) => !l.trimStart().startsWith('#') && redisCmd.test(l));
    assert.ok(cmdLine, `${name} 第 9 步必须有显式 REDIS_URL 的可执行命令行（不是只在注释里）`);
    assert.match(s9, /只有 `?REDIS_HOST`?\/`?REDIS_PORT`?/, `${name} 第 9 步写明窗口实证形态（只有 REDIS_HOST/REDIS_PORT）`);
    assert.match(s9, /exit 2/, `${name} 第 9 步保留脚本 fail-closed 口径`);
  }

  // M4：两文档第 8 步都补服务器上当前发布物的迁移目录列表命令（操作者先比的对象）。
  const bk8 = bk.split('8. **只读比对迁移名集合')[1]?.split('正向三步')[0] ?? '';
  const rb8 = rb.split('8. **只读比对迁移名集合')[1]?.split('正向三步')[0] ?? '';
  for (const [name, s8] of [['full-stack-backup.md', bk8], ['collab-ops-runbook.md', rb8]]) {
    assert.ok(s8.length > 0, `${name} 第 8 步段落可定位`);
    assert.ok(
      s8.includes('/home/ubuntu/flowweb/apps/api/prisma/migrations'),
      `${name} 第 8 步必须含服务器发布物迁移目录列表命令`,
    );
    assert.match(s8, /# ② 服务器上当前发布物/, `${name} 第 8 步第二条带「服务器上当前发布物」注释`);
    assert.match(s8, /# ③ 工具侧准入用/, `${name} 第 8 步第三条带「工具侧准入用」注释`);
  }

  // M5：backup §5 已启用（2026-12-01 窗口证据），不再写当前未启用。
  const bk5Title = bk.split('## 5 PITR')[1]?.split('\n')[0] ?? '';
  assert.match(bk5Title, /已启用/, '§5 标题旁必须写已启用');
  assert.match(bk5Title, /gate-evidence\/y7-pitr-server-window\.txt/, '§5 标题旁必须引用窗口证据文件');
  const bk5 = bk.split('## 5 PITR')[1]?.split('### 5.1')[0] ?? '';
  assert.ok(!/\*\*未启用\*\*/.test(bk5), '§5 现状段不得仍写未启用');
  assert.match(bk5, /archive_mode=on/, '§5 现状段必须写 archive_mode=on');
  assert.match(bk5, /重开条件|历史与回滚/, '重开条件保留作历史/回滚说明');
  const bkHead = bk.split('\n').slice(0, 12).join('\n');
  assert.match(bkHead, /2026-12-01 窗口/, '换机注记必须写 2026-12-01 窗口重新启用');
  assert.ok(!bkHead.includes('重取前按「未启用/未在位」处置'), '换机注记不得再按未启用处置');
});
