import assert from 'node:assert/strict';
import test from 'node:test';
import { blankTournament, type Tournament, updateRegisteredPair } from './tournament';
import { createTournamentBackup, importTournamentBackup, parseStoredTournament } from './backup';
import { installDesktopStorage, type DurableStorageBridge } from './desktop-storage';

function memory() {
  class MemoryStorage {
    values = new Map<string, string>();
    get length() { return this.values.size; }
    key(index: number) { return [...this.values.keys()][index] ?? null; }
    getItem(key: string) { return this.values.get(String(key)) ?? null; }
    setItem(key: string, value: string) { this.values.set(String(key), String(value)); }
    removeItem(key: string) { this.values.delete(String(key)); }
    clear() { this.values.clear(); }
  }
  return new MemoryStorage() as unknown as Storage;
}
const raw = (entries: Record<string, string>) => JSON.stringify({
  format: 'tt-turnier-desktop-storage', version: 1, entries,
});
function bridge(initial: string | null = null) {
  let disk = initial;
  let failure = false;
  const api: DurableStorageBridge = {
    loadTournamentStorage: () => ({ ok: true, raw: disk }),
    saveTournamentStorage: (next) => {
      if (failure) return { ok: false, message: 'Disk full' };
      disk = next;
      return { ok: true };
    },
  };
  return { api, read: () => disk, fail: () => { failure = true; } };
}

test('first desktop start migrates existing workspaces, backups, and names without clearing browser data', () => {
  const storage = memory();
  storage.setItem('tt-turnier-workspaces-v1', '{"activeId":"one"}');
  storage.setItem('tt-turnier-tournament-v1-one', '{"name":"Vereinsturnier"}');
  storage.setItem('tt-turnier-recovery-v1', '[{"raw":"previous"}]');
  storage.setItem('unrelated-key', 'untouched');
  const disk = bridge();
  installDesktopStorage(storage, disk.api, assert.fail);
  const entries = JSON.parse(disk.read()!).entries;
  assert.equal(entries['tt-turnier-tournament-v1-one'], '{"name":"Vereinsturnier"}');
  assert.equal(entries['tt-turnier-recovery-v1'], '[{"raw":"previous"}]');
  assert.equal(entries['unrelated-key'], undefined);
  assert.equal(storage.getItem('unrelated-key'), 'untouched');
});

test('a synced snapshot restores data even if Chromium loses all of its local storage', () => {
  const first = memory();
  const disk = bridge();
  installDesktopStorage(first, disk.api, assert.fail);
  first.setItem('tt-turnier-workspaces-v1', '{"activeId":"two"}');
  first.setItem('tt-turnier-tournament-v1-two', '{"name":"Herr 1 + Dame 1","sets":[[11,7],[11,8]]}');
  first.setItem('tt-turnier-recovery-v1', '["original tournament"]');
  const restarted = memory();
  installDesktopStorage(restarted, disk.api, assert.fail);
  for (const key of ['tt-turnier-workspaces-v1', 'tt-turnier-tournament-v1-two', 'tt-turnier-recovery-v1']) {
    assert.equal(restarted.getItem(key), first.getItem(key));
  }
});

test('a saved workspace reload retains the exact decomposed accented group name', () => {
  const enteredGroupName = 'Gruppe A\u0308';
  const tournament: Tournament = {
    ...blankTournament('2026-12-22'),
    groups: [{ id: 'g1', name: enteredGroupName }],
  };
  const firstSession = memory();
  const disk = bridge();
  installDesktopStorage(firstSession, disk.api, assert.fail);
  firstSession.setItem('tt-turnier-workspaces-v1', JSON.stringify({
    activeId: 'unicode-group',
    workspaces: [{ id: 'unicode-group', name: 'Turnier' }],
  }));
  firstSession.setItem('tt-turnier-tournament-v1-unicode-group', JSON.stringify(tournament));

  const restartedSession = memory();
  installDesktopStorage(restartedSession, disk.api, assert.fail);
  const saved = parseStoredTournament(
    restartedSession.getItem('tt-turnier-tournament-v1-unicode-group')!,
  );

  assert.equal(saved.success, true);
  if (!saved.success) return;
  const restoredGroupName = saved.tournament.groups?.find((group) => group.id === 'g1')?.name;
  assert.equal(restoredGroupName, enteredGroupName);
  assert.deepEqual(Buffer.from(restoredGroupName ?? '', 'utf8'), Buffer.from(enteredGroupName, 'utf8'));
});

test('imported custom accented group labels survive desktop storage restart', () => {
  const tournament: Tournament = {
    ...blankTournament('2026-12-22'),
    groups: [
      { id: 'group-outer', name: 'Äußere Gruppe' },
      { id: 'group-fr', name: 'Französische Équipe' },
    ],
  };
  const firstSession = memory();
  const disk = bridge();
  installDesktopStorage(firstSession, disk.api, assert.fail);
  const tournamentKey = 'tt-turnier-tournament-v1-imported';
  const result = importTournamentBackup(
    JSON.stringify(createTournamentBackup(tournament, '2026-12-22T12:00:00.000Z')),
    blankTournament('2026-12-22'),
    (imported) => firstSession.setItem(tournamentKey, JSON.stringify(imported)),
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });

  const restartedSession = memory();
  installDesktopStorage(restartedSession, disk.api, assert.fail);
  const saved = parseStoredTournament(restartedSession.getItem(tournamentKey)!);

  assert.equal(saved.success, true);
  if (!saved.success) return;
  assert.deepEqual(
    saved.tournament.groups?.map(({ id, name }) => ({ id, name })),
    [
      { id: 'group-outer', name: 'Äußere Gruppe' },
      { id: 'group-fr', name: 'Französische Équipe' },
    ],
  );
});

test('an imported completed knockout result keeps its score and flags after desktop storage restarts', () => {
  const tournament: Tournament = {
    ...blankTournament('2026-12-22'),
    name: 'KO-Wiederherstellung',
    phase: 'knockout',
    players: [
      { id: 'm1', name: 'Max', category: 'men', groupId: 'g1' },
      { id: 'w1', name: 'Mia', category: 'women', groupId: 'g1' },
      { id: 'm2', name: 'Moritz', category: 'men', groupId: 'g1' },
      { id: 'w2', name: 'Wanda', category: 'women', groupId: 'g1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'g1' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
    ],
    groups: [{ id: 'g1', name: 'Gruppe 1' }],
    qualifiedIds: ['m1', 'w1', 'm2', 'w2'],
    matches: [{
      id: 'third-place',
      stage: 'knockout',
      round: 1,
      groupId: null,
      side1: ['m1', 'w2'],
      side2: ['m2', 'w1'],
      status: 'completed',
      sets: [{ p1: 11, p2: 8 }, { p1: 9, p2: 11 }, { p1: 11, p2: 7 }],
      winnerSide: 1,
      tableNumber: 3,
      isBye: false,
      isThirdPlace: true,
    }],
  };
  const firstSession = memory();
  const disk = bridge();
  installDesktopStorage(firstSession, disk.api, assert.fail);
  const imported: Tournament[] = [];
  const result = importTournamentBackup(
    JSON.stringify(createTournamentBackup(tournament, '2026-12-22T12:00:00.000Z')),
    blankTournament('2026-12-22'),
    (value) => {
      imported.push(value);
      firstSession.setItem('tt-turnier-tournament-v1-one', JSON.stringify(value));
    },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.equal(imported.length, 1);
  const expectedMatch = tournament.matches[0];

  const restartedSession = memory();
  installDesktopStorage(restartedSession, disk.api, assert.fail);
  const saved = parseStoredTournament(restartedSession.getItem('tt-turnier-tournament-v1-one')!);

  assert.equal(saved.success, true);
  if (!saved.success) return;
  assert.deepEqual(saved.tournament.matches, [expectedMatch]);
  assert.equal(saved.tournament.matches[0].stage, 'knockout');
  assert.deepEqual(saved.tournament.matches[0].side1, expectedMatch.side1);
  assert.deepEqual(saved.tournament.matches[0].side2, expectedMatch.side2);
  assert.deepEqual(saved.tournament.matches[0].sets, expectedMatch.sets);
  assert.equal(saved.tournament.matches[0].winnerSide, expectedMatch.winnerSide);
  assert.equal(saved.tournament.matches[0].isBye, false);
  assert.equal(saved.tournament.matches[0].isThirdPlace, true);
});

test('a club-only pair edit keeps results and player links after desktop storage restarts', () => {
  const tournament: Tournament = {
    ...blankTournament('2026-12-22'),
    phase: 'groups',
    players: [
      { id: 'm1', name: 'Max', club: 'TTC Nord', category: 'men', groupId: 'g1' },
      { id: 'w1', name: 'Mia', club: 'TTC Nord', category: 'women', groupId: 'g1' },
      { id: 'm2', name: 'Moritz', club: 'DJK Beispiel', category: 'men', groupId: 'g1' },
      { id: 'w2', name: 'Wanda', club: 'DJK Beispiel', category: 'women', groupId: 'g1' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'g1' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
    ],
    groups: [{ id: 'g1', name: 'Gruppe 1' }],
    matches: [{
      id: 'club-edit-result',
      stage: 'group',
      round: 1,
      groupId: 'g1',
      side1: ['m1', 'w1'],
      side2: ['m2', 'w2'],
      status: 'completed',
      sets: [{ p1: 11, p2: 8 }, { p1: 11, p2: 9 }],
      winnerSide: 1,
      tableNumber: 2,
    }],
  };
  const edited = updateRegisteredPair(
    tournament,
    'pair-2',
    { men: 'Moritz', women: 'Wanda' },
    'TTC Süd',
    () => {
      throw new Error('a club-only edit must not replace player records');
    },
  );
  const updatedTournament: Tournament = { ...tournament, ...edited };
  const firstSession = memory();
  const disk = bridge();
  installDesktopStorage(firstSession, disk.api, assert.fail);
  firstSession.setItem('tt-turnier-workspaces-v1', JSON.stringify({
    activeId: 'club-edit',
    workspaces: [{ id: 'club-edit', name: 'Club edit' }],
  }));
  firstSession.setItem('tt-turnier-tournament-v1-club-edit', JSON.stringify(updatedTournament));

  const restartedSession = memory();
  installDesktopStorage(restartedSession, disk.api, assert.fail);
  const saved = parseStoredTournament(restartedSession.getItem('tt-turnier-tournament-v1-club-edit')!);

  assert.equal(saved.success, true);
  if (!saved.success) return;
  assert.deepEqual(saved.tournament.matches, tournament.matches);
  assert.deepEqual(saved.tournament.groups, tournament.groups);
  assert.deepEqual(saved.tournament.pairs, tournament.pairs);
  assert.deepEqual(
    saved.tournament.pairs.map((pair) => [
      pair.id,
      pair.menPlayerId,
      pair.womenPlayerId,
      saved.tournament.players.find((player) => player.id === pair.menPlayerId)?.name,
      saved.tournament.players.find((player) => player.id === pair.womenPlayerId)?.name,
      saved.tournament.players.find((player) => player.id === pair.menPlayerId)?.club,
      saved.tournament.players.find((player) => player.id === pair.womenPlayerId)?.club,
    ]),
    [
      ['pair-1', 'm1', 'w1', 'Max', 'Mia', 'TTC Nord', 'TTC Nord'],
      ['pair-2', 'm2', 'w2', 'Moritz', 'Wanda', 'TTC Süd', 'TTC Süd'],
    ],
  );
});

test('a rejected backup with a conflicting pair cannot replace the desktop save after restart', () => {
  const currentTournament: Tournament = {
    ...blankTournament('2026-12-22'),
    name: 'Gespeichertes Turnier',
    players: [
      { id: 'm1', name: 'Max', category: 'men', groupId: 'g1' },
      { id: 'w1', name: 'Mia', category: 'women', groupId: 'g1' },
    ],
    pairs: [{ id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'g1' }],
    groups: [{ id: 'g1', name: 'Gruppe 1' }],
  };
  const conflictingBackup: Tournament = {
    ...currentTournament,
    players: [
      ...currentTournament.players,
      { id: 'w2', name: 'Wanda', category: 'women', groupId: 'g1' },
    ],
    pairs: [
      ...currentTournament.pairs,
      { id: 'pair-2', menPlayerId: 'm1', womenPlayerId: 'w2', groupId: 'g1' },
    ],
  };
  const firstSession = memory();
  const disk = bridge();
  installDesktopStorage(firstSession, disk.api, assert.fail);
  const tournamentKey = 'tt-turnier-tournament-v1-one';
  firstSession.setItem(tournamentKey, JSON.stringify(currentTournament));
  const currentRaw = firstSession.getItem(tournamentKey);
  const imported: Tournament[] = [];
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    JSON.stringify(createTournamentBackup(conflictingBackup, '2026-12-22T12:00:00.000Z')),
    currentTournament,
    (replacement) => {
      imported.push(replacement);
      firstSession.setItem(tournamentKey, JSON.stringify(replacement));
    },
    () => {
      confirmationCalls += 1;
      return true;
    },
  );

  assert.equal(result.success, false);
  if (!result.success) assert.match(result.message, /Spieler ist mehreren Paaren zugeordnet/);
  assert.equal(confirmationCalls, 0, 'an invalid backup should be rejected before confirmation');
  assert.deepEqual(imported, []);
  assert.equal(firstSession.getItem(tournamentKey), currentRaw);

  const restartedSession = memory();
  installDesktopStorage(restartedSession, disk.api, assert.fail);
  const saved = parseStoredTournament(restartedSession.getItem(tournamentKey)!);

  assert.equal(saved.success, true);
  if (!saved.success) return;
  assert.deepEqual(saved.tournament, currentTournament);
});

test('native writes finish before local storage changes; a disk error leaves the previous value intact', () => {
  const storage = memory();
  storage.setItem('tt-turnier-state-v2', 'original');
  const disk = bridge();
  const errors: string[] = [];
  installDesktopStorage(storage, disk.api, (message) => errors.push(message));
  disk.fail();
  assert.throws(() => storage.setItem('tt-turnier-state-v2', 'unsaved'), /Disk full/);
  assert.equal(storage.getItem('tt-turnier-state-v2'), 'original');
  assert.equal(JSON.parse(disk.read()!).entries['tt-turnier-state-v2'], 'original');
  assert.deepEqual(errors, ['Disk full']);
});

test('restore removes only obsolete tournament entries, and later removals are persisted', () => {
  const storage = memory();
  storage.setItem('tt-turnier-obsolete', 'old');
  storage.setItem('unrelated', 'keep');
  const disk = bridge(raw({ 'tt-turnier-active': 'saved' }));
  installDesktopStorage(storage, disk.api, assert.fail);
  assert.equal(storage.getItem('tt-turnier-obsolete'), null);
  assert.equal(storage.getItem('unrelated'), 'keep');
  storage.removeItem('tt-turnier-active');
  assert.deepEqual(JSON.parse(disk.read()!).entries, {});
  storage.setItem('tt-turnier-active', 'next');
  storage.clear();
  assert.deepEqual(JSON.parse(disk.read()!).entries, {});
});

test('unreadable native data blocks initialization without erasing browser data or overwriting the file', () => {
  const storage = memory();
  storage.setItem('tt-turnier-state-v2', 'existing browser copy');
  for (const invalid of ['{broken', raw({ unrelated: 'not allowed' })]) {
    let saved = false;
    assert.throws(() => installDesktopStorage(storage, {
      loadTournamentStorage: () => ({ ok: true, raw: invalid }),
      saveTournamentStorage: () => { saved = true; return { ok: true }; },
    }, assert.fail));
    assert.equal(saved, false);
    assert.equal(storage.getItem('tt-turnier-state-v2'), 'existing browser copy');
  }
});

test('session storage and unrelated local keys never enter the tournament file', () => {
  const storage = memory();
  const disk = bridge();
  installDesktopStorage(storage, disk.api, assert.fail);
  const session = Object.assign(Object.create(Object.getPrototypeOf(storage)), {
    values: new Map<string, string>(),
  }) as Storage;
  session.setItem('tt-turnier-session-only', 'temporary');
  storage.setItem('unrelated', 'value');
  assert.deepEqual(JSON.parse(disk.read()!).entries, {});
  assert.equal(session.getItem('tt-turnier-session-only'), 'temporary');
});

test('remounting the app does not restore stale data or install duplicate storage wrappers', () => {
  const storage = memory();
  const disk = bridge();
  let loads = 0;
  const api: DurableStorageBridge = {
    ...disk.api,
    loadTournamentStorage() { loads++; return disk.api.loadTournamentStorage(); },
  };
  const firstErrors: string[] = [];
  const secondErrors: string[] = [];
  const cleanup = installDesktopStorage(storage, api, (message) => firstErrors.push(message));
  storage.setItem('tt-turnier-state-v2', 'current');
  assert.equal(installDesktopStorage(storage, api, (message) => secondErrors.push(message)), cleanup);
  assert.equal(loads, 1);
  assert.equal(storage.getItem('tt-turnier-state-v2'), 'current');
  disk.fail();
  assert.throws(() => storage.setItem('tt-turnier-state-v2', 'unsaved'), /Disk full/);
  assert.deepEqual(firstErrors, []);
  assert.deepEqual(secondErrors, ['Disk full']);
  cleanup();
});
