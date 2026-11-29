# 生成强制删除工具图标 v3 - 浅色现代风格（与界面配套）
Add-Type -AssemblyName System.Drawing

$size = 256
$bmp = New-Object System.Drawing.Bitmap($size, $size)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$g.Clear([System.Drawing.Color]::Transparent)

# 白色圆角方形底 + 浅灰描边（与界面卡片风格一致）
$rect = New-Object System.Drawing.Rectangle(4, 4, ($size - 8), ($size - 8))
$bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 56
$x0 = 4; $y0 = 4; $w = $size - 8; $h = $size - 8
$path.AddArc($x0, $y0, $r, $r, 180, 90)
$path.AddArc($x0 + $w - $r, $y0, $r, $r, 270, 90)
$path.AddArc($x0 + $w - $r, $y0 + $h - $r, $r, $r, 0, 90)
$path.AddArc($x0, $y0 + $h - $r, $r, $r, 90, 90)
$path.CloseFigure()
$g.FillPath($bgBrush, $path)
$g.DrawPath((New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 228, 230, 235), 4)), $path)

# 中央红色渐变圆形底（对应界面 brand-icon 的渐变 #f06a6e -> #d93a40）
$cx = 128; $cy = 128; $cr = 88
$circRect = New-Object System.Drawing.Rectangle(($cx - $cr), ($cy - $cr), ($cr * 2), ($cr * 2))
$grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush($circRect,
    [System.Drawing.Color]::FromArgb(255, 240, 106, 110),
    [System.Drawing.Color]::FromArgb(255, 217, 58, 64), 60)
$g.FillEllipse($grad, $circRect)

# 白色垃圾桶图形（与界面SVG同款）
$white = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 13)
$white.StartCap = 'Round'; $white.EndCap = 'Round'; $white.LineJoin = 'Round'

# 桶盖横线
$g.DrawLine($white, 84, 96, 172, 96)
# 提手
$handle = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 11)
$handle.StartCap = 'Round'; $handle.EndCap = 'Round'
$g.DrawArc($handle, 108, 62, 40, 40, 180, 180)
# 桶身
$bodyPen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 12)
$bodyPen.StartCap = 'Round'; $bodyPen.EndCap = 'Round'; $bodyPen.LineJoin = 'Round'
$body = New-Object System.Drawing.Drawing2D.GraphicsPath
$body.AddLine(94, 112, 100, 178)
$body.AddArc(100, 164, 56, 30, 90, 180)
$body.AddLine(162, 112, 94, 112)
$g.DrawPath($bodyPen, $body)
# 桶身竖纹
$thin = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 8)
$thin.StartCap = 'Round'; $thin.EndCap = 'Round'
$g.DrawLine($thin, 112, 128, 114, 164)
$g.DrawLine($thin, 128, 128, 128, 167)
$g.DrawLine($thin, 144, 128, 142, 164)

$g.Dispose()

# 打包ICO
$pngPath = Join-Path $PSScriptRoot 'app.png'
$bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = [System.IO.File]::ReadAllBytes($pngPath)

$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ms)
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]1)
$bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0)
$bw.Write([uint16]1); $bw.Write([uint16]32)
$bw.Write([uint32]$pngBytes.Length); $bw.Write([uint32]22)
$bw.Write($pngBytes)
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $PSScriptRoot 'app-light.ico'), $ms.ToArray())
$bw.Dispose(); $ms.Dispose(); $bmp.Dispose()
Remove-Item $pngPath -Force
Write-Host ("OK icon created: " + (Join-Path $PSScriptRoot 'app-light.ico'))
