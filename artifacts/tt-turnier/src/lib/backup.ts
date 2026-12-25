import { z } from 'zod';
import {
  blankTournament,
  matchResultIsConsistent,
  parseSetScoreInput,
  resolveBestOfThree,
  findPlayerScheduleConflict,
  findPairRosterConflicts,
  findLikelyPlayerNameMatches,
  mixedSideInDisplayOrder,
  type Match,
  type Tournament,
} from '@/lib/tournament';

const playerSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  club: z.string().optional(),
  playingClass: z.string().optional(),
  category: z.enum(['men', 'women']),
  groupId: z.string(),
});

const matchSideSchema = z.tuple([z.string().min(1), z.string().min(1)]);

const matchSchema = z.object({
  id: z.string().min(1),
  stage: z.enum(['group', 'knockout']),
  round: z.number().int().positive(),
  groupId: z.string().nullable(),
  side1: matchSideSchema,
  side2: matchSideSchema.nullable(),
  status: z.enum(['pending', 'in_progress', 'completed']),
  sets: z.array(z.object({
    p1: z.number().int().nonnegative(),
    p2: z.number().int().nonnegative(),
  })),
  winnerSide: z.union([z.literal(1), z.literal(2)]).nullable(),
  tableNumber: z.number().int().positive().nullable(),
  isBye: z.boolean().optional(),
  isThirdPlace: z.boolean().optional(),
});

const tournamentSchema = z.object({
  name: z.string(),
  date: z.string(),
  venue: z.string(),
  tableCount: z.number().int().positive(),
  groupRounds: z.number().int().positive(),
  qualifiersPerGroup: z.number().int().positive(),
  phase: z.enum(['setup', 'groups', 'knockout', 'finished']),
  players: z.array(playerSchema),
  pairs: z.array(z.object({
    id: z.string().min(1),
    menPlayerId: z.string().min(1),
    womenPlayerId: z.string().min(1),
    groupId: z.string(),
  })),
  groups: z.array(z.object({ id: z.string().min(1), name: z.string() })),
  matches: z.array(matchSchema),
  qualifiedIds: z.array(z.string()),
  legacyParticipantNames: z.array(z.string()).optional(),
});

const backupSchema = z.object({
  format: z.literal('tt-turnier-backup'),
  version: z.literal(1),
  exportedAt: z.string(),
  tournament: tournamentSchema,
});

type BackupResult =
  | { success: true; tournament: Tournament }
  | { success: false; message: string };

const backupFieldLabels: Record<string, string> = {
  format: 'Sicherungsformat',
  version: 'Version',
  exportedAt: 'Exportzeitpunkt',
  tournament: 'Turnier',
  name: 'Name',
  date: 'Datum',
  venue: 'Austragungsort',
  tableCount: 'Anzahl der Tische',
  groupRounds: 'Gruppenrunden',
  qualifiersPerGroup: 'Qualifizierte pro Gruppe',
  phase: 'Turnierphase',
  players: 'Spieler',
  pairs: 'Paare',
  groups: 'Gruppen',
  matches: 'Spiele',
  qualifiedIds: 'Qualifizierte Spieler',
  legacyParticipantNames: 'Teilnehmernamen',
  id: 'ID',
  club: 'Verein',
  playingClass: 'Spielklasse',
  category: 'Kategorie',
  groupId: 'Gruppe',
  menPlayerId: 'Herren-Spieler',
  womenPlayerId: 'Damen-Spielerin',
  stage: 'Spielphase',
  round: 'Runde',
  side1: 'Team 1',
  side2: 'Team 2',
  status: 'Spielstatus',
  sets: 'Sätze',
  p1: 'Punkte Team 1',
  p2: 'Punkte Team 2',
  winnerSide: 'Siegerteam',
  tableNumber: 'Tisch',
  isBye: 'Freilos',
  isThirdPlace: 'Spiel um Platz drei',
};

const backupListFields = new Set(['players', 'pairs', 'groups', 'matches', 'sets', 'qualifiedIds', 'legacyParticipantNames']);

function describeBackupFieldPath(path: PropertyKey[]): string {
  const labels: string[] = [];
  path.forEach((part, index) => {
    if (typeof part === 'number') {
      const previousPart = path[index - 1];
      if (typeof previousPart === 'string' && backupListFields.has(previousPart)) {
        labels[labels.length - 1] = `${labels[labels.length - 1]} (Eintrag ${part + 1})`;
      } else {
        labels.push(`Eintrag ${part + 1}`);
      }
      return;
    }

    if (typeof part !== 'string') return;
    if (backupListFields.has(part)) {
      labels.push(backupFieldLabels[part] ?? part);
      return;
    }

    const label = backupFieldLabels[part] ?? part;
    labels.push(label);
  });

  return labels.join(' → ') || 'Datei';
}

function describeBackupValidationErrors(issues: z.ZodIssue[]): string {
  const fields = [...new Set(issues.map((issue) => describeBackupFieldPath(issue.path)))];
  const heading = fields.length === 1
    ? 'Die Sicherung ist ungültig. Bitte prüfen Sie das Feld:'
    : 'Die Sicherung ist ungültig. Bitte prüfen Sie diese Felder:';
  return `${heading}\n• ${fields.join('\n• ')}.`;
}

export type StoredTournamentResult =
  | { success: true; tournament: Partial<Tournament> }
  | { success: false; message?: string };

export type LegacyTournamentResult =
  | { success: true; tournament: Tournament }
  | { success: false };

export function parseLegacyTournament(raw: string, today: string): LegacyTournamentResult {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return { success: false };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { success: false };
  const parsed = input as {
    name?: unknown;
    date?: unknown;
    venue?: unknown;
    tableCount?: unknown;
    qualifiersPerGroup?: unknown;
    players?: unknown;
  };
  if (
    (parsed.name !== undefined && typeof parsed.name !== 'string')
    || (parsed.date !== undefined && typeof parsed.date !== 'string')
    || (parsed.venue !== undefined && typeof parsed.venue !== 'string')
    || (parsed.tableCount !== undefined && (typeof parsed.tableCount !== 'number' || !Number.isInteger(parsed.tableCount) || parsed.tableCount < 1))
    || (parsed.qualifiersPerGroup !== undefined && (typeof parsed.qualifiersPerGroup !== 'number' || !Number.isInteger(parsed.qualifiersPerGroup) || parsed.qualifiersPerGroup < 1))
    || (parsed.players !== undefined && (!Array.isArray(parsed.players) || parsed.players.some((player) => !player || typeof player.name !== 'string')))
  ) {
    return { success: false };
  }

  const tournament = blankTournament(today);
  tournament.name = typeof parsed.name === 'string' ? parsed.name : '';
  tournament.date = typeof parsed.date === 'string' ? parsed.date : today;
  tournament.venue = typeof parsed.venue === 'string' ? parsed.venue : '';
  tournament.tableCount = typeof parsed.tableCount === 'number' ? parsed.tableCount : 4;
  tournament.qualifiersPerGroup = typeof parsed.qualifiersPerGroup === 'number' ? parsed.qualifiersPerGroup : 2;
  tournament.legacyParticipantNames = Array.isArray(parsed.players)
    ? parsed.players.map((player: { name: string }) => player.name).filter(Boolean)
    : [];
  return { success: true, tournament };
}

export function parseStoredTournament(raw: string): StoredTournamentResult {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return { success: false };
  }

  const result = tournamentSchema.partial().safeParse(input);
  if (
    !result.success
    || !Array.isArray(result.data.players)
    || !Array.isArray(result.data.groups)
    || !Array.isArray(result.data.matches)
  ) {
    return { success: false };
  }

  const conflict = findPlayerScheduleConflict(result.data.matches as Match[]);
  if (conflict) {
    const player = result.data.players.find(({ id }) => id === conflict.playerId);
    const stageName = conflict.stage === 'group' ? 'Gruppen-' : 'KO-';
    const conflictingMatches = conflict.matchIds.map((id) => `Spiel „${id}“`).join(' und ');
    return {
      success: false,
      message: `${player?.name || conflict.playerId} (Spieler-ID „${conflict.playerId}“) ist in derselben ${stageName}Runde ${conflict.round} mehrfach angesetzt: ${conflictingMatches}.`,
    };
  }

  return { success: true, tournament: result.data };
}

export function createTournamentBackup(tournament: Tournament, exportedAt = new Date().toISOString()) {
  return {
    format: 'tt-turnier-backup',
    version: 1,
    exportedAt,
    tournament,
  } as const;
}

export type BackupDifference = {
  label: string;
  currentCount: number;
  backupCount: number;
  added: number;
  removed: number;
  changed: number;
  records: BackupRecordChange[];
};

export type BackupRecordChange = {
  id: string;
  status: 'added' | 'removed' | 'changed';
  currentDetails?: string;
  backupDetails?: string;
};

export type BackupChangeStatusFilter = 'all' | BackupRecordChange['status'];

export function filterBackupDifferences(
  differences: BackupDifference[],
  status: BackupChangeStatusFilter = 'all',
  search = '',
): BackupDifference[] {
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const shouldFilterRecords = status !== 'all' || normalizedSearch.length > 0;

  return differences
    .map((difference) => ({
      ...difference,
      records: difference.records.filter((record) => {
        if (status !== 'all' && record.status !== status) return false;
        if (!normalizedSearch) return true;
        return [
          difference.label,
          record.id,
          record.currentDetails,
          record.backupDetails,
        ].some((value) => value?.toLocaleLowerCase().includes(normalizedSearch));
      }),
    }))
    .filter((difference) => !shouldFilterRecords || difference.records.length > 0);
}

export type BackupSettingDifference = {
  key: 'name' | 'date' | 'venue' | 'tableCount' | 'groupRounds' | 'qualifiersPerGroup' | 'phase';
  label: string;
  currentValue: string;
  backupValue: string;
  changed: boolean;
};

export type SimilarBackupPlayerName = {
  name: string;
  matches: string[];
};

export function findSimilarBackupPlayerNames(
  current: Tournament,
  backup: Tournament,
): SimilarBackupPlayerName[] {
  const currentNames = current.players.map((player) => player.name);
  return backup.players.flatMap((player) => {
    const matches = findLikelyPlayerNameMatches(player.name, currentNames);
    return matches.length ? [{ name: player.name, matches }] : [];
  });
}

function differenceById<T extends { id: string }>(
  label: string,
  current: T[],
  backup: T[],
  projection: (item: T) => unknown = (item) => item,
  describe: (item: T, source: 'current' | 'backup') => string = (item) => item.id,
): BackupDifference {
  const currentById = new Map(current.map((item) => [item.id, item]));
  const backupById = new Map(backup.map((item) => [item.id, item]));
  const records: BackupRecordChange[] = [];
  backup.forEach((item) => {
    const currentItem = currentById.get(item.id);
    if (!currentItem) {
      records.push({ id: item.id, status: 'added', backupDetails: describe(item, 'backup') });
    } else if (JSON.stringify(projection(currentItem)) !== JSON.stringify(projection(item))) {
      records.push({
        id: item.id,
        status: 'changed',
        currentDetails: describe(currentItem, 'current'),
        backupDetails: describe(item, 'backup'),
      });
    }
  });
  current.forEach((item) => {
    if (!backupById.has(item.id)) {
      records.push({ id: item.id, status: 'removed', currentDetails: describe(item, 'current') });
    }
  });
  return {
    label,
    currentCount: current.length,
    backupCount: backup.length,
    added: records.filter(({ status }) => status === 'added').length,
    removed: records.filter(({ status }) => status === 'removed').length,
    changed: records.filter(({ status }) => status === 'changed').length,
    records,
  };
}

export function compareTournamentSettings(current: Tournament, backup: Tournament): BackupSettingDifference[] {
  const phaseLabels: Record<Tournament['phase'], string> = {
    setup: 'Vorbereitung',
    groups: 'Gruppenphase',
    knockout: 'KO-Runde',
    finished: 'Beendet',
  };
  const settings: Array<{
    key: BackupSettingDifference['key'];
    label: string;
    currentValue: string;
    backupValue: string;
    changed: boolean;
  }> = [
    { key: 'name', label: 'Turniername', currentValue: current.name || 'Ohne Namen', backupValue: backup.name || 'Ohne Namen', changed: current.name !== backup.name },
    { key: 'date', label: 'Datum', currentValue: current.date || 'Noch kein Datum', backupValue: backup.date || 'Noch kein Datum', changed: current.date !== backup.date },
    { key: 'venue', label: 'Austragungsort', currentValue: current.venue || 'Nicht angegeben', backupValue: backup.venue || 'Nicht angegeben', changed: current.venue !== backup.venue },
    { key: 'phase', label: 'Turnierphase', currentValue: phaseLabels[current.phase], backupValue: phaseLabels[backup.phase], changed: current.phase !== backup.phase },
    { key: 'tableCount', label: 'Verfügbare Tische', currentValue: `${current.tableCount}`, backupValue: `${backup.tableCount}`, changed: current.tableCount !== backup.tableCount },
    { key: 'groupRounds', label: 'Runden in der Gruppenphase', currentValue: `${current.groupRounds}`, backupValue: `${backup.groupRounds}`, changed: current.groupRounds !== backup.groupRounds },
    { key: 'qualifiersPerGroup', label: 'Spieler je Feld für die KO-Runde', currentValue: `${current.qualifiersPerGroup}`, backupValue: `${backup.qualifiersPerGroup}`, changed: current.qualifiersPerGroup !== backup.qualifiersPerGroup },
  ];
  return settings;
}

export function compareTournamentContents(current: Tournament, backup: Tournament): BackupDifference[] {
  const currentResults = current.matches.filter((match) => match.status === 'completed' && !match.isBye);
  const backupResults = backup.matches.filter((match) => match.status === 'completed' && !match.isBye);
  const describeGroupRecord = (tournament: Tournament, group: Tournament['groups'][number]) => {
    const duplicateName = group.name
      && tournament.groups.some((candidate) => candidate.id !== group.id && candidate.name === group.name);
    return duplicateName ? `${group.name} · ${group.id}` : group.name || group.id;
  };
  const describeGroup = (tournament: Tournament, groupId: string) => {
    const group = tournament.groups.find((candidate) => candidate.id === groupId);
    return group ? describeGroupRecord(tournament, group) : groupId;
  };
  const describePlayer = (tournament: Tournament, playerId: string) => {
    const name = tournament.players.find((player) => player.id === playerId)?.name;
    return name?.trim() ? name : playerId;
  };
  const describeTeam = (tournament: Tournament, side: Match['side1'] | Match['side2']) =>
    side ? mixedSideInDisplayOrder(tournament, side)!.map((playerId) => describePlayer(tournament, playerId)).join(' + ') : 'Freilos';
  const describeMatch = (tournament: Tournament, match: Match) => {
    const location = match.groupId
      ? describeGroup(tournament, match.groupId)
      : match.isThirdPlace ? 'Spiel um Platz 3' : 'KO-Runde';
    const table = match.tableNumber ? ` · Tisch ${match.tableNumber}` : '';
    const status = match.isBye
      ? 'Freilos'
      : match.status === 'completed' ? 'Beendet' : match.status === 'in_progress' ? 'Läuft' : 'Offen';
    return `${location} · Runde ${match.round}${table} · ${describeTeam(tournament, match.side1)} gegen ${describeTeam(tournament, match.side2)} · ${status}`;
  };
  const describeResult = (tournament: Tournament, match: Match) =>
    `${describeMatch(tournament, match)} · Sätze ${match.sets.map((set) => `${set.p1}:${set.p2}`).join(' · ')}`;
  return [
    differenceById('Spieler', current.players, backup.players, (player) => player, (player, source) => {
      const tournament = source === 'current' ? current : backup;
      const club = player.club ? ` · ${player.club}` : '';
      const name = player.name.trim() ? player.name : player.id;
      return `${name} · ${player.category === 'men' ? 'Herren' : 'Damen'} · ${describeGroup(tournament, player.groupId)}${club}`;
    }),
    differenceById(
      'Paare',
      current.pairs,
      backup.pairs,
      (pair) => pair,
      (pair, source) => {
        const tournament = source === 'current' ? current : backup;
        return `${describePlayer(tournament, pair.womenPlayerId)} + ${describePlayer(tournament, pair.menPlayerId)} · ${describeGroup(tournament, pair.groupId)}`;
      },
    ),
    differenceById(
      'Gruppen',
      current.groups,
      backup.groups,
      (group) => group,
      (group, source) => describeGroupRecord(source === 'current' ? current : backup, group),
    ),
    differenceById('Spiele', current.matches, backup.matches, (match) => ({
      stage: match.stage,
      round: match.round,
      groupId: match.groupId,
      side1: match.side1,
      side2: match.side2,
      status: match.status,
      tableNumber: match.tableNumber,
      isBye: match.isBye,
      isThirdPlace: match.isThirdPlace,
    }), (match, source) => describeMatch(source === 'current' ? current : backup, match)),
    differenceById(
      'Ergebnisse',
      currentResults,
      backupResults,
      (match) => ({ sets: match.sets, winnerSide: match.winnerSide }),
      (match, source) => describeResult(source === 'current' ? current : backup, match),
    ),
    differenceById(
      'KO-Qualifikation',
      current.qualifiedIds.map((id) => ({ id })),
      backup.qualifiedIds.map((id) => ({ id })),
      (player) => player.id,
      (player, source) => {
        const tournament = source === 'current' ? current : backup;
        const name = tournament.players.find((candidate) => candidate.id === player.id)?.name;
        return name?.trim() ? name : player.id;
      },
    ),
  ];
}

export function backupExportedAt(raw: string): string | null {
  try {
    const result = backupSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data.exportedAt : null;
  } catch {
    return null;
  }
}

function findDuplicateIdGroups<T extends { id: string }>(items: T[]): Array<{
  id: string;
  entries: Array<{ item: T; index: number }>;
}> {
  const entriesById = new Map<string, Array<{ item: T; index: number }>>();
  items.forEach((item, index) => {
    const entries = entriesById.get(item.id) ?? [];
    entries.push({ item, index });
    entriesById.set(item.id, entries);
  });
  return [...entriesById]
    .filter(([, entries]) => entries.length > 1)
    .map(([id, entries]) => ({ id, entries }));
}

function matchResultInconsistency(match: Match): string {
  if (match.isBye || match.side2 === null) {
    return 'Das Freilos muss ohne zweites Paar und Satzergebnis eingetragen sein.';
  }

  if (match.status !== 'completed') {
    return 'Ein offenes oder laufendes Spiel darf noch kein Satzergebnis oder Sieger enthalten.';
  }

  if (match.winnerSide === null || match.sets.length === 0) {
    return 'Das beendete Spiel benötigt Satzergebnisse und einen eingetragenen Sieger.';
  }

  if (match.sets.some((set) => parseSetScoreInput(`${set.p1}:${set.p2}`) === undefined)) {
    return 'Mindestens ein Satz hat ein ungültiges Ergebnis.';
  }

  const resolution = resolveBestOfThree(match.sets);
  if (!resolution.ok) {
    return resolution.reason === 'extra-sets'
      ? 'Nach dem feststehenden Spielentscheid wurden weitere Sätze eingetragen.'
      : 'Die Satzergebnisse entscheiden das Spiel noch nicht.';
  }

  return 'Der eingetragene Sieger stimmt nicht mit den Satzergebnissen überein.';
}

function matchLocation(match: Match, tournament: Tournament): string {
  const groupName = match.groupId
    ? tournament.groups.find((group) => group.id === match.groupId)?.name ?? `Gruppe ${match.groupId}`
    : 'KO-Runde';
  const table = match.tableNumber ? `, Tisch ${match.tableNumber}` : '';
  return `Spiel „${match.id}“ (${groupName}, Runde ${match.round}${table})`;
}

function groupReference(tournament: Tournament, groupId: string): string {
  const groupName = tournament.groups.find((group) => group.id === groupId)?.name;
  return groupName ? `„${groupName}“ (ID „${groupId}“)` : `„${groupId}“`;
}

function matchSideNames(side: Match['side1'], playersById: Map<string, Tournament['players'][number]>): string {
  const orderedSide = [...side].sort((leftId, rightId) => {
    const leftIsWoman = playersById.get(leftId)?.category === 'women';
    const rightIsWoman = playersById.get(rightId)?.category === 'women';
    return Number(rightIsWoman) - Number(leftIsWoman);
  });
  return orderedSide
    .map((playerId) => {
      const name = playersById.get(playerId)?.name;
      return name?.trim() ? name : playerId;
    })
    .join(' + ');
}

function quotedIds(ids: string[]): string {
  return ids.map((id) => `„${id}“`).join(', ');
}

export function parseTournamentBackup(raw: string): BackupResult {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return { success: false, message: 'Die Datei enthält kein gültiges JSON.' };
  }

  const result = backupSchema.safeParse(input);
  if (!result.success) {
    return {
      success: false,
      message: describeBackupValidationErrors(result.error.issues),
    };
  }

  const tournament: Tournament = {
    ...result.data.tournament,
    matches: result.data.tournament.matches.map((match) =>
      match.side2 === null && match.isBye === undefined
        ? { ...match, isBye: true }
        : match,
    ),
  };
  const playerIds = new Set(tournament.players.map((player) => player.id));
  const playersById = new Map<string, Tournament['players'][number]>();
  tournament.players.forEach((player) => {
    if (!playersById.has(player.id)) playersById.set(player.id, player);
  });
  const duplicateIdDetails: string[] = [];
  const addDuplicateDetails = <T extends { id: string }>(
    label: string,
    items: T[],
    describe: (item: T) => string,
  ) => {
    findDuplicateIdGroups(items).forEach(({ id, entries }) => {
      duplicateIdDetails.push(
        `${label} „${id}“ (${entries.map(({ item, index }) => `Eintrag ${index + 1}: ${describe(item)}`).join('; ')})`,
      );
    });
  };
  addDuplicateDetails(
    'Spieler-ID',
    tournament.players,
    (player) =>
      `${player.name.trim() || player.id} · ${player.category === 'men' ? 'Herren' : 'Damen'} · ${groupReference(tournament, player.groupId)}`,
  );
  addDuplicateDetails('Paar-ID', tournament.pairs, (pair) => {
    const playerName = (id: string) =>
      tournament.players.find((player) => player.id === id)?.name.trim() || id;
    return `${playerName(pair.womenPlayerId)} + ${playerName(pair.menPlayerId)} · ${groupReference(tournament, pair.groupId)}`;
  });
  addDuplicateDetails(
    'Gruppen-ID',
    tournament.groups,
    (group) => group.name.trim() || group.id,
  );
  addDuplicateDetails('Spiel-ID', tournament.matches, (match) => {
    const location = match.groupId
      ? tournament.groups.find((group) => group.id === match.groupId)?.name || `Gruppe ${match.groupId}`
      : 'KO-Runde';
    const table = match.tableNumber ? ` · Tisch ${match.tableNumber}` : '';
    return `${location} · Runde ${match.round}${table} · ${matchSideNames(match.side1, playersById)} gegen ${match.side2 ? matchSideNames(match.side2, playersById) : 'Freilos'}`;
  });
  if (duplicateIdDetails.length) {
    return {
      success: false,
      message: `Die Sicherung enthält doppelte IDs:\n• ${duplicateIdDetails.join('\n• ')}.`,
    };
  }
  const groupIds = new Set(tournament.groups.map((group) => group.id));
  const isUnassignedSetup = tournament.phase === 'setup'
    && tournament.groups.length === 0
    && tournament.matches.length === 0;
  const invalidGroupReferences = [
    ...tournament.players.flatMap((player) =>
      !(isUnassignedSetup && player.groupId === '') && !groupIds.has(player.groupId)
        ? [`Spieler „${player.name || player.id}“ (ID „${player.id}“) verweist auf die nicht vorhandene Gruppe „${player.groupId}“.`]
        : [],
    ),
    ...tournament.pairs.flatMap((pair) =>
      !(isUnassignedSetup && pair.groupId === '') && !groupIds.has(pair.groupId)
        ? [`Paar „${pair.id}“ verweist auf die nicht vorhandene Gruppe „${pair.groupId}“.`]
        : [],
    ),
    ...tournament.matches.flatMap((match) => {
      const invalidGroupStageReference = match.stage === 'group'
        && (match.groupId === null || !groupIds.has(match.groupId));
      const invalidKnockoutGroupReference = match.stage === 'knockout' && match.groupId !== null;
      if (!invalidGroupStageReference && !invalidKnockoutGroupReference) return [];
      const missingGroup = match.groupId ?? 'keine Gruppe';
      return [
        `${matchLocation(match, tournament)} verweist auf eine ungültige Gruppe „${missingGroup}“ für die ${match.stage === 'group' ? 'Gruppenphase' : 'KO-Runde'}.`,
      ];
    }),
  ];
  if (invalidGroupReferences.length) {
    return {
      success: false,
      message: invalidGroupReferences.length === 1
        ? invalidGroupReferences[0]
        : `Die Sicherung enthält mehrere ungültige Gruppenverweise: ${invalidGroupReferences.join('; ')}`,
    };
  }
  const pairsWithMissingPlayers = tournament.pairs.flatMap((pair) => {
    const missingPlayers = [
      { label: 'Männer-ID', id: pair.menPlayerId },
      { label: 'Frauen-ID', id: pair.womenPlayerId },
    ]
      .filter(({ id }) => !playerIds.has(id))
      .map(({ label, id }) => `${label} „${id}“`);
    return missingPlayers.length
      ? [`Paar „${pair.id}“ verweist auf fehlende Spieler-ID(s): ${missingPlayers.join(', ')}`]
      : [];
  });
  if (pairsWithMissingPlayers.length) {
    return {
      success: false,
      message: `Die Sicherung enthält fehlende Spielerdaten: ${pairsWithMissingPlayers.join('; ')}.`,
    };
  }
  const pairsWithMismatchedGroups = tournament.pairs.flatMap((pair) => {
    const pairPlayers = [pair.menPlayerId, pair.womenPlayerId]
      .map((id) => ({ id, player: playersById.get(id)! }));
    const mismatchedPlayers = pairPlayers
      .filter(({ player }) => player.groupId !== pair.groupId)
      .map(({ id, player }) =>
        `${player.name || id} (ID „${id}“, Gruppe ${groupReference(tournament, player.groupId)})`,
      );
    if (!mismatchedPlayers.length) return [];

    const pairNames = pairPlayers.map(({ id, player }) => player.name || id);
    return [{
      message: `Paar „${pair.id}“ (${pairNames.join(' + ')}) ist der Gruppe ${groupReference(tournament, pair.groupId)} zugeordnet, aber ${mismatchedPlayers.length === 1 ? 'Spieler' : 'seine Spieler'} ${mismatchedPlayers.join(' und ')}`,
    }];
  });
  if (pairsWithMismatchedGroups.length) {
    return {
      success: false,
      message: `Paare mit abweichender Gruppenzuordnung: ${pairsWithMismatchedGroups.map(({ message }) => message).join('; ')}.`,
    };
  }
  const pairsWithMismatchedCategories = tournament.pairs.flatMap((pair) => {
    const mismatches = [
      {
        role: 'Männer-Rolle',
        playerId: pair.menPlayerId,
        expectedCategory: 'men',
        actualLabel: 'Damen-Spielerin',
        actualCategory: 'Damen',
      },
      {
        role: 'Frauen-Rolle',
        playerId: pair.womenPlayerId,
        expectedCategory: 'women',
        actualLabel: 'Herren-Spieler',
        actualCategory: 'Herren',
      },
    ].flatMap(({ role, playerId, expectedCategory, actualLabel, actualCategory }) => {
      const player = playersById.get(playerId)!;
      if (player.category === expectedCategory) return [];
      const name = player.name.trim() || playerId;
      const idLabel = role === 'Männer-Rolle' ? 'Männer-ID' : 'Frauen-ID';
      return [`${role} (${idLabel} „${playerId}“) enthält ${actualLabel} „${name}“ (Kategorie: ${actualCategory})`];
    });
    if (!mismatches.length) return [];

    return [
      `Paar „${pair.id}“ hat unpassende Spielerrollen (Männer-ID „${pair.menPlayerId}“, Frauen-ID „${pair.womenPlayerId}“): ${mismatches.join('; ')}`,
    ];
  });
  if (pairsWithMismatchedCategories.length) {
    return {
      success: false,
      message: `${pairsWithMismatchedCategories.join('; ')}.`,
    };
  }
  const pairConflicts = findPairRosterConflicts(tournament);
  if (pairConflicts.length) {
    const pairsById = new Map(tournament.pairs.map((pair) => [pair.id, pair]));
    const playerNameCounts = new Map<string, number>();
    tournament.players.forEach(({ name }) => {
      const displayName = name.trim();
      if (displayName) playerNameCounts.set(displayName, (playerNameCounts.get(displayName) ?? 0) + 1);
    });
    const describeConflictPlayer = (playerId: string) => {
      const name = playersById.get(playerId)?.name.trim();
      if (!name) return playerId;
      return playerNameCounts.get(name)! > 1
        ? `${name} (Spieler-ID „${playerId}“)`
        : name;
    };
    const details = pairConflicts.map(({ playerId, pairIds }) => {
      const conflictingPairs = pairIds.map((pairId) => {
        const pair = pairsById.get(pairId);
        const playerNames = pair
          ? [pair.menPlayerId, pair.womenPlayerId]
            .map(describeConflictPlayer)
          : [];
        const role = pair?.menPlayerId === playerId ? 'Männer-Rolle' : 'Frauen-Rolle';
        return `Paar „${pairId}“${playerNames.length ? ` (${playerNames.join(' + ')}; ${role})` : ''}`;
      });
      const playerName = playersById.get(playerId)?.name.trim() || playerId;
      return `${playerName} (Spieler-ID „${playerId}“) in ${conflictingPairs.join(' und ')}`;
    });
    return {
      success: false,
      message: `Spieler ist mehreren Paaren zugeordnet: ${details.join('; ')}.`,
    };
  }
  const matchesWithMissingPlayers = tournament.matches.flatMap((match) => {
    const sides = [match.side1, match.side2];
    const missingBySide = sides.flatMap((side, index) => {
      const ids = side?.filter((id) => !playerIds.has(id)) ?? [];
      return ids.length ? [`fehlende Spieler-ID(s) auf Seite ${index + 1}: ${quotedIds(ids)}`] : [];
    });
    return missingBySide.length
      ? [`${matchLocation(match, tournament)}: ${missingBySide.join('; ')}`]
      : [];
  });
  if (matchesWithMissingPlayers.length) {
    return {
      success: false,
      message: `Die Sicherung enthält fehlende Spielerdaten: ${matchesWithMissingPlayers.join('; ')}.`,
    };
  }
  const repeatedPlayersInMatch = tournament.matches.find((match) => {
    const participantIds = [...match.side1, ...(match.side2 ?? [])];
    return new Set(participantIds).size !== participantIds.length;
  });
  if (repeatedPlayersInMatch) {
    return {
      success: false,
      message: `${matchLocation(repeatedPlayersInMatch, tournament)} enthält Spieler mehrfach: ${quotedIds([...new Set([...repeatedPlayersInMatch.side1, ...(repeatedPlayersInMatch.side2 ?? [])].filter((id, index, ids) => ids.indexOf(id) !== index))])}.`,
    };
  }
  const registeredPairs = new Map(
    tournament.pairs.map((pair) => [JSON.stringify([pair.menPlayerId, pair.womenPlayerId].sort()), pair]),
  );
  const registeredPlayerIds = new Set(
    tournament.pairs.flatMap((pair) => [pair.menPlayerId, pair.womenPlayerId]),
  );
  const validGroupSide = (match: Match, side: Match['side1']): boolean => {
    if (match.round === 1) {
      const pair = registeredPairs.get(JSON.stringify([...side].sort()));
      return Boolean(pair && pair.groupId === match.groupId);
    }
    const players = side.map((id) => playersById.get(id)!);
    return side.every((id) => registeredPlayerIds.has(id))
      && players.every((player) => player.groupId === match.groupId)
      && players.filter((player) => player.category === 'men').length === 1
      && players.filter((player) => player.category === 'women').length === 1;
  };
  const mismatchedGroupMatchSides = tournament.matches.flatMap((match) => {
    if (match.stage !== 'group') return [];
    return [match.side1, match.side2].flatMap((side, sideIndex) => {
      if (!side || validGroupSide(match, side)) return [];
      const opposingSide = sideIndex === 0 ? match.side2 : match.side1;
      const registeredPair = registeredPairs.get(JSON.stringify([...side].sort()));
      const description = match.round === 1
        ? `entspricht keinem angemeldeten Paar dieser Gruppe${registeredPair ? `; Paar „${registeredPair.id}“ ist Gruppe „${registeredPair.groupId}“ zugeordnet` : ''}`
        : 'ist kein gültiges Mixed-Paar aus angemeldeten Spielern dieser Gruppe';
      return [
        `${matchLocation(match, tournament)}, Seite ${sideIndex + 1} (${matchSideNames(side, playersById)}) gegen ${opposingSide ? matchSideNames(opposingSide, playersById) : 'Freilos'} ${description}`,
      ];
    });
  });
  if (mismatchedGroupMatchSides.length) {
    return {
      success: false,
      message: `Die Sicherung enthält ungültige Gruppenspielseiten: ${mismatchedGroupMatchSides.join('; ')}.`,
    };
  }
  const isValidKnockoutSide = (side: Match['side1']): boolean => {
    const categories = side.map((id) => playersById.get(id)?.category);
    return categories.filter((category) => category === 'men').length === 1
      && categories.filter((category) => category === 'women').length === 1;
  };
  const invalidKnockoutMatch = tournament.matches.find((match) =>
    match.stage === 'knockout'
    && [match.side1, match.side2].some((side) => side !== null && !isValidKnockoutSide(side)),
  );
  if (invalidKnockoutMatch) {
    const invalidSides = [invalidKnockoutMatch.side1, invalidKnockoutMatch.side2]
      .flatMap((side, sideIndex) => side !== null && !isValidKnockoutSide(side)
        ? [`Seite ${sideIndex + 1} (${matchSideNames(side, playersById)}) ist kein gültiges Mixed-Paar`]
        : []);
    return {
      success: false,
      message: `${matchLocation(invalidKnockoutMatch, tournament)}, ${invalidSides.join('; ')}.`,
    };
  }
  const knockoutPlayerNotQualified = tournament.matches.find((match) =>
    match.stage === 'knockout'
    && [...match.side1, ...(match.side2 ?? [])].some((id) => !tournament.qualifiedIds.includes(id)),
  );
  if (knockoutPlayerNotQualified) {
    const invalidIds = [...new Set([...knockoutPlayerNotQualified.side1, ...(knockoutPlayerNotQualified.side2 ?? [])]
      .filter((id) => !tournament.qualifiedIds.includes(id)))];
    const invalidPlayers = invalidIds.map((id) => {
      const name = playersById.get(id)?.name.trim() || id;
      return `${name} (Spieler-ID „${id}“)`;
    });
    return {
      success: false,
      message: `${matchLocation(knockoutPlayerNotQualified, tournament)} enthält nicht qualifizierte Spieler: ${invalidPlayers.join(', ')}.`,
    };
  }
  const scheduleConflict = findPlayerScheduleConflict(tournament.matches);
  if (scheduleConflict) {
    return {
      success: false,
      message: `${playersById.get(scheduleConflict.playerId)?.name || scheduleConflict.playerId} (Spieler-ID „${scheduleConflict.playerId}“) ist in derselben ${scheduleConflict.stage === 'group' ? 'Gruppen-' : 'KO-'}Runde ${scheduleConflict.round} mehrfach angesetzt: ${scheduleConflict.matchIds.map((id) => `Spiel „${id}“`).join(' und ')}.`,
    };
  }
  const inconsistentMatch = tournament.matches.find((match) =>
    !matchResultIsConsistent(match as Tournament['matches'][number]),
  );
  if (inconsistentMatch) {
    const match = inconsistentMatch as Tournament['matches'][number];
    return {
      success: false,
      message: `Die Sicherung enthält ein widersprüchliches Spielergebnis bei ${matchLocation(match, tournament)} zwischen ${matchSideNames(match.side1, playersById)} und ${match.side2 ? matchSideNames(match.side2, playersById) : 'Freilos'}: ${matchResultInconsistency(match)}`,
    };
  }
  const knockoutRounds = [...new Set(
    tournament.matches
      .filter((match) => match.stage === 'knockout')
      .map((match) => match.round),
  )].sort((a, b) => a - b);
  if (knockoutRounds.length && knockoutRounds[0] !== 1) {
    return {
      success: false,
      message: `Die KO-Runden beginnen nicht mit Runde 1 (erste vorhandene Runde: ${knockoutRounds[0]}).`,
    };
  }
  const knockoutRoundGap = knockoutRounds.slice(1).find((round, index) =>
    round !== knockoutRounds[index] + 1,
  );
  if (knockoutRoundGap !== undefined) {
    const previousRound = knockoutRounds[knockoutRounds.indexOf(knockoutRoundGap) - 1];
    return {
      success: false,
      message: `Die KO-Runden sind nicht lückenlos nummeriert: Auf Runde ${previousRound} folgt Runde ${knockoutRoundGap}.`,
    };
  }
  const invalidKnockoutProgression = knockoutRounds.slice(1).flatMap((round, index) => {
    const previousRound = knockoutRounds[index];
    const previousMatches = tournament.matches.filter((match) =>
      match.stage === 'knockout' && match.round === previousRound && !match.isThirdPlace,
    );
    const advancedPlayerIds = new Set<string>();
    const thirdPlacePlayerIds = new Set<string>();
    previousMatches.forEach((match) => {
      if (match.status !== 'completed' || match.winnerSide === null) return;
      const winner = match.winnerSide === 1 ? match.side1 : match.side2;
      const loser = match.winnerSide === 1 ? match.side2 : match.side1;
      winner?.forEach((id) => advancedPlayerIds.add(id));
      if (!match.isBye) loser?.forEach((id) => thirdPlacePlayerIds.add(id));
    });
    return tournament.matches
      .filter((match) => match.stage === 'knockout' && match.round === round)
      .flatMap((match) => {
        const eligiblePlayerIds = match.isThirdPlace ? thirdPlacePlayerIds : advancedPlayerIds;
        const invalidIds = [...new Set([...match.side1, ...(match.side2 ?? [])]
          .filter((id) => !eligiblePlayerIds.has(id)))];
        return invalidIds.length ? [{ match, invalidIds }] : [];
      });
  })[0];
  if (invalidKnockoutProgression) {
    const invalidPlayers = invalidKnockoutProgression.invalidIds.map((id) => {
      const name = playersById.get(id)?.name.trim() || id;
      return `${name} (Spieler-ID „${id}“)`;
    });
    return {
      success: false,
      message: `${matchLocation(invalidKnockoutProgression.match, tournament)} enthält Spieler, die nicht aus der vorherigen KO-Runde hervorgegangen sind: ${invalidPlayers.join(', ')}.`,
    };
  }
  const incompleteKnockoutProgression = knockoutRounds.slice(1).flatMap((round, index) => {
    const previousRound = knockoutRounds[index];
    const previousMatches = tournament.matches.filter((match) =>
      match.stage === 'knockout'
      && match.round === previousRound
      && !match.isThirdPlace
      && match.status === 'completed'
      && match.winnerSide !== null,
    );
    const expectedCounts = new Map<string, number>();
    previousMatches.forEach((match) => {
      const winners = match.winnerSide === 1 ? match.side1 : match.side2;
      winners?.forEach((id) => expectedCounts.set(id, (expectedCounts.get(id) ?? 0) + 1));
    });
    const nextTitleMatches = tournament.matches.filter((match) =>
      match.stage === 'knockout' && match.round === round && !match.isThirdPlace,
    );
    const actualCounts = new Map<string, number>();
    nextTitleMatches.forEach((match) => {
      [...match.side1, ...(match.side2 ?? [])].forEach((id) =>
        actualCounts.set(id, (actualCounts.get(id) ?? 0) + 1),
      );
    });
    const missingIds = [...expectedCounts]
      .flatMap(([id, expectedCount]) =>
        Array.from({ length: Math.max(0, expectedCount - (actualCounts.get(id) ?? 0)) }, () => id),
      );
    const repeatedIds = [...actualCounts]
      .flatMap(([id, actualCount]) =>
        Array.from({ length: Math.max(0, actualCount - (expectedCounts.get(id) ?? 0)) }, () => id),
      );
    return missingIds.length || repeatedIds.length
      ? [{ round, missingIds, repeatedIds }]
      : [];
  })[0];
  if (incompleteKnockoutProgression) {
    const details = [
      incompleteKnockoutProgression.missingIds.length
        ? `fehlende Sieger-Spieler-ID(s): ${quotedIds(incompleteKnockoutProgression.missingIds)}`
        : '',
      incompleteKnockoutProgression.repeatedIds.length
        ? `nicht genau einmal übernommene Spieler-ID(s): ${quotedIds(incompleteKnockoutProgression.repeatedIds)}`
        : '',
    ].filter(Boolean).join('; ');
    return {
      success: false,
      message: `Die KO-Titelrunde ${incompleteKnockoutProgression.round} übernimmt nicht alle Sieger der vorherigen Runde genau einmal: ${details}.`,
    };
  }
  if (tournament.qualifiedIds.some((id) => !playerIds.has(id))) {
    const missingIds = [...new Set(tournament.qualifiedIds.filter((id) => !playerIds.has(id)))];
    return { success: false, message: `Die KO-Qualifikation verweist auf fehlende Spieler-ID(s): ${quotedIds(missingIds)}.` };
  }

  return { success: true, tournament: tournament as Tournament };
}

export type MissingPairBackupPlayer = {
  missingPlayerId: string;
  placeholderId: string;
  category: 'men' | 'women';
  groupId: string;
  pairIds: string[];
};

export type RepairableTournamentBackupResult =
  | { success: false; message: string }
  | { success: true; tournament: Tournament; missingPairPlayers: MissingPairBackupPlayer[] };

function parseBackupForPairRepairFailure(raw: string): RepairableTournamentBackupResult {
  const parsed = parseTournamentBackup(raw);
  return parsed.success
    ? { ...parsed, missingPairPlayers: [] }
    : parsed;
}

/**
 * Parses a backup for preview when its only repairable issue is a missing roster
 * member referenced by a registered pair. Temporary players exist only in this
 * preview result; they are never imported or saved.
 */
export function parseTournamentBackupForPairRepair(raw: string): RepairableTournamentBackupResult {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return parseBackupForPairRepairFailure(raw);
  }

  const result = backupSchema.safeParse(input);
  if (!result.success) return parseBackupForPairRepairFailure(raw);

  const players = result.data.tournament.players;
  const playerIds = new Set(players.map(({ id }) => id));
  const missingById = new Map<string, MissingPairBackupPlayer>();
  for (const pair of result.data.tournament.pairs) {
    for (const { playerId, category } of [
      { playerId: pair.menPlayerId, category: 'men' as const },
      { playerId: pair.womenPlayerId, category: 'women' as const },
    ]) {
      if (playerIds.has(playerId)) continue;
      const existing = missingById.get(playerId);
      if (existing) {
        if (existing.category !== category || existing.groupId !== pair.groupId) {
          return parseBackupForPairRepairFailure(raw);
        }
        if (!existing.pairIds.includes(pair.id)) existing.pairIds.push(pair.id);
        continue;
      }
      const placeholderId = playerId;
      missingById.set(playerId, {
        missingPlayerId: playerId,
        placeholderId,
        category,
        groupId: pair.groupId,
        pairIds: [pair.id],
      });
    }
  }

  const missingPairPlayers = [...missingById.values()];
  if (!missingPairPlayers.length) {
    const parsed = parseTournamentBackup(raw);
    return parsed.success
      ? { ...parsed, missingPairPlayers: [] }
      : parsed;
  }

  const previewBackup = {
    ...result.data,
    tournament: {
      ...result.data.tournament,
      players: [
        ...players,
        ...missingPairPlayers.map((missing) => ({
          id: missing.placeholderId,
          name: `Fehlender Spieler (${missing.missingPlayerId})`,
          category: missing.category,
          groupId: missing.groupId,
        })),
      ],
    },
  };
  const parsed = parseTournamentBackup(JSON.stringify(previewBackup));
  return parsed.success
    ? { ...parsed, missingPairPlayers }
    : parsed;
}

export type RepairTournamentBackupResult =
  | { success: true; raw: string; tournament: Tournament }
  | { success: false; message: string };

/**
 * Replaces each missing pair member's ID throughout the backup, then validates
 * the resulting original backup before returning it for import.
 */
export function repairTournamentBackupPairPlayers(
  raw: string,
  replacements: Record<string, string>,
): RepairTournamentBackupResult {
  const repairable = parseTournamentBackupForPairRepair(raw);
  if (!repairable.success) return repairable;
  if (!repairable.missingPairPlayers.length) {
    return { success: false, message: 'Die Sicherung enthält keine fehlenden Paarmitglieder.' };
  }

  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return { success: false, message: 'Die Datei enthält kein gültiges JSON.' };
  }
  const original = backupSchema.safeParse(input);
  if (!original.success) {
    const parsed = parseTournamentBackup(raw);
    return parsed.success
      ? { success: false, message: 'Die Sicherung konnte nicht geprüft werden.' }
      : parsed;
  }

  const playerById = new Map(original.data.tournament.players.map((player) => [player.id, player]));
  const replacementByMissingId = new Map<string, string>();
  for (const missing of repairable.missingPairPlayers) {
    const replacementId = replacements[missing.placeholderId];
    const replacement = replacementId ? playerById.get(replacementId) : undefined;
    if (!replacement || replacement.category !== missing.category || replacement.groupId !== missing.groupId) {
      return {
        success: false,
        message: `Wähle für die fehlende ${missing.category === 'men' ? 'Herren-' : 'Damen-'}Spielperson eine Person derselben Gruppe aus.`,
      };
    }
    replacementByMissingId.set(missing.missingPlayerId, replacementId);
  }

  const backup = input as {
    tournament: {
      pairs: Array<{ menPlayerId: string; womenPlayerId: string }>;
      matches: Array<{
        side1: [string, string];
        side2: [string, string] | null;
      }>;
      qualifiedIds: string[];
    };
  };
  const replaceId = (id: string) => replacementByMissingId.get(id) ?? id;
  backup.tournament.pairs = backup.tournament.pairs.map((pair) => ({
    ...pair,
    menPlayerId: replaceId(pair.menPlayerId),
    womenPlayerId: replaceId(pair.womenPlayerId),
  }));
  backup.tournament.matches = backup.tournament.matches.map((match) => ({
    ...match,
    side1: match.side1.map(replaceId) as [string, string],
    side2: match.side2 ? match.side2.map(replaceId) as [string, string] : null,
  }));
  backup.tournament.qualifiedIds = backup.tournament.qualifiedIds.map(replaceId);

  const repairedRaw = JSON.stringify(input);
  const parsed = parseTournamentBackup(repairedRaw);
  return parsed.success
    ? { success: true, raw: repairedRaw, tournament: parsed.tournament }
    : parsed;
}

export const RECOVERY_STORAGE_KEY = 'tt-turnier-recovery-v1';
export const MAX_RECOVERY_COPIES = 5;

export type TournamentRecoveryCopy = { savedAt: string; raw: string };
export type TournamentRecoveryHistory = {
  copies: TournamentRecoveryCopy[];
  unreadableCount: number;
};

function compareRecoveryCopies(a: TournamentRecoveryCopy, b: TournamentRecoveryCopy): number {
  const aTimestamp = Date.parse(a.savedAt);
  const bTimestamp = Date.parse(b.savedAt);
  const aIsValid = Number.isFinite(aTimestamp);
  const bIsValid = Number.isFinite(bTimestamp);

  // Invalid dates go last; equal dates (including equivalent offsets) keep their input order.
  if (!aIsValid || !bIsValid) {
    if (aIsValid === bIsValid) return 0;
    return aIsValid ? -1 : 1;
  }
  return bTimestamp - aTimestamp;
}

function sortRecoveryCopies(copies: TournamentRecoveryCopy[]): TournamentRecoveryCopy[] {
  return [...copies].sort(compareRecoveryCopies);
}

export function loadTournamentRecoveryHistory(
  storage: Pick<Storage, 'getItem'>,
): TournamentRecoveryHistory {
  try {
    const stored = storage.getItem(RECOVERY_STORAGE_KEY);
    if (!stored) return { copies: [], unreadableCount: 0 };
    let parsed: unknown;
    try {
      parsed = JSON.parse(stored);
    } catch {
      return parseTournamentBackup(stored).success
        ? {
          copies: [{ savedAt: backupExportedAt(stored) ?? new Date(0).toISOString(), raw: stored }],
          unreadableCount: 0,
        }
        : { copies: [], unreadableCount: 1 };
    }
    if (!Array.isArray(parsed)) {
      return parseTournamentBackup(stored).success
        ? {
          copies: [{ savedAt: backupExportedAt(stored) ?? new Date(0).toISOString(), raw: stored }],
          unreadableCount: 0,
        }
        : { copies: [], unreadableCount: 1 };
    }
    let unreadableCount = 0;
    const copies = parsed.flatMap((entry): TournamentRecoveryCopy[] => {
      if (!entry || typeof entry !== 'object' || typeof entry.savedAt !== 'string' || typeof entry.raw !== 'string') {
        unreadableCount += 1;
        return [];
      }
      if (!parseTournamentBackup(entry.raw).success) {
        unreadableCount += 1;
        return [];
      }
      return [{ savedAt: entry.savedAt, raw: entry.raw }];
    });
    return {
      copies: sortRecoveryCopies(copies).slice(0, MAX_RECOVERY_COPIES),
      unreadableCount,
    };
  } catch {
    return { copies: [], unreadableCount: 0 };
  }
}

export function loadTournamentRecoveryCopies(storage: Pick<Storage, 'getItem'>): TournamentRecoveryCopy[] {
  return loadTournamentRecoveryHistory(storage).copies;
}

export function recoveryCopyThatWouldBeRemoved(
  copies: TournamentRecoveryCopy[],
): TournamentRecoveryCopy | null {
  return copies.length >= MAX_RECOVERY_COPIES
    ? sortRecoveryCopies(copies)[MAX_RECOVERY_COPIES - 1] ?? null
    : null;
}

function recoveryFileNamePart(value: string): string {
  const safeName = Array.from(value.normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[. -]+$/g, ''))
    .slice(0, 80)
    .join('');
  return safeName || 'ohne-namen';
}

function recoveryFileTimestamp(savedAt: string): string {
  const timestamp = Date.parse(savedAt);
  if (!Number.isFinite(timestamp)) return 'unbekannt';
  return new Date(timestamp).toISOString()
    .replace('T', '-')
    .replace(/:/g, '-')
    .replace(/\.(\d{3})Z$/, '-$1');
}

export function recoveryCopyDownload(
  copy: TournamentRecoveryCopy,
  copyNumber?: number,
): { raw: string; fileName: string } | null {
  const parsed = parseTournamentBackup(copy.raw);
  if (!parsed.success) return null;
  const copyNumberSuffix = copyNumber === undefined
    ? ''
    : `-kopie-${String(copyNumber).padStart(2, '0')}`;
  return {
    raw: copy.raw,
    fileName: `turnier-wiederherstellung-${recoveryFileNamePart(parsed.tournament.name)}-${recoveryFileTimestamp(copy.savedAt)}${copyNumberSuffix}.json`,
  };
}

export function recoveryHistoryDownload(
  copies: TournamentRecoveryCopy[],
  exportedAt = new Date().toISOString(),
): { bytes: ArrayBuffer; fileName: string } | null {
  if (copies.length === 0) return null;

  if (copies.some((copy) => !parseTournamentBackup(copy.raw).success)) return null;

  const files = sortRecoveryCopies(copies).map((copy, index) => {
    const date = copy.savedAt.slice(0, 10).replace(/[^0-9-]/g, '') || 'unbekannt';
    return {
      name: `wiederherstellung-${String(index + 1).padStart(2, '0')}-${date}.json`,
      bytes: new TextEncoder().encode(copy.raw),
      savedAt: copy.savedAt,
    };
  });
  const zip = createStoredZip(files);
  return {
    bytes: zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) as ArrayBuffer,
    fileName: `turnier-wiederherstellungsverlauf-${exportedAt.slice(0, 10)}.zip`,
  };
}

export type ImportedRecoveryCopy = TournamentRecoveryCopy & {
  fileName: string;
  tournament: Tournament;
};

export type RecoveryHistoryArchiveResult =
  | { success: true; copies: ImportedRecoveryCopy[] }
  | { success: false; message: string };

export function parseRecoveryHistoryArchive(buffer: ArrayBuffer): RecoveryHistoryArchiveResult {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const invalidArchive = (): RecoveryHistoryArchiveResult => ({
    success: false,
    message: 'Der Wiederherstellungsverlauf ist ungültig oder enthält keine gültigen Sicherungskopien.',
  });
  if (bytes.length < 22 || bytes.length > 64 * 1024 * 1024) return invalidArchive();

  const endOffset = (() => {
    const firstPossibleOffset = Math.max(0, bytes.length - 65_557);
    for (let offset = bytes.length - 22; offset >= firstPossibleOffset; offset -= 1) {
      if (view.getUint32(offset, true) !== 0x06054b50) continue;
      const commentLength = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLength === bytes.length) return offset;
    }
    return -1;
  })();
  if (endOffset < 0) return invalidArchive();

  const diskNumber = view.getUint16(endOffset + 4, true);
  const centralDirectoryDisk = view.getUint16(endOffset + 6, true);
  const entriesOnDisk = view.getUint16(endOffset + 8, true);
  const entryCount = view.getUint16(endOffset + 10, true);
  const centralDirectorySize = view.getUint32(endOffset + 12, true);
  const centralDirectoryOffset = view.getUint32(endOffset + 16, true);
  if (
    diskNumber !== 0
    || centralDirectoryDisk !== 0
    || entriesOnDisk !== entryCount
    || entryCount < 1
    || entryCount > MAX_RECOVERY_COPIES
    || centralDirectoryOffset + centralDirectorySize !== endOffset
  ) return invalidArchive();

  const decoder = new TextDecoder('utf-8', { fatal: true });
  const copies: ImportedRecoveryCopy[] = [];
  const fileNames = new Set<string>();
  let offset = centralDirectoryOffset;
  let totalUncompressedBytes = 0;
  try {
    for (let index = 0; index < entryCount; index += 1) {
      if (offset + 46 > endOffset || view.getUint32(offset, true) !== 0x02014b50) return invalidArchive();
      const flags = view.getUint16(offset + 8, true);
      const compressionMethod = view.getUint16(offset + 10, true);
      const dosTime = view.getUint16(offset + 12, true);
      const dosDate = view.getUint16(offset + 14, true);
      const expectedCrc = view.getUint32(offset + 16, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const uncompressedSize = view.getUint32(offset + 24, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const commentLength = view.getUint16(offset + 32, true);
      const diskStart = view.getUint16(offset + 34, true);
      const localOffset = view.getUint32(offset + 42, true);
      const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
      if (
        entryEnd > endOffset
        || (flags & 0x0809) !== 0x0800
        || compressionMethod !== 0
        || diskStart !== 0
        || compressedSize !== uncompressedSize
        || uncompressedSize > 16 * 1024 * 1024
      ) return invalidArchive();

      const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
      const fileName = decoder.decode(nameBytes);
      if (
        !/^wiederherstellung-\d{2}-(?:\d{4}-\d{2}-\d{2}|[0-9-]{1,10}|unbekannt)\.json$/.test(fileName)
        || fileNames.has(fileName)
      ) return invalidArchive();
      fileNames.add(fileName);

      if (localOffset + 30 > centralDirectoryOffset || view.getUint32(localOffset, true) !== 0x04034b50) return invalidArchive();
      const localFlags = view.getUint16(localOffset + 6, true);
      const localCompressionMethod = view.getUint16(localOffset + 8, true);
      const localCrc = view.getUint32(localOffset + 14, true);
      const localCompressedSize = view.getUint32(localOffset + 18, true);
      const localUncompressedSize = view.getUint32(localOffset + 22, true);
      const localNameLength = view.getUint16(localOffset + 26, true);
      const localExtraLength = view.getUint16(localOffset + 28, true);
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataOffset + compressedSize;
      if (
        localFlags !== flags
        || localCompressionMethod !== compressionMethod
        || localCrc !== expectedCrc
        || localCompressedSize !== compressedSize
        || localUncompressedSize !== uncompressedSize
        || localNameLength !== nameLength
        || dataEnd > centralDirectoryOffset
        || !bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength).every((byte, nameIndex) => byte === nameBytes[nameIndex])
      ) return invalidArchive();
      totalUncompressedBytes += uncompressedSize;
      if (totalUncompressedBytes > 64 * 1024 * 1024) return invalidArchive();

      const raw = decoder.decode(bytes.subarray(dataOffset, dataEnd));
      const parsed = parseTournamentBackup(raw);
      if (!parsed.success || crc32(bytes.subarray(dataOffset, dataEnd)) !== expectedCrc) return invalidArchive();
      const zipYear = 1980 + ((dosDate >> 9) & 0x7f);
      const zipMonth = (dosDate >> 5) & 0x0f;
      const zipDay = dosDate & 0x1f;
      const zipHour = (dosTime >> 11) & 0x1f;
      const zipMinute = (dosTime >> 5) & 0x3f;
      const zipSecond = (dosTime & 0x1f) * 2;
      const zipSavedAt = new Date(zipYear, zipMonth - 1, zipDay, zipHour, zipMinute, zipSecond);
      const hasValidZipTimestamp = /-\d{4}-\d{2}-\d{2}\.json$/.test(fileName)
        && zipMonth >= 1
        && zipMonth <= 12
        && zipDay >= 1
        && zipDay <= 31
        && zipHour <= 23
        && zipMinute <= 59
        && zipSecond <= 59
        && zipSavedAt.getFullYear() === zipYear
        && zipSavedAt.getMonth() === zipMonth - 1
        && zipSavedAt.getDate() === zipDay;
      copies.push({
        savedAt: hasValidZipTimestamp ? zipSavedAt.toISOString() : backupExportedAt(raw) ?? new Date(0).toISOString(),
        raw,
        fileName,
        tournament: parsed.tournament,
      });
      offset = entryEnd;
    }
  } catch {
    return invalidArchive();
  }
  if (offset !== endOffset || copies.length !== entryCount) return invalidArchive();
  return { success: true, copies };
}

type RecoveryZipFile = { name: string; bytes: Uint8Array; savedAt: string };

function createStoredZip(files: RecoveryZipFile[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;

  for (const file of files) {
    const name = encoder.encode(file.name);
    const crc = crc32(file.bytes);
    const { dosDate, dosTime } = zipDateTime(file.savedAt);
    const localHeader = new Uint8Array(30 + name.length);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, dosTime, true);
    localView.setUint16(12, dosDate, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, file.bytes.length, true);
    localView.setUint32(22, file.bytes.length, true);
    localView.setUint16(26, name.length, true);
    localView.setUint16(28, 0, true);
    localHeader.set(name, 30);
    localParts.push(localHeader, file.bytes);

    const centralHeader = new Uint8Array(46 + name.length);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, dosTime, true);
    centralView.setUint16(14, dosDate, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, file.bytes.length, true);
    centralView.setUint32(24, file.bytes.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, localOffset, true);
    centralHeader.set(name, 46);
    centralParts.push(centralHeader);

    localOffset += localHeader.length + file.bytes.length;
  }

  const centralSize = centralParts.reduce((size, part) => size + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, localOffset, true);
  endView.setUint16(20, 0, true);

  const result = new Uint8Array(localOffset + centralSize + end.length);
  let offset = 0;
  for (const part of [...localParts, ...centralParts, end]) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipDateTime(value: string): { dosDate: number; dosTime: number } {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return { dosDate: 0x0021, dosTime: 0 };
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  return {
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
  };
}

export type RecoveryCopyResult =
  | { success: true; raw: string }
  | { success: false; message: string };

export function saveTournamentRecoveryCopy(
  tournament: Tournament,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): RecoveryCopyResult {
  const parsed = parseTournamentBackup(JSON.stringify(createTournamentBackup(tournament)));
  if (!parsed.success) {
    return {
      success: false,
      message: 'Das aktuelle Turnier ist ungültig und konnte nicht als Wiederherstellungskopie gespeichert werden. Es wurde nichts ersetzt.',
    };
  }

  try {
    const copies = loadTournamentRecoveryHistory(storage).copies;
    const newestSavedAt = copies.reduce((newest, copy) => {
      const timestamp = Date.parse(copy.savedAt);
      return Number.isFinite(timestamp) ? Math.max(newest, timestamp) : newest;
    }, 0);
    const savedAt = new Date(Math.max(Date.now(), newestSavedAt + 1)).toISOString();
    const raw = JSON.stringify(createTournamentBackup(tournament, savedAt));
    storage.setItem(RECOVERY_STORAGE_KEY, JSON.stringify([
      { savedAt, raw },
      ...copies,
    ].slice(0, MAX_RECOVERY_COPIES)));
    return { success: true, raw };
  } catch {
    return {
      success: false,
      message: 'Die Wiederherstellungskopie konnte nicht gespeichert werden. Es wurde nichts ersetzt. Prüfe den freien Speicherplatz und versuche es erneut, sobald der Speicher wieder verfügbar ist.',
    };
  }
}

export type TournamentBackupImportResult =
  | { success: true; imported: boolean }
  | { success: true; imported: false; requiresNameReview: true; similarNameWarnings: SimilarBackupPlayerName[] }
  | { success: false; message: string };

export function importTournamentBackup(
  raw: string,
  currentTournament: Tournament,
  onImport: (tournament: Tournament) => void | boolean | 'conflict',
  confirmReplacement: (message: string) => boolean,
  beforeImport?: (currentTournament: Tournament) => void | 'conflict',
  allowSimilarNameWarnings = false,
): TournamentBackupImportResult {
  const parsed = parseTournamentBackup(raw);
  if (!parsed.success) return parsed;

  const similarNameWarnings = findSimilarBackupPlayerNames(currentTournament, parsed.tournament);
  if (similarNameWarnings.length > 0 && !allowSimilarNameWarnings) {
    return { success: true, imported: false, requiresNameReview: true, similarNameWarnings };
  }

  const hasData = currentTournament.players.length > 0
    || currentTournament.pairs.length > 0
    || currentTournament.matches.length > 0;
  if (
    hasData
    && !confirmReplacement(
      'Die aktuelle Turnierdatei wird durch die Sicherung ersetzt. Vorher am besten eine Sicherung herunterladen. Fortfahren?',
    )
  ) {
    return { success: true, imported: false };
  }

  try {
    if (beforeImport?.(currentTournament) === 'conflict') {
      return {
        success: false,
        message: 'Eine neuere Turnierfassung wurde in einem anderen Tab gespeichert. Deine Sicherung wurde nicht eingespielt; die neuere Fassung bleibt erhalten. Nutze eine der folgenden Aktionen, um die neuere Fassung zu prüfen oder zu laden. Danach kannst du die Sicherung erneut laden.',
      };
    }
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error
        ? error.message
        : 'Die Wiederherstellungskopie konnte nicht gespeichert werden. Es wurde nichts ersetzt.',
    };
  }

  const importResult = onImport(parsed.tournament);
  if (importResult === 'conflict') {
    return {
      success: false,
      message: 'Eine neuere Turnierfassung wurde in einem anderen Tab gespeichert. Deine Sicherung wurde nicht eingespielt; die neuere Fassung bleibt erhalten. Nutze eine der folgenden Aktionen, um die neuere Fassung zu prüfen oder zu laden. Danach kannst du die Sicherung erneut laden.',
    };
  }
  if (importResult === false) {
    return {
      success: false,
      message: 'Das importierte Turnier konnte nicht gespeichert werden. Das bisherige Turnier bleibt aktiv. Prüfe den freien Speicherplatz und versuche es erneut, sobald der Speicher wieder verfügbar ist.',
    };
  }
  return { success: true, imported: true };
}
