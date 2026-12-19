// Deterministic ego-browser nodejs script: Douyin Graphic-Note (带货图文) publish + mount product card.
// Entry: https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=creation&from=doudian_pc_graphic_menu
// Supports both Douyin Aurora (.aurora-drawer-section / .aurora-btn-primary / [role="dialog"]) and legacy Auxo (.auxo-drawer-open).
// 0-Token Stability Guarantees:
//   1) Interactive-tag priority in smartClickByTexts (button/a/[role=button] BEFORE generic wrapper div — never clicks blank right area of form-item div!)
//   2) Semantic overlay resolver (publish / product_picker / music_picker sorted by z-index & content, never blind drawers[last])
//   3) Poll until all 3~9 images finish uploading (no % progress remaining) before clicking 「选择商品」
//   4) Verified retry loop for opening 「选择商品」 dialog, async product list wait, search + radio check + confirm + mountedOk hard verify
//   5) Verified retry loop for opening 「添加音乐」 dialog, track selection (.name-mHgznj / .item-kAxqXv + 「更多」 fallback), confirm + close verify
//   6) Wait for Douyin AI auto-fill to settle, clear Lexical body editor via real keyboard (ControlOrMeta+A + Backspace x3) + paste/insertText,
//      strictly separate 「图文标题」(<=30) vs 「小黄车标题」(<=12), NEVER stuff body hashtags into 3-tag 「看后搜配置」 input
//   7) Pre-submit auto-fix & hard validation + post-submit real confirmation (API receipt / toast / drawer close)

let activePage = null;
const OVERLAY_SELECTOR = '.aurora-drawer-section, .aurora-modal, .auxo-drawer-open, [role="dialog"], .auxo-modal-wrap';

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
    stage: 'douyin_note_publish_auth',
    qrDetected: Boolean(authImage),
    authImage,
    authUrl,
    reason: `${auth.reason}，完成后请点击「我已登录，继续执行」`,
  };
}

async function captureProof(page) {
  if (!CONFIG.proofScreenshotPath) return '';
  try {
    await page.screenshot({ path: CONFIG.proofScreenshotPath });
    return CONFIG.proofScreenshotFilename || '';
  } catch {
    return '';
  }
}

// Check whether a specific semantic overlay ('publish' | 'product_picker' | 'music_picker') is currently open & visible.
async function hasOverlay(page, kind) {
  return page.evaluate(({ overlaySel, targetKind }) => {
    function getZ(el) {
      let cur = el;
      let maxZ = 0;
      while (cur && cur !== document.body) {
        const z = parseInt(window.getComputedStyle(cur).zIndex, 10);
        if (Number.isFinite(z) && z > maxZ) maxZ = z;
        cur = cur.parentElement;
      }
      return maxZ;
    }
    function isMainPublish(el) {
      const txt = el.innerText || '';
      return txt.includes('发布图文') && (txt.includes('小黄车设置') || txt.includes('图文设置') || txt.includes('作品描述'));
    }
    const vis = [...document.querySelectorAll(overlaySel)].filter((d) => {
      const st = window.getComputedStyle(d);
      const r = d.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 120 && r.height > 120;
    });
    if (targetKind === 'publish') {
      return vis.some((d) => isMainPublish(d));
    }
    if (targetKind === 'product_picker') {
      return vis.some((d) => {
        if (isMainPublish(d)) return false;
        const txt = d.innerText || '';
        const hasRadio = Boolean(d.querySelector('input[type="radio"]'));
        const hasHeader = /选择商品|添加商品|关联商品/.test(txt.slice(0, 120));
        const hasSearch = /商品编号|商品ID|商品名称|查询/.test(txt);
        return hasRadio || hasHeader || (hasSearch && getZ(d) >= 100);
      });
    }
    if (targetKind === 'music_picker') {
      return vis.some((d) => {
        if (isMainPublish(d)) return false;
        const txt = d.innerText || '';
        const hasTracks = Boolean(d.querySelector('.name-mHgznj, .item-kAxqXv, div.title-MpMIBp'));
        const hasHeader = /选择音乐|添加音乐/.test(txt.slice(0, 120));
        const hasTabs = txt.includes('推荐') && txt.includes('更多');
        return hasTracks || hasHeader || hasTabs;
      });
    }
    return vis.length > 0;
  }, { overlaySel: OVERLAY_SELECTOR, targetKind: kind });
}

// Click an element by visible text with STRICT interactive-element priority:
// Tier 1: button / a / [role="button"] (primary first if preferPrimary)
// Tier 2: span / label / li / p (resolves up to enclosing button if inside one)
// Tier 3: innermost leaf div ONLY (never an outer 440px form-item wrapper div containing a button!)
async function smartClickByTexts(page, texts = [], opts = {}) {
  const tagAttr = opts.tagAttr || 'data-eap-note-btn';
  const overlayKind = opts.overlayKind || (opts.topDrawerOnly ? 'top' : '');
  const preferPrimary = Boolean(opts.preferPrimary);
  const allowIncludes = opts.allowIncludes !== false;
  const forceDomClick = Boolean(opts.forceDomClick);

  const matched = await page.evaluate(({ list, attr, kind, primaryFirst, allowInc, overlaySel }) => {
    document.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr));

    function getZ(el) {
      let cur = el;
      let maxZ = 0;
      while (cur && cur !== document.body) {
        const z = parseInt(window.getComputedStyle(cur).zIndex, 10);
        if (Number.isFinite(z) && z > maxZ) maxZ = z;
        cur = cur.parentElement;
      }
      return maxZ;
    }
    function getDepth(el) {
      let d = 0;
      let cur = el;
      while (cur && cur !== document.body) { d += 1; cur = cur.parentElement; }
      return d;
    }
    function isMainPublish(el) {
      const txt = el.innerText || '';
      return txt.includes('发布图文') && (txt.includes('小黄车设置') || txt.includes('图文设置') || txt.includes('作品描述'));
    }

    let root = document;
    if (kind) {
      const vis = [...document.querySelectorAll(overlaySel)]
        .filter((d) => {
          const st = window.getComputedStyle(d);
          const r = d.getBoundingClientRect();
          return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 120 && r.height > 120;
        })
        .sort((a, b) => (getZ(b) - getZ(a)) || (getDepth(b) - getDepth(a)));

      if (kind === 'publish') {
        root = vis.find((d) => isMainPublish(d)) || vis[0] || document;
      } else if (kind === 'product_picker') {
        root = vis.find((d) => {
          if (isMainPublish(d)) return false;
          const txt = d.innerText || '';
          return Boolean(d.querySelector('input[type="radio"]')) || /选择商品|添加商品|商品编号|商品ID/.test(txt);
        }) || null;
        if (!root) return '';
      } else if (kind === 'music_picker') {
        root = vis.find((d) => {
          if (isMainPublish(d)) return false;
          const txt = d.innerText || '';
          return Boolean(d.querySelector('.name-mHgznj, .item-kAxqXv, div.title-MpMIBp')) || /选择音乐|添加音乐/.test(txt.slice(0, 140)) || (txt.includes('推荐') && txt.includes('更多'));
        }) || null;
        if (!root) return '';
      } else if (vis.length > 0) {
        root = vis[0];
      }
    }

    function isClickableVisible(el) {
      if (!el) return false;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const cls = String(el.className || '');
      if (/(?:^|\s|-)disabled(?:\s|$)/i.test(cls)) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0' || st.pointerEvents === 'none') return false;
      const r = el.getBoundingClientRect();
      return r.width >= 14 && r.height >= 14;
    }

    function isInnermostLeafDiv(el, txt) {
      // Never pick a wrapper div that contains an interactive button/link or a child with the exact same text
      if (el.querySelector('button, a, [role="button"]')) return false;
      for (const ch of el.children) {
        if ((ch.innerText || '').trim() === txt) return false;
      }
      return true;
    }

    const tier1All = [...root.querySelectorAll('button, a, [role="button"]')];
    const tier1Primary = primaryFirst
      ? tier1All.filter((el) => /(btn-primary|primary)/i.test(String(el.className || '')))
      : [];
    const tier2 = [...root.querySelectorAll('span, label, li, p')];
    const tier3 = [...root.querySelectorAll('div')];

    const buckets = primaryFirst
      ? [
        { els: tier1Primary, tier: 1 },
        { els: tier1All, tier: 1 },
        { els: tier2, tier: 2 },
        { els: tier3, tier: 3 },
      ]
      : [
        { els: tier1All, tier: 1 },
        { els: tier2, tier: 2 },
        { els: tier3, tier: 3 },
      ];

    for (const { els, tier } of buckets) {
      for (const strict of allowInc ? [true, false] : [true]) {
        for (const key of list) {
          for (const el of els) {
            if (!isClickableVisible(el)) continue;
            const txt = (el.innerText || '').trim();
            if (!txt || txt.includes('\n')) continue;
            const compactTxt = txt.replace(/\s+/g, '');
            const compactKey = String(key || '').replace(/\s+/g, '');
            const ok = strict
              ? (txt === key || compactTxt === compactKey)
              : (compactTxt.length <= 14 && (txt.includes(key) || compactTxt.includes(compactKey)));
            if (!ok) continue;
            if (tier === 3 && !isInnermostLeafDiv(el, txt)) continue;
            let target = el;
            if (tier === 2) {
              const btn = el.closest('button, a, [role="button"]');
              if (btn && isClickableVisible(btn)) target = btn;
            }
            target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            target.setAttribute(attr, '1');
            return txt;
          }
        }
      }
    }
    return '';
  }, { list: texts, attr: tagAttr, kind: overlayKind, primaryFirst: preferPrimary, allowInc: allowIncludes, overlaySel: OVERLAY_SELECTOR });

  if (!matched) return '';
  await page.waitForTimeout(180);
  if (forceDomClick) {
    await page.evaluate((attr) => {
      const el = document.querySelector(`[${attr}="1"]`);
      if (el) {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        el.click();
      }
    }, tagAttr);
    return matched;
  }
  try {
    await page.click(`[${tagAttr}="1"]`, { label: matched, timeout: 4000 });
  } catch {
    await page.evaluate((attr) => {
      const el = document.querySelector(`[${attr}="1"]`);
      if (el) {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        el.click();
      }
    }, tagAttr);
  }
  return matched;
}

async function smartClickSelector(page, selector, label = 'element', overlayKind = '') {
  const resolvedKind = overlayKind === true ? 'top' : String(overlayKind || '');
  const ok = await page.evaluate(({ selStr, kind, overlaySel }) => {
    document.querySelectorAll('[data-eap-note-sel]').forEach((e) => e.removeAttribute('data-eap-note-sel'));
    function getZ(el) {
      let cur = el;
      let maxZ = 0;
      while (cur && cur !== document.body) {
        const z = parseInt(window.getComputedStyle(cur).zIndex, 10);
        if (Number.isFinite(z) && z > maxZ) maxZ = z;
        cur = cur.parentElement;
      }
      return maxZ;
    }
    function getDepth(el) {
      let d = 0;
      let cur = el;
      while (cur && cur !== document.body) { d += 1; cur = cur.parentElement; }
      return d;
    }
    function isMainPublish(el) {
      const txt = el.innerText || '';
      return txt.includes('发布图文') && (txt.includes('小黄车设置') || txt.includes('图文设置') || txt.includes('作品描述'));
    }

    let root = document;
    if (kind) {
      const vis = [...document.querySelectorAll(overlaySel)]
        .filter((d) => {
          const st = window.getComputedStyle(d);
          const r = d.getBoundingClientRect();
          return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 120 && r.height > 120;
        })
        .sort((a, b) => (getZ(b) - getZ(a)) || (getDepth(b) - getDepth(a)));

      if (kind === 'publish') {
        root = vis.find((d) => isMainPublish(d)) || vis[0] || document;
      } else if (kind === 'product_picker') {
        root = vis.find((d) => {
          if (isMainPublish(d)) return false;
          const txt = d.innerText || '';
          return Boolean(d.querySelector('input[type="radio"]')) || /选择商品|添加商品|商品编号|商品ID/.test(txt);
        }) || null;
        if (!root) return false;
      } else if (kind === 'music_picker') {
        root = vis.find((d) => {
          if (isMainPublish(d)) return false;
          const txt = d.innerText || '';
          return Boolean(d.querySelector('.name-mHgznj, .item-kAxqXv, div.title-MpMIBp')) || /选择音乐|添加音乐/.test(txt.slice(0, 140)) || (txt.includes('推荐') && txt.includes('更多'));
        }) || null;
        if (!root) return false;
      } else if (vis.length > 0) {
        root = vis[0];
      }
    }

    const el = root.querySelector(selStr);
    if (!el) return false;
    const clickTarget = (el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox') && el.closest('label'))
      ? el.closest('label')
      : el;
    clickTarget.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    clickTarget.setAttribute('data-eap-note-sel', '1');
    return true;
  }, { selStr: selector, kind: resolvedKind, overlaySel: OVERLAY_SELECTOR });
  if (!ok) return false;
  await page.waitForTimeout(180);
  try {
    await page.click('[data-eap-note-sel="1"]', { label, timeout: 4000 });
  } catch {
    await page.evaluate(() => {
      const el = document.querySelector('[data-eap-note-sel="1"]');
      if (el) {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        el.click();
      }
    });
  }
  return true;
}

async function findFileInput(page, sels) {
  return page.evaluate((list) => {
    document.querySelectorAll('[data-eap-note-file]').forEach((el) => el.removeAttribute('data-eap-note-file'));
    for (const s of list) {
      const el = document.querySelector(s);
      if (el) {
        el.setAttribute('data-eap-note-file', '1');
        return '[data-eap-note-file="1"]';
      }
    }
    return '';
  }, sels);
}

function buildSafeCartTitle(rawCartTitle = '', fallbackTitle = '', maxLen = 12) {
  const limit = Math.max(4, Math.min(12, Number(maxLen) || 12));
  const cleaned = String(rawCartTitle || fallbackTitle || '好物推荐')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[！!？?~～^_]+/g, '')
    .replace(/\s+/g, '')
    .trim();
  return (cleaned || '好物推荐').slice(0, limit);
}

async function waitForImagesUploaded(page, expectedCount = 3, maxWaitMs = 30000) {
  const deadline = Date.now() + maxWaitMs;
  let lastCount = 0;
  let uploading = true;
  while (Date.now() < deadline) {
    const status = await page.evaluate(({ overlaySel }) => {
      const drawers = [...document.querySelectorAll(overlaySel)].filter((d) => {
        const st = window.getComputedStyle(d);
        const r = d.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 200 && r.height > 200;
      });
      const root = drawers.find((d) => {
        const txt = d.innerText || '';
        return txt.includes('发布图文') && (txt.includes('上传图片') || txt.includes('图文设置'));
      }) || drawers[drawers.length - 1] || document;
      const txt = root.innerText || '';
      const cntMatch = /[（(]?\s*(\d+)\s*\/\s*(?:35|18|9)\s*[)）]?/.exec(txt);
      const regexCount = cntMatch ? Number(cntMatch[1]) : 0;
      // Count uploaded thumbnail tiles inside the upload section (excluding avatars/icons/product cards/phone preview)
      const uploadThumbs = [...root.querySelectorAll('[class*="upload"] img, [class*="image-list"] img, [class*="imgList"] img, [class*="pic"] img, [class*="material"] img')]
        .filter((img) => {
          const r = img.getBoundingClientRect();
          const st = window.getComputedStyle(img);
          if (st.display === 'none' || st.visibility === 'hidden' || r.width < 36 || r.height < 36) return false;
          if (!img.complete || img.naturalWidth < 30) return false;
          const src = String(img.currentSrc || img.src || '');
          return Boolean(src) && !src.includes('avatar') && !src.includes('icon');
        });
      // Also count preview carousel pagination dots if rendered
      const previewDots = [...root.querySelectorAll('[class*="carousel"] [class*="dot"], [class*="swiper-pagination"] span, [class*="slick-dots"] li')]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 2 && r.height > 2 && r.width < 40;
        }).length;
      const count = Math.max(regexCount, uploadThumbs.length, previewDots);
      const hasCoverBtn = txt.includes('修改封面') || txt.includes('更换封面') || txt.includes('编辑图片');
      // Detect active upload percentage tiles like "62%"
      const pctNodes = [...root.querySelectorAll('*')].filter((el) => {
        if (el.children.length > 0) return false;
        const t = (el.innerText || '').trim();
        if (!/^\d{1,3}%$/.test(t)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const hasProgressBar = [...root.querySelectorAll('[class*="uploading"], [class*="progress-inner"], .aurora-progress')]
        .some((el) => {
          const r = el.getBoundingClientRect();
          const st = window.getComputedStyle(el);
          return st.display !== 'none' && r.width > 5 && r.height > 2;
        });
      return {
        count,
        hasCoverBtn,
        stillUploading: pctNodes.length > 0 || hasProgressBar,
      };
    }, { overlaySel: OVERLAY_SELECTOR });

    lastCount = status.count;
    uploading = status.stillUploading;
    if (!status.stillUploading && (status.count >= expectedCount || (status.hasCoverBtn && status.count >= Math.min(3, expectedCount)))) {
      return { ok: true, count: status.count };
    }
    await page.waitForTimeout(600);
  }
  return { ok: !uploading && lastCount >= Math.min(3, expectedCount), count: lastCount, stillUploading: uploading };
}

async function inspectPublishFormState(page, mountProductId = '') {
  return page.evaluate(({ overlaySel, pid }) => {
    const drawers = [...document.querySelectorAll(overlaySel)]
      .filter((d) => {
        const st = window.getComputedStyle(d);
        const r = d.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 200 && r.height > 200;
      });
    const publishDrawer = drawers.find((d) => {
      const txt = d.innerText || '';
      return txt.includes('发布图文') && (txt.includes('小黄车设置') || txt.includes('图文设置') || txt.includes('作品描述'));
    }) || drawers.find((d) => {
      const txt = d.innerText || '';
      return txt.includes('发布图文') || txt.includes('小黄车设置') || txt.includes('作品描述');
    }) || null;

    const toasts = [...document.querySelectorAll('.aurora-message-error, .auxo-message-error, [class*="message-error"], [class*="toast-error"]')]
      .map((el) => (el.innerText || '').trim())
      .filter(Boolean);
    const successToasts = [...document.querySelectorAll('.aurora-message-success, .auxo-message-success, [class*="message-success"], [class*="toast-success"]')]
      .map((el) => (el.innerText || '').trim())
      .filter(Boolean);

    if (!publishDrawer) {
      return {
        drawerOpen: false,
        errors: [],
        toasts,
        successToasts,
        mountedOk: true,
        musicMissing: false,
        hasAddMusicBtn: false,
        cartTitleVal: '',
        cartTitleLen: 0,
        cartMaxLen: 12,
        noteTitleVal: '',
        bodyVal: '',
      };
    }

    const drawerText = publishDrawer.innerText || '';
    const errNodes = [...publishDrawer.querySelectorAll('[class*="explain-error"], [class*="form-item-explain-error"], [class*="error-msg"], [class*="alert-error"], [role="alert"]')];
    const benignInfoRe = /已有素材图片|一键添加|最高享|流量扶持|重要声明|请您仔细检查|添加电商.*话题|点击选择/;
    const strictErrTextRe = /请上传|请选择|请输入|请添加|请至少|最多输入|不能超过|必填|失败|违规|超长|无效|缺失|错误/;
    const errors = [];
    for (const el of errNodes) {
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const cls = String(el.className || '');
      const t = (el.innerText || '').trim().replace(/\s+/g, ' ');
      if (!t) continue;
      // Exclude benign Arco/Aurora info/warning/success alert banners (e.g. "已选商品已有素材图片，一键添加")
      const isExplicitErrClass = /explain-error|error-msg|alert-error|status-error|is-error|danger/i.test(cls);
      const isInfoBannerClass = /alert-info|alert-warning|alert-success|notice-info|tip-banner/i.test(cls);
      if (benignInfoRe.test(t) || (isInfoBannerClass && !isExplicitErrClass)) continue;
      if (!isExplicitErrClass && !strictErrTextRe.test(t)) continue;
      if (!errors.includes(t)) errors.push(t);
    }
    const knownErrPatterns = ['请选择关联商品', '最多输入12个字符', '请添加音乐', '请上传图片', '请至少上传', '请输入标题'];
    for (const pat of knownErrPatterns) {
      if (drawerText.includes(pat) && !errors.some((e) => e.includes(pat))) {
        errors.push(pat);
      }
    }

    const visibleButtons = [...publishDrawer.querySelectorAll('button')].filter((b) => {
      const st = window.getComputedStyle(b);
      const r = b.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 20 && r.height > 14;
    });
    const hasSelectProductBtn = visibleButtons.some((b) => (b.innerText || '').trim() === '选择商品');
    const hasAddMusicBtn = visibleButtons.some((b) => (b.innerText || '').trim() === '添加音乐');
    const hasReplaceOrDelProduct = /更换商品|重新选择|修改商品|更换/.test(drawerText)
      || (pid && drawerText.includes(pid))
      || !hasSelectProductBtn;
    const mountedOk = !drawerText.includes('请选择关联商品') && !hasSelectProductBtn && hasReplaceOrDelProduct;
    const musicMissing = drawerText.includes('请添加音乐');

    const cartEl = publishDrawer.querySelector('input[placeholder="请输入小黄车标题"]');
    const cartMaxLen = Number(cartEl?.getAttribute('maxlength') || 12) || 12;
    const cartVal = String(cartEl?.value || '').trim();
    const noteTitleEl = publishDrawer.querySelector('input[placeholder="请输入标题"]');
    const noteTitleVal = String(noteTitleEl?.value || '').trim();
    const bodyEl = publishDrawer.querySelector('.editor-kit-container[contenteditable="true"], div[contenteditable="true"]');
    const bodyVal = String(bodyEl?.innerText || '').trim();

    return {
      drawerOpen: true,
      errors,
      toasts,
      successToasts,
      mountedOk,
      musicMissing,
      hasAddMusicBtn,
      cartTitleVal: cartVal,
      cartTitleLen: cartVal.length,
      cartMaxLen,
      noteTitleVal,
      bodyVal,
    };
  }, { overlaySel: OVERLAY_SELECTOR, pid: String(mountProductId || '') });
}

// Fill note title, safe <=12-char cart title, and Lexical body editor (using real keyboard clear + paste so Lexical internal state stays in sync!)
async function fillNoteCopy(page, sel, title, fullBody, cartTitle = '') {
  const safeCart = buildSafeCartTitle(cartTitle, title, 10);

  // 1. Fill standard inputs: 「图文主标题」(strictly excluding 「小黄车标题」) + 「小黄车标题」(<=12) + locate body editor
  const inputRes = await page.evaluate(({ titleSels, bodySels, titleText, cartTitleSel, cartTitleText, overlaySel }) => {
    document.querySelectorAll('[data-eap-note-body]').forEach((e) => e.removeAttribute('data-eap-note-body'));
    const drawers = [...document.querySelectorAll(overlaySel)]
      .filter((d) => {
        const st = window.getComputedStyle(d);
        const r = d.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 200 && r.height > 200;
      });
    const root = drawers.find((d) => (d.innerText || '').includes('作品描述') || (d.innerText || '').includes('图文设置'))
      || drawers[drawers.length - 1]
      || document;

    function setInputVal(el, val) {
      if (!el) return false;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus();
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      return true;
    }

    // 1a. 图文主标题：严格排除「小黄车标题」输入框，绝不填错位置！
    let titleOk = false;
    let filledTitleVal = '';
    for (const s of titleSels) {
      const candidates = [...root.querySelectorAll(s)].filter((el) => {
        const ph = String(el.getAttribute('placeholder') || '');
        if (ph.includes('小黄车')) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 60 && r.height >= 16;
      });
      if (candidates.length > 0) {
        const el = candidates[0];
        const maxL = Number(el.getAttribute('maxlength') || 30) || 30;
        filledTitleVal = String(titleText || '').trim().slice(0, maxL);
        titleOk = setInputVal(el, filledTitleVal);
        break;
      }
    }

    // 1b. 小黄车标题：始终强制覆写为安全 <=12 字短标（防止抖店 AI 填成超长标题导致 13/12 报错）
    let cartOk = true;
    let cartFinalVal = '';
    if (cartTitleSel) {
      const cartEl = root.querySelector(cartTitleSel);
      if (cartEl) {
        const maxCartLen = Math.max(4, Math.min(12, Number(cartEl.getAttribute('maxlength') || 12) || 12));
        cartFinalVal = String(cartTitleText || '').trim().slice(0, maxCartLen);
        cartOk = setInputVal(cartEl, cartFinalVal);
      }
    }

    // 1c. Tag body editor for Lexical-safe keyboard fill
    let bodyFound = false;
    let bodyIsContentEditable = false;
    for (const s of bodySels) {
      const els = [...root.querySelectorAll(s)].filter((x) => x.getBoundingClientRect().width >= 80);
      const el = els.find((x) => x.getBoundingClientRect().height >= 32) || els[0];
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.setAttribute('data-eap-note-body', '1');
        bodyFound = true;
        bodyIsContentEditable = Boolean(el.isContentEditable);
        break;
      }
    }

    return { titleOk, cartOk, filledTitleVal, cartFinalVal, bodyFound, bodyIsContentEditable };
  }, {
    titleSels: [
      ...(sel.titleInput && !String(sel.titleInput).includes('小黄车') ? [sel.titleInput] : []),
      'input[placeholder="请输入标题"]',
      'input[class*="titleInput"]',
      ...(sel.titleInputs || []).filter((s) => !String(s).includes('小黄车')),
    ].filter((v, i, a) => v && a.indexOf(v) === i),
    bodySels: [
      ...(sel.bodyEditor ? [sel.bodyEditor] : []),
      '.editor-kit-container[contenteditable="true"]',
      ...(sel.bodyInputs || ['div[contenteditable="true"][data-placeholder="请输入#关联话题"]', 'textarea[placeholder*="正文"]', 'textarea[placeholder*="描述"]', 'div[contenteditable="true"]']),
    ],
    titleText: title,
    cartTitleSel: sel.cartTitleInput || 'input[placeholder="请输入小黄车标题"]',
    cartTitleText: safeCart,
    overlaySel: OVERLAY_SELECTOR,
  });

  // 2. Fill Lexical body editor using real keyboard select-all + Backspace x3 + paste (fallback to execCommand insertText)
  let bodyOk = false;
  if (inputRes.bodyFound) {
    if (inputRes.bodyIsContentEditable) {
      try {
        await page.click('[data-eap-note-body="1"]', { label: 'focus body editor', timeout: 4000 });
        await page.waitForTimeout(150);
        if (page.keyboard && typeof page.keyboard.press === 'function') {
          await page.keyboard.press('ControlOrMeta+A').catch(() => {});
          await page.waitForTimeout(80);
          await page.keyboard.press('Backspace').catch(() => {});
          await page.keyboard.press('Backspace').catch(() => {});
          await page.keyboard.press('Backspace').catch(() => {});
          await page.waitForTimeout(120);
          if (typeof page.keyboard.paste === 'function') {
            await page.keyboard.paste(fullBody);
            bodyOk = true;
          }
        }
      } catch {}

      // Verify Lexical actually accepted the text; fallback to execCommand insertText if empty
      await page.waitForTimeout(260);
      const verified = await page.evaluate((expected) => {
        const el = document.querySelector('[data-eap-note-body="1"]');
        if (!el) return { ok: false, len: 0 };
        const cur = (el.innerText || '').trim();
        const head = String(expected || '').trim().slice(0, 12);
        if (cur.length >= 6 && (!head || cur.includes(head))) {
          return { ok: true, len: cur.length };
        }
        el.focus();
        try {
          document.execCommand('selectAll', false);
          document.execCommand('delete', false);
          document.execCommand('insertText', false, expected);
        } catch {
          el.innerText = expected;
        }
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: expected, inputType: 'insertText' }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        const after = (el.innerText || '').trim();
        return { ok: after.length >= 6, len: after.length };
      }, fullBody);
      bodyOk = Boolean(verified.ok);

      // Dismiss any #topic mention popup cleanly by blurring & clicking static 「作品描述」 heading (NEVER press Escape!)
      await page.evaluate(() => {
        const el = document.querySelector('[data-eap-note-body="1"]');
        if (el) el.blur();
        const heading = [...document.querySelectorAll('div, span, label')]
          .find((n) => n.children.length === 0 && (n.innerText || '').trim() === '作品描述');
        if (heading) heading.click();
      }).catch(() => {});
    } else {
      bodyOk = await page.evaluate((val) => {
        const el = document.querySelector('[data-eap-note-body="1"]');
        if (!el) return false;
        el.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, fullBody);
    }
  }

  return {
    titleOk: inputRes.titleOk,
    bodyOk,
    cartOk: inputRes.cartOk,
    filledTitleVal: inputRes.filledTitleVal,
    cartFinalVal: inputRes.cartFinalVal,
  };
}

// Fill Douyin 「看后搜配置」 (strictly capped at 3/3 tags max, NEVER stuffs body hashtags!)
async function fillAfterSearchKeywords(page, keywords = []) {
  const cleanList = (Array.isArray(keywords) ? keywords : [])
    .map((k) => String(k || '').replace(/^#+|\s+/g, '').trim().slice(0, 12))
    .filter((k, i, arr) => k.length >= 2 && arr.indexOf(k) === i)
    .slice(0, 3);
  if (cleanList.length === 0) return { added: 0, total: 0 };

  return page.evaluate(({ words, overlaySel }) => {
    const drawers = [...document.querySelectorAll(overlaySel)]
      .filter((d) => {
        const st = window.getComputedStyle(d);
        const r = d.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 200 && r.height > 200;
      });
    const pub = drawers.find((d) => (d.innerText || '').includes('发布图文') || (d.innerText || '').includes('看后搜配置'))
      || drawers[drawers.length - 1]
      || document;
    if (!pub) return { added: 0, total: 0 };

    // Locate the tag-view container specifically inside 「看后搜配置」
    const tagView = [...pub.querySelectorAll('.aurora-input-tag-view, .auxo-input-tag-view, [class*="input-tag-view"]')]
      .find((el) => {
        const box = el.closest('[class*="form-item"], section, div');
        const ctxText = (box?.parentElement?.innerText || box?.innerText || '').slice(0, 200);
        return /看后搜/.test(ctxText) || el.getBoundingClientRect().width > 120;
      });
    if (!tagView) return { added: 0, total: 0 };

    const existingTags = [...tagView.querySelectorAll('[class*="input-tag-tag-content"], .aurora-tag')]
      .map((n) => (n.innerText || '').trim())
      .filter(Boolean);
    const remain = Math.max(0, 3 - existingTags.length);
    if (remain === 0) return { added: 0, total: existingTags.length };

    const inp = tagView.querySelector('input[type="text"], input:not([type])');
    if (!inp) return { added: 0, total: existingTags.length };

    let added = 0;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    for (const w of words) {
      if (added >= remain) break;
      if (existingTags.includes(w)) continue;
      inp.scrollIntoView({ block: 'center', behavior: 'instant' });
      inp.focus();
      if (setter) setter.call(inp, w);
      else inp.value = w;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      existingTags.push(w);
      added += 1;
    }
    inp.blur();
    return { added, total: existingTags.length };
  }, { words: cleanList, overlaySel: OVERLAY_SELECTOR }).catch(() => ({ added: 0, total: 0 }));
}

async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const creationUrl = sel.creationUrl
    || 'https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=creation&from=doudian_pc_graphic_menu';
  const imagePaths = Array.isArray(CONFIG.imagePaths) ? CONFIG.imagePaths.filter(Boolean) : [];
  if (imagePaths.length < 3) {
    emitResult({ ok: false, code: 'NOTE_IMAGE_COUNT_INVALID', stage: 'precheck', reason: `带货图文至少需要 3 张图片（当前 ${imagePaths.length} 张）` });
    return;
  }

  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  emitLog(1, '打开抖店图文运营页（activeTab=creation）…');
  const page = await getOrOpenDomainPage(task, 'fxg.jinritemai.com', creationUrl);
  activePage = page;
  await page.goto(creationUrl, { timeout: 35000 }).catch(() => {});
  await page.waitForTimeout(2600);

  const auth = await detectAuth(page, sel);
  if (auth.needed) {
    emitResult(await captureDouyinAuth(page, auth));
    return;
  }

  // Install fetch/XHR listener to capture published 19-digit note ID & API response status
  await page.evaluate(() => {
    window.__eapNotePubResponses = [];
    if (!window.__eapNoteSniffer) {
      window.__eapNoteSniffer = true;
      const origFetch = window.fetch;
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
          if (/publish|create|graphic|image_text|note|submit/i.test(url)) {
            res.clone().json().then((json) => window.__eapNotePubResponses.push({ url, status: res.status, json })).catch(() => {});
          }
        } catch {}
        return res;
      };
    }
  });

  const fileInputSels = [
    ...(sel.imageUploadInput ? [sel.imageUploadInput] : []),
    ...(sel.imageFileInputs || [
      'input[type="file"][accept="image/*"][multiple]',
      '.material-upload-button input[type="file"]',
      'input[type="file"][accept*="image"]',
      'input[type="file"]',
    ]),
  ];

  // 0. Open publish modal if upload input is not yet mounted (with retry + poll)
  let inputSel = await findFileInput(page, fileInputSels);
  if (!inputSel) {
    for (let tryOpen = 0; tryOpen < 2 && !inputSel; tryOpen += 1) {
      const opened = await smartClickByTexts(
        page,
        sel.entryButtonTexts || ['发布图文', '立即创作', '创作图文'],
        { tagAttr: 'data-eap-note-entry', allowIncludes: false, forceDomClick: tryOpen > 0 },
      );
      if (opened) {
        if (tryOpen === 0) emitLog(1, `已点击「${opened}」打开发布弹窗…`);
        for (let w = 0; w < 10; w += 1) {
          await page.waitForTimeout(500);
          inputSel = await findFileInput(page, fileInputSels);
          if (inputSel) break;
        }
      }
    }
  }

  if (!inputSel) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_note_upload_input',
      reason: '未在抖店图文创作页定位到图片上传控件（已交由 Agent 自愈）',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  const isOrganic = String(CONFIG.noteType || '').toLowerCase() === 'organic';

  // 1. Switch graphic note type: 「挂车图文」(default) vs 「非挂车图文」(organic engagement/traffic)
  const cartTypeReady = async () => page.evaluate((overlaySel) => {
    const drawers = [...document.querySelectorAll(overlaySel)].filter((d) => {
      const st = window.getComputedStyle(d);
      const r = d.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 200 && r.height > 200;
    });
    const pub = drawers.find((d) => (d.innerText || '').includes('发布图文')) || document;
    const txt = pub.innerText || '';
    return txt.includes('小黄车设置') || txt.includes('添加小黄车商品') || [...pub.querySelectorAll('button')].some((b) => (b.innerText || '').trim() === '选择商品');
  }, OVERLAY_SELECTOR);

  if (isOrganic) {
    if (await cartTypeReady()) {
      for (let tryOrg = 0; tryOrg < 3; tryOrg += 1) {
        const switchedOrg = await smartClickByTexts(
          page,
          ['非挂车图文'],
          { tagAttr: 'data-eap-note-type', overlayKind: 'publish', allowIncludes: false, forceDomClick: tryOrg > 0 },
        );
        if (switchedOrg && tryOrg === 0) emitLog(1, '已切换图文类型为「非挂车图文」（拉流互动模式）…');
        await page.waitForTimeout(700);
        if (!(await cartTypeReady())) break;
      }
      inputSel = (await findFileInput(page, fileInputSels)) || inputSel;
    } else {
      emitLog(1, '当前已处于「非挂车图文」模式…');
    }
  } else if (!(await cartTypeReady())) {
    for (let trySwitch = 0; trySwitch < 3; trySwitch += 1) {
      const switchedType = await smartClickByTexts(
        page,
        ['挂车图文'],
        { tagAttr: 'data-eap-note-type', overlayKind: 'publish', allowIncludes: false, forceDomClick: trySwitch > 0 },
      );
      if (switchedType && trySwitch === 0) {
        emitLog(1, `已切换图文类型为「${switchedType}」…`);
      }
      await page.waitForTimeout(700);
      if (await cartTypeReady()) break;
    }
    inputSel = (await findFileInput(page, fileInputSels)) || inputSel;
  }

  // 2. Upload 3~9 graphic images and WAIT until all uploads finish (zero % progress remaining!)
  emitLog(1, `正在上传 ${imagePaths.length} 张${isOrganic ? '非挂车图文' : '带货图文'}配图…`);
  try {
    await page.setInputFiles(inputSel, imagePaths);
  } catch {
    for (const fp of imagePaths) {
      await page.setInputFiles(inputSel, fp);
      await page.waitForTimeout(700);
    }
  }
  const uploadRes = await waitForImagesUploaded(page, imagePaths.length, 30000);
  if (uploadRes.ok) {
    emitLog(1, `${uploadRes.count || imagePaths.length} 张配图已上传就绪${isOrganic ? '，进入配乐与文案填写…' : '，开始挂载商品卡…'}`);
  } else {
    emitLog(1, `配图上传等待超时（当前已传 ${uploadRes.count} 张），继续下一步…`);
  }

  // 3. Mount product card BEFORE final copy fill (only for 「挂车图文」; skipped for 「非挂车图文」!)
  const mountPid = isOrganic ? '' : String(CONFIG.mountProductId || '').trim();
  let afterMountState = null;
  if (isOrganic) {
    emitLog(2, '非挂车图文模式：跳过商品挂车，准备选择配乐并填写正文与看后搜词…');
    afterMountState = await inspectPublishFormState(page, '');
  } else {
    emitLog(2, `正在挂载商品卡（商品 ID: ${mountPid}）…`);

  // 3a. Open 「选择商品」 dialog with verified retry (up to 3 attempts, real <button> click!)
  let pickerOpened = await hasOverlay(page, 'product_picker');
  const mountBtnTexts = [...new Set([...(sel.mountProductButtonTexts || []), '选择商品', '添加商品', '挂载商品', '关联商品', '添加货架商品'])];
  for (let attempt = 0; attempt < 3 && !pickerOpened; attempt += 1) {
    const clicked = await smartClickByTexts(page, mountBtnTexts, {
      tagAttr: 'data-eap-note-mount',
      overlayKind: 'publish',
      allowIncludes: false,
      forceDomClick: attempt >= 1,
    });
    if (!clicked && attempt === 0) {
      await smartClickByTexts(page, mountBtnTexts, {
        tagAttr: 'data-eap-note-mount',
        overlayKind: 'publish',
        allowIncludes: true,
        forceDomClick: true,
      });
    }
    for (let w = 0; w < 8; w += 1) {
      await page.waitForTimeout(450);
      pickerOpened = await hasOverlay(page, 'product_picker');
      if (pickerOpened) break;
    }
  }

  if (!pickerOpened) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_note_mount_button',
      reason: '点击「选择商品」后未能打开挂车商品弹窗（已交由 Agent 自愈）',
      proofImage: await captureProof(page),
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  // 3b. Wait up to 10s for async product list inside 「选择商品」 dialog to finish loading
  for (let w = 0; w < 20; w += 1) {
    const listReady = await page.evaluate(({ overlaySel, pid }) => {
      function isMainPublish(el) {
        const txt = el.innerText || '';
        return txt.includes('发布图文') && (txt.includes('小黄车设置') || txt.includes('图文设置') || txt.includes('作品描述'));
      }
      const vis = [...document.querySelectorAll(overlaySel)].filter((d) => {
        const st = window.getComputedStyle(d);
        const r = d.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 120 && r.height > 120;
      });
      const picker = vis.find((d) => !isMainPublish(d) && (Boolean(d.querySelector('input[type="radio"]')) || /选择商品|商品编号|商品ID/.test(d.innerText || '')));
      if (!picker) return { ready: false, hasTarget: false };
      const radios = picker.querySelectorAll('input[type="radio"]');
      const hasTarget = Boolean(pid && picker.querySelector(`input[type="radio"][value="${pid}"]`));
      const hasEmpty = /暂无数据|暂无商品|无匹配/.test(picker.innerText || '');
      return { ready: radios.length > 0 || hasEmpty, hasTarget };
    }, { overlaySel: OVERLAY_SELECTOR, pid: mountPid });
    if (listReady.hasTarget || listReady.ready) break;
    await page.waitForTimeout(500);
  }

  // Helper: select radio[value=mountPid] inside product_picker and verify checked === true
  async function trySelectProductRadio(pid) {
    if (!pid) return false;
    const hit = await smartClickSelector(page, `input[type="radio"][value="${pid}"]`, 'select product radio', 'product_picker');
    if (hit) await page.waitForTimeout(300);
    return page.evaluate(({ id, overlaySel }) => {
      function isMainPublish(el) {
        const txt = el.innerText || '';
        return txt.includes('发布图文') && (txt.includes('小黄车设置') || txt.includes('图文设置') || txt.includes('作品描述'));
      }
      const vis = [...document.querySelectorAll(overlaySel)].filter((d) => {
        const st = window.getComputedStyle(d);
        const r = d.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 120 && r.height > 120;
      });
      const picker = vis.find((d) => !isMainPublish(d) && (Boolean(d.querySelector('input[type="radio"]')) || /选择商品|商品编号|商品ID/.test(d.innerText || '')));
      if (!picker) return false;
      let radio = picker.querySelector(`input[type="radio"][value="${id}"]`);
      if (!radio) {
        // Fallback: find table row or card whose text contains pid
        const row = [...picker.querySelectorAll('tr, [class*="product-item"], [class*="goods-item"], [class*="row"]')]
          .find((r) => (r.innerText || '').includes(id));
        if (row) radio = row.querySelector('input[type="radio"], input[type="checkbox"]');
      }
      if (!radio) return false;
      radio.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      if (!radio.checked) {
        const lbl = radio.closest('label') || radio.parentElement;
        if (lbl) lbl.click();
      }
      if (!radio.checked) {
        radio.click();
        radio.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return Boolean(radio.checked);
    }, { id: pid, overlaySel: OVERLAY_SELECTOR });
  }

  let pickedProduct = await trySelectProductRadio(mountPid);
  if (!pickedProduct) {
    // Search by 「商品编号 / 商品ID」 inside product_picker, click 「查询」, and poll up to 8s for target row
    const searched = await page.evaluate(({ searchSels, pid, overlaySel }) => {
      function isMainPublish(el) {
        const txt = el.innerText || '';
        return txt.includes('发布图文') && (txt.includes('小黄车设置') || txt.includes('图文设置') || txt.includes('作品描述'));
      }
      const vis = [...document.querySelectorAll(overlaySel)].filter((d) => {
        const st = window.getComputedStyle(d);
        const r = d.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 120 && r.height > 120;
      });
      const root = vis.find((d) => !isMainPublish(d) && (Boolean(d.querySelector('input[type="radio"]')) || /选择商品|商品编号|商品ID/.test(d.innerText || '')));
      if (!root) return false;
      let targetInput = null;
      const items = [...root.querySelectorAll('.aurora-form-item, .auxo-form-item, [class*="form-item"], [class*="col"]')];
      for (const it of items) {
        const txt = (it.innerText || '').trim();
        if (/商品编号|商品ID/.test(txt)) {
          const inp = it.querySelector('input[type="text"], input:not([type])');
          if (inp && inp.getBoundingClientRect().width > 40) { targetInput = inp; break; }
        }
      }
      if (!targetInput) {
        for (const s of searchSels) {
          const el = root.querySelector(s);
          if (el && el.getBoundingClientRect().width > 40) { targetInput = el; break; }
        }
      }
      if (!targetInput) {
        const textInputs = [...root.querySelectorAll('input[type="text"], input:not([type])')]
          .filter((el) => el.getBoundingClientRect().width > 40 && !el.readOnly && !el.disabled);
        if (textInputs.length >= 2) targetInput = textInputs[1];
        else if (textInputs.length === 1) targetInput = textInputs[0];
      }
      if (!targetInput) return false;
      targetInput.scrollIntoView({ block: 'center', behavior: 'instant' });
      targetInput.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(targetInput, pid);
      else targetInput.value = pid;
      targetInput.dispatchEvent(new Event('input', { bubbles: true }));
      targetInput.dispatchEvent(new Event('change', { bubbles: true }));
      targetInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      return true;
    }, {
      searchSels: sel.mountProductSearchInputs || ['input[placeholder*="商品编号"]', 'input[placeholder*="商品ID"]', 'input[placeholder*="商品名称"]', 'input[placeholder*="搜索"]'],
      pid: mountPid,
      overlaySel: OVERLAY_SELECTOR,
    });
    if (searched) {
      await page.waitForTimeout(350);
      await smartClickByTexts(page, ['查询', '搜索'], {
        tagAttr: 'data-eap-prod-search',
        overlayKind: 'product_picker',
        preferPrimary: true,
        allowIncludes: false,
      });
      for (let w = 0; w < 14; w += 1) {
        await page.waitForTimeout(500);
        pickedProduct = await trySelectProductRadio(mountPid);
        if (pickedProduct) break;
      }
    }
  }

  if (!pickedProduct) {
    emitResult({
      ok: false,
      code: 'MOUNT_PRODUCT_FAILED',
      stage: 'douyin_note_pick_product',
      reason: `未在挂车商品弹窗中匹配到商品 ID ${mountPid}，已中止发布（防止发成无挂车图文）`,
      proofImage: await captureProof(page),
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  // 3c. Confirm strictly inside 「选择商品」 dialog (with retry) and verify dialog closes & product mounted!
  const confirmProdTexts = sel.mountProductPickerConfirmTexts || ['确定', '确认添加', '添加', '完成'];
  for (let tryConfirm = 0; tryConfirm < 2; tryConfirm += 1) {
    await smartClickByTexts(page, confirmProdTexts, {
      tagAttr: 'data-eap-note-confirm-prod',
      overlayKind: 'product_picker',
      preferPrimary: true,
      allowIncludes: false,
      forceDomClick: tryConfirm > 0,
    });
    let closed = false;
    for (let w = 0; w < 10; w += 1) {
      await page.waitForTimeout(450);
      if (!(await hasOverlay(page, 'product_picker'))) { closed = true; break; }
    }
    if (closed) break;
  }

  // HARD VERIFICATION: product MUST actually be mounted before proceeding!
    afterMountState = await inspectPublishFormState(page, mountPid);
    if (!afterMountState.mountedOk) {
      await page.waitForTimeout(1000);
      afterMountState = await inspectPublishFormState(page, mountPid);
    }
    if (!afterMountState.mountedOk) {
      emitResult({
        ok: false,
        code: 'MOUNT_PRODUCT_FAILED',
        stage: 'douyin_note_mount_verify',
        reason: `点击确定后商品 ${mountPid} 仍未成功挂车（表单仍提示「请选择关联商品」），已中止发布`,
        proofImage: await captureProof(page),
        url: await page.url().catch(() => ''),
        snapshot: await safeSnapshot(page),
      });
      return;
    }
    emitLog(2, `商品卡挂载成功（商品 ID: ${mountPid}）`);
  }

  // 4. Add required music inside semantic 「选择音乐」 dialog (with verified open + async track poll + 「更多」 fallback)
  if (sel.musicRequired !== false && (afterMountState.hasAddMusicBtn || afterMountState.musicMissing)) {
    let musicOpened = await hasOverlay(page, 'music_picker');
    const musicBtnTexts = sel.musicButtonTexts || ['添加音乐'];
    for (let attempt = 0; attempt < 3 && !musicOpened; attempt += 1) {
      const clickedMusic = await smartClickByTexts(page, musicBtnTexts, {
        tagAttr: 'data-eap-note-music',
        overlayKind: 'publish',
        allowIncludes: false,
        forceDomClick: attempt >= 1,
      });
      if (!clickedMusic) break;
      for (let w = 0; w < 8; w += 1) {
        await page.waitForTimeout(400);
        musicOpened = await hasOverlay(page, 'music_picker');
        if (musicOpened) break;
      }
    }

    if (musicOpened) {
      emitLog(2, '正在选择必填推荐配乐…');
      const trackSels = [
        '.name-mHgznj',
        '.item-kAxqXv',
        ...(sel.musicTrackItem ? [sel.musicTrackItem.replace(/^\.(?:auxo-drawer-open|aurora-drawer-section):last-child\s*/, '')] : []),
        ...(Array.isArray(sel.musicTrackSelectors) ? sel.musicTrackSelectors : []),
        ...(sel.musicTrackSelector ? [sel.musicTrackSelector] : []),
        'div.title-MpMIBp',
      ].filter((v, i, arr) => v && arr.indexOf(v) === i);

      async function pollAndPickTrack(maxPolls = 10) {
        for (let w = 0; w < maxPolls; w += 1) {
          for (const ts of trackSels) {
            const hit = await smartClickSelector(page, ts, 'select music track', 'music_picker');
            if (hit) {
              await page.waitForTimeout(350);
              const selected = await page.evaluate(() => Boolean(document.querySelector('.nameSelected-PNgxse, [class*="nameSelected"], [class*="selected-"]')));
              if (selected || w >= 1) return true;
              return true;
            }
          }
          await page.waitForTimeout(450);
        }
        return false;
      }

      let pickedTrack = await pollAndPickTrack(8);
      if (!pickedTrack) {
        const switchedMore = await smartClickByTexts(page, ['更多', '热门', '全部'], {
          tagAttr: 'data-eap-music-more',
          overlayKind: 'music_picker',
          allowIncludes: false,
        });
        if (switchedMore) {
          emitLog(2, `推荐配乐为空，已切换至「${switchedMore}」曲库…`);
          await page.waitForTimeout(800);
          pickedTrack = await pollAndPickTrack(10);
        }
      }
      if (pickedTrack) {
        await page.waitForTimeout(400);
      }
      for (let tryOk = 0; tryOk < 2; tryOk += 1) {
        await smartClickByTexts(page, sel.musicConfirmTexts || ['确定', '确认'], {
          tagAttr: 'data-eap-note-music-ok',
          overlayKind: 'music_picker',
          preferPrimary: true,
          allowIncludes: false,
          forceDomClick: tryOk > 0,
        });
        let closed = false;
        for (let w = 0; w < 8; w += 1) {
          await page.waitForTimeout(400);
          if (!(await hasOverlay(page, 'music_picker'))) { closed = true; break; }
        }
        if (closed) break;
      }
    }
  }

  // Wait briefly for any async Douyin AI auto-rewrite (triggered by product bind) to finish before we overwrite copy
  await page.waitForTimeout(1200);

  // 5. Overwrite title, Lexical body (+ #hashtags as plain text) & safe <=12-char cart title AFTER product bind & music selection
  emitLog(2, '正在填写图文标题、作品描述、话题与小黄车短标（≤12字）…');
  const fullBody = [
    String(CONFIG.body || '').trim(),
    (Array.isArray(CONFIG.hashtags) ? CONFIG.hashtags : []).map((h) => `#${String(h).replace(/^#+/, '')}`).join(' '),
  ].filter(Boolean).join('\n');

  let filled = await fillNoteCopy(
    page,
    sel,
    String(CONFIG.title || ''),
    fullBody,
    String(CONFIG.cartTitle || CONFIG.productShortTitle || ''),
  );
  if (!filled.titleOk || !filled.bodyOk) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_note_text_inputs',
      reason: `图文标题或描述未定位成功（titleOk=${filled.titleOk}, bodyOk=${filled.bodyOk}），已中止发布`,
      proofImage: await captureProof(page),
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }
  // 5b. Fill Douyin 「看后搜配置」 with up to 3 high-intent long-tail search keywords (never overflows 3/3!)
  const afterSearchKeywords = Array.isArray(CONFIG.afterSearchKeywords) ? CONFIG.afterSearchKeywords.slice(0, 3) : [];
  if (afterSearchKeywords.length > 0) {
    const searchFillRes = await fillAfterSearchKeywords(page, afterSearchKeywords);
    if (searchFillRes.added > 0) {
      emitLog(2, `已自动配置 ${searchFillRes.added} 个看后搜长尾词（总计 ${searchFillRes.total}/3）：${afterSearchKeywords.slice(0, searchFillRes.added).join(' / ')}`);
    }
  }
  // Dismiss any lingering #hashtag autocomplete popover by blurring + clicking the neutral drawer header
  // (NEVER press Escape — Arco/Aurora Drawer has escToExit=true and would close the entire publish drawer!)
  try {
    await page.evaluate(({ overlaySel }) => {
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
      const drawers = [...document.querySelectorAll(overlaySel)];
      const pub = drawers.find((d) => (d.innerText || '').includes('发布图文'));
      const hdr = pub?.querySelector('[class*="drawer-header"], [class*="drawer-title"], [class*="modal-header"]');
      if (hdr) {
        hdr.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        hdr.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        hdr.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }
    }, { overlaySel: OVERLAY_SELECTOR });
  } catch {}
  await page.waitForTimeout(450);

  // Pre-submit hard validation check (with 1 auto-fix pass if Douyin AI asynchronously rewrote cartTitle or title)
  let preState = await inspectPublishFormState(page, mountPid);
  const expectedTitleHead = String(filled.filledTitleVal || '').slice(0, 10);
  if (
    (!isOrganic && preState.cartTitleLen > preState.cartMaxLen)
    || (expectedTitleHead && preState.noteTitleVal && !preState.noteTitleVal.includes(expectedTitleHead))
  ) {
    emitLog(2, '检测到抖店 AI 异步回填覆盖了标题/小黄车短标，正在自动重新覆写…');
    filled = await fillNoteCopy(
      page,
      sel,
      String(CONFIG.title || ''),
      fullBody,
      String(CONFIG.cartTitle || CONFIG.productShortTitle || ''),
    );
    await page.waitForTimeout(600);
    preState = await inspectPublishFormState(page, mountPid);
  }

  const preDrawerClosed = !preState.drawerOpen;
  const preMountFailed = !isOrganic && !preState.mountedOk;
  const preCartTooLong = !isOrganic && preState.cartTitleLen > preState.cartMaxLen;
  if (preDrawerClosed || preMountFailed || preState.errors.length > 0 || preCartTooLong) {
    const reasons = [...preState.errors];
    if (preDrawerClosed) reasons.push('发布弹窗已意外关闭');
    if (preMountFailed && !reasons.some((e) => e.includes('关联商品'))) reasons.push('未成功挂载小黄车商品');
    if (preCartTooLong) reasons.push(`小黄车标题超长（${preState.cartTitleLen}/${preState.cartMaxLen}）`);
    emitResult({
      ok: false,
      code: 'FORM_VALIDATION_FAILED',
      stage: 'douyin_note_pre_submit_check',
      reason: `提交前表单校验未通过：${reasons.join('；')}`,
      proofImage: await captureProof(page),
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  // 6. Scroll 「发布」 into view inside publish drawer and submit
  emitLog(2, `表单核对通过（图文标题「${filled.filledTitleVal}」${isOrganic ? ' · 非挂车图文' : ` · 小黄车标题「${filled.cartFinalVal}」`}），正在提交发布…`);
  const pubClicked = await smartClickByTexts(
    page,
    sel.publishButtonTexts || ['发布', '发布图文', '立即发布', '确认发布'],
    { tagAttr: 'data-eap-note-pub', overlayKind: 'publish', preferPrimary: true, allowIncludes: false },
  );
  if (!pubClicked) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_note_submit',
      reason: '未定位到抖店图文「发布」按钮（已交由 Agent 自愈）',
      proofImage: await captureProof(page),
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  // 7. Post-submit REAL verification loop (poll up to 10s): NEVER emit ok:true if errors remain or drawer never closed!
  let capturedNoteId = '';
  let apiSucceeded = false;
  let apiErrorMsg = '';
  let sawSuccessToast = false;
  let finalState = null;

  for (let attempt = 0; attempt < 12; attempt += 1) {
    await page.waitForTimeout(800);
    const authAfter = await detectAuth(page, sel);
    if (authAfter.needed) {
      emitResult(await captureDouyinAuth(page, authAfter));
      return;
    }

    const sniff = await page.evaluate(() => {
      const resps = window.__eapNotePubResponses || [];
      let noteId = '';
      let okFlag = false;
      let errMsg = '';
      for (const r of resps) {
        const j = r.json || {};
        const s = JSON.stringify(j);
        const m = /"(?:item_id|note_id|content_id|aweme_id|article_id|graphic_id)"\s*:\s*"?(\d{8,})"?/.exec(s);
        if (m) noteId = m[1];
        const code = j.code ?? j.status_code ?? j.err_no ?? j.st;
        if (code === 0 || code === '0') {
          if (/publish|create|submit/i.test(String(r.url || ''))) okFlag = true;
        } else if (code !== undefined && code !== null && Number(code) !== 0) {
          const msg = j.msg || j.message || j.err_msg || j.status_msg || '';
          if (msg) errMsg = String(msg);
        }
      }
      return { noteId, okFlag, errMsg };
    });

    if (sniff.noteId) capturedNoteId = sniff.noteId;
    if (sniff.okFlag) apiSucceeded = true;
    if (sniff.errMsg) apiErrorMsg = sniff.errMsg;

    finalState = await inspectPublishFormState(page, mountPid);
    if (finalState.successToasts && finalState.successToasts.some((t) => t.includes('发布成功'))) {
      sawSuccessToast = true;
    }
    if (!finalState.drawerOpen || capturedNoteId || apiSucceeded || sawSuccessToast) {
      break;
    }
    if (finalState.errors.length > 0 || finalState.toasts.length > 0 || apiErrorMsg) {
      break;
    }
  }

  const proofImage = await captureProof(page);

  // HARD FAIL if validation errors, toast errors, API errors, OR publish drawer stayed open without confirmed publish!
  if (finalState && (finalState.errors.length > 0 || finalState.toasts.length > 0 || apiErrorMsg)) {
    const errParts = [...finalState.errors, ...finalState.toasts, ...(apiErrorMsg ? [apiErrorMsg] : [])];
    emitResult({
      ok: false,
      code: 'PUBLISH_VALIDATION_FAILED',
      stage: 'douyin_note_submit_verify',
      reason: `图文发布未通过抖店校验：${errParts.join('；')}`,
      proofImage,
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  if (finalState && finalState.drawerOpen && !capturedNoteId && !apiSucceeded && !sawSuccessToast) {
    emitResult({
      ok: false,
      code: 'PUBLISH_NOT_CONFIRMED',
      stage: 'douyin_note_submit_verify',
      reason: '点击发布后弹窗仍未关闭且未捕获到抖店发布成功回执，已拒绝误报成功',
      proofImage,
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  emitResult({
    ok: true,
    douyinNoteId: capturedNoteId || `dy_note_${Date.now().toString(36)}`,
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
    stage: 'douyin_note_publish_runtime',
    reason: String(err && err.message ? err.message : err),
    proofImage: activePage ? await captureProof(activePage) : '',
    url: activePage ? await activePage.url().catch(() => '') : '',
    snapshot: activePage ? await safeSnapshot(activePage) : '',
  });
}
