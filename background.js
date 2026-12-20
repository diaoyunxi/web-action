/**
 * 网页操作执行器 - 后台服务 v2.3.1
 * 支持: 扩展生命周期、消息转发、快捷键命令、截屏、数据存储、自动更新检查
 */
// Debug 日志：开发时设为 true 启用日志输出，生产环境设为 false
const __WA_DEBUG__ = false;
const debugLog = (...args) => { if (__WA_DEBUG__) console.log(...args); };


// 常量定义（移至文件顶部，避免 TDZ 问题）
const GITHUB_REPO = "diaoyunxi/web-action";
const UPDATE_ALARM = "update-check";
// 网络请求超时时间 (10秒)
const NETWORK_TIMEOUT_MS = 10000;

// 安装/更新时初始化
chrome.runtime.onInstalled.addListener((details) => {
  debugLog('网页操作执行器已安装/更新', details.reason);

  if (details.reason === 'install') {
    chrome.storage.local.set({
      operations: [],
      executionLogs: [],
      repeatSettings: {
        enabled: false,
        mode: 'count',
        count: 3,
        interval: 2000,
        stopOnError: true,
        showProgress: true,
        conditionType: 'elementExists',
        conditionSelector: '',
        conditionTimeout: 30000
      }
    });
  }

  // Create periodic update-check alarm (every 24 hours)
  chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 1440 });

  // Check for update on install/update
  if (details.reason === 'install' || details.reason === 'update') {
    checkForUpdate();
  }
});

// 标签页更新监听
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete') {
    debugLog(`页面加载完成: ${tab.url}`);
  }
});

// 消息转发
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'getCurrentTab') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      sendResponse({ tab: tabs[0] });
    });
    return true;
  }

  if (request.action === 'openTab') {
    // URL 协议校验：仅允许 http/https，防止 javascript:/data:/file: 等危险协议
    try {
      const parsed = new URL(request.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        sendResponse({ success: false, error: '仅允许 http/https 协议' });
        return true;
      }
    } catch (e) {
      sendResponse({ success: false, error: '无效的 URL' });
      return true;
    }
    chrome.tabs.create({ url: request.url }, (tab) => {
      sendResponse({ tab });
    });
    return true;
  }

  if (request.action === 'captureScreenshot') {
    chrome.tabs.captureVisibleTab(null, { format: 'png' }, (dataUrl) => {
      if (chrome.runtime.lastError) {
        sendResponse({ success: false, error: chrome.runtime.lastError.message });
      } else {
        sendResponse({ success: true, dataUrl: dataUrl });
      }
    });
    return true;
  }

  if (request.action === 'storeData') {
    // 大小限制：单个值不超过 1MB，防止恶意数据填满 chrome.storage.local 配额 (10MB)
    const MAX_VALUE_SIZE = 1048576;
    try {
      const valueStr = typeof request.value === 'string' ? request.value : JSON.stringify(request.value);
      if (valueStr && valueStr.length > MAX_VALUE_SIZE) {
        sendResponse({ success: false, error: `值大小超过限制 (${MAX_VALUE_SIZE} bytes)` });
        return true;
      }
    } catch (e) {
      sendResponse({ success: false, error: '值序列化失败' });
      return true;
    }
    chrome.storage.local.get(['storedData'], (result) => {
      const storedData = result.storedData || {};
      storedData[request.key] = request.value;
      // 确保 sendResponse 在存储写入完成后调用，避免响应先于写入完成导致数据不一致
      chrome.storage.local.set({ storedData }, () => {
        sendResponse({ success: true });
      });
    });
    return true;
  }

  if (request.action === 'closeCurrentTab') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]) {
        chrome.tabs.remove(tabs[0].id);
      }
    });
    sendResponse({ success: true });
    return true;
  }
});

// 快捷键命令监听
chrome.commands.onCommand.addListener(async (command) => {
  debugLog('收到快捷键命令:', command);

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) {
      console.warn('未找到活动标签页');
      return;
    }

    if (command === 'execute-operations') {
      // MV3 service worker 里既没有 chrome.extension.getViews（MV3 已禁用），
      // 也不存在 chrome.runtime.getViews。原实现调用后者会抛 TypeError，
      // 被外层 catch 吞掉后快捷键执行完全失效。
      // 改用 runtime.getContexts 查询 popup 是否打开（Chrome 116+）；
      // 老版本或无 popup 时由后台直接从 storage 读取并执行。
      if (await hasOpenPopup()) {
        let handled = false;
        try {
          const ack = await chrome.runtime.sendMessage({ action: 'shortcut-execute' });
          handled = !!(ack && ack.handled);
        } catch (e) {
          console.warn('通知 popup 失败，改由后台直接执行:', e);
        }
        // sendMessage 在 popup 还没注册监听器时会"无响应"地 resolve，
        // 必须靠 popup 的显式确认决定是否走后台兜底。
        if (!handled) await executeOperationsFromBackground(tab);
      } else {
        await executeOperationsFromBackground(tab);
      }
    } else if (command === 'stop-execution') {
      backgroundShouldStop = true;
      chrome.tabs.sendMessage(tab.id, { action: 'stopExecution' }).catch(() => {});
      // 也通知 popup 同步状态。sendMessage 返回 Promise，popup 未打开时
      // 会 reject；try/catch 捕获不到异步拒绝，必须显式 .catch 防止
      // unhandled rejection 打断 service worker。
      chrome.runtime.sendMessage({ action: 'shortcut-stop' }).catch(() => {});
    }
  } catch (error) {
    console.error('处理快捷键命令出错:', error);
  }
});

// 查询是否有打开的 popup 视图（仅 Chrome 116+ 支持 getContexts）
async function hasOpenPopup() {
  try {
    if (typeof chrome.runtime.getContexts !== 'function') return false;
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['POPUP'] });
    return Array.isArray(contexts) && contexts.length > 0;
  } catch (e) {
    debugLog('查询 popup 上下文失败:', e);
    return false;
  }
}

// 按 tab 串行化：两次快捷键不能同时注入或同时发起一轮执行。
const _injectionChains = new Map();
const _executionChains = new Map();
let backgroundShouldStop = false;

function serializeByTab(chains, tabId, task) {
  const prev = chains.get(tabId) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  chains.set(tabId, next);
  next.then(
    () => { if (chains.get(tabId) === next) chains.delete(tabId); },
    () => { if (chains.get(tabId) === next) chains.delete(tabId); }
  );
  return next;
}

// 确保 content script 可用：manifest 已声明 content_scripts（<all_urls>），
// 因此先 ping，只有无响应时才注入。注入按 tab 串行，且 content.js 自身幂等，
// 避免两次并发 ping 都失败后重复注入产生第二个消息监听器。
async function ensureContentScript(tabId) {
  return serializeByTab(_injectionChains, tabId, async () => {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, { action: 'ping' });
      if (pong && pong.pong) return;
    } catch (e) {
      debugLog('content script 未响应，准备注入:', e);
    }
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  });
}

// 把保存的 repeatSettings 换算成与 popup 一致的 total 语义：
// 1=单次，-1=无限，-2=条件循环，正数=指定次数。
function resolveRepeatInfo(settings) {
  const interval = Math.max(0, parseInt(settings && settings.interval, 10) || 0);
  if (!settings || !settings.enabled) return { total: 1, interval };
  if (settings.mode === 'infinite') return { total: -1, interval };
  if (settings.mode === 'condition') {
    return {
      total: -2, interval,
      condition: {
        conditionType: settings.conditionType || 'elementExists',
        selector: settings.conditionSelector || ''
      }
    };
  }
  return { total: Math.max(1, parseInt(settings.count, 10) || 3), interval };
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function notifyShortcutFailure(message) {
  try {
    chrome.notifications.create(`shortcut-failed-${Date.now()}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: '快捷键执行失败',
      message: String(message || '未知错误').slice(0, 200),
      priority: 2
    });
  } catch (e) {
    console.error('无法创建失败通知:', e);
  }
}

// popup 未打开（或未确认接收）时，后台直接读取已保存的操作与重复设置执行
async function executeOperationsFromBackground(tab) {
  return serializeByTab(_executionChains, tab.id, async () => {
    backgroundShouldStop = false;
    try {
      const result = await chrome.storage.local.get(['operations', 'repeatSettings']);
      if (!result.operations || result.operations.length === 0) {
        debugLog('快捷键执行：没有已保存的操作');
        return;
      }
      await ensureContentScript(tab.id);
      const repeat = resolveRepeatInfo(result.repeatSettings);
      let current = 0;
      // 无限/条件循环给一个安全上限，避免 shutdown 后仍无限占用 service worker
      const maxIterations = repeat.total > 0 ? repeat.total : 10000;
      while (current < maxIterations && !backgroundShouldStop) {
        current++;
        const response = await chrome.tabs.sendMessage(tab.id, {
          action: 'executeOperations',
          operations: result.operations,
          repeatInfo: {
            current,
            total: repeat.total,
            loopIndex: current
          }
        });
        if (response && !response.success) {
          console.warn('快捷键执行未成功:', response.error);
          if (result.repeatSettings && result.repeatSettings.stopOnError) {
            notifyShortcutFailure(response.error || '操作执行失败');
            return;
          }
        } else if (response && response.skipped) {
          debugLog('快捷键执行：本轮迭代被跳过', response.reason);
        } else {
          debugLog('快捷键执行成功:', response);
        }

        if (repeat.total === -2 && repeat.condition) {
          try {
            const cond = await chrome.tabs.sendMessage(tab.id, {
              action: 'checkCondition',
              conditionType: repeat.condition.conditionType,
              selector: repeat.condition.selector
            });
            if (cond && cond.conditionMet) break;
          } catch (e) {
            debugLog('条件检查失败:', e);
          }
        }
        if (current >= maxIterations || backgroundShouldStop) break;
        if (repeat.interval > 0) await sleepMs(repeat.interval);
      }
    } catch (err) {
      console.error('快捷键执行失败:', err);
      // 没有 popup 时控制台不可见，必须给用户可见提示
      notifyShortcutFailure(err && err.message ? err.message : err);
    }
  });
}

// --- Update Checker ---
// Checks GitHub for the latest release/tag and notifies the user when a newer
// version is available. Runs on install/update and every 24 hours via alarm.

function compareVersions(v1, v2) {
  // 解析版本号，分离主版本号与预发布后缀（如 1.0.0-beta.1 -> 主版本 [1,0,0]，后缀 ['beta',1]）
  // 正式版优先级高于预发布版（1.0.0 > 1.0.0-beta）
  const parseVersion = (v) => {
    const clean = v.replace(/^v/, "");
    const dashIdx = clean.indexOf("-");
    const main = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
    const pre = dashIdx >= 0 ? clean.slice(dashIdx + 1) : null;
    const parts = main.split(".").map(n => parseInt(n, 10) || 0);
    // preParts 为 null 表示正式版（优先级最高），否则为数组
    let preParts = null;
    if (pre !== null && pre !== "") {
      preParts = pre.split(".").map(p => {
        const num = parseInt(p, 10);
        return isNaN(num) ? p : num;
      });
    }
    return { parts, preParts };
  };

  const a = parseVersion(v1);
  const b = parseVersion(v2);

  // 先比较主版本号
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
    const na = a.parts[i] || 0;
    const nb = b.parts[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }

  // 主版本号相同，比较预发布后缀
  // 正式版（preParts 为 null）优先级高于预发布版
  if (a.preParts === null && b.preParts !== null) return 1;
  if (a.preParts !== null && b.preParts === null) return -1;
  if (a.preParts === null && b.preParts === null) return 0;

  // 均为预发布版，逐段比较
  for (let i = 0; i < Math.max(a.preParts.length, b.preParts.length); i++) {
    const pa = a.preParts[i];
    const pb = b.preParts[i];
    // 缺失段视为较低优先级
    if (pa === undefined && pb !== undefined) return -1;
    if (pa !== undefined && pb === undefined) return 1;
    if (pa === undefined && pb === undefined) return 0;
    // 数字优先级高于字符串标识（1.0.0-beta.1 > 1.0.0-beta）
    if (typeof pa === "number" && typeof pb === "number") {
      if (pa > pb) return 1;
      if (pa < pb) return -1;
    } else if (typeof pa === "number" && typeof pb === "string") {
      return 1;
    } else if (typeof pa === "string" && typeof pb === "number") {
      return -1;
    } else {
      // 均为字符串，按字典序比较
      if (pa > pb) return 1;
      if (pa < pb) return -1;
    }
  }
  return 0;
}

async function checkForUpdate() {
  try {
    const manifest = chrome.runtime.getManifest();
    const currentVersion = manifest.version;

    // 并行请求 Releases API 和 Tags API，谁先返回用谁，加快检查速度
    let latestVersion = null;
    let releaseUrl = null;

    const fetchRelease = async () => {
      // 直接使用 AbortSignal.timeout；原先创建的 AbortController 与其
      // setTimeout 从未关联到 signal，既不起超时作用又留下一个悬空定时器。
      const resp = await fetch(
        `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
        { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) }
      );
      if (resp.ok) {
        const data = await resp.json();
        return { version: data.tag_name, url: data.html_url };
      }
      throw new Error('Releases API failed');
    };

    const fetchTags = async () => {
      const resp = await fetch(
        `https://api.github.com/repos/${GITHUB_REPO}/tags`,
        { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) }
      );
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.length > 0) {
          return {
            version: data[0].name,
            url: `https://github.com/${GITHUB_REPO}/releases/tag/${data[0].name}`
          };
        }
      }
      throw new Error('Tags API failed');
    };

    // 优先使用 Releases API，失败则回退到 Tags API
    try {
      const result = await fetchRelease();
      latestVersion = result.version;
      releaseUrl = result.url;
    } catch (e) {
      console.warn("Update check: Releases API failed", e);
      try {
        const result = await fetchTags();
        latestVersion = result.version;
        releaseUrl = result.url;
      } catch (e2) {
        console.warn("Update check: Tags API failed", e2);
      }
    }

    if (!latestVersion) {
      debugLog("Update check: could not determine latest version");
      return;
    }

    if (compareVersions(latestVersion, currentVersion) > 0) {
      const notificationId = `update-available-${Date.now()}`;
      // 必须先落盘再展示：否则点击/关闭处理器可能在写入完成前读到空 URL，
      // 清理逻辑也可能在 pending 写入重建 key 之前就把它删掉。
      await chrome.storage.local.set({
        [updateUrlKey(notificationId)]: releaseUrl,
      });
      chrome.notifications.create(notificationId, {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: "发现新版本",
        message: `当前版本 v${currentVersion}，最新版本 ${latestVersion}\n点击此处前往更新`,
        priority: 2,
      });
    } else {
      debugLog(
        `Update check: current version v${currentVersion} is up to date`
      );
    }
  } catch (e) {
    console.warn("Update check failed", e);
  }
}

// Periodic update-check alarm handler (every 24 hours)
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === UPDATE_ALARM) {
    checkForUpdate();
  }
});

// 更新通知的存储项清理（点击或关闭时都要移除，避免每次检查留下垃圾键）
function updateUrlKey(notificationId) {
  return `updateUrl_${notificationId}`;
}

function isUpdateNotification(notificationId) {
  return typeof notificationId === "string" && notificationId.startsWith("update-available-");
}

// Handle notification click - open release page in a new tab
chrome.notifications.onClicked.addListener(async (notificationId) => {
  if (!isUpdateNotification(notificationId)) return;
  const key = updateUrlKey(notificationId);
  let url;
  try {
    const result = await chrome.storage.local.get([key]);
    url = result && result[key];
  } catch (e) {
    console.warn('读取更新链接失败:', e);
    return; // 保留数据，允许下次点击重试
  }

  let opened = !url; // 无链接时只需清理
  if (url) {
    try {
      // Chrome 同时支持 callback 与 Promise 形式；await 结果并确认建页成功
      const tab = await new Promise((resolve, reject) => {
        let settled = false;
        const done = (t) => { if (!settled) { settled = true; resolve(t); } };
        const ret = chrome.tabs.create({ url }, done);
        if (ret && typeof ret.then === 'function') ret.then(done, reject);
      });
      // chrome.runtime.lastError 只在回调内部有效，await 之后读到的一定是
      // undefined；用它兜底会把「callback 收到空 tab」的失败当成建页成功，
      // 清掉通知与链接后就再也无法重试。只认真实拿到的 Tab 对象。
      opened = !!tab;
    } catch (e) {
      console.warn('打开更新页失败，保留链接以便重试:', e);
    }
  }

  if (opened) {
    chrome.notifications.clear(notificationId);
    await chrome.storage.local.remove([key]);
  }
});

// 用户直接关掉通知时同样清理，防止 updateUrl_* 键无限累积
chrome.notifications.onClosed.addListener((notificationId) => {
  if (isUpdateNotification(notificationId)) {
    chrome.storage.local.remove([updateUrlKey(notificationId)]);
  }
});
