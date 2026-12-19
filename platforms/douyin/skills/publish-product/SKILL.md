---
name: publish-product
description: 原子指令 publish_product：通过 Ego (Lite) 按主卡资料编码点击「发布相似品」（在确认弹窗中显式勾选「发布相似品」、严禁误发渠道品）并增量替换新主图/标题，强制随机节律与单日熔断，遇登录或验证立即返回 waiting_auth 支持逐条断点续跑。
---

# publish_product · 抖店发布相似品增量上架 SOP

## 1. 前置检查与断点续跑
1. 复用常驻 Ego (Lite) TaskSpace（`ecom-autopilot`）：先调用 `listTaskSpaces()` 查找同名空间，按 `ownership` 选择 `claimTaskSpace(id)`（user）或 `takeOverTaskSpace(id)`（agentDelegatedToUser）或 `taskSpace(id)`（agent），严禁因同名冲突新建空间；接管后若 `task.pages()` 为空，从 `task.tabs()` 中 `adopt()` 已有抖店标签页。
2. 调用 `get_pending_tasks(command="publish_product")` 拉取任务单 `taskId`、`contextRefs.queueIds`、`checkpoints` 与 `jitterSec`（默认 `[15, 45]` 秒）。
3. **逐条断点续跑**：跳过 `checkpoints[queueId] === "published"` 的已完成条目，仅处理 `queued` / `waiting_auth` / `ready` 条目。
4. 调用 `get_product_archive()` 核对每条待发车副卡的 `parentId` 主卡资料编码 `code` 与价格底线 `minPrice`，确认售价 `>= minPrice`；核对标题长度**严禁超过 60 平台字符单位**（中文=2单位，英文/数字=1单位，即最多 30 汉字）。

## 2. Ego (Lite) 「发布相似品」增量替换 SOP（严禁发布为渠道品！）
通过 `ego-browser nodejs` 操作抖店商家后台商品列表页（`https://fxg.jinritemai.com/ffa/g/list`）：
1. 调用 `update_publish_status` 将当前 `queueId` 标记为 `publishing`。
2. 在抖店商品管理页搜索主卡 `BaseProfile.code` 定位基准主卡（点击「查询」）。
3. 点击该商品操作栏的 **「发布相似品」**。
4. **【极重要红线 · 防止误发渠道品】**：
   - 点击「发布相似品」后会弹出 **「请确认要进行的操作」** 弹窗，该弹窗包含两个卡片选项：**默认选中下方的「设置渠道品」**！
   - **必须先点击上方的「发布相似品」选项卡片**，确认其变为选中态（而非「设置渠道品」）后，**再点击「确定」**！
   - 若跳转后的新标签 URL 包含 `channel-goods-create` 或标题为「销售渠道创建 / 新建渠道品」，说明误入了渠道品流程，**必须立即关闭该标签页并中止**，严禁将普通商品卡发布为渠道品！
5. **在普通商品编辑页仅做增量替换**：
   - 替换商品标题为 `queueItem.title`（确保 ≤ 60 平台字符单位，且无「避开零曝光词」等内部指令）；
   - 替换第 1 张主图为 `queueItem.image`（必须是真实 PNG/JPG 文件，优先使用 `input[type="file"][accept*="image"]` 上传，避开页面上的空 `accept=""` 隐藏 input）；
   - 如售价有调整，仅修改对应 `skuBind` 规格价格（且严禁低于 `minPrice`）。
6. 点击「发布商品 / 提交商品」提交发布，从跳转结果或列表接口捕获抖店真实商品 ID（`douyinProductId`）。
7. 立即调用 `update_publish_status` 回写 `status: "published"` 与 `douyinProductId`（自动同步更新 `BaseProfile.code` 防重复发车并写入赛马榜）。

## 3. 人工接管断点（`waiting_auth` · 优先扫码截图）
- 任一步骤检测到跳转登录页、扫码弹窗、短信验证或滑块风控时：
  1. **立即停止操作，严禁重试死循环**；
  2. **优先切到「扫码登录」并截图**：点击页面的「扫码登录」标签/图标，调用 `page.screenshot({ path: "/Users/cz/.dsh/ecom-autopilot/plugin/data/uploads/auth_qr_<timestamp>.png" })` 截下二维码，并记录当前完整登录 URL；
  3. 调用 `update_publish_status` 回写 `status: "waiting_auth"`，同时传入 `authImage`（截图文件名）与 `authUrl`（登录页完整链接），并在对话里直接把二维码截图发给用户扫码（若该页不支持扫码登录，则直接给出可点击的登录页链接）；
  4. 保持当前 Ego (Lite) TaskSpace 窗口打开，待用户扫码/登录后一键续跑。

## 4. 防风控节律与元素树策略
- 批量发布多条商品卡时，两条之间强制等待随机抖动间隔 **15~45 秒**。
- 优先使用 `page.snapshot()` 精简交互元素树与固定选择器脚本（Script-First）；仅页面改版定位失败时才截图并自愈，完成后调用 `update_site_selectors` 回写新选择器（严禁把渠道品 `channel-goods-create` 选择器写入 `selectors.json`）。
- 禁止触碰单日上架上限，触发 `DAILY_QUOTA_EXCEEDED` 时立即中止本轮发车。
