---
name: publish-video
description: 抖店带货视频发布挂车 SOP（支持 Script-First 自愈与选择器沉淀）
---

# Skill: 抖店带货视频发布挂车 SOP

当 `douyin-video-publish.mjs` 遇到页面改版或选择器未命中触发自愈时，按以下实测流程与红线完成剩余步骤：

1. **复用 Ego (Lite) TaskSpace（`ecom-autopilot`）**，打开抖店短视频运营页：
   `https://fxg.jinritemai.com/ffa/content-tool/short-video`
2. **实测发布挂车步骤（严禁套用商品卡规则，且抽屉内点击前务必 `scrollIntoView`）**：
   - 点击精确入口按钮「单独发布」（`div.singlePublish-OWYaAR`）打开 `[role=dialog]` 发布抽屉；
   - 确认类型为「挂车短视频」；
   - 通过抽屉内隐藏 `input[type=file][accept*="video"]` 直接 `setInputFiles` 上传本地视频（`videoPath`）；
   - **优先挂车再填文案**：先点「选择商品」（`button.auxo-btn-dashed`）勾选 `mountProductId` 并点「确定」（避免输入 `#话题` 弹出的联想下拉遮挡按钮；严禁按 `Escape` 否则会关闭整个抽屉）；
   - 再填标题（`input[placeholder="请输入标题"]`）、小黄车标题（`input[placeholder="请输入小黄车标题"]`）与正文+`#话题`（`div.zone-container.editor-kit-container[contenteditable=true]`），失焦后确认「立即发布」单选，滚动到「发布」提交。
3. **回写与选择器沉淀（务必使用脚本消费的标准键名）**：
   - 发布成功后调用 `update_publish_status` 回写 `status: "published"`、真实 `douyinVideoId` 与**纯文件名** `proofImage`（如 `proof_vid_xxx.png`，勿传绝对路径）；
   - 调用 `update_site_selectors({ site: "douyinVideo", patch: { creationUrl, entryButtonTexts, videoTypeTexts, videoFileInputs, titleInputs, bodyInputs, mountProductButtonTexts, publishButtonTexts } })` 沉淀标准键名，确保下次 0-Token 命中。
