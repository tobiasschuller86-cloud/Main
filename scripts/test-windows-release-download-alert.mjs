import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  ALERT_TITLE_PREFIX,
  RELEASE_ASSET_GRACE_PERIOD_MS,
  getExpectedWindowsAssets,
  syncWindowsReleaseDownloadAlert,
  checkStaleWindowsReleases,
} = require("./windows-release-download-alert.cjs");

const completeAssets = [
  { name: "Tischtennis-Turnier-2.0.0-x64-unsigned.exe" },
  { name: "Tischtennis-Turnier-2.0.0-x64-unsigned.exe.sha256" },
  { name: "Tischtennis-Turnier-2.0.0-x64-unsigned.zip" },
  { name: "Tischtennis-Turnier-2.0.0-x64-unsigned.zip.sha256" },
];

assert.deepEqual(getExpectedWindowsAssets(completeAssets), {
  complete: true,
  missing: [],
});
assert.deepEqual(
  getExpectedWindowsAssets(completeAssets.slice(0, 3)),
  {
    complete: false,
    missing: ["Tischtennis-Turnier-2.0.0-x64-unsigned.zip.sha256"],
  },
);
assert.deepEqual(getExpectedWindowsAssets([]), {
  complete: false,
  missing: ["Windows installer, ZIP build, and both SHA-256 files"],
});

function createGitHub({
  assets = [],
  issues = [],
  runs,
  releases = [],
  failures = {},
} = {}) {
  const created = [];
  const updates = [];
  const releasePages = [];
  const inspectedReleaseTags = [];
  let currentAssets = assets;
  let currentRuns = runs || [
    {
      event: "release",
      head_branch: "v2.0.0",
      created_at: "2026-12-18T10:00:00Z",
      html_url: "https://example.test/actions/runs/101",
    },
  ];
  const failIfRequested = (name, page) => {
    const failure = failures[name];
    if (!failure || (failure.page && failure.page !== page)) return;
    throw new Error(failure.message || String(failure));
  };
  const pageOf = (items, page = 1, per_page = 100) =>
    items.slice((page - 1) * per_page, page * per_page);
  const github = {
    rest: {
      repos: {
        getReleaseByTag: async ({ tag }) => {
          failIfRequested("getReleaseByTag", 1);
          inspectedReleaseTags.push(tag);
          return {
            data: { id: 77, tag_name: tag, html_url: `https://example.test/releases/${tag}` },
          };
        },
        listReleaseAssets: async ({ page, per_page }) => {
          failIfRequested("listReleaseAssets", page || 1);
          return { data: pageOf(currentAssets, page, per_page) };
        },
        listReleases: async ({ page, per_page }) => {
          failIfRequested("listReleases", page || 1);
          releasePages.push(page || 1);
          return { data: pageOf(releases, page, per_page) };
        },
      },
      actions: {
        listWorkflowRuns: async ({ page, per_page }) => {
          failIfRequested("listWorkflowRuns", page || 1);
          return { data: { workflow_runs: pageOf(currentRuns, page, per_page) } };
        },
      },
      issues: {
        listForRepo: async ({ page, per_page }) => {
          failIfRequested("listForRepo", page || 1);
          return { data: pageOf(issues, page, per_page) };
        },
        update: async ({ issue_number, ...changes }) => {
          updates.push({ issue_number, ...changes });
          Object.assign(
            issues.find((issue) => issue.number === issue_number),
            changes,
          );
        },
        create: async (issue) => {
          const createdIssue = {
            number: issues.reduce((maximum, item) => Math.max(maximum, item.number), 0) + 1,
            state: "open",
            ...issue,
          };
          created.push(createdIssue);
          issues.push(createdIssue);
        },
      },
    },
    paginate: async (endpoint, parameters, mapResponse) => {
      const results = [];
      const perPage = parameters.per_page || 100;
      for (let page = 1; ; page += 1) {
        const response = await endpoint({ ...parameters, page });
        const items = mapResponse ? mapResponse(response) : response.data;
        results.push(...items);
        if (items.length < perPage) return results;
      }
    },
  };
  return {
    github,
    created,
    updates,
    issues,
    releasePages,
    inspectedReleaseTags,
    setAssets(nextAssets) {
      currentAssets = nextAssets;
    },
    setRuns(nextRuns) {
      currentRuns = nextRuns;
    },
  };
}

const args = {
  core: { info() {} },
  owner: "test-owner",
  repo: "test-repo",
  tag: "v2.0.0",
  releaseUrl: "https://example.test/releases/v2.0.0",
  runUrl: "https://example.test/actions/runs/101",
  maintainerMention: "@release-team",
};
const alertTitle = `${ALERT_TITLE_PREFIX}${args.tag}`;

const incomplete = createGitHub({
  assets: completeAssets.slice(0, 3),
  issues: [
    { number: 10, title: alertTitle, state: "open", body: "Older alert" },
    { number: 11, title: alertTitle, state: "open", body: "Duplicate alert" },
    { number: 12, title: "Unrelated alert", state: "open", body: "Keep open" },
  ],
});
await syncWindowsReleaseDownloadAlert({
  ...args,
  github: incomplete.github,
  publishResult: "success",
});
assert.equal(incomplete.created.length, 0, "A matching alert was duplicated.");
assert.equal(incomplete.issues[0].state, "open");
assert.match(incomplete.issues[0].body, /missing expected Windows asset/);
assert.match(incomplete.issues[0].body, /releases\/v2\.0\.0/);
assert.match(incomplete.issues[0].body, /actions\/runs\/101/);
assert.equal(incomplete.issues[1].state, "closed", "Duplicate alert was not closed.");
assert.equal(incomplete.issues[2].state, "open", "An unrelated issue was changed.");

incomplete.setRuns([
  {
    event: "release",
    head_branch: args.tag,
    created_at: "2026-12-18T09:00:00Z",
    html_url: "https://example.test/actions/runs/100",
  },
  {
    event: "release",
    head_branch: args.tag,
    created_at: "2026-12-18T11:00:00Z",
    html_url: "https://example.test/actions/runs/102",
  },
]);
await syncWindowsReleaseDownloadAlert({
  ...args,
  runUrl: "https://example.test/actions/runs/102",
  github: incomplete.github,
  publishResult: "success",
});
assert.equal(incomplete.created.length, 0, "A repeated event created a duplicate.");
assert.equal(
  incomplete.issues.filter(
    (issue) => issue.title === alertTitle && issue.state === "open",
  ).length,
  1,
  "Repeated events must leave one open alert.",
);
assert.match(incomplete.issues[0].body, /actions\/runs\/102/);
assert.doesNotMatch(incomplete.issues[0].body, /actions\/runs\/100/);

incomplete.setAssets(completeAssets);
await syncWindowsReleaseDownloadAlert({
  ...args,
  github: incomplete.github,
  publishResult: "success",
});
assert.equal(incomplete.issues[0].state, "closed", "Complete assets did not close the alert.");

const failed = createGitHub({ assets: completeAssets });
await syncWindowsReleaseDownloadAlert({
  ...args,
  github: failed.github,
  publishResult: "success",
  workflowFailed: true,
});
assert.equal(
  failed.created.length,
  0,
  "A failed workflow must not alert when all expected downloads are present.",
);

const failedWithoutAssets = createGitHub({ assets: [] });
await syncWindowsReleaseDownloadAlert({
  ...args,
  github: failedWithoutAssets.github,
  publishResult: "failure",
  workflowFailed: true,
});
assert.equal(failedWithoutAssets.created.length, 1);
assert.match(failedWithoutAssets.created[0].body, /missing expected Windows asset/);
assert.match(failedWithoutAssets.created[0].body, /actions\/runs\/101/);

const recovered = createGitHub({
  assets: completeAssets,
  issues: [
    { number: 20, title: alertTitle, state: "open", body: "Old alert" },
  ],
});
await syncWindowsReleaseDownloadAlert({
  ...args,
  github: recovered.github,
  publishResult: "success",
});
assert.equal(recovered.issues[0].state, "closed", "A successful upload did not resolve the alert.");

const reopened = createGitHub({
  assets: [],
  issues: [
    { number: 30, title: alertTitle, state: "closed", body: "Resolved alert" },
  ],
});
await syncWindowsReleaseDownloadAlert({
  ...args,
  github: reopened.github,
  publishResult: "skipped",
});
assert.equal(reopened.created.length, 0, "A closed alert was replaced instead of reopened.");
assert.equal(reopened.issues[0].state, "open");

const olderFailureAfterSuccess = createGitHub({
  assets: completeAssets,
  issues: [
    {
      number: 40,
      title: alertTitle,
      state: "open",
      body: "Resolved from the newer upload\n\n[View the workflow run](https://example.test/actions/runs/202)",
    },
  ],
  runs: [
    {
      event: "release",
      head_branch: args.tag,
      created_at: "2026-12-18T07:00:00Z",
      html_url: "https://example.test/actions/runs/302",
    },
    {
      event: "release",
      head_branch: args.tag,
      created_at: "2026-12-18T12:00:00Z",
      html_url: "https://example.test/actions/runs/202",
    },
    {
      event: "release",
      head_branch: args.tag,
      created_at: "2026-12-18T09:00:00Z",
      html_url: "https://example.test/actions/runs/101",
    },
  ],
});
const newerSuccessBody = olderFailureAfterSuccess.issues[0].body;
await syncWindowsReleaseDownloadAlert({
  ...args,
  github: olderFailureAfterSuccess.github,
  runUrl: "https://example.test/actions/runs/202",
  publishResult: "success",
});
assert.equal(olderFailureAfterSuccess.issues[0].state, "closed");
await syncWindowsReleaseDownloadAlert({
  ...args,
  github: olderFailureAfterSuccess.github,
  runUrl: "https://example.test/actions/runs/101",
  publishResult: "failure",
  workflowFailed: true,
});
assert.equal(
  olderFailureAfterSuccess.issues[0].state,
  "closed",
  "A late older failure reopened a resolved alert.",
);
assert.equal(
  olderFailureAfterSuccess.issues[0].body,
  newerSuccessBody,
  "A late older failure regressed the resolved alert body.",
);
assert.match(olderFailureAfterSuccess.issues[0].body, /actions\/runs\/202/);
assert.doesNotMatch(olderFailureAfterSuccess.issues[0].body, /actions\/runs\/101/);

const stalePublishedAt = "2026-12-18T08:00:00Z";
const staleCheck = createGitHub({
  assets: [],
  releases: [
    {
      id: 77,
      tag_name: args.tag,
      html_url: args.releaseUrl,
      published_at: stalePublishedAt,
      draft: false,
    },
    {
      id: 78,
      tag_name: "v2.1.0",
      html_url: "https://example.test/releases/v2.1.0",
      published_at: "2026-12-18T11:55:00Z",
      draft: false,
    },
    {
      id: 79,
      tag_name: "v2.2.0",
      html_url: "https://example.test/releases/v2.2.0",
      published_at: stalePublishedAt,
      draft: true,
    },
  ],
  runs: [
    {
      event: "release",
      head_branch: args.tag,
      created_at: "2026-12-18T09:00:00Z",
      html_url: "https://example.test/actions/runs/303",
    },
  ],
});
const checkedCount = await checkStaleWindowsReleases({
  github: staleCheck.github,
  core: { info() {} },
  owner: args.owner,
  repo: args.repo,
  runUrl: "https://example.test/actions/runs/404",
  now: Date.parse("2026-12-18T12:00:00Z"),
  gracePeriodMs: RELEASE_ASSET_GRACE_PERIOD_MS,
});
assert.equal(checkedCount, 1, "The scheduled check included a recent or draft release.");
assert.equal(staleCheck.created.length, 1);
assert.match(staleCheck.created[0].body, /releases\/v2\.0\.0/);
assert.match(staleCheck.created[0].body, /actions\/runs\/303/);
assert.doesNotMatch(staleCheck.created[0].body, /actions\/runs\/302/);

const pagedStaleCheck = createGitHub({
  assets: [],
  releases: [
    ...Array.from({ length: 100 }, (_, index) => ({
      id: index + 100,
      tag_name: `v1.${index}.0`,
      html_url: `https://example.test/releases/v1.${index}.0`,
      published_at: "2026-12-18T11:55:00Z",
      draft: false,
    })),
    {
      id: 900,
      tag_name: "v3.0.0",
      html_url: "https://example.test/releases/v3.0.0",
      published_at: stalePublishedAt,
      draft: false,
    },
    {
      id: 901,
      tag_name: "v3.1.0-draft",
      html_url: "https://example.test/releases/v3.1.0-draft",
      published_at: stalePublishedAt,
      draft: true,
    },
    {
      id: 902,
      tag_name: "v3.2.0",
      html_url: "https://example.test/releases/v3.2.0",
      published_at: "2026-12-18T11:55:00Z",
      draft: false,
    },
  ],
});
const pagedCheckedCount = await checkStaleWindowsReleases({
  github: pagedStaleCheck.github,
  core: { info() {} },
  owner: args.owner,
  repo: args.repo,
  runUrl: args.runUrl,
  now: Date.parse("2026-12-18T12:00:00Z"),
  gracePeriodMs: RELEASE_ASSET_GRACE_PERIOD_MS,
});
assert.equal(pagedCheckedCount, 1, "A stale release on a later page was not selected.");
assert.deepEqual(
  pagedStaleCheck.releasePages,
  [1, 2],
  "The scheduled check did not fetch the later release page.",
);
assert.deepEqual(
  pagedStaleCheck.inspectedReleaseTags,
  ["v3.0.0"],
  "The scheduled check inspected a recent or draft release.",
);
assert.equal(pagedStaleCheck.created.length, 1);
assert.equal(
  pagedStaleCheck.created[0].title,
  `${ALERT_TITLE_PREFIX}v3.0.0`,
  "The stale release on the later page did not receive an alert.",
);
assert.match(pagedStaleCheck.created[0].body, /missing expected Windows asset/);

async function assertListingFailurePreservesAlert({
  failureName,
  expectedMessage,
  assets = [],
  releases,
  checkScheduled = false,
}) {
  const issue = {
    number: 70,
    title: alertTitle,
    state: "open",
    body: "Existing alert body",
  };
  const fixture = createGitHub({
    assets,
    issues: [issue],
    releases,
    failures: { [failureName]: "simulated API outage" },
  });
  const reportedErrors = [];
  const failingArgs = {
    ...args,
    github: fixture.github,
    core: { info() {}, error(message) { reportedErrors.push(message); } },
  };
  const operation = checkScheduled =>
    checkScheduled
      ? checkStaleWindowsReleases({
          ...failingArgs,
          now: Date.parse("2026-12-18T12:00:00Z"),
          gracePeriodMs: RELEASE_ASSET_GRACE_PERIOD_MS,
        })
      : syncWindowsReleaseDownloadAlert(failingArgs);

  await assert.rejects(operation(checkScheduled), new RegExp(expectedMessage));
  assert.equal(issue.state, "open", `${failureName} failure incorrectly closed an alert.`);
  assert.equal(issue.body, "Existing alert body");
  assert.deepEqual(fixture.updates, [], `${failureName} failure changed alert state.`);
  assert.equal(reportedErrors.length, 1, `${failureName} failure was not reported.`);
  assert.match(reportedErrors[0], new RegExp(expectedMessage));
}

await assertListingFailurePreservesAlert({
  failureName: "listReleaseAssets",
  expectedMessage: "list assets for release v2\\.0\\.0",
});
await assertListingFailurePreservesAlert({
  failureName: "listForRepo",
  expectedMessage: "list repository issues",
  assets: completeAssets,
});
await assertListingFailurePreservesAlert({
  failureName: "listWorkflowRuns",
  expectedMessage: "list Windows release workflow runs for v2\\.0\\.0",
});
await assertListingFailurePreservesAlert({
  failureName: "listReleases",
  expectedMessage: "list releases",
  releases: [],
  checkScheduled: true,
});

const workflow = readFileSync(
  new URL("../.github/workflows/windows-installer.yml", import.meta.url),
  "utf8",
);
assert.match(workflow, /notify-missing-windows-release-downloads:[\s\S]*?if: always\(\) && github\.event_name == 'release'/);
assert.match(workflow, /windows-release-download-alert\.cjs/);
assert.match(workflow, /cron: "\*\/15 \* \* \* \*"/);
assert.match(workflow, /scheduled-release-download-check:[\s\S]*?checkStaleWindowsReleases/);
assert.match(workflow, /actions: read[\s\S]*?issues: write/);

console.log("Passed missing Windows release download alert checks.");
