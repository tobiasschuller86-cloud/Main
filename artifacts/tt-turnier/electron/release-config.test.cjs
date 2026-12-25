const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { resolveReleaseNotesUrl } = require('./release-config.cjs');

const workflowPath = path.resolve(
  __dirname,
  '../../../.github/workflows/windows-installer.yml',
);

function readWorkflow() {
  return readFileSync(workflowPath, 'utf8');
}

function readWorkflowJob(workflow, jobName) {
  const jobMarker = `  ${jobName}:\n`;
  const jobStart = workflow.indexOf(jobMarker);
  assert.notEqual(jobStart, -1, `Windows workflow job "${jobName}" must exist`);

  const jobContent = workflow.slice(jobStart + jobMarker.length);
  const nextJobStart = jobContent.search(/^  [\w-]+:\s*$/m);
  return jobContent.slice(0, nextJobStart === -1 ? undefined : nextJobStart);
}

function readJobDependencies(job, jobName) {
  const needsMatch = job.match(/^    needs:[ \t]*(.*)$/m);
  assert.ok(
    needsMatch,
    `Windows job "${jobName}" must declare renderer dependencies`,
  );

  if (needsMatch[1]) {
    return needsMatch[1]
      .split(',')
      .map((dependency) => dependency.trim().replace(/^['"]|['"]$/g, ''));
  }

  const dependencies = [];
  for (const line of job
    .slice(needsMatch.index + needsMatch[0].length)
    .split(/\r?\n/)) {
    const dependencyMatch = line.match(/^\s{6}-\s*([\w-]+)\s*$/);
    if (dependencyMatch) {
      dependencies.push(dependencyMatch[1]);
    } else if (line.trim()) {
      break;
    }
  }
  return dependencies;
}

function findBuildFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? findBuildFiles(entryPath) : [entryPath];
  });
}

function readRendererBuildStep() {
  const job = readWorkflowJob(readWorkflow(), 'build-renderer');
  const stepMarker = '      - name: Build the Windows release renderer\n';
  const stepStart = job.indexOf(stepMarker);
  assert.notEqual(stepStart, -1, 'Windows renderer build step must exist');

  const stepContent = job.slice(stepStart + stepMarker.length);
  const nextStepStart = stepContent.search(/^      - /m);
  return stepContent.slice(0, nextStepStart === -1 ? undefined : nextStepStart);
}

test('Windows renderer release builds pass metadata and enable release validation', () => {
  const step = readRendererBuildStep();

  assert.match(
    step,
    /^\s{10}GITHUB_REPOSITORY:\s*\$\{\{\s*github\.repository\s*\}\}\s*$/m,
    'renderer build must receive the GitHub repository name',
  );
  assert.match(
    step,
    /^\s{10}TT_TURNIER_RELEASE_BUILD:\s*\$\{\{\s*github\.event_name\s*==\s*'release'\s*\}\}\s*$/m,
    'renderer build must enable strict release validation for published releases',
  );
  assert.match(
    step,
    /^\s{8}run:\s*pnpm --filter @workspace\/tt-turnier run build:desktop\s*$/m,
    'release settings must be present on the desktop renderer build step',
  );
});

test('Windows renderer packaging cannot bypass failed renderer validation', () => {
  const workflow = readWorkflow();
  const rendererJob = readWorkflowJob(workflow, 'build-renderer');
  assert.doesNotMatch(
    rendererJob,
    /^\s{4}continue-on-error:\s*true\s*$/m,
    'renderer validation failures must fail the renderer job',
  );

  const packagingJobs = [
    'test-unsigned-windows-packaging',
    'test-signed-windows-packaging',
    'build-installer',
  ];
  for (const jobName of packagingJobs) {
    const job = readWorkflowJob(workflow, jobName);
    assert.ok(
      readJobDependencies(job, jobName).includes('build-renderer'),
      `Windows packaging job "${jobName}" must wait for the renderer build`,
    );
    assert.match(
      job,
      /uses:\s*actions\/download-artifact@v4[\s\S]*?name:\s*tt-turnier-renderer/,
      `Windows packaging job "${jobName}" must consume the validated renderer artifact`,
    );

    const condition = job.match(/^    if:\s*(.*?)\s*$/m)?.[1] ?? '';
    assert.doesNotMatch(
      condition,
      /\b(?:always|success|failure|cancelled)\s*\(/i,
      `Windows packaging job "${jobName}" must retain GitHub's default success gate`,
    );
  }
});

test('Windows release publishing waits for renderer-backed installer smoke checks', () => {
  const workflow = readWorkflow();
  const dependencies = [
    ['build-installer', 'build-renderer'],
    ['smoke-test-installer', 'build-installer'],
    ['publish-release', 'smoke-test-installer'],
  ];

  for (const [jobName, requiredDependency] of dependencies) {
    const job = readWorkflowJob(workflow, jobName);
    assert.ok(
      readJobDependencies(job, jobName).includes(requiredDependency),
      `Windows job "${jobName}" must wait for "${requiredDependency}" to succeed`,
    );

    const condition = job.match(/^    if:\s*(.*?)\s*$/m)?.[1] ?? '';
    assert.doesNotMatch(
      condition,
      /\b(?:always|failure|cancelled)\s*\(/i,
      `Windows job "${jobName}" must not override failed upstream checks`,
    );
  }

  const rendererJob = readWorkflowJob(workflow, 'build-renderer');
  assert.doesNotMatch(
    rendererJob,
    /^\s{4}continue-on-error:\s*true\s*$/m,
    'the installer and release chain must stop when renderer validation fails',
  );
});

test('Windows smoke jobs apply release-link checks only to release builds', () => {
  const workflow = readWorkflow();
  for (const jobName of ['smoke-test-installer', 'smoke-test-near-limit-zip']) {
    const job = readWorkflowJob(workflow, jobName);
    assert.match(
      job,
      /^\s{6}TT_TURNIER_RELEASE_BUILD:\s*\$\{\{\s*github\.event_name\s*==\s*'release'\s*\}\}\s*$/m,
      `Windows smoke job "${jobName}" must know whether its renderer is a release build`,
    );
  }
});

test(
  'desktop renderer includes the latest release link only in release builds',
  { timeout: 120_000 },
  () => {
    const appDirectory = path.resolve(__dirname, '..');
    const configFile = path.join(appDirectory, 'vite.config.ts');
    const viteEntryPath = require.resolve('vite', { paths: [appDirectory] });
    const vitePackageRoot = path.resolve(path.dirname(viteEntryPath), '../..');
    const viteCliPath = path.join(vitePackageRoot, 'bin/vite.js');
    const temporaryDirectory = mkdtempSync(
      path.join(os.tmpdir(), 'tt-turnier-release-renderer-'),
    );
    const expectedReleaseUrl =
      'https://github.com/example/tt-turnier/releases/latest';

    function buildRenderer(outputDirectory, repository, releaseFlag) {
      execFileSync(
        process.execPath,
        [
          viteCliPath,
          'build',
          '--config',
          configFile,
          '--mode',
          'desktop',
          '--outDir',
          outputDirectory,
        ],
        {
          cwd: appDirectory,
          env: {
            ...process.env,
            GITHUB_REPOSITORY: repository,
            TT_TURNIER_RELEASE_BUILD: releaseFlag,
          },
          stdio: 'pipe',
        },
      );

      return findBuildFiles(outputDirectory)
        .map((filePath) => readFileSync(filePath, 'utf8'))
        .join('\n');
    }

    try {
      const releaseBuild = buildRenderer(
        path.join(temporaryDirectory, 'release'),
        'example/tt-turnier',
        'true',
      );
      assert.ok(
        releaseBuild.includes(expectedReleaseUrl),
        'release renderer must contain the latest GitHub release URL',
      );

      const nonReleaseBuild = buildRenderer(
        path.join(temporaryDirectory, 'non-release'),
        'example/tt-turnier',
        'false',
      );
      assert.ok(
        !nonReleaseBuild.includes(expectedReleaseUrl),
        'non-release renderer must not expose a latest release URL',
      );
    } finally {
      rmSync(temporaryDirectory, { force: true, recursive: true });
    }
  },
);

test('release builds require a valid GitHub repository', () => {
  for (const repository of [
    undefined,
    '',
    'not/a/repository/path',
    '/repository',
    'owner/',
    'owner/repository?query=1',
    'owner/repository#section',
    'owner/repository\\path',
    'owner%2Frepository/repository',
    './repository',
    '../repository',
    'owner/.',
    'owner/..',
  ]) {
    assert.throws(
      () => resolveReleaseNotesUrl(repository, true),
      /Release builds require GITHUB_REPOSITORY/,
      `expected ${JSON.stringify(repository)} to be rejected`,
    );
  }
});

test('development builds remain usable without release metadata', () => {
  assert.equal(resolveReleaseNotesUrl(undefined, false), null);
  assert.equal(resolveReleaseNotesUrl('not/a/repository/path', false), null);
  assert.equal(resolveReleaseNotesUrl('example/tt-turnier', false), null);
});

test('valid release metadata produces the latest release notes link', () => {
  assert.equal(
    resolveReleaseNotesUrl(' example/tt-turnier ', true),
    'https://github.com/example/tt-turnier/releases/latest',
  );
});

test('valid GitHub name punctuation is preserved in the release notes link', () => {
  for (const [repository, expectedUrl] of [
    [
      'team.name/project_repo-2',
      'https://github.com/team.name/project_repo-2/releases/latest',
    ],
    [
      'user_name/repo.name',
      'https://github.com/user_name/repo.name/releases/latest',
    ],
    [
      'release-team/tt_turnier.v2',
      'https://github.com/release-team/tt_turnier.v2/releases/latest',
    ],
  ]) {
    assert.equal(
      resolveReleaseNotesUrl(repository, true),
      expectedUrl,
      `expected ${repository} to produce its official release notes URL`,
    );
  }
});
