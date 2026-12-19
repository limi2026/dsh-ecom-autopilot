---
name: fetch-note-metrics
description: 抖店罗盘带货图文数据同步 SOP（XHR 优先 + 异常熔断不覆盖）
---

# Skill: 罗盘带货图文数据同步 SOP

当 `douyin-note-metrics.mjs` 遇到罗盘接口字段变更或登录失效时，按以下规则自愈：

1. **复用 Ego (Lite) TaskSpace（`ecom-autopilot`）**，打开罗盘图文分析页：
   `https://compass.jinritemai.com/shop/graphic/graphic-analysis?data_type=23&from_page=%2Fffa%2Fcontent-tool%2Fimage-text-operation&from=doudian_pc_graphic_menu`
2. **异常熔断铁律**：若页面跳登录/验证码或数据未加载成功，只调用 `sync_race_metrics({ taskId, records: [], errors: ["..."] })` 触发熔断，**严禁将空页面误写为 0 曝光**。
3. **XHR JSON 取数回写**：优先从网络响应提取每篇图文的 `douyinNoteId`、`exposure`（曝光/观看）、`clicks`（商品点击）与 `orders`（成交订单），调用 `sync_race_metrics` 回写并同步调用 `update_site_selectors({ site: "douyinNote", patch: { xhrAnalyticsUrlHints: [...] } })`。
