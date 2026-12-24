import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const workflow = await readFile(
  new URL(
    "../.github/workflows/windows-signing-check-monitor.yml",
    import.meta.url,
  ),
  "utf8",
);
const workflowLines = workflow.split(/\r?\n/);
const monitorStep = workflowLines.findIndex(
  (line) =>
    line.trim() ===
    "- name: Check scheduled Windows certificate workflow health",
);
assert.notEqual(monitorStep, -1, "The scheduled certificate check monitor step was not found.");

const scriptLine = workflowLines.findIndex(
  (line, index) => index > monitorStep && /^ {10}script: \|$/.test(line),
);
assert.notEqual(scriptLine, -1, "The certificate check monitor script was not found.");
const scriptLines = [];
for (let index = scriptLine + 1; index < workflowLines.length; index += 1) {
  if (/^      - /.test(workflowLines[index])) break;
  scriptLines.push(workflowLines[index].replace(/^ {12}/, ""));
}
const monitorScript = scriptLines.join("\n").trimEnd();
assert.ok(monitorScript.length > 0, "The certificate check monitor script is empty.");

const fixedNow = Date.parse("2026-11-14T12:00:00Z");
class FixedDate extends Date {
  static now() {
    return fixedNow;
  }
}

const stoppedTitle = "Windows signing certificate check has stopped running";
const missingWorkflowTitle = "Windows installer workflow is missing";
const failedTitle = "Windows signing certificate check failed";
const workflowUrl =
  "https://github.com/test-owner/test-repo/actions/workflows/windows-installer.yml";
const makeAlert = (title, overrides = {}) => ({
  number: 42,
  title,
  body: "Old alert",
  state: "open",
  ...overrides,
});
const makeRun = ({
  created_at = "2026-11-12T10:17:00Z",
  status = "completed",
  conclusion = "success",
  id = 123,
} = {}) => ({
  created_at,
  status,
  conclusion,
  html_url: `https://github.com/test-owner/test-repo/actions/runs/${id}`,
});

function makeMonitorContext({
  workflowRuns = [],
  workflowRunPages,
  workflowState = "active",
  workflowLookupError,
  runsLookupError,
  issuePages,
  issues = [],
} = {}) {
  const updates = [];
  const created = [];
  const warnings = [];
  const allIssues = issuePages?.flat() ?? issues;
  let workflowRunLookups = 0;
  const workflowRunPagesRequested = [];
  const issuePagesRequested = [];
  const actionsEndpoint = async (parameters) => {
    workflowRunLookups += 1;
    workflowRunPagesRequested.push(parameters.page ?? 1);
    const pageRuns = workflowRunPages?.[(parameters.page ?? 1) - 1];
    return { data: { workflow_runs: pageRuns ?? workflowRuns } };
  };
  const issuesEndpoint = async () => {};
  const context = {
    context: { repo: { owner: "test-owner", repo: "test-repo" } },
    process: {
      env: {
        GITHUB_SERVER_URL: "https://github.com",
        WINDOWS_SIGNING_MAINTAINERS: "",
      },
    },
    Date: FixedDate,
    github: {
      rest: {
        actions: {
          getWorkflow: async ({ owner, repo, workflow_id }) => {
            assert.equal(owner, "test-owner");
            assert.equal(repo, "test-repo");
            assert.equal(workflow_id, "windows-installer.yml");
            if (workflowLookupError) throw workflowLookupError;
            return { data: { state: workflowState } };
          },
          listWorkflowRuns: actionsEndpoint,
        },
        issues: {
          listForRepo: issuesEndpoint,
          update: async ({ issue_number, owner, repo, ...changes }) => {
            assert.equal(owner, "test-owner");
            assert.equal(repo, "test-repo");
            updates.push({ issue_number, ...changes });
            const issue = allIssues.find(
              (candidate) => candidate.number === issue_number,
            );
            assert.ok(issue, `Issue ${issue_number} should exist.`);
            Object.assign(issue, changes);
          },
          create: async (issue) => created.push(issue),
        },
      },
      paginate: async (endpoint, parameters, mapResponse) => {
        assert.equal(parameters.owner, "test-owner");
        assert.equal(parameters.repo, "test-repo");
        if (endpoint === actionsEndpoint) {
          assert.equal(parameters.workflow_id, "windows-installer.yml");
          assert.equal(parameters.event, "schedule");
          assert.equal(parameters.per_page, 100);
          if (!workflowRunPages) {
            const response = await endpoint(parameters);
            if (runsLookupError) throw runsLookupError;
            return mapResponse(response);
          }
          const collected = [];
          for (let page = 1; ; page += 1) {
            const response = await endpoint({ ...parameters, page });
            if (runsLookupError) throw runsLookupError;
            const pageRuns = mapResponse(response);
            collected.push(...pageRuns);
            if (pageRuns.length < parameters.per_page) return collected;
          }
        }
        assert.equal(endpoint, issuesEndpoint);
        assert.equal(parameters.state, "all");
        assert.equal(parameters.per_page, 100);
        const perPage = parameters.per_page;
        const collected = [];
        for (let page = 1; ; page += 1) {
          const sourcePages = issuePages ?? [issues];
          const pageIssues = sourcePages[page - 1] ?? [];
          issuePagesRequested.push(page);
          const response = await endpoint({ ...parameters, page });
          collected.push(...(response ?? pageIssues));
          if (pageIssues.length < perPage) return collected;
        }
      },
    },
    core: { info: () => {}, warning: (message) => warnings.push(message) },
  };
  return {
    context,
    updates,
    created,
    warnings,
    issues: allIssues,
    workflowRunPagesRequested,
    issuePagesRequested,
    get workflowRunLookups() {
      return workflowRunLookups;
    },
  };
}

async function runMonitor(monitorContext) {
  return vm.runInNewContext(
    `(async () => {\n${monitorScript}\n})()`,
    monitorContext.context,
  );
}

const stoppedAlert = makeAlert(stoppedTitle);
const failedAlert = makeAlert(failedTitle, { number: 43 });
const recovered = makeMonitorContext({
  workflowRuns: [makeRun()],
  issues: [stoppedAlert, failedAlert],
});
await runMonitor(recovered);
assert.deepEqual(
  recovered.updates.map(({ issue_number, state }) => ({ issue_number, state })),
  [
    { issue_number: stoppedAlert.number, state: "closed" },
    { issue_number: failedAlert.number, state: "closed" },
  ],
);
assert.equal(recovered.created.length, 0, "A healthy scheduled check must stay silent.");

const missingWorkflowAlert = makeAlert(stoppedTitle, { state: "closed" });
const missingWorkflow = makeMonitorContext({
  workflowLookupError: Object.assign(new Error("Not Found"), { status: 404 }),
  issues: [missingWorkflowAlert],
});
await runMonitor(missingWorkflow);
assert.deepEqual(missingWorkflow.updates, [
  {
    issue_number: missingWorkflowAlert.number,
    title: missingWorkflowTitle,
    body: [
      "@test-owner The weekly Windows signing certificate check is not running as expected.",
      "",
      "The Windows installer workflow was not found.",
      "",
      `[Open the Windows installer workflow](${workflowUrl})`,
    ].join("\n"),
    state: "open",
  },
]);
assert.deepEqual(missingWorkflow.warnings, [
  "The Windows installer workflow was not found.",
]);

const missingWorkflowWithoutAlert = makeMonitorContext({
  workflowLookupError: Object.assign(new Error("Not Found"), { status: 404 }),
});
await runMonitor(missingWorkflowWithoutAlert);
assert.equal(missingWorkflowWithoutAlert.created.length, 1);
assert.equal(missingWorkflowWithoutAlert.created[0].owner, "test-owner");
assert.equal(missingWorkflowWithoutAlert.created[0].repo, "test-repo");
assert.equal(missingWorkflowWithoutAlert.created[0].title, missingWorkflowTitle);
assert.equal(
  missingWorkflowWithoutAlert.created[0].body,
  [
    "@test-owner The weekly Windows signing certificate check is not running as expected.",
    "",
    "The Windows installer workflow was not found.",
    "",
    `[Open the Windows installer workflow](${workflowUrl})`,
  ].join("\n"),
);
assert.equal(
  missingWorkflowWithoutAlert.workflowRunLookups,
  0,
  "A missing workflow must not trigger a workflow-runs lookup.",
);

const missingWorkflowWithOpenStoppedAlert = makeMonitorContext({
  workflowLookupError: Object.assign(new Error("Not Found"), { status: 404 }),
  issues: [
    makeAlert(stoppedTitle),
    makeAlert(stoppedTitle, { number: 44 }),
  ],
});
await runMonitor(missingWorkflowWithOpenStoppedAlert);
assert.equal(missingWorkflowWithOpenStoppedAlert.created.length, 0);
assert.deepEqual(
  missingWorkflowWithOpenStoppedAlert.updates.map(
    ({ issue_number, title, state }) => ({ issue_number, title, state }),
  ).sort((left, right) => left.issue_number - right.issue_number),
  [
    { issue_number: 42, title: missingWorkflowTitle, state: undefined },
    { issue_number: 44, title: undefined, state: "closed" },
  ],
  "Existing stopped-run alerts must be migrated and deduplicated when the workflow is missing.",
);
assert.equal(
  missingWorkflowWithOpenStoppedAlert.issues[0].title,
  missingWorkflowTitle,
);
assert.equal(
  missingWorkflowWithOpenStoppedAlert.issues[1].state,
  "closed",
);

const recoveredWorkflowAlert = makeAlert(missingWorkflowTitle);
const recoveredMissingWorkflow = makeMonitorContext({
  workflowRuns: [makeRun({ conclusion: "success", id: 124 })],
  issues: [recoveredWorkflowAlert],
});
await runMonitor(recoveredMissingWorkflow);
assert.deepEqual(recoveredMissingWorkflow.updates, [
  { issue_number: recoveredWorkflowAlert.number, state: "closed" },
]);
assert.equal(recoveredMissingWorkflow.created.length, 0);
assert.equal(
  recoveredWorkflowAlert.state,
  "closed",
  "A successful scheduled check must close a previous missing-workflow alert.",
);

const workflowMissingAgain = makeMonitorContext({
  workflowLookupError: Object.assign(new Error("Not Found"), { status: 404 }),
  issues: [recoveredWorkflowAlert],
});
await runMonitor(workflowMissingAgain);
assert.equal(workflowMissingAgain.created.length, 0);
assert.deepEqual(workflowMissingAgain.updates, [
  {
    issue_number: recoveredWorkflowAlert.number,
    body: [
      "@test-owner The weekly Windows signing certificate check is not running as expected.",
      "",
      "The Windows installer workflow was not found.",
      "",
      `[Open the Windows installer workflow](${workflowUrl})`,
    ].join("\n"),
    state: "open",
  },
]);
assert.equal(recoveredWorkflowAlert.state, "open");
assert.equal(recoveredWorkflowAlert.title, missingWorkflowTitle);
assert.equal(
  workflowMissingAgain.issues.filter(
    (issue) =>
      issue.title === missingWorkflowTitle &&
      issue.state === "open",
  ).length,
  1,
  "A later workflow removal must reopen the existing warning without creating a duplicate.",
);

const restoredWorkflowStillStopped = makeMonitorContext({
  workflowRuns: [],
  issues: [makeAlert(missingWorkflowTitle)],
});
await runMonitor(restoredWorkflowStillStopped);
assert.equal(restoredWorkflowStillStopped.created.length, 0);
assert.equal(restoredWorkflowStillStopped.updates.length, 1);
assert.equal(
  restoredWorkflowStillStopped.updates[0].title,
  stoppedTitle,
  "A restored workflow without scheduled runs must reuse the prior alert under the stopped-run title.",
);

const workflowWithoutScheduledRuns = makeMonitorContext({
  workflowState: "active",
});
await runMonitor(workflowWithoutScheduledRuns);
assert.equal(workflowWithoutScheduledRuns.created.length, 1);
assert.equal(workflowWithoutScheduledRuns.created[0].title, stoppedTitle);
assert.match(
  workflowWithoutScheduledRuns.created[0].body,
  /No scheduled Windows installer run was found\./,
);
assert.doesNotMatch(
  workflowWithoutScheduledRuns.created[0].body,
  /Windows installer workflow was not found\./,
  "An existing workflow with no runs must not be reported as missing.",
);
assert.ok(workflowWithoutScheduledRuns.created[0].body.includes(workflowUrl));
assert.equal(
  workflowWithoutScheduledRuns.created.some((issue) => issue.title === failedTitle),
  false,
  "An active workflow with no scheduled runs must not be reported as a failed check.",
);
assert.equal(
  workflowWithoutScheduledRuns.workflowRunLookups,
  1,
  "An existing workflow must be checked for scheduled runs.",
);

const stoppedWithDuplicateAlerts = makeMonitorContext({
  workflowRuns: [],
  issues: [
    makeAlert(stoppedTitle),
    makeAlert(missingWorkflowTitle, { number: 44 }),
  ],
});
await runMonitor(stoppedWithDuplicateAlerts);
assert.equal(stoppedWithDuplicateAlerts.created.length, 0);
assert.equal(
  stoppedWithDuplicateAlerts.issues.filter(
    (issue) =>
      [stoppedTitle, missingWorkflowTitle].includes(issue.title) &&
      issue.state === "open",
  ).length,
  1,
  "A missed-check monitor run must leave exactly one matching alert open.",
);
assert.equal(stoppedWithDuplicateAlerts.issues[0].state, "open");
assert.equal(stoppedWithDuplicateAlerts.issues[0].title, stoppedTitle);
assert.equal(stoppedWithDuplicateAlerts.issues[1].state, "closed");
assert.equal(
  stoppedWithDuplicateAlerts.updates.filter(
    (update) => update.issue_number === stoppedWithDuplicateAlerts.issues[0].number,
  ).length,
  1,
  "The selected missed-check alert must be updated once.",
);

const stoppedAlertOnLaterPage = makeAlert(stoppedTitle, { number: 9001 });
const duplicateStoppedAlertOnLaterPage = makeAlert(stoppedTitle, {
  number: 9002,
});
const migratedStoppedAlertOnFirstPage = makeAlert(missingWorkflowTitle, {
  number: 9000,
});
const stoppedAlertsAcrossPages = makeMonitorContext({
  workflowRuns: [],
  issuePages: [
    [
      ...Array.from({ length: 99 }, (_, index) =>
        makeAlert(`Unrelated issue ${index}`, { number: 1000 + index }),
      ),
      migratedStoppedAlertOnFirstPage,
    ],
    [stoppedAlertOnLaterPage, duplicateStoppedAlertOnLaterPage],
  ],
});
await runMonitor(stoppedAlertsAcrossPages);
assert.deepEqual(
  stoppedAlertsAcrossPages.issuePagesRequested,
  [1, 2],
  "Stopped-run alert reconciliation must scan later issue pages.",
);
assert.equal(stoppedAlertsAcrossPages.created.length, 0);
assert.deepEqual(
  stoppedAlertsAcrossPages.updates.map(({ issue_number, title, state }) => ({
    issue_number,
    title,
    state,
  })),
  [
    {
      issue_number: migratedStoppedAlertOnFirstPage.number,
      title: undefined,
      state: "closed",
    },
    {
      issue_number: duplicateStoppedAlertOnLaterPage.number,
      title: undefined,
      state: "closed",
    },
    {
      issue_number: stoppedAlertOnLaterPage.number,
      title: undefined,
      state: undefined,
    },
  ],
  "A stopped-run alert on page two must be reused while open duplicates across pages are closed.",
);
assert.equal(stoppedAlertOnLaterPage.state, "open");
assert.equal(
  stoppedAlertOnLaterPage.body,
  stoppedAlertsAcrossPages.updates.at(-1).body,
);
assert.equal(migratedStoppedAlertOnFirstPage.state, "closed");
assert.equal(duplicateStoppedAlertOnLaterPage.state, "closed");

const primaryStoppedAlertOnFirstPage = makeAlert(stoppedTitle, {
  number: 9050,
});
const duplicateStoppedAlertOnSecondPage = makeAlert(stoppedTitle, {
  number: 9051,
});
const duplicateStoppedAlertsAcrossPages = makeMonitorContext({
  workflowRuns: [],
  issuePages: [
    [
      ...Array.from({ length: 99 }, (_, index) =>
        makeAlert(`Unrelated issue ${index}`, { number: 4000 + index }),
      ),
      primaryStoppedAlertOnFirstPage,
    ],
    [duplicateStoppedAlertOnSecondPage],
  ],
});
await runMonitor(duplicateStoppedAlertsAcrossPages);
assert.deepEqual(
  duplicateStoppedAlertsAcrossPages.issuePagesRequested,
  [1, 2],
  "Missed-check alert reconciliation must scan every issue page.",
);
assert.deepEqual(
  duplicateStoppedAlertsAcrossPages.updates.map(
    ({ issue_number, body, state }) => ({
      issue_number,
      body: body ? "updated" : undefined,
      state,
    }),
  ),
  [
    {
      issue_number: duplicateStoppedAlertOnSecondPage.number,
      body: undefined,
      state: "closed",
    },
    {
      issue_number: primaryStoppedAlertOnFirstPage.number,
      body: "updated",
      state: undefined,
    },
  ],
  "The existing missed-check alert must be updated and its cross-page duplicate closed.",
);
assert.equal(primaryStoppedAlertOnFirstPage.state, "open");
assert.match(
  primaryStoppedAlertOnFirstPage.body,
  /No scheduled Windows installer run was found/,
);
assert.equal(duplicateStoppedAlertOnSecondPage.state, "closed");
assert.equal(
  duplicateStoppedAlertsAcrossPages.issues.filter(
    (issue) => issue.title === stoppedTitle && issue.state === "open",
  ).length,
  1,
  "Exactly one missed-check alert may remain open.",
);
assert.equal(
  duplicateStoppedAlertsAcrossPages.created.length,
  0,
  "A cross-page missed-check duplicate must not trigger another alert.",
);

const missingWorkflowAlertOnLaterPage = makeAlert(missingWorkflowTitle, {
  number: 9101,
});
const duplicateMissingWorkflowAlertOnLaterPage = makeAlert(
  missingWorkflowTitle,
  {
    number: 9102,
  },
);
const stoppedAlertOnFirstPage = makeAlert(stoppedTitle, { number: 9100 });
const missingWorkflowAlertsAcrossPages = makeMonitorContext({
  workflowLookupError: Object.assign(new Error("Not Found"), { status: 404 }),
  issuePages: [
    [
      ...Array.from({ length: 99 }, (_, index) =>
        makeAlert(`Unrelated issue ${index}`, { number: 2000 + index }),
      ),
      stoppedAlertOnFirstPage,
    ],
    [missingWorkflowAlertOnLaterPage, duplicateMissingWorkflowAlertOnLaterPage],
  ],
});
await runMonitor(missingWorkflowAlertsAcrossPages);
assert.deepEqual(
  missingWorkflowAlertsAcrossPages.issuePagesRequested,
  [1, 2],
  "Missing-workflow alert reconciliation must scan later issue pages.",
);
assert.equal(missingWorkflowAlertsAcrossPages.created.length, 0);
assert.deepEqual(
  missingWorkflowAlertsAcrossPages.updates.map(
    ({ issue_number, title, state }) => ({
      issue_number,
      title,
      state,
    }),
  ),
  [
    {
      issue_number: stoppedAlertOnFirstPage.number,
      title: undefined,
      state: "closed",
    },
    {
      issue_number: duplicateMissingWorkflowAlertOnLaterPage.number,
      title: undefined,
      state: "closed",
    },
    {
      issue_number: missingWorkflowAlertOnLaterPage.number,
      title: undefined,
      state: undefined,
    },
  ],
  "A missing-workflow alert on page two must be reused while open duplicates across pages are closed.",
);
assert.equal(missingWorkflowAlertOnLaterPage.state, "open");
assert.equal(
  missingWorkflowAlertOnLaterPage.body,
  missingWorkflowAlertsAcrossPages.updates.at(-1).body,
);
assert.equal(stoppedAlertOnFirstPage.state, "closed");
assert.equal(duplicateMissingWorkflowAlertOnLaterPage.state, "closed");

const disabledWorkflowAlert = makeAlert(stoppedTitle, { state: "closed" });
const disabledWorkflow = makeMonitorContext({
  workflowRuns: [],
  workflowState: "disabled_manually",
  issues: [disabledWorkflowAlert],
});
await runMonitor(disabledWorkflow);
assert.deepEqual(disabledWorkflow.updates, [
  {
    issue_number: disabledWorkflowAlert.number,
    body: [
      "@test-owner The weekly Windows signing certificate check is not running as expected.",
      "",
      "The Windows installer workflow is not active (state: disabled_manually).",
      "",
      "[Open the Windows installer workflow](" + workflowUrl + ")",
    ].join("\n"),
    state: "open",
  },
]);
assert.equal(disabledWorkflow.created.length, 0);
assert.equal(disabledWorkflowAlert.state, "open");
assert.equal(
  disabledWorkflow.workflowRunLookups,
  1,
  "A found but disabled workflow with no scheduled runs must still be checked.",
);

const disabledWorkflowWithRecentRunAlert = makeAlert(stoppedTitle, {
  number: 45,
  state: "closed",
});
const disabledWorkflowWithRecentRun = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-14T11:17:00Z",
      status: "in_progress",
      conclusion: null,
      id: 458,
    }),
  ],
  workflowState: "disabled_manually",
  issues: [disabledWorkflowWithRecentRunAlert],
});
await runMonitor(disabledWorkflowWithRecentRun);
assert.equal(disabledWorkflowWithRecentRun.created.length, 0);
assert.deepEqual(disabledWorkflowWithRecentRun.updates, [
  {
    issue_number: disabledWorkflowWithRecentRunAlert.number,
    body: [
      "@test-owner The weekly Windows signing certificate check is not running as expected.",
      "",
      "The Windows installer workflow is not active (state: disabled_manually).",
      "Latest scheduled run: 2026-11-14T11:17:00Z (in_progress).",
      "",
      "[View the latest scheduled run](https://github.com/test-owner/test-repo/actions/runs/458)",
      "",
      "[Open the Windows installer workflow](" + workflowUrl + ")",
    ].join("\n"),
    state: "open",
  },
]);
assert.equal(disabledWorkflowWithRecentRunAlert.state, "open");
assert.equal(
  disabledWorkflowWithRecentRun.issues.filter(
    (issue) => issue.title === stoppedTitle && issue.state === "open",
  ).length,
  1,
  "A recent run must not hide the disabled workflow or duplicate its stopped alert.",
);

const recentFailureRun = makeRun({
  status: "completed",
  conclusion: "failure",
  id: 456,
});
const recentFailure = makeMonitorContext({
  workflowRuns: [recentFailureRun],
});
await runMonitor(recentFailure);
assert.equal(recentFailure.created.length, 1);
assert.equal(recentFailure.created[0].title, failedTitle);
assert.match(recentFailure.created[0].body, /failed/);
assert.match(recentFailure.created[0].body, /actions\/runs\/456/);
assert.equal(
  recentFailure.created.some((issue) => issue.title === stoppedTitle),
  false,
  "A recent failed run must not be mislabeled as a stopped workflow.",
);

const recentCancelledRun = makeRun({
  status: "completed",
  conclusion: "cancelled",
  id: 457,
});
const recentCancelled = makeMonitorContext({
  workflowRuns: [recentCancelledRun],
});
await runMonitor(recentCancelled);
assert.equal(recentCancelled.created.length, 1);
assert.equal(recentCancelled.created[0].title, failedTitle);
assert.match(recentCancelled.created[0].body, /actions\/runs\/457/);
assert.equal(
  recentCancelled.created.some((issue) => issue.title === stoppedTitle),
  false,
  "A recent cancelled run must be reported as a failed check, not a stopped workflow.",
);

const openFailureWarning = makeAlert(failedTitle);
const recentFailureWithOpenWarning = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-13T10:17:00Z",
      conclusion: "failure",
      id: 789,
    }),
  ],
  issues: [openFailureWarning],
});
await runMonitor(recentFailureWithOpenWarning);
assert.equal(recentFailureWithOpenWarning.created.length, 0);
assert.equal(
  recentFailureWithOpenWarning.updates.length,
  1,
  "An existing failure warning must be updated rather than duplicated.",
);
assert.equal(
  recentFailureWithOpenWarning.updates[0].issue_number,
  openFailureWarning.number,
);
assert.match(recentFailureWithOpenWarning.updates[0].body, /actions\/runs\/789/);
assert.equal(
  openFailureWarning.state,
  "open",
  "A recent failed scheduled run must not close the existing failure warning.",
);

const primaryFailureWarningOnFirstPage = makeAlert(failedTitle, {
  number: 8801,
});
const duplicateFailureWarningsOnLaterPage = [
  makeAlert(failedTitle, { number: 8802 }),
  makeAlert(failedTitle, { number: 8803 }),
];
const duplicateFailureWarningsAcrossPages = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-13T10:17:00Z",
      conclusion: "failure",
      id: 792,
    }),
  ],
  issuePages: [
    [
      primaryFailureWarningOnFirstPage,
      ...Array.from({ length: 99 }, (_, index) =>
        makeAlert(`Unrelated issue ${index}`, { number: 3000 + index }),
      ),
    ],
    duplicateFailureWarningsOnLaterPage,
  ],
});
await runMonitor(duplicateFailureWarningsAcrossPages);
assert.deepEqual(
  duplicateFailureWarningsAcrossPages.issuePagesRequested,
  [1, 2],
  "Failed-check alert reconciliation must scan later issue pages.",
);
assert.deepEqual(
  duplicateFailureWarningsAcrossPages.updates.map(
    ({ issue_number, body, state }) => ({
      issue_number,
      body: body ? "updated" : undefined,
      state,
    }),
  ),
  [
    { issue_number: 8802, body: undefined, state: "closed" },
    { issue_number: 8803, body: undefined, state: "closed" },
    { issue_number: 8801, body: "updated", state: undefined },
  ],
  "The existing failed-check warning must be updated and duplicate warnings closed.",
);
assert.match(
  primaryFailureWarningOnFirstPage.body,
  /actions\/runs\/792/,
  "The retained failure warning must point to the latest failed scheduled run.",
);
assert.equal(primaryFailureWarningOnFirstPage.state, "open");
assert.deepEqual(
  duplicateFailureWarningsOnLaterPage.map(({ state }) => state),
  ["closed", "closed"],
);
assert.equal(
  duplicateFailureWarningsAcrossPages.issues.filter(
    (issue) => issue.title === failedTitle && issue.state === "open",
  ).length,
  1,
  "Only one failed-check warning may remain open.",
);
assert.equal(
  duplicateFailureWarningsAcrossPages.created.length,
  0,
  "Duplicate failed-check warnings must not cause the monitor to create another issue.",
);

const existingCancelledFailureWarning = makeAlert(failedTitle);
const recentCancelledWithOpenWarning = makeMonitorContext({
  workflowRuns: [makeRun({ conclusion: "cancelled", id: 790 })],
  issues: [existingCancelledFailureWarning],
});
await runMonitor(recentCancelledWithOpenWarning);
assert.equal(recentCancelledWithOpenWarning.created.length, 0);
assert.equal(
  recentCancelledWithOpenWarning.updates.length,
  1,
  "A cancelled run must update an existing failure warning instead of creating a duplicate.",
);
assert.equal(
  recentCancelledWithOpenWarning.updates[0].issue_number,
  existingCancelledFailureWarning.number,
);
assert.match(
  recentCancelledWithOpenWarning.updates[0].body,
  /actions\/runs\/790/,
);
assert.equal(existingCancelledFailureWarning.state, "open");

const unresolvedFailureAlert = makeAlert(failedTitle);
const failureWithoutCompletedRun = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-14T11:17:00Z",
      status: "in_progress",
      conclusion: null,
      id: 790,
    }),
  ],
  issues: [unresolvedFailureAlert],
});
await runMonitor(failureWithoutCompletedRun);
assert.equal(failureWithoutCompletedRun.created.length, 0);
assert.equal(failureWithoutCompletedRun.updates.length, 1);
assert.equal(
  failureWithoutCompletedRun.updates[0].issue_number,
  unresolvedFailureAlert.number,
);
assert.equal(unresolvedFailureAlert.state, "open");

const recoveredFailureWithoutCompletedRun = makeMonitorContext({
  workflowRuns: [makeRun({ conclusion: "success", id: 791 })],
  issues: [unresolvedFailureAlert],
});
await runMonitor(recoveredFailureWithoutCompletedRun);
assert.deepEqual(recoveredFailureWithoutCompletedRun.updates, [
  { issue_number: unresolvedFailureAlert.number, state: "closed" },
]);
assert.equal(unresolvedFailureAlert.state, "closed");
assert.equal(recoveredFailureWithoutCompletedRun.created.length, 0);

const oldFailureAlert = makeAlert(failedTitle);
const failureRecovery = makeMonitorContext({
  workflowRuns: [makeRun({ conclusion: "success", id: 900 })],
  issues: [oldFailureAlert],
});
await runMonitor(failureRecovery);
assert.deepEqual(failureRecovery.updates, [
  { issue_number: oldFailureAlert.number, state: "closed" },
]);
assert.equal(oldFailureAlert.state, "closed");

const reopenedFailureAlert = makeAlert(failedTitle, { state: "closed" });
const failureAfterRecovery = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-13T10:17:00Z",
      conclusion: "failure",
      id: 901,
    }),
  ],
  issues: [reopenedFailureAlert],
});
await runMonitor(failureAfterRecovery);
assert.equal(failureAfterRecovery.created.length, 0);
assert.deepEqual(failureAfterRecovery.updates, [
  {
    issue_number: reopenedFailureAlert.number,
    body: [
      "@test-owner The scheduled Windows signing certificate check failed.",
      "",
      "The failure remains open until a later scheduled check completes successfully. Review the run for details; certificate and password values are never included in this alert.",
      "",
      "[View the failed scheduled check](https://github.com/test-owner/test-repo/actions/runs/901)",
    ].join("\n"),
    state: "open",
  },
]);
assert.equal(reopenedFailureAlert.state, "open");

const failedRunWithNewerRunInProgress = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-14T11:17:00Z",
      status: "in_progress",
      conclusion: null,
      id: 903,
    }),
    makeRun({
      created_at: "2026-11-13T10:17:00Z",
      conclusion: "failure",
      id: 902,
    }),
  ],
  issues: [reopenedFailureAlert],
});
await runMonitor(failedRunWithNewerRunInProgress);
assert.equal(failedRunWithNewerRunInProgress.created.length, 0);
assert.deepEqual(failedRunWithNewerRunInProgress.updates, [
  {
    issue_number: reopenedFailureAlert.number,
    body: [
      "@test-owner The scheduled Windows signing certificate check failed.",
      "",
      "The failure remains open until a later scheduled check completes successfully. Review the run for details; certificate and password values are never included in this alert.",
      "",
      "[View the failed scheduled check](https://github.com/test-owner/test-repo/actions/runs/902)",
    ].join("\n"),
  },
]);
assert.equal(
  reopenedFailureAlert.state,
  "open",
  "A newer in-progress run must not hide the latest completed failure.",
);

const failureRecoveredAfterReopen = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-14T11:17:00Z",
      conclusion: "success",
      id: 904,
    }),
  ],
  issues: [reopenedFailureAlert],
});
await runMonitor(failureRecoveredAfterReopen);
assert.deepEqual(failureRecoveredAfterReopen.updates, [
  { issue_number: reopenedFailureAlert.number, state: "closed" },
]);
assert.equal(reopenedFailureAlert.state, "closed");
assert.equal(failureRecoveredAfterReopen.created.length, 0);

const paginatedFailureAlert = makeAlert(failedTitle);
const newestPaginatedFailure = makeRun({
  created_at: "2026-11-14T11:17:00Z",
  conclusion: "failure",
  id: 950,
});
const olderInProgressRunsOnFirstPage = Array.from({ length: 99 }, (_, index) =>
  makeRun({
    created_at: `2026-11-${String(13 - Math.floor(index / 24)).padStart(2, "0")}T10:17:00Z`,
    status: "in_progress",
    conclusion: null,
    id: 951 + index,
  }),
);
const paginatedHistory = makeMonitorContext({
  workflowRunPages: [
    [newestPaginatedFailure, ...olderInProgressRunsOnFirstPage],
    [makeRun({ created_at: "2026-11-10T10:17:00Z", conclusion: "success", id: 1050 })],
  ],
  issues: [paginatedFailureAlert],
});
await runMonitor(paginatedHistory);
assert.deepEqual(
  paginatedHistory.workflowRunPagesRequested,
  [1, 2],
  "Scheduled history must be read across the full first page and the following page.",
);
assert.deepEqual(paginatedHistory.updates, [
  {
    issue_number: paginatedFailureAlert.number,
    body: [
      "@test-owner The scheduled Windows signing certificate check failed.",
      "",
      "The failure remains open until a later scheduled check completes successfully. Review the run for details; certificate and password values are never included in this alert.",
      "",
      "[View the failed scheduled check](https://github.com/test-owner/test-repo/actions/runs/950)",
    ].join("\n"),
  },
]);
assert.equal(
  paginatedFailureAlert.state,
  "open",
  "An older successful run on a later page must not close the newest failure alert.",
);
assert.equal(
  paginatedFailureAlert.body.includes("/actions/runs/950"),
  true,
  "The alert link must continue to point to the newest failed scheduled run.",
);
assert.equal(paginatedHistory.created.length, 0);

const failureAlertRecoveredWhileNewRunIsInProgress = makeAlert(failedTitle);
const stoppedAlertClosedWhileNewRunIsInProgress = makeAlert(stoppedTitle, {
  number: 44,
});
const successfulRunWithNewerRunInProgress = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-14T11:17:00Z",
      status: "in_progress",
      conclusion: null,
      id: 906,
    }),
    makeRun({
      created_at: "2026-11-13T10:17:00Z",
      conclusion: "success",
      id: 905,
    }),
  ],
  issues: [
    failureAlertRecoveredWhileNewRunIsInProgress,
    stoppedAlertClosedWhileNewRunIsInProgress,
  ],
});
await runMonitor(successfulRunWithNewerRunInProgress);
assert.deepEqual(
  successfulRunWithNewerRunInProgress.updates.map(
    ({ issue_number, state }) => ({ issue_number, state }),
  ),
  [
    {
      issue_number: stoppedAlertClosedWhileNewRunIsInProgress.number,
      state: "closed",
    },
    {
      issue_number: failureAlertRecoveredWhileNewRunIsInProgress.number,
      state: "closed",
    },
  ],
  "A successful completed run must close prior warnings despite a newer run in progress.",
);
assert.equal(failureAlertRecoveredWhileNewRunIsInProgress.state, "closed");
assert.equal(stoppedAlertClosedWhileNewRunIsInProgress.state, "closed");
assert.equal(
  successfulRunWithNewerRunInProgress.created.length,
  0,
  "Recovery must not create duplicate failure or stopped-workflow warnings.",
);
assert.equal(
  successfulRunWithNewerRunInProgress.issues.some(
    (issue) =>
      [failedTitle, stoppedTitle, missingWorkflowTitle].includes(issue.title) &&
      issue.state === "open",
  ),
  false,
  "No failure or stopped-workflow warning should remain open after recovery.",
);

const staleRunAlert = makeAlert(stoppedTitle);
const staleRun = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-01T10:17:00Z",
      conclusion: "success",
      id: 321,
    }),
  ],
  issues: [staleRunAlert],
});
await runMonitor(staleRun);
assert.equal(staleRun.updates.length, 1);
assert.equal(staleRun.updates[0].issue_number, staleRunAlert.number);
assert.equal(staleRun.updates[0].state, undefined);
assert.match(staleRun.updates[0].body, /within the last 8 days/);
assert.match(staleRun.updates[0].body, /actions\/runs\/321/);

const longFailedRun = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-01T10:17:00Z",
      conclusion: "failure",
      id: 654,
    }),
  ],
});
await runMonitor(longFailedRun);
assert.deepEqual(
  longFailedRun.created.map((issue) => issue.title).sort(),
  [failedTitle, stoppedTitle].sort(),
  "An unresolved failed check and a missed schedule need separate alerts.",
);
assert.match(
  longFailedRun.created.find((issue) => issue.title === failedTitle).body,
  /actions\/runs\/654/,
);

const hangingRunAlert = makeAlert(stoppedTitle);
const oldRunStillInProgress = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-01T10:17:00Z",
      status: "in_progress",
      conclusion: null,
      id: 655,
    }),
  ],
  issues: [hangingRunAlert],
});
await runMonitor(oldRunStillInProgress);
assert.equal(oldRunStillInProgress.created.length, 0);
assert.equal(oldRunStillInProgress.updates.length, 1);
assert.equal(oldRunStillInProgress.updates[0].issue_number, hangingRunAlert.number);
assert.match(oldRunStillInProgress.updates[0].body, /within the last 8 days/);
assert.match(oldRunStillInProgress.updates[0].body, /actions\/runs\/655/);
assert.equal(hangingRunAlert.state, "open");
assert.equal(
  oldRunStillInProgress.created.some((issue) => issue.title === failedTitle),
  false,
  "An old in-progress run must trigger only the missed-run alert, not a failure alert.",
);

const missedRunAlertRecoveredByNewRun = makeAlert(stoppedTitle);
const newRunStartedWhilePreviousRunStillHangs = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-14T11:17:00Z",
      status: "in_progress",
      conclusion: null,
      id: 656,
    }),
    makeRun({
      created_at: "2026-11-01T10:17:00Z",
      status: "in_progress",
      conclusion: null,
      id: 655,
    }),
  ],
  issues: [missedRunAlertRecoveredByNewRun],
});
await runMonitor(newRunStartedWhilePreviousRunStillHangs);
assert.deepEqual(newRunStartedWhilePreviousRunStillHangs.updates, [
  { issue_number: missedRunAlertRecoveredByNewRun.number, state: "closed" },
]);
assert.equal(missedRunAlertRecoveredByNewRun.state, "closed");
assert.equal(
  newRunStartedWhilePreviousRunStillHangs.created.length,
  0,
  "A recent in-progress run must close the missed-run warning without creating a failure alert.",
);
assert.equal(
  newRunStartedWhilePreviousRunStillHangs.issues.some(
    (issue) => issue.title === failedTitle,
  ),
  false,
  "An in-progress run must not be reported as a failed certificate check.",
);

const duplicateMissedRunAlertsRecoveredByNewRun = [
  makeAlert(stoppedTitle, { number: 657 }),
  makeAlert(stoppedTitle, { number: 658 }),
  makeAlert(missingWorkflowTitle, { number: 659 }),
];
const duplicateMissedRunRecovery = makeMonitorContext({
  workflowRuns: [
    makeRun({
      created_at: "2026-11-14T11:17:00Z",
      status: "in_progress",
      conclusion: null,
      id: 660,
    }),
  ],
  issuePages: [
    [
      ...Array.from({ length: 99 }, (_, index) =>
        makeAlert(`Unrelated issue ${index}`, { number: 5000 + index }),
      ),
      duplicateMissedRunAlertsRecoveredByNewRun[0],
    ],
    duplicateMissedRunAlertsRecoveredByNewRun.slice(1),
  ],
});
await runMonitor(duplicateMissedRunRecovery);
assert.deepEqual(
  duplicateMissedRunRecovery.updates.map(({ issue_number, state }) => ({
    issue_number,
    state,
  })),
  duplicateMissedRunAlertsRecoveredByNewRun.map(({ number }) => ({
    issue_number: number,
    state: "closed",
  })),
  "A newly started scheduled run must close every open missed-run alert, including duplicates on later pages.",
);
assert.equal(
  duplicateMissedRunAlertsRecoveredByNewRun.every(
    (issue) => issue.state === "closed",
  ),
  true,
  "No missed-run warning should remain open after recovery starts.",
);
assert.equal(
  duplicateMissedRunRecovery.created.length,
  0,
  "Recovery must close duplicate missed-run warnings without creating another alert.",
);

const unavailableWorkflowLookup = makeMonitorContext({
  workflowLookupError: Object.assign(new Error("Server Error"), {
    status: 500,
  }),
});
await assert.rejects(
  runMonitor(unavailableWorkflowLookup),
  (error) => error.status === 500,
  "Unexpected workflow lookup errors must fail visibly.",
);
assert.equal(unavailableWorkflowLookup.created.length, 0);
assert.equal(unavailableWorkflowLookup.updates.length, 0);

const unavailableRunsLookup = makeMonitorContext({
  runsLookupError: Object.assign(new Error("Server Error"), { status: 500 }),
});
await assert.rejects(
  runMonitor(unavailableRunsLookup),
  (error) => error.status === 500,
  "Unexpected run lookup errors must fail visibly.",
);
assert.equal(unavailableRunsLookup.created.length, 0);
assert.equal(unavailableRunsLookup.updates.length, 0);

console.log("Passed Windows signing check monitor health and recovery checks.");
