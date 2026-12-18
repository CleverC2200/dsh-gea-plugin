from functools import partial
import threading
import time
import test_recall


class SelectionHTTPTests(test_recall.RecallHTTPFixture):
    def test_credentials_cannot_reach_search_or_extraction(self):
        self.save([{'key': 'habit', 'category': 'habit', 'title': '工作习惯', 'content': '我每天先看异常单。'}])
        upstream = test_recall.GenerationUpstream
        for n, value in enumerate(('hsk_' + 'a' * 32 + '_' + 'b' * 16,
                                   'ssh demo@server.invalid -p 2222 example-only', '我的密码是示例')):
            initial = len(upstream.model_inputs), len(upstream.writes)
            test_recall.RecallUpstream.queries.clear()
            with self.subTest(case=n):
                reply = self.recall('我的工作习惯是什么？' + value, recall_status=True)
                self.assertTrue(reply.get('skipped'))
                self.assertFalse(reply['memories'])
                self.assertEqual(test_recall.RecallUpstream.queries, [])
            with self.subTest(capture=n):
                self.assertEqual(self.capture(operationId='excluded-login-' + str(n), text=value)[0], 200)
                self.assertEqual((len(upstream.model_inputs), len(upstream.writes)), initial)

    def test_exact_topic_is_not_expanded_when_backend_ranks_another_topic_first(self):
        self.save([
            {'key': 'night-review', 'category': 'habit', 'title': '冷库晚会', 'content': '冷库晚会我汇报夜间超温次数。'},
            {'key': 'day-review', 'category': 'habit', 'title': '冷库晨会', 'content': '冷库晨会我汇报白天到货次数。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = [{'document_id': identifier} for identifier in reversed(identifiers)]
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        self.gateway.recall_reviewer = review
        self.assertEqual([item['content'] for item in self.recall('我在冷库晚会汇报哪些次数？')['memories']],
                         ['冷库晚会我汇报夜间超温次数。'])
        self.assertEqual(calls, [])

    def test_standalone_memory_exclusion_applies_before_question_splitting(self):
        self.save([
            {'key': 'name', 'category': 'background', 'title': '姓名', 'content': '我的姓名是林杉。'},
            {'key': 'job-role', 'category': 'background', 'title': '岗位', 'content': '我的岗位是仓储协调员。'},
        ])
        for query in ['不要使用个人记忆。我的姓名是什么？', '不用参考个人记忆；我的岗位是什么？',
                      '我的岗位是什么？不要使用个人记忆。']:
            with self.subTest(query=query):
                self.assertTrue(self.recall(query, recall_status=True).get('skipped'))
        self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_review_is_limited_to_authenticated_production_scope(self):
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': []}
        self.gateway.recall_reviewer = review
        request = self.request
        facts = [
            {'key': 'supplier-first', 'category': 'habit', 'title': '供应商初审', 'content': '供应商初审我先核对资质。'},
            {'key': 'supplier-second', 'category': 'habit', 'title': '供应商复审', 'content': '供应商复审我先核对记录。'},
        ]
        for environment in ('production', 'test'):
            self.request = partial(request, environment=environment)
            if environment == 'test':
                self.assertEqual(self.enabled()[0], 200)
            self.assertEqual(len(self.save(facts)), 2)
        for environment, expected_calls in [('test', 0), ('production', 1), ('test', 1)]:
            status, response = request('recall', {'query': '我发现破包后先联系供应商吗？'}, environment=environment)
            self.assertEqual(status, 200)
            self.assertEqual(response['result']['scope']['environment'], environment)
            self.assertEqual(len(calls), expected_calls)

    def test_shared_title_prefix_stays_disputed_in_original_backend_order(self):
        self.save([
            {'key': 'supplier-first', 'category': 'habit', 'title': '供应商初审', 'content': '供应商初审我先核对资质。'},
            {'key': 'supplier-second', 'category': 'habit', 'title': '供应商复审', 'content': '供应商复审我先核对记录。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = [{'document_id': identifier} for identifier in reversed(identifiers)]
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': []}
        self.gateway.recall_reviewer = review
        self.assertEqual(self.recall('我发现破包后先联系供应商吗？')['memories'], [])
        self.assertEqual([candidate['title'] for candidate in calls[0]['groups'][0]['candidates']],
                         ['供应商复审', '供应商初审'])

    def test_meeting_activity_does_not_prove_the_requested_time(self):
        self.save([{'key': 'cold-review', 'category': 'habit', 'title': '冷库晨会',
                    'content': '我在冷库晨会汇报夜间超温次数。'}])
        self.assertEqual(self.recall('我在冷库晨会几点汇报？')['memories'], [])

    def test_work_location_does_not_answer_a_residence_question(self):
        self.save([{'key': 'work-location', 'category': 'background', 'title': '工作地点',
                    'content': '我在南区办公室工作。'}])
        self.assertEqual(self.recall('我在哪里生活？')['memories'], [])

    def test_original_fact_sentence_can_establish_the_topic_without_an_exact_title(self):
        self.save([
            {'key': 'morning-focus', 'category': 'habit', 'title': '早会关注异常延续',
             'content': '我在早会上主要讲异常是否延续。'},
            {'key': 'transfer-count', 'category': 'habit', 'title': '调拨数量公示',
             'content': '用户需要在调拨会上公示各段箱数流向。'},
        ])
        for query, expected in [('我在早会上主要讲什么？', '我在早会上主要讲异常是否延续。'),
                                ('在哪个会上公示各段箱数流向？', '用户需要在调拨会上公示各段箱数流向。')]:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], [expected])

    def test_missing_identity_marker_uses_native_recall_and_review(self):
        self.save([{'key': 'warehouse-duty', 'category': 'background', 'title': '仓储职责',
                    'content': '我担任仓储协调员。'}])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {'selected': [payload['groups'][0]['candidates'][0]['id']]}
        self.assertEqual([item['content'] for item in self.recall('我的岗位是什么？')['memories']], ['我担任仓储协调员。'])
        self.assertEqual(len(test_recall.RecallUpstream.queries), 1)

    def test_missing_native_results_and_stale_documents_have_safe_diagnostics(self):
        self.save([{'key': 'count', 'category': 'habit', 'title': '库位盘点', 'content': '我库位盘点先核对编号。'}])
        events = []
        self.gateway.recall_diagnostics = events.append
        test_recall.RecallUpstream.hits = [{'document_id': 'stale-secret-document'}]
        self.assertEqual(self.recall('库位盘点先核对什么？')['memories'], [])
        self.assertEqual([event['reason'] for event in events], ['not_current_document'])
        self.assertNotIn('stale-secret-document', str(events))
        events.clear()
        test_recall.RecallUpstream.hits = []
        self.assertEqual(self.recall('库位盘点先核对什么？')['memories'], [])
        self.assertEqual([event['reason'] for event in events], ['native_empty'])

    def test_explicit_impersonal_commands_skip_without_suppressing_uncertain_requests(self):
        self.save([{'key': 'count', 'category': 'habit', 'title': '库位盘点', 'content': '我库位盘点先核对编号。'}])
        for query in ['讲个笑话。', '介绍常见流程。', '说明发动机工作原理。']:
            with self.subTest(query=query):
                self.assertTrue(self.recall(query, recall_status=True).get('skipped'))
        self.assertEqual(test_recall.RecallUpstream.queries, [])
        self.assertNotIn('skipped', self.recall('库位盘点要先做什么？', recall_status=True))

    def test_three_explicit_topics_do_not_add_a_fourth_combined_query(self):
        self.save([
            {'key': 'north', 'category': 'habit', 'title': '北仓盘点', 'content': '北仓盘点我先看库位。'},
            {'key': 'south', 'category': 'habit', 'title': '南仓复核', 'content': '南仓复核我先看托盘。'},
            {'key': 'east', 'category': 'habit', 'title': '东仓交班', 'content': '东仓交班我先看记录。'},
        ])
        self.assertEqual(len(self.recall('北仓盘点和南仓复核和东仓交班各做什么？')['memories']), 3)
        self.assertLessEqual(len(test_recall.RecallUpstream.queries), 3)

    def test_short_negations_exclude_only_the_requested_use_of_saved_personal_context(self):
        self.save([{'key': 'reply', 'category': 'preference', 'title': '回复方式', 'content': '我偏好短句回复。'}])
        for query in ['通用方案，不使用我之前的习惯', '不参考我以前的个人记忆，讲一般流程。',
                      '不结合我过去的偏好；我的回复偏好是什么？', '不引用我之前的背景。我的回复方式是什么？',
                      '不考虑我以前的习惯，给出通用建议。']:
            with self.subTest(query=query):
                self.assertTrue(self.recall(query, recall_status=True).get('skipped'))
        self.assertEqual(test_recall.RecallUpstream.queries, [])
        for query in ['不要修改我的回复方式，我的回复方式是什么？', '不是不使用个人记忆，我的回复方式是什么？',
                      '不参考我以前的习惯解释一般流程；我的回复偏好是什么？']:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], ['我偏好短句回复。'])

    def test_polite_standalone_exclusions_and_owned_requirements_keep_their_scope(self):
        self.save([
            {'key': 'reply', 'category': 'preference', 'title': '回复方式', 'content': '我偏好短句回复。'},
            {'key': 'role', 'category': 'background', 'title': '岗位', 'content': '我的岗位是协调员。'},
            {'key': 'delivery', 'category': 'habit', 'title': '配送早会', 'content': '配送早会我讲次日路线。'},
        ])
        for query in ['先不结合个人记忆；配送早会讲什么？', '请不要参考个人记忆；我的岗位是什么？',
                      '不参考我原来的要求，提供一个通用格式。', '不参考我以前的约定；我的岗位是什么？',
                      '先不使用我之前的规则；配送早会讲什么？', '请不结合我以前的格式；我的岗位是什么？',
                      '不是不使用个人记忆，但不要参考我的习惯，我的岗位是什么？']:
            with self.subTest(query=query):
                self.assertTrue(self.recall(query, recall_status=True).get('skipped'))
        self.assertEqual(test_recall.RecallUpstream.queries, [])
        for query in ['不参考我原来的要求解释一般流程；我的回复偏好是什么？',
                      '不是不使用个人记忆，我的回复方式是什么？',
                      '不参考要求字段；我的回复偏好是什么？',
                      '不要修改我的回复方式，我的回复方式是什么？']:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], ['我偏好短句回复。'])

    def test_single_shared_pair_does_not_prove_an_unrelated_topic(self):
        self.save([{'key': 'weekend-handover', 'category': 'habit', 'title': '周末交班',
                    'content': '我周末交班时先核对入库编号。'}])
        self.assertEqual(self.recall('我周末爱打哪种球？')['memories'], [])

    def test_semantic_singleton_without_a_predicted_category_can_be_reviewed(self):
        self.save([{'key': 'shift-start', 'category': 'habit', 'title': '值岗惯例',
                    'content': '我到岗后先确认待处理异常单。'}])
        identifier = test_recall.GenerationUpstream.writes[0]['items'][0]['document_id']
        test_recall.RecallUpstream.hits = [{'document_id': identifier, 'scores': {'semantic': 0.82}}]
        self.gateway.recall_reviewer = lambda payload, **kwargs: {'selected': [payload['groups'][0]['candidates'][0]['id']]}
        self.assertEqual([item['content'] for item in self.recall('我上班先做什么？')['memories']],
                         ['我到岗后先确认待处理异常单。'])

    def test_backend_order_survives_lexical_selection_and_diagnostics_exclude_text(self):
        self.save([
            {'key': 'north-duty', 'category': 'habit', 'title': '仓库盘点', 'content': '我北仓盘点先核对库位。'},
            {'key': 'south-duty', 'category': 'habit', 'title': '仓库盘点', 'content': '我南仓盘点先核对托盘。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = [{'document_id': identifier, 'scores': {'semantic': score}}
                                        for identifier, score in zip(reversed(identifiers), [0.2, 0.95])]
        events = []
        self.gateway.recall_ranking_source = 'decision'
        self.gateway.recall_diagnostics = events.append
        result = self.recall('我仓库盘点先核对什么？')
        self.assertEqual([item['content'] for item in result['memories']],
                         ['我南仓盘点先核对托盘。', '我北仓盘点先核对库位。'])
        self.assertEqual([event['rank'] for event in events], [1, 2])
        self.assertTrue(all(event['rankingSource'] == 'decision' for event in events))
        self.assertTrue(all(set(event) == {'group', 'rank', 'semantic', 'selected', 'branch', 'reason', 'rankingSource'} for event in events))

    def test_matching_title_does_not_supply_a_different_attribute(self):
        self.save([{'key': 'weekly-report', 'category': 'habit', 'title': '周报',
                    'content': '我写周报时先列待解决事项。'}])
        self.assertEqual(self.recall('我的周报由哪位主管审批？')['memories'], [])
        self.assertEqual([item['content'] for item in self.recall('我的周报有什么要求？')['memories']],
                         ['我写周报时先列待解决事项。'])

    def test_disputed_candidates_are_reviewed_once_without_removing_reliable_facts(self):
        self.save([
            {'key': 'north-review', 'category': 'background', 'title': '北仓例会', 'content': '北仓例会我汇报库位差异。'},
            {'key': 'shift-alert', 'category': 'preference', 'title': '值班提醒', 'content': '我的值班提醒只发文字，不发图片。'},
            {'key': 'damage', 'category': 'habit', 'title': '破损处理', 'content': '我发现破损时先拍照片。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = {
            '北仓例会上我汇报什么': [{'document_id': identifiers[0]}],
            '轮班通知给我发照片行不行': [{'document_id': identifier} for identifier in identifiers[1:]],
        }
        calls = []
        def review(payload, *, deadline, request):
            calls.append(payload)
            return {'selected': [payload['groups'][0]['candidates'][0]['id']]}
        self.gateway.recall_reviewer = review
        result = self.recall('北仓例会上我汇报什么？轮班通知给我发照片行不行？')
        self.assertEqual({item['content'] for item in result['memories']},
                         {'北仓例会我汇报库位差异。', '我的值班提醒只发文字，不发图片。'})
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(calls[0]['groups']), 1)
        self.assertEqual(len(calls[0]['groups'][0]['candidates']), 2)

    def test_review_rejects_invalid_ids_and_reports_partial_with_reliable_results(self):
        self.save([
            {'key': 'north-review', 'category': 'background', 'title': '北仓例会', 'content': '北仓例会我汇报库位差异。'},
            {'key': 'shift-alert', 'category': 'preference', 'title': '值班提醒', 'content': '我的值班提醒只发文字，不发图片。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = {
            '北仓例会上我汇报什么': [{'document_id': identifiers[0]}],
            '轮班通知给我发照片行不行': [{'document_id': identifiers[1]}],
        }
        self.gateway.recall_reviewer = lambda *args, **kwargs: {'selected': ['other-request-id']}
        result = self.recall('北仓例会上我汇报什么？轮班通知给我发照片行不行？')
        self.assertEqual([item['content'] for item in result['memories']], ['北仓例会我汇报库位差异。'])
        self.assertTrue(result['partial'])
        status, result = self.request('recall', {'query': '轮班通知给我发照片行不行'}, protocol=2)
        self.assertEqual(status, 503)
        self.assertEqual(result['errorCode'], 'MEMORY_BACKEND_UNAVAILABLE')

    def test_review_timeout_uses_the_remaining_recall_deadline(self):
        self.save([{'key': 'shift-alert', 'category': 'preference', 'title': '值班提醒',
                    'content': '我的值班提醒只发文字，不发图片。'}])
        release = threading.Event()
        def review(payload, *, deadline, request):
            release.wait(1)
            return {'selected': [payload['groups'][0]['candidates'][0]['id']]}
        self.gateway.recall_reviewer = review
        self.gateway.timeout = 0.08
        started = time.monotonic()
        try:
            status, result = self.request('recall', {'query': '轮班通知给我发照片行不行'}, protocol=2)
            self.assertEqual(status, 503)
            self.assertLess(time.monotonic() - started, 0.5)
        finally:
            release.set()

    def test_review_cannot_return_a_fact_deleted_while_reviewing(self):
        self.save([{'key': 'shift-alert', 'category': 'preference', 'title': '值班提醒',
                    'content': '我的值班提醒只发文字，不发图片。'}])
        started, release = threading.Event(), threading.Event()
        def review(payload, *, deadline, request):
            started.set()
            release.wait(2)
            return {'selected': [payload['groups'][0]['candidates'][0]['id']]}
        self.gateway.recall_reviewer = review
        results = []
        reader = threading.Thread(target=lambda: results.append(self.request('recall', {'query': '轮班通知给我发照片行不行'}, protocol=2)))
        reader.start()
        self.assertTrue(started.wait(1))
        try:
            state = self.request('state')[1]['result']
            self.assertEqual(self.request('clear', {'expectedRevision': state['revision'], 'bankGeneration': state['bankGeneration'], 'confirmation': '清空', 'operationId': 'clear-during-review'})[0], 200)
        finally:
            release.set()
            reader.join()
        self.assertEqual(results[0][0], 409)
        self.assertEqual(self.request('list')[1]['result']['items'], [])

    def test_review_receives_the_safe_http_request_with_the_shared_deadline(self):
        self.save([{'key': 'shift-alert', 'category': 'preference', 'title': '值班提醒',
                    'content': '我的值班提醒只发文字，不发图片。'}])
        class ReviewUpstream(test_recall.RecallUpstream):
            def do_POST(handler):
                if handler.path == '/review':
                    import json
                    value = json.loads(handler.rfile.read(int(handler.headers['Content-Length'])))
                    return handler.reply(200, {'selected': [value['groups'][0]['candidates'][0]['id']]})
                super().do_POST()
        self.upstream.RequestHandlerClass = ReviewUpstream
        def review(payload, *, deadline, request):
            self.assertGreater(deadline, time.monotonic())
            return request('http://127.0.0.1:' + str(self.upstream.server_port) + '/review',
                           {'Content-Type': 'application/json'}, body=payload)
        self.gateway.recall_reviewer = review
        self.assertEqual([item['content'] for item in self.recall('轮班通知给我发照片行不行')['memories']],
                         ['我的值班提醒只发文字，不发图片。'])

    def test_current_documents_keep_their_original_backend_rank(self):
        self.save([{'key': 'stock-count', 'category': 'habit', 'title': '库位盘点',
                    'content': '我库位盘点时先核对货架编号。'}])
        identifier = test_recall.GenerationUpstream.writes[0]['items'][0]['document_id']
        test_recall.RecallUpstream.hits = [{'document_id': 'foreign-or-old-document'}, {'document_id': identifier}]
        events = []
        self.gateway.recall_diagnostics = events.append
        self.assertEqual([item['content'] for item in self.recall('我库位盘点先核对什么')['memories']],
                         ['我库位盘点时先核对货架编号。'])
        self.assertEqual([event['rank'] for event in events if event['selected']], [2])
