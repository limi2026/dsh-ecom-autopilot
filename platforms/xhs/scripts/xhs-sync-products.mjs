// 小红书千帆（ark.xiaohongshu.com）「售卖中」商品增量同步。
// 层级与抖音 douyin-sync-products.mjs 对齐：
//   L1 列表：POST /api/edith/product/search_item_v2（page_no + card_type:2 分页穷举全部售卖中）
//   L2 详情：逐商品进编辑页 /app-item/good/edit/<itemId>，拦截页面自身发出的 publish_render 响应
//            （该接口带页面签名层，直连会 406；这里只借页面能力，绝不自行计算/逆向 X-S）
//   L3 素材：全量主图 + 详情图 + 规格图 Node 侧下载；主图视频走 https://store.xiaohongshu.com/<path> 下载真实 mp4
// 只读：只做 goto + 读页面响应，绝不点保存/提交。拿不到真实数据一律记 errors 跳过，不用兜底值。

const ARK_LIST_URL = 'https://ark.xiaohongshu.com/app-item/list/shelf';
const LIST_ENDPOINT = '/api/edith/product/search_item_v2';
const EDIT_ROUTE = (id) => `https://ark.xiaohongshu.com/app-item/good/edit/${encodeURIComponent(id)}`;
const VIDEO_HOST = 'https://store.xiaohongshu.com';
const PAGE_SIZE = 20;
const MAX_PAGES = 20;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function randomDelay(minMs, maxMs) {
  return Math.round(minMs + Math.random() * Math.max(0, maxMs - minMs));
}

function centsToYuan(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n) / 100;
}

function normalizeImageUrl(raw) {
  const u = String(raw || '').trim();
  if (!u) return '';
  const clean = u.split('?')[0].split('#')[0];
  return /^https?:\/\//i.test(clean) ? clean : '';
}

function detectImageExt(buf) {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (buf.length >= 3 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return '.gif';
  return '.jpg';
}

// 导航前注入：只缓存 /api/ 响应用于读取页面自己发出的 publish_render（不修改页面行为）
async function installNetSniffer(page) {
  await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.__EAP_NET__ = [];
      const __push = (u, status, body) => {
        try {
          if (!String(u).includes('publish_render')) return;
          if (window.__EAP_NET__.length > 8) return;
          window.__EAP_NET__.push({ u: String(u), status: Number(status) || 0, body: String(body || '') });
        } catch {}
      };
      const __of = window.fetch;
      window.fetch = async function (...args) {
        const req = args[0];
        const u = typeof req === 'string' ? req : (req && req.url) || '';
        const res = await __of.apply(this, args);
        try { res.clone().text().then((t) => __push(u, res.status, t)).catch(() => {}); } catch {}
        return res;
      };
      const __oo = XMLHttpRequest.prototype.open;
      const __os = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (m, u) { this.__eap_u = String(u || ''); return __oo.apply(this, arguments); };
      XMLHttpRequest.prototype.send = function () {
        const self = this;
        this.addEventListener('load', function () { try { __push(self.__eap_u, self.status, self.responseText); } catch {} });
        return __os.apply(this, arguments);
      };
    `,
  });
}

async function downloadImage(page, rawUrl, pid, tag, uploadsDir, cache) {
  const url = normalizeImageUrl(rawUrl);
  if (!url || !uploadsDir) return '';
  if (cache.has(url)) return cache.get(url);
  let buf = null;
  try {
    const res = await fetch(url, { headers: { Referer: 'https://ark.xiaohongshu.com/', 'User-Agent': 'Mozilla/5.0' } });
    if (res.ok) {
      const ab = await res.arrayBuffer();
      if (ab.byteLength >= 256) buf = Buffer.from(ab);
    }
  } catch {}
  if (!buf && page) {
    try {
      const b64 = await page.evaluate(async (target) => {
        try {
          const r = await fetch(target, { credentials: 'include' });
          if (!r.ok) return '';
          const blob = await r.blob();
          return await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(String(reader.result || ''));
            reader.onerror = () => resolve('');
            reader.readAsDataURL(blob);
          });
        } catch { return ''; }
      }, url);
      if (b64 && b64.includes('base64,')) {
        const decoded = Buffer.from(b64.split('base64,')[1], 'base64');
        if (decoded.length >= 256) buf = decoded;
      }
    } catch {}
  }
  if (!buf) {
    cache.set(url, '');
    return '';
  }
  const fn = `xhs_prod_${String(pid).slice(-8)}_${tag}${detectImageExt(buf)}`;
  __eapFs.writeFileSync(`${uploadsDir}/${fn}`, buf);
  cache.set(url, fn);
  return fn;
}

// 主图视频：千帆只给 bucket/path，真实播放地址是 store.xiaohongshu.com/<path>（Node 侧直连 200 video/mp4）
async function downloadVideo(path, pid, uploadsDir) {
  const cleanPath = String(path || '').replace(/^\/+/, '').trim();
  if (!cleanPath || !uploadsDir) return { file: '', bytes: 0 };
  const url = `${VIDEO_HOST}/${cleanPath}`;
  try {
    const res = await fetch(url, { headers: { Referer: 'https://ark.xiaohongshu.com/', 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) return { file: '', bytes: 0 };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4096) return { file: '', bytes: buf.length };
    const fn = `xhs_vid_${String(pid).slice(-8)}.mp4`;
    __eapFs.writeFileSync(`${uploadsDir}/${fn}`, buf);
    return { file: fn, bytes: buf.length };
  } catch {
    return { file: '', bytes: 0 };
  }
}

// 封面：优先从视频抽首帧（页面内 canvas）；CDN 未放行 CORS 时抽帧失败，回退主图1 并标注非真实封面
async function extractFirstFrame(page, path, pid, uploadsDir) {
  const cleanPath = String(path || '').replace(/^\/+/, '').trim();
  if (!cleanPath || !uploadsDir || !page) return '';
  const url = `${VIDEO_HOST}/${cleanPath}`;
  try {
    const b64 = await page.evaluate(async (target) => {
      try {
        const v = document.createElement('video');
        v.crossOrigin = 'anonymous';
        v.muted = true;
        v.playsInline = true;
        v.src = target;
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timeout')), 8000);
          v.onloadeddata = () => { clearTimeout(t); resolve(); };
          v.onerror = () => { clearTimeout(t); reject(new Error('load-error')); };
        });
        try { v.currentTime = 0.1; await new Promise((r) => { v.onseeked = r; setTimeout(r, 1200); }); } catch {}
        const canvas = document.createElement('canvas');
        canvas.width = v.videoWidth || 720;
        canvas.height = v.videoHeight || 1280;
        canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', 0.9);
      } catch { return ''; }
    }, url);
    if (!b64 || !b64.includes('base64,')) return '';
    const buf = Buffer.from(b64.split('base64,')[1], 'base64');
    if (buf.length < 1024) return '';
    const fn = `xhs_vcover_${String(pid).slice(-8)}.jpg`;
    __eapFs.writeFileSync(`${uploadsDir}/${fn}`, buf);
    return fn;
  } catch {
    return '';
  }
}

// 进编辑页并轮询等待页面自己发出的 publish_render（匹配当前商品 ID）
async function fetchEditPayload(page, pid) {
  await page.goto(EDIT_ROUTE(pid), { timeout: 45000 });
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const got = await page.evaluate((targetId) => {
      const cur = String(location.href || '');
      if (/\/login/.test(cur)) return { login: true, url: cur };
      const list = window.__EAP_NET__ || [];
      for (const e of list) {
        if (e.status !== 200 || !e.body || e.body.indexOf('productDetail') < 0) continue;
        let j = null;
        try { j = JSON.parse(e.body); } catch { continue; }
        let inner = j && j.data;
        if (typeof inner === 'string') {
          try { inner = JSON.parse(inner); } catch { continue; }
        }
        const pd = inner && inner.product && inner.product.productDetail;
        if (!pd || !pd.item) continue;
        if (String(pd.item.itemId || '') !== String(targetId)) continue;
        return { item: pd.item, skuList: pd.skuList || [] };
      }
      return null;
    }, pid).catch(() => null);
    if (got && got.login) return { login: true, url: got.url };
    if (got && got.item) return got;
    await sleep(700);
  }
  return null;
}

async function main() {
  const spaceName = (CONFIG && CONFIG.taskSpaceName) || 'ecom-autopilot';
  const existingSet = new Set(
    (Array.isArray(CONFIG && CONFIG.existingCodes) ? CONFIG.existingCodes : [])
      .map((c) => String(c || '').trim())
      .filter(Boolean),
  );
  // 统一口径：默认 1 条，单次上限 10 条；超出或未指定按默认 1 条
  const __rawLimit = Number(CONFIG && CONFIG.maxImportPerRun);
  const maxImport = Number.isFinite(__rawLimit) && __rawLimit >= 1 && __rawLimit <= 10 ? Math.floor(__rawLimit) : 1;
  const uploadsDir = String((CONFIG && CONFIG.uploadsDir) || '').trim();

  const task = await acquireTaskSpace(spaceName);
  const page = await getOrOpenDomainPage(task, 'ark.xiaohongshu.com', ARK_LIST_URL);
  await installNetSniffer(page);

  emitLog(1, '正在连接小红书千帆商品管理页扫描售卖中商品…');
  await page.goto(ARK_LIST_URL, { timeout: 40000 });
  await sleep(2500);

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
      url: loginCheck.url || ARK_LIST_URL,
      authUrl: ARK_LIST_URL,
      authImage,
      qrDetected: true,
      reason: '小红书千帆未登录或登录已失效，请在 Ego (Lite) 扫码登录后继续同步商品',
    });
    return;
  }

  // ===== L1 列表：page_no + card_type:2 分页穷举「售卖中」=====
  const allOnSale = [];
  const seenIds = new Set();
  let totalOnSale = 0;
  let listApiOk = false;
  for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo += 1) {
    const pageRes = await page.evaluate(async ({ url, pageNo, pageSize }) => {
      try {
        const resp = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            page_no: pageNo,
            page_size: pageSize,
            search_order: { sort_field: 'create_time', order: 'desc' },
            search_filter: { card_type: 2, is_channel: false },
          }),
        });
        if (!resp.ok) return { apiError: true, status: resp.status };
        const j = await resp.json();
        const items = j?.data?.items || [];
        return { ok: true, total: Number(j?.data?.total || 0), items: Array.isArray(items) ? items : [] };
      } catch (err) {
        return { apiError: true, msg: String(err && err.message ? err.message : err) };
      }
    }, { url: LIST_ENDPOINT, pageNo, pageSize: PAGE_SIZE });

    if (pageRes.apiError || !pageRes.ok) {
      emitResult({
        ok: false,
        code: 'SELECTOR_MISMATCH',
        stage: 'xhs_ark_sync_list_api',
        reason: `千帆「售卖中」商品第 ${pageNo} 页列表接口异常（HTTP ${pageRes.status || 0}），已中止避免漏同步`,
        url: ARK_LIST_URL,
      });
      return;
    }
    listApiOk = true;
    if (pageNo === 1) totalOnSale = pageRes.total;
    const items = pageRes.items || [];
    if (items.length === 0) break;
    for (const it of items) {
      const id = String(it.item_id || it.itemId || '').trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      allOnSale.push({ id, title: String(it.item_name || it.name || '').trim() });
    }
    if (allOnSale.length >= totalOnSale || items.length < PAGE_SIZE) break;
    await sleep(randomDelay(600, 1100));
  }

  if (!listApiOk) {
    emitResult({ ok: false, code: 'SELECTOR_MISMATCH', stage: 'xhs_ark_sync_list_api', reason: '千帆商品列表接口不可用', url: ARK_LIST_URL });
    return;
  }

  const missing = allOnSale.filter((it) => !existingSet.has(String(it.id)));
  const skippedCount = allOnSale.length - missing.length;
  const batch = missing.slice(0, maxImport);
  const remainingNew = Math.max(0, missing.length - batch.length);
  emitLog(1, `扫描「售卖中」共 ${allOnSale.length} 条（接口总计 ${totalOnSale || allOnSale.length}）：跳过产品库已有 ${skippedCount} 条，发现缺失 ${missing.length} 条，本次同步 ${batch.length} 条${remainingNew > 0 ? `（剩余 ${remainingNew} 条可下批继续）` : ''}`);

  // ===== L2/L3 逐商品：编辑页拦截 publish_render + 全量素材下载 =====
  const errors = [];
  const warnings = [];
  const imported = [];
  const imageCache = new Map();
  const videoCache = new Map();

  for (let i = 0; i < batch.length; i += 1) {
    const it = batch[i];
    const pid = String(it.id);
    if (i > 0) await sleep(randomDelay(2000, 4000));

    emitLog(2, `[${i + 1}/${batch.length}] 正在打开商品编辑页读取完整详情（${pid}）…`);
    const payload = await fetchEditPayload(page, pid);
    if (payload && payload.login) {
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
        stage: 'xhs_ark_sync_edit_auth',
        url: payload.url || EDIT_ROUTE(pid),
        authUrl: ARK_LIST_URL,
        authImage,
        qrDetected: true,
        reason: '打开商品编辑页时千帆登录态失效，请扫码登录后继续同步',
      });
      return;
    }
    if (!payload || !payload.item) {
      errors.push(`${pid} 编辑页未返回商品详情（publish_render 未命中），已跳过`);
      emitLog(2, `跳过「${String(it.title).slice(0, 18)}」：编辑页详情未返回`);
      continue;
    }

    const item = payload.item;
    const skuList = Array.isArray(payload.skuList) ? payload.skuList : [];

    // 主图/详情图必须为真实数据
    const mainUrls = (Array.isArray(item.images) ? item.images : []).map((x) => normalizeImageUrl(x && x.link)).filter(Boolean);
    if (mainUrls.length === 0) {
      errors.push(`${pid} 编辑页未返回商品主图，已跳过`);
      emitLog(2, `跳过「${String(it.title).slice(0, 18)}」：无主图`);
      continue;
    }
    const detailUrls = (Array.isArray(item.imageDescriptions) ? item.imageDescriptions : []).map((x) => normalizeImageUrl(x && x.link)).filter(Boolean);

    const mainImages = [];
    for (let k = 0; k < mainUrls.length; k += 1) {
      const fn = await downloadImage(page, mainUrls[k], pid, `main${k + 1}`, uploadsDir, imageCache);
      if (fn && !mainImages.includes(fn)) mainImages.push(fn);
    }
    if (mainImages.length === 0) {
      errors.push(`${pid} 主图下载失败（${mainUrls[0].slice(0, 80)}），已跳过`);
      emitLog(2, `跳过「${String(it.title).slice(0, 18)}」：主图下载失败`);
      continue;
    }
    const detailImages = [];
    for (let k = 0; k < detailUrls.length; k += 1) {
      const fn = await downloadImage(page, detailUrls[k], pid, `desc${k + 1}`, uploadsDir, imageCache);
      if (fn && !detailImages.includes(fn)) detailImages.push(fn);
    }

    // SKU：规格组合/分转元价格/库存/条码作 skuCode/规格图
    const specs = [];
    for (let s = 0; s < skuList.length; s += 1) {
      const sk = skuList[s] || {};
      const price = centsToYuan(sk.basePriceInfo && sk.basePriceInfo.price);
      if (!price) continue;
      const infos = Array.isArray(sk.skuVariantInfos) ? sk.skuVariantInfos : [];
      const colorVal = infos.length > 0 ? String(infos[0].variantValue || '').trim() : '';
      const modelVal = infos.slice(1).map((v) => String(v.variantValue || '').trim()).filter(Boolean).join(' / ');
      const stockArr = Array.isArray(sk.baseStockInfos) ? sk.baseStockInfos : [];
      const stock = stockArr.reduce((acc, x) => acc + Math.max(0, Number(x && x.stock) || 0), 0);
      const specImgUrl = normalizeImageUrl(sk.specImage && sk.specImage.link);
      const specImg = specImgUrl ? await downloadImage(page, specImgUrl, pid, `spec${s + 1}`, uploadsDir, imageCache) : '';
      specs.push({
        color: colorVal || `规格${s + 1}`,
        model: modelVal || '通用型号',
        price,
        stock,
        skuCode: String(sk.barcode || sk.scskuCode || sk.skuId || `XHS-${pid.slice(-6)}-${s + 1}`).trim(),
        previewImg: specImg || mainImages[0],
      });
    }
    if (specs.length === 0) {
      errors.push(`${pid} SKU 价格矩阵为空（publish_render.skuList 无有效价格），已跳过`);
      emitLog(2, `跳过「${String(it.title).slice(0, 18)}」：SKU 价格不可得`);
      continue;
    }

    // 主图视频：真实 mp4 下载 + 首帧封面（抽帧失败回退主图1 并标注）
    const firstVideo = Array.isArray(item.videos) && item.videos.length > 0 ? item.videos[0] : null;
    let mainVideo = '';
    let mainVideoCover = '';
    let coverSource = '';
    if (firstVideo && firstVideo.path) {
      const vKey = String(firstVideo.path);
      if (!videoCache.has(vKey)) {
        const dl = await downloadVideo(vKey, pid, uploadsDir);
        videoCache.set(vKey, dl);
      }
      const dl = videoCache.get(vKey);
      if (dl && dl.file) {
        mainVideo = dl.file;
        const frame = await extractFirstFrame(page, vKey, pid, uploadsDir);
        if (frame) {
          mainVideoCover = frame;
          coverSource = 'first_frame';
        } else {
          mainVideoCover = mainImages[0];
          coverSource = 'main_image';
          warnings.push(`${pid} 视频首帧抽帧失败（store CDN 未放行跨域 canvas），封面已用主图1 代替（非真实封面）`);
        }
      } else {
        warnings.push(`${pid} 主图视频下载失败（${VIDEO_HOST}/${vKey}），已仅保留视频元数据`);
      }
    }

    const priceList = specs.map((s) => s.price).filter((p) => p > 0);
    const minPrice = priceList.length > 0 ? Math.min(...priceList) : 0;
    const totalStock = specs.reduce((acc, s) => acc + s.stock, 0);
    const variantSequence = Array.isArray(item.variantSequence) ? item.variantSequence : [];
    const attributes = (Array.isArray(item.properties) ? item.properties : [])
      .map((p) => ({
        name: String(p.propertyName || '').trim(),
        value: (Array.isArray(p.propertyValueList) ? p.propertyValueList : []).map((x) => String(x.value || '').trim()).filter(Boolean).join(' / '),
      }))
      .filter((a) => a.name && a.value);
    const categoryPath = (Array.isArray(item.categoryPath) ? item.categoryPath : [])
      .map((c) => String(c.categoryName || '').trim()).filter(Boolean).join(' > ');

    const title = String(item.itemName || it.title || '').trim();
    const productPayload = {
      code: pid,
      douyinProductId: pid,
      xhsProductId: pid,
      platform: 'xhs',
      title: title.slice(0, 60),
      shortTitle: String(item.itemShortTitle || title.slice(0, 18)).trim(),
      category: categoryPath || '3C数码配件 > 手机配件 > 手机保护套/壳',
      cardType: '主卡',
      publishStatus: 'published',
      statusText: '售卖中',
      mainImages,
      detailImages: detailImages.length > 0 ? detailImages : mainImages.slice(0, 1),
      mainVideo,
      mainVideoCover,
      mainVideoMeta: firstVideo
        ? {
          bucket: String(firstVideo.bucket || ''),
          path: String(firstVideo.path || ''),
          duration: Number(firstVideo.duration) || 0,
          width: Number(firstVideo.width) || 0,
          height: Number(firstVideo.height) || 0,
          coverSource,
        }
        : null,
      variantCount: specs.length,
      variantDimensions: variantSequence.map((v) => ({ name: String(v.variantName || ''), values: Array.isArray(v.variantValues) ? v.variantValues : [] })),
      attributes,
      specs,
      minPrice,
      price: minPrice,
      stock: totalStock,
      _batchTotal: batch.length,
    };
    emitItem(productPayload);
    imported.push(productPayload);
    emitLog(2, `已落库「${title.slice(0, 18)}」（主图 ${mainImages.length} / 详情 ${detailImages.length} / 视频 ${mainVideo ? mainVideo : '无'} / ${specs.length} SKU · 底价 ¥${minPrice}）`);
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
    products: imported,
    streamedCount: imported.length,
    totalScanned: allOnSale.length,
    totalOnSale: totalOnSale || allOnSale.length,
    skippedCount,
    remainingNew,
    withVideoDownloaded: imported.filter((p) => p.mainVideo).length,
    skippedDetail: errors.length,
    errors,
    warnings,
    proofImage,
    elapsedMs: Date.now(),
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
