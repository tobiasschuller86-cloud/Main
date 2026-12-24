import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readmePath = path.join(projectDirectory, 'README.md');
const packagePath = path.join(projectDirectory, 'package.json');
const packageScriptPath = path.resolve(projectDirectory, '../../scripts/package-windows-builds.ps1');
const signLabelsPlaceholder = '<signed-oder-unsigned>';

test('README portable ZIP names match signed and unsigned Windows release builds', async () => {
  const [readme, packageJson, packageScript] = await Promise.all([
    readFile(readmePath, 'utf8'),
    readFile(packagePath, 'utf8').then(JSON.parse),
    readFile(packageScriptPath, 'utf8'),
  ]);

  const artifactName = packageJson.build?.win?.artifactName;
  assert.equal(
    typeof artifactName,
    'string',
    'Windows release configuration must define build.win.artifactName',
  );
  assert.ok(
    artifactName.includes('${version}') &&
      artifactName.includes('${arch}') &&
      artifactName.includes('${ext}'),
    `Windows artifactName must retain version, architecture, and extension tokens; found "${artifactName}"`,
  );

  const configuredZipName = artifactName
    .replaceAll('${version}', '<Version>')
    .replaceAll('${arch}', 'x64')
    .replaceAll('${ext}', 'zip');
  assert.ok(
    configuredZipName.endsWith('.zip'),
    `Windows artifactName must produce a ZIP filename; found "${configuredZipName}"`,
  );

  assert.match(
    packageScript,
    /\$zipBuildName\s*=\s*\$zipBuild\.BaseName\s*\+\s*"-\$signingLabel"\s*\+\s*\$zipBuild\.Extension/,
    'Windows packaging must append its signing label to the configured ZIP name',
  );
  assert.match(
    packageScript,
    /\$signingLabel\s*=\s*"signed"/,
    'Windows packaging must label signed ZIP builds as signed',
  );
  assert.match(
    packageScript,
    /\$signingLabel\s*=\s*"unsigned"/,
    'Windows packaging must label unsigned ZIP builds as unsigned',
  );
  assert.match(
    packageScript,
    /"\$zipBuildPath\.sha256"/,
    'Windows packaging must append .sha256 to the ZIP filename for its checksum',
  );
  assert.match(
    packageScript,
    /\[IO\.Path\]::GetFileName\(\$zipBuildPath\)/,
    'Windows packaging must write the ZIP filename into its checksum file',
  );

  const zipPattern = `${configuredZipName.slice(0, -'.zip'.length)}-${signLabelsPlaceholder}.zip`;
  assert.ok(
    readme.includes(zipPattern),
    `README Windows ZIP filename pattern no longer matches release configuration. Expected "${zipPattern}"; update the README or align the release naming.`,
  );
  assert.ok(
    readme.includes(`${zipPattern}.sha256`),
    `README checksum filename pattern no longer matches Windows ZIP releases. Expected "${zipPattern}.sha256"; update the README or align checksum naming.`,
  );

  for (const label of ['signed', 'unsigned']) {
    const releaseZipName = `${configuredZipName.slice(0, -'.zip'.length)}-${label}.zip`;
    const checksumName = `${releaseZipName}.sha256`;
    assert.ok(
      zipPattern.replace(signLabelsPlaceholder, label) === releaseZipName,
      `README's ${label} ZIP pattern must resolve to the Windows release filename "${releaseZipName}".`,
    );
    assert.ok(
      `${zipPattern}.sha256`.replace(signLabelsPlaceholder, label) === checksumName,
      `README's ${label} checksum pattern must resolve to the Windows release filename "${checksumName}".`,
    );
  }
});
