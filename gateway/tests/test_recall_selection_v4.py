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
