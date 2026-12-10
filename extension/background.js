'use strict';

const HOST_NAME = 'claude_firefox_bridge';
const LOAD_TIMEOUT_MS = 30000;

let port = null;
let reconnectTimer = null;
let reconnectDelay = 2000;
const state = { status: 'off', error: null, hostVersion: null };
const settings = { enabled: true, allTabs: false };

// Tabs Claude may use: the ones it opened, and the ones the user shared.
const claudeTabs = new Set();
const groupByWindow = new Map();

// ---------------------------------------------------------------------------
// Connection to the native host
// ---------------------------------------------------------------------------

function setState(status, error = null) {
  state.status = status;
  state.error = error;
  browser.runtime.sendMessage({ cmd: 'stateChanged' }).catch(() => {});
}

function connect() {
  clearTimeout(reconnectTimer);
  if (port || !settings.enabled) return;
  setState('connecting');
  let p;
  try {
    p = browser.runtime.connectNative(HOST_NAME);
  } catch (e) {
    setState('error', e.message);
    scheduleReconnect();
    return;
  }
  port = p;
  p.onMessage.addListener((msg) => onHostMessage(p, msg));
  p.onDisconnect.addListener(() => {
    const err = p.error && p.error.message;
    if (port === p) port = null;
    if (!settings.enabled) {
      setState('off');
      return;
    }
    if (state.status !== 'error' || err) {
      setState(err && /No such native application/i.test(err) ? 'not-installed' : 'error', err || state.error);
    }
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  if (!settings.enabled) return;
  reconnectTimer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 60000);
}

function disconnect() {
  clearTimeout(reconnectTimer);
  if (port) {
    const p = port;
    port = null;
    p.disconnect();
  }
  setState('off');
}

function onHostMessage(p, msg) {
  if (msg.type === 'hello') {
    reconnectDelay = 2000;
    state.hostVersion = msg.version;
    setState('connected');
  } else if (msg.type === 'status' && msg.error) {
    setState('error', msg.error);
  } else if (msg.type === 'request') {
    handleRequest(msg.method, msg.params || {}).then(
      (result) => p.postMessage({ type: 'response', id: msg.id, result }),
      (e) => p.postMessage({ type: 'response', id: msg.id, error: e.message || String(e) })
    );
  }
}

// ---------------------------------------------------------------------------
// Tabs Claude may use
// ---------------------------------------------------------------------------

async function addClaudeTab(tab) {
  claudeTabs.add(tab.id);
  await markTab(tab.id);
}

async function removeClaudeTab(id) {
  claudeTabs.delete(id);
  await browser.browserAction.setBadgeText({ tabId: id, text: null }).catch(() => {});
}

async function markTab(id) {
  await browser.browserAction.setBadgeText({ tabId: id, text: 'on' }).catch(() => {});
  await browser.browserAction.setBadgeBackgroundColor({ tabId: id, color: '#c96442' }).catch(() => {});
}

const GROUP_TITLE = 'Claude';

// A "Claude" group that is already open in the window, for example from before the extension restarted.
async function findClaudeGroup(windowId) {
  if (!browser.tabGroups || !browser.tabGroups.query) return undefined;
  try {
    const [group] = await browser.tabGroups.query({ windowId, title: GROUP_TITLE });
    return group ? group.id : undefined;
  } catch {
    return undefined;
  }
}

async function addToGroup(tab) {
  if (!browser.tabs.group) return;
  try {
    let existing = groupByWindow.get(tab.windowId);
    if (existing === undefined) existing = await findClaudeGroup(tab.windowId);
    if (existing !== undefined) {
      try {
        await browser.tabs.group({ tabIds: [tab.id], groupId: existing });
        groupByWindow.set(tab.windowId, existing);
        return;
      } catch {
        groupByWindow.delete(tab.windowId);
      }
    }
    const groupId = await browser.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    groupByWindow.set(tab.windowId, groupId);
    if (browser.tabGroups && browser.tabGroups.update) {
      await browser.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'orange' });
    }
  } catch (e) {
    console.warn('Could not group tab', e);
  }
}

browser.tabs.onRemoved.addListener((id) => claudeTabs.delete(id));
browser.tabs.onUpdated.addListener((id, change) => {
  // Firefox clears per-tab badges on navigation.
  if (change.status && claudeTabs.has(id)) markTab(id);
});
if (browser.tabGroups && browser.tabGroups.onRemoved) {
  browser.tabGroups.onRemoved.addListener((group) => {
    for (const [w, g] of groupByWindow) if (g === group.id) groupByWindow.delete(w);
  });
}

async function getTab(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('tabId is required. Get one from tabs_list or tab_open.');
  if (!settings.allTabs && !claudeTabs.has(tabId)) {
    throw new Error(
      `Tab ${tabId} is not shared with Claude. Open a new tab with tab_open, ` +
      'or ask the user to share the tab from the Browser Bridge toolbar button.'
    );
  }
  try {
    return await browser.tabs.get(tabId);
  } catch {
    claudeTabs.delete(tabId);
    throw new Error(`Tab ${tabId} does not exist any more.`);
  }
}

function describeTab(t) {
  return { tabId: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId, loading: t.status === 'loading' };
}

function normalizeUrl(url) {
  if (!url || url === 'about:blank') return 'about:blank';
  let u = String(url).trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) u = 'https://' + u;
  const parsed = new URL(u);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are allowed.');
  }
  return parsed.href;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForLoad(tabId, timeout = LOAD_TIMEOUT_MS) {
  const start = Date.now();
  await sleep(150);
  while (Date.now() - start < timeout) {
    const t = await browser.tabs.get(tabId);
    if (t.status === 'complete') return { ...describeTab(t), timedOut: false };
    await sleep(200);
  }
  const t = await browser.tabs.get(tabId);
  return { ...describeTab(t), timedOut: true };
}

// ---------------------------------------------------------------------------
// Page actions (run by content.js inside the page)
// ---------------------------------------------------------------------------

async function inPage(tab, cmd, args) {
  try {
    await browser.tabs.executeScript(tab.id, { file: '/content.js' });
  } catch (e) {
    throw new Error(
      `Cannot access this page (${tab.url}). Firefox does not let extensions use about: pages, ` +
      `addons.mozilla.org and some other protected pages. Details: ${e.message}`
    );
  }
  let res;
  try {
    res = await browser.tabs.sendMessage(tab.id, { claudeBridge: true, cmd, args }, { frameId: 0 });
  } catch (e) {
    throw new Error(`The page did not answer, possibly because it navigated away. Details: ${e.message}`);
  }
  if (!res) throw new Error('The page did not answer.');
  if (!res.ok) throw new Error(res.error);
  return res.result;
}

// After a click or Enter, the page may start loading a new URL.
async function settle(tabId) {
  await sleep(400);
  const t = await browser.tabs.get(tabId);
  if (t.status === 'loading') return waitForLoad(tabId, 15000);
  return describeTab(t);
}

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

const handlers = {
  async tabs_list() {
    const tabs = settings.allTabs
      ? await browser.tabs.query({})
      : (await Promise.all([...claudeTabs].map((id) => browser.tabs.get(id).catch(() => null)))).filter(Boolean);
    const list = tabs.map(describeTab);
    if (!list.length) {
      return 'No tabs are shared with you. Use tab_open to open one, or ask the user to share a tab ' +
        'from the Browser Bridge toolbar button.';
    }
    return { tabs: list, allTabsAllowed: settings.allTabs };
  },

  async tab_open({ url, active = true }) {
    const href = normalizeUrl(url);
    const tab = await browser.tabs.create({ url: href === 'about:blank' ? undefined : href, active });
    await addClaudeTab(tab);
    await addToGroup(tab);
    return href === 'about:blank' ? describeTab(await browser.tabs.get(tab.id)) : waitForLoad(tab.id);
  },

  async tab_close({ tabId }) {
    await getTab(tabId);
    await browser.tabs.remove(tabId);
    claudeTabs.delete(tabId);
    return `Closed tab ${tabId}.`;
  },

  async navigate({ tabId, url }) {
    await getTab(tabId);
    if (url === 'back') await browser.tabs.goBack(tabId);
    else if (url === 'forward') await browser.tabs.goForward(tabId);
    else if (url === 'reload') await browser.tabs.reload(tabId);
    else await browser.tabs.update(tabId, { url: normalizeUrl(url) });
    return waitForLoad(tabId);
  },

  async read_page(args) {
    return inPage(await getTab(args.tabId), 'read', args);
  },

  async click(args) {
    const tab = await getTab(args.tabId);
    const result = await inPage(tab, 'click', args);
    return { ...result, tab: await settle(tab.id) };
  },

  async type(args) {
    const tab = await getTab(args.tabId);
    const result = await inPage(tab, 'type', args);
    return args.submit ? { ...result, tab: await settle(tab.id) } : result;
  },

  async press_key(args) {
    const tab = await getTab(args.tabId);
    const result = await inPage(tab, 'key', args);
    return { ...result, tab: await settle(tab.id) };
  },

  async select_option(args) {
    return inPage(await getTab(args.tabId), 'select', args);
  },

  async scroll(args) {
    return inPage(await getTab(args.tabId), 'scroll', args);
  },

  async wait_for(args) {
    const tab = await getTab(args.tabId);
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 10000, 0), 60000);
    return inPage(tab, 'waitFor', { ...args, timeoutMs });
  },

  async set_file(args) {
    const f = args.file;
    if (!f || typeof f.data !== 'string' || typeof f.name !== 'string') throw new Error('No file was sent.');
    return inPage(await getTab(args.tabId), 'setFile', args);
  },

  async screenshot({ tabId }) {
    const tab = await getTab(tabId);
    // Remove our own highlight boxes so they do not cover the page.
    await inPage(tab, 'clearFlashes', {}).catch(() => {});
    let dataUrl;
    try {
      dataUrl = await browser.tabs.captureTab(tab.id, { format: 'jpeg', quality: 80, scale: 1 });
    } catch (e) {
      throw new Error(`Could not take a screenshot: ${e.message}. Make the tab visible and try again.`);
    }
    return { image: dataUrl.slice(dataUrl.indexOf(',') + 1), mimeType: 'image/jpeg', tabId: tab.id, url: tab.url };
  },
};

async function handleRequest(method, params) {
  const handler = Object.prototype.hasOwnProperty.call(handlers, method) && handlers[method];
  if (!handler) throw new Error(`Unknown command: ${method}`);
  return handler(params);
}

// ---------------------------------------------------------------------------
// Popup
// ---------------------------------------------------------------------------

browser.runtime.onMessage.addListener(async (msg, sender) => {
  // Only our own popup may talk to the background page. Content scripts
  // answer requests but never send commands.
  if (sender.id !== browser.runtime.id || sender.tab) return undefined;
  switch (msg.cmd) {
    case 'getState': {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      return {
        ...state,
        settings,
        tabCount: claudeTabs.size,
        currentTab: tab ? { id: tab.id, url: tab.url, shared: claudeTabs.has(tab.id) } : null,
      };
    }
    case 'setEnabled':
      settings.enabled = !!msg.value;
      await browser.storage.local.set({ enabled: settings.enabled });
      if (settings.enabled) { reconnectDelay = 2000; connect(); } else disconnect();
      return true;
    case 'setAllTabs':
      settings.allTabs = !!msg.value;
      await browser.storage.local.set({ allTabs: settings.allTabs });
      return true;
    case 'shareTab': {
      const tab = await browser.tabs.get(msg.tabId);
      if (msg.value) await addClaudeTab(tab);
      else await removeClaudeTab(tab.id);
      return true;
    }
    case 'reconnect':
      reconnectDelay = 2000;
      if (port) { port.disconnect(); port = null; }
      connect();
      return true;
  }
  return undefined;
});

// Content scripts must never be able to reach the bridge, and neither can
// other extensions: there is no runtime.onMessageExternal listener.

(async () => {
  const stored = await browser.storage.local.get(['enabled', 'allTabs']);
  if (typeof stored.enabled === 'boolean') settings.enabled = stored.enabled;
  if (typeof stored.allTabs === 'boolean') settings.allTabs = stored.allTabs;
  if (settings.enabled) connect();
})();
