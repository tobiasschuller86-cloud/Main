#!/usr/bin/env bash
set -euo pipefail

repo_root="$PWD"
publish_job="$(
  awk '
    /^  publish-release:$/ { in_publish_job = 1 }
    in_publish_job && /^  [^ ]/ && !/^  publish-release:$/ { exit }
    in_publish_job { print }
  ' "$repo_root/.github/workflows/windows-installer.yml"
)"
if [[ -z "$publish_job" ]] ||
  ! grep -Fq 'group: windows-release-assets-${{ github.event.release.tag_name }}' <<< "$publish_job"; then
  echo "Windows release publication must use a concurrency group scoped to its release tag." >&2
  exit 1
fi
if ! grep -Fq 'cancel-in-progress: false' <<< "$publish_job"; then
  echo "Windows release publication must queue reruns without cancelling the active publish." >&2
  exit 1
fi

test_directory="$(mktemp -d)"
concurrency_test_pids=()
concurrency_release_markers=()
cleanup_test_directory() {
  local marker pid
  for marker in "${concurrency_release_markers[@]}"; do
    [[ -n "$marker" ]] && : > "$marker"
  done
  for pid in "${concurrency_test_pids[@]}"; do
    wait "$pid" 2>/dev/null || true
  done
  rm -rf "$test_directory"
}
trap cleanup_test_directory EXIT
mock_bin="$test_directory/bin"
state_directory="$test_directory/release"
input_directory="$test_directory/current"
concurrency_lock_directory="$test_directory/concurrency-locks"
mkdir -p "$mock_bin" "$state_directory/files" "$input_directory" "$concurrency_lock_directory"

release_concurrency_group() {
  printf 'windows-release-assets-%s' "$1"
}

wait_for_marker() {
  local marker="$1"
  local attempt
  for attempt in $(seq 1 250); do
    [[ -f "$marker" ]] && return 0
    sleep 0.02
  done
  return 1
}

run_locked_publication() {
  local release_tag="$1"
  local started_marker="$2"
  local release_marker="$3"
  local group
  group="$(release_concurrency_group "$release_tag")"
  flock -x "$concurrency_lock_directory/$group" bash -c '
    printf "started\n" > "$1"
    for attempt in $(seq 1 250); do
      [[ -f "$2" ]] && exit 0
      sleep 0.02
    done
    echo "Timed out waiting for the mocked publication to be released." >&2
    exit 1
  ' _ "$started_marker" "$release_marker"
}

first_tag_group="$(release_concurrency_group v2.0.0)"
second_tag_group="$(release_concurrency_group v2.0.1)"
if [[ "$first_tag_group" == "$second_tag_group" ]]; then
  echo "Different Windows release tags mapped to the same publication concurrency group." >&2
  exit 1
fi

first_tag_started="$test_directory/first-tag-started"
first_tag_release="$test_directory/first-tag-release"
second_tag_started="$test_directory/second-tag-started"
second_tag_release="$test_directory/second-tag-release"
concurrency_release_markers+=("$first_tag_release" "$second_tag_release")
run_locked_publication v2.0.0 "$first_tag_started" "$first_tag_release" &
concurrency_test_pids+=("$!")
wait_for_marker "$first_tag_started" || {
  echo "The first mocked Windows release publication did not start." >&2
  exit 1
}
run_locked_publication v2.0.1 "$second_tag_started" "$second_tag_release" &
concurrency_test_pids+=("$!")
if ! wait_for_marker "$second_tag_started"; then
  echo "A different release tag waited for the active Windows publication." >&2
  exit 1
fi
: > "$first_tag_release"
: > "$second_tag_release"
for pid in "${concurrency_test_pids[@]}"; do
  wait "$pid"
done
concurrency_test_pids=()
echo "Passed independent concurrency groups for different Windows release tags."

active_rerun_started="$test_directory/active-rerun-started"
active_rerun_release="$test_directory/active-rerun-release"
waiting_rerun_started="$test_directory/waiting-rerun-started"
waiting_rerun_release="$test_directory/waiting-rerun-release"
concurrency_release_markers+=("$active_rerun_release" "$waiting_rerun_release")
run_locked_publication v2.0.0 "$active_rerun_started" "$active_rerun_release" &
concurrency_test_pids+=("$!")
wait_for_marker "$active_rerun_started" || {
  echo "The active mocked Windows publication did not start." >&2
  exit 1
}
run_locked_publication v2.0.0 "$waiting_rerun_started" "$waiting_rerun_release" &
concurrency_test_pids+=("$!")
sleep 0.1
if [[ -f "$waiting_rerun_started" ]]; then
  echo "A same-release rerun started while its publication group was active." >&2
  exit 1
fi
: > "$active_rerun_release"
wait "${concurrency_test_pids[0]}"
if ! wait_for_marker "$waiting_rerun_started"; then
  echo "A same-release rerun did not proceed after the active publication ended." >&2
  exit 1
fi
: > "$waiting_rerun_release"
wait "${concurrency_test_pids[1]}"
concurrency_test_pids=()
echo "Passed same-release queue-and-resume check."

write_test_zip() {
  local zip_path="$1"
  local content="$2"
  python3 - "$zip_path" "$content" <<'PY'
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1], "w", compression=zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("package-content.txt", sys.argv[2])
PY
}

cat > "$mock_bin/corrupt-zip-member.py" <<'PY'
import struct
import sys
import zipfile

path = sys.argv[1]
with zipfile.ZipFile(path) as archive:
    member = next(info for info in archive.infolist() if not info.is_dir())
    if member.compress_type != zipfile.ZIP_STORED or member.file_size < 2:
        raise SystemExit("CRC corruption fixture requires a stored member with at least two bytes")
    offset = member.header_offset
    with open(path, "r+b") as file:
        file.seek(offset)
        header = file.read(30)
        if len(header) != 30 or struct.unpack_from("<I", header)[0] != 0x04034B50:
            raise SystemExit("could not read the ZIP local file header")
        filename_length, extra_length = struct.unpack_from("<HH", header, 26)
        data_offset = offset + 30 + filename_length + extra_length
        file.seek(data_offset + member.file_size // 2)
        original = file.read(1)
        if len(original) != 1:
            raise SystemExit("could not read ZIP member data")
        file.seek(-1, 1)
        file.write(bytes([original[0] ^ 1]))
PY

cat > "$mock_bin/gh" <<'MOCK_GH'
#!/usr/bin/env bash
set -euo pipefail
state="$GH_MOCK_STATE"
assets_file="$state/assets.tsv"
files_directory="$state/files"
release_tag="${GH_MOCK_RELEASE_TAG:-v2.0.0}"

if [[ "$1" == attestation && "$2" == verify ]]; then
  asset_path="$3"
  shift 3
  repository=""
  signer_workflow=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --repo)
        repository="$2"
        shift 2
        ;;
      --signer-workflow)
        signer_workflow="$2"
        shift 2
        ;;
      *)
        echo "Unexpected mock attestation verification argument: $1" >&2
        exit 2
        ;;
    esac
  done
  if [[ "$repository" != "test-owner/test-repo" ||
    "$signer_workflow" != "test-owner/test-repo/.github/workflows/windows-installer.yml" ]]; then
    echo "Windows attestation verification did not enforce the expected repository workflow." >&2
    exit 1
  fi
  asset_name="$(basename "$asset_path")"
  if [[ "${GH_MOCK_REJECT_ATTESTATION:-}" == "$asset_name" ]]; then
    echo "The mocked attestation subject does not match $asset_name." >&2
    exit 1
  fi
  if [[ "${GH_MOCK_ATTESTATION_TRANSIENT_NAME:-}" == "$asset_name" ]]; then
    attempt_file="$state/attestation-attempts-$asset_name"
    attempt=0
    [[ -f "$attempt_file" ]] && attempt="$(cat "$attempt_file")"
    attempt=$((attempt + 1))
    printf '%s' "$attempt" > "$attempt_file"
    if ((attempt <= ${GH_MOCK_ATTESTATION_TRANSIENT_ATTEMPTS:-0})); then
      echo "no attestations found for subject $asset_name" >&2
      exit 1
    fi
  fi
  expected_path="$GH_MOCK_ATTESTED_DIRECTORY/$asset_name"
  if [[ ! -f "$expected_path" ]] ||
    [[ "$(sha256sum "$asset_path" | cut -d ' ' -f 1)" != "$(sha256sum "$expected_path" | cut -d ' ' -f 1)" ]]; then
    echo "The mocked attestation subject does not match the downloaded asset: $asset_name" >&2
    exit 1
  fi
  printf '%s\t%s\t%s\t%s\n' "$asset_name" "$repository" "$signer_workflow" \
    "$(cat "$state/release-draft")" >> "$state/attestation-verifications.tsv"
  exit 0
fi

if [[ "$1" == release && "$2" == upload ]]; then
  shift 2
  tag="$1"
  file="$2"
  [[ "$tag" == "$release_tag" ]] || {
    echo "The mock received an upload for unexpected release tag: $tag" >&2
    exit 1
  }
  name="$(basename "$file")"
  printf 'upload\t%s\n' "$name" >> "$state/asset-operations.tsv"
  if [[ "$file" == */previous/* &&
    "${GH_MOCK_FAIL_RESTORE_NAME:-}" == "$name" ]]; then
    echo "simulated rollback upload failure" >&2
    exit 1
  fi
  if [[ "${GH_MOCK_PAUSE_UPLOAD_NAME:-}" == "$name" ]]; then
    printf '%s\n' "$$" > "$state/paused-upload-pid"
    while [[ ! -f "$state/release-paused-upload" ]]; do
      sleep 0.02
    done
  fi
  if [[ "$(cat "$state/release-draft")" != true ]]; then
    echo "Windows assets were uploaded while the release was publicly visible." >&2
    exit 1
  fi
  upload_count_file="$state/upload-count"
  count=0
  [[ -f "$upload_count_file" ]] && count="$(cat "$upload_count_file")"
  count=$((count + 1))
  printf '%s' "$count" > "$upload_count_file"
  if [[ "${GH_MOCK_FAIL_UPLOAD_AT:-}" == "$count" ]]; then
    # gh release upload --clobber can remove the old asset before the new
    # bytes finish uploading. Model that destructive failure for rollback.
    old_id="$(awk -F '\t' -v name="$name" '$2 == name { print $1 }' "$assets_file")"
    if [[ -n "$old_id" ]]; then
      temporary_assets="$state/assets.tmp"
      awk -F '\t' -v id="$old_id" '$1 != id' "$assets_file" > "$temporary_assets"
      mv "$temporary_assets" "$assets_file"
      rm -f "$files_directory/$name"
    fi
    echo "simulated upload interruption" >&2
    exit 1
  fi

  temporary_assets="$state/assets.tmp"
  awk -F '\t' -v name="$name" '$2 != name' "$assets_file" > "$temporary_assets"
  mv "$temporary_assets" "$assets_file"
  next_id="$(cat "$state/next-id")"
  printf '%s\t%s\n' "$next_id" "$name" >> "$assets_file"
  printf '%s' "$((next_id + 1))" > "$state/next-id"
  cp "$file" "$files_directory/$name"
  exit 0
fi

if [[ "$1" == api ]]; then
  shift
  method="GET"
  paginate=false
  if [[ "$1" == --paginate ]]; then
    paginate=true
    shift
  fi
  if [[ "$1" == --method ]]; then
    method="$2"
    shift 2
  fi
  endpoint="$1"
  shift

  if [[ "$endpoint" == "repos/test-owner/test-repo/issues?state=open&per_page=100" && "$method" == GET ]]; then
    awk -F '\t' -v title="$WINDOWS_RELEASE_ALERT_TITLE" \
      '$2 == title && $3 == "open" { print $1 }' "$state/issues.tsv"
    exit 0
  fi
  if [[ "$endpoint" =~ ^repos/test-owner/test-repo/issues/[0-9]+$ && "$method" == PATCH ]]; then
    issue_number="${endpoint##*/}"
    requested_state=""
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == -F ]]; then
        shift
        requested_state="${1#state=}"
      fi
      shift
    done
    [[ "$requested_state" == closed ]] || {
      echo "Unexpected mock issue update state: $requested_state" >&2
      exit 1
    }
    temporary_issues="$state/issues.tmp"
    awk -F '\t' -v OFS='\t' -v id="$issue_number" \
      '$1 == id { $3 = "closed" } { print }' "$state/issues.tsv" > "$temporary_issues"
    mv "$temporary_issues" "$state/issues.tsv"
    exit 0
  fi
  if [[ "$endpoint" == "repos/test-owner/test-repo/releases/tags/$release_tag" && "$method" == GET ]]; then
    printf '123\n'
    exit 0
  fi
  if [[ "$endpoint" == repos/test-owner/test-repo/releases/123 && "$method" == GET ]]; then
    cat "$state/release-draft"
    exit 0
  fi
  if [[ "$endpoint" == repos/test-owner/test-repo/releases/123 && "$method" == PATCH ]]; then
    for argument in "$@"; do
      if [[ "$argument" == -F ]]; then
        continue
      fi
      if [[ "$argument" == draft=true ]]; then
        if [[ "${GH_MOCK_REJECT_DRAFT_UPDATE_DURING_ROLLBACK:-}" == true &&
          "$(cat "$state/release-draft")" == true ]]; then
          : > "$state/rejected-draft-update"
          cp "$assets_file" "$state/assets-at-visibility-rejection.tsv"
          cp -a "$files_directory" "$state/files-at-visibility-rejection"
          printf 'visibility-rejected\n' >> "$state/asset-operations.tsv"
          echo "simulated rejected draft-state update during rollback" >&2
          exit 1
        fi
        if [[ "${GH_MOCK_REJECT_REHIDE_AFTER_PUBLICATION:-}" == true &&
          "$(cat "$state/release-draft")" == false ]]; then
          : > "$state/rejected-draft-update"
          echo "simulated rejected draft-state update" >&2
          exit 1
        fi
        printf 'true' > "$state/release-draft"
        printf 'draft=true\n' >> "$state/release-updates.tsv"
        exit 0
      fi
      if [[ "$argument" == draft=false ]]; then
        printf 'false' > "$state/release-draft"
        printf 'draft=false\n' >> "$state/release-updates.tsv"
        exit 0
      fi
    done
    echo "Missing draft state in release update." >&2
    exit 1
  fi
  if [[ "$endpoint" == repos/test-owner/test-repo/releases/123/assets && "$method" == GET ]]; then
    printf '%s\t%s\n' "$(cat "$state/release-draft")" "$paginate" \
      >> "$state/asset-list-requests.tsv"
    asset_count=0
    while IFS=$'\t' read -r asset_id asset_name; do
      [[ -n "$asset_id" ]] || continue
      asset_count=$((asset_count + 1))
      if [[ "$paginate" == true &&
        "${GH_MOCK_FAIL_ASSET_PAGE_ONCE:-}" == true &&
        ! -f "$state/asset-page-failed-once" &&
        "$asset_count" -gt 30 ]]; then
        : > "$state/asset-page-failed-once"
        echo "simulated failure fetching release asset page 2" >&2
        exit 1
      fi
      if [[ "$paginate" != true && "$asset_count" -gt 30 ]]; then
        break
      fi
      printf '%s\t%s\thttps://github.com/test-owner/test-repo/releases/download/%s/%s\n' \
        "$asset_id" "$asset_name" "$release_tag" "$asset_name"
    done < "$assets_file"
    exit 0
  fi
  if [[ "$endpoint" =~ ^repos/test-owner/test-repo/releases/assets/[0-9]+$ ]]; then
    asset_id="${endpoint##*/}"
    if [[ "$method" == DELETE ]]; then
      name="$(awk -F '\t' -v id="$asset_id" '$1 == id { print $2 }' "$assets_file")"
      if [[ -z "$name" ]]; then
        echo "missing mock asset $asset_id" >&2
        exit 1
      fi
      printf 'delete\t%s\n' "$name" >> "$state/asset-operations.tsv"
      if [[ "${GH_MOCK_KEEP_ASSET_ONCE:-}" == "$name" && ! -f "$state/kept-$asset_id" ]]; then
        # Simulate GitHub reporting a successful deletion while the stale
        # asset remains in the subsequent release asset list.
        : > "$state/kept-$asset_id"
        exit 0
      fi
      if [[ "${GH_MOCK_FAIL_DELETE_NAME:-}" == "$name" && ! -f "$state/delete-failed-once" ]]; then
        # Model a stale-file deletion error after earlier obsolete files may
        # already have been removed from the release.
        : > "$state/delete-failed-once"
        echo "simulated stale asset deletion failure for $name" >&2
        exit 1
      fi
      temporary_assets="$state/assets.tmp"
      awk -F '\t' -v id="$asset_id" '$1 != id' "$assets_file" > "$temporary_assets"
      mv "$temporary_assets" "$assets_file"
      rm -f "$files_directory/$name"
      exit 0
    fi
    name="$(awk -F '\t' -v id="$asset_id" '$1 == id { print $2 }' "$assets_file")"
    if [[ "${GH_MOCK_PARTIAL_DOWNLOAD_NAME:-}" == "$name" ]]; then
      printf '%s\n' "$name" >> "$state/download-failures.tsv"
      printf 'partial backup bytes for %s' "$name"
      echo "simulated asset backup download failure for $name" >&2
      exit 1
    fi
    if [[ "${GH_MOCK_FAIL_DOWNLOAD_NAME:-}" == "$name" ]]; then
      printf '%s\n' "$name" >> "$state/download-failures.tsv"
      echo "simulated asset backup download failure for $name" >&2
      exit 1
    fi
    if [[ -z "$name" || ! -f "$files_directory/$name" ]]; then
      echo "missing mock asset $asset_id" >&2
      exit 1
    fi
    printf '%s\n' "$name" >> "$state/download-successes.tsv"
    cat "$files_directory/$name"
    exit 0
  fi
fi

echo "Unexpected mock gh invocation: $*" >&2
exit 2
MOCK_GH
chmod +x "$mock_bin/gh"

cat > "$mock_bin/curl" <<'MOCK_CURL'
#!/usr/bin/env bash
set -euo pipefail
output=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --disable|--fail|--location|--silent|--show-error)
      shift
      ;;
    --output)
      output="$2"
      shift 2
      ;;
    -*)
      echo "Unexpected curl option in public download check: $1" >&2
      exit 2
      ;;
    *)
      [[ -z "$url" ]] || {
        echo "Unexpected extra curl argument." >&2
        exit 2
      }
      url="$1"
      shift
      ;;
  esac
done
if [[ -n "${GH_TOKEN:-}${GITHUB_TOKEN:-}${GH_ENTERPRISE_TOKEN:-}${GITHUB_ENTERPRISE_TOKEN:-}" ]]; then
  echo "The public download check inherited a GitHub credential." >&2
  exit 1
fi
[[ "$url" == "https://github.com/test-owner/test-repo/releases/download/${GH_MOCK_RELEASE_TAG:-v2.0.0}/"* ]] || {
  echo "The public download check used a non-release URL: $url" >&2
  exit 1
}
name="${url##*/}"
if [[ "${GH_MOCK_PUBLIC_FAIL_NAME:-}" == "$name" ]]; then
  echo "simulated public download failure for $name" >&2
  exit 22
fi
source="$GH_MOCK_STATE/files/$name"
[[ -f "$source" ]] || {
  echo "missing mocked public asset $name" >&2
  exit 22
}
if [[ "$(cat "$GH_MOCK_STATE/release-draft")" != false ]]; then
  echo "A public download was attempted before the release became visible." >&2
  exit 1
fi
crc_corrupt_name="${GH_MOCK_PUBLIC_CRC_CORRUPT_NAME:-}"
if [[ -n "$crc_corrupt_name" && "$name" == "$crc_corrupt_name.sha256" ]]; then
  corrupted_zip="$output.crc-source"
  cp "$GH_MOCK_STATE/files/$crc_corrupt_name" "$corrupted_zip"
  python3 "$GH_MOCK_ZIP_CORRUPTOR" "$corrupted_zip"
  sha256sum "$corrupted_zip" | awk -v name="$crc_corrupt_name" '{ print $1 "  " name }' > "$output"
  rm -f "$corrupted_zip"
  exit 0
fi
cp "$source" "$output"
if [[ -n "$crc_corrupt_name" && "$name" == "$crc_corrupt_name" ]]; then
  python3 "$GH_MOCK_ZIP_CORRUPTOR" "$output"
  exit 0
fi
wrong_checksum_name="${GH_MOCK_PUBLIC_CHECKSUM_WRONG_NAME:-}"
if [[ -n "$wrong_checksum_name" && "$name" == "$wrong_checksum_name.sha256" ]]; then
  sha256sum "$GH_MOCK_STATE/files/$wrong_checksum_name" |
    awk '{ print $1 "  different-file.zip" }' > "$output"
  exit 0
fi
if [[ "${GH_MOCK_PUBLIC_MALFORMED_CHECKSUM_NAME:-}" == "$name" ]]; then
  printf 'not a valid SHA-256 checksum\n' > "$output"
  exit 0
fi
if [[ "${GH_MOCK_PUBLIC_CORRUPT_NAME:-}" == "$name" ]]; then
  printf 'corrupted public bytes\n' >> "$output"
fi
MOCK_CURL
chmod +x "$mock_bin/curl"

node "$repo_root/scripts/test-windows-release-download-alert.mjs"
node "$repo_root/scripts/test-windows-release-recovery-alert.mjs"

for method in GET DELETE; do
  if GH_MOCK_STATE="$state_directory" "$mock_bin/gh" api --method "$method" \
    repos/test-owner/test-repo/releases/123/assets/1 > /dev/null 2>&1; then
    echo "The mock incorrectly accepted a nested release asset endpoint for $method." >&2
    exit 1
  fi
done
echo "Passed rejection of invalid nested GitHub asset endpoints."

printf '10' > "$state_directory/next-id"
: > "$state_directory/upload-count"
: > "$state_directory/assets.tsv"
: > "$state_directory/issues.tsv"
: > "$state_directory/release-updates.tsv"
printf 'false' > "$state_directory/release-draft"
printf '101\tWindows release has no downloads: v2.0.0\topen\n' >> "$state_directory/issues.tsv"
printf '102\tWindows release has no downloads: v1.9.0\topen\n' >> "$state_directory/issues.tsv"
printf '103\tWindows release remains hidden: v2.0.0\topen\n' >> "$state_directory/issues.tsv"
printf '104\tWindows release remains hidden: v1.9.0\topen\n' >> "$state_directory/issues.tsv"
printf '105\tWindows release asset recovery failed: v2.0.0\topen\n' >> "$state_directory/issues.tsv"
old_installer="Tischtennis-Turnier-1.0.0-x64-signed.exe"
old_zip="Tischtennis-Turnier-1.0.0-x64-signed.zip"
printf 'previous installer\n' > "$state_directory/files/$old_installer"
printf 'previous ZIP\n' > "$state_directory/files/$old_zip"
(
  cd "$state_directory/files"
  sha256sum "$old_installer" > "$old_installer.sha256"
  sha256sum "$old_zip" > "$old_zip.sha256"
)
printf 'release notes\n' > "$state_directory/files/release-notes.txt"
printf 'unrelated guide\n' > "$state_directory/files/Tischtennis-Turnier-desktop-guide.pdf"
printf 'macOS download\n' > "$state_directory/files/Tischtennis-Turnier-macos-arm64.dmg"
printf 'portable instructions\n' > "$state_directory/files/Tischtennis-Turnier-portable-guide.zip"
id=1
for filler_number in $(seq 1 30); do
  printf -v filler_suffix '%02d' "$filler_number"
  filler_name="unrelated-download-$filler_suffix.txt"
  printf 'unrelated download %s\n' "$filler_suffix" > "$state_directory/files/$filler_name"
  printf '%s\t%s\n' "$id" "$filler_name" >> "$state_directory/assets.tsv"
  id=$((id + 1))
done
# Keep every obsolete Windows asset beyond GitHub's first 30-asset page.
for name in \
  "$old_installer" \
  "$old_zip" \
  "$old_installer.sha256" \
  "$old_zip.sha256" \
  release-notes.txt \
  Tischtennis-Turnier-desktop-guide.pdf \
  Tischtennis-Turnier-macos-arm64.dmg \
  Tischtennis-Turnier-portable-guide.zip; do
  printf '%s\t%s\n' "$id" "$name" >> "$state_directory/assets.tsv"
  id=$((id + 1))
done
printf '%s' "$id" > "$state_directory/next-id"

new_installer="Tischtennis-Turnier-2.0.0-x64-unsigned.exe"
new_zip="Tischtennis-Turnier-2.0.0-x64-unsigned.zip"
printf 'new installer\n' > "$input_directory/$new_installer"
write_test_zip "$input_directory/$new_zip" "new ZIP"
(
  cd "$input_directory"
  sha256sum "$new_installer" > "$new_installer.sha256"
  sha256sum "$new_zip" > "$new_zip.sha256"
)
rollback_failure_state="$test_directory/rollback-failure-state"
cp -a "$state_directory" "$rollback_failure_state"
rollback_visibility_failure_state="$test_directory/rollback-visibility-failure-state"
cp -a "$state_directory" "$rollback_visibility_failure_state"
rollback_checksum_failure_state="$test_directory/rollback-checksum-failure-state"
cp -a "$state_directory" "$rollback_checksum_failure_state"

run_publish() {
  local release_tag="${1:-v2.0.0}"
  local assets_directory="${2:-$input_directory}"
  local mock_state="${3:-$state_directory}"
  rm -f "$test_directory/publisher-output"
  GH_MOCK_STATE="$mock_state" \
    GH_MOCK_RELEASE_TAG="$release_tag" \
    GH_MOCK_ATTESTED_DIRECTORY="$assets_directory" \
    GITHUB_REPOSITORY="test-owner/test-repo" \
    GITHUB_OUTPUT="$test_directory/publisher-output" \
    PATH="$mock_bin:$PATH" \
    GH_MOCK_FAIL_UPLOAD_AT="${GH_MOCK_FAIL_UPLOAD_AT:-}" \
    GH_MOCK_FAIL_DOWNLOAD_NAME="${GH_MOCK_FAIL_DOWNLOAD_NAME:-}" \
    GH_MOCK_PARTIAL_DOWNLOAD_NAME="${GH_MOCK_PARTIAL_DOWNLOAD_NAME:-}" \
    GH_MOCK_FAIL_DELETE_NAME="${GH_MOCK_FAIL_DELETE_NAME:-}" \
    GH_MOCK_REJECT_ATTESTATION="${GH_MOCK_REJECT_ATTESTATION:-}" \
    GH_MOCK_FAIL_RESTORE_NAME="${GH_MOCK_FAIL_RESTORE_NAME:-}" \
    GH_MOCK_REJECT_DRAFT_UPDATE_DURING_ROLLBACK="${GH_MOCK_REJECT_DRAFT_UPDATE_DURING_ROLLBACK:-}" \
    GH_MOCK_KEEP_ASSET_ONCE="${GH_MOCK_KEEP_ASSET_ONCE:-}" \
    GH_MOCK_FAIL_ASSET_PAGE_ONCE="${GH_MOCK_FAIL_ASSET_PAGE_ONCE:-}" \
    GH_MOCK_PUBLIC_FAIL_NAME="${GH_MOCK_PUBLIC_FAIL_NAME:-}" \
    GH_MOCK_PUBLIC_CORRUPT_NAME="${GH_MOCK_PUBLIC_CORRUPT_NAME:-}" \
    GH_MOCK_PUBLIC_CRC_CORRUPT_NAME="${GH_MOCK_PUBLIC_CRC_CORRUPT_NAME:-}" \
    GH_MOCK_PUBLIC_CHECKSUM_WRONG_NAME="${GH_MOCK_PUBLIC_CHECKSUM_WRONG_NAME:-}" \
    GH_MOCK_PUBLIC_MALFORMED_CHECKSUM_NAME="${GH_MOCK_PUBLIC_MALFORMED_CHECKSUM_NAME:-}" \
    GH_MOCK_REJECT_REHIDE_AFTER_PUBLICATION="${GH_MOCK_REJECT_REHIDE_AFTER_PUBLICATION:-}" \
    GH_MOCK_ATTESTATION_TRANSIENT_NAME="${GH_MOCK_ATTESTATION_TRANSIENT_NAME:-}" \
    GH_MOCK_ATTESTATION_TRANSIENT_ATTEMPTS="${GH_MOCK_ATTESTATION_TRANSIENT_ATTEMPTS:-0}" \
    GH_MOCK_ZIP_CORRUPTOR="$mock_bin/corrupt-zip-member.py" \
    GH_MOCK_PAUSE_UPLOAD_NAME="${GH_MOCK_PAUSE_UPLOAD_NAME:-}" \
    bash "$repo_root/scripts/publish-windows-release-assets.sh" "$release_tag" "$assets_directory"
}

assert_unrelated_release_assets_remain() {
  local target_state="${1:-$state_directory}"
  local name expected_content
  while IFS=$'\t' read -r name expected_content; do
    grep -Fq $'\t'"$name" "$target_state/assets.tsv" || {
      echo "The Windows rebuild detached unrelated release asset: $name" >&2
      exit 1
    }
    [[ "$(cat "$target_state/files/$name")" == "$expected_content" ]] || {
      echo "The Windows rebuild changed unrelated release asset: $name" >&2
      exit 1
    }
  done <<'UNRELATED_ASSETS'
release-notes.txt	release notes
Tischtennis-Turnier-desktop-guide.pdf	unrelated guide
Tischtennis-Turnier-macos-arm64.dmg	macOS download
Tischtennis-Turnier-portable-guide.zip	portable instructions
UNRELATED_ASSETS
  for filler_number in $(seq 1 30); do
    printf -v filler_suffix '%02d' "$filler_number"
    name="unrelated-download-$filler_suffix.txt"
    grep -Fq $'\t'"$name" "$target_state/assets.tsv" || {
      echo "The Windows rebuild detached unrelated release asset: $name" >&2
      exit 1
    }
    [[ "$(cat "$target_state/files/$name")" == "unrelated download $filler_suffix" ]] || {
      echo "The Windows rebuild changed unrelated release asset: $name" >&2
      exit 1
    }
  done
}

assert_obsolete_windows_assets_removed() {
  local target_state="${1:-$state_directory}"
  local name
  for name in \
    "$old_installer" \
    "$old_zip" \
    "$old_installer.sha256" \
    "$old_zip.sha256"; do
    if grep -Fq $'\t'"$name" "$target_state/assets.tsv" ||
      [[ -e "$target_state/files/$name" ]]; then
      echo "The paginated Windows rebuild left an obsolete asset attached: $name" >&2
      exit 1
    fi
  done
}

assert_only_current_windows_assets_remain() {
  local target_state="${1:-$state_directory}"
  local expected actual
  expected="$(
    printf '%s\n' \
      "$new_installer" \
      "$new_zip" \
      "$new_installer.sha256" \
      "$new_zip.sha256" |
      sort
  )"
  actual="$(
    awk -F '\t' \
      '$2 ~ /^Tischtennis-Turnier-.+-x64(-(signed|unsigned))?\.(exe|zip)(\.sha256)?$/ { print $2 }' \
      "$target_state/assets.tsv" |
      sort
  )"
  if [[ "$actual" != "$expected" ]]; then
    printf 'Expected only the current Windows assets to remain.\nExpected:\n%s\nActual:\n%s\n' \
      "$expected" "$actual" >&2
    exit 1
  fi

  bash "$repo_root/scripts/verify-windows-release-assets.sh" \
    "$target_state/files" \
    "$new_installer" \
    "$new_zip" \
    "$new_installer.sha256" \
    "$new_zip.sha256"
  unzip -tqq "$target_state/files/$new_zip"
}

assert_only_current_release_alert_is_closed() {
  [[ "$(awk -F '\t' '$1 == 101 { print $3 }' "$state_directory/issues.tsv")" == closed ]] || {
    echo "A successful Windows upload did not close its release alert." >&2
    exit 1
  }
  [[ "$(awk -F '\t' '$1 == 102 { print $3 }' "$state_directory/issues.tsv")" == open ]] || {
    echo "A successful Windows upload changed an unrelated release alert." >&2
    exit 1
  }
}

assert_recovery_alert_states() {
  local current_release_state="$1"
  [[ "$(awk -F '\t' '$1 == 103 { print $3 }' "$state_directory/issues.tsv")" == "$current_release_state" ]] || {
    echo "The current hidden-release alert has the wrong state: expected $current_release_state." >&2
    exit 1
  }
  [[ "$(awk -F '\t' '$1 == 104 { print $3 }' "$state_directory/issues.tsv")" == open ]] || {
    echo "A hidden-release alert for a different release was changed." >&2
    exit 1
  }
  [[ "$(awk -F '\t' '$1 == 105 { print $3 }' "$state_directory/issues.tsv")" == "$current_release_state" ]] || {
    echo "The legacy recovery alert was not resolved with the hidden-release alert." >&2
    exit 1
  }
}

assert_backup_failure_alerts_unchanged() {
  local issues_file="$1"
  local failure_scenario="$2"
  local expected_alert
  for expected_alert in \
    $'101\tWindows release has no downloads: v2.0.0\topen' \
    $'102\tWindows release has no downloads: v1.9.0\topen' \
    $'103\tWindows release remains hidden: v2.0.0\topen' \
    $'104\tWindows release remains hidden: v1.9.0\topen' \
    $'105\tWindows release asset recovery failed: v2.0.0\topen'; do
    grep -Fxq "$expected_alert" "$issues_file" || {
      echo "A $failure_scenario backup failure changed or removed alert: ${expected_alert//$'\t'/ }" >&2
      exit 1
    }
  done
}

assert_attestations_verified() {
  local target_state="${1:-$state_directory}"
  local asset_name
  for asset_name in "$new_installer" "$new_zip"; do
    grep -Fq "$asset_name"$'\t'"test-owner/test-repo"$'\t'"test-owner/test-repo/.github/workflows/windows-installer.yml" \
      "$target_state/attestation-verifications.tsv" || {
        echo "The publisher did not verify the repository workflow attestation for $asset_name." >&2
        exit 1
      }
  done
}

pagination_failure_state="$test_directory/pagination-failure-state"
cp -a "$state_directory" "$pagination_failure_state"
for name in \
  "$old_installer" \
  "$old_zip" \
  "$old_installer.sha256" \
  "$old_zip.sha256"; do
  asset_position="$(awk -F '\t' -v name="$name" '$2 == name { print NR }' \
    "$pagination_failure_state/assets.tsv")"
  if [[ -z "$asset_position" || "$asset_position" -le 30 ]]; then
    echo "The pagination fixture did not place obsolete Windows asset beyond page one: $name" >&2
    exit 1
  fi
done
cp "$pagination_failure_state/assets.tsv" "$test_directory/pagination-assets.before"
cp -a "$pagination_failure_state/files" "$test_directory/pagination-files.before"
: > "$pagination_failure_state/upload-count"
if GH_MOCK_FAIL_ASSET_PAGE_ONCE=true \
  run_publish v2.0.0 "$input_directory" "$pagination_failure_state" \
  > "$test_directory/failed-asset-page.log" 2>&1; then
  echo "The simulated later release-assets page failure unexpectedly succeeded." >&2
  exit 1
fi
grep -Fq "simulated failure fetching release asset page 2" \
  "$test_directory/failed-asset-page.log" || {
  echo "The mock did not fail while fetching a later release-assets page." >&2
  cat "$test_directory/failed-asset-page.log" >&2
  exit 1
}
grep -Fq "Failed to fetch the complete GitHub release asset listing." \
  "$test_directory/failed-asset-page.log" || {
  echo "The publisher did not report the failed release-assets page." >&2
  cat "$test_directory/failed-asset-page.log" >&2
  exit 1
}
[[ -f "$pagination_failure_state/asset-page-failed-once" ]] || {
  echo "The mock did not record its one-time later-page failure." >&2
  exit 1
}
cmp -s "$test_directory/pagination-assets.before" "$pagination_failure_state/assets.tsv" || {
  echo "A failed later release-assets page changed the asset list." >&2
  exit 1
}
diff -r "$test_directory/pagination-files.before" "$pagination_failure_state/files" > /dev/null || {
  echo "A failed later release-assets page changed existing download contents." >&2
  exit 1
}
[[ "$(cat "$pagination_failure_state/release-draft")" == false ]] || {
  echo "A failed later release-assets page changed release visibility." >&2
  exit 1
}
[[ ! -s "$pagination_failure_state/upload-count" ]] || {
  echo "A failed later release-assets page attempted to upload assets." >&2
  exit 1
}
run_publish v2.0.0 "$input_directory" "$pagination_failure_state" \
  > "$test_directory/retried-asset-page.log" 2>&1 || {
  echo "The publisher could not complete after a later-page fetch failure." >&2
  cat "$test_directory/retried-asset-page.log" >&2
  exit 1
}
[[ "$(cat "$pagination_failure_state/release-draft")" == false ]] || {
  echo "The retry did not publish the complete release after the page failure." >&2
  exit 1
}
assert_only_current_windows_assets_remain "$pagination_failure_state"
assert_unrelated_release_assets_remain "$pagination_failure_state"
assert_obsolete_windows_assets_removed "$pagination_failure_state"
assert_attestations_verified "$pagination_failure_state"
for verification_message in \
  "Verified the standalone Windows ZIP and SHA-256 through public release URLs." \
  "Verified the Windows installer and SHA-256 through public release URLs." \
  "Published and verified the complete Windows release asset set."; do
  grep -Fq "$verification_message" "$test_directory/retried-asset-page.log" || {
    echo "The paginated replacement release was not fully verified: $verification_message" >&2
    cat "$test_directory/retried-asset-page.log" >&2
    exit 1
  }
done
echo "Passed safe retry after a later release-assets page fails."

cp "$state_directory/assets.tsv" "$test_directory/backup-failure-assets.before"
cp -a "$state_directory/files" "$test_directory/backup-failure-files.before"
cp "$state_directory/issues.tsv" "$test_directory/backup-failure-issues.before"
cp "$state_directory/release-updates.tsv" "$test_directory/backup-failure-release-updates.before"
: > "$state_directory/upload-count"
if GH_MOCK_PARTIAL_DOWNLOAD_NAME="$old_installer" \
  run_publish > "$test_directory/failed-backup-download.log" 2>&1; then
  echo "The simulated existing asset backup download failure unexpectedly succeeded." >&2
  exit 1
fi
grep -Fxq "$old_installer" "$state_directory/download-failures.tsv" || {
  echo "The mock did not fail an existing Windows asset backup download." >&2
  cat "$test_directory/failed-backup-download.log" >&2
  exit 1
}
grep -Fq "simulated asset backup download failure for $old_installer" \
  "$test_directory/failed-backup-download.log" || {
  echo "The publisher did not report the failed backup download." >&2
  cat "$test_directory/failed-backup-download.log" >&2
  exit 1
}
cmp -s "$test_directory/backup-failure-assets.before" "$state_directory/assets.tsv" || {
  echo "A failed backup download changed the existing release asset list." >&2
  exit 1
}
diff -r "$test_directory/backup-failure-files.before" "$state_directory/files" > /dev/null || {
  echo "A failed backup download changed existing release file contents." >&2
  exit 1
}
[[ "$(cat "$state_directory/release-draft")" == false ]] || {
  echo "A failed backup download changed the release visibility." >&2
  exit 1
}
[[ ! -s "$state_directory/upload-count" ]] || {
  echo "A failed backup download attempted to upload release assets." >&2
  exit 1
}
cmp -s "$test_directory/backup-failure-issues.before" "$state_directory/issues.tsv" || {
  echo "A failed backup download changed release or recovery alerts." >&2
  exit 1
}
assert_backup_failure_alerts_unchanged "$state_directory/issues.tsv" "public-release"
cmp -s "$test_directory/backup-failure-release-updates.before" "$state_directory/release-updates.tsv" || {
  echo "A failed backup download edited the release." >&2
  exit 1
}
if [[ -s "$test_directory/publisher-output" ]] &&
  grep -Fq 'recovery-failed=true' "$test_directory/publisher-output"; then
  echo "A failed backup download incorrectly reported a recovery failure." >&2
  exit 1
fi
if [[ -s "$test_directory/publisher-output" ]] &&
  grep -Fq 'release-hidden=true' "$test_directory/publisher-output"; then
  echo "A pre-transaction backup failure incorrectly reported a hidden release." >&2
  exit 1
fi
echo "Passed protection check when an existing Windows asset backup download fails."

later_backup_failure_state="$test_directory/later-backup-failure-state"
cp -a "$state_directory" "$later_backup_failure_state"
rm -f "$later_backup_failure_state/download-failures.tsv" \
  "$later_backup_failure_state/download-successes.tsv"
cp "$later_backup_failure_state/assets.tsv" "$test_directory/later-backup-failure-assets.before"
cp -a "$later_backup_failure_state/files" "$test_directory/later-backup-failure-files.before"
cp "$later_backup_failure_state/issues.tsv" "$test_directory/later-backup-failure-issues.before"
cp "$later_backup_failure_state/release-updates.tsv" "$test_directory/later-backup-failure-release-updates.before"
: > "$later_backup_failure_state/upload-count"
if GH_MOCK_PARTIAL_DOWNLOAD_NAME="$old_zip" \
  run_publish v2.0.0 "$input_directory" "$later_backup_failure_state" \
  > "$test_directory/failed-later-backup-download.log" 2>&1; then
  echo "The simulated later existing asset backup download failure unexpectedly succeeded." >&2
  exit 1
fi
grep -Fxq "$old_installer" "$later_backup_failure_state/download-successes.tsv" || {
  echo "The mock did not complete an earlier Windows asset backup before failing." >&2
  cat "$test_directory/failed-later-backup-download.log" >&2
  exit 1
}
grep -Fxq "$old_zip" "$later_backup_failure_state/download-failures.tsv" || {
  echo "The mock did not fail the later existing Windows asset backup download." >&2
  cat "$test_directory/failed-later-backup-download.log" >&2
  exit 1
}
grep -Fq "simulated asset backup download failure for $old_zip" \
  "$test_directory/failed-later-backup-download.log" || {
  echo "The publisher did not report the later backup download failure." >&2
  cat "$test_directory/failed-later-backup-download.log" >&2
  exit 1
}
cmp -s "$test_directory/later-backup-failure-assets.before" \
  "$later_backup_failure_state/assets.tsv" || {
  echo "A later backup download failure changed the existing release asset list." >&2
  exit 1
}
diff -r "$test_directory/later-backup-failure-files.before" \
  "$later_backup_failure_state/files" > /dev/null || {
  echo "A later backup download failure changed existing release file contents." >&2
  exit 1
}
[[ "$(cat "$later_backup_failure_state/release-draft")" == false ]] || {
  echo "A later backup download failure changed the release visibility." >&2
  exit 1
}
[[ ! -s "$later_backup_failure_state/upload-count" ]] || {
  echo "A later backup download failure attempted to upload release assets." >&2
  exit 1
}
cmp -s "$test_directory/later-backup-failure-issues.before" \
  "$later_backup_failure_state/issues.tsv" || {
  echo "A later backup download failure changed release or recovery alerts." >&2
  exit 1
}
assert_backup_failure_alerts_unchanged "$later_backup_failure_state/issues.tsv" "public-release"
cmp -s "$test_directory/later-backup-failure-release-updates.before" \
  "$later_backup_failure_state/release-updates.tsv" || {
  echo "A later backup download failure edited the release." >&2
  exit 1
}
if [[ -s "$test_directory/publisher-output" ]] &&
  grep -Fq 'recovery-failed=true' "$test_directory/publisher-output"; then
  echo "A later backup download failure incorrectly reported a recovery failure." >&2
  exit 1
fi
echo "Passed protection check when a later existing Windows asset backup download fails."

draft_backup_failure_state="$test_directory/draft-backup-failure-state"
cp -a "$state_directory" "$draft_backup_failure_state"
printf 'true' > "$draft_backup_failure_state/release-draft"
rm -f "$draft_backup_failure_state/download-failures.tsv" \
  "$draft_backup_failure_state/download-successes.tsv"
cp "$draft_backup_failure_state/assets.tsv" "$test_directory/draft-backup-failure-assets.before"
cp -a "$draft_backup_failure_state/files" "$test_directory/draft-backup-failure-files.before"
cp "$draft_backup_failure_state/issues.tsv" "$test_directory/draft-backup-failure-issues.before"
cp "$draft_backup_failure_state/release-updates.tsv" "$test_directory/draft-backup-failure-release-updates.before"
: > "$draft_backup_failure_state/upload-count"
if GH_MOCK_PARTIAL_DOWNLOAD_NAME="$old_installer" \
  run_publish v2.0.0 "$input_directory" "$draft_backup_failure_state" \
  > "$test_directory/failed-draft-backup-download.log" 2>&1; then
  echo "The simulated draft-release asset backup download failure unexpectedly succeeded." >&2
  exit 1
fi
grep -Fxq "$old_installer" "$draft_backup_failure_state/download-failures.tsv" || {
  echo "The mock did not fail an existing Windows asset backup download for the draft." >&2
  cat "$test_directory/failed-draft-backup-download.log" >&2
  exit 1
}
grep -Fq "simulated asset backup download failure for $old_installer" \
  "$test_directory/failed-draft-backup-download.log" || {
  echo "The publisher did not report the draft's failed backup download." >&2
  cat "$test_directory/failed-draft-backup-download.log" >&2
  exit 1
}
cmp -s "$test_directory/draft-backup-failure-assets.before" \
  "$draft_backup_failure_state/assets.tsv" || {
  echo "A failed draft backup download changed the existing release asset list." >&2
  exit 1
}
diff -r "$test_directory/draft-backup-failure-files.before" \
  "$draft_backup_failure_state/files" > /dev/null || {
  echo "A failed draft backup download changed existing release file contents." >&2
  exit 1
}
[[ "$(cat "$draft_backup_failure_state/release-draft")" == true ]] || {
  echo "A failed draft backup download changed the release visibility." >&2
  exit 1
}
[[ ! -s "$draft_backup_failure_state/upload-count" ]] || {
  echo "A failed draft backup download attempted to upload release assets." >&2
  exit 1
}
cmp -s "$test_directory/draft-backup-failure-issues.before" \
  "$draft_backup_failure_state/issues.tsv" || {
  echo "A failed draft backup download changed release or recovery alerts." >&2
  exit 1
}
assert_backup_failure_alerts_unchanged "$draft_backup_failure_state/issues.tsv" "draft-release"
cmp -s "$test_directory/draft-backup-failure-release-updates.before" \
  "$draft_backup_failure_state/release-updates.tsv" || {
  echo "A failed draft backup download edited the release." >&2
  exit 1
}
if [[ -s "$test_directory/publisher-output" ]] &&
  grep -Fq 'recovery-failed=true' "$test_directory/publisher-output"; then
  echo "A failed draft backup download incorrectly reported a recovery failure." >&2
  exit 1
fi
echo "Passed protection check when a draft release asset backup download fails."

rm -f "$state_directory/paused-upload-pid" "$state_directory/release-paused-upload"
GH_MOCK_PAUSE_UPLOAD_NAME="$new_installer" \
  run_publish > "$test_directory/cancelled-publication.log" 2>&1 &
cancelled_publish_pid="$!"
if ! wait_for_marker "$state_directory/paused-upload-pid"; then
  echo "The mocked Windows upload did not reach its cancellation point." >&2
  cat "$test_directory/cancelled-publication.log" >&2
  kill "$cancelled_publish_pid" 2>/dev/null || true
  wait "$cancelled_publish_pid" 2>/dev/null || true
  exit 1
fi
kill -TERM "$(cat "$state_directory/paused-upload-pid")"
if wait "$cancelled_publish_pid"; then
  echo "The cancelled Windows release publication unexpectedly succeeded." >&2
  exit 1
fi
[[ "$(cat "$state_directory/release-draft")" == true ]] || {
  echo "The cancelled Windows publication unexpectedly left a partial release visible." >&2
  exit 1
}
grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" || {
  echo "A cancelled Windows publication did not report that the release remains hidden." >&2
  exit 1
}
assert_recovery_alert_states open
echo "Passed cancellation check with the unresolved recovery alert left open."
# Later independent cases begin from a publicly visible baseline.
printf 'false' > "$state_directory/release-draft"

assert_damaged_zip_is_rejected() {
  local case_name="$1"
  local zip_directory="$test_directory/damaged-zip-$case_name"
  mkdir -p "$zip_directory"
  cp "$input_directory/$new_installer" "$zip_directory/$new_installer"
  cp "$input_directory/$new_installer.sha256" "$zip_directory/$new_installer.sha256"
  if [[ "$case_name" == crc-corrupt ]]; then
    python3 - "$zip_directory/$new_zip" <<'PY'
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1], "w", compression=zipfile.ZIP_STORED) as archive:
    archive.writestr("package-content.txt", "archive with a stale member CRC")
PY
    python3 "$mock_bin/corrupt-zip-member.py" "$zip_directory/$new_zip"
    unzip -Z1 "$zip_directory/$new_zip" > /dev/null || {
      echo "The CRC-corrupt ZIP directory was not readable." >&2
      exit 1
    }
    if unzip -tqq "$zip_directory/$new_zip" > /dev/null 2>&1; then
      echo "The modified ZIP member unexpectedly passed CRC validation." >&2
      exit 1
    fi
  else
    write_test_zip "$zip_directory/$new_zip" "archive that will be damaged"
    if [[ "$case_name" == truncated ]]; then
      head -c 20 "$zip_directory/$new_zip" > "$zip_directory/$new_zip.truncated"
      mv "$zip_directory/$new_zip.truncated" "$zip_directory/$new_zip"
    else
      printf 'not a ZIP archive\n' > "$zip_directory/$new_zip"
    fi
  fi
  (
    cd "$zip_directory"
    sha256sum "$new_zip" > "$new_zip.sha256"
  )

  cp "$state_directory/assets.tsv" "$test_directory/damaged-$case_name-assets.before"
  cp -a "$state_directory/files" "$test_directory/damaged-$case_name-files.before"
  : > "$state_directory/upload-count"
  if run_publish v2.0.0 "$zip_directory" > "$test_directory/damaged-$case_name.log" 2>&1; then
    echo "A $case_name standalone Windows ZIP was incorrectly accepted." >&2
    exit 1
  fi
  grep -Fq "The standalone Windows ZIP is damaged or unreadable: $new_zip." \
    "$test_directory/damaged-$case_name.log" || {
    echo "The publisher did not report that the $case_name ZIP was unreadable." >&2
    cat "$test_directory/damaged-$case_name.log" >&2
    exit 1
  }
  cmp -s "$test_directory/damaged-$case_name-assets.before" "$state_directory/assets.tsv" || {
    echo "A $case_name ZIP changed the existing release asset list." >&2
    exit 1
  }
  diff -r "$test_directory/damaged-$case_name-files.before" "$state_directory/files" > /dev/null || {
    echo "A $case_name ZIP changed existing release downloads." >&2
    exit 1
  }
  [[ "$(cat "$state_directory/release-draft")" == false ]] || {
    echo "A $case_name ZIP changed the release visibility." >&2
    exit 1
  }
  [[ ! -s "$state_directory/upload-count" ]] || {
    echo "A $case_name ZIP attempted to upload release assets." >&2
    exit 1
  }
  echo "Passed rejection check for a $case_name standalone Windows ZIP."
}

assert_damaged_zip_is_rejected truncated
assert_damaged_zip_is_rejected malformed
assert_damaged_zip_is_rejected crc-corrupt

assert_independent_release_tag_version_mismatch() {
  local case_name="$1"
  local installer_version="$2"
  local zip_version="$3"
  local mismatched_asset="$4"
  local release_tag="${5:-v2.0.0}"
  local mismatched_version
  local expected_error
  local case_directory="$test_directory/$case_name"
  local case_installer="Tischtennis-Turnier-$installer_version-x64-unsigned.exe"
  local case_zip="Tischtennis-Turnier-$zip_version-x64-unsigned.zip"
  if [[ "$mismatched_asset" == installer ]]; then
    mismatched_version="$installer_version"
    expected_error="The Windows installer version ($mismatched_version) does not match release tag $release_tag."
  else
    mismatched_version="$zip_version"
    expected_error="The Windows ZIP version ($mismatched_version) does not match installer version ($installer_version)."
  fi
  mkdir -p "$case_directory"
  printf '%s installer\n' "$case_name" > "$case_directory/$case_installer"
  write_test_zip "$case_directory/$case_zip" "$case_name ZIP"
  (
    cd "$case_directory"
    sha256sum "$case_installer" > "$case_installer.sha256"
    sha256sum "$case_zip" > "$case_zip.sha256"
  )
  cp "$state_directory/assets.tsv" "$case_directory/assets.before"
  cp -a "$state_directory/files" "$case_directory/files.before"
  : > "$state_directory/upload-count"
  if run_publish "$release_tag" "$case_directory" > "$case_directory/publish.log" 2>&1; then
    echo "A Windows $mismatched_asset version mismatch was incorrectly accepted." >&2
    exit 1
  fi
  grep -Fq "$expected_error" "$case_directory/publish.log" || {
    echo "The publisher did not identify the mismatched $mismatched_asset version." >&2
    cat "$case_directory/publish.log" >&2
    exit 1
  }
  cmp -s "$case_directory/assets.before" "$state_directory/assets.tsv" || {
    echo "A mismatched $mismatched_asset changed the existing release asset list." >&2
    exit 1
  }
  diff -r "$case_directory/files.before" "$state_directory/files" > /dev/null || {
    echo "A mismatched $mismatched_asset changed existing release downloads." >&2
    exit 1
  }
  [[ "$(cat "$state_directory/release-draft")" == false ]] || {
    echo "A mismatched $mismatched_asset changed release visibility." >&2
    exit 1
  }
  [[ ! -s "$state_directory/upload-count" ]] || {
    echo "A mismatched $mismatched_asset attempted to upload release assets." >&2
    exit 1
  }
  echo "Passed independent $mismatched_asset version rejection and release preservation check."
}

assert_independent_release_tag_version_mismatch installer-only-mismatch 2.0.1 2.0.0 installer
assert_independent_release_tag_version_mismatch zip-only-mismatch 2.0.0 2.0.1 ZIP
assert_independent_release_tag_version_mismatch preview-zip-version-mismatch \
  2.1.0-rc.1 2.1.0-rc.2 ZIP v2.1.0-rc.1

assert_release_tag_version_case() {
  local case_name="$1"
  local release_tag="$2"
  local build_version="$3"
  local should_match="$4"
  local case_directory="$test_directory/$case_name"
  local case_state="$case_directory/release"
  local case_input="$case_directory/current"
  local case_installer="Tischtennis-Turnier-$build_version-x64-unsigned.exe"
  local case_zip="Tischtennis-Turnier-$build_version-x64-unsigned.zip"
  mkdir -p "$case_directory"
  cp -a "$state_directory" "$case_state"
  mkdir -p "$case_input"
  printf '%s installer\n' "$case_name" > "$case_input/$case_installer"
  write_test_zip "$case_input/$case_zip" "$case_name ZIP"
  (
    cd "$case_input"
    sha256sum "$case_installer" > "$case_installer.sha256"
    sha256sum "$case_zip" > "$case_zip.sha256"
  )
  : > "$case_state/upload-count"

  if [[ "$should_match" == true ]]; then
    run_publish "$release_tag" "$case_input" "$case_state" \
      > "$case_directory/publish.log" 2>&1 || {
        echo "A matching Windows build for release tag $release_tag was rejected." >&2
        cat "$case_directory/publish.log" >&2
        exit 1
      }
    [[ "$(cat "$case_state/release-draft")" == false ]] || {
      echo "A matching Windows build did not publish release tag $release_tag." >&2
      exit 1
    }
    bash "$repo_root/scripts/verify-windows-release-assets.sh" \
      "$case_state/files" \
      "$case_installer" \
      "$case_zip" \
      "$case_installer.sha256" \
      "$case_zip.sha256"
    for asset_name in \
      "$case_installer" \
      "$case_zip" \
      "$case_installer.sha256" \
      "$case_zip.sha256"; do
      grep -Fq $'\t'"$asset_name" "$case_state/assets.tsv" || {
        echo "The matching release tag $release_tag is missing Windows asset $asset_name." >&2
        exit 1
      }
    done
    echo "Passed publication check for matching Windows build and release tag $release_tag."
    return
  fi

  cp "$case_state/assets.tsv" "$case_directory/assets.before"
  cp -a "$case_state/files" "$case_directory/files.before"
  if run_publish "$release_tag" "$case_input" "$case_state" \
    > "$case_directory/publish.log" 2>&1; then
    echo "A mismatched Windows build for release tag $release_tag was incorrectly accepted." >&2
    exit 1
  fi
  grep -Fq "The Windows installer version ($build_version) does not match release tag $release_tag." \
    "$case_directory/publish.log" || {
    echo "The publisher did not report the version mismatch for release tag $release_tag." >&2
    cat "$case_directory/publish.log" >&2
    exit 1
  }
  cmp -s "$case_directory/assets.before" "$case_state/assets.tsv" || {
    echo "A mismatched Windows build changed the release asset list for tag $release_tag." >&2
    exit 1
  }
  diff -r "$case_directory/files.before" "$case_state/files" > /dev/null || {
    echo "A mismatched Windows build changed existing downloads for tag $release_tag." >&2
    exit 1
  }
  [[ "$(cat "$case_state/release-draft")" == false ]] || {
    echo "A mismatched Windows build changed release visibility for tag $release_tag." >&2
    exit 1
  }
  [[ ! -s "$case_state/upload-count" ]] || {
    echo "A mismatched Windows build attempted to upload assets for tag $release_tag." >&2
    exit 1
  }
  echo "Passed rejection and preservation check for mismatched Windows build and release tag $release_tag."
}

assert_release_tag_version_case preview-version-match v2.1.0-rc.1 2.1.0-rc.1 true
assert_release_tag_version_case preview-version-mismatch v2.1.0-rc.1 2.1.0-rc.2 false
assert_release_tag_version_case unprefixed-tag-match 2.0.0 2.0.0 true
assert_release_tag_version_case unprefixed-tag-mismatch 2.0.0 2.0.1 false

if GH_MOCK_FAIL_UPLOAD_AT=3 run_publish > "$test_directory/failed-upload.log" 2>&1; then
  echo "The simulated partial release upload unexpectedly succeeded." >&2
  exit 1
fi
[[ "$(cat "$state_directory/release-draft")" == true ]] || {
  echo "The failed upload left the release publicly visible." >&2
  exit 1
}
for name in \
  "$old_installer" \
  "$old_zip" \
  "$old_installer.sha256" \
  "$old_zip.sha256"; do
  grep -Fq $'\t'"$name" "$state_directory/assets.tsv" || {
    echo "The failed upload did not restore the previous release asset: $name" >&2
    exit 1
  }
  [[ -f "$state_directory/files/$name" ]]
done
[[ "$(cat "$state_directory/files/$old_installer")" == "previous installer" ]]
[[ "$(cat "$state_directory/files/$old_zip")" == "previous ZIP" ]]
grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" || {
  echo "A failed Windows upload with successful rollback did not report that the release remains hidden." >&2
  exit 1
}
if grep -Fq 'recovery-failed=true' "$test_directory/publisher-output"; then
  echo "A successful Windows asset rollback incorrectly reported a recovery failure." >&2
  exit 1
fi
grep -Fq "remains hidden as a draft" "$test_directory/failed-upload.log"
grep -Fq "Re-run jobs on this workflow run" "$test_directory/failed-upload.log"
assert_unrelated_release_assets_remain
if grep -Fq "$new_installer" "$state_directory/assets.tsv"; then
  echo "A partial new Windows asset remained after rollback." >&2
  exit 1
fi
grep -q "Restored the previous Windows release asset set." "$test_directory/failed-upload.log"
if grep -Fq 'recovery-failed=true' "$test_directory/publisher-output"; then
  echo "A successful Windows release rollback incorrectly reported a recovery failure." >&2
  exit 1
fi
assert_recovery_alert_states open
echo "Passed rollback check after a partial Windows release upload."

if GH_MOCK_FAIL_UPLOAD_AT=3 \
  GH_MOCK_REJECT_DRAFT_UPDATE_DURING_ROLLBACK=true \
  run_publish v2.0.0 "$input_directory" "$rollback_visibility_failure_state" \
  > "$test_directory/failed-visibility-recovery.log" 2>&1; then
  echo "The simulated rollback draft-update rejection unexpectedly succeeded." >&2
  exit 1
fi
[[ -f "$rollback_visibility_failure_state/rejected-draft-update" ]] || {
  echo "The mock did not reject the draft update during asset rollback." >&2
  cat "$test_directory/failed-visibility-recovery.log" >&2
  exit 1
}
grep -Fq "simulated upload interruption" \
  "$test_directory/failed-visibility-recovery.log" || {
  echo "The visibility recovery test did not first trigger a partial upload failure." >&2
  cat "$test_directory/failed-visibility-recovery.log" >&2
  exit 1
}
[[ -f "$rollback_visibility_failure_state/assets-at-visibility-rejection.tsv" &&
  -d "$rollback_visibility_failure_state/files-at-visibility-rejection" ]] || {
  echo "The mock did not snapshot assets when GitHub rejected the draft update." >&2
  exit 1
}
cmp -s "$rollback_visibility_failure_state/assets-at-visibility-rejection.tsv" \
  "$rollback_visibility_failure_state/assets.tsv" || {
  echo "The publisher changed release asset records after GitHub rejected the draft update." >&2
  exit 1
}
diff -r "$rollback_visibility_failure_state/files-at-visibility-rejection" \
  "$rollback_visibility_failure_state/files" > /dev/null || {
  echo "The publisher changed release asset files after GitHub rejected the draft update." >&2
  exit 1
}
[[ "$(tail -n 1 "$rollback_visibility_failure_state/asset-operations.tsv")" \
  == visibility-rejected ]] || {
  echo "The publisher attempted to delete or restore assets after GitHub rejected the draft update." >&2
  cat "$rollback_visibility_failure_state/asset-operations.tsv" >&2
  exit 1
}
grep -Fxq 'recovery-failed=true' "$test_directory/publisher-output" || {
  echo "A rejected rollback draft update did not set its recovery-failed output." >&2
  cat "$test_directory/failed-visibility-recovery.log" >&2
  exit 1
}
grep -Fxq 'recovery-failure=release-visibility' "$test_directory/publisher-output" || {
  echo "A rejected rollback draft update did not report the release visibility recovery failure." >&2
  cat "$test_directory/failed-visibility-recovery.log" >&2
  exit 1
}
if grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" ||
  grep -Fq "remains hidden as a draft" "$test_directory/failed-visibility-recovery.log"; then
  echo "The publisher claimed the release was hidden after GitHub rejected the draft update." >&2
  cat "$test_directory/failed-visibility-recovery.log" >&2
  exit 1
fi
grep -Fq "release may still be publicly visible" \
  "$test_directory/failed-visibility-recovery.log" || {
  echo "The publisher did not warn that the release may still be publicly visible." >&2
  cat "$test_directory/failed-visibility-recovery.log" >&2
  exit 1
}
echo "Passed asset preservation and visibility recovery reporting after a rejected rollback draft update."

if GH_MOCK_FAIL_UPLOAD_AT=3 GH_MOCK_FAIL_RESTORE_NAME="$old_installer" \
  run_publish v2.0.0 "$input_directory" "$rollback_failure_state" \
  > "$test_directory/failed-recovery.log" 2>&1; then
  echo "The simulated failed rollback unexpectedly succeeded." >&2
  exit 1
fi
grep -Fxq 'recovery-failed=true' "$test_directory/publisher-output" || {
  echo "A failed Windows release rollback did not set its recovery-failed output." >&2
  cat "$test_directory/failed-recovery.log" >&2
  exit 1
}
grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" || {
  echo "A failed Windows release rollback did not report that the release remains hidden." >&2
  cat "$test_directory/failed-recovery.log" >&2
  exit 1
}
grep -q "previous asset set could not be fully restored" "$test_directory/failed-recovery.log" || {
  echo "The failed Windows release rollback did not report the recovery error." >&2
  exit 1
}
assert_recovery_alert_states open
echo "Passed recovery-failure output check after an unsuccessful Windows release rollback."

if GH_MOCK_FAIL_UPLOAD_AT=3 \
  GH_MOCK_FAIL_RESTORE_NAME="$old_installer.sha256" \
  run_publish v2.0.0 "$input_directory" "$rollback_checksum_failure_state" \
  > "$test_directory/failed-checksum-recovery.log" 2>&1; then
  echo "The simulated checksum-sidecar rollback failure unexpectedly succeeded." >&2
  exit 1
fi
grep -Fq "simulated rollback upload failure" \
  "$test_directory/failed-checksum-recovery.log" || {
  echo "The mock did not fail restoration of the previous Windows checksum sidecar." >&2
  cat "$test_directory/failed-checksum-recovery.log" >&2
  exit 1
}
[[ "$(cat "$rollback_checksum_failure_state/release-draft")" == true ]] || {
  echo "A failed checksum-sidecar rollback left the release publicly visible." >&2
  exit 1
}
grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" || {
  echo "A failed checksum-sidecar rollback did not report that the release remains hidden." >&2
  cat "$test_directory/failed-checksum-recovery.log" >&2
  exit 1
}
grep -Fxq 'recovery-failed=true' "$test_directory/publisher-output" || {
  echo "A failed checksum-sidecar rollback did not set its recovery-failed output." >&2
  cat "$test_directory/failed-checksum-recovery.log" >&2
  exit 1
}
grep -Fq "previous asset set could not be fully restored" \
  "$test_directory/failed-checksum-recovery.log" || {
  echo "The failed checksum-sidecar rollback did not report the incomplete asset recovery." >&2
  cat "$test_directory/failed-checksum-recovery.log" >&2
  exit 1
}
echo "Passed recovery-failure output check after an unsuccessful checksum-sidecar rollback."

run_publish > "$test_directory/successful-upload.log" 2>&1
[[ "$(cat "$state_directory/release-draft")" == false ]] || {
  echo "The successful retry did not republish the complete release." >&2
  exit 1
}
assert_only_current_release_alert_is_closed
assert_recovery_alert_states closed
assert_only_current_windows_assets_remain
assert_attestations_verified
assert_unrelated_release_assets_remain
for name in \
  "$new_installer" \
  "$new_zip" \
  "$new_installer.sha256" \
  "$new_zip.sha256"; do
  grep -Fq "Updated Windows release asset: $name" "$test_directory/successful-upload.log" || {
    echo "The successful update did not report the updated asset: $name" >&2
    exit 1
  }
done
grep -q "Published and verified the complete Windows release asset set." "$test_directory/successful-upload.log"
echo "Passed signed-to-unsigned rebuild cleanup, checksum verification, and unrelated release asset preservation."
grep -q "Verified the standalone Windows ZIP and SHA-256 through public release URLs." "$test_directory/successful-upload.log"
grep -q "Verified the Windows installer and SHA-256 through public release URLs." "$test_directory/successful-upload.log"
echo "Passed unauthenticated public Windows installer and ZIP checksum download verification."

if GH_MOCK_PUBLIC_FAIL_NAME="$new_zip" run_publish > "$test_directory/failed-public-download.log" 2>&1; then
  echo "The simulated public ZIP download failure unexpectedly succeeded." >&2
  exit 1
fi
grep -q "Failed to download the standalone Windows ZIP from its public release URL" \
  "$test_directory/failed-public-download.log" || {
  echo "A failed public ZIP download did not report a clear error." >&2
  exit 1
}

if GH_MOCK_PUBLIC_CORRUPT_NAME="$new_zip" run_publish > "$test_directory/failed-public-checksum.log" 2>&1; then
  echo "A corrupted public ZIP download unexpectedly passed checksum verification." >&2
  exit 1
fi
grep -q "public Windows ZIP SHA-256 checksum does not match" \
  "$test_directory/failed-public-checksum.log" || {
  echo "A failed public ZIP checksum did not report a clear error." >&2
  exit 1
}

# A checksum-matching public ZIP can still contain member bytes that fail CRC.
# Force a replacement so the transaction must restore the prior assets and
# leave the release hidden when public archive validation fails.
cp "$input_directory/$new_zip" "$test_directory/public-crc-zip.before"
cp "$input_directory/$new_zip.sha256" "$test_directory/public-crc-checksum.before"
cp "$state_directory/assets.tsv" "$test_directory/public-crc-assets.before"
cp -a "$state_directory/files" "$test_directory/public-crc-files.before"
python3 - "$input_directory/$new_zip" <<'PY'
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1], "w", compression=zipfile.ZIP_STORED) as archive:
    archive.writestr("package-content.txt", "valid replacement ZIP for the public CRC check")
PY
(
  cd "$input_directory"
  sha256sum "$new_zip" > "$new_zip.sha256"
)
: > "$state_directory/upload-count"
if GH_MOCK_PUBLIC_CRC_CORRUPT_NAME="$new_zip" \
  run_publish > "$test_directory/failed-public-crc.log" 2>&1; then
  echo "A checksum-matching public ZIP with a bad member CRC unexpectedly passed." >&2
  exit 1
fi
grep -Fq "The publicly downloaded standalone Windows ZIP is damaged or unreadable: $new_zip" \
  "$test_directory/failed-public-crc.log" || {
  echo "The public ZIP archive-integrity failure did not identify the damaged ZIP." >&2
  cat "$test_directory/failed-public-crc.log" >&2
  exit 1
}
grep -Fq "$new_zip: OK" "$test_directory/failed-public-crc.log" || {
  echo "The malformed public ZIP was not rejected after its matching checksum passed." >&2
  cat "$test_directory/failed-public-crc.log" >&2
  exit 1
}
[[ "$(cat "$state_directory/release-draft")" == true ]] || {
  echo "A public ZIP CRC failure left the replacement release visible." >&2
  exit 1
}
public_crc_assets_before="$(
  awk -F '\t' '{ print $2 }' "$test_directory/public-crc-assets.before" | sort
)"
public_crc_assets_after="$(
  awk -F '\t' '{ print $2 }' "$state_directory/assets.tsv" | sort
)"
[[ "$public_crc_assets_before" == "$public_crc_assets_after" ]] || {
  echo "A public ZIP CRC failure did not restore the prior release asset names." >&2
  exit 1
}
diff -r "$test_directory/public-crc-files.before" "$state_directory/files" > /dev/null || {
  echo "A public ZIP CRC failure did not restore the prior release asset bytes." >&2
  exit 1
}
grep -Fq "Restored the previous Windows release asset set." \
  "$test_directory/failed-public-crc.log" || {
  echo "A public ZIP CRC failure did not confirm release recovery." >&2
  cat "$test_directory/failed-public-crc.log" >&2
  exit 1
}
mv "$test_directory/public-crc-zip.before" "$input_directory/$new_zip"
mv "$test_directory/public-crc-checksum.before" "$input_directory/$new_zip.sha256"
run_publish > "$test_directory/retried-public-crc.log" 2>&1 || {
  echo "The publisher could not recover after a public ZIP CRC failure." >&2
  cat "$test_directory/retried-public-crc.log" >&2
  exit 1
}
[[ "$(cat "$state_directory/release-draft")" == false ]] || {
  echo "The retry did not republish the restored release after the public ZIP CRC failure." >&2
  exit 1
}
echo "Passed public ZIP CRC rejection, rollback, and successful retry."

if GH_MOCK_PUBLIC_FAIL_NAME="$new_installer" \
  run_publish > "$test_directory/failed-public-installer-download.log" 2>&1; then
  echo "The simulated public installer download failure unexpectedly succeeded." >&2
  exit 1
fi
grep -Fq "Failed to download the Windows installer from its public release URL" \
  "$test_directory/failed-public-installer-download.log" || {
  echo "A failed public installer download did not report a clear error." >&2
  cat "$test_directory/failed-public-installer-download.log" >&2
  exit 1
}

if GH_MOCK_PUBLIC_CORRUPT_NAME="$new_installer" \
  run_publish > "$test_directory/failed-public-installer-checksum.log" 2>&1; then
  echo "A corrupted public installer download unexpectedly passed checksum verification." >&2
  exit 1
fi
grep -Fq "public Windows installer SHA-256 checksum does not match" \
  "$test_directory/failed-public-installer-checksum.log" || {
  echo "A failed public installer checksum did not report a clear error." >&2
  cat "$test_directory/failed-public-installer-checksum.log" >&2
  exit 1
}

assert_public_installer_download_rollback_and_retry() {
  local scenario="$1"
  local failed_asset="$2"
  local expected_error="$3"
  local replacement_content="$4"
  local failure_log="$test_directory/$scenario-failure.log"
  local retry_log="$test_directory/$scenario-retry.log"
  local assets_before="$test_directory/$scenario-assets.before"
  local files_before="$test_directory/$scenario-files.before"
  local staged_inputs_before="$test_directory/$scenario-inputs.before"
  local asset_names_before asset_names_after
  local asset_name

  printf '%s\n' "$replacement_content" > "$input_directory/$new_installer"
  (
    cd "$input_directory"
    sha256sum "$new_installer" > "$new_installer.sha256"
  )
  cp "$state_directory/assets.tsv" "$assets_before"
  cp -a "$state_directory/files" "$files_before"
  cp -a "$input_directory" "$staged_inputs_before"

  if GH_MOCK_PUBLIC_FAIL_NAME="$failed_asset" run_publish > "$failure_log" 2>&1; then
    echo "The simulated public download failure unexpectedly succeeded for $failed_asset." >&2
    exit 1
  fi
  grep -Fq "$expected_error" "$failure_log" || {
    echo "The failed public download did not report a clear error for $failed_asset." >&2
    cat "$failure_log" >&2
    exit 1
  }
  [[ "$(cat "$state_directory/release-draft")" == true ]] || {
    echo "A failed public download left the replacement release visible for $failed_asset." >&2
    exit 1
  }
  asset_names_before="$(awk -F '\t' '{ print $2 }' "$assets_before" | sort)"
  asset_names_after="$(awk -F '\t' '{ print $2 }' "$state_directory/assets.tsv" | sort)"
  [[ "$asset_names_before" == "$asset_names_after" ]] || {
    echo "A failed public download did not restore the previous asset names for $failed_asset." >&2
    exit 1
  }
  diff -r "$files_before" "$state_directory/files" > /dev/null || {
    echo "A failed public download did not restore the previous asset bytes for $failed_asset." >&2
    exit 1
  }
  diff -r "$staged_inputs_before" "$input_directory" > /dev/null || {
    echo "A failed public download changed the staged replacement files for $failed_asset." >&2
    exit 1
  }
  grep -Fq "Restored the previous Windows release asset set." "$failure_log" || {
    echo "A failed public download did not confirm release rollback for $failed_asset." >&2
    cat "$failure_log" >&2
    exit 1
  }
  grep -Fqx "$replacement_content" "$input_directory/$new_installer" || {
    echo "The staged installer replacement was lost after rollback for $failed_asset." >&2
    exit 1
  }

  run_publish > "$retry_log" 2>&1 || {
    echo "The publisher could not retry after the public download failure for $failed_asset." >&2
    cat "$retry_log" >&2
    exit 1
  }
  [[ "$(cat "$state_directory/release-draft")" == false ]] || {
    echo "The retry did not republish the release after the failure for $failed_asset." >&2
    exit 1
  }
  assert_only_current_windows_assets_remain
  for asset_name in \
    "$new_installer" \
    "$new_zip" \
    "$new_installer.sha256" \
    "$new_zip.sha256"; do
    cmp -s "$input_directory/$asset_name" "$state_directory/files/$asset_name" || {
      echo "The retry did not publish the staged replacement asset for $failed_asset: $asset_name." >&2
      exit 1
    }
  done
  grep -Fq "Verified the standalone Windows ZIP and SHA-256 through public release URLs." \
    "$retry_log" || {
    echo "The retry did not publicly verify the standalone ZIP after $failed_asset failed." >&2
    cat "$retry_log" >&2
    exit 1
  }
  grep -Fq "Verified the Windows installer and SHA-256 through public release URLs." \
    "$retry_log" || {
    echo "The retry did not publicly verify the installer after $failed_asset failed." >&2
    cat "$retry_log" >&2
    exit 1
  }
  grep -Fq "Published and verified the complete Windows release asset set." "$retry_log" || {
    echo "The retry did not confirm a complete published release after $failed_asset failed." >&2
    cat "$retry_log" >&2
    exit 1
  }
}

assert_public_installer_download_rollback_and_retry \
  public-installer-download \
  "$new_installer" \
  "Failed to download the Windows installer from its public release URL" \
  "replacement after installer download failure"
assert_public_installer_download_rollback_and_retry \
  public-installer-checksum-download \
  "$new_installer.sha256" \
  "Failed to download the Windows installer checksum from its public release URL" \
  "replacement after installer checksum download failure"
echo "Passed installer and checksum download rollback, retry, and public verification checks."

# A failed replacement of same-name assets must restore all previous bytes;
# rerunning the same new files should complete, and a later retry is a no-op.
printf 'replacement installer\n' > "$input_directory/$new_installer"
write_test_zip "$input_directory/$new_zip" "replacement ZIP"
(
  cd "$input_directory"
  sha256sum "$new_installer" > "$new_installer.sha256"
  sha256sum "$new_zip" > "$new_zip.sha256"
)
for name in \
  "$new_installer" \
  "$new_zip" \
  "$new_installer.sha256" \
  "$new_zip.sha256"; do
  cp "$state_directory/files/$name" "$test_directory/$name.before"
done
: > "$state_directory/upload-count"
if GH_MOCK_FAIL_UPLOAD_AT=3 run_publish > "$test_directory/failed-replacement.log" 2>&1; then
  echo "The simulated same-name replacement interruption unexpectedly succeeded." >&2
  exit 1
fi
[[ "$(cat "$state_directory/release-draft")" == true ]] || {
  echo "The failed replacement left a mixed release publicly visible." >&2
  exit 1
}
for name in \
  "$new_installer" \
  "$new_zip" \
  "$new_installer.sha256" \
  "$new_zip.sha256"; do
  cmp -s "$test_directory/$name.before" "$state_directory/files/$name" || {
    echo "The failed replacement did not restore the original asset bytes: $name" >&2
    exit 1
  }
done
grep -q "Restored the previous Windows release asset set." "$test_directory/failed-replacement.log"
run_publish > "$test_directory/retried-upload.log" 2>&1
[[ "$(cat "$state_directory/release-draft")" == false ]] || {
  echo "The successful replacement retry did not republish the release." >&2
  exit 1
}
for name in \
  "$new_installer" \
  "$new_zip" \
  "$new_installer.sha256" \
  "$new_zip.sha256"; do
  grep -Fq "Updated Windows release asset: $name" "$test_directory/retried-upload.log" || {
    echo "The retry did not report the updated asset: $name" >&2
    exit 1
  }
done
assert_only_current_windows_assets_remain

run_publish > "$test_directory/unchanged-upload.log" 2>&1
assert_only_current_release_alert_is_closed
assert_attestations_verified
for name in \
  "$new_installer" \
  "$new_zip" \
  "$new_installer.sha256" \
  "$new_zip.sha256"; do
  grep -Fq "Unchanged Windows release asset: $name" "$test_directory/unchanged-upload.log" || {
    echo "The unchanged retry did not report the asset: $name" >&2
    exit 1
  }
done
echo "Passed same-name rollback, successful retry, and unchanged asset reporting."

# A temporary missing-attestation response should recover within the bounded
# retry window before a complete release is made public.
attestation_retry_state="$test_directory/attestation-retry-state"
cp -a "$state_directory" "$attestation_retry_state"
printf 'true' > "$attestation_retry_state/release-draft"
GH_MOCK_ATTESTATION_TRANSIENT_NAME="$new_installer" \
  GH_MOCK_ATTESTATION_TRANSIENT_ATTEMPTS=2 \
  run_publish v2.0.0 "$input_directory" "$attestation_retry_state" \
  > "$test_directory/attestation-retry.log" 2>&1 || {
  echo "The publisher did not recover from a temporary attestation lookup failure." >&2
  cat "$test_directory/attestation-retry.log" >&2
  exit 1
}
[[ "$(cat "$attestation_retry_state/attestation-attempts-$new_installer")" == 3 ]] || {
  echo "The publisher did not retry the temporary attestation lookup exactly twice." >&2
  exit 1
}
[[ "$(cat "$attestation_retry_state/release-draft")" == false ]] || {
  echo "The publisher did not make the release public after attestation verification succeeded." >&2
  exit 1
}
grep -Fq "retrying in 2s (attempt 2/3)" "$test_directory/attestation-retry.log" || {
  echo "The publisher did not report its bounded attestation retry." >&2
  exit 1
}
echo "Passed recovery after a temporary Windows attestation lookup failure."

# Exhausted lookup retries must leave a complete release hidden and unchanged.
attestation_exhausted_state="$test_directory/attestation-exhausted-state"
cp -a "$state_directory" "$attestation_exhausted_state"
printf 'true' > "$attestation_exhausted_state/release-draft"
cp "$attestation_exhausted_state/assets.tsv" "$test_directory/attestation-exhausted-assets.before"
cp -a "$attestation_exhausted_state/files" "$test_directory/attestation-exhausted-files.before"
if GH_MOCK_ATTESTATION_TRANSIENT_NAME="$new_installer" \
  GH_MOCK_ATTESTATION_TRANSIENT_ATTEMPTS=99 \
  run_publish v2.0.0 "$input_directory" "$attestation_exhausted_state" \
  > "$test_directory/attestation-exhausted.log" 2>&1; then
  echo "The publisher accepted an attestation that remained unavailable after all retries." >&2
  exit 1
fi
[[ "$(cat "$attestation_exhausted_state/attestation-attempts-$new_installer")" == 3 ]] || {
  echo "The publisher did not stop after its configured attestation attempt limit." >&2
  exit 1
}
[[ "$(cat "$attestation_exhausted_state/release-draft")" == true ]] || {
  echo "The publisher exposed a release after attestation retries were exhausted." >&2
  exit 1
}
cmp -s "$test_directory/attestation-exhausted-assets.before" "$attestation_exhausted_state/assets.tsv" || {
  echo "An exhausted attestation lookup changed the release asset list." >&2
  exit 1
}
diff -r "$attestation_exhausted_state/files" \
  "$test_directory/attestation-exhausted-files.before" > /dev/null || {
  echo "An exhausted attestation lookup changed release asset bytes." >&2
  exit 1
}
grep -Fq "failed after 3 attempts" "$test_directory/attestation-exhausted.log" || {
  echo "The publisher did not report exhausted attestation retries." >&2
  cat "$test_directory/attestation-exhausted.log" >&2
  exit 1
}
echo "Passed fail-closed behavior after attestation lookup retries are exhausted."

# A release with a mismatched provenance subject must not be republished.
printf 'true' > "$state_directory/release-draft"
if GH_MOCK_REJECT_ATTESTATION="$new_installer" run_publish > "$test_directory/mismatched-attestation.log" 2>&1; then
  echo "A Windows release with a mismatched installer attestation was incorrectly accepted." >&2
  exit 1
fi
[[ "$(cat "$state_directory/release-draft")" == true ]] || {
  echo "The release was published despite a mismatched Windows attestation." >&2
  exit 1
}
grep -Fq "mocked attestation subject does not match $new_installer" "$test_directory/mismatched-attestation.log" || {
  echo "The publisher did not report the mismatched Windows attestation." >&2
  cat "$test_directory/mismatched-attestation.log" >&2
  exit 1
}
echo "Passed rejection check for a mismatched Windows build attestation."

# A mismatch discovered after replacing assets must roll the complete set back.
printf 'false' > "$state_directory/release-draft"
for name in "$new_installer" "$new_zip" "$new_installer.sha256" "$new_zip.sha256"; do
  cp "$input_directory/$name" "$test_directory/$name.attested-before"
  cp "$state_directory/files/$name" "$test_directory/$name.release-before"
done
printf 'replacement with wrong provenance\n' > "$input_directory/$new_installer"
(
  cd "$input_directory"
  sha256sum "$new_installer" > "$new_installer.sha256"
)
if GH_MOCK_REJECT_ATTESTATION="$new_installer" run_publish > "$test_directory/replacement-mismatched-attestation.log" 2>&1; then
  echo "A replacement with a mismatched installer attestation was incorrectly accepted." >&2
  exit 1
fi
[[ "$(cat "$state_directory/release-draft")" == true ]] || {
  echo "The release was made public after a mismatched replacement attestation." >&2
  exit 1
}
for name in "$new_installer" "$new_zip" "$new_installer.sha256" "$new_zip.sha256"; do
  cmp -s "$test_directory/$name.release-before" "$state_directory/files/$name" || {
    echo "The mismatched attestation did not restore the previous release bytes: $name" >&2
    exit 1
  }
  cp "$test_directory/$name.attested-before" "$input_directory/$name"
done
grep -q "Restored the previous Windows release asset set." "$test_directory/replacement-mismatched-attestation.log"
echo "Passed rollback check after a replacement attestation subject mismatch."

# Simulate a runner being terminated after only one replacement reached the
# release. The release stays a draft until a retry has repaired and verified
# the complete set.
printf 'interrupted-run installer\n' > "$input_directory/$new_installer"
write_test_zip "$input_directory/$new_zip" "interrupted-run ZIP"
(
  cd "$input_directory"
  sha256sum "$new_installer" > "$new_installer.sha256"
  sha256sum "$new_zip" > "$new_zip.sha256"
)
printf 'true' > "$state_directory/release-draft"
cp "$input_directory/$new_installer" "$state_directory/files/$new_installer"
run_publish > "$test_directory/interrupted-retry.log" 2>&1
[[ "$(cat "$state_directory/release-draft")" == false ]] || {
  echo "The retry did not publish the repaired Windows release set." >&2
  exit 1
}
assert_only_current_windows_assets_remain
assert_unrelated_release_assets_remain
echo "Passed recovery from an abandoned draft containing a partial Windows replacement."

cleanup_failure_first="Tischtennis-Turnier-1.8.0-x64-signed.exe"
cleanup_failure_signed_zip="Tischtennis-Turnier-1.8.0-x64-signed.zip"
cleanup_failure_unsigned_installer="Tischtennis-Turnier-1.7.0-x64-unsigned.exe"
cleanup_failure_second="Tischtennis-Turnier-1.7.0-x64-unsigned.zip"
printf 'obsolete signed installer\n' > "$state_directory/files/$cleanup_failure_first"
printf 'obsolete signed ZIP\n' > "$state_directory/files/$cleanup_failure_signed_zip"
printf 'obsolete unsigned installer\n' > "$state_directory/files/$cleanup_failure_unsigned_installer"
printf 'obsolete unsigned ZIP\n' > "$state_directory/files/$cleanup_failure_second"
(
  cd "$state_directory/files"
  for name in \
    "$cleanup_failure_first" \
    "$cleanup_failure_signed_zip" \
    "$cleanup_failure_unsigned_installer" \
    "$cleanup_failure_second"; do
    sha256sum "$name" > "$name.sha256"
  done
)
cleanup_failure_assets=(
  "$cleanup_failure_first"
  "$cleanup_failure_signed_zip"
  "$cleanup_failure_unsigned_installer"
  "$cleanup_failure_second"
  "$cleanup_failure_first.sha256"
  "$cleanup_failure_signed_zip.sha256"
  "$cleanup_failure_unsigned_installer.sha256"
  "$cleanup_failure_second.sha256"
)
for name in "${cleanup_failure_assets[@]}"; do
  next_id="$(cat "$state_directory/next-id")"
  printf '%s\t%s\n' "$next_id" "$name" >> "$state_directory/assets.tsv"
  printf '%s' "$((next_id + 1))" > "$state_directory/next-id"
done
printf 'cleanup-failure replacement installer\n' > "$input_directory/$new_installer"
write_test_zip "$input_directory/$new_zip" "cleanup-failure replacement ZIP"
(
  cd "$input_directory"
  sha256sum "$new_installer" > "$new_installer.sha256"
  sha256sum "$new_zip" > "$new_zip.sha256"
)
cp -a "$state_directory/files" "$test_directory/cleanup-failure-files.before"
if GH_MOCK_FAIL_DELETE_NAME="$cleanup_failure_second" \
  run_publish > "$test_directory/failed-stale-cleanup.log" 2>&1; then
  echo "The simulated stale Windows asset deletion failure unexpectedly succeeded." >&2
  exit 1
fi
grep -Fq "simulated stale asset deletion failure for $cleanup_failure_second" \
  "$test_directory/failed-stale-cleanup.log" || {
    echo "The stale Windows asset deletion failure was not exercised." >&2
    cat "$test_directory/failed-stale-cleanup.log" >&2
    exit 1
  }
first_cleanup_line="$(grep -nF "Removing obsolete Windows release asset: $cleanup_failure_first" \
  "$test_directory/failed-stale-cleanup.log" | cut -d: -f1)"
deletion_failure_line="$(grep -nF "simulated stale asset deletion failure for $cleanup_failure_second" \
  "$test_directory/failed-stale-cleanup.log" | cut -d: -f1)"
if [[ -z "$first_cleanup_line" || -z "$deletion_failure_line" ||
  "$first_cleanup_line" -ge "$deletion_failure_line" ]]; then
  echo "The stale cleanup failure did not happen after an earlier obsolete asset was removed." >&2
  cat "$test_directory/failed-stale-cleanup.log" >&2
  exit 1
fi
[[ "$(cat "$state_directory/release-draft")" == true ]] || {
  echo "A failed stale cleanup left the partially switched release publicly visible." >&2
  exit 1
}
diff -r "$test_directory/cleanup-failure-files.before" "$state_directory/files" > /dev/null || {
  echo "The stale cleanup failure did not restore the previous release downloads." >&2
  exit 1
}
for name in "${cleanup_failure_assets[@]}"; do
  grep -Fq $'\t'"$name" "$state_directory/assets.tsv" || {
    echo "The stale cleanup failure did not restore the previous asset entry: $name" >&2
    exit 1
  }
  cmp -s "$test_directory/cleanup-failure-files.before/$name" "$state_directory/files/$name" || {
    echo "The stale cleanup failure did not restore the previous asset bytes: $name" >&2
    exit 1
  }
done
grep -q "Restored the previous Windows release asset set." "$test_directory/failed-stale-cleanup.log" || {
  echo "The stale cleanup failure did not confirm restoration of the previous Windows downloads." >&2
  cat "$test_directory/failed-stale-cleanup.log" >&2
  exit 1
}

run_publish > "$test_directory/retried-stale-cleanup.log" 2>&1 || {
  echo "The same Windows release publish did not recover after stale cleanup failed." >&2
  cat "$test_directory/retried-stale-cleanup.log" >&2
  exit 1
}
[[ "$(cat "$state_directory/release-draft")" == false ]] || {
  echo "The stale-cleanup retry did not make the replacement release public." >&2
  exit 1
}
assert_only_current_windows_assets_remain
assert_unrelated_release_assets_remain
assert_attestations_verified
for name in "${cleanup_failure_assets[@]}"; do
  if grep -Fq $'\t'"$name" "$state_directory/assets.tsv" ||
    [[ -e "$state_directory/files/$name" ]]; then
    echo "The stale-cleanup retry left an obsolete Windows asset attached: $name" >&2
    exit 1
  fi
done
grep -Fq "Verified the standalone Windows ZIP and SHA-256 through public release URLs." \
  "$test_directory/retried-stale-cleanup.log" || {
  echo "The stale-cleanup retry did not verify the replacement ZIP publicly." >&2
  cat "$test_directory/retried-stale-cleanup.log" >&2
  exit 1
}
grep -Fq "Verified the Windows installer and SHA-256 through public release URLs." \
  "$test_directory/retried-stale-cleanup.log" || {
  echo "The stale-cleanup retry did not verify the replacement installer publicly." >&2
  cat "$test_directory/retried-stale-cleanup.log" >&2
  exit 1
}
grep -Fq "Published and verified the complete Windows release asset set." \
  "$test_directory/retried-stale-cleanup.log" || {
  echo "The stale-cleanup retry did not report a fully published Windows release." >&2
  cat "$test_directory/retried-stale-cleanup.log" >&2
  exit 1
}
echo "Passed restoration of signed and unsigned Windows assets, then successful cleanup retry."

obsolete_name="Tischtennis-Turnier-1.9.0-x64-signed.zip"
printf 'stale Windows build\n' > "$state_directory/files/$obsolete_name"
printf '%s\t%s\n' "$(cat "$state_directory/next-id")" "$obsolete_name" >> "$state_directory/assets.tsv"
obsolete_id="$(cat "$state_directory/next-id")"
printf '%s' "$((obsolete_id + 1))" > "$state_directory/next-id"
if GH_MOCK_KEEP_ASSET_ONCE="$obsolete_name" run_publish > "$test_directory/obsolete-retained.log" 2>&1; then
  echo "A release retaining an obsolete Windows build was incorrectly accepted." >&2
  exit 1
fi
grep -Fq "The published Windows release still contains obsolete asset: $obsolete_name" \
  "$test_directory/obsolete-retained.log" || {
    echo "The release asset list check did not reject the retained obsolete Windows build." >&2
    cat "$test_directory/obsolete-retained.log" >&2
    exit 1
  }
grep -q "Restored the previous Windows release asset set." "$test_directory/obsolete-retained.log"
grep -Fq $'\t'"$obsolete_name" "$state_directory/assets.tsv"
echo "Passed rejection check when a mocked stale Windows build survives cleanup."

unexpected_name="Tischtennis-Turnier-2.0.0-x64-portable.exe"
printf 'unexpected Windows asset\n' > "$state_directory/files/$unexpected_name"
printf '%s\t%s\n' "$(cat "$state_directory/next-id")" "$unexpected_name" >> "$state_directory/assets.tsv"
if run_publish > "$test_directory/unexpected-asset.log" 2>&1; then
  echo "An unexpected Windows release asset was incorrectly accepted." >&2
  exit 1
fi
grep -q "unexpected Windows build asset" "$test_directory/unexpected-asset.log"
grep -Fq $'\t'"$new_installer" "$state_directory/assets.tsv"
assert_unrelated_release_assets_remain
echo "Passed rejection check for unexpected Windows release assets."

# A first Windows release has no previous Windows files to back up or remove.
first_release_state="$test_directory/first-release"
first_release_input="$test_directory/first-release-input"
mkdir -p "$first_release_state/files" "$first_release_input"
: > "$first_release_state/assets.tsv"
: > "$first_release_state/issues.tsv"
: > "$first_release_state/upload-count"
printf '50' > "$first_release_state/next-id"
printf 'false' > "$first_release_state/release-draft"
printf 'first release notes\n' > "$first_release_state/files/release-notes.txt"
printf 'first release macOS download\n' > "$first_release_state/files/Tischtennis-Turnier-macos-arm64.dmg"
printf '50\trelease-notes.txt\n' >> "$first_release_state/assets.tsv"
printf '51\tTischtennis-Turnier-macos-arm64.dmg\n' >> "$first_release_state/assets.tsv"
printf '52' > "$first_release_state/next-id"

if awk -F '\t' '$2 ~ /^Tischtennis-Turnier-.+-x64(-(signed|unsigned))?\.(exe|zip)(\.sha256)?$/ { found = 1 } END { exit !found }' \
  "$first_release_state/assets.tsv"; then
  echo "The first-release fixture unexpectedly started with Windows assets." >&2
  exit 1
fi

printf 'first-release installer\n' > "$first_release_input/$new_installer"
write_test_zip "$first_release_input/$new_zip" "first-release ZIP"
(
  cd "$first_release_input"
  sha256sum "$new_installer" > "$new_installer.sha256"
  sha256sum "$new_zip" > "$new_zip.sha256"
)

run_publish v2.0.0 "$first_release_input" "$first_release_state" \
  > "$test_directory/first-release-publish.log" 2>&1 || {
    echo "Publishing Windows assets to a release without prior Windows assets failed." >&2
    cat "$test_directory/first-release-publish.log" >&2
    exit 1
  }
[[ "$(cat "$first_release_state/release-draft")" == false ]] || {
  echo "The first Windows release was not made public after verification." >&2
  exit 1
}
first_release_expected="$(
  printf '%s\n' \
    "$new_installer" \
    "$new_zip" \
    "$new_installer.sha256" \
    "$new_zip.sha256" |
    sort
)"
first_release_actual="$(
  awk -F '\t' \
    '$2 ~ /^Tischtennis-Turnier-.+-x64(-(signed|unsigned))?\.(exe|zip)(\.sha256)?$/ { print $2 }' \
    "$first_release_state/assets.tsv" |
    sort
)"
[[ "$first_release_actual" == "$first_release_expected" ]] || {
  printf 'The first Windows release did not attach exactly the four current assets.\nExpected:\n%s\nActual:\n%s\n' \
    "$first_release_expected" "$first_release_actual" >&2
  exit 1
}
for name in \
  "$new_installer" \
  "$new_zip" \
  "$new_installer.sha256" \
  "$new_zip.sha256"; do
  asset_id="$(awk -F '\t' -v name="$name" '$2 == name { print $1 }' "$first_release_state/assets.tsv")"
  [[ -n "$asset_id" ]] || {
    echo "The first Windows release is missing asset: $name" >&2
    exit 1
  }
  cmp -s "$first_release_input/$name" "$first_release_state/files/$name" || {
    echo "The first Windows release has different bytes for asset: $name" >&2
    exit 1
  }
done
bash "$repo_root/scripts/verify-windows-release-assets.sh" \
  "$first_release_state/files" \
  "$new_installer" \
  "$new_zip" \
  "$new_installer.sha256" \
  "$new_zip.sha256"
for name in release-notes.txt Tischtennis-Turnier-macos-arm64.dmg; do
  grep -Fq $'\t'"$name" "$first_release_state/assets.tsv" || {
    echo "The first Windows release detached unrelated asset: $name" >&2
    exit 1
  }
done
[[ "$(cat "$first_release_state/files/release-notes.txt")" == "first release notes" ]]
[[ "$(cat "$first_release_state/files/Tischtennis-Turnier-macos-arm64.dmg")" == "first release macOS download" ]]
for name in "$new_installer" "$new_zip"; do
  grep -Fq "$name"$'\t'"test-owner/test-repo"$'\t'"test-owner/test-repo/.github/workflows/windows-installer.yml" \
    "$first_release_state/attestation-verifications.tsv" || {
      echo "The first Windows release did not verify the attestation for $name." >&2
      exit 1
    }
done
grep -Fq "Verified the standalone Windows ZIP and SHA-256 through public release URLs." \
  "$test_directory/first-release-publish.log" || {
    echo "The first Windows release did not verify its public ZIP download." >&2
    cat "$test_directory/first-release-publish.log" >&2
    exit 1
  }
grep -Fq "Published and verified the complete Windows release asset set." \
  "$test_directory/first-release-publish.log"
echo "Passed first-release publishing without prior Windows assets, preserving unrelated downloads and verifying all four current assets."

create_empty_windows_release() {
  local release_state="$1"
  mkdir -p "$release_state/files"
  : > "$release_state/assets.tsv"
  : > "$release_state/issues.tsv"
  : > "$release_state/upload-count"
  printf '50' > "$release_state/next-id"
  printf 'false' > "$release_state/release-draft"
  printf 'first release notes\n' > "$release_state/files/release-notes.txt"
  printf 'first release macOS download\n' \
    > "$release_state/files/Tischtennis-Turnier-macos-arm64.dmg"
  printf '50\trelease-notes.txt\n' >> "$release_state/assets.tsv"
  printf '51\tTischtennis-Turnier-macos-arm64.dmg\n' \
    >> "$release_state/assets.tsv"
  printf '52' > "$release_state/next-id"
}

assert_first_release_failure_is_clean() {
  local release_state="$1"
  local before_directory="$2"
  local asset_names
  [[ "$(cat "$release_state/release-draft")" == true ]] || {
    echo "A failed first Windows release was not left as a draft." >&2
    exit 1
  }
  asset_names="$(
    awk -F '\t' \
      '$2 ~ /^Tischtennis-Turnier-.+-x64(-(signed|unsigned))?\.(exe|zip)(\.sha256)?$/ { print $2 }' \
      "$release_state/assets.tsv"
  )"
  [[ -z "$asset_names" ]] || {
    printf 'A failed first Windows release retained partial assets:\n%s\n' \
      "$asset_names" >&2
    exit 1
  }
  cmp -s "$before_directory/assets.tsv" "$release_state/assets.tsv" || {
    echo "A failed first Windows release changed unrelated asset records." >&2
    exit 1
  }
  diff -r "$before_directory/files" "$release_state/files" > /dev/null || {
    echo "A failed first Windows release changed unrelated asset bytes." >&2
    exit 1
  }
}

first_release_upload_failure="$test_directory/first-release-upload-failure"
create_empty_windows_release "$first_release_upload_failure"
mkdir -p "$test_directory/first-release-upload-failure-before"
cp "$first_release_upload_failure/assets.tsv" \
  "$test_directory/first-release-upload-failure-before/assets.tsv"
cp -a "$first_release_upload_failure/files" \
  "$test_directory/first-release-upload-failure-before/files"
if GH_MOCK_FAIL_UPLOAD_AT=3 \
  run_publish v2.0.0 "$first_release_input" "$first_release_upload_failure" \
    > "$test_directory/first-release-upload-failure.log" 2>&1; then
  echo "An interrupted first Windows release upload unexpectedly succeeded." >&2
  exit 1
fi
grep -Fq "simulated upload interruption" \
  "$test_directory/first-release-upload-failure.log" || {
  echo "The first-release upload interruption was not exercised." >&2
  cat "$test_directory/first-release-upload-failure.log" >&2
  exit 1
}
assert_first_release_failure_is_clean "$first_release_upload_failure" \
  "$test_directory/first-release-upload-failure-before"
echo "Passed cleanup check after an interrupted first Windows release upload."

first_release_public_failure="$test_directory/first-release-public-failure"
create_empty_windows_release "$first_release_public_failure"
mkdir -p "$test_directory/first-release-public-failure-before"
cp "$first_release_public_failure/assets.tsv" \
  "$test_directory/first-release-public-failure-before/assets.tsv"
cp -a "$first_release_public_failure/files" \
  "$test_directory/first-release-public-failure-before/files"
if GH_MOCK_PUBLIC_CORRUPT_NAME="$new_zip" \
  run_publish v2.0.0 "$first_release_input" "$first_release_public_failure" \
    > "$test_directory/first-release-public-failure.log" 2>&1; then
  echo "A corrupted public ZIP for the first Windows release unexpectedly passed." >&2
  exit 1
fi
grep -Fq "public Windows ZIP SHA-256 checksum does not match" \
  "$test_directory/first-release-public-failure.log" || {
  echo "The first-release public ZIP verification failure was not exercised." >&2
  cat "$test_directory/first-release-public-failure.log" >&2
  exit 1
}
assert_first_release_failure_is_clean "$first_release_public_failure" \
  "$test_directory/first-release-public-failure-before"
echo "Passed cleanup check after first-release public ZIP verification failed."

first_release_cleanup_failure="$test_directory/first-release-cleanup-failure"
create_empty_windows_release "$first_release_cleanup_failure"
printf '106\tWindows release remains hidden: v2.0.0\topen\n' \
  >> "$first_release_cleanup_failure/issues.tsv"
mkdir -p "$test_directory/first-release-cleanup-failure-before"
cp "$first_release_cleanup_failure/assets.tsv" \
  "$test_directory/first-release-cleanup-failure-before/assets.tsv"
cp -a "$first_release_cleanup_failure/files" \
  "$test_directory/first-release-cleanup-failure-before/files"
if GH_MOCK_PUBLIC_FAIL_NAME="$new_installer" \
  GH_MOCK_FAIL_DELETE_NAME="$new_installer" \
  run_publish v2.0.0 "$first_release_input" "$first_release_cleanup_failure" \
    > "$test_directory/first-release-cleanup-failure.log" 2>&1; then
  echo "A failed first-release cleanup unexpectedly succeeded." >&2
  exit 1
fi
[[ "$(cat "$first_release_cleanup_failure/release-draft")" == true ]] || {
  echo "A first-release cleanup failure left the release publicly visible." >&2
  exit 1
}
grep -Fq $'\t'"$new_installer" "$first_release_cleanup_failure/assets.tsv" || {
  echo "The simulated first-release deletion failure did not leave a partial Windows file attached." >&2
  cat "$test_directory/first-release-cleanup-failure.log" >&2
  exit 1
}
cmp -s "$first_release_input/$new_installer" \
  "$first_release_cleanup_failure/files/$new_installer" || {
  echo "The retained partial Windows file has unexpected contents." >&2
  exit 1
}
grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" || {
  echo "The first-release cleanup failure did not report the hidden release." >&2
  exit 1
}
grep -Fxq 'recovery-failed=true' "$test_directory/publisher-output" || {
  echo "The first-release cleanup failure did not report recovery failure." >&2
  exit 1
}
grep -Fxq 'recovery-failure=first-release-cleanup' \
  "$test_directory/publisher-output" || {
  echo "The first-release cleanup failure did not identify its alert category." >&2
  cat "$test_directory/first-release-cleanup-failure.log" >&2
  exit 1
}
grep -Fq "One or more files may remain attached to the hidden draft" \
  "$test_directory/first-release-cleanup-failure.log" || {
  echo "The first-release cleanup error did not explain that files may remain attached." >&2
  cat "$test_directory/first-release-cleanup-failure.log" >&2
  exit 1
}
awk -F '\t' \
  '$2 !~ /^Tischtennis-Turnier-.+-x64(-(signed|unsigned))?\.(exe|zip)(\.sha256)?$/ { print }' \
  "$first_release_cleanup_failure/assets.tsv" > \
  "$test_directory/first-release-cleanup-failure-unrelated-assets.tsv"
diff -u "$test_directory/first-release-cleanup-failure-before/assets.tsv" \
  "$test_directory/first-release-cleanup-failure-unrelated-assets.tsv" || {
  echo "A first-release cleanup failure changed unrelated release assets." >&2
  exit 1
}
for name in release-notes.txt Tischtennis-Turnier-macos-arm64.dmg; do
  cmp -s "$test_directory/first-release-cleanup-failure-before/files/$name" \
    "$first_release_cleanup_failure/files/$name" || {
    echo "A first-release cleanup failure changed unrelated asset bytes: $name" >&2
    exit 1
  }
done
[[ "$(awk -F '\t' '$1 == 106 { print $3 }' "$first_release_cleanup_failure/issues.tsv")" == open ]] || {
  echo "The failed first-release cleanup did not leave its recovery alert open." >&2
  exit 1
}

run_publish v2.0.0 "$first_release_input" "$first_release_cleanup_failure" \
  > "$test_directory/first-release-cleanup-retry.log" 2>&1 || {
  echo "The first-release cleanup retry did not repair and publish the hidden draft." >&2
  cat "$test_directory/first-release-cleanup-retry.log" >&2
  exit 1
}
[[ "$(cat "$first_release_cleanup_failure/release-draft")" == false ]] || {
  echo "The first-release cleanup retry did not publish the repaired release." >&2
  exit 1
}
retry_windows_assets="$(
  awk -F '\t' \
    '$2 ~ /^Tischtennis-Turnier-.+-x64(-(signed|unsigned))?\.(exe|zip)(\.sha256)?$/ { print $2 }' \
    "$first_release_cleanup_failure/assets.tsv" |
    sort
)"
[[ "$retry_windows_assets" == "$first_release_expected" ]] || {
  printf 'The first-release cleanup retry did not leave exactly the current Windows assets.\nExpected:\n%s\nActual:\n%s\n' \
    "$first_release_expected" "$retry_windows_assets" >&2
  exit 1
}
retry_windows_files="$(
  find "$first_release_cleanup_failure/files" -maxdepth 1 -type f \
    -regextype posix-extended \
    -regex '.*/Tischtennis-Turnier-.+-x64(-(signed|unsigned))?\.(exe|zip)(\.sha256)?' \
    -printf '%f\n' |
    sort
)"
[[ "$retry_windows_files" == "$first_release_expected" ]] || {
  printf 'The first-release cleanup retry left obsolete or missing Windows files.\nExpected:\n%s\nActual:\n%s\n' \
    "$first_release_expected" "$retry_windows_files" >&2
  exit 1
}
for name in \
  "$new_installer" \
  "$new_zip" \
  "$new_installer.sha256" \
  "$new_zip.sha256"; do
  cmp -s "$first_release_input/$name" \
    "$first_release_cleanup_failure/files/$name" || {
    echo "The first-release cleanup retry published different bytes for $name." >&2
    exit 1
  }
done
awk -F '\t' \
  '$2 !~ /^Tischtennis-Turnier-.+-x64(-(signed|unsigned))?\.(exe|zip)(\.sha256)?$/ { print }' \
  "$first_release_cleanup_failure/assets.tsv" > \
  "$test_directory/first-release-cleanup-retry-unrelated-assets.tsv"
diff -u "$test_directory/first-release-cleanup-failure-before/assets.tsv" \
  "$test_directory/first-release-cleanup-retry-unrelated-assets.tsv" || {
  echo "The first-release cleanup retry changed unrelated release asset records." >&2
  exit 1
}
for name in release-notes.txt Tischtennis-Turnier-macos-arm64.dmg; do
  cmp -s "$test_directory/first-release-cleanup-failure-before/files/$name" \
    "$first_release_cleanup_failure/files/$name" || {
    echo "The first-release cleanup retry changed unrelated asset bytes: $name" >&2
    exit 1
  }
done
[[ "$(awk -F '\t' '$1 == 106 { print $3 }' "$first_release_cleanup_failure/issues.tsv")" == closed ]] || {
  echo "The successful first-release cleanup retry did not close its recovery alert." >&2
  exit 1
}
echo "Passed hidden-release recovery reporting when first-release cleanup cannot delete a partial Windows file."
echo "Passed retry cleanup of a partial first-release draft while preserving unrelated downloads and closing its alert."

run_first_release_public_failure() {
  local scenario="$1"
  local failure_kind="$2"
  local expected_message="$3"
  local release_state="$test_directory/first-release-$scenario"
  local before_directory="$test_directory/first-release-$scenario-before"
  local log_file="$test_directory/first-release-$scenario.log"

  create_empty_windows_release "$release_state"
  mkdir -p "$before_directory"
  cp "$release_state/assets.tsv" "$before_directory/assets.tsv"
  cp -a "$release_state/files" "$before_directory/files"

  case "$failure_kind" in
    installer-download)
      if GH_MOCK_PUBLIC_FAIL_NAME="$new_installer" \
        run_publish v2.0.0 "$first_release_input" "$release_state" \
          > "$log_file" 2>&1; then
        echo "A failed first-release public installer download unexpectedly passed." >&2
        exit 1
      fi
      ;;
    installer-checksum-download)
      if GH_MOCK_PUBLIC_FAIL_NAME="$new_installer.sha256" \
        run_publish v2.0.0 "$first_release_input" "$release_state" \
          > "$log_file" 2>&1; then
        echo "A failed first-release public installer checksum download unexpectedly passed." >&2
        exit 1
      fi
      ;;
    installer-checksum-mismatch)
      if GH_MOCK_PUBLIC_CORRUPT_NAME="$new_installer" \
        run_publish v2.0.0 "$first_release_input" "$release_state" \
          > "$log_file" 2>&1; then
        echo "A mismatched first-release public installer checksum unexpectedly passed." >&2
        exit 1
      fi
      ;;
    *)
      echo "Unknown first-release public failure kind: $failure_kind" >&2
      exit 1
      ;;
  esac

  grep -Fq "$expected_message" "$log_file" || {
    echo "The first-release $scenario failure was not exercised." >&2
    cat "$log_file" >&2
    exit 1
  }
  grep -Fq "Verified the standalone Windows ZIP and SHA-256 through public release URLs." \
    "$log_file" || {
    echo "The first-release $scenario failure happened before public installer verification." >&2
    cat "$log_file" >&2
    exit 1
  }
  [[ "$(cat "$release_state/upload-count")" == 4 ]] || {
    echo "The first-release $scenario failure did not happen after all four assets uploaded." >&2
    exit 1
  }
  assert_first_release_failure_is_clean "$release_state" "$before_directory"
  grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" || {
    echo "The failed first-release $scenario did not report the hidden release." >&2
    exit 1
  }
  if grep -Fq 'recovery-failed=true' "$test_directory/publisher-output"; then
    echo "The successfully cleaned first-release $scenario reported a recovery failure." >&2
    exit 1
  fi
}

run_first_release_public_failure \
  installer-download \
  installer-download \
  "Failed to download the Windows installer from its public release URL"
echo "Passed cleanup check after first-release public installer download failed."

run_first_release_public_failure \
  installer-checksum-download \
  installer-checksum-download \
  "Failed to download the Windows installer checksum from its public release URL"
echo "Passed cleanup check after first-release public installer checksum download failed."

run_first_release_public_failure \
  installer-checksum-mismatch \
  installer-checksum-mismatch \
  "public Windows installer SHA-256 checksum does not match"
echo "Passed cleanup check after first-release public installer checksum verification failed."

first_release_attestation_failure="$test_directory/first-release-attestation-failure"
create_empty_windows_release "$first_release_attestation_failure"
mkdir -p "$test_directory/first-release-attestation-failure-before"
cp "$first_release_attestation_failure/assets.tsv" \
  "$test_directory/first-release-attestation-failure-before/assets.tsv"
cp -a "$first_release_attestation_failure/files" \
  "$test_directory/first-release-attestation-failure-before/files"
if GH_MOCK_REJECT_ATTESTATION="$new_installer" \
  run_publish v2.0.0 "$first_release_input" "$first_release_attestation_failure" \
    > "$test_directory/first-release-attestation-failure.log" 2>&1; then
  echo "A first Windows release with a failed installer attestation unexpectedly succeeded." >&2
  exit 1
fi
grep -Fq "mocked attestation subject does not match $new_installer" \
  "$test_directory/first-release-attestation-failure.log" || {
  echo "The first-release attestation failure was not exercised." >&2
  cat "$test_directory/first-release-attestation-failure.log" >&2
  exit 1
}
assert_first_release_failure_is_clean "$first_release_attestation_failure" \
  "$test_directory/first-release-attestation-failure-before"
grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" || {
  echo "A failed first-release attestation did not report the hidden release." >&2
  exit 1
}
echo "Passed cleanup check after first-release attestation verification failed."

first_release_draft_retry="$test_directory/first-release-draft-retry"
create_empty_windows_release "$first_release_draft_retry"
printf 'true' > "$first_release_draft_retry/release-draft"
for name in \
  "$new_installer" \
  "$new_zip" \
  "$new_installer.sha256" \
  "$new_zip.sha256"; do
  asset_id="$(cat "$first_release_draft_retry/next-id")"
  printf '%s\t%s\n' "$asset_id" "$name" \
    >> "$first_release_draft_retry/assets.tsv"
  printf '%s' "$((asset_id + 1))" \
    > "$first_release_draft_retry/next-id"
  cp "$first_release_input/$name" "$first_release_draft_retry/files/$name"
done
cp "$first_release_draft_retry/assets.tsv" \
  "$test_directory/first-release-draft-retry-assets.before"
cp -a "$first_release_draft_retry/files" \
  "$test_directory/first-release-draft-retry-files.before"
if run_publish v2.0.0 "$first_release_input" "$first_release_draft_retry" \
  > "$test_directory/first-release-draft-retry.log" 2>&1; then
  :
else
  echo "Publishing a complete draft Windows release retry failed." >&2
  cat "$test_directory/first-release-draft-retry.log" >&2
  exit 1
fi
[[ "$(cat "$first_release_draft_retry/release-draft")" == false ]] || {
  echo "The complete first-release draft retry was not made public." >&2
  exit 1
}
cmp -s "$test_directory/first-release-draft-retry-assets.before" \
  "$first_release_draft_retry/assets.tsv" || {
  echo "The complete first-release draft retry changed asset IDs or records." >&2
  exit 1
}
diff -r "$test_directory/first-release-draft-retry-files.before" \
  "$first_release_draft_retry/files" > /dev/null || {
  echo "The complete first-release draft retry changed asset bytes." >&2
  exit 1
}
[[ ! -s "$first_release_draft_retry/upload-count" ]] || {
  echo "The complete first-release draft retry uploaded duplicate assets." >&2
  exit 1
}
for name in "$new_installer" "$new_zip"; do
  grep -Fq "$name"$'\t'"test-owner/test-repo"$'\t'"test-owner/test-repo/.github/workflows/windows-installer.yml" \
    "$first_release_draft_retry/attestation-verifications.tsv" || {
      echo "The complete draft retry did not verify attestation for $name." >&2
      exit 1
    }
done
grep -Fq "Verified the standalone Windows ZIP and SHA-256 through public release URLs." \
  "$test_directory/first-release-draft-retry.log" || {
  echo "The complete draft retry did not verify its public ZIP checksum." >&2
  cat "$test_directory/first-release-draft-retry.log" >&2
  exit 1
}
grep -Fq "Verified the Windows installer and SHA-256 through public release URLs." \
  "$test_directory/first-release-draft-retry.log" || {
  echo "The complete draft retry did not verify its public installer checksum." >&2
  cat "$test_directory/first-release-draft-retry.log" >&2
  exit 1
}
echo "Passed complete first-release draft retry without duplicate uploads, changing asset IDs or bytes."

draft_public_verification_base="$test_directory/draft-public-verification-base"
cp -a "$first_release_draft_retry" "$draft_public_verification_base"
printf 'true' > "$draft_public_verification_base/release-draft"
for failed_public_asset in "$new_zip" "$new_installer"; do
  draft_public_failure_state="$test_directory/draft-public-failure-${failed_public_asset##*.}"
  cp -a "$draft_public_verification_base" "$draft_public_failure_state"
  cp "$draft_public_failure_state/assets.tsv" \
    "$test_directory/draft-public-failure-${failed_public_asset##*.}-assets.before"
  cp -a "$draft_public_failure_state/files" \
    "$test_directory/draft-public-failure-${failed_public_asset##*.}-files.before"
  if GH_MOCK_PUBLIC_FAIL_NAME="$failed_public_asset" \
    run_publish v2.0.0 "$first_release_input" "$draft_public_failure_state" \
      > "$test_directory/draft-public-failure-${failed_public_asset##*.}.log" 2>&1; then
    echo "A draft release with failed public verification unexpectedly succeeded for $failed_public_asset." >&2
    exit 1
  fi
  [[ "$(cat "$draft_public_failure_state/release-draft")" == true ]] || {
    echo "A failed public verification left the complete draft release visible for $failed_public_asset." >&2
    exit 1
  }
  cmp -s "$test_directory/draft-public-failure-${failed_public_asset##*.}-assets.before" \
    "$draft_public_failure_state/assets.tsv" || {
    echo "A failed public verification changed draft asset records for $failed_public_asset." >&2
    exit 1
  }
  diff -r "$test_directory/draft-public-failure-${failed_public_asset##*.}-files.before" \
    "$draft_public_failure_state/files" > /dev/null || {
    echo "A failed public verification changed draft asset bytes for $failed_public_asset." >&2
    exit 1
  }
  grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" || {
    echo "A failed public verification did not report the hidden draft for $failed_public_asset." >&2
    exit 1
  }
  if grep -Fq 'recovery-failed=true' "$test_directory/publisher-output"; then
    echo "A successfully hidden draft incorrectly reported a recovery failure for $failed_public_asset." >&2
    exit 1
  fi
  grep -Fxq 'draft=false' "$draft_public_failure_state/release-updates.tsv" || {
    echo "The draft was not made public for its public check: $failed_public_asset." >&2
    exit 1
  }
  grep -Fxq 'draft=true' "$draft_public_failure_state/release-updates.tsv" || {
    echo "The failed public check did not hide the draft again: $failed_public_asset." >&2
    exit 1
  }
done
draft_rehide_rejection_state="$test_directory/draft-rehide-rejection"
cp -a "$draft_public_verification_base" "$draft_rehide_rejection_state"
if GH_MOCK_PUBLIC_FAIL_NAME="$new_zip" \
  GH_MOCK_REJECT_REHIDE_AFTER_PUBLICATION=true \
  run_publish v2.0.0 "$first_release_input" "$draft_rehide_rejection_state" \
    > "$test_directory/draft-rehide-rejection.log" 2>&1; then
  echo "A failed public verification with a rejected re-hide unexpectedly succeeded." >&2
  exit 1
fi
[[ -f "$draft_rehide_rejection_state/rejected-draft-update" ]] || {
  echo "The mock did not reject the draft-state update after public verification failed." >&2
  cat "$test_directory/draft-rehide-rejection.log" >&2
  exit 1
}
[[ "$(cat "$draft_rehide_rejection_state/release-draft")" == false ]] || {
  echo "The rejected draft-state update did not leave the release publicly visible in the mock." >&2
  exit 1
}
if grep -Fxq 'release-hidden=true' "$test_directory/publisher-output"; then
  echo "The publisher reported the release hidden after GitHub rejected the draft-state update." >&2
  exit 1
fi
grep -Fxq 'recovery-failed=true' "$test_directory/publisher-output" || {
  echo "A rejected draft-state update did not report recovery failure." >&2
  cat "$test_directory/publisher-output" >&2
  exit 1
}
grep -Fxq 'recovery-failure=release-visibility' "$test_directory/publisher-output" || {
  echo "A rejected draft-state update did not identify the release visibility recovery failure." >&2
  cat "$test_directory/publisher-output" >&2
  exit 1
}
grep -Fq "manual attention is required" "$test_directory/draft-rehide-rejection.log" || {
  echo "The rejected draft-state update did not clearly request manual attention." >&2
  cat "$test_directory/draft-rehide-rejection.log" >&2
  exit 1
}
echo "Passed fail-closed public ZIP and installer checks for complete draft releases."

# Exercise the complete-draft shortcut with public ZIPs that download
# successfully but fail checksum or archive-integrity verification.
draft_corrupt_input="$test_directory/draft-corrupt-input"
cp -a "$first_release_input" "$draft_corrupt_input"
python3 - "$draft_corrupt_input/$new_zip" <<'PY'
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1], "w", compression=zipfile.ZIP_STORED) as archive:
    archive.writestr("package-content.txt", "complete draft CRC validation fixture")
PY
(
  cd "$draft_corrupt_input"
  sha256sum "$new_zip" > "$new_zip.sha256"
)
draft_corruption_base="$test_directory/draft-corruption-base"
cp -a "$draft_public_verification_base" "$draft_corruption_base"
cp "$draft_corrupt_input/$new_zip" "$draft_corruption_base/files/$new_zip"
cp "$draft_corrupt_input/$new_zip.sha256" \
  "$draft_corruption_base/files/$new_zip.sha256"

assert_complete_draft_public_failure() {
  local scenario="$1"
  local corruption_mode="$2"
  local failed_asset="$3"
  local asset_description="$4"
  local expected_error="$5"
  local failure_state="$test_directory/draft-corrupt-$scenario"
  local failure_log="$test_directory/draft-corrupt-$scenario.log"
  cp -a "$draft_corruption_base" "$failure_state"
  cp "$failure_state/assets.tsv" "$failure_state/assets.before"
  cp -a "$failure_state/files" "$failure_state/files.before"

  case "$corruption_mode" in
    checksum-mismatch|installer-checksum-mismatch)
      if GH_MOCK_PUBLIC_CORRUPT_NAME="$failed_asset" \
        run_publish v2.0.0 "$draft_corrupt_input" "$failure_state" \
          > "$failure_log" 2>&1; then
        echo "A complete draft with a public $asset_description checksum mismatch unexpectedly succeeded." >&2
        exit 1
      fi
      ;;
    checksum-name-mismatch)
      if GH_MOCK_PUBLIC_CHECKSUM_WRONG_NAME="$failed_asset" \
        run_publish v2.0.0 "$draft_corrupt_input" "$failure_state" \
          > "$failure_log" 2>&1; then
        echo "A complete draft with a public $asset_description checksum naming another file unexpectedly succeeded." >&2
        exit 1
      fi
      ;;
    malformed-checksum)
      if GH_MOCK_PUBLIC_MALFORMED_CHECKSUM_NAME="$failed_asset.sha256" \
        run_publish v2.0.0 "$draft_corrupt_input" "$failure_state" \
          > "$failure_log" 2>&1; then
        echo "A complete draft with a malformed public $asset_description checksum unexpectedly succeeded." >&2
        exit 1
      fi
      ;;
    public-download-failure)
      if GH_MOCK_PUBLIC_FAIL_NAME="$failed_asset" \
        run_publish v2.0.0 "$draft_corrupt_input" "$failure_state" \
          > "$failure_log" 2>&1; then
        echo "A complete draft with a failed public $asset_description download unexpectedly succeeded." >&2
        exit 1
      fi
      ;;
    invalid-zip)
      if GH_MOCK_PUBLIC_CRC_CORRUPT_NAME="$failed_asset" \
        run_publish v2.0.0 "$draft_corrupt_input" "$failure_state" \
          > "$failure_log" 2>&1; then
        echo "A complete draft with an invalid public ZIP unexpectedly succeeded." >&2
        exit 1
      fi
      ;;
    *)
      echo "Unknown complete-draft ZIP corruption mode: $corruption_mode" >&2
      exit 1
      ;;
  esac

  grep -Fq "$expected_error" "$failure_log" || {
    echo "The complete draft did not report its $scenario public $asset_description failure." >&2
    cat "$failure_log" >&2
    exit 1
  }
  [[ "$(cat "$failure_state/release-draft")" == true ]] || {
    echo "A complete draft with a $scenario public $asset_description failure remained visible." >&2
    exit 1
  }
  cmp -s "$failure_state/assets.before" "$failure_state/assets.tsv" || {
    echo "A complete draft $scenario public $asset_description failure changed existing asset records." >&2
    exit 1
  }
  diff -r "$failure_state/files.before" "$failure_state/files" > /dev/null || {
    echo "A complete draft $scenario public $asset_description failure changed existing asset bytes." >&2
    exit 1
  }
  [[ ! -s "$failure_state/upload-count" ]] || {
    echo "A complete draft $scenario public $asset_description failure uploaded duplicate assets." >&2
    exit 1
  }
  grep -Fxq 'release-hidden=true' "$test_directory/publisher-output" || {
    echo "A complete draft $scenario public $asset_description failure did not report the hidden release." >&2
    exit 1
  }
  if grep -Fq 'recovery-failed=true' "$test_directory/publisher-output"; then
    echo "A successfully hidden complete draft reported a recovery failure after the $asset_description failure." >&2
    exit 1
  fi
  [[ "$(tail -n 2 "$failure_state/release-updates.tsv")" == $'draft=false\ndraft=true' ]] || {
    echo "A complete draft $scenario public $asset_description failure did not hide the release after public verification." >&2
    exit 1
  }
}

assert_complete_draft_public_failure \
  checksum-mismatch \
  checksum-mismatch \
  "$new_zip" \
  ZIP \
  "public Windows ZIP SHA-256 checksum does not match"
assert_complete_draft_public_failure \
  zip-checksum-name-mismatch \
  checksum-name-mismatch \
  "$new_zip" \
  ZIP \
  "publicly downloaded Windows ZIP checksum names a different file"
assert_complete_draft_public_failure \
  malformed-zip-checksum \
  malformed-checksum \
  "$new_zip" \
  ZIP \
  "publicly downloaded Windows ZIP checksum has an invalid format"
assert_complete_draft_public_failure \
  zip-checksum-download \
  public-download-failure \
  "$new_zip.sha256" \
  "ZIP checksum" \
  "Failed to download the Windows ZIP checksum from its public release URL"
assert_complete_draft_public_failure \
  invalid-zip \
  invalid-zip \
  "$new_zip" \
  ZIP \
  "The publicly downloaded standalone Windows ZIP is damaged or unreadable: $new_zip"
assert_complete_draft_public_failure \
  installer-checksum-mismatch \
  installer-checksum-mismatch \
  "$new_installer" \
  installer \
  "public Windows installer SHA-256 checksum does not match"
assert_complete_draft_public_failure \
  malformed-installer-checksum \
  malformed-checksum \
  "$new_installer" \
  installer \
  "publicly downloaded Windows installer checksum has an invalid format"
assert_complete_draft_public_failure \
  installer-checksum-download \
  public-download-failure \
  "$new_installer.sha256" \
  "installer checksum" \
  "Failed to download the Windows installer checksum from its public release URL"
echo "Passed complete-draft public download, checksum, and ZIP archive-integrity failures without exposing or changing assets."

preview_draft_retry="$test_directory/preview-draft-retry"
preview_draft_input="$preview_draft_retry/current"
preview_draft_state="$preview_draft_retry/release"
preview_draft_version="2.1.0-rc.1"
preview_draft_tag="v$preview_draft_version"
preview_draft_installer="Tischtennis-Turnier-$preview_draft_version-x64-unsigned.exe"
preview_draft_zip="Tischtennis-Turnier-$preview_draft_version-x64-unsigned.zip"
mkdir -p "$preview_draft_state/files" "$preview_draft_input"
: > "$preview_draft_state/assets.tsv"
: > "$preview_draft_state/issues.tsv"
: > "$preview_draft_state/release-updates.tsv"
: > "$preview_draft_state/upload-count"
printf '200' > "$preview_draft_state/next-id"
printf 'true' > "$preview_draft_state/release-draft"
printf 'preview installer\n' > "$preview_draft_input/$preview_draft_installer"
write_test_zip "$preview_draft_input/$preview_draft_zip" "preview ZIP"
(
  cd "$preview_draft_input"
  sha256sum "$preview_draft_installer" > "$preview_draft_installer.sha256"
  sha256sum "$preview_draft_zip" > "$preview_draft_zip.sha256"
)
for name in \
  "$preview_draft_installer" \
  "$preview_draft_zip" \
  "$preview_draft_installer.sha256" \
  "$preview_draft_zip.sha256"; do
  asset_id="$(cat "$preview_draft_state/next-id")"
  printf '%s\t%s\n' "$asset_id" "$name" >> "$preview_draft_state/assets.tsv"
  printf '%s' "$((asset_id + 1))" > "$preview_draft_state/next-id"
  cp "$preview_draft_input/$name" "$preview_draft_state/files/$name"
done
cp "$preview_draft_state/assets.tsv" "$preview_draft_retry/assets.before"
cp -a "$preview_draft_state/files" "$preview_draft_retry/files.before"
run_publish "$preview_draft_tag" "$preview_draft_input" "$preview_draft_state" \
  > "$preview_draft_retry/publish.log" 2>&1 || {
    echo "Publishing a complete draft preview release retry failed." >&2
    cat "$preview_draft_retry/publish.log" >&2
    exit 1
  }
[[ "$(cat "$preview_draft_state/release-draft")" == false ]] || {
  echo "The complete draft preview release was not made public." >&2
  exit 1
}
cmp -s "$preview_draft_retry/assets.before" "$preview_draft_state/assets.tsv" || {
  echo "The complete draft preview retry changed asset IDs or records." >&2
  exit 1
}
diff -r "$preview_draft_retry/files.before" "$preview_draft_state/files" > /dev/null || {
  echo "The complete draft preview retry changed existing asset bytes." >&2
  exit 1
}
[[ ! -s "$preview_draft_state/upload-count" ]] || {
  echo "The complete draft preview retry uploaded duplicate assets." >&2
  exit 1
}
for name in "$preview_draft_installer" "$preview_draft_zip"; do
  grep -Fxq "$name"$'\t'"test-owner/test-repo"$'\t'"test-owner/test-repo/.github/workflows/windows-installer.yml"$'\ttrue' \
    "$preview_draft_state/attestation-verifications.tsv" || {
      echo "The complete draft preview retry did not verify $name while hidden." >&2
      exit 1
    }
done
grep -Fxq 'draft=false' "$preview_draft_state/release-updates.tsv" || {
  echo "The complete draft preview release was not published after verification." >&2
  exit 1
}
grep -Fq "Verified the standalone Windows ZIP and SHA-256 through public release URLs." \
  "$preview_draft_retry/publish.log" || {
  echo "The complete draft preview retry did not verify its public ZIP checksum." >&2
  cat "$preview_draft_retry/publish.log" >&2
  exit 1
}
grep -Fq "Verified the Windows installer and SHA-256 through public release URLs." \
  "$preview_draft_retry/publish.log" || {
  echo "The complete draft preview retry did not verify its public installer checksum." >&2
  cat "$preview_draft_retry/publish.log" >&2
  exit 1
}
echo "Passed complete draft preview recovery without duplicate uploads, publishing only after hidden-release verification."

# Keep an obsolete Windows build beyond GitHub's first 30-asset page.
large_release_state="$test_directory/large-release"
mkdir -p "$large_release_state/files"
: > "$large_release_state/assets.tsv"
: > "$large_release_state/issues.tsv"
: > "$large_release_state/upload-count"
: > "$large_release_state/asset-list-requests.tsv"
printf 'false' > "$large_release_state/release-draft"
printf '100' > "$large_release_state/next-id"
large_old_installer="Tischtennis-Turnier-1.0.0-x64-signed.exe"
large_old_zip="Tischtennis-Turnier-1.0.0-x64-signed.zip"
printf 'large release previous installer\n' > "$large_release_state/files/$large_old_installer"
printf 'large release previous ZIP\n' > "$large_release_state/files/$large_old_zip"
(
  cd "$large_release_state/files"
  sha256sum "$large_old_installer" > "$large_old_installer.sha256"
  sha256sum "$large_old_zip" > "$large_old_zip.sha256"
)
large_id=1
for name in \
  "$large_old_installer" \
  "$large_old_zip" \
  "$large_old_installer.sha256" \
  "$large_old_zip.sha256"; do
  printf '%s\t%s\n' "$large_id" "$name" >> "$large_release_state/assets.tsv"
  large_id=$((large_id + 1))
done
for index in $(seq 1 35); do
  name="community-resource-$index.txt"
  printf 'unrelated resource %s\n' "$index" > "$large_release_state/files/$name"
  printf '%s\t%s\n' "$large_id" "$name" >> "$large_release_state/assets.tsv"
  large_id=$((large_id + 1))
done
large_obsolete_name="Tischtennis-Turnier-1.5.0-x64-signed.zip"
printf 'obsolete Windows ZIP beyond first page\n' \
  > "$large_release_state/files/$large_obsolete_name"
printf '%s\t%s\n' "$large_id" "$large_obsolete_name" >> "$large_release_state/assets.tsv"
large_id=$((large_id + 1))
printf '%s' "$large_id" > "$large_release_state/next-id"

run_publish v2.0.0 "$input_directory" "$large_release_state" \
  > "$test_directory/large-release-publish.log" 2>&1 || {
    echo "Publishing the large release with a page-two obsolete Windows build failed." >&2
    cat "$test_directory/large-release-publish.log" >&2
    exit 1
  }
if grep -Fq $'\t'"$large_obsolete_name" "$large_release_state/assets.tsv"; then
  echo "The publisher left an obsolete Windows build from page two attached." >&2
  exit 1
fi
grep -Fq "Removing obsolete Windows release asset: $large_obsolete_name" \
  "$test_directory/large-release-publish.log" || {
    echo "The publisher did not report removing the page-two obsolete Windows build." >&2
    cat "$test_directory/large-release-publish.log" >&2
    exit 1
  }
for index in $(seq 1 35); do
  name="community-resource-$index.txt"
  grep -Fq $'\t'"$name" "$large_release_state/assets.tsv" || {
    echo "The publisher detached unrelated large-release asset: $name" >&2
    exit 1
  }
  [[ "$(cat "$large_release_state/files/$name")" == "unrelated resource $index" ]] || {
    echo "The publisher changed unrelated large-release asset: $name" >&2
    exit 1
  }
done
grep -Fq $'false\ttrue' "$large_release_state/asset-list-requests.tsv" || {
  echo "The final public release verification did not paginate its asset listing." >&2
  exit 1
}

# A simulated successful delete that leaves the page-two asset behind must
# still fail verification instead of publishing an incomplete cleanup.
large_obsolete_id="$(cat "$large_release_state/next-id")"
printf 'obsolete Windows ZIP remains after delete\n' \
  > "$large_release_state/files/$large_obsolete_name"
printf '%s\t%s\n' "$large_obsolete_id" "$large_obsolete_name" \
  >> "$large_release_state/assets.tsv"
printf '%s' "$((large_obsolete_id + 1))" > "$large_release_state/next-id"
if GH_MOCK_KEEP_ASSET_ONCE="$large_obsolete_name" \
  run_publish v2.0.0 "$input_directory" "$large_release_state" \
    > "$test_directory/large-release-retained.log" 2>&1; then
  echo "A page-two obsolete Windows build that survived deletion was accepted." >&2
  exit 1
fi
grep -Fq "The published Windows release still contains obsolete asset: $large_obsolete_name" \
  "$test_directory/large-release-retained.log" || {
    echo "Final release verification did not detect the retained page-two Windows build." >&2
    cat "$test_directory/large-release-retained.log" >&2
    exit 1
  }
grep -Fq $'true\ttrue' "$large_release_state/asset-list-requests.tsv" || {
  echo "The post-cleanup draft verification did not paginate its asset listing." >&2
  exit 1
}
for index in $(seq 1 35); do
  name="community-resource-$index.txt"
  grep -Fq $'\t'"$name" "$large_release_state/assets.tsv" || {
    echo "Rollback detached unrelated large-release asset: $name" >&2
    exit 1
  }
done
echo "Passed multi-page cleanup and final verification for obsolete Windows builds."
