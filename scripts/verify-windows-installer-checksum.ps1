param(
  [Parameter(Mandatory = $true)]
  [string]$InstallerPath
)

$ErrorActionPreference = "Stop"

$installer = Get-Item -LiteralPath $InstallerPath -ErrorAction Stop
$checksumPath = "$($installer.FullName).sha256"
if (-not (Test-Path -LiteralPath $checksumPath -PathType Leaf)) {
  throw "The downloaded Windows installer checksum is missing."
}

$checksumLine = [IO.File]::ReadAllText($checksumPath)
if ($checksumLine -notmatch '\A([0-9a-fA-F]{64})  ([^\r\n]+)(?:\r?\n)?\z') {
  throw "The downloaded Windows installer checksum has an invalid format."
}
$checksumHash = $Matches[1]
$checksumFileName = $Matches[2]
if ($checksumFileName -cne $installer.Name) {
  throw "The downloaded Windows installer checksum names a different file."
}

$actualHash = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash
if ($checksumHash -ine $actualHash) {
  throw "The downloaded Windows installer does not match its SHA-256 checksum."
}

Write-Host "Verified SHA-256 checksum for $($installer.Name)."
