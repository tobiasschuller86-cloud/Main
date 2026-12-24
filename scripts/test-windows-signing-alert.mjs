import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const workflow = await readFile(
  new URL("../.github/workflows/windows-installer.yml", import.meta.url),
  "utf8",
);
const certificateScript = await readFile(
  new URL("./windows-signing-certificate.ps1", import.meta.url),
  "utf8",
);
const workflowLines = workflow.split(/\r?\n/);
const notificationStep = workflowLines.findIndex(
  (line) =>
    line.trim() ===
    "- name: Notify maintainers when Windows signing is not configured",
);
assert.notEqual(
  notificationStep,
  -1,
  "The Windows signing configuration notification step was not found.",
);
const nextNotificationStep = workflowLines.findIndex(
  (line, index) => index > notificationStep && /^      - /.test(line),
);
assert.ok(
  workflowLines.slice(notificationStep, nextNotificationStep).some((line) =>
    line.includes("WINDOWS_SIGNING_MAINTAINERS: ${{ vars.WINDOWS_SIGNING_MAINTAINERS }}"),
  ),
  "The signing configuration alert must receive the configured maintainer variable.",
);

const scriptLine = workflowLines.findIndex(
  (line, index) => index > notificationStep && /^ {10}script: \|$/.test(line),
);
assert.notEqual(
  scriptLine,
  -1,
  "The Windows signing configuration notification script was not found.",
);

const scriptLines = [];
for (let index = scriptLine + 1; index < workflowLines.length; index += 1) {
  if (/^      - /.test(workflowLines[index])) break;
  scriptLines.push(workflowLines[index].replace(/^ {12}/, ""));
}
const notificationScript = scriptLines.join("\n").trimEnd();
assert.ok(
  notificationScript.length > 0,
  "The Windows signing configuration notification script is empty.",
);

const failureStep = workflowLines.findIndex(
  (line) =>
    line.trim() ===
    "- name: Report failures in the scheduled Windows signing check",
);
assert.notEqual(failureStep, -1, "The signing check failure notification step was not found.");
const nextFailureStep = workflowLines.findIndex(
  (line, index) => index > failureStep && /^      - /.test(line),
);
assert.ok(
  workflowLines.slice(failureStep, nextFailureStep).some((line) =>
    line.includes("WINDOWS_SIGNING_MAINTAINERS: ${{ vars.WINDOWS_SIGNING_MAINTAINERS }}"),
  ),
  "The signing failure alert must receive the configured maintainer variable.",
);
assert.match(
  workflowLines.slice(failureStep, failureStep + 3).join("\n"),
  /if: always\(\)/,
  "The failure alert must run even after certificate validation fails.",
);
assert.match(
  certificateScript,
  /return "unreadable-certificate"/,
  "The certificate validator must identify unreadable configured certificate data.",
);
assert.match(
  workflow,
  /Get-WindowsSigningFailureReason -ErrorMessage \$_.Exception.Message/,
  "The scheduled certificate check must map the actual validation error to a safe alert reason.",
);
assert.match(
  workflow,
  /WINDOWS_SIGNING_FAILURE_REASON:\s*\$\{\{\s*steps\.check-certificate\.outputs\.failure-reason\s*\}\}/,
  "The scheduled failure alert must receive the reason emitted by certificate validation.",
);
const failureScriptLine = workflowLines.findIndex(
  (line, index) => index > failureStep && /^ {10}script: \|$/.test(line),
);
assert.notEqual(failureScriptLine, -1, "The signing check failure script was not found.");
const failureScriptLines = [];
for (let index = failureScriptLine + 1; index < workflowLines.length; index += 1) {
  if (/^      - /.test(workflowLines[index])) break;
  failureScriptLines.push(workflowLines[index].replace(/^ {12}/, ""));
}
const failureScript = failureScriptLines.join("\n").trimEnd();
assert.ok(failureScript.length > 0, "The signing check failure script is empty.");

const certificateSecretValue = "certificate-secret-value";
const passwordSecretValue = "password-secret-value";

function assertAlertBodyExcludesSecrets(
  body,
  secrets = [certificateSecretValue, passwordSecretValue],
) {
  for (const secret of secrets) {
    assert.ok(secret, "The alert secret fixture must not be empty.");
    assert.equal(
      body.includes(secret),
      false,
      "The alert included certificate bytes or a certificate password.",
    );
  }
}

async function runNotification({
  issues = [],
  issuePages = [issues],
  runId,
  configured = false,
  rejectCloseForIssue,
  maintainers = "",
}) {
  const updates = [];
  const created = [];
  const allIssues = issuePages.flat();
  const context = {
    context: { repo: { owner: "test-owner", repo: "test-repo" } },
    process: {
      env: {
        WINDOWS_SIGNING_CHECK_OUTCOME: "success",
        WINDOWS_SIGNING_CONFIGURED: String(configured),
        WINDOWS_SIGNING_MISSING_SECRETS: configured
          ? ""
          : "WINDOWS_CERTIFICATE_BASE64,WINDOWS_CERTIFICATE_PASSWORD",
        WINDOWS_SIGNING_MAINTAINERS: maintainers,
        WINDOWS_CERTIFICATE_BASE64: certificateSecretValue,
        WINDOWS_CERTIFICATE_PASSWORD: passwordSecretValue,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_RUN_ID: runId,
      },
    },
    github: {
      paginate: async (endpoint, parameters) => {
        assert.equal(parameters.owner, "test-owner");
        assert.equal(parameters.repo, "test-repo");
        assert.equal(parameters.state, "all");
        const perPage = parameters.per_page ?? 100;
        const result = [];
        for (let page = 1; ; page += 1) {
          const pageIssues = await endpoint({ ...parameters, page });
          result.push(...pageIssues);
          if (pageIssues.length < perPage) return result;
        }
      },
      rest: {
        issues: {
          listForRepo: async ({ page = 1 }) => issuePages[page - 1] ?? [],
          update: async ({ issue_number, owner, repo, ...changes }) => {
            updates.push({ issue_number, ...changes });
            if (
              changes.state === "closed" &&
              issue_number === rejectCloseForIssue
            ) {
              throw new Error(`GitHub rejected closing issue ${issue_number}.`);
            }
            const issue = allIssues.find(
              (candidate) => candidate.number === issue_number,
            );
            Object.assign(issue, changes);
          },
          create: async (issue) => {
            created.push(issue);
          },
        },
      },
    },
    core: { info: () => {} },
  };

  await vm.runInNewContext(
    `(async () => {\n${notificationScript}\n})()`,
    context,
  );
  return { updates, created };
}

async function runFailureNotification({
  issues = [],
  issuePages = [issues],
  outcome = "failure",
  configured = true,
  hasCertificate = true,
  expiresAt = "2035-02-20",
  failureReason = "",
  runId = "failure-123",
  certificateValue = certificateSecretValue,
  passwordValue = passwordSecretValue,
  maintainers = "",
} = {}) {
  const updates = [];
  const created = [];
  const allIssues = issuePages.flat();
  const context = {
    context: { repo: { owner: "test-owner", repo: "test-repo" } },
    process: {
      env: {
        WINDOWS_SIGNING_CHECK_OUTCOME: outcome,
        WINDOWS_SIGNING_FAILURE_REASON: failureReason,
        WINDOWS_SIGNING_CONFIGURED: String(configured),
        WINDOWS_SIGNING_HAS_CERTIFICATE: String(hasCertificate),
        WINDOWS_SIGNING_EXPIRES_AT: expiresAt,
        WINDOWS_SIGNING_MAINTAINERS: maintainers,
        WINDOWS_CERTIFICATE_BASE64: certificateValue,
        WINDOWS_CERTIFICATE_PASSWORD: passwordValue,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_RUN_ID: runId,
      },
    },
    github: {
      paginate: async (endpoint, parameters) => {
        const result = [];
        for (let page = 1; ; page += 1) {
          const pageIssues = await endpoint({ ...parameters, page });
          result.push(...pageIssues);
          if (pageIssues.length < (parameters.per_page ?? 100)) return result;
        }
      },
      rest: {
        issues: {
          listForRepo: async ({ page = 1 }) => issuePages[page - 1] ?? [],
          update: async ({ issue_number, owner, repo, ...changes }) => {
            updates.push({ issue_number, ...changes });
            Object.assign(
              allIssues.find((issue) => issue.number === issue_number),
              changes,
            );
          },
          create: async (issue) => created.push(issue),
        },
      },
    },
  };
  await vm.runInNewContext(`(async () => {\n${failureScript}\n})()`, context);
  return { updates, created };
}

const existingAlert = {
  number: 10,
  title: "Windows signing is not configured",
  body: "Old alert body",
  state: "open",
};
const duplicateAlert = {
  number: 11,
  title: "Windows signing is not configured",
  body: "Duplicate alert body",
  state: "open",
};
const pullRequestWithMatchingTitle = {
  number: 12,
  title: "Windows signing is not configured",
  body: "Pull request body",
  state: "open",
  pull_request: {
    url: "https://api.github.com/repos/test-owner/test-repo/pulls/12",
  },
};
const issues = [existingAlert, duplicateAlert, pullRequestWithMatchingTitle];

const firstCheck = await runNotification({ issues, runId: "101" });
assert.equal(firstCheck.created.length, 0, "The first check created an alert.");
assert.deepEqual(
  firstCheck.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [
    { issue_number: 11, state: "closed" },
    { issue_number: 10, state: undefined },
  ],
  "The first check should close the duplicate and update the retained alert.",
);
assert.equal(existingAlert.state, "open");
assert.equal(duplicateAlert.state, "closed");
assert.equal(pullRequestWithMatchingTitle.state, "open");
assert.match(existingAlert.body, /WINDOWS_CERTIFICATE_BASE64/);
assert.match(existingAlert.body, /WINDOWS_CERTIFICATE_PASSWORD/);
assert.match(existingAlert.body, /actions\/runs\/101/);
assertAlertBodyExcludesSecrets(existingAlert.body);

const secondCheck = await runNotification({ issues, runId: "102" });
assert.equal(
  secondCheck.created.length,
  0,
  "The repeated check created an alert.",
);
assert.deepEqual(
  secondCheck.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: 10, state: undefined }],
  "The repeated check should update only the retained alert.",
);
assert.equal(
  issues.filter(
    (issue) =>
      !issue.pull_request &&
      issue.title === "Windows signing is not configured" &&
      issue.state === "open",
  ).length,
  1,
  "Repeated checks should leave exactly one open signing alert.",
);
assert.match(existingAlert.body, /actions\/runs\/102/);
assertAlertBodyExcludesSecrets(existingAlert.body);

const configuredCheck = await runNotification({
  issues,
  runId: "103",
  configured: true,
});
assert.equal(
  configuredCheck.created.length,
  0,
  "The configured check created an alert.",
);
assert.deepEqual(
  configuredCheck.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: 10, state: "closed" }],
  "The configured check should close the retained alert.",
);
assert.equal(existingAlert.state, "closed");

const createdConfigurationAlert = await runNotification({
  issues: [],
  runId: "106",
});
assert.equal(createdConfigurationAlert.created.length, 1);
assert.ok(
  createdConfigurationAlert.created[0].body.startsWith("@test-owner "),
  "A configuration alert without a maintainer must mention the repository owner.",
);
assert.match(
  createdConfigurationAlert.created[0].body,
  /WINDOWS_CERTIFICATE_BASE64/,
);
assert.match(
  createdConfigurationAlert.created[0].body,
  /WINDOWS_CERTIFICATE_PASSWORD/,
);
assertAlertBodyExcludesSecrets(createdConfigurationAlert.created[0].body);

const configuredUserMention = await runNotification({
  issues: [],
  runId: "106-user-mention",
  maintainers: "@release-admin",
});
assert.ok(
  configuredUserMention.created[0]?.body.startsWith("@release-admin "),
  "A configuration alert must mention the configured user.",
);

const duplicateRecoveryAlerts = [
  {
    number: 20,
    title: "Windows signing is not configured",
    body: "First open alert",
    state: "open",
  },
  {
    number: 21,
    title: "Windows signing is not configured",
    body: "Duplicate open alert",
    state: "open",
  },
  {
    number: 22,
    title: "Windows signing is not configured",
    body: "Previously closed alert",
    state: "closed",
  },
  {
    number: 23,
    title: "Windows signing is not configured",
    body: "Pull request body",
    state: "open",
    pull_request: {
      url: "https://api.github.com/repos/test-owner/test-repo/pulls/23",
    },
  },
];
const duplicateRecovery = await runNotification({
  issues: duplicateRecoveryAlerts,
  runId: "103-duplicate-recovery",
  configured: true,
});
assert.deepEqual(
  duplicateRecovery.updates,
  [
    { issue_number: 20, state: "closed" },
    { issue_number: 21, state: "closed" },
  ],
  "Configured signing should close every open configuration alert.",
);
assert.deepEqual(
  duplicateRecovery.created,
  [],
  "Configured signing should not create a configuration alert.",
);
assert.deepEqual(
  duplicateRecoveryAlerts.map(({ number, state }) => ({ number, state })),
  [
    { number: 20, state: "closed" },
    { number: 21, state: "closed" },
    { number: 22, state: "closed" },
    { number: 23, state: "open" },
  ],
  "Recovery should leave closed alerts unchanged and ignore pull requests.",
);

const laterPageConfigurationAlerts = [
  {
    number: 120,
    title: "Windows signing is not configured",
    body: "First later-page alert",
    state: "open",
  },
  {
    number: 121,
    title: "Windows signing is not configured",
    body: "Duplicate later-page alert",
    state: "open",
  },
];
const laterPageConfigurationRecovery = await runNotification({
  issuePages: [
    Array.from({ length: 100 }, (_, index) => ({
      number: index + 200,
      title: `Unrelated issue ${index + 1}`,
      state: "closed",
    })),
    laterPageConfigurationAlerts,
  ],
  runId: "103-later-page-recovery",
  configured: true,
});
assert.deepEqual(
  laterPageConfigurationRecovery.updates,
  [
    { issue_number: 120, state: "closed" },
    { issue_number: 121, state: "closed" },
  ],
  "Configured signing should close every matching alert beyond the first issue page.",
);
assert.deepEqual(
  laterPageConfigurationRecovery.created,
  [],
  "Configured signing should not create an alert when matching alerts are on a later page.",
);
assert.deepEqual(
  laterPageConfigurationAlerts.map(({ number, state }) => ({ number, state })),
  [
    { number: 120, state: "closed" },
    { number: 121, state: "closed" },
  ],
  "Recovery should leave no later-page configuration alerts open.",
);

const rejectedConfigurationAlertClose = {
  number: 122,
  title: "Windows signing is not configured",
  body: "Active configuration alert",
  state: "open",
};
await assert.rejects(
  runNotification({
    issues: [rejectedConfigurationAlertClose],
    runId: "103-rejected-close",
    configured: true,
    rejectCloseForIssue: rejectedConfigurationAlertClose.number,
  }),
  /GitHub rejected closing issue 122/,
  "The configuration notification should propagate a failed alert-close request.",
);
assert.equal(
  rejectedConfigurationAlertClose.state,
  "open",
  "A rejected close request should leave the active configuration alert open.",
);

const closedConfigurationAlert = {
  number: 24,
  title: "Windows signing is not configured",
  body: "Previous missing-signing alert",
  state: "closed",
};
const recoveredMissingCheck = await runNotification({
  issues: [closedConfigurationAlert],
  runId: "104",
});
assert.equal(
  recoveredMissingCheck.created.length,
  0,
  "The missing-secret check created a new alert instead of reopening the existing one.",
);
assert.deepEqual(
  recoveredMissingCheck.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: 24, state: "open" }],
  "The missing-secret check should reopen the same previously closed alert.",
);
assert.equal(closedConfigurationAlert.state, "open");
assert.match(closedConfigurationAlert.body, /actions\/runs\/104/);
assertAlertBodyExcludesSecrets(closedConfigurationAlert.body);
assert.equal(
  [closedConfigurationAlert].filter(
    (issue) =>
      !issue.pull_request &&
      issue.title === "Windows signing is not configured" &&
      issue.state === "open",
  ).length,
  1,
  "Recovery should leave exactly one open signing alert.",
);

const healthyFirstCheck = await runNotification({
  issues: [],
  runId: "105",
  configured: true,
});
assert.deepEqual(
  healthyFirstCheck.created,
  [],
  "A healthy first check must not create an alert.",
);
assert.deepEqual(
  healthyFirstCheck.updates,
  [],
  "A healthy first check must not update any issues.",
);

const failedCheck = await runFailureNotification();
assert.equal(failedCheck.created.length, 1);
assert.ok(
  failedCheck.created[0].body.startsWith("@test-owner "),
  "A failure alert without a maintainer must mention the repository owner.",
);
assert.equal(
  failedCheck.created[0].title,
  "Windows signing certificate check failed",
);
assert.match(failedCheck.created[0].body, /could not read or validate/);
assert.match(failedCheck.created[0].body, /actions\/runs\/failure-123/);
assert.doesNotMatch(
  failedCheck.created[0].body,
  /certificate-secret-value|password-secret-value/i,
);

const configuredTeamMention = await runFailureNotification({
  maintainers: "@release-team/cert-maintainers",
});
assert.ok(
  configuredTeamMention.created[0]?.body.startsWith("@release-team/cert-maintainers "),
  "A failure alert must mention the configured organization team.",
);

const sameTitleFailurePullRequest = {
  number: 29,
  title: "Windows signing certificate check failed",
  body: "Pull request body",
  state: "open",
  pull_request: {
    url: "https://api.github.com/repos/test-owner/test-repo/pulls/29",
  },
};
const failedCheckWithOnlyMatchingPullRequest = await runFailureNotification({
  issues: [sameTitleFailurePullRequest],
});
assert.deepEqual(
  failedCheckWithOnlyMatchingPullRequest.updates,
  [],
  "A same-title pull request must not be updated as a failure alert.",
);
assert.equal(
  failedCheckWithOnlyMatchingPullRequest.created.length,
  1,
  "A failed check must create an issue when only a matching pull request exists.",
);
assert.equal(
  failedCheckWithOnlyMatchingPullRequest.created[0].title,
  "Windows signing certificate check failed",
);
assert.deepEqual(
  sameTitleFailurePullRequest,
  {
    number: 29,
    title: "Windows signing certificate check failed",
    body: "Pull request body",
    state: "open",
    pull_request: {
      url: "https://api.github.com/repos/test-owner/test-repo/pulls/29",
    },
  },
  "A same-title pull request must remain unchanged during a failed check.",
);

const unreadableCertificateAlert = await runFailureNotification({
  failureReason: "unreadable-certificate",
});
assert.equal(unreadableCertificateAlert.created.length, 1);
assert.match(
  unreadableCertificateAlert.created[0].body,
  /complete base64-encoded PFX/,
  "The unreadable-certificate alert should explain how to correct the certificate secret.",
);
assert.match(
  unreadableCertificateAlert.created[0].body,
  /WINDOWS_CERTIFICATE_PASSWORD matches it/,
  "The unreadable-certificate alert should explain how to correct the password secret.",
);
assert.match(
  unreadableCertificateAlert.created[0].body,
  /Do not paste either value into an issue or log/,
);
assert.match(
  unreadableCertificateAlert.created[0].body,
  /actions\/runs\/failure-123/,
);
assertAlertBodyExcludesSecrets(unreadableCertificateAlert.created[0].body);

const actionableFailureGuidance = [
  ["invalid-expiry", /valid certificate expiry date/],
  ["invalid-signing-purpose", /Enhanced Key Usage includes Code Signing/],
  [
    "untrusted-certificate-chain",
    /trusted code-signing authority.*include every required intermediate certificate in the PFX.*root certificate must be trusted separately.*adding it to the PFX does not establish trust/,
  ],
  ["missing-private-key", /PFX that contains the publisher certificate and its private key/],
  ["expired-certificate", /certificate has expired.*Renew it/],
  ["not-yet-valid-certificate", /not valid yet.*currently valid/],
  ["invalid-key-usage", /Key Usage includes Digital Signature/],
  ["invalid-certificate-profile", /non-CA publisher certificate with one private signing key/],
];
for (const [failureReason, guidancePattern] of actionableFailureGuidance) {
  const alert = await runFailureNotification({ failureReason });
  assert.equal(alert.created.length, 1);
  assert.match(
    alert.created[0].body,
    guidancePattern,
    `The ${failureReason} alert must contain cause-specific remediation.`,
  );
  assert.match(alert.created[0].body, /actions\/runs\/failure-123/);
  assertAlertBodyExcludesSecrets(alert.created[0].body);
}

const untrustedChainAlert = await runFailureNotification({
  failureReason: "untrusted-certificate-chain",
});
assert.equal(untrustedChainAlert.created.length, 1);
assert.match(
  untrustedChainAlert.created[0].body,
  /The certificate chain is not trusted\. Use a publisher certificate from a trusted code-signing authority and include every required intermediate certificate in the PFX\. The root certificate must be trusted separately; adding it to the PFX does not establish trust\./,
  "The untrusted-chain alert should give the trusted-authority remediation.",
);
assert.match(
  untrustedChainAlert.created[0].body,
  /\[View the failed scheduled signing check\]\(https:\/\/github\.com\/test-owner\/test-repo\/actions\/runs\/failure-123\)/,
  "The untrusted-chain alert should link to the scheduled workflow run.",
);
assert.match(
  untrustedChainAlert.created[0].body,
  /Certificate and password values are never included in this alert\./,
);
assertAlertBodyExcludesSecrets(untrustedChainAlert.created[0].body);

const scheduledFailureReason =
  process.env.WINDOWS_SIGNING_TEST_SCHEDULED_FAILURE_REASON;
if (
  Object.hasOwn(
    process.env,
    "WINDOWS_SIGNING_TEST_SCHEDULED_FAILURE_REASON",
  )
) {
  const certificateValue =
    process.env.WINDOWS_SIGNING_TEST_CERTIFICATE_BASE64;
  const passwordValue =
    process.env.WINDOWS_SIGNING_TEST_CERTIFICATE_PASSWORD;
  const scheduledRunId =
    process.env.WINDOWS_SIGNING_TEST_SCHEDULED_RUN_ID;
  const guidancePattern = new RegExp(
    process.env.WINDOWS_SIGNING_TEST_SCHEDULED_GUIDANCE_PATTERN,
  );
  assert.ok(certificateValue, "The scheduled certificate fixture was missing.");
  assert.ok(passwordValue, "The scheduled password fixture was missing.");
  assert.ok(scheduledRunId, "The scheduled workflow run fixture was missing.");
  assert.ok(
    guidancePattern.source.length > 0,
    "The scheduled alert guidance fixture was missing.",
  );
  assert.ok(
    [
      "",
      "invalid-signing-purpose",
      "untrusted-certificate-chain",
    ].includes(scheduledFailureReason),
    "The scheduled certificate PFX did not map to an expected safe alert path.",
  );

  const scheduledFailureAlert = await runFailureNotification({
    failureReason: scheduledFailureReason,
    certificateValue,
    passwordValue,
    runId: scheduledRunId,
  });
  assert.equal(
    scheduledFailureAlert.created.length,
    1,
    "The scheduled certificate failure did not create its alert.",
  );
  const scheduledFailureBody = scheduledFailureAlert.created[0].body;
  assert.match(
    scheduledFailureBody,
    guidancePattern,
    "The scheduled certificate alert did not include its expected repair guidance.",
  );
  if (scheduledFailureReason === "") {
    assert.match(
      scheduledFailureBody,
      /The scheduled check could not read or validate the configured signing credentials, or another validation step failed\./,
      "An unclassified certificate parser failure must use the fixed generic alert guidance.",
    );
    assert.doesNotMatch(
      scheduledFailureBody,
      /malformed Enhanced Key Usage|AsnContentException|AsnReader|ASN\.1|ASN1|RawData|byte offset/i,
      "The generic certificate alert included implementation-specific parser details.",
    );
  }
  assert.match(
    scheduledFailureBody,
    new RegExp(
      `\\[View the failed scheduled signing check\\]\\(https://github\\.com/test-owner/test-repo/actions/runs/${scheduledRunId}\\)`,
    ),
    "The scheduled certificate alert did not link to its workflow run.",
  );
  assertAlertBodyExcludesSecrets(scheduledFailureBody, [
    certificateValue,
    passwordValue,
  ]);
}

const existingUnreadableAlert = {
  number: 31,
  title: "Windows signing certificate check failed",
  body: "Old alert",
  state: "open",
};
const updatedUnreadableCertificateAlert = await runFailureNotification({
  issues: [existingUnreadableAlert],
  failureReason: "unreadable-certificate",
});
assert.deepEqual(updatedUnreadableCertificateAlert.created, []);
assert.deepEqual(
  updatedUnreadableCertificateAlert.updates.map(({ issue_number }) => issue_number),
  [31],
  "A repeated unreadable-certificate failure should update its dedicated issue.",
);
assert.match(existingUnreadableAlert.body, /complete base64-encoded PFX/);
assertAlertBodyExcludesSecrets(existingUnreadableAlert.body);

const unreadableThenRecovered = {
  number: 38,
  title: "Windows signing certificate check failed",
  body: "Previous check failure",
  state: "open",
};
const unreadableFailureUpdated = await runFailureNotification({
  issues: [unreadableThenRecovered],
  failureReason: "unreadable-certificate",
});
assert.deepEqual(unreadableFailureUpdated.created, []);
assert.deepEqual(
  unreadableFailureUpdated.updates.map(({ issue_number }) => issue_number),
  [unreadableThenRecovered.number],
  "An unreadable-certificate failure should update the dedicated existing issue.",
);
assert.match(unreadableThenRecovered.body, /complete base64-encoded PFX/);
assert.match(unreadableThenRecovered.body, /actions\/runs\/failure-123/);
assertAlertBodyExcludesSecrets(unreadableThenRecovered.body);
const unreadableRecovery = await runFailureNotification({
  issues: [unreadableThenRecovered],
  outcome: "success",
});
assert.deepEqual(unreadableRecovery.updates, [
  { issue_number: unreadableThenRecovered.number, state: "closed" },
]);
assert.equal(unreadableThenRecovered.state, "closed");

const failureIssue = {
  number: 30,
  title: "Windows signing certificate check failed",
  body: "Old failure",
  state: "open",
};
const recoveredCheck = await runFailureNotification({
  issues: [failureIssue],
  outcome: "success",
});
assert.deepEqual(recoveredCheck.updates, [
  { issue_number: 30, state: "closed" },
]);
assert.equal(failureIssue.state, "closed");

const unresolvedFailureWhileUnconfigured = {
  number: 32,
  title: "Windows signing certificate check failed",
  body: "Earlier certificate-check failure",
  state: "open",
};
const skippedUnconfiguredCheck = await runFailureNotification({
  issues: [unresolvedFailureWhileUnconfigured],
  outcome: "success",
  configured: false,
  hasCertificate: false,
});
assert.deepEqual(
  skippedUnconfiguredCheck.updates,
  [],
  "A check without signing configuration must not close an earlier failure alert.",
);
assert.deepEqual(
  skippedUnconfiguredCheck.created,
  [],
  "A check without signing configuration must not create a certificate-failure alert.",
);
assert.equal(
  unresolvedFailureWhileUnconfigured.state,
  "open",
  "An earlier certificate-failure alert must remain open while signing is unconfigured.",
);

const multipleFailureAlerts = [
  {
    number: 33,
    title: "Windows signing certificate check failed",
    body: "First earlier failure",
    state: "open",
  },
  {
    number: 34,
    title: "Windows signing certificate check failed",
    body: "Second earlier failure",
    state: "open",
  },
  {
    number: 35,
    title: "Windows signing certificate check failed",
    body: "Pull request body",
    state: "open",
    pull_request: {
      url: "https://api.github.com/repos/test-owner/test-repo/pulls/35",
    },
  },
  {
    number: 36,
    title: "Unrelated issue",
    body: "Unrelated issue body",
    state: "open",
  },
];
const recoveredMultipleFailures = await runFailureNotification({
  issues: multipleFailureAlerts,
  outcome: "success",
});
assert.deepEqual(
  recoveredMultipleFailures.updates,
  [
    { issue_number: 33, state: "closed" },
    { issue_number: 34, state: "closed" },
  ],
  "A successful check must close every matching issue alert and ignore pull requests.",
);
assert.deepEqual(
  recoveredMultipleFailures.created,
  [],
  "A successful check must not create a certificate-failure alert.",
);
assert.deepEqual(
  multipleFailureAlerts.map(({ number, state }) => ({ number, state })),
  [
    { number: 33, state: "closed" },
    { number: 34, state: "closed" },
    { number: 35, state: "open" },
    { number: 36, state: "open" },
  ],
  "Recovery must leave unrelated issues and pull requests unchanged while closing every matching issue.",
);

const recurringFailedCheck = await runFailureNotification({
  issues: [failureIssue],
  outcome: "failure",
});
assert.equal(recurringFailedCheck.created.length, 0);
assert.deepEqual(
  recurringFailedCheck.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: failureIssue.number, state: "open" }],
);
assert.equal(failureIssue.state, "open");
assert.match(failureIssue.body, /actions\/runs\/failure-123/);
assertAlertBodyExcludesSecrets(failureIssue.body);

const closedFailureAlert = {
  number: 37,
  title: "Windows signing certificate check failed",
  body: "Previously resolved failure",
  state: "closed",
};
const reopenedFailureCheck = await runFailureNotification({
  issues: [closedFailureAlert],
  outcome: "failure",
});
assert.deepEqual(
  reopenedFailureCheck.created,
  [],
  "A recurring failure must reopen the existing alert instead of creating a duplicate.",
);
assert.deepEqual(
  reopenedFailureCheck.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: closedFailureAlert.number, state: "open" }],
  "A failed configured check must reopen the previously closed failure alert.",
);
assert.equal(closedFailureAlert.state, "open");
assert.match(closedFailureAlert.body, /actions\/runs\/failure-123/);
assertAlertBodyExcludesSecrets(closedFailureAlert.body);
assert.equal(
  [closedFailureAlert].filter(
    (issue) =>
      !issue.pull_request &&
      issue.title === "Windows signing certificate check failed" &&
      issue.state === "open",
  ).length,
  1,
  "Reopening a failure alert must leave exactly one open matching issue.",
);

const closedUntrustedChainAlert = {
  number: 39,
  title: "Windows signing certificate check failed",
  body: "Resolved previously; stale run https://github.com/test-owner/test-repo/actions/runs/old-run",
  state: "closed",
};
const reopenedUntrustedChainFailure = await runFailureNotification({
  issues: [closedUntrustedChainAlert],
  failureReason: "untrusted-certificate-chain",
  runId: "untrusted-chain-reopened-456",
});
assert.deepEqual(
  reopenedUntrustedChainFailure.created,
  [],
  "An untrusted-chain failure must reopen the existing alert instead of creating a duplicate.",
);
assert.deepEqual(
  reopenedUntrustedChainFailure.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: closedUntrustedChainAlert.number, state: "open" }],
  "An untrusted-chain failure must reopen the previously closed alert.",
);
assert.equal(closedUntrustedChainAlert.state, "open");
assert.match(
  closedUntrustedChainAlert.body,
  /The certificate chain is not trusted\. Use a publisher certificate from a trusted code-signing authority and include every required intermediate certificate in the PFX\. The root certificate must be trusted separately; adding it to the PFX does not establish trust\./,
  "The reopened untrusted-chain alert must contain trusted-authority remediation.",
);
assert.match(
  closedUntrustedChainAlert.body,
  /\[View the failed scheduled signing check\]\(https:\/\/github\.com\/test-owner\/test-repo\/actions\/runs\/untrusted-chain-reopened-456\)/,
  "The reopened alert must link to the latest scheduled run.",
);
assert.doesNotMatch(
  closedUntrustedChainAlert.body,
  /old-run/,
  "The reopened alert must replace its stale run details.",
);
assertAlertBodyExcludesSecrets(closedUntrustedChainAlert.body);

const invalidExpiry = await runFailureNotification({
  failureReason: "invalid-expiry",
  expiresAt: "not-a-date",
});
assert.equal(invalidExpiry.created.length, 1);
assert.match(invalidExpiry.created[0].body, /valid certificate expiry date/);

const laterPageFailureAlert = {
  number: 80,
  title: "Windows signing certificate check failed",
  body: "Old failure",
  state: "open",
};
const unrelatedPage = Array.from({ length: 100 }, (_, index) => ({
  number: index + 100,
  title: `Unrelated issue ${index + 1}`,
  state: "closed",
}));
const laterPageRecovery = await runFailureNotification({
  issuePages: [unrelatedPage, [laterPageFailureAlert]],
  outcome: "success",
});
assert.deepEqual(laterPageRecovery.updates, [
  { issue_number: 80, state: "closed" },
]);

const laterPageClosedFailureAlert = {
  number: 81,
  title: "Windows signing certificate check failed",
  body: "Previously resolved failure on a later page",
  state: "closed",
};
const laterPageRecurringFailure = await runFailureNotification({
  issuePages: [unrelatedPage, [laterPageClosedFailureAlert]],
  outcome: "failure",
});
assert.deepEqual(
  laterPageRecurringFailure.created,
  [],
  "A matching failure alert on a later page must not be duplicated.",
);
assert.deepEqual(
  laterPageRecurringFailure.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: laterPageClosedFailureAlert.number, state: "open" }],
  "A failed check must find and reopen a matching alert beyond the first issue page.",
);
assert.equal(laterPageClosedFailureAlert.state, "open");
assert.match(laterPageClosedFailureAlert.body, /actions\/runs\/failure-123/);
assertAlertBodyExcludesSecrets(laterPageClosedFailureAlert.body);

console.log("Passed Windows signing configuration alert checks.");
