import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(
  new URL("../.github/workflows/windows-installer.yml", import.meta.url),
  "utf8",
).replace(/\r\n?/g, "\n");
const validationScript = readFileSync(
  new URL("./verify-windows-release-installer-signature.ps1", import.meta.url),
  "utf8",
);
const validationTestScript = readFileSync(
  new URL("./test-windows-release-installer-signature.ps1", import.meta.url),
  "utf8",
);
const authenticodeTimestampTestScript = readFileSync(
  new URL("./test-windows-release-installer-authenticode-timestamps.ps1", import.meta.url),
  "utf8",
);
const zipValidationScript = readFileSync(
  new URL("./verify-windows-release-zip-executable-signature.ps1", import.meta.url),
  "utf8",
);

test("the Windows release validator requires a valid signature for signed installers", () => {
  assert.match(validationScript, /Get-AuthenticodeSignature -FilePath/);
  assert.match(validationScript, /Status -ne \[System\.Management\.Automation\.SignatureStatus\]::Valid/);
  assert.match(validationScript, /does not have a valid Authenticode signature/);
  assert.match(validationScript, /timestamp falls within the certificate's\s+# validity period/);
  assert.match(validationScript, /Status -ne \[System\.Management\.Automation\.SignatureStatus\]::NotSigned/);
  assert.match(validationTestScript, /Status = \[Management\.Automation\.SignatureStatus\]::NotTrusted[\s\S]*?TimeStamperCertificate = \$untrustedTimestampCertificate/);
  assert.match(validationTestScript, /Description = "before the publisher certificate validity period"[\s\S]*?AddMinutes\(-1\)/);
  assert.match(validationTestScript, /Description = "after the publisher certificate expiry"[\s\S]*?AddMinutes\(1\)/);
  assert.match(validationTestScript, /SigningTime = \$inPeriodTimestamp/);
  assert.match(workflow, /Test trusted timestamps for installers and ZIP executables[\s\S]*?test-windows-release-installer-signature\.ps1/);
  assert.match(workflow, /Verify real Authenticode timestamp validity windows[\s\S]*?test-windows-release-installer-authenticode-timestamps\.ps1/);
  assert.match(validationTestScript, /& \$zipValidatorPath[\s\S]*?ExpectedSignerThumbprint \$expiredPublisherCertificate\.Thumbprint/);
  assert.match(validationTestScript, /Status = \[Management\.Automation\.SignatureStatus\]::NotTrusted[\s\S]*?ExpectedSigning "signed"[\s\S]*?does not have a valid Authenticode signature/);
});

test("Windows creates real signed PE fixtures for timestamp validity-window checks", () => {
  assert.match(authenticodeTimestampTestScript, /PlatformID\]::Win32NT/);
  assert.match(authenticodeTimestampTestScript, /& \$SignToolPath sign/);
  assert.match(authenticodeTimestampTestScript, /Get-AuthenticodeSignature -FilePath/);
  assert.match(authenticodeTimestampTestScript, /TimeStamperCertificate/);
  assert.match(authenticodeTimestampTestScript, /before the publisher certificate validity period/);
  assert.match(authenticodeTimestampTestScript, /after the publisher certificate expiry/);
  assert.match(authenticodeTimestampTestScript, /in-window timestamp after publisher certificate expiry/);
  assert.match(authenticodeTimestampTestScript, /Set-TestClock -Time \$script:originalClock/);
});

test("published release installers and ZIPs are checked on Windows after upload", () => {
  const job = workflow.split("  verify-published-release-signature:\n")[1]?.split(/\n  [a-z][\w-]*:\n/)[0];
  assert.ok(job, "the post-publication Windows signature job must exist");
  assert.match(job, /needs: publish-release/);
  assert.match(job, /runs-on: windows-latest/);
  assert.match(job, /gh release download/);
  assert.match(job, /--pattern "Tischtennis-Turnier-\*-x64-\*\.zip"/);
  assert.match(job, /verify-windows-release-installer-signature\.ps1/);
  assert.match(job, /EXPECTED_SIGNER_THUMBPRINT: \$\{\{ needs\.publish-release\.outputs\.publisher-thumbprint \}\}/);
  assert.match(job, /-ExpectedSignerThumbprint \$env:EXPECTED_SIGNER_THUMBPRINT/);
  assert.doesNotMatch(job, /WINDOWS_CERTIFICATE_(?:BASE64|PASSWORD):/);
});

test("every executable in the published Windows ZIP is checked against the release signer", () => {
  const job = workflow.split("  verify-published-release-signature:\n")[1]?.split(/\n  [a-z][\w-]*:\n/)[0];
  assert.ok(job, "the post-publication Windows signature job must exist");
  assert.match(job, /Expected exactly one published Windows ZIP/);
  assert.match(job, /installer and ZIP do not have matching signing labels/);
  assert.match(job, /ZipFile\]::ExtractToDirectory\(\$zipBuilds\[0\]\.FullName, \$zipCheckDirectory\)/);
  assert.match(job, /Get-ChildItem -LiteralPath \$zipCheckDirectory -File -Recurse -Force/);
  assert.match(job, /Where-Object \{ \$_.Extension -ieq "\.exe" \}/);
  assert.match(job, /published Windows ZIP contains no executables to verify/);
  assert.match(job, /foreach \(\$zipExecutable in \$zipExecutables\)/);
  assert.match(job, /verify-windows-release-zip-executable-signature\.ps1/);
  assert.match(job, /-ExpectedSigning \$expectedSigning/);
  assert.match(job, /-ExpectedSignerThumbprint \$env:EXPECTED_SIGNER_THUMBPRINT/);
});

test("published release verification uses the publisher identity captured during packaging", () => {
  assert.match(workflow, /publisher-thumbprint: \$\{\{ steps\.package-windows-builds\.outputs\.publisher-thumbprint \}\}/);
  assert.match(workflow, /id: package-windows-builds[\s\S]*?Get-WindowsSigningCertificateInfo[\s\S]*?GITHUB_OUTPUT/);
  assert.match(workflow, /publisher-thumbprint: \$\{\{ needs\.build-installer\.outputs\.publisher-thumbprint \}\}/);
  assert.match(workflow, /publisher-thumbprint: \$\{\{ needs\.smoke-test-installer\.outputs\.publisher-thumbprint \}\}/);
});

test("the downloaded pre-publication installer uses the same signature validator", () => {
  const smokeJob = workflow.split("  smoke-test-installer:\n")[1]?.split(/\n  [a-z][\w-]*:\n/)[0];
  const publishJob = workflow.split("  publish-release:\n")[1]?.split(/\n  [a-z][\w-]*:\n/)[0];
  assert.ok(smokeJob, "the pre-publication Windows smoke-check job must exist");
  assert.ok(publishJob, "the Windows release upload job must exist");
  const signatureStep = smokeJob.split("- name: Verify downloaded Windows signatures and trusted timestamps\n")[1]?.split(/\n      - name:/)[0];
  assert.ok(signatureStep, "the pre-publication signature-check step must exist");
  assert.match(signatureStep, /EXPECTED_SIGNER_THUMBPRINT: \$\{\{ needs\.build-installer\.outputs\.publisher-thumbprint \}\}/);
  assert.match(signatureStep, /verify-windows-release-installer-signature\.ps1/);
  assert.match(signatureStep, /-ExpectedSignerThumbprint \$env:EXPECTED_SIGNER_THUMBPRINT/);
  assert.match(publishJob, /needs: smoke-test-installer/);
  assert.match(validationTestScript, /& \$validatorPath -InstallerPath \$signedPath\s*\}\s*"cannot be verified without the configured publisher certificate"/);
  assert.match(validationTestScript, /& \$validatorPath -InstallerPath \$unsignedPath -ExpectedSignerThumbprint ""/);
});

test("every downloaded ZIP executable must match the captured release signer", () => {
  const smokeJob = workflow.split("  smoke-test-installer:\n")[1]?.split(/\n  [a-z][\w-]*:\n/)[0];
  const signatureStep = smokeJob?.split("- name: Verify downloaded Windows signatures and trusted timestamps\n")[1]?.split(/\n      - name:/)[0];
  assert.ok(signatureStep, "the pre-publication signature-check step must exist");
  assert.match(signatureStep, /EXPECTED_SIGNER_THUMBPRINT: \$\{\{ needs\.build-installer\.outputs\.publisher-thumbprint \}\}/);
  assert.match(signatureStep, /verify-windows-release-zip-executable-signature\.ps1/);
  assert.match(signatureStep, /-ExpectedSigning \$expectedSigning/);
  assert.match(signatureStep, /-ExpectedSignerThumbprint \$env:EXPECTED_SIGNER_THUMBPRINT/);
  assert.match(zipValidationScript, /Status -ne \[System\.Management\.Automation\.SignatureStatus\]::NotSigned/);
  assert.match(zipValidationScript, /SignerCertificate\.Thumbprint/);
  assert.match(zipValidationScript, /does not match the configured publisher certificate/);
});
