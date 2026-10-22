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
$stack = New-Object System.Collections.Stack
foreach ($r in $roots) { $stack.Push($r) }
while ($stack.Count -gt 0) {
  $cur = $stack.Pop()
  $tree.Add($cur)
  $key = [int]$cur.ProcessId
  if ($children.ContainsKey($key)) { foreach ($c in $children[$key]) { $stack.Push($c) } }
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
# session / UI subtree.
function Get-Owner([int]$startPid) {
  $cur = $startPid
  $last = $startPid
  $guard = 0
  while ($byId.ContainsKey($cur) -and $guard -lt 16) {
    $node = $byId[$cur]
    if ($node.Name -eq $rootName) { return $last }
    $last = $cur
    $cur = [int]$node.ParentProcessId
    $guard++
  }
  return $last
}

$groups = @{}
foreach ($p in $tree) {
  $owner = if ($p.Name -eq $rootName) { 0 } else { Get-Owner ([int]$p.ProcessId) }
  if (-not $groups.ContainsKey($owner)) {
    $groups[$owner] = [pscustomobject]@{ Owner = $owner; Bytes = 0; Count = 0 }
  }
  $groups[$owner].Bytes += $p.WorkingSetSize
  $groups[$owner].Count++
}

Write-Output '=== SUBTREES (owner = direct child of root) ==='
$groups.Values | Sort-Object Bytes -Descending | ForEach-Object {
  $label = if ($_.Owner -eq 0) { "$rootName(root)" } else { "$($byId[$_.Owner].Name)#$($_.Owner)" }
  $cmd = if ($_.Owner -eq 0) { '' } else { [string]$byId[$_.Owner].CommandLine }
  if ($cmd.Length -gt 110) { $cmd = $cmd.Substring(0, 110) }
  '{0,-26} {1,9} MB  procs={2,3}  {3}' -f $label, [math]::Round($_.Bytes / 1MB, 1), $_.Count, $cmd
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
  '{0,-6} {1,-18} ws={2,8} commit={3,7} start={4}  {5}' -f $_.ProcessId, $_.Name, `
    [math]::Round($_.WorkingSetSize / 1MB, 1), [math]::Round($_.PageFileUsage / 1KB, 1), `
    $_.CreationDate.ToString('HH:mm:ss'), $cmd
}
