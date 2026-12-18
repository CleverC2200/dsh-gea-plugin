using System;
using System.Globalization;

namespace GeaUpdate {
    public sealed class RebootContinuation {
        readonly Func<string> read;
        readonly Action<string> write;
        readonly Func<string> boot;

        public RebootContinuation(Func<string> read, Action<string> write, Func<string> boot) {
            this.read = read;
            this.write = write;
            this.boot = boot;
        }

        string[] State() {
            string value = read();
            if (value == null) return null;
            var parts = value.Split('|');
            int code;
            if (parts.Length != 4 || parts[0] != "1" || String.IsNullOrEmpty(parts[1]) ||
                !Int32.TryParse(parts[3], NumberStyles.None, CultureInfo.InvariantCulture, out code) ||
                (parts[2] != "applying" && parts[2] != "installed-pending-reboot" && parts[2] != "verifying"))
                throw new InvalidOperationException("GEA_REBOOT_STATE_INVALID");
            if (parts[2] == "installed-pending-reboot" && code != 3010 && code != 1641)
                throw new InvalidOperationException("GEA_REBOOT_RESULT_INVALID");
            return parts;
        }

        string Boot() {
            string value = boot();
            if (String.IsNullOrEmpty(value) || value.IndexOf('|') >= 0) throw new InvalidOperationException("GEA_BOOT_IDENTITY_UNCONFIRMED");
            return value;
        }

        void Save(string[] state) {
            string value = String.Join("|", state);
            write(value);
            if (read() != value) throw new InvalidOperationException("GEA_REBOOT_STATE_UNCONFIRMED");
        }

        public void Arm() {
            if (State() == null) Save(new[] { "1", Boot(), "applying", "0" });
        }

        public void Installed(int code) {
            if (code != 0 && code != 3010 && code != 1641) throw new ArgumentOutOfRangeException("code");
            var state = State();
            if (state == null) throw new InvalidOperationException("GEA_REBOOT_NOT_ARMED");
            if (code == 0 && state[2] == "installed-pending-reboot") return;
            state[2] = code == 0 ? "verifying" : "installed-pending-reboot";
            state[3] = code.ToString(CultureInfo.InvariantCulture);
            Save(state);
        }

        public int BeforeVerify(Func<bool> installed = null) {
            var state = State();
            if (state == null) return 0;
            string current = Boot();
            if (state[2] == "applying" && current != state[1]) {
                if (installed == null || !installed()) return 1618;
                state[2] = "verifying";
                Save(state);
            }
            if (state[2] == "installed-pending-reboot") {
                if (current == state[1]) return Int32.Parse(state[3], CultureInfo.InvariantCulture);
                state[2] = "verifying";
                Save(state);
            }
            return 0;
        }
    }
}
