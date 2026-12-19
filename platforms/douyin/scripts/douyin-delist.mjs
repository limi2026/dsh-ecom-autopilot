// Deterministic ego-browser nodejs script: Douyin sub-card delist SOP (single or batch).
// Only called AFTER local hard lock verifies cardType === '副卡' && orders === 0 && exposure === 0.
// Strictly verifies target row exists, clicks real <a>/<button>, confirms modal, re-queries to verify
// status is NO LONGER "售卖中", and captures a webpage proof screenshot before returning ok: true!
// Uses shared helpers from _common.mjs (emitLog, emitResult, acquireTaskSpace, getOrOpenDomainPage, safeSnapshot).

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
    stage: 'douyin_delist_auth',
    qrDetected,
    authImage,
    authUrl,
    reason: qrDetected
      ? '抖店需要扫码登录，请扫描下方二维码后点击「我已登录，继续执行」'
      : `${auth.reason}，请点击下方登录链接完成后再点击「我已登录，继续执行」`,
  };
}

async function clickSearchButton(page, sel) {
  const hasSearchBtn = await page.evaluate((texts) => {
    document.querySelectorAll('[data-eap-search-btn]').forEach((e) => e.removeAttribute('data-eap-search-btn'));
    for (const b of document.querySelectorAll('button')) {
      const t = (b.innerText || '').replace(/\s+/g, '');
      const r = b.getBoundingClientRect();
      if (r.width > 20 && r.height > 16 && texts.includes(t)) {
        b.setAttribute('data-eap-search-btn', '1');
        return true;
      }
    }
    return false;
  }, sel.searchButtonTexts || ['查询', '搜索']);
  if (hasSearchBtn) {
    await page.click('[data-eap-search-btn="1"]', { label: 'search product to delist' }).catch(() => {});
  }
}

async function inspectTargetRow(page, pid, delistTexts) {
  return page.evaluate(({ texts, pid }) => {
    document.querySelectorAll('[data-eap-delist-btn], [data-eap-row-more], [data-eap-target-row]').forEach((e) => {
      e.removeAttribute('data-eap-delist-btn');
      e.removeAttribute('data-eap-row-more');
      e.removeAttribute('data-eap-target-row');
    });
    const rows = [...document.querySelectorAll('tr, [class*="table-row"]')];
    const matchedRow = rows.find((tr) => (tr.innerText || '').includes(pid));
    if (!matchedRow) {
      return { rowFound: false, onSale: false, alreadyDelisted: false, hasDelistBtn: false, hasMore: false, statusText: '' };
    }
    matchedRow.setAttribute('data-eap-target-row', '1');
    const rowTxt = (matchedRow.innerText || '').replace(/\s+/g, ' ');
    const onSale = /售卖中|在售中|出售中/.test(rowTxt);
    const alreadyDelisted = /已下架|仓库中|已停售|商家下架|平台下架/.test(rowTxt);

    // Strictly prefer real clickable <a> / <button> elements first (NEVER the outer 86px wrapper <span>!)
    let targetEl = null;
    for (const selector of ['a, button', 'span']) {
      const els = [...matchedRow.querySelectorAll(selector)];
      for (const el of els) {
        const t = (el.innerText || '').replace(/\s+/g, '');
        if (!texts.includes(t)) continue;
        const r = el.getBoundingClientRect();
        const st = window.getComputedStyle(el);
        if (r.width >= 10 && r.height >= 10 && r.width <= 120 && st.display !== 'none' && st.visibility !== 'hidden' && !el.disabled) {
          targetEl = el;
          break;
        }
      }
      if (targetEl) break;
    }

    if (targetEl) {
      targetEl.setAttribute('data-eap-delist-btn', '1');
    }

    const moreEl = [...matchedRow.querySelectorAll('a, button')].find((el) => (el.innerText || '').replace(/\s+/g, '') === '更多');
    if (moreEl) moreEl.setAttribute('data-eap-row-more', '1');

    const statusMatch = rowTxt.match(/售卖中|在售中|出售中|已下架|仓库中|已停售|审核中|草稿|商家下架/);
    return {
      rowFound: true,
      onSale,
      alreadyDelisted,
      hasDelistBtn: Boolean(targetEl),
      hasMore: Boolean(moreEl),
      statusText: statusMatch ? statusMatch[0] : '',
      rowSnippet: rowTxt.slice(0, 220),
    };
  }, { texts: delistTexts, pid: String(CONFIG.douyinProductId || '') });
}

async function captureProof(page) {
  if (!CONFIG.proofScreenshotPath) return '';
  try {
    await page.evaluate(() => {
      const row = document.querySelector('[data-eap-target-row="1"]');
      if (row) row.scrollIntoView({ block: 'center' });
    }).catch(() => {});
    await page.waitForTimeout(300);
    await page.screenshot({ path: CONFIG.proofScreenshotPath });
    return CONFIG.proofScreenshotFilename || '';
  } catch {
    return '';
  }
}

async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const pid = String(CONFIG.douyinProductId || '').trim();
  const delistTexts = sel.delistButtonTexts || ['下架', '下架商品'];

  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  emitLog(1, `连接 Ego (Lite) 抖店商品管理页，定位待下架副卡 ${pid}`);

  const listUrl = sel.productListUrl || 'https://fxg.jinritemai.com/ffa/g/list?tab=all';
  const page = await getOrOpenDomainPage(task, 'fxg.jinritemai.com', listUrl);
  const curUrl = await page.url().catch(() => '');
  if (!curUrl.includes('/ffa/g/list')) {
    await page.goto(listUrl, { timeout: 30000 });
  }
  await page.waitForTimeout(1500);

  const auth = await detectAuth(page, sel);
  if (auth.needed) {
    emitResult(await captureDouyinAuth(page, auth));
    return;
  }

  // Ensure "全部" tab is active
  const liveUrl = await page.url().catch(() => '');
  if (!liveUrl.includes('tab=all')) {
    const clickedAll = await page.evaluate(() => {
      document.querySelectorAll('[data-eap-tab-all]').forEach((e) => e.removeAttribute('data-eap-tab-all'));
      for (const el of document.querySelectorAll('[role="tab"], .ecom-g-tabs-tab, button, div')) {
        const r = el.getBoundingClientRect();
        if (r.width < 24 || r.height < 18 || r.width > 160 || r.height > 60) continue;
        const t = (el.innerText || '').replace(/\s+/g, '');
        if (t === '全部' || /^全部\(\d+\)$/.test(t) || /^全部\d+$/.test(t)) {
          el.setAttribute('data-eap-tab-all', '1');
          return true;
        }
      }
      return false;
    });
    if (clickedAll) {
      await page.click('[data-eap-tab-all="1"]', { label: 'switch to 全部 tab' }).catch(() => {});
      await page.waitForTimeout(900);
    }
  }

  // Search target product ID + click 「查询」
  let searched = false;
  for (const sSel of (sel.searchInputs || [
    'input[placeholder="请输入商品名称/商品ID/商家编码，多条可用逗号隔开"]',
    'input[placeholder*="商品ID"]',
    'input[placeholder*="搜索"]',
  ])) {
    try {
      const ok = await page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const st = window.getComputedStyle(el);
        return r.width > 80 && r.height > 16 && st.display !== 'none' && st.visibility !== 'hidden';
      }, sSel);
      if (ok) {
        await page.fill(sSel, pid);
        await page.press(sSel, 'Enter');
        searched = true;
        break;
      }
    } catch {}
  }
  if (!searched) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_delist_search',
      reason: '未定位到抖店商品列表搜索框',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  await clickSearchButton(page, sel);

  // Poll up to 8s STRICTLY for the row matching `pid` (NEVER click outside matchedRow!)
  emitLog(2, `正在检索商品 ${pid} 并点击行内「下架」按钮`);
  let rowState = null;
  const pollStart = Date.now();
  while (Date.now() - pollStart < 8000) {
    rowState = await inspectTargetRow(page, pid, delistTexts);
    if (rowState.rowFound) {
      if (rowState.alreadyDelisted && !rowState.onSale && !rowState.hasDelistBtn) {
        const proofImage = await captureProof(page);
        emitResult({
          ok: true,
          verified: true,
          douyinProductId: pid,
          statusText: rowState.statusText || '已下架',
          proofImage,
          elapsedMs: Date.now() - started,
        });
        return;
      }
      if (rowState.hasDelistBtn) break;
      if (rowState.hasMore) {
        await page.hover('[data-eap-row-more="1"]', { label: 'open row more menu' }).catch(() => page.click('[data-eap-row-more="1"]', { label: 'click row more menu' }).catch(() => {}));
        await page.waitForTimeout(600);
        const foundInMenu = await page.evaluate((texts) => {
          for (const el of document.querySelectorAll('[role="menuitem"], .ecom-g-dropdown-menu-item, li a, li button')) {
            const t = (el.innerText || '').replace(/\s+/g, '');
            const r = el.getBoundingClientRect();
            const st = window.getComputedStyle(el);
            if (r.width > 12 && r.height > 12 && st.display !== 'none' && st.visibility !== 'hidden' && texts.includes(t)) {
              el.setAttribute('data-eap-delist-btn', '1');
              return true;
            }
          }
          return false;
        }, delistTexts);
        if (foundInMenu) {
          rowState.hasDelistBtn = true;
          break;
        }
      }
    }
    await page.waitForTimeout(500);
  }

  if (!rowState || !rowState.rowFound) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_delist_row_missing',
      reason: `未在抖店商品管理「全部」列表中找到商品 ID：${pid}`,
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  if (!rowState.hasDelistBtn) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_delist_btn',
      reason: `商品 ${pid} 当前状态为「${rowState.statusText || '未知'}」，未找到可点击的「下架」按钮`,
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  // Click the exact <a>/<button> inside the target row
  await page.evaluate(() => {
    const el = document.querySelector('[data-eap-delist-btn="1"]');
    if (el) el.scrollIntoView({ block: 'center' });
  });
  await page.click('[data-eap-delist-btn="1"]', { label: 'click row delist link' });

  // Wait up to 3.5s for confirmation modal ("确认下架" / "确认" / "确定")
  const confirmTexts = sel.confirmButtonTexts || ['确认下架', '确认', '确定'];
  let confirmedModal = false;
  const modalStart = Date.now();
  while (Date.now() - modalStart < 3500) {
    await page.waitForTimeout(450);
    const hasConfirm = await page.evaluate((texts) => {
      document.querySelectorAll('[data-eap-delist-confirm]').forEach((e) => e.removeAttribute('data-eap-delist-confirm'));
      const dialogs = [...document.querySelectorAll('[role="dialog"], .ecom-g-modal-wrap, .ecom-g-popover, [class*="modal"], [class*="popconfirm"]')];
      for (const dlg of dialogs) {
        const r = dlg.getBoundingClientRect();
        const st = window.getComputedStyle(dlg);
        if (r.width < 100 || r.height < 50 || st.display === 'none' || st.visibility === 'hidden') continue;
        const primary = dlg.querySelector('button.ecom-g-btn-primary');
        if (primary && texts.some((k) => (primary.innerText || '').replace(/\s+/g, '').includes(k))) {
          primary.setAttribute('data-eap-delist-confirm', '1');
          return true;
        }
        for (const b of dlg.querySelectorAll('button')) {
          const t = (b.innerText || '').replace(/\s+/g, '');
          if (texts.includes(t)) {
            b.setAttribute('data-eap-delist-confirm', '1');
            return true;
          }
        }
      }
      return false;
    }, confirmTexts);
    if (hasConfirm) {
      await page.click('[data-eap-delist-confirm="1"]', { label: 'confirm delist dialog' });
      confirmedModal = true;
      break;
    }
  }

  // MANDATORY POST-DELIST VERIFICATION: re-query and confirm row is NO LONGER "售卖中"!
  emitLog(2, '正在复查抖店后台商品状态并截取网页凭证…');
  await page.waitForTimeout(1600);
  await clickSearchButton(page, sel);

  let verifiedState = null;
  const verifyStart = Date.now();
  while (Date.now() - verifyStart < 8000) {
    await page.waitForTimeout(700);
    verifiedState = await inspectTargetRow(page, pid, delistTexts);
    if (verifiedState.rowFound && !verifiedState.onSale && (verifiedState.alreadyDelisted || !verifiedState.hasDelistBtn)) {
      break;
    }
  }

  const actuallyDelisted = Boolean(
    verifiedState
    && verifiedState.rowFound
    && !verifiedState.onSale
    && (verifiedState.alreadyDelisted || !verifiedState.hasDelistBtn),
  );

  if (!actuallyDelisted) {
    emitResult({
      ok: false,
      code: 'DELIST_NOT_EFFECTIVE',
      stage: 'douyin_delist_verify',
      reason: `点击下架${confirmedModal ? '并确认' : '（未弹出确认框）'}后复查抖店后台，商品 ${pid} 仍处于「${verifiedState?.statusText || '售卖中'}」，未实际下架`,
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  const proofImage = await captureProof(page);
  emitResult({
    ok: true,
    verified: true,
    douyinProductId: pid,
    statusText: verifiedState.statusText || '已下架',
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
    stage: 'douyin_delist_runtime',
    reason: String(err && err.message ? err.message : err),
    url: '',
    snapshot: '',
  });
}
