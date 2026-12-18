import datetime as dt
import json
import getpass
import sys
import os
import pathlib
import secrets
import shutil
import socket
import subprocess
import time
from PIL import Image

root = pathlib.Path(__file__).resolve().parent
if os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or os.environ.get("GITHUB_REF_NAME") != "codex/gea-powercut-1215":
    raise SystemExit("Dedicated isolated runner required")
work = pathlib.Path(os.environ["RUNNER_TEMP"]) / ("guest-owner" if sys.argv[1]=="base-owner" or sys.argv[1].startswith("owner") else "guest")
work.mkdir(exist_ok=True)
os.chdir(work)
password = ""
if sys.argv[1] in ("base","base-owner"):
    answer = work / "answer"
    answer.mkdir()
    if sys.argv[1]=="base-owner": (answer/"owner.txt").touch()
    password = "Qa2!" + secrets.token_hex(20)
    (answer / "Autounattend.xml").write_text((root / "answer.xml").read_text().replace("@PASSWORD@", password))
    for name in ["previous.exe","replay.exe","manifest.txt"]:
        shutil.copyfile(work.parent / "media" / name,answer / name)
    for file in [root / x for x in ("common.ps1","observe.ps1","first.ps1")]:
        (answer / file.name).write_bytes(file.read_text().replace("\n", "\r\n").encode("utf-8-sig"))
    subprocess.run(["genisoimage","-quiet","-J","-r","-o","answer.iso","answer"],check=True)
    subprocess.run(["qemu-img","create","-f","qcow2","system.qcow2","84G"],check=True)
evidence = work.parent / "power.jsonl"

def record(action, data):
    line=json.dumps(dict(utc=dt.datetime.now(dt.timezone.utc).isoformat(),action=action,data=data))
    print(line,flush=True)
    with evidence.open("a") as stream:
        print(line,file=stream)

def storage():
    with socket.socket(socket.AF_UNIX) as monitor:
        monitor.settimeout(4)
        monitor.connect("console")
        monitor.recv(8192)
        monitor.sendall(b"info status\n")
        time.sleep(.25)
        status=monitor.recv(8192)
    free=shutil.disk_usage(work).free//1048576
    paused=b"paused" in status
    record("storage",dict(freeMiB=free,paused=paused))
    if paused and b"io-error" in status:
        raise RuntimeError("VM paused by storage I/O")

def screen(capture=None):
    try:
        with socket.socket(socket.AF_UNIX) as monitor:
            monitor.settimeout(3)
            monitor.connect("console")
            monitor.recv(8192)
            monitor.sendall(b"screendump display.ppm\n")
            time.sleep(1)
        if capture is not None:
            with Image.open("display.ppm") as frame:
                w,h=frame.size
                frame.crop((max(0,w//2-295), max(0,h//2-174), min(w,w//2+295),min(h,h//2+174))).save(work.parent / capture)
            return
        info=subprocess.run(["tesseract","display.ppm","stdout"],capture_output=True,text=True,timeout=12).stdout
        print("Guest display:", (info.replace(password,"[private]") if password else info)[:420],flush=True)
    except Exception as exc:
        print(type(exc).__name__)

def run(phase,scenario,image):
    disk = os.stat(image).st_ino
    serial=pathlib.Path(scenario+"-"+phase+".log")
    args=["qemu-system-x86_64","-machine","q35,accel=kvm,smm=on","-cpu","host","-smp","4","-m","7680","-display","none","-vga","std","-nic","none","-rtc","base=localtime","-monitor","unix:console,server=on,wait=off","-serial","file:"+str(serial),"-drive","file="+image+",if=ide,index=0,format=qcow2,cache=none","-boot","order=c"]
    if phase=="install":
        args[-1]="order=c,once=d"
        shutil.copyfile("/usr/share/OVMF/OVMF_VARS_4M.ms.fd","base.fd")
        pathlib.Path("base-tpm").mkdir()
        args+=["-drive","file=../windows.iso,media=cdrom,index=2,readonly=on,format=raw","-drive","file=answer.iso,media=cdrom,index=3,readonly=on,format=raw"]
    if phase=="arm":
        args+=["-drive","file="+scenario+".iso,media=cdrom,index=2,readonly=on,format=raw"]
    if phase=="arm":
        shutil.copyfile("base.fd",scenario+".fd")
        shutil.copytree("base-tpm",scenario+"-tpm")
    tpm=pathlib.Path("tpm.sock")
    tpm.unlink(missing_ok=True)
    args+=["-global","driver=cfi.pflash01,property=secure,value=on","-drive","if=pflash,format=raw,unit=0,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd","-drive","if=pflash,format=raw,unit=1,file="+scenario+".fd","-chardev","socket,id=chrtpm,path=tpm.sock","-tpmdev","emulator,id=tpm0,chardev=chrtpm","-device","tpm-tis,tpmdev=tpm0"]
    if pathlib.Path('console').exists(): pathlib.Path('console').unlink()
    subprocess.run(["sudo","setfacl","-m","u:"+getpass.getuser()+":rw","/dev/kvm"],check=True)
    emulator=subprocess.Popen(["swtpm","socket","--tpm2","--tpmstate","dir="+scenario+"-tpm","--ctrl","type=unixio,path=tpm.sock","--terminate"])
    for _ in range(100):
        if tpm.exists(): break
        if emulator.poll() is not None: raise RuntimeError("TPM startup")
        time.sleep(.05)
    proc=subprocess.Popen(args)
    record("power-on",dict(freeMiB=shutil.disk_usage(work).free//1048576,phase=phase,scenario=scenario,disk=disk,pid=proc.pid))
    start=time.monotonic()
    press=2
    checkpoint=90
    processed=0
    boot=None
    ready=False
    result=None
    windows=[]
    stages=[]
    capture_later=None
    capture_verification=None
    last_signal=start
    warm=scenario=="owner-normal" and phase=="arm"
    try:
        while proc.poll() is None:
            if serial.exists():
                lines=serial.read_bytes().split(b"\n")[:-1]
                for line in lines[processed:]:
                    processed+=1
                    if not line.startswith(b"GEA "): continue
                    event=json.loads(line[4:])
                    last_signal=time.monotonic()
                    record(event["action"],event)
                    if event["action"]=="recovery": stages.append(event["data"]["stage"].split(" ",1)[1])
                    if event["action"]=="consent": raise RuntimeError("Unexpected consent process")
                    if event["action"]=="window" and event["data"]["responding"]:
                        title=event["data"]["title"]
                        windows.append(title)
                        if "Verifying application" in title:
                            capture_verification=time.monotonic()+12
                        if "Copying application" in title:
                            capture_later=time.monotonic()+36
                        if len(windows)==1 or "Copying application" in title or "Preparing installation" in title or "Verifying application" in title or "Repairing an incomplete" in title:
                            screen(scenario+"-"+phase+"-"+str(len(windows))+".png")
                    if event["action"]=="boot": boot=event["data"]
                    if event["action"]=="baseline-ready": ready=True
                    if event["action"]=="cut" and phase=="arm":
                        if not windows: raise RuntimeError("No progress window before interruption")
                        proc.kill()
                        code=proc.wait(timeout=10)
                        record("cut-power",dict(signal=code,phase=phase,disk=disk))
                        assert code==-9
                        assert event["data"]["phase"]==scenario and event["data"]["ownerAlive"] and boot
                        return boot
                    if event["action"]=="result" and (phase=="cold" or warm):
                        result=event["data"]
                    if event["action"]=="relogin" and phase=="relogin":
                        return boot,event["data"]
                    if event["action"]=="fail": raise RuntimeError(event)
            elapsed=time.monotonic()-start
            if phase=="install" and press<32 and elapsed>press:
                press+=1
                with socket.socket(socket.AF_UNIX) as monitor:
                    monitor.settimeout(3)
                    monitor.connect("console")
                    monitor.recv(8192)
                    monitor.sendall(b"sendkey spc\n")
                    time.sleep(.08)
            if capture_verification and time.monotonic()>=capture_verification:
                capture_verification=None
                screen(scenario+"-"+phase+"-verify.png")
            if capture_later and time.monotonic()>=capture_later:
                capture_later=None
                screen(scenario+"-"+phase+"-copy.png")
            if elapsed>checkpoint:
                storage()
                if phase=="cold": record("serial-gap",dict(seconds=round(time.monotonic()-last_signal,1)))
                checkpoint+=100
                screen()
            if phase=="relogin" and elapsed>400: raise TimeoutError("relogin")
            if phase=="arm" and elapsed>320 and boot is None: raise TimeoutError('startup')
            if phase=="cold" and boot and not result and time.monotonic()-last_signal>840:
                raise TimeoutError("Windows observer stopped reporting")
            if phase=="cold" and elapsed>2950: raise TimeoutError('startup')
            if elapsed>3150: raise TimeoutError(phase)
            time.sleep(.1)
        if (phase=="cold" or warm) and result and proc.returncode==0:
            if not windows: raise RuntimeError("Missing recovery window")
            record("ui",dict(scenario=scenario,responsive=windows))
            if not warm and not any("Resuming update" in t for t in windows): raise RuntimeError("Resume title missing")
            if not any("Verifying application" in t for t in windows):
                raise RuntimeError("No visible verification")
            if not ("verified-files 15507" in stages and "launch-update" in stages and stages.index("verified-files 15507") < stages.index("launch-update")):
                raise RuntimeError("Launch before verification")
            if any(stage.startswith("progress-error") for stage in stages):
                raise RuntimeError("Progress window stopped unexpectedly")
            if not result["verified"]:
                raise RuntimeError("Missing inventory verification before launch")
            if scenario.startswith("owner") and not (stages.index("verified-files 15507") < stages.index("shortcuts-ready") < stages.index("launch-update")):
                raise RuntimeError("Shortcut handoff outside verified window")
            if scenario=="owner-damage" and not result["repaired"]:
                raise RuntimeError("Expected automatic repair")
            if scenario=="owner-after" and not result["repaired"]:
                if any("Installing the update" in t or "Copying application" in t for t in windows):
                    raise RuntimeError("Repeated installation on resume")
            elif not any("Copying application" in t for t in windows): raise RuntimeError("Copy stage missing")
            record("clean-shutdown",dict(scenario=scenario))
            return boot,result
        if phase=="install" and ready and proc.returncode==0:
            record("baseline-shutdown",dict(clean=True,disk=disk))
            return
        raise RuntimeError("guest exited "+str(proc.returncode))
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        if emulator.poll() is None:
            emulator.terminate()
            emulator.wait(timeout=10)
if sys.argv[1] in ("base","base-owner"):
    run("install","base","system.qcow2")
    sys.exit(0)
failed=[]
for scenario in [sys.argv[1]]:
    assert scenario in ("owner","owner-normal","owner-after","owner-damage","before","during")
    try:
        overlay=scenario+".qcow2"
        subprocess.run(["qemu-img","create","-f","qcow2","-F","qcow2","-b","system.qcow2",overlay],check=True)
        sector=work/scenario
        sector.mkdir()
        shutil.copyfile(root/"arm.ps1",sector/"arm.ps1")
        (sector/"phase.txt").write_text(scenario+"\n")
        subprocess.run(["genisoimage","-quiet","-V","INITUPDATE","-J","-r","-o",scenario+".iso",scenario],check=True)
        original=os.stat(overlay).st_ino
        if scenario=="owner-normal":
            boot,app=run("arm",scenario,overlay)
            reboot=None
        else:
            oldboot=run("arm",scenario,overlay)
            time.sleep(5)
            assert os.stat(overlay).st_ino==original
            boot,app=run("cold",scenario,overlay)
            reboot=bool(boot and boot["time"]!=oldboot["time"] and boot["volume"]==oldboot["volume"] and boot["user"]==oldboot["user"] and set(boot["power"]) >= {41,6008})
        live=app["windows"]==1 and app["updated"]==1 and app["host"]==1 and app["version"]=="0.2.0-rc.2.20261215.907" and app["ready"] and (app["resumed"]==(scenario!="owner-normal")) and not app["pending"] and not app["entry"]
        integrity=app["retained"] and app["checked"]==15507 and not app["mismatches"] and not app["unreadable"]
        live=live and app["protected"]==scenario.startswith("owner") and app["links"] and app["closed"] and app["location"] and not app["consent"]
        if scenario.startswith("owner"):
            integrity=integrity and app["userOwned"] and app["protected"] and app["originalExe"]=="2E32A22F6A027E1F861166E95E54D8FC202CBAA1ECFE9625D4FEF823221F539C" and app["originalArchive"]=="F7D12312C63B335002FDABBDE49CC2BF99ACE37C26AD52273A5B4CD336483B78"
        record("conclusion",dict(phase=scenario,reboot=reboot,live=live,integrity=integrity))
        if not ((reboot or scenario=="owner-normal") and live and integrity):
            failed.append(scenario)
        else:
            newboot,check=run("relogin",scenario,overlay)
            assert newboot["time"]!=boot["time"] and newboot["volume"]==boot["volume"] and newboot["user"]==boot["user"]
            assert check["unchanged"] and not check["clients"] and not check["pending"] and not check["entry"] and check["version"]==app["version"]
    except Exception as error:
        record("case-error",dict(phase=scenario,error=str(error)[:210]))
        failed.append(scenario)
if failed: raise RuntimeError("Incomplete: "+str(failed))
