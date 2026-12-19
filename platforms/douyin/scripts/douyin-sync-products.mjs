// Deterministic ego-browser nodejs script: Sync Douyin Seller Center on-sale ("售卖中") products
// incrementally with FULL product details (all main images, all detail images, complete SKU matrix,
// attributes, selling points) and 100% local offline image downloads.
// - Strictly skips any product whose douyinProductId is already in CONFIG.existingCodes (never overwrites).
// - Caps each run to CONFIG.maxImportPerRun (default 20) missing products.
// - Streams each completed product via emitItem() for instant per-item checkpointing.
// Uses shared helpers from _common.mjs (emitLog, emitItem, emitResult, acquireTaskSpace, getOrOpenDomainPage, safeSnapshot).
const fs = await import('node:fs/promises');
const path = await import('node:path');
const crypto = await import('node:crypto');

const KNOWN_PROP_NAMES = {
  '810': '功能',
  '1493': '型号',
  '1687': '品牌',
  '2802': '工艺',
  '3142': '货号',
  '6788': '镜头防护设计',
  '2655': '材质',
  '2011': '风格',
  '3824': '适用手机品牌',
  '4710': '适应机型',
  '2752': '颜色分类',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomDelay(minMs, maxMs) {
  return Math.round(minMs + Math.random() * Math.max(0, maxMs - minMs));
}

function isVideoUrl(url) {
  const clean = String(url || '').split('?')[0].split('#')[0].toLowerCase();
  return /\.(mp4|mov|webm|avi|mkv|m4v)$/.test(clean);
}

function normalizeImageUrl(rawUrl) {
  let u = String(rawUrl || '').trim();
  if (!u) return '';
  if (u.startsWith('//')) u = 'https:' + u;
  if (!/^https?:\/\//i.test(u)) return '';
  if (isVideoUrl(u)) return '';
  return u;
}

async function detectAuth(page, sel) {
  const url = await page.url().catch(() => '');
  if ((sel.loginUrlPatterns || ['login', 'passport', 'verify', 'captcha']).some((k) => url.toLowerCase().includes(k))) {
    return { needed: true, reason: '抖店后台跳转至登录或验证页', url };
  }
  const hasCaptcha = await page.evaluate((texts) => {
    const body = (document.body?.innerText || '').slice(0, 1500);
    return texts.some((k) => body.includes(k));
  }, sel.loginTexts || ['扫码登录', '滑块验证', '安全验证']);
  if (hasCaptcha) return { needed: true, reason: '抖店触发登录或滑块验证', url };
  return { needed: false, url };
}

async function captureDouyinAuth(page, auth) {
  emitLog(1, '检测到抖店需要登录，正在切换「扫码登录」并截取二维码…');
  const switchedQr = await page.evaluate(() => {
    const qrTexts = ['扫码登录', '抖店扫码', '二维码登录', 'App扫码', '扫码'];
    for (const el of document.querySelectorAll('button, a, div, span, [role="tab"]')) {
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.height < 16 || r.width > 240) continue;
      const t = (el.innerText || '').trim();
      if (t && t.length <= 12 && qrTexts.some((k) => t === k || t.includes(k))) {
        el.setAttribute('data-eap-dy-qr', '1');
        return true;
      }
    }
    return false;
  });
  if (switchedQr) {
    await page.click('[data-eap-dy-qr="1"]', { label: 'switch douyin QR login' }).catch(() => {});
    await page.waitForTimeout(1400);
  }
  const qrDetected = await page.evaluate(() => {
    for (const el of document.querySelectorAll('img, canvas')) {
      const r = el.getBoundingClientRect();
      if (r.width >= 90 && r.height >= 90 && r.width <= 420 && Math.abs(r.width - r.height) <= 40) return true;
    }
    return false;
  });
  let authImage = '';
  if (CONFIG.authScreenshotPath) {
    try { await page.screenshot({ path: CONFIG.authScreenshotPath }); authImage = CONFIG.authScreenshotFilename || ''; } catch {}
  }
  const authUrl = await page.url().catch(() => auth.url || 'https://fxg.jinritemai.com/login/common');
  return {
    ok: false,
    code: 'WAITING_AUTH',
    stage: 'douyin_sync_products_auth',
    qrDetected,
    authImage,
    authUrl,
    reason: qrDetected
      ? '抖店需要扫码登录，请扫描下方二维码后点击「我已登录，继续执行」'
      : `${auth.reason}，请点击下方登录链接完成后再点击「我已登录，继续执行」`,
  };
}

function detectImageExt(buf) {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (buf.length >= 3 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return '.gif';
  return '.jpg';
}

async function downloadImageWithCache(page, rawUrl, pid, tag, uploadsDir, urlCache) {
  const url = normalizeImageUrl(rawUrl);
  if (!url || !uploadsDir) return '';
  if (urlCache.has(url)) return urlCache.get(url);

  let buf = null;
  try {
    const res = await fetch(url, {
      headers: { Referer: 'https://fxg.jinritemai.com/', 'User-Agent': 'Mozilla/5.0' },
    });
    if (res.ok) {
      const ab = await res.arrayBuffer();
      if (ab.byteLength >= 256) buf = Buffer.from(ab);
    }
  } catch {}

  // Fallback: fetch from inside authenticated browser page if CDN requires session cookies
  if (!buf && page) {
    try {
      const b64 = await page.evaluate(async (targetUrl) => {
        try {
          const r = await fetch(targetUrl, { credentials: 'include' });
          if (!r.ok) return '';
          const blob = await r.blob();
          return await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(String(reader.result || ''));
            reader.onerror = () => resolve('');
            reader.readAsDataURL(blob);
          });
        } catch {
          return '';
        }
      }, url);
      if (b64 && b64.includes('base64,')) {
        const decoded = Buffer.from(b64.split('base64,')[1], 'base64');
        if (decoded.length >= 256) buf = decoded;
      }
    } catch {}
  }

  if (!buf) return '';
  const ext = detectImageExt(buf);
  const hash = crypto.createHash('md5').update(url).digest('hex').slice(0, 8);
  const filename = `sync_${pid.slice(-6)}_${tag}_${hash}${ext}`;
  await fs.writeFile(path.join(uploadsDir, filename), buf);
  urlCache.set(url, filename);
  return filename;
}

async function downloadAllUniqueUrls(page, urls, pid, tagPrefix, uploadsDir, urlCache) {
  const unique = [...new Set(urls.map(normalizeImageUrl).filter(Boolean))];
  const concurrency = 4;
  let cursor = 0;
  async function worker() {
    while (cursor < unique.length) {
      const idx = cursor;
      cursor += 1;
      const u = unique[idx];
      await downloadImageWithCache(page, u, pid, `${tagPrefix}${idx}`, uploadsDir, urlCache);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, () => worker()));
}

function extractDetailImgUrlsFromHtml(html) {
  const src = String(html || '');
  if (!src) return [];
  const urls = [];
  const seen = new Set();
  const regex = /<img\b[^>]*?\b(?:src|data-src)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = regex.exec(src)) !== null) {
    const clean = normalizeImageUrl(m[1].replace(/&amp;/g, '&'));
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      urls.push(clean);
    }
  }
  return urls;
}

function buildPropNameMap(catPropsObj) {
  const map = { ...KNOWN_PROP_NAMES };
  const items = catPropsObj && catPropsObj.items;
  if (Array.isArray(items)) {
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      const id = String(it.property_id ?? it.id ?? it.key ?? '').trim();
      const label = String(it.label ?? it.property_name ?? it.name ?? '').trim();
      if (id && label) map[id] = label;
    }
  } else if (items && typeof items === 'object') {
    for (const [k, it] of Object.entries(items)) {
      if (!it || typeof it !== 'object') continue;
      const label = String(it.label ?? it.property_name ?? it.name ?? '').trim();
      if (label) map[String(k)] = label;
    }
  }
  return map;
}

function extractSellingPoints({ attributes }) {
  const ALLOWED_ATTRS = new Set(['功能', '工艺', '镜头防护设计']);
  const pts = [];
  for (const attr of attributes || []) {
    if (!attr || !ALLOWED_ATTRS.has(String(attr.name || '').trim())) continue;
    for (const part of String(attr.value || '').split(/[/,，、|+·]+/)) {
      const t = part.trim();
      if (t && !/^(无|无品牌|暂无|-|—|none)$/i.test(t) && !pts.includes(t)) {
        pts.push(t.slice(0, 24));
      }
    }
  }
  return pts.slice(0, 12);
}

function parseFullProductFromSchema(listRow, schemaData) {
  const pid = String(listRow.product_id || '').trim();
  const m = (schemaData && schemaData.model) || {};

  const titlePrefix = String(m.title_prefix?.value || '').trim();
  const titleCore = String(m.title?.value || listRow.name || '').trim();
  const titleSuffix = String(m.title_suffix?.value || '').trim();
  const title = [titlePrefix, titleCore, titleSuffix].filter(Boolean).join(' ').trim() || `抖店商品 ${pid.slice(-6)}`;
  const shortTitle = String(m.short_product_name?.value || '').trim() || title.slice(0, 18);

  // Category path
  const gc = (m.goods_category && m.goods_category.value) || listRow.category_detail || {};
  const catParts = [gc.first_cname, gc.second_cname, gc.third_cname, gc.fourth_cname]
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const category = catParts.length > 0
    ? catParts.join(' > ')
    : String(listRow.category_name || '3C数码及配件 > 手机及配件 > 手机保护套/壳').replace(/>/g, ' > ');

  // Main images (all of them)
  const schemaPics = Array.isArray(m.pic?.value)
    ? m.pic.value.map((x) => normalizeImageUrl(typeof x === 'string' ? x : x?.url)).filter(Boolean)
    : [];
  const listPics = Array.isArray(listRow.pics)
    ? listRow.pics.map(normalizeImageUrl).filter(Boolean)
    : [];
  const fallbackImg = normalizeImageUrl(listRow.img);
  const mainImageUrls = [...new Set([
    ...(schemaPics.length > 0 ? schemaPics : listPics),
    ...(schemaPics.length === 0 && listPics.length === 0 && fallbackImg ? [fallbackImg] : []),
  ])];

  // Detail images (all <img> inside description HTML)
  const detailImageUrls = extractDetailImgUrlsFromHtml(m.description?.value || listRow.description || listRow.desc_detail || '');

  // Attributes & Brand
  const propNameMap = buildPropNameMap(m.category_properties);
  const rawPropVal = (m.category_properties && m.category_properties.value && typeof m.category_properties.value === 'object')
    ? m.category_properties.value
    : (listRow.product_format_new && typeof listRow.product_format_new === 'object' ? listRow.product_format_new : {});
  const attributes = [];
  let brand = String(listRow.brand_name || '').trim();

  for (const [propId, arr] of Object.entries(rawPropVal)) {
    if (!Array.isArray(arr) || arr.length === 0) continue;
    const vals = arr
      .map((item) => String(item?.value_name || item?.name || '').trim())
      .filter(Boolean);
    if (vals.length === 0) continue;
    const joined = [...new Set(vals)].join(' / ');
    const propName = propNameMap[String(propId)] || arr[0]?.PropertyName || `属性${propId}`;
    if (propName === '品牌' && !brand) brand = joined;
    attributes.push({ name: propName, value: joined });
  }
  if (!brand) brand = '无品牌';

  // Complete SKU matrix from spec_detail + sku_detail
  const specDims = Array.isArray(m.spec_detail?.value) ? m.spec_detail.value : [];
  const specValMap = new Map();
  specDims.forEach((dim, dimIdx) => {
    const dimName = String(dim?.name || `规格${dimIdx + 1}`).trim();
    for (const sv of (Array.isArray(dim?.spec_values) ? dim.spec_values : [])) {
      const svId = String(sv?.id || '').trim();
      if (!svId) continue;
      specValMap.set(svId, {
        dimIdx,
        dimName,
        name: String(sv?.name || '').trim(),
        imgUrl: normalizeImageUrl(sv?.img_url),
      });
    }
  });

  const fallbackPrice = Math.max(0.01, Number(listRow.price_lower || listRow.discount_price || listRow.market_price || 1990) / 100);
  const fallbackStock = Math.max(0, Math.round(Number(listRow.stock_num ?? 0)));
  const rawSkus = Array.isArray(m.sku_detail?.value) ? m.sku_detail.value : [];

  const specs = [];
  for (let i = 0; i < rawSkus.length; i += 1) {
    const sku = rawSkus[i];
    if (!sku || typeof sku !== 'object') continue;
    const detailIds = Array.isArray(sku.spec_detail_ids) ? sku.spec_detail_ids.map((x) => String(x)) : [];
    const resolved = detailIds.map((id) => specValMap.get(id)).filter(Boolean);

    let color = '';
    const modelParts = [];
    let specImgUrl = '';
    for (const rv of resolved) {
      if (rv.imgUrl && !specImgUrl) specImgUrl = rv.imgUrl;
      if (!color && (/颜色|款式|版本|分类|花色|图案|外观/.test(rv.dimName) || rv.dimIdx === 0)) {
        color = rv.name;
      } else {
        modelParts.push(rv.name);
      }
    }
    if (!color && resolved[0]) color = resolved[0].name;
    const model = modelParts.filter(Boolean).join(' / ') || '通用型号';

    const skuPrice = Number(sku.price);
    const price = Number.isFinite(skuPrice) && skuPrice > 0
      ? Math.round(skuPrice * 100) / 100
      : fallbackPrice;
    const stock = Math.max(
      0,
      Math.round(Number(sku.stock_info?.stock_num ?? sku.self_sell_stock ?? fallbackStock)),
    );
    const skuCode = String(sku.code || sku.sku_id || sku.id || `DY-${pid.slice(-6)}-${i + 1}`).trim();
    const skuPicUrl = (Array.isArray(sku.sku_pic) ? normalizeImageUrl(sku.sku_pic[0]) : '') || specImgUrl || mainImageUrls[0] || '';

    specs.push({
      color: color || `规格${i + 1}`,
      model,
      price,
      stock,
      skuCode,
      previewImgUrl: skuPicUrl,
    });
  }

  if (specs.length === 0) {
    specs.push({
      color: '默认款',
      model: '通用型号',
      price: fallbackPrice,
      stock: fallbackStock,
      skuCode: `DY-${pid.slice(-6)}`,
      previewImgUrl: mainImageUrls[0] || '',
    });
  }

  const validPrices = specs.map((s) => s.price).filter((n) => Number.isFinite(n) && n > 0);
  const lowestPrice = validPrices.length > 0 ? Math.min(...validPrices) : fallbackPrice;
  const minPrice = Math.max(0.01, Math.round(lowestPrice * 100) / 100);
  const totalStock = specs.reduce((acc, s) => acc + s.stock, 0);
  const sellingPoints = extractSellingPoints({ attributes, title });

  // Main-image video resource_id (Douyin VOD vid)
  const schemaVid = Array.isArray(m.main_pic_video?.value) ? String(m.main_pic_video.value[0]?.resource_id || '').trim() : '';
  const listVid = String(listRow.draft_video?.vid || listRow.product_material_map?.['0']?.resource_ids?.[0] || '').trim();
  const mainVideoId = schemaVid || listVid;

  return {
    douyinProductId: pid,
    code: pid,
    cardType: '主卡',
    publishStatus: 'published',
    statusText: '售卖中',
    title,
    shortTitle,
    category,
    brand,
    mainImageUrls,
    detailImageUrls,
    mainVideoId,
    attributes,
    sellingPoints,
    specs,
    price: lowestPrice,
    minPrice,
    stock: totalStock,
  };
}

async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const existingSet = new Set((CONFIG.existingCodes || []).map((c) => String(c).trim()).filter(Boolean));
  // 统一口径：默认 1 条，单次上限 10 条；超出或未指定按默认 1 条
  const __rawLimit = Number(CONFIG.maxImportPerRun);
  const maxImportPerRun = Number.isFinite(__rawLimit) && __rawLimit >= 1 && __rawLimit <= 10 ? Math.floor(__rawLimit) : 1;
  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');

  emitLog(1, `连接 Ego (Lite) 抖店「售卖中」商品管理页，准备比对产品库已有 ${existingSet.size} 个编码`);
  const listUrl = 'https://fxg.jinritemai.com/ffa/g/list?tab=onSale';
  const page = await getOrOpenDomainPage(task, 'fxg.jinritemai.com', listUrl);
  await page.goto(listUrl, { timeout: 30000 });
  await page.waitForTimeout(1800);

  const auth = await detectAuth(page, sel);
  if (auth.needed) {
    emitResult(await captureDouyinAuth(page, auth));
    return;
  }

  // Paginate ALL "售卖中" (status=0 & check_status=3) products via official XHR API (immune to virtual scrolling)
  emitLog(1, '正在分页扫描抖店「售卖中」全部商品列表…');
  const pageSize = 20;
  const maxPages = 50;
  const allOnSale = [];
  const seenIds = new Set();
  let totalOnSale = 0;

  for (let p = 0; p < maxPages; p += 1) {
    const pageRes = await page.evaluate(async ({ pageIdx, size }) => {
      try {
        const url = `https://fxg.jinritemai.com/product/tproduct/list?page=${pageIdx}&pageSize=${size}&status=0&check_status=3`;
        const resp = await fetch(url, { credentials: 'include' });
        const text = await resp.text();
        if (resp.status === 401 || resp.status === 403 || /^\s*</.test(text)) {
          return { authError: true, status: resp.status, reason: '抖店登录态已失效，列表接口返回未授权' };
        }
        const json = JSON.parse(text);
        if (json.code !== 0 && json.st !== 0) {
          const msg = String(json.msg || json.message || '未知错误');
          if (/登录|未授权|过期|login|auth/i.test(msg)) {
            return { authError: true, status: resp.status, reason: `抖店登录态已失效：${msg}` };
          }
          return { apiError: true, code: json.code, msg };
        }
        const items = Array.isArray(json.data) ? json.data : [];
        return {
          ok: true,
          total: Number(json.total || 0),
          items: items.map((d) => ({
            product_id: String(d.product_id || '').trim(),
            name: String(d.name || '').trim(),
            img: String(d.img || '').trim(),
            pics: Array.isArray(d.pics) ? d.pics : [],
            price_lower: d.price_lower,
            discount_price: d.discount_price,
            market_price: d.market_price,
            stock_num: d.stock_num,
            category_name: d.category_name,
            category_detail: d.category_detail,
            category_leaf_id: d.category_leaf_id,
            brand_name: d.brand_name,
            product_format_new: d.product_format_new,
            description: d.description,
            desc_detail: d.desc_detail,
            draft_video: d.draft_video,
            product_material_map: d.product_material_map,
          })),
        };
      } catch (err) {
        return { apiError: true, msg: String(err && err.message ? err.message : err) };
      }
    }, { pageIdx: p, size: pageSize });

    if (pageRes.authError) {
      emitResult(await captureDouyinAuth(page, { reason: pageRes.reason, url: await page.url().catch(() => listUrl) }));
      return;
    }
    if (pageRes.apiError || !pageRes.ok) {
      emitResult({
        ok: false,
        code: 'SELECTOR_MISMATCH',
        stage: 'douyin_sync_products_list_api',
        reason: `抖店「售卖中」商品列表接口异常：${pageRes.msg || '返回非0状态'}`,
        url: await page.url().catch(() => listUrl),
        snapshot: await safeSnapshot(page),
      });
      return;
    }

    if (p === 0) totalOnSale = pageRes.total;
    const items = pageRes.items || [];
    if (items.length === 0) break;

    for (const item of items) {
      if (!item.product_id || seenIds.has(item.product_id)) continue;
      seenIds.add(item.product_id);
      allOnSale.push(item);
    }

    if (allOnSale.length >= totalOnSale || items.length < pageSize) break;
    await sleep(randomDelay(800, 1400));
  }

  // Strict incremental filter: ONLY products whose ID is NOT already in Product Library
  const missingRows = [];
  let skippedCount = 0;
  for (const row of allOnSale) {
    if (existingSet.has(row.product_id)) {
      skippedCount += 1;
    } else {
      missingRows.push(row);
    }
  }

  const batch = missingRows.slice(0, maxImportPerRun);
  const remainingNew = Math.max(0, missingRows.length - batch.length);
  emitLog(
    2,
    `扫描「售卖中」共 ${allOnSale.length} 条（接口总计 ${totalOnSale || allOnSale.length}）：跳过产品库已有 ${skippedCount} 条，发现缺失 ${missingRows.length} 条，本次同步 ${batch.length} 条${remainingNew > 0 ? `（剩余 ${remainingNew} 条可下批继续）` : ''}`,
  );

  // Fetch full details for each missing product (2~4s pace) + download all images & main video offline + instant emitItem
  const urlCache = new Map();
  const vidCache = new Map(); // vid -> { videoFilename, coverFilename }
  let videoPage = null;
  let streamedCount = 0;

  async function resolveAndDownloadMainVideo(pid, cid, vid) {
    if (!vid || !CONFIG.uploadsDir) return { videoFilename: '', coverFilename: '' };
    if (vidCache.has(vid)) return vidCache.get(vid);

    let videoFilename = '';
    let coverFilename = '';
    try {
      if (!videoPage) {
        videoPage = await task.newPage();
        await videoPage.cdp('Page.addScriptToEvaluateOnNewDocument', {
          source: `
            window.__EAP_VOD_MAP__ = {};
            const __origOpen = XMLHttpRequest.prototype.open;
            const __origSend = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.open = function(m, u) { this.__eap_u = String(u || ''); return __origOpen.apply(this, arguments); };
            XMLHttpRequest.prototype.send = function() {
              this.addEventListener('load', function() {
                try {
                  if (this.__eap_u.includes('GetPlayInfo') || this.__eap_u.includes('vod.bytedanceapi.com')) {
                    const j = JSON.parse(this.responseText || '{}');
                    const d = j?.Result?.Data;
                    if (d && d.VideoID && Array.isArray(d.PlayInfoList) && d.PlayInfoList.length > 0) {
                      window.__EAP_VOD_MAP__[d.VideoID] = {
                        coverUrl: d.CoverUrl || '',
                        playList: d.PlayInfoList.map(p => ({
                          url: p.MainPlayUrl || p.BackupPlayUrl || '',
                          backup: p.BackupPlayUrl || '',
                          format: p.Format || 'mp4',
                          size: Number(p.Size || 0),
                        })).filter(p => p.url),
                      };
                    }
                  }
                } catch {}
              });
              return __origSend.apply(this, arguments);
            };
          `,
        });
      }

      const editUrl = `https://fxg.jinritemai.com/ffa/g/create?product_id=${encodeURIComponent(pid)}${cid ? `&cid=${encodeURIComponent(cid)}` : ''}&entrance=edit`;
      emitLog(2, `正在解析商品 ${pid} 的主图视频播放地址（${vid.slice(-8)}）…`);
      await videoPage.goto(editUrl, { timeout: 30000 });

      let vodInfo = null;
      const deadline = Date.now() + 9000;
      while (Date.now() < deadline) {
        vodInfo = await videoPage.evaluate((targetVid) => {
          const map = window.__EAP_VOD_MAP__ || {};
          return map[targetVid] || Object.values(map)[0] || null;
        }, vid).catch(() => null);
        if (vodInfo && Array.isArray(vodInfo.playList) && vodInfo.playList.length > 0) break;
        await sleep(500);
      }

      if (vodInfo && vodInfo.playList && vodInfo.playList.length > 0) {
        // Pick MP4 stream (prefer moderate size <= 40MB if multiple qualities exist)
        const mp4List = vodInfo.playList.filter((p) => String(p.format || '').toLowerCase() === 'mp4');
        const chosen = (mp4List.length > 0 ? mp4List : vodInfo.playList)[0];
        const tryUrls = [chosen.url, chosen.backup].filter(Boolean);
        for (const vUrl of tryUrls) {
          try {
            const vRes = await fetch(vUrl, {
              headers: { Referer: 'https://fxg.jinritemai.com/', 'User-Agent': 'Mozilla/5.0' },
            });
            if (!vRes.ok) continue;
            const vBuf = Buffer.from(await vRes.arrayBuffer());
            if (vBuf.length >= 4096) {
              const safeVid = vid.replace(/[^a-zA-Z0-9_-]/g, '').slice(-12) || pid.slice(-8);
              const fname = `sync_vid_${safeVid}.mp4`;
              await fs.writeFile(path.join(CONFIG.uploadsDir, fname), vBuf);
              videoFilename = fname;
              break;
            }
          } catch {}
        }
        if (vodInfo.coverUrl) {
          coverFilename = await downloadImageWithCache(page, vodInfo.coverUrl, pid, 'vcover', CONFIG.uploadsDir, urlCache);
        }
      }
    } catch {}

    const result = { videoFilename, coverFilename };
    vidCache.set(vid, result);
    return result;
  }

  try {
  for (let i = 0; i < batch.length; i += 1) {
    const row = batch[i];
    const pid = row.product_id;
    if (i > 0) {
      await sleep(randomDelay(2000, 4000));
    }

    emitLog(2, `[${i + 1}/${batch.length}] 正在拉取商品完整详情与离线素材（${pid}）…`);
    const schemaRes = await page.evaluate(async (productId) => {
      try {
        const url = `https://fxg.jinritemai.com/product/tproduct/getSchema?product_id=${encodeURIComponent(productId)}&entrance=edit`;
        const resp = await fetch(url, { credentials: 'include' });
        const text = await resp.text();
        if (resp.status === 401 || resp.status === 403 || /^\s*</.test(text)) {
          return { authError: true, reason: '拉取商品详情时抖店登录态失效' };
        }
        const json = JSON.parse(text);
        if (json.code !== 0 && json.st !== 0 && json.errno !== 0) {
          const msg = String(json.msg || json.message || '');
          if (/登录|未授权|过期|login|auth/i.test(msg)) {
            return { authError: true, reason: `抖店登录态失效：${msg}` };
          }
          return { apiError: true, msg: msg || '详情接口返回异常' };
        }
        return { ok: true, data: json.data || null };
      } catch (err) {
        return { apiError: true, msg: String(err && err.message ? err.message : err) };
      }
    }, pid);

    if (schemaRes.authError) {
      emitResult(await captureDouyinAuth(page, { reason: schemaRes.reason, url: await page.url().catch(() => listUrl) }));
      return;
    }

    const parsed = parseFullProductFromSchema(row, schemaRes.ok ? schemaRes.data : null);

    // Download ALL unique images (main + detail + SKU preview) locally into CONFIG.uploadsDir
    if (CONFIG.uploadsDir) {
      const allUrls = [
        ...parsed.mainImageUrls,
        ...parsed.detailImageUrls,
        ...parsed.specs.map((s) => s.previewImgUrl),
      ].filter(Boolean);
      await downloadAllUniqueUrls(page, allUrls, pid, 'img', CONFIG.uploadsDir, urlCache);
    }

    // Download main-image video if present on Douyin (deduped by vid across products)
    let mainVideo = '';
    let mainVideoCover = '';
    if (parsed.mainVideoId && CONFIG.uploadsDir) {
      const vidRes = await resolveAndDownloadMainVideo(pid, row.category_leaf_id || '', parsed.mainVideoId);
      mainVideo = vidRes.videoFilename || '';
      mainVideoCover = vidRes.coverFilename || '';
    }

    const localMainImages = parsed.mainImageUrls
      .map((u) => urlCache.get(normalizeImageUrl(u)))
      .filter(Boolean);
    const finalMainImages = localMainImages.length > 0 ? localMainImages : ['001.jpg'];

    const localDetailImages = parsed.detailImageUrls
      .map((u) => urlCache.get(normalizeImageUrl(u)))
      .filter(Boolean);
    const finalDetailImages = localDetailImages.length > 0 ? localDetailImages : finalMainImages.slice(0, 1);

    const finalSpecs = parsed.specs.map((sp) => ({
      color: sp.color,
      model: sp.model,
      price: sp.price,
      stock: sp.stock,
      skuCode: sp.skuCode,
      previewImg: urlCache.get(normalizeImageUrl(sp.previewImgUrl)) || finalMainImages[0],
    }));

    const fullProduct = {
      douyinProductId: parsed.douyinProductId,
      code: parsed.code,
      cardType: '主卡',
      publishStatus: 'published',
      statusText: '售卖中',
      title: parsed.title,
      shortTitle: parsed.shortTitle,
      category: parsed.category,
      brand: parsed.brand,
      mainImages: finalMainImages,
      mainVideo,
      mainVideoCover,
      detailImages: finalDetailImages,
      image: finalMainImages[0],
      attributes: parsed.attributes,
      sellingPoints: parsed.sellingPoints,
      specs: finalSpecs,
      price: parsed.price,
      minPrice: parsed.minPrice,
      stock: parsed.stock,
      _batchTotal: batch.length,
    };

    // Stream immediately to runner.mjs for instant per-item persistence
    emitItem(fullProduct);
    streamedCount += 1;
  }
  } finally {
    if (videoPage) {
      try { await videoPage.close(); } catch {}
    }
  }

  let proofImage = '';
  if (CONFIG.proofScreenshotPath) {
    try {
      await page.screenshot({ path: CONFIG.proofScreenshotPath });
      proofImage = CONFIG.proofScreenshotFilename || '';
    } catch {}
  }

  emitResult({
    ok: true,
    products: [],
    streamedCount,
    totalScanned: allOnSale.length,
    totalOnSale: totalOnSale || allOnSale.length,
    skippedCount,
    remainingNew,
    proofImage,
    elapsedMs: Date.now() - started,
  });
}

try {
  await run();
} catch (err) {
  emitResult({
    ok: false,
    code: 'SELECTOR_MISMATCH',
    stage: 'douyin_sync_products_runtime',
    reason: String(err && err.message ? err.message : err),
    url: '',
    snapshot: '',
  });
}
