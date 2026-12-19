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
  // 挂车搜索词：店铺商品 ID 优先（接口实测精确 1 条命中），完整标题兜底；严禁用截断短标题（会截在 promax 中间导致 0 结果）
  const productId = String((CONFIG && (CONFIG.productId || CONFIG.xhsProductId || CONFIG.douyinProductId)) || '').trim();
  const productTitle = String((CONFIG && CONFIG.productTitle) || '').trim();
  const productKeyword = productId
    || String((CONFIG && (CONFIG.productTitle || CONFIG.productShortTitle || CONFIG.cartTitle)) || '').trim();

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
    // 真实鼠标事件（JS .click 不会触发抽屉打开 + 输入框需要真实键盘事件才会发搜索请求）
    const realClick = async (x, y) => {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        try { await page.cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const addRect = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button, [role="button"], span, div'))
        .filter((el) => /^(添加商品|关联商品|选择商品|挂商品)$/.test(String(el.textContent || '').trim()) && el.offsetParent !== null)
        .sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width)[0];
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    });
    let clickedAdd = false;
    if (addRect) {
      await realClick(addRect.x, addRect.y);
      clickedAdd = true;
    } else {
      clickedAdd = await page.evaluate(() => {
        const addBtn = Array.from(document.querySelectorAll('button, [role="button"]'))
          .find((el) => /^(添加商品|关联商品|选择商品|挂商品)$/.test(String(el.textContent || '').trim()) && el.offsetParent !== null);
        if (!addBtn) return false;
        addBtn.scrollIntoView({ block: 'center' });
        addBtn.click();
        return true;
      });
    }

    if (clickedAdd) {
      await new Promise((r) => setTimeout(r, 3000));
      // 抽屉真实容器是 .d-drawer-content（外层 [class*="drawer"] 会先命中遮罩层）
      const drawerInfo = await page.evaluate(() => {
        const cands = Array.from(document.querySelectorAll('[class*="drawer"]')).filter((el) => /全部商品/.test(String(el.innerText || '')));
        const drawer = cands[cands.length - 1] || null;
        if (!drawer) return { ok: false };
        const inp = drawer.querySelector('input[type="text"], input[placeholder*="商品"], input[placeholder*="搜索"]');
        if (!inp) return { ok: true, hasInput: false };
        const b = inp.getBoundingClientRect();
        return { ok: true, hasInput: true, x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
      }).catch(() => ({ ok: false }));

      // 搜索词：商品 ID 精确命中 1 条；无 ID 时用完整标题兜底
      if (drawerInfo.ok && drawerInfo.hasInput && productKeyword) {
        await realClick(drawerInfo.x, drawerInfo.y);
        try { await page.cdp('Input.insertText', { text: productKeyword }); } catch {}
        await new Promise((r) => setTimeout(r, 500));
        for (const t of ['keyDown', 'keyUp']) {
          try {
            await page.cdp('Input.dispatchKeyEvent', { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, type: t });
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 3500));
      }

      // Arco 的 input 是 0 尺寸，必须点可见勾选框容器；确认按钮是抽屉底部的「添加商品」
      const pickBox = await page.evaluate(() => {
        const d = Array.from(document.querySelectorAll('[class*="drawer"]')).filter((el) => /全部商品/.test(String(el.innerText || ''))).pop();
        if (!d) return null;
        const vis = Array.from(d.querySelectorAll('[class*="checkbox"]'))
          .filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; });
        const el = vis[vis.length - 1];
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), w: Math.round(b.width) };
      }).catch(() => null);
      let mountRes = { found: false, reason: 'no-checkbox' };
      if (pickBox) {
        await realClick(pickBox.x, pickBox.y);
        await new Promise((r) => setTimeout(r, 1200));
        const conf = await page.evaluate(() => {
          const d = Array.from(document.querySelectorAll('[class*="drawer"]')).filter((el) => /全部商品/.test(String(el.innerText || ''))).pop();
          if (!d) return { err: 'no-drawer' };
          const txt = String(d.innerText || '').replace(/\s+/g, ' ');
          const selM = txt.match(/已选\s*(\d+)\s*个/);
          const selected = selM ? Number(selM[1]) : 0;
          const cands = Array.from(d.querySelectorAll('button, [role="button"], div, span'))
            .filter((el) => /^添加商品$/.test(String(el.textContent || '').trim()) && el.offsetParent !== null && !el.disabled)
            .sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
          const btn = cands[0];
          if (!btn) return { err: 'no-btn', selected };
          const b = btn.getBoundingClientRect();
          return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), w: Math.round(b.width), selected };
        }).catch(() => ({ err: 'probe-failed', selected: 0 }));
        if (conf && conf.x && conf.selected > 0) {
          await realClick(conf.x, conf.y);
          await new Promise((r) => setTimeout(r, 2500));
          const mounted = await page.evaluate(() => {
            const txt = String(document.body?.innerText || '').replace(/\s+/g, ' ');
            const i = txt.indexOf('挂载商品');
            return { drawerOpen: /全部商品/.test(txt), around: i >= 0 ? txt.slice(i, i + 90) : '' };
          }).catch(() => ({ drawerOpen: false, around: '' }));
          const titleKey = String(productTitle || '').slice(0, 12);
          const idKey = productId || '';
          const hit = !mounted.drawerOpen && (
            /挂载商品\s*1\/\d/.test(mounted.around)
            || (titleKey && mounted.around.includes(titleKey))
            || (idKey && mounted.around.includes(idKey))
          );
          mountRes = { found: Boolean(hit), confirmed: true, rowText: mounted.around.slice(0, 90) };
        } else {
          mountRes = { found: false, reason: conf && conf.err ? conf.err : 'not-selected' };
        }
      }

      if (mountRes && mountRes.found) {
        mountedOk = true;
        emitLog(2, `已成功关联小红书店铺商品${productId ? `（${productId}）` : ''}${mountRes.rowText ? `：${mountRes.rowText}` : ''}`);
      } else {
        downgradedToOrganic = true;
        emitLog(2, `小红书店铺未找到对应商品链接，已自动转为非挂车图文发布${mountRes && mountRes.reason ? `（${mountRes.reason}）` : ''}`);
      }
      await new Promise((r) => setTimeout(r, 800));
    } else {
      downgradedToOrganic = true;
      emitLog(2, '当前发布页未出现商品挂载入口，自动按非挂车图文发布');
    }
  }

  // 3.5 挂载区复核：只有「挂载商品」区域真的出现商品标题才算挂车成功；
  //     成功路径绝不关抽屉（Esc/点遮罩会把刚挂上的商品取消），仅失败时才清场。
  const closeDrawer = async () => {
    for (let i = 0; i < 3; i += 1) {
      const open = await page.evaluate(() => /全部商品/.test(String(document.body?.innerText || ''))).catch(() => false);
      if (!open) return true;
      await page.evaluate(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
        const cls = Array.from(document.querySelectorAll('[class*="close"], [aria-label*="关闭"]'))
          .filter((el) => el.offsetParent !== null);
        const btn = cls[cls.length - 1];
        if (btn) btn.click();
        const mask = Array.from(document.querySelectorAll('[class*="mask"], [class*="overlay"]')).find((el) => el.offsetParent !== null);
        if (mask) mask.click();
      }).catch(() => {});
      await new Promise((r) => setTimeout(r, 900));
    }
    const stillOpen = await page.evaluate(() => /全部商品/.test(String(document.body?.innerText || ''))).catch(() => false);
    return !stillOpen;
  };

  const mountZone = await page.evaluate(({ tid, ttitle }) => {
    const txt = String(document.body?.innerText || '').replace(/\s+/g, ' ');
    const i = txt.indexOf('挂载商品');
    const zone = i >= 0 ? txt.slice(i, i + 160) : '';
    const key = String(ttitle || '').slice(0, 10);
    const idKey = String(tid || '');
    const hasTitle = key.length > 0 && zone.includes(key);
    const hasId = idKey.length > 0 && zone.includes(idKey);
    const hasCount = /挂载商品\s*\d+\s*\/\s*\d+/.test(zone);
    return { zone, hasTitle, hasId, hasCount, ok: hasCount || hasTitle || hasId };
  }, { tid: productId, ttitle: productTitle }).catch(() => ({ ok: false, zone: '' }));

  if (noteType === 'cart') {
    if (mountedOk && mountZone.ok) {
      emitLog(2, `挂载区复核通过：${String(mountZone.zone || '').slice(0, 60)}`);
    } else {
      mountedOk = false;
      downgradedToOrganic = true;
      const drawerClosed = await closeDrawer();
      emitLog(2, `挂载区未出现商品标题，按非挂车处理${drawerClosed ? '（抽屉已关闭）' : '（抽屉关闭未确认）'}`);
    }
  } else {
    await closeDrawer();
  }

  // 4. Fill title + body + hashtags：真实鼠标/键盘键入（Quill 只有真实输入才会更新内部 Delta）
  emitLog(2, '正在填写小红书标题、正文与话题标签…');
  const fullBody = [
    body,
    hashtags.length > 0 ? hashtags.map((t) => `#${t}`).join(' ') : '',
  ].filter(Boolean).join('\n\n');

  const realClickAt = async (x, y) => {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      try { await page.cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }
  };
  const pressEnter = async () => {
    for (const t of ['keyDown', 'keyUp']) {
      try { await page.cdp('Input.dispatchKeyEvent', { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, type: t }); } catch {}
    }
  };

  const titleRect = await page.evaluate(() => {
    const el = document.querySelector('input[placeholder*="填写标题"], input[placeholder*="标题"], input[maxlength="20"], textarea[placeholder*="标题"]');
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), w: Math.round(b.width) };
  }).catch(() => null);
  let titleOk = false;
  if (titleRect) {
    await realClickAt(titleRect.x, titleRect.y);
    // 全选覆盖旧值，再用真实键入
    for (const t of ['keyDown', 'keyUp']) {
      try {
        await page.cdp('Input.dispatchKeyEvent', {
          type: t, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 4,
        });
      } catch {}
    }
    try { await page.cdp('Input.insertText', { text: title }); } catch {}
    await new Promise((r) => setTimeout(r, 400));
    titleOk = Boolean(await page.evaluate(({ t }) => {
      const el = document.querySelector('input[placeholder*="填写标题"], input[placeholder*="标题"], input[maxlength="20"], textarea[placeholder*="标题"]');
      return Boolean(el && String(el.value || '').trim() === t.trim());
    }, { t: title }).catch(() => false));
  }

  if (!titleOk) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_fill_title',
      url: await page.url().catch(() => PUBLISHER_URL),
      snapshot: snap,
      reason: '未能用真实键入把标题写入小红书千帆标题框',
    });
    return;
  }

  const editorRect = await page.evaluate(() => {
    const el = document.querySelector('.ql-editor, .ProseMirror, [contenteditable="true"]');
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.left + Math.min(b.width / 2, 200)), y: Math.round(b.top + 24), w: Math.round(b.width) };
  }).catch(() => null);
  if (!editorRect) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_fill_body',
      url: await page.url().catch(() => PUBLISHER_URL),
      snapshot: await safeSnapshot(page),
      reason: '未能定位到小红书千帆正文编辑器',
    });
    return;
  }
  await realClickAt(editorRect.x, editorRect.y);
  const bodyLines = fullBody.split('\n');
  for (let i = 0; i < bodyLines.length; i += 1) {
    if (bodyLines[i]) {
      try { await page.cdp('Input.insertText', { text: bodyLines[i] }); } catch {}
      await new Promise((r) => setTimeout(r, 60));
    }
    if (i < bodyLines.length - 1) await pressEnter();
  }
  await new Promise((r) => setTimeout(r, 800));

  // 校验：ql-blank 必须消失，且编辑器文本包含正文首句
  const bodyCheck = await page.evaluate(({ firstLine }) => {
    const el = document.querySelector('.ql-editor, .ProseMirror, [contenteditable="true"]');
    if (!el) return { ok: false, reason: 'no-editor' };
    const txt = String(el.innerText || '').replace(/\s+/g, ' ').trim();
    const blank = String(el.className || '').includes('ql-blank');
    const probe = String(firstLine || '').replace(/\s+/g, ' ').trim().slice(0, 12);
    return {
      ok: !blank && probe.length > 0 && txt.includes(probe),
      blank,
      len: txt.length,
      head: txt.slice(0, 40),
    };
  }, { firstLine: bodyLines[0] }).catch(() => ({ ok: false, reason: 'probe-failed' }));

  if (!bodyCheck.ok) {
    emitResult({
      ok: false,
      code: 'BODY_NOT_ENTERED',
      stage: 'xhs_ark_fill_body',
      url: await page.url().catch(() => PUBLISHER_URL),
      snapshot: await safeSnapshot(page),
      reason: `正文未真正进入编辑器（ql-blank=${bodyCheck.blank}，文本长度 ${bodyCheck.len || 0}），已中止发布`,
      bodyHead: bodyCheck.head || '',
    });
    return;
  }
  emitLog(2, `正文已进入编辑器（${bodyCheck.len} 字，ql-blank 已消失）`);

  // 4.5 注入 fetch / XHR 拦截器：捕获发布接口响应里的真实 note_id
  await page.evaluate(() => {
    if (window.__eapPubHooked) return;
    window.__eapPubHooked = true;
    window.__eapPub = { reqs: [], noteIds: [], toasts: [] };
    const pickId = (j) => {
      if (!j || typeof j !== 'object') return '';
      const cands = [
        j.note_id, j.noteId, j.noteid, j.id,
        j.data && (j.data.note_id || j.data.noteId || j.data.id),
        j.data && j.data.note && (j.data.note.note_id || j.data.note.noteId || j.data.note.id),
        j.data && j.data.data && (j.data.data.note_id || j.data.data.noteId || j.data.data.id),
      ];
      for (const c of cands) {
        const s = String(c || '').trim();
        if (s && s.length >= 8 && /^[a-zA-Z0-9_-]+$/.test(s)) return s;
      }
      return '';
    };
    window.__eapPickNoteId = pickId;
    const of = window.fetch;
    window.fetch = async function patchedFetch(...args) {
      const res = await of.apply(this, args);
      try {
        const arg = args[0];
        const url = String((arg && arg.url) || arg || '');
        if (/publish|note/i.test(url) && !/goods_list|search_item|render|meta|config/i.test(url)) {
          const clone = res.clone();
          const j = await clone.json().catch(() => null);
          const nid = pickId(j);
          window.__eapPub.reqs.push({ url: url.slice(0, 120), status: res.status, noteId: nid, code: j && j.code });
          if (nid) window.__eapPub.noteIds.push(nid);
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
          if (/publish|note/i.test(url) && !/goods_list|search_item|render|meta|config/i.test(url)) {
            let j = null;
            try { j = JSON.parse(this.responseText || 'null'); } catch {}
            const nid = pickId(j);
            window.__eapPub.reqs.push({ url: url.slice(0, 120), status: this.status, noteId: nid, code: j && j.code });
            if (nid) window.__eapPub.noteIds.push(nid);
          }
        } catch {}
      });
      return oSend.apply(this, args);
    };
    // 成功 toast 采集
    try {
      const mo = new MutationObserver(() => {
        for (const el of Array.from(document.querySelectorAll('[class*="message"], [class*="toast"], [role="alert"]'))) {
          const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
          if (t && t.length <= 40 && /发布成功|提交成功|已发布|发布失败|请/.test(t) && !window.__eapPub.toasts.includes(t)) {
            window.__eapPub.toasts.push(t);
          }
        }
      });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch {}
  }).catch(() => {});

  // 5. 真实鼠标点击「发布」按钮
  emitLog(3, '正在提交发布小红书图文笔记…');

  // 5.0 提交前清场：关掉「产品反馈」浮窗；右下「建议」只隐藏不点击（点它会打开反馈浮窗）
  const clearFloats = async () => {
    let last = { floats: 0, hidden: 0, remain: false };
    for (let round = 0; round < 3; round += 1) {
      const clicked = await page.evaluate(() => {
        let n = 0;
        const floats = Array.from(document.querySelectorAll('div, section, aside'))
          .filter((el) => {
            const b = el.getBoundingClientRect();
            return el.offsetParent !== null && b.width > 180 && b.height > 120 && /您推荐此产品的可能性|产品反馈/.test(String(el.innerText || ''));
          });
        for (const f of floats) {
          const btn = Array.from(f.querySelectorAll('a, button, [class*="close"], span, svg'))
            .find((el) => {
              const t = String(el.textContent || '').trim();
              return /^(×|✕|关闭)$/.test(t) || /close/i.test(String(el.className || '')) || /关闭/.test(String(el.getAttribute('aria-label') || ''));
            });
          if (btn) { try { btn.click(); n += 1; } catch {} }
        }
        return n;
      }).catch(() => 0);
      await new Promise((r) => setTimeout(r, 700));
      const rest = await page.evaluate(() => {
        const floats = Array.from(document.querySelectorAll('div, section, aside'))
          .filter((el) => {
            const b = el.getBoundingClientRect();
            return el.offsetParent !== null && b.width > 180 && b.height > 120 && /您推荐此产品的可能性/.test(String(el.innerText || ''));
          });
        for (const f of floats) { try { f.style.display = 'none'; } catch {} }
        let advHidden = 0;
        for (const el of Array.from(document.querySelectorAll('li, div, span, button'))) {
          if (el.offsetParent !== null && /^建议$/.test(String(el.textContent || '').trim())) {
            const root = el.closest('li') || el;
            try { root.style.display = 'none'; advHidden += 1; } catch {}
          }
        }
        return { floats: floats.length, advHidden };
      }).catch(() => ({ floats: 0, advHidden: 0 }));
      last = { floats: clicked, hidden: rest.floats, remain: rest.floats > 0 && round === 2 };
      if (rest.floats === 0) break;
    }
    const stillVisible = await page.evaluate(() => {
      const floats = Array.from(document.querySelectorAll('div, section, aside'))
        .filter((el) => {
          const b = el.getBoundingClientRect();
          return el.offsetParent !== null && b.width > 180 && b.height > 120 && /您推荐此产品的可能性/.test(String(el.innerText || ''));
        });
      return floats.length;
    }).catch(() => 0);
    return { ...last, remain: stillVisible > 0 };
  };
  const floatState = await clearFloats();
  emitLog(2, `提交前清场：点关 ${floatState.floats} 次、隐藏浮窗 ${floatState.hidden} 个，残留=${floatState.remain ? '有' : '无'}`);

  if (floatState.remain) {
    emitResult({
      ok: false,
      code: 'OVERLAY_BLOCKING',
      stage: 'xhs_ark_submit',
      url: await page.url().catch(() => PUBLISHER_URL),
      snapshot: await safeSnapshot(page),
      proofImage: '',
      reason: '「产品反馈」浮窗无法关闭，为避免点击被拦截已中止提交',
    });
    return;
  }

  // 5.1 定位发布按钮并做命中校验（elementFromPoint 必须落在按钮本身）
  const resolvePublish = async () => page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter((b) => /^(发布|发布笔记|立即发布)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null && !b.disabled);
    const btn = btns[btns.length - 1];
    if (!btn) return { found: false };
    btn.scrollIntoView({ block: 'center' });
    const b = btn.getBoundingClientRect();
    const x = Math.round(b.left + b.width / 2);
    const y = Math.round(b.top + b.height / 2);
    const hitEl = document.elementFromPoint(x, y);
    const hit = Boolean(hitEl && (hitEl === btn || btn.contains(hitEl) || (hitEl.closest && hitEl.closest('button') === btn)));
    return {
      found: true, x, y, hit,
      label: String(btn.textContent || '').trim(),
      hitTag: hitEl ? `${hitEl.tagName}.${String(hitEl.className || '').slice(0, 36)}` : '',
    };
  }).catch(() => ({ found: false }));

  const pubInfo = await resolvePublish();
  if (!pubInfo || !pubInfo.found) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_submit',
      url: await page.url().catch(() => PUBLISHER_URL),
      snapshot: await safeSnapshot(page),
      reason: '未找到可点击的「发布」按钮，请检查页面校验提示',
    });
    return;
  }
  emitLog(2, `发布按钮命中校验：${pubInfo.hit ? '通过' : '未命中'}（${pubInfo.hit ? pubInfo.label : pubInfo.hitTag || '未知元素'}）`);

  if (pubInfo.hit) {
    await realClickAt(pubInfo.x, pubInfo.y);
  } else {
    // 被浮层遮挡时退回键盘提交
    await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
      const btn = Array.from(document.querySelectorAll('button, [role="button"]'))
        .filter((b) => /^(发布|发布笔记|立即发布)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null && !b.disabled)
        .pop();
      if (btn) { btn.focus(); }
    }).catch(() => {});
    for (const t of ['keyDown', 'keyUp']) {
      try { await page.cdp('Input.dispatchKeyEvent', { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, type: t }); } catch {}
    }
  }

  // 6. 三件套校验：成功页/接口/成功提示 + 离开出版页 + 笔记列表首行标题匹配
  let apiNoteId = '';
  let successToast = '';
  let successPanel = '';
  let listNoteId = '';
  let leftPublisher = false;
  const waitUntil = Date.now() + 25000;
  let listProbed = false;
  while (Date.now() < waitUntil) {
    await new Promise((r) => setTimeout(r, 1500));
    const st = await page.evaluate(() => {
      const p = window.__eapPub || { reqs: [], noteIds: [], toasts: [] };
      const txt = String(document.body?.innerText || '');
      return {
        noteIds: p.noteIds.slice(0, 3),
        toasts: p.toasts.slice(0, 6),
        url: String(location.href),
        successPanel: /笔记发布成功|已进入审核|发布成功/.test(txt) ? (txt.match(/(笔记发布成功|您的笔记已进入审核[^\n]*)/) || [''])[0] : '',
      };
    }).catch(() => null);
    if (!st) continue;
    if (st.noteIds.length > 0) apiNoteId = st.noteIds[0];
    const okToast = (st.toasts || []).find((t) => /发布成功|提交成功|已发布/.test(t));
    if (okToast) successToast = okToast;
    if (st.successPanel && !successPanel) successPanel = st.successPanel;
    leftPublisher = !/\/app-note\/publisher/.test(st.url);

    // 发布接口没回 note_id 时，从笔记列表接口按标题反查真实 ID
    if (!apiNoteId && !listNoteId && !listProbed) {
      listProbed = true;
      const listHit = await page.evaluate(async ({ t }) => {
        try {
          const r = await fetch('/api/edith/goods-note/list?page_num=1&page_size=20', { credentials: 'include' });
          if (!r.ok) return { ok: false, status: r.status };
          const j = await r.json();
          const key = String(t || '').slice(0, 10);
          let hit = null;
          const walk = (o) => {
            if (!o || typeof o !== 'object' || hit) return;
            const title = o.title || o.note_title || o.noteTitle || (o.note_info && (o.note_info.title || o.note_info.note_title));
            if (title && String(title).includes(key)) {
              const id = String(o.note_id || o.noteId || o.id || (o.note_info && (o.note_info.note_id || o.note_info.id)) || '');
              if (id) { hit = { title: String(title), id }; return; }
            }
            for (const k of Object.keys(o)) walk(o[k]);
          };
          walk(j);
          return { ok: true, status: r.status, hit };
        } catch (e) { return { ok: false, err: String(e.message || e).slice(0, 60) }; }
      }, { t: title }).catch(() => null);
      if (listHit && listHit.hit && listHit.hit.id) listNoteId = listHit.hit.id;
    }

    if (apiNoteId && (successToast || successPanel)) break;
    if (apiNoteId && leftPublisher) break;
    if ((successToast || successPanel) && leftPublisher) break;
  }

  let proofImage = '';
  try {
    if (CONFIG && CONFIG.proofScreenshotPath) {
      await page.screenshot({ path: CONFIG.proofScreenshotPath });
      proofImage = CONFIG.proofScreenshotFilename || '';
    }
  } catch {}

  // 列表落地校验（按发布时间倒序，首行应为本条）
  let listFirstTitle = '';
  let listMatched = false;
  try {
    await page.goto('https://ark.xiaohongshu.com/app-note/note-list', { timeout: 35000 });
    await new Promise((r) => setTimeout(r, 4500));
    const listState = await page.evaluate(({ t }) => {
      const txt = String(document.body?.innerText || '').replace(/\s+/g, ' ');
      const key = String(t || '').slice(0, 10);
      return { hasTitle: key.length > 0 && txt.includes(key), firstRow: txt.slice(0, 200) };
    }, { t: title }).catch(() => ({ hasTitle: false, firstRow: '' }));
    listFirstTitle = listState.firstRow;
    listMatched = Boolean(listState.hasTitle);
  } catch {}

  const remainUrl = await page.url().catch(() => '');
  const idFromUrl = (String(remainUrl || '').match(/note[_-]?id=([a-zA-Z0-9]+)/i) || [])[1] || '';
  const realNoteId = apiNoteId || listNoteId || idFromUrl;
  const successSignal = successToast || apiNoteId || (listMatched ? successPanel : '');

  if (!realNoteId || !successSignal || !listMatched) {
    emitResult({
      ok: false,
      code: 'PUBLISH_UNVERIFIED',
      stage: 'xhs_ark_verify',
      platform: 'xhs',
      xhsNoteId: '',
      douyinNoteId: '',
      mountedOk,
      downgradedToOrganic,
      url: remainUrl,
      proofImage,
      reason: [
        realNoteId ? '' : '未捕获到真实 note_id（发布接口与笔记列表均未取到）',
        successSignal ? '' : '未检测到发布成功提示/成功页/发布接口 200',
        listMatched ? '' : '笔记列表未出现该标题',
      ].filter(Boolean).join('；') || '发布结果无法确认',
      successToast,
      successPanel,
      listNoteId,
    });
    return;
  }

  emitResult({
    ok: true,
    platform: 'xhs',
    xhsNoteId: realNoteId,
    douyinNoteId: realNoteId,
    mountedOk,
    downgradedToOrganic,
    url: remainUrl,
    proofImage,
    successToast,
    listMatched,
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
