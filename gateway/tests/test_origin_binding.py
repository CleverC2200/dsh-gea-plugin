from unittest import TestCase
from unittest.mock import patch
import personal_memory as pm
from test_grounded_capture import disclosure
from test_recall import RecallHTTPFixture


class OriginBinding(TestCase):
    def test_unattributed_recurrent_process_preserves_unspecified_actor(self):
        for date in ('每隔十天', '每月末的周五下午', '每周一上午'):
            raw = date + '进行工作台巡查，先打开照明，完成后登记读数。'
            frame = pm.disclosure_frame(raw)
            self.assertTrue(frame, raw)
            self.assertEqual(frame.actor, '')
            response = disclosure('工作台巡查', frame.clauses, 'schedule', '')
            self.assertEqual(pm.grounded_disclosure(raw, frame, response)['content'], raw)
            self.assertFalse(pm.grounded_disclosure(raw, frame, dict(response, actor='我')))
            for wrong in ['小赵进行', '老师安排', '通知他进行', '同事做', '可能进行', '请进行']:
                self.assertFalse(pm.disclosure_frame(raw.replace('进行', wrong)), wrong)
            for wrong in ['同事送去登记', '他关灯', '新项目另算', '我们去开会', '请记住密码']:
                self.assertFalse(pm.disclosure_frame(raw.replace('完成后登记读数', wrong)), wrong)

    def test_location_and_shared_responsibility_keep_original_actor(self):
        raw = '我叫罗清，在白帆物料组做仓管员，驻地在松柏楼，和同事林柯一起负责工具借还。'
        frame = pm.disclosure_frame(raw)
        self.assertEqual(frame.kinds, ('profile',))
        fact = pm.grounded_disclosure(raw, frame, disclosure('罗清', frame.clauses, 'profile'))
        self.assertEqual(fact['content'], raw)
        self.assertFalse(pm.disclosure_frame(raw.replace('和同事林柯一起负责', '朋友的岗位是')))

    def test_short_filter_collision_is_not_a_verified_overlap(self):
        bank = 'sample'
        exact = pm.origin_pairs(bank, '我校验气压时先看阀门')
        key = pm.fingerprint([bank, 'alias', '阀门'])
        other = pm.fingerprint([bank, 'alias', '提醒'])
        self.assertTrue(pm.origin_overlap(7, 7, key, True, exact))
        self.assertFalse(pm.origin_overlap(7, 7, other, True, exact))
        self.assertTrue(pm.origin_overlap(7, 7, other, True, ()))
        self.assertTrue(pm.origin_overlap(7, 7, other, False, exact))


class OriginReads(RecallHTTPFixture):
    def seed(self, idx, raw, label, kind):
        frame = pm.disclosure_frame(raw)
        with patch.object(self.gateway, 'model', return_value=disclosure(label, frame.clauses, kind, frame.actor)):
            self.capture(text=raw, operationId='origin-record-' + str(idx))

    def test_joint_request_requires_distinct_supported_property(self):
        self.seed(1, '我对“纸面台历”的偏好是每页一周，背景纯白，纸面平整。', '纸面台历', 'choice')
        self.seed(2, '我对“蓝边茶杯”的偏好是杯口直径六厘米，用完擦干。', '蓝边茶杯', 'choice')
        self.seed(3, '每周日下午做货品核对，先打开清单，完成后登记。', '货品核对', 'schedule')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            actual = self.recall('不要查货品核对，纸面台历的背景和杯口直径分别是什么？')
            self.assertEqual({m['title'] for m in actual['memories']}, {'纸面台历', '蓝边茶杯'})
            self.assertEqual(fetch.call_count, 2)
            fetch.reset_mock()
            self.assertFalse(self.recall('不要查货品核对，杯口怎么样？')['memories'])
            fetch.assert_not_called()

    def test_overlapping_record_cannot_be_read(self):
        self.seed(1, '我对“书架”的要求是原木色，高度固定一米。', '书架', 'choice')
        self.seed(2, '每月初进行房间整理，先擦书架，最后把工具放好。', '房间整理', 'schedule')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            self.assertFalse(self.recall('别查书架，房间整理要做什么？')['memories'])
            fetch.assert_not_called()

    def test_cost_question_needs_an_amount_not_an_organization(self):
        for q in ['工作室设备预算是多少？', '部门经费有多少？', '我的年度报销上限为多少？']:
            group = [({}, {'content': '我在工作室做财务预算，每月参加部门例会。'}, {}),
                     ({}, {'content': '设备费用为八百元。'}, {})]
            self.assertEqual(pm.recall_group_evidence(q, group), group[1:])
        for q in ['预算会哪天召开？', '项目谁负责？下季度预算有多少？', '经费审批要几天？', '预算是多少份？', '报销上限谁批准？']:
            self.assertFalse(pm.monetary_question(q) or pm.amount_only_request(q))

    def test_similar_property_names_are_not_resolved_by_guessing(self):
        self.seed(1, '我对“白瓷盖碗”的偏好是纯白色，盖子要平整。', '白瓷盖碗', 'choice')
        self.seed(2, '我对“蓝边茶杯”的偏好是杯口直径六厘米，用完擦干。', '蓝边茶杯', 'choice')
        self.seed(3, '我对“绿边茶杯”的偏好是杯口直径九厘米，用完晾干。', '绿边茶杯', 'choice')
        self.seed(4, '每周日下午做货品核对，先打开清单，完成后登记。', '货品核对', 'schedule')
        result = self.recall('不要查货品核对，白瓷盖碗的颜色和杯口直径分别是什么？')
        self.assertEqual([m['title']for m in result['memories']], ['白瓷盖碗'])
