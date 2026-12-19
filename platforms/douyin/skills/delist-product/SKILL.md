---
name: delist-product
description: 原子指令 delist_product：仅下架经本地硬锁放行的连续零曝光零出单副卡商品，严禁下架主卡或历史出单链接，完成后回写已下架并沉淀负向避坑词根。
---

# delist_product · 零曝光副卡止损下架 SOP

## 1. 防误删硬锁前置核验（绝对红线）
1. 调用 `get_pending_tasks(command="delist_product")` 获取任务单 `taskId` 与 `contextRefs.raceIds`。
2. 调用 `get_race_metrics(onlyZeroExposure=true)` 核验候选列表，仅处理同时满足以下全部条件的商品卡：
   - `cardType === "副卡"`（**严禁下架主卡**）；
   - `orders === 0`（**严禁下架任何历史出单商品**）；
   - `exposure === 0`（**严禁下架仍有曝光商品**）；
   - `canDelist === true`（连续零曝光天数达到 `cleanDays` 阈值，默认 7 天）。
3. 凡是不满足以上任一条件的商品，**必须直接跳过**，插件本地硬锁亦会物理拦截（`DELIST_GUARD_BLOCKED`）。

## 2. Script-First · Ego (Lite) 执行下架
在 Ego (Lite) 复用已有 TaskSpace，通过 `ego-browser nodejs` 操作抖店商品管理页：
1. 按 `douyinProductId`（或 `BaseProfile.code`）精确检索目标副卡，二次核对列表行商品 ID 完全一致。
2. 优先使用固定选择器脚本点击「下架」并确认弹窗（仅页面改版时启用精简元素树自愈）。
3. 每条操作间保留 5~15 秒随机间隔；若触发登录失效或验证码，立即暂停并保持窗口打开，待用户验证后继续。

## 3. 状态回写与负向避坑记忆沉淀
仅对真实下架成功的条目调用 `sync_race_metrics`：
```json
{
  "taskId": "<taskId>",
  "records": [
    {
      "id": "<raceMetricId>",
      "baseProfileId": "<副卡id>",
      "exposure": 0,
      "orders": 0,
      "daysZeroExposure": 7,
      "status": "已下架"
    }
  ],
  "errors": []
}
```
插件在回写 `已下架` 时会自动提取该商品失效词根写入 `negativeKeywords` 避坑池，供后续 `generate_image` 自动过滤。
