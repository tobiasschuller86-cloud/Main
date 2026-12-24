$ErrorActionPreference = "Stop"
. "$PSScriptRoot/windows-signing-certificate.ps1"

function Assert-True {
  param(
    [bool]$Condition,
    [string]$Message
  )

  if (-not $Condition) {
    throw $Message
  }
}

function Convert-OutputToText {
  param([object[]]$Output)

  return (($Output | ForEach-Object { "$_" }) -join "`n")
}

function Assert-NoSecretOutput {
  param(
    [string]$Output,
    [string]$CertificateBase64,
    [string]$Password
  )

  Assert-True (-not $Output.Contains($CertificateBase64)) "Certificate contents were printed by the certificate check."
  Assert-True (-not $Output.Contains($Password)) "The certificate password was printed by the certificate check."
}

function Invoke-ScheduledCertificateWorkflowCheck {
  param(
    [string]$CertificateBase64,
    [string]$Password,
    [string]$ExpectedFailureReason = "unreadable-certificate"
  )

  $workflowPath = Join-Path $PSScriptRoot "../.github/workflows/windows-installer.yml"
  $workflowLines = [System.IO.File]::ReadAllLines($workflowPath)
  $stepIndex = [Array]::FindIndex(
    $workflowLines,
    [Predicate[string]]{
      param($line)
      $line.Trim() -eq "- name: Check configured Windows signing certificate validity"
    }
  )
  Assert-True ($stepIndex -ge 0) "The scheduled certificate validation step was not found."
  $scriptIndex = -1
  for ($index = $stepIndex + 1; $index -lt $workflowLines.Length; $index++) {
    if ($workflowLines[$index].Trim() -eq "run: |") {
      $scriptIndex = $index
      break
    }
  }
  Assert-True ($scriptIndex -ge 0) "The scheduled certificate validation script was not found."

  $scriptLines = @()
  for ($index = $scriptIndex + 1; $index -lt $workflowLines.Length; $index++) {
    if ($workflowLines[$index] -match "^      - ") {
      break
    }
    $scriptLines += ($workflowLines[$index] -replace "^ {10}", "")
  }
  $workflowScript = $scriptLines -join "`n"
  Assert-True ($workflowScript.Contains("Get-WindowsSigningFailureReason")) "The scheduled script does not map validation failures to alert reasons."

  $previousCertificate = $env:WINDOWS_CERTIFICATE_BASE64
  $previousPassword = $env:WINDOWS_CERTIFICATE_PASSWORD
  $previousOutput = $env:GITHUB_OUTPUT
  $outputPath = [System.IO.Path]::GetTempFileName()
  try {
    $env:WINDOWS_CERTIFICATE_BASE64 = $CertificateBase64
    $env:WINDOWS_CERTIFICATE_PASSWORD = $Password
    $env:GITHUB_OUTPUT = $outputPath
    $failed = $false
    try {
      Invoke-Expression $workflowScript
    } catch {
      $failed = $true
    }
    $output = [System.IO.File]::ReadAllText($outputPath)
    Assert-True $failed "The scheduled certificate step did not fail for invalid configured PFX data."
    Assert-True (
      $output -match "(?m)^signing-configured=true\r?$"
    ) "The scheduled certificate step did not mark the supplied credentials as configured."
    if ([string]::IsNullOrWhiteSpace($ExpectedFailureReason)) {
      Assert-True (
        $output -notmatch "(?m)^failure-reason="
      ) "The scheduled certificate step exposed an unclassified parser failure as an alert reason. Safe step outputs: $output"
    } else {
      Assert-True (
        $output -match "(?m)^failure-reason=$([regex]::Escape($ExpectedFailureReason))\r?$"
      ) "The scheduled certificate step did not write the expected '$ExpectedFailureReason' failure reason. Safe step outputs: $output"
    }
    Assert-NoSecretOutput -Output $output -CertificateBase64 $CertificateBase64 -Password $Password
    return $output
  } finally {
    $env:WINDOWS_CERTIFICATE_BASE64 = $previousCertificate
    $env:WINDOWS_CERTIFICATE_PASSWORD = $previousPassword
    $env:GITHUB_OUTPUT = $previousOutput
    Remove-Item $outputPath -Force -ErrorAction SilentlyContinue
  }
}

function Assert-ScheduledFailureAlert {
  param(
    [string]$ScheduledOutput,
    [string]$CertificateBase64,
    [string]$Password,
    [string]$ExpectedFailureReason,
    [string]$ExpectedGuidancePattern,
    [string]$RunId
  )

  $reasonMatch = [regex]::Match(
    $ScheduledOutput,
    "(?m)^failure-reason=(?<reason>[^\r\n]+)\r?$"
  )
  if ([string]::IsNullOrWhiteSpace($ExpectedFailureReason)) {
    Assert-True (
      -not $reasonMatch.Success
    ) "The scheduled certificate check exposed an unclassified parser failure as an alert reason."
  } else {
    Assert-True $reasonMatch.Success "The scheduled certificate check did not emit a failure reason."
    Assert-True (
      $reasonMatch.Groups["reason"].Value -ceq $ExpectedFailureReason
    ) "The scheduled certificate check emitted an unexpected alert reason."
  }

  $previousReason = $env:WINDOWS_SIGNING_TEST_SCHEDULED_FAILURE_REASON
  $previousCertificate = $env:WINDOWS_SIGNING_TEST_CERTIFICATE_BASE64
  $previousPassword = $env:WINDOWS_SIGNING_TEST_CERTIFICATE_PASSWORD
  $previousGuidancePattern = $env:WINDOWS_SIGNING_TEST_SCHEDULED_GUIDANCE_PATTERN
  $previousRunId = $env:WINDOWS_SIGNING_TEST_SCHEDULED_RUN_ID
  $processInfo = [System.Diagnostics.ProcessStartInfo]::new("node")
  $processInfo.UseShellExecute = $false
  $processInfo.RedirectStandardOutput = $true
  $processInfo.RedirectStandardError = $true
  $processInfo.ArgumentList.Add("$PSScriptRoot/test-windows-signing-alert.mjs")
  if ($env:OS -ne "Windows_NT") {
    # PowerShell's native dependency paths can shadow Node's bundled OpenSSL in child processes.
    $processInfo.Environment["LD_LIBRARY_PATH"] = ""
  }
  $processInfo.Environment["WINDOWS_SIGNING_TEST_SCHEDULED_FAILURE_REASON"] =
    $reasonMatch.Groups["reason"].Value
  $processInfo.Environment["WINDOWS_SIGNING_TEST_SCHEDULED_GUIDANCE_PATTERN"] =
    $ExpectedGuidancePattern
  $processInfo.Environment["WINDOWS_SIGNING_TEST_SCHEDULED_RUN_ID"] = $RunId
  $processInfo.Environment["WINDOWS_SIGNING_TEST_CERTIFICATE_BASE64"] = $CertificateBase64
  $processInfo.Environment["WINDOWS_SIGNING_TEST_CERTIFICATE_PASSWORD"] = $Password

  try {
    $process = [System.Diagnostics.Process]::Start($processInfo)
    $standardOutput = $process.StandardOutput.ReadToEnd()
    $standardError = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    Assert-True (
      $process.ExitCode -eq 0
    ) "The scheduled certificate alert check failed. $standardError"
    Assert-NoSecretOutput `
      -Output "$standardOutput`n$standardError" `
      -CertificateBase64 $CertificateBase64 `
      -Password $Password
  } finally {
    $env:WINDOWS_SIGNING_TEST_SCHEDULED_FAILURE_REASON = $previousReason
    $env:WINDOWS_SIGNING_TEST_SCHEDULED_GUIDANCE_PATTERN = $previousGuidancePattern
    $env:WINDOWS_SIGNING_TEST_SCHEDULED_RUN_ID = $previousRunId
    $env:WINDOWS_SIGNING_TEST_CERTIFICATE_BASE64 = $previousCertificate
    $env:WINDOWS_SIGNING_TEST_CERTIFICATE_PASSWORD = $previousPassword
  }
}

function Add-DuplicateCertificateExtension {
  param(
    [System.Security.Cryptography.X509Certificates.X509Certificate2]$Certificate,
    [System.Security.Cryptography.RSA]$PrivateKey,
    [string]$ExtensionOid
  )

  $derRules = [System.Formats.Asn1.AsnEncodingRules]::DER
  $certificateReader = [System.Formats.Asn1.AsnReader]::new($Certificate.RawData, $derRules)
  $certificateSequence = $certificateReader.ReadSequence()
  $tbsCertificate = $certificateSequence.ReadEncodedValue().ToArray()
  $signatureAlgorithm = $certificateSequence.ReadEncodedValue().ToArray()
  $signature = $certificateSequence.ReadEncodedValue().ToArray()
  $certificateSequence.ThrowIfNotEmpty()
  $certificateReader.ThrowIfNotEmpty()

  $tbsReader = [System.Formats.Asn1.AsnReader]::new($tbsCertificate, $derRules)
  $tbsSequence = $tbsReader.ReadSequence()
  $tbsParts = @()
  $extensionPartIndex = -1
  while ($tbsSequence.HasData) {
    $part = $tbsSequence.ReadEncodedValue().ToArray()
    $partReader = [System.Formats.Asn1.AsnReader]::new($part, $derRules)
    $tag = $partReader.PeekTag()
    if (
      $tag.TagClass -eq [System.Formats.Asn1.TagClass]::ContextSpecific -and
      $tag.TagValue -eq 3
    ) {
      $extensionPartIndex = $tbsParts.Count
      $explicitReader = [System.Formats.Asn1.AsnReader]::new($part, $derRules)
      $explicitSequence = $explicitReader.ReadSequence(
        [System.Formats.Asn1.Asn1Tag]::new([System.Formats.Asn1.TagClass]::ContextSpecific, 3, $true)
      )
      $extensionsSequence = $explicitSequence.ReadSequence()
      $encodedExtensions = @()
      $encodedEku = $null
      while ($extensionsSequence.HasData) {
        $encodedExtension = $extensionsSequence.ReadEncodedValue().ToArray()
        $extensionReader = [System.Formats.Asn1.AsnReader]::new($encodedExtension, $derRules)
        $extensionSequence = $extensionReader.ReadSequence()
        $currentExtensionOid = $extensionSequence.ReadObjectIdentifier()
        if ($currentExtensionOid -eq $ExtensionOid) {
          $encodedExtensionToDuplicate = $encodedExtension
        }
        $encodedExtensions += ,$encodedExtension
      }
      $extensionsSequence.ThrowIfNotEmpty()
      $explicitSequence.ThrowIfNotEmpty()
      $explicitReader.ThrowIfNotEmpty()
      if (-not $encodedExtensionToDuplicate) {
        throw "The duplicate certificate fixture could not find its generated extension."
      }

      $extensionWriter = [System.Formats.Asn1.AsnWriter]::new($derRules)
      [void]$extensionWriter.PushSequence()
      foreach ($encodedExtension in $encodedExtensions) {
        $extensionWriter.WriteEncodedValue($encodedExtension)
      }
      $extensionWriter.WriteEncodedValue($encodedExtensionToDuplicate)
      [void]$extensionWriter.PopSequence()

      $explicitWriter = [System.Formats.Asn1.AsnWriter]::new($derRules)
      $extensionsTag = [System.Formats.Asn1.Asn1Tag]::new(
        [System.Formats.Asn1.TagClass]::ContextSpecific,
        3,
        $true
      )
      [void]$explicitWriter.PushSequence($extensionsTag)
      $explicitWriter.WriteEncodedValue($extensionWriter.Encode())
      [void]$explicitWriter.PopSequence($extensionsTag)
      $part = $explicitWriter.Encode()
    }
    $tbsParts += ,$part
  }
  $tbsSequence.ThrowIfNotEmpty()
  $tbsReader.ThrowIfNotEmpty()
  if ($extensionPartIndex -lt 0) {
    throw "The duplicate EKU fixture could not find the generated certificate extensions."
  }

  $tbsWriter = [System.Formats.Asn1.AsnWriter]::new($derRules)
  [void]$tbsWriter.PushSequence()
  foreach ($tbsPart in $tbsParts) {
    $tbsWriter.WriteEncodedValue($tbsPart)
  }
  [void]$tbsWriter.PopSequence()

  $certificateWriter = [System.Formats.Asn1.AsnWriter]::new($derRules)
  [void]$certificateWriter.PushSequence()
  $certificateWriter.WriteEncodedValue($tbsWriter.Encode())
  $certificateWriter.WriteEncodedValue($signatureAlgorithm)
  $certificateWriter.WriteEncodedValue($signature)
  [void]$certificateWriter.PopSequence()

  $modifiedCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    $certificateWriter.Encode()
  )
  try {
    return [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::CopyWithPrivateKey(
      $modifiedCertificate,
      $PrivateKey
    )
  } finally {
    $modifiedCertificate.Dispose()
  }
}

$emptyConfiguration = Get-WindowsSigningConfigurationStatus -CertificateBase64 "" -Password ""
Assert-True (-not $emptyConfiguration.IsConfigured) "Signing was marked configured when both secrets were missing."
Assert-True (
  ($emptyConfiguration.MissingSecrets -join ",") -eq "WINDOWS_CERTIFICATE_BASE64,WINDOWS_CERTIFICATE_PASSWORD"
) "The missing-secrets status did not name both absent secrets."

$missingPassword = Get-WindowsSigningConfigurationStatus `
  -CertificateBase64 "safe-test-certificate-value" `
  -Password ""
Assert-True (-not $missingPassword.IsConfigured) "Signing was marked configured when the password was missing."
Assert-True (
  ($missingPassword.MissingSecrets -join ",") -eq "WINDOWS_CERTIFICATE_PASSWORD"
) "The missing-password status did not identify the absent secret."

$missingCertificate = Get-WindowsSigningConfigurationStatus `
  -CertificateBase64 "" `
  -Password "safe-test-password-value"
Assert-True (-not $missingCertificate.IsConfigured) "Signing was marked configured when the certificate was missing."
Assert-True (
  ($missingCertificate.MissingSecrets -join ",") -eq "WINDOWS_CERTIFICATE_BASE64"
) "The missing-certificate status did not identify the absent secret."

$completeConfiguration = Get-WindowsSigningConfigurationStatus `
  -CertificateBase64 "safe-test-certificate-value" `
  -Password "safe-test-password-value"
Assert-True $completeConfiguration.IsConfigured "Signing was not marked configured when both secrets were present."
Assert-True ($completeConfiguration.MissingSecrets.Count -eq 0) "A complete signing configuration reported missing secrets."

$testNow = [datetime]::SpecifyKind([datetime]"2035-01-15T12:00:00", [DateTimeKind]::Utc)
$password = "SENTINEL_PASSWORD_VALUE_MUST_NOT_BE_PRINTED"

function New-TestCertificateBase64 {
  param(
    [datetime]$NotAfter,
    [datetime]$Now,
    [int]$NotBeforeOffsetDays = -1,
    [switch]$PublicOnly,
    [string[]]$EnhancedKeyUsageOids,
    [switch]$AddKeyUsageExtension,
    [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]$KeyUsageFlags = [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature,
    [switch]$CertificateAuthority,
    [switch]$MalformedEnhancedKeyUsage,
    [switch]$TrailingEnhancedKeyUsageData,
    [switch]$EmptyEnhancedKeyUsage,
    [switch]$DuplicateEnhancedKeyUsage,
    [switch]$NoncriticalEnhancedKeyUsage,
    [switch]$MalformedKeyUsage,
    [switch]$MalformedBasicConstraints,
    [switch]$DuplicateBasicConstraints
  )

  $key = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=Certificate Expiry Test",
    $key,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  if ($MalformedBasicConstraints) {
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509Extension]::new(
        [System.Security.Cryptography.Oid]::new("2.5.29.19"),
        [byte[]]@(0x30, 0x03, 0x01, 0x02, 0x00, 0x00),
        $true
      )
    )
  } elseif ($CertificateAuthority -or $DuplicateBasicConstraints) {
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new(
        $CertificateAuthority,
        $false,
        0,
        $true
      )
    )
  }
  if ($CertificateAuthority) {
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
        [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign,
        $true
      )
    )
  }
  if ($MalformedEnhancedKeyUsage) {
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509Extension]::new(
        [System.Security.Cryptography.Oid]::new("2.5.29.37"),
        [byte[]]@(0x30, 0x01, 0xFF),
        $true
      )
    )
  } elseif ($TrailingEnhancedKeyUsageData) {
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509Extension]::new(
        [System.Security.Cryptography.Oid]::new("2.5.29.37"),
        [byte[]]@(0x30, 0x0A, 0x06, 0x08, 0x2B, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x03, 0x05, 0x00),
        $true
      )
    )
  } elseif ($EmptyEnhancedKeyUsage) {
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509Extension]::new(
        [System.Security.Cryptography.Oid]::new("2.5.29.37"),
        [byte[]]@(0x30, 0x00),
        $true
      )
    )
  } elseif ($EnhancedKeyUsageOids.Count -gt 0) {
    $enhancedKeyUsages = [System.Security.Cryptography.OidCollection]::new()
    foreach ($enhancedKeyUsageOid in $EnhancedKeyUsageOids) {
      [void]$enhancedKeyUsages.Add([System.Security.Cryptography.Oid]::new($enhancedKeyUsageOid))
    }
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new(
        $enhancedKeyUsages,
        (-not $NoncriticalEnhancedKeyUsage)
      )
    )
  }
  if ($MalformedKeyUsage) {
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509Extension]::new(
        [System.Security.Cryptography.Oid]::new("2.5.29.15"),
        [byte[]]@(0x03, 0x01, 0xFF),
        $true
      )
    )
  } elseif ($AddKeyUsageExtension) {
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new($KeyUsageFlags, $true)
    )
  }
  $certificate = $request.CreateSelfSigned($Now.AddDays($NotBeforeOffsetDays), $NotAfter)
  $certificateWithKey = $null
  try {
    if ($DuplicateEnhancedKeyUsage -or $DuplicateBasicConstraints) {
      $extensionOidToDuplicate = if ($DuplicateEnhancedKeyUsage) { "2.5.29.37" } else { "2.5.29.19" }
      $certificateWithKey = Add-DuplicateCertificateExtension `
        -Certificate $certificate `
        -PrivateKey $key `
        -ExtensionOid $extensionOidToDuplicate
    } else {
      $certificateWithKey = $certificate
    }
    if ($PublicOnly) {
      return [Convert]::ToBase64String(
        $certificateWithKey.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
      )
    }

    return [Convert]::ToBase64String(
      $certificateWithKey.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $password)
    )
  } finally {
    if ($certificateWithKey -and $certificateWithKey -ne $certificate) {
      $certificateWithKey.Dispose()
    }
    $certificate.Dispose()
    $key.Dispose()
  }
}

function Set-TestCertificateValidityAndResign {
  param(
    [System.Security.Cryptography.X509Certificates.X509Certificate2]$Certificate,
    [System.Security.Cryptography.RSA]$IssuerPrivateKey,
    [datetime]$NotBefore,
    [datetime]$NotAfter
  )

  $derRules = [System.Formats.Asn1.AsnEncodingRules]::DER
  $certificateReader = [System.Formats.Asn1.AsnReader]::new($Certificate.RawData, $derRules)
  $certificateSequence = $certificateReader.ReadSequence()
  $tbsCertificate = $certificateSequence.ReadEncodedValue().ToArray()
  $signatureAlgorithm = $certificateSequence.ReadEncodedValue().ToArray()
  [void]$certificateSequence.ReadEncodedValue()
  $certificateSequence.ThrowIfNotEmpty()
  $certificateReader.ThrowIfNotEmpty()

  $tbsReader = [System.Formats.Asn1.AsnReader]::new($tbsCertificate, $derRules)
  $tbsSequence = $tbsReader.ReadSequence()
  $tbsParts = @()
  $fieldIndex = 0
  while ($tbsSequence.HasData) {
    $part = $tbsSequence.ReadEncodedValue().ToArray()
    $partReader = [System.Formats.Asn1.AsnReader]::new($part, $derRules)
    $tag = $partReader.PeekTag()
    if (
      $fieldIndex -eq 0 -and
      $tag.TagClass -eq [System.Formats.Asn1.TagClass]::ContextSpecific -and
      $tag.TagValue -eq 0
    ) {
      $tbsParts += ,$part
      continue
    }
    if ($fieldIndex -eq 3) {
      $validityReader = [System.Formats.Asn1.AsnReader]::new($part, $derRules)
      $validitySequence = $validityReader.ReadSequence()
      [void]$validitySequence.ReadEncodedValue()
      [void]$validitySequence.ReadEncodedValue()
      $validitySequence.ThrowIfNotEmpty()
      $validityReader.ThrowIfNotEmpty()

      $validityWriter = [System.Formats.Asn1.AsnWriter]::new($derRules)
      [void]$validityWriter.PushSequence()
      $validityWriter.WriteUtcTime([datetimeoffset]::new($NotBefore.ToUniversalTime()))
      $validityWriter.WriteUtcTime([datetimeoffset]::new($NotAfter.ToUniversalTime()))
      [void]$validityWriter.PopSequence()
      $part = $validityWriter.Encode()
    }
    $tbsParts += ,$part
    $fieldIndex++
  }
  $tbsSequence.ThrowIfNotEmpty()
  $tbsReader.ThrowIfNotEmpty()
  if ($fieldIndex -lt 6) {
    throw "The generated certificate did not contain its expected validity fields."
  }

  $tbsWriter = [System.Formats.Asn1.AsnWriter]::new($derRules)
  [void]$tbsWriter.PushSequence()
  foreach ($tbsPart in $tbsParts) {
    $tbsWriter.WriteEncodedValue($tbsPart)
  }
  [void]$tbsWriter.PopSequence()
  $modifiedTbsCertificate = $tbsWriter.Encode()
  $signature = $IssuerPrivateKey.SignData(
    $modifiedTbsCertificate,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )

  $modifiedCertificateWriter = [System.Formats.Asn1.AsnWriter]::new($derRules)
  [void]$modifiedCertificateWriter.PushSequence()
  $modifiedCertificateWriter.WriteEncodedValue($modifiedTbsCertificate)
  $modifiedCertificateWriter.WriteEncodedValue($signatureAlgorithm)
  $modifiedCertificateWriter.WriteBitString($signature)
  [void]$modifiedCertificateWriter.PopSequence()
  return [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    $modifiedCertificateWriter.Encode()
  )
}

function New-TestCertificateChain {
  param(
    [datetime]$Now,
    [switch]$ExpiredRoot,
    [switch]$NotYetValidRoot,
    [switch]$ExpiredIntermediate,
    [switch]$NotYetValidIntermediate,
    [switch]$IncludeRootInPfx
  )

  $validFrom = $Now.AddDays(-1)
  $validUntil = $Now.AddDays(90)
  $serialNumber = [byte[]]@(0x41, 0x23, 0x18, 0x07, 0x66, 0x51, 0x09, 0x12)
  $rootKey = [System.Security.Cryptography.RSA]::Create(2048)
  $intermediateKey = [System.Security.Cryptography.RSA]::Create(2048)
  $publisherKey = [System.Security.Cryptography.RSA]::Create(2048)
  $root = $null
  $intermediate = $null
  $intermediateWithKey = $null
  $publisher = $null
  $publisherWithKey = $null
  $fullChain = $null
  $rootPublic = $null
  $publisherOnly = $null
  try {
    $rootRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      "CN=Controlled Test Root",
      $rootKey,
      [System.Security.Cryptography.HashAlgorithmName]::SHA256,
      [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    )
    $rootRequest.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $true, 1, $true)
    )
    $rootRequest.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
        [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign -bor
          [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::CrlSign,
        $true
      )
    )
    $rootRequest.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509SubjectKeyIdentifierExtension]::new(
        $rootRequest.PublicKey,
        $false
      )
    )
    $root = $rootRequest.CreateSelfSigned($validFrom, $validUntil)

    $intermediateRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      "CN=Controlled Test Intermediate",
      $intermediateKey,
      [System.Security.Cryptography.HashAlgorithmName]::SHA256,
      [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    )
    $intermediateRequest.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $true, 0, $true)
    )
    $intermediateRequest.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
        [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign -bor
          [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::CrlSign,
        $true
      )
    )
    $intermediateRequest.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509SubjectKeyIdentifierExtension]::new(
        $intermediateRequest.PublicKey,
        $false
      )
    )
    $intermediate = $intermediateRequest.Create($root, $validFrom, $validUntil, $serialNumber)
    $intermediateWithKey = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::CopyWithPrivateKey(
      $intermediate,
      $intermediateKey
    )
    if ($ExpiredIntermediate) {
      $expiredIntermediateCertificate = Set-TestCertificateValidityAndResign `
        -Certificate $intermediate `
        -IssuerPrivateKey $rootKey `
        -NotBefore $validFrom `
        -NotAfter $Now.AddDays(-1)
      $intermediate.Dispose()
      $intermediate = $expiredIntermediateCertificate
    }

    $publisherRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      "CN=Controlled Test Publisher",
      $publisherKey,
      [System.Security.Cryptography.HashAlgorithmName]::SHA256,
      [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    )
    $publisherRequest.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true)
    )
    $publisherEkus = [System.Security.Cryptography.OidCollection]::new()
    [void]$publisherEkus.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.3"))
    $publisherRequest.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($publisherEkus, $true)
    )
    $publisherRequest.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
        [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature,
        $true
      )
    )
    $publisher = $publisherRequest.Create($intermediateWithKey, $validFrom, $validUntil, $serialNumber)
    $publisherWithKey = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::CopyWithPrivateKey(
      $publisher,
      $publisherKey
    )
    if ($NotYetValidIntermediate) {
      $futureIntermediateCertificate = Set-TestCertificateValidityAndResign `
        -Certificate $intermediate `
        -IssuerPrivateKey $rootKey `
        -NotBefore $Now.AddDays(1) `
        -NotAfter $validUntil
      $intermediate.Dispose()
      $intermediate = $futureIntermediateCertificate
    }

    if ($ExpiredRoot) {
      $expiredRootCertificate = Set-TestCertificateValidityAndResign `
        -Certificate $root `
        -IssuerPrivateKey $rootKey `
        -NotBefore $Now.AddDays(-90) `
        -NotAfter $Now.AddDays(-1)
      $root.Dispose()
      $root = $expiredRootCertificate
    } elseif ($NotYetValidRoot) {
      $futureRootCertificate = Set-TestCertificateValidityAndResign `
        -Certificate $root `
        -IssuerPrivateKey $rootKey `
        -NotBefore $Now.AddDays(1) `
        -NotAfter $validUntil
      $root.Dispose()
      $root = $futureRootCertificate
    }

    $fullChain = [System.Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
    [void]$fullChain.Add($publisherWithKey)
    [void]$fullChain.Add($intermediate)
    if ($IncludeRootInPfx) {
      $rootPublic = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($root.RawData)
      [void]$fullChain.Add($rootPublic)
    }
    $publisherOnly = [System.Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
    [void]$publisherOnly.Add($publisherWithKey)
    return [pscustomobject]@{
      CertificateBase64 = [Convert]::ToBase64String(
        $fullChain.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $script:password)
      )
      PublisherOnlyPfxBase64 = [Convert]::ToBase64String(
        $publisherOnly.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $script:password)
      )
      RootCertificateBase64 = [Convert]::ToBase64String(
        $root.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
      )
      RootStartsAt = $root.NotBefore.ToUniversalTime()
      RootExpiresAt = $root.NotAfter.ToUniversalTime()
      PublisherExpiresAt = $publisherWithKey.NotAfter.ToUniversalTime()
      PublisherStartsAt = $publisherWithKey.NotBefore.ToUniversalTime()
      IntermediateStartsAt = $intermediate.NotBefore.ToUniversalTime()
      IntermediateExpiresAt = $intermediate.NotAfter.ToUniversalTime()
      PublisherThumbprint = $publisherWithKey.Thumbprint
      IntermediateThumbprint = $intermediate.Thumbprint
      RootThumbprint = $root.Thumbprint
    }
  } finally {
    foreach ($certificate in @($publisherOnly, $rootPublic, $fullChain, $publisherWithKey, $publisher, $intermediateWithKey, $intermediate, $root)) {
      if ($certificate) {
        $certificate.Dispose()
      }
    }
    $publisherKey.Dispose()
    $intermediateKey.Dispose()
    $rootKey.Dispose()
  }
}

function Invoke-CertificateCheck {
  param(
    [string]$CertificateBase64,
    [string]$Password = $script:password,
    [switch]$AllowExpired,
    [datetime]$NowUtc = $script:testNow,
    [switch]$SkipTrust,
    [string]$TestTrustedRootCertificateBase64
  )

  $effectiveTrustedRoot = $TestTrustedRootCertificateBase64
  $capturedOutput = @()
  $result = $null
  $errorMessage = $null
  try {
    if (-not $SkipTrust -and [string]::IsNullOrWhiteSpace($effectiveTrustedRoot)) {
      $certificateCollectionForTrust = [System.Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
      $certificateCollectionForTrust.Import(
        [Convert]::FromBase64String($CertificateBase64),
        $Password,
        [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
      )
      try {
        $privateKeyCertificatesForTrust = @($certificateCollectionForTrust | Where-Object { $_.HasPrivateKey })
        $certificateForTrust = if ($privateKeyCertificatesForTrust.Count -eq 1) {
          $privateKeyCertificatesForTrust[0]
        } else {
          $certificateCollectionForTrust[0]
        }
        $effectiveTrustedRoot = [Convert]::ToBase64String($certificateForTrust.RawData)
      } finally {
        foreach ($certificate in $certificateCollectionForTrust) {
          $certificate.Dispose()
        }
      }
    }

    $capturedOutput = @(Get-WindowsSigningCertificateInfo `
      -CertificateBase64 $CertificateBase64 `
      -Password $Password `
      -TestOnlyTrustedRootCertificateBase64 $effectiveTrustedRoot `
      -NowUtc $NowUtc `
      -AllowExpired:$AllowExpired 6>&1)
    $successOutput = @($capturedOutput | Where-Object {
      $_ -isnot [System.Management.Automation.InformationRecord]
    })
    Assert-True (
      $successOutput.Count -eq 1 -and $successOutput[0] -is [pscustomobject]
    ) "Certificate preflight must return exactly one result, without collection indexes or extra success output."
    Assert-True (
      $successOutput[0].CertificateBytes -is [byte[]]
    ) "Certificate preflight must retain a byte array, not an enumerated object array."
    $roundTripCertificate = $null
    try {
      # Use the same property access and constructor as the packaging caller.
      $roundTripCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
        $successOutput[0].CertificateBytes,
        $Password,
        [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
      )
      Assert-True $roundTripCertificate.HasPrivateKey "Accepted PFX bytes could not reload their private signing key."
      Assert-True (
        $successOutput[0].Thumbprint -eq $roundTripCertificate.Thumbprint
      ) "Certificate preflight returned the wrong publisher thumbprint."
    } finally {
      if ($roundTripCertificate) {
        $roundTripCertificate.Dispose()
      }
    }
    if ($capturedOutput.Count -gt 0 -and $capturedOutput[-1] -is [pscustomobject]) {
      $result = $capturedOutput[-1]
      $capturedOutput = @($capturedOutput | Select-Object -SkipLast 1)
    }
  } catch {
    $errorMessage = $_.Exception.Message
    $capturedOutput += $_
  }

  return [pscustomobject]@{
    Output = Convert-OutputToText $capturedOutput
    ErrorMessage = $errorMessage
    Result = $result
  }
}

function Assert-NoncriticalEnhancedKeyUsage {
  param([string]$CertificateBase64)

  $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    [Convert]::FromBase64String($CertificateBase64),
    $script:password,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  )
  try {
    $extensions = @($certificate.Extensions | Where-Object { $_.Oid.Value -eq "2.5.29.37" })
    Assert-True ($extensions.Count -eq 1) "The generated certificate did not contain exactly one Enhanced Key Usage extension."
    Assert-True (-not $extensions[0].Critical) "The generated Enhanced Key Usage extension was unexpectedly critical."
  } finally {
    $certificate.Dispose()
  }
}

function Get-TimeZoneValidityResult {
  param(
    [string]$CertificateBase64,
    [string]$Password,
    [datetime]$NowUtc,
    [string]$TimeZoneId,
    [string]$CultureName = "en-US"
  )

  $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    [Convert]::FromBase64String($CertificateBase64),
    $Password,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  )
  $trustedRootBase64 = [Convert]::ToBase64String($certificate.RawData)
  try {
    $processInfo = [System.Diagnostics.ProcessStartInfo]::new([Environment]::ProcessPath)
    $processInfo.UseShellExecute = $false
    $processInfo.RedirectStandardOutput = $true
    $processInfo.RedirectStandardError = $true
    if (-not [string]::IsNullOrWhiteSpace($TimeZoneId)) {
      $processInfo.Environment["TZ"] = $TimeZoneId
    }
    $processInfo.Environment["WINDOWS_SIGNING_TEST_CERTIFICATE"] = $CertificateBase64
    $processInfo.Environment["WINDOWS_SIGNING_TEST_PASSWORD"] = $Password
    $processInfo.Environment["WINDOWS_SIGNING_TEST_NOW"] = $NowUtc.ToString("o")
    $processInfo.Environment["WINDOWS_SIGNING_TEST_ROOT"] = $trustedRootBase64
    $processInfo.Environment["WINDOWS_SIGNING_TEST_SCRIPT"] = "$PSScriptRoot/windows-signing-certificate.ps1"
    $processInfo.Environment["WINDOWS_SIGNING_TEST_CULTURE"] = $CultureName
    if (-not [string]::IsNullOrWhiteSpace($TimeZoneId)) {
      $expectedOffsetMinutes = [TimeZoneInfo]::FindSystemTimeZoneById($TimeZoneId).GetUtcOffset($NowUtc).TotalMinutes
      $processInfo.Environment["WINDOWS_SIGNING_TEST_EXPECTED_OFFSET"] = "$expectedOffsetMinutes"
    } else {
      [void]$processInfo.Environment.Remove("WINDOWS_SIGNING_TEST_EXPECTED_OFFSET")
    }
    $processInfo.ArgumentList.Add("-NoProfile")
    $processInfo.ArgumentList.Add("-NonInteractive")
    $processInfo.ArgumentList.Add("-Command")
    $processInfo.ArgumentList.Add(@'
. $env:WINDOWS_SIGNING_TEST_SCRIPT
[System.Globalization.CultureInfo]::CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo($env:WINDOWS_SIGNING_TEST_CULTURE)
[System.Globalization.CultureInfo]::CurrentUICulture = [System.Globalization.CultureInfo]::GetCultureInfo($env:WINDOWS_SIGNING_TEST_CULTURE)
$now = [datetime]::Parse($env:WINDOWS_SIGNING_TEST_NOW, [cultureinfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)
if ($env:WINDOWS_SIGNING_TEST_EXPECTED_OFFSET -and [TimeZoneInfo]::Local.GetUtcOffset($now).TotalMinutes -ne [double]$env:WINDOWS_SIGNING_TEST_EXPECTED_OFFSET) { exit 4 }
$certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String($env:WINDOWS_SIGNING_TEST_CERTIFICATE), $env:WINDOWS_SIGNING_TEST_PASSWORD, [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)
try {
  $resultOutput = @(Get-WindowsSigningCertificateInfo -CertificateBase64 $env:WINDOWS_SIGNING_TEST_CERTIFICATE -Password $env:WINDOWS_SIGNING_TEST_PASSWORD -TestOnlyTrustedRootCertificateBase64 $env:WINDOWS_SIGNING_TEST_ROOT -NowUtc $now -AllowExpired 6>&1)
  $result = @($resultOutput | Where-Object { $_ -isnot [System.Management.Automation.InformationRecord] })[0]
  $nearExpiryWarning = @($resultOutput | Where-Object { $_ -is [System.Management.Automation.InformationRecord] } | ForEach-Object { "$($_.MessageData)" } | Where-Object { $_ -like "::warning::*" }) | Select-Object -First 1
  if (-not $result.HasCertificate) { exit 6 }
  $notBeforeUtc = $certificate.NotBefore.ToUniversalTime()
  $expiresAtUtc = $certificate.NotAfter.ToUniversalTime()
  $notYetValidNowUtc = $notBeforeUtc.AddSeconds(-1)
  $notYetValidMessage = $null
  try {
    [void](Get-WindowsSigningCertificateInfo -CertificateBase64 $env:WINDOWS_SIGNING_TEST_CERTIFICATE -Password $env:WINDOWS_SIGNING_TEST_PASSWORD -TestOnlyTrustedRootCertificateBase64 $env:WINDOWS_SIGNING_TEST_ROOT -NowUtc $notYetValidNowUtc)
  } catch {
    $notYetValidMessage = $_.Exception.Message
  }
  $expiryMessage = $null
  try {
    [void](Get-WindowsSigningCertificateInfo -CertificateBase64 $env:WINDOWS_SIGNING_TEST_CERTIFICATE -Password $env:WINDOWS_SIGNING_TEST_PASSWORD -TestOnlyTrustedRootCertificateBase64 $env:WINDOWS_SIGNING_TEST_ROOT -NowUtc $expiresAtUtc)
  } catch {
    $expiryMessage = $_.Exception.Message
  }
  if (-not $notYetValidMessage -or -not $expiryMessage) { exit 7 }
  [pscustomobject]@{
    IsExpired = $result.IsExpired
    NowUtcTicks = $now.ToUniversalTime().Ticks
    NotYetValidNowUtcTicks = $notYetValidNowUtc.ToUniversalTime().Ticks
    ExpiryNowUtcTicks = $expiresAtUtc.ToUniversalTime().Ticks
    NotBeforeUtcTicks = $notBeforeUtc.Ticks
    ExpiresAtUtcTicks = $expiresAtUtc.Ticks
    ResultExpiresAtUtcTicks = $result.ExpiresAt.ToUniversalTime().Ticks
    LocalOffsetMinutes = [TimeZoneInfo]::Local.GetUtcOffset($now).TotalMinutes
    CultureName = [System.Globalization.CultureInfo]::CurrentCulture.Name
    CalendarType = [System.Globalization.CultureInfo]::CurrentCulture.DateTimeFormat.Calendar.GetType().Name
    NotYetValidMessage = $notYetValidMessage
    ExpiryMessage = $expiryMessage
    NearExpiryWarning = "$nearExpiryWarning"
  } | ConvertTo-Json -Compress
} finally {
  $certificate.Dispose()
}
'@)

    $process = [System.Diagnostics.Process]::Start($processInfo)
    try {
      $stdoutTask = $process.StandardOutput.ReadToEndAsync()
      $stderrTask = $process.StandardError.ReadToEndAsync()
      if (-not $process.WaitForExit(60000)) {
        $process.Kill($true)
        throw "The certificate time-zone boundary test exceeded its 60-second limit."
      }
      $stdout = $stdoutTask.GetAwaiter().GetResult()
      $stderr = $stderrTask.GetAwaiter().GetResult()
      $exitCode = $process.ExitCode
    } finally {
      $process.Dispose()
    }
    Assert-NoSecretOutput -Output "$stdout`n$stderr" -CertificateBase64 $CertificateBase64 -Password $Password
    Assert-True ($exitCode -eq 0) "Certificate validity could not be checked in the $TimeZoneId process time zone. $stderr"
    return ($stdout | ConvertFrom-Json)
  } finally {
    $certificate.Dispose()
  }
}

function Assert-TimeZoneValidityConsistency {
  param(
    [string]$CertificateBase64,
    [string]$Password,
    [datetime]$NowUtc,
    [bool]$ExpectedExpired,
    [string]$Label
  )

  $utcResult = Get-TimeZoneValidityResult `
    -CertificateBase64 $CertificateBase64 `
    -Password $Password `
    -NowUtc $NowUtc `
    -TimeZoneId "UTC"
  $nonUtcResult = Get-TimeZoneValidityResult `
    -CertificateBase64 $CertificateBase64 `
    -Password $Password `
    -NowUtc $NowUtc `
    -TimeZoneId "America/Los_Angeles"

  Assert-True ($utcResult.LocalOffsetMinutes -eq 0) "$Label did not run in the UTC process time zone."
  $expectedNonUtcOffsetMinutes = [TimeZoneInfo]::FindSystemTimeZoneById("America/Los_Angeles").GetUtcOffset($NowUtc).TotalMinutes
  Assert-True (
    $nonUtcResult.LocalOffsetMinutes -eq $expectedNonUtcOffsetMinutes
  ) "$Label did not run with the expected America/Los_Angeles daylight-saving offset."
  Assert-True (
    $utcResult.IsExpired -eq $ExpectedExpired -and $nonUtcResult.IsExpired -eq $ExpectedExpired
  ) "$Label certificate validity changed between UTC and non-UTC process time zones."
  Assert-True (
    [long]$utcResult.NowUtcTicks -eq [long]$nonUtcResult.NowUtcTicks -and
      [long]$utcResult.NowUtcTicks -eq $NowUtc.ToUniversalTime().Ticks
  ) "$Label injected time did not resolve to the same UTC instant in both process time zones."
  Assert-True (
    [long]$utcResult.NotBeforeUtcTicks -eq [long]$nonUtcResult.NotBeforeUtcTicks
  ) "$Label certificate start time changed as a UTC instant between process time zones."
  Assert-True (
    [long]$utcResult.ExpiresAtUtcTicks -eq [long]$nonUtcResult.ExpiresAtUtcTicks -and
      [long]$utcResult.ResultExpiresAtUtcTicks -eq [long]$nonUtcResult.ResultExpiresAtUtcTicks -and
      [long]$utcResult.ResultExpiresAtUtcTicks -eq [long]$utcResult.ExpiresAtUtcTicks
  ) "$Label certificate expiry changed as a UTC instant between process time zones."
  Assert-True (
    [long]$utcResult.NotYetValidNowUtcTicks -eq [long]$nonUtcResult.NotYetValidNowUtcTicks -and
      [long]$utcResult.NotYetValidNowUtcTicks -eq ([long]$utcResult.NotBeforeUtcTicks - [timespan]::FromSeconds(1).Ticks)
  ) "$Label not-yet-valid injected time did not remain one second before the UTC certificate start."
  Assert-True (
    [long]$utcResult.ExpiryNowUtcTicks -eq [long]$nonUtcResult.ExpiryNowUtcTicks -and
      [long]$utcResult.ExpiryNowUtcTicks -eq [long]$utcResult.ExpiresAtUtcTicks
  ) "$Label expiry injected time did not match the UTC certificate expiry."
  $expectedNotYetValidMessage = "The Windows signing certificate is not valid before $([datetime]::new([long]$utcResult.NotBeforeUtcTicks, [DateTimeKind]::Utc).ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)) UTC. Use a certificate that is currently valid before packaging."
  $expectedExpiryMessage = "The Windows signing certificate expired on $([datetime]::new([long]$utcResult.ExpiresAtUtcTicks, [DateTimeKind]::Utc).ToString('yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)) UTC. Renew it before packaging."
  Assert-True (
    $utcResult.NotYetValidMessage -ceq $expectedNotYetValidMessage -and
      $nonUtcResult.NotYetValidMessage -ceq $expectedNotYetValidMessage
  ) "$Label not-yet-valid message did not report the certificate start as a UTC date and time in both process time zones."
  Assert-True (
    $utcResult.ExpiryMessage -ceq $expectedExpiryMessage -and
      $nonUtcResult.ExpiryMessage -ceq $expectedExpiryMessage
  ) "$Label expiry message did not report the certificate expiry as a UTC date in both process time zones."
}

function Assert-CultureValidityConsistency {
  param(
    [string]$CertificateBase64,
    [string]$Password,
    [datetime]$NowUtc,
    [string[]]$CultureNames
  )

  $results = @(
    foreach ($cultureName in $CultureNames) {
      Get-TimeZoneValidityResult `
        -CertificateBase64 $CertificateBase64 `
        -Password $Password `
        -NowUtc $NowUtc `
        -TimeZoneId "" `
        -CultureName $cultureName
    }
  )
  $reference = $results[0]
  $expectedNotYetValidMessage = "The Windows signing certificate is not valid before $([datetime]::new([long]$reference.NotBeforeUtcTicks, [DateTimeKind]::Utc).ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)) UTC. Use a certificate that is currently valid before packaging."
  $expectedExpiryMessage = "The Windows signing certificate expired on $([datetime]::new([long]$reference.ExpiresAtUtcTicks, [DateTimeKind]::Utc).ToString('yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)) UTC. Renew it before packaging."
  $expectedNearExpiryWarning = "::warning::The Windows signing certificate expires on $([datetime]::new([long]$reference.ExpiresAtUtcTicks, [DateTimeKind]::Utc).ToString('yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)) UTC. Renew it before the next release."

  foreach ($result in $results) {
    Assert-True (
      [long]$result.NotBeforeUtcTicks -eq [long]$reference.NotBeforeUtcTicks -and
      [long]$result.ExpiresAtUtcTicks -eq [long]$reference.ExpiresAtUtcTicks -and
      [long]$result.ResultExpiresAtUtcTicks -eq [long]$reference.ExpiresAtUtcTicks
    ) "Certificate validity ticks changed under culture '$($result.CultureName)'."
    Assert-True (
      $result.NotYetValidMessage -ceq $expectedNotYetValidMessage
    ) "The not-yet-valid message changed under culture '$($result.CultureName)': '$($result.NotYetValidMessage)' (expected '$expectedNotYetValidMessage')."
    Assert-True (
      $result.ExpiryMessage -ceq $expectedExpiryMessage
    ) "The expiry message changed under culture '$($result.CultureName)' or did not use certificate UTC ticks."
    Assert-True (
      $result.NearExpiryWarning -ceq $expectedNearExpiryWarning
    ) "The near-expiry warning changed under culture '$($result.CultureName)' or did not use certificate UTC ticks."
  }
  Assert-True (
    @($results | Where-Object { $_.CultureName -eq "th-TH" -and $_.CalendarType -eq "ThaiBuddhistCalendar" }).Count -eq 1 -and
    @($results | Where-Object { $_.CultureName -eq "fa-IR" -and $_.CalendarType -eq "PersianCalendar" }).Count -eq 1
  ) "The culture tests did not exercise non-Gregorian calendars."
}

$publicOnlyBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -PublicOnly
$publicOnly = Invoke-CertificateCheck -CertificateBase64 $publicOnlyBase64
Assert-True ($publicOnly.ErrorMessage -match "does not contain its private signing key") "A certificate without a private signing key was not rejected with a safe error."
Assert-NoSecretOutput -Output "$($publicOnly.Output)`n$($publicOnly.ErrorMessage)" -CertificateBase64 $publicOnlyBase64 -Password $password

$wrongPurposeBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EnhancedKeyUsageOid "1.3.6.1.5.5.7.3.1"
$wrongPurpose = Invoke-CertificateCheck -CertificateBase64 $wrongPurposeBase64
Assert-True ($wrongPurpose.ErrorMessage -match "not approved for code signing.*Enhanced Key Usage includes Code Signing") "A certificate restricted to a different purpose was not rejected with an actionable error."
Assert-NoSecretOutput -Output "$($wrongPurpose.Output)`n$($wrongPurpose.ErrorMessage)" -CertificateBase64 $wrongPurposeBase64 -Password $password
$scheduledWrongPurposeOutput = Invoke-ScheduledCertificateWorkflowCheck `
  -CertificateBase64 $wrongPurposeBase64 `
  -Password $password `
  -ExpectedFailureReason "invalid-signing-purpose"
Assert-NoSecretOutput `
  -Output $scheduledWrongPurposeOutput `
  -CertificateBase64 $wrongPurposeBase64 `
  -Password $password
Assert-ScheduledFailureAlert `
  -ScheduledOutput $scheduledWrongPurposeOutput `
  -CertificateBase64 $wrongPurposeBase64 `
  -Password $password `
  -ExpectedFailureReason "invalid-signing-purpose" `
  -ExpectedGuidancePattern "Enhanced Key Usage includes Code Signing" `
  -RunId "scheduled-wrong-purpose-123"

$noncriticalWrongPurposeBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EnhancedKeyUsageOids @("1.3.6.1.5.5.7.3.1") `
  -NoncriticalEnhancedKeyUsage
Assert-NoncriticalEnhancedKeyUsage -CertificateBase64 $noncriticalWrongPurposeBase64
$noncriticalWrongPurpose = Invoke-CertificateCheck -CertificateBase64 $noncriticalWrongPurposeBase64
Assert-True (
  $noncriticalWrongPurpose.ErrorMessage -match "not approved for code signing.*Enhanced Key Usage includes Code Signing"
) "A noncritical EKU restricted to a different purpose was not rejected with an actionable error."
Assert-NoSecretOutput `
  -Output "$($noncriticalWrongPurpose.Output)`n$($noncriticalWrongPurpose.ErrorMessage)" `
  -CertificateBase64 $noncriticalWrongPurposeBase64 `
  -Password $password
$scheduledNoncriticalWrongPurposeOutput = Invoke-ScheduledCertificateWorkflowCheck `
  -CertificateBase64 $noncriticalWrongPurposeBase64 `
  -Password $password `
  -ExpectedFailureReason "invalid-signing-purpose"
Assert-NoSecretOutput `
  -Output $scheduledNoncriticalWrongPurposeOutput `
  -CertificateBase64 $noncriticalWrongPurposeBase64 `
  -Password $password
Assert-ScheduledFailureAlert `
  -ScheduledOutput $scheduledNoncriticalWrongPurposeOutput `
  -CertificateBase64 $noncriticalWrongPurposeBase64 `
  -Password $password `
  -ExpectedFailureReason "invalid-signing-purpose" `
  -ExpectedGuidancePattern "Enhanced Key Usage includes Code Signing" `
  -RunId "scheduled-noncritical-wrong-purpose-456"

$codeSigningBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EnhancedKeyUsageOid "1.3.6.1.5.5.7.3.3"
$codeSigning = Invoke-CertificateCheck -CertificateBase64 $codeSigningBase64
Assert-True (-not $codeSigning.ErrorMessage) "A certificate explicitly approved for code signing was rejected."
Assert-True ($codeSigning.Result.HasCertificate) "The approved code-signing certificate was not accepted."
Assert-NoSecretOutput -Output $codeSigning.Output -CertificateBase64 $codeSigningBase64 -Password $password

$noncriticalCodeSigningBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EnhancedKeyUsageOids @("1.3.6.1.5.5.7.3.3") `
  -NoncriticalEnhancedKeyUsage
Assert-NoncriticalEnhancedKeyUsage -CertificateBase64 $noncriticalCodeSigningBase64
$noncriticalCodeSigning = Invoke-CertificateCheck -CertificateBase64 $noncriticalCodeSigningBase64
Assert-True (-not $noncriticalCodeSigning.ErrorMessage) "A noncritical EKU explicitly approved for code signing was rejected."
Assert-True ($noncriticalCodeSigning.Result.HasCertificate) "The noncritical code-signing certificate was not accepted."
Assert-NoSecretOutput `
  -Output $noncriticalCodeSigning.Output `
  -CertificateBase64 $noncriticalCodeSigningBase64 `
  -Password $password

$mixedPurposeBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EnhancedKeyUsageOids @("1.3.6.1.5.5.7.3.2", "1.3.6.1.5.5.7.3.3")
$mixedPurpose = Invoke-CertificateCheck -CertificateBase64 $mixedPurposeBase64
Assert-True (-not $mixedPurpose.ErrorMessage) "A certificate approved for code signing and another purpose was rejected."
Assert-True ($mixedPurpose.Result.HasCertificate) "The mixed-purpose code-signing certificate was not accepted."
Assert-NoSecretOutput -Output $mixedPurpose.Output -CertificateBase64 $mixedPurposeBase64 -Password $password

$digitalSignatureBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EnhancedKeyUsageOids @("1.3.6.1.5.5.7.3.3") `
  -AddKeyUsageExtension `
  -KeyUsageFlags ([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature)
$digitalSignature = Invoke-CertificateCheck -CertificateBase64 $digitalSignatureBase64
Assert-True (-not $digitalSignature.ErrorMessage) "A code-signing certificate with Digital Signature key usage was rejected."
Assert-True ($digitalSignature.Result.HasCertificate) "The certificate with Digital Signature key usage was not accepted."
Assert-NoSecretOutput -Output $digitalSignature.Output -CertificateBase64 $digitalSignatureBase64 -Password $password

$noDigitalSignatureBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EnhancedKeyUsageOids @("1.3.6.1.5.5.7.3.3") `
  -AddKeyUsageExtension `
  -KeyUsageFlags ([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyEncipherment)
$noDigitalSignature = Invoke-CertificateCheck -CertificateBase64 $noDigitalSignatureBase64
Assert-True (
  $noDigitalSignature.ErrorMessage -match "does not allow digital signatures.*Key Usage includes Digital Signature"
) "A code-signing certificate without Digital Signature key usage was not rejected with an actionable error."
Assert-NoSecretOutput -Output "$($noDigitalSignature.Output)`n$($noDigitalSignature.ErrorMessage)" -CertificateBase64 $noDigitalSignatureBase64 -Password $password

$malformedEkuBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -MalformedEnhancedKeyUsage
$malformedEku = Invoke-CertificateCheck -CertificateBase64 $malformedEkuBase64
Assert-True (
  $malformedEku.ErrorMessage -ceq "The Windows signing certificate has a malformed Enhanced Key Usage extension. Reissue it with Code Signing (1.3.6.1.5.5.7.3.3) included."
) "A malformed Enhanced Key Usage extension was not rejected with safe remediation guidance."
Assert-True (-not $malformedEku.Result) "A malformed Enhanced Key Usage extension returned certificate data for packaging."
Assert-NoSecretOutput -Output "$($malformedEku.Output)`n$($malformedEku.ErrorMessage)" -CertificateBase64 $malformedEkuBase64 -Password $password
$scheduledMalformedEkuOutput = Invoke-ScheduledCertificateWorkflowCheck `
  -CertificateBase64 $malformedEkuBase64 `
  -Password $password `
  -ExpectedFailureReason ""
Assert-ScheduledFailureAlert `
  -ScheduledOutput $scheduledMalformedEkuOutput `
  -CertificateBase64 $malformedEkuBase64 `
  -Password $password `
  -ExpectedFailureReason "" `
  -ExpectedGuidancePattern "could not read or validate the configured signing credentials" `
  -RunId "scheduled-malformed-extension-789"

$duplicateEkuBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EnhancedKeyUsageOids @("1.3.6.1.5.5.7.3.3") `
  -DuplicateEnhancedKeyUsage
$duplicateEku = Invoke-CertificateCheck -CertificateBase64 $duplicateEkuBase64
Assert-True (
  $duplicateEku.ErrorMessage -ceq "The Windows signing certificate contains duplicate Enhanced Key Usage extensions. Reissue it with one valid Code Signing purpose."
) "Duplicate Enhanced Key Usage extensions were not rejected with safe reissue guidance."
Assert-True (-not $duplicateEku.Result) "A certificate with duplicate Enhanced Key Usage extensions returned data for packaging."
Assert-NoSecretOutput `
  -Output "$($duplicateEku.Output)`n$($duplicateEku.ErrorMessage)" `
  -CertificateBase64 $duplicateEkuBase64 `
  -Password $password

$trailingEkuBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -TrailingEnhancedKeyUsageData
$trailingEku = Invoke-CertificateCheck -CertificateBase64 $trailingEkuBase64
Assert-True (
  $trailingEku.ErrorMessage -ceq "The Windows signing certificate has a malformed Enhanced Key Usage extension. Reissue it with Code Signing (1.3.6.1.5.5.7.3.3) included."
) "Trailing data after the Enhanced Key Usage sequence was not rejected with safe reissue guidance."
Assert-True (-not $trailingEku.Result) "An Enhanced Key Usage extension with trailing data returned certificate data for packaging."
Assert-NoSecretOutput `
  -Output "$($trailingEku.Output)`n$($trailingEku.ErrorMessage)" `
  -CertificateBase64 $trailingEkuBase64 `
  -Password $password

$emptyEkuBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EmptyEnhancedKeyUsage
$emptyEku = Invoke-CertificateCheck -CertificateBase64 $emptyEkuBase64
Assert-True (
  $emptyEku.ErrorMessage -ceq "The Windows signing certificate has a malformed Enhanced Key Usage extension. Reissue it with Code Signing (1.3.6.1.5.5.7.3.3) included."
) "An empty Enhanced Key Usage sequence was not rejected with safe, actionable guidance."
Assert-True (-not $emptyEku.Result) "An empty Enhanced Key Usage sequence returned certificate data for packaging."
Assert-NoSecretOutput `
  -Output "$($emptyEku.Output)`n$($emptyEku.ErrorMessage)" `
  -CertificateBase64 $emptyEkuBase64 `
  -Password $password

$malformedKeyUsageBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -MalformedKeyUsage
$malformedKeyUsage = Invoke-CertificateCheck -CertificateBase64 $malformedKeyUsageBase64
Assert-True (
  $malformedKeyUsage.ErrorMessage -match "malformed Key Usage extension.*Digital Signature"
) "A malformed Key Usage extension was not rejected with safe remediation guidance."
Assert-NoSecretOutput -Output "$($malformedKeyUsage.Output)`n$($malformedKeyUsage.ErrorMessage)" -CertificateBase64 $malformedKeyUsageBase64 -Password $password

$caCertificateBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -EnhancedKeyUsageOids @("1.3.6.1.5.5.7.3.3") `
  -CertificateAuthority
$caCertificate = Invoke-CertificateCheck -CertificateBase64 $caCertificateBase64
Assert-True (
  $caCertificate.ErrorMessage -match "certificate authority.*end-entity publisher certificate"
) "A certificate authority with Code Signing purpose was not rejected as a publisher certificate."
Assert-True (-not $caCertificate.Result) "A certificate authority returned certificate data for packaging."
Assert-NoSecretOutput -Output "$($caCertificate.Output)`n$($caCertificate.ErrorMessage)" -CertificateBase64 $caCertificateBase64 -Password $password

$malformedBasicConstraintsBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -MalformedBasicConstraints
$malformedBasicConstraints = Invoke-CertificateCheck -CertificateBase64 $malformedBasicConstraintsBase64
Assert-True (
  $malformedBasicConstraints.ErrorMessage -ceq "The Windows signing certificate has a malformed Basic Constraints extension. Reissue it as a valid end-entity publisher certificate."
) "A malformed Basic Constraints extension was not rejected with safe remediation guidance. Error: $($malformedBasicConstraints.ErrorMessage)"
Assert-True (-not $malformedBasicConstraints.Result) "A certificate with malformed Basic Constraints returned certificate data for packaging."
Assert-NoSecretOutput `
  -Output "$($malformedBasicConstraints.Output)`n$($malformedBasicConstraints.ErrorMessage)" `
  -CertificateBase64 $malformedBasicConstraintsBase64 `
  -Password $password

$duplicateBasicConstraintsBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -DuplicateBasicConstraints
$duplicateBasicConstraints = Invoke-CertificateCheck -CertificateBase64 $duplicateBasicConstraintsBase64
Assert-True (
  $duplicateBasicConstraints.ErrorMessage -ceq "The Windows signing certificate contains duplicate Basic Constraints extensions. Reissue it with one valid end-entity certificate extension set."
) "Duplicate Basic Constraints extensions were not rejected with safe remediation guidance."
Assert-True (-not $duplicateBasicConstraints.Result) "A certificate with duplicate Basic Constraints returned certificate data for packaging."
Assert-NoSecretOutput `
  -Output "$($duplicateBasicConstraints.Output)`n$($duplicateBasicConstraints.ErrorMessage)" `
  -CertificateBase64 $duplicateBasicConstraintsBase64 `
  -Password $password

$controlledChain = New-TestCertificateChain -Now $testNow
$validChain = Invoke-CertificateCheck `
  -CertificateBase64 $controlledChain.CertificateBase64 `
  -TestTrustedRootCertificateBase64 $controlledChain.RootCertificateBase64
Assert-True (-not $validChain.ErrorMessage) "A publisher certificate with a complete chain to the controlled trusted root was rejected."
Assert-True $validChain.Result.HasCertificate "The valid controlled publisher chain was not accepted for signing."
Assert-True (
  $validChain.Result.Thumbprint -eq $controlledChain.PublisherThumbprint
) "The end-entity publisher was not retained as the signing identity when its CA issuer was included in the PFX."
Assert-True (
  $validChain.Result.Thumbprint -ne $controlledChain.IntermediateThumbprint
) "The CA issuer was incorrectly selected as the signing identity."
Assert-NoSecretOutput `
  -Output $validChain.Output `
  -CertificateBase64 $controlledChain.CertificateBase64 `
  -Password $password

$scheduledUntrustedChain = New-TestCertificateChain -Now ([datetime]::UtcNow)
$scheduledTrustedChain = Invoke-CertificateCheck `
  -CertificateBase64 $scheduledUntrustedChain.CertificateBase64 `
  -TestTrustedRootCertificateBase64 $scheduledUntrustedChain.RootCertificateBase64 `
  -NowUtc ([datetime]::UtcNow)
Assert-True (
  -not $scheduledTrustedChain.ErrorMessage -and
  $scheduledTrustedChain.Result.HasCertificate
) "The scheduled untrusted-chain fixture was not a valid publisher PFX when its generated root was trusted."
$scheduledUntrustedOutput = Invoke-ScheduledCertificateWorkflowCheck `
  -CertificateBase64 $scheduledUntrustedChain.CertificateBase64 `
  -Password $password `
  -ExpectedFailureReason "untrusted-certificate-chain"
Assert-NoSecretOutput `
  -Output $scheduledUntrustedOutput `
  -CertificateBase64 $scheduledUntrustedChain.CertificateBase64 `
  -Password $password

$expiredIntermediateChain = New-TestCertificateChain -Now $testNow -ExpiredIntermediate
Assert-True (
  $expiredIntermediateChain.PublisherStartsAt -lt $testNow -and
  $expiredIntermediateChain.PublisherExpiresAt -gt $testNow -and
  $expiredIntermediateChain.IntermediateExpiresAt -lt $testNow
) "The expired-intermediate fixture did not contain a currently valid publisher and an expired issuer."
$expiredIntermediate = Invoke-CertificateCheck `
  -CertificateBase64 $expiredIntermediateChain.CertificateBase64 `
  -TestTrustedRootCertificateBase64 $expiredIntermediateChain.RootCertificateBase64 `
  -AllowExpired
Assert-True (
  $expiredIntermediate.ErrorMessage -match "certificate chain is not trusted"
) "An expired intermediate was accepted during expired-publisher inspection."
Assert-True (-not $expiredIntermediate.Result) "An expired-intermediate chain returned certificate data for packaging."
Assert-NoSecretOutput `
  -Output "$($expiredIntermediate.Output)`n$($expiredIntermediate.ErrorMessage)" `
  -CertificateBase64 $expiredIntermediateChain.CertificateBase64 `
  -Password $password

$expiredRootChain = New-TestCertificateChain -Now $testNow -ExpiredRoot
Assert-True (
  $expiredRootChain.PublisherStartsAt -lt $testNow -and
  $expiredRootChain.PublisherExpiresAt -gt $testNow -and
  $expiredRootChain.IntermediateStartsAt -lt $testNow -and
  $expiredRootChain.IntermediateExpiresAt -gt $testNow -and
  $expiredRootChain.RootExpiresAt -lt $testNow
) "The expired-root fixture did not contain a currently valid publisher and intermediate with an expired trusted root."
$expiredRoot = Invoke-CertificateCheck `
  -CertificateBase64 $expiredRootChain.CertificateBase64 `
  -TestTrustedRootCertificateBase64 $expiredRootChain.RootCertificateBase64 `
  -NowUtc $testNow `
  -AllowExpired
Assert-True (
  $expiredRoot.ErrorMessage -match "certificate chain is not trusted"
) "An expired trusted root was accepted during expired-publisher inspection."
Assert-True (-not $expiredRoot.Result) "A chain with an expired trusted root returned certificate data for packaging."
Assert-NoSecretOutput `
  -Output "$($expiredRoot.Output)`n$($expiredRoot.ErrorMessage)" `
  -CertificateBase64 $expiredRootChain.CertificateBase64 `
  -Password $password

$notYetValidRootChain = New-TestCertificateChain -Now $testNow -NotYetValidRoot
Assert-True (
  $notYetValidRootChain.PublisherStartsAt -lt $testNow -and
  $notYetValidRootChain.PublisherExpiresAt -gt $testNow -and
  $notYetValidRootChain.IntermediateStartsAt -lt $testNow -and
  $notYetValidRootChain.IntermediateExpiresAt -gt $testNow -and
  $notYetValidRootChain.RootStartsAt -gt $testNow -and
  $notYetValidRootChain.RootExpiresAt -gt $testNow
) "The future-root fixture did not contain a currently valid publisher and intermediate with a not-yet-valid trusted root."
$notYetValidRoot = Invoke-CertificateCheck `
  -CertificateBase64 $notYetValidRootChain.CertificateBase64 `
  -TestTrustedRootCertificateBase64 $notYetValidRootChain.RootCertificateBase64 `
  -NowUtc $testNow `
  -AllowExpired
Assert-True (
  $notYetValidRoot.ErrorMessage -match "certificate chain is not trusted"
) "A not-yet-valid trusted root was accepted during the scheduled certificate check."
Assert-True (-not $notYetValidRoot.Result) "A chain with a not-yet-valid trusted root returned certificate data for packaging."
Assert-True (
  (Get-WindowsSigningFailureReason -ErrorMessage $notYetValidRoot.ErrorMessage) -ceq "untrusted-certificate-chain"
) "A not-yet-valid trusted root did not map to the scheduled untrusted-chain failure reason."
Assert-NoSecretOutput `
  -Output "$($notYetValidRoot.Output)`n$($notYetValidRoot.ErrorMessage)" `
  -CertificateBase64 $notYetValidRootChain.CertificateBase64 `
  -Password $password

$notYetValidIntermediateChain = New-TestCertificateChain -Now $testNow -NotYetValidIntermediate
Assert-True (
  $notYetValidIntermediateChain.PublisherStartsAt -lt $testNow -and
  $notYetValidIntermediateChain.PublisherExpiresAt -gt $testNow -and
  $notYetValidIntermediateChain.IntermediateStartsAt -gt $testNow
) "The not-yet-valid intermediate fixture did not contain a currently valid publisher and a future-dated issuer."
$notYetValidIntermediate = Invoke-CertificateCheck `
  -CertificateBase64 $notYetValidIntermediateChain.CertificateBase64 `
  -TestTrustedRootCertificateBase64 $notYetValidIntermediateChain.RootCertificateBase64 `
  -AllowExpired
Assert-True (
  $notYetValidIntermediate.ErrorMessage -match "certificate chain is not trusted"
) "A not-yet-valid intermediate was accepted during the scheduled certificate check."
Assert-True (-not $notYetValidIntermediate.Result) "A chain with a not-yet-valid intermediate returned certificate data for packaging."
Assert-NoSecretOutput `
  -Output "$($notYetValidIntermediate.Output)`n$($notYetValidIntermediate.ErrorMessage)" `
  -CertificateBase64 $notYetValidIntermediateChain.CertificateBase64 `
  -Password $password

$missingIntermediate = Invoke-CertificateCheck `
  -CertificateBase64 $controlledChain.PublisherOnlyPfxBase64 `
  -TestTrustedRootCertificateBase64 $controlledChain.RootCertificateBase64
Assert-True (
  $missingIntermediate.ErrorMessage -match "certificate chain is not trusted.*include its intermediate certificates"
) "A publisher certificate with its intermediate missing from the PFX was not rejected with actionable chain guidance."
Assert-True (-not $missingIntermediate.Result) "A publisher certificate with an incomplete chain returned data for packaging."
Assert-NoSecretOutput `
  -Output "$($missingIntermediate.Output)`n$($missingIntermediate.ErrorMessage)" `
  -CertificateBase64 $controlledChain.PublisherOnlyPfxBase64 `
  -Password $password

$missingIntermediatePfxCertificates = [System.Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
try {
  $missingIntermediatePfxCertificates.Import(
    [Convert]::FromBase64String($scheduledUntrustedChain.PublisherOnlyPfxBase64),
    $password,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  )
  Assert-True (
    $missingIntermediatePfxCertificates.Count -eq 1 -and
    $missingIntermediatePfxCertificates[0].Thumbprint -eq $scheduledUntrustedChain.PublisherThumbprint -and
    $missingIntermediatePfxCertificates[0].HasPrivateKey
  ) "The scheduled missing-intermediate PFX must contain only the valid publisher and its private key."
} finally {
  foreach ($certificate in $missingIntermediatePfxCertificates) {
    $certificate.Dispose()
  }
}
$scheduledMissingIntermediateOutput = Invoke-ScheduledCertificateWorkflowCheck `
  -CertificateBase64 $scheduledUntrustedChain.PublisherOnlyPfxBase64 `
  -Password $password `
  -ExpectedFailureReason "untrusted-certificate-chain"
Assert-NoSecretOutput `
  -Output $scheduledMissingIntermediateOutput `
  -CertificateBase64 $scheduledUntrustedChain.PublisherOnlyPfxBase64 `
  -Password $password
Assert-ScheduledFailureAlert `
  -ScheduledOutput $scheduledMissingIntermediateOutput `
  -CertificateBase64 $scheduledUntrustedChain.PublisherOnlyPfxBase64 `
  -Password $password `
  -ExpectedFailureReason "untrusted-certificate-chain" `
  -ExpectedGuidancePattern "include every required intermediate certificate in the PFX" `
  -RunId "scheduled-missing-intermediate-456"

$wrongTrustRoot = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -PublicOnly
$untrusted = Invoke-CertificateCheck `
  -CertificateBase64 $controlledChain.CertificateBase64 `
  -TestTrustedRootCertificateBase64 $wrongTrustRoot
Assert-True (
  $untrusted.ErrorMessage -match "certificate chain is not trusted.*trusted code-signing authority"
) "An untrusted certificate chain was not rejected with actionable guidance."
Assert-True (-not $untrusted.Result) "An untrusted publisher chain returned certificate data for packaging."
Assert-NoSecretOutput `
  -Output "$($untrusted.Output)`n$($untrusted.ErrorMessage)" `
  -CertificateBase64 $controlledChain.CertificateBase64 `
  -Password $password

$otherControlledChain = New-TestCertificateChain -Now $testNow
$bundledRootChain = New-TestCertificateChain -Now $testNow -IncludeRootInPfx
$bundledChainCertificates = [System.Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
try {
  $bundledChainCertificates.Import(
    [Convert]::FromBase64String($bundledRootChain.CertificateBase64),
    $password,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  )
  $bundledChainThumbprints = @($bundledChainCertificates | ForEach-Object { $_.Thumbprint })
  Assert-True ($bundledChainCertificates.Count -eq 3) "The bundled-root PFX did not contain exactly its publisher, intermediate, and generated root."
  Assert-True (
    $bundledChainThumbprints -contains $bundledRootChain.PublisherThumbprint -and
    $bundledChainThumbprints -contains $bundledRootChain.IntermediateThumbprint -and
    $bundledChainThumbprints -contains $bundledRootChain.RootThumbprint
  ) "The bundled-root PFX did not contain all three certificates from its controlled chain."
} finally {
  foreach ($certificate in $bundledChainCertificates) {
    $certificate.Dispose()
  }
}
$bundledRootUntrusted = Invoke-CertificateCheck `
  -CertificateBase64 $bundledRootChain.CertificateBase64 `
  -TestTrustedRootCertificateBase64 $otherControlledChain.RootCertificateBase64
Assert-True (
  $bundledRootUntrusted.ErrorMessage -match "certificate chain is not trusted"
) "A root bundled in the PFX was trusted even though a different controlled root was configured."
Assert-True (-not $bundledRootUntrusted.Result) "A PFX with an unconfigured bundled root returned certificate data for packaging."
Assert-NoSecretOutput `
  -Output "$($bundledRootUntrusted.Output)`n$($bundledRootUntrusted.ErrorMessage)" `
  -CertificateBase64 $bundledRootChain.CertificateBase64 `
  -Password $password

$expiredBase64 = New-TestCertificateBase64 -NotAfter $testNow.AddDays(-1) -Now $testNow
if ($env:OS -ne "Windows_NT") {
  Assert-TimeZoneValidityConsistency `
    -CertificateBase64 $expiredBase64 `
    -Password $password `
    -NowUtc $testNow `
    -ExpectedExpired $true `
    -Label "Expired"
}
$expired = Invoke-CertificateCheck -CertificateBase64 $expiredBase64
Assert-True ($expired.ErrorMessage -match "expired on 2035-01-14 UTC") "An expired certificate was not rejected with its expiration date."
Assert-NoSecretOutput -Output "$($expired.Output)`n$($expired.ErrorMessage)" -CertificateBase64 $expiredBase64 -Password $password
$expiredForScheduledCheck = Invoke-CertificateCheck -CertificateBase64 $expiredBase64 -AllowExpired
Assert-True (-not $expiredForScheduledCheck.ErrorMessage) "The scheduled validity check could not inspect an expired certificate."
Assert-True ($expiredForScheduledCheck.Result.IsExpired) "An expired certificate was not marked expired for the scheduled check."
Assert-True (-not $expiredForScheduledCheck.Result.RenewalNeeded) "An expired certificate was also marked as a pre-expiry renewal reminder."
Assert-True (
  $expiredForScheduledCheck.Result.ExpiresAt.ToUniversalTime().ToString("yyyy-MM-dd") -eq "2035-01-14"
) "The scheduled check did not return the expired certificate date."
Assert-NoSecretOutput -Output $expiredForScheduledCheck.Output -CertificateBase64 $expiredBase64 -Password $password

$expiresAtBoundaryBase64 = New-TestCertificateBase64 -NotAfter $testNow -Now $testNow
$expiresAtBoundary = Invoke-CertificateCheck -CertificateBase64 $expiresAtBoundaryBase64
Assert-True (
  $expiresAtBoundary.ErrorMessage -match "expired on 2035-01-15 UTC"
) "A certificate expiring exactly at the injected UTC time was accepted for packaging."
Assert-NoSecretOutput `
  -Output "$($expiresAtBoundary.Output)`n$($expiresAtBoundary.ErrorMessage)" `
  -CertificateBase64 $expiresAtBoundaryBase64 `
  -Password $password
$expiresAtBoundaryForScheduledCheck = Invoke-CertificateCheck `
  -CertificateBase64 $expiresAtBoundaryBase64 `
  -AllowExpired
Assert-True (-not $expiresAtBoundaryForScheduledCheck.ErrorMessage) "The scheduled check could not inspect a certificate expiring exactly at the injected UTC time."
Assert-True ($expiresAtBoundaryForScheduledCheck.Result.IsExpired) "A certificate expiring exactly at the injected UTC time was not marked expired."
Assert-True (
  $expiresAtBoundaryForScheduledCheck.Result.ExpiresAt.ToUniversalTime() -eq $testNow
) "The boundary certificate did not preserve its exact UTC expiration time."
Assert-NoSecretOutput `
  -Output $expiresAtBoundaryForScheduledCheck.Output `
  -CertificateBase64 $expiresAtBoundaryBase64 `
  -Password $password

$expiresJustAfterBoundaryBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddSeconds(1) `
  -Now $testNow
$expiresJustAfterBoundary = Invoke-CertificateCheck -CertificateBase64 $expiresJustAfterBoundaryBase64
Assert-True (-not $expiresJustAfterBoundary.ErrorMessage) "A certificate expiring just after the injected UTC time was rejected for packaging."
Assert-True (-not $expiresJustAfterBoundary.Result.IsExpired) "A certificate expiring just after the injected UTC time was marked expired."
Assert-True (
  $expiresJustAfterBoundary.Result.ExpiresAt.ToUniversalTime() -eq $testNow.AddSeconds(1)
) "The just-after-boundary certificate did not preserve its exact UTC expiration time."
Assert-NoSecretOutput `
  -Output $expiresJustAfterBoundary.Output `
  -CertificateBase64 $expiresJustAfterBoundaryBase64 `
  -Password $password

$notYetValidBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -NotBeforeOffsetDays 1
$notYetValid = Invoke-CertificateCheck -CertificateBase64 $notYetValidBase64
Assert-True (
  $notYetValid.ErrorMessage -ceq "The Windows signing certificate is not valid before 2035-01-16 12:00:00 UTC. Use a certificate that is currently valid before packaging."
) "Packaging preflight did not report the exact UTC start time for a certificate that is not yet valid."
Assert-True (-not $notYetValid.Result) "A certificate that is not yet valid returned certificate data for packaging."
Assert-NoSecretOutput -Output "$($notYetValid.Output)`n$($notYetValid.ErrorMessage)" -CertificateBase64 $notYetValidBase64 -Password $password

$validFromBoundaryBase64 = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow `
  -NotBeforeOffsetDays 0
$validFromBoundary = Invoke-CertificateCheck -CertificateBase64 $validFromBoundaryBase64
Assert-True (-not $validFromBoundary.ErrorMessage) "A certificate was rejected at its exact UTC start time."
Assert-True ($validFromBoundary.Result.HasCertificate) "A certificate valid at its exact UTC start time was not accepted."
Assert-NoSecretOutput -Output $validFromBoundary.Output -CertificateBase64 $validFromBoundaryBase64 -Password $password
if ($env:OS -ne "Windows_NT") {
  Assert-TimeZoneValidityConsistency `
    -CertificateBase64 $validFromBoundaryBase64 `
    -Password $password `
    -NowUtc $testNow `
    -ExpectedExpired $false `
    -Label "Valid"
}

$summerNow = [datetime]::SpecifyKind([datetime]"2035-08-15T12:00:00", [DateTimeKind]::Utc)
$summerExpiredBase64 = New-TestCertificateBase64 `
  -NotAfter $summerNow.AddDays(-1) `
  -Now $summerNow.AddDays(-2)
$summerValidBase64 = New-TestCertificateBase64 `
  -NotAfter $summerNow.AddDays(45) `
  -Now $summerNow
$yearEndValidBase64 = New-TestCertificateBase64 `
  -NotAfter ([datetime]::SpecifyKind([datetime]"2035-12-15T12:00:00", [DateTimeKind]::Utc)) `
  -Now $testNow
if ($env:OS -ne "Windows_NT") {
  Assert-TimeZoneValidityConsistency `
    -CertificateBase64 $summerExpiredBase64 `
    -Password $password `
    -NowUtc $summerNow `
    -ExpectedExpired $true `
    -Label "Summer expired"
  Assert-TimeZoneValidityConsistency `
    -CertificateBase64 $summerValidBase64 `
    -Password $password `
    -NowUtc $summerNow `
    -ExpectedExpired $false `
    -Label "Summer valid"

  $daylightSavingTransitions = @(
    [pscustomobject]@{
      Name = "Spring-forward"
      AtUtc = [datetime]::SpecifyKind([datetime]"2035-03-11T10:00:00", [DateTimeKind]::Utc)
    }
    [pscustomobject]@{
      Name = "Fall-back"
      AtUtc = [datetime]::SpecifyKind([datetime]"2035-11-04T09:00:00", [DateTimeKind]::Utc)
    }
  )
  foreach ($transition in $daylightSavingTransitions) {
    foreach ($offsetSeconds in @(-1, 1)) {
      $transitionInstantUtc = $transition.AtUtc.AddSeconds($offsetSeconds)
      $instantLabel = "$($transition.Name) $($transitionInstantUtc.ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)) UTC"
      Assert-TimeZoneValidityConsistency `
        -CertificateBase64 $yearEndValidBase64 `
        -Password $password `
        -NowUtc $transitionInstantUtc `
        -ExpectedExpired $false `
        -Label "$instantLabel valid certificate"
      Assert-TimeZoneValidityConsistency `
        -CertificateBase64 $expiredBase64 `
        -Password $password `
        -NowUtc $transitionInstantUtc `
        -ExpectedExpired $true `
        -Label "$instantLabel expired certificate"
    }
  }
}

$beforeStart = Invoke-CertificateCheck `
  -CertificateBase64 $validFromBoundaryBase64 `
  -NowUtc $testNow.AddSeconds(-1)
Assert-True (
  $beforeStart.ErrorMessage -match "not valid before 2035-01-15 12:00:00 UTC"
) "A certificate was accepted one second before its UTC start time."
Assert-NoSecretOutput -Output "$($beforeStart.Output)`n$($beforeStart.ErrorMessage)" -CertificateBase64 $validFromBoundaryBase64 -Password $password

$nearExpiryBase64 = New-TestCertificateBase64 -NotAfter $testNow.AddDays(30) -Now $testNow
$nearExpiry = Invoke-CertificateCheck -CertificateBase64 $nearExpiryBase64
Assert-CultureValidityConsistency `
  -CertificateBase64 $nearExpiryBase64 `
  -Password $password `
  -NowUtc $testNow `
  -CultureNames @("en-US", "th-TH", "fa-IR")
Assert-True (-not $nearExpiry.ErrorMessage) "A certificate with 30 days remaining was rejected."
Assert-True ($nearExpiry.Output -match "::warning::") "A certificate expiring within 30 days did not produce a warning."
Assert-NoSecretOutput -Output $nearExpiry.Output -CertificateBase64 $nearExpiryBase64 -Password $password
Assert-True ($nearExpiry.Result.HasCertificate) "The valid near-expiry certificate was not accepted."
Assert-True (-not $nearExpiry.Result.IsExpired) "A valid near-expiry certificate was marked expired."
Assert-True ($nearExpiry.Result.RenewalNeeded) "A certificate expiring within 30 days was not marked for renewal."
Assert-True ($nearExpiry.Result.ExpiresAt.ToUniversalTime().ToString("yyyy-MM-dd") -eq "2035-02-14") "The near-expiry certificate expiration date was not returned."
Assert-True (([Convert]::ToBase64String($nearExpiry.Result.CertificateBytes)) -ceq $nearExpiryBase64) "The accepted certificate contents changed."

$validBase64 = New-TestCertificateBase64 -NotAfter $testNow.AddDays(45) -Now $testNow
$valid = Invoke-CertificateCheck -CertificateBase64 $validBase64
Assert-True (-not $valid.ErrorMessage) "A certificate with more than 30 days remaining was rejected."
Assert-True (-not $valid.Output.Contains("::warning::")) "A certificate with more than 30 days remaining produced an expiry warning."
Assert-NoSecretOutput -Output $valid.Output -CertificateBase64 $validBase64 -Password $password
Assert-True ($valid.Result.HasCertificate) "The certificate with more than 30 days remaining was not accepted."
Assert-True (-not $valid.Result.IsExpired) "A valid certificate was marked expired."
Assert-True (-not $valid.Result.RenewalNeeded) "A certificate with more than 30 days remaining was marked for renewal."
Assert-True ($valid.Result.ExpiresAt.ToUniversalTime().ToString("yyyy-MM-dd") -eq "2035-03-01") "The valid certificate expiration date was not returned."
Assert-True (([Convert]::ToBase64String($valid.Result.CertificateBytes)) -ceq $validBase64) "The accepted certificate contents changed."

$secretOutputCertificateSentinel = New-TestCertificateBase64 `
  -NotAfter $testNow.AddDays(45) `
  -Now $testNow
$secretOutputSuccess = Invoke-CertificateCheck `
  -CertificateBase64 $secretOutputCertificateSentinel `
  -Password $password
Assert-True (-not $secretOutputSuccess.ErrorMessage) "The credential-output success check rejected its valid certificate."
Assert-NoSecretOutput `
  -Output "$($secretOutputSuccess.Output)`n$($secretOutputSuccess.ErrorMessage)" `
  -CertificateBase64 $secretOutputCertificateSentinel `
  -Password $password

$secretOutputFailure = Invoke-CertificateCheck `
  -CertificateBase64 $secretOutputCertificateSentinel `
  -Password $password `
  -NowUtc $testNow.AddDays(-2)
Assert-True (
  $secretOutputFailure.ErrorMessage -match "is not valid before"
) "The credential-output failure check did not reject its not-yet-valid certificate."
Assert-NoSecretOutput `
  -Output "$($secretOutputFailure.Output)`n$($secretOutputFailure.ErrorMessage)" `
  -CertificateBase64 $secretOutputCertificateSentinel `
  -Password $password

$badPassword = "wrong-test-password-do-not-print"
$invalidCertificate = Invoke-CertificateCheck -CertificateBase64 $validBase64 -Password $badPassword -SkipTrust
Assert-True (
  $invalidCertificate.ErrorMessage -ceq "Unable to read the Windows signing certificate. Verify the certificate data and password secrets."
) "An invalid certificate password was not rejected with the exact safe remediation message."
Assert-True (
  (Get-WindowsSigningFailureReason -ErrorMessage $invalidCertificate.ErrorMessage) -ceq "unreadable-certificate"
) "A mismatched PFX password did not map to the unreadable-certificate alert reason."
Invoke-ScheduledCertificateWorkflowCheck `
  -CertificateBase64 $validBase64 `
  -Password $badPassword | Out-Null
Assert-True (-not $invalidCertificate.Result) "An unreadable certificate returned expiry information."
Assert-NoSecretOutput -Output "$($invalidCertificate.Output)`n$($invalidCertificate.ErrorMessage)" -CertificateBase64 $validBase64 -Password $badPassword

$malformedBase64 = "not-a-valid-certificate"
$malformedCertificate = Invoke-CertificateCheck `
  -CertificateBase64 $malformedBase64 `
  -Password $password `
  -SkipTrust
Assert-True (
  $malformedCertificate.ErrorMessage -ceq "Unable to read the Windows signing certificate. Verify the certificate data and password secrets."
) "Malformed certificate data was not rejected with the exact safe remediation message."
Assert-True (
  (Get-WindowsSigningFailureReason -ErrorMessage $malformedCertificate.ErrorMessage) -ceq "unreadable-certificate"
) "Malformed configured PFX data did not map to the unreadable-certificate alert reason."
Invoke-ScheduledCertificateWorkflowCheck `
  -CertificateBase64 $malformedBase64 `
  -Password $password | Out-Null
Assert-True (-not $malformedCertificate.Result) "Malformed certificate data returned expiry information."
Assert-NoSecretOutput `
  -Output "$($malformedCertificate.Output)`n$($malformedCertificate.ErrorMessage)" `
  -CertificateBase64 $malformedBase64 `
  -Password $password

$failureReasonCases = @(
  @{
    Message = "The Windows signing certificate is not approved for code signing. Use a certificate whose Enhanced Key Usage includes Code Signing."
    Reason = "invalid-signing-purpose"
  },
  @{
    Message = "The Windows signing certificate chain is not trusted. Use a trusted issuer."
    Reason = "untrusted-certificate-chain"
  },
  @{
    Message = "The Windows signing certificate does not contain its private signing key."
    Reason = "missing-private-key"
  },
  @{
    Message = "The Windows signing certificate expired on 2035-01-14 UTC."
    Reason = "expired-certificate"
  },
  @{
    Message = "The Windows signing certificate is not valid before 2035-01-16 UTC."
    Reason = "not-yet-valid-certificate"
  },
  @{
    Message = "The Windows signing certificate does not allow digital signatures."
    Reason = "invalid-key-usage"
  },
  @{
    Message = "The Windows signing certificate is a certificate authority."
    Reason = "invalid-certificate-profile"
  },
  @{
    Message = "The Windows signing certificate expiry date is invalid."
    Reason = "invalid-expiry"
  }
)
foreach ($failureReasonCase in $failureReasonCases) {
  Assert-True (
    (Get-WindowsSigningFailureReason -ErrorMessage $failureReasonCase.Message) -ceq $failureReasonCase.Reason
  ) "The certificate failure '$($failureReasonCase.Reason)' did not map to its safe alert category."
}
Assert-True (
  [string]::IsNullOrEmpty((Get-WindowsSigningFailureReason -ErrorMessage "Unrecognized internal failure detail"))
) "An unrecognized certificate error was exposed as an alert reason."
foreach ($malformedExtensionMessage in @(
  "The Windows signing certificate has a malformed Enhanced Key Usage extension. Reissue it with Code Signing included.",
  "The Windows signing certificate has a malformed Key Usage extension. Use Digital Signature.",
  "The Windows signing certificate has a malformed Basic Constraints extension. Reissue it.",
  "AsnContentException: malformed ASN.1 data at byte offset 12."
)) {
  Assert-True (
    [string]::IsNullOrEmpty((Get-WindowsSigningFailureReason -ErrorMessage $malformedExtensionMessage))
  ) "A malformed certificate extension was mapped to a specific scheduled alert category."
}

$mismatchOutput = @()
$mismatchError = $null
try {
  $mismatchOutput = @(Get-WindowsSigningCertificateInfo -CertificateBase64 $validBase64 -Password "" 6>&1)
} catch {
  $mismatchError = $_.Exception.Message
  $mismatchOutput += $_
}
Assert-True ($mismatchError -match "Set both WINDOWS_CERTIFICATE_BASE64 and WINDOWS_CERTIFICATE_PASSWORD") "A missing certificate password was not rejected."
Assert-NoSecretOutput -Output "$(Convert-OutputToText $mismatchOutput)`n$mismatchError" -CertificateBase64 $validBase64 -Password $password

Write-Host "Passed Windows signing certificate usage, trust, malformed-extension, time-zone, and validity checks."
