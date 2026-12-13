# Process-tree memory diagnostic for the running desktop app.
#
# Same accounting as src-tauri/src/perf.rs (working set + commit charge, parent
# chain expansion), but runnable from a terminal without the app window.
# Start here when investigating "why is this app so big".
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/perf-tree.ps1
#   powershell ... -File scripts/perf-tree.ps1 -ProcessName msedgewebview2
#
# ASCII only on purpose: Windows PowerShell 5.1 reads .ps1 as GBK, and a UTF-8
# file without a BOM has its multi-byte comment bytes swallow line breaks,
# which surfaces as a parser error ("unexpected token ')'") on the param block.
param(
  [string]$ProcessName = 'ompdesktop'
)

$ErrorActionPreference = 'Stop'
if ($ProcessName -match '\.exe$') { $ProcessName = $ProcessName -replace '\.exe$', '' }
$rootName = "$ProcessName.exe"

$daemonPid = $null
$pidUnits = @{}
$ompWarning = $null
try {
  $ompJson = (& omp ps --all --json 2>&1) -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "omp ps exited with code $LASTEXITCODE" }
  $omp = $ompJson | ConvertFrom-Json -ErrorAction Stop
  $daemonPid = [int]$omp.daemon.pid
  foreach ($report in @($omp.reports)) {
    foreach ($unit in @($report.units)) {
      foreach ($unitPid in @($unit.pids)) {
        $key = [int]$unitPid
        if (-not $pidUnits.ContainsKey($key)) { $pidUnits[$key] = New-Object System.Collections.ArrayList }
        [void]$pidUnits[$key].Add($unit)
      }
    }
  }
  if (-not $daemonPid) { throw 'omp ps returned no daemon PID' }
  Write-Output ("DAEMON pid={0} startedAt={1} mappedPids={2} unit=daemon state=running leases=n/a idleMs=n/a" -f `
    $daemonPid, $omp.daemon.startedAt, $pidUnits.Count)
} catch {
  $daemonPid = $null
  $pidUnits.Clear()
  $ompWarning = "WARNING: cannot read omp units: $($_.Exception.Message). Process tree only; ownership is unowned where unknown."
  Write-Warning $ompWarning
}

# Unit scope is the only session-owner evidence: omp ps is not a desktop
# session registry. Only unit.pids is authoritative. Unit descendants absent
# from unit.pids are descendant-unowned, not evidence of a leak.
function Test-UnitDescendant([int]$processPid) {
  $cur = $processPid
  $seen = @{}
  while ($cur -and $byId.ContainsKey($cur) -and -not $seen.ContainsKey($cur)) {
    $seen[$cur] = $true
    $parent = [int]$byId[$cur].ParentProcessId
    if ($pidUnits.ContainsKey($parent)) { return $true }
    $cur = $parent
  }
  return $false
}

function Get-SessionOwner([int]$processPid) {
  if ($daemonPid -and $processPid -eq $daemonPid) { return 'daemon' }
  if ($ompWarning) { return 'unowned' }
  if (-not $pidUnits.ContainsKey($processPid)) {
    if (Test-UnitDescendant $processPid) { return 'descendant-unowned' }
    return 'unowned'
  }
  $owners = @($pidUnits[$processPid] | ForEach-Object {
    if ($_.scope.kind -eq 'session') { "session:$($_.scope.id)" }
    elseif ($_.scope.kind -eq 'project') { "project:$($_.scope.dir)" }
    else { [string]$_.scope.kind }
  }) | Select-Object -Unique
  return ($owners -join ';')
}

function Get-DaemonUnit([int]$processPid) {
  if ($daemonPid -and $processPid -eq $daemonPid) { return 'daemon' }
  if ($ompWarning) { return 'unknown(omp unavailable)' }
  if (-not $pidUnits.ContainsKey($processPid)) {
    if (Test-UnitDescendant $processPid) { return 'none(descendant-unowned)' }
    return 'none(unowned)'
  }
  return (($pidUnits[$processPid] | ForEach-Object {
    'kind={0} key={1} state={2} leases={3} idleMs={4}' -f `
      $_.kind, $_.key, $_.state, $_.leases, $_.policy.idleMs
  }) -join '; ')
}

Write-Output '=== DAEMON UNIT PIDS ==='
$pidUnits.Keys | Sort-Object | ForEach-Object {
  'UNIT pid={0} sessionOwner={1} daemonUnit={2}' -f $_, (Get-SessionOwner ([int]$_)), (Get-DaemonUnit ([int]$_))
}

$all = Get-CimInstance Win32_Process |
  Select-Object ProcessId, ParentProcessId, Name, CommandLine, WorkingSetSize, PageFileUsage, CreationDate

$roots = @($all | Where-Object { $_.Name -eq $rootName })
if (-not $roots.Count) {
  Write-Output "NO $rootName running"
  exit 0
}

$byId = @{}
foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }

$children = @{}
foreach ($p in $all) {
  $key = [int]$p.ParentProcessId
  if (-not $children.ContainsKey($key)) { $children[$key] = New-Object System.Collections.ArrayList }
  [void]$children[$key].Add($p)
}

$tree = New-Object System.Collections.Generic.List[object]
$seen = @{}
$stack = New-Object System.Collections.Stack
foreach ($r in $roots) {
  $rid = [int]$r.ProcessId
  if (-not $seen.ContainsKey($rid)) {
    $seen[$rid] = $true
    $stack.Push($r)
  }
}
while ($stack.Count -gt 0) {
  $cur = $stack.Pop()
  $tree.Add($cur)
  $key = [int]$cur.ProcessId
  if ($children.ContainsKey($key)) {
    foreach ($c in $children[$key]) {
      $cid = [int]$c.ProcessId
      if (-not $seen.ContainsKey($cid)) {
        $seen[$cid] = $true
        $stack.Push($c)
      }
    }
  }
}

$totalWs = ($tree | Measure-Object WorkingSetSize -Sum).Sum
# Win32_Process.PageFileUsage is in **KB**, not bytes (Get-Process reports
# PagedMemorySize64 in bytes: 851936 KB == 872382464 B, ratio 1/1024).
# Treating it as bytes made the commit column read ~1000x too small
# (a 7.3 GB tree printed "commit=7.3MB"). Convert KB -> bytes here.
$totalCommit = ($tree | Measure-Object PageFileUsage -Sum).Sum * 1KB
Write-Output ("TREE procs={0} workingSet={1}MB commit={2}MB" -f `
  $tree.Count, [math]::Round($totalWs / 1MB, 1), [math]::Round($totalCommit / 1MB, 1))
Write-Output ''

# Owner = the direct child of root this process descends from: one independent
# desktop subtree. This is a structural label, not daemon ownership.
function Get-Owner([int]$startPid) {
  $cur = $startPid
  $last = $startPid
  $seen = @{}
  while ($byId.ContainsKey($cur) -and -not $seen.ContainsKey($cur)) {
    $seen[$cur] = $true
    $node = $byId[$cur]
    if ($node.Name -eq $rootName) { return $last }
    $last = $cur
    $cur = [int]$node.ParentProcessId
  }
  return 0
}

$groups = @{}
foreach ($p in $tree) {
  $owner = if ($p.Name -eq $rootName) { 0 } else { Get-Owner ([int]$p.ProcessId) }
  if ($owner -eq 0 -and $p.Name -ne $rootName) {
    $owner = -1
    Write-Output ('UNOWNED pid={0} ppid={1} start={2} name={3} cmd={4}' -f `
      $p.ProcessId, $p.ParentProcessId, $p.CreationDate.ToString('yyyy-MM-dd HH:mm:ss'), `
      $p.Name, [string]$p.CommandLine)
  }
  $groupOwner = $owner
  if (-not $groups.ContainsKey($groupOwner)) {
    $groups[$groupOwner] = [pscustomobject]@{ Owner = $groupOwner; Bytes = 0; Count = 0 }
  }
  $groups[$groupOwner].Bytes += $p.WorkingSetSize
  $groups[$groupOwner].Count++
}

Write-Output '=== SESSIONS ==='
$roots | Sort-Object ProcessId | ForEach-Object {
  'pid={0} ppid={1} start={2} name={3} sessionOwner={4} daemonUnit={5}' -f `
    $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToString('yyyy-MM-dd HH:mm:ss'), `
    $_.Name, 'desktop-root', 'none'
}

Write-Output '=== SUBTREES (owner = direct child of root; owner fields are unit scope when mapped) ==='
$groups.Values | Sort-Object Bytes -Descending | ForEach-Object {
  if ($_.Owner -eq -1) {
    $label = 'UNOWNED'
    $cmd = ''
    $sessionOwner = 'unowned'
    $daemonUnit = [string](Get-DaemonUnit 0)
  } else {
    $label = if ($_.Owner -eq 0) { "$rootName(root)" } else { "$($byId[$_.Owner].Name)#$($_.Owner)" }
    $cmd = if ($_.Owner -eq 0) { '' } else { [string]$byId[$_.Owner].CommandLine }
    if ($cmd.Length -gt 110) { $cmd = $cmd.Substring(0, 110) }
    $sessionOwner = [string](Get-SessionOwner ([int]$_.Owner))
    $daemonUnit = [string](Get-DaemonUnit ([int]$_.Owner))
  }
  '{0,-26} {1,9} MB  procs={2}  sessionOwner={3} daemonUnit={4}  cmd={5}' -f `
    $label, [math]::Round($_.Bytes / 1MB, 1), $_.Count, $sessionOwner, $daemonUnit, $cmd
}

Write-Output ''
Write-Output '=== BY EXE (workingSet MB / commit MB / count) ==='
$tree | Group-Object Name | ForEach-Object {
  [pscustomobject]@{
    Name = $_.Name
    Bytes = ($_.Group | Measure-Object WorkingSetSize -Sum).Sum
    Commit = ($_.Group | Measure-Object PageFileUsage -Sum).Sum * 1KB
    Count = $_.Count
  }
} | Sort-Object Bytes -Descending | Select-Object -First 20 | ForEach-Object {
  '{0,-24} ws={1,8} commit={2,7} n={3}' -f $_.Name, [math]::Round($_.Bytes / 1MB, 1), [math]::Round($_.Commit / 1MB, 1), $_.Count
}

Write-Output ''
Write-Output '=== TOP 15 PROCESSES ==='
$tree | Sort-Object WorkingSetSize -Descending | Select-Object -First 15 | ForEach-Object {
  $cmd = [string]$_.CommandLine
  if ($cmd.Length -gt 120) { $cmd = $cmd.Substring(0, 120) }
  $sessionOwner = if ($_.Name -eq $rootName) { 'desktop-root' } else { Get-SessionOwner ([int]$_.ProcessId) }
  $daemonUnit = if ($_.Name -eq $rootName) { 'none' } else { Get-DaemonUnit ([int]$_.ProcessId) }
  '{0,-6} ppid={1,-6} {2,-18} ws={3,8} commit={4,7} start={5} sessionOwner={6} daemonUnit={7}  {8}' -f `
    $_.ProcessId, $_.ParentProcessId, $_.Name, `
    [math]::Round($_.WorkingSetSize / 1MB, 1), [math]::Round($_.PageFileUsage / 1KB, 1), `
    $_.CreationDate.ToString('HH:mm:ss'), $sessionOwner, $daemonUnit, $cmd
}
