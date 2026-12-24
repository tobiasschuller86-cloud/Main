import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const workflow = await readFile(
  new URL("../.github/workflows/windows-installer.yml", import.meta.url),
  "utf8",
);
const certificateRenewalGuidance = await readFile(
  new URL("../docs/windows-signing-certificate-renewal.md", import.meta.url),
  "utf8",
);
assert.match(
  certificateRenewalGuidance,
  /Settings → Secrets and variables →\s+Actions/,
  "The certificate replacement guidance must identify where signing secrets are configured.",
);
assert.match(
  certificateRenewalGuidance,
  /WINDOWS_CERTIFICATE_BASE64[\s\S]*WINDOWS_CERTIFICATE_PASSWORD/,
  "The certificate replacement guidance must name both signing secrets.",
);
assert.match(
  certificateRenewalGuidance,
  /valid through YYYY-MM-DD UTC/,
  "The certificate replacement guidance must explain how to confirm the new expiry date.",
);
assert.match(
  certificateRenewalGuidance,
  /Never paste the PFX[\s\S]*workflow log/,
  "The certificate replacement guidance must prohibit exposing certificate contents or credentials.",
);
assert.match(
  workflow,
  /Windows signing certificate is valid through \$expiryDate UTC/,
  "The scheduled check must report the validated expiry date for replacement verification.",
);
const workflowLines = workflow.split(/\r?\n/);
const renewalStep = workflowLines.findIndex(
  (line) => line.trim() === "- name: Notify maintainers about certificate renewal",
);
assert.notEqual(renewalStep, -1, "The certificate renewal notification step was not found.");
const nextRenewalStep = workflowLines.findIndex(
  (line, index) => index > renewalStep && /^      - /.test(line),
);
assert.ok(
  workflowLines.slice(renewalStep, nextRenewalStep).some((line) =>
    line.includes("WINDOWS_SIGNING_MAINTAINERS: ${{ vars.WINDOWS_SIGNING_MAINTAINERS }}"),
  ),
  "The certificate renewal notification must receive the configured maintainer variable.",
);
assert.match(
  workflowLines.slice(renewalStep, renewalStep + 3).join("\n"),
  /signing-configured == 'false'/,
  "A successfully detected missing configuration must retire stale renewal reminders.",
);
assert.match(
  workflowLines.slice(renewalStep, renewalStep + 3).join("\n"),
  /expiry-data-valid == 'true'/,
  "Renewal reminders must not use missing or invalid expiry data.",
);

const scriptLine = workflowLines.findIndex(
  (line, index) => index > renewalStep && /^ {10}script: \|$/.test(line),
);
assert.notEqual(scriptLine, -1, "The certificate renewal notification script was not found.");

const scriptLines = [];
for (let index = scriptLine + 1; index < workflowLines.length; index += 1) {
  if (/^      - /.test(workflowLines[index])) break;
  scriptLines.push(workflowLines[index].replace(/^ {12}/, ""));
}
const renewalScript = scriptLines.join("\n").trimEnd();
assert.ok(renewalScript.length > 0, "The certificate renewal notification script is empty.");

const expiryStep = workflowLines.findIndex(
  (line) =>
    line.trim() ===
    "- name: Notify maintainers when the Windows signing certificate has expired",
);
assert.notEqual(expiryStep, -1, "The certificate expiration notification step was not found.");
const certificateCheckJob = workflowLines.findIndex(
  (line) => line.trim() === "scheduled-certificate-expiry-check:",
);
assert.notEqual(certificateCheckJob, -1, "The scheduled certificate check job was not found.");
assert.match(
  workflowLines.slice(certificateCheckJob, certificateCheckJob + 7).join("\n"),
  /group: windows-certificate-expiry-check[\s\S]*cancel-in-progress: false/,
  "Scheduled certificate checks must not update the expiration alert concurrently.",
);
const nextExpiryStep = workflowLines.findIndex(
  (line, index) => index > expiryStep && /^      - /.test(line),
);
assert.ok(
  workflowLines.slice(expiryStep, nextExpiryStep).some((line) =>
    line.includes("WINDOWS_SIGNING_MAINTAINERS: ${{ vars.WINDOWS_SIGNING_MAINTAINERS }}"),
  ),
  "The certificate expiration notification must receive the configured maintainer variable.",
);
assert.match(
  workflowLines.slice(expiryStep, expiryStep + 3).join("\n"),
  /if: success\(\) &&/,
  "The expiration notification must be skipped when certificate validation fails.",
);
const expiryScriptLine = workflowLines.findIndex(
  (line, index) => index > expiryStep && /^ {10}script: \|$/.test(line),
);
assert.notEqual(expiryScriptLine, -1, "The certificate expiration notification script was not found.");
const expiryScriptLines = [];
for (let index = expiryScriptLine + 1; index < workflowLines.length; index += 1) {
  if (/^      - /.test(workflowLines[index]) || /^  [A-Za-z0-9_-]+:/.test(workflowLines[index])) break;
  expiryScriptLines.push(workflowLines[index].replace(/^ {12}/, ""));
}
const expiryScript = expiryScriptLines.join("\n").trimEnd();
assert.ok(expiryScript.length > 0, "The certificate expiration notification script is empty.");

const certificateSentinel = "REMINDER_TEST_CERTIFICATE_SENTINEL";
const passwordSentinel = "REMINDER_TEST_PASSWORD_SENTINEL";
const certificateExpiryDate = "2035-02-20";

async function runRenewalCheck({
  issues = [],
  issuePages = [issues],
  expiresAt,
  renewalNeeded,
  configured = true,
  expired = false,
  maintainers = "",
}) {
  const updates = [];
  const created = [];
  const messages = [];
  const warnings = [];
  const pageRequests = [];
  const allIssues = issuePages.flat();
  const context = {
    context: { repo: { owner: "test-owner", repo: "test-repo" } },
    process: {
      env: {
        WINDOWS_SIGNING_EXPIRES_AT: expiresAt,
        WINDOWS_SIGNING_CONFIGURED: String(configured),
        WINDOWS_SIGNING_RENEWAL_NEEDED: String(renewalNeeded),
        WINDOWS_SIGNING_CERTIFICATE_EXPIRED: String(expired),
        WINDOWS_SIGNING_MAINTAINERS: maintainers,
        WINDOWS_CERTIFICATE_BASE64: certificateSentinel,
        WINDOWS_CERTIFICATE_PASSWORD: passwordSentinel,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_RUN_ID: "123",
      },
    },
    github: {
      paginate: async (listIssues, options) => {
        const perPage = options.per_page ?? 100;
        const allPages = [];
        for (let page = 1; ; page += 1) {
          pageRequests.push(page);
          const pageIssues = await listIssues({ ...options, page });
          allPages.push(...pageIssues);
          if (pageIssues.length < perPage) break;
        }
        return allPages;
      },
      rest: {
        issues: {
          listForRepo: async ({ page = 1 }) => issuePages[page - 1] ?? [],
          update: async ({ issue_number, state, body }) => {
            updates.push({
              issue_number,
              ...(body === undefined ? {} : { body }),
              ...(state === undefined ? {} : { state }),
            });
            const issue = allIssues.find((candidate) => candidate.number === issue_number);
            if (state !== undefined) issue.state = state;
            if (body !== undefined) issue.body = body;
          },
          create: async (issue) => {
            created.push(issue);
          },
        },
      },
    },
    core: {
      info: (message) => messages.push(message),
      warning: (message) => warnings.push(message),
    },
  };

  await vm.runInNewContext(`(async () => {\n${renewalScript}\n})()`, context);
  const reminderBodies = [
    ...created.map(({ body }) => body),
    ...updates.map(({ body }) => body),
  ].filter((body) => typeof body === "string");
  for (const body of reminderBodies) {
    assert.ok(
      !body.includes(certificateSentinel),
      "A renewal reminder body must not contain the certificate value.",
    );
    assert.ok(
      !body.includes(passwordSentinel),
      "A renewal reminder body must not contain the certificate password.",
    );
  }
  return { updates, created, messages, warnings, pageRequests };
}

for (const invalidExpiry of [undefined, "", "not-a-date", "2035-02-31"]) {
  const existingReminder = {
    number: 9,
    title: "Windows signing certificate renewal: 2035-02-14 UTC",
    state: "open",
    pull_request: undefined,
  };
  const invalidExpiryCheck = await runRenewalCheck({
    issues: [existingReminder],
    expiresAt: invalidExpiry,
    renewalNeeded: true,
  });
  assert.equal(
    invalidExpiryCheck.created.length,
    0,
    `A renewal issue was created with invalid expiry data: ${invalidExpiry}`,
  );
  assert.deepEqual(
    invalidExpiryCheck.updates,
    [],
    "An invalid expiry date must not change existing renewal reminders.",
  );
  assert.equal(invalidExpiryCheck.warnings.length, 1);
}

const staleOpenReminder = {
  number: 10,
  title: "Windows signing certificate renewal: 2035-02-14 UTC",
  state: "open",
  pull_request: undefined,
};
const closedHistoricalReminderWhenNotNeeded = {
  number: 11,
  title: "Windows signing certificate renewal: 2035-02-12 UTC",
  body: "Historical reminder details must remain unchanged",
  state: "closed",
  pull_request: undefined,
};
const noLongerNeeded = await runRenewalCheck({
  issues: [staleOpenReminder, closedHistoricalReminderWhenNotNeeded],
  expiresAt: "2035-03-01",
  renewalNeeded: false,
});
assert.deepEqual(noLongerNeeded.updates, [{ issue_number: 10, state: "closed" }]);
assert.equal(noLongerNeeded.created.length, 0);
assert.equal(staleOpenReminder.state, "closed");
assert.equal(closedHistoricalReminderWhenNotNeeded.state, "closed");
assert.equal(
  closedHistoricalReminderWhenNotNeeded.body,
  "Historical reminder details must remain unchanged",
);
assert.ok(
  !noLongerNeeded.updates.some(
    ({ issue_number }) => issue_number === closedHistoricalReminderWhenNotNeeded.number,
  ),
  "A closed reminder for an older expiry date must remain untouched when renewal is no longer needed.",
);

const missingConfigurationReminder = {
  number: 15,
  title: "Windows signing certificate renewal: 2035-02-14 UTC",
  state: "open",
  pull_request: undefined,
};
const missingConfiguration = await runRenewalCheck({
  issues: [missingConfigurationReminder],
  expiresAt: undefined,
  renewalNeeded: false,
  configured: false,
});
assert.deepEqual(missingConfiguration.updates, [
  { issue_number: 15, state: "closed" },
]);

const outdatedOpenReminder = {
  number: 20,
  title: "Windows signing certificate renewal: 2035-02-14 UTC",
  state: "open",
  pull_request: undefined,
};
const renewed = await runRenewalCheck({
  issues: [outdatedOpenReminder],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
});
assert.deepEqual(renewed.updates, [{ issue_number: 20, state: "closed" }]);
assert.equal(outdatedOpenReminder.state, "closed");
assert.equal(renewed.created.length, 1);
assert.equal(typeof renewed.created[0].body, "string");
assert.equal(
  renewed.created[0].title,
  "Windows signing certificate renewal: 2035-02-20 UTC",
);

const currentOpenReminder = {
  number: 30,
  title: "Windows signing certificate renewal: 2035-02-20 UTC",
  state: "open",
  pull_request: undefined,
};
const firstIssuePage = Array.from({ length: 100 }, (_, index) => ({
  number: index + 100,
  title: `Unrelated issue ${index + 1}`,
  state: "closed",
  pull_request: undefined,
}));
const matchingReminderExists = await runRenewalCheck({
  issuePages: [firstIssuePage, [currentOpenReminder]],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
});
assert.equal(matchingReminderExists.created.length, 0);
assert.equal(matchingReminderExists.updates.length, 1);
assert.equal(matchingReminderExists.updates[0].issue_number, currentOpenReminder.number);
assert.equal(typeof matchingReminderExists.updates[0].body, "string");
assert.match(matchingReminderExists.updates[0].body, /actions\/runs\/123/);
assert.deepEqual(
  matchingReminderExists.pageRequests,
  [1, 2],
  "The matching reminder on the second issue page must be found.",
);

const maintainerChangeReminder = {
  number: 38,
  title: "Windows signing certificate renewal: 2035-02-20 UTC",
  body: "@previous-maintainers The configured Windows publisher certificate expires soon.",
  state: "open",
  pull_request: undefined,
};
const maintainerChangeRefreshed = await runRenewalCheck({
  issues: [maintainerChangeReminder],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
  maintainers: "@current-maintainers",
});
assert.equal(maintainerChangeRefreshed.created.length, 0);
assert.equal(maintainerChangeRefreshed.updates.length, 1);
assert.equal(
  maintainerChangeRefreshed.updates[0].issue_number,
  maintainerChangeReminder.number,
);
assert.match(
  maintainerChangeRefreshed.updates[0].body,
  /^@current-maintainers\b/,
  "An existing reminder must use the currently configured maintainer.",
);
assert.doesNotMatch(
  maintainerChangeRefreshed.updates[0].body,
  /@previous-maintainers/,
  "An existing reminder must not retain an outdated maintainer mention.",
);
assert.equal(maintainerChangeReminder.body, maintainerChangeRefreshed.updates[0].body);

const duplicateCurrentReminder = {
  number: 37,
  title: "Windows signing certificate renewal: 2035-02-20 UTC",
  state: "open",
  pull_request: undefined,
};
const firstIssuePageWithCurrentReminder = [
  ...firstIssuePage.slice(0, 99),
  currentOpenReminder,
];
const duplicateCurrentRemindersClosed = await runRenewalCheck({
  issuePages: [firstIssuePageWithCurrentReminder, [duplicateCurrentReminder]],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
});
assert.equal(
  duplicateCurrentRemindersClosed.created.length,
  0,
  "Duplicate reminders for the current expiry must not create a new issue.",
);
assert.equal(
  duplicateCurrentRemindersClosed.updates.length,
  2,
  "One current reminder must be updated and every other open match closed.",
);
assert.deepEqual(
  duplicateCurrentRemindersClosed.updates[0],
  { issue_number: duplicateCurrentReminder.number, state: "closed" },
  "The duplicate current reminder on the second page must be closed.",
);
assert.equal(
  duplicateCurrentRemindersClosed.updates[1].issue_number,
  currentOpenReminder.number,
  "One open current reminder must be retained and updated.",
);
assert.equal(typeof duplicateCurrentRemindersClosed.updates[1].body, "string");
assert.match(
  duplicateCurrentRemindersClosed.updates[1].body,
  /actions\/runs\/123/,
);
assert.equal(currentOpenReminder.state, "open");
assert.equal(duplicateCurrentReminder.state, "closed");
assert.deepEqual(
  duplicateCurrentRemindersClosed.pageRequests,
  [1, 2],
  "Duplicate current reminders must be found across issue pages.",
);

const matchingRenewalPullRequest = {
  number: 32,
  title: "Windows signing certificate renewal: 2035-02-20 UTC",
  state: "open",
  pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/32" },
};
const pullRequestDoesNotSuppressReminderCreation = await runRenewalCheck({
  issues: [matchingRenewalPullRequest],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
});
assert.equal(
  pullRequestDoesNotSuppressReminderCreation.created.length,
  1,
  "A matching pull request must not suppress creation of the renewal issue.",
);
assert.equal(
  pullRequestDoesNotSuppressReminderCreation.created[0].title,
  matchingRenewalPullRequest.title,
);
assert.deepEqual(
  pullRequestDoesNotSuppressReminderCreation.updates,
  [],
  "A matching pull request must not be updated as a renewal issue.",
);

const matchingRealIssueBesidePullRequest = {
  number: 33,
  title: matchingRenewalPullRequest.title,
  state: "open",
  pull_request: undefined,
};
const pullRequestDoesNotHideRealReminder = await runRenewalCheck({
  issues: [matchingRenewalPullRequest, matchingRealIssueBesidePullRequest],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
});
assert.equal(pullRequestDoesNotHideRealReminder.created.length, 0);
assert.equal(pullRequestDoesNotHideRealReminder.updates.length, 1);
assert.equal(
  pullRequestDoesNotHideRealReminder.updates[0].issue_number,
  matchingRealIssueBesidePullRequest.number,
  "The real renewal issue must be updated instead of the matching pull request.",
);
assert.equal(typeof pullRequestDoesNotHideRealReminder.updates[0].body, "string");

const outdatedReminderOnFirstPage = {
  number: 31,
  title: "Windows signing certificate renewal: 2035-02-14 UTC",
  state: "open",
  pull_request: undefined,
};
const outdatedReminderOnSecondPage = {
  number: 34,
  title: "Windows signing certificate renewal: 2035-02-16 UTC",
  state: "open",
  pull_request: undefined,
};
const closedHistoricalReminder = {
  number: 36,
  title: "Windows signing certificate renewal: 2035-02-12 UTC",
  state: "closed",
  pull_request: undefined,
};
const outdatedRenewalPullRequest = {
  number: 35,
  title: "Windows signing certificate renewal: 2035-02-18 UTC",
  body: "Pull request body must stay unchanged",
  state: "open",
  pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/35" },
};
const firstIssuePageWithStaleReminder = [
  ...firstIssuePage.slice(0, 98),
  outdatedReminderOnFirstPage,
  closedHistoricalReminder,
  outdatedRenewalPullRequest,
];
const multipleOutdatedRemindersClosed = await runRenewalCheck({
  issuePages: [firstIssuePageWithStaleReminder, [outdatedReminderOnSecondPage]],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
});
assert.deepEqual(
  multipleOutdatedRemindersClosed.updates,
  [
    { issue_number: 31, state: "closed" },
    { issue_number: 34, state: "closed" },
  ],
  "Every outdated renewal reminder across issue pages must be closed.",
);
assert.equal(outdatedReminderOnFirstPage.state, "closed");
assert.equal(outdatedReminderOnSecondPage.state, "closed");
assert.equal(closedHistoricalReminder.state, "closed");
assert.ok(
  !multipleOutdatedRemindersClosed.updates.some(
    ({ issue_number }) => issue_number === closedHistoricalReminder.number,
  ),
  "A closed reminder for an older expiry date must remain untouched.",
);
assert.deepEqual(
  multipleOutdatedRemindersClosed.created.map(({ title }) => title),
  ["Windows signing certificate renewal: 2035-02-20 UTC"],
  "Only the reminder for the new expiry date must be created.",
);
assert.deepEqual(
  multipleOutdatedRemindersClosed.pageRequests,
  [1, 2],
  "Outdated reminders must be searched across issue pages.",
);
assert.equal(outdatedRenewalPullRequest.state, "open");
assert.equal(outdatedRenewalPullRequest.body, "Pull request body must stay unchanged");

const closedMatchingReminder = {
  number: 40,
  title: "Windows signing certificate renewal: 2035-02-20 UTC",
  state: "closed",
  pull_request: undefined,
};
const matchingReminderReopened = await runRenewalCheck({
  issues: [closedMatchingReminder],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
});
assert.deepEqual(
  matchingReminderReopened.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: 40, state: "open" }],
  "A closed reminder for the current expiry date must be reopened.",
);
assert.match(matchingReminderReopened.updates[0].body, /actions\/runs\/123/);
assert.equal(typeof matchingReminderReopened.updates[0].body, "string");
assert.equal(matchingReminderReopened.created.length, 0);
assert.equal(closedMatchingReminder.state, "open");

const closedReminderBeforeOpenMatch = {
  number: 43,
  title: "Windows signing certificate renewal: 2035-02-20 UTC",
  body: "Closed history must remain unchanged",
  state: "closed",
  pull_request: undefined,
};
const openReminderAfterClosedMatch = {
  number: 44,
  title: closedReminderBeforeOpenMatch.title,
  body: "Open reminder details to refresh",
  state: "open",
  pull_request: undefined,
};
const openMatchingReminderPreferred = await runRenewalCheck({
  issues: [closedReminderBeforeOpenMatch, openReminderAfterClosedMatch],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
});
assert.deepEqual(
  openMatchingReminderPreferred.updates.map(({ issue_number }) => issue_number),
  [openReminderAfterClosedMatch.number],
  "An open current-expiry reminder must be updated instead of reopening closed history listed first.",
);
assert.equal(typeof openMatchingReminderPreferred.updates[0].body, "string");
assert.match(openMatchingReminderPreferred.updates[0].body, /actions\/runs\/123/);
assert.equal(openReminderAfterClosedMatch.state, "open");
assert.equal(
  closedReminderBeforeOpenMatch.state,
  "closed",
  "The closed current-expiry reminder must remain closed.",
);
assert.equal(
  closedReminderBeforeOpenMatch.body,
  "Closed history must remain unchanged",
  "The closed current-expiry reminder must not be modified.",
);
assert.equal(
  openMatchingReminderPreferred.created.length,
  0,
  "An existing open reminder must prevent creation of a new issue.",
);

const closedDuplicateReminder = {
  number: 41,
  title: "Windows signing certificate renewal: 2035-02-20 UTC",
  body: "Duplicate reminder details must remain unchanged",
  state: "closed",
  pull_request: undefined,
};
const closedMatchingDuplicate = {
  number: 42,
  title: closedDuplicateReminder.title,
  body: "Another duplicate reminder must remain unchanged",
  state: "closed",
  pull_request: undefined,
};
const firstIssuePageWithClosedReminder = [
  ...firstIssuePage.slice(0, 99),
  closedDuplicateReminder,
];
const onlyOneClosedDuplicateReopened = await runRenewalCheck({
  issuePages: [firstIssuePageWithClosedReminder, [closedMatchingDuplicate]],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
});
assert.deepEqual(
  onlyOneClosedDuplicateReopened.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: closedDuplicateReminder.number, state: "open" }],
  "Exactly one closed reminder for the current expiry must be reopened and updated.",
);
assert.equal(onlyOneClosedDuplicateReopened.updates.length, 1);
assert.equal(typeof onlyOneClosedDuplicateReopened.updates[0].body, "string");
assert.match(onlyOneClosedDuplicateReopened.updates[0].body, /actions\/runs\/123/);
assert.equal(closedDuplicateReminder.state, "open");
assert.equal(closedMatchingDuplicate.state, "closed");
assert.equal(
  closedMatchingDuplicate.body,
  "Another duplicate reminder must remain unchanged",
);
assert.equal(
  onlyOneClosedDuplicateReopened.created.length,
  0,
  "Closed duplicates for the current expiry must not cause a new issue.",
);
assert.deepEqual(
  onlyOneClosedDuplicateReopened.pageRequests,
  [1, 2],
  "Closed duplicate reminders must be searched across issue pages.",
);

async function runExpiryCheck({
  issues = [],
  issuePages = [issues],
  expiresAt,
  configured = true,
  expired = true,
  maintainers = "",
  failUpdateIssueNumbers = [],
  runId = "123",
}) {
  const created = [];
  const warnings = [];
  const updates = [];
  const allIssues = issuePages.flat();
  const pageRequests = [];
  const context = {
    context: { repo: { owner: "test-owner", repo: "test-repo" } },
    process: {
      env: {
        WINDOWS_SIGNING_CONFIGURED: String(configured),
        WINDOWS_SIGNING_CERTIFICATE_EXPIRED: String(expired),
        WINDOWS_SIGNING_EXPIRES_AT: expiresAt,
        WINDOWS_SIGNING_MAINTAINERS: maintainers,
        WINDOWS_CERTIFICATE_BASE64: certificateSentinel,
        WINDOWS_CERTIFICATE_PASSWORD: passwordSentinel,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_SHA: "test-commit-sha",
        GITHUB_RUN_ID: runId,
      },
    },
    github: {
      paginate: async (endpoint, parameters) => {
        const perPage = parameters.per_page ?? 100;
        const result = [];
        for (let page = 1; ; page += 1) {
          pageRequests.push(page);
          const pageIssues = await endpoint({ ...parameters, page });
          result.push(...pageIssues);
          if (pageIssues.length < perPage) return result;
        }
      },
      rest: {
        issues: {
          listForRepo: async ({ page = 1 }) => issuePages[page - 1] ?? [],
          update: async ({ issue_number, state, body }) => {
            updates.push({
              issue_number,
              ...(body === undefined ? {} : { body }),
              ...(state === undefined ? {} : { state }),
            });
            if (failUpdateIssueNumbers.includes(issue_number)) {
              throw new Error(`Simulated failure updating issue ${issue_number}.`);
            }
            const issue = allIssues.find((candidate) => candidate.number === issue_number);
            if (state !== undefined) issue.state = state;
            if (body !== undefined) issue.body = body;
          },
          create: async (issue) => created.push(issue),
        },
      },
    },
    core: { warning: (message) => warnings.push(message), info: () => {} },
  };

  let checkResult;
  try {
    await vm.runInNewContext(`(async () => {\n${expiryScript}\n})()`, context);
    checkResult = { status: "success" };
  } catch (error) {
    checkResult = { status: "failure", error: error.message };
  }
  for (const body of [
    ...created.map(({ body }) => body),
    ...updates.map(({ body }) => body),
  ].filter((body) => typeof body === "string")) {
    assert.ok(
      !body.includes(certificateSentinel),
      "An expiration alert body must not contain the certificate value.",
    );
    assert.ok(
      !body.includes(passwordSentinel),
      "An expiration alert body must not contain the certificate password.",
    );
  }
  return { created, warnings, updates, pageRequests, checkResult };
}

for (const [maintainers, expectedMention] of [
  ["@release-admin", "@release-admin"],
  ["  @release-admin  ", "@release-admin"],
  ["\u00a0@release-admin\u00a0", "@release-admin"],
  ["\u2003@release-admin\u2003", "@release-admin"],
  ["@release-team/cert-maintainers", "@release-team/cert-maintainers"],
  ["\t@release-team/cert-maintainers \t", "@release-team/cert-maintainers"],
  ["\u00a0@release-team/cert-maintainers\u00a0", "@release-team/cert-maintainers"],
  ["\u2003@release-team/cert-maintainers\u2003", "@release-team/cert-maintainers"],
  ["", "@test-owner"],
  [" \t  ", "@test-owner"],
]) {
  const renewalMention = await runRenewalCheck({
    expiresAt: "2035-02-20",
    renewalNeeded: true,
    maintainers,
  });
  assert.ok(
    renewalMention.created[0]?.body.startsWith(
      `${expectedMention} The configured Windows publisher certificate`,
    ),
    `The renewal reminder must mention ${expectedMention}.`,
  );

  const renewalReminderToRefresh = {
    number: 70,
    title: "Windows signing certificate renewal: 2035-02-20 UTC",
    body: "Old renewal details",
    state: "open",
  };
  const refreshedRenewalMention = await runRenewalCheck({
    issues: [renewalReminderToRefresh],
    expiresAt: "2035-02-20",
    renewalNeeded: true,
    maintainers,
  });
  assert.ok(
    refreshedRenewalMention.updates[0]?.body.startsWith(
      `${expectedMention} The configured Windows publisher certificate`,
    ),
    `A refreshed renewal reminder must use the trimmed mention ${expectedMention}.`,
  );

  const expiryMention = await runExpiryCheck({
    expiresAt: "2035-02-20",
    expired: true,
    maintainers,
  });
  assert.ok(
    expiryMention.created[0]?.body.startsWith(
      `${expectedMention} The configured Windows publisher certificate`,
    ),
    `The expiration alert must mention ${expectedMention}.`,
  );

  const expirationAlertToRefresh = {
    number: 71,
    title: "Windows signing certificate expired: 2035-02-20 UTC",
    body: "Old expiration details",
    state: "open",
  };
  const refreshedExpiryMention = await runExpiryCheck({
    issues: [expirationAlertToRefresh],
    expiresAt: "2035-02-20",
    expired: true,
    maintainers,
  });
  assert.ok(
    refreshedExpiryMention.updates[0]?.body.startsWith(
      `${expectedMention} The configured Windows publisher certificate`,
    ),
    `A refreshed expiration alert must use the trimmed mention ${expectedMention}.`,
  );
}

const malformedMaintainerValues = [
  "release-admin",
  "@release-admin extra text",
  "\n@release-admin",
  "@release-admin\n",
  "@release-admin\r\n",
  "@release-admin\n@unexpected-recipient",
  "\u2028@release-admin",
  "@release-team/cert-maintainers/extra",
  "@-invalid",
  "@release-admin!",
];
const expectedRenewalBody = [
  "@test-owner The configured Windows publisher certificate expires on **2035-02-20 UTC**.",
  "",
  "Please renew the certificate before the next Windows release.",
  "",
  "[View the scheduled certificate check](https://github.com/test-owner/test-repo/actions/runs/123)",
].join("\n");
const expectedExpirationBody = [
  "@test-owner The configured Windows publisher certificate expired on **2035-02-20 UTC**.",
  "",
  "Replace the signing certificate and confirm the new expiry date before the next Windows release.",
  "",
  "[Certificate replacement and verification steps](https://github.com/test-owner/test-repo/blob/test-commit-sha/docs/windows-signing-certificate-renewal.md)",
  "",
  "[View the scheduled certificate check](https://github.com/test-owner/test-repo/actions/runs/123)",
].join("\n");

for (const maintainers of malformedMaintainerValues) {
  const renewalCreated = await runRenewalCheck({
    expiresAt: "2035-02-20",
    renewalNeeded: true,
    maintainers,
  });
  assert.equal(
    renewalCreated.created[0]?.body,
    expectedRenewalBody,
    `A malformed maintainer value must fall back without adding renewal issue content: ${JSON.stringify(maintainers)}.`,
  );

  const renewalToRefresh = {
    number: 72,
    title: "Windows signing certificate renewal: 2035-02-20 UTC",
    body: "Old renewal details",
    state: "open",
  };
  const renewalRefreshed = await runRenewalCheck({
    issues: [renewalToRefresh],
    expiresAt: "2035-02-20",
    renewalNeeded: true,
    maintainers,
  });
  assert.equal(
    renewalRefreshed.updates[0]?.body,
    expectedRenewalBody,
    `A malformed maintainer value must not add content when refreshing a renewal issue: ${JSON.stringify(maintainers)}.`,
  );

  const expirationCreated = await runExpiryCheck({
    expiresAt: "2035-02-20",
    expired: true,
    maintainers,
  });
  assert.equal(
    expirationCreated.created[0]?.body,
    expectedExpirationBody,
    `A malformed maintainer value must fall back without adding expiration issue content: ${JSON.stringify(maintainers)}.`,
  );

  const expirationToRefresh = {
    number: 73,
    title: "Windows signing certificate expired: 2035-02-20 UTC",
    body: "Old expiration details",
    state: "open",
  };
  const expirationRefreshed = await runExpiryCheck({
    issues: [expirationToRefresh],
    expiresAt: "2035-02-20",
    expired: true,
    maintainers,
  });
  assert.equal(
    expirationRefreshed.updates[0]?.body,
    expectedExpirationBody,
    `A malformed maintainer value must not add content when refreshing an expiration issue: ${JSON.stringify(maintainers)}.`,
  );
}

const timezoneChild = process.env.WINDOWS_RENEWAL_TEST_TZ;
if (timezoneChild) {
  const timezoneExpectations = {
    "Pacific/Kiritimati": {
      offsetMinutes: -840,
      localMidnightUtcDate: "2035-02-19",
    },
    "Pacific/Honolulu": {
      offsetMinutes: 600,
      localMidnightUtcDate: "2035-02-20",
    },
  }[timezoneChild];
  assert.ok(timezoneExpectations, `Unexpected test timezone: ${timezoneChild}`);
  assert.equal(
    process.env.TZ,
    timezoneChild,
    `The child process did not start in ${timezoneChild}.`,
  );
  assert.equal(
    new Date(2035, 1, 20).getTimezoneOffset(),
    timezoneExpectations.offsetMinutes,
    `The test process did not start in ${timezoneChild}.`,
  );
  assert.equal(
    new Date(2035, 1, 20).toISOString().slice(0, 10),
    timezoneExpectations.localMidnightUtcDate,
    `The test process did not start in ${timezoneChild}.`,
  );

  const timezone = timezoneChild;
  const timezoneRenewal = await runRenewalCheck({
    expiresAt: certificateExpiryDate,
    renewalNeeded: true,
  });
  const expectedRenewalTitle =
    `Windows signing certificate renewal: ${certificateExpiryDate} UTC`;
  assert.equal(
    timezoneRenewal.created[0]?.title,
    expectedRenewalTitle,
    `The renewal reminder title shifted under ${timezone}.`,
  );
  assert.match(
    timezoneRenewal.created[0]?.body ?? "",
    new RegExp(`expires on \\*\\*${certificateExpiryDate} UTC\\*\\*`),
    `The renewal guidance shifted under ${timezone}.`,
  );

  const timezoneExpiry = await runExpiryCheck({
    expiresAt: certificateExpiryDate,
    expired: true,
  });
  assert.equal(
    timezoneExpiry.created[0]?.title,
    `Windows signing certificate expired: ${certificateExpiryDate} UTC`,
    `The expiry alert title shifted under ${timezone}.`,
  );
  assert.match(
    timezoneExpiry.created[0]?.body ?? "",
    new RegExp(`expired on \\*\\*${certificateExpiryDate} UTC\\*\\*`),
    `The expiry alert guidance shifted under ${timezone}.`,
  );

  const invalidRenewalExpiry = await runRenewalCheck({
    expiresAt: "2035-02-31",
    renewalNeeded: true,
  });
  assert.equal(invalidRenewalExpiry.created.length, 0);
  assert.equal(invalidRenewalExpiry.warnings.length, 1);

  const invalidExpirationExpiry = await runExpiryCheck({
    expiresAt: "2035-02-31",
    expired: true,
  });
  assert.equal(invalidExpirationExpiry.created.length, 0);
  assert.equal(invalidExpirationExpiry.warnings.length, 1);
} else {
  for (const timezone of ["Pacific/Kiritimati", "Pacific/Honolulu"]) {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url)],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TZ: timezone,
          WINDOWS_RENEWAL_TEST_TZ: timezone,
        },
      },
    );
    assert.equal(
      result.status,
      0,
      `Certificate reminder tests failed under ${timezone}:\n${result.stdout}\n${result.stderr}`,
    );
  }
}

for (const missingExpiry of [undefined, ""]) {
  const missingExpiryCheck = await runExpiryCheck({
    issues: [],
    expiresAt: missingExpiry,
  });
  assert.equal(
    missingExpiryCheck.created.length,
    0,
    "An expiration issue was created without an expiry date.",
  );
  assert.equal(missingExpiryCheck.warnings.length, 1);
}

for (const malformedExpiry of ["not-a-date", "2035-02-31"]) {
  const malformedExpiryCheck = await runExpiryCheck({
    issues: [],
    expiresAt: malformedExpiry,
  });
  assert.equal(
    malformedExpiryCheck.created.length,
    0,
    "An expiration issue was created with a malformed expiry date.",
  );

  const existingExpirationAlert = {
    number: 48,
    title: "Windows signing certificate expired: 2035-02-20 UTC",
    body: "Existing expiration alert details",
    state: "open",
    pull_request: undefined,
  };
  const existingExpirationAlertBeforeCheck = structuredClone(existingExpirationAlert);
  const malformedExpiryWithExistingAlert = await runExpiryCheck({
    issues: [existingExpirationAlert],
    expiresAt: malformedExpiry,
  });
  assert.deepEqual(
    malformedExpiryWithExistingAlert.updates,
    [],
    "Malformed expiry data must not update an existing expiration alert.",
  );
  assert.equal(
    malformedExpiryWithExistingAlert.created.length,
    0,
    "Malformed expiry data must not create another expiration alert.",
  );
  assert.deepEqual(
    existingExpirationAlert,
    existingExpirationAlertBeforeCheck,
    "An existing open expiration alert must remain unchanged when expiry data is malformed.",
  );
}

const openExpirationWhenUnconfigured = {
  number: 48,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Active expiration alert",
  state: "open",
  pull_request: undefined,
};
const closedHistoricalExpirationWhenUnconfigured = {
  number: 49,
  title: "Windows signing certificate expired: 2035-02-14 UTC",
  body: "Historical expiration alert",
  state: "closed",
  pull_request: undefined,
};
const unconfiguredExpiration = await runExpiryCheck({
  issues: [
    openExpirationWhenUnconfigured,
    closedHistoricalExpirationWhenUnconfigured,
  ],
  configured: false,
  expiresAt: undefined,
  expired: false,
});
assert.deepEqual(unconfiguredExpiration.updates, [
  { issue_number: openExpirationWhenUnconfigured.number, state: "closed" },
]);
assert.equal(openExpirationWhenUnconfigured.state, "closed");
assert.equal(closedHistoricalExpirationWhenUnconfigured.state, "closed");
assert.equal(
  closedHistoricalExpirationWhenUnconfigured.body,
  "Historical expiration alert",
  "A closed historical expiration alert must remain unchanged.",
);
assert.equal(
  unconfiguredExpiration.created.length,
  0,
  "An unconfigured signing certificate must not create an expiration alert.",
);

const expiredReminder = {
  number: 50,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Old expiration details",
  state: "closed",
};
const repeatedExpiration = await runExpiryCheck({
  issues: [expiredReminder],
  expiresAt: "2035-02-20",
});
assert.equal(repeatedExpiration.created.length, 0);
assert.equal(repeatedExpiration.updates.length, 1);
assert.equal(repeatedExpiration.updates[0].state, "open");
assert.match(repeatedExpiration.updates[0].body, /actions\/runs\/123/);
assert.equal(expiredReminder.state, "open");

const expirationMaintainerChangeAlert = {
  number: 55,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "@previous-maintainers The configured Windows publisher certificate expired.",
  state: "open",
  pull_request: undefined,
};
const expirationMaintainerChangeRefreshed = await runExpiryCheck({
  issues: [expirationMaintainerChangeAlert],
  expiresAt: "2035-02-20",
  maintainers: "@current-maintainers",
});
assert.equal(expirationMaintainerChangeRefreshed.created.length, 0);
assert.equal(expirationMaintainerChangeRefreshed.updates.length, 1);
assert.equal(
  expirationMaintainerChangeRefreshed.updates[0].issue_number,
  expirationMaintainerChangeAlert.number,
);
assert.match(
  expirationMaintainerChangeRefreshed.updates[0].body,
  /^@current-maintainers\b/,
  "An existing expiration alert must use the currently configured maintainer.",
);
assert.doesNotMatch(
  expirationMaintainerChangeRefreshed.updates[0].body,
  /@previous-maintainers/,
  "An existing expiration alert must not retain an outdated maintainer mention.",
);
assert.equal(
  expirationMaintainerChangeAlert.body,
  expirationMaintainerChangeRefreshed.updates[0].body,
);

const expirationAlertPullRequest = {
  number: 58,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Pull request details must remain unchanged",
  state: "open",
  pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/58" },
};
const expirationAlertPullRequestBeforeCheck = structuredClone(expirationAlertPullRequest);
const expirationAlertCreatedAlongsidePullRequest = await runExpiryCheck({
  issues: [expirationAlertPullRequest],
  expiresAt: "2035-02-20",
});
assert.deepEqual(
  expirationAlertCreatedAlongsidePullRequest.created.map(({ title }) => title),
  ["Windows signing certificate expired: 2035-02-20 UTC"],
  "A pull request with the expiration title must not suppress creation of the expiration issue.",
);
assert.deepEqual(
  expirationAlertCreatedAlongsidePullRequest.updates,
  [],
  "A pull request with the expiration title must not be updated.",
);
assert.deepEqual(
  expirationAlertPullRequest,
  expirationAlertPullRequestBeforeCheck,
  "The matching pull request must remain unchanged when an expiration issue is created.",
);

const expirationIssueBesidePullRequest = {
  number: 59,
  title: expirationAlertPullRequest.title,
  body: "Old expiration details",
  state: "open",
  pull_request: undefined,
};
const expirationAlertRefreshedBesidePullRequest = await runExpiryCheck({
  issues: [expirationAlertPullRequest, expirationIssueBesidePullRequest],
  expiresAt: "2035-02-20",
});
assert.equal(
  expirationAlertRefreshedBesidePullRequest.created.length,
  0,
  "An existing expiration issue must prevent a duplicate when a matching pull request exists.",
);
assert.deepEqual(
  expirationAlertRefreshedBesidePullRequest.updates.map(({ issue_number }) => issue_number),
  [expirationIssueBesidePullRequest.number],
  "The expiration issue must be refreshed instead of the matching pull request.",
);
assert.deepEqual(
  expirationAlertPullRequest,
  expirationAlertPullRequestBeforeCheck,
  "The matching pull request must remain unchanged when an expiration issue is refreshed.",
);
assert.deepEqual(
  expirationIssueBesidePullRequest,
  {
    ...expirationIssueBesidePullRequest,
    body: expirationAlertRefreshedBesidePullRequest.updates[0].body,
  },
  "The real expiration issue must be refreshed with the current alert details.",
);

const currentExpirationAlertWithDuplicate = {
  number: 56,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Outdated current expiration details",
  state: "open",
  pull_request: undefined,
};
const duplicateCurrentExpirationAlert = {
  number: 57,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Duplicate expiration details",
  state: "open",
  pull_request: undefined,
};
const duplicateExpirationAlertRefreshed = await runExpiryCheck({
  issues: [currentExpirationAlertWithDuplicate, duplicateCurrentExpirationAlert],
  expiresAt: "2035-02-20",
  maintainers: "@current-maintainers",
});
assert.equal(
  duplicateExpirationAlertRefreshed.created.length,
  0,
  "Duplicate current expiration alerts must not cause a new issue.",
);
assert.equal(
  duplicateExpirationAlertRefreshed.updates.length,
  2,
  "One current expiration alert must be refreshed and its duplicate closed.",
);
assert.deepEqual(
  duplicateExpirationAlertRefreshed.updates[0],
  { issue_number: duplicateCurrentExpirationAlert.number, state: "closed" },
  "The duplicate current expiration alert must be closed.",
);
assert.equal(
  duplicateExpirationAlertRefreshed.updates[1].issue_number,
  currentExpirationAlertWithDuplicate.number,
  "The existing current expiration alert must be selected for refresh.",
);
assert.match(
  duplicateExpirationAlertRefreshed.updates[1].body,
  /^@current-maintainers\b.*expired on \*\*2035-02-20 UTC\*\*/s,
  "The current expiration alert must receive the refreshed details.",
);
assert.match(
  duplicateExpirationAlertRefreshed.updates[1].body,
  /\[View the scheduled certificate check\]\(https:\/\/github\.com\/test-owner\/test-repo\/actions\/runs\/123\)/,
  "The refreshed expiration alert must link to the current scheduled check.",
);
assert.equal(
  currentExpirationAlertWithDuplicate.body,
  duplicateExpirationAlertRefreshed.updates[1].body,
);
assert.equal(currentExpirationAlertWithDuplicate.state, "open");
assert.equal(duplicateCurrentExpirationAlert.state, "closed");

const retainedExpirationAlertAfterDuplicateCloseFailure = {
  number: 58,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Outdated retained expiration details",
  state: "open",
  pull_request: undefined,
};
const duplicateExpirationAlertAfterCloseFailure = {
  number: 59,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Duplicate expiration details",
  state: "open",
  pull_request: undefined,
};
const expirationAlertRefreshedAfterDuplicateCloseFailure = await runExpiryCheck({
  issues: [
    retainedExpirationAlertAfterDuplicateCloseFailure,
    duplicateExpirationAlertAfterCloseFailure,
  ],
  expiresAt: "2035-02-20",
  maintainers: "@current-maintainers",
  failUpdateIssueNumbers: [duplicateExpirationAlertAfterCloseFailure.number],
});
assert.deepEqual(
  expirationAlertRefreshedAfterDuplicateCloseFailure.checkResult,
  { status: "success" },
  "A failed duplicate-close request must not fail the scheduled expiration check.",
);
assert.equal(
  expirationAlertRefreshedAfterDuplicateCloseFailure.created.length,
  0,
  "A failed duplicate-close request must not create another expiration issue.",
);
assert.deepEqual(
  expirationAlertRefreshedAfterDuplicateCloseFailure.updates.map(
    ({ issue_number, state, body }) => ({ issue_number, state, body }),
  ),
  [
    {
      issue_number: duplicateExpirationAlertAfterCloseFailure.number,
      state: "closed",
      body: undefined,
    },
    {
      issue_number: retainedExpirationAlertAfterDuplicateCloseFailure.number,
      state: undefined,
      body: expirationAlertRefreshedAfterDuplicateCloseFailure.updates[1].body,
    },
  ],
  "The workflow must attempt duplicate cleanup and then refresh the retained expiration alert.",
);
assert.equal(retainedExpirationAlertAfterDuplicateCloseFailure.state, "open");
assert.match(
  retainedExpirationAlertAfterDuplicateCloseFailure.body,
  /^@current-maintainers\b.*expired on \*\*2035-02-20 UTC\*\*/s,
  "The retained expiration alert must receive the latest expiry details after duplicate cleanup fails.",
);
assert.equal(
  duplicateExpirationAlertAfterCloseFailure.state,
  "open",
  "The alert whose close request failed must remain open.",
);
assert.deepEqual(
  expirationAlertRefreshedAfterDuplicateCloseFailure.warnings,
  [
    "Could not close a duplicate Windows signing certificate expiration alert; continuing to refresh the current alert.",
  ],
);

const openReminderForExpiredCertificate = {
  number: 51,
  title: "Windows signing certificate renewal: 2035-02-20 UTC",
  state: "open",
};
const outdatedOpenReminderForExpiredCertificate = {
  number: 52,
  title: "Windows signing certificate renewal: 2035-02-14 UTC",
  state: "open",
};
const closedHistoricalReminderForExpiredCertificate = {
  number: 54,
  title: "Windows signing certificate renewal: 2035-02-12 UTC",
  body: "Historical expiry reminder details",
  state: "closed",
};
const expiredCertificatePullRequest = {
  number: 53,
  title: openReminderForExpiredCertificate.title,
  state: "open",
  pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/53" },
};
const expiredCertificateClosesRenewalReminders = await runRenewalCheck({
  issues: [
    openReminderForExpiredCertificate,
    outdatedOpenReminderForExpiredCertificate,
    closedHistoricalReminderForExpiredCertificate,
    expiredCertificatePullRequest,
  ],
  expiresAt: "2035-02-20",
  renewalNeeded: true,
  expired: true,
});
assert.equal(
  expiredCertificateClosesRenewalReminders.created.length,
  0,
  "An expired certificate must not create a renewal reminder.",
);
assert.deepEqual(
  expiredCertificateClosesRenewalReminders.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [
    { issue_number: 51, state: "closed" },
    { issue_number: 52, state: "closed" },
  ],
  "Every open renewal issue must close after the certificate expires, without changing pull requests.",
);
assert.equal(openReminderForExpiredCertificate.state, "closed");
assert.equal(outdatedOpenReminderForExpiredCertificate.state, "closed");
assert.equal(closedHistoricalReminderForExpiredCertificate.state, "closed");
assert.equal(
  closedHistoricalReminderForExpiredCertificate.body,
  "Historical expiry reminder details",
);
assert.ok(
  !expiredCertificateClosesRenewalReminders.updates.some(
    ({ issue_number }) =>
      issue_number === closedHistoricalReminderForExpiredCertificate.number,
  ),
  "A closed historical reminder must remain untouched after the certificate expires.",
);
assert.equal(expiredCertificatePullRequest.state, "open");

const unrelatedFirstIssuePage = Array.from({ length: 100 }, (_, index) => ({
  number: index + 200,
  title: `Unrelated issue ${index + 1}`,
  state: "closed",
  pull_request: undefined,
}));
const expiredReminderOnSecondPage = {
  number: 350,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Existing expiration details",
  state: "open",
  pull_request: undefined,
};
const repeatedExpirationOnSecondPage = await runExpiryCheck({
  issuePages: [unrelatedFirstIssuePage, [expiredReminderOnSecondPage]],
  expiresAt: "2035-02-20",
});
assert.equal(
  repeatedExpirationOnSecondPage.created.length,
  0,
  "An expiration alert on the second issue page must prevent a duplicate.",
);
assert.deepEqual(
  repeatedExpirationOnSecondPage.updates.map(({ issue_number }) => issue_number),
  [expiredReminderOnSecondPage.number],
  "The existing expiration alert on the second page must be updated.",
);
assert.match(repeatedExpirationOnSecondPage.updates[0].body, /actions\/runs\/123/);
assert.deepEqual(
  repeatedExpirationOnSecondPage.pageRequests,
  [1, 2],
  "The expiration alert search must continue to the second issue page.",
);

const currentExpirationAlertOnSecondPage = {
  number: 353,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Outdated expiration details",
  state: "open",
  pull_request: undefined,
};
const duplicateExpirationAlertOnSecondPage = {
  number: 354,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Duplicate expiration details",
  state: "open",
  pull_request: undefined,
};
const duplicateExpirationAlertsAcrossPages = await runExpiryCheck({
  issuePages: [
    unrelatedFirstIssuePage,
    [currentExpirationAlertOnSecondPage, duplicateExpirationAlertOnSecondPage],
  ],
  expiresAt: "2035-02-20",
});
assert.equal(
  duplicateExpirationAlertsAcrossPages.created.length,
  0,
  "Duplicate expiration alerts across issue pages must not cause a new issue.",
);
assert.deepEqual(
  duplicateExpirationAlertsAcrossPages.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [
    { issue_number: duplicateExpirationAlertOnSecondPage.number, state: "closed" },
    { issue_number: currentExpirationAlertOnSecondPage.number, state: undefined },
  ],
  "The chosen expiration alert must refresh and its cross-page duplicate must close.",
);
assert.match(
  duplicateExpirationAlertsAcrossPages.updates[1].body,
  /^@test-owner\b.*expired on \*\*2035-02-20 UTC\*\*/s,
  "The chosen expiration alert must receive current details.",
);
assert.match(
  duplicateExpirationAlertsAcrossPages.updates[1].body,
  /actions\/runs\/123/,
  "The refreshed expiration alert must link to the current scheduled check.",
);
assert.equal(currentExpirationAlertOnSecondPage.state, "open");
assert.equal(
  currentExpirationAlertOnSecondPage.body,
  duplicateExpirationAlertsAcrossPages.updates[1].body,
);
assert.equal(duplicateExpirationAlertOnSecondPage.state, "closed");
assert.deepEqual(
  duplicateExpirationAlertsAcrossPages.pageRequests,
  [1, 2],
  "The duplicate expiration alerts must be found after a full first issue page.",
);

const outOfOrderExpirationAlert = {
  number: 355,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Existing expiration details",
  state: "open",
  pull_request: undefined,
};
const newerExpirationCheck = await runExpiryCheck({
  issues: [outOfOrderExpirationAlert],
  expiresAt: "2035-02-20",
  runId: "456",
});
assert.equal(newerExpirationCheck.updates.length, 1);
assert.match(
  newerExpirationCheck.updates[0].body,
  /actions\/runs\/456\)/,
  "The newer scheduled check must link its run in the expiration alert.",
);
const olderExpirationCheckFinishesLast = await runExpiryCheck({
  issues: [outOfOrderExpirationAlert],
  expiresAt: "2035-02-20",
  runId: "123",
});
assert.deepEqual(
  olderExpirationCheckFinishesLast.updates,
  [],
  "An older scheduled check finishing last must not replace the newer alert link.",
);
assert.match(
  outOfOrderExpirationAlert.body,
  /actions\/runs\/456\)/,
  "The expiration alert must continue to link to the newest scheduled check.",
);
const olderRecoveredCheckFinishesLast = await runExpiryCheck({
  issues: [outOfOrderExpirationAlert],
  expiresAt: "2035-02-20",
  expired: false,
  runId: "123",
});
assert.deepEqual(
  olderRecoveredCheckFinishesLast.updates,
  [],
  "An older non-expired check must not close the alert created by a newer run.",
);
assert.equal(
  outOfOrderExpirationAlert.state,
  "open",
  "A newer expiration alert must remain open when an older check finishes afterward.",
);
const olderDifferentExpiryFinishesLast = await runExpiryCheck({
  issues: [outOfOrderExpirationAlert],
  expiresAt: "2035-02-14",
  runId: "123",
});
assert.deepEqual(
  olderDifferentExpiryFinishesLast.updates,
  [],
  "An older check must not close a newer expiration alert when the expiry dates differ.",
);
assert.deepEqual(
  olderDifferentExpiryFinishesLast.created,
  [],
  "An older check must not create a stale expiration alert after a newer run.",
);
assert.equal(outOfOrderExpirationAlert.state, "open");

const closedExpiredReminderOnSecondPage = {
  number: 351,
  title: "Windows signing certificate expired: 2035-02-20 UTC",
  body: "Closed expiration details",
  state: "closed",
  pull_request: undefined,
};
const reopenedExpirationOnSecondPage = await runExpiryCheck({
  issuePages: [unrelatedFirstIssuePage, [closedExpiredReminderOnSecondPage]],
  expiresAt: "2035-02-20",
});
assert.equal(
  reopenedExpirationOnSecondPage.created.length,
  0,
  "A closed expiration alert on the second issue page must prevent a duplicate.",
);
assert.deepEqual(
  reopenedExpirationOnSecondPage.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: closedExpiredReminderOnSecondPage.number, state: "open" }],
  "The closed expiration alert on the second page must be reopened and updated.",
);
assert.match(reopenedExpirationOnSecondPage.updates[0].body, /actions\/runs\/123/);
assert.equal(closedExpiredReminderOnSecondPage.state, "open");
assert.deepEqual(
  reopenedExpirationOnSecondPage.pageRequests,
  [1, 2],
  "The closed expiration alert search must continue to the second issue page.",
);

const staleExpiredReminderOnSecondPage = {
  number: 352,
  title: "Windows signing certificate expired: 2035-02-14 UTC",
  state: "open",
  pull_request: undefined,
};
const changedExpiryClosesStaleSecondPageAlert = await runExpiryCheck({
  issuePages: [unrelatedFirstIssuePage, [staleExpiredReminderOnSecondPage]],
  expiresAt: "2035-02-20",
});
assert.deepEqual(
  changedExpiryClosesStaleSecondPageAlert.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  [{ issue_number: staleExpiredReminderOnSecondPage.number, state: "closed" }],
  "A stale expiration alert on the second page must close when the expiry date changes.",
);
assert.equal(staleExpiredReminderOnSecondPage.state, "closed");
assert.deepEqual(
  changedExpiryClosesStaleSecondPageAlert.created.map(({ title }) => title),
  ["Windows signing certificate expired: 2035-02-20 UTC"],
  "A changed expiry must create only the current expiration alert.",
);
assert.match(
  changedExpiryClosesStaleSecondPageAlert.created[0].body,
  /\[View the scheduled certificate check\]\(https:\/\/github\.com\/test-owner\/test-repo\/actions\/runs\/123\)/,
  "A newly created expiration alert must link to the current scheduled check.",
);
assert.deepEqual(
  changedExpiryClosesStaleSecondPageAlert.pageRequests,
  [1, 2],
  "Stale expiration alerts must be searched across issue pages when the expiry changes.",
);

const recoveredExpiration = await runExpiryCheck({
  issuePages: [unrelatedFirstIssuePage, [expiredReminderOnSecondPage]],
  expiresAt: "2035-03-20",
  expired: false,
});
assert.deepEqual(recoveredExpiration.updates, [
  { issue_number: expiredReminderOnSecondPage.number, state: "closed" },
]);
assert.equal(expiredReminderOnSecondPage.state, "closed");
assert.equal(
  recoveredExpiration.created.length,
  0,
  "A recovered certificate must not create an expiration alert.",
);
assert.deepEqual(
  recoveredExpiration.pageRequests,
  [1, 2],
  "Open expiration alerts must be searched across issue pages after recovery.",
);

console.log("Passed Windows certificate renewal reminder checks.");
