#!/usr/bin/env bash
set -euo pipefail

verifier="$PWD/scripts/verify-windows-release-assets.sh"
test_directory="$(mktemp -d)"
trap 'rm -rf "$test_directory"' EXIT

installer_name="Tischtennis-Turnier-1.2.3-x64-unsigned.exe"
zip_name="Tischtennis-Turnier-1.2.3-x64-unsigned.zip"
installer_checksum_name="$installer_name.sha256"
zip_checksum_name="$zip_name.sha256"

write_mock_assets() {
  rm -f "$test_directory"/Tischtennis-Turnier-*
  printf 'mock Windows installer bytes\n' > "$test_directory/$installer_name"
  printf 'mock Windows ZIP bytes\n' > "$test_directory/mock-zip-content.txt"
  (
    cd "$test_directory"
    zip -q "$zip_name" mock-zip-content.txt
  )
  rm "$test_directory/mock-zip-content.txt"
  (
    cd "$test_directory"
    sha256sum "$installer_name" > "$installer_checksum_name"
    sha256sum "$zip_name" > "$zip_checksum_name"
  )
}

verify_assets() {
  bash "$verifier" \
    "$test_directory" \
    "$installer_name" \
    "$zip_name" \
    "$installer_checksum_name" \
    "$zip_checksum_name" >/dev/null
}

assert_rejected() {
  local description="$1"
  if verify_assets >/dev/null 2>&1; then
    echo "$description was incorrectly accepted." >&2
    exit 1
  fi
  echo "Passed rejection check for $description."
}

assert_rejected_with_error() {
  local description="$1"
  local expected_error="$2"
  local output_path="$test_directory/rejection-output.log"
  if verify_assets >"$output_path" 2>&1; then
    echo "$description was incorrectly accepted." >&2
    exit 1
  fi
  if ! grep -Fq "$expected_error" "$output_path"; then
    echo "$description did not report the expected error: $expected_error" >&2
    cat "$output_path" >&2
    exit 1
  fi
  echo "Passed clear rejection check for $description."
}

convert_checksum_to_crlf() {
  local checksum_path="$1"
  sed 's/$/\r/' "$checksum_path" > "$checksum_path.crlf"
  mv "$checksum_path.crlf" "$checksum_path"
}

write_mock_assets
printf 'unrelated release notes\n' > "$test_directory/release-notes.txt"
verify_assets
[[ "$(cat "$test_directory/release-notes.txt")" == "unrelated release notes" ]]
echo "Passed verification for both Windows assets and unrelated release files."

write_mock_assets
convert_checksum_to_crlf "$test_directory/$installer_checksum_name"
convert_checksum_to_crlf "$test_directory/$zip_checksum_name"
verify_assets
echo "Passed verification for installer and ZIP checksums with CRLF endings."

write_mock_assets
printf 'malformed checksum\r\n' > "$test_directory/$installer_checksum_name"
assert_rejected_with_error \
  "a malformed CRLF installer checksum" \
  "The published Windows release checksum has an invalid format: $installer_checksum_name"

write_mock_assets
printf 'malformed checksum\r\n' > "$test_directory/$zip_checksum_name"
assert_rejected_with_error \
  "a malformed CRLF ZIP checksum" \
  "The published Windows release checksum has an invalid format: $zip_checksum_name"

mkdir -p "$test_directory/mock-bin"
cat > "$test_directory/mock-bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
output_path=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--output" ]]; then
    output_path="$2"
    shift 2
  else
    shift
  fi
done
cp "$PUBLIC_FIXTURE_DIR/$(basename "$output_path")" "$output_path"
EOF
chmod +x "$test_directory/mock-bin/curl"

verify_public_zip() {
  PATH="$test_directory/mock-bin:$PATH" \
    PUBLIC_FIXTURE_DIR="$test_directory" \
    bash "$verifier" \
      --public-download \
      "https://github.com/test-owner/test-repo/releases/download/v1.2.3/$zip_name" \
      "https://github.com/test-owner/test-repo/releases/download/v1.2.3/$zip_checksum_name" \
      "$zip_name" \
      "$zip_checksum_name" \
      1
}

assert_public_zip_rejected_with_error() {
  local description="$1"
  local expected_error="$2"
  local output_path="$test_directory/public-rejection-output.log"
  if verify_public_zip >"$output_path" 2>&1; then
    echo "$description was incorrectly accepted by the public verifier." >&2
    exit 1
  fi
  if ! grep -Fq "$expected_error" "$output_path"; then
    echo "The public verifier did not report the expected error for $description: $expected_error" >&2
    cat "$output_path" >&2
    exit 1
  fi
  echo "Passed clear public verifier rejection for $description."
}

write_mock_assets
convert_checksum_to_crlf "$test_directory/$zip_checksum_name"
verify_public_zip >/dev/null
echo "Passed public ZIP verification with a CRLF checksum."

printf 'malformed checksum\r\n' > "$test_directory/$zip_checksum_name"
if verify_public_zip >"$test_directory/public-crlf-output.log" 2>&1; then
  echo "The public verifier incorrectly accepted a malformed CRLF ZIP checksum." >&2
  exit 1
fi
grep -Fq "The publicly downloaded Windows ZIP checksum has an invalid format: $zip_checksum_name" \
  "$test_directory/public-crlf-output.log" || {
  echo "The public verifier did not clearly report the malformed CRLF checksum." >&2
  cat "$test_directory/public-crlf-output.log" >&2
  exit 1
}
echo "Passed clear public verifier rejection for a malformed CRLF ZIP checksum."

write_mock_assets
printf 'changed public ZIP bytes\n' >> "$test_directory/$zip_name"
assert_public_zip_rejected_with_error \
  "public ZIP bytes that do not match the checksum" \
  "The public Windows ZIP SHA-256 checksum does not match the downloaded ZIP: $zip_name"

write_mock_assets
printf '%s  another-build.zip\n' "$(sha256sum "$test_directory/$zip_name" | cut -d ' ' -f 1)" \
  > "$test_directory/$zip_checksum_name"
assert_public_zip_rejected_with_error \
  "a public ZIP checksum naming a different file" \
  "The publicly downloaded Windows ZIP checksum names a different file: $zip_checksum_name"

pwsh "$PWD/scripts/test-windows-installer-checksum.ps1"

if bash "$verifier" \
  --public-download \
  "https://github.com/test-owner/test-repo/releases/download/v1.2.3/$zip_name" \
  "https://github.com/test-owner/test-repo/releases/download/v1.2.3/$zip_checksum_name" \
  "$zip_name" \
  "$zip_checksum_name" \
  2 > "$test_directory/public-duplicate-output.log" 2>&1; then
  echo "The public verifier incorrectly accepted multiple standalone Windows ZIPs." >&2
  exit 1
fi
grep -Fq "Expected exactly one standalone Windows ZIP in the release, found 2." \
  "$test_directory/public-duplicate-output.log" || {
  echo "The public verifier did not clearly report multiple standalone Windows ZIPs." >&2
  exit 1
}
echo "Passed public verifier rejection for multiple standalone Windows ZIPs."

rm "$test_directory/$zip_name"
assert_rejected "a release missing its ZIP"

write_mock_assets
rm "$test_directory/$installer_checksum_name"
assert_rejected "a release missing its installer checksum"

write_mock_assets
rm "$test_directory/$zip_checksum_name"
assert_rejected "a release missing its ZIP checksum"

write_mock_assets
printf 'malformed checksum\n' > "$test_directory/$installer_checksum_name"
assert_rejected "a malformed installer checksum"

write_mock_assets
printf '%s  another-installer.exe\n' "$(sha256sum "$test_directory/$installer_name" | cut -d ' ' -f 1)" \
  > "$test_directory/$installer_checksum_name"
assert_rejected "an installer checksum naming a different file"

write_mock_assets
printf '%s  another-build.zip\n' "$(sha256sum "$test_directory/$zip_name" | cut -d ' ' -f 1)" \
  > "$test_directory/$zip_checksum_name"
assert_rejected "a ZIP checksum naming a different file"

write_mock_assets
printf 'altered installer bytes\n' > "$test_directory/$installer_name"
assert_rejected "altered installer bytes"

write_mock_assets
printf 'altered ZIP bytes\n' >> "$test_directory/$zip_name"
assert_rejected "altered ZIP bytes"

write_mock_assets
printf 'obsolete Windows ZIP\n' > "$test_directory/Tischtennis-Turnier-1.0.0-x64-signed.zip"
assert_rejected "an obsolete Windows build asset"

write_mock_assets
printf 'malformed checksum\nextra line\n' > "$test_directory/$zip_checksum_name"
assert_rejected "a multi-line ZIP checksum"
