---
name: publish-note-xhs
description: 小红书千帆静态图文发布 SOP（挂车 / 非挂车自动降级，支持 Script-First 自愈与选择器沉淀）
---

# Skill: 小红书千帆静态图文发布 SOP

当 `xhs-note-publish.mjs` 触发 `needs_fallback`（`stage` 为 `xhs_ark_upload_input` / `xhs_ark_fill_copy` / `xhs_ark_submit`）时，按以下实测流程接手，页面只认千帆，不要套抖店图文规则。

## 0. 入口与任务参数契约（脚本已消费，自愈时按同名字段回填）

- 发布页：`https://ark.xiaohongshu.com/app-note/publisher?source=noteCreation-CreateCard`（`fallbackContext.url` / `CONFIG.publisherUrl` 可覆盖）。
- 复用 Ego (Lite) TaskSpace `ecom-autopilot`，必须在 `ark.xiaohongshu.com` 域内操作。
- 关键入参：`title`（脚本截断到 20 字）、`body`、`hashtags`（≤12 个，自动去 `#`）、`imagePaths`（3~9 张本地图）、`noteType`（`cart` / `organic`）、`productShortTitle`（挂车搜索词，取商品简称）。

## 1. 实测发布步骤

1. **上传图片**：页面有「上传图片」与「上传视频」两个 file input，只认 **accept 含 image 且父级文案为「上传图片」** 的那个（脚本用打分避开视频 input）；3~9 张，等「上传中」消失。
2. **挂车（`noteType === 'cart'`）**：点「添加商品 / 关联商品 / 选择商品」→ 弹窗内按 `productShortTitle` 搜索 → 勾选首个可用商品 → 点「确定 / 添加」。
   - 弹窗出现「暂无商品 / 未找到」或无勾选项时：**点「取消 / 关闭」关掉弹窗并降级为非挂车（organic）发布**，不要卡住、也不要跳过发布。
3. **标题**：`input[placeholder*="填写标题"]`（实测 `填写标题会有更多赞哦`），≤20 字。
4. **正文**：`.ProseMirror` / `[contenteditable="true"][role="textbox"]`，按行拆 `<p>` 写入；话题以 `#标签` 形式追加在正文末尾（正文与话题之间空一行）。
5. **提交**：滚动到「发布 / 发布笔记 / 立即发布」按钮点击，等 3~4 秒落库。

## 2. 结果与失败码（脚本标准输出，自愈后按同样字段回写）

- 成功：`ok: true`、`xhsNoteId`（真实 `note_id`，须同时具备发布成功回执；缺失时返回 `PUBLISH_UNVERIFIED`，严禁占位兜底）、`mountedOk`、`downgradedToOrganic`、`proofImage`。
- `WAITING_AUTH`（`stage: xhs_ark_login`）：千帆未登录，脚本已截二维码到 `authScreenshotPath`，等用户扫码后继续。
- `SELECTOR_MISMATCH`：附带 `snapshot`，按页面实际 DOM 完成步骤并沉淀选择器。

## 3. 回写

```js
update_publish_status({ items: [{ queueId, status: 'published', xhsNoteId, proofImage }] })
```
- `proofImage` 只传纯文件名（如 `proof_xhs_note_pub_xxx.png`），禁止绝对路径。
- 若 `downgradedToOrganic === true`，图文 `noteType` 需同步改为 `organic`（runner 已自动改并落库，自愈接管时别忘了）。
- 与服务端护栏保持一致：话题无违禁词、图数 3~9 且不混入视频。

## 4. 选择器沉淀

```js
update_site_selectors({ site: 'xhsArk', patch: { titleInputs: [...], bodyInputs: [...], publishButtonTexts: [...], mountProductButtonTexts: [...] } })
```
- 脚本当前读取的选择器块是 `xhsArk`（预设里的 `site: "xhsArkNote"` 只是该块的图文别名），**回写一律用 `xhsArk`**，否则下次脚本读不到。
