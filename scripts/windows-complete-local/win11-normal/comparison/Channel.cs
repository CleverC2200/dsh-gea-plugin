using System;
using System.IO;
using System.Net;
using System.Text;
using System.Security.Cryptography;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace GeaUpdate {
    static partial class Launcher {
        const string StudyProduct = "{24062D3B-E36A-458F-810A-ABACDBD2C914}";
        const string StudyComponent = "{12110D89-FF46-4C77-AABA-DADDE491F914}";
        static readonly string installed = Path.Combine(root, "registered", "914");
        static readonly string target = Path.Combine(root, "target");
        static readonly string channelLog = Path.Combine(root, "channel");
        static readonly string cache = Path.Combine(root, "downloads");

        [DllImport("msi.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
        static extern int MsiQueryProductStateW(string product);
        [DllImport("msi.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
        static extern int MsiGetComponentPathExW(string product,string component,IntPtr sid,int context,StringBuilder path,ref uint length);
        [DllImport("msi.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
        static extern int MsiGetProductInfoW(string product,string property,StringBuilder value,ref uint length);

        static void Event(string value) {
            File.AppendAllText(channelLog, value + Environment.NewLine);
        }

        static bool Registered() {
            var name = new StringBuilder(512);
            uint length = 512;
            if (MsiQueryProductStateW(StudyProduct)!=5 ||
                MsiGetProductInfoW(StudyProduct,"VersionString",name,ref length)!=0 || name.ToString()!="26.12.15914") return false;
            length=512;
            return MsiGetComponentPathExW(StudyProduct, StudyComponent, IntPtr.Zero, 2, name, ref length)==3 &&
                String.Equals(name.ToString(),Path.Combine(installed,"GEA Desktop.exe"),StringComparison.OrdinalIgnoreCase);
        }

        static byte[] Download(string name,int limit) {
            var request=(HttpWebRequest)WebRequest.Create("http://127.0.0.1:18734/"+name);
            request.Proxy=null;
            request.AllowAutoRedirect=false;
            request.Timeout=6000;
            request.ReadWriteTimeout=6000;
            using (var response=(HttpWebResponse)request.GetResponse()) {
                if (response.StatusCode!=HttpStatusCode.OK || response.ContentLength<1 || response.ContentLength>limit) throw new InvalidDataException();
                byte[] bytes=new byte[(int)response.ContentLength];
                using (var stream=response.GetResponseStream()) {
                    for (int offset=0; offset<bytes.Length;) {
                        int n=stream.Read(bytes,offset,bytes.Length-offset);
                        if (n==0) throw new EndOfStreamException();
                        offset+=n;
                    }
                }
                return bytes;
            }
        }

        static string[] Latest() {
            string[] row=Encoding.ASCII.GetString(Download("latest",4096)).Split('|');
            if (row.Length!=6) throw new InvalidDataException();
            using (var key=new RSACryptoServiceProvider()) {
                key.PersistKeyInCsp=false;
                key.FromXmlString(ChannelKey.Public);
                byte[] data=Encoding.ASCII.GetBytes(String.Join("|",row,0,5));
                if (!key.VerifyData(data,"SHA256",Convert.FromBase64String(row[5]))) throw new InvalidDataException();
            }
            if(row[0]!="study-win11-914" || row[1]!="914" || (row[2]!="ordinary" && row[2]!="required")) throw new InvalidDataException();
            Event(row[2]);
            return row;
        }

        static string Hash(byte[] data) {
            using(var sha=SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(data)).Replace("-","").ToLowerInvariant();
        }

        static string Fetch(string resource,string file,string hash) {
            Directory.CreateDirectory(cache);
            Plain(cache);
            string path=Path.Combine(cache,file);
            if(File.Exists(path)) Plain(path);
            var data=Download(resource,32000000);
            if(Hash(data)!=hash) throw new InvalidDataException();
            string staging=Path.Combine(cache,Guid.NewGuid().ToString("N"));
            File.WriteAllBytes(staging,data);
            if(File.Exists(path)) File.Replace(staging,path,null); else File.Move(staging,path);
            Event(resource);
            return path;
        }

        static int RetryOnline() {
            int first=Recover();
            if(first!=12029) return first;
            Event("waiting");
            System.Threading.Thread.Sleep(4000);
            return Recover();
        }

        static int Recover() {
            try {
                Plain(target);
                if(File.ReadAllText(target)!="914") throw new InvalidDataException();
                string[] row=Latest();
                if(row[2]!="required") throw new InvalidDataException();
                bool ready=Registered();
                if(ready) {
                    try { Verify(installed,true); }
                    catch(IOException) { ready=false; }
                    catch(InvalidDataException) { ready=false; }
                }
                if(!ready) {
                    string engine=Fetch("updater","Update.exe",row[3]);
                    string package=Fetch("package","study.msi",row[4]);
                    string op=MsiQueryProductStateW(StudyProduct)==5 ? "repair" : "install";
                    using(var first=File.OpenRead(engine))
                    using(var second=File.OpenRead(package)) {
                        if(Hash(File.ReadAllBytes(engine))!=row[3] || Hash(File.ReadAllBytes(package))!=row[4]) throw new InvalidDataException();
                        using(var proc=Process.Start(new ProcessStartInfo(engine,op){UseShellExecute=false})) {
                            if(!proc.WaitForExit(140000)) return 1618;
                            Event(op+"-"+proc.ExitCode);
                            if(proc.ExitCode!=0) return proc.ExitCode;
                        }
                    }
                }
                if(!Registered()) throw new InvalidDataException();
                Verify(installed,true);
                Event("registered");
                int status=StartVerified(installed,true,false);
                if(status==0) Event("ready");
                else Event("startup-failed");
                return status;
            } catch(WebException) { Event("offline"); return 12029; }
            catch(InvalidDataException) { Event("untrusted"); return 13; }
            catch(Exception) { Event("blocked"); return 1618; }
        }
    }
}
