// Deterministic Ego (Lite) Script-First Xiaohongshu reference-case patrol on 千帆 搜索运营-热搜词.
// 只读调用千帆同源接口（不打开用户端、不触发发布），按「成交指数 + 搜索量 - 本店占比」选词，
// 再取每个词下的高赞挂车商品笔记作为参考案例候选。
// Never uses Network.getCookies; strictly same-origin fetch inside Ego Lite page.
async function main() {
  const cfg = CONFIG || {};
  const spaceName = cfg.taskSpaceName || 'ecom-autopilot';
  const keywordFilter = String(cfg.keyword || '').trim();
  const minLikes = Math.max(0, Number(cfg.minLikes ?? 100) || 0);
  const limit = Math.max(1, Math.min(40, Number(cfg.limit || 18) || 18));
  const maxKeywords = Math.max(1, Math.min(10, Number(cfg.maxKeywords || 6) || 6));
  const notesPerKeyword = Math.max(1, Math.min(5, Number(cfg.notesPerKeyword || 3) || 3));
  const sellingPoints = Array.isArray(cfg.sellingPoints)
    ? cfg.sellingPoints.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  // 把卖点扩展成同义/近似词（当前系统卖点是颜色，如「勃艮第红」→ 酒红/勃艮第酒红/勃艮红等）
  const sellingTermSet = new Set();
  const addTerm = (t) => { const v = String(t || '').trim(); if (v) sellingTermSet.add(v); };
  for (const sp of sellingPoints) {
    addTerm(sp);
    if (/勃艮第.*红|酒红/.test(sp)) ['勃艮第红', '勃艮第酒红', '勃艮第酒红色', '勃艮红', '酒红', '酒红色'].forEach(addTerm);
    if (/透黑|黑色|黑/.test(sp)) ['透黑', '黑色', '黑壳'].forEach(addTerm);
    if (/透明/.test(sp)) ['透明', '透明壳'].forEach(addTerm);
    if (/防摔/.test(sp)) ['防摔'].forEach(addTerm);
    if (/磁吸/.test(sp)) ['磁吸', '磁吸壳'].forEach(addTerm);
    if (/支架/.test(sp)) ['支架', '支点壳'].forEach(addTerm);
    if (/软边|软壳/.test(sp)) ['软边', '软壳', '软边壳'].forEach(addTerm);
    if (/光面/.test(sp)) ['光面', '亮面'].forEach(addTerm);
    if (/镜头/.test(sp)) ['镜头保护', '镜头加高'].forEach(addTerm);
    if (sp.endsWith('色') && sp.length >= 3) addTerm(sp.slice(0, -1));
  }
  const sellingTerms = Array.from(sellingTermSet);
  // 从商品标题动态提取品类词、机型词与互斥品类词，彻底杜绝巡检飘到「手机拍摄支架」等不相关类目
  const productText = `${String(cfg.productTitle || '')} ${String(cfg.shortTitle || '')} ${sellingPoints.join(' ')}`.trim();
  const categoryTerms = [];
  const excludeCategoryTerms = [];
  if (/手机壳|保护壳|保护套/.test(productText)) {
    categoryTerms.push('手机壳', '保护壳', '保护套', '壳');
    for (const bad of ['支架', '三脚架', '自拍杆', '充电宝', '数据线', '充电器', '钢化膜', '贴膜', '耳机', '表带', '手表', '平板', 'ipad', '电脑包', '挂绳', '镜头膜']) {
      if (!productText.toLowerCase().includes(bad)) excludeCategoryTerms.push(bad);
    }
  }
  const modelTermSet = new Set();
  const mMatch = productText.match(/(?:iphone|苹果)\s*(1[4-9]|20)\s*(?:pro\s*max|pro|plus|air)?/i);
  if (mMatch) {
    const gen = mMatch[1];
    modelTermSet.add(`iphone${gen}`);
    modelTermSet.add(`苹果${gen}`);
    modelTermSet.add(`${gen}pro`);
    modelTermSet.add(`${gen}pm`);
    modelTermSet.add(`${gen}promax`);
  }
  const modelTerms = Array.from(modelTermSet);
  const pagesPerKeyword = Math.max(1, Math.min(3, Number(cfg.pagesPerKeyword || 2) || 2));
  const existingUrls = new Set(Array.isArray(cfg.existingUrls) ? cfg.existingUrls.map(String).filter(Boolean) : []);
  const existingIds = new Set();
  for (const u of existingUrls) {
    const m = String(u).match(/(?:explore|discovery\/item)\/([a-zA-Z0-9]+)/);
    if (m) existingIds.add(m[1]);
  }
  for (const id of (Array.isArray(cfg.existingNoteIds) ? cfg.existingNoteIds : [])) {
    if (id) existingIds.add(String(id));
  }

  const PATROL_URL = 'https://ark.xiaohongshu.com/app-note/hot-word/v2';
  const task = await acquireTaskSpace(spaceName);
  emitLog(1, '正在打开千帆「搜索运营 → 热搜词」选词（只读接口，不触发用户端搜索）…');
  const page = await getOrOpenDomainPage(task, 'ark.xiaohongshu.com', PATROL_URL);
  await page.goto(PATROL_URL, { timeout: 35000 });
  await new Promise((r) => setTimeout(r, 2500));

  // 1. 登录检查
  const loginCheck = await page.evaluate(() => {
    const u = String(location.href || '');
    const txt = String(document.body?.innerText || '').slice(0, 1400);
    const isLogin = u.includes('/login')
      || (/千帆商家登录|扫码登录|短信登录|手机号登录|密码登录/.test(txt) && !/搜索运营|社区热搜词|热搜词/.test(txt));
    return { url: u, isLogin };
  });

  if (loginCheck && loginCheck.isLogin) {
    let authImage = '';
    try {
      if (cfg.authScreenshotPath) {
        await page.screenshot({ path: cfg.authScreenshotPath });
        authImage = cfg.authScreenshotFilename || '';
      }
    } catch {}
    emitResult({
      ok: false,
      code: 'WAITING_AUTH',
      stage: 'xhs_patrol_login',
      url: loginCheck.url || PATROL_URL,
      authUrl: PATROL_URL,
      authImage,
      qrDetected: true,
      reason: '小红书千帆未登录或登录已失效，请在 Ego (Lite) 扫码登录后继续巡检',
    });
    return;
  }

  // 2. 千帆同源接口：选词 → 取高赞商品笔记
  const data = await page.evaluate(async ({ keywordFilter, minLikes, maxKeywords, notesPerKeyword, pagesPerKeyword, sellingTerms, categoryTerms, modelTerms, excludeCategoryTerms }) => {
    const post = async (url, body) => {
      const r = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
      return await r.json();
    };

    const errors = [];
    const all = new Map();
    const perGroup = {};
    // 推荐5 / 蓝海4 / 飙升1 / 热搜2
    for (const g of [5, 4, 1, 2]) {
      try {
        const j = await post('/api/edith/keyword/list/v2', {
          pageSource: 5,
          firstCategoryId: '',
          secondCategoryIdList: [],
          onlyRelatedItemOwn: false,
          queryGroup: g,
          pageNo: 1,
          pageSize: 50,
          sortOrders: [],
        });
        const list = (j && j.data && j.data.dataList) || [];
        perGroup[g] = { total: Number(j && j.data && j.data.total) || list.length, got: list.length };
        for (const it of list) {
          if (!it || !it.keywordId) continue;
          const prev = all.get(it.keywordId);
          if (!prev) all.set(it.keywordId, { ...it, groups: [g] });
          else prev.groups = Array.from(new Set([...(prev.groups || []), g]));
        }
      } catch (e) {
        errors.push(`keyword/list/v2 group=${g}: ${String((e && e.message) || e).slice(0, 80)}`);
      }
    }

    let rows = Array.from(all.values()).filter((r) => Number(r.relatedItemCnt) > 0);
    const usedSellingFilter = Array.isArray(sellingTerms) && sellingTerms.length > 0;
    if (keywordFilter) {
      const lk = keywordFilter.toLowerCase();
      const hit = rows.filter((r) => String(r.keyword || '').toLowerCase().includes(lk));
      if (hit.length > 0) rows = hit;
    }
    const catTerms = Array.isArray(categoryTerms) ? categoryTerms.map((t) => String(t || '').toLowerCase()).filter(Boolean) : [];
    const modTerms = Array.isArray(modelTerms) ? modelTerms.map((t) => String(t || '').toLowerCase()).filter(Boolean) : [];
    const badCatTerms = Array.isArray(excludeCategoryTerms) ? excludeCategoryTerms.map((t) => String(t || '').toLowerCase()).filter(Boolean) : [];
    // 品类硬过滤：剔除「手机拍摄支架 / 充电宝 / 数据线」等跨类目噪音词
    if (catTerms.length > 0 && !keywordFilter) {
      const relevant = rows.filter((r) => {
        const kw = String(r.keyword || '').toLowerCase();
        if (badCatTerms.some((b) => kw.includes(b)) && !catTerms.some((c) => kw.includes(c))) return false;
        return catTerms.some((c) => kw.includes(c)) || modTerms.some((m) => kw.includes(m));
      });
      if (relevant.length > 0) rows = relevant;
    }
    for (const r of rows) {
      const gmv = Math.max(0, Number(r.goodsNoteDgmv7dIndex) || 0);
      const qv = Math.max(0, Number(r.searchQv7d) || 0);
      const ow = Math.max(0, Number(r.searchKeywordOw) || 0);
      const kw = String(r.keyword || '').toLowerCase();
      const hitCat = catTerms.length === 0 || catTerms.some((c) => kw.includes(c));
      const hitMod = modTerms.length > 0 && modTerms.some((m) => kw.includes(m));
      r.__hitCat = hitCat;
      r.__hitMod = hitMod;
      r.__score = Math.log(gmv + 1) + Math.log(qv + 1) - 0.5 * Math.log(ow + 1) + (hitMod ? 1.5 : 0) + (hitCat ? 1.0 : 0);
    }
    // 三层精准召回：1) 卖点+品类/机型词 → 2) 机型+品类词 → 3) 品类词（严禁被无关大盘热词带偏）
    const terms = Array.isArray(sellingTerms) ? sellingTerms.map((t) => String(t || '').toLowerCase()).filter(Boolean) : [];
    const sellingMatched = [];
    const modelCatMatched = [];
    const genericRows = [];
    for (const r of rows) {
      const kw = String(r.keyword || '').toLowerCase();
      const isSelling = terms.length > 0 && terms.some((t) => kw.includes(t));
      r.__sellingKeyword = Boolean(isSelling);
      if (isSelling) sellingMatched.push(r);
      else if (r.__hitMod && r.__hitCat) modelCatMatched.push(r);
      else genericRows.push(r);
    }
    sellingMatched.sort((a, b) => b.__score - a.__score);
    modelCatMatched.sort((a, b) => b.__score - a.__score);
    genericRows.sort((a, b) => b.__score - a.__score);
    const sellQuota = sellingMatched.length > 0 ? Math.min(sellingMatched.length, Math.max(1, Math.ceil(maxKeywords / 2))) : 0;
    let top = sellingMatched.slice(0, sellQuota);
    if (top.length < maxKeywords && modelCatMatched.length > 0) {
      top = top.concat(modelCatMatched.slice(0, maxKeywords - top.length));
    }
    if (top.length < maxKeywords) top = top.concat(genericRows.slice(0, maxKeywords - top.length));
    if (top.length < maxKeywords && sellingMatched.length > sellQuota) {
      top = top.concat(sellingMatched.slice(sellQuota, sellQuota + (maxKeywords - top.length)));
    }

    const candidates = [];
    const kwStats = [];
    for (const k of top) {
      try {
        let notes = [];
        let total = 0;
        for (let p = 1; p <= pagesPerKeyword; p += 1) {
          const j = await post('/api/edith/keyword/note/list', {
            keywordId: k.keywordId,
            noteQueryGroup: 2, // 2 = 商品笔记（挂车）
            isOnlyCurSeller: false,
            pageSize: 30,
            pageNo: p,
          });
          const d = (j && j.data) || {};
          if (p === 1) total = Number(d.total) || 0;
          const list = Array.isArray(d.dataList) ? d.dataList : [];
          notes.push(...list);
          if (list.length < 30) break;
        }
        const likeOk = notes.filter((n) => n && n.id && Number(n.likeCount) >= minLikes);
        // 本系统只做「实况图文」RSI：视频笔记（type=2）在卡片阶段直接排除
        const eligible = likeOk
          .filter((n) => Number(n.type) !== 2)
          .sort((a, b) => (Number(b.likeCount) || 0) - (Number(a.likeCount) || 0));
        kwStats.push({
          keyword: k.keyword,
          keywordId: k.keywordId,
          track: k.__sellingKeyword ? 'selling' : 'generic',
          score: Math.round(k.__score * 100) / 100,
          total,
          fetched: notes.length,
          eligible: eligible.length,
          videoSkipped: likeOk.length - eligible.length,
          maxLikes: eligible[0] ? Number(eligible[0].likeCount) || 0 : 0,
          picked: Math.min(notesPerKeyword, eligible.length),
        });
        const related = Array.isArray(k.relatedItems) && k.relatedItems[0] ? k.relatedItems[0] : null;
        for (const n of eligible.slice(0, notesPerKeyword)) {
          const noteId = String(n.id || '').trim();
          if (!noteId) continue;
          candidates.push({
            noteId,
            title: String(n.title || '').trim(),
            keyword: k.keyword,
            keywordId: k.keywordId,
            sellingKeyword: Boolean(k.__sellingKeyword),
            likes: Number(n.likeCount) || 0,
            type: n.type === 2 ? '视频' : '图文',
            noteType: n.type === 2 ? 'video' : 'image',
            author: String(n.userNickName || '').trim(),
            createTime: String(n.createTime || ''),
            haveGoodsSeller: Boolean(n.haveGoodsSeller),
            cover: String(n.image || '').replace(/\/w\/270\//, '/w/1080/'),
            xsecToken: String(n.xsec_token || ''),
            sourceUrl: `https://www.xiaohongshu.com/explore/${noteId}`,
            keywordMetrics: {
              searchQv7d: Number(k.searchQv7d) || 0,
              searchQv7dRatio: Number(k.searchQv7dRatio) || 0,
              gmvIndex: Math.round(Number(k.goodsNoteDgmv7dIndex) || 0),
              ownOw: Number(k.searchKeywordOw) || 0,
              relatedItemCnt: Number(k.relatedItemCnt) || 0,
            },
            relatedItem: related
              ? {
                id: String(related.id || ''),
                name: String(related.name || '').slice(0, 60),
                image: String(related.image || ''),
                minPrice: Number(related.minPrice) || 0,
              }
              : null,
          });
        }
        await new Promise((r) => setTimeout(r, 600));
      } catch (e) {
        errors.push(`${k.keyword}: ${String((e && e.message) || e).slice(0, 80)}`);
      }
    }

    return {
      errors,
      perGroup,
      usedSellingFilter,
      keywordCount: rows.length,
      sellingKeywordCount: sellingMatched.length,
      genericKeywordCount: genericRows.length,
      scannedCount: kwStats.reduce((s, x) => s + (Number(x.total) || 0), 0),
      topKeywords: top.map((k) => ({
        keyword: k.keyword,
        keywordId: k.keywordId,
        track: k.__sellingKeyword ? 'selling' : 'generic',
        score: Math.round(k.__score * 100) / 100,
        searchQv7d: Number(k.searchQv7d) || 0,
        searchQv7dRatio: Number(k.searchQv7dRatio) || 0,
        gmvIndex: Math.round(Number(k.goodsNoteDgmv7dIndex) || 0),
        ownOw: Number(k.searchKeywordOw) || 0,
        relatedItemCnt: Number(k.relatedItemCnt) || 0,
      })),
      kwStats,
      candidates,
    };
  }, { keywordFilter, minLikes, maxKeywords, notesPerKeyword, pagesPerKeyword, sellingTerms, categoryTerms, modelTerms, excludeCategoryTerms });

  if (!data || (data.keywordCount === 0 && (data.errors || []).length > 0)) {
    emitResult({
      ok: false,
      code: 'PATROL_FAILED',
      stage: 'xhs_patrol_hotword',
      url: PATROL_URL,
      reason: '千帆热词接口未返回可用数据：' + String((data && data.errors && data.errors.join('；')) || '无数据').slice(0, 200),
      errors: (data && data.errors) || [],
    });
    return;
  }

  const topNames = (data.topKeywords || []).map((k) => k.keyword);
  if (data.usedSellingFilter) {
    emitLog(2, `双路宽召回（卖点词路 ${data.sellingKeywordCount ?? '-'} 个 + 泛词路 ${data.genericKeywordCount ?? '-'} 个，扩展词：${sellingTerms.slice(0, 8).join('/')}），共取 ${topNames.length} 个热词：${topNames.join(' / ') || '无命中'}`);
  } else {
    emitLog(2, `未配置商品卖点，按通用排序：共 ${data.keywordCount} 个相关热词，取 Top ${topNames.length}：${topNames.join(' / ')}`);
  }
  for (const s of (data.kwStats || [])) {
    emitLog(3, `「${s.keyword}」[${s.track || 'generic'}] 商品笔记 ${s.total} 条 / ≥${minLikes} 赞 ${s.eligible} 条 / 取 ${s.picked} 条（最高赞 ${s.maxLikes ?? '-'}）`);
  }

  // 3. 去重（已有 sourceUrl / noteId + 本批内重复）
  const finalList = [];
  const seenIds = new Set(existingIds);
  const seenUrls = new Set(existingUrls);
  for (const c of (data.candidates || [])) {
    if (!c || !c.noteId) continue;
    if (seenIds.has(c.noteId) || seenUrls.has(c.sourceUrl)) continue;
    seenIds.add(c.noteId);
    seenUrls.add(c.sourceUrl);
    finalList.push(c);
    if (finalList.length >= limit) break;
  }

  emitLog(4, `热词巡检完成：扫到商品笔记 ${data.scannedCount} 条，候选 ${finalList.length} 条待选（已去重）`);
  for (const e of (data.errors || []).slice(0, 6)) emitLog(4, `⚠ ${e}`);

  emitResult({
    ok: true,
    platform: 'xhs',
    keyword: topNames[0] || keywordFilter || '千帆搜索热词',
    keywords: topNames,
    keywordStats: data.kwStats || [],
    sellingPoints,
    sellingTerms,
    usedSellingFilter: Boolean(data.usedSellingFilter),
    scannedCount: Number(data.scannedCount) || 0,
    candidates: finalList,
    errors: data.errors || [],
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
