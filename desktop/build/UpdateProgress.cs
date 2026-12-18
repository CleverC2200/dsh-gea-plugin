using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace GeaUpdate {
    sealed class UpdateProgress : IDisposable {
        internal enum Stage { Pending, Failed, Reboot, Preparing, Waiting, Checking, Installing, Copying, Finishing, Verifying, Shortcuts, Opening, Previous }
        internal volatile Stage Current;
        internal volatile bool Migrating;
        internal volatile bool Repairing;
        internal volatile int Verified;
        internal volatile int Total;
        readonly bool resume;
        readonly string sourceDigest;
        internal Action<int, int> VerifiedFiles { get { return (count, total) => { Current = Stage.Verifying; Verified = count; Total = total; }; } }
        readonly bool chinese = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
        readonly Stopwatch clock = Stopwatch.StartNew();
        readonly Thread ui;
        readonly string log = Path.Combine(Path.GetTempPath(), "Synear-GEA-" + Payload.Version + ".log");
        volatile bool done;
        volatile int copies;
        long offset;
        long oldLength;
        DateTime oldTime;
        Encoding encoding;
        string remainder = "";

        internal UpdateProgress(bool recovering, string digest) {
            resume = recovering;
            sourceDigest = digest;
            ui = new Thread(Show) { IsBackground = true };
            ui.SetApartmentState(ApartmentState.STA);
            ui.Start();
        }

        internal void BeginInstall() {
            Current = Stage.Checking;
            copies = 0;
            offset = 0;
            remainder = "";
            oldLength = -1;
            try {
                var previous = new FileInfo(log);
                if (previous.Exists) {
                    oldTime = previous.LastWriteTimeUtc;
                    oldLength = previous.Length;
                }
            } catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        internal void ReadInstaller() {
            try {
                var file = new FileInfo(log);
                if (!file.Exists || file.Length < 2 || (offset == 0 && file.Length == oldLength && file.LastWriteTimeUtc == oldTime)) return;
                using (var stream = new FileStream(log, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
                    if (stream.Length < offset) {
                        offset = 0;
                        copies = 0;
                        remainder = "";
                    }
                    if (offset == 0) {
                        encoding = stream.ReadByte() == 255 && stream.ReadByte() == 254 ? Encoding.Unicode : Encoding.UTF8;
                        Current = Stage.Installing;
                    }
                    stream.Position = offset;
                    long length = Math.Min(stream.Length - offset, 1048576);
                    if (length < 2) return;
                    byte[] buffer = new byte[length];
                    int n = stream.Read(buffer, 0, buffer.Length);
                    if (encoding == Encoding.Unicode) n -= n % 2;
                    offset += n;
                    string[] lines = (remainder + encoding.GetString(buffer, 0, n)).Split('\n');
                    remainder = lines[lines.Length - 1];
                    if (remainder.Length > 8192) remainder = "";
                    for (int i = 0; i + 1 < lines.Length; ++i) {
                        if (lines[i].Contains("Executing op: FileCopy(")) {
                            ++copies;
                            Current = Stage.Copying;
                        } else if (lines[i].Contains("Executing op: ProductRegister(") || lines[i].Contains("Executing op: End(")) {
                            Current = Stage.Finishing;
                        }
                    }
                }
            } catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        string T(string zh, string en) { return chinese ? zh : en; }

        string Heading(Stage stage) {
            switch (stage) {
                case Stage.Pending: return T("安装状态尚未确认，请保留安装包", "Installation status is unconfirmed. Keep the installer");
                case Stage.Failed: return T("更新未完成，请保留安装包", "Update incomplete. Keep the installer");
                case Stage.Reboot: return T("请保存工作后重启 Windows", "Save your work and restart Windows");
                case Stage.Waiting: return T("等待 Windows 安装服务", "Waiting for Windows Installer");
                case Stage.Verifying: return T("正在校验应用文件", "Verifying application files");
                case Stage.Checking: if (Repairing) return T("正在修复不完整的更新", "Repairing an incomplete update");
                    return T("正在准备安装文件", "Preparing installation files");
                case Stage.Installing: return T("正在安装更新", "Installing the update");
                case Stage.Copying: return T("正在复制应用文件", "Copying application files");
                case Stage.Finishing: return T("正在完成安装", "Finalizing installation");
                case Stage.Shortcuts: return T("正在更新快捷方式", "Updating shortcuts");
                case Stage.Opening: return T("正在打开新版 GEA", "Opening the new version");
                case Stage.Previous: return T("更新未完成，正在打开原版本", "Opening the previous version");
                default: return T("正在检查安装状态", "Checking installation status");
            }
        }

        static Label Line(Form form, int x, int y, int width, int height, Font font, Color color) {
            var label = new Label { Left=x, Top=y, Width=width, Height=height, Font=font, ForeColor=color,
                AutoEllipsis=true, UseMnemonic=false, TextAlign=ContentAlignment.MiddleLeft };
            form.Controls.Add(label);
            return label;
        }

        void Show() {
            try {
                Application.EnableVisualStyles();
                string family = T("Microsoft YaHei UI", "Segoe UI");
                using (var body = new Font(family, 14, FontStyle.Regular, GraphicsUnit.Pixel))
                using (var heading = new Font(family, 24, FontStyle.Bold, GraphicsUnit.Pixel))
                using (var brand = new Font(family, 16, FontStyle.Bold, GraphicsUnit.Pixel))
                using (var form = new Form())
                using (var timer = new System.Windows.Forms.Timer()) {
                    form.AutoScaleMode = AutoScaleMode.None;
                    form.ClientSize = new Size(500, 238);
                    form.StartPosition = FormStartPosition.CenterScreen;
                    form.FormBorderStyle = FormBorderStyle.FixedSingle;
                    form.ShowIcon = false;
                    form.MaximizeBox = false;
                    form.BackColor = Color.White;
                    var accent = Color.FromArgb(174, 17, 44);
                    var muted = Color.FromArgb(78, 85, 101);
                    string mode = resume ? T("恢复更新", "Resuming update") : T("应用更新", "Software update");
                    Line(form, 26, 17, 280, 26, brand, accent).Text = "Synear GEA   /   " + mode;
                    var elapsed = Line(form, 320, 17, 154, 26, body, muted);
                    elapsed.TextAlign = ContentAlignment.MiddleRight;
                    var title = Line(form, 26, 53, 450, 38, heading, Color.FromArgb(34, 37, 46));
                    var detail = Line(form, 26, 94, 450, 26, body, muted);
                    var rail = new Panel { Left=28, Top=134, Width=444, Height=6, BackColor=Color.FromArgb(240, 230, 233) };
                    var activity = new Panel { Width=96, Height=6, BackColor=accent };
                    rail.Controls.Add(activity);
                    form.Controls.Add(rail);
                    Line(form, 26, 153, 452, 26, body, muted).Text = T("完成后将自动打开，请勿重复启动 GEA。", "GEA will reopen automatically. No action is needed.");
                    var target = Line(form, 26, 186, 452, 31, body, muted);
                    form.FormClosing += delegate(object sender, FormClosingEventArgs e) {
                        if (!done && e.CloseReason == CloseReason.UserClosing) {
                            e.Cancel = true;
                            form.WindowState = FormWindowState.Minimized;
                        }
                    };
                    Action refresh = delegate {
                        if (done) { form.Close(); return; }
                        if (Current == Stage.Checking || Current == Stage.Installing || Current == Stage.Copying || Current == Stage.Finishing) ReadInstaller();
                        Stage stage = Current;
                        string name = Heading(stage);
                        form.Text = "Synear GEA  -  " + mode + "  -  " + name;
                        title.Text = name;
                        elapsed.Text = T("已用时 ", "Elapsed ") + clock.Elapsed.ToString(@"hh\:mm\:ss");
                        detail.Text = stage == Stage.Verifying ? T("已校验  ", "Verified  ") + Verified.ToString("N0") + " / " + Total.ToString("N0")
                            : stage == Stage.Copying ? T("已处理的文件操作  ", "File operations  ") + copies.ToString("N0")
                            : stage == Stage.Previous ? T("正在核对原版本。", "Checking the previous version.")
                            : stage == Stage.Opening ? T("正在启动工作台和后台服务", "Starting the workspace and background services")
                            : Repairing ? T("正在修复更新，完成后将再次校验。", "Repairing files before checking again.")
                            : Migrating ? T("正在为当前 Windows 用户安装", "Installing for the current Windows user")
                            : T("正在为此电脑更新 GEA", "Updating GEA on this computer");
                        target.Text = T("目标版本  ", "Version  ") + Payload.Version;
                        activity.Width = stage == Stage.Verifying ? rail.Width * Verified / Math.Max(1, Total) : 96;
                        activity.Left = stage == Stage.Verifying ? 0 : (int)(clock.ElapsedMilliseconds % 2400 * (rail.Width + activity.Width) / 2400) - activity.Width;
                    };
                    bool painted = false;
                    form.Paint += delegate {
                        if (painted) return;
                        painted = true;
                        using (var process = Process.GetCurrentProcess()) {
                            string value = "{\"kind\":\"painted\",\"pid\":" + process.Id +
                                ",\"startedUtc\":\"" + process.StartTime.ToUniversalTime().ToString("o") +
                                "\",\"utc\":\"" + DateTime.UtcNow.ToString("o") + "\",\"ticks\":" + Stopwatch.GetTimestamp() +
                                ",\"frequency\":" + Stopwatch.Frequency + ",\"version\":\"" + Payload.Version +
                                "\",\"sourceDigest\":\"" + sourceDigest + "\"}";
                            Recovery.Record("progress-frame " + value);
                        }
                    };
                    timer.Interval = 125;
                    timer.Tick += delegate { refresh(); };
                    if (done) return;
                    refresh();
                    timer.Start();
                    Application.Run(form);
                }
            } catch (Exception ex) { Recovery.Record("progress-error " + ex.GetType().Name); }
        }

        public void Dispose() {
            done = true;
            ui.Join(2000);
        }
    }
}
