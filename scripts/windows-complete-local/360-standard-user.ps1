param([string]$ChildRequest,[switch]$UserEnvironmentReady)

function New-GeaStandardResult {
    [ordered]@{ status='blocked'; reason='dedicated-unsigned-runner-required'; scope='synthetic-standard-user-wrapper-only'; installation=@{baseline='not-started';candidate='not-started';terminalVerified=$false}; caseStage=$null;caseStages=@();caseFacts=@{};user=$null; writeProbes=@(); oldHashes=@(); newTarget=$null; registration=$null; shortcuts=@(); windowHost=@{status='not-run'}; pending=$null; cleanup=@{account='not-created'} }
}

function Measure-GeaStandardManifest {
    param([string]$Target,[string]$Manifest,[switch]$SystemCompiler)
    $result=@{status='invalid';expected=0;matched=0;missing=0;changed=0}
    try {
        $lines=[IO.File]::ReadAllText($Manifest,[Text.Encoding]::Unicode).Split(@("`r`n"),[StringSplitOptions]::None)
        if ($lines[0]-ne 'GEA_APPLICATION_MANIFEST_V1' -or $lines.Length-lt 5 -or $lines.Length%2-ne 1 -or $lines[-2]-ne 'END' -or $lines[-1]-ne '') { return $result }
        $root=[IO.Path]::GetFullPath($Target).TrimEnd([IO.Path]::DirectorySeparatorChar)+[IO.Path]::DirectorySeparatorChar
        for($item=$root.TrimEnd([IO.Path]::DirectorySeparatorChar);$item;$item=Split-Path $item) {
            if (!(Test-Path -LiteralPath $item) -or ((Get-Item -LiteralPath $item -Force).Attributes-band [IO.FileAttributes]::ReparsePoint)) { return $result }
        }
        $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        for($i=1;$i-lt $lines.Length-2;$i+=2) {
            $relative=$lines[$i+1].Replace('\',[IO.Path]::DirectorySeparatorChar)
            if (!$relative -or [IO.Path]::IsPathRooted($relative)) { return $result }
            $path=[IO.Path]::GetFullPath((Join-Path $root $relative))
            if (!$path.StartsWith($root,[StringComparison]::OrdinalIgnoreCase) -or !$seen.Add($path)) { return $result }
            if ($lines[$i]-eq 'D') { continue }
            if ($lines[$i]-cnotmatch '^F[a-f0-9]{64}$') { return $result }
            for($item=$path;$item -and $item.Length-ge $root.Length;$item=Split-Path $item) {
                if ((Test-Path -LiteralPath $item) -and ((Get-Item -LiteralPath $item -Force).Attributes-band [IO.FileAttributes]::ReparsePoint)) { return $result }
            }
            if ($SystemCompiler -and $relative-eq 'd3dcompiler_47.dll' -and ![IO.File]::Exists($path) -and $lines[$i]-eq 'Fa05f99734f7c4822fefc12b367af21fd0976ed6608752fb1e1e80b6ece7ecbbb') {
                $systemFile=Join-Path ([Environment]::GetFolderPath('System')) 'd3dcompiler_47.dll'
                $signature=Get-AuthenticodeSignature -LiteralPath $systemFile
                if($signature.Status-ne 'Valid' -or $signature.SignerCertificate.Subject-notmatch 'Microsoft') { return $result }
                $result.systemCompiler=@{signature='Valid';sha256=(Get-FileHash -LiteralPath $systemFile).Hash}
                continue
            }
            $result.expected++
            if (![IO.File]::Exists($path)) { $result.missing++ }
            elseif ((Get-FileHash -LiteralPath $path).Hash-ine $lines[$i].Substring(1)) { $result.changed++ }
            else { $result.matched++ }
        }
        if (!$result.expected) { return $result }
        $result.status=if($result.missing -or $result.changed){'mismatch'}else{'matched'}
    } catch { $result.status='invalid';$result.error=Get-GeaStandardCaseFailure 'installed-manifest' $_ }
    $result
}

function Get-GeaStandardToken {
    param([int]$ProcessId = $PID)
    if (!('GeaStandardToken' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
public static class GeaStandardToken {
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr value);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int size, out int needed);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr GetStdHandle(int stream);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetHandleInformation(IntPtr handle, out uint flags);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    public static void RestrictWorkerStreams() {
        if(!Console.IsOutputRedirected || !Console.IsErrorRedirected) throw new InvalidOperationException("worker-redirection-required");
        foreach(int stream in new[] {-11,-12}) {
            IntPtr handle=GetStdHandle(stream);
            uint flags;
            if(!GetHandleInformation(handle,out flags)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if((flags & 1)!=0 && !SetHandleInformation(handle,1,0)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if(!GetHandleInformation(handle,out flags)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if((flags & 1)!=0) throw new InvalidOperationException("worker-stream-inheritance-unconfirmed");
        }
    }
    [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool GetUserObjectInformation(IntPtr handle, int kind, StringBuilder data, int length, out int needed);
    [DllImport("user32.dll", SetLastError=true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    static string Name(IntPtr handle) {
        int needed; var value=new StringBuilder(512);
        if(handle==IntPtr.Zero || !GetUserObjectInformation(handle,2,value,1024,out needed)) return "unavailable";
        return value.ToString();
    }
    public static object[] Desktop() {
        IntPtr input=OpenInputDesktop(0,false,1); int code=input==IntPtr.Zero?Marshal.GetLastWin32Error():0;
        try { return new object[]{Name(GetProcessWindowStation()),Name(GetThreadDesktop(GetCurrentThreadId())),input!=IntPtr.Zero,code}; }
        finally { if(input!=IntPtr.Zero) CloseDesktop(input); }
    }
    static IntPtr Info(IntPtr token, int kind) {
        int length; GetTokenInformation(token, kind, IntPtr.Zero, 0, out length);
        if (length < 1) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr value=Marshal.AllocHGlobal(length);
        if (!GetTokenInformation(token, kind, value, length, out length)) { int code=Marshal.GetLastWin32Error(); Marshal.FreeHGlobal(value); throw new Win32Exception(code); }
        return value;
    }
    [DllImport("userenv.dll", SetLastError=true)] static extern bool CreateEnvironmentBlock(out IntPtr block, IntPtr token, bool inherit);
    [DllImport("userenv.dll")] static extern bool DestroyEnvironmentBlock(IntPtr block);
    public static System.Collections.Generic.Dictionary<string,string> UserEnvironment() {
        IntPtr process=OpenProcess(0x1000,false,System.Diagnostics.Process.GetCurrentProcess().Id), token=IntPtr.Zero, block=IntPtr.Zero;
        try {
            if(process==IntPtr.Zero || !OpenProcessToken(process,10,out token) || !CreateEnvironmentBlock(out block,token,false)) throw new Win32Exception(Marshal.GetLastWin32Error());
            var result=new System.Collections.Generic.Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
            int offset=0;
            while(true) {
                string row=Marshal.PtrToStringUni(IntPtr.Add(block,offset));
                if(String.IsNullOrEmpty(row)) break;
                offset=checked(offset+(row.Length+1)*2);
                if(offset>2097152) throw new InvalidOperationException("Environment block limit");
                int separator=row.IndexOf('=');
                if(separator>0) result[row.Substring(0,separator)]=row.Substring(separator+1);
            }
            return result;
        } finally {
            if(block!=IntPtr.Zero) DestroyEnvironmentBlock(block);
            if(token!=IntPtr.Zero) CloseHandle(token);
            if(process!=IntPtr.Zero) CloseHandle(process);
        }
    }
    [DllImport("kernel32.dll")] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
    public static bool ReadyResponse(System.IO.Pipes.PipeStream pipe, string response, string version) {
        if(response.EndsWith("|ack",StringComparison.Ordinal)) {
            byte[] ack=Encoding.UTF8.GetBytes("ack\n");
            if(!pipe.WriteAsync(ack,0,ack.Length).Wait(3000)) return false;
            response=response.Substring(0,response.Length-4);
        }
        return response=="ready|"+version;
    }
    public static bool Ready(string root, string version, int pid) {
        root=System.IO.Path.GetFullPath(root).TrimEnd(System.IO.Path.DirectorySeparatorChar);
        string digest;
        using(var sha=System.Security.Cryptography.SHA256.Create()) digest=BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(root.ToUpperInvariant()))).Replace("-", "");
        string value;
        using(var key=Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Synear GEA\InstallationReadiness\"+version+@"\"+digest)) value=key==null?null:key.GetValue("Active") as string;
        if(value==null) return false;
        string[] state=value.Split('|');
        if(state.Length!=6 || state[0]!=root || state[1]!=version || state[3]!=pid.ToString() || (state[5]!="ready" && state[5]!="committed")) return false;
        using(var process=System.Diagnostics.Process.GetProcessById(pid)) {
            if(process.StartTime.ToUniversalTime().Ticks.ToString()!=state[4]) return false;
        }
        using(var pipe=new System.IO.Pipes.NamedPipeClientStream(".", "SynearGEAReady-"+state[2],System.IO.Pipes.PipeDirection.InOut,System.IO.Pipes.PipeOptions.Asynchronous)) {
            pipe.Connect(3000);
            uint peer;
            if(!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(),out peer) || peer!=pid) return false;
            byte[] request=Encoding.UTF8.GetBytes("status|"+state[2]+"\n");
            var write=pipe.WriteAsync(request,0,request.Length);
            if(!write.Wait(3000)) return false;
            var buffer=new byte[256]; int count=0;
            while(count<buffer.Length) {
                var read=pipe.ReadAsync(buffer,count,buffer.Length-count);
                if(!read.Wait(3000) || read.Result==0) return false;
                count+=read.Result;
                if(Array.IndexOf(buffer,(byte)10,0,count)>=0) return ReadyResponse(pipe,Encoding.UTF8.GetString(buffer,0,count).Trim(),version);
            }
            return false;
        }
    }
    public static object[] Read(int pid) {
        IntPtr process=OpenProcess(0x1000, false, pid), token=IntPtr.Zero;
        if (process==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            if (!OpenProcessToken(process,8,out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
            int[] values=new int[3]; int[] kinds={20,18,12};
            for(int i=0;i<3;i++) { IntPtr data=Info(token,kinds[i]); try { values[i]=Marshal.ReadInt32(data); } finally { Marshal.FreeHGlobal(data); } }
            string sid; int integrity;
            IntPtr user=Info(token,1); try { sid=new SecurityIdentifier(Marshal.ReadIntPtr(user)).Value; } finally { Marshal.FreeHGlobal(user); }
            IntPtr label=Info(token,25); try { string value=new SecurityIdentifier(Marshal.ReadIntPtr(label)).Value; integrity=Int32.Parse(value.Substring(value.LastIndexOf('-')+1)); } finally { Marshal.FreeHGlobal(label); }
            return new object[]{sid,values[0]!=0,values[1],values[2],integrity};
        } finally { if(token!=IntPtr.Zero) CloseHandle(token); CloseHandle(process); }
    }
}
'@
    }
    $v = [GeaStandardToken]::Read($ProcessId)
    [pscustomobject]@{ sid=$v[0]; isElevated=$v[1]; elevationType=$v[2]; sessionId=$v[3]; integrity=$v[4] }
}

function Get-GeaStandardRegistration {
    $installer = Get-ItemProperty -LiteralPath 'HKCU:\Software\Synear GEA\Installer' -ErrorAction SilentlyContinue
    $uninstall = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\6a6743eb-e8a2-51c1-bd58-37428caebe5c' -ErrorAction SilentlyContinue
    $legacy = Get-ItemProperty -LiteralPath 'HKCU:\Software\6a6743eb-e8a2-51c1-bd58-37428caebe5c' -ErrorAction SilentlyContinue
    $msi = @()
    $database = New-Object -ComObject WindowsInstaller.Installer
    try {
        foreach ($product in $database.RelatedProducts('{7E98AC80-167F-59F5-BF5A-36E69C34FFED}')) {
            $package=$database.ProductInfo($product,'LocalPackage')
            $installed=$database.OpenDatabase($package,0)
            $view=$installed.OpenView('SELECT `FileName`, `Component_` FROM `File`')
            $null=$view.Execute()
            $mainPath=$null
            try {
                while($row=$view.Fetch()) {
                    try {
                        if(($row.StringData(1)-split '\|')[-1]-eq 'GEA Desktop.exe') {
                            $componentView=$installed.OpenView("SELECT ``ComponentId`` FROM ``Component`` WHERE ``Component`` = '"+$row.StringData(2)+"'")
                            $null=$componentView.Execute()
                            $component=$componentView.Fetch()
                            try { $mainPath=$database.ComponentPath($product,$component.StringData(1)) }
                            finally { if($component){$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($component)};$null=$componentView.Close();$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($componentView) }
                        }
                    } finally { $null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($row) }
                }
            } finally { $null=$view.Close();$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($view);$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($installed) }
            $msi += @{product=[string]$product;mainPath=$mainPath;location=$database.ProductInfo($product,'InstallLocation');version=$database.ProductInfo($product,'VersionString');packageHash=(Get-FileHash -LiteralPath $package).Hash}
        }
    } finally { $null = [Runtime.InteropServices.Marshal]::FinalReleaseComObject($database) }
    @{ hkcu=@{location=$installer.InstallLocation;version=$installer.Version;compilerSource=$installer.CompilerSource;legacyLocation=$legacy.InstallLocation;legacyVersion=$uninstall.DisplayVersion}; msi=$msi }
}

function Get-GeaStandardShortcutFields {
    param($Link,[string]$Root,[bool]$Legacy)
    $exe=Join-Path $Root 'GEA Desktop.exe'
    $description=if($Legacy){'Electron desktop shell for a bundled dsh runtime and external plugins'}else{''}
    return @{
        target=($Link.TargetPath-ieq $exe)
        arguments=[string]::IsNullOrEmpty($Link.Arguments)
        directory=(([string]$Link.WorkingDirectory).TrimEnd('\')-ieq $Root.TrimEnd('\'))
        icon=($Link.IconLocation-in @(($exe+',0'),($exe+', 0')))
        description=([string]$Link.Description-ceq $description)
        hotkey=[string]::IsNullOrEmpty($Link.Hotkey)
        style=($Link.WindowStyle-eq 1)
    }
}

function Get-GeaStandardShortcutProof {
    param([string]$Path,$Before,$After,[string]$State)
    $proof=@{before=$Before.fields;after=$After.fields;backupMatches=$false;ledgerMatches=$false}
    try {
        $key=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($Path).ToUpperInvariant()))).ToLowerInvariant()
        $entry=Join-Path $State $key
        $null=Test-GeaStandardPhysicalTree $entry
        if($Before.digest-match '^[a-fA-F0-9]{64}$') {
            $backup=Join-Path $entry ($Before.digest.ToLowerInvariant()+'.lnk')
            if([IO.File]::Exists($backup) -and !([IO.File]::GetAttributes($backup)-band [IO.FileAttributes]::ReparsePoint)) {
                $proof.backupMatches=((Get-FileHash -LiteralPath $backup).Hash-ieq $Before.digest)
            }
        }
        $ledger=Join-Path $entry 'identity'
        if($After.digest -and [IO.File]::Exists($ledger) -and !([IO.File]::GetAttributes($ledger)-band [IO.FileAttributes]::ReparsePoint)) {
            $lines=[IO.File]::ReadAllLines($ledger)
            $proof.ledgerMatches=($lines.Length-eq 4 -and $lines[0]-ceq 'gea-shortcut-v1' -and $lines[3]-ieq $After.digest -and
                [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Convert]::FromBase64String($lines[1])))-ieq $lines[2])
        }
    } catch { $proof.unreadable=$true }
    return $proof
}

function Get-GeaStandardShortcut {
    param([string]$Path,[string]$Role,[string]$ExpectedRoot,[bool]$Legacy)
    $row = @{ role=$Role; exists=[IO.File]::Exists($Path); target=$null; argumentsPresent=$null }
    if ($row.exists) {
        $shell = New-Object -ComObject WScript.Shell
        try {
            $link = $shell.CreateShortcut($Path)
            try {
                $row.target=$link.TargetPath
                $row.argumentsPresent=![string]::IsNullOrEmpty($link.Arguments)
                $row.fields=Get-GeaStandardShortcutFields $link $ExpectedRoot $Legacy
                $row.digest=(Get-FileHash -LiteralPath $Path).Hash
            }
            finally { $null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($link) }
        } finally { $null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) }
    }
    $row
}

function Get-GeaStandardSnapshot {
    param([string]$OldTarget,[string]$DesktopShortcut,[string]$ProgramsShortcut)
    $files=@('GEA Desktop.exe','resources\app.asar','Uninstall GEA Desktop.exe')
    $hashes=foreach($relative in $files) {
        $path=Join-Path $OldTarget $relative
        @{file=$relative;exists=[IO.File]::Exists($path);sha256=if([IO.File]::Exists($path)){(Get-FileHash -LiteralPath $path).Hash}}
    }
    $pending=Get-ItemProperty -LiteralPath 'HKCU:\Software\Synear GEA\PendingUpdate' -ErrorAction SilentlyContinue
    $once=Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce' -ErrorAction SilentlyContinue
    $registration=Get-GeaStandardRegistration
    $legacy=!$registration.hkcu.location
    $expected=if($legacy){$OldTarget}else{$registration.hkcu.location}
    @{ hashes=@($hashes);registration=$registration;shortcuts=@((Get-GeaStandardShortcut $DesktopShortcut desktop $expected $legacy),(Get-GeaStandardShortcut $ProgramsShortcut programs $expected $legacy));pending=@{exists=($null-ne $pending);phase=$pending.Phase;state=$pending.State;activeWorker=$pending.ActiveWorker;runOncePresent=($null-ne $once.'!Synear GEA Update')} }
}

function Assert-GeaCredentialTemp {
    param([string]$ProfileRoot,[string]$TempPath,[string]$TmpPath,[string]$RuntimePath)
    $expected=Join-Path $ProfileRoot 'AppData/Local/Temp'
    $paths=@($TempPath,$TmpPath,$RuntimePath)
    foreach($path in @($expected)+$paths) {
        if(![IO.Path]::IsPathFullyQualified($path)) { throw 'credential-temp-absolute-required' }
        $null=Test-GeaStandardPhysicalTree $path
    }
    if($IsWindows) {
        $acl=Get-Acl -LiteralPath $expected -ErrorAction Stop
        foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
            if($rule.AccessControlType-eq 'Allow' -and $rule.IdentityReference.Value-in @('S-1-1-0','S-1-5-11','S-1-5-32-545') -and
                ([long]$rule.FileSystemRights -band 0xD0157)) { throw 'credential-temp-not-private' }
        }
    }
    $name='gea-temp-'+[guid]::NewGuid().ToString('N')
    $probe=Join-Path $expected $name
    $stream=[IO.FileStream]::new($probe,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete,4096,[IO.FileOptions]::DeleteOnClose)
    try {
        $stream.WriteByte(1)
        $stream.Flush()
        foreach($path in $paths) {
            if(![IO.File]::Exists((Join-Path $path $name))) { throw 'credential-temp-profile-mismatch' }
        }
    } finally { $stream.Dispose() }
}

function New-GeaStandardChildStartInfo {
    param([string]$Executable,[string]$Script,[string]$Request,[string]$WorkingDirectory,[Collections.IDictionary]$UserEnvironment,[Collections.IDictionary]$ParentEnvironment)
    $plan=[Diagnostics.ProcessStartInfo]::new()
    $plan.FileName=$Executable
    $plan.WorkingDirectory=$WorkingDirectory
    $plan.UseShellExecute=$false
    $plan.RedirectStandardOutput=$true
    $plan.RedirectStandardError=$true
    $plan.Environment.Clear()
    foreach($key in $UserEnvironment.Keys) {
        if($key -and !$key.StartsWith('=') -and $null-ne $UserEnvironment[$key]) { $plan.Environment[[string]$key]=[string]$UserEnvironment[$key] }
    }
    foreach($key in @('RUNNER_ENVIRONMENT','RUNNER_TEMP','GITHUB_REPOSITORY','GITHUB_REF_NAME','GITHUB_EVENT_NAME','GITHUB_ACTOR','GITHUB_TRIGGERING_ACTOR','GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT','GITHUB_SHA','GITHUB_WORKSPACE','CASE','GEA_WINDOWS_SIGNED')) {
        if($null-ne $ParentEnvironment[$key]) { $plan.Environment[$key]=[string]$ParentEnvironment[$key] }
    }
    foreach($argument in @('-NoProfile','-File',$Script,'-ChildRequest',$Request,'-UserEnvironmentReady')) { $plan.ArgumentList.Add($argument) }
    return $plan
}

function Get-GeaStandardErrorKind {
    param([string]$ErrorText)
    if(!$ErrorText){'none'}
    elseif($ErrorText-cmatch '\AThe specified drive root "[^"\r\n]+" either does not exist, or it is not a folder\.(?:\r?\n)?\z'){'drive-root'}
    elseif($ErrorText-ceq [string][char]65279){'bom-only'}
    elseif($ErrorText-ceq ([string][char]13+[char]10)){'crlf'}
    elseif([string]::IsNullOrWhiteSpace($ErrorText)){'whitespace'}
    elseif($ErrorText-match '^\s*#< CLIXML'){'clixml'}
    elseif($ErrorText-match '360-standard-user\.ps1' -and $ErrorText-match 'not digitally signed'){'script-unsigned-standard'}
    elseif($ErrorText-match '360-standard-user\.ps1' -and $ErrorText-match 'running scripts is disabled'){'script-disabled-standard'}
    elseif($ErrorText-match '360-standard-user\.ps1' -and $ErrorText-match 'PSSecurityException'){'script-security-standard'}
    elseif($ErrorText-match 'execution.{0,12}policy|not digitally signed|scripts is disabled'){ 'script-policy' }
    elseif($ErrorText-match 'access.{0,12}denied|unauthorized'){ 'access-denied' }
    elseif($ErrorText-match 'being used by another process|sharing violation'){ 'sharing-conflict' }
    elseif($ErrorText-match 'hostfxr|hostpolicy|CoreCLR|failed to load.*runtime'){ 'runtime-loader' }
    elseif($ErrorText-match 'ModuleAnalysisCache|module analysis cache|PSModuleAnalysisCachePath'){ 'module-cache' }
    elseif($ErrorText-match 'PSReadLine'){ 'psreadline' }
    elseif($ErrorText-match 'console (?:host|input|output|buffer)|initialize.*console|invalid handle|handle is invalid'){ 'console-startup' }
    elseif($ErrorText-match 'user profile|loading profiles|load.*profile|profile.*load|home directory'){ 'profile-startup' }
    elseif($ErrorText-match 'temporary (?:directory|folder|file)|temp (?:directory|folder|path)'){ 'temp-startup' }
    elseif($ErrorText-match 'not recognized|cannot find|could not.{0,8}file'){ 'path-or-command-unavailable' }
    elseif($ErrorText-match '\b[a-z][A-Za-z0-9]*Exception\b'){ 'runtime-exception' }
    elseif($ErrorText-match '(?m)\bWARNING:'){ 'warning' }
    else{'unclassified'}
}

function Read-GeaStandardBootEvidence {
    param([string]$OutputText,[string]$ErrorText,[Nullable[int]]$WorkerExit)
    $stages=@()
    $allowed=@('entered','request-read','identity-verified','inputs-verified','user-environment-built','user-environment-worker','profile-verified','environment-ready','case-running','case-finished','receipt-written')
    foreach($line in ($OutputText-split "`n")) {
        if(!$line.StartsWith('GEA_T6_BOOT ')) { continue }
        try {
            $row=$line.Substring(12) | ConvertFrom-Json
            if($row.stage-notin $allowed -or $row.status-notin @('passed','failed')) { continue }
            $entry=@{stage=[string]$row.stage;status=[string]$row.status}
            if($row.errorType-match '^[A-Za-z][A-Za-z0-9]{0,80}(Exception|Error)$') { $entry.errorType=[string]$row.errorType }
            if($null-ne $row.errorCode) { $entry.errorCode=[int]$row.errorCode }
            if($null-ne $row.nativeErrorCode) { $entry.nativeErrorCode=[int]$row.nativeErrorCode }
            if($row.status-eq 'failed' -and $row.line-gt 0 -and $row.line-lt 32768) { $entry.line=[int]$row.line }
            if($row.status-eq 'failed' -and $row.kind-in @('access-denied','path-not-found','timeout','com','native','observation')) { $entry.kind=$row.kind }
            foreach($name in @('sidMatches','fixtureAccount','runMatches','headMatches','registeredProfileAvailable','localProfileMatches','nativeProfileMatches','nativeLocalMatches','environmentProfileMatches','knownProfileMatches')) {
                if($null-ne $row.facts.$name -and $row.facts.$name-is [bool]) { if(!$entry.facts){$entry.facts=@{}};$entry.facts[$name]=$row.facts.$name }
            }
            $stages+=$entry
        } catch { }
    }
    $errorKind=Get-GeaStandardErrorKind -ErrorText $ErrorText
    $native='not-observed'
    $markers=@($OutputText-split "`n" | Where-Object { $_.StartsWith('GEA_T6_WORKER_STDERR ') })
    if($markers.Count-eq 1 -and $markers[0]-cmatch '^GEA_T6_WORKER_STDERR (none|crlf|whitespace|clixml|drive-root|bom-only|sharing-conflict|runtime-loader|module-cache|psreadline|console-startup|profile-startup|temp-startup|runtime-exception|warning|script-unsigned-standard|script-disabled-standard|script-security-standard|access-denied|script-policy|path-or-command-unavailable|unclassified)\r?$') {
        $native=$Matches[1]
    }
    if($errorKind-eq 'none' -and $native-ne 'none') { $errorKind=$native }
    $timing=$null
    $records=@($OutputText-split "`n" | Where-Object { $_.StartsWith('GEA_T6_NATIVE ') })
    if($records.Count-eq 1 -and $records[0]-cmatch '^GEA_T6_NATIVE (True|False) (-?[0-9]{1,10}|-) (True|False) (True|False) ([0-9]{1,9}) ([0-9]{1,9})\r?$') {
        $timing=@{waitCompleted=($Matches[1]-eq 'True');exitCode=if($Matches[2]-ne '-') {[long]$Matches[2]};stdoutComplete=($Matches[3]-eq 'True');stderrComplete=($Matches[4]-eq 'True');waitMs=[int]$Matches[5];drainMs=[int]$Matches[6]}
    }
    $shape=@{
        chars=$ErrorText.Length
        lines=[regex]::Matches($ErrorText,'(?m)^[^\r\n]+').Count
        bom=$ErrorText.StartsWith([string][char]65279,[StringComparison]::Ordinal)
        ansi=$ErrorText.Contains([char]27)
        nonAscii=($ErrorText-match '[^\x00-\x7F]')
        profileReference=($ErrorText-match '\\Users\\|USERPROFILE|APPDATA')
        tempReference=($ErrorText-match '\\Temp\\|temporary directory')
        moduleReference=($ErrorText-match 'PSModulePath|ModuleAnalysisCache|\\Modules\\')
        accessCode=($ErrorText-match '0x80070005|-2147024891')
    }
    @{workerExit=$WorkerExit;stages=$stages;stderrKind=$errorKind;nativeWorkerStderrKind=$native;native=$timing;stderrShape=$shape}
}

function Write-GeaStandardBoot {
    param([string]$Stage,[string]$Status='passed',$ErrorRecord,[hashtable]$Facts)
    $value=@{stage=$Stage;status=$Status}
    if($Facts) { $value.facts=$Facts }
    if($ErrorRecord) {
        $exception=$ErrorRecord.Exception
        for($depth=0;$depth-lt 8 -and $exception.InnerException;$depth++) { $exception=$exception.InnerException }
        $value.errorType=$exception.GetType().Name;$value.errorCode=$exception.HResult
        $fault=Get-GeaStandardCaseFailure $Stage $ErrorRecord
        $value.line=$fault.line;$value.kind=$fault.kind
        if($exception-is [ComponentModel.Win32Exception]) { $value.nativeErrorCode=$exception.NativeErrorCode }
    }
    [Console]::Out.WriteLine('GEA_T6_BOOT '+($value | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

function Wait-GeaStandardNativeWorker {
    param([Diagnostics.Process]$Process,$Stdout,$Stderr,[int]$WaitMs,[int]$DrainMs)
    $clock=[Diagnostics.Stopwatch]::StartNew()
    $waited=$Process.WaitForExit($WaitMs)
    $exitCode=if($Process.HasExited){$Process.ExitCode}
    $waitElapsed=$clock.ElapsedMilliseconds
    $outputDone=$waited -and $Stdout.Wait($DrainMs)
    $errorDone=$waited -and $Stderr.Wait($DrainMs)
    return @{waitCompleted=$waited;exitCode=$exitCode;stdoutComplete=$outputDone;stderrComplete=$errorDone;waitMs=$waitElapsed;drainMs=($clock.ElapsedMilliseconds-$waitElapsed)}
}

function Get-GeaStandardObserverBudget {
    param([int]$TimeoutSeconds,[bool]$Win11)
    $worker=if($Win11){900000}else{(2*$TimeoutSeconds+45)*1000}
    return @{workerMs=$worker;credentialMs=$worker+30000}
}

function New-GeaStandardObserver {
    @{stage='initial';atMs=[ordered]@{};errors=@();waitCompleted=$false;receiptRead=$false;complete=$false;caseStatus=$null}
}

function Set-GeaStandardObserverStage {
    param($Observation,$Clock,[string]$Stage)
    $Observation.stage=$Stage
    $Observation.atMs[$Stage]=$Clock.ElapsedMilliseconds
}

function Add-GeaStandardObserverFailure {
    param($Observation,$Record)
    $errorRow=Get-GeaStandardCaseFailure $Observation.stage $Record
    if(($errorRow.errorCode-band 65535)-in @(32,33) -and $errorRow.errorType-eq 'IOException') { $errorRow.kind='sharing-conflict' }
    $Observation.errors+=$errorRow
}

function Read-GeaStandardObservationFile {
    param([string]$Path,[switch]$PreservePreamble)
    $entry=Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if($entry.PSIsContainer -or $entry.Attributes-band [IO.FileAttributes]::ReparsePoint) {throw 'observer-path-invalid'}
    $file=[IO.File]::Open($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    try {
        $length=$file.Length
        if($length-gt 4194304){throw 'observer-input-too-large'}
        $bytes=[byte[]]::new($length)
        $file.ReadExactly($bytes,0,$bytes.Length)
        if($file.Length-ne $length){throw 'observer-input-changing'}
        $start=if(!$PreservePreamble -and $length-ge 3 -and $bytes[0]-eq 239 -and $bytes[1]-eq 187 -and $bytes[2]-eq 191){3}else{0}
        return [Text.UTF8Encoding]::new($false,$true).GetString($bytes,$start,$bytes.Length-$start)
    } finally { $file.Dispose() }
}

function Read-GeaStandardObserverResult {
    param($Initial,$Clock,[string]$OutputPath,[string]$ErrorPath,[string]$ReceiptPath)
    $observation=$Initial.observer
    $current=$Initial
    $streams=@{}
    foreach($key in @('stdout','stderr')) {
        Set-GeaStandardObserverStage $observation $Clock $key
        $path=if($key-eq 'stdout'){$OutputPath}else{$ErrorPath}
        try { $streams[$key]=Read-GeaStandardObservationFile $path -PreservePreamble:($key-eq 'stderr') }
        catch { Add-GeaStandardObserverFailure $observation $_ }
    }
    Set-GeaStandardObserverStage $observation $Clock 'startup'
    try {
        $Initial.startup=Read-GeaStandardBootEvidence -OutputText $streams.stdout -ErrorText $streams.stderr -WorkerExit $Initial.workerExit
        if(!$streams.ContainsKey('stderr')) { $Initial.startup.stderrKind='not-observed';$Initial.startup.stderrShape=$null }
    } catch { Add-GeaStandardObserverFailure $observation $_ }
    if($ReceiptPath) {
        Set-GeaStandardObserverStage $observation $Clock 'receipt-read'
        try {
            $text=Read-GeaStandardObservationFile $ReceiptPath
            Set-GeaStandardObserverStage $observation $Clock 'receipt-parse'
            $report=$text|ConvertFrom-Json -AsHashtable -ErrorAction Stop
            if($report-isnot [Collections.IDictionary] -or $report.status-notin @('passed','unknown','failed','blocked','observed-safe-rejection') -or
                $report.caseFacts-isnot [Collections.IDictionary] -or $report.installation-isnot [Collections.IDictionary]) {throw 'observer-receipt-invalid'}
            $current=$report
            $observation.receiptRead=$true
            $observation.caseStatus=$report.status
        } catch { Add-GeaStandardObserverFailure $observation $_ }
    }
    $current.observer=$observation
    $current.workerExit=$Initial.workerExit
    $current.startup=$Initial.startup
    $current.launch=$Initial.launch
    Set-GeaStandardObserverStage $observation $Clock 'evaluate'
    $native=$current.startup.native
    $expected='entered,request-read,identity-verified,inputs-verified,user-environment-built,user-environment-worker,entered,request-read,identity-verified,inputs-verified,profile-verified,environment-ready,case-running,case-finished,receipt-written'
    $stages=$current.startup.stages
    $observation.complete=(($stages.stage -join ',')-ceq $expected -and !@($stages|Where-Object status -ne 'passed').Count -and
        $native.waitCompleted -and $null-ne $native.exitCode -and $native.exitCode-eq 0 -and $native.stdoutComplete -and $native.stderrComplete -and
        $observation.waitCompleted -and $observation.receiptRead -and !$observation.errors.Count -and
        $null-ne $current.workerExit -and $current.workerExit-eq 0 -and $current.startup.stderrKind-ceq 'none' -and $current.startup.nativeWorkerStderrKind-ceq 'none')
    if(!$observation.complete) {
        $current.status=if($observation.waitCompleted){'failed'}else{'unknown'}
        $current.reason=if(!$observation.waitCompleted){'standard-worker-pending-retain-recovery'}elseif(!$observation.receiptRead){'standard-worker-receipt-unavailable'}else{'standard-worker-observation-incomplete'}
    }
    return $current
}

function Get-GeaStandardCleanupDecision {
    param($Evidence,[bool]$ObserverLaunched,[bool]$ObserverExited,[bool]$ReceiptVerified)
    if(!$ObserverLaunched) { return @{remove=$true;reason='observer-not-launched'} }
    if(!$ObserverExited) { return @{remove=$false;reason='observer-unresolved'} }
    if(!$ReceiptVerified) { return @{remove=$false;reason='receipt-unverified'} }
    if($Evidence.pending.exists -or $Evidence.pending.runOncePresent -or ![string]::IsNullOrEmpty($Evidence.pending.activeWorker)) { return @{remove=$false;reason='installer-transaction-unresolved'} }
    $phase=$Evidence.installation
    if(!$phase) { return @{remove=$false;reason='installer-lifecycle-unverified'} }
    if($phase.baseline-eq 'not-started' -and $phase.candidate-eq 'not-started' -and !$Evidence.wrapper.pid) {
        return @{remove=$true;reason='verified-no-installer-started'}
    }
    if($Evidence.status-eq 'passed' -and $phase.baseline-in @('not-started','settled') -and $phase.candidate-eq 'settled' -and
        $phase.terminalVerified-is [bool] -and $phase.terminalVerified -and
        $Evidence.wrapper.exited-is [bool] -and $Evidence.wrapper.exited -and $null-ne $Evidence.wrapper.exitCode -and $Evidence.wrapper.exitCode-eq 0 -and
        $Evidence.pending.exists-is [bool] -and !$Evidence.pending.exists -and $Evidence.pending.runOncePresent-is [bool] -and !$Evidence.pending.runOncePresent) {
        return @{remove=$true;reason='verified-installer-terminal'}
    }
    return @{remove=$false;reason='installer-outcome-unverified'}
}

function Get-GeaStandardMsiAction {
    param([string]$Name)
    if($Name-cin @('INSTALL','InstallInitialize','InstallValidate','InstallExecute','InstallExecuteAgain','InstallFinalize','ExecuteAction',
        'AppSearch','FindRelatedProducts','LaunchConditions','CostInitialize','FileCost','CostFinalize','MigrateFeatureStates',
        'RemoveExistingProducts','RemoveFiles','InstallFiles','RemoveRegistryValues','WriteRegistryValues','CreateFolders','RemoveFolders',
        'RegisterProduct','RegisterUser','RegisterComponents','ProcessComponents','PublishFeatures','PublishProduct','CreateShortcuts',
        'RemoveShortcuts','InstallServices','StartServices','Rollback','GeaCheckCandidate','GeaStopCandidate','GeaRejectMigrationTarget','GeaRollbackTest')) {return $Name}
    return 'other'
}

function Get-GeaStandardMsiTrace {
    param([IO.TextReader]$Reader,[string]$OldTarget,[string]$Destination,$Result)
    $trace=@{returnValue3=@();errors=@();customActions=@();targets=@();fileRoles=@();failedAfter=$null;checkBeforeFailure=$false;checkExecutedBeforeFailure=$false;fresh=$false;legacyMatched=$false;accessDenied=$false;policyRejected=$false;rollbackDisabled=$false;rollbackObserved=$false;limitedPrivileges=$false;brokerPresent=$false;overflow=$false}
    $action='unknown'
    $check=$false
    $interesting=[regex]::new('Action start|Action ended|CustomAction|Error|Note: 1:|policy|APPLICATIONFOLDER|GEA_(READY_BROKER|FRESH|OLD_VERSION)|Rollback|MSI_LUA|Privileged|MainEngineThread|ALLUSERS|denied|0x80070005|insufficient privileges', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    while($null-ne ($line=$Reader.ReadLine())) {
        if(!$interesting.IsMatch($line)){continue}
        if($line-match 'MainEngineThread is returning ([0-9]{1,5})') { $result.nativeMsiCode=[int]$Matches[1] }
        if($line-match "Machine policy value 'DisableMsi' is ([012])") { $result.effectiveDisableMsi=[int]$Matches[1] }
        if($line-match 'Property\(S\): ALLUSERS =\s*([12]?)\s*$') { $result.actualContext=if($Matches[1]-eq ''){'per-user'}elseif($Matches[1]-eq '1'){'per-machine'}else{'unresolved'} }
        if($line-match '^Action start [^ ]+: ([A-Za-z0-9_.-]+)\.\s*$') {
            $action=Get-GeaStandardMsiAction $Matches[1]
            if($action-eq 'GeaCheckCandidate'){$check=$true}
        }
        if(!$trace.returnValue3.Count -and $line-match 'Executing op: CustomActionSchedule\(Action=GeaCheckCandidate,') { $trace.checkExecutedBeforeFailure=$true }
        if($line-match '^Action ended [^ ]+: ([A-Za-z0-9_.-]+)\. Return value 3\.\s*$') {
            if(!$trace.returnValue3.Count){$trace.failedAfter=$action;$trace.checkBeforeFailure=$check}
            if($trace.returnValue3.Count-lt 12){$trace.returnValue3+=Get-GeaStandardMsiAction $Matches[1]}else{$trace.overflow=$true}
        }
        if($line-match '\bCustomAction\s+([A-Za-z0-9_.-]+)\s+returned actual error code (-?[0-9]{1,5})\b') {
            $code=[int]$Matches[2]
            $ca=Get-GeaStandardMsiAction $Matches[1]
            if($ca-eq 'GeaCheckCandidate'){$check=$true;if(!$trace.returnValue3.Count){$trace.checkExecutedBeforeFailure=$true}}
            if($trace.customActions.Count-lt 8){$trace.customActions+=@{action=$ca;code=$code}}else{$trace.overflow=$true}
        }
        if($line-match '(?:\bError +|\bNote: 1: )(1[0-9]{3}|2[0-9]{3})\b') {
            $code=[int]$Matches[1]
            if($code-in @(1303,1304,1305,1307,1309,1310,1314,1321,1327,1330,1335,1401,1402,1404,1406,1603,1618,1619,1620,1625,1638,1708,1719,1721,1722,1723,1904,1925,1926,2203,2502,2503,2727,2762,2869,2911,2932) -and $trace.errors-notcontains $code) { $trace.errors+=$code }
        }
        if($line-match 'access (?:is )?denied|(?:system error|win32 error)[: ]+5\b|0x80070005\b|insufficient privileges|not have sufficient privileges') { $trace.accessDenied=$true }
        if($line-match 'forbidden by system policy|installation is prohibited by system policy|MainEngineThread is returning 1625\b') { $trace.policyRejected=$true }
        if($line-match 'GEA requires Windows Installer rollback|^Property\([SC]\): RollbackDisabled = 1\s*$') { $trace.rollbackDisabled=$true }
        if($line-match 'Rollback:|Executing op: Rollback\(') { $trace.rollbackObserved=$true }
        if($line-match 'MSI_LUA:.*(?:non-admin|limited privileges)|^Property\([SC]\): Privileged = 0\s*$') { $trace.limitedPrivileges=$true }
        if($line-match '\bGEA_FRESH\s*=\s*1\b'){ $trace.fresh=$true }
        if($line-match '\bGEA_READY_BROKER\s*=\s*SynearGEABroker-'){ $trace.brokerPresent=$true }
        if($line-match '\bGEA_OLD_VERSION\s*=\s*0\.2\.0-rc\.2\.20261211\.2\b'){ $trace.legacyMatched=$true }
        if($line-match '\b(?:Error|failed|denied|Note: 1:)\b') {
            $role=if($line-match 'Uninstall GEA Desktop\.exe'){'uninstaller'}elseif($line-match 'GEA Desktop\.exe'){'desktop'}elseif($line-match 'app\.asar'){'archive'}elseif($line-match 'd3dcompiler_47\.dll'){'compiler'}elseif($line-match '\\Windows\\Installer\\'){'msi-cache'}else{$null}
            if($role -and $trace.fileRoles-notcontains $role){$trace.fileRoles+=$role}
        }
        if($line-notmatch '\bAPPLICATIONFOLDER\b'){continue}
        $value=$null
        if($line-match '^Property\(([SC])\): APPLICATIONFOLDER = (.+)$') {
            $value=$Matches[2];$origin=if($Matches[1]-eq 'S'){'server-property'}else{'client-property'}
        } elseif($line-match "PROPERTY CHANGE: (?:Modifying|Adding) APPLICATIONFOLDER property\..*?Its (?:new )?value(?: is|:)\s*'([^']*)'") {
            $value=$Matches[1];$origin='property-change'
        } elseif($line-match 'Dir \(target\):\s*Key:\s*APPLICATIONFOLDER\s*,\s*Object:\s*(.+)$') {
            $value=$Matches[1];$origin='target-directory'
        } elseif($line-match 'Command Line:.*?\bAPPLICATIONFOLDER=(.+?)(?=\s+[A-Za-z_][A-Za-z0-9_]*=|\s*$)') {
            $value=$Matches[1];$origin='command'
        }
        if($null-ne $value) {
            $path=$value.Trim().Trim('"').TrimEnd('\')
            $role=if($OldTarget -and $path-ieq $OldTarget.TrimEnd('\')){'previous'}elseif($Destination -and $path-ieq $Destination.TrimEnd('\')){'destination'}else{'other'}
            if($trace.targets.Count-lt 20){$trace.targets+=@{origin=$origin;target=$role;action=$action}}else{$trace.overflow=$true}
        }
    }
    return $trace
}

function Convert-GeaStandardInstallLogs {
    param([string]$MsiText,[string]$RecoveryText,[string]$OldTarget,[string]$Destination,[IO.TextReader]$MsiReader,[IO.TextReader]$RecoveryReader)
    if(!$MsiReader){$MsiReader=[IO.StringReader]::new($MsiText)}
    if(!$RecoveryReader){$RecoveryReader=[IO.StringReader]::new($RecoveryText)}
    $result=@{nativeMsiCode=$null;innerWrapperMsiCode=$null;coordinatorChildCode=$null;coordinatorCode=$null;effectiveDisableMsi=$null;blockReason='unconfirmed';actualContext='unknown';phase='unknown';progressResult=$null;progressError=$null}
    $result.nativeTrace=Get-GeaStandardMsiTrace $MsiReader $OldTarget $Destination $result
    $recovery=@{stages=@();processes=@();exceptions=@();shortcutEvents=@();unknownLines=0;overflow=$false}
    $result.recoveryTrace=$recovery
    $knownStages=@('installer-source-retained','armed','previous-baseline-verified-snapshot','phase-verifying-files','phase-applying','phase-verifying-registration','phase-verifying-readiness','phase-repairing-shortcuts','phase-committing','phase-readiness-unresolved','phase-postcommit-recovery-blocked',
        'install-start-failed','install-worker-settled','install-wait-timeout','install-worker-unconfirmed','install-engine-unconfirmed','install-budget-exhausted','waiting-for-engine','install-exit','native-msi-result',
        'user-install-unavailable','user-install-target-conflict','user-install-incomplete','system-compiler-untrusted','system-compiler-load-error','installed-pending-reboot',
        'managed-scope-stage','managed-scope-rejected','managed-scope-verified','managed-component','readiness-target','readiness-origin','readiness-process-check','readiness-launched','readiness-process','readiness-executable-invalid','readiness-launch-refused','readiness-duration','readiness-observed','readiness-failed','readiness-stopped','readiness-committed','readiness-observation-unconfirmed','readiness-stop-unconfirmed','readiness-commit-unconfirmed','readiness-process-exited',
        'readiness-dispose','readiness-disposed','readiness-dispose-unconfirmed','readiness-write','readiness-read','readiness-reply','readiness-connect','readiness-request-failed','readiness-response-unconfirmed','readiness-client-timeout','readiness-client-disconnected','readiness-broker-closed','readiness-broker-unresolved','readiness-unresolved',
        'shortcut','shortcut-failed','shortcut-install-failed','launch-update','update-window','window-or-host-not-ready','progress-error','progress-terminal','error','finished')
    $knownErrors=@('UnauthorizedAccessException','IOException','ArgumentException','InvalidDataException','InvalidOperationException','FileNotFoundException','DirectoryNotFoundException','Win32Exception','TimeoutException','SecurityException','COMException','ManagementException','BadImageFormatException')
    $seen=@{}
    while($null-ne ($line=$RecoveryReader.ReadLine())) {
        $stage=$null
        if($line-match '^native-msi-result '){$stage='native-msi-result'}
        elseif($line-cmatch '^\d{4}-\d{2}-\d{2}T\S+ ([a-z0-9-]+)(?: |$)') {
            $label=$Matches[1]
            if($label-in $knownStages -or $label-match '^readiness-(broker-owner|state|prior-owner|process-enumeration|executable|launch|process-time|register|stop-owner|children|owner|connect|read|write)(-complete|-unconfirmed|-timeout)?$') {$stage=$label}
        }
        if($stage){
            if($line-cmatch ' managed-scope-stage (products|package|registration|tables|components|capture)$') { $stage='managed-'+$Matches[1] }
            if($line-cmatch ' managed-scope-rejected (target|unregistered)$') { $stage='managed-rejected-'+$Matches[1] }
            if(!$seen.ContainsKey($stage)){ $seen[$stage]=$true;$recovery.stages+=$stage }
            if($stage-eq 'shortcut' -and $line-cmatch ' shortcut (desktop|menu|source) (legacy|legacy-conflict|failed|retry|custom-preserved|recovered)(?: (missing|verified|target|arguments|directory|icon|description|hotkey|style|legacy-registration|invalid-link|folder-unavailable|occupied|ownership-conflict|changed-during-repair|access-denied|write-error|custom-conflict|unowned-invalid-link|backup-conflict|invalid-source))?$') {
                if($recovery.shortcutEvents.Count-lt 24){$recovery.shortcutEvents+=@{role=$Matches[1];outcome=$Matches[2];reason=$Matches[3]}}else{$recovery.overflow=$true}
            }
            if($line-match ' readiness-process ([0-9]{1,9}) parent-([0-9]{1,9})$'){
                if($recovery.processes.Count-lt 8){$recovery.processes+=@{pid=[int]$Matches[1];parentPid=[int]$Matches[2]}}else{$recovery.overflow=$true}
            }
            if($line-match ' ([A-Za-z0-9]{1,80}Exception)(?: |$)'){
                $kind=if($Matches[1]-cin $knownErrors){$Matches[1]}else{'other'}
                if($recovery.exceptions.Count-lt 8){$recovery.exceptions+=@{stage=$stage;kind=$kind}}else{$recovery.overflow=$true}
            }
        } elseif($line){$recovery.unknownLines++}
        if($line-match '^native-msi-result ([0-9]{1,5}) pid-([0-9]+)') { $result.innerWrapperMsiCode=[int]$Matches[1] }
        if($line-match '^\S+ install-exit ([0-9]{1,5})\s*$') { $result.coordinatorChildCode=[int]$Matches[1] }
        if($line-match '^\S+ finished ([0-9]{1,5})\s*$') { $result.coordinatorCode=[int]$Matches[1] }
        if($line-match '^\S+ progress-terminal ([0-9]{1,5})\s*$') { $result.progressResult=[int]$Matches[1] }
        if($line-match '^\S+ progress-error ([A-Za-z0-9]{1,80}Exception)\s*$') { $result.progressError=if($Matches[1]-cin $knownErrors){$Matches[1]}else{'other'} }
        if($line-match '^\S+ phase-(applying|verifying-files|verifying-registration|verifying-readiness|repairing-shortcuts|committing|postcommit-recovery-blocked|readiness-unresolved)\s*$') { $result.phase=$Matches[1] }
    }
    if($result.nativeMsiCode-eq 1625) {
        $result.blockReason=if($result.effectiveDisableMsi-eq 1){'unmanaged-policy-restriction'}elseif($result.effectiveDisableMsi-eq 2){'all-msi-policy-restriction'}else{'native-policy-rejection-unattributed'}
    }
    return $result
}

function Open-GeaStandardLogBoundary {
    param([string]$Path,[long]$Offset,[Text.Encoding]$Encoding)
    if(![IO.File]::Exists($Path)) { return @{state='missing';reader=[IO.StringReader]::new('')} }
    $stream=[IO.File]::Open($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    try {
        $length=$stream.Length
        if($Offset-lt 0 -or $length-lt $Offset -or ($Encoding.CodePage-eq 1200 -and ($Offset%2 -or $length%2))) {
            $stream.Dispose()
            return @{state='truncated';reader=[IO.StringReader]::new('')}
        }
        $stream.Position=$Offset
        return @{state='observed';reader=[IO.StreamReader]::new($stream,$Encoding,($Offset-eq 0));length=$length}
    } catch { $stream.Dispose();throw }
}

function Read-GeaStandardInstallAttempt {
    param([string]$MsiLog,[string]$RecoveryLog,[hashtable]$Offsets,[string]$OldTarget,[string]$Destination)
    $native=$null;$coordinator=$null
    try {
        $native=Open-GeaStandardLogBoundary $MsiLog $Offsets.msi ([Text.Encoding]::Unicode)
        $coordinator=Open-GeaStandardLogBoundary $RecoveryLog $Offsets.recovery ([Text.Encoding]::UTF8)
        $result=Convert-GeaStandardInstallLogs -MsiReader $native.reader -RecoveryReader $coordinator.reader -OldTarget $OldTarget -Destination $Destination
        foreach($log in @($native,$coordinator)) {
            if($log.state-eq 'observed' -and $log.reader.BaseStream.Length-ne $log.length) { $log.state='changed' }
        }
        $result.logBoundary=@{native=$native.state;coordinator=$coordinator.state}
        return $result
    } finally {
        if($native){$native.reader.Dispose()}
        if($coordinator){$coordinator.reader.Dispose()}
    }
}

function Get-GeaStandardInstallEvidence {
    param([string]$Version,[string]$Manifest,[hashtable]$Offsets,[string]$OldTarget)
    $msiLog=Join-Path $env:TEMP "Synear-GEA-$Version.log"
    $recoveryLog=Join-Path $env:TEMP "Synear-GEA-$Version-recovery.log"
    $destination=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'GEA-Desktop'
    $result=Read-GeaStandardInstallAttempt $msiLog $recoveryLog $Offsets $OldTarget $destination
    $result.msiLogPresent=[IO.File]::Exists($msiLog)
    $result.recoveryLogPresent=[IO.File]::Exists($recoveryLog)
    $result.policy=@{}
    foreach($scope in @('HKLM','HKCU')) {
        foreach($name in @('DisableMSI','DisableUserInstalls','AlwaysInstallElevated')) {
            try {
                $key=Get-ItemProperty -LiteralPath ($scope+':\Software\Policies\Microsoft\Windows\Installer') -ErrorAction Stop
                $value=$key.$name
                $result.policy[$scope+'-'+$name]=if($null-eq $value){@{state='absent'}}elseif($value-is [int]){@{state='present';value=$value}}else{@{state='invalid-type'}}
            } catch [Management.Automation.ItemNotFoundException] { $result.policy[$scope+'-'+$name]=@{state='absent'} }
            catch { $result.policy[$scope+'-'+$name]=@{state='unreadable';error=(Get-GeaStandardCaseFailure 'installer-policy' $_)} }
        }
    }
    $package=Join-Path (Split-Path $Manifest) "Synear-GEA-$Version.msi"
    $result.package=@{exists=[IO.File]::Exists($package)}
    if($result.package.exists) {
        $engine=$null;$database=$null;$summary=$null
        try {
            $engine=New-Object -ComObject WindowsInstaller.Installer
            $database=$engine.OpenDatabase($package,0)
            $summary=$database.SummaryInformation(0)
            $word=[int]$summary.Property(15)
            $result.package.summaryWordCount=$word
            $result.package.limitedPrivileges=([bool]($word-band 8))
            foreach($name in @('ALLUSERS','MSIINSTALLPERUSER')) {
                $view=$database.OpenView("SELECT ``Value`` FROM ``Property`` WHERE ``Property`` = '"+$name+"'")
                try { $null=$view.Execute();$row=$view.Fetch();$value=if($row){[string]$row.StringData(1)}else{''};$result.package[$name]=if($value-in @('','0','1','2')){$value}else{'invalid'} }
                finally { if($row){$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($row)};$null=$view.Close();$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($view) }
            }
        } catch { $result.package.error=Get-GeaStandardCaseFailure 'package-summary' $_ }
        finally { foreach($item in @($summary,$database,$engine)){if($item){$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($item)}} }
    }
    $pending=Get-ItemProperty -LiteralPath 'HKCU:\Software\Synear GEA\PendingUpdate' -ErrorAction SilentlyContinue
    $result.migration=@{selected=![string]::IsNullOrEmpty($pending.MigrationTarget);targetMatchesUserDestination=($pending.MigrationTarget-ieq $destination);originPresent=![string]::IsNullOrEmpty($pending.MigrationOrigin);prepared=($pending.MigrationPrepared-eq '1');activeWorkerPresent=![string]::IsNullOrEmpty($pending.ActiveWorker)}
    return $result
}

function Test-GeaStandardPhysicalTree {
    param([Parameter(Mandatory)][string]$Path)
    for($item=[IO.Path]::GetFullPath($Path);$item;$item=Split-Path $item) {
        $entry=Get-Item -LiteralPath $item -Force -ErrorAction Stop
        if(!$entry.PSIsContainer -or ($entry.Attributes-band [IO.FileAttributes]::ReparsePoint)) { throw 'fixture-directory-not-physical' }
    }
    return $true
}

function Set-GeaStandardCaseStage {
    param($Result,[string]$Stage)
    if($Result.caseStages.Count -and $Result.caseStages[-1].status-eq 'entered') { $Result.caseStages[-1].status='completed' }
    $Result.caseStage=$Stage
    $Result.caseStages+=@{stage=$Stage;status='entered'}
}

function Get-GeaStandardCaseFailure {
    param([string]$Stage,$ErrorRecord)
    $exception=$ErrorRecord.Exception
    for($depth=0;$depth-lt 8 -and $exception.InnerException;$depth++) { $exception=$exception.InnerException }
    $value=@{stage=$Stage;errorType=$exception.GetType().Name;errorCode=$exception.HResult;line=[int]$ErrorRecord.InvocationInfo.ScriptLineNumber;category=[string]$ErrorRecord.CategoryInfo.Category}
    if($exception-is [ComponentModel.Win32Exception]) { $value.nativeErrorCode=$exception.NativeErrorCode }
    $value.kind=if($exception-is [UnauthorizedAccessException]){'access-denied'}elseif($exception-is [IO.FileNotFoundException] -or $exception-is [IO.DirectoryNotFoundException] -or $exception-is [Management.Automation.ItemNotFoundException]){'path-not-found'}elseif($exception-is [TimeoutException]){'timeout'}elseif($exception-is [Runtime.InteropServices.COMException]){'com'}elseif($exception-is [ComponentModel.Win32Exception]){'native'}else{'observation'}
    return $value
}

function Test-GeaWin11MediaContract {
    param([Collections.IDictionary]$Manifest,[string]$Root,[Collections.IDictionary]$Machine)
    if($Manifest.schema-ne 'gea-win11-normal/v1' -or $Manifest.intent-ne 'normal-no-cut-no-reboot' -or
        $Manifest.repository-ne 'CleverC2200/dsh-gea-plugin' -or $Manifest.ref-ne 'codex/gea-360-signed-1215' -or
        $Manifest.bootstrapUser-ne 'GeaSetup' -or $Manifest.head-cnotmatch '^[a-f0-9]{40}$' -or
        $Manifest.productSource-ne '77dde93b3f11f010a0d7a1c6c770ab549a9acba3' -or
        [string]$Manifest.run-notmatch '^[0-9]+$' -or [string]$Manifest.attempt-notmatch '^[0-9]+$' -or
        $Manifest.nonce-cnotmatch '^[a-f0-9]{32}$' -or $Manifest.version-notmatch '^0\.2\.0-rc\.2\.[0-9]{8}\.[0-9]+$') { throw 'win11-media-contract-invalid' }
    $uuid=[guid]::ParseExact($Manifest.vmId,'D')
    if($Machine.x64-ne $true -or $Machine.productType-ne 1 -or [int]$Machine.build-lt 22000 -or $Machine.caption-notmatch 'Windows 11' -or
        $Machine.name-ne 'GEA-VM' -or $Machine.manufacturer-ne 'QEMU' -or $Machine.model-ne 'GEA-WIN11-NORMAL' -or
        [guid]$Machine.vmId-ne $uuid -or $Machine.serial-ne ('GEA-WIN11-'+$Manifest.nonce)) { throw 'win11-dedicated-guest-unconfirmed' }
    $roles=@{}
    $names=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach($row in $Manifest.files) {
        if($row.role-notin @('guest','standard','candidate','manifest','msi','baseline','pwsh','pwsh-resource','metadata','bootstrap') -or
            $row.sha256-cnotmatch '^[a-f0-9]{64}$' -or $row.path-match '[:\\]' -or [IO.Path]::IsPathRooted($row.path) -or
            @($row.path-split '/' | Where-Object { !$_ -or $_-in @('.','..') }).Count -or !$names.Add($row.path)) { throw 'win11-media-file-invalid' }
        $path=Join-Path $Root $row.path
        if($null-ne $row.bytes -and (($row.bytes-isnot [int] -and $row.bytes-isnot [long]) -or $row.bytes-lt 0 -or [IO.FileInfo]::new($path).Length-ne $row.bytes)) { throw 'win11-media-length-mismatch' }
        if(![IO.File]::Exists($path) -or (Get-Item -LiteralPath $path -Force).Attributes-band [IO.FileAttributes]::ReparsePoint -or
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash-ine $row.sha256) { throw 'win11-media-digest-mismatch' }
        $null=Test-GeaStandardPhysicalTree (Split-Path $path)
        if($row.role-ne 'pwsh-resource') {
            if($roles.ContainsKey($row.role)) { throw 'win11-media-role-ambiguous' }
            $roles[$row.role]=$path
        } elseif(!$row.path.StartsWith('pwsh/',[StringComparison]::OrdinalIgnoreCase)) { throw 'win11-runtime-path-invalid' }
    }
    foreach($role in @('guest','standard','candidate','manifest','msi','baseline','pwsh','bootstrap')) { if(!$roles.ContainsKey($role)) { throw 'win11-media-role-missing' } }
    if([IO.Path]::GetFileName($roles.bootstrap)-ne 'normal-launch.cmd') { throw 'win11-bootstrap-name-invalid' }
    if($roles.metadata -and [IO.Path]::GetFileName($roles.metadata)-ne 'prepared.json') { throw 'win11-metadata-name-invalid' }
    foreach($file in Get-ChildItem -LiteralPath $Root -Recurse -File -Force) {
        $relative=[IO.Path]::GetRelativePath($Root,$file.FullName).Replace('\','/')
        if($relative-ne 'manifest.json' -and !$names.Contains($relative)) { throw 'win11-media-unbound-file' }
    }
    return @{head=$Manifest.head;run=[string]$Manifest.run;attempt=[string]$Manifest.attempt;nonce=$Manifest.nonce;version=$Manifest.version;roles=$roles;osBuild=[int]$Machine.build;caseRoot=('C:\GEA-Win11Cases\'+$Manifest.nonce)}
}

function Copy-GeaWin11UpdateCandidate {
    param([Collections.IDictionary]$Guest,[string]$MediaRoot,[string]$LocalRoot,[Collections.IDictionary]$Facts)
    $manifest=Join-Path $MediaRoot 'manifest.json'
    if((Get-FileHash -LiteralPath $manifest).Hash-ine $Guest.mediaHash) { throw 'win11-candidate-media-mismatch' }
    $inputFiles=(Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json -AsHashtable).files
    $rows=@($inputFiles | Where-Object { $_.role-eq 'candidate' -or $_.path-eq 'candidate/replay.exe' })
    if($rows.Count-ne 1 -or $rows[0].role-cne 'candidate' -or $rows[0].path-cne 'candidate/replay.exe' -or
        $rows[0].bytes-isnot [long] -or $rows[0].bytes-le 0 -or $rows[0].sha256-cnotmatch '^[a-f0-9]{64}$') { throw 'win11-candidate-role-invalid' }
    $row=$rows[0]
    $source=Join-Path $MediaRoot $row.path
    $item=Get-Item -LiteralPath $source -Force
    if($source-ine $Guest.roles.candidate -or $item.Attributes-band [IO.FileAttributes]::ReparsePoint -or
        $item.Length-ne $row.bytes -or (Get-FileHash -LiteralPath $source).Hash-ine $row.sha256) { throw 'win11-candidate-source-invalid' }
    $drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($LocalRoot))
    if($drive.DriveType-ne [IO.DriveType]::Fixed -or ($IsWindows -and $drive.DriveFormat-cne 'NTFS')) { throw 'win11-candidate-fixed-drive-required' }
    $null=Test-GeaStandardPhysicalTree $LocalRoot
    $cache=Join-Path $LocalRoot 'synear-gea-desktop-updater'
    if(!(Test-Path -LiteralPath $cache)) { $null=New-Item -ItemType Directory -Path $cache }
    $null=Test-GeaStandardPhysicalTree $cache
    $pending=Join-Path $cache 'pending'
    if(Test-Path -LiteralPath $pending) { throw 'win11-candidate-cache-occupied' }
    $null=New-Item -ItemType Directory -Path $pending
    $null=Test-GeaStandardPhysicalTree $pending
    $target=Join-Path $pending 'replay.exe'
    [IO.File]::Copy($source,$target,$false)
    $copy=Get-Item -LiteralPath $target -Force
    if($copy.Attributes-band [IO.FileAttributes]::ReparsePoint -or $copy.IsReadOnly-ne $item.IsReadOnly -or
        @(Get-ChildItem -LiteralPath $pending -Force).Count-ne 1) { throw 'win11-candidate-metadata-invalid' }
    if($IsWindows) {
        $streams=@(Get-Item -LiteralPath $target -Stream * -ErrorAction Stop)
        if($streams.Count-ne 1 -or $streams[0].Stream-cne ':$DATA') { throw 'win11-candidate-stream-invalid' }
    }
    if($copy.Length-ne $row.bytes -or (Get-FileHash -LiteralPath $target).Hash-ine $row.sha256 -or
        (Get-FileHash -LiteralPath $source).Hash-ine $row.sha256 -or (Get-FileHash -LiteralPath $manifest).Hash-ine $Guest.mediaHash) { throw 'win11-candidate-copy-invalid' }
    $Facts.candidateFixedDrive=$true
    $Facts.candidateMediaMatched=$true
    $Facts.candidateMetadataPreserved=$true
    return $target
}

function Assert-GeaWin11NormalSuccess {
    param($Evidence)
    if($Evidence.status-ne 'passed' -or $Evidence.scope-ne 'unsigned-small-fixture-standard-user' -or
        $Evidence.observer.complete-isnot [bool] -or !$Evidence.observer.complete -or $Evidence.observer.errors.Count -or
        $Evidence.startup.stderrKind-cne 'none' -or $Evidence.startup.nativeWorkerStderrKind-cne 'none' -or
        $Evidence.user.isAdmin-isnot [bool] -or $Evidence.user.isAdmin -or $Evidence.user.isElevated-isnot [bool] -or $Evidence.user.isElevated -or
        $Evidence.user.integrity-ne 8192 -or $Evidence.user.elevationType-ne 1 -or
        @($Evidence.writeProbes).Count-ne 3 -or @($Evidence.writeProbes | Where-Object result -ne 'access-denied').Count -or
        $Evidence.manifest.status-ne 'matched' -or $Evidence.manifest.expected-le 0 -or $Evidence.manifest.matched-ne $Evidence.manifest.expected -or
        $Evidence.windowHostStatus-ne 'version-and-owner-confirmed-ready' -or
        $Evidence.cleanup.account-ne 'removed' -or $Evidence.cleanup.reason-ne 'verified-installer-terminal' -or
        $Evidence.pending.exists-isnot [bool] -or $Evidence.pending.exists -or !$Evidence.installation.terminalVerified) { throw 'win11-success-evidence-incomplete' }
    foreach($name in @('candidateFixedDrive','candidateMediaMatched','candidateMetadataPreserved','oldPreserved','userDataPreserved','registeredVersionMatches','actualTargetMatches','msiMainTargetMatches','originalEntriesMatch','readyConfirmed','normalExitConfirmed')) {
        if($Evidence.caseFacts[$name]-isnot [bool] -or !$Evidence.caseFacts[$name]) { throw 'win11-success-fact-unconfirmed' }
    }
    foreach($name in @('nativeMsiCode','innerWrapperMsiCode','coordinatorChildCode','coordinatorCode')) {
        $value=$Evidence.installerEvidence[$name]
        if(($value-isnot [int] -and $value-isnot [long]) -or $value-ne 0) { throw 'win11-installer-code-unconfirmed' }
    }
    foreach($name in @('normalExit','originalShortcut','sameUser','host','window')) { if($Evidence.coldReopen[$name]-isnot [bool] -or !$Evidence.coldReopen[$name]) { throw 'win11-cold-reopen-unconfirmed' } }
    $parsed=[datetime]::MinValue
    if($Evidence.coldReopen.versionFiles-ne 'matched' -or $Evidence.coldReopen.pid-eq $Evidence.coldReopen.priorPid -or ![datetime]::TryParse($Evidence.coldReopen.createdUtc,[ref]$parsed)) { throw 'win11-cold-instance-unconfirmed' }
    return $true
}

function Get-GeaWin11MediaAdmission {
    param([string]$Media)
    if(!$IsWindows) { throw 'win11-guest-only' }
    $root=[IO.Path]::GetFullPath($Media)
    $drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
    if($drive.DriveType-ne [IO.DriveType]::CDRom -or $drive.VolumeLabel-ne 'GEA_WIN11' -or $root.TrimEnd('\')-ine $drive.RootDirectory.FullName.TrimEnd('\')) { throw 'win11-readonly-media-required' }
    $mediaHash=(Get-FileHash -LiteralPath (Join-Path $root 'manifest.json')).Hash
    if($drive.DriveFormat-cne 'CDFS' -or (Get-ExecutionPolicy)-ne 'RemoteSigned' -or (Get-ExecutionPolicy -Scope Process)-eq 'Bypass') { throw 'win11-policy-or-source-unconfirmed' }
    $manifest=Get-Content -LiteralPath (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json -AsHashtable
    $os=Get-CimInstance Win32_OperatingSystem
    $computer=Get-CimInstance Win32_ComputerSystem
    $product=Get-CimInstance Win32_ComputerSystemProduct
    $admission=Test-GeaWin11MediaContract $manifest $root @{productType=$os.ProductType;build=$os.BuildNumber;caption=$os.Caption;name=$computer.Name;manufacturer=$computer.Manufacturer;model=$computer.Model;vmId=$product.UUID;serial=$product.IdentifyingNumber;x64=([Environment]::Is64BitOperatingSystem -and [Environment]::Is64BitProcess)}
    $homePath=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) ('GEA Win11-'+$admission.nonce)
    $null=Test-GeaStandardPhysicalTree $homePath
    $streams=@(Get-Item -LiteralPath $PSCommandPath -Stream * -ErrorAction Stop)
    if($PSCommandPath-ine (Join-Path $homePath '360-standard-user.ps1') -or (Get-Item -LiteralPath $PSCommandPath -Force).Attributes-band [IO.FileAttributes]::ReparsePoint -or
        $streams.Count-ne 1 -or $streams[0].Stream-cne ':$DATA' -or $admission.roles.standard-ine (Join-Path $root '360-standard-user.ps1')) { throw 'win11-script-placement-invalid' }
    $admission.mediaHash=$mediaHash
    if((Get-FileHash -LiteralPath $admission.roles.baseline).Hash-ine '4da1a93dff20142897ecdf4d7030a552bbb2a48395515209fa96cecab38df283' -or
        (Get-FileHash -LiteralPath $PSCommandPath).Hash-ine (Get-FileHash -LiteralPath $admission.roles.standard).Hash) { throw 'win11-baseline-or-script-untrusted' }
    return $admission
}

function Invoke-GeaStandardUserCase {
    param([Parameter(Mandatory)][string]$CaseRoot,[Parameter(Mandatory)][string]$OldTarget,[Parameter(Mandatory)][string]$CandidateSource,[Parameter(Mandatory)][string]$ExpectedVersion,[Parameter(Mandatory)][string]$Manifest,[Parameter(Mandatory)][string]$DesktopShortcut,[Parameter(Mandatory)][string]$ProgramsShortcut,[switch]$SyntheticUser,[string]$SeedBaselineSource,[int]$TimeoutSeconds=240,[string]$GuestMedia)
    $ErrorActionPreference='Stop'
    $result=New-GeaStandardResult
    $guest=$null
    if($GuestMedia) {
        try { $guest=Get-GeaWin11MediaAdmission $GuestMedia } catch { $result.reason='dedicated-win11-media-unconfirmed';return $result }
        if($SyntheticUser -and $guest.mediaHash-ine $env:GEA_BOOT_MEDIA) { $result.reason='win11-case-inputs-unbound';return $result }
        if($CandidateSource-ine $guest.roles.candidate -or $Manifest-ine $guest.roles.manifest -or $SeedBaselineSource-ine $guest.roles.baseline -or $ExpectedVersion-ne $guest.version) { $result.reason='win11-case-inputs-unbound';return $result }
        if($SyntheticUser -and ([Security.Principal.WindowsIdentity]::GetCurrent().Name-notmatch '\\GeaSetup$' -or
            ![Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))) { $result.reason='win11-bootstrap-identity-required';return $result }
    } else {
    if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_REPOSITORY -ne 'CleverC2200/dsh-gea-plugin' -or $env:GITHUB_REF_NAME -ne 'codex/gea-360-signed-1215' -or $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch' -or $env:GITHUB_ACTOR -ne 'CleverC2200' -or $env:GITHUB_TRIGGERING_ACTOR -ne 'CleverC2200' -or $env:CASE -ne 'committed' -or $env:GEA_WINDOWS_SIGNED -ne '0') { return $result }
    }
    if ($TimeoutSeconds -lt 1 -or $TimeoutSeconds -gt 600) { throw 'invalid-standard-user-timeout' }
    if ($SyntheticUser) {
        $account=$null
        $secret=$null
        $observerLaunchRequested=$false
        $receiptVerified=$false
        $child=$null
        $clock=[Diagnostics.Stopwatch]::StartNew()
        $observation=New-GeaStandardObserver
        $result.observer=$observation
        try {
            Set-GeaStandardObserverStage $observation $clock 'preflight'
            if (!(Get-Command New-LocalUser -ErrorAction SilentlyContinue)) { $result.reason='local-account-command-unavailable'; return $result }
            $allowedRoot=if($guest){(Split-Path $guest.caseRoot)+'\'}else{[IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')+'\'}
            if($guest -and $CaseRoot-ine $guest.caseRoot) { $result.reason='win11-case-root-unbound';return $result }
            if (![IO.Path]::GetFullPath($CaseRoot).StartsWith($allowedRoot,[StringComparison]::OrdinalIgnoreCase)) { $result.reason='case-root-outside-runner-temp';return $result }
            for($item=(Split-Path $CaseRoot);$item;$item=Split-Path $item) {
                if (!(Test-Path -LiteralPath $item) -or ((Get-Item -LiteralPath $item -Force).Attributes-band [IO.FileAttributes]::ReparsePoint)) { $result.reason='case-root-parent-not-physical';return $result }
            }
            if (Test-Path -LiteralPath $CaseRoot) { $result.reason='case-root-occupied'; return $result }
            $null=New-Item -ItemType Directory -Path $CaseRoot
            Set-GeaStandardObserverStage $observation $clock 'account'
            $name='GeaT6'+[guid]::NewGuid().ToString('N').Substring(0,12)
            $secret=[Security.SecureString]::new()
            foreach($c in ('G!a9'+[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48))).ToCharArray()) { $secret.AppendChar($c) }
            $secret.MakeReadOnly()
            $account=New-LocalUser -Name $name -Password $secret -Description "GEA isolated unsigned $($env:GITHUB_RUN_ID)/$($env:GITHUB_RUN_ATTEMPT)" -AccountExpires ([datetime]::Now.AddHours(1))
            if(!@(Get-LocalGroupMember -SID 'S-1-5-32-545' | Where-Object { $_.SID.Value-eq $account.SID.Value }).Count) {
                Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $account
            }
            Set-GeaStandardObserverStage $observation $clock 'request'
            $request=Join-Path $CaseRoot 'request.json'
            $script=$PSCommandPath
            if(!$guest) {
                $script=Join-Path $CaseRoot '360-standard-user.ps1'
                Copy-Item -LiteralPath $PSCommandPath -Destination $script
            }
            $arguments=@{CaseRoot=$CaseRoot;OldTarget=$OldTarget;CandidateSource=$CandidateSource;ExpectedVersion=$ExpectedVersion;Manifest=$Manifest;DesktopShortcut=$DesktopShortcut;ProgramsShortcut=$ProgramsShortcut;SeedBaselineSource=$SeedBaselineSource;TimeoutSeconds=$TimeoutSeconds;GuestMedia=$GuestMedia}
            @{sid=$account.SID.Value;arguments=$arguments;sourceHash=(Get-FileHash -LiteralPath $CandidateSource).Hash;manifestHash=(Get-FileHash -LiteralPath $Manifest).Hash;run=if($guest){$guest.run}else{$env:GITHUB_RUN_ID};head=if($guest){$guest.head}else{$env:GITHUB_SHA};mediaHash=$guest.mediaHash;sourceKind=if($guest){'win11-normal'}else{'hosted'};baselineHash=if($SeedBaselineSource){(Get-FileHash -LiteralPath $SeedBaselineSource).Hash}} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $request
            $expectedScript=if($guest){$guest.roles.standard}else{$PSCommandPath}
            $result.launch=@{executableExists=[IO.File]::Exists((Join-Path $PSHOME 'pwsh.exe'));scriptExists=[IO.File]::Exists($script);requestExists=[IO.File]::Exists($request);scriptHashMatches=((Get-FileHash -LiteralPath $script).Hash-eq (Get-FileHash -LiteralPath $expectedScript).Hash)}
            if(!$result.launch.executableExists -or !$result.launch.scriptExists -or !$result.launch.requestExists -or !$result.launch.scriptHashMatches) { throw 'synthetic-launch-inputs-unconfirmed' }
            $stdout=Join-Path $CaseRoot 'child-startup.stdout'
            $stderr=Join-Path $CaseRoot 'child-startup.stderr'
            $credential=[pscredential]::new("$env:COMPUTERNAME\$name",$secret)
            Set-GeaStandardObserverStage $observation $clock 'launch'
            $observerLaunchRequested=$true
            $child=Start-Process -FilePath (Join-Path $PSHOME 'pwsh.exe') -ArgumentList @('-NoProfile','-File',('"'+$script+'"'),'-ChildRequest',('"'+$request+'"')) -Credential $credential -LoadUserProfile -UseNewEnvironment:([bool]$guest) -WorkingDirectory $CaseRoot -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
            Set-GeaStandardObserverStage $observation $clock 'wait'
            $observation.budget=Get-GeaStandardObserverBudget $TimeoutSeconds ([bool]$guest)
            try { $observation.waitCompleted=$child.WaitForExit($observation.budget.credentialMs) }
            catch { Add-GeaStandardObserverFailure $observation $_ }
            Set-GeaStandardObserverStage $observation $clock 'exit'
            try { if($child.HasExited) { $result.workerExit=$child.ExitCode } }
            catch { Add-GeaStandardObserverFailure $observation $_ }
            $receipt=$null
            Set-GeaStandardObserverStage $observation $clock 'profile'
            try {
                $profile=(Get-ItemProperty -LiteralPath "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($account.SID.Value)").ProfileImagePath
                $receiptRun=if($guest){$guest.run}else{$env:GITHUB_RUN_ID}
                $directory=Join-Path $profile "AppData\Local\GEA-T6env\$receiptRun"
                $null=Test-GeaStandardPhysicalTree $directory
                $receipt=Join-Path $directory 'result.json'
            } catch { Add-GeaStandardObserverFailure $observation $_ }
            $result=Read-GeaStandardObserverResult $result $clock $stdout $stderr $receipt
            $receiptVerified=$observation.complete
            return $result
        } catch {
            Add-GeaStandardObserverFailure $observation $_
            $result.status='failed';$result.reason='synthetic-standard-worker-failed';$result.errorCode=$_.Exception.HResult
            return $result
        } finally {
            if($account) {
                Set-GeaStandardObserverStage $observation $clock 'cleanup'
                $observerExited=$false
                try {
                    $observerExited=($null-ne $child -and $child.HasExited)
                    if($observerExited -and $null-eq $result.workerExit) { $result.workerExit=$child.ExitCode }
                } catch { Add-GeaStandardObserverFailure $observation $_;$receiptVerified=$false }
                $decision=Get-GeaStandardCleanupDecision -Evidence $result -ObserverLaunched $observerLaunchRequested -ObserverExited $observerExited -ReceiptVerified $receiptVerified
                if(!$decision.remove) { $result.cleanup=@{account='retained-unresolved';profile='retained';reason=$decision.reason} }
                else {
                    try { Remove-LocalUser -SID $account.SID;$result.cleanup=@{account='removed';profile='retained';reason=$decision.reason} }
                    catch { Add-GeaStandardObserverFailure $observation $_;$result.cleanup=@{account='failed';profile='retained'};$result.status='failed';$result.reason='synthetic-account-cleanup-failed' }
                }
            }
            if ($secret) { $secret.Dispose() }
            Set-GeaStandardObserverStage $observation $clock 'finished'
        }
    }
    try {
        Set-GeaStandardCaseStage $result 'identity-token'
        $token=Get-GeaStandardToken
        $admin=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        $result.user=@{sid='current-case-user';isAdmin=$admin;isElevated=$token.isElevated;sessionId=$token.sessionId;integrity=$token.integrity;elevationType=$token.elevationType}
        if ($admin -or $token.isElevated -or $token.integrity -ne 8192 -or $token.elevationType -ne 1) { $result.reason='genuine-standard-user-required';return $result }
        Set-GeaStandardCaseStage $result 'input-readability'
        if (![IO.File]::Exists($CandidateSource) -or ![IO.File]::Exists($Manifest)) { $result.reason='candidate-input-unreadable';return $result }
        foreach($entry in @(@{file=$CandidateSource;fact='candidateReadable'},@{file=$Manifest;fact='manifestReadable'},@{file=$PSCommandPath;fact='scriptReadable'})) {
            $readProbe=[IO.File]::OpenRead($entry.file)
            try { $result.caseFacts[$entry.fact]=$readProbe.CanRead } finally { $readProbe.Dispose() }
        }
        $result.caseFacts.requiredCommandsAvailable=(@('Get-CimInstance','Get-Acl','Set-Acl','Start-Process','Get-Item') | Where-Object { !(Get-Command $_ -ErrorAction SilentlyContinue) }).Count-eq 0
        if(!$result.caseFacts.requiredCommandsAvailable) { throw 'standard-worker-command-unavailable' }
        Set-GeaStandardCaseStage $result 'temporary-directory'
        $result.caseFacts.tempPhysical=Test-GeaStandardPhysicalTree $env:TEMP
        $probe=Join-Path $env:TEMP ('gea-write-probe-'+[guid]::NewGuid().ToString('N'))
        try {
            $stream=[IO.File]::Open($probe,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
            try { $stream.WriteByte(1);$stream.Flush();$result.caseFacts.tempWritable=$stream.CanWrite } finally { $stream.Dispose() }
        } finally { if([IO.File]::Exists($probe)) { [IO.File]::Delete($probe) } }
        if ($SeedBaselineSource) {
            Set-GeaStandardCaseStage $result 'baseline-input'
            if ([Security.Principal.WindowsIdentity]::GetCurrent().Name-notmatch '\\GeaT6[a-f0-9]{12}$') { $result.reason='owned-synthetic-fixture-required';return $result }
            if (![IO.File]::Exists($SeedBaselineSource)) { $result.reason='baseline-input-unreadable';return $result }
            $readProbe=[IO.File]::OpenRead($SeedBaselineSource)
            try { $result.caseFacts.baselineReadable=$readProbe.CanRead } finally { $readProbe.Dispose() }
            $caseRun=if($guest){$guest.run}else{$env:GITHUB_RUN_ID}
            $OldTarget=Join-Path $env:LOCALAPPDATA "GEA-T6env\$caseRun\predecessor"
            if (Test-Path -LiteralPath $OldTarget) { $result.reason='baseline-target-occupied';return $result }
            Set-GeaStandardCaseStage $result 'baseline-directory'
            $parent=Split-Path $OldTarget
            $null=New-Item -ItemType Directory -Path $parent -Force
            $result.caseFacts.profileTreePhysical=Test-GeaStandardPhysicalTree $parent
            Set-GeaStandardCaseStage $result 'baseline-start'
            $result.installation.baseline='starting'
            $baseline=Start-Process -FilePath $SeedBaselineSource -ArgumentList ('/S /D='+$OldTarget) -PassThru
            Set-GeaStandardCaseStage $result 'baseline-wait'
            if (!$baseline.WaitForExit($TimeoutSeconds*1000)) { $result.status='unknown';$result.reason='baseline-installer-pending';return $result }
            $result.caseFacts.baselineExitCode=$baseline.ExitCode
            if ($baseline.ExitCode-ne 0) { $result.reason='baseline-install-failed';return $result }
            $DesktopShortcut=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
            $ProgramsShortcut=Join-Path ([Environment]::GetFolderPath('Programs')) 'Synear GEA.lnk'
            Set-GeaStandardCaseStage $result 'baseline-snapshot'
            $seed=Get-GeaStandardSnapshot $OldTarget $DesktopShortcut $ProgramsShortcut
            $result.baseline=@{version=$seed.registration.hkcu.version;type=if($seed.registration.msi.Count){'msi'}else{'legacy-nsis'};sha256=(Get-FileHash -LiteralPath $SeedBaselineSource).Hash;target=$OldTarget;permissionModel='same-standard-account-owned-fixture-write-denied'}
            $location=$seed.registration.hkcu.location
            if (!$location) { $location=$seed.registration.hkcu.legacyLocation }
            if ($location.TrimEnd('\')-ine $OldTarget.TrimEnd('\') -or @($seed.hashes | Where-Object { !$_.exists }).Count -or @($seed.shortcuts | Where-Object { !$_.exists -or $_.target-ine (Join-Path $OldTarget 'GEA Desktop.exe') }).Count) { $result.reason='baseline-entry-or-registration-mismatch';return $result }
            $result.installation.baseline='settled'
            Set-GeaStandardCaseStage $result 'baseline-user-data'
            $sentinel=Join-Path $OldTarget 'gea-synthetic-user-data.txt'
            [IO.File]::WriteAllText($sentinel,'GEA T6 synthetic preserved user data')
            $result.baseline.userDataHash=(Get-FileHash -LiteralPath $sentinel).Hash
            $result.baseline.version=if($seed.registration.hkcu.version){$seed.registration.hkcu.version}else{$seed.registration.hkcu.legacyVersion}
            Set-GeaStandardCaseStage $result 'baseline-acl'
            $items=@(Get-Item -LiteralPath $OldTarget -Force)+@(Get-ChildItem -LiteralPath $OldTarget -Recurse -Force)
            if (@($items | Where-Object { $_.Attributes-band [IO.FileAttributes]::ReparsePoint }).Count) { throw 'fixture-reparse-point' }
            $permission=[Security.AccessControl.FileSystemRights]::Write -bor [Security.AccessControl.FileSystemRights]::Delete -bor [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor [Security.AccessControl.FileSystemRights]::ChangePermissions -bor [Security.AccessControl.FileSystemRights]::TakeOwnership
            $result.caseFacts.aclTotal=$items.Count
            $result.caseFacts.aclApplied=0
            foreach($item in $items) {
                $acl=Get-Acl -LiteralPath $item.FullName
                $rule=[Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($token.sid),$permission,[Security.AccessControl.AccessControlType]::Deny)
                $acl.AddAccessRule($rule)
                Set-Acl -LiteralPath $item.FullName -AclObject $acl
                $result.caseFacts.aclApplied++
            }
        }
        Set-GeaStandardCaseStage $result 'preinstall-snapshot'
        $before=Get-GeaStandardSnapshot $OldTarget $DesktopShortcut $ProgramsShortcut
        $result.oldHashes=$before.hashes
        $result.registration=@{before=$before.registration;after=$null}
        $result.shortcuts=@{before=$before.shortcuts;after=$null}
        Set-GeaStandardCaseStage $result 'actual-write-probes'
        $result.writeProbes=@(foreach($row in $before.hashes) {
            $outcome='missing'
            $probeError=$null
            if ($row.exists) {
                try { $stream=[IO.File]::Open((Join-Path $OldTarget $row.file),[IO.FileMode]::Open,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite);$stream.Dispose();$outcome='writable' }
                catch [UnauthorizedAccessException] { $outcome='access-denied';$probeError=Get-GeaStandardCaseFailure 'actual-write-probes' $_ }
                catch { $outcome='unknown';$probeError=Get-GeaStandardCaseFailure 'actual-write-probes' $_ }
            }
            @{file=$row.file;result=$outcome;error=$probeError}
        })
        if (@($result.writeProbes | Where-Object result -ne 'access-denied').Count) { $result.reason='old-target-not-proven-unwritable';return $result }
        Set-GeaStandardCaseStage $result 'interactive-desktop'
        $desktop=[GeaStandardToken]::Desktop()
        $result.windowHost=@{status='not-run';interactive=[Environment]::UserInteractive;session=$token.sessionId;desktop=@{station=$desktop[0];name=$desktop[1];inputAccess=$desktop[2];errorCode=$desktop[3]};processes=@()}
        $started=[datetime]::UtcNow
        Set-GeaStandardCaseStage $result 'candidate-start'
        $logOffsets=@{}
        foreach($entry in @(@{key='msi';name="Synear-GEA-$ExpectedVersion.log"},@{key='recovery';name="Synear-GEA-$ExpectedVersion-recovery.log"})) {
            $logPath=Join-Path $env:TEMP $entry.name
            $logOffsets[$entry.key]=if([IO.File]::Exists($logPath)){[IO.FileInfo]::new($logPath).Length}else{0L}
        }
        $result.caseFacts.logBoundaryCaptured=$true
        if($guest) {
            $CandidateSource=Copy-GeaWin11UpdateCandidate $guest $GuestMedia ([Environment]::GetFolderPath('LocalApplicationData')) $result.caseFacts
        }
        $result.installation.candidate='starting'
        $worker=Start-Process -FilePath $CandidateSource -ArgumentList '--updated /S --force-run' -PassThru
        $result.wrapper=@{pid=$worker.Id;createdUtc=$worker.StartTime.ToUniversalTime().ToString('o');sha256=(Get-FileHash -LiteralPath $CandidateSource).Hash;exited=$false}
        try {
            $identity=Get-GeaStandardToken $worker.Id
            $result.wrapper.token=@{sameUser=($identity.sid-eq $token.sid);sameSession=($identity.sessionId-eq $token.sessionId);isElevated=$identity.isElevated;integrity=$identity.integrity}
        } catch { $result.wrapper.token=@{status='query-unavailable'};$result.caseFacts.wrapperTokenError=Get-GeaStandardCaseFailure 'candidate-token' $_ }
        Set-GeaStandardCaseStage $result 'candidate-observation'
        $timer=[Diagnostics.Stopwatch]::StartNew()
        $observed=@{}
        $settledAt=$null
        while ($timer.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
            foreach($process in @(Get-Process -Name 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object StartTime -ge $started)) {
                if (!$observed.ContainsKey($process.Id)) {
                    try {
                        $identity=Get-GeaStandardToken $process.Id
                        if ($identity.sid-ne $token.sid) { continue }
                        $detail=Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)"
                        $observed[$process.Id]=@{parentPid=$detail.ParentProcessId;hostRole=($detail.CommandLine-match 'dsh-desktop-host[\\/]lib[\\/]index.js');pid=$process.Id;createdUtc=$process.StartTime.ToUniversalTime().ToString('o');sameUser=($identity.sid-eq $token.sid);sameSession=($identity.sessionId-eq $token.sessionId);isElevated=$identity.isElevated;integrity=$identity.integrity;visible=($process.MainWindowHandle-ne 0);path=$process.Path}
                    } catch { $observed[$process.Id]=@{pid=$process.Id;status='token-query-failed';error=(Get-GeaStandardCaseFailure 'candidate-observation' $_)} }
                } elseif($process.MainWindowHandle-ne 0) { $observed[$process.Id].visible=$true }
            }
            Start-Sleep -Milliseconds 200
            $worker.Refresh()
            if ($worker.HasExited) {
                if ($null-eq $settledAt) { $settledAt=$timer.Elapsed.TotalSeconds }
                if ($timer.Elapsed.TotalSeconds-$settledAt-ge 5) { break }
            }
        }
        $result.wrapper.exited=$worker.HasExited
        if ($worker.HasExited) { $result.wrapper.exitCode=$worker.ExitCode;$result.caseFacts.candidateExitCode=$worker.ExitCode }
        Set-GeaStandardCaseStage $result 'installer-evidence'
        $installerObjects=@(Get-GeaStandardInstallEvidence $ExpectedVersion $Manifest $logOffsets $OldTarget)
        if($installerObjects.Count-ne 1 -or $installerObjects[0]-isnot [Collections.IDictionary]) { throw 'installer-evidence-shape-invalid' }
        $result.installerEvidence=$installerObjects[0]
        foreach($launched in $result.installerEvidence.recoveryTrace.processes) {
            $launched.observedSameUser=($observed.ContainsKey($launched.pid) -and $observed[$launched.pid].sameUser-eq $true)
        }
        Set-GeaStandardCaseStage $result 'installed-snapshot'
        $after=Get-GeaStandardSnapshot $OldTarget $DesktopShortcut $ProgramsShortcut
        $result.registration.after=$after.registration
        $result.shortcuts.after=$after.shortcuts
        $result.pending=$after.pending
        $result.newTarget=if($after.registration.hkcu.location){[IO.Path]::GetFullPath($after.registration.hkcu.location).TrimEnd([IO.Path]::DirectorySeparatorChar)}else{$null}
        $result.expectedVersion=$ExpectedVersion
        $result.registeredVersionMatches=($after.registration.hkcu.version-eq $ExpectedVersion)
        Set-GeaStandardCaseStage $result 'installed-manifest'
        $result.manifest=if($result.newTarget){Measure-GeaStandardManifest $result.newTarget $Manifest -SystemCompiler:($after.registration.hkcu.compilerSource-eq 'system')}else{@{status='not-run'}}
        Set-GeaStandardCaseStage $result 'preservation-checks'
        if ($SeedBaselineSource) { $result.userDataPreserved=([IO.File]::Exists($sentinel) -and (Get-FileHash -LiteralPath $sentinel).Hash-eq $result.baseline.userDataHash) }
        $result.oldPreserved=(@(Compare-Object ($before.hashes | ConvertTo-Json -Compress) ($after.hashes | ConvertTo-Json -Compress)).Count-eq 0)
        $result.windowHost.processes=@($observed.Values)
        $result.windowHost.status='unverified-host-readiness'
        $result.status='unknown';$result.reason='retained-evidence-requires-readiness-verification'
        $result.caseFacts.oldPreserved=$result.oldPreserved
        $result.caseFacts.userDataPreserved=$result.userDataPreserved
        $result.caseFacts.registeredVersionMatches=$result.registeredVersionMatches
        $result.caseFacts.actualTargetMatches=($result.newTarget-ieq (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'GEA-Desktop'))
        $result.caseFacts.msiMainTargetMatches=([bool]$result.newTarget -and @($after.registration.msi | Where-Object { $_.mainPath-ieq (Join-Path $result.newTarget 'GEA Desktop.exe') }).Count-eq 1)
        $result.caseFacts.originalEntriesMatch=([bool]$result.newTarget -and @($after.shortcuts | Where-Object { !$_.exists -or $_.target-ine (Join-Path $result.newTarget 'GEA Desktop.exe') }).Count-eq 0)
        if($guest) {
            $state=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'synear-gea-desktop-updater/shortcut-ownership'
            $result.caseFacts.shortcuts=@{
                desktop=Get-GeaStandardShortcutProof $DesktopShortcut $before.shortcuts[0] $after.shortcuts[0] $state
                menu=Get-GeaStandardShortcutProof $ProgramsShortcut $before.shortcuts[1] $after.shortcuts[1] $state
            }
        }
        $result.caseFacts.fullManifestStatus=$result.manifest.status
        Set-GeaStandardCaseStage $result 'readiness-check'
        if ($worker.HasExited -and $worker.ExitCode-eq 0 -and $result.oldPreserved -and $result.registeredVersionMatches -and
            $result.manifest.status-eq 'matched' -and !$after.pending.exists -and $result.userDataPreserved -and
            $result.newTarget-ieq (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'GEA-Desktop') -and
            @($after.registration.msi | Where-Object { $_.mainPath-ieq (Join-Path $result.newTarget 'GEA Desktop.exe') }).Count-eq 1 -and
            @($after.shortcuts | Where-Object { !$_.exists -or $_.target-ine (Join-Path $result.newTarget 'GEA Desktop.exe') }).Count-eq 0) {
            $candidate=@($observed.Values | Where-Object { $_.visible -and $_.sameUser -and $_.sameSession -and !$_.isElevated -and $_.path-ieq (Join-Path $result.newTarget 'GEA Desktop.exe') })
            $result.caseFacts.uniqueCandidateWindow=($candidate.Count-eq 1)
            $result.caseFacts.readyConfirmed=($candidate.Count-eq 1 -and [GeaStandardToken]::Ready($result.newTarget,$ExpectedVersion,$candidate[0].pid))
            if ($result.caseFacts.readyConfirmed) {
                $result.windowHost.status='version-and-owner-confirmed-ready'
                $prior=[Diagnostics.Process]::GetProcessById($candidate[0].pid)
                try {
                    Set-GeaStandardCaseStage $result 'normal-exit'
                    $normal=$prior.CloseMainWindow()
                    $result.caseFacts.normalExitConfirmed=($normal -and $prior.WaitForExit(15000))
                    if ($result.caseFacts.normalExitConfirmed) {
                        Set-GeaStandardCaseStage $result 'shortcut-cold-start'
                        $coldStart=[datetime]::UtcNow
                        Start-Process -FilePath $DesktopShortcut
                        Set-GeaStandardCaseStage $result 'cold-observation'
                        $cold=[Diagnostics.Stopwatch]::StartNew()
                        while($cold.Elapsed.TotalSeconds-lt 45) {
                            $roots=@(Get-Process -Name 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object { $_.StartTime-ge $coldStart -and $_.Path-ieq (Join-Path $result.newTarget 'GEA Desktop.exe') -and $_.MainWindowHandle-ne 0 })
                            if($roots.Count-eq 1) {
                                $identity=Get-GeaStandardToken $roots[0].Id
                                $hosts=@(Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$roots[0].Id) | Where-Object { $_.CommandLine-match 'dsh-desktop-host[\\/]lib[\\/]index.js' })
                                if($roots[0].Id-ne $prior.Id -and $identity.sid-eq $token.sid -and $identity.sessionId-eq $token.sessionId -and !$identity.isElevated -and $hosts.Count-eq 1) {
                                    $hostToken=Get-GeaStandardToken $hosts[0].ProcessId
                                    if($hostToken.sid-eq $token.sid -and !$hostToken.isElevated -and $hostToken.sessionId-eq $token.sessionId) {
                                        Set-GeaStandardCaseStage $result 'cold-manifest'
                                        $result.coldReopen=@{normalExit=$true;originalShortcut=$true;priorPid=$prior.Id;pid=$roots[0].Id;createdUtc=$roots[0].StartTime.ToUniversalTime().ToString('o');sameUser=$true;host=$true;window=$true;versionFiles=(Measure-GeaStandardManifest $result.newTarget $Manifest -SystemCompiler:($after.registration.hkcu.compilerSource-eq 'system')).status}
                                        if($result.coldReopen.versionFiles-eq 'matched') { $result.status='passed';$result.reason='synthetic-fixture-migration-and-cold-reopen';$result.scope='unsigned-small-fixture-standard-user';$result.installation.candidate='settled';$result.installation.terminalVerified=$true }
                                        break
                                    }
                                }
                            }
                            Start-Sleep -Milliseconds 250
                        }
                    }
                } finally { $prior.Dispose() }
            }
        }
        Set-GeaStandardCaseStage $result 'outcome-evaluation'
        if (!$worker.HasExited) { $result.reason='installer-pending-retain-recovery' }
        elseif (!$result.oldPreserved) { $result.status='failed';$result.reason='unwritable-predecessor-changed' }
        elseif (!$before.registration.hkcu.location -and !$before.registration.hkcu.legacyLocation -and !$after.registration.hkcu.location -and !$after.pending.exists -and $worker.ExitCode-ne 0) { $result.status='observed-safe-rejection';$result.reason='unregistered-standard-user-rejected';$result.windowHost.status='not-applicable-safe-rejection' }
        if($result.caseStages.Count) { $result.caseStages[-1].status=if($result.status-eq 'passed'){'passed'}else{'unconfirmed'} }
        return $result
    } catch {
        $result.status='failed';$result.reason='standard-user-observation-failed'
        $result.caseError=Get-GeaStandardCaseFailure $result.caseStage $_
        if($result.caseStages.Count) { $result.caseStages[-1].status='failed' }
        return $result
    }
}

if ($ChildRequest) {
    $ErrorActionPreference='Stop'
    $stage='entered'
    $facts=@{}
    Write-GeaStandardBoot $stage
    try {
        $stage='request-read'
        $request=Get-Content -LiteralPath $ChildRequest -Raw | ConvertFrom-Json -AsHashtable
        Write-GeaStandardBoot $stage
        $stage='identity-verified'
        $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
        $sourceRun=$env:GITHUB_RUN_ID;$sourceHead=$env:GITHUB_SHA
        if($request.sourceKind-eq 'win11-normal') { $bound=Get-GeaWin11MediaAdmission $request.arguments.GuestMedia;if($bound.mediaHash-ine $request.mediaHash){throw 'win11-worker-media-mismatch'};$sourceRun=$bound.run;$sourceHead=$bound.head }
        elseif($request.arguments.GuestMedia) { throw 'win11-request-kind-mismatch' }
        $facts=@{sidMatches=($identity.User.Value-eq $request.sid);fixtureAccount=($identity.Name-match '\\GeaT6[a-f0-9]{12}$');runMatches=($request.run-eq $sourceRun);headMatches=($request.head-eq $sourceHead)}
        if($facts.Values-contains $false) { throw 'synthetic-child-identity-mismatch' }
        Write-GeaStandardBoot $stage -Facts $facts
        $facts=@{}
        $stage='inputs-verified'
        if ((Get-FileHash -LiteralPath $request.arguments.CandidateSource).Hash-ne $request.sourceHash -or (Get-FileHash -LiteralPath $request.arguments.Manifest).Hash-ne $request.manifestHash) { throw 'synthetic-child-input-mismatch' }
        if ($request.arguments.SeedBaselineSource -and (Get-FileHash -LiteralPath $request.arguments.SeedBaselineSource).Hash-ne $request.baselineHash) { throw 'synthetic-child-baseline-mismatch' }
        if($request.sourceKind-eq 'win11-normal') {
            $null=Get-GeaStandardToken
            [GeaStandardToken]::RestrictWorkerStreams()
        }
        Write-GeaStandardBoot $stage
        if(!$UserEnvironmentReady) {
            $stage='user-environment-built'
            $null=Get-GeaStandardToken
            $native=[GeaStandardToken]::UserEnvironment()
            $registered=(Get-ItemProperty -LiteralPath ("HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\"+$identity.User.Value)).ProfileImagePath
            $expectedRoot=[IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($registered)).TrimEnd('\')
            if($request.sourceKind-eq 'win11-normal') {
                if($expectedRoot-ine [Environment]::GetFolderPath('UserProfile')) { throw 'credential-profile-mismatch' }
                Assert-GeaCredentialTemp $expectedRoot $env:TEMP $env:TMP ([IO.Path]::GetTempPath())
            }
            $facts=@{nativeProfileMatches=([bool]($native['USERPROFILE'] -and [IO.Path]::GetFullPath($native['USERPROFILE']).TrimEnd('\')-ieq $expectedRoot));nativeLocalMatches=([bool]($native['LOCALAPPDATA'] -and $native['LOCALAPPDATA'].StartsWith($expectedRoot+'\',[StringComparison]::OrdinalIgnoreCase)))}
            if($facts.Values-contains $false) { throw 'native-user-environment-profile-unconfirmed' }
            Write-GeaStandardBoot $stage -Facts $facts
            $facts=@{}
            $parent=@{}
            foreach($entry in [Environment]::GetEnvironmentVariables().GetEnumerator()) { $parent[[string]$entry.Key]=[string]$entry.Value }
            $plan=New-GeaStandardChildStartInfo -Executable (Join-Path $PSHOME 'pwsh.exe') -Script $PSCommandPath -Request $ChildRequest -WorkingDirectory $request.arguments.CaseRoot -UserEnvironment $native -ParentEnvironment $parent
            $stage='user-environment-worker'
            $fresh=[Diagnostics.Process]::Start($plan)
            Write-GeaStandardBoot $stage
            $output=$fresh.StandardOutput.ReadToEndAsync()
            $errors=$fresh.StandardError.ReadToEndAsync()
            $budget=Get-GeaStandardObserverBudget $request.arguments.TimeoutSeconds ($request.sourceKind-eq 'win11-normal')
            $observed=Wait-GeaStandardNativeWorker $fresh $output $errors $budget.workerMs 5000
            $exitText=if($null-ne $observed.exitCode){[string]$observed.exitCode}else{'-'}
            [Console]::Out.WriteLine((@('GEA_T6_NATIVE',$observed.waitCompleted,$exitText,$observed.stdoutComplete,$observed.stderrComplete,$observed.waitMs,$observed.drainMs) -join ' '))
            if($observed.stdoutComplete) { [Console]::Out.Write($output.GetAwaiter().GetResult()) }
            if(!$observed.waitCompleted) { throw [TimeoutException]::new('native-user-environment-worker-unresolved') }
            if(!$observed.stderrComplete) { throw [TimeoutException]::new('native-user-environment-stderr-unresolved') }
            $nativeError=$errors.GetAwaiter().GetResult()
            [Console]::Out.WriteLine('GEA_T6_WORKER_STDERR '+(Get-GeaStandardErrorKind -ErrorText $nativeError))
            if($nativeError.Length) { [Console]::Error.Write($nativeError) }
            if(!$observed.stdoutComplete) { throw [TimeoutException]::new('native-user-environment-stdout-unresolved') }
            if($null-eq $observed.exitCode) { throw 'native-worker-exit-unavailable' }
            $code=$observed.exitCode
            $fresh.Dispose()
            exit $code
        }
        $stage='profile-verified'
        $registeredProfile=(Get-ItemProperty -LiteralPath ("HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\"+$identity.User.Value)).ProfileImagePath
        $facts=@{registeredProfileAvailable=![string]::IsNullOrEmpty($registeredProfile)}
        $profileRoot=[IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($registeredProfile)).TrimEnd('\')
        $facts.environmentProfileMatches=($env:USERPROFILE.TrimEnd('\')-ieq $profileRoot)
        if(!$facts.environmentProfileMatches) { throw 'fresh-worker-profile-environment-mismatch' }
        $knownProfile=[Environment]::GetFolderPath('UserProfile')
        $facts.knownProfileMatches=([bool]($knownProfile -and $knownProfile.TrimEnd('\')-ieq $profileRoot))
        if(!$facts.knownProfileMatches) { throw 'fresh-worker-known-profile-mismatch' }
        $localRoot=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData,[Environment+SpecialFolderOption]::Create)
        $facts.localProfileMatches=($profileRoot -and $localRoot -and $localRoot.StartsWith($profileRoot+'\',[StringComparison]::OrdinalIgnoreCase))
        if(!$facts.localProfileMatches) { throw 'synthetic-child-profile-unconfirmed' }
        Write-GeaStandardBoot $stage -Facts $facts
        $facts=@{}
        $stage='environment-ready'
        $env:LOCALAPPDATA=$localRoot
        $roamingRoot=[Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData,[Environment+SpecialFolderOption]::Create)
        if(!$roamingRoot -or !$roamingRoot.StartsWith($profileRoot+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'fresh-worker-roaming-profile-mismatch' }
        $env:APPDATA=$roamingRoot
        $env:TEMP=Join-Path $localRoot 'Temp'
        $env:TMP=$env:TEMP
        $null=New-Item -ItemType Directory -Path $env:TEMP -Force
        Write-GeaStandardBoot $stage
        $stage='case-running'
        Write-GeaStandardBoot $stage
        $childArguments=$request.arguments
        $report=Invoke-GeaStandardUserCase @childArguments
        $stage='case-finished'
        Write-GeaStandardBoot $stage
        $folder=Join-Path $env:LOCALAPPDATA "GEA-T6env\$($request.run)"
        $null=New-Item -ItemType Directory -Path $folder -Force
        $stage='receipt-written'
        $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $folder 'result.json')
        Write-GeaStandardBoot $stage
    } catch {
        Write-GeaStandardBoot $stage 'failed' $_ -Facts $facts
        exit 1
    }
}

function Get-GeaStandardPublicEvidence {
    param($Evidence)
    @{status=$Evidence.status;reason=$Evidence.reason;scope=$Evidence.scope;observer=$Evidence.observer;installerEvidence=$Evidence.installerEvidence;caseStage=$Evidence.caseStage;caseStages=$Evidence.caseStages;caseFacts=$Evidence.caseFacts;caseError=$Evidence.caseError;installation=$Evidence.installation;startup=$Evidence.startup;launch=$Evidence.launch;workerExit=$Evidence.workerExit;user=$Evidence.user;writeProbes=@($Evidence.writeProbes | ForEach-Object { @{file=$_.file;result=$_.result;error=$_.error} });baselineVersion=$Evidence.baseline.version;baselineType=$Evidence.baseline.type;oldPreserved=$Evidence.oldPreserved;userDataPreserved=$Evidence.userDataPreserved;registeredVersionMatches=$Evidence.registeredVersionMatches;manifest=$Evidence.manifest;windowHostStatus=$Evidence.windowHost.status;processes=@($Evidence.windowHost.processes | Where-Object { $null-ne $_ } | ForEach-Object { @{pid=$_.pid;parentPid=$_.parentPid;createdUtc=$_.createdUtc;sameUser=$_.sameUser;sameSession=$_.sameSession;isElevated=$_.isElevated;integrity=$_.integrity;visible=$_.visible;hostRole=$_.hostRole;error=$_.error} });coldReopen=$Evidence.coldReopen;pending=@{exists=$Evidence.pending.exists;phase=$Evidence.pending.phase};cleanup=$Evidence.cleanup}
}
