"use strict";

const ALERT_TITLE_PREFIX = "Windows release has no downloads: ";
const RELEASE_ASSET_GRACE_PERIOD_MS = 2 * 60 * 60 * 1000;
const WINDOWS_WORKFLOW_FILE = "windows-installer.yml";
const WINDOWS_ASSET_PATTERN =
  /^Tischtennis-Turnier-.+-x64-(?:signed|unsigned)\.(?:exe|zip)(?:\.sha256)?$/;

async function withApiError(core, operation, request) {
  try {
    return await request();
  } catch (error) {
    const message = `Unable to ${operation}: ${error?.message || String(error)}`;
    core.error?.(message);
    throw new Error(message, { cause: error });
  }
}

function getExpectedWindowsAssets(assets) {
  const assetNames = new Set(assets.map((asset) => asset.name));
  const candidateNames = assets
    .map((asset) => asset.name)
    .filter((name) => WINDOWS_ASSET_PATTERN.test(name));
  const bases = [...new Set(
    candidateNames.map((name) => name.replace(/\.(?:exe|zip)(?:\.sha256)?$/, "")),
  )];

  for (const base of bases) {
    const expected = [
      `${base}.exe`,
      `${base}.exe.sha256`,
      `${base}.zip`,
      `${base}.zip.sha256`,
    ];
    const missing = expected.filter((name) => !assetNames.has(name));
    if (missing.length === 0) return { complete: true, missing: [] };
  }

  if (bases.length === 0) {
    return {
      complete: false,
      missing: ["Windows installer, ZIP build, and both SHA-256 files"],
    };
  }

  const expected = [
    `${bases[0]}.exe`,
    `${bases[0]}.exe.sha256`,
    `${bases[0]}.zip`,
    `${bases[0]}.zip.sha256`,
  ];
  return {
    complete: false,
    missing: expected.filter((name) => !assetNames.has(name)),
  };
}

async function syncWindowsReleaseDownloadAlert({
  github,
  core,
  owner,
  repo,
  tag,
  releaseUrl,
  runUrl,
  maintainerMention,
}) {
  const releaseResponse = await withApiError(
    core,
    `fetch release ${tag}`,
    () => github.rest.repos.getReleaseByTag({ owner, repo, tag }),
  );
  const release = releaseResponse.data;
  const assets = await withApiError(
    core,
    `list assets for release ${tag}`,
    () => github.paginate(
      github.rest.repos.listReleaseAssets,
      { owner, repo, release_id: release.id, per_page: 100 },
      (response) => response.data,
    ),
  );
  const { complete, missing } = getExpectedWindowsAssets(assets);
  const shouldAlert = !complete;
  const title = `${ALERT_TITLE_PREFIX}${tag}`;
  const allIssues = await withApiError(
    core,
    "list repository issues",
    () => github.paginate(github.rest.issues.listForRepo, {
      owner,
      repo,
      state: "all",
      per_page: 100,
    }),
  );
  const alerts = allIssues.filter(
    (issue) => !issue.pull_request && issue.title === title,
  );
  const openAlerts = alerts.filter((issue) => issue.state === "open");

  if (!shouldAlert) {
    for (const issue of openAlerts) {
      await github.rest.issues.update({
        owner,
        repo,
        issue_number: issue.number,
        state: "closed",
      });
    }
    core.info(`Windows downloads are present for release ${tag}.`);
    return;
  }

  const maintainer = maintainerMention || `@${owner}`;
  const latestRun = await getLatestWindowsReleaseRun({
    github,
    core,
    owner,
    repo,
    tag,
  });
  const latestRunUrl = latestRun?.html_url || runUrl;
  const reason = `The release is missing expected Windows asset(s): ${missing.join(", ")}.`;
  const body = [
    `${maintainer} The published Windows release does not have a verified set of downloads.`,
    "",
    reason,
    "",
    `[View the release](${releaseUrl})`,
    `[View the workflow run](${latestRunUrl})`,
  ].join("\n");
  const alert = openAlerts[0] || alerts[0];

  if (alert) {
    for (const duplicate of openAlerts.filter(
      (issue) => issue.number !== alert.number,
    )) {
      await github.rest.issues.update({
        owner,
        repo,
        issue_number: duplicate.number,
        state: "closed",
      });
    }
    await github.rest.issues.update({
      owner,
      repo,
      issue_number: alert.number,
      body,
      ...(alert.state === "closed" ? { state: "open" } : {}),
    });
    core.info(`Updated the Windows download alert for ${tag}.`);
    return;
  }

  await github.rest.issues.create({ owner, repo, title, body });
  core.info(`Created the Windows download alert for ${tag}.`);
}

async function getLatestWindowsReleaseRun({ github, core, owner, repo, tag }) {
  if (!github.rest.actions?.listWorkflowRuns) return null;
  const runs = await withApiError(
    core,
    `list Windows release workflow runs for ${tag}`,
    () => github.paginate(
      github.rest.actions.listWorkflowRuns,
      {
        owner,
        repo,
        workflow_id: WINDOWS_WORKFLOW_FILE,
        branch: tag,
        event: "release",
        per_page: 100,
      },
      (response) => response.data.workflow_runs,
    ),
  );
  return runs
    .filter((run) => run.event === "release" && run.head_branch === tag)
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))[0] || null;
}

async function checkStaleWindowsReleases({
  github,
  core,
  owner,
  repo,
  runUrl,
  now = Date.now(),
  gracePeriodMs = RELEASE_ASSET_GRACE_PERIOD_MS,
  maintainerMention,
}) {
  const releases = await withApiError(
    core,
    "list releases",
    () => github.paginate(
      github.rest.repos.listReleases,
      { owner, repo, per_page: 100 },
      (response) => response.data,
    ),
  );
  const staleReleases = releases.filter((release) => {
    if (release.draft || !release.published_at) return false;
    const publishedAt = Date.parse(release.published_at);
    return Number.isFinite(publishedAt) && now - publishedAt >= gracePeriodMs;
  });

  for (const release of staleReleases) {
    await syncWindowsReleaseDownloadAlert({
      github,
      core,
      owner,
      repo,
      tag: release.tag_name,
      releaseUrl: release.html_url,
      runUrl,
      maintainerMention,
    });
  }

  core.info(`Checked ${staleReleases.length} published Windows release(s) past the asset grace period.`);
  return staleReleases.length;
}

module.exports = {
  ALERT_TITLE_PREFIX,
  RELEASE_ASSET_GRACE_PERIOD_MS,
  getExpectedWindowsAssets,
  syncWindowsReleaseDownloadAlert,
  checkStaleWindowsReleases,
};
