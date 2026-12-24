# Windows build repair verification

## Verify a downloaded Windows file

Before running the installer or extracting the portable ZIP, verify the downloaded
file's GitHub build provenance with the GitHub CLI (`gh`). In PowerShell, enter the
path to either the `.exe` installer or the `.zip` file:

```powershell
$file = Read-Host "Path to the downloaded installer or ZIP"
gh attestation verify $file --repo tobiasschuller86-cloud/Main --signer-workflow tobiasschuller86-cloud/Main/.github/workflows/windows-installer.yml
```

A successful verification confirms that the exact file was attested as an output
of the `Windows desktop builds` workflow in `tobiasschuller86-cloud/Main`, from
`.github/workflows/windows-installer.yml`. If verification fails, do not run or
extract that file; download it again from the project's official GitHub release
and retry.

Build provenance identifies the repository and workflow that produced a file. It
is separate from Authenticode: provenance does not identify the software
publisher or establish that a Windows publisher signature is trusted. Check the
installer's Authenticode signature separately in Windows file properties. A ZIP
file itself is not an Authenticode-signed executable.

## Scope

This repair addresses the workflow guard, signing preflight result contract, and
signed-package assertion failures exposed by the v1.0.2 Windows build. It does not
create a release, move a version tag, or publish official download files.

## Causes and safeguards

- Windows checkouts can contain CRLF. The workflow guard now normalizes line
  endings before locating jobs, with positive LF/CRLF cases and negative cases
  for missing jobs and incorrect time limits.
- PowerShell writes collection method return values to its success stream unless
  they are suppressed. Adding a code-signing OID emitted an integer alongside
  the certificate result. Member enumeration then converted the certificate
  property into an object array, allowing the downstream constructor to treat it
  as a path rather than certificate bytes. Collection indexes are suppressed,
  the packager explicitly passes bytes, and accepted fixtures must return one
  object containing a byte array that can reload its private key.
- The signed-output test previously passed a certificate object to a typed
  Boolean parameter. Timestamp presence is now tested explicitly. A focused
  assertion test accepts a real certificate object and rejects missing
  timestamps, mismatched publishers, unsigned output, and secret-bearing output.
- Packaging failures now retain the underlying error message after checking the
  captured diagnostic text for certificate/password exposure.
- Production trust, signature, publisher identity, timestamp, and cleanup checks
  remain enabled. Temporary machine-root trust is still confined to elevated
  Windows test infrastructure.

## Reproducible local checks

```sh
node scripts/test-windows-test-root-store.mjs
pwsh -NoProfile -NonInteractive -File scripts/test-windows-signing-certificate.ps1
pwsh -NoProfile -NonInteractive -File scripts/test-signed-output-assertions.ps1
pwsh -NoProfile -NonInteractive -File scripts/test-partial-windows-packaging-cleanup.ps1
pwsh -NoProfile -NonInteractive -File scripts/test-invalid-windows-signing-packaging.ps1
pwsh -NoProfile -NonInteractive -File scripts/test-incomplete-windows-signing-packaging.ps1
```

These checks passed locally. On Linux, the partial-cleanup test explicitly skips
its Windows-only signed scenario; local results do not establish Windows
Authenticode or timestamp validity.

## Windows evidence

- Initial diagnostic run:
  https://github.com/tobiasschuller86-cloud/Main/actions/runs/43738369828
  Certificate validation and signed-failure cleanup passed. Signed packaging
  proceeded successfully before exposing the separate Boolean assertion error.
- Corrected run:
  https://github.com/tobiasschuller86-cloud/Main/actions/runs/43738865212
  Tested source: `025b41a4c6a1a833f7d72c3a9e2ec061c163df4a`.
  The affected Windows jobs all passed:
  - `test-certificate-expiry (windows-latest)`:
    https://github.com/tobiasschuller86-cloud/Main/actions/runs/43738865212/job/132887400886
  - `test-partial-packaging-cleanup`:
    https://github.com/tobiasschuller86-cloud/Main/actions/runs/43738865212/job/132887400912
  - `test-signed-windows-packaging`:
    https://github.com/tobiasschuller86-cloud/Main/actions/runs/43738865212/job/132887578204

  The signed job verified actual installer and ZIP executable signatures,
  publisher identity, trusted timestamps, same-version signed rebuilds, and
  cleanup. The new signed-output assertion test also passed on Windows. Linux
  certificate validation, unsigned Windows packaging, and release asset tests
  passed in the same run.

  At the evidence checkpoint, the later `build-installer` job was still running.
  This report establishes success of the repaired signing/guard area, not a
  completed installer/application smoke run or a published release.

## Release boundary

The repair was transferred only to the reviewed `fix/windows-signing-ci` branch
on top of the destination repository's history. The runs use
`workflow_dispatch`, so the release-upload job must be skipped.

A separately approved release still needs to incorporate the verified source
and complete the release workflow. The existing published-ZIP verification
remains waiting until that release has its ZIP and matching SHA-256 sidecar.
Do not use temporary CI test-signed output as an official release download.
