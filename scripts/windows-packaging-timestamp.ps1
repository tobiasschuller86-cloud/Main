function Invoke-WindowsBuildPackagesWithTimestampFallback {
  param(
    [Parameter(Mandatory = $true)]
    [string]$OutputDirectory,

    [Parameter(Mandatory = $true)]
    [bool]$Signed,

    [string[]]$TimestampServers = @(
      "http://timestamp.digicert.com",
      "http://timestamp.sectigo.com"
    )
  )

  $packageCommands = @(
    @(
      "--filter",
      "@workspace/tt-turnier",
      "run",
      "desktop:windows:installer:package",
      "--config.directories.output=$OutputDirectory"
    ),
    @(
      "--filter",
      "@workspace/tt-turnier",
      "run",
      "desktop:windows:zip:package",
      "--config.directories.output=$OutputDirectory"
    )
  )
  $attemptServers = @($null)
  if ($Signed) {
    $attemptServers = @($TimestampServers)
  }

  if ($Signed -and $attemptServers.Count -lt 1) {
    throw "Signed Windows packaging requires at least one configured timestamp authority."
  }

  for ($attemptIndex = 0; $attemptIndex -lt $attemptServers.Count; $attemptIndex++) {
    $timestampServer = $attemptServers[$attemptIndex]
    if ($Signed) {
      Write-Host "Packaging signed Windows builds with timestamp authority $timestampServer."
    }

    $retryWithFallback = $false
    foreach ($packageCommand in $packageCommands) {
      $arguments = @($packageCommand)
      if ($Signed) {
        $arguments += "--config.win.signtoolOptions.rfc3161TimeStampServer=$timestampServer"
      }

      $commandOutput = @(& pnpm @arguments 2>&1)
      $exitCode = $LASTEXITCODE
      $commandOutput | ForEach-Object { Write-Host "$_" }
      if ($exitCode -eq 0) {
        continue
      }

      $failureDetails = ($commandOutput | ForEach-Object { "$_" }) -join "`n"
      $timestampUnavailable = $failureDetails -match (
        "(?i)(timestamp.{0,80}(server|authority|service).{0,80}(unavailable|could not|cannot|unable|failed|timeout|timed out|invalid response|not be reached)|" +
        "(server|authority|service).{0,80}timestamp.{0,80}(unavailable|could not|cannot|unable|failed|timeout|timed out|invalid response|not be reached)|" +
        "0x80072(?:ee2|efe|efd|ee7))"
      )

      if (-not $Signed -or -not $timestampUnavailable) {
        throw "Windows package command failed with exit code $exitCode. $failureDetails"
      }

      if ($attemptIndex -lt ($attemptServers.Count - 1)) {
        Write-Warning "Timestamp authority $timestampServer failed temporarily; retrying the complete Windows build with $($attemptServers[$attemptIndex + 1])."
        $retryWithFallback = $true
        break
      }

      throw "Windows signing failed because no configured timestamp authority could provide a timestamp. No signed build will be published. $failureDetails"
    }

    if (-not $retryWithFallback) {
      return
    }

    if (Test-Path -LiteralPath $OutputDirectory) {
      Get-ChildItem -LiteralPath $OutputDirectory -Force |
        Remove-Item -Recurse -Force
    }
    New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
  }

  throw "Windows signing failed because no configured timestamp authority could provide a timestamp. No signed build will be published."
}
