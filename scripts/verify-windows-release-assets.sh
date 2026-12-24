#!/usr/bin/env bash
set -euo pipefail

if [[ ( $# -eq 6 && "$1" == "--public-download" ) ||
  ( $# -eq 5 && "$1" == "--public-installer-download" ) ]]; then
  public_installer=false
  if [[ "$1" == "--public-installer-download" ]]; then
    public_installer=true
  fi
  asset_url="$2"
  checksum_url="$3"
  asset_name="$4"
  checksum_name="$5"
  standalone_zip_count="${6:-}"
  if [[ "$public_installer" == true ]]; then
    asset_label="Windows installer"
    asset_kind="installer"
    expected_asset_pattern='Tischtennis-Turnier-*-x64*.exe'
  else
    asset_label="standalone Windows ZIP"
    asset_kind="ZIP"
    expected_asset_pattern='Tischtennis-Turnier-*-x64*.zip'
  fi

  if [[ ! "$asset_url" =~ ^https://github\.com/ ]] ||
    [[ ! "$checksum_url" =~ ^https://github\.com/ ]]; then
    echo "The public Windows release $asset_kind links must use GitHub HTTPS URLs." >&2
    exit 1
  fi
  if [[ "$asset_name" != $expected_asset_pattern ]]; then
    echo "The public Windows release $asset_kind has an unexpected filename: $asset_name" >&2
    exit 1
  fi
  if [[ "$checksum_name" != "$asset_name.sha256" ]]; then
    echo "The public Windows release $asset_kind checksum has an unexpected filename: $checksum_name" >&2
    exit 1
  fi
  if [[ "$public_installer" != true && "$standalone_zip_count" != 1 ]]; then
    echo "Expected exactly one standalone Windows ZIP in the release, found $standalone_zip_count." >&2
    exit 1
  fi

  public_directory="$(mktemp -d)"
  trap 'rm -rf "$public_directory"' EXIT
  if ! env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN \
    curl --disable --fail --location --silent --show-error \
      --output "$public_directory/$asset_name" "$asset_url"; then
    echo "Failed to download the $asset_label from its public release URL: $asset_url" >&2
    exit 1
  fi
  if ! env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN \
    curl --disable --fail --location --silent --show-error \
      --output "$public_directory/$checksum_name" "$checksum_url"; then
    echo "Failed to download the Windows $asset_kind checksum from its public release URL: $checksum_url" >&2
    exit 1
  fi

  mapfile -t public_checksum_lines < "$public_directory/$checksum_name"
  public_checksum_line="${public_checksum_lines[0]-}"
  public_checksum_line="${public_checksum_line%$'\r'}"
  if [[ ${#public_checksum_lines[@]} -ne 1 ||
    ! "$public_checksum_line" =~ ^([[:xdigit:]]{64})\ \ (.+)$ ]]; then
    echo "The publicly downloaded Windows $asset_kind checksum has an invalid format: $checksum_name" >&2
    exit 1
  fi
  if [[ "${BASH_REMATCH[2]}" != "$asset_name" ]]; then
    echo "The publicly downloaded Windows $asset_kind checksum names a different file: $checksum_name" >&2
    exit 1
  fi
  if ! (cd "$public_directory" && sha256sum --check --strict "$checksum_name"); then
    echo "The public Windows $asset_kind SHA-256 checksum does not match the downloaded $asset_kind: $asset_name" >&2
    exit 1
  fi

  if [[ "$public_installer" != true ]] && ! unzip -tqq "$public_directory/$asset_name"; then
    echo "The publicly downloaded standalone Windows ZIP is damaged or unreadable: $asset_name" >&2
    exit 1
  fi

  echo "Verified the $asset_label and SHA-256 through public release URLs."
  exit 0
fi

if [[ $# -ne 5 ]]; then
  echo "Usage: $0 <asset-directory> <installer> <zip> <installer-checksum> <zip-checksum>" >&2
  echo "       $0 --public-download <zip-url> <checksum-url> <zip> <checksum> <standalone-zip-count>" >&2
  echo "       $0 --public-installer-download <installer-url> <checksum-url> <installer> <checksum>" >&2
  exit 2
fi

asset_directory="$1"
installer_name="$2"
zip_name="$3"
installer_checksum_name="$4"
zip_checksum_name="$5"
if [[ "$installer_checksum_name" != "$installer_name.sha256" ]]; then
  echo "The published Windows installer checksum has an unexpected filename: $installer_checksum_name" >&2
  exit 1
fi
if [[ "$zip_checksum_name" != "$zip_name.sha256" ]]; then
  echo "The published Windows ZIP checksum has an unexpected filename: $zip_checksum_name" >&2
  exit 1
fi
expected_assets=(
  "$installer_name"
  "$zip_name"
  "$installer_checksum_name"
  "$zip_checksum_name"
)

for asset in "${expected_assets[@]}"; do
  if [[ ! -f "$asset_directory/$asset" ]]; then
    echo "The published Windows release is missing asset: $asset" >&2
    exit 1
  fi
done

for candidate in "$asset_directory"/Tischtennis-Turnier-*-x64*; do
  [[ -f "$candidate" ]] || continue
  candidate_name="$(basename "$candidate")"
  if [[ "$candidate_name" =~ ^Tischtennis-Turnier-.*-x64.*\.(exe|zip)(\.sha256)?$ ]]; then
    is_expected=false
    for expected in "${expected_assets[@]}"; do
      if [[ "$candidate_name" == "$expected" ]]; then
        is_expected=true
        break
      fi
    done
    if [[ "$is_expected" != true ]]; then
      echo "The published Windows release contains an unexpected or obsolete Windows asset: $candidate_name" >&2
      exit 1
    fi
  fi
done

verify_checksum_sidecar() {
  local checksum_name="$1"
  local expected_name="$2"
  local checksum_path="$asset_directory/$checksum_name"
  local -a lines=()
  mapfile -t lines < "$checksum_path"
  local checksum_line="${lines[0]-}"
  checksum_line="${checksum_line%$'\r'}"

  if [[ ${#lines[@]} -ne 1 || ! "$checksum_line" =~ ^([[:xdigit:]]{64})\ \ (.+)$ ]]; then
    echo "The published Windows release checksum has an invalid format: $checksum_name" >&2
    return 1
  fi
  if [[ "${BASH_REMATCH[2]}" != "$expected_name" ]]; then
    echo "The published Windows release checksum names a different file: $checksum_name" >&2
    return 1
  fi
}

verify_checksum_sidecar "$installer_checksum_name" "$installer_name"
verify_checksum_sidecar "$zip_checksum_name" "$zip_name"

(
  cd "$asset_directory"
  sha256sum --check --strict "$installer_checksum_name" "$zip_checksum_name"
)
