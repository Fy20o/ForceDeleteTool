<#
.SYNOPSIS
    下载 WebView2 SDK（NuGet 包），把编译 / 运行需要的 3 个 DLL 放到仓库根目录。

.DESCRIPTION
    默认从 nuget.org 下载 Microsoft.Web.WebView2。公司网络或代理受限时，
    可以先在浏览器里手动下载 .nupkg（https://www.nuget.org/packages/Microsoft.Web.WebView2），
    再用 -Package 指向本地文件。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File fetch-deps.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File fetch-deps.ps1 -Package .\microsoft.web.webview2.1.0.4370.26.nupkg
#>
param(
    [string]$Version = '1.0.4370.26',
    [string]$Package,
    [ValidateSet('x64', 'x86', 'arm64')]
    [string]$Arch = $(if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }),
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

$need = @(
    @{ Dll = 'Microsoft.Web.WebView2.Core.dll';     InZip = 'lib/net462/Microsoft.Web.WebView2.Core.dll' },
    @{ Dll = 'Microsoft.Web.WebView2.WinForms.dll'; InZip = 'lib/net462/Microsoft.Web.WebView2.WinForms.dll' },
    @{ Dll = 'WebView2Loader.dll';                  InZip = "build/native/$Arch/WebView2Loader.dll" }
)

if (-not $Force) {
    $missing = @($need | Where-Object { -not (Test-Path -LiteralPath (Join-Path $root $_.Dll)) })
    if ($missing.Count -eq 0) {
        Write-Host '  WebView2 DLL 已存在，跳过下载（-Force 可重新下载）' -ForegroundColor DarkGray
        exit 0
    }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ('wv2sdk_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

try {
    $zip = Join-Path $tmp 'sdk.zip'
    if ($Package) {
        Copy-Item -LiteralPath (Resolve-Path -LiteralPath $Package).Path -Destination $zip -Force
        Write-Host "  使用本地包: $Package" -ForegroundColor DarkGray
    }
    else {
        $url = 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/{0}/microsoft.web.webview2.{0}.nupkg' -f $Version
        Write-Host "  下载 WebView2 SDK $Version ($Arch)..." -ForegroundColor DarkGray
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        try {
            Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 120
        }
        catch {
            # 某些环境里 IWR 受 schannel / 代理影响，退回 WebClient
            try {
                (New-Object Net.WebClient).DownloadFile($url, $zip)
            }
            catch {
                throw ('下载失败：' + $_.Exception.Message + "`n请手动下载 https://www.nuget.org/packages/Microsoft.Web.WebView2 的 .nupkg，再用 -Package 指定本地文件。")
            }
        }
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($item in $need) {
            $entry = $archive.Entries | Where-Object { $_.FullName -eq $item.InZip } | Select-Object -First 1
            if (-not $entry) {
                throw ('包内找不到 ' + $item.InZip + '，请检查 -Version 是否为有效版本')
            }
            $out = Join-Path $root $item.Dll
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $out, $true)
            Write-Host ('  OK  ' + $item.Dll + '  (' + [math]::Round($entry.Length / 1KB) + ' KB)')
        }
    }
    finally {
        $archive.Dispose()
    }
}
finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host '完成。接下来运行 compile-app.ps1 编译窗口宿主。' -ForegroundColor Green
