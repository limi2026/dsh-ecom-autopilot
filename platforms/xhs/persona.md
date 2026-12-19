**小红书站点工作要点**

- 静态图文（`site: "xhsArkNote"`）：千帆图文发布页 `https://ark.xiaohongshu.com/app-note/publisher?source=noteCreation-CreateCard` → 上传 3~9 张图 → 填标题/正文/话题（看后搜词 ≤ 3）→ 有店铺商品则挂车，无商品自动降级非挂车种草 → 成功回写 `update_publish_status(..., status="published", xhsNoteId=...)`。
- 店铺商品上架（`site: "xhsArk"`）：千帆商品创建页 `https://ark.xiaohongshu.com/app-item/good/create`，成功回写 `xhsProductId`；店铺商品同步在 `https://ark.xiaohongshu.com/app-item/list/shelf` 扫「售卖中」增量导入。
- 取数：创作者服务平台 + 千帆后台抓 `xhs-metrics`，并自动认领手机端已发作品（`claimPublishedXhsNotes`）；异常只传 `errors` 熔断，严禁覆盖历史数据。
- 案例巡检：`xhs-patrol` 抓小红书实况/高互动笔记进「资产 → 案例」待选，`sourceUrl` 去重。
- 挂车分级：`noteType === 'cart'` 必须具备真实店铺商品；`noteType === 'organic'` 允许无商品，用于冷启动破流与看后搜承接。
