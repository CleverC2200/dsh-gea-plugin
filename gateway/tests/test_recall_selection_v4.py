import test_recall


class SelectionV4HTTPTests(test_recall.RecallHTTPFixture):
    def test_global_denial_before_a_colon_applies_to_all_following_clauses(self):
        self.save([{'key': 'meeting', 'category': 'habit', 'title': '例会时间',
                    'content': '我参加的例会下午两点开始。'}])
        result = self.recall('只根据这句话回答，不调用记忆：虚构会议下午两点开，提前十分钟是几点？', recall_status=True)
        self.assertTrue(result.get('skipped'))
        self.assertEqual(result['memories'], [])
        self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_another_persons_same_topic_cannot_answer_a_personal_question(self):
        facts = [
            {'key': 'mine', 'category': 'habit', 'title': '巡检会',
             'content': '我在巡检会上报告停机数量。'},
            {'key': 'colleague', 'category': 'habit', 'title': '巡检会',
             'content': '同事在巡检会上报告维修费用。'},
        ]
        self.save(facts)
        self.assertEqual([item['content'] for item in self.recall('巡检会上我报告什么？')['memories']],
                         [facts[0]['content']])

    def test_local_denial_filters_metadata_before_document_reads(self):
        facts = [
            {'key': 'inspection', 'category': 'habit', 'title': '巡检会',
             'content': '巡检会上我汇报停机数量。'},
            {'key': 'wording', 'category': 'preference', 'title': '维修说明',
             'content': '维修说明我偏好短句。'},
        ]
        self.save(facts)
        forbidden = test_recall.GenerationUpstream.writes[0]['items'][0]['document_id']
        reads = []

        class TracedUpstream(test_recall.RecallUpstream):
            def do_GET(self):
                reads.append(self.path)
                super().do_GET()

        self.upstream.RequestHandlerClass = TracedUpstream
        result = self.recall('不要查巡检会，维修说明我偏好什么？')
        self.assertEqual([item['content'] for item in result['memories']], [facts[1]['content']])
        self.assertFalse(any(path.endswith('/documents/' + forbidden) for path in reads), reads)

    def test_current_and_historical_facts_keep_their_requested_period(self):
        facts = [
            {'key': 'previous', 'category': 'habit', 'title': '巡检会',
             'content': '我以前在巡检会上报告停机数量。'},
            {'key': 'current', 'category': 'habit', 'title': '巡检会',
             'content': '我现在在巡检会上报告维修费用。'},
        ]
        self.save(facts)
        for query, expected in [('巡检会上我现在报告什么？', facts[1]['content']),
                                ('巡检会上我以前报告什么？', facts[0]['content'])]:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], [expected])

    def test_a_negative_question_does_not_use_an_affirmative_only_fact(self):
        facts = [
            {'key': 'excluded', 'category': 'habit', 'title': '巡检会',
             'content': '我在巡检会上不报维修费用。'},
            {'key': 'included', 'category': 'habit', 'title': '巡检会',
             'content': '我在巡检会上报停机数量。'},
        ]
        self.save(facts)
        self.assertEqual([item['content'] for item in self.recall('巡检会上我不报什么？')['memories']],
                         [facts[0]['content']])

    def test_preparation_lead_time_is_not_a_previous_state(self):
        facts = [
            {'key': 'meeting', 'category': 'habit', 'title': '巡检会',
             'content': '巡检会前一天，我准备停机清单。'},
            {'key': 'training', 'category': 'habit', 'title': '培训会',
             'content': '培训会我提前一天检查投影。'},
        ]
        self.save(facts)
        for query, expected in [('巡检会前我准备什么？', facts[0]['content']),
                                ('培训会我何时检查投影？', facts[1]['content'])]:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], [expected])

    def test_disclaimed_self_ownership_does_not_adopt_a_colleagues_preference(self):
        self.save([{'key': 'other', 'category': 'preference', 'title': '维修说明',
                    'content': '同事偏好维修说明使用长句，这不是我的偏好。'}])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        self.assertEqual(self.recall('维修说明我偏好什么？')['memories'], [])

    def test_a_shared_topic_without_the_requested_attribute_is_supplemented(self):
        facts = [
            {'key': 'report', 'category': 'habit', 'title': '巡检会',
             'content': '我在巡检会上报告停机数量。'},
            {'key': 'schedule', 'category': 'habit', 'title': '例会安排',
             'content': '巡检会每天9点召开。'},
            {'key': 'wording', 'category': 'preference', 'title': '维修说明',
             'content': '维修说明我偏好短句。'},
        ]
        self.save(facts)
        ids = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        query = '巡检会几点开，维修说明我偏好什么？'
        test_recall.RecallUpstream.hits = {
            query: [{'document_id': identifier} for identifier in [ids[0], ids[2]]],
            '巡检会几点开': [{'document_id': ids[1]}],
        }
        self.assertEqual({item['content'] for item in self.recall(query)['memories']},
                         {facts[1]['content'], facts[2]['content']})
        self.assertEqual([row['query'] for row in test_recall.RecallUpstream.queries],
                         [query, '巡检会几点开'])

    def test_reliable_shared_evidence_does_not_repeat_topic_queries(self):
        facts = [
            {'key': 'report', 'category': 'habit', 'title': '例会',
             'content': '巡检会每天9点召开。'},
            {'key': 'unused', 'category': 'habit', 'title': '例会',
             'content': '调度会每天10点召开。'},
            {'key': 'wording', 'category': 'preference', 'title': '维修说明',
             'content': '维修说明我偏好短句。'},
        ]
        self.save(facts)
        query = '巡检会几点开，维修说明我偏好什么？'
        result = self.recall(query)
        self.assertEqual({item['content'] for item in result['memories']},
                         {facts[0]['content'], facts[2]['content']})
        self.assertEqual([row['query'] for row in test_recall.RecallUpstream.queries], [query])

    def test_a_standalone_time_prefix_belongs_to_its_adjacent_meeting_clause(self):
        facts = [
            {'key': 'schedule', 'category': 'habit', 'title': '巡检会',
             'content': '工作日上午九点半，我在巡检会上汇报停机数量。'},
            {'key': 'preparation', 'category': 'habit', 'title': '巡检会',
             'content': '上午八点检查设备，巡检会上我报告停机数量。'},
        ]
        self.save(facts)
        self.assertEqual([item['content'] for item in self.recall('巡检会上我几点汇报？')['memories']],
                         [facts[0]['content']])

    def test_same_object_multiple_attributes_keep_the_original_retrieval_context(self):
        facts = [
            {'key': 'transfer', 'category': 'background', 'title': '调运职责',
             'content': '用户在调运会上报告装载数量。'},
            {'key': 'format', 'category': 'preference', 'title': '呈现偏好',
             'content': '偏好用列表呈现，并保留结论和依据。'},
        ]
        self.save(facts)
        ids = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        first = '照我以往的要求，跨站运输开什么会、会上报什么？'
        second = '我平常希望你怎么排版，哪些内容必须保留？'
        test_recall.RecallUpstream.hits = {
            first: [{'document_id': ids[0], 'scores': {'semantic': 0.8}},
                    {'document_id': ids[1], 'scores': {'semantic': 0.2}}],
            second: [{'document_id': ids[1], 'scores': {'semantic': 0.8}},
                     {'document_id': ids[0], 'scores': {'semantic': 0.2}}],
        }
        for query, expected in [(first, facts[0]['content']), (second, facts[1]['content'])]:
            with self.subTest(query=query):
                self.confirm_fact(expected)
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], [expected])
                self.assertEqual(test_recall.RecallUpstream.queries[-1]['query'], query)

    def test_short_named_topic_in_a_descriptive_title_keeps_its_body_evidence(self):
        facts = [
            {'key': 'morning', 'category': 'habit', 'title': '交班关注异常',
             'content': '在交班时主要讲未完成事项。'},
            {'key': 'dispatch', 'category': 'background', 'title': '调运会',
             'content': '我在调运会上报告装载数量。'},
        ]
        self.save(facts)
        query = '交班、调运会，我各自要讲什么？'
        ids = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = {query: [{'document_id': identifier} for identifier in ids]}
        self.assertEqual({item['content'] for item in self.recall(query)['memories']},
                         {fact['content'] for fact in facts})

    def test_all_clauses_keep_location_permission_and_owner_questions(self):
        facts = [
            {'key': 'check', 'category': 'habit', 'title': '查验', 'content': '我查验运单原件。'},
            {'key': 'notice', 'category': 'preference', 'title': '维修说明', 'content': '维修说明我不用表情。'},
            {'key': 'placement', 'category': 'preference', 'title': '检修通知', 'content': '检修通知我把风险放在开头。'},
        ]
        self.save(facts)
        ids = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = {
            '查验归谁': [{'document_id': ids[0]}],
            '维修说明允许表情吗': [{'document_id': ids[1]}],
            '检修通知风险放在何处？': [{'document_id': ids[2]}],
        }
        self.recall('查验归谁，维修说明允许表情吗，检修通知风险放在何处？')
        queries = [row['query'] for row in test_recall.RecallUpstream.queries]
        self.assertTrue(any('查验归谁' == query for query in queries), queries)
        self.assertTrue(any('维修说明允许表情吗' == query for query in queries), queries)
        self.assertTrue(any('检修通知风险放在何处？' == query for query in queries), queries)

    def test_missing_subquestions_share_a_bounded_supplement_budget(self):
        self.save([{'key': 'unrelated', 'category': 'habit', 'title': '交班记录',
                    'content': '我交班时核对编号。'}])
        test_recall.RecallUpstream.hits = []
        result = self.recall('我在一组讲什么？我在二组讲什么？我在三组讲什么？我在四组讲什么？我在五组讲什么？我在六组讲什么？')
        self.assertEqual(result['memories'], [])
        queries = [row['query'] for row in test_recall.RecallUpstream.queries]
        self.assertEqual(len(queries), 5)
        self.assertEqual(len(queries), len(set(queries)))
