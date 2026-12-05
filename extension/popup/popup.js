'use strict';

const $ = (id) => document.getElementById(id);

const STATUS_TEXT = {
  connected: 'Connected to Claude Code',
  connecting: 'Connecting…',
  'not-installed': 'Bridge helper is not installed',
  error: 'Not connected',
  off: 'Switched off',
};

async function render() {
  const s = await browser.runtime.sendMessage({ cmd: 'getState' });
  $('dot').className = `dot ${s.status}`;
  $('status').textContent = STATUS_TEXT[s.status] || s.status;

  let detail = '';
  if (s.status === 'not-installed') {
    detail = 'Install the helper on this computer: see Help and setup below.';
  } else if (s.status === 'connected') {
    detail = s.tabCount === 1 ? 'Claude can use 1 tab.' : `Claude can use ${s.tabCount} tabs.`;
  } else if (s.error) {
    detail = s.error;
  }
  $('detail').textContent = detail;
  $('detail').hidden = !detail;
  $('reconnect').hidden = !(s.settings.enabled && (s.status === 'error' || s.status === 'not-installed'));

  $('enabled').checked = s.settings.enabled;
  $('allTabs').checked = s.settings.allTabs;

  const tab = s.currentTab;
  const share = $('share');
  const usable = tab && /^(https?|file):/.test(tab.url || '');
  if (!usable) {
    $('tabInfo').textContent = 'Claude cannot use this tab (Firefox protects this page).';
    share.hidden = true;
  } else {
    share.hidden = false;
    $('tabInfo').textContent = tab.shared ? 'Claude can use this tab.' : 'Claude cannot use this tab.';
    share.textContent = tab.shared ? 'Stop sharing this tab' : 'Share this tab with Claude';
    share.className = tab.shared ? '' : 'primary';
    share.onclick = async () => {
      await browser.runtime.sendMessage({ cmd: 'shareTab', tabId: tab.id, value: !tab.shared });
      render();
    };
  }
}

$('enabled').addEventListener('change', async (e) => {
  await browser.runtime.sendMessage({ cmd: 'setEnabled', value: e.target.checked });
  render();
});
$('allTabs').addEventListener('change', async (e) => {
  await browser.runtime.sendMessage({ cmd: 'setAllTabs', value: e.target.checked });
  render();
});
$('reconnect').addEventListener('click', () => browser.runtime.sendMessage({ cmd: 'reconnect' }));
browser.runtime.onMessage.addListener((msg) => { if (msg && msg.cmd === 'stateChanged') render(); });

render();
