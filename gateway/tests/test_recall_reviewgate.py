import json

import personal_memory
import test_recall


class ReviewGateHTTPTests(test_recall.RecallHTTPFixture):
    def test_one_location_can_be_chosen_or_rejected_alongside_multiple_facts(self):
        location = {'id': 'g1', 'query': '我的平时驻点在哪儿', 'candidates': [
            {'id': 'g1c0', 'title': '夜市采声路线', 'content': '我每周六晚上到槐巷夜市录叫卖声。'},
            {'id': 'g1c1', 'title': '采声员登记卡', 'content': '我的驻点是苇桥工作间。'},
        ]}
        routes = {'id': 'g2', 'query': '我的两条采声路线在哪儿？', 'candidates': [
            {'id': 'g2c0', 'title': '渡口采声路线', 'content': '清晨我到柳渡码头录汽笛。'},
            {'id': 'g2c1', 'title': '夜市采声路线', 'content': '我每周六晚上到槐巷夜市录叫卖声。'},
        ]}
        requests = []

        def respond(url, headers, body):
            requests.append(body)
            return {'answers': {key: {'type': 'choice', 'choice': value}
                                for key, value in [('g1', choice), ('g2c0', 'USE'), ('g2c1', 'USE')]}}

        review = personal_memory.hindsight_reviewer('review-only')
        for choice, expected in [('g1c1', {'selected': ['g1c1', 'g2c0', 'g2c1']}),
                                 ('SKIP', {'selected': ['g2c0', 'g2c1']}), ('g2c0', None), ('USE', None)]:
            with self.subTest(choice=choice):
                requests.clear()
                result = review({'groups': [location, routes]}, request=respond, deadline=None)
                body, = requests
                self.assertEqual(set(body['questions']), {'g1', 'g2c0', 'g2c1'})
                choices = body['questions']['g1']['criteria']
                self.assertEqual(set(choices), {'g1c0', 'g1c1', 'SKIP'})
                self.assertIn('苇桥工作间', choices['g1c1'])
                self.assertEqual(result, expected)

    def test_hindsight_reviews_only_the_unresolved_part_and_fails_closed(self):
        self.save([
            {'key': 'route', 'category': 'habit', 'title': '渡口采声路线',
             'content': '每周二清晨五点四十我到柳渡码头录第一班船的汽笛。'},
            {'key': 'archive', 'category': 'background', 'title': '旧磁带修复分工',
             'content': '旧磁带修复中我负责标注掉音位置。'},
        ])
        query = '清晨我出门那趟录的是什么声音，旧磁带里我标的是哪种问题？'
        requests = []
        upstream = self.gateway.upstream

        def respond(url, headers, **kwargs):
            if url.startswith('http://127.0.0.1:'):
                return upstream(url, headers, **kwargs)
            requests.append((url, headers, kwargs))
            return {'answers': answers}

        self.gateway.upstream = respond
        events = []
        self.gateway.recall_diagnostics = events.append
        self.gateway.recall_reviewer = personal_memory.hindsight_reviewer(None)
        self.assertEqual([item['title'] for item in self.recall(query)['memories']], ['旧磁带修复分工'])
        self.assertEqual([event['reason'] for event in events if event['branch'] == 'coverage'], ['review_disabled'])
        self.assertFalse(requests)
        self.gateway.recall_reviewer = personal_memory.hindsight_reviewer('review-only')
        for answers, reason in [
            ({'g0c0': {'type': 'choice', 'choice': 'USE'}}, 'review_accepted'),
            ({'g0c0': {'type': 'choice', 'choice': 'SKIP'}}, 'review_rejected'),
            ({'g0c0': {'type': 'choice', 'choice': 'unknown'}}, 'review_unavailable'),
            ({'g0c0': {'type': 'choice', 'choice': 'USE'}, 'extra': {}}, 'review_unavailable'),
            ({}, 'review_unavailable'),
        ]:
            with self.subTest(answers=answers):
                complete = reason == 'review_accepted'
                requests.clear()
                events.clear()
                result = self.recall(query)
                (url, headers, request), = requests
                self.assertEqual(url, 'https://inference.hindsight.ai/v1/systemone')
                self.assertEqual(headers['Authorization'], 'Bearer review-only')
                self.assertLessEqual(request['timeout'], self.gateway.timeout)
                body = request['body']
                self.assertEqual(body['model'], 'hs-decide-1-flash')
                self.assertEqual(set(body['questions']), {'g0c0'})
                self.assertEqual(json.loads(body['state']), {'g0c0': {
                    'query': '清晨我出门那趟录的是什么声音', 'title': '渡口采声路线',
                    'content': '每周二清晨五点四十我到柳渡码头录第一班船的汽笛。'}})
                self.assertEqual([item['title'] for item in result['memories']],
                                 ['渡口采声路线', '旧磁带修复分工'] if complete else ['旧磁带修复分工'])
                self.assertEqual(result['partial'], not complete)
                self.assertEqual([event['reason'] for event in events if event['branch'] == 'review'], [reason])

    def test_repeated_subquestions_share_retrieval_only_within_the_current_request(self):
        self.save([{'key': 'handover-order', 'category': 'habit', 'title': '交班顺序',
                    'content': '我交班顺序先核对库位。'}])
        query = '我交班顺序先核对什么？我交班顺序先核对什么？'
        for expected_count in [1, 2]:
            self.assertEqual([item['content'] for item in self.recall(query)['memories']],
                             ['我交班顺序先核对库位。'])
            self.assertEqual(len(test_recall.RecallUpstream.queries), expected_count)

    def test_phase_metrics_distinguish_skip_directory_empty_and_native_recall(self):
        self.save([{'key': 'handover-order', 'category': 'habit', 'title': '交班顺序',
                    'content': '我交班顺序先核对库位。'}])
        events = []
        self.gateway.recall_metrics = events.append
        self.recall('不要使用个人记忆。', recall_status=True)
        self.recall('我的工作习惯有哪些？')
        self.recall('我的表达偏好有哪些？')
        test_recall.RecallUpstream.hits = []
        self.recall('我交班顺序先核对什么？')
        self.assertEqual([(event['stage'], event['outcome'], event['count']) for event in events],
                         [('request', 'skipped', 0), ('directory', 'completed', 1),
                          ('directory', 'empty', 0), ('native_recall', 'empty', 0),
                          ('native_recall', 'empty', 0)])
        for event in events:
            self.assertEqual(set(event), {'stage', 'outcome', 'count', 'elapsedMs'})
            self.assertGreaterEqual(event['elapsedMs'], 0)
        self.assertNotIn('交班', str(events))
        self.assertNotIn('backend-secret', str(events))

    def test_metrics_callback_failure_does_not_change_the_http_result(self):
        self.save([{'key': 'handover-order', 'category': 'habit', 'title': '交班顺序',
                    'content': '我交班顺序先核对库位。'}])
        def unavailable(event):
            raise RuntimeError('synthetic-observer-unavailable')
        self.gateway.recall_metrics = unavailable
        self.assertEqual([item['content'] for item in self.recall('我的工作习惯有哪些？')['memories']],
                         ['我交班顺序先核对库位。'])

    def test_http_review_denials_and_rate_limits_do_not_admit_unconfirmed_facts(self):
        self.save([{'key': 'shift-alert', 'category': 'preference', 'title': '值班提醒',
                    'content': '我的值班提醒只发文字，不发图片。'}])
        class ReviewUpstream(test_recall.RecallUpstream):
            review_status = 403
            def do_POST(handler):
                if handler.path == '/review':
                    handler.rfile.read(int(handler.headers['Content-Length']))
                    return handler.reply(handler.review_status, {'error': 'sensitive-review-error'})
                super().do_POST()
        self.upstream.RequestHandlerClass = ReviewUpstream
        def review(payload, *, deadline, request):
            return request('http://127.0.0.1:' + str(self.upstream.server_port) + '/review',
                           {'Content-Type': 'application/json'}, body=payload)
        self.gateway.recall_reviewer = review
        events = []
        self.gateway.recall_metrics = events.append
        for status in [403, 429]:
            with self.subTest(status=status):
                ReviewUpstream.review_status = status
                events.clear()
                status, result = self.request('recall', {'query': '轮班通知给我发照片行不行'}, protocol=2)
                self.assertEqual(status, 503)
                self.assertEqual(result['errorCode'], 'MEMORY_BACKEND_UNAVAILABLE')
                self.assertEqual([(event['outcome'], event['count']) for event in events if event['stage'] == 'review'],
                                 [('unavailable', 0)])
                self.assertNotIn('sensitive-review-error', str(result) + str(events))

    def test_each_disputed_question_has_opaque_candidates_in_one_bounded_review(self):
        self.save([
            {'key': 'alert', 'category': 'preference', 'title': '值班提醒', 'content': '我的值班提醒只发文字，不发图片。'},
            {'key': 'damage', 'category': 'habit', 'title': '破损处理', 'content': '我发现破损时先拍照片。'},
            {'key': 'shift-start', 'category': 'habit', 'title': '值岗惯例', 'content': '我到岗后先确认待处理异常单。'},
        ])
        identifiers = [item['items'][0]['document_id'] for item in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = {
            '轮班通知给我发照片行不行': [{'document_id': identifier} for identifier in identifiers],
            '我上班先做什么': [{'document_id': identifier} for identifier in reversed(identifiers)],
        }
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': []}
        self.gateway.recall_reviewer = review
        self.assertEqual(self.recall('轮班通知给我发照片行不行？我上班先做什么？')['memories'], [])
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(calls[0]['groups']), 2)
        self.assertTrue(all(len(group['candidates']) >= 2 for group in calls[0]['groups']))
        self.assertLessEqual(sum(len(group['candidates']) for group in calls[0]['groups']), 6)
        self.assertTrue(all(set(group) == {'id', 'query', 'candidates'} for group in calls[0]['groups']))
        self.assertTrue(all(set(candidate) == {'id', 'title', 'content'} for group in calls[0]['groups'] for candidate in group['candidates']))
        self.assertTrue(all(identifier not in json.dumps(calls) for identifier in identifiers))

    def test_identity_supplement_has_its_own_safe_timed_stage(self):
        self.save([
            {'key': 'career-profile', 'category': 'background', 'title': '职业情况', 'content': '我担任质量工程师。'},
            {'key': 'meeting-routine', 'category': 'habit', 'title': '会前准备', 'content': '我开会前先核对待办事项。'},
        ])
        role_id, routine_id = [item['items'][0]['document_id'] for item in test_recall.GenerationUpstream.writes]
        query = '我现在负责什么工作？'
        test_recall.RecallUpstream.hits = {query: [{'document_id': routine_id}],
                                         '我的岗位、职务和工作职责是什么？': [{'document_id': role_id}]}
        events = []
        self.gateway.recall_metrics = events.append
        self.assertEqual([item['content'] for item in self.recall(query)['memories']], ['我担任质量工程师。'])
        self.assertEqual([(event['stage'], event['outcome'], event['count']) for event in events],
                         [('native_recall', 'completed', 1), ('identity_recheck', 'completed', 1)])
        self.assertTrue(all(event['elapsedMs'] >= 0 for event in events))
        self.assertTrue(all(identifier not in str(events) for identifier in [role_id, routine_id]))
