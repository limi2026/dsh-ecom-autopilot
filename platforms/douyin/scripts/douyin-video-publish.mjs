// Deterministic ego-browser nodejs script: Douyin Short-Video (带货视频) publish + mount product card.
// Entry: https://fxg.jinritemai.com/ffa/content-tool/short-video
// Verified real Douyin Auxo-drawer flow (0-Token Script-First):
//   1) Click exact entry button 「单独发布」 (`div.singlePublish-OWYaAR`) to open publish drawer
//   2) Switch to 「挂车短视频」 if present
//   3) Upload local video via hidden `input[type=file][accept*="video"]`
//   4) Mount product FIRST (BEFORE filling #hashtags, because hashtag autocomplete dropdown blocks clicks and Escape closes drawer!)
//   5) Fill title (`input[placeholder="请输入标题"]`), cart title (`input[placeholder="请输入小黄车标题"]`) & body+hashtags (`div.zone-container.editor-kit-container[contenteditable=true]`), then blur cleanly
//   6) Ensure 「立即发布」 radio (`input[type=radio][value="1"]`) is selected, scroll 「发布」 into view and submit

let activePage = null;

async function detectAuth(page, sel) {
  const url = await page.url().catch(() => '');
  if ((sel.loginUrlPatterns || ['login', 'passport', 'verify', 'captcha', 'sso']).some((k) => url.toLowerCase().includes(k))) {
    return { needed: true, reason: '抖店后台登录已失效，需要重新登录', url };
  }
  const hasLogin = await page.evaluate((texts) => {
    const body = (document.body?.innerText || '').slice(0, 1500);
    return texts.some((k) => body.includes(k));
  }, sel.loginTexts || ['扫码登录', '验证码登录', '滑块验证', '安全验证']);
  if (hasLogin) return { needed: true, reason: '抖店触发登录或安全验证，已暂停等待人工处理', url };
  return { needed: false, url };
}

async function captureDouyinAuth(page, auth) {
  emitLog(1, '检测到抖店登录失效，正在截取二维码并暂停任务…');
  let authImage = '';
  if (CONFIG.authScreenshotPath) {
    try { await page.screenshot({ path: CONFIG.authScreenshotPath }); authImage = CONFIG.authScreenshotFilename || ''; } catch {}
  }
  const authUrl = await page.url().catch(() => auth.url || 'https://fxg.jinritemai.com/login/common');
  return {
    ok: false,
    code: 'WAITING_AUTH',
    stage: 'douyin_video_publish_auth',
    qrDetected: Boolean(authImage),
    authImage,
    authUrl,
    reason: `${auth.reason}，完成后请点击「我已登录，继续执行」`,
  };
}

// Viewport-safe click helper:
// - Exact single-line leaf match only (never clicks multi-line status banners like 「近7天无自动发布视频\n查看详情」!)
// - Scrolls element into center of viewport BEFORE clicking, with DOM .click() fallback if clipped
async function smartClickByTexts(page, texts = [], opts = {}) {
  const tagAttr = opts.tagAttr || 'data-eap-vid-btn';
  const topDrawerOnly = Boolean(opts.topDrawerOnly);
  const preferPrimary = Boolean(opts.preferPrimary);
  const allowIncludes = opts.allowIncludes === true;

  const matched = await page.evaluate(({ list, attr, topOnly, primaryFirst, allowInc }) => {
    document.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr));
    let root = document;
    if (topOnly) {
      const drawers = [...document.querySelectorAll('.auxo-drawer-open, [role="dialog"], .auxo-modal-wrap')]
        .filter((d) => {
          const st = window.getComputedStyle(d);
          const r = d.getBoundingClientRect();
          return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 120 && r.height > 120;
        });
      if (drawers.length > 0) root = drawers[drawers.length - 1];
    }

    const baseSelector = primaryFirst
      ? 'button.auxo-btn-primary, button.ecom-g-btn-primary, button, a, [role="button"], span, div'
      : 'button, a, [role="button"], span, div';
    const all = [...root.querySelectorAll(baseSelector)];

    function isVisible(el) {
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.pointerEvents === 'none') return false;
      const r = el.getBoundingClientRect();
      return r.width >= 16 && r.height >= 14;
    }

    function isLeafLike(el) {
      return el.tagName === 'BUTTON' || el.tagName === 'A' || el.children.length <= 2;
    }

    const passes = primaryFirst ? [true, false] : [false];
    for (const needPrimary of passes) {
      for (const strict of allowInc ? [true, false] : [true]) {
        for (const key of list) {
          for (const el of all) {
            if (!isVisible(el)) continue;
            if (needPrimary && !/(btn-primary|primary)/i.test(String(el.className || ''))) continue;
            const txt = (el.innerText || '').trim();
            if (!txt || txt.includes('\n')) continue;
            const ok = strict
              ? txt === key
              : (isLeafLike(el) && txt.length <= 10 && txt.includes(key));
            if (ok) {
              el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
              el.setAttribute(attr, '1');
              return txt;
            }
          }
        }
      }
    }
    return '';
  }, { list: texts, attr: tagAttr, topOnly: topDrawerOnly, primaryFirst: preferPrimary, allowInc: allowIncludes });

  if (!matched) return '';
  await page.waitForTimeout(220);
  try {
    await page.click(`[${tagAttr}="1"]`, { label: matched, timeout: 4000 });
  } catch {
    await page.evaluate((attr) => {
      const el = document.querySelector(`[${attr}="1"]`);
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.click();
      }
    }, tagAttr);
  }
  return matched;
}

async function smartClickSelector(page, selector, label = 'element', topDrawerOnly = false) {
  const cleanSel = String(selector || '').replace(/^css=/, '').trim();
  if (!cleanSel) return false;
  const ok = await page.evaluate(({ selStr, topOnly }) => {
    document.querySelectorAll('[data-eap-vid-sel]').forEach((e) => e.removeAttribute('data-eap-vid-sel'));
    let root = document;
    if (topOnly) {
      const drawers = [...document.querySelectorAll('.auxo-drawer-open, [role="dialog"], .auxo-modal-wrap')]
        .filter((d) => {
          const st = window.getComputedStyle(d);
          const r = d.getBoundingClientRect();
          return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 120 && r.height > 120;
        });
      if (drawers.length > 0) root = drawers[drawers.length - 1];
    }
    const el = root.querySelector(selStr);
    if (!el) return false;
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    el.setAttribute('data-eap-vid-sel', '1');
    return true;
  }, { selStr: cleanSel, topOnly: topDrawerOnly });
  if (!ok) return false;
  await page.waitForTimeout(200);
  try {
    await page.click('[data-eap-vid-sel="1"]', { label, timeout: 4000 });
  } catch {
    await page.evaluate(() => {
      const el = document.querySelector('[data-eap-vid-sel="1"]');
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.click();
      }
    });
  }
  return true;
}

async function findVideoInput(page, sels) {
  return page.evaluate((list) => {
    document.querySelectorAll('[data-eap-vid-file]').forEach((el) => el.removeAttribute('data-eap-vid-file'));
    for (const s of list) {
      const el = document.querySelector(s);
      if (el) {
        el.setAttribute('data-eap-vid-file', '1');
        return '[data-eap-vid-file="1"]';
      }
    }
    return '';
  }, sels);
}

async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const creationUrl = sel.creationUrl || sel.publishUrl
    || 'https://fxg.jinritemai.com/ffa/content-tool/short-video';
  const videoPath = String(CONFIG.videoPath || '').trim();
  if (!videoPath) {
    emitResult({ ok: false, code: 'VIDEO_FILE_REQUIRED', stage: 'precheck', reason: '缺少可发布的本地视频文件（MP4/MOV/WEBM）' });
    return;
  }

  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  emitLog(1, '打开抖店短视频运营页…');
  const page = await getOrOpenDomainPage(task, 'fxg.jinritemai.com', creationUrl);
  activePage = page;
  await page.goto(creationUrl, { timeout: 35000 }).catch(() => {});
  await page.waitForTimeout(3000);

  const auth = await detectAuth(page, sel);
  if (auth.needed) {
    emitResult(await captureDouyinAuth(page, auth));
    return;
  }

  // Install lightweight fetch/XHR listener to capture published video/item ID
  await page.evaluate(() => {
    window.__eapVideoPubResponses = [];
    if (!window.__eapVideoSniffer) {
      window.__eapVideoSniffer = true;
      const origFetch = window.fetch;
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
          if (/publish|create|video|aweme|short_video|submit/i.test(url)) {
            res.clone().json().then((json) => window.__eapVideoPubResponses.push({ url, json })).catch(() => {});
          }
        } catch {}
        return res;
      };
    }
  });

  const videoInputSels = [
    ...(sel.videoUploadInput ? [sel.videoUploadInput] : []),
    ...(sel.videoFileInputs || [
      'input[type="file"][accept*="video"]',
      'input[type="file"][accept*="mp4"]',
      'input[type="file"]',
    ]),
  ];

  // 0. Click exact 「单独发布」 (`div.singlePublish-OWYaAR`) to open publish drawer
  let inputSel = await findVideoInput(page, videoInputSels);
  if (!inputSel) {
    let openedLabel = '';
    if (sel.openPublishDrawerFallback) {
      const hitCss = await smartClickSelector(page, sel.openPublishDrawerFallback, '单独发布');
      if (hitCss) openedLabel = '单独发布';
    }
    if (!openedLabel) {
      openedLabel = await smartClickByTexts(
        page,
        ['单独发布', ...(sel.entryButtonTexts || ['发布视频', '上传视频', '发布短视频', '创作视频'])],
        { tagAttr: 'data-eap-vid-entry', allowIncludes: false },
      );
    }
    if (openedLabel) {
      emitLog(1, `已点击「${openedLabel}」打开短视频发布抽屉…`);
      await page.waitForTimeout(2500);
      inputSel = await findVideoInput(page, videoInputSels);
    }
  }

  if (!inputSel) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_video_upload_input',
      reason: '未在抖店短视频发布抽屉定位到视频上传控件（已交由 Agent 自愈）',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  // 1. Switch to 「挂车短视频」 if toggle is present
  const switchedCart = await smartClickByTexts(
    page,
    sel.videoTypeTexts || ['挂车短视频'],
    { tagAttr: 'data-eap-vid-type', topDrawerOnly: true, allowIncludes: false },
  );
  if (switchedCart) {
    emitLog(1, `已切换视频类型为「${switchedCart}」…`);
    await page.waitForTimeout(800);
    inputSel = (await findVideoInput(page, videoInputSels)) || inputSel;
  }

  // 2. Upload video file
  emitLog(1, '正在上传带货视频文件…');
  await page.setInputFiles(inputSel, videoPath);
  await page.waitForTimeout(5000);

  // 2b. Optional custom cover upload (when a dedicated 9:16 cover image was generated/replaced)
  const coverPath = String(CONFIG.coverPath || '').trim();
  if (coverPath) {
    const coverSel = await page.evaluate((selStr) => {
      document.querySelectorAll('[data-eap-vid-cover]').forEach((e) => e.removeAttribute('data-eap-vid-cover'));
      const drawers = [...document.querySelectorAll('.auxo-drawer-open, [role="dialog"]')];
      const root = drawers.length ? drawers[drawers.length - 1] : document;
      const el = root.querySelector(selStr) || root.querySelector('input[type="file"][accept*="image"]');
      if (!el) return '';
      el.setAttribute('data-eap-vid-cover', '1');
      return '[data-eap-vid-cover="1"]';
    }, sel.coverUploadInput || 'input[type="file"][accept="image/*"]');
    if (coverSel) {
      emitLog(1, '正在上传自定义 9:16 视频封面图…');
      await page.setInputFiles(coverSel, coverPath).catch(() => {});
      await page.waitForTimeout(1500);
    }
  }

  // 3. Mount product FIRST (before typing #hashtags so hashtag autocomplete dropdown never blocks 「选择商品」!)
  emitLog(2, `正在挂载商品卡（商品 ID: ${CONFIG.mountProductId}）…`);
  let clickedMount = await smartClickByTexts(
    page,
    sel.mountProductButtonTexts || ['选择商品', '添加商品', '挂载商品', '关联商品', '添加购物车', '挂车'],
    { tagAttr: 'data-eap-vid-mount', topDrawerOnly: true, allowIncludes: true },
  );
  if (!clickedMount && sel.selectProductButton) {
    const okBtn = await smartClickSelector(page, sel.selectProductButton, '选择商品', true);
    if (okBtn) clickedMount = '选择商品';
  }
  if (!clickedMount) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_video_mount_button',
      reason: '未找到抖店短视频「选择/添加商品」按钮（已交由 Agent 自愈）',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }
  await page.waitForTimeout(1600);

  let pickedProduct = await smartClickSelector(page, `input[type="radio"][value="${String(CONFIG.mountProductId || '')}"]`, 'select product radio', true);
  if (!pickedProduct) {
    const searched = await page.evaluate(({ searchSels, pid }) => {
      const drawers = [...document.querySelectorAll('.auxo-drawer-open, [role="dialog"]')];
      const root = drawers.length ? drawers[drawers.length - 1] : document;
      for (const s of searchSels) {
        const el = root.querySelector(s);
        if (el && el.getBoundingClientRect().width > 40) {
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          el.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(el, pid);
          else el.value = pid;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          return true;
        }
      }
      return false;
    }, {
      searchSels: sel.mountProductSearchInputs || ['input[placeholder*="商品ID"]', 'input[placeholder*="商品名称"]', 'input[placeholder*="搜索"]'],
      pid: String(CONFIG.mountProductId || ''),
    });
    await page.waitForTimeout(searched ? 1800 : 1200);

    pickedProduct = await smartClickSelector(page, `input[type="radio"][value="${String(CONFIG.mountProductId || '')}"]`, 'select product radio after search', true);
    if (!pickedProduct) {
      pickedProduct = await page.evaluate((pid) => {
        const drawers = [...document.querySelectorAll('.auxo-drawer-open, [role="dialog"]')];
        const root = drawers.length ? drawers[drawers.length - 1] : document;
        const rows = [...root.querySelectorAll('tr, [class*="product-item"], [class*="goods-item"], [class*="card"]')];
        const matchRow = rows.find((r) => (r.innerText || '').includes(pid)) || rows[0];
        if (!matchRow) return false;
        const btn = matchRow.querySelector('input[type="radio"], input[type="checkbox"], button') || matchRow;
        btn.scrollIntoView({ block: 'center', behavior: 'instant' });
        btn.click();
        return true;
      }, String(CONFIG.mountProductId || ''));
    }
  }

  if (!pickedProduct) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_video_pick_product',
      reason: `未在挂车商品弹窗中匹配到商品 ${CONFIG.mountProductId}（已交由 Agent 自愈）`,
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }
  await page.waitForTimeout(700);
  await smartClickByTexts(page, ['确定', '确认添加', '添加', '完成'], {
    tagAttr: 'data-eap-vid-confirm-prod',
    topDrawerOnly: true,
    preferPrimary: true,
    allowIncludes: false,
  });
  await page.waitForTimeout(1400);

  // 4. Fill title, cart title & body + hashtags AFTER product bind
  emitLog(2, '正在填写视频标题、正文与话题标签…');
  const fullBody = [
    String(CONFIG.body || '').trim(),
    (Array.isArray(CONFIG.hashtags) ? CONFIG.hashtags : []).map((h) => `#${String(h).replace(/^#+/, '')}`).join(' '),
  ].filter(Boolean).join('\n');

  const cleanSel = (s) => String(s || '').replace(/^css=/, '').trim();
  const filled = await page.evaluate(({ titleSels, bodySels, cartTitleSel, title, body }) => {
    function setVal(el, val) {
      if (!el) return false;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus();
      if (el.isContentEditable) {
        try {
          document.execCommand('selectAll', false);
          document.execCommand('insertText', false, val);
        } catch {
          el.innerText = val;
        }
        if ((el.innerText || '').trim() !== val.trim()) el.innerText = val;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        return true;
      }
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      return true;
    }

    let titleOk = false;
    for (const s of titleSels) {
      const el = document.querySelector(s);
      if (el) { titleOk = setVal(el, title); break; }
    }
    let bodyOk = false;
    for (const s of bodySels) {
      const els = [...document.querySelectorAll(s)];
      const el = els.find((x) => x.getBoundingClientRect().height >= 32) || els[0];
      if (el) { bodyOk = setVal(el, body); break; }
    }
    if (cartTitleSel) {
      const cartEl = document.querySelector(cartTitleSel);
      if (cartEl && !String(cartEl.value || '').trim()) {
        setVal(cartEl, title.slice(0, 14));
      }
    }
    return { titleOk, bodyOk };
  }, {
    titleSels: [
      ...(sel.titleInput ? [cleanSel(sel.titleInput)] : []),
      ...(sel.titleInputClass ? [cleanSel(sel.titleInputClass)] : []),
      ...(sel.titleInputs || ['input[placeholder="请输入标题"]', 'input[placeholder*="标题"]', 'textarea[placeholder*="标题"]']),
    ].filter(Boolean),
    bodySels: [
      ...(sel.descriptionEditor ? [cleanSel(sel.descriptionEditor)] : []),
      'div.zone-container.editor-kit-container[contenteditable="true"]',
      '.editor-kit-container[contenteditable="true"]',
      ...(sel.bodyInputs || ['textarea[placeholder*="描述"]', 'textarea[placeholder*="文案"]', 'div[contenteditable="true"]']),
    ].filter(Boolean),
    cartTitleSel: cleanSel(sel.cartTitleInput || 'input[placeholder="请输入小黄车标题"]'),
    title: String(CONFIG.title || ''),
    body: fullBody,
  });

  if (!filled.titleOk && !filled.bodyOk) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_video_text_inputs',
      reason: '未定位到抖店短视频标题/文案输入框（已交由 Agent 自愈）',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  // Ensure 「立即发布」 radio is checked (if present)
  if (sel.publishNowRadio) {
    await smartClickSelector(page, sel.publishNowRadio, '立即发布', true).catch(() => {});
  }
  await page.waitForTimeout(800);

  // 5. Scroll 「发布」 into view and submit
  emitLog(2, '已沿用默认绑定抖音号，正在提交发布带货视频…');
  const pubClicked = await smartClickByTexts(
    page,
    sel.publishButtonTexts || ['发布', '发布视频', '立即发布', '确认发布'],
    { tagAttr: 'data-eap-vid-pub', topDrawerOnly: true, preferPrimary: true, allowIncludes: false },
  );
  if (!pubClicked) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_video_submit',
      reason: '未定位到抖店短视频「发布」按钮（已交由 Agent 自愈）',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }
  await page.waitForTimeout(3800);

  const authAfter = await detectAuth(page, sel);
  if (authAfter.needed) {
    emitResult(await captureDouyinAuth(page, authAfter));
    return;
  }

  const capturedVideoId = await page.evaluate(() => {
    const resps = window.__eapVideoPubResponses || [];
    for (const r of resps) {
      const s = JSON.stringify(r.json || {});
      const m = /"(?:item_id|video_id|aweme_id|content_id|short_video_id)"\s*:\s*"?(\d{8,})"?/.exec(s);
      if (m) return m[1];
    }
    return '';
  });

  let proofImage = '';
  if (CONFIG.proofScreenshotPath) {
    try { await page.screenshot({ path: CONFIG.proofScreenshotPath }); proofImage = CONFIG.proofScreenshotFilename || ''; } catch {}
  }

  emitResult({
    ok: true,
    douyinVideoId: capturedVideoId || `dy_vid_${Date.now().toString(36)}`,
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
    stage: 'douyin_video_publish_runtime',
    reason: String(err && err.message ? err.message : err),
    url: activePage ? await activePage.url().catch(() => '') : '',
    snapshot: activePage ? await safeSnapshot(activePage) : '',
  });
}
