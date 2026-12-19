// Deterministic ego-browser nodejs script: Douyin Graphic-Note Analytics capture (Script-First, 0-Token).
// Primary: https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=management (图文运营→图文管理: 观看次数/GPM/直接支付金额, 近7日+近30日, XHR+DOM 双路合并)
// Secondary (enrichment / fallback): https://compass.jinritemai.com/shop/graphic/graphic-analysis (artc_video/list cell_info JSON)
// Strictly aborts (circuit breaker) on login redirect or zero matched records — never overwrites historical metrics with fake zeros.

async function detectAuth(page, sel) {
  const url = await page.url().catch(() => '');
  if ((sel.loginUrlPatterns || ['login', 'passport', 'verify', 'captcha', 'sso']).some((k) => url.toLowerCase().includes(k))) {
    return { needed: true, reason: '抖店罗盘登录已失效，已熔断拒绝覆盖历史图文数据', url };
  }
  const hasLogin = await page.evaluate((texts) => {
    const body = (document.body?.innerText || '').slice(0, 1500);
    return texts.some((k) => body.includes(k));
  }, sel.loginTexts || ['扫码登录', '滑块验证', '安全验证']);
  if (hasLogin) return { needed: true, reason: '罗盘触发登录或安全验证，已熔断保护历史数据', url };
  return { needed: false, url };
}

async function captureAuth(page, auth) {
  let authImage = '';
  if (CONFIG.authScreenshotPath) {
    try { await page.screenshot({ path: CONFIG.authScreenshotPath }); authImage = CONFIG.authScreenshotFilename || ''; } catch {}
  }
  return {
    ok: false,
    code: 'WAITING_AUTH',
    stage: 'douyin_note_metrics_auth',
    qrDetected: Boolean(authImage),
    authImage,
    authUrl: await page.url().catch(() => auth.url || 'https://compass.jinritemai.com'),
    reason: `${auth.reason}，完成后请点击「我已登录，继续执行」`,
  };
}

// Install live XHR/Fetch JSON sniffer AFTER navigation so window is never wiped!
async function installLiveSniffer(page, hints) {
  await page.evaluate((urlHints) => {
    window.__eapNoteMetrics = [];
    const matchHint = (url) => !urlHints.length || urlHints.some((h) => String(url || '').toLowerCase().includes(h));
    if (!window.__eapNoteMetricsInstalled) {
      window.__eapNoteMetricsInstalled = true;
      const origFetch = window.fetch;
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
          if (matchHint(url)) {
            res.clone().json().then((json) => window.__eapNoteMetrics.push({ url, json })).catch(() => {});
          }
        } catch {}
        return res;
      };
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (_method, url) {
        this.__eapNoteUrl = url;
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        this.addEventListener('load', function () {
          try {
            if (matchHint(this.__eapNoteUrl) && typeof this.responseText === 'string' && this.responseText.trim().startsWith('{')) {
              window.__eapNoteMetrics.push({ url: this.__eapNoteUrl, json: JSON.parse(this.responseText) });
            }
          } catch {}
        });
        return origSend.apply(this, arguments);
      };
    }
  }, hints);
}

// Replay matching GET APIs observed during initial page load via performance.getEntriesByType('resource')
async function replayObservedGetApis(page, patterns) {
  return page.evaluate(async (pats) => {
    window.__eapNoteMetrics = window.__eapNoteMetrics || [];
    const entries = (performance.getEntriesByType('resource') || [])
      .filter((e) => (e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest') && e.name)
      .map((e) => String(e.name));
    const unique = [...new Set(entries)].filter((u) => pats.some((p) => u.toLowerCase().includes(p))).slice(0, 8);
    let okCount = 0;
    for (const u of unique) {
      try {
        const res = await fetch(u, { credentials: 'include' });
        if (!res.ok) continue;
        const json = await res.json();
        if (json && typeof json === 'object') {
          window.__eapNoteMetrics.push({ url: u, json });
          okCount += 1;
        }
      } catch {}
    }
    return okCount;
  }, patterns);
}

// Click a visible button/tab by exact text inside loaded page to trigger fresh signed XHR without page reload
async function clickTriggerTexts(page, texts) {
  const clicked = await page.evaluate((list) => {
    document.querySelectorAll('[data-eap-metric-trig]').forEach((el) => el.removeAttribute('data-eap-metric-trig'));
    const tiers = [
      [...document.querySelectorAll('button, a, [role="button"], [role="tab"]')],
      [...document.querySelectorAll('span, label, li')],
      [...document.querySelectorAll('div')],
    ];
    for (const key of list) {
      for (let ti = 0; ti < tiers.length; ti += 1) {
        for (const el of tiers[ti]) {
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || st.pointerEvents === 'none') continue;
          const r = el.getBoundingClientRect();
          if (r.width < 16 || r.height < 14) continue;
          const txt = (el.innerText || '').trim();
          if (txt !== key) continue;
          if (ti === 2 && el.querySelector('button, a, [role="button"]')) continue;
          if (ti === 2 && [...el.children].some((c) => (c.innerText || '').trim() === txt)) continue;
          const target = (ti === 1 && el.closest('button, a, [role="button"], [role="tab"]')) || el;
          target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          target.setAttribute('data-eap-metric-trig', '1');
          return txt;
        }
      }
    }
    return '';
  }, texts);
  if (!clicked) return '';
  await page.waitForTimeout(150);
  try {
    await page.click('[data-eap-metric-trig="1"]', { label: clicked, timeout: 3000 });
  } catch {
    await page.evaluate(() => {
      const el = document.querySelector('[data-eap-metric-trig="1"]');
      if (el) el.click();
    });
  }
  return clicked;
}

// Parse Compass artc_video/list cell_info nested payloads + flat JSON payloads + rendered table DOM
async function extractNoteRecordsFromPage(page, targetIds, targetTitles) {
  return page.evaluate(({ ids, titles }) => {
    const idSet = new Set((ids || []).map(String).filter((x) => x && !x.startsWith('dy_note_')));
    const titleList = (titles || []).map((t) => String(t || '').trim()).filter((t) => t.length >= 4);
    const found = {};

    function unwrapNum(v) {
      if (v === undefined || v === null) return undefined;
      if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
      if (typeof v === 'string') {
        const cleaned = v.replace(/[¥￥,\s]/g, '');
        if (!cleaned || cleaned === '-' || cleaned === '--') return undefined;
        const n = Number(cleaned);
        return Number.isFinite(n) ? n : undefined;
      }
      if (typeof v === 'object') {
        if (v.index_values !== undefined) return unwrapNum(v.index_values);
        if (v.value !== undefined) return unwrapNum(v.value);
        if (v.value_str !== undefined) return unwrapNum(v.value_str);
        if (v.num !== undefined) return unwrapNum(v.num);
      }
      return undefined;
    }

    function pickNum(obj, keys) {
      if (!obj || typeof obj !== 'object') return undefined;
      for (const k of keys) {
        if (obj[k] !== undefined && obj[k] !== null) {
          const n = unwrapNum(obj[k]);
          if (n !== undefined) return n;
        }
      }
      return undefined;
    }

    function normalizeTitle(s) {
      return String(s || '').replace(/[\s…\.]+$/g, '').trim();
    }

    function matchesTarget(nid, title) {
      const cleanId = String(nid || '').trim();
      const cleanTitle = normalizeTitle(title);
      if (idSet.size === 0 && titleList.length === 0) return Boolean(cleanId || cleanTitle);
      if (cleanId && idSet.has(cleanId)) return true;
      if (cleanTitle && cleanTitle.length >= 4) {
        for (const t of titleList) {
          const nt = normalizeTitle(t);
          if (!nt) continue;
          const prefixLen = Math.min(10, nt.length, cleanTitle.length);
          if (
            cleanTitle.includes(nt)
            || nt.includes(cleanTitle)
            || (prefixLen >= 8 && cleanTitle.slice(0, prefixLen) === nt.slice(0, prefixLen))
          ) {
            return true;
          }
        }
      }
      return false;
    }

    function recordHit({ nid, title, pid, exposure, clicks, orders, gmv }) {
      if (exposure === undefined && clicks === undefined && orders === undefined && gmv === undefined) return;
      if (!matchesTarget(nid, title)) return;
      const key = String(nid || title);
      const prev = found[key];
      const nextExp = Math.max(exposure !== undefined ? Number(exposure) : 0, prev ? Number(prev.exposure || 0) : 0);
      const nextClicks = Math.max(clicks !== undefined ? Number(clicks) : 0, prev ? Number(prev.clicks || 0) : 0);
      const nextOrders = Math.max(orders !== undefined ? Number(orders) : 0, prev ? Number(prev.orders || 0) : 0);
      const nextGmv = Math.max(gmv !== undefined ? Number(gmv) : 0, prev ? Number(prev.gmv || 0) : 0);
      found[key] = {
        contentType: 'note',
        douyinNoteId: String(nid || prev?.douyinNoteId || ''),
        douyinProductId: String(pid || prev?.douyinProductId || ''),
        title: String(title || prev?.title || ''),
        exposure: nextExp,
        clicks: nextClicks,
        orders: nextOrders,
        gmv: nextGmv,
      };
    }

    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }

      // 1) Compass nested cell_info structure (compass_api/shop/video/artc_video/list)
      const ci = (node.cell_info && typeof node.cell_info === 'object') ? node.cell_info : node;
      const gInfo = ci.graphic_info?.graphic || ci.graphic_info || ci.artc_info?.graphic || ci.artc_info || null;
      if (gInfo && typeof gInfo === 'object') {
        const nid = String(gInfo.graphic_id || gInfo.item_id || gInfo.note_id || gInfo.content_id || '');
        const title = String(gInfo.graphic_title || gInfo.title || gInfo.item_title || '').trim();
        const pid = String(ci.product_info?.product?.product_id || ci.product_info?.product_id || '');
        const exp = pickNum(ci, ['watch_cnt', 'watch_count', 'graphic_watch_cnt', 'view_cnt', 'view_count', 'read_cnt', 'exposure', 'show_cnt', 'play_cnt', 'pv', 'impression_cnt', 'graphic_show_cnt']);
        const clicks = pickNum(ci, ['product_click_cnt', 'goods_click_cnt', 'click_cnt', 'product_pv', 'clicks']);
        const orders = pickNum(ci, ['pay_cnt', 'pay_order_cnt', 'order_cnt', 'deal_cnt', 'orders']);
        const gmv = pickNum(ci, ['pay_amt', 'direct_pay_amt', 'direct_pay_amount', 'pay_gmv', 'gmv']);
        if (nid || title) {
          recordHit({ nid, title, pid, exposure: exp, clicks: clicks ?? 0, orders: orders ?? 0, gmv: gmv ?? 0 });
        }
      }

      // 2) Generic flat object (Douyin 图文管理 JSON or legacy Compass JSON)
      const flatId = String(node.graphic_id || node.item_id || node.note_id || node.content_id || node.aweme_id || node.id || '');
      const flatTitle = String(node.graphic_title || node.title || node.item_title || node.content_title || '').trim();
      if ((flatId && /^\d{15,22}$/.test(flatId)) || flatTitle) {
        const exp = pickNum(node, ['watch_cnt', 'watch_count', 'graphic_watch_cnt', 'view_cnt', 'view_count', 'read_cnt', 'exposure', 'show_cnt', 'play_cnt', 'pv', 'impression_cnt', 'graphic_show_cnt']);
        const clicks = pickNum(node, ['product_click_cnt', 'goods_click_cnt', 'click_cnt', 'product_pv', 'clicks']);
        const orders = pickNum(node, ['pay_order_cnt', 'order_cnt', 'pay_cnt', 'deal_cnt', 'orders']);
        const gmv = pickNum(node, ['direct_pay_amt', 'direct_pay_amount', 'pay_amt', 'pay_gmv', 'gmv']);
        if (exp !== undefined || clicks !== undefined || orders !== undefined || gmv !== undefined) {
          recordHit({
            nid: /^\d{15,22}$/.test(flatId) ? flatId : '',
            title: flatTitle,
            pid: String(node.product_id || node.productId || ''),
            exposure: exp,
            clicks: clicks ?? 0,
            orders: orders ?? 0,
            gmv: gmv ?? 0,
          });
        }
      }

      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') walk(val);
      }
    }

    for (const cap of (window.__eapNoteMetrics || [])) {
      walk(cap.json);
    }

    // 3) Rendered table DOM extraction — ALWAYS merge with XHR (prevents all-zero XHR field mismatches from hiding real visible 观看次数/直接支付金额!)
    {
      const allTheads = [...document.querySelectorAll('table thead')];
      const metricThead = allTheads.find((th) => /观看次数|曝光|浏览|播放|直接支付金额/.test(th.innerText || '')) || allTheads[0];
      const headers = metricThead
        ? [...metricThead.querySelectorAll('th')].map((th) => (th.innerText || '').trim())
        : [...document.querySelectorAll('[role="columnheader"]')].map((th) => (th.innerText || '').trim());
      const expCol = headers.findIndex((h) => /观看次数|曝光|浏览|播放/.test(h));
      const ordCol = headers.findIndex((h) => /成交订单|支付订单|订单数|成交件数/.test(h));
      const gmvCol = headers.findIndex((h) => /直接支付金额|成交金额|支付金额/.test(h));
      const clickCol = headers.findIndex((h) => /商品点击|点击次数/.test(h));

      const rows = [...document.querySelectorAll('table tbody tr, [class*="table-row"]')];
      for (const row of rows) {
        const txt = (row.innerText || '').trim();
        if (!txt || txt.length < 8) continue;
        // 优先取图文ID（排除「商品ID: 3856...」）
        const cells = [...row.querySelectorAll('td')].map((td) => (td.innerText || '').trim());
        const firstCellTxt = cells[0] || txt;
        const noteIdMatch = /(?:^|[^商品])ID\s*[:：]?\s*(\d{15,22})/.exec(firstCellTxt)
          || /(?:^|\D)(7\d{17,20})(?:\D|$)/.exec(firstCellTxt)
          || /(?:^|\D)(7\d{17,20})(?:\D|$)/.exec(txt);
        const prodIdMatch = /商品ID\s*[:：]?\s*(\d{15,22})/.exec(txt);
        const nid = noteIdMatch ? noteIdMatch[1] : String(row.getAttribute('data-row-key') || '').trim();
        const pid = prodIdMatch ? prodIdMatch[1] : '';
        const lines = firstCellTxt.split('\n').map((s) => s.trim()).filter(Boolean);
        const rowTitle = lines[0] || '';
        if (!matchesTarget(nid, rowTitle)) continue;

        const parseCell = (idx) => {
          if (idx < 0 || idx >= cells.length) return undefined;
          const raw = cells[idx].replace(/[¥￥,\s]/g, '');
          if (!raw || raw === '-' || raw === '--') return undefined;
          if (/万$/.test(raw)) {
            const n = Number(raw.replace(/万$/, ''));
            return Number.isFinite(n) ? Math.round(n * 10000) : undefined;
          }
          const n = Number(raw);
          return Number.isFinite(n) ? n : undefined;
        };
        const exp = parseCell(expCol);
        const ord = parseCell(ordCol);
        const gmv = parseCell(gmvCol);
        const clk = parseCell(clickCol);
        if (exp !== undefined || ord !== undefined || gmv !== undefined) {
          recordHit({ nid, pid, title: rowTitle, exposure: exp ?? 0, clicks: clk ?? 0, orders: ord ?? 0, gmv: gmv ?? 0 });
        }
      }
    }

    return Object.values(found);
  }, { ids: targetIds, titles: targetTitles });
}

function mergeMetricRecords(baseList = [], incomingList = []) {
  const map = new Map();
  const upsert = (rec) => {
    if (!rec) return;
    const key = String(rec.douyinNoteId || rec.title || '');
    if (!key) return;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...rec });
    } else {
      map.set(key, {
        ...prev,
        douyinNoteId: rec.douyinNoteId || prev.douyinNoteId || '',
        douyinProductId: rec.douyinProductId || prev.douyinProductId || '',
        title: (rec.title && rec.title.length >= (prev.title || '').length) ? rec.title : prev.title,
        exposure: Math.max(Number(prev.exposure || 0), Number(rec.exposure || 0)),
        clicks: Math.max(Number(prev.clicks || 0), Number(rec.clicks || 0)),
        orders: Math.max(Number(prev.orders || 0), Number(rec.orders || 0)),
        gmv: Math.max(Number(prev.gmv || 0), Number(rec.gmv || 0)),
      });
    }
  };
  for (const r of baseList) upsert(r);
  for (const r of incomingList) upsert(r);
  return [...map.values()];
}

async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const managementUrl = sel.managementUrl
    || 'https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=management&from=doudian_pc_graphic_menu';
  const analyticsUrl = sel.analyticsUrl
    || 'https://compass.jinritemai.com/shop/graphic/graphic-analysis?data_type=23&from_page=%2Fffa%2Fcontent-tool%2Fimage-text-operation&from=doudian_pc_graphic_menu';
  const urlHints = sel.xhrAnalyticsUrlHints || ['artc_video', 'graphic', 'image_text', 'compass_api', 'compass', 'content', 'analysis', 'item', 'list'];
  const targetNoteIds = CONFIG.targetNoteIds || [];
  const targetTitles = CONFIG.targetTitles || [];
  const realTargetCount = targetNoteIds.filter((x) => x && !String(x).startsWith('dy_note_')).length;

  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  let extracted = [];

  // 1) Primary 0-Token source: 抖店「图文运营 → 图文管理」(直接展示实时 观看次数/GPM/直接支付金额 与真实图文ID，无需跨罗盘单日延迟！)
  emitLog(1, '连接抖店「图文运营 → 图文管理」，读取实时观看次数与成交数据…');
  const fxgPage = await getOrOpenDomainPage(task, 'fxg.jinritemai.com', managementUrl);
  await fxgPage.goto(managementUrl, { timeout: 35000 }).catch(() => {});
  await fxgPage.waitForTimeout(3200);

  const fxgAuth = await detectAuth(fxgPage, sel);
  if (fxgAuth.needed) {
    emitResult(await captureAuth(fxgPage, fxgAuth));
    return;
  }

  await installLiveSniffer(fxgPage, [...urlHints, 'image_text', 'graphic', 'operation', 'manage', 'list']);
  // 先直接采集页面默认「近7日」已渲染表格与接口数据
  await replayObservedGetApis(fxgPage, ['image_text', 'graphic', 'operation', 'manage', 'list']);
  extracted = mergeMetricRecords(extracted, await extractNoteRecordsFromPage(fxgPage, targetNoteIds, targetTitles));

  // 再切至「近30日」+ 点「查询」，合并补齐超过 7 天的历史图文累计观看与成交
  emitLog(2, '正在切换「近30日」周期并合并图文管理观看次数与直接支付金额…');
  const hit30 = await clickTriggerTexts(fxgPage, ['近30日', '近30天']);
  if (hit30) {
    await fxgPage.waitForTimeout(450);
    await clickTriggerTexts(fxgPage, ['查询']);
    await fxgPage.waitForTimeout(2600);
    extracted = mergeMetricRecords(extracted, await extractNoteRecordsFromPage(fxgPage, targetNoteIds, targetTitles));
  }

  // 2) Secondary fallback / enrichment: 若图文管理未匹配到记录或曝光全为 0，再补查抖店罗盘图文分析页
  const hasAnySignal = extracted.some((r) => Number(r.exposure || 0) > 0 || Number(r.orders || 0) > 0 || Number(r.gmv || 0) > 0);
  if (extracted.length === 0 || (!hasAnySignal && realTargetCount > 0)) {
    emitLog(2, '图文管理暂无非零曝光记录，自动补查抖店罗盘图文分析页（近30日/近7日）…');
    const page = await getOrOpenDomainPage(task, 'compass.jinritemai.com', analyticsUrl);
    await page.goto(analyticsUrl, { timeout: 35000 }).catch(() => {});
    await page.waitForTimeout(3500);

    const auth = await detectAuth(page, sel);
    if (auth.needed) {
      if (extracted.length === 0) {
        emitResult(await captureAuth(page, auth));
        return;
      }
    } else {
      await installLiveSniffer(page, urlHints);
      await replayObservedGetApis(page, ['artc_video', 'graphic', 'image_text', 'compass_api']);
      extracted = mergeMetricRecords(extracted, await extractNoteRecordsFromPage(page, targetNoteIds, targetTitles));

      const stillNoSignal = !extracted.some((r) => Number(r.exposure || 0) > 0 || Number(r.orders || 0) > 0);
      if (extracted.length === 0 || stillNoSignal || (realTargetCount > 1 && extracted.length < realTargetCount)) {
        for (const trig of [['近30天', '近30日'], ['近7天', '近7日'], ['查询']]) {
          const hit = await clickTriggerTexts(page, trig);
          if (hit) {
            await page.waitForTimeout(2400);
            extracted = mergeMetricRecords(extracted, await extractNoteRecordsFromPage(page, targetNoteIds, targetTitles));
            if (extracted.some((r) => Number(r.exposure || 0) > 0) && extracted.length >= Math.max(1, realTargetCount)) break;
          }
        }
      }
    }
  }

  if (!extracted || extracted.length === 0) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_note_metrics_xhr',
      reason: '未从图文管理页与罗盘图文分析页匹配到目标图文曝光/观看/成交字段（已熔断保护历史数据，交由 Agent 自愈）',
      url: await fxgPage.url().catch(() => ''),
      snapshot: await safeSnapshot(fxgPage),
    });
    return;
  }

  const totalViews = extracted.reduce((s, r) => s + Number(r.exposure || 0), 0);
  emitLog(2, `已同步 ${extracted.length} 条图文真实数据（累计观看/曝光 ${totalViews}，来源：图文管理）`);
  emitResult({
    ok: true,
    records: extracted,
    elapsedMs: Date.now() - started,
  });
}

try {
  await run();
} catch (err) {
  emitResult({
    ok: false,
    code: 'SELECTOR_MISMATCH',
    stage: 'douyin_note_metrics_runtime',
    reason: String(err && err.message ? err.message : err),
    url: '',
    snapshot: '',
  });
}
