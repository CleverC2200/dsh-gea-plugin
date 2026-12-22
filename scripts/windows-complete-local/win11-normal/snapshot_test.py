import json
import pathlib
import tempfile
import unittest
import uuid
from unittest.mock import patch

import snapshot
from observe import machine_arguments


class GuardSnapshotTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.tmp = pathlib.Path(temp.name)
        self.base = self.tmp/'guard-base'
        self.base.mkdir()
        self.job = dict(head='a'*40,run='123',attempt='1')
        self.vm = dict(**self.job,vmId=str(uuid.uuid4()),nonce='b'*32)

    def test_case_cannot_boot_from_old_install_or_answer_disks(self):
        fresh = machine_arguments(self.vm, True, False)
        restored = machine_arguments(self.vm, True, True)
        for args in (fresh,restored):
            for flag,value in [('-smp','2'),('-m','7680'),('-nic','none')]:
                self.assertEqual(args[args.index(flag)+1],value)
            self.assertEqual(len([a for a in args if 'media.iso' in a and 'readonly=on' in a]),1)
        self.assertIn('order=c,once=d',fresh)
        self.assertIn('order=c',restored)
        self.assertNotIn('windows.iso',' '.join(restored))
        self.assertNotIn('answer.iso',' '.join(restored))
        self.assertIn('usb-storage,drive=diag', ' '.join(restored))

    def test_baseline_and_restore_both_require_healthy_samples(self):
        for restored in (False,True):
            names=snapshot.TRUST_STAGES if restored else snapshot.WARMUP
            rows=[]
            def emit(kind,value,ms=0):
                rows.append(dict(kind=kind,data=dict(value=value),elapsedMs=ms))
            for i,name in enumerate(names):
                emit('point',f'{i+1} B {name} 1 1 0',i*60000)
            if not restored:
                emit('signature','Valid')
            emit('signature','Valid')
            emit('version','14.0.1.1410')
            for i in range(12):
                emit('probe','check '+str(i))
            for _ in range(30):
                for key in ('active','diskok','fsfilter'):
                    emit('probe',key+' 1')
            self.assertTrue(snapshot.stable(rows,restored))
            self.assertFalse(snapshot.stable(rows[:-1],restored))
            self.assertFalse(snapshot.stable(rows,not restored))
            rows[names.index('minute5')]['elapsedMs']-=1
            self.assertFalse(snapshot.stable(rows,restored))

    def test_unplanned_reboot_prevents_snapshot_publication(self):
        report=dict(beats=0,protected=dict(events=[],timeline=[]))
        rec=snapshot.Base(self.base,self.vm,report)
        rec.guest=1
        rec.qmp('{"event":"RESET"}')
        self.assertTrue(rec.bad)
        self.assertFalse(rec.finished())

    def test_overlay_owns_all_writable_state_and_rejects_changed_base(self):
        base=self.base
        (base/'tpm').mkdir()
        for name in ('vars.fd','tpm/state','system.qcow2','media.iso','answer.iso','diagnostic.img'):
            (base/name).write_bytes(name.encode())
        root=self.tmp/'overlay'
        root.mkdir()
        with patch.object(snapshot.subprocess,'run') as run:
            disks=snapshot.seal(base)
            snapshot.overlay(base,root)
            args=run.call_args.args[0]
            self.assertEqual(args[args.index('-b')+1],str(base/'system.qcow2'))
        for name in ('vars.fd','tpm/state'):
            self.assertFalse((root/name).samefile(base/name))
            (root/name).write_bytes(b'new')
        for name in ('media.iso','answer.iso','diagnostic.img'):
            self.assertFalse((root/name).exists())
        snapshot.unchanged(base,disks)
        (base/'vars.fd').chmod(0o600)
        (base/'vars.fd').write_bytes(b'changed')
        (base/'vars.fd').chmod(0o400)
        with self.assertRaisesRegex(ValueError,'snapshot changed'):
            snapshot.unchanged(base,disks)

    def test_fresh_readonly_media_binds_its_manifest_to_this_instance(self):
        root=self.tmp/'case'
        root.mkdir()
        def stage(folder):
            (folder/'trust.ps1').write_bytes(b'test')
            (folder/'node.exe').write_bytes(b'node')
        with patch.object(snapshot,'create_diagnostic'),patch.object(snapshot,'verify_iso'),patch.object(snapshot.subprocess,'run'):
            parent=str(uuid.uuid4())
            receipt=snapshot.case_media(root,self.vm,parent,stage)
        self.assertEqual(self.vm['nonce'],receipt['manifest'][:32])
        manifest=json.loads((root/'media/manifest.json').read_text())
        self.assertEqual(manifest['parent'],parent)
        self.assertEqual(manifest['vmId'],self.vm['vmId'])
        self.assertEqual(manifest['run'],self.job['run'])
        self.assertEqual(manifest['scenario'],'Trust')


    def test_snapshot_is_bound_to_head_job_attempt_and_unique_guest(self):
        job=dict(head='d'*40,run='123',attempt='1')
        vm=dict(**job,vmId=str(uuid.uuid4()))
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d)
            (root/'guard-base').mkdir()
            marker=root/'guard-base'/'closed.json'
            parent=str(uuid.uuid4())
            def save(owner=job,valid=True):
                marker.write_text(json.dumps(dict(**owner,parent=parent,host='machine',disks={})))
                (root/'guard-base.json').write_text(json.dumps(dict(**owner,ready=valid,snapshot=snapshot.digest(marker))))
            digest=snapshot.digest
            save()
            with patch.object(snapshot,'owner',return_value=job),patch.object(snapshot,'digest',side_effect=lambda path:'machine' if str(path).startswith('/proc/') else digest(path)),patch.object(snapshot,'unchanged'):
                self.assertEqual(snapshot.restore_identity(root,vm)['parent'],parent)
                for field,bad in [('vmId',parent),('head','c'*40),('run','124'),('attempt','2')]:
                    with self.assertRaises(ValueError):snapshot.restore_identity(root,{**vm,field:bad})
                save(valid=False)
                with self.assertRaises(ValueError):snapshot.restore_identity(root,vm)
                save()
                marker.write_text(marker.read_text()+' ')
                with self.assertRaises(ValueError):snapshot.restore_identity(root,vm)

    def test_controls_require_rejection_and_two_verified_publishers(self):
        from trust import trusted_events
        events=['Trust start','Trust standard 8192','Trust unsigned GEA_UPDATE_UNSIGNED 4112',
                'Trust recent verified-twice 2230','Trust old verified-twice 1953','Trust verified','Trust exit 0','complete']
        self.assertTrue(trusted_events(events))
        for i in range(len(events)):
            self.assertFalse(trusted_events(events[:i]+events[i+1:]))
        events[2]='Trust unsigned GEA_UPDATE_SIGNATURE_UNAVAILABLE 60002'
        self.assertFalse(trusted_events(events))


if __name__=='__main__':
    unittest.main()
