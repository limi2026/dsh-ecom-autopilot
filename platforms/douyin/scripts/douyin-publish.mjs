// Deterministic ego-browser nodejs script: Douyin "发布相似品" incremental publish SOP.
// Uses shared helpers from _common.mjs (emitLog, emitResult, acquireTaskSpace, getOrOpenDomainPage, safeSnapshot, truncateDouyinTitle).
// Handles BOTH confirmation modal variants:
//   A) "请确认要进行的操作" (defaults to "设置渠道品") -> MUST explicitly click "发布相似品" card before "确定"
//   B) "确认发布相似品吗？" (info-only dialog with 取消/确认) -> click primary "确认"
// HARD-ABORTS if routed to channel-goods-create.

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

async function captureDouyinAuth(page, auth, stage) {
  emitLog(1, '检测到抖店需要登录或验证，正在切换「扫码登录」并截取二维码…');
  const switchedQr = await page.evaluate(() => {
    const qrTexts = ['扫码登录', '抖店扫码', '二维码登录', 'App扫码', '扫码'];
    const els = [...document.querySelectorAll('button, a, div, span, [role="tab"]')];
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.height < 16 || r.width > 240) continue;
      const t = (el.innerText || '').trim();
      if (t && t.length <= 12 && qrTexts.some((k) => t === k || t.includes(k))) {
        el.setAttribute('data-eap-dy-qr', '1');
        return true;
      }
    }
    const icon = document.querySelector('[class*="qrcode"], [class*="qr-switch"], [aria-label*="扫码"]');
    if (icon) { icon.setAttribute('data-eap-dy-qr', '1'); return true; }
    return false;
  });
  if (switchedQr) {
    await page.click('[data-eap-dy-qr="1"]', { label: 'switch douyin QR login' }).catch(() => {});
    await page.waitForTimeout(1400);
  }
  const qrDetected = await page.evaluate(() => {
    for (const el of document.querySelectorAll('img, canvas')) {
      const r = el.getBoundingClientRect();
      if (r.width < 90 || r.height < 90 || r.width > 420 || r.height > 420) continue;
      if (Math.abs(r.width - r.height) > 40) continue;
      const cls = String(el.className || '') + ' ' + String(el.parentElement?.className || '');
      if (/qr|code|scan|login/i.test(cls) || el.tagName === 'CANVAS') return true;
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
    stage,
    qrDetected,
    authImage,
    authUrl,
    reason: qrDetected
      ? '抖店需要扫码登录，请扫描下方二维码后点击「我已登录，继续执行」'
      : `${auth.reason}（未检测到二维码），请点击下方登录链接完成验证后点击「我已登录，继续执行」`,
  };
}

async function handlePublishSimilarModal(page, copyFlow = {}) {
  const modalTitle = copyFlow.confirmModalTitle || '请确认要进行的操作';
  const targetOption = copyFlow.optionCardText || '发布相似品';
  const forbiddenOption = copyFlow.forbiddenOptionText || '设置渠道品';

  const modalInfo = await page.evaluate(({ modalTitle, targetOption, forbiddenOption }) => {
    const dialogs = [...document.querySelectorAll('[role="dialog"], .ecom-g-modal-wrap, .ecom-g-modal, [class*="modal-content"], [class*="modal-wrap"]')];
    const activeDialog = dialogs.find((d) => {
      const r = d.getBoundingClientRect();
      const s = window.getComputedStyle(d);
      if (r.width < 200 || r.height < 100 || s.display === 'none' || s.visibility === 'hidden') return false;
      const t = d.innerText || '';
      return t.includes(modalTitle) || t.includes('确认发布相似品') || (t.includes(targetOption) && t.includes(forbiddenOption));
    });
    if (!activeDialog) return { found: false };

    activeDialog.querySelectorAll('[data-eap-similar-card], [data-eap-modal-confirm]').forEach((el) => {
      el.removeAttribute('data-eap-similar-card');
      el.removeAttribute('data-eap-modal-confirm');
    });

    const fullText = activeDialog.innerText || '';
    const hasCardChoice = fullText.includes(modalTitle) || fullText.includes(forbiddenOption);

    if (hasCardChoice) {
      // Variant A: two-card selector modal ("发布相似品" vs default-checked "设置渠道品")
      const candidates = [...activeDialog.querySelectorAll('div, label, li, section, button')].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 180 || r.height < 42 || r.height > 260) return false;
        const t = (el.innerText || '').trim();
        return t.includes(targetOption) && !t.includes(forbiddenOption) && !t.includes(modalTitle);
      });
      candidates.sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
      const card = candidates[0] || [...activeDialog.querySelectorAll('*')].find((el) => (el.innerText || '').trim() === targetOption);
      if (card) card.setAttribute('data-eap-similar-card', '1');
      return { found: true, variant: 'card_choice', hasCard: Boolean(card) };
    }

    // Variant B: simple confirmation dialog ("确认发布相似品吗？" with 取消 / 确认)
    const primaryBtn = activeDialog.querySelector('button.ecom-g-btn-primary')
      || [...activeDialog.querySelectorAll('button')].find((b) => ['确认', '确定'].includes((b.innerText || '').replace(/\s/g, '')));
    if (primaryBtn) primaryBtn.setAttribute('data-eap-modal-confirm', '1');
    return { found: true, variant: 'simple_confirm', hasConfirm: Boolean(primaryBtn) };
  }, { modalTitle, targetOption, forbiddenOption });

  if (!modalInfo.found) return { handled: false };

  if (modalInfo.variant === 'card_choice') {
    if (!modalInfo.hasCard) {
      return { handled: false, error: `弹出「${modalTitle}」确认框，但未定位到「${targetOption}」选项卡片` };
    }
    emitLog(2, `检测到「${modalTitle}」弹窗，正在勾选「${targetOption}」（避免误发渠道品）`);
    await page.click('[data-eap-similar-card="1"]', { label: 'select publish similar product card' });
    await page.waitForTimeout(450);

    const verify = await page.evaluate(({ targetOption }) => {
      const card = document.querySelector('[data-eap-similar-card="1"]');
      if (!card) return { active: false, hasConfirm: false };
      const cls = String(card.className || '');
      const style = window.getComputedStyle(card);
      const hasCheck = Boolean(card.querySelector('svg, [class*="check"], [class*="active"], [class*="selected"]'));
      const active = /active|selected|checked|current/i.test(cls)
        || hasCheck
        || /rgb\(\s*[2-6][0-9]/i.test(style.borderColor || '')
        || (style.backgroundColor && style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'rgb(255, 255, 255)');
      const heading = [...card.querySelectorAll('*')].find((el) => (el.innerText || '').trim() === targetOption);
      if (heading) heading.setAttribute('data-eap-similar-heading', '1');
      const modal = card.closest('[role="dialog"], .ecom-g-modal-wrap, .ecom-g-modal, [class*="modal-wrap"]') || document;
      const btn = modal.querySelector('button.ecom-g-btn-primary')
        || [...modal.querySelectorAll('button')].find((b) => ['确定', '确认'].includes((b.innerText || '').replace(/\s/g, '')));
      if (btn) btn.setAttribute('data-eap-modal-confirm', '1');
      return { active, hasHeading: Boolean(heading), hasConfirm: Boolean(btn) };
    }, { targetOption });

    if (!verify.active && verify.hasHeading) {
      await page.click('[data-eap-similar-heading="1"]', { label: 'click publish similar title' }).catch(() => {});
      await page.waitForTimeout(350);
    }
    if (!verify.hasConfirm) {
      return { handled: false, error: '弹窗中未找到「确定」按钮' };
    }
  } else {
    emitLog(2, '检测到「确认发布相似品吗？」弹窗，正在点击确认');
    if (!modalInfo.hasConfirm) {
      return { handled: false, error: '确认弹窗中未找到「确认」按钮' };
    }
  }

  const popupPromise = page.waitForEvent('popup', { timeout: 10000 }).catch(() => null);
  await page.click('[data-eap-modal-confirm="1"]', { label: 'confirm publish similar product' });
  const popupPage = await popupPromise;
  return { handled: true, popupPage };
}

async function searchMainProduct(page, sel, mainCardCode) {
  // Always ensure we search under "全部" tab so newly created / under-review products are also found
  const curUrl = await page.url().catch(() => '');
  if (!curUrl.includes('tab=all')) {
    const clickedAll = await page.evaluate(() => {
      document.querySelectorAll('[data-eap-tab-all]').forEach((e) => e.removeAttribute('data-eap-tab-all'));
      const tabs = [...document.querySelectorAll('[role="tab"], .ecom-g-tabs-tab, button, div')];
      for (const el of tabs) {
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

  // Locate search input & fill mainCardCode
  let searched = false;
  for (const sSel of (sel.searchInputs || [
    'input[placeholder="请输入商品名称/商品ID/商家编码，多条可用逗号隔开"]',
    'input[placeholder*="商品ID"]',
    'input[placeholder*="编码"]',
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
        await page.fill(sSel, mainCardCode);
        await page.press(sSel, 'Enter');
        searched = true;
        break;
      }
    } catch {}
  }
  if (!searched) return false;

  const hasSearchBtn = await page.evaluate((texts) => {
    document.querySelectorAll('[data-eap-search-btn]').forEach((e) => e.removeAttribute('data-eap-search-btn'));
    const btns = [...document.querySelectorAll('button')];
    for (const b of btns) {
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
    await page.click('[data-eap-search-btn="1"]', { label: 'search main product' }).catch(() => {});
  }
  return true;
}

async function waitForVisibleTitleInput(editPage, titleInputs, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const matchedSel = await editPage.evaluate((sels) => {
      document.querySelectorAll('[data-eap-title-input]').forEach((e) => e.removeAttribute('data-eap-title-input'));
      for (const s of sels) {
        const els = [...document.querySelectorAll(s)];
        for (const el of els) {
          const r = el.getBoundingClientRect();
          const st = window.getComputedStyle(el);
          if (r.width > 100 && r.height > 18 && st.display !== 'none' && st.visibility !== 'hidden' && !el.disabled) {
            el.setAttribute('data-eap-title-input', '1');
            return s;
          }
        }
      }
      return '';
    }, titleInputs);
    if (matchedSel) return matchedSel;
    await editPage.waitForTimeout(600);
  }
  return '';
}

async function dismissCreatePageOverlays(editPage) {
  for (let i = 0; i < 3; i += 1) {
    const tagged = await editPage.evaluate(() => {
      document.querySelectorAll('[data-eap-overlay-dismiss]').forEach((e) => e.removeAttribute('data-eap-overlay-dismiss'));
      // 1. Blue feature tooltips like "模板功能上线啦！... 知道了"
      const btns = [...document.querySelectorAll('button')];
      for (const b of btns) {
        const t = (b.innerText || '').replace(/\s+/g, '');
        const r = b.getBoundingClientRect();
        const st = window.getComputedStyle(b);
        if (r.width > 20 && r.height > 16 && st.display !== 'none' && st.visibility !== 'hidden' && ['知道了', '我知道了'].includes(t)) {
          b.setAttribute('data-eap-overlay-dismiss', '1');
          return 'tooltip';
        }
      }
      return '';
    });
    if (!tagged) break;
    await editPage.click('[data-eap-overlay-dismiss="1"]', { label: 'dismiss tooltip overlay' }).catch(() => {});
    await editPage.waitForTimeout(350);
  }
}

async function extractProductIdFromSuccessPage(editPage, sourceMainCardCode = '') {
  const sourceCode = String(sourceMainCardCode || '').trim();
  const isNewProductId = (val) => Boolean(val && /^[0-9]{15,20}$/.test(val) && val !== sourceCode);

  const finalUrl = await editPage.url().catch(() => '');
  // Strictly require `?` or `&` before product_id/id so `copyid=<mainCardCode>` is NEVER matched!
  const urlMatch = finalUrl.match(/[?&](?:product_id|productId|id)=([0-9]{15,20})/);
  if (urlMatch && isNewProductId(urlMatch[1])) return urlMatch[1];

  const bodyId = await editPage.evaluate(() => {
    const txt = document.body?.innerText || '';
    const m = txt.match(/商品\s*(?:ID|编号)[：:\s]*([0-9]{15,20})/);
    return m ? m[1] : '';
  });
  if (isNewProductId(bodyId)) return bodyId;

  // On /ffa/g/create success screen, click 「复制链接」 to read real NEW product ID from share link dialog
  const hasCopyLink = await editPage.evaluate(() => {
    document.querySelectorAll('[data-eap-copy-link]').forEach((e) => e.removeAttribute('data-eap-copy-link'));
    const els = [...document.querySelectorAll('button, a, span')];
    for (const el of els) {
      const t = (el.innerText || '').replace(/\s+/g, '');
      const r = el.getBoundingClientRect();
      if (r.width > 24 && r.height > 16 && t === '复制链接') {
        el.setAttribute('data-eap-copy-link', '1');
        return true;
      }
    }
    return false;
  });
  if (hasCopyLink) {
    await editPage.click('[data-eap-copy-link="1"]', { label: 'open copy link dialog for ID' }).catch(() => {});
    await editPage.waitForTimeout(900);
    const modalId = await editPage.evaluate(() => {
      const modals = [...document.querySelectorAll('[role="dialog"], .ecom-g-modal-wrap, [class*="modal"]')];
      for (const m of modals) {
        const r = m.getBoundingClientRect();
        if (r.width < 120 || r.height < 80) continue;
        const vals = [
          m.innerText || '',
          ...[...m.querySelectorAll('input, textarea')].map((i) => i.value || ''),
          ...[...m.querySelectorAll('a')].map((a) => a.href || ''),
        ].join(' ');
        const match = vals.match(/(?:[?&]id=|product_id=|detail\/index\.html\?id=)([0-9]{15,20})/);
        if (match) return match[1];
      }
      return '';
    });
    await editPage.click('button[aria-label="Close"]', { label: 'close copy link dialog' }).catch(() => {});
    await editPage.waitForTimeout(300);
    if (isNewProductId(modalId)) return modalId;
  }

  return '';
}

async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const copyFlow = sel.copyFlow || {};
  const maxTitleUnits = Number(sel.titleMaxPlatformUnits || 60);
  const safeTitle = truncateDouyinTitle(CONFIG.title || '', maxTitleUnits);

  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  emitLog(1, `连接 Ego (Lite) 抖店标签页，检索主卡编码 ${CONFIG.mainCardCode}`);

  const listUrl = sel.productListUrl || 'https://fxg.jinritemai.com/ffa/g/list?tab=all';
  const page = await getOrOpenDomainPage(task, 'fxg.jinritemai.com', listUrl);
  const curUrl = await page.url().catch(() => '');
  if (!curUrl.includes('/ffa/g/list')) {
    await page.goto(listUrl, { timeout: 30000 });
  }
  await page.waitForTimeout(1500);

  const auth = await detectAuth(page, sel);
  if (auth.needed) {
    emitResult(await captureDouyinAuth(page, auth, 'douyin_auth'));
    return;
  }

  const searched = await searchMainProduct(page, sel, CONFIG.mainCardCode);
  if (!searched) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_search_input',
      reason: '未定位到抖店商品列表搜索框',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  // Step 2: Poll up to 8s for row action 「发布相似品」 (fallback 「复制商品」)
  emitLog(2, '正在定位主卡「发布相似品」入口');
  let copyBtnText = '';
  const copyWaitStart = Date.now();
  while (Date.now() - copyWaitStart < 8000) {
    copyBtnText = await page.evaluate(({ texts, code }) => {
      document.querySelectorAll('[data-eap-copy-btn]').forEach((e) => e.removeAttribute('data-eap-copy-btn'));
      // Prefer the row explicitly matching mainCardCode if visible
      const rows = [...document.querySelectorAll('tr, [class*="table-row"]')];
      const matchedRow = rows.find((tr) => (tr.innerText || '').includes(code));
      const scope = matchedRow || document;
      const els = [...scope.querySelectorAll('a, button, span')];
      for (const target of texts) {
        for (const el of els) {
          const t = (el.innerText || '').replace(/\s+/g, '');
          if (t === target) {
            const r = el.getBoundingClientRect();
            const st = window.getComputedStyle(el);
            if (r.width > 10 && r.height > 10 && st.display !== 'none' && st.visibility !== 'hidden') {
              el.setAttribute('data-eap-copy-btn', '1');
              return t;
            }
          }
        }
      }
      return '';
    }, { texts: sel.copyButtonTexts || ['发布相似品', '复制商品', '复制'], code: String(CONFIG.mainCardCode || '') });
    if (copyBtnText) break;
    await page.waitForTimeout(500);
  }

  if (!copyBtnText) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_copy_btn',
      reason: `未找到主卡（${CONFIG.mainCardCode}）的「发布相似品 / 复制商品」按钮（请确认该主卡编码在抖店商品管理中存在）`,
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  const directPopupPromise = page.waitForEvent('popup', { timeout: 2200 }).catch(() => null);
  await page.click('[data-eap-copy-btn="1"]', { label: 'click publish similar product' });
  let popupPage = await directPopupPromise;

  // Step 2.5: Handle confirmation modal (both card-choice and simple-confirm variants)
  if (!popupPage) {
    await page.waitForTimeout(700);
    const modalRes = await handlePublishSimilarModal(page, copyFlow);
    if (modalRes.error) {
      emitResult({
        ok: false,
        code: 'SELECTOR_MISMATCH',
        stage: 'douyin_confirm_modal',
        reason: modalRes.error,
        url: await page.url().catch(() => ''),
        snapshot: await safeSnapshot(page),
      });
      return;
    }
    if (modalRes.handled) {
      popupPage = modalRes.popupPage || null;
    }
  }

  // Fallback: check if a new copyid tab opened in task.tabs() even if popup event raced
  if (!popupPage && typeof task.tabs === 'function') {
    await page.waitForTimeout(1200);
    const tabs = await task.tabs().catch(() => []);
    const copyTab = tabs.find((t) => (t.url || '').includes('copyid=') || (t.url || '').includes('channel-goods-create'));
    if (copyTab) {
      popupPage = copyTab.label ? task.page(copyTab.label) : (copyTab.page ? await task.adopt(copyTab.page) : null);
    }
  }

  const editPage = popupPage || page;
  await editPage.waitForTimeout(1500);

  // HARD ANTI-CHANNEL-PRODUCT GUARD: never publish as 渠道品!
  const editUrl = await editPage.url().catch(() => '');
  const editTitle = await editPage.title().catch(() => '');
  const forbiddenPattern = copyFlow.forbiddenUrlPattern || 'channel-goods-create';
  if (editUrl.includes(forbiddenPattern) || /销售渠道创建|新建渠道品/.test(editTitle)) {
    if (popupPage) await popupPage.close().catch(() => {});
    emitResult({
      ok: false,
      code: 'CHANNEL_PRODUCT_BLOCKED',
      stage: 'douyin_confirm_modal',
      reason: `防误发渠道品硬锁拦截：点击确定后进入了渠道品创建页（${editUrl}），已中止发布并关闭标签页，严禁发布为渠道品！`,
      url: editUrl,
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  const editAuth = await detectAuth(editPage, sel);
  if (editAuth.needed) {
    emitResult(await captureDouyinAuth(editPage, editAuth, 'douyin_edit_auth'));
    return;
  }

  // Step 3: Wait up to 20s for /ffa/g/create SPA to hydrate and render visible title input
  emitLog(2, `等待发布相似品编辑页加载并替换标题（${safeTitle}）与首张主图`);
  const titleInputs = sel.titleInputs || [
    'input[placeholder="请输入15-60个字符（8-30个汉字）"]',
    'input[placeholder*="15-60个字符"]',
    'input[placeholder*="8-30个汉字"]',
    'input[placeholder="至少输入8个字（16个字符）以上30个字（60个字符）以下"]',
    'input[placeholder*="商品标题"]',
    'input[placeholder*="标题"]',
    'textarea[placeholder*="标题"]',
  ];
  const matchedTitleSel = await waitForVisibleTitleInput(editPage, titleInputs, 20000);
  if (!matchedTitleSel) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_title_input',
      reason: '等待 20 秒后仍未定位到发布相似品编辑页的商品标题输入框',
      url: await editPage.url().catch(() => editUrl),
      snapshot: await safeSnapshot(editPage),
    });
    return;
  }

  await editPage.fill('[data-eap-title-input="1"]', safeTitle);
  await editPage.waitForTimeout(400);

  // Step 3.5: Replace all modified main images (1:1 slot order, supporting both 1st-only & full-set replacement!)
  const imageTargets = Array.isArray(CONFIG.imageSlots) && CONFIG.imageSlots.length > 0
    ? CONFIG.imageSlots.filter((s) => s && s.filePath)
    : (CONFIG.imagePath ? [{ slotIndex: 0, filePath: CONFIG.imagePath }] : []);

  if (imageTargets.length > 0) {
    // Tag all main-image file inputs in DOM order inside Douyin's 1:1 main-image list container
    const taggedCount = await editPage.evaluate((iSels) => {
      document.querySelectorAll('[data-eap-main-img-slot]').forEach((e) => e.removeAttribute('data-eap-main-img-slot'));
      // Locate the 1:1 primary main-image container (the parent wrapper holding the first .material-preview-button)
      const firstPreview = document.querySelector('.material-preview-button input[type="file"][accept*="image"]')
        || document.querySelector('.material-upload-button input[type="file"][accept*="image"]');
      let inputs = [];
      if (firstPreview) {
        // Walk up to the list container that owns the row of 1:1 main images (typically 1~9 slots)
        let scope = firstPreview.closest('[class*="pic"], [class*="image-list"], [class*="material-list"], [data-field="pic"], [id*="pic"]')
          || firstPreview.parentElement?.parentElement?.parentElement?.parentElement
          || document;
        inputs = [...scope.querySelectorAll('.material-preview-button input[type="file"][accept*="image"], .material-upload-button input[type="file"][accept*="image"]')];
        if (inputs.length === 0) inputs = [firstPreview];
      }
      if (inputs.length === 0) {
        for (const s of iSels) {
          const list = [...document.querySelectorAll(s)];
          if (list.length > 0) { inputs = list.slice(0, 9); break; }
        }
      }
      inputs.slice(0, 9).forEach((el, idx) => {
        el.setAttribute('data-eap-main-img-slot', String(idx));
      });
      return Math.min(inputs.length, 9);
    }, sel.mainImageInputs || ['input[type="file"][accept="image/*"]', 'input[type="file"][accept*="image"]']);

    if (taggedCount === 0) {
      emitResult({
        ok: false,
        code: 'SELECTOR_MISMATCH',
        stage: 'douyin_main_image',
        reason: '未定位到抖店商品主图上传控件',
        url: await editPage.url().catch(() => ''),
        snapshot: await safeSnapshot(editPage),
      });
      return;
    }

    let replaced = 0;
    for (const target of imageTargets) {
      const slotIdx = Number(target.slotIndex || 0);
      if (slotIdx >= taggedCount) {
        emitLog(2, `抖店当前商品主图槽位共 ${taggedCount} 个，跳过超出槽位的图 ${slotIdx + 1}`);
        continue;
      }
      const selector = `[data-eap-main-img-slot="${slotIdx}"]`;
      await editPage.evaluate((s) => {
        const el = document.querySelector(s);
        if (el && el.parentElement) el.parentElement.scrollIntoView({ block: 'center' });
      }, selector).catch(() => {});
      await editPage.setInputFiles(selector, [target.filePath]);
      replaced += 1;
      emitLog(2, `已替换抖店第 ${slotIdx + 1} 张主图（${replaced}/${Math.min(imageTargets.length, taggedCount)}）`);
      await editPage.waitForTimeout(slotIdx === 0 ? 2200 : 1800);
    }
  }

  // Step 3.6: Upload product main video to Douyin 「主图视频」 if mainVideoPath is provided
  if (CONFIG.mainVideoPath) {
    emitLog(2, '检测到商品主图视频，正在上传至抖店「主图视频」槽位…');
    const hasMainVidInput = await editPage.evaluate(() => {
      document.querySelectorAll('[data-eap-main-vid-slot]').forEach((e) => e.removeAttribute('data-eap-main-vid-slot'));
      const inputs = [...document.querySelectorAll('input[type="file"]')];
      const vidIn = inputs.find((el) => {
        const acc = String(el.getAttribute('accept') || '').toLowerCase();
        if (/video|mp4|mov|webm/.test(acc) && !/image|jpg|png/.test(acc)) return true;
        let p = el.parentElement;
        for (let d = 0; d < 5 && p; d += 1) {
          const txt = String(p.innerText || p.textContent || '');
          if (/主图视频|商品视频/.test(txt)) return true;
          p = p.parentElement;
        }
        return false;
      });
      if (!vidIn) return false;
      vidIn.setAttribute('data-eap-main-vid-slot', '1');
      if (vidIn.parentElement) vidIn.parentElement.scrollIntoView({ block: 'center' });
      return true;
    });
    if (hasMainVidInput) {
      try {
        await editPage.setInputFiles('[data-eap-main-vid-slot="1"]', [CONFIG.mainVideoPath]);
        emitLog(2, '已提交抖店主图视频上传，等待处理完成…');
        await editPage.waitForTimeout(3500);
      } catch (err) {
        emitLog(2, `抖店主图视频上传跳过：${String(err && err.message || err).slice(0, 80)}`);
      }
    }
  }

  // Step 4: Dismiss feature tooltips ("模板功能上线啦！知道了") & submit visible 「发布商品」 button
  emitLog(3, '正在提交商品发布并捕获抖店真实商品 ID');
  await dismissCreatePageOverlays(editPage);

  const hasSubmit = await editPage.evaluate((texts) => {
    document.querySelectorAll('[data-eap-publish-submit]').forEach((e) => e.removeAttribute('data-eap-publish-submit'));
    const btns = [...document.querySelectorAll('button')];
    for (const target of texts) {
      for (const b of btns) {
        const t = (b.innerText || '').replace(/\s+/g, '');
        const r = b.getBoundingClientRect();
        const st = window.getComputedStyle(b);
        if (r.width < 30 || r.height < 20 || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0 || b.disabled) continue;
        if (t === target || t.includes(target)) {
          b.setAttribute('data-eap-publish-submit', '1');
          return true;
        }
      }
    }
    return false;
  }, sel.submitButtonTexts || ['发布商品', '提交商品', '立即发布', '提交发布']);

  if (!hasSubmit) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_submit',
      reason: '未定位到抖店「发布商品」提交按钮',
      url: await editPage.url().catch(() => ''),
      snapshot: await safeSnapshot(editPage),
    });
    return;
  }

  await editPage.click('[data-eap-publish-submit="1"]', { label: 'submit douyin product' });

  // Wait up to 12s for submit success screen ("商品提交成功") or secondary confirm dialog
  let submitConfirmed = false;
  const subStart = Date.now();
  while (Date.now() - subStart < 12000) {
    await editPage.waitForTimeout(1000);
    const state = await editPage.evaluate(() => {
      const txt = document.body?.innerText || '';
      if (/商品提交成功|发布成功|返回商品列表/.test(txt)) return { done: true };
      // Check secondary confirm modal ("继续发布" / "确认发布" / "不修改，继续发布")
      const btns = [...document.querySelectorAll('[role="dialog"] button, .ecom-g-modal-wrap button, [class*="modal"] button')];
      for (const target of ['继续发布', '确认发布', '不修改，继续发布', '确定']) {
        const btn = btns.find((b) => (b.innerText || '').replace(/\s+/g, '') === target);
        if (btn) {
          btn.setAttribute('data-eap-pub-confirm2', '1');
          return { done: false, hasConfirm2: true };
        }
      }
      return { done: false, hasConfirm2: false };
    });
    if (state.done) {
      submitConfirmed = true;
      break;
    }
    if (state.hasConfirm2) {
      await editPage.click('[data-eap-pub-confirm2="1"]', { label: 'confirm secondary publish dialog' }).catch(() => {});
    }
    const afterAuth = await detectAuth(editPage, sel);
    if (afterAuth.needed) {
      emitResult(await captureDouyinAuth(editPage, afterAuth, 'douyin_submit_auth'));
      return;
    }
  }

  if (!submitConfirmed) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_submit_verify',
      reason: '点击「发布商品」后 12 秒未检测到「商品提交成功」界面（可能存在表单必填校验拦截）',
      url: await editPage.url().catch(() => ''),
      snapshot: await safeSnapshot(editPage),
    });
    return;
  }

  const finalUrl = await editPage.url().catch(() => '');
  const douyinProductId = await extractProductIdFromSuccessPage(editPage, CONFIG.mainCardCode);
  const successPageText = await editPage.evaluate(() => {
    const txt = String(document.body?.innerText || '');
    const m = txt.match(/(?:商品提交成功|商品发布成功|发布成功|返回商品列表)[^\n]{0,30}/);
    return m ? m[0].trim() : '';
  }).catch(() => '');

  // Capture webpage proof screenshot of the publish-success screen BEFORE closing the tab
  let proofImage = '';
  if (CONFIG.proofScreenshotPath) {
    try {
      await editPage.screenshot({ path: CONFIG.proofScreenshotPath });
      proofImage = CONFIG.proofScreenshotFilename || '';
    } catch {}
  }

  if (!douyinProductId || !/^[0-9]{15,20}$/.test(String(douyinProductId))) {
    const snapshot = await safeSnapshot(editPage);
    if (popupPage) {
      await popupPage.close().catch(() => {});
    }
    emitResult({
      ok: false,
      code: 'PUBLISH_UNVERIFIED',
      stage: 'douyin_publish_verify',
      reason: '点击发布后未捕获到抖店真实新商品 ID（严禁空 ID 或复用主卡编码兜底）',
      douyinProductId: '',
      successText: successPageText,
      proofImage,
      url: finalUrl,
      snapshot,
    });
    return;
  }

  if (popupPage) {
    await popupPage.close().catch(() => {});
  }

  emitResult({
    ok: true,
    douyinProductId,
    successText: successPageText,
    proofImage,
    url: finalUrl,
    elapsedMs: Date.now() - started,
  });
}

try {
  await run();
} catch (err) {
  emitResult({
    ok: false,
    code: 'SELECTOR_MISMATCH',
    stage: 'douyin_publish_runtime',
    reason: String(err && err.message ? err.message : err),
    url: '',
    snapshot: '',
  });
}
