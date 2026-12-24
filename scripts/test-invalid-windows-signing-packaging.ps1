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
$testDirectory = Join-Path ([IO.Path]::GetTempPath()) "tt-turnier-invalid-signing-test-$([guid]::NewGuid())"
$previousLocation = Get-Location
$originalCscLink = $env:CSC_LINK
$originalCscKeyPassword = $env:CSC_KEY_PASSWORD
$originalTempDir = $env:TEMP
$originalTmp = $env:TMP
$originalTmpDir = $env:TMPDIR
$packagingTemporaryRoot = $null
$certificateBytes = $null
$invalidCertificate = $null
$malformedCertificate = $null
$invalidKeyUsageCertificate = $null
$untrustedChainCertificate = $null
$expiredCertificate = $null
$multiplePrivateKeyCertificate = $null
$validCertificate = $null
$testPassword = "invalid-certificate-test-password"
$validCertificatePassword = "valid-certificate-test-password"
$wrongCertificatePassword = "wrong-certificate-test-password"
$global:PackagingCommands = [System.Collections.Generic.List[string]]::new()
$global:CreateMockPackagingOutputs = $false
$global:MockPackageInvocation = 0

function Assert-NoWindowsPackagingTemporaryFiles {
  param([string]$TemporaryRoot)

  $remainingFiles = @(
    Get-ChildItem -LiteralPath $TemporaryRoot -Force -Recurse
  )
  Assert-True (
    $remainingFiles.Count -eq 0
  ) "Packaging left run-specific locks or temporary artifacts in '$TemporaryRoot'."
}

function New-PublicOnlySigningCertificate {
  $key = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=TT Turnier Invalid Signing Test",
    $key,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $generatedCertificate = $request.CreateSelfSigned(
    [datetimeoffset]::UtcNow.AddMinutes(-5),
    [datetimeoffset]::UtcNow.AddDays(60)
  )
  try {
    return [Convert]::ToBase64String(
      $generatedCertificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
    )
  } finally {
    $generatedCertificate.Dispose()
    $key.Dispose()
  }
}

function New-PasswordProtectedSigningCertificate {
  param([string]$Password)

  $key = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=TT Turnier Invalid Password Test",
    $key,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $generatedCertificate = $request.CreateSelfSigned(
    [datetimeoffset]::UtcNow.AddMinutes(-5),
    [datetimeoffset]::UtcNow.AddDays(60)
  )
  try {
    return [Convert]::ToBase64String(
      $generatedCertificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $Password)
    )
  } finally {
    $generatedCertificate.Dispose()
    $key.Dispose()
  }
}

function New-ExpiredPasswordProtectedSigningCertificate {
  param([string]$Password)

  $key = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=TT Turnier Expired Signing Test",
    $key,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $now = [datetimeoffset]::UtcNow
  $generatedCertificate = $request.CreateSelfSigned(
    $now.AddDays(-60),
    $now.AddDays(-1)
  )
  try {
    return [Convert]::ToBase64String(
      $generatedCertificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $Password)
    )
  } finally {
    $generatedCertificate.Dispose()
    $key.Dispose()
  }
}

function New-MultiplePrivateKeySigningCertificatePackage {
  param([string]$Password)

  $certificateCollection = [System.Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
  $keys = @()
  $certificates = @()
  try {
    foreach ($index in 1..2) {
      $key = [System.Security.Cryptography.RSA]::Create(2048)
      $keys += $key
      $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
        "CN=TT Turnier Multiple Private Key Test $index",
        $key,
        [System.Security.Cryptography.HashAlgorithmName]::SHA256,
        [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
      )
      $certificate = $request.CreateSelfSigned(
        [datetimeoffset]::UtcNow.AddMinutes(-5),
        [datetimeoffset]::UtcNow.AddDays(60)
      )
      $certificates += $certificate
      [void]$certificateCollection.Add($certificate)
    }
    return [Convert]::ToBase64String(
      $certificateCollection.Export(
        [System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,
        $Password
      )
    )
  } finally {
    foreach ($certificate in $certificates) {
      $certificate.Dispose()
    }
    foreach ($key in $keys) {
      $key.Dispose()
    }
    foreach ($certificate in $certificateCollection) {
      $certificate.Dispose()
    }
  }
}

function New-KeyUsageRestrictedSigningCertificate {
  param([string]$Password)

  $key = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=TT Turnier Missing Digital Signature Test",
    $key,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $enhancedKeyUsages = [System.Security.Cryptography.OidCollection]::new()
  [void]$enhancedKeyUsages.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.3"))
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new(
      $enhancedKeyUsages,
      $true
    )
  )
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
      [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyEncipherment,
      $true
    )
  )
  $generatedCertificate = $request.CreateSelfSigned(
    [datetimeoffset]::UtcNow.AddMinutes(-5),
    [datetimeoffset]::UtcNow.AddDays(60)
  )
  try {
    return [Convert]::ToBase64String(
      $generatedCertificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $Password)
    )
  } finally {
    $generatedCertificate.Dispose()
    $key.Dispose()
  }
}

function New-UntrustedCodeSigningCertificate {
  param([string]$Password)

  $key = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=TT Turnier Untrusted Code Signing Test",
    $key,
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
  $enhancedKeyUsages = [System.Security.Cryptography.OidCollection]::new()
  [void]$enhancedKeyUsages.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.3"))
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new(
      $enhancedKeyUsages,
      $true
    )
  )
  $generatedCertificate = $request.CreateSelfSigned(
    [datetimeoffset]::UtcNow.AddMinutes(-5),
    [datetimeoffset]::UtcNow.AddDays(60)
  )
  try {
    return [Convert]::ToBase64String(
      $generatedCertificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $Password)
    )
  } finally {
    $generatedCertificate.Dispose()
    $key.Dispose()
  }
}

function New-ExistingWindowsBuildFiles {
  param([string]$Directory)

  New-Item -ItemType Directory -Path $Directory -Force | Out-Null
  $seedFiles = @{
    "Tischtennis-Turnier-9.9.9-x64-signed.exe" = "existing-installer-bytes"
    "Tischtennis-Turnier-9.9.9-x64-signed.exe.sha256" = "existing-installer-checksum"
    "Tischtennis-Turnier-9.9.9-x64-signed.zip" = "existing-zip-bytes"
    "Tischtennis-Turnier-9.9.9-x64-signed.zip.sha256" = "existing-zip-checksum"
  }
  foreach ($name in $seedFiles.Keys) {
    [IO.File]::WriteAllBytes(
      (Join-Path $Directory $name),
      [Text.Encoding]::UTF8.GetBytes($seedFiles[$name])
    )
  }
  return $seedFiles
}

function Assert-ExistingWindowsBuildFilesUnchanged {
  param(
    [string]$Directory,
    [hashtable]$ExpectedFiles
  )

  $actualFiles = @(
    Get-ChildItem -LiteralPath $Directory -File |
      Where-Object { $_.Name -match '^Tischtennis-Turnier-.+-x64(?:-(?:signed|unsigned))?\.(?:exe|zip)(?:\.sha256)?$' }
  )
  Assert-True (
    $actualFiles.Count -eq $ExpectedFiles.Count
  ) "Preflight rejection changed the set of published Windows build files."
  foreach ($name in $ExpectedFiles.Keys) {
    $path = Join-Path $Directory $name
    Assert-True (Test-Path -LiteralPath $path -PathType Leaf) "Preflight rejection removed the existing build file '$name'."
    $actualContent = [Convert]::ToBase64String([IO.File]::ReadAllBytes($path))
    $expectedContent = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($ExpectedFiles[$name]))
    Assert-True (
      $actualContent -ceq $expectedContent
    ) "Preflight rejection changed the existing build file '$name'."
  }
}

try {
  $invalidCertificate = New-PublicOnlySigningCertificate
  $certificateBytes = [Convert]::FromBase64String($invalidCertificate)
  $loadedCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($certificateBytes)
  try {
    Assert-True (-not $loadedCertificate.HasPrivateKey) "The generated certificate unexpectedly contains a private signing key."
  } finally {
    $loadedCertificate.Dispose()
  }
  New-Item -ItemType Directory -Path $testDirectory | Out-Null
  Set-Location -LiteralPath $testDirectory
  $packagingTemporaryRoot = Join-Path $testDirectory "packaging-temp"
  New-Item -ItemType Directory -Path $packagingTemporaryRoot | Out-Null
  $env:TEMP = $packagingTemporaryRoot
  $env:TMP = $packagingTemporaryRoot
  $env:TMPDIR = $packagingTemporaryRoot

  $outputDirectory = Join-Path $testDirectory "generated-artifacts/tt-turnier-windows"
  $existingBuildFiles = New-ExistingWindowsBuildFiles -Directory $outputDirectory
  $env:WINDOWS_CERTIFICATE_BASE64 = $invalidCertificate
  $env:WINDOWS_CERTIFICATE_PASSWORD = $testPassword
  $env:CSC_LINK = "inherited-csc-link-sentinel"
  $env:CSC_KEY_PASSWORD = "inherited-csc-key-password-sentinel"
  function pnpm {
    $global:PackagingCommands.Add(($args -join " "))
    if ($global:CreateMockPackagingOutputs) {
      $outputArgument = @(
        $args | Where-Object { "$_" -like "--config.directories.output=*" }
      ) | Select-Object -First 1
      Assert-True ($null -ne $outputArgument) "The packaging retry did not specify its staging directory."
      $stagingDirectory = "$outputArgument".Substring("--config.directories.output=".Length)
      New-Item -ItemType Directory -Path $stagingDirectory -Force | Out-Null
      $global:MockPackageInvocation++
      if ($global:MockPackageInvocation -eq 1) {
        [IO.File]::WriteAllBytes(
          (Join-Path $stagingDirectory "Tischtennis-Turnier-1.2.3-x64.exe"),
          [byte[]]@(0x4D, 0x5A, 0x00)
        )
      } else {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zipContentsDirectory = Join-Path $stagingDirectory "zip-contents"
        New-Item -ItemType Directory -Path $zipContentsDirectory -Force | Out-Null
        [IO.File]::WriteAllBytes(
          (Join-Path $zipContentsDirectory "Tischtennis-Turnier.exe"),
          [byte[]]@(0x4D, 0x5A, 0x00)
        )
        [System.IO.Compression.ZipFile]::CreateFromDirectory(
          $zipContentsDirectory,
          (Join-Path $stagingDirectory "Tischtennis-Turnier-1.2.3-x64.zip")
        )
        Remove-Item -LiteralPath $zipContentsDirectory -Recurse -Force
      }
      $global:LASTEXITCODE = 0
    }
  }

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

  Assert-True ($null -ne $packageInvocationError) "Packaging unexpectedly succeeded with invalid signing certificate data."
  Assert-True (
    $packageOutputText -match "does not contain its private signing key.*includes the private key before packaging"
  ) "Packaging did not fail with the expected missing-private-key preflight error."
  Assert-True (
    $packageOutputText -notmatch "(?i)unsigned"
  ) "Packaging labeled a build unsigned after rejecting invalid signing certificate data."
  Assert-True (
    -not $packageOutputText.Contains($invalidCertificate) -and
    -not $packageOutputText.Contains($testPassword)
  ) "Packaging printed invalid signing certificate material."
  Assert-True (
    $global:PackagingCommands.Count -eq 0
  ) "The installer or ZIP packaging command ran before the certificate-validation failure."
  Assert-True (
    [string]::IsNullOrEmpty($env:CSC_LINK) -and
    [string]::IsNullOrEmpty($env:CSC_KEY_PASSWORD)
  ) "Packaging left inherited electron-builder signing values available after certificate validation failed."
  Assert-NoWindowsPackagingTemporaryFiles -TemporaryRoot $packagingTemporaryRoot

  Assert-ExistingWindowsBuildFilesUnchanged `
    -Directory $outputDirectory `
    -ExpectedFiles $existingBuildFiles

  $existingBuildPaths = @(
    $existingBuildFiles.Keys |
      ForEach-Object { [IO.Path]::GetFullPath((Join-Path $outputDirectory $_)) }
  )
  $unexpectedBuilds = @()
  if (Test-Path -LiteralPath $testDirectory) {
    $unexpectedBuilds = @(
      Get-ChildItem -LiteralPath $testDirectory -File -Recurse |
        Where-Object {
          $_.Name -match "(?i)(\.exe|\.zip|\.sha256)$" -and
          $_.FullName -notin $existingBuildPaths
        }
    )
  }
  Assert-True (
    $unexpectedBuilds.Count -eq 0
  ) "Packaging created an installer, ZIP, or checksum outside the existing downloads despite missing private signing key data."
  Remove-Item -LiteralPath $outputDirectory -Recurse -Force

  $expiredCertificate = New-ExpiredPasswordProtectedSigningCertificate -Password $testPassword
  $certificateBytes = [Convert]::FromBase64String($expiredCertificate)
  $loadedCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    $certificateBytes,
    $testPassword,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  )
  try {
    Assert-True $loadedCertificate.HasPrivateKey "The generated expired certificate does not contain its private signing key."
    Assert-True (
      $loadedCertificate.NotAfter.ToUniversalTime() -le [datetime]::UtcNow
    ) "The generated certificate unexpectedly remains valid."
  } finally {
    $loadedCertificate.Dispose()
    [Array]::Clear($certificateBytes, 0, $certificateBytes.Length)
    $certificateBytes = $null
  }

  $env:WINDOWS_CERTIFICATE_BASE64 = $expiredCertificate
  $env:WINDOWS_CERTIFICATE_PASSWORD = $testPassword
  $global:PackagingCommands.Clear()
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

  Assert-True ($null -ne $packageInvocationError) "Packaging unexpectedly succeeded with an expired signing certificate."
  Assert-True (
    $packageOutputText -match "Windows signing certificate expired on .* UTC\. Renew it before packaging"
  ) "Packaging did not fail with the expected expired-certificate preflight error."
  Assert-True (
    $packageOutputText -notmatch "(?i)unsigned"
  ) "Packaging labeled a build unsigned after rejecting an expired signing certificate."
  Assert-True (
    -not $packageOutputText.Contains($expiredCertificate) -and
    -not $packageOutputText.Contains($testPassword)
  ) "Packaging printed the expired certificate or its password."
  Assert-True (
    $global:PackagingCommands.Count -eq 0
  ) "The installer or ZIP packaging command ran before the expired-certificate validation failure."

  $createdBuilds = @()
  if (Test-Path -LiteralPath $testDirectory) {
    $createdBuilds = @(
      Get-ChildItem -LiteralPath $testDirectory -File -Recurse |
        Where-Object { $_.Name -match "(?i)(\.exe|\.zip|\.sha256)$" }
    )
  }
  Assert-True (
    $createdBuilds.Count -eq 0 -and -not (Test-Path -LiteralPath $outputDirectory)
  ) "Packaging created an installer, ZIP, or checksum despite the expired signing certificate."

  $multiplePrivateKeyCertificate = New-MultiplePrivateKeySigningCertificatePackage -Password $testPassword
  $certificateBytes = [Convert]::FromBase64String($multiplePrivateKeyCertificate)
  $loadedCertificates = [System.Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
  try {
    $loadedCertificates.Import(
      $certificateBytes,
      $testPassword,
      [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
    )
    Assert-True ($loadedCertificates.Count -eq 2) "The generated PFX does not contain exactly two certificates."
    Assert-True (
      @($loadedCertificates | Where-Object { $_.HasPrivateKey }).Count -eq 2
    ) "The generated PFX does not contain exactly two private signing keys."
  } finally {
    foreach ($certificate in $loadedCertificates) {
      $certificate.Dispose()
    }
    [Array]::Clear($certificateBytes, 0, $certificateBytes.Length)
    $certificateBytes = $null
  }

  $env:WINDOWS_CERTIFICATE_BASE64 = $multiplePrivateKeyCertificate
  $env:WINDOWS_CERTIFICATE_PASSWORD = $testPassword
  $global:PackagingCommands.Clear()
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

  Assert-True ($null -ne $packageInvocationError) "Packaging unexpectedly succeeded with a certificate package containing multiple private keys."
  Assert-True (
    $packageOutputText -match "Windows signing certificate package contains multiple private keys.*Use a PFX with one publisher signing certificate"
  ) "Packaging did not fail with the expected multiple-private-key preflight error."
  Assert-True (
    $packageOutputText -notmatch "(?i)unsigned"
  ) "Packaging labeled a build unsigned after rejecting multiple private keys."
  Assert-True (
    -not $packageOutputText.Contains($multiplePrivateKeyCertificate) -and
    -not $packageOutputText.Contains($testPassword)
  ) "Packaging printed the multiple-private-key certificate package or its password."
  Assert-True (
    $global:PackagingCommands.Count -eq 0
  ) "The installer or ZIP packaging command ran before the multiple-private-key validation failure."

  $createdBuilds = @()
  if (Test-Path -LiteralPath $testDirectory) {
    $createdBuilds = @(
      Get-ChildItem -LiteralPath $testDirectory -File -Recurse |
        Where-Object { $_.Name -match "(?i)(\.exe|\.zip|\.sha256)$" }
    )
  }
  Assert-True (
    $createdBuilds.Count -eq 0 -and -not (Test-Path -LiteralPath $outputDirectory)
  ) "Packaging created an installer, ZIP, or checksum despite multiple private signing keys."

  $invalidKeyUsageCertificate = New-KeyUsageRestrictedSigningCertificate -Password $testPassword
  $certificateBytes = [Convert]::FromBase64String($invalidKeyUsageCertificate)
  $loadedCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    $certificateBytes,
    $testPassword,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  )
  try {
    Assert-True $loadedCertificate.HasPrivateKey "The generated Key Usage test certificate does not contain its private key."
    $enhancedKeyUsageExtensions = @(
      $loadedCertificate.Extensions | Where-Object { $_.Oid.Value -eq "2.5.29.37" }
    )
    Assert-True ($enhancedKeyUsageExtensions.Count -eq 1) "The generated Key Usage test certificate does not have exactly one Enhanced Key Usage extension."
    $enhancedKeyUsages = [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new(
      $enhancedKeyUsageExtensions[0],
      $enhancedKeyUsageExtensions[0].Critical
    )
    Assert-True (
      @($enhancedKeyUsages.EnhancedKeyUsages | Where-Object { $_.Value -eq "1.3.6.1.5.5.7.3.3" }).Count -eq 1
    ) "The generated Key Usage test certificate is missing the Code Signing Enhanced Key Usage."
    $keyUsageExtensions = @(
      $loadedCertificate.Extensions | Where-Object { $_.Oid.Value -eq "2.5.29.15" }
    )
    Assert-True ($keyUsageExtensions.Count -eq 1) "The generated Key Usage test certificate does not have exactly one Key Usage extension."
    $keyUsage = [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
      $keyUsageExtensions[0],
      $keyUsageExtensions[0].Critical
    )
    Assert-True (
      ($keyUsage.KeyUsages -band [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature) -eq 0
    ) "The generated Key Usage test certificate unexpectedly allows Digital Signature."
  } finally {
    $loadedCertificate.Dispose()
    [Array]::Clear($certificateBytes, 0, $certificateBytes.Length)
    $certificateBytes = $null
  }

  $env:WINDOWS_CERTIFICATE_BASE64 = $invalidKeyUsageCertificate
  $env:WINDOWS_CERTIFICATE_PASSWORD = $testPassword
  $global:PackagingCommands.Clear()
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

  Assert-True ($null -ne $packageInvocationError) "Packaging unexpectedly succeeded with a certificate that disallows Digital Signature."
  Assert-True (
    $packageOutputText -match "does not allow digital signatures.*Key Usage includes Digital Signature"
  ) "Packaging did not fail with the expected missing-Digital-Signature preflight error."
  Assert-True (
    $packageOutputText -notmatch "(?i)unsigned"
  ) "Packaging labeled a build unsigned after rejecting a certificate without Digital Signature permission."
  Assert-True (
    -not $packageOutputText.Contains($invalidKeyUsageCertificate) -and
    -not $packageOutputText.Contains($testPassword)
  ) "Packaging printed the Key Usage test certificate or its password."
  Assert-True (
    $global:PackagingCommands.Count -eq 0
  ) "The installer or ZIP packaging command ran before the Key Usage validation failure."

  $createdBuilds = @()
  if (Test-Path -LiteralPath $testDirectory) {
    $createdBuilds = @(
      Get-ChildItem -LiteralPath $testDirectory -File -Recurse |
        Where-Object { $_.Name -match "(?i)(\.exe|\.zip|\.sha256)$" }
    )
  }
  Assert-True (
    $createdBuilds.Count -eq 0 -and -not (Test-Path -LiteralPath $outputDirectory)
  ) "Packaging created an installer, ZIP, or checksum despite missing Digital Signature permission."

  $validCertificate = New-PasswordProtectedSigningCertificate -Password $validCertificatePassword
  $certificateBytes = [Convert]::FromBase64String($validCertificate)
  $loadedCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    $certificateBytes,
    $validCertificatePassword,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  )
  try {
    Assert-True $loadedCertificate.HasPrivateKey "The generated PFX does not contain its private signing key."
  } finally {
    $loadedCertificate.Dispose()
    [Array]::Clear($certificateBytes, 0, $certificateBytes.Length)
    $certificateBytes = $null
  }

  $env:WINDOWS_CERTIFICATE_BASE64 = $validCertificate
  $env:WINDOWS_CERTIFICATE_PASSWORD = $wrongCertificatePassword
  $existingBuildFiles = New-ExistingWindowsBuildFiles -Directory $outputDirectory
  $global:PackagingCommands.Clear()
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

  Assert-True ($null -ne $packageInvocationError) "Packaging unexpectedly succeeded with an incorrect certificate password."
  Assert-True (
    $packageOutputText -match "Unable to read the Windows signing certificate\. Verify the certificate data and password secrets\."
  ) "Packaging did not fail with the expected safe certificate-read error."
  Assert-True (
    $packageOutputText -notmatch "(?i)unsigned"
  ) "Packaging labeled a build unsigned after rejecting an unreadable signing certificate."
  Assert-True (
    -not $packageOutputText.Contains($validCertificate) -and
    -not $packageOutputText.Contains($validCertificatePassword) -and
    -not $packageOutputText.Contains($wrongCertificatePassword)
  ) "Packaging printed certificate data or a certificate password."
  Assert-True (
    $global:PackagingCommands.Count -eq 0
  ) "The installer or ZIP packaging command ran before the certificate-read failure."

  Assert-ExistingWindowsBuildFilesUnchanged `
    -Directory $outputDirectory `
    -ExpectedFiles $existingBuildFiles

  Remove-Item -LiteralPath $outputDirectory -Recurse -Force

  $malformedCertificate = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("not-a-certificate"))
  $env:WINDOWS_CERTIFICATE_BASE64 = $malformedCertificate
  $env:WINDOWS_CERTIFICATE_PASSWORD = $testPassword
  $global:PackagingCommands.Clear()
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

  Assert-True ($null -ne $packageInvocationError) "Packaging unexpectedly succeeded with malformed certificate bytes."
  Assert-True (
    $packageOutputText -match "Unable to read the Windows signing certificate\. Verify the certificate data and password secrets\."
  ) "Packaging did not fail with the expected safe certificate-read error for malformed bytes."
  Assert-True (
    -not $packageOutputText.Contains($malformedCertificate) -and
    -not $packageOutputText.Contains($testPassword) -and
    $packageOutputText -notmatch "(?i)unsigned"
  ) "Packaging exposed malformed certificate material or labeled the rejected build unsigned."
  Assert-True (
    $global:PackagingCommands.Count -eq 0
  ) "The installer or ZIP packaging command ran before malformed certificate data was rejected."
  Assert-True (
    -not (Test-Path -LiteralPath $outputDirectory)
  ) "Packaging created an output directory despite malformed certificate data."

  $untrustedChainCertificate = New-UntrustedCodeSigningCertificate -Password $testPassword
  $certificateBytes = [Convert]::FromBase64String($untrustedChainCertificate)
  $loadedCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    $certificateBytes,
    $testPassword,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  )
  try {
    Assert-True $loadedCertificate.HasPrivateKey "The untrusted-chain test certificate does not contain its private key."
    $enhancedKeyUsageExtensions = @(
      $loadedCertificate.Extensions | Where-Object { $_.Oid.Value -eq "2.5.29.37" }
    )
    Assert-True ($enhancedKeyUsageExtensions.Count -eq 1) "The untrusted-chain certificate does not have exactly one Enhanced Key Usage extension."
    $enhancedKeyUsages = [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new(
      $enhancedKeyUsageExtensions[0],
      $enhancedKeyUsageExtensions[0].Critical
    )
    Assert-True (
      @($enhancedKeyUsages.EnhancedKeyUsages | Where-Object { $_.Value -eq "1.3.6.1.5.5.7.3.3" }).Count -eq 1
    ) "The untrusted-chain certificate is missing Code Signing Enhanced Key Usage."
    $keyUsageExtensions = @(
      $loadedCertificate.Extensions | Where-Object { $_.Oid.Value -eq "2.5.29.15" }
    )
    Assert-True ($keyUsageExtensions.Count -eq 1) "The untrusted-chain certificate does not have exactly one Key Usage extension."
    $keyUsage = [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
      $keyUsageExtensions[0],
      $keyUsageExtensions[0].Critical
    )
    Assert-True (
      ($keyUsage.KeyUsages -band [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature) -ne 0
    ) "The untrusted-chain certificate does not allow Digital Signature."
  } finally {
    $loadedCertificate.Dispose()
    [Array]::Clear($certificateBytes, 0, $certificateBytes.Length)
    $certificateBytes = $null
  }

  $env:WINDOWS_CERTIFICATE_BASE64 = $untrustedChainCertificate
  $env:WINDOWS_CERTIFICATE_PASSWORD = $testPassword
  $global:PackagingCommands.Clear()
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

  Assert-True ($null -ne $packageInvocationError) "Packaging unexpectedly succeeded with an untrusted Code Signing certificate."
  Assert-True (
    $packageOutputText -match "The Windows signing certificate chain is not trusted\."
  ) "Packaging did not reject the untrusted Code Signing certificate chain."
  Assert-True (
    -not $packageOutputText.Contains($untrustedChainCertificate) -and
    -not $packageOutputText.Contains($testPassword) -and
    $packageOutputText -notmatch "(?i)unsigned"
  ) "Packaging exposed untrusted certificate material or labeled the rejected build unsigned."
  Assert-True (
    $global:PackagingCommands.Count -eq 0
  ) "The installer or ZIP packaging command ran before the untrusted certificate chain was rejected."
  Assert-True (
    -not (Test-Path -LiteralPath $outputDirectory)
  ) "Packaging created an output directory despite the untrusted certificate chain."

  Assert-NoWindowsPackagingTemporaryFiles -TemporaryRoot $packagingTemporaryRoot

  $global:CreateMockPackagingOutputs = $true
  $global:MockPackageInvocation = 0
  $global:PackagingCommands.Clear()
  function Get-AuthenticodeSignature {
    param([string]$FilePath)

    return [pscustomobject]@{
      Status = [System.Management.Automation.SignatureStatus]::NotSigned
      StatusMessage = "Unsigned test fixture."
      SignerCertificate = $null
      TimeStamperCertificate = $null
    }
  }
  $retryOutput = @()
  $retryInvocationError = $null
  try {
    $retryOutput = @(& $packageScript *>&1)
  } catch {
    $retryInvocationError = $_
  }
  $retryOutputText = ($retryOutput | ForEach-Object { "$_" }) -join "`n"
  if ($retryInvocationError) {
    $retryOutputText += "`n$retryInvocationError"
  }

  Assert-True (
    $null -eq $retryInvocationError
  ) "A later unsigned packaging retry could not acquire the lock and complete: $retryOutputText"
  Assert-True (
    $global:PackagingCommands.Count -eq 2 -and
    $global:MockPackageInvocation -eq 2
  ) "The later packaging retry did not run both build commands."
  Assert-NoWindowsPackagingTemporaryFiles -TemporaryRoot $packagingTemporaryRoot
  Assert-True (
    @(
      Get-ChildItem -LiteralPath $outputDirectory -File |
        Where-Object { $_.Name -match '^Tischtennis-Turnier-1\.2\.3-x64-unsigned\.(?:exe|zip)(?:\.sha256)?$' }
    ).Count -eq 4
  ) "The later packaging retry did not publish both unsigned builds and their checksums."

  Write-Host "Verified invalid certificates are rejected without temporary packaging files and a later unsigned retry acquires the lock and publishes both builds."
} finally {
  Remove-Item Env:WINDOWS_CERTIFICATE_BASE64 -ErrorAction SilentlyContinue
  Remove-Item Env:WINDOWS_CERTIFICATE_PASSWORD -ErrorAction SilentlyContinue
  Remove-Item function:pnpm -ErrorAction SilentlyContinue
  Remove-Variable PackagingCommands -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable CreateMockPackagingOutputs -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable MockPackageInvocation -Scope Global -ErrorAction SilentlyContinue
  Remove-Item function:Assert-NoWindowsPackagingTemporaryFiles -ErrorAction SilentlyContinue
  Remove-Item function:Get-AuthenticodeSignature -ErrorAction SilentlyContinue
  Remove-Item function:New-PublicOnlySigningCertificate -ErrorAction SilentlyContinue
  Remove-Item function:New-PasswordProtectedSigningCertificate -ErrorAction SilentlyContinue
  Remove-Item function:New-ExpiredPasswordProtectedSigningCertificate -ErrorAction SilentlyContinue
  Remove-Item function:New-MultiplePrivateKeySigningCertificatePackage -ErrorAction SilentlyContinue
  Remove-Item function:New-KeyUsageRestrictedSigningCertificate -ErrorAction SilentlyContinue
  Remove-Item function:New-UntrustedCodeSigningCertificate -ErrorAction SilentlyContinue
  Remove-Item function:New-ExistingWindowsBuildFiles -ErrorAction SilentlyContinue
  Remove-Item function:Assert-ExistingWindowsBuildFilesUnchanged -ErrorAction SilentlyContinue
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
  if ($null -eq $originalTempDir) {
    Remove-Item Env:TEMP -ErrorAction SilentlyContinue
  } else {
    $env:TEMP = $originalTempDir
  }
  if ($null -eq $originalTmp) {
    Remove-Item Env:TMP -ErrorAction SilentlyContinue
  } else {
    $env:TMP = $originalTmp
  }
  if ($null -eq $originalTmpDir) {
    Remove-Item Env:TMPDIR -ErrorAction SilentlyContinue
  } else {
    $env:TMPDIR = $originalTmpDir
  }
  Set-Location -LiteralPath $previousLocation
  if (Test-Path -LiteralPath $testDirectory) {
    Remove-Item -LiteralPath $testDirectory -Recurse -Force
  }
  if ($certificateBytes) {
    [Array]::Clear($certificateBytes, 0, $certificateBytes.Length)
  }
}
