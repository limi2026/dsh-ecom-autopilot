---
name: sync-products-xhs
description: 小红书千帆店铺商品同步 SOP（售卖中列表同源 XHR + 主图下载 + 逐条实时落库）
---

# Skill: 小红书千帆店铺商品同步 SOP

当 `xhs-sync-products.mjs` 失败或只同步到部分商品时按本流程接手。同步只做「增量导入」，不覆盖已有档案。

## 0. 入口与参数契约

- 商品列表页：`https://ark.xiaohongshu.com/app-item/list/shelf`（`landingUrl`）。
- 入参：`existingCodes[]`（库里已有的 `code / douyinProductId / xhsProductId`）、`maxImportPerRun`（默认 1，单次上限 10；超出或未指定按 1 执行）、`uploadsDir`（主图落盘目录）、`proofScreenshotPath/Name`。
- 页面内同源 fetch，禁止读 Cookie。

## 1. 实测扫描链路

1. 登录检查：命中「千帆商家登录 / 扫码登录」→ `WAITING_AUTH`（`stage: xhs_ark_sync_login`），先给二维码。
2. 优先接口（POST，`credentials: 'include'`）：
   - `/api/edith/product/search_item_v2`，体 `{ pageNo: 1, pageSize: 40, searchFilter: { buyable: true }, searchOrder: { sortField: 'create_time', order: 'desc' } }`
   - `/api/edith/product/search_item`，体 `{ pageNo: 1, pageSize: 40, buyable: true }`
3. DOM 兜底：接口空时解析列表页 `tr / [class*="table-row"] / [class*="item-row"]`，从行文本提「ID / SPU 编码」「¥价格」「首行标题」「封面 img」。
4. 价格换元：接口返回的价格 `> 500` 视为分，自动 `/100`；规格取 `skus[].specName / variants`，库存取 `stock / baseStockInfos[0].stock`。
5. 主图：按 `imageUrls`（最多 5 张）下载到 `uploadsDir`，文件名 `xhs_prod_<id尾8位>_<序号>_<时间戳>.jpg`；下载失败回退 `001.jpg` 占位。

## 2. 逐条落库契约（脚本用 `__EAP_ITEM__` 逐条吐，runner 实时 `importShopProducts`）

```json
{
  "code": "<千帆商品 id>", "douyinProductId": "<同 id>", "xhsProductId": "<同 id>",
  "platform": "xhs", "title": "≤60 字", "shortTitle": "≤18 字",
  "cardType": "主卡", "publishStatus": "published",
  "mainImages": ["xhs_prod_xxx_1.jpg"], "detailImages": ["..."],
  "specs": [{ "color": "规格名", "model": "型号", "price": 19.9, "stock": 100 }],
  "minPrice": 19.9
}
```
- 最终 `products[]` + `totalScanned` + `remainingNew` + `proofImage`；`remainingNew > 0` 表示店铺还有未同步商品，可再次点「同步」。
- 已存在 `code`（含 `douyinProductId` / `xhsProductId`）一律跳过，不做二次改写。

## 3. 失败处理

- `WAITING_AUTH`（`xhs_ark_sync_login`）：已实时落库的条数不会丢，扫码后继续即可（runner 会提示已落库数量）。
- `SCRIPT_ERROR`（`xhs_ark_sync_main`）：先确认 `maxImportPerRun` 是否过大超时（脚本超时 = `max(240s, 条数 × 20s)`），再核对接口是否改版。

## 4. 选择器沉淀

```js
update_site_selectors({ site: 'xhsArk', patch: { listUrl: '...', productRowSelector: [...], productIdPattern: '...' } })
```
接口全量失效时，用 DOM 行选择器先兜住，并把命中的行选择器、ID 正则沉淀下来供下次 0-Token 命中。
