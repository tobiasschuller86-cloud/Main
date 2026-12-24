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

function Assert-NoCertificateMaterialInOutput {
  param(
    [string]$Output,
    [string]$CertificateBase64,
    [string]$Password
  )

  if ($Output.Contains($CertificateBase64) -or $Output.Contains($Password)) {
    throw "The signed Windows packaging test attempted to print temporary certificate material."
  }
}

function Assert-TrustedSignedOutput {
  param(
    [string]$Path,
    [string]$ExpectedThumbprint,
    [string]$Description
  )

  $signature = Get-AuthenticodeSignature -FilePath $Path
  Assert-True (
    $signature.Status -eq [System.Management.Automation.SignatureStatus]::Valid
  ) "$Description does not have a valid signature."
  Assert-True (
    $signature.SignerCertificate -and
    $signature.SignerCertificate.Thumbprint -eq $ExpectedThumbprint
  ) "$Description signature does not match the temporary test publisher."
  Assert-True (
    $null -ne $signature.TimeStamperCertificate
  ) "$Description does not have a trusted timestamp."
}

function Assert-SecondaryAuthorityTimestamp {
  param(
    [string]$Path,
    [string]$Description
  )

  $timestampCertificate = (Get-AuthenticodeSignature -FilePath $Path).TimeStamperCertificate
  Assert-True (
    $timestampCertificate -and $timestampCertificate.Subject -match "Sectigo"
  ) "$Description was not timestamped by the secondary authority."

  $chain = [System.Security.Cryptography.X509Certificates.X509Chain]::new()
  try {
    [void]$chain.ChainPolicy.ApplicationPolicy.Add(
      [System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.8")
    )
    $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
    Assert-True ($chain.Build($timestampCertificate)) "$Description has an untrusted timestamp certificate chain."
  } finally {
    $chain.Dispose()
  }
}

$passwordBytes = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
$certificatePassword = [Convert]::ToBase64String($passwordBytes)
$certificateBase64 = $null
$certificateBytes = $null
$privateKey = $null
$certificate = $null
$rootStore = $null
$publisherStore = $null
$rootCertificateInstalled = $false
$publisherCertificateInstalled = $false
$zipCheckDirectory = Join-Path ([IO.Path]::GetTempPath()) "tt-turnier-signed-package-check-$([guid]::NewGuid())"
$workspaceRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$previousLocation = Get-Location
$global:SignedPackagingFailurePfxPath = $null
$global:SignedPackagingFailureStagingPath = $null
$global:SignedPackagingFailurePartialOutputPath = $null
$global:SignedPackagingFailureSawMaterial = $false
$global:SignedPackagingScenario = ""
$global:SignedPackagingOutputDirectory = $null
$global:SignedPackagingTimestampFailureStagingPath = $null
$global:SignedPackagingTimestampFailureZipCheckPath = $null
$global:SignedPackagingTimestampFailureSawMissingTimestamp = $false
$recoveryFixturePaths = @()
$activeRecoveryLockStream = $null

try {
  $privateKey = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=TT Turnier CI Signing Test",
    $privateKey,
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

  $certificate = $request.CreateSelfSigned(
    [datetimeoffset]::UtcNow.AddMinutes(-5),
    [datetimeoffset]::UtcNow.AddDays(60)
  )
  $certificateBytes = $certificate.Export(
    [System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,
    $certificatePassword
  )
  $certificateBase64 = [Convert]::ToBase64String($certificateBytes)

  $rootStore = Open-WindowsTestRootStore
  Write-Host "Installing temporary root certificate for signed packaging test."
  $rootStore.Add($certificate)
  $rootCertificateInstalled = $true
  Write-Host "Temporary root installed; preparing signed Windows packaging."

  $publisherStore = [System.Security.Cryptography.X509Certificates.X509Store]::new("TrustedPublisher", "CurrentUser")
  $publisherStore.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  $publisherStore.Add($certificate)
  $publisherCertificateInstalled = $true

  $env:WINDOWS_CERTIFICATE_BASE64 = $certificateBase64
  $env:WINDOWS_CERTIFICATE_PASSWORD = $certificatePassword

  Set-Location -LiteralPath $workspaceRoot
  $temporaryRoot = [IO.Path]::GetTempPath()
  $abandonedRunId = [guid]::NewGuid().ToString("N")
  $abandonedLockPath = Join-Path $temporaryRoot "tt-turnier-windows-build-$abandonedRunId.lock"
  $abandonedPfxPath = Join-Path $temporaryRoot "tt-turnier-signing-$abandonedRunId.pfx"
  $abandonedStagingPath = Join-Path $temporaryRoot "tt-turnier-windows-build-$abandonedRunId"
  $abandonedZipCheckPath = Join-Path $temporaryRoot "tt-turnier-zip-signature-check-$abandonedRunId"
  $activeRunId = [guid]::NewGuid().ToString("N")
  $activeLockPath = Join-Path $temporaryRoot "tt-turnier-windows-build-$activeRunId.lock"
  $activePfxPath = Join-Path $temporaryRoot "tt-turnier-signing-$activeRunId.pfx"
  $activeStagingPath = Join-Path $temporaryRoot "tt-turnier-windows-build-$activeRunId"
  $activeZipCheckPath = Join-Path $temporaryRoot "tt-turnier-zip-signature-check-$activeRunId"
  $recoveryFixturePaths = @(
    $abandonedLockPath, $abandonedPfxPath, $abandonedStagingPath, $abandonedZipCheckPath,
    $activeLockPath, $activePfxPath, $activeStagingPath, $activeZipCheckPath
  )
  Set-Content -LiteralPath $abandonedLockPath -Value "interrupted packaging run"
  Set-Content -LiteralPath $abandonedPfxPath -Value "abandoned temporary PFX"
  New-Item -ItemType Directory -Path $abandonedStagingPath | Out-Null
  Set-Content -LiteralPath (Join-Path $abandonedStagingPath "partial-installer.exe") -Value "partial build"
  New-Item -ItemType Directory -Path $abandonedZipCheckPath | Out-Null
  Set-Content -LiteralPath (Join-Path $abandonedZipCheckPath "partial-app.exe") -Value "partial extraction"

  $activeRecoveryLockStream = [System.IO.File]::Open(
    $activeLockPath,
    [System.IO.FileMode]::CreateNew,
    [System.IO.FileAccess]::ReadWrite,
    [System.IO.FileShare]::None
  )
  Set-Content -LiteralPath $activePfxPath -Value "active temporary PFX"
  New-Item -ItemType Directory -Path $activeStagingPath | Out-Null
  Set-Content -LiteralPath (Join-Path $activeStagingPath "in-progress-installer.exe") -Value "active build"
  New-Item -ItemType Directory -Path $activeZipCheckPath | Out-Null
  Set-Content -LiteralPath (Join-Path $activeZipCheckPath "in-progress-app.exe") -Value "active extraction"

  Write-Host "Starting signed Windows packaging and timestamp verification."
  $packageOutput = @()
  $packageInvocationError = $null
  try {
    $packageOutput = @(& (Join-Path $PSScriptRoot "package-windows-builds.ps1") *>&1)
  } catch {
    $packageInvocationError = $_
  }
  $packageOutputText = ($packageOutput | ForEach-Object { "$_" }) -join "`n"
  if ($packageInvocationError) {
    $packageOutputText += "`n$packageInvocationError"
  }
  Assert-NoCertificateMaterialInOutput `
    -Output $packageOutputText `
    -CertificateBase64 $certificateBase64 `
    -Password $certificatePassword
  $packageOutput | ForEach-Object { Write-Host "$_" }
  if ($packageInvocationError) {
    throw "The shared Windows packaging script failed during signed packaging: $($packageInvocationError.Exception.Message)"
  }
  Assert-True (
    -not (Test-Path -LiteralPath $abandonedLockPath) -and
    -not (Test-Path -LiteralPath $abandonedPfxPath) -and
    -not (Test-Path -LiteralPath $abandonedStagingPath) -and
    -not (Test-Path -LiteralPath $abandonedZipCheckPath)
  ) "The packaging run did not remove the signing files and staging directories left by an interrupted run."
  Assert-True (
    (Test-Path -LiteralPath $activeLockPath) -and
    (Test-Path -LiteralPath $activePfxPath) -and
    (Test-Path -LiteralPath $activeStagingPath) -and
    (Test-Path -LiteralPath $activeZipCheckPath)
  ) "The packaging run removed temporary files protected by an active build lock."
  $activeRecoveryLockStream.Dispose()
  $activeRecoveryLockStream = $null
  foreach ($fixturePath in $recoveryFixturePaths) {
    if (Test-Path -LiteralPath $fixturePath) {
      Remove-Item -LiteralPath $fixturePath -Recurse -Force
    }
  }
  $recoveryFixturePaths = @()
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_BASE64)) "Signed packaging left the certificate environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_PASSWORD)) "Signed packaging left the password environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_LINK)) "Signed packaging left CSC_LINK behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_KEY_PASSWORD)) "Signed packaging left CSC_KEY_PASSWORD behind."

  $outputDirectory = Join-Path $workspaceRoot "generated-artifacts/tt-turnier-windows"
  $global:SignedPackagingOutputDirectory = $outputDirectory
  $installers = @(Get-ChildItem -LiteralPath $outputDirectory -Filter "Tischtennis-Turnier-*-x64-signed.exe" -File)
  $zipBuilds = @(Get-ChildItem -LiteralPath $outputDirectory -Filter "Tischtennis-Turnier-*-x64-signed.zip" -File)
  Assert-True ($installers.Count -eq 1) "Expected exactly one signed Windows installer."
  Assert-True ($zipBuilds.Count -eq 1) "Expected exactly one signed Windows ZIP build."

  & (Join-Path $workspaceRoot "artifacts/tt-turnier/scripts/test-windows-release-guidance.ps1") `
    -InstallerPath $installers[0].FullName `
    -ZipPath $zipBuilds[0].FullName

  Assert-TrustedSignedOutput `
    -Path $installers[0].FullName `
    -ExpectedThumbprint $certificate.Thumbprint `
    -Description "The signed Windows installer"

  New-Item -ItemType Directory -Path $zipCheckDirectory | Out-Null
  [System.IO.Compression.ZipFile]::ExtractToDirectory($zipBuilds[0].FullName, $zipCheckDirectory)
  $zipExecutables = @(
    Get-ChildItem -LiteralPath $zipCheckDirectory -File -Recurse -Force |
      Where-Object { $_.Extension -ieq ".exe" }
  )
  $appExecutables = @($zipExecutables | Where-Object { $_.Name -ieq "Tischtennis-Turnier.exe" })
  Assert-True ($appExecutables.Count -eq 1) "Expected exactly one app executable inside the signed Windows ZIP."
  Assert-True ($zipExecutables.Count -gt 0) "Expected at least one executable inside the signed Windows ZIP."
  $signedZipAppHash = (Get-FileHash -LiteralPath $appExecutables[0].FullName -Algorithm SHA256).Hash.ToLowerInvariant()

  foreach ($zipExecutable in $zipExecutables) {
    Assert-TrustedSignedOutput `
      -Path $zipExecutable.FullName `
      -ExpectedThumbprint $certificate.Thumbprint `
      -Description "The signed ZIP executable '$($zipExecutable.Name)'"
  }

  $zipUpdateTestDirectory = Join-Path $zipCheckDirectory "signed-update"
  New-Item -ItemType Directory -Path $zipUpdateTestDirectory | Out-Null
  $env:TT_TURNIER_SIGNED_UPDATE_ZIP = $zipBuilds[0].FullName
  $env:TT_TURNIER_SIGNED_UPDATE_ROOT = $zipUpdateTestDirectory
  $env:TT_TURNIER_SIGNED_UPDATE_EXECUTABLE_HASH = $signedZipAppHash
  Write-Host "Applying the signed ZIP to a test installation and rejecting a tampered copy."
  # The packaged app reads app.asar through Electron; plain Node.js cannot.
  $env:ELECTRON_RUN_AS_NODE = "1"
  try {
    pnpm --filter "@workspace/tt-turnier" exec electron --test --test-name-pattern "signed.update.ZIP" `
      (Join-Path $workspaceRoot "artifacts/tt-turnier/electron/windows-zip-update.test.cjs")
  } finally {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  }
  if ($LASTEXITCODE -ne 0) {
    throw "The signed Windows ZIP update integration test failed with exit code $LASTEXITCODE."
  }
  $updatedAppExecutables = @(
    Get-ChildItem -LiteralPath (Join-Path $zipUpdateTestDirectory "successful/updates") `
      -Filter "Tischtennis-Turnier.exe" -File -Recurse
  )
  Assert-True ($updatedAppExecutables.Count -eq 1) "Expected exactly one updated app executable in the signed ZIP test installation."
  Assert-TrustedSignedOutput `
    -Path $updatedAppExecutables[0].FullName `
    -ExpectedThumbprint $certificate.Thumbprint `
    -Description "The app executable installed by the signed ZIP update"
  Remove-Item Env:TT_TURNIER_SIGNED_UPDATE_ZIP -ErrorAction SilentlyContinue
  Remove-Item Env:TT_TURNIER_SIGNED_UPDATE_ROOT -ErrorAction SilentlyContinue
  Remove-Item Env:TT_TURNIER_SIGNED_UPDATE_EXECUTABLE_HASH -ErrorAction SilentlyContinue

  $packageVersion = (
    Get-Content -LiteralPath (Join-Path $workspaceRoot "artifacts/tt-turnier/package.json") -Raw |
      ConvertFrom-Json
  ).version
  $staleFiles = @(
    "Tischtennis-Turnier-$packageVersion-x64-unsigned.exe",
    "Tischtennis-Turnier-$packageVersion-x64-unsigned.exe.sha256",
    "Tischtennis-Turnier-$packageVersion-x64-unsigned.zip",
    "Tischtennis-Turnier-$packageVersion-x64-unsigned.zip.sha256",
    "Tischtennis-Turnier-stale-x64-signed.exe",
    "Tischtennis-Turnier-stale-x64-signed.zip"
  )
  foreach ($staleFile in $staleFiles) {
    Set-Content -LiteralPath (Join-Path $outputDirectory $staleFile) -Value "stale release output"
  }
  $unrelatedFile = Join-Path $outputDirectory "keep-this-local-note.txt"
  Set-Content -LiteralPath $unrelatedFile -Value "unrelated local file"

  $env:WINDOWS_CERTIFICATE_BASE64 = $certificateBase64
  $env:WINDOWS_CERTIFICATE_PASSWORD = $certificatePassword
  # The rebuild uses the real pnpm, except that the first ZIP command reports a
  # timestamp outage after the installer was signed by the primary authority.
  $global:SignedPackagingFallback = @{
    Pnpm = (Get-Command pnpm -CommandType ExternalScript, Application | Select-Object -First 1).Source
    Calls = @()
    InstallerBuiltBeforeOutage = $false
    RetryStartedClean = $false
    RetriedBuildFiles = @()
  }
  function global:pnpm {
    $state = $global:SignedPackagingFallback
    $staging = ($args | Where-Object { $_ -like "--config.directories.output=*" }) -replace '^[^=]+=', ''
    $server = ($args | Where-Object { $_ -like "--config.win.signtoolOptions.rfc3161TimeStampServer=*" }) -replace '^[^=]+=', ''
    $target = if ($args -contains "desktop:windows:zip:package") { "zip" } else { "installer" }
    $authority = if ($server -match "sectigo") { "secondary" } else { "primary" }
    $state.Calls += "$target@$authority"

    if ($target -eq "zip" -and $authority -eq "primary") {
      $state.InstallerBuiltBeforeOutage = @(
        Get-ChildItem -LiteralPath $staging -Filter "Tischtennis-Turnier-*-x64.exe" -File
      ).Count -eq 1
      Set-Content -LiteralPath (Join-Path $staging "partial-build.tmp") -Value "partial ZIP"
      Write-Output "SignTool Error: The timestamp server could not be reached."
      $global:LASTEXITCODE = 1
      return
    }
    if ($target -eq "installer" -and $authority -eq "secondary") {
      $state.RetryStartedClean = @(Get-ChildItem -LiteralPath $staging -Force).Count -eq 0
    }

    & $state.Pnpm @args

    if ($target -eq "zip" -and $LASTEXITCODE -eq 0) {
      $state.RetriedBuildFiles = @(
        Get-ChildItem -LiteralPath $staging -File |
          Where-Object { $_.Extension -in ".exe", ".zip", ".tmp" } |
          ForEach-Object { $_.Extension } |
          Sort-Object
      )
    }
  }

  Write-Host "Starting same-version signed Windows rebuild with a ZIP timestamp outage."
  $rebuildOutput = @()
  $rebuildInvocationError = $null
  try {
    $rebuildOutput = @(& (Join-Path $PSScriptRoot "package-windows-builds.ps1") *>&1)
  } catch {
    $rebuildInvocationError = $_
  }
  $rebuildOutputText = ($rebuildOutput | ForEach-Object { "$_" }) -join "`n"
  if ($rebuildInvocationError) {
    $rebuildOutputText += "`n$rebuildInvocationError"
  }
  Remove-Item function:pnpm
  Assert-NoCertificateMaterialInOutput `
    -Output $rebuildOutputText `
    -CertificateBase64 $certificateBase64 `
    -Password $certificatePassword
  $rebuildOutput | ForEach-Object { Write-Host "$_" }
  if ($rebuildInvocationError) {
    throw "The shared Windows packaging script failed during the same-version rebuild: $($rebuildInvocationError.Exception.Message)"
  }
  $rebuildCalls = $global:SignedPackagingFallback.Calls -join ","
  Assert-True (
    $rebuildCalls -eq "installer@primary,zip@primary,installer@secondary,zip@secondary"
  ) "The ZIP timestamp outage did not restart the complete build with the secondary authority: $rebuildCalls"
  Assert-True $global:SignedPackagingFallback.InstallerBuiltBeforeOutage "The ZIP outage did not occur after a successful installer build."
  Assert-True $global:SignedPackagingFallback.RetryStartedClean "The retry started with partial output from the failed build."
  Assert-True (
    ($global:SignedPackagingFallback.RetriedBuildFiles -join ",") -eq ".exe,.zip"
  ) "The staging directory did not contain exactly one complete retried build."
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_BASE64)) "The signed rebuild left the certificate environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_PASSWORD)) "The signed rebuild left the password environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_LINK)) "The signed rebuild left CSC_LINK behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_KEY_PASSWORD)) "The signed rebuild left CSC_KEY_PASSWORD behind."

  $currentReleaseFiles = @(
    Get-ChildItem -LiteralPath $outputDirectory -File |
      Where-Object {
        $_.Name -match '^Tischtennis-Turnier-.*-x64-(?:signed|unsigned)\.(?:exe|zip)(?:\.sha256)?$'
      }
  )
  Assert-True (
    ($currentReleaseFiles | Where-Object { $_.Name -match '-unsigned\.' }).Count -eq 0
  ) "The signed rebuild retained stale unsigned release files."
  Assert-True (
    ($currentReleaseFiles | Where-Object { $_.Name -match '-signed\.exe$' }).Count -eq 1 -and
    ($currentReleaseFiles | Where-Object { $_.Name -match '-signed\.zip$' }).Count -eq 1 -and
    ($currentReleaseFiles | Where-Object { $_.Name -match '-signed\.exe\.sha256$' }).Count -eq 1 -and
    ($currentReleaseFiles | Where-Object { $_.Name -match '-signed\.zip\.sha256$' }).Count -eq 1
  ) "The signed rebuild did not leave exactly one correctly labeled installer, ZIP, and checksum pair."
  Assert-True (Test-Path -LiteralPath $unrelatedFile) "The signed rebuild removed an unrelated output file."

  $installers = @(Get-ChildItem -LiteralPath $outputDirectory -Filter "Tischtennis-Turnier-*-x64-signed.exe" -File)
  $zipBuilds = @(Get-ChildItem -LiteralPath $outputDirectory -Filter "Tischtennis-Turnier-*-x64-signed.zip" -File)
  Assert-TrustedSignedOutput `
    -Path $installers[0].FullName `
    -ExpectedThumbprint $certificate.Thumbprint `
    -Description "The rebuilt signed Windows installer"
  Assert-SecondaryAuthorityTimestamp `
    -Path $installers[0].FullName `
    -Description "The rebuilt signed Windows installer"
  Remove-Item -LiteralPath $zipCheckDirectory -Recurse -Force
  New-Item -ItemType Directory -Path $zipCheckDirectory | Out-Null
  [System.IO.Compression.ZipFile]::ExtractToDirectory($zipBuilds[0].FullName, $zipCheckDirectory)
  $rebuiltZipExecutables = @(
    Get-ChildItem -LiteralPath $zipCheckDirectory -File -Recurse -Force |
      Where-Object { $_.Extension -ieq ".exe" }
  )
  Assert-True ($rebuiltZipExecutables.Count -gt 0) "The rebuilt signed ZIP contains no executables."
  foreach ($zipExecutable in $rebuiltZipExecutables) {
    Assert-TrustedSignedOutput `
      -Path $zipExecutable.FullName `
      -ExpectedThumbprint $certificate.Thumbprint `
      -Description "The rebuilt signed ZIP executable '$($zipExecutable.Name)'"
    Assert-SecondaryAuthorityTimestamp `
      -Path $zipExecutable.FullName `
      -Description "The rebuilt signed ZIP executable '$($zipExecutable.Name)'"
  }

  function global:pnpm {
    $stagingArgument = $args |
      Where-Object { $_ -like "--config.directories.output=*" } |
      Select-Object -First 1
    if (-not $stagingArgument) {
      throw "The controlled packaging failure did not receive a staging output directory."
    }
    $global:SignedPackagingFailureStagingPath = $stagingArgument.Substring(
      "--config.directories.output=".Length
    )
    New-Item -ItemType Directory -Path $global:SignedPackagingFailureStagingPath -Force | Out-Null
    if ($global:SignedPackagingScenario -eq "zip-timestamp-missing") {
      $global:SignedPackagingTimestampFailureStagingPath = $global:SignedPackagingFailureStagingPath
      if (($args -join " ") -match "desktop:windows:installer:package") {
        $sourceFile = Get-ChildItem -LiteralPath $global:SignedPackagingOutputDirectory `
          -Filter "Tischtennis-Turnier-*-x64-signed.exe" -File |
          Select-Object -First 1
      } else {
        $sourceFile = Get-ChildItem -LiteralPath $global:SignedPackagingOutputDirectory `
          -Filter "Tischtennis-Turnier-*-x64-signed.zip" -File |
          Select-Object -First 1
      }
      if (-not $sourceFile) {
        throw "The controlled timestamp failure could not find the previously published signed build."
      }
      $stagedName = $sourceFile.Name -replace '-signed(?=\.(?:exe|zip)$)', ''
      Copy-Item -LiteralPath $sourceFile.FullName `
        -Destination (Join-Path $global:SignedPackagingFailureStagingPath $stagedName)
      $global:LASTEXITCODE = 0
      return
    }

    $global:SignedPackagingFailurePartialOutputPath = Join-Path `
      $global:SignedPackagingFailureStagingPath `
      "Tischtennis-Turnier-partial-x64.exe"
    Set-Content -LiteralPath $global:SignedPackagingFailurePartialOutputPath -Value "partial installer"

    $global:SignedPackagingFailurePfxPath = $env:CSC_LINK
    $global:SignedPackagingFailureSawMaterial = (
      -not [string]::IsNullOrWhiteSpace($env:CSC_LINK) -and
      (Test-Path -LiteralPath $env:CSC_LINK) -and
      -not [string]::IsNullOrWhiteSpace($env:CSC_KEY_PASSWORD) -and
      (Test-Path -LiteralPath $global:SignedPackagingFailurePartialOutputPath)
    )
    $global:LASTEXITCODE = 1
  }

  $releaseFilesBeforeFailure = @{}
  foreach ($releaseFile in Get-ChildItem -LiteralPath $outputDirectory -File |
    Where-Object {
      $_.Name -match '^Tischtennis-Turnier-.+-x64(?:-(?:signed|unsigned))?\.(?:exe|zip)(?:\.sha256)?$'
    }) {
    $releaseFilesBeforeFailure[$releaseFile.Name] = (Get-FileHash -LiteralPath $releaseFile.FullName -Algorithm SHA256).Hash
  }

  function global:Get-AuthenticodeSignature {
    param([Parameter(Mandatory = $true)][string]$FilePath)

    $signature = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -FilePath $FilePath
    if (
      $global:SignedPackagingScenario -eq "zip-timestamp-missing" -and
      $FilePath -match '[\\/]tt-turnier-zip-signature-check-[^\\/]+[\\/].+\.exe$' -and
      [IO.Path]::GetFileName($FilePath) -ieq "Tischtennis-Turnier.exe"
    ) {
      $global:SignedPackagingTimestampFailureSawMissingTimestamp = $true
      $currentDirectory = Get-Item -LiteralPath (Split-Path -Parent $FilePath)
      while ($currentDirectory -and $currentDirectory.Name -notlike "tt-turnier-zip-signature-check-*") {
        $currentDirectory = $currentDirectory.Parent
      }
      if ($currentDirectory) {
        $global:SignedPackagingTimestampFailureZipCheckPath = $currentDirectory.FullName
      }
      return [pscustomobject]@{
        Status = $signature.Status
        StatusMessage = $signature.StatusMessage
        SignerCertificate = $signature.SignerCertificate
        TimeStamperCertificate = $null
      }
    }

    $signature
  }

  $global:SignedPackagingScenario = "zip-timestamp-missing"
  $global:SignedPackagingFailureStagingPath = $null
  $global:SignedPackagingTimestampFailureStagingPath = $null
  $global:SignedPackagingTimestampFailureZipCheckPath = $null
  $global:SignedPackagingTimestampFailureSawMissingTimestamp = $false
  $env:WINDOWS_CERTIFICATE_BASE64 = $certificateBase64
  $env:WINDOWS_CERTIFICATE_PASSWORD = $certificatePassword
  Write-Host "Starting a controlled ZIP timestamp failure to verify release protection."
  $timestampFailureOutput = @()
  $timestampFailureInvocationError = $null
  try {
    $timestampFailureOutput = @(& (Join-Path $PSScriptRoot "package-windows-builds.ps1") *>&1)
  } catch {
    $timestampFailureInvocationError = $_
  }
  $timestampFailureOutputText = ($timestampFailureOutput | ForEach-Object { "$_" }) -join "`n"
  if ($timestampFailureInvocationError) {
    $timestampFailureOutputText += "`n$timestampFailureInvocationError"
  }
  Remove-Item function:global:Get-AuthenticodeSignature -ErrorAction SilentlyContinue
  Assert-NoCertificateMaterialInOutput `
    -Output $timestampFailureOutputText `
    -CertificateBase64 $certificateBase64 `
    -Password $certificatePassword
  Assert-True ($null -ne $timestampFailureInvocationError) "The ZIP executable without a trusted timestamp unexpectedly passed signed packaging."
  Assert-True ($timestampFailureOutputText -match "does not have a trusted timestamp") "The controlled failure did not report the missing ZIP executable timestamp."
  Assert-True ($global:SignedPackagingTimestampFailureSawMissingTimestamp) "The controlled ZIP executable did not reach the missing-timestamp check."
  Assert-True ($global:SignedPackagingTimestampFailureStagingPath -and -not (Test-Path -LiteralPath $global:SignedPackagingTimestampFailureStagingPath)) "The timestamp failure left its temporary staging directory behind."
  Assert-True ($global:SignedPackagingTimestampFailureZipCheckPath -and -not (Test-Path -LiteralPath $global:SignedPackagingTimestampFailureZipCheckPath)) "The timestamp failure left its temporary ZIP inspection directory behind."
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_BASE64)) "The timestamp failure left the certificate environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_PASSWORD)) "The timestamp failure left the password environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_LINK)) "The timestamp failure left CSC_LINK behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_KEY_PASSWORD)) "The timestamp failure left CSC_KEY_PASSWORD behind."
  $timestampFailureBackupDirectories = @(
    Get-ChildItem -LiteralPath $outputDirectory -Directory -Filter ".windows-build-backup-*"
  )
  Assert-True ($timestampFailureBackupDirectories.Count -eq 0) "The timestamp failure created or left a temporary output backup directory."
  $releaseFilesAfterTimestampFailure = @{}
  foreach ($releaseFile in Get-ChildItem -LiteralPath $outputDirectory -File |
    Where-Object {
      $_.Name -match '^Tischtennis-Turnier-.+-x64(?:-(?:signed|unsigned))?\.(?:exe|zip)(?:\.sha256)?$'
    }) {
    $releaseFilesAfterTimestampFailure[$releaseFile.Name] = (Get-FileHash -LiteralPath $releaseFile.FullName -Algorithm SHA256).Hash
  }
  Assert-True ($releaseFilesAfterTimestampFailure.Count -eq $releaseFilesBeforeFailure.Count) "The missing-timestamp failure changed the set of published release files."
  foreach ($releaseFileName in $releaseFilesBeforeFailure.Keys) {
    Assert-True (
      $releaseFilesAfterTimestampFailure.ContainsKey($releaseFileName) -and
      $releaseFilesAfterTimestampFailure[$releaseFileName] -eq $releaseFilesBeforeFailure[$releaseFileName]
    ) "The missing-timestamp failure changed the previously published release file $releaseFileName."
  }

  $global:SignedPackagingScenario = "packaging-fails"
  $global:SignedPackagingFailureStagingPath = $null
  $global:SignedPackagingFailurePartialOutputPath = $null
  $global:SignedPackagingFailurePfxPath = $null
  $global:SignedPackagingFailureSawMaterial = $false
  $env:WINDOWS_CERTIFICATE_BASE64 = $certificateBase64
  $env:WINDOWS_CERTIFICATE_PASSWORD = $certificatePassword
  Write-Host "Starting a controlled signed packaging failure to verify secret cleanup."
  $failedPackageOutput = @()
  $failedPackageInvocationError = $null
  try {
    $failedPackageOutput = @(& (Join-Path $PSScriptRoot "package-windows-builds.ps1") *>&1)
  } catch {
    $failedPackageInvocationError = $_
  }
  $failedPackageOutputText = ($failedPackageOutput | ForEach-Object { "$_" }) -join "`n"
  if ($failedPackageInvocationError) {
    $failedPackageOutputText += "`n$failedPackageInvocationError"
  }
  Assert-NoCertificateMaterialInOutput `
    -Output $failedPackageOutputText `
    -CertificateBase64 $certificateBase64 `
    -Password $certificatePassword
  Assert-True ($null -ne $failedPackageInvocationError) "The controlled signed packaging failure unexpectedly succeeded."
  Assert-True ($global:SignedPackagingFailureSawMaterial) "The controlled failure did not occur after the temporary PFX and signing environment were created."
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_BASE64)) "The failed signed packaging left the certificate environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:WINDOWS_CERTIFICATE_PASSWORD)) "The failed signed packaging left the password environment value behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_LINK)) "The failed signed packaging left CSC_LINK behind."
  Assert-True ([string]::IsNullOrEmpty($env:CSC_KEY_PASSWORD)) "The failed signed packaging left CSC_KEY_PASSWORD behind."
  Assert-True (
    $global:SignedPackagingFailurePfxPath -and
    -not (Test-Path -LiteralPath $global:SignedPackagingFailurePfxPath)
  ) "The failed signed packaging left its temporary PFX file behind."
  Assert-True (
    $global:SignedPackagingFailureStagingPath -and
    -not (Test-Path -LiteralPath $global:SignedPackagingFailureStagingPath)
  ) "The failed signed packaging left its temporary staging directory behind."
  Assert-True (
    $global:SignedPackagingFailurePartialOutputPath -and
    -not (Test-Path -LiteralPath $global:SignedPackagingFailurePartialOutputPath)
  ) "The failed signed packaging left its partial installer output behind."
  $releaseFilesAfterFailure = @{}
  foreach ($releaseFile in Get-ChildItem -LiteralPath $outputDirectory -File |
    Where-Object {
      $_.Name -match '^Tischtennis-Turnier-.+-x64(?:-(?:signed|unsigned))?\.(?:exe|zip)(?:\.sha256)?$'
    }) {
    $releaseFilesAfterFailure[$releaseFile.Name] = (Get-FileHash -LiteralPath $releaseFile.FullName -Algorithm SHA256).Hash
  }
  Assert-True (
    $releaseFilesAfterFailure.Count -eq $releaseFilesBeforeFailure.Count
  ) "The failed signed packaging changed the set of published release files."
  foreach ($releaseFileName in $releaseFilesBeforeFailure.Keys) {
    Assert-True (
      $releaseFilesAfterFailure.ContainsKey($releaseFileName) -and
      $releaseFilesAfterFailure[$releaseFileName] -eq $releaseFilesBeforeFailure[$releaseFileName]
    ) "The failed signed packaging changed the previously published release file $releaseFileName."
  }
  # The controlled failures above must not decide the exit code of this test.
  $global:LASTEXITCODE = 0
  Write-Host "Verified interrupted-run recovery, active-build protection, signed publisher identity, trusted timestamps, ZIP executables, rebuild cleanup, and failure-path signing cleanup."
} finally {
  if ($activeRecoveryLockStream) {
    $activeRecoveryLockStream.Dispose()
  }
  foreach ($fixturePath in $recoveryFixturePaths) {
    if (Test-Path -LiteralPath $fixturePath) {
      Remove-Item -LiteralPath $fixturePath -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  Remove-Item Env:WINDOWS_CERTIFICATE_BASE64 -ErrorAction SilentlyContinue
  Remove-Item Env:WINDOWS_CERTIFICATE_PASSWORD -ErrorAction SilentlyContinue
  Remove-Item Env:CSC_LINK -ErrorAction SilentlyContinue
  Remove-Item Env:CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
  Remove-Item Env:TT_TURNIER_SIGNED_UPDATE_ZIP -ErrorAction SilentlyContinue
  Remove-Item Env:TT_TURNIER_SIGNED_UPDATE_ROOT -ErrorAction SilentlyContinue
  Remove-Item Env:TT_TURNIER_SIGNED_UPDATE_EXECUTABLE_HASH -ErrorAction SilentlyContinue
  Remove-Item function:global:pnpm -ErrorAction SilentlyContinue
  Remove-Item function:global:Get-AuthenticodeSignature -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingFallback -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingFailurePfxPath -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingFailureStagingPath -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingFailurePartialOutputPath -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingFailureSawMaterial -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingScenario -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingOutputDirectory -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingTimestampFailureStagingPath -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingTimestampFailureZipCheckPath -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable SignedPackagingTimestampFailureSawMissingTimestamp -Scope Global -ErrorAction SilentlyContinue

  $cleanupFailed = $false
  try {
    if ($publisherStore) {
      try {
        if ($publisherCertificateInstalled -and $certificate) {
          $publisherStore.Remove($certificate)
        }
      } catch {
        $cleanupFailed = $true
      } finally {
        $publisherStore.Close()
      }
    }
    if ($rootStore) {
      try {
        if ($rootCertificateInstalled -and $certificate) {
          $rootStore.Remove($certificate)
        }
      } catch {
        $cleanupFailed = $true
      } finally {
        $rootStore.Close()
      }
    }
  } finally {
    if (Test-Path -LiteralPath $zipCheckDirectory) {
      Remove-Item -LiteralPath $zipCheckDirectory -Recurse -Force -ErrorAction SilentlyContinue
    }
    Set-Location -LiteralPath $previousLocation

    if ($certificateBytes) {
      [Array]::Clear($certificateBytes, 0, $certificateBytes.Length)
    }
    if ($passwordBytes) {
      [Array]::Clear($passwordBytes, 0, $passwordBytes.Length)
    }
    if ($certificate) {
      $certificate.Dispose()
    }
    if ($privateKey) {
      $privateKey.Dispose()
    }
    $certificateBase64 = $null
    $certificatePassword = $null
    $certificateBytes = $null
    $passwordBytes = $null
  }
  if ($cleanupFailed) {
    throw "The signed Windows packaging test could not remove its temporary certificate from a trust store."
  }
}
