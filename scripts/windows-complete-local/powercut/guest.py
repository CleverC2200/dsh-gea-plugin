import datetime as dt
import json
import os
import pathlib
import secrets
import shutil
import socket
import subprocess
import time

root = pathlib.Path(__file__).resolve().parent
if os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or os.environ.get("GITHUB_REF_NAME") != "codex/gea-powercut-1215":
    raise SystemExit("Dedicated isolated runner required")
work = pathlib.Path(os.environ["RUNNER_TEMP"]) / "guest"
work.mkdir()
os.chdir(work)
answer = work / "answer"
answer.mkdir()
password = "Qa2!" + secrets.token_hex(20)
(answer / "Autounattend.xml").write_text((root / "answer.xml").read_text().replace("@PASSWORD@", password))
for file in root.glob("*.ps1"):
    (answer / file.name).write_bytes(file.read_text().replace("\n", "\r\n").encode("utf-8-sig"))
subprocess.run(["genisoimage","-quiet","-J","-r","-o","answer.iso","answer"],check=True)
subprocess.run(["qemu-img","create","-f","qcow2","system.qcow2","50G"],check=True)
disk = os.stat("system.qcow2").st_ino
evidence = work.parent / "power.jsonl"

def record(action, data):
    line=json.dumps(dict(utc=dt.datetime.now(dt.timezone.utc).isoformat(),action=action,data=data))
    print(line,flush=True)
    with evidence.open("a") as stream:
        print(line,file=stream)

def screen():
    try:
        with socket.socket(socket.AF_UNIX) as monitor:
            monitor.settimeout(3)
            monitor.connect("console")
            monitor.recv(8192)
            monitor.sendall(b"screendump display.ppm\n")
            time.sleep(1)
        info=subprocess.run(["tesseract","display.ppm","stdout"],capture_output=True,text=True,timeout=12).stdout
        print("Guest display:", info.replace(password,"[private]")[:420],flush=True)
    except Exception as exc:
        print(type(exc).__name__)

def run(phase):
    assert os.stat("system.qcow2").st_ino == disk
    serial=pathlib.Path(phase+".log")
    args=["qemu-system-x86_64","-machine","pc,accel=kvm","-cpu","host","-smp","4","-m","7680","-display","none","-vga","std","-nic","none","-rtc","base=localtime","-monitor","unix:console,server=on,wait=off","-serial","file:"+str(serial),"-drive","file=system.qcow2,if=ide,index=0,format=qcow2,cache=none","-boot","order=c"]
    if phase=="install":
        args[-1]="order=c,once=d"
        args+=["-drive","file=../windows.iso,media=cdrom,index=2,readonly=on,format=raw","-drive","file=answer.iso,media=cdrom,index=3,readonly=on,format=raw"]
    proc=subprocess.Popen(args)
    record("power-on",dict(phase=phase,disk=disk,pid=proc.pid))
    start=time.monotonic()
    checkpoint=90
    processed=0
    try:
        while proc.poll() is None:
            if serial.exists():
                lines=serial.read_bytes().split(b"\n")[:-1]
                for line in lines[processed:]:
                    processed+=1
                    if not line.startswith(b"GEA "): continue
                    event=json.loads(line[4:])
                    record(event["action"],event)
                    if event["action"]=="cut" and phase=="install":
                        proc.kill()
                        code=proc.wait(timeout=10)
                        record("cut-power",dict(signal=code,phase=phase,disk=disk))
                        assert code==-9
                        return
                    if event["action"]=="result" and phase=="cold":
                        return
                    if event["action"]=="fail": raise RuntimeError(event)
            elapsed=time.monotonic()-start
            if elapsed>checkpoint:
                checkpoint+=100
                screen()
            if elapsed>1500: raise TimeoutError(phase)
            time.sleep(.1)
        raise RuntimeError("guest exited "+str(proc.returncode))
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
run("install")
time.sleep(5)
run("cold")
