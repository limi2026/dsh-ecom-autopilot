// Deterministic ego-browser nodejs script: Douyin Graphic-Note maintenance cleanup (hide/delete zero-exposure notes).
// Entry: https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=management&from=doudian_pc_graphic_menu
// Pre-validated by local 0-Token hard lock (orders === 0 && exposure === 0).

async function detectAuth(page, sel) {
  const url = await page.url().catch(() => '');
  if ((sel.loginUrlPatterns || ['login', 'passport', 'verify', 'captcha', 'sso']).some((k) => url.toLowerCase().includes(k))) {
    return { needed: true, reason: '抖店后台登录已失效，已暂停图文维护清理', url };
  }
  const hasLogin = await page.evaluate((texts) => {
    const body = (document.body?.innerText || '').slice(0, 1500);
    return texts.some((k) => body.includes(k));
  }, sel.loginTexts || ['扫码登录', '滑块验证', '安全验证']);
  if (hasLogin) return { needed: true, reason: '抖店触发登录或安全验证，已暂停图文维护清理', url };
  return { needed: false, url };
}

async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const managementUrl = sel.managementUrl
    || 'https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=management&from=doudian_pc_graphic_menu';
  const targetKey = String(CONFIG.douyinNoteId || CONFIG.title || '').trim();

  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  emitLog(1, `打开抖店图文管理页（activeTab=management）定位作品「${targetKey}」…`);
  const page = await getOrOpenDomainPage(task, 'fxg.jinritemai.com', managementUrl);
  await page.goto(managementUrl, { timeout: 35000 }).catch(() => {});
  await page.waitForTimeout(2600);

  const auth = await detectAuth(page, sel);
  if (auth.needed) {
    let authImage = '';
    if (CONFIG.authScreenshotPath) {
      try { await page.screenshot({ path: CONFIG.authScreenshotPath }); authImage = CONFIG.authScreenshotFilename || ''; } catch {}
    }
    emitResult({
      ok: false,
      code: 'WAITING_AUTH',
      stage: 'douyin_note_cleanup_auth',
      qrDetected: Boolean(authImage),
      authImage,
      authUrl: await page.url().catch(() => auth.url || 'https://fxg.jinritemai.com/login/common'),
      reason: `${auth.reason}，完成后请点击「我已登录，继续执行」`,
    });
    return;
  }

  // Locate matching row & cleanup button (prefer hide/private/delist/delete in order)
  const foundAction = await page.evaluate(({ noteId, title, actions }) => {
    document.querySelectorAll('[data-eap-note-clean]').forEach((e) => e.removeAttribute('data-eap-note-clean'));
    const rows = [...document.querySelectorAll('tr, [class*="row"], [class*="item"], [class*="card"]')];
    const row = rows.find((r) => {
      const t = (r.innerText || '');
      return (noteId && t.includes(noteId)) || (title && t.includes(title.slice(0, 12)));
    });
    if (!row) return '';
    const btns = [...row.querySelectorAll('button, a, span, [role="button"]')];
    for (const act of actions) {
      const b = btns.find((el) => {
        const txt = (el.innerText || '').trim();
        return txt === act || (txt.length <= 10 && txt.includes(act));
      });
      if (b) {
        b.setAttribute('data-eap-note-clean', '1');
        return (b.innerText || '').trim();
      }
    }
    return '';
  }, {
    noteId: String(CONFIG.douyinNoteId || ''),
    title: String(CONFIG.title || ''),
    actions: sel.cleanupActionTexts || ['仅自己可见', '设为私密', '隐藏', '下架', '取消挂车', '删除'],
  });

  if (!foundAction) {
    emitResult({
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'douyin_note_cleanup_locate',
      reason: `未在抖店图文管理页找到目标作品「${targetKey}」的隐藏/删除操作按钮（已交由 Agent 自愈）`,
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    });
    return;
  }

  emitLog(2, `正在执行图文清理动作「${foundAction}」…`);
  await page.click('[data-eap-note-clean="1"]', { label: foundAction });
  await page.waitForTimeout(1000);

  // Confirm modal if popped up
  const confirmed = await page.evaluate((confirmTexts) => {
    document.querySelectorAll('[data-eap-note-confirm]').forEach((e) => e.removeAttribute('data-eap-note-confirm'));
    const modals = [...document.querySelectorAll('[role="dialog"], [class*="modal"], [class*="confirm"]')];
    const scope = modals.find((m) => m.getBoundingClientRect().width > 120) || document;
    const btns = [...scope.querySelectorAll('button, [role="button"]')];
    for (const key of confirmTexts) {
      const b = btns.find((el) => (el.innerText || '').trim() === key);
      if (b) {
        b.setAttribute('data-eap-note-confirm', '1');
        return key;
      }
    }
    return '';
  }, sel.confirmButtonTexts || ['确认删除', '确认隐藏', '确认', '确定']);

  if (confirmed) {
    await page.click('[data-eap-note-confirm="1"]', { label: confirmed }).catch(() => {});
    await page.waitForTimeout(1800);
  }

  let proofImage = '';
  if (CONFIG.proofScreenshotPath) {
    try { await page.screenshot({ path: CONFIG.proofScreenshotPath }); proofImage = CONFIG.proofScreenshotFilename || ''; } catch {}
  }

  emitResult({
    ok: true,
    statusText: `已${foundAction}`,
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
    stage: 'douyin_note_cleanup_runtime',
    reason: String(err && err.message ? err.message : err),
    url: '',
    snapshot: '',
  });
}
