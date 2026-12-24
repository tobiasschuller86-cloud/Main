import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
      // Wait while the app loads and renders.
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

function completedKnockoutTournament() {
  const players = [
    { id: 'm1', name: 'Max Beispiel', category: 'men', groupId: 'g1' },
    { id: 'w1', name: 'Mia Beispiel', category: 'women', groupId: 'g1' },
    { id: 'm2', name: 'Moritz Beispiel', category: 'men', groupId: 'g1' },
    { id: 'w2', name: 'Wanda Beispiel', category: 'women', groupId: 'g1' },
    { id: 'm3', name: 'Martin Beispiel', category: 'men', groupId: 'g2' },
    { id: 'w3', name: 'Mara Beispiel', category: 'women', groupId: 'g2' },
    { id: 'm4', name: 'Michael Beispiel', category: 'men', groupId: 'g2' },
    { id: 'w4', name: 'Mila Beispiel', category: 'women', groupId: 'g2' },
  ];
  const completedMatch = (match) => ({
    ...match,
    status: 'completed',
    sets: [{ p1: 11, p2: 7 }, { p1: 9, p2: 11 }, { p1: 11, p2: 8 }],
    winnerSide: 1,
    isBye: false,
  });
  return {
    name: 'Wiederhergestellte KO-Runde',
    date: '2026-12-22',
    venue: 'Turnhalle',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'finished',
    players,
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'g1' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
      { id: 'pair-3', menPlayerId: 'm3', womenPlayerId: 'w3', groupId: 'g2' },
      { id: 'pair-4', menPlayerId: 'm4', womenPlayerId: 'w4', groupId: 'g2' },
    ],
    groups: [{ id: 'g1', name: 'Gruppe 1' }, { id: 'g2', name: 'Gruppe 2' }],
    qualifiedIds: players.map(({ id }) => id),
    matches: [
      {
        id: 'semi-1', stage: 'knockout', round: 1, groupId: null,
        side1: ['m1', 'w1'], side2: ['m2', 'w2'], tableNumber: 1,
        ...completedMatch({}),
      },
      {
        id: 'semi-2', stage: 'knockout', round: 1, groupId: null,
        side1: ['m3', 'w3'], side2: ['m4', 'w4'], tableNumber: 2,
        ...completedMatch({ winnerSide: 2, sets: [{ p1: 7, p2: 11 }, { p1: 8, p2: 11 }] }),
        winnerSide: 2,
        sets: [{ p1: 7, p2: 11 }, { p1: 8, p2: 11 }],
      },
      {
        id: 'final', stage: 'knockout', round: 2, groupId: null,
        side1: ['m1', 'w1'], side2: ['m4', 'w4'], tableNumber: 1,
        ...completedMatch({}),
      },
      {
        id: 'third-place', stage: 'knockout', round: 2, groupId: null,
        side1: ['m2', 'w2'], side2: ['m3', 'w3'], tableNumber: 2,
        ...completedMatch({}),
        isThirdPlace: true,
      },
    ],
  };
}

test('imported completed knockout results render and survive a desktop-style reload', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/settings`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-knockout-backup-'));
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
  }, 'the tournament app server');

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
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const key = 'test-desktop-tournament-snapshot';
      window.ttTurnierDesktop = {
        isWindows: false,
        loadTournamentStorage: () => ({ ok: true, raw: localStorage.getItem(key) }),
        saveTournamentStorage: (raw) => { localStorage.setItem(key, raw); return { ok: true }; },
        onPortableUpdateProgress: () => () => {},
      };
    })();`,
  });
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(() => cdp.evaluate(`location.href === ${JSON.stringify(appUrl)}`), 'the app URL');
  await waitFor(() => cdp.evaluate(`document.body.innerText.length > 0`), 'the app body');
  const startupState = await cdp.evaluate(`({
    url: location.href,
    readyState: document.readyState,
    body: document.body.innerText,
    desktopBridge: Boolean(window.ttTurnierDesktop),
  })`);
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="input-import-backup-file"]') !== null`),
    `Expected the backup screen to load; startup state: ${JSON.stringify(startupState)}`,
  );

  const tournament = completedKnockoutTournament();
  const backup = JSON.stringify({
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-12-22T12:00:00.000Z',
    tournament,
  });
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(backup)}], 'ko-ergebnis.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`), 'the backup preview');
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');

  const workspaceKey = 'tt-turnier-tournament-v1-tournament-1';
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(workspaceKey)}) || 'null')?.matches?.some((match) => match.id === 'third-place')`),
    'the imported tournament to be saved',
  );
  const storedBeforeReload = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(workspaceKey)}))`);
  const snapshotBeforeReload = await cdp.evaluate(`JSON.parse(localStorage.getItem('test-desktop-tournament-snapshot'))`);
  assert.deepEqual(storedBeforeReload.matches, tournament.matches);
  assert.deepEqual(JSON.parse(snapshotBeforeReload.entries[workspaceKey]).matches, tournament.matches);

  await clickElement(cdp, '[data-testid="link-knockout"]');
  const assertBracket = async () => {
    const visible = await cdp.evaluate(`(() => {
      const final = document.querySelector('[data-testid="bracket-match-final"]');
      const third = document.querySelector('[data-testid="third-place-match"]');
      const finalWinner = final?.querySelector('.bracket-player.winner')?.textContent ?? '';
      const thirdWinner = third?.querySelector('.bracket-player.winner')?.textContent ?? '';
      return {
        finalText: final?.textContent ?? '',
        finalWinner,
        thirdText: third?.textContent ?? '',
        thirdWinner,
      };
    })()`);
    assert.match(visible.finalText, /11:7 9:11 11:8/);
    assert.match(visible.finalWinner, /Max Beispiel/);
    assert.match(visible.thirdText, /Spiel um Platz 3/);
    assert.match(visible.thirdText, /11:7 9:11 11:8/);
    assert.match(visible.thirdWinner, /Moritz Beispiel/);
  };
  await waitFor(async () => {
    try { await assertBracket(); return true; } catch { return false; }
  }, 'the restored bracket score, winners, and third-place label');

  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="bracket-match-final"]') !== null`),
    'the bracket after app reload',
  );
  await assertBracket();
  const storedAfterReload = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(workspaceKey)}))`);
  assert.deepEqual(storedAfterReload.matches, tournament.matches);
  const snapshotAfterReload = await cdp.evaluate(`JSON.parse(localStorage.getItem('test-desktop-tournament-snapshot'))`);
  assert.deepEqual(JSON.parse(snapshotAfterReload.entries[workspaceKey]).matches, tournament.matches);
});

test('backup validation errors copy in full and explain manual copying when clipboard access fails', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/settings`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-backup-validation-copy-'));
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
  }, 'the tournament app server');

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
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__copiedText = null;
      window.__clipboardFails = false;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => {
          if (window.__clipboardFails) throw new Error('clipboard unavailable');
          window.__copiedText = text;
        } },
      });
      document.execCommand = (command) => command === 'copy' && !window.__clipboardFails;
    })();`,
  });
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-import-backup-file"]') !== null`), 'the settings backup controls');

  const backup = {
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-12-22T12:00:00.000Z',
    tournament: {
      name: 'Herbstturnier mit detaillierter Fehlermeldung',
      date: '2026-12-22',
      venue: 'Sporthalle am Beispielweg',
      tableCount: 4,
      groupRounds: 3,
      qualifiersPerGroup: 2,
      phase: 'groups',
      players: [
        { id: 'm1', name: 'Maximilian Beispiel', category: 'men', groupId: 'g1' },
        { id: 'w1', name: 'Mia Beispiel', category: 'women', groupId: 'g1' },
        { id: 'm2', name: 'Moritz Muster', category: 'men', groupId: 'g1' },
        { id: 'w2', name: 'Wanda Muster', category: 'women', groupId: 'g1' },
      ],
      pairs: [
        { id: 'pair-max-mia', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'g1' },
        { id: 'pair-moritz-wanda', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
      ],
      groups: [{ id: 'g1', name: 'Gesamtgruppe' }],
      matches: [
        {
          id: 'match-gruppenrunde-1-tisch-1',
          stage: 'group',
          round: 1,
          groupId: 'g1',
          side1: ['m1', 'w1'],
          side2: ['m2', 'w2'],
          status: 'pending',
          sets: [],
          winnerSide: null,
          tableNumber: 1,
        },
        {
          id: 'match-gruppenrunde-1-tisch-1',
          stage: 'group',
          round: 2,
          groupId: 'g1',
          side1: ['m2', 'w2'],
          side2: ['m1', 'w1'],
          status: 'pending',
          sets: [],
          winnerSide: null,
          tableNumber: 3,
        },
      ],
      qualifiedIds: [],
    },
  };
  const rawBackup = JSON.stringify(backup);
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(rawBackup)}], 'doppelte-spiel-id.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="backup-import-error"]') !== null`), 'the detailed backup validation error');

  const displayedMessage = await cdp.evaluate(`document.querySelector('[data-testid="backup-import-error"] pre')?.textContent ?? ''`);
  assert.ok(displayedMessage.length > 300, 'the validation message should retain substantial detail');
  assert.match(displayedMessage, /\n• Spiel-ID „match-gruppenrunde-1-tisch-1“/);
  assert.match(displayedMessage, /Mia Beispiel \+ Maximilian Beispiel/);
  assert.match(displayedMessage, /Wanda Muster \+ Moritz Muster/);
  assert.match(displayedMessage, /Runde 1.*Runde 2/);

  await clickElement(cdp, '[data-testid="button-copy-backup-error"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-import-copy-feedback"]')?.textContent === 'Die Fehlermeldung wurde kopiert.'`),
    'the full-message copy confirmation',
  );
  assert.equal(
    await cdp.evaluate(`window.__copiedText`),
    displayedMessage,
    'copying must preserve the complete visible validation text, including its line break and detailed identifiers',
  );

  await cdp.evaluate(`window.__clipboardFails = true;
    window.__copiedText = null`);
  await clickElement(cdp, '[data-testid="button-copy-backup-error"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-import-copy-feedback"]')?.textContent
      === 'Die Fehlermeldung konnte nicht kopiert werden. Bitte markiere den vollständigen Text und kopiere ihn manuell.'`),
    'manual-copy guidance after both clipboard methods fail',
  );
  assert.equal(await cdp.evaluate(`window.__copiedText`), null, 'the failed-copy path must not claim to have copied the message');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-import-error"] pre')?.textContent`),
    displayedMessage,
    'the full error must remain visible for manual selection and copying',
  );
});
