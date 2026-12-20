import json
import fcntl
import os
import pathlib
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import time
import tempfile
import socket
import uuid
import zipfile

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from host import ROOT, SerialChannel, api, create_diagnostic, digest, download, monitor, observe_screen, qemu_arguments, verify_host, verify_iso
from observe import Lines

CASES = ['locked', 'missing', 'interrupted', 'failed', 'restart']
FILES = {'channel.cjs','ordinary.txt','required.txt','study.msi','Update.exe','identity.json','products.ps1','Launcher.exe','node.exe','resume.cjs','installation-readiness.cjs','paused/replay.exe'}
FILES.update(f'{v}/{f}' for v in ('913','914') for f in ('GEA Desktop.exe','resources/app.asar','version','study.dll'))
FILES.update(f'{v}/{f}' for v in ('old','next') for f in ('replay.exe','setup.msi'))
STAGES = set('check-required offline invalid corrupt resume latest cold channel-repair channel-uninstall reopened-msi setup provisioned connected begin restarted baseline installed-msi installed-side before-msi before-side locked updating-msi updating-side updated-side updated-msi interrupted-side interrupted-msi removed armed reboot after-msi after-side repeat-side held servicing repair uninstall complete failed'.split())


def receive(tmp):
    run = os.environ['GITHUB_RUN_ID']
    head = os.environ['GITHUB_SHA']
    if api('actions/runs/'+run)['head_sha'] != head:
        raise ValueError('head')
    for _ in range(100):
        jobs = api('actions/runs/'+run+'/attempts/1/jobs?per_page=100')['jobs']
        matches = [j for j in jobs if j['name']=='windows-directory-study / prepare']
        if len(matches)==1 and matches[0]['status']=='completed':
            if matches[0]['conclusion']!='success' or matches[0]['head_sha']!=head:
                raise ValueError('preparation')
            break
        time.sleep(15)
    else:
        raise TimeoutError('prepare')
    rows = api('actions/runs/'+run+'/artifacts')['artifacts']
    sealed, = [r for r in rows if r['name']=='study-sealed-1' and not r['expired']]
    path=tmp/'sealed.zip'
    with path.open('xb') as output:
        subprocess.run(['gh','api','repos/'+os.environ['GITHUB_REPOSITORY']+'/actions/artifacts/'+str(sealed['id'])+'/zip'], stdout=output, check=True)
    if 'sha256:'+digest(path)!=sealed['digest']:
        raise ValueError('digest')
    with zipfile.ZipFile(path) as z:
        if sorted(z.namelist())!=['gea-updates.enc','key.bin']:
            raise ValueError('sealed')
        z.extractall(tmp)
    subprocess.run(['node',str(ROOT/'transport.mjs'),'open'], check=True)
    media=tmp/'media'
    media.mkdir(mode=0o700)
    with tarfile.open(tmp/'gea-updates.tar') as archive:
        entries=[item for item in archive if not item.isdir()]
        if sorted(item.name.removeprefix('./') for item in entries)!=sorted(FILES):
            raise ValueError('files')
        for item in entries:
            if not item.isfile() or item.size>250000000:
                raise ValueError('input')
            dest=media/item.name.removeprefix('./')
            dest.parent.mkdir(parents=True,exist_ok=True)
            with archive.extractfile(item) as stream, dest.open('xb') as output:
                shutil.copyfileobj(stream,output)
    if json.loads((media/'identity.json').read_text())!=dict(head=head,run=run,attempt='1'):
        raise ValueError('identity')


def setup(tmp, base, vm, entry=HERE/'compare.ps1'):
    assets=json.loads((ROOT/'assets.json').read_text())
    media=tmp/'media'
    if digest(tmp/'windows.iso')!=assets['iso']['sha256']:
        raise ValueError('windows')
    download(assets['pwsh']['url'],tmp/'pwsh.zip',assets['pwsh']['sha256'])
    with zipfile.ZipFile(tmp/'pwsh.zip') as z:
        if any(n.startswith('/') or '..' in n.split('/') or '\\' in n for n in z.namelist()):
            raise ValueError('archive')
        z.extractall(media/'pwsh')
    shutil.copyfile(entry,media/entry.name)
    files=[dict(path=str(p.relative_to(media)),sha256=digest(p)) for p in sorted(media.rglob('*')) if p.is_file()]
    (media/'manifest.json').write_text(json.dumps(dict(**vm,files=files)))
    vm['mediaSha256']=digest(media/'manifest.json')
    cmd=(ROOT/'observe.cmd').read_text().replace('OfflineObservation','GEA Study').replace('observe.ps1',entry.name).replace('-Vm @VM@','-Vm @VM@ -Setup')
    cmd=cmd.replace('@HASH@',vm['mediaSha256']).replace('@VM@',vm['vmId']).replace('@NONCE@',vm['nonce'])
    (media/'GEA-BOOT.CMD').write_bytes(cmd.replace('\n','\r\n').encode('ascii'))
    answer=tmp/'answer'
    answer.mkdir(mode=0o700)
    template=(ROOT/'answer.xml').read_text()
    if entry.name in ('compare.ps1','restore.ps1'):
        template=template.replace('<LogonCount>1</LogonCount>','<LogonCount>4</LogonCount>')
    (answer/'Autounattend.xml').write_text(template.replace('@PASSWORD@','Qa2!'+secrets.token_hex(20)))
    create_diagnostic(base,vm)
    for folder,label in [(answer,'GEA_SETUP'),(media,'GEA_WIN11')]:
        iso=base/(folder.name+'.iso')
        subprocess.run(['genisoimage','-quiet','-J','-r','-V',label,'-o',str(iso),str(folder)],check=True)
        verify_iso(iso,folder)
    shutil.copyfile('/usr/share/OVMF/OVMF_VARS_4M.ms.fd',base/'vars.fd')
    (base/'tpm').mkdir()
    subprocess.run(['qemu-img','create','-f','qcow2',str(base/'system.qcow2'),'84G'],check=True)
    return [f for f in files if not f['path'].startswith('pwsh/')]


def bounded(value):
    if isinstance(value,dict):
        return len(value)<=22 and all(re.fullmatch('[A-Za-z]{1,25}',k) and bounded(v) for k,v in value.items())
    if isinstance(value,str):
        return bool(re.fullmatch(r'[A-Za-z0-9.-]{0,65}',value))
    return value is None or (isinstance(value,int) and abs(value)<2**50)


def clone(base,root):
    for name in ('vars.fd','diagnostic.img'):
        shutil.copyfile(base/name,root/name)
    for name in ('answer.iso','media.iso'):
        os.link(base/name,root/name)
    shutil.copytree(base/'tpm',root/'tpm')
    subprocess.run(['qemu-img','create','-f','qcow2','-F','qcow2','-b',str(base/'system.qcow2'),str(root/'system.qcow2')],check=True)


def check_kvm():
    if not os.access('/dev/kvm',os.R_OK|os.W_OK):
        subprocess.run(['sudo','setfacl','-m',f'u:{os.getuid()}:rw','/dev/kvm'],check=True)
    with open('/dev/kvm','r+b',buffering=0) as device:
        if fcntl.ioctl(device,0xAE00,0)!=12:
            raise ValueError('kvm-version')


def start_vm(vm, fresh, paused):
    check_kvm()
    tpm=subprocess.Popen(['swtpm','socket','--tpm2','--tpmstate','dir=tpm','--ctrl','type=unixio,path=tpm.sock','--terminate'],stdout=subprocess.DEVNULL)
    for _ in range(120):
        if pathlib.Path('tpm.sock').exists():
            break
        time.sleep(.05)
    args=qemu_arguments(vm)
    if not fresh:
        args[args.index('order=c,once=d')]='order=c'
    args+=['-qmp','unix:qmp,server=on,wait=off']
    if paused:
        args.append('-S')
    proc=subprocess.Popen(args,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
    for _ in range(100):
        if proc.poll() is not None:
            error=proc.stderr.read(8192).decode('utf-8','replace')
            if tpm.poll() is None:
                tpm.terminate()
                tpm.wait(timeout=10)
            cause=next((k for k in ('Failed to get','Permission denied','No such file','is locked','Invalid argument','Could not open','Cannot open','tpm','KVM','backing','No space','Could not initialize','Failed to connect') if k in error),'other')
            if paused:
                print(re.sub(r'[^A-Za-z0-9 ./_:-]', '', error)[:450],file=sys.stderr)
            raise RuntimeError('qemu-start-'+cause+'-'+str(proc.returncode))
        if pathlib.Path('qmp').exists() and pathlib.Path('console').exists():
            time.sleep(.6)
            if proc.poll() is None:
                return proc,tpm
        time.sleep(.1)
    raise TimeoutError('qemu-monitor')


def smoke(vm):
    with tempfile.TemporaryDirectory() as name:
        previous=pathlib.Path.cwd()
        try:
            tmp=pathlib.Path(name)
            for folder in ('base','locked'):
                root=tmp/folder
                root.mkdir()
                os.chdir(root)
                if folder=='base':
                    for file in ('../windows.iso','answer.iso','media.iso','diagnostic.img'):
                        pathlib.Path(file).write_bytes(bytes(1024*1024))
                    shutil.copyfile('/usr/share/OVMF/OVMF_VARS_4M.ms.fd','vars.fd')
                    pathlib.Path('tpm').mkdir()
                    subprocess.run(['qemu-img','create','-f','qcow2','system.qcow2','84G'],check=True)
                else:
                    clone(tmp/'base',root)
                proc,tpm=start_vm(vm,folder=='base',True)
                with socket.socket(socket.AF_UNIX) as qmp:
                    qmp.settimeout(5)
                    qmp.connect('qmp')
                    qmp.recv(8192)
                    qmp.sendall(b'{"execute":"qmp_capabilities"}\n')
                    qmp.recv(8192)
                    qmp.sendall(b'{"execute":"quit"}\n')
                    qmp.recv(8192)
                if proc.wait(timeout=15)!=0 or tpm.wait(timeout=15)!=0:
                    raise ValueError('smoke-exit')
        finally:
            os.chdir(previous)


def frame(nonce,line):
    marker=nonce+' {'
    if marker not in line:
        return None
    return json.loads('{'+line.split(marker,1)[1])


def current(retry,cold):
    for record in (retry,cold):
        if not record or record.get('target')!=914 or record.get('native')!={'state':5,'version':914}:
            return False
        if not all(record.get(key) is True for key in ('checked','ready','bound','original','data')):
            return False
        app=record.get('opened') or {}
        if app.get('version')!=914 or not app.get('window') or not app.get('host') or not app.get('child') or not app.get('process'):
            return False
    return all(retry.get(key) is True for key in ('retry','originalCache','repaired','fetched')) and all(
        retry['opened'][key]!=cold['opened'][key] for key in ('process','child'))


def drive(tmp, vm, case, log):
    base=tmp/'base'
    root=tmp/case
    fresh=case=='base'
    if not fresh:
        root.mkdir(mode=0o700)
        clone(base,root)
    os.chdir(root)
    if shutil.disk_usage(root).free<6000*1048576:
        raise ValueError('capacity')
    proc,tpm=start_vm(vm,fresh,False)
    log('start',case,proc.pid)
    port=SerialChannel('serial.sock',0)
    qmp=SerialChannel('qmp',0)
    marks=[]
    resets=[]
    start=time.monotonic()
    last=start
    def record(line):
        nonlocal last
        row=frame(vm['nonce'],line)
        if row is None:
            return
        if (set(row)!={'stage','case','ms','boot','facts'} or not bounded(row) or
                row['stage'] not in STAGES or row['case'] not in ('base',case)):
            raise ValueError('frame')
        last=time.monotonic()
        marks.append(row)
        log('event',case,row)
        if row['stage']=='connected' and not fresh:
            port.stream.sendall((vm['nonce']+' '+case+'\n').encode())
    def machine(line):
        event=json.loads(line).get('event')
        if event in ('RESET','SHUTDOWN','STOP','GUEST_PANICKED','BLOCK_IO_ERROR'):
            log('machine',case,event)
            if event=='RESET':
                resets.append(len(marks))
    reader=Lines(record,16384)
    events=Lines(machine)
    previous=-60
    pressed=0
    active=False
    while True:
        elapsed=time.monotonic()-start
        port.pump(reader,elapsed)
        qmp.pump(events,elapsed)
        if not active and qmp.stream:
            qmp.stream.sendall(b'{"execute":"qmp_capabilities"}\n')
            active=True
        if proc.poll() is not None:
            break
        if fresh and 2<elapsed<32 and int(elapsed)>pressed:
            pressed=int(elapsed)
            try:
                monitor('sendkey spc')
            except OSError:
                pass
        if elapsed-previous>45:
            previous=elapsed
            log('heartbeat',case,dict(pid=proc.pid,seconds=int(elapsed),diskMiB=pathlib.Path('system.qcow2').stat().st_blocks//2048,screen=observe_screen()))
        if elapsed>(2400 if fresh else 900) or (not fresh and time.monotonic()-last>330):
            log('deadline',case,len(marks))
            raise TimeoutError(case)
        time.sleep(.2)
    port.close()
    qmp.close()
    log('qemu-exit',case,proc.returncode)
    tpm.wait(timeout=20)
    stages=[r['stage'] for r in marks]
    reboot=(case!='restart' or ('reboot' in stages and 'restarted' in stages and
            any(stages.index('reboot')<i<=stages.index('restarted') for i in resets) and
            marks[stages.index('restarted')]['boot']!=marks[stages.index('reboot')]['boot']))
    ok=proc.returncode==0 and ('provisioned' if fresh else 'complete') in stages and 'failed' not in stages and reboot
    if not fresh:
        facts={row['stage']:row['facts'] for row in marks}
        channel=current(facts.get('resume'),facts.get('cold'))
        log('channel',case,channel)
        ok=ok and channel
    log('end',case,dict(exit=proc.returncode,complete=ok,restartVerified=reboot if case=='restart' else None))
    return ok


def main():
    verify_host(os.environ)
    if os.environ['GITHUB_RUN_ATTEMPT']!='1' or os.environ.get('GEA_DIRECTORY_STUDY')!='true':
        raise ValueError('scope')
    tmp=pathlib.Path(os.environ['RUNNER_TEMP'])
    if sys.argv[1]=='receive':
        try:
            receive(tmp)
        finally:
            for name in ('private.pem','public.pem','sealed.zip','gea-updates.tar','gea-updates.enc','key.bin'):
                (tmp/name).unlink(missing_ok=True)
        return
    vm=dict(head=os.environ['GITHUB_SHA'],run=os.environ['GITHUB_RUN_ID'],attempt='1',vmId=str(uuid.uuid4()),nonce=secrets.token_hex(16))
    if sys.argv[1]=='smoke':
        smoke(vm)
        return
    base=tmp/'base'
    base.mkdir(mode=0o700)
    def log(kind,case,data):
        with (tmp/'study.jsonl').open('a') as output:
            output.write(json.dumps(dict(utcMs=time.time_ns()//1000000,kind=kind,case=case,data=data))+'\n')
    log('source','base',dict(head=vm['head'],run=vm['run']))
    log('inputs','base',setup(tmp,base,vm))
    if not drive(tmp,vm,'base',log):
        raise ValueError('provisioning')
    results=[]
    for case in CASES:
        results.append(drive(tmp,vm,case,log))
        if len(results)==1 and not results[0]:
            break
    if len(results)!=5 or not all(results):
        raise ValueError('incomplete-comparison')


if __name__=='__main__':
    main()
