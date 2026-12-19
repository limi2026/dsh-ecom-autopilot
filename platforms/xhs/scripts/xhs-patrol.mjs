// Deterministic Ego (Lite) Script-First Xiaohongshu viral Live Photo patrol script.
// Searches category keywords on xiaohongshu.com, filters high-interaction notes (preferring Live Photo),
// deduplicates against existing cases, and returns structured candidate cases for 1-minute human review.
// Never uses Network.getCookies; strictly uses same-origin page DOM/fetch inside Ego Lite.

async function main() {
  const spaceName = (CONFIG && CONFIG.taskSpaceName) || 'ecom-autopilot';
  const keyword = String((CONFIG && CONFIG.keyword) || '手机壳 实况').trim();
  const minLikes = Math.max(0, Number((CONFIG && CONFIG.minLikes) ?? 50) || 0);
  const limit = Math.max(1, Math.min(20, Number((CONFIG && CONFIG.limit) || 8) || 8));
  const existingUrls = new Set(Array.isArray(CONFIG && CONFIG.existingUrls) ? CONFIG.existingUrls.map(String) : []);

  const searchUrl = `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(keyword)}&source=web_search_result_notes&type=51`;
  const task = await acquireTaskSpace(spaceName);
  emitLog(1, `正在小红书巡检关键词「${keyword}」的高互动实况案例…`);
  const page = await getOrOpenDomainPage(task, 'www.xiaohongshu.com', searchUrl);
  await page.goto(searchUrl, { timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2500));

  const check = await page.evaluate(() => {
    const txt = String(document.body?.innerText || '').slice(0, 1200);
    const hasLoginModal = Boolean(document.querySelector('[class*="login-modal"], [class*="qrcode-img"]'))
      && /登录后查看搜索结果|扫码登录|手机号登录/.test(txt);
    return { url: String(location.href || ''), hasLoginModal };
  });

  if (check && check.hasLoginModal) {
    let authScreenshot = '';
    try {
      if (CONFIG && CONFIG.authScreenshotPath) {
        await page.screenshot({ path: CONFIG.authScreenshotPath });
        authScreenshot = CONFIG.authScreenshotFilename || '';
      }
    } catch {}
    emitResult({
      ok: false,
      code: 'WAITING_AUTH',
      stage: 'xhs_patrol_login',
      url: check.url || searchUrl,
      reason: '小红书搜索巡检需要登录态，请在 Ego (Lite) 扫码登录后继续',
      authScreenshot,
    });
    return;
  }

  // Extract search result cards from page DOM (including __INITIAL_STATE__ if present)
  const rawItems = await page.evaluate(() => {
    const parseLikes = (s) => {
      const str = String(s || '').trim();
      if (!str) return 0;
      const m = str.match(/^([0-9.]+)\s*(万|w|W|\+)$/);
      if (m && /[万wW]/.test(m[2])) return Math.round(Number(m[1]) * 10000);
      const n = Number(str.replace(/[^0-9.]/g, ''));
      return Number.isFinite(n) ? Math.round(n) : 0;
    };
    const out = [];
    const seen = new Set();

    // 1. Try __INITIAL_STATE__ search feeds
    try {
      const feeds = window.__INITIAL_STATE__?.search?.feeds?._rawValue
        || window.__INITIAL_STATE__?.search?.feeds?.value
        || window.__INITIAL_STATE__?.search?.feeds
        || [];
      if (Array.isArray(feeds)) {
        for (const f of feeds) {
          const id = String(f?.id || f?.noteCard?.noteId || '').trim();
          const nc = f?.noteCard || f || {};
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const xsec = String(f?.xsecToken || nc?.xsecToken || '').trim();
          const url = xsec
            ? `https://www.xiaohongshu.com/explore/${id}?xsec_token=${encodeURIComponent(xsec)}&xsec_source=pc_search`
            : `https://www.xiaohongshu.com/explore/${id}`;
          const cover = nc?.cover?.urlDefault || nc?.cover?.urlPre || nc?.cover?.url || '';
          const isLive = Boolean(nc?.livePhoto || nc?.cover?.livePhoto || /实况|live/i.test(String(nc?.displayTitle || '')));
          const likes = parseLikes(nc?.interactInfo?.likedCount || nc?.likedCount || 0);
          out.push({
            noteId: id,
            title: String(nc?.displayTitle || nc?.title || '').trim(),
            url,
            coverUrl: String(cover || '').trim(),
            likes,
            isLive,
            author: String(nc?.user?.nickname || nc?.user?.nickName || '').trim(),
          });
        }
      }
    } catch {}

    // 2. Fallback: parse visible note cards in DOM
    if (out.length === 0) {
      const cards = Array.from(document.querySelectorAll('section.note-item, [class*="note-item"]'));
      for (const card of cards) {
        const link = card.querySelector('a[href*="/explore/"], a[href*="/discovery/item/"]');
        const href = link ? link.getAttribute('href') : '';
        const m = String(href || '').match(/\/(?:explore|discovery\/item)\/([a-zA-Z0-9]+)/);
        const id = m ? m[1] : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const titleEl = card.querySelector('.title, [class*="title"]');
        const likeEl = card.querySelector('.count, [class*="like"] span, [class*="count"]');
        const imgEl = card.querySelector('img');
        const fullUrl = href.startsWith('http') ? href : `https://www.xiaohongshu.com${href}`;
        out.push({
          noteId: id,
          title: String(titleEl?.textContent || '').trim(),
          url: fullUrl,
          coverUrl: String(imgEl?.getAttribute('src') || '').trim(),
          likes: parseLikes(likeEl?.textContent || 0),
          isLive: Boolean(card.querySelector('[class*="live"]')),
          author: '',
        });
      }
    }
    return out;
  });

  const filtered = (Array.isArray(rawItems) ? rawItems : [])
    .filter((it) => it && it.title && it.url && !existingUrls.has(it.url) && it.likes >= minLikes)
    .sort((a, b) => (Number(b.isLive) - Number(a.isLive)) || (b.likes - a.likes))
    .slice(0, limit);

  emitLog(2, `巡检完成：共扫到 ${rawItems.length} 条，筛选出 ${filtered.length} 条高互动待选案例`);
  emitResult({
    ok: true,
    keyword,
    scannedCount: rawItems.length,
    candidates: filtered,
  });
}

main().catch((err) => {
  emitResult({
    ok: false,
    code: 'SCRIPT_ERROR',
    stage: 'xhs_patrol_main',
    reason: String(err && err.message ? err.message : err),
  });
});
