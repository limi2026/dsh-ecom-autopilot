---
name: fetch-note-metrics-xhs
description: 小红书图文取数 SOP（创作者服务平台同源 XHR + 千帆挂车成交增强，禁止读 Cookie）
---

# Skill: 小红书图文取数 SOP

当 `xhs-metrics.mjs` 失败（`WAITING_AUTH` / `SCRIPT_ERROR`）时按本流程接手。取数只走**页面内同源** `fetch(..., { credentials: 'include' })`，严禁 `Network.getCookies`（AGENTS.md §5.4）。

## 0. 入口与参数契约

- 创作者数据页：`https://creator.xiaohongshu.com/statistics/data-analysis`。
- 千帆后台：`https://ark.xiaohongshu.com`（需已登录的同域页面，脚本会在 TaskSpace 里寻找）。
- 入参：`taskSpaceName`、`enableArkEnrich`（默认 `true`，关掉则不补挂车成交）、`authScreenshotPath/Name`。

## 1. 实测取数链路

1. **登录检查**：URL 含 `/login` 或页面出现「扫码登录 / 登录小红书创作」→ 立即返回 `WAITING_AUTH`（`stage: xhs_creator_login`），把二维码截图给用户。
2. **创作者接口（同源 fetch）**：
   - `/api/galaxy/creator/datacenter/note/analyze/list?page_num=1&page_size=50&sort_by=time&sort_order=desc&type=0`
   - `/api/galaxy/creator/note/user/posted?tab=0&page=0`
3. **DOM 兜底**：两个接口都空时，解析 `tr / [class*="note-item"] / [class*="note-card"]` 行文本（标题 + 数字列），保证 0 记录时不误判为「无曝光」。
4. **千帆增强（可选）**：在已登录的 `ark.xiaohongshu.com` 页内 fetch `/api/edith/data/note/list?page_no=1&page_size=50`、`/api/ark/data/content/note/list?page_no=1&page_size=50`，按 `note_id` 合并 `pay_order_cnt / pay_gmv / goods_click_cnt`。

## 2. 输出记录契约（`records[]`，字段名必须原样传给 `sync_race_metrics`）

| 字段 | 来源 |
| --- | --- |
| `contentType` | 固定 `note` |
| `platform` | 固定 `xhs` |
| `xhsNoteId` / `douyinNoteId` | 笔记 id（两者同值，兼容旧字段） |
| `title`、`publishedAt` | 笔记标题与发布时间 |
| `exposure` | `imp_count / impression / expose_count`（缺失时回退阅读数） |
| `clicks` | `read_count / view_count / click_count` |
| `likes` / `saves` / `comments` | `like_count` / `fav_count·collect_count` / `comment_count` |
| `orders` / `gmv` | 千帆增强字段，无增强时为 0 |

## 3. 回写与熔断

```js
sync_race_metrics({ taskId, records })            // 成功：合并落库
sync_race_metrics({ taskId, records: [], errors: [reason] })  // 失败：只传 errors 熔断，禁止覆盖历史
```
- 取数成功后 runner 会自动调 `claimPublishedXhsNotes` 认领手机端已发、库里仍显示待发布的作品，不要手工重复认领。
- 按载体故障隔离：小红书失败不得影响其他载体已同步的数据。

## 4. 选择器沉淀

```js
update_site_selectors({ site: 'xhsArk', patch: { metricsRowSelector: [...], metricsTitleSelector: [...] } })
```
接口 401/403 优先判登录态；接口返回空列表但页面有数据时，用 DOM 兜底的选择器先顶上，再把命中的行选择器沉淀下来。
