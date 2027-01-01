using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyProduct("Flowdown")]
[assembly: System.Reflection.AssemblyTitle("Flowdown")]
[assembly: System.Reflection.AssemblyVersion("1.32.0.0")]
class ReleaseLauncher {
    [STAThread]
    static int Main() {
        bool created;
        using (var mutex = new Mutex(true, @"Local\AkisIndir_Eren_v1", out created)) {
            if (!created) {
                MessageBox.Show("Flowdown is already running. / Flowdown zaten açık.", "Flowdown");
                return 0;
            }
            string root = AppDomain.CurrentDomain.BaseDirectory;
            try {
                var info = new ProcessStartInfo(Path.Combine(root, "runtime", "pythonw.exe"),
                    "-B \"" + Path.Combine(root, "app", "main.py") + "\"");
                info.WorkingDirectory = root;
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                using (var process = Process.Start(info)) {
                    process.WaitForExit();
                    if (process.ExitCode != 0) MessageBox.Show("Startup failed. / Başlatılamadı. Bakim/HataKontrol.cmd", "Flowdown");
                    return process.ExitCode;
                }
            } catch (Exception e) {
                MessageBox.Show(e.Message, "Flowdown");
                return 1;
            } finally { mutex.ReleaseMutex(); }
        }
    }
}
