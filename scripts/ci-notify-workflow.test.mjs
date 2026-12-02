// scripts/ci-notify-workflow.test.mjs —— ci-notify 失败通知脚本静态断言（node --test scripts/ 消费）
// 只扫 `script: |` 块体：`if:` 里的 github.event.workflow_run 是 Actions 表达式（runner 求值），正确用法。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = path.join(ROOT, '.github/workflows/ci-notify.yml');

/** 截取 `script: |` 之后的块体（缩进更深的连续行），到块结束。找不到返回 ''。 */
function extractScriptBody(src) {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => /^\s*script:\s*\|/.test(l));
  if (start < 0) return '';
  const baseIndent = lines[start].match(/^\s*/)[0].length;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') { body.push(line); continue; }
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= baseIndent) break;
    body.push(line);
  }
  return body.join('\n');
}

test('script 块体提取非空（正则失配会让下方断言恒真——自证）', () => {
  const src = fs.readFileSync(WORKFLOW, 'utf8');
  const body = extractScriptBody(src);
  assert.ok(body.length > 0, 'script: | 块体提取为空——提取器或文件形态漂移');
  assert.ok(body.includes('const run ='), `块体应含 run 赋值，实得:\n${body}`);
});

test('① 脚本正文不得出现 github.event.（github 是 Octokit 客户端，无 event）', () => {
  const body = extractScriptBody(fs.readFileSync(WORKFLOW, 'utf8'));
  assert.doesNotMatch(body, /github\.event\./, 'script 正文不得读 github.event.*（载荷在 context.payload）');
});

test('② run 必须取自 context.payload.workflow_run', () => {
  const body = extractScriptBody(fs.readFileSync(WORKFLOW, 'utf8'));
  assert.match(body, /const run = context\.payload\.workflow_run;/);
});

test('③ 正文的 context. 只允许 payload 与 repo 两字段', () => {
  const body = extractScriptBody(fs.readFileSync(WORKFLOW, 'utf8'));
  const fields = [...body.matchAll(/context\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  assert.ok(fields.length > 0, '正文应至少使用一次 context.*（自证提取有效）');
  const bad = [...new Set(fields)].filter((f) => f !== 'payload' && f !== 'repo');
  assert.deepEqual(bad, [], `正文出现 context 上未允许的字段: ${bad.join(', ')}`);
});
