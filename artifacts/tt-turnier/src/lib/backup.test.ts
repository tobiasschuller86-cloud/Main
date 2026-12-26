import assert from 'node:assert/strict';
import test from 'node:test';
import { blankTournament, createGroupSchedule, restoreMissingPairPlayer, type Tournament } from './tournament';
import {
  compareTournamentSettings,
  compareTournamentContents,
  backupExportedAt,
  createTournamentBackup,
  filterBackupDifferences,
  findSimilarBackupPlayerNames,
  importTournamentBackup,
  loadTournamentRecoveryCopies,
  loadTournamentRecoveryHistory,
  MAX_RECOVERY_COPIES,
  parseLegacyTournament,
  parseRecoveryHistoryArchive,
  parseStoredTournament,
  parseTournamentBackup,
  parseTournamentBackupForPairRepair,
  recoveryCopyDownload,
  recoveryCopyThatWouldBeRemoved,
  recoveryHistoryDownload,
  RECOVERY_STORAGE_KEY,
  repairTournamentBackupPairPlayers,
  saveTournamentRecoveryCopy,
} from './backup';

const exportedAt = '2026-11-14T12:00:00.000Z';

function readStoredZipEntries(buffer: ArrayBuffer): Array<{ name: string; raw: string }> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let endOffset = -1;
  for (let offset = Math.max(0, bytes.length - 65_557); offset <= bytes.length - 22; offset += 1) {
    if (view.getUint32(offset, true) === 0x06054b50) endOffset = offset;
  }
  assert.notEqual(endOffset, -1, 'ZIP end record should be present');
  const entryCount = view.getUint16(endOffset + 10, true);
  let offset = view.getUint32(endOffset + 16, true);
  const decoder = new TextDecoder();
  const entries: Array<{ name: string; raw: string }> = [];

  for (let index = 0; index < entryCount; index += 1) {
    assert.equal(view.getUint32(offset, true), 0x02014b50, 'central directory entry should be present');
    const compressionMethod = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    assert.equal(compressionMethod, 0, 'recovery entries should remain uncompressed and directly readable');

    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const raw = decoder.decode(bytes.subarray(dataOffset, dataOffset + compressedSize));
    entries.push({ name, raw });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function populatedTournament(): Tournament {
  return {
    ...blankTournament('2026-11-14'),
    name: 'Herbstturnier',
    venue: 'Sporthalle',
    phase: 'groups',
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
    groups: [{ id: 'g1', name: 'Feld 1' }],
    matches: [{
      id: 'match-1',
      stage: 'group',
      round: 1,
      groupId: 'g1',
      side1: ['m1', 'w1'],
      side2: ['m2', 'w2'],
      status: 'completed',
      sets: [{ p1: 11, p2: 7 }, { p1: 8, p2: 11 }, { p1: 11, p2: 9 }],
      winnerSide: 1,
      tableNumber: 2,
    }],
    qualifiedIds: ['m1', 'w1'],
  };
}

function backupFor(tournament: Tournament) {
  return JSON.stringify(createTournamentBackup(tournament, exportedAt));
}

test('backup comparison reports changed and unchanged tournament settings', () => {
  const current = populatedTournament();
  const unchanged = compareTournamentSettings(current, structuredClone(current));
  assert.equal(unchanged.length, 7);
  assert.deepEqual(unchanged.map(({ key, changed }) => ({ key, changed })), [
    { key: 'name', changed: false },
    { key: 'date', changed: false },
    { key: 'venue', changed: false },
    { key: 'phase', changed: false },
    { key: 'tableCount', changed: false },
    { key: 'groupRounds', changed: false },
    { key: 'qualifiersPerGroup', changed: false },
  ]);

  const backup = {
    ...current,
    name: 'Frühjahrsturnier',
    date: '2026-11-15',
    venue: 'Nebenhalle',
    phase: 'knockout' as const,
    tableCount: 6,
    groupRounds: 4,
    qualifiersPerGroup: 3,
  };
  const settings = compareTournamentSettings(current, backup);
  assert.deepEqual(settings.map(({ key, label, currentValue, backupValue, changed }) => ({
    key, label, currentValue, backupValue, changed,
  })), [
    { key: 'name', label: 'Turniername', currentValue: 'Herbstturnier', backupValue: 'Frühjahrsturnier', changed: true },
    { key: 'date', label: 'Datum', currentValue: '2026-11-14', backupValue: '2026-11-15', changed: true },
    { key: 'venue', label: 'Austragungsort', currentValue: 'Sporthalle', backupValue: 'Nebenhalle', changed: true },
    { key: 'phase', label: 'Turnierphase', currentValue: 'Gruppenphase', backupValue: 'KO-Runde', changed: true },
    { key: 'tableCount', label: 'Verfügbare Tische', currentValue: '4', backupValue: '6', changed: true },
    { key: 'groupRounds', label: 'Runden in der Gruppenphase', currentValue: '3', backupValue: '4', changed: true },
    { key: 'qualifiersPerGroup', label: 'Spieler je Feld für die KO-Runde', currentValue: '2', backupValue: '3', changed: true },
  ]);
});

test('backups round-trip separate player clubs and classes while older players remain valid', () => {
  const tournament = populatedTournament();
  tournament.players[0] = { ...tournament.players[0], club: 'TTC Nord', playingClass: 'Bezirksliga' };
  tournament.players[1] = { ...tournament.players[1], club: 'DJK Süd', playingClass: 'Verbandsklasse' };
  const parsed = parseTournamentBackup(backupFor(tournament));
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.deepEqual(
      parsed.tournament.players.slice(0, 2).map(({ club, playingClass }) => ({ club, playingClass })),
      [
        { club: 'TTC Nord', playingClass: 'Bezirksliga' },
        { club: 'DJK Süd', playingClass: 'Verbandsklasse' },
      ],
    );
  }

  const legacyBackup = createTournamentBackup(populatedTournament(), exportedAt);
  delete legacyBackup.tournament.players[0].club;
  assert.equal(parseTournamentBackup(JSON.stringify(legacyBackup)).success, true);
});

function multiGroupKnockoutTournament(): Tournament {
  const groups = [
    { id: 'g1', name: 'Gruppe Ä' },
    { id: 'g2', name: 'Gruppe Ö' },
  ];
  const players: Tournament['players'] = [
    { id: 'm1', name: 'Jürgen', category: 'men', groupId: 'g1' },
    { id: 'w1', name: 'Zoë', category: 'women', groupId: 'g1' },
    { id: 'm2', name: 'François', category: 'men', groupId: 'g1' },
    { id: 'w2', name: 'Chloë', category: 'women', groupId: 'g1' },
    { id: 'm3', name: 'Søren', category: 'men', groupId: 'g2' },
    { id: 'w3', name: 'Máría', category: 'women', groupId: 'g2' },
    { id: 'm4', name: 'Łukasz', category: 'men', groupId: 'g2' },
    { id: 'w4', name: 'Élodie', category: 'women', groupId: 'g2' },
  ];
  const pairs: Tournament['pairs'] = [
    { id: 'pair-1', menPlayerId: 'm1', womenPlayerId: 'w1', groupId: 'g1' },
    { id: 'pair-2', menPlayerId: 'm2', womenPlayerId: 'w2', groupId: 'g1' },
    { id: 'pair-3', menPlayerId: 'm3', womenPlayerId: 'w3', groupId: 'g2' },
    { id: 'pair-4', menPlayerId: 'm4', womenPlayerId: 'w4', groupId: 'g2' },
  ];
  return {
    ...blankTournament('2026-11-14'),
    phase: 'knockout',
    groups,
    players,
    pairs,
    qualifiedIds: players.map((player) => player.id),
    matches: [
      {
        id: 'group-g1',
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
        id: 'group-g2',
        stage: 'group',
        round: 1,
        groupId: 'g2',
        side1: ['m3', 'w3'],
        side2: ['m4', 'w4'],
        status: 'pending',
        sets: [],
        winnerSide: null,
        tableNumber: 2,
      },
      {
        id: 'knockout-final',
        stage: 'knockout',
        round: 1,
        groupId: null,
        side1: ['m1', 'w4'],
        side2: ['m3', 'w2'],
        status: 'pending',
        sets: [],
        winnerSide: null,
        tableNumber: 1,
      },
    ],
  };
}

test('an empty tournament export can be imported', () => {
  const tournament = blankTournament('2026-11-14');
  const backup = createTournamentBackup(tournament, exportedAt);

  assert.equal(backup.format, 'tt-turnier-backup');
  assert.equal(backup.version, 1);
  assert.equal(backup.exportedAt, exportedAt);
  assert.deepEqual(parseTournamentBackup(JSON.stringify(backup)), {
    success: true,
    tournament,
  });
});

test('a repaired missing player stays linked after exporting and importing the tournament', () => {
  const tournament = populatedTournament();
  tournament.players = tournament.players.filter((player) => player.id !== 'm1');
  const originalMatch = structuredClone(tournament.matches[0]);
  const repairedRoster = restoreMissingPairPlayer(tournament, 'pair-1', 'men', 'Max Wiederhergestellt');
  const repairedTournament = { ...tournament, ...repairedRoster };
  const raw = backupFor(repairedTournament);
  let importedTournament: Tournament | null = null;

  assert.equal(repairedTournament.pairs[0].menPlayerId, 'm1');
  assert.equal(repairedTournament.matches[0].status, 'completed');
  assert.deepEqual(repairedTournament.matches[0].sets, originalMatch.sets);

  const result = importTournamentBackup(
    raw,
    blankTournament('2026-11-14'),
    (imported) => { importedTournament = imported; },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.ok(importedTournament);
  const restoredPlayer = importedTournament.players.find((player) => player.id === 'm1');
  assert.equal(restoredPlayer?.id, 'm1');
  assert.equal(restoredPlayer?.name, 'Max Wiederhergestellt');
  assert.equal(restoredPlayer?.category, 'men');
  assert.equal(restoredPlayer?.groupId, 'g1');
  assert.equal(importedTournament.pairs.find((pair) => pair.id === 'pair-1')?.menPlayerId, 'm1');
  assert.deepEqual(importedTournament.matches[0], originalMatch);
});

test('stored tournament data is parsed separately from missing data', () => {
  const tournament = blankTournament('2026-11-14');

  assert.deepEqual(parseStoredTournament(JSON.stringify(tournament)), {
    success: true,
    tournament,
  });
  assert.deepEqual(parseStoredTournament('{'), { success: false });
  assert.deepEqual(parseStoredTournament(JSON.stringify({ players: 'not-an-array', groups: [], matches: [] })), {
    success: false,
  });
});

test('saved tournaments with a player booked twice in one stage and round are rejected with details', () => {
  const tournament = populatedTournament();
  const raw = JSON.stringify({
    ...tournament,
    matches: [
      tournament.matches[0],
      { ...tournament.matches[0], id: 'match-2' },
    ],
  });
  const storage = new Map([['saved-tournament', raw]]);

  const result = parseStoredTournament(raw);

  assert.deepEqual(result, {
    success: false,
    message: 'Max (Spieler-ID „m1“) ist in derselben Gruppen-Runde 1 mehrfach angesetzt: Spiel „match-1“ und Spiel „match-2“.',
  });
  assert.equal(storage.get('saved-tournament'), raw);
});

test('saved tournaments allow the same player in another round or stage', () => {
  const tournament = multiGroupKnockoutTournament();

  assert.equal(parseStoredTournament(JSON.stringify(tournament)).success, true);

  const separateRound = {
    ...tournament,
    matches: [
      tournament.matches[0],
      { ...tournament.matches[0], id: 'group-g1-round-2', round: 2 },
    ],
  };
  assert.equal(parseStoredTournament(JSON.stringify(separateRound)).success, true);
});

test('failed legacy migration leaves the original saved value available for recovery', () => {
  const raw = JSON.stringify({ name: 'Altbestand', players: [{ name: 42 }] });
  const storage = new Map([['legacy-save', raw]]);

  assert.deepEqual(parseLegacyTournament(raw, '2026-11-14'), { success: false });
  assert.equal(storage.get('legacy-save'), raw);
  const migrated = parseLegacyTournament(JSON.stringify({ name: 'Altes Turnier', players: [{ name: 'Max' }] }), '2026-11-14');
  assert.equal(migrated.success, true);
  if (migrated.success) {
    assert.equal(migrated.tournament.name, 'Altes Turnier');
    assert.deepEqual(migrated.tournament.legacyParticipantNames, ['Max']);
  }
});

test('backup comparison reports additions, removals, edits, and result changes', () => {
  const current = populatedTournament();
  const backup = {
    ...current,
    players: current.players.map((player) => player.id === 'm1'
      ? { ...player, name: 'Max Neu' }
      : player).filter((player) => player.id !== 'w2'),
    pairs: current.pairs.slice(0, 1),
    groups: [{ ...current.groups[0], name: 'Finalfeld' }],
    matches: [{
      ...current.matches[0],
      round: 2,
      sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 7 }],
    }],
  };
  const differences = compareTournamentContents(current, backup);

  assert.deepEqual(differences.map(({ label, added, removed, changed }) => ({ label, added, removed, changed })), [
    { label: 'Spieler', added: 0, removed: 1, changed: 1 },
    { label: 'Paare', added: 0, removed: 1, changed: 0 },
    { label: 'Gruppen', added: 0, removed: 0, changed: 1 },
    { label: 'Spiele', added: 0, removed: 0, changed: 1 },
    { label: 'Ergebnisse', added: 0, removed: 0, changed: 1 },
    { label: 'KO-Qualifikation', added: 0, removed: 0, changed: 0 },
  ]);
  assert.deepEqual(
    differences.map(({ label, records }) => ({
      label,
      records: records.map(({ id, status }) => ({ id, status })),
    })),
    [
      { label: 'Spieler', records: [{ id: 'm1', status: 'changed' }, { id: 'w2', status: 'removed' }] },
      { label: 'Paare', records: [{ id: 'pair-2', status: 'removed' }] },
      { label: 'Gruppen', records: [{ id: 'g1', status: 'changed' }] },
      { label: 'Spiele', records: [{ id: 'match-1', status: 'changed' }] },
      { label: 'Ergebnisse', records: [{ id: 'match-1', status: 'changed' }] },
      { label: 'KO-Qualifikation', records: [] },
    ],
  );
  assert.match(differences[0].records[0].currentDetails ?? '', /Max · Herren · Feld 1/);
  assert.match(differences[0].records[0].backupDetails ?? '', /Max Neu · Herren · Finalfeld/);
  assert.match(differences[1].records[0].currentDetails ?? '', /Wanda \+ Moritz · Feld 1/);
  assert.match(differences[2].records[0].backupDetails ?? '', /Finalfeld/);
  assert.match(differences[3].records[0].currentDetails ?? '', /Runde 1/);
  assert.match(differences[3].records[0].backupDetails ?? '', /Runde 2/);
  assert.match(differences[4].records[0].currentDetails ?? '', /11:7/);
  assert.match(differences[4].records[0].backupDetails ?? '', /11:5/);
  const pendingMatch = {
    ...current.matches[0],
    id: 'pending-match',
    status: 'pending' as const,
    sets: [],
    winnerSide: null,
  };
  assert.deepEqual(
    compareTournamentContents(current, { ...current, matches: [...current.matches, pendingMatch] })[4],
    { label: 'Ergebnisse', currentCount: 1, backupCount: 1, added: 0, removed: 0, changed: 0, records: [] },
    'adding an unfinished match should not appear as a changed result',
  );
});

test('backup comparison uses player IDs for unnamed player, pair, and match details', () => {
  const current = populatedTournament();
  const backup = {
    ...current,
    players: [
      ...current.players.map((player) => player.id === 'm1'
        ? { ...player, name: '   ' }
        : player),
      { id: 'm3', name: '\t ', category: 'men' as const, groupId: 'g1' },
    ],
    pairs: [
      { ...current.pairs[0], menPlayerId: 'm3' },
      ...current.pairs.slice(1),
      { id: 'pair-new', menPlayerId: 'm3', womenPlayerId: 'w1', groupId: 'g1' },
    ],
    matches: [
      { ...current.matches[0], round: 2 },
      {
        ...current.matches[0],
        id: 'match-new',
        round: 3,
        side1: ['m3', 'w1'] as [string, string],
      },
    ],
  };

  const differences = compareTournamentContents(current, backup);
  const players = differences.find(({ label }) => label === 'Spieler')!;
  const pairs = differences.find(({ label }) => label === 'Paare')!;
  const matches = differences.find(({ label }) => label === 'Spiele')!;

  assert.match(players.records.find(({ id }) => id === 'm1')?.backupDetails ?? '', /^m1 · Herren/);
  assert.match(players.records.find(({ id }) => id === 'm3')?.backupDetails ?? '', /^m3 · Herren/);
  assert.match(pairs.records.find(({ id }) => id === 'pair-1')?.backupDetails ?? '', /Mia \+ m3 · Feld 1/);
  assert.match(pairs.records.find(({ id }) => id === 'pair-new')?.backupDetails ?? '', /Mia \+ m3 · Feld 1/);
  assert.match(matches.records.find(({ id }) => id === 'match-1')?.backupDetails ?? '', /Mia \+ m1 gegen Wanda \+ Moritz/);
  assert.match(matches.records.find(({ id }) => id === 'match-new')?.backupDetails ?? '', /Mia \+ m3 gegen Wanda \+ Moritz/);
});

test('backup comparison names qualified players added to and removed from the knockout list', () => {
  const current = populatedTournament();
  current.qualifiedIds = ['m1', 'w1'];
  const backup = {
    ...current,
    qualifiedIds: ['w1', 'm2'],
  };
  const currentSnapshot = structuredClone(current);
  const backupSnapshot = structuredClone(backup);

  const qualification = compareTournamentContents(current, backup).find(({ label }) => label === 'KO-Qualifikation');

  assert.deepEqual(qualification, {
    label: 'KO-Qualifikation',
    currentCount: 2,
    backupCount: 2,
    added: 1,
    removed: 1,
    changed: 0,
    records: [
      { id: 'm2', status: 'added', backupDetails: 'Moritz' },
      { id: 'm1', status: 'removed', currentDetails: 'Max' },
    ],
  });
  assert.deepEqual(current, currentSnapshot, 'comparing qualification must not change the active tournament');
  assert.deepEqual(backup, backupSnapshot, 'comparing qualification must not change the backup tournament');
});

test('backup comparison filters by change type and searches all comparison details without mutation', () => {
  const current = populatedTournament();
  const backup = {
    ...current,
    players: [
      ...current.players
        .filter((player) => player.id !== 'w2')
        .map((player) => player.id === 'm1' ? { ...player, name: 'Max Neu' } : player),
      { id: 'm3', name: 'Matthias', category: 'men' as const, groupId: 'g1' },
    ],
    pairs: [
      current.pairs[0],
      { id: 'pair-new', menPlayerId: 'm3', womenPlayerId: 'w1', groupId: 'g1' },
    ],
    groups: [{ ...current.groups[0], name: 'Finalfeld' }],
    matches: [{
      ...current.matches[0],
      round: 2,
      sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 7 }],
    }],
  };
  const currentSnapshot = structuredClone(current);
  const backupSnapshot = structuredClone(backup);
  const differences = compareTournamentContents(current, backup);
  const differencesSnapshot = structuredClone(differences);
  const changeTypes = (results: ReturnType<typeof filterBackupDifferences>) =>
    results.flatMap(({ records }) => records.map(({ status }) => status));

  assert.ok(changeTypes(filterBackupDifferences(differences, 'added')).every((status) => status === 'added'));
  assert.ok(changeTypes(filterBackupDifferences(differences, 'removed')).every((status) => status === 'removed'));
  assert.ok(changeTypes(filterBackupDifferences(differences, 'changed')).every((status) => status === 'changed'));
  assert.equal(filterBackupDifferences(differences, 'added').some(({ label }) => label === 'Spieler'), true);
  assert.equal(filterBackupDifferences(differences, 'removed').some(({ label }) => label === 'Spieler'), true);
  for (const playerName of ['Max', 'Max Neu']) {
    assert.deepEqual(
      filterBackupDifferences(differences, 'changed', playerName)
        .find(({ label }) => label === 'Spieler')
        ?.records.map(({ id, status }) => ({ id, status })),
      [{ id: 'm1', status: 'changed' }],
      `search should find the renamed player by ${playerName}`,
    );
  }
  assert.deepEqual(
    filterBackupDifferences(differences, 'all', 'matthias').map(({ label, records }) => ({
      label,
      statuses: records.map(({ status }) => status),
    })),
    [
      { label: 'Spieler', statuses: ['added'] },
      { label: 'Paare', statuses: ['added'] },
    ],
    'search should match player and pair names regardless of case',
  );
  assert.deepEqual(
    filterBackupDifferences(differences, 'all', 'finalfeld').map(({ label }) => label),
    ['Spieler', 'Paare', 'Gruppen', 'Spiele', 'Ergebnisse'],
    'search should match group names wherever they appear in comparison details',
  );
  assert.deepEqual(
    filterBackupDifferences(differences, 'changed', 'Mia + Max').map(({ label }) => label),
    ['Spiele', 'Ergebnisse'],
    'search should match matchup names in match and result details',
  );
  assert.deepEqual(filterBackupDifferences(differences, 'all', 'no such record'), []);
  assert.deepEqual(
    filterBackupDifferences(differences, 'all').map(({ label, records }) => ({
      label,
      records: records.map(({ id, status }) => ({ id, status })),
    })),
    differences.map(({ label, records }) => ({
      label,
      records: records.map(({ id, status }) => ({ id, status })),
    })),
    'clearing the search and type filter should restore all comparison records',
  );
  assert.deepEqual(current, currentSnapshot);
  assert.deepEqual(backup, backupSnapshot);
  assert.deepEqual(differences, differencesSnapshot, 'filtering must not change comparison data');
});

test('backup comparison names added and removed players and pairs, and disambiguates matching group names', () => {
  const current = populatedTournament();
  current.players.push({ id: 'w3', name: 'Wilma', category: 'women', groupId: 'g1' });
  const backup = {
    ...current,
    players: [
      ...current.players.filter((player) => player.id !== 'w3'),
      { id: 'm3', name: 'Matthias', category: 'men' as const, groupId: 'g1' },
    ],
    pairs: [
      current.pairs[0],
      { id: 'pair-new', menPlayerId: 'm3', womenPlayerId: 'w1', groupId: 'g1' },
    ],
    groups: [...current.groups, { id: 'g2', name: 'Feld 1' }],
    matches: [
      ...current.matches,
      {
        ...current.matches[0],
        id: 'match-g2',
        groupId: 'g2',
        round: 2,
        status: 'pending' as const,
        sets: [],
        winnerSide: null,
      },
    ],
  };
  const currentSnapshot = structuredClone(current);
  const backupSnapshot = structuredClone(backup);

  const differences = compareTournamentContents(current, backup);
  const players = differences.find(({ label }) => label === 'Spieler')!;
  const pairs = differences.find(({ label }) => label === 'Paare')!;
  const groups = differences.find(({ label }) => label === 'Gruppen')!;
  const matches = differences.find(({ label }) => label === 'Spiele')!;

  assert.deepEqual(players.records.map(({ status, currentDetails, backupDetails }) => ({
    status,
    currentDetails,
    backupDetails,
  })), [
    { status: 'added', currentDetails: undefined, backupDetails: 'Matthias · Herren · Feld 1 · g1' },
    { status: 'removed', currentDetails: 'Wilma · Damen · Feld 1', backupDetails: undefined },
  ]);
  assert.deepEqual(pairs.records.map(({ status, currentDetails, backupDetails }) => ({
    status,
    currentDetails,
    backupDetails,
  })), [
    { status: 'added', currentDetails: undefined, backupDetails: 'Mia + Matthias · Feld 1 · g1' },
    { status: 'removed', currentDetails: 'Wanda + Moritz · Feld 1', backupDetails: undefined },
  ]);
  assert.equal(groups.records[0].status, 'added');
  assert.equal(groups.records[0].backupDetails, 'Feld 1 · g2');
  assert.equal(matches.records[0].status, 'added');
  assert.match(matches.records[0].backupDetails ?? '', /Feld 1 · g2 · Runde 2/);
  assert.match(matches.records[0].backupDetails ?? '', /Mia \+ Max gegen Wanda \+ Moritz/);
  assert.deepEqual(current, currentSnapshot, 'comparing a backup must not change the active tournament');
  assert.deepEqual(backup, backupSnapshot, 'comparing a backup must not change the backup tournament');
});

test('similar backup player names require review and organizers can keep or replace the current tournament', () => {
  const currentTournament = populatedTournament();
  const backupTournament = {
    ...currentTournament,
    players: currentTournament.players.map((player) => player.id === 'm2'
      ? { ...player, name: 'Morits' }
      : player),
  };
  const raw = backupFor(backupTournament);
  assert.deepEqual(findSimilarBackupPlayerNames(currentTournament, backupTournament), [
    { name: 'Morits', matches: ['Moritz'] },
  ]);

  let displayedTournament = currentTournament;
  let importCalls = 0;
  let recoveryCalls = 0;
  const reviewRequired = importTournamentBackup(
    raw,
    currentTournament,
    (replacement) => { importCalls += 1; displayedTournament = replacement; },
    () => assert.fail('A replacement confirmation must wait until name review is complete'),
    () => { recoveryCalls += 1; },
  );
  assert.deepEqual(reviewRequired, {
    success: true,
    imported: false,
    requiresNameReview: true,
    similarNameWarnings: [{ name: 'Morits', matches: ['Moritz'] }],
  });
  assert.equal(importCalls, 0);
  assert.equal(recoveryCalls, 0);
  assert.deepEqual(displayedTournament, currentTournament, 'the current tournament remains intact during review');

  const cancelled = importTournamentBackup(
    raw,
    displayedTournament,
    (replacement) => { importCalls += 1; displayedTournament = replacement; },
    () => false,
    () => { recoveryCalls += 1; },
    true,
  );
  assert.deepEqual(cancelled, { success: true, imported: false });
  assert.deepEqual(displayedTournament, currentTournament, 'declining replacement keeps the current tournament');
  assert.equal(recoveryCalls, 0);

  const confirmed = importTournamentBackup(
    raw,
    displayedTournament,
    (replacement) => { importCalls += 1; displayedTournament = replacement; },
    () => true,
    () => { recoveryCalls += 1; },
    true,
  );
  assert.deepEqual(confirmed, { success: true, imported: true });
  assert.deepEqual(displayedTournament, backupTournament, 'explicitly accepting the reviewed name imports the backup');
  assert.equal(importCalls, 1);
  assert.equal(recoveryCalls, 1);
});

test('backup comparison distinguishes added, removed, and changed results without mutating either tournament', () => {
  const current = populatedTournament();
  const removedResult = { ...current.matches[0], id: 'removed-result' };
  current.matches = [current.matches[0], removedResult];
  const backup = {
    ...current,
    matches: [
      { ...current.matches[0], sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 7 }] },
      {
        ...current.matches[0],
        id: 'new-result',
        round: 2,
      },
    ],
  };
  const currentSnapshot = structuredClone(current);
  const backupSnapshot = structuredClone(backup);

  const resultsDifference = compareTournamentContents(current, backup).find(({ label }) => label === 'Ergebnisse');

  assert.deepEqual(resultsDifference, {
    label: 'Ergebnisse',
    currentCount: 2,
    backupCount: 2,
    added: 1,
    removed: 1,
    changed: 1,
    records: [
      {
        id: 'match-1',
        status: 'changed',
        currentDetails: 'Feld 1 · Runde 1 · Tisch 2 · Mia + Max gegen Wanda + Moritz · Beendet · Sätze 11:7 · 8:11 · 11:9',
        backupDetails: 'Feld 1 · Runde 1 · Tisch 2 · Mia + Max gegen Wanda + Moritz · Beendet · Sätze 11:5 · 11:7',
      },
      {
        id: 'new-result',
        status: 'added',
        backupDetails: 'Feld 1 · Runde 2 · Tisch 2 · Mia + Max gegen Wanda + Moritz · Beendet · Sätze 11:7 · 8:11 · 11:9',
      },
      {
        id: 'removed-result',
        status: 'removed',
        currentDetails: 'Feld 1 · Runde 1 · Tisch 2 · Mia + Max gegen Wanda + Moritz · Beendet · Sätze 11:7 · 8:11 · 11:9',
      },
    ],
  });
  assert.deepEqual(current, currentSnapshot);
  assert.deepEqual(backup, backupSnapshot);
});

test('export and import preserve pairs, matches, and match results', () => {
  const tournament = populatedTournament();
  const parsed = parseTournamentBackup(backupFor(tournament));

  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.deepEqual(parsed.tournament, tournament);
  assert.deepEqual(parsed.tournament.pairs, tournament.pairs);
  assert.deepEqual(parsed.tournament.matches[0].sets, [
    { p1: 11, p2: 7 },
    { p1: 8, p2: 11 },
    { p1: 11, p2: 9 },
  ]);
  assert.equal(parsed.tournament.matches[0].winnerSide, 1);
});

test('backup round trips preserve decomposed accented player names exactly', () => {
  const enteredName = 'Jose\u0301';
  const baseTournament = populatedTournament();
  const tournament = {
    ...baseTournament,
    players: baseTournament.players.map((player) =>
      player.id === 'm1' ? { ...player, name: enteredName } : player,
    ),
  };
  let importedTournament: Tournament | undefined;

  const result = importTournamentBackup(
    backupFor(tournament),
    blankTournament('2026-11-14'),
    (imported) => {
      importedTournament = imported;
    },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  const importedName = importedTournament?.players.find((player) => player.id === 'm1')?.name;
  assert.equal(importedName, enteredName);
  assert.deepEqual(Buffer.from(importedName ?? '', 'utf8'), Buffer.from(enteredName, 'utf8'));
});

test('backup round trips preserve decomposed accented club names exactly', () => {
  const enteredClub = 'Tu\u0308bingen';
  const baseTournament = populatedTournament();
  const tournament = {
    ...baseTournament,
    players: baseTournament.players.map((player) =>
      player.id === 'm1' ? { ...player, club: enteredClub } : player,
    ),
  };
  let importedTournament: Tournament | undefined;

  const result = importTournamentBackup(
    backupFor(tournament),
    blankTournament('2026-11-14'),
    (imported) => {
      importedTournament = imported;
    },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  const importedClub = importedTournament?.players.find((player) => player.id === 'm1')?.club;
  assert.equal(importedClub, enteredClub);
  assert.deepEqual(Buffer.from(importedClub ?? '', 'utf8'), Buffer.from(enteredClub, 'utf8'));
});

test('backup round trips preserve decomposed accented group names exactly', () => {
  const enteredGroupName = 'Gruppe A\u0308';
  const baseTournament = populatedTournament();
  const tournament = {
    ...baseTournament,
    groups: baseTournament.groups.map((group) =>
      group.id === 'g1' ? { ...group, name: enteredGroupName } : group,
    ),
  };
  let importedTournament: Tournament | undefined;

  const result = importTournamentBackup(
    backupFor(tournament),
    blankTournament('2026-11-14'),
    (imported) => {
      importedTournament = imported;
    },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  const importedGroupName = importedTournament?.groups.find((group) => group.id === 'g1')?.name;
  assert.equal(importedGroupName, enteredGroupName);
  assert.deepEqual(Buffer.from(importedGroupName ?? '', 'utf8'), Buffer.from(enteredGroupName, 'utf8'));
});

test('setup backups keep pairs whose group assignment has not started', () => {
  const tournament = populatedTournament();
  const setupTournament: Tournament = {
    ...tournament,
    phase: 'setup',
    groups: [],
    matches: [],
    qualifiedIds: [],
    players: tournament.players.map((player) => ({ ...player, groupId: '' })),
    pairs: tournament.pairs.map((pair) => ({ ...pair, groupId: '' })),
  };

  const parsed = parseTournamentBackup(backupFor(setupTournament));

  assert.deepEqual(parsed, { success: true, tournament: setupTournament });
});

test('multi-group backups preserve knockout pairings and accented names', () => {
  const tournament = multiGroupKnockoutTournament();
  const parsed = parseTournamentBackup(backupFor(tournament));

  assert.deepEqual(parsed, { success: true, tournament });
  if (!parsed.success) return;
  assert.deepEqual(parseTournamentBackup(backupFor(parsed.tournament)), parsed);
  assert.equal(parsed.tournament.players.find((player) => player.id === 'm1')?.name, 'Jürgen');
  assert.deepEqual(parsed.tournament.matches[2].side1, ['m1', 'w4']);
  assert.equal(parsed.tournament.matches[2].stage, 'knockout');
});

test('export and import preserve player and pair assignments across groups', () => {
  const tournament = multiGroupKnockoutTournament();
  let importedTournament: Tournament | undefined;

  const result = importTournamentBackup(
    backupFor(tournament),
    blankTournament('2026-11-14'),
    (imported) => {
      importedTournament = imported;
    },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.ok(importedTournament);
  assert.deepEqual(
    importedTournament.players.map(({ id, groupId }) => [id, groupId]),
    [
      ['m1', 'g1'],
      ['w1', 'g1'],
      ['m2', 'g1'],
      ['w2', 'g1'],
      ['m3', 'g2'],
      ['w3', 'g2'],
      ['m4', 'g2'],
      ['w4', 'g2'],
    ],
  );
  assert.deepEqual(
    importedTournament.pairs.map(({ id, menPlayerId, womenPlayerId, groupId }) => [
      id,
      menPlayerId,
      womenPlayerId,
      groupId,
    ]),
    [
      ['pair-1', 'm1', 'w1', 'g1'],
      ['pair-2', 'm2', 'w2', 'g1'],
      ['pair-3', 'm3', 'w3', 'g2'],
      ['pair-4', 'm4', 'w4', 'g2'],
    ],
  );
});

test('group-stage matches stay with their groups and sides after import', () => {
  const tournament = multiGroupKnockoutTournament();
  const reorderedBackupTournament = {
    ...tournament,
    groups: [...tournament.groups].reverse(),
  };
  const importedFromCallback: Tournament[] = [];

  const result = importTournamentBackup(
    backupFor(reorderedBackupTournament),
    blankTournament('2026-11-14'),
    (imported) => importedFromCallback.push(imported),
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.equal(importedFromCallback.length, 1);
  assert.deepEqual(
    importedFromCallback[0].groups.map(({ id }) => id),
    ['g2', 'g1'],
    'the valid backup should list its groups in a different order',
  );
  assert.deepEqual(
    importedFromCallback[0].matches
      .filter((match) => match.stage === 'group')
      .map(({ id, groupId, side1, side2 }) => ({ id, groupId, side1, side2 })),
    [
      { id: 'group-g1', groupId: 'g1', side1: ['m1', 'w1'], side2: ['m2', 'w2'] },
      { id: 'group-g2', groupId: 'g2', side1: ['m3', 'w3'], side2: ['m4', 'w4'] },
    ],
  );
});

test('completed group results keep their group, sides, score, winner, and table after import', () => {
  const tournament = multiGroupKnockoutTournament();
  const completedGroupMatch: Tournament['matches'][number] = {
    ...tournament.matches[0],
    status: 'completed',
    sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }],
    winnerSide: 1,
    tableNumber: 3,
  };
  const backupTournament: Tournament = {
    ...tournament,
    groups: [...tournament.groups].reverse(),
    matches: [completedGroupMatch, ...tournament.matches.slice(1)],
  };
  const importedFromCallback: Tournament[] = [];

  const result = importTournamentBackup(
    backupFor(backupTournament),
    blankTournament('2026-11-14'),
    (imported) => importedFromCallback.push(imported),
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.equal(importedFromCallback.length, 1);
  const importedMatch = importedFromCallback[0].matches.find(({ id }) => id === completedGroupMatch.id);
  assert.ok(importedMatch);
  assert.deepEqual(
    {
      groupId: importedMatch.groupId,
      side1: importedMatch.side1,
      side2: importedMatch.side2,
      status: importedMatch.status,
      sets: importedMatch.sets,
      winnerSide: importedMatch.winnerSide,
      tableNumber: importedMatch.tableNumber,
    },
    {
      groupId: completedGroupMatch.groupId,
      side1: completedGroupMatch.side1,
      side2: completedGroupMatch.side2,
      status: completedGroupMatch.status,
      sets: completedGroupMatch.sets,
      winnerSide: completedGroupMatch.winnerSide,
      tableNumber: completedGroupMatch.tableNumber,
    },
  );
});

test('knockout matches without a group import and retain all match data', () => {
  const tournament = multiGroupKnockoutTournament();
  const knockoutMatch = tournament.matches[2];
  const importedFromCallback: Tournament[] = [];
  const result = importTournamentBackup(
    backupFor(tournament),
    blankTournament('2026-11-14'),
    (imported) => importedFromCallback.push(imported),
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.equal(importedFromCallback.length, 1);
  assert.deepEqual(importedFromCallback[0].matches[2], knockoutMatch);
  assert.equal(importedFromCallback[0].matches[2].groupId, null);
  assert.deepEqual(importedFromCallback[0].matches, tournament.matches);
});

test('completed knockout results import with their scores, winner, and match flags', () => {
  const baseTournament = multiGroupKnockoutTournament();
  const knockoutMatch: Tournament['matches'][number] = {
    ...baseTournament.matches[2],
    status: 'completed',
    sets: [
      { p1: 11, p2: 8 },
      { p1: 9, p2: 11 },
      { p1: 11, p2: 7 },
    ],
    winnerSide: 1,
    isBye: false,
    isThirdPlace: true,
  };
  const tournament: Tournament = {
    ...baseTournament,
    matches: [...baseTournament.matches.slice(0, 2), knockoutMatch],
  };
  const importedFromCallback: Tournament[] = [];
  const result = importTournamentBackup(
    backupFor(tournament),
    blankTournament('2026-11-14'),
    (imported) => importedFromCallback.push(imported),
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.equal(importedFromCallback.length, 1);
  const importedMatch = importedFromCallback[0].matches[2];
  assert.deepEqual(importedMatch, knockoutMatch);
  assert.equal(importedMatch.stage, 'knockout');
  assert.equal(importedMatch.groupId, null);
  assert.deepEqual(importedMatch.side1, ['m1', 'w4']);
  assert.deepEqual(importedMatch.side2, ['m3', 'w2']);
  assert.deepEqual(importedMatch.sets, knockoutMatch.sets);
  assert.equal(importedMatch.winnerSide, 1);
  assert.equal(importedMatch.isBye, false);
  assert.equal(importedMatch.isThirdPlace, true);
});

test('supported older version-one backups may omit newer optional match flags', () => {
  const currentTournament = populatedTournament();
  const tournament: Tournament = {
    ...currentTournament,
    matches: [
      ...currentTournament.matches,
      {
        id: 'legacy-bye',
        stage: 'knockout',
        round: 1,
        groupId: null,
        side1: ['m1', 'w1'],
        side2: null,
        status: 'completed',
        sets: [],
        winnerSide: 1,
        tableNumber: null,
      },
    ],
  };
  const currentBackup = createTournamentBackup(tournament, exportedAt);
  const olderBackup = {
    ...currentBackup,
    tournament: {
      ...currentBackup.tournament,
      legacyParticipantNames: undefined,
      matches: currentBackup.tournament.matches.map(({ isBye: _isBye, isThirdPlace: _isThirdPlace, ...match }) => match),
    },
  };

  const expectedTournament = {
    ...tournament,
    matches: tournament.matches.map((match) =>
      match.id === 'legacy-bye' ? { ...match, isBye: true } : match,
    ),
  };
  assert.deepEqual(parseTournamentBackup(JSON.stringify(olderBackup)), {
    success: true,
    tournament: expectedTournament,
  });
});

test('older version-one backup imports preserve multiple custom accented group names and IDs', () => {
  const tournament = multiGroupKnockoutTournament();
  tournament.groups = [
    { id: 'g1', name: 'Äußere Gruppe' },
    { id: 'g2', name: 'Französische Équipe' },
  ];
  const currentBackup = createTournamentBackup(tournament, exportedAt);
  const olderBackup = {
    ...currentBackup,
    tournament: {
      ...currentBackup.tournament,
      legacyParticipantNames: undefined,
      matches: currentBackup.tournament.matches.map(
        ({ isBye: _isBye, isThirdPlace: _isThirdPlace, ...match }) => match,
      ),
    },
  };
  let imported: Tournament | undefined;

  const result = importTournamentBackup(
    JSON.stringify(olderBackup),
    blankTournament('2026-11-14'),
    (replacement) => { imported = replacement; },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.deepEqual(
    imported?.groups.map(({ id, name }) => ({ id, name })),
    [
      { id: 'g1', name: 'Äußere Gruppe' },
      { id: 'g2', name: 'Französische Équipe' },
    ],
  );
});

test('consistent pending and completed matches remain importable', () => {
  const tournament = populatedTournament();
  tournament.matches = [
    tournament.matches[0],
    {
      ...tournament.matches[0],
      id: 'match-2',
      round: 2,
      status: 'pending',
      sets: [],
      winnerSide: null,
    },
    {
      ...tournament.matches[0],
      id: 'match-3',
      round: 3,
      status: 'in_progress',
      sets: [],
      winnerSide: null,
    },
    {
      ...tournament.matches[0],
      id: 'bye',
      round: 4,
      side2: null,
      status: 'completed',
      sets: [],
      winnerSide: 1,
      isBye: true,
      tableNumber: null,
    },
  ];

  assert.equal(parseTournamentBackup(backupFor(tournament)).success, true);
});

test('contradictory completed match results are rejected', async (t) => {
  const tournament = populatedTournament();
  const invalidMatches = [
    {
      name: 'winner disagrees with set results',
      expectedIssue: 'Der eingetragene Sieger stimmt nicht mit den Satzergebnissen überein.',
      match: { ...tournament.matches[0], winnerSide: 2 as const },
    },
    {
      name: 'set is tied',
      expectedIssue: 'Mindestens ein Satz hat ein ungültiges Ergebnis.',
      match: { ...tournament.matches[0], sets: [{ p1: 11, p2: 11 }] },
    },
    {
      name: 'set has an invalid score',
      expectedIssue: 'Mindestens ein Satz hat ein ungültiges Ergebnis.',
      match: { ...tournament.matches[0], sets: [{ p1: 10, p2: 9 }] },
    },
    {
      name: 'match was not decided',
      expectedIssue: 'Die Satzergebnisse entscheiden das Spiel noch nicht.',
      match: {
        ...tournament.matches[0],
        sets: [{ p1: 11, p2: 7 }],
      },
    },
    {
      name: 'sets continue after the winner was decided',
      expectedIssue: 'Nach dem feststehenden Spielentscheid wurden weitere Sätze eingetragen.',
      match: {
        ...tournament.matches[0],
        sets: [
          { p1: 11, p2: 7 },
          { p1: 11, p2: 8 },
          { p1: 11, p2: 9 },
        ],
      },
    },
  ];

  for (const { name, expectedIssue, match } of invalidMatches) {
    await t.test(name, () => {
      const result = parseTournamentBackup(backupFor({ ...tournament, matches: [match] }));
      assert.equal(result.success, false);
      if (!result.success) {
        assert.match(result.message, /Spiel „match-1“ \(Feld 1, Runde 1, Tisch 2\)/);
        assert.ok(result.message.includes(expectedIssue), result.message);
      }
    });
  }
});

test('inconsistent match errors name both teams from the backup roster', () => {
  const tournament = populatedTournament();
  const backupTournament = {
    ...tournament,
    players: tournament.players.map((player) => ({
      ...player,
      name: `Backup ${player.name}`,
    })),
    matches: [{ ...tournament.matches[0], winnerSide: 2 as const }],
  };

  const result = parseTournamentBackup(backupFor(backupTournament));

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spiel „match-1“ \(Feld 1, Runde 1, Tisch 2\)/);
    assert.ok(result.message.includes('zwischen Backup Mia + Backup Max und Backup Wanda + Backup Moritz'));
    assert.ok(result.message.includes('Der eingetragene Sieger stimmt nicht mit den Satzergebnissen überein.'));
  }
});

test('inconsistent knockout errors name both teams from the backup roster', () => {
  const tournament = multiGroupKnockoutTournament();
  const backupTournament = {
    ...tournament,
    players: tournament.players.map((player) => ({
      ...player,
      name: `Backup ${player.name}`,
    })),
    matches: [{
      ...tournament.matches[2],
      status: 'completed' as const,
      sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }],
      winnerSide: 2 as const,
    }],
  };

  const result = parseTournamentBackup(backupFor(backupTournament));

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spiel „knockout-final“ \(KO-Runde, Runde 1, Tisch 1\)/);
    assert.ok(result.message.includes(
      'zwischen Backup Élodie + Backup Jürgen und Backup Chloë + Backup Søren',
    ));
    assert.ok(result.message.includes('Der eingetragene Sieger stimmt nicht mit den Satzergebnissen überein.'));
  }
});

test('invalid knockout pair errors identify the affected side and its players', async (t) => {
  const tournament = multiGroupKnockoutTournament();
  const knockoutMatch = tournament.matches[2];
  const invalidSides = [
    { sideNumber: 1, side: ['m1', 'm2'], players: 'Jürgen + François' },
    { sideNumber: 2, side: ['m3', 'm4'], players: 'Søren + Łukasz' },
  ] as const;

  for (const { sideNumber, side, players } of invalidSides) {
    await t.test(`side ${sideNumber}`, () => {
      const invalidMatch = {
        ...knockoutMatch,
        ...(sideNumber === 1 ? { side1: [...side] } : { side2: [...side] }),
      };
      const result = parseTournamentBackup(backupFor({
        ...tournament,
        matches: [...tournament.matches.slice(0, 2), invalidMatch],
      }));

      assert.equal(result.success, false);
      if (!result.success) {
        assert.match(result.message, /Spiel „knockout-final“ \(KO-Runde, Runde 1, Tisch 1\)/);
        assert.ok(result.message.includes(`Seite ${sideNumber} (${players})`), result.message);
        assert.match(result.message, /kein gültiges Mixed-Paar/);
      }
    });
  }
});

test('invalid knockout pair errors identify both malformed sides in one match', () => {
  const tournament = multiGroupKnockoutTournament();
  const invalidMatch = {
    ...tournament.matches[2],
    side1: ['m1', 'm2'] as [string, string],
    side2: ['m3', 'm4'] as [string, string],
  };
  const result = parseTournamentBackup(backupFor({
    ...tournament,
    matches: [...tournament.matches.slice(0, 2), invalidMatch],
  }));

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spiel „knockout-final“ \(KO-Runde, Runde 1, Tisch 1\)/);
    assert.ok(result.message.includes('Seite 1 (Jürgen + François) ist kein gültiges Mixed-Paar'), result.message);
    assert.ok(result.message.includes('Seite 2 (Søren + Łukasz) ist kein gültiges Mixed-Paar'), result.message);
  }
});

test('a bye with an invalid knockout pair identifies its match, round, side, and players', () => {
  const tournament = multiGroupKnockoutTournament();
  const invalidBye = {
    ...tournament.matches[2],
    id: 'knockout-bye',
    round: 2,
    side1: ['m1', 'm2'] as [string, string],
    side2: null,
    isBye: true,
  };
  const result = parseTournamentBackup(backupFor({
    ...tournament,
    matches: [...tournament.matches.slice(0, 2), invalidBye],
  }));

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spiel „knockout-bye“ \(KO-Runde, Runde 2/);
    assert.ok(result.message.includes('Seite 1 (Jürgen + François) ist kein gültiges Mixed-Paar'), result.message);
  }
});

test('inconsistent match errors identify players with blank backup names by ID', () => {
  const tournament = populatedTournament();
  const backupTournament = {
    ...tournament,
    players: tournament.players.map((player) => ({
      ...player,
      name: player.id === 'm1' ? '' : `Backup ${player.name}`,
    })),
    matches: [{ ...tournament.matches[0], winnerSide: 2 as const }],
  };

  const result = parseTournamentBackup(backupFor(backupTournament));

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spiel „match-1“ \(Feld 1, Runde 1, Tisch 2\)/);
    assert.ok(result.message.includes('zwischen Backup Mia + m1 und Backup Wanda + Backup Moritz'));
    assert.ok(result.message.includes('Der eingetragene Sieger stimmt nicht mit den Satzergebnissen überein.'));
  }
});

test('invalid JSON, format names, and versions are rejected', () => {
  const validBackup = createTournamentBackup(blankTournament('2026-11-14'), exportedAt);

  assert.equal(parseTournamentBackup('{').success, false);
  const invalidFormat = parseTournamentBackup(JSON.stringify({ ...validBackup, format: 'other-backup' }));
  assert.equal(invalidFormat.success, false);
  if (!invalidFormat.success) assert.match(invalidFormat.message, /Sicherungsformat/);

  const unsupportedVersion = parseTournamentBackup(JSON.stringify({ ...validBackup, version: 2 }));
  assert.equal(unsupportedVersion.success, false);
  if (!unsupportedVersion.success) assert.match(unsupportedVersion.message, /Version/);

  assert.equal(
    parseTournamentBackup(JSON.stringify({ ...validBackup, tournament: undefined })).success,
    false,
  );
});

test('schema validation errors identify malformed tournament and match fields', () => {
  const tournament = populatedTournament();
  const invalidPlayer = {
    ...tournament.players[0],
    category: 'mixed' as 'men',
  };
  const invalidPlayerBackup = parseTournamentBackup(JSON.stringify({
    ...createTournamentBackup(tournament, exportedAt),
    tournament: { ...tournament, players: [invalidPlayer, ...tournament.players.slice(1)] },
  }));
  assert.equal(invalidPlayerBackup.success, false);
  if (!invalidPlayerBackup.success) {
    assert.match(invalidPlayerBackup.message, /Turnier → Spieler \(Eintrag 1\) → Kategorie/);
  }

  const invalidMatch = {
    ...tournament.matches[0],
    sets: [{ p1: 'elf', p2: 7 }],
  };
  const invalidMatchBackup = parseTournamentBackup(JSON.stringify({
    ...createTournamentBackup(tournament, exportedAt),
    tournament: { ...tournament, matches: [invalidMatch] },
  }));
  assert.equal(invalidMatchBackup.success, false);
  if (!invalidMatchBackup.success) {
    assert.match(invalidMatchBackup.message, /Turnier → Spiele \(Eintrag 1\) → Sätze \(Eintrag 1\) → Punkte Team 1/);
  }
});

test('schema validation errors list every malformed field path in a readable format', () => {
  const tournament = populatedTournament();

  const invalidPairBackup = parseTournamentBackup(JSON.stringify({
    ...createTournamentBackup(tournament, exportedAt),
    tournament: {
      ...tournament,
      pairs: [{ ...tournament.pairs[0], id: '' }],
    },
  }));
  assert.equal(invalidPairBackup.success, false);
  if (!invalidPairBackup.success) {
    assert.match(invalidPairBackup.message, /Turnier → Paare \(Eintrag 1\) → ID/);
  }

  const invalidGroupBackup = parseTournamentBackup(JSON.stringify({
    ...createTournamentBackup(tournament, exportedAt),
    tournament: {
      ...tournament,
      groups: [{ ...tournament.groups[0], name: 42 as unknown as string }],
    },
  }));
  assert.equal(invalidGroupBackup.success, false);
  if (!invalidGroupBackup.success) {
    assert.match(invalidGroupBackup.message, /Turnier → Gruppen \(Eintrag 1\) → Name/);
  }

  const invalidMultipleFieldsBackup = parseTournamentBackup(JSON.stringify({
    ...createTournamentBackup(tournament, exportedAt),
    tournament: {
      ...tournament,
      players: [{
        ...tournament.players[0],
        name: 42 as unknown as string,
        category: 'mixed' as 'men',
      }],
      pairs: [{ ...tournament.pairs[0], id: '', menPlayerId: 42 as unknown as string }],
      groups: [{ ...tournament.groups[0], id: '', name: 42 as unknown as string }],
      matches: [{
        ...tournament.matches[0],
        round: 0,
        sets: [{ p1: -1, p2: 7 }],
      }],
    },
  }));
  assert.equal(invalidMultipleFieldsBackup.success, false);
  if (!invalidMultipleFieldsBackup.success) {
    const expectedPaths = [
      'Turnier → Spieler (Eintrag 1) → Name',
      'Turnier → Spieler (Eintrag 1) → Kategorie',
      'Turnier → Paare (Eintrag 1) → ID',
      'Turnier → Paare (Eintrag 1) → Herren-Spieler',
      'Turnier → Gruppen (Eintrag 1) → ID',
      'Turnier → Gruppen (Eintrag 1) → Name',
      'Turnier → Spiele (Eintrag 1) → Runde',
      'Turnier → Spiele (Eintrag 1) → Sätze (Eintrag 1) → Punkte Team 1',
    ];
    const messageLines = invalidMultipleFieldsBackup.message.split('\n');

    assert.equal(messageLines[0], 'Die Sicherung ist ungültig. Bitte prüfen Sie diese Felder:');
    assert.equal(messageLines.length, expectedPaths.length + 1);
    assert.ok(messageLines.slice(1).every((line) => line.startsWith('• ')));
    expectedPaths.forEach((path) => assert.ok(invalidMultipleFieldsBackup.message.includes(path), path));
    assert.doesNotMatch(invalidMultipleFieldsBackup.message, /weitere/);
  }
});

test('backup references to missing qualification players are rejected', () => {
  const tournament = populatedTournament();
  const invalidTournament = { ...tournament, qualifiedIds: ['missing'] };
  assert.equal(parseTournamentBackup(backupFor(invalidTournament)).success, false);
});

test('knockout participants must be qualified before a backup can replace the current tournament', async (t) => {
  const tournament = multiGroupKnockoutTournament();
  const invalidBackups = [
    {
      name: 'empty qualifier list',
      expectedIds: ['m1', 'w4', 'm3', 'w2'],
      expectedPlayers: [
        'Jürgen (Spieler-ID „m1“)',
        'Élodie (Spieler-ID „w4“)',
        'Søren (Spieler-ID „m3“)',
        'Chloë (Spieler-ID „w2“)',
      ],
      tournament: { ...tournament, qualifiedIds: [] },
    },
    {
      name: 'participant missing from qualifier list',
      expectedIds: ['m1'],
      expectedPlayers: ['Jürgen (Spieler-ID „m1“)'],
      tournament: { ...tournament, qualifiedIds: tournament.qualifiedIds.filter((id) => id !== 'm1') },
    },
  ];

  for (const { name, expectedIds, expectedPlayers, tournament: invalidTournament } of invalidBackups) {
    await t.test(name, () => {
      const currentTournament = populatedTournament();
      const currentSnapshot = structuredClone(currentTournament);
      let importCalls = 0;
      let confirmationCalls = 0;
      const raw = backupFor(invalidTournament);

      const parsed = parseTournamentBackup(raw);
      assert.equal(parsed.success, false);
      if (!parsed.success) {
        assert.match(parsed.message, /KO-Runde, Runde 1/);
        expectedIds.forEach((id) => assert.ok(parsed.message.includes(`„${id}“`), parsed.message));
        expectedPlayers.forEach((player) => assert.ok(parsed.message.includes(player), parsed.message));
      }

      const result = importTournamentBackup(
        raw,
        currentTournament,
        () => {
          importCalls += 1;
        },
        () => {
          confirmationCalls += 1;
          return true;
        },
      );

      assert.equal(result.success, false);
      assert.equal(importCalls, 0);
      assert.equal(confirmationCalls, 0);
      assert.deepEqual(currentTournament, currentSnapshot);
    });
  }
});

test('a knockout bye rejects an unqualified player before replacement confirmation', () => {
  const tournament = multiGroupKnockoutTournament();
  const knockoutMatch = tournament.matches.find((match) => match.stage === 'knockout')!;
  const invalidTournament = {
    ...tournament,
    qualifiedIds: tournament.qualifiedIds.filter((id) => id !== 'w1'),
    matches: [
      ...tournament.matches.filter((match) => match.stage !== 'knockout'),
      {
        ...knockoutMatch,
        id: 'knockout-bye',
        side1: ['m1', 'w1'] as [string, string],
        side2: null,
        status: 'completed' as const,
        sets: [],
        winnerSide: 1 as const,
        isBye: true,
      },
    ],
  };
  const currentTournament = populatedTournament();
  const unchanged = structuredClone(currentTournament);
  let importCalls = 0;
  let confirmationCalls = 0;
  const raw = backupFor(invalidTournament);

  const parsed = parseTournamentBackup(raw);
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    assert.match(parsed.message, /nicht qualifizierte Spieler/);
    assert.match(parsed.message, /Spieler-ID „w1“/);
  }

  const imported = importTournamentBackup(
    raw,
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.equal(imported.success, false);
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, unchanged);
});

test('a third-place knockout match rejects a player outside the qualifier list', () => {
  const tournament = multiGroupKnockoutTournament();
  tournament.players.push({ id: 'm5', name: 'Mats', category: 'men', groupId: 'g1' });
  const knockoutTemplate = tournament.matches.find((match) => match.stage === 'knockout')!;
  const semifinal = (
    id: string,
    side1: [string, string],
    side2: [string, string],
    winnerSide: 1 | 2,
  ) => ({
    ...knockoutTemplate,
    id,
    round: 1,
    side1,
    side2,
    status: 'completed' as const,
    sets: winnerSide === 1
      ? [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }]
      : [{ p1: 5, p2: 11 }, { p1: 6, p2: 11 }],
    winnerSide,
  });
  const invalidTournament = {
    ...tournament,
    matches: [
      ...tournament.matches.filter((match) => match.stage !== 'knockout'),
      semifinal('knockout-semi-1', ['m1', 'w1'], ['m2', 'w2'], 1),
      semifinal('knockout-semi-2', ['m3', 'w3'], ['m4', 'w4'], 2),
      {
        ...knockoutTemplate,
        id: 'knockout-final',
        round: 2,
        side1: ['m1', 'w1'] as [string, string],
        side2: ['m4', 'w4'] as [string, string],
      },
      {
        ...knockoutTemplate,
        id: 'knockout-third-place',
        round: 2,
        side1: ['m5', 'w3'] as [string, string],
        side2: ['m2', 'w2'] as [string, string],
        isThirdPlace: true,
      },
    ],
  };
  const result = parseTournamentBackup(backupFor(invalidTournament));

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /nicht qualifizierte Spieler/);
    assert.match(result.message, /Spieler-ID „m5“/);
  }
});

test('missing pair players identify every pair and player ID without changing the current tournament', () => {
  const tournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    pairs: [
      { ...tournament.pairs[0], menPlayerId: 'missing-men', womenPlayerId: 'missing-women' },
      { ...tournament.pairs[1], menPlayerId: 'missing-second-men' },
    ],
  };
  const currentTournament = populatedTournament();
  let displayedTournament = currentTournament;
  let importCalls = 0;
  let confirmationCalls = 0;
  const expectedMessage =
    'Die Sicherung enthält fehlende Spielerdaten: Paar „pair-1“ verweist auf fehlende Spieler-ID(s): Männer-ID „missing-men“, Frauen-ID „missing-women“; Paar „pair-2“ verweist auf fehlende Spieler-ID(s): Männer-ID „missing-second-men“.';

  const parsed = parseTournamentBackup(backupFor(invalidTournament));
  assert.deepEqual(parsed, { success: false, message: expectedMessage });

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    (importedTournament) => {
      importCalls += 1;
      displayedTournament = importedTournament;
    },
    () => {
      confirmationCalls += 1;
      return true;
    },
  );

  assert.deepEqual(result, { success: false, message: expectedMessage });
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.equal(displayedTournament, currentTournament);
  assert.deepEqual(displayedTournament, currentTournament);
});

test('missing pair player errors label the men and women slots independently', () => {
  const tournament = populatedTournament();
  const cases = [
    {
      pair: { ...tournament.pairs[0], menPlayerId: 'missing-men' },
      expected: 'Männer-ID „missing-men“',
    },
    {
      pair: { ...tournament.pairs[0], womenPlayerId: 'missing-women' },
      expected: 'Frauen-ID „missing-women“',
    },
    {
      pair: { ...tournament.pairs[0], menPlayerId: 'missing-men', womenPlayerId: 'missing-women' },
      expected: 'Männer-ID „missing-men“, Frauen-ID „missing-women“',
    },
  ];

  for (const { pair, expected } of cases) {
    const parsed = parseTournamentBackup(backupFor({ ...tournament, pairs: [pair] }));
    assert.deepEqual(parsed, {
      success: false,
      message: `Die Sicherung enthält fehlende Spielerdaten: Paar „pair-1“ verweist auf fehlende Spieler-ID(s): ${expected}.`,
    });
  }
});

test('a missing pair member can be replaced from the matching roster role and the repaired backup is revalidated', () => {
  const tournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    pairs: tournament.pairs.map((pair, index) => index === 0 ? { ...pair, womenPlayerId: 'missing-women' } : pair),
    matches: tournament.matches.map((match) => ({
      ...match,
      side1: match.side1.map((id) => id === 'w1' ? 'missing-women' : id) as [string, string],
    })),
    qualifiedIds: tournament.qualifiedIds.map((id) => id === 'w1' ? 'missing-women' : id),
  };
  const raw = backupFor(invalidTournament);

  assert.equal(parseTournamentBackup(raw).success, false);
  const preview = parseTournamentBackupForPairRepair(raw);
  assert.equal(preview.success, true);
  if (!preview.success) return;
  assert.equal(preview.missingPairPlayers.length, 1);
  assert.deepEqual(preview.missingPairPlayers[0], {
    missingPlayerId: 'missing-women',
    placeholderId: 'missing-women',
    category: 'women',
    groupId: 'g1',
    pairIds: ['pair-1'],
  });
  assert.equal(preview.tournament.players.find((player) => player.id === 'missing-women')?.category, 'women');

  const repaired = repairTournamentBackupPairPlayers(raw, { 'missing-women': 'w1' });
  assert.equal(repaired.success, true);
  if (!repaired.success) return;
  assert.deepEqual(repaired.tournament, tournament);
  assert.deepEqual(parseTournamentBackup(repaired.raw), { success: true, tournament });

  const invalidReplacement = repairTournamentBackupPairPlayers(raw, { 'missing-women': 'm2' });
  assert.deepEqual(invalidReplacement, {
    success: false,
    message: 'Wähle für die fehlende Damen-Spielperson eine Person derselben Gruppe aus.',
  });
});

test('several missing pair members can be repaired across roles and groups without losing backup data', () => {
  const tournament = multiGroupKnockoutTournament();
  const missingManId = 'missing-man-g1';
  const missingWomanId = 'missing-woman-g2';
  tournament.players = [
    ...tournament.players.filter((player) => player.id !== 'm1' && player.id !== 'w3'),
    { id: 'm5', name: 'Milo', category: 'men', groupId: 'g1' },
    { id: 'w5', name: 'Márta', category: 'women', groupId: 'g2' },
  ];
  tournament.pairs = tournament.pairs.map((pair) => ({
    ...pair,
    menPlayerId: pair.id === 'pair-1' ? missingManId : pair.menPlayerId,
    womenPlayerId: pair.id === 'pair-3' ? missingWomanId : pair.womenPlayerId,
  }));
  tournament.matches = tournament.matches.map((match) => ({
    ...match,
    side1: match.side1.map((id) => id === 'm1' ? missingManId : id === 'w3' ? missingWomanId : id) as [string, string],
  }));
  tournament.qualifiedIds = tournament.qualifiedIds.map((id) =>
    id === 'm1' ? missingManId : id === 'w3' ? missingWomanId : id,
  );
  const raw = backupFor(tournament);
  const originalBackup = JSON.parse(raw);
  const currentTournament = populatedTournament();
  const activeTournamentSnapshot = structuredClone(currentTournament);

  assert.equal(parseTournamentBackup(raw).success, false);
  const preview = parseTournamentBackupForPairRepair(raw);
  assert.equal(preview.success, true);
  if (!preview.success) return;
  assert.deepEqual(preview.missingPairPlayers.map(({ missingPlayerId, category, groupId, pairIds }) => ({
    missingPlayerId, category, groupId, pairIds,
  })), [
    { missingPlayerId: missingManId, category: 'men', groupId: 'g1', pairIds: ['pair-1'] },
    { missingPlayerId: missingWomanId, category: 'women', groupId: 'g2', pairIds: ['pair-3'] },
  ]);

  const repaired = repairTournamentBackupPairPlayers(raw, {
    [missingManId]: 'm5',
    [missingWomanId]: 'w5',
  });

  assert.equal(repaired.success, true);
  if (!repaired.success) return;
  assert.deepEqual(parseTournamentBackup(repaired.raw), {
    success: true,
    tournament: repaired.tournament,
  });
  assert.deepEqual(repaired.tournament.pairs.find(({ id }) => id === 'pair-1')?.menPlayerId, 'm5');
  assert.deepEqual(repaired.tournament.pairs.find(({ id }) => id === 'pair-3')?.womenPlayerId, 'w5');
  assert.deepEqual(repaired.tournament.matches.map(({ id, side1 }) => ({ id, side1 })), [
    { id: 'group-g1', side1: ['m5', 'w1'] },
    { id: 'group-g2', side1: ['m3', 'w5'] },
    { id: 'knockout-final', side1: ['m5', 'w4'] },
  ]);
  assert.deepEqual(repaired.tournament.qualifiedIds, ['m5', 'w1', 'm2', 'w2', 'm3', 'w5', 'm4', 'w4']);
  assert.deepEqual(repaired.tournament.players, originalBackup.tournament.players);
  assert.equal(repaired.tournament.name, originalBackup.tournament.name);
  assert.deepEqual(repaired.tournament.groups, originalBackup.tournament.groups);
  assert.deepEqual(repaired.tournament.matches.map((match) => match.sets), originalBackup.tournament.matches.map((match) => match.sets));
  assert.deepEqual(currentTournament, activeTournamentSnapshot, 'repairing a backup must not change the active tournament');
});

test('pair repair rejects a same-role replacement that makes a roster conflict', () => {
  const tournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    pairs: tournament.pairs.map((pair, index) => index === 0 ? { ...pair, womenPlayerId: 'missing-women' } : pair),
  };

  const result = repairTournamentBackupPairPlayers(
    backupFor(invalidTournament),
    { 'missing-women': 'w2' },
  );

  assert.equal(result.success, false);
  if (!result.success) assert.match(result.message, /entspricht keinem angemeldeten Paar/);
});

test('missing match players identify the match and side without changing the current tournament', async (t) => {
  const tournament = populatedTournament();
  const invalidMatches = [
    {
      name: 'side one',
      missingPlayerId: 'missing-side1',
      missingSide: 1,
      match: { ...tournament.matches[0], side1: ['missing-side1', 'w1'] as [string, string] },
    },
    {
      name: 'side two',
      missingPlayerId: 'missing-side2',
      missingSide: 2,
      match: { ...tournament.matches[0], side2: ['missing-side2', 'w2'] as [string, string] },
    },
  ];

  for (const { name, missingPlayerId, missingSide, match } of invalidMatches) {
    await t.test(name, () => {
      const currentTournament = populatedTournament();
      const invalidTournament = { ...tournament, matches: [match] };
      let displayedTournament = currentTournament;
      let importCalls = 0;
      let confirmationCalls = 0;
      const expectedMessage =
        `Die Sicherung enthält fehlende Spielerdaten: Spiel „match-1“ (Feld 1, Runde 1, Tisch 2): fehlende Spieler-ID(s) auf Seite ${missingSide}: „${missingPlayerId}“.`;

      const parsed = parseTournamentBackup(backupFor(invalidTournament));
      assert.deepEqual(parsed, { success: false, message: expectedMessage });

      const result = importTournamentBackup(
        backupFor(invalidTournament),
        currentTournament,
        (importedTournament) => {
          importCalls += 1;
          displayedTournament = importedTournament;
        },
        () => {
          confirmationCalls += 1;
          return true;
        },
      );

      assert.deepEqual(result, { success: false, message: expectedMessage });
      assert.equal(importCalls, 0);
      assert.equal(confirmationCalls, 0);
      assert.equal(displayedTournament, currentTournament);
      assert.deepEqual(displayedTournament, currentTournament);
    });
  }
});

test('backup references to missing groups are rejected without changing current tournament', async (t) => {
  const tournament = populatedTournament();
  const invalidBackups = [
    {
      name: 'player',
      expectedMessage: 'Spieler „Max“ (ID „m1“) verweist auf die nicht vorhandene Gruppe „missing“.',
      tournament: {
        ...tournament,
        players: [{ ...tournament.players[0], groupId: 'missing' }, ...tournament.players.slice(1)],
      },
    },
    {
      name: 'pair',
      expectedMessage: 'Paar „pair-1“ verweist auf die nicht vorhandene Gruppe „missing“.',
      tournament: {
        ...tournament,
        pairs: [{ ...tournament.pairs[0], groupId: 'missing' }],
      },
    },
    {
      name: 'match',
      expectedMessage: 'Spiel „match-1“ (Gruppe missing, Runde 1, Tisch 2) verweist auf eine ungültige Gruppe „missing“ für die Gruppenphase.',
      tournament: {
        ...tournament,
        matches: [{ ...tournament.matches[0], groupId: 'missing' }],
      },
    },
  ];

  for (const { name, expectedMessage, tournament: invalidTournament } of invalidBackups) {
    await t.test(name, () => {
      const currentTournament = populatedTournament();
      let displayedTournament = currentTournament;
      let importCalls = 0;
      let confirmationCalls = 0;

      const parsed = parseTournamentBackup(backupFor(invalidTournament));
      assert.deepEqual(parsed, { success: false, message: expectedMessage });

      const result = importTournamentBackup(
        backupFor(invalidTournament),
        currentTournament,
        (importedTournament) => {
          importCalls += 1;
          displayedTournament = importedTournament;
        },
        () => {
          confirmationCalls += 1;
          return true;
        },
      );

      assert.deepEqual(result, { success: false, message: expectedMessage });
      assert.equal(importCalls, 0);
      assert.equal(confirmationCalls, 0);
      assert.equal(displayedTournament, currentTournament);
      assert.deepEqual(displayedTournament, currentTournament);
    });
  }
});

test('all backup records referencing missing groups are reported without replacing the current tournament', () => {
  const tournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    players: tournament.players.map((player) => {
      if (player.id === 'm1') return { ...player, groupId: 'missing-player-a' };
      if (player.id === 'w1') return { ...player, groupId: 'missing-player-b' };
      return player;
    }),
    pairs: [{ ...tournament.pairs[0], groupId: 'missing-pair' }, ...tournament.pairs.slice(1)],
    matches: [
      { ...tournament.matches[0], groupId: 'missing-match-1' },
      { ...tournament.matches[0], id: 'match-2', groupId: 'missing-match-2' },
      ...tournament.matches.slice(1),
    ],
  };
  const raw = backupFor(invalidTournament);
  const currentTournament = populatedTournament();
  let displayedTournament = currentTournament;
  let importCalls = 0;
  const result = importTournamentBackup(
    raw,
    currentTournament,
    (replacement) => {
      importCalls += 1;
      displayedTournament = replacement;
    },
    () => true,
  );

  assert.equal(result.success, false);
  if (!result.success) {
    for (const detail of [
      'Spieler „Max“ (ID „m1“)',
      'Gruppe „missing-player-a“',
      'Spieler „Mia“ (ID „w1“)',
      'Gruppe „missing-player-b“',
      'Paar „pair-1“',
      'Gruppe „missing-pair“',
      'Spiel „match-1“',
      'Gruppe „missing-match-1“',
      'Spiel „match-2“',
      'Gruppe „missing-match-2“',
    ]) {
      assert.ok(result.message.includes(detail), `expected error to identify ${detail}`);
    }
  }
  assert.equal(importCalls, 0);
  assert.equal(displayedTournament, currentTournament);
  assert.deepEqual(displayedTournament, currentTournament);
});

test('pairs with mismatched player categories are rejected without changing current tournament', async (t) => {
  const tournament = populatedTournament();
  const invalidBackups = [
    {
      name: 'pair player roles are swapped',
      tournament: {
        ...tournament,
        pairs: [{
          ...tournament.pairs[0],
          menPlayerId: 'w1',
          womenPlayerId: 'm1',
        }],
      },
      expectedDetails: [
        'Männer-Rolle (Männer-ID „w1“) enthält Damen-Spielerin „Mia“ (Kategorie: Damen)',
        'Frauen-Rolle (Frauen-ID „m1“) enthält Herren-Spieler „Max“ (Kategorie: Herren)',
      ],
    },
    {
      name: 'men role references a woman player',
      tournament: {
        ...tournament,
        pairs: [{ ...tournament.pairs[0], menPlayerId: 'w1' }],
      },
      expectedDetails: [
        'Männer-Rolle (Männer-ID „w1“) enthält Damen-Spielerin „Mia“ (Kategorie: Damen)',
      ],
    },
    {
      name: 'women role references a man player',
      tournament: {
        ...tournament,
        pairs: [{ ...tournament.pairs[0], womenPlayerId: 'm1' }],
      },
      expectedDetails: [
        'Frauen-Rolle (Frauen-ID „m1“) enthält Herren-Spieler „Max“ (Kategorie: Herren)',
      ],
    },
  ];

  for (const { name, tournament: invalidTournament, expectedDetails } of invalidBackups) {
    await t.test(name, () => {
      const currentTournament = populatedTournament();
      let displayedTournament = currentTournament;
      let importCalls = 0;
      let confirmationCalls = 0;

      const result = importTournamentBackup(
        backupFor(invalidTournament),
        currentTournament,
        (importedTournament) => {
          importCalls += 1;
          displayedTournament = importedTournament;
        },
        () => {
          confirmationCalls += 1;
          return true;
        },
      );

      assert.equal(result.success, false);
      if (!result.success) {
        assert.match(result.message, /Paar „pair-1“ hat unpassende Spielerrollen/);
        assert.match(result.message, /Männer-ID/);
        assert.match(result.message, /Frauen-ID/);
        for (const detail of expectedDetails) {
          assert.ok(result.message.includes(detail), `expected error to include ${detail}: ${result.message}`);
        }
      }
      assert.equal(importCalls, 0);
      assert.equal(confirmationCalls, 0);
      assert.equal(displayedTournament, currentTournament);
      assert.deepEqual(displayedTournament, currentTournament);
    });
  }
});

test('one backup error lists every pair with incorrect player roles', () => {
  const tournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    pairs: [
      { ...tournament.pairs[0], menPlayerId: 'w1', womenPlayerId: 'm1' },
      { ...tournament.pairs[1], menPlayerId: 'w2', womenPlayerId: 'm2' },
    ],
  };
  const currentTournament = populatedTournament();
  const unchanged = structuredClone(currentTournament);
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    for (const detail of [
      'Paar „pair-1“',
      'Paar „pair-2“',
      'Männer-ID „w1“',
      'Frauen-ID „m1“',
      'Männer-ID „w2“',
      'Frauen-ID „m2“',
      'Männer-Rolle (Männer-ID „w1“) enthält Damen-Spielerin „Mia“ (Kategorie: Damen)',
      'Frauen-Rolle (Frauen-ID „m1“) enthält Herren-Spieler „Max“ (Kategorie: Herren)',
      'Männer-Rolle (Männer-ID „w2“) enthält Damen-Spielerin „Wanda“ (Kategorie: Damen)',
      'Frauen-Rolle (Frauen-ID „m2“) enthält Herren-Spieler „Moritz“ (Kategorie: Herren)',
    ]) {
      assert.ok(result.message.includes(detail), `expected error to identify ${detail}: ${result.message}`);
    }
  }
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, unchanged);
});

test('pairs assigned to a different group than either player are rejected without changing current tournament', async (t) => {
  const tournament = populatedTournament();
  const invalidBackups = [
    {
      name: 'pair group differs from the man player group',
      mismatchedPlayer: 'Max (ID „m1“, Gruppe „Feld 1“ (ID „g1“))',
      matchingPlayerName: 'Mia',
      tournament: {
        ...tournament,
        players: tournament.players.map((player) =>
          player.id === 'w1' ? { ...player, groupId: 'g2' } : player,
        ),
        pairs: [{ ...tournament.pairs[0], groupId: 'g2' }],
        groups: [...tournament.groups, { id: 'g2', name: 'Feld 2' }],
      },
    },
    {
      name: 'pair group differs from the woman player group',
      mismatchedPlayer: 'Mia (ID „w1“, Gruppe „Feld 1“ (ID „g1“))',
      matchingPlayerName: 'Max',
      tournament: {
        ...tournament,
        players: tournament.players.map((player) =>
          player.id === 'm1' ? { ...player, groupId: 'g2' } : player,
        ),
        pairs: [{ ...tournament.pairs[0], groupId: 'g2' }],
        groups: [...tournament.groups, { id: 'g2', name: 'Feld 2' }],
      },
    },
  ];

  for (const { name, mismatchedPlayer, matchingPlayerName, tournament: invalidTournament } of invalidBackups) {
    await t.test(name, () => {
      const currentTournament = populatedTournament();
      let displayedTournament = currentTournament;
      let importCalls = 0;
      let confirmationCalls = 0;

      const result = importTournamentBackup(
        backupFor(invalidTournament),
        currentTournament,
        (importedTournament) => {
          importCalls += 1;
          displayedTournament = importedTournament;
        },
        () => {
          confirmationCalls += 1;
          return true;
        },
      );

      assert.equal(result.success, false);
      if (!result.success) {
        assert.match(result.message, /Paar „pair-1“ \(Max \+ Mia\)/);
        assert.match(result.message, /Gruppe „Feld 2“ \(ID „g2“\)/);
        const mismatchDetails = result.message.split('aber ')[1];
        assert.ok(mismatchDetails.includes(mismatchedPlayer));
        assert.ok(!mismatchDetails.includes(matchingPlayerName));
      }
      assert.equal(importCalls, 0);
      assert.equal(confirmationCalls, 0);
      assert.equal(displayedTournament, currentTournament);
      assert.deepEqual(displayedTournament, currentTournament);
    });
  }
});

test('all pairs with mismatched player groups are reported without changing current tournament', () => {
  const tournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    pairs: tournament.pairs.map((pair) => ({ ...pair, groupId: 'g2' })),
    groups: [...tournament.groups, { id: 'g2', name: 'Feld 2' }],
  };
  const expectedMessage = 'Paare mit abweichender Gruppenzuordnung: Paar „pair-1“ (Max + Mia) ist der Gruppe „Feld 2“ (ID „g2“) zugeordnet, aber seine Spieler Max (ID „m1“, Gruppe „Feld 1“ (ID „g1“)) und Mia (ID „w1“, Gruppe „Feld 1“ (ID „g1“)); Paar „pair-2“ (Moritz + Wanda) ist der Gruppe „Feld 2“ (ID „g2“) zugeordnet, aber seine Spieler Moritz (ID „m2“, Gruppe „Feld 1“ (ID „g1“)) und Wanda (ID „w2“, Gruppe „Feld 1“ (ID „g1“)).';
  const currentTournament = populatedTournament();
  let displayedTournament = currentTournament;
  let importCalls = 0;
  let confirmationCalls = 0;

  assert.deepEqual(parseTournamentBackup(backupFor(invalidTournament)), {
    success: false,
    message: expectedMessage,
  });

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    (importedTournament) => {
      importCalls += 1;
      displayedTournament = importedTournament;
    },
    () => {
      confirmationCalls += 1;
      return true;
    },
  );

  assert.deepEqual(result, { success: false, message: expectedMessage });
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.equal(displayedTournament, currentTournament);
  assert.deepEqual(displayedTournament, currentTournament);
});

test('group mismatch errors fall back to the group ID when its name is blank', () => {
  const tournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    players: tournament.players.map((player) =>
      player.id === 'w1' ? { ...player, groupId: 'g2' } : player,
    ),
    pairs: [{ ...tournament.pairs[0], groupId: 'g2' }],
    groups: [
      tournament.groups[0],
      { id: 'g2', name: '' },
    ],
  };

  const result = parseTournamentBackup(backupFor(invalidTournament));

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Gruppe „g2“ zugeordnet/);
    assert.match(result.message, /Max \(ID „m1“, Gruppe „Feld 1“ \(ID „g1“\)\)/);
    assert.doesNotMatch(result.message, /Gruppe „Feld 2“/);
  }
});

test('players assigned to multiple pairs are rejected without changing current tournament', async (t) => {
  const tournament = populatedTournament();
  const manConflictPartner: Tournament['players'][number] = {
    id: 'w3',
    name: 'Wiebke',
    category: 'women',
    groupId: 'g1',
  };
  const womanConflictPartner: Tournament['players'][number] = {
    id: 'm3',
    name: 'Markus',
    category: 'men',
    groupId: 'g1',
  };
  const invalidBackups = [
    {
      name: 'a man is assigned to two pairs',
      expectedMessage: 'Spieler ist mehreren Paaren zugeordnet: Max (Spieler-ID „m1“) in Paar „pair-1“ (Max + Mia; Männer-Rolle) und Paar „pair-3“ (Max + Wiebke; Männer-Rolle).',
      extraPlayers: [manConflictPartner],
      pairs: [...tournament.pairs, { id: 'pair-3', menPlayerId: 'm1', womenPlayerId: 'w3', groupId: 'g1' }],
    },
    {
      name: 'a woman is assigned to two pairs',
      expectedMessage: 'Spieler ist mehreren Paaren zugeordnet: Mia (Spieler-ID „w1“) in Paar „pair-1“ (Max + Mia; Frauen-Rolle) und Paar „pair-3“ (Markus + Mia; Frauen-Rolle).',
      extraPlayers: [womanConflictPartner],
      pairs: [...tournament.pairs, { id: 'pair-3', menPlayerId: 'm3', womenPlayerId: 'w1', groupId: 'g1' }],
    },
    {
      name: 'a player with a blank backup name is identified by ID in both conflicting pairs',
      expectedMessage: 'Spieler ist mehreren Paaren zugeordnet: m1 (Spieler-ID „m1“) in Paar „pair-1“ (m1 + Mia; Männer-Rolle) und Paar „pair-3“ (m1 + Wiebke; Männer-Rolle).',
      extraPlayers: [manConflictPartner],
      playerNameOverrides: { m1: '' },
      pairs: [...tournament.pairs, { id: 'pair-3', menPlayerId: 'm1', womenPlayerId: 'w3', groupId: 'g1' }],
    },
    {
      name: 'a player with a whitespace-only backup name is identified by ID in both conflicting pairs',
      expectedMessage: 'Spieler ist mehreren Paaren zugeordnet: m1 (Spieler-ID „m1“) in Paar „pair-1“ (m1 + Mia; Männer-Rolle) und Paar „pair-3“ (m1 + Wiebke; Männer-Rolle).',
      extraPlayers: [manConflictPartner],
      playerNameOverrides: { m1: '   ' },
      pairs: [...tournament.pairs, { id: 'pair-3', menPlayerId: 'm1', womenPlayerId: 'w3', groupId: 'g1' }],
    },
    {
      name: 'distinct conflicting players with the same name are identified separately in every pair',
      expectedMessage: 'Spieler ist mehreren Paaren zugeordnet: Max (Spieler-ID „m1“) in Paar „pair-1“ (Max (Spieler-ID „m1“) + Mia; Männer-Rolle) und Paar „pair-3“ (Max (Spieler-ID „m1“) + Wiebke; Männer-Rolle); Max (Spieler-ID „m2“) in Paar „pair-2“ (Max (Spieler-ID „m2“) + Wanda; Männer-Rolle) und Paar „pair-4“ (Max (Spieler-ID „m2“) + Wilma; Männer-Rolle).',
      extraPlayers: [
        manConflictPartner,
        { id: 'w4', name: 'Wilma', category: 'women', groupId: 'g1' },
      ],
      playerNameOverrides: { m2: 'Max' },
      pairs: [
        ...tournament.pairs,
        { id: 'pair-3', menPlayerId: 'm1', womenPlayerId: 'w3', groupId: 'g1' },
        { id: 'pair-4', menPlayerId: 'm2', womenPlayerId: 'w4', groupId: 'g1' },
      ],
    },
    {
      name: 'a player assigned to three pairs is reported with every partner',
      expectedMessage: 'Spieler ist mehreren Paaren zugeordnet: Max (Spieler-ID „m1“) in Paar „pair-1“ (Max + Mia; Männer-Rolle) und Paar „pair-3“ (Max + Wiebke; Männer-Rolle) und Paar „pair-4“ (Max + Wilma; Männer-Rolle).',
      extraPlayers: [
        manConflictPartner,
        { id: 'w4', name: 'Wilma', category: 'women', groupId: 'g1' },
      ],
      pairs: [
        ...tournament.pairs,
        { id: 'pair-3', menPlayerId: 'm1', womenPlayerId: 'w3', groupId: 'g1' },
        { id: 'pair-4', menPlayerId: 'm1', womenPlayerId: 'w4', groupId: 'g1' },
      ],
    },
    {
      name: 'every independently repeated player and pair is reported',
      expectedMessage: 'Spieler ist mehreren Paaren zugeordnet: Max (Spieler-ID „m1“) in Paar „pair-1“ (Max + Mia; Männer-Rolle) und Paar „pair-3“ (Max + Wiebke; Männer-Rolle); Wanda (Spieler-ID „w2“) in Paar „pair-2“ (Moritz + Wanda; Frauen-Rolle) und Paar „pair-4“ (Markus + Wanda; Frauen-Rolle).',
      extraPlayers: [manConflictPartner, womanConflictPartner],
      pairs: [
        ...tournament.pairs,
        { id: 'pair-3', menPlayerId: 'm1', womenPlayerId: 'w3', groupId: 'g1' },
        { id: 'pair-4', menPlayerId: 'm3', womenPlayerId: 'w2', groupId: 'g1' },
      ],
    },
  ];

  for (const { name, expectedMessage, extraPlayers, pairs, playerNameOverrides } of invalidBackups) {
    await t.test(name, () => {
      const currentTournament = populatedTournament();
      const players = tournament.players.map((player) => ({
        ...player,
        name: playerNameOverrides?.[player.id] ?? player.name,
      }));
      const invalidTournament = { ...tournament, players: [...players, ...extraPlayers], pairs };
      let displayedTournament = currentTournament;
      let importCalls = 0;
      let confirmationCalls = 0;

      const result = importTournamentBackup(
        backupFor(invalidTournament),
        currentTournament,
        (importedTournament) => {
          importCalls += 1;
          displayedTournament = importedTournament;
        },
        () => {
          confirmationCalls += 1;
          return true;
        },
      );

      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.message, expectedMessage);
      }
      assert.equal(importCalls, 0);
      assert.equal(confirmationCalls, 0);
      assert.equal(displayedTournament, currentTournament);
      assert.deepEqual(displayedTournament, currentTournament);
    });
  }
});

test('backup with duplicate player IDs is rejected without changing current tournament', () => {
  const currentTournament = populatedTournament();
  const importedTournament = populatedTournament();
  const invalidTournament = {
    ...importedTournament,
    players: [
      ...importedTournament.players.slice(0, 1),
      { ...importedTournament.players[1], id: 'm1' },
      ...importedTournament.players.slice(2),
    ],
  };
  let displayedTournament = currentTournament;
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    (tournament) => {
      importCalls += 1;
      displayedTournament = tournament;
    },
    () => {
      confirmationCalls += 1;
      return true;
    },
  );

  assert.deepEqual(result, {
    success: false,
    message: 'Die Sicherung enthält doppelte IDs:\n• Spieler-ID „m1“ (Eintrag 1: Max · Herren · „Feld 1“ (ID „g1“); Eintrag 2: Mia · Damen · „Feld 1“ (ID „g1“)).',
  });
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.equal(displayedTournament, currentTournament);
  assert.deepEqual(displayedTournament, currentTournament);
});

test('matches with repeated player IDs are rejected without changing current tournament', async (t) => {
  const tournament = populatedTournament();
  const invalidMatches = [
    {
      name: 'the same player appears twice on side one',
      match: { ...tournament.matches[0], side1: ['m1', 'm1'] as [string, string] },
    },
    {
      name: 'the same player appears twice on side two',
      match: { ...tournament.matches[0], side2: ['m2', 'm2'] as [string, string] },
    },
    {
      name: 'the same player appears on both sides',
      match: { ...tournament.matches[0], side2: ['m1', 'w2'] as [string, string] },
    },
    {
      name: 'a bye repeats a player on side one',
      match: {
        ...tournament.matches[0],
        side1: ['m1', 'm1'] as [string, string],
        side2: null,
        isBye: true,
        sets: [],
        winnerSide: null,
        tableNumber: null,
      },
    },
  ];

  for (const { name, match } of invalidMatches) {
    await t.test(name, () => {
      const currentTournament = populatedTournament();
      const invalidTournament = { ...tournament, matches: [match] };
      let displayedTournament = currentTournament;
      let importCalls = 0;
      let confirmationCalls = 0;

      const result = importTournamentBackup(
        backupFor(invalidTournament),
        currentTournament,
        (importedTournament) => {
          importCalls += 1;
          displayedTournament = importedTournament;
        },
        () => {
          confirmationCalls += 1;
          return true;
        },
      );

      assert.equal(result.success, false);
      if (!result.success) {
        assert.match(result.message, /Spiel „match-1“/);
        assert.match(result.message, /enthält Spieler mehrfach/);
        const ids = [...match.side1, ...(match.side2 ?? [])];
        const duplicated = ids.find((id, index) => ids.indexOf(id) !== index);
        assert.ok(duplicated);
        assert.ok(result.message.includes(`„${duplicated}“`), result.message);
      }
      assert.equal(importCalls, 0);
      assert.equal(confirmationCalls, 0);
      assert.equal(displayedTournament, currentTournament);
      assert.deepEqual(displayedTournament, currentTournament);
    });
  }
});

test('all matches report missing player IDs across both sides without changing the current tournament', () => {
  const tournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    matches: [
      {
        ...tournament.matches[0],
        side1: ['missing-match-1-m1', 'missing-match-1-w1'] as [string, string],
        side2: ['missing-match-1-m2', 'missing-match-1-w2'] as [string, string],
      },
      {
        ...tournament.matches[0],
        id: 'match-2',
        round: 2,
        side1: ['missing-match-2-m1', 'missing-match-2-w1'] as [string, string],
        side2: ['missing-match-2-m2', 'missing-match-2-w2'] as [string, string],
      },
    ],
  };
  const currentTournament = populatedTournament();
  let importCalls = 0;
  let confirmationCalls = 0;
  const expectedMessage =
    'Die Sicherung enthält fehlende Spielerdaten: Spiel „match-1“ (Feld 1, Runde 1, Tisch 2): fehlende Spieler-ID(s) auf Seite 1: „missing-match-1-m1“, „missing-match-1-w1“; fehlende Spieler-ID(s) auf Seite 2: „missing-match-1-m2“, „missing-match-1-w2“; Spiel „match-2“ (Feld 1, Runde 2, Tisch 2): fehlende Spieler-ID(s) auf Seite 1: „missing-match-2-m1“, „missing-match-2-w1“; fehlende Spieler-ID(s) auf Seite 2: „missing-match-2-m2“, „missing-match-2-w2“.';

  const parsed = parseTournamentBackup(backupFor(invalidTournament));
  assert.deepEqual(parsed, { success: false, message: expectedMessage });

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.deepEqual(result, { success: false, message: expectedMessage });
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, populatedTournament());
});

test('generated schedules retain rotating partners, scores, and identities after backup import', () => {
  for (const rounds of [2, 3, 6]) {
    const tournament = populatedTournament();
    tournament.groupRounds = rounds;
    let sequence = 0;
    tournament.matches = createGroupSchedule(
      tournament, tournament.pairs, tournament.players, tournament.groups,
      () => `generated-${++sequence}`,
    );
    const originalResult = populatedTournament().matches[0];
    Object.assign(tournament.matches[0], {
      status: originalResult.status,
      sets: originalResult.sets,
      winnerSide: originalResult.winnerSide,
    });
    assert.ok(tournament.matches.some((match) => match.round > 1
      && [match.side1, match.side2].some((side) => side !== null
        && !tournament.pairs.some((pair) => side.includes(pair.menPlayerId) && side.includes(pair.womenPlayerId)))));
    const currentTournament = blankTournament('2026-11-14');
    let imported: Tournament | undefined;
    const result = importTournamentBackup(
      backupFor(tournament), currentTournament,
      (replacement) => { imported = replacement; }, () => true,
    );
    assert.deepEqual(result, { success: true, imported: true });
    assert.deepEqual(imported, tournament);
    assert.deepEqual(currentTournament, blankTournament('2026-11-14'));
  }
});

test('backup imports preserve custom accented group names and IDs', () => {
  const tournament = multiGroupKnockoutTournament();
  tournament.groups = [
    { id: 'g1', name: 'Äußere Gruppe' },
    { id: 'g2', name: 'Französische Équipe' },
  ];

  let imported: Tournament | undefined;
  const result = importTournamentBackup(
    backupFor(tournament),
    blankTournament('2026-11-14'),
    (replacement) => { imported = replacement; },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.deepEqual(
    imported?.groups.map(({ id, name }) => ({ id, name })),
    [
      { id: 'g1', name: 'Äußere Gruppe' },
      { id: 'g2', name: 'Französische Équipe' },
    ],
  );
});

test('later rounds accept mixed partners in either side order', () => {
  const tournament = populatedTournament();
  tournament.matches = [{
    ...tournament.matches[0], round: 2,
    side1: ['w2', 'm1'], side2: ['w1', 'm2'],
  }];
  const result = parseTournamentBackup(backupFor(tournament));
  assert.equal(result.success, true);
  if (result.success) assert.deepEqual(result.tournament.matches, tournament.matches);
});

test('knockout rounds accept players advanced from completed matches', () => {
  const tournament = multiGroupKnockoutTournament();
  tournament.matches = [
    {
      ...tournament.matches[2],
      id: 'knockout-semi-1',
      round: 1,
      side1: ['m1', 'w1'],
      side2: ['m2', 'w2'],
      status: 'completed',
      sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }],
      winnerSide: 1,
    },
    {
      ...tournament.matches[2],
      id: 'knockout-semi-2',
      round: 1,
      side1: ['m3', 'w3'],
      side2: ['m4', 'w4'],
      status: 'completed',
      sets: [{ p1: 5, p2: 11 }, { p1: 6, p2: 11 }],
      winnerSide: 2,
    },
    {
      ...tournament.matches[2],
      round: 2,
      side1: ['m1', 'w4'],
      side2: ['m4', 'w1'],
    },
    {
      ...tournament.matches[2],
      id: 'knockout-third-place',
      round: 2,
      side1: ['m2', 'w3'],
      side2: ['m3', 'w2'],
      isThirdPlace: true,
    },
  ];

  const result = parseTournamentBackup(backupFor(tournament));
  assert.equal(result.success, true);
  if (result.success) assert.deepEqual(result.tournament.matches, tournament.matches);
});

test('group results do not qualify players for the next knockout round', () => {
  const tournament = multiGroupKnockoutTournament();
  const groupMatches = tournament.matches.filter((match) => match.stage === 'group');
  const knockoutTemplate = tournament.matches.find((match) => match.stage === 'knockout')!;
  const groupMatchWhereKnockoutLosersWin = {
    ...groupMatches[0],
    status: 'completed' as const,
    sets: [{ p1: 5, p2: 11 }, { p1: 6, p2: 11 }],
    winnerSide: 2 as const,
  };
  const knockoutSemifinal = (
    id: string,
    side1: [string, string],
    side2: [string, string],
  ) => ({
    ...knockoutTemplate,
    id,
    round: 1,
    side1,
    side2,
    status: 'completed' as const,
    sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }],
    winnerSide: 1 as const,
  });
  const invalidTournament = {
    ...tournament,
    matches: [
      groupMatchWhereKnockoutLosersWin,
      groupMatches[1],
      { ...groupMatches[0], id: 'group-g1-round-2', round: 2 },
      { ...groupMatches[1], id: 'group-g2-round-2', round: 2 },
      knockoutSemifinal('knockout-semi-1', ['m1', 'w1'], ['m2', 'w2']),
      knockoutSemifinal('knockout-semi-2', ['m3', 'w3'], ['m4', 'w4']),
      {
        ...knockoutTemplate,
        id: 'knockout-final',
        round: 2,
        side1: ['m1', 'w1'] as [string, string],
        side2: ['m2', 'w2'] as [string, string],
      },
    ],
  };
  const currentTournament = populatedTournament();
  const unchanged = structuredClone(currentTournament);
  let importCalls = 0;
  let confirmationCalls = 0;

  assert.deepEqual(
    [...new Set(invalidTournament.matches.filter((match) => match.stage === 'group').map(({ round }) => round))],
    [1, 2],
  );
  assert.deepEqual(
    [...new Set(invalidTournament.matches.filter((match) => match.stage === 'knockout').map(({ round }) => round))],
    [1, 2],
  );

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /KO-Runde, Runde 2/);
    assert.match(result.message, /nicht aus der vorherigen KO-Runde hervorgegangen/);
    assert.match(result.message, /„m2“/);
    assert.match(result.message, /„w2“/);
  }
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, unchanged);
});

test('knockout rounds accept players advanced by a bye', () => {
  const tournament = multiGroupKnockoutTournament();
  tournament.matches = [
    {
      ...tournament.matches[2],
      id: 'knockout-bye',
      round: 1,
      side1: ['m1', 'w1'],
      side2: null,
      status: 'completed',
      sets: [],
      winnerSide: 1,
      isBye: true,
    },
    {
      ...tournament.matches[2],
      id: 'knockout-semi',
      round: 1,
      side1: ['m3', 'w3'],
      side2: ['m4', 'w4'],
      status: 'completed',
      sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }],
      winnerSide: 1,
    },
    {
      ...tournament.matches[2],
      id: 'knockout-final',
      round: 2,
      side1: ['m1', 'w3'],
      side2: ['m3', 'w1'],
    },
  ];

  const result = parseTournamentBackup(backupFor(tournament));
  assert.equal(result.success, true);
  if (result.success) assert.deepEqual(result.tournament.matches, tournament.matches);
});

test('knockout rounds reject players who did not advance before replacement confirmation', () => {
  const tournament = populatedTournament();
  const firstRound = {
    ...tournament.matches[0],
    stage: 'knockout' as const,
    groupId: null,
    status: 'completed' as const,
    sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }],
    winnerSide: 1 as const,
  };
  const invalidTournament = {
    ...tournament,
    qualifiedIds: ['m1', 'w1', 'm2', 'w2'],
    matches: [
      firstRound,
      {
        ...firstRound,
        id: 'knockout-next',
        round: 2,
        side1: ['m2', 'w2'] as [string, string],
        side2: ['m1', 'w1'] as [string, string],
        status: 'pending' as const,
        sets: [],
        winnerSide: null,
      },
    ],
  };
  const currentTournament = populatedTournament();
  const unchanged = structuredClone(currentTournament);
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spiel „knockout-next“ \(KO-Runde, Runde 2/);
    assert.match(result.message, /KO-Runde, Runde 2/);
    assert.match(result.message, /nicht aus der vorherigen KO-Runde hervorgegangen/);
    assert.match(result.message, /Moritz \(Spieler-ID „m2“\)/);
    assert.match(result.message, /Wanda \(Spieler-ID „w2“\)/);
  }
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, unchanged);
});

test('backup validation identifies non-advancing players by ID when a roster name is blank', () => {
  const tournament = populatedTournament();
  tournament.players = tournament.players.map((player) =>
    player.id === 'm2' ? { ...player, name: ' \t ' } : player,
  );
  const firstRound = {
    ...tournament.matches[0],
    stage: 'knockout' as const,
    groupId: null,
    status: 'completed' as const,
    sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }],
    winnerSide: 1 as const,
  };
  const invalidTournament = {
    ...tournament,
    qualifiedIds: ['m1', 'w1', 'm2', 'w2'],
    matches: [
      firstRound,
      {
        ...firstRound,
        id: 'knockout-next',
        round: 2,
        side1: ['m2', 'w2'] as [string, string],
        side2: ['m1', 'w1'] as [string, string],
        status: 'pending' as const,
        sets: [],
        winnerSide: null,
      },
    ],
  };

  const result = parseTournamentBackup(backupFor(invalidTournament));

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spiel „knockout-next“ \(KO-Runde, Runde 2/);
    assert.match(result.message, /nicht aus der vorherigen KO-Runde hervorgegangen/);
    assert.match(result.message, /m2 \(Spieler-ID „m2“\)/);
    assert.match(result.message, /Wanda \(Spieler-ID „w2“\)/);
  }
});

test('knockout rounds reject a missing winner before replacement confirmation', () => {
  const tournament = multiGroupKnockoutTournament();
  const template = tournament.matches.find((match) => match.stage === 'knockout')!;
  const semifinal = (id: string, side1: [string, string], side2: [string, string]) => ({
    ...template,
    id,
    round: 1,
    side1,
    side2,
    status: 'completed' as const,
    sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }],
    winnerSide: 1 as const,
  });
  const invalidTournament = {
    ...tournament,
    matches: [
      semifinal('knockout-semi-1', ['m1', 'w1'], ['m2', 'w2']),
      semifinal('knockout-semi-2', ['m3', 'w3'], ['m4', 'w4']),
      {
        ...template,
        id: 'knockout-final',
        round: 2,
        side1: ['m1', 'w1'] as [string, string],
        side2: null,
        status: 'completed' as const,
        sets: [],
        winnerSide: 1 as const,
        isBye: true,
      },
    ],
  };
  const currentTournament = populatedTournament();
  const unchanged = structuredClone(currentTournament);
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /KO-Titelrunde 2 übernimmt nicht alle Sieger/);
    assert.match(result.message, /„m3“/);
    assert.match(result.message, /„w3“/);
  }
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, unchanged);
});

test('knockout rounds reject a missing intermediate round before replacement confirmation', () => {
  const tournament = multiGroupKnockoutTournament();
  const template = tournament.matches.find((match) => match.stage === 'knockout')!;
  const semifinal = (id: string, side1: [string, string], side2: [string, string]) => ({
    ...template,
    id,
    round: 1,
    side1,
    side2,
    status: 'completed' as const,
    sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }],
    winnerSide: 1 as const,
  });
  const invalidTournament = {
    ...tournament,
    matches: [
      semifinal('knockout-semi-1', ['m1', 'w1'], ['m2', 'w2']),
      semifinal('knockout-semi-2', ['m3', 'w3'], ['m4', 'w4']),
      {
        ...template,
        id: 'knockout-final',
        round: 3,
        side1: ['m1', 'w1'] as [string, string],
        side2: ['m3', 'w3'] as [string, string],
      },
    ],
  };
  const currentTournament = populatedTournament();
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.deepEqual(result, {
    success: false,
    message: 'Die KO-Runden sind nicht lückenlos nummeriert: Auf Runde 1 folgt Runde 3.',
  });
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
});

for (const kind of ['same category', 'different group', 'unregistered players'] as const) {
  test(`later-round imports reject ${kind} without replacing current data`, () => {
    const tournament = populatedTournament();
    tournament.matches[0].round = 2;
    if (kind === 'same category') {
      tournament.matches[0].side1 = ['m1', 'm2'];
      tournament.matches[0].side2 = ['w1', 'w2'];
    } else {
      const groupId = kind === 'different group' ? 'g2' : 'g1';
      tournament.players.push(
        { id: 'm3', name: 'Herr 3', category: 'men', groupId },
        { id: 'w3', name: 'Dame 3', category: 'women', groupId },
      );
      if (kind === 'different group') {
        tournament.groups.push({ id: 'g2', name: 'Andere Gruppe' });
        tournament.pairs.push({ id: 'pair-3', menPlayerId: 'm3', womenPlayerId: 'w3', groupId });
        tournament.matches[0].side1 = ['m1', 'w3'];
      } else {
        tournament.matches[0].side1 = ['m3', 'w3'];
      }
    }
    const currentTournament = populatedTournament();
    const unchanged = structuredClone(currentTournament);
    const result = importTournamentBackup(
      backupFor(tournament), currentTournament,
      () => assert.fail('Invalid backup must not replace the tournament'),
      () => assert.fail('Invalid backup must not ask for replacement confirmation'),
    );
    assert.equal(result.success, false);
    if (!result.success) assert.match(result.message, /kein gültiges Mixed-Paar/);
    assert.deepEqual(currentTournament, unchanged);
  });
}

test('first-round group match sides must match pairs registered in that group', () => {
  const tournament = populatedTournament();
  tournament.players = tournament.players.map((player) =>
    player.id === 'm1' ? { ...player, name: '' } : player,
  );
  const currentTournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    matches: [{
      ...tournament.matches[0],
      side1: ['m1', 'w2'] as [string, string],
      side2: ['m2', 'w1'] as [string, string],
    }],
  };
  let imported: Tournament | null = null;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    (replacement) => { imported = replacement; },
    () => true,
  );

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spiel „match-1“ \(Feld 1, Runde 1, Tisch 2\)/);
    assert.match(result.message, /Seite 1/);
    assert.match(result.message, /Wanda \+ m1/);
    assert.match(result.message, /gegen Mia \+ Moritz/);
    assert.match(result.message, /angemeldeten Paar/);
  }
  assert.equal(imported, null);
  assert.deepEqual(currentTournament, populatedTournament());
});

test('one backup error lists every invalid group-match side across matches', () => {
  const tournament = multiGroupKnockoutTournament();
  const invalidTournament = {
    ...tournament,
    matches: tournament.matches.map((match) => {
      if (match.id === 'group-g1') {
        return {
          ...match,
          side1: ['m1', 'w2'] as [string, string],
          side2: ['m2', 'w1'] as [string, string],
        };
      }
      if (match.id === 'group-g2') {
        return {
          ...match,
          side1: ['m3', 'w4'] as [string, string],
          side2: ['m4', 'w3'] as [string, string],
        };
      }
      return match;
    }),
  };
  const currentTournament = populatedTournament();
  const unchanged = structuredClone(currentTournament);
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    for (const detail of [
      'Spiel „group-g1“',
      'Seite 1 (Chloë + Jürgen)',
      'Seite 2 (Zoë + François)',
      'Spiel „group-g2“',
      'Seite 1 (Élodie + Søren)',
      'Seite 2 (Máría + Łukasz)',
      'entspricht keinem angemeldeten Paar dieser Gruppe',
    ]) {
      assert.ok(result.message.includes(detail), `expected error to identify ${detail}: ${result.message}`);
    }
    assert.equal((result.message.match(/entspricht keinem angemeldeten Paar dieser Gruppe/g) ?? []).length, 4);
  }
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, unchanged);
});

test('one backup error lists every invalid later-round group side across matches', () => {
  const tournament = multiGroupKnockoutTournament();
  const groupMatch = (id: string, groupId: string, tableNumber: number, side1: [string, string], side2: [string, string]) => ({
    ...tournament.matches.find((match) => match.id === (groupId === 'g1' ? 'group-g1' : 'group-g2'))!,
    id,
    round: 2,
    side1,
    side2,
    status: 'pending' as const,
    sets: [],
    winnerSide: null,
    tableNumber,
  });
  const invalidTournament = {
    ...tournament,
    matches: [
      ...tournament.matches,
      groupMatch('group-g1-round-2', 'g1', 1, ['m1', 'w3'], ['m2', 'w4']),
      groupMatch('group-g2-round-2', 'g2', 2, ['m3', 'w1'], ['m4', 'w2']),
    ],
  };
  const currentTournament = populatedTournament();
  const unchanged = structuredClone(currentTournament);
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    for (const detail of [
      'Spiel „group-g1-round-2“',
      'Seite 1 (Máría + Jürgen)',
      'Seite 2 (Élodie + François)',
      'Spiel „group-g2-round-2“',
      'Seite 1 (Zoë + Søren)',
      'Seite 2 (Chloë + Łukasz)',
      'ist kein gültiges Mixed-Paar aus angemeldeten Spielern dieser Gruppe',
    ]) {
      assert.ok(result.message.includes(detail), `expected error to identify ${detail}: ${result.message}`);
    }
    assert.equal((result.message.match(/ist kein gültiges Mixed-Paar aus angemeldeten Spielern dieser Gruppe/g) ?? []).length, 4);
  }
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, unchanged);
});

test('group matches are rejected when the backup has no registered pairs', () => {
  const tournament = populatedTournament();
  const invalidTournament = { ...tournament, pairs: [] };
  const currentTournament = populatedTournament();
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spiel „match-1“/);
    assert.match(result.message, /Seite 1/);
    assert.match(result.message, /Mia \+ Max/);
    assert.match(result.message, /angemeldeten Paar/);
  }
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, populatedTournament());
});

test('a player cannot be scheduled in two matches in the same stage and round', () => {
  const tournament = populatedTournament();
  const currentTournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    matches: [
      tournament.matches[0],
      { ...tournament.matches[0], id: 'match-2' },
    ],
  };
  let imported = false;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { imported = true; },
    () => true,
  );

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spieler-ID „m1“/);
    assert.match(result.message, /Spiel „match-1“/);
    assert.match(result.message, /Spiel „match-2“/);
    assert.match(result.message, /Runde 1/);
  }
  assert.equal(imported, false);
  assert.deepEqual(currentTournament, populatedTournament());
});

test('a player cannot be booked in two knockout matches in the same round', () => {
  const tournament = multiGroupKnockoutTournament();
  const knockoutTemplate = tournament.matches.find((match) => match.stage === 'knockout')!;
  const invalidTournament = {
    ...tournament,
    matches: [
      ...tournament.matches.filter((match) => match.stage === 'group'),
      {
        ...knockoutTemplate,
        id: 'knockout-match-1',
        side1: ['m1', 'w1'] as [string, string],
        side2: ['m2', 'w2'] as [string, string],
      },
      {
        ...knockoutTemplate,
        id: 'knockout-match-2',
        side1: ['m1', 'w3'] as [string, string],
        side2: ['m4', 'w4'] as [string, string],
      },
    ],
  };
  const currentTournament = populatedTournament();
  const unchanged = structuredClone(currentTournament);
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    () => { importCalls += 1; },
    () => { confirmationCalls += 1; return true; },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Spieler-ID „m1“/);
    assert.match(result.message, /KO-Runde 1/);
    assert.match(result.message, /Spiel „knockout-match-1“/);
    assert.match(result.message, /Spiel „knockout-match-2“/);
  }
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(currentTournament, unchanged);
});

test('backup import allows the same player in matching group and knockout round numbers', () => {
  const tournament = multiGroupKnockoutTournament();
  const groupMatch = tournament.matches.find((match) => match.stage === 'group' && match.id === 'group-g1');
  const knockoutMatch = tournament.matches.find((match) => match.stage === 'knockout');
  assert.ok(groupMatch);
  assert.ok(knockoutMatch);
  assert.equal(groupMatch.round, knockoutMatch.round);
  assert.ok(groupMatch.side1.includes('m1'));
  assert.ok(knockoutMatch.side1.includes('m1'));

  let importedTournament: Tournament | null = null;
  const result = importTournamentBackup(
    backupFor(tournament),
    blankTournament('2026-11-14'),
    (imported) => { importedTournament = imported; },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.deepEqual(importedTournament?.matches, tournament.matches);
});

test('a player can be scheduled in matches across separate rounds', () => {
  const tournament = populatedTournament();
  const secondRoundMatch = {
    ...tournament.matches[0],
    id: 'match-2',
    round: tournament.matches[0].round + 1,
  };
  const backupTournament = {
    ...tournament,
    matches: [tournament.matches[0], secondRoundMatch],
  };
  const currentTournament = populatedTournament();
  let importedTournament: Tournament | null = null;

  const result = importTournamentBackup(
    backupFor(backupTournament),
    currentTournament,
    (imported) => { importedTournament = imported; },
    () => true,
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.deepEqual(importedTournament?.matches, backupTournament.matches);
  assert.deepEqual(currentTournament, populatedTournament());
});

test('backups with duplicate pair, group, or match IDs are rejected without changing current tournament', async (t) => {
  const tournament = populatedTournament();
  const invalidBackups = [
    {
      name: 'pair IDs',
      expectedMessage: 'Die Sicherung enthält doppelte IDs:\n• Paar-ID „pair-1“ (Eintrag 1: Mia + Max · „Feld 1“ (ID „g1“); Eintrag 3: Mia + Max · „Feld 1“ (ID „g1“)).',
      tournament: {
        ...tournament,
        pairs: [...tournament.pairs, { ...tournament.pairs[0] }],
      },
    },
    {
      name: 'group IDs',
      expectedMessage: 'Die Sicherung enthält doppelte IDs:\n• Gruppen-ID „g1“ (Eintrag 1: Feld 1; Eintrag 2: Feld 1).',
      tournament: {
        ...tournament,
        groups: [...tournament.groups, { ...tournament.groups[0] }],
      },
    },
    {
      name: 'match IDs',
      expectedMessage: 'Die Sicherung enthält doppelte IDs:\n• Spiel-ID „match-1“ (Eintrag 1: Feld 1 · Runde 1 · Tisch 2 · Mia + Max gegen Wanda + Moritz; Eintrag 2: Feld 1 · Runde 1 · Tisch 2 · Mia + Max gegen Wanda + Moritz).',
      tournament: {
        ...tournament,
        matches: [...tournament.matches, { ...tournament.matches[0] }],
      },
    },
  ];

  for (const { name, expectedMessage, tournament: invalidTournament } of invalidBackups) {
    await t.test(name, () => {
      const currentTournament = populatedTournament();
      let displayedTournament = currentTournament;
      let importCalls = 0;
      let confirmationCalls = 0;

      const result = importTournamentBackup(
        backupFor(invalidTournament),
        currentTournament,
        (importedTournament) => {
          importCalls += 1;
          displayedTournament = importedTournament;
        },
        () => {
          confirmationCalls += 1;
          return true;
        },
      );

      assert.deepEqual(result, { success: false, message: expectedMessage });
      assert.equal(importCalls, 0);
      assert.equal(confirmationCalls, 0);
      assert.equal(displayedTournament, currentTournament);
      assert.deepEqual(displayedTournament, currentTournament);
    });
  }
});

test('one backup reports every repeated ID and record type on separate lines', () => {
  const tournament = populatedTournament();
  const invalidTournament = {
    ...tournament,
    players: [...tournament.players, { ...tournament.players[1], id: 'm1' }],
    pairs: [...tournament.pairs, { ...tournament.pairs[0] }],
    groups: [...tournament.groups, { ...tournament.groups[0] }],
    matches: [...tournament.matches, { ...tournament.matches[0] }],
  };

  assert.deepEqual(parseTournamentBackup(backupFor(invalidTournament)), {
    success: false,
    message: 'Die Sicherung enthält doppelte IDs:\n• Spieler-ID „m1“ (Eintrag 1: Max · Herren · „Feld 1“ (ID „g1“); Eintrag 5: Mia · Damen · „Feld 1“ (ID „g1“))\n• Paar-ID „pair-1“ (Eintrag 1: Mia + Max · „Feld 1“ (ID „g1“); Eintrag 3: Mia + Max · „Feld 1“ (ID „g1“))\n• Gruppen-ID „g1“ (Eintrag 1: Feld 1; Eintrag 2: Feld 1)\n• Spiel-ID „match-1“ (Eintrag 1: Feld 1 · Runde 1 · Tisch 2 · Mia + Max gegen Wanda + Moritz; Eintrag 2: Feld 1 · Runde 1 · Tisch 2 · Mia + Max gegen Wanda + Moritz).',
  });
});

test('multiple duplicated IDs across record types reject import without changing current tournament', () => {
  const tournament = populatedTournament();
  const duplicateSecondMatch = { ...tournament.matches[0], id: 'match-2' };
  const invalidTournament = {
    ...tournament,
    players: [
      ...tournament.players,
      { ...tournament.players[0], id: 'm2' },
      { ...tournament.players[1], id: 'w1' },
    ],
    pairs: [
      ...tournament.pairs,
      { ...tournament.pairs[0] },
      { ...tournament.pairs[1] },
    ],
    groups: [
      ...tournament.groups,
      { ...tournament.groups[0] },
      { id: 'g2', name: 'Feld 2' },
      { id: 'g2', name: 'Feld 2' },
    ],
    matches: [
      ...tournament.matches,
      { ...tournament.matches[0] },
      duplicateSecondMatch,
      { ...duplicateSecondMatch },
    ],
  };
  const currentTournament = populatedTournament();
  let displayedTournament = currentTournament;
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    (importedTournament) => {
      importCalls += 1;
      displayedTournament = importedTournament;
    },
    () => {
      confirmationCalls += 1;
      return true;
    },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    const expectedDuplicateLabels = [
      'Spieler-ID „m2“',
      'Spieler-ID „w1“',
      'Paar-ID „pair-1“',
      'Paar-ID „pair-2“',
      'Gruppen-ID „g1“',
      'Gruppen-ID „g2“',
      'Spiel-ID „match-1“',
      'Spiel-ID „match-2“',
    ];
    const lines = result.message.split('\n');
    assert.equal(lines[0], 'Die Sicherung enthält doppelte IDs:');
    assert.equal(lines.length, expectedDuplicateLabels.length + 1);
    assert.ok(lines.slice(1).every((line) => line.startsWith('• ')));
    expectedDuplicateLabels.forEach((label) => assert.ok(result.message.includes(label), label));
  }
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.equal(displayedTournament, currentTournament);
  assert.deepEqual(displayedTournament, currentTournament);
});

test('a contradictory result is rejected without changing current tournament', () => {
  const currentTournament = populatedTournament();
  const invalidTournament = populatedTournament();
  invalidTournament.matches[0] = { ...invalidTournament.matches[0], winnerSide: 2 };
  let displayedTournament = currentTournament;
  let importCalls = 0;
  let confirmationCalls = 0;

  const result = importTournamentBackup(
    backupFor(invalidTournament),
    currentTournament,
    (tournament) => {
      importCalls += 1;
      displayedTournament = tournament;
    },
    () => {
      confirmationCalls += 1;
      return true;
    },
  );

  assert.deepEqual(result, {
    success: false,
    message: 'Die Sicherung enthält ein widersprüchliches Spielergebnis bei Spiel „match-1“ (Feld 1, Runde 1, Tisch 2) zwischen Mia + Max und Wanda + Moritz: Der eingetragene Sieger stimmt nicht mit den Satzergebnissen überein.',
  });
  assert.equal(importCalls, 0);
  assert.equal(confirmationCalls, 0);
  assert.equal(displayedTournament, currentTournament);
  assert.deepEqual(displayedTournament, currentTournament);
});

test('rejected or cancelled imports leave current tournament data untouched', () => {
  const currentTournament = populatedTournament();
  let displayedTournament = currentTournament;
  let importCalls = 0;
  let recoveryCalls = 0;
  const onImport = (tournament: Tournament) => {
    importCalls += 1;
    displayedTournament = tournament;
  };

  const invalid = importTournamentBackup(
    '{',
    displayedTournament,
    onImport,
    () => true,
    () => { recoveryCalls += 1; },
  );
  const cancelled = importTournamentBackup(
    backupFor(blankTournament('2026-11-14')),
    displayedTournament,
    onImport,
    () => false,
    () => { recoveryCalls += 1; },
  );

  assert.equal(invalid.success, false);
  assert.deepEqual(cancelled, { success: true, imported: false });
  assert.equal(importCalls, 0);
  assert.equal(recoveryCalls, 0);
  assert.equal(displayedTournament, currentTournament);
});

test('cancelling a valid replacement preserves existing recovery history', () => {
  const currentTournament = populatedTournament();
  const replacement = blankTournament('2026-11-15');
  const storage = new Map<string, string>();
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };
  assert.equal(saveTournamentRecoveryCopy(currentTournament, storageAdapter).success, true);
  const historyBeforeImport = storage.get(RECOVERY_STORAGE_KEY);
  const copiesBeforeImport = loadTournamentRecoveryCopies(storageAdapter);
  let displayedTournament = currentTournament;
  let confirmationCalls = 0;
  let recoveryCalls = 0;
  let importCalls = 0;

  const result = importTournamentBackup(
    backupFor(replacement),
    currentTournament,
    (tournament) => { importCalls += 1; displayedTournament = tournament; },
    (message) => {
      confirmationCalls += 1;
      assert.match(message, /wird durch die Sicherung ersetzt/);
      return false;
    },
    () => {
      recoveryCalls += 1;
    },
  );

  assert.deepEqual(result, { success: true, imported: false });
  assert.equal(confirmationCalls, 1, 'a valid backup should reach replacement confirmation');
  assert.equal(recoveryCalls, 0, 'cancelling should not create a recovery copy');
  assert.equal(importCalls, 0);
  assert.equal(displayedTournament, currentTournament);
  assert.equal(storage.get(RECOVERY_STORAGE_KEY), historyBeforeImport);
  assert.deepEqual(loadTournamentRecoveryCopies(storageAdapter), copiesBeforeImport);
});

test('a valid import saves the current tournament first and the recovery copy can be restored', () => {
  const currentTournament = populatedTournament();
  const enteredClub = 'Tu\u0308bingen';
  const enteredGroupName = 'Gruppe A\u0308';
  currentTournament.players[0].club = enteredClub;
  currentTournament.groups[0].name = enteredGroupName;
  const replacement = blankTournament('2026-11-15');
  let displayedTournament = currentTournament;
  let confirmationMessage = '';
  const storage = new Map<string, string>();
  const operationOrder: string[] = [];

  const result = importTournamentBackup(
    backupFor(replacement),
    displayedTournament,
    (tournament) => { operationOrder.push('import'); displayedTournament = tournament; },
    (message) => { confirmationMessage = message; return true; },
    (current) => {
      operationOrder.push('recovery');
      const saved = saveTournamentRecoveryCopy(current, {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => { storage.set(key, value); },
      });
      if (!saved.success) throw new Error(saved.message);
    },
  );

  assert.deepEqual(result, { success: true, imported: true });
  assert.match(confirmationMessage, /wird durch die Sicherung ersetzt/);
  assert.deepEqual(displayedTournament, replacement);
  assert.deepEqual(operationOrder, ['recovery', 'import']);

  const copies = loadTournamentRecoveryCopies({ getItem: (key) => storage.get(key) ?? null });
  assert.equal(copies.length, 1);
  const recoveryRaw = copies[0]?.raw;
  assert.ok(recoveryRaw);
  const recovery = parseTournamentBackup(recoveryRaw);
  assert.equal(recovery.success, true);
  if (!recovery.success) return;
  assert.deepEqual(recovery.tournament, currentTournament);

  let restoredTournament = replacement;
  const restoreResult = importTournamentBackup(
    recoveryRaw,
    replacement,
    (tournament) => { restoredTournament = tournament; },
    () => true,
  );
  assert.deepEqual(restoreResult, { success: true, imported: true });
  assert.deepEqual(restoredTournament, currentTournament);
  const restoredGroupName = restoredTournament.groups.find((group) => group.id === 'g1')?.name;
  assert.equal(restoredGroupName, enteredGroupName);
  assert.deepEqual(Buffer.from(restoredGroupName ?? '', 'utf8'), Buffer.from(enteredGroupName, 'utf8'));
  const restoredClub = restoredTournament.players.find((player) => player.id === 'm1')?.club;
  assert.equal(restoredClub, enteredClub);
  assert.deepEqual(Buffer.from(restoredClub ?? '', 'utf8'), Buffer.from(enteredClub, 'utf8'));
});

test('recovery history keeps knockout matches with a null group ID', () => {
  const tournament = multiGroupKnockoutTournament();
  const storage = new Map<string, string>();
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };

  const saved = saveTournamentRecoveryCopy(tournament, storageAdapter);
  assert.equal(saved.success, true);
  if (!saved.success) return;

  const copies = loadTournamentRecoveryCopies(storageAdapter);
  assert.equal(copies.length, 1);
  const loaded = parseTournamentBackup(copies[0].raw);
  assert.equal(loaded.success, true);
  if (!loaded.success) return;
  assert.deepEqual(loaded.tournament.matches, tournament.matches);
  assert.equal(loaded.tournament.matches[2].stage, 'knockout');
  assert.equal(loaded.tournament.matches[2].groupId, null);
});

test('an import is not applied if the recovery copy cannot be saved', () => {
  const currentTournament = populatedTournament();
  let displayedTournament = currentTournament;

  const result = importTournamentBackup(
    backupFor(blankTournament('2026-11-15')),
    currentTournament,
    (tournament) => { displayedTournament = tournament; },
    () => true,
    (current) => {
      const saved = saveTournamentRecoveryCopy(current, {
        getItem: () => null,
        setItem: () => { throw new Error('storage unavailable'); },
      });
      if (!saved.success) throw new Error(saved.message);
    },
  );

  assert.equal(result.success, false);
  if (!result.success) assert.match(result.message, /Wiederherstellungskopie konnte nicht gespeichert werden/);
  assert.deepEqual(displayedTournament, currentTournament);
});

test('an import is not reported as successful if the replacement cannot be saved', () => {
  const currentTournament = populatedTournament();
  const replacement = blankTournament('2026-11-15');
  let displayedTournament = currentTournament;
  const storage = new Map<string, string>([['active-tournament', JSON.stringify(currentTournament)]]);
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (key === 'active-tournament') throw new Error('storage full');
      storage.set(key, value);
    },
  };
  const result = importTournamentBackup(
    backupFor(replacement),
    currentTournament,
    (tournament) => {
      try {
        storageAdapter.setItem('active-tournament', JSON.stringify(tournament));
        displayedTournament = tournament;
        return true;
      } catch {
        return false;
      }
    },
    () => true,
    (current) => { storage.set('recovery-copy', JSON.stringify(current)); },
  );

  assert.deepEqual(result, {
    success: false,
    message: 'Das importierte Turnier konnte nicht gespeichert werden. Das bisherige Turnier bleibt aktiv. Prüfe den freien Speicherplatz und versuche es erneut, sobald der Speicher wieder verfügbar ist.',
  });
  assert.deepEqual(displayedTournament, currentTournament);
  assert.deepEqual(JSON.parse(storage.get('active-tournament') ?? 'null'), currentTournament);
  assert.deepEqual(JSON.parse(storage.get('recovery-copy') ?? 'null'), currentTournament);
});

test('a failed recovery save can be retried after storage becomes available', () => {
  const currentTournament = populatedTournament();
  const replacement = blankTournament('2026-11-15');
  const storage = new Map<string, string>();
  let storageAvailable = false;
  let displayedTournament = currentTournament;
  const saveRecovery = (current: Tournament) => {
    const saved = saveTournamentRecoveryCopy(current, {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => {
        if (!storageAvailable) throw new Error('storage unavailable');
        storage.set(key, value);
      },
    });
    if (!saved.success) throw new Error(saved.message);
  };

  const failed = importTournamentBackup(
    backupFor(replacement),
    currentTournament,
    (tournament) => { displayedTournament = tournament; },
    () => true,
    saveRecovery,
  );
  assert.equal(failed.success, false);
  if (!failed.success) assert.match(failed.message, /Prüfe den freien Speicherplatz und versuche es erneut/);
  assert.deepEqual(displayedTournament, currentTournament);
  assert.equal(storage.has(RECOVERY_STORAGE_KEY), false);

  storageAvailable = true;
  const retried = importTournamentBackup(
    backupFor(replacement),
    currentTournament,
    (tournament) => { displayedTournament = tournament; },
    () => true,
    saveRecovery,
  );
  assert.deepEqual(retried, { success: true, imported: true });
  assert.deepEqual(displayedTournament, replacement);
  const copies = loadTournamentRecoveryCopies({ getItem: (key) => storage.get(key) ?? null });
  assert.equal(copies.length, 1);
  assert.equal(parseTournamentBackup(copies[0].raw).success, true);
});

test('a failed recovery save at the history limit preserves every copy and the current tournament', () => {
  const currentTournament = populatedTournament();
  const replacement = { ...populatedTournament(), name: 'Ersatzturnier' };
  const storage = new Map<string, string>();
  const writableStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };

  for (let index = 0; index < MAX_RECOVERY_COPIES; index += 1) {
    const saved = saveTournamentRecoveryCopy(
      { ...populatedTournament(), name: `Gespeichertes Turnier ${index}` },
      writableStorage,
    );
    assert.equal(saved.success, true);
  }

  const historyBeforeFailure = loadTournamentRecoveryCopies(writableStorage);
  assert.equal(historyBeforeFailure.length, MAX_RECOVERY_COPIES);
  let displayedTournament = currentTournament;
  let importCalled = false;
  const result = importTournamentBackup(
    backupFor(replacement),
    currentTournament,
    (tournament) => { importCalled = true; displayedTournament = tournament; },
    () => true,
    (current) => {
      const saved = saveTournamentRecoveryCopy(current, {
        getItem: (key) => storage.get(key) ?? null,
        setItem: () => { throw new Error('storage unavailable'); },
      });
      if (!saved.success) throw new Error(saved.message);
    },
  );

  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.message, /Wiederherstellungskopie konnte nicht gespeichert werden/);
  }
  assert.equal(importCalled, false, 'the replacement tournament must not be applied');
  assert.deepEqual(displayedTournament, currentTournament);

  const historyAfterFailure = loadTournamentRecoveryCopies(writableStorage);
  assert.deepEqual(historyAfterFailure, historyBeforeFailure);
  assert.equal(historyAfterFailure.length, MAX_RECOVERY_COPIES);
  for (const copy of historyAfterFailure) {
    const parsed = parseTournamentBackup(copy.raw);
    assert.equal(parsed.success, true, 'every previous recovery copy should remain readable');
  }
});

test('each repeated replacement records a separately dated recovery copy', () => {
  const storage = new Map<string, string>();
  const tournament = populatedTournament();
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };

  const first = saveTournamentRecoveryCopy(tournament, storageAdapter);
  const second = saveTournamentRecoveryCopy(tournament, storageAdapter);

  assert.equal(first.success, true);
  assert.equal(second.success, true);
  if (!first.success || !second.success) return;
  assert.notEqual(first.raw, second.raw);
  const copies = loadTournamentRecoveryCopies(storageAdapter);
  assert.equal(copies.length, 2);
  assert.ok(Date.parse(copies[0].savedAt) > Date.parse(copies[1].savedAt));
  assert.deepEqual(parseTournamentBackup(copies[0].raw), {
    success: true,
    tournament,
  });
  assert.deepEqual(parseTournamentBackup(copies[1].raw), {
    success: true,
    tournament,
  });
});

test('same-millisecond recovery saves remain ordered and keep both valid copies', () => {
  const savedAt = '2026-11-16T12:00:00.000Z';
  const storage = new Map<string, string>();
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };
  const originalDateNow = Date.now;
  Date.now = () => Date.parse(savedAt);
  try {
    const first = saveTournamentRecoveryCopy(
      { ...populatedTournament(), name: 'Gleiches Turnier', venue: 'Halle A' },
      storageAdapter,
    );
    const second = saveTournamentRecoveryCopy(
      { ...populatedTournament(), name: 'Gleiches Turnier', venue: 'Halle B' },
      storageAdapter,
    );

    assert.equal(first.success, true);
    assert.equal(second.success, true);
    if (!first.success || !second.success) return;
    const copies = loadTournamentRecoveryCopies(storageAdapter);
    assert.equal(copies.length, 2);
    assert.equal(Date.parse(copies[0].savedAt), Date.parse(copies[1].savedAt) + 1);
    assert.equal(copies[0].raw, second.raw);
    assert.equal(copies[1].raw, first.raw);
    const newest = parseTournamentBackup(copies[0].raw);
    const older = parseTournamentBackup(copies[1].raw);
    assert.equal(newest.success && newest.tournament.name, 'Gleiches Turnier');
    assert.equal(newest.success && newest.tournament.venue, 'Halle B');
    assert.equal(older.success && older.tournament.name, 'Gleiches Turnier');
    assert.equal(older.success && older.tournament.venue, 'Halle A');
  } finally {
    Date.now = originalDateNow;
  }
});

test('recovery copy download preserves the exact importable backup content', () => {
  const tournament = populatedTournament();
  const storage = new Map<string, string>();
  const saved = saveTournamentRecoveryCopy(tournament, {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, value); },
  });
  assert.equal(saved.success, true);
  if (!saved.success) return;

  const copy = loadTournamentRecoveryCopies({ getItem: (key) => storage.get(key) ?? null })[0];
  assert.ok(copy);
  const download = recoveryCopyDownload(copy);
  assert.ok(download);
  if (!download) return;

  assert.equal(download.raw, copy.raw);
  assert.match(download.fileName, /^turnier-wiederherstellung-Herbstturnier-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-\d{3}\.json$/);
  const imported = importTournamentBackup(download.raw, blankTournament('2026-11-15'), () => {}, () => true);
  assert.deepEqual(imported, { success: true, imported: true });
});

test('individual recovery downloads use safe tournament names and unique saved timestamps', () => {
  const firstRaw = backupFor({ ...populatedTournament(), name: '../Frühling: <Cup>?' });
  const secondRaw = backupFor({ ...populatedTournament(), name: '../Frühling: <Cup>?' });
  const first = recoveryCopyDownload({
    savedAt: '2026-11-14T12:00:00.000Z',
    raw: firstRaw,
  });
  const second = recoveryCopyDownload({
    savedAt: '2026-11-14T12:00:00.001Z',
    raw: secondRaw,
  });

  assert.ok(first);
  assert.ok(second);
  if (!first || !second) return;
  assert.equal(first.fileName, 'turnier-wiederherstellung-Frühling-Cup-2026-11-14-12-00-00-000.json');
  assert.equal(second.fileName, 'turnier-wiederherstellung-Frühling-Cup-2026-11-14-12-00-00-001.json');
  assert.notEqual(first.fileName, second.fileName);
  assert.doesNotMatch(first.fileName, /[<>:"/\\|?*]/);
});

test('same-time recovery downloads use distinct names for the selected copy numbers', () => {
  const raw = backupFor({ ...populatedTournament(), name: 'Gleiches Turnier' });
  const first = recoveryCopyDownload({ savedAt: exportedAt, raw }, 1);
  const second = recoveryCopyDownload({ savedAt: exportedAt, raw }, 2);

  assert.ok(first);
  assert.ok(second);
  if (!first || !second) return;
  assert.notEqual(first.fileName, second.fileName);
  assert.match(first.fileName, /-kopie-01\.json$/);
  assert.match(second.fileName, /-kopie-02\.json$/);
  assert.equal(first.raw, raw);
  assert.equal(second.raw, raw);
});

test('individual recovery downloads use a fallback when the tournament has no name', () => {
  const download = recoveryCopyDownload({
    savedAt: '2026-11-14T12:00:00.000Z',
    raw: backupFor({ ...populatedTournament(), name: '  ' }),
  });

  assert.ok(download);
  assert.equal(download?.fileName, 'turnier-wiederherstellung-ohne-namen-2026-11-14-12-00-00-000.json');
});

test('recovery history download contains every retained copy as an importable tournament backup', () => {
  const storage = new Map<string, string>();
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };
  const first = saveTournamentRecoveryCopy(populatedTournament(), storageAdapter);
  const second = saveTournamentRecoveryCopy(
    { ...populatedTournament(), name: 'Frühlingsturnier' },
    storageAdapter,
  );
  assert.equal(first.success, true);
  assert.equal(second.success, true);

  const copies = loadTournamentRecoveryCopies(storageAdapter);
  const exportedAt = '2026-11-16T12:30:00.000Z';
  const download = recoveryHistoryDownload(copies, exportedAt);
  assert.ok(download);
  if (!download) return;

  assert.equal(download.fileName, 'turnier-wiederherstellungsverlauf-2026-11-16.zip');
  const entries = readStoredZipEntries(download.bytes);
  assert.equal(entries.length, copies.length);
  entries.forEach((entry, index) => {
    assert.match(entry.name, /^wiederherstellung-\d{2}-\d{4}-\d{2}-\d{2}\.json$/);
    assert.equal(entry.raw, copies[index].raw);
    const parsed = parseTournamentBackup(entry.raw);
    assert.equal(parsed.success, true);
    assert.equal(parsed.success && parsed.tournament.name, index === 0 ? 'Frühlingsturnier' : 'Herbstturnier');
    const imported = importTournamentBackup(entry.raw, blankTournament('2026-11-15'), () => {}, () => true);
    assert.deepEqual(imported, { success: true, imported: true });
  });
});

test('recovery history export includes the legacy single-backup storage value as an importable JSON file', () => {
  const tournament = { ...populatedTournament(), name: 'Legacy recovery tournament' };
  const legacyRaw = backupFor(tournament);
  const storage = new Map<string, string>([[RECOVERY_STORAGE_KEY, legacyRaw]]);
  const copies = loadTournamentRecoveryCopies({
    getItem: (key) => storage.get(key) ?? null,
  });

  assert.equal(copies.length, 1);
  assert.equal(copies[0].raw, legacyRaw);
  assert.equal(copies[0].savedAt, exportedAt);

  const download = recoveryHistoryDownload(copies, exportedAt);
  assert.ok(download);
  if (!download) return;

  const entries = readStoredZipEntries(download.bytes);
  assert.equal(entries.length, 1);
  assert.match(entries[0].name, /^wiederherstellung-01-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(entries[0].raw, legacyRaw);
  const parsed = parseTournamentBackup(entries[0].raw);
  assert.deepEqual(parsed, { success: true, tournament });

  let importedTournament: Tournament | null = null;
  const imported = importTournamentBackup(
    entries[0].raw,
    blankTournament('2026-11-15'),
    (restored) => { importedTournament = restored; },
    () => true,
  );
  assert.deepEqual(imported, { success: true, imported: true });
  assert.deepEqual(importedTournament, tournament);
});

test('a downloaded recovery history can be reviewed as separate dated backup copies', () => {
  const copies = [
    { savedAt: '2026-11-15T12:00:00.000Z', raw: backupFor({ ...populatedTournament(), name: 'Älteres Turnier' }) },
    {
      savedAt: '2026-11-16T12:00:00.000Z',
      raw: backupFor({
        ...populatedTournament(),
        name: 'Neueres Turnier',
        groups: [{ id: 'g1', name: 'Gruppe A\u0308' }],
      }),
    },
  ];
  const download = recoveryHistoryDownload(copies, exportedAt);
  assert.ok(download);
  if (!download) return;

  const parsed = parseRecoveryHistoryArchive(download.bytes);
  assert.equal(parsed.success, true);
  if (!parsed.success) return;

  assert.deepEqual(parsed.copies.map(({ savedAt, fileName, tournament }) => ({
    savedAt,
    fileName,
    tournamentName: tournament.name,
  })), [
    {
      savedAt: copies[1].savedAt,
      fileName: 'wiederherstellung-01-2026-11-16.json',
      tournamentName: 'Neueres Turnier',
    },
    {
      savedAt: copies[0].savedAt,
      fileName: 'wiederherstellung-02-2026-11-15.json',
      tournamentName: 'Älteres Turnier',
    },
  ]);
  assert.deepEqual(parsed.copies.map(({ raw }) => raw), [copies[1].raw, copies[0].raw]);

  const enteredGroupName = 'Gruppe A\u0308';
  const archivedCopy = parsed.copies[0];
  assert.equal(archivedCopy.tournament.groups[0].name, enteredGroupName);
  let restoredTournament = blankTournament('2026-11-17');
  const restored = importTournamentBackup(
    archivedCopy.raw,
    restoredTournament,
    (tournament) => { restoredTournament = tournament; },
    () => true,
  );
  assert.deepEqual(restored, { success: true, imported: true });
  const restoredGroupName = restoredTournament.groups.find((group) => group.id === 'g1')?.name;
  assert.equal(restoredGroupName, enteredGroupName);
  assert.deepEqual(Buffer.from(restoredGroupName ?? '', 'utf8'), Buffer.from(enteredGroupName, 'utf8'));
});

test('recovery history archive rejects invalid and corrupted copies', () => {
  const valid = recoveryHistoryDownload([
    { savedAt: exportedAt, raw: backupFor(populatedTournament()) },
  ], exportedAt);
  assert.ok(valid);
  if (!valid) return;

  assert.deepEqual(parseRecoveryHistoryArchive(new ArrayBuffer(0)).success, false);
  const corrupted = valid.bytes.slice(0);
  const corruptedView = new DataView(corrupted);
  const localNameLength = corruptedView.getUint16(26, true);
  const localExtraLength = corruptedView.getUint16(28, true);
  new Uint8Array(corrupted)[30 + localNameLength + localExtraLength] ^= 0xff;
  assert.deepEqual(parseRecoveryHistoryArchive(corrupted).success, false);
  assert.deepEqual(
    parseRecoveryHistoryArchive(new TextEncoder().encode('not a ZIP archive').buffer).success,
    false,
  );
});

test('recovery history download rejects empty or invalid histories', () => {
  assert.equal(recoveryHistoryDownload([]), null);
  assert.equal(recoveryHistoryDownload([{ savedAt: exportedAt, raw: 'not a backup' }]), null);
});

test('recovery history keeps the newest copies within its storage limit and reads old single-copy data', () => {
  const storage = new Map<string, string>();
  for (let index = 0; index < MAX_RECOVERY_COPIES + 2; index += 1) {
    const tournament = { ...populatedTournament(), name: `Turnier ${index}` };
    const result = saveTournamentRecoveryCopy(tournament, {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => { storage.set(key, value); },
    });
    assert.equal(result.success, true);
  }

  const copies = loadTournamentRecoveryCopies({ getItem: (key) => storage.get(key) ?? null });
  assert.equal(copies.length, MAX_RECOVERY_COPIES);
  assert.equal(parseTournamentBackup(copies[0].raw).success, true);
  const newest = parseTournamentBackup(copies[0].raw);
  assert.equal(newest.success && newest.tournament.name, `Turnier ${MAX_RECOVERY_COPIES + 1}`);

  const legacyRaw = backupFor(populatedTournament());
  assert.equal(
    loadTournamentRecoveryCopies({ getItem: () => legacyRaw }).length,
    1,
    'a previously stored single recovery backup should remain available',
  );
});

test('saving the first history copy preserves a standalone legacy recovery backup', () => {
  const legacyTournament = { ...populatedTournament(), name: 'Ältere Sicherung' };
  const legacyRaw = backupFor(legacyTournament);
  const storage = new Map<string, string>([[RECOVERY_STORAGE_KEY, legacyRaw]]);
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };

  const saved = saveTournamentRecoveryCopy(
    { ...populatedTournament(), name: 'Neue Sicherung' },
    storageAdapter,
  );

  assert.equal(saved.success, true);
  const history = loadTournamentRecoveryHistory(storageAdapter);
  assert.equal(history.copies.length, 2);
  assert.deepEqual(
    history.copies.map((copy) => {
      const parsed = parseTournamentBackup(copy.raw);
      return parsed.success ? parsed.tournament.name : null;
    }),
    ['Neue Sicherung', 'Ältere Sicherung'],
  );
  assert.equal(history.copies[1].raw, legacyRaw, 'the legacy backup should remain byte-for-byte readable');
});

test('recovery history reports damaged entries while keeping every valid copy', () => {
  const validCopies = [
    { savedAt: '2026-11-15T12:00:00.000Z', raw: backupFor({ ...populatedTournament(), name: 'Lesbare Kopie 1' }) },
    { savedAt: '2026-11-16T12:00:00.000Z', raw: backupFor({ ...populatedTournament(), name: 'Lesbare Kopie 2' }) },
  ];
  const stored = JSON.stringify([
    validCopies[0],
    { savedAt: '2026-11-17T12:00:00.000Z', raw: '{beschädigt' },
    null,
    validCopies[1],
  ]);

  const history = loadTournamentRecoveryHistory({ getItem: () => stored });

  assert.deepEqual(history.copies, [validCopies[1], validCopies[0]]);
  assert.equal(history.unreadableCount, 2);
  assert.deepEqual(loadTournamentRecoveryCopies({ getItem: () => stored }), history.copies);

  const importedNames: string[] = [];
  for (const copy of history.copies) {
    const result = importTournamentBackup(
      copy.raw,
      blankTournament('2026-11-14'),
      (tournament) => importedNames.push(tournament.name),
      () => true,
    );
    assert.deepEqual(result, { success: true, imported: true });
  }
  assert.deepEqual(importedNames, ['Lesbare Kopie 2', 'Lesbare Kopie 1']);
});

test('saving a new recovery copy preserves valid entries beside malformed entries', () => {
  const validCopies = [
    { savedAt: '2026-11-15T12:00:00.000Z', raw: backupFor({ ...populatedTournament(), name: 'Behaltene Kopie 1' }) },
    { savedAt: '2026-11-16T12:00:00.000Z', raw: backupFor({ ...populatedTournament(), name: 'Behaltene Kopie 2' }) },
  ];
  const storage = new Map<string, string>([
    [RECOVERY_STORAGE_KEY, JSON.stringify([
      validCopies[0],
      { savedAt: '2026-11-17T12:00:00.000Z', raw: 'ungültige Sicherung' },
      validCopies[1],
    ])],
  ]);
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };

  const saved = saveTournamentRecoveryCopy({ ...populatedTournament(), name: 'Neue Kopie' }, storageAdapter);

  assert.equal(saved.success, true);
  const history = loadTournamentRecoveryHistory(storageAdapter);
  assert.equal(history.unreadableCount, 0, 'saving removes only the malformed entry from the rewritten list');
  assert.deepEqual(
    history.copies.map((copy) => parseTournamentBackup(copy.raw).success
      ? (parseTournamentBackup(copy.raw) as { success: true; tournament: Tournament }).tournament.name
      : ''),
    ['Neue Kopie', 'Behaltene Kopie 2', 'Behaltene Kopie 1'],
  );
});

test('recovery copies sort by actual time across timezone offsets and put invalid dates last', () => {
  const entries = [
    { name: 'older', savedAt: '2026-11-16T11:30:00+02:00' },
    { name: 'same-offset', savedAt: '2026-11-16T12:00:00+02:00' },
    { name: 'same-utc', savedAt: '2026-11-16T10:00:00Z' },
    { name: 'newer', savedAt: '2026-11-16T10:30:00Z' },
    { name: 'invalid', savedAt: 'not-a-date' },
  ];
  const storage = new Map<string, string>([
    [RECOVERY_STORAGE_KEY, JSON.stringify(entries.map(({ name, savedAt }) => ({
      savedAt,
      raw: JSON.stringify(createTournamentBackup({ ...populatedTournament(), name }, exportedAt)),
    })))],
  ]);

  const copies = loadTournamentRecoveryCopies({ getItem: (key) => storage.get(key) ?? null });
  const names = copies.map((copy) => {
    const parsed = parseTournamentBackup(copy.raw);
    assert.equal(parsed.success, true);
    return parsed.success ? parsed.tournament.name : '';
  });

  assert.deepEqual(names, ['newer', 'same-offset', 'same-utc', 'older', 'invalid']);
  assert.equal(
    Date.parse(entries[1].savedAt),
    Date.parse(entries[2].savedAt),
    'timestamps with different timezone offsets can represent the same instant',
  );
});

test('a full recovery history keeps the newest copies by actual time across timezone offsets', () => {
  const entries = [
    { name: 'newest', savedAt: '2026-11-16T14:00:00+03:00' },
    { name: 'oldest', savedAt: '2026-11-16T11:00:00+02:00' },
    { name: 'fourth', savedAt: '2026-11-16T05:30:00-05:00' },
    { name: 'next', savedAt: '2026-11-16T05:30:00-04:00' },
    { name: 'middle', savedAt: '2026-11-16T12:00:00+02:00' },
  ];
  const storage = new Map<string, string>([
    [RECOVERY_STORAGE_KEY, JSON.stringify(entries.map(({ name, savedAt }) => ({
      savedAt,
      raw: JSON.stringify(createTournamentBackup({ ...populatedTournament(), name }, exportedAt)),
    })))],
  ]);
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };
  const fullHistory = loadTournamentRecoveryCopies(storageAdapter);
  const names = (copies: typeof fullHistory) => copies.map((copy) => {
    const parsed = parseTournamentBackup(copy.raw);
    assert.equal(parsed.success, true);
    return parsed.success ? parsed.tournament.name : '';
  });

  assert.deepEqual(names(fullHistory), ['newest', 'fourth', 'middle', 'next', 'oldest']);
  const atRisk = recoveryCopyThatWouldBeRemoved([...fullHistory].reverse());
  assert.ok(atRisk);
  assert.equal(names([atRisk])[0], 'oldest', 'the eviction warning should identify the chronologically oldest copy even for unsorted input');

  const saved = saveTournamentRecoveryCopy(
    { ...populatedTournament(), name: 'Neueste Kopie' },
    storageAdapter,
  );
  assert.equal(saved.success, true);
  const retainedHistory = loadTournamentRecoveryCopies(storageAdapter);
  assert.equal(retainedHistory.length, MAX_RECOVERY_COPIES);
  assert.deepEqual(names(retainedHistory), ['Neueste Kopie', 'newest', 'fourth', 'middle', 'next']);
  assert.equal(
    retainedHistory.some((copy) => names([copy])[0] === 'oldest'),
    false,
    'saving a sixth copy should remove only the actual oldest one',
  );
});

test('saving after the system clock moves backward keeps recovery history ordered and warns about the right copy', () => {
  const entries = Array.from({ length: MAX_RECOVERY_COPIES }, (_, index) => {
    const savedAt = new Date(Date.parse('2026-11-15T12:00:00.000Z') + index * 60_000).toISOString();
    return {
      savedAt,
      raw: JSON.stringify(createTournamentBackup({
        ...populatedTournament(),
        name: `Gespeicherte Kopie ${index}`,
      }, savedAt)),
    };
  });
  const storage = new Map<string, string>([[RECOVERY_STORAGE_KEY, JSON.stringify(entries)]]);
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };
  const historyBeforeSave = loadTournamentRecoveryCopies(storageAdapter);
  const oldestBeforeSave = recoveryCopyThatWouldBeRemoved(historyBeforeSave);
  assert.ok(oldestBeforeSave);
  const oldestBackup = parseTournamentBackup(oldestBeforeSave.raw);
  assert.equal(oldestBackup.success && oldestBackup.tournament.name, 'Gespeicherte Kopie 0');

  const originalDateNow = Date.now;
  Date.now = () => Date.parse('2026-11-01T12:00:00.000Z');
  try {
    const saved = saveTournamentRecoveryCopy(
      { ...populatedTournament(), name: 'Nach Uhrzeitwechsel' },
      storageAdapter,
    );

    assert.equal(saved.success, true);
    if (!saved.success) return;
    const newestSavedAt = entries.at(-1)?.savedAt;
    assert.ok(newestSavedAt);
    assert.equal(
      Date.parse(backupExportedAt(saved.raw) ?? ''),
      Date.parse(newestSavedAt) + 1,
      'the new copy should be timestamped just after the newest saved copy',
    );

    const retainedHistory = loadTournamentRecoveryCopies(storageAdapter);
    assert.equal(retainedHistory.length, MAX_RECOVERY_COPIES);
    const retainedNames = retainedHistory.map((copy) => {
      const parsed = parseTournamentBackup(copy.raw);
      assert.equal(parsed.success, true);
      return parsed.success ? parsed.tournament.name : '';
    });
    assert.deepEqual(retainedNames, [
      'Nach Uhrzeitwechsel',
      'Gespeicherte Kopie 4',
      'Gespeicherte Kopie 3',
      'Gespeicherte Kopie 2',
      'Gespeicherte Kopie 1',
    ]);

    const newlyAtRisk = recoveryCopyThatWouldBeRemoved(retainedHistory);
    assert.ok(newlyAtRisk);
    const newlyAtRiskBackup = parseTournamentBackup(newlyAtRisk.raw);
    assert.equal(
      newlyAtRiskBackup.success && newlyAtRiskBackup.tournament.name,
      'Gespeicherte Kopie 1',
      'the eviction warning should identify the oldest copy still retained',
    );
  } finally {
    Date.now = originalDateNow;
  }
});

test('recovery history downloads sort unsorted dates and keep invalid dates last', () => {
  const entries = [
    { name: 'same-utc', savedAt: '2026-11-16T10:00:00Z' },
    { name: 'newer', savedAt: '2026-11-16T10:30:00Z' },
    { name: 'older', savedAt: '2026-11-16T11:30:00+02:00' },
    { name: 'same-offset', savedAt: '2026-11-16T12:00:00+02:00' },
    { name: 'invalid-first', savedAt: 'not-a-date' },
    { name: 'invalid-second', savedAt: 'also-not-a-date' },
  ];
  const copies = entries.map(({ name, savedAt }) => ({
    savedAt,
    raw: JSON.stringify(createTournamentBackup({ ...populatedTournament(), name }, exportedAt)),
  }));

  const download = recoveryHistoryDownload(copies, exportedAt);
  assert.ok(download);
  if (!download) return;

  const archiveEntries = readStoredZipEntries(download.bytes);
  const names = archiveEntries.map((entry) => {
    const parsed = parseTournamentBackup(entry.raw);
    assert.equal(parsed.success, true);
    return parsed.success ? parsed.tournament.name : '';
  });
  assert.deepEqual(names, [
    'newer',
    'same-utc',
    'same-offset',
    'older',
    'invalid-first',
    'invalid-second',
  ]);
  archiveEntries.forEach(({ name }, index) => {
    assert.ok(name.startsWith(`wiederherstellung-${String(index + 1).padStart(2, '0')}-`));
  });
});

test('recovery history identifies the copy at risk only at the history limit', () => {
  const storage = new Map<string, string>();
  const storageAdapter = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };

  for (let index = 0; index < MAX_RECOVERY_COPIES - 1; index += 1) {
    const saved = saveTournamentRecoveryCopy(
      { ...populatedTournament(), name: `Turnier ${index}` },
      storageAdapter,
    );
    assert.equal(saved.success, true);
  }
  assert.equal(recoveryCopyThatWouldBeRemoved(loadTournamentRecoveryCopies(storageAdapter)), null);

  const reachesLimit = saveTournamentRecoveryCopy(
    { ...populatedTournament(), name: `Turnier ${MAX_RECOVERY_COPIES - 1}` },
    storageAdapter,
  );
  assert.equal(reachesLimit.success, true);
  const fullHistory = loadTournamentRecoveryCopies(storageAdapter);
  const oldestCopy = recoveryCopyThatWouldBeRemoved(fullHistory);
  assert.ok(oldestCopy);
  assert.equal(fullHistory.length, MAX_RECOVERY_COPIES);
  const oldestBackup = parseTournamentBackup(oldestCopy.raw);
  assert.equal(oldestBackup.success && oldestBackup.tournament.name, 'Turnier 0');

  const exceedsLimit = saveTournamentRecoveryCopy(
    { ...populatedTournament(), name: `Turnier ${MAX_RECOVERY_COPIES}` },
    storageAdapter,
  );
  assert.equal(exceedsLimit.success, true);
  const retainedHistory = loadTournamentRecoveryCopies(storageAdapter);
  assert.equal(retainedHistory.length, MAX_RECOVERY_COPIES);
  assert.equal(retainedHistory.some((copy) => copy.raw === oldestCopy.raw), false);
  const newlyOldest = recoveryCopyThatWouldBeRemoved(retainedHistory);
  assert.ok(newlyOldest);
  const newlyOldestBackup = parseTournamentBackup(newlyOldest.raw);
  assert.equal(newlyOldestBackup.success && newlyOldestBackup.tournament.name, 'Turnier 1');
});
