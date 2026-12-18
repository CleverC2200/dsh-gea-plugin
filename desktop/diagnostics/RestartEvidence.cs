using System;
using System.Collections.Generic;
using System.Diagnostics.Eventing.Reader;
using System.Linq;
using System.Text.RegularExpressions;

namespace GeaDiagnostics {
    internal static class RestartEvidence {
        internal const int Days = 14;
        internal const string Filter = "EventID=12 or EventID=13 or EventID=19 or EventID=27 or EventID=41 or EventID=1001 or EventID=1074 or EventID=6005 or EventID=6006 or EventID=6008 or EventID=6009";
        internal static string Source(string provider, int id) {
            switch ((provider ?? "").ToLowerInvariant()) {
                case "user32": if (id == 1074) return "User32"; break;
                case "microsoft-windows-kernel-general": if (id == 12 || id == 13) return "Kernel-General"; break;
                case "microsoft-windows-kernel-boot": if (id == 27) return "Kernel-Boot"; break;
                case "microsoft-windows-kernel-power": if (id == 41) return "Kernel-Power"; break;
                case "eventlog": if (id == 6005 || id == 6006 || id == 6008 || id == 6009) return "EventLog"; break;
                case "microsoft-windows-wer-systemerrorreporting":
                case "bugcheck": if (id == 1001) return "BugCheck"; break;
                case "microsoft-windows-windowsupdateclient": if (id == 19) return "WindowsUpdateClient"; break;
            }
            return null;
        }

        internal static string ProcessImage(string input) {
            var match = Regex.Match(input ?? "", @"(?i)(?:^|[\\/"" ])([a-z0-9_.-]{1,80}\.exe|GEA Desktop\.exe|Synear GEA\.exe)(?=""|$| \()");
            return match.Success ? match.Groups[1].Value : null;
        }

        static string Number(string raw) {
            var match = Regex.Match(raw ?? "", @"(?i)^\s*(0x[a-f0-9]{1,8}|[0-9]{1,10})(?:\s|$)");
            return match.Success ? match.Groups[1].Value : null;
        }

        internal static object Project(string provider, int id, string[] values, DateTime utc, long? recordId) {
            string source = Source(provider, id);
            if (source == null) return null;
            string first = values.FirstOrDefault();
            string type = values.ElementAtOrDefault(4) ?? "";
            return new {
                timeUtc = utc.ToUniversalTime().ToString("o"), recordId, source, eventId = id,
                initiator = id == 1074 ? ProcessImage(first) : null,
                reasonCode = id == 1074 ? Number(values.ElementAtOrDefault(3)) : null,
                shutdownType = id != 1074 ? null : Regex.IsMatch(type, @"(?i)^(restart|reboot|重新启动|重启)$") ? "restart" :
                    Regex.IsMatch(type, @"(?i)^(power off|shutdown|shut down|关机|关闭电源)$") ? "shutdown" : "other",
                bugcheckCode = id == 41 || id == 1001 ? Number(first) : null,
                bootType = id == 27 ? Number(first) : null,
                updateKb = id == 19 ? Regex.Match(String.Join(" ", values), @"(?i)\bKB[0-9]{5,9}\b").Value : null
            };
        }

        internal static string ProtectionSource(string provider) {
            if (Regex.IsMatch(provider, @"(?i)360|qihoo|qihu|zhudongfangyu")) return "360";
            if (Regex.IsMatch(provider, @"(?i)tencent|qqpc|电脑管家")) return "Tencent";
            if (provider == "Microsoft-Windows-Windows Defender") return "Defender";
            if (provider == "Microsoft-Windows-CodeIntegrity") return "CodeIntegrity";
            if (provider == "Microsoft-Windows-AppLocker") return "AppLocker";
            if (provider == "MsiInstaller") return "MsiInstaller";
            if (provider == "Application Error" || provider == "Windows Error Reporting") return provider;
            return null;
        }

        internal static object Related(string provider, int id, string detail, DateTime utc, long? recordId) {
            string source = ProtectionSource(provider);
            if (source == null || !Regex.IsMatch(detail, @"(?i)synear[ -]gea|gea desktop|gea-installer-recovery|gea-recovery\.exe|[\\/]GEA(?:[\\/]|\.new-)|dsh-7za\.exe")) return null;
            return new {
                timeUtc = utc.ToUniversalTime().ToString("o"), recordId, source, eventId = id,
                targets = FailureDetails.Targets(detail),
                codes = Regex.Matches(detail, @"(?i)\b0x[0-9a-f]{4,8}\b").Cast<Match>().Select(m => m.Value).Distinct().Take(6).ToArray()
            };
        }
    }

    internal sealed partial class Probe {
        void EventHistory(string label, string channel, string filter, bool system) {
            var entries = new List<object>();
            int visited = 0, unreadable = 0;
            string state = "collected", code = null;
            try {
                string query = "*[System[TimeCreated[timediff(@SystemTime) <= " + (RestartEvidence.Days * 86400000) + "]" +
                    (filter == "" ? "" : " and (" + filter + ")") + "]]";
                using (var reader = new EventLogReader(new EventLogQuery(channel, PathType.LogName, query) { ReverseDirection = true })) {
                    while (visited < 1800 && entries.Count < 256) {
                        using (var record = reader.ReadEvent()) {
                            if (record == null) break;
                            visited++;
                            try {
                                string provider = record.ProviderName ?? "";
                                if (system ? RestartEvidence.Source(provider, record.Id) == null : RestartEvidence.ProtectionSource(provider) == null) continue;
                                var values = record.Properties.Select(item => Convert.ToString(item.Value)).ToArray();
                                var time = record.TimeCreated.Value;
                                object entry = system ? RestartEvidence.Project(provider, record.Id, values, time, record.RecordId)
                                    : RestartEvidence.Related(provider, record.Id, String.Join(" ", values), time, record.RecordId);
                                if (entry != null) entries.Add(entry);
                            } catch (Exception) { unreadable++; }
                        }
                    }
                }
                if (unreadable > 0 || visited >= 1800 || entries.Count >= 256) {
                    state = "limited";
                    code = unreadable > 0 ? "EVENT_DATA_UNAVAILABLE" : "EVENT_COUNT_LIMIT";
                } else if (entries.Count == 0) state = "no-match";
            } catch (Exception error) {
                state = "unavailable";
                var eventError = error as EventLogException;
                code = error is UnauthorizedAccessException ? "ACCESS_DENIED" :
                    eventError == null ? ErrorCode(error) : eventError.GetType().Name + "_" + eventError.HResult.ToString("X8");
            }
            coverage.Add(new { source = label, channel, state, code, visited, unreadable, count = entries.Count });
            Json(label, new { days = RestartEvidence.Days, channel, state, code, entries });
        }

        void IncidentHistory() {
            EventHistory("system-restarts", "System", RestartEvidence.Filter, true);
            EventHistory("protection-defender", "Microsoft-Windows-Windows Defender/Operational", "EventID=1116 or EventID=1117 or EventID=1121 or EventID=1122 or EventID=1123 or EventID=1124 or EventID=1127", false);
            EventHistory("protection-integrity", "Microsoft-Windows-CodeIntegrity/Operational", "Level=1 or Level=2 or Level=3 or EventID=3076 or EventID=3077", false);
            EventHistory("protection-applocker", "Microsoft-Windows-AppLocker/EXE and DLL", "EventID=8003 or EventID=8004", false);
            EventHistory("protection-application", "Application", "", false);
            EventHistory("protection-system", "System", "Level=1 or Level=2 or Level=3", false);
        }
    }
}
