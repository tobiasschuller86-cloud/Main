"use strict";

const ALERT_TITLE_PREFIX = "Windows release is missing signer metadata: ";
const WINDOWS_WORKFLOW_FILE = "windows-installer.yml";

async function isLatestReleaseRun({ github, owner, repo, tag, runId }) {
  if (!github.rest.actions?.listWorkflowRuns) {
    throw new Error("The GitHub Actions workflow-runs API is required to sync the alert.");
  }

  const runs = await github.paginate(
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
  );
  const latestRun =
    runs
      .filter((run) => run.event === "release" && run.head_branch === tag)
      .sort(
        (left, right) =>
          Date.parse(right.created_at) - Date.parse(left.created_at) ||
          Number(right.run_number) - Number(left.run_number),
      )[0] || null;

  return latestRun !== null && String(latestRun.id) === String(runId);
}

async function syncMissingWindowsReleaseSignerMetadataAlert({
  github,
  core,
  owner,
  repo,
  tag,
  runUrl,
  runId,
  maintainerMention,
  missing,
}) {
  if (!tag || !runUrl || !runId) {
    throw new Error(
      "A release tag, workflow URL, and workflow run ID are required to sync the alert.",
    );
  }

  if (!(await isLatestReleaseRun({ github, owner, repo, tag, runId }))) {
    core?.info(
      `Skipped signer metadata alert sync for superseded release run ${runId} (${tag}).`,
    );
    return;
  }

  const title = `${ALERT_TITLE_PREFIX}${tag}`;
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    owner,
    repo,
    state: "all",
    per_page: 100,
  });
  const alerts = issues.filter(
    (issue) => !issue.pull_request && issue.title === title,
  );
  const openAlerts = alerts.filter((issue) => issue.state === "open");

  if (!missing) {
    for (const issue of openAlerts) {
      await github.rest.issues.update({
        owner,
        repo,
        issue_number: issue.number,
        state: "closed",
      });
    }
    core?.info(`Resolved the signer metadata alert for release ${tag}.`);
    return;
  }

  const maintainer = maintainerMention || `@${owner}`;
  const body = [
    `${maintainer} The signed Windows release \`${tag}\` is missing publisher metadata required for release preflight.`,
    "",
    "The workflow stopped before attaching Windows release assets. Review the build output configuration and retry the release.",
    "",
    "This alert does not include certificate values or installer contents.",
    "",
    `[View the workflow run](${runUrl})`,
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
    core?.info(`Updated the signer metadata alert for release ${tag}.`);
    return;
  }

  await github.rest.issues.create({ owner, repo, title, body });
  core?.info(`Created the signer metadata alert for release ${tag}.`);
}

module.exports = {
  ALERT_TITLE_PREFIX,
  isLatestReleaseRun,
  syncMissingWindowsReleaseSignerMetadataAlert,
};
