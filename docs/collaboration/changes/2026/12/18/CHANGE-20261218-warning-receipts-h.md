<!-- collaboration-record
{"kind": "change", "id": "CHANGE-20261218-warning-receipts-h", "date": "2026-12-18", "title": "修复预警执行记录分页与查询回执", "module": "产销协同预警", "status": "待发布"}
-->
# 修复预警执行记录分页与查询回执

0.0.489。修复网关缩短单页时读取不全导致的回执丢失。按续页标志读取完整历史，拦截残缺响应，并为未指定总数的 Cube 查询请求分页总量。
