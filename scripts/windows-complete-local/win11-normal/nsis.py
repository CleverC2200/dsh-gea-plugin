import base64
import hashlib
import json
import os
import pathlib
import re
import secrets
import shutil
import subprocess
import sys
import uuid
import zipfile

from guarded import Guarded, WARMUP, STAGES
from host import ROOT, api, digest, download, verify_host
from installed import NODE, PREVIOUS, require, stage_scripts
from observe import run

SOURCE = 'cde8b49094542e3008724bbdf2e5deddcede1333'
BUILD = '50762351019'
VERSION = '0.2.0-rc.2.20261218.906'
SETUP = 'Synear-GEA-'+VERSION+'-win-x64-complete-local-unsigned.exe'
CASES = {'Fresh': None, 'Recent': 'recent', 'Retry': 'old'}


def prepare(tmp):
    head = os.environ['GITHUB_SHA']
    subprocess.run(['git','merge-base','--is-ancestor',SOURCE,head],check=True)
    subprocess.run(['git','diff','--exit-code','--quiet',SOURCE,head,'--','.',':!scripts/windows-complete-local/win11-normal',':!.github/workflows/delivery-fixtures.yml'],check=True)
    fetch_original(tmp)


def fetch_original(tmp):
    path = 'actions/runs/'+BUILD
    build = api(path)
    require(build['head_sha']==SOURCE and build['run_attempt']==1 and build['conclusion']=='success' and
            build['event']=='workflow_dispatch' and build['head_branch']==os.environ['GITHUB_REF_NAME'] and
            build['path']=='.github/workflows/delivery-fixtures.yml' and
            build['actor']['login']==build['triggering_actor']['login']=='CleverC2200', 'build')
    artifacts = api(path+'/artifacts')['artifacts']
    def fetch(name, dest, limit):
        item, = [r for r in artifacts if r['name']==name]
        require(not item['expired'] and item['size_in_bytes']<limit and
                item['workflow_run']['head_sha']==SOURCE and str(item['workflow_run']['id'])==BUILD, 'archive')
        with dest.open('xb') as output:
            subprocess.run(['gh','api','repos/'+os.environ['GITHUB_REPOSITORY']+'/actions/artifacts/'+str(item['id'])+'/zip'],stdout=output,stderr=subprocess.DEVNULL,check=True)
        require(item['digest']=='sha256:'+digest(dest),'artifact hash')
        return zipfile.ZipFile(dest)
    with fetch('gea-plugin-'+SOURCE,tmp/'plugin.zip',65536) as z:
        plugin=json.loads(z.read('candidate-source.json'))
    with fetch(SETUP.removesuffix('-local-unsigned.exe'),tmp/'build.zip',500000000) as z:
        receipt, = [n for n in z.namelist() if n.endswith('/gea-local/result.json')]
        file, = [n for n in z.namelist() if n.endswith('/unsigned-artifacts/'+SETUP)]
        data=json.loads(z.read(receipt))
        require(data['geaSha']==data['geaPluginSourceSha']==plugin['head']==SOURCE and
                data['runner']['runId']==plugin['run']==BUILD and data['runner']['runAttempt']=='1' and
                data['unsigned'] is True and plugin['unsigned'] is True and not data.get('windowsInstaller') and
                data['artifact']==plugin['installer']==SETUP and data['packaged']['version']==plugin['version']==VERSION and
                data['packaged']['geaBrandingCommit']==SOURCE and data['windowsSigning'] is None, 'identity')
        gea, = [p for p in data['seed']['packages'] if p['name']=='@cleverc2200/gea-dsh-prototype']
        require(gea['sha256']==plugin['plugin']['sha256'] and gea['version']==plugin['loaded']['version']=='0.0.469','plugin')
        with z.open(file) as src, (tmp/'next.exe').open('xb') as dst:
            shutil.copyfileobj(src,dst)
    require(digest(tmp/'next.exe')==data['sha256']==plugin['installerSha256'],'setup')
    target=dict(artifact=SETUP,version=VERSION,sha256=data['sha256'],exeHash=data['executable']['sha256'],
                asarHash=data['appAsar']['sha256'],plugin=gea['sha256'],signed=False)
    (tmp/'nsis.json').write_text(json.dumps(target))


def observed(events, case):
    rows=[event.removeprefix(case+' ') for event in events if event.startswith(case+' ')]
    if events[-1:]!=['complete'] or rows[:2]!=['start','standard 8192'] or rows[-2:]!=['diagnosed','exit 0']:
        return False
    if 'installer-exit 0' not in rows or 'unsigned-checked' not in rows:
        return False
    if case=='Fresh':
        windows=[r.split()[1] for r in rows if re.fullmatch(r'window-host \d+ \d+ (200|401|403)',r)]
        return ('verified '+VERSION in rows and rows.count('desktop-shortcut')==2 and len(set(windows))==len(windows)==2
                and sum(r.startswith('closed ') for r in rows)==2 and all('responsive '+pid in rows for pid in windows))
    if 'feed-requested '+VERSION not in rows or not any(re.fullmatch('served-full [1-9][0-9]+',r) for r in rows):
        return False
    expected=['download-failed-503','retry-entry','retry-click'] if case=='Retry' else []
    expected+=['served-full','blocked-signature']
    return [r.split()[0] for r in rows if r.split()[0] in expected]==expected and 'restart-click' not in rows


class Diagnostic(Guarded):
    expected=[('B',s) for s in WARMUP+STAGES]

    def log(self,kind,data):
        if kind=='pulse':
            self.report['beats']+=1
        if kind=='host':
            self.report['latestHost']=dict(state=data['state'],screen=data['screen'],freeMiB=data['freeMiB'])
        return super().log(kind,data)

    def finished(self):
        rows=self.evidence['timeline']
        def values(key):
            return [r['data']['value'] for r in rows if r['kind']==key]
        probes=values('probe')
        points=[r['elapsedMs'] for r in rows if r['kind']=='point']
        return (self.boot_ok(0) and self.pulse and values('signature')==['Valid','Valid'] and
                values('version')==['14.0.1.1410'] and len(points)==len(self.expected) and
                points[8]-points[3]>=300000 and
                all(probes.count(s)==30 for s in ('active 1','fsfilter 1','diskok 1')) and
                observed(self.evidence['events'],self.report['case']))


def observe(tmp, case):
    target=json.loads((tmp/'nsis.json').read_text())
    require(target['signed'] is False and digest(tmp/'next.exe')==target['sha256'],'setup')
    vm=dict(head=os.environ['GITHUB_SHA'],run=os.environ['GITHUB_RUN_ID'],attempt='1',
            nonce=secrets.token_hex(16),vmId=str(uuid.uuid4()))
    report=dict(source=SOURCE,build=BUILD,head=vm['head'],run=vm['run'],case=case,target=target,
                acceptance=False,beats=0,protected=dict(events=[],timeline=[]),diagnosticComplete=False)
    rec=Diagnostic(tmp,vm,report)
    def stage(root):
        shutil.copyfile(tmp/'next.exe',root/'next.exe')
        require(digest(root/'next.exe')==target['sha256'],'staged setup')
        if CASES[case]:
            row=PREVIOUS[0 if case=='Retry' else 1]
            download(row['url'],root/(CASES[case]+'.exe'),row['sha256'])
            report['baseline']=dict(version=row['version'],sha256=row['sha256'])
            with (root/'next.exe').open('rb') as f:
                sha=base64.b64encode(hashlib.file_digest(f,'sha512').digest()).decode()
            feed=dict(version=VERSION,path=SETUP,sha512=sha,files=[dict(url=SETUP,sha512=sha,size=(root/'next.exe').stat().st_size)])
            report['loopbackOnly']=feed
            (root/'nightly.yml').write_text(json.dumps(feed))
        download(NODE,root/'node.exe','58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f')
        stage_scripts(root)
        shutil.copyfile(ROOT/'installed.ps1',root/'installed.ps1')
        (root/'identity.json').write_text(json.dumps(dict(diagnostic='nsis-b',protected=True,
            cases=[case],target=target,previous=PREVIOUS,acceptance=False)))
    try:
        report['diagnosticComplete']=bool(run(tmp,vm,rec,stage))
        require(report['diagnosticComplete'],'incomplete NSIS diagnostic')
    finally:
        (tmp/'installed.json').write_text(json.dumps(report))


if __name__=='__main__':
    verify_host(os.environ)
    tmp=pathlib.Path(os.environ['RUNNER_TEMP'])
    case=os.environ['GEA_NSIS_CASE']
    require(case in CASES and os.environ['GITHUB_RUN_ATTEMPT']=='1','case')
    if sys.argv[1:] == ['prepare']:
        prepare(tmp)
    else:
        require(sys.argv[1:]==['run'] and not os.getenv('GH_TOKEN') and not os.getenv('GITHUB_TOKEN'),'offline')
        observe(tmp,case)
