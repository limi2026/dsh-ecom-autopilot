---
name: fetch-metrics
description: 原子指令 fetch_metrics：通过 Ego (Lite) 优先在网络层拦截 XHR/Fetch JSON 获取已上架商品卡曝光与出单数，遇登录失效或异常仅回传 errors 熔断拒绝覆盖历史数据。
---

# fetch-metrics · 赛马数据 XHR 优先取数 SOP

## 1. 取数前置
1. 调用 `get_pending_tasks(command="fetch_metrics")` 获取任务单 `taskId`。
2. 调用 `get_race_metrics()` 与 `get_product_archive()` 获取所有在投商品卡的 `douyinProductId` / `BaseProfile.code`。

## 2. Script-First · XHR/Fetch 网络层优先取数
在 Ego (Lite) 复用已有 TaskSpace，通过 `ego-browser nodejs` 打开抖店商家后台商品数据/流量诊断页：
1. **严禁靠翻页刮 DOM**；优先通过 `page.cdp("Network.enable")` 监听商品数据列表 XHR/Fetch 响应或 `page.evaluate()` 捕获页面接口返回的原始 JSON。
2. 按 `douyinProductId`（或 `code`）精准映射以下字段：
   - `exposure`（商品卡曝光人数/次数）
   - `orders`（成交单数）
   - `daysZeroExposure`（若 `exposure === 0` 则在上次基础上递增或按后台近 7 天零曝光天数填写；若 `exposure > 0` 则置 `0`）
3. 仅当接口字段名改版或拦截未命中时，才回退到 `page.snapshot()` 精简元素树自愈解析。

## 3. 异常熔断铁律（严禁误判零曝光）
- 若页面跳转到登录页、触发滑块验证码、接口返回非 200 状态码、或返回空数据列表（但插件内明明有在投商品）：
  - **绝对禁止**把曝光和出单写成 `0` 回写！
  - 必须调用 `sync_race_metrics` 仅传 `errors`：
    ```json
    {
      "taskId": "<taskId>",
      "records": [],
      "errors": ["抖店登录失效触发 waiting_auth，已中止覆盖"]
    }
    ```
  - 插件本地代码会触发 `SYNC_ABORTED_ON_ERRORS` 熔断保护，保留全部历史数据，避免误触零曝光下架。

## 4. 正常回写
数据校验完整后调用 `sync_race_metrics({ taskId, records, errors: [] })`，插件将自动重新计算 `优胜加推` / `观察中` / `待下架` 状态并更新赛马榜。

## 5. 店铺商品全量详情增量同步模式（`contextRefs.mode === "sync_products"`）
当任务单的 `contextRefs.mode === "sync_products"` 时：
1. 先调用 `get_product_archive()` 获取当前产品库已有的全部 `code` 与 `douyinProductId`。
2. 在 Ego (Lite) 打开抖店商品管理「售卖中」页（`https://fxg.jinritemai.com/ffa/g/list?tab=onSale`），通过 `/product/tproduct/list?page=<p>&pageSize=20&status=0&check_status=3` 全量翻页扫描全部在售商品（严禁仅刮虚拟滚动 DOM）。
3. **严格只同步产品库缺失商品**：跳过已存在 `code`/`douyinProductId` 的商品（绝不覆写已有档案），默认每次最多同步 **1 条**（支持用户在弹窗通过 `contextRefs.maxImportPerRun` 自定义导入条数，单次上限 **10 条**，超出或未指定按 1 条执行，剩余部分提示用户再次点击「同步」继续下一批）。
4. 对每条缺失商品（间隔 2~4 秒防风控节律），通过 `/product/tproduct/getSchema?product_id=<id>&entrance=edit` 拉取完整详情（标题、类目、品牌、全部主图、主图视频、全部详情图、完整 SKU 规格矩阵、类目属性、卖点），并将所有主图/SKU图/详情图及主图视频（含封面图）按 URL / VID 去重后离线下载至 `/Users/cz/.dsh/ecom-autopilot/plugin/data/uploads/`。
5. **归属与底价规则**：默认落库为 `cardType: "主卡"`、`publishStatus: "published"`、`minPrice` 取该商品所有 SKU 的最低价；**仅写入产品库**（不自动写入赛马榜）。
6. 推荐逐条调用 `import_shop_products({ taskId, products: [one], finalize: false })` 实时落库防中断丢失；全部完成后截取列表网页凭证图，最后调用 `import_shop_products({ taskId, products: [], skippedExisting, remainingNew, proofImage, finalize: true })` 完结任务单。
