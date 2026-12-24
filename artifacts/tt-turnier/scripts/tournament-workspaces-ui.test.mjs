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

async function typeIntoFocusedField(cdp, text) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', modifiers: 2 });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
  });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', modifiers: 0 });
  await cdp.send('Input.insertText', { text });
}

async function selectWorkspaceByPosition(cdp, key, code) {
  await clickElement(cdp, '[data-testid="select-active-tournament"]');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
}

test('organizers can create, switch, and reopen isolated tournament workspaces', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-tournament-workspaces-'));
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
      const response = await fetch(appUrl);
      return response.ok;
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
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="button-new-tournament"]') !== null`), 'the tournament selector');

  const springCup = {
    name: 'Frühlingspokal',
    date: '2026-05-10',
    venue: '',
    tableCount: 6,
    groupRounds: 4,
    qualifiersPerGroup: 3,
    phase: 'groups',
    players: [
      { id: 'm1', name: 'Max Frühling', category: 'men', groupId: 'g1' },
      { id: 'w1', name: 'Mia Frühling', category: 'women', groupId: 'g1' },
      { id: 'm2', name: 'Moritz Frühling', category: 'men', groupId: 'g1' },
      { id: 'w2', name: 'Wanda Frühling', category: 'women', groupId: 'g1' },
    ],
    pairs: [
      { id: 'pair-spring-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'g1' },
      { id: 'pair-spring-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
    ],
    groups: [{ id: 'g1', name: 'Gesamtgruppe' }],
    matches: [{
      id: 'match-spring-1',
      stage: 'group',
      round: 1,
      groupId: 'g1',
      side1: ['m1', 'w1'],
      side2: ['m2', 'w2'],
      status: 'completed',
      sets: [{ p1: 11, p2: 8 }, { p1: 11, p2: 7 }],
      winnerSide: 1,
      tableNumber: 1,
    }],
    qualifiedIds: [],
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'spring',
    workspaces: [{ id: 'spring', name: 'Frühlingspokal' }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-spring', ${JSON.stringify(JSON.stringify(springCup))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Frühlingspokal'`),
    'the existing named tournament to reopen',
  );

  await clickElement(cdp, '[data-testid="link-participants"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-spring-1"]') !== null`), 'the saved pair roster');
  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="match-match-spring-1"]')?.textContent.includes('11:8')`), 'the saved match result');

  await clickElement(cdp, '[data-testid="button-new-tournament"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="input-new-tournament-name"]') !== null`), 'the new tournament form');
  await clickElement(cdp, '[data-testid="input-new-tournament-name"]');
  await typeIntoFocusedField(cdp, 'Herbstpokal');
  const beforeFailedCreate = await cdp.evaluate(`(() => ({
    index: localStorage.getItem('tt-turnier-workspaces-v1'),
    tournament: localStorage.getItem('tt-turnier-tournament-v1-spring'),
    keys: Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).sort(),
  }))()`);
  await cdp.evaluate(`window.__originalStorageSetItem = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    Storage.prototype.setItem = function(key, value) {
      if (key === 'tt-turnier-workspaces-v1') {
        throw new DOMException('simulated workspace index write failure', 'QuotaExceededError');
      }
      return window.__originalStorageSetItem.value.call(this, key, value);
    };`);
  await clickElement(cdp, '[data-testid="button-create-tournament"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes('konnte wegen eines Speicherfehlers nicht angelegt werden')`),
    'a clear message after creating a tournament fails',
  );
  const afterFailedCreate = await cdp.evaluate(`(() => ({
    index: localStorage.getItem('tt-turnier-workspaces-v1'),
    tournament: localStorage.getItem('tt-turnier-tournament-v1-spring'),
    keys: Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).sort(),
    activeName: document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent,
    formOpen: document.querySelector('[data-testid="input-new-tournament-name"]') !== null,
  }))()`);
  assert.equal(afterFailedCreate.index, beforeFailedCreate.index, 'a failed create must not change the workspace index');
  assert.equal(afterFailedCreate.tournament, beforeFailedCreate.tournament, 'a failed create must preserve the active tournament');
  assert.deepEqual(afterFailedCreate.keys, beforeFailedCreate.keys, 'a failed create must leave no partial workspace entry');
  assert.equal(afterFailedCreate.activeName, 'Frühlingspokal', 'a failed create must keep the current tournament active');
  assert.equal(afterFailedCreate.formOpen, true, 'the form should remain open so the organizer can retry');
  await cdp.evaluate(`Storage.prototype.setItem = window.__originalStorageSetItem.value;
    delete window.__originalStorageSetItem;`);
  await clickElement(cdp, '[data-testid="button-create-tournament"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal'`),
    'the new tournament to become active',
  );
  const newTournamentId = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1')).activeId`);
  const newState = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(${JSON.stringify(newTournamentId)})))`);
  assert.equal(newState.name, 'Herbstpokal');
  assert.deepEqual(newState.players, []);
  assert.deepEqual(newState.matches, []);

  await selectWorkspaceByPosition(cdp, 'Home', 'Home');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Frühlingspokal'`),
    'switching back to the first tournament',
  );
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="match-match-spring-1"]')?.textContent.includes('11:8')`), 'the first tournament result after switching');
  await clickElement(cdp, '[data-testid="link-participants"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-spring-1"]') !== null`), 'the saved pair after switching back');
  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="match-match-spring-1"]') !== null`), 'the first tournament schedule again');

  await clickElement(cdp, '[data-testid="button-duplicate-tournament"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="checkbox-copy-participants"]') !== null`), 'the duplicate options');
  await clickElement(cdp, '[data-testid="checkbox-copy-participants"]');
  await clickElement(cdp, '[data-testid="checkbox-copy-settings"]');
  await clickElement(cdp, '[data-testid="input-new-tournament-name"]');
  await typeIntoFocusedField(cdp, 'Herbstpokal mit Meldeliste');
  await clickElement(cdp, '[data-testid="button-create-tournament"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal mit Meldeliste'`),
    'the duplicated tournament to become active',
  );
  const duplicateId = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1')).activeId`);
  const duplicateState = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(${JSON.stringify(duplicateId)})))`);
  assert.equal(duplicateState.date, '2026-05-10');
  assert.equal(duplicateState.tableCount, 6);
  assert.equal(duplicateState.groupRounds, 4);
  assert.equal(duplicateState.qualifiersPerGroup, 3);
  assert.equal(duplicateState.venue, '');
  assert.equal(duplicateState.players.length, 4);
  assert.equal(duplicateState.pairs.length, 2);
  assert.equal(duplicateState.groups.length, 1);
  assert.equal(duplicateState.phase, 'setup');
  assert.deepEqual(duplicateState.matches, []);
  assert.deepEqual(duplicateState.qualifiedIds, []);
  assert.notEqual(duplicateState.players[0].id, springCup.players[0].id);
  assert.equal(duplicateState.pairs[0].menPlayerId, duplicateState.players[0].id);
  assert.equal(duplicateState.pairs[0].groupId, duplicateState.players[0].groupId);

  await selectWorkspaceByPosition(cdp, 'Home', 'Home');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Frühlingspokal'`),
    'returning to the source before making a participants-only copy',
  );
  const sourceStateBeforeSingleCopies = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-spring'))`);
  await clickElement(cdp, '[data-testid="button-duplicate-tournament"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="checkbox-copy-participants"]') !== null`), 'the participants-only copy options');
  await clickElement(cdp, '[data-testid="checkbox-copy-participants"]');
  await clickElement(cdp, '[data-testid="input-new-tournament-name"]');
  await typeIntoFocusedField(cdp, 'Herbstpokal nur Meldeliste');
  await clickElement(cdp, '[data-testid="button-create-tournament"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal nur Meldeliste'`),
    'the participants-only copy to become active',
  );
  const participantsOnlyId = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1')).activeId`);
  const participantsOnlyState = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(${JSON.stringify(participantsOnlyId)})))`);
  assert.equal(participantsOnlyState.tableCount, 4);
  assert.equal(participantsOnlyState.groupRounds, 3);
  assert.equal(participantsOnlyState.qualifiersPerGroup, 2);
  assert.equal(participantsOnlyState.venue, '');
  assert.equal(participantsOnlyState.players.length, springCup.players.length);
  assert.equal(participantsOnlyState.pairs.length, springCup.pairs.length);
  assert.equal(participantsOnlyState.groups.length, springCup.groups.length);
  assert.deepEqual(participantsOnlyState.matches, []);
  assert.deepEqual(participantsOnlyState.qualifiedIds, []);
  assert.ok(participantsOnlyState.players.every((player) => !springCup.players.some((original) => original.id === player.id)));
  assert.ok(participantsOnlyState.groups.every((group) => !springCup.groups.some((original) => original.id === group.id)));
  assert.ok(participantsOnlyState.pairs.every((pair) => !springCup.pairs.some((original) => original.id === pair.id)));
  assert.ok(participantsOnlyState.pairs.every((pair) =>
    participantsOnlyState.players.some((player) => player.id === pair.menPlayerId)
    && participantsOnlyState.players.some((player) => player.id === pair.womenPlayerId),
  ));
  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="button-regenerate-groups"]') !== null`), 'the new group schedule control');
  await clickElement(cdp, '[data-testid="button-regenerate-groups"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(${JSON.stringify(participantsOnlyId)})))?.matches?.length > 0`),
    'a fresh schedule for the copied participants',
  );
  const scheduledParticipantsCopy = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(${JSON.stringify(participantsOnlyId)})))`);
  const copiedParticipantIds = new Set(scheduledParticipantsCopy.players.map((player) => player.id));
  assert.ok(scheduledParticipantsCopy.matches.every((match) =>
    match.status === 'pending'
    && match.sets.length === 0
    && match.winnerSide === null
    && [...match.side1, ...(match.side2 ?? [])].every((playerId) => copiedParticipantIds.has(playerId)),
  ));
  assert.deepEqual(
    await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-spring'))`),
    sourceStateBeforeSingleCopies,
  );
  assert.equal(sourceStateBeforeSingleCopies.matches[0].sets[0].p1, 11);

  await selectWorkspaceByPosition(cdp, 'Home', 'Home');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Frühlingspokal'`),
    'returning to the source before making a settings-only copy',
  );
  await clickElement(cdp, '[data-testid="button-duplicate-tournament"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="checkbox-copy-settings"]') !== null`), 'the settings-only copy options');
  await clickElement(cdp, '[data-testid="checkbox-copy-settings"]');
  await clickElement(cdp, '[data-testid="input-new-tournament-name"]');
  await typeIntoFocusedField(cdp, 'Herbstpokal nur Einstellungen');
  await clickElement(cdp, '[data-testid="button-create-tournament"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal nur Einstellungen'`),
    'the settings-only copy to become active',
  );
  const settingsOnlyId = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1')).activeId`);
  const settingsOnlyState = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(${JSON.stringify(settingsOnlyId)})))`);
  assert.equal(settingsOnlyState.date, springCup.date);
  assert.equal(settingsOnlyState.tableCount, springCup.tableCount);
  assert.equal(settingsOnlyState.groupRounds, springCup.groupRounds);
  assert.equal(settingsOnlyState.qualifiersPerGroup, springCup.qualifiersPerGroup);
  assert.equal(settingsOnlyState.venue, springCup.venue);
  assert.equal(settingsOnlyState.phase, 'setup');
  assert.deepEqual(settingsOnlyState.players, []);
  assert.deepEqual(settingsOnlyState.pairs, []);
  assert.deepEqual(settingsOnlyState.groups, []);
  assert.deepEqual(settingsOnlyState.matches, []);
  assert.deepEqual(settingsOnlyState.qualifiedIds, []);

  await selectWorkspaceByPosition(cdp, 'End', 'End');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal nur Einstellungen'`),
    'switching back to the settings-only copy',
  );
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal nur Einstellungen'`),
    'reopening the selected tournament after reload',
  );
  const finalStates = await cdp.evaluate(`(() => {
    const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
    return index.workspaces.map(({ id, name }) => ({
      id,
      name,
      tournament: JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(id))),
    }));
  })()`);
  assert.equal(finalStates.length, 5);
  assert.equal(finalStates.find((item) => item.name === 'Frühlingspokal').tournament.matches[0].sets[0].p1, 11);
  assert.equal(finalStates.find((item) => item.name === 'Herbstpokal').tournament.matches.length, 0);
  assert.equal(finalStates.find((item) => item.name === 'Herbstpokal mit Meldeliste').tournament.matches.length, 0);
  assert.ok(finalStates.find((item) => item.name === 'Herbstpokal nur Meldeliste').tournament.matches.length > 0);
  assert.deepEqual(finalStates.find((item) => item.name === 'Herbstpokal nur Einstellungen').tournament.players, []);

  const savedStatesBeforeRemoval = Object.fromEntries(finalStates.map(({ id, tournament: saved }) => [id, saved]));
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]') !== null`), 'the active tournament selector before cancellation coverage');
  await selectWorkspaceByPosition(cdp, 'Home', 'Home');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Frühlingspokal'`),
    'the tournament with its saved roster and results to become active',
  );
  await clickElement(cdp, '[data-testid="link-participants"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-spring-1"]') !== null`), 'the selected tournament roster before cancellation');
  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="match-match-spring-1"]')?.textContent.includes('11:8')`), 'the selected tournament result before cancellation');
  const stateBeforeCancelledRemoval = await cdp.evaluate(`(() => {
    const indexRaw = localStorage.getItem('tt-turnier-workspaces-v1');
    const index = JSON.parse(indexRaw);
    return {
      indexRaw,
      index,
      tournaments: Object.fromEntries(index.workspaces.map(({ id }) => [
        id,
        localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(id)),
      ])),
    };
  })()`);
  await cdp.evaluate(`window.confirm = (message) => {
    sessionStorage.setItem('cancelled-tournament-removal-confirmation', message);
    return false;
  };`);
  await clickElement(cdp, '[data-testid="button-remove-tournament"]');
  const cancelledConfirmation = await cdp.evaluate(`sessionStorage.getItem('cancelled-tournament-removal-confirmation')`);
  assert.match(cancelledConfirmation, /Frühlingspokal/);
  const stateAfterCancelledRemoval = await cdp.evaluate(`(() => {
    const indexRaw = localStorage.getItem('tt-turnier-workspaces-v1');
    const index = JSON.parse(indexRaw);
    return {
      indexRaw,
      index,
      tournaments: Object.fromEntries(index.workspaces.map(({ id }) => [
        id,
        localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(id)),
      ])),
      activeName: document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent,
    };
  })()`);
  assert.deepEqual(stateAfterCancelledRemoval.indexRaw, stateBeforeCancelledRemoval.indexRaw);
  assert.deepEqual(stateAfterCancelledRemoval.index, stateBeforeCancelledRemoval.index);
  assert.deepEqual(stateAfterCancelledRemoval.tournaments, stateBeforeCancelledRemoval.tournaments);
  assert.equal(stateAfterCancelledRemoval.activeName, 'Frühlingspokal');
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="match-match-spring-1"]')?.textContent.includes('11:8')`));
  await clickElement(cdp, '[data-testid="link-participants"]');
  assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-spring-1"]') !== null`));
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Frühlingspokal'`),
    'the unchanged selected tournament to reopen after cancelling removal',
  );
  const stateAfterCancelledRemovalReload = await cdp.evaluate(`(() => {
    const indexRaw = localStorage.getItem('tt-turnier-workspaces-v1');
    const index = JSON.parse(indexRaw);
    return {
      indexRaw,
      tournaments: Object.fromEntries(index.workspaces.map(({ id }) => [
        id,
        localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(id)),
      ])),
    };
  })()`);
  assert.equal(stateAfterCancelledRemovalReload.indexRaw, stateBeforeCancelledRemoval.indexRaw);
  assert.deepEqual(stateAfterCancelledRemovalReload.tournaments, stateBeforeCancelledRemoval.tournaments);
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="link-participants"]') !== null`), 'participant navigation after reload');
  await clickElement(cdp, '[data-testid="link-participants"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="row-pair-pair-spring-1"]') !== null`), 'the saved roster after cancelling removal and reloading');
  await clickElement(cdp, '[data-testid="link-groups"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="match-match-spring-1"]')?.textContent.includes('11:8')`), 'the saved schedule and result after cancelling removal and reloading');
  await selectWorkspaceByPosition(cdp, 'End', 'End');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal nur Einstellungen'`),
    'returning to the selected tournament for removal coverage',
  );

  const secondTargetResponse = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
  assert.ok(secondTargetResponse.ok, 'Expected Chromium to open a second tournament tab');
  const secondTarget = await secondTargetResponse.json();
  secondCdp = createCdpClient(secondTarget.webSocketDebuggerUrl);
  await secondCdp.send('Page.enable');
  await secondCdp.send('Runtime.enable');
  await waitFor(
    () => secondCdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal nur Einstellungen'`),
    'the second tab to open the same saved tournament',
  );
  await cdp.evaluate(`window.confirm = (message) => {
    sessionStorage.setItem('last-tournament-removal-confirmation', message);
    return true;
  };`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-remove-tournament"]') !== null`),
    'the tournament removal control',
  );
  await clickElement(cdp, '[data-testid="button-remove-tournament"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Frühlingspokal'`),
    'the remaining tournament to become active after deletion',
  );
  const confirmation = await cdp.evaluate(`sessionStorage.getItem('last-tournament-removal-confirmation')`);
  assert.match(confirmation, /Herbstpokal nur Einstellungen/);
  const afterRemoval = await cdp.evaluate(`(() => {
    const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
    return {
      index,
      tournaments: Object.fromEntries(index.workspaces.map(({ id }) => [
        id,
        JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(id))),
      ])),
      deleted: localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(${JSON.stringify(settingsOnlyId)})),
    };
  })()`);
  assert.equal(afterRemoval.index.workspaces.length, 4);
  assert.equal(afterRemoval.index.activeId, 'spring');
  assert.equal(afterRemoval.deleted, null);
  assert.deepEqual(afterRemoval.tournaments, Object.fromEntries(
    Object.entries(savedStatesBeforeRemoval).filter(([id]) => id !== settingsOnlyId),
  ));

  await waitFor(
    () => secondCdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Frühlingspokal'`),
    'the second tab to switch to the surviving tournament',
  );
  await delay(500);
  assert.equal(
    await secondCdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(${JSON.stringify(settingsOnlyId)}))`),
    null,
    'the stale second tab must not recreate the removed tournament key',
  );
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-spring')`)),
    savedStatesBeforeRemoval.spring,
    'the surviving tournament data must remain unchanged during cross-tab synchronization',
  );

  const indexBeforeFailedRemoval = afterRemoval.index;
  const tournamentsBeforeFailedRemoval = afterRemoval.tournaments;
  await cdp.evaluate(`(() => {
    const original = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    window.__originalStorageSetItem = original;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'tt-turnier-workspaces-v1') throw new DOMException('simulated storage failure', 'QuotaExceededError');
      return original.value.call(this, key, value);
    };
  })()`);
  await clickElement(cdp, '[data-testid="button-remove-tournament"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-toast"]')?.textContent.includes('nicht sicher entfernt')`),
    'a clear error after tournament removal fails',
  );
  await cdp.evaluate(`Storage.prototype.setItem = window.__originalStorageSetItem.value`);
  const failedRemovalState = await cdp.evaluate(`(() => ({
    index: JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1')),
    tournaments: Object.fromEntries(JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1')).workspaces.map(({ id }) => [
      id,
      JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(id))),
    ])),
    activeName: document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent,
  }))()`);
  assert.deepEqual(failedRemovalState.index, indexBeforeFailedRemoval);
  assert.deepEqual(failedRemovalState.tournaments, tournamentsBeforeFailedRemoval);
  assert.equal(failedRemovalState.activeName, 'Frühlingspokal');
  assert.equal(
    await secondCdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent`),
    'Frühlingspokal',
    'the other tab must retain its recoverable tournament after the failed removal',
  );

  await clickElement(cdp, '[data-testid="button-remove-tournament"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal'`),
    'a safe retry to remove the tournament after storage recovers',
  );
  const afterRemovalRetry = await cdp.evaluate(`(() => {
    const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
    return {
      index,
      tournaments: Object.fromEntries(index.workspaces.map(({ id }) => [
        id,
        JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(id))),
      ])),
    };
  })()`);
  assert.equal(afterRemovalRetry.index.workspaces.length, 3);
  assert.equal(
    afterRemovalRetry.index.workspaces.find(({ id }) => id === afterRemovalRetry.index.activeId)?.name,
    'Herbstpokal',
  );
  assert.deepEqual(afterRemovalRetry.tournaments, Object.fromEntries(
    Object.entries(tournamentsBeforeFailedRemoval).filter(([id]) => id !== 'spring'),
  ));
  await waitFor(
    () => secondCdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal'`),
    'the other tab to follow the successful retry',
  );

  await cdp.send('Page.reload');
  cdp.close();
  const reloadedResponse = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' });
  assert.ok(reloadedResponse.ok, 'Expected Chromium to open the persisted tournament page again');
  const reloadedTarget = await reloadedResponse.json();
  cdp = createCdpClient(reloadedTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Herbstpokal'`),
    'the remaining tournament to reopen after the safe retry',
  );
  const reloadedAfterRemoval = await cdp.evaluate(`(() => {
    const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
    return {
      index,
      tournaments: Object.fromEntries(index.workspaces.map(({ id }) => [
        id,
        JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(id))),
      ])),
    };
  })()`);
  assert.equal(reloadedAfterRemoval.index.workspaces.length, 3);
  assert.equal(reloadedAfterRemoval.index.activeId, afterRemovalRetry.index.activeId);
  assert.deepEqual(reloadedAfterRemoval.tournaments, afterRemovalRetry.tournaments);
});

test('removing the last tournament creates a valid empty workspace', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-last-tournament-'));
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
    () => cdp.evaluate(`document.querySelector('[data-testid="button-remove-tournament"]') !== null`),
    'the tournament removal control',
  );
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'last-tournament',
    workspaces: [{ id: 'last-tournament', name: 'Abschlussturnier' }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-last-tournament', ${JSON.stringify(JSON.stringify({
      name: 'Abschlussturnier',
      date: '2026-11-16',
      venue: 'Halle',
      tableCount: 6,
      groupRounds: 4,
      qualifiersPerGroup: 2,
      phase: 'finished',
      players: [{ id: 'player-1', name: 'Max', category: 'men', groupId: 'group-1' }],
      pairs: [{ id: 'pair-1', menPlayerId: 'player-1', womenPlayerId: 'missing-player', groupId: 'group-1' }],
      groups: [{ id: 'group-1', name: 'Gesamtgruppe' }],
      matches: [{ id: 'match-1', stage: 'group', round: 1, groupId: 'group-1', side1: ['player-1', 'missing-player'], side2: null, status: 'completed', sets: [], winnerSide: 1, tableNumber: 1, isBye: true }],
      qualifiedIds: ['player-1'],
    }))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Abschlussturnier'`),
    'the last saved tournament to reopen',
  );
  await cdp.evaluate(`window.confirm = () => true`);
  await clickElement(cdp, '[data-testid="button-remove-tournament"]');
  await waitFor(
    () => cdp.evaluate(`(() => {
      const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
      return index?.workspaces?.length === 1 && index.activeId !== 'last-tournament';
    })()`),
    'the empty replacement tournament to become active',
  );
  const replacement = await cdp.evaluate(`(() => {
    const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1'));
    return {
      index,
      tournament: JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(index.activeId))),
      removed: localStorage.getItem('tt-turnier-tournament-v1-last-tournament'),
    };
  })()`);
  assert.notEqual(replacement.index.activeId, 'last-tournament');
  assert.equal(replacement.index.workspaces.length, 1);
  assert.equal(replacement.index.workspaces[0].id, replacement.index.activeId);
  assert.equal(replacement.removed, null);
  assert.deepEqual(replacement.tournament.players, []);
  assert.deepEqual(replacement.tournament.pairs, []);
  assert.deepEqual(replacement.tournament.groups, []);
  assert.deepEqual(replacement.tournament.matches, []);
  assert.deepEqual(replacement.tournament.qualifiedIds, []);
});

test('organizers can replace missing pair members before importing a backup', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-backup-pair-repair-'));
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
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="link-settings"]') !== null`), 'settings navigation');
  const activeTournament = {
    name: 'Aktuelles Turnier',
    date: '2026-11-16',
    venue: '',
    tableCount: 4,
    groupRounds: 4,
    qualifiersPerGroup: 2,
    phase: 'setup',
    players: [],
    pairs: [],
    groups: [],
    matches: [],
    qualifiedIds: [],
  };
  const backup = {
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt: '2026-11-16T12:00:00.000Z',
    tournament: {
      ...activeTournament,
      name: 'Sicherung mit fehlendem Spieler',
      phase: 'groups',
      players: [
        { id: 'm1', name: 'Max', category: 'men', groupId: 'g1' },
        { id: 'm2', name: 'Moritz', category: 'men', groupId: 'g1' },
        { id: 'm3', name: 'Milo', category: 'men', groupId: 'g1' },
        { id: 'w2', name: 'Wanda', category: 'women', groupId: 'g1' },
        { id: 'w3', name: 'Wiebke', category: 'women', groupId: 'g1' },
        { id: 'm4', name: 'Matthias', category: 'men', groupId: 'g2' },
        { id: 'm5', name: 'Martin', category: 'men', groupId: 'g2' },
        { id: 'w4', name: 'Wilma', category: 'women', groupId: 'g2' },
        { id: 'w5', name: 'Wanda Zwei', category: 'women', groupId: 'g2' },
      ],
      pairs: [
        { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'missing-w', groupId: 'g1' },
        { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
        { id: 'pair-3', menPlayerId: 'missing-m', womenPlayerId: 'w4', groupId: 'g2' },
        { id: 'pair-4', menPlayerId: 'm5', womenPlayerId: 'w5', groupId: 'g2' },
      ],
      groups: [{ id: 'g1', name: 'Gesamtgruppe' }, { id: 'g2', name: 'Nebenfeld' }],
      matches: [
        {
          id: 'match-1',
          stage: 'group',
          round: 1,
          groupId: 'g1',
          side1: ['m1', 'missing-w'],
          side2: ['m2', 'w2'],
          status: 'completed',
          sets: [{ p1: 11, p2: 8 }, { p1: 11, p2: 7 }],
          winnerSide: 1,
          tableNumber: 1,
        },
        {
          id: 'match-2',
          stage: 'group',
          round: 1,
          groupId: 'g2',
          side1: ['missing-m', 'w4'],
          side2: ['m5', 'w5'],
          status: 'pending',
          sets: [],
          winnerSide: null,
          tableNumber: 2,
        },
      ],
      qualifiedIds: ['missing-w', 'm1', 'missing-m'],
    },
  };
  await cdp.evaluate(`localStorage.setItem('tt-turnier-workspaces-v1', ${JSON.stringify(JSON.stringify({
    activeId: 'backup-repair',
    workspaces: [{ id: 'backup-repair', name: activeTournament.name }],
  }))});
    localStorage.setItem('tt-turnier-tournament-v1-backup-repair', ${JSON.stringify(JSON.stringify(activeTournament))});`);
  await cdp.send('Page.reload');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="select-active-tournament"]')?.selectedOptions[0]?.textContent === 'Aktuelles Turnier'`),
    'the active tournament to reopen',
  );
  const currentRawBeforeImport = await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-backup-repair')`);
  await clickElement(cdp, '[data-testid="link-settings"]');
  await clickElement(cdp, '[data-testid="button-import-backup"]');
  await cdp.evaluate(`(() => {
    const input = document.querySelector('[data-testid="input-import-backup-file"]');
    const file = new File([${JSON.stringify(JSON.stringify(backup))}], 'reparierbare-sicherung.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="backup-pair-repair"]') !== null`), 'the missing-pair repair controls');
  const missingWomanOptions = await cdp.evaluate(`Array.from(document.querySelector('[data-testid="select-backup-repair-missing-w"]').options).map(({ value, textContent }) => ({ value, text: textContent }))`);
  const missingManOptions = await cdp.evaluate(`Array.from(document.querySelector('[data-testid="select-backup-repair-missing-m"]').options).map(({ value, textContent }) => ({ value, text: textContent }))`);
  assert.ok(missingWomanOptions.some(({ value, text }) => value === 'w3' && text.includes('Wiebke')));
  assert.ok(!missingWomanOptions.some(({ value }) => value === 'm1' || value === 'm2' || value === 'm3'));
  assert.ok(missingManOptions.some(({ value, text }) => value === 'm4' && text.includes('Matthias')));
  assert.ok(!missingManOptions.some(({ value }) => value === 'w2' || value === 'm1' || value === 'm2'));
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-confirm-backup-import"]').disabled`), true);
  await cdp.evaluate(`(() => {
    for (const [selector, value] of [
      ['[data-testid="select-backup-repair-missing-w"]', 'w3'],
      ['[data-testid="select-backup-repair-missing-m"]', 'm4'],
    ]) {
      const select = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  })()`);
  await clickElement(cdp, '[data-testid="button-apply-backup-pair-repairs"]');
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="backup-pair-repair"]') === null`), 'the repaired backup to pass validation');
  assert.equal(await cdp.evaluate(`localStorage.getItem('tt-turnier-tournament-v1-backup-repair')`), currentRawBeforeImport);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-confirm-backup-import"]').disabled`), false);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-download-repaired-backup"]') !== null`), true);
  await cdp.evaluate(`(() => {
    window.__capturedBackupDownload = null;
    window.__capturedBackupFileName = null;
    URL.createObjectURL = (blob) => {
      window.__capturedBackupDownload = blob;
      return 'blob:captured-repaired-backup';
    };
    HTMLAnchorElement.prototype.click = function() {
      window.__capturedBackupFileName = this.download;
    };
  })()`);
  await clickElement(cdp, '[data-testid="button-download-repaired-backup"]');
  const downloaded = await cdp.evaluate(`(async () => ({
    fileName: window.__capturedBackupFileName,
    backup: JSON.parse(await window.__capturedBackupDownload.text()),
    activeRaw: localStorage.getItem('tt-turnier-tournament-v1-backup-repair'),
  }))()`);
  assert.match(downloaded.fileName, /^turnier-sicherung-repariert-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(downloaded.backup.format, 'tt-turnier-backup');
  assert.equal(downloaded.backup.tournament.name, backup.tournament.name);
  assert.deepEqual(downloaded.backup.tournament.groups, backup.tournament.groups);
  assert.deepEqual(downloaded.backup.tournament.pairs.map(({ id, menPlayerId, womenPlayerId }) => ({ id, menPlayerId, womenPlayerId })), [
    { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w3' },
    { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2' },
    { id: 'pair-3', menPlayerId: 'm4', womenPlayerId: 'w4' },
    { id: 'pair-4', menPlayerId: 'm5', womenPlayerId: 'w5' },
  ]);
  assert.deepEqual(downloaded.backup.tournament.matches.map(({ id, side1 }) => ({ id, side1 })), [
    { id: 'match-1', side1: ['m1', 'w3'] },
    { id: 'match-2', side1: ['m4', 'w4'] },
  ]);
  assert.deepEqual(downloaded.backup.tournament.qualifiedIds, ['w3', 'm1', 'm4']);
  assert.equal(downloaded.backup.tournament.matches[0].sets[0].p1, 11);
  assert.equal(downloaded.activeRaw, currentRawBeforeImport, 'downloading the corrected file must not update the active tournament');

  await cdp.evaluate(`window.confirm = () => true`);
  await clickElement(cdp, '[data-testid="button-confirm-backup-import"]');
  await waitFor(
    () => cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-backup-repair'))?.pairs?.[0]?.womenPlayerId === 'w3'
      && JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-backup-repair'))?.pairs?.[2]?.menPlayerId === 'm4'`),
    'the corrected tournament to be imported',
  );
  const imported = await cdp.evaluate(`JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-backup-repair'))`);
  assert.equal(imported.matches[0].side1[1], 'w3');
  assert.equal(imported.matches[1].side1[0], 'm4');
  assert.deepEqual(imported.matches[0].sets, [{ p1: 11, p2: 8 }, { p1: 11, p2: 7 }]);
  assert.deepEqual(imported.qualifiedIds, ['w3', 'm1', 'm4']);
});
