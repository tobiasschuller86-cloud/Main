$ErrorActionPreference = "Stop"

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
  throw "The Authenticode timestamp-window integration test requires Windows."
}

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

function New-TestPublisherCertificate {
  param(
    [string]$Subject,
    [datetimeoffset]$NotBefore,
    [datetimeoffset]$NotAfter,
    [string]$PfxPath,
    [string]$Password
  )

  $key = [System.Security.Cryptography.RSA]::Create(2048)
  try {
    $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      $Subject,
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
    $codeSigningOids = [System.Security.Cryptography.OidCollection]::new()
    [void]$codeSigningOids.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.3"))
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($codeSigningOids, $true)
    )

    $certificate = $request.CreateSelfSigned($NotBefore, $NotAfter)
    $pfxBytes = $certificate.Export(
      [System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,
      $Password
    )
    [System.IO.File]::WriteAllBytes($PfxPath, $pfxBytes)
    return $certificate
  } finally {
    $key.Dispose()
  }
}

function Find-SignTool {
  $command = Get-Command "signtool.exe" -ErrorAction SilentlyContinue
  if ($command) {
    return $command.Source
  }

  $kitsDirectory = Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\bin"
  if (Test-Path -LiteralPath $kitsDirectory) {
    $candidate = Get-ChildItem -LiteralPath $kitsDirectory -Filter "signtool.exe" -File -Recurse |
      Where-Object { $_.Directory.Name -in @("x64", "x86") } |
      Sort-Object -Property FullName -Descending |
      Select-Object -First 1
    if ($candidate) {
      return $candidate.FullName
    }
  }

  throw "Windows SDK signtool.exe was not found on the test runner."
}

function Set-TestClock {
  param([datetimeoffset]$Time)

  Set-Date -Date $Time.ToLocalTime().DateTime -Confirm:$false | Out-Null
}

function Invoke-SignedFixture {
  param(
    [string]$Name,
    [datetimeoffset]$SigningClock,
    [System.Security.Cryptography.X509Certificates.X509Certificate2]$Certificate,
    [string]$PfxPath,
    [string]$Password,
    [string]$UnsignedPePath,
    [string]$FixtureDirectory,
    [string]$SignToolPath
  )

  $fixturePath = Join-Path $FixtureDirectory $Name
  $timestampServers = @(
    "http://timestamp.digicert.com",
    "http://timestamp.sectigo.com"
  )
  $attemptErrors = [System.Collections.Generic.List[string]]::new()

  foreach ($timestampServer in $timestampServers) {
    Copy-Item -LiteralPath $UnsignedPePath -Destination $fixturePath -Force
    try {
      Set-TestClock -Time $SigningClock
      $signOutput = @(
        & $SignToolPath sign `
          /f $PfxPath `
          /p $Password `
          /fd SHA256 `
          /tr $timestampServer `
          /td SHA256 `
          $fixturePath 2>&1
      )
      if ($LASTEXITCODE -eq 0) {
        return [pscustomobject]@{
          Path = $fixturePath
          Certificate = $Certificate
        }
      }
      $errorText = ($signOutput -join " ").Replace($Password, "[redacted]")
      $attemptErrors.Add("$timestampServer`: $errorText")
      Write-Warning "Windows fixture signing failed with $timestampServer; trying the alternate trusted timestamp authority."
    } finally {
      Set-TestClock -Time $script:originalClock
    }
  }

  throw "Could not create a signed PE fixture with a trusted timestamp from either configured test authority. $($attemptErrors -join ' | ')"
}

function Assert-RejectedByWindows {
  param(
    [string]$FixturePath,
    [string]$ExpectedThumbprint,
    [string]$Description
  )

  $signature = Get-AuthenticodeSignature -FilePath $FixturePath
  Assert-True (
    $null -ne $signature.SignerCertificate
  ) "$Description did not produce a real Authenticode signer."
  Assert-True (
    $null -ne $signature.TimeStamperCertificate
  ) "$Description did not produce a trusted timestamp token."
  Assert-True (
    $signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid
  ) "Windows accepted $Description as a valid Authenticode signature."

  $rejected = $false
  try {
    & $script:validatorPath `
      -InstallerPath $FixturePath `
      -ExpectedSignerThumbprint $ExpectedThumbprint
  } catch {
    $rejected = $_.Exception.Message -match "does not have a valid Authenticode signature"
  }
  Assert-True $rejected "The release installer validator did not reject $Description."
  Write-Host "Windows rejected $Description with status $($signature.Status)."
}

$testDirectory = Join-Path ([IO.Path]::GetTempPath()) "tt-turnier-authenticode-window-$([guid]::NewGuid())"
$script:validatorPath = Join-Path $PSScriptRoot "verify-windows-release-installer-signature.ps1"
$script:originalClock = [datetimeoffset]::Now
$rootStore = $null
$publisherStore = $null
$certificates = [System.Collections.Generic.List[object]]::new()
$rootThumbprints = [System.Collections.Generic.List[string]]::new()
$publisherThumbprints = [System.Collections.Generic.List[string]]::new()
$password = [Convert]::ToBase64String(
  [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
)
$clockMayHaveChanged = $false

try {
  New-Item -ItemType Directory -Path $testDirectory | Out-Null
  $signToolPath = Find-SignTool
  $baseTime = [datetimeoffset]::UtcNow
  # SignTool sees a clock inside each publisher certificate's validity range,
  # while the remote timestamp authorities stamp their actual current time.
  # This creates real timestamp tokens on both sides of the certificate window.
  $caseDefinitions = @(
    [pscustomobject]@{
      Name = "Tischtennis-Turnier-before-signed.exe"
      Description = "a trusted timestamp before the publisher certificate validity period"
      NotBefore = $baseTime.AddHours(1)
      NotAfter = $baseTime.AddHours(2)
      SigningClock = $baseTime.AddMinutes(90)
      ExpectValid = $false
    },
    [pscustomobject]@{
      Name = "Tischtennis-Turnier-after-signed.exe"
      Description = "a trusted timestamp after the publisher certificate expiry"
      NotBefore = $baseTime.AddHours(-2)
      NotAfter = $baseTime.AddHours(-1)
      SigningClock = $baseTime.AddMinutes(-90)
      ExpectValid = $false
    },
    [pscustomobject]@{
      Name = "Tischtennis-Turnier-in-window-signed.exe"
      Description = "an in-window timestamp after publisher certificate expiry"
      NotBefore = $baseTime.AddHours(-1)
      NotAfter = $baseTime.AddHours(1)
      SigningClock = $baseTime
      ExpectValid = $true
    }
  )

  $rootStore = Open-WindowsTestRootStore
  $publisherStore = [System.Security.Cryptography.X509Certificates.X509Store]::new(
    "TrustedPublisher",
    [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
  )
  $publisherStore.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)

  foreach ($case in $caseDefinitions) {
    $pfxPath = Join-Path $testDirectory "$($case.Name).pfx"
    $certificate = New-TestPublisherCertificate `
      -Subject "CN=TT Turnier timestamp window $($case.Name)" `
      -NotBefore $case.NotBefore `
      -NotAfter $case.NotAfter `
      -PfxPath $pfxPath `
      -Password $password
    $certificates.Add($certificate)
    $rootStore.Add($certificate)
    $rootThumbprints.Add($certificate.Thumbprint)
    $publisherStore.Add($certificate)
    $publisherThumbprints.Add($certificate.Thumbprint)
    $case | Add-Member -NotePropertyName Certificate -NotePropertyValue $certificate
    $case | Add-Member -NotePropertyName PfxPath -NotePropertyValue $pfxPath
  }

  $unsignedPePath = Join-Path $testDirectory "unsigned-fixture.exe"
  Copy-Item -LiteralPath (Join-Path $PSHOME "pwsh.exe") -Destination $unsignedPePath
  & $signToolPath remove /s $unsignedPePath | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "Could not remove the original signature from the Windows PowerShell PE fixture."
  }
  $unsignedSignature = Get-AuthenticodeSignature -FilePath $unsignedPePath
  Assert-True (
    $unsignedSignature.Status -eq [System.Management.Automation.SignatureStatus]::NotSigned
  ) "The test PE fixture was not unsigned before signing."

  $fixtures = @()
  foreach ($case in $caseDefinitions) {
    Write-Host "Creating signed PE fixture for $($case.Description)."
    $fixture = Invoke-SignedFixture `
      -Name $case.Name `
      -SigningClock $case.SigningClock `
      -Certificate $case.Certificate `
      -PfxPath $case.PfxPath `
      -Password $password `
      -UnsignedPePath $unsignedPePath `
      -FixtureDirectory $testDirectory `
      -SignToolPath $signToolPath
    $fixture | Add-Member -NotePropertyName Case -NotePropertyValue $case
    $fixtures += $fixture
  }

  foreach ($fixture in $fixtures | Where-Object { -not $_.Case.ExpectValid }) {
    Assert-RejectedByWindows `
      -FixturePath $fixture.Path `
      -ExpectedThumbprint $fixture.Certificate.Thumbprint `
      -Description $fixture.Case.Description
  }

  $inWindowFixture = $fixtures | Where-Object { $_.Case.ExpectValid } | Select-Object -First 1
  $afterExpiryClock = $baseTime.AddHours(2)
  Assert-True (
    $inWindowFixture.Certificate.NotAfter.ToUniversalTime() -lt $afterExpiryClock.UtcDateTime
  ) "The in-window fixture publisher certificate will not be expired at verification time."
  $clockMayHaveChanged = $true
  Set-TestClock -Time $afterExpiryClock
  try {
    $signature = Get-AuthenticodeSignature -FilePath $inWindowFixture.Path
    Assert-True (
      $null -ne $signature.TimeStamperCertificate
    ) "The in-window fixture did not produce a trusted timestamp token."
    Assert-True (
      $signature.Status -eq [System.Management.Automation.SignatureStatus]::Valid
    ) "Windows did not accept the in-window timestamp after publisher expiry (status: $($signature.Status))."
    & $script:validatorPath `
      -InstallerPath $inWindowFixture.Path `
      -ExpectedSignerThumbprint $inWindowFixture.Certificate.Thumbprint
    Write-Host "Windows accepted the trusted in-window timestamp after the publisher certificate expired."
  } finally {
    Set-TestClock -Time $script:originalClock
    $clockMayHaveChanged = $false
  }

  Write-Host "Verified real Authenticode signatures and trusted timestamps before, after, and inside the publisher validity window."
} finally {
  if ($clockMayHaveChanged) {
    Set-TestClock -Time $script:originalClock
  }
  if ($publisherStore) {
    foreach ($thumbprint in $publisherThumbprints) {
      $publisherCertificate = $certificates |
        Where-Object { $_.Thumbprint -eq $thumbprint } |
        Select-Object -First 1
      if ($publisherCertificate) {
        $publisherStore.Remove($publisherCertificate)
      }
    }
    $publisherStore.Dispose()
  }
  if ($rootStore) {
    foreach ($thumbprint in $rootThumbprints) {
      $rootCertificate = $certificates |
        Where-Object { $_.Thumbprint -eq $thumbprint } |
        Select-Object -First 1
      if ($rootCertificate) {
        $rootStore.Remove($rootCertificate)
      }
    }
    $rootStore.Dispose()
  }
  foreach ($certificate in $certificates) {
    $certificate.Dispose()
  }
  Remove-Item -LiteralPath $testDirectory -Recurse -Force -ErrorAction SilentlyContinue
}
