/**
 * 审查回归测试：content.js 的占位符替换语义。
 *
 * 用 vm 加载真实的 content.js，取 OperationExecutor.prototype.substituteVariables
 * 做纯文本测试，不依赖真实 DOM / 浏览器 API。
 *
 * 运行：node --test test/substitute_variables.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const contentCode = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');

function makeExecutor() {
  const noop = () => {};
  const ctx = vm.createContext({
    console: { log: noop, warn: noop, info: noop, debug: noop, error: noop },
    chrome: {
      runtime: { onMessage: { addListener: noop }, sendMessage: noop },
      storage: { local: { get: async () => ({}) } },
    },
    document: { readyState: 'complete', addEventListener: noop },
    window: { addEventListener: noop, __WA_CONTENT_SCRIPT_LOADED__: false },
    setTimeout, clearTimeout, Date, Math, JSON, String, Object, Array, Error,
    Promise, Number, parseInt, parseFloat, isNaN, RegExp, Function, Symbol,
    Boolean, Set, Map, URL, fetch: async () => ({ ok: true, json: async () => ({}) }),
  });
  vm.runInContext(contentCode + ';globalThis.__Executor = OperationExecutor;', ctx);
  const inst = Object.create(ctx.__Executor.prototype);
  inst.variables = {};
  inst.loopIndex = 1;
  return inst;
}

test('同一文本里的多个 {{uuid}} 必须各自独立生成', () => {
  const ex = makeExecutor();
  const out = ex.substituteVariables('{{uuid}}|{{uuid}}|{{uuid}}');
  const ids = out.split('|');
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3, `占位符被同一个 UUID 填充：${out}`);
  for (const id of ids) {
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
});

test('同一文本里的多个 {{random}} 不应全部相同', () => {
  const ex = makeExecutor();
  const out = ex.substituteVariables('{{random}}|{{random}}|{{random}}');
  const nums = out.split('|').map(Number);
  assert.ok(nums.every(n => n >= 0 && n < 1), `随机数越界：${out}`);
  assert.ok(new Set(nums).size > 1, `所有 {{random}} 拿到同一个值：${out}`);
});

test('{{randomInt:min:max}} 与 {{var:name}} 行为不受影响', () => {
  const ex = makeExecutor();
  ex.variables = { city: '成都' };
  const out = ex.substituteVariables('{{randomInt:1:3}}/{{randomInt:1:3}}/{{var:city}}/{{var:missing}}');
  const [a, b, city, missing] = out.split('/');
  assert.ok([1, 2, 3].includes(Number(a)) && [1, 2, 3].includes(Number(b)));
  assert.equal(city, '成都');
  assert.equal(missing, '{{var:missing}}');
});

test('{{timestamp}} 在同一次替换内保持一致', () => {
  const ex = makeExecutor();
  const out = ex.substituteVariables('{{timestamp}}|{{timestamp}}');
  const [a, b] = out.split('|');
  assert.equal(a, b);
  assert.match(a, /^\d+$/);
});
