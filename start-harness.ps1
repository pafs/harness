# Starts (or restarts) the Harness hub and runner in the background on this Windows PC.
# Logs: hub.log / hub.err.log / runner.log / runner.err.log next to this file. setup-windows.ps1
# runs it at every logon.
Set-Location $PSScriptRoot

# Stop any running hub or runner (not only the ones this script started: a pid file can be stale).
# ptyhost.js is left running: it owns the agents' terminals, so they survive this restart.
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match '\b(hub|runner)\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep 1

# A deploy from the Mac may bring new dependencies.
$lock = Get-Item node_modules\.package-lock.json -ErrorAction SilentlyContinue
if (-not $lock -or (Get-Item package-lock.json).LastWriteTime -gt $lock.LastWriteTime) { npm install --omit=dev --no-audit --no-fund }

# At logon Tailscale may still be connecting.
$ip = $null
for ($i = 0; $i -lt 30 -and -not $ip; $i++) {
  $ip = (& tailscale ip -4 2>$null | Select-Object -First 1)
  if (-not $ip) { Start-Sleep 2 }
}
if (-not $ip) { $ip = '127.0.0.1'; Write-Warning 'Tailscale is not up: the hub listens on 127.0.0.1 only' }

$env:HARNESS_TOKEN = (Get-Content "$HOME\.harness-token" -Raw).Trim()
$env:HARNESS_HUB_HOST = $ip
$env:HARNESS_MACHINE = $env:COMPUTERNAME
if (-not $env:HARNESS_REPOS) { $env:HARNESS_REPOS = 'C:\projects' }
$env:HARNESS_DEFAULT_MACHINE = $env:COMPUTERNAME
if (Test-Path "$HOME\.harness-telegram") {
  $tg = (Get-Content "$HOME\.harness-telegram" -Raw).Trim() -split '\s+'
  $env:HARNESS_TG_TOKEN = $tg[0]
  if ($tg.Count -gt 1) { $env:HARNESS_TG_CHAT = $tg[1] }
}
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { $env:Path += ";$HOME\.local\bin" }

$run = @{ WindowStyle = 'Hidden'; PassThru = $true }
$hub = Start-Process node -ArgumentList 'hub.js' -RedirectStandardOutput hub.log -RedirectStandardError hub.err.log @run
$env:HARNESS_HUB = "http://${ip}:7800"
# ptyhost.js holds the agents' terminals; it is started once and only a reboot ends it.
$ptyhost = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match '\bptyhost\.js' }
if (-not $ptyhost) { Start-Process node -ArgumentList 'ptyhost.js' -RedirectStandardOutput ptyhost.log -RedirectStandardError ptyhost.err.log @run | Out-Null }
$runner = Start-Process node -ArgumentList 'runner.js' -RedirectStandardOutput runner.log -RedirectStandardError runner.err.log @run
Set-Content harness.pids "$($hub.Id)`n$($runner.Id)"
Write-Host "Hub on http://${ip}:7800 (pid $($hub.Id)), runner $env:COMPUTERNAME (pid $($runner.Id))"
