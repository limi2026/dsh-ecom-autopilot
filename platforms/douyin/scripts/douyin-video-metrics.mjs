// Deterministic ego-browser nodejs script: Douyin Compass Short-Video Analytics capture (Script-First, 0-Token).
// Primary: https://compass.jinritemai.com/shop/short-video/video-analysis (cell_info nested JSON)
// Secondary: https://fxg.jinritemai.com/ffa/content-tool/short-video (视频管理 real-time table/XHR)
// Strictly aborts (circuit breaker) on login redirect or zero matched records — never overwrites historical metrics with fake zeros.

async function detectAuth(page, sel) {
  const url = await page.url().catch(() => '');
  if ((sel.loginUrlPatterns || ['login', 'passport', 'verify', 'captcha', 'sso']).some((k) => url.toLowerCase().includes(k))) {
    return { needed: true, reason: '抖店罗盘登录已失效，已熔断拒绝覆盖历史视频数据', url };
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
    stage: 'douyin_video_metrics_auth',
    qrDetected: Boolean(authImage),
    authImage,
    authUrl: await page.url().catch(() => auth.url || 'https://compass.jinritemai.com'),
    reason: `${auth.reason}，完成后请点击「我已登录，继续执行」`,
  };
}

// Install live XHR/Fetch JSON sniffer AFTER navigation so window is never wiped!
async function installLiveSniffer(page, hints) {
  await page.evaluate((urlHints) => {
    window.__eapVideoMetrics = [];
    const matchHint = (url) => !urlHints.length || urlHints.some((h) => String(url || '').toLowerCase().includes(h));
    if (!window.__eapVideoMetricsInstalled) {
      window.__eapVideoMetricsInstalled = true;
      const origFetch = window.fetch;
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
          if (matchHint(url)) {
            res.clone().json().then((json) => window.__eapVideoMetrics.push({ url, json })).catch(() => {});
          }
        } catch {}
        return res;
      };
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (_method, url) {
        this.__eapVideoUrl = url;
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        this.addEventListener('load', function () {
          try {
            if (matchHint(this.__eapVideoUrl) && typeof this.responseText === 'string' && this.responseText.trim().startsWith('{')) {
              window.__eapVideoMetrics.push({ url: this.__eapVideoUrl, json: JSON.parse(this.responseText) });
            }
          } catch {}
        });
        return origSend.apply(this, arguments);
      };
    }
  }, hints);
}

async function replayObservedGetApis(page, patterns) {
  return page.evaluate(async (pats) => {
    window.__eapVideoMetrics = window.__eapVideoMetrics || [];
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
          window.__eapVideoMetrics.push({ url: u, json });
          okCount += 1;
        }
      } catch {}
    }
    return okCount;
  }, patterns);
}

async function clickTriggerTexts(page, texts) {
  const clicked = await page.evaluate((list) => {
    document.querySelectorAll('[data-eap-vmetric-trig]').forEach((el) => el.removeAttribute('data-eap-vmetric-trig'));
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
          target.setAttribute('data-eap-vmetric-trig', '1');
          return txt;
        }
      }
    }
    return '';
  }, texts);
  if (!clicked) return '';
  await page.waitForTimeout(150);
  try {
    await page.click('[data-eap-vmetric-trig="1"]', { label: clicked, timeout: 3000 });
  } catch {
    await page.evaluate(() => {
      const el = document.querySelector('[data-eap-vmetric-trig="1"]');
      if (el) el.click();
    });
  }
  return clicked;
}

async function extractVideoRecordsFromPage(page, targetIds, targetTitles) {
  return page.evaluate(({ ids, titles }) => {
    const idSet = new Set((ids || []).map(String).filter((x) => x && !x.startsWith('dy_vid_')));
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

    function matchesTarget(vid, title) {
      const cleanId = String(vid || '').trim();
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

    function recordHit({ vid, title, pid, exposure, clicks, orders, gmv }) {
      if (exposure === undefined && clicks === undefined && orders === undefined && gmv === undefined) return;
      if (!matchesTarget(vid, title)) return;
      const key = String(vid || title);
      const prev = found[key];
      const nextExp = exposure !== undefined ? Number(exposure) : (prev ? prev.exposure : 0);
      const nextClicks = clicks !== undefined ? Number(clicks) : (prev ? prev.clicks : 0);
      const nextOrders = orders !== undefined ? Number(orders) : (prev ? prev.orders : 0);
      const nextGmv = gmv !== undefined ? Number(gmv) : (prev ? prev.gmv : 0);
      if (!prev || nextExp >= prev.exposure) {
        found[key] = {
          contentType: 'video',
          douyinVideoId: String(vid || prev?.douyinVideoId || ''),
          douyinProductId: String(pid || prev?.douyinProductId || ''),
          title: String(title || prev?.title || ''),
          exposure: nextExp,
          clicks: nextClicks,
          orders: nextOrders,
          gmv: nextGmv,
        };
      }
    }

    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }

      // 1) Compass nested cell_info structure
      const ci = (node.cell_info && typeof node.cell_info === 'object') ? node.cell_info : node;
      const vInfo = ci.video_info?.video || ci.video_info || ci.short_video_info?.video || ci.short_video_info || ci.item_info || null;
      if (vInfo && typeof vInfo === 'object') {
        const vid = String(vInfo.video_id || vInfo.item_id || vInfo.aweme_id || vInfo.short_video_id || vInfo.content_id || '');
        const title = String(vInfo.video_title || vInfo.title || vInfo.item_title || '').trim();
        const pid = String(ci.product_info?.product?.product_id || ci.product_info?.product_id || '');
        const play = pickNum(ci, ['watch_cnt', 'play_cnt', 'video_play_cnt', 'exposure', 'show_cnt', 'pv', 'impression_cnt']);
        const clicks = pickNum(ci, ['product_click_cnt', 'goods_click_cnt', 'click_cnt', 'product_pv', 'clicks']);
        const orders = pickNum(ci, ['pay_cnt', 'pay_order_cnt', 'order_cnt', 'deal_cnt', 'orders']);
        const gmv = pickNum(ci, ['pay_amt', 'direct_pay_amt', 'pay_gmv', 'gmv']);
        if (vid || title) {
          recordHit({ vid, title, pid, exposure: play, clicks: clicks ?? 0, orders: orders ?? 0, gmv: gmv ?? 0 });
        }
      }

      // 2) Generic flat object
      const flatId = String(node.video_id || node.item_id || node.aweme_id || node.short_video_id || node.content_id || '');
      const flatTitle = String(node.video_title || node.title || node.item_title || node.content_title || '').trim();
      if (flatId || flatTitle) {
        const play = pickNum(node, ['play_cnt', 'watch_cnt', 'video_play_cnt', 'exposure', 'show_cnt', 'pv', 'impression_cnt']);
        const clicks = pickNum(node, ['product_click_cnt', 'goods_click_cnt', 'click_cnt', 'product_pv', 'clicks']);
        const orders = pickNum(node, ['pay_order_cnt', 'order_cnt', 'pay_cnt', 'deal_cnt', 'orders']);
        const gmv = pickNum(node, ['pay_amt', 'direct_pay_amt', 'direct_pay_amount', 'pay_gmv', 'gmv']);
        if (play !== undefined || clicks !== undefined || orders !== undefined || gmv !== undefined) {
          recordHit({
            vid: flatId,
            title: flatTitle,
            pid: String(node.product_id || node.productId || ''),
            exposure: play,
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

    for (const cap of (window.__eapVideoMetrics || [])) {
      walk(cap.json);
    }

    // 3) Rendered table DOM fallback
    if (Object.keys(found).length === 0) {
      const headers = [...document.querySelectorAll('table thead th, [role="columnheader"]')]
        .map((th) => (th.innerText || '').trim());
      const expCol = headers.findIndex((h) => /观看次数|播放|曝光|浏览/.test(h));
      const ordCol = headers.findIndex((h) => /成交订单|支付订单|订单数/.test(h));
      const gmvCol = headers.findIndex((h) => /直接支付金额|成交金额|支付金额/.test(h));
      const clickCol = headers.findIndex((h) => /商品点击|点击次数/.test(h));

      const rows = [...document.querySelectorAll('table tbody tr, [class*="table-row"]')];
      for (const row of rows) {
        const txt = (row.innerText || '').trim();
        if (!txt || txt.length < 8) continue;
        const idMatch = /ID\s*[:：]?\s*(\d{15,22})/.exec(txt) || /(?:^|\D)(7\d{17,20})(?:\D|$)/.exec(txt);
        const vid = idMatch ? idMatch[1] : String(row.getAttribute('data-row-key') || '').trim();
        const lines = txt.split('\n').map((s) => s.trim()).filter(Boolean);
        const rowTitle = lines[0] || '';
        if (!matchesTarget(vid, rowTitle)) continue;

        const cells = [...row.querySelectorAll('td')].map((td) => (td.innerText || '').trim());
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
          recordHit({ vid, title: rowTitle, exposure: exp ?? 0, clicks: clk ?? 0, orders: ord ?? 0, gmv: gmv ?? 0 });
        }
      }
    }

    return Object.values(found);
  }, { ids: targetIds, titles: targetTitles });
}

async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const analyticsUrl = sel.analyticsUrl
    || 'https://compass.jinritemai.com/shop/short-video/video-analysis';
  const managementUrl = sel.managementUrl
    || 'https://fxg.jinritemai.com/ffa/content-tool/short-video';
  const urlHints = sel.xhrAnalyticsUrlHints || ['short_video', 'video', 'compass_api', 'compass', 'content', 'analysis', 'item', 'list'];
  const targetVideoIds = CONFIG.targetVideoIds || [];
  const targetTitles = CONFIG.targetTitles || [];

  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  emitLog(1, '连接抖店罗盘短视频分析页，准备拦截 XHR/Fetch JSON 取数…');
  const page = await getOrOpenDomainPage(task, 'compass.jinritemai.com', analyticsUrl);

  // 1) Navigate FIRST, then install sniffer so window is NEVER wiped!
  await page.goto(analyticsUrl, { timeout: 35000 }).catch(() => {});
  await page.waitForTimeout(3500);

  const auth = await detectAuth(page, sel);
  if (auth.needed) {
    emitResult(await captureAuth(page, auth));
    return;
  }

  await installLiveSniffer(page, urlHints);

  // 2) Replay observed GET APIs from initial load
  await replayObservedGetApis(page, ['short_video', 'video', 'compass_api']);
  let extracted = await extractVideoRecordsFromPage(page, targetVideoIds, targetTitles);

  // 3) Trigger live date switch to fire signed XHR into active sniffer
  const realTargetCount = targetVideoIds.filter((x) => x && !String(x).startsWith('dy_vid_')).length;
  if (extracted.length === 0 || (realTargetCount > 1 && extracted.length < realTargetCount)) {
    emitLog(2, '正在切换罗盘统计周期以触发实时 XHR 取数（近30日/近7日）…');
    for (const trig of [['近30天', '近30日'], ['近7天', '近7日'], ['查询']]) {
      const hit = await clickTriggerTexts(page, trig);
      if (hit) {
        await page.waitForTimeout(2400);
        const more = await extractVideoRecordsFromPage(page, targetVideoIds, targetTitles);
        if (more.length > extracted.length) extracted = more;
        if (extracted.length >= Math.max(1, realTargetCount)) break;
      }
    }
  }

  // 4) Secondary 0-Token fallback: Douyin 「短视频管理」
  if (extracted.length === 0) {
    emitLog(2, '罗盘暂未匹配到目标视频，自动切至抖店「短视频管理」获取实时播放与成交数据…');
    const fxgPage = await getOrOpenDomainPage(task, 'fxg.jinritemai.com', managementUrl);
    await fxgPage.goto(managementUrl, { timeout: 35000 }).catch(() => {});
    await fxgPage.waitForTimeout(3000);
    const fxgAuth = await detectAuth(fxgPage, sel);
    if (fxgAuth.needed) {
      emitResult(await captureAuth(fxgPage, fxgAuth));
      return;
    }
    await installLiveSniffer(fxgPage, [...urlHints, 'short_video', 'video', 'list']);
    await clickTriggerTexts(fxgPage, ['视频管理']);
    await fxgPage.waitForTimeout(1600);
    await clickTriggerTexts(fxgPage, ['近30日', '近30天']);
    await fxgPage.waitForTimeout(400);
    await clickTriggerTexts(fxgPage, ['查询']);
    await fxgPage.waitForTimeout(2600);
    extracted = await extractVideoRecordsFromPage(fxgPage, targetVideoIds, targetTitles);
  }

  if (!extracted || extracted.length === 0) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_video_metrics_xhr',
      reason: '未从罗盘短视频分析与视频管理页匹配到目标视频播放/点击/成交字段（已熔断保护历史数据，交由 Agent 自愈）',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  emitLog(2, `已匹配到 ${extracted.length} 条带货视频真实播放/成交数据`);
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
    stage: 'douyin_video_metrics_runtime',
    reason: String(err && err.message ? err.message : err),
    url: '',
    snapshot: '',
  });
}
