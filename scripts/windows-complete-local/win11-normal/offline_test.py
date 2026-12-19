import importlib.util
import json
import pathlib
import tempfile
import unittest
from types import SimpleNamespace

spec=importlib.util.spec_from_file_location('offline_bootstrap',pathlib.Path(__file__).with_name('offline.py'))
offline=importlib.util.module_from_spec(spec)
spec.loader.exec_module(offline)

def diagnostic_image(path):
    header=bytearray(512)
    header[43:54]=b'GEA_DIAG   '
    header[54:62]=b'FAT16   '
    header[510:512]=b'\x55\xaa'
    with path.open('wb') as stream:
        stream.write(header)
        stream.truncate(32*1024*1024)


class OfflineBootstrapTest(unittest.TestCase):
    def test_live_vm_is_not_opened(self):
        calls=[]
        result=offline.read_bootstrap(pathlib.Path('missing'),{},None,lambda *args,**kwargs:calls.append(True))
        self.assertEqual(result['status'],'skipped-live-vm')
        self.assertEqual(calls,[])
    def test_only_bound_whitelist_fat_files_are_read_without_source_changes(self):
        context={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32,'mediaSha256':'c'*64}
        record={key:context[key] for key in ('head','run','attempt','nonce')}
        record.update(schema='gea-win11-bootstrap/v1',bootCount=1,phase='media-wait',code=0,pwshExitCode=None)
        calls=[]
        def reader(args,**options):
            calls.append(args)
            contents={'::GEA_DIAG_'+context['nonce']+'.tag':context['mediaSha256']+'\n','::RECEIPT.JSON':json.dumps(record),'::BOOT.CNT':'1\n'}
            return SimpleNamespace(returncode=0,stdout=contents[args[-1]].encode())
        with tempfile.TemporaryDirectory() as folder:
            disk=pathlib.Path(folder)/'diagnostic.img';diagnostic_image(disk)
            result=offline.read_bootstrap(disk,context,0,reader)
        self.assertEqual(result['status'],'read')
        self.assertTrue(result['sourceUnchanged'])
        self.assertEqual(result['record'],record)
        self.assertEqual([row[-1] for row in calls],['::GEA_DIAG_'+context['nonce']+'.tag','::RECEIPT.JSON','::BOOT.CNT'])
        self.assertTrue(all(row[:2]==['mtype','-i'] for row in calls))
    def test_wrong_identity_and_source_write_cannot_be_used_as_diagnostic_evidence(self):
        context={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32,'mediaSha256':'c'*64}
        record=dict(schema='gea-win11-bootstrap/v1',head='d'*40,run='123',attempt='1',nonce=context['nonce'],bootCount=1,phase='media-wait',code=0,pwshExitCode=None)
        with tempfile.TemporaryDirectory() as folder:
            disk=pathlib.Path(folder)/'diagnostic.img';diagnostic_image(disk)
            def reader(args,**options):
                return SimpleNamespace(returncode=0,stdout=(context['mediaSha256'] if args[-1].endswith('.tag') else json.dumps(record)).encode())
            self.assertEqual(offline.read_bootstrap(disk,context,0,reader)['status'],'invalid')
            def writer(args,**options):
                disk.write_bytes(b'changed')
                return reader(args,**options)
            self.assertEqual(offline.read_bootstrap(disk,context,0,writer)['status'],'source-changed')

if __name__=='__main__':unittest.main()
