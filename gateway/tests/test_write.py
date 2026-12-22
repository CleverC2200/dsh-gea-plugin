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

    def sort_preference(self, key, order, target='借阅记录', field='日期'):
        fact = f'{target}按{field}{order}展示'
        return {'key': key, 'category': 'preference', 'title': target + '排序',
                'content': f'用户偏好把{fact}。', 'evidence': f'我长期偏好把{fact}'}

    def test_sort_correction_reuses_the_original_id_even_if_direction_leaked_into_the_key(self):
        self.enabled()
        original = self.sort_preference('loans-sort-asc', '升序')
        GenerationUpstream.candidates = [original]
        self.v2_capture('original-order', original['evidence'])
        item = self.request('list')[1]['result']['items'][0]
        for version, key, order in [(2, 'loans-sort-desc', '倒序'), (3, 'loans-sort', '升序')]:
            candidate = self.sort_preference(key, order)
            GenerationUpstream.candidates = [candidate]
            text = candidate['evidence'] + '，以前的排序方式不用了。'
            op = 'change-order-' + str(version)
            result = self.v2_capture(op, text)
            self.assertEqual(result[1]['result']['outcome'], 'updated')
            self.assertEqual(self.v2_capture(op, text), result)
            rows = self.request('list')[1]['result']['items']
            self.assertEqual([(r['id'], r['content'], r['version']) for r in rows],
                             [(item['id'], candidate['content'], version)])
            self.assertEqual(len(GenerationUpstream.writes), version)

    def test_different_sort_fields_objects_and_scopes_stay_separate(self):
        self.enabled()
        candidates = [self.sort_preference('loans-sort-asc', '升序'),
                      self.sort_preference('returns-sort-desc', '降序', target='归还记录'),
                      self.sort_preference('loans-sort-desc', '降序', field='金额'),
                      self.sort_preference('archived-loans-sort-desc', '降序', target='已归档的借阅记录')]
        for candidate in candidates:
            GenerationUpstream.candidates = [candidate]
            result = self.v2_capture('add-' + candidate['key'], candidate['evidence'] + '，之前的排序作废。')
            self.assertEqual(result[1]['result']['outcome'], 'created')
        ambiguous = self.sort_preference('loans-sort', '降序')
        GenerationUpstream.candidates = [ambiguous]
        result = self.v2_capture('ambiguous-order', ambiguous['evidence'] + '，之前的排序作废。')
        self.assertEqual(result[1]['result']['outcome'], 'no_candidate')
        rows = self.request('list')[1]['result']['items']
        self.assertCountEqual([(row['content'], row['version']) for row in rows], [(c['content'], 1) for c in candidates])

        exact = self.sort_preference('loans-sort-asc', '降序')
        GenerationUpstream.candidates = [exact]
        result = self.v2_capture('exact-order', exact['evidence'] + '，之前的排序作废。')
        self.assertEqual(result[1]['result']['outcome'], 'updated')
        rows = self.request('list')[1]['result']['items']
        self.assertCountEqual([(row['content'], row['version']) for row in rows],
                              [(exact['content'], 2)] + [(c['content'], 1) for c in candidates[1:]])

    def test_sort_correction_accepts_explicit_new_direction_and_keeps_ordinary_same_key_updates(self):
        self.enabled()
        original = self.sort_preference('loans-sort-asc', '升序')
        GenerationUpstream.candidates = [original]
        self.v2_capture('original-sort', original['evidence'])
        for i, (key, content, evidence) in enumerate([
            ('loans-sort-desc', '借阅记录按日期降序排列。', '我的借阅记录改为按日期降序排列。'),
            ('loans-sort', '我偏好借阅记录按日期升序。', '我的借阅记录以后按日期升序。'),
            ('loans-sort-asc', '借阅记录使用自定义顺序。', '我长期喜欢借阅记录使用自定义顺序。'),
        ]):
            GenerationUpstream.candidates = [dict(original, key=key, content=content, evidence=evidence)]
            self.assertEqual(self.v2_capture('change-sort-' + str(i), evidence)[1]['result']['outcome'], 'updated')
        self.assertEqual([item['version'] for item in self.request('list')[1]['result']['items']], [4])

    def test_duplicate_or_ambiguous_sort_candidates_leave_the_original_untouched(self):
        self.enabled()
        original = self.sort_preference('loans-sort-asc', '升序')
        GenerationUpstream.candidates = [original]
        self.v2_capture('initial-order', original['evidence'])
        proposed = self.sort_preference('loans-sort-desc', '降序')
        same_key = dict(proposed, key=original['key'])
        changed = proposed['evidence'] + '，原来的排序作废。'
        for i, (batch, text) in enumerate([
            ([proposed], proposed['evidence']),
            ([proposed], '我没有说' + changed),
            ([proposed, same_key], changed),
            ([same_key, original], changed + original['evidence']),
            ([dict(proposed, evidence='我长期偏好把借阅记录按金额降序展示')], changed.replace('日期', '金额')),
        ]):
            with self.subTest(i=i):
                GenerationUpstream.candidates = batch
                result = self.v2_capture('unclear-sort-' + str(i), text)
                self.assertEqual(result[1]['result']['outcome'], 'no_candidate')
        self.assertEqual(len(GenerationUpstream.writes), 1)
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']], [original['content']])

    def test_direction_key_drift_cannot_bypass_manual_edits_even_if_model_allows_it(self):
        self.enabled()
        original = self.sort_preference('loans-sort-asc', '升序')
        GenerationUpstream.candidates = [original]
        self.v2_capture('auto-sort-initial', original['evidence'])
        item = self.request('list')[1]['result']['items'][0]
        edit = self.request('update', {'operationId': 'manual-sort-edit', 'id': item['id'], 'expectedVersion': 1,
            'expectedRevision': 1, 'bankGeneration': 0, 'category': 'preference', 'content': '借阅记录按日期升序显示。'})
        proposed = self.sort_preference('loans-sort-desc', '降序')
        GenerationUpstream.candidates = [proposed]
        GenerationUpstream.guard_keys = [proposed['key']]
        self.capture(operationId='sort-after-edit', expectedRevision=edit[1]['result']['state']['revision'],
                     text=proposed['evidence'] + '，之前的排序作废。')
        rows = self.request('list')[1]['result']['items']
        self.assertEqual([(row['content'], row['version'], row['manuallyEdited']) for row in rows],
                         [('借阅记录按日期升序显示。', 2, True)])

        amount = self.sort_preference(proposed['key'], '降序', field='金额')
        GenerationUpstream.candidates = [amount]
        self.capture(operationId='new-field-after-edit', expectedRevision=edit[1]['result']['state']['revision'],
                     text=amount['evidence'])
        rows = self.request('list')[1]['result']['items']
        self.assertCountEqual([(row['content'], row['manuallyEdited']) for row in rows],
                              [('借阅记录按日期升序显示。', True), (amount['content'], False)])

    def test_sort_alias_does_not_guess_scope_or_create_a_second_version_of_the_same_subject(self):
        self.enabled()
        original = self.sort_preference('loans-sort-asc', '升序')
        GenerationUpstream.candidates = [original]
        self.v2_capture('first-loan-order', original['evidence'])
        for i, subject in enumerate(['我的借阅记录', '借阅相关记录', '借阅记录']):
            candidate = dict(original, key='loans-sort-desc', title='我的借阅记录排序' if i == 2 else subject + '排序',
                             content=subject + '按日期降序展示。', evidence=subject + '改为按日期降序展示。')
            GenerationUpstream.candidates = [candidate]
            with self.subTest(subject=subject):
                result = self.v2_capture('uncertain-subject-' + str(i), candidate['evidence'])
                self.assertEqual(result[1]['result']['outcome'], 'no_candidate')
        self.assertEqual(len(GenerationUpstream.writes), 1)

    def test_same_direction_key_cannot_replace_the_object_field_or_negated_statement(self):
        self.enabled()
        original = self.sort_preference('loans-sort-asc', '升序')
        GenerationUpstream.candidates = [original]
        self.v2_capture('first-loan-order', original['evidence'])
        proposed = self.sort_preference(original['key'], '降序')
        for i, (candidate, prefix) in enumerate([
            (self.sort_preference(original['key'], '从高到低', target='归档的借阅记录', field='金额'), ''),
            (self.sort_preference(original['key'], '从高到低', field='金额'), ''),
            (proposed, '我没有说'),
            (dict(proposed, evidence=proposed['evidence'].replace('日期', '金额')), ''),
        ]):
            GenerationUpstream.candidates = [candidate]
            with self.subTest(i=i):
                result = self.v2_capture('same-key-unsafe-' + str(i), prefix + candidate['evidence'])
                self.assertEqual(result[1]['result']['outcome'], 'no_candidate')
        self.assertEqual(len(GenerationUpstream.writes), 1)

    def test_non_sort_duplicates_still_use_the_first_valid_candidate(self):
        self.enabled()
        candidate = GenerationUpstream.candidates[0]
        GenerationUpstream.candidates = [candidate, dict(candidate, content='用户偏好简洁中文。')]
        result = self.v2_capture('ordinary-duplicate')[1]['result']
        self.assertEqual(result['outcome'], 'partial')
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']], [candidate['content']])
