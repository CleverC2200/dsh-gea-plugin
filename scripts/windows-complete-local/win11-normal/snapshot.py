import json
import os
import pathlib
import secrets
import shutil
import subprocess
import sys
import uuid

from guarded import Guarded, WARMUP
from host import ROOT, create_diagnostic, digest, verify_host, verify_iso, verify_media
from observe import media, observe_machine

TRUST_STAGES = WARMUP[3:]+['client-before', 'file-check', 'terminal']


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def owner():
    verify_host(os.environ)
    require(os.environ['GITHUB_RUN_ATTEMPT']=='1' and not os.getenv('GH_TOKEN') and not os.getenv('GITHUB_TOKEN'), 'offline')
    return dict(head=os.environ['GITHUB_SHA'],run=os.environ['GITHUB_RUN_ID'],attempt='1')


def stable(rows, resumed):
    def values(kind):
        return [r['data']['value'] for r in rows if r['kind']==kind]
    points = [r['elapsedMs'] for r in rows if r['kind']=='point']
    probes = values('probe')
    stages = TRUST_STAGES if resumed else WARMUP
    index = stages.index('ready')
    return (values('signature')==['Valid']*(1 if resumed else 2) and values('version')==['14.0.1.1410']
            and [p.split()[2] for p in values('point')]==stages
            and points[index+5]-points[index]>=300000
            and [p for p in probes if p.startswith('check ')]==['check '+str(i) for i in range(12)]
            and all([p for p in probes if p.startswith(name+' ')]==[name+' 1']*30 for name in ('active','fsfilter','diskok')))


class Base(Guarded):
    expected=[('B',s) for s in WARMUP]

    def log(self,kind,data):
        if kind=='pulse':
            self.report['beats']+=1
        if kind=='host':
            self.report['latestHost']=dict(state=data['state'],screen=data['screen'],freeMiB=data['freeMiB'])
        row=super().log(kind,data)
        if kind in ('point','end','deadline','failure','disk','failed','vm','media'):
            (self.tmp.parent/'guard-base.json').write_text(json.dumps(self.report))
        return row

    def finished(self):
        return (self.boot_ok(0) and self.pulse and not self.evidence['events']
                and stable(self.evidence['timeline'],False))


def machine_state(root):
    tpm=root/'tpm'
    require(tpm.is_dir() and not tpm.is_symlink(),'tpm')
    state=[root/'system.qcow2',root/'vars.fd']+sorted(tpm.rglob('*'))
    require(len(state)>2 and all(f.is_file() and not f.is_symlink() for f in state),'disk set')
    return state


def seal(base):
    subprocess.run(['qemu-img','check','-q','-f','qcow2',str(base/'system.qcow2')],check=True)
    files=machine_state(base)
    for f in files:
        f.chmod(0o400)
    return {str(p.relative_to(base)):digest(p) for p in files}


def unchanged(base, disks):
    files=machine_state(base)
    require(all(not f.stat().st_mode & 0o222 for f in files) and
            {str(p.relative_to(base)):digest(p) for p in files}==disks, 'snapshot changed')


def boot(work, vm, rec, resumed):
    cwd=pathlib.Path.cwd()
    try:
        return observe_machine(work,vm,rec,True,resumed=resumed)
    finally:
        os.chdir(cwd)


def build(tmp):
    job=owner()
    base=tmp/'guard-base'
    base.mkdir(mode=0o700)
    vm=dict(**job,nonce=secrets.token_hex(16),vmId=str(uuid.uuid4()))
    report=dict(**job,ready=False,acceptance=False,beats=0,protected=dict(events=[],timeline=[]))
    rec=Base(base,vm,report)
    def stage(root):
        (root/'guard-base.json').write_text(json.dumps(job))
        for name in ('snapshot.ps1','resume-guard.ps1'):
            shutil.copyfile(ROOT/name,root/name)
    try:
        rec.log('media',media(tmp,base,vm,stage,base=True))
        require(boot(base,vm,rec,False),'unqualified base')
        snapshot=dict(**job,parent=vm['vmId'],host=digest('/proc/sys/kernel/random/boot_id'),disks=seal(base))
        marker=base/'closed.json'
        marker.write_text(json.dumps(snapshot))
        report.update(ready=True,snapshot=digest(marker))
    finally:
        (tmp/'guard-base.json').write_text(json.dumps(report))


def restore_identity(tmp,vm):
    job=owner()
    base=tmp/'guard-base'
    report=json.loads((tmp/'guard-base.json').read_text())
    marker=base/'closed.json'
    require(report['ready'] is True and report['snapshot']==digest(marker),'base not ready')
    state=json.loads(marker.read_text())
    require(all(vm[k]==report[k]==state[k]==v for k,v in job.items()) and
            state['host']==digest('/proc/sys/kernel/random/boot_id'), 'snapshot owner')
    require(str(uuid.UUID(vm['vmId']))==vm['vmId'] and vm['vmId']!=state['parent'], 'case identity')
    unchanged(base,state['disks'])
    return state


def overlay(base,work):
    shutil.copyfile(base/'vars.fd',work/'vars.fd')
    shutil.copytree(base/'tpm',work/'tpm',copy_function=shutil.copyfile)
    subprocess.run(['qemu-img','create','-q','-f','qcow2','-F','qcow2','-b',str(base/'system.qcow2'),str(work/'system.qcow2')],check=True)


def case_media(work,vm,parent,stage):
    root=work/'media'
    root.mkdir()
    stage(root)
    files=[dict(path=str(f.relative_to(root)),sha256=digest(f)) for f in sorted(root.rglob('*')) if f.is_file()]
    manifest=dict(head=vm['head'],run=vm['run'],attempt=vm['attempt'],vmId=vm['vmId'],parent=parent,scenario='Trust',files=files)
    verify_media(root,manifest)
    require((root/'trust.ps1').is_file() and (root/'node.exe').is_file() and
            not (root/'manifest.json').exists() and not (root/'360.exe').exists(),'case media')
    (root/'manifest.json').write_text(json.dumps(manifest))
    vm['mediaSha256']=digest(root/'manifest.json')
    vm['nonce']=vm['mediaSha256'][:32]
    create_diagnostic(work,vm)
    iso=work/'media.iso'
    subprocess.run(['genisoimage','-quiet','-J','-r','-V','GEA_CASE','-o',str(iso),str(root)],check=True)
    verify_iso(iso,root)
    return dict(manifest=vm['mediaSha256'],files=len(files))


def run_case(tmp,vm,rec,stage):
    state=restore_identity(tmp,vm)
    require(rec.vm is vm and rec.expected==[('B',s) for s in TRUST_STAGES],'case protocol')
    base=tmp/'guard-base'
    work=tmp/('guard-case-'+vm['vmId'])
    work.mkdir(mode=0o700)
    overlay(base,work)
    rec.report['snapshot']=digest(base/'closed.json')
    rec.log('media',case_media(work,vm,state['parent'],stage))
    try:
        return boot(work,vm,rec,True) and stable(rec.evidence['timeline'],True)
    finally:
        unchanged(base,state['disks'])


if __name__=='__main__':
    require(sys.argv[1:]==['base'],'scope')
    build(pathlib.Path(os.environ['RUNNER_TEMP']))
