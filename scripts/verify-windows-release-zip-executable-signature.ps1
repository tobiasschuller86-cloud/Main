param(
  [Parameter(Mandatory = $true)]
  [string]$ExecutablePath,

  [Parameter(Mandatory = $true)]
  [ValidateSet("signed", "unsigned")]
  [string]$ExpectedSigning,

  [AllowNull()]
  [string]$ExpectedSignerThumbprint
)

$executable = Get-Item -LiteralPath $ExecutablePath -ErrorAction Stop
if ($executable.PSIsContainer) {
  throw "ZIP executable path '$ExecutablePath' is a directory, not a file."
}

$signature = Get-AuthenticodeSignature -FilePath $executable.FullName

if ($ExpectedSigning -eq "unsigned") {
  if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::NotSigned) {
    throw "ZIP executable '$($executable.Name)' labeled as unsigned has signature status $($signature.Status)."
  }

  Write-Host "Verified the unsigned Windows ZIP executable: $($executable.Name)."
  return
}

# Keep Windows Authenticode status authoritative: it validates the publisher
# certificate at the trusted timestamp, including that the timestamp falls
# within the publisher certificate's validity period. A valid in-period
# timestamp can still preserve a signature after the publisher certificate
# expires; the timestamp certificate's presence alone is not enough.
if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
  throw "ZIP executable '$($executable.Name)' labeled as signed does not have a valid Authenticode signature (status: $($signature.Status))."
}
if (-not $signature.SignerCertificate) {
  throw "ZIP executable '$($executable.Name)' labeled as signed has no publisher certificate."
}
if ([string]::IsNullOrWhiteSpace($ExpectedSignerThumbprint)) {
  throw "ZIP executable '$($executable.Name)' labeled as signed cannot be verified without the configured publisher certificate."
}

$expectedThumbprint = $ExpectedSignerThumbprint -replace '\s', ''
$actualThumbprint = [string]$signature.SignerCertificate.Thumbprint -replace '\s', ''
if ([string]::IsNullOrWhiteSpace($actualThumbprint) -or
  -not [string]::Equals(
    $actualThumbprint,
    $expectedThumbprint,
    [System.StringComparison]::OrdinalIgnoreCase
  )) {
  throw "ZIP executable '$($executable.Name)' signer does not match the configured publisher certificate (expected thumbprint: '$expectedThumbprint'; observed thumbprint: '$actualThumbprint')."
}
if (-not $signature.TimeStamperCertificate) {
  throw "ZIP executable '$($executable.Name)' labeled as signed has no trusted timestamp."
}

Write-Host "Verified the signed Windows ZIP executable: $($executable.Name)."
