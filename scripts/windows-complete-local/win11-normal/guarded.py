import json
import re
import time
import secrets
import shutil
import uuid

from host import ROOT, digest
from observe import Recorder, FIELDS, run

CASES = ['Fresh','Recent','Old','Retry']
WARMUP = ['prepared','verified','returned','ready','minute1','minute2','minute3','minute4','minute5']
STAGES = ['client-before','client-end','file-check','terminal']
UPDATE = ['client-before','client-end','apply','file-check','terminal']


def accepted(events, version):
    if events[-1:] != ['complete'] or [e for e in events if e.endswith(' passed')] != [c+' passed' for c in CASES]:
        return False
    for case in CASES:
        steps=[e[len(case)+1:] for e in events if e.startswith(case+' ')]
        required=['start','standard 8192','installer-exit 0','verified '+version,'desktop-shortcut','finished','passed','exit 0']
        if case=='Retry':
            required[3:3]=['retry-entry','retry-click','restart-confirmed '+version]
            if not any(re.fullmatch('download-failed-503 [1-9][0-9]*',e) for e in steps):
                return False
        if case!='Fresh' and not any(re.fullmatch('config-history-session-draft [1-9][0-9]* [1-9][0-9]*',e) for e in steps):
            return False
        if case=='Fresh':
            required.insert(5,'desktop-shortcut')
        if [e for e in steps if e in required]!=required:
            return False
        if not any(e.startswith('successor ') for e in steps) or not any(e.startswith('window-host ') for e in steps):
            return False
    return True


class Guarded(Recorder):
    fields=dict(FIELDS,probe=r'(?:check|pollms|active|drivercount|sensor|fsfilter|diskok) \d{1,12}',client=r'[a-zA-Z0-9 ._-]{1,240}')
    expected=[('B',s) for s in WARMUP+STAGES+UPDATE*(len(CASES)-1)]

    def __init__(self,tmp,vm,report):
        self.report=report
        self.evidence=report['protected']
        self.segment=self.point=self.pulse=None
        super().__init__(tmp,vm)

    def log(self,kind,data):
        row=super().log(kind,data)
        if kind in ('point','end','client','probe','signature','version','failed','result','vm','disk','deadline','media','guest-profile','ack-sent','attached','classification','failure'):
            self.evidence['timeline'].append(row)
            if kind=='client':
                self.evidence['events'].append(data['value'])
            if kind in ('client','point','end','deadline','failure','disk'):
                print('protected',row['elapsedMs'],kind,data,flush=True)
                (self.tmp/'installed.json').write_text(json.dumps(self.report))
        if kind=='pulse':
            self.pulse=time.monotonic()
        if kind=='point':
            self.point=time.monotonic()
            if data['value'].split()[2]=='client-before':
                self.segment=self.point
        return row

    def boot_ok(self,index):
        return not self.reset and not self.reboot and not self.boots

    def overdue(self,now):
        return (now-(self.pulse or self.guest)>240 or now-(self.point or self.guest)>900 or
                now-(self.segment or self.guest)>2400)

    def ack(self,channel):
        if self.pending and not self.bad:
            if channel.stream is None:
                self.bad=True
                return
            channel.stream.sendall(('ACK '+self.vm['nonce']+' '+self.pending+'\n').encode())
            self.sent+=1
            self.log('ack-sent',self.sent)
            self.pending=None

    def finished(self):
        rows=self.evidence['timeline']
        def values(key):
            return [r['data']['value'] for r in rows if r['kind']==key]
        probes=values('probe')
        points=[r['elapsedMs'] for r in rows if r['kind']=='point']
        return (self.boot_ok(0) and self.pulse and values('signature')==['Valid','Valid'] and
                values('version')==['14.0.1.1410'] and
                points[8]-points[3]>=300000 and
                all(probes.count(s)==30 for s in ('active 1','fsfilter 1','diskok 1')) and
                accepted(self.evidence['events'],self.report['target']['version']))


def verify_protected(tmp,report):
    version=report['target']['version']
    if (report['rehearsal'] or report['exit']!=0 or report['cases']!=CASES or
            not accepted(report['events'],version)):
        raise ValueError('unsigned or incomplete control')
    report['protected']=dict(events=[],timeline=[],passed=False)
    vm=dict(head=report['source'],run=report['run'],attempt='1',nonce=secrets.token_hex(16),vmId=str(uuid.uuid4()))
    rec=Guarded(tmp,vm,report)
    def stage(root):
        for row in report['files']:
            name=row['path']
            source=tmp/'media'/name
            if source.is_symlink() or digest(source)!=row['sha256']:
                raise ValueError('changed control media')
            if name=='identity.json':
                identity=json.loads(source.read_text())
                if identity['target']!=report['target'] or identity['run']!=report['run']:
                    raise ValueError('identity')
                (root/name).write_text(json.dumps(dict(identity,protected=True)))
            else:
                (root/name).parent.mkdir(exist_ok=True,parents=True)
                shutil.copyfile(source,root/name)
        for name,expected in [('next.exe',report['target']['sha256']),('installed.ps1',digest(ROOT/'installed.ps1'))]:
            if digest(root/name)!=expected:
                raise ValueError('protected input')
    try:
        if not run(tmp,vm,rec,stage):
            raise ValueError('protected verification incomplete')
        rec.evidence['passed']=True
    finally:
        (tmp/'installed.json').write_text(json.dumps(report))
