import threading
import time
import test_recall


class SelectionHTTPTests(test_recall.RecallHTTPFixture):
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
