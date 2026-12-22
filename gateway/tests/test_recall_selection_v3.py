import test_recall


class SelectionV3HTTPTests(test_recall.RecallHTTPFixture):
    def test_personal_paraphrase_can_be_confirmed_independently_of_the_score_gap(self):
        self.save([
            {'key': 'shift-preparation', 'category': 'habit', 'title': '交接准备',
             'content': '我在值班前准备交接资料。'},
            {'key': 'reply', 'category': 'preference', 'title': '文字表达',
             'content': '我偏好简短文字。'},
            {'key': 'count', 'category': 'habit', 'title': '库位核对',
             'content': '我核对库位时先看编号。'},
            {'key': 'review', 'category': 'habit', 'title': '复核记录',
             'content': '我复核时记录日期。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = [
            {'document_id': identifier, 'scores': {'semantic': score}}
            for identifier, score in zip(identifiers, [0.64, 0.51, 0.49, 0.12])
        ]
        self.assertEqual(self.recall('按惯例，我到岗要备什么资料？')['memories'], [])
        self.confirm_fact('我在值班前准备交接资料。')
        self.assertEqual([item['content'] for item in self.recall('按惯例，我到岗要备什么资料？')['memories']],
                         ['我在值班前准备交接资料。'])

    def test_semantic_lead_does_not_supply_an_unstated_entity_or_quantity(self):
        self.save([
            {'key': 'office', 'category': 'background', 'title': '办公地点',
             'content': '我在南区综合楼办公。'},
            {'key': 'shift', 'category': 'habit', 'title': '班前核对',
             'content': '我班前先核对车辆位置。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = [
            {'document_id': identifier, 'scores': {'semantic': score}}
            for identifier, score in zip(identifiers, [0.64, 0.40])
        ]
        for query in ['我家在哪个小区？', '我在几号车位停车？', '我的办公电脑是什么品牌？']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])

    def test_combined_question_keeps_the_full_candidate_pool_for_its_named_topics(self):
        self.save([
            {'key': 'morning', 'category': 'habit', 'title': '晨会异常关注',
             'content': '我在晨会上关注异常是否持续。'},
            {'key': 'stock', 'category': 'habit', 'title': '缺货处理顺序',
             'content': '缺货时我先确认仓库，再补盘点数。'},
            {'key': 'reply', 'category': 'preference', 'title': '文字表达',
             'content': '我偏好简短文字。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        query = '说说我处理缺货和开晨会的习惯。'
        test_recall.RecallUpstream.hits = {
            query: [{'document_id': identifier, 'scores': {'semantic': score}}
                    for identifier, score in zip(identifiers, [0.49, 0.52, 0.31])],
        }
        self.assertEqual({item['content'] for item in self.recall(query)['memories']},
                         {'我在晨会上关注异常是否持续。', '缺货时我先确认仓库，再补盘点数。'})

    def test_a_named_topic_can_be_combined_with_the_users_output_preference(self):
        self.save([
            {'key': 'shortage', 'category': 'habit', 'title': '缺货处理顺序',
             'content': '缺货时我先确认仓库，再补盘点数。'},
            {'key': 'output', 'category': 'preference', 'title': '输出格式偏好',
             'content': '我偏好用短文和列表呈现结论与依据。'},
            {'key': 'delivery', 'category': 'background', 'title': '到货会议',
             'content': '我到货会议汇报预约车辆数。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = [
            {'document_id': identifier, 'scores': {'semantic': score}}
            for identifier, score in zip(identifiers, [0.65, 0.47, 0.34])
        ]
        self.assertEqual({item['content'] for item in self.recall('按我的输出偏好，把缺货处理顺序整理出来。')['memories']},
                         {'缺货时我先确认仓库，再补盘点数。', '我偏好用短文和列表呈现结论与依据。'})

    def test_topic_specific_duties_do_not_read_the_general_job_role(self):
        self.save([
            {'key': 'job-role', 'category': 'background', 'title': '岗位',
             'content': '我的岗位是仓储协调员。'},
            {'key': 'cold-review', 'category': 'background', 'title': '冷库例会',
             'content': '我在冷库例会上报告超温次数。'},
        ])
        for query in ['冷库例会上我的职责是？', '我的冷库例会职责是什么？']:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']],
                                 ['我在冷库例会上报告超温次数。'])
        self.assertEqual([item['content'] for item in self.recall('我的工作职责是什么？')['memories']],
                         ['我的岗位是仓储协调员。'])

    def test_third_named_question_keeps_its_directory_lookup_when_the_full_search_misses_it(self):
        self.save([
            {'key': 'north', 'category': 'habit', 'title': '北仓盘点', 'content': '北仓盘点我先看库位。'},
            {'key': 'south', 'category': 'habit', 'title': '南仓复核', 'content': '南仓复核我先看托盘。'},
            {'key': 'reply', 'category': 'preference', 'title': '回复偏好', 'content': '我偏好短句回复。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = [{'document_id': identifier} for identifier in identifiers[:2]]
        self.assertEqual({item['content'] for item in self.recall('北仓盘点和南仓复核和我的回复偏好是什么？')['memories']},
                         {'北仓盘点我先看库位。', '南仓复核我先看托盘。', '我偏好短句回复。'})
        self.assertLessEqual(len(test_recall.RecallUpstream.queries), 3)

    def test_remaining_search_budget_reaches_the_topic_missing_from_the_full_pool(self):
        self.save([
            {'key': 'north', 'category': 'habit', 'title': '北仓盘点', 'content': '北仓盘点我先看库位。'},
            {'key': 'south', 'category': 'habit', 'title': '南仓复核', 'content': '南仓复核我先看托盘。'},
            {'key': 'east', 'category': 'habit', 'title': '东仓交班', 'content': '东仓交班我先看记录。'},
        ])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        query = '北仓盘点和南仓复核和东仓交班各做什么？'
        test_recall.RecallUpstream.hits = {
            query: [{'document_id': identifier} for identifier in identifiers[:2]],
            '东仓交班各做什么？': [{'document_id': identifiers[2]}],
        }
        self.assertEqual({item['content'] for item in self.recall(query)['memories']},
                         {'北仓盘点我先看库位。', '南仓复核我先看托盘。', '东仓交班我先看记录。'})
        self.assertLessEqual(len(test_recall.RecallUpstream.queries), 3)
