using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ForceDeleteApp
{
    static class Program
    {
        const string Address = "http://127.0.0.1:11437";
        static string pendingPath = null;

        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [STAThread]
        static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            // 支持把文件 / 文件夹直接拖到 exe 图标上，或通过“发送到”打开
            if (args != null && args.Length > 0)
            {
                string first = args[0];
                try
                {
                    if (File.Exists(first) || Directory.Exists(first))
                        pendingPath = Path.GetFullPath(first);
                }
                catch { }
            }

            string root = AppDomain.CurrentDomain.BaseDirectory;
            Form form = new Form();
            form.Text = "强制删除工具";
            form.Size = new System.Drawing.Size(940, 800);
            form.MinimumSize = new System.Drawing.Size(640, 540);
            form.StartPosition = FormStartPosition.CenterScreen;
            form.BackColor = System.Drawing.Color.FromArgb(244, 245, 247);
            form.AllowDrop = true;
            form.AutoScaleMode = AutoScaleMode.Dpi;

            string iconPath = Path.Combine(root, "app-light.ico");
            if (File.Exists(iconPath))
            {
                try { form.Icon = new System.Drawing.Icon(iconPath); } catch { }
            }

            WebView2 webView = new WebView2();
            webView.Dock = DockStyle.Fill;
            form.Controls.Add(webView);

            // 页面内 HTML5 拖拽由 WebView2 自己处理（能拿到真实路径），
            // 窗口级拖拽作为兜底
            form.DragEnter += delegate(object s, DragEventArgs e)
            {
                if (e.Data.GetDataPresent(DataFormats.FileDrop))
                    e.Effect = DragDropEffects.Copy;
            };
            form.DragDrop += delegate(object s, DragEventArgs e)
            {
                string[] files = e.Data.GetData(DataFormats.FileDrop) as string[];
                if (files != null && files.Length > 0 && webView.CoreWebView2 != null)
                    SendPath(webView, files[0]);
            };

            form.Shown += async (s, e) =>
            {
                if (!WaitForService())
                {
                    MessageBox.Show(
                        "本地服务没有启动成功。\n请关闭本窗口后重新运行「启动强制删除工具.cmd」，\n或查看 server.log 了解原因。",
                        "强制删除工具", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    form.Close();
                    return;
                }

                string userData = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "ForceDeleteApp", "WebView2");

                try
                {
                    CoreWebView2Environment env =
                        await CoreWebView2Environment.CreateAsync(null, userData, null);
                    await webView.EnsureCoreWebView2Async(env);
                }
                catch (Exception ex)
                {
                    MessageBox.Show("WebView2 初始化失败：\n" + ex.GetBaseException().Message,
                        "强制删除工具", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    form.Close();
                    return;
                }

                CoreWebView2Settings cfg = webView.CoreWebView2.Settings;
                cfg.IsStatusBarEnabled = false;
                cfg.AreDefaultContextMenusEnabled = true;

                // 拖拽：Chromium 不向页面暴露 File.path，页面把 File 对象发过来，
                // 由宿主换成真实路径再回传（文件、文件夹都适用）
                webView.CoreWebView2.WebMessageReceived += delegate(object ws, CoreWebView2WebMessageReceivedEventArgs we)
                {
                    try
                    {
                        if (we.AdditionalObjects == null || we.AdditionalObjects.Count == 0) return;
                        CoreWebView2File file = we.AdditionalObjects[0] as CoreWebView2File;
                        if (file != null && !string.IsNullOrEmpty(file.Path))
                            SendPath(webView, file.Path);
                    }
                    catch { }
                };

                webView.CoreWebView2.NavigationCompleted += delegate
                {
                    if (pendingPath != null)
                    {
                        SendPath(webView, pendingPath);
                        pendingPath = null;
                    }
                };
                webView.CoreWebView2.Navigate(Address);
            };

            // 关闭窗口时同步通知本地服务退出，避免残留后台 node 进程长期占用端口
            form.FormClosing += delegate
            {
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(Address + "/api/shutdown");
                    req.Method = "POST";
                    req.ContentLength = 0;
                    req.Timeout = 1500;
                    req.ReadWriteTimeout = 1500;
                    using (WebResponse resp = req.GetResponse()) { }
                }
                catch { }
            };

            Application.Run(form);
        }

        // 路径用 URI 编码后交给页面，避免反斜杠 / 引号 / 换行破坏注入的脚本
        static void SendPath(WebView2 webView, string path)
        {
            try
            {
                string encoded = Uri.EscapeDataString(path);
                string js = "window.dispatchEvent(new CustomEvent('sysdrop',{detail:decodeURIComponent('"
                    + encoded + "')}));";
                webView.CoreWebView2.ExecuteScriptAsync(js);
            }
            catch { }
        }

        static bool WaitForService()
        {
            for (int i = 0; i < 50; i++)
            {
                try
                {
                    using (TcpClient c = new TcpClient())
                    {
                        c.Connect("127.0.0.1", 11437);
                        return true;
                    }
                }
                catch { System.Threading.Thread.Sleep(200); }
            }
            return false;
        }
    }
}
