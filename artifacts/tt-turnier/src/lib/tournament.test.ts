import assert from 'node:assert/strict';
import test from 'node:test';
import { createTournamentBackup, parseTournamentBackup } from './backup';
import {
  abortMatch,
  blankTournament,
  createGroupSchedule,
  createKnockoutMatches,
  matchesForCurrentRound,
  teamLabel,
  duplicateTournament,
  findLikelyPlayerNameMatches,
  findPlayerNameSuggestions,
  findMissingPairPlayers,
  findMissingPairPlayerReferences,
  findPairRosterConflicts,
  listTournamentWorkspaceStorageRecords,
  parseTournamentWorkspaceIndex,
  playerNameDuplicateKey,
  reapplySelectedLocalMatchChanges,
  removePairAndOrphanedPlayers,
  removeTournamentWorkspace,
  restoreMissingPairPlayer,
  selectTournamentWorkspace,
  upsertTournamentWorkspace,
  updateRegisteredPair,
  type Tournament,
} from './tournament';

function savedTournament(): Tournament {
  return {
    ...blankTournament('2026-11-14'),
    players: [
      { id: 'm1', name: 'Max', category: 'men', groupId: '' },
      { id: 'w1', name: 'Mia', category: 'women', groupId: '' },
      { id: 'm2', name: 'Moritz', category: 'men', groupId: '' },
      { id: 'w2', name: 'Wanda', category: 'women', groupId: '' },
    ],
    pairs: [
      { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: '' },
      { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: '' },
    ],
  };
}

function scheduledTournament(): Tournament {
  const tournament = savedTournament();
  tournament.players = tournament.players.map((player) => ({ ...player, groupId: 'g1' }));
  tournament.pairs = tournament.pairs.map((pair) => ({ ...pair, groupId: 'g1' }));
  tournament.name = 'Frühlingspokal';
  tournament.date = '2026-05-10';
  tournament.venue = 'Halle Nord';
  tournament.tableCount = 8;
  tournament.groupRounds = 5;
  tournament.qualifiersPerGroup = 3;
  tournament.phase = 'finished';
  tournament.groups = [{ id: 'g1', name: 'Gesamtgruppe' }];
  tournament.matches = [{
    id: 'match-1',
    stage: 'group',
    round: 1,
    groupId: 'g1',
    side1: ['m1', 'w1'],
    side2: ['m2', 'w2'],
    status: 'completed',
    sets: [{ p1: 11, p2: 7 }],
    winnerSide: 1,
    tableNumber: 2,
  }];
  tournament.qualifiedIds = ['m1'];
  return tournament;
}

test('reapplying a selected stale match change preserves unrelated newer tournament data', () => {
  const base = scheduledTournament();
  base.matches.push({
    id: 'match-2',
    stage: 'group',
    round: 2,
    groupId: 'g1',
    side1: ['m1', 'w2'],
    side2: ['m2', 'w1'],
    status: 'pending',
    sets: [],
    winnerSide: null,
    tableNumber: 3,
  });
  const local = structuredClone(base);
  local.matches[1] = {
    ...local.matches[1],
    status: 'completed',
    sets: [{ p1: 11, p2: 8 }, { p1: 11, p2: 9 }],
    winnerSide: 1,
  };
  const latest = structuredClone(base);
  latest.name = 'Neuer Turniername';
  latest.matches[0] = {
    ...latest.matches[0],
    status: 'completed',
    sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }],
    winnerSide: 1,
  };

  const merged = reapplySelectedLocalMatchChanges(base, local, latest, ['match-2']);

  assert.equal(merged.name, 'Neuer Turniername');
  assert.deepEqual(merged.matches[0], latest.matches[0]);
  assert.deepEqual(merged.matches[1], local.matches[1]);
});

test('referee sheets include only non-bye matches from the current round in table order', () => {
  const tournament = savedTournament();
  tournament.matches = [
    { id: 'round-1-table-2', stage: 'group', round: 1, groupId: 'g1', side1: ['m1', 'w1'], side2: ['m2', 'w2'], status: 'completed', sets: [{ p1: 11, p2: 8 }, { p1: 11, p2: 9 }], winnerSide: 1, tableNumber: 2 },
    { id: 'round-2-table-3', stage: 'group', round: 2, groupId: 'g1', side1: ['m1', 'w2'], side2: ['m2', 'w1'], status: 'pending', sets: [], winnerSide: null, tableNumber: 3 },
    { id: 'round-2-table-1', stage: 'group', round: 2, groupId: 'g1', side1: ['m1', 'w1'], side2: null, status: 'completed', sets: [], winnerSide: 1, tableNumber: 1, isBye: true },
    { id: 'round-2-table-1-game', stage: 'group', round: 2, groupId: 'g1', side1: ['m2', 'w2'], side2: ['m1', 'w1'], status: 'in_progress', sets: [], winnerSide: null, tableNumber: 1 },
    { id: 'knockout-table-1', stage: 'knockout', round: 1, groupId: null, side1: ['m1', 'w1'], side2: ['m2', 'w2'], status: 'pending', sets: [], winnerSide: null, tableNumber: 1 },
  ];

  assert.deepEqual(
    matchesForCurrentRound(tournament, 'group').map((match) => match.id),
    ['round-2-table-1-game', 'round-2-table-3'],
  );
  assert.deepEqual(
    matchesForCurrentRound(tournament, 'knockout').map((match) => match.id),
    ['knockout-table-1'],
  );
});

test('aborting a running match reopens it and releases its table without changing the original', () => {
  const running = {
    id: 'running-match',
    stage: 'group' as const,
    round: 1,
    groupId: 'g1',
    side1: ['m1', 'w1'] as [string, string],
    side2: ['m2', 'w2'] as [string, string],
    status: 'in_progress' as const,
    sets: [],
    winnerSide: null,
    tableNumber: 2,
  };

  assert.deepEqual(abortMatch(running), {
    ...running,
    status: 'pending',
    tableNumber: null,
  });
  assert.equal(running.status, 'in_progress');
  assert.equal(running.tableNumber, 2);
});

test('aborting a match that is not running leaves it unchanged', () => {
  const pending = {
    id: 'pending-match',
    stage: 'knockout' as const,
    round: 1,
    groupId: null,
    side1: ['m1', 'w1'] as [string, string],
    side2: ['m2', 'w2'] as [string, string],
    status: 'pending' as const,
    sets: [],
    winnerSide: null,
    tableNumber: 1,
  };

  assert.equal(abortMatch(pending), pending);
});

test('mixed pair labels show the woman before the man regardless of stored side order', () => {
  const tournament = savedTournament();

  assert.equal(teamLabel(tournament, ['m1', 'w1']), 'Mia + Max');
  assert.equal(teamLabel(tournament, ['w1', 'm1']), 'Mia + Max');
  assert.equal(teamLabel(tournament, null), 'Freilos');
});

test('new group and knockout matches leave table selection blank', () => {
  const tournament = savedTournament();
  const group = { id: 'g1', name: 'Gesamtgruppe' };
  const players = tournament.players.map((player) => ({ ...player, groupId: group.id }));
  const pairs = tournament.pairs.map((pair) => ({ ...pair, groupId: group.id }));
  const configuredTournament = { ...tournament, tableCount: 3, groupRounds: 1 };
  let nextId = 0;
  const createId = () => `match-${++nextId}`;
  const groupMatches = createGroupSchedule(configuredTournament, pairs, players, [group], createId);
  const knockoutMatches = createKnockoutMatches(
    [['m1', 'w1'], ['m2', 'w2']],
    1,
    configuredTournament.tableCount,
    createId,
  );

  assert.equal(configuredTournament.tableCount, 3);
  assert.ok(groupMatches.filter((match) => !match.isBye).every((match) => match.tableNumber === null));
  assert.ok(knockoutMatches.filter((match) => !match.isBye).every((match) => match.tableNumber === null));
});

test('composed and decomposed accented names share a duplicate key without changing display text', () => {
  const composed = 'José';
  const decomposed = 'Jose\u0301';

  assert.equal(playerNameDuplicateKey(composed), playerNameDuplicateKey(decomposed));
  assert.equal(composed, 'José');
  assert.equal(decomposed, 'Jose\u0301');
});

test('workspace index rejects duplicate IDs and a missing active tournament', () => {
  assert.equal(parseTournamentWorkspaceIndex(JSON.stringify({
    activeId: 'a',
    workspaces: [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }],
  })), null);
  assert.equal(parseTournamentWorkspaceIndex(JSON.stringify({
    activeId: 'missing',
    workspaces: [{ id: 'a', name: 'A' }],
  })), null);
});

test('workspace storage discovery reads only decodable tournament-key records', () => {
  const entries = new Map<string, string>([
    ['tt-turnier-tournament-v1-fruehling%20cup', '{"name":"Frühling"}'],
    ['tt-turnier-tournament-v1-broken%ZZ', '{"name":"Ungültiger Schlüssel"}'],
    ['tt-turnier-tournament-v1-', '{"name":"Leere ID"}'],
    ['tt-turnier-recovery-v1', '{"name":"Andere Daten"}'],
  ]);
  const storage = {
    get length() { return entries.size; },
    key(index: number) { return [...entries.keys()][index] ?? null; },
    getItem(key: string) { return entries.get(key) ?? null; },
  };

  assert.deepEqual(
    listTournamentWorkspaceStorageRecords(storage, 'tt-turnier-tournament-v1-'),
    [{ id: 'fruehling cup', key: 'tt-turnier-tournament-v1-fruehling%20cup', raw: '{"name":"Frühling"}' }],
  );
});

test('switching active tournament leaves every saved workspace entry unchanged', () => {
  const original = {
    activeId: 'spring',
    workspaces: [
      { id: 'spring', name: 'Spring Cup' },
      { id: 'autumn', name: 'Autumn Cup' },
    ],
  };

  assert.deepEqual(selectTournamentWorkspace(original, 'autumn'), {
    activeId: 'autumn',
    workspaces: original.workspaces,
  });
  assert.equal(selectTournamentWorkspace(original, 'unknown'), original);
});

test('renaming a workspace updates only its summary', () => {
  const original = {
    activeId: 'spring',
    workspaces: [
      { id: 'spring', name: 'Spring Cup' },
      { id: 'autumn', name: 'Autumn Cup' },
    ],
  };

  assert.deepEqual(upsertTournamentWorkspace(original, { id: 'spring', name: 'Spring Open' }), {
    activeId: 'spring',
    workspaces: [
      { id: 'spring', name: 'Spring Open' },
      { id: 'autumn', name: 'Autumn Cup' },
    ],
  });
  assert.equal(upsertTournamentWorkspace(original, { id: 'winter', name: 'Winter Cup' }).workspaces.length, 3);
});

test('removing a workspace preserves other tournaments and selects a remaining one', () => {
  const original = {
    activeId: 'spring',
    workspaces: [
      { id: 'spring', name: 'Spring Cup' },
      { id: 'autumn', name: 'Autumn Cup' },
      { id: 'winter', name: 'Winter Cup' },
    ],
  };

  assert.deepEqual(removeTournamentWorkspace(original, 'spring'), {
    activeId: 'autumn',
    workspaces: [
      { id: 'autumn', name: 'Autumn Cup' },
      { id: 'winter', name: 'Winter Cup' },
    ],
  });
  assert.equal(removeTournamentWorkspace(original, 'autumn')?.activeId, 'spring');
  assert.equal(removeTournamentWorkspace(original, 'missing'), original);
  assert.equal(removeTournamentWorkspace({ activeId: 'spring', workspaces: [original.workspaces[0]] }, 'spring'), null);
});

test('duplicating a tournament copies selected setup with fresh IDs and no schedule or results', () => {
  const enteredClub = 'Tu\u0308bingen';
  const source = {
    ...savedTournament(),
    players: savedTournament().players.map((player) =>
      player.id === 'm1' ? { ...player, club: enteredClub } : player,
    ),
    name: 'Frühlingspokal',
    date: '2026-05-10',
    venue: 'Halle Nord',
    tableCount: 8,
    groupRounds: 5,
    qualifiersPerGroup: 3,
    phase: 'finished' as const,
    groups: [{ id: 'g1', name: 'Gruppe A' }],
    matches: [{
      id: 'match-1',
      stage: 'group' as const,
      round: 1,
      groupId: 'g1',
      side1: ['m1', 'w1'] as [string, string],
      side2: ['m2', 'w2'] as [string, string],
      status: 'completed' as const,
      sets: [{ p1: 11, p2: 7 }],
      winnerSide: 1 as const,
      tableNumber: 2,
    }],
    qualifiedIds: ['m1'],
  };
  const original = structuredClone(source);
  let nextId = 0;
  const duplicate = duplicateTournament(source, {
    name: 'Herbstpokal',
    date: '2026-11-16',
    copyParticipants: true,
    copySettings: true,
  }, () => `copy-${++nextId}`);

  assert.equal(duplicate.name, 'Herbstpokal');
  assert.equal(duplicate.date, '2026-05-10');
  assert.equal(duplicate.venue, 'Halle Nord');
  assert.equal(duplicate.tableCount, 8);
  assert.equal(duplicate.groupRounds, 5);
  assert.equal(duplicate.qualifiersPerGroup, 3);
  assert.equal(duplicate.phase, 'setup');
  assert.deepEqual(duplicate.matches, []);
  assert.deepEqual(duplicate.qualifiedIds, []);
  assert.notEqual(duplicate.players[0].id, source.players[0].id);
  assert.notEqual(duplicate.pairs[0].id, source.pairs[0].id);
  assert.notEqual(duplicate.groups[0].id, source.groups[0].id);
  assert.equal(duplicate.pairs[0].menPlayerId, duplicate.players[0].id);
  assert.equal(duplicate.pairs[0].womenPlayerId, duplicate.players[1].id);
  assert.equal(duplicate.pairs[0].groupId, duplicate.players[0].groupId);
  assert.equal(duplicate.players.find((player) => player.id === duplicate.pairs[0].menPlayerId)?.club, enteredClub);
  assert.deepEqual(
    Buffer.from(duplicate.players.find((player) => player.id === duplicate.pairs[0].menPlayerId)?.club ?? '', 'utf8'),
    Buffer.from(source.players[0].club ?? '', 'utf8'),
  );
  assert.deepEqual(source, original);
});

test('duplicating only participants keeps a fresh setup and can generate a new schedule', () => {
  const source = scheduledTournament();
  const original = structuredClone(source);
  let nextId = 0;
  const duplicate = duplicateTournament(source, {
    name: 'Herbstpokal mit Meldeliste',
    date: '2026-11-16',
    copyParticipants: true,
    copySettings: false,
  }, () => `copy-${++nextId}`);

  assert.equal(duplicate.date, '2026-11-16');
  assert.equal(duplicate.venue, '');
  assert.equal(duplicate.tableCount, 4);
  assert.equal(duplicate.groupRounds, 3);
  assert.equal(duplicate.qualifiersPerGroup, 2);
  assert.equal(duplicate.phase, 'setup');
  assert.equal(duplicate.players.length, source.players.length);
  assert.equal(duplicate.pairs.length, source.pairs.length);
  assert.equal(duplicate.groups.length, source.groups.length);
  assert.deepEqual(duplicate.matches, []);
  assert.deepEqual(duplicate.qualifiedIds, []);
  assert.notEqual(duplicate.groups[0].id, source.groups[0].id);
  assert.notEqual(duplicate.players[0].id, source.players[0].id);
  assert.notEqual(duplicate.pairs[0].id, source.pairs[0].id);
  assert.ok(duplicate.players.every((player) => player.groupId === duplicate.groups[0].id));
  assert.ok(duplicate.pairs.every((pair) =>
    pair.groupId === duplicate.groups[0].id
    && duplicate.players.some((player) => player.id === pair.menPlayerId)
    && duplicate.players.some((player) => player.id === pair.womenPlayerId),
  ));

  let nextMatchId = 0;
  const newMatches = createGroupSchedule(
    duplicate,
    duplicate.pairs,
    duplicate.players,
    duplicate.groups,
    () => `new-match-${++nextMatchId}`,
  );
  const copiedPlayerIds = new Set(duplicate.players.map((player) => player.id));
  assert.ok(newMatches.length > 0);
  assert.ok(newMatches.every((match) =>
    match.status === 'pending'
    && match.sets.length === 0
    && match.winnerSide === null
    && match.groupId === duplicate.groups[0].id
    && [...match.side1, ...(match.side2 ?? [])].every((playerId) => copiedPlayerIds.has(playerId)),
  ));
  assert.deepEqual(source, original);
});

test('duplicating only settings preserves tournament settings and starts with no roster or schedule', () => {
  const source = scheduledTournament();
  const original = structuredClone(source);
  let nextId = 0;
  const duplicate = duplicateTournament(source, {
    name: 'Herbstpokal mit Einstellungen',
    date: '2026-11-16',
    copyParticipants: false,
    copySettings: true,
  }, () => `copy-${++nextId}`);

  assert.equal(duplicate.date, source.date);
  assert.equal(duplicate.venue, source.venue);
  assert.equal(duplicate.tableCount, source.tableCount);
  assert.equal(duplicate.groupRounds, source.groupRounds);
  assert.equal(duplicate.qualifiersPerGroup, source.qualifiersPerGroup);
  assert.equal(duplicate.phase, 'setup');
  assert.deepEqual(duplicate.players, []);
  assert.deepEqual(duplicate.pairs, []);
  assert.deepEqual(duplicate.groups, []);
  assert.deepEqual(duplicate.matches, []);
  assert.deepEqual(duplicate.qualifiedIds, []);
  assert.equal(nextId, 0);
  assert.deepEqual(source, original);
});

test('duplicating without opt-in copies no participants or settings and uses fresh defaults', () => {
  const source = { ...savedTournament(), date: '2026-05-10', venue: 'Halle Nord' };
  let nextId = 0;

  const duplicate = duplicateTournament(source, {
    name: 'Kopie',
    date: '2026-11-16',
    copyParticipants: false,
    copySettings: false,
  }, () => `copy-${++nextId}`);

  assert.equal(duplicate.date, '2026-11-16');
  assert.equal(duplicate.tableCount, 4);
  assert.equal(duplicate.groupRounds, 3);
  assert.equal(duplicate.qualifiersPerGroup, 2);
  assert.equal(duplicate.venue, '');
  assert.deepEqual(duplicate.players, []);
  assert.deepEqual(duplicate.pairs, []);
  assert.deepEqual(duplicate.groups, []);
  assert.deepEqual(duplicate.matches, []);
  assert.equal(nextId, 0);
});

test('a saved tournament with distinct pair rosters has no conflicts', () => {
  assert.deepEqual(findPairRosterConflicts(savedTournament()), []);
});

test('a valid saved roster has no missing player references', () => {
  assert.deepEqual(findMissingPairPlayers(savedTournament()), []);
});

test('a saved player assigned to multiple pairs is reported without changing tournament data', () => {
  const tournament = savedTournament();
  tournament.pairs[1] = { ...tournament.pairs[1], menPlayerId: 'm1' };
  const savedState = structuredClone(tournament);

  assert.deepEqual(findPairRosterConflicts(tournament), [
    { playerId: 'm1', pairIds: ['pair-1', 'pair-2'] },
  ]);
  assert.deepEqual(tournament, savedState);
});

test('missing player references identify every affected pair without changing saved data', () => {
  const tournament = savedTournament();
  tournament.pairs[0] = { ...tournament.pairs[0], menPlayerId: 'missing-man' };
  tournament.pairs[1] = { ...tournament.pairs[1], menPlayerId: 'missing-man', womenPlayerId: 'missing-woman' };
  const savedState = structuredClone(tournament);

  assert.deepEqual(findMissingPairPlayers(tournament), [
    { playerId: 'missing-man', pairIds: ['pair-1', 'pair-2'] },
    { playerId: 'missing-woman', pairIds: ['pair-2'] },
  ]);
  assert.deepEqual(tournament, savedState);
});

test('restoring a missing player keeps the referenced ID and changes only that roster slot', () => {
  const tournament = savedTournament();
  tournament.players[1].club = 'TTC Nord';
  tournament.players[1].groupId = 'group-1';
  tournament.pairs[0] = {
    ...tournament.pairs[0],
    menPlayerId: 'missing-man',
    groupId: 'group-1',
  };
  tournament.matches = [{
    id: 'completed-match',
    stage: 'group',
    round: 1,
    groupId: 'group-1',
    side1: ['missing-man', 'w1'],
    side2: ['m2', 'w2'],
    status: 'completed',
    sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 9 }],
    winnerSide: 1,
    tableNumber: 2,
  }];
  const originalPairs = structuredClone(tournament.pairs);
  const originalPlayers = structuredClone(tournament.players);
  const originalMatches = structuredClone(tournament.matches);

  assert.deepEqual(findMissingPairPlayerReferences(tournament), [
    { playerId: 'missing-man', pairId: 'pair-1', category: 'men' },
  ]);
  const repaired = restoreMissingPairPlayer(tournament, 'pair-1', 'men', '  Max Neu  ');
  const repairedTournament = { ...tournament, ...repaired };

  assert.deepEqual(repaired.players, [
    ...originalPlayers,
    {
      id: 'missing-man',
      name: 'Max Neu',
      club: 'TTC Nord',
      category: 'men',
      groupId: 'group-1',
    },
  ]);
  assert.deepEqual(repaired.pairs, originalPairs);
  assert.equal(repairedTournament.pairs[0].menPlayerId, 'missing-man');
  assert.deepEqual(repairedTournament.matches, originalMatches);
  assert.equal(repairedTournament.matches[0].status, 'completed');
  assert.deepEqual(repairedTournament.matches[0].sets, [{ p1: 11, p2: 7 }, { p1: 11, p2: 9 }]);
  assert.deepEqual(tournament.players, originalPlayers);
  assert.deepEqual(tournament.matches, originalMatches);
  assert.deepEqual(findMissingPairPlayers(repaired), []);
});

test('restoring an invalid or already registered player reference leaves the roster unchanged', () => {
  const tournament = savedTournament();
  tournament.pairs[0] = { ...tournament.pairs[0], womenPlayerId: 'missing-woman' };
  const originalPlayers = tournament.players;
  const originalPairs = tournament.pairs;

  assert.deepEqual(restoreMissingPairPlayer(tournament, 'pair-1', 'men', 'Ignored'), {
    players: originalPlayers,
    pairs: originalPairs,
  });
  assert.deepEqual(restoreMissingPairPlayer(tournament, 'pair-1', 'women', '  '), {
    players: originalPlayers,
    pairs: originalPairs,
  });
  assert.deepEqual(restoreMissingPairPlayer(tournament, 'unknown-pair', 'women', 'Ignored'), {
    players: originalPlayers,
    pairs: originalPairs,
  });
});

test('likely name typos are suggested but exact duplicates and short names are ignored', () => {
  assert.deepEqual(findLikelyPlayerNameMatches('Moritz', ['Moritz', 'Moriz', 'Mia']), ['Moriz']);
  assert.deepEqual(findLikelyPlayerNameMatches('Jose\u0301', ['José']), []);
  assert.deepEqual(findLikelyPlayerNameMatches('Tom', ['Tim']), []);
});

test('adjacent swapped letters are suggested without flagging exact or unrelated names', () => {
  assert.deepEqual(findLikelyPlayerNameMatches('Moritz', ['Moritz', 'Mroitz']), ['Mroitz']);
  assert.deepEqual(findLikelyPlayerNameMatches('Moritz', ['Moritz', 'Bernd', 'Mia']), []);
});

test('name suggestions update when an entered name changes', () => {
  const existingNames = ['Moritz Alt', 'Mia Original'];

  assert.deepEqual(findPlayerNameSuggestions(['Moriz Alt'], existingNames), [
    { name: 'Moriz Alt', matches: ['Moritz Alt'] },
  ]);
  assert.deepEqual(findPlayerNameSuggestions(['Mroitz Alt'], existingNames), [
    { name: 'Mroitz Alt', matches: ['Moritz Alt'] },
  ]);
  assert.deepEqual(findPlayerNameSuggestions(['Unrelated Person'], existingNames), []);
});

test('removing one conflicting pair keeps its shared player registered to the remaining pair', () => {
  const tournament = savedTournament();
  tournament.pairs[1] = { ...tournament.pairs[1], menPlayerId: 'm1' };

  const repaired = removePairAndOrphanedPlayers(tournament, 'pair-1');
  const remainingPair = repaired.pairs[0];

  assert.deepEqual(repaired.pairs.map((pair) => pair.id), ['pair-2']);
  assert.ok(repaired.players.some((player) => player.id === 'm1'));
  assert.ok(repaired.players.some((player) => player.id === remainingPair.menPlayerId));
  assert.ok(repaired.players.some((player) => player.id === remainingPair.womenPlayerId));
  assert.deepEqual(
    repaired.pairs.flatMap((pair) => [pair.menPlayerId, pair.womenPlayerId])
      .filter((playerId) => !repaired.players.some((player) => player.id === playerId)),
    [],
  );
  assert.deepEqual(findPairRosterConflicts({ pairs: repaired.pairs }), []);
});

test('editing a conflicting pair replaces only its duplicate player record', () => {
  const tournament = savedTournament();
  tournament.pairs[1] = { ...tournament.pairs[1], menPlayerId: 'm1' };

  const repaired = updateRegisteredPair(
    tournament,
    'pair-2',
    { men: 'Marek', women: 'Wanda' },
    undefined,
    () => 'm3',
  );
  const originalPair = repaired.pairs.find((pair) => pair.id === 'pair-1');
  const editedPair = repaired.pairs.find((pair) => pair.id === 'pair-2');
  const replacement = repaired.players.find((player) => player.id === editedPair?.menPlayerId);

  assert.equal(originalPair?.menPlayerId, 'm1');
  assert.equal(repaired.players.find((player) => player.id === 'm1')?.name, 'Max');
  assert.equal(replacement?.id, 'm3');
  assert.equal(replacement?.name, 'Marek');
  assert.equal(new Set(repaired.players.map((player) => player.id)).size, repaired.players.length);
  assert.deepEqual(findPairRosterConflicts({ pairs: repaired.pairs }), []);
  assert.deepEqual(
    repaired.pairs.flatMap((pair) => [pair.menPlayerId, pair.womenPlayerId])
      .filter((playerId) => !repaired.players.some((player) => player.id === playerId)),
    [],
  );
});

test('editing an unshared partner keeps the shared player and partner IDs', () => {
  const tournament = savedTournament();
  tournament.pairs[1] = { ...tournament.pairs[1], menPlayerId: 'm1' };

  const repaired = updateRegisteredPair(
    tournament,
    'pair-2',
    { men: 'Max', women: 'Wanda Neu' },
    undefined,
    () => {
      throw new Error('changing only the unshared partner must not create a player');
    },
  );

  const editedPair = repaired.pairs.find((pair) => pair.id === 'pair-2');
  assert.equal(editedPair?.menPlayerId, 'm1');
  assert.equal(repaired.players.find((player) => player.id === 'm1')?.name, 'Max');
  assert.equal(editedPair?.womenPlayerId, 'w2');
  assert.equal(repaired.players.find((player) => player.id === 'w2')?.name, 'Wanda Neu');
  assert.deepEqual(repaired.pairs.find((pair) => pair.id === 'pair-1'), tournament.pairs[0]);
});

test('editing an unshared man keeps a shared woman and both existing player IDs', () => {
  const tournament = savedTournament();
  tournament.pairs[0] = { ...tournament.pairs[0], womenPlayerId: 'w2' };

  const repaired = updateRegisteredPair(
    tournament,
    'pair-2',
    { men: 'Moritz Neu', women: 'Wanda' },
    undefined,
    () => {
      throw new Error('changing only the unshared man must not create a player');
    },
  );

  const editedPair = repaired.pairs.find((pair) => pair.id === 'pair-2');
  assert.equal(editedPair?.menPlayerId, 'm2');
  assert.equal(repaired.players.find((player) => player.id === 'm2')?.name, 'Moritz Neu');
  assert.equal(editedPair?.womenPlayerId, 'w2');
  assert.equal(repaired.players.find((player) => player.id === 'w2')?.name, 'Wanda');
  assert.equal(repaired.pairs.find((pair) => pair.id === 'pair-1')?.womenPlayerId, 'w2');
});

test('editing one unshared player changes only that name and retains pair and player IDs', () => {
  const tournament = savedTournament();
  tournament.players[0].club = 'TTC Nord';
  tournament.players[1].club = 'TTC Nord';
  const repaired = updateRegisteredPair(
    tournament,
    'pair-1',
    { men: '  Max Neu  ', women: 'Mia' },
    'TTC Nord',
    () => 'unused',
  );

  const expectedPlayers = structuredClone(tournament.players);
  expectedPlayers.find((player) => player.id === 'm1')!.name = 'Max Neu';
  assert.deepEqual(repaired, {
    players: expectedPlayers,
    pairs: tournament.pairs,
  });
  assert.deepEqual(repaired.pairs.map((pair) => pair.id), ['pair-1', 'pair-2']);
  assert.deepEqual(
    repaired.pairs.flatMap((pair) => [pair.menPlayerId, pair.womenPlayerId]),
    ['m1', 'w1', 'm2', 'w2'],
  );
});

test('editing a grouped pair keeps its player and pair group assignments consistent', () => {
  const tournament = savedTournament();
  tournament.groups = [{ id: 'group-1', name: 'Gruppe 1' }];
  tournament.players = tournament.players.map((player) => ({ ...player, groupId: 'group-1' }));
  tournament.pairs = tournament.pairs.map((pair) => ({ ...pair, groupId: 'group-1' }));

  const repaired = updateRegisteredPair(
    tournament,
    'pair-1',
    { men: 'Max Neu', women: 'Mia' },
    undefined,
    () => 'unused',
  );
  const updatedTournament: Tournament = { ...tournament, ...repaired };
  const editedPair = updatedTournament.pairs.find((pair) => pair.id === 'pair-1');
  const editedPlayers = [editedPair!.menPlayerId, editedPair!.womenPlayerId]
    .map((id) => updatedTournament.players.find((player) => player.id === id)!);

  assert.equal(editedPair?.groupId, '');
  assert.ok(editedPlayers.every((player) => player.groupId === editedPair?.groupId));
  assert.equal(updatedTournament.pairs.find((pair) => pair.id === 'pair-2')?.groupId, 'group-1');
  assert.equal(updatedTournament.players.find((player) => player.id === 'm2')?.groupId, 'group-1');
  assert.equal(updatedTournament.players.find((player) => player.id === 'w2')?.groupId, 'group-1');
  const resetTournament: Tournament = {
    ...updatedTournament,
    phase: 'setup',
    groups: [],
    matches: [],
    players: updatedTournament.players.map((player) => ({ ...player, groupId: '' })),
    pairs: updatedTournament.pairs.map((pair) => ({ ...pair, groupId: '' })),
  };
  assert.equal(parseTournamentBackup(JSON.stringify(createTournamentBackup(resetTournament))).success, true);
});

test('editing only a pair club retains pair order, player IDs, and names', () => {
  const tournament = savedTournament();
  tournament.players[0].club = 'TTC Nord';
  tournament.players[1].club = 'TTC Nord';
  tournament.players[2] = { ...tournament.players[2], club: 'DJK Beispiel', groupId: 'group-1' };
  tournament.players[3] = { ...tournament.players[3], club: 'DJK Beispiel', groupId: 'group-1' };
  tournament.pairs[1] = { ...tournament.pairs[1], groupId: 'group-1' };
  const repaired = updateRegisteredPair(
    tournament,
    'pair-2',
    { men: 'Moritz', women: 'Wanda' },
    'TTC Süd',
    () => {
      throw new Error('a club-only edit must not create replacement players');
    },
  );

  const expectedPlayers = structuredClone(tournament.players);
  expectedPlayers.find((player) => player.id === 'm2')!.club = 'TTC Süd';
  expectedPlayers.find((player) => player.id === 'w2')!.club = 'TTC Süd';
  assert.deepEqual(repaired.players, expectedPlayers);
  assert.deepEqual(repaired.pairs, tournament.pairs);
  assert.deepEqual(repaired.pairs.map((pair) => pair.id), ['pair-1', 'pair-2']);
  assert.deepEqual(
    repaired.pairs.flatMap((pair) => [pair.menPlayerId, pair.womenPlayerId]),
    ['m1', 'w1', 'm2', 'w2'],
  );
});

test('editing a pair keeps separate club and playing-class details for both players', () => {
  const tournament = savedTournament();
  tournament.players[0] = { ...tournament.players[0], club: 'TTC Nord', playingClass: 'Bezirksliga' };
  tournament.players[1] = { ...tournament.players[1], club: 'DJK Süd', playingClass: 'Verbandsklasse' };
  const originalIds = tournament.pairs.map((pair) => [pair.menPlayerId, pair.womenPlayerId]);

  const repaired = updateRegisteredPair(
    tournament,
    'pair-1',
    { men: 'Max', women: 'Mia' },
    {
      men: { club: 'TTC Mitte', playingClass: 'Landesliga' },
      women: { club: 'DJK West', playingClass: 'Oberliga' },
    },
    () => {
      throw new Error('changing player details must not replace players');
    },
  );

  assert.deepEqual(repaired.players.find((player) => player.id === 'm1'), {
    id: 'm1', name: 'Max', club: 'TTC Mitte', playingClass: 'Landesliga', category: 'men', groupId: '',
  });
  assert.deepEqual(repaired.players.find((player) => player.id === 'w1'), {
    id: 'w1', name: 'Mia', club: 'DJK West', playingClass: 'Oberliga', category: 'women', groupId: '',
  });
  assert.deepEqual(repaired.pairs.map((pair) => [pair.menPlayerId, pair.womenPlayerId]), originalIds);
});

test('editing a pair replaces a missing player reference with a registered player', () => {
  const tournament = savedTournament();
  tournament.pairs[0] = { ...tournament.pairs[0], womenPlayerId: 'missing-woman' };
  const repaired = updateRegisteredPair(
    tournament,
    'pair-1',
    { men: 'Max', women: 'Wiebke' },
    'TTC Nord',
    () => 'replacement-w1',
  );
  const pair = repaired.pairs.find((candidate) => candidate.id === 'pair-1');
  const replacement = repaired.players.find((player) => player.id === pair?.womenPlayerId);

  assert.equal(pair?.id, 'pair-1');
  assert.equal(pair?.menPlayerId, 'm1');
  assert.equal(pair?.womenPlayerId, 'replacement-w1');
  assert.deepEqual(replacement, {
    id: 'replacement-w1',
    name: 'Wiebke',
    club: 'TTC Nord',
    category: 'women',
    groupId: '',
  });
  assert.deepEqual(findMissingPairPlayers(repaired), []);
});
