// Deterministic Ego (Lite) Script-First product listing publisher for Xiaohongshu Ark (千帆).
// Entry URL: https://ark.xiaohongshu.com/app-item/good/create
// Calibrated live against Ark 2-step AI product creation wizard (2026-12):
//   Step 1: Click 「上传图片」 -> 「选择图片」 modal -> 「上传本地图片」 -> 「本地上传」 (input.d-upload__input)
//           -> confirm 「本地上传」 -> confirm 「选择图片」 -> ensure modal closed
//           -> real keyboard type 「商品标题」 (triggers Vue validation + AI category detection)
//           -> wait for 「为您智能推荐类目中」 to finish -> click 「信息已确认，下一步」
//   Step 2: Upload main product video (input[type="file"][accept*=".mp4"]), click 「从商品主图填入」 if present,
//           locate SKU header/body tables (规格图 / 售价 / 库存), upload SKU spec image(s),
//           real keyboard type EVERY SKU row's price & stock (including the last SKU), and click 「提交商品」.

const ARK_CREATE_URL = (CONFIG && CONFIG.createUrl) || 'https://ark.xiaohongshu.com/app-item/good/create';

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function typeIntoTaggedInput(page, selector, text) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.scrollIntoView({ block: 'center' });
  }, selector);
  await sleep(150);
  await page.click(selector);
  await page.keyboard.press('Meta+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(String(text), { delay: 10 });
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.blur();
  }, selector);
}

// Reusable uploader for Xiaohongshu Ark's 2-layer image-space picker:
//   Trigger click -> 「选择图片」 modal -> 「上传本地图片」 -> 「本地上传」 modal (input.d-upload__input)
//   -> confirm 「本地上传」 -> ensure newly uploaded images selected -> confirm 「选择图片」 -> ensure closed
async function uploadViaArkImagePicker(page, openPickerFn, filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return false;

  const tagDirectImageInput = async () => page.evaluate(() => {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    inputs.forEach((el) => el.removeAttribute('data-eap-xhs-upload'));
    const imgIn = inputs.find((el) => {
      const acc = String(el.getAttribute('accept') || '').toLowerCase();
      return !(/video|mp4|mov|webm/.test(acc) && !/image|jpg|png|webp/.test(acc));
    }) || inputs[0];
    if (!imgIn) return { found: false };
    imgIn.setAttribute('data-eap-xhs-upload', '1');
    return { found: true, multiple: Boolean(imgIn.multiple) };
  });

  if (typeof openPickerFn === 'function') {
    await openPickerFn();
    await sleep(1600);
  }

  // Click 「上传本地图片」 inside 「选择图片」 modal to open 「本地上传」 modal
  const clickedLocalBtn = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const localBtn = btns.find((b) => /上传本地图片|本地上传/.test(String(b.textContent || '').trim()) && b.offsetParent !== null && !b.disabled);
    if (localBtn) {
      localBtn.click();
      return true;
    }
    return false;
  });
  if (clickedLocalBtn) {
    await sleep(1400);
  }

  const tagged = await tagDirectImageInput();
  if (!tagged || !tagged.found) return false;

  const sel = 'input[data-eap-xhs-upload="1"]';
  let uploaded = false;
  try {
    await page.setInputFiles(sel, filePaths);
    uploaded = true;
  } catch {
    let cnt = 0;
    for (const fp of filePaths) {
      try {
        await page.setInputFiles(sel, [fp]);
        cnt += 1;
        await sleep(500);
      } catch {}
    }
    uploaded = cnt > 0;
  }
  if (!uploaded) return false;

  // Wait for upload progress to finish in 「本地上传」 modal
  for (let w = 0; w < 20; w += 1) {
    await sleep(1000);
    const done = await page.evaluate(() => {
      const txt = String(document.body?.innerText || '');
      const busy = /上传中|正在上传/.test(txt);
      const okBtns = Array.from(document.querySelectorAll('button')).filter((b) => /^(确认|确定)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null);
      const lastOk = okBtns[okBtns.length - 1];
      return !busy && (!lastOk || !lastOk.disabled);
    });
    if (done) break;
  }

  // Step A: Click topmost visible 「确认」 button (for 「本地上传」)
  await page.evaluate(() => {
    const okBtns = Array.from(document.querySelectorAll('button')).filter((b) => /^(确认|确定|完成|使用)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null && !b.disabled);
    const topOk = okBtns[okBtns.length - 1];
    if (topOk) topOk.click();
  });
  await sleep(1400);

  // Step B: If 「选择图片」 picker still has a visible 「确认」/「取消」 button, select top N newly uploaded cards if needed & confirm
  const pickerStillOpen = await page.evaluate(() => {
    const cancelBtn = Array.from(document.querySelectorAll('button')).find((b) => String(b.textContent || '').trim() === '取消' && b.offsetParent !== null);
    return Boolean(cancelBtn);
  });

  if (pickerStillOpen) {
    await page.evaluate((needCount) => {
      const okBtns = Array.from(document.querySelectorAll('button')).filter((b) => /^(确认|确定|使用)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null);
      const topOk = okBtns[okBtns.length - 1];
      const txt = String(document.body?.innerText || '');
      if (/已选择\s*0\s*\//.test(txt)) {
        const imgs = Array.from(document.querySelectorAll('img')).filter((im) => im.offsetParent !== null && im.naturalWidth > 30 && im.closest('[class*="material"], [class*="image"], [class*="card"], [class*="modal"], [class*="dialog"]'));
        for (let i = 0; i < Math.min(needCount, imgs.length); i += 1) {
          imgs[i].click();
        }
      }
      if (topOk && !topOk.disabled) topOk.click();
    }, filePaths.length);
    await sleep(1000);

    // Ensure no lingering modal backdrop intercepts pointer events
    await page.evaluate(() => {
      const cancelBtns = Array.from(document.querySelectorAll('button')).filter((b) => String(b.textContent || '').trim() === '取消' && b.offsetParent !== null);
      cancelBtns.forEach((b) => b.click());
    });
    await sleep(500);
  }

  return true;
}

async function main() {
  const spaceName = (CONFIG && CONFIG.taskSpaceName) || 'ecom-autopilot';
  const rawTitle = String((CONFIG && CONFIG.title) || '').trim();
  const title = rawTitle.length > 30 ? rawTitle.slice(0, 30) : rawTitle;
  const price = Math.max(1, Number((CONFIG && CONFIG.price) || (CONFIG && CONFIG.minPrice) || 19.9));
  const stock = Math.max(1, Number((CONFIG && CONFIG.stock) || 100));
  const mainImagePaths = Array.isArray(CONFIG && CONFIG.mainImagePaths) ? CONFIG.mainImagePaths.filter(Boolean) : [];
  const mainVideoPath = String((CONFIG && CONFIG.mainVideoPath) || '').trim();
  const specItems = Array.isArray(CONFIG && CONFIG.specItems) ? CONFIG.specItems.filter(Boolean) : [];

  if (!title || mainImagePaths.length === 0) {
    emitResult({
      ok: false,
      code: 'MISSING_FIELDS',
      stage: 'xhs_product_preflight',
      reason: '缺少商品标题或主图，无法上架小红书店铺',
    });
    return;
  }

  const task = await acquireTaskSpace(spaceName);
  emitLog(1, '正在打开小红书千帆发布商品页…');
  const page = await getOrOpenDomainPage(task, 'ark.xiaohongshu.com', ARK_CREATE_URL);
  await page.goto(ARK_CREATE_URL, { timeout: 35000 });
  await sleep(2500);

  // 1. Login check
  const loginCheck = await page.evaluate(() => {
    const u = String(location.href || '');
    const txt = String(document.body?.innerText || '').slice(0, 1500);
    const isLogin = u.includes('/login')
      || (/千帆商家登录|扫码登录|短信登录|手机号登录/.test(txt) && !/商品图片|上传图片|切换普通发品|商品标题|基础信息/.test(txt));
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
      stage: 'xhs_ark_product_login',
      url: loginCheck.url || ARK_CREATE_URL,
      authUrl: ARK_CREATE_URL,
      authImage,
      qrDetected: true,
      reason: '小红书千帆未登录或登录已失效，请在 Ego (Lite) 扫码登录后继续上架商品',
    });
    return;
  }

  // 2. Step 1a: Upload main product images via Ark 2-layer image picker
  emitLog(1, `正在上传 ${Math.min(5, mainImagePaths.length)} 张商品主图…`);
  const uploaded = await uploadViaArkImagePicker(
    page,
    async () => {
      await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('button, [role="button"], div, span'));
        const btn = els.find((el) => String(el.textContent || '').trim() === '上传图片' && el.offsetParent !== null);
        if (btn) btn.click();
      });
    },
    mainImagePaths.slice(0, 5),
  );

  // 3. Step 1b: Type title with REAL keyboard events so Ark Vue form validates & triggers AI category detection!
  await sleep(1200);
  emitLog(1, '正在第一步填写商品标题并等待智能识别类目…');
  const taggedTitle = await page.evaluate(() => {
    document.querySelectorAll('[data-eap-xhs-step1-title]').forEach((e) => e.removeAttribute('data-eap-xhs-step1-title'));
    let inp = document.querySelector('input[placeholder*="商品标题"]');
    if (!inp || inp.offsetParent === null) {
      const labels = Array.from(document.querySelectorAll('div, span, label')).filter((el) => String(el.textContent || '').trim() === '商品标题' && el.offsetParent !== null);
      for (const lb of labels) {
        let p = lb.parentElement;
        for (let d = 0; d < 5 && p; d += 1) {
          const cand = Array.from(p.querySelectorAll('input, textarea')).find((el) => el.offsetParent !== null && !el.disabled && !/全流程介绍|填写指南|关键词|搜索/.test(String(el.placeholder || '')));
          if (cand) { inp = cand; break; }
          p = p.parentElement;
        }
        if (inp) break;
      }
    }
    if (!inp) return false;
    inp.setAttribute('data-eap-xhs-step1-title', '1');
    return true;
  });

  if (taggedTitle) {
    try {
      await typeIntoTaggedInput(page, '[data-eap-xhs-step1-title="1"]', title);
    } catch {
      // Fallback: dismiss any lingering modal and retry once
      await page.evaluate(() => {
        Array.from(document.querySelectorAll('button')).filter((b) => String(b.textContent || '').trim() === '取消' && b.offsetParent !== null).forEach((b) => b.click());
      });
      await sleep(500);
      await typeIntoTaggedInput(page, '[data-eap-xhs-step1-title="1"]', title);
    }
    await page.evaluate(() => {
      const lb = Array.from(document.querySelectorAll('div, span')).find((el) => String(el.textContent || '').trim() === '商品类目' && el.offsetParent !== null);
      if (lb) lb.click();
    });

    // Wait up to 14s for 「为您智能推荐类目中」 to complete and 「已选类目」 to appear
    for (let cw = 0; cw < 14; cw += 1) {
      await sleep(1000);
      const catReady = await page.evaluate(() => {
        const txt = String(document.body?.innerText || '');
        const pending = /为您智能推荐类目中|上传图片并完成标题后为您智能识别类目|正在识别类目|类目识别中|请输入商品标题/.test(txt);
        const hasSelected = /已选类目/.test(txt);
        return !pending && hasSelected;
      });
      if (catReady) break;
    }
  }

  // 4. Step 1c: Click 「信息已确认，下一步」 and wait for TRUE Step 2 form (「提交商品」 visible!)
  const nextClicked = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const nextBtn = btns.find((b) => /信息已确认，下一步/.test(String(b.textContent || '').trim()) && b.offsetParent !== null && !b.disabled);
    if (!nextBtn) return false;
    nextBtn.scrollIntoView({ block: 'center' });
    nextBtn.click();
    return true;
  });

  let step2Ready = false;
  if (nextClicked) {
    emitLog(2, '已点击「信息已确认，下一步」，等待完整商品表单加载…');
    for (let w = 0; w < 25; w += 1) {
      await sleep(1000);
      step2Ready = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
        const stillHasNext = btns.some((b) => /信息已确认，下一步/.test(String(b.textContent || '').trim()) && b.offsetParent !== null);
        if (stillHasNext) return false;
        const hasSubmit = btns.some((b) => /^(提交商品|发布商品|提交并上架|上架)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null);
        return hasSubmit;
      });
      if (step2Ready) break;
    }
  }

  if (nextClicked && !step2Ready) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_product_step1_next',
      url: await page.url().catch(() => ARK_CREATE_URL),
      snapshot: snap,
      reason: '第一步点击「信息已确认，下一步」后未进入完整商品表单（请检查标题长度、主图或智能识别类目状态）',
    });
    return;
  }

  // 5. Step 2a: Upload main product video via direct input[type="file"][accept*=".mp4"]
  let videoUploaded = false;
  if (mainVideoPath) {
    emitLog(2, '检测到商品主图视频，正在上传至小红书千帆主图视频槽位…');
    const taggedVid = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
      inputs.forEach((el) => el.removeAttribute('data-eap-xhs-prod-video'));
      const vidIn = inputs.find((el) => {
        const acc = String(el.getAttribute('accept') || '').toLowerCase();
        if (/video|mp4|mov|webm/.test(acc) && !/image|jpg|png/.test(acc)) return true;
        return /上传视频|主图视频/.test(String(el.parentElement?.innerText || ''));
      });
      if (!vidIn) return false;
      vidIn.setAttribute('data-eap-xhs-prod-video', '1');
      if (vidIn.parentElement) vidIn.parentElement.scrollIntoView({ block: 'center' });
      return true;
    });

    if (taggedVid) {
      try {
        await page.setInputFiles('input[data-eap-xhs-prod-video="1"]', [mainVideoPath]);
        videoUploaded = true;
        emitLog(2, '主图视频已提交上传，等待转码完成…');
        for (let vw = 0; vw < 18; vw += 1) {
          await sleep(1000);
          const vidBusy = await page.evaluate(() => /视频上传中|转码中|正在上传/.test(String(document.body?.innerText || '').slice(0, 3500)));
          if (!vidBusy) break;
        }
      } catch (err) {
        emitLog(2, `主图视频上传跳过：${String(err && err.message || err).slice(0, 80)}`);
      }
    }
  }

  // 6. Step 2b: Auto-fill detail images from main images if 「从商品主图填入」 is available
  await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('button, a, span, div'));
    const fillDetailBtn = els.find((el) => String(el.textContent || '').trim() === '从商品主图填入' && el.offsetParent !== null);
    if (fillDetailBtn) fillDetailBtn.click();
  });
  await sleep(600);

  // 7. Step 2c: Locate Ark SKU table (header table + body table) and fill EVERY SKU row's spec image, price & stock!
  const skuTableMeta = await page.evaluate(() => {
    document.querySelectorAll('[data-eap-sku-price], [data-eap-sku-stock], [data-eap-sku-img]').forEach((el) => {
      el.removeAttribute('data-eap-sku-price');
      el.removeAttribute('data-eap-sku-stock');
      el.removeAttribute('data-eap-sku-img');
    });
    const tables = Array.from(document.querySelectorAll('table'));
    let hdrIdx = -1;
    let ths = [];
    for (let i = 0; i < tables.length; i += 1) {
      const curThs = Array.from(tables[i].querySelectorAll('thead th, tr:first-child th')).map((th) => String(th.innerText || '').trim().replace(/\s+/g, ' '));
      if (curThs.some((h) => /售价/.test(h)) && curThs.some((h) => /库存/.test(h))) {
        hdrIdx = i;
        ths = curThs;
        break;
      }
    }
    if (hdrIdx < 0) return { found: false, rows: 0 };
    const specImgCol = ths.findIndex((h) => /规格图/.test(h));
    const priceCol = ths.findIndex((h) => /售价/.test(h));
    const stockCol = ths.findIndex((h) => /库存/.test(h));

    // Body rows may be in the same table OR the immediately following table (Ant/Delight split header+body table)
    let bodyRows = Array.from(tables[hdrIdx].querySelectorAll('tbody tr'));
    if (bodyRows.length === 0 && tables[hdrIdx + 1]) {
      bodyRows = Array.from(tables[hdrIdx + 1].querySelectorAll('tbody tr'));
    }

    let priceTagged = 0;
    let stockTagged = 0;
    let imgTagged = 0;
    bodyRows.forEach((tr, ri) => {
      const tds = Array.from(tr.querySelectorAll('td'));
      if (specImgCol >= 0 && tds[specImgCol]) {
        const trigger = tds[specImgCol].querySelector('.upload-trigger, .upload-anchor, button, svg') || tds[specImgCol];
        if (trigger) {
          trigger.setAttribute('data-eap-sku-img', String(ri));
          imgTagged += 1;
        }
      }
      if (priceCol >= 0 && tds[priceCol]) {
        const pInp = tds[priceCol].querySelector('input');
        if (pInp) {
          pInp.setAttribute('data-eap-sku-price', String(ri));
          priceTagged += 1;
        }
      }
      if (stockCol >= 0 && tds[stockCol]) {
        const sInp = tds[stockCol].querySelector('input');
        if (sInp) {
          sInp.setAttribute('data-eap-sku-stock', String(ri));
          stockTagged += 1;
        }
      }
    });
    return { found: true, rows: bodyRows.length, priceTagged, stockTagged, imgTagged };
  });

  // Upload SKU spec image(s) for each SKU row if specItems has imagePath
  let specImagesUploaded = 0;
  const specImgPaths = specItems.map((s) => s && s.imagePath).filter(Boolean);
  if (skuTableMeta && skuTableMeta.found && skuTableMeta.imgTagged > 0 && specImgPaths.length > 0) {
    emitLog(2, `正在为 ${skuTableMeta.imgTagged} 行 SKU 上传规格图…`);
    for (let ri = 0; ri < skuTableMeta.imgTagged; ri += 1) {
      const imgPath = specImgPaths[ri] || specImgPaths[0];
      const ok = await uploadViaArkImagePicker(
        page,
        async () => {
          await page.evaluate((idx) => {
            const el = document.querySelector(`[data-eap-sku-img="${idx}"]`);
            if (el) el.scrollIntoView({ block: 'center' });
          }, ri);
          await sleep(200);
          await page.click(`[data-eap-sku-img="${ri}"]`);
        },
        [imgPath],
      );
      if (ok) specImagesUploaded += 1;
    }
    if (specImagesUploaded > 0) emitLog(2, `已上传 ${specImagesUploaded} 张 SKU 规格图`);
  }

  // Fill EVERY SKU row's price & stock (including the very last SKU!) with real keyboard input
  emitLog(2, `正在填写全量 ${skuTableMeta?.rows || 1} 行 SKU 售价 ¥${price} 与库存 ${stock}…`);
  let filledPrices = 0;
  let filledStocks = 0;
  if (skuTableMeta && skuTableMeta.found) {
    for (let ri = 0; ri < skuTableMeta.priceTagged; ri += 1) {
      const rowPrice = Number(specItems[ri]?.price || price);
      try {
        await typeIntoTaggedInput(page, `[data-eap-sku-price="${ri}"]`, String(Math.max(1, rowPrice)));
        filledPrices += 1;
      } catch {}
    }
    for (let ri = 0; ri < skuTableMeta.stockTagged; ri += 1) {
      const rowStock = Number(specItems[ri]?.stock || stock);
      try {
        await typeIntoTaggedInput(page, `[data-eap-sku-stock="${ri}"]`, String(Math.max(1, rowStock)));
        filledStocks += 1;
      } catch {}
    }
  }

  if (!uploaded && !step2Ready) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_product_form',
      url: await page.url().catch(() => ARK_CREATE_URL),
      snapshot: snap,
      reason: '未能定位到小红书千帆商品表单（第一步上传图片未触发或类目未识别）',
    });
    return;
  }

  // 8. Install fetch/XHR publish-response sniffer before submit (capture real created product ID)
  await page.evaluate(() => {
    if (window.__eapXhsProdPubHooked) return;
    window.__eapXhsProdPubHooked = true;
    window.__eapXhsProdPub = { ids: [], toasts: [], reqs: [] };
    const pickId = (j) => {
      if (!j || typeof j !== 'object') return '';
      const cands = [
        j.product_id, j.productId, j.goods_id, j.goodsId, j.item_id, j.itemId, j.spu_id, j.spuId,
        j.data && (j.data.product_id || j.data.productId || j.data.goods_id || j.data.goodsId || j.data.item_id || j.data.itemId || j.data.spu_id),
        j.data && j.data.data && (j.data.data.product_id || j.data.data.productId || j.data.data.goods_id || j.data.data.goodsId || j.data.data.item_id),
      ];
      for (const c of cands) {
        const s = String(c || '').trim();
        if (s.length >= 8 && /^[a-zA-Z0-9_-]+$/.test(s)) return s;
      }
      return '';
    };
    const of = window.fetch;
    window.fetch = async function patchedFetch(...args) {
      const res = await of.apply(this, args);
      try {
        const arg = args[0];
        const url = String((arg && arg.url) || arg || '');
        if (/product|goods|item|create|publish|submit/i.test(url) && !/list|search|query|render|meta|config/i.test(url)) {
          const clone = res.clone();
          const j = await clone.json().catch(() => null);
          const pid = pickId(j);
          window.__eapXhsProdPub.reqs.push({ url: url.slice(0, 120), status: res.status, productId: pid, code: j && j.code });
          if (pid) window.__eapXhsProdPub.ids.push(pid);
        }
      } catch {}
      return res;
    };
    const oOpen = XMLHttpRequest.prototype.open;
    const oSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function patchedOpen(method, url, ...rest) {
      this.__eapUrl = String(url || '');
      return oOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function patchedSend(...args) {
      this.addEventListener('load', function onLoad() {
        try {
          const url = String(this.__eapUrl || '');
          if (/product|goods|item|create|publish|submit/i.test(url) && !/list|search|query|render|meta|config/i.test(url)) {
            let j = null;
            try { j = JSON.parse(this.responseText || 'null'); } catch {}
            const pid = pickId(j);
            window.__eapXhsProdPub.reqs.push({ url: url.slice(0, 120), status: this.status, productId: pid, code: j && j.code });
            if (pid) window.__eapXhsProdPub.ids.push(pid);
          }
        } catch {}
      });
      return oSend.apply(this, args);
    };
    try {
      const mo = new MutationObserver(() => {
        for (const el of Array.from(document.querySelectorAll('[class*="message"], [class*="toast"], [role="alert"]'))) {
          const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
          if (t && t.length <= 60 && /商品发布成功|发布成功|提交成功|发布失败|提交失败|请/.test(t) && !window.__eapXhsProdPub.toasts.includes(t)) {
            window.__eapXhsProdPub.toasts.push(t);
          }
        }
      });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch {}
  }).catch(() => {});

  // 9. Submit product listing
  emitLog(3, '正在提交上架小红书店铺商品…');
  const submitRes = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const btn = btns.find((b) => {
      const txt = String(b.textContent || '').trim();
      return /^(提交商品|发布商品|提交并上架|上架|提交)$/.test(txt) && b.offsetParent !== null && !b.disabled;
    });
    if (!btn) return { clicked: false };
    btn.scrollIntoView({ block: 'center' });
    btn.click();
    return { clicked: true };
  });

  if (!submitRes || !submitRes.clicked) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_product_submit',
      url: await page.url().catch(() => ARK_CREATE_URL),
      snapshot: snap,
      reason: '未找到可点击的「提交商品」按钮，请检查类目或必填属性',
    });
    return;
  }

  // 10. REAL post-submit verification: must observe success receipt AND capture a real product ID
  let successReceipt = '';
  let productId = '';
  let errText = '';
  let finalUrl = '';
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await sleep(1000);
    const st = await page.evaluate(() => {
      const url = String(location.href || '');
      const txt = String(document.body?.innerText || '');
      const sn = window.__eapXhsProdPub || { ids: [], toasts: [] };
      const errMatch = txt.match(/(?:提交失败|发布失败|请填写[^\n]{2,30}|不能为空|未填写[^\n]{2,20}|商品名称和商品[^\n]{0,40}重名)/);
      const errToast = (sn.toasts || []).find((t) => /提交失败|发布失败|不能为空|请填写|请选择|重名/.test(t));
      const okToast = (sn.toasts || []).find((t) => /商品发布成功|发布成功|提交成功|已进入审核/.test(t));
      const successUrl = /\/good\/success|good\/list|list\/auditing|app-item\/list/i.test(url);
      const successText = /商品发布成功|商品创建成功|发布成功|提交成功|已进入审核/.test(txt);
      const urlId = (url.match(/[?&](?:product_id|productId|goods_id|item_id|id)=([0-9a-f]{24}|\d{10,24})/i)
        || url.match(/\/([0-9a-f]{24})(?:$|[/?#])/i)
        || url.match(/(\d{12,24})/)
        || [])[1] || '';
      const bodyId = (txt.match(/商品\s*(?:ID|编号)[：:\s]*([0-9a-f]{24}|\d{10,24})/i) || [])[1] || '';
      const apiId = (sn.ids || [])[0] || '';
      return {
        url,
        errText: errToast || (errMatch ? errMatch[0] : ''),
        successUrl,
        successText,
        okToast: okToast || '',
        id: apiId || urlId || bodyId || '',
      };
    });
    finalUrl = st.url || finalUrl;
    if (st.errText && !errText) errText = st.errText;
    if (st.id && !productId) productId = st.id;
    if (!successReceipt && (st.successUrl || st.successText || st.okToast)) {
      successReceipt = st.okToast || (st.successUrl ? 'success_url' : 'success_text');
    }
    if (errText || (successReceipt && productId)) break;
  }

  let proofImage = '';
  try {
    if (CONFIG && CONFIG.proofScreenshotPath) {
      await page.screenshot({ path: CONFIG.proofScreenshotPath });
      proofImage = CONFIG.proofScreenshotFilename || '';
    }
  } catch {}

  if (errText) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_product_submit_validation',
      url: finalUrl || ARK_CREATE_URL,
      snapshot: snap,
      proofImage,
      reason: `提交商品触发千帆表单校验：${errText}`,
    });
    return;
  }

  if (!successReceipt) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'PUBLISH_NOT_CONFIRMED',
      stage: 'xhs_ark_product_verify',
      platform: 'xhs',
      url: finalUrl || ARK_CREATE_URL,
      snapshot: snap,
      proofImage,
      reason: '点击提交后未检测到千帆上架成功回执（成功页/成功提示/审核中），已拒绝误报上架成功',
    });
    return;
  }

  // 发布接口/URL 未带真实商品 ID 时，从「审核中」列表按商品标题反查真实 24 位十六进制 ID
  if (!productId) {
    try {
      await page.goto('https://ark.xiaohongshu.com/app-item/list/auditing', { timeout: 35000 });
      await sleep(4000);
      productId = await page.evaluate((t) => {
        const key = String(t || '').slice(0, 8);
        const hexRe = /\b([0-9a-f]{24})\b/i;
        const rows = Array.from(document.querySelectorAll('tr, li, [class*="row"], [class*="item"], [class*="card"], a'));
        for (const el of rows) {
          const txt = String(el.innerText || el.textContent || '');
          if (!key || !txt.includes(key)) continue;
          const attr = [el.getAttribute('href'), el.getAttribute('data-id'), el.getAttribute('data-row-key'), el.getAttribute('data-key')].filter(Boolean).join(' ');
          const m = attr.match(hexRe) || txt.match(hexRe);
          if (m) return m[1];
          const link = el.querySelector && el.querySelector('a[href*="id="], a[href*="/good/"]');
          if (link) {
            const hm = String(link.getAttribute('href') || '').match(hexRe);
            if (hm) return hm[1];
          }
        }
        return '';
      }, title);
    } catch {}
  }

  if (!productId) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'PUBLISH_UNVERIFIED',
      stage: 'xhs_ark_product_verify',
      platform: 'xhs',
      url: await page.url().catch(() => finalUrl || ARK_CREATE_URL),
      snapshot: snap,
      proofImage,
      reason: '已检测到发布成功回执，但未捕获到真实小红书商品 ID（URL/接口/审核中列表均未命中），已拒绝占位 ID 兜底',
    });
    return;
  }

  emitResult({
    ok: true,
    stage: 'xhs_ark_product_published',
    platform: 'xhs',
    url: finalUrl || (await page.url().catch(() => ARK_CREATE_URL)),
    xhsProductId: productId,
    proofImage,
    videoUploaded,
    specImagesUploaded,
    fillRes: { filledPrices, filledStocks, rows: skuTableMeta?.rows || 0 },
    message: '小红书店铺商品已提交上架',
  });
}

main().catch((err) => {
  emitResult({
    ok: false,
    code: 'RUNTIME_ERROR',
    stage: 'xhs_ark_product_publish',
    reason: String(err && err.message || err),
  });
});
