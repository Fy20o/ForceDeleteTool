# Force Delete Tool

> For the files Windows refuses to delete.

Some files and folders simply refuse to go away: "The file is open in another program", "You need permission from TrustedInstaller", or right-click → Delete does nothing at all.

This is a small local Windows utility that gets rid of them anyway. Drop a file or folder in, it finds the processes holding it, then works through a ladder of escalating techniques until the target is gone.

![Screenshot](docs/screenshot.png)

## Features

- **One click** — drag in a stubborn file or folder and hit delete
- **Finds the real culprit** — uses the Windows Restart Manager API to identify the processes holding the file, instead of guessing
- **8-stage deletion ladder** — plain delete → kill lockers → clear attributes → take ownership → native API → rename-around-lock → `rd`/`del` → `robocopy` mirror-and-remove
- **UAC elevation** — retries as administrator when normal rights are not enough
- **Long path support** — automatic `\\?\` prefix, so deeply nested paths work
- **Fully local** — no network, no telemetry, no data collection
- **No third-party runtime dependencies** — the server uses Node.js built-ins only, no `npm install`

## Quick Start

### Option 1: run directly (needs Node.js)

```bat
git clone https://github.com/Fy20o/ForceDeleteTool.git
cd ForceDeleteTool
start.cmd
```

Your browser opens `http://127.0.0.1:11437`. Requires **Windows 10/11 x64** and **Node.js 18+**.

### Option 2: build a standalone window (WebView2)

```powershell
.\fetch-deps.ps1     # download the WebView2 SDK (not committed)
.\compile-app.ps1    # compile the C# host -> ForceDeleteApp.exe
.\make-shortcut.ps1  # optional desktop shortcut
```

Then double-click `ForceDeleteApp.exe` (or `start.cmd`, which launches the window for you).

If `fetch-deps.ps1` cannot reach nuget.org, download the `Microsoft.Web.WebView2` nupkg manually and pass it in:

```powershell
.\fetch-deps.ps1 -Package .\microsoft.web.webview2.1.0.4370.26.nupkg
```

## How It Works

**Finding lockers.** The tool P/Invokes `rstrtmgr.dll` (Restart Manager) — the same API installers use to decide whether a reboot is needed — to ask Windows which processes hold the target.

**The deletion ladder.** Each level is cheaper than the next, and the tool stops at the first success:

1. plain delete
2. terminate the processes holding the file
3. clear read-only / hidden / system attributes
4. `takeown` + `icacls` to take ownership and grant full control
5. native API delete (`File.Delete` / `Directory.Delete`)
6. rename to a temporary name, then delete
7. `rd /s /q` and `del /f /a`
8. `robocopy /MIR` from an empty folder, then `rd` (deep / malformed trees)

All paths are prefixed with `\\?\` to bypass the 260-character limit.

**Guard rails.** The tool refuses disk roots, network share roots, `%SystemRoot%`, `Program Files`, `ProgramData`, `C:\Users`, its own directory, the temp directory root, and any wildcard path. The UI asks for confirmation before deleting.

## Security Design

A local HTTP service that can delete arbitrary files needs care:

- **DNS rebinding** — the service only accepts requests whose `Host` header is `127.0.0.1` or `localhost`.
- **CSRF from any web page** — requests must have a same-origin `Origin` and `Sec-Fetch-Site`; writes must also be `Content-Type: application/json`, which a cross-site form cannot send.
- **Path protection** — the guard list above, enforced server-side.

The service binds to `127.0.0.1` only and never talks to the network.

## CLI

```bat
node server.mjs --delete "E:\some\locked\file.txt"
node server.mjs --delete "E:\some\dir" --pids 1234,5678
```

Exit code `0` on success, `2` on failure.

## Notes

- `ForceDeleteApp.exe` and the three WebView2 DLLs are build artifacts (gitignored). The DLLs come from Microsoft's NuGet package and are not redistributed here.
- Antivirus software may flag the tool: it uses `takeown`, `icacls`, process termination and rename tricks. The source is here to read, and you can build it yourself.

## About This Project

This code was written by an **AI coding agent** (driven by DeepSeek Harness): requirements, implementation, security hardening, testing, this README and the publishing to GitHub were all done by the agent. Humans set the goals, made the calls and signed off on the results.

It shows in places: the comments and docs are wordier than a person would bother with, a small tool lives in a couple of big files (`server.mjs` 773 lines, `index.html` 800 lines), and nearly every change came with a verification pass. That is how the agent works, not a deliberate style choice.

It is still just code — review it, file issues, send PRs.

## Disclaimer

This tool **permanently deletes** files — no Recycle Bin, no undo. Double-check the target path and keep backups of anything important. The authors take no responsibility for data loss or system damage caused by misuse. Do not use it on critical system files.

## License

[MIT](LICENSE)
