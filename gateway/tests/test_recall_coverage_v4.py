import test_recall


class RecallCoverageV4HTTPTests(test_recall.RecallHTTPFixture):
    def test_four_disputed_questions_share_six_slots_without_losing_a_question(self):
        facts = [
            {'key': 'alert', 'category': 'preference', 'title': '值班提醒',
             'content': '我的值班提醒只发文字，不发图片。'},
            {'key': 'arrival', 'category': 'habit', 'title': '值岗惯例',
             'content': '我到岗后先确认待处理异常单。'},
            {'key': 'departure', 'category': 'habit', 'title': '离岗惯例',
             'content': '我离岗前整理未办事项。'},
            {'key': 'break', 'category': 'preference', 'title': '休假联络',
             'content': '我休假期间只接紧急电话。'},
            {'key': 'damage', 'category': 'habit', 'title': '破损处理',
             'content': '我发现破损时先拍照片。'},
            {'key': 'supplies', 'category': 'habit', 'title': '物料准备',
             'content': '我准备物料时先核对编号。'},
            {'key': 'travel', 'category': 'habit', 'title': '差旅准备',
             'content': '我出差前整理行程。'},
            {'key': 'weekly', 'category': 'habit', 'title': '周报整理',
             'content': '我整理周报时先写结论。'},
        ]
        self.save(facts[:4])
        self.save(facts[4:])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        questions = ['轮班通知给我发照片行不行', '我上班先做什么', '我下班先做什么', '我休息时如何联系']
        test_recall.RecallUpstream.hits = {
            question: [{'document_id': identifiers[index]}, {'document_id': identifiers[index + 4]}]
            for index, question in enumerate(questions)
        }
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': [candidate['id'] for group in payload['groups']
                                 for candidate in (group['candidates'] if accept_all else group['candidates'][:1])]}
        self.gateway.recall_reviewer = review
        for accept_all in [False, True]:
            with self.subTest(accept_all=accept_all):
                calls.clear()
                result = self.recall('？'.join(questions) + '？')
                self.assertEqual(len(calls), 1)
                self.assertLessEqual(sum(len(group['candidates']) for group in calls[0]['groups']), 6)
                self.assertEqual(len(calls[0]['groups']), 4)
                self.assertTrue({fact['content'] for fact in facts[:4]} <= {item['content'] for item in result['memories']})
                self.assertEqual(len(result['memories']), 5 if accept_all else 4)
                self.assertEqual(result['partial'], accept_all)

    def test_confirmed_fact_and_rejected_personal_question_return_partial(self):
        self.save([
            {'key': 'north-review', 'category': 'background', 'title': '北仓例会',
             'content': '北仓例会我汇报库位差异。'},
            {'key': 'shift-alert', 'category': 'preference', 'title': '值班提醒',
             'content': '我的值班提醒只发文字，不发图片。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = {
            '北仓例会上我汇报什么': [{'document_id': identifiers[0]}],
            '轮班通知给我发照片行不行': [{'document_id': identifiers[1]}],
        }
        self.gateway.recall_reviewer = lambda payload, **kwargs: {'selected': []}
        result = self.recall('北仓例会上我汇报什么？轮班通知给我发照片行不行？')
        self.assertEqual([item['content'] for item in result['memories']], ['北仓例会我汇报库位差异。'])
        self.assertTrue(result['partial'])

    def test_topic_recheck_candidates_take_priority_over_the_shared_pool_for_review(self):
        facts = [
            {'key': 'north-review', 'category': 'habit', 'title': '北仓例会',
             'content': '北仓例会我汇报库位差异。'},
            {'key': 'damage', 'category': 'habit', 'title': '破损处理',
             'content': '我发现破损时先拍照片。'},
            {'key': 'supplies', 'category': 'habit', 'title': '物料准备',
             'content': '我准备物料时先核对编号。'},
            {'key': 'shift-alert', 'category': 'preference', 'title': '值班提醒',
             'content': '我的值班提醒只发文字，不发图片。'},
        ]
        self.save(facts)
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        query = '北仓例会上我汇报什么？轮班通知给我发照片行不行？'
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': [group['candidates'][0]['id'] for group in payload['groups']]}
        self.gateway.recall_reviewer = review
        for initial_count in [3, 4]:
            with self.subTest(initial_count=initial_count):
                calls.clear()
                test_recall.RecallUpstream.hits = {
                    query: [{'document_id': identifier} for identifier in identifiers[:initial_count]],
                    '轮班通知给我发照片行不行': [{'document_id': identifiers[-1]}],
                }
                result = self.recall(query)
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0]['groups'][0]['candidates'][0]['content'], facts[-1]['content'])
                self.assertEqual({item['content'] for item in result['memories']},
                                 {facts[0]['content'], facts[-1]['content']})

    def test_unanswered_questions_are_empty_only_when_no_personal_answer_is_available(self):
        self.save([{'key': 'shift-alert', 'category': 'preference', 'title': '值班提醒',
                    'content': '我的值班提醒只发文字，不发图片。'}])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {'selected': []}
        result = self.recall('轮班通知给我发照片行不行？我上班先做什么？')
        self.assertEqual(result['memories'], [])
        self.assertFalse(result['partial'])

    def test_general_and_excluded_questions_do_not_make_a_confirmed_answer_partial(self):
        self.save([{'key': 'north-review', 'category': 'habit', 'title': '北仓例会',
                    'content': '北仓例会我汇报库位差异。'}])
        result = self.recall('北仓例会上我汇报什么？解释盘点的定义；不要根据我的习惯解释盘点。')
        self.assertEqual([item['content'] for item in result['memories']], ['北仓例会我汇报库位差异。'])
        self.assertFalse(result['partial'])

    def test_review_and_output_limits_preserve_partial_status_for_seven_questions(self):
        facts = [{'key': 'item-' + str(index), 'category': 'habit', 'title': '处置安排' + str(index),
                  'content': '我按固定流程' + str(index) + '处理待办。'} for index in range(7)]
        self.save(facts[:4])
        self.save(facts[4:])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        questions = ['我在时段' + str(index) + '先做什么' for index in range(7)]
        test_recall.RecallUpstream.hits = {
            question: [{'document_id': identifiers[index]}] for index, question in enumerate(questions)
        }
        query = '？'.join(questions) + '？'
        test_recall.RecallUpstream.hits[query] = [
            {'document_id': identifier} for identifier in [identifiers[4], *identifiers[:4], *identifiers[5:]]]
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': [group['candidates'][0]['id'] for group in payload['groups']] if accept else []}
        self.gateway.recall_reviewer = review
        for accept in [True, False]:
            with self.subTest(accept=accept):
                calls.clear()
                result = self.recall(query)
                self.assertEqual(len(calls), 1)
                self.assertEqual(sum(len(group['candidates']) for group in calls[0]['groups']), 6)
                self.assertEqual(len(result['memories']), 5 if accept else 0)
                self.assertTrue(result['partial'])

    def test_unattempted_topic_rechecks_are_partial_even_when_every_result_is_empty(self):
        self.save([{'key': 'routine', 'category': 'habit', 'title': '处置安排',
                    'content': '我先核对待办记录。'}])
        test_recall.RecallUpstream.hits = {}
        questions = ['我在时段' + str(index) + '先做什么' for index in range(6)]
        result = self.recall('？'.join(questions) + '？')
        self.assertEqual(result['memories'], [])
        self.assertTrue(result['partial'])
        test_recall.RecallUpstream.queries.clear()
        result = self.recall('？'.join(questions[:2]) + '？')
        self.assertEqual(result['memories'], [])
        self.assertFalse(result['partial'])
