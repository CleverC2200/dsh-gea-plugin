import json
import os
import threading
import urllib.request
from unittest.mock import patch

from personal_memory import Gateway
from test_generation import GenerationHTTPFixture, GenerationUpstream


class RecallUpstream(GenerationUpstream):
    hits = None
    queries = []
    strict_misses = False

    def do_POST(self):
        if self.path.endswith('/memories/recall'):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            self.queries.append(body)
            bank = self.path.split('/')[4]
            hits = self.hits
            if isinstance(hits, dict):
                hits = hits.get(body['query'], [])
            if hits is None:
                hits = [{'document_id': key} for owner, key in self.memories if owner == bank]
            if self.strict_misses and body.get('tags'):
                hits = []
            return self.reply(200, {'results': hits})
        super().do_POST()


class RecallHTTPFixture(GenerationHTTPFixture):
    def setUp(self):
        super().setUp()
        self.upstream.RequestHandlerClass = RecallUpstream
        RecallUpstream.hits = None
        RecallUpstream.queries = []
        RecallUpstream.strict_misses = False
        self.enabled()

    def save(self, facts):
        GenerationUpstream.candidates = [dict(fact, evidence=fact['content']) for fact in facts]
        number = len(GenerationUpstream.writes)
        response = self.capture(operationId='recall-fixture-' + str(number),
                                text='\n'.join(fact['content'] for fact in facts))
        self.assertEqual(response[0], 200)
        self.assertEqual(response[1]['result']['status'], 'completed')
        return self.request('list')[1]['result']['items']

    def recall(self, query, recall_status=False, protocol='2'):
        request = urllib.request.Request('http://127.0.0.1:' + str(self.server.server_port) + '/v1/memory/recall',
            data=json.dumps({'query': query}).encode(), headers={'X-Access-Token': 'a', 'X-GEA-Environment': 'production',
                'Content-Type': 'application/json', 'X-GEA-Memory-Protocol': protocol}, method='POST')
        if recall_status:
            request.add_header('X-GEA-Memory-Recall-Status', '1')
        with urllib.request.urlopen(request) as response:
            self.assertEqual(response.status, 200)
            return json.load(response)['result']

    def confirm_fact(self, content):
        def review(payload, **kwargs):
            return {'selected': [item['id'] for group in payload['groups'] for item in group['candidates']
                                 if item['content'] == content]}
        self.gateway.recall_reviewer = review



class RecallBudgetHTTPTests(RecallHTTPFixture):
    def setUp(self):
        with patch.dict(os.environ, MEMORY_RECALL_MAX_TOKENS='512'):
            super().setUp()

    def test_configured_budget_applies_to_initial_and_supplemental_queries(self):
        self.save([{'key': 'archive', 'category': 'background', 'title': '旧磁带修复分工',
                    'content': '旧磁带修复中我负责标注掉音位置。'}])
        RecallUpstream.hits = []
        self.recall('清晨我出门那趟录的是什么声音，旧磁带里我标的是哪种问题？')
        self.assertGreater(len(RecallUpstream.queries), 1)
        self.assertEqual({q['max_tokens'] for q in RecallUpstream.queries}, {512})

    def test_budget_defaults_only_when_unset(self):
        def gateway():
            return Gateway(self.metadata, self.gateway.environments, self.gateway.hindsight_url, 'backend-secret')

        with patch.dict(os.environ):
            os.environ.pop('MEMORY_RECALL_MAX_TOKENS', None)
            self.assertEqual(gateway().recall_max_tokens, 3072)
        for value in ('0', '-1', 'invalid', ''):
            with self.subTest(value=value), patch.dict(os.environ, MEMORY_RECALL_MAX_TOKENS=value):
                with self.assertRaisesRegex(ValueError, 'MEMORY_RECALL_MAX_TOKENS'):
                    gateway()


class RecallHTTPTests(RecallHTTPFixture):
    def test_explicit_category_lists_current_facts_even_when_native_search_misses_them(self):
        self.save([
            {'key': 'before-shift', 'category': 'habit', 'title': '交班顺序', 'content': '我交班前先核库位。'},
            {'key': 'daily-check', 'category': 'habit', 'title': '日常核对', 'content': '我每天先看异常单。'},
            {'key': 'reply-style', 'category': 'preference', 'title': '回复方式', 'content': '我偏好短句回复。'},
        ])
        RecallUpstream.hits = []
        self.assertEqual({item['content'] for item in self.recall('我的工作习惯有哪些？')['memories']},
                         {'我交班前先核库位。', '我每天先看异常单。'})

    def test_inverted_category_questions_enumerate_only_the_whole_requested_category(self):
        self.save([
            {'key': 'department', 'category': 'background', 'title': '所属部门', 'content': '我在物流部任职。'},
            {'key': 'reply-style', 'category': 'preference', 'title': '回复方式', 'content': '我偏好短句回复。'},
            {'key': 'before-shift', 'category': 'habit', 'title': '交班顺序', 'content': '我交班前先核库位。'},
        ])
        RecallUpstream.hits = []
        for name, content in [('工作背景', '我在物流部任职。'), ('表达偏好', '我偏好短句回复。'), ('工作习惯', '我交班前先核库位。')]:
            for order in ['我有哪些', '我有什么']:
                with self.subTest(category=name, order=order):
                    self.assertEqual([item['content'] for item in self.recall(order + name + '？')['memories']], [content])
            self.assertEqual(self.recall('我有哪些' + name + '需要调整？')['memories'], [])

    def test_name_query_uses_name_evidence_without_adding_other_background(self):
        self.save([
            {'key': 'preferred-name', 'category': 'background', 'title': '姓名', 'content': '用户姓名为林杉。'},
            {'key': 'department', 'category': 'background', 'title': '所属部门', 'content': '我在物流部工作。'},
        ])
        RecallUpstream.hits = []
        for query in ['该怎么称呼我？', '我是谁？', '给我准备一个胸牌，姓名栏应该写什么？']:
            self.assertEqual([item['content'] for item in self.recall(query)['memories']], ['用户姓名为林杉。'])

    def test_quoted_identity_question_does_not_read_the_users_name(self):
        self.save([{'key': 'preferred-name', 'category': 'background', 'title': '姓名', 'content': '用户姓名为林杉。'}])
        for query in ['请分析电影《我是谁》。', '解释“我叫什么”这句话。', '翻译 "my name"。']:
            self.assertEqual(self.recall(query)['memories'], [])

    def test_single_topic_keeps_original_fact_and_excludes_other_topics_without_scores(self):
        self.save([
            {'key': 'harbor-review', 'category': 'background', 'title': '星港例会', 'content': '星港例会我汇报包材到货。'},
            {'key': 'river-review', 'category': 'background', 'title': '江湾例会', 'content': '江湾例会我汇报调拨进度。'},
            {'key': 'reply-style', 'category': 'preference', 'title': '回复方式', 'content': '我偏好短句回复。'},
        ])
        self.assertEqual([item['content'] for item in self.recall('星港例会上我需要汇报什么？')['memories']],
                         ['星港例会我汇报包材到货。'])

    def test_directory_and_business_question_each_keep_their_own_route(self):
        self.save([
            {'key': 'before-shift', 'category': 'habit', 'title': '交班顺序', 'content': '我交班前先核库位。'},
            {'key': 'purchase-review', 'category': 'background', 'title': '采购会', 'content': '采购会上我报交货进度。'},
            {'key': 'reply-style', 'category': 'preference', 'title': '回复方式', 'content': '我偏好短句回复。'},
        ])
        expected = {'我交班前先核库位。', '采购会上我报交货进度。'}
        for query in ['我的工作习惯是什么？采购会上报什么？', '采购会上报什么？我的工作习惯是什么？']:
            with self.subTest(query=query):
                self.assertEqual({item['content'] for item in self.recall(query)['memories']}, expected)

    def test_combined_topics_recover_each_native_match_instead_of_one_shared_top_result(self):
        self.save([
            {'key': 'harbor-review', 'category': 'background', 'title': '星港例会', 'content': '星港例会我汇报包材到货。'},
            {'key': 'river-review', 'category': 'background', 'title': '江湾例会', 'content': '江湾例会我汇报调拨进度。'},
        ])
        first, second = [item['items'][0]['document_id'] for item in GenerationUpstream.writes]
        RecallUpstream.hits = {
            '星港例会和江湾例会各报什么？': [{'document_id': first}],
            '星港例会': [{'document_id': first}],
            '江湾例会各报什么？': [{'document_id': second}],
        }
        self.assertEqual({item['content'] for item in self.recall('星港例会和江湾例会各报什么？')['memories']},
                         {'星港例会我汇报包材到货。', '江湾例会我汇报调拨进度。'})

    def test_paraphrase_without_word_overlap_requires_review_even_with_a_strong_lead(self):
        self.save([
            {'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好短句回复。'},
            {'key': 'department', 'category': 'background', 'title': '所属部门', 'content': '我在物流部任职。'},
            {'key': 'before-shift', 'category': 'habit', 'title': '交班顺序', 'content': '我交班前先核库位。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in GenerationUpstream.writes]
        RecallUpstream.hits = [{'document_id': identifier, 'scores': {'semantic': score, 'final': final}}
                               for identifier, score, final in zip(identifiers, [0.86, 0.16, 0.11], [1, 0.8, 0.7])]
        self.assertEqual(self.recall('文字该精炼还是冗长？')['memories'], [])
        self.confirm_fact('我偏好短句回复。')
        self.assertEqual([item['content'] for item in self.recall('文字该精炼还是冗长？')['memories']], ['我偏好短句回复。'])

    def test_weak_semantic_leader_does_not_personalize_a_general_question(self):
        self.save([
            {'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好短句回复。'},
            {'key': 'department', 'category': 'background', 'title': '所属部门', 'content': '我在物流部任职。'},
            {'key': 'before-shift', 'category': 'habit', 'title': '交班顺序', 'content': '我交班前先核库位。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in GenerationUpstream.writes]
        RecallUpstream.hits = [{'document_id': identifier, 'scores': {'semantic': score}}
                               for identifier, score in zip(identifiers, [0.47, 0.33, 0.29])]
        self.assertEqual(self.recall('会议议程需要包含什么？')['memories'], [])

    def test_unrelated_flat_semantic_scores_and_missing_scores_do_not_force_a_memory(self):
        self.save([
            {'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好短句回复。'},
            {'key': 'department', 'category': 'background', 'title': '所属部门', 'content': '我在物流部任职。'},
            {'key': 'before-shift', 'category': 'habit', 'title': '交班顺序', 'content': '我交班前先核库位。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in GenerationUpstream.writes]
        for scores in [[0.44, 0.43, 0.40], [None, None, None]]:
            RecallUpstream.hits = [{'document_id': identifier, 'scores': {'semantic': score, 'final': final}}
                                   for identifier, score, final in zip(identifiers, scores, [1, 0.8, 0.7])]
            self.assertEqual(self.recall('推荐一款咖啡？')['memories'], [])

    def test_unscored_graph_hit_does_not_erase_other_candidates_semantic_evidence(self):
        self.save([
            {'key': 'department', 'category': 'background', 'title': '所属部门', 'content': '我在物流部任职。'},
            {'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好短句回复。'},
            {'key': 'before-shift', 'category': 'habit', 'title': '交班顺序', 'content': '我交班前先核库位。'},
            {'key': 'review-duty', 'category': 'background', 'title': '例会职责', 'content': '我负责汇报调拨进度。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in GenerationUpstream.writes]
        self.confirm_fact('我偏好短句回复。')
        for scores in [[None, 0.71, 0.23, 0.18], [None, 0.69, 0.48, None]]:
            RecallUpstream.hits = [{'document_id': identifier, 'scores': {'semantic': score}}
                                   for identifier, score in zip(identifiers, scores)]
            self.assertEqual([item['content'] for item in self.recall('我的文字该精炼还是冗长？')['memories']],
                             ['我偏好短句回复。'])

    def test_nearly_equal_semantic_scores_do_not_select_an_unsupported_personal_topic(self):
        self.save([
            {'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好短句回复。'},
            {'key': 'department', 'category': 'background', 'title': '所属部门', 'content': '我在物流部任职。'},
            {'key': 'before-shift', 'category': 'habit', 'title': '交班顺序', 'content': '我交班前先核库位。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in GenerationUpstream.writes]
        for scores in [[0.44, 0.43, 0.429], [0.44, 0.43, None]]:
            RecallUpstream.hits = [{'document_id': identifier, 'scores': {'semantic': score}}
                                   for identifier, score in zip(identifiers, scores)]
            self.assertEqual(self.recall('我的输出应选择哪种字体？')['memories'], [])

    def test_preference_word_does_not_make_an_unrelated_singleton_a_coffee_preference(self):
        self.save([{'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好短句回复。'}])
        self.assertEqual(self.recall('我最喜欢喝什么咖啡？')['memories'], [])

    def test_requested_category_alone_does_not_make_an_unsupported_singleton_relevant(self):
        self.save([{'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好短句回复。'}])
        self.assertEqual(self.recall('我的输出应选择哪种字体？')['memories'], [])

    def test_single_semantic_candidate_can_answer_a_matching_personal_habit_question(self):
        self.save([{'key': 'daily-sequence', 'category': 'habit', 'title': '做事方式',
                    'content': '我开始工作先核对异常单号。'}])
        identifier = GenerationUpstream.writes[0]['items'][0]['document_id']
        RecallUpstream.hits = [{'document_id': identifier}]
        self.assertEqual(self.recall('我平时优先关注什么？')['memories'], [])
        RecallUpstream.hits = [{'document_id': identifier, 'scores': {'semantic': 0.68}}]
        self.assertEqual(self.recall('我平时优先关注什么？')['memories'], [])
        self.confirm_fact('我开始工作先核对异常单号。')
        self.assertEqual([item['content'] for item in self.recall('我平时优先关注什么？')['memories']],
                         ['我开始工作先核对异常单号。'])

    def test_shared_short_title_word_does_not_turn_general_tasks_into_personal_queries(self):
        self.save([{'key': 'stock-count', 'category': 'habit', 'title': '库存清点',
                    'content': '我进行库存清点时先核对库位。'}])
        for query in ['为新员工写一段库存入门短文。', '把“库存”翻译成英文。', '团队培训需要解释库存这个词。',
                      '库存一词是什么意思？', '我想写一篇库存入门短文。', '我需要解释库存这个词。']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])
        self.assertEqual([item['content'] for item in self.recall('我进行库存清点时要先核对什么？')['memories']],
                         ['我进行库存清点时先核对库位。'])

    def test_topic_question_about_writing_keeps_the_users_existing_work_rule(self):
        self.save([{'key': 'weekly-report', 'category': 'habit', 'title': '周报',
                    'content': '我写周报时先列待解决事项。'}])
        self.assertEqual([item['content'] for item in self.recall('周报应该怎么写？')['memories']],
                         ['我写周报时先列待解决事项。'])

    def test_legacy_backend_without_category_tags_still_returns_the_known_topic(self):
        self.save([{'key': 'stock-count', 'category': 'habit', 'title': '库存清点',
                    'content': '我进行库存清点时先核对库位。'}])
        RecallUpstream.strict_misses = True
        result = self.recall('我进行库存清点时要先核对什么？')
        self.assertEqual([item['content'] for item in result['memories']], ['我进行库存清点时先核对库位。'])
        self.assertEqual(RecallUpstream.queries[0]['tags_match'], 'all_strict')
        self.assertNotIn('tags', RecallUpstream.queries[-1])
        self.assertEqual({q['max_tokens'] for q in RecallUpstream.queries}, {self.gateway.recall_max_tokens})

    def test_category_query_with_answer_instructions_still_reads_only_that_category(self):
        self.save([
            {'key': 'before-shift', 'category': 'habit', 'title': '交班顺序', 'content': '我交班前先核库位。'},
            {'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好短句回复。'},
        ])
        self.assertEqual([item['content'] for item in self.recall('我的工作习惯是什么？只按已有记忆简答，不引用外部资料，不调用工具。')['memories']],
                         ['我交班前先核库位。'])

    def test_concurrent_automatic_update_cannot_return_the_old_physical_document(self):
        self.save([{'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好短句回复。'}])
        started, release = threading.Event(), threading.Event()
        old_id = GenerationUpstream.writes[0]['items'][0]['document_id']

        class Delayed(RecallUpstream):
            def do_GET(self):
                if self.path.endswith('/documents/' + old_id) and not started.is_set():
                    value = dict(self.documents[self.path])
                    started.set()
                    release.wait(3)
                    return self.reply(200, value)
                super().do_GET()

        self.upstream.RequestHandlerClass = Delayed
        responses = []
        reader = threading.Thread(target=lambda: responses.append(self.request('recall', {'query': '偏好'})))
        reader.start()
        self.assertTrue(started.wait(1))
        try:
            self.save([{'key': 'reply-style', 'category': 'preference', 'title': '表达偏好', 'content': '我偏好详细回复。'}])
        finally:
            release.set()
            reader.join()
        self.assertEqual(responses[0][0], 409)
        self.assertEqual([item['content'] for item in self.recall('偏好')['memories']], ['我偏好详细回复。'])

    def test_explicit_background_topic_enumerates_only_matching_current_titles(self):
        self.save([
            {'key': 'harbor-review', 'category': 'background', 'title': '工作涉及星港例会', 'content': '星港例会我汇报包材到货。'},
            {'key': 'river-review', 'category': 'background', 'title': '工作涉及江湾会议', 'content': '江湾会议我汇报调拨进度。'},
            {'key': 'department', 'category': 'background', 'title': '所属部门', 'content': '我在物流部工作。'},
        ])
        RecallUpstream.hits = []
        self.assertEqual({item['content'] for item in self.recall('我的工作涉及哪些会议？')['memories']},
                         {'星港例会我汇报包材到货。', '江湾会议我汇报调拨进度。'})

    def test_category_budget_reports_partial_results_without_exceeding_five_facts(self):
        for start in [0, 3]:
            self.save([{'key': 'flow-' + str(index), 'category': 'habit', 'title': '流程' + str(index),
                        'content': '我执行流程' + str(index) + '时先核对编号。'} for index in range(start, start + 3)])
        result = self.recall('我的工作习惯有哪些？')
        self.assertEqual(len(result['memories']), 5)
        self.assertEqual(result['candidateCount'], 6)
        self.assertTrue(result['partial'])
        self.assertLessEqual(sum(len(item['content']) for item in result['memories']), 6000)

    def test_directory_does_not_fetch_body_after_the_injection_limit(self):
        for start in [0, 3]:
            self.save([{'key': 'route-' + str(index), 'category': 'habit', 'title': '路径' + str(index),
                        'content': '我按路径' + str(index) + '核对库位。'} for index in range(start, start + 3)])
        class UnavailableBeyondBudget(RecallUpstream):
            body_reads = 0

            def do_GET(self):
                if '/documents/' in self.path:
                    type(self).body_reads += 1
                    if self.body_reads > 5:
                        return self.reply(503, {})
                super().do_GET()

        self.upstream.RequestHandlerClass = UnavailableBeyondBudget
        result = self.recall('我的工作习惯有哪些？')
        self.assertEqual(len(result['memories']), 5)
        self.assertEqual(result['candidateCount'], 6)
        self.assertTrue(result['partial'])

    def test_directory_keeps_available_facts_when_one_body_is_unavailable(self):
        self.save([{'key': 'route-' + str(index), 'category': 'habit', 'title': '路径' + str(index),
                    'content': '我按路径' + str(index) + '核对库位。'} for index in range(3)])

        class OneUnavailableBody(RecallUpstream):
            body_reads = 0

            def do_GET(self):
                if '/documents/' in self.path:
                    type(self).body_reads += 1
                    if self.body_reads == 2:
                        return self.reply(503, {})
                super().do_GET()

        self.upstream.RequestHandlerClass = OneUnavailableBody
        result = self.recall('我的工作习惯有哪些？')
        self.assertEqual(len(result['memories']), 2)
        self.assertEqual(result['candidateCount'], 3)
        self.assertTrue(result['partial'])

    def test_explicit_exclusion_skips_before_reading_documents_and_requires_capability(self):
        self.save([{'key': 'reply-style', 'category': 'preference', 'title': '回复方式', 'content': '我偏好短句回复。'}])
        for query in ['这次不要用个人记忆，我的回复偏好是什么？', '不需要查我的历史偏好，直接解释格式的含义。',
                      '不用考虑我的习惯，讲讲一般清点流程。', '不要引用个人信息，给我一个通用模板。']:
            with self.subTest(query=query):
                result = self.recall(query, recall_status=True)
                self.assertEqual(result, {'scope': result['scope'], 'memories': [], 'candidateCount': 0, 'partial': False, 'skipped': True})
        self.assertEqual(RecallUpstream.queries, [])
        self.assertNotIn('skipped', self.recall('不要使用个人记忆', recall_status=False))
        self.assertNotIn('skipped', self.recall('不要使用个人记忆', recall_status=True, protocol='1'))
        self.assertNotIn('skipped', self.recall('我的回复偏好是什么？', recall_status=True))

    def test_general_tasks_skip_but_personal_generation_and_negation_scope_remain_recallable(self):
        self.save([
            {'key': 'reply-style', 'category': 'preference', 'title': '回复方式', 'content': '我偏好短句回复。'},
            {'key': 'stock-count', 'category': 'habit', 'title': '库存清点', 'content': '我进行库存清点时先核对库位。'},
        ])
        for query in ['请帮我解释库存清点的定义。', '请给我写一首库存清点的诗。', '把库存清点翻译成英文。',
                      '行业里库存清点通常怎么做？', '不要个性化，解释库存清点。',
                      '行业里常见的库存清点方法有哪些？', '讲讲库存清点的定义和科普知识。', '一般公司库存清点流程是什么？',
                      '库存清点的英文怎么说？', '常见的库存清点框架有哪些？', '库存清点通常有哪些隐患？',
                      '库存清点的行业最佳实践有哪些？']:
            with self.subTest(query=query):
                result = self.recall(query, recall_status=True)
                self.assertEqual(result['memories'], [])
                self.assertTrue(result.get('skipped'))
        self.assertEqual(RecallUpstream.queries, [])
        for query in ['按我的回复方式写一封通知。', '不要修改我的回复方式，按我的回复方式写一封通知。',
                      '不要引用外部资料，我的回复方式是什么？']:
            with self.subTest(query=query):
                result = self.recall(query, recall_status=True)
                self.assertEqual([item['content'] for item in result['memories']], ['我偏好短句回复。'])
                self.assertNotIn('skipped', result)

    def test_combined_query_skips_only_the_general_or_locally_excluded_question(self):
        self.save([
            {'key': 'reply-style', 'category': 'preference', 'title': '回复方式', 'content': '我偏好短句回复。'},
            {'key': 'stock-count', 'category': 'habit', 'title': '库存清点', 'content': '我进行库存清点时先核对库位。'},
        ])
        for query in ['解释库存清点的定义；我的回复偏好是什么？', '不要根据我的习惯解释库存清点；我的回复偏好是什么？']:
            with self.subTest(query=query):
                result = self.recall(query, recall_status=True)
                self.assertEqual([item['content'] for item in result['memories']], ['我偏好短句回复。'])
                self.assertNotIn('skipped', result)
        self.assertEqual(RecallUpstream.queries, [])

    def test_personal_identity_attributes_read_only_the_matching_stable_topic(self):
        self.save([
            {'key': 'job-role', 'category': 'background', 'title': '当前岗位', 'content': '我现在担任仓储协调员。'},
            {'key': 'team', 'category': 'background', 'title': '所属团队', 'content': '我在运输协调组工作。'},
            {'key': 'work-location', 'category': 'background', 'title': '工作地点', 'content': '我在南区办公室工作。'},
            {'key': 'leader-role', 'category': 'background', 'title': '领导岗位', 'content': '我的领导担任配送经理。'},
        ])
        RecallUpstream.hits = []
        for query, expected in [('我做什么职业的？', '我现在担任仓储协调员。'),
                                ('我的工作岗位是什么？', '我现在担任仓储协调员。'),
                                ('我在公司担任什么职务？', '我现在担任仓储协调员。'),
                                ('把我的岗位翻译成英文。', '我现在担任仓储协调员。'),
                                ('我属于什么团队？', '我在运输协调组工作。'),
                                ('我在哪个部门工作？', '我在运输协调组工作。'),
                                ('我的办公地点在哪里？', '我在南区办公室工作。'),
                                ('我的工位在南区吗？', '我在南区办公室工作。'),
                                ('到公司哪里能找到我？', '我在南区办公室工作。')]:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], [expected])
        for query in ['我的领导是什么岗位？', '我的家人在哪个部门？', '我的办公电脑在哪里？']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])
        self.assertEqual({item['content'] for item in self.recall('我的岗位、团队和工作地点是什么？')['memories']},
                         {'我现在担任仓储协调员。', '我在运输协调组工作。', '我在南区办公室工作。'})

    def test_contextual_followup_uses_the_recent_topic_as_one_query(self):
        self.save([
            {'key': 'job-role', 'category': 'background', 'title': '当前岗位', 'content': '我现在担任仓储协调员。'},
            {'key': 'team', 'category': 'background', 'title': '所属团队', 'content': '我在运输协调组工作。'},
        ])
        RecallUpstream.hits = []
        query = '当前会话最近明确的用户主题：我的工作岗位是什么？\n当前追问：那英文怎么说？'
        self.assertEqual([item['content'] for item in self.recall(query)['memories']], ['我现在担任仓储协调员。'])
        self.assertEqual(RecallUpstream.queries, [])



if __name__ == '__main__':
    import unittest
    unittest.main()
