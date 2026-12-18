import threading
import urllib.error
from unittest.mock import patch

from personal_memory import MemoryError

import test_recall


class RecallLatencyHTTPTests(test_recall.RecallHTTPFixture):
    def observe_overlap(self, path):
        lock = threading.Lock()
        excess = threading.Event()
        active = 0
        levels = []
        paths = []

        class DelayedUpstream(test_recall.RecallUpstream):
            def reply(handler, status, body):
                nonlocal active
                if path not in handler.path or (path == '/memories/recall' and len(handler.queries) == 1):
                    return super().reply(status, body)
                with lock:
                    paths.append(handler.path)
                    active += 1
                    levels.append(active)
                    if active > 2:
                        excess.set()
                excess.wait(0.075)
                with lock:
                    active -= 1
                return super().reply(status, body)

        self.upstream.RequestHandlerClass = DelayedUpstream
        return levels, paths

    def test_only_the_first_four_distinct_missing_topics_overlap_in_pairs(self):
        self.save([{'key': 'shift', 'category': 'habit', 'title': '交接记录',
                    'content': '我写交接记录时保留异常项。'}])
        questions = ['我在甲组先做什么', '我在乙组先做什么', '我在丙组先做什么', '我在丁组先做什么']
        query = '？'.join([questions[0], *questions, '我在戊组先做什么']) + '？'
        test_recall.RecallUpstream.hits = []
        levels, _ = self.observe_overlap('/memories/recall')
        result = self.recall(query)
        self.assertCountEqual([body['query'] for body in test_recall.RecallUpstream.queries], [query, *questions])
        self.assertTrue(result['partial'])
        self.assertEqual(max(levels), 2)

    def test_read_current_ranked_documents_in_pairs_once_and_keep_hit_order(self):
        facts = [{'key': key, 'category': 'habit', 'title': '巡检会',
                  'content': f'我在巡检会上汇报{subject}。'}
                 for key, subject in [('north', '北区余量'), ('south', '南区余量'), ('east', '东区余量')]]
        self.save(facts)
        ids = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = [{'document_id': doc} for doc in [ids[1], 'unknown', ids[0], ids[1], ids[2]]]
        levels, paths = self.observe_overlap('/documents/')
        result = self.recall('我在巡检会上汇报什么？')
        self.assertCountEqual([path.rsplit('/', 1)[1] for path in paths], ids)
        self.assertEqual([item['content'] for item in result['memories']],
                         [facts[index]['content'] for index in [1, 0, 2]])
        self.assertEqual(max(levels), 2)

    def test_slow_recheck_does_not_block_verifying_the_other_topic_before_the_deadline(self):
        self.save([{'key': 'alert', 'category': 'preference', 'title': '值班提醒',
                    'content': '我希望值班提醒只发文字。'}])
        doc = test_recall.GenerationUpstream.writes[0]['items'][0]['document_id']
        query = '我在甲组先做什么？值班提醒我希望怎么发？'
        test_recall.RecallUpstream.hits = {'值班提醒我希望怎么发': [{'document_id': doc}]}
        release = threading.Event()

        class SlowUpstream(test_recall.RecallUpstream):
            def reply(handler, status, body):
                if handler.path.endswith('/memories/recall') and not body['results'] and len(handler.queries) > 1:
                    release.wait(2)
                    return
                return super().reply(status, body)

        self.upstream.RequestHandlerClass = SlowUpstream
        self.gateway.timeout = 0.25
        events = []
        self.gateway.recall_diagnostics = events.append
        try:
            status, response = self.request('recall', {'query': query}, protocol=2)
            self.assertEqual(status, 200)
            self.assertTrue(response['result']['partial'])
            self.assertEqual([item['content'] for item in response['result']['memories']], ['我希望值班提醒只发文字。'])
            self.assertEqual([(item["group"], item["reason"]) for item in events if item["branch"] == "coverage"],
                             [(0, "timeout")])
        finally:
            release.set()

    def test_early_transport_timeout_is_not_an_empty_recheck(self):
        self.save([{'key': 'notice', 'category': 'preference', 'title': '值班提醒',
                    'content': '我希望值班提醒只发文字。'}])
        doc = test_recall.GenerationUpstream.writes[0]['items'][0]['document_id']
        test_recall.RecallUpstream.hits = {'值班提醒我希望怎么发': [{'document_id': doc}]}
        events = []
        self.gateway.recall_diagnostics = events.append
        backend = self.gateway.backend

        def respond(scope, generation, path, body, **kwargs):
            if body['query'] == '我在甲组先做什么':
                raise MemoryError('MEMORY_BACKEND_UNAVAILABLE', 503) from urllib.error.URLError(reason)
            return backend(scope, generation, path, body, **kwargs)

        for reason, expected in [(TimeoutError(), 'timeout'), (ConnectionRefusedError(), 'no_evidence')]:
            events.clear()
            with patch.object(self.gateway, 'backend', respond):
                result = self.recall('我在甲组先做什么？值班提醒我希望怎么发？')
            self.assertTrue(result['partial'])
            self.assertEqual([item['title'] for item in result['memories']], ['值班提醒'])
            self.assertEqual([(e['group'], e['reason']) for e in events if e['branch'] == 'coverage'],
                             [(0, expected)])

    def test_directory_limit_does_not_open_an_extra_identity_search(self):
        for start in [0, 3]:
            self.save([{'key': f'role-{index}', 'category': 'background', 'title': '岗位',
                        'content': f'我的岗位是第{index}组协调员。'} for index in range(start, start + 3)])
        result = self.recall('把我的部门和岗位一起告诉我。')
        self.assertTrue(result['partial'])
        self.assertEqual(len(result['memories']), 5)
        self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_identity_and_retrieval_share_one_timeout(self):
        self.save([{'key': 'role', 'category': 'background', 'title': '岗位',
                    'content': '我的岗位是采购员。'}])
        release = threading.Event()
        class Delayed(test_recall.RecallUpstream):
            def reply(handler, status, body):
                if '/getUserInfo' in handler.path or '/documents/' in handler.path:
                    release.wait(0.15)
                if not release.is_set():
                    super().reply(status, body)
        self.upstream.RequestHandlerClass = Delayed
        self.gateway.timeout = 0.22
        try:
            status, response = self.request('recall', {'query': '我的岗位是什么？'}, protocol=2)
            self.assertEqual(status, 503)
        finally:
            release.set()
