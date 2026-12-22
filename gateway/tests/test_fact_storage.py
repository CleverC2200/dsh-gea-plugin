import sqlite3
import threading
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

import test_recall
from personal_memory import Gateway, Metadata, make_server, separate_candidates
from test_generation import GenerationUpstream


def candidate(key, category, title, content):
    return dict(key=key, category=category, title=title, evidence=content, content=content)


class FactStorageTests(test_recall.RecallHTTPFixture):
    def restart(self):
        self.server.shutdown()
        self.server.server_close()
        base = 'http://127.0.0.1:' + str(self.upstream.server_port)
        self.metadata = Metadata(self.metadata.path)
        self.gateway = Gateway(self.metadata, {'production': base, 'test': base.replace('127.0.0.1', 'localhost')},
                               base, 'backend-secret', model_url=base, model_key='model-only-secret', model_name='fixture')
        self.server = make_server(('127.0.0.1', 0), self.gateway)
        threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()

    def observe(self):
        reads = []
        class Observed(test_recall.RecallUpstream):
            def do_GET(handler):
                if '/documents/' in handler.path:
                    reads.append(handler.path.rsplit('/', 1)[-1])
                super().do_GET()
        self.upstream.RequestHandlerClass = Observed
        return reads

    def test_split_identity_only_reads_permitted_field_after_restart(self):
        text = '我叫言溪，我属于采购部，我担任采购经理，我常驻南岸办公楼。'
        GenerationUpstream.candidates = [candidate('profile', 'background', '工作身份', text)]
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'completed')
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 4)
        expected = GenerationUpstream.writes[2]['items'][0]['document_id']
        self.restart()
        reads = self.observe()
        query = '别查部门和姓名，只问我的岗位是什么？'
        result = self.recall(query)
        self.assertEqual(reads, [expected])
        self.assertEqual([m['content'] for m in result['memories']], ['我担任采购经理。'])
        self.assertEqual(test_recall.RecallUpstream.queries, [])
        for token, environment in [('b', 'production'), ('c', 'production'), ('a', 'test')]:
            self.assertEqual(self.request('recall', {'query': query}, token, environment, 2)[1]['result']['memories'], [])
        self.assertEqual(reads, [expected])
        self.assertNotIn('采购经理'.encode(), Path(self.metadata.path).read_bytes())

    def test_correction_reuses_keys_independently_of_order_and_never_revives_stale_proof(self):
        fact = candidate('reports', 'preference', '文稿格式', '库存日报我偏好表格，项目周报我偏好短句。')
        original = {m['title']: m for m in self.save([fact])}
        with self.metadata.transaction() as db:
            proof = db.execute("SELECT topic_proof FROM documents WHERE title='库存日报'").fetchone()[0]
        self.assertTrue(proof)
        updated = candidate('new-reports', 'preference', '文稿格式', '项目周报我偏好短句，库存日报我偏好列表。')
        current = {m['title']: m for m in self.save([updated])}
        self.assertEqual(len(current), 2)
        self.assertEqual(current['项目周报'], original['项目周报'])
        self.assertEqual(current['库存日报']['version'], 2)
        self.assertEqual(current['库存日报']['id'], original['库存日报']['id'])
        query = '不要查项目周报，库存日报我喜欢什么？'
        self.restart()
        reads = self.observe()
        self.assertEqual(self.recall(query)['memories'][0]['content'], '库存日报我偏好列表。')
        for encoded in (proof, '', '[]', '{', '[null,[]]', None):
            with self.metadata.transaction() as db:
                db.execute("UPDATE documents SET topic_proof=? WHERE title='库存日报'", (encoded,))
            reads.clear()
            self.assertEqual(self.recall(query)['memories'], [])
            self.assertEqual(reads, [])

    def test_employment_fields_exclude_unrequested_employer_and_preserve_scope(self):
        text = '我叫舟远，在山林公司的营运部担任运营经理，常驻河口园区。'
        GenerationUpstream.candidates = [candidate('card', 'background', '履历信息', text)]
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 5)
        self.restart()
        reads = self.observe()
        result = self.recall('这次不是问新品职责，也不是问会议。只给出我的姓名、部门、岗位和常驻园区。')
        self.assertEqual([item['title'] for item in result['memories']], ['姓名', '部门', '岗位', '工作地点'])
        self.assertFalse(result['partial'])
        self.assertNotIn(GenerationUpstream.writes[1]['items'][0]['document_id'], reads)
        self.assertEqual(len(reads), 4)
        reads.clear()
        blocked = self.recall('别查岗位职责。只说我的岗位是什么？')
        self.assertFalse(blocked['memories'])
        self.assertFalse(reads)

    def test_quoted_or_conditional_context_cannot_be_dropped_by_splitting(self):
        for text in ('我在山林公司的营运部担任运营经理，但不负责外派。', '我叫舟远，朋友在山林公司的营运部担任运营经理。'):
            original = candidate('card', 'background', '履历信息', text)
            self.assertEqual(separate_candidates([original], []), [original])

    def test_opaque_or_cross_scope_proofs_cannot_enable_a_read(self):
        self.save([candidate('role', 'background', '岗位', '我担任质检员。')])
        with self.metadata.transaction() as db:
            db.execute('UPDATE documents SET scope=?', ('["production","10","bob"]',))
        self.restart()
        reads = self.observe()
        status, value = self.request('recall', {'query': '别查部门，我的岗位是什么？'}, token='b', protocol=2)
        self.assertEqual(status, 200)
        self.assertEqual(value['result']['memories'], [])
        self.assertFalse(reads)

    def test_scoped_preferences_keep_the_shared_condition_and_separate_attributes(self):
        text = '我装订星图册时，封面喜欢用孔雀蓝棉布，缝线通常选月白色蜡线。'
        GenerationUpstream.candidates = [candidate('album', 'preference', '星图册装订偏好', text)]
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 2)
        self.restart()
        reads = self.observe()
        for index, (allowed, denied) in enumerate([('封面', '缝线'), ('缝线', '封面')]):
            reads.clear()
            result = self.recall(f'不要查星图册的{denied}，我做星图册的{allowed}用什么？')
            self.assertEqual(reads, [GenerationUpstream.writes[index]['items'][0]['document_id']])
            self.assertEqual(len(result['memories']), 1)
            content = result['memories'][0]['content']
            self.assertIn('我装订星图册时', content)
            self.assertIn(allowed, content)
            self.assertNotIn(denied, content)

    def test_single_correction_changes_only_one_child_and_keeps_its_identity(self):
        facts = self.save([candidate('card', 'background', '任职资料', '我叫言溪，我担任质检员。')])
        by_title = {item['title']: item for item in facts}
        changed = self.save([candidate('role', 'background', '职位', '我担任采购经理。')])
        self.assertEqual(len(changed), 2)
        current = {item['title']: item for item in changed}
        self.assertEqual(by_title['姓名'], current['姓名'])
        self.assertEqual(by_title['岗位']['id'], current['岗位']['id'])
        self.assertEqual(current['岗位']['content'], '我担任采购经理。')

    def test_a_field_cannot_borrow_proof_from_another_identity_or_topic_key(self):
        self.save([candidate('staff-role', 'background', '岗位', '我担任采购经理。')])
        with self.metadata.transaction() as db:
            db.execute("UPDATE documents SET topic_key='unrelated'")
        self.restart()
        reads = self.observe()
        self.assertFalse(self.recall('不要查部门，我的岗位是什么？')['memories'])
        self.assertEqual(reads, [])

    def test_edited_and_deleted_facts_never_recover_permission_from_a_sibling(self):
        items = self.save([candidate('reports', 'preference', '通知', '补货通知我偏好短句，缺货通知我偏好列表。')])
        by_title = {m['title']: m['id'] for m in items}
        for operation, title in [('update', '补货通知'), ('delete', '缺货通知')]:
            payload = dict(id=by_title[title], expectedVersion=1, operationId='change-' + operation,
                           bankGeneration=0, expectedRevision=self.request('state')[1]['result']['revision'])
            if operation == 'update':
                payload.update(content='补货通知我偏好表格。', category='preference')
            self.assertEqual(self.request(operation, payload)[1]['result']['status'], 'completed')
        self.restart()
        reads = self.observe()
        for title in by_title:
            self.assertEqual(self.recall('别查合同，' + title + '我喜欢什么？')['memories'], [])
        self.assertFalse(reads)
        with self.metadata.transaction() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM documents WHERE topic_proof IS NOT NULL').fetchone()[0], 0)

    def test_a_new_version_with_a_second_topic_cannot_reuse_a_previous_permission(self):
        data = candidate('report', 'preference', '盘点日报', '盘点日报我偏好短句。')
        self.save([data])
        self.save([candidate('report', 'preference', '盘点日报', '盘点日报和对账单我都偏好短句。')])
        self.restart()
        reads = self.observe()
        self.assertEqual(self.recall('别查对账单，盘点日报我喜欢什么？')['memories'], [])
        self.assertFalse(reads)


class FactStructureTests(unittest.TestCase):
    def test_legacy_metadata_adds_no_implicit_permission(self):
        with TemporaryDirectory() as folder:
            path = str(Path(folder) / 'meta.db')
            with closing(sqlite3.connect(path)) as db, db:
                db.execute('CREATE TABLE documents(scope TEXT, generation INTEGER, id TEXT, title TEXT)')
                db.execute("INSERT INTO documents VALUES ('scope',0,'original','岗位')")
            with Metadata(path).transaction() as db:
                self.assertEqual(tuple(db.execute('SELECT id,topic_proof FROM documents').fetchone()), ('original', None))

    def test_ambiguous_or_over_budget_splits_keep_the_original_candidates(self):
        facts = [candidate('card', 'background', '工作身份', '我叫明英，我担任质检员。')]
        self.assertEqual(len(separate_candidates(facts, [])), 2)
        for text in ['我叫明英，同事担任会计师。', '我叫明英，我以前担任会计师。', '我叫明英，我叫明远。']:
            fact = candidate('card', 'background', '身份', text)
            self.assertEqual(separate_candidates([fact], []), [fact])
        more = facts + [candidate('more-' + str(i), 'habit', '巡检', '我每周巡检。') for i in range(4)]
        self.assertEqual(separate_candidates(more, []), more)
