/**
 * 审查回归测试：真实 background.js 在模拟 MV3 环境中的快捷键命令、
 * content script 注入、更新通知清理；以及 popup.js 的 sleepWithCancel 定时器。
 *
 * 运行：node --test test/background_regression.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const bgCode = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const popupCode = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
const contentCode = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');

function loadBackground(opts = {}) {
  const env = {
    popupOpen: false,
    contentScriptAlive: true,
    hasGetContexts: true,
    getContextsThrows: false,
    ...opts,
  };
  const log = [];
  const listeners = { onCommand: [], onInstalled: [], onAlarm: [], onClicked: [], onClosed: [] };
  const storageData = {
    operations: [{ type: 'log', logMessage: 'hello' }],
    repeatSettings: opts.repeatSettings || { enabled: false },
  };

  const chrome = {
    runtime: {
      // 真实 Chrome 中 chrome.runtime.lastError 仅在回调内部有效，回调外为 undefined
      lastError: undefined,
      onMessage: { addListener: () => {} },
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      sendMessage: msg => {
        log.push(['runtime.sendMessage', msg]);
        if (env.popupOpen && msg.action === 'shortcut-execute' && !env.popupSilent)
          return Promise.resolve({ handled: true });
        if (env.popupOpen && msg.action === 'shortcut-execute' && env.popupSilent)
          return Promise.resolve(undefined); // popup 还没注册监听器：无确认交付
        return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
      },
      getManifest: () => ({ version: '2.3.1' }),
      getContexts: async () => {
        if (env.getContextsThrows) throw new Error('getContexts blocked');
        return env.popupOpen ? [{ contextType: 'POPUP' }] : [];
      },
      // MV3 service worker 中不存在 getViews
    },
    tabs: {
      query: async () => [{ id: 42, url: 'https://example.com/' }],
      create: (opts, cb) => { log.push(['tabs.create', opts]); if (cb) cb({ id: 99 }); },
      sendMessage: (tabId, msg, cb) => {
        log.push(['tabs.sendMessage', tabId, msg]);
        if (!env.contentScriptAlive) return Promise.reject(new Error('Receiving end does not exist'));
        const resp = msg.action === 'ping' ? { pong: true } : { success: true };
        if (cb) cb(resp);
        return Promise.resolve(resp);
      },
      captureVisibleTab: (_a, _b, cb) => cb('data:image/png;base64,'),
      remove: () => {},
      onUpdated: { addListener: () => {} },
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const out = {};
          for (const k of (Array.isArray(keys) ? keys : [keys])) if (k in storageData) out[k] = storageData[k];
          if (cb) cb(out);
          return Promise.resolve(out);
        },
        set: (obj, cb) => { Object.assign(storageData, obj); if (cb) cb(); return Promise.resolve(); },
        remove: (keys, cb) => {
          for (const k of (Array.isArray(keys) ? keys : [keys])) delete storageData[k];
          log.push(['storage.remove', keys]);
          if (cb) cb();
          return Promise.resolve();
        },
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: fn => listeners.onAlarm.push(fn) } },
    commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
    scripting: { executeScript: async o => { log.push(['executeScript', o.files]); env.contentScriptAlive = true; return []; } },
    notifications: {
      create: (id, o) => log.push(['notifications.create', id, o.title]),
      clear: () => {},
      onClicked: { addListener: fn => listeners.onClicked.push(fn) },
      onClosed: { addListener: fn => listeners.onClosed.push(fn) },
    },
  };
  if (!env.hasGetContexts) delete chrome.runtime.getContexts;

  const ctx = vm.createContext({
    chrome,
    console: { log: () => {}, warn: () => {}, error: (...a) => log.push(['console.error', ...a]), debug: () => {} },
    setTimeout, clearTimeout, AbortController, AbortSignal,
    fetch: async () => ({ ok: false, json: async () => ({}) }),
    URL, Date, Math, JSON, parseInt, isNaN, String, Object, Array, Error, Promise,
  });
  vm.runInContext(bgCode, ctx);

  const fire = async command => {
    log.length = 0;
    await Promise.all(listeners.onCommand.map(fn => fn(command)));
    await new Promise(r => setTimeout(r, 10));
    return [...log];
  };
  return { env, log, fire, listeners, storageData, chrome };
}

const has = (log, type, action) => log.some(x => x[0] === type && (x[1]?.action === action || x[2]?.action === action));

test('快捷键执行：popup 未打开时由后台直接执行，且不重复注入 content script', async () => {
  const h = loadBackground({ popupOpen: false, contentScriptAlive: true });
  const log = await h.fire('execute-operations');
  assert.equal(has(log, 'tabs.sendMessage', 'ping'), true, '应先 ping');
  assert.equal(has(log, 'executeScript'), false, 'manifest 已声明 content_scripts，不应重复注入');
  assert.equal(has(log, 'tabs.sendMessage', 'executeOperations'), true, '应发送执行消息');
  assert.equal(has(log, 'console.error'), false, '不应出现 getViews 抛错');
});

test('快捷键执行：popup 打开时交给 popup，不重复直接执行', async () => {
  const h = loadBackground({ popupOpen: true });
  const log = await h.fire('execute-operations');
  assert.equal(has(log, 'runtime.sendMessage', 'shortcut-execute'), true);
  assert.equal(has(log, 'tabs.sendMessage', 'executeOperations'), false);
});

test('快捷键执行：popup 未确认接收时后台兜底', async () => {
  const h = loadBackground({ popupOpen: true, popupSilent: true });
  const log = await h.fire('execute-operations');
  assert.equal(has(log, 'runtime.sendMessage', 'shortcut-execute'), true);
  assert.equal(has(log, 'tabs.sendMessage', 'executeOperations'), true,
    '无确认时不能让快捷键静默失效');
});

test('快捷键执行：content script 未注入时先 ping 失败再按需注入', async () => {
  const h = loadBackground({ popupOpen: false, contentScriptAlive: false });
  const log = await h.fire('execute-operations');
  assert.equal(log.filter(x => x[0] === 'executeScript').length, 1);
  assert.equal(has(log, 'tabs.sendMessage', 'executeOperations'), true);
});

test('快捷键执行：老版本 Chrome 无 getContexts 时回退到后台执行', async () => {
  const h = loadBackground({ hasGetContexts: false, popupOpen: false });
  const log = await h.fire('execute-operations');
  assert.equal(has(log, 'tabs.sendMessage', 'executeOperations'), true);
  assert.equal(has(log, 'console.error'), false);
});

test('快捷键执行：getContexts 抛错时回退到后台执行', async () => {
  const h = loadBackground({ getContextsThrows: true, popupOpen: false });
  const log = await h.fire('execute-operations');
  assert.equal(has(log, 'tabs.sendMessage', 'executeOperations'), true);
});

test('快捷键停止：同时通知 content script 与 popup，且无未处理的 Promise 拒绝', async () => {
  const h = loadBackground();
  const log = await h.fire('stop-execution');
  assert.equal(has(log, 'tabs.sendMessage', 'stopExecution'), true);
  assert.equal(has(log, 'runtime.sendMessage', 'shortcut-stop'), true);
});

test('源码不再调用不存在的 chrome.runtime.getViews', () => {
  assert.equal(/chrome\.runtime\.getViews\s*\(/.test(bgCode), false);
  assert.equal(/chrome\.extension\.getViews\s*\(/.test(bgCode), false);
  assert.match(bgCode, /chrome\.runtime\.getContexts/);
});

test('fetchRelease 不再创建悬空 AbortController / 定时器', () => {
  assert.equal(/const controller = new AbortController\(\);\s*setTimeout\(\(\) => controller\.abort\(\), 10000\);/.test(bgCode), false);
  assert.match(bgCode, /AbortSignal\.timeout\(NETWORK_TIMEOUT_MS\)/);
});

test('通知点击打开更新页并清理 updateUrl 存储项', async () => {
  const h = loadBackground();
  const key = 'updateUrl_update-available-123';
  h.storageData[key] = 'https://github.com/diaoyunxi/web-action/releases/tag/v9';
  await Promise.all(h.listeners.onClicked.map(fn => fn('update-available-123')));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(key in h.storageData, false);
  assert.equal(h.log.some(x => x[0] === 'tabs.create' && x[1].url.includes('releases/tag')), true);
});

test('打开更新页失败时保留链接以便重试', async () => {
  const h = loadBackground();
  const key = 'updateUrl_update-available-789';
  h.storageData[key] = 'https://github.com/diaoyunxi/web-action/releases/tag/v9';
  const origCreate = h.chrome.tabs.create;
  // 模拟浏览器关闭中：tabs.create 拒绝
  h.chrome.tabs.create = () => Promise.reject(new Error('browser shutting down'));
  await Promise.all(h.listeners.onClicked.map(fn => fn('update-available-789')));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(key in h.storageData, true, '失败时不能删掉唯一的更新链接');
  h.chrome.tabs.create = origCreate;
});

test('建页失败（callback 收到空 tab）时保留链接以便重试', async () => {
  const h = loadBackground();
  const key = 'updateUrl_update-available-790';
  h.storageData[key] = 'https://github.com/diaoyunxi/web-action/releases/tag/v9';
  const origCreate = h.chrome.tabs.create;
  // callback 形式的 tabs.create 失败时仍会调用 callback，但 tab 为 undefined，
  // 且没有 Promise 可以 reject；只能靠 callback 拿到的 tab 判断成败。
  h.chrome.tabs.create = (o, cb) => { h.log.push(['tabs.create', o]); if (cb) cb(undefined); };
  await Promise.all(h.listeners.onClicked.map(fn => fn('update-available-790')));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(key in h.storageData, true, '不能把建页失败误判为成功而删掉链接');
  assert.equal(h.log.some(x => x[0] === 'storage.remove'), false, '不应清理通知对应的存储项');
  h.chrome.tabs.create = origCreate;
});

test('通知被直接关闭时也清理 updateUrl 存储项', () => {
  const h = loadBackground();
  assert.ok(h.listeners.onClosed.length > 0, '应注册 onClosed');
  const key = 'updateUrl_update-available-456';
  h.storageData[key] = 'https://github.com/diaoyunxi/web-action/releases/tag/v9';
  for (const fn of h.listeners.onClosed) fn('update-available-456');
  assert.equal(key in h.storageData, false);
});

test('非更新通知不触发清理', () => {
  const h = loadBackground();
  for (const fn of h.listeners.onClosed) fn('some-other-notification');
  assert.equal(h.log.some(x => x[0] === 'storage.remove'), false);
});

// ---------------- popup.js sleepWithCancel ----------------

function extractMethod(src, name) {
  let start = src.indexOf(`  ${name}(`);
  if (start === -1) start = src.indexOf(`  async ${name}(`);
  assert.notEqual(start, -1, `未找到 ${name}`);
  let depth = 0, i = start;
  while (i < src.length && src[i] !== '{') i++;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1).replace(/\r\n/g, '\n');
    }
  }
  return null;
}

function loadSleepWithCancel() {
  const methodSrc = extractMethod(popupCode, 'sleepWithCancel');
  let intervals = 0, timeouts = 0;
  let intervalFn = null, timeoutFn = null;
  const ctx = vm.createContext({
    setInterval: fn => { ++intervals; intervalFn = fn; return 1; },
    clearInterval: () => { --intervals; intervalFn = null; },
    setTimeout: fn => { ++timeouts; timeoutFn = fn; return 2; },
    clearTimeout: () => { --timeouts; timeoutFn = null; },
    Promise, Error,
  });
  vm.runInContext(`var obj = { ${methodSrc} };`, ctx);
  return {
    obj: ctx.obj,
    count: () => ({ intervals, timeouts }),
    tickInterval: () => intervalFn && intervalFn(),
    fireTimeout: () => { if (timeoutFn) { const fn = timeoutFn; --timeouts; timeoutFn = null; fn(); } },
  };
}

test('sleepWithCancel 正常结束时清除轮询 interval', async () => {
  const h = loadSleepWithCancel();
  const p = h.obj.sleepWithCancel.call({ shouldStop: false }, 1);
  h.fireTimeout();
  await p;
  assert.deepEqual(h.count(), { intervals: 0, timeouts: 0 });
});

test('sleepWithCancel 用户停止时 reject 并清除所有定时器', async () => {
  const h = loadSleepWithCancel();
  const p = h.obj.sleepWithCancel.call({ shouldStop: true }, 1);
  h.tickInterval();
  await assert.rejects(p, /用户停止执行/);
  assert.deepEqual(h.count(), { intervals: 0, timeouts: 0 });
});

// ---------------- content.js 结果透传 ----------------

test('executeOperations 跳过信号透传给 popup', () => {
  assert.match(contentCode, /sendResponse\(\{ success: true, \.\.\.\(result \|\| \{\}\) \}\)/);
});

// ---------------- CI 门禁 ----------------

test('CI 运行新增回归测试', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /node --test test\/background_regression\.test\.mjs/);
  assert.match(ci, /node --check test\/background_regression\.test\.mjs/);
});

// ---------------- 评审意见回归 ----------------

test('后台快捷键遵守保存的重复设置（多次执行）', async () => {
  const h = loadBackground({ repeatSettings: {
    enabled: true, mode: 'count', count: 3, interval: 0, stopOnError: false,
  } });
  const log = await h.fire('execute-operations');
  const execs = log.filter(x => x[0] === 'tabs.sendMessage' && x[2]?.action === 'executeOperations');
  assert.equal(execs.length, 3, '应按配置重复 3 次');
  assert.equal(execs[0][2].repeatInfo.total, 3);
  assert.deepEqual(execs.map(x => x[2].repeatInfo.current), [1, 2, 3]);
});

test('无限重复设置按无限循环语义构造 repeatInfo', async () => {
  const h = loadBackground({ repeatSettings: {
    enabled: true, mode: 'infinite', interval: 0, stopOnError: false,
  } });
  // 无限循环由 stop-execution 快捷键终止
  h.listeners.onCommand.forEach(fn => fn('execute-operations'));
  await new Promise(r => setTimeout(r, 10));
  h.listeners.onCommand.forEach(fn => fn('stop-execution'));
  await new Promise(r => setTimeout(r, 20));
  const execs = h.log.filter(x => x[0] === 'tabs.sendMessage' && x[2]?.action === 'executeOperations');
  assert.ok(execs.length >= 1);
  assert.equal(execs[0][2].repeatInfo.total, -1);
});

test('并发快捷键按 tab 串行，不重复注入', async () => {
  const h = loadBackground({ popupOpen: false, contentScriptAlive: false });
  await Promise.all(h.listeners.onCommand.map(fn => fn('execute-operations')));
  await Promise.all(h.listeners.onCommand.map(fn => fn('execute-operations')));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(h.log.filter(x => x[0] === 'executeScript').length, 1,
    '两次并发 ping 失败也只能注入一次');
});

test('后台执行失败时有用户可见通知', async () => {
  const h = loadBackground({ popupOpen: false });
  h.chrome.storage.local.get = () => Promise.reject(new Error('storage unavailable'));
  const log = await h.fire('execute-operations');
  assert.equal(log.some(x => x[0] === 'notifications.create'
    && String(x[1]).startsWith('shortcut-failed-')), true,
    '无 popup 时不能只把错误写进控制台');
});

test('executeHttpRequest 响应体挂起时仍受超时保护', async () => {
  const src = extractMethod(contentCode, 'executeHttpRequest');
  const timers = new Map();
  let seq = 0;
  let signal = null;
  const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
  const ctx = vm.createContext({
    console: { log: () => {}, warn: () => {}, error: () => {} },
    debugLog: () => {},
    setTimeout: fn => { const id = ++seq; timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id),
    AbortController, URL, Math, JSON, parseInt, String, Object, Array, Error, Promise,
    chrome: { runtime: { sendMessage: () => {} } },
    fetch: (_u, opts) => {
      signal = opts.signal;
      return Promise.resolve({
        status: 200,
        headers: { get: () => null },
        // 真实 fetch 中 body 读取同样受 signal 影响；这里模拟停滞的响应体
        text: () => new Promise((_resolve, reject) => {
          if (signal.aborted) reject(abortError());
          else signal.addEventListener('abort', () => reject(abortError()));
        }),
      });
    },
  });
  vm.runInContext(
    `var obj = { ${src}, substituteVariables: s => s, highlightElement: () => {} };`, ctx);
  const p = ctx.obj.executeHttpRequest({ httpUrl: 'https://example.com/', httpMethod: 'GET' });
  await new Promise(r => setTimeout(r, 0)); // 让 fetch 完成、定时器注册/清理
  for (const fn of [...timers.values()]) fn(); // 推进 30s 超时定时器
  const outcome = await Promise.race([
    p.then(() => 'RESOLVED', e => e.message),
    new Promise(r => setTimeout(() => r('HUNG'), 100)),
  ]);
  assert.match(String(outcome), /HTTP请求超时/,
    `响应体挂起必须被超时中止，实际结果: ${outcome}`);
  assert.equal(timers.size, 0, '超时定时器最终必须被清理');
});

test('content.js 初始化幂等，重复注入不建第二个监听器', () => {
  assert.match(contentCode, /window\.__WA_CONTENT_SCRIPT_LOADED__/);
});

test('popup 处理 skipped 结果并在界面显示', () => {
  assert.match(popupCode, /response\.skipped/);
  assert.match(popupCode, /iterations|迭代已跳过/);
});

test('executeOperations 监听器实际把 skipped 状态透传给 sendResponse', async () => {
  const src = extractMethod(contentCode, 'initMessageListener');
  let listener;
  const ctx = vm.createContext({
    chrome: { runtime: { onMessage: { addListener: fn => { listener = fn; } } } },
    console: { log: () => {}, error: () => {}, warn: () => {} },
    Promise,
  });
  vm.runInContext(`var obj = { ${src} }; obj.initMessageListener();`, ctx);
  assert.ok(listener, '应注册消息监听器');
  // 监听器是箭头函数，词法 this 指向 vm 里的 obj，不是 listener.call 的参数
  ctx.obj.shouldStop = false;
  ctx.obj.loopIndex = 0;
  ctx.obj.executeOperations = async () => ({ skipped: true, reason: '条件不满足，跳过当前迭代' });
  const payload = await new Promise(resolve => {
    const keep = listener({
      action: 'executeOperations', operations: [{ type: 'log' }],
      repeatInfo: { current: 1, total: 1, loopIndex: 1 },
    }, {}, resolve);
    assert.equal(keep, true, '异步响应必须返回 true 保持通道');
  });
  assert.equal(payload.success, true);
  assert.equal(payload.skipped, true, '跳过信号必须真正出现在响应里');
  assert.match(payload.reason, /跳过/);
});
