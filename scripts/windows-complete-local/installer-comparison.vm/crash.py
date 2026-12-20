import json
import os
import pathlib
import re
import shutil
import struct
import subprocess
import time

from host import verify_host


def safe_header(header):
    if len(header) < 96 or header[:8] != b'PAGEDU64':
        return dict(recognized=False)
    arch, count, stop = struct.unpack_from('<III', header, 48)
    if arch != 0x8664 or not 1 <= count <= 256 or not stop:
        return dict(recognized=False)
    record = dict(recognized=True, code=hex(stop))
    if stop in (0x7e, 0x1000007e):
        record['exception'] = hex(struct.unpack_from('<I', header, 64)[0])
    return record


def inspect(tmp):
    disk = tmp/'offline-guard/system.qcow2'
    if not disk.is_file():
        return dict(status='no-disk')
    if shutil.disk_usage(tmp).free < disk.stat().st_blocks*512 + 3*1024**3:
        return dict(status='insufficient-space')
    image = tmp/'crash-inspection.raw'
    subprocess.run(['qemu-img','convert','-f','qcow2','-O','raw',str(disk),str(image)],check=True,timeout=180,stderr=subprocess.DEVNULL)
    result = dict(status='no-small-dump', dumps=[])
    parts = subprocess.check_output(['mmls',str(image)], timeout=12, stderr=subprocess.DEVNULL).decode('ascii','replace')
    for line in parts.splitlines():
        cols = line.split()
        if len(cols)<5 or not cols[1].isdigit() or not cols[4].isdigit() or int(cols[4])<12000000:
            continue
        start = str(int(cols[2]))
        lookup = subprocess.run(['ifind','-o',start,'-n','/Windows/Minidump',str(image)],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=20)
        inode = lookup.stdout.strip().decode('ascii','replace')
        if not re.fullmatch(r'[0-9-]+',inode):
            continue
        names = subprocess.check_output(['fls','-u','-o',start,str(image),inode],stderr=subprocess.DEVNULL,timeout=15).decode('ascii','replace')
        for entry in names.splitlines():
            match = re.fullmatch(r'r/r\s+([0-9-]+):\s+[0-9-]{4,48}\.dmp',entry,re.I)
            if not match or len(result['dumps'])>=3:
                continue
            with subprocess.Popen(['icat','-o',start,str(image),match.group(1)],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as proc:
                header = proc.stdout.read(96)
                proc.stdout.close()
                proc.wait(timeout=15)
            result['dumps'].append(safe_header(header))
            result['status']='read-header'
    return result


if __name__=='__main__':
    verify_host(os.environ)
    tmp = pathlib.Path(os.environ['RUNNER_TEMP'])
    try:
        summary = inspect(tmp)
    except Exception as exc:
        summary = dict(status=type(exc).__name__)
    with (tmp/'timeline.jsonl').open('a') as f:
        f.write(json.dumps(dict(utcMs=time.time_ns()//1000000,kind='crash-check',data=summary))+'\n')
    print(summary)
