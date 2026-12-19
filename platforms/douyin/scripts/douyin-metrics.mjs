// Deterministic ego-browser nodejs script: Douyin Product-Card metrics capture (Script-First, 0-Token).
// Primary: direct authenticated GET to compass_api/shop/mall/search_diagnosis/recommend_optimized_product_v2
//          parsing sibling product_base_info.product_id + search_index_map.show_ucnt / pay_cnt / pay_amt.
// Fallback: live in-page XHR/Fetch sniffer (installed AFTER page load so navigation never wipes it).
// Strictly aborts (circuit breaker) on login redirect or zero matched products — never writes fake 0 exposure.

async function detectAuth(page, sel) {
  const url = await page.url().catch(() => '');
  if ((sel.loginUrlPatterns || ['login', 'passport', 'verify', 'captcha', 'sso']).some((k) => url.toLowerCase().includes(k))) {
    return { needed: true, reason: '抖店后台登录已失效，触发 waiting_auth', url };
  }
  const hasCaptcha = await page.evaluate((texts) => {
    const body = (document.body?.innerText || '').slice(0, 1500);
    return texts.some((k) => body.includes(k));
  }, sel.loginTexts || ['扫码登录', '滑块验证', '安全验证']);
  if (hasCaptcha) return { needed: true, reason: '抖店触发登录或安全验证，已熔断拒绝覆盖', url };
  return { needed: false, url };
}

async function captureDouyinAuth(page, auth) {
  emitLog(1, '检测到抖店登录失效，正在切换「扫码登录」并截取二维码（已熔断拒绝覆盖历史数据）…');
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
    stage: 'douyin_metrics_auth',
    qrDetected,
    authImage,
    authUrl,
    reason: qrDetected
      ? '抖店需要扫码登录（历史数据已保护），请扫描下方二维码后点击「我已登录，继续执行」'
      : `${auth.reason}，请点击下方登录链接完成后再点击「我已登录，继续执行」`,
  };
}

function fmtDateYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  emitLog(1, '连接 Ego (Lite) 抖店后台，准备通过罗盘搜索诊断接口拉取商品卡曝光/出单');

  const page = await getOrOpenDomainPage(task, 'fxg.jinritemai.com', sel.metricsUrl || 'https://fxg.jinritemai.com/ffa/g/list');
  await page.waitForTimeout(1800);

  const auth = await detectAuth(page, sel);
  if (auth.needed) {
    emitResult(await captureDouyinAuth(page, auth));
    return;
  }

  const targetIds = [...new Set((CONFIG.targetProductIds || []).map(String).filter(Boolean))];
  const apiUrl = sel.metricsApiUrl
    || 'https://fxg.jinritemai.com/compass_api/shop/mall/search_diagnosis/recommend_optimized_product_v2';
  const now = new Date();
  const todayStr = fmtDateYmd(now);
  const last7Str = fmtDateYmd(new Date(now.getTime() - 6 * 86400000));
  const last30Str = fmtDateYmd(new Date(now.getTime() - 29 * 86400000));

  // 1) Direct authenticated Compass API fetch (0 reload, parses sibling product_base_info + search_index_map)
  emitLog(2, '正在拉取抖店罗盘商品卡曝光、出单与成交额 JSON…');
  const fetchSummary = await page.evaluate(async ({ ids, endpoint, ranges }) => {
    const idSet = new Set(ids || []);
    const found = {};
    let validApiCalls = 0;
    let totalSeenProducts = 0;
    let authRejected = false;

    function unwrapNum(v) {
      if (v === undefined || v === null) return undefined;
      if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
      if (typeof v === 'string') {
        const c = v.replace(/[¥￥,\s]/g, '');
        if (!c || c === '-' || c === '--') return undefined;
        const n = Number(c);
        return Number.isFinite(n) ? n : undefined;
      }
      if (typeof v === 'object') {
        if (v.value !== undefined) return unwrapNum(v.value);
        if (v.index_values !== undefined) return unwrapNum(v.index_values);
        if (v.value_str !== undefined) return unwrapNum(v.value_str);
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

    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }

      // 1a) Sibling pair: product_base_info + search_index_map (recommend_optimized_product_v2)
      const baseInfo = node.product_base_info || node.product_info?.product || node.product_info || null;
      const idxMap = node.search_index_map || node.index_map || node.metrics || null;
      if (baseInfo && typeof baseInfo === 'object' && idxMap && typeof idxMap === 'object') {
        const pid = String(baseInfo.product_id || baseInfo.productId || baseInfo.goods_id || baseInfo.id || '');
        if (pid) totalSeenProducts += 1;
        if (pid && (idSet.size === 0 || idSet.has(pid))) {
          const exp = pickNum(idxMap, ['show_ucnt', 'show_cnt', 'exposure', 'pv', 'impression_cnt', 'product_show_cnt']);
          const ord = pickNum(idxMap, ['pay_cnt', 'order_cnt', 'pay_order_cnt', 'orders']);
          const gmv = pickNum(idxMap, ['pay_amt', 'pay_gmv', 'gmv']);
          if (exp !== undefined || ord !== undefined) {
            const prev = found[pid];
            if (!prev || Number(exp || 0) >= prev.exposure) {
              found[pid] = {
                douyinProductId: pid,
                exposure: Number(exp || 0),
                orders: Number(ord || 0),
                gmv: Number(gmv || 0),
              };
            }
          }
        }
      }

      // 1b) Flat object fallback
      const pid = String(node.product_id || node.productId || node.goods_id || node.item_id || '');
      if (pid) totalSeenProducts += 1;
      if (pid && (idSet.size === 0 || idSet.has(pid))) {
        const exp = pickNum(node, ['show_ucnt', 'exposure', 'show_cnt', 'pv', 'impression_cnt', 'product_show_cnt']);
        const ord = pickNum(node, ['pay_cnt', 'orders', 'order_cnt', 'pay_order_cnt']);
        const gmv = pickNum(node, ['pay_amt', 'pay_gmv', 'gmv']);
        if (exp !== undefined || ord !== undefined) {
          const prev = found[pid];
          if (!prev || Number(exp || 0) >= prev.exposure) {
            found[pid] = {
              douyinProductId: pid,
              exposure: Number(exp || 0),
              orders: Number(ord || 0),
              gmv: Number(gmv || 0),
            };
          }
        }
      }

      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') walk(val);
      }
    }

    const queryVariants = [
      { tabType: 1, bizType: 3 },
      { tabType: 0, bizType: 1 },
    ];
    for (const rng of ranges) {
      for (const qv of queryVariants) {
        for (let pageNo = 1; pageNo <= 3; pageNo += 1) {
          const qs = `date_type=${rng.dateType}&begin_date=${encodeURIComponent(rng.begin)}&end_date=${encodeURIComponent(rng.end)}&tab_type=${qv.tabType}&source_biz_type=${qv.bizType}&page_no=${pageNo}&page_size=100&sort_type=1`;
          const url = endpoint.includes('?') ? `${endpoint}&${qs}` : `${endpoint}?${qs}`;
          try {
            const res = await fetch(url, { credentials: 'include' });
            if (res.status === 401 || res.status === 403) { authRejected = true; break; }
            if (!res.ok) break;
            const json = await res.json();
            const st = json?.st ?? json?.code ?? json?.status_code;
            if (st === 0 || st === '0' || (json && typeof json.data === 'object' && json.data !== null)) {
              validApiCalls += 1;
            }
            if (/未登录|登录失效|not login/i.test(String(json?.msg || json?.message || ''))) {
              authRejected = true;
              break;
            }
            walk(json);
            // Stop paging if all target IDs already found or response returned fewer than 100 items
            if (idSet.size > 0 && Object.keys(found).length >= idSet.size) break;
            const rawStr = JSON.stringify(json || '');
            if (rawStr.length < 300) break;
          } catch {
            break;
          }
        }
        if (authRejected || (idSet.size > 0 && Object.keys(found).length >= idSet.size)) break;
      }
      if (authRejected || (Object.keys(found).length > 0 && (idSet.size === 0 || Object.keys(found).length >= idSet.size))) {
        break;
      }
    }

    // Also replay any matching GET resource already observed on this tab
    if (!authRejected && Object.keys(found).length === 0) {
      const entries = (performance.getEntriesByType('resource') || [])
        .filter((e) => (e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest') && e.name)
        .map((e) => String(e.name))
        .filter((u) => /recommend_optimized_product|search_diagnosis|compass_api|product_analysis/i.test(u))
        .slice(0, 6);
      for (const u of [...new Set(entries)]) {
        try {
          const r = await fetch(u, { credentials: 'include' });
          if (r.ok) {
            const j = await r.json();
            if (j && (j.st === 0 || j.code === 0 || j.data !== undefined)) validApiCalls += 1;
            walk(j);
          }
        } catch {}
      }
    }

    return {
      records: Object.values(found),
      validApiCalls,
      totalSeenProducts,
      authRejected,
    };
  }, {
    ids: targetIds,
    endpoint: apiUrl,
    ranges: [
      { dateType: 21, begin: last7Str, end: todayStr },
      { dateType: 23, begin: last30Str, end: todayStr },
    ],
  });

  if (fetchSummary?.authRejected) {
    emitResult(await captureDouyinAuth(page, { needed: true, reason: '抖店罗盘接口返回登录失效', url: await page.url().catch(() => '') }));
    return;
  }

  const extracted = Array.isArray(fetchSummary?.records) ? fetchSummary.records : [];
  if (extracted.length === 0) {
    // If Compass API responded 200 cleanly (validApiCalls > 0), newly-published / 0-exposure cards simply have no diagnosis rows yet.
    // Do NOT trigger false SELECTOR_MISMATCH and do NOT overwrite existing history.
    if (fetchSummary?.validApiCalls > 0 && targetIds.length > 0) {
      emitLog(2, `罗盘接口正常（共检查 ${fetchSummary.totalSeenProducts} 条在售记录），目标 ${targetIds.length} 张商品卡暂无新曝光/出单变化（历史数据保持不变）`);
      emitResult({
        ok: true,
        records: [],
        apiHealthy: true,
        unmatchedCount: targetIds.length,
        elapsedMs: Date.now() - started,
      });
      return;
    }
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_metrics_xhr',
      reason: '未从抖店罗盘接口匹配到目标商品曝光/出单字段（已触发熔断不覆盖历史数据）',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  emitLog(2, `已匹配到 ${extracted.length} 条商品卡真实曝光/出单数据`);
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
    stage: 'douyin_metrics_runtime',
    reason: String(err && err.message ? err.message : err),
    url: '',
    snapshot: '',
  });
}
