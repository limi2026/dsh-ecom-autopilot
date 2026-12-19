---
name: patrol-case-xhs
description: 小红书实况/高互动案例巡检 SOP（搜索结果抓候选进「资产 → 案例」待选，sourceUrl 去重）
---

# Skill: 小红书案例巡检 SOP

当 `xhs-patrol.mjs` 失败或候选质量不佳时按本流程接手。巡检产出只进「资产 → 案例」的**待选**池，不直接进入复刻。

## 0. 入口与参数契约

- 搜索页：`https://www.xiaohongshu.com/search_result?keyword=<关键词>&source=web_search_result_notes&type=51`（`type=51` = 图文笔记）。
- 入参：`keyword`（默认取首个商品简称 + 「实况」）、`minLikes`（默认 50）、`limit`（1~20，默认 6~8）、`existingUrls[]`（已入库案例 `sourceUrl`，用于去重）。

## 1. 实测巡检流程

1. 登录检查：命中「扫码登录 / 登录小红书」→ `WAITING_AUTH`（`stage: xhs_patrol_login`），先给二维码截图。
2. 搜索结果卡片（`.note-item` / `[class*="note-item"]`）逐卡解析：
   - `noteId`：链接里 `/explore/<id>` 或 `/discovery/item/<id>`；
   - `url`：拼 `https://www.xiaohongshu.com/explore/<id>?xsec_token=<token>&xsec_source=pc_search`（token 缺失时退回裸链接）；
   - `title`、`coverUrl`（卡片 `img`）、`likes`（「1.2万」按万换算）、`isLive`（卡片含 `live` 类名）。
3. 过滤与排序：去掉 `existingUrls` 已存在项、`likes < minLikes` 项；**实况优先**，其次点赞降序；截断到 `limit`。

## 2. 输出契约（`candidates[]`，runner 落 `viralRefs`）

```json
{ "noteId": "...", "title": "...", "url": "https://www.xiaohongshu.com/explore/...", "coverUrl": "...", "likes": 1200, "isLive": true, "author": "" }
```
- 结果另带 `scannedCount`、`keyword`。
- runner 写入案例时置 `platform: "xiaohongshu"`、`patrolStatus: "candidate"`、标签含「实况图 / 高互动」，并按 `sourceUrl` 去重。

## 3. 失败处理

- `WAITING_AUTH`（`xhs_patrol_login`）：扫码后重跑即可。
- `SCRIPT_ERROR`（`xhs_patrol_main`）：多为搜索结果页改版或触发风控，先降低 `limit` 再重试，切勿高频刷新。

## 4. 选择器沉淀

```js
update_site_selectors({ site: 'xhsArk', patch: { searchResultCardSelector: [...], searchNoteIdPattern: '...' } })
```
- 巡检走的是 `www.xiaohongshu.com`（非千帆），选择器日志里请标注域名，避免和千帆后台选择器混用。
