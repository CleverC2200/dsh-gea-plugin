import contextlib
import io
import pathlib
import tempfile
import unittest
from unittest.mock import Mock

from restore import RecoveryMonitor, receive, verify as verify_restoration
from guarded import Guarded, accepted, CASES
from observe import EXPECTED, Lines, Recorder, screen_signal, stop_text


class ObservationTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = pathlib.Path(tmp.name)
        self.r = Recorder(self.tmp, dict(head='h', run='1', attempt='1', nonce='n'))
        self.channel = Mock()

    def frame(self, text):
        with contextlib.redirect_stdout(io.StringIO()):
            self.r.line(2, 'n '+text.replace(' ', ' 1800000000000 ', 1))

    def test_restore_requires_host_reset_between_guest_boot_reports(self):
        def monitor():
            return RecoveryMonitor(self.tmp,dict(head='h',run='1',attempt='1'))
        with contextlib.redirect_stdout(io.StringIO()):
            for fault in ('none','missing','early','duplicate','no-shutdown','panic'):
                r=monitor()
                r.qmp('{"event":"RESET"}')
                r.stage('boot 1')
                if fault=='early':
                    r.qmp('{"event":"RESET"}')
                    with self.assertRaises(ValueError):
                        r.stage('reboot')
                    continue
                r.stage('reboot')
                if fault=='missing':
                    with self.assertRaises(ValueError):
                        r.stage('boot 2')
                    continue
                r.qmp('{"event":"RESET"}')
                r.stage('boot 2')
                if fault=='duplicate':
                    r.qmp('{"event":"RESET"}')
                if fault=='panic':
                    r.qmp('{"event":"GUEST_PANICKED"}')
                if fault!='no-shutdown':
                    r.qmp('{"event":"SHUTDOWN"}')
                self.assertEqual(r.confirmed_restart(), fault=='none')

    def test_recovery_acknowledges_only_current_unique_reports(self):
        nonce='1'*32
        ticket='a'*32
        frame=nonce+' report '+ticket+' step legacy-exit 0'
        events=[]
        seen=set()
        with contextlib.redirect_stdout(io.StringIO()):
            feed=Lines(lambda line: receive(line,nonce,self.channel,seen,events))
            feed.feed(('noise\nwrong report '+ticket+' step legacy-exit 0\n'+frame[:40]).encode())
            self.channel.stream.sendall.assert_not_called()
            feed.feed((frame[40:]+'\r\n').encode())
            self.assertEqual(events,['step legacy-exit 0'])
            self.channel.stream.sendall.assert_called_once_with(('ACK '+nonce+' '+ticket+'\n').encode())
            for wrong in [frame,nonce+' boot 1',nonce+' report '+'b'*32+' invalid:data']:
                with self.assertRaises(ValueError):
                    receive(wrong,nonce,self.channel,seen,events)
            self.assertEqual(len(events),1)
            self.channel.stream.sendall.assert_called_once()

    def test_rollback_requires_real_boot_boundary_and_both_entries(self):
        events = ['boot 1','standard 8192','legacy-seeded','install 3010','committed','reboot',
                  'boot 2','standard 8192','resuming','resume 1603','trace readiness-failed retain-recovery',
                  'trace previous-transaction-begin 0','trace previous-transaction-remove 0',
                  'trace previous-transaction-commit 0','trace previous-registration-verified',
                  'trace previous-original-shortcut-reopened','legacy-registration-files-entries-data',
                  'automatic 10 20','cold 11 21','restored','complete']
        events[2:2]=['step legacy-signature','step legacy-signature Valid','step legacy-install',
                     'step legacy-exit 0','step legacy-registration','step legacy-registered']+[
                     'step legacy-hash '+str(i) for i in range(6)]
        events.insert(events.index('install 3010'),'step candidate-install')
        events.insert(events.index('reboot'),'step worker-exit 0')
        events.insert(events.index('complete'),'step worker-exit 0')
        verify_restoration(events)
        for i in range(len(events)):
            with self.assertRaises(ValueError):
                verify_restoration(events[:i]+events[i+1:])
        for expected,wrong in [('boot 2','boot 1'),('resume 1603','resume 0'),('cold 11 21','cold 10 21'),
                               ('standard 8192','standard 12288'),('step legacy-exit 0','step legacy-exit 1603')]:
            i=events.index(expected)
            with self.assertRaises(ValueError):
                verify_restoration(events[:i]+[wrong]+events[i+1:])

    def test_roundtrip(self):
        self.assertEqual(len(EXPECTED), 27)
        for n, (group, stage) in enumerate(EXPECTED, 1):
            if n == 1:
                self.frame('standard A 20261220000000')
            if n == 17:
                self.r.line(1, 'n step 1800000000000 reboot')
                self.r.qmp('{"event":"RESET"}')
                self.frame('standard B 20261220001200')
            bit = int(group == 'B' and stage not in ('prepared', 'verified'))
            self.frame(f'point {n} {group} {stage} {bit} {bit} 0')
            self.r.ack(self.channel)
            self.assertEqual(self.r.sent, n-1)
            (self.tmp/f'ack-{n}').write_text(str(n))
            self.r.ack(self.channel)
            self.channel.stream.sendall.assert_called_with(f'ACK n {n}\n'.encode())
            self.assertEqual(self.r.confirmed, n-1)
            self.frame('step confirmed')
        self.assertFalse(self.r.bad)
        self.assertEqual(self.r.confirmed, 27)

    def test_resume_needs_a_real_new_boot(self):
        self.frame('standard A 20261220000000')
        self.r.sent = self.r.confirmed = 16
        self.r.line(1, 'n step 1800000000000 reboot')
        self.r.qmp('{"event":"RESET"}')
        self.frame('standard B 20261220000000')
        self.assertTrue(self.r.bad)

    def test_only_planned_reboot_has_a_boot_window(self):
        self.r.guest = self.r.last = 1
        self.r.boots = ['20261220000000']
        self.r.reboot = True
        self.assertTrue(self.r.overdue(242))
        self.r.reset = True
        self.assertFalse(self.r.overdue(242))
        self.assertTrue(self.r.overdue(602))
        self.r.boots.append('20261220001000')
        self.assertTrue(self.r.overdue(242))

    def test_missing(self):
        self.frame('point 2 A verified 0 0 0')
        self.assertTrue(self.r.bad)
        self.assertIsNone(self.r.pending)

    def test_failed_upload(self):
        self.frame('standard A 20261220000000')
        self.frame('point 1 A prepared 0 0 0')
        (self.tmp/'ack-1').write_text('failed')
        self.r.ack(self.channel)
        self.channel.stream.sendall.assert_not_called()
        self.assertTrue(self.r.bad)

    def test_large_qmp_reply(self):
        items = []
        reader = Lines(items.append, 262144)
        reader.feed(b'x'*65536)
        reader.feed(b'y'*4096+b'\r\n')
        self.assertEqual([len(item) for item in items], [69632])

    def test_setup_bound_requires_fresh_counters_and_identical_screen(self):
        def sample(t, frame, ops):
            self.r.io = [[ops]]
            self.r.io_time = t
            return self.r.setup_stalled(t, frame, 8000)
        self.assertFalse(sample(1, 'a', 1))
        self.assertFalse(sample(361, 'b', 1))
        self.assertFalse(sample(721, 'b', 2))
        self.assertFalse(sample(1080, 'b', 2))
        self.assertTrue(sample(1081, 'b', 2))
        self.assertFalse(self.r.setup_stalled(1200, 'b', 8000))
        self.assertFalse(sample(2000, 'b', 2))
        self.r.guest = 2001
        self.assertFalse(sample(2361, 'b', 2))

    def test_stop_screen_only_exports_classification(self):
        value = stop_text('private name ran into a problem. Stop code: DRIVER IRQL NOT LESS OR EQUAL')
        self.assertEqual(value['code'], 'DRIVER_IRQL_NOT_LESS_OR_EQUAL')
        self.assertNotIn('private', str(value))
        self.assertFalse(stop_text('normal desktop')['indicators'])
        self.assertEqual(screen_signal(b'P6\n8 4\n255\n'+bytes([0,100,200])*32)[3], 100)
        self.assertIsNone(screen_signal(b'P6\n8 4\n255\n'))
        self.r.qmp('{"id":"threads","return":[{"thread-id":876}]}')
        self.assertEqual(self.r.threads,[876])

    def test_wrong_ack(self):
        self.frame('step confirmed')
        self.assertTrue(self.r.bad)

    def test_serial_boundaries_and_reset(self):
        lines = Lines(lambda s: self.r.line(1,s))
        lines.feed(b'wrong step 1800000000000 entry\nn pulse 1800000')
        self.assertIsNone(self.r.last)
        lines.feed(b'000000 22 3000\r\n')
        self.assertIsNotNone(self.r.last)
        self.r.qmp('{"event":"RESET"}')
        self.assertTrue(self.r.bad)

    def test_reject_private_data(self):
        self.frame('step forbidden')
        self.assertTrue(self.r.bad)
        self.assertNotIn('forbidden', (self.tmp/'timeline.jsonl').read_text())


    def test_signed_guard_order(self):
        events=[]
        for case in CASES:
            stages=['start','standard 8192','installer-exit 0']
            if case=='Retry':
                stages+=['download-failed-503 1','retry-entry','retry-click','restart-confirmed target']
            stages+=['verified target','successor 11 12 401','desktop-shortcut','window-host 13 14 401']
            stages+=['desktop-shortcut'] if case=='Fresh' else ['config-history-session-draft 1 3']
            events.extend(case+' '+step for step in stages+['finished','passed','exit 0'])
        events.append('complete')
        self.assertTrue(accepted(events,'target'))
        for missing in ['Recent passed','Retry retry-click','Old standard 8192','Fresh verified target','Retry download-failed-503 1','Old config-history-session-draft 1 3']:
            self.assertFalse(accepted([e for e in events if e!=missing],'target'))
        self.assertFalse(accepted(events,'another'))

    def test_guard_checks_and_liveness(self):
        self.r=Guarded(self.tmp,self.r.vm,dict(protected=dict(events=[],timeline=[])))
        self.assertEqual(len(self.r.expected),28)
        self.r.guest=1000
        self.r.pulse=1850
        self.r.point=1470
        self.assertFalse(self.r.overdue(2050))
        self.assertTrue(self.r.overdue(2100))
        self.r.pulse=2380
        self.assertTrue(self.r.overdue(2381))
        self.frame('point 1 B prepared 0 0 0')
        self.r.ack(self.channel)
        self.assertEqual(self.r.sent,1)
        self.frame('step confirmed')
        self.frame('point 2 B client-before 1 1 0')
        self.assertTrue(self.r.bad)


class NsisDiagnosticTests(unittest.TestCase):
    def test_negative_download_requires_real_retry_and_no_restart(self):
        from nsis import observed, VERSION
        events=['start','standard 8192','unsigned-checked','installer-exit 0','download-failed-503 1',
                'retry-entry','retry-click','served-full 54321','feed-requested '+VERSION,'blocked-signature','diagnosed','exit 0']
        def check(items):
            return observed(['Retry '+event for event in items]+['complete'],'Retry')
        self.assertTrue(check(events))
        for i in range(len(events)):
            self.assertFalse(check(events[:i]+events[i+1:]))
        self.assertFalse(check(events[:9]+['restart-click']+events[9:]))

    def test_fresh_requires_two_distinct_responsive_windows(self):
        from nsis import observed, VERSION
        events=['start','standard 8192','unsigned-checked','installer-exit 0','verified '+VERSION]
        for pid in ('123','234'):
            events+=['desktop-shortcut','responsive '+pid,'window-host '+pid+' 345 401','closed application-menu-click']
        def check(items):
            return observed(['Fresh '+event for event in items]+['Fresh diagnosed','Fresh exit 0','complete'],'Fresh')
        self.assertTrue(check(events))
        self.assertFalse(check([r.replace('234','123') for r in events]))
        self.assertFalse(check(events[:-1]))


if __name__ == '__main__':
    unittest.main()
