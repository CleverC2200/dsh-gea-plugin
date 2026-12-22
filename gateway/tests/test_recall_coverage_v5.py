import test_recall


class RecallCoverageV5HTTPTests(test_recall.RecallHTTPFixture):
    def test_two_meetings_need_a_time_and_a_report_for_each_distinct_meeting(self):
        facts = [
            {'key': 'north', 'category': 'habit', 'title': '北仓例会',
             'content': '北仓例会每天九点开始，我汇报库位差异。'},
            {'key': 'north-copy', 'category': 'habit', 'title': '北仓例会时间',
             'content': '我每天九点参加北仓例会。'},
            {'key': 'south', 'category': 'habit', 'title': '南仓例会',
             'content': '南仓例会每周三上午十点开始。'},
            {'key': 'south-report', 'category': 'habit', 'title': '南仓例会汇报',
             'content': '我在南仓例会上汇报调拨数量。'},
        ]
        self.save(facts)
        hits = [{'document_id': write['items'][0]['document_id']} for write in test_recall.GenerationUpstream.writes]
        for count in (2, 3, 4):
            with self.subTest(count=count):
                test_recall.RecallUpstream.hits = hits[:count]
                result = self.recall('我两场固定会议各自的时间和汇报内容是什么？')
                self.assertEqual({item['content'] for item in result['memories']},
                                 {facts[0]['content'], *(fact['content'] for fact in facts[2:count])})
                self.assertEqual(result['partial'], count < 4)

    def test_missing_meeting_supplement_keeps_known_facts_and_rejects_another_owner(self):
        facts = [
            {'key': 'north', 'category': 'habit', 'title': '北仓例会',
             'content': '北仓例会每天九点开始，我汇报库位差异。'},
            {'key': 'other', 'category': 'habit', 'title': '合作方例会',
             'content': '合作方例会由陈明汇报维修记录，每周四下午十六点开始。'},
            {'key': 'south', 'category': 'habit', 'title': '南仓例会',
             'content': '我每周三上午十点参加南仓例会，在会上同步调拨数量。'},
            {'key': 'alert', 'category': 'preference', 'title': '值班提醒',
             'content': '我希望值班提醒只发文字。'},
        ]
        self.save(facts)
        hits = [{'document_id': write['items'][0]['document_id']} for write in test_recall.GenerationUpstream.writes]
        part = '两场会各自的时间和汇报内容是什么'
        query = part + '？值班提醒我希望怎么发？'
        test_recall.RecallUpstream.hits = {query: [hits[0], hits[1], hits[3]], part: [hits[2]]}
        result = self.recall(query)
        self.assertEqual([item['query'] for item in test_recall.RecallUpstream.queries], [query, part])
        self.assertEqual({item['content'] for item in result['memories']},
                         {fact['content'] for fact in facts if fact['key'] != 'other'})
        self.assertFalse(result['partial'])

    def test_review_fills_only_the_remaining_distinct_preference(self):
        facts = [
            {'key': 'public', 'category': 'preference', 'title': '对外通知的表达偏好',
             'content': '我给外部写通知时喜欢短句。'},
            {'key': 'public-copy', 'category': 'preference', 'title': '对外通知',
             'content': '我偏好对外通知不出现内部缩写。'},
            {'key': 'owner', 'category': 'preference', 'title': '合作方模板',
             'content': '合作方规定所有通知都采用长句。'},
            {'key': 'internal', 'category': 'preference', 'title': '内部简报的表达偏好',
             'content': '我写内部简报时先列异常。'},
            {'key': 'role', 'category': 'background', 'title': '岗位',
             'content': '我的岗位是采购员。'},
        ]
        self.save(facts[:4])
        self.save(facts[4:])
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': [candidate['id'] for group in payload['groups']
                                 for candidate in group['candidates'] if candidate['title'] != rejected]}
        self.gateway.recall_reviewer = review
        for rejected in (facts[3]['title'], ''):
            with self.subTest(rejected=rejected):
                calls.clear()
                result = self.recall('我的两类文稿偏好是什么？我的岗位是什么？')
                self.assertEqual(len(calls), 1)
                reviewed = [candidate['title'] for group in calls[0]['groups'] for candidate in group['candidates']]
                self.assertEqual(reviewed, [facts[0]['title'], facts[3]['title']])
                self.assertEqual({item['content'] for item in result['memories']},
                                 {fact['content'] for fact in (facts[0], facts[3], facts[4]) if fact['title'] != rejected})
                self.assertEqual(result['partial'], bool(rejected))

    def test_implicit_personal_time_question_rejects_another_speaker_before_review(self):
        facts = [
            {'key': 'time', 'category': 'habit', 'title': '日常调度例会',
             'content': '每个工作日上午八点，我在日常调度例会上汇报设备情况。'},
            {'key': 'other', 'category': 'habit', 'title': '分厂日常调度例会',
             'content': '分厂日常调度例会由何平汇报异常情况，每个工作日上午十点召开。'},
            {'key': 'afternoon', 'category': 'habit', 'title': '调度会',
             'content': '调度会我每个工作日下午三点参加。'},
            {'key': 'alert', 'category': 'preference', 'title': '值班提醒',
             'content': '我希望值班提醒只发文字。'},
        ]
        self.save(facts)
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        self.gateway.recall_reviewer = review
        result = self.recall('工作日上午那场调度会几点开？值班提醒我希望怎么发？')
        self.assertEqual({item['content'] for item in result['memories']}, {facts[0]['content'], facts[3]['content']})
        self.assertFalse(result['partial'])
        self.assertFalse(any(candidate['content'] in {facts[1]['content'], facts[2]['content']}
                             for call in calls for group in call['groups'] for candidate in group['candidates']))

    def test_counted_objects_share_attributes_without_absorbing_an_independent_question(self):
        facts = [
            {'key': 'north', 'category': 'background', 'title': '北区巡检任务',
             'content': '我在北区巡检任务中负责核对库存。'},
            {'key': 'south', 'category': 'background', 'title': '南区巡检任务',
             'content': '我在南区巡检任务中负责校准设备。'},
            {'key': 'other', 'category': 'background', 'title': '西区装运任务',
             'content': '我在西区装运任务中负责装车。'},
            {'key': 'alert', 'category': 'preference', 'title': '值班提醒',
             'content': '我希望值班提醒只发文字。'},
        ]
        self.save(facts)
        hits = [{'document_id': write['items'][0]['document_id']} for write in test_recall.GenerationUpstream.writes]
        query = '我的两项巡检任务各负责什么，值班提醒我希望怎么发？'
        for count in (1, 2):
            with self.subTest(count=count):
                test_recall.RecallUpstream.queries.clear()
                test_recall.RecallUpstream.hits = {query: [hits[2], *hits[:count], hits[3]]}
                result = self.recall(query)
                self.assertEqual(result['partial'], count < 2)
                self.assertEqual({item['content'] for item in result['memories']},
                                 {fact['content'] for fact in [*facts[:count], facts[3]]})
                self.assertEqual([item['query'] for item in test_recall.RecallUpstream.queries],
                                 [query, '我的两项巡检任务各负责什么'] if count < 2 else [query])

    def test_a_single_fact_can_supply_several_attributes_without_accepting_a_bare_label(self):
        facts = [
            {'key': 'schedule', 'category': 'habit', 'title': '北区交班会',
             'content': '我在北区交班会每天九点开始汇报，尚未确定汇报内容。'},
            {'key': 'all', 'category': 'habit', 'title': '北区交班会',
             'content': '北区交班会每天九点开始，我汇报库位差异。'},
        ]
        self.save(facts)
        hits = [{'document_id': write['items'][0]['document_id']} for write in test_recall.GenerationUpstream.writes]
        for index in (0, 1):
            with self.subTest(index=index):
                test_recall.RecallUpstream.queries.clear()
                test_recall.RecallUpstream.hits = [hits[index]]
                result = self.recall('北区交班会的时间和汇报内容分别是什么？')
                self.assertEqual([item['content'] for item in result['memories']], [facts[index]['content']])
                self.assertEqual(result['partial'], index == 0)
                if index == 1:
                    self.assertEqual(len(test_recall.RecallUpstream.queries), 1)

    def test_imperative_list_retains_named_and_quantified_requirements(self):
        facts = [
            {'key': 'north', 'category': 'habit', 'title': '北仓例会',
             'content': '北仓例会每天九点开始，我汇报库位差异。'},
            {'key': 'south', 'category': 'habit', 'title': '南仓例会',
             'content': '我每周三上午十点参加南仓例会，在会上同步调拨数量。'},
            {'key': 'role', 'category': 'background', 'title': '岗位',
             'content': '我的岗位是采购员。'},
        ]
        self.save(facts)
        hits = [{'document_id': write['items'][0]['document_id']} for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = hits[:2]
        result = self.recall('请列出我的交接信息：岗位、两场会议的时间和各自汇报内容。')
        self.assertEqual({item['content'] for item in result['memories']}, {fact['content'] for fact in facts})
        self.assertFalse(result['partial'])
        self.assertEqual(len(test_recall.RecallUpstream.queries), 1)

    def test_more_than_two_missing_objects_can_share_one_review(self):
        facts = [
            {'key': 'notice', 'category': 'preference', 'title': '通知',
             'content': '我写通知时用短句。'},
            {'key': 'summary', 'category': 'preference', 'title': '简报',
             'content': '我写简报时先列结论。'},
            {'key': 'lesson', 'category': 'preference', 'title': '教程',
             'content': '我写教程时保留示例。'},
        ]
        self.save(facts)
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        self.gateway.recall_reviewer = review
        result = self.recall('我的三种写作偏好分别是什么？')
        self.assertEqual(len(calls), 1)
        self.assertEqual({item['content'] for item in result['memories']}, {fact['content'] for fact in facts})
        self.assertFalse(result['partial'])

    def test_each_requested_identity_field_needs_delivered_evidence(self):
        self.save([{'key': 'job-role', 'category': 'background', 'title': '岗位',
                    'content': '我的岗位是采购员。'}])
        result = self.recall('把我的部门和岗位一起告诉我。')
        self.assertEqual([item['content'] for item in result['memories']], ['我的岗位是采购员。'])
        self.assertTrue(result['partial'])

    def test_missing_duration_keeps_the_known_start_without_claiming_complete_coverage(self):
        self.save([{'key': 'shift', 'category': 'habit', 'title': '交班例会',
                    'content': '我的交班例会上午八点开始。'}])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        result = self.recall('交班例会几点开，一般持续多少分钟？')
        self.assertEqual([item['content'] for item in result['memories']], ['我的交班例会上午八点开始。'])
        self.assertTrue(result['partial'])

    def test_repeated_missing_questions_do_not_spend_the_last_recheck(self):
        self.save([{'key': 'notice', 'category': 'habit', 'title': '交接记录',
                    'content': '我写交接记录时保留异常项。'}])
        questions = ['我在甲组先做什么', '我在乙组先做什么', '我在丙组先做什么', '我在丁组先做什么']
        test_recall.RecallUpstream.hits = []
        result = self.recall('？'.join([questions[0], *questions]) + '？')
        self.assertCountEqual([item['query'] for item in test_recall.RecallUpstream.queries][1:], questions)
        self.assertFalse(result['partial'])

    def test_renaming_a_duplicate_fact_does_not_turn_it_into_a_second_preference(self):
        content = '我写内部简报时先列结论。'
        self.save([{'key': 'brief', 'category': 'preference', 'title': '简报', 'content': content},
                   {'key': 'copy', 'category': 'preference', 'title': '内部简报', 'content': content}])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        result = self.recall('我的两种写作偏好分别是什么？')
        self.assertEqual([item['content'] for item in result['memories']], [content])
        self.assertTrue(result['partial'])

    def test_times_do_not_supply_the_preparation_required_for_each_meeting(self):
        self.save([
            {'key': 'north', 'category': 'habit', 'title': '北仓例会',
             'content': '北仓例会每天九点开始。'},
            {'key': 'south', 'category': 'habit', 'title': '南仓例会',
             'content': '南仓例会每周三上午十点开始。'},
            {'key': 'name', 'category': 'background', 'title': '姓名',
             'content': '我叫林遥。'},
        ])
        for attribute in ('会前准备', '主持人', '会场地址'):
            with self.subTest(attribute=attribute):
                result = self.recall(f'我的姓名是什么？两场会各自的{attribute}是什么？')
                self.assertEqual([item['content'] for item in result['memories']], ['我叫林遥。'])
                self.assertTrue(result['partial'])

    def test_meeting_count_uses_a_shared_name_in_the_fact_even_if_titles_differ(self):
        facts = [
            {'key': 'north', 'category': 'habit', 'title': '北仓例会',
             'content': '北仓例会前我先核对库位差异。'},
            {'key': 'copy', 'category': 'habit', 'title': '每日北仓例会',
             'content': '我每天在北仓例会前核对库位差异。'},
            {'key': 'south', 'category': 'habit', 'title': '南仓例会',
             'content': '南仓例会前我先整理调拨清单。'},
        ]
        self.save(facts)
        hits = [{'document_id': write['items'][0]['document_id']} for write in test_recall.GenerationUpstream.writes]
        for count in (2, 3):
            with self.subTest(count=count):
                test_recall.RecallUpstream.hits = hits[:count]
                result = self.recall('两场会各自的会前准备是什么？')
                self.assertEqual([item['content'] for item in result['memories']],
                                 [fact['content'] for fact in facts[:count:2]])
                self.assertEqual(result['partial'], count < 3)
