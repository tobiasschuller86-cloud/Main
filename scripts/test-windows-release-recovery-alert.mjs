import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const workflowRequire = (modulePath) =>
  modulePath === "./scripts/windows-release-recovery-alert.cjs"
    ? require("./windows-release-recovery-alert.cjs")
    : require(modulePath);
const {
  ALERT_TITLE_PREFIX,
  syncMissingWindowsReleaseSignerMetadataAlert,
} = require("./windows-release-recovery-alert.cjs");

const workflow = readFileSync(
  new URL("../.github/workflows/windows-installer.yml", import.meta.url),
  "utf8",
);
const preflightIndex = workflow.indexOf(
  "- name: Check signed release publisher metadata",
);
const attestIndex = workflow.indexOf("- name: Attest Windows release builds");
assert.notEqual(preflightIndex, -1, "The signed release metadata preflight is missing.");
assert.ok(attestIndex > preflightIndex, "The signed release preflight must run before attestation and upload.");
assert.match(
  workflow.slice(preflightIndex, attestIndex),
  /signedInstallers\.Count -gt 0[\s\S]*?IsNullOrWhiteSpace\(\$env:EXPECTED_PUBLISHER_THUMBPRINT\)/,
  "The preflight must fail when a signed installer has no publisher thumbprint.",
);
assert.match(
  workflow,
  /if: always\(\) && steps\.release-signer-preflight\.outputs\.missing-publisher-thumbprint == 'true'/,
  "The missing-metadata alert must run after the failed preflight.",
);
assert.match(
  workflow,
  /needs\.publish-release\.result == 'success' && needs\.verify-published-release-signature\.result == 'success'/,
  "The alert must only be resolved after publishing and signature verification succeed.",
);
assert.match(
  workflow,
  /runId: process\.env\.WINDOWS_RELEASE_RUN_ID/,
  "Signer alert synchronization must identify the current workflow run.",
);
const resolutionStepStart = workflow.indexOf(
  "- name: Resolve signer metadata alert after a verified retry",
);
assert.notEqual(resolutionStepStart, -1, "The verified-retry resolution step is missing.");
const resolutionStepEnd = workflow.indexOf("\n      - name:", resolutionStepStart);
assert.notEqual(resolutionStepEnd, -1, "The verified-retry resolution step is not delimited.");
const resolutionStep = workflow.slice(resolutionStepStart, resolutionStepEnd);
const resolutionCondition = resolutionStep.match(/^\s*if:\s*(.+)$/m)?.[1]?.trim();
assert.equal(
  resolutionCondition,
  "always() && needs.publish-release.result == 'success' && needs.verify-published-release-signature.result == 'success'",
  "A failed or skipped published-signature verification must not resolve the signer alert.",
);
assert.match(
  resolutionStep,
  /missing: false/,
  "A verified retry must resolve the existing release-scoped signer alert.",
);
const lines = workflow.split(/\r?\n/);
assert.match(
  workflow,
  /publish-release:[\s\S]*?permissions:\s*\n\s+actions: read/,
  "The missing-metadata alert job needs permission to find the latest release run.",
);
const stepIndex = lines.findIndex(
  (line) =>
    line.trim() ===
    "- name: Notify maintainers when Windows release visibility recovery fails",
);
assert.notEqual(stepIndex, -1, "The Windows release recovery notification step is missing.");
const stepLines = [];
for (let index = stepIndex; index < lines.length; index += 1) {
  if (index > stepIndex && /^      - /.test(lines[index])) break;
  stepLines.push(lines[index]);
}
const notificationStep = stepLines.join("\n");
assert.match(
  notificationStep,
  /if: always\(\) && \(steps\.publish-windows-release-assets\.outputs\.release-hidden == 'true' \|\| steps\.publish-windows-release-assets\.outputs\.recovery-failure == 'release-visibility'\)/,
  "The alert must run when the release remains hidden or visibility recovery fails.",
);
assert.match(notificationStep, /uses: actions\/github-script@v7/);
assert.match(
  notificationStep,
  /WINDOWS_RELEASE_RECOVERY_FAILED: \$\{\{ steps\.publish-windows-release-assets\.outputs\.recovery-failed \}\}/,
  "The alert must distinguish a restored previous set from a failed recovery.",
);
assert.match(
  notificationStep,
  /WINDOWS_RELEASE_RECOVERY_FAILURE: \$\{\{ steps\.publish-windows-release-assets\.outputs\.recovery-failure \}\}/,
  "The alert must receive the recovery failure category.",
);
assert.match(
  notificationStep,
  /WINDOWS_RELEASE_TAG: \$\{\{ github\.event\.release\.tag_name \}\}/,
  "The failure alert must be scoped to the release tag.",
);
assert.match(
  notificationStep,
  /WINDOWS_RELEASE_RUN_ID: \$\{\{ github\.run_id \}\}/,
  "The failure alert must identify its workflow run.",
);

const scriptLine = lines.findIndex(
  (line, index) => index > stepIndex && /^ {10}script: \|$/.test(line),
);
assert.notEqual(scriptLine, -1, "The recovery alert script is missing.");
const scriptLines = [];
for (let index = scriptLine + 1; index < lines.length; index += 1) {
  if (/^      - /.test(lines[index]) || /^  [a-z0-9-]+:$/.test(lines[index])) break;
  scriptLines.push(lines[index].replace(/^ {12}/, ""));
}
const notificationScript = scriptLines.join("\n").trimEnd();
assert.ok(notificationScript.length > 0, "The recovery alert script is empty.");

const releaseAssetBytes = "PRIVATE_RELEASE_ASSET_BYTES";
const secretValue = "PRIVATE_CREDENTIAL_VALUE";
const recoveryTitle = (tag) => `Windows release remains hidden: ${tag}`;
const seededIssues = [
  {
    number: 20,
    title: recoveryTitle("v2.0.0"),
    state: "open",
    body: "old body",
  },
  {
    number: 21,
    title: recoveryTitle("v2.0.0"),
    state: "open",
    body: "duplicate body",
  },
  {
    number: 22,
    title: recoveryTitle("v1.9.0"),
    state: "open",
    body: "other release alert",
  },
  {
    number: 23,
    title: recoveryTitle("v2.0.0"),
    state: "open",
    body: `must not expose ${releaseAssetBytes} or ${secretValue}`,
    pull_request: { url: "https://github.com/test-owner/test-repo/pull/1" },
  },
];
const issues = structuredClone(seededIssues);
const createdIssues = [];
const updates = [];
const context = {
  context: { repo: { owner: "test-owner", repo: "test-repo" } },
  core: { info() {} },
  require: workflowRequire,
  process: {
    env: {
      WINDOWS_RELEASE_MAINTAINERS: "@release-team",
      WINDOWS_RELEASE_TAG: "v2.0.0",
      WINDOWS_RELEASE_RUN_ID: "12345",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_RUN_ID: "12345",
      GH_TOKEN: secretValue,
      RELEASE_ASSET_BYTES: releaseAssetBytes,
    },
  },
  github: {
    paginate: async (_endpoint, parameters, mapResponse) => {
      if (parameters.workflow_id) {
        const latestRunIds = {
          "v2.0.0": "12345",
          "v2.0.1": "67890",
          "v2.0.2": "98765",
          "v2.0.3": "67891",
        };
        return mapResponse({
          data: {
            workflow_runs: [{
              id: latestRunIds[parameters.branch],
              event: "release",
              head_branch: parameters.branch,
              created_at: "2026-12-19T10:00:00Z",
            }],
          },
        });
      }
      assert.equal(parameters.state, "all");
      return issues;
    },
    rest: {
      issues: {
        listForRepo: async () => [],
        create: async (issue) => {
          createdIssues.push(issue);
          issues.push({ ...issue, number: 30, state: "open" });
        },
        update: async (update) => {
          updates.push(update);
          const issue = issues.find((item) => item.number === update.issue_number);
          assert.ok(issue, `Issue ${update.issue_number} was not found.`);
          Object.assign(issue, update);
          issue.state ??= "open";
        },
      },
      actions: {
        listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
      },
    },
  },
};

await vm.runInNewContext(
  `(async () => {\n${notificationScript}\n})()`,
  context,
);

assert.equal(createdIssues.length, 0, "A repeat failure created a duplicate alert.");
assert.equal(
  updates.filter((update) => update.issue_number === 20).length,
  1,
  "The existing release alert was not updated.",
);
assert.match(
  updates.find((update) => update.issue_number === 20).body,
  /https:\/\/github\.com\/test-owner\/test-repo\/actions\/runs\/12345/,
  "The alert did not link to the latest failed workflow run.",
);
assert.equal(
  issues.find((issue) => issue.number === 21).state,
  "closed",
  "A duplicate open alert for the same release was not closed.",
);
assert.equal(
  issues.find((issue) => issue.number === 22).state,
  "open",
  "An alert for a different release was changed.",
);
assert.equal(
  issues.find((issue) => issue.number === 23).state,
  "open",
  "A pull request was incorrectly treated as an alert.",
);
const updatedBody = updates.find((update) => update.issue_number === 20).body;
assert.match(updatedBody, /@release-team/);
assert.match(updatedBody, /remains hidden as a draft/);
assert.match(updatedBody, /previous Windows asset set was restored/);
assert.match(updatedBody, /Re-run jobs/);
assert.match(updatedBody, /separate Windows-only release\/tag/);
assert.doesNotMatch(
  updatedBody,
  new RegExp(`${releaseAssetBytes}|${secretValue}|Tischtennis-Turnier-.*\\.exe`),
);

const visibilityFailureTitle = (tag) => `Windows release may still be public: ${tag}`;
const visibilityFailureIssues = [];
const visibilityFailureContext = {
  ...context,
  process: {
    env: {
      ...context.process.env,
      WINDOWS_RELEASE_RECOVERY_FAILED: "true",
      WINDOWS_RELEASE_RECOVERY_FAILURE: "release-visibility",
    },
  },
  github: {
    ...context.github,
    paginate: async (_endpoint, parameters, mapResponse) => {
      if (parameters.workflow_id) {
        return mapResponse({
          data: {
            workflow_runs: [{
              id: "12345",
              event: "release",
              head_branch: "v2.0.0",
              created_at: "2026-12-19T10:00:00Z",
            }],
          },
        });
      }
      return visibilityFailureIssues;
    },
    rest: {
      ...context.github.rest,
      issues: {
        ...context.github.rest.issues,
        create: async (issue) => visibilityFailureIssues.push({ ...issue, number: 32, state: "open" }),
        update: async () => assert.fail("A visibility failure must not update a hidden-draft alert."),
      },
    },
  },
};
await vm.runInNewContext(
  `(async () => {\n${notificationScript}\n})()`,
  visibilityFailureContext,
);
assert.equal(visibilityFailureIssues.length, 1, "A release visibility recovery failure did not create an alert.");
assert.equal(
  visibilityFailureIssues[0].title,
  visibilityFailureTitle("v2.0.0"),
  "The visibility recovery alert was not scoped to its release.",
);
assert.match(
  visibilityFailureIssues[0].body,
  /may still be publicly visible/,
  "The visibility recovery alert did not warn that the release may still be public.",
);
assert.match(
  visibilityFailureIssues[0].body,
  /Manual attention is required/,
  "The visibility recovery alert did not require manual attention.",
);
assert.match(
  visibilityFailureIssues[0].body,
  /Hide the release in GitHub/,
  "The visibility recovery alert did not instruct maintainers to hide the release.",
);
assert.doesNotMatch(
  visibilityFailureIssues[0].body,
  /remains hidden as a draft/,
  "The public-visibility alert incorrectly claimed the release was hidden.",
);

const createContext = {
  ...context,
  process: {
    env: {
      ...context.process.env,
      WINDOWS_RELEASE_TAG: "v2.0.1",
      WINDOWS_RELEASE_RUN_ID: "67890",
      GITHUB_RUN_ID: "67890",
      WINDOWS_RELEASE_RECOVERY_FAILED: "true",
    },
  },
  github: {
    ...context.github,
    rest: {
      ...context.github.rest,
      issues: {
        ...context.github.rest.issues,
        create: async (issue) => createdIssues.push(issue),
      },
    },
  },
};
await vm.runInNewContext(
  `(async () => {\n${notificationScript}\n})()`,
  createContext,
);
assert.equal(createdIssues.length, 1, "A separate release did not get its own alert.");
assert.equal(createdIssues[0].title, recoveryTitle("v2.0.1"));
assert.match(
  createdIssues[0].body,
  /https:\/\/github\.com\/test-owner\/test-repo\/actions\/runs\/67890/,
);
assert.match(
  createdIssues[0].body,
  /previous Windows asset set could not be fully restored/,
);
assert.doesNotMatch(
  createdIssues[0].body,
  new RegExp(`${releaseAssetBytes}|${secretValue}|Tischtennis-Turnier-.*\\.exe`),
);

const firstReleaseCleanupContext = {
  ...context,
  process: {
    env: {
      ...context.process.env,
      WINDOWS_RELEASE_TAG: "v2.0.3",
      WINDOWS_RELEASE_RUN_ID: "67891",
      GITHUB_RUN_ID: "67891",
      WINDOWS_RELEASE_RECOVERY_FAILED: "true",
      WINDOWS_RELEASE_RECOVERY_FAILURE: "first-release-cleanup",
    },
  },
  github: {
    ...context.github,
    rest: {
      ...context.github.rest,
      issues: {
        ...context.github.rest.issues,
        create: async (issue) => {
          createdIssues.push(issue);
          issues.push({ ...issue, number: 31, state: "open" });
        },
      },
    },
  },
};
await vm.runInNewContext(
  `(async () => {\n${notificationScript}\n})()`,
  firstReleaseCleanupContext,
);
assert.equal(createdIssues.length, 2, "A first-release cleanup failure did not create its alert.");
assert.equal(createdIssues[1].title, recoveryTitle("v2.0.3"));
assert.match(
  createdIssues[1].body,
  /One or more files may remain attached to the hidden draft/,
);
assert.match(
  createdIssues[1].body,
  /replace and verify the Windows asset set/,
);
assert.doesNotMatch(
  createdIssues[1].body,
  /previous Windows asset set could not be fully restored/,
);

const previouslyClosedIssue = {
  number: 40,
  title: recoveryTitle("v2.0.2"),
  state: "closed",
};
const reopenContext = {
  ...context,
  process: {
    env: {
      ...context.process.env,
      WINDOWS_RELEASE_TAG: "v2.0.2",
      WINDOWS_RELEASE_RUN_ID: "98765",
      GITHUB_RUN_ID: "98765",
    },
  },
  github: {
    ...context.github,
    paginate: async (_endpoint, parameters, mapResponse) => {
      if (parameters.workflow_id) {
        return mapResponse({
          data: {
            workflow_runs: [{
              id: "98765",
              event: "release",
              head_branch: "v2.0.2",
              created_at: "2026-12-19T10:00:00Z",
            }],
          },
        });
      }
      return [previouslyClosedIssue];
    },
    rest: {
      ...context.github.rest,
      issues: {
        ...context.github.rest.issues,
        update: async (update) => {
          Object.assign(previouslyClosedIssue, update);
        },
      },
    },
  },
};
await vm.runInNewContext(
  `(async () => {\n${notificationScript}\n})()`,
  reopenContext,
);
assert.equal(
  previouslyClosedIssue.state,
  "open",
  "A later recovery failure did not reopen the release alert.",
);
assert.match(
  previouslyClosedIssue.body,
  /https:\/\/github\.com\/test-owner\/test-repo\/actions\/runs\/98765/,
  "A reopened alert did not link to the latest failed workflow run.",
);

function createIssueClient(seed = [], { tag = "v3.0.0", runId = 24680 } = {}) {
  const issues = structuredClone(seed);
  const created = [];
  const updates = [];
  const runs = [
    {
      id: runId,
      run_number: 100,
      event: "release",
      head_branch: tag,
      created_at: "2026-12-19T10:00:00Z",
    },
    {
      id: runId - 1,
      run_number: 99,
      event: "release",
      head_branch: tag,
      created_at: "2026-12-19T09:00:00Z",
    },
    {
      id: runId + 1,
      run_number: 101,
      event: "workflow_dispatch",
      head_branch: tag,
      created_at: "2026-12-19T11:00:00Z",
    },
    {
      id: runId + 2,
      run_number: 102,
      event: "release",
      head_branch: "v3.0.2",
      created_at: "2026-12-19T12:00:00Z",
    },
  ];
  const github = {
    paginate: async (endpoint, parameters, mapResponse) => {
      if (endpoint === github.rest.actions.listWorkflowRuns) {
        assert.equal(parameters.workflow_id, "windows-installer.yml");
        assert.equal(parameters.branch, tag);
        assert.equal(parameters.event, "release");
        const response = { data: { workflow_runs: runs } };
        return mapResponse(response);
      }
      assert.equal(parameters.state, "all");
      return issues;
    },
    rest: {
      issues: {
        listForRepo: async () => [],
        create: async (issue) => {
          const createdIssue = { ...issue, number: 50, state: "open" };
          issues.push(createdIssue);
          created.push(createdIssue);
        },
        update: async ({ issue_number, owner, repo, ...changes }) => {
          updates.push({ issue_number, ...changes });
          Object.assign(issues.find((issue) => issue.number === issue_number), changes);
        },
      },
      actions: {
        listWorkflowRuns: async () => ({ data: { workflow_runs: runs } }),
      },
    },
  };
  return { github, issues, created, updates };
}

const alertTitle = `${ALERT_TITLE_PREFIX}v3.0.0`;
const privateCertificate = "PRIVATE_CERTIFICATE_VALUE";
const privateInstaller = "PRIVATE_INSTALLER_CONTENT";
const alertClient = createIssueClient([
  { number: 40, title: alertTitle, state: "open", body: "Old alert" },
  { number: 41, title: alertTitle, state: "open", body: "Duplicate alert" },
  { number: 42, title: `${ALERT_TITLE_PREFIX}v2.9.0`, state: "open" },
  {
    number: 43,
    title: alertTitle,
    state: "open",
    pull_request: { url: "https://github.com/test-owner/test-repo/pull/1" },
  },
]);
const alertArgs = {
  github: alertClient.github,
  core: { info() {} },
  owner: "test-owner",
  repo: "test-repo",
  tag: "v3.0.0",
  runUrl: "https://github.com/test-owner/test-repo/actions/runs/24680",
  runId: "24680",
  maintainerMention: "@release-team",
  missing: true,
};
await syncMissingWindowsReleaseSignerMetadataAlert(alertArgs);
assert.equal(alertClient.created.length, 0, "An existing release alert was duplicated.");
assert.equal(alertClient.issues.find((issue) => issue.number === 40).state, "open");
assert.equal(alertClient.issues.find((issue) => issue.number === 41).state, "closed");
assert.equal(alertClient.issues.find((issue) => issue.number === 42).state, "open");
assert.equal(alertClient.issues.find((issue) => issue.number === 43).state, "open");
const alertBody = alertClient.updates.find((update) => update.issue_number === 40).body;
assert.match(alertBody, /actions\/runs\/24680/);
assert.match(alertBody, /@release-team/);
assert.doesNotMatch(alertBody, new RegExp(`${privateCertificate}|${privateInstaller}|\\.exe`));

const supersededAlert = createIssueClient([
  { number: 55, title: alertTitle, state: "open", body: "Newer run needs signer metadata" },
]);
await syncMissingWindowsReleaseSignerMetadataAlert({
  ...alertArgs,
  github: supersededAlert.github,
  runId: "24679",
  runUrl: "https://github.com/test-owner/test-repo/actions/runs/24679",
  missing: false,
});
assert.equal(
  supersededAlert.issues[0].state,
  "open",
  "An older successful run closed an alert while a newer release run was current.",
);
assert.deepEqual(
  supersededAlert.updates,
  [],
  "A superseded run changed the alert body or state.",
);

const separateRelease = createIssueClient([], { tag: "v3.0.1" });
await syncMissingWindowsReleaseSignerMetadataAlert({
  ...alertArgs,
  github: separateRelease.github,
  tag: "v3.0.1",
});
assert.equal(separateRelease.created.length, 1);
assert.equal(separateRelease.created[0].title, `${ALERT_TITLE_PREFIX}v3.0.1`);
assert.match(separateRelease.created[0].body, /actions\/runs\/24680/);
assert.doesNotMatch(separateRelease.created[0].body, new RegExp(`${privateCertificate}|${privateInstaller}`));

const retryAlert = createIssueClient([
  { number: 60, title: alertTitle, state: "open", body: "Needs retry" },
]);
const failedVerificationResults = {
  publish: "success",
  verifyPublishedSignature: "failure",
};
const failedVerificationCanResolveAlert =
  failedVerificationResults.publish === "success" &&
  failedVerificationResults.verifyPublishedSignature === "success";
assert.equal(failedVerificationCanResolveAlert, false);
if (failedVerificationCanResolveAlert) {
  await syncMissingWindowsReleaseSignerMetadataAlert({
    ...alertArgs,
    github: retryAlert.github,
    missing: false,
  });
}
assert.equal(
  retryAlert.issues.find((issue) => issue.number === 60).state,
  "open",
  "A failed published-signature verification closed the release-scoped signer alert.",
);

const verifiedRetryResults = {
  publish: "success",
  verifyPublishedSignature: "success",
};
const verifiedRetryCanResolveAlert =
  verifiedRetryResults.publish === "success" &&
  verifiedRetryResults.verifyPublishedSignature === "success";
assert.equal(verifiedRetryCanResolveAlert, true);
if (verifiedRetryCanResolveAlert) {
  await syncMissingWindowsReleaseSignerMetadataAlert({
    ...alertArgs,
    github: retryAlert.github,
    missing: false,
  });
}
assert.equal(
  retryAlert.issues.find((issue) => issue.number === 60).state,
  "closed",
  "A verified retry did not close the same release-scoped signer alert.",
);
assert.deepEqual(retryAlert.updates, [{ issue_number: 60, state: "closed" }]);

const reopenedAlert = createIssueClient([
  { number: 70, title: alertTitle, state: "closed", body: "Resolved previously" },
]);
await syncMissingWindowsReleaseSignerMetadataAlert({
  ...alertArgs,
  github: reopenedAlert.github,
});
assert.equal(reopenedAlert.issues[0].state, "open");
assert.match(reopenedAlert.issues[0].body, /actions\/runs\/24680/);

const resolvedRecoveryAlert = {
  number: 80,
  title: recoveryTitle("v2.0.4"),
  state: "closed",
  body: "Resolved by the newer successful release retry.",
};
const delayedRecoveryNotification = {
  ...context,
  process: {
    env: {
      ...context.process.env,
      WINDOWS_RELEASE_TAG: "v2.0.4",
      WINDOWS_RELEASE_RUN_ID: "1001",
      GITHUB_RUN_ID: "1001",
    },
  },
  github: {
    ...context.github,
    paginate: async (_endpoint, parameters, mapResponse) => {
      if (parameters.workflow_id) {
        return mapResponse({
          data: {
            workflow_runs: [
              {
                id: "1002",
                event: "release",
                head_branch: "v2.0.4",
                created_at: "2026-12-19T11:00:00Z",
              },
              {
                id: "1001",
                event: "release",
                head_branch: "v2.0.4",
                created_at: "2026-12-19T10:00:00Z",
              },
            ],
          },
        });
      }
      return [resolvedRecoveryAlert];
    },
    rest: {
      ...context.github.rest,
      issues: {
        ...context.github.rest.issues,
        update: async () => {
          assert.fail("A superseded recovery notification must not update a resolved alert.");
        },
        create: async () => {
          assert.fail("A superseded recovery notification must not create a replacement alert.");
        },
      },
    },
  },
};
await vm.runInNewContext(
  `(async () => {\n${notificationScript}\n})()`,
  delayedRecoveryNotification,
);
assert.equal(
  resolvedRecoveryAlert.state,
  "closed",
  "A late failure notification reopened a recovery alert resolved by a newer successful retry.",
);
assert.equal(
  resolvedRecoveryAlert.body,
  "Resolved by the newer successful release retry.",
  "A late failure notification replaced the resolved recovery alert details.",
);

console.log("Passed Windows release signer metadata and recovery alert lifecycle checks.");
