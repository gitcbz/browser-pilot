# Install the browser-pilot skill into the user's skill directory.
# The repository copy is the source of truth; this script deploys it to ~/.dsh/skills.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'skill\browser-pilot'
$target = Join-Path $env:USERPROFILE '.dsh\skills\browser-pilot'
if (-not (Test-Path $source)) { throw "skill source not found: $source" }
New-Item -ItemType Directory -Force -Path $target | Out-Null
Copy-Item (Join-Path $source 'SKILL.md') (Join-Path $target 'SKILL.md') -Force
Write-Host "installed: $target\SKILL.md"
Write-Host 'Reload the session (or wait for the catalog refresh) and the browser-pilot skill is available.'
