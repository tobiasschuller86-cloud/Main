$ErrorActionPreference = "Stop"

# Load only the assertion functions, not the packaging or trust-store setup.
$tokens = $null
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(
  (Join-Path $PSScriptRoot "test-signed-windows-packaging.ps1"),
  [ref]$tokens,
  [ref]$parseErrors
)
if ($parseErrors.Count) { throw "Unable to parse signed Windows assertion functions." }
foreach ($name in @("Assert-True", "Assert-TrustedSignedOutput", "Assert-NoCertificateMaterialInOutput")) {
  $definition = $ast.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
  }, $false)
  if (-not $definition) { throw "Missing signed Windows assertion function: $name" }
  . ([scriptblock]::Create($definition.Extent.Text))
}

function Assert-Rejected {
  param([scriptblock]$Action, [string]$ExpectedMessage)
  $rejected = $false
  $actualMessage = $null
  try {
    & $Action
  } catch {
    $actualMessage = $_.Exception.Message
    $rejected = $_.Exception.Message -match $ExpectedMessage
  }
  if (-not $rejected) {
    throw "Signed output guard failed to reject invalid input with the expected reason. Expected '$ExpectedMessage'; actual '$actualMessage'."
  }
}

function Get-AuthenticodeSignature {
  $global:authenticodeCallCount++
  return $global:testSignature
}

$zipValidatorPath = Join-Path $PSScriptRoot "verify-windows-release-zip-executable-signature.ps1"
$testExecutablePath = Join-Path ([IO.Path]::GetTempPath()) "signed-output-assertion-$([guid]::NewGuid()).exe"
$testExecutableName = [IO.Path]::GetFileName($testExecutablePath)
$testDirectoryPath = Join-Path ([IO.Path]::GetTempPath()) "signed-output-assertion-$([guid]::NewGuid())"
$key = [Security.Cryptography.RSA]::Create(2048)
$certificate = $null
try {
  Set-Content -LiteralPath $testExecutablePath -Value "signed ZIP executable fixture"
  New-Item -ItemType Directory -Path $testDirectoryPath | Out-Null
  $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=Signed Output Assertion Test", $key,
    [Security.Cryptography.HashAlgorithmName]::SHA256,
    [Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $certificate = $request.CreateSelfSigned(
    [datetimeoffset]::UtcNow.AddDays(-1), [datetimeoffset]::UtcNow.AddDays(1)
  )
  $global:testSignature = [pscustomobject]@{
    Status = [Management.Automation.SignatureStatus]::Valid
    SignerCertificate = $certificate
    TimeStamperCertificate = $certificate
  }
  $global:authenticodeCallCount = 0
  Assert-Rejected {
    & $zipValidatorPath -ExecutablePath $testDirectoryPath -ExpectedSigning "signed" `
      -ExpectedSignerThumbprint $certificate.Thumbprint
  } ("ZIP executable path '{0}' is a directory, not a file" -f [regex]::Escape($testDirectoryPath))
  if ($global:authenticodeCallCount -ne 0) {
    throw "ZIP executable directory input reached Authenticode signature verification."
  }
  # A real certificate object must not be passed directly to a [bool] parameter.
  Assert-TrustedSignedOutput -Path "synthetic.exe" -ExpectedThumbprint $certificate.Thumbprint -Description "Test file"
  & $zipValidatorPath -ExecutablePath $testExecutablePath -ExpectedSigning "signed" `
    -ExpectedSignerThumbprint $certificate.Thumbprint
  & $zipValidatorPath -ExecutablePath $testExecutablePath -ExpectedSigning "signed" `
    -ExpectedSignerThumbprint $certificate.Thumbprint.ToLowerInvariant()
  $global:testSignature.TimeStamperCertificate = $null
  Assert-Rejected {
    Assert-TrustedSignedOutput -Path "synthetic.exe" -ExpectedThumbprint $certificate.Thumbprint -Description "Test file"
  } "does not have a trusted timestamp"
  Assert-Rejected {
    & $zipValidatorPath -ExecutablePath $testExecutablePath -ExpectedSigning "signed" `
      -ExpectedSignerThumbprint $certificate.Thumbprint
  } ("{0}.*has no trusted timestamp" -f [regex]::Escape($testExecutableName))
  $global:testSignature.TimeStamperCertificate = $certificate
  Assert-Rejected {
    Assert-TrustedSignedOutput -Path "synthetic.exe" -ExpectedThumbprint "wrong-publisher" -Description "Test file"
  } "does not match the temporary test publisher"
  Assert-Rejected {
    & $zipValidatorPath -ExecutablePath $testExecutablePath -ExpectedSigning "signed" `
      -ExpectedSignerThumbprint ("0" * 40)
  } ("does not match the configured publisher certificate \(expected thumbprint: '0{{40}}'; observed thumbprint: '{0}'\)" -f
    [regex]::Escape($certificate.Thumbprint))
  $global:testSignature.Status = [Management.Automation.SignatureStatus]::NotSigned
  Assert-Rejected {
    Assert-TrustedSignedOutput -Path "synthetic.exe" -ExpectedThumbprint $certificate.Thumbprint -Description "Test file"
  } "does not have a valid signature"
  Assert-Rejected {
    & $zipValidatorPath -ExecutablePath $testExecutablePath -ExpectedSigning "signed" `
      -ExpectedSignerThumbprint $certificate.Thumbprint
  } "does not have a valid Authenticode signature"

  foreach ($output in @("synthetic-cert-sentinel", "synthetic-password-sentinel")) {
    Assert-Rejected {
      Assert-NoCertificateMaterialInOutput -Output $output `
        -CertificateBase64 "synthetic-cert-sentinel" -Password "synthetic-password-sentinel"
    } "attempted to print temporary certificate material"
  }
  Assert-NoCertificateMaterialInOutput -Output "Safe diagnostic message" `
    -CertificateBase64 "synthetic-cert-sentinel" -Password "synthetic-password-sentinel"
  Write-Host "Verified signed-output guards reject directory inputs before Authenticode checks, and ZIP executable checks reject missing timestamps, wrong publishers, unsigned files, and secret output."
} finally {
  Remove-Item function:Get-AuthenticodeSignature -ErrorAction SilentlyContinue
  Remove-Variable testSignature -Scope Global -ErrorAction SilentlyContinue
  if ($certificate) { $certificate.Dispose() }
  $key.Dispose()
  Remove-Item -LiteralPath $testExecutablePath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $testDirectoryPath -Force -ErrorAction SilentlyContinue
}
