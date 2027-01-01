param(
    [Parameter(Mandatory=$true)][string]$InputApk,
    [Parameter(Mandatory=$true)][string]$Keystore,
    [Parameter(Mandatory=$true)][string]$Alias,
    [Parameter(Mandatory=$true)][string]$OutputFolder,
    [string]$Sdk = "$env:LOCALAPPDATA\Android\Sdk"
)
$ErrorActionPreference = "Stop"
$apk = (Resolve-Path -LiteralPath $InputApk).Path
$ks = (Resolve-Path -LiteralPath $Keystore).Path
$destination = (Resolve-Path -LiteralPath $OutputFolder).Path
$tools = Get-ChildItem -LiteralPath (Join-Path $Sdk 'build-tools') -Directory |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' -and [version]$_.Name -ge [version]'35.0.0' } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$tools) { throw "Android SDK Build Tools 35+ required." }
$sign = Join-Path $tools.FullName "apksigner.bat"
$align = Join-Path $tools.FullName "zipalign.exe"
$out = Join-Path $destination 'CloseShare-1.2.0-Android.apk'
if (Test-Path -LiteralPath $out) { throw "The signed APK already exists." }
& $align -c 4 $apk
if ($LASTEXITCODE -ne 0) { throw "Invalid APK alignment." }
$stage = Join-Path $destination ("signed-" + [guid]::NewGuid().ToString('N') + '.apk')
& $sign sign --ks $ks --ks-key-alias $Alias --v4-signing-enabled false --out $stage $apk
if ($LASTEXITCODE -ne 0) { throw "Signing failed." }
& $sign verify --verbose --print-certs $stage
if ($LASTEXITCODE -ne 0) { throw "Signature verification failed." }
Move-Item -LiteralPath $stage -Destination $out
$hashes = Get-ChildItem -LiteralPath $destination -File |
   Where-Object { $_.Extension -in '.zip','.apk' } |
   Sort-Object Name | ForEach-Object {
       (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLowerInvariant() + '  ' + $_.Name
   }
$hashes | Set-Content -LiteralPath (Join-Path $destination "SHA256SUMS.txt") -Encoding ASCII
