---
name: fetch-video-metrics
description: 抖店罗盘带货视频数据同步 SOP（XHR 优先，异常熔断不覆盖历史数据）
---

# Skill: 抖店罗盘带货视频数据同步 SOP

当 `douyin-video-metrics.mjs` 未从 XHR/Fetch 匹配到播放、商品点击与成交订单触发自愈时，按以下红线处理：

1. **复用 Ego (Lite) TaskSpace（`ecom-autopilot`）**，打开抖店罗盘短视频分析页：
   `https://compass.jinritemai.com/shop/short-video/video-analysis`
2. **数据真实性与熔断红线**：
   - 严禁猜测或编造播放、商品点击与成交订单；
   - 若遇登录失效或安全验证，立即暂停并保留历史赛马榜数据；
   - 优先通过网络层 XHR/Fetch JSON 提取目标 `douyinVideoId`（或标题）对应的 `play_cnt` / `product_click_cnt` / `pay_order_cnt`。
3. **回写与选择器沉淀**：
   - 拿到真实数据后调用 `sync_race_metrics` 传入 `contentType: "video"` 记录；
   - 调用 `update_site_selectors({ site: "douyinVideo", patch: { xhrAnalyticsUrlHints: [...] } })` 沉淀新接口关键字。
