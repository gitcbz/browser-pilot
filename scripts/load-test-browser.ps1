# Start a throwaway Chrome/Edge profile that already has the pilot extension loaded,
# so `pilot_status` can connect without the user touching chrome://extensions.
#
#   pwsh -NoProfile -File scripts/load-test-browser.ps1 -Url http://127.0.0.1:39700/
#
# Notes learned the hard way:
#  - extension service worker registration + websocket reconnect needs ~6-8s; the script waits.
#  - --window-size is not optional: without real window bounds screenshots fail with
#    "image readback failed".
#  - --remote-debugging-port is irrelevant to this plugin; do not add it.
param(
  [string]$Url = 'about:blank',
  [string]$ExtensionPath = '',
  [string]$BrowserPath = '',
  [int]$Width = 1280,
  [int]$Height = 900,
  [int]$WaitSeconds = 8,
  [switch]$KeepProfile
)

$ErrorActionPreference = 'Stop'

if (-not $BrowserPath) {
  $BrowserPath = @(
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Google\Chrome\Application\chrome.exe',
    'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $BrowserPath) { throw 'Chrome or Edge was not found.' }

if (-not $ExtensionPath) { $ExtensionPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'extension' }
if (-not (Test-Path $ExtensionPath)) { throw "extension not found: $ExtensionPath" }

$profile = Join-Path $env:TEMP ('dsh-browser-pilot-' + [guid]::NewGuid().ToString('N').Substring(0, 10))
New-Item -ItemType Directory -Path $profile | Out-Null

$browserArgs = @(
  "--user-data-dir=$profile",
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-features=DisableLoadExtensionCommandLineSwitch',
  "--disable-extensions-except=$ExtensionPath",
  "--load-extension=$ExtensionPath",
  "--window-size=$Width,$Height",
  $Url
)

Start-Process -FilePath $BrowserPath -ArgumentList $browserArgs
Write-Host "browser : $BrowserPath"
Write-Host "profile : $profile"
Write-Host "extension: $ExtensionPath"
Write-Host "waiting $($WaitSeconds)s for the extension to reconnect..."
Start-Sleep -Seconds $WaitSeconds

$bridge = Get-NetTCPConnection -LocalPort 39411 -State Listen -ErrorAction SilentlyContinue
if (-not $bridge) { Write-Warning 'nothing is listening on 39411 — the DSH side (plugin dsh-browser-pilot) is not running.' }

if ($KeepProfile) { Write-Host 'profile kept for re-runs.' }
Write-Host 'now call pilot_status.'
