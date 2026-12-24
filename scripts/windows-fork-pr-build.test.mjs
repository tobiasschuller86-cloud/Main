import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(
  new URL("../.github/workflows/windows-installer.yml", import.meta.url),
  "utf8",
).replace(/\r\n?/g, "\n");

function getJob(name) {
  const start = workflow.indexOf(`  ${name}:\n`);
  assert.notEqual(start, -1, `Expected the ${name} workflow job to exist.`);
  const nextJob = workflow.slice(start + 1).search(/\n  [a-z][a-z0-9-]*:\n/);
  return workflow.slice(start, nextJob === -1 ? undefined : start + 1 + nextJob);
}

test("fork pull requests package an unsigned build and run persistence smoke checks", () => {
  const unsignedJob = getJob("test-unsigned-windows-packaging");
  assert.match(unsignedJob, /WINDOWS_CERTIFICATE_BASE64:\s*""/);
  assert.match(unsignedJob, /WINDOWS_CERTIFICATE_PASSWORD:\s*""/);
  assert.match(unsignedJob, /node --test \.\/scripts\/windows-fork-pr-build\.test\.mjs/);
  assert.match(unsignedJob, /run:\s*\.\/scripts\/package-windows-builds\.ps1/);

  const buildJob = getJob("build-installer");
  assert.match(buildJob, /if:\s*github\.event_name != 'schedule'/);
  assert.match(buildJob, /WINDOWS_CERTIFICATE_BASE64:\s*\$\{\{\s*secrets\.WINDOWS_CERTIFICATE_BASE64\s*\}\}/);
  assert.match(buildJob, /WINDOWS_CERTIFICATE_PASSWORD:\s*\$\{\{\s*secrets\.WINDOWS_CERTIFICATE_PASSWORD\s*\}\}/);
  assert.match(
    buildJob,
    /if \(\$env:GITHUB_EVENT_NAME -eq "pull_request"\) \{\s*Remove-Item Env:WINDOWS_CERTIFICATE_BASE64[\s\S]*?Remove-Item Env:WINDOWS_CERTIFICATE_PASSWORD[\s\S]*?\}\s*\. \.\/scripts\/windows-signing-certificate\.ps1/,
    "PR packaging must clear signing credentials before certificate validation.",
  );
  assert.match(buildJob, /\.\/scripts\/package-windows-builds\.ps1/);

  const smokeJob = getJob("smoke-test-installer");
  assert.match(
    smokeJob,
    /if:\s*github\.event_name == 'pull_request' \|\| github\.event_name == 'release' \|\| github\.event_name == 'workflow_dispatch'/,
  );
  assert.match(smokeJob, /needs:\s*build-installer/);
  assert.match(smokeJob, /name:\s*tt-turnier-windows-builds/);
  assert.match(smokeJob, /Verify downloaded Windows signatures and trusted timestamps/);
  assert.match(smokeJob, /Verify tournament data survives rejected and successful installer updates/);
  assert.match(smokeJob, /desktop:windows:installer:smoke/);
  assert.doesNotMatch(smokeJob, /gh release upload|publish-windows-release-assets\.sh/);
});

test("near-limit ZIP status runs separately with read-only permissions and reuses the build artifact", () => {
  const nearLimitJob = getJob("smoke-test-near-limit-zip");
  assert.match(nearLimitJob, /name:\s*Check near-limit Windows ZIP as standard user/);
  assert.match(nearLimitJob, /if:\s*github\.event_name == 'pull_request'/);
  assert.match(nearLimitJob, /needs:\s*build-installer/);
  assert.match(nearLimitJob, /permissions:\s*\n\s+contents:\s*read/);
  assert.doesNotMatch(nearLimitJob, /\b(?:contents|actions|checks|pull-requests):\s*write\b/);
  assert.doesNotMatch(nearLimitJob, /secrets\./);
  assert.match(nearLimitJob, /uses:\s*actions\/download-artifact@v4/);
  assert.match(nearLimitJob, /name:\s*tt-turnier-windows-builds/);
  assert.match(nearLimitJob, /Near-limit ZIP extraction failed/);
  assert.match(nearLimitJob, /--zip-long-path "\{1\}" --standard-user/);
  assert.match(nearLimitJob, /New-LocalUser/);
  assert.doesNotMatch(nearLimitJob, /package-windows-builds\.ps1|electron-builder/);

  const smokeJob = getJob("smoke-test-installer");
  assert.doesNotMatch(smokeJob, /Extract the built ZIP near the Windows path-length limit/);
  assert.doesNotMatch(smokeJob, /--zip-long-path/);

  const buildJob = getJob("build-installer");
  assert.match(buildJob, /name: tt-turnier-windows-builds/);
  assert.match(buildJob, /Tischtennis-Turnier-\*-x64-\*\.zip/);
});

test("Windows release assets can only be published for a release after smoke checks pass", () => {
  const publishJob = getJob("publish-release");
  assert.match(publishJob, /if:\s*github\.event_name == 'release'/);
  assert.match(publishJob, /needs:\s*smoke-test-installer/);
  assert.match(publishJob, /publish-windows-release-assets\.sh/);
});
