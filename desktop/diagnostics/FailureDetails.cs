using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;

namespace GeaDiagnostics {
    internal static class FailureDetails {
        static readonly Regex KnownFile = new Regex(@"(?i)(?<![\w.-])(?:d3dcompiler_47\.dll|dxcompiler\.dll|dxil\.dll|ffmpeg\.dll|libegl\.dll|libglesv2\.dll|vulkan-1\.dll|vk_swiftshader\.dll|chrome_elf\.dll|GEA Desktop\.exe|Synear GEA\.exe|Uninstall GEA Desktop\.exe|app\.asar|resources\.pak|icudtl\.dat|v8_context_snapshot\.bin|snapshot_blob\.bin|dsh-7za\.exe|GEA-Recovery\.exe)(?![\w.-])");
        internal static string[] Targets(string text) {
            return KnownFile.Matches(text).Cast<Match>().Select(m => m.Value.ToLowerInvariant()).Distinct().Take(12).ToArray();
        }

        static string Category(string line) {
            if (Regex.IsMatch(line, "(?i)access is denied|access denied|拒绝访问|访问被拒绝|权限不足")) return "access-denied";
            if (Regex.IsMatch(line, "(?i)being used by another process|sharing violation|另一进程|另一个进程|文件被占用")) return "sharing-violation";
            if (Regex.IsMatch(line, "(?i)not enough space|disk full|磁盘空间不足|空间不够")) return "disk-full";
            if (Regex.IsMatch(line, "(?i)too long|路径太长|文件名或扩展名太长")) return "path-length";
            if (Regex.IsMatch(line, "(?i)crc failed|data error|unexpected end|not archive|as .*archive|数据错误|校验错误")) return "archive-data";
            if (Regex.IsMatch(line, "(?i)cannot find|找不到")) return "missing-path";
            if (Regex.IsMatch(line, "(?i)cannot create|无法创建")) return "create-failed";
            if (Regex.IsMatch(line, "(?i)cannot open|无法打开")) return "open-failed";
            return "unknown";
        }

        internal static object Extraction(string file) {
            string raw = Privacy.ReadBounded(file, 1048576);
            var destination = Regex.Match(raw, @"(?im)^Destination: (?:\\\\\?\\)?([a-z]):\\([^\r\n]+)");
            var errors = new List<object>();
            foreach (string line in raw.Split('\n')) {
                if (Regex.IsMatch(line, @"(?i)^(result|archive|destination|time|windows):")) continue;
                if (!Regex.IsMatch(line, @"(?i)\bERROR\b|错误|拒绝访问|CRC failed|unexpected end")) continue;
                var ext = Regex.Match(line, @"(?i)\.(dll|exe|asar|pak|node|bin|dat|js|json|7z|wasm)(?:\s|$)");
                errors.Add(new { reason = Category(line), targets = Targets(line), fileType = ext.Groups[1].Value,
                    windowsCode = Regex.Match(line, @"(?i)\b0x[0-9a-f]{8}\b").Value });
                if (errors.Count == 12) break;
            }
            return new { modifiedUtc = File.GetLastWriteTimeUtc(file).ToString("o"), result = InstallerEvidence.FailureResult(raw),
                drive = destination.Groups[1].Value, staged = destination.Success && destination.Groups[2].Value.Contains(".new-"),
                errors, truncated = new FileInfo(file).Length > 1048576 || errors.Count == 12 };
        }

        internal static object Msi(string file) {
            string text = Privacy.ReadBounded(file, 1048576);
            var name = Path.GetFileNameWithoutExtension(file);
            var writes = new List<object>();
            foreach (string line in text.Split('\n')) {
                if (!Regex.IsMatch(line, @"\b1310\b")) continue;
                writes.Add(new { targets = Targets(line), reason = Category(line),
                    systemCode = Regex.Match(line, @"(?i)(?:2:|system error:?|系统错误[:：]?)\s*([0-9]{1,10})\b").Groups[1].Value });
                if (writes.Count == 12) break;
            }
            return new { modifiedUtc = File.GetLastWriteTimeUtc(file).ToString("o"),
                version = Regex.Match(name, @"[0-9][0-9.]+(?:-rc\.[0-9.]+)?").Value,
                recovery = name.EndsWith("-recovery"), writes,
                returnCodes = Regex.Matches(text, @"(?i)(?:MainEngineThread is returning|Installation success or error status:|安装成功或错误状态[:：])\s*(\d{1,5})\b").Cast<Match>().Select(m => m.Groups[1].Value).Distinct().Take(8).ToArray(),
                phases = Regex.Matches(text, @"(?i)\b(?:InstallFiles|InstallFinalize|InstallExecute|Rollback|legacy-restore-failed|shortcut-install-failed|legacy-backup-retained)\b").Cast<Match>().Select(m => m.Value).Distinct().Take(12).ToArray(),
                tailOnly = new FileInfo(file).Length > 1048576 };
        }
    }

    internal sealed partial class Probe {
        void FailureFiles(string folder, string pattern, string label, Func<string, object> parse) {
            var records = new List<object>();
            try {
                if (!InstallerEvidence.Physical(folder)) throw new InvalidDataException();
                var attrs = File.GetAttributes(folder);
                if ((attrs & FileAttributes.Directory) == 0) throw new InvalidDataException();
                foreach (var path in Files(folder, 0, 8, file => Regex.IsMatch(Path.GetFileName(file), pattern, RegexOptions.IgnoreCase), false)) {
                    try { records.Add(parse(path)); }
                    catch (Exception error) { coverage.Add(new { source = label, state = "unavailable", code = ErrorCode(error) }); }
                }
                coverage.Add(new { source = label, state = records.Count == 0 ? "no-match" : "collected", count = records.Count });
                if (records.Count > 0) Json(label, records);
            } catch (Exception error) {
                bool missing = error is DirectoryNotFoundException || error is FileNotFoundException;
                coverage.Add(new { source = label, state = missing ? "no-match" : "unavailable", code = missing ? "NO_LOG_DIRECTORY" : ErrorCode(error) });
            }
        }
    }
}
