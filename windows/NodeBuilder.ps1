#Requires -Version 5.1
<#
.SYNOPSIS
  allstarVCR Node Builder: writes a ready-to-run AllStarLink 3 + allstarVCR card for a Raspberry Pi.

.DESCRIPTION
  Fill in the form (callsign, node number and password, Wi-Fi, logins), pick the SD card and click
  Write. The program downloads the official AllStarLink Pi image, checks its SHA-256, and writes it
  with the official Raspberry Pi Imager (command-line mode), adding a first-boot script that sets
  up the login, Wi-Fi, the AllStarLink node and the allstarVCR dashboard. Put the card in the Pi,
  power it on, and wait about 30-45 minutes.

  Start it with Start-NodeBuilder.cmd (asks for administrator rights, which Imager needs to write
  disks). Requires Raspberry Pi Imager 2.0 or later: https://www.raspberrypi.com/software/

.PARAMETER TlsSelfTest
  No GUI: makes an https certificate for nodetest.local and checks it with Windows' certificate
  engine. As administrator it also trusts the test root for a moment (then removes it) to check that
  the certificate can't be used for other names. Run: powershell -ExecutionPolicy Bypass -File NodeBuilder.ps1 -TlsSelfTest

.PARAMETER SelfTest
  No GUI: read settings from -SettingsJson and write the generated firstrun.sh to -OutFile.
  Used by the project's tests (runs on any OS with PowerShell 7).
#>
param(
  [switch]$SelfTest,
  [switch]$TlsSelfTest,
  [string]$SettingsJson,
  [string]$OutFile
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$Script:Here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$Script:ManifestUrl = 'https://repo.allstarlink.org/images/pi/latest.json'
$Script:ImagerUrl = 'https://www.raspberrypi.com/software/'
$Script:PortalUrl = 'https://allstarlink.org/'
$Script:NodeSettingsUrl = 'https://allstarlink.org/portal/nodes.php'   # needs a portal login first
# The allstarVCR PC installer (USB drive for an old 64-bit PC): { name, version, url, sha256, size, released }
$Script:PcManifestUrl = 'https://allstarvcr.com/download/pc-installer.json'
# What is being made: a Raspberry Pi SD card, or a USB drive that installs a PC (Update-Target).
$Script:Pc = $false
$Script:Noun = 'SD card'
$Script:MinDriveBytes = 7GB

# =============================================================================================
# Pure helpers (no GUI; covered by -SelfTest)
# =============================================================================================

$Script:NodeTypes = [ordered]@{
  'hotspot'       = 'Hotspot / simplex radio, with telemetry tones'
  'hotspot-quiet' = 'Hotspot / simplex radio, no telemetry tones'
  'repeater'      = 'Repeater (full duplex)'
  'hub'           = 'Hub, no radio attached'
}

$Script:TimeZones = @(
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles',
  'America/Anchorage', 'Pacific/Honolulu', 'America/Puerto_Rico', 'America/Halifax', 'America/St_Johns',
  'America/Toronto', 'America/Vancouver', 'America/Mexico_City', 'Europe/London', 'Europe/Dublin',
  'Europe/Berlin', 'Europe/Paris', 'Europe/Amsterdam', 'Australia/Sydney', 'Australia/Perth',
  'Pacific/Auckland', 'Asia/Manila', 'Asia/Tokyo', 'UTC'
)

function Get-DefaultTimeZone {
  $map = @{
    'Eastern Standard Time' = 'America/New_York'; 'Central Standard Time' = 'America/Chicago'
    'Mountain Standard Time' = 'America/Denver'; 'US Mountain Standard Time' = 'America/Phoenix'
    'Pacific Standard Time' = 'America/Los_Angeles'; 'Alaskan Standard Time' = 'America/Anchorage'
    'Hawaiian Standard Time' = 'Pacific/Honolulu'; 'Atlantic Standard Time' = 'America/Halifax'
    'Newfoundland Standard Time' = 'America/St_Johns'; 'GMT Standard Time' = 'Europe/London'
    'W. Europe Standard Time' = 'Europe/Berlin'; 'Romance Standard Time' = 'Europe/Paris'
    'AUS Eastern Standard Time' = 'Australia/Sydney'; 'W. Australia Standard Time' = 'Australia/Perth'
    'New Zealand Standard Time' = 'Pacific/Auckland'; 'Singapore Standard Time' = 'Asia/Manila'
    'Tokyo Standard Time' = 'Asia/Tokyo'; 'UTC' = 'UTC'
  }
  try { $id = [TimeZoneInfo]::Local.Id } catch { $id = '' }
  if ($map.ContainsKey($id)) { return $map[$id] }
  if ($id -match '^[A-Za-z_]+/[A-Za-z_]+') { return $id }  # already IANA (PowerShell 7 on Linux/macOS)
  return 'America/Chicago'
}

function New-Secret([int]$Length = 24) {
  $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'.ToCharArray()
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $bytes = New-Object byte[] ($Length * 2)
  $rng.GetBytes($bytes)
  $sb = New-Object System.Text.StringBuilder
  foreach ($b in $bytes) {
    if ($b -lt (256 - (256 % $chars.Length))) { [void]$sb.Append($chars[$b % $chars.Length]) }
    if ($sb.Length -ge $Length) { break }
  }
  while ($sb.Length -lt $Length) { [void]$sb.Append('x') }
  return $sb.ToString()
}

# WPA2 pre-shared key = PBKDF2-HMAC-SHA1(passphrase, ssid, 4096, 32 bytes), as Raspberry Pi Imager does,
# so the plain Wi-Fi password never goes on the card.
# Implemented by hand: .NET's Rfc2898DeriveBytes rejects salts under 8 bytes, but SSIDs can be 1-32 bytes.
function Get-WifiPsk([string]$Ssid, [string]$Passphrase) {
  $hmac = New-Object System.Security.Cryptography.HMACSHA1(, [Text.Encoding]::UTF8.GetBytes($Passphrase))
  $salt = [Text.Encoding]::UTF8.GetBytes($Ssid)
  $out = New-Object System.Collections.Generic.List[byte]
  foreach ($block in 1, 2) {
    $u = $hmac.ComputeHash([byte[]]($salt + [byte[]](0, 0, 0, $block)))
    $t = [byte[]]$u.Clone()
    for ($i = 1; $i -lt 4096; $i++) {
      $u = $hmac.ComputeHash($u)
      for ($j = 0; $j -lt $t.Length; $j++) { $t[$j] = $t[$j] -bxor $u[$j] }
    }
    $out.AddRange($t)
  }
  $hmac.Dispose()
  return (($out.GetRange(0, 32) | ForEach-Object { $_.ToString('x2') }) -join '')
}

# Bash single-quoted literal: 'it'\''s'
function ConvertTo-ShQuote([string]$Value) {
  if ($null -eq $Value) { $Value = '' }
  return "'" + $Value.Replace("'", "'\''") + "'"
}

# True when settings object $s has property $Name set (settings JSON for -SelfTest may lack newer ones).
function Test-Setting($s, [string]$Name) { [bool]($s.PSObject.Properties[$Name] -and $s.$Name) }

# The 44Net Connect WireGuard config to put on the card: the portal's config with the private key filled
# in. Throws a message for the form when something is missing. (The Pi checks it again, strictly, in
# bin/wg44.sh: only known settings, no PostUp-style commands.)
function Get-Wg44Config([string]$Config, [string]$Key) {
  $t = ("$Config" -replace "`r`n?", "`n").Trim()
  $k = "$Key".Trim()
  $keyRe = '^[A-Za-z0-9+/]{43}=$'
  if (-not $t) { throw 'Paste the WireGuard config from the 44Net Connect portal' }
  if ($t.Length -gt 4000) { throw 'That is too long for a WireGuard config' }
  if ($t -notmatch '(?im)^\s*\[Interface\]' -or $t -notmatch '(?im)^\s*\[Peer\]') { throw 'That is not a WireGuard config (it needs [Interface] and [Peer])' }
  if ($t -notmatch '(?im)^\s*Address\s*=.*\b44\.\d+\.\d+\.\d+/') { throw 'The config has no 44.x.x.x address: is it from the 44Net Connect portal?' }
  if ($t -match '(?im)^\s*(PostUp|PostDown|PreUp|PreDown|Table|SaveConfig)\s*=') { throw 'The config has PostUp/Table-style lines, which are not allowed: paste it exactly as the portal gives it' }
  $ph = '(?im)^\s*PrivateKey\s*=\s*\S*(REPLACE|YOUR)\S*\s*$'
  if ($t -match $ph) {
    if ($k -notmatch $keyRe) { throw 'Paste the tunnel''s private key (44 characters ending in =, shown once in the portal)' }
    $t = [regex]::Replace($t, $ph, "PrivateKey = $k")
  } elseif ($k) {
    if ($k -notmatch $keyRe) { throw 'The private key should be 44 characters ending in =' }
    $t = [regex]::Replace($t, '(?im)^\s*PrivateKey\s*=.*$', "PrivateKey = $k")
  }
  if ($t -notmatch '(?im)^\s*PrivateKey\s*=\s*[A-Za-z0-9+/]{43}=\s*$') { throw 'The config has no private key: paste it in the Private key box' }
  return "$t`n"
}

# Returns a hashtable of field -> error message (empty when valid).
function Test-NodeSettings($s) {
  $e = [ordered]@{}
  $cs = "$($s.Callsign)".Trim().ToUpper()
  if ($cs -notmatch '^[A-Z0-9]{3,8}$' -or $cs -notmatch '[0-9]' -or $cs -notmatch '[A-Z]' -or $cs -eq 'N0CALL') {
    $e.Callsign = 'Callsign: 3-8 letters and digits (no /suffix)'
  }
  $n = "$($s.NodeNumber)".Trim()
  if ($n -notmatch '^[0-9]{4,6}$' -or [int]$n -lt 1000) {
    $e.NodeNumber = 'Node number: 4-6 digits (1000-1999 are private nodes)'
  } elseif ([int]$n -ge 2000 -and $n.StartsWith('1')) {
    $e.NodeNumber = 'Registered node numbers cannot start with 1'
  } elseif ([int]$n -ge 2000 -and "$($s.NodePassword)" -notmatch '^[0-9A-Za-z_-]{6,}$') {
    $e.NodePassword = 'Node password (from the AllStarLink portal): letters, digits, _ or -, 6+ characters'
  }
  if (-not $Script:NodeTypes.Contains("$($s.NodeType)")) { $e.NodeType = 'Pick a node type' }
  if ("$($s.Description)".Length -gt 80 -or "$($s.Description)" -match '[\r\n]') { $e.Description = 'Description: up to 80 characters' }
  if ("$($s.Location)".Length -gt 60 -or "$($s.Location)" -match '[\r\n]') { $e.Location = 'Location: up to 60 characters' }
  if ("$($s.TimeZone)" -notmatch '^(UTC|[A-Za-z_]+(/[A-Za-z0-9_+-]+){1,2})$') { $e.TimeZone = 'Time zone: an IANA name such as America/Chicago' }
  if ("$($s.Hostname)" -notmatch '^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$') { $e.Hostname = 'Hostname: letters, digits and - (e.g. node12345)' }
  if ("$($s.User)" -notmatch '^[a-z_][a-z0-9_-]{0,31}$' -or $s.User -in @('root', 'asterisk', 'admin')) {
    $e.User = 'Pi username: lowercase letters/digits (not root, asterisk or admin); "asl" is recommended'
  }
  if ("$($s.Password)".Length -lt 8 -or "$($s.Password)" -match '[\r\n]') { $e.Password = 'Pi password: at least 8 characters' }
  if ($s.UseWifi) {
    $ssidBytes = [Text.Encoding]::UTF8.GetByteCount("$($s.WifiSsid)")
    if ($ssidBytes -lt 1 -or $ssidBytes -gt 32 -or "$($s.WifiSsid)" -match '[\r\n]') { $e.WifiSsid = 'Wi-Fi name: 1-32 characters' }
    if ("$($s.WifiPassword)".Length -lt 8 -or "$($s.WifiPassword)".Length -gt 63) { $e.WifiPassword = 'Wi-Fi password: 8-63 characters' }
    if ("$($s.WifiCountry)" -notmatch '^[A-Z]{2}$') { $e.WifiCountry = 'Wi-Fi country: 2-letter code such as US' }
  }
  if ("$($s.DashUser)" -notmatch '^[^\s:]{1,32}$') { $e.DashUser = 'Dashboard login: 1-32 characters, no spaces or ":"' }
  if ("$($s.DashPassword)".Length -lt 8 -or "$($s.DashPassword)".Length -gt 128 -or "$($s.DashPassword)" -match '[\r\n]' -or
      "$($s.DashPassword)" -in @('change-me', 'changeme')) { $e.DashPassword = 'Dashboard password: at least 8 characters' }
  if (Test-Setting $s 'UseWg44') {
    try { [void](Get-Wg44Config $s.Wg44Config $s.Wg44Key) } catch { $e.Wg44Config = "44Net Connect: $($_.Exception.Message)" }
  }
  $ip = 0
  # Empty (older saved settings, other callers) means AllStarLink's standard 4569.
  if ("$($s.IaxPort)" -and (-not [int]::TryParse("$($s.IaxPort)", [ref]$ip) -or $ip -lt 1024 -or $ip -gt 65535 -or $ip -in @(5038, 9090))) {
    $e.IaxPort = 'AllStar port: 1024-65535 (4569 is the standard one), not 5038 or 9090'
  }
  $p = 0
  if (-not [int]::TryParse("$($s.AppPort)", [ref]$p) -or $p -lt 1024 -or $p -gt 65535 -or $p -in @(4569, 5038, 9090)) {
    $e.AppPort = 'Dashboard port: 1024-65535, not 4569, 5038 or 9090 (used by Asterisk/Cockpit)'
  }
  return $e
}

# The settings as KEY='value' lines (bash single quotes): the same lines go into a Pi card's
# firstrun.sh and into a PC drive's settings slot. $Tls (optional, from New-NodeTls): the node's https
# certificate and key, base64 so they survive quoting.
function New-SettingsLines($s, [string]$AmiSecret, $Tls = $null) {
  $b64 = { param($t) if ($t) { [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($t)) } else { '' } }
  $psk = ''
  if ($s.UseWifi) { $psk = Get-WifiPsk $s.WifiSsid $s.WifiPassword }
  $vars = [ordered]@{
    FR_HOSTNAME         = $s.Hostname
    FR_USER             = $s.User
    FR_PASSWORD         = $s.Password
    FR_WIFI_SSID        = $(if ($s.UseWifi) { $s.WifiSsid } else { '' })
    FR_WIFI_PSK         = $psk
    FR_WIFI_COUNTRY     = $s.WifiCountry
    FR_WIFI_HIDDEN      = $(if ($s.UseWifi -and $s.WifiHidden) { '1' } else { '0' })
    FR_TIMEZONE         = $s.TimeZone
    FR_KEYMAP           = $(if ($s.Keymap) { $s.Keymap } else { 'us' })
    AV_CALLSIGN         = "$($s.Callsign)".Trim().ToUpper()
    AV_NODE_NUMBER      = "$($s.NodeNumber)".Trim()
    AV_NODE_PASSWORD    = $(if ([int]$s.NodeNumber -ge 2000) { $s.NodePassword } else { '' })
    AV_NODE_TYPE        = $s.NodeType
    AV_NODE_DESCRIPTION = $s.Description
    AV_NODE_LOCATION    = $s.Location
    AV_TIMEZONE         = $s.TimeZone
    AV_AMI_SECRET       = $AmiSecret
    AV_DASH_USER        = $s.DashUser
    AV_DASH_PASSWORD    = $s.DashPassword
    AV_APP_PORT         = "$($s.AppPort)"
    AV_AUTO_UPDATES     = $(if ($s.AutoUpdates) { 'yes' } else { 'no' })
    AV_TLS_CERT         = $(if ($Tls) { & $b64 $Tls.CertPem } else { '' })
    AV_TLS_KEY          = $(if ($Tls) { & $b64 $Tls.KeyPem } else { '' })
    AV_TLS_CA           = $(if ($Tls) { & $b64 $Tls.CaPem } else { '' })
    AV_REG_IAX          = $(if (Test-Setting $s 'RegIax') { '1' } else { '' })
    AV_IAX_PORT         = $(if ("$($s.IaxPort)" -and [int]$s.IaxPort -ne 4569) { "$([int]$s.IaxPort)" } else { '' })
    AV_WG44_CONF        = $(if (Test-Setting $s 'UseWg44') { & $b64 (Get-Wg44Config $s.Wg44Config $s.Wg44Key) } else { '' })
  }
  return @(foreach ($k in $vars.Keys) { "$k=$(ConvertTo-ShQuote ([string]$vars[$k]))" })
}

# Builds the firstrun.sh text (LF line endings) from the template, the settings and the app payload.
function New-FirstRunScript($s, [string]$TemplatePath, [string]$PayloadPath, [string]$AmiSecret, $Tls = $null) {
  $tpl = [IO.File]::ReadAllText($TemplatePath) -replace "`r`n", "`n"
  $lines = New-SettingsLines $s $AmiSecret $Tls
  $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($PayloadPath))
  $wrapped = ($b64 -split '(.{76})' | Where-Object { $_ }) -join "`n"
  $out = $tpl.Replace('#__SETTINGS__', ($lines -join "`n")).Replace('#__PAYLOAD__', $wrapped)
  if ($out.Contains('#__')) { throw 'firstrun template still has an unfilled #__ marker' }
  return $out
}

function Write-LfFile([string]$Path, [string]$Text) {
  [IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

# ---------------------------------------------------------------------------------------------
# HTTPS without browser warnings, for this PC: a certificate authority (CA) that may ONLY vouch for
# <hostname>.local (an X.509 name constraint; every IP address is excluded too), the node's
# certificate signed by it, and the CA's public certificate for the Windows trust store. The CA's
# private key only ever exists in memory here and is never saved, so nothing can sign anything else
# with it later. Needs .NET Framework 4.7.2+ (Windows 10 1803 and later).
# ---------------------------------------------------------------------------------------------

# DER: tag, length, content.
function ConvertTo-Der([int]$Tag, [byte[]]$Content) {
  if ($null -eq $Content) { $Content = New-Object byte[] 0 }
  $n = $Content.Length
  if ($n -lt 128) { $len = [byte[]]@($n) }
  elseif ($n -lt 256) { $len = [byte[]]@(0x81, $n) }
  else { $len = [byte[]]@(0x82, ($n -shr 8), ($n -band 0xff)) }
  $out = New-Object byte[] (1 + $len.Length + $n)
  $out[0] = [byte]$Tag
  [Array]::Copy($len, 0, $out, 1, $len.Length)
  [Array]::Copy($Content, 0, $out, 1 + $len.Length, $n)
  return , $out
}

function Join-Bytes {
  $list = New-Object System.Collections.Generic.List[byte]
  foreach ($a in $args) { $list.AddRange([byte[]]$a) }
  return , $list.ToArray()
}

# NameConstraints (RFC 5280 4.2.1.10): permitted DNS name <Fqdn> (and its subdomains); excluded all
# IPv4 and IPv6 addresses.
function New-NameConstraintsExtension([string]$Fqdn) {
  $dns = ConvertTo-Der 0x82 ([Text.Encoding]::ASCII.GetBytes($Fqdn))          # [2] dNSName
  $permitted = ConvertTo-Der 0xA0 (ConvertTo-Der 0x30 $dns)                   # [0] { GeneralSubtree }
  $ip4 = ConvertTo-Der 0x30 (ConvertTo-Der 0x87 (New-Object byte[] 8))         # [7] 0.0.0.0/0
  $ip6 = ConvertTo-Der 0x30 (ConvertTo-Der 0x87 (New-Object byte[] 32))        # [7] ::/0
  $excluded = ConvertTo-Der 0xA1 (Join-Bytes $ip4 $ip6)                        # [1] { ... }
  $nc = ConvertTo-Der 0x30 (Join-Bytes $permitted $excluded)
  return New-Object System.Security.Cryptography.X509Certificates.X509Extension('2.5.29.30', [byte[]]$nc, $true)
}

# An in-memory (ephemeral) key: never written to the Windows key store. The key name must be a real
# null: PowerShell turns $null into "" for string parameters, and "" makes Windows SAVE a key with an
# empty name. [NullString]::Value passes null through.
function New-EcKey([switch]$Exportable) {
  $p = New-Object System.Security.Cryptography.CngKeyCreationParameters
  if ($Exportable) { $p.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::AllowPlaintextExport }
  $k = [System.Security.Cryptography.CngKey]::Create([System.Security.Cryptography.CngAlgorithm]::ECDsaP256, [NullString]::Value, $p)
  if (-not $k.IsEphemeral) {
    try { $k.Delete() } catch { }
    throw 'Windows saved the key instead of keeping it in memory; stopping.'
  }
  return New-Object System.Security.Cryptography.ECDsaCng($k)
}

# Test builds before 2026-11-28 could leave one saved key with an empty name in the current user's
# key store (see New-EcKey). Deletes it if it is there. Returns $true when one was removed.
function Remove-StrayEmptyNameKey {
  try {
    $old = [System.Security.Cryptography.CngKey]::Open('')
  } catch { return $false }
  try {
    if ($old.Algorithm.Algorithm -like 'ECDSA*') { $old.Delete(); return $true }
  } catch { }
  return $false
}

function ConvertTo-Pem([string]$Label, [byte[]]$Der) {
  $b64 = [Convert]::ToBase64String($Der)
  $lines = for ($i = 0; $i -lt $b64.Length; $i += 64) { $b64.Substring($i, [Math]::Min(64, $b64.Length - $i)) }
  return "-----BEGIN $Label-----`n$($lines -join "`n")`n-----END $Label-----`n"
}

function New-Serial {
  $b = New-Object byte[] 16
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  $b[0] = ($b[0] -band 0x7F) -bor 0x01   # positive, no leading zero byte
  return , $b
}

# AuthorityKeyIdentifier { keyIdentifier [0] } pointing at $Issuer's subject key identifier, read from
# its raw extension (an OCTET STRING: 0x04, length, id).
function New-AkiExtension($Issuer) {
  $skiRaw = [byte[]](@($Issuer.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.14' })[0].RawData)
  $skiBytes = New-Object byte[] ($skiRaw.Length - 2)
  [Array]::Copy($skiRaw, 2, $skiBytes, 0, $skiBytes.Length)
  $aki = ConvertTo-Der 0x30 (ConvertTo-Der 0x80 $skiBytes)
  return New-Object System.Security.Cryptography.X509Certificates.X509Extension('2.5.29.35', [byte[]]$aki, $false)
}

# A certificate authority request: CA, may sign certificates (pathLen levels below it), and only for
# $Fqdn (name constraint).
function New-CaRequest([string]$Subject, $Key, [int]$PathLen, [string]$Fqdn) {
  $X = 'System.Security.Cryptography.X509Certificates'
  $req = New-Object "$X.CertificateRequest"($Subject, [System.Security.Cryptography.ECDsa]$Key, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
  $req.CertificateExtensions.Add((New-Object "$X.X509BasicConstraintsExtension"($true, $true, $PathLen, $true)))
  $req.CertificateExtensions.Add((New-Object "$X.X509KeyUsageExtension"(([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]'KeyCertSign, CrlSign'), $true)))
  $req.CertificateExtensions.Add((New-Object "$X.X509SubjectKeyIdentifierExtension"($req.PublicKey, $false)))
  $req.CertificateExtensions.Add((New-NameConstraintsExtension $Fqdn))
  return $req
}

# A certificate for $Name signed with the CA's key. $Ca is the CA certificate (public), $CaKey its key.
# Signs through X509SignatureGenerator rather than an issuer certificate holding the key: .NET
# Framework can't attach an in-memory (never saved) key to a certificate ("operation is not
# supported"), and this way the CA key is never attached to anything. Returns @{ Cert; Key }.
function New-LeafCert($Ca, $CaKey, [string]$Name, [int]$Days = 3650) {
  $X = 'System.Security.Cryptography.X509Certificates'
  $key = New-EcKey -Exportable
  $req = New-Object "$X.CertificateRequest"("CN=$Name", [System.Security.Cryptography.ECDsa]$key, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
  $req.CertificateExtensions.Add((New-Object "$X.X509BasicConstraintsExtension"($false, $false, 0, $true)))
  $req.CertificateExtensions.Add((New-Object "$X.X509KeyUsageExtension"([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature, $true)))
  $eku = New-Object System.Security.Cryptography.OidCollection
  [void]$eku.Add((New-Object System.Security.Cryptography.Oid('1.3.6.1.5.5.7.3.1')))   # serverAuth
  $req.CertificateExtensions.Add((New-Object "$X.X509EnhancedKeyUsageExtension"($eku, $false)))
  $san = New-Object "$X.SubjectAlternativeNameBuilder"
  $san.AddDnsName($Name)
  $req.CertificateExtensions.Add($san.Build())
  $req.CertificateExtensions.Add((New-Object "$X.X509SubjectKeyIdentifierExtension"($req.PublicKey, $false)))
  $req.CertificateExtensions.Add((New-AkiExtension $Ca))
  $now = [DateTimeOffset]::UtcNow
  $gen = [System.Security.Cryptography.X509Certificates.X509SignatureGenerator]::CreateForECDsa([System.Security.Cryptography.ECDsa]$CaKey)
  $cert = $req.Create($Ca.SubjectName, $gen, $now.AddDays(-1), $now.AddDays($Days), [byte[]](New-Serial))
  return @{ Cert = $cert; Key = $key }
}

# Everything for one node: root CA -> intermediate CA -> the node's certificate.
#   - The root is what this PC trusts. Windows does not apply name constraints on a root, so the
#     intermediate carries the constraint too, where every browser and Windows enforce it.
#   - Both CA keys live only in memory and are thrown away when this returns.
# Returns @{ Fqdn; CaPublic (root, no key); CaPem (root); CertPem (node + intermediate); KeyPem; Leaf }.
# -KeepCa: also returns Root, Intermediate and IntermediateKey, for the self-test only.
function New-NodeTls([string]$HostName, [switch]$KeepCa) {
  $X = 'System.Security.Cryptography.X509Certificates'
  $fqdn = "$($HostName.ToLower()).local"
  $now = [DateTimeOffset]::UtcNow
  $rootKey = New-EcKey
  $rootReq = New-CaRequest "CN=allstarVCR $fqdn root, O=allstarVCR (valid only for $fqdn)" $rootKey 1 $fqdn
  $rootGen = [System.Security.Cryptography.X509Certificates.X509SignatureGenerator]::CreateForECDsa([System.Security.Cryptography.ECDsa]$rootKey)
  $root = $rootReq.Create($rootReq.SubjectName, $rootGen, $now.AddDays(-2), $now.AddDays(3660), [byte[]](New-Serial))
  $intKey = New-EcKey
  $intReq = New-CaRequest "CN=allstarVCR $fqdn, O=allstarVCR (valid only for $fqdn)" $intKey 0 $fqdn
  $intReq.CertificateExtensions.Add((New-AkiExtension $root))
  $int = $intReq.Create($root.SubjectName, $rootGen, $now.AddDays(-2), $now.AddDays(3655), [byte[]](New-Serial))
  $rootKey.Dispose()
  $leaf = New-LeafCert $int $intKey $fqdn
  $keyDer = $leaf.Key.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob)
  $r = @{
    Fqdn     = $fqdn
    CaPublic = New-Object "$X.X509Certificate2"(, [byte[]]$root.RawData)
    CaPem    = ConvertTo-Pem 'CERTIFICATE' $root.RawData
    CertPem  = (ConvertTo-Pem 'CERTIFICATE' $leaf.Cert.RawData) + (ConvertTo-Pem 'CERTIFICATE' $int.RawData)
    KeyPem   = ConvertTo-Pem 'PRIVATE KEY' $keyDer
    Leaf     = $leaf.Cert
  }
  if ($KeepCa) { $r.Root = $root; $r.Intermediate = $int; $r.IntermediateKey = $intKey } else { $intKey.Dispose() }
  $leaf.Key.Dispose()
  return $r
}

# Trusts the node's CA on this PC (Local Machine > Trusted Root; needs administrator). Earlier CAs for
# the same name (cards written before for the same hostname) are kept, so a Pi still running an older
# card keeps working without a browser warning; each is valid only for that one name. Only the 4 most
# recent earlier ones are kept, so rewriting a card many times doesn't pile them up.
function Install-NodeCa($CaPublic, [string]$Fqdn) {
  $X = 'System.Security.Cryptography.X509Certificates'
  $store = New-Object "$X.X509Store"([System.Security.Cryptography.X509Certificates.StoreName]::Root, [System.Security.Cryptography.X509Certificates.StoreLocation]::LocalMachine)
  $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  try {
    $older = @($store.Certificates | Where-Object { $_.Subject -eq $CaPublic.Subject -and $_.Thumbprint -ne $CaPublic.Thumbprint } |
        Sort-Object NotBefore -Descending)
    if ($older.Count -gt 4) { foreach ($c in $older[4..($older.Count - 1)]) { $store.Remove($c) } }
    try { $CaPublic.FriendlyName = "allstarVCR $Fqdn" } catch { }
    $store.Add($CaPublic)
  } finally { $store.Close() }
}

# Chain check against $Ca without trusting it anywhere. Returns the problems ('' = valid; the CA being
# untrusted is expected and ignored).
# -Trusted: the root is in the Windows trust store (the self-test puts it there briefly), so the chain
# is checked exactly as a browser would. Windows only reports name-constraint violations then.
function Test-NodeChain($Leaf, $Root, $Intermediate, [switch]$Trusted) {
  $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain
  $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
  if (-not $Trusted) { $chain.ChainPolicy.VerificationFlags = [System.Security.Cryptography.X509Certificates.X509VerificationFlags]::AllowUnknownCertificateAuthority }
  [void]$chain.ChainPolicy.ExtraStore.Add($Root)
  [void]$chain.ChainPolicy.ExtraStore.Add($Intermediate)
  [void]$chain.Build($Leaf)
  $problems = @($chain.ChainStatus | Where-Object { $_.Status -ne 'UntrustedRoot' } | ForEach-Object { "$($_.Status)" })
  $n = $chain.ChainElements.Count
  if ($n -ne 3 -or $chain.ChainElements[$n - 1].Certificate.Thumbprint -ne $Root.Thumbprint) { $problems += "chain does not run node > intermediate > root ($n certificates)" }
  return ($problems -join ', ')
}

# -TlsSelfTest: makes a certificate for nodetest.local and checks it with Windows' own chain engine.
# As administrator, also trusts the test root for a moment to check that it can NOT vouch for other names.
function Invoke-TlsSelfTest {
  function Check([string]$What, [bool]$Ok, [string]$Detail = '') {
    Write-Host ("{0} - {1}{2}" -f $(if ($Ok) { 'ok  ' } else { 'FAIL' }), $What, $(if ($Detail) { " ($Detail)" } else { '' }))
    if (-not $Ok) { $script:tlsFail++ }
  }
  $script:tlsFail = 0
  if (Remove-StrayEmptyNameKey) { Write-Host 'cleaned up: removed a leftover test key from an earlier test build' }
  $t = New-NodeTls 'nodetest' -KeepCa
  Check 'keys are kept in memory only (never saved by Windows)' ($t.IntermediateKey.Key.IsEphemeral)
  $nc = $t.Intermediate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.30' }
  Check 'the intermediate has a critical name constraint' ([bool]$nc -and $nc.Critical)
  $evil = New-LeafCert $t.Intermediate $t.IntermediateKey 'www.google.com' 30
  $other = New-LeafCert $t.Intermediate $t.IntermediateKey 'othernode.local' 30
  $show = { param($x) if ($x) { $x } else { 'no problem reported' } }
  $p = Test-NodeChain $t.Leaf $t.Root $t.Intermediate
  Check 'nodetest.local certificate chains node > intermediate > root' ($p -eq '') $p
  Write-Host ("info - untrusted root: www.google.com -> {0}; othernode.local -> {1}" -f (& $show (Test-NodeChain $evil.Cert $t.Root $t.Intermediate)), (& $show (Test-NodeChain $other.Cert $t.Root $t.Intermediate)))

  # The real check, as a browser does it: with the root trusted. Needs administrator; the test root is
  # in the store for a moment only (its key is already gone) and is always removed again.
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if ($admin) {
    $store = New-Object System.Security.Cryptography.X509Certificates.X509Store([System.Security.Cryptography.X509Certificates.StoreName]::Root, [System.Security.Cryptography.X509Certificates.StoreLocation]::LocalMachine)
    $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    try {
      $store.Add($t.CaPublic)
      $p1 = Test-NodeChain $t.Leaf $t.Root $t.Intermediate -Trusted
      Check 'trusted: nodetest.local is accepted' ($p1 -eq '') (& $show $p1)
      $p2 = Test-NodeChain $evil.Cert $t.Root $t.Intermediate -Trusted
      Check 'trusted: it can NOT vouch for www.google.com' ($p2 -match 'NameConstraint') (& $show $p2)
      $p3 = Test-NodeChain $other.Cert $t.Root $t.Intermediate -Trusted
      Check 'trusted: it can NOT vouch for othernode.local' ($p3 -match 'NameConstraint') (& $show $p3)
    } finally {
      $store.Remove($t.CaPublic)
      $store.Close()
    }
    $left = New-Object System.Security.Cryptography.X509Certificates.X509Store([System.Security.Cryptography.X509Certificates.StoreName]::Root, [System.Security.Cryptography.X509Certificates.StoreLocation]::LocalMachine)
    $left.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
    Check 'the test root was removed from Windows again' (-not ($left.Certificates | Where-Object { $_.Thumbprint -eq $t.CaPublic.Thumbprint }))
    $left.Close()
  } else {
    Write-Host 'note - run PowerShell as administrator for the full check (name limits are only enforced on a trusted root)'
    $script:tlsFail++
  }
  # The exported key must be the certificate's key: sign with the imported key, verify with the cert.
  $b64 = ($t.KeyPem -replace '-----[A-Z ]+-----', '' -replace '\s', '')
  $imported = New-Object System.Security.Cryptography.ECDsaCng([System.Security.Cryptography.CngKey]::Import([Convert]::FromBase64String($b64), [System.Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob))
  $data = [Text.Encoding]::ASCII.GetBytes('allstarVCR')
  $sig = $imported.SignData($data, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
  $pub = [System.Security.Cryptography.X509Certificates.ECDsaCertificateExtensions]::GetECDsaPublicKey($t.Leaf)
  Check 'the private key file matches the certificate' ($pub.VerifyData($data, $sig, [System.Security.Cryptography.HashAlgorithmName]::SHA256))
  Check 'the root copy for Windows has no private key' (-not $t.CaPublic.HasPrivateKey)
  Check 'the node certificate file carries the intermediate too' (([regex]::Matches($t.CertPem, 'BEGIN CERTIFICATE')).Count -eq 2)
  $dir = Join-Path $env:TEMP 'allstarvcr-tlstest'
  New-Item -ItemType Directory -Force $dir | Out-Null
  Write-LfFile (Join-Path $dir 'ca.crt') $t.CaPem
  Write-LfFile (Join-Path $dir 'node.crt') $t.CertPem
  Write-Host "Public certificates written to $dir (no private keys)."
  Write-Host "$($script:tlsFail) failure(s)"
  return $script:tlsFail
}

if ($TlsSelfTest) {
  $n = Invoke-TlsSelfTest
  exit $(if ($n) { 1 } else { 0 })
}

if ($SelfTest) {
  $s = Get-Content -Raw $SettingsJson | ConvertFrom-Json
  $errs = Test-NodeSettings $s
  if ($errs.Count) { $errs.GetEnumerator() | ForEach-Object { Write-Output "INVALID $($_.Key): $($_.Value)" }; exit 2 }
  $text = New-FirstRunScript $s (Join-Path $Here 'firstrun.sh.template') $s.PayloadPath 'TestAmiSecret_0123456789'
  Write-LfFile $OutFile $text
  Write-Output "OK $OutFile psk=$(if ($s.UseWifi) { Get-WifiPsk $s.WifiSsid $s.WifiPassword })"
  exit 0
}

# =============================================================================================
# Windows GUI
# =============================================================================================

$Script:DataDir = Join-Path $env:LOCALAPPDATA 'allstarVCR'
$Script:CacheDir = Join-Path $Script:DataDir 'images'
$Script:PrefsFile = Join-Path $Script:DataDir 'nodebuilder.json'
New-Item -ItemType Directory -Force -Path $Script:CacheDir | Out-Null
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

# ------------------------------------------------------------------ starting up
# PowerShell and Windows Forms take a while to load (longest the first time, or while antivirus checks
# the script), and people click the shortcut again when nothing seems to happen. So a small "Starting"
# window appears right away, and only one Node Builder runs at a time: starting it again brings the
# open one to the front. nodebuilder.running holds the process ID of the open (or starting) one.
$Script:Splash = $null
$Script:LockFile = Join-Path $Script:DataDir 'nodebuilder.running'
$Script:Ellipsis = [string][char]0x2026

# A borderless "Starting" window in the app's colors. Returns @{ Form; Note } (or $null), never throws.
function Show-Splash([string]$Title, [string]$Note) {
  try {
    $f = New-Object System.Windows.Forms.Form
    $f.FormBorderStyle = 'None'
    $f.StartPosition = 'CenterScreen'
    $f.ShowInTaskbar = $true
    $f.Text = 'allstarVCR Node Builder'
    $f.ClientSize = New-Object System.Drawing.Size(460, 118)
    $f.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#141417')
    $ico = Join-Path $Script:Here 'allstarvcr.ico'
    if (Test-Path $ico) { try { $f.Icon = New-Object System.Drawing.Icon($ico) } catch { } }
    $bar = New-Object System.Windows.Forms.Panel
    $bar.Dock = 'Top'; $bar.Height = 4; $bar.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#f59e0b')
    $dot = New-Object System.Windows.Forms.Label
    $dot.Text = [string][char]0x25CF; $dot.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#ef4444')
    $dot.Font = New-Object System.Drawing.Font('Segoe UI', 14); $dot.SetBounds(20, 22, 30, 30)
    $t = New-Object System.Windows.Forms.Label
    $t.Text = $Title; $t.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#fafafa')
    $t.Font = New-Object System.Drawing.Font('Segoe UI', 12, [System.Drawing.FontStyle]::Bold); $t.SetBounds(50, 24, 396, 28)
    $n = New-Object System.Windows.Forms.Label
    $n.Text = $Note; $n.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#a1a1aa')
    $n.Font = New-Object System.Drawing.Font('Segoe UI', 9.5); $n.SetBounds(50, 56, 396, 52)
    $f.Controls.AddRange(@($bar, $dot, $t, $n))
    $f.Show(); $f.Refresh(); [System.Windows.Forms.Application]::DoEvents()
    return @{ Form = $f; Note = $n }
  } catch { return $null }
}
function Set-SplashNote($Splash, [string]$Note) {
  if ($Splash) { try { $Splash.Note.Text = $Note; $Splash.Form.Refresh(); [System.Windows.Forms.Application]::DoEvents() } catch { } }
}
function Close-Splash($Splash) {
  if ($Splash) { try { $Splash.Form.Close(); $Splash.Form.Dispose() } catch { } }
}

function Show-Error([string]$Message) {
  Close-Splash $Script:Splash; $Script:Splash = $null
  [void][System.Windows.Forms.MessageBox]::Show($Message, 'allstarVCR Node Builder', 'OK', 'Error')
}

function Set-RunningLock([int]$Id) {
  try { (@{ Pid = $Id; Started = [DateTime]::UtcNow.Ticks } | ConvertTo-Json -Compress) | Set-Content -Path $Script:LockFile -Encoding ASCII } catch { }
}
# The Node Builder that is already open or starting (another process than this one), or $null.
function Get-RunningBuilder {
  try {
    $l = Get-Content -Raw $Script:LockFile -ErrorAction Stop | ConvertFrom-Json
    if ([int]$l.Pid -eq $PID) { return $null }
    $p = Get-Process -Id ([int]$l.Pid) -ErrorAction Stop
    if ($p.ProcessName -notmatch '^(powershell|pwsh)$') { return $null }
    # Process IDs get reused: a process that started after the lock was written is someone else.
    try { if ($p.StartTime.ToUniversalTime().Ticks -gt ([long]$l.Started + 50000000)) { return $null } } catch { }
    return $p
  } catch { return $null }
}
# Brings that Node Builder's window to the front. $false if it has no window yet (still starting).
function Show-RunningBuilder($Proc) {
  try {
    $Proc.Refresh()
    $h = $Proc.MainWindowHandle
    if ($h -eq [IntPtr]::Zero) { return $false }
    Add-Type -Namespace AllstarVcr -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);' -ErrorAction Stop
    if ([AllstarVcr.Win]::IsIconic($h)) { [void][AllstarVcr.Win]::ShowWindowAsync($h, 9) }   # 9 = restore
    [void][AllstarVcr.Win]::SetForegroundWindow($h)
    return $true
  } catch { return $false }
}
# Started again while one is open or starting: bring it up (or say it's on its way) and quit.
function Exit-IfAlreadyRunning {
  $running = Get-RunningBuilder
  if (-not $running) { return }
  if (-not (Show-RunningBuilder $running)) {
    $sp = Show-Splash 'The Node Builder is already starting' "It can take up to a minute to open, and appears by itself. No need to start it again."
    Start-Sleep -Seconds 5
    Close-Splash $sp
  }
  exit 0
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  # Relaunch elevated (writing an SD card needs administrator rights). Lets a plain shortcut start it.
  Exit-IfAlreadyRunning
  # A second click while Windows is still asking for administrator access: the first one opens it.
  $launch = New-Object System.Threading.Mutex($false, 'Local\allstarVCR.NodeBuilder.Launch')
  $first = $false
  try { $first = $launch.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $first = $true }
  if (-not $first) {
    $sp = Show-Splash 'The Node Builder is already starting' "Click Yes when Windows asks for administrator access. No need to start it again."
    Start-Sleep -Seconds 5
    Close-Splash $sp
    exit 0
  }
  $Script:Splash = Show-Splash "Starting the allstarVCR Node Builder$($Script:Ellipsis)" 'Click Yes when Windows asks for administrator access (writing SD cards needs it).'
  try {
    $proc = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Verb RunAs -PassThru -ArgumentList @(
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden', '-File', "`"$PSCommandPath`"")
  } catch {
    Show-Error "The Node Builder needs administrator access to write SD cards.`n`nStart it again and click Yes when Windows asks."
    exit 0
  }
  Set-RunningLock $proc.Id
  # Keep this window up until the Node Builder shows its own (up to 90 seconds).
  Set-SplashNote $Script:Splash 'Loading. This can take up to a minute, longest the first time.'
  $until = (Get-Date).AddSeconds(90)
  try {
    while ((Get-Date) -lt $until -and -not $proc.HasExited) {
      $proc.Refresh()
      if ($proc.MainWindowHandle -ne [IntPtr]::Zero) { break }
      [System.Windows.Forms.Application]::DoEvents()
      Start-Sleep -Milliseconds 250
    }
  } catch { Start-Sleep -Seconds 3 }
  Close-Splash $Script:Splash
  exit 0
}

# Elevated: the Node Builder itself.
Exit-IfAlreadyRunning
Set-RunningLock $PID
# Before any window: our own taskbar identity, so Windows shows the allstarVCR icon there (and pins
# it as its own app) instead of grouping the window under PowerShell. The installer's shortcuts carry
# the same ID. Windows only honors it when it is set before the first window (the "Starting" window).
$Script:AppId = 'allstarVCR.NodeBuilder'
try {
  Add-Type -Namespace AllstarVcr -Name Shell -MemberDefinition '[DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern int SetCurrentProcessExplicitAppUserModelID(string appId);' -ErrorAction Stop
  [void][AllstarVcr.Shell]::SetCurrentProcessExplicitAppUserModelID($Script:AppId)
} catch { }
$Script:Splash = Show-Splash "Starting the allstarVCR Node Builder$($Script:Ellipsis)" 'Loading. This can take up to a minute, longest the first time.'

$Payload = Join-Path $Here 'allstarvcr-app.tar.gz'
$Template = Join-Path $Here 'firstrun.sh.template'
foreach ($f in @($Payload, $Template)) {
  if (-not (Test-Path $f)) { Show-Error "Missing $f.`nUnzip the whole Node Builder folder and run it from there."; exit 1 }
}

function Find-Imager {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Raspberry Pi Ltd\Imager\rpi-imager.exe'),
    (Join-Path $env:ProgramFiles 'Raspberry Pi Imager\rpi-imager.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Raspberry Pi Imager\rpi-imager.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Raspberry Pi Ltd\Imager\rpi-imager.exe')
  )
  foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return $c } }
  try {
    $reg = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\rpi-imager.exe' -ErrorAction Stop
    if ($reg.'(default)' -and (Test-Path $reg.'(default)')) { return $reg.'(default)' }
  } catch { }
  return $null
}

# Removable drives that could be the Pi's card. Never throws: an empty card reader or a drive that
# isn't ready makes Get-Disk report errors, and the program must still open (and rescan later).
# Each drive also says whether it looks like a USB hard drive or SSD rather than an SD card.
$Script:DiskError = $null
$Script:MediaCache = @{}   # "number|size|name" -> why it looks like a hard drive ('' = looks like a card)

# The slower checks (Get-PhysicalDisk, WMI) run only for drives not seen before, so the automatic
# rescan stays quick.
function Get-HardDriveHints($Disks) {
  $new = @($Disks | Where-Object { -not $Script:MediaCache.ContainsKey("$($_.Number)|$($_.Size)|$($_.FriendlyName)") })
  if (-not $new.Count) { return }
  $phys = @{}
  try { foreach ($p in @(Get-PhysicalDisk -ErrorAction SilentlyContinue)) { $phys[[string]$p.DeviceId] = [string]$p.MediaType } } catch { }
  $wmi = @{}
  try { foreach ($d in @(Get-CimInstance Win32_DiskDrive -ErrorAction SilentlyContinue)) { $wmi[[string]$d.Index] = [string]$d.MediaType } } catch { }
  foreach ($d in $new) {
    $n = [string]$d.Number
    $why = @()
    $media = if ($phys.ContainsKey($n)) { $phys[$n] } else { '' }
    $wmiMedia = if ($wmi.ContainsKey($n)) { $wmi[$n] } else { '' }
    if ($media -in @('HDD', 'SSD')) { $why += "Windows reports it as an $media" }
    if ($wmiMedia -match 'hard disk') { $why += "Windows reports it as `"$wmiMedia`"" }   # SD readers say "Removable Media"
    if ([string]$d.FriendlyName -match '\b(SSD|HDD|NVMe)\b') { $why += "its name says $($Matches[1])" }
    $Script:MediaCache["$($d.Number)|$($d.Size)|$($d.FriendlyName)"] = ($why -join '; ')
  }
}

# Removable drives that could be the Pi's card. Never throws: an empty card reader or a drive that
# isn't ready makes Get-Disk report errors, and the program must still open (and rescan later).
# Each drive also says whether it looks like a USB hard drive or SSD rather than an SD card.
function Get-CardDisks {
  $Script:DiskError = $null
  $disks = @()
  try { $disks = @(Get-Disk -ErrorAction SilentlyContinue) } catch { $Script:DiskError = $_.Exception.Message; return @() }
  $disks = @($disks | Where-Object {
      $_.BusType -in @('USB', 'SD', 'MMC') -and -not $_.IsBoot -and -not $_.IsSystem -and
      $_.Size -ge $Script:MinDriveBytes -and $_.Size -le 1TB
    } | Sort-Object Number)
  Get-HardDriveHints $disks
  @($disks | ForEach-Object {
      $why = $Script:MediaCache["$($_.Number)|$($_.Size)|$($_.FriendlyName)"]
      $risky = [bool]$why
      [pscustomobject]@{
        Number = $_.Number
        Device = "\\.\PhysicalDrive$($_.Number)"
        Size   = [long]$_.Size
        Risky  = $risky
        Why    = $why
        Label  = ('Disk {0}: {1}  ({2:N1} GB, {3}){4}' -f $_.Number, $_.FriendlyName, ($_.Size / 1GB), $_.BusType, $(if ($risky) { '   -- HARD DRIVE / SSD?' } else { '' }))
      }
    })
}

function Load-Prefs {
  try { return Get-Content -Raw $Script:PrefsFile | ConvertFrom-Json } catch { return $null }
}

# ------------------------------------------------------------------ theme (matches allstarvcr.com)
function Hex([string]$h) { [System.Drawing.ColorTranslator]::FromHtml($h) }
$Script:Pal = @{
  Bg = Hex '#09090b'; Bg2 = Hex '#0e0e11'; Panel = Hex '#141417'; Panel2 = Hex '#18181b'
  Line = Hex '#27272a'; Line2 = Hex '#3f3f46'; Text = Hex '#e4e4e7'; Muted = Hex '#a1a1aa'; Dim = Hex '#8b8b94'
  Amber = Hex '#f59e0b'; Amber2 = Hex '#fbbf24'; Red = Hex '#ef4444'; Red2 = Hex '#f87171'; Green = Hex '#34d399'
  Ink = Hex '#111113'
}
$Pal = $Script:Pal
# The site's mono font is JetBrains Mono; use it when installed, else Consolas (on every Windows).
$Script:MonoFace = 'Consolas'
try {
  if ((New-Object System.Drawing.Text.InstalledFontCollection).Families.Name -contains 'JetBrains Mono') { $Script:MonoFace = 'JetBrains Mono' }
} catch { }
function F([float]$Size, [string]$Style = 'Regular', [switch]$Mono) {
  New-Object System.Drawing.Font($(if ($Mono) { $Script:MonoFace } else { 'Segoe UI' }), $Size, [System.Drawing.FontStyle]$Style)
}
$Script:Arrow = [string][char]0x2197   # north-east arrow: "opens in your browser"
$Script:Dot = [string][char]0x25CF
$Script:Mid = [string][char]0x00B7

function Set-DoubleBuffered($Control) {
  try { $Control.GetType().GetProperty('DoubleBuffered', [Reflection.BindingFlags]'NonPublic,Instance').SetValue($Control, $true, $null) } catch { }
}

# Dark window title bar (Windows 10 2004+ / 11). Purely cosmetic: ignored where unsupported.
try {
  Add-Type -Namespace AllstarVcr -Name Dwm -MemberDefinition '[DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);' -ErrorAction Stop
} catch { }

[System.Windows.Forms.Application]::DoEvents()   # keep the "Starting" window painted
# ------------------------------------------------------------------ window
$form = New-Object System.Windows.Forms.Form
$form.Text = 'allstarVCR Node Builder'
$form.Size = New-Object System.Drawing.Size(820, 940)
# Sizes below are at 100% display scaling; with Windows scaling (125%, 150%...) the text is larger,
# so the label column and window grow with it. The window always fits the screen it opens on.
$Script:Scale = 1.0
# (Read from the screen, not the form: creating the form's window now would skip its dark title bar.)
try { $gfx = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero); $Script:Scale = [Math]::Max(1.0, $gfx.DpiX / 96); $gfx.Dispose() } catch { }
function Px([double]$Value) { [int][Math]::Round($Value * $Script:Scale) }
$Script:Col0 = Px 176
$form.StartPosition = 'Manual'
function Fit-ToScreen {
  $wa = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea
  $w = [Math]::Min((Px 820), $wa.Width - 16)
  $h = [Math]::Min((Px 940), $wa.Height - 16)
  $form.MinimumSize = New-Object System.Drawing.Size([Math]::Min((Px 640), $w), [Math]::Min((Px 520), $h))
  $form.Size = New-Object System.Drawing.Size($w, $h)
  $form.Location = New-Object System.Drawing.Point(($wa.Left + [int](($wa.Width - $w) / 2)), ($wa.Top + [int](($wa.Height - $h) / 2)))
}
$form.BackColor = $Pal.Bg
$form.ForeColor = $Pal.Text
$form.Font = F 9.5
$Script:IconFile = Join-Path $Here 'allstarvcr.ico'
try {
  if (Test-Path $Script:IconFile) {
    # Window and taskbar icon: the site's logo (windows/allstarvcr.ico).
    $form.Icon = New-Object System.Drawing.Icon($Script:IconFile)
  } else {
    # Without the file (an old zip): just the logo's red dot.
    $bmp = New-Object System.Drawing.Bitmap(32, 32)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'; $g.Clear([System.Drawing.Color]::Transparent)
    $g.FillEllipse((New-Object System.Drawing.SolidBrush($Pal.Red)), 4, 4, 24, 24); $g.Dispose()
    $form.Icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
  }
} catch { }
$form.add_HandleCreated({
    try {
      $on = 1
      if ([AllstarVcr.Dwm]::DwmSetWindowAttribute($form.Handle, 20, [ref]$on, 4) -ne 0) { [void][AllstarVcr.Dwm]::DwmSetWindowAttribute($form.Handle, 19, [ref]$on, 4) }
    } catch { }
  })

# Scrolling column of section cards (added first so the header and action bar dock around it).
$scroll = New-Object System.Windows.Forms.FlowLayoutPanel
$scroll.Dock = 'Fill'
$scroll.FlowDirection = 'TopDown'
$scroll.WrapContents = $false
# Vertical scrolling only (the cards always fit the width; see Resize-Sections).
$scroll.AutoScroll = $false
$scroll.HorizontalScroll.Maximum = 0
$scroll.HorizontalScroll.Visible = $false
$scroll.AutoScroll = $true
$scroll.Padding = New-Object System.Windows.Forms.Padding(22, 18, 22, 8)
$scroll.BackColor = $Pal.Bg
Set-DoubleBuffered $scroll
$form.Controls.Add($scroll)

# Header: the logo, as on allstarvcr.com.
$Script:Version = ''
try { $Script:Version = (Get-Content -Raw (Join-Path $Here 'VERSION.txt') -ErrorAction Stop).Trim() } catch { }
$header = New-Object System.Windows.Forms.Panel
$header.Dock = 'Top'; $header.Height = (Px 82); $header.BackColor = $Pal.Bg
Set-DoubleBuffered $header
$Script:LogoFont = F 17 Bold -Mono
$Script:KickerFont = F 8 Bold -Mono
$header.add_Paint({
    param($s, $e)
    $g = $e.Graphics
    $g.SmoothingMode = 'AntiAlias'
    $flags = [System.Windows.Forms.TextFormatFlags]::NoPadding
    $red = New-Object System.Drawing.SolidBrush($Pal.Red)
    $g.FillEllipse($red, (Px 24), (Px 23), (Px 12), (Px 12)); $red.Dispose()
    $w = [System.Windows.Forms.TextRenderer]::MeasureText($g, 'allstar', $Script:LogoFont, [System.Drawing.Size]::Empty, $flags).Width
    [System.Windows.Forms.TextRenderer]::DrawText($g, 'allstar', $Script:LogoFont, (New-Object System.Drawing.Point((Px 44), (Px 15))), $Pal.Text, $flags)
    [System.Windows.Forms.TextRenderer]::DrawText($g, 'VCR', $Script:LogoFont, (New-Object System.Drawing.Point(((Px 44) + $w), (Px 15))), $Pal.Amber, $flags)
    $green = New-Object System.Drawing.SolidBrush($Pal.Green)
    $g.FillEllipse($green, (Px 26), (Px 54), (Px 7), (Px 7)); $green.Dispose()
    [System.Windows.Forms.TextRenderer]::DrawText($g, "NODE BUILDER  $Script:Mid  ALLSTARLINK 3 NODES ON RASPBERRY PI OR PC", $Script:KickerFont, (New-Object System.Drawing.Point((Px 42), (Px 51))), $Pal.Green, $flags)
    if ($Script:Version) {
      $v = "v$Script:Version"
      $vw = [System.Windows.Forms.TextRenderer]::MeasureText($g, $v, $Script:KickerFont, [System.Drawing.Size]::Empty, $flags).Width
      [System.Windows.Forms.TextRenderer]::DrawText($g, $v, $Script:KickerFont, (New-Object System.Drawing.Point(($s.Width - $vw - (Px 24)), (Px 22))), $Pal.Dim, $flags)
    }
    $pen = New-Object System.Drawing.Pen($Pal.Line)
    $g.DrawLine($pen, 0, $s.Height - 1, $s.Width, $s.Height - 1); $pen.Dispose()
  })
$form.Controls.Add($header)

# Action bar, always visible: status, progress, and the Write button.
$bar = New-Object System.Windows.Forms.TableLayoutPanel
$bar.Dock = 'Bottom'; $bar.Height = (Px 80); $bar.BackColor = $Pal.Bg2
$bar.Padding = New-Object System.Windows.Forms.Padding(24, 16, 24, 16)
$bar.ColumnCount = 2; $bar.RowCount = 2
[void]$bar.ColumnStyles.Add((New-Object System.Windows.Forms.ColumnStyle('Percent', 100)))
[void]$bar.ColumnStyles.Add((New-Object System.Windows.Forms.ColumnStyle('Absolute', (Px 180))))
[void]$bar.RowStyles.Add((New-Object System.Windows.Forms.RowStyle('Absolute', (Px 26))))
[void]$bar.RowStyles.Add((New-Object System.Windows.Forms.RowStyle('Absolute', (Px 22))))
$bar.add_Paint({ param($s, $e) $p = New-Object System.Drawing.Pen($Pal.Line); $e.Graphics.DrawLine($p, 0, 0, $s.Width, 0); $p.Dispose() })
$statusLabel = New-Object System.Windows.Forms.Label
$statusLabel.Dock = 'Fill'; $statusLabel.AutoEllipsis = $true; $statusLabel.TextAlign = 'MiddleLeft'
$statusLabel.ForeColor = $Pal.Muted; $statusLabel.Margin = New-Object System.Windows.Forms.Padding(0, 0, 24, 0)
$statusLabel.Text = 'Fill in each section, pick the SD card or USB drive, then click Write.'
$bar.Controls.Add($statusLabel, 0, 0)
# Progress: a thin amber bar (the Windows one can't be colored).
$track = New-Object System.Windows.Forms.Panel
$track.Height = 6; $track.BackColor = $Pal.Line
$track.Anchor = 'Left,Right,Top'; $track.Margin = New-Object System.Windows.Forms.Padding(0, 9, 24, 0)
$fill = New-Object System.Windows.Forms.Panel
$fill.Dock = 'Left'; $fill.Width = 0; $fill.BackColor = $Pal.Amber
$track.Controls.Add($fill)
$bar.Controls.Add($track, 0, 1)
$Script:Percent = 0
function Set-Progress([int]$Percent) {
  $Script:Percent = [Math]::Max(0, [Math]::Min(100, $Percent))
  $fill.Width = [int]($track.ClientSize.Width * $Script:Percent / 100)
}
$track.add_Resize({ Set-Progress $Script:Percent })
$writeBtn = New-Object System.Windows.Forms.Button
$writeBtn.Text = 'Write card'; $writeBtn.Dock = 'Fill'; $writeBtn.Margin = New-Object System.Windows.Forms.Padding(0)
$writeBtn.Font = F 11 Bold; $writeBtn.Tag = 'primary'
$bar.Controls.Add($writeBtn, 1, 0); $bar.SetRowSpan($writeBtn, 2)
$form.Controls.Add($bar)

[System.Windows.Forms.Application]::DoEvents()   # keep the "Starting" window painted
# ------------------------------------------------------------------ section cards + rows
$Script:Fields = @{}
$Script:ErrLabels = @{}
$Script:RowLabels = @{}
$Script:Sections = New-Object System.Collections.ArrayList
$Script:Card = $null
$tip = New-Object System.Windows.Forms.ToolTip
$tip.AutoPopDelay = 15000

# Boxes and wrapping labels keep the width they were made with, but never wider than their column,
# so nothing sticks out of a card (and no sideways scrolling) on a narrow or scaled window.
$Script:WantWidth = @{}
function Fit-Width($Ctl, [int]$Avail) {
  if ($Avail -lt 80) { return }
  $key = $Ctl.GetHashCode()
  if ($Ctl -is [System.Windows.Forms.Label]) {
    if ($Ctl.MaximumSize.Width -gt 0 -or $Script:WantWidth.ContainsKey($key)) {
      if (-not $Script:WantWidth.ContainsKey($key)) { $Script:WantWidth[$key] = $Ctl.MaximumSize.Width }
      $Ctl.MaximumSize = New-Object System.Drawing.Size([Math]::Min($Script:WantWidth[$key], $Avail), 0)
    }
  } elseif ($Ctl -is [System.Windows.Forms.TextBox] -or $Ctl -is [System.Windows.Forms.ComboBox]) {
    if (-not $Script:WantWidth.ContainsKey($key)) { $Script:WantWidth[$key] = $Ctl.Width }
    $Ctl.Width = [Math]::Min($Script:WantWidth[$key], $Avail)
  } elseif ($Ctl -is [System.Windows.Forms.TableLayoutPanel] -or $Ctl -is [System.Windows.Forms.FlowLayoutPanel]) {
    foreach ($k in $Ctl.Controls) { Fit-Width $k ($Avail - $Ctl.Padding.Horizontal) }
  }
}

function Resize-Sections {
  $w = $scroll.ClientSize.Width - $scroll.Padding.Horizontal - 2
  if (-not $scroll.VerticalScroll.Visible) { $w -= [System.Windows.Forms.SystemInformation]::VerticalScrollBarWidth }
  if ($w -lt 300) { return }
  foreach ($card in $Script:Sections) {
    $card.MinimumSize = New-Object System.Drawing.Size($w, 0)
    $card.MaximumSize = New-Object System.Drawing.Size($w, 0)
    $inner = $w - $card.Padding.Horizontal
    foreach ($ctl in $card.Controls) {
      $pos = $card.GetPositionFromControl($ctl)
      if ($pos.Column -eq 1) { Fit-Width $ctl ($inner - $Script:Col0 - 4) }
      elseif ($card.GetColumnSpan($ctl) -eq 2) { Fit-Width $ctl $inner }
    }
  }
}
$scroll.add_Resize({ Resize-Sections })

# A new card: "01  YOUR STATION" in the site's mono caps, then a one-line explanation.
function Add-Header([string]$Text, [string]$Sub = '') {
  $card = New-Object System.Windows.Forms.TableLayoutPanel
  $card.ColumnCount = 2
  $card.AutoSize = $true
  $card.BackColor = $Pal.Panel
  $card.Padding = New-Object System.Windows.Forms.Padding(20, 16, 20, 14)
  $card.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 14)
  [void]$card.ColumnStyles.Add((New-Object System.Windows.Forms.ColumnStyle('Absolute', $Script:Col0)))
  [void]$card.ColumnStyles.Add((New-Object System.Windows.Forms.ColumnStyle('Percent', 100)))
  $card.add_Paint({ param($s, $e) $p = New-Object System.Drawing.Pen($Pal.Line); $e.Graphics.DrawRectangle($p, 0, 0, $s.Width - 1, $s.Height - 1); $p.Dispose() })
  Set-DoubleBuffered $card

  $titleRow = New-Object System.Windows.Forms.FlowLayoutPanel
  $titleRow.AutoSize = $true; $titleRow.WrapContents = $false
  $titleRow.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 2)
  $num = New-Object System.Windows.Forms.Label
  $num.Text = '{0:D2}' -f ($Script:Sections.Count + 1); $num.AutoSize = $true
  $num.Font = F 10 Bold -Mono; $num.ForeColor = $Pal.Amber
  $num.Margin = New-Object System.Windows.Forms.Padding(0, 0, 8, 0)
  $title = New-Object System.Windows.Forms.Label
  $title.Text = $Text.ToUpper(); $title.AutoSize = $true
  $title.Font = F 10 Bold -Mono; $title.ForeColor = $Pal.Text
  $title.Margin = New-Object System.Windows.Forms.Padding(0)
  $titleRow.Controls.Add($num); $titleRow.Controls.Add($title)
  $card.Controls.Add($titleRow); $card.SetColumnSpan($titleRow, 2)
  if ($Sub) {
    $s = New-Object System.Windows.Forms.Label
    $s.Text = $Sub; $s.AutoSize = $true; $s.MaximumSize = New-Object System.Drawing.Size(640, 0)
    $s.ForeColor = $Pal.Dim
    $s.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 8)
    $card.Controls.Add($s); $card.SetColumnSpan($s, 2)
  }
  [void]$Script:Sections.Add($card)
  $scroll.Controls.Add($card)
  $Script:Card = $card
  Resize-Sections
}

function Add-Row([string]$Key, [string]$Label, $Control, [string]$Help = '') {
  $l = New-Object System.Windows.Forms.Label
  $l.Text = $Label; $l.AutoSize = $true; $l.ForeColor = $Pal.Muted
  $l.Margin = New-Object System.Windows.Forms.Padding(0, 9, 8, 0)
  $Script:Card.Controls.Add($l)
  $panel = New-Object System.Windows.Forms.FlowLayoutPanel
  $panel.FlowDirection = 'TopDown'; $panel.AutoSize = $true; $panel.WrapContents = $false
  $panel.Margin = New-Object System.Windows.Forms.Padding(0, 5, 0, 1)
  if (-not $Control.Width -or $Control.Width -lt 100) { $Control.Width = 360 }
  $panel.Controls.Add($Control)
  if ($Help) { $tip.SetToolTip($Control, $Help); $tip.SetToolTip($l, $Help) }
  $err = New-Object System.Windows.Forms.Label
  $err.ForeColor = $Pal.Red2; $err.AutoSize = $true; $err.Visible = $false
  $panel.Controls.Add($err)
  $Script:Card.Controls.Add($panel)
  $Script:RowLabels[$panel] = $l
  if ($Key) { $Script:Fields[$Key] = $Control; $Script:ErrLabels[$Key] = $err }
  return $Control
}

function New-Text([string]$Value = '', [switch]$Secret, [int]$Width = 360) {
  $t = New-Object System.Windows.Forms.TextBox
  $t.Text = $Value; $t.Width = $Width
  if ($Secret) { $t.UseSystemPasswordChar = $true }
  return $t
}

function New-Check([string]$Text, [bool]$Checked = $false) {
  $c = New-Object System.Windows.Forms.CheckBox
  $c.Text = $Text; $c.Checked = $Checked; $c.AutoSize = $true
  return $c
}

function New-Button([string]$Text) {
  $b = New-Object System.Windows.Forms.Button
  $b.Text = $Text; $b.AutoSize = $true
  $b.Padding = New-Object System.Windows.Forms.Padding(8, 2, 8, 2)
  return $b
}

# A text box with a "Show" box beside it, for passwords people want to check as they type.
# $Also: other boxes (a "Confirm password" box) that show and hide with it.
function Add-ShowToggle($Box, $Also = @()) {
  $show = New-Check 'Show'
  $show.Margin = New-Object System.Windows.Forms.Padding(0, 2, 0, 0)
  $show.add_CheckedChanged({ foreach ($b in @($Box) + @($Also)) { $b.UseSystemPasswordChar = -not $show.Checked } }.GetNewClosure())
  $Box.Parent.Controls.Add($show); $Box.Parent.Controls.SetChildIndex($show, 1)
  return $show
}

$prefs = Load-Prefs

# A password box and its "Confirm password" box: says "do not match" as soon as the confirm box
# is wrong (not while it is still a correct beginning), and clears it once they match.
function Add-MatchCheck([string]$Key, [string]$ConfirmKey) {
  $a = $Script:Fields[$Key]; $b = $Script:Fields[$ConfirmKey]; $err = $Script:ErrLabels[$ConfirmKey]
  $check = {
    param([bool]$Final)
    $p = $a.Text; $c = $b.Text
    $bad = $c.Length -gt 0 -and $p -ne $c -and ($Final -or $c.Length -ge $p.Length -or -not $p.StartsWith($c, [StringComparison]::Ordinal))
    if ($bad) { $err.Text = 'The passwords do not match'; $err.Visible = $true }
    elseif ($err.Text -eq 'The passwords do not match' -or $p -eq $c) { $err.Visible = $false }
  }.GetNewClosure()
  $b.add_TextChanged({ & $check $false }.GetNewClosure())
  $a.add_TextChanged({ & $check $false }.GetNewClosure())
  $b.add_Leave({ & $check $true }.GetNewClosure())
}

# Node passwords remembered per node number, for writing a card again for the same node.
# Encrypted with Windows DPAPI for this Windows user on this PC (ConvertFrom-SecureString).
$Script:NodePwFile = Join-Path $Script:DataDir 'node-passwords.json'
function Get-SavedNodePasswords {
  $h = @{}
  try {
    $j = Get-Content -Raw -LiteralPath $Script:NodePwFile -ErrorAction Stop | ConvertFrom-Json
    foreach ($p in $j.PSObject.Properties) { $h[$p.Name] = [string]$p.Value }
  } catch { }
  return $h
}
function Get-SavedNodePassword([string]$Node) {
  $Node = $Node.Trim()
  if ($Node -notmatch '^\d+$') { return '' }
  $h = Get-SavedNodePasswords
  if (-not $h.ContainsKey($Node)) { return '' }
  try {
    $ss = ConvertTo-SecureString $h[$Node] -ErrorAction Stop
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ss)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
  } catch { return '' }
}
function Save-NodePassword([string]$Node, [string]$Password) {
  $Node = $Node.Trim()
  if ($Node -notmatch '^\d+$' -or -not $Password) { return }
  try {
    $h = Get-SavedNodePasswords
    $h[$Node] = ConvertTo-SecureString $Password -AsPlainText -Force | ConvertFrom-SecureString
    $o = New-Object PSObject
    foreach ($k in ($h.Keys | Sort-Object)) { $o | Add-Member NoteProperty $k $h[$k] }
    $o | ConvertTo-Json | Set-Content -LiteralPath $Script:NodePwFile -Encoding ASCII
  } catch { }
}
function Pref([string]$Name, $Default) {
  if ($prefs -and ($prefs.PSObject.Properties.Name -contains $Name) -and $null -ne $prefs.$Name) { return $prefs.$Name }
  return $Default
}

# ------------------------------------------------------------------ what is being made
Add-Header 'What are you setting up?' ('A Raspberry Pi (this writes its SD card), or an old 64-bit PC, laptop or desktop: this writes a USB drive ' +
  'that installs Debian 12, AllStarLink 3 and allstarVCR on it, erasing its disk.')
$targetRow = New-Object System.Windows.Forms.FlowLayoutPanel
$targetRow.AutoSize = $true; $targetRow.WrapContents = $false; $targetRow.FlowDirection = 'TopDown'
$piRadio = New-Object System.Windows.Forms.RadioButton
$piRadio.Text = 'Raspberry Pi (SD card)'; $piRadio.AutoSize = $true
$pcRadio = New-Object System.Windows.Forms.RadioButton
$pcRadio.Text = 'PC (USB drive): 64-bit, 2 GB memory, 8 GB disk or more'; $pcRadio.AutoSize = $true
$pcRadio.Checked = ((Pref 'Target' 'pi') -eq 'pc'); $piRadio.Checked = -not $pcRadio.Checked
$targetRow.Controls.Add($piRadio); $targetRow.Controls.Add($pcRadio)
[void](Add-Row 'Target' 'Node hardware' $targetRow 'A PC needs a USB drive of 2 GB or more. Its whole internal disk is erased when it installs.')

# ------------------------------------------------------------------ station
Add-Header 'Your station' 'These set up the AllStarLink node itself, like "sudo asl-menu" would.'
[void](Add-Row 'Callsign' 'Callsign' (New-Text (Pref 'Callsign' '') -Width 140))
[void](Add-Row 'NodeNumber' 'AllStar node number' (New-Text (Pref 'NodeNumber' '') -Width 140) 'Your node number from the AllStarLink portal. 1000-1999 = private (unregistered) node.')
$npw = New-Text '' -Secret -Width 220
[void](Add-Row 'NodePassword' 'Node password' $npw ('The node password from the AllStarLink portal (not your portal login). ' +
  'It is remembered on this PC (encrypted, for your Windows login only) for the next card for the same node.'))
[void](Add-ShowToggle $npw)
# Fill in the remembered password for this node number, unless one was typed by hand.
$Script:NpwAuto = $true
$npw.add_TextChanged({ if ($npw.Focused) { $Script:NpwAuto = (-not $npw.Text) } })
$fillNpw = {
  if (-not $Script:NpwAuto) { return }
  $npw.Text = Get-SavedNodePassword $Fields.NodeNumber.Text
}
$Fields.NodeNumber.add_TextChanged($fillNpw)
& $fillNpw

# Where to find the node password: two buttons straight to the portal (you must log in first).
$help = New-Object System.Windows.Forms.TableLayoutPanel
$help.AutoSize = $true; $help.ColumnCount = 1; $help.BackColor = $Pal.Bg2
$help.Padding = New-Object System.Windows.Forms.Padding(14, 10, 14, 12)
$help.Margin = New-Object System.Windows.Forms.Padding(0, 6, 0, 4)
$help.add_Paint({
    param($s, $e)
    $p = New-Object System.Drawing.Pen($Pal.Line); $e.Graphics.DrawRectangle($p, 0, 0, $s.Width - 1, $s.Height - 1); $p.Dispose()
    $b = New-Object System.Drawing.SolidBrush($Pal.Amber); $e.Graphics.FillRectangle($b, 0, 0, 3, $s.Height); $b.Dispose()
  })
$helpTitle = New-Object System.Windows.Forms.Label
$helpTitle.Text = 'WHERE TO FIND THE NODE PASSWORD'; $helpTitle.AutoSize = $true
$helpTitle.Font = F 8 Bold -Mono; $helpTitle.ForeColor = $Pal.Amber2
$helpTitle.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 4)
$helpText = New-Object System.Windows.Forms.Label
$helpText.AutoSize = $true; $helpText.MaximumSize = New-Object System.Drawing.Size(470, 0); $helpText.ForeColor = $Pal.Muted
$helpText.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 8)
function Update-PortalHelp {
  $n = $Fields.NodeNumber.Text.Trim()
  $which = if ($n -match '^\d{4,7}$') { "node $n" } else { 'your node' }
  $helpText.Text = "It is on the AllStarLink portal, and it is not your portal login. Log in first, then open Node Settings, click $which and copy its password."
}
$helpButtons = New-Object System.Windows.Forms.FlowLayoutPanel
$helpButtons.AutoSize = $true; $helpButtons.WrapContents = $false
$helpButtons.Margin = New-Object System.Windows.Forms.Padding(0)
$loginBtn = New-Button "1   Log in to AllStarLink $Script:Arrow"
$loginBtn.Margin = New-Object System.Windows.Forms.Padding(0, 0, 8, 0)
$loginBtn.add_Click({ Start-Process $Script:PortalUrl })
$nodesBtn = New-Button "2   Open Node Settings $Script:Arrow"
$nodesBtn.Margin = New-Object System.Windows.Forms.Padding(0)
$nodesBtn.add_Click({ Start-Process $Script:NodeSettingsUrl })
$tip.SetToolTip($loginBtn, $Script:PortalUrl)
$tip.SetToolTip($nodesBtn, "$Script:NodeSettingsUrl (log in first)")
$helpButtons.Controls.Add($loginBtn); $helpButtons.Controls.Add($nodesBtn)
$help.Controls.Add($helpTitle); $help.Controls.Add($helpText); $help.Controls.Add($helpButtons)
$npw.Parent.Controls.Add($help); $npw.Parent.Controls.SetChildIndex($help, 2)
$Fields.NodeNumber.add_TextChanged({ Update-PortalHelp })
Update-PortalHelp

$typeBox = New-Object System.Windows.Forms.ComboBox
$typeBox.DropDownStyle = 'DropDownList'
foreach ($k in $Script:NodeTypes.Keys) { [void]$typeBox.Items.Add($Script:NodeTypes[$k]) }
$typeBox.SelectedIndex = [Math]::Max(0, @($Script:NodeTypes.Keys).IndexOf((Pref 'NodeType' 'hotspot')))
[void](Add-Row 'NodeType' 'Node type' $typeBox 'Radio nodes use a USB radio interface (SimpleUSB). Fine-tune audio later with sudo asl-menu.')
[void](Add-Row 'Description' 'Description (optional)' (New-Text (Pref 'Description' '')) 'e.g. 2m Simplex Node - City, ST')
[void](Add-Row 'Location' 'Location (optional)' (New-Text (Pref 'Location' '')) 'City, ST or grid square')
$tzBox = New-Object System.Windows.Forms.ComboBox
$tzBox.DropDownStyle = 'DropDown'
foreach ($z in $Script:TimeZones) { [void]$tzBox.Items.Add($z) }
$tzBox.Text = Pref 'TimeZone' (Get-DefaultTimeZone)
[void](Add-Row 'TimeZone' 'Time zone' $tzBox 'Schedules and every time on the dashboard use this zone.')
[void](Add-Row 'IaxPort' 'AllStar port (UDP)' (New-Text ([string](Pref 'IaxPort' '4569')) -Width 80) (
    'The UDP port other nodes connect to. Leave it at 4569 unless another node on the same internet connection already uses 4569 ' +
    '(then use 4570, 4571, ...). Forward this UDP port on your router to the node.'))
[void](Add-Row 'RegIax' '' (New-Check 'T-Mobile Home Internet, cellular or CGNAT (register over IAX)' ([bool](Pref 'RegIax' $false))) (
    'AllStarLink normally registers nodes over HTTP. On T-Mobile Home Internet and similar connections other nodes then cannot ' +
    'connect to yours; IAX registration keeps a connection open so they can. Can be changed later in the dashboard (Settings).'))

# ------------------------------------------------------------------ Pi login
Add-Header 'Raspberry Pi login' 'The card has no default user. You will use this for SSH and the Cockpit web console.'
$loginCard = $Script:Card
$hostBox = New-Text (Pref 'Hostname' '') -Width 220
$Script:HostEdited = [bool](Pref 'Hostname' '')
$hostBox.add_TextChanged({ if ($hostBox.Focused) { $Script:HostEdited = $true } })
$Fields.NodeNumber.add_TextChanged({ if (-not $Script:HostEdited) { $hostBox.Text = "node$($Fields.NodeNumber.Text.Trim())" } })
if (-not $hostBox.Text) { $hostBox.Text = "node$($Fields.NodeNumber.Text.Trim())" }
[void](Add-Row 'Hostname' 'Hostname' $hostBox 'The node will be reachable as <hostname>.local on your network.')
[void](Add-Row 'User' 'Username' (New-Text (Pref 'User' 'asl') -Width 220))
$ppw = New-Text '' -Secret -Width 220
[void](Add-Row 'Password' 'Password' $ppw)
[void](Add-Row 'Password2' 'Confirm password' (New-Text '' -Secret -Width 220))
[void](Add-ShowToggle $ppw $Fields.Password2)
Add-MatchCheck 'Password' 'Password2'

# ------------------------------------------------------------------ Wi-Fi
Add-Header 'Wi-Fi' 'Leave "Use Wi-Fi" off if the node will be plugged into Ethernet (recommended for a PC).'
$wifiOn = New-Check 'Use Wi-Fi' ([bool](Pref 'UseWifi' $true))
[void](Add-Row 'UseWifi' '' $wifiOn)
[void](Add-Row 'WifiSsid' 'Network name (SSID)' (New-Text (Pref 'WifiSsid' '') -Width 260))
$wpw = New-Text '' -Secret -Width 260
[void](Add-Row 'WifiPassword' 'Wi-Fi password' $wpw 'Only a hashed key is written to the card, not this password.')
$showW = Add-ShowToggle $wpw
[void](Add-Row 'WifiCountry' 'Country code' (New-Text (Pref 'WifiCountry' 'US') -Width 60) 'Two letters, e.g. US, CA, GB. Sets the legal Wi-Fi channels.')
[void](Add-Row 'WifiHidden' '' (New-Check 'Hidden network' ([bool](Pref 'WifiHidden' $false))))
$wifiToggle = {
  # Read-only rather than disabled: disabled boxes ignore the dark colors and turn light gray.
  foreach ($k in 'WifiSsid', 'WifiPassword', 'WifiCountry') {
    $Fields[$k].ReadOnly = -not $wifiOn.Checked
    $Fields[$k].TabStop = $wifiOn.Checked
    $Fields[$k].ForeColor = if ($wifiOn.Checked) { $Pal.Text } else { $Pal.Line2 }
  }
  $Fields.WifiHidden.Enabled = $wifiOn.Checked
  $showW.Enabled = $wifiOn.Checked
}

# ------------------------------------------------------------------ dashboard
Add-Header 'allstarVCR dashboard' 'The web dashboard that runs on the node (scheduler, net guide, recorder).'
[void](Add-Row 'DashUser' 'Dashboard login' (New-Text (Pref 'DashUser' 'admin') -Width 220))
$dpw = New-Text '' -Secret -Width 220
[void](Add-Row 'DashPassword' 'Dashboard password' $dpw 'Protects the dashboard. Anyone who can open it can key your transmitter.')
[void](Add-Row 'DashPassword2' 'Confirm password' (New-Text '' -Secret -Width 220))
[void](Add-ShowToggle $dpw $Fields.DashPassword2)
Add-MatchCheck 'DashPassword' 'DashPassword2'
[void](Add-Row 'AppPort' 'Dashboard port' (New-Text ([string](Pref 'AppPort' '8080')) -Width 80))
[void](Add-Row 'AutoUpdates' '' (New-Check 'Install nightly Debian security updates (never Asterisk/ASL, never reboots)' ([bool](Pref 'AutoUpdates' $true))))
# https with no browser warning on this PC (see New-NodeTls). Needs .NET Framework 4.7.2+.
$Script:TlsAvailable = [bool]('System.Security.Cryptography.X509Certificates.CertificateRequest' -as [type])
$httpsBox = New-Check 'Secure https for the dashboard and Cockpit (no browser warning on this PC)' ($Script:TlsAvailable -and [bool](Pref 'Https' $true))
[void](Add-Row 'Https' '' $httpsBox ("Makes a certificate for <hostname>.local and adds a certificate authority to this PC that can only vouch for that one name. " +
    "Its private key is thrown away, so it can never sign anything else. Other devices show the usual warning unless you install the .crt file saved on your Desktop."))
if (-not $Script:TlsAvailable) { $httpsBox.Enabled = $false; $httpsBox.Text += ' (needs .NET Framework 4.7.2 or later)' }

# ------------------------------------------------------------------ 44Net Connect (optional)
Add-Header '44Net Connect (optional)' ('Only if your internet provider uses CGNAT (you cannot forward ports, so other nodes cannot connect to yours). ' +
  'A free 44Net Connect tunnel from ARDC gives the node its own public 44.x.x.x address; only AllStarLink connections are let in on it.')
$wgOn = New-Check 'Route the node through 44Net Connect (WireGuard)' $false
[void](Add-Row 'UseWg44' '' $wgOn)
$wgLink = New-Object System.Windows.Forms.LinkLabel
$wgLink.AutoSize = $true; $wgLink.MaximumSize = New-Object System.Drawing.Size(500, 0)
$wgLink.Text = 'Get a tunnel at connect.44net.cloud: sign in, create a WireGuard tunnel, then copy its config and private key here.'
[void]$wgLink.Links.Add(16, 19, 'https://connect.44net.cloud/')
$wgLink.add_LinkClicked({ param($sender, $e) Start-Process $e.Link.LinkData })
[void](Add-Row '' '' $wgLink)
$wgConf = New-Object System.Windows.Forms.TextBox
$wgConf.Multiline = $true; $wgConf.AcceptsReturn = $true; $wgConf.WordWrap = $false; $wgConf.ScrollBars = 'Both'
$wgConf.Width = 500; $wgConf.Height = 150; $wgConf.Font = F 9 -Mono
[void](Add-Row 'Wg44Config' 'WireGuard config' $wgConf 'Paste the config exactly as the 44Net Connect portal shows it.')
$wgKey = New-Text '' -Secret -Width 380
[void](Add-Row 'Wg44Key' 'Private key' $wgKey 'Shown once when you create the tunnel. Not needed if the config above already contains it.')
[void](Add-ShowToggle $wgKey)

[System.Windows.Forms.Application]::DoEvents()   # keep the "Starting" window painted
# ------------------------------------------------------------------ image + card
Add-Header 'Write the card' 'Uses the official AllStarLink image and the official Raspberry Pi Imager.'
$writeCard = $Script:Card
$imgLabel = New-Object System.Windows.Forms.Label
$imgLabel.AutoSize = $true; $imgLabel.MaximumSize = New-Object System.Drawing.Size(500, 0)
$imgLabel.Text = 'Checking the latest AllStarLink image...'
[void](Add-Row '' 'AllStarLink image' $imgLabel)
$imgDlBtn = New-Button 'Download now'
$imgDlBtn.Margin = New-Object System.Windows.Forms.Padding(0, 6, 0, 2)
$imgDlBtn.Visible = $false
$tip.SetToolTip($imgDlBtn, 'Download and check the image now, so writing later starts right away. Nothing is written.')
$imgLabel.Parent.Controls.Add($imgDlBtn)
$imgFileBtn = New-Button 'Use an image file I already downloaded...'
$imgFileBtn.Margin = New-Object System.Windows.Forms.Padding(0, 6, 0, 2)
$imgLabel.Parent.Controls.Add($imgFileBtn)

$imagerLabel = New-Object System.Windows.Forms.LinkLabel
$imagerLabel.AutoSize = $true; $imagerLabel.MaximumSize = New-Object System.Drawing.Size(500, 0)
[void](Add-Row '' 'Raspberry Pi Imager' $imagerLabel)
$imagerBtn = New-Button 'Locate rpi-imager.exe...'
$imagerBtn.Margin = New-Object System.Windows.Forms.Padding(0, 6, 0, 2)
$imagerLabel.Parent.Controls.Add($imagerBtn)

$cardBox = New-Object System.Windows.Forms.ComboBox
$cardBox.DropDownStyle = 'DropDownList'; $cardBox.Width = 470; $cardBox.DropDownWidth = 620
[void](Add-Row 'Card' 'SD card' $cardBox 'Only removable USB/SD drives up to 1 TB are listed. The list updates by itself when you insert or remove one.')
$cardWarn = New-Object System.Windows.Forms.Label
$cardWarn.AutoSize = $true; $cardWarn.MaximumSize = New-Object System.Drawing.Size(470, 0)
$cardWarn.ForeColor = $Pal.Red2; $cardWarn.Visible = $false
$cardWarn.Margin = New-Object System.Windows.Forms.Padding(0, 6, 0, 0)
$cardBox.Parent.Controls.Add($cardWarn); $cardBox.Parent.Controls.SetChildIndex($cardWarn, 1)
$refreshBtn = New-Button 'Rescan drives'
$refreshBtn.Margin = New-Object System.Windows.Forms.Padding(0, 6, 0, 2)
$tip.SetToolTip($refreshBtn, 'Look for SD cards again (it also happens by itself every few seconds).')
$cardBox.Parent.Controls.Add($refreshBtn); $cardBox.Parent.Controls.SetChildIndex($refreshBtn, 2)
# Backups: once a node is set up and working, save its whole card (one-to-one) to a file on this PC,
# and write it back to a card later: same node, same settings, nothing to set up again.
$backupRow = New-Object System.Windows.Forms.FlowLayoutPanel
$backupRow.AutoSize = $true; $backupRow.WrapContents = $true
$backupRow.Margin = New-Object System.Windows.Forms.Padding(0, 4, 0, 2)
$backupBtn = New-Button 'Back up this card to a file...'
$backupBtn.Margin = New-Object System.Windows.Forms.Padding(0, 0, 8, 0)
$restoreBtn = New-Button 'Restore a backup to this card...'
$restoreBtn.Margin = New-Object System.Windows.Forms.Padding(0)
$tip.SetToolTip($backupBtn, 'After the node is set up and working: shut it down, put its card (or drive) in this PC, and save all of it to a file.')
$tip.SetToolTip($restoreBtn, 'Write a saved backup back to a card or drive (same size or larger). Everything on it is replaced.')
$backupRow.Controls.Add($backupBtn); $backupRow.Controls.Add($restoreBtn)
$cardBox.Parent.Controls.Add($backupRow); $cardBox.Parent.Controls.SetChildIndex($backupRow, 3)
$confirm = New-Check 'I understand that EVERYTHING on the selected card will be erased.'
$confirm.ForeColor = $Pal.Red2
[void](Add-Row '' '' $confirm)
# PC drives only: install with no screen or keyboard. Like Rufus, a second box confirms the risk.
$autoOn = New-Check 'Install without asking (for a PC with no screen or keyboard)'
[void](Add-Row 'AutoInstall' '' $autoOn ('The drive starts installing 10 seconds after the PC starts from it, and erases the PC''s disk without a question. ' +
    'When the install is done it erases your settings from the drive and boots the PC''s own disk from then on.'))
$autoAck = New-Object System.Windows.Forms.CheckBox
$autoAck.Text = 'I understand: ANY computer that starts from this drive has its whole disk ERASED, without asking, until the install has finished. I will only plug it into the node PC.'
$autoAck.AutoSize = $false; $autoAck.Size = New-Object System.Drawing.Size(470, 54)
$autoAck.CheckAlign = 'TopLeft'; $autoAck.TextAlign = 'TopLeft'; $autoAck.ForeColor = $Pal.Red2
[void](Add-Row 'AutoAck' '' $autoAck)
$autoOn.add_CheckedChanged({ $autoAck.Enabled = $autoOn.Checked; if (-not $autoOn.Checked) { $autoAck.Checked = $false } })
$autoAck.Enabled = $false

$logBox = New-Object System.Windows.Forms.TextBox
$logBox.Multiline = $true; $logBox.ReadOnly = $true; $logBox.ScrollBars = 'Vertical'
$logBox.Width = 500; $logBox.Height = 120; $logBox.Font = F 8.5 -Mono
[void](Add-Row '' 'Log' $logBox)

[System.Windows.Forms.Application]::DoEvents()   # keep the "Starting" window painted
# ------------------------------------------------------------------ apply the theme to every control
function Set-Theme($Parent) {
  foreach ($c in $Parent.Controls) {
    switch ($c.GetType().Name) {
      'TextBox' {
        $c.BorderStyle = 'FixedSingle'; $c.BackColor = $Pal.Bg2
        if ($c -eq $logBox) { $c.ForeColor = $Pal.Muted } else { $c.ForeColor = $Pal.Text }
      }
      'ComboBox' { $c.FlatStyle = 'Flat'; $c.BackColor = $Pal.Bg2; $c.ForeColor = $Pal.Text }
      'RadioButton' { $c.FlatStyle = 'Flat'; $c.Cursor = 'Hand'; $c.ForeColor = $Pal.Text }
      'CheckBox' {
        $c.FlatStyle = 'Flat'
        $c.FlatAppearance.BorderColor = $Pal.Line2
        $c.FlatAppearance.CheckedBackColor = $Pal.Bg2
        $c.Cursor = 'Hand'
      }
      'LinkLabel' { $c.LinkColor = $Pal.Amber2; $c.ActiveLinkColor = $Pal.Amber; $c.VisitedLinkColor = $Pal.Amber2; $c.ForeColor = $Pal.Muted }
      'Button' {
        $c.FlatStyle = 'Flat'; $c.Cursor = 'Hand'; $c.UseVisualStyleBackColor = $false
        if ($c.Tag -eq 'primary') {
          # Like "Get set up" on the site: amber, dark text.
          $c.BackColor = $Pal.Amber; $c.ForeColor = $Pal.Ink
          $c.FlatAppearance.BorderSize = 0
          $c.FlatAppearance.MouseOverBackColor = $Pal.Amber2
          $c.FlatAppearance.MouseDownBackColor = $Pal.Amber
        } else {
          $c.BackColor = $Pal.Panel2; $c.ForeColor = $Pal.Text
          $c.FlatAppearance.BorderColor = $Pal.Line2
          $c.FlatAppearance.MouseOverBackColor = $Pal.Line
          $c.FlatAppearance.MouseDownBackColor = $Pal.Line2
        }
      }
    }
    if ($c.Controls.Count) { Set-Theme $c }
  }
}
Set-Theme $form
Fit-ToScreen
Resize-Sections
$form.add_Load({ Fit-ToScreen; Resize-Sections })
$wifiOn.add_CheckedChanged($wifiToggle); & $wifiToggle
$wgToggle = {
  foreach ($c in $wgConf, $wgKey) {
    $c.ReadOnly = -not $wgOn.Checked; $c.TabStop = $wgOn.Checked
    $c.ForeColor = if ($wgOn.Checked) { $Pal.Text } else { $Pal.Line2 }
  }
}
$wgOn.add_CheckedChanged($wgToggle); & $wgToggle
# A disabled button keeps the dark text on amber unreadable, so dim it instead.
$writeBtn.add_EnabledChanged({
    if ($writeBtn.Enabled) { $writeBtn.BackColor = $Pal.Amber; $writeBtn.Text = $(if ($Script:Pc) { 'Write USB drive' } else { 'Write card' }) }
    else { $writeBtn.BackColor = $Pal.Line2; $writeBtn.Text = 'Writing...' }
  })

[System.Windows.Forms.Application]::DoEvents()   # keep the "Starting" window painted
# ------------------------------------------------------------------ state: image, Imager, cards
$Script:Image = $null          # @{ Name; Url; Sha256; Size; File; Local }
$Script:ImagerPath = Find-Imager

function Update-ImagerLabel {
  $imagerLabel.Links.Clear()
  if ($Script:ImagerPath) {
    $imagerLabel.Text = $Script:ImagerPath
  } else {
    $imagerLabel.Text = 'Not found. Install Raspberry Pi Imager 2.0 or later (click here), then restart this program.'
    [void]$imagerLabel.Links.Add(0, $imagerLabel.Text.Length, $Script:ImagerUrl)
  }
}
$imagerLabel.add_LinkClicked({ param($sender, $e) if ($e.Link.LinkData) { Start-Process $e.Link.LinkData } })
$imagerBtn.add_Click({
    $dlg = New-Object System.Windows.Forms.OpenFileDialog
    $dlg.Filter = 'rpi-imager.exe|rpi-imager.exe'
    if ($dlg.ShowDialog() -eq 'OK') { $Script:ImagerPath = $dlg.FileName; Update-ImagerLabel }
  })
Update-ImagerLabel

$Script:Cards = @()
$Script:CardSig = $null
$Script:Writing = $false

function Update-CardWarning {
  $i = $cardBox.SelectedIndex
  if ($i -ge 0 -and $i -lt $Script:Cards.Count -and $Script:Cards[$i].Risky) {
    $cardWarn.Text = "This looks like a USB hard drive or SSD, not $(if ($Script:Pc) { 'a USB stick' } else { 'an SD card' }) ($($Script:Cards[$i].Why)). Writing erases the whole drive. Pick the $Script:Noun instead, unless you are sure."
    $cardWarn.Visible = $true
  } else {
    $cardWarn.Visible = $false
  }
}

# -Quiet: the automatic rescan; does nothing unless the drives changed, and keeps the selection.
function Update-Cards([switch]$Quiet) {
  $found = @(Get-CardDisks)
  $sig = (@($found | ForEach-Object { "$($_.Number)|$($_.Label)" }) -join ';') + "|$Script:DiskError"
  if ($Quiet -and $sig -eq $Script:CardSig) { return }
  $Script:CardSig = $sig
  $keep = $null
  $sel = $cardBox.SelectedIndex
  if ($sel -ge 0 -and $sel -lt $Script:Cards.Count) { $keep = $Script:Cards[$sel].Number }
  $Script:Cards = $found
  $cardBox.BeginUpdate()
  $cardBox.Items.Clear()
  foreach ($c in $found) { [void]$cardBox.Items.Add($c.Label) }
  if (-not $found.Count) {
    $msg = if ($Script:DiskError) { "(could not list the drives: $Script:DiskError)" } else { "(no $Script:Noun found yet: insert one and it will appear here)" }
    [void]$cardBox.Items.Add($msg)
    $cardBox.SelectedIndex = 0
  } else {
    $i = -1
    for ($k = 0; $k -lt $found.Count; $k++) { if ($null -ne $keep -and $found[$k].Number -eq $keep) { $i = $k } }
    # One drive and it looks like an SD card: pick it. Never pre-select a drive that looks like a hard drive.
    if ($i -lt 0 -and $found.Count -eq 1 -and -not $found[0].Risky) { $i = 0 }
    $cardBox.SelectedIndex = $i
  }
  $cardBox.EndUpdate()
  Update-CardWarning
}
$cardBox.add_SelectedIndexChanged({ Update-CardWarning })
$refreshBtn.add_Click({
    $form.UseWaitCursor = $true
    try { Update-Cards; if (-not $Script:Writing) { Load-Manifest } } finally { $form.UseWaitCursor = $Script:Writing }
  })
Update-Cards

# Rescan every few seconds, so a card inserted (or removed) after the program opened shows up.
$scanTimer = New-Object System.Windows.Forms.Timer
$scanTimer.Interval = 4000
$scanTimer.add_Tick({
    if ($Script:Writing -or $cardBox.DroppedDown) { return }
    try { Update-Cards -Quiet } catch { }
  })
$form.add_Shown({ $scanTimer.Start() })
$form.add_FormClosed({ $scanTimer.Stop() })

# The image for each kind of node: the AllStarLink Pi image, or the allstarVCR PC installer.
$Script:Images = @{ pi = $null; pc = $null }
$Script:ImageText = @{ pi = 'Checking the latest AllStarLink image...'; pc = 'Checking the latest allstarVCR PC installer...' }
# Says what is on this PC right now (checked each time: the file may have been deleted meanwhile).
function Update-ImageLabel {
  $k = if ($Script:Pc) { 'pc' } else { 'pi' }
  $img = $Script:Images[$k]
  $Script:Image = $img
  $imgDlBtn.Visible = $false
  if (-not $img) { $imgLabel.Text = $Script:ImageText[$k]; return }
  $have = [bool]($img.File -and (Test-Path -LiteralPath $img.File))
  if ($img.Local) {
    $imgLabel.Text = if ($have) { "$($img.File) (your file; Imager verifies the write)" } else { "$($img.File) is no longer there. Pick it again, or click Rescan drives to use the download." }
    return
  }
  $note = if ($Script:ImageText[$k]) { "`n$($Script:ImageText[$k])" } else { '' }
  if ($have) {
    $imgLabel.Text = "$($img.Label)`nDownloaded and ready.$note"
  } else {
    $imgLabel.Text = ("{0}`nNot downloaded yet ({1:N0} MB): it downloads when you write, or click Download now.{2}" -f $img.Label, ($img.Size / 1MB), $note)
    $imgDlBtn.Visible = $true
    $imgDlBtn.Enabled = -not $Script:Writing
  }
}
function Load-Manifest {
  try {
    $m = Invoke-RestMethod -Uri $Script:ManifestUrl -UseBasicParsing -TimeoutSec 30
    $os = @($m.os_list)[0]
    if (-not $os.url -or -not $os.image_download_sha256) { throw 'manifest has no image' }
    if ($os.init_format -and $os.init_format -ne 'systemd') {
      throw "this image uses '$($os.init_format)' setup, which this version of the Node Builder does not support"
    }
    $file = Join-Path $Script:CacheDir ([IO.Path]::GetFileName(([Uri]$os.url).AbsolutePath))
    if (-not ($Script:Images.pi -and $Script:Images.pi.Local)) {
      $Script:Images.pi = @{ Name = $os.name; Label = "$($os.name), released $($os.release_date)"; Url = $os.url; Sha256 = $os.image_download_sha256.ToLower(); Size = [long]$os.image_download_size; File = $file; Local = $false }
    }
    $Script:ImageText.pi = ''
  } catch {
    $Script:ImageText.pi = if ($Script:Images.pi) { "(Could not check for a newer image: $($_.Exception.Message))" } else {
      "Could not get the image list from AllStarLink: $($_.Exception.Message)`nCheck the internet connection, or use an image file you downloaded from repo.allstarlink.org/images/pi." }
  }
  try {
    $m = Invoke-RestMethod -Uri $Script:PcManifestUrl -UseBasicParsing -TimeoutSec 30
    if (-not $m.url -or "$($m.sha256)" -notmatch '^[0-9a-fA-F]{64}$') { throw 'the list has no image' }
    $file = Join-Path $Script:CacheDir ([IO.Path]::GetFileName(([Uri]$m.url).AbsolutePath))
    if (-not ($Script:Images.pc -and $Script:Images.pc.Local)) {
      $Script:Images.pc = @{ Name = $m.name; Label = "$($m.name), released $($m.released)"; Url = $m.url; Sha256 = "$($m.sha256)".ToLower(); Size = [long]$m.size; File = $file; Local = $false }
    }
    $Script:ImageText.pc = ''
    # An older installer left in the download folder (each release has its own file name): 1.2 GB each.
    if (-not $Script:Writing) {
      Get-ChildItem -LiteralPath $Script:CacheDir -Filter 'allstarvcr-pc-installer-*.iso*' -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -ne $file } | Remove-Item -Force -ErrorAction SilentlyContinue
    }
  } catch {
    $Script:ImageText.pc = if ($Script:Images.pc) { "(Could not check for a newer installer: $($_.Exception.Message))" } else {
      "Could not get the allstarVCR PC installer: $($_.Exception.Message)`nCheck the internet connection, or use the .iso file downloaded from allstarvcr.com/install." }
  }
  Update-ImageLabel
}
$imgFileBtn.add_Click({
    $dlg = New-Object System.Windows.Forms.OpenFileDialog
    $dlg.Filter = if ($Script:Pc) { 'allstarVCR PC installer (*.iso)|*.iso' } else { 'AllStarLink Pi image (*.img.xz;*.img)|*.img.xz;*.img' }
    if ($dlg.ShowDialog() -eq 'OK') {
      $k = if ($Script:Pc) { 'pc' } else { 'pi' }
      $Script:Images[$k] = @{ Name = [IO.Path]::GetFileName($dlg.FileName); Url = $null; Sha256 = $null; Size = 0; File = $dlg.FileName; Local = $true }
      $Script:ImageText[$k] = "$($dlg.FileName) (your file; Imager verifies the write)"
      Update-ImageLabel
    }
  })

# Switch between a Raspberry Pi card and a PC drive: texts, image, drive list, PC-only options.
function Set-CardText($Card, [string]$Title, [string]$Sub) {
  try {
    $Card.Controls[0].Controls[1].Text = $Title.ToUpper()
    if ($Card.Controls.Count -gt 1 -and $Card.Controls[1] -is [System.Windows.Forms.Label]) { $Card.Controls[1].Text = $Sub }
  } catch { }
}
# A row made by Add-Row: its control's panel and that row's label. The label is the one Add-Row
# recorded, not looked up by grid position: once a row is hidden the grid reflows, a position
# lookup finds the wrong control, and every later row slips one cell (the Log box ended up squeezed
# into the label column in Raspberry Pi mode).
function Get-RowParts($Control) {
  $panel = $Control.Parent
  return @{ Panel = $panel; Label = $Script:RowLabels[$panel] }
}
function Set-RowVisible($Control, [bool]$Visible) {
  $r = Get-RowParts $Control
  $r.Panel.Visible = $Visible
  if ($r.Label -and $r.Label -ne $r.Panel) { $r.Label.Visible = $Visible }
}
function Set-RowLabel($Control, [string]$Text) {
  $r = Get-RowParts $Control
  if ($r.Label -is [System.Windows.Forms.Label]) { $r.Label.Text = $Text }
}
function Update-Target {
  $Script:Pc = $pcRadio.Checked
  $Script:Noun = if ($Script:Pc) { 'USB drive' } else { 'SD card' }
  $Script:MinDriveBytes = if ($Script:Pc) { 1.8GB } else { 7GB }
  if ($Script:Pc) {
    Set-CardText $loginCard 'PC login' 'The user for this PC: its screen, SSH and the Cockpit web console.'
    Set-CardText $writeCard 'Write the USB drive' ('Uses the allstarVCR PC installer (Debian 12, AllStarLink 3 and allstarVCR, all on the drive) ' +
      'and Raspberry Pi Imager to write it. Your settings go onto the drive; the installer erases them from it when it has finished.')
    Set-RowLabel $imgLabel 'PC installer'
    $confirm.Text = 'I understand that EVERYTHING on the selected USB drive will be erased.'
  } else {
    Set-CardText $loginCard 'Raspberry Pi login' 'The card has no default user. You will use this for SSH and the Cockpit web console.'
    Set-CardText $writeCard 'Write the card' 'Uses the official AllStarLink image and the official Raspberry Pi Imager.'
    Set-RowLabel $imgLabel 'AllStarLink image'
    $confirm.Text = 'I understand that EVERYTHING on the selected card will be erased.'
    $autoOn.Checked = $false
  }
  Set-RowLabel $cardBox $Script:Noun
  Set-RowVisible $autoOn $Script:Pc
  Set-RowVisible $autoAck $Script:Pc
  if ($writeBtn.Enabled) { $writeBtn.Text = $(if ($Script:Pc) { 'Write USB drive' } else { 'Write card' }) }
  Update-ImageLabel
  Update-Cards
  Resize-Sections
}
$pcRadio.add_CheckedChanged({ Update-Target })

# ------------------------------------------------------------------ collect + validate
function Get-FormSettings {
  $nt = @($Script:NodeTypes.Keys)[[Math]::Max(0, $typeBox.SelectedIndex)]
  [pscustomobject]@{
    Callsign = $Fields.Callsign.Text.Trim().ToUpper(); NodeNumber = $Fields.NodeNumber.Text.Trim()
    NodePassword = $Fields.NodePassword.Text.Trim(); NodeType = $nt
    Description = $Fields.Description.Text.Trim(); Location = $Fields.Location.Text.Trim()
    TimeZone = $tzBox.Text.Trim(); Hostname = $hostBox.Text.Trim(); User = $Fields.User.Text.Trim()
    Password = $Fields.Password.Text; UseWifi = $wifiOn.Checked; WifiSsid = $Fields.WifiSsid.Text
    WifiPassword = $Fields.WifiPassword.Text; WifiCountry = $Fields.WifiCountry.Text.Trim().ToUpper()
    WifiHidden = $Fields.WifiHidden.Checked; DashUser = $Fields.DashUser.Text.Trim()
    DashPassword = $Fields.DashPassword.Text; AppPort = $Fields.AppPort.Text.Trim()
    AutoUpdates = $Fields.AutoUpdates.Checked; Keymap = 'us'
    Https = [bool]($Script:TlsAvailable -and $Fields.Https.Checked)
    UseWg44 = $wgOn.Checked; Wg44Config = $wgConf.Text; Wg44Key = $wgKey.Text
    RegIax = $Fields.RegIax.Checked; IaxPort = $(if ($Fields.IaxPort.Text.Trim()) { $Fields.IaxPort.Text.Trim() } else { '4569' })
    Target = $(if ($Script:Pc) { 'pc' } else { 'pi' })
  }
}

function Show-FieldErrors($errs) {
  foreach ($k in $Script:ErrLabels.Keys) { $Script:ErrLabels[$k].Visible = $false }
  foreach ($k in $errs.Keys) {
    if ($Script:ErrLabels.ContainsKey($k)) { $Script:ErrLabels[$k].Text = $errs[$k]; $Script:ErrLabels[$k].Visible = $true }
  }
}

function Save-Prefs($s) {
  # Never "install without asking": that is chosen again each time.
  $keep = $s | Select-Object Callsign, NodeNumber, NodeType, Description, Location, TimeZone, Hostname, User, UseWifi, WifiSsid, WifiCountry, WifiHidden, DashUser, AppPort, AutoUpdates, Https, RegIax, IaxPort, Target
  $keep | ConvertTo-Json | Set-Content -Path $Script:PrefsFile -Encoding UTF8
}

# ------------------------------------------------------------------ background worker
$Script:Sync = [hashtable]::Synchronized(@{
    Status = ''; Percent = 0; Done = $false; Ok = $false; Error = ''
    Log = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
  })

# Raspberry Pi Imager's command-line mode on Windows attaches to its parent's console and writes
# everything there (AttachConsole + freopen("CONOUT$") in its cli.cpp), not to the pipes it was given.
# Its parent is this (hidden) PowerShell, so its progress ("  Writing: [--->   ] 45 %") and any error
# lands in our own console screen buffer: this reads the buffer's rows back.
$Script:ConsoleReaderSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
namespace AllstarVcr {
  public static class ConsoleText {
    [StructLayout(LayoutKind.Sequential)] struct COORD { public short X; public short Y; }
    [StructLayout(LayoutKind.Sequential)] struct SMALL_RECT { public short Left; public short Top; public short Right; public short Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct CSBI { public COORD Size; public COORD Cursor; public short Attributes; public SMALL_RECT Window; public COORD MaxSize; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetConsoleScreenBufferInfo(IntPtr h, out CSBI info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ReadConsoleOutputCharacterW(IntPtr h, [Out] char[] buf, uint len, COORD at, out uint read);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);
    static IntPtr Open() { return CreateFileW("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero); }
    static bool Bad(IntPtr h) { return h == IntPtr.Zero || h == new IntPtr(-1); }
    /// Row of the console cursor, or -1 when there is no console.
    public static int CursorRow() {
      IntPtr h = Open();
      if (Bad(h)) return -1;
      try { CSBI i; return GetConsoleScreenBufferInfo(h, out i) ? i.Cursor.Y : -1; } finally { CloseHandle(h); }
    }
    /// Text of the rows from..to (inclusive), trailing spaces removed.
    public static string[] Rows(int from, int to) {
      List<string> rows = new List<string>();
      IntPtr h = Open();
      if (Bad(h)) return rows.ToArray();
      try {
        CSBI i;
        if (!GetConsoleScreenBufferInfo(h, out i)) return rows.ToArray();
        int w = i.Size.X;
        if (from < 0) from = 0;
        if (to > i.Size.Y - 1) to = i.Size.Y - 1;
        char[] buf = new char[w];
        for (int y = from; y <= to; y++) {
          COORD at; at.X = 0; at.Y = (short)y;
          uint n;
          rows.Add(ReadConsoleOutputCharacterW(h, buf, (uint)w, at, out n) ? new string(buf, 0, (int)n).TrimEnd() : "");
        }
      } finally { CloseHandle(h); }
      return rows.ToArray();
    }
  }
}
'@

# PC installer drives: the image has a 64 KiB settings slot and two boot-menu countdown spots, each
# occurring exactly once (tools/usb/build-usb.sh, tools/usb/configure-image.py). They are found in a
# copy of the 1.2 GB image and overwritten with text of the same length, so nothing else moves.
$Script:ImagePatchSource = @'
using System;
using System.Collections.Generic;
using System.IO;
namespace AllstarVcr {
  public static class ImagePatch {
    /// Offsets of up to max occurrences of needle in the file.
    public static long[] Find(string path, byte[] needle, int max) {
      List<long> found = new List<long>();
      int n = needle.Length;
      byte[] buf = new byte[8 * 1024 * 1024 + n];
      using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20)) {
        long basePos = 0; int keep = 0;
        while (true) {
          int got = fs.Read(buf, keep, buf.Length - keep);
          int len = keep + got;
          if (len < n) break;
          for (int i = 0; i <= len - n; i++) {
            if (buf[i] != needle[0]) continue;
            int j = 1;
            while (j < n && buf[i + j] == needle[j]) j++;
            if (j == n) { found.Add(basePos + i); if (found.Count >= max) return found.ToArray(); }
          }
          if (got == 0) break;
          keep = n - 1;
          Buffer.BlockCopy(buf, len - keep, buf, 0, keep);
          basePos += len - keep;
        }
      }
      return found.ToArray();
    }
    public static void Write(string path, long offset, byte[] data) {
      using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {
        fs.Seek(offset, SeekOrigin.Begin);
        fs.Write(data, 0, data.Length);
        fs.Flush(true);
      }
    }
  }
}
'@

# Card backups: reads a whole drive (\\.\PhysicalDriveN, sector-aligned 4 MB reads) into a file,
# gzip-compressed if the name ends in .gz (empty space then costs almost nothing; Raspberry Pi Imager
# writes .img.gz files back directly), with a SHA-256 of the raw image. Progress goes to $sync.
$Script:CardBackupSource = @'
using System;
using System.Collections;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
namespace AllstarVcr {
  public static class CardBackup {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    /// Returns the SHA-256 (hex) of the raw drive contents.
    public static string Save(int disk, long size, string outPath, IDictionary sync) {
      SafeFileHandle h = CreateFileW("\\\\.\\PhysicalDrive" + disk, 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (h.IsInvalid) throw new IOException("Could not open the drive for reading (Windows error " + Marshal.GetLastWin32Error() + ")");
      byte[] buf = new byte[4 * 1024 * 1024];
      long done = 0;
      using (FileStream src = new FileStream(h, FileAccess.Read, 4096))
      using (FileStream file = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20))
      using (Stream dst = outPath.EndsWith(".gz", StringComparison.OrdinalIgnoreCase) ? (Stream)new GZipStream(file, CompressionLevel.Fastest) : file)
      using (SHA256 sha = SHA256.Create()) {
        DateTime start = DateTime.UtcNow;
        while (done < size) {
          int want = (int)Math.Min(buf.Length, size - done);
          int n = src.Read(buf, 0, want);
          if (n <= 0) break;
          dst.Write(buf, 0, n);
          sha.TransformBlock(buf, 0, n, null, 0);
          done += n;
          double secs = (DateTime.UtcNow - start).TotalSeconds;
          sync["Percent"] = (int)(done * 100 / size);
          sync["Status"] = string.Format("Backing up: {0:N0} of {1:N0} MB{2}", done / 1048576, size / 1048576,
            secs > 5 ? string.Format(" ({0:N0} MB/s)", done / 1048576.0 / secs) : "");
        }
        sha.TransformFinalBlock(buf, 0, 0);
        if (done < size) throw new IOException(string.Format("The drive stopped answering after {0:N0} MB of {1:N0} MB", done / 1048576, size / 1048576));
        return BitConverter.ToString(sha.Hash).Replace("-", "").ToLowerInvariant();
      }
    }
  }
}
'@

$backupWorker = {
  param($sync, $disk, $size, $out)
  try {
    [void]$sync.Log.Add("Backing up disk $disk ($('{0:N1}' -f ($size / 1GB)) GB) to $out")
    $hash = [AllstarVcr.CardBackup]::Save($disk, $size, $out, $sync)
    $raw = [IO.Path]::GetFileName(($out -replace '\.gz$', ''))
    # The checksum is of the raw card image (what "gzip -d" gives back), as sha256sum prints it.
    [IO.File]::WriteAllText("$out.sha256", "$hash  $raw`n")
    $sync.Result = $hash
    $sync.Percent = 100
    $sync.Ok = $true
    [void]$sync.Log.Add("Backup saved. SHA-256 of the card image: $hash")
  } catch {
    $sync.Error = $_.Exception.Message
    [void]$sync.Log.Add("ERROR: $($_.Exception.Message)")
    Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue   # a partial backup is no backup
  } finally {
    $sync.Done = $true
  }
}

$worker = {
  # $pc: $null for a Raspberry Pi card; for a PC drive @{ Lines = settings lines; Autostart = bool }.
  # $downloadOnly: just download and verify the image ("Download now"), write nothing.
  param($sync, $image, $imager, $firstrun, $device, $pc, $downloadOnly)
  function Say($m) { $sync.Status = $m; [void]$sync.Log.Add($m) }
  $copy = $null
  try {
    # 1. image: download (resumable cache) and verify SHA-256 while downloading
    if (-not $image.Local) {
      $ok = $false
      if (Test-Path $image.File) {
        Say 'Checking the downloaded image...'
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $fs = [IO.File]::OpenRead($image.File)
        try { $h = ($sha.ComputeHash($fs) | ForEach-Object { $_.ToString('x2') }) -join '' } finally { $fs.Close() }
        $ok = ($h -eq $image.Sha256)
        if (-not $ok) { Remove-Item $image.File -Force }
      }
      if (-not $ok) {
        Say "Downloading $($image.Name)..."
        $tmp = "$($image.File).part"
        # A connection that ends early (a proxy or Wi-Fi hiccup) is resumed where it stopped with an
        # HTTP Range request, up to 5 times, hashing as the bytes arrive; a short file is never
        # reported as "damaged".
        $out = [IO.File]::Create($tmp)
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $buf = New-Object byte[] (1MB)
        $done = 0L; $total = -1L; $tries = 0; $err = $null
        try {
          while ($true) {
            $req = [Net.HttpWebRequest]::Create($image.Url)
            $req.UserAgent = 'allstarVCR-NodeBuilder'
            $req.ReadWriteTimeout = 120000
            if ($done -gt 0) { $req.AddRange([long]$done) }
            $resp = $null; $in = $null
            try {
              $resp = $req.GetResponse()
              if ($done -gt 0 -and [int]$resp.StatusCode -ne 206) { throw 'the server would not resume the download' }
              if ($total -lt 0) { $total = $resp.ContentLength }
              $in = $resp.GetResponseStream()
              while (($n = $in.Read($buf, 0, $buf.Length)) -gt 0) {
                $out.Write($buf, 0, $n)
                [void]$sha.TransformBlock($buf, 0, $n, $null, 0)
                $done += $n
                if ($total -gt 0) {
                  $sync.Percent = [int](100 * $done / $total)
                  $sync.Status = ('Downloading image: {0:N0} of {1:N0} MB' -f ($done / 1MB), ($total / 1MB))
                }
              }
            } catch {
              if ($_.Exception.Message -like '*would not resume*') { throw }
              $err = $_.Exception.Message
            } finally {
              if ($in) { $in.Close() }
              if ($resp) { $resp.Close() }
            }
            # No answer at all (offline, server down): report that, as before.
            if ($total -lt 0 -and $err) { throw "Could not download the image: $err" }
            if ($total -le 0 -or $done -ge $total) { break }
            $tries++
            if ($tries -gt 5) { throw ('The download kept stopping early ({0:N0} of {1:N0} MB). Check the internet connection and try again; it continues where it stopped.' -f ($done / 1MB), ($total / 1MB)) }
            Say ('The download stopped at {0:N0} of {1:N0} MB{2}; continuing where it stopped...' -f ($done / 1MB), ($total / 1MB), $(if ($err) { " ($err)" } else { '' }))
            $err = $null
            Start-Sleep -Seconds ([Math]::Min(30, 3 * $tries))
          }
          [void]$sha.TransformFinalBlock($buf, 0, 0)
        } finally { $out.Close() }
        if ($total -gt 0 -and $done -ne $total) { Remove-Item $tmp -Force; throw ('The download is incomplete ({0:N0} of {1:N0} bytes). Please try again.' -f $done, $total) }
        $h = ($sha.Hash | ForEach-Object { $_.ToString('x2') }) -join ''
        if ($h -ne $image.Sha256) { Remove-Item $tmp -Force; throw "The download is damaged (SHA-256 mismatch). Please try again." }
        Move-Item $tmp $image.File -Force
        Say 'Image downloaded and verified (SHA-256 OK).'
      }
    }
    if ($downloadOnly) {
      $sync.Percent = 100
      $sync.Ok = $true
      Say 'Image downloaded and verified: ready to write.'
      return
    }

    # 1b. PC drive: the settings go into a copy of the installer image (its settings slot), and for
    # "install without asking" both boot menus get a 10-second countdown. Same-length text, in place.
    $writeFile = $image.File
    if ($pc) {
      Say 'Adding your settings to a copy of the PC installer image...'
      $copy = Join-Path $env:TEMP ("allstarvcr-pc-{0}.iso" -f ([guid]::NewGuid().ToString('N')))
      Copy-Item -LiteralPath $image.File -Destination $copy -Force
      $ascii = [Text.Encoding]::ASCII
      $isoOld = "# allstarvcr-autostart-isolinux`ntimeout 0000`nontimeout avcrinst"
      $grubOld = "set default=0`nset timeout=-1 # allstarvcr-autostart-grub"
      $at = @{}
      foreach ($spot in @(@('Slot', '#allstarvcr-empty-settings-slot:', 'settings slot'), @('Iso', $isoOld, 'BIOS menu countdown spot'), @('Grub', $grubOld, 'GRUB menu countdown spot'))) {
        $hits = [AllstarVcr.ImagePatch]::Find($copy, $ascii.GetBytes($spot[1]), 2)
        if ($hits.Count -ne 1) { throw "This image has no usable $($spot[2]) (found $($hits.Count)). Is it the allstarVCR PC installer, as downloaded?" }
        $at[$spot[0]] = $hits[0]
      }
      $lines = @($pc.Lines) + @(
        "AVPC_UNATTENDED='$(if ($pc.Autostart) { 1 } else { 0 })'",
        "AVPC_SLOT_OFFSET='$($at.Slot)'", "AVPC_ISOLINUX_OFFSET='$($at.Iso)'", "AVPC_GRUB_OFFSET='$($at.Grub)'")
      $bytes = [Text.Encoding]::UTF8.GetBytes("#ALLSTARVCR-SETTINGS v1`n" + ($lines -join "`n") + "`n#END`n")
      if ($bytes.Length -gt 65536) { throw 'The settings are too long for the drive (64 KB).' }
      $slot = [byte[]]::new(65536)
      [Array]::Copy([byte[]](,10 * 65536), $slot, 65536)
      [Array]::Copy($bytes, $slot, $bytes.Length)
      [AllstarVcr.ImagePatch]::Write($copy, $at.Slot, $slot)
      if ($pc.Autostart) {
        [AllstarVcr.ImagePatch]::Write($copy, $at.Iso, $ascii.GetBytes("# allstarvcr-autostart-isolinux`ntimeout 0100`nontimeout avcrinst"))
        [AllstarVcr.ImagePatch]::Write($copy, $at.Grub, $ascii.GetBytes("set default=0`nset timeout=10 # allstarvcr-autostart-grub"))
      }
      $writeFile = $copy
      Say "Settings added$(if ($pc.Autostart) { ' (this drive installs WITHOUT asking)' } else { '' })."
    }

    # 2. write with Raspberry Pi Imager (CLI): image (+ our firstrun.sh for a Pi card), then Imager
    # verifies and ejects
    $sync.Percent = 0
    $what = if ($pc) { 'USB drive' } elseif (-not $firstrun) { 'backup' } else { 'card' }
    Say "Writing the $what with Raspberry Pi Imager. This takes 5-15 minutes; don't remove the $what."
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $imager
    # No first-run script for a PC drive or when restoring a backup (it is put back exactly as it was).
    $psi.Arguments = if ($firstrun) { "--cli --first-run-script `"$firstrun`" `"$writeFile`" $device" } else { "--cli `"$writeFile`" $device" }
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    [void]$sync.Log.Add("> rpi-imager $($psi.Arguments)")
    $haveConsole = $false
    try { $haveConsole = ([AllstarVcr.ConsoleText]::CursorRow() -ge 0) } catch { }
    $startRow = if ($haveConsole) { [AllstarVcr.ConsoleText]::CursorRow() } else { 0 }
    $p = [Diagnostics.Process]::Start($psi)
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    # Imager's text (see ConsoleReaderSource): "  Writing: [---->    ] 45 %", then "Verifying: ...",
    # each update overwriting the same row. Two steps, each filling the bar from 0, with the same
    # number in the bar and the label (Imager always verifies: we never pass --disable-verify).
    $clean = { param($t) ($t -replace '(\x1b|\u2190)\[[0-9;]*[A-Za-z]', '').Trim() }
    while (-not $p.WaitForExit(500)) {
      if (-not $haveConsole) { continue }
      try {
        $rows = [AllstarVcr.ConsoleText]::Rows($startRow, [AllstarVcr.ConsoleText]::CursorRow())
        for ($i = $rows.Count - 1; $i -ge 0; $i--) {
          $t = & $clean $rows[$i]
          if ($t -match '^(Writing|Verifying)\b.*?(\d{1,3})\s*%') {
            $pct = [Math]::Min(100, [int]$Matches[2])
            $sync.Percent = $pct
            $sync.Status = if ($Matches[1] -eq 'Verifying') { "Step 2 of 2, checking the $($what): $pct %" } else { "Step 1 of 2, writing the $($what): $pct %" }
            break
          }
        }
      } catch { }
    }
    $p.WaitForExit()
    # Everything Imager said (errors included) into the log, minus the progress rows.
    if ($haveConsole) {
      try {
        foreach ($r in [AllstarVcr.ConsoleText]::Rows($startRow, [AllstarVcr.ConsoleText]::CursorRow())) {
          $t = & $clean $r
          if ($t -and $t -notmatch '^(Writing|Verifying)\b.*%$') { [void]$sync.Log.Add($t) }
        }
      } catch { }
    }
    foreach ($text in @($outTask.Result, $errTask.Result)) {
      if ($text) { foreach ($l in ($text -split "`r?`n")) { if ($l.Trim()) { [void]$sync.Log.Add($l.Trim()) } } }
    }
    if ($p.ExitCode -ne 0) { throw "Raspberry Pi Imager failed (exit code $($p.ExitCode)). See the log above." }
    $sync.Percent = 100
    $sync.Ok = $true
    Say "$(if ($pc) { 'USB drive' } else { 'Card' }) written and verified."
  } catch {
    $sync.Error = $_.Exception.Message
    [void]$sync.Log.Add("ERROR: $($_.Exception.Message)")
  } finally {
    # Both hold passwords.
    if ($firstrun) { Remove-Item -LiteralPath $firstrun -Force -ErrorAction SilentlyContinue }
    if ($copy) { Remove-Item -LiteralPath $copy -Force -ErrorAction SilentlyContinue }
    $sync.Done = $true
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 300
$Script:LogShown = 0
$Script:Job = $null
$timer.add_Tick({
    $sync = $Script:Sync
    Set-Progress ([int]$sync.Percent)
    if ($sync.Status) { $statusLabel.Text = $sync.Status }
    while ($Script:LogShown -lt $sync.Log.Count) {
      $logBox.AppendText($sync.Log[$Script:LogShown] + [Environment]::NewLine)
      $Script:LogShown++
    }
    if ($sync.Done) {
      $timer.Stop()
      $Script:Job.PowerShell.EndInvoke($Script:Job.Handle) | Out-Null
      $Script:Job.PowerShell.Dispose()
      $writeBtn.Enabled = $true
      $backupBtn.Enabled = $true; $restoreBtn.Enabled = $true
      $Script:Writing = $false
      $form.UseWaitCursor = $false
      Update-ImageLabel
      if ($Script:JobKind -eq 'download') {
        if ($sync.Ok) { $statusLabel.Text = 'Image downloaded and checked: ready to write.' } else { Show-Error "The download did not finish:`n`n$($sync.Error)" }
        return
      }
      if ($Script:JobKind -eq 'backup') {
        if ($sync.Ok) {
          $len = 0; try { $len = (Get-Item -LiteralPath $Script:BackupFile).Length } catch { }
          [void][System.Windows.Forms.MessageBox]::Show(
            ("Backup saved:`n`n{0}`n({1:N0} MB)`n`nSHA-256 of the card image (also saved next to it):`n{2}`n`nTo put it back on a card: Restore a backup to this card. Raspberry Pi Imager and balenaEtcher can write it too." -f $Script:BackupFile, ($len / 1MB), $sync.Result),
            'Backup saved', 'OK', 'Information')
        } else { Show-Error "The backup was not made:`n`n$($sync.Error)" }
        return
      }
      if ($Script:JobKind -eq 'restore') {
        if ($sync.Ok) {
          [void][System.Windows.Forms.MessageBox]::Show("The backup was written and verified. Put the card back in the node and power it on: it starts exactly as it was when the backup was made.", 'Backup restored', 'OK', 'Information')
        } else { Show-Error "The backup was not written:`n`n$($sync.Error)" }
        return
      }
      if ($sync.Ok) {
        # Only now that the card is written: trust the node's certificate authority on this PC, and
        # save its public certificate for other devices.
        $Script:TlsNote = ''
        if ($Script:Tls) {
          try {
            Install-NodeCa $Script:Tls.CaPublic $Script:Tls.Fqdn
            $Script:TlsNote = 'trusted'
          } catch { $Script:TlsNote = "not trusted on this PC ($($_.Exception.Message))" }
          $Script:CaFile = Join-Path ([Environment]::GetFolderPath('Desktop')) "allstarVCR-$($Script:Tls.Fqdn)-certificate.crt"
          try { Write-LfFile $Script:CaFile $Script:Tls.CaPem } catch { $Script:CaFile = $null }
        }
        Show-Done
      } else {
        Show-Error "The card was not written:`n`n$($sync.Error)"
      }
    }
  })

function Show-Done {
  $s = Get-FormSettings
  $h = $s.Hostname
  if ($Script:Pc) { return (Show-DonePc $s) }
  $info = @"
allstarVCR node card for $($s.Callsign), node $($s.NodeNumber)
Written $(Get-Date -Format 'yyyy-MM-dd HH:mm')

1. Put the card in the Raspberry Pi$(if (-not $s.UseWifi) { ', plug in Ethernet,' }) and power it on.
2. Wait about 30-45 minutes. The Pi sets itself up, installs updates (it may restart),
   configures node $($s.NodeNumber) and installs the dashboard. Leave it powered on.
3. Then open, from a computer on the same network:
     Dashboard:  $(if ($Script:Tls) { 'https' } else { 'http' })://$h.local:$($s.AppPort)      (login: $($s.DashUser))
     Cockpit:    https://$h.local:9090        (login: $($s.User)$(if (-not $Script:Tls) { '; accept the certificate warning' }))
     Allmon3:    http://$h.local/allmon3/
   If .local names don't work on your network, find the Pi's IP address in your router.
   On your router, forward UDP port $($s.IaxPort) to the Pi so other nodes can connect to it.

$(if ($s.UseWg44) { "44Net Connect: the Pi sets up its tunnel at first boot. Its 44.x address is in the progress log`n   and the dashboard (Settings > 44Net Connect). Nodes on the internet connect to it there.`n`n" })Pi login (SSH / Cockpit): $($s.User)
Progress log on the Pi:   sudo cat /var/log/allstarvcr-firstboot.log
Fine-tune radio audio:    sudo asl-menu   (Node Settings > interface tuning)

$(if ($Script:Tls) {
"https: $(if ($Script:TlsNote -eq 'trusted') { "this PC trusts $h.local, so the dashboard and Cockpit open without a warning." } else { "the certificate is on the card, but it is $Script:TlsNote." })
   Use the name $h.local (not the IP address): the certificate is only for that name.
   Other phones/PCs: install $(if ($Script:CaFile) { Split-Path -Leaf $Script:CaFile } else { 'the .crt file' }) (saved on your Desktop) as a trusted
   certificate, or accept the browser warning. Firefox: Settings > Privacy & Security > Certificates >
'Allow Firefox to trust third-party root certificates' if it still warns.
"
})
Passwords are not stored in this file.
"@
  $infoFile = Join-Path ([Environment]::GetFolderPath('Desktop')) "allstarVCR-$($s.Callsign)-node$($s.NodeNumber).txt"
  try { Set-Content -Path $infoFile -Value $info -Encoding UTF8 } catch { $infoFile = $null }
  $msg = $info
  if ($infoFile) { $msg += "`n(Saved to $infoFile)" }
  [void][System.Windows.Forms.MessageBox]::Show($msg, 'Card ready', 'OK', 'Information')
}

function Show-DonePc($s) {
  $h = $s.Hostname
  $proto = if ($Script:Tls) { 'https' } else { 'http' }
  $auto = [bool]$autoOn.Checked
  $info = @"
allstarVCR PC installer drive for $($s.Callsign), node $($s.NodeNumber)
Written $(Get-Date -Format 'yyyy-MM-dd HH:mm')$(if ($auto) { "`n`nTHIS DRIVE INSTALLS WITHOUT ASKING: any computer that starts from it has its disk erased.`nLabel it, and only plug it into the node PC." })

1. Plug the drive into the PC$(if (-not $s.UseWifi) { ', with an Ethernet cable,' }) and start the PC from it: usually F12, F11,
   F10 or Esc right after power-on opens its boot menu (or set USB first in its BIOS/UEFI setup).
2. $(if ($auto) { "It starts installing by itself after 10 seconds and erases the PC's disk without asking." } else { "Choose `"Install allstarVCR node`", then confirm the disk to erase (its model and size are shown)." })
   Installing takes 15-30 minutes; everything comes from the drive. The PC restarts by itself.
   The drive then erases your settings from itself and, if the PC starts from it again, hands over
   to the PC's own disk after 10 seconds. You can remove it once the PC has restarted.
3. The node then sets itself up (about 10 minutes; it needs the internet): node $($s.NodeNumber)$(if ($s.UseWg44) { ', 44Net Connect' }) and the dashboard.
4. Then open, from a computer on the same network:
     Dashboard:  $($proto)://$h.local:$($s.AppPort)      (login: $($s.DashUser))
     Cockpit:    https://$h.local:9090        (login: $($s.User)$(if (-not $Script:Tls) { '; accept the certificate warning' }))
     Allmon3:    http://$h.local/allmon3/
   If .local names don't work on your network, find the PC's IP address in your router.
   On your router, forward UDP port $($s.IaxPort) to the PC so other nodes can connect to it.

PC login (screen, SSH, Cockpit): $($s.User)
Progress log on the PC:   sudo cat /var/log/allstarvcr-firstboot.log
Fine-tune radio audio:    sudo asl-menu   (Node Settings > interface tuning)
$(if ($Script:Tls) { "`nhttps: use the name $h.local (not the IP address). $(if ($Script:TlsNote -eq 'trusted') { 'This PC trusts it.' } else { "The certificate is on the drive, but it is $Script:TlsNote." })`n   Other devices: install $(if ($Script:CaFile) { Split-Path -Leaf $Script:CaFile } else { 'the .crt file' }) (on your Desktop), or accept the browser warning.`n" })
Passwords are not stored in this file. Until the PC has installed, they are on the drive: keep it safe.
"@
  $infoFile = Join-Path ([Environment]::GetFolderPath('Desktop')) "allstarVCR-$($s.Callsign)-node$($s.NodeNumber)-PC.txt"
  try { Set-Content -Path $infoFile -Value $info -Encoding UTF8 } catch { $infoFile = $null }
  $msg = $info
  if ($infoFile) { $msg += "`n(Saved to $infoFile)" }
  [void][System.Windows.Forms.MessageBox]::Show($msg, 'USB drive ready', 'OK', 'Information')
}

$writeBtn.add_Click({
    $s = Get-FormSettings
    $errs = Test-NodeSettings $s
    if ($s.Password -ne $Fields.Password2.Text) { $errs.Password2 = 'The passwords do not match' }
    if ($s.DashPassword -ne $Fields.DashPassword2.Text) { $errs.DashPassword2 = 'The passwords do not match' }
    $sel = $cardBox.SelectedIndex
    if (-not $Script:Cards.Count -or $sel -lt 0 -or $sel -ge $Script:Cards.Count) { $errs.Card = "Pick the $Script:Noun to write" }
    Show-FieldErrors $errs
    if ($errs.Count) { Show-Error "Please fix the highlighted fields:`n`n$(($errs.Values) -join "`n")"; return }
    if (-not $Script:ImagerPath) { Show-Error 'Raspberry Pi Imager 2.0+ is needed to write the card. Install it, or use "Locate rpi-imager.exe".'; return }
    # The latest download link and checksum, just before writing (a new release may be out).
    if (-not $Script:Image -or -not $Script:Image.Local) { $form.UseWaitCursor = $true; try { Load-Manifest } finally { $form.UseWaitCursor = $false } }
    if ($Script:Image -and $Script:Image.Local -and -not (Test-Path -LiteralPath $Script:Image.File)) { Show-Error "The image file you picked is no longer there:`n$($Script:Image.File)`n`nPick it again, or click Rescan drives to use the download."; return }
    if (-not $Script:Image) { Show-Error "No $(if ($Script:Pc) { 'allstarVCR PC installer' } else { 'AllStarLink image' }) yet: check the internet connection or pick a downloaded image file."; return }
    if (-not $confirm.Checked) { Show-Error "Tick the box confirming the $Script:Noun will be erased."; return }
    $auto = $Script:Pc -and $autoOn.Checked
    if ($auto -and -not $autoAck.Checked) { Show-Error 'Tick the box confirming that this drive erases any computer that starts from it, or untick "Install without asking".'; return }
    $card = $Script:Cards[$sel]
    # The drive must still be there, and be the same drive (a card can be swapped while the form is open).
    $now = $null
    try { $now = Get-Disk -Number $card.Number -ErrorAction Stop } catch { }
    if (-not $now -or [long]$now.Size -ne $card.Size) {
      Update-Cards
      Show-Error 'The selected drive is no longer there (or was swapped). The list has been rescanned: pick the drive again.'
      return
    }
    if ($card.Risky) {
      $answer = [System.Windows.Forms.MessageBox]::Show(
        "STOP: this does not look like $(if ($Script:Pc) { 'a USB stick' } else { 'an SD card' }).`n`n$($card.Label)`n`n$($card.Why).`n`nIt may be a USB hard drive or SSD, for example a backup drive. Writing will ERASE EVERYTHING on it.`n`nWrite to it anyway?",
        'Not an SD card?', 'YesNo', 'Warning', 'Button2')
      if ($answer -ne 'Yes') { return }
    }
    $answer = [System.Windows.Forms.MessageBox]::Show("Erase and write:`n`n$($card.Label)`n`nEverything on it will be lost. Continue?", 'Confirm', 'YesNo', 'Warning', 'Button2')
    if ($answer -ne 'Yes') { return }
    if ($auto) {
      $answer = [System.Windows.Forms.MessageBox]::Show(
        "This drive will install WITHOUT ASKING.`n`nAny computer that starts from it erases its whole disk 10 seconds later, with no question, until the node is installed. Label the drive and only plug it into the node PC.`n`nMake an install-without-asking drive?",
        'Install without asking', 'YesNo', 'Warning', 'Button2')
      if ($answer -ne 'Yes') { return }
    }

    $Script:Tls = $null
    if ($s.Https) {
      [void](Remove-StrayEmptyNameKey)
      try { $Script:Tls = New-NodeTls $s.Hostname }
      catch { Show-Error "Could not make the https certificate: $($_.Exception.Message)`n`nUntick the https box to write the card without it."; return }
    }
    $firstrun = $null
    $pcJob = $null
    try {
      if ($Script:Pc) {
        # PC drive: the same settings lines go into the image's settings slot (in the worker).
        if (-not ('AllstarVcr.ImagePatch' -as [type])) { Add-Type -TypeDefinition $Script:ImagePatchSource -ErrorAction Stop }
        $pcJob = @{ Lines = [string[]](New-SettingsLines $s (New-Secret 24) $Script:Tls); Autostart = [bool]$auto }
      } else {
        $firstrun = Join-Path $env:TEMP ("allstarvcr-firstrun-{0}.sh" -f ([guid]::NewGuid().ToString('N')))
        Write-LfFile $firstrun (New-FirstRunScript $s $Template $Payload (New-Secret 24) $Script:Tls)
      }
    } catch { Show-Error "Could not prepare the settings: $($_.Exception.Message)"; return }
    Save-Prefs $s
    if ([int]$s.NodeNumber -ge 2000) { Save-NodePassword $s.NodeNumber $s.NodePassword }

    $Script:Sync.Status = ''; $Script:Sync.Percent = 0; $Script:Sync.Done = $false; $Script:Sync.Ok = $false
    $Script:Sync.Error = ''; $Script:Sync.Log.Clear(); $Script:LogShown = 0; $logBox.Clear()
    $Script:JobKind = 'write'
    $writeBtn.Enabled = $false
    $backupBtn.Enabled = $false; $restoreBtn.Enabled = $false
    $Script:Writing = $true
    $form.UseWaitCursor = $true
    if (-not ('AllstarVcr.ConsoleText' -as [type])) {
      try { Add-Type -TypeDefinition $Script:ConsoleReaderSource -ErrorAction Stop } catch { }   # no live progress, still writes
    }
    $ps = [PowerShell]::Create()
    [void]$ps.AddScript($worker).AddArgument($Script:Sync).AddArgument($Script:Image).AddArgument($Script:ImagerPath).AddArgument($firstrun).AddArgument($card.Device).AddArgument($pcJob)
    $Script:Job = @{ PowerShell = $ps; Handle = $ps.BeginInvoke() }
    $timer.Start()
  })

# ------------------------------------------------------------------ card backups
# The drive picked in the list, checked again (a card can be swapped while the form is open), or $null.
function Get-PickedDrive([string]$What) {
  $sel = $cardBox.SelectedIndex
  if (-not $Script:Cards.Count -or $sel -lt 0 -or $sel -ge $Script:Cards.Count) { Show-Error "Pick the card or drive to $What first (in the list above)."; return $null }
  $card = $Script:Cards[$sel]
  $now = $null
  try { $now = Get-Disk -Number $card.Number -ErrorAction Stop } catch { }
  if (-not $now -or [long]$now.Size -ne $card.Size) {
    Update-Cards
    Show-Error 'The selected drive is no longer there (or was swapped). The list has been rescanned: pick it again.'
    return $null
  }
  return $card
}

function Start-BuilderJob([string]$Kind, [scriptblock]$Block, [object[]]$ArgList) {
  $Script:JobKind = $Kind
  $Script:Sync.Status = ''; $Script:Sync.Percent = 0; $Script:Sync.Done = $false; $Script:Sync.Ok = $false
  $Script:Sync.Error = ''; $Script:Sync.Result = ''; $Script:Sync.Log.Clear(); $Script:LogShown = 0; $logBox.Clear()
  $writeBtn.Enabled = $false; $backupBtn.Enabled = $false; $restoreBtn.Enabled = $false
  $Script:Writing = $true
  $form.UseWaitCursor = $true
  $ps = [PowerShell]::Create()
  [void]$ps.AddScript($Block)
  foreach ($a in $ArgList) { [void]$ps.AddArgument($a) }
  $Script:Job = @{ PowerShell = $ps; Handle = $ps.BeginInvoke() }
  $timer.Start()
}

$imgDlBtn.add_Click({
    if ($Script:Writing) { return }
    $form.UseWaitCursor = $true
    try { Load-Manifest } finally { $form.UseWaitCursor = $false }
    $img = $Script:Image
    if (-not $img -or $img.Local) { return }
    if (Test-Path -LiteralPath $img.File) { Update-ImageLabel; return }
    $imgDlBtn.Enabled = $false
    Start-BuilderJob 'download' $worker @($Script:Sync, $img, $Script:ImagerPath, $null, $null, $null, $true)
  })

$backupBtn.add_Click({
    if ($Script:Writing) { return }
    $card = Get-PickedDrive 'back up'
    if (-not $card) { return }
    $dlg = New-Object System.Windows.Forms.SaveFileDialog
    $dlg.Title = 'Save the card backup as'
    $dlg.Filter = 'Compressed card image (*.img.gz)|*.img.gz|Card image, not compressed (*.img)|*.img'
    $dlg.InitialDirectory = [Environment]::GetFolderPath('MyDocuments')
    $name = ($hostBox.Text.Trim() -replace '[^A-Za-z0-9_-]', '')
    $dlg.FileName = "allstarVCR-backup-$(if ($name) { "$name-" })$(Get-Date -Format 'yyyy-MM-dd').img.gz"
    if ($dlg.ShowDialog() -ne 'OK') { return }
    $out = $dlg.FileName
    $free = 0L
    try { $free = (New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($out))).AvailableFreeSpace } catch { }
    if ($free -gt 0 -and $free -lt $card.Size) {
      $answer = [System.Windows.Forms.MessageBox]::Show(
        ("The drive is {0:N1} GB and there are {1:N1} GB free where the backup goes. A compressed backup is usually much smaller than the drive, but it may not fit.`n`nBack up anyway?" -f ($card.Size / 1GB), ($free / 1GB)),
        'Disk space', 'YesNo', 'Warning', 'Button2')
      if ($answer -ne 'Yes') { return }
    }
    if (-not ('AllstarVcr.CardBackup' -as [type])) {
      try { Add-Type -TypeDefinition $Script:CardBackupSource -ErrorAction Stop }
      catch { Show-Error "Could not start the backup: $($_.Exception.Message)"; return }
    }
    $Script:BackupFile = $out
    Start-BuilderJob 'backup' $backupWorker @($Script:Sync, [int]$card.Number, [long]$card.Size, $out)
  })

$restoreBtn.add_Click({
    if ($Script:Writing) { return }
    if (-not $Script:ImagerPath) { Show-Error 'Raspberry Pi Imager 2.0+ is needed to write the backup. Install it, or use "Locate rpi-imager.exe".'; return }
    $card = Get-PickedDrive 'restore the backup to'
    if (-not $card) { return }
    $dlg = New-Object System.Windows.Forms.OpenFileDialog
    $dlg.Title = 'Pick the backup to write'
    $dlg.Filter = 'Card backup (*.img.gz;*.img;*.img.xz;*.zip)|*.img.gz;*.img;*.img.xz;*.zip'
    $dlg.InitialDirectory = [Environment]::GetFolderPath('MyDocuments')
    if ($dlg.ShowDialog() -ne 'OK') { return }
    if ($card.Risky) {
      $answer = [System.Windows.Forms.MessageBox]::Show(
        "STOP: this looks like a USB hard drive or SSD.`n`n$($card.Label)`n`n$($card.Why).`n`nWriting the backup will ERASE EVERYTHING on it. Write to it anyway?",
        'Hard drive?', 'YesNo', 'Warning', 'Button2')
      if ($answer -ne 'Yes') { return }
    }
    $answer = [System.Windows.Forms.MessageBox]::Show(
      "Erase this drive and write the backup to it?`n`n$($card.Label)`n`n$($dlg.FileName)`n`nEverything on the drive is replaced. It must be at least as large as the card the backup came from.",
      'Restore a backup', 'YesNo', 'Warning', 'Button2')
    if ($answer -ne 'Yes') { return }
    if (-not ('AllstarVcr.ConsoleText' -as [type])) {
      try { Add-Type -TypeDefinition $Script:ConsoleReaderSource -ErrorAction Stop } catch { }
    }
    $img = @{ Name = [IO.Path]::GetFileName($dlg.FileName); Url = $null; Sha256 = $null; Size = 0; File = $dlg.FileName; Local = $true }
    # The normal writer, without a first-run script or settings: the card goes back exactly as it was saved.
    Start-BuilderJob 'restore' $worker @($Script:Sync, $img, $Script:ImagerPath, $null, $card.Device, $null)
  })

$form.add_Shown({
    $form.Activate()
    Update-Target
    Load-Manifest
  })
$form.add_FormClosing({
    param($sender, $e)
    if ($Script:Job -and -not $Script:Sync.Done) {
      $r = [System.Windows.Forms.MessageBox]::Show("The $Script:Noun is being written. Stop and close anyway? It will be unusable until written again.", 'Writing', 'YesNo', 'Warning')
      if ($r -ne 'Yes') { $e.Cancel = $true }
    }
  })

# Close the "Starting" window first: ShowDialog() makes the active window the dialog's owner, and
# closing an owner closes its dialog with it (the window would vanish the moment it opened).
Close-Splash $Script:Splash
$Script:Splash = $null
try {
  [void]$form.ShowDialog()
} catch {
  Show-Error "Unexpected error: $($_.Exception.Message)"
}
# This Node Builder is closing: the next start opens a new one.
try {
  $l = Get-Content -Raw $Script:LockFile -ErrorAction Stop | ConvertFrom-Json
  if ([int]$l.Pid -eq $PID) { Remove-Item -Force $Script:LockFile }
} catch { }
