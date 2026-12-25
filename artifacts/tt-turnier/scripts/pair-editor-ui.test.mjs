import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const appDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tournamentWithDuplicatePlayer() {
  return {
    name: 'Testturnier',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [
      { id: 'm1', name: 'Max Original', club: 'DJK Beispiel', category: 'men', groupId: '' },
      { id: 'w1', name: 'Mia Original', club: 'TTC Nord', category: 'women', groupId: '' },
      { id: 'm2', name: 'Moritz Alt', category: 'men', groupId: '' },
      { id: 'w2', name: 'Wanda Original', club: 'DJK Beispiel', category: 'women', groupId: '' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: '' },
      { id: 'pair-2', menPlayerId: 'm1', womenPlayerId: 'w2', groupId: '' },
    ],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };
}

function recoveryBackup() {
  return JSON.stringify({
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-11-14T12:00:00.000Z',
    tournament: {
      name: 'Wiederhergestelltes Turnier',
      date: '2026-11-14',
      venue: '',
      tableCount: 4,
      groupRounds: 3,
      qualifiersPerGroup: 2,
      phase: 'setup',
      players: [],
      pairs: [],
      groups: [],
      matches: [],
      qualifiedIds: [],
    },
  });
}

function readStoredZipEntries(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let endOffset = -1;
  for (let offset = Math.max(0, bytes.length - 65_557); offset <= bytes.length - 22; offset += 1) {
    if (view.getUint32(offset, true) === 0x06054b50) endOffset = offset;
  }
  assert.notEqual(endOffset, -1, 'the downloaded history should be a ZIP archive');
  const count = view.getUint16(endOffset + 10, true);
  let offset = view.getUint32(endOffset + 16, true);
  const decoder = new TextDecoder();
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    assert.equal(view.getUint32(offset, true), 0x02014b50);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const dataOffsetLocal = view.getUint32(offset + 42, true);
    const localNameLength = view.getUint16(dataOffsetLocal + 26, true);
    const localExtraLength = view.getUint16(dataOffsetLocal + 28, true);
    const size = view.getUint32(offset + 20, true);
    const contentOffset = dataOffsetLocal + 30 + localNameLength + localExtraLength;
    entries.push({
      name: decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength)),
      raw: decoder.decode(bytes.subarray(contentOffset, contentOffset + size)),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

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
      // The app can still be loading or re-rendering.
    }
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

async function navigateFresh(cdp, appUrl) {
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await waitFor(() => cdp.evaluate(`location.href === 'about:blank'`), 'the blank page before reloading the app');
  await cdp.send('Page.navigate', { url: appUrl });
}

function createCdpClient(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  const dialogs = [];
  const dialogResponses = [];
  let deferDialogs = false;
  let deferredDialogCount = 0;
  let nextId = 0;
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Page.javascriptDialogOpening') {
      dialogs.push(message.params.message);
      if (deferDialogs) {
        deferredDialogCount += 1;
        return;
      }
      const accept = dialogResponses.length ? dialogResponses.shift() : true;
      socket.send(JSON.stringify({
        id: ++nextId,
        method: 'Page.handleJavaScriptDialog',
        params: { accept },
      }));
      return;
    }
    if (!message.id) return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });

  return {
    dialogs,
    dialogResponses,
    setDeferDialogs(defer) {
      deferDialogs = defer;
    },
    async send(method, params = {}) {
      await ready;
      const id = ++nextId;
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      socket.send(JSON.stringify({ id, method, params }));
      return result;
    },
    async handleDeferredDialog(accept) {
      assert.ok(deferredDialogCount > 0, 'Expected a deferred JavaScript dialog');
      deferredDialogCount -= 1;
      return this.send('Page.handleJavaScriptDialog', { accept });
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Browser evaluation failed');
      }
      return result.result.value;
    },
    close() {
      socket.close();
    },
  };
}

async function clickElementOnce(cdp, selector) {
  // Dialogs and the sidebar animate; a click during that movement can miss its target.
  await waitFor(() => cdp.evaluate(`document.getAnimations().length === 0`), `animations to finish before clicking ${selector}`);
  const point = await cdp.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    // Mouse events use visual viewport coordinates, which shift when an emulated phone page overflows.
    return {
      x: rect.left + rect.width / 2 - visualViewport.offsetLeft,
      y: rect.top + rect.height / 2 - visualViewport.offsetTop,
    };
  })()`);
  assert.ok(point, `Expected a visible element matching ${selector}`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

async function clickElement(cdp, selector) {
  await clickElementOnce(cdp, selector);
  if (selector === '[data-testid="button-save-pair"]'
    && await cdp.evaluate(`document.querySelector('[data-testid="button-confirm-pair-paste"]') !== null`)) {
    await clickElementOnce(cdp, '[data-testid="button-confirm-pair-paste"]');
  }
}

async function clickVisibleElement(cdp, selector) {
  const point = await cdp.evaluate(`(() => {
    document.documentElement.style.scrollBehavior = 'auto';
    document.body.style.scrollBehavior = 'auto';
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point, `Expected a visible element matching ${selector}`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

async function replaceFocusedText(cdp, text) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', modifiers: 2 });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'a',
    code: 'KeyA',
    modifiers: 2,
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
  });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', modifiers: 0 });
  await cdp.send('Input.insertText', { text });
}

async function setRawTextareaValue(cdp, selector, value) {
  const result = await cdp.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return false;
    const propsKey = Object.keys(element).find((key) => key.startsWith('__reactProps$'));
    const onChange = propsKey && element[propsKey]?.onChange;
    if (typeof onChange !== 'function') return false;
    onChange({ target: { value: ${JSON.stringify(value)} } });
    return true;
  })()`);
  assert.equal(result, true, `Expected a React change handler for ${selector}`);
}

test('the pair editor keeps edits and corrected pasted names usable after storage recovers', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-tournament-read-failure-'));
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const storageKey = 'tt-turnier-tournament-v1-storage-read-failure-test';
  const tournament = tournamentWithDuplicatePlayer();
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'storage-read-failure-test',
    workspaces: [{ id: 'storage-read-failure-test', name: 'Lesefehler-Test' }],
  }))});
    localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(JSON.stringify(tournament))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]') !== null`),
    'the saved tournament roster',
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]')?.value === 'Wanda Original'`),
    'the pair editor with its current partner name',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Zara Speicher');
  await cdp.evaluate(`window.__originalTournamentStorageGetItem = Object.getOwnPropertyDescriptor(Storage.prototype, 'getItem');
    Storage.prototype.getItem = function(key) {
      if (key === ${JSON.stringify(storageKey)}) throw new DOMException('simulated storage read failure', 'UnknownError');
      return window.__originalTournamentStorageGetItem.value.call(this, key);
    };`);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  if (await cdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
    await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-tournament-save-failed"]') !== null`),
    'the recoverable warning after a storage read fails',
  );
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Zara Speicher')`),
    'the unsaved edit must remain visible in the current tournament',
  );
  await cdp.evaluate(`Storage.prototype.getItem = window.__originalTournamentStorageGetItem.value;
    delete window.__originalTournamentStorageGetItem;`);
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).players.find((player) => player.id === 'w2')?.name`),
    'Wanda Original',
    'the failed read must not replace the earlier saved data',
  );
  await clickElement(cdp, '[data-testid="button-retry-tournament-save"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).players.find((player) => player.id === 'w2')?.name === 'Zara Speicher'`),
    'the visible edit to save after storage recovers',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-tournament-save-failed"]')`),
    null,
    'the warning must clear after the retry succeeds',
  );

  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the bulk pair editor for live spelling hints',
  );
  await cdp.evaluate(`window.__pairImportFetchedUrl = '';
    window.ttTurnierDesktop = {
      fetchPublicHtml: async (url) => {
        window.__pairImportFetchedUrl = url;
        return '<table><caption>Import von der Website</caption>'
          + '<tr><td>URL Spieler<br>URL Spielerin</td>'
          + '<td>TTC Nord<br>DJK Süd</td>'
          + '<td>Bezirksliga<br>Verbandsklasse</td></tr></table>';
      },
    };`);
  await clickElement(cdp, '[data-testid="input-pair-import-url"]');
  await replaceFocusedText(cdp, 'https://example.test/meldeliste');
  await clickElement(cdp, '[data-testid="button-fetch-pair-url"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview"]') !== null`),
    'the public website import preview',
  );
  assert.equal(
    await cdp.evaluate(`window.__pairImportFetchedUrl`),
    'https://example.test/meldeliste',
    'the entered website URL must reach the desktop HTML fetch bridge',
  );
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview-rows"]')?.textContent.includes('TTC Nord')
      && document.querySelector('[data-testid="pair-paste-preview-rows"]')?.textContent.includes('Verbandsklasse')`),
    'the website response should be parsed into the preview with each player detail',
  );
  await clickElementOnce(cdp, '[data-testid="button-cancel-pair-preview"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the pair editor after cancelling the website preview',
  );
  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(cdp, 'Moriz Alt;Neue Spielerin\nNora Neu;Nils Neu');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="similar-name-suggestions"]')?.textContent.includes('Moritz Alt')`),
    'the likely typo in the pasted pair list to show an inline hint',
  );
  await clickElement(cdp, '[data-testid="input-pair-list"]');
  const headeredPaste = 'Herrenfeld-Spieler\tDamenfeld-Spielerin\nMario Neu;Neue Spielerin\nNora Neu;Nils Neu';
  await replaceFocusedText(cdp, headeredPaste);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="similar-name-suggestions"]') === null`),
    'the pasted-list hint to disappear after correcting the similar name',
  );
  const rosterBeforePastePreview = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}));
    return { players: tournament.players.length, pairs: tournament.pairs.length };
  })()`);
  await clickElementOnce(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview"]') !== null`),
    'the preview for the headered spreadsheet paste',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview-count"]')?.textContent`),
    '2 Paare in der Vorschau',
    'the recognized two-column heading must not count as a pair',
  );
  assert.deepEqual(
    await cdp.evaluate(`Array.from(document.querySelectorAll('[data-testid="pair-paste-preview-rows"] li')).map((row) => row.textContent.trim())`),
    ['Mario Neu · Neue Spielerin', 'Nora Neu · Nils Neu'],
    'the preview should show only the parsed player names in order',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}));
      return { players: tournament.players.length, pairs: tournament.pairs.length };
    })()`),
    rosterBeforePastePreview,
    'opening the preview must not change the saved roster',
  );
  await clickElementOnce(cdp, '[data-testid="button-cancel-pair-preview"]');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]')?.value`),
    headeredPaste,
    'returning from preview must keep the original pasted text available for editing',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}));
      return { players: tournament.players.length, pairs: tournament.pairs.length };
    })()`),
    rosterBeforePastePreview,
    'cancelling the preview must leave the saved roster unchanged',
  );
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
    'the corrected pasted pairs to save through the existing flow',
  );
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}))?.pairs.length === ${tournament.pairs.length + 2}`),
    'both corrected pasted pairs to persist',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}));
      const playersById = Object.fromEntries(tournament.players.map((player) => [player.id, player.name]));
      return tournament.pairs.slice(-2).map((pair) => [playersById[pair.menPlayerId], playersById[pair.womenPlayerId]]);
    })()`),
    [['Mario Neu', 'Neue Spielerin'], ['Nora Neu', 'Nils Neu']],
    'the corrected multiline paste should save both pairs',
  );

  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-import-html"]') !== null`), 'the HTML import fields');
  const pairCountBeforeHtmlImport = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).pairs.length`);
  const duplicateHtml = '<table><caption>Unpassende Tabelle</caption><tr><td>Irrelevant A<br>Irrelevant B</td><td>Club A<br>Club B</td><td>Klasse A<br>Klasse B</td></tr></table>'
    + '<table><caption>Herren und Damen</caption><tr><th>Namen</th><th>Verein</th><th>Spielklasse</th></tr>'
    + '<tr><td>Max Original<br>Nora Neu</td><td>TTC Nord<br>DJK Süd</td><td>Bezirksliga<br>Verbandsklasse</td></tr></table>';
  await setRawTextareaValue(cdp, '[data-testid="input-pair-import-html"]', duplicateHtml);
  await clickElement(cdp, '[data-testid="button-parse-pair-html"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview"]') !== null`), 'the parsed HTML import preview');
  assert.equal(await cdp.evaluate(`document.querySelectorAll('[data-testid="select-pair-import-table"] option').length`), 2);
  await cdp.evaluate(`(() => {
    const select = document.querySelector('[data-testid="select-pair-import-table"]');
    const propsKey = Object.keys(select).find((key) => key.startsWith('__reactProps$'));
    select[propsKey].onChange({ target: { value: '1' } });
  })()`);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="select-pair-import-table"]').value`), '1');
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview-rows"]')?.textContent.includes('TTC Nord')
    && document.querySelector('[data-testid="pair-paste-preview-rows"]')?.textContent.includes('Verbandsklasse')`));
  await clickElementOnce(cdp, '[data-testid="button-confirm-pair-paste"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]') !== null`), 'duplicate names to be reported before importing');
  assert.equal(await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).pairs.length`), pairCountBeforeHtmlImport);

  const invalidHtml = '<table><caption>Import mit fehlerhafter Zeile</caption>'
    + '<tr><td>Import Herr<br>Import Dame</td><td>TTC Ost<br>TTC West</td><td>Landesliga<br>Oberliga</td></tr>'
    + '<tr><td>Fehler Herr<br>Fehler Dame</td><td>Club A<br>Club B</td><td>Nur eine Klasse</td></tr></table>';
  await setRawTextareaValue(cdp, '[data-testid="input-pair-import-html"]', invalidHtml);
  await clickElement(cdp, '[data-testid="button-parse-pair-html"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview-rows"]')?.textContent.includes('Spielklassen erwartet')`), 'the malformed row to appear in the preview');
  await clickElementOnce(cdp, '[data-testid="button-confirm-pair-paste"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="pair-paste-warning"]')?.textContent.includes('Zeile 2')`), 'the malformed row warning');
  assert.equal(await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).pairs.length`), pairCountBeforeHtmlImport);
  await clickElementOnce(cdp, '[data-testid="button-cancel-pair-preview"]');

  const rawTableCells = '<th>Leopold Hermann<br/>Emma Dietl</th>'
    + '<td>DJK Hafner Straubing<br/>DJK Hafner Straubing</td>'
    + '<td>Herren A<br/>Damen A</td>';
  await setRawTextareaValue(cdp, '[data-testid="input-pair-import-html"]', rawTableCells);
  await clickElement(cdp, '[data-testid="button-parse-pair-html"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview"]') !== null`), 'the pasted table-cell fragment preview');
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview-rows"]')?.textContent.includes('Leopold Hermann')
    && document.querySelector('[data-testid="pair-paste-preview-rows"]')?.textContent.includes('DJK Hafner Straubing')
    && document.querySelector('[data-testid="pair-paste-preview-rows"]')?.textContent.includes('Damen A')`));
  assert.equal(await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).pairs.length`), pairCountBeforeHtmlImport);
  await clickElementOnce(cdp, '[data-testid="button-cancel-pair-preview"]');

  const validHtml = '<table><caption>Import bestätigt</caption>'
    + '<script>window.__pairImportTestScriptRan = true</script>'
    + '<tr><th>Leopold Hermann<br/>Emma Dietl</th>'
    + '<td>DJK Hafner Straubing<br/>DJK Hafner Straubing</td>'
    + '<td>Herren A<br/>Damen A</td></tr></table>';
  await setRawTextareaValue(cdp, '[data-testid="input-pair-import-html"]', validHtml);
  await clickElement(cdp, '[data-testid="button-parse-pair-html"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="pair-paste-preview"]') !== null`), 'the corrected import preview');
  assert.equal(await cdp.evaluate(`window.__pairImportTestScriptRan`), undefined, 'pasted HTML scripts must stay inert');
  assert.equal(await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).pairs.length`), pairCountBeforeHtmlImport);
  await clickElementOnce(cdp, '[data-testid="button-confirm-pair-paste"]');
  await waitFor(() => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-import-html"]')`), 'the confirmed HTML pairs to save');
  const importedDetails = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}));
    const pair = tournament.pairs.at(-1);
    const players = [pair.menPlayerId, pair.womenPlayerId].map((id) => tournament.players.find((player) => player.id === id));
    return players.map(({ name, club, playingClass }) => ({ name, club, playingClass }));
  })()`);
  assert.deepEqual(importedDetails, [
    { name: 'Leopold Hermann', club: 'DJK Hafner Straubing', playingClass: 'Herren A' },
    { name: 'Emma Dietl', club: 'DJK Hafner Straubing', playingClass: 'Damen A' },
  ]);
  const importedRosterColumns = await cdp.evaluate(`(() => {
    const pairId = JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).pairs.at(-1).id;
    const cells = [...document.querySelector('[data-testid="row-pair-' + pairId + '"]').querySelectorAll('td')];
    return {
      headers: [...document.querySelectorAll('.participants-table thead th')].map((cell) => cell.textContent.trim()),
      club: cells[2]?.textContent.trim(),
      playingClass: cells[3]?.textContent.trim(),
    };
  })()`);
  assert.deepEqual(importedRosterColumns.headers.slice(0, 4), ['Nr.', 'Gemeldetes Paar', 'Verein', 'Spielklasse']);
  assert.ok(importedRosterColumns.club.includes('DJK Hafner Straubing'));
  assert.ok(!importedRosterColumns.club.includes('Herren A') && !importedRosterColumns.club.includes('Damen A'));
  assert.ok(importedRosterColumns.playingClass.includes('Herren A') && importedRosterColumns.playingClass.includes('Damen A'));
  assert.ok(!importedRosterColumns.playingClass.includes('DJK Hafner Straubing'));
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="row-pair-' + JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).pairs.at(-1).id + '"]')?.textContent.includes('DJK Hafner Straubing')
    && document.querySelector('[data-testid="row-pair-' + JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).pairs.at(-1).id + '"]')?.textContent.includes('Damen A')`));
  const importedPairId = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).pairs.at(-1).id`);
  await clickElement(cdp, `[data-testid="button-edit-pair-${importedPairId}"]`);
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man-club"]') !== null`), 'the imported pair editor with separate person fields');
  await clickElement(cdp, '[data-testid="input-pair-man-club"]');
  await replaceFocusedText(cdp, 'TTC Mitte');
  await clickElement(cdp, '[data-testid="input-pair-woman-class"]');
  await replaceFocusedText(cdp, 'Kreisklasse');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(() => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-man-club"]')`), 'the independently edited person details to save');
  const editedImportedDetails = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}));
    const pair = tournament.pairs.find(({ id }) => id === ${JSON.stringify(importedPairId)});
    return [pair.menPlayerId, pair.womenPlayerId].map((id) => {
      const player = tournament.players.find((candidate) => candidate.id === id);
      return { name: player.name, club: player.club, playingClass: player.playingClass };
    });
  })()`);
  assert.deepEqual(editedImportedDetails, [
    { name: 'Leopold Hermann', club: 'TTC Mitte', playingClass: 'Herren A' },
    { name: 'Emma Dietl', club: 'DJK Hafner Straubing', playingClass: 'Kreisklasse' },
  ]);
});

test('registered player names retain intentional spaces in rosters and standings', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-player-name-spacing-'));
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1200,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const workspaceId = 'player-name-spacing-test';
  const storageKey = `tt-turnier-tournament-v1-${workspaceId}`;
  const tournament = tournamentWithDuplicatePlayer();
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: workspaceId,
    workspaces: [{ id: workspaceId, name: 'Abstands-Test' }],
  }))});
    localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(JSON.stringify(tournament))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]') !== null`),
    'the registered pair roster',
  );

  const editedName = 'Mia   Doppel  Name';
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]')?.value === 'Mia Original'`),
    'the pair editor with the original player name',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, `  ${editedName}  `);
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]')?.value`),
    `  ${editedName}  `,
    'the editor must receive the full name before saving trims only its outside whitespace',
  );
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).players.some((player) => player.name === ${JSON.stringify(editedName)})`),
    'the edited name to save with internal spaces and without outside whitespace',
  );
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).players.find((player) => player.name === ${JSON.stringify(editedName)})?.name`),
    editedName,
    'editing must keep internal spacing while trimming the outside',
  );
  assert.equal(
    await cdp.evaluate(`Array.from(document.querySelectorAll('[data-testid="row-pair-pair-1"] [data-testid="pair-player-names"] > span')).some((name) => name.textContent === ${JSON.stringify(editedName)})`),
    true,
    'the visible pair roster must preserve the edited name spelling and spaces',
  );
  assert.equal(
    await cdp.evaluate(`getComputedStyle(document.querySelector('[data-testid="row-pair-pair-1"] [data-testid="pair-player-names"]')).whiteSpace`),
    'pre-wrap',
    'the pair roster must render repeated spaces rather than collapse them',
  );

  const registeredNames = [
    ['Doppel  Leer', 'Nora   Neu'],
    ['Normal Name', 'Single Space'],
  ];
  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the bulk pair editor',
  );
  await setRawTextareaValue(
    cdp,
    '[data-testid="input-pair-list"]',
    registeredNames.map(([man, woman]) => `${man};${woman}`).join('\n'),
  );
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
    'the newly registered pairs to save',
  );
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).players.some((player) => player.name === 'Doppel  Leer')`),
    'the bulk-registered names to persist',
  );
  const savedNames = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).players.map((player) => player.name)`);
  for (const [man, woman] of registeredNames) {
    assert.ok(savedNames.includes(man), `the exact registered name "${man}" should be saved`);
    assert.ok(savedNames.includes(woman), `the exact registered name "${woman}" should be saved`);
  }
  assert.ok(savedNames.includes('Max Original'), 'normal single-space names must remain unchanged');

  await clickElement(cdp, '[data-testid="link-players"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="card-players-men"]') !== null`),
    'the player standings page',
  );
  const playerStanding = await cdp.evaluate(`(() => {
    const row = Array.from(document.querySelectorAll('[data-testid^="player-standing-"]'))
      .find((candidate) => candidate.textContent.includes('Doppel  Leer'));
    const name = row?.querySelector('.player-name');
    return { text: name?.textContent, whiteSpace: name ? getComputedStyle(name).whiteSpace : null };
  })()`);
  assert.deepEqual(
    playerStanding,
    { text: 'Doppel  Leer', whiteSpace: 'pre-wrap' },
    'the individual standings must visibly retain the internal repeated spaces',
  );

  await cdp.evaluate(`(() => {
    const saved = JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}));
    saved.phase = 'groups';
    saved.groups = [{ id: 'spacing-group', name: 'Gruppe 1' }];
    saved.players = saved.players.map((player) => ({ ...player, groupId: 'spacing-group' }));
    saved.pairs = saved.pairs.map((pair) => ({ ...pair, groupId: 'spacing-group' }));
    localStorage.setItem(${JSON.stringify(storageKey)}, JSON.stringify(saved));
  })()`);
  await navigateFresh(cdp, `http://127.0.0.1:${port}/groups`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="tab-standings"]') !== null`),
    'the group standings tab',
  );
  await clickElement(cdp, '[data-testid="tab-standings"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid^="card-standings-"] [data-testid^="standing-"]') !== null`),
    'the group standings',
  );
  const groupStanding = await cdp.evaluate(`(() => {
    const row = Array.from(document.querySelectorAll('[data-testid^="card-standings-"] [data-testid^="standing-"]'))
      .find((candidate) => candidate.textContent.includes('Doppel  Leer'));
    const name = row?.querySelector('.player-name');
    return { text: name?.firstChild?.textContent, whiteSpace: name ? getComputedStyle(name).whiteSpace : null };
  })()`);
  assert.deepEqual(
    groupStanding,
    { text: 'Doppel  Leer', whiteSpace: 'pre-wrap' },
    'the group standings must visibly retain the internal repeated spaces',
  );
});

test('bulk registration preserves accented names and every row in a large paste', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-bulk-accented-pairs-'));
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const workspaceId = 'bulk-accented-pairs-test';
  const storageKey = `tt-turnier-tournament-v1-${workspaceId}`;
  const emptyTournament = {
    name: 'Bulk-Registrierungstest',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [],
    pairs: [],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: workspaceId,
    workspaces: [{ id: workspaceId, name: emptyTournament.name }],
  }))});
    localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(JSON.stringify(emptyTournament))});`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-add-empty-pair"]') !== null`),
    'the empty participant roster',
  );

  const accentedPairs = [
    ['Élodie Faure', 'Jürgen Weiß'],
    ['Zoë Müller', 'François Dupont'],
    ['Anaïs Dvořák', 'Łukasz García'],
  ];
  const bulkPairs = Array.from({ length: 40 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0');
    return [`Herren-${number}-Ä`, `Damen-${number}-Ö`];
  });
  const allPairs = [...accentedPairs, ...bulkPairs];

  const pasteAndAssertSaved = async (pairs, expectedTotal, addButtonSelector) => {
    await clickElement(cdp, addButtonSelector);
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
      'the bulk pair editor',
    );
    await clickElement(cdp, '[data-testid="input-pair-list"]');
    await replaceFocusedText(cdp, pairs.map(([man, woman]) => `${man};${woman}`).join('\n'));
    await clickElement(cdp, '[data-testid="button-save-pair"]');
    if (await cdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
      await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
    }
    await waitFor(
      () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
      'the pair editor to close after registration',
    );
    await waitFor(
      () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}))?.pairs.length === ${expectedTotal}`),
      'all registered pairs to persist',
    );

    const savedPairs = await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}));
      const playersById = Object.fromEntries(tournament.players.map((player) => [player.id, player.name]));
      return {
        names: tournament.players.map((player) => player.name),
        pairs: tournament.pairs.map((pair) => [playersById[pair.menPlayerId], playersById[pair.womenPlayerId]]),
      };
    })()`);
    const expectedSavedNames = allPairs.slice(0, expectedTotal).flat();
    assert.deepEqual(savedPairs.names, expectedSavedNames, 'every saved player name must retain its exact spelling');
    assert.deepEqual(
      savedPairs.pairs,
      allPairs.slice(0, expectedTotal),
      'each saved pair must retain both player names in the correct pair',
    );

    const visiblePairs = await cdp.evaluate(`Array.from(document.querySelectorAll('[data-testid^="row-pair-"]'))
      .map((row) => Array.from(row.querySelectorAll('[data-testid="pair-player-names"] > span'))
        .map((name) => name.textContent))`);
    assert.equal(visiblePairs.length, expectedTotal, 'the roster must show exactly one row per registered pair');
    assert.deepEqual(
      visiblePairs.map((pair) => [...pair].sort()).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
      allPairs.slice(0, expectedTotal)
        .map((pair) => [...pair].sort())
        .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
      'every visible roster row must show both exact names with no missing or duplicate pairs',
    );
  };

  await pasteAndAssertSaved(accentedPairs, accentedPairs.length, '[data-testid="button-add-empty-pair"]');
  await pasteAndAssertSaved(bulkPairs, allPairs.length, '[data-testid="button-add-pair"]');
});

test('invalid bulk pastes preserve a live schedule and single-pair edits reject extra rows', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-live-invalid-pair-paste-'));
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const workspaceId = 'live-invalid-paste-test';
  const storageKey = `tt-turnier-tournament-v1-${workspaceId}`;
  const tournament = tournamentWithDuplicatePlayer();
  tournament.phase = 'groups';
  tournament.players = tournament.players.map((player) => ({ ...player, groupId: 'paste-group' }));
  tournament.pairs = tournament.pairs.map((pair) => ({ ...pair, groupId: 'paste-group' }));
  tournament.groups = [{ id: 'paste-group', name: 'Gruppe 1' }];
  tournament.matches = [{
    id: 'paste-result-match',
    stage: 'group',
    round: 1,
    groupId: 'paste-group',
    side1: ['m1', 'w1'],
    side2: ['m2', 'w2'],
    status: 'completed',
    sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 9 }],
    winnerSide: 1,
    tableNumber: 1,
  }];
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: workspaceId,
    workspaces: [{ id: workspaceId, name: 'Live-Paste-Test' }],
  }))});
    localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(JSON.stringify(tournament))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]') !== null`),
    'the live tournament roster',
  );
  const savedBeforePaste = await cdp.evaluate(`localStorage.getItem(${JSON.stringify(storageKey)})`);

  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the bulk pair editor',
  );
  const malformedPaste = 'Neue Herren;Neue Damen\nUnvollständig;;Spielerin';
  await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', malformedPaste);
  cdp.dialogs.length = 0;
  cdp.dialogResponses.length = 0;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes('Zeile 2: genau zwei Namen mit Semikolon, | oder Tab trennen.')`),
    'the malformed-row warning',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]')?.value`),
    malformedPaste,
    'the rejected paste must remain available to correct',
  );
  assert.deepEqual(cdp.dialogs, [], 'rejecting malformed rows must not open a schedule-reset prompt');
  assert.equal(
    await cdp.evaluate(`localStorage.getItem(${JSON.stringify(storageKey)})`),
    savedBeforePaste,
    'the players, pairs, scheduled match, and saved result must remain byte-for-byte unchanged',
  );
  assert.equal(tournament.matches[0].status, 'completed', 'the test must start with a completed match');
  assert.deepEqual(tournament.matches[0].sets, [{ p1: 11, p2: 7 }, { p1: 11, p2: 9 }]);

  await clickElement(cdp, '[data-testid="button-cancel-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
    'the bulk editor to close',
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the single-pair editor with its paste field',
  );
  const extraRowsPaste = 'Neue Herren;Neue Damen\nWeiterer Herr;Weitere Dame';
  await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', extraRowsPaste);
  cdp.dialogs.length = 0;
  cdp.dialogResponses.length = 0;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="pair-paste-warning"]')?.textContent.includes('nur eine nichtleere Zeile erlaubt')`),
    'the single-pair multi-row warning',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]')?.value`),
    extraRowsPaste,
    'the rejected multi-row edit must keep all pasted rows in the editor',
  );
  assert.deepEqual(cdp.dialogs, [], 'rejecting extra rows in edit mode must not prompt to reset the schedule');
  assert.equal(
    await cdp.evaluate(`localStorage.getItem(${JSON.stringify(storageKey)})`),
    savedBeforePaste,
    'rejecting extra rows must leave players, pairs, matches, and results unchanged',
  );
});

test('restoring a missing player leaves a completed match and pair link unchanged', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-missing-player-repair-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
      const response = await fetch(appUrl);
      return response.ok;
    } catch {
      return false;
    }
  }, 'the app server');
  browser = spawn(chromiumPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  const evaluate = cdp.evaluate.bind(cdp);
  cdp.evaluate = (expression) => evaluate(expression.replaceAll(
    'tt-turnier-state-v2',
    'tt-turnier-tournament-v1-pair-editor-test',
  ));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const tournament = {
    name: 'Reparaturtest',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'm1', name: 'Max', category: 'men', groupId: 'g1' },
      { id: 'm2', name: 'Moritz', category: 'men', groupId: 'g1' },
      { id: 'w2', name: 'Wanda', category: 'women', groupId: 'g1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'missing-w1', groupId: 'g1' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
    ],
    groups: [{ id: 'g1', name: 'Feld 1' }],
    matches: [{
      id: 'completed-repair-match',
      stage: 'group',
      round: 1,
      groupId: 'g1',
      side1: ['m1', 'missing-w1'],
      side2: ['m2', 'w2'],
      status: 'completed',
      sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 9 }],
      winnerSide: 1,
      tableNumber: 2,
    }],
    qualifiedIds: [],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'pair-editor-test',
    workspaces: [{ id: 'pair-editor-test', name: 'Pair editor test' }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-pair-editor-test', ${JSON.stringify(JSON.stringify(tournament))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-repair-missing-player-pair-1-women"]') !== null`),
    'the missing-player repair action',
  );
  await clickElement(cdp, '[data-testid="button-repair-missing-player-pair-1-women"]');
  await clickElement(cdp, '[data-testid="input-restore-missing-player-name"]');
  await replaceFocusedText(cdp, 'Moritz');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="missing-player-name-suggestions"]') === null`),
    'an exact duplicate to remain outside the optional spelling hints',
  );
  await clickElement(cdp, '[data-testid="button-save-restore-missing-player"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes('Name bereits vorhanden: Moritz')`),
    'the exact duplicate repair to be rejected',
  );
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="input-restore-missing-player-name"]') !== null`),
    'the repair form should stay open when an exact duplicate is rejected',
  );
  await clickElement(cdp, '[data-testid="input-restore-missing-player-name"]');
  await replaceFocusedText(cdp, 'Moriz');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="missing-player-name-suggestions"]')?.textContent.includes('Moritz')`),
    'the likely spelling match to appear while repairing a missing player',
  );
  await clickElement(cdp, '[data-testid="input-restore-missing-player-name"]');
  await replaceFocusedText(cdp, 'Mia Wiederhergestellt');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="missing-player-name-suggestions"]') === null`),
    'the old repair suggestion to disappear after correcting the name',
  );
  await clickElement(cdp, '[data-testid="input-restore-missing-player-name"]');
  await replaceFocusedText(cdp, 'Moriz');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="missing-player-name-suggestions"]')?.textContent.includes('Moritz')`),
    'the intentional similar repair name to show its optional hint',
  );
  await clickElement(cdp, '[data-testid="button-save-restore-missing-player"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="missing-pair-warning"]')`),
    'the repaired player to clear the roster warning',
  );

  const repaired = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.equal(repaired.players.find((player) => player.id === 'missing-w1')?.name, 'Moriz');
  assert.equal(repaired.players.find((player) => player.id === 'missing-w1')?.category, 'women');
  assert.equal(repaired.players.find((player) => player.id === 'missing-w1')?.groupId, 'g1');
  assert.equal(repaired.pairs.find((pair) => pair.id === 'pair-1')?.womenPlayerId, 'missing-w1');
  assert.deepEqual(repaired.matches, tournament.matches);
});

test('cancelling pair removal preserves a live multi-round schedule and every score', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-cancel-live-pair-removal-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  const evaluate = cdp.evaluate.bind(cdp);
  cdp.evaluate = (expression) => evaluate(expression.replaceAll(
    'tt-turnier-state-v2',
    'tt-turnier-tournament-v1-live-pair-removal-test',
  ));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const tournament = {
    name: 'Mehr-Runden-Test',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'm1', name: 'Max', category: 'men', groupId: 'group-1' },
      { id: 'w1', name: 'Mia', category: 'women', groupId: 'group-1' },
      { id: 'm2', name: 'Moritz', category: 'men', groupId: 'group-1' },
      { id: 'w2', name: 'Wanda', category: 'women', groupId: 'group-1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'group-1' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'group-1' },
    ],
    groups: [{ id: 'group-1', name: 'Gesamtgruppe' }],
    matches: [
      {
        id: 'match-round-1',
        stage: 'group',
        round: 1,
        groupId: 'group-1',
        side1: ['m1', 'w1'],
        side2: ['m2', 'w2'],
        status: 'completed',
        sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 9 }],
        winnerSide: 1,
        tableNumber: 1,
      },
      {
        id: 'match-round-2',
        stage: 'group',
        round: 2,
        groupId: 'group-1',
        side1: ['m1', 'w1'],
        side2: ['m2', 'w2'],
        status: 'completed',
        sets: [{ p1: 11, p2: 8 }, { p1: 7, p2: 11 }, { p1: 11, p2: 9 }],
        winnerSide: 1,
        tableNumber: 1,
      },
      {
        id: 'match-round-3-live',
        stage: 'group',
        round: 3,
        groupId: 'group-1',
        side1: ['m1', 'w1'],
        side2: ['m2', 'w2'],
        status: 'in_progress',
        sets: [{ p1: 6, p2: 4 }],
        winnerSide: null,
        tableNumber: 2,
      },
    ],
    qualifiedIds: [],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'live-pair-removal-test',
    workspaces: [{ id: 'live-pair-removal-test', name: 'Live pair removal test' }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-live-pair-removal-test', ${JSON.stringify(JSON.stringify(tournament))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-remove-pair-pair-1"]') !== null`),
    'the seeded participant roster',
  );

  const savedBeforeRemoval = await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`);
  assert.deepEqual(JSON.parse(savedBeforeRemoval).matches, tournament.matches, 'the seeded multi-round schedule should load before removal');
  await cdp.evaluate(`window.__removeConfirmMessages = [];
    window.confirm = (message) => {
      window.__removeConfirmMessages.push(message);
      return false;
    };`);
  await clickElement(cdp, '[data-testid="button-remove-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`window.__removeConfirmMessages.length === 1`),
    'the removal warning during a live match',
  );
  assert.deepEqual(await cdp.evaluate(`window.__removeConfirmMessages`), [
    'Mia + Max wirklich entfernen? Der vorhandene Spielplan einschließlich laufender Spiele und aller Ergebnisse wird zurückgesetzt.',
  ]);
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    savedBeforeRemoval,
    'cancelling removal must preserve the pair, every round, and all entered score data in storage',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]') !== null`),
    true,
    'cancelling removal must keep the pair in the participant list',
  );

  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="match-match-round-3-live"] .pill-live') !== null`),
    'the in-progress match after cancelling pair removal',
  );
  const matchScreen = await cdp.evaluate(`({
    rounds: [...document.querySelectorAll('.round-title')].map((round) => round.textContent.trim()),
    firstRound: document.querySelector('[data-testid="match-match-round-1"] .match-score')?.textContent,
    secondRound: document.querySelector('[data-testid="match-match-round-2"] .match-score')?.textContent,
    liveMatch: document.querySelector('[data-testid="match-match-round-3-live"]')?.textContent,
  })`);
  assert.deepEqual(matchScreen.rounds, [
    'Runde 1 · gemeldete Paare',
    'Runde 2 · neu gemischte Paare',
    'Runde 3 · neu gemischte Paare',
  ]);
  assert.match(matchScreen.firstRound, /11:7/);
  assert.match(matchScreen.firstRound, /11:9/);
  assert.match(matchScreen.secondRound, /11:8/);
  assert.match(matchScreen.secondRound, /7:11/);
  assert.match(matchScreen.secondRound, /11:9/);
  assert.match(matchScreen.liveMatch, /Läuft/);
  const savedAfterRemoval = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.deepEqual(
    savedAfterRemoval.matches,
    tournament.matches,
    'all rounds, completed scores, and the live match score must remain unchanged',
  );

  await clickElement(cdp, '[data-testid="link-participants"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]') !== null`),
    'the live tournament roster before testing duplicate pastes',
  );
  const savedBeforeDuplicatePastes = await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`);
  const visiblePairsBeforeDuplicatePastes = await cdp.evaluate(`Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
    .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]))`);
  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the bulk pair editor for the live tournament',
  );

  for (const duplicateName of ['Max', 'mAx']) {
    await setRawTextareaValue(
      cdp,
      '[data-testid="input-pair-list"]',
      `Neue Herren;Neue Damen\n${duplicateName};Weitere Spielerin`,
    );
    cdp.dialogs.length = 0;
    cdp.dialogResponses.length = 0;
    cdp.dialogResponses.push(false);
    await clickElement(cdp, '[data-testid="button-save-pair"]');
    const expectedWarning = `Name bereits vorhanden: ${duplicateName} (Zeile 2) (bereits registriert als: Max)`;
    await waitFor(
      () => cdp.dialogs.length > 0 || cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes(${JSON.stringify(expectedWarning)})`),
      `the duplicate warning for ${duplicateName}`,
    );
    assert.deepEqual(
      cdp.dialogs,
      [],
      `pasting ${duplicateName} must not open a schedule-reset confirmation`,
    );
    assert.equal(
      await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
      savedBeforeDuplicatePastes,
      `pasting ${duplicateName} must leave the saved tournament, matches, and results unchanged`,
    );
    assert.deepEqual(
      await cdp.evaluate(`Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]))`),
      visiblePairsBeforeDuplicatePastes,
      `pasting ${duplicateName} must leave the visible roster unchanged`,
    );
    cdp.dialogResponses.length = 0;
  }

  await clickElement(cdp, '[data-testid="button-cancel-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
    'the bulk editor to close after rejecting duplicate pastes',
  );
  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="match-match-round-3-live"] .pill-live') !== null`),
    'the live match after rejecting duplicate pastes',
  );
  const matchesAfterDuplicatePastes = await cdp.evaluate(`({
    rounds: [...document.querySelectorAll('.round-title')].map((round) => round.textContent.trim()),
    firstRound: document.querySelector('[data-testid="match-match-round-1"] .match-score')?.textContent,
    secondRound: document.querySelector('[data-testid="match-match-round-2"] .match-score')?.textContent,
    liveMatch: document.querySelector('[data-testid="match-match-round-3-live"]')?.textContent,
  })`);
  assert.deepEqual(
    matchesAfterDuplicatePastes,
    matchScreen,
    'duplicate pastes must leave the visible match results and live match unchanged',
  );

  // Reload to restore the native confirm dialog, so a reset confirmation is detected below.
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-edit-pair-pair-1"]') !== null`),
    'the live tournament roster before testing duplicate pair edits',
  );
  for (const [field, duplicateName, registeredName] of [
    ['input-pair-man', 'Moritz', 'Moritz'],
    ['input-pair-man', 'mOrItZ', 'Moritz'],
    ['input-pair-woman', 'Wanda', 'Wanda'],
    ['input-pair-woman', 'wAnDa', 'Wanda'],
  ]) {
    await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="${field}"]') !== null`),
      'the pair editor for the live tournament',
    );
    await clickElement(cdp, `[data-testid="${field}"]`);
    await replaceFocusedText(cdp, duplicateName);
    cdp.dialogs.length = 0;
    cdp.dialogResponses.push(false);
    await clickElement(cdp, '[data-testid="button-save-pair"]');
    const expectedWarning = `Name bereits vorhanden: ${duplicateName} (bereits registriert als: ${registeredName})`;
    await waitFor(
      () => cdp.dialogs.length > 0 || cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes(${JSON.stringify(expectedWarning)})`),
      `the duplicate warning when editing a pair to ${duplicateName}`,
    );
    assert.deepEqual(cdp.dialogs, [], `editing to ${duplicateName} must not open a schedule-reset confirmation`);
    cdp.dialogResponses.length = 0;
    assert.equal(
      await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
      savedBeforeDuplicatePastes,
      `editing to ${duplicateName} must leave the saved tournament, matches, and results unchanged`,
    );
    await clickElement(cdp, '[data-testid="button-cancel-pair"]');
    await waitFor(
      () => cdp.evaluate(`!document.querySelector('[data-testid="${field}"]')`),
      'the pair editor to close after rejecting a duplicate edit',
    );
    assert.deepEqual(
      await cdp.evaluate(`Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]))`),
      visiblePairsBeforeDuplicatePastes,
      `editing to ${duplicateName} must leave the visible roster unchanged`,
    );
  }

  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="match-match-round-3-live"] .pill-live') !== null`),
    'the live match after rejecting duplicate pair edits',
  );
  assert.deepEqual(
    await cdp.evaluate(`({
      rounds: [...document.querySelectorAll('.round-title')].map((round) => round.textContent.trim()),
      firstRound: document.querySelector('[data-testid="match-match-round-1"] .match-score')?.textContent,
      secondRound: document.querySelector('[data-testid="match-match-round-2"] .match-score')?.textContent,
      liveMatch: document.querySelector('[data-testid="match-match-round-3-live"]')?.textContent,
    })`),
    matchScreen,
    'duplicate pair edits must leave the visible match results and live match unchanged',
  );
});

test('pair editor dismissals preserve roster warnings and saves update them', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-roster-warning-editor-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  const evaluate = cdp.evaluate.bind(cdp);
  cdp.evaluate = (expression) => evaluate(expression.replaceAll(
    'tt-turnier-state-v2',
    'tt-turnier-tournament-v1-roster-warning-test',
  ));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const tournament = tournamentWithDuplicatePlayer();
  tournament.pairs.push({ id: 'pair-3', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: '' });
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'roster-warning-test',
    workspaces: [{ id: 'roster-warning-test', name: 'Roster warning test' }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-roster-warning-test', ${JSON.stringify(JSON.stringify(tournament))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-3"]') !== null`),
    'the seeded duplicate roster',
  );
  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="button-generate-groups"]') !== null`), 'the schedule creation screen');
  await clickElement(cdp, '[data-testid="button-generate-groups"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-close-roster-conflict"]') !== null`),
    'the roster conflict warning',
  );
  const readWarning = () => cdp.evaluate(`[
    ...document.querySelectorAll('[data-testid="roster-conflict-list"] > li')
  ].map((item) => ({
    player: item.querySelector(':scope > strong').textContent,
    pairs: [...item.querySelectorAll(':scope > ul > li')].map((pair) => {
      const description = pair.cloneNode(true);
      description.querySelector('button')?.remove();
      return description.textContent.trim();
    }),
  }))`);
  const originalWarning = await readWarning();
  assert.equal(originalWarning.length, 2, 'the original warning should include both duplicate players');

  await clickElement(cdp, '[data-testid="button-edit-conflict-pair-pair-1"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`), 'the first pair editor');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="button-close-roster-conflict"]') !== null`), 'the warning after Escape');
  assert.deepEqual(await readWarning(), originalWarning, 'Escape should return to the same full warning details');

  await clickElement(cdp, '[data-testid="button-edit-conflict-pair-pair-2"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`), 'the second pair editor');
  await clickElement(cdp, '[data-testid="button-close-modal"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="button-close-roster-conflict"]') !== null`), 'the warning after the close control');
  assert.deepEqual(await readWarning(), originalWarning, 'the close control should return to the same full warning details');

  await clickElement(cdp, '[data-testid="button-edit-conflict-pair-pair-1"]');
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Max Einzel');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-close-roster-conflict"]') !== null
      && !document.querySelector('[data-testid="input-pair-man"]')`),
    'the refreshed warning after one conflict is repaired',
  );
  assert.deepEqual(await readWarning(), [{
    player: 'Wanda Original',
    pairs: ['Paar 2: Wanda Original + Max Original', 'Paar 3: Wanda Original + Moritz Alt'],
  }], 'the warning should show only the remaining conflict with current pair details');

  await clickElement(cdp, '[data-testid="button-edit-conflict-pair-pair-3"]');
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Wanda Einzel');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="button-close-roster-conflict"]')
      && !document.querySelector('[data-testid="input-pair-woman"]')`),
    'the warning to close after the final conflict is repaired',
  );
  const repaired = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.ok(repaired.players.some((player) => player.name === 'Max Einzel'));
  assert.ok(repaired.players.some((player) => player.name === 'Wanda Einzel'));

  const longNames = {
    m1: 'MaximilianMustermannMitEinemSehrLangenNamenAusStraubing',
    w1: 'MiaMitEinemAussergewoehnlichLangenSpielerinnennamen',
    m2: 'MoritzMitEinemSehrLangenSpielernamenAusPassau',
    w2: 'WandaMitEinemAussergewoehnlichLangenSpielerinnennamen',
  };
  const longNameTournament = {
    name: 'Langnamiges Turnier',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'm1', name: longNames.m1, club: 'TTC Nord', playingClass: 'Herren A', category: 'men', groupId: 'g1' },
      { id: 'w1', name: longNames.w1, club: 'DJK Süd', playingClass: 'Damen A', category: 'women', groupId: 'g1' },
      { id: 'm2', name: longNames.m2, club: 'TSV Mitte', playingClass: 'Herren B', category: 'men', groupId: 'g1' },
      { id: 'w2', name: longNames.w2, club: 'TTC West', playingClass: 'Damen B', category: 'women', groupId: 'g1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'g1' },
      { id: 'pair-2', menPlayerId: 'm1', womenPlayerId: 'w2', groupId: 'g1' },
      { id: 'pair-3', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
    ],
    groups: [{ id: 'g1', name: 'Feld 1' }],
    matches: [{
      id: 'monitor-long-names',
      stage: 'group',
      round: 1,
      groupId: 'g1',
      side1: ['m1', 'w1'],
      side2: ['m2', 'w2'],
      status: 'in_progress',
      sets: [],
      winnerSide: null,
      tableNumber: 1,
    }],
    qualifiedIds: [],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(longNameTournament))})`);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 740,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-3"]') !== null`),
    'the registered-pair roster after reloading the long-name tournament',
  );
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-3"]').textContent.includes(${JSON.stringify(longNames.w2)})`),
    `the third pair should display its long player name: ${await cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-3"]')?.textContent`)}`,
  );
  const narrowRosterLayout = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-testid^="row-pair-"]')];
    const nameNodes = rows.flatMap((row) => [...row.querySelectorAll('.pair-player-names > span')]);
    const actionButtons = rows.flatMap((row) => [...row.querySelectorAll('button[data-testid^="button-edit-pair-"], button[data-testid^="button-remove-pair-"]')]);
    const rect = (element) => {
      const bounds = element.getBoundingClientRect();
      return { left: bounds.left, right: bounds.right, width: bounds.width };
    };
    return {
      viewportWidth: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      tableScrollWidth: document.querySelector('.participants-table').scrollWidth,
      tableClientWidth: document.querySelector('.participants-table').clientWidth,
      tableBounds: rect(document.querySelector('.participants-table')),
      wrapBounds: rect(document.querySelector('.participants-table').parentElement),
      rowBounds: rows.map((row) => rect(row)),
      names: nameNodes.map((element) => ({
        text: element.textContent,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        bounds: rect(element),
      })),
      actions: actionButtons.map(rect),
    };
  })()`);
  assert.equal(narrowRosterLayout.viewportWidth, 360, 'the registered-pair roster should be checked at a phone-sized viewport');
  assert.ok(
    narrowRosterLayout.documentScrollWidth <= narrowRosterLayout.viewportWidth,
    `the roster should not cause page-level horizontal scrolling: ${JSON.stringify(narrowRosterLayout)}`,
  );
  assert.ok(
    narrowRosterLayout.tableScrollWidth <= narrowRosterLayout.tableClientWidth + 1,
    `the registered-pair list should fit its phone-sized container: ${JSON.stringify(narrowRosterLayout)}`,
  );
  assert.equal(narrowRosterLayout.names.length, 6, 'the roster should show both names for every registered pair');
  assert.ok(
    narrowRosterLayout.names.every(({ text, scrollWidth, clientWidth, bounds }) => text.length > 30
      && scrollWidth <= clientWidth + 1
      && bounds.left >= 0
      && bounds.right <= narrowRosterLayout.viewportWidth),
    `long player names should wrap visibly inside the roster: ${JSON.stringify(narrowRosterLayout)}`,
  );
  assert.equal(narrowRosterLayout.actions.length, 6, 'every registered pair should retain edit and remove actions');
  assert.ok(
    narrowRosterLayout.actions.every(({ left, right, width }) => width > 0
      && left >= 0
      && right <= narrowRosterLayout.viewportWidth),
    `roster actions should remain visible on a phone: ${JSON.stringify(narrowRosterLayout.actions)}`,
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-3"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`),
    'the phone-visible edit action to open its pair',
  );
  await clickElement(cdp, '[data-testid="button-cancel-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-3"]') !== null`),
    'the roster after cancelling its phone-sized edit',
  );

  const monitorUrl = new URL('/monitor', appUrl).href;
  await navigateFresh(cdp, monitorUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="monitor-round-match-monitor-long-names"]') !== null
      && document.querySelector('[data-testid="monitor-player-m1"]') !== null`),
    'the long-name match and player rankings on the monitor',
  );
  const monitorPlayerColumns = await cdp.evaluate(`(() => {
    const headers = [...document.querySelector('[data-testid="monitor-ranking-men"] thead').querySelectorAll('th')]
      .map((cell) => cell.textContent.trim());
    const cells = [...document.querySelector('[data-testid="monitor-player-m1"]').querySelectorAll('td')];
    return { headers, player: cells.map((cell) => cell.textContent.trim()) };
  })()`);
  assert.deepEqual(monitorPlayerColumns.headers, ['Nr.', 'Spieler', 'Verein', 'Spielklasse', 'Siege']);
  assert.equal(monitorPlayerColumns.player[2], 'TTC Nord');
  assert.equal(monitorPlayerColumns.player[3], 'Herren A');
  const narrowMonitorLayout = await cdp.evaluate(`(() => {
    const names = [
      ...document.querySelectorAll('.monitor-match-team .pair-names > span'),
      ...document.querySelectorAll('.monitor-player-name'),
    ];
    const controls = [
      document.querySelector('[data-testid="button-monitor-fullscreen"]'),
      document.querySelector('[data-testid="link-monitor-back"]'),
    ];
    const rect = (element) => {
      const bounds = element.getBoundingClientRect();
      return { left: bounds.left, right: bounds.right, width: bounds.width };
    };
    return {
      viewportWidth: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      names: names.map((element) => ({
        text: element.textContent,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        bounds: rect(element),
      })),
      controls: controls.map(rect),
      rankingSections: [...document.querySelectorAll('.monitor-ranking')].length,
      matchVisible: document.querySelector('[data-testid="monitor-round-match-monitor-long-names"]').getClientRects().length > 0,
    };
  })()`);
  const expectedMonitorNames = Object.values(longNames);
  assert.equal(narrowMonitorLayout.viewportWidth, 360, 'the monitor should be checked at a phone-sized viewport');
  assert.ok(
    narrowMonitorLayout.documentScrollWidth <= narrowMonitorLayout.viewportWidth,
    `long names should not cause horizontal monitor scrolling: ${JSON.stringify(narrowMonitorLayout)}`,
  );
  assert.equal(narrowMonitorLayout.matchVisible, true, 'the current match should remain visible on a phone');
  assert.equal(narrowMonitorLayout.rankingSections, 2, 'both player-ranking fields should remain present');
  assert.equal(narrowMonitorLayout.names.length, 8, 'the match and both rankings should display all long names');
  assert.deepEqual(
    narrowMonitorLayout.names.map(({ text }) => text).sort(),
    [...expectedMonitorNames, ...expectedMonitorNames].sort(),
    'long names should remain intact in the match and player rankings',
  );
  assert.ok(
    narrowMonitorLayout.names.every(({ scrollWidth, clientWidth, bounds }) => scrollWidth <= clientWidth + 1
      && bounds.left >= 0
      && bounds.right <= narrowMonitorLayout.viewportWidth),
    `match and ranking names should wrap within the phone viewport: ${JSON.stringify(narrowMonitorLayout.names)}`,
  );
  assert.ok(
    narrowMonitorLayout.controls.length === 2
      && narrowMonitorLayout.controls.every(({ left, right, width }) => width > 0
        && left >= 0
        && right <= narrowMonitorLayout.viewportWidth),
    `monitor controls should stay visible and usable on a phone: ${JSON.stringify(narrowMonitorLayout.controls)}`,
  );
});

test('organizers can repair duplicate players in the pair editor', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-pair-editor-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
      const response = await fetch(appUrl);
      return response.ok;
    } catch {
      return false;
    }
  }, 'the app server');

  browser = spawn(chromiumPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the browser tab');

  cdp = createCdpClient(target.webSocketDebuggerUrl);
  const evaluate = cdp.evaluate.bind(cdp);
  cdp.evaluate = (expression) => evaluate(expression.replaceAll(
    'tt-turnier-state-v2',
    'tt-turnier-tournament-v1-pair-editor-test',
  ));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(() => cdp.evaluate(
    `document.querySelector('[data-testid="link-participants"]') !== null`,
  ), 'the roster screen');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`),
    false,
    'missing saved data should not trigger the recovery warning',
  );

  const initialTournament = {
    name: '',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [],
    pairs: [],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'pair-editor-test',
    workspaces: [{ id: 'pair-editor-test', name: 'Pair editor test' }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-pair-editor-test', ${JSON.stringify(JSON.stringify(initialTournament))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the seeded tournament workspace',
  );

  const unreadableValue = '{malformed tournament state';
  const backup = recoveryBackup();
  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(unreadableValue)});
    localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(backup)});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`),
    'the unreadable-data warning',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    unreadableValue,
    'unreadable saved data must remain untouched while the recovery dialog is open',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="button-select-startup-backup"]') !== null`),
    true,
    'a backup-file recovery option should be offered',
  );
  await clickElement(cdp, '[data-testid="button-load-startup-recovery"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')`),
    'the recovery copy to load',
  );
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2')).name`),
    'Wiederhergestelltes Turnier',
  );

  const validLegacySave = JSON.stringify({
    name: 'Altes Turnier',
    date: '2026-11-13',
    venue: 'Alte Halle',
    tableCount: 6,
    qualifiersPerGroup: 2,
    players: [{ name: 'Marta Alt' }, { name: 'Johann Alt' }],
  });
  await cdp.evaluate(`localStorage.removeItem('tt-turnier-workspaces-v1');
    localStorage.removeItem('tt-turnier-tournament-v1-pair-editor-test');
    localStorage.removeItem('tt-turnier-tournament-v1-tournament-1');
    localStorage.removeItem('tt-turnier-state-v2');
    localStorage.setItem('tt-turnier-state-v1', ${JSON.stringify(validLegacySave)});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null
      && document.body.textContent.includes('Marta Alt · Johann Alt')`),
    'the valid legacy participant names to appear on the roster route',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`),
    false,
    'a valid legacy save should migrate without opening recovery',
  );
  assert.deepEqual(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1')).legacyParticipantNames`),
    ['Marta Alt', 'Johann Alt'],
    'the migrated workspace should retain the legacy participant names',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    validLegacySave,
    'migration should not rewrite the original legacy save',
  );

  const failedLegacyMigration = JSON.stringify({ name: 'Altdaten', players: [{ name: 7 }] });
  await cdp.evaluate(`localStorage.removeItem('tt-turnier-workspaces-v1');
    localStorage.removeItem('tt-turnier-tournament-v1-pair-editor-test');
    localStorage.removeItem('tt-turnier-tournament-v1-tournament-1');
    localStorage.removeItem('tt-turnier-state-v2');
    localStorage.setItem('tt-turnier-state-v1', ${JSON.stringify(failedLegacyMigration)});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`),
    'the failed legacy-save migration warning',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyMigration,
    'a failed legacy migration must leave its original data untouched',
  );
  assert.equal(
    await cdp.evaluate(`window.location.pathname === '/participants'
      && document.querySelector('[data-testid="button-select-startup-backup"]') !== null`),
    true,
    'the startup recovery dialog should remain available on the affected route',
  );

  const uploadStartupBackup = async (contents, fileName, lastModified = Date.now()) => cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-startup-backup"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(contents)}], ${JSON.stringify(fileName)}, { type: 'application/json', lastModified: ${lastModified} }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const uploadUnreadableStartupBackup = async (fileName) => cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-startup-backup"]');
    const transfer = new DataTransfer();
    const file = new File(['unreadable backup'], ${JSON.stringify(fileName)}, { type: 'application/json' });
    Object.defineProperty(file, 'text', {
      value: async () => { throw new Error('Simulated file read failure'); },
    });
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await uploadStartupBackup('{broken backup', 'broken.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]') !== null`),
    'the invalid backup warning',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyMigration,
    'an invalid recovery file must not overwrite unreadable saved data',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-continue-blank"]') !== null`),
    true,
    'the unreadable-data warning and blank-tournament option should remain after an invalid file',
  );
  await clickElement(cdp, '[data-testid="button-continue-blank"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')`),
    'the explicit blank-tournament choice after an invalid file',
  );
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'))?.name === ''`),
    'the blank tournament to be saved after confirmation',
  );
  assert.equal(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'));
      return tournament?.players.length === 0
        && tournament?.pairs.length === 0
        && document.querySelector('[data-testid="button-add-empty-pair"]') !== null;
    })()`),
    true,
    'the blank workspace should be empty and offer a way to add its first pair',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyMigration,
    'continuing blank must not delete the unreadable source data',
  );
  await clickElement(cdp, '[data-testid="button-add-empty-pair"]');
  await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', 'Rudi Lang\tMia Kurz');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
    'a pair to be added to the blank workspace',
  );
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'))?.pairs.length`),
    1,
    'the blank workspace should save a newly added pair',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyMigration,
    'using the blank workspace must leave the original unreadable source data unchanged',
  );

  await cdp.evaluate(`localStorage.removeItem('tt-turnier-workspaces-v1');
    localStorage.removeItem('tt-turnier-tournament-v1-tournament-1');
    localStorage.removeItem('tt-turnier-state-v2');
    localStorage.setItem('tt-turnier-state-v1', ${JSON.stringify(failedLegacyMigration)});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`),
    'the unreadable-data warning before restoring a valid file',
  );
  await uploadUnreadableStartupBackup('unreadable.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]')?.textContent
      === 'Die ausgewählte Sicherungsdatei konnte nicht gelesen werden. Bitte wähle eine andere JSON-Sicherung oder fahre mit einem leeren Turnier fort.'`),
    'the clear file-read error',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyMigration,
    'a file-read failure must leave the unreadable saved data unchanged',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-select-startup-backup"]') !== null
      && document.querySelector('[data-testid="button-continue-blank"]') !== null`),
    true,
    'the organizer must still be able to choose another backup or continue blank after a file-read failure',
  );
  const startupExportDate = '2026-11-14T12:00:00.000Z';
  const startupFileDate = '2026-11-15T09:45:00.000Z';
  await uploadStartupBackup(recoveryBackup(), 'restored.json', new Date(startupFileDate).getTime());
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="startup-backup-preview"]') !== null`),
    'the startup backup date preview',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="startup-backup-tournament-name"]')?.textContent`),
    'Wiederhergestelltes Turnier',
    'the startup preview should identify the tournament contained in the selected backup',
  );
  assert.equal(
    await cdp.evaluate(`(() => {
      const text = document.querySelector('[data-testid="startup-backup-timestamp"]').textContent;
      const exportDate = new Date(${JSON.stringify(startupExportDate)});
      const formattedDate = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(exportDate);
      return text.includes('Exportiert am') && text.includes(formattedDate) && !text.includes('Datei geändert am');
    })()`),
    true,
    'startup recovery should label and show the embedded export date rather than the different file date',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyMigration,
    'reviewing a startup backup must leave the unreadable saved data unchanged until restoration is confirmed',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="startup-backup-preview"]') !== null
      && document.querySelector('[data-testid="button-confirm-startup-backup"]') !== null`),
    true,
    'a valid startup backup should be previewed and available to load before the next file is read',
  );
  await uploadUnreadableStartupBackup('unreadable-after-valid.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]') !== null
      && document.querySelector('[data-testid="startup-backup-preview"]') === null
      && document.querySelector('[data-testid="button-confirm-startup-backup"]') === null`),
    'a later file-read failure to clear the earlier backup preview and restore action',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]').textContent
      === 'Die ausgewählte Sicherungsdatei konnte nicht gelesen werden. Bitte wähle eine andere JSON-Sicherung oder fahre mit einem leeren Turnier fort.'
      && localStorage.getItem('tt-turnier-state-v1') === ${JSON.stringify(failedLegacyMigration)}`),
    true,
    'a later file-read failure should show clear guidance without changing saved tournament data',
  );
  await uploadStartupBackup(recoveryBackup(), 'restored-again.json', new Date(startupFileDate).getTime());
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="startup-backup-preview"]') !== null
      && document.querySelector('[data-testid="button-confirm-startup-backup"]') !== null`),
    'a valid backup to become selectable again after the read failure',
  );
  await uploadStartupBackup('{broken backup', 'invalid-after-valid.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]') !== null
      && !document.querySelector('[data-testid="button-confirm-startup-backup"]')`),
    'the invalid replacement file to clear the previous valid backup selection',
  );
  await uploadStartupBackup(
    JSON.stringify({ ...JSON.parse(recoveryBackup()), exportedAt: 'not-a-readable-date' }),
    'restored.json',
    new Date(startupFileDate).getTime(),
  );
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="startup-backup-timestamp"]')?.textContent.includes('Datei geändert am')`),
    'the startup fallback file date',
  );
  assert.equal(
    await cdp.evaluate(`(() => {
      const text = document.querySelector('[data-testid="startup-backup-timestamp"]').textContent;
      const fileDate = new Date(${JSON.stringify(startupFileDate)});
      const formattedDate = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(fileDate);
      return text.includes('Datei geändert am') && text.includes(formattedDate) && !text.includes('Exportiert am');
    })()`),
    true,
    'startup recovery should label and show the file modification date when export metadata is unreadable',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyMigration,
    'reviewing the fallback file date must not overwrite unreadable saved data before confirmation',
  );
  await cdp.evaluate(`window.originalStorageSetItemDescriptor = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    Object.defineProperty(Storage.prototype, 'setItem', {
      configurable: true,
      writable: true,
      value() { throw new DOMException('Storage is full', 'QuotaExceededError'); },
    });
    true;`);
  await clickElement(cdp, '[data-testid="button-confirm-startup-backup"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]')?.textContent.includes('nicht gespeichert')`),
    'the startup recovery save failure warning',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-confirm-startup-backup"]') !== null
      && localStorage.getItem('tt-turnier-state-v1') === ${JSON.stringify(failedLegacyMigration)}`),
    true,
    'a full browser storage must keep the recovery dialog, selected backup, and damaged source data available',
  );
  await cdp.evaluate(`Object.defineProperty(Storage.prototype, 'setItem', window.originalStorageSetItemDescriptor);
    delete window.originalStorageSetItemDescriptor;`);
  await clickElement(cdp, '[data-testid="button-confirm-startup-backup"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')`),
    'the valid file recovery',
  );
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'))?.name === 'Wiederhergestelltes Turnier'`),
    'the restored backup to be saved',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyMigration,
    'restoring a valid backup must leave the malformed legacy save unchanged',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="button-add-empty-pair"]') !== null`),
    true,
    'the restored tournament should leave the participant workspace usable',
  );
  await cdp.evaluate('window.beforeRecoveryReload = true');
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`!window.beforeRecoveryReload
      && document.querySelector('[data-testid="button-add-empty-pair"]') !== null`),
    'the reloaded workspace after restoring a downloaded backup',
  );
  assert.equal(
    await cdp.evaluate(`(() => {
      const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
      return !document.querySelector('[data-testid="alert-unreadable-tournament"]')
        && JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'))?.name === 'Wiederhergestelltes Turnier'
        && index?.activeId === 'tournament-1'
        && index.workspaces?.some((workspace) => workspace.id === index.activeId && workspace.name === 'Wiederhergestelltes Turnier')
        && document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Wiederhergestelltes Turnier'
        && localStorage.getItem('tt-turnier-state-v1') === ${JSON.stringify(failedLegacyMigration)};
    })()`),
    true,
    'a downloaded backup must reload with its workspace index while preserving the malformed legacy save',
  );

  const failedLegacyRecoveryCopy = '{malformed legacy data before recovery-copy restore';
  await cdp.evaluate(`localStorage.removeItem('tt-turnier-workspaces-v1');
    localStorage.removeItem('tt-turnier-tournament-v1-pair-editor-test');
    localStorage.removeItem('tt-turnier-tournament-v1-tournament-1');
    localStorage.removeItem('tt-turnier-state-v2');
    localStorage.setItem('tt-turnier-state-v1', ${JSON.stringify(failedLegacyRecoveryCopy)});
    localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(recoveryBackup())});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-load-startup-recovery"]') !== null`),
    'the recovery-copy option for a malformed legacy save',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyRecoveryCopy,
    'the malformed legacy save must remain unchanged while automatic recovery is awaiting a choice',
  );
  await clickElement(cdp, '[data-testid="button-load-startup-recovery"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'))?.name === 'Wiederhergestelltes Turnier'`),
    'the automatic recovery copy to load and save',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="button-add-empty-pair"]') !== null`),
    true,
    'the automatically recovered tournament should leave the participant workspace usable',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v1')`),
    failedLegacyRecoveryCopy,
    'loading an automatic recovery copy must leave the malformed legacy save unchanged',
  );
  await cdp.evaluate('window.beforeRecoveryReload = true');
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`!window.beforeRecoveryReload
      && document.querySelector('[data-testid="button-add-empty-pair"]') !== null`),
    'the reloaded workspace after restoring an automatic recovery copy',
  );
  assert.equal(
    await cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'))?.name === 'Wiederhergestelltes Turnier'
      && (() => {
        const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
        return index?.activeId === 'tournament-1'
          && index.workspaces?.some((workspace) => workspace.id === index.activeId && workspace.name === 'Wiederhergestelltes Turnier');
      })()
      && document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Wiederhergestelltes Turnier'
      && localStorage.getItem('tt-turnier-state-v1') === ${JSON.stringify(failedLegacyRecoveryCopy)}`),
    true,
    'an automatic recovery copy must reload with its workspace index while preserving the malformed legacy save',
  );

  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'pair-editor-test',
    workspaces: [{ id: 'pair-editor-test', name: 'Pair editor test' }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-pair-editor-test', localStorage.getItem('tt-turnier-tournament-v1-tournament-1'));
    localStorage.removeItem('tt-turnier-tournament-v1-tournament-1');`);

  const damagedWorkspaceIndex = '{damaged workspace index';
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(damagedWorkspaceIndex)});
    localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(recoveryBackup())});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`),
    'the unreadable-data warning for a damaged workspace index',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-workspaces-v1')`),
    damagedWorkspaceIndex,
    'the damaged workspace index must remain unchanged while recovery is awaiting a choice',
  );
  await uploadStartupBackup(recoveryBackup(), 'restored-workspace.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-confirm-startup-backup"]') !== null`),
    'the workspace recovery file preview',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-workspaces-v1')`),
    damagedWorkspaceIndex,
    'reviewing a valid backup must leave the damaged workspace index unchanged until restoration is confirmed',
  );
  await clickElement(cdp, '[data-testid="button-confirm-startup-backup"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && (() => {
        const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
        return index?.activeId === 'tournament-1'
          && index.workspaces?.some((workspace) => workspace.id === index.activeId)
          && JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'))?.name === 'Wiederhergestelltes Turnier';
      })()`),
    'the backup to restore the tournament and rebuild a usable workspace index',
  );
  await cdp.evaluate('window.beforeRecoveryReload = true');
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`!window.beforeRecoveryReload
      && document.querySelector('[data-testid="button-add-empty-pair"]') !== null`),
    'the reloaded workspace after restoring a selected backup',
  );
  assert.equal(
    await cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'))?.name === 'Wiederhergestelltes Turnier'
      && document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Wiederhergestelltes Turnier'`),
    true,
    'the tournament restored from a selected backup should remain available after reload',
  );
  const orphanedTournamentOne = JSON.stringify({
    name: 'Verstecktes Frühlings-Turnier',
    date: '2026-04-12',
    venue: 'Halle Süd',
    tableCount: 6,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [{ id: 'orphan-one-player', name: 'Frühlingsspieler', category: 'men', groupId: '' }],
    pairs: [],
    groups: [],
    matches: [],
    qualifiedIds: [],
  });
  const orphanedTournamentTwo = JSON.stringify({
    name: 'Verstecktes Herbst-Turnier',
    date: '2026-10-18',
    venue: 'Halle West',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [{ id: 'orphan-two-player', name: 'Herbstspieler', category: 'women', groupId: '' }],
    pairs: [],
    groups: [],
    matches: [],
    qualifiedIds: [],
  });
  const invalidOrphanedData = '{"players":"not a list","groups":[],"matches":[]}';
  const unrelatedBrowserData = '{"keep":"unchanged"}';
  await cdp.evaluate(`for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith('tt-turnier-tournament-v1-')) localStorage.removeItem(key);
    }
    localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(damagedWorkspaceIndex)});
    localStorage.setItem('tt-turnier-tournament-v1-orphan-one', ${JSON.stringify(orphanedTournamentOne)});
    localStorage.setItem('tt-turnier-tournament-v1-orphan-two', ${JSON.stringify(orphanedTournamentTwo)});
    localStorage.setItem('tt-turnier-tournament-v1-invalid-orphan', ${JSON.stringify(invalidOrphanedData)});
    localStorage.setItem('unrelated-browser-setting', ${JSON.stringify(unrelatedBrowserData)});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="startup-recoverable-tournaments"]') !== null
      && document.querySelectorAll('[data-testid^="startup-recoverable-tournament-"]:not([data-testid="startup-recoverable-tournament-list"])').length === 2`),
    'valid hidden tournaments to appear in the damaged-list recovery dialog',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-workspaces-v1') === ${JSON.stringify(damagedWorkspaceIndex)}
      && document.querySelector('[data-testid="startup-recoverable-tournaments"]').textContent.includes('Verstecktes Frühlings-Turnier')
      && document.querySelector('[data-testid="startup-recoverable-tournaments"]').textContent.includes('Verstecktes Herbst-Turnier')
      && !document.querySelector('[data-testid="startup-recoverable-tournaments"]').textContent.includes('invalid-orphan')`),
    true,
    'recovery must preview valid saved records without changing the damaged list or showing invalid key data',
  );
  await cdp.evaluate(`window.originalOrphanRecoverySetItem = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    Object.defineProperty(Storage.prototype, 'setItem', {
      configurable: true,
      writable: true,
      value(key, value) {
        if (key === 'tt-turnier-workspaces-v1') throw new DOMException('Storage is full', 'QuotaExceededError');
        return window.originalOrphanRecoverySetItem.value.call(this, key, value);
      },
    });
    true;`);
  await clickElement(cdp, '[data-testid="button-restore-orphaned-tournaments"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]')?.textContent.includes('nicht sicher wiederhergestellt')`),
    'the hidden-tournament recovery save failure',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-workspaces-v1') === ${JSON.stringify(damagedWorkspaceIndex)}
      && localStorage.getItem('tt-turnier-tournament-v1-orphan-one') === ${JSON.stringify(orphanedTournamentOne)}
      && localStorage.getItem('tt-turnier-tournament-v1-orphan-two') === ${JSON.stringify(orphanedTournamentTwo)}
      && !Object.keys(localStorage).some((key) => key.startsWith('tt-turnier-tournament-v1-tournament-recovered-'))`),
    true,
    'a failed index write must roll back recovery copies while preserving the damaged list and original tournaments',
  );
  await cdp.evaluate(`Object.defineProperty(Storage.prototype, 'setItem', window.originalOrphanRecoverySetItem);
    delete window.originalOrphanRecoverySetItem;
    true;`);
  await clickElement(cdp, '[data-testid="button-restore-orphaned-tournaments"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && (() => {
        const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
        return index?.workspaces?.length === 2
          && index.workspaces.some((workspace) => workspace.name === 'Verstecktes Frühlings-Turnier')
          && index.workspaces.some((workspace) => workspace.name === 'Verstecktes Herbst-Turnier');
      })()`),
    'all valid hidden tournaments to be added to the repaired workspace list',
  );
  assert.equal(
    await cdp.evaluate(`(() => {
      const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
      const restored = index.workspaces.map((workspace) => localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(workspace.id)));
      return restored.includes(${JSON.stringify(orphanedTournamentOne)})
        && restored.includes(${JSON.stringify(orphanedTournamentTwo)})
        && localStorage.getItem('tt-turnier-tournament-v1-orphan-one') === ${JSON.stringify(orphanedTournamentOne)}
        && localStorage.getItem('tt-turnier-tournament-v1-orphan-two') === ${JSON.stringify(orphanedTournamentTwo)}
        && localStorage.getItem('tt-turnier-tournament-v1-invalid-orphan') === ${JSON.stringify(invalidOrphanedData)}
        && localStorage.getItem('unrelated-browser-setting') === ${JSON.stringify(unrelatedBrowserData)}
        && !index.workspaces.some((workspace) => workspace.id === 'orphan-one' || workspace.id === 'orphan-two');
    })()`),
    true,
    'restoration must copy every valid tournament to fresh IDs and leave source, invalid, and unrelated storage unchanged',
  );
  await cdp.evaluate('window.beforeRecoveryReload = true');
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`!window.beforeRecoveryReload
      && document.querySelector('[data-testid="select-active-tournament"]')?.options.length === 2`),
    'the recovered tournaments to remain available after reload',
  );
  await cdp.evaluate(`localStorage.removeItem('tt-turnier-tournament-v1-orphan-one');
    localStorage.removeItem('tt-turnier-tournament-v1-orphan-two');
    localStorage.removeItem('tt-turnier-tournament-v1-invalid-orphan');
    localStorage.removeItem('unrelated-browser-setting');`);
  const originalHiddenTournament = JSON.stringify({
    name: 'Ursprünglich gespeichertes Turnier',
    date: '2026-11-14',
    venue: 'Alte Halle',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [{ id: 'original-player', name: 'Originalspieler', category: 'men', groupId: '' }],
    pairs: [],
    groups: [],
    matches: [],
    qualifiedIds: [],
  });
  await cdp.evaluate(`localStorage.setItem('tt-turnier-tournament-v1-tournament-1', ${JSON.stringify(originalHiddenTournament)});
    localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(damagedWorkspaceIndex)});
    localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(recoveryBackup())});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-load-startup-recovery"]') !== null`),
    'the saved recovery-copy option for a damaged workspace index',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-workspaces-v1')`),
    damagedWorkspaceIndex,
    'the damaged workspace index must remain unchanged while the saved recovery copy is awaiting a choice',
  );
  await cdp.evaluate(`window.originalRecoverySetItemDescriptor = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    Object.defineProperty(Storage.prototype, 'setItem', {
      configurable: true,
      writable: true,
      value(key, value) {
        if (key === 'tt-turnier-workspaces-v1') throw new DOMException('Storage is full', 'QuotaExceededError');
        return window.originalRecoverySetItemDescriptor.value.call(this, key, value);
      },
    });
    true;`);
  await clickElement(cdp, '[data-testid="button-load-startup-recovery"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]')?.textContent.includes('nicht gespeichert')`),
    'the recovery-copy save failure for a damaged workspace index',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-load-startup-recovery"]') !== null
      && localStorage.getItem('tt-turnier-workspaces-v1') === ${JSON.stringify(damagedWorkspaceIndex)}
      && localStorage.getItem('tt-turnier-tournament-v1-tournament-1') === ${JSON.stringify(originalHiddenTournament)}`),
    true,
    'a failed recovery-copy save must keep the dialog, damaged index, and hidden tournament unchanged',
  );
  await cdp.evaluate(`Object.defineProperty(Storage.prototype, 'setItem', window.originalRecoverySetItemDescriptor);
    delete window.originalRecoverySetItemDescriptor;
    true;`);
  await clickElement(cdp, '[data-testid="button-load-startup-recovery"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && (() => {
        const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
        return index?.activeId !== 'tournament-1'
          && index.workspaces?.some((workspace) => workspace.id === index.activeId)
          && JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(index.activeId)))?.name === 'Wiederhergestelltes Turnier';
      })()`),
    'the saved recovery copy to restore the tournament and rebuild the workspace index',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-workspaces-v1') === ${JSON.stringify(damagedWorkspaceIndex)}`),
    false,
    'choosing the saved recovery copy must replace the damaged workspace index',
  );
  await cdp.evaluate('window.beforeRecoveryReload = true');
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`!window.beforeRecoveryReload
      && document.querySelector('[data-testid="button-add-empty-pair"]') !== null`),
    'the reloaded workspace after restoring the saved recovery copy',
  );
  assert.equal(
    await cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && (() => {
        const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
        return JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(index.activeId)))?.name === 'Wiederhergestelltes Turnier'
          && localStorage.getItem('tt-turnier-tournament-v1-tournament-1') === ${JSON.stringify(originalHiddenTournament)};
      })()
      && document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Wiederhergestelltes Turnier'`),
    true,
    'the tournament restored from the saved recovery copy should remain available after reload',
  );
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(damagedWorkspaceIndex)});
    localStorage.removeItem('tt-turnier-recovery-v1');
    localStorage.setItem('tt-turnier-tournament-v1-tournament-1', ${JSON.stringify(originalHiddenTournament)});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-continue-blank"]') !== null`),
    'the blank-tournament option for a damaged workspace index without a recovery copy',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-workspaces-v1')`),
    damagedWorkspaceIndex,
    'the damaged workspace index must remain unchanged until the blank-tournament choice',
  );
  await cdp.evaluate(`window.originalRecoverySetItemDescriptor = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    Object.defineProperty(Storage.prototype, 'setItem', {
      configurable: true,
      writable: true,
      value(key, value) {
        if (key === 'tt-turnier-workspaces-v1') throw new DOMException('Storage is full', 'QuotaExceededError');
        return window.originalRecoverySetItemDescriptor.value.call(this, key, value);
      },
    });
    true;`);
  await clickElement(cdp, '[data-testid="button-continue-blank"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]')?.textContent.includes('leere Turnier konnte nicht gespeichert werden')`),
    'the blank save failure for a damaged workspace index',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-continue-blank"]') !== null
      && localStorage.getItem('tt-turnier-workspaces-v1') === ${JSON.stringify(damagedWorkspaceIndex)}
      && localStorage.getItem('tt-turnier-tournament-v1-tournament-1') === ${JSON.stringify(originalHiddenTournament)}`),
    true,
    'a failed blank save must keep the dialog, damaged index, and hidden tournament unchanged',
  );
  await cdp.evaluate(`Object.defineProperty(Storage.prototype, 'setItem', window.originalRecoverySetItemDescriptor);
    delete window.originalRecoverySetItemDescriptor;
    true;`);
  await clickElement(cdp, '[data-testid="button-continue-blank"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && (() => {
        const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
        const tournament = index && JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(index.activeId)));
        return Array.isArray(index?.workspaces)
          && index.workspaces.some((workspace) => workspace.id === index.activeId)
          && tournament?.players?.length === 0
          && tournament?.pairs?.length === 0
          && tournament?.groups?.length === 0
          && tournament?.matches?.length === 0
          && tournament?.qualifiedIds?.length === 0;
      })()`),
    'the blank choice to create an empty tournament and a valid workspace index',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-tournament-1') === ${JSON.stringify(originalHiddenTournament)}`),
    true,
    'repairing a damaged index with a blank workspace must preserve the hidden tournament',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="button-add-empty-pair"]') !== null`),
    true,
    'the repaired blank workspace should remain usable for adding participants',
  );
  await clickElement(cdp, '[data-testid="button-add-empty-pair"]');
  await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', 'Rudi Lang\tMia Kurz');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')
      && (() => {
        const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
        return JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(index.activeId)))?.pairs.length === 1;
      })()`),
    'the repaired blank workspace to save a new pair',
  );
  const repairedBlankRaw = await cdp.evaluate(`(() => {
    const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
    return localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(index.activeId));
  })()`);
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'pair-editor-test',
    workspaces: [{ id: 'pair-editor-test', name: 'Pair editor test' }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-pair-editor-test', ${JSON.stringify(repairedBlankRaw)});
    localStorage.removeItem('tt-turnier-tournament-v1-tournament-1');`);

  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(tournamentWithDuplicatePlayer()))})`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Original')`),
    'the seeded duplicate roster',
  );
  const longNames = {
    m1: 'MaximilianMustermannMitEinemSehrLangenNamenAusStraubing',
    w1: 'MiaMitEinemAussergewoehnlichLangenSpielerinnennamen',
    m2: 'MoritzMitEinemSehrLangenSpielernamenAusPassau',
    w2: 'WandaMitEinemAussergewoehnlichLangenSpielerinnennamen',
  };
  await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const names = ${JSON.stringify(longNames)};
    tournament.players.forEach((player) => {
      if (names[player.id]) player.name = names[player.id];
    });
    tournament.pairs.push({ id: 'pair-3', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: '' });
    localStorage.setItem('tt-turnier-state-v2', JSON.stringify(tournament));
  })()`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-3"]')?.textContent.includes(${JSON.stringify(longNames.w2)})`),
    'the third pair in the conflict test',
  );
  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="button-generate-groups"]') !== null`), 'the schedule creation screen');
  await clickElement(cdp, '[data-testid="button-generate-groups"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-close-roster-conflict"]') !== null`),
    'the multiple-conflict warning',
  );
  const displayedConflicts = await cdp.evaluate(`[
    ...document.querySelectorAll('[data-testid="roster-conflict-list"] > li')
  ].map((item) => ({
    player: item.querySelector(':scope > strong').textContent,
    pairs: [...item.querySelectorAll(':scope > ul > li')].map((pair) => {
      const description = pair.cloneNode(true);
      description.querySelector('button')?.remove();
      return description.textContent.trim();
    }),
  }))`);
  assert.deepEqual(displayedConflicts, [
    {
      player: longNames.m1,
      pairs: [`Paar 1: ${longNames.w1} + ${longNames.m1}`, `Paar 2: ${longNames.w2} + ${longNames.m1}`],
    },
    {
      player: longNames.w2,
      pairs: [`Paar 2: ${longNames.w2} + ${longNames.m1}`, `Paar 3: ${longNames.w2} + ${longNames.m2}`],
    },
  ], 'the warning should name each duplicated player and every affected pair');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 740,
    deviceScaleFactor: 1,
    mobile: true,
  });
  const narrowConflictLayout = await cdp.evaluate(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const list = document.querySelector('[data-testid="roster-conflict-list"]');
    const overflowCandidates = [dialog, list, ...list.querySelectorAll('li')].map((element) => ({
      tag: element.tagName,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    const editButtons = [...list.querySelectorAll('button')].map((button) => {
      const rect = button.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width };
    });
    dialog.scrollTop = dialog.scrollHeight;
    const warningActions = [...dialog.querySelectorAll('[data-testid="button-close-roster-conflict"], [data-testid="link-fix-roster-conflict"]')]
      .map((button) => {
        const rect = button.getBoundingClientRect();
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
      });
    return {
      viewportWidth: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      dialog: {
        left: dialog.getBoundingClientRect().left,
        right: dialog.getBoundingClientRect().right,
        clientWidth: dialog.clientWidth,
        scrollWidth: dialog.scrollWidth,
      },
      overflowCandidates,
      editButtons,
      warningActions,
    };
  })()`);
  assert.equal(narrowConflictLayout.viewportWidth, 360, 'the warning should be checked at a phone-sized viewport');
  assert.ok(
    narrowConflictLayout.documentScrollWidth <= narrowConflictLayout.viewportWidth,
    `the page should not scroll horizontally on a phone: ${JSON.stringify(narrowConflictLayout)}`,
  );
  assert.ok(
    narrowConflictLayout.overflowCandidates.every(({ scrollWidth, clientWidth }) => scrollWidth <= clientWidth + 1),
    `long conflict details should wrap inside the dialog: ${JSON.stringify(narrowConflictLayout.overflowCandidates)}`,
  );
  assert.equal(narrowConflictLayout.editButtons.length, 4, 'every affected pair should keep its edit action');
  assert.ok(
    narrowConflictLayout.editButtons.every(({ left, right, width }) => width > 0 && left >= 0 && right <= narrowConflictLayout.viewportWidth),
    `pair edit actions should remain within the phone viewport: ${JSON.stringify(narrowConflictLayout.editButtons)}`,
  );
  assert.equal(narrowConflictLayout.warningActions.length, 2, 'both warning actions should remain available');
  assert.ok(
    narrowConflictLayout.warningActions.every(({ left, right, top, bottom, width }) => width > 0
      && left >= 0
      && right <= narrowConflictLayout.viewportWidth
      && top >= 0
      && bottom <= 740),
    `the warning actions should be reachable within the dialog on a phone: ${JSON.stringify(narrowConflictLayout.warningActions)}`,
  );
  for (const [pairId, names] of [
    ['pair-1', [longNames.m1, longNames.w1]],
    ['pair-2', [longNames.m1, longNames.w2]],
    ['pair-3', [longNames.m2, longNames.w2]],
  ]) {
    await clickElement(cdp, `[data-testid="button-edit-conflict-pair-${pairId}"]`);
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]')?.value === ${JSON.stringify(names[0])}
        && document.querySelector('[data-testid="input-pair-woman"]')?.value === ${JSON.stringify(names[1])}`),
      `the editor for ${pairId} to open with the affected pair`,
    );
    await clickElement(cdp, '[data-testid="button-cancel-pair"]');
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="button-close-roster-conflict"]') !== null`),
      'the conflict warning to return after closing the pair editor',
    );
    const returnedConflicts = await cdp.evaluate(`[
      ...document.querySelectorAll('[data-testid="roster-conflict-list"] > li')
    ].map((item) => ({
      player: item.querySelector(':scope > strong').textContent,
      pairs: [...item.querySelectorAll(':scope > ul > li')].map((pair) => {
        const description = pair.cloneNode(true);
        description.querySelector('button')?.remove();
        return description.textContent.trim();
      }),
    }))`);
    assert.deepEqual(returnedConflicts, displayedConflicts, 'closing the pair editor should preserve the full warning context');
  }

  await clickElement(cdp, '[data-testid="button-close-roster-conflict"]');
  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(tournamentWithDuplicatePlayer()))})`);
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Original')`),
    'the original duplicate roster after conflict details are checked',
  );
  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`), 'the bulk pair editor');
  const rosterBeforeMalformedPaste = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
      .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
    return { tournament, visiblePairs };
  })()`);

  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(cdp, 'Neue Herren;Neue Damen\nUnvollständig;;Spielerin');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes('Zeile 2: genau zwei Namen mit Semikolon, | oder Tab trennen.')`),
    'the missing-name warning',
  );
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`), 'the dialog should stay open after a missing name');
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'a valid row followed by a missing-name row must leave saved and visible pairs unchanged',
  );

  await setRawTextareaValue(
    cdp,
    '[data-testid="input-pair-list"]',
    'Tab-Zeile\tTab-Spielerin\nUnvollständig\t\tSpielerin',
  );
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes('Zeile 2: genau zwei Namen mit Semikolon, | oder Tab trennen.')`),
    'the malformed spreadsheet-row warning',
  );
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the dialog should stay open after a malformed spreadsheet row',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'valid and malformed spreadsheet rows together must leave saved and visible pairs unchanged',
  );

  for (const { lineEnding, label } of [
    { lineEnding: '\r\n', label: 'CRLF' },
    { lineEnding: '\r', label: 'standalone CR' },
  ]) {
    await setRawTextareaValue(
      cdp,
      '[data-testid="input-pair-list"]',
      `Neue Herren;Neue Damen${lineEnding}${lineEnding}Unvollständig;;Spielerin`,
    );
    await clickElement(cdp, '[data-testid="button-save-pair"]');
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes('Zeile 3: genau zwei Namen mit Semikolon, | oder Tab trennen.')`),
      `the original row 3 warning for ${label} line endings`,
    );
    assert.ok(
      await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
      `the dialog should stay open after an invalid row with ${label} line endings`,
    );
    assert.deepEqual(
      await cdp.evaluate(`(() => {
        const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
        const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
          .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
        return { tournament, visiblePairs };
      })()`),
      rosterBeforeMalformedPaste,
      `invalid pasted rows with ${label} line endings must leave saved and visible pairs unchanged`,
    );
  }

  for (const { pastedText, expectedRow, label } of [
    {
      pastedText: '\n\nUnvollständig;;Spielerin',
      expectedRow: 3,
      label: 'leading blank rows',
    },
    {
      pastedText: 'Erste;Paar\r\n\rZweite;Paar\rUnvollständig;;Spielerin',
      expectedRow: 4,
      label: 'mixed CRLF and standalone CR separators',
    },
  ]) {
    await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', pastedText);
    await clickElement(cdp, '[data-testid="button-save-pair"]');
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes(${JSON.stringify(`Zeile ${expectedRow}: genau zwei Namen mit Semikolon, | oder Tab trennen.`)})`),
      `the original row ${expectedRow} warning for ${label}`,
    );
    assert.deepEqual(
      await cdp.evaluate(`(() => {
        const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
        const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
          .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
        return { tournament, visiblePairs };
      })()`),
      rosterBeforeMalformedPaste,
      `an invalid row after ${label} must leave saved and visible pairs unchanged`,
    );
  }

  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(cdp, 'Neue Herren;Neue Damen\n\n\nNur Leerzeichen;   ');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes('Zeile 4: genau zwei Namen')`),
    'the whitespace-only name warning',
  );
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`), 'the dialog should stay open after a whitespace-only name');
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'a whitespace-only pasted name must leave saved and visible pair assignments unchanged',
  );

  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(cdp, 'Neue Herren;Neue Damen\nGültig;Gültig\nZu viele;Felder;Hier');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes('Zeile 3: genau zwei Namen')`),
    'the extra-field warning',
  );
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`), 'the dialog should stay open after extra fields');
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'an extra pasted field must leave saved and visible pairs unchanged',
  );

  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(cdp, '  Einmalig  ;Spielerin A\n eInMaLiG ;Spielerin B');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes('Name bereits vorhanden: eInMaLiG (Zeilen 1 und 2)')`),
    'the repeated bulk-name warning',
  );
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`), 'the dialog should stay open after a repeated name');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]')?.value`),
    '  Einmalig  ;Spielerin A\n eInMaLiG ;Spielerin B',
    'the pasted text should remain available to correct after the warning',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'case-insensitive repeated names with surrounding whitespace must not change saved or visible pairs',
  );

  const multipleDuplicatePaste = [
    'Erste Herren;Alpha Name',
    'Beta Name;Zweite Damen',
    ' alpha name ;Dritte Damen',
    'Vierte Herren;BETA NAME',
  ].join('\n');
  await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', multipleDuplicatePaste);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes('Namen bereits vorhanden: alpha name (Zeilen 1 und 3); BETA NAME (Zeilen 2 und 4)')`),
    'all distinct repeated names and their original rows to appear in one warning',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'a paste with multiple distinct duplicates must leave saved and visible pairs unchanged',
  );

  await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', 'Einmalig; eInMaLiG');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes('Name bereits vorhanden: eInMaLiG (Zeile 1)')`),
    'a duplicate between both names on one pasted row to identify that row',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'equivalent names in one row must leave saved and visible pairs unchanged',
  );

  await setRawTextareaValue(
    cdp,
    '[data-testid="input-pair-list"]',
    'Erste Herren;Alpha Name\nBeta Name;Zweite Damen\nGamma Herren;Dritte Damen\nVierte Herren;BETA NAME',
  );
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes('Name bereits vorhanden: BETA NAME (Zeilen 2 und 4)')`),
    'the remaining duplicate to block saving after only one repeated name is corrected',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'correcting only one duplicate must not save any of the pasted pairs',
  );

  const composedAccentedName = 'José Beispiel';
  const decomposedAccentedName = 'Jose\u0301 Beispiel';
  const accentedDuplicateWarning = `Name bereits vorhanden: ${decomposedAccentedName}`;
  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(
    cdp,
    `${composedAccentedName};Partner Eins\n${decomposedAccentedName};Partner Zwei`,
  );
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes(${JSON.stringify(accentedDuplicateWarning)})`),
    'the composed and decomposed accented-name warning',
  );
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`), 'the dialog should stay open after an accented duplicate name');
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'composed and decomposed accented names must leave saved and visible pairs unchanged',
  );

  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(cdp, 'Neuer Spieler;Neue Spielerin\n\nMax Original;Weitere Spielerin');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes('Name bereits vorhanden: Max Original (Zeile 3) (bereits registriert als: Max Original)')`),
    'the warning for a pasted name already in the roster',
  );
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`), 'the dialog should stay open when a pasted name is already registered');
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
      return { tournament, visiblePairs };
    })()`),
    rosterBeforeMalformedPaste,
    'a pasted name already in the roster must leave saved tournament and visible pair data unchanged',
  );

  await clickElement(cdp, '[data-testid="button-cancel-pair"]');
  await waitFor(() => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`), 'the bulk pair editor to close');

  await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    tournament.players.push({
      id: 'legacy-duplicate-mia',
      name: 'Mia Original',
      category: 'women',
      groupId: '',
    });
    localStorage.setItem('tt-turnier-state-v2', JSON.stringify(tournament));
  })()`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Original')
      && document.querySelector('[data-testid="button-edit-pair-pair-2"]') !== null`),
    'the legacy roster with a second normalized name match',
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`), 'the pair editor before cancelling');
  await clickElement(cdp, 'label[for="input-pair-woman"]');
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Marek Verworfen');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]').value`), 'Marek Verworfen');
  await clickElement(cdp, '[data-testid="button-cancel-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-man"]')`),
    'the pair editor to close after cancelling',
  );

  const cancelledEdit = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const pair = tournament.pairs.find((item) => item.id === 'pair-2');
    const playerNames = Object.fromEntries(tournament.players.map((player) => [player.id, player.name]));
    return {
      row: document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent,
      pair,
      playerNames,
      stored: localStorage.getItem('tt-turnier-state-v2'),
    };
  })()`);
  assert.match(cancelledEdit.row, /Max Original/);
  assert.match(cancelledEdit.row, /Wanda Original/);
  assert.doesNotMatch(cancelledEdit.row, /Marek Verworfen/);
  assert.equal(cancelledEdit.pair.menPlayerId, 'm1');
  assert.equal(cancelledEdit.pair.womenPlayerId, 'w2');
  assert.equal(cancelledEdit.playerNames[cancelledEdit.pair.menPlayerId], 'Max Original');
  assert.equal(cancelledEdit.playerNames[cancelledEdit.pair.womenPlayerId], 'Wanda Original');
  assert.doesNotMatch(cancelledEdit.stored, /Marek Verworfen/);

  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`), 'the pair editor');
  await clickElement(cdp, 'label[for="input-pair-woman"]');
  assert.equal(await cdp.evaluate(`document.activeElement?.id`), 'input-pair-woman');
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  const rosterBeforeDuplicateAttempt = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
      .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
    return { tournament, visiblePairs };
  })()`);
  await replaceFocusedText(cdp, '  mIa OrIgInAl  ');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]').value`), '  mIa OrIgInAl  ');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes('Name bereits vorhanden: mIa OrIgInAl (bereits registriert als: Mia Original, Mia Original)')`),
    'the duplicate-name warning',
  );
  const duplicateContext = await cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent`);
  assert.match(duplicateContext, /Datensatz 1: Damenfeld-Spielerin · Paar 1 mit Max Original/);
  assert.match(duplicateContext, /Datensatz 2: Damenfeld-Spielerin · nicht mit einem Paar verknüpft/);
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`), 'the pair editor should stay open');
  const rejectedDuplicate = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const visiblePairs = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
      .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
    return { tournament, visiblePairs };
  })()`);
  assert.deepEqual(
    rejectedDuplicate,
    rosterBeforeDuplicateAttempt,
    'a rejected duplicate edit must leave the saved tournament and visible pair assignments unchanged',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Marek Verworfen');
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes('Name bereits vorhanden: mIa OrIgInAl')`),
    'the duplicate context should stay visible while the rejected name is being corrected',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]').value`),
    'Marek Verworfen',
    'the organizer should be able to replace the rejected name while the warning remains visible',
  );
  await clickElement(cdp, '[data-testid="button-dismiss-duplicate-warning"]');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')`), null);
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'mIa OrIgInAl');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]') !== null`),
    'the duplicate warning to return for the correction check',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Wanda Original');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="similar-name-warning"]')?.textContent.includes('„Max Original“ ähnelt „Mia Original“')`),
    'the similar-name confirmation for the corrected pair edit',
  );
  await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') === null`),
    'the corrected pair edit to save and close',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')`),
    null,
    'saving a corrected name should clear the duplicate warning',
  );

  await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    tournament.players = tournament.players.filter((player) => player.id !== 'legacy-duplicate-mia');
    localStorage.setItem('tt-turnier-state-v2', JSON.stringify(tournament));
  })()`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Original')
      && document.querySelector('[data-testid="button-edit-pair-pair-2"]') !== null`),
    'the roster after removing its test-only legacy duplicate',
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`), 'the pair editor after restoring the normal roster');

  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Wanda Original');
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Marek Neu');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]').value`), 'Marek Neu');
  await clickElement(cdp, '[data-testid="input-pair-club"]');
  await replaceFocusedText(cdp, 'DJK Beispiel e.V.');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-club"]').value`), 'DJK Beispiel e.V.');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-man"]')`),
    'the pair editor to close after saving',
  );
  await waitFor(
    () => cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')?.includes('Marek Neu')`),
    'the repaired roster to be saved',
  );

  const result = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const rows = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
      .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent]));
    const playerIds = new Set(tournament.players.map((player) => player.id));
    const assignedIds = tournament.pairs.flatMap((pair) => [pair.menPlayerId, pair.womenPlayerId]);
    return {
      rows,
      pairIds: tournament.pairs.map((pair) => pair.id),
      pair1: tournament.pairs.find((pair) => pair.id === 'pair-1'),
      pair2: tournament.pairs.find((pair) => pair.id === 'pair-2'),
      playerNames: Object.fromEntries(tournament.players.map((player) => [player.id, player.name])),
      playerClubs: Object.fromEntries(tournament.players.map((player) => [player.id, player.club])),
      hasDuplicateAssignments: new Set(assignedIds).size !== assignedIds.length,
      missingPlayerIds: assignedIds.filter((id) => !playerIds.has(id)),
    };
  })()`);

  assert.match(result.rows['pair-1'], /Max Original/);
  assert.match(result.rows['pair-1'], /Mia Original/);
  assert.match(result.rows['pair-2'], /Marek Neu/);
  assert.match(result.rows['pair-2'], /Wanda Original/);
  assert.match(result.rows['pair-2'], /DJK Beispiel e\.V\./);
  assert.deepEqual(result.pairIds, ['pair-1', 'pair-2']);
  assert.equal(result.pair2.id, 'pair-2');
  assert.equal(result.pair2.womenPlayerId, 'w2');
  assert.equal(result.playerNames[result.pair1.menPlayerId], 'Max Original');
  assert.equal(result.playerNames[result.pair2.menPlayerId], 'Marek Neu');
  assert.equal(result.playerNames[result.pair2.womenPlayerId], 'Wanda Original');
  assert.equal(result.playerClubs[result.pair2.menPlayerId], 'DJK Beispiel e.V.');
  assert.equal(result.playerClubs[result.pair2.womenPlayerId], 'DJK Beispiel e.V.');
  assert.equal(result.playerClubs[result.pair1.menPlayerId], 'DJK Beispiel');
  assert.equal(result.playerClubs[result.pair1.womenPlayerId], 'TTC Nord');
  assert.equal(result.hasDuplicateAssignments, false);
  assert.deepEqual(result.missingPlayerIds, []);

  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]')?.textContent.includes('Max Original')
      && document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Marek Neu')`),
    'the edited roster to restore after reload',
  );
  const restoredEdit = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const rows = [...document.querySelectorAll('[data-testid^="row-pair-"]')].map((row) => ({
      id: row.dataset.testid.replace('row-pair-', ''),
      text: row.textContent,
      order: row.querySelector('.rank')?.textContent.trim(),
    }));
    const playersById = new Map(tournament.players.map((player) => [player.id, player]));
    const assignedIds = tournament.pairs.flatMap((pair) => [pair.menPlayerId, pair.womenPlayerId]);
    return {
      rows,
      pairs: tournament.pairs,
      playersById: Object.fromEntries(playersById),
      invalidPlayerIds: assignedIds.filter((id) => !playersById.has(id)),
    };
  })()`);
  assert.deepEqual(
    restoredEdit.rows.map(({ id, order }) => [id, order]),
    [['pair-1', '01'], ['pair-2', '02']],
    'the saved pair IDs and roster order should remain unchanged after reload',
  );
  assert.match(restoredEdit.rows[0].text, /Max Original/);
  assert.match(restoredEdit.rows[0].text, /Mia Original/);
  assert.match(restoredEdit.rows[1].text, /Marek Neu/);
  assert.match(restoredEdit.rows[1].text, /Wanda Original/);
  assert.match(restoredEdit.rows[1].text, /DJK Beispiel e\.V\./);
  assert.equal(restoredEdit.playersById[restoredEdit.pairs[1].menPlayerId].name, 'Marek Neu');
  assert.equal(restoredEdit.playersById[restoredEdit.pairs[1].womenPlayerId].name, 'Wanda Original');
  assert.equal(restoredEdit.playersById[restoredEdit.pairs[1].menPlayerId].club, 'DJK Beispiel e.V.');
  assert.equal(restoredEdit.playersById[restoredEdit.pairs[1].womenPlayerId].club, 'DJK Beispiel e.V.');
  assert.deepEqual(restoredEdit.invalidPlayerIds, [], 'every saved pair should reference an existing player');

  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`), 'the pair editor for a typo warning');
  await clickElement(cdp, 'label[for="input-pair-man"]');
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Moriz Alt');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]').value`), 'Moriz Alt');
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="similar-name-suggestions"]')?.textContent.includes('Moritz Alt')`),
    'the similar existing name should be suggested while the organizer is entering the name',
  );
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Unrelated Person');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="similar-name-suggestions"]') === null`),
    true,
    'changing the entered name should remove an outdated suggestion',
  );
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Moriz Alt');
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="similar-name-suggestions"]')?.textContent.includes('Moritz Alt')`),
    'the suggestion should return when the similar name is entered again',
  );
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  const typoWarningState = await cdp.evaluate(`({
    inputValue: document.querySelector('[data-testid="input-pair-man"]')?.value,
    warning: document.querySelector('[data-testid="similar-name-warning"]')?.textContent,
    savedNames: JSON.parse(localStorage.getItem('tt-turnier-state-v2')).players.map((player) => player.name),
  })`);
  assert.ok(
    typoWarningState.warning?.includes('Möglicher Schreibfehler')
      && typoWarningState.warning.includes('Moritz Alt'),
    `expected a visible likely-typo warning; got ${JSON.stringify(typoWarningState)}`,
  );
  assert.ok(typoWarningState.savedNames.includes('Moritz Alt'));
  assert.ok(!typoWarningState.savedNames.includes('Moriz Alt'), 'the similar name must not be saved before the organizer chooses');
  await clickElement(cdp, '[data-testid="button-review-similar-names"]');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="similar-name-warning"]') === null`),
    true,
    'the organizer should be able to return to the form and review the name',
  );
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="similar-name-warning"]')?.textContent.includes('Moritz Alt')`),
    'the similar-name warning to appear again after another save attempt',
  );
  await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  await waitFor(
    () => cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')?.includes('Moriz Alt')`),
    'the organizer-approved similar name to save',
  );
  assert.ok(
    await cdp.evaluate(`!document.querySelector('[data-testid="input-pair-man"]')`),
    'confirming the typo warning should allow the intentional name',
  );

  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`), 'the bulk pair editor for valid registration');
  const rosterBeforeValidPaste = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    return { pairCount: tournament.pairs.length, playerCount: tournament.players.length };
  })()`);
  await clickElement(cdp, '[data-testid="input-pair-club"]');
  await replaceFocusedText(cdp, '  TTC Test  ');
  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(cdp, '   Nora   Erfolgreich   \t   Nils  Erfolgreich   \r\n\r\n   Olaf  Erfolgreich   |   Olivia   Erfolgreich   ');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
    'the bulk pair editor to close after successful registration',
  );
  await waitFor(
    () => cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')?.includes('Olivia   Erfolgreich')`),
    'the successfully registered pairs to be saved',
  );

  const bulkRegistration = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const playerNames = Object.fromEntries(tournament.players.map((player) => [player.id, player.name]));
    const rows = Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
      .map((row) => {
        const names = row.querySelector('[data-testid="pair-player-names"]');
        return [row.dataset.testid.replace('row-pair-', ''), {
          text: row.textContent,
          displayedNames: names?.innerText,
          preservesWhitespace: names && getComputedStyle(names).whiteSpace === 'pre-wrap',
        }];
      }));
    return {
      pairs: tournament.pairs.map((pair) => ({
        id: pair.id,
        names: [playerNames[pair.menPlayerId], playerNames[pair.womenPlayerId]],
        clubs: tournament.players
          .filter((player) => pair.menPlayerId === player.id || pair.womenPlayerId === player.id)
          .map((player) => player.club),
      })),
      rows,
      playerCount: tournament.players.length,
      toast: document.querySelector('[data-testid="status-toast"]')?.textContent,
    };
  })()`);
  const registeredPairs = bulkRegistration.pairs.slice(rosterBeforeValidPaste.pairCount);
  assert.deepEqual(
    registeredPairs.map((pair) => pair.names),
    [
      ['Nora   Erfolgreich', 'Nils  Erfolgreich'],
      ['Olaf  Erfolgreich', 'Olivia   Erfolgreich'],
    ],
    'every valid pasted row must be saved as a pair with its two players',
  );
  assert.ok(
    registeredPairs.flatMap((pair) => pair.names).every((name) => name === name.trim()),
    'saved player names must not contain surrounding whitespace',
  );
  assert.equal(bulkRegistration.pairs.length, rosterBeforeValidPaste.pairCount + 2);
  assert.equal(bulkRegistration.playerCount, rosterBeforeValidPaste.playerCount + 4);
  for (const pair of registeredPairs) {
    assert.ok(bulkRegistration.rows[pair.id], `pair ${pair.id} should appear in the visible roster`);
    assert.equal(
      bulkRegistration.rows[pair.id].displayedNames,
      `${pair.names[1]}\n${pair.names[0]}`,
      'the visible pair row should preserve internal spaces while trimming surrounding whitespace',
    );
    assert.equal(
      bulkRegistration.rows[pair.id].preservesWhitespace,
      true,
      'the visible pair name should use whitespace-preserving rendering',
    );
    assert.ok(bulkRegistration.rows[pair.id].text.includes('TTC Test'), 'the selected club should appear in every visible pair row');
    assert.deepEqual(pair.clubs, ['TTC Test', 'TTC Test'], 'the selected club should apply to every pasted player');
  }
  assert.match(bulkRegistration.toast, /2 Mixed-Paare hinzugefügt/);

  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'a fresh bulk registration dialog after registering pairs with a club',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-club"]').value`),
    '',
    'a fresh registration dialog must not carry over the previous club',
  );
  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(cdp, 'Paul Ohne Verein; Petra Ohne Verein');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
    'the second bulk registration to close',
  );
  await waitFor(
    () => cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')?.includes('Paul Ohne Verein')`),
    'the second bulk registration to save',
  );
  const blankClubRegistration = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const pair = tournament.pairs.find((candidate) =>
      tournament.players.some((player) => player.id === candidate.menPlayerId && player.name === 'Paul Ohne Verein')
    );
    const playersById = Object.fromEntries(tournament.players.map((player) => [player.id, player]));
    const row = pair && document.querySelector('[data-testid="row-pair-' + pair.id + '"]');
    return {
      clubs: pair ? [playersById[pair.menPlayerId]?.club, playersById[pair.womenPlayerId]?.club] : [],
      displayedClub: row?.querySelectorAll('td')[2]?.textContent,
    };
  })()`);
  assert.deepEqual(
    blankClubRegistration.clubs,
    [null, null],
    'players registered without a club must not inherit the previous club',
  );
  assert.equal(
    blankClubRegistration.displayedClub,
    '—',
    'the roster should show its blank-club marker for the new pair',
  );

  await navigateFresh(cdp, appUrl);
  const registeredPairIds = JSON.stringify(registeredPairs.map((pair) => pair.id));
  await waitFor(
    () => cdp.evaluate(`(() => {
      const pairIds = ${registeredPairIds};
      return pairIds.every((id) => {
        const row = document.querySelector('[data-testid="row-pair-' + id + '"]');
        return row?.textContent.includes('TTC Test');
      });
    })()`),
    'both bulk-registered pairs and their clubs to restore after reload',
  );
  const restoredBulkRegistration = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const playersById = Object.fromEntries(tournament.players.map((player) => [player.id, player]));
    return ${registeredPairIds}.map((id) => {
      const pair = tournament.pairs.find((candidate) => candidate.id === id);
      const row = document.querySelector('[data-testid="row-pair-' + id + '"]');
      const players = pair ? [playersById[pair.menPlayerId], playersById[pair.womenPlayerId]] : [];
      return {
        id,
        names: players.map((player) => player?.name),
        clubs: players.map((player) => player?.club),
        row: row?.textContent,
      };
    });
  })()`);
  assert.deepEqual(
    restoredBulkRegistration.map(({ id, names, clubs }) => ({ id, names, clubs })),
    registeredPairs.map(({ id, names, clubs }) => ({ id, names, clubs })),
    'the saved players and their clubs should remain attached to each bulk-registered pair after reload',
  );
  for (const pair of restoredBulkRegistration) {
    assert.ok(pair.row?.includes('TTC Test'), `pair ${pair.id} should still display its club after reload`);
  }

  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="missing-pair-warning"]')`),
    null,
    'healthy pair rosters should not show a missing-player warning',
  );
  await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    tournament.pairs[0].womenPlayerId = 'missing-roster-player';
    localStorage.setItem('tt-turnier-state-v2', JSON.stringify(tournament));
  })()`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="missing-pair-warning"]')?.textContent.includes('Paar 1')`),
    'the missing-player warning on the pair list',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="missing-pair-warning"]').textContent`),
    /Paar 1: Fehlender Datensatz im Damenfeld \(ID missing-roster-player\)/,
    'the warning should identify the missing player reference and its category',
  );
  await clickElement(cdp, '[data-testid="button-repair-missing-player-pair-1-women"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-restore-missing-player-name"]') !== null`),
    'the missing-player repair form',
  );
  await clickElement(cdp, '[data-testid="input-restore-missing-player-name"]');
  await replaceFocusedText(cdp, 'Wanda Wiederhergestellt');
  await clickElement(cdp, '[data-testid="button-save-restore-missing-player"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="missing-pair-warning"]')`),
    'the missing-player warning to clear after repair',
  );
  const restoredRoster = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.equal(restoredRoster.players.find((player) => player.id === 'missing-roster-player')?.name, 'Wanda Wiederhergestellt');
  assert.equal(restoredRoster.players.find((player) => player.id === 'missing-roster-player')?.category, 'women');
  assert.equal(restoredRoster.pairs[0].womenPlayerId, 'missing-roster-player');
  await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    tournament.pairs[0].womenPlayerId = 'missing-schedule-player';
    localStorage.setItem('tt-turnier-state-v2', JSON.stringify(tournament));
  })()`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-repair-missing-player-pair-1-women"]') !== null`),
    'the roster warning to return for the schedule check',
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]') !== null`),
    'the pair editor to open from the team row',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]').value`),
    '',
    'the missing player name should be visibly empty in the pair editor',
  );
  await clickElement(cdp, '[data-testid="button-cancel-pair"]');
  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-generate-groups"]') !== null`),
    'the schedule creation screen',
  );
  await clickElement(cdp, '[data-testid="button-generate-groups"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-close-roster-conflict"]') !== null`),
    'the missing roster reference warning before schedule generation',
  );
  const missingRosterWarning = await cdp.evaluate(`document.querySelector('[data-testid="button-close-roster-conflict"]').parentElement.parentElement.textContent`);
  assert.match(missingRosterWarning, /missing-schedule-player/);
  assert.match(missingRosterWarning, /Paar 1/);
  assert.deepEqual(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2')).groups`),
    [],
    'schedule generation must not proceed with a missing player record',
  );
  await clickElement(cdp, '[data-testid="button-close-roster-conflict"]');
  await clickElement(cdp, '[data-testid="link-participants"]');
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]') !== null`),
    'the pair editor for repairing a missing player',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]').value`),
    '',
    'the missing player name should be visibly empty for replacement',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Wiebke Repariert');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  const missingPlayerRepairWarning = await cdp.evaluate(
    `document.querySelector('[data-testid="similar-name-warning"]')?.textContent ?? null`,
  );
  if (missingPlayerRepairWarning) {
    await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-woman"]')`),
    `the repaired pair to save${missingPlayerRepairWarning ? ' after confirming its similar-name warning' : ''}`,
  );
  const repairedMissingPlayer = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    const pair = tournament.pairs.find((candidate) => candidate.id === 'pair-1');
    const player = tournament.players.find((candidate) => candidate.id === pair.womenPlayerId);
    return { pair, player, missing: pair.womenPlayerId === 'missing-roster-player' };
  })()`);
  assert.equal(repairedMissingPlayer.missing, false);
  assert.equal(repairedMissingPlayer.player.name, 'Wiebke Repariert');
  assert.equal(repairedMissingPlayer.player.category, 'women');
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]').textContent`),
    /Wiebke Repariert/,
  );

  const existingTournamentRaw = await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`);
  const recoverySavedAt = '2026-11-14T15:30:00.000Z';
  await cdp.evaluate(`localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(JSON.stringify([
    { savedAt: recoverySavedAt, raw: recoveryBackup() },
  ]))})`);
  await clickElement(cdp, '[data-testid="link-settings"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-preview-recovery-0"]') !== null`),
    'the saved recovery history',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="button-download-recovery-0"]') !== null`),
    true,
    'each recovery copy should offer a download action',
  );
  await clickElement(cdp, '[data-testid="button-preview-recovery-0"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the recovery comparison preview',
  );
  const playerDifference = await cdp.evaluate(`document.querySelector('[data-testid="backup-difference-spieler"]').textContent`);
  const tournamentSettings = await cdp.evaluate(`({
    tableCount: document.querySelector('[data-testid="backup-setting-tableCount"]')?.textContent,
    phase: document.querySelector('[data-testid="backup-setting-phase"]')?.textContent,
    unchangedState: document.querySelector('[data-testid="backup-setting-tableCount"]')?.dataset.changed,
    nameState: document.querySelector('[data-testid="backup-setting-name"]')?.dataset.changed,
  })`);
  assert.match(tournamentSettings.tableCount, /Verfügbare Tische.*Unverändert/);
  assert.match(tournamentSettings.phase, /Turnierphase/);
  assert.equal(tournamentSettings.unchangedState, 'false', 'unchanged settings should be labeled as such');
  assert.equal(tournamentSettings.nameState, 'true', 'changed settings should be marked in the preview');
  assert.match(
    playerDifference,
    /Spieler:\s*\d+ → 0/,
    'the preview should show the roster difference before replacement',
  );
  const removedPlayer = JSON.parse(existingTournamentRaw).players[0];
  const removedPair = JSON.parse(existingTournamentRaw).pairs[0];
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-record-spieler-removed-${removedPlayer.id}"]')?.textContent ?? ''`),
    new RegExp(removedPlayer.name),
    'the preview should identify the exact removed player',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-record-paare-removed-${removedPair.id}"]')?.textContent ?? ''`),
    new RegExp(`\\+.*${removedPlayer.name}`),
    'the preview should identify the exact removed pair',
  );
  const originalBackupChangeRecordCount = await cdp.evaluate(
    `document.querySelectorAll('[data-testid^="backup-record-"]').length`,
  );
  await clickElement(cdp, '[data-testid="select-backup-change-filter"]');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="select-backup-change-filter"]').value`),
    'added',
    'the change-type filter should select added records',
  );
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison-no-results"]') !== null`),
    'the empty added-record filter',
  );
  await clickElement(cdp, '[data-testid="select-backup-change-filter"]');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  const removedRecordCount = await cdp.evaluate(
    `document.querySelectorAll('[data-testid^="backup-record-"][data-testid*="-removed-"]').length`,
  );
  assert.ok(removedRecordCount > 2, 'the selected type should contain more records than the focused search result');
  await clickElement(cdp, '[data-testid="input-backup-comparison-search"]');
  await cdp.send('Input.insertText', { text: removedPlayer.name });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-record-spieler-removed-${removedPlayer.id}"]') !== null`),
    'the matching removed player search result',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelectorAll('[data-testid^="backup-record-"]').length`),
    2,
    'search should match the player and pair details containing that name',
  );
  await cdp.evaluate(`(() => {
    const search = document.querySelector('[data-testid="input-backup-comparison-search"]');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    search.dispatchEvent(new Event('search', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison-no-results"]') === null
      && document.querySelector('[data-testid="select-backup-change-filter"]').value === 'removed'
      && document.querySelector('[data-testid="input-backup-comparison-search"]').value === ''`),
    'all removed records after clearing the search',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelectorAll('[data-testid^="backup-record-"]').length`),
    removedRecordCount,
    'clearing the search should restore all records for the selected change type',
  );
  assert.equal(
    await cdp.evaluate(`Array.from(document.querySelectorAll('[data-testid^="backup-record-"]'))
      .every((record) => record.dataset.testid.includes('-removed-'))`),
    true,
    'clearing the search should not show records from other change types',
  );
  await clickElement(cdp, '[data-testid="button-clear-backup-comparison-filters"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-backup-change-filter"]').value === 'all'`),
    'the complete comparison after resetting the change-type filter',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelectorAll('[data-testid^="backup-record-"]').length`),
    originalBackupChangeRecordCount,
    'resetting the change-type filter should restore every changed record in the preview',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[aria-label="Spiele in der Sicherung"]') !== null`),
    true,
    'the preview should retain its backup content details',
  );
  assert.equal(
    await cdp.evaluate(`(() => {
      const text = document.querySelector('[data-testid="backup-comparison"]').parentElement.textContent;
      const savedAt = new Date(${JSON.stringify(recoverySavedAt)});
      const formattedTime = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(savedAt);
      return text.includes('Gespeichert am') && text.includes(formattedTime);
    })()`),
    true,
    'the recovery preview should show its saved time',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    existingTournamentRaw,
    'previewing a recovery copy must not alter the active tournament',
  );
  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="backup-comparison"]')`),
    'the recovery comparison to close without restoring',
  );

  const backupExportDate = '2026-11-14T12:00:00.000Z';
  const backupFileDate = '2026-11-15T09:45:00.000Z';
  const backupWithDifferentExportDate = JSON.stringify({
    ...JSON.parse(recoveryBackup()),
    exportedAt: backupExportDate,
  });
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File(
      [${JSON.stringify(backupWithDifferentExportDate)}],
      'backup-mit-exportdatum.json',
      { type: 'application/json', lastModified: new Date(${JSON.stringify(backupFileDate)}).getTime() },
    ));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the valid backup preview with a different file date',
  );
  assert.equal(
    await cdp.evaluate(`(() => {
      const text = document.querySelector('[data-testid="backup-comparison"]').parentElement.textContent;
      const exportDate = new Date(${JSON.stringify(backupExportDate)});
      const formattedDate = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(exportDate);
      return text.includes('Exportiert am') && text.includes(formattedDate) && !text.includes('Datei geändert am');
    })()`),
    true,
    'the import preview should show the embedded export date, not the different file date',
  );
  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="backup-comparison"]')`),
    'the embedded export-date preview to close without restoring',
  );

  const backupWithUnreadableExportDate = JSON.stringify({
    ...JSON.parse(recoveryBackup()),
    exportedAt: 'not-a-readable-date',
  });
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File(
      [${JSON.stringify(backupWithUnreadableExportDate)}],
      'backup-ohne-exportdatum.json',
      { type: 'application/json', lastModified: new Date(${JSON.stringify(backupFileDate)}).getTime() },
    ));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the valid backup preview with unreadable export metadata',
  );
  assert.equal(
    await cdp.evaluate(`(() => {
      const text = document.querySelector('[data-testid="backup-comparison"]').parentElement.textContent;
      const fileDate = new Date(${JSON.stringify(backupFileDate)});
      const formattedDate = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(fileDate);
      return text.includes('Datei geändert am') && text.includes(formattedDate) && !text.includes('Exportiert am');
    })()`),
    true,
    'a valid backup with unreadable export metadata should show its distinctly labeled file modification date',
  );
  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="backup-comparison"]')`),
    'the file-date preview to close without restoring',
  );

  const currentSettingsTournament = {
    name: 'Aktuelles Hallenturnier',
    date: '2026-11-14',
    venue: 'Sporthalle Nord',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'qualified-current', name: 'Anna Alt', category: 'women', groupId: 'g1' },
      { id: 'qualified-shared', name: 'Berta Bleibt', category: 'women', groupId: 'g1' },
      { id: 'qualified-backup', name: 'Clara Neu', category: 'women', groupId: 'g1' },
    ],
    pairs: [],
    groups: [{ id: 'g1', name: 'Gruppe 1' }],
    matches: [],
    qualifiedIds: ['qualified-current', 'qualified-shared'],
  };
  const backupSettingsTournament = {
    ...currentSettingsTournament,
    name: 'Frühjahrs-Cup 2027',
    date: '2027-04-18',
    venue: 'Mehrzweckhalle am Sportpark',
    tableCount: 6,
    phase: 'knockout',
    qualifiedIds: ['qualified-shared', 'qualified-backup'],
  };
  const settingsBackup = JSON.stringify({
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-11-16T12:00:00.000Z',
    tournament: backupSettingsTournament,
  });
  const uploadSettingsBackup = async () => cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(settingsBackup)}], 'turnier-einstellungen.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(currentSettingsTournament))})`);
  await cdp.evaluate(`localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(JSON.stringify([
    { savedAt: '2026-11-16T11:00:00.000Z', raw: recoveryBackup() },
  ]))})`);
  await navigateFresh(cdp, new URL('/settings', appUrl).href);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-import-backup"]') !== null
      && JSON.parse(localStorage.getItem('tt-turnier-state-v2'))?.name === 'Aktuelles Hallenturnier'`),
    'the current tournament settings before importing a changed backup',
  );
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await uploadSettingsBackup();
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the changed tournament settings preview on a phone-sized viewport',
  );
  assert.deepEqual(
    await cdp.evaluate(`['name', 'date', 'venue', 'phase', 'tableCount', 'groupRounds', 'qualifiersPerGroup'].map((key) => {
      const row = document.querySelector('[data-testid="backup-setting-' + key + '"]');
      return {
        key,
        label: row.querySelector('[data-testid="backup-setting-label-' + key + '"]').textContent,
        current: row.querySelector('[data-testid="backup-setting-current-' + key + '"]').textContent,
        backup: row.querySelector('[data-testid="backup-setting-backup-' + key + '"]').textContent,
        status: row.querySelector('[data-testid="backup-setting-status-' + key + '"]').textContent.trim(),
        changed: row.dataset.changed,
      };
    })`),
    [
      { key: 'name', label: 'Turniername', current: 'Aktuelles Hallenturnier', backup: 'Frühjahrs-Cup 2027', status: 'Geändert', changed: 'true' },
      { key: 'date', label: 'Datum', current: '14. November 2026', backup: '18. April 2027', status: 'Geändert', changed: 'true' },
      { key: 'venue', label: 'Austragungsort', current: 'Sporthalle Nord', backup: 'Mehrzweckhalle am Sportpark', status: 'Geändert', changed: 'true' },
      { key: 'phase', label: 'Turnierphase', current: 'Gruppenphase', backup: 'KO-Runde', status: 'Geändert', changed: 'true' },
      { key: 'tableCount', label: 'Verfügbare Tische', current: '4', backup: '6', status: 'Geändert', changed: 'true' },
      { key: 'groupRounds', label: 'Runden in der Gruppenphase', current: '3', backup: '3', status: 'Unverändert', changed: 'false' },
      { key: 'qualifiersPerGroup', label: 'Spieler je Feld für die KO-Runde', current: '2', backup: '2', status: 'Unverändert', changed: 'false' },
    ],
    'the preview should distinguish changed and unchanged values while showing both sides',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const section = document.querySelector('[data-testid="backup-difference-ko-qualifikation"]');
      return {
        summary: section?.firstElementChild.textContent,
        added: document.querySelector('[data-testid="backup-record-ko-qualifikation-added-qualified-backup"]')?.textContent,
        removed: document.querySelector('[data-testid="backup-record-ko-qualifikation-removed-qualified-current"]')?.textContent,
      };
    })()`),
    {
      summary: 'KO-Qualifikation: 2 → 21 neu · 1 entfernt · 0 geändert',
      added: 'Neu: Clara Neu',
      removed: 'Entfernt: Anna Alt',
    },
    'the preview should identify added and removed qualified players by name',
  );
  const settingLayout = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-testid^="backup-setting-"]')]
      .filter((element) => element.matches('[data-changed]'));
    return rows.map((row) => {
      row.scrollIntoView({ block: 'nearest' });
      const values = row.querySelector('.backup-setting-values');
      const status = row.querySelector('.backup-setting-status');
      return {
        key: row.dataset.testid,
        rowFits: row.scrollWidth <= row.clientWidth,
        valuesVisible: values.getClientRects().length > 0 && values.scrollWidth <= values.clientWidth,
        statusVisible: status.getClientRects().length > 0 && status.getBoundingClientRect().width > 0,
      };
    });
  })()`);
  assert.equal(settingLayout.length, 7, 'all seven settings should fit into the phone preview');
  assert.ok(
    settingLayout.every(({ rowFits, valuesVisible, statusVisible }) => rowFits && valuesVisible && statusVisible),
    `setting labels, values, and status should not be clipped: ${JSON.stringify(settingLayout)}`,
  );
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))?.name`),
    'Aktuelles Hallenturnier',
    'opening the settings preview must not apply the backup',
  );
  const previewActions = await cdp.evaluate(`['button-confirm-backup-import', 'button-cancel-backup-preview'].map((testId) => {
    const button = document.querySelector('[data-testid="' + testId + '"]');
    return Boolean(button && button.getClientRects().length && !button.disabled);
  })`);
  assert.deepEqual(previewActions, [true, true], 'both explicit preview actions should remain available on mobile');
  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="backup-comparison"]')`),
    'the settings preview to cancel without replacing the active tournament',
  );
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))?.name`),
    'Aktuelles Hallenturnier',
    'cancelling the preview must leave the active tournament unchanged',
  );

  await uploadSettingsBackup();
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the settings preview to reopen before confirmation',
  );
  const appStorageBeforeDeclinedConfirmation = await cdp.evaluate(`Object.fromEntries(
    Object.keys(localStorage)
      .filter((key) => key.startsWith('tt-turnier-'))
      .sort()
      .map((key) => [key, localStorage.getItem(key)]),
  )`);
  const savedTournamentBeforeDeclinedConfirmation = await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`);
  const recoveryHistoryBeforeDeclinedConfirmation = await cdp.evaluate(`localStorage.getItem('tt-turnier-recovery-v1')`);
  const dialogCountBeforeDeclinedConfirmation = cdp.dialogs.length;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.dialogs.length === dialogCountBeforeDeclinedConfirmation + 1,
    'the final replacement confirmation',
  );
  assert.equal(
    cdp.dialogs[dialogCountBeforeDeclinedConfirmation],
    'Die aktuelle Turnierdatei wird durch die Sicherung ersetzt. Vorher am besten eine Sicherung herunterladen. Fortfahren?',
    'the final prompt should ask for confirmation before replacing the current tournament',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    savedTournamentBeforeDeclinedConfirmation,
    'declining the final prompt must leave every current tournament setting unchanged',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-recovery-v1')`),
    recoveryHistoryBeforeDeclinedConfirmation,
    'declining the final prompt must leave the recovery history unchanged',
  );
  assert.deepEqual(
    await cdp.evaluate(`Object.fromEntries(
      Object.keys(localStorage)
        .filter((key) => key.startsWith('tt-turnier-'))
        .sort()
        .map((key) => [key, localStorage.getItem(key)]),
    )`),
    appStorageBeforeDeclinedConfirmation,
    'declining the final prompt must leave every saved tournament setting and recovery copy unchanged',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null
      && !document.querySelector('[data-testid="button-confirm-backup-import"]').disabled
      && document.querySelector('[data-testid="button-cancel-backup-preview"]') !== null`),
    true,
    'declining the final prompt must keep the preview available for another choice or cancellation',
  );
  cdp.dialogResponses.push(true);
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))?.name === 'Frühjahrs-Cup 2027'`),
    'the confirmed backup settings to be saved',
  );
  assert.deepEqual(
    await cdp.evaluate(`((saved) => ({
      name: saved.name,
      date: saved.date,
      venue: saved.venue,
      phase: saved.phase,
      tableCount: saved.tableCount,
      groupRounds: saved.groupRounds,
      qualifiersPerGroup: saved.qualifiersPerGroup,
    }))(JSON.parse(localStorage.getItem('tt-turnier-state-v2')))`),
    {
      name: backupSettingsTournament.name,
      date: backupSettingsTournament.date,
      venue: backupSettingsTournament.venue,
      phase: backupSettingsTournament.phase,
      tableCount: backupSettingsTournament.tableCount,
      groupRounds: backupSettingsTournament.groupRounds,
      qualifiersPerGroup: backupSettingsTournament.qualifiersPerGroup,
    },
    'confirmation should save exactly the settings shown in the backup preview',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]')`),
    null,
    'the preview should close after the replacement is confirmed',
  );
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  const tournamentWithResults = {
    name: 'Ergebnisschutz-Test',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'm1', name: 'Max', category: 'men', groupId: 'group-1' },
      { id: 'w1', name: 'Mia', category: 'women', groupId: 'group-1' },
      { id: 'm2', name: 'Moritz', category: 'men', groupId: 'group-1' },
      { id: 'w2', name: 'Wanda', category: 'women', groupId: 'group-1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'group-1' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'group-1' },
    ],
    groups: [{ id: 'group-1', name: 'Gruppe 1' }],
    matches: [{
      id: 'match-1',
      stage: 'group',
      round: 1,
      groupId: 'group-1',
      side1: ['m1', 'w1'],
      side2: ['m2', 'w2'],
      status: 'completed',
      sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 9 }],
      winnerSide: 1,
      tableNumber: 1,
    }],
    qualifiedIds: [],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(tournamentWithResults))})`);
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]')?.textContent.includes('Max')`),
    'the tournament with a completed match',
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`), 'the pair editor with match results');
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Max Neu');
  const tournamentBeforeRejectedSave = await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`);
  cdp.dialogs.length = 0;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.dialogs.some((message) => message.includes('Spielplan einschließlich laufender Spiele und aller Ergebnisse zurückgesetzt')),
    'the warning before changing a pair with match results',
  );
  assert.deepEqual(cdp.dialogs, [
    'Beim Ändern dieses Paars wird der vorhandene Spielplan einschließlich laufender Spiele und aller Ergebnisse zurückgesetzt. Fortfahren?',
  ]);
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    tournamentBeforeRejectedSave,
    'cancelling the confirmation must leave the saved pair, schedule, and match result unchanged',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]')?.value`),
    'Max Neu',
    'cancelling the confirmation should leave the edit available without saving it',
  );

  cdp.dialogResponses.push(true);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      return tournament.players.some((player) => player.name === 'Max Neu')
        && tournament.matches.length === 0
        && tournament.groups.length === 0
        && tournament.phase === 'setup';
    })()`),
    'the confirmed pair edit to reset the old schedule and results',
  );
  const confirmedEdit = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.equal(confirmedEdit.players.find((player) => player.id === 'm1')?.name, 'Max Neu');
  assert.deepEqual(confirmedEdit.matches, []);
  assert.deepEqual(confirmedEdit.groups, []);
  assert.equal(confirmedEdit.phase, 'setup');

  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(tournamentWithResults))})`);
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]')?.textContent.includes('Max')`),
    'the completed-match tournament before pair removal',
  );
  const tournamentBeforeCancelledRemoval = await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`);
  cdp.dialogs.length = 0;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-remove-pair-pair-1"]');
  await waitFor(
    () => cdp.dialogs.some((message) => message.includes('aller Ergebnisse wird zurückgesetzt')),
    'the warning before removing a pair with match results',
  );
  assert.deepEqual(cdp.dialogs, [
    'Mia + Max wirklich entfernen? Der vorhandene Spielplan einschließlich laufender Spiele und aller Ergebnisse wird zurückgesetzt.',
  ]);
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    tournamentBeforeCancelledRemoval,
    'cancelling pair removal must leave the saved pair, schedule, and completed result unchanged',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]') !== null`),
    true,
    'cancelling pair removal must keep the pair on the roster',
  );

  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="match-match-1"] .match-score') !== null`),
    'the completed score after cancelling pair removal',
  );
  const scoreAfterCancelledRemoval = await cdp.evaluate(`document.querySelector('[data-testid="match-match-1"] .match-score').textContent`);
  assert.match(scoreAfterCancelledRemoval, /11:7/);
  assert.match(scoreAfterCancelledRemoval, /11:9/);

  await clickElement(cdp, '[data-testid="link-participants"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-remove-pair-pair-1"]') !== null`),
    'the pair roster before confirming removal',
  );
  cdp.dialogResponses.push(true);
  await clickElement(cdp, '[data-testid="button-remove-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      return !tournament.pairs.some((pair) => pair.id === 'pair-1')
        && tournament.matches.length === 0
        && tournament.groups.length === 0
        && tournament.phase === 'setup';
    })()`),
    'the confirmed pair removal to reset the schedule and results',
  );
  const confirmedRemoval = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.deepEqual(confirmedRemoval.pairs.map((pair) => pair.id), ['pair-2']);
  assert.equal(confirmedRemoval.players.some((player) => player.id === 'm1' || player.id === 'w1'), false);
  assert.deepEqual(confirmedRemoval.matches, []);
  assert.deepEqual(confirmedRemoval.groups, []);
  assert.equal(confirmedRemoval.phase, 'setup');

  const tournamentWithLiveMatch = structuredClone(tournamentWithResults);
  tournamentWithLiveMatch.matches[0] = {
    ...tournamentWithLiveMatch.matches[0],
    status: 'in_progress',
    sets: [],
    winnerSide: null,
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(tournamentWithLiveMatch))})`);
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]')?.textContent.includes('Max')`),
    'the tournament with an in-progress match',
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`),
    'the pair editor during an in-progress match',
  );
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Max Neu');
  const tournamentBeforeCancelledLiveEdit = await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`);
  cdp.dialogs.length = 0;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.dialogs.some((message) => message.includes('einschließlich laufender Spiele und aller Ergebnisse zurückgesetzt')),
    'the warning before changing a pair during a live match',
  );
  assert.deepEqual(cdp.dialogs, [
    'Beim Ändern dieses Paars wird der vorhandene Spielplan einschließlich laufender Spiele und aller Ergebnisse zurückgesetzt. Fortfahren?',
  ]);
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    tournamentBeforeCancelledLiveEdit,
    'cancelling the live-match confirmation must leave the pair and in-progress match unchanged',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]')?.value`),
    'Max Neu',
    'cancelling the live-match confirmation should leave the edit available without saving it',
  );

  cdp.dialogResponses.push(true);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      return tournament.players.some((player) => player.name === 'Max Neu')
        && tournament.matches.length === 0
        && tournament.groups.length === 0
        && tournament.phase === 'setup';
    })()`),
    'the confirmed pair edit to reset the in-progress match and schedule',
  );
  const confirmedLiveEdit = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.equal(confirmedLiveEdit.players.find((player) => player.id === 'm1')?.name, 'Max Neu');
  assert.deepEqual(confirmedLiveEdit.matches, []);
  assert.deepEqual(confirmedLiveEdit.groups, []);
  assert.equal(confirmedLiveEdit.phase, 'setup');

  const unsharedPairTournament = {
    name: 'Ungeteilte Spieler',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [
      { id: 'm1', name: 'Max Original', club: 'TTC Nord', category: 'men', groupId: '' },
      { id: 'w1', name: 'Mia Original', club: 'TTC Nord', category: 'women', groupId: '' },
      { id: 'm2', name: 'Moritz Alt', club: 'DJK Beispiel', category: 'men', groupId: '' },
      { id: 'w2', name: 'Wanda Original', club: 'DJK Beispiel', category: 'women', groupId: '' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: '' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: '' },
    ],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(unsharedPairTournament))})`);
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Original')`),
    'the clean roster with unshared players',
  );
  const unsharedRosterBefore = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    return {
      pairs: tournament.pairs,
      players: tournament.players,
      pairOrder: tournament.pairs.map((pair) => pair.id),
      playerIdsByPair: tournament.pairs.map((pair) => [pair.menPlayerId, pair.womenPlayerId]),
    };
  })()`);
  assert.deepEqual(unsharedRosterBefore.pairOrder, ['pair-1', 'pair-2']);
  assert.deepEqual(unsharedRosterBefore.playerIdsByPair, [['m1', 'w1'], ['m2', 'w2']]);
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`),
    'the editor for the unshared pair',
  );
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Ralf Neu');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')?.includes('Ralf Neu')`),
    'the single-name edit to save',
  );
  const unsharedRosterAfter = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    return { pairs: tournament.pairs, players: tournament.players };
  })()`);
  const expectedPlayersAfterEdit = structuredClone(unsharedRosterBefore.players);
  expectedPlayersAfterEdit.find((player) => player.id === 'm2').name = 'Ralf Neu';
  assert.deepEqual(unsharedRosterAfter.pairs, unsharedRosterBefore.pairs);
  assert.deepEqual(unsharedRosterAfter.players, expectedPlayersAfterEdit);

  await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    tournament.players
      .filter((player) => player.id === 'm2' || player.id === 'w2')
      .forEach((player) => { player.groupId = 'group-1'; });
    tournament.pairs.find((pair) => pair.id === 'pair-2').groupId = 'group-1';
    tournament.groups = [{ id: 'group-1', name: 'Gruppe 1' }];
    localStorage.setItem('tt-turnier-state-v2', JSON.stringify(tournament));
  })()`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Original')`),
    'the pair roster with its existing group placement',
  );

  const clubEditBefore = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    return {
      pairs: tournament.pairs,
      players: tournament.players,
      pairOrder: tournament.pairs.map((pair) => pair.id),
      playerIdsByPair: tournament.pairs.map((pair) => [pair.menPlayerId, pair.womenPlayerId]),
    };
  })()`);
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`),
    'the editor for changing only the pair club',
  );
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]').value`), 'Ralf Neu');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]').value`), 'Wanda Original');
  await clickElement(cdp, '[data-testid="input-pair-club"]');
  await replaceFocusedText(cdp, 'TTC Süd');
  cdp.dialogs.length = 0;
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('TTC Süd')`),
    'the club-only edit to save',
  );
  const clubEditAfter = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    return { pairs: tournament.pairs, players: tournament.players };
  })()`);
  const expectedClubEditPlayers = structuredClone(clubEditBefore.players);
  expectedClubEditPlayers.find((player) => player.id === 'm2').club = 'TTC Süd';
  expectedClubEditPlayers.find((player) => player.id === 'w2').club = 'TTC Süd';
  assert.deepEqual(clubEditAfter.pairs, clubEditBefore.pairs);
  assert.deepEqual(clubEditBefore.pairOrder, ['pair-1', 'pair-2']);
  assert.deepEqual(clubEditBefore.playerIdsByPair, [['m1', 'w1'], ['m2', 'w2']]);
  assert.equal(clubEditBefore.pairs[1].groupId, 'group-1');
  assert.deepEqual(clubEditAfter.players, expectedClubEditPlayers);

  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(tournamentWithDuplicatePlayer()))})`);
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Original')
      && document.querySelector('[data-testid="button-edit-pair-pair-2"]') !== null`),
    'the shared-player roster for the partner-name edit',
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]')?.value === 'Max Original'
      && document.querySelector('[data-testid="input-pair-woman"]')?.value === 'Wanda Original'`),
    'the shared-player pair editor to open',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Wanda Neu');
  assert.deepEqual(
    await cdp.evaluate(`[
      document.querySelector('[data-testid="input-pair-man"]')?.value,
      document.querySelector('[data-testid="input-pair-woman"]')?.value,
    ]`),
    ['Max Original', 'Wanda Neu'],
  );
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  if (await cdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
    await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Neu')`),
    'the changed partner name to appear in the pair list',
  );
  const editedPairState = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  const savedSharedPlayer = editedPairState.players.find((player) => player.id === 'm1');
  const savedPartner = editedPairState.players.find((player) => player.id === 'w2');
  assert.equal(savedSharedPlayer?.name, 'Max Original', 'editing the partner must not change the shared player name');
  assert.equal(savedPartner?.name, 'Wanda Neu');
  assert.equal(editedPairState.pairs.find((pair) => pair.id === 'pair-2')?.menPlayerId, 'm1');
  assert.equal(editedPairState.pairs.find((pair) => pair.id === 'pair-2')?.womenPlayerId, 'w2');

  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]')?.value === 'Wanda Neu'`),
    'the pair editor before simulating a storage failure',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Sophie Brenner');
  await cdp.evaluate(`window.__originalTournamentStorageSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'tt-turnier-tournament-v1-pair-editor-test' && value.includes('Sophie Brenner')) {
        throw new DOMException('Storage full', 'QuotaExceededError');
      }
      return window.__originalTournamentStorageSetItem.call(this, key, value);
    };`);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  if (await cdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
    await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-tournament-save-failed"]') !== null`),
    'the visible warning after a failed tournament save',
  );
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2')).players.find((player) => player.id === 'w2')?.name`),
    'Wanda Neu',
    'a failed save must leave the previously saved tournament unchanged',
  );
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Sophie Brenner')`),
    'the unsaved change should remain visible in the current tournament',
  );
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="button-export-unsaved-backup"]') !== null`),
    'the warning should offer a backup of the current in-memory tournament',
  );

  await cdp.evaluate(`Storage.prototype.setItem = window.__originalTournamentStorageSetItem;
    delete window.__originalTournamentStorageSetItem;`);
  await clickElement(cdp, '[data-testid="button-retry-tournament-save"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2')).players.find((player) => player.id === 'w2')?.name === 'Sophie Brenner'`),
    'the retained edit to save after retrying',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-tournament-save-failed"]')`),
    null,
    'the warning should clear after the retry succeeds',
  );

  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'pair-editor-test',
    workspaces: [{ id: 'pair-editor-test', name: 'Pair editor test' }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-pair-editor-test', ${JSON.stringify(JSON.stringify(tournamentWithDuplicatePlayer()))});`);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const add = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function(type, listener, options) {
        if (this === window && type === 'storage') {
          (window.__ttStorageListeners ||= []).push(listener);
        }
        return add.call(this, type, listener, options);
      };
    })();`,
  });
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Original')`),
    'the first tab to load the shared tournament',
  );
  const capturedStorageListeners = await cdp.evaluate(`window.__ttStorageListeners?.length || 0`);
  assert.ok(capturedStorageListeners > 0, 'the first tab should register its cross-tab storage listener');
  await cdp.evaluate(`window.__ttStorageListeners.forEach((listener) => window.removeEventListener('storage', listener))`);

  const secondTabTarget = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the second tournament tab');
  const secondCdp = createCdpClient(secondTabTarget.webSocketDebuggerUrl);
  t.after(() => secondCdp.close());
  const secondTabEvaluate = secondCdp.evaluate.bind(secondCdp);
  secondCdp.evaluate = (expression) => secondTabEvaluate(expression.replaceAll(
    'tt-turnier-state-v2',
    'tt-turnier-tournament-v1-pair-editor-test',
  ));
  await secondCdp.send('Page.enable');
  await secondCdp.send('Runtime.enable');
  await waitFor(
    () => secondCdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Original')`),
    'the second tab to load the same saved tournament',
  );
  await clickElement(secondCdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => secondCdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]')?.value === 'Wanda Original'`),
    'the second tab pair editor to open',
  );
  await clickElement(secondCdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(secondCdp, 'Wanda Tab Zwei');
  await clickElement(secondCdp, '[data-testid="button-save-pair"]');
  if (await secondCdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
    await clickElement(secondCdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => secondCdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2')).players.find((player) => player.id === 'w2')?.name === 'Wanda Tab Zwei'`),
    'the second tab pair edit to be saved',
  );

  await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-club"]') !== null`),
    'the stale first tab pair editor to open',
  );
  await clickElement(cdp, '[data-testid="input-pair-club"]');
  await replaceFocusedText(cdp, 'TTC Tab Eins');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  if (await cdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
    await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-tournament-save-failed"]') !== null`),
    'the stale-tab save warning',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="button-load-latest-tournament"]') !== null`),
    true,
    'the stale tab should offer to load the newer saved tournament',
  );
  const afterRejectedStaleSave = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.equal(
    afterRejectedStaleSave.players.find((player) => player.id === 'w2')?.name,
    'Wanda Tab Zwei',
    'a stale tab must not replace the newer pair edit from the other tab',
  );
  assert.notEqual(
    afterRejectedStaleSave.players.find((player) => player.id === 'w1')?.club,
    'TTC Tab Eins',
    'the rejected stale save must not partially write its own pair edit',
  );
  await clickElement(cdp, '[data-testid="button-load-latest-tournament"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Tab Zwei')
      && !document.querySelector('[data-testid="alert-tournament-save-failed"]')`),
    'the stale tab to load the latest roster safely',
  );
  await cdp.evaluate(`window.__ttStorageListeners.forEach((listener) => window.addEventListener('storage', listener))`);
  await clickElement(secondCdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => secondCdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]')?.value === 'Wanda Tab Zwei'`),
    'the second tab pair editor to reopen with its latest saved name',
  );
  await clickElement(secondCdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(secondCdp, 'Wanda Tab Drei');
  await clickElement(secondCdp, '[data-testid="button-save-pair"]');
  if (await secondCdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
    await clickElement(secondCdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Wanda Tab Drei')`),
    'the first tab to synchronize the next pair change from the second tab',
  );
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-club"]') !== null`),
    'the synchronized first tab pair editor to open',
  );
  await clickElement(cdp, '[data-testid="input-pair-club"]');
  await replaceFocusedText(cdp, 'TTC Tab Eins');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  if (await cdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
    await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2')).players.find((player) => player.id === 'w2')?.name === 'Wanda Tab Drei'
      && JSON.parse(localStorage.getItem('tt-turnier-state-v2')).players.find((player) => player.id === 'w1')?.club === 'TTC Tab Eins'`),
    'the synchronized first tab edit to save without losing the second tab change',
  );

  const monitorUrl = new URL('/monitor', appUrl).href;
  const unreadableMonitorValue = '{malformed monitor tournament state';
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
      activeId: 'pair-editor-test',
      workspaces: [{ id: 'pair-editor-test', name: 'Pair editor test' }],
    }))});
    localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(unreadableMonitorValue)});
    localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(recoveryBackup())});`);
  await navigateFresh(cdp, monitorUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('.monitor-shell') !== null
      && document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`),
    'the startup recovery dialog on the public monitor route',
  );
  assert.equal(
    await cdp.evaluate(`window.location.pathname === '/monitor'
      && ['button-load-startup-recovery', 'button-select-startup-backup', 'button-continue-blank']
        .every((testId) => {
          const button = document.querySelector('[data-testid="' + testId + '"]');
          return button !== null && button.getClientRects().length > 0;
        })`),
    true,
    'the monitor recovery dialog should show its recovery-copy, file, and blank-tournament actions',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    unreadableMonitorValue,
    'opening the monitor recovery dialog must not modify unreadable saved data',
  );
  await clickElement(cdp, '[data-testid="button-load-startup-recovery"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && JSON.parse(localStorage.getItem('tt-turnier-state-v2')).name === 'Wiederhergestelltes Turnier'`),
    'the monitor recovery copy to load after choosing that action',
  );
});

test('match results synchronize across tabs and stale edits can be reapplied without losing newer scores', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/groups`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-match-cross-tab-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config', 'vite.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort',
  ], { cwd: appDirectory, stdio: 'ignore' });
  let browser;
  let cdp;
  let secondCdp;

  t.after(async () => {
    cdp?.close();
    secondCdp?.close();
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
  const firstTarget = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the first tournament tab');
  cdp = createCdpClient(firstTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`), 'the tournament app');

  const workspaceId = 'match-cross-tab-test';
  const storageKey = `tt-turnier-tournament-v1-${workspaceId}`;
  const tournament = {
    name: 'Tab-Synchronisierung',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'm1', name: 'Max Eins', category: 'men', groupId: 'g1' },
      { id: 'w1', name: 'Mia Eins', category: 'women', groupId: 'g1' },
      { id: 'm2', name: 'Max Zwei', category: 'men', groupId: 'g1' },
      { id: 'w2', name: 'Mia Zwei', category: 'women', groupId: 'g1' },
      { id: 'm3', name: 'Max Drei', category: 'men', groupId: 'g1' },
      { id: 'w3', name: 'Mia Drei', category: 'women', groupId: 'g1' },
      { id: 'm4', name: 'Max Vier', category: 'men', groupId: 'g1' },
      { id: 'w4', name: 'Mia Vier', category: 'women', groupId: 'g1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'g1' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
      { id: 'pair-3', menPlayerId: 'm3', womenPlayerId: 'w3', groupId: 'g1' },
      { id: 'pair-4', menPlayerId: 'm4', womenPlayerId: 'w4', groupId: 'g1' },
    ],
    groups: [{ id: 'g1', name: 'Gesamtgruppe' }],
    matches: [
      { id: 'match-1', stage: 'group', round: 1, groupId: 'g1', side1: ['m1', 'w1'], side2: ['m2', 'w2'], status: 'pending', sets: [], winnerSide: null, tableNumber: 1 },
      { id: 'match-2', stage: 'group', round: 1, groupId: 'g1', side1: ['m3', 'w3'], side2: ['m4', 'w4'], status: 'pending', sets: [], winnerSide: null, tableNumber: 2 },
    ],
    qualifiedIds: [],
  };
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const add = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function(type, listener, options) {
        if (this === window && type === 'storage') (window.__ttStorageListeners ||= []).push(listener);
        return add.call(this, type, listener, options);
      };
    })();`,
  });
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: workspaceId,
    workspaces: [{ id: workspaceId, name: tournament.name }],
  }))});
    localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(JSON.stringify(tournament))});`);
  await cdp.send('Page.reload');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="match-match-1"]') !== null`), 'the first scheduled match');

  const secondTarget = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the second tournament tab');
  secondCdp = createCdpClient(secondTarget.webSocketDebuggerUrl);
  await secondCdp.send('Page.enable');
  await secondCdp.send('Runtime.enable');
  await waitFor(() => secondCdp.evaluate(`document.querySelector('[data-testid="match-match-1"]') !== null`), 'the second tab schedule');

  const enterResult = async (client, matchId, firstSet, secondSet) => {
    await clickElement(client, `[data-testid="button-score-${matchId}"]`);
    await waitFor(() => client.evaluate(`document.querySelector('[data-testid="input-score-set-1"]') !== null`), 'the score entry dialog');
    await clickElement(client, '[data-testid="input-score-set-1"]');
    await replaceFocusedText(client, firstSet);
    await clickElement(client, '[data-testid="input-score-set-2"]');
    await replaceFocusedText(client, secondSet);
    await clickElement(client, '[data-testid="button-save-score"]');
  };

  await enterResult(secondCdp, 'match-1', '11:7', '11:8');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="match-match-1"] .match-score')?.textContent.includes('11:7')`),
    'the first tab to reflect the saved match result',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="match-match-1"] .match-score')?.textContent.trim()`),
    '11:7  11:8',
    'the other tab should display the saved score',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('.group-band')?.textContent || ''`),
    /1\s*\/\s*2 Spiele/,
    'the other tab should update completed-match progress too',
  );
  await cdp.evaluate(`window.__ttStorageListeners.forEach((listener) => window.removeEventListener('storage', listener))`);

  await enterResult(secondCdp, 'match-1', '11:5', '11:6');
  await waitFor(
    () => secondCdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).matches.find((match) => match.id === 'match-1')?.sets[0]?.p2 === 5`),
    'the newer score to be saved in the second tab',
  );
  await enterResult(cdp, 'match-2', '11:9', '11:8');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="alert-tournament-save-failed"]') !== null`), 'the stale-tab conflict warning');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="match-match-2"] .match-score')?.textContent.trim()`),
    '11:9  11:8',
    'the stale tab should retain its unsaved match edit',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="button-export-unsaved-backup"]') !== null
      && document.querySelector('[data-testid="button-review-tournament-conflict"]') !== null`),
    true,
    'the conflict should preserve both backup access and a review action',
  );
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).matches.find((match) => match.id === 'match-1')?.sets[0]?.p2`),
    5,
    'the rejected older save must not overwrite the newer result',
  );

  await clickElement(cdp, '[data-testid="button-review-tournament-conflict"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="conflict-match-changes"]') !== null`), 'the saved-versus-local match comparison');
  const latestResults = await cdp.evaluate(`document.querySelector('[data-testid="latest-saved-match-results"]').textContent`);
  assert.match(latestResults, /11:5/);
  const reviewCopy = await cdp.evaluate(`document.querySelector('[data-testid="conflict-match-changes"]').textContent`);
  assert.match(reviewCopy, /11:9/);
  assert.equal(
    await cdp.evaluate(`document.querySelectorAll('[data-testid^="checkbox-conflict-match-"]').length`),
    1,
    'the review should isolate the stale local change from the newer saved result',
  );
  await clickElement(cdp, '[data-testid="checkbox-conflict-match-match-2"]');
  await clickElement(cdp, '[data-testid="button-apply-conflict-matches"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).matches.find((match) => match.id === 'match-2')?.sets[0]?.p2 === 9
      && !document.querySelector('[data-testid="alert-tournament-save-failed"]')`),
    'the selected local result to save on top of the latest tournament',
  );
  const merged = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}))`);
  assert.equal(merged.matches.find((match) => match.id === 'match-1')?.sets[0]?.p2, 5, 'the newer match result must survive the merge');
  assert.equal(merged.matches.find((match) => match.id === 'match-2')?.sets[0]?.p2, 9, 'the selected local result must be reapplied');

  await navigateFresh(cdp, new URL('/settings', appUrl).href);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-import-backup"]') !== null`),
    'settings in the first tab before importing a backup',
  );
  const importBackup = JSON.stringify({
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-11-16T12:00:00.000Z',
    tournament: {
      ...tournament,
      name: 'Importierter Ersatz',
    },
  });
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(importBackup)}], 'importierter-ersatz.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the import preview in the first tab',
  );
  await cdp.evaluate(`window.__ttStorageListeners.forEach((listener) => window.removeEventListener('storage', listener))`);
  await enterResult(secondCdp, 'match-1', '11:4', '11:3');
  await waitFor(
    () => secondCdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).matches.find((match) => match.id === 'match-1')?.sets[0]?.p2 === 4`),
    'the newer result to be saved in the second tab while the backup preview is open',
  );
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]') !== null`),
    'the import-specific cross-tab conflict warning',
  );
  const importConflictMessage = await cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]').textContent`);
  assert.match(importConflictMessage, /neuere Turnierfassung wurde in einem anderen Tab gespeichert/);
  assert.match(importConflictMessage, /Nutze eine der folgenden Aktionen/);
  assert.doesNotMatch(importConflictMessage, /Schließe diese Vorschau/);
  assert.doesNotMatch(importConflictMessage, /freien Speicherplatz/);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: true });
  await cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]').scrollIntoView({ block: 'center' })`);
  const inlineConflictActions = await cdp.evaluate(`(() => {
    const alert = document.querySelector('[data-testid="backup-preview-import-error"]');
    return ['button-review-backup-conflict', 'button-reload-backup-conflict'].map((testId) => {
      const button = alert?.querySelector('[data-testid="' + testId + '"]');
      const rect = button?.getBoundingClientRect();
      return {
        testId,
        visible: !!button && rect.width > 0 && rect.height > 0 && getComputedStyle(button).visibility !== 'hidden',
        insideWarning: !!alert && !!button && alert.contains(button),
        insideViewport: !!rect && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
      };
    });
  })()`);
  assert.deepEqual(
    inlineConflictActions,
    [
      { testId: 'button-review-backup-conflict', visible: true, insideWarning: true, insideViewport: true },
      { testId: 'button-reload-backup-conflict', visible: true, insideWarning: true, insideViewport: true },
    ],
    'review and reload actions should remain visible within the warning on a phone',
  );
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"] [data-testid="button-review-backup-conflict"]') !== null
      && document.querySelector('[data-testid="backup-preview-import-error"] [data-testid="button-reload-backup-conflict"]') !== null`),
    true,
    'the blocked-import warning should contain direct review and reload actions',
  );
  await clickVisibleElement(cdp, '[data-testid="button-review-backup-conflict"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="conflict-match-changes"]') !== null`), 'the conflict review opened from the backup warning');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    true,
    'opening conflict review should preserve the backup preview for a later retry',
  );
  await clickVisibleElement(cdp, '[data-testid="button-cancel-conflict-review"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]') !== null`), 'the backup warning after closing conflict review');
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).matches.find((match) => match.id === 'match-1')?.sets[0]?.p2`),
    4,
    'a blocked backup import must not overwrite the newer tournament saved in the other tab',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    true,
    'the backup preview should remain available after the conflict so the organizer can retry later',
  );

  // Tighter race: an up-to-date tab (storage listener active) opens the replacement
  // prompt, and only then does the other tab save.
  await navigateFresh(cdp, new URL('/settings', appUrl).href);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-import-backup"]') !== null`),
    'settings in the first tab before the confirmation race',
  );
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(importBackup)}], 'importierter-ersatz.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the reopened import preview',
  );
  const recoveryBeforeRace = await cdp.evaluate(`localStorage.getItem('tt-turnier-recovery-v1')`);
  const dialogCountBeforeRace = cdp.dialogs.length;
  cdp.setDeferDialogs(true);
  const confirmationClick = clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(() => cdp.dialogs.length === dialogCountBeforeRace + 1, 'the replacement confirmation to open');
  assert.match(cdp.dialogs.at(-1), /durch die Sicherung ersetzt/);
  await enterResult(secondCdp, 'match-1', '11:2', '11:1');
  await waitFor(
    () => secondCdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).matches.find((match) => match.id === 'match-1')?.sets[0]?.p2 === 2`),
    'the other tab to save while the replacement confirmation is open',
  );
  const newerSaved = await secondCdp.evaluate(`localStorage.getItem(${JSON.stringify(storageKey)})`);
  await cdp.handleDeferredDialog(true);
  await confirmationClick;
  cdp.setDeferDialogs(false);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]') !== null`),
    'the cross-tab conflict after confirming a stale replacement prompt',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]').textContent`),
    /neuere Turnierfassung wurde in einem anderen Tab gespeichert/,
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem(${JSON.stringify(storageKey)})`),
    newerSaved,
    'confirming must keep the newer tournament saved during the prompt intact',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-recovery-v1')`),
    recoveryBeforeRace,
    'a blocked import must not add a recovery copy',
  );
  await clickVisibleElement(cdp, '[data-testid="button-reload-backup-conflict"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-tournament-save-failed"]')
      && document.querySelector('[data-testid="backup-comparison"]') !== null
      && JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)})).matches.find((match) => match.id === 'match-1')?.sets[0]?.p2 === 2`),
    'the latest saved version to load directly from the backup warning',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    true,
    'loading the latest version should keep the selected backup open for retry',
  );
  await clickVisibleElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') === null
      && JSON.parse(localStorage.getItem(${JSON.stringify(storageKey)}))?.name === 'Importierter Ersatz'`),
    'the backup retry after loading the newest saved version',
  );

  // Another tab switches the active tournament while the replacement prompt is open.
  await navigateFresh(cdp, new URL('/settings', appUrl).href);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-import-backup"]') !== null`),
    'settings in the first tab before the tournament switch',
  );
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(importBackup)}], 'importierter-ersatz.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the import preview before the tournament switch',
  );
  const originalSaved = await cdp.evaluate(`localStorage.getItem(${JSON.stringify(storageKey)})`);
  const recoveryBeforeSwitch = await cdp.evaluate(`localStorage.getItem('tt-turnier-recovery-v1')`);
  const otherKey = 'tt-turnier-tournament-v1-other-tournament';
  const otherTournament = { ...JSON.parse(originalSaved), name: 'Anderes Turnier' };
  const dialogCountBeforeSwitch = cdp.dialogs.length;
  cdp.setDeferDialogs(true);
  const switchConfirmationClick = clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(() => cdp.dialogs.length === dialogCountBeforeSwitch + 1, 'the prompt before the tournament switch');
  await secondCdp.evaluate(`localStorage.setItem(${JSON.stringify(otherKey)}, ${JSON.stringify(JSON.stringify(otherTournament))});
    localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
      activeId: 'other-tournament',
      workspaces: [
        { id: workspaceId, name: tournament.name },
        { id: 'other-tournament', name: otherTournament.name },
      ],
    }))});`);
  await cdp.handleDeferredDialog(true);
  await switchConfirmationClick;
  cdp.setDeferDialogs(false);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]')?.textContent.includes('Turnier gewechselt')`),
    'the tournament-switch warning',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem(${JSON.stringify(storageKey)})`),
    originalSaved,
    'the previously active tournament must stay unchanged',
  );
  assert.deepEqual(
    await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(otherKey)}))`),
    otherTournament,
    'the newly active tournament must stay unchanged',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-recovery-v1')`),
    recoveryBeforeSwitch,
    'an aborted import must not add a recovery copy',
  );
});

test('pair changes warn before clearing live group and knockout matches', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-live-pair-warning-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  const evaluate = cdp.evaluate.bind(cdp);
  cdp.evaluate = (expression) => evaluate(expression.replaceAll(
    'tt-turnier-state-v2',
    'tt-turnier-tournament-v1-pair-editor-test',
  ));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const liveGroupTournament = {
    name: 'Live-Spiel Paarwarnung',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'm1', name: 'Max', category: 'men', groupId: 'group-1' },
      { id: 'w1', name: 'Mia', category: 'women', groupId: 'group-1' },
      { id: 'm2', name: 'Moritz', category: 'men', groupId: 'group-1' },
      { id: 'w2', name: 'Wanda', category: 'women', groupId: 'group-1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'group-1' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'group-1' },
    ],
    groups: [{ id: 'group-1', name: 'Gruppe 1' }],
    matches: [{
      id: 'live-group-match',
      stage: 'group',
      round: 1,
      groupId: 'group-1',
      side1: ['m1', 'w1'],
      side2: ['m2', 'w2'],
      status: 'in_progress',
      sets: [],
      winnerSide: null,
      tableNumber: 1,
    }],
    qualifiedIds: [],
  };
  const seedTournament = async (tournament) => {
    await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
      activeId: 'pair-editor-test',
      workspaces: [{ id: 'pair-editor-test', name: 'Pair editor test' }],
    }))});
      localStorage.setItem('tt-turnier-tournament-v1-pair-editor-test', ${JSON.stringify(JSON.stringify(tournament))});`);
    await navigateFresh(cdp, appUrl);
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]') !== null`),
      'the seeded live tournament',
    );
  };

  const completedGroupTournament = structuredClone(liveGroupTournament);
  completedGroupTournament.players[0].club = 'TTC Nord';
  completedGroupTournament.players[1].club = 'TTC Nord';
  completedGroupTournament.players[2].club = 'DJK Beispiel';
  completedGroupTournament.players[3].club = 'DJK Beispiel';
  completedGroupTournament.matches[0] = {
    ...completedGroupTournament.matches[0],
    id: 'completed-club-edit-match',
    status: 'completed',
    sets: [{ p1: 11, p2: 8 }, { p1: 11, p2: 9 }],
    winnerSide: 1,
  };
  await seedTournament(completedGroupTournament);
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`),
    'the pair editor before a club-only edit with a recorded result',
  );
  cdp.dialogs.length = 0;
  await clickElement(cdp, '[data-testid="input-pair-club"]');
  await replaceFocusedText(cdp, 'TTC Süd');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2')).players.find((player) => player.id === 'm2')?.club === 'TTC Süd'`),
    'the club-only edit to save without a schedule-reset confirmation',
  );
  assert.deepEqual(cdp.dialogs, [], 'a club-only edit must not ask to clear the completed match');
  const savedClubEdit = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.deepEqual(savedClubEdit.matches, completedGroupTournament.matches);
  assert.deepEqual(savedClubEdit.groups, completedGroupTournament.groups);
  assert.deepEqual(savedClubEdit.pairs, completedGroupTournament.pairs);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('TTC Süd')`),
    'the club-only edit to remain visible after reopening the tournament',
  );
  const reopenedClubEdit = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    return {
      pairOrder: tournament.pairs.map((pair) => pair.id),
      playerIdsByPair: tournament.pairs.map((pair) => [pair.menPlayerId, pair.womenPlayerId]),
      players: tournament.players.map(({ id, name, club }) => ({ id, name, club })),
      matches: tournament.matches,
      groups: tournament.groups,
      phase: tournament.phase,
    };
  })()`);
  assert.deepEqual(reopenedClubEdit.pairOrder, ['pair-1', 'pair-2']);
  assert.deepEqual(reopenedClubEdit.playerIdsByPair, [['m1', 'w1'], ['m2', 'w2']]);
  assert.deepEqual(reopenedClubEdit.players, [
    { id: 'm1', name: 'Max', club: 'TTC Nord' },
    { id: 'w1', name: 'Mia', club: 'TTC Nord' },
    { id: 'm2', name: 'Moritz', club: 'TTC Süd' },
    { id: 'w2', name: 'Wanda', club: 'TTC Süd' },
  ]);
  assert.deepEqual(reopenedClubEdit.matches, completedGroupTournament.matches);
  assert.deepEqual(reopenedClubEdit.groups, completedGroupTournament.groups);
  assert.equal(reopenedClubEdit.phase, completedGroupTournament.phase);

  await seedTournament(liveGroupTournament);
  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`), 'the new pair editor during a live match');
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Theodor Tischtennis');
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Klara Turnierstart');
  const tournamentBeforeCancelledAddition = await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`);
  cdp.dialogs.length = 0;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.dialogs.some((message) => message.includes('einschließlich laufender Spiele und aller Ergebnisse zurücksetzen')),
    'the warning before adding a pair during a live match',
  );
  assert.deepEqual(cdp.dialogs, [
    'Paar hinzufügen und den vorhandenen Spielplan einschließlich laufender Spiele und aller Ergebnisse zurücksetzen?',
  ]);
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    tournamentBeforeCancelledAddition,
    'cancelling the live-match warning must preserve the existing pairs and live match',
  );
  cdp.dialogResponses.push(true);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      return tournament.pairs.length === 3
        && tournament.players.some((player) => player.name === 'Theodor Tischtennis')
        && tournament.matches.length === 0
        && tournament.groups.length === 0
        && tournament.phase === 'setup';
    })()`),
    'the confirmed pair addition to clear the old schedule',
  );

  const liveKnockoutTournament = structuredClone(liveGroupTournament);
  liveKnockoutTournament.phase = 'knockout';
  liveKnockoutTournament.qualifiedIds = ['m1', 'w1', 'm2', 'w2'];
  liveKnockoutTournament.matches[0] = {
    ...liveKnockoutTournament.matches[0],
    id: 'live-knockout-match',
    stage: 'knockout',
    groupId: null,
  };
  await seedTournament(liveKnockoutTournament);
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`),
    'the pair editor during a live knockout match',
  );
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Max KO Neu');
  const tournamentBeforeCancelledKnockoutEdit = await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`);
  cdp.dialogs.length = 0;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.dialogs.some((message) => message.includes('einschließlich laufender Spiele und aller Ergebnisse zurückgesetzt')),
    'the warning before editing a pair during a live knockout match',
  );
  assert.deepEqual(cdp.dialogs, [
    'Beim Ändern dieses Paars wird der vorhandene Spielplan einschließlich laufender Spiele und aller Ergebnisse zurückgesetzt. Fortfahren?',
  ]);
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    tournamentBeforeCancelledKnockoutEdit,
    'cancelling the knockout warning must preserve the pair and bracket match',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]')?.value`),
    'Max KO Neu',
    'cancelling the knockout warning should leave the edit available',
  );
  cdp.dialogResponses.push(true);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`(() => {
      const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
      return tournament.players.some((player) => player.name === 'Max KO Neu')
        && tournament.matches.length === 0
        && tournament.groups.length === 0
        && tournament.phase === 'setup';
    })()`),
    'the confirmed knockout pair edit to reset the bracket schedule',
  );
});

test('monitor route restores a downloaded backup or saves an explicit blank tournament', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/monitor`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-monitor-recovery-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
      const response = await fetch(appUrl);
      return response.ok;
    } catch {
      return false;
    }
  }, 'the app server');
  browser = spawn(chromiumPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the monitor browser tab');

  cdp = createCdpClient(target.webSocketDebuggerUrl);
  const evaluate = cdp.evaluate.bind(cdp);
  cdp.evaluate = (expression) => evaluate(expression.replaceAll(
    'tt-turnier-state-v2',
    'tt-turnier-tournament-v1-pair-editor-test',
  ));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(() => cdp.evaluate(`document.querySelector('.monitor-shell') !== null`), 'the monitor screen');

  const unreadableValue = '{malformed active monitor tournament';
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
      activeId: 'pair-editor-test',
      workspaces: [{ id: 'pair-editor-test', name: 'Pair editor test' }],
    }))});
    localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(unreadableValue)});
    localStorage.removeItem('tt-turnier-recovery-v1');`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`),
    'the damaged-tournament dialog on the monitor',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    unreadableValue,
    'damaged data should remain unchanged while the monitor recovery dialog is open',
  );

  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-startup-backup"]');
    const transfer = new DataTransfer();
    const file = new File(['unreadable backup'], 'monitor-nicht-lesbar.json', { type: 'application/json' });
    Object.defineProperty(file, 'text', {
      value: async () => { throw new Error('Simulated file read failure'); },
    });
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]') !== null`),
    'the monitor startup backup read error',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]').textContent
      === 'Die ausgewählte Sicherungsdatei konnte nicht gelesen werden. Bitte wähle eine andere JSON-Sicherung oder fahre mit einem leeren Turnier fort.'`),
    true,
    'the monitor route should show the startup read-error guidance',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2') === ${JSON.stringify(unreadableValue)}
      && ['button-select-startup-backup', 'button-continue-blank']
        .every((testId) => document.querySelector('[data-testid="' + testId + '"]') !== null)
      && document.querySelector('[data-testid="button-confirm-startup-backup"]') === null`),
    true,
    'a monitor read failure must preserve unreadable data and leave valid recovery choices available',
  );

  const fileBackup = JSON.parse(recoveryBackup());
  fileBackup.tournament.players = [
    { id: 'monitor-m1', name: 'Max Wiederhergestellt', category: 'men', groupId: 'monitor-group' },
    { id: 'monitor-w1', name: 'Mia Wiederhergestellt', category: 'women', groupId: 'monitor-group' },
    { id: 'monitor-m2', name: 'Moritz Wiederhergestellt', category: 'men', groupId: 'monitor-group' },
    { id: 'monitor-w2', name: 'Wanda Wiederhergestellt', category: 'women', groupId: 'monitor-group' },
  ];
  fileBackup.tournament.pairs = [
    { id: 'monitor-pair-1', menPlayerId: 'monitor-m1', womenPlayerId: 'monitor-w1', groupId: 'monitor-group' },
    { id: 'monitor-pair-2', menPlayerId: 'monitor-m2', womenPlayerId: 'monitor-w2', groupId: 'monitor-group' },
  ];
  fileBackup.tournament.groups = [{ id: 'monitor-group', name: 'Gruppe A' }];
  fileBackup.tournament.matches = [{
    id: 'monitor-restored-match',
    stage: 'group',
    round: 1,
    groupId: 'monitor-group',
    side1: ['monitor-m1', 'monitor-w1'],
    side2: ['monitor-m2', 'monitor-w2'],
    status: 'completed',
    sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 9 }],
    winnerSide: 1,
    tableNumber: 1,
  }];
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-startup-backup"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(JSON.stringify(fileBackup))}], 'monitor-backup.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="startup-backup-preview"]') !== null
      && document.querySelector('[data-testid="button-confirm-startup-backup"]') !== null`),
    'the downloaded backup preview',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    unreadableValue,
    'previewing a downloaded backup should not overwrite the damaged tournament',
  );
  await cdp.evaluate(`window.originalStorageSetItemDescriptor = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    Object.defineProperty(Storage.prototype, 'setItem', {
      configurable: true,
      writable: true,
      value() { throw new DOMException('Storage is full', 'QuotaExceededError'); },
    });
    true;`);
  await clickElement(cdp, '[data-testid="button-confirm-startup-backup"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]')?.textContent.includes('nicht gespeichert')`),
    'a clear monitor backup-save failure warning',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-confirm-startup-backup"]') !== null
      && localStorage.getItem('tt-turnier-state-v2') === ${JSON.stringify(unreadableValue)}`),
    true,
    'a failed monitor backup save must preserve the recovery dialog and damaged source data',
  );
  await cdp.evaluate(`Object.defineProperty(Storage.prototype, 'setItem', window.originalStorageSetItemDescriptor);
    delete window.originalStorageSetItemDescriptor;
    true;`);
  await clickElement(cdp, '[data-testid="button-confirm-startup-backup"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && JSON.parse(localStorage.getItem('tt-turnier-state-v2'))?.players?.[0]?.name
        === 'Max Wiederhergestellt'
      && document.querySelector('[data-testid="monitor-round-match-monitor-restored-match"]') !== null
      && document.querySelector('[data-testid="monitor-round-match-monitor-restored-match"]').textContent.includes('Max Wiederhergestellt')
      && document.querySelector('[data-testid="monitor-round-match-monitor-restored-match"]').textContent.includes('Mia Wiederhergestellt')
      && document.querySelector('[data-testid="monitor-round-match-monitor-restored-match"]').textContent.includes('Moritz Wiederhergestellt')
      && document.querySelector('[data-testid="monitor-round-match-monitor-restored-match"]').textContent.includes('Wanda Wiederhergestellt')
      && document.querySelector('[data-testid="monitor-round-match-monitor-restored-match"]').textContent.includes('Ergebnis: 2:0 Sätze')
      && document.querySelector('[data-testid="monitor-round-match-monitor-restored-match"]').textContent.includes('11:7 · 11:9')`),
    'the selected backup to be saved after the recovery dialog closes',
  );
  assert.equal(
    await cdp.evaluate(`window.location.pathname === '/monitor'
      && document.querySelector('.monitor-shell') !== null`),
    true,
    'restoring a downloaded backup should keep the monitor route open',
  );

  await cdp.evaluate(`localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(unreadableValue)});
    localStorage.removeItem('tt-turnier-recovery-v1');`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null`),
    'the monitor recovery dialog before the blank choice',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-state-v2')`),
    unreadableValue,
    'the damaged tournament should remain unchanged until the blank option is chosen',
  );
  await cdp.evaluate(`window.originalStorageSetItemDescriptor = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    Object.defineProperty(Storage.prototype, 'setItem', {
      configurable: true,
      writable: true,
      value(key, value) {
        if (key === 'tt-turnier-workspaces-v1') throw new DOMException('Storage is full', 'QuotaExceededError');
        return window.originalStorageSetItemDescriptor.value.call(this, key, value);
      },
    });
    true;`);
  await clickElement(cdp, '[data-testid="button-continue-blank"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="text-startup-backup-error"]')?.textContent.includes('leere Turnier konnte nicht gespeichert werden')`),
    'a clear monitor blank-tournament save failure warning',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="alert-unreadable-tournament"]') !== null
      && document.querySelector('[data-testid="button-continue-blank"]') !== null
      && localStorage.getItem('tt-turnier-state-v2') === ${JSON.stringify(unreadableValue)}`),
    true,
    'a failed blank-tournament save must preserve the recovery dialog and damaged source data',
  );
  await cdp.evaluate(`Object.defineProperty(Storage.prototype, 'setItem', window.originalStorageSetItemDescriptor);
    delete window.originalStorageSetItemDescriptor;
    true;`);
  await clickElement(cdp, '[data-testid="button-continue-blank"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="alert-unreadable-tournament"]')
      && (() => {
        const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
        return tournament?.name === ''
          && tournament?.players?.length === 0
          && tournament?.pairs?.length === 0
          && tournament?.groups?.length === 0
          && tournament?.matches?.length === 0
          && tournament?.qualifiedIds?.length === 0;
      })()`),
    'the blank tournament to be saved after the explicit choice',
  );
  assert.equal(
    await cdp.evaluate(`window.location.pathname === '/monitor'
      && document.querySelector('.monitor-shell') !== null`),
    true,
    'continuing with a blank tournament should keep the monitor route open',
  );
});

test('settings backup read failure preserves the active tournament and allows retry', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/settings`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-settings-backup-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
      const response = await fetch(appUrl);
      return response.ok;
    } catch {
      return false;
    }
  }, 'the settings app server');
  browser = spawn(chromiumPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the settings browser tab');

  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-import-backup"]') !== null`),
    'the settings page',
  );

  const currentTournament = {
    name: 'Aktuelles Hallenturnier',
    date: '2026-11-14',
    venue: 'Sporthalle Nord',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [{ id: 'active-player', name: 'Aktive Spielerin', club: '', category: 'women', groupId: '' }],
    pairs: [],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };
  const currentTournamentRaw = JSON.stringify(currentTournament);
  const recoveryHistoryBeforeImport = Array.from({ length: 5 }, (_, index) => {
    const savedAt = new Date(Date.UTC(2020, 0, index + 1)).toISOString();
    return {
      savedAt,
      raw: JSON.stringify({
        format: 'tt-turnier-backup',
        version: 1,
        exportedAt: savedAt,
        tournament: { ...currentTournament, name: `Gespeicherte Kopie ${index}` },
      }),
    };
  }).reverse();
  const recoveryHistoryBeforeImportRaw = JSON.stringify(recoveryHistoryBeforeImport);
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'settings-backup-test',
    workspaces: [{ id: 'settings-backup-test', name: currentTournament.name }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-settings-backup-test', ${JSON.stringify(currentTournamentRaw)});
    localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(recoveryHistoryBeforeImportRaw)});`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-import-backup-file"]') !== null
      && document.querySelector('[data-testid="button-import-backup"]') !== null
      && JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-settings-backup-test'))?.name === 'Aktuelles Hallenturnier'`),
    'the seeded active tournament',
  );

  const uploadFile = async (contents, fileName, unreadable = false) => cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    const file = new File([${JSON.stringify(contents)}], ${JSON.stringify(fileName)}, { type: 'application/json' });
    ${unreadable ? `Object.defineProperty(file, 'text', {
      value: async () => { throw new Error('Simulated file read failure'); },
    });` : ''}
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);

  await uploadFile('unreadable backup', 'nicht-lesbar.json', true);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-import-error"]') !== null`),
    'the settings backup read error',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-import-error"]').textContent`),
    /wähle eine andere JSON-Sicherung.*aktuelle Turnier bleibt unverändert/,
    'the error should explain how to retry and reassure users their tournament stays unchanged',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') === null
      && localStorage.getItem('tt-turnier-tournament-v1-settings-backup-test') === ${JSON.stringify(currentTournamentRaw)}`),
    true,
    'a file read failure must not preview or replace the active tournament',
  );

  await uploadFile(recoveryBackup(), 'lesbare-sicherung.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null
      && document.querySelector('[data-testid="backup-import-error"]') === null`),
    'a different readable backup to open after the read failure',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-settings-backup-test') === ${JSON.stringify(currentTournamentRaw)}`),
    true,
    'selecting another backup should still leave the active tournament unchanged until confirmation',
  );

  const invalidSchema = JSON.parse(recoveryBackup());
  invalidSchema.tournament.tableCount = 'vier';
  await uploadFile(JSON.stringify(invalidSchema), 'ungueltiges-schema.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-import-error"]') !== null
      && document.querySelector('[data-testid="backup-comparison"]') === null`),
    'the actionable invalid-schema message',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-import-error"]').textContent`),
    /Sicherung ist ungültig.*Anzahl der Tische/s,
    'the validation error should identify the invalid field',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-settings-backup-test') === ${JSON.stringify(currentTournamentRaw)}
      && localStorage.getItem('tt-turnier-recovery-v1') === ${JSON.stringify(recoveryHistoryBeforeImportRaw)}`),
    true,
    'an invalid-schema backup must neither replace the tournament nor change the full recovery history',
  );

  const storageBeforeUnconfirmedFullHistoryPreview = await cdp.evaluate(`Object.fromEntries(
    Object.keys(localStorage)
      .filter((key) => key.startsWith('tt-turnier-'))
      .sort()
      .map((key) => [key, localStorage.getItem(key)]),
  )`);
  await uploadFile(recoveryBackup(), 'lesbare-sicherung.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null
      && document.querySelector('[data-testid="backup-import-error"]') === null`),
    'the valid backup preview after the schema error',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-settings-backup-test') === ${JSON.stringify(currentTournamentRaw)}
      && localStorage.getItem('tt-turnier-recovery-v1') === ${JSON.stringify(recoveryHistoryBeforeImportRaw)}
      && document.querySelector('[data-testid="recovery-eviction-warning"]') !== null`),
    true,
    'opening the preview should leave the active tournament and full history untouched while showing the eviction warning',
  );
  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') === null`),
    'the unconfirmed backup preview to close',
  );
  assert.deepEqual(
    await cdp.evaluate(`Object.fromEntries(
      Object.keys(localStorage)
        .filter((key) => key.startsWith('tt-turnier-'))
        .sort()
        .map((key) => [key, localStorage.getItem(key)]),
    )`),
    storageBeforeUnconfirmedFullHistoryPreview,
    'closing an unconfirmed preview must leave the active tournament and every recovery copy unchanged',
  );
  assert.deepEqual(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-recovery-v1')).map((copy) => JSON.parse(copy.raw).tournament.name)`),
    ['Gespeicherte Kopie 4', 'Gespeicherte Kopie 3', 'Gespeicherte Kopie 2', 'Gespeicherte Kopie 1', 'Gespeicherte Kopie 0'],
    'closing the preview must preserve every full-history recovery copy in order',
  );

  const repairableBackup = JSON.stringify({
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-11-14T12:00:00.000Z',
    tournament: {
      name: 'Sicherung mit fehlendem Paarmitglied',
      date: '2026-11-14',
      venue: '',
      tableCount: 4,
      groupRounds: 3,
      qualifiersPerGroup: 2,
      phase: 'setup',
      players: [
        { id: 'replacement-men', name: 'Ersatzspieler', category: 'men', groupId: '' },
        { id: 'paired-women', name: 'Paarpartnerin', category: 'women', groupId: '' },
      ],
      pairs: [{ id: 'repair-pair', menPlayerId: 'missing-men', womenPlayerId: 'paired-women', groupId: '' }],
      groups: [],
      matches: [],
      qualifiedIds: [],
    },
  });
  const storageBeforeRepairCancellation = await cdp.evaluate(`Object.fromEntries(
    Object.keys(localStorage)
      .filter((key) => key.startsWith('tt-turnier-'))
      .sort()
      .map((key) => [key, localStorage.getItem(key)]),
  )`);
  await uploadFile(repairableBackup, 'sicherung-mit-fehlendem-paarmitglied.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-pair-repair"]') !== null
      && document.querySelector('[data-testid="select-backup-repair-missing-men"]') !== null`),
    'the backup preview that needs a pair-member repair',
  );
  await cdp.evaluate(`(() => {
    const select = document.querySelector('[data-testid="select-backup-repair-missing-men"]');
    select.value = 'replacement-men';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await clickElement(cdp, '[data-testid="button-apply-backup-pair-repairs"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-pair-repair"]') === null
      && document.querySelector('[data-testid="button-download-repaired-backup"]') !== null
      && document.querySelector('[data-testid="backup-comparison"]')?.textContent.includes('Ersatzspieler')`),
    'the repaired backup preview',
  );
  assert.deepEqual(
    await cdp.evaluate(`Object.fromEntries(
      Object.keys(localStorage)
        .filter((key) => key.startsWith('tt-turnier-'))
        .sort()
        .map((key) => [key, localStorage.getItem(key)]),
    )`),
    storageBeforeRepairCancellation,
    'applying the repair must not write the active tournament or recovery history',
  );
  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') === null`),
    'the repaired backup preview to close after cancellation',
  );
  assert.deepEqual(
    await cdp.evaluate(`Object.fromEntries(
      Object.keys(localStorage)
        .filter((key) => key.startsWith('tt-turnier-'))
        .sort()
        .map((key) => [key, localStorage.getItem(key)]),
    )`),
    storageBeforeRepairCancellation,
    'cancelling after pair-member repair must preserve the active tournament and every recovery copy',
  );
  assert.deepEqual(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-recovery-v1')).map((copy) => JSON.parse(copy.raw).tournament.name)`),
    ['Gespeicherte Kopie 4', 'Gespeicherte Kopie 3', 'Gespeicherte Kopie 2', 'Gespeicherte Kopie 1', 'Gespeicherte Kopie 0'],
    'cancelling after repair must retain all recovery copies in their original order',
  );

  for (const closeMethod of ['Escape', 'the dialog close control']) {
    await uploadFile(recoveryBackup(), 'lesbare-sicherung.json');
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null
        && document.querySelector('[data-testid="recovery-eviction-warning"]') !== null`),
      `the valid full-history backup preview before closing with ${closeMethod}`,
    );
    const storageBeforeUnexpectedPreviewClose = await cdp.evaluate(`Object.fromEntries(
      Object.keys(localStorage)
        .filter((key) => key.startsWith('tt-turnier-'))
        .sort()
        .map((key) => [key, localStorage.getItem(key)]),
    )`);

    if (closeMethod === 'Escape') {
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
    } else {
      await clickElement(cdp, '[data-testid="button-close-modal"]');
    }

    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') === null`),
      `the backup preview to close with ${closeMethod}`,
    );
    assert.deepEqual(
      await cdp.evaluate(`Object.fromEntries(
        Object.keys(localStorage)
          .filter((key) => key.startsWith('tt-turnier-'))
          .sort()
          .map((key) => [key, localStorage.getItem(key)]),
      )`),
      storageBeforeUnexpectedPreviewClose,
      `closing the unconfirmed preview with ${closeMethod} must preserve the active tournament and exact recovery history`,
    );
    assert.equal(
      await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-settings-backup-test') === ${JSON.stringify(currentTournamentRaw)}
        && localStorage.getItem('tt-turnier-recovery-v1') === ${JSON.stringify(recoveryHistoryBeforeImportRaw)}`),
      true,
      `closing the unconfirmed preview with ${closeMethod} must keep the active tournament and full recovery history unchanged`,
    );
  }

  await uploadFile(recoveryBackup(), 'lesbare-sicherung.json');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null
      && document.querySelector('[data-testid="backup-import-error"]') === null`),
    'the valid backup preview after cancelling the unconfirmed preview',
  );
  const storageBeforeDeclinedFullHistoryReplacement = await cdp.evaluate(`Object.fromEntries(
    Object.keys(localStorage)
      .filter((key) => key.startsWith('tt-turnier-'))
      .sort()
      .map((key) => [key, localStorage.getItem(key)]),
  )`);
  const recoveryHistoryBeforeDeclinedFullHistoryReplacement = await cdp.evaluate(`localStorage.getItem('tt-turnier-recovery-v1')`);
  const dialogCountBeforeDeclinedFullHistoryReplacement = cdp.dialogs.length;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.dialogs.length === dialogCountBeforeDeclinedFullHistoryReplacement + 1,
    'the full-history replacement confirmation',
  );
  assert.match(
    cdp.dialogs[dialogCountBeforeDeclinedFullHistoryReplacement],
    /aktuelle Turnierdatei wird durch die Sicherung ersetzt[\s\S]*Wiederherstellungsverlauf ist auf 5 Kopien begrenzt[\s\S]*Gespeicherte Kopie 0/,
    'the replacement confirmation should name the oldest recovery copy that would be removed',
  );
  assert.deepEqual(
    await cdp.evaluate(`Object.fromEntries(
      Object.keys(localStorage)
        .filter((key) => key.startsWith('tt-turnier-'))
        .sort()
        .map((key) => [key, localStorage.getItem(key)]),
    )`),
    storageBeforeDeclinedFullHistoryReplacement,
    'declining the full-history warning must leave the active tournament and every saved copy unchanged',
  );
  assert.deepEqual(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-recovery-v1')).map((copy) => JSON.parse(copy.raw).tournament.name)`),
    ['Gespeicherte Kopie 4', 'Gespeicherte Kopie 3', 'Gespeicherte Kopie 2', 'Gespeicherte Kopie 1', 'Gespeicherte Kopie 0'],
    'all five recovery copies must remain in their original order after declining',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-recovery-v1')`),
    recoveryHistoryBeforeDeclinedFullHistoryReplacement,
    'declining must preserve the exact recovery-history bytes',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null
      && document.querySelector('[data-testid="backup-preview-import-error"]') === null`),
    true,
    'the backup preview should remain available after declining',
  );

  await cdp.evaluate(`window.__recoveryImportSetItemDescriptor = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    Object.defineProperty(Storage.prototype, 'setItem', {
      ...window.__recoveryImportSetItemDescriptor,
      value(key, value) {
        if (key === 'tt-turnier-recovery-v1') throw new DOMException('Storage is full', 'QuotaExceededError');
        return window.__recoveryImportSetItemDescriptor.value.call(this, key, value);
      },
    });
    true;`);
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]') !== null`),
    'the recovery-copy save failure inside the preview',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]').textContent`),
    /Wiederherstellungskopie konnte nicht gespeichert werden.*versuche es erneut/,
    'the recovery error should explain how to retry after storage recovers',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null
      && localStorage.getItem('tt-turnier-tournament-v1-settings-backup-test') === ${JSON.stringify(currentTournamentRaw)}
      && localStorage.getItem('tt-turnier-recovery-v1') === ${JSON.stringify(recoveryHistoryBeforeImportRaw)}`),
    true,
    'a recovery-copy save failure must preserve the active tournament and every copy in the full history',
  );

  await cdp.evaluate(`Object.defineProperty(Storage.prototype, 'setItem', window.__recoveryImportSetItemDescriptor);
    Object.defineProperty(Storage.prototype, 'setItem', {
      ...window.__recoveryImportSetItemDescriptor,
      value(key, value) {
        if (key === 'tt-turnier-tournament-v1-settings-backup-test') throw new DOMException('Storage is full', 'QuotaExceededError');
        return window.__recoveryImportSetItemDescriptor.value.call(this, key, value);
      },
    });
    true;`);
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]') !== null
      && document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the active-tournament save failure inside the preview',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-preview-import-error"]').textContent`),
    /importierte Turnier konnte nicht gespeichert werden.*bisherige Turnier bleibt aktiv.*versuche es erneut/,
    'the import error should confirm the old tournament remains active and explain how to retry',
  );
  const historyAfterFailedImportRaw = await cdp.evaluate(`localStorage.getItem('tt-turnier-recovery-v1')`);
  assert.deepEqual(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-recovery-v1')).map((copy) => JSON.parse(copy.raw).tournament.name)`),
    ['Aktuelles Hallenturnier', 'Gespeicherte Kopie 4', 'Gespeicherte Kopie 3', 'Gespeicherte Kopie 2', 'Gespeicherte Kopie 1'],
    'saving the current tournament once should evict only the oldest copy from a full history',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-settings-backup-test') === ${JSON.stringify(currentTournamentRaw)}
      && document.querySelector('.brand-name')?.textContent.includes('Aktuelles Hallenturnier')
      && document.querySelector('[data-testid="status-toast"]')?.textContent !== 'Turniersicherung wurde geladen.'`),
    true,
    'a failed replacement save must leave the old tournament active and avoid a success message',
  );

  await cdp.evaluate(`Object.defineProperty(Storage.prototype, 'setItem', window.__recoveryImportSetItemDescriptor);
    true;`);
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-settings-backup-test'))?.name === 'Wiederhergestelltes Turnier'
      && localStorage.getItem('tt-turnier-recovery-v1') === ${JSON.stringify(historyAfterFailedImportRaw)}`),
    'the retry to save the selected backup without duplicating its recovery copy',
  );
  assert.deepEqual(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-recovery-v1')).map((copy) => JSON.parse(copy.raw).tournament.name)`),
    ['Aktuelles Hallenturnier', 'Gespeicherte Kopie 4', 'Gespeicherte Kopie 3', 'Gespeicherte Kopie 2', 'Gespeicherte Kopie 1'],
    'retrying after the tournament save recovers must not evict a second older copy',
  );
});

test('backup preview names qualified players and cancellation keeps the active tournament', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/settings`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-backup-qualification-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
  }, 'the backup preview app server');

  browser = spawn(chromiumPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
  ], { stdio: 'ignore' });
  const activePortPath = path.join(tempDirectory, 'DevToolsActivePort');
  const debugPort = await waitFor(async () => {
    try {
      const [value] = (await readFile(activePortPath, 'utf8')).split('\n');
      return Number(value) || false;
    } catch {
      return false;
    }
  }, 'Chromium remote debugging for backup preview');
  const target = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the backup preview browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const currentTournament = {
    name: 'Aktuelles Turnier',
    date: '2026-11-14',
    venue: 'Sporthalle',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'q1', name: 'Anna Alt', category: 'women', groupId: 'g1' },
      { id: 'q2', name: 'Berta Bleibt', category: 'women', groupId: 'g1' },
      { id: 'q3', name: 'Clara Neu', category: 'women', groupId: 'g1' },
    ],
    pairs: [],
    groups: [{ id: 'g1', name: 'Gruppe 1' }],
    matches: [],
    qualifiedIds: ['q1', 'q2'],
  };
  const backupTournament = {
    ...currentTournament,
    qualifiedIds: ['q2', 'q3'],
  };
  const currentRaw = JSON.stringify(currentTournament);
  const backupRaw = JSON.stringify({
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-11-16T12:00:00.000Z',
    tournament: backupTournament,
  });

  await waitFor(
    () => cdp.evaluate(`location.href === ${JSON.stringify(appUrl)}`),
    'the backup preview page to finish loading',
  );
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'tournament-1',
    workspaces: [{ id: 'tournament-1', name: currentTournament.name }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-tournament-1', ${JSON.stringify(currentRaw)});`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-import-backup-file"]') !== null
      && localStorage.getItem('tt-turnier-tournament-v1-tournament-1') === ${JSON.stringify(currentRaw)}`),
    'the active tournament before opening the backup preview',
  );
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(backupRaw)}], 'ko-qualifikation.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null
      || document.querySelector('[data-testid="backup-import-error"]') !== null`),
    'the backup qualification preview',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    true,
    await cdp.evaluate(`document.querySelector('[data-testid="backup-import-error"]')?.textContent ?? 'preview did not open'`),
  );

  assert.deepEqual(
    await cdp.evaluate(`({
      added: document.querySelector('[data-testid="backup-record-ko-qualifikation-added-q3"]')?.textContent,
      removed: document.querySelector('[data-testid="backup-record-ko-qualifikation-removed-q1"]')?.textContent,
      savedTournament: localStorage.getItem('tt-turnier-tournament-v1-tournament-1'),
    })`),
    {
      added: 'Neu: Clara Neu',
      removed: 'Entfernt: Anna Alt',
      savedTournament: currentRaw,
    },
    'the preview should show named qualification changes without saving the backup',
  );
  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') === null`),
    'the backup preview to close after cancellation',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-tournament-1')`),
    currentRaw,
    'cancelling the preview must preserve the active tournament',
  );
});

test('recovery preview warns about swapped letters, can be cancelled, and can be intentionally loaded', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/settings`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-recovery-name-warning-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
  }, 'the recovery name-warning app server');

  browser = spawn(chromiumPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
  ], { stdio: 'ignore' });
  const activePortPath = path.join(tempDirectory, 'DevToolsActivePort');
  const debugPort = await waitFor(async () => {
    try {
      const [value] = (await readFile(activePortPath, 'utf8')).split('\n');
      return Number(value) || false;
    } catch {
      return false;
    }
  }, 'Chromium remote debugging for recovery name warning');
  const target = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the recovery name-warning browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const currentTournament = {
    name: 'Aktuelles Turnier',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [{ id: 'm1', name: 'Moritz', category: 'men', groupId: '' }],
    pairs: [],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };
  const recoveryTournament = {
    ...currentTournament,
    players: [{ ...currentTournament.players[0], name: 'Mroitz' }],
  };
  const currentRaw = JSON.stringify(currentTournament);
  const recoveryRaw = JSON.stringify({
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-11-16T12:00:00.000Z',
    tournament: recoveryTournament,
  });
  const workspaceIndex = {
    activeId: 'tournament-1',
    workspaces: [{ id: 'tournament-1', name: currentTournament.name }],
  };
  const recoveryHistory = [{ id: 'saved-copy', savedAt: '2026-11-15T12:00:00.000Z', raw: recoveryRaw }];

  await waitFor(
    () => cdp.evaluate(`location.href === ${JSON.stringify(appUrl)}`),
    'the recovery name-warning page to finish loading',
  );
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify(workspaceIndex))});
    localStorage.setItem('tt-turnier-tournament-v1-tournament-1', ${JSON.stringify(currentRaw)});
    localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(JSON.stringify(recoveryHistory))});`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-preview-recovery-0"]') !== null
      && localStorage.getItem('tt-turnier-tournament-v1-tournament-1') === ${JSON.stringify(currentRaw)}`),
    'the saved recovery copy and unchanged active tournament',
  );

  await clickElement(cdp, '[data-testid="button-preview-recovery-0"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-similar-name-warning"]')?.textContent.includes('Mroitz')
      && document.querySelector('[data-testid="backup-similar-name-warning"]')?.textContent.includes('Moritz')`),
    'the swapped-letter warning in the saved recovery preview',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-tournament-1')`),
    currentRaw,
    'previewing the recovery copy must not change the active tournament',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="button-confirm-backup-import"]').textContent`),
    /Namen geprüft/,
    'the organizer should have an explicit option to continue after reviewing the warning',
  );

  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') === null`),
    'the recovery preview to close after cancellation',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-tournament-1')`),
    currentRaw,
    'cancelling the recovery preview must preserve the active tournament',
  );

  await clickElement(cdp, '[data-testid="button-preview-recovery-0"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-similar-name-warning"]') !== null`),
    'the swapped-letter warning to appear again before intentional recovery',
  );
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-tournament-1'))?.players[0]?.name === 'Mroitz'`),
    'the organizer-approved recovery copy to replace the active tournament',
  );
  assert.ok(
    cdp.dialogs.some((message) => message.includes('aktuelle Turnierdatei')),
    'loading a recovery copy should retain the explicit replacement confirmation',
  );
});

test('settings downloads a recovery history that can restore one selected copy', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/settings`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-recovery-history-import-'));
  const downloadDirectory = path.join(tempDirectory, 'downloads');
  await mkdir(downloadDirectory);
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
  }, 'the recovery history settings server');
  browser = spawn(chromiumPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
  ], { stdio: 'ignore' });
  const activePortPath = path.join(tempDirectory, 'DevToolsActivePort');
  const debugPort = await waitFor(async () => {
    try {
      const [value] = (await readFile(activePortPath, 'utf8')).split('\n');
      return Number(value) || false;
    } catch {
      return false;
    }
  }, 'Chromium remote debugging for recovery history');
  const target = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the recovery history settings tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-import-recovery-history"]') !== null`),
    'the recovery history settings',
  );

  const makeBackup = (name) => JSON.stringify({
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-11-14T12:00:00.000Z',
    tournament: {
      name,
      date: '2026-11-14',
      venue: 'Sporthalle',
      tableCount: 4,
      groupRounds: 3,
      qualifiersPerGroup: 2,
      phase: 'setup',
      players: [],
      pairs: [],
      groups: [],
      matches: [],
      qualifiedIds: [],
    },
  });
  const current = makeBackup('Aktuelles Turnier');
  const currentTournament = JSON.parse(current).tournament;
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'recovery-history-import',
    workspaces: [{ id: 'recovery-history-import', name: currentTournament.name }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-recovery-history-import', ${JSON.stringify(JSON.stringify(currentTournament))});`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-import-backup-file"]') !== null
      && localStorage.getItem('tt-turnier-tournament-v1-recovery-history-import') === ${JSON.stringify(JSON.stringify(currentTournament))}`),
    'the seeded current tournament',
  );

  const importBackup = async (raw, fileName) => {
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="input-import-backup-file"]');
      const transfer = new DataTransfer();
      transfer.items.add(new File([${JSON.stringify(raw)}], ${JSON.stringify(fileName)}, { type: 'application/json' }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
      `the ${fileName} preview`,
    );
    await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
    const name = JSON.parse(raw).tournament.name;
    await waitFor(
      () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-recovery-history-import'))?.name === ${JSON.stringify(name)}`),
      `the ${name} tournament to be imported`,
    );
  };

  await importBackup(makeBackup('Erste importierte Version'), 'erste-version.json');
  await importBackup(makeBackup('Zweite importierte Version'), 'zweite-version.json');
  const beforeDownload = await cdp.evaluate(`({
    current: localStorage.getItem('tt-turnier-tournament-v1-recovery-history-import'),
    copies: JSON.parse(localStorage.getItem('tt-turnier-recovery-v1')).map(({ raw }) => JSON.parse(raw).tournament.name),
  })`);
  assert.equal(JSON.parse(beforeDownload.current).name, 'Zweite importierte Version');
  assert.deepEqual(beforeDownload.copies, ['Erste importierte Version', 'Aktuelles Turnier']);

  const damagedHistoryRaw = await cdp.evaluate(`(() => {
    const key = 'tt-turnier-recovery-v1';
    const copies = JSON.parse(localStorage.getItem(key));
    copies.splice(1, 0, { savedAt: '2026-11-17T12:00:00.000Z', raw: '{beschädigte Sicherung' });
    localStorage.setItem(key, JSON.stringify(copies));
    return localStorage.getItem(key);
  })()`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="recovery-history-unreadable"]') !== null
      && document.querySelectorAll('[data-testid^="recovery-copy-"]').length === 2`),
    'the damaged-copy warning alongside both readable recovery copies',
  );
  const damagedHistoryState = await cdp.evaluate(`({
    warning: document.querySelector('[data-testid="recovery-history-unreadable"]').textContent,
    current: localStorage.getItem('tt-turnier-tournament-v1-recovery-history-import'),
  })`);
  assert.match(damagedHistoryState.warning, /Wiederherstellungskopie kann nicht gelesen werden/);
  assert.match(damagedHistoryState.warning, /Das aktuelle Turnier bleibt unverändert/);
  assert.equal(
    damagedHistoryState.current,
    beforeDownload.current,
    'showing a damaged recovery-copy warning must not overwrite the active tournament',
  );

  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDirectory });
  await clickElement(cdp, '[data-testid="button-download-recovery-history"]');
  const download = await waitFor(async () => {
    const files = await readdir(downloadDirectory);
    const fileName = files.find((name) => /^turnier-wiederherstellungsverlauf-\d{4}-\d{2}-\d{2}\.zip$/.test(name));
    if (!fileName) return false;
    return { fileName, bytes: await readFile(path.join(downloadDirectory, fileName)) };
  }, 'the recovery history ZIP download');
  assert.match(download.fileName, /^turnier-wiederherstellungsverlauf-\d{4}-\d{2}-\d{2}\.zip$/);
  const archiveEntries = readStoredZipEntries(download.bytes.buffer.slice(
    download.bytes.byteOffset,
    download.bytes.byteOffset + download.bytes.byteLength,
  ));
  assert.equal(archiveEntries.length, 2);
  archiveEntries.forEach(({ name }, index) => {
    assert.match(name, new RegExp(`^wiederherstellung-${String(index + 1).padStart(2, '0')}-\\d{4}-\\d{2}-\\d{2}\\.json$`));
  });
  assert.deepEqual(archiveEntries.map(({ raw }) => {
    const backup = JSON.parse(raw);
    return {
      format: backup.format,
      version: backup.version,
      nameInBackup: backup.tournament.name,
    };
  }), [
    { format: 'tt-turnier-backup', version: 1, nameInBackup: 'Erste importierte Version' },
    { format: 'tt-turnier-backup', version: 1, nameInBackup: 'Aktuelles Turnier' },
  ]);

  const uploadHistory = async () => cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-recovery-history"]');
    const transfer = new DataTransfer();
    const bytes = Uint8Array.from(atob(${JSON.stringify(download.bytes.toString('base64'))}), (character) => character.charCodeAt(0));
    transfer.items.add(new File([bytes], ${JSON.stringify(download.fileName)}, { type: 'application/zip' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await uploadHistory();
  await waitFor(
    () => cdp.evaluate(`document.querySelectorAll('[data-testid^="recovery-archive-entry-"]').length === 2`),
    'the two imported recovery copies to be listed',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-recovery-history-import') === ${JSON.stringify(beforeDownload.current)}`),
    true,
    'reviewing the archive must not replace the active tournament',
  );
  await clickElement(cdp, '[data-testid="button-preview-archive-entry-0"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the first archived copy preview',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]').parentElement.textContent`),
    /Erste importierte Version/,
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-recovery-history-import') === ${JSON.stringify(beforeDownload.current)}
      && localStorage.getItem('tt-turnier-recovery-v1') === ${JSON.stringify(damagedHistoryRaw)}`),
    true,
    'opening an archived copy for review must preserve the current tournament and every saved copy',
  );
  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') === null`),
    'the archived copy preview to cancel without restoring',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-recovery-history-import') === ${JSON.stringify(beforeDownload.current)}`),
    true,
    'cancelling the preview must keep the active tournament unchanged',
  );

  await uploadHistory();
  await waitFor(
    () => cdp.evaluate(`document.querySelectorAll('[data-testid^="recovery-archive-entry-"]').length === 2`),
    'the recovery archive to reopen',
  );
  await clickElement(cdp, '[data-testid="button-preview-archive-entry-1"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the selected older archived copy preview',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]').parentElement.textContent`),
    /Aktuelles Turnier/,
  );
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-recovery-history-import'))?.name === 'Aktuelles Turnier'`),
    'the selected archived copy to restore after confirmation',
  );
  const afterRestore = await cdp.evaluate(`({
    current: JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-recovery-history-import')).name,
    copies: JSON.parse(localStorage.getItem('tt-turnier-recovery-v1')).map(({ raw }) => JSON.parse(raw).tournament.name),
  })`);
  assert.equal(afterRestore.current, 'Aktuelles Turnier');
  assert.deepEqual(afterRestore.copies, [
    'Zweite importierte Version',
    'Erste importierte Version',
    'Aktuelles Turnier',
  ], 'restoring one bundled copy should retain the other local recovery copies');
});

test('bulk entry and pair editing reject canonical duplicates already in the roster', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-accent-duplicate-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  const evaluate = cdp.evaluate.bind(cdp);
  cdp.evaluate = (expression) => evaluate(expression.replaceAll(
    'tt-turnier-state-v2',
    'tt-turnier-tournament-v1-accent-duplicate-test',
  ));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const initialTournament = {
    name: 'Accent duplicate test',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [
      { id: 'm1', name: 'Max Beispiel', category: 'men', groupId: '' },
      { id: 'w1', name: 'Mia Beispiel', category: 'women', groupId: '' },
    ],
    pairs: [{ id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: '' }],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'accent-duplicate-test',
    workspaces: [{ id: 'accent-duplicate-test', name: 'Accent duplicate test' }],
  }))});
    localStorage.setItem('tt-turnier-state-v2', ${JSON.stringify(JSON.stringify(initialTournament))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]') !== null`),
    'the seeded participant pair',
  );

  const composedName = 'José Beispiel';
  const decomposedName = 'Jose\u0301 Beispiel';
  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the bulk pair editor for the initial registration',
  );
  await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', `${composedName};Begleitung Beispiel`);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')
      && JSON.parse(localStorage.getItem('tt-turnier-state-v2'))?.players.some((player) => player.name === ${JSON.stringify(composedName)})`),
    'the composed accented player to be registered',
  );
  const registeredRoster = await cdp.evaluate(`(() => ({
    saved: localStorage.getItem('tt-turnier-state-v2'),
    visiblePairs: Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
      .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent])),
  }))()`);

  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the bulk pair editor for the canonical duplicate',
  );
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 740,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', `${decomposedName};Weitere Begleitung`);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  const bulkWarning = `Name bereits vorhanden: ${decomposedName} (Zeile 1) (bereits registriert als: ${composedName})`;
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes(${JSON.stringify(bulkWarning)})`),
    'the bulk duplicate warning for the composed roster name',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => ({
      saved: localStorage.getItem('tt-turnier-state-v2'),
      visiblePairs: Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent])),
    }))()`),
    registeredRoster,
    'bulk entry must preserve saved and visible roster data after rejecting the decomposed spelling',
  );
  const longRepeatedName = 'EinAussergewoehnlichLangerSpielernameOhneLeerzeichenDamitErAufKleinenBildschirmenUmbricht';
  const blankLineDuplicatePaste = `${longRepeatedName};Partner Eins\n\n${longRepeatedName};Partner Zwei`;
  await setRawTextareaValue(cdp, '[data-testid="input-pair-list"]', blankLineDuplicatePaste);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  const blankLineWarning = `Name bereits vorhanden: ${longRepeatedName} (Zeilen 1 und 3)`;
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes(${JSON.stringify(blankLineWarning)})`),
    'the original pasted line numbers for a duplicate separated by a blank row',
  );
  const narrowDuplicateWarning = await cdp.evaluate(`(() => {
    const warning = document.querySelector('[data-testid="duplicate-name-warning"]');
    const dialog = document.querySelector('[role="dialog"]');
    return {
      viewportWidth: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      warning: {
        text: warning?.textContent,
        scrollWidth: warning?.scrollWidth,
        clientWidth: warning?.clientWidth,
        left: warning?.getBoundingClientRect().left,
        right: warning?.getBoundingClientRect().right,
      },
      dialog: {
        left: dialog?.getBoundingClientRect().left,
        right: dialog?.getBoundingClientRect().right,
      },
      pastedText: document.querySelector('[data-testid="input-pair-list"]')?.value,
      editorOpen: Boolean(document.querySelector('[data-testid="input-pair-list"]')),
    };
  })()`);
  assert.equal(narrowDuplicateWarning.viewportWidth, 360, 'the pasted duplicate warning should be checked at a phone-sized viewport');
  assert.ok(
    narrowDuplicateWarning.documentScrollWidth <= narrowDuplicateWarning.viewportWidth,
    `the page should not overflow horizontally while showing the duplicate warning: ${JSON.stringify(narrowDuplicateWarning)}`,
  );
  assert.ok(
    narrowDuplicateWarning.warning.scrollWidth <= narrowDuplicateWarning.warning.clientWidth + 1,
    `the long duplicate name and row references should wrap inside the warning: ${JSON.stringify(narrowDuplicateWarning.warning)}`,
  );
  assert.ok(
    narrowDuplicateWarning.warning.left >= 0
      && narrowDuplicateWarning.warning.right <= narrowDuplicateWarning.viewportWidth
      && narrowDuplicateWarning.dialog.left >= 0
      && narrowDuplicateWarning.dialog.right <= narrowDuplicateWarning.viewportWidth,
    `the warning should remain visible inside the phone viewport: ${JSON.stringify(narrowDuplicateWarning)}`,
  );
  assert.equal(narrowDuplicateWarning.editorOpen, true, 'the pair editor should remain open after the duplicate warning');
  assert.equal(narrowDuplicateWarning.pastedText, blankLineDuplicatePaste, 'the pasted content should remain unchanged after the warning');
  assert.deepEqual(
    await cdp.evaluate(`(() => ({
      saved: localStorage.getItem('tt-turnier-state-v2'),
      visiblePairs: Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent])),
    }))()`),
    registeredRoster,
    'rejecting the duplicate across blank lines must preserve saved and visible pairs',
  );
  await clickElement(cdp, '[data-testid="button-cancel-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
    'the bulk editor to close',
  );

  await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem('tt-turnier-state-v2'));
    tournament.players.push({
      id: 'legacy-exact-duplicate-jose',
      name: ${JSON.stringify(composedName)},
      category: 'women',
      groupId: '',
    });
    localStorage.setItem('tt-turnier-state-v2', JSON.stringify(tournament));
  })()`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-1"]') !== null`),
    'the roster with an exact-name legacy duplicate',
  );

  await clickElement(cdp, '[data-testid="button-edit-pair-pair-1"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]') !== null`),
    'the editor for the other registered pair',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  const rosterBeforeEdit = await cdp.evaluate(`(() => ({
    saved: localStorage.getItem('tt-turnier-state-v2'),
    visiblePairs: Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
      .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent])),
  }))()`);
  await replaceFocusedText(cdp, decomposedName);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  const editWarning = `Name bereits vorhanden: ${decomposedName} (bereits registriert als: ${composedName}, ${composedName})`;
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes(${JSON.stringify(editWarning)})`),
    'the pair editor duplicate warning for the decomposed spelling',
  );
  const duplicateContexts = await cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent`);
  assert.match(duplicateContexts, /Datensatz 1: Herrenfeld-Spieler · Paar 2 mit Begleitung Beispiel/);
  assert.match(duplicateContexts, /Datensatz 2: Damenfeld-Spielerin · nicht mit einem Paar verknüpft/);
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]') !== null`),
    'the pair editor should stay open after rejecting the canonical duplicate',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => ({
      saved: localStorage.getItem('tt-turnier-state-v2'),
      visiblePairs: Object.fromEntries([...document.querySelectorAll('[data-testid^="row-pair-"]')]
        .map((row) => [row.dataset.testid.replace('row-pair-', ''), row.textContent])),
    }))()`),
    rosterBeforeEdit,
    'pair editing must preserve saved and visible roster data after rejecting the decomposed spelling',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Mia Beispiel');
  assert.ok(
    await cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')?.textContent.includes(${JSON.stringify(editWarning)})`),
    'the duplicate context should remain visible while correcting the rejected name',
  );
  await clickElement(cdp, '[data-testid="button-dismiss-duplicate-warning"]');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')`), null);
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, decomposedName);
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]') !== null`),
    'the duplicate context to return for the successful-correction check',
  );
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Mia Beispiel');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]') === null
      || document.querySelector('[data-testid="similar-name-warning"]') !== null`),
    'the corrected name save or its similar-name confirmation',
  );
  if (await cdp.evaluate(`document.querySelector('[data-testid="similar-name-warning"]') !== null`)) {
    await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-woman"]') === null`),
    'the corrected pair edit to save',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="duplicate-name-warning"]')`),
    null,
    'saving the corrected name should clear the duplicate context',
  );
});

test('pair edits preserve shared women and keep group assignments consistent', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-pair-edit-invariants-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config',
    'vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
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
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${tempDirectory}`,
    'about:blank',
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      if (!response.ok) return false;
      return response.json();
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  const evaluate = cdp.evaluate.bind(cdp);
  cdp.evaluate = (expression) => evaluate(expression.replaceAll(
    'tt-turnier-state-v2',
    'tt-turnier-tournament-v1-pair-editor-invariants-test',
  ));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const seedTournament = async (tournament) => {
    await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
      activeId: 'pair-editor-invariants-test',
      workspaces: [{ id: 'pair-editor-invariants-test', name: 'Pair editor invariants' }],
    }))});
      localStorage.setItem('tt-turnier-tournament-v1-pair-editor-invariants-test', ${JSON.stringify(JSON.stringify(tournament))});`);
    await navigateFresh(cdp, appUrl);
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]') !== null`),
      'the seeded pair roster',
    );
  };
  const tournamentBase = {
    name: 'Paarbearbeitung',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [
      { id: 'm1', name: 'Max Original', category: 'men', groupId: '' },
      { id: 'w1', name: 'Mia Original', category: 'women', groupId: '' },
      { id: 'm2', name: 'Moritz Original', category: 'men', groupId: '' },
      { id: 'w2', name: 'Wanda Original', category: 'women', groupId: '' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: '' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: '' },
    ],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };

  const groupedTournament = structuredClone(tournamentBase);
  groupedTournament.phase = 'groups';
  groupedTournament.groups = [{ id: 'group-1', name: 'Gruppe 1' }];
  groupedTournament.players = groupedTournament.players.map((player) => ({ ...player, groupId: 'group-1' }));
  groupedTournament.pairs = groupedTournament.pairs.map((pair) => ({ ...pair, groupId: 'group-1' }));
  groupedTournament.matches = [{
    id: 'group-edit-match',
    stage: 'group',
    round: 1,
    groupId: 'group-1',
    side1: ['m1', 'w1'],
    side2: ['m2', 'w2'],
    status: 'pending',
    sets: [],
    winnerSide: null,
    tableNumber: null,
  }];
  await seedTournament(groupedTournament);
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]')?.value === 'Moritz Original'`),
    'the grouped pair editor',
  );
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Klaus Neu');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  if (await cdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
    await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Klaus Neu')`),
    'the grouped pair name edit',
  );
  const afterGroupedEdit = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.equal(afterGroupedEdit.phase, 'setup');
  assert.deepEqual(afterGroupedEdit.groups, []);
  assert.deepEqual(afterGroupedEdit.matches, []);
  assert.ok(afterGroupedEdit.pairs.every((pair) => pair.groupId === ''));
  assert.ok(afterGroupedEdit.players.every((player) => player.groupId === ''));

  const sharedWomanTournament = structuredClone(tournamentBase);
  sharedWomanTournament.pairs[1] = {
    ...sharedWomanTournament.pairs[1],
    womenPlayerId: 'w1',
  };
  await seedTournament(sharedWomanTournament);
  await clickElement(cdp, '[data-testid="button-edit-pair-pair-2"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]')?.value === 'Moritz Original'
      && document.querySelector('[data-testid="input-pair-woman"]')?.value === 'Mia Original'`),
    'the pair editor with a shared woman',
  );
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Ralf Neu');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  if (await cdp.evaluate(`document.querySelector('[data-testid="button-accept-similar-names"]') !== null`)) {
    await clickElement(cdp, '[data-testid="button-accept-similar-names"]');
  }
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-2"]')?.textContent.includes('Ralf Neu')`),
    'the changed man name beside the shared woman',
  );
  const afterSharedWomanEdit = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-state-v2'))`);
  assert.equal(afterSharedWomanEdit.pairs.find((pair) => pair.id === 'pair-2')?.menPlayerId, 'm2');
  assert.equal(afterSharedWomanEdit.players.find((player) => player.id === 'm2')?.name, 'Ralf Neu');
  assert.equal(afterSharedWomanEdit.pairs.find((pair) => pair.id === 'pair-2')?.womenPlayerId, 'w1');
  assert.equal(afterSharedWomanEdit.pairs.find((pair) => pair.id === 'pair-1')?.womenPlayerId, 'w1');
  assert.equal(afterSharedWomanEdit.players.find((player) => player.id === 'w1')?.name, 'Mia Original');
});

test('single and bulk-added player clubs remain visible after reload and isolated across workspaces', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/participants`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-bulk-club-workspaces-'));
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`),
    'the participant roster',
  );

  const firstWorkspaceId = 'bulk-club-first-workspace';
  const secondWorkspaceId = 'bulk-club-second-workspace';
  const firstStorageKey = `tt-turnier-tournament-v1-${firstWorkspaceId}`;
  const secondStorageKey = `tt-turnier-tournament-v1-${secondWorkspaceId}`;
  const emptyTournament = {
    name: 'Vereins-Testturnier',
    date: '2026-11-14',
    venue: '',
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [],
    pairs: [],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };
  const secondTournament = {
    ...emptyTournament,
    name: 'Unverändertes Zweitturnier',
    players: [
      { id: 'second-men', name: 'Paul Zweitturnier', club: 'TTC Bestand', category: 'men', groupId: '' },
      { id: 'second-women', name: 'Paula Zweitturnier', club: 'TTC Bestand', category: 'women', groupId: '' },
    ],
    pairs: [{ id: 'second-pair', menPlayerId: 'second-men', womenPlayerId: 'second-women', groupId: '' }],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: firstWorkspaceId,
    workspaces: [
      { id: firstWorkspaceId, name: emptyTournament.name },
      { id: secondWorkspaceId, name: secondTournament.name },
    ],
  }))});
    localStorage.setItem(${JSON.stringify(firstStorageKey)}, ${JSON.stringify(JSON.stringify(emptyTournament))});
    localStorage.setItem(${JSON.stringify(secondStorageKey)}, ${JSON.stringify(JSON.stringify(secondTournament))});`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-add-empty-pair"]') !== null`),
    'the empty first-workspace roster',
  );

  await clickElement(cdp, '[data-testid="button-add-empty-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`),
    'the single-pair registration fields',
  );
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Einzel Herr');
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Einzel Dame');
  await clickElement(cdp, '[data-testid="input-pair-club"]');
  await replaceFocusedText(cdp, 'TTC Regenbogen');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-man"]')`),
    'the selected-club single pair to save',
  );
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(firstStorageKey)}))?.pairs.length === 1`),
    'the selected-club single pair to persist',
  );

  const singlePairBeforeBlankRegistration = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(firstStorageKey)}))`);
  assert.deepEqual(
    singlePairBeforeBlankRegistration.players.map((player) => [player.name, player.club]),
    [['Einzel Herr', 'TTC Regenbogen'], ['Einzel Dame', 'TTC Regenbogen']],
    'the first single pair should save both players with the selected club',
  );
  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-man"]') !== null`),
    'a fresh single-pair registration form',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="input-pair-club"]').value`),
    '',
    'the fresh single-pair form must not carry over the previous club',
  );
  await clickElement(cdp, '[data-testid="input-pair-man"]');
  await replaceFocusedText(cdp, 'Ohne Herr');
  await clickElement(cdp, '[data-testid="input-pair-woman"]');
  await replaceFocusedText(cdp, 'Ohne Dame');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-man"]')`),
    'the blank-club single pair to save',
  );
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(firstStorageKey)}))?.pairs.length === 2`),
    'the blank-club single pair to persist',
  );
  const singlePairRegistration = await cdp.evaluate(`(() => {
    const tournament = JSON.parse(localStorage.getItem(${JSON.stringify(firstStorageKey)}));
    const playersById = Object.fromEntries(tournament.players.map((player) => [player.id, player]));
    const pair = tournament.pairs[1];
    return {
      newPairClubs: [playersById[pair.menPlayerId]?.club, playersById[pair.womenPlayerId]?.club],
      oldPairClubs: [playersById[tournament.pairs[0].menPlayerId]?.club, playersById[tournament.pairs[0].womenPlayerId]?.club],
      blankPairRow: document.querySelector('[data-testid="row-pair-' + pair.id + '"]')?.querySelectorAll('td')[2]?.textContent,
    };
  })()`);
  assert.deepEqual(
    singlePairRegistration.newPairClubs,
    [null, null],
    'the new single-pair players must remain clubless',
  );
  assert.deepEqual(
    singlePairRegistration.oldPairClubs,
    ['TTC Regenbogen', 'TTC Regenbogen'],
    'adding a blank-club pair must not change the existing players’ club assignments',
  );
  assert.equal(singlePairRegistration.blankPairRow, '—', 'the blank-club pair should show the roster marker');

  await clickElement(cdp, '[data-testid="button-add-pair"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-pair-list"]') !== null`),
    'the bulk pair editor',
  );
  await clickElement(cdp, '[data-testid="input-pair-list"]');
  await replaceFocusedText(cdp, 'Axel Nord;Bianca West\nChris Süd;Daria Ost');
  await clickElement(cdp, '[data-testid="input-pair-club"]');
  await replaceFocusedText(cdp, 'TTC Regenbogen');
  await clickElement(cdp, '[data-testid="button-save-pair"]');
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="input-pair-list"]')`),
    'the two bulk-added pairs to save',
  );
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(firstStorageKey)}))?.pairs.length === 4`),
    'both pairs and their player data to persist',
  );

  const firstWorkspaceBeforeReload = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(firstStorageKey)}))`);
  assert.deepEqual(
    firstWorkspaceBeforeReload.players.map((player) => [player.name, player.club]),
    [
      ['Einzel Herr', 'TTC Regenbogen'],
      ['Einzel Dame', 'TTC Regenbogen'],
      ['Ohne Herr', undefined],
      ['Ohne Dame', undefined],
      ['Axel Nord', 'TTC Regenbogen'],
      ['Bianca West', 'TTC Regenbogen'],
      ['Chris Süd', 'TTC Regenbogen'],
      ['Daria Ost', 'TTC Regenbogen'],
    ],
    'each player added in bulk must be stored with the entered club',
  );
  assert.equal(firstWorkspaceBeforeReload.pairs.length, 4, 'the first workspace must contain both single pairs and both bulk pairs');

  await clickElement(cdp, '[data-testid="link-players"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="player-standing-${firstWorkspaceBeforeReload.players[0].id}"]') !== null`),
    'the per-player standings',
  );
  const assertFirstWorkspaceStandings = async (message) => {
    const rows = await cdp.evaluate(`Array.from(document.querySelectorAll('[data-testid^="player-standing-"]'))
      .map((row) => row.textContent)`);
    assert.equal(rows.length, 8, `${message}: standings should show all eight players`);
    for (const player of firstWorkspaceBeforeReload.players) {
      assert.ok(
        await cdp.evaluate(`document.querySelector('[data-testid="player-standing-${player.id}"]')?.textContent.includes(${JSON.stringify(player.club || '—')})`),
        `${message}: ${player.name} should show its saved club or the blank marker`,
      );
    }
  };
  await assertFirstWorkspaceStandings('before reload');

  const previousPageTimeOrigin = await cdp.evaluate('performance.timeOrigin');
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`performance.timeOrigin !== ${previousPageTimeOrigin} && document.readyState === 'complete'`),
    'the browser to finish reloading the standings page',
  );
  await waitFor(
    () => cdp.evaluate(`document.querySelectorAll('[data-testid^="player-standing-"]').length === 8`),
    'all eight saved players to return after reload',
  );
  await assertFirstWorkspaceStandings('after reload');

  const secondTournamentBeforeSwitch = await cdp.evaluate(`localStorage.getItem(${JSON.stringify(secondStorageKey)})`);
  await clickElement(cdp, '[data-testid="select-active-tournament"]');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.value === ${JSON.stringify(secondWorkspaceId)}`),
    'the second workspace to become active',
  );
  await clickElement(cdp, '[data-testid="link-participants"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-second-pair"]') !== null`),
    'the second workspace roster',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelectorAll('[data-testid^="row-pair-"]').length`),
    1,
    'the second workspace should continue to show only its original pair',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="row-pair-second-pair"]')?.textContent.includes('TTC Bestand')`),
    true,
    'the second workspace pair should retain its original club',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem(${JSON.stringify(secondStorageKey)})`),
    secondTournamentBeforeSwitch,
    'switching workspaces must not change the second workspace tournament data',
  );

  await clickElement(cdp, '[data-testid="select-active-tournament"]');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Home', code: 'Home' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Home', code: 'Home' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.value === ${JSON.stringify(firstWorkspaceId)}`),
    'the first workspace to become active again',
  );
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="row-pair-${firstWorkspaceBeforeReload.pairs[0].id}"]') !== null`),
    'the bulk-added pairs to return with the first workspace',
  );
  const firstWorkspaceAfterSwitch = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(firstStorageKey)}))`);
  assert.deepEqual(
    firstWorkspaceAfterSwitch.pairs.map((pair) => [pair.menPlayerId, pair.womenPlayerId]),
    firstWorkspaceBeforeReload.pairs.map((pair) => [pair.menPlayerId, pair.womenPlayerId]),
    'returning to the first workspace must preserve both registered pairs',
  );
  assert.deepEqual(
    firstWorkspaceAfterSwitch.players.map((player) => [player.id, player.name, player.club]),
    firstWorkspaceBeforeReload.players.map((player) => [player.id, player.name, player.club]),
    'returning to the first workspace must preserve every player and club',
  );
  await clickElement(cdp, '[data-testid="link-players"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelectorAll('[data-testid^="player-standing-"]').length === 8`),
    'the first workspace player standings after switching back',
  );
  await assertFirstWorkspaceStandings('after switching back');
});

test('backup differences and import controls remain readable at phone width', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/settings`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-backup-phone-preview-'));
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 740,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-import-backup"]') !== null`),
    'the settings page',
  );

  const currentNames = {
    men1: 'Alexandria Turnierperson mit einem sehr langen Teilnehmernamen aus dem aktuellen Bestand',
    women1: 'Hildegard Spielerin mit einem langen Namen aus dem bestehenden Meldestand',
    men2: 'Maximilian Weiterer Spieler aus dem aktuellen Turnier mit langem Namen',
    women2: 'Wilhelmine Zweite Spielerin aus dem aktiven Turnierbestand',
  };
  const backupNames = {
    men1: 'Bartholomaeus Neuer Teilnehmer mit einem besonders langen Namen aus der Sicherung',
    women1: 'Kunigunde Ersatzspielerin mit einem langen neuen Sicherungsnamen',
    men2: 'Friedrich Zusaetzlicher Spieler aus der neuen Turniersicherung',
    women2: 'Ottilie Neue Spielerin aus dem gesicherten Turnierstand',
  };
  const makeTournament = (names, revision) => ({
    name: `Telefonvorschau ${revision}`,
    date: '2026-12-23',
    venue: `Mehrzweckhalle mit einem langen Ortsnamen fuer die ${revision}`,
    tableCount: 4,
    groupRounds: 3,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: [
      { id: 'm1', name: names.men1, category: 'men', groupId: 'group-1' },
      { id: 'w1', name: names.women1, category: 'women', groupId: 'group-1' },
      { id: 'm2', name: names.men2, category: 'men', groupId: 'group-1' },
      { id: 'w2', name: names.women2, category: 'women', groupId: 'group-1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'group-1' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'group-1' },
    ],
    groups: [{ id: 'group-1', name: `Feld mit langem Namen fuer ${revision}` }],
    matches: [{
      id: 'match-1',
      stage: 'group',
      round: revision === 'aktiv' ? 1 : 2,
      groupId: 'group-1',
      side1: ['m1', 'w1'],
      side2: ['m2', 'w2'],
      status: 'completed',
      sets: revision === 'aktiv'
        ? [{ p1: 11, p2: 7 }, { p1: 8, p2: 11 }, { p1: 11, p2: 9 }]
        : [{ p1: 11, p2: 5 }, { p1: 11, p2: 8 }],
      winnerSide: 1,
      tableNumber: 2,
    }],
    qualifiedIds: [],
  });
  const currentTournament = makeTournament(currentNames, 'aktiv');
  const backupTournament = makeTournament(backupNames, 'Sicherung');
  const workspaceId = 'phone-backup-preview-test';
  const tournamentStorageKey = `tt-turnier-tournament-v1-${workspaceId}`;
  const backupRaw = JSON.stringify({
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-12-23T12:00:00.000Z',
    tournament: backupTournament,
  });
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: workspaceId,
    workspaces: [{ id: workspaceId, name: currentTournament.name }],
  }))});
    localStorage.setItem(${JSON.stringify(tournamentStorageKey)}, ${JSON.stringify(JSON.stringify(currentTournament))})`);
  await navigateFresh(cdp, appUrl);
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(tournamentStorageKey)}))?.name === 'Telefonvorschau aktiv'`),
    'the long-name active tournament',
  );
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="input-import-backup-file"]') !== null`),
    'the backup file input after loading the seeded tournament',
  );
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(backupRaw)}], 'lange-turnier-sicherung.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    'the long-record backup comparison on a phone viewport',
  );

  const expectedDifferenceRecords = [
    `Geändert: ${currentNames.men1} · Herren · Feld mit langem Namen fuer aktiv → ${backupNames.men1} · Herren · Feld mit langem Namen fuer Sicherung`,
    `Geändert: Feld mit langem Namen fuer aktiv · Runde 1 · Tisch 2 · ${currentNames.women1} + ${currentNames.men1} gegen ${currentNames.women2} + ${currentNames.men2} · Beendet → Feld mit langem Namen fuer Sicherung · Runde 2 · Tisch 2 · ${backupNames.women1} + ${backupNames.men1} gegen ${backupNames.women2} + ${backupNames.men2} · Beendet`,
    `Geändert: Feld mit langem Namen fuer aktiv · Runde 1 · Tisch 2 · ${currentNames.women1} + ${currentNames.men1} gegen ${currentNames.women2} + ${currentNames.men2} · Beendet · Sätze 11:7 · 8:11 · 11:9 → Feld mit langem Namen fuer Sicherung · Runde 2 · Tisch 2 · ${backupNames.women1} + ${backupNames.men1} gegen ${backupNames.women2} + ${backupNames.men2} · Beendet · Sätze 11:5 · 11:8`,
  ];
  assert.deepEqual(
    await cdp.evaluate(`['backup-record-spieler-changed-m1', 'backup-record-spiele-changed-match-1', 'backup-record-ergebnisse-changed-match-1']
      .map((selector) => document.querySelector('[data-testid="' + selector + '"]')?.textContent.trim() ?? null)`),
    expectedDifferenceRecords,
    'player, match, and result differences should show both long names, statuses, and scores',
  );
  const narrowLayout = await cdp.evaluate(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const rect = (element) => {
      const bounds = element.getBoundingClientRect();
      return { left: bounds.left, right: bounds.right, width: bounds.width };
    };
    const records = [...document.querySelectorAll('.backup-comparison-record')];
    const matchPreview = document.querySelector('[data-testid="backup-preview-match-match-1"]');
    return {
      viewportWidth: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      dialog: { clientWidth: dialog.clientWidth, scrollWidth: dialog.scrollWidth, bounds: rect(dialog) },
      controls: ['input-backup-comparison-search', 'select-backup-change-filter'].map((testId) => {
        const control = document.querySelector('[data-testid="' + testId + '"]');
        return { testId, width: control.clientWidth, bounds: rect(control) };
      }),
      records: records.map((record) => ({
        testId: record.dataset.testid,
        width: record.clientWidth,
        scrollWidth: record.scrollWidth,
        bounds: rect(record),
      })),
      previewMatch: {
        text: matchPreview.textContent,
        width: matchPreview.clientWidth,
        scrollWidth: matchPreview.scrollWidth,
        bounds: rect(matchPreview),
      },
    };
  })()`);
  assert.equal(narrowLayout.viewportWidth, 360, 'the comparison should be tested at phone width');
  assert.ok(
    narrowLayout.documentScrollWidth <= narrowLayout.viewportWidth,
    `the page should not clip horizontally on a phone: ${JSON.stringify(narrowLayout)}`,
  );
  assert.ok(
    narrowLayout.dialog.scrollWidth <= narrowLayout.dialog.clientWidth + 1
      && narrowLayout.dialog.bounds.left >= 0
      && narrowLayout.dialog.bounds.right <= narrowLayout.viewportWidth,
    `the preview dialog should fit without horizontal clipping: ${JSON.stringify(narrowLayout.dialog)}`,
  );
  assert.ok(
    narrowLayout.controls.every(({ width, bounds }) => width > 0 && bounds.left >= 0 && bounds.right <= narrowLayout.viewportWidth),
    `search and change filters should remain visible and usable: ${JSON.stringify(narrowLayout.controls)}`,
  );
  assert.ok(
    narrowLayout.records.every(({ width, scrollWidth, bounds }) => width > 0
      && scrollWidth <= width + 1
      && bounds.left >= 0
      && bounds.right <= narrowLayout.viewportWidth),
    `long difference records should wrap within the phone viewport: ${JSON.stringify(narrowLayout.records)}`,
  );
  assert.match(narrowLayout.previewMatch.text, /Beendet/);
  assert.match(narrowLayout.previewMatch.text, /11:5 · 11:8/);
  assert.ok(
    narrowLayout.previewMatch.width > 0
      && narrowLayout.previewMatch.scrollWidth <= narrowLayout.previewMatch.width + 1
      && narrowLayout.previewMatch.bounds.right <= narrowLayout.viewportWidth,
    `the match status and result preview should fit on a phone: ${JSON.stringify(narrowLayout.previewMatch)}`,
  );

  await clickElement(cdp, '[data-testid="input-backup-comparison-search"]');
  await cdp.send('Input.insertText', { text: 'Ottilie' });
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-record-spieler-changed-w2"]') !== null`),
    'a long-name search result',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelectorAll('[data-testid^="backup-record-"]').length`),
    3,
    'search should filter records without hiding the matching player, match, or result',
  );
  await clickElement(cdp, '[data-testid="button-clear-backup-comparison-filters"]');
  await clickElement(cdp, '[data-testid="select-backup-change-filter"]');
  for (let index = 0; index < 3; index += 1) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown' });
  }
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="select-backup-change-filter"]').value`),
    'changed',
    'the change filter should be operable by touch and keyboard at phone width',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelectorAll('[data-testid^="backup-record-"]').length`),
    7,
    'the changed filter should display all long player, match, and result records',
  );

  const previewActions = await cdp.evaluate(`['button-confirm-backup-import', 'button-cancel-backup-preview'].map((testId) => {
    const button = document.querySelector('[data-testid="' + testId + '"]');
    button.scrollIntoView({ block: 'nearest' });
    const bounds = button.getBoundingClientRect();
    const dialog = document.querySelector('[role="dialog"]').getBoundingClientRect();
    return {
      testId,
      enabled: Boolean(button && !button.disabled),
      visible: Boolean(button && button.getClientRects().length && bounds.width > 0),
      insideDialog: bounds.left >= dialog.left && bounds.right <= dialog.right,
    };
  })`);
  assert.deepEqual(
    previewActions,
    [
      { testId: 'button-confirm-backup-import', enabled: true, visible: true, insideDialog: true },
      { testId: 'button-cancel-backup-preview', enabled: true, visible: true, insideDialog: true },
    ],
    'both import preview actions should remain visible and reachable',
  );
  const dialogCount = cdp.dialogs.length;
  cdp.dialogResponses.push(false);
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(() => cdp.dialogs.length === dialogCount + 1, 'the final phone-sized import confirmation');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') !== null`),
    true,
    'declining the import should leave the preview available',
  );
  await clickElement(cdp, '[data-testid="button-cancel-backup-preview"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="backup-comparison"]') === null`),
    'the phone-sized preview to close through its cancel action',
  );
  assert.equal(
    await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(tournamentStorageKey)}))?.name`),
    currentTournament.name,
    'checking or cancelling the preview must not replace the active tournament',
  );
});
