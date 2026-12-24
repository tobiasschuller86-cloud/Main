import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readText = (relativePath) => readFile(path.resolve(projectDirectory, relativePath), 'utf8');

test('signed and unsigned Windows package checks inspect installer and ZIP guidance', async () => {
  const [workflow, signedPackaging, releaseGuidance] = await Promise.all([
    readText('../../.github/workflows/windows-installer.yml'),
    readText('../../scripts/test-signed-windows-packaging.ps1'),
    readText('scripts/test-windows-release-guidance.ps1'),
  ]);
  const unsignedJob = workflow.match(
    /  test-unsigned-windows-packaging:[\s\S]*?(?=\n  [a-z0-9-]+:|\s*$)/,
  )?.[0];

  assert.ok(unsignedJob, 'The unsigned Windows packaging job must exist.');
  assert.match(unsignedJob, /Verify unsigned installer and ZIP recovery guidance/);
  assert.match(unsignedJob, /test-windows-release-guidance\.ps1/);
  assert.match(unsignedJob, /-x64-unsigned\.exe/);
  assert.match(unsignedJob, /-x64-unsigned\.zip/);
  assert.match(signedPackaging, /test-windows-release-guidance\.ps1/);
  assert.match(signedPackaging, /-InstallerPath \$installers\[0\]\.FullName[\s\S]*?-ZipPath \$zipBuilds\[0\]\.FullName/);
  assert.match(releaseGuidance, /does not contain ANLEITUNG\.txt/);
  assert.match(releaseGuidance, /empty or unreadable ANLEITUNG\.txt/);
  assert.match(releaseGuidance, /has incomplete recovery instructions/);
});

test('the existing older-installer smoke update verifies the current recovery guide afterward', async () => {
  const [workflow, smoke] = await Promise.all([
    readText('../../.github/workflows/windows-installer.yml'),
    readText('scripts/windows-installer-smoke.mjs'),
  ]);
  const installOlderStep = workflow.match(
    /- name: Install older Windows setup before testing the update[\s\S]*?(?=\n      - name:)/,
  )?.[0];
  const updateFunction = smoke.match(
    /async function updateInstalledAppInPlace\(\) \{[\s\S]*?(?=\n\})/,
  )?.[0];

  assert.ok(installOlderStep, 'The smoke workflow must install the older Windows setup first.');
  assert.match(installOlderStep, /tt-turnier-windows-baseline\/Tischtennis-Turnier-baseline\.exe/);
  assert.match(installOlderStep, /TT_TURNIER_INSTALLER_PATH=\$\(\$installers\[0\]\.FullName\)/);
  assert.ok(updateFunction, 'The installer smoke must contain its in-place update check.');
  assert.match(updateFunction, /Installing the current setup over the existing app/);
  assert.match(updateFunction, /join\(installDirectory, 'ANLEITUNG\.txt'\)/);
  assert.match(updateFunction, /Updating the older Windows installation removed ANLEITUNG\.txt/);
  assert.match(updateFunction, /Prüfe in der neuen Version, ob deine Turnierdaten vorhanden sind\./);
  assert.match(updateFunction, /Erst wenn alles funktioniert, kannst du den alten App-Ordner löschen\./);
  assert.match(updateFunction, /bleibt die bisherige App verfügbar\./);
});
