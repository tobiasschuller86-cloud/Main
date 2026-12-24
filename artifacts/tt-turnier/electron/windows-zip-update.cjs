const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { createReadStream } = require('node:fs');
// Electron's patched fs treats app.asar as a folder and keeps the archive open.
// Windows then cannot move or delete the unpacked update, so use the unpatched fs.
const fs = process.versions.electron ? require('original-fs').promises : require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { isNewerVersion, parseVersion } = require('./update-check.cjs');

const execFileAsync = promisify(execFile);
const ZIP_RELEASE = /^Tischtennis-Turnier-(\d+\.\d+\.\d+)-x64-(?:signed|unsigned)\.zip$/;

function getZipReleaseVersion(fileName) {
  const match = typeof fileName === 'string' ? fileName.match(ZIP_RELEASE) : null;
  return match && parseVersion(match[1]) ? match[1] : null;
}

function verifyChecksumText(checksumText, fileName, actualHash) {
  if (typeof checksumText !== 'string') return false;
  const normalizedChecksum = checksumText.endsWith('\r\n')
    ? checksumText.slice(0, -2)
    : checksumText.endsWith('\n')
      ? checksumText.slice(0, -1)
      : checksumText;
  if (/[\r\n]/.test(normalizedChecksum)) return false;
  const match = normalizedChecksum.match(/^([0-9a-fA-F]{64})  ([^\r\n]+)$/);
  return Boolean(
    match
    && match[2] === fileName
    && match[1].toLowerCase() === actualHash.toLowerCase(),
  );
}

async function readVerifiedZip(zipPath) {
  const checksumPath = `${zipPath}.sha256`;
  let checksumText;
  try {
    await fs.access(zipPath);
  } catch {
    throw new Error('Die ausgewählte Windows-ZIP konnte nicht gelesen werden.');
  }
  try {
    const checksumBytes = await fs.readFile(checksumPath);
    try {
      checksumText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(checksumBytes);
    } catch {
      checksumText = null;
    }
  } catch {
    throw new Error('Die passende .sha256-Datei fehlt. Lege ZIP und Prüfsumme in denselben Ordner.');
  }
  const fileName = path.basename(zipPath);
  const hasher = createHash('sha256');
  try {
    for await (const chunk of createReadStream(zipPath)) hasher.update(chunk);
  } catch {
    throw new Error('Die ausgewählte Windows-ZIP konnte nicht vollständig gelesen werden.');
  }
  const actualHash = hasher.digest('hex');
  if (!verifyChecksumText(checksumText, fileName, actualHash)) {
    throw new Error('Die ZIP-Prüfsumme fehlt, ist ungültig oder passt nicht zur ausgewählten ZIP-Datei.');
  }
  return { version: getZipReleaseVersion(fileName), hash: actualHash };
}

async function verifyZipChecksum(zipPath) {
  return (await readVerifiedZip(zipPath)).version;
}

async function previewWindowsZipUpdate({
  zipPath,
  parentDirectory,
  currentVersion,
  currentExecutable,
  platform = process.platform,
}) {
  if (platform !== 'win32') return { status: 'unsupported' };
  const verifiedZip = await readVerifiedZip(zipPath);
  const latestVersion = verifiedZip.version;
  if (!latestVersion) {
    throw new Error('Der Dateiname gehört nicht zu einer unterstützten Tischtennis-Turnier-Windows-ZIP.');
  }
  if (!isNewerVersion(latestVersion, currentVersion)) {
    throw new Error(`Die ausgewählte ZIP-Version ${latestVersion} ist nicht neuer als Version ${currentVersion}.`);
  }

  const appDirectory = path.dirname(currentExecutable);
  const destinationPath = path.join(parentDirectory, `Tischtennis-Turnier-${latestVersion}`);
  if (pathsOverlap(appDirectory, destinationPath)) {
    throw new Error('Bitte wähle einen Zielordner außerhalb des Ordners der aktuell gestarteten App.');
  }
  try {
    await fs.access(destinationPath);
    throw new Error(`Der Zielordner für Version ${latestVersion} ist bereits vorhanden. Wähle einen anderen Zielordner.`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  return {
    status: 'ready',
    version: latestVersion,
    folder: destinationPath,
    hash: verifiedZip.hash,
  };
}

function pathsOverlap(firstPath, secondPath) {
  const first = path.resolve(firstPath).toLowerCase();
  const second = path.resolve(secondPath).toLowerCase();
  const isWithin = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  return isWithin(first, second) || isWithin(second, first);
}

async function extractWindowsZip(zipPath, destinationPath, expectedHash) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$bytes = [IO.File]::ReadAllBytes($env:TT_TURNIER_UPDATE_ZIP)',
    '$hasher = [Security.Cryptography.SHA256]::Create()',
    'try {',
    '  $actualHash = [BitConverter]::ToString($hasher.ComputeHash($bytes)).Replace("-", "").ToLowerInvariant()',
    '  if ($actualHash -cne $env:TT_TURNIER_UPDATE_EXPECTED_HASH) { throw "The ZIP changed after checksum verification." }',
    '  $stream = [System.IO.MemoryStream]::new($bytes, $false)',
    '  $archive = [System.IO.Compression.ZipArchive]::new($stream, [System.IO.Compression.ZipArchiveMode]::Read)',
    '  try {',
    '    $root = [IO.Path]::GetFullPath($env:TT_TURNIER_UPDATE_DESTINATION).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar',
    '  foreach ($entry in $archive.Entries) {',
    "    $relative = $entry.FullName.Replace('/', '\\')",
    '    if ([IO.Path]::IsPathRooted($relative) -or $relative -match "(^|\\\\)\\.\\.(\\\\|$)") { throw "The ZIP contains an unsafe path." }',
    '    if (($entry.ExternalAttributes -band 0xF000) -eq 0xA000) { throw "The ZIP contains a symbolic link." }',
    '    $target = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $relative))',
    '    if (-not $target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { throw "The ZIP contains an unsafe path." }',
    '  }',
    '    [IO.Directory]::CreateDirectory($env:TT_TURNIER_UPDATE_DESTINATION) | Out-Null',
    '    foreach ($entry in $archive.Entries) {',
    "      $relative = $entry.FullName.Replace('/', '\\')",
    '      $target = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $relative))',
    "      if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\\')) {",
    '        [IO.Directory]::CreateDirectory($target) | Out-Null',
    '        continue',
    '      }',
    '      [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null',
    '      $inputStream = $entry.Open()',
    '      $outputStream = [IO.File]::Open($target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)',
    '      try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose(); $inputStream.Dispose() }',
    '    }',
    '  } finally { $archive.Dispose(); $stream.Dispose() }',
    '} finally { $hasher.Dispose() }',
  ].join('\n');
  await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    script,
  ], {
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 2 * 1024 * 1024,
    env: {
      ...process.env,
      TT_TURNIER_UPDATE_ZIP: zipPath,
      TT_TURNIER_UPDATE_DESTINATION: destinationPath,
      TT_TURNIER_UPDATE_EXPECTED_HASH: expectedHash,
    },
  });
}

// Reads package.json from app.asar and closes the archive again right away.
async function readPackagedPackageJson(asarPath) {
  if ((await fs.stat(asarPath)).isDirectory()) {
    return JSON.parse(await fs.readFile(path.join(asarPath, 'package.json'), 'utf8'));
  }
  const handle = await fs.open(asarPath, 'r');
  try {
    async function read(length, position) {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead !== length) throw new Error('Truncated app.asar.');
      return buffer;
    }
    const { size } = await handle.stat();
    const prefix = await read(16, 0);
    const headerSize = prefix.readUInt32LE(4);
    const jsonLength = prefix.readUInt32LE(12);
    if (jsonLength > size || headerSize > size) throw new Error('Invalid app.asar header.');
    const header = JSON.parse((await read(jsonLength, 16)).toString('utf8'));
    const entry = header.files['package.json'];
    if (!entry || entry.size > size) throw new Error('app.asar has no readable package.json.');
    return JSON.parse((await read(entry.size, 8 + headerSize + Number(entry.offset))).toString('utf8'));
  } finally {
    await handle.close();
  }
}

async function stageAndLaunchWindowsZipUpdate({
  zipPath,
  parentDirectory,
  currentVersion,
  currentExecutable,
  openPath,
  platform = process.platform,
  extractZip = extractWindowsZip,
  expectedPreviewHash,
  onProgress = () => {},
}) {
  if (platform !== 'win32') return { status: 'unsupported' };
  onProgress('checksum', 'Prüfe die ZIP-Prüfsumme erneut …');
  const preview = await previewWindowsZipUpdate({
    zipPath,
    parentDirectory,
    currentVersion,
    currentExecutable,
    platform,
  });
  if (preview.status !== 'ready') return preview;
  const latestVersion = preview.version;
  if (expectedPreviewHash && preview.hash !== expectedPreviewHash) {
    throw new Error('Die ZIP-Datei wurde nach der Vorschau geändert. Die bisherige App bleibt unverändert.');
  }
  onProgress('checksum', 'Die ZIP-Prüfsumme stimmt. Version und Zielordner sind geprüft.');
  const appDirectory = path.dirname(currentExecutable);
  const destinationPath = preview.folder;

  const stagingPath = await fs.mkdtemp(path.join(parentDirectory, `.tt-turnier-update-${latestVersion}-`));
  const extractionPath = path.join(stagingPath, 'extracted');
  try {
    onProgress('extraction', 'Entpacke die ZIP in einen temporären Ordner …');
    try {
      await extractZip(zipPath, extractionPath, preview.hash);
    } catch {
      throw new Error('Die ZIP konnte nicht sicher und vollständig entpackt werden. Die bisherige App bleibt unverändert.');
    }
    onProgress('validation', 'Prüfe App-Dateien und Versionsnummer …');
    const executablePaths = [];
    async function findExecutables(directory) {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) await findExecutables(entryPath);
        else if (entry.isFile() && entry.name === 'Tischtennis-Turnier.exe') executablePaths.push(entryPath);
      }
    }
    await findExecutables(extractionPath);
    if (executablePaths.length !== 1) {
      throw new Error('Die ZIP muss genau eine Tischtennis-Turnier.exe enthalten. Die bisherige App bleibt unverändert.');
    }

    const executablePath = executablePaths[0];
    const asarPath = path.join(path.dirname(executablePath), 'resources', 'app.asar');
    let packagedApplication;
    try {
      packagedApplication = await readPackagedPackageJson(asarPath);
    } catch {
      throw new Error('Die App-Dateien in der ZIP sind unvollständig oder beschädigt. Die bisherige App bleibt verfügbar.');
    }
    if (packagedApplication.version !== latestVersion) {
      throw new Error(`Die ZIP nennt Version ${latestVersion}, enthält aber App-Version ${packagedApplication.version ?? 'unbekannt'}.`);
    }

    const relativeExecutablePath = path.relative(extractionPath, executablePath);
    await fs.rename(extractionPath, destinationPath);
    const stagedExecutable = path.join(destinationPath, relativeExecutablePath);
    onProgress('launch', 'Starte die geprüfte Version …');
    let launchError;
    try {
      launchError = await openPath(stagedExecutable);
    } catch (error) {
      launchError = error instanceof Error ? error.message : 'Windows konnte die neue Version nicht starten.';
    }
    if (launchError) {
      return {
        status: 'launch-failed',
        version: latestVersion,
        folder: destinationPath,
        recoveryFolder: appDirectory,
        message: launchError,
      };
    }
    return { status: 'started', version: latestVersion, folder: destinationPath, recoveryFolder: appDirectory };
  } finally {
    await fs.rm(stagingPath, { recursive: true, force: true });
  }
}

module.exports = {
  extractWindowsZip,
  getZipReleaseVersion,
  pathsOverlap,
  previewWindowsZipUpdate,
  readPackagedPackageJson,
  stageAndLaunchWindowsZipUpdate,
  verifyChecksumText,
  verifyZipChecksum,
};
