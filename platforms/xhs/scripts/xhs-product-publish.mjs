// Deterministic Ego (Lite) Script-First product listing publisher for Xiaohongshu Ark (千帆).
// Entry URL: https://ark.xiaohongshu.com/app-item/good/create
// Calibrated live against Ark 2-step AI product creation wizard (2026-12):
//   Step 1: Click 「上传图片」 -> 「选择图片」 modal -> 「上传本地图片」 -> 「本地上传」 (input.d-upload__input)
//           -> confirm 「本地上传」 -> confirm 「选择图片」 -> ensure modal closed
//           -> real keyboard type 「商品标题」 (triggers Vue validation + AI category detection)
//           -> wait for 「为您智能推荐类目中」 to finish -> click 「信息已确认，下一步」
//   Step 2: Upload main product video (input[type="file"][accept*=".mp4"]), click 「从商品主图填入」 if present,
//           locate SKU header/body tables (规格图 / 售价 / 库存), upload SKU spec image(s),
//           real keyboard type EVERY SKU row's price & stock (including the last SKU), and click 「提交商品」.

const ARK_CREATE_URL = (CONFIG && CONFIG.createUrl) || 'https://ark.xiaohongshu.com/app-item/good/create';

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function safeClick(page, selector) {
  try {
    await page.click(selector, { timeout: 2200 });
    return true;
  } catch (err) {
    // 若被页面浮动 <img> / 提示条遮挡拦截指针事件，直接 DOM scrollIntoView + focus + click 绕过遮挡
    const ok = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
      try { el.focus(); } catch {}
      try { el.click(); } catch {}
      return true;
    }, selector);
    if (!ok) throw err;
    return true;
  }
}

async function safeFill(page, selector, val) {
  try {
    await page.fill(selector, String(val));
  } catch {
    await page.evaluate(({ sel, v }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      el.focus();
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, v);
      else el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, { sel: selector, v: String(val) });
  }
}

async function typeIntoTaggedInput(page, selector, text) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.scrollIntoView({ block: 'center' });
  }, selector);
  await sleep(150);
  await safeClick(page, selector);
  await page.keyboard.press('Meta+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(String(text), { delay: 10 });
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.blur();
  }, selector);
}

// Reusable uploader for Xiaohongshu Ark's 2-layer image-space picker:
//   Trigger click -> 「选择图片」 modal -> 「上传本地图片」 -> 「本地上传」 modal (input.d-upload__input)
//   -> confirm 「本地上传」 -> ensure newly uploaded images selected -> confirm 「选择图片」 -> ensure closed
async function uploadViaArkImagePicker(page, openPickerFn, filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return false;

  const tagDirectImageInput = async () => page.evaluate(() => {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    inputs.forEach((el) => el.removeAttribute('data-eap-xhs-upload'));
    const imgIn = inputs.find((el) => {
      const acc = String(el.getAttribute('accept') || '').toLowerCase();
      return !(/video|mp4|mov|webm/.test(acc) && !/image|jpg|png|webp/.test(acc));
    }) || inputs[0];
    if (!imgIn) return { found: false };
    imgIn.setAttribute('data-eap-xhs-upload', '1');
    return { found: true, multiple: Boolean(imgIn.multiple) };
  });

  if (typeof openPickerFn === 'function') {
    await openPickerFn();
    await sleep(1600);
  }

  // Click 「上传本地图片」 inside 「选择图片」 modal to open 「本地上传」 modal
  const clickedLocalBtn = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const localBtn = btns.find((b) => /上传本地图片|本地上传/.test(String(b.textContent || '').trim()) && b.offsetParent !== null && !b.disabled);
    if (localBtn) {
      localBtn.click();
      return true;
    }
    return false;
  });
  if (clickedLocalBtn) {
    await sleep(1400);
  }

  const tagged = await tagDirectImageInput();
  if (!tagged || !tagged.found) return false;

  const sel = 'input[data-eap-xhs-upload="1"]';
  let uploaded = false;
  try {
    await page.setInputFiles(sel, filePaths);
    uploaded = true;
  } catch {
    let cnt = 0;
    for (const fp of filePaths) {
      try {
        await page.setInputFiles(sel, [fp]);
        cnt += 1;
        await sleep(500);
      } catch {}
    }
    uploaded = cnt > 0;
  }
  if (!uploaded) return false;

  // Wait for upload progress to finish in 「本地上传」 modal
  for (let w = 0; w < 20; w += 1) {
    await sleep(1000);
    const done = await page.evaluate(() => {
      const txt = String(document.body?.innerText || '');
      const busy = /上传中|正在上传/.test(txt);
      const okBtns = Array.from(document.querySelectorAll('button')).filter((b) => /^(确认|确定)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null);
      const lastOk = okBtns[okBtns.length - 1];
      return !busy && (!lastOk || !lastOk.disabled);
    });
    if (done) break;
  }

  // Step A: Click topmost visible 「确认」 button (for 「本地上传」)
  await page.evaluate(() => {
    const okBtns = Array.from(document.querySelectorAll('button')).filter((b) => /^(确认|确定|完成|使用)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null && !b.disabled);
    const topOk = okBtns[okBtns.length - 1];
    if (topOk) topOk.click();
  });
  await sleep(1400);

  // Step B: If 「选择图片」 picker still has a visible 「确认」/「取消」 button, select top N newly uploaded cards if needed & confirm
  const pickerStillOpen = await page.evaluate(() => {
    const cancelBtn = Array.from(document.querySelectorAll('button')).find((b) => String(b.textContent || '').trim() === '取消' && b.offsetParent !== null);
    return Boolean(cancelBtn);
  });

  if (pickerStillOpen) {
    await page.evaluate((needCount) => {
      const okBtns = Array.from(document.querySelectorAll('button')).filter((b) => /^(确认|确定|使用)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null);
      const topOk = okBtns[okBtns.length - 1];
      const txt = String(document.body?.innerText || '');
      if (/已选择\s*0\s*\//.test(txt)) {
        const imgs = Array.from(document.querySelectorAll('img')).filter((im) => im.offsetParent !== null && im.naturalWidth > 30 && im.closest('[class*="material"], [class*="image"], [class*="card"], [class*="modal"], [class*="dialog"]'));
        for (let i = 0; i < Math.min(needCount, imgs.length); i += 1) {
          imgs[i].click();
        }
      }
      if (topOk && !topOk.disabled) topOk.click();
    }, filePaths.length);
    await sleep(1000);

    // Ensure no lingering modal backdrop intercepts pointer events
    await page.evaluate(() => {
      const cancelBtns = Array.from(document.querySelectorAll('button')).filter((b) => String(b.textContent || '').trim() === '取消' && b.offsetParent !== null);
      cancelBtns.forEach((b) => b.click());
    });
    await sleep(500);
  }

  return true;
}

async function main() {
  const spaceName = (CONFIG && CONFIG.taskSpaceName) || 'ecom-autopilot';
  const rawTitle = String((CONFIG && CONFIG.arkTitle) || (CONFIG && CONFIG.title) || '').trim();
  // 千帆商品标题上限 60 字符（中文按 2 单位、ASCII 按 1 单位计），自动按单位截断防止超限拦截
  const title = (() => {
    let units = 0;
    let out = '';
    for (const ch of Array.from(rawTitle)) {
      const w = ch.charCodeAt(0) > 127 ? 2 : 1;
      if (units + w > 60) break;
      out += ch;
      units += w;
    }
    return out.trim();
  })();
  const minPrice = Math.max(0.01, Number((CONFIG && CONFIG.minPrice) || 0));
  const price = Math.max(minPrice || 1, Number((CONFIG && CONFIG.price) || minPrice || 19.9));
  const stock = Math.max(1, Number((CONFIG && CONFIG.stock) || 100));
  const mainImagePaths = Array.isArray(CONFIG && CONFIG.mainImagePaths) ? CONFIG.mainImagePaths.filter(Boolean) : [];
  const mainVideoPath = String((CONFIG && CONFIG.mainVideoPath) || '').trim();
  const specItems = Array.isArray(CONFIG && CONFIG.specItems) ? CONFIG.specItems.filter(Boolean) : [];
  const styles = Array.isArray(CONFIG && CONFIG.styles)
    ? [...new Set(CONFIG.styles.map((s) => String(s || '').trim()).filter(Boolean))]
    : [];

  if (!title || mainImagePaths.length === 0) {
    emitResult({
      ok: false,
      code: 'MISSING_FIELDS',
      stage: 'xhs_product_preflight',
      reason: '缺少商品标题或主图，无法上架小红书店铺',
    });
    return;
  }

  const task = await acquireTaskSpace(spaceName);
  emitLog(1, '正在打开小红书千帆发布商品页…');
  const page = await getOrOpenDomainPage(task, 'ark.xiaohongshu.com', ARK_CREATE_URL);
  await page.goto(ARK_CREATE_URL, { timeout: 35000 });
  await sleep(2500);

  // 1. Login check
  const loginCheck = await page.evaluate(() => {
    const u = String(location.href || '');
    const txt = String(document.body?.innerText || '').slice(0, 1500);
    const isLogin = u.includes('/login')
      || (/千帆商家登录|扫码登录|短信登录|手机号登录/.test(txt) && !/商品图片|上传图片|切换普通发品|商品标题|基础信息/.test(txt));
    return { url: u, isLogin };
  });

  if (loginCheck && loginCheck.isLogin) {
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
      stage: 'xhs_ark_product_login',
      url: loginCheck.url || ARK_CREATE_URL,
      authUrl: ARK_CREATE_URL,
      authImage,
      qrDetected: true,
      reason: '小红书千帆未登录或登录已失效，请在 Ego (Lite) 扫码登录后继续上架商品',
    });
    return;
  }

  // 2. Step 1a: Upload main product images via Ark 2-layer image picker
  emitLog(1, `正在上传 ${Math.min(5, mainImagePaths.length)} 张商品主图…`);
  const uploaded = await uploadViaArkImagePicker(
    page,
    async () => {
      await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('button, [role="button"], div, span'));
        const btn = els.find((el) => String(el.textContent || '').trim() === '上传图片' && el.offsetParent !== null);
        if (btn) btn.click();
      });
    },
    mainImagePaths.slice(0, 5),
  );

  // 3. Step 1b: Type title with REAL keyboard events so Ark Vue form validates & triggers AI category detection!
  await sleep(1200);
  emitLog(1, '正在第一步填写商品标题并等待智能识别类目…');
  const taggedTitle = await page.evaluate(() => {
    document.querySelectorAll('[data-eap-xhs-step1-title]').forEach((e) => e.removeAttribute('data-eap-xhs-step1-title'));
    let inp = document.querySelector('input[placeholder*="商品标题"]');
    if (!inp || inp.offsetParent === null) {
      const labels = Array.from(document.querySelectorAll('div, span, label')).filter((el) => String(el.textContent || '').trim() === '商品标题' && el.offsetParent !== null);
      for (const lb of labels) {
        let p = lb.parentElement;
        for (let d = 0; d < 5 && p; d += 1) {
          const cand = Array.from(p.querySelectorAll('input, textarea')).find((el) => el.offsetParent !== null && !el.disabled && !/全流程介绍|填写指南|关键词|搜索/.test(String(el.placeholder || '')));
          if (cand) { inp = cand; break; }
          p = p.parentElement;
        }
        if (inp) break;
      }
    }
    if (!inp) return false;
    inp.setAttribute('data-eap-xhs-step1-title', '1');
    return true;
  });

  if (taggedTitle) {
    try {
      await typeIntoTaggedInput(page, '[data-eap-xhs-step1-title="1"]', title);
    } catch {
      // Fallback: dismiss any lingering modal and retry once
      await page.evaluate(() => {
        Array.from(document.querySelectorAll('button')).filter((b) => String(b.textContent || '').trim() === '取消' && b.offsetParent !== null).forEach((b) => b.click());
      });
      await sleep(500);
      await typeIntoTaggedInput(page, '[data-eap-xhs-step1-title="1"]', title);
    }
    await page.evaluate(() => {
      const lb = Array.from(document.querySelectorAll('div, span')).find((el) => String(el.textContent || '').trim() === '商品类目' && el.offsetParent !== null);
      if (lb) lb.click();
    });

    // 等待智能识别类目完成（排除「抱歉未成功生成类目」「请选择商品类目」等假命中）
    let catReady = false;
    for (let cw = 0; cw < 14; cw += 1) {
      await sleep(1000);
      const catState = await page.evaluate(() => {
        const txt = String(document.body?.innerText || '');
        const pending = /为您智能推荐类目中|上传图片并完成标题后为您智能识别类目|正在识别类目|类目识别中|请输入商品标题/.test(txt);
        const failed = /抱歉未成功生成类目|请选择商品类目|暂无已选类目/.test(txt);
        const selectedEl = document.querySelector('.selected-categories .categories');
        const selectedTxt = String(selectedEl?.textContent || '').trim();
        const hasRealCat = (selectedTxt && selectedTxt.includes('>') && !failed) || (/已选类目/.test(txt) && !failed);
        return { pending, failed, ready: !pending && !failed && hasRealCat };
      });
      if (catState.ready) {
        catReady = true;
        break;
      }
      // 千帆已明确提示未成功生成类目时立即跳出等待，走 0-Token 自动选类目兜底
      if (!catState.pending && catState.failed) break;
    }

    // 0-Token 自动选类目兜底：智能识别未命中时优先点「最近选择：」匹配类目，其次关键词搜索选中
    if (!catReady) {
      const catHints = (() => {
        const t = String(title || '');
        if (/手机壳|保护套|保护壳|防摔壳|透明壳|硅胶壳/.test(t)) return ['手机保护套/壳', '手机保护套', '手机壳'];
        if (/钢化膜|贴膜|水凝膜|防窥膜/.test(t)) return ['手机贴膜', '钢化膜'];
        if (/耳机壳|耳机套|airpods/i.test(t)) return ['耳机保护套', '耳机套'];
        if (/支架|桌面架/.test(t)) return ['手机支架', '支架'];
        if (/数据线|充电线|快充线/.test(t)) return ['数据线', '充电线'];
        if (/充电宝|移动电源/.test(t)) return ['移动电源', '充电宝'];
        const cn = t.replace(/[A-Za-z0-9\s/]+/g, '');
        return [cn.slice(-6) || t.slice(0, 6)];
      })();

      emitLog(1, `千帆智能识别类目未命中，正在自动匹配类目（${catHints[0]}）…`);
      const recentPicked = await page.evaluate((hints) => {
        const anchor = Array.from(document.querySelectorAll('div, span, p')).find((el) => /最近选择/.test(String(el.textContent || '').trim()) && el.offsetParent !== null);
        const scope = (anchor && anchor.parentElement) || document.body;
        const nodes = Array.from(scope.querySelectorAll('span, div, a, button, li')).filter((el) => {
          if (el.offsetParent === null) return false;
          const txt = String(el.innerText || '').trim();
          return txt.length > 0 && txt.length <= 40;
        });
        for (const h of hints) {
          const hit = nodes.find((el) => {
            const txt = String(el.innerText || '').trim();
            return txt === h || txt.includes(h);
          });
          if (hit) {
            hit.scrollIntoView({ block: 'center' });
            hit.click();
            return String(hit.innerText || '').trim();
          }
        }
        return '';
      }, catHints);

      if (recentPicked) {
        emitLog(1, `已从「最近选择」自动选中类目：${recentPicked}`);
        await sleep(900);
      } else {
        const hasSearchBox = await page.evaluate(() => {
          document.querySelectorAll('[data-eap-xhs-cat-search]').forEach((e) => e.removeAttribute('data-eap-xhs-cat-search'));
          const inp = document.querySelector('input[placeholder*="请输入商品名称关键词搜索"], input[placeholder*="关键词搜索"]');
          if (!inp || inp.offsetParent === null) return false;
          inp.scrollIntoView({ block: 'center' });
          inp.setAttribute('data-eap-xhs-cat-search', '1');
          return true;
        });
        if (hasSearchBox) {
          await safeClick(page, '[data-eap-xhs-cat-search="1"]');
          await safeFill(page, '[data-eap-xhs-cat-search="1"]', catHints[1] || catHints[0]);
          await sleep(1600);
          const searchPicked = await page.evaluate((hints) => {
            const items = Array.from(document.querySelectorAll('li, [role="option"], [class*="option"], [class*="item"], div, span')).filter((el) => {
              if (el.offsetParent === null) return false;
              const txt = String(el.innerText || '').trim();
              return txt.length > 0 && txt.length <= 80 && !/请输入商品名称关键词搜索/.test(txt);
            });
            for (const h of hints) {
              const hit = items.find((el) => String(el.innerText || '').includes(h));
              if (hit) {
                hit.click();
                return String(hit.innerText || '').trim();
              }
            }
            return '';
          }, catHints);
          if (searchPicked) {
            emitLog(1, `已通过类目搜索自动选中：${searchPicked}`);
            await sleep(900);
          }
        }
      }
    }
  }

  // 4. Step 1c: Click 「信息已确认，下一步」 and wait for TRUE Step 2 form (「提交商品」 visible!)
  const nextClicked = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const nextBtn = btns.find((b) => /信息已确认，下一步/.test(String(b.textContent || '').trim()) && b.offsetParent !== null && !b.disabled);
    if (!nextBtn) return false;
    nextBtn.scrollIntoView({ block: 'center' });
    nextBtn.click();
    return true;
  });

  let step2Ready = false;
  if (nextClicked) {
    emitLog(2, '已点击「信息已确认，下一步」，等待完整商品表单加载…');
    for (let w = 0; w < 25; w += 1) {
      await sleep(1000);
      step2Ready = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
        const stillHasNext = btns.some((b) => /信息已确认，下一步/.test(String(b.textContent || '').trim()) && b.offsetParent !== null);
        if (stillHasNext) return false;
        const hasSubmit = btns.some((b) => /^(提交商品|发布商品|提交并上架|上架)$/.test(String(b.textContent || '').trim()) && b.offsetParent !== null);
        return hasSubmit;
      });
      if (step2Ready) break;
    }
  }

  if (nextClicked && !step2Ready) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_product_step1_next',
      url: await page.url().catch(() => ARK_CREATE_URL),
      snapshot: snap,
      reason: '第一步点击「信息已确认，下一步」后未进入完整商品表单（请检查标题长度、主图或智能识别类目状态）',
    });
    return;
  }

  // 5. Step 2a: Upload main product video via direct input[type="file"][accept*=".mp4"]
  let videoUploaded = false;
  if (mainVideoPath) {
    emitLog(2, '检测到商品主图视频，正在上传至小红书千帆主图视频槽位…');
    const taggedVid = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
      inputs.forEach((el) => el.removeAttribute('data-eap-xhs-prod-video'));
      const vidIn = inputs.find((el) => {
        const acc = String(el.getAttribute('accept') || '').toLowerCase();
        if (/video|mp4|mov|webm/.test(acc) && !/image|jpg|png/.test(acc)) return true;
        return /上传视频|主图视频/.test(String(el.parentElement?.innerText || ''));
      });
      if (!vidIn) return false;
      vidIn.setAttribute('data-eap-xhs-prod-video', '1');
      if (vidIn.parentElement) vidIn.parentElement.scrollIntoView({ block: 'center' });
      return true;
    });

    if (taggedVid) {
      try {
        await page.setInputFiles('input[data-eap-xhs-prod-video="1"]', [mainVideoPath]);
        videoUploaded = true;
        emitLog(2, '主图视频已提交上传，等待转码完成…');
        for (let vw = 0; vw < 18; vw += 1) {
          await sleep(1000);
          const vidBusy = await page.evaluate(() => /视频上传中|转码中|正在上传/.test(String(document.body?.innerText || '').slice(0, 3500)));
          if (!vidBusy) break;
        }
      } catch (err) {
        emitLog(2, `主图视频上传跳过：${String(err && err.message || err).slice(0, 80)}`);
      }
    }
  }

  // 6. Step 2b: Auto-fill detail images from main images if 「从商品主图填入」 is available
  await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('button, a, span, div'));
    const fillDetailBtn = els.find((el) => String(el.textContent || '').trim() === '从商品主图填入' && el.offsetParent !== null);
    // Do not delete an existing detail gallery when there is no add-image button.
    const detailArea = Array.from(document.querySelectorAll('.FormItemLine')).find(el => el.innerText.includes('详情页图片') && el.innerText.includes('从商品主图填入'));
    if (fillDetailBtn && detailArea && !detailArea.innerText.includes('上传图片')) fillDetailBtn.click();
  });
  await sleep(600);

  // 6.2 Step 2b-attr: 同步填写商品属性「风格」（实机校准：定位 [data-create-field="风格"] → 点击 .d-select-wrapper 展开下拉
  // → 优先点选 .custom-option，下拉无该项则填入弹窗底部 input[placeholder*="自定义"] 回车添加）
  if (styles.length > 0) {
    emitLog(2, `正在同步填写商品属性「风格」：${styles.join('、')}…`);
    const styleLocated = await page.evaluate((desiredStyles) => {
      document.querySelectorAll('[data-eap-xhs-style-box], [data-eap-xhs-style-trigger]').forEach((el) => {
        el.removeAttribute('data-eap-xhs-style-box');
        el.removeAttribute('data-eap-xhs-style-trigger');
      });
      let box = document.querySelector('[data-create-field="风格"]');
      if (!box || box.offsetParent === null) {
        const labelCandidates = Array.from(document.querySelectorAll('.form-item-line-label, label, span, div')).filter((n) => (
          n.offsetParent !== null && n.children.length <= 2 && /^风格\s*\*?$/.test(String(n.innerText || n.textContent || '').trim())
        ));
        for (const lb of labelCandidates) {
          const line = lb.closest('.FormItemLine') || lb.parentElement?.parentElement?.parentElement;
          if (line && line.querySelector('.d-select-wrapper, .d-select')) {
            box = line;
            break;
          }
        }
      }
      if (!box) return { found: false };
      box.scrollIntoView({ block: 'center' });
      box.setAttribute('data-eap-xhs-style-box', '1');
      // 清除千帆 AI 自动预填的无关风格标签（保留已在 desiredStyles 中的标签）
      const tagEls = Array.from(box.querySelectorAll('.d-tag, .d-select-tag'));
      for (const tg of tagEls) {
        const txt = String(tg.innerText || '').trim();
        if (!txt || desiredStyles.includes(txt)) continue;
        const closeBtn = tg.querySelector('.d-tag-close, [class*="close"], svg, i, button');
        if (closeBtn) closeBtn.click();
      }
      const trigger = box.querySelector('.d-select-wrapper, .d-select');
      if (trigger) trigger.setAttribute('data-eap-xhs-style-trigger', '1');
      return { found: Boolean(trigger) };
    }, styles);

    if (styleLocated && styleLocated.found) {
      await sleep(250);
      await safeClick(page, '[data-eap-xhs-style-trigger="1"]');
      await sleep(500);
      for (const stVal of styles) {
        const alreadyHas = await page.evaluate((v) => {
          const box = document.querySelector('[data-eap-xhs-style-box="1"]');
          if (!box) return false;
          return Array.from(box.querySelectorAll('.d-tag, .d-select-tag, .d-select-tags span')).some((tg) => String(tg.innerText || '').trim() === v);
        }, stVal);
        if (alreadyHas) continue;
        // 确保下拉面板处于展开状态
        const popState = await page.evaluate((v) => {
          document.querySelectorAll('[data-eap-xhs-style-custom-inp]').forEach((el) => el.removeAttribute('data-eap-xhs-style-custom-inp'));
          const findPop = () => Array.from(document.querySelectorAll('.d-popover.d-dropdown, .d-dropdown')).find(
            (el) => el.offsetParent !== null && el.querySelector('.custom-option, input[placeholder*="自定义"]'),
          );
          let pop = findPop();
          if (!pop) {
            const trg = document.querySelector('[data-eap-xhs-style-trigger="1"]');
            if (trg) trg.click();
            return { needReopen: true };
          }
          const opts = Array.from(pop.querySelectorAll('.custom-option')).filter((el) => el.offsetParent !== null);
          const exact = opts.find((el) => String(el.innerText || '').trim() === v);
          if (exact) {
            exact.click();
            return { picked: true };
          }
          const customInp = pop.querySelector('input[placeholder*="自定义"]');
          if (customInp) {
            customInp.setAttribute('data-eap-xhs-style-custom-inp', '1');
            return { needCustomInput: true };
          }
          return { picked: false };
        }, stVal);

        if (popState && popState.needReopen) {
          await sleep(450);
          const retryState = await page.evaluate((v) => {
            const pop = Array.from(document.querySelectorAll('.d-popover.d-dropdown, .d-dropdown')).find(
              (el) => el.offsetParent !== null && el.querySelector('.custom-option, input[placeholder*="自定义"]'),
            );
            if (!pop) return {};
            const exact = Array.from(pop.querySelectorAll('.custom-option')).find((el) => el.offsetParent !== null && String(el.innerText || '').trim() === v);
            if (exact) { exact.click(); return { picked: true }; }
            const customInp = pop.querySelector('input[placeholder*="自定义"]');
            if (customInp) { customInp.setAttribute('data-eap-xhs-style-custom-inp', '1'); return { needCustomInput: true }; }
            return {};
          }, stVal);
          if (retryState && retryState.needCustomInput) {
            await safeClick(page, '[data-eap-xhs-style-custom-inp="1"]');
            await safeFill(page, '[data-eap-xhs-style-custom-inp="1"]', stVal);
            await sleep(200);
            await page.keyboard.press('Enter');
            await sleep(400);
          } else {
            await sleep(300);
          }
        } else if (popState && popState.needCustomInput) {
          await safeClick(page, '[data-eap-xhs-style-custom-inp="1"]');
          await safeFill(page, '[data-eap-xhs-style-custom-inp="1"]', stVal);
          await sleep(200);
          await page.keyboard.press('Enter');
          await sleep(400);
        } else {
          await sleep(300);
        }
      }
      // 点击标签标题收起下拉面板，防止遮挡下方多规格区域
      await page.evaluate(() => {
        const lb = document.querySelector('[data-eap-xhs-style-box="1"] .form-item-line-label')
          || document.querySelector('[data-create-field="风格"] .form-item-line-label');
        if (lb) lb.click();
      });
      await sleep(350);
    }
  }

  // 6.5 Step 2c-pre: Configure multi-SKU spec dimensions (颜色分类 × 手机型号) when profile has multiple specs or explicit color/model
  const uniqueColors = [];
  const uniqueModels = [];
  for (const sp of specItems) {
    const c = String(sp && sp.color || '').trim();
    const m = String(sp && sp.model || '').trim();
    if (c && c !== '默认规格' && !uniqueColors.includes(c)) uniqueColors.push(c);
    if (m && !uniqueModels.includes(m)) uniqueModels.push(m);
  }
  const shouldConfigureMultiSku = uniqueModels.length > 0 || uniqueColors.length > 1 || (uniqueColors.length === 1 && specItems.length >= 1);
  if (shouldConfigureMultiSku) {
    emitLog(2, `正在配置商品多规格：${uniqueColors.length || 0} 个颜色分类 × ${uniqueModels.length || 0} 个手机型号…`);

    // 先滚动到「价格及库存 / 商品规格」区域，避免懒加载或视口外导致多规格复选框未渲染
    await page.evaluate(() => {
      const headers = Array.from(document.querySelectorAll('h2, h3, h4, .d-text, [class*="title"], [class*="label"], div, span'));
      const sec = headers.find((el) => /^(?:商品规格|销售规格|价格及库存|规格信息)$/.test(String(el.innerText || '').trim()) && el.offsetParent !== null);
      if (sec) sec.scrollIntoView({ block: 'center' });
    });
    await sleep(600);

    const enableSpecCheckboxes = async () => page.evaluate(({ wantColor, wantModel }) => {
      const out = { colorLabel: '', modelLabel: '' };
      const cbs = Array.from(document.querySelectorAll('input[type="checkbox"]'));
      const pickAndClick = (candidates) => {
        for (const target of candidates) {
          const hit = cbs.find((cb) => {
            const box = cb.closest('label, .d-checkbox, [class*="checkbox"], div, span') || cb.parentElement;
            const txt = String((box && (box.innerText || box.textContent)) || '').trim();
            return box && txt === target && box.offsetParent !== null;
          });
          if (hit) {
            const box = hit.closest('label, .d-checkbox, [class*="checkbox"], div, span') || hit;
            box.scrollIntoView({ block: 'center' });
            if (!hit.checked) box.click();
            return target;
          }
        }
        return '';
      };
      if (wantColor) out.colorLabel = pickAndClick(['颜色分类', '颜色', '款式']);
      if (wantModel) out.modelLabel = pickAndClick(['手机型号', '适用手机型号', '型号', '尺码', '规格']);
      return out;
    }, { wantColor: uniqueColors.length > 0, wantModel: uniqueModels.length > 0 });

    let enabledTypes = await enableSpecCheckboxes();
    await sleep(1000);
    if ((uniqueColors.length > 0 && !enabledTypes.colorLabel) || (uniqueModels.length > 0 && !enabledTypes.modelLabel)) {
      await sleep(800);
      const retryTypes = await enableSpecCheckboxes();
      enabledTypes = {
        colorLabel: enabledTypes.colorLabel || retryTypes.colorLabel,
        modelLabel: enabledTypes.modelLabel || retryTypes.modelLabel,
      };
      await sleep(800);
    }

    // 每次动态重新定位指定规格块内空的规格值输入框（Vue 添加规格值后会重渲染 DOM）
    const addArkSpecValue = async (sectionName, otherName, val) => {
      const valStr = String(val || '').trim();
      if (!valStr) return false;
      const tagged = await page.evaluate(({ sec, other, targetVal }) => {
        document.querySelectorAll('[data-eap-active-spec]').forEach((el) => el.removeAttribute('data-eap-active-spec'));
        const inputs = Array.from(document.querySelectorAll(
          'input[placeholder*="规格值"], input[placeholder*="自定义"], input[placeholder*="选择或输入"]',
        )).filter((el) => el.offsetParent !== null);
        const matches = inputs.filter((inp) => {
          let p = inp.parentElement;
          for (let i = 0; i < 12 && p; i += 1) {
            const t = String(p.innerText || '');
            if (t.includes(sec) && (!other || !t.includes(other))) return true;
            p = p.parentElement;
          }
          return false;
        });
        // 已存在同值则跳过重复添加
        if (matches.some((inp) => String(inp.value || '').trim() === targetVal)) return 'already';
        const target = matches.find((inp) => !String(inp.value || '').trim()) || matches[matches.length - 1];
        if (!target) return false;
        target.scrollIntoView({ block: 'center' });
        target.setAttribute('data-eap-active-spec', '1');
        return 'ok';
      }, { sec: sectionName, other: otherName, targetVal: valStr });
      if (tagged === 'already') return true;
      if (!tagged) return false;
      await sleep(150);
      await safeClick(page, '[data-eap-active-spec="1"]');
      await sleep(200);
      await safeFill(page, '[data-eap-active-spec="1"]', valStr);
      await sleep(320);
      await page.keyboard.press('Enter');
      await sleep(450);
      // 若下拉弹出「添加自定义/候选选项」未被 Enter 选中，兜底点一下匹配选项
      await page.evaluate((targetVal) => {
        const opts = Array.from(document.querySelectorAll('.d-option, .custom-option, [role="option"], .d-select-option, [class*="dropdown"] li'));
        const exact = opts.find((el) => el.offsetParent !== null && String(el.innerText || '').trim() === targetVal);
        if (exact) exact.click();
      }, valStr).catch(() => {});
      await sleep(300);
      return true;
    };

    const fillAllSpecValues = async () => {
      if (enabledTypes.colorLabel) {
        for (const colorVal of uniqueColors) {
          await addArkSpecValue(enabledTypes.colorLabel, enabledTypes.modelLabel, colorVal);
        }
      }
      if (enabledTypes.modelLabel) {
        for (const modelVal of uniqueModels) {
          await addArkSpecValue(enabledTypes.modelLabel, enabledTypes.colorLabel, modelVal);
        }
      }
      await sleep(1000);
    };

    await fillAllSpecValues();
  }

  // 7. Step 2c: Locate Ark SKU table (header table + body table, rowspan-aware) and fill EVERY SKU row's spec image, price & stock!
  const skuTableMeta = await page.evaluate(() => {
    document.querySelectorAll('[data-eap-sku-price], [data-eap-sku-stock], [data-eap-sku-code], [data-eap-sku-img]').forEach((el) => {
      el.removeAttribute('data-eap-sku-price');
      el.removeAttribute('data-eap-sku-stock');
      el.removeAttribute('data-eap-sku-code');
      el.removeAttribute('data-eap-sku-img');
    });
    const tables = Array.from(document.querySelectorAll('table'));
    let hdrIdx = -1;
    let ths = [];
    for (let i = 0; i < tables.length; i += 1) {
      const curThs = Array.from(tables[i].querySelectorAll('thead th, tr:first-child th')).map((th) => String(th.innerText || '').trim().replace(/\s+/g, ' '));
      if (curThs.some((h) => /售价/.test(h)) && curThs.some((h) => /库存/.test(h))) {
        hdrIdx = i;
        ths = curThs;
        break;
      }
    }
    if (hdrIdx < 0) return { found: false, rows: 0, rowMeta: [], imgMeta: [] };
    const totalCols = ths.length;
    const colorCol = ths.findIndex((h) => /颜色/.test(h));
    const modelCol = ths.findIndex((h) => /型号/.test(h));
    const specImgCol = ths.findIndex((h) => /规格图/.test(h));
    const priceCol = ths.findIndex((h) => /售价/.test(h));
    const stockCol = ths.findIndex((h) => /库存/.test(h));
    const skuCodeCol = ths.findIndex((h) => /商家编码/.test(h));

    // Body rows may be in the same table OR the immediately following table (Ant/Delight split header+body table)
    let bodyRows = Array.from(tables[hdrIdx].querySelectorAll('tbody tr'));
    if (bodyRows.length === 0 && tables[hdrIdx + 1]) {
      bodyRows = Array.from(tables[hdrIdx + 1].querySelectorAll('tbody tr'));
    }

    const cleanCellText = (raw) => String(raw || '')
      .replace(/不启用|启用|删除|主图/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    let priceTagged = 0;
    let stockTagged = 0;
    let codeTagged = 0;
    let imgTagged = 0;
    let currentColor = '';
    const rowMeta = [];
    const imgMeta = [];

    bodyRows.forEach((tr, ri) => {
      const tds = Array.from(tr.querySelectorAll('td'));
      // 千帆多规格表格中首列（如颜色分类）会合并 rowspan，后续行 tds 数量少于 ths.length，需按列偏移对齐
      const colOffset = Math.max(0, totalCols - tds.length);
      const cellAt = (colIdx) => {
        if (colIdx < 0) return null;
        const actual = colIdx - colOffset;
        if (actual < 0 || actual >= tds.length) return null;
        return tds[actual];
      };

      const colorTd = cellAt(colorCol);
      if (colorTd) {
        const cTxt = cleanCellText(colorTd.innerText);
        if (cTxt) currentColor = cTxt;
        // 多规格时「颜色分类」单元格内自带规格图上传入口（按颜色合并，每个颜色传 1 次即可覆盖该颜色全部型号）
        const cUpload = colorTd.querySelector('.upload-trigger, .upload-anchor, .d-upload, [class*="upload"], button, svg');
        if (cUpload) {
          cUpload.setAttribute('data-eap-sku-img', String(imgTagged));
          imgMeta.push({ imgIndex: imgTagged, color: currentColor });
          imgTagged += 1;
        }
      } else if (specImgCol >= 0) {
        const imgTd = cellAt(specImgCol);
        if (imgTd) {
          const trigger = imgTd.querySelector('.upload-trigger, .upload-anchor, .d-upload, [class*="upload"], button, svg') || imgTd;
          if (trigger) {
            trigger.setAttribute('data-eap-sku-img', String(imgTagged));
            imgMeta.push({ imgIndex: imgTagged, color: currentColor });
            imgTagged += 1;
          }
        }
      }

      const modelTd = cellAt(modelCol);
      const rowModel = modelTd ? cleanCellText(modelTd.innerText) : '';
      rowMeta.push({ rowIndex: ri, color: currentColor, model: rowModel });

      const priceTd = cellAt(priceCol);
      if (priceTd) {
        const pInp = priceTd.querySelector('input');
        if (pInp) {
          pInp.setAttribute('data-eap-sku-price', String(ri));
          priceTagged += 1;
        }
      }
      const stockTd = cellAt(stockCol);
      if (stockTd) {
        const sInp = stockTd.querySelector('input');
        if (sInp) {
          sInp.setAttribute('data-eap-sku-stock', String(ri));
          stockTagged += 1;
        }
      }
      const codeTd = cellAt(skuCodeCol);
      if (codeTd) {
        const kInp = codeTd.querySelector('input');
        if (kInp) {
          kInp.setAttribute('data-eap-sku-code', String(ri));
          codeTagged += 1;
        }
      }
    });
    return { found: true, rows: bodyRows.length, priceTagged, stockTagged, codeTagged, imgTagged, rowMeta, imgMeta };
  });

  // 多规格硬核验门禁：档案有多个 SKU（如 1 颜色 × 4 型号 = 4 行）但千帆实际仅展开 1 行时，严禁静默按单规格提交上架
  const expectedSkuRows = Math.max(1, uniqueColors.length) * Math.max(1, uniqueModels.length);
  if (expectedSkuRows > 1 && skuTableMeta.rows < expectedSkuRows) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SKU_MISMATCH',
      stage: 'xhs_ark_sku_verify',
      platform: 'xhs',
      url: await page.url().catch(() => ARK_CREATE_URL),
      snapshot: snap,
      expectedSkuRows,
      actualSkuRows: skuTableMeta.rows,
      reason: `商品档案配置了 ${expectedSkuRows} 个 SKU（${uniqueColors.length || 1} 颜色 × ${uniqueModels.length || 1} 型号），但千帆规格表仅展开 ${skuTableMeta.rows} 行，已中止提交避免上架成单规格商品`,
    });
    return;
  }

  // Upload SKU spec image(s) for each tagged color/SKU upload slot if specItems has imagePath
  let specImagesUploaded = 0;
  const specImgPaths = specItems.map((s) => s && s.imagePath).filter(Boolean);
  if (skuTableMeta && skuTableMeta.found && skuTableMeta.imgTagged > 0 && specImgPaths.length > 0) {
    emitLog(2, `正在为 ${skuTableMeta.imgTagged} 个规格槽位上传规格图…`);
    for (let ii = 0; ii < skuTableMeta.imgTagged; ii += 1) {
      const slotColor = String(skuTableMeta.imgMeta?.[ii]?.color || '').trim();
      const matchedSpec = (slotColor && specItems.find((s) => String(s.color || '').trim() === slotColor && s.imagePath))
        || specItems[ii]
        || null;
      const imgPath = (matchedSpec && matchedSpec.imagePath) || specImgPaths[0];
      if (!imgPath) continue;
      const ok = await uploadViaArkImagePicker(
        page,
        async () => {
          await page.evaluate((idx) => {
            const el = document.querySelector(`[data-eap-sku-img="${idx}"]`);
            if (el) el.scrollIntoView({ block: 'center' });
          }, ii);
          await sleep(200);
          await safeClick(page, `[data-eap-sku-img="${ii}"]`);
        },
        [imgPath],
      );
      if (ok) specImagesUploaded += 1;
    }
    if (specImagesUploaded > 0) emitLog(2, `已上传 ${specImagesUploaded} 张 SKU 规格图`);
  }

  // Fill EVERY SKU row's price (enforcing minPrice floor), stock & optional skuCode with real keyboard input
  emitLog(2, `已展开 ${skuTableMeta?.rows || 1} 行 SKU，正在逐行填写售价与库存…`);
  let filledPrices = 0;
  let filledStocks = 0;
  if (skuTableMeta && skuTableMeta.found) {
    const matchSpecForRow = (ri) => {
      const meta = skuTableMeta.rowMeta?.[ri] || {};
      const c = String(meta.color || '').trim();
      const m = String(meta.model || '').trim();
      if (c && m) {
        const exact = specItems.find((s) => String(s.color || '').trim() === c && String(s.model || '').trim() === m);
        if (exact) return exact;
      }
      if (m) {
        const byModel = specItems.find((s) => String(s.model || '').trim() === m);
        if (byModel) return byModel;
      }
      if (c) {
        const byColor = specItems.find((s) => String(s.color || '').trim() === c);
        if (byColor) return byColor;
      }
      return specItems[ri] || null;
    };

    for (let ri = 0; ri < skuTableMeta.rows; ri += 1) {
      const sp = matchSpecForRow(ri);
      const rawRowPrice = Number(sp?.price ?? price);
      const safeRowPrice = Math.max(minPrice || 1, rawRowPrice);
      const safeRowStock = Math.max(1, Number(sp?.stock ?? stock));
      try {
        await typeIntoTaggedInput(page, `[data-eap-sku-price="${ri}"]`, String(safeRowPrice));
        filledPrices += 1;
      } catch {}
      try {
        await typeIntoTaggedInput(page, `[data-eap-sku-stock="${ri}"]`, String(safeRowStock));
        filledStocks += 1;
      } catch {}
      const skuCode = String(sp?.skuCode || '').trim();
      if (skuCode && skuTableMeta.codeTagged > 0) {
        try {
          await typeIntoTaggedInput(page, `[data-eap-sku-code="${ri}"]`, skuCode);
        } catch {}
      }
    }

    // 逐行读回校验：确保每一行售价均 >= minPrice 且库存 > 0
    const postFillCheck = await page.evaluate(({ rows, floor }) => {
      const bad = [];
      for (let ri = 0; ri < rows; ri += 1) {
        const pv = Number(document.querySelector(`[data-eap-sku-price="${ri}"]`)?.value || 0);
        const sv = Number(document.querySelector(`[data-eap-sku-stock="${ri}"]`)?.value || 0);
        if (!(pv >= floor && pv > 0 && sv > 0)) bad.push({ ri, pv, sv });
      }
      return bad;
    }, { rows: skuTableMeta.rows, floor: minPrice });
    if (postFillCheck.length > 0) {
      emitResult({
        ok: false,
        code: 'PUBLISH_NOT_CONFIRMED',
        stage: 'xhs_ark_sku_verification',
        reason: `SKU 售价/库存读回校验未通过（${postFillCheck.length} 行异常），已拒绝提交`,
      });
      return;
    }
  }

  if (!uploaded && !step2Ready) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_product_form',
      url: await page.url().catch(() => ARK_CREATE_URL),
      snapshot: snap,
      reason: '未能定位到小红书千帆商品表单（第一步上传图片未触发或类目未识别）',
    });
    return;
  }

  // 8. Install fetch/XHR publish-response sniffer before submit (capture real created product ID)
  await page.evaluate(() => {
    if (window.__eapXhsProdPubHooked) return;
    window.__eapXhsProdPubHooked = true;
    window.__eapXhsProdPub = { ids: [], toasts: [], reqs: [] };
    const pickId = (j) => {
      if (!j || typeof j !== 'object') return '';
      const cands = [
        j.product_id, j.productId, j.goods_id, j.goodsId, j.item_id, j.itemId, j.spu_id, j.spuId,
        j.data && (j.data.product_id || j.data.productId || j.data.goods_id || j.data.goodsId || j.data.item_id || j.data.itemId || j.data.spu_id),
        j.data && j.data.data && (j.data.data.product_id || j.data.data.productId || j.data.data.goods_id || j.data.data.goodsId || j.data.data.item_id || j.data.data.itemId || j.data.data.spu_id),
      ];
      for (const c of cands) {
        const s = String(c || '').trim();
        if (s.length >= 8 && /^[a-zA-Z0-9_-]+$/.test(s)) return s;
      }
      return '';
    };
    const of = window.fetch;
    window.fetch = async function patchedFetch(...args) {
      const res = await of.apply(this, args);
      try {
        const arg = args[0];
        const url = String((arg && arg.url) || arg || '');
        if (/product|goods|item|create|publish|submit/i.test(url) && !/list|search|query|render|meta|config/i.test(url)) {
          const clone = res.clone();
          const j = await clone.json().catch(() => null);
          const pid = pickId(j);
          window.__eapXhsProdPub.reqs.push({ url: url.slice(0, 120), status: res.status, productId: pid, code: j && j.code });
          if (pid) window.__eapXhsProdPub.ids.push(pid);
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
          if (/product|goods|item|create|publish|submit/i.test(url) && !/list|search|query|render|meta|config/i.test(url)) {
            let j = null;
            try { j = JSON.parse(this.responseText || 'null'); } catch {}
            const pid = pickId(j);
            window.__eapXhsProdPub.reqs.push({ url: url.slice(0, 120), status: this.status, productId: pid, code: j && j.code });
            if (pid) window.__eapXhsProdPub.ids.push(pid);
          }
        } catch {}
      });
      return oSend.apply(this, args);
    };
    try {
      const mo = new MutationObserver(() => {
        for (const el of Array.from(document.querySelectorAll('[class*="message"], [class*="toast"], [role="alert"]'))) {
          const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
          if (t && t.length <= 60 && /商品发布成功|发布成功|提交成功|发布失败|提交失败|请/.test(t) && !window.__eapXhsProdPub.toasts.includes(t)) {
            window.__eapXhsProdPub.toasts.push(t);
          }
        }
      });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch {}
  }).catch(() => {});

  // 8.9 提交前确认「开售时间/上架设置」优先勾选「立刻开售 / 立即上架」（若存在且未选中）
  await page.evaluate(() => {
    const labels = Array.from(document.querySelectorAll('label, .d-radio, [role="radio"]'));
    const immediate = labels.find((el) => /^(?:立刻开售|立即上架|审核通过后立即上架)$/.test(String(el.innerText || '').trim()) && el.offsetParent !== null);
    if (immediate) {
      const inp = immediate.querySelector('input[type="radio"]');
      if (!inp || !inp.checked) immediate.click();
    }
  }).catch(() => {});
  await sleep(250);

  // 9. Submit product listing
  emitLog(3, '正在提交上架小红书店铺商品…');
  const submitRes = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const btn = btns.find((b) => {
      const txt = String(b.textContent || '').trim();
      return /^(提交商品|发布商品|提交并上架|上架|提交)$/.test(txt) && b.offsetParent !== null && !b.disabled;
    });
    if (!btn) return { clicked: false };
    btn.scrollIntoView({ block: 'center' });
    btn.click();
    return { clicked: true };
  });

  if (!submitRes || !submitRes.clicked) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_product_submit',
      url: await page.url().catch(() => ARK_CREATE_URL),
      snapshot: snap,
      reason: '未找到可点击的「提交商品」按钮，请检查类目或必填属性',
    });
    return;
  }

  // 10. REAL post-submit verification: must observe success receipt AND capture a real product ID
  let successReceipt = '';
  let productId = '';
  let errText = '';
  let finalUrl = '';
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await sleep(1000);
    const st = await page.evaluate(() => {
      const url = String(location.href || '');
      const txt = String(document.body?.innerText || '');
      const sn = window.__eapXhsProdPub || { ids: [], toasts: [] };
      // 仅扫描真实红字表单校验错误节点与错误 Toast，绝不把页面静态提示文案（「请填写...」）误判为提交失败
      const errNodes = Array.from(document.querySelectorAll(
        '.d-form-item-explain-error, .d-form-error, [class*="error-msg"], [class*="error-text"], .d-message-error, [role="alert"]:not([class*="info"])',
      )).filter((el) => el.offsetParent !== null);
      const nodeErr = errNodes
        .map((el) => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim())
        .find((t) => t.length >= 2 && t.length <= 80 && /(?:失败|不能为空|必填|请填写|请选择|请输入|重名|超过|不合法|格式)/.test(t)) || '';
      const errToast = (sn.toasts || []).find((t) => /提交失败|发布失败|不能为空|请填写|请选择|重名/.test(t));
      const okToast = (sn.toasts || []).find((t) => /商品发布成功|发布成功|提交成功|已进入审核|已保存|已提交/.test(t));
      const successUrl = /\/good\/success(?:[/?#]|$)|\/app-item\/list\//i.test(url);
      const successText = /商品发布成功|商品创建成功|发布成功|提交成功|已进入审核|继续发布商品/.test(txt);
      const urlId = (url.match(/[?&](?:product_id|productId|goods_id|item_id|id)=([0-9a-f]{24}|\d{10,24})/i)
        || url.match(/\/([0-9a-f]{24})(?:$|[/?#])/i)
        || url.match(/(\d{12,24})/)
        || [])[1] || '';
      const bodyId = (txt.match(/商品\s*(?:ID|编号)[：:\s]*([0-9a-f]{24}|\d{10,24})/i) || [])[1] || '';
      const apiId = (sn.ids || [])[0] || '';
      return {
        url,
        errText: errToast || nodeErr,
        successUrl,
        successText,
        okToast: okToast || '',
        id: apiId || urlId || bodyId || '',
      };
    });
    finalUrl = st.url || finalUrl;
    if (st.id && !productId) productId = st.id;
    if (!successReceipt && (st.successUrl || st.successText || st.okToast)) {
      successReceipt = st.okToast || (st.successUrl ? 'success_url' : 'success_text');
    }
    if (st.errText && !errText && !successReceipt && !productId) errText = st.errText;
    if ((errText && !successReceipt && !productId) || (successReceipt && productId)) break;
  }

  let proofImage = '';
  try {
    if (CONFIG && CONFIG.proofScreenshotPath) {
      await page.screenshot({ path: CONFIG.proofScreenshotPath });
      proofImage = CONFIG.proofScreenshotFilename || '';
    }
  } catch {}

  if (errText && !successReceipt && !productId) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'xhs_ark_product_submit_validation',
      url: finalUrl || ARK_CREATE_URL,
      snapshot: snap,
      proofImage,
      reason: `提交商品触发千帆表单校验：${errText}`,
    });
    return;
  }

  // 无论成功提示是否一闪而过、也无论商品落在「售卖中 / 审核中 / 已下架」，只要未拿到真实 ID 就先按标题反查千帆列表
  if (!productId) {
    const matchTargetTitle = String(arkTitle || title || '').trim();
    const lookupViaApi = async () => page.evaluate(async (rawTitle) => {
      const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
      const target = norm(rawTitle);
      const key8 = target.slice(0, 8);
      const key6 = target.slice(0, 6);
      const hexRe = /^([0-9a-f]{24}|\d{10,24})$/i;
      const filters = [
        { is_channel: false },
        { card_type: 1, is_channel: false },
        { card_type: 4, is_channel: false },
        { card_type: 3, is_channel: false },
        { card_type: 5, is_channel: false },
        { card_type: 2, is_channel: false },
        { card_type: 6, is_channel: false },
        { card_type: 7, is_channel: false },
      ];
      for (const sf of filters) {
        try {
          const resp = await fetch('/api/edith/product/search_item_v2', {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              page_no: 1,
              page_size: 20,
              search_order: { sort_field: 'create_time', order: 'desc' },
              search_filter: sf,
            }),
          });
          if (!resp.ok) continue;
          const j = await resp.json().catch(() => null);
          const items = (j && j.data && Array.isArray(j.data.items)) ? j.data.items : [];
          for (const it of items) {
            const id = String(it.item_id || it.itemId || it.spu_id || it.spuId || '').trim();
            if (!hexRe.test(id)) continue;
            const name = norm(it.item_name || it.itemName || it.name || '');
            if (!name) continue;
            if (name === target || (key8 && name.includes(key8)) || (key6 && target.includes(name.slice(0, 8)))) {
              return id;
            }
          }
        } catch {}
      }
      return '';
    }, matchTargetTitle).catch(() => '');

    for (let attempt = 0; attempt < 3 && !productId; attempt += 1) {
      if (attempt > 0) await sleep(2500);
      productId = await lookupViaApi();
    }

    if (!productId) {
      try {
        await page.goto('https://ark.xiaohongshu.com/app-item/list/shelf', { timeout: 35000 });
        await sleep(2500);
        // 在商品列表页依次切「审核中 / 已下架 / 全部」Tab，拦截页面发出的列表响应并结合 DOM 反查
        await page.evaluate(() => {
          if (window.__eapAuditSniffed) return;
          window.__eapAuditSniffed = true;
          window.__eapAuditItems = [];
          const pushBody = (txt) => {
            try {
              const j = JSON.parse(String(txt || ''));
              const items = j && j.data && Array.isArray(j.data.items) ? j.data.items : [];
              for (const it of items) window.__eapAuditItems.push(it);
            } catch {}
          };
          const origF = window.fetch;
          window.fetch = async function (...args) {
            const res = await origF.apply(this, args);
            try {
              const u = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
              if (/search_item|item_list|goods_list|product/i.test(u)) res.clone().text().then(pushBody).catch(() => {});
            } catch {}
            return res;
          };
          const origO = XMLHttpRequest.prototype.open;
          const origS = XMLHttpRequest.prototype.send;
          XMLHttpRequest.prototype.open = function (m, u) { this.__eapU = String(u || ''); return origO.apply(this, arguments); };
          XMLHttpRequest.prototype.send = function () {
            const self = this;
            this.addEventListener('load', function () {
              if (/search_item|item_list|goods_list|product/i.test(self.__eapU || '')) pushBody(self.responseText);
            });
            return origS.apply(this, arguments);
          };
        });
        for (const tabLabel of ['审核中', '已下架', '全部']) {
          await page.evaluate((lbl) => {
            const els = Array.from(document.querySelectorAll('[role="tab"], .d-tab-item, .d-tabs-header-item, button, span, div'));
            const re = new RegExp(`^${lbl}(?:\\s*\\(\\d+\\)|\\s*\\d+)?$`);
            const hitTab = els.find((el) => re.test(String(el.innerText || el.textContent || '').trim()) && el.offsetParent !== null);
            if (hitTab) hitTab.click();
          }, tabLabel);
          await sleep(2500);
          productId = await page.evaluate((rawTitle) => {
            const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
            const target = norm(rawTitle);
            const key8 = target.slice(0, 8);
            const hexRe = /\b([0-9a-f]{24})\b/i;
            for (const it of (window.__eapAuditItems || [])) {
              const id = String(it.item_id || it.itemId || it.spu_id || it.spuId || '').trim();
              const name = norm(it.item_name || it.itemName || it.name || '');
              if (id && name && (name === target || (key8 && name.includes(key8)))) return id;
            }
            const rows = Array.from(document.querySelectorAll('tr, li, [class*="row"], [class*="item"], [class*="card"], a'));
            for (const el of rows) {
              const txt = norm(el.innerText || el.textContent || '');
              if (!key8 || !txt.includes(key8)) continue;
              const attr = [el.getAttribute('href'), el.getAttribute('data-id'), el.getAttribute('data-row-key'), el.getAttribute('data-key')].filter(Boolean).join(' ');
              const rawTxt = String(el.innerText || el.textContent || '');
              const m = attr.match(hexRe) || rawTxt.match(hexRe);
              if (m) return m[1];
              const link = el.querySelector && el.querySelector('a[href*="id="], a[href*="/good/"]');
              if (link) {
                const hm = String(link.getAttribute('href') || '').match(hexRe);
                if (hm) return hm[1];
              }
            }
            return '';
          }, matchTargetTitle);
          if (productId) break;
        }
      } catch {}
    }
    if (productId && !successReceipt) {
      successReceipt = 'list_lookup_verified';
    }
  }

  if (!successReceipt && !productId) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'PUBLISH_NOT_CONFIRMED',
      stage: 'xhs_ark_product_verify',
      platform: 'xhs',
      url: finalUrl || ARK_CREATE_URL,
      snapshot: snap,
      proofImage,
      reason: '点击提交后未检测到千帆上架成功回执，且列表反查未命中该商品，已拒绝误报上架成功',
    });
    return;
  }

  if (!productId) {
    const snap = await safeSnapshot(page);
    emitResult({
      ok: false,
      code: 'PUBLISH_UNVERIFIED',
      stage: 'xhs_ark_product_verify',
      platform: 'xhs',
      url: await page.url().catch(() => finalUrl || ARK_CREATE_URL),
      snapshot: snap,
      proofImage,
      reason: '已检测到发布成功回执，但未捕获到真实小红书商品 ID（URL/接口/审核中列表均未命中），已拒绝占位 ID 兜底',
    });
    return;
  }

  emitResult({
    ok: true,
    stage: 'xhs_ark_product_published',
    platform: 'xhs',
    url: finalUrl || (await page.url().catch(() => ARK_CREATE_URL)),
    xhsProductId: productId,
    proofImage,
    videoUploaded,
    specImagesUploaded,
    fillRes: { filledPrices, filledStocks, rows: skuTableMeta?.rows || 0 },
    message: '小红书店铺商品已提交上架',
  });
}

main().catch((err) => {
  emitResult({
    ok: false,
    code: 'RUNTIME_ERROR',
    stage: 'xhs_ark_product_publish',
    reason: String(err && err.message || err),
  });
});
