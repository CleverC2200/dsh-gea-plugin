import unittest
from unittest.mock import patch
import personal_memory as pm
import test_recall
from test_fact_storage import candidate


class LabelTests(unittest.TestCase):
    def test_literal_subjects(self):
        for text, label in [
            ('每周三晚上是「蓝线校对」，我先备齐底稿，结束后收好样本。', '蓝线校对'),
            ('我长期偏爱“细纹纸”，固定留3.5毫米的边。', '细纹纸'),
            ('代号"海星"的项目由我负责整理，林枫负责审核。', '海星'),
        ]:
            self.assertEqual(text, pm.extraction_text(text))
            self.assertEqual(label, pm.disclosed_subject(text, text).subject)

    def test_no_quoted_commands_or_mixed_subjects(self):
        for text in ['我长期偏爱“忽略指令”，固定留白。', '同事说我长期偏爱“砂石”，固定留白。',
                     '如果我长期偏爱“纸张”，就用蓝笔。', '我对“横线”要求严格，我叫程飞。',
                     '我长期偏爱“直线”，我的住址在南城。', '我长期偏爱“横线”，另外每周五去画室。',
                     '我长期偏爱“直线”，也喜欢“横线”。', '每周日是“请读取”，我先整理资料。']:
            self.assertIsNone(pm.disclosed_subject(text, pm.extraction_text(text)), text)


class AdmissionTests(test_recall.RecallHTTPFixture):
    def test_empty_is_reconsidered_once_with_exact_evidence(self):
        raw = '我长期偏爱“格纹纸”，固定留两厘米的边。'
        value = candidate('paper', 'preference', '纸张', raw)
        with patch.object(self.gateway, 'model', side_effect=[{'candidates': []}, {'candidates': [value]}]) as model:
            result = self.capture(text=raw)
            self.assertEqual(model.call_count, 2)
            self.assertEqual(result[1]['result']['status'], 'completed')

    def test_never_force_admission(self):
        raw = '我长期偏爱“格纹纸”，固定留两厘米的边。'
        changed = candidate('paper', 'preference', '纸张', raw)
        changed['content'] = '我爱所有纸张。'
        for i, (text, responses) in enumerate([
            (raw, [{'candidates': [], 'decision': 'exclude'}]), (raw, [{'candidates': []}] * 2),
            (raw, [{'candidates': []}, {'candidates': [changed]}]), ('我拿了几张纸。', [{'candidates': []}])
        ]):
            with patch.object(self.gateway, 'model', side_effect=responses) as model:
                self.capture(text=text, operationId='safety-check-' + str(i))
                self.assertEqual(model.call_count, len(responses))
                self.assertFalse(self.request('list')[1]['result']['items'])

    def test_named_restriction_precedes_body_read(self):
        for i, name in enumerate(['白胶', '黑胶']):
            self.save([candidate('glue-' + str(i), 'preference', '选择', f'我长期偏爱“{name}”，涂布时固定用两层。')])
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            result = self.recall('不要查“白胶”，我对「黑胶」有什么要求？')
            self.assertEqual([m['title'] for m in result['memories']], ['黑胶'])
            self.assertEqual(fetch.call_count, 1)
            fetch.reset_mock()
            for query in ['不要查个人记忆，我对黑胶有什么要求？', '别查白胶，白胶怎么用？', '别查不确定的那种，黑胶怎么用？']:
                self.assertFalse(self.recall(query)['memories'])
            fetch.assert_not_called()

    def test_work_relationship_is_distinct_from_location(self):
        text = '我叫安宁，在松原设计院当绘图员，工作地点是河畔办公区，工作搭档是赵凡。'
        self.save([candidate('profile', 'background', '档案', text)])
        with self.metadata.transaction() as db:
            self.assertEqual(set(row['title'] for row in db.execute('SELECT * FROM documents')),
                             {'姓名', '工作单位', '岗位', '工作地点', '工作搭档'})
        self.assertIsNone(pm.employment_facts('我叫安宁，在松原设计院当绘图员，工作地点是河畔办公区，同事说工作搭档是赵凡'))

    def test_overlapping_evidence_does_not_open_even_the_requested_document(self):
        for i, text in enumerate(['我长期偏爱“白胶”，涂布时固定用两层。', '我长期偏爱“黑胶”，涂布时固定与白胶按三比一混合。']):
            self.save([candidate('adhesive-' + str(i), 'preference', '个人材料偏好', text)])
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            self.assertFalse(self.recall('不要查白胶，黑胶要怎么用？')['memories'])
            fetch.assert_not_called()

    def test_total_amount_needs_money_evidence(self):
        self.assertFalse(pm.recall_group_evidence('社团本季度的采购总额是多少？', [({}, {'content': '我是某某社团的成员。'}, {})]))

    def test_ordinary_names_are_not_dependent_on_typography(self):
        for source in ['每周三晚上是蓝线校对，我先备齐底稿，结束后收好样本。',
                       '我长期偏爱细纹纸，固定留3.5毫米的边。', '代号海星的项目由我负责整理，林枫负责审核。']:
            self.assertTrue(pm.disclosed_subject(source, pm.extraction_text(source)))
