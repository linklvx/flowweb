#!/usr/bin/env node
// Y0b-4 T14（plan TDD 纪律节 census 十组+⑪ readOnly 直写点）：collab 面生产代码普查脚本。
// 形态=check-spec-consistency.mjs 同族（grep 语义 + PASS/FAIL 明细 + exit 1）。词表按 2026-10-11
// HEAD 实际落地形态写就（先 grep 实况再写断言）——白名单④逐点列名，新增编码/桶/直写点必须同批补注。
// 退出码：0=全 PASS；1=任一 FAIL；2=结构性错误。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
// ⑬detail 白名单锚单源：schema 从 shared dist 导入（TS 源不可直接 import .ts——verify 链
// shared-build 步在前，dist 恒新；standalone 跑依赖 dist 已构建——与 check-shared-dist 同前提）。
// Y1c T5c ㉘：DOC_SCHEMA_V4 同一前提（data 键矩阵单源——apps 生产键注册面）。
import { createHash } from 'node:crypto';
import {
  TELEMETRY_DETAIL_SCHEMA, DOC_SCHEMA_V4,
  READ_MODEL_CENSUS_FILENAME, READ_MODEL_CENSUS_FIXTURE_COUNT,
  canonicalReadModelShapePayload, validateReadModelCensusEntry,
} from '../packages/shared/dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 生产文件面：apps 两端 src 下 ts/tsx，排除测试（.spec./.test.）与 test-utils 装置。 */
export function collectProductionFiles() {
  const bases = [path.join(ROOT, 'apps/api/src'), path.join(ROOT, 'apps/web/src')];
  const out = [];
  for (const base of bases) {
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      // T19：collab-harness=跨子系统收敛 harness 装置目录（provider-convergence.e2e-spec——测试
      // 基建同 test-utils 口径；.e2e-spec 命名不匹配 \.(spec|test)\. 排除模式，目录级排除收口）。
      if (e.isDirectory()) return p.includes('test-utils') || p.includes(`${path.sep}collab-harness`) ? [] : walk(p);
      return /\.(ts|tsx)$/.test(e.name) && !/\.(spec|test)\./.test(e.name) ? [p] : [];
    });
    out.push(...walk(base));
  }
  return out.sort();
}

/** 剥注释与字符串内容（保换位——报错行号可跳转）：行/块注释、'…'/"…"/`…`（含 ${} 嵌套）。
 *  正则字面量不处理（本脚本词表无 `/close(nn/` 形态，误伤面为零）。 */
export function stripCommentsAndStrings(src) {
  let out = '';
  let i = 0;
  let mode = 'code';                       // code | line | block | single | double | template
  const tplStack = [];                     // template ${} 嵌套深度栈
  let quote = '';
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (mode === 'code') {
      if (c === '/' && n === '/') { out += '  '; i += 2; mode = 'line'; continue; }
      if (c === '/' && n === '*') { out += '  '; i += 2; mode = 'block'; continue; }
      if (c === "'" || c === '"') { out += c; i += 1; mode = c === "'" ? 'single' : 'double'; quote = c; continue; }
      if (c === '`') { out += c; i += 1; mode = 'template'; tplStack.push(0); continue; }
      out += c; i += 1;
    } else if (mode === 'line') {
      if (c === '\n') { out += '\n'; mode = 'code'; } i += 1;
    } else if (mode === 'block') {
      if (c === '*' && n === '/') { out += '  '; i += 2; mode = 'code'; continue; }
      out += c === '\n' ? '\n' : ' '; i += 1;
    } else if (mode === 'single' || mode === 'double') {
      if (c === '\\') { out += '  '; i += 2; continue; }
      if (c === quote) { out += quote; i += 1; mode = 'code'; continue; }
      out += c === '\n' ? '\n' : ' '; i += 1;
    } else {                                // template（栈帧=0 模板文本/＞0 插值花括号深度）
      const frame = tplStack[tplStack.length - 1];
      if (frame === 0) {                    // 模板文本：内容剥为空格（`${` 入插值、反引号出栈）
        if (c === '\\') { out += '  '; i += 2; continue; }
        if (c === '`') { out += '`'; i += 1; tplStack.pop(); if (!tplStack.length) mode = 'code'; continue; }
        if (c === '$' && n === '{') { out += '  '; i += 2; tplStack[tplStack.length - 1] = 1; continue; }
        out += c === '\n' ? '\n' : ' '; i += 1;
      } else {                              // 插值体：代码按原文透传（嵌套字符串/行注释/模板局部处理）
        if (c === '{') { tplStack[tplStack.length - 1] += 1; out += c; i += 1; continue; }
        if (c === '}') {
          // T34（§0.6 偏离 53）：插值自身闭合 `}`（frame 1→0）置空格——`${` 开括号上方已剥为两空格，
          // closer 原样透传=每处插值一枚孤儿 `}`⇒computeBraceDepth 负漂移⇒㉒〔M〕分类假阳性
          // （intent-key/gateway/team-recharge/recharge 误标根因）。嵌套花括号（frame>1）成对透传自平衡。
          const nextFrame = (tplStack[tplStack.length - 1] -= 1);   // T35 微修（R6①）：内层 frame 遮蔽外层（:57）改名——纯改名零行为
          out += nextFrame === 0 ? ' ' : '}';
          i += 1; continue;
        }
        if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') { out += ' '; i += 1; } continue; }
        if (c === "'" || c === '"') {       // 插值内字符串：剥内容保换位
          const q = c; out += q; i += 1;
          while (i < src.length && src[i] !== q) { out += src[i] === '\n' ? '\n' : ' '; if (src[i] === '\\') { out += ' '; i += 1; } i += 1; }
          out += q; i += 1; continue;
        }
        if (c === '`') { out += '`'; i += 1; tplStack.push(0); continue; }   // 嵌套模板新帧
        out += c; i += 1;
      }
    }
  }
  return out;
}

/** ①裸 close 码命中（1008/1011/4404——backoff/终态码禁裸字面量，必须走 CollabCloseCode）。 */
export function classifyCloseLiteral(line) {
  return /close\(\s*(?:1008|1011|4404)\s*[,)]/.test(line) ? 'bare close code' : null;
}

/** ⑨.consume( 全显式 cost 纪律：省参（默认 cost=1）在生产调用面禁止——显式 `, 1)`/`, bytes)` 形态。 */
export function classifyConsumeCall(line) {
  const m = line.match(/\.consume\(([^)]*)\)/);
  if (!m) return null;
  const args = m[1].split(',').map((s) => s.trim()).filter(Boolean);
  return args.length >= 2 ? null : '省参 cost（生产调用必须显式 `, 1`/按量——禁默认参形态）';
}

/** ⑬recordCollabDiag/recordRingOnlyCollabDiag 调用点静态提取（组⑬ detail 白名单锚输入面）。
 *  raw 源扫描——type 与 detail 值均字符串字面量，stripCommentsAndStrings 会结构性剥掉（组⑦同则）；
 *  行首注释行/定义行（function recordCollabDiag(）排除；import 语句无 `(` 天然不命中。
 *  返回 { channel: 'batch'|'ring-only', type, keys, literals, line, problem }——
 *  keys=对象首层键（花括号深度 1）；简写键按变量名解析（裁定 25⑵）；展开（…）problem 报红禁入；
 *  literals=值表达式内全部字符串字面量（三元两支等静态可比面；动态值归运行时 sanitize 单源）。 */
export function extractDiagCalls(src) {
  const calls = [];
  const re = /\brecord(?:CollabDiag|RingOnlyCollabDiag)\s*\(/g;
  let m;
  while ((m = re.exec(src))) {
    if (/function\s+$/.test(src.slice(Math.max(0, m.index - 16), m.index))) continue;
    const lineStart = src.lastIndexOf('\n', m.index) + 1;
    const lineEnd = src.indexOf('\n', m.index);
    if (/^\s*(?:\/\/|\*|\/\*)/.test(src.slice(lineStart, lineEnd === -1 ? src.length : lineEnd))) continue;
    const entry = {
      channel: m[0].startsWith('recordRingOnly') ? 'ring-only' : 'batch',
      type: null,
      keys: [],
      literals: {},
      line: src.slice(0, m.index).split('\n').length,
      problem: null,
    };
    let i = m.index + m[0].length;
    const ws = () => { while (i < src.length && /\s/.test(src[i])) i += 1; };
    /** 值表达式扫描：跨到首层 `,`/`}`（嵌套 ()[]{ } 计深；字符串字面量整体跳过并可选收集；模板串跳过不收集） */
    const skipValue = (lits) => {
      let d = 0;
      while (i < src.length) {
        const c = src[i];
        if (c === "'" || c === '"' || c === '`') {
          const end = src.indexOf(c, i + 1);
          if (end === -1) { i = src.length; return; }
          if (lits && c !== '`') lits.push(src.slice(i + 1, end));
          i = end + 1;
          continue;
        }
        if (c === '(' || c === '[' || c === '{') { d += 1; i += 1; continue; }
        if (c === ')' || c === ']') { d -= 1; i += 1; continue; }
        if (c === '}') { if (d === 0) return; d -= 1; i += 1; continue; }
        if (c === ',' && d === 0) return;
        i += 1;
      }
    };
    ws();
    if (src[i] === "'" || src[i] === '"') {
      const end = src.indexOf(src[i], i + 1);
      entry.type = src.slice(i + 1, end);
      i = end + 1;
    } else {
      entry.problem = 'type 非字符串字面量（锚不可静态校验）';
    }
    ws();
    if (src[i] === ',') {
      i += 1;
      ws();
      if (src[i] !== '{') entry.problem = entry.problem ?? 'detail 非对象字面量（须 { … } 形态）';
      else {
        i += 1;
        for (;;) {
          ws();
          if (i >= src.length) { entry.problem = entry.problem ?? 'detail 对象未闭合'; break; }
          if (src[i] === '}') { i += 1; break; }
          if (src.startsWith('...', i)) {
            entry.problem = 'detail 展开禁入（裁定 25⑵——键集不可静态校验）';
            i += 3;
            skipValue();
            continue;
          }
          let key = null;
          if (src[i] === "'" || src[i] === '"') {
            const end = src.indexOf(src[i], i + 1);
            key = src.slice(i + 1, end);
            i = end + 1;
          } else {
            const km = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
            if (km) { key = km[0]; i += km[0].length; }
          }
          if (key === null) { entry.problem = entry.problem ?? 'detail 键不可解析'; skipValue(); continue; }
          entry.keys.push(key);
          ws();
          if (src[i] === ':') {
            i += 1;
            const lits = [];
            skipValue(lits);
            if (lits.length) entry.literals[key] = lits;
          }
          ws();
          if (src[i] === ',') { i += 1; continue; }
          if (src[i] === '}') { i += 1; break; }
          // 既非分隔符——顺推防死循环
          skipValue();
        }
      }
    }
    calls.push(entry);
  }
  return calls;
}

const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

/** ── Y0c T2 组⑭⑮ helpers ──
 *  ⑮闭包边解析：仅认 ./ ../ 起头的相对 spec（apps/api 生产 import 实况=相对路径+包名两态——
 *  tsconfig 无 paths alias、@flowweb/shared 经 grep 实证零 yjs/hocuspocus/applyUpdate 依赖，
 *  包名即闭包边界停）；候选 .ts/.tsx/index.ts/index.tsx。 */
export function resolveRelativeImport(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    try { if (fs.statSync(cand).isFile()) return cand; } catch { /* 试下一候选 */ }
  }
  return null;
}

/** import 边行级提取：raw 行抽 spec，stripped 同行须仍有 from/require/import 骨架——
 *  注释/字符串里的伪 import 被剥离器结构性消失（组⑦特例的行级反用）。多行 import 的尾行
 *  `} from './x';` 原样命中；export-from 同算边（barrel 再导出拉文件入闭包）。 */
const IMPORT_EDGE_RE = /\bfrom\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/;
export function extractImportSpec(rawLine, strippedLine) {
  if (!/\b(?:from|require|import)\b/.test(strippedLine)) return null;
  const m = IMPORT_EDGE_RE.exec(rawLine);
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

/** ⑮闭包收集：roots 出发沿相对 import 边传递收集（含 export-from）；resolve 命中立闭包外
 *  （包边界）不追踪；环安全（seen 去重）。files=Map<file,{raw,stripped}>（main 的 byFile）。 */
export function collectImportClosure(roots, files, resolve = resolveRelativeImport) {
  const seen = new Set();
  const queue = [...roots];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f) || !files.has(f)) continue;
    seen.add(f);
    const { raw, stripped } = files.get(f);
    const rawLines = raw.split('\n');
    const stLines = stripped.split('\n');
    for (let i = 0; i < rawLines.length; i += 1) {
      const spec = extractImportSpec(rawLines[i], stLines[i] ?? '');
      if (!spec) continue;
      const target = resolve(f, spec);
      if (target && files.has(target) && !seen.has(target)) queue.push(target);
    }
  }
  return seen;
}

/** ⑮禁令符号判定（Z43 符号级）：openDirectConnection（方法引用）/applyUpdate（含 V2 变体——
 *  同族写通道）。yjs 纯函数（mergeUpdates/encodeStateAsUpdate/decodeStateVector）天然不在
 *  禁令词表=放行（另行白名单登记）。 */
export function classifyWorkerBannedSymbol(line) {
  if (/\bopenDirectConnection\b/.test(line)) return 'openDirectConnection';
  if (/\bapplyUpdate(?:V2)?\b/.test(line)) return 'applyUpdate';
  return null;
}

/** ⑮@hocuspocus/server import 判定：raw 行含包名字面量 ∧ stripped 同行仍有 import 骨架
 *  （剥串器保引号、内容置换为空格——骨架须配 `['"][^'"]*['"]` 非相邻空引号；注释提及/
 *  字符串值形态放行——同 extractImportSpec 反伪机制）。 */
export function isHocuspocusServerImport(rawLine, strippedLine) {
  if (!/['"]@hocuspocus\/server['"]/.test(rawLine)) return false;
  return /\b(?:from|require|import)\s*[(\s]*['"][^'"]*['"]/.test(strippedLine);
}

/** ⑮登记红对账（元纪律⑥预登记红机制）：hits 与 registered 须精确双向相等——
 *  命中未登记=unregistered（FAIL）/登记命中缺失=stale（转绿达成→须显式移除登记，防陈旧
 *  登记吞回归）/同键计数不等=drift（FAIL）。 */
export function reconcileRegisteredRed(hits, registered) {
  const unregistered = [];
  const drift = [];
  const stale = [];
  for (const [f, syms] of Object.entries(hits)) {
    for (const [sym, n] of Object.entries(syms)) {
      const reg = registered[f]?.[sym];
      if (!reg) unregistered.push({ file: f, symbol: sym, n });
      else if (reg.n !== n) drift.push({ file: f, symbol: sym, want: reg.n, n });
    }
  }
  for (const [f, syms] of Object.entries(registered)) {
    for (const [sym, reg] of Object.entries(syms)) {
      if (!hits[f]?.[sym]) stale.push({ file: f, symbol: sym, until: reg.until });
    }
  }
  return { unregistered, drift, stale };
}

/** ── Y0c T3 组㉑㉒ helpers ──
 *  ㉒process.env 直读键提取（stripped 行级，matchAll 逐出现计数——同行多读点全可见，T3 评审
 *  I-1a：line.match 无 g 标志曾漏报同行第二读点）：process.env.KEY 与 process.env['KEY']/
 *  ["KEY"] 两形态归一键名，返回键名数组（出现序；重复键多元素=按出现次数计数）；整对象形态
 *  （safeParse(process.env)/const env = process.env——env 单源 config/env.ts 入口本体）不归键
 *  =词表外（Z79 裸读面指「按键裸读」，单源入口是判据本原）。T34 起 env.ts 唯一命中=validateEnv
 *  成功后的字面量写回 `process.env.NODE_ENV =`（Z45② 单源写回点——白名单登记，读写同则命中）。
 *  动态方括号键边界（T3 评审 I-1b）：process.env[<非字面量>]（process.env[feature]/
 *  process.env[key]——键静态不可知）不进键级对账（键级词表原理上无法命中），由
 *  countDynamicEnvAccess 计数进 advisory（读/写两态同报——main.ts DB 配置预热为动态键写点
 *  实况）；T34 归属核定=运行期动态键设计使然（feature flag/预热白名单门/admin 面），advisory
 *  口径维持。 */
const PROCESS_ENV_KEY_RE = /process\.env\.([A-Za-z_$][\w$]*)|process\.env\[\s*['"]([^'"]+)['"]\s*\]/g;
export function extractProcessEnvKeys(line) {
  return [...line.matchAll(PROCESS_ENV_KEY_RE)].map((m) => m[1] ?? m[2]);
}

const PROCESS_ENV_DYN_RE = /process\.env\[\s*[^'"\]]/g;
export function countDynamicEnvAccess(line) {
  return [...line.matchAll(PROCESS_ENV_DYN_RE)].length;
}

/** ㉒{} 净深累计（输入须先经剥离器——本 helper 不剥串）：行扫描前缀深度=0 ⇔ 模块顶层
 *  执行位（Z79 违规面=模块加载期读）；>0 ⇔ 类/方法体内（允许面候选）。advisory 标注用，
 *  非执法（执法=白名单+登记红对账）。 */
export function computeBraceDepth(text) {
  let d = 0;
  for (const c of text) { if (c === '{') d += 1; else if (c === '}') d -= 1; }
  return d;
}

/** ㉑.env 键集解析：KEY=VALUE 行取 KEY（首段）；# 注释与空行忽略。仅取键集（值不进
 *  census——禁密钥落日志/报告）。 */
export function parseDotEnvKeys(text) {
  return text.split('\n').flatMap((l) => {
    const t = l.trim();
    if (!t || t.startsWith('#')) return [];
    const i = t.indexOf('=');
    return i > 0 ? [t.slice(0, i).trim()] : [];
  });
}

/** ㉑ecosystem.config.cjs env 块键集：多 app env 键并集（T30 双进程后两 app 各自 env 块——
 *  并集=分叉键须显式登记的判定面）。apps 非数组/缺 apps=结构性错误上抛（main 捕获 exit 2）。 */
export function ecosystemEnvKeys(mod) {
  if (!Array.isArray(mod?.apps)) throw new Error('ecosystem.config.cjs 结构性错误（apps 非数组）');
  return [...new Set(mod.apps.flatMap((a) => Object.keys(a.env ?? {})))];
}

/** ── Y0c T6 组㉔ helpers（Z58 双等价索引 census——Y0b-4 偏离 52 门禁化） ──
 *  机制=纯静态两半：schema.prisma 全部唯一声明（@@unique 块级+字段级 @unique）按 Prisma 命名
 *  规则拼生成唯一索引名（<Model>_<col1>_<col2>_key）→ 与 deployment-db-baseline.md raw unique
 *  对象锚（```json raw-indexes fenced 块）比对——full（非 partial）手写唯一同表同列集⇒红
 *  duplicate-equivalent-index（双等价索引=同名不同写法语义等价，重复占用写入放大——偏离 52 形态）。
 *  partial unique（WHERE 子集语义）与 full @@unique 不等价不判红；deliberate constraint 形态
 *  （=schema @@unique 的 DB 物化登记，CanvasDocUpdate 先例）豁免但 schema 失配即 stale。 */

/** schema.prisma 唯一声明解析。模型边界=model 行起 `}` 行止（Prisma DSL 无嵌套块）；列别名 @map
 *  本 schema 零使用（Z58 静态近似——引入时同批补注）；@@unique 可选 map 参不参与命名（本 schema 无）。 */
export function parsePrismaUniques(schemaText) {
  const out = [];
  let model = null;
  for (const line of schemaText.split('\n')) {
    const t = line.trim();
    const mModel = /^model\s+([A-Za-z_]\w*)\s*\{/.exec(t);
    if (mModel) { model = mModel[1]; continue; }
    if (model && t === '}') { model = null; continue; }
    if (!model) continue;
    const mBlock = /@@unique\(\s*\[([^\]]*)\]/.exec(t);
    if (mBlock) {
      const columns = mBlock[1].split(',').map((s) => s.trim()).filter(Boolean);
      out.push({ model, columns, name: `${model}_${columns.join('_')}_key` });
      continue;
    }
    const mField = /^([A-Za-z_]\w*)\s+[A-Za-z_\[]/.exec(t);
    if (mField && /(^|\s)@unique\b/.test(t)) {
      out.push({ model, columns: [mField[1]], name: `${model}_${mField[1]}_key` });
    }
  }
  return out;
}

/** baseline md raw unique 对象锚解析：取 info string 含 raw-indexes 标记的 fenced json 块；
 *  缺块/坏 JSON 上抛（main 转 exit 2——锚是断言面，静默缺失=假绿禁入）。 */
export function parseRawIndexAnchor(mdText) {
  const m = /```json[ \t]+[^\n]*raw-indexes[^\n]*\n([\s\S]*?)\n```/.exec(mdText);
  if (!m) throw new Error('deployment-db-baseline.md 缺 raw-indexes 机器锚（```json raw-indexes fenced 块）');
  return JSON.parse(m[1]);
}

/** 双等价判定（列集相等按排序归一——列序无关）。返回 { violations, staleDeliberate }：
 *  - violations：full raw unique（unique∧!partial）与生成唯一同表同列集且非 deliberate
 *    ⇒ { code:'duplicate-equivalent-index', raw, generated, table, columns }；
 *  - staleDeliberate：deliberate 豁免登记在 schema 已无对应生成唯一（登记须撤防陈旧豁免吞红）。 */
export function findEquivalentIndexes(generated, raws) {
  const violations = [];
  const staleDeliberate = [];
  const keyOf = (table, columns) => `${table}(${columns.map((c) => c.trim()).sort().join(',')})`;
  const genByKey = new Map(generated.map((g) => [keyOf(g.model, g.columns), g]));
  for (const r of raws) {
    if (!r.unique || r.partial) continue;
    const g = genByKey.get(keyOf(r.table, r.columns));
    if (r.deliberate) {
      if (!g) staleDeliberate.push(r.name);
      continue;
    }
    if (g) violations.push({ code: 'duplicate-equivalent-index', raw: r.name, generated: g.name, table: r.table, columns: r.columns });
  }
  return { violations, staleDeliberate };
}

/** ── Y1c T5c helpers（组㉘㉙㉚㉛㉜㉝——未分类新字段/服务端读者/裸 docName/doc.exec 触碰面/
 *  Y.applyUpdate 消费面/DirectConnection；每组纯 helper 负控见 check-collab-census.test.mjs。
 *  评审 Minor#3：六组违规明细统一 file:line 粒度（对齐既有组 scanLines 三元组）——helper 返回
 *  行号数组/键行条目，reconcile 输出 :line；仅「白名单点消失」（文件零命中=无行号可标）保持
 *  文件级） ──
 *  ㉘跳串器（对象键/字符串字面量在剥离面结构性消失——组⑦ raw 同则）；行级注释过滤。 */
function skipRawString(src, i) {
  const q = src[i];
  i += 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === q) return i + 1;
    i += 1;
  }
  return i;
}

/** ㉘nodes data 写面静态键提取（raw 扫描+注释行过滤）：applyNodeDataPatch(id, { key: … })
 *  对象字面量首层键（含跨行对象）+ data.set('key', …) 字面量键。动态键（data.set(k, v)——键
 *  静态不可知）不计：运行时字段校验归 T24 gate（本组=注册面静态门）。返回 {key,line}[] 出现
 *  序列（重复键多元素——按出现序，去重归对账面；line=键所在行 1 起——违规明细可定位，评审
 *  Minor#3 粒度对齐既有组 file:line）。 */
export function extractNodeDataWriteKeys(src) {
  const keys = [];
  const isCommentLine = (l) => /^\s*(?:\/\/|\*|\/\*)/.test(l);
  const lineAt = (idx) => {
    const start = src.lastIndexOf('\n', idx) + 1;
    const end = src.indexOf('\n', idx);
    return src.slice(start, end === -1 ? src.length : end);
  };
  const lineOf = (idx) => src.slice(0, idx).split('\n').length;   // 1 起行号
  const re = /applyNodeDataPatch\s*\(|\bdata\.set\(\s*['"]([\w$-]+)['"]\s*,/g;
  let m;
  while ((m = re.exec(src))) {
    if (isCommentLine(lineAt(m.index))) continue;
    if (m[1] !== undefined) { keys.push({ key: m[1], line: lineOf(m.index) }); continue; }
    // applyNodeDataPatch(：逐字扫描定位对象字面量参（首参=nodeId 标识符；跳过字符串/嵌套括号）
    let i = m.index + m[0].length;
    let depth = 0;
    let sawComma = false;
    let objStart = -1;
    for (; i < src.length; i++) {
      const c = src[i];
      if (c === '"' || c === "'" || c === '`') { i = skipRawString(src, i) - 1; continue; }
      if (c === '(' || c === '[') { depth += 1; continue; }
      if (c === ')' && depth === 0) break;                        // 调用闭合——无对象参（patch 变量形态）
      if (c === ')' || c === ']') { depth -= 1; continue; }
      if (c === ',' && depth === 0) { sawComma = true; continue; }
      if (c === '{' && sawComma) { objStart = i; break; }         // 第二参=patch 对象
    }
    if (objStart === -1) continue;
    // 对象首层键解析（extractDiagCalls detail 同族：字符串键/标识符键/简写键；展开与计算键跳值）
    i = objStart + 1;
    for (;;) {
      while (i < src.length && /\s/.test(src[i])) i += 1;
      if (i >= src.length) break;
      if (src[i] === '}') break;
      if (src.startsWith('...', i)) {                              // 展开——键不可静态知，跳值
        i += 3;
        i = skipValueRaw(src, i);
        continue;
      }
      let key = null;
      if (src[i] === "'" || src[i] === '"') {
        const end = src.indexOf(src[i], i + 1);
        if (end === -1) break;
        key = src.slice(i + 1, end);
        i = end + 1;
      } else {
        const km = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
        if (km) { key = km[0]; i += km[0].length; }
      }
      if (key === null) { i = skipValueRaw(src, i); continue; }
      keys.push({ key, line: lineOf(i) });
      while (i < src.length && /\s/.test(src[i])) i += 1;
      if (src[i] === ':') i = skipValueRaw(src, i);                // 值表达式整体跳过（嵌套对象不递归——首层域）
      if (src[i] === ',') { i += 1; continue; }
      if (src[i] === '}') break;
      i = skipValueRaw(src, i);                                    // 简写键（无值冒号）——顺推防死循环
    }
  }
  return keys;
  /** 值表达式扫描：跨到首层 `,`/`}`（嵌套 ()[]{} 计深；字符串整体跳过）。返回停位。 */
  function skipValueRaw(s, i) {
    let d = 0;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === '"' || c === "'" || c === '`') { i = skipRawString(s, i) - 1; continue; }
      if (c === '(' || c === '[' || c === '{') { d += 1; continue; }
      if (c === ')' || c === ']') { if (d === 0) return i; d -= 1; continue; }
      if (c === '}') { if (d === 0) return i; d -= 1; continue; }
      if (c === ',' && d === 0) return i;
    }
    return i;
  }
}

/** ㉘注册对账：collected（{key,line}[]——main 侧附 file）键 ⊆ allowed 集——集外键=未分类新字段
 *  红（未入册即红）；违规项按 key 去重保留首个出现（file:line 可定位）。 */
export function reconcileKeyRegistry(collected, allowed) {
  const seen = new Set();
  const violations = [];
  for (const e of collected) {
    if (allowed.has(e.key) || seen.has(e.key)) continue;
    seen.add(e.key);
    violations.push(e);
  }
  return violations;
}

/** 通用计数白名单对账（㉙㉚㉛㉜㉝共用——④同则三分）：白名单外新调用点红/计数漂移红/白名单点
 *  消失红。occurrences: file→行号数组（同行多次=多元素——违规明细带 :line 可定位，评审 Minor#3
 *  粒度对齐既有组；「点消失」=该文件零命中=无行号可标，文件级）；whitelist: file→n。 */
export function reconcileCountWhitelist(occurrences, whitelist, label) {
  const details = [];
  for (const [f, lines] of Object.entries(occurrences)) {
    const want = whitelist[f];
    if (want === undefined) details.push(`白名单外${label}调用点 ${f}:${lines.join(',')}（清单外新增即红）`);
    else if (want !== lines.length) details.push(`${label}白名单计数漂移 ${f}: 期望 ${want} 实际 ${lines.length}（:${lines.join(',')}）`);
  }
  for (const f of Object.keys(whitelist)) if (!occurrences[f]) details.push(`${label}白名单点消失 ${f}（清单需同步）`);
  return details;
}

/** 行号扫描（㉙㉜㉝ stripped 面共用）：regex 逐行 matchAll 计出现并记 1 起行号（同行多次=多元素）。
 *  注：跨行 `\s*` 形态（如 openDirectConnection\\s*\\( 拆行写）行级扫描不可见——计数下降=漂移红
 *  可见（现状零拆行调用，实测等值）。 */
export function findLineOccurrences(text, re) {
  const lines = [];
  text.split('\n').forEach((l, idx) => {
    for (const _ of l.matchAll(re)) lines.push(idx + 1);
  });
  return lines;
}

/** ㉚裸 docName 构造行号：raw 扫描 `` `project:${` `` 字面量模板出现行（行级注释过滤——模板串
 *  前缀在剥离面结构性消失故用 raw 面；census ⑦ 分类口径：Yjs 寻址+报错消息+日志/遥测+Socket.IO
 *  room 同字面模式全计，注释不计；同行多次=多元素——违规明细可定位）。 */
export function findBareProjectDocNameLines(src) {
  const lines = [];
  src.split('\n').forEach((line, idx) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
    for (const _ of line.matchAll(/project:\$\{/g)) lines.push(idx + 1);
  });
  return lines;
}

/** ㉛doc.exec 触碰行号：raw 扫描+行级注释过滤（`'exec'` 字面量在剥离面结构性消失——组⑦ raw
 *  同则）——getMap('exec') 出现行（同行两次计两元素——vacuum 等价校验实况）。 */
export function findExecMapAccessLines(src) {
  const lines = [];
  src.split('\n').forEach((line, idx) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
    for (const _ of line.matchAll(/getMap\(\s*['"]exec['"]\s*\)/g)) lines.push(idx + 1);
  });
  return lines;
}

/** ⑭withDoc 登记对账：counts（file→命中数）对 WITHDOC_REGISTRY（file→{三态→数}）——
 *  未登记文件=红（防新增调用点漏登记）/分类合计≠命中数=漂移（红）/登记文件命中消失=红
 *  （清单需同步——④同则）。 */
export function reconcileWithDocRegistry(counts, registry) {
  const details = [];
  for (const [f, n] of Object.entries(counts)) {
    const reg = registry[f];
    if (!reg) { details.push(`未登记 withDoc 调用点 ${f} ×${n}`); continue; }
    const want = Object.values(reg).reduce((a, b) => a + b, 0);
    if (want !== n) details.push(`登记计数漂移 ${f}: 登记合计 ${want} 实际 ${n}`);
  }
  for (const f of Object.keys(registry)) if (!counts[f]) details.push(`登记点消失 ${f}（B4 v2 清单需同步）`);
  return details;
}

/** ④encodeStateAsUpdate 生产白名单（现行清单——2026-10-11 实况逐点列名+Y0b-5 T6 增补；新增编码点必须同批补注）：
 *  gate-canvas-state ×1=A0-0 门禁画布种子构造（种子编码非测量）；
 *  canvas-doc-update.repository ×2=compact 快照重编码+tombstone delete set 余量测量（Y0b-5 T10——
 *   全 SV 滤零 structs 段的近似编码，compact ≥60s 时间门内成本有界）；
 *  collab-shrink.service ×6=Y4a T2 export-fresh 重建态编码（rebuildDocFaithful 单源产物）/export-fresh 落地校验/shrink 影子预演（apply 进 scratch+预演结果编码）
 *   /shrink 写后校准（recalibrate truth）/vacuum 真空编码（newDoc 落库快照——T9a）；
 *  collab-doc-registry.service ×3=装载真值（cheap≥soft 才实测）/vacuum residue 评估（全根真空重建
 *   编码）/over 检查 measureTruth（冷却窗外实测）——T41 W3a 随 DocRegistry 域自 collab.gateway 迁移
 *   （loadDocument/updateResidue/measureTruth 三点同文件同计数，条目换宿主）；
 *  project.service ×1=项目创建种子快照；
 *  canvas.service ×1=Y1c T7 genesis 双路之二建头种子编码（POST /canvases 同事务补建头集——与
 *   project.service ×1 同族；编码点留 service 侧=建头 helper 收 Buffer 种子单参〔勘误方案 B·裁定 4〕）；
 *  web canvasCollabRuntime ×2=客户端漂移 idle 实测自校准/measureLocalDocNow 同步实测（判据④超大兜底）；
 *   Y5 T14：旧层 buildCacheRecord 本地缓存快照编码随旧 per-tab 快照层整层退役删除（3→2）；
 *  web canvas-local-backup ×1=本地备份双产物导出编码（Y0b-5 T6——.yjs 可回灌产物）；
 *  web local-yjs-store ×2=Y5 T4 策略模块文档库半边（EMPTY_DOC_ENCODE_BYTES 模块级一次测量/
 *   computeDiffBytes 差分字节原始值——判据量法，非装载写回）。 */
const ENCODE_WHITELIST = {
  'apps/api/src/gate-canvas-state.ts': 1,
  'apps/api/src/modules/collab/canvas-doc-update.repository.ts': 2,   // Y1c T11：compact 快照重编码+tombstone 余量测量（懒建档种子编码随 state 列退役删除——3→2）
  'apps/api/src/modules/collab/collab-shrink.service.ts': 7,   // Y4a T5：+1=逐块化块预演量法 temp doc 快照编码（measureFrames——量完即弃；Y4a T2 export-fresh 重建态编码/落地校验/影子预演/写后校准/vacuum 真空编码同批不变）
  'apps/api/src/modules/collab/collab-doc-registry.service.ts': 3,   // T41 W3a：原 collab.gateway ×3 随域迁（装载真值/residue/measureTruth——同计数换宿主）
  'apps/api/src/modules/project/project.service.ts': 1,
  'apps/api/src/modules/canvas/canvas.service.ts': 1,   // Y1c T7：genesis 双路之二建头种子（project.service 同族）
  'apps/web/src/stores/canvasCollabRuntime.ts': 2,   // Y5 T14：旧层 buildCacheRecord 编码随旧层退役（3→2）
  'apps/web/src/collab/canvas-local-backup.ts': 1,
  'apps/api/src/modules/collab/collab-recovery-import.service.ts': 4,   // Y4a T5：+1=effectiveDeletions 块预演量法 temp doc 快照编码（measureDeletionFrames——量完即弃；Y1c T25 候选 clone 快照/temp diff/commitDiff 三点不变）
  'apps/api/src/modules/collab/collab-maintenance.service.ts': 2,   // Y1c T27：维护 REBUILDING canonical 新代快照编码（fresh clientID rebuild payload——§6.6）→Y6 T9：+1=buildRestorePayload 恢复重建编码（快照行字节经 rebuildDocFaithful 后 encode——§3.3.2）
  'apps/api/src/modules/collab/collab-project-actor.service.ts': 1,   // Y1c T27 收尾 M-b：replay derive 基线 clone 编码（memo 轮间复用——load 档）
  'apps/api/src/modules/collab/collab-replay-canary.service.ts': 1,   // C2-2a：canary 捕获 canonical hash 编码（冻结临界区活 doc encodeStateAsUpdate——compact stateHash 同口径，快照权威读非装载面）
  'apps/web/src/stores/timelineUndo.ts': 2,   // Y4a T4：撤销闸量法 temp doc 快照编码 ×2（measureChunkFrames+两帧量法/temp doc 两级自检——量法忠实性装置：applyUpdate 之后 temp.clientID=live.clientID；量完即弃非装载非写回）
  'apps/web/src/collab/local-yjs-store.ts': 2,   // Y5 T4：EMPTY_DOC_ENCODE_BYTES 模块级一次常量+computeDiffBytes 差分原始 byteLength（判据量法，非装载/写回）
};

const results = [];
function report(id, title, pass, details) {
  results.push({ id, title, pass, details });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id} ${title}`);
  for (const d of details) console.log(`      - ${d}`);
}

function isMain() { return process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href; }

if (isMain()) {
  const files = collectProductionFiles();
  if (!files.length) { console.error('check-collab-census: 结构性错误（exit 2）——生产文件面为空'); process.exit(2); }
  const byFile = new Map(files.map((p) => {
    const src = fs.readFileSync(p, 'utf8');
    return [p, { raw: src, stripped: stripCommentsAndStrings(src) }];
  }));
  const relOf = (p) => rel(p);
  const scanLines = (p, use, fn) => {
    const hits = [];
    (use === 'stripped' ? byFile.get(p).stripped : byFile.get(p).raw).split('\n').forEach((l, idx) => {
      const r = fn(l, p);
      if (r) hits.push({ file: relOf(p), line: idx + 1, text: l.trim(), why: r });
    });
    return hits;
  };

  // ①close(1008|1011|4404) 裸字面量清零（生产——注释/字符串/help 文本不拦）
  {
    const hits = files.flatMap((p) => scanLines(p, 'stripped', (l) => classifyCloseLiteral(l)));
    report('①', 'close(1008|1011|4404) 裸字面量清零（须走 CollabCloseCode+hardClose）', hits.length === 0, hits.map((h) => `${h.file}:${h.line} ${h.text}`));
  }
  // ②Connection.close( 应用侧清零（P7：库 Connection.close 丢 code——须 webSocket.close 先行）
  {
    const hits = files.flatMap((p) => scanLines(p, 'stripped', (l) =>
      /(?:connection|conn|directConn\w*)\.close\(/.test(l) ? 'Connection.close( 应用侧调用（P7：webSocket.close 先行）' : null));
    report('②', 'Connection.close( 应用侧清零（库内部调用不在此面）', hits.length === 0, hits.map((h) => `${h.file}:${h.line} ${h.text}`));
  }
  // ③frame[0]/update[0] 字节猜型清零（判型=readFrameType 库解析单源）
  {
    const hits = files.flatMap((p) => scanLines(p, 'stripped', (l) =>
      /(?:frame|update)\[0\]/.test(l) ? '字节猜型（禁 frame[0]/update[0]——readFrameType 单源）' : null));
    report('③', 'frame[0]|update[0] 字节猜型清零', hits.length === 0, hits.map((h) => `${h.file}:${h.line} ${h.text}`));
  }
  // ④encodeStateAsUpdate 生产白名单外清零（白名单逐点列名见 ENCODE_WHITELIST 注释）
  {
    const details = [];
    const counts = new Map();
    for (const p of files) {
      const n = (byFile.get(p).stripped.match(/encodeStateAsUpdate/g) ?? []).length;
      if (n) counts.set(relOf(p), n);
    }
    for (const [f, n] of counts) {
      const want = ENCODE_WHITELIST[f];
      if (want === undefined) details.push(`白名单外命中 ${f} ×${n}`);
      else if (want !== n) details.push(`白名单计数漂移 ${f}: 期望 ${want} 实际 ${n}`);
    }
    for (const f of Object.keys(ENCODE_WHITELIST)) if (!counts.has(f)) details.push(`白名单点消失 ${f}（清单需同步）`);
    report('④', `encodeStateAsUpdate 生产白名单外清零（现行 ${Object.values(ENCODE_WHITELIST).reduce((a, b) => a + b, 0)} 点/${Object.keys(ENCODE_WHITELIST).length} 文件）`, details.length === 0, details);
  }
  // ⑤.bufferedAmount 生产读点唯一=wrapBackpressure（T41 W3b 锚随迁：wrapBackpressure 随域迁
  //  collab-session-guard.service——目标文件切换同批〔偏离 66 族载体适配〕。扫描词面收窄 `bufferedAmount`→
  //  `.bufferedAmount`〔属性读=生产读点〕：gateway CollabConnection 结构面 `bufferedAmount?: number` 类型
  //  声明留 gateway〔W3a 共消费类型裁决〕，裸词扫描会双命中=假红；`.bufferedAmount` 精确隔离读点，commit 披露）
  {
    const filesHit = files.filter((p) => byFile.get(p).stripped.includes('.bufferedAmount')).map(relOf);
    report('⑤', '.bufferedAmount 生产读点唯一=collab-session-guard.service.ts（wrapBackpressure）', filesHit.length === 1 && filesHit[0] === 'apps/api/src/modules/collab/collab-session-guard.service.ts',
      filesHit.map((f) => `命中文件 ${f}`));
  }
  // ⑥new TokenBucket 恰四处定义点（upgrade/msg/bytes/aware——参数不同不可共实例）。T41 W3b 锚随迁：
  //  四桶构造随域迁 collab-session-guard.service 构造器——扫描目标文件切换同批（字段名四个不变）。
  {
    const sg = files.find((p) => relOf(p) === 'apps/api/src/modules/collab/collab-session-guard.service.ts');
    const lines = scanLines(sg, 'stripped', (l) => /new TokenBucket/.test(l) ? 'def' : null);
    const fields = lines.map((h) => (h.text.match(/this\.(\w+)\s*=\s*new TokenBucket/) ?? [])[1]).filter(Boolean);
    const want = ['upgradeBucket', 'msgBuckets', 'bytesBuckets', 'awareBuckets'];
    const stray = files.filter((p) => p !== sg && byFile.get(p).stripped.includes('new TokenBucket')).map(relOf);
    const pass = fields.length === 4 && want.every((w) => fields.includes(w)) && stray.length === 0;
    report('⑥', 'new TokenBucket 恰四处定义点（upgrade/msg/bytes/aware）且无库外实例', pass,
      [...(fields.length !== 4 || !want.every((w) => fields.includes(w)) ? [`实得字段集 [${fields.join(', ')}]（期望 [${want.join(', ')}]）`] : []), ...stray.map((f) => `SG 外命中 ${f}`)]);
  }
  // ⑦web setSelection(/setAwarenessField('selection' 仅 awareness.ts 去抖单点（CanvasView 经桥调用）。
  //  raw 行扫描+注释行过滤：词表本身是字符串字面量实参——字符串内容剥离后会结构性消失（⑦特例）。
  {
    const aware = 'apps/web/src/collab/awareness.ts';
    const view = 'apps/web/src/pages/canvas/components/CanvasView.tsx';
    const isCommentLine = (l) => /^\s*(?:\/\/|\*|\/\*)/.test(l);
    const fieldHits = files.filter((p) => byFile.get(p).raw.split('\n').some((l) => !isCommentLine(l) && /setAwarenessField\(\s*['"]selection['"]/.test(l))).map(relOf);
    const selHits = files.filter((p) => byFile.get(p).raw.split('\n').some((l) => !isCommentLine(l) && /setSelection\(/.test(l))).map(relOf);
    const pass = fieldHits.length === 1 && fieldHits[0] === aware && selHits.every((f) => f === aware || f === view);
    report('⑦', "setAwarenessField('selection') 仅 awareness.ts；setSelection( 仅 awareness.ts+CanvasView.tsx（经桥去抖）", pass,
      [...(fieldHits.filter((f) => f !== aware).map((f) => `selection 直写越面 ${f}`)), ...(selHits.filter((f) => f !== aware && f !== view).map((f) => `setSelection 越面 ${f}`))]);
  }
  // ⑧write-frozen 服务端清零（Y0b-4 T5 起并入 doc-status〔writeFrozen 维度〕——spec 史档注释除外=剥离面）
  {
    const hits = files.filter((p) => relOf(p).startsWith('apps/api/') && byFile.get(p).stripped.includes('write-frozen')).map(relOf);
    report('⑧', "'write-frozen' 服务端生产清零（已并入 doc-status writeFrozen 维度）", hits.length === 0, hits.map((f) => `命中 ${f}`));
  }
  // ⑨.consume( 生产调用全显式 cost（msg/aware=1、bytes=帧字节、upgrade=1——禁默认参形态）
  {
    const hits = files.flatMap((p) => scanLines(p, 'stripped', (l) => classifyConsumeCall(l)));
    report('⑨', '.consume( 生产调用全显式 cost 参数', hits.length === 0, hits.map((h) => `${h.file}:${h.line} ${h.text}——${h.why}`));
  }
  // ⑩pendingStructs 装载断言存在性（Q-O 双查——存在性检查非清零；T41 W3a 锚随迁：loadDocument
  // 降级双查+measureTruth fail-open 判据随域迁 collab-doc-registry.service——断言目标文件切换
  // 同批〔偏离 66 族载体适配，判据/正则逐字不变〕）
  {
    const gw = byFile.get(files.find((p) => relOf(p) === 'apps/api/src/modules/collab/collab-doc-registry.service.ts')).stripped;
    const hasStructs = /pendingStructs\s*!==\s*null/.test(gw);
    const hasDs = /pendingDs\s*!==\s*null/.test(gw);
    report('⑩', 'pendingStructs&&pendingDs 装载双查断言存在（loadDocument 降级可观测——Q-O）', hasStructs && hasDs,
      [...(hasStructs ? [] : ['缺 pendingStructs !== null 断言']), ...(hasDs ? [] : ['缺 pendingDs !== null 断言'])]);
  }
  // ⑪readOnly 生产直写点清单（Q-A 单源：applyWriteFreeze 唯一出口+auth connectionConfig 两点；
  // Y0b-5 T16：viewer 改 auth 期意图+connected 登记=直写 3→2）。T41 W3b 锚随迁：auth connectionConfig×2
  // （authenticateInner spool 降级/quotaFrozen）+applyWriteFreeze conn×1 随域迁 collab-session-guard.service
  // ——目标文件切换同批（设计 §8.2 ⑪「文件无关全局计数/预期零脚本改动」现场核不成立：⑪ 硬编码 gateway
  // 路径+applyWriteFreeze 体内判据，SG 公有方法无 private 修饰词⇒methodStart/applyEnd 检测同步适配，commit 披露）。
  {
    const sgPath = files.find((p) => relOf(p) === 'apps/api/src/modules/collab/collab-session-guard.service.ts');
    const sgLines = byFile.get(sgPath).stripped.split('\n');
    const configWrites = [];
    const connWrites = [];
    const strayWrites = [];
    sgLines.forEach((l, idx) => {
      for (const m of l.matchAll(/([A-Za-z_$][\w$]*)\.readOnly\s*=/g)) {
        const lhs = m[1];
        if (lhs === 'connectionConfig') configWrites.push(idx + 1);
        else if (lhs === 'conn') connWrites.push(idx + 1);
        else strayWrites.push(`${idx + 1}: ${l.trim()}`);
      }
    });
    const methodStart = sgLines.findIndex((l) => /^  applyWriteFreeze\(/.test(l));   // SG 公有方法（2 空格缩进定义——非 this. 调用）
    const applyEnd = methodStart < 0 ? -1 : sgLines.slice(methodStart + 1).findIndex((l) => /^  \}/.test(l)) + methodStart + 1;   // 方法闭合 2 空格 `}`（体内 try/catch 4 空格不误命中）
    const inApply = connWrites.length === 1 && methodStart >= 0 && connWrites[0] > methodStart && connWrites[0] < (applyEnd < 0 ? Infinity : applyEnd);
    const literalBans = files.filter((p) => /readOnly:\s*true/.test(byFile.get(p).stripped) && relOf(p).startsWith('apps/api/')).map(relOf);   // doc-status 快照 readOnly 字段防回潮（Q-A）
    const pass = configWrites.length === 2 && inApply && strayWrites.length === 0 && literalBans.length === 0;
    report('⑪', 'readOnly 直写=auth connectionConfig×2（spool 降级/quotaFrozen——viewer 走意图+connected 登记）+applyWriteFreeze×1（唯一出口）；readOnly:true 字面量清零', pass,
      [...(configWrites.length !== 2 ? [`connectionConfig.readOnly 直写 ${configWrites.length} 处（期望 2——spool 降级/quotaFrozen）`] : []),
       ...(inApply ? [] : [`conn.readOnly 直写 ${connWrites.length} 处且须恰 1 处位于 applyWriteFreeze 体内`]),
       ...strayWrites.map((s) => `越面直写 sg:${s}`),
       ...literalBans.map((f) => `readOnly: true 字面量命中 ${f}`)]);
  }

  // ⑫裸 location.reload() 白名单（Y0b-5 T6 safeReload 九处收敛——唯一裸 reload 点=safeReload 内部；
  //  其余 reload 面一律经 safeReload(reason)：unsyncedDirty 真→导出对话框不刷新。新增越权点即红）。
  {
    const RELOAD_WHITELIST = {
      'apps/web/src/stores/canvasCollabRuntime.ts': 1,   // safeReload 内部唯一裸点
    };
    const details = [];
    const counts = new Map();
    for (const p of files) {
      const n = (byFile.get(p).stripped.match(/location\.reload\(\)/g) ?? []).length;
      if (n) counts.set(relOf(p), n);
    }
    for (const [f, n] of counts) {
      const want = RELOAD_WHITELIST[f];
      if (want === undefined) details.push(`白名单外裸 location.reload() ${f} ×${n}——改道 safeReload(reason)`);
      else if (want !== n) details.push(`reload 白名单计数漂移 ${f}: 期望 ${want} 实际 ${n}`);
    }
    for (const f of Object.keys(RELOAD_WHITELIST)) if (!counts.has(f)) details.push(`reload 白名单点消失 ${f}（清单需同步）`);
    report('⑫', `裸 location.reload() 白名单=safeReload 内部唯一点（现行 ${Object.values(RELOAD_WHITELIST).reduce((a, b) => a + b, 0)} 点——9 处收敛锚）`, details.length === 0, details);
  }

  // ⑬detail 白名单锚（Y0b-5 T18 ㉒）：生产面每个 recordCollabDiag(type,detail) 调用点
  //  键集⊆TELEMETRY_DETAIL_SCHEMA[type] 允许键集 ∧ 枚举键字面量值⊆受控值域（动态值归运行时
  //  sanitize 单源——静态只判字面量）；type∈12 值封闭集两通道同判；ring-only 通道结构性永不
  //  触达服务端 sanitize 面——键域不受 schema 约束（容量预警等本地诊断自由键），仅判 type。
  //  表=shared dist 单源导入；无清单白名单——新增调用点自动生效。
  {
    const schema = TELEMETRY_DETAIL_SCHEMA;
    const details = [];
    let nBatch = 0;
    let nRing = 0;
    for (const p of files) {
      for (const c of extractDiagCalls(byFile.get(p).raw)) {
        if (c.channel === 'batch') nBatch += 1; else nRing += 1;
        const at = `${relOf(p)}:${c.line}`;
        if (c.problem) { details.push(`${at} ${c.problem}`); continue; }
        if (!(c.type in schema)) { details.push(`${at} type '${c.type}' ∉ 12 值封闭集`); continue; }
        if (c.channel !== 'batch') continue;
        const allowed = schema[c.type];
        for (const k of c.keys) if (!(k in allowed)) details.push(`${at} detail 键 '${k}' ∉ ${c.type} 允许键集`);
        for (const [k, lits] of Object.entries(c.literals)) {
          const spec = allowed[k];
          if (spec?.values) for (const v of lits) if (!spec.values.includes(v)) details.push(`${at} ${c.type}.${k} 字面量 '${v}' ∉ 受控值域`);
        }
      }
    }
    report('⑬', `detail 白名单锚：recordCollabDiag 键集⊆schema∧字面量值域⊆枚举（现行 ${nBatch} 批量点+${nRing} ring-only 点——新增调用点自动生效）`, details.length === 0, details);
  }

  // ⑳setDefaultLabels 引导层单点（Y0c T0 Z138 A 结构断言）：prom-client register 是进程级单例且
  //  clear() 连清 _defaultLabels（di-smoke.int.spec 既有 clear+注释自陈 isolate 前提——模块级调用的
  //  效果会被后续用例的 clear 静默消灭）。调用点=main.ts+main-worker.ts 两引导序列各恰 1（Y0c T26
  //  兑现 T0 注释预告「main-worker.ts 落地时同批扩白名单」/spec §0.6 偏离 34——双进程各单点，模块级
  //  调用禁入不变）。先红构造=把调用点放 store.metrics.ts 顶层⇒红。
  {
    const BOOTSTRAP_SETLABELS_FILES = {
      'apps/api/src/main.ts': 1,
      'apps/api/src/main-worker.ts': 1,
    };
    const hits = files.flatMap((p) => scanLines(p, 'stripped', (l) =>
      /setDefaultLabels\s*\(/.test(l) ? 'call' : null));
    const details = [];
    const byFileCount = {};
    for (const h of hits) byFileCount[h.file] = (byFileCount[h.file] ?? 0) + 1;
    for (const [f, n] of Object.entries(byFileCount)) {
      if (!(f in BOOTSTRAP_SETLABELS_FILES)) details.push(`引导层外命中 ${f} ×${n}（Z138 模块级禁入）`);
      else if (n !== BOOTSTRAP_SETLABELS_FILES[f]) details.push(`${f} 调用点 ${n} 处（期望恰 ${BOOTSTRAP_SETLABELS_FILES[f]}）`);
    }
    for (const f of Object.keys(BOOTSTRAP_SETLABELS_FILES)) {
      if (!byFileCount[f]) details.push(`引导文件 ${f} 缺 setDefaultLabels 调用（清单需同步）`);
    }
    report('⑳', 'setDefaultLabels 两引导序列各恰 1（main.ts+main-worker.ts——Z138 A 双进程形态，模块级禁入）', details.length === 0, details);
  }

  // ⑭withDoc 全枚举（Y0c T2，B4 v2 形态）：生产代码每个 .withDoc( 调用点都必须在登记清单
  //  （file+三态分类合计）；清单外新调用点即红（防漏登记），登记点消失即红（清单需同步——④同则）。
  //  三态=read-only（只读 doc）/write-via-writer（经门面写 API）/待收编（直写 doc——直写域收编后清零）。
  //  Y0c T12 直写收编清零：shrink（deleteNodes/预演/fillDoc）与 intent-reconcile（exec-GC）直写段
  //  改道 doc 域应用核心 applyWriteOpsToDoc/writeBatch 单点，待收编态废止。
  //  Y0c T15（A2 读写二分）重标：readServerSV/readCanvas/writeNodeData/writeExecStatus/writeBatch
  //  全部改道 withSession（collab-residency.service.ts 承载——openDirectConnection 不经 withDoc，
  //  其 worker 闭包登记见 ⑮）——两文件 withDoc 点位归零从清单移除；withDoc 保留面=非常驻「用完即走」：
  //  逐点标注（清单；行号=2026-10-14 快照 advisory，按语义定位）：
  //   collab-shrink.service.ts    shrink（deleteNodes 经 applyWriteOpsToDoc——预演 scratch 不经 withDoc）=write-via-writer
  //                               / exportFresh 源读=read-only / exportFresh fillDoc 段（经 applyWriteOpsToDoc）=write-via-writer
  //   collab-write.port.ts        DirectCollabWritePort.withDoc 一行委托=write-via-writer（Y0c T13b——写端口 Direct 形态，
  //                               透传 CollabDocumentService.withDoc；7 方法面=8 改道文件实测用面，spec §0.6 偏离 21）
  const WITHDOC_REGISTRY = {
    // Y4a T5：shrink 活写改道 withSession(read)+assertWriteAdmitted（不包外层事务的会话——逐块
    // 由调用方开事务）；withDoc 保留面=exportFresh 源读/落地两 veryreadonly+write 点（write 2→1：
    // shrink 活写迁出）。
    'apps/api/src/modules/collab/collab-shrink.service.ts': { 'read-only': 1, 'write-via-writer': 1 },
    'apps/api/src/modules/collab/collab-write.port.ts': { 'write-via-writer': 1 },
  };
  {
    const counts = {};
    for (const p of files) {
      const n = (byFile.get(p).stripped.match(/\.withDoc\s*\(/g) ?? []).length;
      if (n) counts[relOf(p)] = n;
    }
    const details = reconcileWithDocRegistry(counts, WITHDOC_REGISTRY);
    const nPending = Object.values(WITHDOC_REGISTRY).reduce((a, r) => a + (r['待收编'] ?? 0), 0);
    const nTotal = Object.values(counts).reduce((a, b) => a + b, 0);
    report('⑭', `withDoc 全枚举登记（B4 v2 三态——现行 ${nTotal} 点/${Object.keys(counts).length} 文件，待收编 ${nPending} 点〔Y0c T12 直写收编已清零〕）`, details.length === 0, details);
  }

  // ⑮worker 符号级禁令先红（Y0c T2，Z43；片 D 冻结契约 spec:549）：17 个 @Processor 根文件出发
  //  沿相对 import 边（含 export-from）的传递闭包内，禁 openDirectConnection / @hocuspocus/server
  //  import / applyUpdate（含 V2）三符号；yjs 纯函数（mergeUpdates/encodeStateAsUpdate/
  //  decodeStateVector——repository compact 等离线用途合法）白名单登记防 worker 侧长出 doc 编码机器。
  //  预登记红机制（元纪律⑥）：现状 processor 闭包命中禁令=登记红（PASS 但逐项可见+转绿条件），
  //  未登记命中/登记红项消失/计数漂移=FAIL；片 D 完成时移除登记断言必须绿。
  //  后续组号预登记（plan T2 v4=Z147②——只登记号与用途，落地时实现）：
  //   ⑯ 裸 Y.Doc 清零（Y0c T3——createCanvasDoc() 工厂收编 B9 7 处，gate-canvas-state 豁免 Z57）
  //   ⑰ worker 模块图闭包（Y0.5 T25——worker.module 传递 imports 闭包 ∩ {*HttpModule,*Controller} ≡ ∅）
  //   ⑱ CanvasDocUpdate INSERT 唯一写点（Y0.5 T27——repo 单写点断言）
  //   ⑲ 测试 façade（T39b）
  const WORKER_BAN_REGISTERED_RED = {
    // 2026-10-14 实况登记（census 空登记跑出真红后回填——元纪律⑥）。转绿条件一律=片 D：
    // worker 拆分后 processor 链改道 HttpCollabWritePort，collab 家族（gateway/doc service/
    // repository/frame-type）整体离开 worker 闭包——届时逐项移除登记，断言必须绿。
    'apps/api/src/modules/collab/collab-document.service.ts': {
      openDirectConnection: { n: 1, until: '片D' },      // withDoc 直连入口（三入口③——Y0c T15 后=非常驻面保留通道；常驻读写经 residency）
      applyUpdate: { n: 2, until: '片D' },               // :123,:124 decodeSnapshot 快照重放（scratch doc）
    },
    'apps/api/src/modules/collab/collab-residency.service.ts': {
      openDirectConnection: { n: 1, until: '片D' },      // Y0c T15：常驻会话 acquire 新开通道（Z59 钉住谓词载体——读改写抖动终结面）
    },
    'apps/api/src/modules/collab/canvas-doc-update.repository.ts': {
      applyUpdate: { n: 2, until: '片D' },               // :255,:256 compact 方法内 temp doc 行集重放（scratch 离线，非 readSnapshotOnly——后者不 apply）
    },
    'apps/api/src/modules/collab/collab.gateway.ts': {
      'hocuspocus-server-import': { n: 1, until: '片D' },   // hook payload 类型 type-only 行（Server 类型并入同行——T42 B3 手段①：Server 值 import 随构造迁 collab-server.factory，2→1 drift 同批降登记）——T41 W3a 后 applyUpdate 条目消失（loadDocument spool 帧装载 1 点随域迁 doc-registry，stale 机制核销）
    },
    'apps/api/src/modules/collab/collab-server.factory.ts': {
      'hocuspocus-server-import': { n: 1, until: '片D' },   // T42 B3 手段①：Server 值 import（createCollabServer 构造单源——经 gateway→doc service 引入闭包；原 gateway :3 条目随迁换宿主）
    },
    'apps/api/src/modules/collab/collab-session-guard.service.ts': {
      'hocuspocus-server-import': { n: 1, until: '片D' },   // T41 W3b：Document/hook payload（connectedPayload/onAuthenticatePayload/beforeHandleMessage/beforeHandleAwareness/onUpgradePayload）type-only import 一行（经 gateway 引入闭包；type-only 零运行时边——W3a DR/gateway 登记同款族）
    },
    'apps/api/src/modules/collab/collab-doc-registry.service.ts': {
      'hocuspocus-server-import': { n: 2, until: '片D' },   // T41 W3a：OutgoingMessage（thawQuota writeFirstSyncStepFor 回灌）值 import+Document/onLoadDocumentPayload/beforeSyncPayload 类型 import 两行
      applyUpdate: { n: 1, until: '片D' },               // T41 W3a：loadDocument spool 帧装载 1 点（原 gateway 条目随域迁——重放抑制窗在 persistence 不变）
    },
    'apps/api/src/modules/collab/collab-persistence.service.ts': {
      applyUpdate: { n: 1, until: '片D' },               // T40 B1：withReplaySuppressed 重放抑制窗（Y.applyUpdate——原 gateway applyReplayed 闭包随域迁；hocuspocus import 零=PersistenceDocument 结构面，闭包纯净）
    },
    'apps/api/src/modules/collab/collab-frame-type.ts': {
      'hocuspocus-server-import': { n: 1, until: '片D' },   // :6 IncomingMessage/MessageType（经 gateway 引入）
    },
    // Y1c T9（2026-10-24）：spool-first 写管线核心两新文件入闭包（经 gateway 引入）——applyUpdate=gate
    // 档生产调用点（㉜ 同批登记）；frame-gate hocuspocus import=beforeSyncPayload type-only 行。
    'apps/api/src/modules/collab/collab-project-actor.service.ts': {
      applyUpdate: { n: 9, until: '片D' },               // T9 actor pre-apply ⑤+T27 收口 I-3 replay 重派生（基线装载×2+逐帙 apply——load 档语义）+T27 收尾 M-b memo 形 +5（基线槽装载×2+clone 编码应用+逐帙 apply+advance 推进——load 档）
    },
    // Y1c T21（G4 门）：ExecutionService 冻结路径引入闭包——applyUpdate=PG 前缀重建候选 doc 装载
    // （load 档语义同 repository compact scratch；㉜ 同批登记）。
    'apps/api/src/modules/execution/execution-request.service.ts': {
      applyUpdate: { n: 2, until: '片D' },
    },
    'apps/api/src/modules/collab/collab-frame-gate.service.ts': {
      'hocuspocus-server-import': { n: 1, until: '片D' },   // beforeSyncPayload type-only import（零运行时边）
    },
    'apps/api/src/modules/collab/collab-maintenance.service.ts': {
      applyUpdate: { n: 5, until: '片D' },                  // Y1c T27：EXPORTING/VERIFYING recordsOfHydration+REBUILDING canonical 重建——快照+增量尾装载重放（load 档语义同 repository compact scratch；㉜ 同批登记）→Y6 T9：+1=buildRestorePayload 快照行单次 applyUpdate（零增量尾——§3.3.2）
    },
    // C3a-6（水位不变量闭环）：rebuild 服务经 gateway 入闭包——applyUpdate=loadForHydrationAt 定代
    // 重放 doc@S 两点（load 档语义同 maintenance recordsOfHydration：PG 前缀重放非 inbound；㉜ 同批登记）。
    'apps/api/src/modules/collab/binding-rebuild.service.ts': {
      applyUpdate: { n: 2, until: '片D' },
    },
    // C3b-4a 注记：deletion-barrier.service（经 collab.module/collab-write.controller import 链）一度把
    // oracle-worker.service 拉入 processor 闭包（scanUuidLeaves applyUpdate×2）；seal 注册表下沉叶子
    // 模块 deletion-barrier.seal（SG 改 import 叶子——根修 gateway 求值中段 @Inject(CollabGateway)
    // 空值环）后该路径消失——oracle-worker 仅余 worker.module 直注形态（不在 processor 闭包），无登记。
  };
  // 纯函数白名单（Z43 允许面——离线 yjs 纯函数；闭包内逐文件逐符号列名，漂移/越界即红）：
  const WORKER_PUREFN_WHITELIST = {
    'apps/api/src/modules/collab/canvas-doc-update.repository.ts': { encodeStateAsUpdate: 2 },   // compact 快照重编码+tombstone 余量测量（④同源——Y1c T11 懒建档种子随 state 列退役删除 3→2）
    'apps/api/src/modules/collab/collab-doc-registry.service.ts': { encodeStateAsUpdate: 3 },   // T41 W3a+Y1c T9 decode 2→1（SV 代际门迁 frame-gate）→Y1c T12 decode 1→0（SV 代际门退役〔偏离 27〕——世代执法改道 docName 段；encode 3=装载真值/residue/measureTruth 不变）
    // Y1c T12：collab-frame-gate decodeStateVector 1→0 随 SV 代际门退役删除（偏离 27——条目同步移除）
    'apps/api/src/modules/collab/collab-project-actor.service.ts': { mergeUpdates: 1, decodeStateVector: 1, encodeStateAsUpdate: 1 },   // Y1c T9：PG drain 批合并+批内 pending 预检 SV 基准（覆盖演进）——decode 随续作补登；encode=T27 收尾 M-b replay derive 基线 clone 编码（④ 同批登记）
    'apps/api/src/modules/collab/collab-persistence.service.ts': { mergeUpdates: 6 },   // T40 B1 8→6（Y1c T9：PG 腿/降级支换轨维护 sink——coalesce/handoff×2/force-spool/detached retry 四位残留）
    'apps/api/src/modules/collab/collab-maintenance.service.ts': { encodeStateAsUpdate: 2 },   // Y1c T27：REBUILDING canonical 新代快照编码（④同源）→Y6 T9：+1=buildRestorePayload 恢复重建编码（④同源）
    // Y1c T9：spool mergeUpdates 条目撤销（replayAll 改 per-frame 批行——帧合并归 actor PG 腿）
  };
  {
    const roots = files.filter((p) => byFile.get(p).stripped.includes('@Processor('));
    const closure = collectImportClosure(roots, byFile);
    const hits = {};
    const pureCounts = {};
    const pureSyms = ['mergeUpdates', 'encodeStateAsUpdate', 'decodeStateVector'];
    for (const p of closure) {
      const { raw, stripped } = byFile.get(p);
      const fRel = relOf(p);
      const rawLines = raw.split('\n');
      const stLines = stripped.split('\n');
      for (let i = 0; i < rawLines.length; i += 1) {
        if (isHocuspocusServerImport(rawLines[i], stLines[i] ?? '')) {
          hits[fRel] ??= {};
          hits[fRel]['hocuspocus-server-import'] = (hits[fRel]['hocuspocus-server-import'] ?? 0) + 1;
        }
        const sym = classifyWorkerBannedSymbol(stLines[i] ?? '');
        if (sym) {
          hits[fRel] ??= {};
          hits[fRel][sym] = (hits[fRel][sym] ?? 0) + 1;
        }
      }
      for (const ps of pureSyms) {
        const n = (stripped.match(new RegExp(`\\b${ps}\\b`, 'g')) ?? []).length;
        if (n) (pureCounts[fRel] ??= {})[ps] = n;
      }
    }
    const { unregistered, drift, stale } = reconcileRegisteredRed(hits, WORKER_BAN_REGISTERED_RED);
    const pureDetails = [];
    for (const [f, syms] of Object.entries(pureCounts)) {
      const want = WORKER_PUREFN_WHITELIST[f];
      if (!want) {
        pureDetails.push(`纯函数白名单外命中 ${f} ×${Object.values(syms).reduce((a, b) => a + b, 0)}`);
      } else {
        for (const [ps, n] of Object.entries(syms)) {
          if (want[ps] === undefined) pureDetails.push(`纯函数白名单外命中 ${f} ${ps} ×${n}`);
          else if (want[ps] !== n) pureDetails.push(`纯函数白名单计数漂移 ${f} ${ps}: 期望 ${want[ps]} 实际 ${n}`);
        }
      }
    }
    for (const [f, syms] of Object.entries(WORKER_PUREFN_WHITELIST)) {
      for (const ps of Object.keys(syms)) if (!pureCounts[f]?.[ps]) pureDetails.push(`纯函数白名单点消失 ${f} ${ps}（清单需同步）`);
    }
    const nReg = Object.values(WORKER_BAN_REGISTERED_RED).reduce((a, syms) => a + Object.keys(syms).length, 0);
    const pass = unregistered.length === 0 && drift.length === 0 && stale.length === 0 && pureDetails.length === 0;
    report('⑮', `worker 闭包符号级禁令（Z43——闭包 ${closure.size} 文件/${roots.length} processor 根；登记红 ${nReg} 项待片 D 清零）`, pass,
      [...unregistered.map((h) => `闭包内未登记禁令命中 ${h.file} ${h.symbol} ×${h.n}`),
       ...drift.map((h) => `登记红计数漂移 ${h.file} ${h.symbol}: 登记 ${h.want} 实际 ${h.n}`),
       ...stale.map((h) => `登记红项已消失——转绿达成请移除登记（until=${h.until}）${h.file} ${h.symbol}`),
       ...pureDetails,
       ...Object.entries(WORKER_BAN_REGISTERED_RED).flatMap(([f, syms]) =>
         Object.entries(syms).map(([sym, reg]) => `登记红（until=${reg.until}）${f} ${sym} ×${reg.n}`))]);
  }

  // ⑯生产裸 new Y.Doc() 清零（Y0c T3，B9 v2/Z57——本片即绿）：api 生产面裸 new Y.Doc() 白名单外
  //  清零——单源工厂 createCanvasDoc()（canvas-doc.factory.ts）收编。现状 6 处全部无参构造
  //  （gc=true 默认），工厂同语义零行为变化；Server 级 yDocOptions{gc:true,gcFilter:()=>true}
  //  （gateway 装载 options）只覆盖 Hocuspocus 托管 doc，独立 doc（scratch/vacuum/seed/compact
  //  /快照重放）不受其管辖。白名单：工厂自身+gate-canvas-state.ts（Z57：非生产——头注自证+
  //  仅 gate-seed/spec 消费）。web 客户端面（ydocBuilder/canvasCollabRuntime×2）不在 B9/Z57
  //  清单面（客户端 doc 生命周期归 Y0a-3 provider 重建语义）——本组断言面=apps/api/src。
  const YDOC_WHITELIST = {
    'apps/api/src/gate-canvas-state.ts': 1,
    'apps/api/src/modules/collab/canvas-doc.factory.ts': 1,
  };
  {
    const details = [];
    const counts = {};
    for (const p of files) {
      if (!relOf(p).startsWith('apps/api/')) continue;
      const n = (byFile.get(p).stripped.match(/\bnew Y\.Doc\(/g) ?? []).length;
      if (n) counts[relOf(p)] = n;
    }
    for (const [f, n] of Object.entries(counts)) {
      const want = YDOC_WHITELIST[f];
      if (want === undefined) details.push(`白名单外裸 new Y.Doc() ${f} ×${n}——改道 createCanvasDoc()`);
      else if (want !== n) details.push(`Y.Doc 白名单计数漂移 ${f}: 期望 ${want} 实际 ${n}`);
    }
    for (const f of Object.keys(YDOC_WHITELIST)) if (!(f in counts)) details.push(`Y.Doc 白名单点消失 ${f}（清单需同步）`);
    const nWl = Object.values(YDOC_WHITELIST).reduce((a, b) => a + b, 0);
    report('⑯', `生产裸 new Y.Doc() 清零（api 面——createCanvasDoc() 工厂收编，白名单 ${nWl} 点/2 文件）`, details.length === 0, details);
  }

  // ⑰worker 模块图闭包（Y0c T25，Z131）：worker.module（T26 建）传递 imports 闭包 ∩ {*HttpModule,
  //  *Controller} ≡ ∅——ECONNREFUSED 是结果断言（可因端口被占等别的原因绿），闭包断言防「worker.module
  //  不小心带进 Http 子模块⇒controller 实例化⇒连带 CollabModule⇒gateway 抢租约」（Z42 依赖链的门禁化）。
  //  判定口径=worker.module.ts 出发的相对 import 传递闭包（collectImportClosure——⑮ 同机制，Nest 模块
  //  图的 ES import 近似）：闭包内任一文件声明 *HttpModule 类（export class \w*HttpModule）或含
  //  @Controller( 装饰器 ⇒ FAIL。worker.module 尚不存在（T26 建）＝登记红 until=T26（文件缺失=暂不
  //  执法，落地即闭包执法）；先红证据=临时建含 ExecutionHttpModule 的 worker.module ⇒ 本组红（T25
  //  报告贴档——元纪律⑥）。
  {
    const workerModuleRel = 'apps/api/src/worker.module.ts';
    const workerModulePath = path.join(ROOT, workerModuleRel);
    const details = [];
    let pass = true;
    if (!fs.existsSync(workerModulePath)) {
      details.push(`登记红（until=T26）${workerModuleRel} 不存在——T26 落地后本组闭包执法生效（Z131）`);
    } else {
      const closure = collectImportClosure([workerModulePath], byFile);
      const violations = [];
      for (const p of closure) {
        const st = byFile.get(p).stripped;
        const httpMods = [...st.matchAll(/export class (\w*HttpModule)\b/g)].map((m) => m[1]);
        if (httpMods.length) violations.push(`${relOf(p)} 声明 ${httpMods.join('/')}`);
        if (/@Controller\s*\(/.test(st)) violations.push(`${relOf(p)} 含 @Controller(`);
      }
      if (violations.length) {
        pass = false;
        details.push(...violations.map((v) => `worker 闭包违禁（Z131）：${v}`));
      }
      details.push(`闭包执法中：${closure.size} 文件`);
    }
    report('⑰', 'worker 模块图闭包 ∩ {*HttpModule,*Controller} ≡ ∅（Z131——结构断言强于 ECONNREFUSED 结果断言）', pass, details);
  }

  // ㉑env 两分（Y0c T3，Z89）：分叉键（双进程间值将不同的键）只进 ecosystem env 块/同值键只进
  //  服务器 .env（单文件双进程共读——Z49）。分叉键集（plan T3 三键——键名按仓内实测定准）：
  //  COLLAB_BIND_ADDR（gateway:484 既有）/COLLAB_SPOOL_DIR（ecosystem 既有）/COLLAB_ROLE（片 D
  //  T23 新键）；API_BIND_ADDR（E 片 T36 新键）已随 T36 落地入清单（:829 预留兑现——main.ts
  //  listen 第二参，ecosystem api env 块显式 127.0.0.1，worker env 块不加=部分进程语义，B/C 向并集口径自洽）。
  //  三向断言：A 分叉键∩.env 键集=∅；B ecosystem env 块键集⊆分叉键集（同值键禁混入）；C 分叉键
  //  ⊆ecosystem env 块键集（「分叉键必须显式登记于 ecosystem」）。.env 为本地文件不在 git：
  //  不存在=跳过 A 向+提示（CI/无 .env 环境可跑）；ecosystem 半边恒执法。
  //  与 check-ecosystem.mjs ENV_ALLOWLIST 同源事实（T30 扩 COLLAB_ROLE、T36 扩 API_BIND_ADDR——白名单=四分叉键全集）。
  const FORKED_ENV_KEYS = ['COLLAB_ROLE', 'COLLAB_BIND_ADDR', 'COLLAB_SPOOL_DIR', 'API_BIND_ADDR'];
  // 方向 C 登记红（元纪律⑥）：分叉键尚未落 ecosystem=登记红。T30 转绿达成——COLLAB_ROLE 已随
  //  ecosystem 双 app（api/worker）显式携带，登记按双向对账纪律移除（残留=stale 红）。
  const ECOSYSTEM_MISSING_REGISTERED_RED = {};
  {
    const fatal = [];
    let ecoKeys = [];
    try {
      const require = createRequire(import.meta.url);   // 以本脚本（scripts/）为基准——上级=仓根
      ecoKeys = ecosystemEnvKeys(require('../ecosystem.config.cjs'));
    } catch (e) {
      console.error(`check-collab-census: 结构性错误（exit 2）——ecosystem.config.cjs 加载失败：${e.message}`);
      process.exit(2);
    }
    const dotEnvPath = path.join(ROOT, 'apps', 'api', '.env');
    const dotEnvKeys = fs.existsSync(dotEnvPath) ? parseDotEnvKeys(fs.readFileSync(dotEnvPath, 'utf8')) : null;
    for (const k of (dotEnvKeys?.filter((k2) => FORKED_ENV_KEYS.includes(k2)) ?? [])) {
      fatal.push(`分叉键 ${k} 不得进 .env（双进程值将分叉——只进 ecosystem env 块）`);
    }
    for (const k of ecoKeys.filter((k2) => !FORKED_ENV_KEYS.includes(k2))) {
      fatal.push(`ecosystem env 块同值键 ${k}（两进程共读键应留 .env——ENV_ALLOWLIST 外禁入）`);
    }
    const missing = FORKED_ENV_KEYS.filter((k) => !ecoKeys.includes(k));
    for (const k of missing) {
      if (!ECOSYSTEM_MISSING_REGISTERED_RED[k]) fatal.push(`分叉键 ${k} 未显式登记于 ecosystem（方向 C——登记红 until=片D 须显式登记）`);
    }
    for (const k of Object.keys(ECOSYSTEM_MISSING_REGISTERED_RED)) {
      if (!missing.includes(k)) fatal.push(`分叉键 ${k} 已落 ecosystem——转绿达成请移除登记（until=${ECOSYSTEM_MISSING_REGISTERED_RED[k].until}）`);
    }
    const nReg = Object.keys(ECOSYSTEM_MISSING_REGISTERED_RED).length;
    report('㉑', `env 两分（Z89——分叉键 ${FORKED_ENV_KEYS.join('/')}：.env∩∅+ecosystem 子集+显式登记；登记红 ${nReg} 项）`,
      fatal.length === 0,
      [...(dotEnvKeys === null ? ['.env 不存在——方向 A（分叉键∩.env=∅）跳过（CI 形态）；ecosystem 半边恒执法'] : []),
       ...Object.entries(ECOSYSTEM_MISSING_REGISTERED_RED).map(([k, r]) => `登记红（until=${r.until}）分叉键 ${k} 未落 ecosystem`),
       ...fatal]);
  }

  // ㉒env 裸读两分（Y0c T3 建组，T34 重划终态，Z79/Z147①）：生产面 process.env 直读=键级白名单
  //  +登记红两分。判定口径不变：剥离器后行级 extractProcessEnvKeys（matchAll 同行多读点逐出现
  //  计数）键级计数精确相等（执法面）；模块级/方法内两分分类=computeBraceDepth 前缀深度近似
  //  （advisory 标注非执法——T34 偏离 53 根修模板插值孤儿 `}` 负漂移后，假阳性清零）。
  //  T34 重划终态（2026-10-16）：登记红清零（原 103 项 until=T34 全处置——Z147① 前置全仓枚举
  //  实测 107 键项/34 文件〔与登记口径 103红+4白 同源对账吻合；键项变动=dto NODE_ENV 出现数
  //  3→1〔constraint 单点读〕+main.ts NODE_ENV 移除〔改 env.NODE_ENV 单源〕+config/env.ts
  //  NODE_ENV +1〔Z45② 单源写回点〕——键项数净持平、文件 +1；T35 增量=106 键项/33 文件——
  //  auth.ts/update-profile.dto NODE_ENV 读点改调 env.ts resolveSecureTransport 消失〔dto 条目
  //  整文件核销〕+env.ts COOKIE_SECURE/NODE_ENV resolver 单点惰性读入白名单〔§0.6 偏离 55〕）。
  //  模块加载期违规面（9 文件 14
  //  键项）已惰性化/useFactory 化/constraint 化（各文件行内注「T34 整改」），其余按实测形态入
  //  白名单——形态分类口径（每文件行尾注）：构造器=DI 构造期读（NestFactory.create，恒在
  //  validateEnv 后）｜uF装配期=useFactory/register()/动态模块装配期读（同前）｜方法内=运行期
  //  每调即读｜函数内=导出的纯/惰性函数调用期读｜惰性单例=首调用构造缓存（auth.ts getAuth 族）
  //  ｜defarg=函数默认参数（调用期求值）｜装饰器回调=元数据内存函数、请求期求值（cors origin）
  //  ｜constraint=class-validator 校验期读｜单源写回点=env.ts validateEnv 赋值（非决策读）。
  //  模块级 const 仅存历史豁免 1 处：collab-persistence.service COMPACT_INTERVAL_MS（T40 B1 随
  //  Persistence 域自 collab.gateway 迁移；T34 复核=确认保留——值经 dotenv 先行在位、无 NODE_ENV 类
  //  default 归一化需求、消费面 compact 判据非部署档位）。
  //  advisory 已知形态边界（非缺陷，白名单在案）：①depth0 惰性箭头（provider-adapters
  //  fakeAiEnabled——调用期求值合规，brace 启发式见不到箭头体）②defarg 参数默认值在花括号体
  //  外（platform-team.seed ADMIN_EMAIL）③上述历史豁免。动态键 4 点（process.env[<非字面量>]
  //  ——键级词表原理外）T34 归属核定=运行期动态键设计使然：feature flag 读（subscription-
  //  feature.guard:18）/DB 配置预热写点（main.ts:58——ALLOWED_DB_OVERRIDE_KEYS 白名单门控）/
  //  settings.service:56,74（admin 面读写同门）——advisory 口径维持。config/env.ts 的
  //  safeParse(process.env)=env 单源入口本体（整对象形态词表外不命中——唯一命中是写回点）。
  const ENV_READ_WHITELIST = {
    'apps/api/src/modules/admin/admin.module.ts': {   // 管理后台运维看板：OpsService useFactory 装配期读（六键各一次；...process.env 整对象展开不计键）
      FLOWWEB_ROOT: 1, COLLAB_HEALTH_BACKUP_DIR: 1, PGHOST: 1, PGPORT: 1, PGDATABASE: 1, PGUSER: 1,
    },
    'apps/api/src/auth/auth.ts': {                    // T34 整改：惰性单例/函数（getAuth/getSessionCookieOptions/getAuthRedis——调用期读）；T35：NODE_ENV 读点改调 resolveSecureTransport 消失
      REDIS_URL: 1, BETTER_AUTH_URL: 1, CORS_ORIGIN: 1,
    },
    'apps/api/src/auth/wechat/wechat.controller.ts': { // 方法内
      WECHAT_APP_ID: 1,
    },
    'apps/api/src/auth/wechat/wechat.service.ts': {   // 方法内
      WECHAT_APP_ID: 1, WECHAT_APP_SECRET: 1,
    },
    'apps/api/src/common/redis/managed-redis.ts': {   // 函数内（createManagedRedis defarg 兜底——调用期求值）
      REDIS_URL: 1,
    },
    'apps/api/src/common/services/rate-limiter.service.ts': {   // T34 整改：函数内（ipWhitelist() 惰性）；T36 已兑现：键入 zod schema（env.ts 形态校验）+手写 XFF 解析删除（req.ip 单源）——默认 '127.0.0.1,::1' 唯一落使用点
      RATE_LIMIT_IP_WHITELIST: 1,
    },
    'apps/api/src/config/env.ts': {                   // 单源写回点（Z45②——validateEnv 成功后 process.env.NODE_ENV 赋值，非决策读）+T35 Z13 resolver 单点（resolveSecureTransport 惰性读 COOKIE_SECURE/NODE_ENV——update-profile.dto 白名单条目随改道核销）
      NODE_ENV: 2, COOKIE_SECURE: 1,
    },
    'apps/api/src/main.ts': {                         // 函数内（preloadDbConfig 引导层应急开关；NODE_ENV 读点 T34 改 env.NODE_ENV 单源已移除）
      DISABLE_DB_CONFIG_PRELOAD: 1,
    },
    'apps/api/src/metrics/prometheus-auth.guard.ts': {   // 方法内（canActivate 惰性——Z45② 写回等价）
      PROMETHEUS_TOKEN: 1, NODE_ENV: 1,
    },
    'apps/api/src/modules/collab/collab-admin-auth.guard.ts': {   // 方法内（canActivate 惰性——同上）
      COLLAB_ADMIN_TOKEN: 1, NODE_ENV: 1,
    },
    'apps/api/src/modules/collab/collab-lease.service.ts': {   // 构造器
      COLLAB_LEASE_TTL_MS: 1, COLLAB_LEASE_HEARTBEAT_MS: 1,
    },
    'apps/api/src/modules/collab/collab-ready.controller.ts': {   // 方法内（授权档视图双 token 同行读）
      COLLAB_ADMIN_TOKEN: 1, PROMETHEUS_TOKEN: 1,
    },
    'apps/api/src/modules/collab/collab-residency.service.ts': {   // 构造器（reaper 三键——默认值落使用点纪律）
      COLLAB_SESSION_IDLE_TTL_MS: 1, COLLAB_MAX_RESIDENT_BYTES: 1, COLLAB_MAX_LOADED_DOCS: 1,
    },
    'apps/api/src/modules/collab/collab-spool.service.ts': {   // 构造器（DIR/CAPACITY）+方法内（validateDir 二次读）
      COLLAB_SPOOL_DIR: 2, COLLAB_SPOOL_CAPACITY_BYTES: 1,
    },
    'apps/api/src/modules/collab/collab-project-actor.service.ts': {   // Y1c T16：L1 扫描 URL allowlist 键（模块级 const——COMPACT_INTERVAL_MS 同族豁免形态：值经 dotenv 先行在位、缺省=空表 deny-all 档、消费面=准入 L1 URL 执法非部署档位）
      COLLAB_XML_URL_HOSTS: 1,
    },
    'apps/api/src/modules/collab/collab-recovery-import.service.ts': {   // Y1c T25：L1 扫描 URL allowlist 键（模块级 const——actor 同键同族豁免形态：缺省=空表 deny-all、消费面=recovery import 候选校验 L1 URL 执法非部署档位）
      COLLAB_XML_URL_HOSTS: 1,
    },
    'apps/api/src/modules/collab/collab-persistence.service.ts': {   // T40 B1：模块级 const 历史豁免 1（COMPACT_INTERVAL_MS——随 Persistence 域自 gateway 迁移，T34 复核保留结论沿承：值经 dotenv 先行在位、无 NODE_ENV 类 default 归一化需求、消费面 compact 判据非部署档位）
      COMPACT_INTERVAL_MS: 1,
    },
    'apps/api/src/modules/collab/collab-compact.config.ts': {   // Y6 T1：compact env 读面单点（函数内惰性读——七个 COLLAB_COMPACT_* 键各一次；默认值落读面/越界钳制不拒启；COMPACT_INTERVAL_MS 不在此文件——persistence 既有条目单点）。Y6 T14：poller 侧原 COMPACT_POLL_INTERVAL_MS 条目整条删除（该文件改后零 process.env 读——setInterval 周期改经 readCompactPollIntervalMs，spec §8.2）
      COLLAB_COMPACT_POLL_INTERVAL_MS: 1,
      COLLAB_COMPACT_MIN_ROWS: 1,
      COLLAB_COMPACT_MIN_BYTES: 1,
      COLLAB_COMPACT_MIN_FOLD_RATIO: 1,
      COLLAB_COMPACT_MAX_INTERVAL_MS: 1,
      COLLAB_COMPACT_SNAPSHOT_KEEP: 1,
      COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS: 1,
    },
    'apps/api/src/modules/collab/retention.sweeper.poller.ts': {   // C1-1（生产就绪收尾批）：worker retention sweeper 轮询周期键（RETENTION_SWEEP_INTERVAL_MS——COMPACT_POLL_INTERVAL_MS 同族豁免形态：值经 dotenv 先行在位、Number()||默认缺省档、消费面=worker 轮询周期非部署档位）
      RETENTION_SWEEP_INTERVAL_MS: 1,
    },
    'apps/api/src/modules/collab/project-erasure.poller.ts': {   // C4-a（生产就绪收尾批·project-erasure）：worker erasure run 轮询周期键（ERASURE_POLL_INTERVAL_MS——RETENTION_SWEEP_INTERVAL_MS 同族豁免形态）+C4-b/C4-c1：DRAINING 采集与执行体传参的 spool 目录读已收敛 manifest 模块 collabSpoolDir() 单源（质量评审 M4——本文件零直接读）
      ERASURE_POLL_INTERVAL_MS: 1,
    },
    'apps/api/src/modules/collab/project-erasure.cache.ts': {   // C4-c2（生产就绪收尾批·project-erasure）：PURGING_CACHE 执行体两键（函数内形态——httpPurgeScope 构造期读 loopback api 基址 PORT/WORKER_WRITE_TOKEN〔httpPurgeScope 单源同判据：零 DI 依赖 fetch 客户端=闭包纯度保 census ⑰〕）
      PORT: 1,
      WORKER_WRITE_TOKEN: 1,
    },
    'apps/api/src/modules/collab/project-erasure.manifest.ts': {   // C4-b（生产就绪收尾批·project-erasure）：manifest 目录键（ERASURE_MANIFEST_DIR——R16 主载体目录；env.ts zod 同批注册+构造期绝对路径强制；COLLAB_SPOOL_DIR 同族：缺省=CWD 派生档、消费面=manifest 落盘目录非部署档位）+C4-c1 质量评审 M4：spool 目录缺省式三处重复收敛本模块 collabSpoolDir() 单源（poller DRAINING 采集/执行体传参/并集重写缺省档）
      ERASURE_MANIFEST_DIR: 1,
      COLLAB_SPOOL_DIR: 1,
    },
    'apps/api/src/modules/collab/collab-append-audit.worker.ts': {   // C3-1（生产就绪收尾批·doc-append-gap-alert）：worker append 审计轮询周期键（DOC_APPEND_AUDIT_INTERVAL_MS——COMPACT_POLL_INTERVAL_MS/RETENTION_SWEEP_INTERVAL_MS 同族豁免形态：值经 dotenv 先行在位、Number()||默认缺省档 300_000、消费面=worker 轮询周期非部署档位）
      DOC_APPEND_AUDIT_INTERVAL_MS: 1,
    },
    'apps/api/src/modules/collab/collab-replay-canary.poller.ts': {   // C2-2a（生产就绪收尾批·replay-canary 捕获侧）：canary 捕获 poller api 进程轮询周期键（CANARY_POLL_INTERVAL_MS——COMPACT_POLL_INTERVAL_MS/RETENTION_SWEEP_INTERVAL_MS 同族豁免形态：值经 dotenv 先行在位、Number()||默认缺省档 60_000、消费面=api 轮询周期非部署档位）
      CANARY_POLL_INTERVAL_MS: 1,
    },
    'apps/api/src/modules/collab/collab-canary-verify.worker.ts': {   // C2-2b（生产就绪收尾批·replay-canary 比对侧）：canary worker verify 轮询周期键（CANARY_VERIFY_INTERVAL_MS——CANARY_POLL 同族豁免形态：默认 60_000）+freeze 实弹开关（CANARY_FREEZE_ENABLED——plan v3.1 ⑪ 生产默认 true，!=='false' 判=缺省实弹；COLLAB_SWEEP_ENABLED 同族 enum 键模块级读：worker 装配期 dotenv 先行在位）
      CANARY_VERIFY_INTERVAL_MS: 1,
      CANARY_FREEZE_ENABLED: 1,
    },
    'apps/api/src/modules/collab/oracle-worker.service.ts': {   // C3b-2（地基修复批·PG oracle 证人）：worker oracle 扫描轮询周期键（ORACLE_SCAN_INTERVAL_MS——CANARY_VERIFY_INTERVAL_MS 同族豁免形态：值经 dotenv 先行在位、Number()||默认缺省档 60_000、消费面=worker 轮询周期非部署档位）
      ORACLE_SCAN_INTERVAL_MS: 1,
    },
    'apps/api/src/modules/collab/project-lock.ts': {   // C1-0 写锁门禁激活判据（函数内 writeGateActive 惰性——测试态判定非部署档位：VITEST=vitest 进程标记、NODE_ENV=test 档；消费面=PrismaService 测试态自包裹+门禁断言直通判别）
      VITEST: 1, NODE_ENV: 1,
    },
    'apps/api/src/modules/collab/collab.gateway.ts': {   // T42 B3 手段①：server 构造四键随 createCollabServer 迁 collab-server.factory 条目+resolveCollabDebounce 两键同迁——gateway 留 listenCollab 日志 BIND_ADDR×1；模块级 const 历史豁免 COMPACT_INTERVAL_MS 已随 T40 B1 迁 collab-persistence.service 条目；T41 W3a：quota 四值解析 4 键随构造参数迁 collab-doc-registry.service 条目；T41 W3b：SG 域 14 键随域迁 collab-session-guard.service 条目（NODE_ENV 2→1 拆分：resolveCollabDebounce 支留 GW〔B3 再迁 factory〕，resolveAllowedOrigins 支迁 SG）
      COLLAB_BIND_ADDR: 1,
    },
    'apps/api/src/modules/collab/collab-server.factory.ts': {   // T42 B3 手段①：Server 构造 options 块+resolveCollabDebounce 随迁（createCollabServer 内 COLLAB_PORT/TIMEOUT/BIND_ADDR+函数内 COLLAB_DEBOUNCE/NODE_ENV——默认值落使用点纪律，自 gateway 条目随迁同计数换宿主）
      COLLAB_DEBOUNCE: 1, NODE_ENV: 1, COLLAB_PORT: 1, COLLAB_TIMEOUT: 1, COLLAB_BIND_ADDR: 1,
    },
    'apps/api/src/modules/collab/collab-session-guard.service.ts': {   // T41 W3b：SG 域 env 键随域迁（构造器 upgradeBucket COLLAB_UPGRADE_RATE_PER_MIN+方法内每调即读族 resolveAllowedOrigins〔ALLOWED_ORIGINS/BETTER_AUTH_URL/NODE_ENV〕/trustedProxyEnabled/refusalTtlMs/authAttemptsPerMin/authInflightMax/heapPressureSample〔ROLE/RSS×2/HEAP_RATIO〕/connMaxLifetimeMs/sweepSessions——默认值落使用点纪律，自 gateway 条目随迁；设计 §8.2 预估 14 键与现场实测吻合）
      COLLAB_UPGRADE_RATE_PER_MIN: 1, COLLAB_ALLOWED_ORIGINS: 1, BETTER_AUTH_URL: 1, NODE_ENV: 1,
      COLLAB_TRUSTED_PROXY: 1, COLLAB_REFUSAL_CACHE_TTL_MS: 1, COLLAB_AUTH_ATTEMPTS_PER_MIN: 1, COLLAB_AUTH_INFLIGHT_MAX: 1,
      COLLAB_ROLE: 1, COLLAB_RSS_TRIP_BYTES: 1, COLLAB_RSS_RELEASE_BYTES: 1, COLLAB_HEAP_PRESSURE_RATIO: 1,
      COLLAB_CONN_MAX_LIFETIME_MS: 1, COLLAB_SWEEP_ENABLED: 2,   // Y1a+Y1b T5：wirePermChangedEvents removed 直关腿同读阀（session-expiry 回滚面一致）——1→2
    },
    'apps/api/src/modules/collab/collab-doc-registry.service.ts': {   // T41 W3a：构造器（quota 四值 env 解析随域迁 DR——gateway Partial 直通+DI 路径构造期自足；设计 §8.2「quota 解析留 GW/DR 零 env 键」预估现场核不成立，commit 披露）
      COLLAB_MAX_DOC_BYTES: 1, COLLAB_MAX_TX_BYTES: 1, COLLAB_MSG_RATE_PER_CONN: 1, COLLAB_BYTES_RATE_PER_CONN: 1,
      COLLAB_MAX_RESIDENT_DOC_BYTES: 1,   // Y1c T10（偏离 38⑤）：maxResidentDocBytes 驻留上界（load 入口闸——默认 384MiB 落使用点）
    },
    'apps/api/src/modules/collab/collab.module.ts': {   // T34 整改：uF装配期（三 token useValue→useFactory；REDIS_CLIENT uF 既有）；Y1c T12 +COLLAB_ROLE（role=all compact 轮询面装配门——ExecutionDaemonModule.register 同族）；C2-2a +1（role api|all canary 捕获 poller 装配门——compact 镜像形态）；C2-2b Minor 清理 Important#1：COLLAB_ROLE 3→2（canary 装配门双读归一 normalizeCollabRole 单源单读）
      COLLAB_PORT: 1, COLLAB_TIMEOUT: 1, REDIS_URL: 1, COLLAB_ROLE: 2,
    },
    'apps/api/src/modules/collab/worker-write-auth.guard.ts': {   // 方法内（canActivate 惰性——同上）
      WORKER_WRITE_TOKEN: 1, NODE_ENV: 1,
    },
    'apps/api/src/modules/collab/collab-write.controller.ts': {   // T13（plan v11.2 ①）：writeExecStatus 方法内惰性读（scope 验签密钥派生源+dev fail-open 判据与 guard 同判据同向）+Y2 B2a requireScope 方法内读（两端点 fail-closed 判据——census ㉒登记 2）
      WORKER_WRITE_TOKEN: 2,
    },
    'apps/api/src/modules/collab/collab-erasure-runtime.ts': {   // TD-33/C1b T14：构造器默认参惰性读（registry refresh 周期，缺省 10s/上限 60s——env.ts 已登记 schema）
      COLLAB_ERASURE_REFRESH_MS: 1,
    },
    'apps/api/src/modules/execution/api-caller.service.ts': {   // 方法内（onModuleInit 预算锁+submit/poll 超时族）
      EXEC_SYNC_HARD_CAP: 1, EXEC_SUBMIT_TIMEOUT_MS: 2, EXEC_POLL_TIMEOUT_MS: 3,
    },
    // Y3 T8：execution-core.module.ts 的 COLLAB_ROLE 装配期读点随 EmitPort 工厂删除核销（模块本体零 env 读）。
    'apps/api/src/modules/execution/execution-daemon.module.ts': {   // uF装配期（register() 静态方法体 COLLAB_ROLE）
      COLLAB_ROLE: 1,
    },
    'apps/api/src/modules/execution/intent-key.util.ts': {   // 函数内（deadlineMsForKind/execMaxNodes/syncHardCapMs 调用期读+EXEC_DEFAULTS 兜底单源）
      EXEC_DEADLINE_TEXT_MS: 1, EXEC_DEADLINE_IMAGE_MS: 1, EXEC_DEADLINE_VIDEO_MS: 1,
      EXEC_DEADLINE_EDIT_MS: 2, EXEC_DEADLINE_LIGHTING_MS: 1, EXEC_MAX_NODES: 3, EXEC_SYNC_HARD_CAP: 3,
    },
    'apps/api/src/modules/execution/provider-adapters.ts': {   // 惰性函数（fakeAiEnabled depth0 箭头=advisory 已知边界）+函数内（seedEnvValue switch 字面量族）
      COLLAB_FAKE_AI: 1, PROVIDER_MOONSHOT_API_KEY: 1, PROVIDER_TENCENT_API_KEY: 1, DASHSCOPE_API_KEY: 1,
    },
    'apps/api/src/modules/execution/video-trim.constants.ts': {   // T34 整改：函数内（ffmpegPath/ffprobePath 惰性——原模块级 const 导出退役）
      FFMPEG_PATH: 1, FFPROBE_PATH: 1,
    },
    'apps/api/src/modules/execution/video-trim.processor.ts': {   // 构造器（ffmpegConfig 类字段初始化=DI 构造期）
      VIDEO_TRIM_ENCODER: 1, VIDEO_TRIM_PRESET: 1, VIDEO_TRIM_CRF: 1,
    },
    // Y3 T8：execution.gateway.ts 随 /execution 命名空间退役删除——CORS_ORIGIN 装饰器回调读点随之核销。
    'apps/api/src/modules/media-process/media-process.service.ts': {   // T34 整改：函数内（ffmpegPath/ffprobePath 惰性）
      FFMPEG_PATH: 1, FFPROBE_PATH: 1,
    },
    'apps/api/src/modules/media/media-content.controller.ts': {   // Y1a+Y1b T5：方法内（serveReady 惰性——X-Accel 生产档开关，默认值落使用点=未设即 API 直流 S3）
      MEDIA_X_ACCEL_PREFIX: 1,
    },
    'apps/api/src/modules/media/safe-remote-fetch.service.ts': {   // Y1a+Y1b T5：方法内（allowlist/maxBytes 每调即读——env-stub 可测+默认值落使用点纪律）
      SAFE_FETCH_HOST_ALLOWLIST: 1, SAFE_FETCH_MAX_CONTENT_LENGTH: 1,
    },
    'apps/api/src/modules/minio/minio.module.ts': {   // 方法内（ensureBucket 工厂/生命周期——MINIO_INIT 显式裁剪门）
      MINIO_INIT: 1,
    },
    'apps/api/src/modules/recharge/recharge.module.ts': {   // uF装配期（PAYMENT_PROVIDER 工厂）+函数内（validateWeChatPayConfig 启动断言）
      WECHAT_PAY_APP_ID: 3, WECHAT_PAY_MCH_ID: 1, WECHAT_PAY_API_V3_KEY: 1, WECHAT_PAY_MERCHANT_SERIAL_NO: 1,
      WECHAT_PAY_PRIVATE_KEY: 3, WECHAT_PAY_PUBLIC_KEY_ID: 1, WECHAT_PAY_PUBLIC_KEY: 3, WECHAT_PAY_MERCHANT_CERT: 2,
    },
    'apps/api/src/modules/sms/sms.service.ts': {   // 构造器（SmsClient 凭据）+方法内（SendSms 模板三键）
      TENCENT_SMS_SECRET_ID: 1, TENCENT_SMS_SECRET_KEY: 1, TENCENT_SMS_SDK_APP_ID: 1,
      TENCENT_SMS_TEMPLATE_ID: 1, TENCENT_SMS_SIGN_NAME: 1,
    },
    'apps/api/src/modules/subscription/subscription-order.service.ts': {   // 方法内（notifyUrl 同行双读）
      WECHAT_PAY_NOTIFY_URL: 1, CORS_ORIGIN: 1,
    },
    'apps/api/src/modules/team/task/team-recharge-active-query.processor.ts': {   // 方法内
      WECHAT_PAY_APP_ID: 1, WECHAT_PAY_MCH_ID: 1,
    },
    'apps/api/src/modules/team/team-recharge.service.ts': {   // 方法内（notifyUrl 同行双读+回调 appid/mchid 校验双读）
      WECHAT_PAY_NOTIFY_URL: 1, CORS_ORIGIN: 1, WECHAT_PAY_APP_ID: 2, WECHAT_PAY_MCH_ID: 2,
    },
    'apps/api/src/prisma/platform-team.seed.ts': {   // defarg（seed 函数默认参数——调用期求值；advisory depth0 已知边界）
      ADMIN_EMAIL: 1,
    },
    'apps/api/src/worker.module.ts': {   // uF装配期（PAYMENT_PROVIDER 工厂=recharge.module 同款 verbatim）
      WECHAT_PAY_APP_ID: 2, WECHAT_PAY_MCH_ID: 1, WECHAT_PAY_API_V3_KEY: 1, WECHAT_PAY_MERCHANT_SERIAL_NO: 1,
      WECHAT_PAY_PRIVATE_KEY: 1, WECHAT_PAY_PUBLIC_KEY_ID: 1, WECHAT_PAY_PUBLIC_KEY: 1,
    },
  };
  // T34（Z79/Z147①）登记红清零——2026-10-14 实况登记 103 项 until='T34' 全部处置完毕：
  // 模块加载期违规面（9 文件 14 键项——auth.ts/update-profile.dto/execution.gateway 装饰器/
  // collab.module useValue/rate-limiter/media-process/video-trim.constants；provider-adapters
  // 与 gateway COMPACT_INTERVAL_MS 为合规/豁免形态）已惰性化/useFactory 化/constraint 化
  // （改道详情见白名单「T34 整改」注），其余按实测形态重划入白名单；main.ts NODE_ENV 改读
  // env 单源（读点消失）。双向对账 stale 机制保证本表不可再积压（登记项处置即须移除否则红）。
  // 后续新增直读点：整改/入白名单（同批注释形态分类）或重新登记红（until=显式任务号）。
  const ENV_READ_REGISTERED_RED = {};
  {
    const hits = {};
    const advisory = [];
    const atMap = new Map();   // `file|key` → { lines, module }——登记红展开输出的行号/〔M〕定位（I-2）
    for (const p of files) {
      if (!relOf(p).startsWith('apps/api/')) continue;
      const { stripped } = byFile.get(p);
      const lines = stripped.split('\n');
      let depth = 0;
      lines.forEach((l, i) => {
        const beforeDepth = depth;
        depth = computeBraceDepth(l) + depth;
        for (const key of extractProcessEnvKeys(l)) {
          const f = relOf(p);
          (hits[f] ??= {})[key] = (hits[f]?.[key] ?? 0) + 1;
          advisory.push(`${f}:${i + 1} ${key}${beforeDepth === 0 ? '（module-level）' : ''}`);
          const at = atMap.get(`${f}|${key}`) ?? { lines: [], module: false };
          at.lines.push(i + 1);
          at.module ||= beforeDepth === 0;
          atMap.set(`${f}|${key}`, at);
        }
        for (let d = 0; d < countDynamicEnvAccess(l); d += 1) {
          advisory.push(`${relOf(p)}:${i + 1} 动态键直接访问点（process.env[<非字面量>] 键静态不可知）——键级普查词表外；T34 归属核定=运行期动态键设计使然（feature flag/DB 预热写点/settings admin 面——advisory 口径维持）`);
        }
      });
    }
    const merged = {};
    for (const [f, syms] of Object.entries(ENV_READ_WHITELIST)) {
      merged[f] = {};
      for (const [k, n] of Object.entries(syms)) merged[f][k] = { n, until: '白名单（T34 实测重划）' };
    }
    for (const [f, syms] of Object.entries(ENV_READ_REGISTERED_RED)) {
      merged[f] ??= {};
      for (const [k, reg] of Object.entries(syms)) merged[f][k] = reg;
    }
    const whiteSet = new Set(Object.entries(ENV_READ_WHITELIST).flatMap(([f, syms]) => Object.keys(syms).map((k) => `${f}|${k}`)));
    const { unregistered, drift, stale } = reconcileRegisteredRed(hits, merged);
    const nRed = Object.values(ENV_READ_REGISTERED_RED).reduce((a, syms) => a + Object.keys(syms).length, 0);
    const nWhite = Object.values(ENV_READ_WHITELIST).reduce((a, syms) => a + Object.keys(syms).length, 0);
    const nHit = Object.values(hits).reduce((a, o) => a + Object.keys(o).length, 0);
    report('㉒', `env 裸读两分（Z79/T34 重划终态——${nHit} 键项/${Object.keys(hits).length} 文件；白名单 ${nWhite} 键项/${Object.keys(ENV_READ_WHITELIST).length} 文件+登记红 ${nRed} 项）`,
      unregistered.length === 0 && drift.length === 0 && stale.length === 0,
      [...unregistered.map((h) => `白名单外未登记直读 ${h.file} ${h.symbol} ×${h.n}——整改（Z79）或入白名单（同批注释形态分类）；须暂留则登记红 until=任务号`),
       ...drift.map((h) => `直读计数漂移 ${h.file} ${h.symbol}: 登记 ${h.want} 实际 ${h.n}`),
       ...stale.map((h) => whiteSet.has(`${h.file}|${h.symbol}`)                        // 白名单≠转绿——消息分叉（T3 评审 M-3）
         ? `直读白名单点已消失——清单需同步核销 ${h.file} ${h.symbol}`
         : `直读登记项已消失——转绿达成请移除登记 ${h.file} ${h.symbol}`),
       ...advisory.filter((a) => a.includes('（module-level）')).map((a) => `module-level 直读（Z79 违规面 advisory）${a}`),
       ...advisory.filter((a) => a.includes('动态键直接访问点')).map((a) => `动态键读点 advisory ${a}`),
       ...Object.entries(ENV_READ_REGISTERED_RED).map(([f, syms]) => {                 // 登记红 PASS 可见展开（T3 评审 I-2——组⑮同则）
         const items = Object.entries(syms).map(([k, reg]) => {
           const at = atMap.get(`${f}|${k}`);
           return at ? `${k}:${at.lines.join(',')}${at.module ? '〔M〕' : ''}` : `${k}×${reg.n}`;
         });
         return `登记红 ${f} ${items.join('+')}`;
       })]);
  }

  // ㉓E27 嵌套类型创建点（Y0c T4，E27/E17 层②）：生产面 `new Y.Map()/Y.Array()/Y.Text()` 逐文件
  //  计数白名单——嵌套 Y 类型创建点全登记，未登记新写点红（创建者唯一性语义登记面=shared
  //  canvas-doc-manifest NESTED_TYPE_CREATORS；本组=lexical 执法面）。词表按 2026-10-24 HEAD
  //  实际落地形态写就（先跑真红再登记——T2/T3 惯例）：fillDoc 适配工厂 3 文件（gate-canvas-state/
  //  doc-like.util/ydocBuilder——gate-canvas-state 为 Z57 非 生产 gate 面；**Y1c T15 各 +1
  //  createText 工厂**〔Y.Text 域容器物化——DocLike 扩键〕；**Y1c T17 各 +1 createArray 工厂**
  //  〔媒体列表 Y.Array 域容器物化——array-domains materialize 消费；ydocBuilder 另有
  //  applyRecordToMap data 工厂 1 点=原 3 计〕）+canvasIntents 3 点（position×2 工厂
  //  实参/edges 复用守卫；**T15 删 nodes.*.data 懒建 1 点**〔容器规则——缺 data 拒绝不懒建〕）
  //  +collab-document.service 1 点（exec.* 唯一创建者——**T32 随 doc.exec 写链退役删除**）
  //  +doc-registry deepCopyYMap 1 点（vacuum 真空重建——T41 W3a 自 gateway 随域迁，同计数换宿主）。
  //  Y.Text 生产创建点=Y1c T15 fillDoc 物化工厂 3 处（text-domains materialize 消费）；
  //  Y.Array 生产创建点=Y1c T17 fillDoc 物化工厂 3 处（array-domains materialize 消费——原
  //  「零创建点」注记随 T17 域迁移失效，doc-codec buildYValue/rebuild=shared 面不在本组扫描域）。
  const NESTED_CREATOR_WHITELIST = {
    'apps/api/src/gate-canvas-state.ts': 3,
    // Y1c T32：collab-document.service 1 点（applyWriteExecStatusToDoc exec.* 条目懒建）随
    // doc.exec 写链退役删除——条目清零移出白名单。
    'apps/api/src/modules/collab/collab-doc-registry.service.ts': 1,   // T41 W3a：gateway deepCopyYMap 1 点（vacuum 真空重建）随域迁——同计数换宿主
    'apps/api/src/modules/collab/doc-like.util.ts': 3,
    'apps/web/src/collab/ydocBuilder.ts': 4,
    'apps/web/src/stores/canvasIntents.ts': 3,
  };
  {
    const details = [];
    const counts = {};
    for (const p of files) {
      const n = (byFile.get(p).stripped.match(/\bnew Y\.(?:Map|Array|Text)\(/g) ?? []).length;
      if (n) counts[relOf(p)] = n;
    }
    for (const [f, n] of Object.entries(counts)) {
      const want = NESTED_CREATOR_WHITELIST[f];
      if (want === undefined) details.push(`白名单外嵌套创建点 ${f} ×${n}——登记 NESTED_CREATOR_WHITELIST+NESTED_TYPE_CREATORS 同批补注`);
      else if (want !== n) details.push(`嵌套创建点计数漂移 ${f}: 期望 ${want} 实际 ${n}`);
    }
    for (const f of Object.keys(NESTED_CREATOR_WHITELIST)) if (!(f in counts)) details.push(`嵌套创建点白名单点消失 ${f}（清单需同步）`);
    const nWl = Object.values(NESTED_CREATOR_WHITELIST).reduce((a, b) => a + b, 0);
    report('㉓', `E27 嵌套类型创建点全登记（Y0c T4+Y1c T15/T17——new Y.Map/Array/Text 白名单 ${nWl} 点/6 文件；Y.Text 创建点=fillDoc 物化工厂 3 处〔T15〕，Y.Array 创建点=fillDoc 物化工厂 3 处〔T17 媒体列表域〕）`, details.length === 0, details);
  }

  // ㉔双等价索引 census（Y0c T6，Z58/偏离 52 门禁化）：schema.prisma 全部唯一声明按 Prisma 命名
  //  规则拼生成唯一索引名 → 与 deployment-db-baseline.md raw unique 对象锚比对——full（非 partial）
  //  手写唯一同表同列集⇒红 duplicate-equivalent-index。两半皆静态（本脚本无 DB）；库侧实存形态由
  //  verify-indexes.sql 块族钉守（fake-pricing-unique-gone/pricing_rule_natural_key 等）。
  //  纪律面=baseline §七：新 raw 唯一对象必须同批登记锚（漏登记=锚失效——本组只判已登记面）。
  {
    const details = [];
    let generated = [];
    let raws = [];
    try {
      generated = parsePrismaUniques(fs.readFileSync(path.join(ROOT, 'apps', 'api', 'prisma', 'schema.prisma'), 'utf8'));
      raws = parseRawIndexAnchor(fs.readFileSync(path.join(ROOT, 'docs', 'superpowers', 'deployment-db-baseline.md'), 'utf8'));
    } catch (e) {
      console.error(`check-collab-census: 结构性错误（exit 2）——${e.message}`);
      process.exit(2);
    }
    const { violations, staleDeliberate } = findEquivalentIndexes(generated, raws);
    for (const v of violations) details.push(`${v.code} raw '${v.raw}' ≡ 生成 '${v.generated}'（${v.table}(${v.columns.join(',')})）——schema @@unique 与 raw SQL 唯一二选一`);
    for (const n of staleDeliberate) details.push(`stale-deliberate 豁免登记失配 ${n}（schema 已无对应 @@unique——撤登记或补声明）`);
    report('㉔', `双等价索引 census（Z58——schema 生成唯一 ${generated.length} 名 × raw 锚 ${raws.length} 对象，full 同表同列集零碰撞）`, violations.length === 0 && staleDeliberate.length === 0, details);
  }

  // ㉕unloadDocument 库直调唯一调用点（Y0c T19，Z65②/A2 冻结契约）：生产面 `.unloadDocument(` 调用
  //  形态恰 2 处，且各自形态锁定：
  //  - 库 API 直调（`hocuspocus.unloadDocument(`）唯一命中=collab-residency.service.ts forceEvictStoreFailed
  //    内（Z110 store 失败强制淘汰——Z65 唯一调用点；调用前断言三条件/失败告警计数由 reaper spec
  //    Z110 组承载，本组=词法面唯一性执法）；
  //  - 豁免形态：collab.gateway.ts `beforeUnloadDocument: (p) => this.unloadDocument(p)` 钩子接线——
  //    调的是 gateway 私有同名方法（X4 清账钩子本体），库经 beforeUnloadDocument 钩子回调触达非应用
  //    主动直调；私有方法定义行（`private async unloadDocument(`）无点号调用形态天然不命中。
  //  他处任何 `.unloadDocument(` 直调即红（先红验证=临时在另一生产文件注入库直调——元纪律⑥）。
  {
    const hits = files.flatMap((p) => scanLines(p, 'stripped', (l) => /\.unloadDocument\s*\(/.test(l) ? 'call' : null));
    const direct = hits.filter((h) => /hocuspocus\.unloadDocument\s*\(/.test(h.text));
    const wiring = hits.filter((h) => h.file === 'apps/api/src/modules/collab/collab.gateway.ts'
      && /beforeUnloadDocument:[^=]*=>\s*this\.unloadDocument\s*\(/.test(h.text));
    const stray = hits.filter((h) => !direct.includes(h) && !wiring.includes(h));
    const pass = direct.length === 1 && direct[0]?.file === 'apps/api/src/modules/collab/collab-residency.service.ts'
      && wiring.length === 1 && stray.length === 0;
    report('㉕', 'unloadDocument 库直调唯一调用点=residency forceEvict（Z65②——gateway 钩子接线/私有同名方法豁免）', pass,
      [...(direct.length !== 1 ? [`库直调命中 ${direct.length} 处（期望恰 1——residency forceEvictStoreFailed）`] : []),
       ...(direct.length === 1 && direct[0].file !== 'apps/api/src/modules/collab/collab-residency.service.ts' ? [`库直调越面 ${direct[0].file}:${direct[0].line}`] : []),
       ...(wiring.length !== 1 ? [`gateway 钩子接线形态漂移（期望恰 1 处 beforeUnloadDocument 接线）：${wiring.length} 处`] : []),
       ...stray.map((h) => `白名单外 .unloadDocument( 直调 ${h.file}:${h.line} ${h.text}`)]);
  }

  // ㉖在线 repair 零存在（T18·G53 改口判据防回潮——Z4''-v14：在线 repair 整建制删除，只留病理
  //  计数+CLI renumber-layer）：生产代码 CollabMaintenance/RepairRun 标识符零命中+repair 路由
  //  形态零命中。白名单零清单（合法新载体不存在——CLI 在 scripts/ 非生产面，病理计数不建路由）。
  {
    const bannedId = /\b(CollabMaintenance|RepairRun)\b/;
    const bannedRoute = /order\/repair|repair-layer|['"]\/.*repair/i;
    const hits = files.flatMap((p) => scanLines(p, 'stripped', (l) =>
      bannedId.test(l) || bannedRoute.test(l) ? l.trim().slice(0, 90) : null));
    report('㉖', '在线 repair 零存在（G53 改口——CollabMaintenance/RepairRun/repair 路由生产面零命中；修复载体=CLI scripts/collab-renumber-layer.mjs+病理计数装载档）', hits.length === 0, hits.map((h) => `${h.file}:${h.line} ${h}`));
  }

  // ㉗meta.schemaVersion 读写零残留（T18·Y1b T2 版本硬切——meta map 读写整链退役，版本判据唯一
  //  承载=CanvasDoc.schemaVersion PG 列）：生产面 schemaVersion 的 map 访问形态（.get/.set）零命中
  //  （PG 列访问形态 docRow?.schemaVersion / select schemaVersion: true 合法——map 形态专属禁令）。
  {
    const metaAccess = /\.get\(\s*['"]schemaVersion['"]\s*\)|\.set\(\s*['"]schemaVersion['"]\s*,/;
    const hits = files.flatMap((p) => scanLines(p, 'stripped', (l) => metaAccess.test(l) ? l.trim().slice(0, 90) : null));
    report('㉗', 'meta.schemaVersion map 读写零残留（T18 版本硬切——版本承载=CanvasDoc.schemaVersion PG 列；旧档 doc 残留 meta 值=历史载荷读侧不解释）', hits.length === 0, hits.map((h) => `${h.file}:${h.line} ${h}`));
  }

  // ── Y1c T5c 六组（plan T5c 卡配套节；基线优先自 docs/superpowers/census/y1c-t0-census.json
  //    运行时读取保单源——㉚整组派生；㉙㉛㉜㉝ census 为行号语义清单非机械计数，冻结值=2026-10-24
  //    实测登记〔先跑真红再登记惯例〕，commit 披露口径差异）──

  // ㉘未分类新字段红（nodes data 写面键 ⊆ DOC_SCHEMA_V4 矩阵键集——新键未入册即红）：
  //  写面词表=applyNodeDataPatch(id,{…}) 对象首层键+data.set('k',…) 字面量键（动态键归 T24
  //  运行时 gate）；矩阵=shared dist DOC_SCHEMA_V4 单源（键集=census ② 实测冻结——含
  //  server-forbidden 键的注册面；嵌套容器键（extConfig.*/storyboard.*）随父键顶层登记）。
  {
    const allowed = new Set(Object.values(DOC_SCHEMA_V4).flatMap((t) => Object.keys(t.data)));
    const collected = [];
    for (const p of files) {
      for (const e of extractNodeDataWriteKeys(byFile.get(p).raw)) collected.push({ key: e.key, file: relOf(p), line: e.line });
    }
    const unregistered = reconcileKeyRegistry(collected, allowed);
    report('㉘', `未分类新字段红（data 写面键 ⊆ DOC_SCHEMA_V4 矩阵 ${allowed.size} 键——新键未入册即红〔明细 file:line〕；写面 ${new Set(collected.map((e) => e.key)).size} 静态键）`,
      unregistered.length === 0,
      unregistered.map((e) => `未入册 data 键 '${e.key}'——${e.file}:${e.line}（同批登记 DOC_SCHEMA_V4（T3 矩阵）或改道既有键）`));
  }

  // ㉙服务端读者清单（doc 读面=toReadModel/readCanvas 出口白名单——新增直读即红）：
  //  词表=toReadModel( 直读（T4 后 readRecordsFromMaps 收编 doc-codec——apps 面直调该符号=绕出口
  //  直读 doc）。冻结值=2026-10-24 实测（census ③ 语义源——web 4+api 8 调用点〔行号清单〕的
  //  toReadModel 词面投影；readCanvas 消费面经 collab-document.service 单出口不计入）。
  const DOC_READER_WHITELIST = {
    'apps/api/src/modules/collab/collab-doc-registry.service.ts': 4,   // 装载病理观测/vacuum 重建×1+等价校验×2
    'apps/api/src/modules/collab/collab-document.service.ts': 2,       // readCanvas 出口+decodeSnapshot 投影
    'apps/api/src/modules/collab/collab-shrink.service.ts': 1,         // shrink 预演读（Y4a T2：export-fresh 源读改经 rebuildDocFaithful 单源——直读 -1）
    'apps/api/src/modules/collab/collab-maintenance.service.ts': 1,    // Y1c T27：EXPORTING/VERIFYING recordsOfHydration（Y4a T2：REBUILDING canonical 改经 rebuildDocFaithful 单源——直读 -1）
    'apps/web/src/collab/ydocBuilder.ts': 1,                           // readCanvasFromDoc 薄委托（web 读单源）
    'apps/web/src/stores/canvasIntents.ts': 3,                         // 组帧 oracle/组记录/差分尾 order
  };
  {
    const occurrences = {};
    for (const p of files) {
      const lines = findLineOccurrences(byFile.get(p).stripped, /toReadModel\(/g);
      if (lines.length) occurrences[relOf(p)] = lines;
    }
    const details = reconcileCountWhitelist(occurrences, DOC_READER_WHITELIST, 'doc 读面');
    report('㉙', `服务端读者清单（toReadModel 直读白名单 ${Object.values(DOC_READER_WHITELIST).reduce((a, b) => a + b, 0)} 点/5 文件——新增直读即红；违规明细 file:line）`, details.length === 0, details);
  }

  // ㉚裸构造门（裸 `project:${pid}` docName 构造——census ⑦ 39 裸名基线派生）：白名单自
  //  y1c-t0-census.json item7.productionBreakdown 运行时聚合（yjsDocAddressing/errorMessages/
  //  logTelemetryStrings/socketIoRooms_notYjsDocNames 四分类 lines 逐文件求和；comments 分类
  //  =行级注释被扫描器过滤故不进基线）——散布点为 T24/T32 docName 收口（换代 #g 后缀）改造面，
  //  新增裸构造（应走 doc-name.util 单源）即红。
  {
    let whitelist = null;
    try {
      const census = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'superpowers', 'census', 'y1c-t0-census.json'), 'utf8'));
      whitelist = {};
      for (const cls of ['yjsDocAddressing', 'errorMessages', 'logTelemetryStrings', 'socketIoRooms_notYjsDocNames']) {
        for (const e of census.item7_bareProjectDocNames.productionBreakdown[cls] ?? []) {
          whitelist[e.file] = (whitelist[e.file] ?? 0) + (e.lines?.length ?? 0);
        }
      }
    } catch (e) {
      console.error(`check-collab-census: 结构性错误（exit 2）——y1c-t0-census.json item7 基线加载失败：${e.message}`);
      process.exit(2);
    }
    const occurrences = {};
    for (const p of files) {
      const lines = findBareProjectDocNameLines(byFile.get(p).raw);
      if (lines.length) occurrences[relOf(p)] = lines;
    }
    const details = reconcileCountWhitelist(occurrences, whitelist, '裸 docName 构造');
    const nBase = Object.values(whitelist).reduce((a, b) => a + b, 0);
    report('㉚', `裸 \`project:\${pid}\` docName 构造门（census ⑦ 基线派生 ${nBase} 处/${Object.keys(whitelist).length} 文件——新增裸构造须走 doc-name.util 单源；违规明细 file:line）`, details.length === 0, details);
  }

  // ㉛doc.exec 触碰面零增长（census ⑤ 基线清单——P3/P4 删除前只许零增长）：词面投影=
  //  getMap('exec') 出现数（census ⑤ 十条目+上游写点+读者中直触 exec map 的机械子集——上游写点
  //  经 writeExecStatus/deliverArtifact/writeBatch 服务原语不直触 map 故不计）。冻结值=2026-10-24
  //  实测；T32 删除 doc.exec 读写链——本组白名单已同步清零。
  const EXEC_MAP_WHITELIST = {
    // Y1c T32（spec §6.7 删除清单——census ⑤ 词面投影）：doc.exec 读写链退役——写原语
    // （applyWriteExecStatusToDoc/applyDeleteExecOrphansToDoc）与 vacuum 等价校验 exec keys 比对
    // 均已删除，白名单清零（T22 web 面先清——projectExecToStore/observeDeep 读源退役）。生产面
    // getMap('exec') 零容忍（旧档 wire 透传不触代码面）。
  };
  {
    const occurrences = {};
    for (const p of files) {
      const lines = findExecMapAccessLines(byFile.get(p).raw);
      if (lines.length) occurrences[relOf(p)] = lines;
    }
    const details = reconcileCountWhitelist(occurrences, EXEC_MAP_WHITELIST, 'doc.exec 触碰');
    report('㉛', `doc.exec 触碰面零容忍（getMap('exec') 生产面清零——T32 删除清单落地；census ⑤ 词面投影；违规明细 file:line）`, details.length === 0, details);
  }

  // ㉜Y.applyUpdate 消费面白名单（census ⑨ 现状调用点为基线；目标态=gate/load/import 三处——
  //  T9 建 gate pre-apply 后收紧）：冻结值=2026-10-24 实测 14 调用点/8 文件（=census ⑨
  //  productionCallPoints 14 逐文件对齐：inbound 4+离线 scratch 10；raw 计 15 含 local-backup:64
  //  注释提及——stripped 面不计，census⑨ 同注）。
  const APPLY_UPDATE_WHITELIST = {
    // load 档（装载/boot 回放）——apps/web/src/stores/canvasCollabRuntime.ts 条目已随
    // Y5 收尾终审钉 1 退役（exportDivergedContent 快照分支删除=bootDivergedSnapshot 死槽，
    // 唯一 tmp applyUpdate 随之消失——该文件 applyUpdate 白名单点归零）。
    'apps/api/src/modules/collab/collab-doc-registry.service.ts': 1,     // loadDocument spool 帧重放
    'apps/api/src/modules/collab/collab-persistence.service.ts': 1,     // withReplaySuppressed 重放抑制窗
    'apps/api/src/modules/execution/execution-request.service.ts': 2,   // Y1c T21：PG 前缀重建候选 doc（freeze 回退档——snapshot+updates 装载重放，load 档语义；G4 受理冻结读面）
    'apps/api/src/modules/collab/collab-maintenance.service.ts': 5,   // Y1c T27：EXPORTING/VERIFYING recordsOfHydration（快照+增量尾装载重放 ×2 处）+REBUILDING canonical 重建（load 档语义——§6.6 维护导出/复核/重建）→Y6 T9：+1=buildRestorePayload 快照行单次 apply（零增量尾——§3.3.2 恢复只读快照行）
    // （apps/web/src/stores/canvasCollabRuntime.ts: 1 已删——Y5 收尾终审钉 1）
    // import 档（备份导入）
    'apps/web/src/collab/canvas-local-backup.ts': 1,                     // applyLocalBackup（origin=provider 抑制回发；:64 注释提及不计——census⑨ 同注）
    // 离线 scratch 档（非 inbound——compact/快照解码/shrink 预演校准/巡检）
    'apps/api/src/modules/collab/canvas-doc-update.repository.ts': 2,   // compact temp doc 行集重放 ×2（applyUpdate 面——Y1c T10 未增：懒建档种子只 encode 不 apply）
    'apps/api/src/modules/collab/collab-document.service.ts': 2,
    'apps/api/src/modules/collab/collab-shrink.service.ts': 5,   // Y4a T5：+1=逐块化块预演量法 temp doc 铺底（measureFrames——量完即弃；Y4a T2 export-fresh 重建态直写同批不变）
    'apps/api/src/modules/collab/collab-integrity-probe.ts': 2,
    // Y1c T9（2026-10-24）gate 档落地：actor pre-apply 调用点 1（准入链 ⑤——origin=GateApplyOrigin）；
    // 白名单 14+1=15 点/9 文件（gate 档从注释升级为登记条目——Y1c T9 写入方换代）
    'apps/api/src/modules/collab/collab-project-actor.service.ts': 9,   // T9 pre-apply ⑤+T27 收口 I-3 deriveLifecycleFramesForReplay（基线装载×2+逐帙 apply）+T27 收尾 M-b memo 形 +5（基线槽装载×2+clone 编码应用+逐帙 apply+advance 推进——replay 重派生 load 档）
    // Y1c T25（写入方换代）：recovery import 档三点——候选 clone 快照 apply（§3.2 唯一 clone 场所）/
    // temp typed 内容并入候选/commit diff 以 origin='import' 直写 live（全量校验后受控生命周期操作）
    'apps/api/src/modules/collab/collab-recovery-import.service.ts': 4,   // Y4a T5：+1=effectiveDeletions 块预演量法 temp doc 铺底（measureDeletionFrames——量完即弃）
    // C2-2b（生产就绪收尾批·replay-canary 比对侧）：worker verify 重放档两点——replayPgSnapshot
    // 快照 state 铺底+增量帙按序应用（readAt 坐标重放进 fresh doc——load 档语义：PG 前缀重放比对，
    // 非 inbound 非写回）
    'apps/api/src/modules/collab/collab-canary-verify.worker.ts': 2,
    // C3a-6（水位不变量闭环）load 档两点：rebuild 定代重放 doc@S（loadForHydrationAt state 铺底+
    // 增量尾按序应用——PG 前缀重放非 inbound 非写回 live；与 canary verify readAt 重放同语义）
    'apps/api/src/modules/collab/binding-rebuild.service.ts': 2,
    // C3b-2（地基修复批·PG oracle 证人）load 档两点：scanUuidLeaves 定代重放 doc@S（state 铺底+
    // 增量尾按序应用——PG 前缀重放非 inbound 非写回 live；与 binding-rebuild collectRefsAt 同语义）
    'apps/api/src/modules/collab/oracle-worker.service.ts': 2,
    // C3a-6 genesis 种子含引用判定：seedState apply 进 scratch doc 扫 collectMediaIds（读侧判定
    // ——非装载非写回；零长 buffer 守卫直返）
    'apps/api/src/modules/collab/canvas-doc-genesis.ts': 1,
    // Y4a T4 撤销闸量法档两点：live 快照铺 temp doc（measureChunkFrames 切块两帧复测+两级自检
    // temp doc——离线 scratch 量完即弃，非 inbound 非写回；compact/shrink 预演同族）
    'apps/web/src/stores/timelineUndo.ts': 2,
  };
  {
    const occurrences = {};
    for (const p of files) {
      const lines = findLineOccurrences(byFile.get(p).stripped, /Y\.applyUpdate\(/g);
      if (lines.length) occurrences[relOf(p)] = lines;
    }
    const details = reconcileCountWhitelist(occurrences, APPLY_UPDATE_WHITELIST, 'Y.applyUpdate');
    const nWl = Object.values(APPLY_UPDATE_WHITELIST).reduce((a, b) => a + b, 0);
    report('㉜', `Y.applyUpdate 消费面白名单（gate/load/import 三档语义——现行 ${nWl} 点/12 文件冻结〔T9 gate 档+T21 PG 前缀重建档+C3a-6 rebuild/genesis 档；C3a-8 质量收口：reconcile 重放采集内联迁入 binding-rebuild collectRefsAt 单源——reconcile 文件零 applyUpdate〕；违规明细 file:line）`, details.length === 0, details);
  }

  // ㉝DirectConnection 检查（Controller 裁定 2——spec v5.4 §1.9 认错修正压倒 plan「零使用」字样）：
  //  口径=「serving 期业务写=0」——openDirectConnection 调用点=census ⑫ openSites 恰 2 处冻结
  //  （withDoc 直连读路径 readCanvas/shrink/export 在役 allowlist；residency withSession 常驻通道）；
  //  任何新增调用点即红。T22 主体批后该通道在役业务 doc 写仅 writeBatch 一点（经 withSession(write)）
  //  =登记红 until=T32（删除达成须移除登记否则 stale 红）；writeExecStatus 已切 PG 事件写面（doc.exec
  //  零写）——方法本体仍在册仅因 T32 删码清单（非 doc 写承载），登记保留 until=T32 删码核销。
  //  T22 收口批 M-13 核销：deliverArtifact 登记行移除——T22 主体批已切 RuntimeEvent PG 事件写面
  //  （零 doc 写），不再是 DirectConnection 通道业务写。
  const DIRECT_CONNECTION_WHITELIST = {
    'apps/api/src/modules/collab/collab-document.service.ts': 1,   // withDoc 直连（:78——读+维护写 shrink 族）
    'apps/api/src/modules/collab/collab-residency.service.ts': 1,  // withSession 常驻会话 acquire（:445）
  };
  const DIRECT_CONNECTION_BUSINESS_WRITE_REGISTERED_RED = {
    // Y1c T32 核销：writeExecStatus（T22 已切 PG 事件写面——方法在册登记）与 writeBatch（T32
    // 随 write-batch 端点退役删除——DI 门面/worker 令牌/孤儿清扫三消费面清零）两登记行移除：
    // serving 期业务 doc 写=0 目标态达成（通道 A 维护域 allowlist 不变）。
  };
  {
    const occurrences = {};
    for (const p of files) {
      const lines = findLineOccurrences(byFile.get(p).stripped, /openDirectConnection\s*\(/g);
      if (lines.length) occurrences[relOf(p)] = lines;
    }
    const details = reconcileCountWhitelist(occurrences, DIRECT_CONNECTION_WHITELIST, 'DirectConnection');
    const registered = [];
    for (const [method, reg] of Object.entries(DIRECT_CONNECTION_BUSINESS_WRITE_REGISTERED_RED)) {
      const target = files.find((p) => relOf(p) === reg.file);
      const present = target !== undefined && new RegExp(`\\b${method}\\s*\\(`).test(byFile.get(target).stripped);
      if (present) registered.push(`登记红（until=${reg.until}）${reg.file} ${method}——${reg.note}`);
      else details.push(`业务写登记项已消失——转绿达成请移除登记 ${reg.file} ${method}（until=${reg.until}）`);
    }
    report('㉝', 'DirectConnection 检查（openDirectConnection 恰 2 调用点=census ⑫ openSites；serving 期业务写=0 目标态达成——T32 核销：writeExecStatus T22 切 PG 事件〔登记移除〕+writeBatch 随 write-batch 端点退役删除；通道 A 维护域 allowlist 不变）',
      details.length === 0, [...details, ...registered]);
  }

  // ── ㉞ Y1c T10（census⑩ 删除面）：doc 写路径 advisory lock+canvas_doc_update_seq 清零断言 ──
  //  前置=census⑩ 三项消费点核（appendBatch/vacuumReplace/compact——y1c-t0-census.md §⑩）：
  //  T10 删 append/compact 两路（actor 单写者+WAL walSeq 构造性保证 seq 序≡提交序；compact=RR 快照），
  //  vacuumReplace 保留同键锁（T12 状态机化收口锚——census⑩ ⚠️ 注记兑现）。**Y1c T27 收尾 I-3'
  //  （Controller 裁定 (a) 接线）：appendBatch 恢复锁先行**=$transaction 首语句（lifecycle inTx 写面
  //  串行化——flush↔reconciler 并发窗 lifecycleSeq MAX+1 分配去重；T10 删锁论据只覆盖帙行面）——
  //  期望值 1→2（vacuumReplace+appendBatch；compact 维持去锁）。**Y6 T7：pruneSnapshots 两段式加锁**——
  //  两段式（行锁等 FOR SHARE → 新语句 DELETE）在并发调用者锚点不同时锁序倒置（40P01，真库实证），
  //  修法=事务首句 lockProject（per-project 串行化，仓锁序①）——期望值 2→3。CLI
  //  collab-renumber-layer.mjs 离线锁保留（跨进程保险，api 停写前提）。canvas_doc_update_seq 全仓清零
  //  （DROP 迁移 20261024140000——nextval 生产消费=旧单帧 append 已随 T9 退役；CLI 改道 MAX(seq)+1）。
  //  计法：C1-0 起 lockProject 单源=collab/project-lock.ts（repo private 抽出改 import——this. 前缀随
  //  退役删除）：repo 侧数 `lockProject(` 调用点（stripped——锁 SQL 住模板串会被剥，调用的语义锚；
  //  import 无括号不计数）恰 2；单源定义面 project-lock.ts 侧数 `function lockProject(|function lockScope(`
  //  双 advisory 定义（lockScope=scope 维键空间——前缀区分，C1-0 建）恰 2。
  //  序列名数 raw（迁移文件不在扫描面，仓内残留=代码/注释均可定位）。
  {
    const repoFile = files.find((p) => relOf(p) === 'apps/api/src/modules/collab/canvas-doc-update.repository.ts');
    const lockSrcFile = files.find((p) => relOf(p) === 'apps/api/src/modules/collab/project-lock.ts');
    const lockCalls = repoFile ? (byFile.get(repoFile).stripped.match(/\blockProject\(/g) ?? []).length : -1;
    const lockSrcDefs = lockSrcFile ? (byFile.get(lockSrcFile).stripped.match(/function lockProject\(|function lockScope\(/g) ?? []).length : -1;
    const lockPass = lockCalls === 3 && lockSrcDefs === 2;   // T27 收尾 I-3'：vacuumReplace+appendBatch 恢复锁先行（lifecycle inTx 写面——裁定 (a)）；Y6 T7：+pruneSnapshots（两段式跨锚点锁序倒置的串行化面）；compact 维持清零；C1-0 抽出后单源定义面=project-lock.ts（+lockScope scope 维）
    const seqDetails = [];
    for (const p of files) {
      const rel = relOf(p);
      if (!rel.startsWith('apps/api/src/')) continue;
      if (/canvas_doc_update_seq/.test(byFile.get(p).raw)) seqDetails.push(`${rel} 残留 canvas_doc_update_seq`);
    }
    // CLI（离线工具——.mjs 不在 collectProductionFiles 面，直读核对；行注释不计——命中面=真调用/真 SQL）
    let cliLock = -1; let cliSeq = -1;
    try {
      const cliSrc = fs.readFileSync(path.join(ROOT, 'scripts/collab-renumber-layer.mjs'), 'utf8');
      const cliCode = cliSrc.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
      cliLock = (cliCode.match(/pg_advisory_xact_lock/g) ?? []).length;
      cliSeq = (cliCode.match(/canvas_doc_update_seq|nextval\('canvas_doc/g) ?? []).length;
    } catch { /* 结构性缺失由 cliLock=-1 兜底判红 */ }
    const cliPass = cliLock === 1 && cliSeq === 0;   // 离线 CLI 同键锁保留（与 vacuumReplace 互斥保险）+序列清零
    report('㉞',
      `doc 写路径 advisory lock 面（census⑩ T10 锚+T27 收尾 I-3' 恢复——repo lockProject 恰 3 调用点=vacuumReplace〔T12 收口〕+appendBatch〔lifecycle inTx 写面串行化——Controller 裁定 (a)〕+pruneSnapshots〔Y6 T7 两段式串行化〕+CLI 离线锁保留；compact 维持清零+canvas_doc_update_seq src+CLI 面清零）`,
      lockPass && seqDetails.length === 0 && cliPass,
      [
      ...(!lockPass ? [`lockProject 调用点=${lockCalls}（期望恰 3=vacuumReplace+appendBatch〔I-3' 恢复〕+pruneSnapshots〔Y6 T7〕）/单源定义=${lockSrcDefs}（期望恰 2=lockProject+lockScope——C1-0 抽出 project-lock.ts 后 this. 前缀退役）——compact 须清零`] : []),
        ...seqDetails,
        ...(!cliPass ? [`CLI renumber：锁消费点=${cliLock}（期望恰 1）/序列残留=${cliSeq}（期望 0）`] : []),
      ]);
  }

  // ── ㉟ Y1c T19（plan v1.7 卡）：read-model-census.json 索引门（census③ 制度化执法——所有
  //    readCanvas/readRecordsFromMaps 调用点〔含 toReadModel/readCanvasFromDoc/
  //    readCanvasSnapshotCached 后继面〕在表内未分类即红）。两面：
  //    A. json 结构面（冻结契约 read-model-census.ts 消费——数据面为本 json）：entries 总数=
  //       READ_MODEL_CENSUS_FIXTURE_COUNT(27)+fixtures 总数=27+id 唯一+validateReadModelCensusEntry
  //       全过+shapeHash 复算相等（sha256hex(canonicalReadModelShapePayload))+entry.file/testAnchor
  //       仓内存在（锚新鲜度——锚 spec 消失即红）。
  //    B. 词法面对账（执法面只增不减——与 ㉙ toReadModel 直读白名单并存）：五 token 族 stripped
  //       出现计数 vs 冻结表（新增调用点=漂移红——同批补 census 条目+本表计数）；json 条目文件集
  //       与词法命中文件集双向包含（未分类文件红/stale 条目红）。
  //    合并模型注记（语义条目≠词法计数——两面各自冻结）：def+body 或 def+立即委托 合并一 reader
  //    一条目（doc-svc 4 条目/5 词法〔readCanvas def+body 合并〕、controller 1/2〔REST def+透传
  //    合并〕、port Direct 2/4 含 Http 独立、ydocBuilder 1/2〔web 读单源 def+body 合并〕）；registry
  //    等价校验同行双读=两条目。写者纪律（D9）：本门零写者触碰——data.fileId/result/status 写者
  //    与 execAligned fallback 不在读者面（T22/T32 删）。──
  const READ_MODEL_READER_LEXICAL = {
    'apps/api/src/modules/collab/collab-doc-registry.service.ts': 4,   // toReadModel×4（病理观测/vacuum 重建/等价校验同行双读）
    'apps/api/src/modules/collab/collab-document.service.ts': 5,       // readCanvas×2（def+fallback）+snapshotCached def+toReadModel×2
    'apps/api/src/modules/collab/collab-read.controller.ts': 2,        // readCanvas def+透传
    'apps/api/src/modules/collab/collab-canvas-read.controller.ts': 1, // T25b 微批 C-1：readCanvas 用户面透传（assertEditor 门——B 场景裁定 current 侧读径）
    'apps/api/src/modules/collab/collab-shrink.service.ts': 1,         // toReadModel×1（预演——Y4a T2：export-fresh 改经 rebuildDocFaithful 单源，影子源读 -1）
    'apps/api/src/modules/collab/collab-maintenance.service.ts': 1,    // Y1c T27：toReadModel×1（EXPORTING/VERIFYING recordsOfHydration——Y4a T2：canonical 改经 rebuildDocFaithful 单源，REBUILDING 直读 -1；api-maintenance-export 条目同批）
    'apps/api/src/modules/collab/collab-write.port.ts': 4,             // readCanvas abstract+Direct def/委托+Http def
    'apps/api/src/modules/execution/execution.service.ts': 1,          // readCanvas 计费读
    'apps/api/src/modules/execution/execution.controller.ts': 1,       // Y2 B2c：enqueue 入队前 readCanvas 建作者槽表
    'apps/api/src/modules/ai-image-edit/ai-image-edit.controller.ts': 1, // Y2 B2d：outpaint/erase/redraw 受理读作者槽
    'apps/api/src/modules/ai-image-edit/lighting/lighting.controller.ts': 1, // Y2 B2d：打光受理读作者槽
    'apps/api/src/modules/video-project/video-project.service.ts': 1,  // readCanvas regenerate 读
    'apps/api/src/modules/video-work/video-work-clone.service.ts': 1,  // readCanvas clone 读（读径④）
    'apps/api/src/modules/video-work/video-work.service.ts': 1,        // snapshotCached 公开快照读（读径①）
    'apps/web/src/collab/canvas-local-backup.ts': 1,                   // readCanvasFromDoc .json 反投影
    'apps/web/src/collab/ydocBuilder.ts': 2,                           // readCanvasFromDoc def+toReadModel（web 读单源）
    'apps/web/src/stores/canvasCollabRuntime.ts': 7,                   // readCanvasFromDoc×7（oracle/装载投影/对账/缓存快照+T25b B2 boot 合并异常检测+Y2 A2b recomputeRenderNodes 渲染列表重算+refreshNodeStoreFromDoc 漏斗尾 ns 快照——全模型只读扫描，消费形=web-runtime-apply-doc-to-store 同款全模型）
    'apps/web/src/stores/canvasIntents.ts': 3,                         // toReadModel×3（键集 oracle/组 record/差分尾）
    'apps/web/src/stores/canvasStore.ts': 1,                           // readCanvasFromDoc commitIntents 差分
  };
  {
    const details = [];
    let census;
    try {
      census = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'superpowers', 'census', READ_MODEL_CENSUS_FILENAME), 'utf8'));
    } catch (e) {
      console.error(`check-collab-census: 结构性错误（exit 2）——${READ_MODEL_CENSUS_FILENAME} 加载失败：${e.message}`);
      process.exit(2);
    }
    const entries = census.entries ?? [];
    // A. 结构面
    if (entries.length !== READ_MODEL_CENSUS_FIXTURE_COUNT) details.push(`条目数 ${entries.length} ≠ 冻结 ${READ_MODEL_CENSUS_FIXTURE_COUNT}（READ_MODEL_CENSUS_FIXTURE_COUNT）`);
    const fixtureTotal = entries.reduce((a, e) => a + (Array.isArray(e.fixtures) ? e.fixtures.length : 0), 0);
    if (fixtureTotal !== READ_MODEL_CENSUS_FIXTURE_COUNT) details.push(`fixtures 总数 ${fixtureTotal} ≠ 冻结 ${READ_MODEL_CENSUS_FIXTURE_COUNT}`);
    const ids = new Set(entries.map((e) => e.id));
    if (ids.size !== entries.length) details.push('id 重复（census 内 id 必须唯一）');
    for (const e of entries) {
      const problems = validateReadModelCensusEntry(e);
      if (problems.length) details.push(`${e.id ?? '?'} 形态违规：${problems.join('；')}`);
      if (typeof e.id === 'string' && typeof e.file === 'string' && Array.isArray(e.fields) && typeof e.testAnchor === 'string') {
        const want = createHash('sha256').update(canonicalReadModelShapePayload(e), 'utf8').digest('hex');
        if (typeof e.shapeHash === 'string' && e.shapeHash !== want) details.push(`${e.id} shapeHash 复算不等（payload 漂移未重签）`);
        if (!fs.existsSync(path.join(ROOT, e.file))) details.push(`${e.id} file 不存在 ${e.file}`);
        if (!fs.existsSync(path.join(ROOT, e.testAnchor))) details.push(`${e.id} testAnchor 不存在 ${e.testAnchor}（锚 spec 消失——需改锚）`);
      }
    }
    // B. 词法面对账
    const READER_TOKENS = [/readCanvas\(/g, /readCanvasFromDoc\(/g, /readCanvasSnapshotCached\(/g, /toReadModel\(/g, /readRecordsFromMaps\(/g];
    const occurrences = {};
    for (const p of files) {
      const stripped = byFile.get(p).stripped;
      const n = READER_TOKENS.reduce((a, re) => a + (stripped.match(re) ?? []).length, 0);
      if (n) occurrences[relOf(p)] = n;
    }
    for (const [f, n] of Object.entries(READ_MODEL_READER_LEXICAL)) {
      const got = occurrences[f];
      if (got === undefined) details.push(`读者词法点消失 ${f}（冻结 ${n}——清单需同步）`);
      else if (got !== n) details.push(`读者词法计数漂移 ${f}: 冻结 ${n} 实际 ${got}（新增调用点须同批补 census 条目+本表）`);
    }
    for (const f of Object.keys(occurrences)) {
      if (!(f in READ_MODEL_READER_LEXICAL)) details.push(`未分类读者调用点 ${f} ×${occurrences[f]}（read-model-census.json 未登记即红）`);
    }
    // json 条目文件集与词法命中文件集双向包含
    const entryFiles = new Set(entries.map((e) => e.file));
    for (const f of entryFiles) if (!(f in READ_MODEL_READER_LEXICAL)) details.push(`census 条目文件 ${f} 不在词法命中面（stale 条目——reader 已消失需核销）`);
    for (const f of Object.keys(READ_MODEL_READER_LEXICAL)) if (!entryFiles.has(f)) details.push(`词法命中文件 ${f} 无 census 条目（未分类即红）`);
    report('㉟', `read-model-census.json 索引门（T19——34 条目/34 fixture/shapeHash 复算+五 token 族词法对账 ${Object.values(READ_MODEL_READER_LEXICAL).reduce((a, b) => a + b, 0)} 点/${Object.keys(READ_MODEL_READER_LEXICAL).length} 文件；未分类新增即红）`, details.length === 0, details);
  }

  // ㊱canvasProject.create 调用点必经 governance（C2-0 plan Task C2-0——schema 闭包扫不到调用路径，
  // CI census 执法）：CanvasProject 建行面生产调用点两处（ProjectService.create /api/projects 第一
  // 路径+CanvasService.create 第二创建路径——直建 project+Template+genesis 不经 ProjectService），
  // 每调用文件内 ensureProjectGovernance 调用数须 ≥ canvasProject.create 调用数（漏接=该路径项目
  // compact 永久 fail-closed——C2-1 OpsGate 两行校验缺项目行即拒）。防扫描腐烂锚：两已知路径文件
  // 必在命中面（改名/迁移载体=有意动作，同步本白名单）。
  {
    const GOVERNANCE_WIRED_FILES = [
      'apps/api/src/modules/project/project.service.ts',
      'apps/api/src/modules/canvas/canvas.service.ts',
    ];
    const details = [];
    const createHits = new Map();   // rel file → canvasProject.create 调用数
    for (const p of files) {
      const n = (byFile.get(p).stripped.match(/\.canvasProject\.create\s*\(/g) ?? []).length;
      if (n) createHits.set(relOf(p), n);
    }
    for (const [f, n] of createHits) {
      const p = files.find((x) => relOf(x) === f);
      const govs = (byFile.get(p).stripped.match(/\bensureProjectGovernance\s*\(/g) ?? []).length;
      if (govs < n) details.push(`${f}: canvasProject.create ×${n} 但 ensureProjectGovernance ×${govs}——漏接（该路径项目 compact 永久 fail-closed）`);
    }
    for (const f of GOVERNANCE_WIRED_FILES) {
      if (!createHits.has(f)) details.push(`已知创建路径消失 ${f}（canvasProject.create 零命中——载体迁移/改名须同步 GOVERNANCE_WIRED_FILES）`);
    }
    const total = [...createHits.values()].reduce((a, b) => a + b, 0);
    report('㊱', `canvasProject.create 调用点必经 governance（C2-0——${total} 调用点/${createHits.size} 文件全 wired；定义面=collab/project-governance.service.ts）`, details.length === 0 && total >= 1, details);
  }

  // ── ㊲ C4-b（plan Task C4-2——生产就绪收尾批·project-erasure）：scope 列闭包+scope-alias-registry
  //    diff（**新增表/列未登记=CI 红**——R15 fence census 数据面执法）：
  //    A. schema.prisma 解析：含 `projectId`/`teamId` 字段的模型闭包 vs scope-column.registry.ts
  //       PROJECT_COLUMN_MODELS/TEAM_COLUMN_MODELS 双向 diff（schema 有而 registry 无=未登记红；
  //       registry 有而 schema 无=stale 红）；
  //    B. PROJECT_SCOPE_ALIASES 别名条目（列名扫描找不到的项目关联列——plan ㉓）：model+column 须在
  //       schema 实存（拼错/列改名=红）；别名与字面闭包不得重复登记（重复=红）。
  //    registry 文件本体存在性=防扫描腐烂锚（载体迁移须同步本路径）。──
  {
    const REGISTRY_PATH = 'apps/api/src/modules/collab/scope-column.registry.ts';
    const details = [];
    const registryAbs = path.join(ROOT, REGISTRY_PATH);
    if (!fs.existsSync(registryAbs)) {
      console.error(`check-collab-census: 结构性错误（exit 2）——${REGISTRY_PATH} 加载失败：scope registry 载体消失`);
      process.exit(2);
    }
    const registrySrc = fs.readFileSync(registryAbs, 'utf8');
    // A. schema 闭包解析（model 块内 projectId/teamId 字段——stripped 注释不参与）
    const schemaSrc = fs.readFileSync(path.join(ROOT, 'apps/api/prisma/schema.prisma'), 'utf8');
    const schemaModels = new Map();   // name → { hasProjectId, hasTeamId, columns:Set }
    for (const m of schemaSrc.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
      const cols = new Set([...m[2].matchAll(/^\s*(\w+)\s+\w+/gm)].map((f) => f[1]));
      schemaModels.set(m[1], { hasProjectId: cols.has('projectId'), hasTeamId: cols.has('teamId'), columns: cols });
    }
    // registry 数组字面提取（as const 前；`= [` 空格容忍——registry 格式自由域）
    const extractList = (name) => {
      const hit = registrySrc.match(new RegExp(`export const ${name}[^=]*=\\s*\\[([\\s\\S]*?)\\]\\s*as const`));
      if (!hit) { details.push(`registry 缺 ${name} 数组（形态漂移——须同步本 census 提取器）`); return []; }
      return [...hit[1].matchAll(/'([A-Za-z]\w*)'/g)].map((x) => x[1]);
    };
    const regProject = extractList('PROJECT_COLUMN_MODELS');
    const regTeam = extractList('TEAM_COLUMN_MODELS');
    const schemaProjectModels = [...schemaModels.entries()].filter(([, v]) => v.hasProjectId).map(([k]) => k);
    const schemaTeamModels = [...schemaModels.entries()].filter(([, v]) => v.hasTeamId).map(([k]) => k);
    for (const m of schemaProjectModels) if (!regProject.includes(m)) details.push(`schema 模型 ${m} 含 projectId 列未登记 PROJECT_COLUMN_MODELS（新增表/列必须同批登记+接线分档注释——R15 fence census）`);
    for (const m of regProject) if (!schemaProjectModels.includes(m)) details.push(`PROJECT_COLUMN_MODELS 登记 ${m} 在 schema 无 projectId 列（stale——列改名/删除须同步）`);
    for (const m of schemaTeamModels) if (!regTeam.includes(m)) details.push(`schema 模型 ${m} 含 teamId 列未登记 TEAM_COLUMN_MODELS（同上）`);
    for (const m of regTeam) if (!schemaTeamModels.includes(m)) details.push(`TEAM_COLUMN_MODELS 登记 ${m} 在 schema 无 teamId 列（stale）`);
    // B. 别名条目（PROJECT_SCOPE_ALIASES 对象字面提取）
    const aliasBlock = registrySrc.match(/export const PROJECT_SCOPE_ALIASES[^=]*=\s*\[([\s\S]*?)\]\s*as const/);
    const aliasRe = /\{\s*model:\s*'(\w+)'\s*,\s*column:\s*'(\w+)'/g;
    const aliases = aliasBlock ? [...aliasBlock[1].matchAll(aliasRe)].map((x) => ({ model: x[1], column: x[2] })) : [];
    const seenAlias = new Set();
    for (const a of aliases) {
      const sm = schemaModels.get(a.model);
      if (!sm) details.push(`别名条目 ${a.model}.${a.column}：模型不在 schema（stale）`);
      else if (!sm.columns.has(a.column)) details.push(`别名条目 ${a.model}.${a.column}：列不在 schema（拼写/改名漂移）`);
      const key = `${a.model}.${a.column}`;
      if (seenAlias.has(key)) details.push(`别名条目重复登记 ${key}`);
      seenAlias.add(key);
      if (a.column === 'projectId' || a.column === 'teamId') details.push(`别名条目 ${key} 为字面列（属闭包清单域——别名表禁重复登记）`);
    }
    if (aliases.length < 8) details.push(`别名条目数 ${aliases.length} < 8（plan ㉓ 五项+桥/谓词补全；Y4a T8：VideoProject.workflowId 随表整删清出——条目删减须同步本下限）`);
    report('㊲', `scope 列闭包+scope-alias-registry diff（C4-b——projectId 模型 ${schemaProjectModels.length}/${regProject.length}、teamId 模型 ${schemaTeamModels.length}/${regTeam.length}、别名 ${aliases.length} 条双向 diff；新增表/列未登记即红）`, details.length === 0, details);
  }

  // ── ㊳ C4-b（plan Task C4-2 read census 承接——C4-a 评审 P2-8）：CanvasProject raw SQL 读写点
  //    白名单（读过滤 Proxy 旁路面机器执法）。Proxy 只辖 canvasProject delegate 读（findUnique 族
  //    注入 ACTIVE 谓词）——raw SQL（$queryRaw/$executeRaw）经引擎不走 delegate=旁路面。白名单各条
  //    带语义注记（fence FOR SHARE 分义读/worker ACTIVE 谓词批选/skip 面判定/tombstone 批置写——
  //    **旁路≠泄漏**：各条读的是 lifecycleState 本身或带 ACTIVE 谓词或写点在 ErasureContext 域；
  //    新增 raw CanvasProject 语句未登记即红。C4-b 质量评审 Minor#5：regex 扩 UPDATE|INTO（读写面）。──
  {
    const RAW_CANVASPROJECT_FILES = {
      'apps/api/src/modules/collab/project-lock.ts': 1,                    // fenceProject FOR SHARE（分义读单源）
      'apps/api/src/modules/collab/project-erasure.ts': 1,                 // openProjectErasure FOR SHARE（tombstone 事务内）
      'apps/api/src/modules/collab/project-erasure.poller.ts': 2,          // team run 批选择（ACTIVE 谓词=游标）+批置 tombstone UPDATE（C4-b Minor#5 扩 UPDATE 面——worker 写点 ErasureContext 域）
      'apps/api/src/modules/collab/project-governance.service.ts': 1,      // governance origin 写 UPDATE ... IS DISTINCT FROM（C4-b Minor#5 扩 UPDATE 面——创建路径写点，行集=刚建 ACTIVE 行）
      'apps/api/src/modules/collab/canvas-doc-update.repository.ts': 2,    // readLifecycleState（装载门分义读——C4-b）+C3b-4a appendBatch 事务首段 barrier 检（teamId 子查询单查——ACTIVE 拒；DeletionBarrier teamId @id PK 探针）
      'apps/api/src/modules/collab/collab-append-audit.worker.ts': 1,      // C3 审计 skip 面（inactive 判定列）
      'apps/api/src/modules/collab/projection-backfill.runner.ts': 1,      // C3a-8 修复批 I2：lifecycleState 分义读（非 ACTIVE/行缺=bail-out——delegate 读过滤见不到非 ACTIVE 行，故 raw 必要）
      'apps/api/src/modules/collab/collab-replay-canary.poller.ts': 2,     // canary active 计数+候选批（ACTIVE 谓词）
      'apps/api/src/modules/collab/collab-canary-verify.worker.ts': 2,     // pin 候选 join（inactive 判定列）
      'apps/api/src/modules/collab/oracle-worker.service.ts': 3,          // C3b-2 oracle worker：候选批 join（ACTIVE 谓词）+CAS 写事务内 teamId 读（DELETING 项目照扫——删除序 oracle 在 barrier 前）+coverage/scan_age 指标 join（ACTIVE 谓词）
      'apps/api/src/modules/collab/runtime-feed.retention.service.ts': 2,  // retention 扫 join ACTIVE（C1 scope 过滤）
      'apps/api/src/modules/execution/execution-request.retention.service.ts': 7, // 同上（两扫面+过期扫/stuck 扫族 raw joins）
      'apps/api/src/modules/project/project.service.ts': 1,                // cleanDrafts FOR UPDATE 选择（ACTIVE 谓词）
      'apps/api/src/modules/team/project-permission.service.ts': 1,        // lifecycleStateOf（auth fast-path 分义读——C4-b）
      'apps/api/src/modules/collab/collab-erasure-registry.service.ts': 5, // TD-33/C1b T9：registry 快照 SQL（CanvasProject 起点支 1+run 支两 EXISTS+purgeable NOT EXISTS 各 1+端点 live 复检 1——全只读判定面，无写）
      'apps/api/src/modules/media-delivery/projection-outbox.poller.ts': 1, // Y3 T3 作废终态七步②：同事务 CanvasProject FOR SHARE 分义读（plan v3.0——行不在/lifecycleState≠ACTIVE=零事件行标 orphaned；delegate 读过滤见不到非 ACTIVE 行故 raw 必要）
    };
    const details = [];
    const occurrences = {};
    // raw SQL 探测器：FROM/JOIN/UPDATE/INSERT INTO "CanvasProject" 词形（**raw 源**——census stripped
    // 剥模板文本不可用；计数被白名单锁死=注释伪命中/漂移皆红〔有意动作同步〕。C4-b 质量评审 Minor#5：
    // 扩 UPDATE|INTO——raw 写面〔批置 tombstone 等〕进执法面）。
    const RAW_CP_RE = /(?:FROM|JOIN|UPDATE|INTO)\s+"CanvasProject"/g;
    for (const p of files) {
      const n = (byFile.get(p).raw.match(RAW_CP_RE) ?? []).length;
      if (n) occurrences[relOf(p)] = n;
    }
    for (const [f, n] of Object.entries(RAW_CANVASPROJECT_FILES)) {
      const got = occurrences[f];
      if (got === undefined) details.push(`raw CanvasProject 语句消失 ${f}（冻结 ${n}——载体迁移须同步本白名单）`);
      else if (got !== n) details.push(`raw CanvasProject 计数漂移 ${f}: 冻结 ${n} 实际 ${got}（新增 raw 读=Proxy 旁路面，须登记语义注记或改走 delegate）`);
    }
    for (const f of Object.keys(occurrences)) {
      if (!(f in RAW_CANVASPROJECT_FILES)) details.push(`未登记 raw CanvasProject 语句 ${f} ×${occurrences[f]}（读过滤 Proxy 旁路——登记语义注记或改走 delegate 面）`);
    }
    report('㊳', `CanvasProject raw SQL 白名单（C4-b read census——Proxy 旁路面 ${Object.values(occurrences).reduce((a, b) => a + b, 0)} 点/${Object.keys(occurrences).length} 文件全登记；新增即红）`, details.length === 0, details);
  }

  // ── ㊴ C3b-3（plan Task C3b-3——spec 2026-11-11-foundation-batch-design.md §3.4-6：「新增 mediaId
  //    列必须登记否则 census 红」）：media-referrer.registry ↔ schema.prisma 联动门——
  //    A. registry 条目 {table,column,kind} 三元提取（MEDIA_REFERRERS 数组字面）→ schema 实存校验
  //       （模型/列缺=拼写/改名漂移红；kind 域外红；重复登记红；条目数下限 10=spec §3.4-6 枚举面）；
  //    B. 反向：schema 全部 **mediaId 命名列**（/[mM]ediaId$/）必须 registry 登记 ∥ 见证人/伴随列
  //       白名单（MediaBinding.mediaId/CanvasReferenceOracle.mediaId=service 两臂〔registry 形状外的
  //       并集成员——join header 决策级校验非三元可表达〕；MediaFact.mediaId=media 自身事实行 FK 随行
  //       级联非引用；StorageReservation.mediaId=@unique 上传配额预留锚〔1:1 生命周期伴随列〕非引用）。
  //       objectKey/键面（coverKey/objectKey 等）无通用命名律——经 A 条目实存校验+条目数下限钉住
  //       （裁定记录 C3b-3 汇报：mediaId 命名面机器执法，键面=登记存在性执法）。
  //    registry 文件本体存在性=防扫描腐烂锚（载体迁移须同步本路径）。──
  {
    const REGISTRY_PATH = 'apps/api/src/modules/collab/media-referrer.registry.ts';
    const details = [];
    const registryAbs = path.join(ROOT, REGISTRY_PATH);
    if (!fs.existsSync(registryAbs)) {
      console.error(`check-collab-census: 结构性错误（exit 2）——${REGISTRY_PATH} 加载失败：referrer registry 载体消失`);
      process.exit(2);
    }
    const registrySrc = fs.readFileSync(registryAbs, 'utf8');
    // A. registry 三元提取（resolve 闭包体不参与——table/column/kind 字面序固定）
    const block = registrySrc.match(/export const MEDIA_REFERRERS[^=]*=\s*\[([\s\S]*?)\]\s*;/);
    const entryRe = /table:\s*'(\w+)'\s*,\s*column:\s*'(\w+)'\s*,\s*kind:\s*'(mediaId|objectKey)'/g;
    const entries = block ? [...block[1].matchAll(entryRe)].map((m) => ({ table: m[1], column: m[2], kind: m[3] })) : [];
    if (!block) details.push('registry 缺 MEDIA_REFERRERS 数组（形态漂移——须同步本 census 提取器）');
    // kind 域对账（M3 加固）：block 内 kind:'…' 字面出现数 ≠ 有效提取数 ⇒ 域外 kind/形态漂移即红
    //（提取器 kind 组仅 (mediaId|objectKey)——坏 kind 条目不进 entries，无对账则静默逃检、仅条目
    //  下限兜底；对账使头注「kind 域外红」声明为真）。
    const kindLiterals = block ? [...block[1].matchAll(/kind:\s*'/g)].length : 0;
    if (kindLiterals !== entries.length) details.push(`kind 域对账失败：kind 字面 ${kindLiterals} 处 vs 有效提取 ${entries.length} 条（域外 kind/字段形态漂移——修条目或同步提取器）`);
    // schema 模型解析（㊲ 同款）
    const schemaSrc = fs.readFileSync(path.join(ROOT, 'apps/api/prisma/schema.prisma'), 'utf8');
    const schemaModels = new Map();
    for (const m of schemaSrc.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
      schemaModels.set(m[1], new Set([...m[2].matchAll(/^\s*(\w+)\s+\w+/gm)].map((f) => f[1])));
    }
    const seen = new Set();
    for (const e of entries) {
      const key = `${e.table}.${e.column}`;
      const cols = schemaModels.get(e.table);
      if (!cols) details.push(`registry 条目 ${key}：模型不在 schema（stale）`);
      else if (!cols.has(e.column)) details.push(`registry 条目 ${key}：列不在 schema（拼写/改名漂移）`);
      if (seen.has(key)) details.push(`registry 条目重复登记 ${key}`);
      seen.add(key);
    }
    if (entries.length < 9) details.push(`registry 条目数 ${entries.length} < 9（spec §3.4-6 枚举面；Y4a T8：VideoProject.data 条目随表整删清出——条目删减须同步本下限）`);
    // B. mediaId 命名列反向闭包（登记 ∥ 见证人/伴随列白名单）
    const WITNESS_OR_COMPANION_MEDIAID_COLUMNS = {
      'MediaBinding.mediaId': 'isMediaReferenced Binding 臂（media-reference.service——投影证人）',
      'CanvasReferenceOracle.mediaId': 'isMediaReferenced Oracle 臂（join header 决策级校验——PG 证人）',
      'MediaFact.mediaId': 'media 自身事实行 FK（随行级联非引用）',
      'StorageReservation.mediaId': '上传配额预留锚（@unique 1:1 生命周期伴随列非引用）',
      // Y2 B1（D8/裁决 16）：authorMediaId=受理时刻冻结作者槽**快照**（释放后超期快照非活引用；
      // 活引用保护面=Y2 B2a MediaBinding 投影臂——释放序 projectBindings→released=true）
      'GenerationIntent.authorMediaId': 'Y2 冻结作者槽快照（claim 捕获——非删除保护引用面，活引用=B2a 投影臂）',
      'ExecutionNodePlan.authorMediaId': 'Y2 plan 行同款冻结快照（B2 换真捕获——非删除保护引用面）',
      // Y2 D1t（spec v2.13 §3 D5 第⑤条）：bindSourceMediaId=跨团队粘贴幂等元组列（幂等比对锚——
      // 同 commandId 重试分诊 BIND_COMMAND_MISMATCH；非删除保护引用面，不复用 projectId、非血缘）
      'Media.bindSourceMediaId': 'Y2 粘贴幂等元组（幂等比对锚非删除保护引用——spec v2.13 D5 新行字段）',
    };
    const registeredCols = new Set(entries.map((e) => `${e.table}.${e.column}`));
    for (const [model, cols] of schemaModels) {
      for (const col of cols) {
        if (!/[mM]ediaId$/.test(col)) continue;
        const key = `${model}.${col}`;
        if (!registeredCols.has(key) && !(key in WITNESS_OR_COMPANION_MEDIAID_COLUMNS)) {
          details.push(`schema 列 ${key}（mediaId 命名）未登记 MEDIA_REFERRERS（新增 mediaId 引用列必须同批登记——spec §3.4-6；非引用面入白名单须带语义注记）`);
        }
      }
    }
    for (const key of Object.keys(WITNESS_OR_COMPANION_MEDIAID_COLUMNS)) {
      const [model, col] = key.split('.');
      const cols = schemaModels.get(model);
      if (!cols || !cols.has(col)) details.push(`白名单条目 ${key} 在 schema 消失（stale——列删除须同步本白名单）`);
    }
    const mediaIdEntries = entries.filter((e) => e.kind === 'mediaId').length;
    report('㊴', `media-referrer registry↔schema 联动（C3b-3——条目 ${entries.length} 全实存+kind 域校验（mediaId ${mediaIdEntries}/objectKey ${entries.length - mediaIdEntries}）；schema mediaId 命名列=registry ∪ ${Object.keys(WITNESS_OR_COMPANION_MEDIAID_COLUMNS).length} 见证人/伴随列白名单双向闭合；新增 mediaId 列未登记即红）`, details.length === 0, details);
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\ncheck-collab-census: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) { console.error(`check-collab-census FAIL: ${failed.map((f) => f.id).join(' ')}`); process.exit(1); }
}
