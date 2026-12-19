---
name: cleanup-video
description: 抖店带货视频维护清理 SOP（严格防误删：仅允许清理零播放零出单视频）
---

# Skill: 抖店带货视频维护清理 SOP

当 `douyin-video-cleanup.mjs` 在抖店短视频管理页未找到隐藏/删除按钮触发自愈时，按以下红线执行：

1. **防误删绝对硬锁**：
   - 仅允许处理 `orders === 0 && exposure === 0`（零播放零出单）的带货视频；
   - 严禁删除、隐藏或取消挂车任何已出单或有播放量的视频。
2. **复用 Ego (Lite) TaskSpace（`ecom-autopilot`）**，打开抖店短视频管理页：
   `https://fxg.jinritemai.com/ffa/content-tool/short-video-operation?activeTab=management&from=doudian_pc_video_menu`
   按 `douyinVideoId` 或标题定位作品，优先执行「仅自己可见 / 隐藏 / 删除」并确认弹窗。
3. **回写与选择器沉淀**：
   - 完成后调用 `sync_race_metrics` 将该视频置为 `已下架` 并沉淀避坑词；
   - 调用 `update_site_selectors({ site: "douyinVideo", patch: { cleanupActionTexts: [...] } })` 沉淀新按钮文案。
