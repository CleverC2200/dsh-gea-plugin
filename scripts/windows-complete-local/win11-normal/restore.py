import json
import os
import pathlib
import re
import secrets
import shutil
import time
import uuid
from comparison.machine import setup, start_vm
from host import ROOT, BASELINE, SerialChannel, digest, monitor, verify_host
from observe import Lines


def check(result):
    if not result:
        raise ValueError('postcommit evidence incomplete')


def verify(events):
    boots = [int(s.split()[1]) for s in events if s.startswith('boot ')]
    check(len(boots)==2 and boots[1]>boots[0])
    automatic, = [s for s in events if re.fullmatch('automatic [1-9][0-9]* [1-9][0-9]*',s)]
    cold, = [s for s in events if re.fullmatch('cold [1-9][0-9]* [1-9][0-9]*',s)]
    check(automatic.split()[1]!=cold.split()[1])
    steps = [s for s in events if not s.startswith(('step ','trace '))]
    check(steps==['boot '+str(boots[0]),'standard 8192','legacy-seeded','install 3010','committed','reboot',
                  'boot '+str(boots[1]),'standard 8192','resuming','resume 1603','legacy-registration-files-entries-data',
                  automatic,cold,'restored','complete'])
    start=events.index('resuming')
    end=events.index('legacy-registration-files-entries-data')
    required=['readiness-failed retain-recovery','previous-transaction-begin 0','previous-transaction-remove 0',
              'previous-transaction-commit 0','previous-registration-verified','previous-original-shortcut-reopened']
    check([s[6:] for s in events[start:end] if s.startswith('trace ') and s[6:] in required]==required)
    check(not any(s.startswith('trace previous-transaction-rollback') for s in events))


def run(tmp):
    verify_host(os.environ)
    prior=json.loads((tmp/'receipt.json').read_text())
    check(prior['status']=='passed' and prior['head']==os.environ['GITHUB_SHA'] and prior['run']==os.environ['GITHUB_RUN_ID'])
    prepared=prior['inputs']
    check(digest(tmp/'postcommit.exe')==prepared['files']['postcommit.exe'] and digest(tmp/'media/previous.exe')==BASELINE)
    base=tmp/'crossboot'
    work=base/'vm'
    media=base/'media'
    work.mkdir(parents=True,mode=0o700)
    media.mkdir(mode=0o700)
    os.link(tmp/'windows.iso',base/'windows.iso')
    shutil.copyfile(tmp/'postcommit.exe',media/'postcommit.exe')
    shutil.copyfile(tmp/'media/previous.exe',media/'previous.exe')
    for script in ('360-ui.ps1','360-standard-user.ps1'):
        shutil.copyfile(ROOT.parent/script,media/script)
    vm=dict(nonce=secrets.token_hex(16),vmId=str(uuid.uuid4()))
    files=setup(base,work,vm,ROOT/'restore.ps1')
    print('T5 inputs',json.dumps(dict(head=prior['head'],run=prior['run'],files=files)),flush=True)
    os.chdir(work)
    events=[]
    def record(line):
        if line.startswith(vm['nonce']+' '):
            message=line[33:]
            check(len(events)<200 and re.fullmatch('[a-zA-Z0-9 ._-]{1,210}',message))
            print('T5',message,flush=True)
            events.append(message)
    proc,tpm=start_vm(vm,True,False)
    port=SerialChannel('serial.sock',0)
    lines=Lines(record)
    start=time.monotonic()
    try:
        pressed=0
        while proc.poll() is None:
            now=int(time.monotonic()-start)
            port.pump(lines,now)
            if 2<now<32 and now>pressed:
                monitor('sendkey spc')
                pressed=now
            check(now<4800)
            time.sleep(.1)
        port.pump(lines,now)
        check(proc.returncode==0)
        verify(events)
        print('T5 previous registration, original shortcut and new PID verified',flush=True)
    finally:
        port.close()
        for process in (proc,tpm):
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=15)


if __name__=='__main__':
    run(pathlib.Path(os.environ['RUNNER_TEMP']))
