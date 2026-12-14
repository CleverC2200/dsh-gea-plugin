import test_recall


class SelectionHTTPTests(test_recall.RecallHTTPFixture):
    def test_single_shared_pair_does_not_prove_an_unrelated_topic(self):
        self.save([{'key': 'weekend-handover', 'category': 'habit', 'title': '周末交班',
                    'content': '我周末交班时先核对入库编号。'}])
        self.assertEqual(self.recall('我周末爱打哪种球？')['memories'], [])

    def test_semantic_singleton_does_not_need_a_predicted_category(self):
        self.save([{'key': 'shift-start', 'category': 'habit', 'title': '值岗惯例',
                    'content': '我到岗后先确认待处理异常单。'}])
        identifier = test_recall.GenerationUpstream.writes[0]['items'][0]['document_id']
        test_recall.RecallUpstream.hits = [{'document_id': identifier, 'scores': {'semantic': 0.82}}]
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
