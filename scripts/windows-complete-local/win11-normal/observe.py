import hashlib
import tempfile
import json
import os
import pathlib
import re
import secrets
import shutil
import subprocess
import time
import uuid
import zipfile

from host import ROOT, SerialChannel, create_diagnostic, digest, download, monitor, observe_screen, qemu_arguments, verify_host, verify_iso

GUARD = 'db9420ab547a8e8eaad1c11524325ab2e5d12b442c74b3e99f69a46a59c61373'
EXPECTED = [(group, stage) for group in 'B' for stage in (
    'prepared', 'verified', 'returned', 'ready', 'minute1', 'minute2', 'minute3', 'minute4', 'minute5',
    'msi-before', 'msi-returned', 'msi-verified', 'msi-removed', 'terminal'
) if group == 'B' or stage != 'returned']
PHASE = '(?:bootstrap|runtime|entry|disk|processes|supervisor|signature|inspect|written|waiting|confirmed|installing|defense|sleep|preflight|install|content|remove|complete)'
FIELDS = {
    'step': PHASE,
    'pulse': r'\d{1,10} \d{1,14}',
    'sample': r'[01] [01] \d{1,2} \d{1,2}',
    'installer': r'\d{1,10}',
    'result': r'-?\d{1,10}',
    'point': r'\d{1,2} [AB] [a-z0-9-]{1,16} [01] [01] -?\d{1,10}',
    'exit': r'-?\d{1,10}',
    'failed': PHASE + r' \d{1,4} -?\d{1,10}',
    'signature': '(?:Valid|UnknownError|NotSigned|HashMismatch|NotTrusted|NotSupportedFileFormat|Incompatible)',
    'version': r'\d{1,5}(?:\.\d{1,5}){3}',
}


def media(tmp, work, vm):
    root = work/'media'
    root.mkdir()
    assets = json.loads((ROOT/'assets.json').read_text())
    if digest(tmp/'windows.iso') != assets['iso']['sha256']:
        raise ValueError('iso')
    download(assets['pwsh']['url'], tmp/'pwsh.zip', assets['pwsh']['sha256'])
    with zipfile.ZipFile(tmp/'pwsh.zip') as z:
        if any(name.startswith('/') or '..' in name.split('/') or '\\' in name for name in z.namelist()):
            raise ValueError('archive')
        z.extractall(root/'pwsh')
    probe = (ROOT.parent/'360-probe.ps1').read_text()
    matrix = (ROOT.parent/'360-matrix.ps1').read_text()
    url = re.search(r"GEA_GUARD_URL = '(https://dl\.360safe\.com/[^']+)'", probe)[1]
    download(url, root/'360.exe', GUARD)
    functions = [re.search('(?ms)^function '+name+r'\b.*?^\}', source)[0] for source, name in [
        (probe, 'Get-GeaProbeGuardState'), (matrix, 'Test-GeaGuardService')]]
    functions.append(re.search(r"(?ms)^    Add-Type -Namespace Gea -Name TextSample .*?^'@", matrix)[0])
    (root/'state.ps1').write_text('\n'.join(functions)+'\n')
    shutil.copyfile(ROOT/'observe.ps1', root/'observe.ps1')
    source = re.search(r'(?s)<Wix xmlns=.*?</Wix>', matrix)[0]
    (work/'control.wxs').write_text(source)
    (work/'sample.txt').write_text('Windows Installer per-user text control')
    subprocess.run(['wixl', '-o', str(root/'sample.msi'), 'control.wxs'], cwd=work, check=True)
    files = [dict(path=str(f.relative_to(root)), sha256=digest(f)) for f in sorted(root.rglob('*')) if f.is_file()]
    (root/'manifest.json').write_text(json.dumps(dict(**vm, files=files)))
    vm['mediaSha256'] = digest(root/'manifest.json')
    cmd = (ROOT/'observe.cmd').read_text().replace('@HASH@', vm['mediaSha256']).replace('@NONCE@', vm['nonce']).replace('@VM@', vm['vmId'])
    (root/'GEA-BOOT.CMD').write_bytes(cmd.replace('\n', '\r\n').encode('ascii'))
    answer = work/'answer'
    answer.mkdir(mode=0o700)
    (answer/'Autounattend.xml').write_text((ROOT/'answer.xml').read_text().replace('@PASSWORD@', 'Qa2!'+secrets.token_hex(20)))
    create_diagnostic(work, vm)
    for folder, label in [(answer, 'GEA_SETUP'), (root, 'GEA_WIN11')]:
        iso = work/(folder.name+'.iso')
        subprocess.run(['genisoimage', '-quiet', '-J', '-r', '-V', label, '-o', str(iso), str(folder)], check=True)
        verify_iso(iso, folder)
    return dict(iso=assets['iso']['sha256'], guard=GUARD, msi=digest(root/'sample.msi'), source=digest(work/'control.wxs'), payload=digest(work/'sample.txt'), manifest=vm['mediaSha256'])


class Lines:
    def __init__(self, receive, limit=4096):
        self.limit = limit
        self.buf = b''
        self.receive = receive

    def feed(self, data):
        self.buf += data
        while b'\n' in self.buf:
            row, self.buf = self.buf.split(b'\n', 1)
            if len(row) <= self.limit:
                self.receive(row.rstrip(b'\r').decode('ascii', 'replace'))
        if len(self.buf) > self.limit:
            self.buf = b''


class Recorder:
    def __init__(self, tmp, vm):
        self.tmp = tmp
        self.vm = vm
        self.start = time.monotonic()
        self.guest = None
        self.last = None
        self.pending = None
        self.sent = 0
        self.confirmed = 0
        self.done = False
        self.exit = None
        self.bad = False
        self.shutdown = False
        self.io = None
        self.io_time = None
        self.setup_snapshot = None
        self.setup_since = None
        self.log('identity', {k: vm[k] for k in ('head', 'run', 'attempt')})

    def log(self, kind, data):
        row = dict(utcMs=time.time_ns()//1000000, elapsedMs=int(1000*(time.monotonic()-self.start)), kind=kind, data=data)
        with (self.tmp/'timeline.jsonl').open('a') as f:
            f.write(json.dumps(row)+'\n')
        return row

    def line(self, port, text):
        if not text.startswith(self.vm['nonce']+' '):
            return
        fields = text.split(' ', 3)
        if len(fields) != 4:
            self.bad = True
            return
        _, kind, stamp, data = fields
        if (not re.fullmatch('[0-9]{13}', stamp) or not re.fullmatch(FIELDS.get(kind, '(?!)'), data)
                or (kind not in ('step','failed') and (port == 1) != (kind in ('pulse','exit')))):
            self.bad = True
            return
        self.last = time.monotonic()
        self.guest = self.guest or self.last
        row = self.log(kind, dict(port=port, guestMs=int(stamp), value=data))
        if kind == 'failed':
            self.bad = True
        if kind == 'exit':
            self.exit = int(data)
        if kind == 'step' and data == 'confirmed' and port == 2:
            self.confirmed += 1
            if self.confirmed != self.sent:
                self.bad = True
        if kind == 'step' and data == 'complete' and port == 2:
            self.done = True
        if kind != 'point':
            return
        n, group, stage, active, present, code = data.split()
        index = self.sent
        if (index >= len(EXPECTED) or self.pending or index != self.confirmed or n != str(index+1)
                or (group, stage) != EXPECTED[index]):
            self.bad = True
            return
        if stage != 'returned':
            expected = '1' if group == 'B' and stage not in ('prepared', 'verified') else '0'
            if active != expected or present != expected or code != '0':
                self.bad = True
        elif code not in ('0','1'):
            self.bad = True
        self.pending = n
        row.update({k: self.vm[k] for k in ('head', 'run', 'attempt')})
        (self.tmp/('point-'+n+'.json')).write_text(json.dumps(row))
        self.log('upload-request', int(n))
        print('publish '+n, flush=True)

    def ack(self, channel):
        if not self.pending:
            return
        path = self.tmp/('ack-'+self.pending)
        if not path.exists() or not path.stat().st_size:
            return
        artifact = path.read_text()
        if not re.fullmatch('[1-9][0-9]{0,18}', artifact):
            self.log('upload-failed', int(self.pending))
            self.bad = True
        else:
            self.log('uploaded', [int(self.pending), int(artifact)])
            if channel.stream is None:
                self.bad = True
            else:
                channel.stream.sendall(('ACK '+self.vm['nonce']+' '+self.pending+'\n').encode())
                self.sent += 1
                self.log('ack-sent', self.sent)
        self.pending = None

    def setup_stalled(self, now, frame, size):
        if self.guest or not self.io or now-self.io_time > 40 or not frame or size < 256:
            self.setup_snapshot = None
            return False
        snapshot = (frame, self.io, size)
        if self.setup_snapshot != snapshot:
            self.setup_snapshot = snapshot
            self.setup_since = now
        return now-self.setup_since >= 360

    def qmp(self, line):
        message = json.loads(line)
        if message.get('id') == 'io' and isinstance(message.get('return'), list):
            drives = []
            for item in message['return']:
                stats = item['stats']
                drives.append([int(stats[key]) for key in ('rd_operations', 'wr_operations', 'flush_operations', 'rd_bytes', 'wr_bytes')])
            self.io = drives
            self.io_time = time.monotonic()
            self.log('io', drives)
        event = message.get('event')
        if event in ('RESET', 'SHUTDOWN', 'STOP', 'RESUME', 'SUSPEND', 'GUEST_PANICKED', 'WATCHDOG', 'BLOCK_IO_ERROR'):
            self.log('vm', event)
            if self.guest and event == 'RESET':
                self.bad = True
            if event == 'SHUTDOWN':
                self.shutdown = True


def display(previous, classify):
    try:
        with tempfile.TemporaryFile(dir='/dev/shm') as frame:
            monitor('screendump /proc/'+str(os.getpid())+'/fd/'+str(frame.fileno()))
            frame.seek(0)
            pixels = frame.read(16777217)
        if not pixels.startswith(b'P6') or len(pixels) > 16777216:
            return previous, 'unavailable', None
        current = hashlib.sha256(pixels).digest()
        state = 'unclassified'
        if classify:
            result = subprocess.run(['tesseract','stdin','stdout','--psm','11'], input=pixels, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={'PATH':os.environ['PATH'],'OMP_THREAD_LIMIT':'1'}, timeout=4)
            text = ' '.join(result.stdout.decode('utf8','replace').lower().split())
            for word, label in [('stop code','stop-screen'), ('ran into a problem','stop-screen'),('needs to restart','restart'),('not responding','unresponsive'),('allow this app','consent'),('windows security','security'),('360','guard-text'),('search','desktop')]:
                if word in text:
                    state = label
                    break
        return current, state, current != previous
    except (OSError,subprocess.SubprocessError):
        return previous, 'unavailable', None


def cpu(pid):
    result = []
    for task in pathlib.Path(f'/proc/{pid}/task').iterdir():
        try:
            name = (task/'comm').read_text()
            if re.match(r'CPU [0-9]+/KVM',name):
                stat = (task/'stat').read_text().rsplit(')',1)[1].split()
                result.append([int(task.name),int(stat[11]),int(stat[12]),int(stat[40])])
        except FileNotFoundError:
            pass
    return sorted(result)


def run(tmp, vm, rec):
    work = tmp/'offline-guard'
    work.mkdir(mode=0o700)
    rec.log('media', media(tmp, work, vm))
    os.chdir(work)
    if shutil.disk_usage(work).free < 24000*1048576:
        raise ValueError('storage')
    subprocess.run(['qemu-img', 'create', '-f', 'qcow2', 'system.qcow2', '84G'], check=True, stdout=subprocess.DEVNULL)
    shutil.copyfile('/usr/share/OVMF/OVMF_VARS_4M.ms.fd', 'vars.fd')
    pathlib.Path('tpm').mkdir()
    emulator = subprocess.Popen(['swtpm', 'socket', '--tpm2', '--tpmstate', 'dir=tpm', '--ctrl', 'type=unixio,path=tpm.sock', '--terminate'], stdout=subprocess.DEVNULL)
    for _ in range(100):
        if pathlib.Path('tpm.sock').exists():
            break
        time.sleep(.05)
    args = qemu_arguments(vm)+['-chardev','socket,id=serial1,path=probe.sock,server=on,wait=off','-serial','chardev:serial1','-qmp','unix:qmp,server=on,wait=off']
    proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    rec.log('started', proc.pid)
    rec.log('clock-ticks', os.sysconf('SC_CLK_TCK'))
    start = time.monotonic()
    ports = [SerialChannel(p, 0) for p in ['serial.sock', 'probe.sock', 'qmp']]
    readers = [Lines(lambda s: rec.line(1,s)), Lines(lambda s: rec.line(2,s)), Lines(rec.qmp, 262144)]
    previous = -60
    frame = None
    last_sample = -30
    category = "unavailable"
    changed = None
    attached = False
    pressed = 0
    qmp = 0
    while True:
        now = time.monotonic()
        elapsed = now-start
        for port, reader in zip(ports, readers):
            port.pump(reader, elapsed)
        if ports[2].stream is not None and ports[2].connections > qmp:
            qmp = ports[2].connections
            ports[2].stream.sendall(b'{"execute":"qmp_capabilities"}\n')
        rec.ack(ports[1])
        if proc.poll() is not None:
            break
        if 2 < elapsed < 32 and int(elapsed) > pressed:
            pressed = int(elapsed)
            try:
                monitor('sendkey spc')
            except OSError:
                pass
        if now-last_sample >= (5 if rec.guest else 15):
            last_sample = now
            if ports[2].stream:
                ports[2].stream.sendall(b'{"execute":"query-blockstats","id":"io"}\n')
            rec.log('cpu', cpu(proc.pid))
            frame, category, changed = display(frame, bool(rec.guest and now-rec.last > 10 and now-previous >= 14))
            rec.log('display', dict(category=category, changed=changed))
        if now-previous >= (15 if rec.guest else 45):
            previous = now
            screen = observe_screen() if not rec.guest else category
            try:
                status = monitor('info status')
                state = next((s for s in ('running','paused','shutdown','suspended') if ('VM status: '+s).encode() in status), 'unknown')
            except OSError:
                state = 'unavailable'
            size = pathlib.Path('system.qcow2').stat().st_blocks//2048
            free = shutil.disk_usage(work).free//1048576
            rec.log('host', dict(pid=proc.pid, state=state, screen=screen, diskMiB=size, freeMiB=free, channels=[p.summary() for p in ports]))
            if not attached and size > 256 and (screen == 'setup-installing' or size > 2048):
                reply = monitor('device_add usb-storage,drive=diag,bus=diag-usb.0,removable=on,id=diag-storage')
                attached = not re.search(b'error|failed', reply.lower())
                rec.log('attached', attached)
            if rec.setup_stalled(now, frame if changed is not None else None, size):
                rec.log('setup-stalled', int(now-rec.setup_since))
                break
            if free < 4096:
                rec.log('low-storage', free)
                break
        if (not rec.guest and elapsed > 2400) or (rec.guest and (now-rec.guest > 1800 or now-rec.last > 240)):
            rec.log('deadline', int(elapsed))
            break
        time.sleep(.15)
    rec.log('end', dict(exitCode=proc.poll(), shutdown=rec.shutdown, guestExit=rec.exit, complete=rec.done, sent=rec.sent, confirmed=rec.confirmed, invalid=rec.bad, tpmExit=emulator.poll()))
    if proc.poll() is not None:
        for n in range(1,len(EXPECTED)+1):
            for ext in ('DAT','ACK'):
                result = subprocess.run(['mtype','-i','diagnostic.img',f'::P{n}.{ext}'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3)
                if result.returncode == 0:
                    record = result.stdout.decode('ascii', 'replace')
                    matches = record == str(n) if ext == 'ACK' else (tmp/f'point-{n}.json').exists() and record == json.loads((tmp/f'point-{n}.json').read_text())['data']['value']
                    rec.log('disk', [n, ext, matches])
                    rec.bad |= not matches
                else:
                    rec.bad = True
    return (proc.returncode == 0 and rec.shutdown and rec.exit == 0 and rec.done and rec.sent == rec.confirmed == len(EXPECTED)
            and not rec.bad and all(p.connections == 1 for p in ports))


if __name__ == '__main__':
    verify_host(os.environ)
    tmp = pathlib.Path(os.environ['RUNNER_TEMP'])
    vm = dict(head=os.environ['GITHUB_SHA'], run=os.environ['GITHUB_RUN_ID'], attempt=os.environ['GITHUB_RUN_ATTEMPT'], nonce=secrets.token_hex(16), vmId=str(uuid.uuid4()))
    rec = Recorder(tmp, vm)
    try:
        ok = run(tmp, vm, rec)
    except Exception as error:
        rec.log('failure', type(error).__name__)
        raise
    rec.log('diagnostic-only', ok)
    raise SystemExit(0 if ok else 1)
