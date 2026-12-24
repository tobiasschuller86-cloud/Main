param(
  [Parameter(Mandatory = $true)]
  [string]$InstallerPath,

  [AllowNull()]
  [string]$ExpectedSignerThumbprint
)

$installer = Get-Item -LiteralPath $InstallerPath -ErrorAction Stop
if ($installer.Name -match '-signed\.exe$') {
  $signature = Get-AuthenticodeSignature -FilePath $installer.FullName
  # Windows Authenticode validates the publisher certificate at the trusted
  # timestamp, including that the timestamp falls within the certificate's
  # validity period. Keep this platform status check authoritative: the
  # timestamp certificate's presence alone does not make a signature valid.
  # A valid in-period timestamp can still preserve a signature after expiry.
  if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
    throw "Installer labeled as signed does not have a valid Authenticode signature (status: $($signature.Status))."
  }
  if (-not $signature.SignerCertificate) {
    throw "Installer labeled as signed has no publisher certificate."
  }
  if ([string]::IsNullOrWhiteSpace($ExpectedSignerThumbprint)) {
    throw "Installer labeled as signed cannot be verified without the configured publisher certificate."
  }
  $expectedThumbprint = $ExpectedSignerThumbprint -replace '\s', ''
  $actualThumbprint = [string]$signature.SignerCertificate.Thumbprint -replace '\s', ''
  if ([string]::IsNullOrWhiteSpace($actualThumbprint) -or
    -not [string]::Equals(
      $actualThumbprint,
      $expectedThumbprint,
      [System.StringComparison]::OrdinalIgnoreCase
    )) {
    throw "Installer signer does not match the configured publisher certificate."
  }
  if (-not $signature.TimeStamperCertificate) {
    throw "Installer labeled as signed has no trusted timestamp."
  }

  Write-Host "Verified the published signed Windows installer: $($installer.Name)."
} elseif ($installer.Name -match '-unsigned\.exe$') {
  $signature = Get-AuthenticodeSignature -FilePath $installer.FullName
  if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::NotSigned) {
    throw "Installer labeled as unsigned has signature status $($signature.Status)."
  }

  Write-Host "Verified the published unsigned Windows installer: $($installer.Name)."
} else {
  throw "The Windows installer filename must identify it as signed or unsigned: $($installer.Name)."
}
