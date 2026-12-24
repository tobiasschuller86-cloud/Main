$ErrorActionPreference = "Stop"

$testDirectory = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $testDirectory | Out-Null

function Assert-InstallerChecksumRejected {
  param(
    [string]$Description,
    [string]$ExpectedError
  )

  $actualError = $null
  try {
    & "$PSScriptRoot/verify-windows-installer-checksum.ps1" -InstallerPath $installerPath
  } catch {
    $actualError = $_.Exception.Message
  }

  if ($actualError -cne $ExpectedError) {
    throw "Expected $Description to fail with '$ExpectedError', but received '$actualError'."
  }

  Write-Host "Passed rejection check for $Description."
}

try {
  $installerPath = Join-Path $testDirectory "Tischtennis-Turnier-1.2.3-x64-unsigned.exe"
  [IO.File]::WriteAllText($installerPath, "mock Windows installer bytes")
  [IO.File]::WriteAllText("$installerPath.sha256", "malformed checksum`n")

  Assert-InstallerChecksumRejected `
    "a malformed downloaded Windows installer checksum" `
    "The downloaded Windows installer checksum has an invalid format."

  $actualHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash
  [IO.File]::WriteAllText(
    "$installerPath.sha256",
    "$actualHash  another-installer.exe`n"
  )
  Assert-InstallerChecksumRejected `
    "a downloaded Windows installer checksum naming a different file" `
    "The downloaded Windows installer checksum names a different file."

  $replacementFirstCharacter = if ($actualHash[0] -eq "0") { "1" } else { "0" }
  $mismatchedHash = $replacementFirstCharacter + $actualHash.Substring(1)
  [IO.File]::WriteAllText(
    "$installerPath.sha256",
    "$mismatchedHash  $([IO.Path]::GetFileName($installerPath))`n"
  )
  Assert-InstallerChecksumRejected `
    "a downloaded Windows installer with an incorrect SHA-256 checksum" `
    "The downloaded Windows installer does not match its SHA-256 checksum."
} finally {
  Remove-Item -LiteralPath $testDirectory -Recurse -Force -ErrorAction SilentlyContinue
}
