import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import { Route, Switch, useLocation, Router as WouterRouter, Link } from 'wouter';
import { Activity, CalendarDays, Check, ChevronDown, ChevronRight, CircleHelp, ClipboardList, Clock3, Copy, Crown, Download, ExternalLink, FileCog, Flag, ListChecks, Maximize2, Monitor as MonitorIcon, PanelLeftClose, PanelLeftOpen, Pencil, Play, Plus, Printer, Settings2, Shuffle, Table2, Trophy, Users, X, Trash2 } from 'lucide-react';
import {
  blankTournament,
  abortMatch as abortMatchState,
  bracketProgress,
  createGroupSchedule,
  createKnockoutMatches,
  createSampleGroupPhase,
  currentRoundNumber,
  duplicateTournament,
  findLikelyPlayerNameMatches,
  findPlayerNameSuggestions,
  findMissingPairPlayers,
  findMissingPairPlayerReferences,
  findPairRosterConflicts,
  mixedSideInDisplayOrder,
  matchesForCurrentRound,
  pairMixedPlayers,
  partnerHistoryFor,
  parseSetScoreInput,
  playerById,
  playerNameDuplicateKey,
  qualifiedMixedTeams,
  removePairAndOrphanedPlayers,
  removeTournamentWorkspace,
  reapplySelectedLocalMatchChanges,
  restoreMissingPairPlayer,
  resolveBestOfThree,
  resizeGroupSchedule,
  schleiferlFor,
  listTournamentWorkspaceStorageRecords,
  parseTournamentWorkspaceIndex,
  selectTournamentWorkspace,
  upsertTournamentWorkspace,
  standingsFor,
  teamLabel,
  updateRegisteredPair,
  type Group,
  type Match,
  type MatchSide,
  type Player,
  type PairPlayerDetails,
  type RegisteredPair,
  type SetScore,
  type Tournament,
  type TournamentWorkspaceIndex,
} from '@/lib/tournament';
import {
  createTournamentBackup,
  backupExportedAt,
  compareTournamentSettings,
  compareTournamentContents,
  filterBackupDifferences,
  findSimilarBackupPlayerNames,
  importTournamentBackup,
  loadTournamentRecoveryCopies,
  loadTournamentRecoveryHistory,
  MAX_RECOVERY_COPIES,
  parseTournamentBackupForPairRepair,
  parseLegacyTournament,
  parseStoredTournament,
  parseTournamentBackup,
  parseRecoveryHistoryArchive,
  recoveryCopyThatWouldBeRemoved,
  repairTournamentBackupPairPlayers,
  recoveryCopyDownload,
  recoveryHistoryDownload,
  saveTournamentRecoveryCopy,
  type BackupChangeStatusFilter,
  type ImportedRecoveryCopy,
  type MissingPairBackupPlayer,
} from '@/lib/backup';
import { parsePairHtmlTables, type PairImportRow, type PairImportTable } from '@/lib/pair-import';

const STORAGE_KEY = 'tt-turnier-state-v2';
const LEGACY_STORAGE_KEY = 'tt-turnier-state-v1';
const WORKSPACE_INDEX_KEY = 'tt-turnier-workspaces-v1';
const WORKSPACE_TOURNAMENT_PREFIX = 'tt-turnier-tournament-v1-';
const workspaceTournamentKey = (id: string) => `${WORKSPACE_TOURNAMENT_PREFIX}${encodeURIComponent(id)}`;
const releaseNotesUrl = import.meta.env.VITE_RELEASE_NOTES_URL;
const DESKTOP_UPDATE_COOLDOWN_STORAGE_KEY = 'tt-turnier-update-rate-limit-until-v1';
const DESKTOP_UPDATE_RATE_LIMIT_COOLDOWN_MS = 60_000;
let desktopUpdateCooldownUntil = 0;
let desktopUpdateRequestGeneration = 0;
function loadDesktopUpdateCooldownUntil() {
  try {
    const storedValue = localStorage.getItem(DESKTOP_UPDATE_COOLDOWN_STORAGE_KEY);
    const storedDeadline = storedValue === null ? 0 : Number(storedValue);
    if (Number.isFinite(storedDeadline) && storedDeadline > Date.now()) return storedDeadline;
    localStorage.removeItem(DESKTOP_UPDATE_COOLDOWN_STORAGE_KEY);
  } catch {
    // A failed preference read should not prevent Settings from opening.
  }
  return 0;
}
function saveDesktopUpdateCooldownUntil(deadline: number) {
  desktopUpdateCooldownUntil = deadline;
  try {
    if (deadline > 0) localStorage.setItem(DESKTOP_UPDATE_COOLDOWN_STORAGE_KEY, String(deadline));
    else localStorage.removeItem(DESKTOP_UPDATE_COOLDOWN_STORAGE_KEY);
  } catch {
    // The in-memory cooldown still applies for this app session.
  }
}
const today = new Date().toISOString().slice(0, 10);
const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const splitPairNames = (line: string) => line.split(/;|\||\t/).map((name) => name.trim());
const pairPasteHeaderCategory = (value: string): 'men' | 'women' | null => {
  const normalized = value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase('de-DE')
    .replace(/[^a-z0-9]/g, '');
  const menHeaders = new Set([
    'herr', 'herren', 'herrenfeld', 'herrenspieler', 'herrenfeldspieler', 'herrenname',
    'spieler', 'spielername', 'namem', 'namemen', 'nameherr', 'nameherren',
    'mann', 'maenner', 'maennlich', 'men', 'man', 'male', 'mensplayer',
  ]);
  const womenHeaders = new Set([
    'dame', 'damen', 'damenfeld', 'damenspielerin', 'damenfeldspielerin', 'damenfeldspieler',
    'damenname', 'spielerin', 'spielerinnen', 'spielerinnenname', 'namew', 'namewomen',
    'namedame', 'namedamen', 'frau', 'frauen', 'weiblich', 'women', 'woman', 'female',
    'womensplayer',
  ]);
  if (menHeaders.has(normalized)) return 'men';
  if (womenHeaders.has(normalized)) return 'women';
  return null;
};
function parsePairPasteRows(pasted: string) {
  const rows = pasted.split(/\r\n|\n|\r/).flatMap((line, index) => line.trim()
    ? [{ lineNumber: index + 1, names: splitPairNames(line) }]
    : []);
  const firstRow = rows[0];
  const isHeader = firstRow?.names.length === 2
    && pairPasteHeaderCategory(firstRow.names[0]) === 'men'
    && pairPasteHeaderCategory(firstRow.names[1]) === 'women';
  return isHeader ? rows.slice(1) : rows;
}
function downloadTournamentBackup(tournament: Tournament) {
  const backup = createTournamentBackup(tournament);
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `turnier-sicherung-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  URL.revokeObjectURL(url);
}
function downloadCorrectedTournamentBackup(raw: string) {
  const blob = new Blob([raw], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `turnier-sicherung-repariert-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function downloadUnreadableTournamentData(raw: string) {
  const blob = new Blob([raw], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `turnierdaten-unlesbar-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      textarea.remove();
    }
  }
}
function getInstallerFileName(downloadUrl: string): string | null {
  try {
    const fileName = decodeURIComponent(new URL(downloadUrl).pathname.split('/').pop() ?? '');
    return fileName || null;
  } catch {
    return null;
  }
}
function quotePowerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
const dateTimeLabel = (value: string | null) => {
  if (!value) return 'Zeitpunkt nicht angegeben';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? 'Zeitpunkt nicht angegeben'
    : new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(parsed);
};
const dateLabel = (date: string) => {
  if (!date) return 'Noch kein Datum';
  const parsed = new Date(`${date}T12:00:00`);
  return Number.isNaN(parsed.getTime())
    ? date
    : new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'long', year: 'numeric' }).format(parsed);
};

function loadTournament(): { tournament: Tournament; unreadableSavedData: boolean; unreadableSavedDataMessage: string | null; unreadableSavedDataRaw: string | null } {
  if (new URLSearchParams(window.location.search).get('demo') === 'group-results') {
    const containsTournamentData = (raw: string | null) => {
      if (!raw) return false;
      const parsed = JSON.parse(raw) as Partial<Tournament>;
      return Boolean(
        parsed.players?.length
        || parsed.pairs?.length
        || parsed.groups?.length
        || parsed.matches?.length
        || parsed.legacyParticipantNames?.length,
      );
    };
    let hasExistingData = false;
    try {
      hasExistingData = containsTournamentData(localStorage.getItem(STORAGE_KEY))
        || containsTournamentData(localStorage.getItem(LEGACY_STORAGE_KEY));
    } catch {
      hasExistingData = true;
    }
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.hash}`);
    if (!hasExistingData) return { tournament: createSampleGroupPhase(today, uid), unreadableSavedData: false, unreadableSavedDataMessage: null, unreadableSavedDataRaw: null };
  }
  let unreadableSavedDataRaw: string | null = null;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved !== null) {
      const result = parseStoredTournament(saved);
      if (!result.success) return {
        tournament: blankTournament(today),
        unreadableSavedData: true,
        unreadableSavedDataMessage: result.message ?? null,
        unreadableSavedDataRaw: saved,
      };
      const parsed = result.tournament;
      return {
        tournament: {
          ...blankTournament(today),
          ...parsed,
          groupRounds: parsed.groupRounds ?? 3,
          pairs: parsed.pairs ?? [],
          qualifiedIds: parsed.qualifiedIds ?? [],
        },
        unreadableSavedData: false,
        unreadableSavedDataMessage: null,
        unreadableSavedDataRaw: null,
      };
    }
    const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacy !== null) {
      const migrated = parseLegacyTournament(legacy, today);
      if (!migrated.success) return { tournament: blankTournament(today), unreadableSavedData: true, unreadableSavedDataMessage: null, unreadableSavedDataRaw: legacy };
      return { tournament: migrated.tournament, unreadableSavedData: false, unreadableSavedDataMessage: null, unreadableSavedDataRaw: null };
    }
  } catch {
    return { tournament: blankTournament(today), unreadableSavedData: true, unreadableSavedDataMessage: null, unreadableSavedDataRaw };
  }
  return { tournament: blankTournament(today), unreadableSavedData: false, unreadableSavedDataMessage: null, unreadableSavedDataRaw: null };
}

function loadWorkspaceState(): {
  index: TournamentWorkspaceIndex;
  tournament: Tournament;
  unreadableSavedData: boolean;
  unreadableSavedDataMessage: string | null;
  unreadableSavedDataRaw: string | null;
  recoverableSavedTournaments: RecoverableSavedTournament[];
} {
  try {
    const rawIndex = localStorage.getItem(WORKSPACE_INDEX_KEY);
    if (rawIndex !== null) {
      const index = parseTournamentWorkspaceIndex(rawIndex);
      if (!index) {
        return {
          index: { activeId: 'tournament-1', workspaces: [{ id: 'tournament-1', name: 'Turnier 1' }] },
          tournament: blankTournament(today),
          unreadableSavedData: true,
          unreadableSavedDataMessage: null,
          unreadableSavedDataRaw: rawIndex,
          recoverableSavedTournaments: findRecoverableSavedTournaments(),
        };
      }
      const rawTournament = localStorage.getItem(workspaceTournamentKey(index.activeId));
      if (rawTournament === null) {
        return {
          index,
          tournament: blankTournament(today),
          unreadableSavedData: false,
          unreadableSavedDataMessage: null,
          unreadableSavedDataRaw: null,
          recoverableSavedTournaments: [],
        };
      }
      const result = parseStoredTournament(rawTournament);
      if (!result.success) return {
        index,
        tournament: blankTournament(today),
        unreadableSavedData: true,
        unreadableSavedDataMessage: result.message ?? null,
        unreadableSavedDataRaw: rawTournament,
        recoverableSavedTournaments: [],
      };
      const parsed = result.tournament;
      return {
        index,
        tournament: {
          ...blankTournament(today),
          ...parsed,
          groupRounds: parsed.groupRounds ?? 3,
          pairs: parsed.pairs ?? [],
          qualifiedIds: parsed.qualifiedIds ?? [],
        },
        unreadableSavedData: false,
        unreadableSavedDataMessage: null,
        unreadableSavedDataRaw: null,
        recoverableSavedTournaments: [],
      };
    }
  } catch {
    return {
      index: { activeId: 'tournament-1', workspaces: [{ id: 'tournament-1', name: 'Turnier 1' }] },
      tournament: blankTournament(today),
      unreadableSavedData: true,
      unreadableSavedDataMessage: null,
      unreadableSavedDataRaw: null,
      recoverableSavedTournaments: [],
    };
  }

  // Migrate the existing single-tournament save without deleting or rewriting it.
  const legacy = loadTournament();
  return {
    index: {
      activeId: 'tournament-1',
      workspaces: [{ id: 'tournament-1', name: legacy.tournament.name || 'Turnier 1' }],
    },
    tournament: legacy.tournament,
    unreadableSavedData: legacy.unreadableSavedData,
    unreadableSavedDataMessage: legacy.unreadableSavedDataMessage,
    unreadableSavedDataRaw: legacy.unreadableSavedDataRaw,
    recoverableSavedTournaments: [],
  };
}

function normalizeStoredTournament(parsed: Partial<Tournament>): Tournament {
  return {
    ...blankTournament(today),
    ...parsed,
    groupRounds: parsed.groupRounds ?? 3,
    pairs: parsed.pairs ?? [],
    qualifiedIds: parsed.qualifiedIds ?? [],
  };
}

type RecoverableSavedTournament = {
  id: string;
  key: string;
  raw: string;
  tournament: Tournament;
};

function findRecoverableSavedTournaments(): RecoverableSavedTournament[] {
  try {
    return listTournamentWorkspaceStorageRecords(localStorage, WORKSPACE_TOURNAMENT_PREFIX)
      .flatMap(({ id, key, raw }) => {
        const parsed = parseStoredTournament(raw);
        return parsed.success
          ? [{ id, key, raw, tournament: normalizeStoredTournament(parsed.tournament) }]
          : [];
      });
  } catch {
    return [];
  }
}

function loadRecoveryBackup(): string | null {
  return loadTournamentRecoveryCopies(localStorage)[0]?.raw ?? null;
}

function startupRecoveryWorkspace(
  currentIndex: TournamentWorkspaceIndex,
  tournamentName: string,
): { index: TournamentWorkspaceIndex; tournamentKey: string } | null {
  try {
    const savedIndexRaw = localStorage.getItem(WORKSPACE_INDEX_KEY);
    const savedIndex = savedIndexRaw === null ? null : parseTournamentWorkspaceIndex(savedIndexRaw);
    let activeId = currentIndex.activeId;
    const currentTournamentKey = workspaceTournamentKey(activeId);

    // A damaged index may have hidden an existing tournament under the fallback ID.
    // Never overwrite that source while trying to rebuild the index.
    if (savedIndexRaw !== null && !savedIndex && localStorage.getItem(currentTournamentKey) !== null) {
      const knownIds = new Set(currentIndex.workspaces.map((workspace) => workspace.id));
      let suffix = 1;
      do {
        activeId = `tournament-recovery-${suffix++}`;
      } while (
        knownIds.has(activeId)
        || localStorage.getItem(workspaceTournamentKey(activeId)) !== null
      );
    }

    const index = upsertTournamentWorkspace(
      { ...currentIndex, activeId },
      { id: activeId, name: tournamentName.trim() || 'Unbenanntes Turnier' },
    );
    return { index, tournamentKey: workspaceTournamentKey(activeId) };
  } catch {
    return null;
  }
}

function AppView() {
  const [location] = useLocation();
  const [initialState] = useState(loadWorkspaceState);
  const [tournament, setTournament] = useState<Tournament>(initialState.tournament);
  const [workspaceIndex, setWorkspaceIndex] = useState<TournamentWorkspaceIndex>(initialState.index);
  const [unreadableSavedData, setUnreadableSavedData] = useState(initialState.unreadableSavedData);
  const [unreadableSavedDataMessage, setUnreadableSavedDataMessage] = useState(initialState.unreadableSavedDataMessage);
  const [unreadableSavedDataRaw, setUnreadableSavedDataRaw] = useState(initialState.unreadableSavedDataRaw);
  const [tournamentSaveFailed, setTournamentSaveFailed] = useState(false);
  const [tournamentSaveConflict, setTournamentSaveConflict] = useState(false);
  const lastTournamentSaveFailure = useRef<'conflict' | 'storage' | null>(null);
  const [conflictReview, setConflictReview] = useState<{
    base: Tournament;
    latest: Tournament;
    latestRaw: string | null;
  } | null>(null);
  const [selectedConflictMatchIds, setSelectedConflictMatchIds] = useState<string[]>([]);
  const savedTournamentSnapshot = useRef<{ workspaceId: string; raw: string | null }>({
    workspaceId: initialState.index.activeId,
    raw: (() => {
      try {
        return localStorage.getItem(workspaceTournamentKey(initialState.index.activeId));
      } catch {
        return null;
      }
    })(),
  });
  const skipWorkspaceSaveForId = useRef<string | null>(null);
  const [startupRecoveryBackup] = useState(loadRecoveryBackup);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem('tt-turnier-sidebar-collapsed-v1') === 'true';
    } catch {
      return false;
    }
  });
  const [modal, setModal] = useState<'pair' | 'score' | 'roster-conflict' | 'missing-player' | 'new-tournament' | 'duplicate-tournament' | null>(null);
  const [newTournamentName, setNewTournamentName] = useState('');
  const [copyParticipants, setCopyParticipants] = useState(false);
  const [copySettings, setCopySettings] = useState(false);
  const [editingPair, setEditingPair] = useState<RegisteredPair | null>(null);
  const [returnToRosterConflictAfterPairEditor, setReturnToRosterConflictAfterPairEditor] = useState(false);
  const [activeMatch, setActiveMatch] = useState<Match | null>(null);
  const [toast, setToast] = useState('');
  const [groupTab, setGroupTab] = useState<'fixtures' | 'standings'>('fixtures');
  const [menName, setMenName] = useState('');
  const [womenName, setWomenName] = useState('');
  const [pairMenClub, setPairMenClub] = useState('');
  const [pairWomenClub, setPairWomenClub] = useState('');
  const [pairMenClass, setPairMenClass] = useState('');
  const [pairWomenClass, setPairWomenClass] = useState('');
  const [pairClub, setPairClub] = useState('');
  const [duplicateNameWarning, setDuplicateNameWarning] = useState<{
    name: string;
    message: string;
    playerIds: string[];
  } | null>(null);
  const [missingPlayerTarget, setMissingPlayerTarget] = useState<{ pairId: string; category: 'men' | 'women' } | null>(null);
  const [missingPlayerName, setMissingPlayerName] = useState('');
  const [pastedPairs, setPastedPairs] = useState('');
  const [pairPastePreview, setPairPastePreview] = useState(false);
  const [pastedPairHtml, setPastedPairHtml] = useState('');
  const [pairImportTables, setPairImportTables] = useState<PairImportTable[]>([]);
  const [selectedPairImportTable, setSelectedPairImportTable] = useState(0);
  const [pairImportStatus, setPairImportStatus] = useState('');
  const [pairImportLoading, setPairImportLoading] = useState(false);
  const [pairImportUrl, setPairImportUrl] = useState('');
  const [pairPasteWarning, setPairPasteWarning] = useState('');
  const [similarNameWarnings, setSimilarNameWarnings] = useState<{ name: string; matches: string[] }[]>([]);
  const clearSimilarNameWarnings = () => setSimilarNameWarnings([]);

  function saveTournament(target: Tournament) {
    lastTournamentSaveFailure.current = null;
    try {
      const savedIndexRaw = localStorage.getItem(WORKSPACE_INDEX_KEY);
      if (savedIndexRaw !== null) {
        const savedIndex = parseTournamentWorkspaceIndex(savedIndexRaw);
        if (!savedIndex?.workspaces.some((workspace) => workspace.id === workspaceIndex.activeId)) {
          lastTournamentSaveFailure.current = 'storage';
          return false;
        }
      }
      const key = workspaceTournamentKey(workspaceIndex.activeId);
      const serialized = JSON.stringify(target);
      const snapshot = savedTournamentSnapshot.current.workspaceId === workspaceIndex.activeId
        ? savedTournamentSnapshot.current
        : {
          workspaceId: workspaceIndex.activeId,
          raw: localStorage.getItem(key),
        };
      const currentRaw = localStorage.getItem(key);
      if (currentRaw !== snapshot.raw) {
        lastTournamentSaveFailure.current = 'conflict';
        setTournamentSaveConflict(true);
        setTournamentSaveFailed(true);
        return false;
      }
      if (currentRaw !== serialized) localStorage.setItem(key, serialized);
      savedTournamentSnapshot.current = { workspaceId: workspaceIndex.activeId, raw: serialized };
      setTournamentSaveConflict(false);
      setTournamentSaveFailed(false);
      return true;
    } catch {
      lastTournamentSaveFailure.current = 'storage';
      setTournamentSaveFailed(true);
      return false;
    }
  }

  function importTournament(target: Tournament): boolean | 'conflict' {
    if (!saveTournament(target)) {
      return lastTournamentSaveFailure.current === 'conflict' ? 'conflict' : false;
    }
    setTournament(target);
    return true;
  }
  function reportTournamentImportConflict() {
    lastTournamentSaveFailure.current = 'conflict';
    setTournamentSaveConflict(true);
    setTournamentSaveFailed(true);
  }

  // Keep this before the tournament save: after recovery, a damaged index must be
  // replaced first, otherwise saveTournament rejects the restored tournament.
  useEffect(() => {
    if (unreadableSavedData) return;
    try {
      localStorage.setItem(WORKSPACE_INDEX_KEY, JSON.stringify(workspaceIndex));
    } catch {
      setToast('Die Turnierliste konnte nicht gespeichert werden. Prüfe den freien Speicherplatz im Browser.');
    }
  }, [workspaceIndex, unreadableSavedData]);
  useEffect(() => {
    if (unreadableSavedData) return;
    if (skipWorkspaceSaveForId.current === workspaceIndex.activeId) {
      skipWorkspaceSaveForId.current = null;
      return;
    }
    saveTournament(tournament);
  }, [tournament, unreadableSavedData, workspaceIndex.activeId]);
  useEffect(() => {
    const name = tournament.name.trim() || 'Unbenanntes Turnier';
    setWorkspaceIndex((current) => {
      const active = current.workspaces.find((workspace) => workspace.id === current.activeId);
      return active?.name === name
        ? current
        : upsertTournamentWorkspace(current, { id: current.activeId, name });
    });
  }, [tournament.name]);
  useEffect(() => {
    try {
      localStorage.setItem('tt-turnier-sidebar-collapsed-v1', String(sidebarCollapsed));
    } catch {
      // Keep the sidebar usable when browser storage is unavailable.
    }
  }, [sidebarCollapsed]);
  useEffect(() => {
    const syncTournament = (event: StorageEvent) => {
      if (event.key === WORKSPACE_INDEX_KEY && event.newValue) {
        const parsedIndex = parseTournamentWorkspaceIndex(event.newValue);
        if (!parsedIndex) return;
        if (parsedIndex.activeId !== workspaceIndex.activeId) {
          skipWorkspaceSaveForId.current = parsedIndex.activeId;
        }
        setWorkspaceIndex(parsedIndex);
        if (parsedIndex.activeId !== workspaceIndex.activeId) {
          setUnreadableSavedData(false);
          setUnreadableSavedDataMessage(null);
          setUnreadableSavedDataRaw(null);
          const raw = localStorage.getItem(workspaceTournamentKey(parsedIndex.activeId));
          savedTournamentSnapshot.current = { workspaceId: parsedIndex.activeId, raw };
          if (!raw) {
            setTournament(blankTournament(today));
            return;
          }
          const saved = parseStoredTournament(raw);
          if (!saved.success) {
            setTournament(blankTournament(today));
            setUnreadableSavedData(true);
            setUnreadableSavedDataMessage(saved.message ?? null);
            setUnreadableSavedDataRaw(raw);
            return;
          }
          setTournament({
            ...blankTournament(today),
            ...saved.tournament,
            groupRounds: saved.tournament.groupRounds ?? 3,
            pairs: saved.tournament.pairs ?? [],
            qualifiedIds: saved.tournament.qualifiedIds ?? [],
          });
        }
        return;
      }
      if (event.key !== workspaceTournamentKey(workspaceIndex.activeId)) return;
      if (!event.newValue) {
        try {
          // Workspace removal updates the index after the tournament key. Trust the
          // index event instead of clearing state for a transient delete or rollback.
          if (localStorage.getItem(WORKSPACE_INDEX_KEY) !== null) return;
        } catch {
          // Keep the visible tournament unchanged when storage cannot confirm deletion.
          return;
        }
        savedTournamentSnapshot.current = { workspaceId: workspaceIndex.activeId, raw: null };
        setTournamentSaveConflict(false);
        setTournament(blankTournament(today));
        return;
      }
      try {
        const result = parseStoredTournament(event.newValue);
        if (!result.success) return;
        const snapshot = savedTournamentSnapshot.current;
        const parsedSnapshot = snapshot.raw ? parseStoredTournament(snapshot.raw) : null;
        const hasLocalChanges = snapshot.raw === null
          ? JSON.stringify(tournament) !== JSON.stringify(blankTournament(today))
          : !parsedSnapshot?.success
            || JSON.stringify(tournament) !== JSON.stringify(normalizeStoredTournament(parsedSnapshot.tournament));
        if (
          snapshot.workspaceId === workspaceIndex.activeId
          && hasLocalChanges
        ) {
          setTournamentSaveConflict(true);
          setTournamentSaveFailed(true);
          return;
        }
        const parsed = result.tournament;
        savedTournamentSnapshot.current = { workspaceId: workspaceIndex.activeId, raw: event.newValue };
        setTournamentSaveConflict(false);
        setTournament({
          ...blankTournament(today),
          ...parsed,
          groupRounds: parsed.groupRounds ?? 3,
          pairs: parsed.pairs ?? [],
          qualifiedIds: parsed.qualifiedIds ?? [],
        });
        setTournamentSaveFailed(false);
      } catch {
        // Ignore incomplete or malformed changes from another tab.
      }
    };
    window.addEventListener('storage', syncTournament);
    return () => window.removeEventListener('storage', syncTournament);
  }, [workspaceIndex.activeId, tournament]);
  useEffect(() => {
    const handleToast = (event: Event) => setToast((event as CustomEvent<string>).detail);
    window.addEventListener('tt-toast', handleToast);
    return () => window.removeEventListener('tt-toast', handleToast);
  }, []);
  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(''), 3000);
    return () => window.clearTimeout(id);
  }, [toast]);
  const completedGroupMatches = tournament.matches.filter((match) => match.stage === 'group' && !match.isBye && match.status === 'completed').length;
  const groupMatches = tournament.matches.filter((match) => match.stage === 'group' && !match.isBye);
  const pendingMatches = tournament.matches.filter((match) => match.status !== 'completed');
  const conflictChangedMatches = conflictReview
    ? [...new Set([...conflictReview.base.matches, ...tournament.matches].map((match) => match.id))]
      .filter((matchId) => JSON.stringify(conflictReview.base.matches.find((match) => match.id === matchId) ?? null)
        !== JSON.stringify(tournament.matches.find((match) => match.id === matchId) ?? null))
    : [];
  const progress = bracketProgress(tournament);
  const showToast = (message: string) => setToast(message);
  const updateTournament = (patch: Partial<Tournament>) => setTournament((previous) => ({ ...previous, ...patch }));
  function loadLatestSavedTournament() {
    try {
      const raw = localStorage.getItem(workspaceTournamentKey(workspaceIndex.activeId));
      const result = raw ? parseStoredTournament(raw) : null;
      if (result && !result.success) {
        setToast('Die neueste Turnierfassung konnte nicht gelesen werden.');
        return;
      }
      savedTournamentSnapshot.current = { workspaceId: workspaceIndex.activeId, raw };
      setTournamentSaveConflict(false);
      setTournamentSaveFailed(false);
      setConflictReview(null);
      setSelectedConflictMatchIds([]);
      setTournament(result ? {
        ...blankTournament(today),
        ...result.tournament,
        groupRounds: result.tournament.groupRounds ?? 3,
        pairs: result.tournament.pairs ?? [],
        qualifiedIds: result.tournament.qualifiedIds ?? [],
      } : blankTournament(today));
    } catch {
      setToast('Die neueste Turnierfassung konnte nicht gelesen werden.');
    }
  }

  function openTournamentConflictReview() {
    try {
      const savedSnapshot = savedTournamentSnapshot.current;
      const baseResult = savedSnapshot.raw ? parseStoredTournament(savedSnapshot.raw) : null;
      if (!baseResult || baseResult.success !== true) {
        setToast('Die ältere Fassung kann nicht mit der neuesten Fassung verglichen werden.');
        return;
      }
      const latestRaw = localStorage.getItem(workspaceTournamentKey(workspaceIndex.activeId));
      const latestResult = latestRaw ? parseStoredTournament(latestRaw) : null;
      if (latestRaw && (!latestResult || latestResult.success !== true)) {
        setToast('Die neueste Turnierfassung konnte nicht gelesen werden.');
        return;
      }
      setConflictReview({
        base: normalizeStoredTournament(baseResult.tournament),
        latest: latestResult?.success ? normalizeStoredTournament(latestResult.tournament) : blankTournament(today),
        latestRaw,
      });
      setSelectedConflictMatchIds([]);
    } catch {
      setToast('Die Turnierfassungen konnten nicht verglichen werden.');
    }
  }

  function applySelectedConflictMatches() {
    if (!conflictReview || selectedConflictMatchIds.length === 0) return;
    try {
      const key = workspaceTournamentKey(workspaceIndex.activeId);
      const latestRaw = localStorage.getItem(key);
      if (latestRaw !== conflictReview.latestRaw) {
        const latestResult = latestRaw ? parseStoredTournament(latestRaw) : null;
        if (latestRaw && (!latestResult || latestResult.success !== true)) {
          setToast('Die neueste Turnierfassung konnte nicht gelesen werden.');
          return;
        }
        setConflictReview({
          ...conflictReview,
          latest: latestResult?.success ? normalizeStoredTournament(latestResult.tournament) : blankTournament(today),
          latestRaw,
        });
        setSelectedConflictMatchIds([]);
        setToast('Eine neuere Fassung ist inzwischen verfügbar. Bitte prüfe sie erneut.');
        return;
      }
      const merged = reapplySelectedLocalMatchChanges(
        conflictReview.base,
        tournament,
        conflictReview.latest,
        selectedConflictMatchIds,
      );
      savedTournamentSnapshot.current = { workspaceId: workspaceIndex.activeId, raw: latestRaw };
      setTournamentSaveConflict(false);
      setTournamentSaveFailed(false);
      setConflictReview(null);
      setSelectedConflictMatchIds([]);
      setTournament(merged);
    } catch {
      setToast('Die ausgewählten lokalen Spielergebnisse konnten nicht übernommen werden.');
    }
  }

  function closePairEditor(updatedTournament: Tournament = tournament) {
    const hasRosterIssues = findPairRosterConflicts(updatedTournament).length > 0
      || findMissingPairPlayers(updatedTournament).length > 0;
    setModal(returnToRosterConflictAfterPairEditor && hasRosterIssues ? 'roster-conflict' : null);
    setReturnToRosterConflictAfterPairEditor(false);
    setPairMenClub('');
    setPairWomenClub('');
    setPairMenClass('');
    setPairWomenClass('');
    setPairClub('');
    setDuplicateNameWarning(null);
    setPairPastePreview(false);
    setPairPasteWarning('');
    setPairImportTables([]);
    setSelectedPairImportTable(0);
    setPairImportStatus('');
    setPairImportLoading(false);
    setPairImportUrl('');
    setPastedPairHtml('');
  }
  function openPair(pair?: RegisteredPair, returnToRosterConflict = false) {
    setEditingPair(pair || null);
    const man = pair ? playerById(tournament, pair.menPlayerId) : undefined;
    const woman = pair ? playerById(tournament, pair.womenPlayerId) : undefined;
    setMenName(man?.name ?? '');
    setWomenName(woman?.name ?? '');
    setPairMenClub(man?.club ?? '');
    setPairWomenClub(woman?.club ?? '');
    setPairMenClass(man?.playingClass ?? '');
    setPairWomenClass(woman?.playingClass ?? '');
    setPairClub(man?.club && man.club === woman?.club ? man.club : '');
    setPastedPairs('');
    setPairPastePreview(false);
    setPastedPairHtml('');
    setPairImportTables([]);
    setSelectedPairImportTable(0);
    setPairImportStatus('');
    setPairImportUrl('');
    setPairPasteWarning('');
    setDuplicateNameWarning(null);
    clearSimilarNameWarnings();
    setReturnToRosterConflictAfterPairEditor(returnToRosterConflict);
    setModal('pair');
  }
  function previewPairHtml(html: string) {
    try {
      const tables = parsePairHtmlTables(html);
      if (!tables.length) {
        setPairImportTables([]);
        setPairImportStatus('Keine passende Tabelle gefunden. Erwartet werden je Zeile zwei Namen, Vereine und Spielklassen, jeweils durch <br> getrennt.');
        return;
      }
      setPairImportTables(tables);
      setSelectedPairImportTable(0);
      setPastedPairs('');
      setPairPasteWarning('');
      setDuplicateNameWarning(null);
      clearSimilarNameWarnings();
      setPairPastePreview(true);
      setPairImportStatus(`${tables.length} passende ${tables.length === 1 ? 'Tabelle' : 'Tabellen'} gefunden. Bitte Vorschau prüfen, bevor du Paare anmeldest.`);
    } catch (error) {
      setPairImportStatus(error instanceof Error ? error.message : 'Der HTML-Code konnte nicht gelesen werden.');
    }
  }
  async function fetchPairHtmlFromUrl() {
    if (!window.ttTurnierDesktop) {
      setPairImportStatus('Der URL-Abruf ist nur in der Desktop-App verfügbar. Kopiere den Seitenquelltext und füge ihn unten ein.');
      return;
    }
    setPairImportLoading(true);
    setPairImportStatus('Öffentliche HTTPS-Seite wird sicher abgerufen …');
    try {
      const html = await window.ttTurnierDesktop.fetchPublicHtml(pairImportUrl);
      setPastedPairHtml(html);
      previewPairHtml(html);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Der Seitenabruf ist fehlgeschlagen.';
      setPairImportStatus(`${detail} Du kannst stattdessen den HTML-Code der Seite einfügen.`);
    } finally {
      setPairImportLoading(false);
    }
  }
  function openMissingPlayerRepair(pairId: string, category: 'men' | 'women') {
    setMissingPlayerTarget({ pairId, category });
    setMissingPlayerName('');
    setModal('missing-player');
  }
  function saveMissingPlayer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!missingPlayerTarget || !missingPlayerName.trim()) {
      showToast('Bitte den Namen des fehlenden Spielers eingeben.');
      return;
    }
    const duplicate = tournament.players.find((player) =>
      playerNameDuplicateKey(player.name) === playerNameDuplicateKey(missingPlayerName),
    );
    if (duplicate) {
      showToast(`Name bereits vorhanden: ${duplicate.name}`);
      return;
    }
    const repaired = restoreMissingPairPlayer(
      tournament,
      missingPlayerTarget.pairId,
      missingPlayerTarget.category,
      missingPlayerName,
    );
    if (repaired.players === tournament.players) {
      showToast('Dieser Spielerdatensatz ist nicht mehr als fehlend eingetragen.');
      setModal(null);
      return;
    }
    updateTournament({ players: repaired.players });
    setModal(null);
    setMissingPlayerTarget(null);
    showToast('Spielerdatensatz wiederhergestellt.');
  }
  function resetSchedule(players: Player[], pairs: RegisteredPair[]) {
    updateTournament({
      players: players.map((player) => ({ ...player, groupId: '' })),
      pairs: pairs.map((pair) => ({ ...pair, groupId: '' })),
      groups: [],
      matches: [],
      qualifiedIds: [],
      phase: 'setup',
    });
  }
  function savePairs(allowSimilarNames = false, confirmPastePreview = false) {
    const hasImportedTable = pairImportTables.length > 0;
    if (!editingPair && (pastedPairs.trim() || hasImportedTable) && !confirmPastePreview) {
      setPairPasteWarning('');
      setDuplicateNameWarning(null);
      clearSimilarNameWarnings();
      setPairPastePreview(true);
      return;
    }
    const rows: PairImportRow[] = hasImportedTable
      ? pairImportTables[selectedPairImportTable]?.rows ?? []
      : pastedPairs.trim()
        ? parsePairPasteRows(pastedPairs).map((row) => ({
          ...row,
          names: [row.names[0] ?? '', row.names[1] ?? ''] as [string, string],
          clubs: ['', ''] as [string, string],
          classes: ['', ''] as [string, string],
          ...(row.names.length !== 2 || row.names.some((name) => !name)
            ? { error: 'Es werden genau zwei nichtleere Namen benötigt.' }
            : {}),
        }))
        : [{
          lineNumber: 1,
          names: [menName.trim(), womenName.trim()],
          clubs: ['', ''],
          classes: ['', ''],
        }];
    if (!rows.length) {
      setPairPastePreview(false);
      showToast('Bitte mindestens ein vollständiges Paar einfügen.');
      return;
    }
    if (editingPair && pastedPairs.trim() && rows.length > 1) {
      setDuplicateNameWarning(null);
      clearSimilarNameWarnings();
      setPairPasteWarning('Beim Bearbeiten eines einzelnen Paars ist nur eine nichtleere Zeile erlaubt. Entferne die weiteren Zeilen oder bearbeite sie separat.');
      return;
    }
    setPairPasteWarning('');
    const invalidRow = rows.find((row) => row.error || row.names.length !== 2 || row.names.some((name) => !name));
    if (invalidRow) {
      setPairPastePreview(hasImportedTable);
      setDuplicateNameWarning(null);
      if (hasImportedTable) {
        setPairPasteWarning(`Zeile ${invalidRow.lineNumber}: ${invalidRow.error ?? 'Es werden genau zwei Namen benötigt.'} Korrigiere die HTML-Tabelle oder wähle eine andere Tabelle.`);
      } else {
        showToast(`Zeile ${invalidRow.lineNumber}: genau zwei Namen mit Semikolon, | oder Tab trennen.`);
      }
      return;
    }
    const optionalText = (value: string) => value.trim() || undefined;
    const detailsFor = (row: PairImportRow): PairPlayerDetails => ({
      men: {
        club: optionalText(hasImportedTable ? row.clubs[0] : pairMenClub),
        playingClass: optionalText(hasImportedTable ? row.classes[0] : pairMenClass),
      },
      women: {
        club: optionalText(hasImportedTable ? row.clubs[1] : pairWomenClub),
        playingClass: optionalText(hasImportedTable ? row.classes[1] : pairWomenClass),
      },
    });
    const ignoredIds = editingPair ? [editingPair.menPlayerId, editingPair.womenPlayerId] : [];
    const taken = new Set(tournament.players
      .filter((player) => !ignoredIds.includes(player.id))
      .map((player) => playerNameDuplicateKey(player.name)));
    const newNames = rows.flatMap((row) => row.names);
    const firstNameByKey = new Map<string, string>();
    const nameCounts = new Map<string, number>();
    for (const name of newNames) {
      const key = playerNameDuplicateKey(name);
      if (!firstNameByKey.has(key)) firstNameByKey.set(key, name);
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
    const duplicateNameByKey = new Map<string, string>();
    const seenNameKeys = new Set<string>();
    for (const name of newNames) {
      const key = playerNameDuplicateKey(name);
      if (!duplicateNameByKey.has(key) && (taken.has(key) || seenNameKeys.has(key))) {
        duplicateNameByKey.set(key, name);
      }
      seenNameKeys.add(key);
    }
    const duplicateKeys = [...firstNameByKey.keys()].filter((key) => taken.has(key) || (nameCounts.get(key) ?? 0) > 1);
    if (duplicateKeys.length) {
      setPairPastePreview(false);
      const duplicateDetails = duplicateKeys.map((key) => {
        const name = duplicateNameByKey.get(key)!;
        const registeredPlayers = tournament.players.filter((player) =>
          !ignoredIds.includes(player.id)
          && playerNameDuplicateKey(player.name) === key,
        );
        const duplicateRows = rows
          .filter((row) => row.names.some((rowName) => playerNameDuplicateKey(rowName) === key))
          .map((row) => row.lineNumber);
        const registeredNames = registeredPlayers.length
          ? ` (bereits registriert als: ${registeredPlayers.map((player) => player.name).join(', ')})`
          : '';
        const rowWarning = pastedPairs.trim() && duplicateRows.length
          ? ` (${duplicateRows.length === 1 ? 'Zeile' : 'Zeilen'} ${duplicateRows.join(' und ')})`
          : '';
        return { name, registeredPlayers, registeredNames, rowWarning };
      });
      const message = duplicateDetails.length === 1
        ? `Name bereits vorhanden: ${duplicateDetails[0].name}${duplicateDetails[0].rowWarning}${duplicateDetails[0].registeredNames}`
        : `Namen bereits vorhanden: ${duplicateDetails.map(({ name, rowWarning, registeredNames }) => `${name}${rowWarning}${registeredNames}`).join('; ')}`;
      setDuplicateNameWarning({
        name: duplicateDetails[0].name,
        message,
        playerIds: [...new Set(duplicateDetails.flatMap(({ registeredPlayers }) => registeredPlayers.map((player) => player.id)))],
      });
      return;
    }
    setDuplicateNameWarning(null);

    const existingNames = tournament.players
      .filter((player) => !ignoredIds.includes(player.id))
      .map((player) => player.name);
    const likelyTypos: { name: string; matches: string[] }[] = [];
    const checkedNames = [...existingNames];
    for (const name of newNames) {
      const matches = findLikelyPlayerNameMatches(name, checkedNames);
      if (matches.length) likelyTypos.push({ name, matches });
      checkedNames.push(name);
    }
    if (likelyTypos.length && !allowSimilarNames) {
      setPairPastePreview(false);
      setSimilarNameWarnings(likelyTypos);
      return;
    }
    clearSimilarNameWarnings();

    if (editingPair) {
      const editedNames = { men: rows[0].names[0].trim(), women: rows[0].names[1].trim() };
      const namesChanged = (
        playerById(tournament, editingPair.menPlayerId)?.name !== editedNames.men
        || playerById(tournament, editingPair.womenPlayerId)?.name !== editedNames.women
      );
      if (namesChanged && tournament.matches.length && !window.confirm('Beim Ändern dieses Paars wird der vorhandene Spielplan einschließlich laufender Spiele und aller Ergebnisse zurückgesetzt. Fortfahren?')) return;
      const { players, pairs } = updateRegisteredPair(
        tournament,
        editingPair.id,
        editedNames,
        detailsFor(rows[0]),
        uid,
      );
      const updatedTournament = { ...tournament, players, pairs };
      if (namesChanged && tournament.matches.length) resetSchedule(players, pairs);
      else updateTournament({ players, pairs });
      closePairEditor(updatedTournament);
      showToast('Mixed-Paar aktualisiert.');
      return;
    }

    if (tournament.matches.length && !window.confirm('Paar hinzufügen und den vorhandenen Spielplan einschließlich laufender Spiele und aller Ergebnisse zurücksetzen?')) return;
    const additions = rows.map((row) => {
      const [manName, womanName] = row.names;
      const details = detailsFor(row);
      const man: Player = { id: uid(), name: manName.trim(), ...details.men, category: 'men', groupId: '' };
      const woman: Player = { id: uid(), name: womanName.trim(), ...details.women, category: 'women', groupId: '' };
      return {
        players: [man, woman],
        pair: { id: uid(), menPlayerId: man.id, womenPlayerId: woman.id, groupId: '' } satisfies RegisteredPair,
      };
    });
    const players = [...tournament.players, ...additions.flatMap((addition) => addition.players)];
    const pairs = [...tournament.pairs, ...additions.map((addition) => addition.pair)];
    if (tournament.matches.length) resetSchedule(players, pairs);
    else updateTournament({ players, pairs });
    closePairEditor();
    showToast(`${additions.length} Mixed-Paar${additions.length === 1 ? '' : 'e'} hinzugefügt.`);
  }
  function removePair(pair: RegisteredPair) {
    const man = playerById(tournament, pair.menPlayerId);
    const woman = playerById(tournament, pair.womenPlayerId);
    const scheduleWarning = tournament.matches.length
      ? ' Der vorhandene Spielplan einschließlich laufender Spiele und aller Ergebnisse wird zurückgesetzt.'
      : '';
    if (!window.confirm(`${woman?.name ?? 'Paar'} + ${man?.name ?? ''} wirklich entfernen?${scheduleWarning}`)) return;
    const { players, pairs } = removePairAndOrphanedPlayers(tournament, pair.id);
    resetSchedule(players, pairs);
    showToast('Mixed-Paar entfernt; Spielplan zurückgesetzt.');
  }
  function generateGroups() {
    if (findPairRosterConflicts(tournament).length || findMissingPairPlayers(tournament).length) {
      setModal('roster-conflict');
      return;
    }
    if (tournament.pairs.length < 2) { showToast('Füge mindestens zwei gemeldete Mixed-Paare hinzu.'); return; }
    const q = Math.max(1, tournament.qualifiersPerGroup);
    if (tournament.matches.some((match) => match.status === 'completed' || match.status === 'in_progress') && !window.confirm('Der bestehende Spielplan enthält gestartete Spiele oder Ergebnisse. Beim Neuverteilen gehen diese verloren. Trotzdem fortfahren?')) return;
    const groups = [{ id: 'group-1', name: 'Gesamtgruppe' }];
    const pairs = tournament.pairs.map((pair) => ({ ...pair, groupId: groups[0].id }));
    const players = tournament.players.map((player) => ({ ...player, groupId: groups[0].id }));
    const draft = { ...tournament, qualifiersPerGroup: q };
    const matches = createGroupSchedule(draft, pairs, players, groups, uid);
    updateTournament({ players, pairs, groups, matches, qualifiedIds: [], phase: 'groups' });
    showToast(`Spielplan für die Gesamtgruppe erstellt: ${tournament.groupRounds} Runden.`);
  }
  function startMatch(match: Match) {
    if (match.status !== 'pending' || match.isBye) return;
    if (match.round !== currentRoundNumber(tournament, match.stage)) {
      showToast('Bitte zuerst alle Spiele der aktuellen Runde abschließen.');
      return;
    }
    if (!Number.isInteger(match.tableNumber) || !match.tableNumber || match.tableNumber > tournament.tableCount) {
      showToast(`Bitte zuerst einen gültigen Tisch zwischen 1 und ${tournament.tableCount} bei der Paarung eintragen.`);
      return;
    }
    updateTournament({
      matches: tournament.matches.map((candidate) =>
        candidate.id === match.id ? { ...candidate, status: 'in_progress' as const } : candidate,
      ),
    });
    showToast('Spiel läuft und wird jetzt auf dem Monitor angezeigt.');
  }
  function abortRunningMatch(match: Match) {
    if (match.status !== 'in_progress' || match.isBye) return;
    if (!window.confirm('Dieses Spiel abbrechen? Es wird wieder geöffnet und der Tisch freigegeben.')) return;
    updateTournament({
      matches: tournament.matches.map((candidate) =>
        candidate.id === match.id ? abortMatchState(candidate) : candidate,
      ),
    });
    showToast('Spiel abgebrochen. Es ist wieder offen; der Tisch wurde freigegeben.');
  }
  function setMatchTable(match: Match, value: string) {
    const tableNumber = value.trim() ? Number(value) : null;
    if (tableNumber !== null && (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > tournament.tableCount)) {
      showToast(`Bitte eine Tischnummer zwischen 1 und ${tournament.tableCount} eingeben.`);
      return;
    }
    if (tableNumber !== null && tournament.matches.some((candidate) =>
      candidate.id !== match.id &&
      candidate.stage === match.stage &&
      candidate.round === match.round &&
      candidate.tableNumber === tableNumber,
    )) {
      showToast(`Tisch ${tableNumber} ist in dieser Runde bereits vergeben.`);
      return;
    }
    updateTournament({
      matches: tournament.matches.map((candidate) =>
        candidate.id === match.id ? { ...candidate, tableNumber } : candidate,
      ),
    });
  }
  function beginKnockout() {
    if (findPairRosterConflicts(tournament).length || findMissingPairPlayers(tournament).length) {
      setModal('roster-conflict');
      return;
    }
    if (tournament.groups.length !== 1) { showToast('Erstelle zuerst den Spielplan für eine Gesamtgruppe.'); return; }
    if (!tournament.groups.length || groupMatches.some((m) => m.status !== 'completed')) { showToast('Erst alle Gruppenspiele abschließen.'); return; }
    const teams = qualifiedMixedTeams(tournament);
    if (teams.length < 2) { showToast('Für die KO-Runde werden mindestens zwei Mixed-Paare benötigt.'); return; }
    const matches = createKnockoutMatches(teams, 1, tournament.tableCount, uid);
    const qualifiedIds = teams.flatMap((team) => team);
    updateTournament({ qualifiedIds, matches: [...tournament.matches, ...matches], phase: 'knockout' });
    showToast(`${teams.length} Mixed-Paare qualifiziert und neu zusammengestellt.`);
  }
  function openScore(match: Match) {
    if (match.isBye || !match.side2) return;
    if (match.stage === 'group' && tournament.qualifiedIds.length) {
      if (!window.confirm('Die Finalrunde wird verworfen, damit die geänderten Gruppenergebnisse neu gewertet werden können. Fortfahren?')) return;
      updateTournament({
        matches: tournament.matches.filter((candidate) => candidate.stage === 'group'),
        qualifiedIds: [],
        phase: 'groups',
      });
    }
    setActiveMatch(match);
    setModal('score');
  }
  function saveScore(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeMatch) return;
    const formData = new FormData(event.currentTarget);
    const parsed = [1, 2, 3].map((setNumber) =>
      parseSetScoreInput(String(formData.get(`score-set-${setNumber}`) ?? '')),
    );
    if (parsed.some((score) => score === undefined)) {
      showToast('Ungültiger Satzstand. Nutze z. B. 11:7, 5 (wie +5) oder -7.');
      return;
    }
    const firstEmpty = parsed.indexOf(null);
    if (firstEmpty >= 0 && parsed.slice(firstEmpty + 1).some((score) => score !== null)) {
      showToast('Bitte die Satzergebnisse der Reihe nach ohne Lücken eintragen.');
      return;
    }
    const clean = parsed.filter((score): score is SetScore => score !== null && score !== undefined);
    const resolution = resolveBestOfThree(clean);
    if (!resolution.ok) {
      showToast(resolution.reason === 'extra-sets'
        ? 'Nach zwei gewonnenen Sätzen dürfen keine weiteren Sätze folgen.'
        : 'Das Match ist entschieden, sobald ein Paar zwei Sätze gewonnen hat.');
      return;
    }
    const winnerSide = resolution.winnerSide;
    const sourceMatches = activeMatch.stage === 'knockout'
      ? tournament.matches.filter((match) => match.stage !== 'knockout' || match.round <= activeMatch.round)
      : tournament.matches;
    const updatedMatches = sourceMatches.map((match) => match.id === activeMatch.id
      ? { ...match, sets: clean, status: 'completed' as const, winnerSide }
      : match);
    if (activeMatch.stage === 'knockout') {
      const roundMatches = updatedMatches.filter((match) => match.stage === 'knockout' && match.round === activeMatch.round && !match.isThirdPlace);
      if (roundMatches.length && roundMatches.every((match) => match.status === 'completed')) {
        const winners = roundMatches.map((match) => match.winnerSide === 1 ? match.side1 : match.winnerSide === 2 ? match.side2 : null).filter((team): team is MatchSide => Boolean(team));
        if (winners.length === 1) {
          const thirdPlaceMatch = updatedMatches.find((match) => match.stage === 'knockout' && match.isThirdPlace && match.round === activeMatch.round);
          updateTournament({ phase: thirdPlaceMatch && thirdPlaceMatch.status !== 'completed' ? 'knockout' : 'finished', matches: updatedMatches });
        } else if (roundMatches.filter((match) => !match.isBye).length === 2 && winners.length === 2) {
          updateTournament({ phase: 'knockout', matches: updatedMatches });
        } else {
          const allMatches = [...updatedMatches];
          const history = partnerHistoryFor({ ...tournament, matches: updatedMatches });
          const mixed = pairMixedPlayers(winners.flatMap((team) => team.map((id) => playerById(tournament, id)).filter((player): player is Player => Boolean(player))), history);
          const nextMatches = createKnockoutMatches(mixed.teams, activeMatch.round + 1, tournament.tableCount, uid, mixed.byeTeam);
          allMatches.push(...nextMatches);
          updateTournament({ phase: 'knockout', matches: allMatches });
        }
      } else updateTournament({ matches: updatedMatches });
    } else updateTournament({ matches: updatedMatches, phase: 'groups' });
    setModal(null); showToast('Ergebnis gespeichert. Ein Sieg zählt als ein Schleiferl pro Person.');
  }
  function continueKnockoutWithThirdPlace(playThirdPlace: boolean) {
    const semifinalMatches = progress.rounds.at(-1)?.matches.filter((match) => !match.isBye && !match.isThirdPlace) ?? [];
    if (semifinalMatches.length !== 2 || semifinalMatches.some((match) => match.status !== 'completed')) {
      showToast('Die beiden Halbfinals müssen zuerst abgeschlossen sein.');
      return;
    }
    const winners = semifinalMatches.map((match) => match.winnerSide === 1 ? match.side1 : match.winnerSide === 2 ? match.side2 : null);
    const losers = semifinalMatches.map((match) => match.winnerSide === 1 ? match.side2 : match.winnerSide === 2 ? match.side1 : null);
    if (winners.some((team) => !team) || losers.some((team) => !team)) {
      showToast('Die Halbfinalergebnisse sind unvollständig.');
      return;
    }
    const history = partnerHistoryFor(tournament);
    const finalTeams = pairMixedPlayers(
      (winners as MatchSide[]).flatMap((team) => team.map((id) => playerById(tournament, id)).filter((player): player is Player => Boolean(player))),
      history,
    );
    const finalMatches = createKnockoutMatches(finalTeams.teams, (progress.rounds.at(-1)?.round ?? 1) + 1, tournament.tableCount, uid, finalTeams.byeTeam);
    const nextMatches = [...finalMatches];
    if (playThirdPlace) {
      const thirdPlaceTeams = pairMixedPlayers(
        (losers as MatchSide[]).flatMap((team) => team.map((id) => playerById(tournament, id)).filter((player): player is Player => Boolean(player))),
        history,
      );
      const [thirdPlaceMatch] = createKnockoutMatches(thirdPlaceTeams.teams, (progress.rounds.at(-1)?.round ?? 1) + 1, tournament.tableCount, uid, thirdPlaceTeams.byeTeam);
      if (thirdPlaceMatch) {
        nextMatches.push({ ...thirdPlaceMatch, isThirdPlace: true });
      }
    }
    updateTournament({ matches: [...tournament.matches, ...nextMatches], phase: 'knockout' });
    showToast(playThirdPlace ? 'Finale und Spiel um Platz 3 erstellt.' : 'Finale erstellt; das Spiel um Platz 3 wird ausgelassen.');
  }
  function resetTournament() {
    if (!window.confirm('Dieses Turnier und alle zugehörigen Ergebnisse dauerhaft zurücksetzen? Andere Turniere bleiben erhalten.')) return;
    setTournament(blankTournament(today));
    showToast('Die Daten dieses Turniers wurden zurückgesetzt.');
  }
  function removeTournament() {
    const activeWorkspace = workspaceIndex.workspaces.find((workspace) => workspace.id === workspaceIndex.activeId);
    if (!activeWorkspace) return;
    const name = activeWorkspace.name || 'Unbenanntes Turnier';
    if (!window.confirm(`„${name}“ und alle zugehörigen Teilnehmer, Spiele und Ergebnisse dauerhaft aus der Turnierliste entfernen? Andere gespeicherte Turniere bleiben erhalten.`)) return;

    const removedKey = workspaceTournamentKey(workspaceIndex.activeId);
    const nextIndex = removeTournamentWorkspace(workspaceIndex, workspaceIndex.activeId);
    let previousSavedTournament: string | null = null;
    let nextTournament: Tournament;
    let nextUnreadableSavedData = false;
    let nextUnreadableSavedDataMessage: string | null = null;
    let nextUnreadableSavedDataRaw: string | null = null;
    let createdWorkspaceId: string | null = null;

    try {
      previousSavedTournament = localStorage.getItem(removedKey);
      localStorage.removeItem(removedKey);
      if (!nextIndex) {
        createdWorkspaceId = uid();
        const fresh = blankTournament(today);
        const replacementIndex: TournamentWorkspaceIndex = {
          activeId: createdWorkspaceId,
          workspaces: [{ id: createdWorkspaceId, name: 'Neues Turnier' }],
        };
        localStorage.setItem(workspaceTournamentKey(createdWorkspaceId), JSON.stringify(fresh));
        localStorage.setItem(WORKSPACE_INDEX_KEY, JSON.stringify(replacementIndex));
        skipWorkspaceSaveForId.current = replacementIndex.activeId;
        setWorkspaceIndex(replacementIndex);
        nextTournament = fresh;
      } else {
        const raw = localStorage.getItem(workspaceTournamentKey(nextIndex.activeId));
        if (!raw) {
          nextTournament = blankTournament(today);
        } else {
          const saved = parseStoredTournament(raw);
          if (!saved.success) {
            nextTournament = blankTournament(today);
            nextUnreadableSavedData = true;
            nextUnreadableSavedDataMessage = saved.message ?? null;
            nextUnreadableSavedDataRaw = raw;
          } else {
            nextTournament = {
              ...blankTournament(today),
              ...saved.tournament,
              groupRounds: saved.tournament.groupRounds ?? 3,
              pairs: saved.tournament.pairs ?? [],
              qualifiedIds: saved.tournament.qualifiedIds ?? [],
            };
          }
        }
        localStorage.setItem(WORKSPACE_INDEX_KEY, JSON.stringify(nextIndex));
        skipWorkspaceSaveForId.current = nextIndex.activeId;
        setWorkspaceIndex(nextIndex);
      }
    } catch {
      if (previousSavedTournament !== null) {
        try {
          localStorage.setItem(removedKey, previousSavedTournament);
        } catch {
          // Keep the visible app state unchanged if browser storage cannot restore the removed data.
        }
      }
      if (createdWorkspaceId) {
        try {
          localStorage.removeItem(workspaceTournamentKey(createdWorkspaceId));
        } catch {
          // Ignore cleanup errors while reporting the original storage failure.
        }
      }
      setToast('Das Turnier konnte wegen eines Speicherfehlers nicht sicher entfernt werden. Bitte prüfe den freien Speicherplatz und versuche es erneut.');
      return;
    }

    setTournament(nextTournament);
    setUnreadableSavedData(nextUnreadableSavedData);
    setUnreadableSavedDataMessage(nextUnreadableSavedDataMessage);
    setUnreadableSavedDataRaw(nextUnreadableSavedDataRaw);
    showToast(nextIndex
      ? `„${name}“ wurde entfernt. Ein anderes gespeichertes Turnier ist jetzt geöffnet.`
      : `„${name}“ wurde entfernt. Ein leeres Turnier wurde angelegt.`);
  }
  function switchTournament(id: string) {
    if (id === workspaceIndex.activeId) return;
    if (!workspaceIndex.workspaces.some((workspace) => workspace.id === id)) return;
    if (!unreadableSavedData) {
      if (!saveTournament(tournament)) return;
    }
    const raw = localStorage.getItem(workspaceTournamentKey(id));
    savedTournamentSnapshot.current = { workspaceId: id, raw };
    const nextIndex = selectTournamentWorkspace(workspaceIndex, id);
    setWorkspaceIndex(nextIndex);
    setModal(null);
    setUnreadableSavedData(false);
    setUnreadableSavedDataMessage(null);
    setUnreadableSavedDataRaw(null);
    if (!raw) {
      setTournament(blankTournament(today));
      return;
    }
    const saved = parseStoredTournament(raw);
    if (!saved.success) {
      setTournament(blankTournament(today));
      setUnreadableSavedData(true);
      setUnreadableSavedDataMessage(saved.message ?? null);
      setUnreadableSavedDataRaw(raw);
      return;
    }
    setTournament({
      ...blankTournament(today),
      ...saved.tournament,
      groupRounds: saved.tournament.groupRounds ?? 3,
      pairs: saved.tournament.pairs ?? [],
      qualifiedIds: saved.tournament.qualifiedIds ?? [],
    });
  }
  function createTournament(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = newTournamentName.trim();
    if (!name) return;
    const duplicate = modal === 'duplicate-tournament';
    const id = uid();
    const fresh = duplicate
      ? duplicateTournament(tournament, { name, date: today, copyParticipants, copySettings }, uid)
      : { ...blankTournament(today), name };
    const nextIndex = upsertTournamentWorkspace(workspaceIndex, { id, name });
    nextIndex.activeId = id;
    const activeKey = workspaceTournamentKey(workspaceIndex.activeId);
    const freshKey = workspaceTournamentKey(id);
    const indexRaw = JSON.stringify(nextIndex);
    const freshRaw = JSON.stringify(fresh);
    const writes: { key: string; value: string; previous: string | null }[] = [];
    try {
      const previousIndex = localStorage.getItem(WORKSPACE_INDEX_KEY);
      const previousActive = unreadableSavedData ? null : localStorage.getItem(activeKey);
      const previousFresh = localStorage.getItem(freshKey);
      if (!unreadableSavedData) writes.push({ key: activeKey, value: JSON.stringify(tournament), previous: previousActive });
      writes.push({ key: freshKey, value: freshRaw, previous: previousFresh });
      writes.push({ key: WORKSPACE_INDEX_KEY, value: indexRaw, previous: previousIndex });
      const written: typeof writes = [];
      try {
        for (const write of writes) {
          localStorage.setItem(write.key, write.value);
          written.push(write);
        }
      } catch (error) {
        for (const write of written.reverse()) {
          try {
            if (write.previous === null) localStorage.removeItem(write.key);
            else localStorage.setItem(write.key, write.previous);
          } catch {
            // Keep the current tournament active even if storage cannot undo a partial write.
          }
        }
        throw error;
      }
    } catch {
      setToast(`„${name}“ konnte wegen eines Speicherfehlers nicht angelegt werden. Das aktuelle Turnier blieb geöffnet. Prüfe den freien Speicherplatz und versuche es erneut.`);
      return;
    }
    savedTournamentSnapshot.current = { workspaceId: id, raw: freshRaw };
    setWorkspaceIndex(nextIndex);
    setTournament(fresh);
    setUnreadableSavedData(false);
    setUnreadableSavedDataMessage(null);
    setUnreadableSavedDataRaw(null);
    setNewTournamentName('');
    setModal(null);
    setCopyParticipants(false);
    setCopySettings(false);
    showToast(duplicate ? `„${name}“ wurde ohne Spielplan und Ergebnisse dupliziert.` : `„${name}“ wurde angelegt.`);
  }
  function continueWithBlankTournament(): 'continued' | 'save-failed' {
    const blank = blankTournament(today);
    const recoveryWorkspace = startupRecoveryWorkspace(workspaceIndex, blank.name);
    if (!recoveryWorkspace) return 'save-failed';
    const { index: nextIndex, tournamentKey } = recoveryWorkspace;
    const serializedTournament = JSON.stringify(blank);
    const serializedIndex = JSON.stringify(nextIndex);
    const writes: { key: string; value: string; previous: string | null }[] = [];
    try {
      const previousTournament = localStorage.getItem(tournamentKey);
      const previousIndex = localStorage.getItem(WORKSPACE_INDEX_KEY);
      if (previousTournament !== serializedTournament) {
        writes.push({ key: tournamentKey, value: serializedTournament, previous: previousTournament });
      }
      if (previousIndex !== serializedIndex) {
        writes.push({ key: WORKSPACE_INDEX_KEY, value: serializedIndex, previous: previousIndex });
      }
      const written: typeof writes = [];
      try {
        for (const write of writes) {
          localStorage.setItem(write.key, write.value);
          written.push(write);
        }
      } catch {
        for (const write of written.reverse()) {
          try {
            if (write.previous === null) localStorage.removeItem(write.key);
            else localStorage.setItem(write.key, write.previous);
          } catch {
            // Preserve the damaged source whenever storage still permits rollback.
          }
        }
        return 'save-failed';
      }
    } catch {
      return 'save-failed';
    }
    savedTournamentSnapshot.current = { workspaceId: nextIndex.activeId, raw: serializedTournament };
    setWorkspaceIndex(nextIndex);
    setTournament(blank);
    setUnreadableSavedData(false);
    setUnreadableSavedDataMessage(null);
    setUnreadableSavedDataRaw(null);
    return 'continued';
  }
  function restoreStartupBackup(raw: string): 'restored' | 'invalid' | 'save-failed' {
    const parsed = parseTournamentBackup(raw);
    if (!parsed.success) return 'invalid';
    const restoredTournament = parsed.tournament;
    const recoveryWorkspace = startupRecoveryWorkspace(workspaceIndex, restoredTournament.name);
    if (!recoveryWorkspace) return 'save-failed';
    const { index: restoredWorkspaceIndex, tournamentKey } = recoveryWorkspace;
    const serializedTournament = JSON.stringify(restoredTournament);
    const writes: { key: string; value: string; previous: string | null }[] = [];
    try {
      const previousTournament = localStorage.getItem(tournamentKey);
      const previousIndex = localStorage.getItem(WORKSPACE_INDEX_KEY);
      if (previousTournament !== serializedTournament) {
        writes.push({ key: tournamentKey, value: serializedTournament, previous: previousTournament });
      }
      const serializedIndex = JSON.stringify(restoredWorkspaceIndex);
      if (previousIndex !== serializedIndex) {
        writes.push({ key: WORKSPACE_INDEX_KEY, value: serializedIndex, previous: previousIndex });
      }
      const written: typeof writes = [];
      try {
        for (const write of writes) {
          localStorage.setItem(write.key, write.value);
          written.push(write);
        }
      } catch {
        for (const write of written.reverse()) {
          try {
            if (write.previous === null) localStorage.removeItem(write.key);
            else localStorage.setItem(write.key, write.previous);
          } catch {
            // Preserve the source data whenever storage still permits rollback.
          }
        }
        return 'save-failed';
      }
    } catch {
      return 'save-failed';
    }
    savedTournamentSnapshot.current = { workspaceId: restoredWorkspaceIndex.activeId, raw: serializedTournament };
    setWorkspaceIndex(restoredWorkspaceIndex);
    setTournament(restoredTournament);
    setUnreadableSavedData(false);
    setUnreadableSavedDataMessage(null);
    setUnreadableSavedDataRaw(null);
    return 'restored';
  }

  function restoreOrphanedTournaments(records: RecoverableSavedTournament[]): 'restored' | 'stale' | 'save-failed' {
    if (!records.length) return 'stale';
    const targetIds = new Set<string>();
    const writes: { key: string; value: string; previous: string | null }[] = [];
    let restoredIndex: TournamentWorkspaceIndex;
    let firstTournament: Tournament | null = null;
    let firstRaw = '';
    try {
      const previousIndex = localStorage.getItem(WORKSPACE_INDEX_KEY);
      const existingIndex = previousIndex === null ? null : parseTournamentWorkspaceIndex(previousIndex);
      const baseIndex = existingIndex ?? { activeId: '', workspaces: [] };
      let nextIndex = baseIndex;
      for (const [recordIndex, record] of records.entries()) {
        if (localStorage.getItem(record.key) !== record.raw) return 'stale';
        const parsed = parseStoredTournament(record.raw);
        if (!parsed.success) return 'stale';

        let id = '';
        let key = '';
        do {
          id = `tournament-recovered-${uid()}`;
          key = workspaceTournamentKey(id);
        } while (
          targetIds.has(id)
          || nextIndex.workspaces.some((workspace) => workspace.id === id)
          || localStorage.getItem(key) !== null
        );
        targetIds.add(id);
        const tournament = normalizeStoredTournament(parsed.tournament);
        const name = tournament.name.trim() || `Wiederhergestelltes Turnier ${recordIndex + 1}`;
        nextIndex = upsertTournamentWorkspace(nextIndex, { id, name });
        if (recordIndex === 0) {
          nextIndex = { ...nextIndex, activeId: id };
          firstTournament = tournament;
          firstRaw = record.raw;
        }
        writes.push({ key, value: record.raw, previous: null });
      }
      if (!firstTournament) return 'stale';
      restoredIndex = nextIndex;
      const serializedIndex = JSON.stringify(restoredIndex);
      if (previousIndex !== serializedIndex) {
        writes.push({ key: WORKSPACE_INDEX_KEY, value: serializedIndex, previous: previousIndex });
      }

      const written: typeof writes = [];
      try {
        for (const write of writes) {
          if (write.key !== WORKSPACE_INDEX_KEY && localStorage.getItem(write.key) !== null) {
            throw new Error('A recovery destination is already in use.');
          }
          if (write.key === WORKSPACE_INDEX_KEY && localStorage.getItem(write.key) !== write.previous) {
            throw new Error('The workspace list changed during recovery.');
          }
          localStorage.setItem(write.key, write.value);
          written.push(write);
        }
      } catch {
        for (const write of written.reverse()) {
          try {
            if (write.key !== WORKSPACE_INDEX_KEY && localStorage.getItem(write.key) === write.value) {
              localStorage.removeItem(write.key);
            } else if (write.key === WORKSPACE_INDEX_KEY && localStorage.getItem(write.key) === write.value) {
              if (write.previous === null) localStorage.removeItem(write.key);
              else localStorage.setItem(write.key, write.previous);
            }
          } catch {
            // Keep each original saved tournament intact if cleanup also fails.
          }
        }
        return 'save-failed';
      }
    } catch {
      return 'save-failed';
    }

    savedTournamentSnapshot.current = { workspaceId: restoredIndex.activeId, raw: firstRaw };
    skipWorkspaceSaveForId.current = restoredIndex.activeId;
    setWorkspaceIndex(restoredIndex);
    setTournament(firstTournament);
    setUnreadableSavedData(false);
    setUnreadableSavedDataMessage(null);
    setUnreadableSavedDataRaw(null);
    return 'restored';
  }

  const title = tournament.name || 'Vereinsturnier';
  const activeWorkspaceName = workspaceIndex.workspaces.find((workspace) => workspace.id === workspaceIndex.activeId)?.name || 'Unbenanntes Turnier';
  const routeLabel = location === '/participants' ? 'Mixed-Paare' : location === '/players' ? 'Spielerwertung' : location === '/groups' ? 'Gruppenphase' : location === '/knockout' ? 'KO-Runde' : location === '/settings' ? 'Einstellungen' : 'Turnier';
  const ignoredPairPlayerIds = editingPair ? [editingPair.menPlayerId, editingPair.womenPlayerId] : [];
  const existingPairPlayerNames = tournament.players
    .filter((player) => !ignoredPairPlayerIds.includes(player.id))
    .map((player) => player.name);
  const selectedImportedPairRows = pairImportTables[selectedPairImportTable]?.rows ?? [];
  const enteredPairNames = pastedPairs.trim()
    ? parsePairPasteRows(pastedPairs).flatMap((row) => row.names)
    : pairImportTables.length
      ? selectedImportedPairRows.flatMap((row) => row.names)
      : [menName, womenName];
  const pairPastePreviewRows: PairImportRow[] = pairImportTables.length
    ? selectedImportedPairRows
    : parsePairPasteRows(pastedPairs).map((row) => ({
      ...row,
      names: [row.names[0] ?? '', row.names[1] ?? ''] as [string, string],
      clubs: [pairMenClub, pairWomenClub],
      classes: [pairMenClass, pairWomenClass],
    }));
  const liveSimilarNameSuggestions = modal === 'pair'
    ? findPlayerNameSuggestions(enteredPairNames, existingPairPlayerNames)
    : [];
  const liveMissingPlayerNameSuggestions = modal === 'missing-player'
    ? findPlayerNameSuggestions([missingPlayerName], tournament.players.map((player) => player.name))
    : [];
  const duplicatePlayerContexts = duplicateNameWarning?.playerIds.flatMap((playerId) => {
    const player = tournament.players.find((candidate) => candidate.id === playerId);
    if (!player) return [];
    const playerPairs = tournament.pairs.flatMap((pair, pairIndex) => {
      const isMan = pair.menPlayerId === player.id;
      const isWoman = pair.womenPlayerId === player.id;
      if (!isMan && !isWoman) return [];
      const partner = playerById(tournament, isMan ? pair.womenPlayerId : pair.menPlayerId);
      const groupName = tournament.groups.find((group) => group.id === pair.groupId)?.name;
      return [`Paar ${pairIndex + 1}${partner ? ` mit ${partner.name}` : ''}${groupName ? ` · ${groupName}` : ''}`];
    });
    const category = player.category === 'men' ? 'Herrenfeld-Spieler' : 'Damenfeld-Spielerin';
    return [{
      id: player.id,
      text: `${category} · ${playerPairs.length ? playerPairs.join('; ') : 'nicht mit einem Paar verknüpft'}`,
    }];
  }) ?? [];
  if (location === '/monitor') return <>
    <Monitor tournament={tournament}/>
    {unreadableSavedData && <StartupRecoveryDialog
      recoveryBackup={startupRecoveryBackup}
      issueMessage={unreadableSavedDataMessage}
      unreadableDataRaw={unreadableSavedDataRaw}
      recoverableTournaments={initialState.recoverableSavedTournaments}
      onRestore={restoreStartupBackup}
      onRestoreOrphaned={restoreOrphanedTournaments}
      onContinue={continueWithBlankTournament}
    />}
  </>;
  return (
    <div className={`app-shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}>
      <aside className="side-rail">
        <div className="brand"><img className="brand-logo" src={`${import.meta.env.BASE_URL}djk-hafner-logo.png`} alt="DJK Hafner Straubing"/><div><div className="brand-name">{tournament.name || 'Plattenplan'}</div></div></div>
        <div className="nav-label">Turnier</div>
        <nav id="main-navigation" className="nav-list" aria-label="Hauptnavigation">
          <Link href="/" className={`nav-link ${location === '/' ? 'active' : ''}`} aria-label="Übersicht" title="Übersicht" data-testid="link-overview"><Activity size={16}/> <span className="nav-link-label">Übersicht</span></Link>
          <Link href="/participants" className={`nav-link ${location === '/participants' ? 'active' : ''}`} aria-label="Mixed-Paare" title="Mixed-Paare" data-testid="link-participants"><Users size={16}/> <span className="nav-link-label">Mixed-Paare</span></Link>
          <Link href="/players" className={`nav-link ${location === '/players' ? 'active' : ''}`} aria-label="Spielerwertung" title="Spielerwertung" data-testid="link-players"><Users size={16}/> <span className="nav-link-label">Spielerwertung</span></Link>
          <Link href="/groups" className={`nav-link ${location === '/groups' ? 'active' : ''}`} aria-label="Gruppenphase" title="Gruppenphase" data-testid="link-groups"><ListChecks size={16}/> <span className="nav-link-label">Gruppenphase</span></Link>
          <Link href="/knockout" className={`nav-link ${location === '/knockout' ? 'active' : ''}`} aria-label="KO-Runde" title="KO-Runde" data-testid="link-knockout"><Trophy size={16}/> <span className="nav-link-label">KO-Runde</span></Link>
          <Link href="/monitor" target="_blank" rel="noreferrer" className="nav-link" aria-label="Monitor" title="Monitor" data-testid="link-monitor"><MonitorIcon size={16}/> <span className="nav-link-label">Monitor</span></Link>
        </nav>
        <div className="nav-label">Verwaltung</div>
        <nav className="nav-list">
          <Link href="/settings" className={`nav-link ${location === '/settings' ? 'active' : ''}`} aria-label="Einstellungen" title="Einstellungen" data-testid="link-settings"><Settings2 size={16}/> <span className="nav-link-label">Einstellungen</span></Link>
        </nav>
        <div className="rail-foot">{dateLabel(tournament.date)}<br/>{tournament.pairs.length} Mixed-Paare · {tournament.players.length} Spieler</div>
      </aside>
      <div className="main-area">
        <header className="topbar"><div className="topbar-start"><button type="button" className="btn btn-quiet sidebar-toggle" onClick={() => setSidebarCollapsed((collapsed) => !collapsed)} aria-label={sidebarCollapsed ? 'Seitenleiste ausklappen' : 'Seitenleiste einklappen'} aria-expanded={!sidebarCollapsed} aria-controls="main-navigation" title={sidebarCollapsed ? 'Seitenleiste ausklappen' : 'Seitenleiste einklappen'} data-testid="button-toggle-sidebar">{sidebarCollapsed ? <PanelLeftOpen size={17}/> : <PanelLeftClose size={17}/>}</button><div className="crumb">Plattenplan <ChevronRight size={13} style={{ verticalAlign: 'middle', margin: '0 5px' }}/><b>{routeLabel}</b></div></div><div className="topbar-workspaces"><label className="sr-only" htmlFor="active-tournament">Aktives Turnier</label><select id="active-tournament" value={workspaceIndex.activeId} onChange={(event) => switchTournament(event.target.value)} aria-label="Aktives Turnier auswählen" data-testid="select-active-tournament">{workspaceIndex.workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name || 'Unbenanntes Turnier'}</option>)}</select><button type="button" className="btn btn-danger" onClick={removeTournament} aria-label={`Turnier „${activeWorkspaceName}“ entfernen`} title={`Turnier „${activeWorkspaceName}“ entfernen`} data-testid="button-remove-tournament"><Trash2 size={14}/></button><button type="button" className="btn btn-secondary" onClick={() => { setNewTournamentName(`${tournament.name || 'Turnier'} (Kopie)`); setCopyParticipants(false); setCopySettings(false); setModal('duplicate-tournament'); }} data-testid="button-duplicate-tournament"><Copy size={14}/>Duplizieren</button><button type="button" className="btn btn-primary" onClick={() => { setNewTournamentName(''); setModal('new-tournament'); }} data-testid="button-new-tournament"><Plus size={14}/>Neues Turnier</button></div></header>
        <main className="content">
          {tournamentSaveFailed && <section role="alert" aria-live="assertive" data-testid="alert-tournament-save-failed" style={{ marginBottom: 16, padding: 14, border: '1px solid #d69a35', borderRadius: 9, background: '#fff8e8', color: '#593d0a' }}>
            <strong style={{ display: 'block', marginBottom: 5 }}>Änderung nicht gespeichert</strong>
            <p style={{ margin: '0 0 12px', fontSize: 12, lineHeight: 1.5 }}>{tournamentSaveConflict
              ? 'Dieses Turnier wurde in einem anderen Tab geändert. Deine lokale Änderung bleibt hier sichtbar und wurde nicht gespeichert. Lade die neueste Fassung oder prüfe, welche lokalen Spielergebnisse du übernehmen möchtest.'
              : 'Deine aktuelle Änderung ist noch sichtbar, konnte aber nicht auf diesem Gerät gespeichert werden. Prüfe den verfügbaren Speicherplatz und versuche es erneut oder lade eine Sicherung herunter.'}</p>
            <div className="form-actions" style={{ margin: 0 }}>
              {tournamentSaveConflict
                ? <>
                  <button type="button" className="btn btn-secondary" onClick={openTournamentConflictReview} data-testid="button-review-tournament-conflict">Änderungen prüfen</button>
                  <button type="button" className="btn btn-secondary" onClick={loadLatestSavedTournament} data-testid="button-load-latest-tournament">Neueste Fassung laden</button>
                </>
                : <button type="button" className="btn btn-secondary" onClick={() => saveTournament(tournament)} data-testid="button-retry-tournament-save">Erneut speichern</button>}
              <button type="button" className="btn btn-secondary" onClick={() => downloadTournamentBackup(tournament)} data-testid="button-export-unsaved-backup">Sicherung herunterladen</button>
            </div>
          </section>}
          <Switch>
            <Route path="/"><Overview tournament={tournament} progress={progress} pending={pendingMatches.length} completedGroupMatches={completedGroupMatches} groupMatchCount={groupMatches.length} onAdd={() => openPair()} onStart={generateGroups}/></Route>
            <Route path="/participants"><Participants tournament={tournament} onAdd={() => openPair()} onEdit={openPair} onRemove={removePair} onRestoreMissingPlayer={openMissingPlayerRepair}/></Route>
            <Route path="/players"><Players tournament={tournament}/></Route>
            <Route path="/groups"><Groups tournament={tournament} tab={groupTab} setTab={setGroupTab} onScore={openScore} onStartMatch={startMatch} onAbortMatch={abortRunningMatch} onSetTable={setMatchTable} onGenerate={generateGroups} onKnockout={beginKnockout}/></Route>
            <Route path="/knockout"><Knockout tournament={tournament} progress={progress} onScore={openScore} onStartMatch={startMatch} onAbortMatch={abortRunningMatch} onSetTable={setMatchTable} onStart={beginKnockout} onContinue={continueKnockoutWithThirdPlace}/></Route>
        <Route path="/settings"><Settings tournament={tournament} onSave={updateTournament} onImport={importTournament} onImportConflict={reportTournamentImportConflict} onReviewConflict={openTournamentConflictReview} onReloadLatest={loadLatestSavedTournament} workspaceId={workspaceIndex.activeId} getStoredActiveWorkspaceId={() => {
          try {
            const raw = localStorage.getItem(WORKSPACE_INDEX_KEY);
            return raw === null ? workspaceIndex.activeId : parseTournamentWorkspaceIndex(raw)?.activeId ?? null;
          } catch {
            return null;
          }
        }} getSavedTournamentRaw={() => {
          try {
            return localStorage.getItem(workspaceTournamentKey(workspaceIndex.activeId));
          } catch {
            return null;
          }
        }} onReset={resetTournament}/></Route>
            <Route component={NotFound}/>
          </Switch>
        </main>
      </div>
      {conflictReview && <Modal title="Turnieränderungen vergleichen" onClose={() => setConflictReview(null)}>
        <p style={{ margin: '0 0 12px', fontSize: 12, lineHeight: 1.6 }}>
          Die neueste gespeicherte Fassung bleibt erhalten. Wähle lokale Spieländerungen aus, die darauf angewendet werden sollen. Andere neuere Turnierdaten bleiben bestehen.
        </p>
        <section aria-label="Ergebnisse der neuesten Fassung" data-testid="latest-saved-match-results" style={{ marginBottom: 12, padding: 10, border: '1px solid #e3e8e3', borderRadius: 8, fontSize: 12 }}>
          <strong>Ergebnisse der neuesten Fassung</strong>
          {conflictReview.latest.matches.filter((match) => match.status === 'completed' && !match.isBye).length
            ? <ul style={{ margin: '6px 0 0', paddingLeft: 20, lineHeight: 1.5 }}>
              {conflictReview.latest.matches.filter((match) => match.status === 'completed' && !match.isBye).map((match) => (
                <li key={match.id}>
                  {teamLabel(conflictReview.latest, match.side1)} gegen {match.side2 ? teamLabel(conflictReview.latest, match.side2) : 'Freilos'}
                  {' · '}{match.sets.map((set) => `${set.p1}:${set.p2}`).join(' · ')}
                </li>
              ))}
            </ul>
            : <p style={{ margin: '6px 0 0', color: '#637169' }}>Noch keine abgeschlossenen Spiele.</p>}
        </section>
        <div style={{ display: 'grid', gap: 9, maxHeight: '45vh', overflowY: 'auto' }} data-testid="conflict-match-changes">
          {conflictChangedMatches.map((matchId) => {
            const localMatch = tournament.matches.find((match) => match.id === matchId);
            const latestMatch = conflictReview.latest.matches.find((match) => match.id === matchId);
            const match = localMatch ?? conflictReview.base.matches.find((candidate) => candidate.id === matchId);
            const describe = (candidate: Match | undefined, source: Tournament) => {
              if (!candidate) return 'Entfernt';
              const status = candidate.status === 'completed' ? 'Beendet' : candidate.status === 'in_progress' ? 'Läuft' : 'Offen';
              const sides = `${teamLabel(source, candidate.side1)} gegen ${candidate.side2 ? teamLabel(source, candidate.side2) : 'Freilos'}`;
              const result = candidate.sets.length
                ? ` · ${candidate.sets.map((set) => `${set.p1}:${set.p2}`).join(' · ')}`
                : '';
              return `${sides} · Runde ${candidate.round} · ${status}${result}`;
            };
            return <label key={matchId} style={{ display: 'grid', gridTemplateColumns: '18px minmax(0, 1fr)', gap: 8, padding: 10, border: '1px solid #e3e8e3', borderRadius: 8, fontSize: 12, lineHeight: 1.5 }}>
              <input
                type="checkbox"
                checked={selectedConflictMatchIds.includes(matchId)}
                onChange={(event) => setSelectedConflictMatchIds((current) => event.target.checked
                  ? [...current, matchId]
                  : current.filter((id) => id !== matchId))}
                data-testid={`checkbox-conflict-match-${matchId}`}
              />
              <span>
                <strong>{match ? `${match.stage === 'group' ? 'Gruppenspiel' : 'KO-Spiel'} · Runde ${match.round}` : 'Spiel'}</strong>
                <span style={{ display: 'block', color: '#637169' }}>Neu gespeichert: {describe(latestMatch, conflictReview.latest)}</span>
                <span style={{ display: 'block', color: '#593d0a' }}>Deine lokale Fassung: {describe(localMatch, tournament)}</span>
              </span>
            </label>;
          })}
          {conflictChangedMatches.length === 0 && <p style={{ margin: 0, padding: 10, border: '1px solid #e3e8e3', borderRadius: 8, fontSize: 12 }} data-testid="conflict-no-local-match-changes">
            In deiner lokalen Fassung gibt es keine abweichenden Spieländerungen zum Übernehmen. Du kannst die neueste Fassung laden oder die lokale Sicherung herunterladen.
          </p>}
        </div>
        <div className="form-actions">
          <button type="button" className="btn btn-secondary" onClick={() => setConflictReview(null)} data-testid="button-cancel-conflict-review">Abbrechen</button>
          <button type="button" className="btn btn-primary" onClick={applySelectedConflictMatches} disabled={selectedConflictMatchIds.length === 0} data-testid="button-apply-conflict-matches">Ausgewählte Änderungen übernehmen</button>
        </div>
      </Modal>}
      {modal === 'pair' && <Modal title={editingPair ? 'Mixed-Paar bearbeiten' : 'Mixed-Paar anmelden'} onClose={closePairEditor}>
        <form onSubmit={(event) => { event.preventDefault(); savePairs(false, pairPastePreview); }}>
          {!pairPastePreview ? <>
            <div className="form-grid">
              <div className="field full"><label htmlFor="mixed-pairs-list">{editingPair ? 'Ein Paar einfügen' : 'Mehrere Paare einfügen'}</label><textarea id="mixed-pairs-list" value={pastedPairs} onChange={(e) => { setPastedPairs(e.target.value); setPairImportTables([]); setPairPastePreview(false); setPairPasteWarning(''); setPairImportStatus(''); clearSimilarNameWarnings(); }} placeholder={'Herrenfeld-Spieler\tDamenfeld-Spielerin\nMax Mustermann\tErika Beispiel'} data-testid="input-pair-list"/><div className="field-hint">{editingPair ? 'Beim Bearbeiten genau eine Zeile verwenden. Namen mit Tab, Semikolon oder | trennen.' : 'Eine Zeile pro Paar. Namen mit Tab, Semikolon oder | trennen. Jeder Name muss einmalig sein.'}</div></div>
              {!pastedPairs.trim() && <>
                <Field label="Spieler aus dem Herrenfeld" value={menName} onChange={(value) => { setMenName(value); clearSimilarNameWarnings(); }} testId="input-pair-man"/>
                <Field label="Spielerin aus dem Damenfeld" value={womenName} onChange={(value) => { setWomenName(value); clearSimilarNameWarnings(); }} testId="input-pair-woman"/>
              </>}
              <Field label="Verein für beide (optional)" value={pairClub} onChange={(value) => { setPairClub(value); setPairMenClub(value); setPairWomenClub(value); }} testId="input-pair-club"/>
              <Field label="Verein Herrenmitglied (optional)" value={pairMenClub} onChange={(value) => { setPairMenClub(value); setPairClub(''); }} testId="input-pair-man-club"/>
              <Field label="Verein Damenmitglied (optional)" value={pairWomenClub} onChange={(value) => { setPairWomenClub(value); setPairClub(''); }} testId="input-pair-woman-club"/>
              <Field label="Spielklasse Herrenmitglied (optional)" value={pairMenClass} onChange={setPairMenClass} testId="input-pair-man-class"/>
              <Field label="Spielklasse Damenmitglied (optional)" value={pairWomenClass} onChange={setPairWomenClass} testId="input-pair-woman-class"/>
            </div>
            <section aria-label="Paarliste aus Website importieren" style={{ marginTop: 18, padding: 12, border: '1px solid #dce5df', borderRadius: 8, background: '#f8faf8' }}>
              <strong>Website oder Tabellen-HTML importieren</strong>
              <div className="field-hint" style={{ marginTop: 4 }}>Unterstützt werden statische öffentliche Seiten. Anmeldungen, Cookies und JavaScript-Seiten werden nicht geladen.</div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'end', marginTop: 10 }}>
                <div className="field" style={{ flex: 1 }}><label htmlFor="pair-import-url">Öffentliche HTTPS-Adresse</label><input id="pair-import-url" type="url" value={pairImportUrl} onChange={(event) => setPairImportUrl(event.target.value)} placeholder="https://beispiel.de/meldeliste" data-testid="input-pair-import-url"/></div>
                <button type="button" className="btn btn-secondary" onClick={() => void fetchPairHtmlFromUrl()} disabled={pairImportLoading || !pairImportUrl.trim()} data-testid="button-fetch-pair-url">{pairImportLoading ? 'Lädt …' : 'Seite abrufen'}</button>
              </div>
              <div className="field" style={{ marginTop: 10 }}><label htmlFor="pair-import-html">Oder kopierten HTML-Code einfügen</label><textarea id="pair-import-html" value={pastedPairHtml} onChange={(event) => { setPastedPairHtml(event.target.value); setPairImportStatus(''); }} placeholder="<table>…</table>" data-testid="input-pair-import-html"/></div>
              <button type="button" className="btn btn-secondary" style={{ marginTop: 8 }} onClick={() => previewPairHtml(pastedPairHtml)} disabled={!pastedPairHtml.trim()} data-testid="button-parse-pair-html">HTML auswerten</button>
              {pairImportStatus && <p role="status" aria-live="polite" data-testid="pair-import-status" style={{ margin: '8px 0 0', fontSize: 12 }}>{pairImportStatus}</p>}
            </section>
          </> : <section aria-label="Vorschau der Paarliste" data-testid="pair-paste-preview" style={{ padding: 12, border: '1px solid #dce5df', borderRadius: 8, background: '#f8faf8' }}>
            <strong data-testid="pair-paste-preview-count">{pairPastePreviewRows.length} {pairPastePreviewRows.length === 1 ? 'Paar' : 'Paare'} in der Vorschau</strong>
            {pairImportTables.length > 1 && <div className="field" style={{ marginTop: 10 }}><label htmlFor="pair-import-table">Passende Tabelle auswählen</label><select id="pair-import-table" value={selectedPairImportTable} onChange={(event) => { setSelectedPairImportTable(Number(event.target.value)); setPairPasteWarning(''); setDuplicateNameWarning(null); }} data-testid="select-pair-import-table">{pairImportTables.map((table, index) => <option key={`${table.label}-${index}`} value={index}>{table.label} ({table.rows.length} Zeilen)</option>)}</select></div>}
            {pairPastePreviewRows.length
              ? <ol style={{ margin: '8px 0 0', paddingLeft: 24, display: 'grid', gap: 5 }} data-testid="pair-paste-preview-rows">
                {pairPastePreviewRows.map((row, index) => <li key={`${row.lineNumber}-${index}`}>
                  <span>{row.names[0] || 'Name fehlt'} · {row.names[1] || 'Name fehlt'}</span>
                  {(row.clubs.some(Boolean) || row.classes.some(Boolean)) && <>
                    <span style={{ display: 'block' }}>Herren: {row.clubs[0] || 'Verein offen'} · {row.classes[0] || 'Klasse offen'}</span>
                    <span style={{ display: 'block' }}>Damen: {row.clubs[1] || 'Verein offen'} · {row.classes[1] || 'Klasse offen'}</span>
                  </>}
                  {row.error && <strong style={{ display: 'block', color: '#9b352f' }}>Zeile {row.lineNumber}: {row.error}</strong>}
                </li>)}
              </ol>
              : <p style={{ margin: '8px 0 0', fontSize: 12 }}>Keine Paarzeilen erkannt.</p>}
            <p style={{ margin: '8px 0 0', fontSize: 12, color: '#637169' }}>Die Meldeliste bleibt unverändert, bis du die Paare anmeldest.</p>
            {pairImportStatus && <p role="status" data-testid="pair-import-status" style={{ margin: '8px 0 0', fontSize: 12 }}>{pairImportStatus}</p>}
          </section>}
          {pairPasteWarning && <div role="alert" aria-live="assertive" data-testid="pair-paste-warning" style={{ marginTop: 12, padding: 12, border: '1px solid #e5b35b', borderRadius: 8, background: '#fff8e8', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>{pairPasteWarning}</div>}
          {liveSimilarNameSuggestions.length > 0 && <div role="status" aria-live="polite" data-testid="similar-name-suggestions" style={{ marginTop: 12, padding: '9px 11px', border: '1px solid #e5b35b', borderRadius: 8, background: '#fffaf0', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>
            <strong>Ähnliche Namen in der Meldeliste:</strong>
            <ul style={{ margin: '4px 0 0', paddingLeft: 20 }}>{liveSimilarNameSuggestions.map(({ name, matches }, index) => <li key={`${name}-${index}`}>„{name}“ ähnelt {matches.map((match) => `„${match}“`).join(', ')}</li>)}</ul>
          </div>}
          {duplicateNameWarning && <div role="alert" aria-live="assertive" className="duplicate-name-warning" data-testid="duplicate-name-warning" style={{ marginTop: 12, padding: 12, border: '1px solid #e5b35b', borderRadius: 8, background: '#fff8e8', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>
            <strong>{duplicateNameWarning.message}</strong>
            <p style={{ margin: '5px 0 8px' }}>Ändere den Namen und speichere erneut. Die Meldung bleibt während der Korrektur sichtbar.</p>
            {duplicatePlayerContexts.length > 0
              ? <ul style={{ margin: '0 0 10px', paddingLeft: 20 }}>{duplicatePlayerContexts.map(({ id, text }, index) => <li key={id}>Datensatz {index + 1}: {text}</li>)}</ul>
              : <p style={{ margin: '0 0 10px' }}>Dieser Name kommt mehrfach in der aktuellen Eingabe vor.</p>}
            <button type="button" className="btn btn-secondary" onClick={() => setDuplicateNameWarning(null)} data-testid="button-dismiss-duplicate-warning">Meldung schließen</button>
          </div>}
          {similarNameWarnings.length > 0 && <div role="alert" data-testid="similar-name-warning" style={{ marginTop: 14, padding: 12, border: '1px solid #e5b35b', borderRadius: 8, background: '#fff8e8', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>
            <strong>Möglicher Schreibfehler bei Spielernamen</strong>
            <p style={{ margin: '5px 0 10px' }}>Diese Namen ähneln bereits registrierten Namen. Prüfe, ob sie richtig geschrieben sind:</p>
            <ul style={{ margin: '0 0 12px', paddingLeft: 20 }}>{similarNameWarnings.map(({ name, matches }) => <li key={name}>„{name}“ ähnelt {matches.map((match) => `„${match}“`).join(', ')}</li>)}</ul>
            <div className="form-actions" style={{ margin: 0 }}>
              <button type="button" className="btn btn-secondary" onClick={clearSimilarNameWarnings} data-testid="button-review-similar-names">Namen weiter prüfen</button>
              <button type="button" className="btn btn-primary" onClick={() => savePairs(true, true)} data-testid="button-accept-similar-names">Trotzdem speichern</button>
            </div>
          </div>}
          <div className="form-actions">
            {pairPastePreview && <button type="button" className="btn btn-secondary" onClick={() => { setPairPastePreview(false); setDuplicateNameWarning(null); clearSimilarNameWarnings(); }} data-testid="button-cancel-pair-preview">Zurück zur Eingabe</button>}
            <button type="button" className="btn btn-secondary" onClick={() => closePairEditor()} data-testid="button-cancel-pair">Abbrechen</button>
            <button className="btn btn-primary" type="submit" data-testid={pairPastePreview ? 'button-confirm-pair-paste' : 'button-save-pair'}><Check size={14}/>{pairPastePreview ? 'Paare anmelden' : editingPair ? 'Paar speichern' : 'Vorschau anzeigen'}</button>
          </div>
        </form>
      </Modal>}
      {(modal === 'new-tournament' || modal === 'duplicate-tournament') && <Modal title={modal === 'duplicate-tournament' ? 'Turnier duplizieren' : 'Neues Turnier anlegen'} onClose={() => setModal(null)}>
        <form onSubmit={createTournament}>
          <Field label="Name des Turniers" value={newTournamentName} onChange={setNewTournamentName} testId="input-new-tournament-name"/>
          {modal === 'duplicate-tournament' ? <>
            <p className="field-hint">Der Spielplan, laufende Spiele und Ergebnisse werden nie übernommen. Wähle, welche Turnierdaten kopiert werden sollen.</p>
            <div style={{ display: 'grid', gap: 10, marginTop: 14 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 9, fontSize: 12, color: '#294841' }}><input type="checkbox" checked={copyParticipants} onChange={(event) => setCopyParticipants(event.target.checked)} data-testid="checkbox-copy-participants"/>Meldeliste und Gruppen übernehmen</label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 9, fontSize: 12, color: '#294841' }}><input type="checkbox" checked={copySettings} onChange={(event) => setCopySettings(event.target.checked)} data-testid="checkbox-copy-settings"/>Datum und Turniereinstellungen übernehmen</label>
            </div>
          </> : <p className="field-hint">Dein aktuelles Turnier bleibt gespeichert. Das neue Turnier beginnt mit einer leeren Meldeliste.</p>}
          <div className="form-actions"><button type="button" className="btn btn-secondary" onClick={() => setModal(null)}>Abbrechen</button><button className="btn btn-primary" type="submit" disabled={!newTournamentName.trim()} data-testid="button-create-tournament"><Plus size={14}/>{modal === 'duplicate-tournament' ? 'Kopie erstellen' : 'Turnier anlegen'}</button></div>
        </form>
      </Modal>}
      {modal === 'score' && activeMatch && <Modal title={activeMatch.status === 'completed' ? 'Spielergebnis bearbeiten' : 'Spielergebnis eintragen'} onClose={() => setModal(null)} closeOnOutside={false}>
        <div className="score-match-teams" data-testid="score-match-teams"><PairNames tournament={tournament} side={activeMatch.side1}/><span className="vs">gegen</span><PairNames tournament={tournament} side={activeMatch.side2}/></div>
        <form onSubmit={saveScore}>
          <div style={{ display: 'grid', gap: 9 }}>
            {scoreInputsForMatch(activeMatch).map((score, i) => <div className="set-row" key={i}><label className="set-label" htmlFor={`score-set-${i + 1}`}>SATZ {i + 1}</label><input id={`score-set-${i + 1}`} name={`score-set-${i + 1}`} type="text" inputMode="text" maxLength={7} placeholder="11:7, 5 oder -7" defaultValue={score} aria-label={`Ergebnis für Satz ${i + 1}; Eingabe aus Sicht von ${teamLabel(tournament, activeMatch.side1)}`} data-testid={`input-score-set-${i + 1}`}/></div>)}
          </div>
          <p className="field-hint" style={{ marginTop: 12 }}>Zwei Gewinnsätze. Gib den vollständigen Stand ein (11:7) oder aus Sicht des zuerst genannten Paars 5 bzw. +5 (11:5) oder -7 (7:11). Eine Zahl ohne Vorzeichen zählt wie +. Ein Satz zählt ab 11 Punkten mit zwei Punkten Abstand.</p>
          <div className="form-actions"><button type="button" className="btn btn-secondary" onClick={() => setModal(null)} data-testid="button-cancel-score">Abbrechen</button><button className="btn btn-primary" type="submit" data-testid="button-save-score"><Check size={14}/>Ergebnis speichern</button></div>
        </form>
      </Modal>}
      {modal === 'missing-player' && missingPlayerTarget && <Modal title="Fehlenden Spieler wiederherstellen" onClose={() => setModal(null)}>
        <form onSubmit={saveMissingPlayer}>
          <p style={{ margin: '0 0 12px', fontSize: 12, lineHeight: 1.6 }}>
            Paar {tournament.pairs.findIndex((pair) => pair.id === missingPlayerTarget.pairId) + 1} · {missingPlayerTarget.category === 'men' ? 'Herrenfeld' : 'Damenfeld'}. Der vorhandene Verweis bleibt erhalten; Turnierplan und weitere Daten werden nicht geändert.
          </p>
          <Field
            label={missingPlayerTarget.category === 'men' ? 'Name des fehlenden Spielers' : 'Name der fehlenden Spielerin'}
            value={missingPlayerName}
            onChange={setMissingPlayerName}
            testId="input-restore-missing-player-name"
          />
          {liveMissingPlayerNameSuggestions.length > 0 && <div role="status" aria-live="polite" data-testid="missing-player-name-suggestions" style={{ marginTop: 12, padding: '9px 11px', border: '1px solid #e5b35b', borderRadius: 8, background: '#fffaf0', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>
            <strong>Ähnliche Namen in der Meldeliste:</strong>
            <ul style={{ margin: '4px 0 0', paddingLeft: 20 }}>{liveMissingPlayerNameSuggestions.map(({ name, matches }, index) => <li key={`${name}-${index}`}>„{name}“ ähnelt {matches.map((match) => `„${match}“`).join(', ')}</li>)}</ul>
          </div>}
          <div className="form-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setModal(null)} data-testid="button-cancel-restore-missing-player">Abbrechen</button>
            <button type="submit" className="btn btn-primary" disabled={!missingPlayerName.trim()} data-testid="button-save-restore-missing-player">Spieler wiederherstellen</button>
          </div>
        </form>
      </Modal>}
      {modal === 'roster-conflict' && <Modal title="Meldeliste muss geprüft werden" onClose={() => setModal(null)}>
        <p style={{ margin: '0 0 12px', fontSize: 12, lineHeight: 1.6 }}>
          Für diese gespeicherten Paare kann kein Spielplan erstellt werden. Prüfe die mehrfachen Zuordnungen und fehlenden Spielerdatensätze:
        </p>
        <ul className="roster-conflict-list" data-testid="roster-conflict-list" style={{ margin: '0 0 14px', paddingLeft: 20, fontSize: 12, lineHeight: 1.7 }}>
          {findPairRosterConflicts(tournament).map((conflict) => {
            const conflictingPairs = conflict.pairIds.flatMap((pairId) => {
              const pairIndex = tournament.pairs.findIndex((pair) => pair.id === pairId);
              const pair = tournament.pairs[pairIndex];
              if (!pair || pairIndex < 0) return [];
              return [{
                id: pair.id,
                number: pairIndex + 1,
                names: [
                  playerById(tournament, pair.womenPlayerId)?.name ?? 'Unbekannte Spielerin',
                  playerById(tournament, pair.menPlayerId)?.name ?? 'Unbekannter Spieler',
                ],
                pair,
              }];
            });
            return <li className="roster-conflict-item" key={conflict.playerId}>
              <strong>{playerById(tournament, conflict.playerId)?.name ?? 'Unbekannter Spieler'}</strong>
              {' ist in folgenden Paaren eingetragen:'}
              <ul className="roster-conflict-pairs" style={{ margin: '4px 0 6px', paddingLeft: 18 }}>
                {conflictingPairs.map((pair) => <li className="roster-conflict-pair" key={pair.id}>
                  <span>Paar {pair.number}: {pair.names.join(' + ')}</span>
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => openPair(pair.pair, true)}
                    data-testid={`button-edit-conflict-pair-${pair.id}`}
                  >Bearbeiten</button>
                </li>)}
              </ul>
            </li>;
          })}
          {findMissingPairPlayerReferences(tournament).map((missing) => {
            const pairNumber = tournament.pairs.findIndex((pair) => pair.id === missing.pairId) + 1;
            return <li key={`missing-${missing.pairId}-${missing.category}`}>
              <strong>Spielerdatensatz fehlt</strong>
              {' (ID '}{missing.playerId}{') in Paar '}{pairNumber} · {missing.category === 'men' ? 'Herrenfeld' : 'Damenfeld'}{' '}
              <button type="button" className="btn btn-quiet" onClick={() => openMissingPlayerRepair(missing.pairId, missing.category)} data-testid={`button-restore-missing-${missing.pairId}-${missing.category}`}>Spieler wiederherstellen</button>
            </li>;
          })}
        </ul>
        <div className="warning-box" style={{ marginBottom: 16 }}>
          Bei einem fehlenden Datensatz kannst du den Namen direkt hier wiederherstellen. Doppelte Zuordnungen lassen sich weiterhin über „Mixed-Paare“ bearbeiten.
        </div>
        <div className="form-actions">
          <button type="button" className="btn btn-secondary" onClick={() => setModal(null)} data-testid="button-close-roster-conflict">Später</button>
          <Link href="/participants" className="btn btn-primary" onClick={() => setModal(null)} data-testid="link-fix-roster-conflict">Mixed-Paare öffnen</Link>
        </div>
      </Modal>}
      {unreadableSavedData && <StartupRecoveryDialog
        recoveryBackup={startupRecoveryBackup}
        issueMessage={unreadableSavedDataMessage}
        unreadableDataRaw={unreadableSavedDataRaw}
        recoverableTournaments={initialState.recoverableSavedTournaments}
        onRestore={restoreStartupBackup}
        onRestoreOrphaned={restoreOrphanedTournaments}
        onContinue={continueWithBlankTournament}
      />}
      {toast && <div className="toast-message" role="status" data-testid="status-toast">{toast}</div>}
    </div>
  );
}

function Field({ label, value, onChange, testId, type = 'text' }: { label: string; value: string; onChange: (value: string) => void; testId: string; type?: string }) {
  return <div className="field"><label htmlFor={testId}>{label}</label><input id={testId} type={type} value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId}/></div>;
}
function scoreInputsForMatch(match: Match): string[] {
  const inputs: string[] = [];
  let side1Wins = 0;
  let side2Wins = 0;
  for (const set of match.sets) {
    if (side1Wins === 2 || side2Wins === 2) break;
    inputs.push(`${set.p1}:${set.p2}`);
    if (set.p1 > set.p2) side1Wins += 1;
    else side2Wins += 1;
  }
  return [...inputs, ...Array.from({ length: Math.max(0, 3 - inputs.length) }, () => '')];
}
function Modal({ title, children, onClose, dismissible = true, initialFocus = 'field', closeOnOutside = true }: { title: string; children: ReactNode; onClose: () => void; dismissible?: boolean; initialFocus?: 'field' | 'button'; closeOnOutside?: boolean }) {
  const contentRef = useRef<HTMLDivElement>(null);
  return <DialogPrimitive.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="app-dialog-overlay"/>
      <DialogPrimitive.Content
        ref={contentRef}
        className="app-dialog"
        aria-describedby={undefined}
        onPointerDownOutside={closeOnOutside ? undefined : (event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          const selector = initialFocus === 'button'
            ? 'button:not([disabled])'
            : 'input:not([disabled]), textarea:not([disabled]), select:not([disabled])';
          const firstTarget = contentRef.current?.querySelector<HTMLElement>(selector);
          if (firstTarget) {
            event.preventDefault();
            firstTarget.focus();
          }
        }}
      >
        <div className="modal-head"><DialogPrimitive.Title className="modal-title">{title}</DialogPrimitive.Title>{dismissible && <DialogPrimitive.Close asChild><button type="button" className="modal-close" aria-label="Dialog schließen" data-testid="button-close-modal"><X size={18}/></button></DialogPrimitive.Close>}</div>
        <div className="modal-body">{children}</div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}
function StartupRecoveryDialog({ recoveryBackup, issueMessage, unreadableDataRaw, recoverableTournaments, onRestore, onRestoreOrphaned, onContinue }: {
  recoveryBackup: string | null;
  issueMessage: string | null;
  unreadableDataRaw: string | null;
  recoverableTournaments: RecoverableSavedTournament[];
  onRestore: (raw: string) => 'restored' | 'invalid' | 'save-failed';
  onRestoreOrphaned: (records: RecoverableSavedTournament[]) => 'restored' | 'stale' | 'save-failed';
  onContinue: () => 'continued' | 'save-failed';
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const backupReadRequest = useRef(0);
  const [error, setError] = useState('');
  const [copyFeedback, setCopyFeedback] = useState('');
  const [selectedBackup, setSelectedBackup] = useState<{
    raw: string;
    fileName: string;
    tournamentName: string;
    timestamp: string | null;
    timestampLabel: 'Exportiert am' | 'Datei geändert am';
  } | null>(null);
  async function importBackup(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    const requestId = ++backupReadRequest.current;
    setError('');
    setCopyFeedback('');
    setSelectedBackup(null);
    try {
      const raw = await file.text();
      if (requestId !== backupReadRequest.current) return;
      const parsed = parseTournamentBackup(raw);
      if (!parsed.success) {
        setError(parsed.message);
        return;
      }
      const embeddedExportAt = backupExportedAt(raw);
      const hasUsableExportAt = Boolean(embeddedExportAt && dateTimeLabel(embeddedExportAt) !== 'Zeitpunkt nicht angegeben');
      const fileModifiedAt = new Date(file.lastModified);
      setSelectedBackup({
        raw,
        fileName: file.name,
        tournamentName: parsed.tournament.name || 'Unbenanntes Turnier',
        timestamp: hasUsableExportAt
          ? embeddedExportAt
          : Number.isNaN(fileModifiedAt.getTime()) ? null : fileModifiedAt.toISOString(),
        timestampLabel: hasUsableExportAt ? 'Exportiert am' : 'Datei geändert am',
      });
    } catch {
      if (requestId !== backupReadRequest.current) return;
      setSelectedBackup(null);
      setError('Die ausgewählte Sicherungsdatei konnte nicht gelesen werden. Bitte wähle eine andere JSON-Sicherung oder fahre mit einem leeren Turnier fort.');
    }
  }
  async function copyError() {
    if (!error) return;
    setCopyFeedback(await copyTextToClipboard(error)
      ? 'Die Fehlermeldung wurde kopiert.'
      : 'Die Fehlermeldung konnte nicht kopiert werden. Bitte markiere den vollständigen Text und kopiere ihn manuell.');
  }
  function restoreRecoveryCopy() {
    if (!recoveryBackup) return;
    const result = onRestore(recoveryBackup);
    if (result === 'invalid') setError('Die Wiederherstellungskopie ist ungültig und kann nicht geladen werden.');
    if (result === 'save-failed') setError('Die Wiederherstellung konnte nicht gespeichert werden. Die beschädigten gespeicherten Daten und dieses Fenster bleiben erhalten. Prüfe den freien Speicherplatz im Browser und versuche es erneut.');
  }
  function restoreSelectedBackup() {
    if (!selectedBackup) return;
    const result = onRestore(selectedBackup.raw);
    if (result === 'invalid') setError('Die Sicherung ist ungültig und kann nicht geladen werden.');
    if (result === 'save-failed') setError('Die Sicherung konnte nicht gespeichert werden. Die beschädigten gespeicherten Daten und dieses Fenster bleiben erhalten. Prüfe den freien Speicherplatz im Browser und versuche es erneut.');
  }
  function continueWithBlankTournament() {
    if (onContinue() === 'save-failed') {
      setError('Das leere Turnier konnte nicht gespeichert werden. Die beschädigten gespeicherten Daten und dieses Fenster bleiben erhalten. Prüfe den freien Speicherplatz im Browser und versuche es erneut.');
    }
  }
  function restoreOrphanedTournaments() {
    const result = onRestoreOrphaned(recoverableTournaments);
    if (result === 'stale') setError('Die gefundenen Turnierdaten haben sich geändert oder sind nicht mehr gültig. Lade die Seite neu, um erneut zu suchen.');
    if (result === 'save-failed') setError('Die gefundenen Turniere konnten nicht sicher wiederhergestellt werden. Die ursprünglichen Daten und dieses Fenster bleiben erhalten. Prüfe den freien Speicherplatz im Browser und versuche es erneut.');
  }
  return <Modal title="Gespeicherte Turnierdaten nicht lesbar" onClose={() => {}} dismissible={false} initialFocus="button">
    <p style={{ margin: '0 0 12px', fontSize: 12, lineHeight: 1.65 }} role="alert" data-testid="alert-unreadable-tournament">
      {issueMessage
        ? `Die gespeicherten Turnierdaten können nicht geladen werden: ${issueMessage} Sie wurden noch nicht überschrieben.`
        : 'Die gespeicherten Turnierdaten sind beschädigt oder unvollständig. Sie wurden noch nicht überschrieben.'}
    </p>
    <p style={{ margin: '0 0 14px', fontSize: 12, lineHeight: 1.65 }}>
      Du kannst die unlesbaren Rohdaten herunterladen und für eine spätere Prüfung aufbewahren. Lade, falls vorhanden, eine Wiederherstellungskopie oder wähle eine heruntergeladene Sicherung. Erst wenn du ausdrücklich fortfährst, wird ein leeres Turnier gespeichert.
    </p>
    {error && <div style={{ margin: '0 0 12px', color: '#990000', fontSize: 12 }}><p style={{ margin: '0 0 8px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} role="alert" data-testid="text-startup-backup-error">{error}</p><button type="button" className="btn btn-secondary" onClick={() => void copyError()} data-testid="button-copy-startup-backup-error"><Copy size={14}/>Fehlermeldung kopieren</button>{copyFeedback && <p role="status" aria-live="polite" data-testid="startup-backup-copy-feedback" style={{ margin: '8px 0 0' }}>{copyFeedback}</p>}</div>}
    {selectedBackup && <div style={{ margin: '0 0 12px', padding: 10, border: '1px solid #e8ece8', borderRadius: 8 }} data-testid="startup-backup-preview">
      <p style={{ margin: '0 0 4px', fontSize: 12, fontWeight: 700, color: '#405b54' }}>{selectedBackup.fileName}</p>
      <p style={{ margin: '0 0 4px', fontSize: 12 }} data-testid="startup-backup-tournament-name">{selectedBackup.tournamentName}</p>
      <p style={{ margin: 0, fontSize: 11, color: '#646b72' }} data-testid="startup-backup-timestamp">{selectedBackup.timestampLabel} {dateTimeLabel(selectedBackup.timestamp)}.</p>
    </div>}
    {recoverableTournaments.length > 0 && <section style={{ margin: '0 0 14px', padding: 12, border: '1px solid #b8d8ca', borderRadius: 8, background: '#f5fbf7' }} data-testid="startup-recoverable-tournaments">
      <strong style={{ fontSize: 12 }}>Weitere gespeicherte Turniere gefunden</strong>
      <p style={{ margin: '5px 0 10px', fontSize: 11, lineHeight: 1.5 }}>Diese gültigen Turniere sind noch im Browser gespeichert, aber nicht in der beschädigten Turnierliste. Prüfe die Namen und Inhalte. Beim Wiederherstellen werden Kopien mit neuen Einträgen angelegt; die gefundenen Originaldaten bleiben unverändert.</p>
      <ul style={{ maxHeight: 180, overflowY: 'auto', margin: '0 0 10px', paddingLeft: 20 }} data-testid="startup-recoverable-tournament-list">
        {recoverableTournaments.map(({ id, tournament }, index) => <li key={id} data-testid={`startup-recoverable-tournament-${index}`} style={{ marginBottom: 7, fontSize: 11, lineHeight: 1.45 }}>
          <strong>{tournament.name.trim() || `Unbenanntes Turnier ${index + 1}`}</strong>
          {' · '}{dateLabel(tournament.date)}
          {' · '}{tournament.players.length} Spieler
          {' · '}{tournament.pairs.length} Paare
          {' · '}{tournament.matches.length} Spiele
        </li>)}
      </ul>
      <button type="button" className="btn btn-primary" onClick={restoreOrphanedTournaments} data-testid="button-restore-orphaned-tournaments">Alle gefundenen Turniere wiederherstellen ({recoverableTournaments.length})</button>
    </section>}
    <input ref={inputRef} type="file" accept=".json,application/json" onChange={importBackup} style={{ display: 'none' }} data-testid="input-startup-backup"/>
    <div className="form-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
      {unreadableDataRaw !== null && <button type="button" className="btn btn-secondary" onClick={() => downloadUnreadableTournamentData(unreadableDataRaw)} data-testid="button-download-unreadable-tournament"><Download size={14}/>Unlesbare Daten herunterladen</button>}
      {recoveryBackup && <button type="button" className="btn btn-secondary" onClick={restoreRecoveryCopy} data-testid="button-load-startup-recovery">Wiederherstellungskopie laden</button>}
      <button type="button" className="btn btn-secondary" onClick={() => inputRef.current?.click()} data-testid="button-select-startup-backup">Sicherung auswählen</button>
      {selectedBackup && <button type="button" className="btn btn-primary" onClick={restoreSelectedBackup} data-testid="button-confirm-startup-backup">Sicherung laden</button>}
      <button type="button" className="btn btn-danger" onClick={continueWithBlankTournament} data-testid="button-continue-blank">Mit leerem Turnier fortfahren</button>
    </div>
  </Modal>;
}
function PageHeading({ eyebrow, title, subtitle, action }: { eyebrow: string; title: string; subtitle: string; action?: ReactNode }) {
  return <div className="page-heading"><div><div className="eyebrow">{eyebrow}</div><h1 className="page-title">{title}</h1><p className="page-subtitle">{subtitle}</p></div>{action}</div>;
}
function PairNames({ tournament, side, className, testId }: { tournament: Tournament; side: MatchSide | null; className?: string; testId?: string }) {
  const orderedSide = mixedSideInDisplayOrder(tournament, side);
  if (!orderedSide) return <span className={`pair-names ${className ?? ''}`} data-testid={testId}>Freilos</span>;
  return <span className={`pair-names ${className ?? ''}`} data-testid={testId}>
    {orderedSide.map((playerId, index) => <span key={`${playerId}-${index}`}>{playerById(tournament, playerId)?.name ?? 'Offen'}</span>)}
  </span>;
}
function MatchTableInput({ match, tournament, onChange }: { match: Match; tournament: Tournament; onChange: (match: Match, value: string) => void }) {
  const [open, setOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!pickerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);
  if (match.isBye) return null;
  const tableCount = tournament.tableCount;
  const occupiedTables = new Set(tournament.matches
    .filter((candidate) =>
      candidate.id !== match.id &&
      candidate.stage === match.stage &&
      candidate.round === match.round &&
      candidate.tableNumber !== null,
    )
    .map((candidate) => candidate.tableNumber as number));
  const availableTables = Array.from({ length: Math.max(0, Math.floor(tableCount)) }, (_, index) => index + 1);
  return <div className="match-table-input">
    <span>Tisch</span>
    <div className={`match-table-picker ${open ? 'is-open' : ''}`} ref={pickerRef}>
      <button
        type="button"
        className="match-table-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Tisch für ${match.stage === 'group' ? 'Gruppenrunde' : 'KO-Runde'} ${match.round}: ${match.tableNumber ?? 'auswählen'}`}
        data-testid={`button-match-table-${match.id}`}
        onClick={() => setOpen((value) => !value)}
      >
        {match.tableNumber === null ? 'Auswählen' : `Tisch ${match.tableNumber}`}<ChevronDown size={13}/>
      </button>
      {open && <div className="match-table-menu" role="listbox" aria-label={`Tisch für Runde ${match.round}`} data-testid={`menu-match-table-${match.id}`}>
        {match.tableNumber !== null && <button type="button" role="option" aria-selected="false" className="match-table-option" data-testid={`option-clear-match-table-${match.id}`} onClick={() => { onChange(match, ''); setOpen(false); }}>Tischzuweisung entfernen</button>}
        {match.tableNumber !== null && match.tableNumber > tableCount && <button type="button" role="option" aria-selected="true" className="match-table-option" onClick={() => { onChange(match, ''); setOpen(false); }}>Tisch {match.tableNumber} · nicht verfügbar</button>}
        {availableTables.map((tableNumber) => <button
          key={tableNumber}
          type="button"
          role="option"
          aria-selected={match.tableNumber === tableNumber}
          disabled={occupiedTables.has(tableNumber)}
          className="match-table-option"
          data-testid={`option-match-table-${match.id}-${tableNumber}`}
          onClick={() => { onChange(match, String(tableNumber)); setOpen(false); }}
        >Tisch {tableNumber}{occupiedTables.has(tableNumber) ? ' · belegt' : match.tableNumber === tableNumber ? ' · gewählt' : ''}</button>)}
      </div>}
    </div>
  </div>;
}
function RefereePrintSheets({ tournament, stage, matches }: { tournament: Tournament; stage: Match['stage']; matches: Match[] }) {
  if (!matches.length) return null;
  const round = matches[0].round;
  return <div className="referee-print-root" data-testid="referee-print-sheets">
    {matches.map((match, index) => {
      const side1Sets = match.sets.filter((set) => set.p1 > set.p2).length;
      const side2Sets = match.sets.filter((set) => set.p2 > set.p1).length;
      return <article className="referee-sheet" key={match.id} data-testid={`referee-sheet-${match.id}`}>
      <header className="referee-sheet-header">
        <div>
          <div className="referee-sheet-eyebrow">{tournament.name || 'Tischtennis-Turnier'}</div>
          <h1>Schiedsrichterzettel</h1>
          <p>{stage === 'group' ? 'Gruppenphase' : match.isThirdPlace ? 'Spiel um Platz 3' : 'KO-Runde'} · Runde {round} · Tisch {match.tableNumber ?? '________'}</p>
        </div>
        <div className="referee-sheet-number">{index + 1} / {matches.length}</div>
      </header>
      <div className="referee-sheet-teams">
        <div className="referee-sheet-team"><span>Seite A</span><PairNames tournament={tournament} side={match.side1}/></div>
        <div className="referee-sheet-vs">gegen</div>
        <div className="referee-sheet-team"><span>Seite B</span><PairNames tournament={tournament} side={match.side2}/></div>
      </div>
      <table className="referee-score-table">
        <thead><tr><th>Satz</th><th>Seite A</th><th>Seite B</th><th>Gewinner</th></tr></thead>
        <tbody>{[0, 1, 2].map((setIndex) => {
          const set = match.sets[setIndex];
          return <tr key={setIndex}><th>{setIndex + 1}</th><td>{set?.p1 ?? ''}</td><td>{set?.p2 ?? ''}</td><td>{set ? (set.p1 > set.p2 ? 'A' : 'B') : ''}</td></tr>;
        })}</tbody>
      </table>
      <div className="referee-match-result"><span>Endergebnis</span><strong>Seite A {match.status === 'completed' ? side1Sets : '____'} : {match.status === 'completed' ? side2Sets : '____'} Seite B</strong></div>
      <footer className="referee-sheet-signatures">
        <span>Schiedsrichter/in</span><span>Unterschrift</span>
      </footer>
    </article>;
    })}
  </div>;
}
function Overview({ tournament, progress, pending, completedGroupMatches, groupMatchCount, onAdd, onStart }: { tournament: Tournament; progress: ReturnType<typeof bracketProgress>; pending: number; completedGroupMatches: number; groupMatchCount: number; onAdd: () => void; onStart: () => void }) {
  const phaseNames = { setup: 'Einrichtung', groups: 'Gruppenphase', knockout: 'KO-Runde', finished: 'Beendet' };
  return <>
    <PageHeading eyebrow="Turnierübersicht" title={tournament.name || 'Dein Turniertag, im Überblick.'} subtitle={tournament.name ? dateLabel(tournament.date) : 'Alles für einen reibungslosen Spieltag an einem Ort.'} action={<Link href="/settings" className="btn btn-secondary" data-testid="button-edit-tournament"><Pencil size={14}/>Turnierdaten</Link>}/>
    <div className="metrics">
      <Metric label="Mixed-Paare" value={tournament.pairs.length} detail={`${tournament.players.length} Spieler eingetragen`} icon={<Users size={15}/>}/>
      <Metric label="Gesamtgruppe" value={tournament.groups.length === 1 ? 1 : tournament.groups.length || '–'} detail={tournament.groups.length > 1 ? 'Alte Einteilung · neuen Spielplan erstellen' : tournament.groups.length ? `${tournament.groupRounds} Runden · beste Spieler je Feld weiter` : 'Spielplan noch offen'} icon={<Table2 size={15}/>}/>
      <Metric label="Offene Spiele" value={pending} detail={tournament.matches.length ? `${completedGroupMatches} Vorrundenspiele abgeschlossen` : 'Noch keine Begegnungen'} icon={<Clock3 size={15}/>}/>
      <Metric label="Turnierphase" value={phaseNames[tournament.phase]} detail={tournament.tableCount + ' Tische verfügbar'} icon={<Flag size={15}/>}/>
    </div>
    <div className="overview-grid">
      <section className="panel">
         <div className="panel-head"><div><div className="panel-title">Spieltag im Blick</div><div className="panel-note">Der aktuelle Stand deines Turniers</div></div><Activity size={17} color="#990000"/></div>
        <div className="panel-body">
          {tournament.pairs.length === 0 ? <div className="empty-state"><div className="empty-icon"><ClipboardList size={20}/></div><h3>Dein Turnier beginnt hier</h3><p>Melde zuerst die festen Mixed-Paare an. Runde 1 startet mit diesen Teams; danach werden die Partner neu zugelost.</p><button className="btn btn-primary" onClick={onAdd} data-testid="button-add-first-pair"><Plus size={14}/>Erstes Mixed-Paar anmelden</button></div> :
          <><div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 19 }}><div><div className="panel-title">Spiele in der Gesamtgruppe</div><div className="panel-note">Fortschritt in der Vorrunde</div></div><Link href="/groups" className="btn btn-quiet" data-testid="link-open-groups">Zur Gruppenphase <ChevronRight size={14}/></Link></div>
            <div className="progress-wrap"><div className="progress-track"><div className="progress-fill" style={{ width: `${groupMatchCount ? completedGroupMatches / groupMatchCount * 100 : 0}%` }}/></div><span className="progress-count">{completedGroupMatches} / {groupMatchCount} Spiele</span></div>
            <div style={{ display: 'flex', gap: 9, flexWrap: 'wrap', marginTop: 22 }}>
              {tournament.groups.length !== 1 ? <button className="btn btn-primary" onClick={onStart} data-testid="button-create-schedule"><Shuffle size={14}/>{tournament.groups.length > 1 ? 'Gesamtgruppe erstellen' : 'Spielplan erstellen'}</button> : null}
              {tournament.groups.length === 1 && completedGroupMatches === groupMatchCount && !tournament.qualifiedIds?.length && <Link href="/groups" className="btn btn-primary" data-testid="button-start-knockout"><Trophy size={14}/>KO-Runde vorbereiten</Link>}
              {progress.championIds && <div className="pill pill-done"><Crown size={13}/>Turniersieger: <PairNames tournament={tournament} side={progress.championIds}/></div>}
            </div>
          </>}
        </div>
      </section>
      <section className="panel">
         <div className="panel-head"><div><div className="panel-title">Nächste Schritte</div><div className="panel-note">Ein einfacher Ablauf, ohne Tabellenchaos</div></div><CircleHelp size={16} color="#990000"/></div>
        <div className="panel-body">
          <Step number="01" title="Mixed-Paare anmelden" detail={`${tournament.pairs.length} Paare · ${tournament.players.length} Spieler`} done={tournament.pairs.length >= 2}/>
          <Step number="02" title="Spielplan erstellen" detail={tournament.groups.length > 1 ? 'Gespeicherte alte Einteilung ersetzen' : tournament.groups.length ? 'Eine Gesamtgruppe · Runde 1 mit festen Paaren' : 'Alle Paare spielen in einer Gesamtgruppe'} done={tournament.groups.length === 1}/>
          <Step number="03" title="Ergebnisse eintragen" detail={groupMatchCount ? `${completedGroupMatches} von ${groupMatchCount} Gruppenspielen` : 'Nach jeder Begegnung direkt erfassen'} done={groupMatchCount > 0 && completedGroupMatches === groupMatchCount}/>
          <Step number="04" title="Finalrunde spielen" detail={tournament.phase === 'finished' ? 'Turnier ist abgeschlossen' : 'Qualifizierte spielen um den Sieg'} done={tournament.phase === 'finished'}/>
        </div>
      </section>
    </div>
  </>;
}
function Metric({ label, value, detail, icon }: { label: string; value: string | number; detail: string; icon: ReactNode }) {
  return <div className="metric" data-testid={`metric-${label.toLocaleLowerCase('de').replaceAll(' ', '-')}`}><div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><div className="metric-label">{label}</div><span style={{ color: '#87998e' }}>{icon}</span></div><div className="metric-value">{value}</div><div className="metric-detail">{detail}</div></div>;
}
function Step({ number, title, detail, done }: { number: string; title: string; detail: string; done: boolean }) {
   return <div className="list-row"><div className="avatar" style={{ background: done ? '#fff2f2' : '#fffafa', color: '#990000' }}>{done ? <Check size={14}/> : number}</div><div><div className="row-name">{title}</div><div className="row-meta">{detail}</div></div><div className="row-end">{done && <span className="pill pill-done">Erledigt</span>}</div></div>;
}
function Participants({ tournament, onAdd, onEdit, onRemove, onRestoreMissingPlayer }: {
  tournament: Tournament;
  onAdd: () => void;
  onEdit: (pair: RegisteredPair) => void;
  onRemove: (pair: RegisteredPair) => void;
  onRestoreMissingPlayer: (pairId: string, category: 'men' | 'women') => void;
}) {
  const missingReferences = findMissingPairPlayerReferences(tournament).map((reference) => ({
    ...reference,
    number: tournament.pairs.findIndex((pair) => pair.id === reference.pairId) + 1,
  }));
  return <>
    <PageHeading eyebrow="Meldeliste" title="Mixed-Paare" subtitle="Runde 1 spielt mit den gemeldeten Paaren. Ab Runde 2 werden die Partner neu ausgelost." action={<button className="btn btn-primary" onClick={onAdd} data-testid="button-add-pair"><Plus size={15}/>Mixed-Paar anmelden</button>}/>
    {tournament.legacyParticipantNames?.length ? <div className="panel" style={{ marginBottom: 14 }}><div className="panel-body"><div className="panel-title">Bisherige Einzelnamen aus der alten Meldeliste</div><p className="panel-note">Diese Namen wurden bewahrt, aber noch keinem Mixed-Paar zugeordnet. Bitte beim Anmelden der Paare manuell übernehmen.</p><div style={{ marginTop: 8, fontSize: 12 }}>{tournament.legacyParticipantNames.join(' · ')}</div></div></div> : null}
     {missingReferences.length > 0 && <div className="warning-box" role="alert" data-testid="missing-pair-warning" style={{ marginBottom: 14 }}>
      <strong>Fehlende Spielerdatensätze in gespeicherten Paaren</strong>
       <p style={{ margin: '5px 0 9px' }}>Stelle jeden fehlenden Spieler direkt im passenden Feld wieder her:</p>
      <ul style={{ margin: '0 0 10px', paddingLeft: 20 }}>
         {missingReferences.map((missing) => (
           <li key={`${missing.pairId}-${missing.category}`} data-testid={`missing-pair-warning-item-${missing.pairId}-${missing.category}`}>
             <span>Paar {missing.number}: Fehlender Datensatz im {missing.category === 'men' ? 'Herrenfeld' : 'Damenfeld'} (ID {missing.playerId})</span>{' '}
             <button type="button" className="btn btn-quiet" onClick={() => onRestoreMissingPlayer(missing.pairId, missing.category)} aria-label={`Fehlenden Spieler aus Paar ${missing.number} wiederherstellen`} data-testid={`button-repair-missing-player-${missing.pairId}-${missing.category}`}>Spieler wiederherstellen</button>
           </li>
         ))}
      </ul>
       <span>Der Spielplan und andere Turnierdaten bleiben dabei erhalten.</span>
    </div>}
    <div className="panel">
      <div className="panel-head"><div><div className="panel-title">Gemeldete Teams</div><div className="panel-note">{tournament.pairs.length} Mixed-Paare · {tournament.players.length} Spielerinnen und Spieler</div></div><span className="pill pill-info"><Users size={12}/>{tournament.pairs.length}</span></div>
      {tournament.pairs.length === 0 ? <div className="empty-state"><div className="empty-icon"><Users size={20}/></div><h3>Noch keine Mixed-Paare</h3><p>Melde pro Team eine Person aus dem Herrenfeld und eine Person aus dem Damenfeld an.</p><button className="btn btn-primary" onClick={onAdd} data-testid="button-add-empty-pair"><Plus size={14}/>Erstes Paar anmelden</button></div> :
         <div className="table-wrap"><table className="data-table participants-table"><thead><tr><th>Nr.</th><th>Gemeldetes Paar</th><th>Verein</th><th>Spielklasse</th><th></th></tr></thead><tbody>{tournament.pairs.map((pair, i) => {
          const man = playerById(tournament, pair.menPlayerId);
          const woman = playerById(tournament, pair.womenPlayerId);
           const manName = man?.name ?? 'Fehlender Spieler';
           const womanName = woman?.name ?? 'Fehlende Spielerin';
            const memberDetails = (menValue: string | undefined, womenValue: string | undefined) => {
              if (!menValue && !womenValue) return '—';
              return <div style={{ display: 'grid', gap: 3, fontSize: 12 }}>
                <div><strong>Herren:</strong> {menValue || '—'}</div>
                <div><strong>Damen:</strong> {womenValue || '—'}</div>
              </div>;
           };
            const clubDetails = memberDetails(man?.club, woman?.club);
            const classDetails = memberDetails(man?.playingClass, woman?.playingClass);
            return <tr key={pair.id} data-testid={`row-pair-${pair.id}`}><td className="rank">{String(i + 1).padStart(2, '0')}</td><td className="strong"><span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><span className="avatar" style={{ display: 'inline-grid' }}>{womanName.split(/\s+/).map((x) => x[0]).slice(0, 2).join('').toUpperCase()}</span><PairNames tournament={tournament} side={[pair.menPlayerId, pair.womenPlayerId]} className="pair-player-names" testId="pair-player-names"/></span></td><td>{clubDetails}</td><td>{classDetails}</td><td><div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}><button className="btn btn-quiet" onClick={() => onEdit(pair)} aria-label={`Paar ${womanName} und ${manName} bearbeiten`} data-testid={`button-edit-pair-${pair.id}`}><Pencil size={14}/></button><button className="btn btn-quiet" onClick={() => onRemove(pair)} aria-label={`Paar ${womanName} und ${manName} entfernen`} data-testid={`button-remove-pair-${pair.id}`}><Trash2 size={14}/></button></div></td></tr>;
        })}</tbody></table></div>}
    </div>
     <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 13, color: '#8a7579', fontSize: 11 }}><CircleHelp size={14}/>Doppelte Namen werden erkannt. Änderungen an angemeldeten Paaren setzen den Spielplan nach Bestätigung zurück.</div>
  </>;
}
function Players({ tournament }: { tournament: Tournament }) {
  const schleiferl = schleiferlFor(tournament);
  const men = tournament.players.filter((player) => player.category === 'men').sort((a, b) =>
    (schleiferl.get(b.id) ?? 0) - (schleiferl.get(a.id) ?? 0) || a.name.localeCompare(b.name, 'de'),
  );
  const women = tournament.players.filter((player) => player.category === 'women').sort((a, b) =>
    (schleiferl.get(b.id) ?? 0) - (schleiferl.get(a.id) ?? 0) || a.name.localeCompare(b.name, 'de'),
  );
  return <>
    <PageHeading eyebrow="Einzelwertung" title="Spielerwertung" subtitle="Alle Spieler nach Herren- und Damenfeld getrennt. Für jeden Sieg in Gruppen- oder KO-Spielen erhält jede Person im Siegerteam ein Schleiferl."/>
    {tournament.players.length === 0 ? <div className="panel"><div className="empty-state"><div className="empty-icon"><Users size={20}/></div><h3>Noch keine Spieler eingetragen</h3><p>Melde zuerst feste Mixed-Paare an. Danach erscheinen alle Spieler hier, auch mit null Schleiferln.</p><Link href="/participants" className="btn btn-primary" data-testid="link-add-players"><Plus size={14}/>Mixed-Paare anmelden</Link></div></div> :
      <div className="group-grid">
        <PlayerCategoryTable title="Herrenfeld" players={men} schleiferl={schleiferl}/>
        <PlayerCategoryTable title="Damenfeld" players={women} schleiferl={schleiferl}/>
      </div>}
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 13, color: '#819087', fontSize: 11 }}><CircleHelp size={14}/>Die Schleiferl-Anzahl entspricht den gewonnenen Begegnungen. Freilose bringen kein Schleiferl.</div>
  </>;
}
function PlayerCategoryTable({ title, players, schleiferl }: { title: string; players: Player[]; schleiferl: Map<string, number> }) {
  return <section className="panel group-card" data-testid={`card-players-${title === 'Herrenfeld' ? 'men' : 'women'}`}>
    <div className="group-band"><h3>{title}</h3><span>{players.length} Teilnehmende</span></div>
    {players.length === 0 ? <div className="empty-state" style={{ padding: 24 }}><p>Noch keine Spieler in diesem Feld.</p></div> :
      <div className="table-wrap"><table className="data-table"><thead><tr><th>#</th><th>Name</th><th>Verein</th><th>Schleiferl (Siege)</th></tr></thead><tbody>
        {players.map((player, index) => <tr key={player.id} data-testid={`player-standing-${player.id}`}><td className="rank">{index + 1}</td><td className="strong player-name">{player.name}</td><td>{player.club || '—'}</td><td className="strong">{schleiferl.get(player.id) ?? 0}</td></tr>)}
      </tbody></table></div>}
  </section>;
}
function Monitor({ tournament }: { tournament: Tournament }) {
  const [clock, setClock] = useState(() => new Date());
  const [isFullscreen, setIsFullscreen] = useState(false);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 1000);
    const onFullscreenChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, []);
  const activeStage = tournament.phase === 'knockout' || tournament.phase === 'finished' ? 'knockout' : 'group';
  const stageMatches = tournament.matches.filter((match) => match.stage === activeStage && !match.isBye);
  const currentRound = currentRoundNumber(tournament, activeStage);
  const currentRoundMatches = stageMatches
    .filter((match) => match.round === currentRound)
    .sort((a, b) => (a.tableNumber ?? Number.MAX_SAFE_INTEGER) - (b.tableNumber ?? Number.MAX_SAFE_INTEGER));
  const schleiferl = schleiferlFor(tournament);
  const men = tournament.players.filter((player) => player.category === 'men').sort((a, b) =>
    (schleiferl.get(b.id) ?? 0) - (schleiferl.get(a.id) ?? 0) || a.name.localeCompare(b.name, 'de'),
  );
  const women = tournament.players.filter((player) => player.category === 'women').sort((a, b) =>
    (schleiferl.get(b.id) ?? 0) - (schleiferl.get(a.id) ?? 0) || a.name.localeCompare(b.name, 'de'),
  );
  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void document.documentElement.requestFullscreen().catch(() => undefined);
  }
  return <div className="monitor-shell">
    <header className="monitor-header">
      <div className="monitor-brand"><div className="monitor-brand-logo"><img src={`${import.meta.env.BASE_URL}djk-hafner-logo.png`} alt="DJK Hafner Straubing"/></div><div><div className="monitor-brand-name">{tournament.name || 'Tischtennis-Turnier'}</div><div className="monitor-brand-caption">Turniermonitor{tournament.date ? ` · ${dateLabel(tournament.date)}` : ''}</div></div></div>
      <div className="monitor-header-right"><div className="monitor-live-indicator"><span className="live-dot"/><span>LIVE</span><time>{clock.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}</time></div><button className="btn btn-primary" onClick={toggleFullscreen} data-testid="button-monitor-fullscreen"><Maximize2 size={15}/>{isFullscreen ? 'Vollbild schließen' : 'Vollbild'}</button><Link href="/" className="btn btn-secondary" data-testid="link-monitor-back">Turnierverwaltung</Link></div>
    </header>
    <main className="monitor-grid">
      <section className="monitor-games">
        <div className="monitor-section-head"><div><span className="monitor-eyebrow">Spielbetrieb</span><h1>Aktuelle Runde</h1></div><span className="monitor-count">{currentRound ? `Runde ${currentRound} · ${currentRoundMatches.length} Spiele` : 'Kein Spielplan'}</span></div>
        {currentRoundMatches.length ? <div className="monitor-match-grid">{currentRoundMatches.map((match) => <MonitorMatchCard key={match.id} match={match} tournament={tournament}/>)}</div> :
          <div className="monitor-empty"><span className="monitor-empty-icon"><MonitorIcon size={24}/></span><strong>{tournament.phase === 'finished' ? 'Turnier beendet' : 'Noch keine Runde vorhanden'}</strong><span>{tournament.phase === 'finished' ? 'Die letzte Runde mit Ergebnissen wird angezeigt, sobald Begegnungen vorliegen.' : 'Sobald ein Spielplan erstellt ist, erscheint hier nur die aktuelle Runde.'}</span></div>}
      </section>
      <aside className="monitor-standings">
        <div className="monitor-section-head"><div><span className="monitor-eyebrow">Einzelwertung</span><h2>Schleiferl</h2></div><span className="monitor-total">{tournament.players.length} Spieler</span></div>
        <div className="monitor-rankings">
          <MonitorRanking title="Herrenfeld" players={men} schleiferl={schleiferl}/>
          <MonitorRanking title="Damenfeld" players={women} schleiferl={schleiferl}/>
        </div>
        <div className="monitor-footnote">Ein Sieg pro Person = ein Schleiferl · Freilose zählen nicht</div>
      </aside>
    </main>
    <footer className="monitor-footer"><span>Plattenplan · Mixed-Doppel</span><span>Synchronisiert automatisch in Tabs desselben Browsers</span></footer>
  </div>;
}
function MonitorMatchCard({ match, tournament }: { match: Match; tournament: Tournament }) {
  const side1Sets = match.sets.filter((set) => set.p1 > set.p2).length;
  const side2Sets = match.sets.filter((set) => set.p2 > set.p1).length;
  const statusLabel = match.status === 'completed' ? 'BEENDET' : match.status === 'in_progress' ? 'LÄUFT' : 'OFFEN';
  return <article className={`monitor-match-card ${match.status === 'in_progress' ? 'monitor-match-card-active' : ''}`} data-testid={`monitor-round-match-${match.id}`}>
    <div className="monitor-match-top"><span>TISCH {match.tableNumber ?? '–'} · {match.stage === 'knockout' ? 'KO' : `RUNDE ${match.round}`}</span><span className={`monitor-match-status monitor-match-status-${match.status}`}>{match.status === 'in_progress' && <span className="live-dot"/>}{statusLabel}</span></div>
    <div className={`monitor-match-team ${match.winnerSide === 1 ? 'monitor-match-winner' : ''}`}><PairNames tournament={tournament} side={match.side1}/></div>
    <div className="monitor-match-vs">GEGEN</div>
    <div className={`monitor-match-team ${match.winnerSide === 2 ? 'monitor-match-winner' : ''}`}><PairNames tournament={tournament} side={match.side2}/></div>
    {match.status === 'completed' && <div className="monitor-result"><strong>Ergebnis: {side1Sets}:{side2Sets} Sätze</strong><span>{match.sets.map((set) => `${set.p1}:${set.p2}`).join(' · ')}</span></div>}
  </article>;
}
function MonitorRanking({ title, players, schleiferl }: { title: string; players: Player[]; schleiferl: Map<string, number> }) {
  return <section className="monitor-ranking" data-testid={`monitor-ranking-${title === 'Herrenfeld' ? 'men' : 'women'}`}>
    <div className="monitor-ranking-head"><h3>{title}</h3><span>{players.length}</span></div>
    {players.length ? <table className="monitor-player-table"><thead><tr><th scope="col">Nr.</th><th scope="col">Spieler</th><th scope="col">Verein</th><th scope="col">Spielklasse</th><th scope="col">Siege</th></tr></thead><tbody>{players.map((player, index) => <tr key={player.id} data-testid={`monitor-player-${player.id}`}><td className="monitor-player-rank">{String(index + 1).padStart(2, '0')}</td><td className="monitor-player-name">{player.name}</td><td>{player.club || '—'}</td><td>{player.playingClass || '—'}</td><td><strong className="monitor-player-score">{schleiferl.get(player.id) ?? 0}</strong></td></tr>)}</tbody></table> : <div className="monitor-ranking-empty">Noch keine Teilnehmenden</div>}
  </section>;
}
function Groups({ tournament, tab, setTab, onScore, onStartMatch, onAbortMatch, onSetTable, onGenerate, onKnockout }: { tournament: Tournament; tab: 'fixtures' | 'standings'; setTab: (tab: 'fixtures' | 'standings') => void; onScore: (match: Match) => void; onStartMatch: (match: Match) => void; onAbortMatch: (match: Match) => void; onSetTable: (match: Match, value: string) => void; onGenerate: () => void; onKnockout: () => void }) {
  const groupMatches = tournament.matches.filter((match) => match.stage === 'group');
  const playedMatches = groupMatches.filter((match) => !match.isBye);
  const currentRoundMatches = matchesForCurrentRound(tournament, 'group');
  const allDone = groupMatches.length > 0 && groupMatches.every((match) => match.status === 'completed');
  const qualifiedTeams = qualifiedMixedTeams(tournament);
  return <>
     <PageHeading eyebrow="Vorrunde" title="Gruppenphase" subtitle="Alle spielen in einer Gesamtgruppe. In Runde 1 bleiben die gemeldeten Paare zusammen; ab Runde 2 werden Partner- und Gegnerwiederholungen soweit möglich vermieden. Jeder Sieg gibt ein Schleiferl." action={<div className="page-heading-actions">{tournament.groups.length > 0 && <button type="button" className="btn btn-secondary" onClick={() => window.print()} disabled={!currentRoundMatches.length} data-testid="button-print-referee-sheets"><Printer size={14}/>Schiedsrichterzettel drucken{currentRoundMatches.length ? ` · ${currentRoundMatches.length}` : ''}</button>}{tournament.groups.length ? <button className="btn btn-secondary" onClick={onGenerate} data-testid="button-regenerate-groups"><Shuffle size={14}/>{tournament.groups.length > 1 ? 'Gesamtspielplan erstellen' : 'Spielplan neu erstellen'}</button> : null}</div>}/>
     <RefereePrintSheets tournament={tournament} stage="group" matches={currentRoundMatches}/>
    {tournament.groups.length > 1 && <div className="panel" role="alert" style={{ marginBottom: 16 }}><div className="panel-body" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}><div><div className="panel-title">Gespeicherter Spielplan hat mehrere Gruppen</div><div className="panel-note">Erstelle einen Spielplan für die Gesamtgruppe. Vorhandene Ergebnisse bleiben bis zur Bestätigung erhalten.</div></div><button className="btn btn-primary" onClick={onGenerate} data-testid="button-create-single-group"><Shuffle size={14}/>Gesamtspielplan erstellen</button></div></div>}
    {tournament.groups.length === 0 ? <div className="panel"><div className="empty-state"><div className="empty-icon"><Table2 size={20}/></div><h3>Der Spielplan wartet</h3><p>Melde mindestens zwei Mixed-Paare an. Alle spielen in einer gemeinsamen Gruppe.</p><button className="btn btn-primary" onClick={onGenerate} data-testid="button-generate-groups"><Shuffle size={14}/>Spielplan erstellen</button></div></div> :
      <>
         <div className="panel" style={{ marginBottom: 16 }}><div className="panel-body" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}><div><div className="panel-title">{tournament.groups.length === 1 ? 'Gesamtgruppe' : `${tournament.groups.length} Gruppen (alte Einteilung)`} · {playedMatches.length} Spiele in {tournament.groupRounds} Runden</div><div className="panel-note">Ein Sieg bringt ein Schleiferl pro Person; Sätze und Ballpunkte helfen nur bei Gleichstand. Die besten Spieler je Feld bilden die Finalpaare.</div></div><div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}><span className="pill pill-info">{tournament.qualifiersPerGroup} Spieler je Feld für KO-Runde</span>{allDone && tournament.groups.length === 1 && !tournament.qualifiedIds.length && <button className="btn btn-primary" onClick={onKnockout} data-testid="button-generate-knockout"><Trophy size={14}/>KO-Runde erstellen</button>}</div></div></div>
        <div className="tabs"><button className={`tab ${tab === 'fixtures' ? 'active' : ''}`} onClick={() => setTab('fixtures')} data-testid="tab-fixtures">Begegnungen</button><button className={`tab ${tab === 'standings' ? 'active' : ''}`} onClick={() => setTab('standings')} data-testid="tab-standings">Tabellen</button></div>
         {tab === 'standings' ? <div className={`group-grid ${tournament.groups.length === 1 ? 'single-group-grid' : ''}`}>{tournament.groups.map((group) => {
          const standings = standingsFor(tournament, group.id);
          const qualifyingMen = standings.filter((standing) => standing.player.category === 'men').slice(0, tournament.qualifiersPerGroup);
          const qualifyingWomen = standings.filter((standing) => standing.player.category === 'women').slice(0, tournament.qualifiersPerGroup);
          const qualifyingIds = new Set([...qualifyingMen, ...qualifyingWomen].map((standing) => standing.player.id));
           return <div className="panel group-card" key={group.id} data-testid={`card-standings-${group.id}`}><div className="group-band"><h3>{group.name}</h3><span>{standings.length} Spielerinnen und Spieler</span></div><div className="table-wrap"><table className="data-table"><thead><tr><th>#</th><th>Name</th><th>Feld</th><th>Schleiferl</th><th>Niederlagen</th><th>Sätze</th><th>Ballpunkte</th></tr></thead><tbody>{standings.map((standing, index) => <tr key={standing.player.id} data-testid={`standing-${standing.player.id}`}><td className="rank">{index + 1}</td><td className="strong player-name">{standing.player.name}{qualifyingIds.has(standing.player.id) && <span style={{ color: '#990000', marginLeft: 5 }} title="Qualifiziert">↑</span>}</td><td>{standing.player.category === 'men' ? 'Herrenfeld' : 'Damenfeld'}</td><td>{standing.wins}</td><td>{standing.losses}</td><td>{standing.setsFor}:{standing.setsAgainst}</td><td>{standing.pointsFor}:{standing.pointsAgainst}</td></tr>)}</tbody></table></div></div>;
        })}</div> :
             <div className={`group-grid ${tournament.groups.length === 1 ? 'single-group-grid' : ''}`}>{tournament.groups.map((group) => <GroupFixtures key={group.id} group={group} tournament={tournament} onScore={onScore} onStartMatch={onStartMatch} onAbortMatch={onAbortMatch} onSetTable={onSetTable}/>)}</div>}
      </>}
  </>;
}
function GroupFixtures({ group, tournament, onScore, onStartMatch, onAbortMatch, onSetTable }: { group: Group; tournament: Tournament; onScore: (match: Match) => void; onStartMatch: (match: Match) => void; onAbortMatch: (match: Match) => void; onSetTable: (match: Match, value: string) => void }) {
  const matches = tournament.matches.filter((match) => match.stage === 'group' && match.groupId === group.id);
  const games = matches.filter((match) => !match.isBye);
  const byes = matches.filter((match) => match.isBye).length;
  const rounds = [...new Set(matches.map((match) => match.round))].sort((a, b) => a - b);
  return <section className="panel"><div className="group-band"><h3>{group.name}</h3><span>{games.filter((match) => match.status === 'completed').length} / {games.length} Spiele{byes ? ` · ${byes} Freilos${byes === 1 ? '' : 'e'}` : ''}</span></div><div className="panel-body" style={{ padding: '7px 14px' }}>
      {matches.length === 0 ? <div className="empty-state" style={{ padding: 24 }}><p>In dieser Gruppe sind noch keine Begegnungen.</p></div> : rounds.map((round) => <div key={round} style={{ marginBottom: 14 }}><div className="round-title" style={{ margin: '10px 0 5px' }}>Runde {round}{round === 1 ? ' · gemeldete Paare' : ' · neu gemischte Paare'}</div><div className="match-list">{matches.filter((match) => match.round === round).map((match) => <MatchRow key={match.id} match={match} tournament={tournament} onScore={onScore} onStartMatch={onStartMatch} onAbortMatch={onAbortMatch} onSetTable={onSetTable}/>)}</div></div>)}
  </div></section>;
}
function MatchRow({ match, tournament, onScore, onStartMatch, onAbortMatch, onSetTable }: { match: Match; tournament: Tournament; onScore: (match: Match) => void; onStartMatch: (match: Match) => void; onAbortMatch: (match: Match) => void; onSetTable: (match: Match, value: string) => void }) {
  return <div className={`match-row ${match.status === 'in_progress' ? 'match-row-active' : ''}`} data-testid={`match-${match.id}`}>
      <div><div className="match-players"><PairNames tournament={tournament} side={match.side1}/><span className="vs">gegen</span><PairNames tournament={tournament} side={match.side2}/></div><div className="match-meta"><span>{match.groupId ? tournament.groups.find((group) => group.id === match.groupId)?.name : 'KO-Runde'} · Runde {match.round}</span><MatchTableInput match={match} tournament={tournament} onChange={onSetTable}/></div></div>
    <div>{match.isBye ? <span className="pill pill-info">Freilos</span> : match.status === 'completed' ? <div className="match-score">{match.sets.map((set) => `${set.p1}:${set.p2}`).join('  ')}</div> : match.status === 'in_progress' ? <span className="pill pill-live"><span className="live-dot"/>Läuft</span> : <span className="pill pill-pending"><Clock3 size={11}/>Offen</span>}</div>
    {!match.isBye && <div className="match-actions">
      {match.status === 'pending' && <button className="btn btn-secondary" onClick={() => onStartMatch(match)} data-testid={`button-start-${match.id}`}><Play size={13}/>Start</button>}
      {match.status === 'in_progress' && <button type="button" className="btn btn-danger" onClick={() => onAbortMatch(match)} data-testid={`button-abort-match-${match.id}`}><X size={13}/>Abbrechen</button>}
      <button type="button" className={`btn ${match.status === 'completed' ? 'btn-secondary' : 'btn-primary'}`} onClick={() => onScore(match)} data-testid={`button-score-${match.id}`}><Pencil size={13}/>{match.status === 'completed' ? 'Ergebnis bearbeiten' : 'Ergebnis eintragen'}</button>
    </div>}
  </div>;
}
function Knockout({ tournament, progress, onScore, onStartMatch, onAbortMatch, onSetTable, onStart, onContinue }: { tournament: Tournament; progress: ReturnType<typeof bracketProgress>; onScore: (match: Match) => void; onStartMatch: (match: Match) => void; onAbortMatch: (match: Match) => void; onSetTable: (match: Match, value: string) => void; onStart: () => void; onContinue: (playThirdPlace: boolean) => void }) {
   const winner = progress.championIds;
  const rounds = progress.rounds;
  const roundNames = (round: number, total: number) => round === total ? 'Finale' : round === total - 1 ? 'Halbfinale' : round === total - 2 ? 'Viertelfinale' : `Runde ${round}`;
  const qualifiedPairCount = Math.floor(tournament.qualifiedIds.length / 2);
  const totalRounds = Math.ceil(Math.log2(Math.max(2, qualifiedPairCount)));
  const latestRound = rounds.at(-1);
  const currentRoundMatches = matchesForCurrentRound(tournament, 'knockout');
  const semifinalMatches = latestRound?.matches.filter((match) => !match.isBye && !match.isThirdPlace) ?? [];
  const showThirdPlaceChoice = Boolean(
    latestRound
    && latestRound.matches.length === 2
    && latestRound.matches.every((match) => match.status === 'completed')
    && semifinalMatches.length === 2
    && semifinalMatches.every((match) => match.winnerSide !== null)
    && !tournament.matches.some((match) => match.isThirdPlace),
  );
  const thirdPlaceMatch = tournament.matches.find((match) => match.isThirdPlace);
  return <>
     <PageHeading eyebrow="Finalrunde" title="KO-Runde" subtitle="Qualifizierte bilden Mixed-Paare; nach jeder Runde werden die Partner neu gemischt." action={currentRoundMatches.length ? <button type="button" className="btn btn-secondary" onClick={() => window.print()} data-testid="button-print-referee-sheets"><Printer size={14}/>Schiedsrichterzettel drucken · {currentRoundMatches.length}</button> : null}/>
     <RefereePrintSheets tournament={tournament} stage="knockout" matches={currentRoundMatches}/>
     {winner && <div className="champion-card" data-testid="champion-card"><div className="champion-cup"><Crown size={22}/></div><div><span>Siegerpaar</span><PairNames tournament={tournament} side={winner} className="champion-pair"/></div></div>}
    {!tournament.qualifiedIds?.length ? <div className="panel"><div className="empty-state"><div className="empty-icon"><Trophy size={20}/></div><h3>Noch keine Finalrunde</h3><p>Schließe zunächst alle Gruppenspiele ab. Qualifizierte werden anhand der aktuellen Gruppentabellen ermittelt.</p>{tournament.groups.length && tournament.matches.filter((m) => m.groupId).every((m) => m.status === 'completed') ? <button className="btn btn-primary" onClick={onStart} data-testid="button-create-bracket"><Trophy size={14}/>KO-Runde erstellen</button> : <Link href="/groups" className="btn btn-secondary" data-testid="link-to-group-results">Zu den Gruppenspielen <ChevronRight size={14}/></Link>}</div></div> :
      <>
        {showThirdPlaceChoice && <section className="panel" style={{ marginBottom: 16 }} data-testid="third-place-choice"><div className="panel-head"><div><div className="panel-title">Spiel um Platz 3</div><div className="panel-note">Die Verlierer der Halbfinals werden neu gemischt. Möchtest du das Platzierungsspiel austragen?</div></div><Trophy size={17} color="#990000"/></div><div className="panel-body" style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}><button className="btn btn-primary" onClick={() => onContinue(true)} data-testid="button-play-third-place">Ja, Spiel um Platz 3</button><button className="btn btn-secondary" onClick={() => onContinue(false)} data-testid="button-skip-third-place">Nein, direkt zum Finale</button></div></section>}
        <div className="panel"><div className="panel-head"><div><div className="panel-title">KO-Baum</div><div className="panel-note">{qualifiedPairCount} Mixed-Paare · nach jedem Sieg werden die Partner neu zugelost</div></div><span className="pill pill-info"><Trophy size={12}/>KO</span></div><div className="panel-body">
            <div className="bracket">{rounds.map((round) => <div className="bracket-round" key={round.round}><div className="round-title">{roundNames(round.round, totalRounds)}</div>{round.matches.filter((match) => !match.isThirdPlace).map((match) => <BracketMatch key={match.id} match={match} tournament={tournament} onScore={onScore} onStartMatch={onStartMatch} onAbortMatch={onAbortMatch} onSetTable={onSetTable}/>)}</div>)}</div>
        </div></div>
          {thirdPlaceMatch && <section className="panel" style={{ marginTop: 16 }} data-testid="third-place-match"><div className="panel-head"><div><div className="panel-title">Spiel um Platz 3</div><div className="panel-note">Platzierungsspiel zwischen den Halbfinalverlierern</div></div><span className="pill pill-info">Platz 3</span></div><div className="panel-body"><BracketMatch match={thirdPlaceMatch} tournament={tournament} onScore={onScore} onStartMatch={onStartMatch} onAbortMatch={onAbortMatch} onSetTable={onSetTable}/></div></section>}
      </>}
  </>;
}
function BracketMatch({ match, tournament, onScore, onStartMatch, onAbortMatch, onSetTable }: { match: Match; tournament: Tournament; onScore: (match: Match) => void; onStartMatch: (match: Match) => void; onAbortMatch: (match: Match) => void; onSetTable: (match: Match, value: string) => void }) {
  const winnerSide = match.winnerSide;
   return <div className="bracket-match" data-testid={`bracket-match-${match.id}`}><div className={`bracket-player ${winnerSide === 1 ? 'winner' : ''}`}><PairNames tournament={tournament} side={match.side1}/>{winnerSide === 1 && <Check size={12}/>}</div>{match.side2 ? <div className={`bracket-player ${winnerSide === 2 ? 'winner' : ''}`}><PairNames tournament={tournament} side={match.side2}/>{winnerSide === 2 && <Check size={12}/>}</div> : <div className="bracket-player" style={{ color: '#a2aaa2' }}>Freilos</div>}{!match.isBye && <div className="bracket-table-input"><MatchTableInput match={match} tournament={tournament} onChange={onSetTable}/></div>}{match.isBye ? <div className="match-score" style={{ padding: '7px 10px' }}>Automatisch weiter</div> : match.status === 'completed' ? <div className="match-score" style={{ padding: '7px 10px' }}>{match.sets.map((set) => `${set.p1}:${set.p2}`).join(' ')}</div> : <div className="bracket-actions">{match.status === 'pending' && <button className="btn btn-secondary" onClick={() => onStartMatch(match)} data-testid={`button-bracket-start-${match.id}`}><Play size={13}/>Start</button>}{match.status === 'in_progress' && <button type="button" className="btn btn-danger" onClick={() => onAbortMatch(match)} data-testid={`button-abort-match-${match.id}`}><X size={13}/>Abbrechen</button>}<button className="btn btn-primary" onClick={() => onScore(match)} data-testid={`button-bracket-score-${match.id}`}>Ergebnis eintragen</button></div>}</div>;
}
function Settings({ tournament, onSave, onImport, onImportConflict, onReviewConflict, onReloadLatest, workspaceId, getStoredActiveWorkspaceId, getSavedTournamentRaw, onReset }: { tournament: Tournament; onSave: (patch: Partial<Tournament>) => void; onImport: (tournament: Tournament) => boolean | void | 'conflict'; onImportConflict: () => void; onReviewConflict: () => void; onReloadLatest: () => void; workspaceId: string; getStoredActiveWorkspaceId: () => string | null; getSavedTournamentRaw: () => string | null; onReset: () => void }) {
  const [form, setForm] = useState({ name: tournament.name, date: tournament.date, tableCount: String(tournament.tableCount), groupRounds: String(tournament.groupRounds), qualifiersPerGroup: String(tournament.qualifiersPerGroup) });
  const backupInput = useRef<HTMLInputElement>(null);
  const recoveryHistoryInput = useRef<HTMLInputElement>(null);
  const [desktopUpdate, setDesktopUpdate] = useState<{ status: 'checking' | 'available' | 'current' | 'rate-limited' | 'unavailable' | 'unsupported'; currentVersion?: string; latestVersion?: string; installerSigned?: boolean; downloadUrl?: string; checksumStatus?: 'available' | 'missing' | 'unavailable'; checksumUrl?: string; checksum?: string }>({ status: 'unsupported' });
  const activeDesktopUpdateRequest = useRef<number | null>(null);
  const [updateCooldownUntil, setUpdateCooldownUntil] = useState(() => {
    desktopUpdateCooldownUntil = Math.max(desktopUpdateCooldownUntil, loadDesktopUpdateCooldownUntil());
    return desktopUpdateCooldownUntil;
  });
  const [updateClock, setUpdateClock] = useState(() => Date.now());
  const updateCooldownSeconds = Math.max(0, Math.ceil((updateCooldownUntil - updateClock) / 1000));
  const [updateFeedback, setUpdateFeedback] = useState('');
  const [releaseNotesOpenFailed, setReleaseNotesOpenFailed] = useState(false);
  const [releaseNotesCopyFeedback, setReleaseNotesCopyFeedback] = useState('');
  const [portableUpdateFeedback, setPortableUpdateFeedback] = useState('');
  const [portableUpdateBusy, setPortableUpdateBusy] = useState(false);
  const [portableUpdateProgress, setPortableUpdateProgress] = useState('');
  const [portableUpdateRecoveryAvailable, setPortableUpdateRecoveryAvailable] = useState(false);
  const [recoveryHistory, setRecoveryHistory] = useState(() => loadTournamentRecoveryHistory(localStorage));
  const recoveryCopies = recoveryHistory.copies;
  const [recoveryHistoryPreview, setRecoveryHistoryPreview] = useState<ImportedRecoveryCopy[] | null>(null);
  const [backupPreview, setBackupPreview] = useState<{ raw: string; fileName: string; tournament: Tournament; exportedAt: string | null; source: 'file' | 'recovery'; timestampLabel: 'Exportiert am' | 'Datei geändert am' | 'Gespeichert am'; missingPairPlayers: MissingPairBackupPlayer[]; pairRepairApplied: boolean } | null>(null);
  const [backupRepairSelections, setBackupRepairSelections] = useState<Record<string, string>>({});
  const [backupRepairError, setBackupRepairError] = useState('');
  const [backupChangeFilter, setBackupChangeFilter] = useState<BackupChangeStatusFilter>('all');
  const [backupComparisonSearch, setBackupComparisonSearch] = useState('');
  const [backupImportError, setBackupImportError] = useState('');
  const [backupImportFeedback, setBackupImportFeedback] = useState('');
  const recoverySavedForImport = useRef<string | null>(null);
  const backupImportPending = useRef(false);
  const groupPhaseClosed = tournament.phase === 'knockout' || tournament.phase === 'finished';
  const installerFileName = desktopUpdate.downloadUrl
    ? getInstallerFileName(desktopUpdate.downloadUrl)
    : null;
  const installerCheckCommand = installerFileName
    ? `(Get-FileHash -LiteralPath ${quotePowerShellLiteral(`.\\${installerFileName}`)} -Algorithm SHA256).Hash`
    : null;
  const installerChecksumInstructions = installerCheckCommand ? (
    <div data-testid="installer-checksum-instructions" style={{ margin: '8px 0 0' }}>
      <p style={{ fontSize: 11, lineHeight: 1.5, color: '#646b72', margin: '0 0 8px' }}>
        Zum Prüfen des heruntergeladenen Installers öffne PowerShell in seinem Ordner und führe aus:
        {' '}<code data-testid="text-installer-check-command">{installerCheckCommand}</code>
        {' '}Vergleiche den angezeigten Hash exakt mit dem SHA-256-Wert in der geöffneten .sha256-Datei. Bei einer Abweichung den Installer nicht starten.
      </p>
      <button type="button" className="btn btn-secondary" onClick={() => void copyInstallerCheckCommand()} data-testid="button-copy-installer-check-command"><Copy size={14}/>Prüfbefehl kopieren</button>
    </div>
  ) : null;
  const oldestRecoveryCopyAtLimit = recoveryCopyThatWouldBeRemoved(recoveryCopies);
  const oldestRecoveryCopyBackup = oldestRecoveryCopyAtLimit
    ? parseTournamentBackup(oldestRecoveryCopyAtLimit.raw)
    : null;
  const oldestRecoveryCopyLabel = oldestRecoveryCopyAtLimit
    ? `${oldestRecoveryCopyBackup?.success ? `„${oldestRecoveryCopyBackup.tournament.name || 'Ohne Namen'}“ · ` : ''}${dateTimeLabel(oldestRecoveryCopyAtLimit.savedAt)}`
    : '';
  const similarBackupNameWarnings = backupPreview
    ? findSimilarBackupPlayerNames(tournament, backupPreview.tournament)
    : [];
  useEffect(() => setForm({ name: tournament.name, date: tournament.date, tableCount: String(tournament.tableCount), groupRounds: String(tournament.groupRounds), qualifiersPerGroup: String(tournament.qualifiersPerGroup) }), [tournament.name, tournament.date, tournament.tableCount, tournament.groupRounds, tournament.qualifiersPerGroup, tournament.phase]);
  useEffect(() => window.ttTurnierDesktop?.onPortableUpdateProgress((progress) => {
    setPortableUpdateProgress(progress.message);
  }), []);
  useEffect(() => {
    if (updateCooldownUntil <= 0) return;
    const interval = window.setInterval(() => {
      const now = Date.now();
      setUpdateClock(now);
      if (now >= updateCooldownUntil) {
        saveDesktopUpdateCooldownUntil(0);
        setUpdateCooldownUntil(0);
      }
    }, 1000);
    return () => window.clearInterval(interval);
  }, [updateCooldownUntil]);
  useEffect(() => () => {
    if (activeDesktopUpdateRequest.current === desktopUpdateRequestGeneration) {
      desktopUpdateRequestGeneration += 1;
    }
  }, []);
  function applyDesktopUpdateResult(result: Awaited<ReturnType<NonNullable<typeof window.ttTurnierDesktop>['checkForUpdate']>>) {
    setDesktopUpdate(result);
    if (result.status === 'rate-limited') {
      const retryAfterMs = Number.isFinite(result.retryAfterMs) && result.retryAfterMs! > 0
        ? result.retryAfterMs!
        : DESKTOP_UPDATE_RATE_LIMIT_COOLDOWN_MS;
      saveDesktopUpdateCooldownUntil(Date.now() + retryAfterMs);
      setUpdateCooldownUntil(desktopUpdateCooldownUntil);
      setUpdateClock(Date.now());
    }
  }
  async function checkForDesktopUpdate() {
    const desktop = window.ttTurnierDesktop;
    if (!desktop || !releaseNotesUrl) return;
    if (desktopUpdateCooldownUntil > Date.now()) return;
    saveDesktopUpdateCooldownUntil(0);
    setUpdateCooldownUntil(0);
    const requestId = ++desktopUpdateRequestGeneration;
    activeDesktopUpdateRequest.current = requestId;
    setDesktopUpdate({ status: 'checking' });
    setUpdateFeedback('');
    try {
      const result = await desktop.checkForUpdate(releaseNotesUrl);
      if (desktopUpdateRequestGeneration === requestId) applyDesktopUpdateResult(result);
    } catch {
      if (desktopUpdateRequestGeneration === requestId) applyDesktopUpdateResult({ status: 'unavailable' });
    }
  }
  useEffect(() => {
    if (window.ttTurnierDesktop?.isWindows && releaseNotesUrl) {
      if (desktopUpdateCooldownUntil > Date.now()) {
        setDesktopUpdate({ status: 'rate-limited' });
        setUpdateCooldownUntil(desktopUpdateCooldownUntil);
        setUpdateClock(Date.now());
        return;
      }
      void checkForDesktopUpdate();
    }
  }, []);
  async function openUpdateLink(url: string) {
    const desktop = window.ttTurnierDesktop;
    if (!desktop) return;
    setUpdateFeedback('');
    setReleaseNotesOpenFailed(false);
    setReleaseNotesCopyFeedback('');
    try {
      const result = await desktop.openExternal(url);
      if (!result.success) {
        setUpdateFeedback(result.message || 'Der Link konnte nicht im Browser geöffnet werden.');
        setReleaseNotesOpenFailed(url === releaseNotesUrl);
      }
    } catch {
      setUpdateFeedback('Der Link konnte nicht im Browser geöffnet werden. Prüfe die Standardbrowser-Einstellungen.');
      setReleaseNotesOpenFailed(url === releaseNotesUrl);
    }
  }
  async function copyReleaseNotesUrl() {
    if (!releaseNotesUrl) return;
    setReleaseNotesCopyFeedback(await copyTextToClipboard(releaseNotesUrl)
      ? 'Die Versionshinweise-URL wurde kopiert.'
      : 'Die URL konnte nicht kopiert werden. Bitte markiere die angezeigte URL und kopiere sie manuell.');
  }
  async function copyInstallerChecksum() {
    if (!desktopUpdate.checksum) return;
    setUpdateFeedback(await copyTextToClipboard(desktopUpdate.checksum)
      ? 'Die SHA-256-Prüfsumme wurde kopiert.'
      : 'Die Prüfsumme konnte nicht kopiert werden. Bitte markiere den Wert und kopiere ihn manuell.');
  }
  async function copyInstallerCheckCommand() {
    if (!installerCheckCommand) return;
    setUpdateFeedback(await copyTextToClipboard(installerCheckCommand)
      ? 'Der PowerShell-Prüfbefehl wurde kopiert.'
      : 'Der Prüfbefehl konnte nicht kopiert werden. Bitte markiere ihn und kopiere ihn manuell.');
  }
  async function startPortableUpdate() {
    const desktop = window.ttTurnierDesktop;
    if (!desktop) return;
    setPortableUpdateBusy(true);
    setPortableUpdateFeedback('');
    setPortableUpdateRecoveryAvailable(false);
    setPortableUpdateProgress('Wähle die ZIP-Datei und den Zielordner …');
    try {
      const result = await desktop.installPortableUpdate();
      if (result.status === 'started') {
        setPortableUpdateFeedback(`Version ${result.version} wurde aus einem neuen Ordner gestartet. Die bisherige App und deine Turnierdaten bleiben erhalten.`);
        setPortableUpdateRecoveryAvailable(false);
      } else if (result.status === 'launch-failed') {
        setPortableUpdateFeedback(`Version ${result.version} wurde geprüft und abgelegt, konnte aber nicht gestartet werden. Die bisherige App bleibt verfügbar. Neuer Ordner: ${result.folder}. ${result.message || ''}`);
        setPortableUpdateRecoveryAvailable(true);
      } else if (result.status === 'failed') {
        const failedStage = result.stage ? `Fehler bei ${({
          checksum: 'der Prüfsumme',
          extraction: 'dem Entpacken',
          validation: 'der Validierung',
          launch: 'dem Start',
        } as const)[result.stage]}. ` : '';
        setPortableUpdateFeedback(`${failedStage}${result.message || 'Die ZIP-Aktualisierung ist fehlgeschlagen.'} Die bisherige App bleibt verfügbar.`);
        setPortableUpdateRecoveryAvailable(true);
      } else if (result.status === 'cancelled') {
        setPortableUpdateFeedback('');
      }
    } catch {
      setPortableUpdateFeedback('Die ZIP-Aktualisierung ist fehlgeschlagen. Die bisherige App bleibt verfügbar.');
      setPortableUpdateRecoveryAvailable(true);
    } finally {
      setPortableUpdateBusy(false);
      setPortableUpdateProgress('');
    }
  }
  async function openPortableUpdateRecoveryFolder() {
    const desktop = window.ttTurnierDesktop;
    if (!desktop) return;
    try {
      const error = await desktop.openCurrentAppFolder();
      if (error) setPortableUpdateFeedback(`Der bisherige App-Ordner konnte nicht geöffnet werden: ${error}`);
    } catch {
      setPortableUpdateFeedback('Der bisherige App-Ordner konnte nicht geöffnet werden. Öffne den Ordner der aktuell gestarteten App im Explorer.');
    }
  }
  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form.name.trim()) { window.alert('Bitte gib dem Turnier einen Namen.'); return; }
    const tableCount = Math.max(1, Number(form.tableCount) || 1);
    const groupRounds = Math.max(2, Math.min(12, Number(form.groupRounds) || 2));
    const qualifiersPerGroup = Math.max(1, Number(form.qualifiersPerGroup) || 1);
    const hasSchedule = tournament.matches.length > 0;
    const patch = { name: form.name.trim(), date: form.date, tableCount, groupRounds, qualifiersPerGroup };
    let adjustedRounds = groupRounds;
    let matches = tournament.matches;
    const messages: string[] = [];
    if (hasSchedule && groupRounds !== tournament.groupRounds && groupPhaseClosed) {
      adjustedRounds = tournament.groupRounds;
      messages.push('Die Gruppenphase ist beendet; ihre Rundenzahl bleibt unverändert.');
    } else if (hasSchedule && groupRounds !== tournament.groupRounds) {
      const resized = resizeGroupSchedule({ ...tournament, tableCount }, groupRounds, uid);
      adjustedRounds = resized.groupRounds;
      matches = resized.matches;
      messages.push(resized.protectedRound
        ? `Runde ${resized.protectedRound} enthält bereits begonnene Spiele; die Rundenzahl bleibt bei ${resized.groupRounds}.`
        : `Gruppenphase auf ${resized.groupRounds} Runden angepasst.`);
    }
    if (hasSchedule && tableCount !== tournament.tableCount) messages.push('Tischanzahl gespeichert; Tischzuweisungen an den einzelnen Spielen bleiben erhalten.');
    if (hasSchedule && qualifiersPerGroup !== tournament.qualifiersPerGroup) {
      messages.push('Qualifikationsmarkierungen angepasst; bestehende KO-Spiele bleiben unverändert.');
    }
    onSave({ ...patch, groupRounds: adjustedRounds, matches });
    const toastMessage = messages.length ? messages.join(' ') : 'Turniereinstellungen gespeichert.';
    window.setTimeout(() => window.dispatchEvent(new CustomEvent('tt-toast', { detail: toastMessage })), 0);
  }
  function exportBackup() {
    downloadTournamentBackup(tournament);
  }
  async function importBackup(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    setBackupImportError('');
    setBackupImportFeedback('');
    setBackupPreview(null);
    recoverySavedForImport.current = null;
    try {
      const raw = await file.text();
      const parsed = parseTournamentBackupForPairRepair(raw);
      if (!parsed.success) { setBackupImportError(parsed.message); return; }
      const embeddedExportAt = backupExportedAt(raw);
      const hasUsableExportAt = Boolean(embeddedExportAt && dateTimeLabel(embeddedExportAt) !== 'Zeitpunkt nicht angegeben');
      const fileModifiedAt = new Date(file.lastModified);
      setBackupRepairSelections({});
      setBackupRepairError('');
      setBackupChangeFilter('all');
      setBackupComparisonSearch('');
      setBackupPreview({
        raw,
        fileName: file.name,
        tournament: parsed.tournament,
        exportedAt: hasUsableExportAt
          ? embeddedExportAt!
          : Number.isNaN(fileModifiedAt.getTime()) ? null : fileModifiedAt.toISOString(),
        source: 'file',
        timestampLabel: hasUsableExportAt ? 'Exportiert am' : 'Datei geändert am',
        missingPairPlayers: parsed.missingPairPlayers,
        pairRepairApplied: false,
      });
    } catch {
      setBackupImportError('Die Sicherungsdatei konnte nicht gelesen werden. Bitte prüfe, ob sie vollständig heruntergeladen wurde, und wähle eine andere JSON-Sicherung. Das aktuelle Turnier bleibt unverändert.');
    }
  }
  async function importRecoveryHistory(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    setBackupImportError('');
    setBackupImportFeedback('');
    setBackupPreview(null);
    recoverySavedForImport.current = null;
    setRecoveryHistoryPreview(null);
    try {
      const parsed = parseRecoveryHistoryArchive(await file.arrayBuffer());
      if (!parsed.success) {
        setBackupImportError(parsed.message);
        return;
      }
      setRecoveryHistoryPreview(parsed.copies);
    } catch {
      setBackupImportError('Die ZIP-Datei konnte nicht gelesen werden. Das aktuelle Turnier und die vorhandenen Wiederherstellungskopien bleiben unverändert.');
    }
  }
  function previewArchivedRecoveryCopy(copy: ImportedRecoveryCopy) {
    setRecoveryHistoryPreview(null);
    recoverySavedForImport.current = null;
    setBackupPreview({
      raw: copy.raw,
      fileName: copy.fileName,
      tournament: copy.tournament,
      exportedAt: copy.savedAt,
      source: 'recovery',
      timestampLabel: 'Gespeichert am',
      missingPairPlayers: [],
      pairRepairApplied: false,
    });
    setBackupRepairSelections({});
    setBackupRepairError('');
    setBackupChangeFilter('all');
    setBackupComparisonSearch('');
  }
  async function copyBackupError(message: string) {
    setBackupImportFeedback('');
    setBackupImportFeedback(await copyTextToClipboard(message)
      ? 'Die Fehlermeldung wurde kopiert.'
      : 'Die Fehlermeldung konnte nicht kopiert werden. Bitte markiere den vollständigen Text und kopiere ihn manuell.');
  }
  function previewRecoveryCopy(copy: (typeof recoveryCopies)[number], index: number) {
    const parsed = parseTournamentBackup(copy.raw);
    if (!parsed.success) {
      setRecoveryHistory(loadTournamentRecoveryHistory(localStorage));
      window.alert('Diese Wiederherstellungskopie ist ungültig und kann nicht geladen werden.');
      return;
    }
    recoverySavedForImport.current = null;
    setBackupPreview({
      raw: copy.raw,
      fileName: `Wiederherstellungskopie ${index + 1} vom ${dateTimeLabel(copy.savedAt)}`,
      tournament: parsed.tournament,
      exportedAt: copy.savedAt,
      source: 'recovery',
      timestampLabel: 'Gespeichert am',
      missingPairPlayers: [],
      pairRepairApplied: false,
    });
    setBackupRepairSelections({});
    setBackupRepairError('');
    setBackupChangeFilter('all');
    setBackupComparisonSearch('');
  }
  function downloadRecoveryCopy(copy: (typeof recoveryCopies)[number], index: number) {
    const download = recoveryCopyDownload(copy, index + 1);
    if (!download) {
      setRecoveryHistory(loadTournamentRecoveryHistory(localStorage));
      window.alert('Diese Wiederherstellungskopie ist ungültig und kann nicht heruntergeladen werden.');
      return;
    }
    const url = URL.createObjectURL(new Blob([download.raw], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = download.fileName;
    link.click();
    URL.revokeObjectURL(url);
  }
  function downloadRecoveryHistory() {
    const currentCopies = loadTournamentRecoveryCopies(localStorage);
    const download = recoveryHistoryDownload(currentCopies);
    if (!download) {
      setRecoveryHistory(loadTournamentRecoveryHistory(localStorage));
      window.alert('Der Wiederherstellungsverlauf konnte nicht heruntergeladen werden.');
      return;
    }
    const url = URL.createObjectURL(new Blob([download.bytes], { type: 'application/zip' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = download.fileName;
    link.click();
    URL.revokeObjectURL(url);
    setRecoveryHistory(loadTournamentRecoveryHistory(localStorage));
  }
  async function confirmBackupImport(allowSimilarNameWarnings = false) {
    if (!backupPreview || backupImportPending.current) return;
    const savedRawBeforeConfirmation = getSavedTournamentRaw();
    const currentRecoveryCopies = loadTournamentRecoveryCopies(localStorage);
    const copyAtRisk = recoveryCopyThatWouldBeRemoved(currentRecoveryCopies);
    const copyAtRiskBackup = copyAtRisk ? parseTournamentBackup(copyAtRisk.raw) : null;
    const copyAtRiskLabel = copyAtRisk
      ? `${copyAtRiskBackup?.success ? `„${copyAtRiskBackup.tournament.name || 'Ohne Namen'}“ · ` : ''}${dateTimeLabel(copyAtRisk.savedAt)}`
      : '';
    const hasCurrentData = tournament.players.length > 0
      || tournament.pairs.length > 0
      || tournament.matches.length > 0;
    const evictionWarning = copyAtRisk
      ? `Der Wiederherstellungsverlauf ist auf ${MAX_RECOVERY_COPIES} Kopien begrenzt. Beim Speichern einer weiteren Kopie wird die älteste entfernt: ${copyAtRiskLabel}. Lade sie vorher in den Einstellungen herunter, wenn du sie behalten möchtest.`
      : '';
    if (!hasCurrentData && evictionWarning && !window.confirm(evictionWarning)) return;
    // Ask first without applying anything: right after a prompt closes, writes made by
    // other tabs may not be visible yet, so the replacement waits a moment.
    let replacementDeclined = false;
    // Without current data there is no prompt, and this call would import right away.
    if (hasCurrentData) {
      importTournamentBackup(
        backupPreview.raw,
        tournament,
        onImport,
        (message) => {
          replacementDeclined = !window.confirm(evictionWarning ? `${message}\n\n${evictionWarning}` : message);
          return false;
        },
        undefined,
        allowSimilarNameWarnings,
      );
    }
    if (replacementDeclined) return;
    setBackupImportError('');
    backupImportPending.current = true;
    await new Promise((resolve) => window.setTimeout(resolve, 150));
    backupImportPending.current = false;
    // Everything captured above belongs to the tournament that was active at the click.
    if (getStoredActiveWorkspaceId() !== workspaceId) {
      setBackupImportError('In einem anderen Tab wurde das aktive Turnier gewechselt. Deine Sicherung wurde nicht eingespielt. Schließe diese Vorschau, prüfe das aktive Turnier und öffne die Sicherung erneut.');
      setBackupImportFeedback('');
      return;
    }
    const importAttemptKey = JSON.stringify([backupPreview.raw, tournament]);
    const result = importTournamentBackup(
      backupPreview.raw,
      tournament,
      onImport,
      () => true,
      (currentTournament) => {
        if (getSavedTournamentRaw() !== savedRawBeforeConfirmation) {
          onImportConflict();
          return 'conflict';
        }
        if (recoverySavedForImport.current === importAttemptKey) return undefined;
        const recovery = saveTournamentRecoveryCopy(currentTournament, localStorage);
        if (!recovery.success) throw new Error(recovery.message);
        setRecoveryHistory(loadTournamentRecoveryHistory(localStorage));
        recoverySavedForImport.current = importAttemptKey;
        return undefined;
      },
      allowSimilarNameWarnings,
    );
    if (!result.success) {
      setBackupImportError(result.message);
      setBackupImportFeedback('');
      return;
    }
    setBackupImportError('');
    if (!result.imported) return;
    recoverySavedForImport.current = null;
    setBackupPreview(null);
    window.setTimeout(() => window.dispatchEvent(new CustomEvent('tt-toast', { detail: 'Turniersicherung wurde geladen.' })), 0);
  }
  function applyBackupPairRepairs() {
    if (!backupPreview) return;
    const repaired = repairTournamentBackupPairPlayers(backupPreview.raw, backupRepairSelections);
    if (!repaired.success) {
      setBackupRepairError(repaired.message);
      return;
    }
    setBackupRepairError('');
    setBackupPreview({ ...backupPreview, raw: repaired.raw, tournament: repaired.tournament, missingPairPlayers: [], pairRepairApplied: true });
    setBackupRepairSelections({});
  }
  const backupComparisonDifferences = backupPreview
    ? filterBackupDifferences(
      compareTournamentContents(tournament, backupPreview.tournament),
      backupChangeFilter,
      backupComparisonSearch,
    )
    : [];
  return <>
    <PageHeading eyebrow="Organisation" title="Turnier einstellen" subtitle="Rahmenbedingungen pflegen. Dein Turnier bleibt auf diesem Gerät gespeichert."/>
    {recoveryHistory.unreadableCount > 0 && <div role="alert" data-testid="recovery-history-unreadable" style={{ margin: '0 0 14px', padding: 12, border: '1px solid #e5b35b', borderRadius: 8, background: '#fff8e8', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>
      {recoveryHistory.unreadableCount} gespeicherte {recoveryHistory.unreadableCount === 1 ? 'Wiederherstellungskopie kann' : 'Wiederherstellungskopien können'} nicht gelesen werden. Lesbare Kopien bleiben verfügbar. Lade verfügbare Kopien herunter oder wähle eine andere Sicherungsdatei. Das aktuelle Turnier bleibt unverändert.
    </div>}
    <div className="overview-grid" style={{ alignItems: 'start' }}>
       <section className="panel"><div className="panel-head"><div><div className="panel-title">Turnierdaten</div><div className="panel-note">Name, Ort und Spieltag</div></div><FileCog size={17} color="#990000"/></div><div className="panel-body">
        <form onSubmit={submit}><div className="form-grid">
          <div className="field full"><label htmlFor="tournament-name">Turniername</label><input id="tournament-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Zum Beispiel Frühjahrs-Cup 2025" data-testid="input-tournament-name"/></div>
          <div className="field"><label htmlFor="tournament-date">Datum</label><input id="tournament-date" type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} data-testid="input-tournament-date"/></div>
          <div className="field"><label htmlFor="table-count">Verfügbare Tische</label><input id="table-count" type="number" min="1" max="100" value={form.tableCount} onChange={(e) => setForm({ ...form, tableCount: e.target.value })} data-testid="input-table-count"/><span className="field-hint">Die Anzahl begrenzt die manuelle Tischwahl pro Spiel.</span></div>
          <div className="field"><label htmlFor="group-rounds">Runden in der Gruppenphase</label><input id="group-rounds" type="number" min="2" max="12" value={form.groupRounds} onChange={(e) => setForm({ ...form, groupRounds: e.target.value })} disabled={groupPhaseClosed} data-testid="input-group-rounds"/><span className="field-hint">{groupPhaseClosed ? 'Die Gruppenphase ist beendet; die Rundenzahl kann nicht mehr angepasst werden.' : 'Runde 1 nutzt die gemeldeten Paare, danach wird neu gemischt. Begonnene Runden bleiben erhalten.'}</span></div>
          <div className="field"><label htmlFor="qualifiers-count">Spieler je Feld für KO-Runde</label><input id="qualifiers-count" type="number" min="1" max="32" value={form.qualifiersPerGroup} onChange={(e) => setForm({ ...form, qualifiersPerGroup: e.target.value })} data-testid="input-qualifiers-count"/><span className="field-hint">Passt die Qualifikationsmarkierungen an; bestehende KO-Spiele bleiben unverändert.</span></div>
        </div><div className="form-actions"><button type="submit" className="btn btn-primary" data-testid="button-save-settings"><Check size={14}/>Änderungen speichern</button></div></form>
      </div></section>
      <div style={{ display: 'grid', gap: 14 }}>
         {releaseNotesUrl && <section className="panel"><div className="panel-head"><div><div className="panel-title">Aktuelle Version</div><div className="panel-note">Änderungen und verfügbare Windows-Versionen ansehen</div></div><ExternalLink size={17} color="#990000"/></div><div className="panel-body">
           {desktopUpdate.status !== 'unsupported' && <p role="status" aria-live="polite" data-testid="status-desktop-update" style={{ fontSize: 12, lineHeight: 1.5, color: desktopUpdate.status === 'available' ? '#805500' : '#646b72', margin: '0 0 12px' }}>
             {desktopUpdate.status === 'checking' && 'Suche nach einer neuen Windows-Version …'}
             {desktopUpdate.status === 'available' && `Eine neuere Windows-Version (${desktopUpdate.latestVersion}) ist verfügbar. Installiert ist Version ${desktopUpdate.currentVersion}.`}
             {desktopUpdate.status === 'current' && `Du nutzt die aktuelle Windows-Version (${desktopUpdate.currentVersion}).`}
              {desktopUpdate.status === 'rate-limited' && (updateCooldownSeconds > 0
                ? `GitHub begrenzt gerade die Update-Abfragen. Eine erneute Prüfung ist in ${updateCooldownSeconds} ${updateCooldownSeconds === 1 ? 'Sekunde' : 'Sekunden'} möglich.`
                : 'GitHub begrenzt gerade die Update-Abfragen. Du kannst jetzt erneut prüfen.')}
             {desktopUpdate.status === 'unavailable' && 'Die Verfügbarkeit einer neuen Windows-Version konnte gerade nicht geprüft werden.'}
           </p>}
           {window.ttTurnierDesktop?.isWindows && <div className="form-actions" style={{ margin: '0 0 10px' }}>
             <button type="button" className="btn btn-secondary" onClick={() => void checkForDesktopUpdate()} disabled={desktopUpdate.status === 'checking' || updateCooldownSeconds > 0} data-testid="button-check-desktop-update">
               {desktopUpdate.status === 'checking' ? 'Wird geprüft …' : updateCooldownSeconds > 0 ? `Erneut suchen in ${updateCooldownSeconds} s` : 'Erneut nach Updates suchen'}
             </button>
             {desktopUpdate.status === 'available' && desktopUpdate.installerSigned === false && <p role="alert" data-testid="status-unsigned-installer" style={{ fontSize: 12, lineHeight: 1.5, color: '#805500', margin: 0 }}>
               Achtung: Für diese Version ist nur ein nicht signierter Installer verfügbar. Windows kann beim Öffnen eine Sicherheitswarnung anzeigen.
             </p>}
             {desktopUpdate.status === 'available' && desktopUpdate.downloadUrl && <a
               className="btn btn-primary"
               href={desktopUpdate.downloadUrl}
               target="_blank"
               rel="noreferrer"
               onClick={(event) => {
                 if (window.ttTurnierDesktop) {
                   event.preventDefault();
                   void openUpdateLink(desktopUpdate.downloadUrl!);
                 }
               }}
               data-testid="link-windows-installer"
             >{desktopUpdate.installerSigned === false
                 ? `Nicht signierten Installer für Version ${desktopUpdate.latestVersion} herunterladen`
                 : `Installer für Version ${desktopUpdate.latestVersion} herunterladen`} <ExternalLink size={14}/></a>}
           </div>}
            {desktopUpdate.status === 'available' && desktopUpdate.downloadUrl && window.ttTurnierDesktop?.isWindows && <div style={{ margin: '0 0 12px' }} data-testid="installer-checksum">
              {desktopUpdate.checksumStatus === 'available' && desktopUpdate.checksum
                ? <>
                  <div style={{ fontSize: 11, lineHeight: 1.5, color: '#646b72', marginBottom: 5 }}>SHA-256-Prüfsumme für den Installer der Version {desktopUpdate.latestVersion}</div>
                  <code data-testid="text-installer-checksum" style={{ display: 'block', padding: 9, border: '1px solid #e8ece8', borderRadius: 7, background: '#f8f8f4', fontSize: 11, lineHeight: 1.5, overflowWrap: 'anywhere' }}>{desktopUpdate.checksum}</code>
                  <div className="form-actions" style={{ margin: '8px 0 0' }}>
                    <button type="button" className="btn btn-secondary" onClick={() => void copyInstallerChecksum()} data-testid="button-copy-installer-checksum"><Copy size={14}/>SHA-256 kopieren</button>
                    {desktopUpdate.checksumUrl && <a
                      className="btn btn-secondary"
                      href={desktopUpdate.checksumUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(event) => {
                        if (window.ttTurnierDesktop) {
                          event.preventDefault();
                          void openUpdateLink(desktopUpdate.checksumUrl!);
                        }
                      }}
                      data-testid="link-installer-checksum"
                    >Prüfsummendatei öffnen <ExternalLink size={14}/></a>}
                  </div>
                  {installerChecksumInstructions}
                </>
                : desktopUpdate.checksumUrl
                  ? <>
                     <p role="status" aria-live="polite" data-testid="status-installer-checksum" style={{ fontSize: 11, lineHeight: 1.5, color: '#805500', margin: '0 0 8px' }}>Die Prüfsummendatei wurde veröffentlicht, konnte aber nicht automatisch gelesen werden. Öffne die Datei, um den SHA-256-Wert manuell mit dem Hash des heruntergeladenen Installers zu vergleichen. Der Installer-Download bleibt verfügbar.</p>
                    <a
                      className="btn btn-secondary"
                      href={desktopUpdate.checksumUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(event) => {
                        if (window.ttTurnierDesktop) {
                          event.preventDefault();
                          void openUpdateLink(desktopUpdate.checksumUrl!);
                        }
                      }}
                      data-testid="link-installer-checksum"
                    >Prüfsummendatei öffnen <ExternalLink size={14}/></a>
                   {installerChecksumInstructions}
                  </>
                  : <p role="status" aria-live="polite" data-testid="status-installer-checksum" style={{ fontSize: 11, lineHeight: 1.5, color: '#646b72', margin: 0 }}>Für diese Installer-Version wurde keine SHA-256-Prüfsummendatei veröffentlicht. Der Installer-Download bleibt verfügbar.</p>}
            </div>}
           <a className="btn btn-secondary" href={releaseNotesUrl} target="_blank" rel="noreferrer" onClick={(event) => {
             if (window.ttTurnierDesktop) {
               event.preventDefault();
               void openUpdateLink(releaseNotesUrl);
             }
           }} data-testid="link-release-notes">Versionshinweise öffnen <ExternalLink size={14}/></a>
           {updateFeedback && <p role="status" aria-live="polite" data-testid="status-update-feedback" style={{ fontSize: 12, lineHeight: 1.5, color: '#805500', margin: '12px 0 0' }}>{updateFeedback}</p>}
           {releaseNotesOpenFailed && <div style={{ marginTop: 8 }}>
             <code data-testid="text-release-notes-url" style={{ display: 'block', margin: '0 0 8px', fontSize: 11, lineHeight: 1.5, overflowWrap: 'anywhere' }}>{releaseNotesUrl}</code>
             <button type="button" className="btn btn-secondary" onClick={() => void copyReleaseNotesUrl()} data-testid="button-copy-release-notes-url"><Copy size={14}/>Versionshinweise-URL kopieren</button>
             {releaseNotesCopyFeedback && <p role="status" aria-live="polite" data-testid="status-release-notes-copy" style={{ fontSize: 12, lineHeight: 1.5, color: '#646b72', margin: '8px 0 0' }}>{releaseNotesCopyFeedback}</p>}
           </div>}
         </div></section>}
        {window.ttTurnierDesktop?.isWindows && <section className="panel" data-testid="panel-portable-update">
          <div className="panel-head"><div><div className="panel-title">Portable ZIP-Version aktualisieren</div><div className="panel-note">Die neue Version wird getrennt geprüft und gestartet</div></div><ExternalLink size={17} color="#990000"/></div>
          <div className="panel-body">
            <p style={{ fontSize: 11, lineHeight: 1.6, color: '#646b72', margin: '0 0 12px' }}>Lege die Windows-ZIP und ihre gleichnamige .sha256-Datei in denselben Ordner und wähle dann die ZIP aus. Vor dem Entpacken zeigt die App die geprüfte Version und den endgültigen Zielordner zur Bestätigung. Deine bisherige App bleibt als Rückweg erhalten; Turnierdaten bleiben im Windows-Benutzerprofil.</p>
            <button type="button" className="btn btn-secondary" onClick={() => void startPortableUpdate()} disabled={portableUpdateBusy} data-testid="button-portable-update">
              {portableUpdateBusy ? 'ZIP-Aktualisierung läuft …' : 'Windows-ZIP auswählen und starten'}
            </button>
            {portableUpdateBusy && <p role="status" aria-live="polite" data-testid="status-portable-update-progress" style={{ fontSize: 12, lineHeight: 1.5, color: '#405b54', margin: '12px 0 0' }}>{portableUpdateProgress}</p>}
            {portableUpdateFeedback && <p role="status" aria-live="polite" data-testid="status-portable-update" style={{ fontSize: 12, lineHeight: 1.5, color: '#805500', margin: '12px 0 0', overflowWrap: 'anywhere' }}>{portableUpdateFeedback}</p>}
            {portableUpdateRecoveryAvailable && <button type="button" className="btn btn-secondary" onClick={() => void openPortableUpdateRecoveryFolder()} data-testid="button-portable-update-recovery" style={{ marginTop: 10 }}>Bisherigen App-Ordner öffnen</button>}
          </div>
        </section>}
        <section className="panel"><div className="panel-head"><div><div className="panel-title">Ablauf &amp; Wertung</div><div className="panel-note">Mixed-Doppel mit individueller Spielerwertung</div></div><CalendarDays size={17} color="#990000"/></div><div className="panel-body"><div className="list-row"><span className="avatar"><ListChecks size={14}/></span><div><div className="row-name">Eine Gesamtgruppe</div><div className="row-meta">Keine Gruppenauslosung nötig; der Spielplan startet direkt</div></div></div><div className="list-row"><span className="avatar"><Shuffle size={14}/></span><div><div className="row-name">Schleiferl-Wertung</div><div className="row-meta">Jeder Sieg gibt ein Schleiferl pro Person; Sätze und Ballpunkte trennen Gleichstände</div></div></div><div className="list-row"><span className="avatar"><Trophy size={14}/></span><div><div className="row-name">KO-Runde</div><div className="row-meta">Die besten Spieler je Feld werden neu zu Mixed-Paaren zusammengestellt</div></div></div></div></section>
         <section className="panel"><div className="panel-head"><div><div className="panel-title">Datensicherung</div><div className="panel-note">Turnierdatei sichern oder auf diesem Gerät laden</div></div><FileCog size={17} color="#990000"/></div><div className="panel-body"><p style={{ fontSize: 11, lineHeight: 1.6, color: '#646b72', margin: '0 0 14px' }}>Zum Umzug aus dem Browser zuerst eine Sicherung herunterladen, dann im installierten Programm einspielen. Die Sicherungsdatei enthält Teilnehmer, Spielplan und Ergebnisse.</p><div className="form-actions" style={{ marginTop: 0 }}><button className="btn btn-secondary" onClick={exportBackup} data-testid="button-export-backup">Sicherung herunterladen</button><button className="btn btn-secondary" onClick={() => backupInput.current?.click()} data-testid="button-import-backup">Sicherung einspielen</button><input ref={backupInput} type="file" accept=".json,application/json" onChange={importBackup} style={{ display: 'none' }} data-testid="input-import-backup-file" /></div>{backupImportError && <div role="alert" data-testid="backup-import-error" style={{ marginTop: 12, padding: 12, border: '1px solid #e5b35b', borderRadius: 8, background: '#fff8e8', color: '#593d0a' }}><pre style={{ margin: '0 0 10px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit', lineHeight: 1.5 }}>{backupImportError}</pre><button type="button" className="btn btn-secondary" onClick={() => void copyBackupError(backupImportError)} data-testid="button-copy-backup-error"><Copy size={14}/>Fehlermeldung kopieren</button>{backupImportFeedback && <p role="status" aria-live="polite" data-testid="backup-import-copy-feedback" style={{ margin: '8px 0 0', fontSize: 11 }}>{backupImportFeedback}</p>}</div>}<div style={{ borderTop: '1px solid #e8ece8', marginTop: 16, paddingTop: 14 }}><div className="row-name">Wiederherstellungsverlauf</div><p style={{ fontSize: 11, lineHeight: 1.6, color: '#646b72', margin: '5px 0 12px' }}>Die letzten {MAX_RECOVERY_COPIES} bestätigten Ersetzungen bleiben auf diesem Gerät verfügbar. {oldestRecoveryCopyAtLimit ? `Der Verlauf ist voll: Beim Speichern einer weiteren Kopie wird die älteste Version ${oldestRecoveryCopyLabel} entfernt. Lade sie vorher herunter, wenn du sie behalten möchtest.` : `Wenn der Verlauf ${MAX_RECOVERY_COPIES} Kopien erreicht hat, wird beim nächsten Speichern die älteste entfernt.`}</p><div className="form-actions" style={{ margin: '0 0 12px' }}><button type="button" className="btn btn-secondary" onClick={() => recoveryHistoryInput.current?.click()} data-testid="button-import-recovery-history">Wiederherstellungsverlauf einspielen</button><input ref={recoveryHistoryInput} type="file" accept=".zip,application/zip" onChange={importRecoveryHistory} style={{ display: 'none' }} data-testid="input-import-recovery-history" />{recoveryCopies.length > 0 && <button type="button" className="btn btn-secondary" onClick={downloadRecoveryHistory} data-testid="button-download-recovery-history">Alle Wiederherstellungskopien herunterladen</button>}</div>{recoveryCopies.length ? <div style={{ display: 'grid', gap: 9 }} data-testid="recovery-history">{recoveryCopies.map((copy, index) => <div key={`${copy.savedAt}-${index}`} style={{ border: '1px solid #e8ece8', borderRadius: 8, padding: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }} data-testid={`recovery-copy-${index}`}><div><div className="row-name">Wiederherstellungskopie {index + 1}</div><div className="row-meta">{dateTimeLabel(copy.savedAt)} · {index === 0 ? 'Zuletzt ersetzte Version' : 'Frühere Version'}</div></div><div className="form-actions" style={{ margin: 0 }}><button type="button" className="btn btn-secondary" onClick={() => previewRecoveryCopy(copy, index)} data-testid={`button-preview-recovery-${index}`}>Prüfen &amp; wiederherstellen</button><button type="button" className="btn btn-secondary" onClick={() => downloadRecoveryCopy(copy, index)} data-testid={`button-download-recovery-${index}`}>Herunterladen</button></div></div>)}</div> : <p style={{ fontSize: 11, color: '#87938c', margin: 0 }} data-testid="empty-recovery-history">Noch keine Wiederherstellungskopie vorhanden.</p>}</div></div></section>
        <section className="panel"><div className="panel-head"><div><div className="panel-title" style={{ color: '#990000' }}>Dieses Turnier zurücksetzen</div><div className="panel-note">Andere gespeicherte Turniere bleiben erhalten</div></div><Trash2 size={16} color="#990000"/></div><div className="panel-body"><p style={{ fontSize: 11, lineHeight: 1.6, color: '#646b72', margin: '0 0 14px' }}>Teilnehmer, Gruppen, Spielplan und Ergebnisse dieses Turniers werden entfernt. Vor dem Löschen erscheint eine Bestätigung.</p><button className="btn btn-danger" onClick={onReset} data-testid="button-reset-tournament"><Trash2 size={14}/>Turnier zurücksetzen</button></div></section>
      </div>
    </div>
     {recoveryHistoryPreview && <Modal title="Wiederherstellungsverlauf prüfen" onClose={() => setRecoveryHistoryPreview(null)}>
       <p style={{ margin: '0 0 14px', fontSize: 12, lineHeight: 1.5 }}>Die ZIP-Datei enthält {recoveryHistoryPreview.length} gültige Sicherungskopien. Wähle eine Kopie aus, um sie vor dem Wiederherstellen zu prüfen. Das aktuelle Turnier und der gespeicherte Verlauf bleiben bis zur Bestätigung unverändert.</p>
       <div style={{ display: 'grid', gap: 8 }} data-testid="recovery-archive-entries">
         {recoveryHistoryPreview.map((copy, index) => <div key={`${copy.fileName}-${index}`} data-testid={`recovery-archive-entry-${index}`} style={{ border: '1px solid #e8ece8', borderRadius: 8, padding: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
           <div><div className="row-name">{copy.tournament.name || 'Ohne Namen'}</div><div className="row-meta">{dateTimeLabel(copy.savedAt)} · {copy.tournament.players.length} Spieler · {copy.tournament.matches.length} Spiele</div><div className="row-meta">{copy.fileName}</div></div>
           <button type="button" className="btn btn-secondary" onClick={() => previewArchivedRecoveryCopy(copy)} data-testid={`button-preview-archive-entry-${index}`}>Diese Kopie prüfen</button>
         </div>)}
       </div>
       <div className="form-actions"><button type="button" className="btn btn-secondary" onClick={() => setRecoveryHistoryPreview(null)} data-testid="button-cancel-recovery-archive">Abbrechen</button></div>
     </Modal>}
     {backupPreview && <Modal title="Sicherung prüfen" onClose={() => { recoverySavedForImport.current = null; setBackupPreview(null); }}>
       <p style={{ margin: '0 0 6px', fontSize: 12, fontWeight: 700, color: '#405b54' }}>{backupPreview.fileName}</p>
        <p style={{ margin: '0 0 16px', fontSize: 11, color: '#87938c' }}>{backupPreview.timestampLabel} {dateTimeLabel(backupPreview.exportedAt)}. Die Vorschau ändert weder das aktuelle Turnier noch den Wiederherstellungsverlauf. Die Daten werden erst nach Bestätigung ersetzt.</p>
       {backupImportError && <div role="alert" data-testid="backup-preview-import-error" style={{ margin: '0 0 14px', padding: 12, border: '1px solid #e5b35b', borderRadius: 8, background: '#fff8e8', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>
         <div>{backupImportError}</div>
         {backupImportError.includes('neuere Turnierfassung wurde in einem anderen Tab gespeichert') && <div className="form-actions" style={{ margin: '10px 0 0', gap: 8, flexWrap: 'wrap' }}>
           <button type="button" className="btn btn-secondary" onClick={onReviewConflict} data-testid="button-review-backup-conflict">Änderungen prüfen</button>
           <button type="button" className="btn btn-secondary" onClick={onReloadLatest} data-testid="button-reload-backup-conflict">Neueste Fassung laden</button>
         </div>}
       </div>}
       <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10, marginBottom: 16 }}>
         <div className="metric"><div className="metric-label">Turnier</div><div className="metric-value" style={{ fontSize: 16, overflowWrap: 'anywhere' }}>{backupPreview.tournament.name || 'Ohne Namen'}</div></div>
         <div className="metric"><div className="metric-label">Datum</div><div className="metric-value" style={{ fontSize: 16 }}>{dateLabel(backupPreview.tournament.date)}</div></div>
          <div className="metric"><div className="metric-label">Spieler</div><div className="metric-value">{backupPreview.tournament.players.length - backupPreview.missingPairPlayers.length}</div></div>
         <div className="metric"><div className="metric-label">Spiele</div><div className="metric-value">{backupPreview.tournament.matches.length}</div></div>
       </div>
        <section className="backup-comparison" aria-label="Unterschiede zum aktiven Turnier" data-testid="backup-comparison" style={{ border: '1px solid #e8ece8', borderRadius: 8, padding: 12, marginBottom: 16 }}>
           <div className="row-name" style={{ marginBottom: 8 }}>Unterschiede zum aktiven Turnier</div>
           <div style={{ marginBottom: 12 }}>
             <div className="row-meta" style={{ marginBottom: 6 }}>Turnierdaten &amp; Einstellungen</div>
             <div style={{ display: 'grid', gap: 6 }}>
               {compareTournamentSettings(tournament, backupPreview.tournament).map((setting) => (
                 <div
                   key={setting.key}
                   data-testid={`backup-setting-${setting.key}`}
                   data-changed={setting.changed}
                    className="backup-setting-row"
                 >
                    <strong className="backup-setting-label" data-testid={`backup-setting-label-${setting.key}`}>{setting.label}</strong>
                    <span className="backup-setting-values" data-testid={`backup-setting-values-${setting.key}`}>
                      <span data-testid={`backup-setting-current-${setting.key}`}>{setting.key === 'date' ? dateLabel(setting.currentValue === 'Noch kein Datum' ? '' : setting.currentValue) : setting.currentValue}</span>
                      <span className="backup-setting-arrow" aria-hidden="true">→</span>
                      <span data-testid={`backup-setting-backup-${setting.key}`}>{setting.key === 'date' ? dateLabel(setting.backupValue === 'Noch kein Datum' ? '' : setting.backupValue) : setting.backupValue}</span>
                   </span>
                    <span className={`backup-setting-status${setting.changed ? ' is-changed' : ''}`} data-testid={`backup-setting-status-${setting.key}`}>
                     {setting.changed ? 'Geändert' : 'Unverändert'}
                   </span>
                 </div>
               ))}
             </div>
           </div>
           <div className="row-meta" style={{ marginBottom: 6 }}>Teilnehmer &amp; Spielverlauf</div>
           <div className="backup-comparison-controls" style={{ display: 'flex', alignItems: 'end', gap: 8, flexWrap: 'wrap', marginBottom: 10 }} data-testid="backup-comparison-controls">
             <div className="field" style={{ flex: '1 1 180px' }}>
               <label htmlFor="backup-comparison-search">Änderungen durchsuchen</label>
               <input
                 id="backup-comparison-search"
                 type="search"
                 value={backupComparisonSearch}
                 onChange={(event) => setBackupComparisonSearch(event.target.value)}
                 onInput={(event) => setBackupComparisonSearch(event.currentTarget.value)}
                 placeholder="Spieler, Paar, Gruppe oder Spiel"
                 data-testid="input-backup-comparison-search"
               />
             </div>
             <div className="field" style={{ flex: '0 1 165px' }}>
               <label htmlFor="backup-change-filter">Änderungstyp</label>
               <select
                 id="backup-change-filter"
                 value={backupChangeFilter}
                 onChange={(event) => setBackupChangeFilter(event.target.value as BackupChangeStatusFilter)}
                 data-testid="select-backup-change-filter"
               >
                 <option value="all">Alle Änderungen</option>
                 <option value="added">Neu hinzugefügt</option>
                 <option value="removed">Entfernt</option>
                 <option value="changed">Geändert</option>
               </select>
             </div>
             {(backupChangeFilter !== 'all' || backupComparisonSearch) && <button
               type="button"
               className="btn btn-secondary"
               onClick={() => {
                  if (backupComparisonSearch) {
                    setBackupComparisonSearch('');
                  } else {
                    setBackupChangeFilter('all');
                  }
               }}
               data-testid="button-clear-backup-comparison-filters"
              >{backupComparisonSearch ? 'Suche löschen' : 'Filter zurücksetzen'}</button>}
           </div>
          <div className="backup-comparison-records" style={{ display: 'grid', gap: 7 }}>
              {backupComparisonDifferences.map((difference) => <div key={difference.label} data-testid={`backup-difference-${difference.label.toLowerCase()}`}>
               <div className="backup-comparison-summary">
                 <span>{difference.label}: {difference.currentCount} → {difference.backupCount}</span>
                  <span>{difference.records.length
                    ? `${difference.records.filter(({ status }) => status === 'added').length} neu · ${difference.records.filter(({ status }) => status === 'removed').length} entfernt · ${difference.records.filter(({ status }) => status === 'changed').length} geändert`
                    : 'Keine inhaltliche Änderung'}</span>
               </div>
               {difference.records.length > 0 && <ul className="backup-comparison-record-list" aria-label={`Geänderte ${difference.label.toLocaleLowerCase()}`}>
                 {difference.records.map((record) => {
                   const action = record.status === 'added' ? 'Neu' : record.status === 'removed' ? 'Entfernt' : 'Geändert';
                   return <li className="backup-comparison-record" key={`${record.status}-${record.id}`} data-testid={`backup-record-${difference.label.toLowerCase()}-${record.status}-${record.id}`}>
                     <strong style={{ color: record.status === 'removed' ? '#805500' : '#405b54' }}>{action}:</strong>{' '}
                     {record.status === 'changed'
                       ? <><span>{record.currentDetails}</span><span style={{ color: '#87938c' }}> → </span><span>{record.backupDetails}</span></>
                        : record.status === 'added' ? record.backupDetails : record.currentDetails}
                    </li>;
                  })}
                </ul>}
              </div>)}
              {backupComparisonDifferences.length === 0 && <p style={{ margin: 0, padding: '10px 0', color: '#87938c', fontSize: 11 }} data-testid="backup-comparison-no-results">Keine passenden Änderungen gefunden.</p>}
           </div>
        </section>
        {backupPreview.missingPairPlayers.length > 0 && <section aria-label="Fehlende Paarmitglieder ersetzen" data-testid="backup-pair-repair" style={{ border: '1px solid #e5b35b', borderRadius: 8, padding: 12, marginBottom: 16, background: '#fff8e8', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>
          <div className="row-name" style={{ color: '#593d0a', marginBottom: 6 }}>Fehlende Paarmitglieder ersetzen</div>
          <p style={{ margin: '0 0 10px' }}>Wähle für jedes fehlende Mitglied eine Person aus derselben Gruppe und dem passenden Spielerfeld. Die Sicherung wird danach vollständig erneut geprüft.</p>
          <div style={{ display: 'grid', gap: 10 }}>
            {backupPreview.missingPairPlayers.map((missing) => {
              const missingIds = new Set(backupPreview.missingPairPlayers.map(({ missingPlayerId }) => missingPlayerId));
              const pairedPlayerIds = new Set(backupPreview.tournament.pairs.flatMap((pair) => [pair.menPlayerId, pair.womenPlayerId]));
              const selectedForAnotherMissingPlayer = new Set(Object.entries(backupRepairSelections)
                .filter(([placeholderId]) => placeholderId !== missing.placeholderId)
                .map(([, playerId]) => playerId));
              const options = backupPreview.tournament.players.filter((player) =>
                !missingIds.has(player.id)
                && !pairedPlayerIds.has(player.id)
                && !selectedForAnotherMissingPlayer.has(player.id)
                && player.category === missing.category
                && player.groupId === missing.groupId,
              );
              return <div key={missing.placeholderId} className="field">
                <label htmlFor={`backup-repair-${missing.placeholderId}`}>
                  {missing.category === 'men' ? 'Fehlender Spieler' : 'Fehlende Spielerin'} „{missing.missingPlayerId}“ · {missing.pairIds.map((pairId) => `Paar ${backupPreview.tournament.pairs.findIndex((pair) => pair.id === pairId) + 1}`).join(', ')}
                </label>
                <select
                  id={`backup-repair-${missing.placeholderId}`}
                  value={backupRepairSelections[missing.placeholderId] ?? ''}
                  onChange={(event) => {
                    setBackupRepairSelections((current) => ({ ...current, [missing.placeholderId]: event.target.value }));
                    setBackupRepairError('');
                  }}
                  data-testid={`select-backup-repair-${missing.placeholderId}`}
                >
                  <option value="">Ersatzperson auswählen</option>
                  {options.map((player) => <option key={player.id} value={player.id}>{player.name || player.id}{player.club ? ` · ${player.club}` : ''}</option>)}
                </select>
                {options.length === 0 && <span className="field-hint">In dieser Gruppe gibt es keine weitere Person im passenden Spielerfeld.</span>}
              </div>;
            })}
          </div>
          {backupRepairError && <p role="alert" data-testid="backup-pair-repair-error" style={{ margin: '10px 0 0' }}>{backupRepairError}</p>}
          <button
            type="button"
            className="btn btn-secondary"
            style={{ marginTop: 12 }}
            onClick={applyBackupPairRepairs}
            disabled={backupPreview.missingPairPlayers.some(({ placeholderId }) => !backupRepairSelections[placeholderId])}
            data-testid="button-apply-backup-pair-repairs"
          >
            Ersatzspieler übernehmen und Sicherung prüfen
          </button>
        </section>}
        {similarBackupNameWarnings.length > 0 && <section role="alert" data-testid="backup-similar-name-warning" style={{ border: '1px solid #e5b35b', borderRadius: 8, padding: 12, marginBottom: 16, background: '#fff8e8', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>
          <div className="row-name" style={{ color: '#593d0a', marginBottom: 6 }}>Mögliche Schreibfehler bei Spielernamen</div>
          <p style={{ margin: '0 0 8px' }}>Diese Namen aus der Sicherung ähneln Spielern im aktuellen Turnier. Prüfe, ob die Schreibweise stimmt:</p>
          <ul style={{ margin: 0, paddingLeft: 20 }}>{similarBackupNameWarnings.map(({ name, matches }) => <li key={name}>„{name}“ ähnelt {matches.map((match) => `„${match}“`).join(', ')}</li>)}</ul>
        </section>}
        <section className="backup-preview-matches" aria-label="Spiele in der Sicherung">
         <div className="backup-preview-matches-head">Spielplan</div>
         {backupPreview.tournament.matches.length === 0
           ? <p className="backup-preview-empty">Diese Sicherung enthält noch keine Spiele.</p>
           : <div className="backup-preview-match-list">
             {backupPreview.tournament.matches.map((match) => {
               const groupName = match.groupId
                 ? backupPreview.tournament.groups.find((group) => group.id === match.groupId)?.name ?? 'Gruppe'
                 : match.isThirdPlace ? 'Spiel um Platz 3' : 'KO-Runde';
               const location = `${groupName} · Runde ${match.round}${match.tableNumber ? ` · Tisch ${match.tableNumber}` : ''}`;
               const status = match.isBye
                 ? 'Freilos'
                 : match.status === 'completed' ? 'Beendet' : match.status === 'in_progress' ? 'Läuft' : 'Offen';
               return <article className="backup-preview-match" key={match.id} data-testid={`backup-preview-match-${match.id}`}>
                 <div className="backup-preview-match-heading">
                   <span className="backup-preview-match-location">{location}</span>
                   <span className={`backup-preview-match-status backup-preview-match-status-${match.status}`}>{status}</span>
                 </div>
                 <div className="backup-preview-pairing">
                    <PairNames tournament={backupPreview.tournament} side={match.side1}/>
                   <span className="backup-preview-versus">gegen</span>
                    <PairNames tournament={backupPreview.tournament} side={match.side2}/>
                 </div>
                 {match.status === 'completed' && !match.isBye && <div className="backup-preview-match-score">{match.sets.map((set) => `${set.p1}:${set.p2}`).join(' · ')}</div>}
                 {match.isBye && <div className="backup-preview-match-score">Automatisch weiter</div>}
               </article>;
             })}
           </div>}
       </section>
        <div className="warning-box" data-testid="backup-import-warning">Beim Einspielen wird das aktuelle Turnier durch diese Sicherung ersetzt. Eine gültige aktuelle Turnierversion wird vorher als Wiederherstellungskopie gespeichert.</div>
        {oldestRecoveryCopyAtLimit && <div role="alert" data-testid="recovery-eviction-warning" style={{ border: '1px solid #e5b35b', borderRadius: 8, padding: 12, marginBottom: 12, background: '#fff8e8', color: '#593d0a', fontSize: 12, lineHeight: 1.5 }}>
          Der Verlauf ist auf {MAX_RECOVERY_COPIES} Kopien begrenzt. Beim Speichern wird die älteste Kopie {oldestRecoveryCopyLabel} entfernt. Lade sie vorher über die Einstellungen herunter, wenn du sie behalten möchtest.
        </div>}
        <div className="form-actions backup-preview-actions">
         <button type="button" className="btn btn-secondary" onClick={() => { recoverySavedForImport.current = null; setBackupPreview(null); }} data-testid="button-cancel-backup-preview">Abbrechen</button>
         {backupPreview.pairRepairApplied && <button type="button" className="btn btn-secondary" onClick={() => downloadCorrectedTournamentBackup(backupPreview.raw)} data-testid="button-download-repaired-backup">Reparierte Sicherung herunterladen</button>}
           <button type="button" className="btn btn-danger" onClick={() => confirmBackupImport(similarBackupNameWarnings.length > 0)} disabled={backupPreview.missingPairPlayers.length > 0} data-testid="button-confirm-backup-import">{backupPreview.missingPairPlayers.length > 0 ? 'Fehlende Spieler zuerst ersetzen' : similarBackupNameWarnings.length > 0 ? 'Namen geprüft – trotzdem einspielen' : backupPreview.source === 'recovery' ? 'Wiederherstellung laden' : 'Sicherung einspielen'}</button>
       </div>
     </Modal>}
  </>;
}

const queryClient = new QueryClient();
function Router() {
  return <RoutedErrorBoundary><Switch>
    <Route path="/" component={AppView}/>
    <Route path="/participants" component={AppView}/>
    <Route path="/players" component={AppView}/>
    <Route path="/groups" component={AppView}/>
    <Route path="/knockout" component={AppView}/>
    <Route path="/monitor" component={AppView}/>
    <Route path="/settings" component={AppView}/>
    <Route component={NotFound}/>
  </Switch></RoutedErrorBoundary>;
}
function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>;
}
function App() {
  const appBase = import.meta.env.BASE_URL.startsWith('.') ? '' : import.meta.env.BASE_URL.replace(/\/$/, '');
  return <QueryClientProvider client={queryClient}><TooltipProvider><WouterRouter base={appBase}><Router/></WouterRouter><Toaster/></TooltipProvider></QueryClientProvider>;
}
export default App;
