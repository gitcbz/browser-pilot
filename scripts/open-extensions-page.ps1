$edge = @(
  'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
  'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
) | Where-Object { Test-Path $_ } | Select-Object -First 1
$chrome = @(
  'C:\Program Files\Google\Chrome\Application\chrome.exe',
  'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe'
) | Where-Object { Test-Path $_ } | Select-Object -First 1
$browser = $edge
if (-not $browser) { $browser = $chrome }
if (-not $browser) { throw 'Chrome or Edge was not found.' }
Start-Process -FilePath $browser -ArgumentList 'edge://extensions/'
