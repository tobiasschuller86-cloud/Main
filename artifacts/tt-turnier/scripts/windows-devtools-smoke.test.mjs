import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('./windows-installer-smoke.mjs', import.meta.url), 'utf8');
const main = await readFile(new URL('../electron/main.cjs', import.meta.url), 'utf8');
const preload = await readFile(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
const helper = source.slice(source.indexOf('const devtoolsConnections ='), source.indexOf('async function evaluatePage('));
const versionHelper = source.slice(
  source.indexOf('async function verifyRunningAppVersion('),
  source.indexOf('async function readPackagedAppVersion('),
);
const packagedVersionHelper = source.slice(
  source.indexOf('async function readPackagedAppVersion('),
  source.indexOf('async function verifyFailedZipReplacementRecovery('),
);

function syntheticAsarWithVersion(version) {
  const packageContents = Buffer.from(JSON.stringify({ version }));
  const headerContents = Buffer.from(JSON.stringify({
    files: {
      'package.json': { size: packageContents.length, offset: '0' },
    },
  }));
  const paddedHeaderSize = Math.ceil(headerContents.length / 4) * 4;
  const headerPickle = Buffer.alloc(8 + paddedHeaderSize);
  headerPickle.writeUInt32LE(4 + paddedHeaderSize, 0);
  headerPickle.writeUInt32LE(headerContents.length, 4);
  headerContents.copy(headerPickle, 8);
  const sizeHeader = Buffer.alloc(8);
  sizeHeader.writeUInt32LE(4, 0);
  sizeHeader.writeUInt32LE(headerPickle.length, 4);
  return Buffer.concat([sizeHeader, headerPickle, packageContents]);
}

test('the running ZIP app version check names the archive and expected version on mismatch', async () => {
  const versions = { packaged: '1.0.3-smoke.1', running: '1.0.3-smoke.1' };
  const context = vm.createContext({
    evaluatePage: async () => versions.running,
    readPackagedAppVersion: async () => versions.packaged,
    executablePath: 'C:\\app\\Tischtennis-Turnier.exe',
    console: { log() {} },
  });
  vm.runInContext(`${versionHelper}\nglobalThis.verify = verifyRunningAppVersion;`, context);
  await context.verify('ws://synthetic-app', '1.0.3-smoke.1', 'repeat-1.zip');
  versions.packaged = '1.0.3-smoke.2';
  await assert.rejects(
    context.verify('ws://synthetic-app', '1.0.3-smoke.2', 'repeat-2.zip'),
    /ZIP archive repeat-2\.zip expected version 1\.0\.3-smoke\.2, but the running app reports 1\.0\.3-smoke\.1/,
  );
});

test('the packaged ZIP version reader extracts the exact package.json version from app.asar', async () => {
  const archiveBytes = syntheticAsarWithVersion('1.0.3-smoke.2');
  const context = vm.createContext({
    Buffer,
    JSON,
    Error,
    dirname: (path) => path.slice(0, path.lastIndexOf('\\')),
    join: (...parts) => parts.join('\\'),
    open: async (path) => {
      assert.equal(path, 'C:\\app\\resources\\app.asar');
      return {
        read: async (buffer, offset, length, position) => {
          const bytes = archiveBytes.subarray(position, position + length);
          bytes.copy(buffer, offset);
          return { bytesRead: bytes.length };
        },
        close: async () => {},
      };
    },
  });
  vm.runInContext(`${packagedVersionHelper}\nglobalThis.readVersion = readPackagedAppVersion;`, context);
  assert.equal(await context.readVersion('C:\\app\\Tischtennis-Turnier.exe'), '1.0.3-smoke.2');
});

test('the isolated desktop bridge reports Electron app.getVersion to the smoke test', () => {
  assert.match(main, /ipcMain\.handle\('tt-turnier:get-app-version', \(\) => app\.getVersion\(\)\)/);
  assert.match(preload, /getAppVersion: \(\) => ipcRenderer\.invoke\('tt-turnier:get-app-version'\)/);
});

test('page exceptions include a bounded description instead of hiding the failing input', async () => {
  const context = vm.createContext({
    sendDevtoolsCommand: async () => ({ exceptionDetails: {
      exception: { description: `Missing smoke-test input: input-pair-man ${'x'.repeat(4000)}` },
    } }),
  });
  const evaluate = source.slice(source.indexOf('async function evaluatePage('), source.indexOf('async function waitForAppPage('));
  vm.runInContext(`${evaluate}\nglobalThis.evaluate = evaluatePage;`, context);
  await assert.rejects(context.evaluate('synthetic-page', 'expression'), (error) => {
    assert.match(error.message, /Missing smoke-test input: input-pair-man/);
    assert.ok(error.message.length < 1600);
    return true;
  });
});

function harness() {
  const sockets = [];
  const timers = new Set();
  class Socket {
    constructor() { this.readyState = 0; this.events = new Map(); this.sent = []; sockets.push(this); }
    addEventListener(event, listener) { this.events.set(event, listener); }
    emit(event, data) { this.events.get(event)?.(data); }
    open() { this.readyState = 1; this.emit('open'); }
    send(message) { this.sent.push(JSON.parse(message)); }
    reply(id, result, error) { this.emit('message', { data: JSON.stringify({ id, result, error }) }); }
    close() { this.readyState = 3; this.emit('close'); }
  }
  const context = vm.createContext({
    WebSocket: Socket,
    setTimeout: (fn) => { timers.add(fn); return fn; },
    clearTimeout: (fn) => timers.delete(fn),
  });
  vm.runInContext(`${helper}\nglobalThis.send = sendDevtoolsCommand;`, context);
  return { send: (method, params) => context.send('ws://synthetic-app', method, params), sockets, timers };
}

test('document, file-input lookup, and file selection keep one debugging session', async () => {
  const h = harness();
  const document = h.send('DOM.getDocument');
  const socket = h.sockets[0];
  socket.open();
  socket.reply(1, { root: { nodeId: 10 } });
  assert.equal((await document).root.nodeId, 10);
  const input = h.send('DOM.querySelector', { nodeId: 10, selector: 'input[type=file]' });
  socket.reply(2, { nodeId: 11 });
  assert.equal((await input).nodeId, 11);
  const files = h.send('DOM.setFileInputFiles', { nodeId: 11, files: ['backup.json'] });
  socket.reply(3, {});
  await files;
  assert.equal(h.sockets.length, 1);
  assert.equal(socket.readyState, 1);
  assert.deepEqual(socket.sent.map((command) => command.id), [0, 1, 2, 3]);
  assert.equal(socket.sent[0].method, 'Page.enable');
  assert.equal(h.timers.size, 0);
  socket.close();
});

test('concurrent responses resolve their own request even out of order', async () => {
  const h = harness();
  const first = h.send('first');
  const second = h.send('second');
  h.sockets[0].open();
  h.sockets[0].reply(2, { value: 2 });
  h.sockets[0].reply(1, { value: 1 });
  assert.equal((await second).value, 2);
  assert.equal((await first).value, 1);
  assert.equal(h.timers.size, 0);
  h.sockets[0].close();
});

test('protocol errors fail the request without silently treating it as success', async () => {
  const h = harness();
  const failed = assert.rejects(h.send('DOM.querySelector'), /rejected DOM.querySelector: Missing node/);
  h.sockets[0].open();
  h.sockets[0].reply(1, null, { message: 'Missing node' });
  await failed;
  assert.equal(h.timers.size, 0);
  h.sockets[0].close();
});

test('closing the app rejects pending work and allows a fresh session after restart', async () => {
  const h = harness();
  const closed = assert.rejects(h.send('pending'), /connection closed/);
  h.sockets[0].open();
  h.sockets[0].close();
  await closed;
  assert.equal(h.timers.size, 0);
  const next = h.send('restarted');
  assert.equal(h.sockets.length, 2);
  h.sockets[1].open();
  h.sockets[1].reply(1, { restarted: true });
  assert.equal((await next).restarted, true);
  h.sockets[1].close();
});

test('a request timeout closes the session and rejects all outstanding work', async () => {
  const h = harness();
  const first = assert.rejects(h.send('first'), /Timed out/);
  const second = assert.rejects(h.send('second'), /Timed out/);
  h.sockets[0].open();
  [...h.timers][0]();
  await Promise.all([first, second]);
  assert.equal(h.sockets[0].readyState, 3);
  assert.equal(h.timers.size, 0);
});

test('unexpected import alerts report their message rather than hanging or accepting the dialog', async () => {
  const h = harness();
  const failed = assert.rejects(h.send('Runtime.evaluate'), /Unexpected alert.*Invalid backup/);
  const socket = h.sockets[0];
  socket.open();
  socket.emit('message', { data: JSON.stringify({
    method: 'Page.javascriptDialogOpening',
    params: { type: 'alert', message: 'Invalid backup' },
  }) });
  await failed;
  assert.equal(h.timers.size, 0);
  assert.ok(!socket.sent.some((command) => command.method === 'Page.handleJavaScriptDialog'));
});

test('the installed-app smoke scenario force-terminates and verifies saved data after relaunch', async () => {
  const installedScenarioStart = source.indexOf(
    '  } else {\n    await createSmokeTournament(appPage.webSocketDebuggerUrl);',
    source.indexOf('if (zipSmoke)'),
  );
  const installedScenarioEnd = source.indexOf('\n  }\n} catch (error)', installedScenarioStart);
  assert.notEqual(installedScenarioStart, -1, 'Missing installed-app smoke scenario');
  assert.notEqual(installedScenarioEnd, -1, 'Could not locate end of installed-app smoke scenario');
  const installedScenario = source.slice(installedScenarioStart, installedScenarioEnd);

  const requiredSteps = [
    'await createSmokeTournament(appPage.webSocketDebuggerUrl)',
    'await createRecoveryCopyThroughImport(appPage.webSocketDebuggerUrl, { sameName: true })',
    'await createOlderRecoveryVersion(appPage.webSocketDebuggerUrl)',
    'await terminateAppAbruptly(appProcess)',
    'appProcess = launchApp()',
    'await verifyTournamentAfterRestart(appPage.webSocketDebuggerUrl)',
  ];
  let previousStep = -1;
  for (const step of requiredSteps) {
    const currentStep = installedScenario.indexOf(step);
    assert.ok(currentStep > previousStep, `Installed-app scenario is missing or reorders: ${step}`);
    previousStep = currentStep;
  }

  const workflow = await readFile(
    new URL('../../../.github/workflows/windows-installer.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /Verify tournament data survives rejected and successful installer updates/);
  assert.match(workflow, /desktop:windows:installer:smoke "\$env:TT_TURNIER_APP_PATH"/);
});

test('unexpected-termination helper force-kills the app without requesting a normal close', async () => {
  const helper = source.slice(
    source.indexOf('async function terminateAppAbruptly('),
    source.indexOf('function runInstaller('),
  );
  assert.doesNotMatch(helper, /Page\.close/);

  const appProcess = { pid: 1234, exitCode: null, signalCode: null };
  const calls = [];
  const context = vm.createContext({
    appProcess,
    spawnSync: (file, args, options) => {
      calls.push({ file, args: Array.from(args), options });
      appProcess.exitCode = 1;
      return { status: 0 };
    },
    delay: async () => {},
    console: { log() {} },
    Date,
  });
  vm.runInContext(`${helper}\nglobalThis.terminate = terminateAppAbruptly;`, context);
  await context.terminate(appProcess);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'taskkill');
  assert.deepEqual(calls[0].args, ['/PID', '1234', '/T', '/F']);
  assert.equal(calls[0].options.windowsHide, true);
});
