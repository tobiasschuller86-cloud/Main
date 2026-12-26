import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { tmpdir } from 'node:os';

// Module paths inherited from PowerShell 7 break module loading in Windows PowerShell.
if (process.platform === 'win32') delete process.env.PSModulePath;

const unicodeZipUpdateSmoke = process.argv[2] === '--unicode-zip-update';
const unicodeZipUpdateResumeSmoke = process.argv[2] === '--unicode-zip-update-resume';
const zipUpdateSmoke = process.argv[2] === '--zip-update' || unicodeZipUpdateSmoke;
const zipIsolationSmoke = process.argv[2] === '--zip-isolated';
const zipExistingSmoke = process.argv[2] === '--zip-existing';
const zipFailedReplacementSmoke = process.argv[2] === '--zip-failed-replacement';
const zipUnicodeStorageSmoke = process.argv[2] === '--zip-unicode-storage';
const zipReturnSmoke = process.argv[2] === '--zip-return';
const zipSecondReturnSmoke = process.argv[2] === '--zip-second-return';
const zipLongPathSmoke = process.argv[2] === '--zip-long-path';
const zipDeniedAccessSmoke = process.argv[2] === '--zip-denied-access';
const windowsSessionSaveSmoke = process.argv[2] === '--windows-session-save';
const windowsSessionResumeSmoke = process.argv[2] === '--windows-session-resume';
const installedCorruptStorageSmoke = process.argv[2] === '--installed-corrupt-storage';
const installedIsolationSmoke = process.argv[2] === '--installed-isolated';
const installedShortcutSmoke = process.argv[2] === '--installed-shortcuts';
const zipConcurrentPrivacySmoke = [
  '--zip-concurrent-privacy',
  '--zip-concurrent-privacy-resume',
].includes(process.argv[2]);
const zipConcurrentPrivacyResumeSmoke = process.argv[2] === '--zip-concurrent-privacy-resume';
const concurrentPrivacySmoke =
  process.argv[2] === '--installed-concurrent-privacy' || zipConcurrentPrivacySmoke;
const privacyRole = concurrentPrivacySmoke ? process.argv[4] : undefined;
const privacyRendezvousDirectory = concurrentPrivacySmoke ? resolve(process.argv[5] || '') : undefined;
const shortcutTemplateArgumentIndex = process.argv.indexOf('--shortcut-privacy');
const shortcutPrivacySmoke = shortcutTemplateArgumentIndex !== -1;
const shortcutTemplatePath = shortcutPrivacySmoke
  ? resolve(process.argv[shortcutTemplateArgumentIndex + 1] || '')
  : undefined;
const expectedVersionArgumentIndex = process.argv.indexOf('--expected-version');
const expectedZipVersion = expectedVersionArgumentIndex === -1
  ? undefined
  : process.argv[expectedVersionArgumentIndex + 1];
const secondUpdatedAppArgumentIndex = process.argv.indexOf('--second-updated-app');
const secondUpdatedZipExecutablePath = secondUpdatedAppArgumentIndex === -1
  ? undefined
  : resolve(process.argv[secondUpdatedAppArgumentIndex + 1] || '');
const archiveNameArgumentIndex = process.argv.indexOf('--archive-name');
const expectedArchiveName = archiveNameArgumentIndex === -1
  ? undefined
  : process.argv[archiveNameArgumentIndex + 1];
const explorerRecoveryEntryPattern =
  String.raw`^wiederherstellung-01-\d{4}-\d{2}-\d{2}(?:\.json)?$`;
const startMenuShortcutTemplateArgumentIndex = process.argv.indexOf('--start-menu-shortcut-template');
const startMenuShortcutTemplatePath = startMenuShortcutTemplateArgumentIndex !== -1
  ? resolve(process.argv[startMenuShortcutTemplateArgumentIndex + 1] || '')
  : undefined;
const unicodeZipSessionSaveSmoke = process.argv[2] === '--unicode-zip-session-save';
const unicodeZipSessionResumeSmoke = process.argv[2] === '--unicode-zip-session-resume';
const unicodeZipSessionSmoke = unicodeZipSessionSaveSmoke || unicodeZipSessionResumeSmoke;
const windowsSessionSmoke =
  windowsSessionSaveSmoke ||
  windowsSessionResumeSmoke ||
  installedCorruptStorageSmoke ||
  installedIsolationSmoke ||
  (concurrentPrivacySmoke && !zipConcurrentPrivacySmoke) ||
  shortcutPrivacySmoke ||
  installedShortcutSmoke ||
  unicodeZipSessionSmoke;
const zipSmoke =
  process.argv[2] === '--zip' ||
  zipConcurrentPrivacySmoke ||
  zipUpdateSmoke ||
  zipFailedReplacementSmoke ||
  zipUnicodeStorageSmoke ||
  zipIsolationSmoke ||
  zipExistingSmoke ||
  zipReturnSmoke ||
  zipSecondReturnSmoke ||
  zipLongPathSmoke ||
  zipDeniedAccessSmoke ||
  unicodeZipUpdateResumeSmoke;
const standardUserSmoke = process.argv.includes('--standard-user');
const unicodeProfileSmoke = process.argv.includes('--unicode-profile');
const profileWithSpacesSmoke = process.argv.includes('--profile-with-spaces');
const recoveryUpdateSmoke = zipUpdateSmoke || (!zipSmoke && !windowsSessionSmoke);
let executablePath = zipSmoke || windowsSessionSmoke ? process.argv[3] : process.argv[2];
const updatedZipExecutablePath = zipUpdateSmoke && process.argv[4] ? resolve(process.argv[4]) : undefined;
const failedReplacementBackupDirectory =
  zipFailedReplacementSmoke && process.argv[4] ? resolve(process.argv[4]) : undefined;
const installerPath = !zipSmoke && !windowsSessionSmoke && process.argv[3] ? resolve(process.argv[3]) : undefined;
const installDirectory = !zipSmoke && !windowsSessionSmoke && process.argv[4] ? resolve(process.argv[4]) : undefined;
const alternateInstallDirectory = !zipSmoke && !windowsSessionSmoke && process.argv[5] ? resolve(process.argv[5]) : undefined;
if (
  !executablePath ||
  (windowsSessionSaveSmoke && windowsSessionResumeSmoke) ||
  (unicodeZipSessionSaveSmoke && unicodeZipSessionResumeSmoke) ||
  (installedIsolationSmoke && !standardUserSmoke) ||
  (installedCorruptStorageSmoke && !standardUserSmoke) ||
  (concurrentPrivacySmoke &&
    (!standardUserSmoke ||
      !['first', 'second'].includes(privacyRole) ||
      !process.argv[5] ||
      !win32.isAbsolute(privacyRendezvousDirectory))) ||
  (shortcutPrivacySmoke &&
    ((!concurrentPrivacySmoke && !installedShortcutSmoke) ||
      !process.argv[shortcutTemplateArgumentIndex + 1] ||
      !win32.isAbsolute(shortcutTemplatePath) ||
      startMenuShortcutTemplateArgumentIndex === -1 ||
      !process.argv[startMenuShortcutTemplateArgumentIndex + 1] ||
      !win32.isAbsolute(startMenuShortcutTemplatePath))) ||
  (installedShortcutSmoke &&
    (!standardUserSmoke ||
      !unicodeProfileSmoke ||
      !profileWithSpacesSmoke ||
      !shortcutPrivacySmoke)) ||
  (zipUpdateSmoke && !updatedZipExecutablePath) ||
  (secondUpdatedAppArgumentIndex !== -1 &&
    (!unicodeZipUpdateSmoke ||
      !process.argv[secondUpdatedAppArgumentIndex + 1] ||
      process.argv[secondUpdatedAppArgumentIndex + 1].startsWith('--') ||
      !secondUpdatedZipExecutablePath)) ||
  (zipFailedReplacementSmoke &&
    (!failedReplacementBackupDirectory ||
      !expectedZipVersion ||
      !expectedArchiveName ||
      !standardUserSmoke)) ||
  (Boolean(expectedZipVersion) !== Boolean(expectedArchiveName)) ||
  (expectedVersionArgumentIndex !== -1 && !expectedZipVersion) ||
  (archiveNameArgumentIndex !== -1 && !expectedArchiveName) ||
  (expectedVersionArgumentIndex !== -1 && archiveNameArgumentIndex === -1) ||
  (archiveNameArgumentIndex !== -1 && expectedVersionArgumentIndex === -1) ||
  (unicodeZipUpdateSmoke && !standardUserSmoke) ||
  (unicodeZipUpdateResumeSmoke && !standardUserSmoke) ||
  (zipUnicodeStorageSmoke && !standardUserSmoke) ||
  (zipLongPathSmoke && (unicodeProfileSmoke || profileWithSpacesSmoke)) ||
  (zipDeniedAccessSmoke && !standardUserSmoke) ||
  ((zipExistingSmoke || zipReturnSmoke || zipSecondReturnSmoke) && !standardUserSmoke) ||
  (standardUserSmoke && !(zipSmoke || windowsSessionSmoke)) ||
  (unicodeProfileSmoke && !(zipSmoke || windowsSessionSmoke)) ||
  (unicodeProfileSmoke && !standardUserSmoke) ||
  (profileWithSpacesSmoke && !(zipSmoke || installedShortcutSmoke)) ||
  (profileWithSpacesSmoke && !standardUserSmoke) ||
  (unicodeZipSessionSmoke && !standardUserSmoke) ||
  (!zipSmoke &&
    !windowsSessionSmoke &&
    (!installerPath || !installDirectory || !alternateInstallDirectory))
) {
  throw new Error(
    'Pass --zip, --zip-existing, --zip-return, or --zip-second-return with an extracted ZIP executable path as applicable; --zip-failed-replacement with a failed replacement executable, prior-app backup directory, --expected-version, --archive-name, and --standard-user; --zip-unicode-storage with an extracted ZIP executable and --standard-user; --zip-long-path with a near-limit path (add --standard-user to verify a non-administrator launch); --zip-denied-access with an extracted ZIP executable whose folder denies access to the standard user; --zip-update with old and new ZIP executable paths in separate folders; --unicode-zip-update with old and new ZIP executable paths in distinct accented and Japanese folders (optionally add --second-updated-app with a third distinct Unicode-folder build); --unicode-zip-update-resume with the final Unicode-folder executable and --standard-user; --windows-session-save, --windows-session-resume, or --installed-corrupt-storage with an installed executable path; --installed-isolated with an installed executable path and --standard-user; --installed-shortcuts with an installed executable, --standard-user, --unicode-profile, --profile-with-spaces, and desktop and Start Menu installer shortcut templates; --installed-concurrent-privacy or --zip-concurrent-privacy with an executable path, first/second role, shared rendezvous directory, and --standard-user (add --shortcut-privacy and --start-menu-shortcut-template with installer shortcuts to test both installed entry points); --zip-concurrent-privacy-resume with the saved ZIP app, account role, shared rendezvous directory, and --standard-user; --unicode-zip-session-save or --unicode-zip-session-resume with an extracted Unicode-folder ZIP executable; or the installed executable path, installer path, and two install directories. Standard-user modes require --standard-user; --unicode-profile requires --standard-user and either --zip or a Windows profile-session mode; --profile-with-spaces requires --zip or --installed-shortcuts.',
  );
}
executablePath = resolve(executablePath);
if (zipLongPathSmoke && executablePath.length !== 259) {
  throw new Error(
    `The near-limit ZIP smoke test requires an executable path exactly 259 characters long; received ${executablePath.length}.`,
  );
}
if (
  !zipSmoke &&
  !windowsSessionSmoke &&
  resolve(installDirectory).toLowerCase() === resolve(alternateInstallDirectory).toLowerCase()
) {
  throw new Error('The alternate Windows install directory must differ from the initial directory.');
}

const debuggingPort = concurrentPrivacySmoke ? (privacyRole === 'first' ? 9231 : 9232) : 9222;
const debuggingUrl = `http://127.0.0.1:${debuggingPort}`;
const startupTimeoutMs = 60_000;
let savedTournamentName = 'Windows restart smoke tournament';
const savedPairs = [
  ['Smoke Herren', 'Smoke Damen'],
  ['Smoke Herren Zwei', 'Smoke Damen Zwei'],
];
const savedPlayerNames = savedPairs.flat();
let savedMatchSets = [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }];
const firstAccountTournamentName = savedTournamentName;
const firstAccountPlayerNames = [...savedPlayerNames];
const secondAccountTournamentName = 'Second Windows account smoke tournament';
const secondAccountPlayerNames = [
  'Second account Herren',
  'Second account Damen',
  'Second account Herren Zwei',
  'Second account Damen Zwei',
];
const concurrentFirstTournamentName = 'Concurrent privacy first account tournament';
const concurrentFirstPlayerNames = [
  'Concurrent first Herren',
  'Concurrent first Damen',
  'Concurrent first Herren Zwei',
  'Concurrent first Damen Zwei',
];
const concurrentSecondTournamentName = 'Concurrent privacy second account tournament';
const concurrentSecondPlayerNames = [
  'Concurrent second Herren',
  'Concurrent second Damen',
  'Concurrent second Herren Zwei',
  'Concurrent second Damen Zwei',
];
const concurrentZipFirstTournamentName = 'Concurrent portable ZIP first account tournament';
const concurrentZipFirstPlayerNames = [
  'Concurrent ZIP first Herren',
  'Concurrent ZIP first Damen',
  'Concurrent ZIP first Herren Zwei',
  'Concurrent ZIP first Damen Zwei',
];
const concurrentZipSecondTournamentName = 'Concurrent portable ZIP second account tournament';
const concurrentZipSecondPlayerNames = [
  'Concurrent ZIP second Herren',
  'Concurrent ZIP second Damen',
  'Concurrent ZIP second Herren Zwei',
  'Concurrent ZIP second Damen Zwei',
];
const unicodeProfileTournamentName = 'Unicode-profile ZIP smoke tournament';
const unicodeProfilePlayerNames = [
  'Unicode profile Herren',
  'Unicode profile Damen',
  'Unicode profile Herren Zwei',
  'Unicode profile Damen Zwei',
];
const shortcutProfileTournamentName = 'Unicode shortcut profile smoke tournament';
const shortcutProfilePlayerNames = [
  'Shortcut profile Herren',
  'Shortcut profile Damen',
  'Shortcut profile Herren Zwei',
  'Shortcut profile Damen Zwei',
];
const unicodeZipSessionTournamentName = '東京 卓球大会 2026';
const unicodeZipSessionPlayerNames = [
  '小林 玲奈',
  '佐藤 健',
  '高橋 美咲',
  '鈴木 大輔',
  '山田 彩',
  '伊藤 翔',
];
const unicodeZipSecondaryTournamentName = 'Unicode-folder inactive ZIP workspace';
const unicodeZipSecondaryPlayerNames = ['Unicode workspace Herren', 'Unicode workspace Damen'];
const zipUnicodeTournamentName = 'Turnier 東京 – Münster 2026';
const zipUnicodePlayerNames = ['Müller, Anna', '小林 玲奈', 'Zoë Müller', '李 明'];
const failedWriteTournamentName = 'Unsaved ZIP write-failure check';
if (
  firstAccountTournamentName === secondAccountTournamentName ||
  new Set([...firstAccountPlayerNames, ...secondAccountPlayerNames]).size !==
    firstAccountPlayerNames.length + secondAccountPlayerNames.length
) {
  throw new Error('The Windows account-isolation smoke test requires distinct tournament and player names.');
}
let recoveryTournamentName;
let recoveryTournamentSnapshot;
let savedMatchSnapshot;
let savedPendingMatchSnapshot;
let savedMatchesSnapshot;
let windowsSessionExpectedSnapshot;
let preUpdateBackup;
let preUpdateBackupDirectory;
let zipUpdateWorkspaceSnapshot;
let unicodeOldAppVersion;
let unicodeUpdatedAppVersion;
let unicodeSecondUpdatedAppVersion;
let profileStoragePath;
let profileStorageBackupPath;
let profileStorageBeforeFailure;

function activeTournamentExpression() {
  return `(() => {
    const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1') || 'null');
    const activeId = index?.activeId;
    const key = activeId
      ? 'tt-turnier-tournament-v1-' + encodeURIComponent(activeId)
      : 'tt-turnier-state-v2';
    return JSON.parse(localStorage.getItem(key) || 'null');
  })()`;
}

function sameJsonValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left)
      && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => sameJsonValue(value, right[index]));
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index] && sameJsonValue(left[key], right[key]));
}

function tournamentWorkspaceSnapshotExpression() {
  return `(() => {
    const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1') || 'null');
    const activeId = index?.activeId ?? null;
    const untouchedWorkspaces = (index?.workspaces || [])
      .filter((workspace) => workspace.id !== activeId)
      .map((workspace) => ({
        ...workspace,
        tournament: localStorage.getItem(
          'tt-turnier-tournament-v1-' + encodeURIComponent(workspace.id),
        ),
      }));
    return { activeId, untouchedWorkspaces: JSON.stringify(untouchedWorkspaces) };
  })()`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function verifyStandardUserContext() {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()); $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Could not verify the ZIP smoke test user context: ${result.stderr}`);
  }
  const isAdministrator = result.stdout.trim().toLowerCase();
  if (isAdministrator !== 'false') {
    throw new Error(
      `The Windows smoke test requires a non-administrator user; the current token reports ${JSON.stringify(result.stdout.trim())}.`,
    );
  }
  console.log('The Windows smoke test is running with a non-administrator token.');
}

async function prepareStandardUserProfile() {
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath('UserProfile') | ConvertTo-Json -Compress",
  ], { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 16_384 });
  if (result.error || result.status !== 0) {
    throw new Error(`Could not resolve the actual Windows account profile: ${result.error?.message || result.stderr}`);
  }
  const profile = JSON.parse(result.stdout.trim());
  if (typeof profile !== 'string' || !win32.isAbsolute(profile) || !(await stat(profile)).isDirectory()) {
    throw new Error('Windows did not return an existing absolute profile directory for the test account.');
  }
  // Start-Process -Credential loads the account but can inherit the caller's
  // USERPROFILE and AppData variables. These accounts are fresh CI accounts
  // with default Windows folders, not redirected production user profiles.
  const roaming = win32.join(profile, 'AppData', 'Roaming');
  const local = win32.join(profile, 'AppData', 'Local');
  const temporary = win32.join(local, 'Temp');
  for (const directory of [roaming, local, temporary]) await mkdir(directory, { recursive: true });
  Object.assign(process.env, {
    USERPROFILE: profile, APPDATA: roaming, LOCALAPPDATA: local,
    TEMP: temporary, TMP: temporary, HOME: profile,
  });
  console.log('Prepared app-data and temporary folders in the actual standard Windows account profile.');
}

async function verifyDeniedZipAccess() {
  const deniedFolder = dirname(executablePath);
  let handle;
  try {
    handle = await open(executablePath, 'r');
  } catch (error) {
    if (error.code !== 'EACCES' && error.code !== 'EPERM') {
      throw new Error(
        `The standard-user ZIP access-denial check could not read '${executablePath}' in folder '${deniedFolder}': ${error.message}`,
        { cause: error },
      );
    }
    console.log(
      `Confirmed expected standard-user ZIP access denial in folder '${deniedFolder}' for '${executablePath}' (${error.code}: ${error.message}).`,
    );
    return;
  }
  await handle.close();
  throw new Error(
    `Expected standard-user ZIP access to be denied in folder '${deniedFolder}', but '${executablePath}' was readable.`,
  );
}

async function verifyUnicodeProfileContext() {
  const profilePath = process.env.USERPROFILE;
  if (!profilePath || !/[\u3040-\u30ff\u3400-\u9fff]/u.test(profilePath)) {
    throw new Error(
      `The Japanese-profile smoke test requires a Windows USERPROFILE path containing Japanese characters; received ${JSON.stringify(profilePath)}.`,
    );
  }
  const profile = await stat(profilePath);
  if (!profile.isDirectory()) {
    throw new Error('The Japanese Windows user profile path is not a directory.');
  }
  console.log('The Windows smoke test is running from a Japanese Windows user profile.');
}

async function verifyProfileWithSpacesContext() {
  const profilePath = process.env.USERPROFILE;
  if (!profilePath || !/\s/u.test(profilePath)) {
    throw new Error(
      `The ZIP smoke test requires a Windows USERPROFILE path containing a space; received ${JSON.stringify(profilePath)}.`,
    );
  }
  const profile = await stat(profilePath);
  if (!profile.isDirectory()) {
    throw new Error('The Windows user profile path containing a space is not a directory.');
  }
  console.log('The standalone ZIP smoke test is running from a Windows user profile path containing a space.');
}

async function verifyShortcutTournamentStorage() {
  const profile = process.env.USERPROFILE;
  const appData = process.env.APPDATA;
  const expectedAppData = profile && win32.join(profile, 'AppData', 'Roaming');
  if (
    !profile ||
    !appData ||
    win32.resolve(appData).toLowerCase() !== win32.resolve(expectedAppData).toLowerCase()
  ) {
    throw new Error(
      `The shortcut smoke test is not using the Unicode-and-space account's own roaming profile: ${JSON.stringify({ profile, appData })}.`,
    );
  }

  const storagePath = join(appData, 'Tischtennis-Turnier', 'tournament-storage.json');
  let snapshot;
  try {
    snapshot = JSON.parse(await readFile(storagePath, 'utf8'));
  } catch (error) {
    throw new Error(
      `The shortcut smoke tournament was not saved in the Unicode-and-space account's profile at ${storagePath}: ${error.message}`,
      { cause: error },
    );
  }
  const storedValues = JSON.stringify(snapshot?.entries || {});
  if (
    snapshot?.format !== 'tt-turnier-desktop-storage' ||
    snapshot.version !== 1 ||
    !shortcutProfilePlayerNames.every((name) => storedValues.includes(name)) ||
    !storedValues.includes(shortcutProfileTournamentName)
  ) {
    throw new Error(
      `The Unicode-and-space account's profile does not contain its own shortcut smoke tournament and players: ${storagePath}.`,
    );
  }
  console.log('The shortcut smoke tournament and players are stored in the Unicode-and-space account profile.');
}

async function verifyUnicodeZipSessionPath() {
  if (!/über_日本語/u.test(executablePath)) {
    throw new Error(
      `The Unicode-folder ZIP session check requires the executable to be inside the accented and Japanese extraction folder; received ${JSON.stringify(executablePath)}.`,
    );
  }
  await stat(executablePath);
  console.log('The ZIP session check is using the app extracted in the accented and Japanese folder.');
}

async function verifyUnicodeZipUpdatePaths() {
  const oldDirectory = dirname(executablePath);
  const updatedDirectory = dirname(updatedZipExecutablePath);
  const secondUpdatedDirectory = secondUpdatedZipExecutablePath
    ? dirname(secondUpdatedZipExecutablePath)
    : undefined;
  if (
    !/über_日本語/u.test(oldDirectory) ||
    !/über_日本語/u.test(updatedDirectory) ||
    oldDirectory.toLowerCase() === updatedDirectory.toLowerCase() ||
    (secondUpdatedDirectory &&
      (!/über_日本語/u.test(secondUpdatedDirectory) ||
        [oldDirectory, updatedDirectory].some(
          (directory) => directory.toLowerCase() === secondUpdatedDirectory.toLowerCase(),
        )))
  ) {
    throw new Error(
      `The Unicode ZIP replacement check requires distinct accented and Japanese extraction folders for every build; received ${JSON.stringify({ oldDirectory, updatedDirectory, secondUpdatedDirectory })}.`,
    );
  }
  await Promise.all([
    stat(executablePath),
    stat(updatedZipExecutablePath),
    ...(secondUpdatedZipExecutablePath ? [stat(secondUpdatedZipExecutablePath)] : []),
  ]);
  console.log(
    secondUpdatedZipExecutablePath
      ? 'The ZIP replacement check uses three successively newer builds in distinct accented and Japanese folders.'
      : 'The ZIP replacement check uses older and newer builds in different accented and Japanese folders.',
  );
}

function launchApp() {
  if (shortcutPrivacySmoke || (typeof activeShortcutPath !== 'undefined' && activeShortcutPath)) {
    const powershell = [
      '$ErrorActionPreference = "Stop"',
      `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
      `$shortcutPath = ${shortcutPathForPowerShell(activeShortcutPath)}`,
      `$expectedTarget = ${shortcutPathForPowerShell(executablePath)}`,
      `$debuggingArgument = '--remote-debugging-port=${debuggingPort}'`,
      ...(shortcutPrivacySmoke
        ? ['Start-Process -FilePath $shortcutPath | Out-Null']
        : [
            "$startArguments = @('--headless', '--disable-gpu', '--enable-logging=stderr', $debuggingArgument, '--no-first-run')",
            'Start-Process -FilePath $shortcutPath -ArgumentList $startArguments | Out-Null',
          ]),
      '$deadline = [DateTime]::UtcNow.AddSeconds(60)',
      '$process = $null',
      'do {',
      "  $process = Get-CimInstance -ClassName Win32_Process -Filter \"Name='Tischtennis-Turnier.exe'\" |",
      '    Where-Object { $_.ExecutablePath -eq $expectedTarget -and $_.CommandLine -like "*$debuggingArgument*" } |',
      '    Select-Object -First 1',
      '  if ($process) { break }',
      '  Start-Sleep -Milliseconds 250',
      '} while ([DateTime]::UtcNow -lt $deadline)',
      'if (-not $process) { throw "The installed app did not launch from its shortcut with the expected debugging arguments." }',
      'Write-Output ("TT_TURNIER_APP_PID=" + $process.ProcessId)',
      'Wait-Process -Id $process.ProcessId',
    ].join('\n');
    const appProcess = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', powershell],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    appProcess.startupDiagnostics = '';
    appProcess.applicationPid = undefined;
    for (const stream of [appProcess.stdout, appProcess.stderr]) {
      stream.on('data', (chunk) => {
        const text = chunk.toString();
        const pid = `${appProcess.startupDiagnostics}${text}`.match(/TT_TURNIER_APP_PID=(\d+)/u)?.[1];
        if (pid) appProcess.applicationPid = Number(pid);
        appProcess.startupDiagnostics = `${appProcess.startupDiagnostics}${text}`.slice(-8_000);
      });
    }
    appProcess.on('error', (error) => {
      appProcess.launchError = error;
    });
    return appProcess;
  }

  const appProcess = spawn(
    executablePath,
    [
      '--headless',
      '--disable-gpu',
      '--enable-logging=stderr',
      `--remote-debugging-port=${debuggingPort}`,
      '--no-first-run',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  appProcess.startupDiagnostics = '';
  for (const stream of [appProcess.stdout, appProcess.stderr]) {
    stream.on('data', (chunk) => {
      appProcess.startupDiagnostics = `${appProcess.startupDiagnostics}${chunk}`.slice(-8_000);
    });
  }
  appProcess.on('error', (error) => {
    appProcess.launchError = error;
  });
  return appProcess;
}

async function inspectInstalledEntryPoints(expectedInstallDirectory = installDirectory, label = 'installed app') {
  const uninstallerNames = (await readdir(expectedInstallDirectory))
    .filter((name) => /^uninstall.*\.exe$/i.test(name));
  if (uninstallerNames.length !== 1) {
    throw new Error(
      `Expected one Windows app uninstaller in ${expectedInstallDirectory}, found ${uninstallerNames.length}.`,
    );
  }
  const expectedUninstaller = join(expectedInstallDirectory, uninstallerNames[0]);
  const script = [
    '$ErrorActionPreference = "Stop"',
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
    `$expectedExecutable = ${shortcutPathForPowerShell(executablePath)}`,
    `$expectedInstall = ${shortcutPathForPowerShell(expectedInstallDirectory)}`,
    `$expectedUninstaller = ${shortcutPathForPowerShell(expectedUninstaller)}`,
    '$desktopRoots = @()',
    'if ($env:USERPROFILE) { $desktopRoots += (Join-Path $env:USERPROFILE "Desktop") }',
    'if ($env:PUBLIC) { $desktopRoots += (Join-Path $env:PUBLIC "Desktop") }',
    '$startMenuRoots = @()',
    'if ($env:APPDATA) { $startMenuRoots += (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs") }',
    'if ($env:ProgramData) { $startMenuRoots += (Join-Path $env:ProgramData "Microsoft\\Windows\\Start Menu\\Programs") }',
    '$shell = New-Object -ComObject WScript.Shell',
    '$findShortcuts = {',
    '  param($roots)',
    '  @(',
    '    foreach ($root in $roots) {',
    '      if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }',
    '      foreach ($candidate in Get-ChildItem -LiteralPath $root -Filter "*.lnk" -File -Recurse -ErrorAction SilentlyContinue) {',
    '        $link = $shell.CreateShortcut($candidate.FullName)',
    '        if ($link.TargetPath -and [IO.Path]::GetFullPath($link.TargetPath).Equals([IO.Path]::GetFullPath($expectedExecutable), [StringComparison]::OrdinalIgnoreCase)) {',
    '          [PSCustomObject]@{ Path = $candidate.FullName; TargetPath = $link.TargetPath }',
    '        }',
    '      }',
    '    }',
    '  )',
    '}',
    '$desktopShortcuts = @(& $findShortcuts $desktopRoots)',
    '$startMenuShortcuts = @(& $findShortcuts $startMenuRoots)',
    'if ($desktopShortcuts.Count -eq 0) { throw "No Desktop shortcut targets the existing installed executable." }',
    'if ($startMenuShortcuts.Count -eq 0) { throw "No Start Menu shortcut targets the existing installed executable." }',
    '$registryPaths = @(',
    '  "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",',
    '  "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",',
    '  "HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*"',
    ')',
    '$allRegistrations = @(Get-ItemProperty -Path $registryPaths -ErrorAction SilentlyContinue)',
    '$registrations = @($allRegistrations | Where-Object { $_.DisplayName -match "^Tischtennis-Turnier(?:\\s|$)" })',
    'if ($registrations.Count -ne 1) { $similarRegistrations = @($allRegistrations | Where-Object { $_.DisplayName -like "*Tischtennis*" } | ForEach-Object { "$($_.DisplayName) at $($_.PSPath)" }); throw "Expected one Tischtennis-Turnier uninstall registration, found $($registrations.Count). Similar entries: $($similarRegistrations -join "; ")" }',
    '$registration = $registrations[0]',
    '$registeredInstall = if ($registration.InstallLocation) { [IO.Path]::GetFullPath($registration.InstallLocation).TrimEnd([char[]]@([char]"\\", [char]"/")) } else { "" }',
    '$expectedInstallPath = [IO.Path]::GetFullPath($expectedInstall).TrimEnd([char[]]@([char]"\\", [char]"/"))',
    'if ($registeredInstall -and -not $registeredInstall.Equals($expectedInstallPath, [StringComparison]::OrdinalIgnoreCase)) { throw "The Windows uninstall registration points to $registeredInstall, expected $expectedInstallPath." }',
    '$uninstallMatch = [regex]::Match([string]$registration.UninstallString, \'^\\s*"(?<path>[^"]+\\.exe)"|^\\s*(?<path>.+?\\.exe)(?:\\s|$)\', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)',
    'if (-not $uninstallMatch.Success -or -not [IO.Path]::GetFullPath($uninstallMatch.Groups["path"].Value).Equals([IO.Path]::GetFullPath($expectedUninstaller), [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $expectedUninstaller -PathType Leaf)) { throw "The Windows uninstall registration does not point to the existing uninstaller." }',
    '[PSCustomObject]@{ DesktopShortcuts = $desktopShortcuts; StartMenuShortcuts = $startMenuShortcuts; Registration = [PSCustomObject]@{ DisplayName = $registration.DisplayName; InstallLocation = $registration.InstallLocation; UninstallString = $registration.UninstallString } } | ConvertTo-Json -Depth 5 -Compress',
  ].join('\n');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 32_768,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `Could not verify Windows shortcuts and uninstall registration for the ${label}: ${result.error?.message || result.stderr || result.status}`,
    );
  }
  let entryPoints;
  try {
    entryPoints = JSON.parse(result.stdout.trim());
  } catch (error) {
    throw new Error(`Windows shortcut and uninstall inspection for the ${label} returned invalid JSON: ${error.message}`);
  }
  const desktopShortcuts = Array.isArray(entryPoints.DesktopShortcuts)
    ? entryPoints.DesktopShortcuts
    : [entryPoints.DesktopShortcuts];
  const startMenuShortcuts = Array.isArray(entryPoints.StartMenuShortcuts)
    ? entryPoints.StartMenuShortcuts
    : [entryPoints.StartMenuShortcuts];
  if (!desktopShortcuts[0]?.Path) {
    throw new Error(`No Desktop shortcut targets the existing installed executable for ${label}.`);
  }
  if (!startMenuShortcuts[0]?.Path) {
    throw new Error(`No Start Menu shortcut targets the existing installed executable for ${label}.`);
  }
  if (!/^Tischtennis-Turnier(?:\s|$)/u.test(entryPoints.Registration?.DisplayName || '')) {
    throw new Error(`Windows shortcut and uninstall inspection for the ${label} did not return the expected installed entry points.`);
  }
  console.log(
    `The ${label} has ${desktopShortcuts.length} Desktop shortcut(s), ${startMenuShortcuts.length} Start Menu shortcut(s), and the uninstall registration for ${expectedInstallDirectory}.`,
  );
  return [
    { name: 'Desktop', path: desktopShortcuts[0].Path },
    { name: 'Start Menu', path: startMenuShortcuts[0].Path },
  ];
}

async function verifyInstalledShortcuts(label, expectedInstallDirectory = installDirectory) {
  const entryPoints = await inspectInstalledEntryPoints(expectedInstallDirectory, label);
  for (const entryPoint of entryPoints) {
    activeShortcutPath = entryPoint.path;
    appProcess = launchApp();
    appPage = await waitForAppPage(appProcess);
    await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
    await verifyRecoveryCopy(appPage.webSocketDebuggerUrl);
    console.log(
      `The installed app reopened from its ${entryPoint.name} shortcut ${label} with its tournament, result, and recovery history.`,
    );
    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;
  }
  activeShortcutPath = undefined;
}

function shortcutPathForPowerShell(path) {
  if (!path || !win32.isAbsolute(path)) {
    throw new Error(`The Windows smoke test has no absolute shortcut path to launch: ${JSON.stringify(path)}.`);
  }
  return `'${path.replaceAll("'", "''")}'`;
}

function prepareAccountShortcuts() {
  const profile = process.env.USERPROFILE;
  if (!profile || !win32.isAbsolute(profile)) {
    throw new Error(`Could not create test shortcuts without an absolute Windows user profile: ${JSON.stringify(profile)}.`);
  }
  const desktop = win32.join(profile, 'Desktop');
  const startMenu = win32.join(profile, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  accountDesktopShortcutPath = win32.join(desktop, 'Tischtennis-Turnier smoke test.lnk');
  accountStartMenuShortcutPath = win32.join(startMenu, 'Tischtennis-Turnier smoke test.lnk');
  const script = [
    '$ErrorActionPreference = "Stop"',
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
    `$sources = @(${shortcutPathForPowerShell(shortcutTemplatePath)}, ${shortcutPathForPowerShell(startMenuShortcutTemplatePath)})`,
    `$expectedTarget = ${shortcutPathForPowerShell(executablePath)}`,
    `$arguments = '--headless --disable-gpu --enable-logging=stderr --remote-debugging-port=${debuggingPort} --no-first-run'`,
    `$destinations = @(${shortcutPathForPowerShell(accountDesktopShortcutPath)}, ${shortcutPathForPowerShell(accountStartMenuShortcutPath)})`,
    '$shell = New-Object -ComObject WScript.Shell',
    'for ($index = 0; $index -lt $destinations.Count; $index++) {',
    '  $destination = $destinations[$index]',
    '  $directory = Split-Path -Parent $destination',
    '  New-Item -ItemType Directory -Path $directory -Force | Out-Null',
    '  Copy-Item -LiteralPath $sources[$index] -Destination $destination -Force',
    '  $link = $shell.CreateShortcut($destination)',
    '  if ([string]::IsNullOrWhiteSpace($link.TargetPath)) { throw "The copied installer shortcut has no target: $($sources[$index])." }',
    '  if ([IO.Path]::GetFullPath($link.TargetPath) -ne [IO.Path]::GetFullPath($expectedTarget)) { throw "Installer shortcut target $($link.TargetPath) does not match the installed executable $expectedTarget." }',
    '  $link.Arguments = $arguments',
    '  $link.Save()',
    '  $verified = $shell.CreateShortcut($destination)',
    '  if ([IO.Path]::GetFullPath($verified.TargetPath) -ne [IO.Path]::GetFullPath($expectedTarget) -or $verified.Arguments -ne $arguments) { throw "Could not prepare an account-specific installer shortcut." }',
    '}',
    'Write-Output "Created account-specific Desktop and Start Menu shortcuts from their corresponding installer shortcuts."',
  ].join('\n');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 16_384,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `Could not prepare the account's installer shortcuts: ${result.error?.message || result.stderr || result.status}`,
    );
  }
  console.log(result.stdout.trim());
  activeShortcutPath = accountDesktopShortcutPath;
}

async function findAppPage() {
  const response = await fetch(`${debuggingUrl}/json/list`, {
    signal: AbortSignal.timeout(1_500),
  });
  if (!response.ok) return null;

  const targets = await response.json();
  return targets.find(
    (target) =>
      target.type === 'page' &&
      target.url.startsWith('ttturnier://app/') &&
      target.webSocketDebuggerUrl,
  );
}

const devtoolsConnections = new Map();
let concurrentPeerFailureMessage;

function sendDevtoolsCommand(webSocketUrl, method, params = {}) {
  let connection = devtoolsConnections.get(webSocketUrl);
  if (!connection || connection.socket.readyState > 1) {
    const socket = new WebSocket(webSocketUrl);
    connection = { socket, pending: new Map(), nextId: 1 };
    const current = connection;
    current.fail = (error) => {
      if (devtoolsConnections.get(webSocketUrl) === current) devtoolsConnections.delete(webSocketUrl);
      for (const request of current.pending.values()) {
        clearTimeout(request.timeout);
        request.reject(
          typeof concurrentPeerFailureMessage !== 'undefined' && concurrentPeerFailureMessage
            ? new Error(concurrentPeerFailureMessage)
            : error,
        );
      }
      current.pending.clear();
      if (socket.readyState < 2) socket.close();
    };
    current.send = (request) => {
      try {
        socket.send(JSON.stringify(request.command));
      } catch (error) {
        current.fail(error);
      }
    };
    devtoolsConnections.set(webSocketUrl, current);
    socket.addEventListener('open', () => {
      current.send({ command: { id: 0, method: 'Page.enable' } });
      for (const request of current.pending.values()) current.send(request);
    });
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        current.fail(new Error('The installed app sent an invalid debugging response.'));
        return;
      }
      if (message.method === 'Page.javascriptDialogOpening') {
        current.fail(new Error(`Unexpected ${message.params?.type} dialog in the Windows smoke test: ${message.params?.message}`));
        return;
      }
      const request = current.pending.get(message.id);
      if (!request) return;
      current.pending.delete(message.id);
      clearTimeout(request.timeout);
      if (message.error) {
        request.reject(new Error(`The installed app rejected ${request.command.method}: ${message.error.message}`));
      } else {
        request.resolve(message.result);
      }
    });
    socket.addEventListener('error', () => {
      current.fail(new Error('Could not connect to the installed app page.'));
    });
    socket.addEventListener('close', () => {
      current.fail(new Error('The installed app debugging connection closed.'));
    });
  }
  // DOM node IDs belong to this session. Keep it open across document lookup,
  // file-input lookup, and file selection, until the page or process closes.
  return new Promise((resolve, reject) => {
    const command = { id: connection.nextId++, method, params };
    const request = {
      command, resolve, reject,
      timeout: setTimeout(() => {
        connection.fail(new Error(`Timed out while checking the installed app screen during ${method}.`));
      }, 10_000),
    };
    connection.pending.set(command.id, request);
    if (connection.socket.readyState === 1) connection.send(request);
  });
}

async function evaluatePage(webSocketUrl, expression) {
  if (typeof concurrentPeerFailureMessage !== 'undefined' && concurrentPeerFailureMessage) {
    throw new Error(concurrentPeerFailureMessage);
  }
  const response = await sendDevtoolsCommand(webSocketUrl, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    const details = response.exceptionDetails;
    const description = details.exception?.description || details.text || 'Unknown page exception';
    throw new Error(`Could not inspect or control the installed app page: ${String(description).slice(0, 1500)}`);
  }
  return response.result.value;
}

async function waitForAppPage(appProcess) {
  const deadline = Date.now() + startupTimeoutMs;
  let lastDebuggingError;
  while (Date.now() < deadline) {
    if (typeof concurrentPeerFailureMessage !== 'undefined' && concurrentPeerFailureMessage) {
      throw new Error(concurrentPeerFailureMessage);
    }
    if (appProcess.launchError) {
      throw new Error(
        `Could not launch the Windows app from ${executablePath}: ${appProcess.launchError.message}`,
      );
    }
    if (appProcess.exitCode !== null || appProcess.signalCode !== null) {
      throw new Error(
        `The Windows app at ${executablePath} exited before opening its main screen (exit code ${appProcess.exitCode}, signal ${appProcess.signalCode}). Startup output: ${appProcess.startupDiagnostics}`,
      );
    }

    try {
      const appPage = await findAppPage();
      if (appPage) return appPage;
    } catch (error) {
      // The debugging endpoint is not ready until Electron has started.
      lastDebuggingError = error.message;
    }
    await delay(1_000);
  }

  throw new Error(`The Windows app at ${executablePath} did not open its page within 60 seconds. Debugging endpoint: ${lastDebuggingError || 'reachable, but no app page found'}. Startup output: ${appProcess.startupDiagnostics}. Windows context: ${describeWindowsStartup(appProcess.applicationPid || appProcess.pid)}`);
}

function describeWindowsStartup(processId) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(processId)) return 'unavailable';
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
      $target = Get-Process -Id ${processId}
      $dialogText = @()
      try {
        Add-Type -AssemblyName UIAutomationClient
        Add-Type -AssemblyName UIAutomationTypes
        if ($target.MainWindowHandle -ne [IntPtr]::Zero) {
          $root = [System.Windows.Automation.AutomationElement]::FromHandle($target.MainWindowHandle)
          $dialogText = @($root.FindAll(
            [System.Windows.Automation.TreeScope]::Subtree,
            [System.Windows.Automation.Condition]::TrueCondition
          ) | Select-Object -First 30 | ForEach-Object { $_.Current.Name })
        }
      } catch { $dialogText = @('Window inspection unavailable: ' + $_.Exception.Message) }
      @{
        ProcessId = $target.Id
        Responding = $target.Responding
        WindowTitle = $target.MainWindowTitle
        WindowText = $dialogText
        Profile = [Environment]::GetFolderPath('UserProfile')
        AppData = [Environment]::GetFolderPath('ApplicationData')
        EnvironmentProfile = $env:USERPROFILE
        EnvironmentAppData = $env:APPDATA
      } | ConvertTo-Json -Depth 3 -Compress
    `,
  ], { encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 32_768 });
  if (result.error || result.status !== 0) {
    return `inspection failed: ${result.error?.message || result.stderr?.slice(-2_000)}`;
  }
  return result.stdout.trim().slice(-8_000);
}

async function waitForPageValue(webSocketUrl, expression, expected, description) {
  const deadline = Date.now() + 15_000;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await evaluatePage(webSocketUrl, expression);
    if (lastValue === expected) return;
    await delay(250);
  }
  throw new Error(`${description} (last value: ${JSON.stringify(lastValue)}).`);
}

async function stopApp(appProcess, webSocketUrl) {
  if (appProcess.exitCode === null && appProcess.signalCode === null && webSocketUrl) {
    try {
      await sendDevtoolsCommand(webSocketUrl, 'Page.close');
    } catch {
      // Fall back to terminating the process if the page cannot close cleanly.
    }
  }
  const gracefulDeadline = Date.now() + 10_000;
  let runningProcessIds = getRunningAppProcessIds();
  while (runningProcessIds.length && Date.now() < gracefulDeadline) {
    await delay(100);
    runningProcessIds = getRunningAppProcessIds();
  }
  if (!runningProcessIds.length) return;

  for (const processId of runningProcessIds) {
    const result = spawnSync('taskkill', ['/PID', String(processId), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (result.error) throw result.error;
  }
  const forcedDeadline = Date.now() + 5_000;
  while (Date.now() < forcedDeadline) {
    await delay(100);
    runningProcessIds = getRunningAppProcessIds();
    if (!runningProcessIds.length) return;
  }
  throw new Error(
    `The installed app did not release its executable after being closed: ${JSON.stringify(runningProcessIds)}.`,
  );
}

function getRunningAppProcessIds() {
  const script = [
    '$ErrorActionPreference = "Stop"',
    `$expectedPath = ${shortcutPathForPowerShell(executablePath)}`,
    `$processIds = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='Tischtennis-Turnier.exe'" |`,
    '  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.Equals($expectedPath, [StringComparison]::OrdinalIgnoreCase) } |',
    '  ForEach-Object {',
    '    $_.ProcessId',
    '  })',
    'ConvertTo-Json -InputObject $processIds -Compress',
  ].join('\n');
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Could not inspect Windows app processes: ${result.stderr || result.stdout}`);
  }
  const output = result.stdout.trim();
  if (!output || output === 'null') return [];
  const parsed = JSON.parse(output);
  return (Array.isArray(parsed) ? parsed : [parsed]).map(Number).filter(Number.isSafeInteger);
}

async function terminateAppAbruptly(appProcess) {
  if (appProcess.exitCode !== null || appProcess.signalCode !== null) {
    throw new Error('The app exited before the unexpected-termination check.');
  }

  const result = spawnSync('taskkill', ['/PID', String(appProcess.applicationPid || appProcess.pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Could not terminate the app without closing its window (exit code ${result.status}).`);
  }

  const forcedDeadline = Date.now() + 5_000;
  while (
    appProcess.exitCode === null &&
    appProcess.signalCode === null &&
    Date.now() < forcedDeadline
  ) {
    await delay(100);
  }
  if (appProcess.exitCode === null && appProcess.signalCode === null) {
    throw new Error('The app did not exit after forced termination.');
  }
  console.log('The app was terminated without a normal window-close path.');
}

function runInstaller(filePath, args, description, { windowsVerbatimArguments = false } = {}) {
  const result = spawnSync(filePath, args, {
    encoding: 'utf8',
    stdio: 'inherit',
    timeout: 120_000,
    windowsHide: true,
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true, argv0: `"${filePath}"` } : {}),
  });
  if (result.error) {
    throw new Error(`${description}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${description} (exit code ${result.status}).`);
  }
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function uninstallInstalledFiles(uninstallerName) {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'tt-turnier-uninstaller-'));
  const copiedUninstaller = join(temporaryDirectory, uninstallerName);
  try {
    await copyFile(join(installDirectory, uninstallerName), copiedUninstaller);
    // NSIS's _?= must be the final, unquoted command-line tail, even with spaces.
    // Running a temporary copy avoids NSIS's detached self-copy bootstrap.
    runInstaller(
      copiedUninstaller,
      ['/S', '/KEEP_APP_DATA', `_?=${resolve(installDirectory)}`],
      'The Windows app uninstaller failed',
      { windowsVerbatimArguments: true },
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function describeInstalledAppUninstallState() {
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
      $entries = @(Get-ItemProperty -Path @(
        'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
        'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
        'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
      ) -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'Tischtennis-Turnier' })
      $settings = @(foreach ($entry in $entries) {
        $root = if ($entry.PSPath -like '*HKEY_CURRENT_USER*') { 'HKCU:' } else { 'HKLM:' }
        $branch = if ($entry.PSPath -like '*WOW6432Node*') { 'Software\\WOW6432Node' } else { 'Software' }
        Get-ItemProperty -LiteralPath "$root\\$branch\\$($entry.PSChildName)" -ErrorAction SilentlyContinue |
          Select-Object InstallLocation,PSPath
      })
      @{
        Registrations = @($entries | Select-Object DisplayName,DisplayVersion,InstallLocation,UninstallString,PSPath)
        InstallSettings = $settings
        Processes = @(Get-Process -Name 'Tischtennis-Turnier' -ErrorAction SilentlyContinue | Select-Object Id,Path,SessionId)
      } | ConvertTo-Json -Depth 4 -Compress`,
  ], { encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 16384 });
  if (result.error || result.status !== 0) {
    return `Uninstall inspection failed: ${result.error?.message || result.stderr?.slice(-2000) || result.status}`;
  }
  return result.stdout?.trim().slice(-8000) || 'Uninstall inspection returned no output.';
}

async function reinstallInstalledApp() {
  const uninstallerNames = (await readdir(installDirectory))
    .filter((name) => /^uninstall.*\.exe$/i.test(name));
  if (uninstallerNames.length !== 1) {
    throw new Error(
      `Expected one Windows app uninstaller in ${installDirectory}, found ${uninstallerNames.length}.`,
    );
  }

  console.log(`Uninstalling the app from ${installDirectory} while preserving tournament data.`);
  console.log(`Windows registration before uninstall: ${describeInstalledAppUninstallState()}`);
  await uninstallInstalledFiles(uninstallerNames[0]);
  const uninstallDeadline = Date.now() + 30_000;
  while (Date.now() < uninstallDeadline) {
    try {
      await stat(executablePath);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    await delay(250);
  }
  try {
    await stat(executablePath);
    throw new Error(`The Windows app executable remained after uninstalling. Windows uninstall state: ${describeInstalledAppUninstallState()}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  try {
    await stat(alternateInstallDirectory);
    throw new Error(
      `The alternate Windows install directory already exists: ${alternateInstallDirectory}.`,
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  console.log(`Reinstalling the app into the different folder ${alternateInstallDirectory}.`);
  runInstaller(
    installerPath,
    ['/S', `/D=${alternateInstallDirectory}`],
    'The Windows app installer failed during reinstall',
  );
  executablePath = join(alternateInstallDirectory, basename(executablePath));
  await stat(executablePath);
}

async function updateInstalledAppInPlace() {
  console.log(`Installing the current setup over the existing app in ${installDirectory}.`);
  runInstaller(
    installerPath,
    ['/S', `/D=${installDirectory}`],
    'The Windows app installer failed while updating the existing installation',
  );
  await stat(executablePath);
  const guidancePath = join(installDirectory, 'ANLEITUNG.txt');
  let guidance;
  try {
    guidance = await readFile(guidancePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('Updating the older Windows installation removed ANLEITUNG.txt.');
    }
    throw error;
  }
  const requiredRecoveryInstructions = [
    'Prüfe in der neuen Version, ob deine Turnierdaten vorhanden sind.',
    'Erst wenn alles funktioniert, kannst du den alten App-Ordner löschen.',
    'bleibt die bisherige App verfügbar.',
  ];
  if (
    !guidance.trim() ||
    guidance.includes('\uFFFD') ||
    guidance.includes('\0') ||
    requiredRecoveryInstructions.some((instruction) => !guidance.includes(instruction))
  ) {
    throw new Error(
      'The updated Windows installation has empty, unreadable, or incomplete recovery instructions in ANLEITUNG.txt.',
    );
  }
  console.log('The updated Windows installation retains readable ANLEITUNG.txt with the current recovery steps.');
}

async function rejectInterruptedInstalledAppUpdate() {
  await stat(executablePath);
  const previousExecutableHash = await sha256File(executablePath);
  const interruptedInstallerDirectory = await mkdtemp(join(tmpdir(), 'tt-turnier-interrupted-installer-'));
  const interruptedInstallerPath = join(interruptedInstallerDirectory, basename(installerPath));
  try {
    await copyFile(installerPath, interruptedInstallerPath);
    const installerSize = (await stat(interruptedInstallerPath)).size;
    if (installerSize < 1024) {
      throw new Error(`The Windows installer is unexpectedly small (${installerSize} bytes).`);
    }

    // Keep the Windows executable header but remove part of the packaged setup,
    // so the update is rejected without modifying the real release installer.
    await truncate(interruptedInstallerPath, Math.floor(installerSize * 0.75));
    console.log(`Attempting to update the existing installation with an incomplete copy of ${basename(installerPath)}.`);
    const result = spawnSync(
      interruptedInstallerPath,
      ['/S', `/D=${installDirectory}`],
      { encoding: 'utf8', stdio: 'pipe', timeout: 120_000, windowsHide: true },
    );
    if (result.error?.code === 'ETIMEDOUT') {
      throw new Error('The rejected Windows installer did not exit within 120 seconds.');
    }
    if (result.status === 0) {
      throw new Error('The incomplete Windows installer unexpectedly completed an update.');
    }
    if (result.status === null && !result.error && !result.signal) {
      throw new Error('The incomplete Windows installer did not report why the update was rejected.');
    }
    console.log(
      `The incomplete Windows installer was rejected${result.status === null ? ` (${result.error?.message || result.signal})` : ` with exit code ${result.status}`}.`,
    );
    return previousExecutableHash;
  } finally {
    await rm(interruptedInstallerDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function simulateInterruptedZipExtraction() {
  const oldAppDirectory = dirname(resolve(executablePath));
  const updatedAppDirectory = dirname(resolve(updatedZipExecutablePath));
  if (oldAppDirectory.toLowerCase() === updatedAppDirectory.toLowerCase()) {
    throw new Error('The old and updated ZIP builds must be extracted into different folders.');
  }

  await stat(executablePath);
  await stat(updatedZipExecutablePath);
  const interruptedDirectory = await mkdtemp(join(tmpdir(), 'tt-turnier-incomplete-zip-update-'));
  await writeFile(join(interruptedDirectory, 'partial-extraction.txt'), 'incomplete ZIP extraction');
  console.log(
    `Simulated an interrupted extraction in ${interruptedDirectory}; the old app remains in ${oldAppDirectory}.`,
  );
  return interruptedDirectory;
}

async function snapshotZipAppDirectory(appDirectory) {
  const entries = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name);
      const relativePath = entryPath.slice(appDirectory.length + 1);
      if (entry.isDirectory()) {
        entries.push({ path: relativePath, type: 'directory' });
        await visit(entryPath);
      } else {
        const entryStat = await stat(entryPath);
        entries.push({
          path: relativePath,
          type: entry.isSymbolicLink() ? 'symlink' : 'file',
          size: entryStat.size,
          mtimeMs: entryStat.mtimeMs,
        });
      }
    }
  }
  await visit(appDirectory);
  return entries.sort((first, second) => first.path.localeCompare(second.path));
}

async function verifyOldZipAppFallback(oldAppDirectory, originalSnapshot) {
  const currentSnapshot = await snapshotZipAppDirectory(oldAppDirectory);
  if (JSON.stringify(currentSnapshot) !== JSON.stringify(originalSnapshot)) {
    throw new Error(`The previous ZIP app changed during the update: ${oldAppDirectory}`);
  }
}

async function simulateInterruptedUnicodeZipFileReplacement(expectedPreviousVersion) {
  const previousExecutableHash = await sha256File(executablePath);
  const previousVersion = await readPackagedAppVersion(executablePath);
  if (previousVersion !== expectedPreviousVersion) {
    throw new Error(
      `The Unicode-folder ZIP recovery expected the older app version ${expectedPreviousVersion}, but found ${previousVersion}.`,
    );
  }
  const backupDirectory = await mkdtemp(join(tmpdir(), 'tt-turnier-interrupted-unicode-zip-replacement-'));
  const backupExecutablePath = join(backupDirectory, basename(executablePath));
  let backupReady = false;

  try {
    await copyFile(executablePath, backupExecutablePath);
    backupReady = true;
    const updatedExecutableSize = (await stat(updatedZipExecutablePath)).size;
    if (updatedExecutableSize < 8_192) {
      throw new Error(`The replacement ZIP executable is unexpectedly small (${updatedExecutableSize} bytes).`);
    }

    // Replace the old executable, then stop the simulated write before the
    // replacement is complete. The old executable backup is the recovery path.
    await copyFile(updatedZipExecutablePath, executablePath);
    await truncate(executablePath, Math.floor(updatedExecutableSize / 2));
    const failedLaunch = spawnSync(
      executablePath,
      [
        '--headless',
        '--disable-gpu',
        '--enable-logging=stderr',
        `--remote-debugging-port=${debuggingPort}`,
        '--no-first-run',
      ],
      { encoding: 'utf8', stdio: 'pipe', timeout: 15_000, windowsHide: true },
    );
    if (failedLaunch.error?.code === 'ETIMEDOUT') {
      throw new Error('The deliberately incomplete ZIP executable did not fail to launch promptly.');
    }
    if (!failedLaunch.error && failedLaunch.status === 0) {
      throw new Error('The deliberately incomplete ZIP executable unexpectedly launched successfully.');
    }
    if (!failedLaunch.error && failedLaunch.status === null && !failedLaunch.signal) {
      throw new Error('The incomplete ZIP executable did not report why it failed to launch.');
    }
    console.log('The interrupted Unicode-folder executable replacement failed to launch as expected.');
  } finally {
    if (backupReady) await copyFile(backupExecutablePath, executablePath);
    await rm(backupDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  if ((await sha256File(executablePath)) !== previousExecutableHash) {
    throw new Error('The prior ZIP executable did not match its recovery copy after the interrupted replacement.');
  }
  const restoredVersion = await readPackagedAppVersion(executablePath);
  if (restoredVersion !== previousVersion) {
    throw new Error(
      `The prior ZIP executable recovery expected version ${previousVersion}, but restored ${restoredVersion}.`,
    );
  }

  appProcess = launchApp();
  appPage = await waitForAppPage(appProcess);
  await verifyRunningAppVersion(appPage.webSocketDebuggerUrl, previousVersion, 'the recovered Unicode-folder ZIP');
  await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
  await verifyUnicodeZipUpdateWorkspaces(appPage.webSocketDebuggerUrl);
  console.log('The recovered older ZIP app launched with both saved tournament workspaces intact.');
  await stopApp(appProcess, appPage.webSocketDebuggerUrl);
  appProcess = undefined;
}

async function verifyRunningAppVersion(webSocketUrl, expectedVersion, archiveName) {
  if (!expectedVersion || !archiveName) return;
  let packagedVersion;
  try {
    packagedVersion = await readPackagedAppVersion(executablePath);
  } catch (error) {
    throw new Error(
      `ZIP archive ${archiveName} expected version ${expectedVersion}, but its packaged version could not be read: ${error.message}`,
      { cause: error },
    );
  }
  if (packagedVersion !== expectedVersion) {
    throw new Error(
      `ZIP archive ${archiveName} expected version ${expectedVersion}, but its packaged metadata reports ${packagedVersion}.`,
    );
  }
  console.log(`ZIP archive ${archiveName} contains packaged app version ${packagedVersion}.`);

  const actualVersion = await evaluatePage(
    webSocketUrl,
    'window.ttTurnierDesktop?.getAppVersion?.() ?? null',
  );
  if (actualVersion !== expectedVersion) {
    throw new Error(
      `ZIP archive ${archiveName} expected version ${expectedVersion}, but the running app reports ${actualVersion ?? 'unavailable'}.`,
    );
  }
  console.log(`ZIP archive ${archiveName} launched and reported expected version ${expectedVersion}.`);
}

async function readPackagedAppVersion(appExecutablePath) {
  const archivePath = join(dirname(appExecutablePath), 'resources', 'app.asar');
  const archive = await open(archivePath, 'r');
  try {
    const sizeHeader = Buffer.alloc(8);
    const sizeHeaderRead = await archive.read(sizeHeader, 0, sizeHeader.length, 0);
    if (sizeHeaderRead.bytesRead !== sizeHeader.length) {
      throw new Error('The ASAR header-size record is incomplete.');
    }
    const headerPickleSize = sizeHeader.readUInt32LE(4);
    if (headerPickleSize < 8 || headerPickleSize > 64 * 1024 * 1024) {
      throw new Error(`The ASAR header size is invalid: ${headerPickleSize}.`);
    }

    const headerPickle = Buffer.alloc(headerPickleSize);
    const headerRead = await archive.read(headerPickle, 0, headerPickle.length, 8);
    if (headerRead.bytesRead !== headerPickle.length) {
      throw new Error('The packaged app metadata header is incomplete.');
    }
    const headerPayloadSize = headerPickle.readUInt32LE(0);
    const headerStringSize = headerPickle.readUInt32LE(4);
    if (
      headerPayloadSize < 4 ||
      headerStringSize > headerPayloadSize - 4 ||
      headerStringSize > headerPickle.length - 8
    ) {
      throw new Error('The packaged app metadata header has invalid lengths.');
    }
    const header = JSON.parse(headerPickle.subarray(8, 8 + headerStringSize).toString('utf8'));
    const packageEntry = header.files?.['package.json'];
    const packageSize = packageEntry?.size;
    const packageOffset = packageEntry?.offset;
    if (
      !Number.isSafeInteger(packageSize) ||
      packageSize < 2 ||
      typeof packageOffset !== 'string' ||
      !/^\d+$/u.test(packageOffset)
    ) {
      throw new Error('The packaged app does not contain a readable root package.json.');
    }

    const packageContents = Buffer.alloc(packageSize);
    const packageRead = await archive.read(
      packageContents,
      0,
      packageContents.length,
      8 + headerPickleSize + Number(packageOffset),
    );
    if (packageRead.bytesRead !== packageContents.length) {
      throw new Error('The packaged app version metadata is incomplete.');
    }
    const packageMetadata = JSON.parse(packageContents.toString('utf8'));
    if (typeof packageMetadata.version !== 'string' || !packageMetadata.version) {
      throw new Error('The packaged app version is missing.');
    }
    return packageMetadata.version;
  } finally {
    await archive.close();
  }
}

async function verifyFailedZipReplacementRecovery() {
  const replacementArguments = [
    '--headless',
    '--disable-gpu',
    '--enable-logging=stderr',
    `--remote-debugging-port=${debuggingPort}`,
    '--no-first-run',
  ];
  const failedLaunch = spawnSync(executablePath, replacementArguments, {
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 15_000,
    windowsHide: true,
  });
  if (failedLaunch.error?.code === 'ETIMEDOUT') {
    throw new Error(`The invalid replacement ZIP executable did not fail to launch promptly: ${executablePath}.`);
  }
  if (!failedLaunch.error && failedLaunch.status === 0) {
    throw new Error(`The deliberately invalid replacement ZIP unexpectedly launched: ${expectedArchiveName}.`);
  }
  if (!failedLaunch.error && failedLaunch.status === null && !failedLaunch.signal) {
    throw new Error(`The invalid replacement ZIP did not report why it failed to launch: ${expectedArchiveName}.`);
  }
  console.log(
    `The replacement ZIP ${expectedArchiveName} failed to launch as intended; restoring the prior app files in ${dirname(executablePath)}.`,
  );

  const appDirectory = dirname(executablePath);
  await rm(appDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  await mkdir(appDirectory, { recursive: true });
  await cp(failedReplacementBackupDirectory, appDirectory, { recursive: true, force: true });
  await stat(executablePath);

  appProcess = launchApp();
  appPage = await waitForAppPage(appProcess);
  await verifyRunningAppVersion(appPage.webSocketDebuggerUrl, expectedZipVersion, expectedArchiveName);
  recoveryTournamentName ??= savedTournamentName;
  await setRecoveryTargetByName(appPage.webSocketDebuggerUrl);
  await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
  console.log(
    `The prior app was restored after ${expectedArchiveName} failed to launch; the saved tournament, schedule, and completed result reopened.`,
  );
  await stopApp(appProcess, appPage.webSocketDebuggerUrl);
  appProcess = undefined;
}

async function fillInput(webSocketUrl, selector, value) {
  await waitForPageValue(
    webSocketUrl,
    `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
    true,
    `The installed app did not display the input ${selector}`,
  );
  const expression = `(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) throw new Error('Missing smoke-test input: ' + ${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input.value;
  })()`;
  const actualValue = await evaluatePage(webSocketUrl, expression);
  if (actualValue !== value) {
    throw new Error(`Could not enter the smoke-test value in ${selector}.`);
  }
}

async function verifyInitialOverview(webSocketUrl) {
  const deadline = Date.now() + 15_000;
  let screen;
  while (Date.now() < deadline) {
    screen = await evaluatePage(
      webSocketUrl,
      `({
        ready: document.readyState,
        navigation: Boolean(document.querySelector('#main-navigation')),
        storageError: document.querySelector('[data-testid="desktop-storage-error"]')?.textContent || null,
        overview: document.querySelector('main .page-heading .eyebrow')?.textContent.trim() === 'Turnierübersicht'
          && Boolean(document.querySelector('main [data-testid="button-edit-tournament"]'))
      })`,
    );
    if (screen.storageError) throw new Error(`Desktop storage initialization failed: ${screen.storageError}`);
    if (screen.ready === 'complete' && screen.navigation && screen.overview) return;
    await delay(250);
  }
  throw new Error(
    `The installed app did not reach the overview screen within 15 seconds: ${JSON.stringify(screen)}`,
  );
}

async function verifyDesktopStorageError(webSocketUrl) {
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const alert = document.querySelector('[data-testid="desktop-storage-error"]');
      return Boolean(alert
        && alert.querySelector('h1')?.textContent.trim() === 'Gespeicherte Turnierdaten können nicht gelesen werden'
        && alert.textContent.includes('Gespeicherte Daten wurden nicht ersetzt.')
        && !document.querySelector('main .page-heading .eyebrow'));
    })()`,
    true,
    'The installed app did not show a blocking error for its damaged saved tournament data',
  );
}

async function verifyDesktopStorageWriteError(webSocketUrl) {
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const alert = document.querySelector('[data-testid="desktop-storage-error"]');
      const heading = alert?.querySelector('h1')?.textContent.trim();
      return Boolean(alert
        && heading === 'Änderung nicht gespeichert'
        && alert.textContent.includes('Die Änderung konnte nicht dauerhaft gespeichert werden.')
        && alert.textContent.includes('Speicherplatz und Schreibrechte')
        && !alert.textContent.includes('erfolgreich gespeichert'));
    })()`,
    true,
    'The ZIP app did not clearly report the failed profile-storage write',
  );
}

async function prepareProfileStorageWriteFailure() {
  const storageDirectory = process.env.APPDATA;
  if (!storageDirectory || !win32.isAbsolute(storageDirectory)) {
    throw new Error('The ZIP write-failure check could not resolve the standard user’s roaming app-data folder.');
  }
  profileStoragePath = join(storageDirectory, 'Tischtennis-Turnier', 'tournament-storage.json');
  const backupPath = `${profileStoragePath}.smoke-backup-${process.pid}`;
  profileStorageBeforeFailure = await readFile(profileStoragePath, 'utf8');
  await rename(profileStoragePath, backupPath);
  profileStorageBackupPath = backupPath;
  await mkdir(profileStoragePath);
}

async function restoreProfileStorageAfterWriteFailure() {
  if (!profileStorageBackupPath) return;
  await rm(profileStoragePath, { recursive: true, force: true });
  await rename(profileStorageBackupPath, profileStoragePath);
  profileStorageBackupPath = undefined;
  profileStoragePath = undefined;
  profileStorageBeforeFailure = undefined;
}

async function verifyReleaseNotesLink(webSocketUrl) {
  if (process.env.TT_TURNIER_RELEASE_BUILD !== 'true') {
    console.log('Skipping the release notes link check for a non-release build.');
    return;
  }

  const repository = process.env.GITHUB_REPOSITORY?.trim();
  if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('The Windows installer smoke test requires a valid GITHUB_REPOSITORY value.');
  }

  const expectedUrl = `https://github.com/${repository}/releases/latest`;
  const link = await evaluatePage(
    webSocketUrl,
    `(() => {
      const element = document.querySelector('[data-testid="link-release-notes"]');
      const retry = document.querySelector('[data-testid="button-check-desktop-update"]');
      return element && {
        href: element.href,
        target: element.target,
        rel: element.rel,
        hasRepeatCheck: Boolean(retry),
      };
    })()`,
  );
  if (
    link?.href !== expectedUrl ||
    link.target !== '_blank' ||
    !link.rel.split(/\\s+/).includes('noreferrer') ||
    !link.hasRepeatCheck
  ) {
    throw new Error(
      `The installed app did not expose the official release notes link for external browsing: ${JSON.stringify(link)}.`,
    );
  }
  console.log(`The installed app exposes ${expectedUrl} as an external release notes link.`);
}

async function prepareSmokeTournament(webSocketUrl) {
  const hasExistingTournament = await evaluatePage(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      return Boolean(saved && (saved.name || saved.players?.length || saved.pairs?.length || saved.matches?.length));
    })()`,
  );
  if (!hasExistingTournament) return;
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"button-new-tournament\"]')?.click()");
  await fillInput(webSocketUrl, '[data-testid="input-new-tournament-name"]', savedTournamentName);
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"button-create-tournament\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      return saved?.name === ${JSON.stringify(savedTournamentName)}
        && saved.players.length === 0 && saved.pairs.length === 0 && saved.matches.length === 0
        && Boolean(document.querySelector('[data-testid="button-add-first-pair"]'));
    })()`,
    true,
    'The installed app did not create an independent empty smoke tournament',
  );
  console.log('Created a separate smoke tournament without deleting the existing account data.');
}

async function createSmokeTournament(webSocketUrl) {
  await prepareSmokeTournament(webSocketUrl);
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"button-add-first-pair\"]')?.click()",
  );
  await fillInput(webSocketUrl, '[data-testid="input-pair-man"]', savedPlayerNames[0]);
  await fillInput(webSocketUrl, '[data-testid="input-pair-woman"]', savedPlayerNames[1]);
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"button-save-pair\"]')?.click()",
  );
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      return Boolean(saved?.players?.some((player) => player.name === ${JSON.stringify(savedPlayerNames[0])})
        && saved?.players?.some((player) => player.name === ${JSON.stringify(savedPlayerNames[1])}));
    })()`,
    true,
    'The installed app did not save the registered players',
  );

  for (let pairIndex = 1; pairIndex < savedPairs.length; pairIndex += 1) {
    await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-participants\"]')?.click()");
    await waitForPageValue(
      webSocketUrl,
      "Boolean(document.querySelector('[data-testid=\"button-add-pair\"]'))",
      true,
      'The installed app did not open the pair registration screen',
    );
    await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"button-add-pair\"]')?.click()",
    );
    await fillInput(webSocketUrl, '[data-testid="input-pair-man"]', savedPairs[pairIndex][0]);
    await fillInput(webSocketUrl, '[data-testid="input-pair-woman"]', savedPairs[pairIndex][1]);
    await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"button-save-pair\"]')?.click()",
    );
    await waitForPageValue(
      webSocketUrl,
      `(() => {
        const saved = ${activeTournamentExpression()};
        return saved?.pairs?.length === ${pairIndex + 1}
          && ${JSON.stringify(savedPairs.slice(0, pairIndex + 1).flat())}.every((name) => saved?.players?.some((player) => player.name === name));
      })()`,
      true,
      `The installed app did not save registered pair ${pairIndex + 1}`,
    );
  }

  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-groups\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    "Boolean(document.querySelector('[data-testid=\"button-generate-groups\"]'))",
    true,
    'The installed app did not open the group schedule screen',
  );
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"button-generate-groups\"]')?.click()",
  );
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      return Boolean(saved?.matches?.some((match) => match.stage === 'group' && match.round === 1 && !match.isBye));
    })()`,
    true,
    'The installed app did not save a generated group schedule',
  );
  const pendingMatch = await evaluatePage(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      const match = saved?.matches?.find((candidate) =>
        candidate.stage === 'group' && candidate.round === 1 && !candidate.isBye && candidate.status === 'pending');
      if (!match) return null;
      const names = new Map(saved.players.map((player) => [player.id, player.name]));
      return {
        id: match.id,
        side1: match.side1.map((id) => names.get(id)),
        side2: match.side2?.map((id) => names.get(id)) ?? null,
      };
    })()`,
  );
  if (!pendingMatch?.id || pendingMatch.side1.some((name) => !name) || pendingMatch.side2?.some((name) => !name)) {
    throw new Error(`The installed app did not create a playable first-round match: ${JSON.stringify(pendingMatch)}`);
  }
  await evaluatePage(
    webSocketUrl,
    `document.querySelector('[data-testid="button-score-${pendingMatch.id}"]')?.click()`,
  );
  await waitForPageValue(
    webSocketUrl,
    // Pairs are shown on two lines, so look for every player name on its own.
    `${JSON.stringify([...pendingMatch.side1, ...pendingMatch.side2])}.every((name) =>
      document.querySelector('[data-testid="score-match-teams"]')?.innerText.includes(name))`,
    true,
    'The installed app did not open the selected scheduled match',
  );
  await fillInput(webSocketUrl, '[data-testid="input-score-set-1"]', '11:7');
  await fillInput(webSocketUrl, '[data-testid="input-score-set-2"]', '11:8');
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"button-save-score\"]')?.click()",
  );
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      const match = saved?.matches?.find((candidate) => candidate.id === ${JSON.stringify(pendingMatch.id)});
      return match?.status === 'completed'
        && match?.winnerSide === 1
        && JSON.stringify(match?.sets) === ${JSON.stringify(JSON.stringify(savedMatchSets))};
    })()`,
    true,
    'The installed app did not save the completed match result',
  );
  savedMatchSnapshot = await evaluatePage(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      const match = saved?.matches?.find((candidate) => candidate.id === ${JSON.stringify(pendingMatch.id)});
      return match && {
        id: match.id,
        stage: match.stage,
        round: match.round,
        groupId: match.groupId,
        side1: match.side1,
        side2: match.side2,
        status: match.status,
        sets: match.sets,
        winnerSide: match.winnerSide,
      };
    })()`,
  );
  savedPendingMatchSnapshot = await evaluatePage(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      const match = saved?.matches?.find((candidate) =>
        candidate.stage === 'group' && !candidate.isBye && candidate.status === 'pending');
      if (!match) return null;
      const names = new Map(saved.players.map((player) => [player.id, player.name]));
      return {
        id: match.id,
        status: match.status,
        sets: match.sets,
        winnerSide: match.winnerSide,
        side1: match.side1.map((id) => names.get(id)),
        side2: match.side2?.map((id) => names.get(id)) ?? null,
      };
    })()`,
  );
  savedMatchesSnapshot = await evaluatePage(
    webSocketUrl,
    `${activeTournamentExpression()}?.matches || null`,
  );
  if (!savedMatchSnapshot || !Array.isArray(savedMatchesSnapshot)) {
    throw new Error('The installed app did not retain the saved schedule and match result.');
  }

  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"link-settings\"]')?.click()",
  );
  await waitForPageValue(
    webSocketUrl,
    "Boolean(document.querySelector('[data-testid=\"input-tournament-name\"]'))",
    true,
    'The installed app did not open tournament settings',
  );
  await verifyReleaseNotesLink(webSocketUrl);
  await fillInput(
    webSocketUrl,
    '[data-testid="input-tournament-name"]',
    savedTournamentName,
  );
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"button-save-settings\"]')?.click()",
  );
  await waitForPageValue(
    webSocketUrl,
    `${activeTournamentExpression()}?.name === ${JSON.stringify(savedTournamentName)}`,
    true,
    'The installed app did not save the tournament name',
  );
}

async function createUnicodeZipSecondaryWorkspace(webSocketUrl) {
  const primaryWorkspaceId = await evaluatePage(
    webSocketUrl,
    "JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1') || 'null')?.activeId || null",
  );
  if (!primaryWorkspaceId) {
    throw new Error('The Unicode ZIP update smoke test could not identify its primary tournament workspace.');
  }

  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"button-new-tournament\"]')?.click()");
  await fillInput(webSocketUrl, '[data-testid="input-new-tournament-name"]', unicodeZipSecondaryTournamentName);
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"button-create-tournament\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `${activeTournamentExpression()}?.name === ${JSON.stringify(unicodeZipSecondaryTournamentName)}`,
    true,
    'The Unicode ZIP update smoke test did not create its second tournament workspace',
  );
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-participants\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `location.pathname === '/participants'`,
    true,
    'The Unicode ZIP update smoke test did not open the second workspace roster',
  );
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"button-add-empty-pair\"]')?.click()");
  await evaluatePage(
    webSocketUrl,
    `(() => {
      const textarea = document.querySelector('[data-testid="input-pair-list"]');
      if (!textarea) throw new Error('The Unicode ZIP update smoke test could not find its pair-list field.');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(textarea, '');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      textarea.dispatchEvent(new Event('change', { bubbles: true }));
      return textarea.value;
    })()`,
  );
  await fillInput(webSocketUrl, '[data-testid="input-pair-man"]', unicodeZipSecondaryPlayerNames[0]);
  await fillInput(webSocketUrl, '[data-testid="input-pair-woman"]', unicodeZipSecondaryPlayerNames[1]);
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"button-save-pair\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `${activeTournamentExpression()}?.pairs?.length === 1`,
    true,
    'The Unicode ZIP update smoke test did not save data in its second workspace',
  );

  await selectTournamentWorkspace(webSocketUrl, primaryWorkspaceId, savedTournamentName);
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1') || 'null');
      return index?.activeId === ${JSON.stringify(primaryWorkspaceId)}
        && index.workspaces?.length === 2
        && index.workspaces.some((workspace) => workspace.name === ${JSON.stringify(savedTournamentName)})
        && index.workspaces.some((workspace) => workspace.name === ${JSON.stringify(unicodeZipSecondaryTournamentName)});
    })()`,
    true,
    'The Unicode ZIP update smoke test did not persist both tournament workspace names',
  );
  zipUpdateWorkspaceSnapshot = await snapshotZipUpdateWorkspaces(webSocketUrl);
  if (
    zipUpdateWorkspaceSnapshot.workspaces.length !== 2 ||
    zipUpdateWorkspaceSnapshot.activeId !== primaryWorkspaceId ||
    !zipUpdateWorkspaceSnapshot.workspaces.some(
      (workspace) =>
        workspace.name === unicodeZipSecondaryTournamentName &&
        workspace.tournamentName === unicodeZipSecondaryTournamentName &&
        workspace.playerNames.length === unicodeZipSecondaryPlayerNames.length &&
        workspace.pairCount === 1,
    )
  ) {
    throw new Error(
      `The Unicode ZIP update fixture did not save two populated workspaces: ${JSON.stringify(zipUpdateWorkspaceSnapshot)}.`,
    );
  }
  console.log('Saved two independent tournament workspaces before replacing the older Unicode-folder ZIP app.');
}

async function selectTournamentWorkspace(webSocketUrl, workspaceId, tournamentName) {
  await evaluatePage(
    webSocketUrl,
    `(() => {
      const select = document.querySelector('[data-testid="select-active-tournament"]');
      if (!select || !Array.from(select.options).some((option) => option.value === ${JSON.stringify(workspaceId)})) {
        throw new Error('The saved tournament workspace is missing from the selector.');
      }
      select.value = ${JSON.stringify(workspaceId)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  await waitForPageValue(
    webSocketUrl,
    `${activeTournamentExpression()}?.name === ${JSON.stringify(tournamentName)}`,
    true,
    `The app could not reopen tournament workspace ${tournamentName}`,
  );
}

async function selectTournamentWorkspaceByName(webSocketUrl, tournamentName) {
  const workspaceId = await evaluatePage(
    webSocketUrl,
    `(() => {
      const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1') || 'null');
      return index?.workspaces?.find((workspace) => workspace.name === ${JSON.stringify(tournamentName)})?.id || null;
    })()`,
  );
  if (!workspaceId) {
    throw new Error(`The saved tournament workspace ${tournamentName} was missing after the Windows profile restarted.`);
  }
  await selectTournamentWorkspace(webSocketUrl, workspaceId, tournamentName);
}

async function snapshotZipUpdateWorkspaces(webSocketUrl) {
  return evaluatePage(
    webSocketUrl,
    `(() => {
      const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1') || 'null');
      if (!index || !Array.isArray(index.workspaces)) return null;
      return {
        activeId: index.activeId,
        workspaces: index.workspaces.map(({ id, name }) => {
          const tournament = JSON.parse(localStorage.getItem('tt-turnier-tournament-v1-' + encodeURIComponent(id)) || 'null');
          return {
            id,
            name,
            tournamentName: tournament?.name || null,
            playerNames: (tournament?.players || []).map((player) => player.name),
            pairCount: tournament?.pairs?.length || 0,
            groupNames: (tournament?.groups || []).map((group) => group.name),
            matches: (tournament?.matches || []).map((match) => ({
              id: match.id,
              stage: match.stage,
              status: match.status,
              sets: match.sets,
              winnerSide: match.winnerSide,
            })),
          };
        }),
      };
    })()`,
  );
}

async function verifyUnicodeZipUpdateWorkspaces(webSocketUrl) {
  if (!zipUpdateWorkspaceSnapshot) {
    throw new Error('The Unicode ZIP update smoke test has no saved two-workspace fixture to verify.');
  }
  const currentSnapshot = await snapshotZipUpdateWorkspaces(webSocketUrl);
  if (
    currentSnapshot?.activeId !== zipUpdateWorkspaceSnapshot.activeId ||
    JSON.stringify(currentSnapshot?.workspaces) !== JSON.stringify(zipUpdateWorkspaceSnapshot.workspaces)
  ) {
    throw new Error(
      `A saved Unicode-folder tournament workspace, active selection, or its data changed during ZIP replacement: expected ${JSON.stringify(zipUpdateWorkspaceSnapshot)}, received ${JSON.stringify(currentSnapshot)}.`,
    );
  }

  for (const workspace of zipUpdateWorkspaceSnapshot.workspaces) {
    await selectTournamentWorkspace(webSocketUrl, workspace.id, workspace.tournamentName);
    await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-participants\"]')?.click()");
    await waitForPageValue(
      webSocketUrl,
      `document.body.innerText.includes(${JSON.stringify(workspace.tournamentName)})
        && ${JSON.stringify(workspace.playerNames)}.every((name) => document.body.innerText.includes(name))`,
      true,
      `The reopened app did not display saved players for ${workspace.tournamentName}`,
    );
  }

  const activeWorkspace = zipUpdateWorkspaceSnapshot.workspaces.find(
    (workspace) => workspace.id === zipUpdateWorkspaceSnapshot.activeId,
  );
  await selectTournamentWorkspace(
    webSocketUrl,
    zipUpdateWorkspaceSnapshot.activeId,
    activeWorkspace.tournamentName,
  );
  console.log('Both Unicode-folder tournament workspaces and their saved data reopened successfully.');
}

async function createRecoveryCopyThroughImport(
  webSocketUrl,
  { sameName = false, distinctTournamentData = recoveryUpdateSmoke } = {},
) {
  recoveryTournamentName = savedTournamentName;
  const currentTournament = await evaluatePage(
    webSocketUrl,
    activeTournamentExpression(),
  );
  if (!currentTournament || currentTournament.name !== recoveryTournamentName) {
    throw new Error('Could not read the saved tournament before testing recovery-copy persistence.');
  }
  recoveryTournamentSnapshot = JSON.stringify(currentTournament);

  const replacementTournamentName = `${recoveryTournamentName} replacement`;
  const distinctSets = currentTournament.matches?.some((match) =>
    match.stage === 'group' &&
    match.status === 'completed' &&
    JSON.stringify(match.sets) === JSON.stringify([{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }]),
  )
    ? [{ p1: 11, p2: 4 }, { p1: 11, p2: 9 }]
    : [{ p1: 11, p2: 5 }, { p1: 11, p2: 6 }];
  const distinctMatches = distinctTournamentData
    ? currentTournament.matches.map((match) => ({
        ...match,
        round: match.round + 1,
        sets: match.stage === 'group' && match.status === 'completed'
          ? distinctSets
          : match.sets,
      }))
    : currentTournament.matches;
  const importedTournament = {
    ...currentTournament,
    name: sameName ? currentTournament.name : replacementTournamentName,
    ...(sameName ? { venue: `${currentTournament.venue || ''} recovery version` } : {}),
    ...(distinctTournamentData ? {
      groupRounds: Math.max(
        currentTournament.groupRounds || 1,
        ...distinctMatches.map((match) => match.round),
      ),
      players: currentTournament.players.map((player) => ({
        ...player,
        name: `Recovery version ${player.name}`,
      })),
      matches: distinctMatches,
    } : {}),
  };
  const importedPlayerSnapshot = JSON.stringify(
    importedTournament.players.map(({ id, name }) => ({ id, name })),
  );
  const importCompletionExpression = distinctTournamentData
    ? `(() => {
        const imported = ${activeTournamentExpression()};
        return imported?.name === ${JSON.stringify(importedTournament.name)}
          && JSON.stringify(imported?.players?.map(({ id, name }) => ({ id, name }))) === ${JSON.stringify(importedPlayerSnapshot)};
      })()`
    : `${activeTournamentExpression()}?.name === ${JSON.stringify(importedTournament.name)}`;
  const backupPath = join(
    await mkdtemp(join(tmpdir(), 'tt-turnier-recovery-smoke-')),
    'replacement-tournament.json',
  );
  await writeFile(
    backupPath,
    JSON.stringify({
      format: 'tt-turnier-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      tournament: importedTournament,
    }),
    'utf8',
  );

  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-settings\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    "Boolean(document.querySelector('[data-testid=\"button-import-backup\"]'))",
    true,
    'The settings screen did not open before testing recovery-copy persistence',
  );

  const documentResult = await sendDevtoolsCommand(webSocketUrl, 'DOM.getDocument');
  const inputResult = await sendDevtoolsCommand(webSocketUrl, 'DOM.querySelector', {
    nodeId: documentResult.root.nodeId,
    selector: 'input[accept=".json,application/json"]',
  });
  if (!inputResult.nodeId) {
    throw new Error('The backup file input was missing while testing recovery-copy persistence.');
  }
  await sendDevtoolsCommand(webSocketUrl, 'DOM.setFileInputFiles', {
    files: [backupPath],
    nodeId: inputResult.nodeId,
  });
  await waitForPageValue(
    webSocketUrl,
    "Boolean(document.querySelector('[data-testid=\"button-confirm-backup-import\"]'))",
    true,
    'The replacement backup did not open for confirmation',
  );
  await evaluatePage(
    webSocketUrl,
    `(() => {
      window.confirm = () => true;
      document.querySelector('[data-testid="button-confirm-backup-import"]')?.click();
      return true;
    })()`,
  );
  await waitForPageValue(
    webSocketUrl,
    importCompletionExpression,
    true,
    distinctTournamentData
      ? 'The replacement backup did not save its distinct players for the recovery-copy check'
      : 'The replacement backup was not imported for the recovery-copy check',
  );

  const importedState = distinctTournamentData
    ? await evaluatePage(webSocketUrl, activeTournamentExpression())
    : undefined;
  if (
    distinctTournamentData &&
    (
      JSON.stringify(importedState?.players?.map(({ id, name }) => ({ id, name }))) !==
        JSON.stringify(importedTournament.players.map(({ id, name }) => ({ id, name }))) ||
      JSON.stringify(snapshotBackupSchedule(importedState)) !==
        JSON.stringify(snapshotBackupSchedule(importedTournament))
    )
  ) {
    throw new Error('The update recovery fixture did not retain its distinct players, schedule, and match result.');
  }

  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const stored = JSON.parse(localStorage.getItem('tt-turnier-recovery-v1') || 'null');
      return Array.isArray(stored) && stored.some((copy) => {
        try {
          return JSON.stringify(JSON.parse(copy.raw)?.tournament) === ${JSON.stringify(recoveryTournamentSnapshot)};
        } catch {
          return false;
        }
      });
    })()`,
    true,
    'Replacing a tournament did not save its recovery copy',
  );
  savedTournamentName = importedTournament.name;
  if (distinctTournamentData) updateSavedTournamentExpectation(importedState);
  await verifyRecoveryCopy(webSocketUrl);
  console.log('The app saved a recovery copy before replacing the tournament.');
}

async function preparePreUpdateBackupFixture(webSocketUrl) {
  const fixture = await evaluatePage(
    webSocketUrl,
    `(() => {
      const index = JSON.parse(localStorage.getItem('tt-turnier-workspaces-v1') || 'null');
      const key = index?.activeId
        ? 'tt-turnier-tournament-v1-' + encodeURIComponent(index.activeId)
        : 'tt-turnier-state-v2';
      const tournament = JSON.parse(localStorage.getItem(key) || 'null');
      const group = tournament?.groups?.[0];
      const groupMatch = tournament?.matches?.find((match) =>
        match.stage === 'group' && match.status === 'completed' && !match.isBye && match.side2);
      if (!tournament || !group || !groupMatch || tournament.players?.length !== ${JSON.stringify(savedPlayerNames.length)}) {
        return null;
      }

      const menId = 'windows-smoke-knockout-men';
      const womenId = 'windows-smoke-knockout-women';
      const pairId = 'windows-smoke-knockout-pair';
      const tieBreakMenId = 'windows-smoke-tiebreak-men';
      const tieBreakWomenId = 'windows-smoke-tiebreak-women';
      const tieBreakPairId = 'windows-smoke-tiebreak-pair';
      const addedIds = [
        menId, womenId, pairId, tieBreakMenId, tieBreakWomenId, tieBreakPairId,
        'windows-smoke-group-1', 'windows-smoke-group-2', 'windows-smoke-group-3', 'windows-smoke-group-4',
        'windows-smoke-knockout-match', 'windows-smoke-knockout-bye', 'windows-smoke-knockout-final',
      ];
      const existingIds = new Set([
        ...tournament.players.map((player) => player.id),
        ...(tournament.pairs || []).map((pair) => pair.id),
        ...(tournament.matches || []).map((match) => match.id),
      ]);
      if (addedIds.some((id) => existingIds.has(id))) return null;

      const menName = ${JSON.stringify(`${savedTournamentName} KO Herren`)};
      const womenName = ${JSON.stringify(`${savedTournamentName} KO Damen`)};
      const tieBreakMenName = 'Standings Tie-break Herren';
      const tieBreakWomenName = 'Standings Tie-break Damen';
      tournament.players.push(
        { id: menId, name: menName, category: 'men', groupId: group.id },
        { id: womenId, name: womenName, category: 'women', groupId: group.id },
        { id: tieBreakMenId, name: tieBreakMenName, category: 'men', groupId: group.id },
        { id: tieBreakWomenId, name: tieBreakWomenName, category: 'women', groupId: group.id },
      );
      tournament.pairs = [...(tournament.pairs || []), {
        id: pairId,
        menPlayerId: menId,
        womenPlayerId: womenId,
        groupId: group.id,
      }, {
        id: tieBreakPairId,
        menPlayerId: tieBreakMenId,
        womenPlayerId: tieBreakWomenId,
        groupId: group.id,
      }];
      const groupMatches = [
        {
          id: 'windows-smoke-group-1',
          stage: 'group',
          round: 1,
          groupId: group.id,
          side1: [...groupMatch.side1],
          side2: [...groupMatch.side2],
          status: 'completed',
          sets: [{ p1: 11, p2: 8 }, { p1: 11, p2: 8 }],
          winnerSide: 1,
          tableNumber: null,
        },
        {
          id: 'windows-smoke-group-2',
          stage: 'group',
          round: 2,
          groupId: group.id,
          side1: [...groupMatch.side2],
          side2: [menId, womenId],
          status: 'completed',
          sets: [{ p1: 11, p2: 1 }, { p1: 11, p2: 1 }],
          winnerSide: 1,
          tableNumber: null,
        },
        {
          id: 'windows-smoke-group-3',
          stage: 'group',
          round: 3,
          groupId: group.id,
          side1: [menId, womenId],
          side2: [tieBreakMenId, tieBreakWomenId],
          status: 'completed',
          sets: [{ p1: 11, p2: 5 }, { p1: 11, p2: 5 }],
          winnerSide: 1,
          tableNumber: null,
        },
        {
          id: 'windows-smoke-group-4',
          stage: 'group',
          round: 4,
          groupId: group.id,
          side1: [tieBreakMenId, tieBreakWomenId],
          side2: [...groupMatch.side1],
          status: 'completed',
          sets: [{ p1: 11, p2: 4 }, { p1: 11, p2: 4 }],
          winnerSide: 1,
          tableNumber: null,
        },
      ];
      tournament.matches = [
        ...(tournament.matches || []).filter((match) => match.stage !== 'group' && !addedIds.includes(match.id)),
        ...groupMatches,
        {
          id: 'windows-smoke-knockout-match',
          stage: 'knockout',
          round: 1,
          groupId: null,
          side1: [...groupMatch.side1],
          side2: [...groupMatch.side2],
          status: 'completed',
          sets: [{ p1: 11, p2: 7 }, { p1: 11, p2: 8 }],
          winnerSide: 1,
          tableNumber: null,
        },
        {
          id: 'windows-smoke-knockout-bye',
          stage: 'knockout',
          round: 1,
          groupId: null,
          side1: [menId, womenId],
          side2: null,
          status: 'completed',
          sets: [],
          winnerSide: 1,
          tableNumber: null,
          isBye: true,
        },
        {
          id: 'windows-smoke-knockout-final',
          stage: 'knockout',
          round: 2,
          groupId: null,
          side1: [...groupMatch.side1],
          side2: [menId, womenId],
          status: 'pending',
          sets: [],
          winnerSide: null,
          tableNumber: null,
        },
      ].map((match) => match.id === 'windows-smoke-knockout-final'
        ? {
          ...match,
          status: 'completed',
          sets: [{ p1: 7, p2: 11 }, { p1: 11, p2: 8 }, { p1: 8, p2: 11 }],
          winnerSide: 2,
        }
        : match);
      tournament.qualifiedIds = [...new Set([...groupMatch.side1, ...groupMatch.side2, menId, womenId])];
      tournament.phase = 'finished';
      tournament.groupRounds = 4;

      const namesById = new Map(tournament.players.map((player) => [player.id, player.name]));
      const sortNames = (ids) => ids.map((id) => namesById.get(id)).sort((a, b) => a.localeCompare(b, 'de'));
      const expectedStandings = [
        ...sortNames(groupMatch.side2),
        ...sortNames([tieBreakMenId, tieBreakWomenId]),
        ...sortNames(groupMatch.side1),
        ...sortNames([menId, womenId]),
      ];
      localStorage.setItem(key, JSON.stringify(tournament));
      return { groupId: group.id, expectedStandings };
    })()`,
  );
  if (!fixture) {
    throw new Error('Could not prepare the older-build backup with a completed group match and knockout rounds.');
  }

  await sendDevtoolsCommand(webSocketUrl, 'Page.reload', { ignoreCache: true });
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      return saved?.matches?.some((match) => match.id === 'windows-smoke-knockout-match')
        && saved?.matches?.some((match) => match.id === 'windows-smoke-knockout-bye' && match.isBye)
        && saved?.matches?.some((match) => match.id === 'windows-smoke-knockout-final'
          && match.round === 2 && match.status === 'completed'
          && match.winnerSide === 2 && match.sets.length === 3);
    })()`,
    true,
    'The older app did not reload the prepared knockout backup fixture',
  );
  return fixture;
}

async function readDisplayedGroupStandings(webSocketUrl, groupId) {
  await waitForPageValue(
    webSocketUrl,
    "Boolean(document.querySelector('[data-testid=\"link-groups\"]'))",
    true,
    'The app did not display the group navigation for the imported fixture',
  );
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-groups\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    "Boolean(document.querySelector('[data-testid=\"tab-standings\"]'))",
    true,
    'The app did not open the group standings screen',
  );
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"tab-standings\"]')?.click()");
  const cardSelector = `[data-testid=${JSON.stringify(`card-standings-${groupId}`)}]`;
  await waitForPageValue(
    webSocketUrl,
    `Boolean(document.querySelector(${JSON.stringify(cardSelector)}))`,
    true,
    `The app did not display standings for group ${groupId}`,
  );
  return evaluatePage(
    webSocketUrl,
    `Array.from(document.querySelectorAll(${JSON.stringify(`${cardSelector} tbody tr[data-testid^="standing-"]`)})).map((row) => ({
      rank: Number(row.querySelector('.rank')?.textContent),
      name: (row.querySelector('.strong')?.textContent || '').replace('↑', '').trim(),
    }))`,
  );
}

async function verifyDisplayedKnockoutFinal(webSocketUrl, expected) {
  const finalMatch = expected.matches
    .filter((match) => match.stage === 'knockout' && !match.isBye)
    .sort((a, b) => b.round - a.round)[0];
  if (!finalMatch || finalMatch.status !== 'completed' || finalMatch.winnerSide === null) {
    throw new Error('The older backup fixture does not contain a completed knockout final.');
  }
  const championNames = finalMatch.winnerSide === 1 ? finalMatch.side1 : finalMatch.side2;
  const runnerUpNames = finalMatch.winnerSide === 1 ? finalMatch.side2 : finalMatch.side1;
  const finalSelector = `[data-testid=${JSON.stringify(`bracket-match-${finalMatch.id}`)}]`;
  const expectedScore = finalMatch.sets.map((set) => `${set.p1}:${set.p2}`).join(' ');

  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-knockout\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `Boolean(document.querySelector(${JSON.stringify(finalSelector)}))`,
    true,
    'The updated app did not display the imported knockout final',
  );
  const finalText = await evaluatePage(
    webSocketUrl,
    `document.querySelector(${JSON.stringify(finalSelector)})?.innerText || ''`,
  );
  if (!finalText.includes(expectedScore)) {
    throw new Error(
      `The updated app did not display the imported knockout final score "${expectedScore}": ${finalText}.`,
    );
  }
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const text = document.querySelector('[data-testid="champion-card"]')?.innerText || '';
      return ${JSON.stringify(championNames)}.every((name) => text.includes(name))
        && !${JSON.stringify(runnerUpNames)}.some((name) => text.includes(name));
    })()`,
    true,
    'The updated app did not display the champion from the imported knockout final',
  );
}

async function createPreUpdateBackup(webSocketUrl) {
  const tournament = await evaluatePage(webSocketUrl, activeTournamentExpression());
  if (
    !tournament ||
    tournament.name !== savedTournamentName ||
    !savedPlayerNames.every((name) => tournament.players?.some((player) => player.name === name))
  ) {
    throw new Error('Could not verify the tournament and players before exporting the pre-update backup.');
  }

  const fixture = await preparePreUpdateBackupFixture(webSocketUrl);
  const preparedTournament = await evaluatePage(webSocketUrl, activeTournamentExpression());
  updateSavedTournamentExpectation(preparedTournament);
  const expected = {
    name: preparedTournament.name,
    playerNames: preparedTournament.players.map((player) => player.name),
    ...snapshotBackupSchedule(preparedTournament),
    groupStandings: {
      groupId: fixture.groupId,
      playerNames: fixture.expectedStandings,
    },
  };
  const oldBuildStandings = await readDisplayedGroupStandings(webSocketUrl, fixture.groupId);
  if (
    JSON.stringify(oldBuildStandings.map((standing) => standing.name)) !==
      JSON.stringify(expected.groupStandings.playerNames) ||
    oldBuildStandings.some((standing, index) => standing.rank !== index + 1)
  ) {
    throw new Error(
      `The older app did not calculate the expected tied standings from set and point differences: ${JSON.stringify(oldBuildStandings)}.`,
    );
  }

  const knockoutMatches = expected.matches.filter((match) => match.stage === 'knockout');
  const knockoutRounds = new Set(knockoutMatches.map((match) => match.round));
  if (
    knockoutRounds.size < 2 ||
    !knockoutMatches.some((match) =>
      match.status === 'completed' &&
      match.sets.length > 0 &&
      match.winnerSide !== null &&
      match.side1.every(Boolean) &&
      match.side2?.every(Boolean),
    ) ||
    !knockoutMatches.some((match) => match.isBye && match.side1.every(Boolean) && match.side2 === null)
  ) {
    throw new Error('The older app fixture is missing knockout rounds, a result, a bye, or linked players.');
  }
  const expectedFinal = expected.matches
    .filter((match) => match.stage === 'knockout' && !match.isBye)
    .sort((a, b) => b.round - a.round)[0];
  if (
    expectedFinal?.id !== 'windows-smoke-knockout-final' ||
    expectedFinal.status !== 'completed' ||
    expectedFinal.winnerSide !== 2 ||
    JSON.stringify(expectedFinal.sets) !== JSON.stringify([
      { p1: 7, p2: 11 }, { p1: 11, p2: 8 }, { p1: 8, p2: 11 },
    ])
  ) {
    throw new Error('The older app fixture did not export the completed knockout final score and champion.');
  }

  preUpdateBackupDirectory = await mkdtemp(join(tmpdir(), 'tt-turnier-pre-update-backup-'));
  await sendDevtoolsCommand(webSocketUrl, 'Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: preUpdateBackupDirectory,
  });
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"link-settings\"]')?.click()",
  );
  await waitForPageValue(
    webSocketUrl,
    "Boolean(document.querySelector('[data-testid=\"button-export-backup\"]'))",
    true,
    'The older app did not show its tournament backup export button',
  );
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"button-export-backup\"]')?.click()",
  );

  const deadline = Date.now() + 15_000;
  let backupFiles = [];
  while (Date.now() < deadline) {
    backupFiles = (await readdir(preUpdateBackupDirectory)).filter((name) => /\.json$/i.test(name));
    if (backupFiles.length) break;
    await delay(250);
  }
  if (backupFiles.length !== 1) {
    throw new Error(
      `The older app did not download exactly one tournament backup (found ${backupFiles.length}).`,
    );
  }

  const backupPath = join(preUpdateBackupDirectory, backupFiles[0]);
  let backup;
  try {
    backup = JSON.parse(await readFile(backupPath, 'utf8'));
  } catch (error) {
    throw new Error(`The older app's downloaded tournament backup could not be read: ${error.message}`);
  }
  if (
    backup?.format !== 'tt-turnier-backup' ||
    backup?.tournament?.name !== expected.name ||
    !expected.playerNames.every((name) =>
      backup.tournament.players?.some((player) => player.name === name),
    ) ||
    JSON.stringify(snapshotBackupSchedule(backup.tournament)) !==
      JSON.stringify({ groups: expected.groups, matches: expected.matches }) ||
    !expected.groups.length ||
    !expected.matches.length ||
    !expected.matches.some((match) =>
      match.status === 'completed' &&
      match.sets.length > 0 &&
      match.sets.some((set) => Number.isFinite(set.p1) && Number.isFinite(set.p2)) &&
      expected.groups.some((group) => group.name === match.groupId) &&
      match.side1.every(Boolean) &&
      match.side2?.every(Boolean),
    ) ||
    !expected.matches.some((match) =>
      match.stage === 'knockout' &&
      match.status === 'completed' &&
      match.sets.length > 0 &&
      match.winnerSide !== null &&
      match.side1.every(Boolean) &&
      match.side2?.every(Boolean),
    ) ||
    !expected.matches.some((match) =>
      match.stage === 'knockout' && match.isBye && match.side1.every(Boolean) && match.side2 === null,
    ) ||
    new Set(expected.matches.filter((match) => match.stage === 'knockout').map((match) => match.round)).size < 2
  ) {
    throw new Error(
      'The older app exported a backup with a missing tournament, player, group result, knockout round, knockout result, bye, or player link.',
    );
  }

  console.log(
    `The older app exported ${backupFiles[0]} with tournament "${expected.name}", group standings, and knockout rounds including a result and bye.`,
  );
  return { path: backupPath, expected };
}

function snapshotBackupSchedule(tournament) {
  const playersById = new Map((tournament?.players || []).map((player) => [player.id, player.name]));
  const groupsById = new Map((tournament?.groups || []).map((group) => [group.id, group.name]));
  return {
    groups: (tournament?.groups || []).map(({ id, name }) => ({ id, name })),
    matches: (tournament?.matches || []).map((match) => ({
      id: match.id,
      stage: match.stage,
      round: match.round,
      groupId: match.groupId == null ? null : groupsById.get(match.groupId) ?? null,
      side1: (match.side1 || []).map((id) => playersById.get(id) ?? null),
      side2: match.side2?.map((id) => playersById.get(id) ?? null) ?? null,
      status: match.status,
      isBye: Boolean(match.isBye),
      sets: match.sets || [],
      winnerSide: match.winnerSide ?? null,
    })),
  };
}

async function importPreUpdateBackup(webSocketUrl, backup) {
  const replacedTournament = await evaluatePage(
    webSocketUrl,
    activeTournamentExpression(),
  );
  if (!replacedTournament?.name) {
    throw new Error('Could not read the active tournament before importing the older backup.');
  }

  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"link-settings\"]')?.click()",
  );
  await waitForPageValue(
    webSocketUrl,
    "Boolean(document.querySelector('[data-testid=\"button-import-backup\"]'))",
    true,
    'The updated app did not show its tournament backup import button',
  );

  const documentResult = await sendDevtoolsCommand(webSocketUrl, 'DOM.getDocument');
  const inputResult = await sendDevtoolsCommand(webSocketUrl, 'DOM.querySelector', {
    nodeId: documentResult.root.nodeId,
    selector: 'input[accept=".json,application/json"]',
  });
  if (!inputResult.nodeId) {
    throw new Error('The updated app did not provide a file input for the pre-update backup.');
  }
  await sendDevtoolsCommand(webSocketUrl, 'DOM.setFileInputFiles', {
    files: [backup.path],
    nodeId: inputResult.nodeId,
  });
  try {
    await waitForPageValue(
      webSocketUrl,
      "Boolean(document.querySelector('[data-testid=\"button-confirm-backup-import\"]'))",
      true,
      'The updated app rejected the pre-update backup or did not open it for confirmation',
    );
  } catch (error) {
    const importState = await evaluatePage(
      webSocketUrl,
      `(() => ({
        importError: document.querySelector('[data-testid="backup-import-error"]')?.innerText || null,
        previewError: document.querySelector('[data-testid="backup-preview-import-error"]')?.innerText || null,
        confirmButton: Boolean(document.querySelector('[data-testid="button-confirm-backup-import"]')),
        settingsVisible: Boolean(document.querySelector('[data-testid="button-import-backup"]')),
        fileInputValue: document.querySelector('[data-testid="input-import-backup-file"]')?.value || null,
      }))()`,
    );
    throw new Error(`${error.message} Import state: ${JSON.stringify(importState)}.`);
  }
  await evaluatePage(
    webSocketUrl,
    `(() => {
      window.confirm = () => true;
      document.querySelector('[data-testid="button-confirm-backup-import"]')?.click();
      return true;
    })()`,
  );

  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      const names = saved?.players?.map((player) => player.name) || [];
      const playersById = new Map((saved?.players || []).map((player) => [player.id, player.name]));
      const groupsById = new Map((saved?.groups || []).map((group) => [group.id, group.name]));
      const schedule = {
        groups: (saved?.groups || []).map(({ id, name }) => ({ id, name })),
        matches: (saved?.matches || []).map((match) => ({
          id: match.id,
          stage: match.stage,
          round: match.round,
          groupId: match.groupId == null ? null : groupsById.get(match.groupId) ?? null,
          side1: (match.side1 || []).map((id) => playersById.get(id) ?? null),
          side2: match.side2?.map((id) => playersById.get(id) ?? null) ?? null,
          status: match.status,
          isBye: Boolean(match.isBye),
          sets: match.sets || [],
          winnerSide: match.winnerSide ?? null,
        })),
      };
      return saved?.name === ${JSON.stringify(backup.expected.name)}
        && ${JSON.stringify(backup.expected.playerNames)}.every((name) => names.includes(name))
        && JSON.stringify(schedule) === ${JSON.stringify(JSON.stringify({
          groups: backup.expected.groups,
          matches: backup.expected.matches,
        }))};
    })()`,
    true,
    'The updated app did not import the pre-update tournament, players, groups, schedule, scores, and player links',
  );
  const imported = await evaluatePage(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      const playersById = new Map((saved?.players || []).map((player) => [player.id, player.name]));
      const groupsById = new Map((saved?.groups || []).map((group) => [group.id, group.name]));
      return {
        name: saved?.name,
        playerNames: saved?.players?.map((player) => player.name) || [],
        ...(() => {
          const schedule = {
            groups: (saved?.groups || []).map(({ id, name }) => ({ id, name })),
            matches: (saved?.matches || []).map((match) => ({
              id: match.id,
              stage: match.stage,
              round: match.round,
              groupId: match.groupId == null ? null : groupsById.get(match.groupId) ?? null,
              side1: (match.side1 || []).map((id) => playersById.get(id) ?? null),
              side2: match.side2?.map((id) => playersById.get(id) ?? null) ?? null,
              status: match.status,
              isBye: Boolean(match.isBye),
              sets: match.sets || [],
              winnerSide: match.winnerSide ?? null,
            })),
          };
          return schedule;
        })(),
      };
    })()`,
  );
  if (
    imported.name !== backup.expected.name ||
    !backup.expected.playerNames.every((name) => imported.playerNames.includes(name)) ||
    JSON.stringify({ groups: imported.groups, matches: imported.matches }) !==
      JSON.stringify({ groups: backup.expected.groups, matches: backup.expected.matches })
  ) {
    throw new Error(
      `The updated app did not retain the imported tournament, players, groups, schedule, scores, and player links: ${JSON.stringify(imported)}.`,
    );
  }
  const importedStandings = await readDisplayedGroupStandings(
    webSocketUrl,
    backup.expected.groupStandings.groupId,
  );
  if (
    JSON.stringify(importedStandings.map((standing) => standing.name)) !==
      JSON.stringify(backup.expected.groupStandings.playerNames) ||
    importedStandings.some((standing, index) => standing.rank !== index + 1)
  ) {
    throw new Error(
      `The updated app did not recalculate the expected group standings from the imported completed matches: ${JSON.stringify(importedStandings)}.`,
    );
  }
  await verifyDisplayedKnockoutFinal(webSocketUrl, backup.expected);
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-overview\"]')?.click()");
  savedTournamentName = backup.expected.name;
  recoveryTournamentName = replacedTournament.name;
  recoveryTournamentSnapshot = JSON.stringify(replacedTournament);
  const replacedTournamentSnapshot = JSON.stringify({
    name: replacedTournament.name,
    players: replacedTournament.players,
    pairs: replacedTournament.pairs,
    groups: replacedTournament.groups,
    matches: replacedTournament.matches,
  });
  const recoveryContainsReplacedTournament = await evaluatePage(
    webSocketUrl,
    `(() => {
      const stored = JSON.parse(localStorage.getItem('tt-turnier-recovery-v1') || 'null');
      return Array.isArray(stored) && stored.some((copy) => {
        try {
          const recovered = JSON.parse(copy.raw)?.tournament;
          return JSON.stringify({
            name: recovered?.name,
            players: recovered?.players,
            pairs: recovered?.pairs,
            groups: recovered?.groups,
            matches: recovered?.matches,
          }) === ${JSON.stringify(replacedTournamentSnapshot)};
        } catch {
          return false;
        }
      });
    })()`,
  );
  if (!recoveryContainsReplacedTournament) {
    throw new Error('Importing the older backup did not keep the replaced tournament in recovery history.');
  }
  await waitForPageValue(
    webSocketUrl,
    `document.body.innerText.includes(${JSON.stringify(backup.expected.name)})`,
    true,
    'The updated app did not display the tournament imported from the pre-update backup',
  );
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"link-participants\"]')?.click()",
  );
  await waitForPageValue(
    webSocketUrl,
    `${JSON.stringify(backup.expected.playerNames)}.every((name) => document.body.innerText.includes(name))`,
    true,
    'The updated app did not display all players imported from the pre-update backup',
  );
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"link-overview\"]')?.click()",
  );
  await verifyRecoveryCopy(webSocketUrl);
  await evaluatePage(
    webSocketUrl,
    "document.querySelector('[data-testid=\"link-overview\"]')?.click()",
  );
  console.log('The updated app imported the older backup and previewed the replaced tournament from recovery history.');
}

async function verifyImportedPreUpdateBackupAfterRestart(webSocketUrl, backup) {
  const imported = await evaluatePage(webSocketUrl, `(() => {
    const saved = ${activeTournamentExpression()};
    const playersById = new Map((saved?.players || []).map((player) => [player.id, player.name]));
    const groupsById = new Map((saved?.groups || []).map((group) => [group.id, group.name]));
    return {
      name: saved?.name,
      playerNames: saved?.players?.map((player) => player.name) || [],
      groups: (saved?.groups || []).map(({ id, name }) => ({ id, name })),
      matches: (saved?.matches || []).map((match) => ({
        id: match.id,
        stage: match.stage,
        round: match.round,
        groupId: match.groupId == null ? null : groupsById.get(match.groupId) ?? null,
        side1: (match.side1 || []).map((id) => playersById.get(id) ?? null),
        side2: match.side2?.map((id) => playersById.get(id) ?? null) ?? null,
        status: match.status,
        isBye: Boolean(match.isBye),
        sets: match.sets || [],
        winnerSide: match.winnerSide ?? null,
      })),
    };
  })()`);
  if (
    imported?.name !== backup.expected.name ||
    JSON.stringify(imported.playerNames) !== JSON.stringify(backup.expected.playerNames) ||
    JSON.stringify({ groups: imported.groups, matches: imported.matches }) !==
      JSON.stringify({ groups: backup.expected.groups, matches: backup.expected.matches })
  ) {
    throw new Error(
      `The updated app did not retain the imported older-build tournament after restarting: ${JSON.stringify(imported)}.`,
    );
  }
  await verifyRecoveryCopy(webSocketUrl);
  console.log('The updated app restarted with the older-build tournament and still previewed the displaced tournament.');
}

async function restoreDisplacedTournamentAfterOlderBackupImport(webSocketUrl) {
  await verifyRecoveryCopy(webSocketUrl, { restore: true });
  console.log('The updated app restored the displaced tournament with its saved players, pairs, schedule, and completed scores.');
}

async function createOlderRecoveryVersion(webSocketUrl) {
  // Keep the first replaced tournament as the target, then add a newer
  // version with the same name but different saved data.
  const olderTournamentName = recoveryTournamentName;
  const olderTournamentSnapshot = recoveryTournamentSnapshot;
  await createRecoveryCopyThroughImport(webSocketUrl, { sameName: true });
  recoveryTournamentName = olderTournamentName;
  recoveryTournamentSnapshot = olderTournamentSnapshot;
  await verifyRecoveryCopy(webSocketUrl, { requireOlder: true });
  console.log('The pre-update app retained same-named newest and older recovery versions.');
}

function updateSavedTournamentExpectation(tournament) {
  savedTournamentName = tournament.name;
  savedPlayerNames.splice(0, savedPlayerNames.length, ...tournament.players.map((player) => player.name));
  savedPairs.splice(0, savedPairs.length, ...(tournament.pairs || []).map(() => []));
  savedMatchesSnapshot = tournament.matches;
  const completedMatch = tournament.matches.find(
    (match) => match.stage === 'group' && match.status === 'completed' && !match.isBye,
  );
  if (!completedMatch) {
    throw new Error('The recovery version did not contain a completed group match.');
  }
  savedMatchSets = completedMatch.sets;
  savedMatchSnapshot = {
    id: completedMatch.id,
    stage: completedMatch.stage,
    round: completedMatch.round,
    groupId: completedMatch.groupId,
    side1: completedMatch.side1,
    side2: completedMatch.side2,
    status: completedMatch.status,
    sets: completedMatch.sets,
    winnerSide: completedMatch.winnerSide,
  };
}

async function verifyRecoveryCopy(webSocketUrl, { restore = false, requireOlder = false } = {}) {
  // Compare raw saved values, including history metadata/order, not just names.
  const savedDataExpression = `(() => {
    const workspaces = localStorage.getItem('tt-turnier-workspaces-v1');
    const activeId = JSON.parse(workspaces || 'null')?.activeId;
    const tournamentKey = activeId
      ? 'tt-turnier-tournament-v1-' + encodeURIComponent(activeId)
      : 'tt-turnier-state-v2';
    return {
      workspaces,
      tournamentKey,
      tournament: localStorage.getItem(tournamentKey),
      recovery: localStorage.getItem('tt-turnier-recovery-v1'),
    };
  })()`;
  const beforePreview = restore ? null : await evaluatePage(webSocketUrl, savedDataExpression);
  const selectedRecovery = await evaluatePage(
    webSocketUrl,
    `(() => {
      const stored = JSON.parse(localStorage.getItem('tt-turnier-recovery-v1') || 'null');
      if (!Array.isArray(stored)) return null;
      const tournaments = stored.map((copy) => {
        try {
          return JSON.parse(copy.raw)?.tournament;
        } catch {
          return null;
        }
      });
      const index = tournaments.findIndex((tournament) =>
        JSON.stringify(tournament) === ${JSON.stringify(recoveryTournamentSnapshot)});
      return index < 0 ? null : {
        index,
        tournament: tournaments[index],
        newestSnapshot: JSON.stringify(tournaments[0]),
      };
    })()`,
  );
  if (!selectedRecovery) {
    throw new Error('The tournament recovery copy was missing after restarting or replacing the app.');
  }
  if (requireOlder && (
    selectedRecovery.index < 1 ||
    !selectedRecovery.newestSnapshot ||
    selectedRecovery.newestSnapshot === JSON.stringify(selectedRecovery.tournament)
  )) {
    throw new Error('The update recovery check requires a distinct non-newest recovery version, even when names match.');
  }
  const previewSelector = `[data-testid="recovery-history"] [data-testid="recovery-copy-${selectedRecovery.index}"] [data-testid="button-preview-recovery-${selectedRecovery.index}"]`;

  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-settings\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `Boolean(document.querySelector(${JSON.stringify(previewSelector)}))`,
    true,
    'The saved recovery copy was not available in the recovery history',
  );
  await evaluatePage(
    webSocketUrl,
    `document.querySelector(${JSON.stringify(previewSelector)})?.click()`,
  );
  await waitForPageValue(
    webSocketUrl,
    `document.querySelector('.app-dialog .metric-value')?.textContent.trim() === ${JSON.stringify(recoveryTournamentName)}`,
    true,
    'The saved recovery copy could not be previewed after restarting or replacing the app',
  );
  if (restore) {
    const replacedTournamentName = savedTournamentName;
    const workspaceSnapshot = await evaluatePage(webSocketUrl, tournamentWorkspaceSnapshotExpression());
    const replacedTournament = await evaluatePage(webSocketUrl, activeTournamentExpression());
    const restoreCompletionExpression = `(() => {
      const restored = ${activeTournamentExpression()};
      return restored?.name === ${JSON.stringify(recoveryTournamentName)}
        && restored?.venue !== ${JSON.stringify(replacedTournament.venue)};
    })()`;
    await waitForPageValue(
      webSocketUrl,
      `(() => {
        const button = document.querySelector('[data-testid="button-confirm-backup-import"]');
        return Boolean(button) && !button.disabled;
      })()`,
      true,
      'The selected recovery copy did not render an enabled restore button',
    );
    await evaluatePage(
      webSocketUrl,
      `(() => {
        window.confirm = () => true;
        document.querySelector('[data-testid="button-confirm-backup-import"]')?.click();
      })()`,
    );
    await waitForPageValue(
      webSocketUrl,
      `Boolean(document.querySelector('[data-testid="backup-similar-name-warning"]'))
        || Boolean(document.querySelector('[data-testid="backup-import-error"]'))
        || ${restoreCompletionExpression}`,
      true,
      'The updated app could preview but not load the saved recovery copy or show its name-review warning',
    );
    const importError = await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"backup-import-error\"]')?.textContent.trim() || ''",
    );
    if (importError) {
      throw new Error(`The recovery-copy import reported an error: ${importError}`);
    }
    const similarNamesNeedReview = await evaluatePage(
      webSocketUrl,
      "Boolean(document.querySelector('[data-testid=\"backup-similar-name-warning\"]'))",
    );
    if (similarNamesNeedReview) {
      await evaluatePage(
        webSocketUrl,
        "document.querySelector('[data-testid=\"button-confirm-backup-import\"]')?.click()",
      );
      await waitForPageValue(
        webSocketUrl,
        `Boolean(document.querySelector('[data-testid="backup-import-error"]')) || ${restoreCompletionExpression}`,
        true,
        'The recovery copy remained unchanged after confirming its similar player names',
      );
      const repeatedImportError = await evaluatePage(
        webSocketUrl,
        "document.querySelector('[data-testid=\"backup-import-error\"]')?.textContent.trim() || ''",
      );
      if (repeatedImportError) {
        throw new Error(`The recovery-copy import reported an error after name review: ${repeatedImportError}`);
      }
    }
    await waitForPageValue(
      webSocketUrl,
      restoreCompletionExpression,
      true,
      'The updated app could preview but not load the selected recovery copy data',
    );
    const restoredWorkspaceSnapshot = await evaluatePage(webSocketUrl, tournamentWorkspaceSnapshotExpression());
    if (
      restoredWorkspaceSnapshot.activeId !== workspaceSnapshot.activeId ||
      restoredWorkspaceSnapshot.untouchedWorkspaces !== workspaceSnapshot.untouchedWorkspaces
    ) {
      throw new Error('Restoring a recovery copy changed the active workspace or another saved tournament workspace.');
    }
    const restoredTournament = await evaluatePage(webSocketUrl, activeTournamentExpression());
    for (const field of [
      'name',
      'date',
      'venue',
      'tableCount',
      'groupRounds',
      'qualifiersPerGroup',
      'phase',
      'players',
      'pairs',
      'groups',
      'matches',
      'qualifiedIds',
      'legacyParticipantNames',
    ]) {
      if (JSON.stringify(restoredTournament?.[field]) !== JSON.stringify(selectedRecovery.tournament[field])) {
        throw new Error(`The restored tournament ${field} did not match the selected recovery version.`);
      }
    }
    updateSavedTournamentExpectation(restoredTournament);
    // Restoring saves the replaced active tournament as the newest recovery copy.
    recoveryTournamentName = replacedTournamentName;
    recoveryTournamentSnapshot = JSON.stringify(replacedTournament);
  } else {
    await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"button-cancel-backup-preview\"]')?.click()",
    );
    await waitForPageValue(
      webSocketUrl,
      "document.querySelector('[data-testid=\"button-cancel-backup-preview\"]') === null",
      true,
      'Cancelling the recovery preview did not close it',
    );
    const afterCancel = await evaluatePage(webSocketUrl, savedDataExpression);
    if (
      afterCancel.workspaces !== beforePreview.workspaces ||
      afterCancel.tournamentKey !== beforePreview.tournamentKey ||
      afterCancel.tournament !== beforePreview.tournament
    ) {
      throw new Error('Opening or cancelling the recovery preview changed the saved active tournament or workspace selection.');
    }
    if (afterCancel.recovery !== beforePreview.recovery) {
      throw new Error('Opening or cancelling the recovery preview changed the saved recovery history.');
    }
  }
}

async function verifyDamagedRecoveryCopies(webSocketUrl) {
  const savedDataExpression = `(() => {
    const workspaces = localStorage.getItem('tt-turnier-workspaces-v1');
    const activeId = JSON.parse(workspaces || 'null')?.activeId;
    const tournamentKey = activeId
      ? 'tt-turnier-tournament-v1-' + encodeURIComponent(activeId)
      : 'tt-turnier-state-v2';
    return {
      workspaces,
      tournamentKey,
      tournament: localStorage.getItem(tournamentKey),
      recovery: localStorage.getItem('tt-turnier-recovery-v1'),
    };
  })()`;
  const originalData = await evaluatePage(webSocketUrl, savedDataExpression);
  const originalCopies = JSON.parse(originalData.recovery || '[]');
  if (!Array.isArray(originalCopies)) {
    throw new Error('The recovery smoke requires a readable recovery-history list before testing damaged copies.');
  }

  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-settings\"]')?.click()");
  const availableCopiesBefore = await evaluatePage(
    webSocketUrl,
    "document.querySelectorAll('[data-testid^=\"recovery-copy-\"]').length",
  );
  if (availableCopiesBefore < 1) {
    throw new Error('The recovery smoke requires at least one readable copy beside the damaged entries.');
  }

  const damagedCopies = [
    { savedAt: '2999-01-02T00:00:00.000Z', raw: '{not-json' },
    {
      savedAt: '2999-01-01T00:00:00.000Z',
      raw: JSON.stringify({ format: 'tt-turnier-backup', tournament: {} }),
    },
  ];
  const damagedHistory = JSON.stringify([...originalCopies, ...damagedCopies]);
  try {
    await evaluatePage(
      webSocketUrl,
      `localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(damagedHistory)})`,
    );
    await sendDevtoolsCommand(webSocketUrl, 'Page.reload', { ignoreCache: true });
    await waitForPageValue(
      webSocketUrl,
      `${activeTournamentExpression()}?.name === ${JSON.stringify(savedTournamentName)}`,
      true,
      'The active tournament did not load after adding damaged recovery entries',
    );
    await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-settings\"]')?.click()");
    await waitForPageValue(
      webSocketUrl,
      `(() => {
        const warning = document.querySelector('[data-testid="recovery-history-unreadable"]')?.textContent || '';
        return warning.includes('2 gespeicherte Wiederherstellungskopien können nicht gelesen werden')
          && warning.includes('Das aktuelle Turnier bleibt unverändert.');
      })()`,
      true,
      'The app did not clearly report the malformed and incomplete recovery copies',
    );
    await waitForPageValue(
      webSocketUrl,
      `document.querySelectorAll('[data-testid^="recovery-copy-"]').length === ${availableCopiesBefore}`,
      true,
      'Damaged recovery copies appeared as available preview or restore choices',
    );

    const dataWithDamagedHistory = await evaluatePage(webSocketUrl, savedDataExpression);
    if (
      dataWithDamagedHistory.workspaces !== originalData.workspaces ||
      dataWithDamagedHistory.tournamentKey !== originalData.tournamentKey ||
      dataWithDamagedHistory.tournament !== originalData.tournament ||
      dataWithDamagedHistory.recovery !== damagedHistory
    ) {
      throw new Error('Reporting damaged recovery copies changed the active tournament or saved recovery history.');
    }
  } finally {
    await evaluatePage(
      webSocketUrl,
      `localStorage.setItem('tt-turnier-recovery-v1', ${JSON.stringify(originalData.recovery)})`,
    );
    await sendDevtoolsCommand(webSocketUrl, 'Page.reload', { ignoreCache: true });
    await waitForPageValue(
      webSocketUrl,
      `${activeTournamentExpression()}?.name === ${JSON.stringify(savedTournamentName)}`,
      true,
      'The active tournament did not reload after removing the damaged recovery fixtures',
    );
  }
  console.log('The app reported malformed and incomplete recovery copies and preserved the active tournament and stored history.');
}

async function restoreRecoveryCopyAfterUpdate(webSocketUrl) {
  if (typeof process !== 'undefined' && typeof sendDevtoolsCommand === 'function') {
    await verifyDamagedRecoveryCopies(webSocketUrl);
  }
  await verifyRecoveryCopy(webSocketUrl, { restore: true, requireOlder: true });
  await verifyTournamentAfterRestart(webSocketUrl);
  console.log('The updated app loaded the selected non-newest pre-update recovery version, not the latest copy, with its players, schedule, and completed match result.');
}

async function restoreReplacementRecoveryCopyAfterUpdate(webSocketUrl) {
  await verifyRecoveryCopy(webSocketUrl, { restore: true });
  await verifyTournamentAfterRestart(webSocketUrl);
  // Return to the baseline tournament so follow-up cross-process smoke modes
  // reusing this Windows profile still see the baseline players and scores.
  await verifyRecoveryCopy(webSocketUrl, { restore: true });
  await verifyTournamentAfterRestart(webSocketUrl);
  console.log('The updated app restored the replacement tournament from recovery history with its own players, schedule, and completed match result, then returned to the baseline tournament.');
}

async function setRecoveryTargetByName(webSocketUrl) {
  const result = await evaluatePage(
    webSocketUrl,
    `(() => {
      const stored = JSON.parse(localStorage.getItem('tt-turnier-recovery-v1') || 'null');
      if (!Array.isArray(stored)) return null;
      const matches = stored.flatMap((copy) => {
        try {
          const tournament = JSON.parse(copy.raw)?.tournament;
          return tournament?.name === ${JSON.stringify(recoveryTournamentName)} ? [tournament] : [];
        } catch {
          return [];
        }
      });
      return matches.length ? JSON.stringify(matches[0]) : null;
    })()`,
  );
  if (!result) {
    throw new Error('Could not identify a recovery version by name after the Windows profile restarted.');
  }
  recoveryTournamentSnapshot = result;
}

async function waitForStableActiveTournament(webSocketUrl) {
  let previousRaw = null;
  let stableReads = 0;
  let latest = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    latest = await evaluatePage(webSocketUrl, activeTournamentExpression());
    const raw = JSON.stringify(latest);
    if (raw === previousRaw) {
      stableReads += 1;
      if (stableReads >= 5 && latest) return latest;
    } else {
      previousRaw = raw;
      stableReads = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The active tournament did not stabilize in storage after the app restarted.');
}

async function verifyTournamentAfterRestart(webSocketUrl, { verifyRecovery = true } = {}) {
  if (!savedMatchSnapshot) {
    const savedTournament = await waitForStableActiveTournament(webSocketUrl);
    const completedMatch = savedTournament?.matches?.find(
      (match) => match.stage === 'group' && match.status === 'completed' && !match.isBye,
    );
    if (
      !completedMatch ||
      JSON.stringify(completedMatch.sets) !== JSON.stringify(savedMatchSets) ||
      completedMatch.winnerSide !== 1
    ) {
      throw new Error('The saved tournament was missing its completed group match result.');
    }
    savedMatchSnapshot = {
      id: completedMatch.id,
      stage: completedMatch.stage,
      round: completedMatch.round,
      groupId: completedMatch.groupId,
      side1: completedMatch.side1,
      side2: completedMatch.side2,
      status: completedMatch.status,
      sets: completedMatch.sets,
      winnerSide: completedMatch.winnerSide,
    };
    savedMatchesSnapshot = savedTournament.matches;
  }

  const savedState = await evaluatePage(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      return {
        name: saved?.name,
        players: saved?.players?.map((player) => player.name) || [],
        pairs: saved?.pairs?.length || 0,
        matches: saved?.matches || null,
        match: saved?.matches?.find((candidate) => candidate.id === ${JSON.stringify(savedMatchSnapshot?.id)}) && (() => {
          const match = saved.matches.find((candidate) => candidate.id === ${JSON.stringify(savedMatchSnapshot?.id)});
          return {
            id: match.id,
            stage: match.stage,
            round: match.round,
            groupId: match.groupId,
            side1: match.side1,
            side2: match.side2,
            status: match.status,
            sets: match.sets,
            winnerSide: match.winnerSide,
          };
        })(),
        matchPlayerNames: saved?.matches?.find((candidate) => candidate.id === ${JSON.stringify(savedMatchSnapshot?.id)}) && (() => {
          const match = saved.matches.find((candidate) => candidate.id === ${JSON.stringify(savedMatchSnapshot?.id)});
          const names = new Map(saved.players.map((player) => [player.id, player.name]));
          return {
            side1: match.side1.map((id) => names.get(id)),
            side2: match.side2?.map((id) => names.get(id)) ?? null,
          };
        })(),
      };
    })()`,
  );
  if (
    savedState.name !== savedTournamentName ||
    !savedPlayerNames.every((name) => savedState.players.includes(name)) ||
    savedState.pairs !== savedPairs.length ||
    !sameJsonValue(savedState.matches, savedMatchesSnapshot) ||
    !savedMatchSnapshot ||
    !sameJsonValue(savedState.match, savedMatchSnapshot)
  ) {
    throw new Error(
      `Tournament or completed match data was missing after restarting the installed app: ${JSON.stringify({
        savedState,
        expectedName: savedTournamentName,
        expectedPlayers: savedPlayerNames,
        expectedPairCount: savedPairs.length,
        matchesEqual: sameJsonValue(savedState.matches, savedMatchesSnapshot),
        matchEqual: sameJsonValue(savedState.match, savedMatchSnapshot),
        expectedMatches: savedMatchesSnapshot,
        expectedMatch: savedMatchSnapshot,
      })}`,
    );
  }

  await waitForPageValue(
    webSocketUrl,
    `document.body.innerText.includes(${JSON.stringify(savedTournamentName)})`,
    true,
    'The reopened app did not display the saved tournament',
  );
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-participants\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `${JSON.stringify(savedPlayerNames)}.every((name) => document.body.innerText.includes(name))`,
    true,
    'The reopened app did not display every saved player',
  );
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-groups\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const row = document.querySelector('[data-testid="match-${savedMatchSnapshot.id}"]');
      return Boolean(row
        && ${JSON.stringify(savedState.matchPlayerNames.side1)}.every((name) => row.innerText.includes(name))
        && ${JSON.stringify(savedState.matchPlayerNames.side2)}.every((name) => row.innerText.includes(name))
        && ${JSON.stringify(savedMatchSnapshot.sets.map((set) => `${set.p1}:${set.p2}`))}.every((score) => row.innerText.includes(score)));
    })()`,
    true,
    'The reopened app did not display the saved match and its result',
  );
  if (verifyRecovery) await verifyRecoveryCopy(webSocketUrl);
}

async function verifyUnicodeTournamentNamesAfterRestart(webSocketUrl) {
  const names = await evaluatePage(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      return {
        tournament: saved?.name ?? null,
        players: saved?.players?.map((player) => player.name) ?? [],
      };
    })()`,
  );
  if (
    names.tournament !== savedTournamentName ||
    JSON.stringify(names.players) !== JSON.stringify(savedPlayerNames)
  ) {
    throw new Error(
      `The non-ASCII tournament or player names changed after the ZIP app restarted: ${JSON.stringify(names)}.`,
    );
  }
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-participants\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `${JSON.stringify(savedPlayerNames)}.every((name) => document.body.innerText.includes(name))`,
    true,
    'The reopened ZIP app did not display the exact non-ASCII player names',
  );
}

async function captureWindowsSessionTournamentSnapshot(webSocketUrl) {
  return await evaluatePage(
    webSocketUrl,
    `(() => {
      const saved = ${activeTournamentExpression()};
      if (!saved) return null;
      const match = saved?.matches?.find(
        (candidate) => candidate.stage === 'group' && candidate.status === 'completed' && !candidate.isBye,
      );
      const playerNames = new Map((saved?.players || []).map((player) => [player.id, player.name]));
      const matches = (saved?.matches || []).map((candidate) => ({
        id: candidate.id,
        stage: candidate.stage,
        round: candidate.round,
        groupId: candidate.groupId,
        tableNumber: candidate.tableNumber ?? null,
        status: candidate.status,
        sets: candidate.sets,
        winnerSide: candidate.winnerSide,
        side1: candidate.side1.map((id) => playerNames.get(id)),
        side2: candidate.side2?.map((id) => playerNames.get(id)) ?? null,
        isBye: Boolean(candidate.isBye),
      }));
      return {
        name: saved?.name,
        players: saved?.players?.map((player) => player.name) || [],
        pairCount: saved?.pairs?.length || 0,
        matchCount: saved?.matches?.length || 0,
        matches,
        completedMatch: matches.find((candidate) => candidate.id === match?.id) || null,
        pendingMatch: (() => {
          const pending = saved?.matches?.find(
            (candidate) => candidate.stage === 'group' && !candidate.isBye && candidate.status === 'pending',
          );
          return matches.find((candidate) => candidate.id === pending?.id) || null;
        })(),
      };
    })()`,
  );
}

async function verifyTournamentAfterWindowsSessionRestart(webSocketUrl) {
  const savedState = await captureWindowsSessionTournamentSnapshot(webSocketUrl);
  if (
    savedState.name !== savedTournamentName ||
    JSON.stringify(savedState.players) !== JSON.stringify(savedPlayerNames) ||
    savedState.pairCount !== savedPairs.length ||
    savedState.matchCount < 1 ||
    !savedState.completedMatch ||
    savedState.completedMatch.status !== 'completed' ||
    JSON.stringify(savedState.completedMatch.sets) !== JSON.stringify(savedMatchSets) ||
    savedState.completedMatch.winnerSide !== 1 ||
    (savedPendingMatchSnapshot &&
      JSON.stringify(savedState.pendingMatch) !== JSON.stringify(savedPendingMatchSnapshot)) ||
    (windowsSessionExpectedSnapshot &&
      JSON.stringify(savedState) !== JSON.stringify(windowsSessionExpectedSnapshot))
  ) {
    throw new Error(
      `The tournament, schedule, or completed result was missing after the Windows profile session restarted: ${JSON.stringify(savedState)}.`,
    );
  }

  await waitForPageValue(
    webSocketUrl,
    `document.body.innerText.includes(${JSON.stringify(savedTournamentName)})`,
    true,
    'The reopened app did not display the tournament after the Windows profile session restarted',
  );
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-participants\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `${JSON.stringify(savedPlayerNames)}.every((name) => document.body.innerText.includes(name))`,
    true,
    'The reopened app did not display every saved player after the Windows profile session restarted',
  );
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-groups\"]')?.click()");
  const pendingMatchVisible = savedPendingMatchSnapshot
    ? `(() => {
        const row = document.querySelector('[data-testid="match-${savedPendingMatchSnapshot.id}"]');
        return Boolean(row
          && ${JSON.stringify(savedPendingMatchSnapshot.side1)}.every((name) => row.innerText.includes(name))
          && ${JSON.stringify(savedPendingMatchSnapshot.side2)}.every((name) => row.innerText.includes(name))
          && row.innerText.includes('Offen'));
      })()`
    : 'true';
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const row = document.querySelector('[data-testid="match-${savedState.completedMatch.id}"]');
      return Boolean(row
        && ${JSON.stringify(savedState.completedMatch.side1)}.every((name) => row.innerText.includes(name))
        && ${JSON.stringify(savedState.completedMatch.side2)}.every((name) => row.innerText.includes(name))
        && row.innerText.includes('11:7')
        && row.innerText.includes('11:8')
        && ${pendingMatchVisible});
    })()`,
    true,
    'The reopened app did not display the saved completed result and unfinished scheduled match after the Windows profile session restarted',
  );
  console.log('The reopened app displayed the saved tournament, exact roster, completed result, and pending match after the Windows profile session restarted.');
}

async function verifyFirstUsersTournamentIsNotVisible(webSocketUrl) {
  const result = await evaluatePage(
    webSocketUrl,
    `(() => {
      const privateValues = [
        ${JSON.stringify(firstAccountTournamentName)},
        ...${JSON.stringify(firstAccountPlayerNames)},
        ${JSON.stringify(unicodeProfileTournamentName)},
        ...${JSON.stringify(unicodeProfilePlayerNames)},
      ];
      const storedValues = Object.entries(localStorage)
        .filter(([key]) => key === 'tt-turnier-state-v2'
          || key === 'tt-turnier-state-v1'
          || key === 'tt-turnier-recovery-v1'
          || key === 'tt-turnier-workspaces-v1'
          || key.startsWith('tt-turnier-tournament-v1-'))
        .map(([, value]) => value);
      const visibleText = document.body.innerText;
      return {
        storedMatches: privateValues.filter((value) => storedValues.some((stored) => stored.includes(value))),
        visibleMatches: privateValues.filter((value) => visibleText.includes(value)),
      };
    })()`,
  );
  if (result.storedMatches.length || result.visibleMatches.length) {
    throw new Error(
      `A second Windows account can see another account's tournament data: ${JSON.stringify(result)}.`,
    );
  }
  console.log('The second standard Windows account cannot see either account’s saved tournament or players.');
}

async function verifySecondUsersTournamentIsNotVisible(webSocketUrl) {
  const result = await evaluatePage(
    webSocketUrl,
    `(() => {
      const privateValues = [${JSON.stringify(secondAccountTournamentName)}, ...${JSON.stringify(secondAccountPlayerNames)}];
      const storedValues = Object.entries(localStorage)
        .filter(([key]) => key === 'tt-turnier-state-v2'
          || key === 'tt-turnier-state-v1'
          || key === 'tt-turnier-recovery-v1'
          || key === 'tt-turnier-workspaces-v1'
          || key.startsWith('tt-turnier-tournament-v1-'))
        .map(([, value]) => value);
      const visibleText = document.body.innerText;
      return {
        storedMatches: privateValues.filter((value) => storedValues.some((stored) => stored.includes(value))),
        visibleMatches: privateValues.filter((value) => visibleText.includes(value)),
      };
    })()`,
  );
  if (result.storedMatches.length || result.visibleMatches.length) {
    throw new Error(
      `The first Windows account can see the second account's tournament data: ${JSON.stringify(result)}.`,
    );
  }
}

async function verifyPrivateValuesAreAbsent(webSocketUrl, privateValues, otherAccount) {
  const result = await evaluatePage(
    webSocketUrl,
    `(() => {
      const privateValues = ${JSON.stringify(privateValues)};
      const storedValues = Object.entries(localStorage)
        .filter(([key]) => key === 'tt-turnier-state-v2'
          || key === 'tt-turnier-state-v1'
          || key === 'tt-turnier-recovery-v1'
          || key === 'tt-turnier-workspaces-v1'
          || key.startsWith('tt-turnier-tournament-v1-'))
        .map(([, value]) => value);
      const visibleText = document.body.innerText;
      return {
        storedMatches: privateValues.filter((value) => storedValues.some((stored) => stored.includes(value))),
        visibleMatches: privateValues.filter((value) => visibleText.includes(value)),
      };
    })()`,
  );
  if (result.storedMatches.length || result.visibleMatches.length) {
    throw new Error(
      `The ${privacyRole} Windows account can see the ${otherAccount} account's tournament data: ${JSON.stringify(result)}.`,
    );
  }
}

async function verifyAccountBackupExport(webSocketUrl, expectedTournamentName, expectedPlayerNames, otherAccountValues) {
  const downloadDirectory = await mkdtemp(join(tmpdir(), 'tt-turnier-account-backup-'));
  try {
    await sendDevtoolsCommand(webSocketUrl, 'Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDirectory,
    });
    await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"link-settings\"]')?.click()",
    );
    await waitForPageValue(
      webSocketUrl,
      "Boolean(document.querySelector('[data-testid=\"button-export-backup\"]'))",
      true,
      'The ZIP app did not show its tournament backup export button',
    );
    await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"button-export-backup\"]')?.click()",
    );

    const deadline = Date.now() + 15_000;
    let backupFiles = [];
    while (Date.now() < deadline) {
      backupFiles = (await readdir(downloadDirectory)).filter((name) => /\.json$/i.test(name));
      if (backupFiles.length) break;
      await delay(250);
    }
    if (backupFiles.length !== 1) {
      throw new Error(`The ZIP app did not download exactly one account backup (found ${backupFiles.length}).`);
    }

    let backup;
    try {
      backup = JSON.parse(await readFile(join(downloadDirectory, backupFiles[0]), 'utf8'));
    } catch (error) {
      throw new Error(`The ZIP app's downloaded account backup could not be read: ${error.message}`);
    }
    const serializedBackup = JSON.stringify(backup);
    if (
      backup?.format !== 'tt-turnier-backup' ||
      backup?.tournament?.name !== expectedTournamentName ||
      !expectedPlayerNames.every((name) =>
        backup.tournament.players?.some((player) => player.name === name),
      )
    ) {
      throw new Error(
        `The ZIP app exported a backup without its account's tournament and players: ${JSON.stringify({
          name: backup?.tournament?.name,
          players: backup?.tournament?.players?.map((player) => player.name) || [],
        })}.`,
      );
    }
    const exposedValues = otherAccountValues.filter((value) => serializedBackup.includes(value));
    if (exposedValues.length) {
      throw new Error(
        `The ZIP app exported another Windows account's tournament data: ${JSON.stringify(exposedValues)}.`,
      );
    }
    console.log(
      `The ${expectedTournamentName} account backup contains its own tournament and players, with no other account data.`,
    );
  } finally {
    await rm(downloadDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function verifyRecoveryHistoryArchiveInExplorer(webSocketUrl) {
  const downloadDirectory = await mkdtemp(join(tmpdir(), 'tt-turnier-recovery-archive-'));
  const extractionDirectory = join(downloadDirectory, 'extracted');
  await mkdir(extractionDirectory, { recursive: true });

  try {
    await sendDevtoolsCommand(webSocketUrl, 'Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDirectory,
    });

    const legacy = await evaluatePage(
      webSocketUrl,
      `(() => {
        const tournament = ${activeTournamentExpression()};
        if (!tournament) return null;
        const raw = JSON.stringify({
          format: 'tt-turnier-backup',
          version: 1,
          exportedAt: new Date().toISOString(),
          tournament,
        });
        localStorage.setItem('tt-turnier-recovery-v1', raw);
        return { raw, tournamentName: tournament.name };
      })()`,
    );
    if (!legacy?.raw || !legacy.tournamentName) {
      throw new Error('Could not seed the legacy single-backup recovery storage value.');
    }

    const previousTimeOrigin = await evaluatePage(webSocketUrl, 'performance.timeOrigin');
    await sendDevtoolsCommand(webSocketUrl, 'Page.reload', { ignoreCache: true });
    await waitForPageValue(
      webSocketUrl,
      `performance.timeOrigin !== ${JSON.stringify(previousTimeOrigin)}`,
      true,
      'The app did not reload after loading legacy recovery storage',
    );
    await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"link-settings\"]')?.click()",
    );
    await waitForPageValue(
      webSocketUrl,
      "Boolean(document.querySelector('[data-testid=\"button-download-recovery-history\"]'))",
      true,
      'The legacy single recovery copy was not available to export',
    );
    await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"button-preview-recovery-0\"]')?.click()",
    );
    await waitForPageValue(
      webSocketUrl,
      `document.querySelector('.app-dialog .metric-value')?.textContent.trim() === ${JSON.stringify(legacy.tournamentName)}`,
      true,
      'The app did not load the legacy single recovery copy after restarting',
    );
    await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"button-cancel-backup-preview\"]')?.click()",
    );
    await evaluatePage(
      webSocketUrl,
      "document.querySelector('[data-testid=\"button-download-recovery-history\"]')?.click()",
    );

    const downloadDeadline = Date.now() + 15_000;
    let archiveFiles = [];
    while (Date.now() < downloadDeadline) {
      archiveFiles = (await readdir(downloadDirectory)).filter((name) => /\.zip$/i.test(name));
      if (archiveFiles.length) break;
      await delay(250);
    }
    if (archiveFiles.length !== 1) {
      throw new Error(
        `The app did not download exactly one recovery-history ZIP from legacy storage (found ${archiveFiles.length}).`,
      );
    }

    const archivePath = join(downloadDirectory, archiveFiles[0]);
    const quotedArchivePath = archivePath.replace(/'/g, "''");
    const explorerResult = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
          $ErrorActionPreference = 'Stop'
          $archivePath = '${quotedArchivePath}'
          $shell = New-Object -ComObject Shell.Application
          $zipFolder = $shell.NameSpace($archivePath)
          if (-not $zipFolder) { throw 'Windows File Explorer could not open the recovery ZIP.' }
          $items = @($zipFolder.Items())
          if ($items.Count -ne 1 -or $items[0].Name -notmatch '${explorerRecoveryEntryPattern}') {
            throw "Windows File Explorer did not show the expected legacy backup entry: $($items.Name -join ', ')"
          }
          Start-Process -FilePath (Join-Path $env:WINDIR 'explorer.exe') -ArgumentList ('"' + $archivePath + '"')
          Write-Output "Windows File Explorer opened $($items[0].Name) from the recovery ZIP."
        `,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 32_768 },
    );
    if (explorerResult.error || explorerResult.status !== 0) {
      throw new Error(
        `Windows File Explorer could not open the downloaded recovery ZIP: ${explorerResult.error?.message || explorerResult.stderr || explorerResult.status}`,
      );
    }

    const extraction = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
          $ErrorActionPreference = 'Stop'
          Expand-Archive -LiteralPath '${quotedArchivePath}' -DestinationPath '${extractionDirectory.replace(/'/g, "''")}' -Force
        `,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 32_768 },
    );
    if (extraction.error || extraction.status !== 0) {
      throw new Error(
        `Windows could not extract the recovery ZIP: ${extraction.error?.message || extraction.stderr || extraction.status}`,
      );
    }

    const jsonFiles = (await readdir(extractionDirectory)).filter((name) => /\.json$/i.test(name));
    if (
      jsonFiles.length !== 1 ||
      !/^wiederherstellung-01-\d{4}-\d{2}-\d{2}\.json$/i.test(jsonFiles[0])
    ) {
      throw new Error(
        `Expected one extracted legacy recovery JSON file with its complete name, found ${jsonFiles.join(', ')}.`,
      );
    }
    for (const fileName of jsonFiles) {
      let backup;
      try {
        backup = JSON.parse(await readFile(join(extractionDirectory, fileName), 'utf8'));
      } catch (error) {
        throw new Error(`The extracted recovery file ${fileName} is not valid JSON: ${error.message}`);
      }
      if (
        backup?.format !== 'tt-turnier-backup' ||
        backup?.version !== 1 ||
        typeof backup?.exportedAt !== 'string' ||
        backup?.tournament?.name !== legacy.tournamentName ||
        JSON.stringify(backup) !== JSON.stringify(JSON.parse(legacy.raw))
      ) {
        throw new Error(`The extracted recovery file ${fileName} is not the expected importable tournament backup.`);
      }
    }
    console.log('Windows File Explorer opened the recovery ZIP, and its extracted legacy backup parsed as an importable tournament backup.');
  } finally {
    await rm(downloadDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function waitForConcurrentPrivacyPeer() {
  const peerRole = privacyRole === 'first' ? 'second' : 'first';
  const ownReadyPath = join(privacyRendezvousDirectory, `${privacyRole}.ready`);
  const peerReadyPath = join(privacyRendezvousDirectory, `${peerRole}.ready`);
  const peerFailurePath = join(privacyRendezvousDirectory, `${peerRole}.failed`);
  await writeFile(ownReadyPath, JSON.stringify({ role: privacyRole, pid: process.pid }), { flag: 'wx' });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (typeof concurrentPeerFailureMessage !== 'undefined' && concurrentPeerFailureMessage) {
      throw new Error(concurrentPeerFailureMessage);
    }
    try {
      const failure = await readFile(peerFailurePath, 'utf8');
      throw new Error(`The other standard Windows account failed before joining the concurrent check: ${failure}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      const peer = JSON.parse(await readFile(peerReadyPath, 'utf8'));
      if (peer.role !== peerRole || !Number.isSafeInteger(peer.pid)) {
        throw new Error(`The other Windows account wrote an invalid concurrent-check marker: ${JSON.stringify(peer)}.`);
      }
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(250);
  }
  throw new Error(`The ${peerRole} standard Windows account did not open its app and save its tournament within 120 seconds.`);
}

async function waitForConcurrentPrivacyPeerCheck() {
  const peerRole = privacyRole === 'first' ? 'second' : 'first';
  const ownCheckedPath = join(privacyRendezvousDirectory, `${privacyRole}.checked`);
  const peerCheckedPath = join(privacyRendezvousDirectory, `${peerRole}.checked`);
  const peerFailurePath = join(privacyRendezvousDirectory, `${peerRole}.failed`);
  await writeFile(ownCheckedPath, JSON.stringify({ role: privacyRole, pid: process.pid }), { flag: 'wx' });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (typeof concurrentPeerFailureMessage !== 'undefined' && concurrentPeerFailureMessage) {
      throw new Error(concurrentPeerFailureMessage);
    }
    try {
      const failure = await readFile(peerFailurePath, 'utf8');
      throw new Error(`The other standard Windows account failed its concurrent privacy check: ${failure}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      const peer = JSON.parse(await readFile(peerCheckedPath, 'utf8'));
      if (peer.role !== peerRole || !Number.isSafeInteger(peer.pid)) {
        throw new Error(`The other Windows account wrote an invalid privacy-check marker: ${JSON.stringify(peer)}.`);
      }
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(250);
  }
  throw new Error(`The ${peerRole} standard Windows account did not finish its privacy check within 120 seconds.`);
}

async function verifyConcurrentPrivacySession(webSocketUrl, ownTournamentName, ownPlayerNames, otherTournamentName, otherPlayerNames) {
  const peerPrivateValues = [otherTournamentName, ...otherPlayerNames];
  if (zipConcurrentPrivacySmoke) {
    peerPrivateValues.push(
      privacyRole === 'first' ? concurrentSecondTournamentName : concurrentFirstTournamentName,
      ...(privacyRole === 'first' ? concurrentSecondPlayerNames : concurrentFirstPlayerNames),
    );
  }
  const saved = await evaluatePage(webSocketUrl, `(() => {
    const tournament = ${activeTournamentExpression()};
    return {
      name: tournament?.name,
      players: tournament?.players?.map((player) => player.name) || [],
      pairCount: tournament?.pairs?.length || 0,
    };
  })()`);
  if (
    saved.name !== ownTournamentName ||
    saved.pairCount !== 2 ||
    saved.players.length !== ownPlayerNames.length ||
    !ownPlayerNames.every((name) => saved.players.includes(name))
  ) {
    throw new Error(`The ${privacyRole} account did not save its own complete tournament and players: ${JSON.stringify(saved)}.`);
  }

  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-overview\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `document.body.innerText.includes(${JSON.stringify(ownTournamentName)})`,
    true,
    `The ${privacyRole} account did not display its own saved tournament`,
  );
  await verifyPrivateValuesAreAbsent(
    webSocketUrl,
    peerPrivateValues,
    privacyRole === 'first' ? 'second' : 'first',
  );
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-participants\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const text = document.body.innerText;
      return ${JSON.stringify(ownPlayerNames)}.every((name) => text.includes(name));
    })()`,
    true,
    `The ${privacyRole} account did not display all of its own saved players`,
  );
  await verifyPrivateValuesAreAbsent(
    webSocketUrl,
    peerPrivateValues,
    privacyRole === 'first' ? 'second' : 'first',
  );
  await waitForConcurrentPrivacyPeerCheck();
  console.log(`The ${privacyRole} standard Windows account displayed its own tournament and players and could not access the other account's data while both apps were open.`);
}

async function verifyShortcutPrivacySession(webSocketUrl, ownTournamentName, ownPlayerNames, otherTournamentName, otherPlayerNames) {
  const saved = await evaluatePage(webSocketUrl, `(() => {
    const tournament = ${activeTournamentExpression()};
    return {
      name: tournament?.name,
      players: tournament?.players?.map((player) => player.name) || [],
    };
  })()`);
  if (
    saved.name !== ownTournamentName ||
    saved.players.length !== ownPlayerNames.length ||
    !ownPlayerNames.every((name) => saved.players.includes(name))
  ) {
    throw new Error(
      `The ${privacyRole} account did not reopen its own tournament from its Start Menu shortcut: ${JSON.stringify(saved)}.`,
    );
  }
  await waitForPageValue(
    webSocketUrl,
    `document.body.innerText.includes(${JSON.stringify(ownTournamentName)})`,
    true,
    `The ${privacyRole} account's Start Menu shortcut did not display its own tournament`,
  );
  await verifyPrivateValuesAreAbsent(webSocketUrl, [otherTournamentName, ...otherPlayerNames], privacyRole === 'first' ? 'second' : 'first');
  await evaluatePage(webSocketUrl, "document.querySelector('[data-testid=\"link-participants\"]')?.click()");
  await waitForPageValue(
    webSocketUrl,
    `(() => {
      const text = document.body.innerText;
      return ${JSON.stringify(ownPlayerNames)}.every((name) => text.includes(name));
    })()`,
    true,
    `The ${privacyRole} account's Start Menu shortcut did not display its own players`,
  );
  await verifyPrivateValuesAreAbsent(webSocketUrl, [otherTournamentName, ...otherPlayerNames], privacyRole === 'first' ? 'second' : 'first');
  console.log(`The ${privacyRole} account's Start Menu shortcut reopened its own tournament and players without exposing the other account's data.`);
}

let appProcess;
let appPage;
let activeShortcutPath;
let accountDesktopShortcutPath;
let accountStartMenuShortcutPath;
let incompleteUpdateDirectory;
let oldZipAppDirectory;
let oldZipAppSnapshot;
let smokeFailed = false;
let peerFailureMonitor;
if (concurrentPrivacySmoke) {
  const peerRole = privacyRole === 'first' ? 'second' : 'first';
  const peerFailurePath = join(privacyRendezvousDirectory, `${peerRole}.failed`);
  let checkingPeerFailure = false;
  peerFailureMonitor = setInterval(async () => {
    if (checkingPeerFailure || concurrentPeerFailureMessage) return;
    checkingPeerFailure = true;
    try {
      const failure = await readFile(peerFailurePath, 'utf8');
      concurrentPeerFailureMessage =
        `The other standard Windows account failed its concurrent privacy check: ${failure || 'no failure details were recorded.'}`;
      console.error(concurrentPeerFailureMessage);
      if (appProcess) {
        const result = spawnSync(
          'taskkill',
          ['/PID', String(appProcess.applicationPid || appProcess.pid), '/T', '/F'],
          { stdio: 'ignore', windowsHide: true },
        );
        if (result.error) {
          console.error(`Could not stop this account's app after peer failure: ${result.error.message}`);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        concurrentPeerFailureMessage =
          `Could not read the other account's concurrent privacy status: ${error.message}`;
        console.error(concurrentPeerFailureMessage);
        if (appProcess) {
          spawnSync(
            'taskkill',
            ['/PID', String(appProcess.applicationPid || appProcess.pid), '/T', '/F'],
            { stdio: 'ignore', windowsHide: true },
          );
        }
      }
    } finally {
      checkingPeerFailure = false;
    }
  }, 250);
  peerFailureMonitor.unref();
}
try {
  if (zipLongPathSmoke) {
    try {
      await stat(executablePath);
    } catch (error) {
      throw new Error(
        `The near-limit ZIP extraction check failed because the executable could not be accessed at ${executablePath}: ${error.message}`,
      );
    }
    console.log(
      'Testing a standalone ZIP executable path at the 259-character boundary (traditional Windows limit: 260).',
    );
  }
  if (standardUserSmoke) {
    verifyStandardUserContext();
    await prepareStandardUserProfile();
  }
  if (unicodeProfileSmoke) await verifyUnicodeProfileContext();
  if (profileWithSpacesSmoke) await verifyProfileWithSpacesContext();
  if (unicodeZipSessionSmoke || unicodeZipUpdateResumeSmoke) await verifyUnicodeZipSessionPath();
  if (unicodeZipUpdateSmoke) await verifyUnicodeZipUpdatePaths();
  if (shortcutPrivacySmoke) prepareAccountShortcuts();
  if (zipFailedReplacementSmoke) {
    await verifyFailedZipReplacementRecovery();
  } else if (zipDeniedAccessSmoke) {
    await verifyDeniedZipAccess();
  } else {
  if (zipLongPathSmoke) {
    try {
      appProcess = launchApp();
      appPage = await waitForAppPage(appProcess);
    } catch (error) {
      throw new Error(
        `The near-limit ZIP launch failed at the 259-character executable-path boundary (${executablePath}): ${error.message}`,
        { cause: error },
      );
    }
    try {
      await verifyInitialOverview(appPage.webSocketDebuggerUrl);
    } catch (error) {
      throw new Error(
        `The near-limit ZIP overview check failed at the 259-character executable-path boundary (${executablePath}): ${error.message}`,
        { cause: error },
      );
    }
  } else {
    appProcess = launchApp();
    appPage = await waitForAppPage(appProcess);
    await verifyRunningAppVersion(appPage.webSocketDebuggerUrl, expectedZipVersion, expectedArchiveName);
    await verifyInitialOverview(appPage.webSocketDebuggerUrl);
  }

  if (installedShortcutSmoke) {
    savedTournamentName = shortcutProfileTournamentName;
    savedPairs.splice(0, savedPairs.length,
      shortcutProfilePlayerNames.slice(0, 2),
      shortcutProfilePlayerNames.slice(2),
    );
    savedPlayerNames.splice(0, savedPlayerNames.length, ...shortcutProfilePlayerNames);
    await createSmokeTournament(appPage.webSocketDebuggerUrl);
    await verifyShortcutTournamentStorage();
    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;
    activeShortcutPath = accountDesktopShortcutPath;
    appProcess = launchApp();
    appPage = await waitForAppPage(appProcess);
    await verifyInitialOverview(appPage.webSocketDebuggerUrl);
    await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl, { verifyRecovery: false });
    console.log("The Desktop shortcut reopened the Unicode-and-space profile's own tournament and players.");
    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;
    activeShortcutPath = accountStartMenuShortcutPath;
    appProcess = launchApp();
    appPage = await waitForAppPage(appProcess);
    await verifyInitialOverview(appPage.webSocketDebuggerUrl);
    await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl, { verifyRecovery: false });
    console.log("The Start Menu shortcut reopened the Unicode-and-space profile's own tournament and players.");
    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;
  } else if (zipSmoke && !zipConcurrentPrivacySmoke) {
    console.log(
      `The standalone ZIP app launched from ${executablePath} and displayed the initial tournament overview.`,
    );
    if (zipIsolationSmoke) {
      if (!standardUserSmoke) {
        throw new Error('The ZIP account-isolation smoke test requires a standard Windows user.');
      }
      await verifyFirstUsersTournamentIsNotVisible(appPage.webSocketDebuggerUrl);
      savedTournamentName = secondAccountTournamentName;
      savedPairs[0] = [secondAccountPlayerNames[0], secondAccountPlayerNames[1]];
      savedPairs[1] = [secondAccountPlayerNames[2], secondAccountPlayerNames[3]];
      savedPlayerNames.splice(0, savedPlayerNames.length, ...savedPairs.flat());
      await createSmokeTournament(appPage.webSocketDebuggerUrl);
      await createRecoveryCopyThroughImport(appPage.webSocketDebuggerUrl);
      await terminateAppAbruptly(appProcess);
      appProcess = undefined;
      appProcess = launchApp();
      appPage = await waitForAppPage(appProcess);
      await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
      console.log('The second standard Windows account saved and reopened its own tournament and recovery copy.');
    } else if (unicodeZipUpdateResumeSmoke) {
      savedTournamentName = unicodeProfileTournamentName;
      savedPairs.splice(0, savedPairs.length,
        unicodeProfilePlayerNames.slice(0, 2),
        unicodeProfilePlayerNames.slice(2),
      );
      savedPlayerNames.splice(0, savedPlayerNames.length, ...savedPairs.flat());
      await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl, { verifyRecovery: false });
      console.log('After the Windows profile was reloaded, the final Unicode-folder ZIP displayed the saved tournament, schedule, and completed result.');
    } else if (zipExistingSmoke || zipReturnSmoke || zipSecondReturnSmoke) {
      if (zipSecondReturnSmoke) {
        savedTournamentName = `${secondAccountTournamentName} replacement`;
        recoveryTournamentName = secondAccountTournamentName;
        savedPairs[0] = [secondAccountPlayerNames[0], secondAccountPlayerNames[1]];
        savedPairs[1] = [secondAccountPlayerNames[2], secondAccountPlayerNames[3]];
        savedPlayerNames.splice(0, savedPlayerNames.length, ...savedPairs.flat());
      } else if (zipExistingSmoke) {
        savedTournamentName = firstAccountTournamentName;
        recoveryTournamentName = firstAccountTournamentName;
      } else {
        savedTournamentName = `${firstAccountTournamentName} replacement`;
        recoveryTournamentName = firstAccountTournamentName;
      }
      await selectTournamentWorkspaceByName(appPage.webSocketDebuggerUrl, savedTournamentName);
      await setRecoveryTargetByName(appPage.webSocketDebuggerUrl);
      await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
      if (zipReturnSmoke) await verifySecondUsersTournamentIsNotVisible(appPage.webSocketDebuggerUrl);
      if (zipSecondReturnSmoke) await verifyFirstUsersTournamentIsNotVisible(appPage.webSocketDebuggerUrl);
      if (zipReturnSmoke) {
        await verifyAccountBackupExport(
          appPage.webSocketDebuggerUrl,
          `${firstAccountTournamentName} replacement`,
          firstAccountPlayerNames,
          [secondAccountTournamentName, ...secondAccountPlayerNames],
        );
      }
      if (zipSecondReturnSmoke) {
        await verifyAccountBackupExport(
          appPage.webSocketDebuggerUrl,
          `${secondAccountTournamentName} replacement`,
          secondAccountPlayerNames,
          [firstAccountTournamentName, ...firstAccountPlayerNames],
        );
      }
      console.log(
        zipReturnSmoke
          ? 'After a fresh sign-in, the first account retained its tournament and could not see the second account’s data.'
          : zipSecondReturnSmoke
            ? 'After a fresh sign-in, the second account retained its tournament and could not see the first account’s data.'
            : zipExistingSmoke
              ? 'After replacing the ZIP app files, the standard user retained the saved tournament, schedule, completed match result, and recovery copy.'
              : 'After a fresh sign-in, the ZIP app retained the saved tournament and recovery copy.',
      );
    } else if (zipUnicodeStorageSmoke) {
      savedTournamentName = zipUnicodeTournamentName;
      savedPairs[0] = zipUnicodePlayerNames.slice(0, 2);
      savedPairs[1] = zipUnicodePlayerNames.slice(2);
      savedPlayerNames.splice(0, savedPlayerNames.length, ...zipUnicodePlayerNames);
      await createSmokeTournament(appPage.webSocketDebuggerUrl);
      await createRecoveryCopyThroughImport(appPage.webSocketDebuggerUrl);
      await terminateAppAbruptly(appProcess);
      appProcess = undefined;

      appProcess = launchApp();
      appPage = await waitForAppPage(appProcess);
      await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
      await verifyUnicodeTournamentNamesAfterRestart(appPage.webSocketDebuggerUrl);
      console.log('The ZIP app reopened the exact non-ASCII tournament and player names after an abrupt restart.');

      await prepareProfileStorageWriteFailure();
      await evaluatePage(
        appPage.webSocketDebuggerUrl,
        "document.querySelector('[data-testid=\"button-new-tournament\"]')?.click()",
      );
      await fillInput(
        appPage.webSocketDebuggerUrl,
        '[data-testid="input-new-tournament-name"]',
        failedWriteTournamentName,
      );
      await evaluatePage(
        appPage.webSocketDebuggerUrl,
        "document.querySelector('[data-testid=\"button-create-tournament\"]')?.click()",
      );
      await verifyDesktopStorageWriteError(appPage.webSocketDebuggerUrl);
      const retainedSnapshot = await readFile(profileStorageBackupPath, 'utf8');
      if (
        retainedSnapshot !== profileStorageBeforeFailure ||
        retainedSnapshot.includes(failedWriteTournamentName)
      ) {
        throw new Error('The ZIP app changed or claimed to save the tournament after its profile-storage write failed.');
      }
      await stopApp(appProcess, appPage.webSocketDebuggerUrl);
      appProcess = undefined;
      console.log('A failed profile write showed a clear unsaved-change warning and preserved the prior tournament file.');
    } else if (standardUserSmoke) {
      if (unicodeProfileSmoke) {
        savedTournamentName = unicodeProfileTournamentName;
        savedPairs[0] = [unicodeProfilePlayerNames[0], unicodeProfilePlayerNames[1]];
        savedPairs[1] = [unicodeProfilePlayerNames[2], unicodeProfilePlayerNames[3]];
        savedPlayerNames.splice(0, savedPlayerNames.length, ...savedPairs.flat());
      }
      await createSmokeTournament(appPage.webSocketDebuggerUrl);
      console.log('The standard user saved a tournament, schedule, and completed match result from the ZIP app.');

      await createRecoveryCopyThroughImport(appPage.webSocketDebuggerUrl, { sameName: zipUpdateSmoke });
      if (zipUpdateSmoke) await createOlderRecoveryVersion(appPage.webSocketDebuggerUrl);
      await terminateAppAbruptly(appProcess);
      appProcess = undefined;

      appProcess = launchApp();
      appPage = await waitForAppPage(appProcess);
      await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
      console.log(
        'The standard user reopened the ZIP app after unexpected termination with the saved tournament, result, and recovery copy.',
      );

      if (zipUpdateSmoke) {
        if (unicodeZipUpdateSmoke) {
          unicodeOldAppVersion = await readPackagedAppVersion(executablePath);
          unicodeUpdatedAppVersion = await readPackagedAppVersion(updatedZipExecutablePath);
          if (secondUpdatedZipExecutablePath) {
            unicodeSecondUpdatedAppVersion = await readPackagedAppVersion(secondUpdatedZipExecutablePath);
          }
          await createUnicodeZipSecondaryWorkspace(appPage.webSocketDebuggerUrl);
          await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
        }
        preUpdateBackup = await createPreUpdateBackup(appPage.webSocketDebuggerUrl);
        if (unicodeZipUpdateSmoke) {
          const backupFixtureSnapshot = await snapshotZipUpdateWorkspaces(appPage.webSocketDebuggerUrl);
          const activeWorkspace = backupFixtureSnapshot?.workspaces?.find(
            (workspace) => workspace.id === backupFixtureSnapshot.activeId,
          );
          if (!activeWorkspace || activeWorkspace.pairCount !== savedPairs.length) {
            throw new Error(
              `The Unicode ZIP update snapshot did not include the completed pre-update backup fixture: ${JSON.stringify(activeWorkspace)}.`,
            );
          }
          zipUpdateWorkspaceSnapshot = backupFixtureSnapshot;
        }
      }
      await stopApp(appProcess, appPage.webSocketDebuggerUrl);
      appProcess = undefined;

      if (zipUpdateSmoke) {
        oldZipAppDirectory = dirname(executablePath);
        oldZipAppSnapshot = await snapshotZipAppDirectory(oldZipAppDirectory);
        incompleteUpdateDirectory = await simulateInterruptedZipExtraction();
        await verifyOldZipAppFallback(oldZipAppDirectory, oldZipAppSnapshot);

        appProcess = launchApp();
        appPage = await waitForAppPage(appProcess);
        await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
        console.log(
          'The original ZIP app remained launchable after an interrupted update extraction, with tournament data intact.',
        );

        await stopApp(appProcess, appPage.webSocketDebuggerUrl);
        appProcess = undefined;
        if (unicodeZipUpdateSmoke) {
          await simulateInterruptedUnicodeZipFileReplacement(unicodeOldAppVersion);
          oldZipAppSnapshot = await snapshotZipAppDirectory(oldZipAppDirectory);
        }
        await rm(incompleteUpdateDirectory, { recursive: true, force: true });
        incompleteUpdateDirectory = undefined;
        executablePath = updatedZipExecutablePath;
      }

      appProcess = launchApp();
      appPage = await waitForAppPage(appProcess);
      await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
      if (unicodeZipUpdateSmoke) {
        await verifyRunningAppVersion(
          appPage.webSocketDebuggerUrl,
          unicodeUpdatedAppVersion,
          'the updated Unicode-folder ZIP',
        );
        await verifyUnicodeZipUpdateWorkspaces(appPage.webSocketDebuggerUrl);
        if (secondUpdatedZipExecutablePath) {
          await stopApp(appProcess, appPage.webSocketDebuggerUrl);
          appProcess = undefined;
          executablePath = secondUpdatedZipExecutablePath;
          appProcess = launchApp();
          appPage = await waitForAppPage(appProcess);
          await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
          await verifyRunningAppVersion(
            appPage.webSocketDebuggerUrl,
            unicodeSecondUpdatedAppVersion,
            'the second updated Unicode-folder ZIP',
          );
          await verifyUnicodeZipUpdateWorkspaces(appPage.webSocketDebuggerUrl);
          console.log('The tournament, schedule, and completed result survived both successive Unicode-folder ZIP updates.');
        }
      }
      if (zipUpdateSmoke) {
        await restoreRecoveryCopyAfterUpdate(appPage.webSocketDebuggerUrl);
        await restoreReplacementRecoveryCopyAfterUpdate(appPage.webSocketDebuggerUrl);
        await importPreUpdateBackup(appPage.webSocketDebuggerUrl, preUpdateBackup);
        await stopApp(appProcess, appPage.webSocketDebuggerUrl);
        appProcess = undefined;
        appProcess = launchApp();
        appPage = await waitForAppPage(appProcess);
        await verifyImportedPreUpdateBackupAfterRestart(appPage.webSocketDebuggerUrl, preUpdateBackup);
        await restoreDisplacedTournamentAfterOlderBackupImport(appPage.webSocketDebuggerUrl);
        await verifyOldZipAppFallback(oldZipAppDirectory, oldZipAppSnapshot);
        await stopApp(appProcess, appPage.webSocketDebuggerUrl);
        appProcess = undefined;
        executablePath = join(oldZipAppDirectory, basename(executablePath));
        appProcess = launchApp();
        appPage = await waitForAppPage(appProcess);
        await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
        console.log('The previous ZIP app still launches with the tournament data after the new version was verified.');
      }
      console.log(
        zipUpdateSmoke
          ? 'The standard user launched the separately extracted ZIP app with the saved tournament and completed match result; the old app folder was left untouched.'
          : 'The standard user reopened the ZIP app with the saved tournament and completed match result.',
      );
      if (!zipUpdateSmoke) {
        await verifyRecoveryHistoryArchiveInExplorer(appPage.webSocketDebuggerUrl);
      }
    }
  } else if (windowsSessionSaveSmoke) {
    await createSmokeTournament(appPage.webSocketDebuggerUrl);
    console.log('The standard Windows account saved the tournament and players before its profile session ended.');
    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;
  } else if (installedCorruptStorageSmoke) {
    await createSmokeTournament(appPage.webSocketDebuggerUrl);
    const storageDirectory = process.env.APPDATA;
    if (!storageDirectory || !win32.isAbsolute(storageDirectory)) {
      throw new Error('The installed-app corruption check could not resolve the standard user’s roaming app-data folder.');
    }
    const storagePath = join(storageDirectory, 'Tischtennis-Turnier', 'tournament-storage.json');
    const savedSnapshot = await readFile(storagePath, 'utf8');
    const parsedSnapshot = JSON.parse(savedSnapshot);
    if (
      parsedSnapshot?.format !== 'tt-turnier-desktop-storage' ||
      !Object.values(parsedSnapshot.entries || {}).some((value) => {
        try { return JSON.parse(value)?.name === savedTournamentName; } catch { return false; }
      })
    ) {
      throw new Error('The installed app did not durably save the smoke tournament before closing.');
    }
    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;
    const damagedSnapshot = '{damaged native tournament snapshot';
    await writeFile(storagePath, damagedSnapshot, 'utf8');

    appProcess = launchApp();
    appPage = await waitForAppPage(appProcess);
    await verifyDesktopStorageError(appPage.webSocketDebuggerUrl);
    if ((await readFile(storagePath, 'utf8')) !== damagedSnapshot) {
      throw new Error('The installed app changed the damaged native snapshot instead of preserving it.');
    }
    console.log('The installed app blocked access after snapshot damage, showed a clear storage error, and preserved the damaged file.');
  } else if (windowsSessionResumeSmoke) {
    await verifyTournamentAfterWindowsSessionRestart(appPage.webSocketDebuggerUrl);
  } else if (installedIsolationSmoke) {
    await verifyFirstUsersTournamentIsNotVisible(appPage.webSocketDebuggerUrl);
    console.log('The second standard Windows account cannot see the installed app tournament or players saved by the first account.');
  } else if (concurrentPrivacySmoke) {
    const ownTournamentName = zipConcurrentPrivacySmoke
      ? privacyRole === 'first' ? concurrentZipFirstTournamentName : concurrentZipSecondTournamentName
      : privacyRole === 'first' ? concurrentFirstTournamentName : concurrentSecondTournamentName;
    const ownPlayerNames = zipConcurrentPrivacySmoke
      ? privacyRole === 'first' ? concurrentZipFirstPlayerNames : concurrentZipSecondPlayerNames
      : privacyRole === 'first' ? concurrentFirstPlayerNames : concurrentSecondPlayerNames;
    const otherTournamentName = zipConcurrentPrivacySmoke
      ? privacyRole === 'first' ? concurrentZipSecondTournamentName : concurrentZipFirstTournamentName
      : privacyRole === 'first' ? concurrentSecondTournamentName : concurrentFirstTournamentName;
    const otherPlayerNames = zipConcurrentPrivacySmoke
      ? privacyRole === 'first' ? concurrentZipSecondPlayerNames : concurrentZipFirstPlayerNames
      : privacyRole === 'first' ? concurrentSecondPlayerNames : concurrentFirstPlayerNames;
    savedTournamentName = ownTournamentName;
    savedPairs[0] = ownPlayerNames.slice(0, 2);
    savedPairs[1] = ownPlayerNames.slice(2);
    savedPlayerNames.splice(0, savedPlayerNames.length, ...ownPlayerNames);
    if (zipConcurrentPrivacyResumeSmoke) {
      console.log(
        `Reopened the ${privacyRole} account's portable ZIP app from ${executablePath} after the first app session closed.`,
      );
    } else {
      await createSmokeTournament(appPage.webSocketDebuggerUrl);
    }
    await waitForConcurrentPrivacyPeer();
    await verifyConcurrentPrivacySession(
      appPage.webSocketDebuggerUrl,
      ownTournamentName,
      ownPlayerNames,
      otherTournamentName,
      otherPlayerNames,
    );
    if (shortcutPrivacySmoke) {
      await stopApp(appProcess, appPage.webSocketDebuggerUrl);
      appProcess = undefined;
      activeShortcutPath = accountStartMenuShortcutPath;
      appProcess = launchApp();
      appPage = await waitForAppPage(appProcess);
      await verifyInitialOverview(appPage.webSocketDebuggerUrl);
      await verifyShortcutPrivacySession(
        appPage.webSocketDebuggerUrl,
        ownTournamentName,
        ownPlayerNames,
        otherTournamentName,
        otherPlayerNames,
      );
    }
  } else if (unicodeZipSessionSaveSmoke) {
    savedTournamentName = unicodeZipSessionTournamentName;
    savedPairs.splice(0, savedPairs.length,
      unicodeZipSessionPlayerNames.slice(0, 2),
      unicodeZipSessionPlayerNames.slice(2, 4),
      unicodeZipSessionPlayerNames.slice(4, 6),
    );
    savedPlayerNames.splice(0, savedPlayerNames.length, ...unicodeZipSessionPlayerNames);
    await createSmokeTournament(appPage.webSocketDebuggerUrl);
    if (!savedPendingMatchSnapshot) {
      throw new Error('The Japanese-name ZIP sign-out check requires an unfinished scheduled match.');
    }
    await createRecoveryCopyThroughImport(appPage.webSocketDebuggerUrl, { sameName: true });
    windowsSessionExpectedSnapshot = await captureWindowsSessionTournamentSnapshot(appPage.webSocketDebuggerUrl);
    savedPendingMatchSnapshot = windowsSessionExpectedSnapshot.pendingMatch;
    if (!savedPendingMatchSnapshot) {
      throw new Error('Saving the Japanese-name ZIP tournament did not retain its unfinished scheduled match.');
    }
    await writeFile(
      join(process.cwd(), 'unicode-zip-session-expected.json'),
      JSON.stringify(windowsSessionExpectedSnapshot),
      'utf8',
    );
    console.log('The standard user saved Japanese tournament and player names, a completed result, and an unfinished match from the Unicode-folder ZIP app.');
    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;
  } else if (unicodeZipSessionResumeSmoke) {
    savedTournamentName = unicodeZipSessionTournamentName;
    recoveryTournamentName = unicodeZipSessionTournamentName;
    savedPairs.splice(0, savedPairs.length,
      unicodeZipSessionPlayerNames.slice(0, 2),
      unicodeZipSessionPlayerNames.slice(2, 4),
      unicodeZipSessionPlayerNames.slice(4, 6),
    );
    savedPlayerNames.splice(0, savedPlayerNames.length, ...unicodeZipSessionPlayerNames);
    await setRecoveryTargetByName(appPage.webSocketDebuggerUrl);
    windowsSessionExpectedSnapshot = JSON.parse(
      await readFile(join(process.cwd(), 'unicode-zip-session-expected.json'), 'utf8'),
    );
    savedPendingMatchSnapshot = windowsSessionExpectedSnapshot.pendingMatch;
    if (!savedPendingMatchSnapshot) {
      throw new Error('The Japanese-name ZIP session fixture does not contain an unfinished scheduled match.');
    }
    await verifyTournamentAfterWindowsSessionRestart(appPage.webSocketDebuggerUrl);
    await verifyRecoveryCopy(appPage.webSocketDebuggerUrl);
    console.log('The reopened Windows profile retained the recovery copy and left saved data unchanged after cancelling its preview.');
  } else {
    await createSmokeTournament(appPage.webSocketDebuggerUrl);
    console.log('The installed app saved the tournament, schedule, and completed match result.');

    await createRecoveryCopyThroughImport(appPage.webSocketDebuggerUrl, { sameName: true });
    await createOlderRecoveryVersion(appPage.webSocketDebuggerUrl);
    await terminateAppAbruptly(appProcess);
    appProcess = undefined;

    appProcess = launchApp();
    appPage = await waitForAppPage(appProcess);
    await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
    console.log('The installed app reopened after unexpected termination with the saved tournament, result, and recovery copy.');

    preUpdateBackup = await createPreUpdateBackup(appPage.webSocketDebuggerUrl);
    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;

    const previousExecutableHash = await rejectInterruptedInstalledAppUpdate();
    await stat(executablePath);
    if ((await sha256File(executablePath)) !== previousExecutableHash) {
      throw new Error('The rejected update changed the previous Windows app executable.');
    }
    await verifyInstalledShortcuts('after a rejected update');

    await updateInstalledAppInPlace();
    appProcess = launchApp();
    appPage = await waitForAppPage(appProcess);
    await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
    await restoreRecoveryCopyAfterUpdate(appPage.webSocketDebuggerUrl);
    await restoreReplacementRecoveryCopyAfterUpdate(appPage.webSocketDebuggerUrl);
    console.log('The installed app update preserved the tournament, result, and recovery copy.');

    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;
    await verifyInstalledShortcuts('after the successful in-place update');

    await reinstallInstalledApp();
    await verifyInstalledShortcuts('after uninstall and reinstall', alternateInstallDirectory);
    appProcess = launchApp();
    appPage = await waitForAppPage(appProcess);
    await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl);
    console.log('The tournament, scheduled match, and result remained available after uninstall and reinstall.');
    await importPreUpdateBackup(appPage.webSocketDebuggerUrl, preUpdateBackup);
    await stopApp(appProcess, appPage.webSocketDebuggerUrl);
    appProcess = undefined;
    appProcess = launchApp();
    appPage = await waitForAppPage(appProcess);
    await verifyImportedPreUpdateBackupAfterRestart(appPage.webSocketDebuggerUrl, preUpdateBackup);
    await restoreDisplacedTournamentAfterOlderBackupImport(appPage.webSocketDebuggerUrl);
  }
  }
} catch (error) {
  smokeFailed = true;
  if (concurrentPrivacySmoke) {
    try {
      await writeFile(join(privacyRendezvousDirectory, `${privacyRole}.failed`), error.message, { flag: 'wx' });
    } catch (markerError) {
      console.error(`Could not notify the other account about this test failure: ${markerError.message}`);
    }
  }
  console.error(`Windows smoke application output (last 8000 characters): ${appProcess?.startupDiagnostics || 'No application output was captured.'}`);
  console.error(`Windows smoke process context: ${appProcess ? describeWindowsStartup(appProcess.applicationPid || appProcess.pid) : 'No active app process.'}`);
  throw error;
} finally {
  if (peerFailureMonitor) clearInterval(peerFailureMonitor);
  try {
    if (appProcess) await stopApp(appProcess, appPage?.webSocketDebuggerUrl);
    if (concurrentPrivacySmoke && !smokeFailed) {
      await writeFile(join(privacyRendezvousDirectory, `${privacyRole}.completed`), 'completed', { flag: 'wx' });
    }
  } finally {
    if (profileStorageBackupPath) {
      await restoreProfileStorageAfterWriteFailure();
    }
    if (incompleteUpdateDirectory) {
      await rm(incompleteUpdateDirectory, { recursive: true, force: true });
    }
    if (preUpdateBackupDirectory) {
      await rm(preUpdateBackupDirectory, { recursive: true, force: true });
    }
    if (accountDesktopShortcutPath) await rm(accountDesktopShortcutPath, { force: true });
    if (accountStartMenuShortcutPath) await rm(accountStartMenuShortcutPath, { force: true });
  }
}
