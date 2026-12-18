# Sets up this Windows PC as the Harness hub + runner: installs what's missing (Node, Git, gh,
# Tailscale, Claude Code), signs in where needed, installs the hook, opens the firewall to Tailscale,
# turns off sleep, and starts Harness at every logon. Safe to run again.
# Run from the HARNESS folder:  powershell -ExecutionPolicy Bypass -File setup-windows.ps1
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Step($t) { Write-Host "`n== $t" -ForegroundColor Cyan }
function Have($cmd) { [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }
function RefreshPath {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function InstallPkg($id) {
  winget install --id $id -e --silent --accept-package-agreements --accept-source-agreements
  # -1978335189: already installed (just not on this shell's PATH yet)
  if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189) { throw "winget install $id failed ($LASTEXITCODE)" }
  RefreshPath
}
# Exit code of a command run silently. PowerShell 5.1 with 'Stop' would throw on its stderr.
function Quiet([scriptblock]$cmd) { $ErrorActionPreference = 'Continue'; & $cmd *> $null; $LASTEXITCODE }
function NodeOk {
  if (-not (Have node)) { return $false }
  $v = [version]((node -v).TrimStart('v'))
  return $v -ge [version]'22.13'
}

Step 'Tools'
if (-not (Have winget)) { throw 'winget is missing: install "App Installer" from the Microsoft Store, then run this again' }
if (-not (NodeOk)) {
  Write-Host 'Installing Node LTS...'
  InstallPkg 'OpenJS.NodeJS.LTS'
  if (-not (NodeOk)) { throw "Node 22.13+ is needed, found $(if (Have node) { node -v } else { 'none' }). Remove the old Node (or nvm) and run this again" }
}
foreach ($t in @(@('git', 'Git.Git'), @('gh', 'GitHub.cli'), @('tailscale', 'Tailscale.Tailscale'))) {
  if (-not (Have $t[0])) { Write-Host "Installing $($t[1])..."; InstallPkg $t[1] }
}
$claudeExe = "$HOME\.local\bin\claude.exe"
if (-not (Have claude) -and -not (Test-Path $claudeExe)) {
  Write-Host 'Installing Claude Code...'
  Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression
  RefreshPath
}
if (-not (Have claude)) { $env:Path += ";$HOME\.local\bin" }
Write-Host "node $(node -v), $(git --version), gh $((gh --version)[0] -replace '^gh version ',''), claude $(claude --version)"

Step 'Sign-ins'
if ((Quiet { tailscale ip -4 }) -ne 0) { Write-Host 'Signing in to Tailscale (browser)...'; tailscale up }
$ip = (tailscale ip -4 | Select-Object -First 1)
Write-Host "Tailscale IP: $ip"
if ((Quiet { gh auth status }) -ne 0) { gh auth login }
gh auth setup-git
# Team workspaces list submodules as git@github.com:...; without an SSH key, fetch them over HTTPS with gh's sign-in.
if (-not (Test-Path "$HOME\.ssh\id_*")) { git config --global url."https://github.com/".insteadOf "git@github.com:" }
# ponytail: file checks, not real sign-in checks; Claude says so itself on first start if they're stale.
if (-not (Test-Path "$HOME\.claude\.credentials.json")) {
  Write-Warning 'Claude Code does not look signed in: run `claude` once and log in'
}
$repos = if ($env:HARNESS_REPOS) { $env:HARNESS_REPOS } else { 'C:\projects' }
if (-not (Test-Path $repos)) { New-Item -ItemType Directory $repos | Out-Null; Write-Host "Created ${repos}: clone your repos into it" }

Step 'Harness'
npm install --omit=dev
if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
foreach ($f in 'policy.js', 'sdlc.js', 'schedule.js', 'timeline.js') {
  node $f
  if ($LASTEXITCODE -ne 0) { throw "$f self-check failed" }
}
$tokenFile = "$HOME\.harness-token"
if (-not (Test-Path $tokenFile)) {
  $t = Read-Host 'Harness token (paste the one from ~/.harness-token on the Mac, or Enter to make a new one)'
  if (-not $t) { $t = -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) }); Write-Host "New token: $t (put it in ~/.harness-token on the Mac)" }
  Set-Content $tokenFile $t.Trim() -NoNewline
}
$tgFile = "$HOME\.harness-telegram"
if (-not (Test-Path $tgFile)) {
  $bot = Read-Host 'Telegram bot token (Enter to skip; run this again later to add it)'
  if ($bot) {
    $chat = Read-Host 'Telegram chat id (Enter if you do not know it yet: the bot replies with it once you message it)'
    Set-Content $tgFile "$($bot.Trim()) $($chat.Trim())".Trim() -NoNewline
  }
}
node install-hooks.js

Step 'Windows'
if (-not (Get-NetFirewallRule -DisplayName 'Harness hub' -ErrorAction SilentlyContinue)) {
  Write-Host 'Opening port 7800 to Tailscale (asks for admin)...'
  Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile', '-Command',
    "New-NetFirewallRule -DisplayName 'Harness hub' -Direction Inbound -Protocol TCP -LocalPort 7800 -RemoteAddress 100.64.0.0/10 -Action Allow"
}
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
if ($LASTEXITCODE -eq 0) { Write-Host 'Sleep on AC power: off' } else { Write-Warning 'Could not turn off sleep: do it in Settings > Power' }
$startup = [Environment]::GetFolderPath('Startup')
Set-Content "$startup\harness.cmd" "@powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSScriptRoot\start-harness.ps1`""
Write-Host "Starts at logon: $startup\harness.cmd"

Step 'Start'
& "$PSScriptRoot\start-harness.ps1"
Write-Host "`nDone. Dashboard: http://${ip}:7800  (Mac: HARNESS_HUB=http://${ip}:7800)" -ForegroundColor Green
