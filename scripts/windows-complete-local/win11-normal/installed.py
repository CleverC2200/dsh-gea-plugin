import json
import hashlib
import os
import pathlib
import re
import secrets
import shutil
import sys
import tarfile
import tempfile
import time
import uuid

from comparison.machine import setup, start_vm
from host import ROOT, SerialChannel, digest, download, monitor, verify_host
from observe import Lines
from guarded import verify_protected

PAIR = ['0.2.0-rc.2.20261218.' + n for n in ('905', '906')]
PREVIOUS = json.loads((ROOT.parent/'windows-predecessors.json').read_text())[-2:]
CHANNEL = 'https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/electron/win-x64-certum/'
NODE = 'https://nodejs.org/dist/v24.14.1/win-x64/node.exe'
SCRIPTS = ['installed.mjs', 'client.ps1', '../360-standard-user.ps1', '../360-ui.ps1', '../restart-first-frame.mjs',
           '../../desktop-update-data.mjs', '../../../desktop/company-workspace.mjs']


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def candidate(tmp, media, source, run, plugin):
    require(re.fullmatch('[a-f0-9]{64}', plugin), 'plugin')
    with tarfile.open(tmp/'gea-updates.tar', 'r:') as archive:
        rows = [i for i in archive if not i.isdir()]
        files = {i.name.removeprefix('./'):i for i in rows}
        require(len(rows) == len(files) and all(i.isfile() for i in rows), 'archive')
        def read(name):
            require(0 < files[name].size < 16000000, 'receipt')
            return json.load(archive.extractfile(files[name]))
        plan = read('packages.json')
        require(plan['source']==source and plan['run']==run and plan['signed'] is True and
                [i['version'] for i in plan['candidates']]==PAIR, 'plan')
        for row in plan['candidates']:
            version = row['version']
            proof = read(version+'/gea-local/result.json')
            require(row['signed'] is True and row['source']==source and row['run']==run and
                    proof['geaSha']==proof['geaPluginSourceSha']==source and proof['unsigned'] is False and
                    proof['runner']['runId']==run and proof['runner']['runAttempt']=='1' and
                    proof['packaged']['version']==version and proof['artifact']==row['artifact'] and
                    proof['sha256']==row['sha256'] and proof['executable']['sha256']==row['exeHash'] and
                    proof['appAsar']['sha256']==row['asarHash'] and proof['windowsSigning']['updateUrl']==CHANNEL, 'identity')
            gea, = [p for p in proof['seed']['packages'] if p['name']=='@cleverc2200/gea-dsh-prototype']
            loaded, = [p for p in proof['freshCompanyProfileProvisioning']['packages'] if p['name']==gea['name']]
            require(loaded['version']==gea['version'] and row['timestampedSigner'].upper()=='E99B9C940D9687EE20540E0B9A5D06D7089A06AD', 'signed package')
            require(gea['sha256']==plugin and gea['version']=='0.0.469', 'embedded-plugin')
        inventory = files[version+'/inventory.txt']
        require(0 < inventory.size < 16000000,'inventory')
        payload=archive.extractfile(inventory).read()
        require(hashlib.sha256(payload).hexdigest()==row['inventorySha256'],'inventory identity')
        lines=payload.decode('utf-16le').split('\r\n')
        compiler,=[lines[i-1] for i in range(2,len(lines),2) if lines[i].lower()=='d3dcompiler_47.dll']
        require(re.fullmatch('F[a-f0-9]{64}',compiler),'compiler')
        row['compilerHash']=compiler[1:]
        name = row['artifact']
        require(re.fullmatch(r'Synear-GEA-[A-Za-z0-9.-]+\.exe', name) and version in name,'artifact')
        for key, filename, local in [('sha256',name,'next.exe'),('blockmap',name+'.blockmap','next.blockmap'),('feed','nightly.yml','nightly.yml')]:
            item = files[version+'/artifacts/'+filename]
            require(0 < item.size < 900000000, 'length')
            with archive.extractfile(item) as src, (media/local).open('xb') as dst:
                shutil.copyfileobj(src,dst)
            require(digest(media/local)==row[key], 'content')
        return row


def inputs(tmp, media, report):
    for row, name in zip(PREVIOUS, ('old','recent')):
        download(row['url'],media/(name+'.exe'),row['sha256'])
    if report['rehearsal']:
        row = PREVIOUS[-1]
        target = dict(row,artifact=row['url'].split('/')[-1])
        shutil.copyfile(media/'recent.exe',media/'next.exe')
        download(CHANNEL+'nightly.yml',media/'nightly.yml', 'b0673b91f244f7e1817b02836292de39585def5b0384a323aaa612f5b45f0728')
    else:
        try:
            target = candidate(tmp,media,report['source'],report['run'],report['plugin'])
        finally:
            for name in ['gea-updates.tar','gea-updates.enc']:
                (tmp/name).unlink(missing_ok=True)
    report['target'] = target
    report['previous'] = PREVIOUS
    report['cases'] = ['Retry'] if report['rehearsal'] else ['Fresh','Recent','Old','Retry']
    (media/'identity.json').write_text(json.dumps(report))
    download(NODE,media/'node.exe','58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f')
    stage_scripts(media)


def stage_scripts(media):
    for path in SCRIPTS:
        src = (ROOT/path).resolve(strict=True)
        dest = media/src.name
        if path.startswith('../../'):
            dest = media/src.parent.name/src.name
            dest.parent.mkdir(exist_ok=True)
        require(dest.resolve().is_relative_to(media.resolve()), 'guest-destination')
        shutil.copyfile(src,dest)
    require((media/'restart-first-frame.mjs').is_file() and (media/'scripts/desktop-update-data.mjs').is_file() and
            (media/'desktop/company-workspace.mjs').is_file(),'data-verifier')


def run(tmp):
    rehearsal = os.environ['GEA_REHEARSAL']
    require(rehearsal in ('true','false') and os.environ['GITHUB_RUN_ATTEMPT']=='1','attempt')
    report = dict(source=os.environ['GITHUB_SHA'],run=os.environ['GITHUB_RUN_ID'],attempt=1,
                  rehearsal=rehearsal=='true',plugin=os.environ['GEA_VERIFIED_PLUGIN_SHA256'])
    media, work = tmp/'media',tmp/'installed'
    media.mkdir(mode=0o700)
    work.mkdir(mode=0o700)
    inputs(tmp,media,report)
    vm = dict(nonce=secrets.token_hex(16),vmId=str(uuid.uuid4()))
    report['files'] = setup(tmp,work,vm,ROOT/'installed.ps1')
    (tmp/'pwsh.zip').unlink()
    report['events'] = []
    output = tmp/'installed.json'
    start = time.monotonic()
    def record(line):
        if not line.startswith(vm['nonce']+' '):
            return
        event = line[33:]
        require(re.fullmatch(r'[a-zA-Z0-9 ._-]{1,240}',event) and len(report['events'])<500,'event')
        report['events'].append(event)
        output.write_text(json.dumps(report))
        print(int(time.monotonic()-start),event,flush=True)
    os.chdir(work)
    proc,tpm = start_vm(vm,True,False)
    port = SerialChannel('serial.sock',0)
    lines = Lines(record)
    try:
        pressed = 0
        last = -60
        while proc.poll() is None:
            now = int(time.monotonic()-start)
            port.pump(lines,now)
            if 2 < now < 32 and now>pressed:
                pressed=now
                monitor('sendkey spc')
            if now-last>=60:
                print('Win11',now,'disk MiB',pathlib.Path('system.qcow2').stat().st_blocks//2048,flush=True)
                last=now
            require(now<(6900 if report['events'] else 2700),'timeout')
            time.sleep(.1)
        port.pump(lines,now)
        report['exit']=proc.returncode
        output.write_text(json.dumps(report))
        events=report['events']
        require(proc.returncode==0 and events[-1:] == ['complete'] and
                [e for e in events if e.endswith(' passed')]==[c+' passed' for c in report['cases']], 'guest')
    finally:
        port.close()
        for process in (proc,tpm):
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=15)

    if not report['rehearsal']:
        os.chdir(tmp)
        shutil.rmtree(work)
        verify_protected(tmp,report)


if __name__ == '__main__':
    verify_host(os.environ)
    require([r['version'] for r in PREVIOUS]==['0.2.0-rc.2.20261211.2','0.2.0-rc.2.20261214.1'], 'predecessors')
    require(all((ROOT/p).is_file() for p in SCRIPTS),'paths')
    if sys.argv[1]=='run':
        run(pathlib.Path(os.environ['RUNNER_TEMP']))
    else:
        require(sys.argv[1]=='check','mode')
        with tempfile.TemporaryDirectory() as tmp:
            stage_scripts(pathlib.Path(tmp))
