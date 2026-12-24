$ErrorActionPreference = "Stop"

function Assert-True {
  param(
    [bool]$Condition,
    [string]$Message
  )

  if (-not $Condition) {
    throw $Message
  }
}

$packageScript = Join-Path $PSScriptRoot "package-windows-builds.ps1"
$testDirectory = Join-Path ([IO.Path]::GetTempPath()) "tt-turnier-incomplete-signing-test-$([guid]::NewGuid())"
$previousLocation = Get-Location
$originalCscLink = $env:CSC_LINK
$originalCscKeyPassword = $env:CSC_KEY_PASSWORD
$whitespaceOnly = [string]::Concat(" `t`r`n", [char]0x00A0, [char]0x2003)

try {
  New-Item -ItemType Directory -Path $testDirectory | Out-Null
  Set-Location -LiteralPath $testDirectory

  function pnpm {
    $global:PackagingCommandInvoked = $true
    throw "The packaging command must not run when signing secrets are incomplete."
  }

  $scenarios = @(
    @{
      Name = "certificate without password"
      CertificateBase64 = "test-certificate-without-a-password"
      Password = ""
    }
    @{
      Name = "whitespace-only certificate with password"
      CertificateBase64 = $whitespaceOnly
      Password = "test-password-without-a-certificate"
    }
    @{
      Name = "password without certificate"
      CertificateBase64 = ""
      Password = "test-password-without-a-certificate"
    }
    @{
      Name = "whitespace-only password with certificate"
      CertificateBase64 = "test-certificate-without-a-password"
      Password = $whitespaceOnly
    }
  )

  foreach ($scenario in $scenarios) {
    $env:WINDOWS_CERTIFICATE_BASE64 = $scenario.CertificateBase64
    $env:WINDOWS_CERTIFICATE_PASSWORD = $scenario.Password
    $env:CSC_LINK = "inherited-csc-link-sentinel"
    $env:CSC_KEY_PASSWORD = "inherited-csc-password-sentinel"
    $global:PackagingCommandInvoked = $false

    $packageOutput = @()
    $packageInvocationError = $null
    try {
      $packageOutput = @(& $packageScript *>&1)
    } catch {
      $packageInvocationError = $_
    }

    $packageOutputText = ($packageOutput | ForEach-Object { "$_" }) -join "`n"
    if ($packageInvocationError) {
      $packageOutputText += "`n$packageInvocationError"
    }

    Assert-True (
      $null -ne $packageInvocationError
    ) "Packaging unexpectedly succeeded with $($scenario.Name)."
    Assert-True (
      $packageOutputText -match "Set both WINDOWS_CERTIFICATE_BASE64 and WINDOWS_CERTIFICATE_PASSWORD"
    ) "Packaging did not fail with the expected incomplete-signing-secrets error for $($scenario.Name)."
    Assert-True (
      $packageOutputText -notmatch "(?i)unsigned"
    ) "Packaging labeled a build unsigned after rejecting $($scenario.Name)."
    Assert-True (
      -not $global:PackagingCommandInvoked
    ) "The installer or ZIP packaging command ran before the preflight failure for $($scenario.Name)."
    Assert-True (
      [string]::IsNullOrEmpty($env:CSC_LINK)
    ) "The incomplete-signing failure left CSC_LINK behind for $($scenario.Name)."
    Assert-True (
      [string]::IsNullOrEmpty($env:CSC_KEY_PASSWORD)
    ) "The incomplete-signing failure left CSC_KEY_PASSWORD behind for $($scenario.Name)."
    Assert-True (
      [string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_BASE64)
    ) "The incomplete-signing failure left WINDOWS_CERTIFICATE_BASE64 behind for $($scenario.Name)."
    Assert-True (
      [string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_PASSWORD)
    ) "The incomplete-signing failure left WINDOWS_CERTIFICATE_PASSWORD behind for $($scenario.Name)."

    $outputDirectory = Join-Path $testDirectory "generated-artifacts/tt-turnier-windows"
    $createdBuilds = @()
    if (Test-Path -LiteralPath $outputDirectory) {
      $createdBuilds = @(
        Get-ChildItem -LiteralPath $outputDirectory -File -Recurse |
          Where-Object { $_.Name -match "\.(exe|zip)$" }
      )
    }
    Assert-True (
      $createdBuilds.Count -eq 0
    ) "Packaging created an installer or ZIP despite $($scenario.Name)."
  }

  Write-Host "Verified all incomplete signing configurations fail before Windows packaging."
} finally {
  Remove-Item Env:WINDOWS_CERTIFICATE_BASE64 -ErrorAction SilentlyContinue
  Remove-Item Env:WINDOWS_CERTIFICATE_PASSWORD -ErrorAction SilentlyContinue
  Remove-Item function:pnpm -ErrorAction SilentlyContinue
  Remove-Variable PackagingCommandInvoked -Scope Global -ErrorAction SilentlyContinue
  if ($null -eq $originalCscLink) {
    Remove-Item Env:CSC_LINK -ErrorAction SilentlyContinue
  } else {
    $env:CSC_LINK = $originalCscLink
  }
  if ($null -eq $originalCscKeyPassword) {
    Remove-Item Env:CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
  } else {
    $env:CSC_KEY_PASSWORD = $originalCscKeyPassword
  }
  Set-Location -LiteralPath $previousLocation
  if (Test-Path -LiteralPath $testDirectory) {
    Remove-Item -LiteralPath $testDirectory -Recurse -Force
  }
}
