param([string]$Path = '')

# 强制删除工具启动器：确保本地服务是最新版本，然后打开原生窗口
$ErrorActionPreference = 'Continue'

$Root    = Split-Path -Parent $MyInvocation.MyCommand.Path
$Server  = Join-Path $Root 'server.mjs'
$Exe     = Join-Path $Root 'ForceDeleteApp.exe'
$Port    = 11437
$Version = '3.0'
$LogFile = Join-Path $Root 'server.log'
$ErrFile = Join-Path $Root 'server-err.log'

function Get-Health {
    try {
        return Invoke-RestMethod -Uri ('http://127.0.0.1:' + $Port + '/api/health') -TimeoutSec 2
    } catch { return $null }
}

function Test-Port([int]$p) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient
        $c.Connect('127.0.0.1', $p); $c.Close(); return $true
    } catch { return $false }
}

function Find-Node {
    $cands = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
        'C:\Program Files\nodejs\node.exe'
    )
    foreach ($c in $cands) { if (Test-Path -LiteralPath $c) { return $c } }

    $wingetRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
    if (Test-Path -LiteralPath $wingetRoot) {
        $hit = Get-ChildItem -LiteralPath $wingetRoot -Filter 'node.exe' -Recurse -Depth 3 -ErrorAction SilentlyContinue |
               Select-Object -First 1
        if ($hit) { return $hit.FullName }
    }

    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Stop-OldServer {
    $conns = @()
    try { $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue } catch { }
    foreach ($c in $conns) {
        $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
        if ($p -and $p.ProcessName -eq 'node') {
            Write-Host '  停止旧版本服务…' -ForegroundColor DarkGray
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 600
        }
    }
}

function Start-Server {
    $node = Find-Node
    if (-not $node) {
        Write-Host '  X 没找到 Node.js，请先安装 Node.js 18 或更高版本' -ForegroundColor Red
        Start-Sleep -Seconds 3
        return $false
    }
    Write-Host '  正在启动本地服务…' -ForegroundColor DarkGray
    Start-Process -FilePath $node -ArgumentList ('"' + $Server + '"') -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $LogFile -RedirectStandardError $ErrFile
    for ($i = 0; $i -lt 50; $i++) {
        Start-Sleep -Milliseconds 300
        $h = Get-Health
        if ($h -and $h.version -eq $Version) { return $true }
        # 端口可能被别的程序占用，服务起不来时直接报错更清楚
    }
    Write-Host '  X 服务启动失败，最近日志：' -ForegroundColor Red
    Get-Content $ErrFile -ErrorAction SilentlyContinue | Select-Object -Last 8
    Start-Sleep -Seconds 3
    return $false
}

# ---- 0. 依赖检查：缺东西时不要先把服务拉起来 ----
$missing = @()
foreach ($n in @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Root $n))) { $missing += $n }
}
if ($missing.Count -gt 0) {
    Write-Host ('  X 缺少 WebView2 SDK 文件: ' + ($missing -join '、')) -ForegroundColor Red
    Write-Host '    请先运行: powershell -ExecutionPolicy Bypass -File fetch-deps.ps1' -ForegroundColor Red
    Start-Sleep -Seconds 4
    exit 1
}
if (-not (Test-Path -LiteralPath $Exe)) {
    Write-Host '  X 缺少 ForceDeleteApp.exe，请先运行 compile-app.ps1' -ForegroundColor Red
    Start-Sleep -Seconds 4
    exit 1
}

# ---- 1. 保证服务在本机端口上，且跑的是当前这份代码 ----
$serverBuild = 0
try {
    $epoch = [datetime]::SpecifyKind([datetime]'1970-01-01T00:00:00', 'Utc')
    $serverBuild = [long](((Get-Item -LiteralPath $Server).LastWriteTimeUtc - $epoch).TotalMilliseconds)
} catch { $serverBuild = 0 }
$health = Get-Health
$fresh = $false
if ($health -and $health.version -eq $Version) {
    if (-not $health.build -or [math]::Abs([long]$health.build - [long]$serverBuild) -le 2000) { $fresh = $true }
}
if ($fresh) {
    Write-Host '  服务已在运行' -ForegroundColor DarkGray
} else {
    if (Test-Port $Port) { Stop-OldServer }
    if (-not (Start-Server)) { exit 1 }
}

# ---- 2. 打开原生窗口（C# + WebView2，系统层拖拽直接识别路径）----
$appRunning = Get-Process -Name 'ForceDeleteApp' -ErrorAction SilentlyContinue
if ($appRunning) {
    Write-Host '  窗口已在运行' -ForegroundColor DarkGray
    return
}

if ($Path -and $Path.Trim().Length -gt 0) {
    Start-Process -FilePath $Exe -ArgumentList ('"' + $Path + '"') -WorkingDirectory $Root
} else {
    Start-Process -FilePath $Exe -WorkingDirectory $Root
}
exit
