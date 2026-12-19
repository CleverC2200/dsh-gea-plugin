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

        enum Phase { Applying, PendingReboot, Verifying }

        sealed class RestartState {
            public string Boot;
            public Phase Phase;
            public int Result;
        }

        RestartState State() {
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
            return new RestartState { Boot = parts[1], Result = code,
                Phase = parts[2] == "applying" ? Phase.Applying : parts[2] == "verifying" ? Phase.Verifying : Phase.PendingReboot };
        }

        string Boot() {
            string value = boot();
            if (String.IsNullOrEmpty(value) || value.IndexOf('|') >= 0) throw new InvalidOperationException("GEA_BOOT_IDENTITY_UNCONFIRMED");
            return value;
        }

        void Save(RestartState state) {
            string phase = state.Phase == Phase.Applying ? "applying" : state.Phase == Phase.Verifying ? "verifying" : "installed-pending-reboot";
            string value = String.Join("|", "1", state.Boot, phase, state.Result.ToString(CultureInfo.InvariantCulture));
            write(value);
            if (read() != value) throw new InvalidOperationException("GEA_REBOOT_STATE_UNCONFIRMED");
        }

        public void Arm() {
            if (State() == null) Save(new RestartState { Boot = Boot(), Phase = Phase.Applying });
        }

        public void Installed(int code) {
            if (code != 0 && code != 3010 && code != 1641) throw new ArgumentOutOfRangeException("code");
            var state = State();
            if (state == null) throw new InvalidOperationException("GEA_REBOOT_NOT_ARMED");
            if (code == 0 && state.Phase == Phase.PendingReboot) return;
            state.Phase = code == 0 ? Phase.Verifying : Phase.PendingReboot;
            state.Result = code;
            Save(state);
        }

        public int BeforeVerify(Func<bool> installed = null) {
            var state = State();
            if (state == null) return 0;
            string current = Boot();
            if (state.Phase == Phase.Applying && current != state.Boot) {
                if (installed == null || !installed()) return 1618;
                state.Phase = Phase.Verifying;
                Save(state);
            }
            if (state.Phase == Phase.PendingReboot) {
                if (current == state.Boot) return state.Result;
                state.Phase = Phase.Verifying;
                Save(state);
            }
            return 0;
        }
    }
}
