$ErrorActionPreference = "Stop"
. "$PSScriptRoot/windows-test-root-store.ps1"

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
$testDirectory = Join-Path ([IO.Path]::GetTempPath()) "tt-turnier-partial-packaging-test-$([guid]::NewGuid())"
$previousLocation = Get-Location
$originalWindowsCertificateBase64 = $env:WINDOWS_CERTIFICATE_BASE64
$originalWindowsCertificatePassword = $env:WINDOWS_CERTIFICATE_PASSWORD
$originalCscLink = $env:CSC_LINK
$originalCscKeyPassword = $env:CSC_KEY_PASSWORD
$originalLastExitCode = $global:LASTEXITCODE
$global:PackagingScenario = ""
$global:PackagingCommandCount = 0
$global:PublicationMoveCount = 0
$global:BackupMoveCount = 0
$global:RecoveryMoveCount = 0
$global:MoveItemCallCount = 0
$global:StagingDirectories = [System.Collections.Generic.List[string]]::new()
$global:SigningEnvironmentSnapshots = [System.Collections.Generic.List[object]]::new()
$global:SigningMaterialWasPresent = $false
$global:SigningMaterialPath = $null
$global:PackagingTestSignerCertificate = $null
$testCertificate = $null
$testPrivateKey = $null
$testCertificateBytes = $null
$testCertificateBase64 = $null
$testCertificatePassword = $null
$rootStore = $null
$publisherStore = $null
$rootCertificateInstalled = $false
$publisherCertificateInstalled = $false

function global:pnpm {
  $global:PackagingCommandCount++
  if (
    [string]::IsNullOrWhiteSpace($env:WINDOWS_CERTIFICATE_BASE64) -and
    [string]::IsNullOrWhiteSpace($env:WINDOWS_CERTIFICATE_PASSWORD)
  ) {
    $global:SigningEnvironmentSnapshots.Add([pscustomobject]@{
      CscLink = $env:CSC_LINK
      CscKeyPassword = $env:CSC_KEY_PASSWORD
    })
  }
  $argumentsText = $args -join " "
  if ($global:PackagingScenario -eq "signed-verification-fails") {
    $global:SigningMaterialPath = $env:CSC_LINK
    $global:SigningMaterialWasPresent = (
      -not [string]::IsNullOrWhiteSpace($env:CSC_LINK) -and
      (Test-Path -LiteralPath $env:CSC_LINK) -and
      -not [string]::IsNullOrWhiteSpace($env:CSC_KEY_PASSWORD)
    )
  }
  $stagingArgument = $args | Where-Object { $_ -like "--config.directories.output=*" } | Select-Object -First 1
  if (-not $stagingArgument) {
    throw "The packaging command did not provide a staging output directory."
  }
  $stagingDirectory = $stagingArgument.Substring("--config.directories.output=".Length)
  $global:StagingDirectories.Add($stagingDirectory)
  New-Item -ItemType Directory -Path $stagingDirectory -Force | Out-Null
  $packageVersion = if ($global:PackagingScenario -eq "version-bump-succeeds") { "1.0.1" } else { "1.0.0" }

  if ($argumentsText -match "desktop:windows:installer:package") {
    Set-Content -LiteralPath (Join-Path $stagingDirectory "Tischtennis-Turnier-$packageVersion-x64.exe") -Value "partial installer"
    if ($global:PackagingScenario -eq "duplicate-installers") {
      Set-Content -LiteralPath (Join-Path $stagingDirectory "Tischtennis-Turnier-1.0.1-x64.exe") -Value "duplicate installer"
    }
    if ($global:PackagingScenario -eq "installer-fails") {
      $global:LASTEXITCODE = 1
      return
    }
    $global:LASTEXITCODE = 0
    return
  }

  if ($argumentsText -match "desktop:windows:zip:package") {
    $zipPath = Join-Path $stagingDirectory "Tischtennis-Turnier-$packageVersion-x64.zip"
    if ($global:PackagingScenario -eq "duplicate-zips") {
      Set-Content -LiteralPath (Join-Path $stagingDirectory "Tischtennis-Turnier-1.0.1-x64.zip") -Value "duplicate ZIP"
    }
    if ($global:PackagingScenario -in @("checksum-fails", "publish-fails", "rerun-succeeds", "first-build-succeeds", "version-bump-succeeds", "signed-verification-fails", "signed-publish-fails", "signed-label-switch", "signed-backup-move-fails", "unsigned-label-switch", "unsigned-first-publish-fails", "unsigned-publish-fails", "unsigned-publish-rollback-fails")) {
      $zipContentsDirectory = Join-Path $stagingDirectory "zip-contents"
      New-Item -ItemType Directory -Path $zipContentsDirectory | Out-Null
      Set-Content -LiteralPath (Join-Path $zipContentsDirectory "Tischtennis-Turnier.exe") -Value "test executable"
      Compress-Archive -Path (Join-Path $zipContentsDirectory "*") -DestinationPath $zipPath
    } else {
      Set-Content -LiteralPath $zipPath -Value "partial ZIP"
    }
    $global:LASTEXITCODE = if ($global:PackagingScenario -in @("checksum-fails", "zip-verification-fails", "publish-fails", "rerun-succeeds", "first-build-succeeds", "version-bump-succeeds", "signed-publish-fails", "signed-label-switch", "signed-backup-move-fails", "unsigned-label-switch", "signed-verification-fails", "unsigned-first-publish-fails", "unsigned-publish-fails", "unsigned-publish-rollback-fails", "duplicate-installers", "duplicate-zips")) { 0 } else { 1 }
    return
  }

  throw "Unexpected Windows packaging command: $argumentsText"
}

function global:Get-FileHash {
  param(
    [Parameter(Mandatory = $true)]
    [string]$LiteralPath,
    [Parameter(Mandatory = $true)]
    [string]$Algorithm
  )

  if (
    $global:PackagingScenario -eq "checksum-fails" -and
    @($global:StagingDirectories | Where-Object {
      $LiteralPath.StartsWith($_, [StringComparison]::OrdinalIgnoreCase)
    }).Count -gt 0
  ) {
    throw "Simulated Windows checksum generation failure."
  }

  Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm
}

function global:Get-AuthenticodeSignature {
  if ($global:PackagingScenario -in @("signed-publish-fails", "signed-label-switch")) {
    return [pscustomobject]@{
      Status = [System.Management.Automation.SignatureStatus]::Valid
      StatusMessage = "Valid"
      SignerCertificate = $global:PackagingTestSignerCertificate
      TimeStamperCertificate = $global:PackagingTestSignerCertificate
    }
  }

  [pscustomobject]@{
    Status = [System.Management.Automation.SignatureStatus]::NotSigned
    StatusMessage = "Not signed"
    SignerCertificate = $null
  }
}

function global:Move-Item {
  param(
    [Parameter(Mandatory = $true)]
    [string]$LiteralPath,
    [Parameter(Mandatory = $true)]
    [string]$Destination
  )

  $global:MoveItemCallCount++
  $isStagedBuildFile = $false
  foreach ($stagingDirectory in $global:StagingDirectories) {
    if ($LiteralPath.StartsWith($stagingDirectory, [StringComparison]::OrdinalIgnoreCase)) {
      $isStagedBuildFile = $true
      break
    }
  }
  if ($global:PackagingScenario -eq "signed-backup-move-fails" -and $Destination -match '[\\/]\.windows-build-backup-[^\\/]+[\\/]') {
    $global:BackupMoveCount++
    if ($global:BackupMoveCount -eq 2) {
      throw "Simulated failure while moving a previous signed asset into the transaction backup."
    }
  }
  if (
    $global:PackagingScenario -eq "unsigned-publish-rollback-fails" -and
    $LiteralPath -match '[\\/]\.windows-build-backup-[^\\/]+[\\/]' -and
    $Destination -notmatch '[\\/]\.windows-build-backup-[^\\/]+[\\/]'
  ) {
    $global:RecoveryMoveCount++
    if ($global:RecoveryMoveCount -eq 2) {
      throw "Simulated failure while restoring an original Windows release asset."
    }
  }
  if ($isStagedBuildFile -and $global:PackagingScenario -in @("publish-fails", "rerun-succeeds", "signed-publish-fails", "unsigned-label-switch", "unsigned-first-publish-fails", "unsigned-publish-fails", "unsigned-publish-rollback-fails", "duplicate-installers", "duplicate-zips")) {
    $global:PublicationMoveCount++
    $failedPublicationMove = if ($global:PackagingScenario -eq "unsigned-first-publish-fails") { 1 } else { 2 }
    if (
      $global:PackagingScenario -in @("publish-fails", "signed-publish-fails", "unsigned-first-publish-fails", "unsigned-publish-fails", "unsigned-publish-rollback-fails") -and
      $global:PublicationMoveCount -eq $failedPublicationMove
    ) {
      throw "Simulated failure while publishing Windows build files."
    }
  }

  Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination
}

try {
  New-Item -ItemType Directory -Path $testDirectory | Out-Null
  Set-Location -LiteralPath $testDirectory
  $env:WINDOWS_CERTIFICATE_BASE64 = ""
  $env:WINDOWS_CERTIFICATE_PASSWORD = ""

  foreach ($scenario in @("first-build-succeeds", "installer-fails", "zip-fails", "zip-verification-fails", "checksum-fails", "publish-fails", "rerun-succeeds", "version-bump-succeeds", "duplicate-installers", "duplicate-zips")) {
    $global:PackagingScenario = $scenario
    $global:PackagingCommandCount = 0
    $global:PublicationMoveCount = 0
    $global:MoveItemCallCount = 0
    $global:StagingDirectories.Clear()
    $global:SigningEnvironmentSnapshots.Clear()
    $global:SigningMaterialWasPresent = $false
    $global:SigningMaterialPath = $null
    Remove-Item Env:WINDOWS_CERTIFICATE_BASE64 -ErrorAction SilentlyContinue
    Remove-Item Env:WINDOWS_CERTIFICATE_PASSWORD -ErrorAction SilentlyContinue
    $env:CSC_LINK = "inherited-csc-link-sentinel"
    $env:CSC_KEY_PASSWORD = "inherited-csc-password-sentinel"
    $outputDirectory = Join-Path $testDirectory "generated-artifacts/tt-turnier-windows"
    New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
    Get-ChildItem -LiteralPath $outputDirectory -File |
      Where-Object { $_.Name -match '^Tischtennis-Turnier-.+-x64(?:-(?:signed|unsigned))?\.(?:exe|zip)(?:\.sha256)?$' } |
      Remove-Item -Force
    $previousAssets = @{
      "Tischtennis-Turnier-1.0.0-x64-unsigned.exe" = "previous installer"
      "Tischtennis-Turnier-1.0.0-x64-unsigned.exe.sha256" = "previous installer checksum"
      "Tischtennis-Turnier-1.0.0-x64-unsigned.zip" = "previous ZIP"
      "Tischtennis-Turnier-1.0.0-x64-unsigned.zip.sha256" = "previous ZIP checksum"
    }
    $previousAssetHashes = @{}
    if ($scenario -ne "first-build-succeeds") {
      foreach ($previousAsset in $previousAssets.GetEnumerator()) {
        $previousAssetPath = Join-Path $outputDirectory $previousAsset.Key
        Set-Content -LiteralPath $previousAssetPath -Value $previousAsset.Value
        $previousAssetHashes[$previousAsset.Key] = (Get-FileHash -LiteralPath $previousAssetPath -Algorithm SHA256).Hash
      }
    }
    if ($scenario -eq "version-bump-succeeds") {
      foreach ($assetName in @(
        "Tischtennis-Turnier-1.0.0-x64-unsigned.exe",
        "Tischtennis-Turnier-1.0.0-x64-unsigned.zip"
      )) {
        $assetPath = Join-Path $outputDirectory $assetName
        $assetHash = (Get-FileHash -LiteralPath $assetPath -Algorithm SHA256).Hash.ToLowerInvariant()
        Set-Content -LiteralPath "$assetPath.sha256" -Value "$assetHash  $assetName" -NoNewline
        $previousAssetHashes["$assetName.sha256"] = (Get-FileHash -LiteralPath "$assetPath.sha256" -Algorithm SHA256).Hash
      }
    }
    $unrelatedFile = Join-Path $outputDirectory "keep-this-local-note.txt"
    Set-Content -LiteralPath $unrelatedFile -Value "unrelated local file"

    $packageInvocationError = $null
    try {
      & $packageScript
    } catch {
      $packageInvocationError = $_
    }

    $isSuccessfulBuild = $scenario -in @("first-build-succeeds", "rerun-succeeds", "version-bump-succeeds")
    Assert-True (($null -eq $packageInvocationError) -eq $isSuccessfulBuild) "$scenario did not have the expected success or failure result."
    $expectedPackagingCommands = if ($scenario -eq "installer-fails") { 1 } else { 2 }
    Assert-True (
      $global:PackagingCommandCount -eq $expectedPackagingCommands
    ) "$scenario ran $($global:PackagingCommandCount) packaging steps; expected $expectedPackagingCommands. Failure: $($packageInvocationError.Exception.Message)"
    Assert-True (
      $global:SigningEnvironmentSnapshots.Count -eq $expectedPackagingCommands
    ) "$scenario did not capture the signing environment for every package command."
    foreach ($snapshot in $global:SigningEnvironmentSnapshots) {
      Assert-True (
        [string]::IsNullOrEmpty($snapshot.CscLink) -and
        [string]::IsNullOrEmpty($snapshot.CscKeyPassword)
      ) "$scenario exposed inherited CSC signing credentials to a package command."
    }
    if ($scenario -eq "checksum-fails") {
      Assert-True (
        $packageInvocationError.Exception.Message -match "Simulated Windows checksum generation failure"
      ) "The checksum failure scenario did not fail during checksum generation."
    }
    if ($scenario -eq "duplicate-installers") {
      Assert-True (
        $packageInvocationError.Exception.Message -match "found 2 installer\(s\) and 1 ZIP build\(s\)"
      ) "The duplicate-installer scenario did not reject both installer outputs before publication."
      Assert-True (
        $global:PublicationMoveCount -eq 0
      ) "The duplicate-installer scenario moved files during publication."
      Assert-True (
        $global:MoveItemCallCount -eq 0
      ) "The duplicate-installer scenario opened publication by moving files."
    }
    if ($scenario -eq "duplicate-zips") {
      Assert-True (
        $packageInvocationError.Exception.Message -match "found 1 installer\(s\) and 2 ZIP build\(s\)"
      ) "The duplicate-ZIP scenario did not reject both ZIP outputs before publication."
      Assert-True (
        $global:PublicationMoveCount -eq 0
      ) "The duplicate-ZIP scenario moved files during publication."
      Assert-True (
        $global:MoveItemCallCount -eq 0
      ) "The duplicate-ZIP scenario opened publication by moving files."
    }
    if ($scenario -eq "publish-fails") {
      Assert-True ($global:PublicationMoveCount -eq 2) "$scenario did not fail after a partial output commit."
    } elseif ($scenario -eq "rerun-succeeds") {
      Assert-True ($global:PublicationMoveCount -eq 4) "$scenario did not replace all four release files."
    }
    Assert-True (Test-Path -LiteralPath $unrelatedFile) "$scenario removed an unrelated file from the output directory."
    Assert-True ((Get-Content -LiteralPath $unrelatedFile -Raw).Trim() -eq "unrelated local file") "$scenario changed an unrelated output file."
    $backupDirectories = @(
      Get-ChildItem -LiteralPath $outputDirectory -Directory -Filter ".windows-build-backup-*"
    )
    Assert-True ($backupDirectories.Count -eq 0) "$scenario left a temporary output backup directory behind."

    $releaseFiles = @(
      Get-ChildItem -LiteralPath $outputDirectory -File |
        Where-Object { $_.Name -match "^Tischtennis-Turnier-.*\.(exe|zip)(\.sha256)?$" }
    )
    $expectedReleaseFileCount = if ($isSuccessfulBuild) { 4 } else { $previousAssets.Count }
    Assert-True ($releaseFiles.Count -eq $expectedReleaseFileCount) "$scenario changed the number of Windows release files."
    if ($scenario -eq "version-bump-succeeds") {
      foreach ($previousAsset in $previousAssets.GetEnumerator()) {
        Assert-True (
          -not (Test-Path -LiteralPath (Join-Path $outputDirectory $previousAsset.Key))
        ) "$scenario left stale prior-version release asset $($previousAsset.Key)."
      }
    } elseif ($scenario -ne "first-build-succeeds") {
      foreach ($previousAsset in $previousAssets.GetEnumerator()) {
        $previousAssetPath = Join-Path $outputDirectory $previousAsset.Key
        Assert-True (Test-Path -LiteralPath $previousAssetPath) "$scenario removed the Windows release asset $($previousAsset.Key)."
        if ($scenario -eq "rerun-succeeds") {
          Assert-True (
            (Get-FileHash -LiteralPath $previousAssetPath -Algorithm SHA256).Hash -ne $previousAssetHashes[$previousAsset.Key]
          ) "$scenario did not replace the previous Windows release asset $($previousAsset.Key)."
        } elseif (-not $isSuccessfulBuild) {
          Assert-True (
            (Get-Content -LiteralPath $previousAssetPath -Raw).Trim() -eq $previousAsset.Value
          ) "$scenario changed the previous Windows release asset $($previousAsset.Key)."
          if ($scenario -in @("duplicate-installers", "duplicate-zips")) {
            Assert-True (
              (Get-FileHash -LiteralPath $previousAssetPath -Algorithm SHA256).Hash -eq $previousAssetHashes[$previousAsset.Key]
            ) "$scenario changed the bytes of the previous Windows release asset $($previousAsset.Key)."
          }
        }
      }
    }
    if ($isSuccessfulBuild) {
      $expectedLabel = "unsigned"
      $expectedVersion = if ($scenario -eq "version-bump-succeeds") { "1.0.1" } else { "1.0.0" }
      foreach ($assetName in @(
        "Tischtennis-Turnier-$expectedVersion-x64-$expectedLabel.exe",
        "Tischtennis-Turnier-$expectedVersion-x64-$expectedLabel.zip"
      )) {
        $assetPath = Join-Path $outputDirectory $assetName
        $checksumPath = "$assetPath.sha256"
        $expectedChecksum = (Get-FileHash -LiteralPath $assetPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $checksumText = (Get-Content -LiteralPath $checksumPath -Raw).Trim()
        Assert-True (
          $checksumText -eq "$expectedChecksum  $assetName"
        ) "$scenario published a checksum that does not match $assetName."
      }
      $unsignedBuildFiles = @(
        Get-ChildItem -LiteralPath $outputDirectory -File |
          Where-Object { $_.Name -match "-unsigned\.(exe|zip)(\.sha256)?$" }
      )
      Assert-True ($unsignedBuildFiles.Count -eq 4) "$scenario did not publish the installer, ZIP, and checksums with unsigned labels."
      if ($scenario -eq "version-bump-succeeds") {
        $expectedVersionedNames = @(
          "Tischtennis-Turnier-1.0.1-x64-unsigned.exe",
          "Tischtennis-Turnier-1.0.1-x64-unsigned.exe.sha256",
          "Tischtennis-Turnier-1.0.1-x64-unsigned.zip",
          "Tischtennis-Turnier-1.0.1-x64-unsigned.zip.sha256"
        )
        Assert-True (
          (@($unsignedBuildFiles | ForEach-Object { $_.Name } | Sort-Object) -join "`n") -eq
          (@($expectedVersionedNames | Sort-Object) -join "`n")
        ) "$scenario left unexpected release files or omitted a new-version asset."
      }
    }
    Assert-True ($global:StagingDirectories.Count -gt 0) "$scenario did not record its temporary build directory."
    foreach ($stagingDirectory in $global:StagingDirectories) {
      Assert-True (-not (Test-Path -LiteralPath $stagingDirectory)) "$scenario left its temporary build directory behind."
    }
    Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_BASE64)) "$scenario left the certificate environment value behind."
    Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_PASSWORD)) "$scenario left the password environment value behind."
    Assert-True ([string]::IsNullOrEmpty($env:CSC_LINK)) "$scenario left CSC_LINK behind."
    Assert-True ([string]::IsNullOrEmpty($env:CSC_KEY_PASSWORD)) "$scenario left CSC_KEY_PASSWORD behind."
  }

  $concurrentTestDirectory = Join-Path $testDirectory "concurrent-publication"
  $concurrentOutputDirectory = Join-Path $concurrentTestDirectory "generated-artifacts/tt-turnier-windows"
  $concurrentGatePath = Join-Path $concurrentTestDirectory "first-file-published"
  $concurrentHarnessPath = Join-Path $concurrentTestDirectory "parallel-packaging-harness.ps1"
  New-Item -ItemType Directory -Path $concurrentOutputDirectory -Force | Out-Null
  foreach ($asset in @{
    "Tischtennis-Turnier-1.0.0-x64-unsigned.exe" = "preexisting installer"
    "Tischtennis-Turnier-1.0.0-x64-unsigned.exe.sha256" = "preexisting installer checksum"
    "Tischtennis-Turnier-1.0.0-x64-unsigned.zip" = "preexisting ZIP"
    "Tischtennis-Turnier-1.0.0-x64-unsigned.zip.sha256" = "preexisting ZIP checksum"
  }.GetEnumerator()) {
    Set-Content -LiteralPath (Join-Path $concurrentOutputDirectory $asset.Key) -Value $asset.Value
  }

  @'
$ErrorActionPreference = "Stop"
$global:ConcurrentStagingDirectories = [System.Collections.Generic.List[string]]::new()
$global:ConcurrentPublicationMoveCount = 0

function global:pnpm {
  $stagingArgument = $args | Where-Object { $_ -like "--config.directories.output=*" } | Select-Object -First 1
  if (-not $stagingArgument) {
    throw "The packaging command did not provide a staging output directory."
  }
  $stagingDirectory = $stagingArgument.Substring("--config.directories.output=".Length)
  $global:ConcurrentStagingDirectories.Add($stagingDirectory)
  New-Item -ItemType Directory -Path $stagingDirectory -Force | Out-Null
  if (($args -join " ") -match "desktop:windows:installer:package") {
    Set-Content -LiteralPath (Join-Path $stagingDirectory "Tischtennis-Turnier-2.0.0-x64.exe") -Value $env:PACKAGING_TEST_RUN_ID
    $global:LASTEXITCODE = 0
    return
  }
  if (($args -join " ") -match "desktop:windows:zip:package") {
    $contentsDirectory = Join-Path $stagingDirectory "zip-contents"
    New-Item -ItemType Directory -Path $contentsDirectory | Out-Null
    Set-Content -LiteralPath (Join-Path $contentsDirectory "Tischtennis-Turnier.exe") -Value $env:PACKAGING_TEST_RUN_ID
    Compress-Archive -Path (Join-Path $contentsDirectory "*") -DestinationPath (Join-Path $stagingDirectory "Tischtennis-Turnier-2.0.0-x64.zip")
    $global:LASTEXITCODE = 0
    return
  }
  throw "Unexpected Windows packaging command: $($args -join ' ')"
}

function global:Get-AuthenticodeSignature {
  [pscustomobject]@{
    Status = [System.Management.Automation.SignatureStatus]::NotSigned
    StatusMessage = "Not signed"
    SignerCertificate = $null
  }
}

function global:Move-Item {
  param(
    [Parameter(Mandatory = $true)]
    [string]$LiteralPath,
    [Parameter(Mandatory = $true)]
    [string]$Destination
  )

  $isStagedBuildFile = $false
  foreach ($stagingDirectory in $global:ConcurrentStagingDirectories) {
    if ($LiteralPath.StartsWith($stagingDirectory, [StringComparison]::OrdinalIgnoreCase)) {
      $isStagedBuildFile = $true
      break
    }
  }
  if ($isStagedBuildFile) {
    $global:ConcurrentPublicationMoveCount++
    if ($env:PACKAGING_TEST_RUN_ID -eq "first" -and $global:ConcurrentPublicationMoveCount -eq 1) {
      Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination
      Set-Content -LiteralPath $env:PACKAGING_TEST_GATE_PATH -Value "published"
      Start-Sleep -Milliseconds 1800
      return
    }
    if ($env:PACKAGING_TEST_RUN_ID -eq "first" -and $env:PACKAGING_TEST_FAIL -eq "true" -and $global:ConcurrentPublicationMoveCount -eq 2) {
      throw "Simulated overlapping publication failure."
    }
  }
  Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination
}

Set-Location -LiteralPath $env:PACKAGING_TEST_WORKDIR
$env:WINDOWS_CERTIFICATE_BASE64 = ""
$env:WINDOWS_CERTIFICATE_PASSWORD = ""
& $env:PACKAGING_TEST_SCRIPT
'@ | Set-Content -LiteralPath $concurrentHarnessPath -Encoding utf8

  $startConcurrentPackagingProcess = {
    param([string]$RunId, [bool]$FailPublication)
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $process.StartInfo.FileName = (Get-Command pwsh -CommandType Application -All | Select-Object -Last 1).Source
    $process.StartInfo.UseShellExecute = $false
    $process.StartInfo.RedirectStandardOutput = $true
    $process.StartInfo.RedirectStandardError = $true
    $process.StartInfo.ArgumentList.Add("-NoProfile")
    $process.StartInfo.ArgumentList.Add("-File")
    $process.StartInfo.ArgumentList.Add($concurrentHarnessPath)
    $process.StartInfo.Environment["PACKAGING_TEST_RUN_ID"] = $RunId
    $process.StartInfo.Environment["PACKAGING_TEST_FAIL"] = ([string]$FailPublication).ToLowerInvariant()
    $process.StartInfo.Environment["PACKAGING_TEST_GATE_PATH"] = $concurrentGatePath
    $process.StartInfo.Environment["PACKAGING_TEST_WORKDIR"] = $concurrentTestDirectory
    $process.StartInfo.Environment["PACKAGING_TEST_SCRIPT"] = $packageScript
    if (-not $process.Start()) {
      throw "Could not start concurrent packaging process '$RunId'."
    }
    return $process
  }

  $firstPackagingProcess = $null
  $secondPackagingProcess = $null
  try {
    $firstPackagingProcess = & $startConcurrentPackagingProcess "first" $true
    $gateDeadline = [datetime]::UtcNow.AddSeconds(30)
    while (-not (Test-Path -LiteralPath $concurrentGatePath) -and [datetime]::UtcNow -lt $gateDeadline) {
      if ($firstPackagingProcess.HasExited) {
        throw "The first packaging process exited before reaching the overlapping publication point: $($firstPackagingProcess.StandardError.ReadToEnd())"
      }
      Start-Sleep -Milliseconds 50
    }
    Assert-True (Test-Path -LiteralPath $concurrentGatePath) "The first packaging process did not pause during publication."
    $secondPackagingProcess = & $startConcurrentPackagingProcess "second" $false
    if (-not $firstPackagingProcess.WaitForExit(60000) -or -not $secondPackagingProcess.WaitForExit(60000)) {
      if (-not $firstPackagingProcess.HasExited) { $firstPackagingProcess.Kill($true) }
      if (-not $secondPackagingProcess.HasExited) { $secondPackagingProcess.Kill($true) }
      throw "Concurrent Windows packaging did not finish within 60 seconds."
    }
    $firstPackagingOutput = $firstPackagingProcess.StandardOutput.ReadToEnd()
    $firstPackagingError = $firstPackagingProcess.StandardError.ReadToEnd()
    $secondPackagingOutput = $secondPackagingProcess.StandardOutput.ReadToEnd()
    $secondPackagingError = $secondPackagingProcess.StandardError.ReadToEnd()
    Assert-True ($firstPackagingProcess.ExitCode -ne 0) "The simulated first publication unexpectedly succeeded."
    Assert-True ($firstPackagingError -match "Simulated overlapping publication failure") "The first publication did not fail at the injected partial-commit point. Output: $firstPackagingOutput`n$firstPackagingError"
    Assert-True ($secondPackagingProcess.ExitCode -eq 0) "The second publication failed while waiting for the first transaction. Output: $secondPackagingOutput`n$secondPackagingError"
  } finally {
    if ($firstPackagingProcess) { $firstPackagingProcess.Dispose() }
    if ($secondPackagingProcess) { $secondPackagingProcess.Dispose() }
  }

  $concurrentInstallerPath = Join-Path $concurrentOutputDirectory "Tischtennis-Turnier-2.0.0-x64-unsigned.exe"
  $concurrentZipPath = Join-Path $concurrentOutputDirectory "Tischtennis-Turnier-2.0.0-x64-unsigned.zip"
  Assert-True ((Get-Content -LiteralPath $concurrentInstallerPath -Raw).Trim() -eq "second") "The concurrent release contains an installer from the wrong packaging run."
  $concurrentArchive = [System.IO.Compression.ZipFile]::OpenRead($concurrentZipPath)
  try {
    $concurrentExecutable = $concurrentArchive.GetEntry("Tischtennis-Turnier.exe")
    Assert-True ($null -ne $concurrentExecutable) "The concurrent ZIP is missing Tischtennis-Turnier.exe."
    $concurrentExecutableReader = [IO.StreamReader]::new($concurrentExecutable.Open())
    try {
      Assert-True ($concurrentExecutableReader.ReadToEnd().Trim() -eq "second") "The concurrent release ZIP came from a different packaging run than its installer."
    } finally {
      $concurrentExecutableReader.Dispose()
    }
  } finally {
    $concurrentArchive.Dispose()
  }
  foreach ($assetPath in @($concurrentInstallerPath, $concurrentZipPath)) {
    $assetName = Split-Path -Leaf $assetPath
    $expectedChecksum = (Get-FileHash -LiteralPath $assetPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $actualChecksum = (Get-Content -LiteralPath "$assetPath.sha256" -Raw).Trim()
    Assert-True ($actualChecksum -eq "$expectedChecksum  $assetName") "Concurrent publication left an incomplete or mismatched checksum for $assetName."
  }
  Assert-True (
    @(
      Get-ChildItem -LiteralPath $concurrentOutputDirectory -File |
        Where-Object { $_.Name -match '^Tischtennis-Turnier-.*\.(exe|zip)(\.sha256)?$' }
    ).Count -eq 4
  ) "Concurrent publication did not leave exactly one complete installer, ZIP, and checksum set."
  Assert-True (
    @(
      Get-ChildItem -LiteralPath $concurrentOutputDirectory -Directory -Filter ".windows-build-backup-*"
    ).Count -eq 0
  ) "Concurrent publication left a transaction backup behind."

  $outputDirectory = Join-Path $testDirectory "generated-artifacts/tt-turnier-windows"
  Get-ChildItem -LiteralPath $outputDirectory -File |
    Where-Object { $_.Name -match '^Tischtennis-Turnier-.+-x64(?:-(?:signed|unsigned))?\.(?:exe|zip)(?:\.sha256)?$' } |
    Remove-Item -Force
  $previousSignedAssets = @{
    "Tischtennis-Turnier-1.0.0-x64-signed.exe" = "previous signed installer"
    "Tischtennis-Turnier-1.0.0-x64-signed.exe.sha256" = "previous signed installer checksum"
    "Tischtennis-Turnier-1.0.0-x64-signed.zip" = "previous signed ZIP"
    "Tischtennis-Turnier-1.0.0-x64-signed.zip.sha256" = "previous signed ZIP checksum"
  }
  $previousSignedAssetHashes = @{}
  foreach ($previousSignedAsset in $previousSignedAssets.GetEnumerator() | Where-Object { $_.Key -match '\.(exe|zip)$' }) {
    $previousSignedAssetPath = Join-Path $outputDirectory $previousSignedAsset.Key
    Set-Content -LiteralPath $previousSignedAssetPath -Value $previousSignedAsset.Value
  }
  foreach ($previousSignedAsset in $previousSignedAssets.GetEnumerator() | Where-Object { $_.Key -match '\.sha256$' }) {
    $previousSignedAssetPath = Join-Path $outputDirectory $previousSignedAsset.Key
    $signedAssetName = $previousSignedAsset.Key -replace '\.sha256$', ""
    $signedAssetPath = Join-Path $outputDirectory $signedAssetName
    $signedAssetHash = (Get-FileHash -LiteralPath $signedAssetPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Set-Content -LiteralPath $previousSignedAssetPath -Value "$signedAssetHash  $signedAssetName"
  }
  foreach ($previousSignedAsset in $previousSignedAssets.GetEnumerator()) {
    $previousSignedAssetPath = Join-Path $outputDirectory $previousSignedAsset.Key
    $previousSignedAssetHashes[$previousSignedAsset.Key] = (Get-FileHash -LiteralPath $previousSignedAssetPath -Algorithm SHA256).Hash
  }
  foreach ($failureScenario in @("unsigned-first-publish-fails", "unsigned-publish-fails")) {
    $global:PackagingScenario = $failureScenario
    $global:PackagingCommandCount = 0
    $global:PublicationMoveCount = 0
    $global:BackupMoveCount = 0
    $global:StagingDirectories.Clear()
    $global:SigningEnvironmentSnapshots.Clear()
    $env:WINDOWS_CERTIFICATE_BASE64 = ""
    $env:WINDOWS_CERTIFICATE_PASSWORD = ""
    $unsignedPublishError = $null
    try {
      & $packageScript
    } catch {
      $unsignedPublishError = $_
    }
    Assert-True ($null -ne $unsignedPublishError) "$failureScenario unexpectedly succeeded."
    $expectedFailedMove = if ($failureScenario -eq "unsigned-first-publish-fails") { 1 } else { 2 }
    Assert-True ($global:PublicationMoveCount -eq $expectedFailedMove) "$failureScenario did not fail at staged move $expectedFailedMove."
    Assert-True ($global:PackagingCommandCount -eq 2) "$failureScenario did not run both Windows packaging commands."
    Assert-True ($global:SigningEnvironmentSnapshots.Count -eq 2) "$failureScenario did not capture both packaging environments."
    foreach ($snapshot in $global:SigningEnvironmentSnapshots) {
      Assert-True (
        [string]::IsNullOrEmpty($snapshot.CscLink) -and
        [string]::IsNullOrEmpty($snapshot.CscKeyPassword)
      ) "$failureScenario exposed inherited CSC signing credentials to a package command."
    }
    $filesAfterFailedUnsignedSwitch = @(
      Get-ChildItem -LiteralPath $outputDirectory -File |
        Where-Object { $_.Name -match "^Tischtennis-Turnier-.*\.(exe|zip)(\.sha256)?$" }
    )
    Assert-True ($filesAfterFailedUnsignedSwitch.Count -eq $previousSignedAssets.Count) "$failureScenario left extra Windows release files."
    Assert-True (
      @($filesAfterFailedUnsignedSwitch | Where-Object { $_.Name -match "-unsigned\.(exe|zip)(\.sha256)?$" }).Count -eq 0
    ) "$failureScenario left unsigned files beside the restored signed release."
    Assert-True (
      @($filesAfterFailedUnsignedSwitch | Where-Object { $_.Name -match "-signed\.(exe|zip)(\.sha256)?$" }).Count -eq $previousSignedAssets.Count
    ) "$failureScenario did not restore the complete signed release."
    foreach ($previousSignedAsset in $previousSignedAssets.GetEnumerator()) {
      $previousSignedAssetPath = Join-Path $outputDirectory $previousSignedAsset.Key
      Assert-True (Test-Path -LiteralPath $previousSignedAssetPath) "$failureScenario removed $($previousSignedAsset.Key)."
      Assert-True (
        (Get-FileHash -LiteralPath $previousSignedAssetPath -Algorithm SHA256).Hash -eq $previousSignedAssetHashes[$previousSignedAsset.Key]
      ) "$failureScenario modified $($previousSignedAsset.Key)."
    }
    Assert-True (Test-Path -LiteralPath $unrelatedFile) "$failureScenario removed the unrelated output file."
    Assert-True ((Get-Content -LiteralPath $unrelatedFile -Raw).Trim() -eq "unrelated local file") "$failureScenario modified the unrelated output file."
    Assert-True (
      @(
        Get-ChildItem -LiteralPath $outputDirectory -Directory -Filter ".windows-build-backup-*"
      ).Count -eq 0
    ) "$failureScenario left a transaction backup behind."
    foreach ($stagingDirectory in $global:StagingDirectories) {
      Assert-True (-not (Test-Path -LiteralPath $stagingDirectory)) "$failureScenario left its temporary build directory behind."
    }
  }

  $global:PackagingScenario = "unsigned-publish-rollback-fails"
  $global:PackagingCommandCount = 0
  $global:PublicationMoveCount = 0
  $global:RecoveryMoveCount = 0
  $global:StagingDirectories.Clear()
  $global:SigningEnvironmentSnapshots.Clear()
  $env:WINDOWS_CERTIFICATE_BASE64 = ""
  $env:WINDOWS_CERTIFICATE_PASSWORD = ""
  $rollbackFailureError = $null
  try {
    & $packageScript
  } catch {
    $rollbackFailureError = $_
  }
  Assert-True ($null -ne $rollbackFailureError) "The publication and rollback failure scenario unexpectedly succeeded."
  Assert-True (
    $rollbackFailureError.Exception.Message -match "Previous assets could not be fully restored"
  ) "The surfaced error did not identify the incomplete restoration: $($rollbackFailureError.Exception.Message)"
  Assert-True (
    $rollbackFailureError.Exception.Message -match "Simulated failure while restoring an original Windows release asset"
  ) "The surfaced error did not include the rollback move failure: $($rollbackFailureError.Exception.Message)"
  Assert-True ($global:PublicationMoveCount -eq 2) "The rollback failure scenario did not fail after a partial publication."
  Assert-True ($global:RecoveryMoveCount -eq 2) "The rollback failure scenario did not fail on the second recovery move."
  Assert-True ($global:PackagingCommandCount -eq 2) "The rollback failure scenario did not run both Windows packaging commands."
  $recoveryBackupDirectories = @(
    Get-ChildItem -LiteralPath $outputDirectory -Directory -Force -Filter ".windows-build-backup-*"
  )
  Assert-True ($recoveryBackupDirectories.Count -eq 1) "The rollback failure scenario did not retain exactly one recovery backup directory; found $($recoveryBackupDirectories.Count) under '$outputDirectory'."
  Assert-True (
    $rollbackFailureError.Exception.Message -match [regex]::Escape($recoveryBackupDirectories[0].Name)
  ) "The surfaced error did not identify the retained recovery backup directory."
  $recoveryFiles = @(Get-ChildItem -LiteralPath $recoveryBackupDirectories[0].FullName -File)
  Assert-True ($recoveryFiles.Count -eq ($previousSignedAssets.Count - 1)) "The recovery backup did not retain the original assets that were not restored."
  foreach ($recoveryFile in $recoveryFiles) {
    Assert-True (
      $previousSignedAssets.ContainsKey($recoveryFile.Name)
    ) "The recovery backup contains an unexpected file: $($recoveryFile.Name)."
    Assert-True (
      (Get-FileHash -LiteralPath $recoveryFile.FullName -Algorithm SHA256).Hash -eq $previousSignedAssetHashes[$recoveryFile.Name]
    ) "The recovery backup changed the original asset $($recoveryFile.Name)."
  }
  foreach ($restoredAssetName in @($previousSignedAssets.Keys | Where-Object { -not (Test-Path -LiteralPath (Join-Path $recoveryBackupDirectories[0].FullName $_)) })) {
    $restoredAssetPath = Join-Path $outputDirectory $restoredAssetName
    Assert-True (Test-Path -LiteralPath $restoredAssetPath) "The first recovery move did not restore $restoredAssetName."
    Assert-True (
      (Get-FileHash -LiteralPath $restoredAssetPath -Algorithm SHA256).Hash -eq $previousSignedAssetHashes[$restoredAssetName]
    ) "The restored original asset $restoredAssetName changed."
  }
  Assert-True (Test-Path -LiteralPath $unrelatedFile) "The rollback failure scenario removed the unrelated output file."
  Assert-True ((Get-Content -LiteralPath $unrelatedFile -Raw).Trim() -eq "unrelated local file") "The rollback failure scenario changed the unrelated output file."
  foreach ($recoveryFile in $recoveryFiles) {
    Microsoft.PowerShell.Management\Move-Item `
      -LiteralPath $recoveryFile.FullName `
      -Destination (Join-Path $outputDirectory $recoveryFile.Name)
  }
  Remove-Item -LiteralPath $recoveryBackupDirectories[0].FullName -Recurse -Force
  foreach ($stagingDirectory in $global:StagingDirectories) {
    Assert-True (-not (Test-Path -LiteralPath $stagingDirectory)) "The rollback failure scenario left its temporary build directory behind."
  }

  $global:PackagingScenario = "signed-backup-move-fails"
  $global:PackagingCommandCount = 0
  $global:PublicationMoveCount = 0
  $global:BackupMoveCount = 0
  $global:StagingDirectories.Clear()
  $global:SigningEnvironmentSnapshots.Clear()
  $env:WINDOWS_CERTIFICATE_BASE64 = ""
  $env:WINDOWS_CERTIFICATE_PASSWORD = ""
  $signedBackupMoveError = $null
  try {
    & $packageScript
  } catch {
    $signedBackupMoveError = $_
  }
  Assert-True ($null -ne $signedBackupMoveError) "The signed release unexpectedly survived a simulated backup movement failure without reporting the failure."
  Assert-True (
    $signedBackupMoveError.Exception.Message -match "Simulated failure while moving a previous signed asset into the transaction backup"
  ) "The signed backup movement scenario failed for an unexpected reason."
  Assert-True ($global:BackupMoveCount -eq 2) "The signed backup movement scenario did not fail after moving one prior asset."
  Assert-True ($global:PublicationMoveCount -eq 0) "The signed backup movement scenario started publishing unsigned files before backing up the old release."
  Assert-True ($global:PackagingCommandCount -eq 2) "The signed backup movement scenario did not run both Windows packaging commands."
  $filesAfterFailedSignedBackupMove = @(
    Get-ChildItem -LiteralPath $outputDirectory -File |
      Where-Object { $_.Name -match "^Tischtennis-Turnier-.*\.(exe|zip)(\.sha256)?$" }
  )
  Assert-True ($filesAfterFailedSignedBackupMove.Count -eq $previousSignedAssets.Count) "The signed backup movement failure changed the number of release files."
  Assert-True (
    @($filesAfterFailedSignedBackupMove | Where-Object { $_.Name -match "-unsigned\.(exe|zip)(\.sha256)?$" }).Count -eq 0
  ) "The signed backup movement failure left unsigned files beside the signed release."
  Assert-True (
    @($filesAfterFailedSignedBackupMove | Where-Object { $_.Name -match "-signed\.(exe|zip)(\.sha256)?$" }).Count -eq $previousSignedAssets.Count
  ) "The signed backup movement failure did not restore all signed-labeled files."
  foreach ($previousSignedAsset in $previousSignedAssets.GetEnumerator()) {
    $previousSignedAssetPath = Join-Path $outputDirectory $previousSignedAsset.Key
    Assert-True (Test-Path -LiteralPath $previousSignedAssetPath) "The signed backup movement failure removed $($previousSignedAsset.Key)."
    Assert-True (
      (Get-FileHash -LiteralPath $previousSignedAssetPath -Algorithm SHA256).Hash -eq $previousSignedAssetHashes[$previousSignedAsset.Key]
    ) "The signed backup movement failure changed the bytes of $($previousSignedAsset.Key)."
  }
  Assert-True (Test-Path -LiteralPath $unrelatedFile) "The signed backup movement failure removed the unrelated output file."
  Assert-True ((Get-Content -LiteralPath $unrelatedFile -Raw).Trim() -eq "unrelated local file") "The signed backup movement failure modified the unrelated output file."
  Assert-True (
    @(
      Get-ChildItem -LiteralPath $outputDirectory -Directory -Filter ".windows-build-backup-*"
    ).Count -eq 0
  ) "The signed backup movement failure left a transaction backup behind."
  foreach ($stagingDirectory in $global:StagingDirectories) {
    Assert-True (-not (Test-Path -LiteralPath $stagingDirectory)) "The signed backup movement failure left its temporary build directory behind."
  }

  $global:PackagingScenario = "unsigned-label-switch"
  $global:PackagingCommandCount = 0
  $global:PublicationMoveCount = 0
  $global:StagingDirectories.Clear()
  $global:SigningEnvironmentSnapshots.Clear()
  $env:WINDOWS_CERTIFICATE_BASE64 = ""
  $env:WINDOWS_CERTIFICATE_PASSWORD = ""
  $unsignedSwitchError = $null
  try {
    & $packageScript
  } catch {
    $unsignedSwitchError = $_
  }
  Assert-True ($null -eq $unsignedSwitchError) "The successful unsigned label change failed: $($unsignedSwitchError.Exception.Message)"
  Assert-True ($global:PackagingCommandCount -eq 2) "The successful unsigned label change did not run both Windows packaging commands."
  Assert-True ($global:PublicationMoveCount -eq 4) "The successful unsigned label change did not publish all four Windows release files."
  $unsignedReleaseFiles = @(
    Get-ChildItem -LiteralPath $outputDirectory -File |
      Where-Object { $_.Name -match "^Tischtennis-Turnier-1\.0\.0-x64(?:-(?:signed|unsigned))?\.(exe|zip)(\.sha256)?$" }
  )
  $expectedUnsignedAssetNames = @(
    "Tischtennis-Turnier-1.0.0-x64-unsigned.exe",
    "Tischtennis-Turnier-1.0.0-x64-unsigned.exe.sha256",
    "Tischtennis-Turnier-1.0.0-x64-unsigned.zip",
    "Tischtennis-Turnier-1.0.0-x64-unsigned.zip.sha256"
  )
  Assert-True ($unsignedReleaseFiles.Count -eq 4) "The successful unsigned label change did not leave exactly four release files."
  Assert-True (
    (@($unsignedReleaseFiles | ForEach-Object { $_.Name } | Sort-Object) -join "`n") -eq
    (@($expectedUnsignedAssetNames | Sort-Object) -join "`n")
  ) "The successful unsigned label change left unexpected release files or omitted an unsigned asset."
  Assert-True (
    @($unsignedReleaseFiles | Where-Object { $_.Name -match "-signed\.(exe|zip)(\.sha256)?$" }).Count -eq 0
  ) "The successful unsigned label change left signed-labeled assets beside the unsigned release."
  foreach ($assetName in @(
    "Tischtennis-Turnier-1.0.0-x64-unsigned.exe",
    "Tischtennis-Turnier-1.0.0-x64-unsigned.zip"
  )) {
    $assetPath = Join-Path $outputDirectory $assetName
    $checksumText = (Get-Content -LiteralPath "$assetPath.sha256" -Raw).Trim()
    $expectedChecksum = (Get-FileHash -LiteralPath $assetPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Assert-True ($checksumText -eq "$expectedChecksum  $assetName") "The unsigned label change published an incorrect checksum for $assetName."
  }
  Assert-True (Test-Path -LiteralPath $unrelatedFile) "The successful unsigned label change removed the unrelated output file."
  Assert-True ((Get-Content -LiteralPath $unrelatedFile -Raw).Trim() -eq "unrelated local file") "The successful unsigned label change modified the unrelated output file."
  Assert-True (
    @(
      Get-ChildItem -LiteralPath $outputDirectory -Directory -Filter ".windows-build-backup-*"
    ).Count -eq 0
  ) "The successful unsigned label change left a transaction backup behind."
  foreach ($stagingDirectory in $global:StagingDirectories) {
    Assert-True (-not (Test-Path -LiteralPath $stagingDirectory)) "The successful unsigned label change left its temporary build directory behind."
  }

  Get-ChildItem -LiteralPath $outputDirectory -File |
    Where-Object { $_.Name -match '^Tischtennis-Turnier-.+-x64(?:-(?:signed|unsigned))?\.(?:exe|zip)(?:\.sha256)?$' } |
    Remove-Item -Force
  foreach ($previousAsset in $previousAssets.GetEnumerator()) {
    Set-Content -LiteralPath (Join-Path $outputDirectory $previousAsset.Key) -Value $previousAsset.Value
  }

  if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    Write-Host "Unsigned packaging cleanup, label-switch recovery, and overlapping-publication checks passed; signed PFX checks require Windows."
    return
  }

  $randomPasswordBytes = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
  $testCertificatePassword = [Convert]::ToBase64String($randomPasswordBytes)
  $testPrivateKey = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=TT Turnier Packaging Cleanup Test",
    $testPrivateKey,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true)
  )
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
      [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature,
      $true
    )
  )
  $codeSigningOids = [System.Security.Cryptography.OidCollection]::new()
  [void]$codeSigningOids.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.3"))
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($codeSigningOids, $true)
  )
  $testCertificate = $request.CreateSelfSigned(
    [datetimeoffset]::UtcNow.AddMinutes(-5),
    [datetimeoffset]::UtcNow.AddDays(60)
  )
  $testCertificateBytes = $testCertificate.Export(
    [System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,
    $testCertificatePassword
  )
  $testCertificateBase64 = [Convert]::ToBase64String($testCertificateBytes)
  $global:PackagingTestSignerCertificate = $testCertificate

  $rootStore = Open-WindowsTestRootStore
  Write-Host "Installing temporary root certificate for partial packaging cleanup test."
  $rootStore.Add($testCertificate)
  $rootCertificateInstalled = $true
  Write-Host "Temporary root installed; preparing signed cleanup scenario."
  $publisherStore = [System.Security.Cryptography.X509Certificates.X509Store]::new("TrustedPublisher", "CurrentUser")
  $publisherStore.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  $publisherStore.Add($testCertificate)
  $publisherCertificateInstalled = $true

  $global:PackagingScenario = "signed-verification-fails"
  $global:PackagingCommandCount = 0
  $global:StagingDirectories.Clear()
  $global:SigningMaterialWasPresent = $false
  $global:SigningMaterialPath = $null
  $env:WINDOWS_CERTIFICATE_BASE64 = $testCertificateBase64
  $env:WINDOWS_CERTIFICATE_PASSWORD = $testCertificatePassword
  $outputDirectory = Join-Path $testDirectory "generated-artifacts/tt-turnier-windows"
  $signedPackageOutput = @()
  $signedPackageError = $null
  try {
    $signedPackageOutput = @(& $packageScript *>&1)
  } catch {
    $signedPackageError = $_
  }
  $signedPackageOutputText = ($signedPackageOutput | ForEach-Object { "$_" }) -join "`n"
  if ($signedPackageError) {
    $signedPackageOutputText += "`n$signedPackageError"
  }
  Assert-True (
    -not $signedPackageOutputText.Contains($testCertificateBase64) -and
    -not $signedPackageOutputText.Contains($testCertificatePassword)
  ) "The signed packaging failure printed temporary certificate material."
  Write-Host $signedPackageOutputText
  Assert-True ($null -ne $signedPackageError) "The signed verification failure scenario unexpectedly succeeded."
  Assert-True ($global:SigningMaterialWasPresent) "The signed failure did not reach packaging with a prepared PFX and signing environment."
  Assert-True (
    -not $signedPackageOutputText.Contains($testCertificateBase64) -and
    -not $signedPackageOutputText.Contains($testCertificatePassword)
  ) "The signed packaging failure printed temporary certificate material."
  Assert-True ($global:PackagingCommandCount -eq 2) "The signed failure did not run both Windows packaging commands."
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_BASE64)) "The signed failure left the certificate environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_PASSWORD)) "The signed failure left the password environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_LINK)) "The signed failure left CSC_LINK behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_KEY_PASSWORD)) "The signed failure left CSC_KEY_PASSWORD behind."
  Assert-True (
    $global:SigningMaterialPath -and -not (Test-Path -LiteralPath $global:SigningMaterialPath)
  ) "The signed failure left its temporary PFX file behind."
  $signedReleaseFiles = @(
    Get-ChildItem -LiteralPath $outputDirectory -File |
      Where-Object { $_.Name -match "^Tischtennis-Turnier-.*\.(exe|zip)(\.sha256)?$" }
  )
  Assert-True ($signedReleaseFiles.Count -eq $previousAssets.Count) "The signed failure changed the number of previous Windows release files."
  foreach ($previousAsset in $previousAssets.GetEnumerator()) {
    $previousAssetPath = Join-Path $outputDirectory $previousAsset.Key
    Assert-True (Test-Path -LiteralPath $previousAssetPath) "The signed failure removed the previous Windows release asset $($previousAsset.Key)."
    Assert-True (
      (Get-Content -LiteralPath $previousAssetPath -Raw).Trim() -eq $previousAsset.Value
    ) "The signed failure changed the previous Windows release asset $($previousAsset.Key)."
  }
  foreach ($stagingDirectory in $global:StagingDirectories) {
    Assert-True (-not (Test-Path -LiteralPath $stagingDirectory)) "The signed failure left its temporary build directory behind."
  }

  $global:PackagingScenario = "signed-publish-fails"
  $global:PackagingCommandCount = 0
  $global:PublicationMoveCount = 0
  $global:StagingDirectories.Clear()
  $env:WINDOWS_CERTIFICATE_BASE64 = $testCertificateBase64
  $env:WINDOWS_CERTIFICATE_PASSWORD = $testCertificatePassword
  $signedPublishError = $null
  try {
    & $packageScript
  } catch {
    $signedPublishError = $_
  }
  Assert-True ($null -ne $signedPublishError) "The signed label-change publication failure unexpectedly succeeded."
  Assert-True ($global:PublicationMoveCount -eq 2) "The signed label-change failure did not occur during partial publication."
  $filesAfterFailedSwitch = @(
    Get-ChildItem -LiteralPath $outputDirectory -File |
      Where-Object { $_.Name -match "^Tischtennis-Turnier-.*\.(exe|zip)(\.sha256)?$" }
  )
  Assert-True ($filesAfterFailedSwitch.Count -eq 4) "The failed signed label change left extra Windows release files."
  $restoredUnsignedFiles = @(
    Get-ChildItem -LiteralPath $outputDirectory -File |
      Where-Object { $_.Name -match "^Tischtennis-Turnier-1\.0\.0-x64-unsigned\.(exe|zip)(\.sha256)?$" }
  )
  Assert-True ($restoredUnsignedFiles.Count -eq $previousAssets.Count) "The failed signed label change did not restore the complete unsigned release."
  Assert-True (
    @($filesAfterFailedSwitch | Where-Object { $_.Name -match "-signed\.(exe|zip)(\.sha256)?$" }).Count -eq 0
  ) "The failed signed label change left signed files beside the restored unsigned release."
  foreach ($previousAsset in $previousAssets.GetEnumerator()) {
    $previousAssetPath = Join-Path $outputDirectory $previousAsset.Key
    Assert-True (Test-Path -LiteralPath $previousAssetPath) "The failed signed label change removed $($previousAsset.Key)."
    Assert-True (
      (Get-Content -LiteralPath $previousAssetPath -Raw).Trim() -eq $previousAsset.Value
    ) "The failed signed label change modified $($previousAsset.Key)."
  }
  Assert-True (Test-Path -LiteralPath $unrelatedFile) "The failed signed label change removed the unrelated output file."
  Assert-True ((Get-Content -LiteralPath $unrelatedFile -Raw).Trim() -eq "unrelated local file") "The failed signed label change modified the unrelated output file."

  $global:PackagingScenario = "signed-label-switch"
  $global:PackagingCommandCount = 0
  $global:PublicationMoveCount = 0
  $global:StagingDirectories.Clear()
  $env:WINDOWS_CERTIFICATE_BASE64 = $testCertificateBase64
  $env:WINDOWS_CERTIFICATE_PASSWORD = $testCertificatePassword
  $signedSwitchError = $null
  try {
    & $packageScript
  } catch {
    $signedSwitchError = $_
  }
  Assert-True ($null -eq $signedSwitchError) "The successful signed label change failed: $($signedSwitchError.Exception.Message)"
  $signedReleaseFiles = @(
    Get-ChildItem -LiteralPath $outputDirectory -File |
      Where-Object { $_.Name -match "^Tischtennis-Turnier-1\.0\.0-x64-signed\.(exe|zip)(\.sha256)?$" }
  )
  Assert-True ($signedReleaseFiles.Count -eq 4) "The successful signed label change did not publish exactly four signed release files."
  Assert-True (
    @(
      Get-ChildItem -LiteralPath $outputDirectory -File |
        Where-Object { $_.Name -match "^Tischtennis-Turnier-1\.0\.0-x64-unsigned\.(exe|zip)(\.sha256)?$" }
    ).Count -eq 0
  ) "The successful signed label change left stale unsigned release files."
  foreach ($assetName in @(
    "Tischtennis-Turnier-1.0.0-x64-signed.exe",
    "Tischtennis-Turnier-1.0.0-x64-signed.zip"
  )) {
    $assetPath = Join-Path $outputDirectory $assetName
    $checksumText = (Get-Content -LiteralPath "$assetPath.sha256" -Raw).Trim()
    $expectedChecksum = (Get-FileHash -LiteralPath $assetPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Assert-True ($checksumText -eq "$expectedChecksum  $assetName") "The signed label change published an incorrect checksum for $assetName."
  }
  Assert-True (Test-Path -LiteralPath $unrelatedFile) "The signed label change removed the unrelated output file."
  Assert-True ((Get-Content -LiteralPath $unrelatedFile -Raw).Trim() -eq "unrelated local file") "The signed label change modified the unrelated output file."

  Write-Host "Passed Windows packaging cleanup checks, including first-build publication, label changes, and failure recovery."
} finally {
  if ($publisherStore) {
    try {
      if ($publisherCertificateInstalled -and $testCertificate) {
        $publisherStore.Remove($testCertificate)
      }
    } finally {
      $publisherStore.Close()
    }
  }
  if ($rootStore) {
    try {
      if ($rootCertificateInstalled -and $testCertificate) {
        $rootStore.Remove($testCertificate)
      }
    } finally {
      $rootStore.Close()
    }
  }
  $env:WINDOWS_CERTIFICATE_BASE64 = $originalWindowsCertificateBase64
  $env:WINDOWS_CERTIFICATE_PASSWORD = $originalWindowsCertificatePassword
  $env:CSC_LINK = $originalCscLink
  $env:CSC_KEY_PASSWORD = $originalCscKeyPassword
  $global:LASTEXITCODE = $originalLastExitCode
  Remove-Item function:global:pnpm -ErrorAction SilentlyContinue
  Remove-Item function:global:Get-FileHash -ErrorAction SilentlyContinue
  Remove-Item function:global:Get-AuthenticodeSignature -ErrorAction SilentlyContinue
  Remove-Item function:global:Move-Item -ErrorAction SilentlyContinue
  Remove-Variable PackagingScenario -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable PackagingCommandCount -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable PublicationMoveCount -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable MoveItemCallCount -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable StagingDirectories -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SigningEnvironmentSnapshots -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SigningMaterialWasPresent -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SigningMaterialPath -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable PackagingTestSignerCertificate -Scope Global -ErrorAction SilentlyContinue
  if ($testCertificateBytes) {
    [Array]::Clear($testCertificateBytes, 0, $testCertificateBytes.Length)
  }
  if ($randomPasswordBytes) {
    [Array]::Clear($randomPasswordBytes, 0, $randomPasswordBytes.Length)
  }
  if ($testCertificate) {
    $testCertificate.Dispose()
  }
  if ($testPrivateKey) {
    $testPrivateKey.Dispose()
  }
  Set-Location -LiteralPath $previousLocation
  if (Test-Path -LiteralPath $testDirectory) {
    Remove-Item -LiteralPath $testDirectory -Recurse -Force
  }
}
