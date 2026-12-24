$ErrorActionPreference = "Stop"
. "$PSScriptRoot/windows-packaging-timestamp.ps1"

function Assert-True {
  param(
    [bool]$Condition,
    [string]$Message
  )

  if (-not $Condition) {
    throw $Message
  }
}

$testOutputDirectory = Join-Path `
  ([IO.Path]::GetTempPath()) `
  "tt-turnier-timestamp-fallback-test-$([guid]::NewGuid())"
$global:TimestampFallbackCalls = @()
$global:TimestampFallbackScenario = "fallback"
$global:TimestampFallbackSawCleanOutput = $false

function pnpm {
  $arguments = @($args | ForEach-Object { "$_" })
  $timestampArgument = $arguments |
    Where-Object { $_ -like "--config.win.signtoolOptions.rfc3161TimeStampServer=*" } |
    Select-Object -First 1
  $timestampServer = if ($timestampArgument) {
    $timestampArgument.Substring("--config.win.signtoolOptions.rfc3161TimeStampServer=".Length)
  } else {
    $null
  }
  $global:TimestampFallbackCalls += [pscustomobject]@{
    Arguments = $arguments
    TimestampServer = $timestampServer
  }

  if ($global:TimestampFallbackScenario -eq "zip-outage") {
    $isZip = $arguments -contains "desktop:windows:zip:package"
    $artifact = Join-Path $testOutputDirectory $(if ($isZip) { "build.zip" } else { "build.exe" })
    if ($timestampServer -eq "secondary.test" -and -not $isZip) {
      $global:TimestampFallbackSawCleanOutput = @(
        Get-ChildItem -LiteralPath $testOutputDirectory -Force
      ).Count -eq 0
    }
    if ($timestampServer -eq "primary.test" -and $isZip) {
      $global:TimestampFallbackSawInstaller = Test-Path -LiteralPath (Join-Path $testOutputDirectory "build.exe")
      Set-Content -LiteralPath $artifact -Value "partial"
      Set-Content -LiteralPath (Join-Path $testOutputDirectory "partial-build.tmp") -Value "partial"
      Write-Output "SignTool Error: The timestamp server could not be reached."
      $global:LASTEXITCODE = 1
      return
    }
    Set-Content -LiteralPath $artifact -Value $timestampServer
    $global:LASTEXITCODE = 0
    return
  }

  if ($global:TimestampFallbackScenario -eq "fallback" -and $global:TimestampFallbackCalls.Count -eq 1) {
    Set-Content -LiteralPath (Join-Path $testOutputDirectory "partial-build.exe") -Value "partial"
    Write-Output "SignTool Error: The timestamp server could not be reached."
    $global:LASTEXITCODE = 1
    return
  }

  if ($global:TimestampFallbackScenario -eq "failure" -and $timestampServer -eq "secondary.test") {
    Write-Output "SignTool Error: The timestamp server is unavailable."
    $global:LASTEXITCODE = 1
    return
  }

  if ($global:TimestampFallbackScenario -eq "failure" -and $global:TimestampFallbackCalls.Count -eq 1) {
    Write-Output "SignTool Error: The timestamp server is unavailable."
    $global:LASTEXITCODE = 1
    return
  }

  if ($global:TimestampFallbackScenario -eq "non-timestamp") {
    Write-Output "electron-builder failed to locate a required file."
    $global:LASTEXITCODE = 1
    return
  }

  if ($global:TimestampFallbackScenario -eq "fallback" -and $timestampServer -eq "secondary.test") {
    $global:TimestampFallbackSawCleanOutput = -not (
      Test-Path -LiteralPath (Join-Path $testOutputDirectory "partial-build.exe")
    )
  }

  $global:LASTEXITCODE = 0
}

try {
  New-Item -ItemType Directory -Path $testOutputDirectory -Force | Out-Null
  Invoke-WindowsBuildPackagesWithTimestampFallback `
    -OutputDirectory $testOutputDirectory `
    -Signed $true `
    -TimestampServers @("primary.test", "secondary.test")

  Assert-True ($global:TimestampFallbackCalls.Count -eq 3) "The timestamp fallback did not rerun both packaging commands."
  Assert-True ($global:TimestampFallbackCalls[0].TimestampServer -eq "primary.test") "The primary timestamp authority was not tried first."
  Assert-True ($global:TimestampFallbackCalls[1].TimestampServer -eq "secondary.test") "The secondary timestamp authority was not used after a primary outage."
  Assert-True ($global:TimestampFallbackCalls[2].TimestampServer -eq "secondary.test") "The ZIP package did not use the fallback timestamp authority."
  Assert-True $global:TimestampFallbackSawCleanOutput "The fallback retry did not clear partial files from the failed build."

  Get-ChildItem -LiteralPath $testOutputDirectory -Force |
    Remove-Item -Recurse -Force
  $global:TimestampFallbackCalls = @()
  $global:TimestampFallbackScenario = "failure"
  $failureMessage = $null
  try {
    Invoke-WindowsBuildPackagesWithTimestampFallback `
      -OutputDirectory $testOutputDirectory `
      -Signed $true `
      -TimestampServers @("primary.test", "secondary.test")
  } catch {
    $failureMessage = $_.Exception.Message
  }
  Assert-True ($failureMessage -match "no configured timestamp authority") "Signed packaging did not fail closed when both timestamp authorities were unavailable."
  Assert-True ($global:TimestampFallbackCalls.Count -eq 2) "Packaging continued after every timestamp authority failed."
  Assert-True (
    $global:TimestampFallbackCalls[0].TimestampServer -eq "primary.test" -and
    $global:TimestampFallbackCalls[1].TimestampServer -eq "secondary.test"
  ) "The total-failure path did not try both timestamp authorities in order."

  Get-ChildItem -LiteralPath $testOutputDirectory -Force |
    Remove-Item -Recurse -Force
  $global:TimestampFallbackCalls = @()
  $global:TimestampFallbackScenario = "non-timestamp"
  $failureMessage = $null
  try {
    Invoke-WindowsBuildPackagesWithTimestampFallback `
      -OutputDirectory $testOutputDirectory `
      -Signed $true `
      -TimestampServers @("primary.test", "secondary.test")
  } catch {
    $failureMessage = $_.Exception.Message
  }
  Assert-True ($failureMessage -match "required file") "A non-timestamp packaging error was not reported."
  Assert-True ($global:TimestampFallbackCalls.Count -eq 1) "A non-timestamp packaging error incorrectly triggered the fallback."

  Get-ChildItem -LiteralPath $testOutputDirectory -Force |
    Remove-Item -Recurse -Force
  $global:TimestampFallbackCalls = @()
  $global:TimestampFallbackScenario = "zip-outage"
  $global:TimestampFallbackSawCleanOutput = $false
  $global:TimestampFallbackSawInstaller = $false
  Invoke-WindowsBuildPackagesWithTimestampFallback `
    -OutputDirectory $testOutputDirectory `
    -Signed $true `
    -TimestampServers @("primary.test", "secondary.test")

  $callSequence = @($global:TimestampFallbackCalls | ForEach-Object {
    $command = $_.Arguments | Where-Object { $_ -like "desktop:windows:*:package" }
    "$command@$($_.TimestampServer)"
  }) -join ","
  Assert-True ($callSequence -eq (@(
    "desktop:windows:installer:package@primary.test",
    "desktop:windows:zip:package@primary.test",
    "desktop:windows:installer:package@secondary.test",
    "desktop:windows:zip:package@secondary.test"
  ) -join ",")) "A ZIP timestamp outage did not retry both package commands with the secondary authority: $callSequence"
  Assert-True $global:TimestampFallbackSawInstaller "The ZIP outage was not simulated after a successful installer build."
  Assert-True $global:TimestampFallbackSawCleanOutput "The retry after a ZIP outage started with output from the failed build."
  $finalFiles = @(Get-ChildItem -LiteralPath $testOutputDirectory -Force | Sort-Object Name)
  Assert-True (($finalFiles.Name -join ",") -eq "build.exe,build.zip") "The staging directory does not contain exactly the retried build."
  foreach ($finalFile in $finalFiles) {
    Assert-True ((Get-Content -LiteralPath $finalFile.FullName -Raw).Trim() -eq "secondary.test") "The staging directory kept $($finalFile.Name) from the failed build."
  }

  Write-Host "Verified timestamp-authority fallback, complete timestamp outage failure, and non-timestamp error handling."
} finally {
  Remove-Item function:pnpm -ErrorAction SilentlyContinue
  Remove-Variable TimestampFallbackCalls -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable TimestampFallbackScenario -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable TimestampFallbackSawCleanOutput -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable TimestampFallbackSawInstaller -Scope Global -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $testOutputDirectory) {
    Remove-Item -LiteralPath $testOutputDirectory -Recurse -Force
  }
}
