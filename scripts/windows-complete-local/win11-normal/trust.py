import base64
import hashlib
import json
import os
import pathlib
import re
import secrets
import shutil
import sys
import uuid
from host import ROOT, digest, download, verify_host
from installed import NODE, PREVIOUS, require
from nsis import BUILD, SOURCE, VERSION, Diagnostic, fetch_original
from snapshot import TRUST_STAGES, run_case, stable

CONTROL='6af340a6ad14b9090bd485d8b12791bb37c3d53d40d84442dc088c17541b7196'
VERIFIER=ROOT.parents[2]/'desktop/windows-update-trust.mjs'
CERT=ROOT.parents[2]/'desktop/build/codesign-certum.cer'


def inputs(tmp):
    require(digest(tmp/'next.exe')==CONTROL,'negative control')
    require([p['version'] for p in PREVIOUS]==['0.2.0-rc.2.20261211.2','0.2.0-rc.2.20261214.1'],'published controls')
    controls=tmp/'controls'
    controls.mkdir(mode=0o700)
    for row,key in zip(PREVIOUS,('old','recent')):
        download(row['url'],controls/(key+'.exe'),row['sha256'])
    download(NODE,controls/'node.exe','58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f')


def trusted_events(events):
    return (events[:2]==['Trust start','Trust standard 8192'] and len(events)==8 and
            events[5:]==['Trust verified','Trust exit 0','complete'] and
            all(re.fullmatch('Trust '+outcome+r' [0-9]{1,8}',event) for outcome,event in
                zip(('unsigned GEA_UPDATE_UNSIGNED','recent verified-twice','old verified-twice'),events[2:5])))


class Trust(Diagnostic):
    expected=[('B',s) for s in TRUST_STAGES]

    def finished(self):
        return (self.boot_ok(0) and self.pulse and stable(self.evidence['timeline'],True) and
                trusted_events(self.evidence['events']))


def check(tmp, standalone=False):
    run=os.environ['GITHUB_RUN_ID']
    head=os.environ['GITHUB_SHA']
    vm=dict(head=head,run=run,attempt='1',nonce=secrets.token_hex(16),vmId=str(uuid.uuid4()))
    report=dict(head=head,run=run,source=SOURCE,build=BUILD,verifier=digest(VERIFIER),
                acceptance=False,diagnosticComplete=False,beats=0,protected=dict(events=[],timeline=[]))
    def stage(root):
        controls=tmp/'controls'
        files={}
        for key,row,file in [('unsigned',dict(version=VERSION,sha256=CONTROL),tmp/'next.exe'),
                ('old',PREVIOUS[0],controls/'old.exe'),('recent',PREVIOUS[1],controls/'recent.exe')]:
            require(digest(file)==row['sha256'],'wrong control')
            with file.open('rb') as src:
                sha=base64.b64encode(hashlib.file_digest(src,'sha512').digest()).decode()
            files[key]=dict(version=row['version'],sha256=row['sha256'],sha512=sha)
            shutil.copyfile(file,root/(key+'.exe'))
        report['controls']=files
        (root/'controls.json').write_text(json.dumps(files))
        for source in (controls/'node.exe',CERT,VERIFIER,ROOT/'trust.ps1',ROOT/'trust.mjs',ROOT.parent/'360-standard-user.ps1'):
            shutil.copyfile(source,root/source.name)
    if standalone:
        from comparison.machine import setup
        from fresh import observe_once
        work=tmp/'native-verification'
        work.mkdir(mode=0o700)
        media=tmp/'media'
        media.mkdir(mode=0o700)
        stage(media)
        report.pop('protected')
        report.pop('beats')
        report.update(events=[],scenario='windows-trust-only',guardSnapshot=False)
        files=setup(tmp,work,vm,ROOT/'trust-check.ps1')
        report['media']=files
        require(any(r['path']==VERIFIER.name and r['sha256']==report['verifier'] for r in files),'verifier')
        def passed(events):
            report['diagnosticComplete']=trusted_events(events)
            return report['diagnosticComplete']
        observe_once(work,vm,report,tmp/'installed.json',vm,passed)
        return
    rec=Trust(tmp,vm,report)
    try:
        report['diagnosticComplete']=bool(run_case(tmp,vm,rec,stage))
        require(report['diagnosticComplete'],'incomplete trust check')
    finally:
        (tmp/'installed.json').write_text(json.dumps(report))


if __name__=='__main__':
    verify_host(os.environ)
    tmp=pathlib.Path(os.environ['RUNNER_TEMP'])
    require(os.environ['GITHUB_RUN_ATTEMPT']=='1' and os.environ['GEA_NSIS_CASE']=='Trust','scope')
    if sys.argv[1:]==['prepare']:
        fetch_original(tmp)
        require(digest(tmp/'next.exe')==CONTROL,'control changed')
    elif sys.argv[1:]==['inputs']:
        inputs(tmp)
    else:
        require(sys.argv[1:] in (['snapshot'],['standalone']) and not os.getenv('GH_TOKEN') and not os.getenv('GITHUB_TOKEN'),'phase')
        check(tmp,sys.argv[1]=='standalone')
