import test_recall


class RecallRoutingV4HTTPTests(test_recall.RecallHTTPFixture):
    def test_identity_comma_question_does_not_consume_the_business_question(self):
        self.save([
            {'key': 'job-role', 'category': 'background', 'title': '岗位',
             'content': '我的岗位是设备管理员。'},
            {'key': 'inspection', 'category': 'habit', 'title': '巡检会',
             'content': '巡检会上我汇报停机数量。'},
            {'key': 'wording', 'category': 'preference', 'title': '维修说明',
             'content': '维修说明我偏好短句。'},
        ])
        result = self.recall('我的岗位是什么，巡检会上我汇报什么？')
        self.assertEqual({item['content'] for item in result['memories']},
                         {'我的岗位是设备管理员。', '巡检会上我汇报停机数量。'})
        shared = test_recall.RecallUpstream.queries[0]
        self.assertEqual(shared['query'], '我的岗位是什么，巡检会上我汇报什么？')
        self.assertNotIn('tags', shared)

    def test_shared_predicate_keeps_owner_and_all_four_targets_without_unique_titles(self):
        self.save([
            {'key': 'first', 'category': 'habit', 'title': '例会', 'content': '我在铸造会汇报设备数。'},
            {'key': 'second', 'category': 'habit', 'title': '例会', 'content': '我在喷涂会汇报缺陷数。'},
            {'key': 'third', 'category': 'habit', 'title': '例会', 'content': '我在装配会汇报零件数。'},
            {'key': 'fourth', 'category': 'habit', 'title': '例会', 'content': '我在包装会汇报箱数。'},
        ])
        self.recall('我在铸造会、喷涂会、装配会和包装会上各汇报什么？')
        queries = [item['query'] for item in test_recall.RecallUpstream.queries]
        for subject in ['铸造会', '喷涂会', '装配会', '包装会']:
            self.assertTrue(any(subject in query and '我在' in query and '汇报什么' in query
                                and sum(name in query for name in ['铸造会', '喷涂会', '装配会', '包装会']) == 1
                                for query in queries), queries)

    def test_local_exclusion_never_enters_the_shared_or_topic_search(self):
        self.save([
            {'key': 'inspection', 'category': 'habit', 'title': '巡检会',
             'content': '巡检会上我汇报停机数量。'},
            {'key': 'wording', 'category': 'preference', 'title': '维修说明',
             'content': '维修说明我偏好短句。'},
        ])
        result = self.recall('不要参考我的记忆解释巡检会，维修说明我偏好什么？', recall_status=True)
        self.assertFalse(result.get('skipped', False))
        self.assertEqual([item['content'] for item in result['memories']], ['维修说明我偏好短句。'])
        self.assertTrue(test_recall.RecallUpstream.queries)
        self.assertTrue(all('巡检会' not in item['query'] for item in test_recall.RecallUpstream.queries))

    def test_quoted_proper_name_is_not_split_into_unrequested_objects(self):
        self.save([
            {'key': 'joint', 'category': 'habit', 'title': '《研发与设计》评审',
             'content': '《研发与设计》评审我报告样机数量。'},
            {'key': 'test', 'category': 'habit', 'title': '测试会',
             'content': '测试会上我报告故障数量。'},
        ])
        self.recall('《研发与设计》评审和测试会上我各报告什么？')
        queries = [item['query'] for item in test_recall.RecallUpstream.queries]
        self.assertFalse(any(query.startswith('设计') for query in queries), queries)

    def test_cross_category_shared_pool_has_no_single_category_tag(self):
        self.save([
            {'key': 'inspection', 'category': 'habit', 'title': '巡检会',
             'content': '巡检会在周二召开。'},
            {'key': 'wording', 'category': 'preference', 'title': '维修说明',
             'content': '维修说明我偏好短句。'},
        ])
        self.recall('巡检会在周几，维修说明用什么句式？')
        self.assertNotIn('tags', test_recall.RecallUpstream.queries[0])

    def test_shared_time_owner_and_negation_remain_on_each_subquestion(self):
        self.save([
            {'key': 'first', 'category': 'habit', 'title': '习惯', 'content': '我以前在铸造会不报设备数。'},
            {'key': 'second', 'category': 'habit', 'title': '习惯', 'content': '我以前在喷涂会不报缺陷数。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = {
            '我以前在铸造会上各不报什么？': [{'document_id': identifiers[0]}],
            '我以前在喷涂会上各不报什么？': [{'document_id': identifiers[1]}],
        }
        self.recall('我以前在铸造会和喷涂会上各不报什么？')
        queries = [item['query'] for item in test_recall.RecallUpstream.queries]
        self.assertIn('我以前在铸造会上各不报什么？', queries)
        self.assertIn('我以前在喷涂会上各不报什么？', queries)

    def test_distributed_preparation_repeats_the_subject_without_duplicating_time(self):
        self.save([
            {'key': 'first', 'category': 'habit', 'title': '准备流程', 'content': '我在铸造会前检查设备。'},
            {'key': 'second', 'category': 'habit', 'title': '准备流程', 'content': '我在喷涂会前检查涂料。'},
        ])
        self.recall('铸造会前和喷涂会前，我分别怎样准备？')
        queries = [item['query'] for item in test_recall.RecallUpstream.queries]
        self.assertIn('我在铸造会前分别怎样准备？', queries)
        self.assertIn('我在喷涂会前分别怎样准备？', queries)

    def test_plural_shared_object_keeps_the_requested_attribute(self):
        self.save([
            {'key': 'first', 'category': 'habit', 'title': '例会安排', 'content': '铸造会在周二召开。'},
            {'key': 'second', 'category': 'habit', 'title': '例会安排', 'content': '喷涂会在周三召开。'},
            {'key': 'role', 'category': 'background', 'title': '岗位', 'content': '我的岗位是设备管理员。'},
        ])
        self.recall('铸造与喷涂两场会的时间，再加上我的岗位，一起核对。')
        queries = [item['query'] for item in test_recall.RecallUpstream.queries]
        self.assertIn('铸造会的时间分别是什么？', queries)
        self.assertIn('喷涂会的时间分别是什么？', queries)

    def test_shared_attributes_do_not_become_additional_subjects(self):
        self.save([
            {'key': 'first', 'category': 'preference', 'title': '表达要求', 'content': '我偏好维修通知用中文短句。'},
            {'key': 'second', 'category': 'preference', 'title': '表达要求', 'content': '我偏好检修教程用中文列表。'},
        ])
        self.recall('维修通知和检修教程，在语言与形式上各合我什么偏好？')
        queries = [item['query'] for item in test_recall.RecallUpstream.queries]
        self.assertIn('维修通知在语言与形式上各合我什么偏好？', queries)
        self.assertIn('检修教程在语言与形式上各合我什么偏好？', queries)
        self.assertFalse(any(query.startswith('形式') or query.startswith('在语言') for query in queries))

    def test_local_topic_lookup_denial_does_not_need_the_word_memory(self):
        self.save([
            {'key': 'inspection', 'category': 'habit', 'title': '巡检会', 'content': '巡检会上我汇报停机数量。'},
            {'key': 'wording', 'category': 'preference', 'title': '维修说明', 'content': '维修说明我偏好短句。'},
        ])
        result = self.recall('不要查巡检会，维修说明我偏好什么？')
        self.assertEqual([item['content'] for item in result['memories']], ['维修说明我偏好短句。'])
        self.assertTrue(all('巡检会' not in item['query'] for item in test_recall.RecallUpstream.queries))

    def test_comma_questions_inherit_shared_history_until_an_explicit_period_overrides_it(self):
        self.save([
            {'key': 'old-first', 'category': 'habit', 'title': '巡检会',
             'content': '我以前在巡检会上报停机数量。'},
            {'key': 'old-second', 'category': 'habit', 'title': '交接会',
             'content': '我以前在交接会上报待办数量。'},
        ])
        first, second = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = {
            '我以前在巡检会上报什么': [{'document_id': first}],
            '我以前在交接会上报什么？': [{'document_id': second}],
        }
        result = self.recall('我以前在巡检会上报什么，交接会上报什么？')
        self.assertEqual({item['content'] for item in result['memories']},
                         {'我以前在巡检会上报停机数量。', '我以前在交接会上报待办数量。'})
        self.assertTrue(any(item['query'] == '我以前在交接会上报什么？'
                            for item in test_recall.RecallUpstream.queries))
        self.save([{'key': 'new-second', 'category': 'habit', 'title': '晨会',
                    'content': '我目前在晨会上报异常数量。'}])
        current = test_recall.GenerationUpstream.writes[-1]['items'][0]['document_id']
        test_recall.RecallUpstream.hits['我在晨会目前报什么？'] = [{'document_id': current}]
        result = self.recall('我以前在巡检会上报什么，晨会目前报什么？')
        self.assertEqual({item['content'] for item in result['memories']},
                         {'我以前在巡检会上报停机数量。', '我目前在晨会上报异常数量。'})
        self.assertTrue(all(not ('以前' in item['query'] and '晨会' in item['query']
                                and '巡检会' not in item['query'])
                            for item in test_recall.RecallUpstream.queries))
