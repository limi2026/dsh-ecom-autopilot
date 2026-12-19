---
name: cleanup-note
description: 抖店带货图文维护清理 SOP（防误删出单/有曝光作品硬锁）
---

# Skill: 抖店带货图文维护清理 SOP

当 `douyin-note-cleanup.mjs` 遇到图文管理页改版时，按以下规则自愈：

1. **复用 Ego (Lite) TaskSpace（`ecom-autopilot`）**，打开抖店图文管理页：
   `https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=management&from=doudian_pc_graphic_menu`
2. **防误删硬锁红线**：只允许隐藏/删除已通过插件本地硬锁校验（`orders === 0 && exposure === 0`）的零表现图文，**严禁触碰任何有曝光或历史出单的作品**。
3. **执行与沉淀**：定位目标 `douyinNoteId` 或标题对应行，优先点击「仅自己可见 / 隐藏 / 删除」并确认，完成后调用 `sync_race_metrics` 回写 `status: "已下架"`，并调用 `update_site_selectors({ site: "douyinNote", patch: { ... } })` 热更新选择器。
