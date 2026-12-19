---
name: publish-note
description: 抖店带货图文发布挂车 SOP（支持 Script-First 自愈与选择器沉淀）
---

# Skill: 抖店带货图文发布挂车 SOP

当 `douyin-note-publish.mjs` 遇到页面改版或选择器未命中触发自愈时，按以下实测流程与红线完成剩余步骤：

1. **复用 Ego (Lite) TaskSpace（`ecom-autopilot`）**，打开抖店图文运营页：
   `https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=creation&from=doudian_pc_graphic_menu`
2. **实测发布挂车步骤（严禁套用商品卡规则，且抽屉内点击前务必 `scrollIntoView`）**：
   - 点击「发布图文」打开弹窗 → 切「挂车图文」→ 上传 3~9 张图（`.material-upload-button input[type=file]`）；
   - 先「选择商品」勾选 `input[type=radio][value="<mountProductId>"]` 并点最上层抽屉 `.auxo-drawer-open:last-child` 的「确定」；
   - 再「添加音乐」（若推荐为空切「更多」选 `.name-mHgznj` / `div.title-MpMIBp` → 点最上层抽屉「确定」，严禁点抽屉右上角 `×` 否则会关掉父弹窗）；
   - 最后填写/恢复标题、正文（`.editor-kit-container[contenteditable="true"]`）、`#话题` 与小黄车标题（防止平台 AI 覆盖正文），滚动到「发布」提交。
3. **回写与选择器沉淀（务必使用脚本消费的标准键名）**：
   - 发布成功后调用 `update_publish_status` 回写 `status: "published"`、真实 19 位 `douyinNoteId` 与**纯文件名** `proofImage`（如 `proof_note_xxx.png`，勿传绝对路径）；
   - 调用 `update_site_selectors({ site: "douyinNote", patch: { entryButtonTexts, graphicTypeTexts, imageFileInputs, titleInputs, bodyInputs, mountProductButtonTexts, musicTrackSelectors, publishButtonTexts } })` 沉淀标准键名，确保下次 0-Token 命中。
