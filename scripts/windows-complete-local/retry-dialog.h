namespace gea_retry {
inline bool CompilerDenied(const std::wstring& log, const std::wstring& directory) {
    if (directory.empty()) return false;
    const auto target = directory + L"\\d3dcompiler_47.dll";
    for (const auto& line : extract_report::Lines(log)) {
        const auto split = line.rfind(L" : ");
        if (split == std::wstring::npos) continue;
        const auto reason = line.substr(0, split);
        if (reason.find(L"Cannot open output file") == std::wstring::npos &&
            reason.find(L"无法打开输出文件") == std::wstring::npos) continue;
        if (reason.find(L"Access is denied") == std::wstring::npos &&
            reason.find(L"Access denied") == std::wstring::npos &&
            reason.find(L"拒绝访问") == std::wstring::npos) continue;
        auto path = extract_report::Trim(line.substr(split + 3));
        if (path.rfind(L"\\\\?\\", 0) == 0) path.erase(0, 4);
        if (extract_report::EqualsIgnoreCase(path, target) ||
            extract_report::EqualsIgnoreCase(path, directory + L"\\.\\d3dcompiler_47.dll")) return true;
    }
    return false;
}

inline bool GuardRunning() {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return false;
    PROCESSENTRY32W entry = {};
    entry.dwSize = sizeof(entry);
    bool tray = false;
    bool defense = false;
    for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry)) {
        if (!_wcsicmp(entry.szExeFile, L"360Tray.exe")) tray = true;
        if (!_wcsicmp(entry.szExeFile, L"ZhuDongFangYu.exe")) defense = true;
    }
    CloseHandle(snapshot);
    return tray && defense;
}

inline LPCWSTR Instructions(bool chinese, bool guard, int attempt, bool signedBuild) {
    if (!guard) return chinese ?
        L"请点“重试安装”。如果仍无法安装，请联系公司 IT。" :
        L"Select Retry installation. If it fails again, contact your IT team.";
    if (attempt > 0 && signedBuild) return chinese ?
        L"如果刚才是 360 阻止了安装，请先选“允许本次操作”。仍被阻止且公司 IT 允许时，可临时退出 360，再点“重试安装”。无论成功或失败，请立即重新开启 360。若提示病毒，请取消并联系 IT。" :
        L"If 360 blocked setup, allow this operation once. If still blocked and permitted by IT, temporarily exit 360 and retry. Reopen 360 immediately even if setup fails. Cancel and contact IT for virus alerts.";
    return chinese ?
        L"请点“重试安装”。如果 360 弹出文件防护提示，请确认是本次 GEA 安装，再选“允许本次操作”。若提示病毒，请取消并联系 IT。" :
        L"Select Retry installation. If 360 asks about this GEA installation, allow the file operation once. Cancel and contact IT for virus alerts.";
}

inline int Ask(HWND parent, bool chinese, LPCWSTR message) {
    using ShowDialog = HRESULT (WINAPI *)(const TASKDIALOGCONFIG*, int*, int*, BOOL*);
    auto library = GetModuleHandleW(L"comctl32.dll");
    auto show = library ? reinterpret_cast<ShowDialog>(GetProcAddress(library, "TaskDialogIndirect")) : nullptr;
    TASKDIALOG_BUTTON buttons[] = {{IDRETRY, chinese ? L"重试安装" : L"Retry installation"}, {IDCANCEL, chinese ? L"取消" : L"Cancel"}};
    TASKDIALOGCONFIG dialog = {};
    dialog.cbSize = sizeof(dialog);
    dialog.hwndParent = parent;
    dialog.dwFlags = TDF_ALLOW_DIALOG_CANCELLATION | TDF_POSITION_RELATIVE_TO_WINDOW;
    dialog.pszWindowTitle = L"Synear GEA";
    dialog.pszMainInstruction = chinese ? L"安装文件写入失败" : L"Setup could not write a file";
    dialog.pszContent = message;
    dialog.pszMainIcon = TD_WARNING_ICON;
    dialog.cButtons = 2;
    dialog.pButtons = buttons;
    dialog.nDefaultButton = IDRETRY;
    int answer = IDCANCEL;
    if (show && SUCCEEDED(show(&dialog, &answer, nullptr, nullptr))) return answer == IDRETRY ? IDRETRY : IDCANCEL;
    return MessageBoxW(parent, message, dialog.pszMainInstruction, MB_RETRYCANCEL | MB_ICONWARNING);
}
}

extern "C" __declspec(dllexport) int __cdecl GeaRetryExtraction(HWND parent, LPCWSTR log, LPCWSTR directory, int attempt, int language) {
    try {
        if (!gea_retry::CompilerDenied(extract_report::ReadOutput(log), directory)) return 0;
        const bool chinese = language == 2052;
        const bool guard = gea_retry::GuardRunning();
        return gea_retry::Ask(parent, chinese, gea_retry::Instructions(chinese, guard, attempt, GEA_SIGNED_BUILD));
    } catch (...) {
        return 0;
    }
}
