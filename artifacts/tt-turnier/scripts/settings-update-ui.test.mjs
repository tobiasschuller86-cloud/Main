import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const appDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releaseNotesUrl = 'https://github.com/example/tt-turnier/releases/latest';
const browserBootstrapScript = `(() => {
  const checks = Array(Number(localStorage.getItem('updateCheckCount') || 0)).fill(null);
  const pushCheck = checks.push.bind(checks);
  checks.push = (...entries) => {
    const length = pushCheck(...entries);
    localStorage.setItem('updateCheckCount', String(length));
    return length;
  };
  window.__updateChecks = checks;
  window.__copiedText = null;
  window.__clipboardFails = false;
  window.__openedUrls = [];
  window.__portableUpdateProgressCallback = null;
  window.__portableUpdatePromise = Promise.resolve({ status: 'unsupported' });
  window.__openedRecoveryFolder = false;
  window.__openExternalResult = { success: true };
  const originalNow = Date.now.bind(Date);
  let clockOffset = 0;
  Date.now = () => originalNow() + clockOffset;
  window.__advanceClock = (milliseconds) => { clockOffset += milliseconds; };
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => {
      if (window.__clipboardFails) throw new Error('clipboard unavailable');
      window.__copiedText = text;
    } },
  });
  document.execCommand = (command) => command === 'copy' && !window.__clipboardFails;
  if (!location.search.includes('no-desktop-bridge')) {
    window.ttTurnierDesktop = {
      isWindows: !location.search.includes('platform=non-windows'),
      loadTournamentStorage: () => ({ ok: true, raw: null }),
      saveTournamentStorage: () => ({ ok: true }),
      checkForUpdate: (url) => new Promise((resolve, reject) => checks.push({ url, resolve, reject })),
      openExternal: async (url) => { window.__openedUrls.push(url); return window.__openExternalResult; },
      openCurrentAppFolder: async () => { window.__openedRecoveryFolder = true; return ''; },
      onPortableUpdateProgress: (callback) => {
        window.__portableUpdateProgressCallback = callback;
        return () => { window.__portableUpdateProgressCallback = null; };
      },
      installPortableUpdate: () => window.__portableUpdatePromise,
    };
  }
})();`;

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
      // Wait while Vite and React finish loading.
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
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text || 'Browser evaluation failed');
      }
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
    if (!element || element.disabled) return null;
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point, `Expected an enabled, visible element matching ${selector}`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

async function assertReleaseNotesLink(cdp) {
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const link = document.querySelector('[data-testid="link-release-notes"]');
      return link && { href: link.href, target: link.target, rel: link.rel };
    })()`),
    { href: releaseNotesUrl, target: '_blank', rel: 'noreferrer' },
    'the release-notes link should remain available for external browsing',
  );
}

test('Settings shows release notes only in the release renderer build', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const viteCliPath = path.join(appDirectory, 'node_modules/vite/bin/vite.js');
  const expectedReleaseUrl = releaseNotesUrl;
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-release-notes-ui-'));
  const releaseDirectory = path.join(temporaryDirectory, 'release');
  const nonReleaseDirectory = path.join(temporaryDirectory, 'non-release');
  const releasePort = await availablePort();
  const nonReleasePort = await availablePort();
  const releaseUrl = `http://127.0.0.1:${releasePort}/settings`;
  const nonReleaseUrl = `http://127.0.0.1:${nonReleasePort}/settings`;
  let browser;
  let cdp;
  let releasePreview;
  let nonReleasePreview;

  t.after(async () => {
    cdp?.close();
    const stop = (child) => new Promise((resolve) => {
      if (!child || child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
    await Promise.all([stop(browser), stop(releasePreview), stop(nonReleasePreview)]);
    await rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  for (const [outDir, releaseBuild] of [
    [releaseDirectory, 'true'],
    [nonReleaseDirectory, 'false'],
  ]) {
    execFileSync(process.execPath, [
      viteCliPath,
      'build',
      '--config', 'vite.config.ts',
      '--mode', 'desktop',
      '--outDir', outDir,
    ], {
      cwd: appDirectory,
      stdio: 'pipe',
      env: {
        ...process.env,
        GITHUB_REPOSITORY: 'example/tt-turnier',
        TT_TURNIER_RELEASE_BUILD: releaseBuild,
      },
    });
  }

  releasePreview = spawn(process.execPath, [
    viteCliPath,
    'preview',
    '--config', 'vite.config.ts',
    '--host', '127.0.0.1',
    '--port', String(releasePort),
    '--strictPort',
    '--outDir', releaseDirectory,
  ], { cwd: appDirectory, stdio: 'ignore' });
  nonReleasePreview = spawn(process.execPath, [
    viteCliPath,
    'preview',
    '--config', 'vite.config.ts',
    '--host', '127.0.0.1',
    '--port', String(nonReleasePort),
    '--strictPort',
    '--outDir', nonReleaseDirectory,
  ], { cwd: appDirectory, stdio: 'ignore' });

  await Promise.all([
    waitFor(async () => {
      try {
        return (await fetch(releaseUrl)).ok;
      } catch {
        return false;
      }
    }, 'the release renderer preview'),
    waitFor(async () => {
      try {
        return (await fetch(nonReleaseUrl)).ok;
      } catch {
        return false;
      }
    }, 'the non-release renderer preview'),
  ]);

  const tempBrowserDirectory = path.join(temporaryDirectory, 'browser');
  browser = spawn(chromiumPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-allow-origins=*', '--remote-debugging-port=0',
    `--user-data-dir=${tempBrowserDirectory}`, 'about:blank',
  ], { stdio: 'ignore' });
  const activePortPath = path.join(tempBrowserDirectory, 'DevToolsActivePort');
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
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the browser tab');
  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: browserBootstrapScript });
  await cdp.send('Page.navigate', { url: releaseUrl });

  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-release-notes"]') !== null`),
    'the release-notes control in the release renderer build',
  );
  assert.deepEqual(
    await cdp.evaluate(`(() => {
      const link = document.querySelector('[data-testid="link-release-notes"]');
      return link && { href: link.href, target: link.target, rel: link.rel };
    })()`),
    { href: expectedReleaseUrl, target: '_blank', rel: 'noreferrer' },
    'the release renderer must show the configured release-notes URL',
  );

  await cdp.send('Page.navigate', { url: nonReleaseUrl });
  await waitFor(
    () => cdp.evaluate(`location.pathname === '/settings'
      && document.querySelector('[data-testid="link-release-notes"]') === null`),
    'the release-notes control to be absent from the non-release renderer build',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="link-release-notes"]') === null`),
    true,
    'the non-release renderer must not show the release-only control',
  );
});

test('Settings retries Windows update checks and displays each fresh result', async (t) => {
  const chromiumPath = process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium';
  const port = await availablePort();
  const appUrl = `http://127.0.0.1:${port}/settings`;
  const nonWindowsAppUrl = `${appUrl}?platform=non-windows`;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tt-settings-update-'));
  const vite = spawn(process.execPath, [
    path.join(appDirectory, 'node_modules/vite/bin/vite.js'),
    '--config', 'vite.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort',
  ], {
    cwd: appDirectory,
    stdio: 'ignore',
    env: {
      ...process.env,
      GITHUB_REPOSITORY: 'example/tt-turnier',
      TT_TURNIER_RELEASE_BUILD: 'true',
    },
  });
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
  }, 'the Settings app server');

  browser = spawn(chromiumPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-allow-origins=*', '--remote-debugging-port=0', `--user-data-dir=${tempDirectory}`, 'about:blank',
  ], { stdio: 'ignore' });
  const activePortPath = path.join(tempDirectory, 'DevToolsActivePort');
  let debugPort = await waitFor(async () => {
    try {
      const [value] = (await readFile(activePortPath, 'utf8')).split('\n');
      return Number(value) || false;
    } catch {
      return false;
    }
  }, 'Chromium remote debugging');
  const target = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the browser tab');

  cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: browserBootstrapScript,
  });
  await cdp.send('Page.navigate', { url: nonWindowsAppUrl });

  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="link-release-notes"]') !== null`),
    'the release-notes link on a non-Windows desktop',
  );
  await assertReleaseNotesLink(cdp);
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]') === null`),
    true,
    'Windows update status should be absent on a non-Windows desktop',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]') === null`),
    true,
    'the Windows update retry control should be absent on a non-Windows desktop',
  );
  assert.equal(
    await cdp.evaluate(`window.__updateChecks.length`),
    0,
    'a non-Windows desktop should not start a Windows update check',
  );
  await clickElement(cdp, '[data-testid="link-release-notes"]');
  assert.deepEqual(
    await cdp.evaluate(`window.__openedUrls`),
    [releaseNotesUrl],
    'a non-Windows desktop should open the configured release-notes URL through its bridge',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]') === null`),
    true,
    'opening release notes through the non-Windows desktop bridge should not show an error',
  );
  await cdp.evaluate(`window.__openExternalResult = {
    success: false,
    message: 'Der Testbrowser konnte die Versionshinweise nicht öffnen.',
  }`);
  await clickElement(cdp, '[data-testid="link-release-notes"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-copy-release-notes-url"]') !== null`),
    'the release-notes URL recovery action after a browser-open failure',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]')?.getAttribute('role')`),
    'status',
    'the release-notes browser failure should be exposed as a status message',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]')?.getAttribute('aria-live')`),
    'polite',
    'assistive technology should announce the release-notes recovery message',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]')?.textContent`),
    /Der Testbrowser konnte die Versionshinweise nicht öffnen/,
  );
  await clickElement(cdp, '[data-testid="button-copy-release-notes-url"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-release-notes-copy"]')?.textContent
      === 'Die Versionshinweise-URL wurde kopiert.'`),
    'the copied release-notes URL confirmation',
  );
  assert.equal(await cdp.evaluate(`window.__copiedText`), releaseNotesUrl);
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="status-release-notes-copy"]')?.getAttribute('aria-live')`),
    'polite',
    'assistive technology should announce the copy confirmation',
  );
  await cdp.evaluate(`window.__clipboardFails = true;
    window.__copiedText = null`);
  await clickElement(cdp, '[data-testid="button-copy-release-notes-url"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-release-notes-copy"]')?.textContent
      .includes('Bitte markiere die angezeigte URL')`),
    'manual-copy guidance when the clipboard is unavailable',
  );
  assert.equal(await cdp.evaluate(`window.__copiedText`), null);
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="text-release-notes-url"]')?.textContent`),
    releaseNotesUrl,
    'the release-notes URL should remain selectable when clipboard copying fails',
  );
  await cdp.evaluate(`window.__clipboardFails = false`);
  await cdp.evaluate(`window.__openExternalResult = { success: true }`);
  await clickElement(cdp, '[data-testid="link-release-notes"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]') === null
      && document.querySelector('[data-testid="button-copy-release-notes-url"]') === null`),
    'a successful release-notes open to clear the failure and recovery action',
  );

  await cdp.send('Page.navigate', { url: appUrl });

  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]') !== null
      && window.__updateChecks?.length === 1`),
    'the initial Windows update check',
  );
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('Suche nach')`),
    'the initial checking status',
  );
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]').disabled`), true);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]').getAttribute('aria-live')`), 'polite');
  await assertReleaseNotesLink(cdp);

  await cdp.evaluate(`window.__updateChecks[0].resolve({
    status: 'available',
    currentVersion: '1.0.0',
    latestVersion: '1.1.0',
    downloadUrl: 'https://example.com/Tischtennis-Turnier-1.1.0%20x64-signed.exe',
    checksumStatus: 'available',
    checksumUrl: 'https://github.com/example/tt-turnier/releases/download/v1.1.0/Tischtennis-Turnier-1.1.0-x64-signed.exe.sha256',
    checksum: 'a'.repeat(64),
  })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('1.1.0')`),
    'the available update result',
  );
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="link-windows-installer"]')?.href`), 'https://example.com/Tischtennis-Turnier-1.1.0%20x64-signed.exe');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="text-installer-checksum"]')?.textContent`), 'a'.repeat(64));
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-update-rate-limit-until-v1')`),
    null,
    'an available update must not create a retry deadline',
  );
  const checksumInstructions = await cdp.evaluate(`document.querySelector('[data-testid="installer-checksum-instructions"]')?.textContent`);
  assert.match(checksumInstructions, /PowerShell/);
  assert.match(checksumInstructions, /Get-FileHash -LiteralPath '\.\\Tischtennis-Turnier-1\.1\.0 x64-signed\.exe' -Algorithm SHA256/);
  assert.match(checksumInstructions, /SHA-256-Wert in der geöffneten \.sha256-Datei/);
  await clickElement(cdp, '[data-testid="button-copy-installer-check-command"]');
  assert.equal(
    await cdp.evaluate(`window.__copiedText`),
    "(Get-FileHash -LiteralPath '.\\Tischtennis-Turnier-1.1.0 x64-signed.exe' -Algorithm SHA256).Hash",
    'the copied PowerShell command must decode spaces in the release installer name',
  );
  await clickElement(cdp, '[data-testid="button-copy-installer-checksum"]');
  assert.equal(await cdp.evaluate(`window.__copiedText`), 'a'.repeat(64));
  await cdp.evaluate(`window.__copiedText = null;
    window.__testClipboard = navigator.clipboard;
    window.__testExecCommand = document.execCommand;
    delete navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    document.execCommand = (command) => {
      if (command !== 'copy') return false;
      const textarea = document.activeElement;
      window.__copiedText = textarea instanceof HTMLTextAreaElement
        ? textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)
        : null;
      return true;
    };`);
  assert.equal(await cdp.evaluate(`typeof navigator.clipboard`), 'undefined', 'the Clipboard API should be absent for the legacy-copy check');
  await clickElement(cdp, '[data-testid="button-copy-installer-checksum"]');
  assert.equal(
    await cdp.evaluate(`window.__copiedText`),
    'a'.repeat(64),
    'the legacy copy command should receive the installer checksum when the Clipboard API is absent',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]')?.textContent`),
    'Die SHA-256-Prüfsumme wurde kopiert.',
    'Settings should report success after the legacy copy command succeeds',
  );
  await cdp.evaluate(`Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: window.__testClipboard,
  });
  document.execCommand = window.__testExecCommand;
  window.__copiedText = null;`);
  await cdp.evaluate(`window.__clipboardFails = true`);
  await clickElement(cdp, '[data-testid="button-copy-installer-checksum"]');
  assert.equal(await cdp.evaluate(`window.__copiedText`), null, 'a rejected clipboard write must not be reported as copied');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="text-installer-checksum"]')?.textContent`), 'a'.repeat(64));
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]')?.textContent`),
    /markiere den Wert und kopiere ihn manuell/,
  );
  await clickElement(cdp, '[data-testid="button-copy-installer-check-command"]');
  assert.equal(
    await cdp.evaluate(`window.__copiedText`),
    null,
    'a rejected command clipboard write must not be reported as copied',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="text-installer-check-command"]')?.textContent`),
    "(Get-FileHash -LiteralPath '.\\Tischtennis-Turnier-1.1.0 x64-signed.exe' -Algorithm SHA256).Hash",
    'the PowerShell command must remain visible for manual copying',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]')?.textContent`),
    'Der Prüfbefehl konnte nicht kopiert werden. Bitte markiere ihn und kopiere ihn manuell.',
    'Settings must report the command copy failure without claiming success',
  );
  await cdp.evaluate(`window.__clipboardFails = false`);
  await clickElement(cdp, '[data-testid="link-installer-checksum"]');
  assert.deepEqual(await cdp.evaluate(`window.__openedUrls`), [
    'https://github.com/example/tt-turnier/releases/download/v1.1.0/Tischtennis-Turnier-1.1.0-x64-signed.exe.sha256',
  ]);
  await assertReleaseNotesLink(cdp);

  await clickElement(cdp, '[data-testid="button-check-desktop-update"]');
  await waitFor(
    () => cdp.evaluate(`window.__updateChecks.length === 2
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('Suche nach')`),
    'the retry to call the update bridge and show checking',
  );
  assert.equal(await cdp.evaluate(`window.__updateChecks[1].url`), releaseNotesUrl);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]').disabled`), true);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]').textContent.includes('Wird geprüft')`), true);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="link-windows-installer"]') === null`), true, 'old installer details must be hidden while refreshing');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="installer-checksum"]') === null`), true, 'old checksum container must be hidden while refreshing');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="text-installer-checksum"]') === null`), true, 'old checksum details must be hidden while refreshing');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]') === null`), true, 'old update feedback must be cleared while refreshing');
  await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]').click()`);
  assert.equal(await cdp.evaluate(`window.__updateChecks.length`), 2, 'a disabled retry must not start another lookup');
  await assertReleaseNotesLink(cdp);

  await cdp.evaluate(`window.__updateChecks[1].resolve({
    status: 'available',
    currentVersion: '1.1.0',
    latestVersion: '1.2.0',
    downloadUrl: 'https://example.com/installer%27s-v1.2.exe',
    checksumStatus: 'available',
    checksumUrl: 'https://example.com/installer-v1.2.exe.sha256',
    checksum: 'd'.repeat(64),
  })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('1.2.0')`),
    'the fresh available update result',
  );
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="link-windows-installer"]')?.href`), 'https://example.com/installer%27s-v1.2.exe');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="text-installer-checksum"]')?.textContent`), 'd'.repeat(64));
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="link-installer-checksum"]')?.href`), 'https://example.com/installer-v1.2.exe.sha256');
  const apostropheInstallerCheckCommand = await cdp.evaluate(`document.querySelector('[data-testid="text-installer-check-command"]')?.textContent`);
  assert.equal(
    apostropheInstallerCheckCommand,
    "(Get-FileHash -LiteralPath '.\\installer''s-v1.2.exe' -Algorithm SHA256).Hash",
    'the displayed PowerShell command must escape apostrophes in the release installer name',
  );
  await clickElement(cdp, '[data-testid="button-copy-installer-check-command"]');
  assert.equal(
    await cdp.evaluate(`window.__copiedText`),
    apostropheInstallerCheckCommand,
    'the copied PowerShell command must match the safely escaped displayed command',
  );
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="link-windows-installer"]')?.href.includes('installer.exe')`), false);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="text-installer-checksum"]')?.textContent === 'a'.repeat(64)`), false);
  await assertReleaseNotesLink(cdp);

  await clickElement(cdp, '[data-testid="button-check-desktop-update"]');
  await waitFor(
    () => cdp.evaluate(`window.__updateChecks.length === 3
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('Suche nach')`),
    'a retry to check missing checksum handling',
  );
  await assertReleaseNotesLink(cdp);
  await cdp.evaluate(`window.__updateChecks[2].resolve({
    status: 'available',
    currentVersion: '1.0.0',
    latestVersion: '1.3.0',
    downloadUrl: 'https://example.com/installer-v1.3.exe',
    installerSigned: false,
    checksumStatus: 'missing',
  })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-installer-checksum"]')?.textContent.includes('keine SHA-256-Prüfsummendatei')`),
    'the missing checksum explanation',
  );
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="link-windows-installer"]')?.href`), 'https://example.com/installer-v1.3.exe');
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="link-windows-installer"]')?.textContent`),
    /Nicht signierten Installer/,
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="status-unsigned-installer"]')?.textContent`),
    /nicht signierter Installer verfügbar/,
  );
  await cdp.evaluate(`window.__openExternalResult = {
    success: false,
    message: 'Der Testbrowser konnte den Installer-Link nicht öffnen.',
  }`);
  await clickElement(cdp, '[data-testid="link-windows-installer"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]')
      ?.textContent.includes('Der Testbrowser konnte den Installer-Link nicht öffnen.')`),
    'the browser-open failure for the unsigned installer',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="status-unsigned-installer"]')?.textContent`),
    /nicht signierter Installer verfügbar/,
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]')?.textContent`),
    /Der Testbrowser konnte den Installer-Link nicht öffnen/,
  );
  await assertReleaseNotesLink(cdp);
  await cdp.evaluate(`window.__openExternalResult = { success: true }`);
  await clickElement(cdp, '[data-testid="link-windows-installer"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-update-feedback"]') === null`),
    'a successful retry after the browser-open failure',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="status-unsigned-installer"]')?.textContent`),
    /nicht signierter Installer verfügbar/,
  );
  await assertReleaseNotesLink(cdp);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]').disabled`), false);
  await assertReleaseNotesLink(cdp);

  await clickElement(cdp, '[data-testid="button-check-desktop-update"]');
  await waitFor(
    () => cdp.evaluate(`window.__updateChecks.length === 4
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('Suche nach')`),
    'a retry after a missing checksum',
  );
  await assertReleaseNotesLink(cdp);
  await cdp.evaluate(`window.__updateChecks[3].resolve({ status: 'unavailable' })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('konnte gerade nicht geprüft werden')`),
    'the unavailable result returned by the update bridge',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-update-rate-limit-until-v1')`),
    null,
    'an unavailable result must not create a retry deadline',
  );
  await assertReleaseNotesLink(cdp);

  await clickElement(cdp, '[data-testid="button-check-desktop-update"]');
  await waitFor(
    () => cdp.evaluate(`window.__updateChecks.length === 5`),
    'a retry after an unavailable result',
  );
  await cdp.evaluate(`window.__updateChecks[4].reject(new Error('update lookup failed'))`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('konnte gerade nicht geprüft werden')`),
    'the inline unavailable feedback after a lookup error',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-update-rate-limit-until-v1')`),
    null,
    'a generic lookup error must not create a retry deadline',
  );

  await clickElement(cdp, '[data-testid="button-check-desktop-update"]');
  await waitFor(
    () => cdp.evaluate(`window.__updateChecks.length === 6`),
    'a retry after a generic lookup error',
  );
  await cdp.evaluate(`window.__updateChecks[5].resolve({ status: 'rate-limited', retryAfterMs: 120_000 })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('erneute Prüfung ist in')`),
    'the rate-limit feedback in Settings',
  );
  const rateLimitMessage = await cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]').textContent`);
  assert.equal(rateLimitMessage.includes('API rate limit'), false, 'technical response details must not be shown');
  assert.match(rateLimitMessage, /erneute Prüfung ist in (?:119|120) Sekunden möglich/);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]').disabled`), true);
  await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]').click()`);
  assert.equal(await cdp.evaluate(`window.__updateChecks.length`), 6, 'a rate-limited result must block manual retries');
  await assertReleaseNotesLink(cdp);

  const priorBrowser = browser;
  cdp.close();
  cdp = null;
  await new Promise((resolve, reject) => {
    if (priorBrowser.exitCode !== null) return resolve();
    priorBrowser.once('exit', resolve);
    priorBrowser.once('error', reject);
    priorBrowser.kill('SIGTERM');
  });
  await rm(activePortPath, { force: true });
  browser = spawn(chromiumPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-allow-origins=*', '--remote-debugging-port=0', `--user-data-dir=${tempDirectory}`, 'about:blank',
  ], { stdio: 'ignore' });
  debugPort = await waitFor(async () => {
    try {
      const [value] = (await readFile(activePortPath, 'utf8')).split('\n');
      return Number(value) || false;
    } catch {
      return false;
    }
  }, 'Chromium after restarting the app');
  const restartedTarget = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
      return response.ok ? response.json() : false;
    } catch {
      return false;
    }
  }, 'the restarted browser tab');
  cdp = createCdpClient(restartedTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: browserBootstrapScript });
  await cdp.send('Page.navigate', { url: appUrl });
  await waitFor(
    () => cdp.evaluate(`location.pathname === '/settings'
      && window.__updateChecks.length === 6
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('erneute Prüfung ist in')
      && document.querySelector('[data-testid="button-check-desktop-update"]').disabled`),
    'the persisted rate-limit cooldown after restarting the desktop app',
  );
  const persistedRateLimitMessage = await cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]').textContent`);
  assert.match(persistedRateLimitMessage, /erneute Prüfung ist in \d+ Sekunden möglich/);
  const persistedRetrySeconds = Number(persistedRateLimitMessage.match(/in (\d+) Sekunden/)?.[1]);
  assert.ok(persistedRetrySeconds > 0 && persistedRetrySeconds <= 120, 'the persisted retry deadline should remain within its original two-minute window');
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-update-rate-limit-until-v1') !== null`),
    true,
    'the retry deadline should be stored outside component memory',
  );

  await clickElement(cdp, '[data-testid="link-overview"]');
  await waitFor(
    () => cdp.evaluate(`location.pathname === '/' && document.querySelector('[data-testid="link-settings"]') !== null`),
    'the overview after leaving Settings',
  );
  await clickElement(cdp, '[data-testid="link-settings"]');
  await waitFor(
    () => cdp.evaluate(`location.pathname === '/settings'
      && window.__updateChecks.length === 6
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('erneute Prüfung ist in')
      && document.querySelector('[data-testid="button-check-desktop-update"]').disabled`),
    'the rate-limit cooldown after returning to Settings',
  );
  await cdp.evaluate(`window.__advanceClock(121_000)`);
  await waitFor(
    () => cdp.evaluate(`!document.querySelector('[data-testid="button-check-desktop-update"]').disabled
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('Du kannst jetzt erneut prüfen')`),
    'the end of the rate-limit cooldown',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-update-rate-limit-until-v1')`),
    null,
    'an expired retry deadline must be removed from storage',
  );
  await clickElement(cdp, '[data-testid="button-check-desktop-update"]');
  await waitFor(
    () => cdp.evaluate(`window.__updateChecks.length === 7`),
    'a retry after the rate-limit cooldown',
  );
  assert.equal(await cdp.evaluate(`window.__updateChecks[6].url`), releaseNotesUrl);
  await cdp.evaluate(`window.__updateChecks[6].resolve({ status: 'current', currentVersion: '1.2.0' })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('aktuelle Windows-Version (1.2.0)')`),
    'the fresh update result after returning to Settings',
  );
  assert.equal(
    await cdp.evaluate(`localStorage.getItem('tt-turnier-update-rate-limit-until-v1')`),
    null,
    'a current-version result after expiry must not recreate a retry deadline',
  );

  await clickElement(cdp, '[data-testid="button-check-desktop-update"]');
  await waitFor(
    () => cdp.evaluate(`window.__updateChecks.length === 8
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('Suche nach')`),
    'a lookup that remains pending after leaving Settings',
  );
  await clickElement(cdp, '[data-testid="link-overview"]');
  await waitFor(
    () => cdp.evaluate(`location.pathname === '/'`),
    'leaving Settings while a lookup is pending',
  );
  await clickElement(cdp, '[data-testid="link-settings"]');
  await waitFor(
    () => cdp.evaluate(`location.pathname === '/settings' && window.__updateChecks.length === 9`),
    'the new Settings visit to start a newer lookup',
  );
  await cdp.evaluate(`window.__updateChecks[8].resolve({ status: 'current', currentVersion: '1.3.0' })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('aktuelle Windows-Version (1.3.0)')`),
    'the newer lookup result',
  );
  await cdp.evaluate(`window.__updateChecks[7].resolve({
    status: 'available',
    currentVersion: '1.2.0',
    latestVersion: '1.4.0',
    downloadUrl: 'https://example.com/stale-installer.exe',
    checksumStatus: 'available',
    checksumUrl: 'https://example.com/stale-installer.exe.sha256',
    checksum: 'b'.repeat(64),
  })`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent`),
    /aktuelle Windows-Version \(1\.3\.0\)/,
    'a late result from the earlier Settings visit must not replace the newer result',
  );
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="link-windows-installer"]') === null`), true);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="installer-checksum"]') === null`), true);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="text-installer-checksum"]') === null`), true);

  await clickElement(cdp, '[data-testid="button-check-desktop-update"]');
  await waitFor(
    () => cdp.evaluate(`window.__updateChecks.length === 10
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('Suche nach')`),
    'another lookup left pending before leaving Settings',
  );
  await clickElement(cdp, '[data-testid="link-overview"]');
  await waitFor(
    () => cdp.evaluate(`location.pathname === '/'`),
    'leaving Settings before the stale lookup resolves',
  );
  await clickElement(cdp, '[data-testid="link-settings"]');
  await waitFor(
    () => cdp.evaluate(`location.pathname === '/settings'
      && window.__updateChecks.length === 11
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('Suche nach')`),
    'returning to Settings with a newer lookup still in flight',
  );
  await cdp.evaluate(`window.__updateChecks[9].resolve({
    status: 'available',
    currentVersion: '1.3.0',
    latestVersion: '1.5.0',
    downloadUrl: 'https://example.com/stale-in-flight.exe',
    checksumStatus: 'available',
    checksumUrl: 'https://example.com/stale-in-flight.exe.sha256',
    checksum: 'c'.repeat(64),
  })`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent`),
    /Suche nach/,
    'a stale lookup resolving while a newer lookup is running must not replace the checking state',
  );
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]').disabled`), true);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="link-windows-installer"]') === null`), true);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="installer-checksum"]') === null`), true);
  await cdp.evaluate(`window.__updateChecks[10].resolve({ status: 'current', currentVersion: '1.3.0' })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('aktuelle Windows-Version (1.3.0)')`),
    'the newer in-flight lookup to finish cleanly',
  );

  await clickElement(cdp, '[data-testid="button-check-desktop-update"]');
  await waitFor(
    () => cdp.evaluate(`window.__updateChecks.length === 12
      && document.querySelector('[data-testid="status-desktop-update"]')?.textContent.includes('Suche nach')`),
    'a lookup with an unreadable checksum sidecar',
  );
  await cdp.evaluate(`window.__updateChecks[11].resolve({
    status: 'available',
    currentVersion: '1.3.0',
    latestVersion: '1.6.0',
    downloadUrl: 'https://example.com/Tischtennis-Turnier-1.6.0-x64-unsigned.exe',
    installerSigned: false,
    checksumStatus: 'unavailable',
    checksumUrl: 'https://example.com/Tischtennis-Turnier-1.6.0-x64-unsigned.exe.sha256',
  })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-installer-checksum"]')?.textContent.includes('manuell mit dem Hash')`),
    'the manual check explanation for an unreadable checksum',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="link-windows-installer"]')?.href`),
    'https://example.com/Tischtennis-Turnier-1.6.0-x64-unsigned.exe',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="link-installer-checksum"]')?.href`),
    'https://example.com/Tischtennis-Turnier-1.6.0-x64-unsigned.exe.sha256',
  );
  const unreadableChecksumInstructions = await cdp.evaluate(`document.querySelector('[data-testid="installer-checksum-instructions"]')?.textContent`);
  assert.match(unreadableChecksumInstructions, /PowerShell/);
  assert.match(unreadableChecksumInstructions, /Get-FileHash -LiteralPath '\.\\Tischtennis-Turnier-1\.6\.0-x64-unsigned\.exe' -Algorithm SHA256/);
  assert.match(unreadableChecksumInstructions, /SHA-256-Wert in der geöffneten \.sha256-Datei/);
  assert.match(unreadableChecksumInstructions, /Bei einer Abweichung den Installer nicht starten/);
  await clickElement(cdp, '[data-testid="button-copy-installer-check-command"]');
  assert.equal(
    await cdp.evaluate(`window.__copiedText`),
    "(Get-FileHash -LiteralPath '.\\Tischtennis-Turnier-1.6.0-x64-unsigned.exe' -Algorithm SHA256).Hash",
    'the copied PowerShell command in the unreadable-checksum fallback must target the downloaded installer',
  );

  await cdp.evaluate(`window.__portableUpdatePromise = new Promise((resolve) => {
    window.__resolvePortableUpdate = resolve;
  }); undefined`);
  await clickElement(cdp, '[data-testid="button-portable-update"]');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="status-portable-update-progress"]')
      ?.textContent.includes('Wähle die ZIP-Datei')`),
    'the portable update file-selection progress',
  );
  for (const [stage, message] of [
    ['checksum', 'Prüfe ZIP-Prüfsumme …'],
    ['extraction', 'Entpacke die ZIP …'],
    ['validation', 'Prüfe App-Dateien …'],
    ['launch', 'Starte die geprüfte Version …'],
  ]) {
    await cdp.evaluate(`window.__portableUpdateProgressCallback(${JSON.stringify({ stage, message })})`);
    await waitFor(
      () => cdp.evaluate(`document.querySelector('[data-testid="status-portable-update-progress"]')
        ?.textContent === ${JSON.stringify(message)}`),
      `the portable update ${stage} progress`,
    );
    assert.equal(
      await cdp.evaluate(`document.querySelector('[data-testid="status-portable-update-progress"]')?.textContent`),
      message,
    );
  }
  await cdp.evaluate(`window.__resolvePortableUpdate({
    status: 'failed',
    stage: 'validation',
    recoveryFolder: 'C:\\\\Apps\\\\Tischtennis-Turnier',
    message: 'Die App-Dateien sind unvollständig.',
  })`);
  await waitFor(
    () => cdp.evaluate(`document.querySelector('[data-testid="button-portable-update-recovery"]') !== null`),
    'the previous app folder recovery action after validation fails',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('[data-testid="status-portable-update"]')?.textContent`),
    /Fehler bei der Validierung.*Die bisherige App bleibt verfügbar/,
  );
  await clickElement(cdp, '[data-testid="button-portable-update-recovery"]');
  assert.equal(await cdp.evaluate(`window.__openedRecoveryFolder`), true);

  await cdp.send('Page.navigate', { url: `${appUrl}?no-desktop-bridge` });
  await waitFor(
    () => cdp.evaluate(`location.search.includes('no-desktop-bridge')
      && document.querySelector('[data-testid="link-release-notes"]') !== null`),
    'Settings without a desktop bridge',
  );
  assert.equal(await cdp.evaluate(`window.ttTurnierDesktop === undefined`), true);
  await assertReleaseNotesLink(cdp);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="status-desktop-update"]') === null`), true);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="button-check-desktop-update"]') === null`), true);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="panel-portable-update"]') === null`), true);
  await clickElement(cdp, '[data-testid="link-release-notes"]');
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = await response.json();
    return targets.some((entry) => entry.type === 'page' && entry.url === releaseNotesUrl);
  }, 'the release notes opening in a new browser tab');
});
