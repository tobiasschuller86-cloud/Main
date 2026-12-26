import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('./windows-installer-smoke.mjs', import.meta.url), 'utf8');
const appSource = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
const recoveryPreviewHandler = appSource.slice(
  appSource.indexOf('function previewRecoveryCopy('),
  appSource.indexOf('function downloadRecoveryCopy('),
).replace(
  'function previewRecoveryCopy(copy: (typeof recoveryCopies)[number], index: number)',
  'function previewRecoveryCopy(copy, index)',
);
const createRecoveryHelper = source.slice(
  source.indexOf('async function createRecoveryCopyThroughImport('),
  source.indexOf('async function preparePreUpdateBackupFixture('),
);
const snapshotScheduleHelper = source.slice(
  source.indexOf('function snapshotBackupSchedule('),
  source.indexOf('async function importPreUpdateBackup('),
);
const helpers = source.slice(
  source.indexOf('async function createOlderRecoveryVersion('),
  source.indexOf('async function verifyFirstUsersTournamentIsNotVisible('),
);
const damagedRecoveryHelper = source.slice(
  source.indexOf('async function verifyDamagedRecoveryCopies('),
  source.indexOf('async function restoreRecoveryCopyAfterUpdate('),
);
const activeTournamentHelper = source.slice(
  source.indexOf('function activeTournamentExpression('),
  source.indexOf('function delay('),
);
const sameJsonValueHelper = source.slice(
  source.indexOf('function sameJsonValue('),
  source.indexOf('function tournamentWorkspaceSnapshotExpression('),
);
const preUpdateFixtureHelper = source.slice(
  source.indexOf('async function preparePreUpdateBackupFixture('),
  source.indexOf('async function readDisplayedGroupStandings('),
);
const createPreUpdateBackupHelper = source.slice(
  source.indexOf('async function createPreUpdateBackup('),
  source.indexOf('async function importPreUpdateBackup('),
);
const backupImportHelper = source.slice(
  source.indexOf('async function readDisplayedGroupStandings('),
  source.indexOf('async function verifyRecoveryCopy('),
);
const verifyRecoveryCopyHelper = source.slice(
  source.indexOf('async function verifyRecoveryCopy('),
  source.indexOf('async function restoreRecoveryCopyAfterUpdate('),
);
const importedBackupRestartHelper = source.slice(
  source.indexOf('async function verifyImportedPreUpdateBackupAfterRestart('),
  source.indexOf('async function createOlderRecoveryVersion('),
);
const windowsSessionRestartHelper = source.slice(
  source.indexOf('async function captureWindowsSessionTournamentSnapshot('),
  source.indexOf('async function verifyFirstUsersTournamentIsNotVisible('),
);
const stableTournamentHelper = source.slice(
  source.indexOf('async function waitForStableActiveTournament('),
  source.indexOf('async function verifyTournamentAfterRestart('),
);

function harness({
  missingRecovery = false,
  rejectRestore = false,
  loseResults = false,
  hiddenPlayer = false,
  workspaceStorage = false,
  mutatePreview = false,
  mutateCancel = false,
  mutateHistory = false,
  switchWorkspace = false,
  keepPreviewOpen = false,
  onlyNewest = false,
  previewNewest = false,
  restoreNewest = false,
  wrongPlayers = false,
  wrongPairs = false,
  sameNamedVersions = false,
  mutateOtherWorkspaceOnRestore = false,
  switchWorkspaceOnRestore = false,
} = {}) {
  const names = ['Player One', 'Player Two', 'Player Three', 'Player Four'];
  const match = {
    id: 'match-1', stage: 'group', round: 1, groupId: 'group-1',
    side1: ['p0', 'p1'], side2: ['p2', 'p3'],
    status: 'completed', sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }], winnerSide: 1,
  };
  const original = {
    name: sameNamedVersions ? 'Replacement' : 'Before update',
    venue: 'Original venue',
    players: names.map((name, i) => ({ id: `p${i}`, name })),
    pairs: [{ id: 'pair-1' }, { id: 'pair-2' }],
    matches: [match],
  };
  let active = {
    ...original,
    name: 'Replacement',
    venue: 'Active venue',
    players: original.players.map((player) => ({ ...player, name: `Replacement ${player.name}` })),
    matches: [{ ...match, round: 3, sets: [{ p1: 11, p2: 4 }, { p1: 11, p2: 9 }] }],
  };
  const newer = {
    ...original, name: 'Newer recovery',
    players: original.players.map((player) => ({ ...player, name: `Newer ${player.name}` })),
    matches: [{ ...match, round: 2, sets: [{ p1: 11, p2: 1 }, { p1: 11, p2: 2 }] }],
  };
  let recovery = missingRecovery ? [] : onlyNewest ? [original] : [newer, original];
  let historyMetadata = { id: 'recovery-1', savedAt: '2026-01-01T00:00:00.000Z' };
  let activeId = 'workspace / one';
  let otherWorkspace = {
    name: 'Other workspace',
    venue: 'Other workspace venue',
    players: [{ id: 'other-player', name: 'Other player' }],
    pairs: [],
    matches: [],
  };
  let preview = null;
  let route = 'overview';
  const actions = [];
  const selectedIndices = [];
  const context = vm.createContext({
    savedTournamentName: active.name,
    recoveryTournamentName: original.name,
    recoveryTournamentSnapshot: JSON.stringify(original),
    savedPlayerNames: names,
    savedPairs: [names.slice(0, 2), names.slice(2)],
    savedMatchSets: match.sets,
    savedMatchSnapshot: match,
    savedMatchesSnapshot: [match],
    console: { log: (message) => actions.push(message) },
    window: {},
    localStorage: {
      getItem(key) {
        if (key === 'tt-turnier-workspaces-v1' && workspaceStorage) {
          return JSON.stringify({
            activeId,
            workspaces: [
              { id: 'workspace / one', name: active.name },
              { id: 'workspace / two', name: otherWorkspace.name },
            ],
          });
        }
        if (workspaceStorage && key === 'tt-turnier-tournament-v1-' + encodeURIComponent('workspace / one')) {
          return JSON.stringify(active);
        }
        if (workspaceStorage && key === 'tt-turnier-tournament-v1-' + encodeURIComponent('workspace / two')) {
          return JSON.stringify(otherWorkspace);
        }
        if (!workspaceStorage && key === 'tt-turnier-state-v2') return JSON.stringify(active);
        if (key === 'tt-turnier-recovery-v1') {
          return JSON.stringify(recovery.map((tournament) => ({ ...historyMetadata, raw: JSON.stringify({ tournament }) })));
        }
        return null;
      },
    },
    document: {
      get body() {
        const visibleText = route === 'participants'
          ? active.players
            .filter((player) => !(hiddenPlayer && player.name === names[names.length - 1]))
            .map((player) => player.name)
            .join(' ')
          : active.name;
        return { innerText: visibleText };
      },
      querySelector(selector) {
        if (selector === '.app-dialog .metric-value') {
          return preview ? { textContent: preview.name } : null;
        }
        const recoveryIndex = selector.match(/button-preview-recovery-(\d+)/)?.[1];
        if (recoveryIndex !== undefined) {
          const index = Number(recoveryIndex);
          assert.ok(selector.includes(`[data-testid="recovery-copy-${index}"]`));
          return recovery[index] ? { click() {
            selectedIndices.push(index);
            preview = recovery[previewNewest ? 0 : index];
            actions.push('preview');
            if (mutatePreview) active = { ...active, matches: [] };
          } } : null;
        }
        if (selector.includes('backup-similar-name-warning') || selector.includes('backup-import-error')) return null;
        if (selector.includes('button-confirm-backup-import')) {
          return { click() {
            actions.push('restore');
            assert.equal(context.window.confirm(), true);
            if (rejectRestore) return;
            const replaced = active;
            active = restoreNewest ? recovery[0] : loseResults ? { ...preview, matches: [] }
              : wrongPlayers ? { ...preview, players: newer.players }
                : wrongPairs ? { ...preview, pairs: [] } : preview;
            if (mutateOtherWorkspaceOnRestore) {
              otherWorkspace = { ...otherWorkspace, venue: 'Changed during recovery' };
            }
            if (switchWorkspaceOnRestore) activeId = 'workspace / two';
            recovery = [replaced, ...recovery];
            preview = null;
          } };
        }
        if (selector.includes('button-cancel-backup-preview')) {
          return preview ? { click() {
            if (!keepPreviewOpen) preview = null;
            actions.push('cancel');
            if (mutateCancel) active = { ...active, matches: [] };
            if (mutateHistory) historyMetadata = { ...historyMetadata, savedAt: '2026-01-02T00:00:00.000Z' };
            if (switchWorkspace) activeId = 'other-workspace';
          } } : null;
        }
         if (selector.includes('match-match-1')) {
           const match = active.matches.find((candidate) => candidate.id === 'match-1');
           const playerNames = new Map(active.players.map((player) => [player.id, player.name]));
           const players = [...match.side1, ...match.side2].map((id) => playerNames.get(id));
           const scores = match.sets.map((set) => `${set.p1}:${set.p2}`);
           return { innerText: `${players.join(' ')} ${scores.join(' ')}` };
         }
        if (selector.includes('link-settings')) return { click() { route = 'settings'; } };
        if (selector.includes('link-participants')) return { click() { route = 'participants'; } };
        if (selector.includes('link-groups')) {
          return { click() { route = 'groups'; } };
        }
        throw new Error(`Unexpected selector: ${selector}`);
      },
    },
  });
  context.evaluatePage = async (_url, expression) => vm.runInContext(expression, context);
  context.waitForPageValue = async (_url, expression, expected, description) => {
    assert.equal(vm.runInContext(expression, context), expected, description);
  };
  context.createRecoveryCopyThroughImport = async (url, { sameName = false } = {}) => {
    actions.push('import');
    context.recoveryTournamentName = active.name;
    context.recoveryTournamentSnapshot = JSON.stringify(active);
    recovery.unshift(active);
    active = {
      ...active,
      name: sameName ? active.name : `${active.name} replacement`,
      venue: sameName ? `${active.venue} recovery version` : active.venue,
    };
    context.savedTournamentName = active.name;
    await context.verifyRecoveryCopy(url);
  };
  vm.runInContext(`${activeTournamentHelper}\n${helpers}`, context);
  return {
    context, actions, selectedIndices,
    active: () => active,
    otherWorkspace: () => otherWorkspace,
    activeId: () => activeId,
    copySavedAt: () => recovery.map(() => historyMetadata.savedAt),
    restore: () => context.restoreRecoveryCopyAfterUpdate('test-page'),
    restoreReplacement: () => context.restoreReplacementRecoveryCopyAfterUpdate('test-page'),
  };
}

test('the updated app selects a non-newest recovery copy and checks its tournament data', async () => {
  const smoke = harness();
  await smoke.restore();
  assert.equal(smoke.active().name, 'Before update');
  assert.equal(smoke.context.savedTournamentName, 'Before update');
  assert.equal(smoke.context.recoveryTournamentName, 'Replacement');
  assert.deepEqual(smoke.selectedIndices, [1, 0]);
  assert.deepEqual(smoke.actions.slice(0, 4), ['preview', 'restore', 'preview', 'cancel']);
});

test('restoring a recovery copy changes only the selected workspace', async () => {
  const smoke = harness({ workspaceStorage: true });
  const otherWorkspaceBefore = structuredClone(smoke.otherWorkspace());
  await smoke.restore();
  assert.equal(smoke.activeId(), 'workspace / one');
  assert.equal(smoke.active().name, 'Before update');
  assert.deepEqual(smoke.otherWorkspace(), otherWorkspaceBefore);
});

test('the upgrade check detects recovery changing another workspace', async () => {
  await assert.rejects(
    harness({ workspaceStorage: true, mutateOtherWorkspaceOnRestore: true }).restore(),
    /changed the active workspace or another saved tournament workspace/,
  );
});

test('damaged recovery entries show an error without changing active data or history', () => {
  for (const [label, raw] of [
    ['malformed', '{not-json'],
    ['incomplete', '{"format":"tt-turnier-backup","tournament":{}}'],
  ]) {
    const historyRaw = JSON.stringify([{ savedAt: '2026-01-01T00:00:00.000Z', raw }]);
    const activeTournament = { name: 'Active tournament', players: [{ id: 'active-player' }] };
    const activeBefore = structuredClone(activeTournament);
    const alerts = [];
    const historyUpdates = [];
    const previews = [];
    let writes = 0;
    const storage = {
      getItem: () => historyRaw,
      setItem: () => { writes += 1; },
    };
    const context = vm.createContext({
      parseTournamentBackup: (candidate) => ({
        success: false,
        message: candidate.startsWith('{not-json') ? 'JSON ungültig' : 'Turnierdaten unvollständig',
      }),
      activeTournament,
      localStorage: storage,
      loadTournamentRecoveryHistory: (candidateStorage) => {
        assert.equal(candidateStorage, storage);
        return { copies: [], unreadableCount: 1 };
      },
      setRecoveryHistory: (history) => historyUpdates.push(history),
      window: { alert: (message) => alerts.push(message) },
      setBackupPreview: (preview) => previews.push(preview),
      setBackupRepairSelections() {},
      setBackupRepairError() {},
      setBackupChangeFilter() {},
      setBackupComparisonSearch() {},
      dateTimeLabel: () => 'today',
    });
    vm.runInContext(`${recoveryPreviewHandler}\nglobalThis.preview = previewRecoveryCopy;`, context);
    context.preview({ savedAt: '2026-01-01T00:00:00.000Z', raw }, 0);
    assert.deepEqual(alerts, ['Diese Wiederherstellungskopie ist ungültig und kann nicht geladen werden.'], label);
    assert.deepEqual(historyUpdates, [{ copies: [], unreadableCount: 1 }], label);
    assert.deepEqual(previews, [], label);
    assert.deepEqual(context.activeTournament, activeBefore, label);
    assert.equal(storage.getItem('tt-turnier-recovery-v1'), historyRaw, label);
    assert.equal(writes, 0, label);
  }
});

test('the Windows update smoke reports damaged entries without changing active data or history', async () => {
  const activeTournament = { name: 'Active tournament', players: [{ id: 'active-player' }] };
  const activeRaw = JSON.stringify(activeTournament);
  const validCopy = {
    savedAt: '2026-01-01T00:00:00.000Z',
    raw: JSON.stringify({ format: 'tt-turnier-backup', tournament: { name: 'Readable recovery' } }),
  };
  const recoveryRaw = JSON.stringify([validCopy]);
  const storageValues = new Map([
    ['tt-turnier-state-v2', activeRaw],
    ['tt-turnier-recovery-v1', recoveryRaw],
  ]);
  const actions = [];
  let route = 'overview';
  const context = vm.createContext({
    process: {},
    savedTournamentName: activeTournament.name,
    console: { log: (message) => actions.push(message) },
    localStorage: {
      getItem: (key) => storageValues.get(key) ?? null,
      setItem: (key, value) => storageValues.set(key, String(value)),
    },
    document: {
      querySelector(selector) {
        if (selector === '[data-testid="link-settings"]') {
          return { click() { route = 'settings'; } };
        }
        if (selector === '[data-testid="recovery-history-unreadable"]') {
          const entries = JSON.parse(storageValues.get('tt-turnier-recovery-v1') || '[]');
          const unreadableCount = entries.filter((entry) => {
            try {
              return !JSON.parse(entry.raw)?.tournament?.name;
            } catch {
              return true;
            }
          }).length;
          return route === 'settings' && unreadableCount > 0
            ? {
                textContent: `${unreadableCount} gespeicherte Wiederherstellungskopien können nicht gelesen werden. Lesbare Kopien bleiben verfügbar. Das aktuelle Turnier bleibt unverändert.`,
              }
            : null;
        }
        throw new Error(`Unexpected selector: ${selector}`);
      },
      querySelectorAll(selector) {
        assert.equal(selector, '[data-testid^="recovery-copy-"]');
        const entries = JSON.parse(storageValues.get('tt-turnier-recovery-v1') || '[]');
        return entries.filter((entry) => {
          try {
            return Boolean(JSON.parse(entry.raw)?.tournament?.name);
          } catch {
            return false;
          }
        });
      },
    },
  });
  let reloads = 0;
  context.evaluatePage = async (_url, expression) => vm.runInContext(expression, context);
  context.waitForPageValue = async (_url, expression, expected, description) => {
    assert.equal(vm.runInContext(expression, context), expected, description);
  };
  context.sendDevtoolsCommand = async (_url, method) => {
    assert.equal(method, 'Page.reload');
    route = 'overview';
    reloads += 1;
  };
  vm.runInContext(`${activeTournamentHelper}\n${damagedRecoveryHelper}`, context);
  await context.verifyDamagedRecoveryCopies('test-page');

  assert.equal(storageValues.get('tt-turnier-state-v2'), activeRaw);
  assert.equal(storageValues.get('tt-turnier-recovery-v1'), recoveryRaw);
  assert.equal(reloads, 2);
  assert.equal(actions.length, 1);
  assert.match(actions[0], /reported malformed and incomplete recovery copies/);
  assert.match(
    source,
    /async function restoreRecoveryCopyAfterUpdate\(webSocketUrl\) \{\s*if \(typeof process !== 'undefined' && typeof sendDevtoolsCommand === 'function'\) \{\s*await verifyDamagedRecoveryCopies\(webSocketUrl\);\s*\}\s*await verifyRecoveryCopy/,
  );
});

test('the updated app restores the replacement copy after restoring the older version', async () => {
  const smoke = harness();
  const replacement = smoke.active();
  const older = JSON.parse(smoke.context.recoveryTournamentSnapshot);
  assert.notDeepEqual(older.players, replacement.players);
  assert.notDeepEqual(older.matches, replacement.matches);
  assert.notEqual(older.matches[0].round, replacement.matches[0].round);
  assert.notDeepEqual(older.matches[0].sets, replacement.matches[0].sets);
  await smoke.restore();
  assert.equal(smoke.active().name, 'Before update');
  assert.deepEqual(smoke.active().players, older.players);
  assert.deepEqual(smoke.active().matches, older.matches);
  const restoredStates = [];
  const originalConfirm = smoke.context.document.querySelector.bind(smoke.context.document);
  smoke.context.document.querySelector = (selector) => {
    const element = originalConfirm(selector);
    if (selector.includes('button-confirm-backup-import') && element) {
      const originalClick = element.click.bind(element);
      return {
        click() {
          originalClick();
          restoredStates.push(structuredClone(smoke.active()));
        },
      };
    }
    return element;
  };
  await smoke.restoreReplacement();
  assert.equal(restoredStates.length, 2);
  assert.equal(restoredStates[0].name, 'Replacement');
  assert.deepEqual(restoredStates[0].players, replacement.players);
  assert.deepEqual(restoredStates[0].matches, replacement.matches);
  assert.equal(smoke.active().name, 'Before update');
  assert.deepEqual(smoke.active().players, older.players);
  assert.deepEqual(smoke.active().matches, older.matches);
  assert.deepEqual(smoke.selectedIndices, [1, 0, 0, 0, 0, 0]);
});

test('the updated app completes the older-and-replacement round trip when recovery versions share a name', async () => {
  const smoke = harness({ onlyNewest: true, sameNamedVersions: true });
  await smoke.context.createOlderRecoveryVersion('test-page');
  assert.deepEqual(smoke.copySavedAt(), [
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z',
  ]);
  assert.match(appSource, /Wiederherstellungskopie \{index \+ 1\}/);
  assert.match(appSource, /Wiederherstellungskopie \$\{index \+ 1\} vom \$\{dateTimeLabel\(copy\.savedAt\)\}/);
  const replacement = smoke.active();
  const older = JSON.parse(smoke.context.recoveryTournamentSnapshot);
  assert.equal(older.name, replacement.name);
  assert.notDeepEqual(older.players, replacement.players);
  assert.notDeepEqual(older.matches, replacement.matches);
  await smoke.restore();
  assert.equal(smoke.active().venue, older.venue);
  assert.deepEqual(smoke.active().players, older.players);
  assert.deepEqual(smoke.active().matches, older.matches);
  const restoredStates = [];
  const originalQuery = smoke.context.document.querySelector.bind(smoke.context.document);
  smoke.context.document.querySelector = (selector) => {
    const element = originalQuery(selector);
    if (selector.includes('button-confirm-backup-import') && element) {
      const originalClick = element.click.bind(element);
      return {
        click() {
          originalClick();
          restoredStates.push(structuredClone(smoke.active()));
        },
      };
    }
    return element;
  };
  await smoke.restoreReplacement();
  assert.equal(restoredStates.length, 2);
  assert.equal(restoredStates[0].venue, replacement.venue);
  assert.deepEqual(restoredStates[0].players, replacement.players);
  assert.deepEqual(restoredStates[0].matches, replacement.matches);
  assert.equal(smoke.active().venue, older.venue);
  assert.deepEqual(smoke.active().players, older.players);
  assert.deepEqual(smoke.active().matches, older.matches);
});

test('real distinct recovery import creates three distinct versions and leaves baseline data for fresh follow-up processes', async () => {
  const baselineNames = ['Smoke Herren', 'Smoke Damen', 'Smoke Herren Zwei', 'Smoke Damen Zwei'];
  const baselineSets = [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }];
  const baselineTournament = {
    name: 'Windows restart smoke tournament',
    date: '2026-06-01',
    venue: 'Halle A',
    tableCount: 4,
    groupRounds: 1,
    qualifiersPerGroup: 2,
    phase: 'groups',
    players: baselineNames.map((name, i) => ({ id: `p${i}`, name, category: i % 2 === 0 ? 'men' : 'women', groupId: 'g1' })),
    pairs: [
      { id: 'pair-1', menPlayerId: 'p0', womenPlayerId: 'p1', groupId: 'g1' },
      { id: 'pair-2', menPlayerId: 'p2', womenPlayerId: 'p3', groupId: 'g1' },
    ],
    groups: [{ id: 'g1', name: 'Gruppe A' }],
    matches: [{
      id: 'match-1',
      stage: 'group',
      round: 1,
      groupId: 'g1',
      side1: ['p0', 'p1'],
      side2: ['p2', 'p3'],
      status: 'completed',
      sets: baselineSets,
      winnerSide: 1,
      tableNumber: 1,
    }],
    qualifiedIds: [],
    legacyParticipantNames: [],
  };
  let active = structuredClone(baselineTournament);
  let recovery = [];
  const writtenFiles = new Map();
  let pendingImport = null;
  let preview = null;
  let route = 'overview';

  const makeDocument = () => ({
    get body() {
      const visibleText = route === 'participants'
        ? active.players.map((player) => player.name).join(' ')
        : active.name;
      return { innerText: visibleText };
    },
    querySelector(selector) {
      if (selector === '.app-dialog .metric-value') {
        return preview ? { textContent: preview.name } : null;
      }
      const recoveryIndex = selector.match(/button-preview-recovery-(\d+)/)?.[1];
      if (recoveryIndex !== undefined) {
        const index = Number(recoveryIndex);
        return recovery[index] ? { click() { preview = structuredClone(recovery[index]); } } : null;
      }
      if (selector.includes('button-import-backup')) return route === 'settings' ? {} : null;
      if (selector.includes('backup-similar-name-warning') || selector.includes('backup-import-error')) return null;
      if (selector.includes('button-confirm-backup-import')) {
        return (pendingImport || preview) ? {
          click() {
            const next = pendingImport ?? preview;
            recovery = [structuredClone(active), ...recovery];
            active = structuredClone(next);
            pendingImport = null;
            preview = null;
          },
        } : null;
      }
      if (selector.includes('button-cancel-backup-preview')) {
        return preview ? { click() { preview = null; } } : null;
      }
      if (selector.includes('match-match-1')) {
        const match = active.matches.find((candidate) => candidate.id === 'match-1');
        const namesById = new Map(active.players.map((player) => [player.id, player.name]));
        const players = [...match.side1, ...match.side2].map((id) => namesById.get(id));
        const scores = match.sets.map((set) => `${set.p1}:${set.p2}`);
        return { innerText: `${players.join(' ')} ${scores.join(' ')}` };
      }
      if (selector.includes('link-settings')) return { click() { route = 'settings'; } };
      if (selector.includes('link-participants')) return { click() { route = 'participants'; } };
      if (selector.includes('link-groups')) return { click() { route = 'groups'; } };
      throw new Error(`Unexpected selector: ${selector}`);
    },
  });

  const makeLocalStorage = () => ({
    getItem(key) {
      if (key === 'tt-turnier-state-v2') return JSON.stringify(active);
      if (key === 'tt-turnier-recovery-v1') {
        return JSON.stringify(recovery.map((tournament, idx) => ({
          id: `recovery-${idx}`,
          savedAt: `2026-06-01T00:00:0${idx}.000Z`,
          raw: JSON.stringify({ tournament }),
        })));
      }
      return null;
    },
  });

  const updateContext = vm.createContext({
    recoveryUpdateSmoke: true,
    savedTournamentName: baselineTournament.name,
    recoveryTournamentName: undefined,
    recoveryTournamentSnapshot: undefined,
    savedPlayerNames: [...baselineNames],
    savedPairs: [baselineNames.slice(0, 2), baselineNames.slice(2)],
    savedMatchSets: structuredClone(baselineSets),
    savedMatchSnapshot: undefined,
    savedMatchesSnapshot: undefined,
    console: { log() {} },
    setTimeout(callback) {
      callback();
      return 1;
    },
    window: {},
    localStorage: makeLocalStorage(),
    document: makeDocument(),
    mkdtemp: async (prefix) => `${prefix}tmp`,
    tmpdir: () => '/tmp',
    join: (...parts) => parts.join('/'),
    writeFile: async (filePath, content) => { writtenFiles.set(filePath, content); },
  });
  updateContext.sendDevtoolsCommand = async (_url, method, params = {}) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: 2 };
    if (method === 'DOM.setFileInputFiles') {
      const parsed = JSON.parse(writtenFiles.get(params.files[0]));
      pendingImport = parsed.tournament;
      return {};
    }
    throw new Error(`Unexpected DevTools method: ${method}`);
  };
  updateContext.evaluatePage = async (_url, expression) => vm.runInContext(expression, updateContext);
  updateContext.waitForPageValue = async (_url, expression, expected, description) => {
    assert.equal(vm.runInContext(expression, updateContext), expected, description);
  };

  vm.runInContext(
    `${activeTournamentHelper}\n${snapshotScheduleHelper}\n${createRecoveryHelper}\n${helpers}`,
    updateContext,
  );

  await updateContext.createRecoveryCopyThroughImport('test-page', { sameName: true });
  await updateContext.createOlderRecoveryVersion('test-page');

  // All three versions (older, newer, active replacement) must have distinct players, rounds, and valid set scores.
  assert.equal(recovery.length, 2);
  const olderVersion = recovery[1];
  const newerVersion = recovery[0];
  const replacementVersion = structuredClone(active);
  assert.deepEqual(olderVersion.matches[0].sets, [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }]);
  assert.deepEqual(newerVersion.matches[0].sets, [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }]);
  assert.deepEqual(replacementVersion.matches[0].sets, [{ p1: 11, p2: 4 }, { p1: 11, p2: 9 }]);
  assert.deepEqual(
    [olderVersion.matches[0].round, newerVersion.matches[0].round, replacementVersion.matches[0].round],
    [1, 2, 3],
  );
  assert.equal(replacementVersion.groupRounds, 3);
  assert.notEqual(olderVersion.players[0].name, newerVersion.players[0].name);
  assert.notEqual(newerVersion.players[0].name, replacementVersion.players[0].name);

  await updateContext.restoreRecoveryCopyAfterUpdate('test-page');
  assert.deepEqual(active.players, olderVersion.players);
  assert.deepEqual(active.matches, olderVersion.matches);

  await updateContext.restoreReplacementRecoveryCopyAfterUpdate('test-page');
  // The persisted active tournament returns to the baseline tournament for downstream cross-process smoke runs.
  assert.deepEqual(active.players, baselineTournament.players);
  assert.deepEqual(active.matches, baselineTournament.matches);

  // Simulate a fresh follow-up process (--zip-existing / --zip-return / --unicode-zip-update-resume)
  // starting with savedMatchSnapshot === undefined and baseline expectations.
  const followUpContext = vm.createContext({
    savedTournamentName: baselineTournament.name,
    recoveryTournamentName: baselineTournament.name,
    recoveryTournamentSnapshot: undefined,
    savedPlayerNames: [...baselineNames],
    savedPairs: [baselineNames.slice(0, 2), baselineNames.slice(2)],
    savedMatchSets: structuredClone(baselineSets),
    savedMatchSnapshot: undefined,
    savedMatchesSnapshot: undefined,
    console: { log() {} },
    setTimeout(callback) {
      callback();
      return 1;
    },
    window: {},
    localStorage: makeLocalStorage(),
    document: makeDocument(),
  });
  followUpContext.evaluatePage = async (_url, expression) => vm.runInContext(expression, followUpContext);
  followUpContext.waitForPageValue = async (_url, expression, expected, description) => {
    assert.equal(vm.runInContext(expression, followUpContext), expected, description);
  };
  vm.runInContext(`${activeTournamentHelper}\n${stableTournamentHelper}\n${helpers}`, followUpContext);
  await followUpContext.verifyTournamentAfterRestart('test-page', { verifyRecovery: false });
});

test('creating a second recovery version retains the original as the older selection target', async () => {
  const smoke = harness({ onlyNewest: true });
  await smoke.context.createOlderRecoveryVersion('test-page');
  assert.equal(smoke.context.recoveryTournamentName, 'Before update');
  assert.equal(smoke.context.savedTournamentName, 'Replacement');
  assert.deepEqual(smoke.selectedIndices, [0, 1]);
  await smoke.restore();
  assert.equal(smoke.active().name, 'Before update');
});

test('the updated app selects the exact older copy when recovery versions share a name', async () => {
  const smoke = harness({ onlyNewest: true, sameNamedVersions: true });
  const olderSnapshot = smoke.context.recoveryTournamentSnapshot;
  await smoke.context.createOlderRecoveryVersion('test-page');
  assert.deepEqual(smoke.context.recoveryTournamentSnapshot, olderSnapshot);
  assert.equal(smoke.active().name, 'Replacement');
  assert.notEqual(
    JSON.stringify(smoke.active()),
    olderSnapshot,
    'the two recovery versions must share a name but contain different saved data',
  );
  await smoke.restore();
  assert.equal(smoke.active().name, 'Replacement');
  assert.equal(smoke.active().venue, 'Original venue');
});

test('the updated app rejects the newest copy when it shares the older version name', async () => {
  const smoke = harness({ onlyNewest: true, sameNamedVersions: true, restoreNewest: true });
  await smoke.context.createOlderRecoveryVersion('test-page');
  await assert.rejects(
    smoke.restore(),
    /venue did not match the selected recovery version/,
  );
});

test('the reopened tournament must display every saved player', async () => {
  await assert.rejects(
    harness({ hiddenPlayer: true }).restore(),
    /The reopened app did not display every saved player/,
  );
});

test('ordinary recovery checks only preview and leave the active tournament untouched', async () => {
  const smoke = harness();
  await smoke.context.verifyRecoveryCopy('test-page');
  assert.equal(smoke.active().name, 'Replacement');
  assert.deepEqual(smoke.actions, ['preview', 'cancel']);
});

test('recovery cancellation also preserves the workspace-backed tournament and history', async () => {
  const smoke = harness({ workspaceStorage: true });
  await smoke.context.verifyRecoveryCopy('test-page');
  assert.equal(smoke.active().name, 'Replacement');
  assert.deepEqual(smoke.actions, ['preview', 'cancel']);
});

for (const mutation of ['mutatePreview', 'mutateCancel']) {
  for (const workspaceStorage of [false, true]) {
    test(`recovery cancellation detects ${mutation} changing saved results with workspace storage ${workspaceStorage}`, async () => {
      await assert.rejects(
        harness({ [mutation]: true, workspaceStorage }).context.verifyRecoveryCopy('test-page'),
        /changed the saved active tournament/,
      );
    });
  }
}

test('recovery cancellation detects history metadata changes even when the recovery tournament stays identical', async () => {
  await assert.rejects(
    harness({ mutateHistory: true }).context.verifyRecoveryCopy('test-page'),
    /changed the saved recovery history/,
  );
});

test('recovery cancellation detects a changed active workspace', async () => {
  await assert.rejects(
    harness({ workspaceStorage: true, switchWorkspace: true }).context.verifyRecoveryCopy('test-page'),
    /changed the saved active tournament or workspace selection/,
  );
});

test('recovery cancellation must actually close the preview before comparing saved data', async () => {
  await assert.rejects(
    harness({ keepPreviewOpen: true }).context.verifyRecoveryCopy('test-page'),
    /Cancelling the recovery preview did not close it/,
  );
});

test('the upgrade check fails if the recovery copy disappears', async () => {
  await assert.rejects(harness({ missingRecovery: true }).restore(), /recovery copy was missing/);
});

test('the upgrade check fails if a preview works but restoring does not', async () => {
  await assert.rejects(harness({ rejectRestore: true }).restore(), /could preview but not load/);
});

test('the upgrade check fails if restoring loses the saved match result', async () => {
  await assert.rejects(harness({ loseResults: true }).restore(), /matches did not match the selected recovery version/);
});

test('the upgrade check rejects history containing only the newest copy', async () => {
  await assert.rejects(harness({ onlyNewest: true }).restore(), /requires a distinct non-newest recovery version/);
});

test('the upgrade check detects the newest copy being previewed instead of the selected older copy', async () => {
  await assert.rejects(harness({ previewNewest: true }).restore(), /could not be previewed/);
});

test('the upgrade check detects the newest copy being restored after the older preview', async () => {
  await assert.rejects(harness({ restoreNewest: true }).restore(), /could preview but not load/);
});

for (const [option, field] of [['wrongPlayers', 'players'], ['wrongPairs', 'pairs']]) {
  test(`the upgrade check compares restored ${field} with the selected older version`, async () => {
    await assert.rejects(harness({ [option]: true }).restore(), new RegExp(`${field} did not match the selected recovery version`));
  });
}

test('both update paths create a second recovery version before stopping the old app', () => {
  assert.match(source, /const recoveryUpdateSmoke = zipUpdateSmoke \|\| \(!zipSmoke && !windowsSessionSmoke\);/);
  assert.match(source, /await createRecoveryCopyThroughImport\(appPage\.webSocketDebuggerUrl, \{ sameName: zipUpdateSmoke \}\);\s*if \(zipUpdateSmoke\) await createOlderRecoveryVersion\(appPage\.webSocketDebuggerUrl\);\s*await terminateAppAbruptly\(appProcess\);/);
  assert.match(source, /console\.log\('The installed app saved the tournament, schedule, and completed match result\.'\);\s*await createRecoveryCopyThroughImport\(appPage\.webSocketDebuggerUrl, \{ sameName: true \}\);\s*await createOlderRecoveryVersion\(appPage\.webSocketDebuggerUrl\);\s*await terminateAppAbruptly\(appProcess\);/);
});

test('same-name recovery imports wait for the replacement player list before checking the schedule', () => {
  assert.match(createRecoveryHelper, /const importedPlayerSnapshot = JSON\.stringify\(\s*importedTournament\.players\.map\(\(\{ id, name \}\) => \(\{ id, name \}\)\)/);
  assert.match(createRecoveryHelper, /const importCompletionExpression = distinctTournamentData/);
  assert.match(createRecoveryHelper, /imported\?\.players\?\.map\(\(\{ id, name \}\) => \(\{ id, name \}\)\)/);
  assert.match(createRecoveryHelper, /await waitForPageValue\(\s*webSocketUrl,\s*importCompletionExpression,\s*true/);
});

test('both Windows update paths run the restore check after checking active data', () => {
  const zipSwitch = source.indexOf('executablePath = updatedZipExecutablePath;');
  const zipRestore = source.indexOf('await restoreRecoveryCopyAfterUpdate(appPage.webSocketDebuggerUrl);');
  assert.ok(zipSwitch > 0 && zipRestore > zipSwitch, 'ZIP recovery must be loaded by the updated executable, not the old app');
  assert.match(source.slice(zipSwitch, zipRestore), /await verifyTournamentAfterRestart\(appPage\.webSocketDebuggerUrl\);/);
  assert.match(source.slice(zipSwitch), /if \(zipUpdateSmoke\) \{\s*await restoreRecoveryCopyAfterUpdate\(appPage\.webSocketDebuggerUrl\);\s*await restoreReplacementRecoveryCopyAfterUpdate\(appPage\.webSocketDebuggerUrl\);\s*await importPreUpdateBackup\(appPage\.webSocketDebuggerUrl, preUpdateBackup\);[\s\S]*?executablePath = join\(oldZipAppDirectory, basename\(executablePath\)\);[\s\S]*?await verifyTournamentAfterRestart\(appPage\.webSocketDebuggerUrl\);/);
  assert.match(source, /await updateInstalledAppInPlace\(\);[\s\S]*?await verifyTournamentAfterRestart\(appPage\.webSocketDebuggerUrl\);\s*await restoreRecoveryCopyAfterUpdate\(appPage\.webSocketDebuggerUrl\);\s*await restoreReplacementRecoveryCopyAfterUpdate\(appPage\.webSocketDebuggerUrl\);/);
});

function backupImportHarness({
  rejectBackup = false,
  missingRecovery = false,
  missingPlayer = false,
  missingGroups = false,
  missingMatches = false,
  changedScore = false,
  changedPlayerLink = false,
  missingKnockout = false,
  changedKnockoutRound = false,
  changedKnockoutScore = false,
  changedKnockoutFinalScore = false,
  changedKnockoutPlayerLink = false,
  wrongChampion = false,
  missingBye = false,
  wrongStandings = false,
} = {}) {
  const groupMatches = [
    {
      id: 'group-match-a-b', stage: 'group', round: 1, groupId: 'Group A',
      side1: ['Player One', 'Player Two'], side2: ['Player Three', 'Player Four'],
      status: 'completed', isBye: false,
      sets: [{ p1: 11, p2: 8 }, { p1: 11, p2: 8 }, { p1: 8, p2: 11 }],
      winnerSide: 1,
    },
    {
      id: 'group-match-b-c', stage: 'group', round: 2, groupId: 'Group A',
      side1: ['Player Three', 'Player Four'], side2: ['Player Five', 'Player Six'],
      status: 'completed', isBye: false,
      sets: [{ p1: 11, p2: 1 }, { p1: 11, p2: 1 }],
      winnerSide: 1,
    },
    {
      id: 'group-match-c-d', stage: 'group', round: 3, groupId: 'Group A',
      side1: ['Player Five', 'Player Six'], side2: ['Player Seven', 'Player Eight'],
      status: 'completed', isBye: false,
      sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 5 }, { p1: 5, p2: 11 }],
      winnerSide: 1,
    },
    {
      id: 'group-match-d-a', stage: 'group', round: 4, groupId: 'Group A',
      side1: ['Player Seven', 'Player Eight'], side2: ['Player One', 'Player Two'],
      status: 'completed', isBye: false,
      sets: [{ p1: 11, p2: 4 }, { p1: 11, p2: 4 }, { p1: 4, p2: 11 }],
      winnerSide: 1,
    },
  ];
  const knockoutMatches = [
    {
      id: 'knockout-match',
      stage: 'knockout',
      round: 1,
      groupId: null,
      side1: ['Player One', 'Player Two'],
      side2: ['Player Three', 'Player Four'],
      status: 'completed',
      isBye: false,
      sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }],
      winnerSide: 1,
    },
    {
      id: 'knockout-bye',
      stage: 'knockout',
      round: 1,
      groupId: null,
      side1: ['Player Five', 'Player Six'],
      side2: null,
      status: 'completed',
      isBye: true,
      sets: [],
      winnerSide: 1,
    },
    {
      id: 'knockout-final',
      stage: 'knockout',
      round: 2,
      groupId: null,
      side1: ['Player One', 'Player Two'],
      side2: ['Player Five', 'Player Six'],
      status: 'completed',
      isBye: false,
      sets: [{ p1: 7, p2: 11 }, { p1: 11, p2: 8 }, { p1: 8, p2: 11 }],
      winnerSide: 2,
    },
  ];
  const expected = {
    name: 'Older build tournament',
    playerNames: [
      'Player One', 'Player Two', 'Player Three', 'Player Four',
      'Player Five', 'Player Six', 'Player Seven', 'Player Eight',
    ],
    groups: [{ id: 'group-1', name: 'Group A' }],
    matches: [...groupMatches, ...knockoutMatches],
    groupStandings: {
      groupId: 'group-1',
      playerNames: [
        'Player Four', 'Player Three',
        'Player Eight', 'Player Seven',
        'Player One', 'Player Two',
        'Player Five', 'Player Six',
      ],
    },
  };
  const importedTournament = {
    name: expected.name,
    players: expected.playerNames
      .filter((_, index) => !(missingPlayer && index === expected.playerNames.length - 1))
      .map((name, index) => ({ id: `p${index}`, name })),
    groups: missingGroups ? [] : [{ id: 'group-1', name: 'Group A' }],
    matches: [
      ...(missingMatches ? [] : groupMatches.map((match, index) => ({
        ...match,
        groupId: 'group-1',
        side1: index === 0 && changedPlayerLink
          ? ['p0', 'p2']
          : match.side1.map((name) => `p${expected.playerNames.indexOf(name)}`),
        side2: match.side2?.map((name) => `p${expected.playerNames.indexOf(name)}`) ?? null,
        sets: index === 0 && changedScore
          ? [{ p1: 11, p2: 6 }, { p1: 11, p2: 8 }]
          : match.sets,
      }))),
      ...(!missingKnockout ? knockoutMatches
        .filter((match) => !(missingBye && match.isBye))
        .map((match) => ({
          ...match,
          round: changedKnockoutRound && match.id === 'knockout-final' ? 3 : match.round,
          side1: match.id === 'knockout-match' && changedKnockoutPlayerLink
            ? ['p0', 'p4']
            : match.side1.map((name) => `p${expected.playerNames.indexOf(name)}`),
          side2: match.side2?.map((name) => `p${expected.playerNames.indexOf(name)}`) ?? null,
          sets: changedKnockoutScore && match.id === 'knockout-match'
            ? [{ p1: 11, p2: 6 }, { p1: 11, p2: 8 }]
            : changedKnockoutFinalScore && match.id === 'knockout-final'
              ? [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }]
              : match.sets,
          winnerSide: wrongChampion && match.id === 'knockout-final' ? 1 : match.winnerSide,
        })) : []),
    ],
  };
  const replacedTournament = {
    name: 'Current installed tournament',
    players: [{ id: 'current-1', name: 'Current player one' }, { id: 'current-2', name: 'Current player two' }],
    pairs: [{ id: 'current-pair-1', playerIds: ['current-1', 'current-2'] }],
    groups: [{ id: 'current-group', name: 'Current group' }],
    matches: [{
      id: 'current-match',
      stage: 'group',
      round: 1,
      groupId: 'current-group',
      side1: ['current-1'],
      side2: ['current-2'],
      status: 'completed',
      sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }],
      winnerSide: 1,
    }],
  };
  let active = replacedTournament;
  let recoveryCopies = [];
  let route = 'overview';
  let previewReady = false;
  let selectedFile;
  let recoveryPreviewedName;
  const actions = [];
  const displayedStandings = () => {
    const standings = new Map(importedTournament.players.map((player) => [player.id, {
      name: player.name,
      wins: 0,
      setDifference: 0,
      pointDifference: 0,
    }]));
    for (const match of importedTournament.matches.filter((candidate) =>
      candidate.stage === 'group' && candidate.status === 'completed' && !candidate.isBye && candidate.side2,
    )) {
      let side1Sets = 0;
      let side2Sets = 0;
      let side1Points = 0;
      let side2Points = 0;
      for (const set of match.sets) {
        side1Sets += Number(set.p1 > set.p2);
        side2Sets += Number(set.p2 > set.p1);
        side1Points += set.p1;
        side2Points += set.p2;
      }
      for (const playerId of match.side1) {
        const standing = standings.get(playerId);
        standing.wins += Number(match.winnerSide === 1);
        standing.setDifference += side1Sets - side2Sets;
        standing.pointDifference += side1Points - side2Points;
      }
      for (const playerId of match.side2) {
        const standing = standings.get(playerId);
        standing.wins += Number(match.winnerSide === 2);
        standing.setDifference += side2Sets - side1Sets;
        standing.pointDifference += side2Points - side1Points;
      }
    }
    return [...standings.values()].sort((a, b) =>
      b.wins - a.wins
      || b.setDifference - a.setDifference
      || b.pointDifference - a.pointDifference
      || a.name.localeCompare(b.name, 'de'),
    );
  };
  const context = vm.createContext({
    console: { log() {} },
    window: {},
    localStorage: {
      getItem(key) {
        if (key === 'tt-turnier-state-v2') return JSON.stringify(active);
        if (key === 'tt-turnier-recovery-v1') return JSON.stringify(recoveryCopies);
        return null;
      },
    },
    document: {
      get body() {
        const visibleText = route === 'participants'
          ? active.players.map((player) => player.name).join(' ')
          : route === 'overview' ? active.name : '';
        return { innerText: visibleText };
      },
      querySelectorAll(selector) {
        if (route !== 'standings' || !selector.includes('card-standings-group-1')) return [];
        const standings = displayedStandings();
        const displayed = wrongStandings ? standings.reverse() : standings;
        return displayed.map(({ name }, index) => ({
          querySelector(innerSelector) {
            return innerSelector === '.rank'
              ? { textContent: String(index + 1) }
              : innerSelector === '.strong' ? { textContent: name } : null;
          },
        }));
      },
      querySelector(selector) {
        if (selector.includes('link-settings')) return { click() { route = 'settings'; } };
        if (selector.includes('link-participants')) return { click() { route = 'participants'; } };
        if (selector.includes('link-overview')) return { click() { route = 'overview'; } };
        if (selector.includes('link-groups')) return { click() { route = 'groups'; } };
        if (selector.includes('link-knockout')) return { click() { route = 'knockout'; } };
        if (selector.includes('tab-standings')) return { click() { route = 'standings'; } };
        if (selector.includes('card-standings-group-1')) return route === 'standings' ? {} : null;
        if (selector.includes('champion-card')) {
          if (route !== 'knockout') return null;
          const finalMatch = active.matches.find((match) => match.id === 'knockout-final');
          if (!finalMatch || finalMatch.status !== 'completed' || finalMatch.winnerSide === null) return null;
          const winner = finalMatch.winnerSide === 1 ? finalMatch.side1 : finalMatch.side2;
          const playersById = new Map(active.players.map((player) => [player.id, player.name]));
          return {
            innerText: winner.map((id) => playersById.get(id)).join(' '),
          };
        }
        const finalMatchId = selector.match(/bracket-match-(knockout-final)/)?.[1];
        if (finalMatchId) {
          if (route !== 'knockout') return null;
          const finalMatch = active.matches.find((match) => match.id === finalMatchId);
          if (!finalMatch) return null;
          const playersById = new Map(active.players.map((player) => [player.id, player.name]));
          const names = [...finalMatch.side1, ...(finalMatch.side2 ?? [])].map((id) => playersById.get(id));
          return { innerText: `${names.join(' ')} ${finalMatch.sets.map((set) => `${set.p1}:${set.p2}`).join(' ')}` };
        }
        if (selector.includes('button-import-backup')) return {};
        if (selector.includes('button-confirm-backup-import')) {
          return previewReady ? {
            click() {
              if (!missingRecovery) {
                recoveryCopies = [{
                  savedAt: '2026-11-16T12:00:00.000Z',
                  raw: JSON.stringify({ tournament: replacedTournament }),
                }];
              }
              active = importedTournament;
              route = 'overview';
              previewReady = false;
            },
          } : null;
        }
        return null;
      },
    },
  });
  context.sendDevtoolsCommand = async (_url, method, params = {}) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: 2 };
    if (method === 'DOM.setFileInputFiles') {
      selectedFile = params.files[0];
      previewReady = !rejectBackup;
      return {};
    }
    throw new Error(`Unexpected DevTools method: ${method}`);
  };
  context.evaluatePage = async (_url, expression) => vm.runInContext(expression, context);
  context.waitForPageValue = async (_url, expression, expectedValue, description) => {
    const actual = vm.runInContext(expression, context);
    if (actual !== expectedValue) {
      throw new Error(`${description} (last value: ${JSON.stringify(actual)}).`);
    }
  };
  context.verifyRecoveryCopy = async (_url, { restore = false } = {}) => {
    recoveryPreviewedName = context.recoveryTournamentName;
    assert.equal(recoveryPreviewedName, replacedTournament.name);
    actions.push(restore ? 'restore-displaced' : 'preview-displaced');
    if (restore) active = JSON.parse(recoveryCopies[0].raw).tournament;
  };
  vm.runInContext(`${activeTournamentHelper}\n${backupImportHelper}\n${importedBackupRestartHelper}`, context);
  return {
    context,
    expected,
    recoveryPreviewedName: () => recoveryPreviewedName,
    selectedFile: () => selectedFile,
    import: () => context.importPreUpdateBackup('test-page', {
      path: 'C:\\old-build\\turnier-sicherung.json',
      expected,
    }),
    verifyRestart: () => context.verifyImportedPreUpdateBackupAfterRestart('test-page', { expected }),
    restoreDisplaced: () => context.restoreDisplacedTournamentAfterOlderBackupImport('test-page'),
    route: () => route,
    active: () => active,
    replacedTournament,
    actions,
  };
}

function preUpdateFixtureHarness() {
  const tournament = {
    name: 'Fixture export tournament',
    players: [
      { id: 'p0', name: 'Player One', category: 'men', groupId: 'g1' },
      { id: 'p1', name: 'Player Two', category: 'women', groupId: 'g1' },
      { id: 'p2', name: 'Player Three', category: 'men', groupId: 'g1' },
      { id: 'p3', name: 'Player Four', category: 'women', groupId: 'g1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'p0', womenPlayerId: 'p1', groupId: 'g1' },
      { id: 'pair-2', menPlayerId: 'p2', womenPlayerId: 'p3', groupId: 'g1' },
    ],
    groups: [{ id: 'g1', name: 'Group A' }],
    matches: [{
      id: 'group-match',
      stage: 'group',
      round: 1,
      groupId: 'g1',
      side1: ['p0', 'p1'],
      side2: ['p2', 'p3'],
      status: 'completed',
      sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }],
      winnerSide: 1,
    }],
  };
  const context = vm.createContext({
    savedTournamentName: tournament.name,
    savedPlayerNames: tournament.players.map((player) => player.name),
    localStorage: {
      value: JSON.stringify(tournament),
      getItem(key) {
        return key === 'tt-turnier-state-v2' ? this.value : null;
      },
      setItem(key, value) {
        assert.equal(key, 'tt-turnier-state-v2');
        this.value = value;
      },
    },
  });
  context.evaluatePage = async (_url, expression) => vm.runInContext(expression, context);
  context.sendDevtoolsCommand = async (_url, method) => {
    assert.equal(method, 'Page.reload');
    return {};
  };
  context.waitForPageValue = async (_url, expression, expected, description) => {
    assert.equal(vm.runInContext(expression, context), expected, description);
  };
  vm.runInContext(`${activeTournamentHelper}\n${preUpdateFixtureHelper}`, context);
  return { context, readTournament: () => JSON.parse(context.localStorage.value) };
}

test('the updated app imports an older backup and previews the replaced tournament from recovery', async () => {
  const smoke = backupImportHarness();
  await smoke.import();
  assert.equal(smoke.selectedFile(), 'C:\\old-build\\turnier-sicherung.json');
  assert.equal(smoke.route(), 'overview');
  assert.equal(smoke.context.savedTournamentName, smoke.expected.name);
  assert.equal(smoke.context.recoveryTournamentName, 'Current installed tournament');
  assert.equal(smoke.recoveryPreviewedName(), 'Current installed tournament');
});

test('the older-backup import survives an updated-app restart and restores all displaced data', async () => {
  const smoke = backupImportHarness();
  await smoke.import();
  const standingsByName = new Map(smoke.expected.playerNames.map((name) => [name, {
    wins: 0,
    setDifference: 0,
    pointDifference: 0,
  }]));
  for (const match of smoke.expected.matches.filter((candidate) => candidate.stage === 'group')) {
    let side1Sets = 0;
    let side2Sets = 0;
    let side1Points = 0;
    let side2Points = 0;
    for (const set of match.sets) {
      side1Sets += Number(set.p1 > set.p2);
      side2Sets += Number(set.p2 > set.p1);
      side1Points += set.p1;
      side2Points += set.p2;
    }
    for (const name of match.side1) {
      const standing = standingsByName.get(name);
      standing.wins += Number(match.winnerSide === 1);
      standing.setDifference += side1Sets - side2Sets;
      standing.pointDifference += side1Points - side2Points;
    }
    for (const name of match.side2) {
      const standing = standingsByName.get(name);
      standing.wins += Number(match.winnerSide === 2);
      standing.setDifference += side2Sets - side1Sets;
      standing.pointDifference += side2Points - side1Points;
    }
  }
  assert.deepEqual(
    ['Player Four', 'Player Eight', 'Player One', 'Player Five'].map((name) => {
      const { wins, setDifference, pointDifference } = standingsByName.get(name);
      return [wins, setDifference, pointDifference];
    }),
    [[1, 1, 17], [1, 0, 1], [1, 0, -4], [1, -1, -14]],
  );
  assert.deepEqual(smoke.expected.groupStandings.playerNames, [
    'Player Four', 'Player Three',
    'Player Eight', 'Player Seven',
    'Player One', 'Player Two',
    'Player Five', 'Player Six',
  ]);
  assert.equal(smoke.route(), 'overview');
  await smoke.verifyRestart();
  assert.equal(smoke.active().name, smoke.expected.name);
  await smoke.restoreDisplaced();
  assert.equal(JSON.stringify(smoke.active()), JSON.stringify(smoke.replacedTournament));
  assert.deepEqual(smoke.actions.slice(-2), ['preview-displaced', 'restore-displaced']);
});

test('the Windows smoke restarts the updated app before restoring the older-backup recovery copy', () => {
  const zipStart = source.indexOf('await importPreUpdateBackup(appPage.webSocketDebuggerUrl, preUpdateBackup);', source.indexOf('if (zipUpdateSmoke) {'));
  const zipRestart = source.indexOf('await verifyImportedPreUpdateBackupAfterRestart(appPage.webSocketDebuggerUrl, preUpdateBackup);', zipStart);
  const zipRestore = source.indexOf('await restoreDisplacedTournamentAfterOlderBackupImport(appPage.webSocketDebuggerUrl);', zipRestart);
  const installedImport = source.lastIndexOf('await importPreUpdateBackup(appPage.webSocketDebuggerUrl, preUpdateBackup);');
  const installedRestart = source.indexOf('await verifyImportedPreUpdateBackupAfterRestart(appPage.webSocketDebuggerUrl, preUpdateBackup);', installedImport);
  const installedRestore = source.indexOf('await restoreDisplacedTournamentAfterOlderBackupImport(appPage.webSocketDebuggerUrl);', installedRestart);

  assert.ok(zipStart > 0 && zipRestart > zipStart && zipRestore > zipRestart);
  assert.match(source.slice(zipStart, zipRestart), /await stopApp\(appProcess, appPage\.webSocketDebuggerUrl\);[\s\S]*?appProcess = launchApp\(\);[\s\S]*?appPage = await waitForAppPage\(appProcess\);/);
  assert.ok(installedImport > 0 && installedRestart > installedImport && installedRestore > installedRestart);
  assert.match(source.slice(installedImport, installedRestart), /await stopApp\(appProcess, appPage\.webSocketDebuggerUrl\);[\s\S]*?appProcess = launchApp\(\);[\s\S]*?appPage = await waitForAppPage\(appProcess\);/);
});

test('the Windows ZIP smoke opens and extracts a legacy recovery archive through File Explorer', () => {
  const helperStart = source.indexOf('async function verifyRecoveryHistoryArchiveInExplorer(');
  const helperEnd = source.indexOf('\nasync function waitForConcurrentPrivacyPeer(', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = source.slice(helperStart, helperEnd);
  const explorerEntryPattern = source.match(
    /const explorerRecoveryEntryPattern\s*=\s*String\.raw`([^`]+)`;/,
  )?.[1];
  assert.ok(explorerEntryPattern, 'the Explorer entry pattern should be defined once for the smoke check');
  const explorerEntryName = new RegExp(explorerEntryPattern);
  assert.equal(explorerEntryName.test('wiederherstellung-01-2026-12-25'), true);
  assert.equal(explorerEntryName.test('wiederherstellung-01-2026-12-25.json'), true);
  assert.equal(explorerEntryName.test('wiederherstellung-02-2026-12-25'), false);

  assert.match(helper, /localStorage\.setItem\('tt-turnier-recovery-v1', raw\)/);
  assert.match(helper, /Page\.reload/);
  assert.match(helper, /button-download-recovery-history/);
  assert.match(helper, /Shell\.Application/);
  assert.match(helper, /-notmatch '\$\{explorerRecoveryEntryPattern\}'/);
  assert.match(helper, /Start-Process -FilePath .*explorer\.exe/);
  assert.match(helper, /Expand-Archive/);
  assert.ok(helper.includes(String.raw`!/^wiederherstellung-01-\d{4}-\d{2}-\d{2}\.json$/i.test(jsonFiles[0])`));
  assert.match(helper, /JSON\.parse\(await readFile/);
  assert.match(helper, /backup\?\.format !== 'tt-turnier-backup'/);
  assert.match(source, /if \(!zipUpdateSmoke\) \{\s*await verifyRecoveryHistoryArchiveInExplorer\(appPage\.webSocketDebuggerUrl\);\s*\}/);
});

test('the older-build export fixture contains linked knockout rounds, a result, and a bye', async () => {
  const smoke = preUpdateFixtureHarness();
  const fixture = await smoke.context.preparePreUpdateBackupFixture('test-page');
  const tournament = smoke.readTournament();
  const knockout = tournament.matches.filter((match) => match.stage === 'knockout');
  const groupMatches = tournament.matches.filter((match) => match.stage === 'group');
  const final = knockout.find((match) => match.id === 'windows-smoke-knockout-final');
  assert.equal(tournament.players.length, 8);
  assert.equal(tournament.pairs.length, 4);
  assert.deepEqual([...fixture.expectedStandings], [
    'Player Four', 'Player Three',
    'Standings Tie-break Damen', 'Standings Tie-break Herren',
    'Player One', 'Player Two',
    'Fixture export tournament KO Damen', 'Fixture export tournament KO Herren',
  ]);
  assert.deepEqual(groupMatches.map((match) => [match.round, match.winnerSide]), [
    [1, 1], [2, 1], [3, 1], [4, 1],
  ]);
  assert.deepEqual(groupMatches.map((match) => match.sets.length), [2, 2, 2, 2]);
  assert.equal(tournament.groupRounds, 4);
  const standingsByPlayer = new Map(tournament.players.map((player) => [player.id, {
    name: player.name, wins: 0, setDifference: 0, pointDifference: 0, pointsFor: 0,
  }]));
  for (const match of groupMatches) {
    let side1Sets = 0;
    let side2Sets = 0;
    let side1Points = 0;
    let side2Points = 0;
    for (const set of match.sets) {
      side1Sets += Number(set.p1 > set.p2);
      side2Sets += Number(set.p2 > set.p1);
      side1Points += set.p1;
      side2Points += set.p2;
    }
    for (const playerId of match.side1) {
      const standing = standingsByPlayer.get(playerId);
      standing.wins += Number(match.winnerSide === 1);
      standing.setDifference += side1Sets - side2Sets;
      standing.pointDifference += side1Points - side2Points;
      standing.pointsFor += side1Points;
    }
    for (const playerId of match.side2) {
      const standing = standingsByPlayer.get(playerId);
      standing.wins += Number(match.winnerSide === 2);
      standing.setDifference += side2Sets - side1Sets;
      standing.pointDifference += side2Points - side1Points;
      standing.pointsFor += side2Points;
    }
  }
  const expectedStatExamples = [
    ['Player Three', 1, 0, 14, 38],
    ['Standings Tie-break Herren', 1, 0, 2, 32],
    ['Player One', 1, 0, -8, 30],
    ['Fixture export tournament KO Herren', 1, 0, -8, 24],
  ];
  for (const [name, wins, setDifference, pointDifference, pointsFor] of expectedStatExamples) {
    const player = tournament.players.find((candidate) => candidate.name === name);
    const standing = standingsByPlayer.get(player.id);
    assert.deepEqual(
      [standing.wins, standing.setDifference, standing.pointDifference, standing.pointsFor],
      [wins, setDifference, pointDifference, pointsFor],
      `${name} should exercise the intended tied-standing tiebreak`,
    );
  }
  assert.deepEqual(
    [...standingsByPlayer.values()]
      .sort((a, b) =>
        b.wins - a.wins
        || b.setDifference - a.setDifference
        || b.pointDifference - a.pointDifference
        || b.pointsFor - a.pointsFor
        || a.name.localeCompare(b.name, 'de'),
      )
      .map(({ name }) => name),
    [...fixture.expectedStandings],
  );
  assert.deepEqual([...new Set(knockout.map((match) => match.round))], [1, 2]);
  assert.ok(knockout.some((match) => match.status === 'completed' && match.sets.length === 2 && match.winnerSide === 1));
  assert.equal(final?.status, 'completed');
  assert.deepEqual(final?.sets, [{ p1: 7, p2: 11 }, { p1: 11, p2: 8 }, { p1: 8, p2: 11 }]);
  assert.equal(final?.winnerSide, 2);
  assert.ok(knockout.some((match) => match.isBye && match.side2 === null && match.side1.every((id) =>
    tournament.players.some((player) => player.id === id),
  )));
  assert.ok(knockout.every((match) => [...match.side1, ...(match.side2 || [])].every((id) =>
    tournament.players.some((player) => player.id === id),
  )));
});

test('pre-update fixture refreshes restart expectations before exporting', () => {
  const fixtureIndex = createPreUpdateBackupHelper.indexOf('const preparedTournament = await evaluatePage');
  const expectationIndex = createPreUpdateBackupHelper.indexOf(
    'updateSavedTournamentExpectation(preparedTournament)',
    fixtureIndex,
  );
  const backupIndex = createPreUpdateBackupHelper.indexOf('const backupPath', fixtureIndex);
  assert.ok(fixtureIndex >= 0 && expectationIndex > fixtureIndex && backupIndex > expectationIndex);
});

test('the older-backup check fails if the replaced tournament is absent from recovery history', async () => {
  await assert.rejects(
    backupImportHarness({ missingRecovery: true }).import(),
    /did not keep the replaced tournament in recovery history/,
  );
});

test('the recovery-copy smoke waits for the imported recovery snapshot to persist', () => {
  assert.match(
    createRecoveryHelper,
    /await waitForPageValue\([\s\S]*?Replacing a tournament did not save its recovery copy/,
  );
});

test('the backup compatibility check fails when the updated app rejects the backup', async () => {
  await assert.rejects(
    backupImportHarness({ rejectBackup: true }).import(),
    /rejected the pre-update backup/,
  );
});

test('a rejected pre-update backup reports the visible import state', () => {
  const importHelper = source.slice(
    source.indexOf('async function importPreUpdateBackup('),
    source.indexOf('async function verifyImportedPreUpdateBackupAfterRestart('),
  );
  assert.match(importHelper, /backup-import-error/);
  assert.match(importHelper, /backup-preview-import-error/);
  assert.match(importHelper, /input-import-backup-file/);
  assert.match(importHelper, /Import state:/);
});

test('the backup compatibility check fails when an imported player is missing', async () => {
  await assert.rejects(
    backupImportHarness({ missingPlayer: true }).import(),
    /did not import the pre-update tournament, players, groups, schedule, scores, and player links/,
  );
});

for (const [option, description] of [
  ['missingGroups', 'groups'],
  ['missingMatches', 'scheduled matches'],
  ['changedScore', 'completed scores'],
  ['changedPlayerLink', 'match player links'],
]) {
  test(`the backup compatibility check fails when imported ${description} are missing or changed`, async () => {
    await assert.rejects(
      backupImportHarness({ [option]: true }).import(),
      /did not import the pre-update tournament, players, groups, schedule, scores, and player links/,
    );
  });
}

for (const [option, description] of [
  ['missingKnockout', 'knockout rounds'],
  ['changedKnockoutRound', 'knockout round numbers'],
  ['changedKnockoutScore', 'knockout results'],
  ['changedKnockoutFinalScore', 'knockout final scores'],
  ['changedKnockoutPlayerLink', 'knockout player links'],
  ['missingBye', 'knockout byes'],
]) {
  test(`the backup compatibility check fails when imported ${description} are missing or changed`, async () => {
    await assert.rejects(
      backupImportHarness({ [option]: true }).import(),
      /did not import the pre-update tournament, players, groups, schedule, scores, and player links/,
    );
  });
}

test('the backup compatibility check rejects a final that names the wrong champion', async () => {
  await assert.rejects(
    backupImportHarness({ wrongChampion: true }).import(),
    /did not import the pre-update tournament, players, groups, schedule, scores, and player links/,
  );
});

test('the backup compatibility check fails when imported scores do not produce the expected standings', async () => {
  await assert.rejects(
    backupImportHarness({ wrongStandings: true }).import(),
    /did not recalculate the expected group standings from the imported completed matches/,
  );
});

test('group standings smoke waits for rendered navigation before clicking after reload', () => {
  const clickIndex = backupImportHelper.indexOf('?.click()');
  assert.ok(clickIndex > 0, 'the standings navigation click must remain in the smoke helper');
  assert.match(
    backupImportHelper.slice(0, clickIndex),
    /await waitForPageValue\([\s\S]*link-groups/,
  );
});

test('the first restart snapshot waits for storage normalization to settle', () => {
  const restartHelper = source.slice(
    source.indexOf('async function verifyTournamentAfterRestart('),
    source.indexOf('async function verifyUnicodeTournamentNamesAfterRestart('),
  );
  assert.match(restartHelper, /await waitForStableActiveTournament\(webSocketUrl\)/);
  assert.match(source, /stableReads >= 5/);
});

test('restart data comparison ignores object-key order but preserves array order', () => {
  const sameJsonValue = vm.runInNewContext(`${sameJsonValueHelper}\nsameJsonValue`);
  assert.equal(sameJsonValue(
    [{ id: 'match-1', sets: [{ p1: 11, p2: 8 }] }],
    [{ sets: [{ p2: 8, p1: 11 }], id: 'match-1' }],
  ), true);
  assert.equal(sameJsonValue(['first', 'second'], ['second', 'first']), false);
});

test('the existing ZIP replacement smoke expects the preserved tournament name', () => {
  const restartBranch = source.slice(
    source.indexOf('} else if (zipExistingSmoke || zipReturnSmoke || zipSecondReturnSmoke) {'),
    source.indexOf("if (zipReturnSmoke) await verifySecondUsersTournamentIsNotVisible", source.indexOf('} else if (zipExistingSmoke || zipReturnSmoke || zipSecondReturnSmoke) {')),
  );
  assert.match(restartBranch, /else if \(zipExistingSmoke\) \{\s*savedTournamentName = firstAccountTournamentName;/);
  assert.match(restartBranch, /recoveryTournamentName = firstAccountTournamentName;/);
});

test('fresh ZIP update checks select the newest matching saved recovery version', () => {
  const recoveryTargetHelper = source.slice(
    source.indexOf('async function setRecoveryTargetByName('),
    source.indexOf('async function waitForStableActiveTournament('),
  );
  const restartBranch = source.slice(
    source.indexOf('} else if (zipExistingSmoke || zipReturnSmoke || zipSecondReturnSmoke) {'),
    source.indexOf("if (zipReturnSmoke) await verifySecondUsersTournamentIsNotVisible", source.indexOf('} else if (zipExistingSmoke || zipReturnSmoke || zipSecondReturnSmoke) {')),
  );
  assert.match(recoveryTargetHelper, /return matches\.length \? JSON\.stringify\(matches\[0\]\) : null/);
  assert.ok(
    restartBranch.indexOf('await setRecoveryTargetByName') < restartBranch.indexOf('await verifyTournamentAfterRestart'),
    'the fresh process must select a real stored recovery copy before checking its preview',
  );
  const failedReplacementStart = source.indexOf('async function verifyFailedZipReplacementRecovery()');
  const failedReplacementEnd = source.indexOf('\nasync function ', failedReplacementStart + 1);
  const failedReplacementRecovery = source.slice(failedReplacementStart, failedReplacementEnd);
  assert.match(failedReplacementRecovery, /recoveryTournamentName \?\?= savedTournamentName;/);
  assert.ok(
    failedReplacementRecovery.indexOf('await setRecoveryTargetByName') <
      failedReplacementRecovery.indexOf('await verifyTournamentAfterRestart'),
    'failed ZIP replacement recovery must initialize the saved recovery target before checking its copy',
  );
});

test('ZIP account return selects its own saved workspace before checking recovery', () => {
  const returnBranchStart = source.indexOf('} else if (zipExistingSmoke || zipReturnSmoke || zipSecondReturnSmoke) {');
  const returnBranchEnd = source.indexOf('} else if (zipUnicodeStorageSmoke) {', returnBranchStart);
  const returnBranch = source.slice(returnBranchStart, returnBranchEnd);
  assert.ok(
    returnBranch.indexOf('await selectTournamentWorkspaceByName') <
      returnBranch.indexOf('await setRecoveryTargetByName'),
  );
  assert.match(returnBranch, /selectTournamentWorkspaceByName\(appPage\.webSocketDebuggerUrl, savedTournamentName\)/);
  assert.match(
    returnBranch,
    /verifyAccountBackupExport\(\s*appPage\.webSocketDebuggerUrl,\s*`\$\{firstAccountTournamentName\} replacement`/,
  );
});

test('Windows pair smoke checks only members of pairs already registered', () => {
  const tournamentSetup = source.slice(
    source.indexOf('async function createSmokeTournament('),
    source.indexOf('async function verifyTournamentAfterRestart(', source.indexOf('async function createSmokeTournament(')),
  );
  assert.match(tournamentSetup, /savedPairs\.slice\(0, pairIndex \+ 1\)\.flat\(\)/);
});

test('Unicode ZIP workspace fixtures clear stale pair-list text before filling pair members', () => {
  const secondaryWorkspaceStart = source.indexOf('async function createUnicodeZipSecondaryWorkspace(');
  const secondaryWorkspaceEnd = source.indexOf('\nasync function ', secondaryWorkspaceStart + 1);
  const secondaryWorkspace = source.slice(secondaryWorkspaceStart, secondaryWorkspaceEnd);
  assert.match(secondaryWorkspace, /link-participants[\s\S]*button-add-empty-pair/);
  assert.match(secondaryWorkspace, /input-pair-list[\s\S]*setter\.call\(textarea, ''\)[\s\S]*input-pair-man/);
});

test('Unicode ZIP profile restart checks the tournament and player names it actually saved', () => {
  const resumeBranchStart = source.indexOf('} else if (unicodeZipUpdateResumeSmoke) {');
  const resumeBranchEnd = source.indexOf('\n    } else if ', resumeBranchStart + 1);
  const resumeBranch = source.slice(resumeBranchStart, resumeBranchEnd);
  assert.match(resumeBranch, /savedTournamentName = unicodeProfileTournamentName/);
  assert.match(resumeBranch, /unicodeProfilePlayerNames\.slice\(0, 2\)/);
  assert.match(resumeBranch, /unicodeProfilePlayerNames\.slice\(2\)/);
});

test('Unicode ZIP restart checks the current imported tournament name and players', () => {
  const unicodeRestartStart = source.indexOf('async function verifyUnicodeTournamentNamesAfterRestart(');
  const unicodeRestartEnd = source.indexOf('\nasync function ', unicodeRestartStart + 1);
  const unicodeRestart = source.slice(unicodeRestartStart, unicodeRestartEnd);
  assert.match(unicodeRestart, /names\.tournament !== savedTournamentName/);
  assert.match(unicodeRestart, /JSON\.stringify\(names\.players\) !== JSON\.stringify\(savedPlayerNames\)/);
});

test('Unicode ZIP recovery snapshots include the completed pre-update backup fixture', () => {
  const backupCall = source.indexOf(
    'preUpdateBackup = await createPreUpdateBackup(appPage.webSocketDebuggerUrl);',
  );
  const snapshotRefresh = source.indexOf(
    'zipUpdateWorkspaceSnapshot = backupFixtureSnapshot;',
    backupCall,
  );
  assert.ok(backupCall > 0 && snapshotRefresh > backupCall);
  assert.match(source.slice(backupCall, snapshotRefresh), /activeWorkspace\.pairCount !== savedPairs\.length/);
});

test('Windows smoke closes app processes from the ZIP executable before releasing it', () => {
  const stopAppStart = source.indexOf('async function stopApp(');
  const processLookupStart = source.indexOf('function getRunningAppProcessIds()', stopAppStart);
  const processLookupEnd = source.indexOf('\nasync function terminateAppAbruptly(', processLookupStart);
  const processHelpers = source.slice(stopAppStart, processLookupEnd);
  assert.match(processHelpers, /getRunningAppProcessIds\(\)/);
  assert.match(processHelpers, /taskkill/);
  assert.match(processHelpers, /ExecutablePath\.Equals\(\$expectedPath, \[StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(processHelpers, /did not release its executable after being closed/);
});

test('same-name recovery restore waits for a changed tournament marker', () => {
  assert.match(verifyRecoveryCopyHelper, /restored\?\.venue !== \$\{JSON\.stringify\(replacedTournament\.venue\)\}/);
  assert.match(verifyRecoveryCopyHelper, /Boolean\(button\) && !button\.disabled/);
  assert.match(verifyRecoveryCopyHelper, /backup-similar-name-warning/);
  assert.match(verifyRecoveryCopyHelper, /backup-import-error/);
  assert.match(verifyRecoveryCopyHelper, /await waitForPageValue\(\s*webSocketUrl,\s*restoreCompletionExpression/);
});

test('the installed-app smoke exports before updating and imports after the updated reinstall', () => {
  const exportCall = source.indexOf('preUpdateBackup = await createPreUpdateBackup(appPage.webSocketDebuggerUrl);');
  const rejectedUpdateCall = source.indexOf('await rejectInterruptedInstalledAppUpdate();');
  const updateCall = source.indexOf('await updateInstalledAppInPlace();');
  const reinstallCall = source.indexOf('await reinstallInstalledApp();');
  const importCall = source.indexOf('await importPreUpdateBackup(appPage.webSocketDebuggerUrl, preUpdateBackup);', reinstallCall);
  const rejectedShortcutCheck = source.indexOf("await verifyInstalledShortcuts('after a rejected update');", rejectedUpdateCall);
  assert.ok(exportCall > 0 && rejectedUpdateCall > exportCall, 'the failed update must be attempted after saving the older app state');
  assert.ok(
    rejectedShortcutCheck > rejectedUpdateCall && updateCall > rejectedShortcutCheck,
    'both previous-app shortcuts must launch and verify recovery history before the successful update begins',
  );
  assert.match(
    source,
    /const previousExecutableHash = await rejectInterruptedInstalledAppUpdate\(\);[\s\S]*?if \(\(await sha256File\(executablePath\)\) !== previousExecutableHash\)/,
  );
  assert.ok(reinstallCall > updateCall && importCall > reinstallCall, 'the updated app must import the old backup');
});

test('pull-request Windows installer smoke verifies a rejected update without publishing release assets', async () => {
  const workflow = await readFile(new URL('../../../.github/workflows/windows-installer.yml', import.meta.url), 'utf8');
  const smokeJob = workflow.slice(
    workflow.indexOf('  smoke-test-installer:'),
    workflow.indexOf('\n  publish-release:', workflow.indexOf('  smoke-test-installer:')),
  );
  const publishJob = workflow.slice(workflow.indexOf('  publish-release:'));
  assert.match(smokeJob, /if: github\.event_name == 'pull_request' \|\|/);
  assert.match(smokeJob, /Verify tournament data survives rejected and successful installer updates/);
  assert.match(smokeJob, /desktop:windows:installer:smoke/);
  assert.match(smokeJob, /tt turnier smoke install/);
  assert.match(smokeJob, /\/D=\{0\}/);
  assert.doesNotMatch(smokeJob, /Attach Windows builds to GitHub release assets/);
  assert.match(publishJob, /if: github\.event_name == 'release'/);
  assert.match(
    source,
    /await rejectInterruptedInstalledAppUpdate\(\);[\s\S]*?await verifyInstalledShortcuts\('after a rejected update'\);/,
  );
  assert.match(source, /await verifyInstalledShortcuts\('after the successful in-place update'\);/);
  assert.match(source, /await verifyInstalledShortcuts\('after uninstall and reinstall', alternateInstallDirectory\);/);
});

test('failed Windows installer and persistence smoke checks upload their logs only on failure', async () => {
  const workflow = await readFile(new URL('../../../.github/workflows/windows-installer.yml', import.meta.url), 'utf8');
  const smokeJob = workflow.slice(
    workflow.indexOf('  smoke-test-installer:'),
    workflow.indexOf('\n  publish-release:', workflow.indexOf('  smoke-test-installer:')),
  );
  const uploadStep = smokeJob.split('- name: Upload Windows smoke logs after failure\n')[1];
  assert.ok(uploadStep, 'the Windows smoke-log artifact step must exist');
  assert.match(uploadStep, /if: failure\(\)/);
  assert.match(uploadStep, /uses: actions\/upload-artifact@v4/);
  assert.match(uploadStep, /tt-turnier-windows-smoke-logs\/\*\.log/);
  assert.match(uploadStep, /if-no-files-found: ignore/);
  assert.match(smokeJob, /Get-ChildItem -LiteralPath \$sourceDirectory -Filter "\*\.log" -File -Recurse[\s\S]*?Copy-Item/);
  assert.match(smokeJob, /installer-update-smoke\.log/);
  assert.match(smokeJob, /desktop:windows:installer:smoke[\s\S]*?\*> \$logPath/);
});

function windowsSessionRestartHarness({
  missingPlayer = false,
  missingTournament = false,
  missingResult = false,
  missingPendingMatch = false,
  changedSessionSnapshot = false,
  japaneseNames = false,
} = {}) {
  const names = japaneseNames
    ? ['小林 玲奈', '佐藤 健', '高橋 美咲', '鈴木 大輔', '山田 彩', '伊藤 翔']
    : ['Smoke Herren', 'Smoke Damen', 'Smoke Herren Zwei', 'Smoke Damen Zwei'];
  const tournamentName = japaneseNames ? '東京 卓球大会 2026' : 'Windows restart smoke tournament';
  const match = {
    id: 'match-1',
    status: 'completed',
    sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }],
    winnerSide: 1,
    side1: names.slice(0, 2),
    side2: names.slice(2),
  };
  const pendingMatch = {
    id: 'match-2',
    status: 'pending',
    sets: [],
    winnerSide: null,
    side1: names.slice(0, 2),
    side2: names.slice(2, 4),
  };
  const savedState = {
    name: missingTournament ? 'Different tournament' : tournamentName,
    players: names.slice(missingPlayer ? 1 : 0),
    pairCount: japaneseNames ? 3 : 2,
    matchCount: japaneseNames ? 3 : 1,
    matches: japaneseNames ? [match, pendingMatch] : [match],
    completedMatch: missingResult ? null : match,
    pendingMatch: japaneseNames && !missingPendingMatch ? pendingMatch : null,
  };
  const expectedSnapshot = japaneseNames ? structuredClone(savedState) : undefined;
  if (changedSessionSnapshot) expectedSnapshot.matches[1].status = 'in_progress';
  const pageChecks = [];
  const context = vm.createContext({
    savedTournamentName: tournamentName,
    savedPlayerNames: names,
    savedPairs: japaneseNames
      ? [names.slice(0, 2), names.slice(2, 4), names.slice(4, 6)]
      : [names.slice(0, 2), names.slice(2)],
    savedMatchSets: match.sets,
    savedPendingMatchSnapshot: japaneseNames ? pendingMatch : undefined,
    windowsSessionExpectedSnapshot: expectedSnapshot,
    activeTournamentExpression: () => 'savedTournamentExpression',
    evaluatePage: async (_url, expression) => {
      if (expression.includes('const saved =')) return savedState;
    },
    waitForPageValue: async (_url, expression, expected, description) => {
      pageChecks.push({ expression, description });
      assert.equal(expected, true);
    },
    document: {
      body: { innerText: names.join(' ') },
      querySelector: () => ({ click() {} }),
    },
    console: { log() {} },
  });
  vm.runInContext(windowsSessionRestartHelper, context);
  return {
    context,
    pageChecks,
    verify: () => context.verifyTournamentAfterWindowsSessionRestart('test-page'),
  };
}

test('the Windows profile restart check confirms the tournament, players, schedule, and result are displayed', async () => {
  const smoke = windowsSessionRestartHarness();
  await smoke.verify();
  assert.equal(smoke.pageChecks.length, 3);
  assert.match(smoke.pageChecks[0].expression, /Windows restart smoke tournament/);
  assert.ok(
    smoke.pageChecks[1].expression.includes(
      JSON.stringify(['Smoke Herren', 'Smoke Damen', 'Smoke Herren Zwei', 'Smoke Damen Zwei']),
    ),
  );
  assert.match(smoke.pageChecks[2].expression, /11:7/);
  assert.match(smoke.pageChecks[2].expression, /11:8/);
});

test('the Windows profile restart check fails if the tournament is missing', async () => {
  await assert.rejects(
    windowsSessionRestartHarness({ missingTournament: true }).verify(),
    /tournament, schedule, or completed result was missing after the Windows profile session restarted/,
  );
});

test('the Windows profile restart check fails if any saved player is missing', async () => {
  await assert.rejects(
    windowsSessionRestartHarness({ missingPlayer: true }).verify(),
    /tournament, schedule, or completed result was missing after the Windows profile session restarted/,
  );
});

test('the Windows profile restart check fails if the completed result is missing', async () => {
  await assert.rejects(
    windowsSessionRestartHarness({ missingResult: true }).verify(),
    /tournament, schedule, or completed result was missing after the Windows profile session restarted/,
  );
});

test('the Windows profile restart check verifies Japanese names, one result, and an unchanged pending match', async () => {
  const smoke = windowsSessionRestartHarness({ japaneseNames: true });
  await smoke.verify();
  assert.equal(smoke.pageChecks.length, 3);
  assert.match(smoke.pageChecks[0].expression, /東京 卓球大会 2026/);
  assert.ok(smoke.pageChecks[1].expression.includes(
    JSON.stringify(['小林 玲奈', '佐藤 健', '高橋 美咲', '鈴木 大輔', '山田 彩', '伊藤 翔']),
  ));
  assert.match(smoke.pageChecks[2].expression, /Offen/);
  assert.match(smoke.pageChecks[2].expression, /11:7/);
  assert.match(smoke.pageChecks[2].expression, /11:8/);
});

test('the Windows profile restart check fails if the pending scheduled match disappears', async () => {
  await assert.rejects(
    windowsSessionRestartHarness({ japaneseNames: true, missingPendingMatch: true }).verify(),
    /tournament, schedule, or completed result was missing after the Windows profile session restarted/,
  );
});

test('the Windows profile restart check rejects a changed scheduled-match snapshot', async () => {
  await assert.rejects(
    windowsSessionRestartHarness({ japaneseNames: true, changedSessionSnapshot: true }).verify(),
    /tournament, schedule, or completed result was missing after the Windows profile session restarted/,
  );
});

test('the Windows workflow unloads the standard-user profile before reopening Japanese-name ZIP data', async () => {
  const workflow = await readFile(new URL('../../../.github/workflows/windows-installer.yml', import.meta.url), 'utf8');
  assert.match(workflow, /Verify Japanese-name ZIP tournament survives a Windows profile sign-out/);
  assert.match(workflow, /TT_TURNIER_UNICODE_ZIP_APP_PATH/);
  assert.match(workflow, /TT_TURNIER_UNICODE_ZIP_DIRECTORY/);
  assert.match(workflow, /--unicode-zip-session-save/);
  assert.match(workflow, /if \(\$profile -and -not \$profile\.Loaded\)/);
  assert.match(workflow, /--unicode-zip-session-resume/);
});

test('the Japanese-name ZIP profile restart preserves its exact schedule and recovery history', () => {
  const saveStart = source.indexOf('} else if (unicodeZipSessionSaveSmoke) {');
  const resumeStart = source.indexOf('} else if (unicodeZipSessionResumeSmoke) {', saveStart);
  const end = source.indexOf('\n  } else {', resumeStart);
  const savePath = source.slice(saveStart, resumeStart);
  const resumePath = source.slice(resumeStart, end);

  assert.match(savePath, /await createSmokeTournament\(appPage\.webSocketDebuggerUrl\);/);
  assert.match(savePath, /if \(!savedPendingMatchSnapshot\)[\s\S]*?await createRecoveryCopyThroughImport\(appPage\.webSocketDebuggerUrl, \{ sameName: true \}\);[\s\S]*?unicode-zip-session-expected\.json[\s\S]*?await stopApp\(appProcess, appPage\.webSocketDebuggerUrl\);/);
  assert.match(source, /const unicodeZipSessionTournamentName = '東京 卓球大会 2026';/);
  assert.match(source, /const unicodeZipSessionPlayerNames = \[\s*'小林 玲奈',\s*'佐藤 健',\s*'高橋 美咲',\s*'鈴木 大輔',\s*'山田 彩',\s*'伊藤 翔'/);
  assert.match(resumePath, /savedTournamentName = unicodeZipSessionTournamentName;/);
  assert.match(resumePath, /recoveryTournamentName = unicodeZipSessionTournamentName;/);
  assert.match(resumePath, /unicode-zip-session-expected\.json[\s\S]*?await verifyTournamentAfterWindowsSessionRestart\(appPage\.webSocketDebuggerUrl\);\s*await verifyRecoveryCopy\(appPage\.webSocketDebuggerUrl\);/);
  assert.match(
    resumePath,
    /verifyRecoveryCopy[\s\S]*?left saved data unchanged after cancelling its preview/,
    'the reopened profile must verify that cancelling recovery leaves its saved data unchanged',
  );
});
