---
name: publish-product-xhs
description: 小红书千帆商品上架 SOP（两步表单 + SKU 全行价格库存 + 智能类目，支持自愈与选择器沉淀）
---

# Skill: 小红书千帆商品上架 SOP

当 `xhs-product-publish.mjs` 触发 `needs_fallback` 时按本流程接手。千帆上架是**两步表单**，与抖店「发布相似品」完全不同，禁止套用抖店步骤。

## 0. 入口与任务参数契约

- 创建页：`https://ark.xiaohongshu.com/app-item/good/create`（`CONFIG.createUrl` 可覆盖）。
- 关键入参：`title`、`price`（发布价）、`minPrice`（底价，脚本取 `price || minPrice`，本地硬锁 `assertFloorPrice` 已拦低于底价的价）、`stock`、`mainImagePaths`（≤5 张）、`mainVideoPath`（可选）、`specItems[]`（`{ color, model, price, stock, imagePath }`，按顺序对应 SKU 行）。

## 1. 实测上架步骤

1. **第一步：主图 + 标题 + 类目**
   - 点「上传图片」走千帆两层图片选择器（本地上传 → 确认）。
   - 标题必须用**真实键盘输入**（`typeIntoTaggedInput`）写进 `input[placeholder^="系统已自动在商品标题前拼接品牌名称"]`，否则 Vue 表单不校验、AI 类目不出结果。
   - **60单位上限**：中文按1、ASCII半角按0.5计数；先读 `.input-maxlength`，仅凭字符数会判断错。过长时缩短或先输入简短且事实准确的识别词，进第二步再复核最终合规标题，不能让超限错误留存提交。调度器可用 `arkTitle` 提供审核后的千帆标题，保留主任务标题不失真。
   - 点「商品类目」触发识别，读 `.selected-categories .categories` 的完整类目并确认超限错误和『请选择商品类目』消失（最多18s）；标题框本身一直能显示『已选类目』，不能只看这两个字。
   - 点「信息已确认，下一步」，等第二步完整表单出现（以「提交商品」按钮可见为准，最多 25s）。
2. **第二步：主图视频 / 详情图 / SKU**
   - 主图视频：只认 `input[type=file][accept*=".mp4"]`（或父级文案「上传视频 / 主图视频」），传完等「转码中」消失。
   - 详情图：点「从商品主图填入」一键同步，不再逐张上传。
   - SKU 输入先查品牌、选『无品牌』，等描述增强结束。用真实页面点击核对已勾选的 `颜色分类`、`手机型号`，避免 `.d-checkbox:has-text("手机型号")` 匹配到『适用手机型号』。新版仅给第一组规格类型开放规格图；在颜色分类块点『添加规格图』并确认提示。逐个新增独立规格值后验证组合行，避免逐字键入又反复添加造成词条拼合。
   - SKU 表：表头或数据可能在同一个 Ant 嵌套表；使用 `[data-eap-sku-row]` 按实际行读取价格和库存，**逐行（含最后一行）**读回数值并检查整数库存和底价。颜色规格图展示于 `.main-spec-image-wrapper`，按颜色映射上传、确认无上传错误。正常保存成功页、审核中和实际ID三证核验。
3. **提交**：点「提交商品 / 发布商品 / 提交并上架 / 上架」，3.5s 后检查是否弹出「请填写… / 不能为空 / 提交失败」校验文案。

## 2. 结果与失败码

- 成功：`ok: true`、`xhsProductId`（真实商品 ID，依次取发布接口/URL/「审核中」列表按标题反查；无真实 ID 时严禁占位兜底，直接返回 `PUBLISH_UNVERIFIED`）、`videoUploaded`、`specImagesUploaded`、`fillRes{ filledPrices, filledStocks, rows }`、`proofImage`。
- `MISSING_FIELDS`（`xhs_product_preflight`）：缺标题 / 主图。
- `WAITING_AUTH`（`xhs_ark_product_login`）：千帆未登录，先把二维码截图发给用户。
- `SELECTOR_MISMATCH`：`xhs_ark_product_step1_next`（标题长度/主图/类目没过）、`xhs_ark_product_form`（第二步表单没出来）、`xhs_ark_product_submit`（找不到提交按钮）、`xhs_ark_product_submit_validation`（附平台校验原文）。
- `PUBLISH_NOT_CONFIRMED`（`xhs_ark_product_verify`）：未检测到上架成功回执，先确认页面是否仍停留创建页或校验未过。
- `PUBLISH_UNVERIFIED`（`xhs_ark_product_verify`）：已有成功回执但未捕获到真实商品 ID，从商品管理「审核中」列表按标题补齐真实 ID 后回写。
- `RUNTIME_ERROR`：脚本异常，按 `snapshot` 继续。

## 3. 回写

- 上架成功后把 `xhsProductId` 写回商品档案（runner 已自动写 `profile.xhsProductId` 与 `profile.platform = 'xhs'`）；手工补写用 `upsertProfile`。
- 售价严禁低于 `profile.minPrice`；SKU 价格逐项核对，脚本只按行序写入。

## 4. 选择器沉淀

```js
update_site_selectors({ site: 'xhsArk', patch: { titleInput: [...], shortTitleInput: [...], nextStepButton: [...], categoryAutoDetect: [...], skuPriceInput: [...], skuStockInput: [...], submitButton: [...], newProductIdSource: [...] } })
```
类目识别失败优先检查「标题是否真键盘输入 + 主图是否上传成功」，不要把等待时间当成选择器问题。
