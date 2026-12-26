import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('./windows-installer-smoke.mjs', import.meta.url), 'utf8');
const workflow = await readFile(new URL('../../../.github/workflows/windows-installer.yml', import.meta.url), 'utf8');
const parsing = source.slice(source.indexOf('const unicodeZipUpdateSmoke ='), source.indexOf('const debuggingUrl ='));
const app = 'C:\\tournament tools\\Tischtennis-Turnier.exe';
const updated = 'C:\\updated tools\\Tischtennis-Turnier.exe';
const installer = 'C:\\downloads\\Setup.exe';
const firstDirectory = 'C:\\first install';
const secondDirectory = 'C:\\second install';
const accountSmokeWorkflow = workflow.slice(
  workflow.indexOf('      - name: Verify separate-account installed-app, ZIP, and Unicode privacy'),
  workflow.indexOf('      - name: Verify Japanese-name ZIP tournament survives a Windows profile sign-out'),
);

function parse(args) {
  const context = vm.createContext({
    process: { argv: ['node', 'windows-installer-smoke.mjs', ...args] },
    resolve: win32.resolve,
    win32,
  });
  vm.runInContext(`${parsing}
    globalThis.configuration = { executablePath, zipSmoke, zipUpdateSmoke, unicodeZipUpdateSmoke, unicodeZipUpdateResumeSmoke, zipFailedReplacementSmoke,
      windowsSessionSmoke,
      windowsSessionSaveSmoke, windowsSessionResumeSmoke, unicodeZipSessionSmoke,
      unicodeZipSessionSaveSmoke, unicodeZipSessionResumeSmoke, installedCorruptStorageSmoke,
      installedIsolationSmoke, zipUnicodeStorageSmoke, concurrentPrivacySmoke,
      installedShortcutSmoke,
      zipDeniedAccessSmoke,
      zipConcurrentPrivacySmoke, zipConcurrentPrivacyResumeSmoke, privacyRole, privacyRendezvousDirectory, shortcutPrivacySmoke, shortcutTemplatePath,
      startMenuShortcutTemplatePath, debuggingPort, standardUserSmoke, unicodeProfileSmoke,
      profileWithSpacesSmoke, installerPath, installDirectory, alternateInstallDirectory, updatedZipExecutablePath,
      secondUpdatedZipExecutablePath, failedReplacementBackupDirectory, expectedZipVersion, expectedArchiveName };`, context);
  return context.configuration;
}

for (const mode of ['--windows-session-save', '--windows-session-resume']) {
  test(`${mode} needs only the app path and standard-account flag, not installer folders`, () => {
    const configuration = parse([mode, app, '--standard-user']);
    assert.equal(configuration.executablePath, app);
    assert.equal(configuration.windowsSessionSmoke, true);
    assert.equal(configuration.standardUserSmoke, true);
    assert.equal(configuration.windowsSessionSaveSmoke, mode.endsWith('save'));
    assert.equal(configuration.windowsSessionResumeSmoke, mode.endsWith('resume'));
  });
}

test('installed-app corruption mode needs a standard account and only the installed executable', () => {
  const configuration = parse(['--installed-corrupt-storage', app, '--standard-user']);
  assert.equal(configuration.executablePath, app);
  assert.equal(configuration.windowsSessionSmoke, true);
  assert.equal(configuration.installedCorruptStorageSmoke, true);
  assert.equal(configuration.standardUserSmoke, true);
  assert.throws(() => parse(['--installed-corrupt-storage', app]), /Pass --zip/);
});

test('the Windows workflow runs the damaged-snapshot check in a temporary user profile', () => {
  const step = workflow.slice(
    workflow.indexOf('      - name: Show a storage error for a damaged installed tournament snapshot'),
    workflow.indexOf('      - name: Verify installed tournament survives a Japanese Windows profile sign-out'),
  );
  assert.match(step, /New-LocalUser/);
  assert.match(step, /--installed-corrupt-storage/);
  assert.match(step, /Remove-LocalUser/);
});

test('the Windows installer smoke launches both shortcuts after update and reinstall', () => {
  assert.match(source, /verifyInstalledShortcuts\('after the successful in-place update'\)/);
  assert.match(source, /verifyInstalledShortcuts\('after uninstall and reinstall', alternateInstallDirectory\)/);
  const start = workflow.indexOf('      - name: Verify reinstalled shortcuts from a Unicode-and-space standard-user profile');
  const end = workflow.indexOf('      - name: Upload Windows smoke logs after failure', start);
  const step = workflow.slice(start, end);
  assert.match(step, /--installed-shortcuts/);
  assert.match(step, /--unicode-profile --profile-with-spaces/);
  assert.match(step, /New-LocalUser/);
});

test('installed-app isolation requires a standard Windows account and only the installed executable', () => {
  const configuration = parse(['--installed-isolated', app, '--standard-user']);
  assert.equal(configuration.executablePath, app);
  assert.equal(configuration.windowsSessionSmoke, true);
  assert.equal(configuration.installedIsolationSmoke, true);
  assert.equal(configuration.standardUserSmoke, true);
  assert.throws(() => parse(['--installed-isolated', app]), /Pass --zip/);
});

test('installed shortcut checks require both installer templates and a Unicode-space standard profile', () => {
  const desktopShortcut = 'C:\\smoke logs\\installer desktop shortcut.lnk';
  const startMenuShortcut = 'C:\\smoke logs\\installer Start Menu shortcut.lnk';
  const configuration = parse([
    '--installed-shortcuts',
    app,
    '--standard-user',
    '--unicode-profile',
    '--profile-with-spaces',
    '--shortcut-privacy',
    desktopShortcut,
    '--start-menu-shortcut-template',
    startMenuShortcut,
  ]);
  assert.equal(configuration.executablePath, app);
  assert.equal(configuration.installedShortcutSmoke, true);
  assert.equal(configuration.windowsSessionSmoke, true);
  assert.equal(configuration.standardUserSmoke, true);
  assert.equal(configuration.unicodeProfileSmoke, true);
  assert.equal(configuration.profileWithSpacesSmoke, true);
  assert.equal(configuration.shortcutTemplatePath, desktopShortcut);
  assert.equal(configuration.startMenuShortcutTemplatePath, startMenuShortcut);
  assert.throws(
    () => parse([
      '--installed-shortcuts',
      app,
      '--standard-user',
      '--shortcut-privacy',
      desktopShortcut,
      '--start-menu-shortcut-template',
      startMenuShortcut,
    ]),
    /Pass --zip/,
  );
});

test('Unicode-and-space account shortcuts reopen that account’s saved tournament and players', () => {
  const shortcutBranch = source.slice(
    source.indexOf('  if (installedShortcutSmoke) {', source.indexOf('let appProcess;')),
    source.indexOf('  } else if (zipSmoke && !zipConcurrentPrivacySmoke)'),
  );
  assert.match(shortcutBranch, /await createSmokeTournament\(appPage\.webSocketDebuggerUrl\)/);
  assert.match(shortcutBranch, /activeShortcutPath = accountDesktopShortcutPath/);
  assert.match(shortcutBranch, /activeShortcutPath = accountStartMenuShortcutPath/);
  assert.equal(
    [...shortcutBranch.matchAll(/await verifyTournamentAfterRestart\(appPage\.webSocketDebuggerUrl, \{ verifyRecovery: false \}\)/gu)].length,
    2,
  );
  assert.match(source, /Unicode shortcut profile smoke tournament/);
  assert.match(source, /Shortcut profile Herren Zwei/);
  assert.match(shortcutBranch, /await verifyShortcutTournamentStorage\(\)/);
  assert.match(source, /win32\.join\(profile, 'AppData', 'Roaming'\)/);
  assert.match(source, /The shortcut smoke tournament was not saved in the Unicode-and-space account's profile/);

  const workflowStart = workflow.indexOf(
    '      - name: Verify reinstalled shortcuts from a Unicode-and-space standard-user profile',
  );
  const workflowEnd = workflow.indexOf('      - name: Upload Windows smoke logs after failure', workflowStart);
  const workflowStep = workflow.slice(workflowStart, workflowEnd);
  assert.match(workflowStep, /\$accountName = "卓球 shortcut-/);
  assert.match(workflowStep, /--unicode-profile --profile-with-spaces/);
  assert.match(workflowStep, /Desktop shortcut reopened the Unicode-and-space profile's own tournament and players/);
  assert.match(workflowStep, /Start Menu shortcut reopened the Unicode-and-space profile's own tournament and players/);
});

test('shortcut data verification rejects another profile and an incomplete saved roster', async () => {
  const verification = source.slice(
    source.indexOf('async function verifyShortcutTournamentStorage()'),
    source.indexOf('async function verifyUnicodeZipSessionPath()'),
  );
  const profile = 'C:\\Users\\卓球 shortcut-smoke';
  const appData = win32.join(profile, 'AppData', 'Roaming');
  const snapshot = JSON.stringify({
    format: 'tt-turnier-desktop-storage',
    version: 1,
    entries: {
      tournament: JSON.stringify({
        name: 'Unicode shortcut profile smoke tournament',
        players: [
          'Shortcut profile Herren',
          'Shortcut profile Damen',
          'Shortcut profile Herren Zwei',
          'Shortcut profile Damen Zwei',
        ],
      }),
    },
  });
  const makeContext = (roamingPath, storedSnapshot) => vm.createContext({
    process: { env: { USERPROFILE: profile, APPDATA: roamingPath } },
    win32,
    join: win32.join,
    readFile: async (path, encoding) => {
      assert.equal(path, win32.join(roamingPath, 'Tischtennis-Turnier', 'tournament-storage.json'));
      assert.equal(encoding, 'utf8');
      return storedSnapshot;
    },
    shortcutProfileTournamentName: 'Unicode shortcut profile smoke tournament',
    shortcutProfilePlayerNames: [
      'Shortcut profile Herren',
      'Shortcut profile Damen',
      'Shortcut profile Herren Zwei',
      'Shortcut profile Damen Zwei',
    ],
    console: { log() {} },
  });
  const validContext = makeContext(appData, snapshot);
  vm.runInContext(`${verification}\nglobalThis.verify = verifyShortcutTournamentStorage;`, validContext);
  await validContext.verify();

  const wrongProfileContext = makeContext('C:\\Users\\another-user\\AppData\\Roaming', snapshot);
  vm.runInContext(`${verification}\nglobalThis.verify = verifyShortcutTournamentStorage;`, wrongProfileContext);
  await assert.rejects(wrongProfileContext.verify(), /not using the Unicode-and-space account's own roaming profile/);

  const incompleteContext = makeContext(appData, JSON.stringify({
    format: 'tt-turnier-desktop-storage',
    version: 1,
    entries: { tournament: 'unrelated profile data' },
  }));
  vm.runInContext(`${verification}\nglobalThis.verify = verifyShortcutTournamentStorage;`, incompleteContext);
  await assert.rejects(incompleteContext.verify(), /does not contain its own shortcut smoke tournament and players/);
});

test('simultaneous installed-app privacy mode requires a role, shared barrier, and standard account', () => {
  const directory = 'C:\\privacy barrier';
  for (const role of ['first', 'second']) {
    const configuration = parse(['--installed-concurrent-privacy', app, role, directory, '--standard-user']);
    assert.equal(configuration.executablePath, app);
    assert.equal(configuration.windowsSessionSmoke, true);
    assert.equal(configuration.concurrentPrivacySmoke, true);
    assert.equal(configuration.privacyRole, role);
    assert.equal(configuration.privacyRendezvousDirectory, directory);
    assert.equal(configuration.debuggingPort, role === 'first' ? 9231 : 9232);
  }
  assert.throws(
    () => parse(['--installed-concurrent-privacy', app, 'first', directory]),
    /Pass --zip/,
  );
  assert.throws(
    () => parse(['--installed-concurrent-privacy', app, 'admin', directory, '--standard-user']),
    /Pass --zip/,
  );
});

test('simultaneous portable-ZIP privacy mode is a standard-user ZIP check', () => {
  const directory = 'C:\\portable ZIP privacy barrier';
  for (const role of ['first', 'second']) {
    const configuration = parse(['--zip-concurrent-privacy', app, role, directory, '--standard-user']);
    assert.equal(configuration.executablePath, app);
    assert.equal(configuration.zipSmoke, true);
    assert.equal(configuration.windowsSessionSmoke, false);
    assert.equal(configuration.concurrentPrivacySmoke, true);
    assert.equal(configuration.zipConcurrentPrivacySmoke, true);
    assert.equal(configuration.privacyRole, role);
    assert.equal(configuration.privacyRendezvousDirectory, directory);
    assert.equal(configuration.debuggingPort, role === 'first' ? 9231 : 9232);
  }
  assert.throws(
    () => parse(['--zip-concurrent-privacy', app, 'first', directory]),
    /Pass --zip/,
  );
  assert.throws(
    () => parse(['--zip-concurrent-privacy', app, 'admin', directory, '--standard-user']),
    /Pass --zip/,
  );
});

test('portable-ZIP privacy resume mode reopens a saved account workspace as a standard user', () => {
  const directory = 'C:\\Unicode privacy restart barrier';
  for (const role of ['first', 'second']) {
    const configuration = parse(['--zip-concurrent-privacy-resume', app, role, directory, '--standard-user']);
    assert.equal(configuration.executablePath, app);
    assert.equal(configuration.zipSmoke, true);
    assert.equal(configuration.concurrentPrivacySmoke, true);
    assert.equal(configuration.zipConcurrentPrivacySmoke, true);
    assert.equal(configuration.zipConcurrentPrivacyResumeSmoke, true);
    assert.equal(configuration.privacyRole, role);
    assert.equal(configuration.privacyRendezvousDirectory, directory);
  }
  assert.throws(
    () => parse(['--zip-concurrent-privacy-resume', app, 'first', directory]),
    /Pass --zip/,
  );
  assert.throws(
    () => parse(['--zip-concurrent-privacy-resume', app, 'admin', directory, '--standard-user']),
    /Pass --zip/,
  );
});

test('shortcut privacy mode requires an installer shortcut template for the concurrent standard-user check', () => {
  const directory = 'C:\\privacy barrier';
  const desktopShortcut = 'C:\\smoke logs\\installer desktop shortcut.lnk';
  const startMenuShortcut = 'C:\\smoke logs\\installer Start Menu shortcut.lnk';
  for (const role of ['first', 'second']) {
    const configuration = parse([
      '--installed-concurrent-privacy',
      app,
      role,
      directory,
      '--standard-user',
      '--shortcut-privacy',
      desktopShortcut,
      '--start-menu-shortcut-template',
      startMenuShortcut,
    ]);
    assert.equal(configuration.shortcutPrivacySmoke, true);
    assert.equal(configuration.shortcutTemplatePath, desktopShortcut);
    assert.equal(configuration.startMenuShortcutTemplatePath, startMenuShortcut);
    assert.equal(configuration.windowsSessionSmoke, true);
  }
  assert.throws(
    () => parse([
      '--installed-concurrent-privacy',
      app,
      'first',
      directory,
      '--standard-user',
      '--shortcut-privacy',
      desktopShortcut,
    ]),
    /Pass --zip/,
  );
  assert.throws(
    () => parse([
      '--installed-isolated',
      app,
      '--standard-user',
      '--shortcut-privacy',
      desktopShortcut,
      '--start-menu-shortcut-template',
      startMenuShortcut,
    ]),
    /Pass --zip/,
  );
});

for (const mode of ['--unicode-zip-session-save', '--unicode-zip-session-resume']) {
  test(`${mode} accepts an extracted ZIP app path only for a standard user`, () => {
    const unicodeApp = 'C:\\tt-turnier-über_日本語\\Tischtennis-Turnier.exe';
    const configuration = parse([mode, unicodeApp, '--standard-user']);
    assert.equal(configuration.executablePath, unicodeApp);
    assert.equal(configuration.windowsSessionSmoke, true);
    assert.equal(configuration.unicodeZipSessionSmoke, true);
    assert.equal(configuration.unicodeZipSessionSaveSmoke, mode.endsWith('save'));
    assert.equal(configuration.unicodeZipSessionResumeSmoke, mode.endsWith('resume'));
    assert.equal(configuration.standardUserSmoke, true);
    assert.throws(() => parse([mode, unicodeApp]), /Pass --zip/);
  });
}

for (const mode of ['--zip', '--zip-isolated', '--zip-existing', '--zip-return', '--zip-second-return']) {
  test(`${mode} keeps its standard-account argument contract`, () => {
    const configuration = parse([mode, app, '--standard-user']);
    assert.equal(configuration.executablePath, app);
    assert.equal(configuration.zipSmoke, true);
    assert.equal(configuration.windowsSessionSmoke, false);
  });
}

test('the Unicode-data and failed-write ZIP mode requires a standard Windows user', () => {
  const configuration = parse(['--zip-unicode-storage', app, '--standard-user']);
  assert.equal(configuration.executablePath, app);
  assert.equal(configuration.zipSmoke, true);
  assert.equal(configuration.zipUnicodeStorageSmoke, true);
  assert.equal(configuration.standardUserSmoke, true);
  assert.throws(() => parse(['--zip-unicode-storage', app]), /Pass --zip/);
});

test('denied ZIP access mode requires an extracted app path and a standard Windows user', () => {
  const configuration = parse(['--zip-denied-access', app, '--standard-user']);
  assert.equal(configuration.executablePath, app);
  assert.equal(configuration.zipSmoke, true);
  assert.equal(configuration.zipDeniedAccessSmoke, true);
  assert.equal(configuration.standardUserSmoke, true);
  assert.throws(() => parse(['--zip-denied-access', app]), /Pass --zip/);
  assert.match(source, /Confirmed expected standard-user ZIP access denial in folder/);
  assert.match(source, /error\.code !== 'EACCES' && error\.code !== 'EPERM'/);
});

test('denied ZIP access reports the exact blocked folder and rejects unexpected access', async () => {
  const helper = source.slice(
    source.indexOf('async function verifyDeniedZipAccess()'),
    source.indexOf('async function verifyUnicodeProfileContext()'),
  );
  const messages = [];
  const deniedContext = vm.createContext({
    executablePath: app,
    dirname: win32.dirname,
    open: async () => {
      throw Object.assign(new Error('Access is denied.'), { code: 'EACCES' });
    },
    console: { log: (message) => messages.push(message) },
  });
  vm.runInContext(`${helper}\nglobalThis.verify = verifyDeniedZipAccess;`, deniedContext);
  await deniedContext.verify();
  assert.match(messages[0], /Confirmed expected standard-user ZIP access denial/);
  assert.match(messages[0], /C:\\tournament tools/);
  assert.match(messages[0], /EACCES: Access is denied\./);

  const readableContext = vm.createContext({
    executablePath: app,
    dirname: win32.dirname,
    open: async () => ({ close: async () => {} }),
  });
  vm.runInContext(`${helper}\nglobalThis.verify = verifyDeniedZipAccess;`, readableContext);
  await assert.rejects(
    readableContext.verify(),
    /Expected standard-user ZIP access to be denied in folder 'C:\\tournament tools'/,
  );
});

test('the Windows workflow verifies a named ZIP-folder denial as a standard user', () => {
  assert.match(workflow, /\$deniedAccessZipDirectory = Join-Path \$zipDirectory "denied-access"/);
  assert.match(workflow, /TT_TURNIER_DENIED_ACCESS_ZIP_APP_PATH=/);
  assert.match(accountSmokeWorkflow, /icacls\.exe \$env:TT_TURNIER_DENIED_ACCESS_ZIP_DIRECTORY \/deny "\$\{identity\}:\(OI\)\(CI\)RX" \/T \/C/);
  assert.match(accountSmokeWorkflow, /--zip-denied-access "\{1\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /Confirmed expected standard-user ZIP access denial in folder/);
  assert.match(accountSmokeWorkflow, /The standard-user ZIP access-denial check did not report the inaccessible folder/);
});

test('the Unicode-profile ZIP mode requires a standard Windows user', () => {
  assert.equal(parse(['--zip', app, '--standard-user', '--unicode-profile']).zipSmoke, true);
  assert.throws(() => parse(['--zip', app, '--unicode-profile']), /Pass --zip/);
});

test('the Windows workflow runs Unicode-name and write-failure checks under a standard profile', () => {
  const start = workflow.indexOf('$unicodeStorageStdoutPath');
  const end = workflow.indexOf('$secondSmokeScriptPath', start);
  const step = workflow.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(step, /--zip-unicode-storage/);
  assert.match(step, /-Credential \$credential -LoadUserProfile/);
  assert.doesNotMatch(step, /unicodeCredential/);
});

test('installed profile-session checks can require a Japanese Windows profile', () => {
  for (const mode of ['--windows-session-save', '--windows-session-resume']) {
    const configuration = parse([mode, app, '--standard-user', '--unicode-profile']);
    assert.equal(configuration.executablePath, app);
    assert.equal(configuration.windowsSessionSmoke, true);
    assert.equal(configuration.unicodeProfileSmoke, true);
    assert.equal(configuration.standardUserSmoke, true);
    assert.throws(() => parse([mode, app, '--unicode-profile']), /Pass --zip/);
  }
});

test('the installed-app restart workflow uses and unloads a Japanese Windows profile', () => {
  const start = workflow.indexOf(
    '      - name: Verify installed tournament survives a Japanese Windows profile sign-out',
  );
  const end = workflow.indexOf('      - name: Verify tournament data survives rejected and successful installer updates', start);
  const step = workflow.slice(start, end);

  assert.ok(start >= 0 && end > start);
  assert.match(step, /\$accountName = "卓球 restart-/);
  assert.match(step, /Add-LocalGroupMember -Group \(Get-LocalGroup -SID "S-1-5-32-545"\)/);
  assert.match(step, /TT_TURNIER_INSTALL_DIRECTORY/);
  assert.match(step, /TT_TURNIER_APP_PATH/);
  assert.match(step, /--windows-session-save/);
  assert.match(step, /--windows-session-resume/);
  assert.match(step, /--standard-user --unicode-profile/);
  assert.match(step, /if \(\$profile -and -not \$profile\.Loaded\)/);
  assert.match(step, /if \(\$profile\.Loaded\)/);
  assert.match(step, /Remove-CimInstance -ErrorAction Stop/);
  assert.match(step, /Remove-LocalUser -Name \$accountName -ErrorAction Stop/);
  assert.match(step, /Windows retained the temporary Japanese profile after cleanup/);
  assert.match(step, /Windows retained the temporary Japanese-profile account after cleanup/);
  assert.match(step, /Temporary Japanese-profile cleanup failed/);
});

test('installed Japanese-profile sessions check the overview and data across profile reload', () => {
  const startup = source.slice(source.indexOf('let smokeFailed = false;'));
  const saveStart = startup.indexOf('} else if (windowsSessionSaveSmoke) {');
  const saveEnd = startup.indexOf('} else if (installedCorruptStorageSmoke) {', saveStart);
  const resumeStart = startup.indexOf('} else if (windowsSessionResumeSmoke) {');
  const resumeEnd = startup.indexOf('} else if (installedIsolationSmoke) {', resumeStart);
  const saveBranch = startup.slice(saveStart, saveEnd);
  const resumeBranch = startup.slice(resumeStart, resumeEnd);

  assert.match(startup, /if \(unicodeProfileSmoke\) await verifyUnicodeProfileContext\(\)/);
  assert.match(startup, /await verifyInitialOverview\(appPage\.webSocketDebuggerUrl\)/);
  assert.ok(saveStart >= 0 && saveEnd > saveStart);
  assert.match(saveBranch, /await createSmokeTournament\(appPage\.webSocketDebuggerUrl\)/);
  assert.ok(resumeStart >= 0 && resumeEnd > resumeStart);
  assert.match(resumeBranch, /await verifyTournamentAfterWindowsSessionRestart\(appPage\.webSocketDebuggerUrl\)/);
  assert.match(source, /savedState\.completedMatch\.status !== 'completed'/);
  assert.match(source, /JSON\.stringify\(savedState\.completedMatch\.sets\) !== JSON\.stringify\(savedMatchSets\)/);
});

test('the profile-with-spaces ZIP mode requires a standard Windows user', () => {
  assert.match(source, /const profileWithSpacesSmoke = process\.argv\.includes\('--profile-with-spaces'\)/);
  assert.match(source, /if \(profileWithSpacesSmoke\) await verifyProfileWithSpacesContext\(\)/);
  assert.equal(parse(['--zip', app, '--standard-user', '--profile-with-spaces']).zipSmoke, true);
  assert.throws(() => parse(['--zip', app, '--profile-with-spaces']), /Pass --zip/);
});

test('ZIP replacement verification requires a standard Windows account', () => {
  assert.throws(() => parse(['--zip-existing', app]), /Pass --zip/);
});

test('failed ZIP replacement mode requires a prior-app backup, expected version, archive name, and standard user', () => {
  const backup = 'C:\\smoke logs\\prior app';
  const configuration = parse([
    '--zip-failed-replacement',
    app,
    backup,
    '--expected-version',
    '1.2.3-smoke.2',
    '--archive-name',
    'Tischtennis-Turnier-failed-replacement.zip',
    '--standard-user',
  ]);
  assert.equal(configuration.zipSmoke, true);
  assert.equal(configuration.zipFailedReplacementSmoke, true);
  assert.equal(configuration.executablePath, app);
  assert.equal(configuration.failedReplacementBackupDirectory, backup);
  assert.equal(configuration.expectedZipVersion, '1.2.3-smoke.2');
  assert.equal(configuration.expectedArchiveName, 'Tischtennis-Turnier-failed-replacement.zip');
  assert.throws(() => parse(['--zip-failed-replacement', app, backup]), /Pass --zip/);
});

test('the Windows repeated ZIP flow checks each packaged and running version', () => {
  const smokeJob = workflow.slice(
    workflow.indexOf('  smoke-test-installer:'),
    workflow.indexOf('\n  publish-release:', workflow.indexOf('  smoke-test-installer:')),
  );
  assert.match(workflow, /Tischtennis-Turnier-repeat-versions\.json/);
  assert.match(smokeJob, /ZIP archive '\$\(\$replacementZip\.Name\)' expected version '\$expectedReplacementVersion'/);
  assert.match(smokeJob, /--expected-version "\{2\}" --archive-name "\{3\}"/);
  assert.match(source, /async function readPackagedAppVersion\(appExecutablePath\)/);
  assert.match(source, /join\(dirname\(appExecutablePath\), 'resources', 'app\.asar'\)/);
  assert.match(source, /packaged metadata reports \$\{packagedVersion\}/);
  assert.match(source, /window\.ttTurnierDesktop\?\.getAppVersion\?\.\(\) \?\? null/);
  assert.match(source, /ZIP archive \$\{archiveName\} expected version \$\{expectedVersion\}/);
});

test('the Windows workflow restores the prior ZIP app after a broken replacement archive', () => {
  const smokeJob = workflow.slice(
    workflow.indexOf('  smoke-test-installer:'),
    workflow.indexOf('\n  publish-release:', workflow.indexOf('  smoke-test-installer:')),
  );
  assert.match(smokeJob, /Tischtennis-Turnier-failed-replacement\.zip/);
  assert.match(smokeJob, /ExtractToDirectory\([\s\S]*?\$failedReplacementZipPath[\s\S]*?\$true/);
  assert.match(smokeJob, /--zip-failed-replacement "\{1\}" "\{2\}"/);
  assert.match(source, /await cp\(failedReplacementBackupDirectory, appDirectory, \{ recursive: true, force: true \}\)/);
  assert.match(source, /The prior app was restored after \$\{expectedArchiveName\} failed to launch/);
  assert.match(source, /await verifyTournamentAfterRestart\(appPage\.webSocketDebuggerUrl\)/);
});

test('the Windows ZIP workflow stops only the matching app before replacing locked files', () => {
  assert.match(accountSmokeWorkflow, /function Stop-UpdatedZipAppProcesses/);
  assert.match(accountSmokeWorkflow, /GetFullPath\(\$env:TT_TURNIER_UPDATED_ZIP_APP_PATH\)/);
  assert.match(accountSmokeWorkflow, /\$currentZip = @\(Get-ChildItem "generated-artifacts\/tt-turnier-windows" -Filter "Tischtennis-Turnier-\*-x64-\*\.zip"/);
  const failedReplacement = accountSmokeWorkflow.indexOf('$failedReplacementZipPath,');
  const accountReplacementLoop = accountSmokeWorkflow.indexOf('foreach ($replacementZip in $replacementZips)');
  const finalReplacement = accountSmokeWorkflow.indexOf('Signing out the second standard user before verifying its tournament after another ZIP replacement.');
  assert.ok(accountSmokeWorkflow.lastIndexOf('Stop-UpdatedZipAppProcesses', failedReplacement) > 0);
  assert.ok(accountSmokeWorkflow.indexOf('Stop-UpdatedZipAppProcesses', accountReplacementLoop) < accountSmokeWorkflow.indexOf('Remove-Item -LiteralPath $env:TT_TURNIER_UPDATED_ZIP_DIRECTORY', accountReplacementLoop));
  assert.ok(accountSmokeWorkflow.indexOf('Stop-UpdatedZipAppProcesses', finalReplacement) > finalReplacement);
});

test('the Windows workflow saves and verifies both accounts after replacing the shared ZIP files', () => {
  assert.match(accountSmokeWorkflow, /--zip-update .*--standard-user/);
  assert.match(accountSmokeWorkflow, /--zip-isolated .*--standard-user/);
  assert.match(accountSmokeWorkflow, /--zip-second-return .*--standard-user/);
  assert.match(accountSmokeWorkflow, /--zip-return .*--standard-user/);

  const secondAccountSave = accountSmokeWorkflow.indexOf('--zip-isolated');
  const repeatedReplacement = accountSmokeWorkflow.indexOf(
    'Replacing the shared ZIP app after both accounts saved',
  );
  const firstAccountReturn = accountSmokeWorkflow.indexOf('Mode = "--zip-return"', repeatedReplacement);
  const secondAccountReturn = accountSmokeWorkflow.indexOf('Mode = "--zip-second-return"', repeatedReplacement);
  assert.ok(
    secondAccountSave < repeatedReplacement &&
      repeatedReplacement < firstAccountReturn &&
      firstAccountReturn < secondAccountReturn,
    'both accounts must save their own tournament before each repeated replacement and reopen check',
  );
  assert.match(accountSmokeWorkflow, /ExtractToDirectory\(\$replacementZip\.FullName, \$env:TT_TURNIER_UPDATED_ZIP_DIRECTORY\)/);
  assert.match(source, /await verifyAccountBackupExport\(/);
  assert.match(source, /backup\?\.tournament\?\.name !== expectedTournamentName/);
  assert.match(source, /const exposedValues = otherAccountValues\.filter/);
});

test('the Windows workflow launches both installed apps together and waits for mutual privacy checks', () => {
  assert.match(accountSmokeWorkflow, /TT_TURNIER_INSTALL_DIRECTORY \/grant "\$\{identity\}:\(OI\)\(CI\)RX"/);
  assert.match(accountSmokeWorkflow, /TT_TURNIER_INSTALL_DIRECTORY \/grant "\$\{secondIdentity\}:\(OI\)\(CI\)RX"/);
  assert.match(accountSmokeWorkflow, /--installed-concurrent-privacy "\{1\}" first "\{2\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /--installed-concurrent-privacy "\{1\}" second "\{2\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /\$firstPrivacyProcess = Start-Process[^\n]*-Credential \$credential[^\n]*-PassThru(?![^\n]*-Wait)/);
  assert.match(accountSmokeWorkflow, /\$secondPrivacyProcess = Start-Process[^\n]*-Credential \$secondCredential[^\n]*-PassThru(?![^\n]*-Wait)/);
  const firstConcurrentLaunch = accountSmokeWorkflow.indexOf('$firstPrivacyProcess = Start-Process');
  const secondConcurrentLaunch = accountSmokeWorkflow.indexOf('$secondPrivacyProcess = Start-Process');
  const pairWait = accountSmokeWorkflow.indexOf(
    'Wait-ConcurrentPrivacyPair $firstPrivacyProcess $secondPrivacyProcess',
  );
  assert.ok(firstConcurrentLaunch >= 0 && secondConcurrentLaunch > firstConcurrentLaunch && pairWait > secondConcurrentLaunch);
  assert.match(source, /async function waitForConcurrentPrivacyPeer\(\)/);
  assert.match(source, /async function verifyConcurrentPrivacySession\(/);
  assert.match(source, /const debuggingPort = concurrentPrivacySmoke \? \(privacyRole === 'first' \? 9231 : 9232\)/);
  assert.match(accountSmokeWorkflow, /The simultaneous installed-app privacy check failed/);
});

test('the Windows workflow concurrently checks both standard accounts on the portable ZIP app', () => {
  assert.match(accountSmokeWorkflow, /--zip-concurrent-privacy "\{1\}" first "\{2\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /--zip-concurrent-privacy "\{1\}" second "\{2\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /TT_TURNIER_UPDATED_ZIP_APP_PATH/);
  assert.match(accountSmokeWorkflow, /Wait-ConcurrentPrivacyPair \$firstZipPrivacyProcess \$secondZipPrivacyProcess/);
  assert.match(accountSmokeWorkflow, /The simultaneous portable-ZIP privacy check failed/);
  assert.match(accountSmokeWorkflow, /function Stop-ConcurrentPrivacyAppProcesses/);
  assert.match(accountSmokeWorkflow, /--remote-debugging-port=\$port/);
  assert.match(source, /Concurrent portable ZIP first account tournament/);
  assert.match(source, /Concurrent portable ZIP second account tournament/);
  assert.match(source, /peerPrivateValues\.push\([\s\S]*concurrentSecondTournamentName/);
});

test('both standard accounts concurrently check privacy from distinct accented and Japanese ZIP folders', () => {
  const firstApp = 'C:\\tournament tools\\privacy-first-über_日本語\\Tischtennis-Turnier.exe';
  const secondApp = 'C:\\tournament tools\\privacy-second-über_日本語\\Tischtennis-Turnier.exe';
  const barrier = 'C:\\privacy barrier';
  for (const [role, executablePath] of [
    ['first', firstApp],
    ['second', secondApp],
  ]) {
    const configuration = parse([
      '--zip-concurrent-privacy',
      executablePath,
      role,
      barrier,
      '--standard-user',
    ]);
    assert.equal(configuration.zipSmoke, true);
    assert.equal(configuration.concurrentPrivacySmoke, true);
    assert.equal(configuration.privacyRole, role);
    assert.equal(configuration.privacyRendezvousDirectory, barrier);
    assert.equal(configuration.standardUserSmoke, true);
  }

  assert.match(accountSmokeWorkflow, /--zip-concurrent-privacy "\{1\}" first "\{2\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /--zip-concurrent-privacy "\{1\}" second "\{2\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /TT_TURNIER_FIRST_PRIVACY_UNICODE_ZIP_APP_PATH/);
  assert.match(accountSmokeWorkflow, /TT_TURNIER_SECOND_PRIVACY_UNICODE_ZIP_APP_PATH/);
  assert.match(accountSmokeWorkflow, /Wait-ConcurrentPrivacyPair \$firstUnicodePathZipPrivacyProcess \$secondUnicodePathZipPrivacyProcess \$unicodePathZipPrivacyWorkDirectory/);
  assert.match(accountSmokeWorkflow, /The simultaneous portable-ZIP privacy check from accented and Japanese folders failed/);
  assert.match(accountSmokeWorkflow, /Stop-ConcurrentPrivacyAppProcesses/);
  assert.match(accountSmokeWorkflow, /\$unicodePathZipPrivacyWorkDirectory,[\s\S]*Remove-Item -LiteralPath \$temporaryDirectory -Recurse -Force/);
});

test('portable ZIP data stays private after both apps reopen from separate Unicode folders', () => {
  assert.match(workflow, /privacy-first-über_日本語/);
  assert.match(workflow, /privacy-second-über_日本語/);
  assert.match(workflow, /TT_TURNIER_FIRST_PRIVACY_UNICODE_ZIP_APP_PATH=/);
  assert.match(workflow, /TT_TURNIER_SECOND_PRIVACY_UNICODE_ZIP_APP_PATH=/);
  assert.match(accountSmokeWorkflow, /--zip-concurrent-privacy-resume "\{1\}" first "\{2\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /--zip-concurrent-privacy-resume "\{1\}" second "\{2\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /TT_TURNIER_FIRST_PRIVACY_UNICODE_ZIP_APP_PATH/);
  assert.match(accountSmokeWorkflow, /TT_TURNIER_SECOND_PRIVACY_UNICODE_ZIP_APP_PATH/);
  assert.match(accountSmokeWorkflow, /Wait-ConcurrentPrivacyPair \$firstUnicodeZipPrivacyProcess \$secondUnicodeZipPrivacyProcess/);
  assert.match(accountSmokeWorkflow, /The simultaneous portable-ZIP restart privacy check from Unicode-named folders failed/);
  const firstZipPairWait = accountSmokeWorkflow.indexOf(
    'Wait-ConcurrentPrivacyPair $firstZipPrivacyProcess $secondZipPrivacyProcess',
  );
  const firstZipExitCheck = accountSmokeWorkflow.indexOf(
    '$firstZipPrivacyProcess.ExitCode -ne 0 -or $secondZipPrivacyProcess.ExitCode -ne 0',
  );
  const unicodeRestartLaunch = accountSmokeWorkflow.indexOf(
    '$firstUnicodeZipPrivacyProcess = Start-Process',
  );
  assert.ok(
    firstZipPairWait >= 0 && firstZipExitCheck > firstZipPairWait && unicodeRestartLaunch > firstZipExitCheck,
    'both initial ZIP apps must finish successfully before the Unicode-folder reopen starts',
  );
  assert.match(source, /const zipConcurrentPrivacyResumeSmoke = process\.argv\[2\] === '--zip-concurrent-privacy-resume'/);
  const resumeBranch = source.slice(
    source.indexOf('  } else if (concurrentPrivacySmoke) {'),
    source.indexOf('  } else if (unicodeZipSessionSaveSmoke) {'),
  );
  assert.match(resumeBranch, /if \(zipConcurrentPrivacyResumeSmoke\)/);
  assert.match(resumeBranch, /await createSmokeTournament\(appPage\.webSocketDebuggerUrl\)/);
  assert.match(resumeBranch, /} else \{\s*await createSmokeTournament/);
});

test('the workflow marks an abruptly exited worker and the peer aborts before its full timeout', () => {
  assert.match(accountSmokeWorkflow, /\$process\.HasExited -and -not \(Test-Path -LiteralPath \$completedPath\)/);
  assert.match(accountSmokeWorkflow, /\[IO\.File\]::WriteAllText\(\s*\$failedPath/);
  assert.match(source, /peerFailureMonitor = setInterval\(async \(\) =>/);
  assert.match(source, /The other standard Windows account failed its concurrent privacy check/);
  assert.match(source, /taskkill',\s*\['\/PID', String\(appProcess\.applicationPid \|\| appProcess\.pid\), '\/T', '\/F'\]/);
  assert.match(source, /`\$\{privacyRole\}\.completed`/);
});

test('the installed-app privacy workflow verifies both account shortcut locations from their installer-created links', () => {
  assert.match(accountSmokeWorkflow, /The Windows installer did not create both Start Menu and desktop shortcuts/);
  assert.match(accountSmokeWorkflow, /CreateShortcut\(\$candidate\.FullName\)/);
  assert.match(accountSmokeWorkflow, /--shortcut-privacy "\{3\}" --start-menu-shortcut-template "\{4\}"/);
  assert.match(source, /Created account-specific Desktop and Start Menu shortcuts from their corresponding installer shortcuts/);
  assert.match(source, /activeShortcutPath = accountDesktopShortcutPath/);
  assert.match(source, /activeShortcutPath = accountStartMenuShortcutPath/);
  assert.match(source, /verifyShortcutPrivacySession\(/);
  assert.match(source, /Start-Process -FilePath \$shortcutPath \| Out-Null/);
  assert.match(source, /Test-Path -LiteralPath \$sources\[\$index\] -PathType Leaf/);
  assert.match(source, /Join-Path \$\{shortcutPathForPowerShell\(process\.cwd\(\)\)\}/);
  assert.match(source, /\$link\.TargetPath = \$expectedTarget/);
  assert.match(source, /\$link\.WorkingDirectory = Split-Path -Parent \$expectedTarget/);
  assert.match(source, /Copy-Item -LiteralPath \$temporaryShortcut -Destination \$destination -Force/);
  assert.match(source, /TT_TURNIER_APP_PID=" \+ \$process\.ProcessId/);
  assert.match(source, /Wait-Process -Id \$process\.ProcessId/);
  assert.match(source, /activeShortcutPath = accountDesktopShortcutPath/);
  assert.match(source, /activeShortcutPath = accountStartMenuShortcutPath/);
});

test('the installed-app privacy check fails when another account stores or displays private values', async () => {
  const privacyCheck = source.slice(
    source.indexOf('async function verifyFirstUsersTournamentIsNotVisible('),
    source.indexOf('async function verifySecondUsersTournamentIsNotVisible('),
  );
  for (const result of [
    { storedMatches: ['Windows restart smoke tournament'], visibleMatches: [] },
    { storedMatches: [], visibleMatches: ['Smoke Herren'] },
  ]) {
    const context = vm.createContext({
      firstAccountTournamentName: 'Windows restart smoke tournament',
      firstAccountPlayerNames: ['Smoke Herren', 'Smoke Damen', 'Smoke Herren Zwei', 'Smoke Damen Zwei'],
      unicodeProfileTournamentName: 'Unicode-profile ZIP smoke tournament',
      unicodeProfilePlayerNames: ['Unicode profile Herren', 'Unicode profile Damen'],
      evaluatePage: async () => result,
      console: { log() {} },
    });
    vm.runInContext(`${privacyCheck}\nglobalThis.check = verifyFirstUsersTournamentIsNotVisible;`, context);
    await assert.rejects(context.check('ws://test'), /can see another account's tournament data/);
  }

  const isolatedContext = vm.createContext({
    firstAccountTournamentName: 'Windows restart smoke tournament',
    firstAccountPlayerNames: ['Smoke Herren', 'Smoke Damen', 'Smoke Herren Zwei', 'Smoke Damen Zwei'],
    unicodeProfileTournamentName: 'Unicode-profile ZIP smoke tournament',
    unicodeProfilePlayerNames: ['Unicode profile Herren', 'Unicode profile Damen'],
    evaluatePage: async () => ({ storedMatches: [], visibleMatches: [] }),
    console: { log() {} },
  });
  vm.runInContext(`${privacyCheck}\nglobalThis.check = verifyFirstUsersTournamentIsNotVisible;`, isolatedContext);
  await isolatedContext.check('ws://test');
});

test('the concurrent privacy session fails when peer data is stored or displayed', async () => {
  const privacyCheck = source.slice(
    source.indexOf('async function verifyPrivateValuesAreAbsent('),
    source.indexOf('async function waitForConcurrentPrivacyPeer('),
  );
  for (const result of [
    { storedMatches: ['Concurrent privacy second account tournament'], visibleMatches: [] },
    { storedMatches: [], visibleMatches: ['Concurrent second Herren'] },
  ]) {
    const context = vm.createContext({
      privacyRole: 'first',
      evaluatePage: async () => result,
    });
    vm.runInContext(`${privacyCheck}\nglobalThis.check = verifyPrivateValuesAreAbsent;`, context);
    await assert.rejects(
      context.check('ws://test', ['Concurrent privacy second account tournament', 'Concurrent second Herren'], 'second'),
      /first Windows account can see the second account's tournament data/,
    );
  }

  const isolatedContext = vm.createContext({
    privacyRole: 'second',
    evaluatePage: async () => ({ storedMatches: [], visibleMatches: [] }),
    console: { log() {} },
  });
  vm.runInContext(`${privacyCheck}\nglobalThis.check = verifyPrivateValuesAreAbsent;`, isolatedContext);
  await isolatedContext.check('ws://test', ['Concurrent privacy first account tournament', 'Concurrent first Herren'], 'first');
});

test('concurrent workers detect a peer failure marker without waiting for the timeout', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tt-turnier-peer-failure-'));
  try {
    const peer = 'second';
    await writeFile(join(directory, `${peer}.failed`), 'the second account app exited unexpectedly');
    const peerWait = source.slice(
      source.indexOf('async function waitForConcurrentPrivacyPeer()'),
      source.indexOf('async function waitForConcurrentPrivacyPeerCheck()'),
    );
    const context = vm.createContext({
      privacyRole: 'first',
      privacyRendezvousDirectory: directory,
      process: { pid: 123 },
      join,
      writeFile,
      readFile,
      delay: async () => {
        throw new Error('The peer-failure marker was not observed immediately.');
      },
    });
    vm.runInContext(`${peerWait}\nglobalThis.wait = waitForConcurrentPrivacyPeer;`, context);
    await assert.rejects(context.wait(), /failed before joining the concurrent check: the second account app exited unexpectedly/);

    const peerCheck = source.slice(
      source.indexOf('async function waitForConcurrentPrivacyPeerCheck()'),
      source.indexOf('async function verifyConcurrentPrivacySession('),
    );
    const checkedContext = vm.createContext({
      privacyRole: 'first',
      privacyRendezvousDirectory: directory,
      process: { pid: 123 },
      join,
      writeFile,
      readFile,
      delay: async () => {
        throw new Error('The peer-failure marker was not observed immediately.');
      },
    });
    vm.runInContext(`${peerCheck}\nglobalThis.wait = waitForConcurrentPrivacyPeerCheck;`, checkedContext);
    await assert.rejects(checkedContext.wait(), /failed its concurrent privacy check: the second account app exited unexpectedly/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the Unicode-and-space profile ZIP tournament is saved before the second account checks privacy', () => {
  assert.match(accountSmokeWorkflow, /--zip "\{1\}" --standard-user --unicode-profile --profile-with-spaces/);
  assert.match(accountSmokeWorkflow, /\$unicodeAccountName = "卓球 space-/);
  assert.match(accountSmokeWorkflow, /Temporary Unicode-space profile ZIP test account/);
  assert.match(accountSmokeWorkflow, /\$user = \$null[\s\S]*?try \{\s*\$user = New-LocalUser/);
  assert.match(accountSmokeWorkflow, /\$unicodeProfileProcess = Start-Process[\s\S]*?-Credential \$unicodeCredential/);
  assert.match(accountSmokeWorkflow, /\$secondArguments = .*--zip-isolated/);
  assert.match(accountSmokeWorkflow, /\$secondProcess = Start-Process[\s\S]*?-Credential \$secondCredential/);
  assert.match(source, /const unicodeProfileTournamentName = 'Unicode-profile ZIP smoke tournament'/);
  assert.match(source, /const unicodeProfilePlayerNames = \[/);
  assert.ok(source.includes('${JSON.stringify(unicodeProfileTournamentName)}'));
  assert.ok(source.includes('...${JSON.stringify(unicodeProfilePlayerNames)}'));
  assert.match(source, /if \(unicodeProfileSmoke\) \{\s*savedTournamentName = unicodeProfileTournamentName;/);

  const unicodeProfileRun = accountSmokeWorkflow.indexOf('--unicode-profile');
  const secondAccountPrivacyCheck = accountSmokeWorkflow.indexOf('--zip-isolated');
  assert.ok(
    unicodeProfileRun >= 0 && secondAccountPrivacyCheck > unicodeProfileRun,
    'the second account must verify privacy after the Unicode-profile account saves and reopens its tournament',
  );
});

test('the Japanese-profile ZIP data survives sign-out and the temporary profile is removed', () => {
  assert.match(accountSmokeWorkflow, /--windows-session-save "\{1\}" --standard-user --unicode-profile/);
  assert.match(accountSmokeWorkflow, /--windows-session-resume "\{1\}" --standard-user --unicode-profile/);
  assert.match(accountSmokeWorkflow, /Windows did not unload the Japanese profile after the ZIP app saved the tournament/);
  assert.match(accountSmokeWorkflow, /Temporary Windows smoke cleanup failed/);
  assert.match(source, /await verifyTournamentAfterWindowsSessionRestart\(appPage\.webSocketDebuggerUrl\)/);
  assert.match(source, /savedState\.completedMatch\.status !== 'completed'/);
  assert.match(source, /JSON\.stringify\(savedState\.completedMatch\.sets\) !== JSON\.stringify\(savedMatchSets\)/);
});

test('ZIP replacement verifies its real Japanese-and-space profile and recovery history', () => {
  const oldApp = 'C:\\tt-turnier-update-über_日本語\\Tischtennis-Turnier.exe';
  const newApp = 'C:\\tt-turnier-neu-über_日本語\\Tischtennis-Turnier.exe';
  const configuration = parse([
    '--unicode-zip-update',
    oldApp,
    newApp,
    '--standard-user',
    '--unicode-profile',
    '--profile-with-spaces',
  ]);

  assert.equal(configuration.unicodeProfileSmoke, true);
  assert.equal(configuration.profileWithSpacesSmoke, true);
  assert.match(accountSmokeWorkflow, /--unicode-zip-update .*--standard-user --unicode-profile --profile-with-spaces/);
  assert.match(source, /if \(unicodeProfileSmoke\) await verifyUnicodeProfileContext\(\)/);
  assert.match(source, /if \(profileWithSpacesSmoke\) await verifyProfileWithSpacesContext\(\)/);
  assert.match(source, /The Unicode ZIP update smoke test could not identify its primary tournament workspace/);
  assert.match(source, /await restoreRecoveryCopyAfterUpdate\(appPage\.webSocketDebuggerUrl\)/);
  assert.match(source, /await verifyTournamentAfterRestart\(appPage\.webSocketDebuggerUrl\);[\s\S]*?await restoreRecoveryCopyAfterUpdate\(appPage\.webSocketDebuggerUrl\)/);
});

test('temporary Windows smoke accounts, profiles, and directories are independently cleaned and verified', () => {
  const accountCreatePosition = accountSmokeWorkflow.indexOf('$user = New-LocalUser');
  const updateRunPosition = accountSmokeWorkflow.indexOf('$unicodeUpdateProcess = Start-Process');
  const cleanupFinallyPosition = accountSmokeWorkflow.indexOf('} finally {', updateRunPosition);
  const cleanupStart = accountSmokeWorkflow.indexOf('$cleanupFailures =');
  const cleanup = accountSmokeWorkflow.slice(cleanupStart);
  assert.ok(cleanupStart > 0, 'the account smoke step must collect cleanup failures');
  assert.ok(accountCreatePosition > 0 && updateRunPosition > accountCreatePosition);
  assert.ok(cleanupFinallyPosition > updateRunPosition, 'the shared cleanup must run after the smoke checks');
  assert.ok(accountSmokeWorkflow.lastIndexOf('try {', accountCreatePosition) < accountCreatePosition);
  assert.match(accountSmokeWorkflow, /finally \{\s*\$cleanupFailures =/);
  assert.match(cleanup, /foreach \(\$temporaryAccount in @\(/);
  assert.match(cleanup, /Get-CimInstance -ClassName Win32_UserProfile -ErrorAction Stop/);
  assert.match(cleanup, /\$temporaryProfile \| Remove-CimInstance -ErrorAction Stop/);
  assert.match(cleanup, /if \(\$temporaryProfile\.Loaded\) \{\s*\$cleanupFailures\.Add\("Preserved the loaded temporary .* profile and its directory\."\)\s*continue\s*\}/);
  assert.match(cleanup, /Where-Object \{\s*\$_.SID -eq \$temporarySid -and \$_.LocalPath -eq \$temporaryProfilePath\s*\}/);
  assert.match(cleanup, /Where-Object \{ \$_.SID -eq \$temporarySid -and -not \$_.Loaded \}/);
  assert.match(cleanup, /Windows retained the temporary \$\(\$temporaryAccount\.Label\) profile directory after cleanup/);
  assert.match(cleanup, /Remove-LocalUser -Name \$temporaryAccount\.Name -ErrorAction Stop/);
  assert.match(cleanup, /Windows retained the temporary \$\(\$temporaryAccount\.Label\) account after cleanup/);
  assert.match(cleanup, /foreach \(\$temporaryDirectory in @\(/);
  assert.match(cleanup, /Remove-Item -LiteralPath \$temporaryDirectory -Recurse -Force -ErrorAction Stop/);
  assert.match(cleanup, /Windows retained the temporary smoke directory after cleanup/);
  assert.match(cleanup, /catch \{\s*\$cleanupFailures\.Add\(/);
  assert.match(cleanup, /if \(\$cleanupFailures\.Count -gt 0\) \{\s*throw "Temporary Windows smoke cleanup failed:/);
  assert.doesNotMatch(cleanup, /-ErrorAction SilentlyContinue/);
});

test('temporary accounts created before a smoke failure are found and removed in finally', () => {
  const createPosition = accountSmokeWorkflow.indexOf('$user = New-LocalUser');
  const finallyPosition = accountSmokeWorkflow.indexOf('} finally {', createPosition);
  const cleanup = accountSmokeWorkflow.slice(finallyPosition);
  assert.ok(createPosition > 0 && finallyPosition > createPosition);
  assert.match(accountSmokeWorkflow.slice(0, createPosition), /try \{\s*$/);
  assert.match(cleanup, /if \(\$temporaryAccount\.User\) \{\s*\$temporaryAccount\.User\.SID\.Value\s*\} else \{\s*try \{\s*\$accountForProfile = Get-LocalUser/);
  assert.match(cleanup, /Remove-CimInstance -ErrorAction Stop/);
  assert.match(cleanup, /Remove-LocalUser -Name \$temporaryAccount\.Name -ErrorAction Stop/);
  assert.ok(
    cleanup.indexOf('Remove-CimInstance -ErrorAction Stop') <
      cleanup.indexOf('Remove-LocalUser -Name $temporaryAccount.Name -ErrorAction Stop'),
    'the unloaded profile record is cleaned before the temporary account is removed',
  );
});

test('a controlled smoke failure removes unloaded profiles and preserves a loaded profile', async (t) => {
  const executable = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const cleanupStart = accountSmokeWorkflow.indexOf('            foreach ($temporaryAccount in @(');
  const cleanupEnd = accountSmokeWorkflow.indexOf('            $smokeLogDirectory', cleanupStart);
  const cleanup = accountSmokeWorkflow.slice(cleanupStart, cleanupEnd);
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$script:users = [System.Collections.Generic.List[object]]::new()
$script:profiles = [System.Collections.Generic.List[object]]::new()
$script:folders = [System.Collections.Generic.List[string]]::new()
function New-LocalUser {
  param([string]$Name)
  $user = [pscustomobject]@{ Name = $Name; SID = [pscustomobject]@{ Value = "SID-$Name" } }
  $script:users.Add($user)
  $path = "C:\profiles\$Name"
  $profile = [pscustomobject]@{ SID = $user.SID.Value; LocalPath = $path; Loaded = $false }
  $script:profiles.Add($profile)
  $script:folders.Add($path)
  return $user
}
function Get-LocalUser {
  param([string]$Name, [string]$ErrorAction)
  if ($Name) { return @($script:users | Where-Object { $_.Name -eq $Name }) }
  return @($script:users)
}
function Remove-LocalUser {
  param([string]$Name, [string]$ErrorAction)
  $script:users.RemoveAll([Predicate[object]]{ param($user) $user.Name -eq $Name }) | Out-Null
}
function Get-CimInstance {
  param([string]$ClassName, [string]$Filter, [string]$ErrorAction)
  if ($ClassName -eq 'Win32_UserProfile') { return @($script:profiles) }
  return @()
}
function Remove-CimInstance {
  [CmdletBinding()]
  param([Parameter(ValueFromPipeline = $true)]$InputObject)
  process {
    $profilePath = $InputObject.LocalPath
    $script:profiles.RemoveAll([Predicate[object]]{ param($profile) $profile.LocalPath -eq $profilePath }) | Out-Null
  }
}
function Test-Path {
  param([string]$LiteralPath, [string]$PathType)
  return $script:folders.Contains($LiteralPath)
}
function Remove-Item {
  param([string]$LiteralPath, [switch]$Recurse, [switch]$Force, [string]$ErrorAction)
  $script:folders.Remove($LiteralPath) | Out-Null
}
$accountName = 'controlled-failure'
$secondAccountName = 'loaded-account'
$unicodeAccountName = 'other-unloaded-account'
$user = $null
$secondUser = New-LocalUser -Name $secondAccountName
$unicodeUser = New-LocalUser -Name $unicodeAccountName
($script:profiles | Where-Object { $_.SID -eq $secondUser.SID.Value }).Loaded = $true
$cleanupFailures = [System.Collections.Generic.List[string]]::new()
try {
  $user = New-LocalUser -Name $accountName
  throw 'controlled failure after account creation'
} catch {
  if ($_.Exception.Message -ne 'controlled failure after account creation') { throw }
} finally {
${cleanup}
}
$loadedProfile = @($script:profiles | Where-Object { $_.SID -eq $secondUser.SID.Value })
if ($loadedProfile.Count -ne 1 -or -not $loadedProfile[0].Loaded) {
  throw 'Cleanup removed the loaded profile record.'
}
if (-not $script:folders.Contains($loadedProfile[0].LocalPath)) {
  throw 'Cleanup removed the loaded profile directory.'
}
if (@($script:profiles | Where-Object { -not $_.Loaded }).Count -ne 0) {
  throw 'Cleanup retained an unloaded profile record.'
}
if ($script:folders.Count -ne 1) {
  throw 'Cleanup retained an unloaded profile directory or removed a loaded profile directory.'
}
if ($script:users.Count -ne 0) {
  throw 'Cleanup retained a temporary account.'
}
'Controlled failure cleanup passed.'
`;
  const directory = await mkdtemp(join(tmpdir(), 'tt-turnier-account-cleanup-'));
  const scriptPath = join(directory, 'account-cleanup.ps1');
  try {
    await writeFile(scriptPath, script);
    const result = spawnSync(executable, ['-NoProfile', '-File', scriptPath], { encoding: 'utf8' });
    if (process.platform !== 'win32' && result.error?.code === 'ENOENT') {
      t.skip('PowerShell is not installed on this non-Windows runner');
      return;
    }
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.match(result.stdout, /Controlled failure cleanup passed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the Windows workflow runs the native loaded-profile cleanup check', () => {
  const start = workflow.indexOf(
    '      - name: Verify loaded and unloaded temporary Windows profile cleanup',
  );
  const end = workflow.indexOf('      - uses: actions/download-artifact@v4', start);
  const step = workflow.slice(start, end);

  assert.ok(start >= 0 && end > start);
  assert.match(step, /node --test --test-name-pattern=.*native Windows profile cleanup/);
  assert.match(step, /scripts\/windows-cli-smoke\.test\.mjs/);
});

test('native Windows profile cleanup preserves loaded profiles and removes unloaded profiles', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Native temporary-account profile cleanup requires a Windows runner');
    return;
  }

  const cleanupStart = accountSmokeWorkflow.indexOf('            foreach ($temporaryAccount in @(');
  const cleanupEnd = accountSmokeWorkflow.indexOf('            $smokeLogDirectory', cleanupStart);
  const cleanup = accountSmokeWorkflow.slice(cleanupStart, cleanupEnd);
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$suffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
$accountName = "tt_loaded_$suffix"
$secondAccountName = "tt_unloaded_$suffix"
$unicodeAccountName = "tt_unused_$suffix"
$password = ConvertTo-SecureString "$suffix!Aa9x" -AsPlainText -Force
$credential = $null
$user = $null
$secondUser = $null
$unicodeUser = $null
$loadedProcess = $null
$unloadedProcess = $null
$loadedProfile = $null
$unloadedProfile = $null

function Wait-ForProfile {
  param(
    [Parameter(Mandatory = $true)][string]$Sid,
    [Parameter(Mandatory = $true)][bool]$Loaded
  )

  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  do {
    $match = Get-CimInstance -ClassName Win32_UserProfile -ErrorAction Stop |
      Where-Object { $_.SID -eq $Sid -and $_.Loaded -eq $Loaded } |
      Select-Object -First 1
    if ($match) { return $match }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $deadline)
  return $null
}

function Start-ProfileSession {
  param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][int]$SleepSeconds
  )

  $accountCredential = [System.Management.Automation.PSCredential]::new($Name, $password)
  $powershellPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $arguments = '-NoProfile -NonInteractive -Command "Start-Sleep -Seconds ' + $SleepSeconds + '"'
  return Start-Process -FilePath $powershellPath -ArgumentList $arguments -Credential $accountCredential -LoadUserProfile -PassThru -WindowStyle Hidden
}

try {
  $user = New-LocalUser -Name $accountName -Password $password -ErrorAction Stop
  $secondUser = New-LocalUser -Name $secondAccountName -Password $password -ErrorAction Stop
  $loadedProcess = Start-ProfileSession -Name $accountName -SleepSeconds 300
  $loadedProfile = Wait-ForProfile -Sid $user.SID.Value -Loaded $true
  if (-not $loadedProfile -or -not (Test-Path -LiteralPath $loadedProfile.LocalPath)) {
    throw 'Could not keep the controlled temporary account profile loaded.'
  }

  $unloadedProcess = Start-ProfileSession -Name $secondAccountName -SleepSeconds 1
  $unloadedProcess.WaitForExit()
  $unloadedProfile = Wait-ForProfile -Sid $secondUser.SID.Value -Loaded $false
  if (-not $unloadedProfile -or -not (Test-Path -LiteralPath $unloadedProfile.LocalPath)) {
    throw 'Could not create the controlled unloaded temporary account profile.'
  }

  $cleanupFailures = [System.Collections.Generic.List[string]]::new()
  ${cleanup}

  $remainingLoaded = @(
    Get-CimInstance -ClassName Win32_UserProfile -ErrorAction Stop |
      Where-Object { $_.SID -eq $user.SID.Value -and $_.LocalPath -eq $loadedProfile.LocalPath }
  )
  if ($remainingLoaded.Count -ne 1 -or -not $remainingLoaded[0].Loaded) {
    throw 'Cleanup removed or changed the loaded temporary profile record.'
  }
  if (-not (Test-Path -LiteralPath $loadedProfile.LocalPath)) {
    throw 'Cleanup removed the loaded temporary profile directory.'
  }
  if (Get-CimInstance -ClassName Win32_UserProfile -ErrorAction Stop |
      Where-Object { $_.SID -eq $secondUser.SID.Value -and -not $_.Loaded }) {
    throw 'Cleanup retained the unloaded temporary profile record.'
  }
  if (Test-Path -LiteralPath $unloadedProfile.LocalPath) {
    throw 'Cleanup retained the unloaded temporary profile directory.'
  }
  $loadedPreservationFailures = @($cleanupFailures | Where-Object { $_ -match 'Preserved the loaded temporary' })
  if ($loadedPreservationFailures.Count -ne 1) {
    throw "Cleanup did not report exactly one loaded-profile preservation: $($cleanupFailures -join ' ')"
  }
  $profileCleanupFailures = @(
    $cleanupFailures | Where-Object {
      $_ -match 'Could not remove the temporary .* profile|Windows retained an unloaded temporary .* profile record|Windows retained the temporary .* profile directory'
    }
  )
  if ($profileCleanupFailures.Count -gt 0) {
    throw "Cleanup failed to remove an unloaded profile: $($profileCleanupFailures -join ' ')"
  }
  'Native Windows profile cleanup passed.'
} finally {
  foreach ($process in @($loadedProcess, $unloadedProcess)) {
    if ($process) {
      try {
        $process.Refresh()
        if (-not $process.HasExited) {
          Stop-Process -Id $process.Id -Force -ErrorAction Stop
          $process.WaitForExit()
        }
      } catch {}
    }
  }

  foreach ($account in @(
    @{ User = $user; Name = $accountName },
    @{ User = $secondUser; Name = $secondAccountName }
  )) {
    if (-not $account.User) { continue }
    try {
      $profile = Wait-ForProfile -Sid $account.User.SID.Value -Loaded $false
      if ($profile) {
        Remove-CimInstance -InputObject $profile -ErrorAction Stop
        if ($profile.LocalPath -and (Test-Path -LiteralPath $profile.LocalPath)) {
          Remove-Item -LiteralPath $profile.LocalPath -Recurse -Force -ErrorAction Stop
        }
      }
    } catch {}
    try {
      if (Get-LocalUser -Name $account.Name -ErrorAction SilentlyContinue) {
        Remove-LocalUser -Name $account.Name -ErrorAction Stop
      }
    } catch {}
  }
  if ($password) { $password.Dispose() }
}
`;

  const directory = await mkdtemp(join(tmpdir(), 'tt-turnier-native-profile-cleanup-'));
  const scriptPath = join(directory, 'native-profile-cleanup.ps1');
  try {
    await writeFile(scriptPath, script);
    // Module paths inherited from PowerShell 7 break module loading in Windows PowerShell.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'),
    );
    const result = spawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { encoding: 'utf8', timeout: 120_000, env },
    );
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.match(result.stdout, /Native Windows profile cleanup passed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the sign-out workflow saves and reopens results from the accented and Japanese ZIP folder', () => {
  const step = workflow.slice(
    workflow.indexOf('      - name: Verify Japanese-name ZIP tournament survives a Windows profile sign-out'),
    workflow.indexOf('      - name: Verify tournament data survives forced termination'),
  );
  assert.match(step, /TT_TURNIER_UNICODE_ZIP_APP_PATH/);
  assert.match(step, /TT_TURNIER_UNICODE_ZIP_DIRECTORY/);
  assert.match(step, /--unicode-zip-session-save/);
  assert.match(step, /--unicode-zip-session-resume/);
  assert.match(source, /über_日本語/u);
  assert.match(source, /completedMatch\.sets/);
  assert.match(source, /row\.innerText\.includes\('11:7'\)/);
  assert.match(source, /row\.innerText\.includes\('11:8'\)/);
});

test('ZIP update accepts distinct old and updated executables', () => {
  assert.equal(parse(['--zip-update', app, updated, '--standard-user']).zipSmoke, true);
});

test('ZIP update uses distinct old and updated executable paths', () => {
  const configuration = parse(['--zip-update', app, updated, '--standard-user']);
  assert.equal(configuration.zipSmoke, true);
  assert.equal(configuration.zipUpdateSmoke, true);
  assert.equal(configuration.executablePath, app);
  assert.equal(configuration.updatedZipExecutablePath, updated);
  assert.throws(() => parse(['--zip-update', app]), /Pass --zip/);
});

test('the Unicode ZIP update resume mode verifies an extracted app as a standard user', () => {
  const unicodeApp = 'C:\\tt-turnier-neu2-über_日本語\\Tischtennis-Turnier.exe';
  const configuration = parse(['--unicode-zip-update-resume', unicodeApp, '--standard-user']);
  assert.equal(configuration.zipSmoke, true);
  assert.equal(configuration.unicodeZipUpdateResumeSmoke, true);
  assert.equal(configuration.standardUserSmoke, true);
  assert.throws(() => parse(['--unicode-zip-update-resume', unicodeApp]), /Pass --zip/);
});

test('Unicode ZIP replacement requires two distinct accented and Japanese folders', async () => {
  const oldApp = 'C:\\tt-turnier-update-über_日本語\\Tischtennis-Turnier.exe';
  const newApp = 'C:\\tt-turnier-neu-über_日本語\\Tischtennis-Turnier.exe';
  const secondNewApp = 'C:\\tt-turnier-neu2-über_日本語\\Tischtennis-Turnier.exe';
  const configuration = parse(['--unicode-zip-update', oldApp, newApp, '--standard-user']);
  assert.equal(configuration.zipSmoke, true);
  assert.equal(configuration.zipUpdateSmoke, true);
  assert.equal(configuration.unicodeZipUpdateSmoke, true);
  assert.equal(configuration.executablePath, oldApp);
  assert.equal(configuration.updatedZipExecutablePath, newApp);
  assert.equal(configuration.secondUpdatedZipExecutablePath, undefined);
  const multiUpdateConfiguration = parse([
    '--unicode-zip-update',
    oldApp,
    newApp,
    '--second-updated-app',
    secondNewApp,
    '--standard-user',
  ]);
  assert.equal(multiUpdateConfiguration.secondUpdatedZipExecutablePath, secondNewApp);
  assert.throws(() => parse(['--unicode-zip-update', oldApp, newApp]), /Pass --zip/);
  assert.throws(
    () => parse(['--unicode-zip-update', oldApp, newApp, '--second-updated-app', '--standard-user']),
    /Pass --zip/,
  );
  assert.throws(
    () => parse(['--zip-update', oldApp, newApp, '--second-updated-app', secondNewApp, '--standard-user']),
    /Pass --zip/,
  );

  const pathCheck = source.slice(
    source.indexOf('async function verifyUnicodeZipUpdatePaths()'),
    source.indexOf('function launchApp()'),
  );
  const invokeCheck = async (first, second, third) => {
    const context = vm.createContext({
      dirname: win32.dirname,
      executablePath: first,
      updatedZipExecutablePath: second,
      secondUpdatedZipExecutablePath: third,
      stat: async () => ({}),
      console: { log() {} },
    });
    vm.runInContext(`${pathCheck}\nglobalThis.checkPaths = verifyUnicodeZipUpdatePaths;`, context);
    return context.checkPaths();
  };
  await invokeCheck(oldApp, newApp);
  await invokeCheck(oldApp, newApp, secondNewApp);
  await assert.rejects(invokeCheck(oldApp, oldApp), /distinct accented and Japanese extraction folders/);
  await assert.rejects(invokeCheck(oldApp, newApp, newApp), /distinct accented and Japanese extraction folders/);
  await assert.rejects(
    invokeCheck(oldApp, 'C:\\updated\\Tischtennis-Turnier.exe'),
    /distinct accented and Japanese extraction folders/,
  );
  await assert.rejects(
    invokeCheck(oldApp, newApp, 'C:\\updated\\Tischtennis-Turnier.exe'),
    /distinct accented and Japanese extraction folders/,
  );
});

test('the Unicode replacement workflow checks successive builds and profile reload persistence', () => {
  assert.match(workflow, /\$unicodeReplacementZipDirectory = Join-Path[\s\S]*?tt-turnier-neu-über_日本語/);
  assert.match(workflow, /ExtractToDirectory\(\$zipBuilds\[0\]\.FullName, \$unicodeReplacementZipDirectory\)/);
  assert.match(workflow, /\$unicodeSecondReplacementZipDirectory = Join-Path[\s\S]*?tt-turnier-neu2-über_日本語/);
  assert.match(workflow, /Tischtennis-Turnier-repeat-1\.zip/);
  assert.match(workflow, /ExtractToDirectory\(\$firstNewerZip, \$unicodeSecondReplacementZipDirectory\)/);
  assert.match(workflow, /\$nextPatch = \[int\]\$Matches\[3\] \+ 1/);
  assert.match(workflow, /TT_TURNIER_UNICODE_REPLACEMENT_ZIP_APP_PATH=/);
  assert.match(workflow, /TT_TURNIER_UNICODE_SECOND_REPLACEMENT_ZIP_APP_PATH=/);
  assert.match(accountSmokeWorkflow, /--unicode-zip-update .*TT_TURNIER_UNICODE_UPDATE_OLD_ZIP_APP_PATH, \$env:TT_TURNIER_UNICODE_REPLACEMENT_ZIP_APP_PATH, \$env:TT_TURNIER_UNICODE_SECOND_REPLACEMENT_ZIP_APP_PATH/);
  assert.match(accountSmokeWorkflow, /\$unicodeUpdateProcess = Start-Process[\s\S]*?-Credential \$unicodeCredential/);
  assert.match(accountSmokeWorkflow, /if \(\$profile -and -not \$profile\.Loaded\)/);
  assert.match(accountSmokeWorkflow, /Windows unloaded the standard user's profile after both successive Unicode ZIP updates/);
  assert.match(accountSmokeWorkflow, /--unicode-zip-update-resume "\{1\}" --standard-user/);
  assert.match(accountSmokeWorkflow, /\$unicodeReloadProcess = Start-Process[\s\S]*?-Credential \$unicodeCredential[\s\S]*?-LoadUserProfile/);
  assert.match(accountSmokeWorkflow, /TT_TURNIER_UNICODE_SECOND_REPLACEMENT_ZIP_APP_PATH[\s\S]*?--unicode-zip-update-resume/);
  assert.match(source, /The ZIP replacement check uses three successively newer builds in distinct accented and Japanese folders/);
  assert.match(source, /executablePath = secondUpdatedZipExecutablePath;[\s\S]*?await verifyTournamentAfterRestart\(appPage\.webSocketDebuggerUrl\);[\s\S]*?unicodeSecondUpdatedAppVersion/);
  assert.match(source, /The tournament, schedule, and completed result survived both successive Unicode-folder ZIP updates/);
  assert.match(source, /After the Windows profile was reloaded, the final Unicode-folder ZIP displayed the saved tournament, schedule, and completed result/);
});

test('the Unicode ZIP replacement recovers from an interrupted file write and preserves both workspaces', () => {
  assert.match(source, /async function createUnicodeZipSecondaryWorkspace\(/);
  assert.match(source, /const unicodeZipSecondaryTournamentName = 'Unicode-folder inactive ZIP workspace'/);
  assert.match(source, /await createUnicodeZipSecondaryWorkspace\(appPage\.webSocketDebuggerUrl\)/);
  assert.match(source, /async function simulateInterruptedUnicodeZipFileReplacement\(expectedPreviousVersion\)/);
  assert.match(source, /await truncate\(executablePath, Math\.floor\(updatedExecutableSize \/ 2\)\)/);
  assert.match(source, /await copyFile\(backupExecutablePath, executablePath\)/);
  assert.match(source, /await verifyUnicodeZipUpdateWorkspaces\(appPage\.webSocketDebuggerUrl\)/);
  assert.match(workflow, /\$env:TT_TURNIER_UNICODE_UPDATE_ZIP_DIRECTORY \/grant "\$\{unicodeIdentity\}:\(OI\)\(CI\)M"/);
  assert.match(accountSmokeWorkflow, /\$unicodeUpdateProcess = Start-Process[\s\S]*?-Credential \$unicodeCredential/);
});

test('an interrupted Unicode-folder executable replacement restores the prior file before cleanup', async () => {
  const replacementHelper = source.slice(
    source.indexOf('async function simulateInterruptedUnicodeZipFileReplacement('),
    source.indexOf('async function verifyRunningAppVersion('),
  );

  for (const launchStatus of [1, 0]) {
    const files = new Map([
      [app, 'prior executable bytes'],
      [updated, 'updated executable bytes'],
    ]);
    const calls = [];
    const context = vm.createContext({
      executablePath: app,
      updatedZipExecutablePath: updated,
      appProcess: undefined,
      appPage: undefined,
      debuggingPort: 9222,
      tmpdir: () => 'C:\\temporary',
      join: (...parts) => parts.join('\\'),
      basename: win32.basename,
      mkdtemp: async () => 'C:\\temporary\\interrupted-update',
      copyFile: async (from, to) => {
        files.set(to, files.get(from));
        calls.push(`copy:${from}->${to}`);
      },
      stat: async () => ({ size: 8192 }),
      truncate: async (path, length) => {
        assert.equal(path, app);
        assert.equal(length, 4096);
        files.set(path, 'partial executable bytes');
        calls.push('truncate');
      },
      sha256File: async (path) => files.get(path),
      readPackagedAppVersion: async (path) => {
        if (files.get(path) !== 'prior executable bytes') throw new Error('Prior executable is damaged.');
        return '1.0.0';
      },
      spawnSync: () => ({ status: launchStatus }),
      launchApp: () => ({ pid: 123 }),
      waitForAppPage: async () => ({ webSocketDebuggerUrl: 'ws://smoke' }),
      verifyRunningAppVersion: async (_url, version) => assert.equal(version, '1.0.0'),
      verifyTournamentAfterRestart: async () => calls.push('verify tournament'),
      verifyUnicodeZipUpdateWorkspaces: async () => calls.push('verify workspaces'),
      stopApp: async () => calls.push('stop app'),
      rm: async (path) => {
        assert.equal(path, 'C:\\temporary\\interrupted-update');
        calls.push('cleanup');
      },
      console: { log() {} },
    });
    vm.runInContext(
      `${replacementHelper}\nglobalThis.run = simulateInterruptedUnicodeZipFileReplacement;`,
      context,
    );

    if (launchStatus === 0) {
      await assert.rejects(context.run('1.0.0'), /unexpectedly launched successfully/);
    } else {
      await context.run('1.0.0');
      assert.ok(calls.includes('verify tournament'));
      assert.ok(calls.includes('verify workspaces'));
    }
    assert.equal(files.get(app), 'prior executable bytes');
    assert.deepEqual(calls.slice(0, 4), [
      `copy:${app}->C:\\temporary\\interrupted-update\\Tischtennis-Turnier.exe`,
      `copy:${updated}->${app}`,
      'truncate',
      `copy:C:\\temporary\\interrupted-update\\Tischtennis-Turnier.exe->${app}`,
    ]);
    assert.ok(calls.includes('cleanup'));
    if (launchStatus === 0) assert.equal(calls.at(-1), 'cleanup');
    else assert.ok(calls.indexOf('cleanup') < calls.indexOf('verify tournament'));
  }
});

test('native installer paths are canonical even when the script runner doubles backslashes', () => {
  const doubled = (value) => value.replaceAll('\\', '\\\\');
  const configuration = parse([app, installer, firstDirectory, secondDirectory].map(doubled));
  assert.equal(configuration.executablePath, app);
  assert.equal(configuration.installerPath, installer);
  assert.equal(configuration.installDirectory, firstDirectory);
  assert.equal(configuration.alternateInstallDirectory, secondDirectory);
  assert.equal(parse(['--zip-update', doubled(app), doubled(updated), '--standard-user']).updatedZipExecutablePath, updated);
});

test('ZIP update smoke checks the old app after launching the new app', () => {
  assert.match(source, /await verifyOldZipAppFallback\(oldZipAppDirectory, oldZipAppSnapshot\);/);
  assert.match(source, /executablePath = join\(oldZipAppDirectory, basename\(executablePath\)\);\s*appProcess = launchApp\(\);[\s\S]*?await verifyTournamentAfterRestart\(appPage\.webSocketDebuggerUrl\);/);
  assert.match(source, /async function snapshotZipAppDirectory\(appDirectory\)/);
  assert.match(source, /async function verifyOldZipAppFallback\(oldAppDirectory, originalSnapshot\)/);
});

test('long-path launch supports the standard-account test contract', () => {
  const nearLimitApp = `C:\\${'p'.repeat(232)}\\Tischtennis-Turnier.exe`;
  assert.equal(nearLimitApp.length, 259);
  assert.equal(parse(['--zip-long-path', nearLimitApp]).zipSmoke, true);
  assert.equal(parse(['--zip-long-path', nearLimitApp, '--standard-user']).standardUserSmoke, true);
  assert.throws(() => parse(['--zip-long-path', nearLimitApp.slice(0, -1)]), /exactly 259 characters/);
  assert.throws(() => parse(['--zip-long-path', `${nearLimitApp}x`]), /exactly 259 characters/);
});

test('near-limit ZIP extraction and launch checks have a dedicated pull-request status', () => {
  const nearLimitJob = workflow.slice(
    workflow.indexOf('  smoke-test-near-limit-zip:'),
    workflow.indexOf('\n  publish-release:', workflow.indexOf('  smoke-test-near-limit-zip:')),
  );
  const smokeJob = workflow.slice(
    workflow.indexOf('  smoke-test-installer:'),
    workflow.indexOf('\n  smoke-test-near-limit-zip:', workflow.indexOf('  smoke-test-installer:')),
  );
  assert.match(nearLimitJob, /if: github\.event_name == 'pull_request' \|\|/);
  assert.match(nearLimitJob, /needs: build-installer/);
  assert.match(nearLimitJob, /permissions:\s*\n\s+contents: read/);
  assert.match(nearLimitJob, /name: tt-turnier-windows-builds/);
  assert.match(nearLimitJob, /Near-limit ZIP extraction failed/);
  assert.match(nearLimitJob, /\$targetExecutablePathLength = 259/);
  assert.match(nearLimitJob, /\$longPathApp\.FullName\.Length -ne 259/);
  assert.match(nearLimitJob, /--zip-long-path "\{1\}" --standard-user/);
  assert.match(nearLimitJob, /Start-Process[\s\S]*?-Credential/);
  assert.match(nearLimitJob, /Near-limit ZIP launch or tournament-overview check failed as standard user/);
  assert.doesNotMatch(smokeJob, /--zip-long-path|near-limit ZIP extraction/);
  assert.match(source, /The near-limit ZIP extraction check failed/);
  assert.match(source, /near-limit ZIP launch failed at the 259-character executable-path boundary/);
  assert.match(source, /near-limit ZIP overview check failed at the 259-character executable-path boundary/);
});

test('installed-app updates still require two distinct installation directories', () => {
  const configuration = parse([app, installer, firstDirectory, secondDirectory]);
  assert.equal(configuration.windowsSessionSmoke, false);
  assert.equal(configuration.zipSmoke, false);
  assert.throws(() => parse([app, installer, firstDirectory, firstDirectory.toUpperCase()]), /must differ/);
});

for (const args of [
  [], ['--windows-session-save'], ['--windows-session-resume'],
  [app], [app, installer, firstDirectory],
  ['--zip-existing', app], ['--zip-update', app], ['--unicode-zip-update', app],
  ['--unicode-zip-update-resume', app],
]) {
  test(`incomplete arguments fail with usage rather than undefined path access: ${args.join(' ') || 'empty'}`, () => {
    assert.throws(() => parse(args), /Pass --zip/);
  });
}

const uninstallHelpers = source.slice(source.indexOf('function runInstaller('), source.indexOf('async function reinstallInstalledApp('));
const interruptedUpdateHelper = source.slice(
  source.indexOf('async function rejectInterruptedInstalledAppUpdate('),
  source.indexOf('async function simulateInterruptedZipExtraction('),
);

function interruptedUpdateHarness(result) {
  const calls = [];
  const context = vm.createContext({
    executablePath: app,
    installerPath: installer,
    installDirectory: firstDirectory,
    basename: win32.basename,
    join: win32.join,
    tmpdir: () => 'C:\\temporary',
    mkdtemp: async (path) => {
      assert.equal(path, 'C:\\temporary\\tt-turnier-interrupted-installer-');
      return 'C:\\temporary\\tt-turnier-interrupted-installer';
    },
    copyFile: async (from, to) => {
      assert.equal(from, installer);
      assert.equal(to, 'C:\\temporary\\tt-turnier-interrupted-installer\\Setup.exe');
      calls.push('copy');
    },
    stat: async (path) => {
      assert.ok(path === app || path === 'C:\\temporary\\tt-turnier-interrupted-installer\\Setup.exe');
      return { size: 4000 };
    },
    truncate: async (path, size) => {
      assert.equal(path, 'C:\\temporary\\tt-turnier-interrupted-installer\\Setup.exe');
      assert.equal(size, 3000);
      calls.push('truncate');
    },
    sha256File: async (path) => {
      assert.equal(path, app);
      return 'previous-app-hash';
    },
    spawnSync: (path, args, options) => {
      assert.equal(path, 'C:\\temporary\\tt-turnier-interrupted-installer\\Setup.exe');
      assert.deepEqual(Array.from(args), ['/S', `/D=${firstDirectory}`]);
      assert.equal(options.timeout, 120000);
      calls.push('run');
      return result;
    },
    rm: async (path, options) => {
      assert.equal(path, 'C:\\temporary\\tt-turnier-interrupted-installer');
      assert.equal(options.recursive, true);
      calls.push('cleanup');
    },
    console: { log() {} },
  });
  vm.runInContext(`${interruptedUpdateHelper}\nglobalThis.run = rejectInterruptedInstalledAppUpdate;`, context);
  return { context, calls };
}

test('an incomplete installer is run against the existing installation and temporary files are removed', async () => {
  const smoke = interruptedUpdateHarness({ status: 1 });
  await smoke.context.run();
  assert.deepEqual(smoke.calls, ['copy', 'truncate', 'run', 'cleanup']);
});

test('a damaged installer cannot silently count as a rejected update if it exits successfully', async () => {
  const smoke = interruptedUpdateHarness({ status: 0 });
  await assert.rejects(smoke.context.run(), /unexpectedly completed an update/);
  assert.deepEqual(smoke.calls, ['copy', 'truncate', 'run', 'cleanup']);
});

test('a rejected installer update inspects Windows shortcuts and uninstall registration', () => {
  const helperStart = source.indexOf('async function inspectInstalledEntryPoints(');
  const inspection = source.slice(helperStart, source.indexOf('\nfunction shortcutPathForPowerShell(', helperStart));
  assert.match(inspection, /No Desktop shortcut targets the existing installed executable/);
  assert.match(inspection, /No Start Menu shortcut targets the existing installed executable/);
  assert.match(inspection, /InstallLocation/);
  assert.match(inspection, /if \(\$registeredInstall -and/);
  assert.match(inspection, /TrimEnd\(\[char\[\]\]/);
  assert.match(inspection, /UninstallString/);
  assert.match(inspection, /DisplayName -match "\^Tischtennis-Turnier/);
  assert.match(inspection, /Similar entries:/);
  assert.match(inspection, /expectedUninstaller/);
  assert.match(inspection, /Get-ChildItem -LiteralPath \$root -Filter "\*\.lnk"/);
  assert.match(source, /Tischtennis-Turnier\(\?:\\s\|\$\).*test\(entryPoints\.Registration\?\.DisplayName/);
  assert.match(inspection, /timeout: 30_000/);
});

for (const fail of [false, true]) {
  test(`temporary NSIS uninstaller ${fail ? 'cleans up after failure' : 'waits for the explicit target without deleting account data'}`, async () => {
    const calls = [];
    const directory = 'C:\\old install with spaces';
    const temporary = 'C:\\temporary tools\\uninstall helper';
    const filename = 'Uninstall Tischtennis-Turnier.exe';
    const context = vm.createContext({
      installDirectory: directory, join: win32.join, resolve: win32.resolve, tmpdir: () => 'C:\\temporary tools',
      mkdtemp: async () => temporary,
      copyFile: async (from, to) => {
        assert.equal(from, win32.join(directory, filename));
        assert.equal(to, win32.join(temporary, filename));
        calls.push('copy');
      },
      spawnSync: (file, args, options) => {
        assert.equal(file, win32.join(temporary, filename));
        assert.deepEqual(Array.from(args), ['/S', '/KEEP_APP_DATA', `_?=${directory}`]);
        assert.equal(options.windowsVerbatimArguments, true);
        assert.equal(options.argv0, `"${file}"`);
        assert.equal(options.timeout, 120000);
        calls.push('execute');
        return { status: fail ? 5 : 0 };
      },
      rm: async (path, options) => {
        assert.equal(path, temporary);
        assert.equal(options.recursive, true);
        assert.equal(options.maxRetries, 10);
        calls.push('cleanup');
      },
    });
    vm.runInContext(`${uninstallHelpers}\nglobalThis.uninstall = uninstallInstalledFiles;`, context);
    if (fail) await assert.rejects(context.uninstall(filename), /exit code 5/);
    else await context.uninstall(filename);
    assert.deepEqual(calls, ['copy', 'execute', 'cleanup']);
  });
}

test('ordinary installers retain standard Windows quoting and bounded execution', () => {
  const context = vm.createContext({
    spawnSync: (file, args, options) => {
      assert.equal(file, installer);
      assert.deepEqual(Array.from(args), ['/S', `/D=${firstDirectory}`]);
      assert.equal(options.windowsVerbatimArguments, undefined);
      assert.equal(options.argv0, undefined);
      assert.equal(options.timeout, 120000);
      return { status: 0 };
    },
  });
  vm.runInContext(`${uninstallHelpers}\nglobalThis.run = runInstaller;`, context);
  context.run(installer, ['/S', `/D=${firstDirectory}`], 'Installer failed');
});

test('a successful uninstaller exit cannot bypass the executable-removal check', async () => {
  let clock = 0;
  const context = vm.createContext({
    console: { log() {} }, Date: { now: () => clock },
    installDirectory: firstDirectory, executablePath: app,
    readdir: async () => ['Uninstall Tischtennis-Turnier.exe'],
    uninstallInstalledFiles: async () => {},
    stat: async () => ({}),
    delay: async (milliseconds) => { clock += milliseconds; },
    describeInstalledAppUninstallState: () => '[{"Id":123}]',
    runInstaller: () => assert.fail('Must not reinstall while the old executable remains'),
  });
  const reinstall = source.slice(source.indexOf('async function reinstallInstalledApp('), source.indexOf('async function updateInstalledAppInPlace('));
  vm.runInContext(`${reinstall}\nglobalThis.reinstall = reinstallInstalledApp;`, context);
  await assert.rejects(context.reinstall(), /executable remained after uninstalling.*123/);
  assert.equal(clock, 30000);
});

test('uninstall inspection queries only this app, uses UTF-8, and reports inspection failures', () => {
  let fail = false;
  const context = vm.createContext({
    spawnSync: (_file, args, options) => {
      const command = args.at(-1);
      assert.ok(command.includes("'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'"));
      assert.ok(command.includes("Where-Object { $_.DisplayName -eq 'Tischtennis-Turnier' }"));
      assert.ok(command.includes('[Console]::OutputEncoding'));
      assert.ok(command.includes('Select-Object InstallLocation,PSPath'));
      assert.equal(options.timeout, 10000);
      return fail ? { status: 1, stderr: 'Inspection denied' } : { status: 0, stdout: '{"Registrations":[]}' };
    },
  });
  vm.runInContext(`${uninstallHelpers}\nglobalThis.inspect = describeInstalledAppUninstallState;`, context);
  assert.equal(context.inspect(), '{"Registrations":[]}');
  fail = true;
  assert.match(context.inspect(), /Uninstall inspection failed: Inspection denied/);
});
