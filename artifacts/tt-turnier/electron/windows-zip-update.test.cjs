const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  getZipReleaseVersion,
  pathsOverlap,
  previewWindowsZipUpdate,
  readPackagedPackageJson,
  stageAndLaunchWindowsZipUpdate,
  verifyChecksumText,
  verifyZipChecksum,
} = require('./windows-zip-update.cjs');

test('recognizes only supported Windows ZIP filenames', () => {
  assert.equal(getZipReleaseVersion('Tischtennis-Turnier-1.3.0-x64-signed.zip'), '1.3.0');
  assert.equal(getZipReleaseVersion('Tischtennis-Turnier-1.3.0-x64-unsigned.zip'), '1.3.0');
  assert.equal(getZipReleaseVersion('Tischtennis-Turnier-latest-x64-unsigned.zip'), null);
  assert.equal(getZipReleaseVersion('other-app-1.3.0-x64-unsigned.zip'), null);
});

test('requires a matching SHA-256 checksum and filename', () => {
  const fileName = 'Tischtennis-Turnier-1.3.0-x64-unsigned.zip';
  const hash = 'a'.repeat(64);
  assert.equal(verifyChecksumText(`${hash}  ${fileName}\n`, fileName, hash), true);
  assert.equal(verifyChecksumText(`${hash}  another.zip\n`, fileName, hash), false);
  assert.equal(verifyChecksumText(`${hash}  ${fileName}\nextra\n`, fileName, hash), false);
  assert.equal(verifyChecksumText(`${'b'.repeat(64)}  ${fileName}\n`, fileName, hash), false);
});

test('README PowerShell ZIP check verifies the checksum and reports missing files', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-turnier-readme-zip-check-'));
  const zipName = 'Tischtennis-Turnier-1.3.0-x64-unsigned.zip';
  const zipPath = path.join(directory, zipName);
  const checksumPath = `${zipPath}.sha256`;
  const readme = await fs.readFile(path.resolve(__dirname, '../README.md'), 'utf8');
  const match = readme.match(
    /## Portable ZIP herunterladen und prüfen[\s\S]*?```powershell\n([\s\S]*?)```/,
  );
  assert.ok(match, 'The README must contain its documented PowerShell ZIP check.');
  const documentedScript = match[1].replace(
    "'.\\Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.zip'",
    `'${zipName}'`,
  );
  const script = `try {\n${documentedScript}\n} catch {\n  [Console]::Error.WriteLine($_.Exception.Message)\n  exit 1\n}\n`;
  const scriptPath = path.join(directory, 'verify-readme-zip.ps1');
  const bytes = Buffer.from('README checksum test ZIP bytes');
  const hash = createHash('sha256').update(bytes).digest('hex');

  const runCheck = () => spawnSync(
    'pwsh',
    ['-NoProfile', '-NonInteractive', '-File', scriptPath],
    { cwd: directory, encoding: 'utf8' },
  );
  const assertRejectedWith = (result, message) => {
    assert.ifError(result.error);
    assert.notEqual(result.status, 0, `Expected the README check to reject: ${message}`);
    assert.match(`${result.stdout}\n${result.stderr}`, new RegExp(message));
  };

  try {
    await fs.writeFile(scriptPath, script);
    await fs.writeFile(zipPath, bytes);
    await fs.writeFile(checksumPath, `${hash}  ${zipName}\n`);
    const validResult = runCheck();
    assert.ifError(validResult.error);
    assert.equal(validResult.status, 0, validResult.stderr);
    assert.match(validResult.stdout, /Prüfsumme stimmt überein/);

    await fs.writeFile(checksumPath, `${'0'.repeat(64)}  ${zipName}\n`);
    assertRejectedWith(runCheck(), 'Prüfsumme stimmt nicht überein');

    await fs.writeFile(checksumPath, `${hash}  another.zip\n`);
    assertRejectedWith(runCheck(), 'Dateiname in der Prüfsummendatei stimmt nicht');

    await fs.writeFile(checksumPath, 'not-a-checksum\n');
    assertRejectedWith(runCheck(), 'Prüfsummendatei ist ungültig');

    await fs.rm(zipPath);
    const missingZip = runCheck();
    assertRejectedWith(missingZip, 'ZIP-Datei fehlt');
    assert.match(`${missingZip.stdout}\n${missingZip.stderr}`, /ZIP und Prüfsummendatei aus demselben Release/);
    assert.match(`${missingZip.stdout}\n${missingZip.stderr}`, /keine ungeprüfte ZIP-Datei/);

    await fs.writeFile(zipPath, bytes);
    await fs.rm(checksumPath);
    const missingChecksum = runCheck();
    assertRejectedWith(missingChecksum, 'Prüfsummendatei fehlt');
    assert.match(`${missingChecksum.stdout}\n${missingChecksum.stderr}`, /ZIP und Prüfsummendatei aus demselben Release/);
    assert.match(`${missingChecksum.stdout}\n${missingChecksum.stderr}`, /keine ungeprüfte ZIP-Datei/);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('does not stage folders that overlap the running app', () => {
  assert.equal(pathsOverlap('/apps/current', '/apps/current'), true);
  assert.equal(pathsOverlap('/apps/current', '/apps/current/new-version'), true);
  assert.equal(pathsOverlap('/apps/current/new-version', '/apps/current'), true);
  assert.equal(pathsOverlap('/apps/current', '/apps/new-version'), false);
});

test('checks an adjacent checksum file against the ZIP bytes', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-turnier-zip-checksum-'));
  const zipPath = path.join(directory, 'Tischtennis-Turnier-1.3.0-x64-unsigned.zip');
  const bytes = Buffer.from('test zip bytes');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const wrongHash = hash === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
  const checksumCases = JSON.parse(await fs.readFile(
    path.resolve(__dirname, '../../../scripts/windows-zip-checksum-cases.json'),
    'utf8',
  ));
  const fileName = path.basename(zipPath);
  try {
    await fs.writeFile(zipPath, bytes);
    for (const checksumCase of checksumCases) {
      const contents = checksumCase.contents
        .replaceAll('{{HASH}}', hash)
        .replaceAll('{{UPPER_HASH}}', hash.toUpperCase())
        .replaceAll('{{WRONG_HASH}}', wrongHash)
        .replaceAll('{{FILENAME}}', fileName)
        .replaceAll('{{LOWERCASE_FILENAME}}', fileName.toLowerCase());
      let checksumBytes;
      if (checksumCase.encoding === 'utf16le') {
        checksumBytes = Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from(contents, 'utf16le'),
        ]);
      } else if (checksumCase.encoding === 'utf8-with-invalid-byte') {
        const invalidByteAfter = checksumCase.invalidByteAfter.replaceAll('{{HASH}}', hash);
        const splitIndex = contents.indexOf(invalidByteAfter) + invalidByteAfter.length;
        checksumBytes = Buffer.concat([
          Buffer.from(contents.slice(0, splitIndex), 'utf8'),
          Buffer.from([0xff]),
          Buffer.from(contents.slice(splitIndex), 'utf8'),
        ]);
      } else {
        checksumBytes = Buffer.from(contents, 'utf8');
      }
      await fs.writeFile(`${zipPath}.sha256`, checksumBytes);
      if (checksumCase.valid) {
        assert.equal(
          await verifyZipChecksum(zipPath),
          '1.3.0',
          `Checksum case '${checksumCase.name}' should be accepted.`,
        );
      } else {
        await assert.rejects(
          () => verifyZipChecksum(zipPath),
          /Prüfsumme fehlt, ist ungültig oder passt nicht/,
          `Checksum case '${checksumCase.name}' should be rejected.`,
        );
      }
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('previews the verified version and destination without creating an app folder', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-turnier-zip-preview-'));
  const currentDirectory = path.join(directory, 'old-version');
  const targetDirectory = path.join(directory, 'new-versions');
  const zipPath = path.join(directory, 'Tischtennis-Turnier-1.3.0-x64-unsigned.zip');
  const bytes = Buffer.from('preview ZIP bytes');
  const hash = createHash('sha256').update(bytes).digest('hex');
  try {
    await fs.mkdir(currentDirectory);
    await fs.mkdir(targetDirectory);
    await fs.writeFile(path.join(currentDirectory, 'Tischtennis-Turnier.exe'), 'old app');
    await fs.writeFile(zipPath, bytes);
    await fs.writeFile(`${zipPath}.sha256`, `${hash}  ${path.basename(zipPath)}\n`);
    const preview = await previewWindowsZipUpdate({
      zipPath,
      parentDirectory: targetDirectory,
      currentVersion: '1.2.0',
      currentExecutable: path.join(currentDirectory, 'Tischtennis-Turnier.exe'),
      platform: 'win32',
    });

    assert.deepEqual(preview, {
      status: 'ready',
      version: '1.3.0',
      folder: path.join(targetDirectory, 'Tischtennis-Turnier-1.3.0'),
      hash,
    });
    assert.deepEqual(await fs.readdir(targetDirectory), []);
    assert.equal(await fs.readFile(path.join(currentDirectory, 'Tischtennis-Turnier.exe'), 'utf8'), 'old app');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('validates a staged version before launch while preserving the old app', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-turnier-zip-stage-'));
  const currentDirectory = path.join(directory, 'old-version');
  const targetDirectory = path.join(directory, 'new-versions');
  const zipPath = path.join(targetDirectory, 'Tischtennis-Turnier-1.3.0-x64-unsigned.zip');
  const zipBytes = Buffer.from('test zip bytes');
  const hash = createHash('sha256').update(zipBytes).digest('hex');
  const oldExecutable = path.join(currentDirectory, 'Tischtennis-Turnier.exe');
  let openedPath;
  const progressStages = [];
  try {
    await fs.mkdir(currentDirectory, { recursive: true });
    await fs.mkdir(targetDirectory, { recursive: true });
    await fs.writeFile(oldExecutable, 'old app');
    await fs.writeFile(zipPath, zipBytes);
    await fs.writeFile(`${zipPath}.sha256`, `${hash}  ${path.basename(zipPath)}\n`);

    const result = await stageAndLaunchWindowsZipUpdate({
      zipPath,
      parentDirectory: targetDirectory,
      currentVersion: '1.2.0',
      currentExecutable: oldExecutable,
      platform: 'win32',
      onProgress: (stage) => progressStages.push(stage),
      extractZip: async (_archivePath, destinationPath) => {
        const appRoot = path.join(destinationPath, 'Tischtennis-Turnier-win32-x64');
        const executable = path.join(appRoot, 'Tischtennis-Turnier.exe');
        await fs.mkdir(path.join(appRoot, 'resources', 'app.asar'), { recursive: true });
        await fs.writeFile(executable, 'new app');
        await fs.writeFile(
          path.join(appRoot, 'resources', 'app.asar', 'package.json'),
          JSON.stringify({ version: '1.3.0' }),
        );
      },
      openPath: async (filePath) => { openedPath = filePath; return ''; },
    });

    assert.equal(result.status, 'started');
    assert.equal(result.version, '1.3.0');
    assert.equal(result.recoveryFolder, currentDirectory);
    assert.deepEqual(progressStages, ['checksum', 'checksum', 'extraction', 'validation', 'launch']);
    assert.equal(openedPath, path.join(result.folder, 'Tischtennis-Turnier-win32-x64', 'Tischtennis-Turnier.exe'));
    assert.equal(await fs.readFile(oldExecutable, 'utf8'), 'old app');
    assert.equal(await fs.readFile(openedPath, 'utf8'), 'new app');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('keeps the previous app available when Windows cannot launch the staged version', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-turnier-zip-launch-failure-'));
  const currentDirectory = path.join(directory, 'old-version');
  const targetDirectory = path.join(directory, 'new-versions');
  const zipPath = path.join(targetDirectory, 'Tischtennis-Turnier-1.3.0-x64-unsigned.zip');
  const zipBytes = Buffer.from('test zip bytes');
  const hash = createHash('sha256').update(zipBytes).digest('hex');
  const oldExecutable = path.join(currentDirectory, 'Tischtennis-Turnier.exe');
  try {
    await fs.mkdir(currentDirectory, { recursive: true });
    await fs.mkdir(targetDirectory, { recursive: true });
    await fs.writeFile(oldExecutable, 'old app');
    await fs.writeFile(zipPath, zipBytes);
    await fs.writeFile(`${zipPath}.sha256`, `${hash}  ${path.basename(zipPath)}\n`);

    const result = await stageAndLaunchWindowsZipUpdate({
      zipPath,
      parentDirectory: targetDirectory,
      currentVersion: '1.2.0',
      currentExecutable: oldExecutable,
      platform: 'win32',
      extractZip: async (_archivePath, destinationPath) => {
        const appRoot = path.join(destinationPath, 'Tischtennis-Turnier-win32-x64');
        await fs.mkdir(path.join(appRoot, 'resources', 'app.asar'), { recursive: true });
        await fs.writeFile(path.join(appRoot, 'Tischtennis-Turnier.exe'), 'new app');
        await fs.writeFile(
          path.join(appRoot, 'resources', 'app.asar', 'package.json'),
          JSON.stringify({ version: '1.3.0' }),
        );
      },
      openPath: async () => { throw new Error('Windows could not start the application.'); },
    });

    assert.equal(result.status, 'launch-failed');
    assert.equal(result.recoveryFolder, currentDirectory);
    assert.match(result.message, /Windows could not start the application/);
    assert.equal(await fs.readFile(oldExecutable, 'utf8'), 'old app');
    assert.equal(
      await fs.readFile(path.join(result.folder, 'Tischtennis-Turnier-win32-x64', 'Tischtennis-Turnier.exe'), 'utf8'),
      'new app',
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('rejects a ZIP replaced after verification and keeps the installed app available', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-turnier-zip-replaced-'));
  const currentDirectory = path.join(directory, 'old-version');
  const targetDirectory = path.join(directory, 'new-versions');
  const zipPath = path.join(targetDirectory, 'Tischtennis-Turnier-1.3.0-x64-unsigned.zip');
  const verifiedBytes = Buffer.from('verified zip bytes');
  const replacementBytes = Buffer.from('replacement zip bytes');
  const verifiedHash = createHash('sha256').update(verifiedBytes).digest('hex');
  const oldExecutable = path.join(currentDirectory, 'Tischtennis-Turnier.exe');
  try {
    await fs.mkdir(currentDirectory, { recursive: true });
    await fs.mkdir(targetDirectory, { recursive: true });
    await fs.writeFile(oldExecutable, 'old app');
    await fs.writeFile(zipPath, verifiedBytes);
    await fs.writeFile(`${zipPath}.sha256`, `${verifiedHash}  ${path.basename(zipPath)}\n`);

    await assert.rejects(() => stageAndLaunchWindowsZipUpdate({
      zipPath,
      parentDirectory: targetDirectory,
      currentVersion: '1.2.0',
      currentExecutable: oldExecutable,
      platform: 'win32',
      extractZip: async (archivePath, _destinationPath, expectedHash) => {
        await fs.writeFile(archivePath, replacementBytes);
        const bytesReadForExtraction = await fs.readFile(archivePath);
        const extractionHash = createHash('sha256').update(bytesReadForExtraction).digest('hex');
        if (extractionHash !== expectedHash) throw new Error('The ZIP changed after checksum verification.');
      },
      openPath: async () => { throw new Error('The replacement ZIP must never launch.'); },
    }), /ZIP konnte nicht sicher und vollständig entpackt werden/);

    assert.equal(await fs.readFile(oldExecutable, 'utf8'), 'old app');
    assert.deepEqual((await fs.readdir(targetDirectory)).sort(), [
      path.basename(zipPath),
      `${path.basename(zipPath)}.sha256`,
    ].sort());
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('rejects a ZIP changed after the confirmation preview before extraction', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-turnier-zip-preview-changed-'));
  const currentDirectory = path.join(directory, 'old-version');
  const targetDirectory = path.join(directory, 'new-versions');
  const zipPath = path.join(targetDirectory, 'Tischtennis-Turnier-1.3.0-x64-unsigned.zip');
  const bytes = Buffer.from('confirmed ZIP bytes');
  const changedBytes = Buffer.from('changed after preview');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const oldExecutable = path.join(currentDirectory, 'Tischtennis-Turnier.exe');
  let extracted = false;
  try {
    await fs.mkdir(currentDirectory);
    await fs.mkdir(targetDirectory);
    await fs.writeFile(oldExecutable, 'old app');
    await fs.writeFile(zipPath, bytes);
    await fs.writeFile(`${zipPath}.sha256`, `${hash}  ${path.basename(zipPath)}\n`);
    const preview = await previewWindowsZipUpdate({
      zipPath,
      parentDirectory: targetDirectory,
      currentVersion: '1.2.0',
      currentExecutable: oldExecutable,
      platform: 'win32',
    });
    await fs.writeFile(zipPath, changedBytes);
    await fs.writeFile(`${zipPath}.sha256`, `${createHash('sha256').update(changedBytes).digest('hex')}  ${path.basename(zipPath)}\n`);

    await assert.rejects(() => stageAndLaunchWindowsZipUpdate({
      zipPath,
      parentDirectory: targetDirectory,
      currentVersion: '1.2.0',
      currentExecutable: oldExecutable,
      platform: 'win32',
      expectedPreviewHash: preview.hash,
      extractZip: async () => { extracted = true; },
      openPath: async () => '',
    }), /ZIP-Datei wurde nach der Vorschau geändert/);

    assert.equal(extracted, false);
    assert.equal(await fs.readFile(oldExecutable, 'utf8'), 'old app');
    assert.deepEqual((await fs.readdir(targetDirectory)).sort(), [
      path.basename(zipPath),
      `${path.basename(zipPath)}.sha256`,
    ].sort());
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('rejects an invalid package version and does not launch it', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-turnier-zip-invalid-'));
  const currentDirectory = path.join(directory, 'old-version');
  const targetDirectory = path.join(directory, 'new-versions');
  const zipPath = path.join(targetDirectory, 'Tischtennis-Turnier-1.3.0-x64-unsigned.zip');
  const zipBytes = Buffer.from('test zip bytes');
  const hash = createHash('sha256').update(zipBytes).digest('hex');
  let launched = false;
  try {
    await fs.mkdir(currentDirectory, { recursive: true });
    await fs.mkdir(targetDirectory, { recursive: true });
    await fs.writeFile(zipPath, zipBytes);
    await fs.writeFile(`${zipPath}.sha256`, `${hash}  ${path.basename(zipPath)}\n`);
    await assert.rejects(() => stageAndLaunchWindowsZipUpdate({
      zipPath,
      parentDirectory: targetDirectory,
      currentVersion: '1.2.0',
      currentExecutable: path.join(currentDirectory, 'Tischtennis-Turnier.exe'),
      platform: 'win32',
      extractZip: async (_archivePath, destinationPath) => {
        const appRoot = path.join(destinationPath, 'App');
        await fs.mkdir(path.join(appRoot, 'resources', 'app.asar'), { recursive: true });
        await fs.writeFile(path.join(appRoot, 'Tischtennis-Turnier.exe'), 'new app');
        await fs.writeFile(
          path.join(appRoot, 'resources', 'app.asar', 'package.json'),
          JSON.stringify({ version: '9.9.9' }),
        );
      },
      openPath: async () => { launched = true; return ''; },
    }), /nennt Version 1\.3\.0, enthält aber App-Version 9\.9\.9/);
    assert.equal(launched, false);
    const remainingEntries = await fs.readdir(targetDirectory);
    assert.deepEqual(remainingEntries.sort(), [
      path.basename(zipPath),
      `${path.basename(zipPath)}.sha256`,
    ].sort());
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

const signedUpdateZipPath = process.env.TT_TURNIER_SIGNED_UPDATE_ZIP;
const signedUpdateTestRoot = process.env.TT_TURNIER_SIGNED_UPDATE_ROOT;
const signedUpdateExecutableHash = process.env.TT_TURNIER_SIGNED_UPDATE_EXECUTABLE_HASH;
const signedUpdateTestOptions = {
  skip: process.platform !== 'win32'
    || !signedUpdateZipPath
    || !signedUpdateTestRoot
    || !signedUpdateExecutableHash,
  timeout: 180000,
};

test('applies a signed update ZIP without changing its executable and rejects tampering', signedUpdateTestOptions, async () => {
  assert.match(signedUpdateExecutableHash, /^[0-9a-f]{64}$/i);
  const zipName = path.basename(signedUpdateZipPath);
  const originalZipBytes = await fs.readFile(signedUpdateZipPath);
  const originalChecksum = await fs.readFile(`${signedUpdateZipPath}.sha256`);
  const successfulRoot = path.join(signedUpdateTestRoot, 'successful');
  const successfulInstall = path.join(successfulRoot, 'old-install');
  const successfulUpdates = path.join(successfulRoot, 'updates');
  const installedOldExecutable = path.join(successfulInstall, 'Tischtennis-Turnier.exe');

  await fs.mkdir(successfulInstall, { recursive: true });
  await fs.mkdir(successfulUpdates, { recursive: true });
  await fs.writeFile(installedOldExecutable, 'existing test installation');

  const result = await stageAndLaunchWindowsZipUpdate({
    zipPath: signedUpdateZipPath,
    parentDirectory: successfulUpdates,
    currentVersion: '0.0.0',
    currentExecutable: installedOldExecutable,
    platform: 'win32',
    openPath: async () => '',
  });

  assert.equal(result.status, 'started');
  assert.equal(await fs.readFile(installedOldExecutable, 'utf8'), 'existing test installation');
  const updatedExecutable = path.join(result.folder, 'Tischtennis-Turnier.exe');
  const updatedHash = createHash('sha256').update(await fs.readFile(updatedExecutable)).digest('hex');
  assert.equal(
    updatedHash,
    signedUpdateExecutableHash.toLowerCase(),
    'Applying the update must preserve the exact signed executable bytes.',
  );

  const tamperedRoot = path.join(signedUpdateTestRoot, 'tampered');
  const tamperedInstall = path.join(tamperedRoot, 'old-install');
  const tamperedUpdates = path.join(tamperedRoot, 'updates');
  const tamperedExecutable = path.join(tamperedInstall, 'Tischtennis-Turnier.exe');
  const tamperedZipPath = path.join(tamperedUpdates, zipName);
  await fs.mkdir(tamperedInstall, { recursive: true });
  await fs.mkdir(tamperedUpdates, { recursive: true });
  await fs.writeFile(tamperedExecutable, 'existing installation after tampered update');
  await fs.writeFile(tamperedZipPath, Buffer.concat([originalZipBytes, Buffer.from('tampered')]));
  await fs.writeFile(`${tamperedZipPath}.sha256`, originalChecksum);

  await assert.rejects(() => stageAndLaunchWindowsZipUpdate({
    zipPath: tamperedZipPath,
    parentDirectory: tamperedUpdates,
    currentVersion: '0.0.0',
    currentExecutable: tamperedExecutable,
    platform: 'win32',
    openPath: async () => {
      throw new Error('A tampered update must never launch.');
    },
  }), /Prüfsumme fehlt, ist ungültig oder passt nicht/);
  assert.equal(
    await fs.readFile(tamperedExecutable, 'utf8'),
    'existing installation after tampered update',
    'Rejecting the tampered update must leave the installed app unchanged.',
  );
  assert.deepEqual((await fs.readdir(tamperedUpdates)).sort(), [
    zipName,
    `${zipName}.sha256`,
  ].sort());
});

test('reads the version from a real app.asar archive without leaving it open', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-turnier-asar-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const json = Buffer.from(JSON.stringify({ files: { 'package.json': { size: 19, offset: '0' } } }));
  const paddedLength = Math.ceil(json.length / 4) * 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(paddedLength + 8, 4);
  prefix.writeUInt32LE(paddedLength + 4, 8);
  prefix.writeUInt32LE(json.length, 12);
  const asarPath = path.join(root, 'app.asar');
  await fs.writeFile(asarPath, Buffer.concat([
    prefix,
    json,
    Buffer.alloc(paddedLength - json.length),
    Buffer.from('{"version":"1.2.3"}'),
  ]));
  assert.deepEqual(await readPackagedPackageJson(asarPath), { version: '1.2.3' });
});
