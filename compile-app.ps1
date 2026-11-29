$ErrorActionPreference = 'Stop'

# 编译 C# WebView2 宿主：compile-app.ps1
$root = $PSScriptRoot
$csc  = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$src  = Join-Path $root 'ForceDeleteApp.cs'
$exe  = Join-Path $root 'ForceDeleteApp.exe'
$icon = Join-Path $root 'app-light.ico'

if (-not (Test-Path -LiteralPath $csc)) {
    Write-Host 'X 找不到 csc.exe（需要 .NET Framework 4.x）' -ForegroundColor Red
    exit 1
}
if (-not (Test-Path -LiteralPath $src)) {
    Write-Host 'X 找不到 ForceDeleteApp.cs' -ForegroundColor Red
    exit 1
}

# WebView2 SDK 是第三方组件，不随仓库分发，需要先 fetch-deps.ps1 下载
$dllMissing = @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll') |
    Where-Object { -not (Test-Path -LiteralPath (Join-Path $root $_)) }
if ($dllMissing) {
    Write-Host ('X 缺少 WebView2 SDK：' + ($dllMissing -join '、')) -ForegroundColor Red
    Write-Host '  请先运行: powershell -ExecutionPolicy Bypass -File fetch-deps.ps1' -ForegroundColor Red
    exit 1
}

# 正在运行的旧实例会锁住 exe，先关掉
$running = Get-Process -Name 'ForceDeleteApp' -ErrorAction SilentlyContinue
if ($running) {
    Write-Host '  关闭正在运行的窗口…' -ForegroundColor DarkGray
    $running | Stop-Process -Force
    Start-Sleep -Milliseconds 600
}

$refs = @(
    'System.dll',
    'System.Drawing.dll',
    'System.Windows.Forms.dll',
    (Join-Path $root 'Microsoft.Web.WebView2.Core.dll'),
    (Join-Path $root 'Microsoft.Web.WebView2.WinForms.dll')
)
$cscArgs = @(
    '/target:winexe',
    '/nologo',
    ('/out:' + $exe),
    ('/win32icon:' + $icon),
    ('/reference:' + ($refs -join ','))
)
if (Test-Path -LiteralPath $icon) { } else { $cscArgs = $cscArgs | Where-Object { $_ -notlike '/win32icon:*' } }
$cscArgs += $src

& $csc @cscArgs
if ($LASTEXITCODE -ne 0) {
    Write-Host ('X 编译失败（csc 退出码 ' + $LASTEXITCODE + '）') -ForegroundColor Red
    exit 1
}
Write-Host 'OK compiled' -ForegroundColor Green
