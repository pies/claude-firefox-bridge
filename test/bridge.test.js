'use strict';

// Runs the native host and the MCP server together, with this test playing
// the part of the Firefox extension.

const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BRIDGE = path.join(__dirname, '..', 'host', 'bridge.js');

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

function nativeReader(stream, onMsg) {
  let buf = Buffer.alloc(0);
  stream.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      onMsg(JSON.parse(buf.subarray(4, 4 + len)));
      buf = buf.subarray(4 + len);
    }
  });
}

function mcpClient(env) {
  const proc = spawn(process.execPath, [BRIDGE, 'mcp'], { env });
  const waiting = new Map();
  let buf = '';
  let id = 0;
  proc.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  return {
    proc,
    request(method, params) {
      const myId = ++id;
      return new Promise((resolve) => {
        waiting.set(myId, resolve);
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, params }) + '\n');
      });
    },
  };
}

const once = (fn) => new Promise((resolve) => fn(resolve));

test('MCP tool calls reach the extension and come back', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfb-test-'));
  const env = { ...process.env, CLAUDE_FIREFOX_BRIDGE_DIR: dir };
  const mcp = mcpClient(env);
  t.after(() => mcp.proc.kill());

  const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.ok(init.result.capabilities.tools);

  const list = await mcp.request('tools/list', {});
  assert.ok(list.result.tools.some((x) => x.name === 'read_page'));

  // Firefox is not running yet.
  const before = await mcp.request('tools/call', { name: 'tabs_list', arguments: {} });
  assert.equal(before.result.isError, true);
  assert.match(before.result.content[0].text, /Firefox is not connected/);

  // Start the native host, as Firefox would.
  const host = spawn(process.execPath, [BRIDGE, 'native-host', '/fake/manifest.json', 'ext@id'], { env });
  t.after(() => host.kill());
  const fromHost = [];
  let notify;
  nativeReader(host.stdout, (m) => { fromHost.push(m); notify?.(); });
  const next = async () => {
    while (!fromHost.length) await once((r) => { notify = r; });
    return fromHost.shift();
  };

  assert.equal((await next()).type, 'hello');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dir, 'bridge.sock')).mode & 0o077, 0);
  }

  // A text answer.
  const call = mcp.request('tools/call', { name: 'tabs_list', arguments: {} });
  const req = await next();
  assert.equal(req.type, 'request');
  assert.equal(req.method, 'tabs_list');
  host.stdin.write(frame({ type: 'response', id: req.id, result: { tabs: [{ tabId: 7 }] } }));
  const res = await call;
  assert.deepEqual(JSON.parse(res.result.content[0].text), { tabs: [{ tabId: 7 }] });

  // An image answer.
  const shot = mcp.request('tools/call', { name: 'screenshot', arguments: { tabId: 7 } });
  const req2 = await next();
  assert.deepEqual(req2.params, { tabId: 7 });
  host.stdin.write(frame({ type: 'response', id: req2.id, result: { image: 'AAAA', mimeType: 'image/jpeg', tabId: 7 } }));
  const shotRes = await shot;
  assert.equal(shotRes.result.content[0].type, 'image');
  assert.equal(shotRes.result.content[0].data, 'AAAA');

  // An error from the extension.
  const bad = mcp.request('tools/call', { name: 'click', arguments: { tabId: 1 } });
  const req3 = await next();
  host.stdin.write(frame({ type: 'response', id: req3.id, error: 'Tab 1 is not shared with Claude.' }));
  const badRes = await bad;
  assert.equal(badRes.result.isError, true);
  assert.match(badRes.result.content[0].text, /not shared/);

  // Unknown tools never reach the extension.
  const unknown = await mcp.request('tools/call', { name: 'run_javascript', arguments: {} });
  assert.equal(unknown.error.code, -32602);

  // A second native host (another Firefox profile) must not take over.
  const second = spawn(process.execPath, [BRIDGE, 'native-host'], { env });
  const secondMsgs = [];
  nativeReader(second.stdout, (m) => secondMsgs.push(m));
  const code = await once((r) => second.on('exit', r));
  assert.equal(code, 1);
  assert.match(secondMsgs[0].error, /Another Firefox profile/);

  // When Firefox closes the pipe, the host removes its socket.
  host.stdin.end();
  await once((r) => host.on('exit', r));
  assert.equal(fs.existsSync(path.join(dir, 'bridge.sock')), false);
});

test('set_file only reads files inside the allowed paths', (t) => {
  const { readAllowedFile } = require('../host/bridge.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfb-files-'));
  const old = process.env.CLAUDE_FIREFOX_BRIDGE_DIR;
  process.env.CLAUDE_FIREFOX_BRIDGE_DIR = path.join(dir, 'state');
  t.after(() => {
    if (old === undefined) delete process.env.CLAUDE_FIREFOX_BRIDGE_DIR;
    else process.env.CLAUDE_FIREFOX_BRIDGE_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ok = path.join(dir, 'ok');
  const other = path.join(dir, 'ok-other');
  fs.mkdirSync(ok);
  fs.mkdirSync(other);
  fs.mkdirSync(path.join(dir, 'state'));
  fs.writeFileSync(path.join(ok, 'a.zip'), 'hello');
  fs.writeFileSync(path.join(other, 'b.txt'), 'secret');
  fs.writeFileSync(path.join(ok, 'big.bin'), Buffer.alloc(800 * 1024));

  // Nothing is allowed until the user lists a path.
  assert.throws(() => readAllowedFile(path.join(ok, 'a.zip')), /not in an allowed folder/);

  fs.writeFileSync(path.join(dir, 'state', 'allowed-paths'), `# comment\n${ok}\nrelative/ignored\n`);
  const f = readAllowedFile(path.join(ok, 'a.zip'));
  assert.equal(f.name, 'a.zip');
  assert.equal(f.mimeType, 'application/zip');
  assert.equal(Buffer.from(f.data, 'base64').toString(), 'hello');

  // A folder whose name starts the same, "..", and a symlink out of the folder are refused.
  assert.throws(() => readAllowedFile(path.join(other, 'b.txt')), /not in an allowed folder/);
  assert.throws(() => readAllowedFile(path.join(ok, '..', 'ok-other', 'b.txt')), /not in an allowed folder/);
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(other, 'b.txt'), path.join(ok, 'link.txt'));
    assert.throws(() => readAllowedFile(path.join(ok, 'link.txt')), /not in an allowed folder/);
  }
  assert.throws(() => readAllowedFile('a.zip'), /absolute path/);
  assert.throws(() => readAllowedFile(ok), /not a file/);
  assert.throws(() => readAllowedFile(path.join(ok, 'big.bin')), /limit is 700 KB/);
  assert.throws(() => readAllowedFile(path.join(ok, 'missing.zip')), /not found/);
});
