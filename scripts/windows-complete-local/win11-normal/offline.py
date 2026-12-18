import hashlib
import json
import pathlib
import re
import subprocess
from host import verify_bootstrap, protocol_json


def image_sha256(path):
    value=hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda:stream.read(1048576),b''):
            value.update(block)
    return value.hexdigest()


def read_bootstrap(image,context,exit_code,runner=subprocess.run):
    result=dict(schema='gea-win11-fat-read/v1',status='skipped-live-vm',readOnly=True,sourceUnchanged=None,record=None)
    if type(exit_code) is not int or exit_code!=0:
        return result
    if not re.fullmatch(r'[a-f0-9]{32}',context.get('nonce','')) or not re.fullmatch(r'[a-f0-9]{64}',context.get('mediaSha256','')) or image.name!='diagnostic.img' or image.is_symlink() or not image.is_file():
        result['status']='unavailable'
        return result
    with image.open('rb') as stream:
        header=stream.read(512)
    if image.stat().st_size!=32*1024*1024 or header[43:54]!=b'GEA_DIAG   ' or header[54:62]!=b'FAT16   ' or header[510:512]!=b'\x55\xaa':
        result['status']='invalid'
        return result
    before=image_sha256(image)
    result['sourceSha256Before']=before
    def read(name):
        response=runner(['mtype','-i',str(image),'::'+name],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=15,check=False)
        if response.returncode!=0:
            raise FileNotFoundError('fixed-diagnostic-file-unavailable')
        if len(response.stdout)>8192:
            raise ValueError('diagnostic-record-too-large')
        return response.stdout
    try:
        marker=read('GEA_DIAG_'+context['nonce']+'.tag').decode('ascii').strip()
        if marker!=context['mediaSha256']:
            raise ValueError('diagnostic-marker-invalid')
        record=protocol_json(read('RECEIPT.JSON').decode('utf-8-sig'))
        verify_bootstrap(record,context)
        count=read('BOOT.CNT').decode('ascii').strip()
        if not re.fullmatch(r'[0-9]{1,2}',count) or int(count)!=record['bootCount']:
            raise ValueError('diagnostic-count-invalid')
        result['record']=record
        result['status']='read'
    except FileNotFoundError:
        result['status']='missing'
    except (ValueError,TypeError,KeyError,UnicodeError):
        result['status']='invalid'
    except (OSError,subprocess.SubprocessError):
        result['status']='unavailable'
    after=image_sha256(image)
    result['sourceSha256After']=after
    result['sourceUnchanged']=before==after
    if before!=after:
        result['record']=None
        result['status']='source-changed'
    return result
