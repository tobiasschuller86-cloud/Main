$ErrorActionPreference = "Stop"
. "$PSScriptRoot/windows-signing-certificate.ps1"
. "$PSScriptRoot/windows-packaging-timestamp.ps1"

$certificateBase64 = $env:WINDOWS_CERTIFICATE_BASE64
$certificatePassword = $env:WINDOWS_CERTIFICATE_PASSWORD
$certificateInfo = $null
$signingCertificate = $null
$certificatePath = $null
$temporaryRoot = [IO.Path]::GetTempPath()
$packagingRunId = [guid]::NewGuid().ToString("N")
$packagingRunLockPath = Join-Path $temporaryRoot "tt-turnier-windows-build-$packagingRunId.lock"
$packagingRunLock = $null
$zipCheckDirectory = Join-Path $temporaryRoot "tt-turnier-zip-signature-check-$packagingRunId"
$buildStagingDirectory = Join-Path $temporaryRoot "tt-turnier-windows-build-$packagingRunId"
$outputDirectory = "generated-artifacts/tt-turnier-windows"
$outputBackupDirectory = $null
$outputTransactionStarted = $false
$outputPreviousFilesBackedUp = $false
$outputTransactionFinished = $false
$outputPublicationMutex = $null
$outputPublicationMutexAcquired = $false

function Remove-AbandonedWindowsPackagingFiles {
  param(
    [Parameter(Mandatory = $true)]
    [string]$TemporaryRoot
  )

  $recoveryMutex = [System.Threading.Mutex]::new(
    $false,
    "Local\TtTurnierWindowsPackagingRecovery"
  )
  $mutexAcquired = $false
  try {
    try {
      $mutexAcquired = $recoveryMutex.WaitOne([TimeSpan]::FromMinutes(2))
    } catch [System.Threading.AbandonedMutexException] {
      $mutexAcquired = $true
    }
    if (-not $mutexAcquired) {
      throw "Timed out waiting to recover abandoned Windows packaging files."
    }

    $lockFiles = @(
      Get-ChildItem -LiteralPath $TemporaryRoot -File -Filter "tt-turnier-windows-build-*.lock" |
        Where-Object { $_.Name -match '^tt-turnier-windows-build-([0-9a-f]{32})\.lock$' }
    )
    foreach ($lockFile in $lockFiles) {
      $runId = [regex]::Match(
        $lockFile.Name,
        '^tt-turnier-windows-build-([0-9a-f]{32})\.lock$'
      ).Groups[1].Value
      $candidateLock = $null
      try {
        $candidateLock = [System.IO.File]::Open(
          $lockFile.FullName,
          [System.IO.FileMode]::Open,
          [System.IO.FileAccess]::ReadWrite,
          [System.IO.FileShare]::None
        )
      } catch [System.IO.IOException] {
        # An active packaging process holds this exclusive file handle.
        continue
      } catch [System.UnauthorizedAccessException] {
        # If ownership cannot be established, leave the files untouched.
        continue
      }

      try {
        $stalePaths = @(
          (Join-Path $TemporaryRoot "tt-turnier-signing-$runId.pfx"),
          (Join-Path $TemporaryRoot "tt-turnier-windows-build-$runId"),
          (Join-Path $TemporaryRoot "tt-turnier-zip-signature-check-$runId")
        )
        foreach ($stalePath in $stalePaths) {
          if (Test-Path -LiteralPath $stalePath) {
            Remove-Item -LiteralPath $stalePath -Recurse -Force
          }
        }
      } finally {
        $candidateLock.Dispose()
      }
      Remove-Item -LiteralPath $lockFile.FullName -Force
    }
  } finally {
    if ($mutexAcquired) {
      $recoveryMutex.ReleaseMutex()
    }
    $recoveryMutex.Dispose()
  }
}

try {
  $packagingRunLock = [System.IO.File]::Open(
    $packagingRunLockPath,
    [System.IO.FileMode]::CreateNew,
    [System.IO.FileAccess]::ReadWrite,
    [System.IO.FileShare]::None
  )
  Remove-AbandonedWindowsPackagingFiles -TemporaryRoot $temporaryRoot

  $certificateInfo = Get-WindowsSigningCertificateInfo `
    -CertificateBase64 $certificateBase64 `
    -Password $certificatePassword

  if ($certificateInfo.HasCertificate) {
    $signingCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
      [byte[]]$certificateInfo.CertificateBytes,
      $certificatePassword,
      [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
    )
    $certificatePath = Join-Path $temporaryRoot "tt-turnier-signing-$packagingRunId.pfx"
    [IO.File]::WriteAllBytes($certificatePath, $certificateInfo.CertificateBytes)
    $env:CSC_LINK = $certificatePath
    $env:CSC_KEY_PASSWORD = $certificatePassword
    $signingLabel = "signed"
    Write-Host "Signing the Windows app, installer, and ZIP build."
  } else {
    Remove-Item Env:CSC_LINK -ErrorAction SilentlyContinue
    Remove-Item Env:CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
    $signingLabel = "unsigned"
    Write-Host "Signing secrets are absent; creating unsigned Windows builds."
  }

  $timestampServers = @()
  if ($certificateInfo.HasCertificate) {
    $packageConfiguration = Get-Content `
      -LiteralPath (Join-Path $PSScriptRoot "../artifacts/tt-turnier/package.json") `
      -Raw |
      ConvertFrom-Json
    $primaryTimestampServer = $packageConfiguration.build.win.signtoolOptions.rfc3161TimeStampServer
    if ([string]::IsNullOrWhiteSpace($primaryTimestampServer)) {
      throw "The Windows signing configuration does not specify a primary timestamp authority."
    }
    $timestampServers = @(
      $primaryTimestampServer
      "http://timestamp.sectigo.com"
    ) | Select-Object -Unique
  }
  Invoke-WindowsBuildPackagesWithTimestampFallback `
    -OutputDirectory $buildStagingDirectory `
    -Signed ([bool]$certificateInfo.HasCertificate) `
    -TimestampServers $timestampServers

  $installers = @(Get-ChildItem $buildStagingDirectory -Filter "Tischtennis-Turnier-*-x64.exe" -File)
  $zipBuilds = @(Get-ChildItem $buildStagingDirectory -Filter "Tischtennis-Turnier-*-x64.zip" -File)
  if ($installers.Count -ne 1 -or $zipBuilds.Count -ne 1) {
    throw "Expected exactly one Windows installer and ZIP build; found $($installers.Count) installer(s) and $($zipBuilds.Count) ZIP build(s)."
  }

  $installer = $installers[0]
  $zipBuild = $zipBuilds[0]
  $installerName = $installer.BaseName + "-$signingLabel" + $installer.Extension
  $zipBuildName = $zipBuild.BaseName + "-$signingLabel" + $zipBuild.Extension
  Rename-Item -LiteralPath $installer.FullName -NewName $installerName
  Rename-Item -LiteralPath $zipBuild.FullName -NewName $zipBuildName

  if ($certificateInfo.HasCertificate) {
    if ($installerName -notmatch "-signed\.exe$" -or $zipBuildName -notmatch "-signed\.zip$") {
      throw "Signed Windows builds do not have the expected signed labels."
    }
  } elseif ($installerName -notmatch "-unsigned\.exe$" -or $zipBuildName -notmatch "-unsigned\.zip$") {
    throw "Unsigned Windows builds do not have the expected unsigned labels."
  }

  $installerPath = Join-Path $buildStagingDirectory $installerName
  $installerHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
  [IO.File]::WriteAllText(
    "$installerPath.sha256",
    "$installerHash  $([IO.Path]::GetFileName($installerPath))`n",
    [Text.Encoding]::ASCII
  )
  Write-Host "Created SHA-256 checksum for $installerName."

  $zipBuildPath = Join-Path $buildStagingDirectory $zipBuildName
  $zipHash = (Get-FileHash -LiteralPath $zipBuildPath -Algorithm SHA256).Hash.ToLowerInvariant()
  [IO.File]::WriteAllText(
    "$zipBuildPath.sha256",
    "$zipHash  $([IO.Path]::GetFileName($zipBuildPath))`n",
    [Text.Encoding]::ASCII
  )
  Write-Host "Created SHA-256 checksum for $zipBuildName."

  $installerSignature = Get-AuthenticodeSignature -FilePath $installerPath
  if ($certificateInfo.HasCertificate) {
    if ($installerSignature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
      throw "The Windows installer is not validly signed: $($installerSignature.StatusMessage)"
    }
    if (-not $installerSignature.SignerCertificate -or $installerSignature.SignerCertificate.Thumbprint -ne $signingCertificate.Thumbprint) {
      throw "The Windows installer is not signed by the configured publisher certificate."
    }
    if (-not $installerSignature.TimeStamperCertificate) {
      throw "The Windows installer does not have a trusted timestamp."
    }
    Write-Host "Verified installer signature for publisher certificate $($signingCertificate.Thumbprint)."
  } elseif ($installerSignature.Status -ne [System.Management.Automation.SignatureStatus]::NotSigned) {
    throw "Expected an unsigned Windows installer, found signature status $($installerSignature.Status)."
  } else {
    Write-Host "Verified the unsigned Windows installer."
  }

  New-Item -ItemType Directory -Path $zipCheckDirectory | Out-Null
  [System.IO.Compression.ZipFile]::ExtractToDirectory($zipBuildPath, $zipCheckDirectory)
  $zipExecutables = @(
    Get-ChildItem $zipCheckDirectory -File -Recurse -Force |
      Where-Object { $_.Extension -ieq ".exe" }
  )
  $appExecutables = @($zipExecutables | Where-Object { $_.Name -ieq "Tischtennis-Turnier.exe" })
  if ($appExecutables.Count -ne 1) {
    throw "Expected exactly one Tischtennis-Turnier.exe in the Windows ZIP; found $($appExecutables.Count)."
  }
  if ($zipExecutables.Count -eq 0) {
    throw "Expected at least one executable in the Windows ZIP."
  }

  foreach ($zipExecutable in $zipExecutables) {
    $appSignature = Get-AuthenticodeSignature -FilePath $zipExecutable.FullName
    if ($certificateInfo.HasCertificate) {
      if ($appSignature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
        throw "The executable '$($zipExecutable.Name)' inside the Windows ZIP is not validly signed: $($appSignature.StatusMessage)"
      }
      if (-not $appSignature.SignerCertificate -or $appSignature.SignerCertificate.Thumbprint -ne $signingCertificate.Thumbprint) {
        throw "The executable '$($zipExecutable.Name)' inside the Windows ZIP is not signed by the configured publisher certificate."
      }
      if (-not $appSignature.TimeStamperCertificate) {
        throw "The executable '$($zipExecutable.Name)' inside the Windows ZIP does not have a trusted timestamp."
      }
      Write-Host "Verified ZIP executable signature and trusted timestamp for $($zipExecutable.Name)."
    } elseif ($appSignature.Status -ne [System.Management.Automation.SignatureStatus]::NotSigned) {
      throw "Expected an unsigned executable inside the Windows ZIP, found signature status $($appSignature.Status)."
    } else {
      Write-Host "Verified the unsigned ZIP executable $($zipExecutable.Name)."
    }
  }

  $buildFiles = @(
    $installerPath
    "$installerPath.sha256"
    $zipBuildPath
    "$zipBuildPath.sha256"
  )
  $outputFullPath = [IO.Path]::GetFullPath($outputDirectory)
  $normalizedOutputPath = if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
    $outputFullPath.ToUpperInvariant()
  } else {
    $outputFullPath
  }
  $outputPathHash = [Convert]::ToHexString(
    [System.Security.Cryptography.SHA256]::HashData(
      [Text.Encoding]::UTF8.GetBytes($normalizedOutputPath)
    )
  ).ToLowerInvariant()
  $outputMutexName = "TtTurnierWindowsPublication-$outputPathHash"
  if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
    $outputMutexName = "Local\$outputMutexName"
  }
  $outputPublicationMutex = [System.Threading.Mutex]::new($false, $outputMutexName)
  try {
    $outputPublicationMutexAcquired = $outputPublicationMutex.WaitOne([TimeSpan]::FromMinutes(2))
  } catch [System.Threading.AbandonedMutexException] {
    $outputPublicationMutexAcquired = $true
  }
  if (-not $outputPublicationMutexAcquired) {
    throw "Timed out waiting to publish Windows builds to '$outputFullPath'."
  }

  New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
  $outputBackupDirectory = Join-Path $outputDirectory ".windows-build-backup-$([guid]::NewGuid())"
  New-Item -ItemType Directory -Path $outputBackupDirectory | Out-Null
  $staleBuildFiles = @(
    Get-ChildItem -LiteralPath $outputDirectory -File |
      Where-Object {
        $_.Name -match '^Tischtennis-Turnier-.+-x64(?:-(?:signed|unsigned))?\.(?:exe|zip)(?:\.sha256)?$'
      }
  )

  $outputTransactionStarted = $true
  foreach ($staleBuildFile in $staleBuildFiles) {
    Move-Item `
      -LiteralPath $staleBuildFile.FullName `
      -Destination (Join-Path $outputBackupDirectory $staleBuildFile.Name)
  }

  $outputPreviousFilesBackedUp = $true
  foreach ($buildFile in $buildFiles) {
    $publishedPath = Join-Path $outputDirectory (Split-Path -Leaf $buildFile)
    Move-Item -LiteralPath $buildFile -Destination $publishedPath
  }
  $outputTransactionFinished = $true
} catch {
  $publicationError = $_
  if ($outputTransactionStarted -and $outputBackupDirectory -and (Test-Path -LiteralPath $outputDirectory)) {
    try {
      if ($outputPreviousFilesBackedUp) {
        foreach ($buildFile in $buildFiles) {
          $publishedPath = Join-Path $outputDirectory (Split-Path -Leaf $buildFile)
          if (Test-Path -LiteralPath $publishedPath) {
            Remove-Item -LiteralPath $publishedPath -Force
          }
        }
      }
      if (Test-Path -LiteralPath $outputBackupDirectory) {
        Get-ChildItem -LiteralPath $outputBackupDirectory -File |
          ForEach-Object {
            Move-Item `
              -LiteralPath $_.FullName `
              -Destination (Join-Path $outputDirectory $_.Name)
          }
      }
      $outputTransactionFinished = $true
    } catch {
      throw "Windows build publication failed: $($publicationError.Exception.Message) Previous assets could not be fully restored: $($_.Exception.Message) Recovery files remain in '$outputBackupDirectory'."
    }
  }
  throw $publicationError
} finally {
  try {
    if ($signingCertificate) {
      $signingCertificate.Dispose()
    }
    if ($certificatePath -and (Test-Path -LiteralPath $certificatePath)) {
      Remove-Item -LiteralPath $certificatePath -Force
    }
    if (Test-Path -LiteralPath $zipCheckDirectory) {
      Remove-Item -LiteralPath $zipCheckDirectory -Recurse -Force
    }
    if (Test-Path -LiteralPath $buildStagingDirectory) {
      Remove-Item -LiteralPath $buildStagingDirectory -Recurse -Force
    }
    if (
      $outputBackupDirectory -and
      (Test-Path -LiteralPath $outputBackupDirectory) -and
      (-not $outputTransactionStarted -or $outputTransactionFinished)
    ) {
      Remove-Item -LiteralPath $outputBackupDirectory -Recurse -Force
    }
    if ($certificateInfo.CertificateBytes) {
      [Array]::Clear($certificateInfo.CertificateBytes, 0, $certificateInfo.CertificateBytes.Length)
    }
    $certificateBase64 = $null
    $certificatePassword = $null
    Remove-Item Env:WINDOWS_CERTIFICATE_BASE64 -ErrorAction SilentlyContinue
    Remove-Item Env:WINDOWS_CERTIFICATE_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item Env:CSC_LINK -ErrorAction SilentlyContinue
    Remove-Item Env:CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
  } finally {
    try {
      if ($outputPublicationMutexAcquired) {
        $outputPublicationMutex.ReleaseMutex()
      }
      if ($outputPublicationMutex) {
        $outputPublicationMutex.Dispose()
      }
    } finally {
      if ($packagingRunLock) {
        $packagingRunLock.Dispose()
        Remove-Item -LiteralPath $packagingRunLockPath -Force -ErrorAction SilentlyContinue
      }
    }
  }
}
