# 只读分析：提取官方 pi 图标的几何与配色（不改任何项目文件）
Add-Type -AssemblyName System.Drawing
$b = [System.Drawing.Bitmap]::FromFile("$env:USERPROFILE\.zcode\cli\image-cache\sess_df2ab372-3402-40e3-8e79-159f3c5d20c4\image-2f8bc816d975fdd565dc0840fb2ec302.png")
$w = $b.Width; $h = $b.Height
Write-Output ("size: {0}x{1}" -f $w, $h)

# 深色圆角方底的包围盒（暗像素）
$dx0=999; $dx1=-1; $dy0=999; $dy1=-1
for ($y=0; $y -lt $h; $y++) { for ($x=0; $x -lt $w; $x++) {
  $p=$b.GetPixel($x,$y); $mx=[Math]::Max($p.R,[Math]::Max($p.G,$p.B))
  if ($mx -lt 60) { if($x -lt $dx0){$dx0=$x}; if($x -gt $dx1){$dx1=$x}; if($y -lt $dy0){$dy0=$y}; if($y -gt $dy1){$dy1=$y} }
} }
Write-Output ("dark-square bbox: x {0}..{1}  y {2}..{3}" -f $dx0,$dx1,$dy0,$dy1)

# 彩色字形包围盒（高饱和亮像素）
$gx0=999; $gx1=-1; $gy0=999; $gy1=-1
for ($y=0; $y -lt $h; $y++) { for ($x=0; $x -lt $w; $x++) {
  $p=$b.GetPixel($x,$y); $mx=[Math]::Max($p.R,[Math]::Max($p.G,$p.B)); $mn=[Math]::Min($p.R,[Math]::Min($p.G,$p.B))
  if (($mx-$mn) -gt 45 -and $mx -gt 100) { if($x -lt $gx0){$gx0=$x}; if($x -gt $gx1){$gx1=$x}; if($y -lt $gy0){$gy0=$y}; if($y -gt $gy1){$gy1=$y} }
} }
Write-Output ("glyph bbox: x {0}..{1}  y {2}..{3}" -f $gx0,$gx1,$gy0,$gy1)

# 行扫描 y=20：饱和色段（左右腿位置与宽度）
$runs=@(); $inRun=$false; $rs=0
for ($x=0; $x -le $w; $x++) {
  $sat=$false
  if ($x -lt $w) { $p=$b.GetPixel($x,20); $mx=[Math]::Max($p.R,[Math]::Max($p.G,$p.B)); $mn=[Math]::Min($p.R,[Math]::Min($p.G,$p.B)); if(($mx-$mn) -gt 40 -and $mx -gt 90){$sat=$true} }
  if ($sat -and -not $inRun) { $inRun=$true; $rs=$x }
  if (-not $sat -and $inRun) { $inRun=$false; $runs += "x$rs..$($x-1)" }
}
Write-Output ("row y=20 saturated runs: " + ($runs -join ' '))

# 列扫描 x=25：右腿纵向范围
$runs=@(); $inRun=$false; $rs=0
for ($y=0; $y -le $h; $y++) {
  $sat=$false
  if ($y -lt $h) { $p=$b.GetPixel(25,$y); $mx=[Math]::Max($p.R,[Math]::Max($p.G,$p.B)); $mn=[Math]::Min($p.R,[Math]::Min($p.G,$p.B)); if(($mx-$mn) -gt 40 -and $mx -gt 90){$sat=$true} }
  if ($sat -and -not $inRun) { $inRun=$true; $rs=$y }
  if (-not $sat -and $inRun) { $inRun=$false; $runs += "y$rs..$($y-1)" }
}
Write-Output ("col x=25 saturated runs: " + ($runs -join ' '))

Write-Output "--- bar ramp (y=12) ---"
foreach ($x in @(13,17,21,25,29,33)) { $p=$b.GetPixel($x,12); Write-Output ("x{0}  {1:X2}{2:X2}{3:X2}" -f $x,$p.R,$p.G,$p.B) }
Write-Output "--- left leg (x=16) ---"
foreach ($y in @(15,18,21,24,27)) { $p=$b.GetPixel(16,$y); Write-Output ("y{0}  {1:X2}{2:X2}{3:X2}" -f $y,$p.R,$p.G,$p.B) }
Write-Output "--- right leg (x=25) ---"
foreach ($y in @(15,18,21,24,27,30,32)) { $p=$b.GetPixel(25,$y); Write-Output ("y{0}  {1:X2}{2:X2}{3:X2}" -f $y,$p.R,$p.G,$p.B) }
Write-Output "--- background / corners ---"
foreach ($pt in @(@(4,21),@(35,38),@(20,2),@(20,41),@(3,3),@(36,4),@(19,22))) { $p=$b.GetPixel($pt[0],$pt[1]); Write-Output ("({0},{1})  {2:X2}{3:X2}{4:X2}" -f $pt[0],$pt[1],$p.R,$p.G,$p.B) }
