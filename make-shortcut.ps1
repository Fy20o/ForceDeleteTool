# 创建桌面快捷方式（指向仓库里的 start.cmd，图标用 app-light.ico）
param([string]$Name = '强制删除工具')

$root   = $PSScriptRoot
$target = Join-Path $root 'start.cmd'
if (-not (Test-Path -LiteralPath $target)) {
    Write-Host 'X 找不到 start.cmd，请确认脚本和仓库在同一目录' -ForegroundColor Red
    exit 1
}

$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop ($Name + '.lnk')

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($lnkPath)
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = $root
$icon = Join-Path $root 'app-light.ico'
if (Test-Path -LiteralPath $icon) { $shortcut.IconLocation = $icon + ',0' }
$shortcut.Description = '强制删除被占用的文件：自动关闭占用进程、清除属性、夺取权限后删除'
$shortcut.WindowStyle = 7   # 最小化启动，避免 cmd 窗口闪现
$shortcut.Save()

Write-Host "OK 快捷方式已创建: $lnkPath"
