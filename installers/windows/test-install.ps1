# SPDX-License-Identifier: Apache-2.0

param([string]$PreviousBinary)

# Run the installer's failure paths without modifying the user's install or PATH.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'install.ps1') -Help 6>$null
$testDirectory = Join-Path ([System.IO.Path]::GetTempPath()) "solo-installer-test-$([guid]::NewGuid())"
$null = New-Item -ItemType Directory -Path $testDirectory

function Assert-Fails([scriptblock]$Action, [string]$Expected) {
  try {
    & $Action
  } catch {
    if ($_.Exception.Message -notlike "*$Expected*") { throw }
    return
  }
  throw "Expected an error containing '$Expected'"
}

try {
  # Exercise the real bundle download and verification control flow with a known cosign version.
  function cosign {}
  function Invoke-Native([string]$FilePath, [string[]]$Arguments) {
    if ($FilePath -ne 'cosign' -or $Arguments[0] -ne 'version') { throw 'unexpected verification call' }
    return [pscustomobject]@{Output = 'GitVersion: v2.4.2'; ExitCode = 0}
  }
  $checksums = Join-Path $testDirectory 'SHA256SUMS'
  Set-Content -LiteralPath $checksums -Value 'test'
  $releaseBaseUrl = ([uri]::new($testDirectory, [UriKind]::Absolute)).AbsoluteUri.TrimEnd('/')
  $releaseVersion = 'latest'
  $assets = Join-Path $testDirectory 'latest/download'
  $null = New-Item -ItemType Directory -Path $assets
  Test-ChecksumsSignature $checksums $testDirectory

  $releaseBaseUrl = 'https://example.invalid/releases'
  function Start-Sleep {}
  function Invoke-WebRequest {
    $errorResponse = [Exception]::new("download failed: $status")
    if ($status) {
      Add-Member -InputObject $errorResponse -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{StatusCode = $status})
    }
    throw $errorResponse
  }
  $status = [Net.HttpStatusCode]::NotFound
  Test-ChecksumsSignature $checksums $testDirectory

  foreach ($status in @([Net.HttpStatusCode]::Forbidden, [Net.HttpStatusCode]::ServiceUnavailable, $null)) {
    Assert-Fails { Test-ChecksumsSignature $checksums $testDirectory } 'download failed'
  }

  # Simulate the staged executable disappearing after its version check but before the final rename.
  function Invoke-Native([string]$FilePath, [string[]]$Arguments) {
    Remove-Item -LiteralPath $FilePath -Force
    return [pscustomobject]@{Output = 'Version: test'; ExitCode = 0}
  }
  $prefix = Join-Path $testDirectory 'bin'
  $null = New-Item -ItemType Directory -Path $prefix
  $target = Join-Path $prefix 'solo.exe'
  $download = Join-Path $testDirectory 'download.exe'
  if ($PreviousBinary) {
    Copy-Item -LiteralPath $PreviousBinary -Destination $target
  } else {
    Set-Content -LiteralPath $target -Value 'previous install'
  }
  Set-Content -LiteralPath $download -Value 'replacement'
  $previousHash = (Get-FileHash -LiteralPath $target).Hash
  Push-Location $testDirectory
  try {
    $failed = $false
    try {
      Install-Binary $download 'bin'
    } catch [System.IO.FileNotFoundException] {
      $failed = $true
    }
  } finally {
    Pop-Location
  }
  if (-not $failed -or (Get-FileHash -LiteralPath $target).Hash -ne $previousHash) {
    throw 'The failed replacement did not leave the original executable at its install path'
  }
  if ($PreviousBinary) {
    & $target --version
    if ($LASTEXITCODE -ne 0) { throw "Restored solo --version exited with $LASTEXITCODE" }
  }

  # If another installer claims solo.exe in the meantime, preserve both its binary and our backup.
  function Invoke-Native { return [pscustomobject]@{Output = 'Version: test'; ExitCode = 0} }
  function Move-Item([string]$LiteralPath, [string]$Destination) {
    Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination
    if ($LiteralPath -eq $target) {
      Set-Content -LiteralPath $target -Value 'concurrent install'
    }
  }
  Assert-Fails { Install-Binary $download $prefix } 'Could not restore the previous binary from'
  $backup = @(Get-ChildItem -LiteralPath $prefix -Filter '.solo.backup.*.exe' -Force)
  if ($backup.Count -ne 1 -or (Get-FileHash -LiteralPath $backup[0].FullName).Hash -ne $previousHash) {
    throw 'The original executable was lost after rollback failed'
  }
  if ((Get-Content -LiteralPath $target -Raw).Trim() -ne 'concurrent install') {
    throw 'Rollback overwrote the competing installation'
  }
  Remove-Item -LiteralPath Function:Move-Item

  Push-Location $testDirectory
  try {
    $installed = Install-Binary $download 'bin'
    if ((Get-FileHash -LiteralPath $installed).Hash -ne (Get-FileHash -LiteralPath $download).Hash) {
      throw 'The relative-prefix install did not place the replacement at the target'
    }
    if (-not (Test-Path -LiteralPath $backup[0].FullName)) { throw 'Cleanup removed the recovery copy' }
  } finally {
    Pop-Location
  }
  Write-Host 'Installer failure-path tests passed'
} finally {
  Remove-Item -LiteralPath $testDirectory -Recurse -Force
}
