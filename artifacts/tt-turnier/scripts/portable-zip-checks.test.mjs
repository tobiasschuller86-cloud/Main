import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readmePath = path.join(projectDirectory, 'README.md');
const zipName = 'Tischtennis-Turnier-1.0.0-x64-unsigned.zip';
const placeholder = 'Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.zip';
const emptyZip = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');

const platformInstructions = {
  darwin: {
    label: 'macOS',
    utility: 'shasum',
    args: ['-a', '256'],
    command: '**macOS:**',
  },
  linux: {
    label: 'Linux',
    utility: 'sha256sum',
    args: [],
    command: '**Linux:**',
  },
};

function run(command, args, cwd) {
  return spawnSync(command, args, { cwd, encoding: 'utf8' });
}

function assertCommandSucceeded(result, message) {
  assert.equal(result.error, undefined, `${message}: ${result.error?.message}`);
  assert.equal(result.status, 0, `${message}\n${result.stderr}`);
}

async function getDocumentedCommand(instructions) {
  const readme = await readFile(readmePath, 'utf8');
  const headingIndex = readme.indexOf(instructions.command);
  assert.notEqual(headingIndex, -1, `${instructions.label} README section must exist`);

  const fencedCommand = readme.slice(headingIndex).match(/```sh\n([\s\S]*?)\n```/);
  assert.ok(fencedCommand, `${instructions.label} shell command must exist`);
  assert.ok(
    fencedCommand[1].includes(placeholder),
    `${instructions.label} command must include the documented ZIP filename`,
  );
  return fencedCommand[1].replaceAll(placeholder, zipName);
}

async function withChecksumFixture(instructions, callback) {
  const utilityCheck = run(instructions.utility, ['--version']);
  assertCommandSucceeded(utilityCheck, `${instructions.utility} must be available`);

  const directory = await mkdtemp(path.join(os.tmpdir(), 'tt-turnier-zip-check-'));
  try {
    await writeFile(path.join(directory, zipName), emptyZip);
    const checksum = run(
      instructions.utility,
      [...instructions.args, zipName],
      directory,
    );
    assertCommandSucceeded(checksum, `could not calculate the fixture checksum with ${instructions.utility}`);
    await writeFile(`${path.join(directory, zipName)}.sha256`, checksum.stdout);
    await callback(directory, await getDocumentedCommand(instructions));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function runDocumentedCommand(command, directory) {
  return run('/bin/sh', ['-c', command], directory);
}

const instructions = platformInstructions[process.platform];

test('the documented platform checksum command accepts a valid ZIP and matching checksum', {
  skip: instructions ? false : `no documented checksum command for ${process.platform}`,
}, async () => {
  await withChecksumFixture(instructions, (directory, command) => {
    const result = runDocumentedCommand(command, directory);
    assertCommandSucceeded(result, `${instructions.label} checksum command should accept the valid ZIP`);
    assert.match(result.stdout, /\bOK\b/);
  });
});

test('the documented platform checksum command rejects a changed ZIP', {
  skip: instructions ? false : `no documented checksum command for ${process.platform}`,
}, async () => {
  await withChecksumFixture(instructions, async (directory, command) => {
    await writeFile(path.join(directory, zipName), Buffer.concat([emptyZip, Buffer.from('changed')]));
    const result = runDocumentedCommand(command, directory);
    assert.notEqual(result.status, 0, `${instructions.label} checksum command accepted changed ZIP contents`);
  });
});

test('the documented platform checksum command rejects a checksum naming another ZIP', {
  skip: instructions ? false : `no documented checksum command for ${process.platform}`,
}, async () => {
  await withChecksumFixture(instructions, async (directory, command) => {
    const checksum = run(
      instructions.utility,
      [...instructions.args, zipName],
      directory,
    );
    assertCommandSucceeded(checksum, `could not recalculate the fixture checksum with ${instructions.utility}`);
    await writeFile(
      `${path.join(directory, zipName)}.sha256`,
      checksum.stdout.replace(zipName, 'different.zip'),
    );
    const result = runDocumentedCommand(command, directory);
    assert.notEqual(result.status, 0, `${instructions.label} checksum command accepted a different ZIP filename`);
  });
});
