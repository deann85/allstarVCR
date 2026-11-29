#Requires -Version 5.1
<#
.SYNOPSIS
  Builds the allstarVCR Node Builder installer (windows\dist\allstarVCR-NodeBuilder-Setup-<version>.exe),
  with the official Raspberry Pi Imager installer bundled. Signs it with Azure Trusted Signing
  (Artifact Signing) when -Sign is given.

.EXAMPLE
  # Unsigned test build
  .\windows\build-installer.ps1 -Version 1.0.0

.EXAMPLE
  # Signed release build (run `az login` first)
  .\windows\build-installer.ps1 -Version 1.0.0 -Sign `
    -Endpoint https://eus.codesigning.azure.net -AccountName myaccount -CertificateProfile myprofile `
    -Publisher "Your Name As On The Certificate"

.NOTES
  Needs: Inno Setup 6 (winget install JRSoftware.InnoSetup).
  Signing also needs: Trusted Signing Client Tools (winget install Microsoft.Azure.TrustedSigningClientTools)
  and an Azure login the signing account trusts (az login, or AZURE_CLIENT_ID/SECRET/TENANT_ID env vars).
#>
param(
  [string]$Version = '1.0.0',
  [string]$Publisher = 'allstarVCR',
  # Official Imager installer. Default: newest imager_*.exe in your Downloads folder.
  [string]$ImagerSetup,
  [switch]$Sign,
  [string]$Endpoint,
  [string]$AccountName,
  [string]$CertificateProfile
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$Win = $PSScriptRoot
$Root = Split-Path -Parent $Win
$Build = Join-Path $Win 'installer\build'
$Stage = Join-Path $Build 'stage'
$Dist = Join-Path $Win 'dist'

function Find-First([string[]]$Patterns) {
  foreach ($p in $Patterns) {
    $hit = Get-ChildItem -Path $p -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
    if ($hit) { return $hit.FullName }
  }
  return $null
}

# ---------------------------------------------------------------- tools
$Iscc = Find-First @(
  "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
  "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe")
if (-not $Iscc) { throw 'Inno Setup 6 not found. Install it: winget install JRSoftware.InnoSetup' }

# ---------------------------------------------------------------- Raspberry Pi Imager installer
if (-not $ImagerSetup) {
  $ImagerSetup = Get-ChildItem "$env:USERPROFILE\Downloads" -Filter 'imager_*.exe' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $ImagerSetup -or -not (Test-Path $ImagerSetup)) {
  throw 'Raspberry Pi Imager installer not found. Download it from https://www.raspberrypi.com/software/ and pass -ImagerSetup <path>.'
}
$sig = Get-AuthenticodeSignature $ImagerSetup
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Raspberry Pi') {
  throw "$ImagerSetup is not validly signed by Raspberry Pi ($($sig.Status)). Download a fresh copy."
}
# Bundle it under a clean name (downloads are often called "imager_2.0.12 (1).exe").
# The Node Builder needs Imager 2.0+ (--cli --first-run-script). A valid Raspberry Pi signature also
# matches old 1.x installers, so check the bundled installer's own version, not the one installed here.
$vi = (Get-Item $ImagerSetup).VersionInfo
$imagerVer = ''
foreach ($v in $vi.ProductVersion, $vi.FileVersion) {
  if ($v -and $v -match '(\d+)\.(\d+)(\.\d+)?') { $imagerVer = $Matches[0]; break }
}
if (-not $imagerVer) {
  throw "Cannot read the version of $ImagerSetup. Download Raspberry Pi Imager 2.0 or newer and pass -ImagerSetup <path>."
}
if ([int]($imagerVer.Split('.')[0]) -lt 2) {
  throw "$ImagerSetup is Raspberry Pi Imager $imagerVer; the Node Builder needs 2.0 or newer. Download the current one from https://www.raspberrypi.com/software/."
}
Write-Host "Imager installer: $ImagerSetup (v$imagerVer, signed by Raspberry Pi)"

# ---------------------------------------------------------------- stage files
if (Test-Path $Build) { Remove-Item $Build -Recurse -Force }
New-Item -ItemType Directory -Force $Stage, $Dist | Out-Null
$imagerStaged = Join-Path $Build "rpi-imager-setup-$imagerVer.exe"
Copy-Item $ImagerSetup $imagerStaged

# App payload: committed files only (git archive HEAD), as build-package.sh does. Never the working
# tree: that can hold .env.local, keys, backend/data/ and old dist/ or repo/ builds.
$git = Get-Command git -ErrorAction SilentlyContinue
if (-not $git) { throw 'git not found. Install Git for Windows (winget install Git.Git); the payload is built from the last commit.' }
& git -C $Root rev-parse --verify HEAD *> $null
if ($LASTEXITCODE) { throw "$Root is not a git checkout with a commit; the payload is built with git archive." }
$dirty = & git -C $Root status --porcelain -- backend frontend deploy install.sh setup.sh .env.example
if ($dirty) { Write-Warning 'Uncommitted changes are NOT included (payload = last commit).' }
$payload = Join-Path $Stage 'allstarvcr-app.tar.gz'
# No line-ending conversion: scripts that run on the Pi must keep LF even if core.autocrlf is set.
& git -C $Root -c core.autocrlf=false -c core.eol=lf archive --format=tar.gz -o $payload HEAD
if ($LASTEXITCODE) { throw "git archive failed ($LASTEXITCODE)" }
$tar = "$env:SystemRoot\System32\tar.exe"
$listing = & $tar -tzf $payload
$bad = $listing | Where-Object {
  $_ -match '(^|/)\.env(\..*)?$' -and $_ -notmatch '(^|/)\.env\.example$' -or
  $_ -match '^(backend/)?data/' -or $_ -match '\.(pem|key|p12|pfx)$' -or $_ -match '(^|/)id_(rsa|ed25519|ecdsa)' -or
  $_ -match '^(windows/dist|windows/installer/build|repo|dist)/'
}
if ($bad) { throw "refusing: secret, data or build files are committed and would be shipped:`n$($bad -join "`n")" }
foreach ($need in 'setup.sh', 'install.sh', 'deploy/pi-firstboot.sh', 'backend/server.js') {
  if ($listing -notcontains $need) { throw "payload is missing $need" }
}
# Scripts that run on the Pi must have Linux line endings.
$crlf = Get-ChildItem $Root -Recurse -File -Include *.sh, *.template -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch '\\(node_modules|dist|build)\\' -and [IO.File]::ReadAllText($_.FullName).Contains("`r") }
if ($crlf) { throw "These files have Windows line endings and would fail on the Pi:`n$($crlf.FullName -join "`n")" }

Copy-Item (Join-Path $Win 'NodeBuilder.ps1'), (Join-Path $Win 'Start-NodeBuilder.cmd'),
  (Join-Path $Win 'firstrun.sh.template'), (Join-Path $Win 'README.md'), (Join-Path $Win 'allstarvcr.ico') $Stage
Set-Content (Join-Path $Stage 'VERSION.txt') $Version -Encoding ASCII

# ---------------------------------------------------------------- signing setup
$isccArgs = @(
  "/DStageDir=$Stage", "/DImagerSetup=$imagerStaged", "/DAppVersion=$Version",
  "/DAppPublisher=$Publisher", "/DOutputDir=$Dist")

if ($Sign) {
  if (-not ($Endpoint -and $AccountName -and $CertificateProfile)) {
    throw '-Sign needs -Endpoint, -AccountName and -CertificateProfile (from your Trusted Signing account in the Azure portal).'
  }
  $signtool = Find-First @(
    "$env:LOCALAPPDATA\Microsoft\MicrosoftTrustedSigningClientTools\*\signtool.exe",
    "$env:LOCALAPPDATA\Microsoft\MicrosoftArtifactSigningClientTools\*\signtool.exe",
    "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\signtool.exe")
  $dlib = Find-First @(
    "$env:LOCALAPPDATA\Microsoft\MicrosoftTrustedSigningClientTools\Azure.CodeSigning.Dlib.dll",
    "$env:LOCALAPPDATA\Microsoft\MicrosoftTrustedSigningClientTools\*\Azure.CodeSigning.Dlib.dll",
    "$env:LOCALAPPDATA\Microsoft\MicrosoftArtifactSigningClientTools\Azure.CodeSigning.Dlib.dll",
    "$env:LOCALAPPDATA\Microsoft\MicrosoftArtifactSigningClientTools\*\Azure.CodeSigning.Dlib.dll",
    "$env:ProgramFiles\Microsoft\*Signing*\*\Azure.CodeSigning.Dlib.dll")
  if (-not $signtool) { throw 'signtool.exe not found. Install: winget install Microsoft.Azure.TrustedSigningClientTools' }
  if (-not $dlib) { throw 'Azure.CodeSigning.Dlib.dll not found. Install: winget install Microsoft.Azure.TrustedSigningClientTools' }

  $meta = Join-Path $Build 'signing-metadata.json'
  [ordered]@{ Endpoint = $Endpoint; CodeSigningAccountName = $AccountName; CertificateProfileName = $CertificateProfile } |
    ConvertTo-Json | Set-Content $meta -Encoding ASCII
  $signArgs = @('sign', '/v', '/fd', 'SHA256', '/tr', 'http://timestamp.acs.microsoft.com', '/td', 'SHA256', '/dlib', $dlib, '/dmdf', $meta)

  Write-Host 'Signing NodeBuilder.ps1 ...'
  & $signtool @signArgs (Join-Path $Stage 'NodeBuilder.ps1')
  if ($LASTEXITCODE) { throw 'signtool failed on NodeBuilder.ps1. Are you logged in (az login) with the Trusted Signing Certificate Profile Signer role?' }

  # Inno Setup calls this for the setup .exe and its uninstaller; $q is a quote, $f the file.
  $isccArgs += '/DSIGN'
  $isccArgs += "/Sazsign=`$q$signtool`$q sign /v /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 /dlib `$q$dlib`$q /dmdf `$q$meta`$q `$f"
}

# ---------------------------------------------------------------- compile
& $Iscc @isccArgs (Join-Path $Win 'installer\NodeBuilder.iss')
if ($LASTEXITCODE) { throw "Inno Setup failed ($LASTEXITCODE)" }

$out = Join-Path $Dist "allstarVCR-NodeBuilder-Setup-$Version.exe"
$s = Get-AuthenticodeSignature $out
Write-Host ''
Write-Host "Built $out ($([Math]::Round((Get-Item $out).Length / 1MB, 1)) MB)"
Write-Host "Signature: $($s.Status) $(if ($s.SignerCertificate) { $s.SignerCertificate.Subject })"
Remove-Item $Build -Recurse -Force
