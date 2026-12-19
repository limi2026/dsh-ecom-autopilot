**抖店站点工作要点**

- 商品卡（`site: "douyin"`）：`generate_image` 完成后调 `save_generated_card`；`publish_product` 按主卡 `code` 走「发布相似品」增量上架，成功回写 `update_publish_status(..., status="published", douyinProductId=...)`；**严禁进入 `channel-goods-create` 渠道品页**；`delist_product` 只下架 `cardType === "副卡" && orders === 0 && exposure === 0` 的副卡。
- 带货图文（`site: "douyinNote"`）：打开图文运营页 →「发布图文」→ 切「挂车图文」→ 上传 3~9 张图 → 必填「添加音乐」→ 填标题/正文/话题 → 挂车 `mountProductId` → 发布，成功回写 `update_publish_status(..., status="published", douyinNoteId=...)`；清理只动 `orders === 0 && exposure === 0` 的零曝光图文。
- 带货视频（`site: "douyinVideo"`）：抖店短视频运营页 `https://fxg.jinritemai.com/ffa/content-tool/short-video` → 进入视频发布页/弹窗 → 上传本地视频文件 → 填标题/正文/话题 → 挂载商品卡 `mountProductId` → 发布，成功回写 `update_publish_status(..., status="published", douyinVideoId=...)`；清理只动 `orders === 0 && exposure === 0` 的零播放视频。
- 取数走罗盘 XHR/Fetch JSON（`fetch-metrics` / `fetch-note-metrics` / `fetch-video-metrics`），异常只传 `errors` 熔断，严禁覆盖历史数据。
