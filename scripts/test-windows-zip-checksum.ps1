$ErrorActionPreference = "Stop"
. "$PSScriptRoot/windows-zip-checksum.ps1"

function Assert-True {
  param(
    [bool]$Condition,
    [string]$Message
  )

  if (-not $Condition) {
    throw $Message
  }
}

$testDirectory = Join-Path ([IO.Path]::GetTempPath()) "windows-zip-checksum-test-$([guid]::NewGuid().ToString('N'))"
$sourceDirectory = Join-Path $testDirectory "source"
$zipPath = Join-Path $testDirectory "Tischtennis Turnier test x64 unsigned.zip"
$checksumPath = "$zipPath.sha256"

try {
  New-Item -ItemType Directory -Path $sourceDirectory -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $sourceDirectory "readme.txt") -Value "Windows ZIP checksum test"
  Compress-Archive -Path (Join-Path $sourceDirectory "*") -DestinationPath $zipPath

  $hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
  $fileName = Split-Path -Leaf $zipPath
  $wrongHash = if ($hash -ceq ("0" * 64)) { "1" * 64 } else { "0" * 64 }
  $checksumCases = Get-Content -LiteralPath (Join-Path $PSScriptRoot "windows-zip-checksum-cases.json") -Raw |
    ConvertFrom-Json
  foreach ($checksumCase in $checksumCases) {
    $contents = $checksumCase.contents.
      Replace("{{HASH}}", $hash).
      Replace("{{UPPER_HASH}}", $hash.ToUpperInvariant()).
      Replace("{{WRONG_HASH}}", $wrongHash).
      Replace("{{FILENAME}}", $fileName).
      Replace("{{LOWERCASE_FILENAME}}", $fileName.ToLowerInvariant())
    $utf8 = [System.Text.UTF8Encoding]::new($false, $true)
    if ($checksumCase.encoding -eq "utf16le") {
      $checksumBytes = [System.Text.Encoding]::Unicode.GetPreamble() +
        [System.Text.Encoding]::Unicode.GetBytes($contents)
    } elseif ($checksumCase.encoding -eq "utf8-with-invalid-byte") {
      $invalidByteAfter = $checksumCase.invalidByteAfter.Replace("{{HASH}}", $hash)
      $splitIndex = $contents.IndexOf($invalidByteAfter) + $invalidByteAfter.Length
      $prefixBytes = $utf8.GetBytes($contents.Substring(0, $splitIndex))
      $suffixBytes = $utf8.GetBytes($contents.Substring($splitIndex))
      $checksumBytes = [byte[]]::new($prefixBytes.Length + 1 + $suffixBytes.Length)
      [Array]::Copy($prefixBytes, 0, $checksumBytes, 0, $prefixBytes.Length)
      $checksumBytes[$prefixBytes.Length] = 0xFF
      [Array]::Copy($suffixBytes, 0, $checksumBytes, $prefixBytes.Length + 1, $suffixBytes.Length)
    } else {
      $checksumBytes = $utf8.GetBytes($contents)
    }
    [IO.File]::WriteAllBytes($checksumPath, $checksumBytes)
    $checksumAccepted = $true
    $checksumError = $null
    try {
      Test-WindowsZipChecksum -ZipPath $zipPath
    } catch {
      $checksumAccepted = $false
      $checksumError = $_.Exception.Message
    }
    Assert-True `
      ($checksumAccepted -eq [bool]$checksumCase.valid) `
      "Checksum case '$($checksumCase.name)' had an unexpected acceptance result."
    if ($checksumCase.expectedError) {
      Assert-True `
        ($checksumError -eq $checksumCase.expectedError) `
        "Checksum case '$($checksumCase.name)' returned an unexpected error."
    }
  }

  $unicodeFileName = "Tischtennis-Turnier $([char]0x00DC)berpr$([char]0x00FC)fung.zip"
  $filenameChecksumCases = @(
    [pscustomobject]@{
      name = "exact non-ASCII filename"
      zipName = $unicodeFileName
      checksumName = $unicodeFileName
      valid = $true
    },
    [pscustomobject]@{
      name = "different non-ASCII checksum filename"
      zipName = $unicodeFileName
      checksumName = "Tischtennis-Turnier $([char]0x00DC)berpr$([char]0x00FC)fung-final.zip"
      valid = $false
      expectedError = "The downloaded Windows ZIP checksum names a different file."
    },
    [pscustomobject]@{
      name = "brackets and apostrophe in filename"
      zipName = "Tischtennis-Turnier [Final]'s.zip"
      checksumName = "Tischtennis-Turnier [Final]'s.zip"
      valid = $true
    }
  )
  foreach ($filenameChecksumCase in $filenameChecksumCases) {
    $filenameZipPath = Join-Path $testDirectory $filenameChecksumCase.zipName
    Compress-Archive `
      -Path (Join-Path $sourceDirectory "*") `
      -DestinationPath $filenameZipPath `
      -Force
    $filenameHash = (Get-FileHash -LiteralPath $filenameZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText(
      "$filenameZipPath.sha256",
      "$filenameHash  $($filenameChecksumCase.checksumName)`n",
      [System.Text.UTF8Encoding]::new($false)
    )

    $filenameChecksumError = $null
    try {
      Test-WindowsZipChecksum -ZipPath $filenameZipPath
    } catch {
      $filenameChecksumError = $_.Exception.Message
    }
    Assert-True `
      (($null -eq $filenameChecksumError) -eq [bool]$filenameChecksumCase.valid) `
      "Filename checksum case '$($filenameChecksumCase.name)' had an unexpected acceptance result."
    if ($filenameChecksumCase.expectedError) {
      Assert-True `
        ($filenameChecksumError -eq $filenameChecksumCase.expectedError) `
        "Filename checksum case '$($filenameChecksumCase.name)' returned an unexpected error."
    }
  }

  Remove-Item -LiteralPath $checksumPath
  $missingChecksumError = $null
  try {
    Test-WindowsZipChecksum -ZipPath $zipPath
  } catch {
    $missingChecksumError = $_.Exception.Message
  }
  Assert-True `
    ($missingChecksumError -eq "The downloaded Windows ZIP checksum is missing.") `
    "A missing Windows ZIP checksum was not rejected with the expected error."

  [IO.File]::WriteAllText($checksumPath, "$hash  $(Split-Path -Leaf $zipPath)`n")
  [IO.File]::AppendAllText($zipPath, "modified")
  $mismatchError = $null
  try {
    Test-WindowsZipChecksum -ZipPath $zipPath
  } catch {
    $mismatchError = $_.Exception.Message
  }

  Assert-True `
    ($mismatchError -eq "The downloaded Windows ZIP does not match its SHA-256 checksum.") `
    "A modified ZIP was not rejected with the expected checksum mismatch error."
  Write-Host "Passed shared Windows ZIP checksum cases and modified-file checks."
} finally {
  Remove-Item -LiteralPath $testDirectory -Recurse -Force -ErrorAction SilentlyContinue
}
