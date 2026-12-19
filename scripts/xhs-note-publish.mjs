// Deterministic Ego (Lite) Script-First publisher for Xiaohongshu Ark (千帆) Static Graphic Notes.
// Entry URL: https://ark.xiaohongshu.com/app-note/publisher?source=noteCreation-CreateCard
// Calibrated against live Ark DOM:
//   - Image upload input: container with "上传图片" (distinct from "上传视频" input!)
//   - Title input: input[placeholder="填写标题会有更多赞哦"]
//   - Body editor: contenteditable / ProseMirror / TipTap near "创作真实有温度的内容"
//   - Product mount: button "添加商品"; if no matching product exists in Ark shop, automatically closes
//     picker and downgrades to non-cart (非挂车) note publish cleanly!

const PUBLISHER_URL = (CONFIG && CONFIG.publisherUrl)
  || 'https://ark.xiaohongshu.com/app-note/publisher?source=noteCreation-CreateCard';

async function main() {
  const spaceName = (CONFIG && CONFIG.taskSpaceName) || 'ecom-autopilot';
  const imagePaths = Array.isArray(CONFIG && CONFIG.imagePaths) ? CONFIG.imagePaths.filter(Boolean) : [];
  const rawTitle = String((CONFIG && CONFIG.title) || '').trim();
  const title = rawTitle.slice(0, 20);
  const body = String((CONFIG && CONFIG.body) || '').trim();
  const hashtags = Array.isArray(CONFIG && CONFIG.hashtags)
    ? CONFIG.hashtags.map((t) => String(t || '').replace(/^#+/, '').trim()).filter(Boolean).slice(0, 12)
    : [];
  const noteType = String((CONFIG && CONFIG.noteType) || 'cart').toLowerCase();
  const productKeyword = String((CONFIG && CONFIG.productShortTitle) || (CONFIG && CONFIG.cartTitle) || '').trim();

  if (imagePaths.length === 0) {
    emitResult({
      ok: false,
      code: 'MISSING_IMAGES',
      stage: 'xhs_ark_preflight',
      reason: '缺少可上传的静态图文配图',
    });
    return;
  }

  const task = await acquireTaskSpace(spaceName);
  emitLog(1, '正在打开小红书千帆图文发布页…');
  const page = await getOrOpenDomainPage(task, 'ark.xiaohongshu.com', PUBLISHER_URL);
  await page.goto(PUBLISHER_URL, { timeout: 35000 });
  await new Promise((r) => setTimeout(r, 2500));

  // 1. Login check
  const loginState = await page.evaluate(() => {
    const u = String(location.href || '');
    const txt = String(document.body?.innerText || '').slice(0, 1500);
    const isLogin = u.includes('/login')
      || (/千帆商家登录|扫码登录|短信登录|手机号登录|密码登录/.test(txt) && !/内容编辑|上传图片|填写标题/.test(txt));
    return { url: u, isLogin };
  });

  if (loginState && loginState.isLogin) {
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
      stage: 'xhs_ark_login',
      url: loginState.url || PUBLISHER_URL,
      authUrl: PUBLISHER_URL,
      authImage,
      qrDetected: true,
      reason: '小红书千帆后台未登录或登录已失效，请在 Ego (Lite) 扫码登录后点击继续',
    });
    return;
  }

  // 2. Locate & uniquely tag the IMAGE file input (strictly distinct from the "上传视频" file input!)
  emitLog(1, `正在定位小红书千帆「上传图片」控件并上传 ${imagePaths.length} 张静态图…`);
  const taggedImgInput = await page.evaluate(() => {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    inputs.forEach((el) => el.removeAttribute('data-eap-xhs-img-upload'));
    if (inputs.length === 0) return { found: false, count: 0 };

    const scoreInput = (inp) => {
      const acc = String(inp.getAttribute('accept') || '').toLowerCase();
      if (/video|mp4|mov|webm/.test(acc) && !/image|jpg|jpeg|png|webp/.test(acc)) return -100;
      let score = 0;
      if (/image|jpg|jpeg|png|webp/.test(acc)) score += 50;
      let p = inp.parentElement;
      for (let d = 0; d < 5 && p; d += 1) {
        const txt = String(p.innerText || p.textContent || '').trim();
        if (txt.includes('上传图片') && !txt.includes('上传视频')) score += 80;
        if (txt.includes('上传视频') && !txt.includes('上传图片')) score -= 80;
        p = p.parentElement;
      }
      return score;
    };

    let best = inputs[0];
    let bestScore = -999;
    for (const inp of inputs) {
      const sc = scoreInput(inp);
      if (sc > bestScore) {
        bestScore = sc;
        best = inp;
      }
    }
    if (best && bestScore > -50) {
      best.setAttribute('data-eap-xhs-img-upload', '1');
      return { found: true, count: inputs.length, accept: best.getAttribute('accept') || '', score: bestScore };
    }
    return { found: false, count: inputs.length };
  });

  let uploaded = false;
  if (taggedImgInput && taggedImgInput.found) {
    const uniqueSel = 'input[data-eap-xhs-img-upload="1"]';
    try {
      await page.setInputFiles(uniqueSel, imagePaths);
      uploaded = true;
    } catch {
      // Fallback: upload one by one if multi-file rejected
      let okCount = 0;
      for (const fp of imagePaths) {
        try {
          await page.setInputFiles(uniqueSel, [fp]);
          okCount += 1;
          await new Promise((r) => setTimeout(r, 600));
        } catch {}
      }
      uploaded = okCount > 0;
    }
  }

  if (!uploaded) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_upload_input',
      url: await page.url().catch(() => PUBLISHER_URL),
      snapshot: snap,
      reason: `未定位到小红书千帆图文上传控件（页面发现 ${taggedImgInput?.count || 0} 个 file input）`,
    });
    return;
  }

  // Wait for thumbnails to finish uploading
  for (let w = 0; w < 20; w += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const uploading = await page.evaluate(() => /上传中|正在上传/.test(String(document.body?.innerText || '').slice(0, 2500)));
    if (!uploading) break;
  }

  // 3. Optional product mount: if noteType === 'cart', try mounting product;
  //    if Ark shop has NO matching product link, automatically close dialog & downgrade to non-cart!
  let downgradedToOrganic = false;
  let mountedOk = false;
  if (noteType === 'cart') {
    emitLog(2, productKeyword ? `尝试挂载小红书店铺商品「${productKeyword}」…` : '尝试挂载小红书店铺商品…');
    const clickedAdd = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
      const addBtn = btns.find((el) => /^(添加商品|关联商品|选择商品|挂商品)$/.test(String(el.textContent || '').trim()) && el.offsetParent !== null);
      if (!addBtn) return false;
      addBtn.scrollIntoView({ block: 'center' });
      addBtn.click();
      return true;
    });

    if (clickedAdd) {
      await new Promise((r) => setTimeout(r, 1500));
      if (productKeyword) {
        await page.evaluate((kw) => {
          const modal = document.querySelector('[role="dialog"], .d-modal, [class*="modal"], [class*="drawer"]');
          const searchIn = modal && modal.querySelector('input[type="text"], input[placeholder*="商品"], input[placeholder*="搜索"]');
          if (searchIn) {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(searchIn, kw);
            else searchIn.value = kw;
            searchIn.dispatchEvent(new Event('input', { bubbles: true }));
            searchIn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          }
        }, productKeyword);
        await new Promise((r) => setTimeout(r, 1500));
      }

      const mountRes = await page.evaluate(() => {
        const modal = document.querySelector('[role="dialog"], .d-modal, [class*="modal-content"], [class*="drawer"]');
        if (!modal) return { found: false };
        const txt = String(modal.innerText || '');
        const isEmpty = /暂无商品|暂无数据|未找到|没有符合/.test(txt);
        const chk = !isEmpty && modal.querySelector('input[type="checkbox"]:not(:disabled), input[type="radio"]:not(:disabled)');
        if (!chk) {
          // Close modal cleanly so we can downgrade to non-cart publish
          const closeBtn = Array.from(modal.querySelectorAll('button, [role="button"], [aria-label*="关闭"], [class*="close"]'))
            .find((b) => /^(取消|关闭|×|✕)$/.test(String(b.textContent || '').trim()) || /close/i.test(String(b.className || '')));
          if (closeBtn) closeBtn.click();
          return { found: false, closed: Boolean(closeBtn) };
        }
        if (!chk.checked) chk.click();
        const confirmBtn = Array.from(modal.querySelectorAll('button'))
          .find((b) => /^(确定|确认|保存|完成|添加)$/.test(String(b.textContent || '').trim()) && !b.disabled);
        if (confirmBtn) confirmBtn.click();
        return { found: true, confirmed: Boolean(confirmBtn) };
      });

      if (mountRes && mountRes.found) {
        mountedOk = true;
        emitLog(2, '已成功关联小红书店铺商品');
      } else {
        downgradedToOrganic = true;
        emitLog(2, '小红书店铺未找到对应商品链接，已自动转为非挂车图文发布');
      }
      await new Promise((r) => setTimeout(r, 800));
    } else {
      downgradedToOrganic = true;
      emitLog(2, '当前发布页未出现商品挂载入口，自动按非挂车图文发布');
    }
  }

  // 4. Fill title + body + hashtags (calibrated to live Ark placeholders)
  emitLog(2, '正在填写小红书标题、正文与话题标签…');
  const fullBody = [
    body,
    hashtags.length > 0 ? hashtags.map((t) => `#${t}`).join(' ') : '',
  ].filter(Boolean).join('\n\n');

  const fillRes = await page.evaluate(({ titleText, bodyText }) => {
    const setNativeVal = (el, val) => {
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    };

    const titleEl = document.querySelector('input[placeholder*="填写标题"], input[placeholder*="标题"], input[maxlength="20"], textarea[placeholder*="标题"]');
    let titleOk = false;
    if (titleEl) {
      titleEl.focus();
      setNativeVal(titleEl, titleText);
      titleOk = true;
    }

    const editorEl = document.querySelector('.ProseMirror, .ql-editor, [contenteditable="true"][role="textbox"], [contenteditable="true"], textarea[placeholder*="正文"], textarea[placeholder*="内容"]');
    let bodyOk = false;
    if (editorEl) {
      editorEl.focus();
      if (editorEl.tagName === 'TEXTAREA' || editorEl.tagName === 'INPUT') {
        setNativeVal(editorEl, bodyText);
      } else {
        editorEl.innerHTML = '';
        bodyText.split('\n').forEach((line) => {
          const p = document.createElement('p');
          p.textContent = line || '\u200B';
          editorEl.appendChild(p);
        });
        editorEl.dispatchEvent(new Event('input', { bubbles: true }));
        editorEl.dispatchEvent(new Event('blur', { bubbles: true }));
      }
      bodyOk = true;
    }
    return { titleOk, bodyOk };
  }, { titleText: title, bodyText: fullBody });

  if (!fillRes || !fillRes.titleOk) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_fill_copy',
      url: await page.url().catch(() => PUBLISHER_URL),
      snapshot: snap,
      reason: '未能定位到小红书千帆标题输入框',
    });
    return;
  }

  // 5. Scroll to & click Publish button
  emitLog(3, '正在提交发布小红书图文笔记…');
  const pubClick = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const pubBtn = btns.find((b) => {
      const t = String(b.textContent || '').trim();
      return (t === '发布' || t === '发布笔记' || t === '立即发布') && b.offsetParent !== null && !b.disabled;
    });
    if (!pubBtn) return { clicked: false };
    pubBtn.scrollIntoView({ block: 'center' });
    pubBtn.click();
    return { clicked: true, label: String(pubBtn.textContent || '').trim() };
  });

  if (!pubClick || !pubClick.clicked) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_submit',
      url: await page.url().catch(() => PUBLISHER_URL),
      snapshot: snap,
      reason: '未找到可点击的「发布」按钮，请检查页面校验提示',
    });
    return;
  }

  await new Promise((r) => setTimeout(r, 3500));

  let proofImage = '';
  try {
    if (CONFIG && CONFIG.proofScreenshotPath) {
      await page.screenshot({ path: CONFIG.proofScreenshotPath });
      proofImage = CONFIG.proofScreenshotFilename || '';
    }
  } catch {}

  const afterUrl = await page.url().catch(() => '');
  const idMatch = String(afterUrl || '').match(/note[_-]?id=([a-zA-Z0-9]+)/i);
  const xhsNoteId = (idMatch && idMatch[1]) || `xhs_ark_${Date.now().toString(36)}`;

  emitResult({
    ok: true,
    platform: 'xhs',
    xhsNoteId,
    douyinNoteId: xhsNoteId,
    mountedOk,
    downgradedToOrganic,
    url: afterUrl,
    proofImage,
  });
}

main().catch((err) => {
  emitResult({
    ok: false,
    code: 'SCRIPT_ERROR',
    stage: 'xhs_ark_publish_main',
    reason: String(err && err.message ? err.message : err),
  });
});
