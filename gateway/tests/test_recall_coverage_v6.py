import test_recall


class RecallEvidenceSelectionHTTPTests(test_recall.RecallHTTPFixture):
    def test_counted_question_keeps_distinct_native_sources_eligible_after_a_recheck(self):
        facts = [
            {'key': 'project', 'category': 'background', 'title': '旧磁带修复分工',
             'content': '我参与的旧磁带修复项目代号是墨泉。'},
            {'key': 'headphone', 'category': 'preference', 'title': '耳机版混音要求',
             'content': '做耳机版混音时，我想让脚步声从左向右移动，保留十秒环境原声，不加配乐。'},
            {'key': 'car', 'category': 'preference', 'title': '车载版混音要求',
             'content': '我喜欢车载版混音把人声放在正中，保留四秒环境原声，结尾用木琴轻轻收尾。'},
            {'key': 'other', 'category': 'preference', 'title': '雁归社区台耳机混音样例',
             'content': '雁归社区台的制作人喜欢耳机版用手风琴配乐，脚步声靠左，保留九秒环境原声。'},
        ]
        self.save(facts)
        hits = [{'document_id': write['items'][0]['document_id']} for write in test_recall.GenerationUpstream.writes]
        part = '两类混音我各喜欢留多长的环境声'
        query = part + '？跟这件事分开，告诉我旧磁带修复的项目代号。'
        test_recall.RecallUpstream.hits = {query: hits[:3], part: [hits[3], hits[2]]}
        calls = []
        self.gateway.recall_reviewer = lambda payload, **kwargs: calls.append(payload) or {'selected': []}
        result = self.recall(query)
        self.assertEqual(len(calls), 1)
        self.assertEqual([candidate['content'] for group in calls[0]['groups'] for candidate in group['candidates']],
                         [facts[1]['content'], facts[2]['content']])
        self.assertEqual([item['content'] for item in result['memories']], [facts[0]['content']])
        self.assertTrue(result['partial'])

    def test_arrival_is_delivered_without_borrowing_an_unrelated_duration(self):
        facts = [
            {'key': 'route', 'category': 'habit', 'title': '渡口采声路线',
             'content': '每周二清晨五点四十我到柳渡码头录第一班船的汽笛。'},
            {'key': 'walk', 'category': 'habit', 'title': '柳渡散步团晨间活动',
             'content': '柳渡码头的散步团每周三早上五点四十出发，活动持续四十五分钟。'},
        ]
        self.save(facts)
        hits = [{'document_id': write['items'][0]['document_id']} for write in test_recall.GenerationUpstream.writes]
        query = '去柳渡码头录音我几点到，总共录多少分钟？'
        test_recall.RecallUpstream.hits = {query: hits, '去柳渡码头录音我几点到': hits}
        calls = []
        self.gateway.recall_reviewer = lambda payload, **kwargs: calls.append(payload) or {'selected': []}
        result = self.recall(query)
        self.assertEqual([item['content'] for item in result['memories']], [facts[0]['content']])
        self.assertTrue(result['partial'])
        self.assertFalse(calls)
