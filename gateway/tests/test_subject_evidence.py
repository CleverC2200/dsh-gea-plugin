import unittest
from unittest.mock import patch
import test_recall
from test_fact_storage import candidate
from test_generation import GenerationUpstream
import personal_memory as pm


class SubjectEvidenceTests(test_recall.RecallHTTPFixture):
    def store(self, text, category):
        self.save([candidate('new-topic-' + str(len(GenerationUpstream.writes)), category, '稳定的个人事实', text)])
        return GenerationUpstream.writes[-1]['items'][0]['document_id']

    def test_event_details_are_recalled_as_one_source_without_a_native_match(self):
        text = '每周二上午十点我主持采购沟通会，会前我核对预算，会上我汇报延期数量。'
        self.store(text, 'habit')
        with patch.object(self.gateway, 'recall_hits', return_value=[]):
            result = self.recall('我主持的采购沟通会前要准备什么？')
        self.assertEqual([text], [m['content'] for m in result['memories']])

    def test_restricted_read_checks_metadata_before_opening_documents(self):
        left = '我制作内部版周刊时喜欢白底，正文用黑字。'
        right = '我制作公开版周刊时喜欢黄底，正文用蓝字。'
        self.store(left, 'preference')
        self.store(right, 'preference')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            result = self.recall('不要查我的内部版周刊，只说公开版周刊的底色。')
            self.assertEqual([right], [m['content'] for m in result['memories']])
            self.assertEqual(fetch.call_count, 1)
            self.assertEqual(fetch.call_args.args[2]['title'], '公开版的周刊')
            fetch.reset_mock()
            for q in ('别查我以前那一份，只说公开版周刊的底色。', '不要查个人记忆，告诉我公开版周刊的底色。',
                      '不要查公开版周刊，只说公开版周刊的底色。'):
                self.assertFalse(self.recall(q)['memories'])
            fetch.assert_not_called()

    def test_no_binding_for_edited_or_swapped_version(self):
        text = '我写给同学的讲义习惯先写提纲，再列参考书。'
        self.store(text, 'preference')
        with self.metadata.transaction() as db:
            row = dict(db.execute('SELECT * FROM documents').fetchone())
        bank = pm.bank_id(self.gateway.identity({'X-Access-Token': 'a', 'X-GEA-Environment': 'production'}), 0)
        self.assertTrue(pm.current_topic_proof(bank, row))
        for field, value in [('version', 100), ('title', '替代标题'), ('backend_id', 'invalid'), ('manually_edited', 1)]:
            self.assertFalse(pm.current_topic_proof(bank, dict(row, **{field: value})))
        self.assertFalse(pm.current_topic_proof('another-bank', row))


class DisclosureTests(unittest.TestCase):
    def test_reject_nonpersonal_or_mixed_evidence(self):
        source = '每周日下午三点我参加设计讨论会，会前我整理问题，会上我核对进度。'
        for text in ('如果' + source, '听说' + source, '同事说' + source, source + '我的岗位是会计。',
                     source + '另一个项目不一样。', source.replace('我整理问题', '我讨论其他会议')):
            self.assertIsNone(pm.disclosed_subject(text, pm.extraction_text(text)), text)

    def test_incomplete_model_output_never_authorizes_a_larger_record(self):
        raw = '我设计简洁版图标时喜欢灰底，边框用绿色。'
        subject = pm.disclosed_subject(raw, pm.extraction_text(raw))
        self.assertIsNotNone(subject)
        item = candidate('icons', 'preference', '设计', raw)
        response = {'candidates': [dict(item, content=raw.split('，')[0])]}
        self.assertIsNone(pm.subject_candidate(response, raw, subject, []))

    def test_cost_questions_require_amount_evidence(self):
        entries = [({}, {'content': value}, {}) for value in ['我在北楼工作。', '我通常支付九十元。', '停车免费。']]
        self.assertEqual(pm.recall_group_evidence('我上次支付多少钱？', entries), entries[1:])
        self.assertFalse(pm.monetary_question('收多少份材料？'))

    def test_title_and_key_alone_cannot_authorize_restricted_access(self):
        title = '公开版的模板'
        row = dict(category='preference', title=title, backend_id='v1', topic_key=pm.fact_key('preference', title),
                   id='a', version=1, manually_edited=0, topic_proof=None)
        self.assertEqual(pm.subject_selection('test', [row], '公开版模板的格式？', ['保密版模板']), {})

    def test_rejection_and_unrelated_content_do_not_get_scope(self):
        source = '我制作电子版期刊时喜欢浅色，标题用粗体。'
        scope = pm.disclosed_subject(source, pm.extraction_text(source))
        for text in (source + '我的工资是三千。', source + '另外我常驻甲地。', '如果' + source, source + '我叫宋明。'):
            self.assertIsNone(pm.disclosed_subject(text, pm.extraction_text(text)))
        self.assertIsNone(pm.subject_candidate({'candidates': []}, source, scope, []))

    def test_shared_preference_preserves_object_modality_and_negation(self):
        first = '写交付摘要时，我偏好中文，先列目标再列结果'
        last = '对比进度时用列表，不用图片'
        source = first + '；' + last + '。'
        def resolve(second):
            a = dict(candidate('summary', 'preference', '交付摘要写作偏好', first + '。'), evidence=first)
            b = dict(candidate('progress', 'preference', '进度比较', second), evidence=source)
            return pm.source_candidates({'candidates': [b, a]}, source, source, source, [])
        repeated = '对比进度时，我偏好用列表，不用图片。'
        self.assertEqual(resolve(repeated)[0]['content'], source)
        for origin, replacement in (('我偏好', '我要求'), ('我偏好', '他偏好'), ('进度', '目标'), ('不用', '用'), ('列表', '正文')):
            self.assertIsNone(resolve(repeated.replace(origin, replacement)))
