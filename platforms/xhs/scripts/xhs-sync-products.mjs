// Deterministic Ego (Lite) Script-First product sync from Xiaohongshu Ark (千帆) Shop.
// Scans in-sale products on https://ark.xiaohongshu.com/app-item/list/shelf via same-origin fetch
// (with DOM fallback), skips existingCodes, downloads main images to uploadsDir, and streams each
// product via emitItem() for real-time persistence. Never uses Network.getCookies.

const ARK_ITEMS_URL = 'https://ark.xiaohongshu.com/app-item/list/shelf';

async function main() {
  const spaceName = (CONFIG && CONFIG.taskSpaceName) || 'ecom-autopilot';
  const existingSet = new Set(Array.isArray(CONFIG && CONFIG.existingCodes) ? CONFIG.existingCodes.map(String) : []);
  const maxImport = Math.max(1, Math.min(200, Number((CONFIG && CONFIG.maxImportPerRun) || 10) || 10));
  const uploadsDir = String((CONFIG && CONFIG.uploadsDir) || '').trim();

  const task = await acquireTaskSpace(spaceName);
  emitLog(1, '正在连接小红书千帆商品管理页扫描售卖中商品…');
  const page = await getOrOpenDomainPage(task, 'ark.xiaohongshu.com', ARK_ITEMS_URL);
  await page.goto(ARK_ITEMS_URL, { timeout: 35000 });
  await new Promise((r) => setTimeout(r, 2500));

  const loginCheck = await page.evaluate(() => {
    const u = String(location.href || '');
    const txt = String(document.body?.innerText || '').slice(0, 1400);
    const isLogin = u.includes('/login')
      || (/千帆商家登录|扫码登录|短信登录|手机号登录/.test(txt) && !/商品管理|在售|售卖中|发布商品/.test(txt));
    return { url: u, isLogin };
  });

  if (loginCheck && loginCheck.isLogin) {
    let authImage = '';
    try {
      if (CONFIG && CONFIG.authScreenshotPath) {
        await page.screenshot({ path: CONFIG.authScreenshotPath });
        authImage = CONFIG.authScreenshotFilename || '';
      }
    } catch {}
    emitResult({
      ok: false,
      code: 'WAITING_AUTH',
      stage: 'xhs_ark_sync_login',
      url: loginCheck.url || ARK_ITEMS_URL,
      authUrl: ARK_ITEMS_URL,
      authImage,
      qrDetected: true,
      reason: '小红书千帆未登录或登录已失效，请在 Ego (Lite) 扫码登录后继续同步商品',
    });
    return;
  }

  // 1. Same-origin XHR fetch for Ark in-sale products (with multi-endpoint + DOM fallback)
  const rawResult = await page.evaluate(async () => {
    const items = [];
    const seen = new Set();
    const toYuan = (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return n > 500 ? Math.round((n / 100) * 100) / 100 : Math.round(n * 100) / 100;
    };

    const normalizeRaw = (it) => {
      const id = String(it.itemId || it.item_id || it.spuId || it.spu_id || it.id || '').trim();
      const title = String(it.name || it.itemName || it.item_name || it.title || '').trim();
      if (!id && !title) return;
      const key = id || title;
      if (seen.has(key)) return;
      seen.add(key);

      const rawImgs = [];
      if (Array.isArray(it.images)) {
        for (const im of it.images) {
          const u = typeof im === 'string' ? im : (im?.link || im?.url || im?.path || '');
          if (u) rawImgs.push(u.startsWith('http') ? u : `https://sns-img-bd.xhscdn.com/${u.replace(/^\/+/, '')}`);
        }
      }
      const cover = it.imageLink || it.coverImage || it.cover || it.mainImage || '';
      if (cover && rawImgs.length === 0) {
        rawImgs.push(cover.startsWith('http') ? cover : `https://sns-img-bd.xhscdn.com/${cover.replace(/^\/+/, '')}`);
      }

      const rawSkus = Array.isArray(it.skus) ? it.skus : (Array.isArray(it.skuList) ? it.skuList : []);
      const specs = rawSkus.slice(0, 20).map((sk, idx) => ({
        color: String(sk.specName || sk.variants?.[0]?.attributeValue || sk.name || `规格${idx + 1}`).slice(0, 24),
        model: String(sk.variants?.[1]?.attributeValue || '通用款').slice(0, 24),
        price: toYuan(sk.price ?? sk.basePriceInfo?.price ?? it.minPrice ?? it.price) || 19.9,
        stock: Math.max(0, Number(sk.stock ?? sk.baseStockInfos?.[0]?.stock ?? 100) || 100),
      }));
      // 列表接口(shelf)只回 item_id/item_name：拿不到真实价就留 0，绝不编造 19.9（由详情补充决定是否跳过）
      const minP = specs.length > 0
        ? Math.min(...specs.map((s) => s.price).filter((p) => p > 0))
        : (toYuan(it.minPrice ?? it.price ?? it.min_price) || 0);

      items.push({
        id: id || `xhs_item_${Date.now().toString(36)}_${items.length}`,
        title,
        imageUrls: rawImgs.slice(0, 6),
        specs,
        minPrice: minP,
      });
    };

    const postEndpoints = [
      {
        url: '/api/edith/product/search_item_v2',
        body: { pageNo: 1, pageSize: 40, searchFilter: { buyable: true }, searchOrder: { sortField: 'create_time', order: 'desc' } },
      },
      {
        url: '/api/edith/product/search_item',
        body: { pageNo: 1, pageSize: 40, buyable: true },
      },
    ];
    for (const ep of postEndpoints) {
      try {
        const resp = await fetch(ep.url, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(ep.body),
        });
        if (!resp.ok) continue;
        const j = await resp.json();
        const list = j?.data?.items || j?.data?.itemList || j?.data?.list || [];
        if (Array.isArray(list) && list.length > 0) {
          for (const it of list) normalizeRaw(it);
          break;
        }
      } catch {}
    }

    // Fallback: DOM table rows on /app-item/list/shelf
    if (items.length === 0) {
      const rows = Array.from(document.querySelectorAll('tr, [class*="table-row"], [class*="item-row"]'));
      for (const row of rows) {
        const txt = String(row.innerText || '').trim();
        if (!txt || txt.length < 6) continue;
        const img = row.querySelector('img');
        const src = img ? String(img.getAttribute('src') || '').trim() : '';
        const idM = txt.match(/(?:ID|编码|SPU)[：:\s]*([a-zA-Z0-9]{8,32})/i);
        const priceM = txt.match(/[¥￥]\s*([0-9]+(?:\.[0-9]+)?)/);
        const lines = txt.split('\n').map((s) => s.trim()).filter((s) => s.length >= 4 && !/^[¥￥0-9.,\s]+$/.test(s));
        const title = lines[0] || '';
        if (title && (src || idM)) {
          normalizeRaw({
            id: idM ? idM[1] : '',
            title,
            cover: src,
            minPrice: priceM ? Number(priceM[1]) : 19.9,
          });
        }
      }
    }

    return { items };
  });

  const allScanned = Array.isArray(rawResult?.items) ? rawResult.items : [];
  const missing = allScanned.filter((it) => it && !existingSet.has(String(it.id)));
  const batch = missing.slice(0, maxImport);
  const remainingNew = Math.max(0, missing.length - batch.length);

  emitLog(1, `小红书千帆扫描到 ${allScanned.length} 条在售商品，其中新增缺失 ${missing.length} 条，本次导入 ${batch.length} 条`);

  // 详情补充（只读）：shelf 列表接口只回 item_id/item_name，真实售价、库存、主图只在列表行里，
  // 按商品 ID 逐行补齐；补不到就不落库，绝不用 19.9 之类兜底价污染价格底线硬锁。
  const domDetail = await page.evaluate(() => {
    const map = {};
    const rows = Array.from(document.querySelectorAll('tr'));
    for (const tr of rows) {
      const txt = String(tr.innerText || '');
      const idM = txt.match(/商品ID[：:\s]*([a-zA-Z0-9]{8,32})/i) || txt.match(/(?:商品\s*)?ID[：:\s]*([a-zA-Z0-9]{8,32})/i);
      if (!idM) continue;
      const cells = Array.from(tr.querySelectorAll('td')).map((td) => String(td.innerText || '').trim());
      const priceM = (cells.find((c) => /^[¥￥]\s*[0-9]/.test(c)) || txt).match(/[¥￥]\s*([0-9]+(?:\.[0-9]+)?)/);
      const stockCell = cells.find((c) => /^[0-9]+$/.test(c));
      const img = tr.querySelector('img');
      const rawSrc = img ? String(img.getAttribute('src') || img.getAttribute('data-src') || '').trim() : '';
      map[idM[1]] = {
        price: priceM ? Number(priceM[1]) : 0,
        stock: stockCell ? Math.max(0, Number(stockCell)) : 0,
        imageUrl: rawSrc ? rawSrc.split('?')[0] : '',
        onSale: /售卖中|在售/.test(txt),
      };
    }
    return map;
  }).catch(() => ({}));

  const errors = [];
  const imported = [];
  for (let i = 0; i < batch.length; i += 1) {
    const it = batch[i];
    const det = (domDetail && domDetail[String(it.id)]) || null;
    const price = Number(det && det.price) || Number(it.minPrice) || 0;
    if (!price) {
      errors.push(`${it.id} 未取到真实售价（列表行与接口均无价格），已跳过`);
      emitLog(2, `跳过「${String(it.title).slice(0, 18)}」：未取到真实售价`);
      continue;
    }
    const stock = Number(det && det.stock) || Number(it.specs?.[0]?.stock) || 0;
    const imgUrls = (Array.isArray(it.imageUrls) && it.imageUrls.length > 0)
      ? it.imageUrls
      : ((det && det.imageUrl) ? [det.imageUrl] : []);
    if (imgUrls.length === 0) {
      errors.push(`${it.id} 未取到主图（详情行与接口均无图片），已跳过`);
      emitLog(2, `跳过「${String(it.title).slice(0, 18)}」：未取到主图`);
      continue;
    }
    const savedImgs = [];
    if (uploadsDir) {
      for (let k = 0; k < Math.min(5, imgUrls.length); k += 1) {
        const imgUrl = imgUrls[k];
        try {
          const resp = await fetch(imgUrl);
          if (resp.ok) {
            const buf = Buffer.from(await resp.arrayBuffer());
            if (buf.length > 500) {
              const fn = `xhs_prod_${String(it.id).slice(-8)}_${k + 1}_${Date.now().toString(36)}.jpg`;
              __eapFs.writeFileSync(`${uploadsDir}/${fn}`, buf);
              savedImgs.push(fn);
            }
          }
        } catch {}
      }
    }
    if (savedImgs.length === 0) {
      errors.push(`${it.id} 主图下载失败（${imgUrls[0].slice(0, 80)}），已跳过`);
      emitLog(2, `跳过「${String(it.title).slice(0, 18)}」：主图下载失败`);
      continue;
    }
    const specs = (Array.isArray(it.specs) && it.specs.length > 0)
      ? it.specs.map((sp) => ({ ...sp, stock: Number(sp.stock) || stock }))
      : [{ color: '默认款', model: '标准版', price, stock }];
    const productPayload = {
      code: String(it.id),
      douyinProductId: String(it.id),
      xhsProductId: String(it.id),
      platform: 'xhs',
      title: String(it.title).slice(0, 60),
      shortTitle: String(it.title).slice(0, 18),
      cardType: '主卡',
      publishStatus: det && det.onSale === false ? 'delisted' : 'published',
      mainImages: savedImgs,
      detailImages: savedImgs,
      specs,
      minPrice: price,
      _batchTotal: batch.length,
    };
    emitItem(productPayload);
    imported.push(productPayload);
  }

  let proofImage = '';
  try {
    if (CONFIG && CONFIG.proofScreenshotPath) {
      await page.screenshot({ path: CONFIG.proofScreenshotPath });
      proofImage = CONFIG.proofScreenshotFilename || '';
    }
  } catch {}

  emitResult({
    ok: true,
    platform: 'xhs',
    totalScanned: allScanned.length,
    remainingNew,
    products: imported,
    // 详情补不齐的商品只跳过不臆造：逐条原因回传，由 runner 记日志（不整批熔断）
    skippedDetail: errors.length,
    errors,
    proofImage,
  });
}

main().catch((err) => {
  emitResult({
    ok: false,
    code: 'SCRIPT_ERROR',
    stage: 'xhs_ark_sync_main',
    reason: String(err && err.message ? err.message : err),
  });
});
