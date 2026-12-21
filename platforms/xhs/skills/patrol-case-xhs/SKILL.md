---
name: patrol-case-xhs
description: 小红书参考案例巡检 SOP（千帆搜索运营热词 → 高赞挂车商品笔记候选进「资产 → 案例」待选，noteId/sourceUrl 去重）
---

# Skill: 小红书参考案例巡检 SOP（千帆热词版）

当 `xhs-patrol.mjs` 失败或候选质量不佳时按本流程接手。巡检产出只进「资产 → 案例」的**待选**池，不直接进入复刻。
**不再走用户端 `www.xiaohongshu.com` 搜索页**（易触发登录弹窗/验证码），全程在千帆商家后台页内同源调用只读接口。

## 0. 入口与参数契约

- 页面：`https://ark.xiaohongshu.com/app-note/hot-word/v2`（搜索运营 → 社区热搜词）
- 入参：`keyword`（可选；限定/过滤热词，空=自动双路选词）、`sellingPoints[]`（当前商品卖点，由 runner 取 `baseProfiles[0].sellingPoints` 传入）、`minLikes`（默认 100）、`limit`（卡片候选上限，默认 18）、`finalLimit`（最终精选入库上限，默认 3）、`maxKeywords`（默认 6）、`notesPerKeyword`（每词取几条，默认 3）、`existingUrls[]` / `existingNoteIds[]`（去重）。

## 1. 实测接口契约（全部为千帆同源 `POST`，`credentials: 'include'`）

1. **选词**：`POST /api/edith/keyword/list/v2`
   - body：`{ pageSource:5, firstCategoryId:"", secondCategoryIdList:[], onlyRelatedItemOwn:false, queryGroup, pageNo:1, pageSize:50, sortOrders:[] }`
   - `queryGroup`：`5`=推荐、`2`=热搜词、`4`=蓝海词、`1`=飙升词（四组按 `keywordId` 合并去重）
   - 只用 `relatedItemCnt > 0` 的词（必须挂得上店内商品）
   - **双路宽召回（热词不再要求必须含卖点词）**：把 `sellingPoints` 扩展成同义/近似词（如「勃艮第红」→ `勃艮第红/勃艮第酒红/勃艮第酒红色/勃艮红/酒红/酒红色`），热词分两路：① 卖点词路（关键词命中任一卖点词，高权重）；② 泛词路（其余高热/高成交品类机型词，如 `手机壳18promax`）。卖点词路取一半配额（`ceil(maxKeywords/2)`），其余给泛词路，避免漏掉「泛词下封面就是酒红色」的优质案例
   - 打分：`score = ln(goodsNoteDgmv7dIndex+1) + ln(searchQv7d+1) - 0.5·ln(searchKeywordOw+1)`，各路降序后合并取 Top `maxKeywords`（默认 6）
   - 关键字段：`keyword`、`keywordId`、`searchQv7d`、`searchQv7dRatio`、`goodsNoteDgmv7dIndex`、`searchKeywordOw`、`relatedItemCnt`、`relatedItems[]`
2. **取参考笔记**：`POST /api/edith/keyword/note/list`
   - body：`{ keywordId, noteQueryGroup:2, isOnlyCurSeller:false, pageSize:30, pageNo }`
   - `noteQueryGroup: 2` = **商品笔记**（实测 100% `haveGoodsSeller:true`）；其他值=普通笔记，不要用
   - 最多翻 `pagesPerKeyword`（默认 2）页，过滤 `likeCount >= minLikes`，按点赞降序取每词 Top `notesPerKeyword`
   - 字段：`id`（真实 noteId）、`title`、`image`、`likeCount`、`type`（1 图文 / 2 视频）、`haveGoodsSeller`、`userNickName`、`createTime`、`xsec_token`
3. （可选）`POST /api/edith/keyword/item/list`：`itemQueryGroup:1` 店内商品 / `2` 同行商品，`sortOrders:[{field:"imp"|"dgmv",sortOrder:1}]`。

> 千帆热词页**不提供实况（Live Photo）标识**，不得伪造 `isLive`；筛选条件为「挂车商品笔记 + 点赞阈值」。
>
> **只收录第一张图是实况的图文**（本系统专注实况图文 RSI）：`type=2` 的视频笔记在卡片阶段直接排除；详情补全后校验 `liveMedia[0].isLive && liveMedia[0].video`，静态图文（首图非实况）与首图实况视频未下载成功的一律跳过并记入 `skipped`（`video / notLiveFirst / detailFailed`），不再用卡片级数据兜底入库。

4. **详情补全 = 复用手工添加同一条链路**（runner 调 `scripts/fetch-viral-case.mjs`，不另写解析）：
   - 对去重后的候选逐条带 `xsec_token` 打开 `https://www.xiaohongshu.com/explore/<noteId>?xsec_token=<token>&xsec_source=pc_ark`（只读，runner 内顺序执行、单条限速 0.6~1.2s）；
   - `fetch-viral-case.mjs` 负责从 `__INITIAL_STATE__` 取 `desc / tagList / imageList / interactInfo / user`，**从 `imageList[].stream` 提取实况视频 URL 并把全部图片与 `liveMedia[].video`（_live.mp4）下载到 `uploadsDir`**，与「粘贴链接手工添加」产出完全一致；
   - 落库字段与手工案例一致：`images`（本地 jpg 文件名）、`liveMedia[{image,video,isLive}]`、`hasLivePhoto`、`imageUrl`、`body`（去话题清洗）、`hashtags`、`comments`、`stats{likes,collects,comments,shares}`、`refStats`、`sourceText`、`detailFetched`；
   - **首图视觉核验（取代原来的文本卖点硬门槛）**：对首图本地文件优先调用现有视觉模型（`evaluateCaseCoverWithLlm`，走 `getDshCtx()`，输出 `colorMatch/clarity/styleScore/promoBadge`），模型不可用时降级本地 `sips` 转 BMP 的 HSV 主色分析（`analyzeCaseCoverLocal`，与卖点颜色对比）；`colorMatch < 55` 或命中促销角标记入 `skipped.visualMismatch / promo` 跳过。标题/正文/话题的卖点文本只作为相关性加分，不再一票否决
   - **排除促销爆款**：标题/正文/话题命中 `清仓/秒杀/折扣/特价/9.9/买一送一/领券/羊毛...` 的跳过并计入 `skipped.promo`
   - 单条失败计入 `skipped.detailFailed`（不再用卡片级数据兜底入库）；遇登录墙停止后续详情抓取。

## 2. 输出契约（`candidates[]`，runner 落 `viralRefs`）

```json
{
  "noteId": "6adcb36100000000330207ae",
  "title": "是的‼️买波漾壳还送防尘收纳袋哦～",
  "keyword": "手机壳18promax",
  "keywordId": "40625cc48c7fc909886e5cd5d92d3ddf",
  "likes": 5422,
  "type": "图文",
  "noteType": "image",
  "author": "Cherry壳作社",
  "createTime": "2026-10-24 21:32:17",
  "haveGoodsSeller": true,
  "cover": "http://ci.xiaohongshu.com/...?imageView2/2/w/1080/format/jpg",
  "sourceUrl": "https://www.xiaohongshu.com/explore/6adcb36100000000330207ae",
  "keywordMetrics": { "searchQv7d": 15903, "searchQv7dRatio": 0.598, "gmvIndex": 134860, "ownOw": 28.72, "relatedItemCnt": 1 },
  "relatedItem": { "id": "6b0e994f7f46d500159006ce", "name": "勃艮第红透明软边壳适用苹果iPhone18promax手机壳", "minPrice": 0 }
}
```

- 结果另带 `keywords[]`、`keywordStats[]`（含 `track: selling|generic`）、`sellingPoints[]`、`sellingTerms[]`、`scannedCount`、`skipped`、`errors[]`。
- runner 对通过硬门槛与视觉核验的候选做**综合精排**：`0.40×首图视觉匹配(颜色/清晰/构图) + 0.20×互动质量(log赞+藏评转率) + 0.25×复刻适配(首图实况+实况图比例+正文+话题) + 0.15×相关性(文本卖点+卖点热词)`，按 `qualityScore` 降序**只取 Top `finalLimit`（默认 3 条）**落库。
- runner 写入案例时置 `platform: "xiaohongshu"`、`patrolStatus: "candidate"`、`stats.likes`、`imageUrl/images[0]`（封面）、`noteId`、`keyword`、`keywordMetrics`、`firstImageLive: true`、`noteType: "image"`、`qualityScore`、`visualColorMatch`、`visualSource`，标签含关键词 + 图文 + 「实况图」+ 「高赞商品笔记」，并按 `sourceUrl` / `noteId` 去重；**视频/首图非实况/首图颜色不匹配/促销爆款一律不落库**，返回 `skipped: { video, notLiveFirst, detailFailed, visualMismatch, promo }` 计数。
- 详情补全复用 §1.4 的 `fetch-viral-case.mjs`（与手工添加同一条链路，本地落盘图片与实况 mp4）；`sourceUrl` 同时用于去重与展示。

## 3. 失败处理

- `WAITING_AUTH`（`xhs_patrol_login`）：千帆未登录，扫码后重跑。
- `PATROL_FAILED` / `errors[]`：单个词失败只记错误继续其他词；全部失败才整体失败，绝不覆盖历史案例。
- 重试前不要高频刷新，单次最多 5 词 × 2 页，词间已有 600ms 间隔。

## 4. 选择器与字段沉淀

- 巡检依赖的是千帆接口字段而非 DOM 选择器；字段变更时更新本 SKILL 与 `xhs-patrol.mjs` 的字段回退（如 `keyword` / `searchKeyword`）。
- 如需补充同行商品对标，可加 `keyword/item/list`（见 §1.3），不要改走用户端接口。
