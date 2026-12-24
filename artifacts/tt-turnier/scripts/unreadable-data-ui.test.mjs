import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const appDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function waitFor(check, message, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const result = await check();
      if (result) return result;
    } catch {
      // Wait while the app is loading or rendering.
    }
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

function createCdpClient(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  let nextId = 0;
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  return {
    async send(method, params = {}) {
      await ready;
      const id = ++nextId;
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      socket.send(JSON.stringify({ id, method, params }));
      return result;
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Browser evaluation failed');
      return result.result.value;
    },
    close() {
      socket.close();
    },
  };
}

async function clickElement(cdp, selector) {
  const point = await cdp.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element || element.disabled) return null;
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point, `Expected an enabled, visible element matching ${selector}`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

test('the unreadable-data warning explains conflicts and downloads the untouched saved value', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-unreadable-data-'));
  const downloadDirectory = path.join(tempDirectory, 'downloads');
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config', 'vite.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort',
  ], { cwd: appDirectory, stdio: 'ignore' });
  let browser;
  let cdp;

  t.after(async () => {
    cdp?.close();
    const stop = (child) => new Promise((resolve) => {
      if (!child || child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
    await stop(browser);
    await stop(vite);
    await rm(tempDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  await waitFor(async () => {
    try {
      return (await fetch(appUrl)).ok;
    } catch {
      return false;
    }
  }, 'the app server');

  browser = spawn(chromiumPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-allow-origins=*', '--remote-debugging-port=0', `--user-data-dir=${tempDirectory}`, 'about:blank',
  ], { stdio: 'ignore' });
  const activePortPath = path.join(tempDirectory, 'DevToolsActivePort');
  const debugPort = await waitFor(async () => {
    try {
      const [value] = (await readFile(activePortPath, 'utf8')).split('\n');
      return Number(value) || false;
    } catch {
      return false;
    }
  }, 'Chromium remote debugging');
  const target = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the browser tab');

  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(() => cdp.evaluate(`location.href === ${JSON.stringify(appUrl)}`), 'the app page');

  const tournament = {
    name: 'Testturnier',
    date: '2026-12-22',
    venue: 'Sporthalle',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'm1', name: 'Max Beispiel', category: 'men', groupId: 'g1' },
      { id: 'w1', name: 'Mia Beispiel', category: 'women', groupId: 'g1' },
      { id: 'm2', name: 'Moritz Beispiel', category: 'men', groupId: 'g1' },
      { id: 'w2', name: 'Wanda Beispiel', category: 'women', groupId: 'g1' },
    ],
    pairs: [],
    groups: [{ id: 'g1', name: 'Gruppe 1' }],
    matches: ['match-1', 'match-2'].map((id) => ({
      id,
      stage: 'group',
      round: 1,
      groupId: 'g1',
      side1: ['m1', 'w1'],
      side2: ['m2', 'w2'],
      status: 'pending',
      sets: [],
      winnerSide: null,
      tableNumber: 1,
    })),
    qualifiedIds: [],
  };
  const raw = JSON.stringify(tournament);
  const workspaceIndex = JSON.stringify({
    activeId: 'recovery-test',
    workspaces: [{ id: 'recovery-test', name: 'Testturnier' }],
  });
  const tournamentKey = 'tt-turnier-tournament-v1-recovery-test';
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(workspaceIndex)});
    localStorage.setItem(${JSON.stringify(tournamentKey)}, ${JSON.stringify(raw)});`);
  await cdp.send('Page.reload');

  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="button-download-unreadable-tournament"]') !== null`), 'the unreadable-data warning');
  const warning = await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]')?.textContent || ''`);
  assert.match(warning, /Max Beispiel/);
  assert.match(warning, /Gruppen-Runde 1/);
  assert.match(warning, /match-1.*match-2/);
  assert.equal(await cdp.evaluate(`localStorage.getItem(${JSON.stringify(tournamentKey)})`), raw);

  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDirectory });
  await clickElement(cdp, '[data-testid="button-download-unreadable-tournament"]');
  const downloadedFile = await waitFor(async () => {
    try {
      const names = await readdir(downloadDirectory);
      return names.find((name) => /^turnierdaten-unlesbar-.*\.json$/u.test(name));
    } catch {
      return false;
    }
  }, 'the raw-data download');
  assert.equal(await readFile(path.join(downloadDirectory, downloadedFile), 'utf8'), raw);
  assert.equal(await cdp.evaluate(`localStorage.getItem(${JSON.stringify(tournamentKey)})`), raw, 'downloading must not change rejected data');
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`), 'the warning stays open before recovery is chosen');

  await clickElement(cdp, '[data-testid="button-continue-blank"]');
  await waitFor(() => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(tournamentKey)}) || 'null')?.players?.length === 0`), 'the explicit continue action to save a blank tournament');
});
