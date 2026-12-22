using System;
using System.Windows.Forms;
using System.Drawing;

namespace GeaUpdate {
    static partial class Launcher {
        [STAThread]
        static int Main(string[] args) {
            if (Environment.MachineName != "GEA-VM" || Environment.UserName != "GeaSetup" ||
                !String.Equals(media.TrimEnd('\\'), @"C:\Program Files\GEA Study", StringComparison.OrdinalIgnoreCase)) return 5;
            int status;
            try { status = Run(args.Length == 0 ? "open" : args[0]); }
            catch { status = 1618; }
            if (args.Length != 0) return status;
            bool temporary = status == 0 && System.IO.File.Exists(target) && System.IO.File.ReadAllText(state) == "old";
            if (status == 0 && !temporary) return 0;
            string message = temporary ? "914 is not ready. Using 913 temporarily." :
                status == 12029 ? "Update service unavailable. Reconnect and retry." :
                status == 13 ? "Update verification failed. Nothing was launched." :
                status == 1603 ? "914 could not start. Repair or retry the update." :
                status == 1625 ? "Installation blocked by system policy." :
                "Update incomplete. Check the connection and retry.";
            using (var form = new Form { Text = "GEA update required · 914", ClientSize = new Size(480, 126), StartPosition = FormStartPosition.CenterScreen })
            using (var timer = new Timer { Interval = 5000 }) {
                var text = new Label { Text = message, AutoSize = true, Location = new Point(18, 22) };
                var retry = new Button { Text = "Retry update", Size = new Size(138, 30), Location = new Point(320, 74), Enabled = !temporary };
                form.Controls.Add(text);
                form.Controls.Add(retry);
                retry.Click += delegate { form.DialogResult = DialogResult.Retry; form.Close(); };
                timer.Tick += delegate { form.Close(); };
                form.Shown += delegate { Event(temporary ? "temporary-notice" : "blocked-notice"); timer.Start(); };
                if (form.ShowDialog() == DialogResult.Retry) {
                    try { return Run("open"); } catch { return 1618; }
                }
            }
            return status;
        }
    }
}
