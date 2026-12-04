#!/usr/bin/env node
// scripts/check-paid-queue-attempts.mjs —— 批 A：付费队列默认 attempts:1 静态门禁。
//
// 背景：PAID_QUEUE_NAMES 的每条队列（execution / ai-image-edit）每多一处 registerQueue，
// 实际生效的 defaultJobOptions 就是「最后一次注册合并」的结果；漏写 attempts ⇒ 回落
// forRoot 的 attempts:3 ⇒ 付费外呼会自动重投。本门禁要求**每一处**注册都显式求值为 1。
//
// 判据：名单从 worker-presence.service.ts 的 PAID_QUEUE_NAMES 派生（QUEUE_NAMES.X → queue.constants.ts
// 解字符串）；扫 apps/api/src/**/*.module.ts 的每一次 registerQueue(，括号配对后逐个对象实参；
// name 解一层（字面量 / QUEUE_NAMES.X / 本文件 import 的标识符 → export const ID = '...' 或
// export const ID = QUEUE_NAMES.X）；付费名字才求值 defaultJobOptions（...IDENT 读常量对象，随后
// attempts: 数字覆盖），结果必须为 1。名字或展开目标解不出 = 退出码 2（结构无法解析）。
//
// 退出码：0 通过 / 1 违规 / 2 结构无法解析。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PRESENCE_FILE = 'apps/api/src/modules/worker-presence/worker-presence.service.ts';
const CONSTANTS_FILE = 'apps/api/src/config/queue.constants.ts';

/** 剥行注释（字符串外部的 // … 到行尾）——注释里的中文标点/冒号会干扰对象解析。 */
function stripLineComments(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === '\\') { out += text[i + 1] ?? ''; i += 1; }
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    out += ch;
  }
  return out;
}

/** 括号配对切出 registerQueue(...) 的实参文本（从 '(' 起；跳过字符串字面量）。 */
function extractCallArgs(text, openParenIdx) {
  let depth = 0;
  let i = openParenIdx;
  let quote = null;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { args: text.slice(openParenIdx + 1, i), end: i };
    }
  }
  return null;
}

/** 顶层逗号切分（跳过字符串与嵌套括号/花括号）。 */
function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '{' || ch === '[') depth += 1;
    else if (ch === ')' || ch === '}' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out.map((s) => s.trim()).filter((s) => s !== '');
}

/** 对象字面量文本 → 顶层键值对（顺序保留）。 */
function objectEntries(objectText) {
  const trimmed = objectText.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const inner = trimmed.slice(1, -1);
  return splitTopLevel(inner).map((entry) => {
    const spread = entry.match(/^\.\.\.\s*([A-Za-z_$][\w$]*)$/);
    if (spread) return { spread: spread[1] };
    const m = entry.match(/^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+)$/);
    if (!m) return { unknown: entry };
    return { key: m[1], value: m[2].trim() };
  });
}

/** 解析某文件的 import：本地标识符 → { moduleSpec, importedName }。 */
function parseImports(text) {
  const map = new Map();
  const re = /import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]/g;
  for (const m of text.matchAll(re)) {
    for (const part of m[1].split(',')) {
      const p = part.trim();
      if (!p) continue;
      const asMatch = p.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (asMatch) map.set(asMatch[2], { spec: m[2], imported: asMatch[1] });
      else if (/^[A-Za-z_$][\w$]*$/.test(p)) map.set(p, { spec: m[2], imported: p });
    }
  }
  return map;
}

/** 从文件文本解 `export const ID = <rhs>` 的 RHS 文本（剥尾部 `as const` / 分号）。 */
function exportedConstRhs(text, id) {
  const re = new RegExp(`export\\s+const\\s+${id}\\s*(?::[^=]+)?=\\s*([\\s\\S]*?);`);
  const m = text.match(re);
  if (!m) return null;
  return m[1].replace(/\s+as\s+const\s*$/, '').replace(/;\s*$/, '').trim();
}

/** QUEUE_NAMES 表：从 queue.constants.ts 解 X → 字符串。 */
function parseQueueNames(constantsText) {
  const rhs = exportedConstRhs(constantsText, 'QUEUE_NAMES');
  if (!rhs || !rhs.startsWith('{')) return null;
  const table = new Map();
  for (const entry of objectEntries(rhs) ?? []) {
    if (!entry.key) continue;
    const m = entry.value.match(/^'([^']*)'$/) ?? entry.value.match(/^"([^"]*)"$/);
    if (m) table.set(entry.key, m[1]);
  }
  return table;
}

/** name 表达式 → 字符串（一层解析：字面量 / QUEUE_NAMES.X / import 的标识符）。 */
function resolveQueueName(expr, fileRel, fileText, files, queueNames, importedConstCache) {
  const text = expr.trim();
  const lit = text.match(/^'([^']*)'$/) ?? text.match(/^"([^"]*)"$/);
  if (lit) return { value: lit[1] };
  const qn = text.match(/^QUEUE_NAMES\.([A-Za-z_$][\w$]*)$/);
  if (qn) {
    if (!queueNames || !queueNames.has(qn[1])) return { error: `QUEUE_NAMES.${qn[1]} 在常量表解不出` };
    return { value: queueNames.get(qn[1]) };
  }
  if (!/^[A-Za-z_$][\w$]*$/.test(text)) return { error: `name 表达式无法解析: ${text}` };
  const imp = parseImports(fileText).get(text);
  if (!imp) return { error: `name 标识符 ${text} 无本文件 import` };
  const targetRel = resolveModulePath(fileRel, imp.spec, files);
  if (!targetRel) return { error: `import 目标解析失败: ${imp.spec}` };
  const targetText = files[targetRel];
  const key = `${targetRel}#${imp.imported}`;
  if (importedConstCache.has(key)) return importedConstCache.get(key);
  const rhs = exportedConstRhs(targetText, imp.imported);
  if (!rhs) return { error: `${targetRel} 无 export const ${imp.imported}` };
  const result = resolveQueueName(rhs, targetRel, targetText, files, queueNames, importedConstCache);
  importedConstCache.set(key, result);
  return result;
}

/** 相对 import 的模块路径 → 文件表键（补 .ts / /index.ts）。 */
function resolveModulePath(fromRel, spec, files) {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  for (const cand of [base, `${base}.ts`, `${base}/index.ts`]) {
    if (files[cand] !== undefined) return cand;
  }
  return null;
}

/** 求值 defaultJobOptions 对象的 attempts（...IDENT 读常量 attempts，随后 attempts: 数字覆盖）。 */
function evaluateAttempts(objectText, fileRel, fileText, files, importedConstCache) {
  const entries = objectEntries(objectText);
  if (!entries) return { error: 'defaultJobOptions 不是对象字面量' };
  let attempts;
  for (const e of entries) {
    if (e.unknown) return { error: `defaultJobOptions 条目无法解析: ${e.unknown}` };
    if (e.spread) {
      const imp = parseImports(fileText).get(e.spread);
      if (!imp) return { error: `spread 标识符 ${e.spread} 无本文件 import` };
      const targetRel = resolveModulePath(fileRel, imp.spec, files);
      if (!targetRel) return { error: `spread import 目标解析失败: ${imp.spec}` };
      const rhs = exportedConstRhs(files[targetRel], imp.imported);
      const obj = rhs && objectEntries(rhs);
      if (!obj) return { error: `${targetRel} 的 ${imp.imported} 不是对象字面量` };
      const at = obj.find((x) => x.key === 'attempts');
      if (!at) return { error: `${targetRel} 的 ${imp.imported} 无 attempts` };
      const num = Number(at.value);
      if (!Number.isInteger(num)) return { error: `${targetRel} 的 ${imp.imported}.attempts 非整数` };
      attempts = num;
      continue;
    }
    if (e.key === 'attempts') {
      const num = Number(e.value);
      if (!Number.isInteger(num)) return { error: `attempts 非整数: ${e.value}` };
      attempts = num;
    }
  }
  return { attempts };
}

/**
 * 核（纯函数——测试传虚拟文件表）。返回 { exitCode, violations[], structural[] }。
 */
export function checkPaidQueueAttempts(files) {
  const violations = [];
  const structural = [];
  const presenceText = files[PRESENCE_FILE];
  const constantsText = files[CONSTANTS_FILE];
  if (presenceText === undefined) return { exitCode: 2, violations, structural: [`缺 ${PRESENCE_FILE}`] };
  if (constantsText === undefined) return { exitCode: 2, violations, structural: [`缺 ${CONSTANTS_FILE}`] };

  // 名单派生：PAID_QUEUE_NAMES 的每个 QUEUE_NAMES.X
  const namesRhs = exportedConstRhs(presenceText, 'PAID_QUEUE_NAMES');
  if (!namesRhs) return { exitCode: 2, violations, structural: ['worker-presence.service.ts 无 PAID_QUEUE_NAMES'] };
  const queueNames = parseQueueNames(constantsText);
  if (!queueNames) return { exitCode: 2, violations, structural: ['queue.constants.ts 的 QUEUE_NAMES 解不出'] };
  const paid = new Set();
  for (const item of splitTopLevel(namesRhs.replace(/^\s*\[/, '').replace(/\]\s*$/, ''))) {
    const m = item.trim().match(/^QUEUE_NAMES\.([A-Za-z_$][\w$]*)$/);
    if (!m || !queueNames.has(m[1])) {
      return { exitCode: 2, violations, structural: [`PAID_QUEUE_NAMES 条目解不出: ${item.trim()}`] };
    }
    paid.add(queueNames.get(m[1]));
  }
  if (paid.size === 0) return { exitCode: 2, violations, structural: ['PAID_QUEUE_NAMES 为空'] };

  const importedConstCache = new Map();
  const moduleFiles = Object.keys(files).filter((f) => f.endsWith('.module.ts'));

  for (const fileRel of moduleFiles) {
    const text = stripLineComments(files[fileRel]);
    const re = /registerQueue\s*\(/g;
    for (const m of text.matchAll(re)) {
      const openIdx = m.index + m[0].length - 1;
      const call = extractCallArgs(text, openIdx);
      if (!call) { structural.push(`${fileRel}: registerQueue( 括号不配对`); continue; }
      for (const arg of splitTopLevel(call.args)) {
        if (!arg.startsWith('{')) continue;   // 非对象实参（如单个变量）不在本门禁判据面
        const entries = objectEntries(arg);
        if (!entries) { structural.push(`${fileRel}: registerQueue 实参非对象字面量`); continue; }
        const nameEntry = entries.find((e) => e.key === 'name');
        if (!nameEntry) { structural.push(`${fileRel}: registerQueue 实参无 name`); continue; }
        const resolved = resolveQueueName(nameEntry.value, fileRel, text, files, queueNames, importedConstCache);
        if (resolved.error) { structural.push(`${fileRel}: ${resolved.error}`); continue; }
        if (!paid.has(resolved.value)) continue;   // 非付费队列不看 attempts
        const optsEntry = entries.find((e) => e.key === 'defaultJobOptions');
        if (!optsEntry) {
          violations.push(`${fileRel}: 付费队列 '${resolved.value}' 的 registerQueue 缺 defaultJobOptions（实际回落 attempts:3）`);
          continue;
        }
        const evaluated = evaluateAttempts(optsEntry.value, fileRel, text, files, importedConstCache);
        if (evaluated.error) { structural.push(`${fileRel}: ${evaluated.error}`); continue; }
        if (evaluated.attempts !== 1) {
          violations.push(`${fileRel}: 付费队列 '${resolved.value}' 的 attempts 求值为 ${evaluated.attempts}（必须为 1）`);
        }
      }
    }
  }

  if (structural.length > 0) return { exitCode: 2, violations, structural };
  return { exitCode: violations.length > 0 ? 1 : 0, violations, structural };
}

/** CLI：读真实仓库。 */
function readRepoFiles() {
  const files = {};
  const walk = (dirRel) => {
    const abs = path.join(ROOT, dirRel);
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = `${dirRel}/${ent.name}`;
      if (ent.isDirectory()) walk(rel);
      else files[rel] = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    }
  };
  walk('apps/api/src');
  return files;
}

function isMain() { return process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href; }

if (isMain()) {
  const { exitCode, violations, structural } = checkPaidQueueAttempts(readRepoFiles());
  if (structural.length > 0) {
    console.error('check-paid-queue-attempts: 结构无法解析');
    for (const s of structural) console.error(`  - ${s}`);
  }
  if (violations.length > 0) {
    console.error('check-paid-queue-attempts: 违规（付费队列每一处 registerQueue 必须 attempts:1）');
    for (const v of violations) console.error(`  - ${v}`);
  }
  if (exitCode === 0) console.log('check-paid-queue-attempts: OK');
  process.exit(exitCode);
}
