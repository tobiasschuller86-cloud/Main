#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <release-tag> <asset-directory>" >&2
  exit 2
fi

release_tag="$1"
asset_directory="$2"
asset_directory="$(cd "$asset_directory" && pwd)"
installer_files=("$asset_directory"/Tischtennis-Turnier-*-x64-*.exe)
zip_files=("$asset_directory"/Tischtennis-Turnier-*-x64-*.zip)

if [[ ${#installer_files[@]} -ne 1 || ! -f "${installer_files[0]}" ]]; then
  echo "Expected exactly one Windows installer, found ${#installer_files[@]}." >&2
  exit 1
fi
if [[ ${#zip_files[@]} -ne 1 || ! -f "${zip_files[0]}" ]]; then
  echo "Expected exactly one Windows ZIP build, found ${#zip_files[@]}." >&2
  exit 1
fi

installer="${installer_files[0]}"
zip_build="${zip_files[0]}"
installer_name="$(basename "$installer")"
zip_name="$(basename "$zip_build")"
release_version="${release_tag#v}"
if [[ ! "$installer_name" =~ ^Tischtennis-Turnier-(.+)-x64-(signed|unsigned)\.exe$ ]]; then
  echo "Could not determine the Windows installer version from its filename: $installer_name" >&2
  exit 1
fi
installer_version="${BASH_REMATCH[1]}"
if [[ ! "$zip_name" =~ ^Tischtennis-Turnier-(.+)-x64-(signed|unsigned)\.zip$ ]]; then
  echo "Could not determine the Windows ZIP version from its filename: $zip_name" >&2
  exit 1
fi
zip_version="${BASH_REMATCH[1]}"
if [[ "$installer_version" != "$release_version" ]]; then
  echo "The Windows installer version ($installer_version) does not match release tag $release_tag." >&2
  exit 1
fi
if [[ "$zip_version" != "$installer_version" ]]; then
  echo "The Windows ZIP version ($zip_version) does not match installer version ($installer_version)." >&2
  exit 1
fi
if [[ "$zip_version" != "$release_version" ]]; then
  echo "The Windows ZIP version ($zip_version) does not match release tag $release_tag." >&2
  exit 1
fi
if [[ "${installer_name%.exe}" != "${zip_name%.zip}" ]]; then
  echo "The Windows installer and ZIP do not have matching signing labels." >&2
  exit 1
fi
installer_checksum_name="$installer_name.sha256"
zip_checksum_name="$zip_name.sha256"

if ! unzip -tqq "$zip_build"; then
  echo "The standalone Windows ZIP is damaged or unreadable: $zip_name." >&2
  exit 1
fi

verify_windows_attestation() {
  local asset_path="$1"
  local output
  local attempt
  local max_attempts=3
  local retry_delay_seconds=2
  local lowered_output
  local transient_failure
  local http_status

  for ((attempt = 1; attempt <= max_attempts; attempt++)); do
    if output="$(gh attestation verify "$asset_path" \
      --repo "$GITHUB_REPOSITORY" \
      --signer-workflow "$GITHUB_REPOSITORY/.github/workflows/windows-installer.yml" 2>&1)"; then
      [[ -z "$output" ]] || printf '%s\n' "$output"
      return 0
    else
      local verify_status=$?
    fi

    lowered_output="${output,,}"
    transient_failure=false
    case "$lowered_output" in
      *"no attestations found"*|\
      *"no attestations were found"*|\
      *"attestation not found"*|\
      *"temporarily unavailable"*|\
      *"temporary failure"*|\
      *"timed out"*|\
      *"connection reset"*|\
      *"connection refused"*|\
      *"could not resolve"*|\
      *"unexpected eof"*|\
      *"rate limit exceeded"*|\
      *"secondary rate limit"*)
        transient_failure=true
        ;;
    esac
    if [[ "$lowered_output" =~ http[^0-9]*([0-9]{3}) ]]; then
      http_status="${BASH_REMATCH[1]}"
      if [[ "$http_status" == 404 || "$http_status" == 429 || "$http_status" =~ ^5[0-9]{2}$ ]]; then
        transient_failure=true
      fi
    fi
    if [[ "$transient_failure" != true ]]; then
      [[ -z "$output" ]] || printf '%s\n' "$output" >&2
      return "$verify_status"
    fi

    if ((attempt == max_attempts)); then
      [[ -z "$output" ]] || printf '%s\n' "$output" >&2
      echo "Windows attestation verification for $(basename "$asset_path") failed after $max_attempts attempts." >&2
      return "$verify_status"
    fi

    echo "Windows attestation for $(basename "$asset_path") is not available yet; retrying in ${retry_delay_seconds}s (attempt $((attempt + 1))/$max_attempts)." >&2
    sleep "$retry_delay_seconds"
  done
}

close_release_download_alert() {
  local issue_number
  local issue_numbers
  issue_numbers="$(
    WINDOWS_RELEASE_ALERT_TITLE="$release_alert_title" \
      gh api --paginate "repos/$GITHUB_REPOSITORY/issues?state=open&per_page=100" \
        --jq '.[] | select(.title == env.WINDOWS_RELEASE_ALERT_TITLE) | .number'
  )"
  while IFS= read -r issue_number; do
    [[ -n "$issue_number" ]] || continue
    gh api --method PATCH "repos/$GITHUB_REPOSITORY/issues/$issue_number" \
      -F state=closed > /dev/null
  done <<< "$issue_numbers"
}

close_release_recovery_alert() {
  local issue_number
  local issue_numbers
  local alert_title
  local recovery_alert_title="Windows release remains hidden: $release_tag"
  local legacy_alert_title="Windows release asset recovery failed: $release_tag"
  for alert_title in "$recovery_alert_title" "$legacy_alert_title"; do
    issue_numbers="$(
      WINDOWS_RELEASE_ALERT_TITLE="$alert_title" \
        gh api --paginate "repos/$GITHUB_REPOSITORY/issues?state=open&per_page=100" \
          --jq '.[] | select(.title == env.WINDOWS_RELEASE_ALERT_TITLE) | .number'
    )"
    while IFS= read -r issue_number; do
      [[ -n "$issue_number" ]] || continue
      gh api --method PATCH "repos/$GITHUB_REPOSITORY/issues/$issue_number" \
        -F state=closed > /dev/null
    done <<< "$issue_numbers"
  done
}

bash "$(dirname "$0")/verify-windows-release-assets.sh" \
  "$asset_directory" \
  "$installer_name" \
  "$zip_name" \
  "$installer_checksum_name" \
  "$zip_checksum_name"

release_id="$(gh api "repos/$GITHUB_REPOSITORY/releases/tags/$release_tag" --jq '.id')"
release_endpoint="repos/$GITHUB_REPOSITORY/releases/$release_id"
release_draft="$(gh api "$release_endpoint" --jq '.draft')"
assets_endpoint="repos/$GITHUB_REPOSITORY/releases/$release_id/assets"
asset_endpoint="repos/$GITHUB_REPOSITORY/releases/assets"
release_alert_title="Windows release has no downloads: $release_tag"
temporary_directory="$(mktemp -d)"
backup_directory="$temporary_directory/previous"
verification_directory="$temporary_directory/verified"
mkdir -p "$backup_directory" "$verification_directory"
transaction_started=false
draft_publication_started=false
first_release_cleanup_failed=false
release_visibility_recovery_failed=false

is_windows_candidate() {
  [[ "$1" =~ ^Tischtennis-Turnier-.*-x64.*\.(exe|zip)(\.sha256)?$ ]]
}

is_recognized_windows_asset() {
  [[ "$1" =~ ^Tischtennis-Turnier-.+-x64(-(signed|unsigned))?\.(exe|zip)(\.sha256)?$ ]]
}

load_release_assets() {
  local rows
  if ! rows="$(gh api --paginate "$assets_endpoint" --jq '.[] | [.id, .name, .browser_download_url] | @tsv')"; then
    echo "Failed to fetch the complete GitHub release asset listing." >&2
    return 1
  fi
  RELEASE_ASSETS=()
  if [[ -n "$rows" ]]; then
    mapfile -t RELEASE_ASSETS <<< "$rows"
  fi
}

public_url_for_asset_name() {
  local wanted_name="$1"
  local row asset_id asset_name public_url
  for row in "${RELEASE_ASSETS[@]}"; do
    IFS=$'\t' read -r asset_id asset_name public_url <<< "$row"
    if [[ "$asset_name" == "$wanted_name" && "$public_url" == https://github.com/* ]]; then
      printf '%s' "$public_url"
      return 0
    fi
  done
  echo "The GitHub release did not provide a public download URL for asset: $wanted_name" >&2
  return 1
}

verify_public_windows_zip() {
  local standalone_zip_count=0
  local row asset_id asset_name public_url
  local zip_url checksum_url
  for row in "${RELEASE_ASSETS[@]}"; do
    IFS=$'\t' read -r asset_id asset_name public_url <<< "$row"
    if [[ "$asset_name" =~ ^Tischtennis-Turnier-.*-x64(-(signed|unsigned))?\.zip$ ]]; then
      standalone_zip_count=$((standalone_zip_count + 1))
    fi
  done
  zip_url="$(public_url_for_asset_name "$zip_name")"
  checksum_url="$(public_url_for_asset_name "$zip_checksum_name")"
  bash "$(dirname "$0")/verify-windows-release-assets.sh" \
    --public-download \
    "$zip_url" \
    "$checksum_url" \
    "$zip_name" \
    "$zip_checksum_name" \
    "$standalone_zip_count"
}

verify_public_windows_installer() {
  local installer_url checksum_url
  installer_url="$(public_url_for_asset_name "$installer_name")"
  checksum_url="$(public_url_for_asset_name "$installer_checksum_name")"
  bash "$(dirname "$0")/verify-windows-release-assets.sh" \
    --public-installer-download \
    "$installer_url" \
    "$checksum_url" \
    "$installer_name" \
    "$installer_checksum_name"
}

asset_id_for_name() {
  local wanted_name="$1"
  local row asset_id asset_name public_url
  for row in "${RELEASE_ASSETS[@]}"; do
    IFS=$'\t' read -r asset_id asset_name public_url <<< "$row"
    if [[ "$asset_name" == "$wanted_name" ]]; then
      printf '%s' "$asset_id"
      return 0
    fi
  done
  return 1
}

download_asset() {
  local asset_id="$1"
  local destination="$2"
  gh api "$asset_endpoint/$asset_id" -H "Accept: application/octet-stream" > "$destination"
}

rollback_release_assets() {
  local rollback_failed=false
  local row asset_id asset_name public_url
  local previous_asset
  local previous_asset_count=0
  for previous_asset in "$backup_directory"/*; do
    [[ -f "$previous_asset" ]] || continue
    previous_asset_count=$((previous_asset_count + 1))
  done

  if ! gh api --method PATCH "$release_endpoint" -F draft=true > /dev/null; then
    rollback_failed=true
    release_visibility_recovery_failed=true
    echo "ERROR: GitHub rejected the request to hide the failed Windows release. The release may still be publicly visible; manual attention is required to hide it before repairing its assets." >&2
  fi
  load_release_assets || rollback_failed=true
  if [[ "$rollback_failed" != true ]]; then
    for row in "${RELEASE_ASSETS[@]}"; do
      IFS=$'\t' read -r asset_id asset_name public_url <<< "$row"
      if is_recognized_windows_asset "$asset_name"; then
        if ! gh api --method DELETE "$asset_endpoint/$asset_id"; then
          rollback_failed=true
          if ((previous_asset_count == 0)); then
            first_release_cleanup_failed=true
          fi
        fi
      fi
    done
  fi

  for previous_asset in "$backup_directory"/*; do
    [[ -f "$previous_asset" ]] || continue
    [[ "$release_visibility_recovery_failed" != true ]] || break
    gh release upload "$release_tag" "$previous_asset" --clobber || rollback_failed=true
  done

  if [[ "$rollback_failed" == true ]]; then
    if [[ "$first_release_cleanup_failed" == true ]]; then
      echo "ERROR: Windows release publication failed and cleanup could not remove every partial Windows file. One or more files may remain attached to the hidden draft; remove them or rerun the release workflow to repair the asset set." >&2
    else
      echo "ERROR: Windows release publication failed and the previous asset set could not be fully restored. The release may be incomplete; repair the release assets before retrying." >&2
    fi
    return 1
  fi

  load_release_assets || return 1
  for previous_asset in "$backup_directory"/*; do
    [[ -f "$previous_asset" ]] || continue
    local previous_name
    previous_name="$(basename "$previous_asset")"
    asset_id="$(asset_id_for_name "$previous_name")" || {
      echo "ERROR: Rollback did not restore Windows release asset: $previous_name" >&2
      return 1
    }
    local restored_path="$verification_directory/$previous_name"
    download_asset "$asset_id" "$restored_path" || return 1
    if ! cmp -s "$previous_asset" "$restored_path"; then
      echo "ERROR: Rollback restored different bytes for Windows release asset: $previous_name" >&2
      return 1
    fi
  done
  echo "Restored the previous Windows release asset set." >&2
}

on_exit() {
  local exit_status=$?
  local recovery_failed=false
  trap - EXIT
  if [[ "$transaction_started" == true ]]; then
    if ! rollback_release_assets; then
      if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
        printf 'recovery-failed=true\n' >> "$GITHUB_OUTPUT" ||
          echo "WARNING: Could not report the Windows release recovery failure to GitHub Actions." >&2
        if [[ "$release_visibility_recovery_failed" == true ]]; then
          printf 'recovery-failure=release-visibility\n' >> "$GITHUB_OUTPUT" ||
            echo "WARNING: Could not report the release visibility recovery failure to GitHub Actions." >&2
        fi
        if [[ "$first_release_cleanup_failed" == true ]]; then
          printf 'recovery-failure=first-release-cleanup\n' >> "$GITHUB_OUTPUT" ||
            echo "WARNING: Could not report the first-release cleanup failure to GitHub Actions." >&2
        fi
      fi
      exit_status=1
    fi
    if [[ "$release_visibility_recovery_failed" != true ]]; then
      if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
        printf 'release-hidden=true\n' >> "$GITHUB_OUTPUT" ||
          echo "WARNING: Could not report that the Windows release remains hidden to GitHub Actions." >&2
      fi
      if [[ "$exit_status" -ne 0 ]]; then
        echo "The GitHub release remains hidden as a draft. Use Re-run jobs on this workflow run to safely restore, verify, and republish the complete Windows asset set; do not publish it manually." >&2
      fi
    fi
  elif [[ "$draft_publication_started" == true && "$exit_status" -ne 0 ]]; then
    if ! gh api --method PATCH "$release_endpoint" -F draft=true > /dev/null; then
      recovery_failed=true
      release_visibility_recovery_failed=true
      echo "ERROR: Public verification failed and GitHub rejected the request to hide the release. The release may still be publicly visible; manual attention is required to hide it before repairing its assets." >&2
    else
      if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
        printf 'release-hidden=true\n' >> "$GITHUB_OUTPUT" ||
          echo "WARNING: Could not report that the Windows release remains hidden to GitHub Actions." >&2
      fi
      echo "Public verification failed; the complete Windows release remains hidden as a draft." >&2
    fi
    if [[ "$recovery_failed" == true ]]; then
      if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
        printf 'recovery-failed=true\n' >> "$GITHUB_OUTPUT" ||
          echo "WARNING: Could not report the Windows release recovery failure to GitHub Actions." >&2
        printf 'recovery-failure=release-visibility\n' >> "$GITHUB_OUTPUT" ||
          echo "WARNING: Could not report the release visibility recovery failure to GitHub Actions." >&2
      fi
      exit_status=1
    fi
  fi
  rm -rf "$temporary_directory"
  exit "$exit_status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

load_release_assets
release_asset_rows=("${RELEASE_ASSETS[@]}")
recognized_asset_count=0
for row in "${release_asset_rows[@]}"; do
  IFS=$'\t' read -r asset_id asset_name public_url <<< "$row"
  [[ -n "$asset_name" ]] || continue
  if is_windows_candidate "$asset_name" && ! is_recognized_windows_asset "$asset_name"; then
    echo "The release contains an unexpected Windows build asset: $asset_name" >&2
    exit 1
  fi
  if is_recognized_windows_asset "$asset_name"; then
    recognized_asset_count=$((recognized_asset_count + 1))
    if [[ "$asset_name" == */* || "$asset_name" == *$'\t'* ]]; then
      echo "The release contains an invalid Windows asset name: $asset_name" >&2
      exit 1
    fi
    download_asset "$asset_id" "$backup_directory/$asset_name"
  fi
done

current_set_matches=true
if [[ "$recognized_asset_count" -ne 4 ]]; then
  current_set_matches=false
else
  for file in "$installer" "$zip_build" "$installer.sha256" "$zip_build.sha256"; do
    asset_name="$(basename "$file")"
    previous_asset="$backup_directory/$asset_name"
    if [[ ! -f "$previous_asset" ]] || ! cmp -s "$file" "$previous_asset"; then
      current_set_matches=false
      break
    fi
  done
fi

# Publishing a draft raises another "published" event. Avoid toggling an
# already-current public release back to draft on that follow-up workflow run.
if [[ "$current_set_matches" == true ]]; then
  bash "$(dirname "$0")/verify-windows-release-assets.sh" \
    "$backup_directory" \
    "$installer_name" \
    "$zip_name" \
    "$installer_checksum_name" \
    "$zip_checksum_name"
  verify_windows_attestation "$backup_directory/$installer_name"
  verify_windows_attestation "$backup_directory/$zip_name"
  if [[ "$release_draft" == true ]]; then
    # Public URLs are only available after publishing. If either public check
    # fails, the exit handler hides this unchanged, complete release again.
    draft_publication_started=true
    gh api --method PATCH "$release_endpoint" -F draft=false > /dev/null
  fi
  verify_public_windows_zip
  verify_public_windows_installer
  draft_publication_started=false
  for file in "$installer" "$zip_build" "$installer.sha256" "$zip_build.sha256"; do
    echo "Unchanged Windows release asset: $(basename "$file")"
  done
  close_release_download_alert
  close_release_recovery_alert
  echo "Published and verified the complete Windows release asset set."
  exit 0
fi

# Published release assets are visible immediately, so make the release a
# draft before replacing any Windows files. An interrupted run then leaves
# the release unavailable rather than exposing a mixed asset set. A retry can
# update the draft and publish it once the complete set passes verification.
gh api --method PATCH "$release_endpoint" -F draft=true > /dev/null
transaction_started=true
for file in "$installer" "$zip_build" "$installer.sha256" "$zip_build.sha256"; do
  asset_name="$(basename "$file")"
  previous_asset="$backup_directory/$asset_name"
  if [[ -f "$previous_asset" ]] && cmp -s "$file" "$previous_asset"; then
    echo "Unchanged Windows release asset: $asset_name"
    continue
  fi
  gh release upload "$release_tag" "$file" --clobber
  echo "Updated Windows release asset: $asset_name"
done

# Remove only previously recognized Windows build outputs. Other release
# assets, including unrelated Tischtennis-Turnier downloads, are untouched.
load_release_assets
for row in "${RELEASE_ASSETS[@]}"; do
  IFS=$'\t' read -r asset_id asset_name public_url <<< "$row"
  [[ -n "$asset_name" ]] || continue
  if is_recognized_windows_asset "$asset_name" &&
    [[ "$asset_name" != "$installer_name" ]] &&
    [[ "$asset_name" != "$zip_name" ]] &&
    [[ "$asset_name" != "$installer_checksum_name" ]] &&
    [[ "$asset_name" != "$zip_checksum_name" ]]; then
    echo "Removing obsolete Windows release asset: $asset_name"
    gh api --method DELETE "$asset_endpoint/$asset_id"
  fi
done

load_release_assets
for asset_name in "$installer_name" "$zip_name" "$installer_checksum_name" "$zip_checksum_name"; do
  asset_id="$(asset_id_for_name "$asset_name")" || {
    echo "The published Windows release is missing asset: $asset_name" >&2
    exit 1
  }
  download_asset "$asset_id" "$verification_directory/$asset_name"
done

bash "$(dirname "$0")/verify-windows-release-assets.sh" \
  "$verification_directory" \
  "$installer_name" \
  "$zip_name" \
  "$installer_checksum_name" \
  "$zip_checksum_name"
verify_windows_attestation "$verification_directory/$installer_name"
verify_windows_attestation "$verification_directory/$zip_name"

for row in "${RELEASE_ASSETS[@]}"; do
  IFS=$'\t' read -r asset_id asset_name public_url <<< "$row"
  if is_recognized_windows_asset "$asset_name" &&
    [[ "$asset_name" != "$installer_name" ]] &&
    [[ "$asset_name" != "$zip_name" ]] &&
    [[ "$asset_name" != "$installer_checksum_name" ]] &&
    [[ "$asset_name" != "$zip_checksum_name" ]]; then
    echo "The published Windows release still contains obsolete asset: $asset_name" >&2
    exit 1
  fi
done

gh api --method PATCH "$release_endpoint" -F draft=false > /dev/null
load_release_assets
verify_public_windows_zip
verify_public_windows_installer
transaction_started=false
close_release_download_alert
close_release_recovery_alert
echo "Published and verified the complete Windows release asset set."
