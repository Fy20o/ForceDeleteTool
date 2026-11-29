// Force Delete Tool - 本地服务 v3
// 相比 v2：
//   · 扫描只调用一次 PowerShell（属性 / 属主 / 目录统计 / Restart Manager 真实占用进程）
//   · 删除先走快速通道，失败后才清属性、夺所有权、改 ACL（普通文件秒删）
//   · 长路径（\\?\）全程支持；重命名兜底会校验残留，不再谎报成功
//   · 失败时可用管理员权限重试（UAC 提权，复用同一套删除逻辑）
import http from 'node:http';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '3.0';
const HOST = '127.0.0.1';
const PORT = Number(process.env.FDT_PORT || 11437);
// 兼容 Node 18（import.meta.dirname 要 20.11+）
const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
// 代码指纹：服务端文件修改时间，启动器据此判断跑的是不是最新版本
const BUILD = (function () {
  try { return Math.round(fs.statSync(new URL(import.meta.url)).mtimeMs); } catch (e) { return 0; }
})();
const MAX_BODY = 1024 * 1024;
const PS_FLAGS = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass'];

// ---------------- 进程 / PowerShell ----------------
function runCmd(cmd, args, timeoutMs = 60000, extraEnv) {
  return new Promise((resolve) => {
    const opts = { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
    if (extraEnv) opts.env = Object.assign({}, process.env, extraEnv);
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      resolve({
        err, code: err ? (err.code || -1) : 0,
        timedOut: !!(err && err.killed),
        stdout: stdout || '', stderr: stderr || '',
      });
    });
  });
}

// -EncodedCommand：路径里的引号 / 中文 / 特殊字符都不用转义
function encodePS(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runPS(lines, timeoutMs = 60000, extraEnv, extraFlags) {
  const head = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n" +
    "$ProgressPreference = 'SilentlyContinue'\n" +
    "$ErrorActionPreference = 'SilentlyContinue'\n";
  const body = Array.isArray(lines) ? lines.join('\n') : lines;
  const flags = PS_FLAGS.concat(extraFlags || []);
  return runCmd('powershell.exe', flags.concat(['-EncodedCommand', encodePS(head + body)]), timeoutMs, extraEnv);
}

function psLines(lines) { return lines.join('\n'); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function longPath(p) {
  if (p.indexOf('\\\\?\\') === 0) return p;
  if (p.indexOf('\\\\') === 0) return '\\\\?\\UNC\\' + p.slice(2);
  return '\\\\?\\' + p;
}
function stripLong(p) {
  if (p.indexOf('\\\\?\\UNC\\') === 0) return '\\\\' + p.slice(8);
  if (p.indexOf('\\\\?\\') === 0) return p.slice(4);
  return p;
}
function exists(p) { try { return fs.existsSync(longPath(p)); } catch (e) { return false; } }
function statOf(p) { try { return fs.statSync(longPath(p)); } catch (e) { return null; } }

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
async function waitGone(pids, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pids.every(p => !alive(p))) return true;
    await sleep(120);
  }
  return false;
}

// ---------------- Restart Manager：找到真正占用文件的进程 ----------------
const RM_CS = [
  'using System;',
  'using System.Collections.Generic;',
  'using System.Runtime.InteropServices;',
  'using System.Runtime.InteropServices.ComTypes;',
  'using System.Text;',
  '',
  'public static class RmLock',
  '{',
  '    const int CCH_RM_MAX_APP_NAME = 255;',
  '    const int CCH_RM_MAX_SVC_NAME = 63;',
  '',
  '    [StructLayout(LayoutKind.Sequential)]',
  '    public struct RM_UNIQUE_PROCESS',
  '    {',
  '        public int dwProcessId;',
  '        public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;',
  '    }',
  '',
  '    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '    public struct RM_PROCESS_INFO',
  '    {',
  '        public RM_UNIQUE_PROCESS Process;',
  '        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_APP_NAME + 1)]',
  '        public string strAppName;',
  '        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_SVC_NAME + 1)]',
  '        public string strServiceShortName;',
  '        public int ApplicationType;',
  '        public uint AppStatus;',
  '        public uint TSSessionId;',
  '        [MarshalAs(UnmanagedType.Bool)]',
  '        public bool bRestartable;',
  '    }',
  '',
  '    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]',
  '    static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, StringBuilder strSessionKey);',
  '',
  '    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]',
  '    static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames,',
  '        uint nApplications, RM_UNIQUE_PROCESS[] rgApplications, uint nServices, string[] rgsServiceNames);',
  '',
  '    [DllImport("rstrtmgr.dll")]',
  '    static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo,',
  '        [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);',
  '',
  '    [DllImport("rstrtmgr.dll")]',
  '    static extern int RmEndSession(uint pSessionHandle);',
  '',
  '    public static int[] GetLockers(string[] paths)',
  '    {',
  '        var key = new StringBuilder(33);',
  '        uint session = 0;',
  '        if (RmStartSession(out session, 0, key) != 0) return new int[0];',
  '        try',
  '        {',
  '            if (RmRegisterResources(session, (uint)paths.Length, paths, 0, null, 0, null) != 0) return new int[0];',
  '            uint needed = 0, count = 0, reasons = 0;',
  '            int rc = RmGetList(session, out needed, ref count, null, ref reasons);',
  '            if (rc != 234 || needed == 0) return new int[0];',
  '            count = needed;',
  '            var infos = new RM_PROCESS_INFO[count];',
  '            if (RmGetList(session, out needed, ref count, infos, ref reasons) != 0) return new int[0];',
  '            var pids = new List<int>();',
  '            for (int i = 0; i < count; i++)',
  '            {',
  '                int pid = infos[i].Process.dwProcessId;',
  '                if (pid > 4 && !pids.Contains(pid)) pids.Add(pid);',
  '            }',
  '            return pids.ToArray();',
  '        }',
  '        finally { RmEndSession(session); }',
  '    }',
  '}'
].join('\n');

function rmPrelude() {
  return "Add-Type -TypeDefinition @'\n" + RM_CS + "\n'@";
}

// 系统 / 关键进程：只展示，绝不结束
const CRITICAL = [
  'system', 'idle', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost',
  'fontdrvhost', 'dwm', 'sihost', 'taskhostw', 'explorer', 'msmpeng', 'trustedinstaller',
  'registry', 'memory compression', 'searchindexer', 'securityhealthservice', 'audiodg',
  'powershell', 'conhost', 'node'
];

function isCritical(name) { return CRITICAL.indexOf(String(name || '').toLowerCase()) >= 0; }

// ---------------- 路径校验 ----------------
function sanitizeTarget(raw) {
  if (typeof raw !== 'string') return '';
  var p = raw.trim();
  if (p.length > 1 && p.charAt(0) === '"' && p.charAt(p.length - 1) === '"') p = p.slice(1, -1);
  if (!p) return '';
  p = path.win32.normalize(p);
  if (p.length > 3 && p.charAt(p.length - 1) === '\\') p = p.slice(0, -1);
  return p;
}

function checkTarget(p) {
  if (!p) return '路径为空';
  if (/[*?]/.test(p)) return '路径包含通配符，已拒绝（避免误删）';
  if (!path.win32.isAbsolute(p)) return '只支持绝对路径';
  if (/^[a-zA-Z]:\\?$/.test(p)) return '不能删除磁盘根目录';
  if (/^\\\\[^\\]+\\[^\\]+\\?$/.test(p)) return '不能删除网络共享根目录';
  var low = p.toLowerCase().replace(/\\+$/, '');
  var sysRoot = String(process.env.SystemRoot || 'C:\\Windows').toLowerCase().replace(/\\+$/, '');
  var protectedDirs = [sysRoot, 'c:\\program files', 'c:\\program files (x86)', 'c:\\programdata', 'c:\\users'];
  if (protectedDirs.indexOf(low) >= 0) return '受保护的系统目录，已拒绝';
  var appLow = APP_ROOT.toLowerCase().replace(/\\+$/, '');
  if (low === appLow || low.indexOf(appLow + '\\') === 0) return '不能删除工具自身所在目录';
  var tmpLow = path.win32.normalize(os.tmpdir()).toLowerCase().replace(/\\+$/, '');
  if (low === tmpLow) return '不能删除系统临时目录根';
  return null;
}

// ---------------- 扫描 ----------------
const SCAN_PS = [
  '$target = $env:FDT_PATH',
  '$lp = $env:FDT_LP',
  '$res = [ordered]@{',
  '  exists = $false; isDir = $false; attributes = 0; owner = ""; user = ""; admin = $false',
  '  items = 0; ro = 0; hidden = 0; system = 0; reparse = 0; procs = @()',
  '}',
  '$id = [Security.Principal.WindowsIdentity]::GetCurrent()',
  '$res.user = $id.Name',
  '$res.admin = (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
  '$res.isDir = [IO.Directory]::Exists($lp)',
  '$res.exists = $res.isDir -or [IO.File]::Exists($lp)',
  'if (-not $res.exists) { $res | ConvertTo-Json -Compress -Depth 4; exit }',
  'try { $res.attributes = [int][IO.File]::GetAttributes($lp) } catch {}',
  'if ($target.Length -lt 260) { try { $res.owner = (Get-Acl -LiteralPath $target).Owner } catch {} }',
  '$files = New-Object System.Collections.ArrayList',
  'if ($res.isDir) {',
  '  $stack = New-Object System.Collections.Stack',
  '  $stack.Push($lp)',
  '  $n = 0',
  '  while ($stack.Count -gt 0 -and $n -le 20000) {',
  '    $d = [string]$stack.Pop()',
  '    try { $entries = [IO.Directory]::EnumerateFileSystemEntries($d) } catch { continue }',
  '    foreach ($e in $entries) {',
  '      $n++',
  '      if ($n -gt 20000) { break }',
  '      try { $a = [int][IO.File]::GetAttributes($e) } catch { $a = 0 }',
  '      if ($a -band 1) { $res.ro++ }',
  '      if ($a -band 2) { $res.hidden++ }',
  '      if ($a -band 4) { $res.system++ }',
  '      if ($a -band 1024) { $res.reparse++ }',
  '      if ($a -band 16) { $stack.Push($e) }',
  '      elseif ($e.Length -lt 260 -and $files.Count -lt 300) { [void]$files.Add($e) }',
  '    }',
  '  }',
  '  $res.items = $n',
  '} else { [void]$files.Add($target) }',
  '$pids = New-Object System.Collections.ArrayList',
  'if ($files.Count -gt 0) {',
  '  try {',
  '    foreach ($x in [RmLock]::GetLockers([string[]]@($files))) {',
  '      if (-not $pids.Contains([int]$x)) { [void]$pids.Add([int]$x) }',
  '    }',
  '  } catch {}',
  '}',
  'foreach ($p in Get-Process) {',
  '  try { if ($p.Path -and $p.Path -ieq $target -and -not $pids.Contains($p.Id)) { [void]$pids.Add($p.Id) } } catch {}',
  '}',
  '$procs = @()',
  'foreach ($pid2 in $pids) {',
  '  if ($pid2 -le 4) { continue }',
  '  $pr = Get-Process -Id $pid2 -ErrorAction SilentlyContinue',
  '  if (-not $pr) { continue }',
  '  $mem = 0',
  '  try { $mem = [math]::Round($pr.WorkingSet64 / 1MB, 1) } catch {}',
  '  $exe = ""',
  '  try { $exe = $pr.Path } catch {}',
  '  $procs += [PSCustomObject]@{ pid = $pid2; name = $pr.ProcessName; mem = $mem; path = $exe }',
  '}',
  '$res.procs = @($procs)',
  '$res | ConvertTo-Json -Compress -Depth 4'
].join('\n');

async function scanTarget(target) {
  const r = await runPS([rmPrelude(), '', SCAN_PS], 90000, { FDT_PATH: target, FDT_LP: longPath(target) });
  const text = String(r.stdout || '').trim();
  if (!text) throw new Error(r.timedOut ? '扫描超时' : '扫描无返回');
  return JSON.parse(text);
}

function asArray(v) { return v == null ? [] : (Array.isArray(v) ? v : [v]); }

function describeScan(raw, target, st) {
  const issues = [];
  const a = Number(raw.attributes) || 0;
  if (a & 1) issues.push('只读属性');
  if (a & 2) issues.push('隐藏属性');
  if (a & 4) issues.push('系统属性');
  if (a & 1024) issues.push('符号链接 / 联接点');
  if (raw.isDir) {
    if (raw.ro > 0) issues.push('子项只读 ×' + raw.ro);
    if (raw.system > 0) issues.push('子项系统属性 ×' + raw.system);
    if (raw.items >= 20000) issues.push('目录超过 2 万项，仅统计前 2 万项');
  }
  if (target.length > 259) issues.push('路径超长（>260 字符）');
  if (raw.owner && raw.user && String(raw.owner).toLowerCase() !== String(raw.user).toLowerCase()) {
    issues.push('属主：' + raw.owner);
  }
  const procs = asArray(raw.procs).map(function (p) {
    return {
      pid: Number(p.pid), name: String(p.name || ''), mem: Number(p.mem) || 0,
      path: String(p.path || ''), critical: isCritical(p.name) || Number(p.pid) === process.pid,
    };
  }).filter(function (p) { return p.pid > 4; });
  return {
    file: {
      path: target, isDir: !!raw.isDir, size: raw.isDir ? 0 : (st ? st.size : 0),
      items: Number(raw.items) || 0, mtime: st ? st.mtime.toLocaleString('zh-CN') : '',
      owner: String(raw.owner || ''),
    },
    admin: !!raw.admin,
    processes: procs,
    issues: issues,
  };
}

// ---------------- 删除 ----------------
async function removeOnce(p) {
  try {
    const st = await fsp.lstat(longPath(p));
    if (st.isDirectory() && !st.isSymbolicLink()) {
      await fsp.rm(longPath(p), { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
    } else {
      await fsp.unlink(longPath(p));
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, code: e.code || 'ERROR', blocked: stripLong(String(e.path || p)), msg: String(e.message || e) };
  }
}

const CLEAR_ATTR_PS = [
  '$p = $env:FDT_LP',
  'function Clear-Attr([string]$x) {',
  '  try {',
  '    $a = [int][IO.File]::GetAttributes($x)',
  '    $n = $a -band (-bnot 7)',
  '    if ($n -ne $a) { [IO.File]::SetAttributes($x, [IO.FileAttributes]$n) }',
  '  } catch {}',
  '}',
  'Clear-Attr $p',
  'if ([IO.Directory]::Exists($p)) {',
  '  $stack = New-Object System.Collections.Stack',
  '  $stack.Push($p)',
  '  $count = 0',
  '  while ($stack.Count -gt 0 -and $count -lt 50000) {',
  '    $d = [string]$stack.Pop()',
  '    try { $entries = [IO.Directory]::EnumerateFileSystemEntries($d) } catch { continue }',
  '    foreach ($e in $entries) {',
  '      $count++',
  '      if ($count -gt 50000) { break }',
  '      Clear-Attr $e',
  '      try { if (([int][IO.File]::GetAttributes($e)) -band 16) { $stack.Push($e) } } catch {}',
  '    }',
  '  }',
  '}',
  "'OK'"
].join('\n');

async function clearAttributes(target) {
  const r = await runPS(CLEAR_ATTR_PS, 120000, { FDT_LP: longPath(target) });
  return !r.timedOut;
}

const PS_REMOVE = [
  '$p = $env:FDT_LP',
  'for ($i = 0; $i -lt 3; $i++) {',
  '  try {',
  '    if ([IO.Directory]::Exists($p)) { [IO.Directory]::Delete($p, $true) }',
  '    elseif ([IO.File]::Exists($p)) { [IO.File]::SetAttributes($p, [IO.FileAttributes]::Normal); [IO.File]::Delete($p) }',
  '    else { break }',
  '  } catch { Start-Sleep -Milliseconds 300 }',
  '}',
  'if ([IO.Directory]::Exists($p) -or [IO.File]::Exists($p)) { "FAIL" } else { "OK" }'
].join('\n');

async function psRemove(target) {
  const r = await runPS(PS_REMOVE, 120000, { FDT_LP: longPath(target) });
  return String(r.stdout || '').indexOf('OK') >= 0;
}

async function stopProcesses(pids) {
  const list = [];
  pids.map(Number).forEach(function (n) {
    if (Number.isInteger(n) && n > 4 && n !== process.pid && list.indexOf(n) < 0) list.push(n);
  });
  if (!list.length) return [];
  await runPS(['Stop-Process -Id ' + list.join(',') + ' -Force -ErrorAction SilentlyContinue'], 30000);
  await waitGone(list, 4000);
  return list.filter(function (pid) { return !alive(pid); });
}

const LOCKER_PS = [
  '$p = $env:FDT_P',
  '$pids = @()',
  'try { $pids = @([RmLock]::GetLockers([string[]]@($p))) } catch {}',
  '$out = @()',
  'foreach ($pid2 in $pids) {',
  '  if ($pid2 -le 4) { continue }',
  '  $pr = Get-Process -Id $pid2 -ErrorAction SilentlyContinue',
  '  if (-not $pr) { continue }',
  '  $mem = 0',
  '  try { $mem = [math]::Round($pr.WorkingSet64 / 1MB, 1) } catch {}',
  '  $exe = ""',
  '  try { $exe = $pr.Path } catch {}',
  '  $out += [PSCustomObject]@{ pid = $pid2; name = $pr.ProcessName; mem = $mem; path = $exe }',
  '}',
  '$out | ConvertTo-Json -Compress -Depth 3'
].join('\n');

async function findLockers(filePath) {
  const p = stripLong(String(filePath || ''));
  if (!p || p.length >= 260) return [];
  const r = await runPS([rmPrelude(), '', LOCKER_PS], 30000, { FDT_P: p });
  try {
    return asArray(JSON.parse(String(r.stdout || '').trim() || '[]')).map(function (x) {
      return { pid: Number(x.pid), name: String(x.name || ''), mem: Number(x.mem) || 0, path: String(x.path || '') };
    }).filter(function (x) { return x.pid > 4; });
  } catch (e) { return []; }
}

function procLabel(list) {
  return list.map(function (p) { return p.name + '（PID ' + p.pid + '）'; }).join('、');
}

async function forceDelete(target, opts) {
  const steps = [];
  const t0 = Date.now();
  const closed = [];
  function finish(extra) {
    const out = { ok: true, steps: steps, closed: closed.length, elapsed: Date.now() - t0 };
    if (extra) Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    return out;
  }

  const guard = checkTarget(target);
  if (guard) return { ok: false, steps: steps, error: guard, code: 'REFUSED', canElevate: false, elapsed: 0 };
  if (!exists(target)) { steps.push('目标已不存在'); return finish(); }

  // 1) 结束用户勾选的进程
  if (Array.isArray(opts.pids) && opts.pids.length) {
    const done = await stopProcesses(opts.pids);
    done.forEach(function (p) { closed.push(p); });
    if (done.length) {
      steps.push('已结束 ' + done.length + ' 个占用进程');
      await sleep(250);
    }
  }

  // 2) 快速通道：大多数文件在这里就删掉了
  let last = await removeOnce(target);
  if (last.ok) { steps.push('直接删除成功'); return finish(); }

  // 3) 按真实占用者结束进程后重试
  for (let round = 0; round < 3 && !last.ok; round++) {
    const lockers = await findLockers(last.blocked || target);
    const killable = lockers.filter(function (p) { return !isCritical(p.name) && p.pid !== process.pid; });
    if (!killable.length) break;
    const done = await stopProcesses(killable.map(function (p) { return p.pid; }));
    done.forEach(function (p) { closed.push(p); });
    steps.push('结束占用进程：' + procLabel(killable));
    await sleep(400);
    last = await removeOnce(target);
    if (last.ok) { steps.push('删除成功'); return finish(); }
  }

  // 4) 清属性 + 夺取所有权 + 授权
  const isDir = !!(statOf(target) && statOf(target).isDirectory());
  if (await clearAttributes(target)) steps.push('已清除只读/隐藏/系统属性');
  const lp = longPath(target);
  const own = isDir
    ? await runCmd('takeown.exe', ['/f', lp, '/r', '/d', 'y'], 180000)
    : await runCmd('takeown.exe', ['/f', lp], 60000);
  if (!own.err) steps.push('已夺取所有权');
  const acl = await runCmd('icacls.exe', [lp, '/grant', '*S-1-1-0:(OI)(CI)F', '/t', '/c', '/q'], 180000);
  if (!acl.err) steps.push('已授予完全控制权限');

  last = await removeOnce(target);
  if (last.ok) { steps.push('删除成功'); return finish(); }

  // 5) 系统接口删除（长路径可靠）
  if (await psRemove(target)) { steps.push('删除成功'); return finish(); }
  steps.push('系统接口删除失败');

  // 6) 重命名绕过「待删除」锁定，并校验残留
  const tmp = target + '.fdtmp_' + Date.now();
  let renamed = false;
  try {
    await fsp.rename(longPath(target), longPath(tmp));
    renamed = true;
    steps.push('已重命名以绕过锁定');
  } catch (e) {}
  if (renamed) {
    await removeOnce(tmp);
    if (!exists(tmp)) { steps.push('删除成功'); return finish(); }
    if (!exists(target)) {
      try { await fsp.rename(longPath(tmp), longPath(target)); steps.push('删除失败，已还原原文件名'); } catch (e) {}
    }
  }

  // 7) rd / del 兜底
  const nowDir = !!(statOf(target) && statOf(target).isDirectory());
  if (nowDir) {
    await runCmd('cmd.exe', ['/c', 'rd', '/s', '/q', target], 120000);
  } else {
    await runCmd('cmd.exe', ['/c', 'del', '/f', '/q', '/a', target], 60000);
  }
  if (!exists(target)) { steps.push('删除成功'); return finish(); }

  // 8) 目录：robocopy 清空后 rd（超深 / 超长目录）
  if (nowDir) {
    const empty = path.join(os.tmpdir(), 'fdt-empty');
    try { await fsp.mkdir(empty, { recursive: true }); } catch (e) {}
    const rc = await runCmd('robocopy.exe', [empty, target, '/MIR', '/R:0', '/W:0', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], 300000);
    if (rc.code < 8) {
      await runCmd('cmd.exe', ['/c', 'rd', '/s', '/q', target], 120000);
      if (!exists(target)) { steps.push('已清空并删除'); return finish(); }
    }
  }

  // 9) 失败：报告阻塞者与建议
  const leftovers = exists(target) ? await findLockers(target) : [];
  const blocking = [];
  leftovers.forEach(function (p) {
    if (isCritical(p.name) && blocking.indexOf(p.name) < 0) blocking.push(p.name);
  });
  let error = '所有删除方式均失败';
  if (blocking.length) error += '：目标被系统进程占用（' + blocking.join('、') + '）';
  else if (last.code === 'EPERM' || last.code === 'EACCES') error += '：权限不足';
  else if (last.code === 'EBUSY') error += '：文件仍被占用';
  return {
    ok: false, steps: steps, closed: closed.length, elapsed: Date.now() - t0, error: error,
    code: last.code, blockedBy: last.blocked,
    canElevate: !ADMIN, leftover: exists(tmp) ? tmp : undefined,
  };
}

// ---------------- 管理员提权重试 ----------------
function quoteWinArg(a) {
  if (!/[ \t"]/.test(a) && !/\\$/.test(a)) return a;
  var s = a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return '"' + s + '"';
}

const ELEV_PS = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  Start-Process -FilePath $env:FDT_NODE -ArgumentList $env:FDT_ARGS -Verb RunAs -WindowStyle Hidden -Wait',
  '  "OK"',
  '} catch {',
  '  "FAIL|" + $_.Exception.Message',
  '}'
].join('\n');

async function elevatedDelete(target, pids) {
  const resultFile = path.join(os.tmpdir(), 'fdt-elev-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.json');
  const args = ['--delete', target, '--result', resultFile];
  if (Array.isArray(pids) && pids.length) args.push('--pids', pids.join(','));
  const line = args.map(quoteWinArg).join(' ');
  const r = await runPS([ELEV_PS], 300000, { FDT_NODE: process.execPath, FDT_ARGS: line });
  let data = null;
  try { data = JSON.parse(await fsp.readFile(resultFile, 'utf8')); } catch (e) {}
  try { await fsp.rm(resultFile, { force: true }); } catch (e) {}
  if (data) return Object.assign({}, data, { elevated: true });
  const out = String(r.stdout || '').trim();
  const m = out.match(/FAIL\|([\s\S]*)/);
  if (m) return { ok: false, steps: [], error: '管理员授权失败：' + m[1].trim().slice(0, 160), canElevate: false };
  if (r.timedOut) return { ok: false, steps: [], error: '等待管理员确认超时', canElevate: false };
  return { ok: false, steps: [], error: '管理员模式未返回结果（可能已取消授权）', canElevate: false };
}

// ---------------- 文件选择对话框 ----------------
const BROWSE_FILE_PS = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
  "$dlg.Title = '选择要强制删除的文件'",
  "$dlg.Filter = '所有文件 (*.*)|*.*'",
  '$dlg.CheckFileExists = $false',
  'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $dlg.FileName } else { "" }'
].join('\n');

const BROWSE_DIR_PS = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
  "$dlg.Description = '选择要强制删除的文件夹'",
  '$dlg.ShowNewFolderButton = $false',
  'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $dlg.SelectedPath } else { "" }'
].join('\n');

async function browseDialog(kind) {
  const r = await runPS([kind === 'dir' ? BROWSE_DIR_PS : BROWSE_FILE_PS], 600000);
  const lines = String(r.stdout || '').trim().split(/\r?\n/);
  return (lines[lines.length - 1] || '').trim();
}

// ---------------- HTTP ----------------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { resolve(null); }
    });
    req.on('error', reject);
  });
}

// ---------------- 本机来源校验 ----------------
// 服务没有登录鉴权，所以必须在 HTTP 层挡住两类攻击：
//   1) DNS rebinding：只接受 Host 为 127.0.0.1 / localhost 的请求
//   2) 任意网页的 CSRF：只要能向本机端口发同源请求，就能借 /api/delete 删文件，
//      因此只接受同源请求（Origin / Sec-Fetch-Site 校验）
function hostAllowed(req) {
  const host = String(req.headers.host || '').toLowerCase();
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
}

function allowedOrigin(origin) {
  return origin === 'http://' + HOST + ':' + PORT || origin === 'http://localhost:' + PORT;
}

function sameSite(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (origin && !allowedOrigin(origin)) return false;
  return true;
}

function isJson(req) {
  return String(req.headers['content-type'] || '').toLowerCase().indexOf('application/json') === 0;
}

let deleting = false;

async function handle(req, res) {
  const url = new URL(req.url, 'http://' + HOST);
  const p = url.pathname;

  if (!hostAllowed(req)) return json(res, 403, { error: 'Host 不被允许' });
  if (p.indexOf('/api/') === 0 && !sameSite(req)) return json(res, 403, { error: '请求来源不被允许' });

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    try {
      const html = await fsp.readFile(path.join(APP_ROOT, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('界面文件缺失：' + e.message);
    }
    return;
  }

  if (req.method === 'GET' && p === '/api/health') {
    return json(res, 200, { ok: true, app: 'force-delete', version: VERSION, build: BUILD, admin: ADMIN, port: PORT });
  }

  if (req.method === 'POST' && p === '/api/shutdown') {
    if (deleting) return json(res, 409, { ok: false, error: '删除进行中，暂不退出' });
    json(res, 200, { ok: true });
    setTimeout(function () { process.exit(0); }, 150);
    return;
  }

  if (req.method === 'GET' && p === '/api/browse') {
    const target = await browseDialog(url.searchParams.get('type') === 'dir' ? 'dir' : 'file');
    return json(res, 200, { path: target || '' });
  }

  if (req.method === 'POST' && p === '/api/scan') {
    if (!isJson(req)) return json(res, 415, { error: 'Content-Type 必须是 application/json' });
    const body = await readBody(req);
    if (body === null) return json(res, 400, { error: '请求格式错误' });
    const target = sanitizeTarget(body.path);
    const guard = checkTarget(target);
    if (guard) return json(res, 400, { error: guard });
    if (!exists(target)) return json(res, 404, { error: '文件不存在或已被删除' });
    const st = statOf(target);
    try {
      const raw = await scanTarget(target);
      return json(res, 200, describeScan(raw, target, st));
    } catch (e) {
      return json(res, 500, { error: '扫描失败：' + (e.message || e) });
    }
  }

  if (req.method === 'POST' && p === '/api/delete') {
    if (!isJson(req)) return json(res, 415, { error: 'Content-Type 必须是 application/json' });
    const body = await readBody(req);
    if (body === null) return json(res, 400, { error: '请求格式错误' });
    const target = sanitizeTarget(body.path);
    const guard = checkTarget(target);
    if (guard) return json(res, 400, { ok: false, steps: [], error: guard });
    if (deleting) return json(res, 409, { ok: false, steps: [], error: '已有删除任务正在执行' });
    deleting = true;
    try {
      let pids = [];
      if (Array.isArray(body.pids)) {
        pids = body.pids.map(Number).filter(function (n) { return Number.isInteger(n) && n > 4; });
      }
      let result;
      if (body.elevate && !ADMIN) result = await elevatedDelete(target, pids);
      else result = await forceDelete(target, { pids: pids });
      if (!result.ok && body.elevate) result.canElevate = false;
      return json(res, result.ok ? 200 : 500, result);
    } catch (e) {
      return json(res, 500, { ok: false, steps: [], error: '内部错误：' + (e.message || e) });
    } finally {
      deleting = false;
    }
  }

  json(res, 404, { error: 'not found' });
}

const server = http.createServer(function (req, res) {
  handle(req, res).catch(function (e) {
    try { json(res, 500, { error: '内部错误：' + (e.message || e) }); } catch (e2) {}
  });
});

let ADMIN = false;

const ADMIN_PS = '(New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)';

async function main() {
  const probe = await runPS([ADMIN_PS], 20000);
  ADMIN = String(probe.stdout || '').trim().toLowerCase() === 'true';
  server.listen(PORT, HOST, function () {
    console.log('Force Delete Tool v' + VERSION + ' at http://' + HOST + ':' + PORT + (ADMIN ? ' (admin)' : ''));
  });
}

// ---------------- 提权子进程模式 ----------------
async function deleteCli() {
  const args = process.argv.slice(2);
  function get(flag) {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  }
  const target = sanitizeTarget(get('--delete') || '');
  const resultFile = get('--result');
  const pids = String(get('--pids') || '').split(',').map(Number).filter(function (n) {
    return Number.isInteger(n) && n > 4;
  });
  let result;
  try {
    ADMIN = true;
    result = await forceDelete(target, { pids: pids });
    result.canElevate = false;
  } catch (e) {
    result = { ok: false, steps: [], error: '内部错误：' + (e.message || e) };
  }
  if (resultFile) {
    try { await fsp.writeFile(resultFile, JSON.stringify(result), 'utf8'); } catch (e) {}
  }
  process.exit(result.ok ? 0 : 2);
}

if (process.argv.indexOf('--delete') >= 0) {
  await deleteCli();
} else {
  await main();
}
