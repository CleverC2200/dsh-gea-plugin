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
EXPECTED = [(group, stage) for group in 'AB' for stage in (
    'prepared', 'verified', 'returned', 'ready', 'minute1', 'minute2', 'minute3', 'minute4', 'minute5',
    'msi-before', 'msi-returned', 'msi-verified', 'msi-removed', 'terminal'
) if group == 'B' or stage != 'returned']
PHASE = '(?:bootstrap|reboot|runtime|entry|disk|processes|supervisor|signature|inspect|written|waiting|confirmed|installing|defense|sleep|preflight|install|content|remove|complete)'
FIELDS = {
    'step': PHASE,
    'standard': r'[AB] [0-9]{14}',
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


def media(tmp, work, vm, client=None, *, base=False):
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
    if client:
        client(root)
        (root/'state.ps1').write_text('\n'.join(functions)+'\n')
        shutil.copyfile(ROOT/'protected.ps1', root/'observe.ps1')
    else:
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
    (answer/'Autounattend.xml').write_text((ROOT/'answer.xml').read_text().replace('<LogonCount>1</LogonCount>', '<LogonCount>1</LogonCount>' if client and not base else '<LogonCount>2</LogonCount>').replace('@PASSWORD@', 'Qa2!'+secrets.token_hex(20)))
    create_diagnostic(work, vm)
    for folder, label in [(answer, 'GEA_SETUP'), (root, 'GEA_WIN11')]:
        iso = work/(folder.name+'.iso')
        subprocess.run(['genisoimage', '-quiet', '-J', '-r', '-V', label, '-o', str(iso), str(folder)], check=True)
        verify_iso(iso, folder)
    if base:
        return dict(iso=assets['iso']['sha256'], guard=GUARD, manifest=vm['mediaSha256'])
    if client:
        return dict(iso=assets['iso']['sha256'], guard=GUARD, installer=digest(root/'next.exe'), manifest=vm['mediaSha256'])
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
    expected = EXPECTED
    fields = FIELDS

    def boot_ok(self, index):
        return len(self.boots) == (1 if index < 16 else 2)

    def finished(self):
        return len(self.boots)==2 and self.reset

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
        self.boots = []
        self.reboot = False
        self.reset = False
        self.threads = []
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
        if (not re.fullmatch('[0-9]{13}', stamp) or not re.fullmatch(self.fields.get(kind, '(?!)'), data)
                or (kind not in ('step','failed') and (port == 1) != (kind in ('pulse','exit')))):
            self.bad = True
            return
        self.last = time.monotonic()
        self.guest = self.guest or self.last
        row = self.log(kind, dict(port=port, guestMs=int(stamp), value=data))
        if kind == 'standard':
            group, boot = data.split()
            if (group == 'A' and not self.boots and self.sent == 0 and not self.reset
                    or group == 'B' and len(self.boots) == 1 and self.reset and boot > self.boots[0]):
                self.boots.append(boot)
            else:
                self.bad = True
        if kind == 'step' and data == 'reboot':
            if port != 1 or self.reboot or self.confirmed != 16 or len(self.boots) != 1:
                self.bad = True
            self.reboot = True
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
        if (index >= len(self.expected) or self.pending or index != self.confirmed or n != str(index+1)
                or (group, stage) != self.expected[index]):
            self.bad = True
            return
        if not self.boot_ok(index):
            self.bad = True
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

    def overdue(self, now):
        silence = 600 if self.reboot and self.reset and len(self.boots) == 1 else 240
        return now-self.guest > 2400 or now-self.last > silence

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
        if message.get('id') == 'threads' and isinstance(message.get('return'), list):
            self.threads = [int(row['thread-id']) for row in message['return']]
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
                if not self.reboot or self.reset:
                    self.bad = True
                self.reset = True
            if event in ('GUEST_PANICKED', 'WATCHDOG', 'BLOCK_IO_ERROR'):
                self.bad = True
            if event == 'SHUTDOWN':
                self.shutdown = True


STOP_CODES = (
    'IRQL_NOT_LESS_OR_EQUAL', 'DRIVER_IRQL_NOT_LESS_OR_EQUAL', 'KMODE_EXCEPTION_NOT_HANDLED',
    'SYSTEM_SERVICE_EXCEPTION', 'SYSTEM_THREAD_EXCEPTION_NOT_HANDLED', 'KERNEL_SECURITY_CHECK_FAILURE',
    'PAGE_FAULT_IN_NONPAGED_AREA', 'KERNEL_MODE_HEAP_CORRUPTION', 'BAD_POOL_CALLER', 'HYPERVISOR_ERROR',
    'UNEXPECTED_KERNEL_MODE_TRAP', 'CLOCK_WATCHDOG_TIMEOUT', 'DPC_WATCHDOG_VIOLATION', 'CRITICAL_PROCESS_DIED',
    'KERNEL_MODE_EXCEPTION_NOT_HANDLED', 'DRIVER_OVERRAN_STACK_BUFFER', 'SYSTEM_LICENSE_VIOLATION',
    'APC_INDEX_MISMATCH', 'EXCEPTION_ON_INVALID_STACK', 'KERNEL_STACK_INPAGE_ERROR', 'KERNEL_STACK_LOCKED_AT_EXIT',
    'ATTEMPTED_EXECUTE_OF_NOEXECUTE_MEMORY', 'INVALID_PROCESS_ATTACH_ATTEMPT', 'DRIVER_UNLOADED_WITHOUT_CANCELLING_PENDING_OPERATIONS',
    'KERNEL_THREAD_PRIORITY_FLOOR_VIOLATION', 'DRIVER_VERIFIER_DETECTED_VIOLATION', 'UNEXPECTED_STORE_EXCEPTION',
    'MULTIPLE_IRP_COMPLETE_REQUESTS', 'VIDEO_TDR_FAILURE', 'PFN_LIST_CORRUPT', 'SECURE_KERNEL_ERROR', 'WIN32K_SECURITY_FAILURE',
    'DRIVER_VERIFIER_IOMANAGER_VIOLATION', 'DRIVER_PORTION_MUST_BE_NONPAGED', 'KERNEL_APC_PENDING_DURING_EXIT',
    'KERNEL_AUTO_BOOST_LOCK_ACQUISITION_WITH_RAISED_IRQL', 'SYSTEM_PTE_MISUSE', 'INVALID_KERNEL_HANDLE',
    'CRITICAL_STRUCTURE_CORRUPTION', 'INVALID_MDL_RANGE',
    'PROCESS_HAS_LOCKED_PAGES', 'BAD_POOL_HEADER', 'INACCESSIBLE_BOOT_DEVICE', 'ATTEMPTED_SWITCH_FROM_DPC',
    'MEMORY_MANAGEMENT', 'WHEA_UNCORRECTABLE_ERROR', 'DRIVER_POWER_STATE_FAILURE', 'KERNEL_DATA_INPAGE_ERROR',
    'ATTEMPTED_WRITE_TO_READONLY_MEMORY', 'REFERENCE_BY_POINTER', 'KERNEL_AUTO_BOOST_INVALID_LOCK_RELEASE',
)


def stop_text(text):
    normalized = re.sub('[^A-Z0-9]', '', text.upper())
    code = next((code for code in sorted(STOP_CODES, key=len, reverse=True) if code.replace('_','') in normalized), None)
    indicators = [key for key in ('STOPCODE','RANINTOAPROBLEM','NEEDSTORESTART','WINDOWSCOMSTOPCODE','WHATFAILED','ERRORINFO') if key in normalized]
    return dict(code=code, indicators=indicators, guardDriver=bool(re.search(r'WHATFAILED(?:360|QH)[A-Z0-9]{1,28}SYS', normalized)))


def screen_signal(pixels):
    match = re.match(rb'P6\s+(\d+)\s+(\d+)\s+255\s',pixels)
    if not match:
        return None
    width, height = map(int,match.groups())
    rgb = pixels[match.end():]
    if len(rgb) != width*height*3 or not width or not height:
        return None
    red = rgb[::3]
    blue = sum(r < 70 and g > 50 and b > 130 and b > g for r,g,b in zip(red[::127],rgb[1::381],rgb[2::381]))
    return (width, height, red, round(100*blue/len(red[::127])))


def stop_details(width, height, red):
    from PIL import Image, ImageOps
    screen = Image.frombytes('L', (width,height), red)
    area = screen.crop((0,height*2//5,width,height))
    ink = area.point(lambda x: 255 if x > 55 else 0)
    bounds = ink.getbbox()
    if not bounds:
        return
    x0, y0, x1, y1 = bounds
    if x1-x0 < 80 or y1-y0 < 16:
        return
    cropped = area.crop((x0, max(0, y1-min(height//4, 180)), x1, y1))
    for factor, level in ((3, None), (4, 90)):
        large = cropped.resize((cropped.width*factor, cropped.height*factor), Image.Resampling.LANCZOS)
        gray = ImageOps.invert(large) if level is None else large.point(lambda x: 0 if x >= level else 255)
        padded = ImageOps.expand(gray, border=24, fill=255)
        source = f'P5\n{padded.width} {padded.height}\n255\n'.encode()+padded.tobytes()
        result = subprocess.run(['tesseract','stdin','stdout','--psm','6','-c','load_system_dawg=0','-c','load_freq_dawg=0'], input=source, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={'PATH':os.environ['PATH'],'OMP_THREAD_LIMIT':'1'}, timeout=5)
        yield dict(scale=factor, **stop_text(result.stdout.decode('utf8','replace')))


def display(previous, classify, record):
    try:
        with tempfile.TemporaryFile(dir='/dev/shm') as frame:
            monitor('screendump /proc/'+str(os.getpid())+'/fd/'+str(frame.fileno()))
            frame.seek(0)
            pixels = frame.read(16777217)
        signal = screen_signal(pixels)
        if signal is None:
            return previous, 'unavailable', None
        width, height, red, blue = signal
        current = hashlib.sha256(pixels).digest()
        state = 'unclassified'
        if classify or (blue >= 80 and previous != current and record.guest):
            mask = red.translate(bytes([255]*175+[0]*81))
            source = f'P5\n{width} {height}\n255\n'.encode()+mask
            for mode in ('6','11'):
                result = subprocess.run(['tesseract','stdin','stdout','--psm',mode], input=source, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={'PATH':os.environ['PATH'],'OMP_THREAD_LIMIT':'1'}, timeout=5)
                text = ' '.join(result.stdout.decode('utf8','replace').lower().split())
                evidence = stop_text(text)
                record.log('classification', dict(mode=mode, bluePercent=blue, **evidence))
                if evidence['code'] or len(evidence['indicators']) >= 2:
                    state = 'stop-screen'
                elif state != 'stop-screen':
                    for word, label in [('welcome','welcome'),('sign in','sign-in'),('getting windows ready','preparing'),('not responding','unresponsive'),('allow this app','consent'),('windows security','security'),('360','guard-text'),('search','desktop')]:
                        if word in text:
                            state = label
                            break
            if blue >= 80 and record.guest:
                for details in stop_details(width, height, red):
                    record.log('stop-details', details)
                    if details['code']:
                        state = 'stop-screen'
        return current, state, current != previous
    except (OSError,subprocess.SubprocessError):
        return previous, 'unavailable', None


def cpu(pid, threads):
    result = []
    for tid in threads:
        try:
            path = pathlib.Path(f'/proc/{pid}/task/{tid}/stat')
            stat = path.read_text().rsplit(')',1)[1].split()
            result.append([tid,int(stat[11]),int(stat[12]),int(stat[40])])
        except FileNotFoundError:
            pass
    return sorted(result)


def run(tmp, vm, rec, client=None):
    work = tmp/'offline-guard'
    work.mkdir(mode=0o700)
    rec.log('media', media(tmp, work, vm, client))
    return observe_machine(work, vm, rec, client)


def machine_arguments(vm, protected, resumed):
    args = qemu_arguments(vm)+['-chardev','socket,id=serial1,path=probe.sock,server=on,wait=off','-serial','chardev:serial1','-qmp','unix:qmp,server=on,wait=off']
    if protected:
        args[args.index('-smp')+1]='2'
    if resumed:
        for name in ('../windows.iso','answer.iso'):
            index = next(i for i, arg in enumerate(args) if arg.startswith('file='+name+','))
            if args[index-1]!='-drive':
                raise ValueError('bootstrap disk')
            del args[index-1:index+1]
        args[args.index('order=c,once=d')]='order=c'
        args+=['-device','usb-storage,drive=diag,bus=diag-usb.0,removable=on,id=diag-storage']
    return args


def observe_machine(work, vm, rec, client, *, resumed=False):
    os.chdir(work)
    if shutil.disk_usage(work).free < (8000 if resumed else 24000)*1048576:
        raise ValueError('storage')
    if not resumed:
        subprocess.run(['qemu-img', 'create', '-f', 'qcow2', 'system.qcow2', '84G'], check=True, stdout=subprocess.DEVNULL)
        shutil.copyfile('/usr/share/OVMF/OVMF_VARS_4M.ms.fd', 'vars.fd')
        pathlib.Path('tpm').mkdir()
    emulator = subprocess.Popen(['swtpm', 'socket', '--tpm2', '--tpmstate', 'dir=tpm', '--ctrl', 'type=unixio,path=tpm.sock', '--terminate'], stdout=subprocess.DEVNULL)
    for _ in range(100):
        if pathlib.Path('tpm.sock').exists():
            break
        time.sleep(.05)
    args = machine_arguments(vm, client, resumed)
    if client:
        rec.log('guest-profile',dict(cpus=2,network=False,prewarmSeconds=120,protectedSeconds=300))
    proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    rec.log('started', proc.pid)
    rec.log('clock-ticks', os.sysconf('SC_CLK_TCK'))
    start = time.monotonic()
    ports = [SerialChannel(p, 0) for p in ['serial.sock', 'probe.sock', 'qmp']]
    readers = [Lines(lambda s: rec.line(1,s)), Lines(lambda s: rec.line(2,s)), Lines(rec.qmp, 262144)]
    previous = -60
    frame = None
    last_sample = -30
    last_classified = -30
    category = "unavailable"
    changed = None
    attached = resumed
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
            for port, reader in zip(ports, readers):
                if port.stream is not None:
                    port.pump(reader, elapsed)
            break
        if not resumed and 2 < elapsed < 32 and int(elapsed) > pressed:
            pressed = int(elapsed)
            try:
                monitor('sendkey spc')
            except OSError:
                pass
        if now-last_sample >= (5 if rec.guest else 15):
            last_sample = now
            if ports[2].stream:
                if not rec.threads:
                    ports[2].stream.sendall(b'{"execute":"query-cpus-fast","id":"threads"}\n')
                ports[2].stream.sendall(b'{"execute":"query-blockstats","id":"io"}\n')
            rec.log('cpu', cpu(proc.pid, rec.threads))
            classify = bool(rec.guest and now-rec.last > 3 and now-last_classified >= 15)
            if classify:
                last_classified = now
            frame, category, changed = display(frame, classify, rec)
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
        if (not rec.guest and elapsed > 2400) or (rec.guest and rec.overdue(now)):
            rec.log('deadline', int(elapsed))
            break
        time.sleep(.15)
    if client and proc.poll() is None:
        rec.bad=True
        try:
            monitor('system_powerdown')
            proc.wait(timeout=60)
        except (OSError,subprocess.TimeoutExpired):
            proc.terminate()
            proc.wait(timeout=20)
    for port in ports:
        port.close()
    if client and proc.poll() is not None and emulator.wait(timeout=20)!=0:
        rec.bad=True
    rec.log('end', dict(exitCode=proc.poll(), shutdown=rec.shutdown, guestExit=rec.exit, complete=rec.done, sent=rec.sent, confirmed=rec.confirmed, invalid=rec.bad, tpmExit=emulator.poll()))
    if proc.poll() is not None:
        for n in range(1,len(rec.expected)+1):
            for ext in ('DAT','ACK'):
                result = subprocess.run(['mtype','-i','diagnostic.img',f'::P{n}.{ext}'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3)
                if result.returncode == 0:
                    record = result.stdout.decode('ascii', 'replace')
                    matches = record == str(n) if ext == 'ACK' else (rec.tmp/f'point-{n}.json').exists() and record == json.loads((rec.tmp/f'point-{n}.json').read_text())['data']['value']
                    rec.log('disk', [n, ext, matches])
                    rec.bad |= not matches
                else:
                    rec.bad = True
    return (proc.returncode == 0 and rec.shutdown and rec.exit == 0 and rec.done and rec.sent == rec.confirmed == len(rec.expected)
            and rec.finished() and not rec.bad and all(p.connections == 1 for p in ports))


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
