# 强制删除工具（Force Delete Tool）

> 删不掉的文件，交给它。

Windows 上总有一些文件和文件夹怎么删都删不掉：提示"文件正在使用"、"需要来自 TrustedInstaller 的权限"、"文件正在另一个程序中打开"，右键删除毫无反应，第三方工具也束手无策。

这个工具用一个本地小界面帮你把这些顽固的目标彻底删掉：自动分析目标、找出占用它的进程、逐级突破权限与锁定，最后清理干净。

![界面截图](docs/screenshot.png)

## 特性

- **一键处理**：拖入文件或文件夹，点"强制删除"即可，无需手动排查
- **找准占用者**：用 Windows Restart Manager 接口精确定位占用文件的进程，而不是瞎猜
- **8 级删除阶梯**：从普通删除一路升级到接管所有权、改名绕过、系统接口、robocopy 清空，尽最大可能删掉
- **管理员提权**：普通权限删不掉时，可一键通过 UAC 以管理员身份重试
- **超长路径支持**：自动加 `\\?\` 前缀，处理深层嵌套目录
- **纯本地运行**：不联网、不上传、无遥测，不收集任何信息
- **零第三方依赖**：服务端只用 Node.js 内置模块，没有 `npm install`

## 快速开始

### 方式一：直接运行（推荐，需要 Node.js）

```bat
git clone https://github.com/Fy20o/ForceDeleteTool.git
cd ForceDeleteTool
start.cmd
```

浏览器会自动打开 `http://127.0.0.1:11437`。省事起见，也可以把 `start.cmd` 发到桌面做快捷方式。

需要 **Windows 10/11 x64** 和 **Node.js 18+**（[下载](https://nodejs.org/)）。

### 方式二：打包成独立 exe（需要 WebView2）

```powershell
.\fetch-deps.ps1     # 下载 WebView2 SDK（微软 NuGet 包，不入库）
.\compile-app.ps1    # 编译 C# 宿主 → ForceDeleteApp.exe
.\make-shortcut.ps1  # 可选：创建桌面快捷方式
```

之后双击 `ForceDeleteApp.exe` 即可打开一个独立窗口，不依赖浏览器。也可以直接双击 `start.cmd`，它会自动启动服务并打开窗口。

`fetch-deps.ps1` 默认从 nuget.org 下载 `Microsoft.Web.WebView2 1.0.4370.26`。若下载失败（公司网络 / 代理），可手动下载该 nupkg 后本地安装：

```powershell
.\fetch-deps.ps1 -Package .\microsoft.web.webview2.1.0.4370.26.nupkg
```

## 使用说明

1. 把删不掉的文件或文件夹拖进窗口（或点"选择文件"/"选择文件夹"）。
2. 工具会自动扫描：文件大小、修改时间、所有者，以及正在占用它的进程。
3. 点 **强制删除**。确认后开始处理，过程会实时显示每一步：
   - `已结束 N 个占用进程`
   - `已清除只读/隐藏/系统属性`
   - `已夺取所有权`
   - `已重命名以绕过锁定`
   - `已清空并删除`
4. 若提示权限不足，可以再点一次"强制删除"，它会在 UAC 授权后以管理员身份重试。

## 工作原理

### 找占用者：Restart Manager

Windows 自带的 Restart Manager（`rstrtmgr.dll`）能查询"哪个进程正锁着这个文件"，这是安装程序用来判断是否需要重启的同一套 API。工具内嵌一小段 C# 代码通过 P/Invoke 调用它，比遍历所有进程去猜准确得多。

### 删除阶梯

删除不是一次 `unlink` 就完事，而是按代价从小到大逐级尝试，任何一级成功即停止：

| 级别 | 手段 | 适用场景 |
| ---- | ---- | ---- |
| 1 | 直接删除 | 普通文件 |
| 2 | 结束占用进程 | 被其它程序打开 |
| 3 | 清除只读 / 隐藏 / 系统属性 | 属性阻挡删除 |
| 4 | `takeown` + `icacls` 接管所有权与权限 | TrustedInstaller / 权限不足 |
| 5 | 系统接口删除（C# `File.Delete` / `Directory.Delete`） | Node 层被占用 |
| 6 | 改名为临时名再删 | 名字被占用、句柄指向旧名 |
| 7 | `rd /s /q`、`del /f /a` | 常规命令行兜底 |
| 8 | `robocopy /MIR` 用空目录覆盖后 `rd` | 超深、超长、路径诡异的目录 |

全程走 `\\?\` 长路径前缀，避免 260 字符限制。

### 安全保护

工具会主动拒绝危险目标，防止误操作：

- 磁盘根目录（`C:\`、`D:\`）
- 网络共享根
- `%SystemRoot%`、`Program Files`、`ProgramData`、`C:\Users`
- 工具自身所在目录、系统临时目录根
- 含通配符的路径（`*`、`?`）

删除前界面上还会再弹一次确认。

## 命令行模式

也可以不进界面，直接删：

```bat
node server.mjs --delete "E:\some\locked\file.txt"
node server.mjs --delete "E:\some\dir" --pids 1234,5678
```

退出码：`0` 成功，`2` 失败。加 `--result result.json` 可把每一步结果写入文件（内部提权模式用）。

## HTTP 接口

服务只监听 `127.0.0.1:11437`，均为本地调用：

| 方法 | 路径 | 说明 |
| ---- | ---- | ---- |
| GET | `/api/health` | 健康检查，返回版本与是否管理员 |
| GET | `/api/browse?kind=file\|dir&path=` | 调系统文件选择框 |
| POST | `/api/scan` | 分析目标，返回信息、占用进程、问题列表 |
| POST | `/api/delete` | 执行删除，`{ path, pids?, elevate? }` |
| POST | `/api/shutdown` | 关闭服务（宿主程序退出时调用） |

### 本地服务的安全设计

一个能删任意文件的本地 HTTP 服务，必须防住两类攻击：

1. **DNS rebinding**：恶意网页把自己的域名解析到 `127.0.0.1`，再直连本地端口。→ 校验 `Host` 头只能是 `127.0.0.1` / `localhost`。
2. **CSRF**：任意网页都能向 `127.0.0.1:11437` 发请求。→ 校验 `Origin` 与 `Sec-Fetch-Site`，非本页面来源一律 403；同时要求写操作必须 `Content-Type: application/json`（跨站表单发不出这个头，也绕不开预检），进一步挡住"表单 + 简单请求"的套路。

此外所有删除都受上面的保护路径检查约束。

## 构建产物

| 文件 | 说明 |
| ---- | ---- |
| `start.cmd` | 启动入口（建服务 → 开窗口） |
| `launcher.ps1` | 启动器：检查依赖、找 Node、起服务、开窗口 |
| `server.mjs` | 本地 HTTP 服务 + 删除逻辑（核心） |
| `index.html` | 单页界面 |
| `ForceDeleteApp.cs` | C# WinForms + WebView2 宿主窗口 |
| `compile-app.ps1` | 用系统自带 `csc.exe` 编译宿主 |
| `fetch-deps.ps1` | 下载并解包 WebView2 SDK |
| `make-icon.ps1` | 生成应用图标 |
| `make-shortcut.ps1` | 创建桌面快捷方式 |

WebView2 的三个 DLL 与编译出的 `ForceDeleteApp.exe` 都是构建产物，已在 `.gitignore` 中排除——它们由微软的 NuGet 包提供，不适合随源码分发。

## 常见问题

**杀毒软件报毒？**
强删类工具普遍使用 `takeown`、`icacls`、结束进程、改名等敏感操作，容易被启发式规则误报。代码完全公开，可自行审阅或自行编译。

**提示缺少 WebView2？**
Windows 11 通常自带；Windows 10 可安装 [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)，或改用浏览器模式（`start.cmd` 后手动访问 `http://127.0.0.1:11437`）。

**端口 11437 被占用？**
关掉已在运行的本工具实例即可。服务是单实例的。

**一定要管理员权限吗？**
不一定。普通删除、结束自己启动的进程都不需要。只有涉及 TrustedInstaller 或其它用户的文件时才需要提权，界面会提示。

## 关于这个项目

这个程序的代码由 **AI 编程代理**（DeepSeek Harness 驱动的 agent）编写：需求梳理、代码实现、安全检查、测试验证、README 撰写和发布到 GitHub，都由 agent 完成；人类负责提出目标、拍板方向和验收结果。

所以有些地方会显得不像人写的：注释和文档比较啰嗦，规模不大却把东西塞在几个大文件里（`server.mjs` 773 行、`index.html` 800 行），几乎每个改动都配一段验证步骤。这是它的工作方式，不是刻意的风格选择。

代码就是普通代码，欢迎当作一份正常项目来 review、提 issue 或 PR。

## 免责声明

本工具会**永久删除**文件，不进回收站，且无法撤销。请在使用前确认目标路径，重要数据请先备份。作者不对因误用导致的任何数据丢失或系统损坏承担责任。请勿用于删除系统关键文件。

## 许可

[MIT](LICENSE)

## English

See [README.en.md](README.en.md).
