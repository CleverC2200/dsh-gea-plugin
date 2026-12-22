using System;
using System.Collections.Generic;

namespace GeaUpdate {
    public static class InstalledFiles {
        public static bool Verify(string root, IDictionary<string, string> manifest, Action<int, int> progress = null) {
            if (manifest.Count == 0) return false;
            int count = 0;
            if (progress != null) progress(0, manifest.Count);
            foreach (var pair in manifest) {
                if (String.IsNullOrEmpty(pair.Value) || RollbackFiles.Original(root, pair.Key) != pair.Value) return false;
                if (progress != null) progress(++count, manifest.Count);
            }
            return true;
        }
    }
}
