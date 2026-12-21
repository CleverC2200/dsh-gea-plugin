import json
import os
import pathlib
import re
import secrets
import shutil
import time
import uuid
from comparison.machine import setup, start_vm
from host import ROOT, SerialChannel, digest, monitor, verify_host
from observe import Lines, Recorder
from restore import receive


def check(value):
    if not value:
        raise ValueError('invalid-fresh-diagnostic')


def run(tmp):
    verify_host(os.environ)
    check(os.environ.get('GEA_FRESH_1618')=='true' and os.environ['GITHUB_RUN_ATTEMPT']=='1')
    media=tmp/'media'
    work=tmp/'fresh-machine'
    work.mkdir(mode=0o700)
    row=json.loads((media/'identity.json').read_text())
    check(row['diagnostic']=='fresh-1618' and row['signed'] is False and
          row['helperSource']=='dd1978d6b57f6331131c5a47102abb5913b7bff4' and
          row['source']=='810d5032fb1ea61e84c1d72193a1a49de5d79139' and
          row['version']=='0.2.0-rc.2.20261218.906' and row['head']==os.environ['GITHUB_SHA'] and
          row['run']==os.environ['GITHUB_RUN_ID'] and digest(media/'next.exe')==row['sha256'])
    check(row['entries']==15522)
    check(all(re.fullmatch('[a-f0-9]{64}',row[k]) for k in ('sha256','msi','helper','manifest','client','asar','executable')))
    for script in ('../360-standard-user.ps1','../360-ui.ps1','client.ps1'):
        shutil.copyfile(ROOT/script,media/pathlib.Path(script).name)
    vm=dict(nonce=secrets.token_hex(16),vmId=str(uuid.uuid4()))
    files=setup(tmp,work,vm,ROOT/'fresh.ps1')
    result=dict(identity=row,files=files,events=[],status='incomplete',acceptance=False)
    def passed(events):
        return events[-1:]==['complete'] and 'standard 8192' in events and 'outer 0' in events and 'verified' in events
    observe_once(work,vm,result,tmp/'receipt.json',dict(row,attempt=1),passed)


def observe_once(work,vm,result,output,identity,passed):
    output.write_text(json.dumps(result))
    os.chdir(work)
    events=result['events']
    seen=set()
    def record(line):
        before=len(events)
        receive(line,vm['nonce'],port,seen,events)
        if len(events)>before:
            output.write_text(json.dumps(result))
    rec=Recorder(work,identity)
    proc,tpm=start_vm(vm,True,False)
    port=SerialChannel('serial.sock',0)
    qmp=SerialChannel('qmp',0)
    lines=Lines(record)
    system=Lines(rec.qmp,262144)
    connected=pressed=0
    start=time.monotonic()
    try:
        while proc.poll() is None:
            now=int(time.monotonic()-start)
            qmp.pump(system,now)
            if qmp.stream and qmp.connections>connected:
                qmp.stream.sendall(b'{"execute":"qmp_capabilities"}\n')
                connected=qmp.connections
            port.pump(lines,now)
            if 2<now<32 and now>pressed:
                monitor('sendkey spc')
                pressed=now
            check(now<5100)
            time.sleep(.1)
        qmp.pump(system,now)
        port.pump(lines,now)
        result.update(vmExit=proc.returncode,shutdown=rec.shutdown,serial=port.summary())
        success=not rec.bad and rec.shutdown and proc.returncode==0 and passed(events)
        result['status']='diagnostic-passed' if success else 'diagnostic-failed'
        output.write_text(json.dumps(result))
        if not success:
            raise ValueError("incomplete-offline-diagnostic")
    finally:
        for channel in (port,qmp):
            channel.close()
        for process in (proc,tpm):
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=15)


if __name__=='__main__':
    run(pathlib.Path(os.environ['RUNNER_TEMP']))
