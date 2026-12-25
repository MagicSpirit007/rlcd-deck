using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;

[assembly: AssemblyTitle("RLCD Deck")]
[assembly: AssemblyProduct("RLCD Deck")]
[assembly: AssemblyDescription("RLCD Deck 桌面控制台")]

internal static class RlcdDeckLauncher
{
    // Same class and command IDs as windows-lifecycle.ts. No URL, access token
    // or device data crosses this window-message boundary.
    private const int Open = 1001, Restart = 1004, WmCommand = 0x0111;

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindow(string className, string title);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool PostMessage(IntPtr window, int message, IntPtr command, IntPtr data);

    [STAThread]
    private static int Main(string[] args)
    {
        bool silent = Array.IndexOf(args, "--tray") >= 0;
        bool restart = Array.IndexOf(args, "--restart") >= 0;
        try
        {
            IntPtr window = FindWindow("RlcdDeckMain_v1", "rlcd-deck-lifecycle");
            if (window != IntPtr.Zero)
            {
                if ((restart || !silent) && !PostMessage(window, WmCommand, new IntPtr(restart ? Restart : Open), IntPtr.Zero))
                    throw new InvalidOperationException("无法联系正在运行的 RLCD Deck。");
                return 0;
            }

            string node;
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("NodePath"))
            using (var reader = new StreamReader(stream)) node = reader.ReadToEnd().Trim();
            if (!File.Exists(node))
                node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe");
            if (!File.Exists(node))
                throw new FileNotFoundException("找不到 Node.js，请安装后在 companion 目录重新构建。");

            var dist = new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory);
            string entry = Path.Combine(dist.FullName, "index.js");
            if (!File.Exists(entry))
                throw new FileNotFoundException("未找到 dist\\index.js，请在 companion 目录运行 npm run build。");

            var start = new ProcessStartInfo {
                FileName = node,
                Arguments = "\"" + entry + "\" --tray" + (silent || restart ? "" : " --open"),
                WorkingDirectory = dist.Parent.FullName,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using (var child = Process.Start(start))
            {
                if (child.WaitForExit(2500) && child.ExitCode != 0)
                    throw new InvalidOperationException("启动失败，请检查本地端口和 Node.js 依赖。");
            }
            return 0;
        }
        catch (Exception e)
        {
            if (!silent) MessageBox.Show(e.Message, "RLCD Deck", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
