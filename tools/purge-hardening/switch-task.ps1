# switch-task.ps1 - run by Task Scheduler: make the desktop host load resources/app instead of app.asar
# Why Task Scheduler: killing the host from inside a DSH session takes the script down with the
# session's job object. A scheduled task runs in its own session and survives the kill.
# NOTE: ASCII only. Windows PowerShell 5.1 decodes .ps1 as ANSI (UTF-8 without BOM breaks CJK quoting).
$ErrorActionPreference = 'Continue'

$root = 'D:\Compiler\DSH'
$resources = Join-Path $root 'resources'
$asar = Join-Path $resources 'app.asar'
$anchor = Join-Path $resources 'app.asar.dshpurge-anchor'
$appDir = Join-Path $resources 'app'
$stateDir = 'D:\Code\my-dsh-plugins\tools\purge-hardening\.state'
$logPath = Join-Path $stateDir 'switch-task.log'
$resultPath = Join-Path $stateDir 'switch-task-result.json'

New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
function Log([string]$m) {
  $line = ('{0} {1}' -f (Get-Date).ToString('o'), $m)
  Add-Content -LiteralPath $logPath -Value $line -Encoding utf8
}
function Write-Result([hashtable]$o) {
  $o['at'] = (Get-Date).ToString('o')
  ($o | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $resultPath -Encoding utf8
}

Log '=== switch-task start ==='

$exe = Get-ChildItem -LiteralPath $root -Filter *.exe -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match '^deepseek[\s._-]*harness(\.exe)?$' -and $_.Name -notmatch '^uninstall' } |
  Select-Object -First 1
if (-not $exe) { Log 'host exe not found'; Write-Result @{ ok = $false; stage = 'find-exe' }; exit 1 }
$exePath = $exe.FullName
$exeName = [System.IO.Path]::GetFileNameWithoutExtension($exe.Name)
$exeNorm = $exePath.ToLower()
$rootNorm = $root.ToLower()
Log ("host exe = " + $exePath + " (process name = " + $exeName + ")")

if (-not (Test-Path -LiteralPath $appDir)) { Log 'resources/app missing'; Write-Result @{ ok = $false; stage = 'preflight' }; exit 1 }
$appPkg = Join-Path $appDir 'package.json'
if (-not (Test-Path -LiteralPath $appPkg)) { Log 'app/package.json missing'; Write-Result @{ ok = $false; stage = 'preflight' }; exit 1 }
$nativeAddon = Join-Path $appDir 'dsh\node_modules\node-addon-require-builtin-win32-x64-msvc\prebuilt\win32-x64-msvc-napi-v9.node'
if (-not (Test-Path -LiteralPath $nativeAddon)) { Log 'app tree missing win32 native addon'; Write-Result @{ ok = $false; stage = 'preflight' }; exit 1 }
$sp = Join-Path $appDir 'dsh\node_modules\@deepseek-ai\dsh-system-prompt\lib\index.js'
if (-not (Test-Path -LiteralPath $sp)) { Log 'app tree missing system-prompt'; Write-Result @{ ok = $false; stage = 'preflight' }; exit 1 }
$spText = Get-Content -LiteralPath $sp -Raw
if ($spText -notmatch 'complete prompt keeps waterfall inject') { Log 'app tree missing keep-inject marker (host would refuse restart)'; Write-Result @{ ok = $false; stage = 'preflight' }; exit 1 }
$baks = @(Get-ChildItem -LiteralPath $appDir -Recurse -Filter *.dshpurge.bak -ErrorAction SilentlyContinue).Count
Log ("preflight ok: baks=" + $baks)

# Count by process NAME (readable without elevation) plus by path when readable.
function Invoke-Inventory([string]$tag) {
  $byName = @(Get-Process -Name $exeName -ErrorAction SilentlyContinue)
  $detail = @($byName | ForEach-Object { 'pid=' + $_.Id + '/sess' + $_.SessionId })
  $underRoot = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
      $ep = $_.ExecutablePath
      if (-not $ep) { return $false }
      return $ep.ToLower().StartsWith($rootNorm + '\')
    })
  Log ("inventory[" + $tag + "]: byName=" + $byName.Count + " [" + ($detail -join ', ') + "] underRoot=" + $underRoot.Count + " [" + (($underRoot | ForEach-Object { $_.Name + ':' + $_.ProcessId }) -join ', ') + "]")
  return [Math]::Max($byName.Count, $underRoot.Count)
}

function Stop-Host {
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $ep = $_.ExecutablePath
    if (-not $ep) { return $false }
    $low = $ep.ToLower()
    return ($low -eq $exeNorm) -or $low.StartsWith($rootNorm + '\')
  } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-Process -Name $exeName -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
}

# External lock holder found by the Restart Manager probe: D:\Compiler\WorkBuddyAI\WorkBuddy.exe
# keeps app.asar open, so the rename fails however long we wait. The user approved stopping it for the
# duration of the swap (they can relaunch it afterwards).
$buddyDir = 'D:\Compiler\WorkBuddyAI'
if (Test-Path -LiteralPath $buddyDir) {
  $buddy = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
      $ep = $_.ExecutablePath
      if (-not $ep) { return $false }
      return $ep.ToLower().StartsWith($buddyDir.ToLower() + '\')
    })
  Log ("workbuddy processes: " + $buddy.Count + " [" + (($buddy | ForEach-Object { $_.Name + ':' + $_.ProcessId }) -join ', ') + "]")
  $buddy | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-Process -Name 'WorkBuddy*' -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 1500
  $freed = $false
  for ($j = 0; $j -lt 20; $j++) {
    try { $fh = [System.IO.File]::Open($asar, 'Open', 'ReadWrite', 'None'); $fh.Close(); $freed = $true; break }
    catch { Start-Sleep -Milliseconds 1000 }
  }
  Log ("asar exclusive-open after stopping workbuddy: " + $freed)
}

$null = Invoke-Inventory 'before-kill'
for ($round = 0; $round -lt 5; $round++) {
  Stop-Host
  Start-Sleep -Milliseconds 800
  $alive = Invoke-Inventory ('kill' + $round)
  if ($alive -eq 0) { break }
}

$moved = $false
$attempts = 0
$lastErr = ''
$sw = [System.Diagnostics.Stopwatch]::StartNew()
if (Test-Path -LiteralPath $asar) {
  for ($i = 0; $i -lt 150; $i++) {
    $attempts = $i + 1
    try {
      Move-Item -LiteralPath $asar -Destination $anchor -Force -ErrorAction Stop
      $moved = $true
      Log ("app.asar -> app.asar.dshpurge-anchor after " + $attempts + " attempts, " + [int]$sw.Elapsed.TotalSeconds + "s (size=" + (Get-Item -LiteralPath $anchor).Length + ")")
      break
    } catch {
      $lastErr = $_.Exception.Message
      if (($i % 10) -eq 0) {
        $probe = 'n/a'
        try { $fs = [System.IO.File]::Open($asar, 'Open', 'ReadWrite', 'None'); $probe = 'exclusive-open-ok'; $fs.Close() }
        catch { $probe = 'exclusive-open-blocked' }
        Log ("attempt " + $attempts + " elapsed=" + [int]$sw.Elapsed.TotalSeconds + "s " + $probe + " err=" + $lastErr)
      }
      if ($i -eq 20 -or $i -eq 60 -or $i -eq 100) { Stop-Host }
      Start-Sleep -Milliseconds 2000
    }
  }
} else {
  Log 'app.asar already gone (switched earlier)'
  $moved = $true
}

if (-not $moved) {
  Log ("rename failed after " + $attempts + " attempts / " + [int]$sw.Elapsed.TotalSeconds + "s; last error: " + $lastErr)
  Log 'relaunching host in sealed state'
  Start-Process -FilePath $exePath -ArgumentList '--updated' | Out-Null
  Write-Result @{ ok = $false; stage = 'rename'; attempts = $attempts; seconds = [int]$sw.Elapsed.TotalSeconds; lastError = $lastErr; asar = (Test-Path -LiteralPath $asar); anchor = (Test-Path -LiteralPath $anchor) }
  exit 1
}

Start-Process -FilePath $exePath -ArgumentList '--updated' | Out-Null
Log 'host relaunched (loads resources/app now)'

foreach ($d in @(Get-ChildItem -LiteralPath $resources -Directory -Filter 'app.dshpurge-prev*' -ErrorAction SilentlyContinue)) {
  try {
    Remove-Item -LiteralPath $d.FullName -Recurse -Force -ErrorAction Stop
    Log ('removed stale ' + $d.Name)
  } catch {
    Log ('stale removal failed ' + $d.Name + ': ' + $_.Exception.Message)
  }
}

Write-Result @{
  ok = $true; stage = 'done'; attempts = $attempts
  asar = (Test-Path -LiteralPath $asar)
  anchor = (Test-Path -LiteralPath $anchor)
  app = (Test-Path -LiteralPath $appDir)
  baks = $baks
}
Log '=== switch-task done ==='
exit 0
