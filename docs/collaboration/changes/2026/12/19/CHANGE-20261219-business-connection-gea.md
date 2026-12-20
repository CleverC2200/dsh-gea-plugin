<!-- collaboration-record
{"kind": "change", "id": "CHANGE-20261219-business-connection-gea", "date": "2026-12-19", "title": "业务只读权限与对话授权分离", "module": "业务工作台", "status": "待发布"}
-->
# 业务只读权限与对话授权分离

0.0.493。按当前登录和页面权限校验业务读取。切换用户或会话时隔离旧数据，区分临时连接故障与权限拒绝。审批、订单提交与保存操作不会由连接重试自动重发。 与 Workbench 0.1.281、GEA 0.0.493 配套发布。
