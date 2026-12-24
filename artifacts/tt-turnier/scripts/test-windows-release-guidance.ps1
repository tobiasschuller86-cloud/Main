param(
  [Parameter(Mandatory = $true, Position = 0)]
  [string]$InstallerPath,

  [Parameter(Mandatory = $true, Position = 1)]
  [string]$ZipPath
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Assert-RecoveryGuidance {
  param(
    [string]$PackageName,
    [string]$GuidePath
  )

  if (-not (Test-Path -LiteralPath $GuidePath -PathType Leaf)) {
    throw "$PackageName does not contain ANLEITUNG.txt."
  }

  $text = [IO.File]::ReadAllText($GuidePath, [Text.Encoding]::UTF8)
  if ([string]::IsNullOrWhiteSpace($text) -or $text.Contains([char]0xFFFD)) {
    throw "$PackageName contains an empty or unreadable ANLEITUNG.txt."
  }

  $requiredInstructions = @(
    "Prüfe in der neuen Version, ob deine Turnierdaten vorhanden sind."
    "Erst wenn alles funktioniert, kannst du den alten App-Ordner löschen."
    "bleibt die bisherige App verfügbar."
  )
  foreach ($instruction in $requiredInstructions) {
    if (-not $text.Contains($instruction)) {
      throw "$PackageName has incomplete recovery instructions in ANLEITUNG.txt."
    }
  }

  Write-Host "Verified readable recovery instructions in $PackageName."
}

$installerFullPath = (Resolve-Path -LiteralPath $InstallerPath).Path
$zipFullPath = (Resolve-Path -LiteralPath $ZipPath).Path
$temporaryRoot = Join-Path ([IO.Path]::GetTempPath()) "tt-turnier-release-guidance-$([guid]::NewGuid())"
$zipDirectory = Join-Path $temporaryRoot "zip"
$installDirectory = Join-Path $temporaryRoot "installed"

function Install-And-Wait {
  param(
    [string]$PackageName,
    [string]$PackagePath,
    [string]$TargetDirectory
  )

  $process = Start-Process `
    -FilePath $PackagePath `
    -ArgumentList @("/S", "/D=$TargetDirectory") `
    -PassThru
  if (-not $process.WaitForExit(120000)) {
    $process.Kill()
    $process.WaitForExit()
    throw "$PackageName did not finish its recovery-guide check within two minutes."
  }
  if ($process.ExitCode -ne 0) {
    throw "$PackageName failed its recovery-guide check (exit code $($process.ExitCode))."
  }
}

try {
  New-Item -ItemType Directory -Path $zipDirectory -Force | Out-Null
  [IO.Compression.ZipFile]::ExtractToDirectory($zipFullPath, $zipDirectory)
  $zipGuides = @(
    Get-ChildItem -LiteralPath $zipDirectory -Filter "ANLEITUNG.txt" -File -Recurse
  )
  if ($zipGuides.Count -ne 1) {
    throw "The Windows ZIP must contain exactly one ANLEITUNG.txt; found $($zipGuides.Count)."
  }
  Assert-RecoveryGuidance -PackageName "Windows ZIP" -GuidePath $zipGuides[0].FullName

  Install-And-Wait `
    -PackageName "The Windows installer" `
    -PackagePath $installerFullPath `
    -TargetDirectory $installDirectory

  $installerGuides = @(
    Get-ChildItem -LiteralPath $installDirectory -Filter "ANLEITUNG.txt" -File -Recurse
  )
  if ($installerGuides.Count -ne 1) {
    throw "The Windows installer must install exactly one ANLEITUNG.txt; found $($installerGuides.Count)."
  }
  Assert-RecoveryGuidance -PackageName "Windows installer" -GuidePath $installerGuides[0].FullName

  $uninstaller = Get-ChildItem -LiteralPath $installDirectory -File -Recurse |
    Where-Object { $_.Name -match '^(?:uninst.*|Uninstall.*)\.exe$' } |
    Select-Object -First 1
  if (-not $uninstaller) {
    throw "The Windows installer did not install an uninstaller for the temporary recovery-guide check."
  }
  $uninstall = Start-Process -FilePath $uninstaller.FullName -ArgumentList @("/S", "_?=$installDirectory") -PassThru
  if (-not $uninstall.WaitForExit(120000)) {
    $uninstall.Kill()
    $uninstall.WaitForExit()
    throw "The temporary Windows installer test could not finish uninstalling within two minutes."
  }
  if ($uninstall.ExitCode -ne 0) {
    throw "The temporary Windows installer test could not uninstall its app (exit code $($uninstall.ExitCode))."
  }
} finally {
  if (Test-Path -LiteralPath $temporaryRoot) {
    Remove-Item -LiteralPath $temporaryRoot -Recurse -Force
  }
}
