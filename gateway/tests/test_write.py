import threading
from test_generation import GenerationHTTPFixture, GenerationUpstream


class WriteHTTPTests(GenerationHTTPFixture):
    def held_cleanup(self):
        class HeldCleanup(GenerationUpstream):
            blocked = False

            def do_DELETE(self):
                if self.blocked and '/documents/' in self.path:
                    return self.reply(503, {})
                super().do_DELETE()
        self.upstream.RequestHandlerClass = HeldCleanup
        self.enabled()
        self.capture()
        HeldCleanup.blocked = True
        GenerationUpstream.candidates = [{'key': 'response-style', 'category': 'preference', 'title': '表达偏好',
            'content': '偏好详细中文回复。', 'evidence': '我喜欢详细中文回复'}]
        updated = self.capture(operationId='write-updated-cleanup', text='我喜欢详细中文回复')
        self.assertEqual(updated[1]['result']['status'], 'unknown')
        return HeldCleanup

    def lose_retain_response(self):
        import json
        self.enabled()

        class LostResponse(GenerationUpstream):
            def do_POST(self):
                if self.path.endswith('/memories'):
                    body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                    bank = self.path.split('/')[4]
                    item = body['items'][0]
                    value = {'id': item['document_id'], 'bank_id': bank, 'original_text': item['content']}
                    self.memories[(bank, item['document_id'])] = value
                    self.documents['/v1/default/banks/' + bank + '/documents/' + item['document_id']] = value
                    self.writes.append(body)
                    self.close_connection = True
                    return
                super().do_POST()

        self.upstream.RequestHandlerClass = LostResponse
    def test_lost_retain_response_recovers_original_uuid_after_restart(self):
        from personal_memory import Metadata
        self.lose_retain_response()
        first = self.v2_capture('lost-response-original')[1]['result']
        self.assertEqual(first['status'], 'unknown')
        self.gateway.metadata = Metadata(self.metadata.path)
        recovered = self.request('operations', {'operationId': 'lost-response-original'}, protocol=2)[1]['result']
        self.assertEqual((recovered['status'], recovered.get('outcome')), ('completed', 'created'))
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']], ['偏好简短中文回复。'])
        self.assertEqual(len(GenerationUpstream.writes), 1)
        self.assertEqual(self.v2_capture('lost-response-original')[1]['result'], recovered)

    def test_unconfirmed_retain_waits_and_generation_off_prevents_later_adoption(self):
        self.lose_retain_response()
        GenerationUpstream.operation_status = 'processing'
        first = self.v2_capture('lost-response-off')[1]['result']
        self.assertEqual(first['status'], 'unknown')
        self.assertEqual(self.request('operations', {'operationId': 'lost-response-off'})[1]['result']['status'], 'unknown')
        off = self.request('settings', {'generationEnabled': False, 'expectedRevision': 1, 'operationId': 'off-lost-response'})
        self.assertEqual(off[1]['result']['status'], 'unknown')
        GenerationUpstream.operation_status = 'completed'
        self.assertEqual(self.request('operations', {'operationId': 'off-lost-response'})[1]['result']['status'], 'completed')
        invalid = self.request('operations', {'operationId': 'lost-response-off'})[1]['result']
        self.assertEqual((invalid['status'], invalid['errorCode']), ('failed', 'MEMORY_VERSION_CONFLICT'))
        self.assertEqual(self.request('list')[1]['result']['items'], [])
        self.assertEqual(len(GenerationUpstream.writes), 1)

    def test_clear_invalidates_unconfirmed_retain_without_restoring_old_generation(self):
        self.lose_retain_response()
        GenerationUpstream.operation_status = 'processing'
        self.assertEqual(self.v2_capture('lost-response-clear')[1]['result']['status'], 'unknown')
        clear = self.request('clear', {'operationId': 'clear-lost-response', 'expectedRevision': 1, 'bankGeneration': 0, 'confirmation': '清空'})
        self.assertEqual(clear[1]['result']['state']['bankGeneration'], 1)
        GenerationUpstream.operation_status = 'completed'
        self.assertEqual(self.request('operations', {'operationId': 'clear-lost-response'})[1]['result']['status'], 'completed')
        self.assertEqual(self.request('operations', {'operationId': 'lost-response-clear'})[1]['result']['status'], 'failed')
        self.assertEqual(self.request('list')[1]['result']['items'], [])
        self.assertEqual(len(GenerationUpstream.writes), 1)

    def test_backend_pending_unknown_and_explicit_failure_are_distinct(self):
        self.lose_retain_response()
        GenerationUpstream.operation_status = 'processing'
        self.assertEqual(self.v2_capture('lost-response-failed')[1]['result']['status'], 'unknown')
        GenerationUpstream.operation_status = 'failed'
        failed = self.request('operations', {'operationId': 'lost-response-failed'})[1]['result']
        self.assertEqual((failed['status'], failed.get('errorCode')), ('failed', 'MEMORY_BACKEND_UNAVAILABLE'))
        self.assertEqual(self.request('list')[1]['result']['items'], [])
        self.assertEqual(len(GenerationUpstream.writes), 1)

    def test_concurrent_recovery_queries_keep_one_successful_adoption(self):
        self.lose_retain_response()
        self.assertEqual(self.v2_capture('lost-response-concurrent')[1]['result']['status'], 'unknown')
        barrier = threading.Barrier(2)

        class ConcurrentRecovery(GenerationUpstream):
            def do_GET(self):
                if '/operations/' in self.path:
                    barrier.wait(timeout=2)
                super().do_GET()

        self.upstream.RequestHandlerClass = ConcurrentRecovery
        results = []
        callers = [threading.Thread(target=lambda: results.append(self.request('operations',
            {'operationId': 'lost-response-concurrent'}, protocol=2))) for _ in range(2)]
        for caller in callers:
            caller.start()
        for caller in callers:
            caller.join(3)
            self.assertFalse(caller.is_alive())
        self.assertEqual([result[1]['result']['status'] for result in results], ['completed', 'completed'])
        self.assertEqual(len(self.request('list')[1]['result']['items']), 1)
        self.assertEqual(len(GenerationUpstream.writes), 1)

    def test_legacy_pending_without_recovery_is_cleaned_and_does_not_block_new_turns(self):
        self.lose_retain_response()
        self.assertEqual(self.v2_capture('lost-response-legacy')[1]['result']['status'], 'unknown')
        with self.metadata.transaction() as db:
            db.execute('UPDATE pending_retains SET recovery=NULL')
        self.upstream.RequestHandlerClass = GenerationUpstream
        failed = self.request('operations', {'operationId': 'lost-response-legacy'})[1]['result']
        self.assertEqual((failed['status'], failed['errorCode']), ('failed', 'MEMORY_VERSION_CONFLICT'))
        self.assertEqual(self.request('list')[1]['result']['items'], [])
        self.assertEqual(self.v2_capture('fresh-after-legacy')[1]['result']['status'], 'completed')
        missing = self.request('operations', {'operationId': 'operation-missing'})
        self.assertEqual(missing[0], 404)
        self.assertEqual(missing[1]['errorCode'], 'MEMORY_NOT_FOUND')

    def test_new_fact_is_registered_while_old_version_cleans_then_saved_once(self):
        cleanup = self.held_cleanup()
        GenerationUpstream.candidates = [{'key': 'role', 'category': 'background', 'title': '岗位',
            'content': '我负责采购。', 'evidence': '我负责采购'}]
        outputs = []
        caller = threading.Thread(target=lambda: outputs.append(self.capture(operationId='write-waiting-role', text='我负责采购')))
        caller.start()
        try:
            for _ in range(40):
                receipt = self.request('operations', {'operationId': 'write-waiting-role'})
                if receipt[0] == 200:
                    break
                threading.Event().wait(0.01)
            self.assertEqual(receipt[0], 200)
            self.assertEqual(receipt[1]['result']['status'], 'processing')
            self.assertEqual(self.capture(operationId='write-waiting-role', text='我负责采购')[1]['result']['status'], 'processing')
            self.assertEqual(self.request('state', token='b')[0], 200)
        finally:
            cleanup.blocked = False
            caller.join(3)
        self.assertFalse(caller.is_alive())
        self.assertEqual(outputs[0][1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 3)
        self.assertEqual({item['content'] for item in self.request('list')[1]['result']['items']}, {'偏好详细中文回复。', '我负责采购。'})

    def test_wait_timeout_has_durable_unsaved_receipt_without_resubmission(self):
        cleanup = self.held_cleanup()
        self.gateway.generation_wait_timeout = 0.1
        response = self.capture(operationId='write-wait-timeout', text='我负责采购')
        self.assertEqual(response[0], 200)
        self.assertEqual(response[1]['result']['status'], 'failed')
        self.assertEqual(self.request('operations', {'operationId': 'write-wait-timeout'}), response)
        cleanup.blocked = False
        self.assertEqual(self.capture(operationId='write-wait-timeout', text='我负责采购'), response)
        self.assertEqual(len(GenerationUpstream.writes), 2)

    def v2_capture(self, operation_id, text='我喜欢简短中文回复'):
        return self.request('generate', {'operationId': operation_id, 'expectedRevision': 1, 'bankGeneration': 0,
            'text': text, 'source': {'sessionId': 'session-a', 'messageId': operation_id, 'time': '2026-10-29T00:00:00Z'}}, protocol=2)

    def test_protocol_two_reports_actual_outcomes_and_old_clients_keep_exact_shape(self):
        self.enabled()
        old_state = self.request('state')[1]['result']
        self.assertNotIn('protocolVersion', old_state)
        self.assertEqual(self.request('state', protocol=2)[1]['result']['protocolVersion'], 2)
        created = self.v2_capture('outcome-created')[1]['result']
        self.assertEqual(created['outcome'], 'created')
        unchanged = self.v2_capture('outcome-unchanged')[1]['result']
        self.assertEqual(unchanged['outcome'], 'unchanged')
        self.assertEqual(len(GenerationUpstream.writes), 1)
        GenerationUpstream.candidates = []
        self.assertEqual(self.v2_capture('outcome-no-candidate')[1]['result']['outcome'], 'no_candidate')
        self.assertNotIn('outcome', self.request('operations', {'operationId': 'outcome-created'})[1]['result'])
        self.assertEqual(self.request('operations', {'operationId': 'outcome-created'}, protocol=2)[1]['result']['outcome'], 'created')

    def test_protocol_two_distinguishes_adopted_version_from_pending_cleanup(self):
        cleanup = self.held_cleanup()
        result = self.request('operations', {'operationId': 'write-updated-cleanup'}, protocol=2)[1]['result']
        self.assertEqual(result['status'], 'unknown')
        self.assertEqual(result['outcome'], 'applied_cleanup')
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']], ['偏好详细中文回复。'])
        cleanup.blocked = False
        final = self.request('operations', {'operationId': 'write-updated-cleanup'}, protocol=2)[1]['result']
        self.assertEqual(final['status'], 'completed')
        self.assertEqual(final['outcome'], 'updated')

    def test_waiting_generation_is_cancelled_by_off_and_does_not_replay_after_restart(self):
        from personal_memory import Metadata
        cleanup = self.held_cleanup()
        outputs = []
        caller = threading.Thread(target=lambda: outputs.append(self.capture(operationId='write-off-waiting', text='我负责采购')))
        caller.start()
        for _ in range(40):
            if self.request('operations', {'operationId': 'write-off-waiting'})[0] == 200:
                break
            threading.Event().wait(0.01)
        self.request('settings', {'generationEnabled': False, 'expectedRevision': 1, 'operationId': 'write-off-barrier'})
        caller.join(2)
        self.assertFalse(caller.is_alive())
        self.assertEqual(outputs[0][1]['result']['status'], 'failed')
        self.assertEqual(outputs[0][1]['result']['errorCode'], 'MEMORY_VERSION_CONFLICT')
        cleanup.blocked = False
        self.gateway.metadata = Metadata(self.metadata.path)
        self.assertEqual(self.request('operations', {'operationId': 'write-off-waiting'})[1]['result'], outputs[0][1]['result'])
        self.assertEqual(len(GenerationUpstream.writes), 2)

    def test_waiting_generation_rechecks_online_identity_before_writing(self):
        cleanup = self.held_cleanup()
        class Revoked(cleanup):
            rejected = False

            def do_GET(self):
                if self.path == '/sys/user/getUserInfo' and self.rejected:
                    return self.reply(401, {})
                super().do_GET()
        self.upstream.RequestHandlerClass = Revoked
        GenerationUpstream.candidates = [{'key': 'role', 'category': 'background', 'title': '岗位',
            'content': '我负责采购。', 'evidence': '我负责采购'}]
        outputs = []
        caller = threading.Thread(target=lambda: outputs.append(self.capture(operationId='write-revoked-wait', text='我负责采购')))
        caller.start()
        for _ in range(40):
            if self.request('operations', {'operationId': 'write-revoked-wait'})[0] == 200:
                break
            threading.Event().wait(0.01)
        Revoked.rejected = True
        cleanup.blocked = False
        caller.join(2)
        self.assertFalse(caller.is_alive())
        self.assertEqual(outputs[0][1]['result']['status'], 'failed')
        self.assertEqual(outputs[0][1]['result']['errorCode'], 'MEMORY_UNAUTHENTICATED')
        self.assertEqual(len(GenerationUpstream.writes), 2)

    def test_unblocked_generation_uses_the_request_identity_check_once(self):
        self.enabled()
        before = len(GenerationUpstream.identity_calls)
        self.assertEqual(self.capture()[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.identity_calls) - before, 1)
