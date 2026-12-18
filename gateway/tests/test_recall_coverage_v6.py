import test_recall


class RecallEvidenceSelectionHTTPTests(test_recall.RecallHTTPFixture):
    def prepare_review(self, facts):
        self.save(facts)
        self.reviews = []
        self.gateway.recall_reviewer = lambda payload, **kwargs: self.reviews.append(payload) or {'selected': []}
        return [{'document_id': write['items'][0]['document_id']} for write in test_recall.GenerationUpstream.writes]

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
        hits = self.prepare_review(facts)
        part = '两类混音我各喜欢留多长的环境声'
        query = part + '？跟这件事分开，告诉我旧磁带修复的项目代号。'
        test_recall.RecallUpstream.hits = {query: hits[:3], part: [hits[3], hits[2]]}
        result = self.recall(query)
        self.assertEqual(len(self.reviews), 1)
        self.assertEqual([candidate['content'] for group in self.reviews[0]['groups'] for candidate in group['candidates']],
                         [facts[1]['content'], facts[2]['content']])
        self.assertEqual([item['content'] for item in result['memories']], [facts[0]['content']])
        self.assertTrue(result['partial'])

        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        result = self.recall(query)
        self.assertCountEqual([item['content'] for item in result['memories']], [fact['content'] for fact in facts[:3]])
        self.assertFalse(result['partial'])

    def test_arrival_is_delivered_without_borrowing_an_unrelated_duration(self):
        facts = [
            {'key': 'route', 'category': 'habit', 'title': '渡口采声路线',
             'content': '每周二清晨五点四十我到柳渡码头录第一班船的汽笛。'},
            {'key': 'walk', 'category': 'habit', 'title': '柳渡散步团晨间活动',
             'content': '柳渡码头的散步团每周三早上五点四十出发，活动持续四十五分钟。'},
        ]
        hits = self.prepare_review(facts)
        query = '去柳渡码头录音我几点到，总共录多少分钟？'
        test_recall.RecallUpstream.hits = {query: hits, '去柳渡码头录音我几点到': hits}
        result = self.recall(query)
        self.assertEqual([item['content'] for item in result['memories']], [facts[0]['content']])
        self.assertTrue(result['partial'])
        self.assertFalse(self.reviews)

    def test_review_leaves_a_slot_empty_when_the_other_record_belongs_to_another_station(self):
        facts = [
            {'key': 'profile', 'category': 'background', 'title': '采声员登记卡',
             'content': '我叫叶漪，在栖风电台的城市声景组做外景录音师，驻点是苇桥工作间。'},
            {'key': 'other', 'category': 'preference', 'title': '余雪社区台车载混音样例',
             'content': '余雪社区台的调音师偏好车载版人声靠右，保留七秒现场声，用古筝收尾。'},
            {'key': 'car', 'category': 'preference', 'title': '车载版混音要求',
             'content': '我喜欢车载版混音把人声放在正中，保留四秒环境原声，结尾用木琴轻轻收尾。'},
        ]
        self.prepare_review(facts)
        self.recall('我的工位号是多少，平时驻点在哪儿，车载版的人声我偏好放什么位置？')
        self.assertEqual([candidate['content'] for call in self.reviews for group in call['groups']
                          for candidate in group['candidates']], [facts[0]['content']])

    def test_personal_evidence_can_reach_review_beyond_both_search_heads(self):
        facts = [
            {'key': 'night', 'category': 'habit', 'title': '夜市采声路线',
             'content': '我每周六晚上到槐巷夜市录摊主的叫卖声。'},
            {'key': 'ferry', 'category': 'habit', 'title': '渡口采声路线',
             'content': '每周二清晨五点四十我到柳渡码头录第一班船的汽笛。'},
            {'key': 'profile', 'category': 'background', 'title': '采声员登记卡',
             'content': '我叫叶漪，在栖风电台的城市声景组做外景录音师，驻点是苇桥工作间。'},
            {'key': 'car', 'category': 'preference', 'title': '车载版混音要求',
             'content': '我喜欢车载版混音把人声放在正中。'},
        ]
        hits = self.prepare_review(facts)
        query = '我的工位号是多少，平时驻点在哪儿，车载版的人声我偏好放什么位置？'
        test_recall.RecallUpstream.hits = {query: hits, '我的平时驻点在哪儿': [hits[1], hits[0], hits[2]]}
        result = self.recall(query)
        self.assertEqual([item['title'] for item in result['memories']], ['车载版混音要求'])
        self.assertTrue(result['partial'])
        self.assertEqual(len(self.reviews), 1)
        group, = self.reviews[0]['groups']
        self.assertEqual(group['query'], '我的平时驻点在哪儿')
        self.assertEqual(group['candidates'][0]['content'], facts[2]['content'])

    def test_a_shared_attribute_does_not_identify_the_requested_project(self):
        facts = [
            {'key': 'project', 'category': 'background', 'title': '旧磁带修复分工',
             'content': '我参与的旧磁带修复项目代号是墨泉。'},
            {'key': 'other', 'category': 'background', 'title': '墨溪旧唱片分工',
             'content': '墨溪旧唱片项目由唐汐标注底噪，简岚负责终审。'},
            {'key': 'car', 'category': 'preference', 'title': '车载版混音要求',
             'content': '我喜欢车载版混音把人声放在正中，保留四秒环境原声，结尾用木琴轻轻收尾。'},
        ]
        self.prepare_review(facts)
        self.recall('车载版要把说话声放在哪儿？墨泉修复完谁来终审？')
        self.assertEqual([candidate['content'] for call in self.reviews for group in call['groups']
                          if group['query'].startswith('墨泉') for candidate in group['candidates']], [facts[0]['content']])
