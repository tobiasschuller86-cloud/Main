$ErrorActionPreference = "Stop"

$validatorPath = Join-Path $PSScriptRoot "verify-windows-release-installer-signature.ps1"
$zipValidatorPath = Join-Path $PSScriptRoot "verify-windows-release-zip-executable-signature.ps1"
$testDirectory = Join-Path ([IO.Path]::GetTempPath()) "tt-turnier-release-signature-test-$([guid]::NewGuid())"
$global:TestSignature = $null
$expiredPublisherCertificate = $null
$untrustedTimestampCertificate = $null
$trustedTimestampCertificate = [pscustomobject]@{
  Subject = "Test trusted timestamp authority"
}

function Get-AuthenticodeSignature {
  param([string]$FilePath)
  return $global:TestSignature
}

function Assert-Rejected {
  param(
    [scriptblock]$Action,
    [string]$ExpectedMessage
  )

  $rejected = $false
  try {
    & $Action
  } catch {
    $rejected = $_.Exception.Message -match $ExpectedMessage
  }
  if (-not $rejected) {
    throw "The Windows release signature check did not reject the installer with the expected diagnostic."
  }
}

New-Item -ItemType Directory -Path $testDirectory | Out-Null
try {
  $signedPath = Join-Path $testDirectory "Tischtennis-Turnier-1.2.3-x64-signed.exe"
  $zipSignedName = "Tischtennis-Turnier.exe"
  $unsignedPath = Join-Path $testDirectory "Tischtennis-Turnier-1.2.3-x64-unsigned.exe"
  $unlabeledPath = Join-Path $testDirectory "Tischtennis-Turnier-1.2.3-x64.exe"
  $zipSignedPath = Join-Path $testDirectory $zipSignedName
  $zipUnsignedPath = Join-Path $testDirectory "helper.exe"
  Set-Content -LiteralPath $signedPath -Value "signed fixture"
  Set-Content -LiteralPath $unsignedPath -Value "unsigned fixture"
  Set-Content -LiteralPath $unlabeledPath -Value "unlabeled fixture"
  Set-Content -LiteralPath $zipSignedPath -Value "signed ZIP executable fixture"
  Set-Content -LiteralPath $zipUnsignedPath -Value "unsigned ZIP executable fixture"

  $now = [datetimeoffset]::UtcNow
  $expiredPublisherKey = [System.Security.Cryptography.RSA]::Create(2048)
  try {
    $expiredPublisherRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      "CN=Expired test publisher",
      $expiredPublisherKey,
      [System.Security.Cryptography.HashAlgorithmName]::SHA256,
      [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    )
    $expiredPublisherCertificate = $expiredPublisherRequest.CreateSelfSigned(
      $now.AddDays(-14),
      $now.AddDays(-7)
    )
  } finally {
    $expiredPublisherKey.Dispose()
  }

  $timestampKey = [System.Security.Cryptography.RSA]::Create(2048)
  try {
    $timestampRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      "CN=Test timestamp authority",
      $timestampKey,
      [System.Security.Cryptography.HashAlgorithmName]::SHA256,
      [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    )
    $untrustedTimestampCertificate = $timestampRequest.CreateSelfSigned(
      $now.AddDays(-1),
      $now.AddDays(30)
    )
  } finally {
    $timestampKey.Dispose()
  }

  $global:TestSignature = [pscustomobject]@{
    Status = [Management.Automation.SignatureStatus]::Valid
    SignerCertificate = [pscustomobject]@{
      Subject = "Test publisher"
      Thumbprint = "AABBCCDD"
    }
    TimeStamperCertificate = [pscustomobject]@{ Subject = "Test timestamp authority" }
  }
  & $zipValidatorPath `
    -ExecutablePath $zipSignedPath `
    -ExpectedSigning "signed" `
    -ExpectedSignerThumbprint "aa bb cc dd"
  Assert-Rejected {
    & $zipValidatorPath `
      -ExecutablePath $zipSignedPath `
      -ExpectedSigning "signed" `
      -ExpectedSignerThumbprint "11223344"
  } ([regex]::Escape($zipSignedName) + ".*does not match the configured publisher certificate")

  & $validatorPath -InstallerPath $signedPath -ExpectedSignerThumbprint "aa bb cc dd"
  Assert-Rejected {
    & $validatorPath -InstallerPath $signedPath -ExpectedSignerThumbprint "11223344"
  } "does not match the configured publisher certificate"
  Assert-Rejected {
    & $validatorPath -InstallerPath $signedPath
  } "cannot be verified without the configured publisher certificate"
  $global:TestSignature.SignerCertificate.Thumbprint = ""
  Assert-Rejected {
    & $validatorPath -InstallerPath $signedPath -ExpectedSignerThumbprint "AABBCCDD"
  } "does not match the configured publisher certificate"
  $global:TestSignature.SignerCertificate.Thumbprint = "AABBCCDD"

  # A valid Windows Authenticode result means the trusted timestamp keeps the
  # signature valid even after the publisher certificate expires. This fixture
  # represents signing inside the publisher's validity period.
  if ($expiredPublisherCertificate.NotAfter.ToUniversalTime() -ge [datetime]::UtcNow) {
    throw "The expired-publisher signature test certificate is not expired."
  }
  $inPeriodTimestamp = $expiredPublisherCertificate.NotBefore.ToUniversalTime().AddDays(1)
  if ($inPeriodTimestamp -gt $expiredPublisherCertificate.NotAfter.ToUniversalTime()) {
    throw "The in-period timestamp test value is outside the publisher certificate validity period."
  }
  $global:TestSignature = [pscustomobject]@{
    Status = [Management.Automation.SignatureStatus]::Valid
    SignerCertificate = $expiredPublisherCertificate
    TimeStamperCertificate = $trustedTimestampCertificate
    SigningTime = $inPeriodTimestamp
  }
  & $zipValidatorPath `
    -ExecutablePath $zipSignedPath `
    -ExpectedSigning "signed" `
    -ExpectedSignerThumbprint $expiredPublisherCertificate.Thumbprint
  Assert-Rejected {
    & $zipValidatorPath `
      -ExecutablePath $zipSignedPath `
      -ExpectedSigning "signed" `
      -ExpectedSignerThumbprint "11223344"
  } "does not match the configured publisher certificate"
  & $validatorPath `
    -InstallerPath $signedPath `
    -ExpectedSignerThumbprint $expiredPublisherCertificate.Thumbprint
  Assert-Rejected {
    & $validatorPath `
      -InstallerPath $signedPath `
      -ExpectedSignerThumbprint "11223344"
  } "does not match the configured publisher certificate"

  # Windows Authenticode must reject a trusted timestamp before the publisher
  # certificate starts or after it expires. Model its NotTrusted result while
  # retaining the timestamp certificate to ensure presence cannot bypass it.
  $outsideValidityTimestamps = @(
    [pscustomobject]@{
      Description = "before the publisher certificate validity period"
      SigningTime = $expiredPublisherCertificate.NotBefore.ToUniversalTime().AddMinutes(-1)
    },
    [pscustomobject]@{
      Description = "after the publisher certificate expiry"
      SigningTime = $expiredPublisherCertificate.NotAfter.ToUniversalTime().AddMinutes(1)
    }
  )
  foreach ($case in $outsideValidityTimestamps) {
    if ($case.SigningTime -ge $expiredPublisherCertificate.NotBefore.ToUniversalTime() -and
      $case.SigningTime -le $expiredPublisherCertificate.NotAfter.ToUniversalTime()) {
      throw "The timestamp test value is not $($case.Description)."
    }
    $global:TestSignature = [pscustomobject]@{
      Status = [Management.Automation.SignatureStatus]::NotTrusted
      SignerCertificate = $expiredPublisherCertificate
      TimeStamperCertificate = $trustedTimestampCertificate
      SigningTime = $case.SigningTime
    }
    Assert-Rejected {
      & $validatorPath `
        -InstallerPath $signedPath `
        -ExpectedSignerThumbprint $expiredPublisherCertificate.Thumbprint
    } "does not have a valid Authenticode signature \(status: NotTrusted\)"
    Assert-Rejected {
      & $zipValidatorPath `
        -ExecutablePath $zipSignedPath `
        -ExpectedSigning "signed" `
        -ExpectedSignerThumbprint $expiredPublisherCertificate.Thumbprint
    } ([regex]::Escape($zipSignedName) + ".*does not have a valid Authenticode signature \(status: NotTrusted\)")
  }

  $global:TestSignature = [pscustomobject]@{
    Status = [Management.Automation.SignatureStatus]::NotTrusted
    SignerCertificate = $expiredPublisherCertificate
    TimeStamperCertificate = $null
  }
  Assert-Rejected {
    & $validatorPath `
      -InstallerPath $signedPath `
      -ExpectedSignerThumbprint $expiredPublisherCertificate.Thumbprint
  } "does not have a valid Authenticode signature \(status: NotTrusted\)"
  Assert-Rejected {
    & $validatorPath `
      -InstallerPath $signedPath `
      -ExpectedSignerThumbprint "11223344"
  } "does not have a valid Authenticode signature \(status: NotTrusted\)"

  # Authenticode can expose the timestamp signer certificate even when its
  # chain is not trusted. Certificate presence alone must not override the
  # platform verification result.
  $global:TestSignature = [pscustomobject]@{
    Status = [Management.Automation.SignatureStatus]::NotTrusted
    SignerCertificate = $expiredPublisherCertificate
    TimeStamperCertificate = $untrustedTimestampCertificate
  }
  Assert-Rejected {
    & $validatorPath `
      -InstallerPath $signedPath `
      -ExpectedSignerThumbprint $expiredPublisherCertificate.Thumbprint
  } "does not have a valid Authenticode signature \(status: NotTrusted\)"
  Assert-Rejected {
    & $zipValidatorPath `
      -ExecutablePath $zipSignedPath `
      -ExpectedSigning "signed" `
      -ExpectedSignerThumbprint $expiredPublisherCertificate.Thumbprint
  } ([regex]::Escape($zipSignedName) + ".*does not have a valid Authenticode signature \(status: NotTrusted\)")

  $global:TestSignature = [pscustomobject]@{
    Status = [Management.Automation.SignatureStatus]::NotSigned
    SignerCertificate = $null
    TimeStamperCertificate = $null
  }
  & $zipValidatorPath `
    -ExecutablePath $zipUnsignedPath `
    -ExpectedSigning "unsigned" `
    -ExpectedSignerThumbprint ""
  & $validatorPath -InstallerPath $unsignedPath -ExpectedSignerThumbprint ""
  $global:TestSignature.Status = [Management.Automation.SignatureStatus]::Valid
  Assert-Rejected {
    & $zipValidatorPath `
      -ExecutablePath $zipUnsignedPath `
      -ExpectedSigning "unsigned" `
      -ExpectedSignerThumbprint ""
  } "labeled as unsigned has signature status"
  $global:TestSignature.Status = [Management.Automation.SignatureStatus]::NotSigned
  Assert-Rejected {
    & $validatorPath -InstallerPath $signedPath
  } "does not have a valid Authenticode signature \(status: NotSigned\)"

  $global:TestSignature = [pscustomobject]@{
    Status = [Management.Automation.SignatureStatus]::HashMismatch
    SignerCertificate = [pscustomobject]@{ Subject = "Test publisher" }
    TimeStamperCertificate = [pscustomobject]@{ Subject = "Test timestamp authority" }
  }
  Assert-Rejected {
    & $validatorPath -InstallerPath $signedPath
  } "does not have a valid Authenticode signature \(status: HashMismatch\)"

  $global:TestSignature.Status = [Management.Automation.SignatureStatus]::Valid
  Assert-Rejected {
    & $validatorPath -InstallerPath $unsignedPath
  } "labeled as unsigned has signature status"
  Assert-Rejected {
    & $validatorPath -InstallerPath $unlabeledPath
  } "must identify it as signed or unsigned"

  Write-Host "Verified trusted timestamps inside and outside publisher validity dates for installers and ZIP executables, untrusted timestamp authorities, publisher thumbprint matching, unsigned, invalid-signature, and mislabeled installer cases."
} finally {
  Remove-Item function:Get-AuthenticodeSignature -ErrorAction SilentlyContinue
  Remove-Variable TestSignature -Scope Global -ErrorAction SilentlyContinue
  if ($expiredPublisherCertificate) {
    $expiredPublisherCertificate.Dispose()
  }
  if ($untrustedTimestampCertificate) {
    $untrustedTimestampCertificate.Dispose()
  }
  Remove-Item -LiteralPath $testDirectory -Recurse -Force -ErrorAction SilentlyContinue
}
