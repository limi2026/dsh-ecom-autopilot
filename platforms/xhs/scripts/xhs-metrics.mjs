// Deterministic Ego (Lite) Script-First XHR/Fetch scraper for Xiaohongshu Creator + Ark (千帆).
// Fetches published note analytics (exposure, views/clicks, likes, saves, comments) from
// creator.xiaohongshu.com and optionally enriches commerce orders/GMV from ark.xiaohongshu.com.
// Never uses Network.getCookies; strictly uses same-origin fetch(..., { credentials: 'include' }).

const CREATOR_HOME = 'https://creator.xiaohongshu.com/statistics/data-analysis';
const ARK_HOME = 'https://ark.xiaohongshu.com';

async function main() {
  const spaceName = (CONFIG && CONFIG.taskSpaceName) || 'ecom-autopilot';
  const task = await acquireTaskSpace(spaceName);

  emitLog(1, '正在连接小红书创作者服务平台抓取已发布笔记数据…');
  const page = await getOrOpenDomainPage(task, 'creator.xiaohongshu.com', CREATOR_HOME);
  try {
    const curUrl = await page.url();
    if (!curUrl || !curUrl.includes('creator.xiaohongshu.com') || curUrl.includes('/login')) {
      await page.goto(CREATOR_HOME, { timeout: 30000 });
    }
  } catch {}
  await new Promise((r) => setTimeout(r, 2000));

  const loginCheck = await page.evaluate(() => {
    const u = String(location.href || '');
    const txt = String(document.body?.innerText || '').slice(0, 1200);
    const isLogin = u.includes('/login')
      || /扫码登录|短信登录|手机号登录|登录小红书创作/.test(txt);
    return { url: u, isLogin };
  });

  if (loginCheck && loginCheck.isLogin) {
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
      stage: 'xhs_creator_login',
      url: loginCheck.url || CREATOR_HOME,
      reason: '小红书创作者服务平台未登录或登录已失效，请在 Ego (Lite) 扫码登录后继续',
      authScreenshot,
    });
    return;
  }

  // 1. Same-origin XHR fetch against Creator Data Analysis & Posted Notes APIs
  const creatorData = await page.evaluate(async () => {
    const out = { records: [], sources: [], errors: [], okEndpoints: [] };
    const toNum = (v) => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      const s = String(v ?? '').replace(/,/g, '').trim();
      if (!s) return 0;
      const m = s.match(/^([0-9.]+)\s*(万|w|W)$/);
      if (m) return Math.round(Number(m[1]) * 10000);
      const n = Number(s.replace(/[^0-9.-]/g, ''));
      return Number.isFinite(n) ? n : 0;
    };

    const toRatePct = (v) => {
      if (v === undefined || v === null || v === '') return 0;
      const rawStr = String(v).trim();
      const hasPct = rawStr.includes('%');
      const n = Number(rawStr.replace(/[^0-9.-]/g, ''));
      if (!Number.isFinite(n) || n <= 0) return 0;
      const pct = (!hasPct && n <= 1) ? (n * 100) : n;
      return Math.min(100, Math.round(pct * 100) / 100);
    };

    const byId = new Map();
    const upsert = (raw) => {
      const id = String(raw.id || raw.note_id || raw.noteId || '').trim();
      const title = String(raw.title || raw.display_title || raw.note_title || '').trim();
      if (!id && !title) return;
      const key = id || `t:${title.slice(0, 32)}`;
      const prev = byId.get(key) || {
        contentType: 'note',
        platform: 'xhs',
        xhsNoteId: id,
        title,
        exposure: 0,
        browse: 0,
        ctr: 0,
        clicks: 0,
        likes: 0,
        saves: 0,
        comments: 0,
        shares: 0,
        orders: 0,
        gmv: 0,
        publishedAt: '',
      };
      const imp = toNum(raw.imp_count ?? raw.impression ?? raw.exposure ?? raw.expose_count);
      const read = toNum(raw.read_count ?? raw.view_count ?? raw.views ?? raw.click_count);
      const rawCtr = toRatePct(raw.coverClickRate ?? raw.cover_click_rate ?? raw.click_rate ?? raw.ctr ?? raw.imp_click_rate);
      const goodsClicks = toNum(raw.goods_click_cnt ?? raw.goods_click_count ?? raw.goodsClickCount ?? raw.product_click_cnt ?? raw.product_clicks);
      const likes = toNum(raw.like_count ?? raw.likes);
      const favs = toNum(raw.fav_count ?? raw.collect_count ?? raw.collected_count ?? raw.saves);
      const comments = toNum(raw.comment_count ?? raw.comments);
      const shares = toNum(raw.share_count ?? raw.shares);
      const orders = toNum(raw.order_count ?? raw.orders ?? raw.pay_order_cnt);
      const gmv = toNum(raw.gmv ?? raw.pay_gmv ?? raw.order_amount);
      const nextExp = Math.max(Number(prev.exposure) || 0, imp);
      const nextBrowse = Math.max(Number(prev.browse) || 0, read);
      const derivedCtr = (nextExp > 0 && nextBrowse > 0) ? Math.min(100, Math.round((nextBrowse / nextExp) * 10000) / 100) : 0;
      const nextCtr = rawCtr > 0 ? rawCtr : (Number(prev.ctr) > 0 ? Number(prev.ctr) : derivedCtr);
      byId.set(key, {
        ...prev,
        xhsNoteId: id || prev.xhsNoteId,
        title: title || prev.title,
        // 曝光只认 imp_count；read_count 是观看（browse 代理指标），绝不冒充曝光或商品点击
        exposure: nextExp,
        browse: nextBrowse,
        ctr: nextCtr,
        clicks: Math.max(Number(prev.clicks) || 0, goodsClicks),
        likes: Math.max(Number(prev.likes) || 0, likes),
        saves: Math.max(Number(prev.saves) || 0, favs),
        comments: Math.max(Number(prev.comments) || 0, comments),
        shares: Math.max(Number(prev.shares) || 0, shares),
        orders: Math.max(Number(prev.orders) || 0, orders),
        gmv: Math.max(Number(prev.gmv) || 0, gmv),
        publishedAt: String(raw.post_time || raw.time || raw.create_time || prev.publishedAt || ''),
      });
    };

    const endpoints = [
      '/api/galaxy/creator/datacenter/note/analyze/list?page_num=1&page_size=50&sort_by=time&sort_order=desc&type=0',
      '/api/galaxy/creator/note/user/posted?tab=0&page=0',
    ];

    for (const ep of endpoints) {
      try {
        const resp = await fetch(ep, { credentials: 'include' });
        if (!resp.ok) {
          out.errors.push(`${ep}: HTTP ${resp.status}`);
          continue;
        }
        const json = await resp.json();
        // 200 但空列表 = 账号真的没笔记（健康空结果），必须与接口失败区分开
        out.okEndpoints.push(ep);
        const data = json?.data || {};
        const list = Array.isArray(data.note_infos) ? data.note_infos
          : (Array.isArray(data.notes) ? data.notes
            : (Array.isArray(data.list) ? data.list : []));
        if (list.length > 0) {
          out.sources.push(`${ep}(${list.length})`);
          for (const item of list) upsert(item);
        }
      } catch (e) {
        out.errors.push(`${ep}: ${String(e && e.message || e)}`);
      }
    }

    // Fallback: parse visible note rows from DOM if APIs returned empty
    if (byId.size === 0) {
      const rows = Array.from(document.querySelectorAll('tr, [class*="note-item"], [class*="note-card"]'));
      for (const row of rows) {
        const text = String(row.innerText || '').trim();
        if (!text || text.length < 4) continue;
        const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
        const title = lines.find((l) => l.length >= 4 && !/^\d+(\.\d+)?[万wW%]?$/.test(l)) || '';
        const nums = lines.filter((l) => /^\d+(?:[.,]\d+)?[万wW]?$/.test(l)).map(toNum);
        if (title && nums.length >= 1) {
          upsert({ title, imp_count: nums[0] || 0, read_count: nums[1] || nums[0] || 0, like_count: nums[2] || 0 });
        }
      }
      if (byId.size > 0) out.sources.push(`dom(${byId.size})`);
    }

    out.records = Array.from(byId.values());
    out.apiOk = {
      analyze: out.okEndpoints.some((s) => s.includes('analyze/list')),
      posted: out.okEndpoints.some((s) => s.includes('user/posted')),
    };
    return out;
  });

  emitLog(2, `创作者后台已拉取 ${creatorData.records.length} 条小红书笔记数据`);

  // 空结果必须区分「账号真的没发过笔记」与「接口失败」：前者健康空结果，后者要让上层看见。
  const errorText = (creatorData.errors || []).join('；');
  const emptyCountHint = creatorData.records.length > 0
    ? 'ok'
    : (creatorData.apiOk && creatorData.apiOk.posted ? 'account_empty' : 'api_failed');
  if (emptyCountHint === 'account_empty') {
    emitLog(3, '创作者后台确认该账号暂未发布任何笔记（接口返回空列表，属健康空结果）');
  } else if (emptyCountHint === 'api_failed') {
    emitLog(3, `笔记数据接口全部未命中，无法判定账号是否有笔记：${errorText || '无可用接口返回'}`);
  }

  // 2. 千帆（ark）页面内同源取数：goods-note/list 实测可给出真实 note_id + 观看/点赞/收藏/评论/分享/挂车成交
  let arkEnriched = false;
  let arkNoteCount = 0;
  if (CONFIG && CONFIG.enableArkEnrich !== false) {
    try {
      const arkPage = await getOrOpenDomainPage(task, 'ark.xiaohongshu.com', ARK_HOME);
      try {
        const curArkUrl = await arkPage.url().catch(() => '');
        if (!curArkUrl || !curArkUrl.includes('ark.xiaohongshu.com')) {
          await arkPage.goto(ARK_HOME, { timeout: 25000 });
          await new Promise((r) => setTimeout(r, 1800));
        }
      } catch {}
      const arkUrlNow = await arkPage.url().catch(() => '');
      if (arkPage && arkUrlNow.includes('ark.xiaohongshu.com') && !arkUrlNow.includes('/login')) {
        const arkRes = await arkPage.evaluate(async () => {
          try {
            const r = await fetch('/api/edith/goods-note/list?page_num=1&page_size=50', { credentials: 'include' });
            if (!r.ok) return { status: r.status, items: [] };
            const j = await r.json();
            const list = j?.data?.note_infos || j?.data?.list || j?.data?.notes || j?.data?.items
              || (Array.isArray(j?.data?.data) ? j.data.data : []);
            return { status: r.status, items: Array.isArray(list) ? list : [] };
          } catch (e) {
            return { status: 0, items: [], error: String((e && e.message) || e).slice(0, 80) };
          }
        });
        const arkItems = Array.isArray(arkRes && arkRes.items) ? arkRes.items : [];
        arkNoteCount = arkItems.length;
        if (arkItems.length > 0) {
          arkEnriched = true;
          const normTitle = (t) => String(t || '').replace(/\s+/g, '').trim().slice(0, 24);
          const byId = new Map(creatorData.records.filter((r) => r.xhsNoteId).map((r) => [r.xhsNoteId, r]));
          const byTitle = new Map(creatorData.records.filter((r) => !r.xhsNoteId && r.title).map((r) => [normTitle(r.title), r]));
          for (const a of arkItems) {
            const nid = String(a.note_id || a.noteId || a.id || '').trim();
            if (!nid) continue;
            const aTitle = String(a.note_title || a.title || '').trim();
            let rec = byId.get(nid) || (aTitle ? byTitle.get(normTitle(aTitle)) : null);
            if (rec) {
              if (!rec.xhsNoteId) {
                rec.xhsNoteId = nid;
                byId.set(nid, rec);
              }
            } else {
              rec = {
                contentType: 'note',
                platform: 'xhs',
                xhsNoteId: nid,
                title: aTitle,
                exposure: 0,
                browse: 0,
                ctr: 0,
                clicks: 0,
                likes: 0,
                saves: 0,
                comments: 0,
                shares: 0,
                orders: 0,
                gmv: 0,
                publishedAt: '',
              };
              byId.set(nid, rec);
              creatorData.records.push(rec);
            }
            // browse_num 只作为「观看」单独存放，绝不冒充曝光
            rec.browse = Math.max(Number(rec.browse) || 0, Number(a.browse_num ?? a.browse_count ?? 0) || 0);
            const rawArkCtr = a.cover_click_rate ?? a.coverClickRate ?? a.click_rate ?? a.ctr ?? 0;
            const parsedArkCtr = (() => {
              const s = String(rawArkCtr ?? '').trim();
              if (!s) return 0;
              const n = Number(s.replace(/[^0-9.-]/g, ''));
              if (!Number.isFinite(n) || n <= 0) return 0;
              const pct = (!s.includes('%') && n <= 1) ? (n * 100) : n;
              return Math.min(100, Math.round(pct * 100) / 100);
            })();
            if (parsedArkCtr > 0) {
              rec.ctr = parsedArkCtr;
            } else if (!(Number(rec.ctr) > 0) && Number(rec.exposure) > 0 && Number(rec.browse) > 0) {
              rec.ctr = Math.min(100, Math.round((Number(rec.browse) / Number(rec.exposure)) * 10000) / 100);
            }
            rec.clicks = Math.max(Number(rec.clicks) || 0, Number(a.goods_click_cnt ?? a.goods_click_count ?? a.product_click_cnt ?? a.product_clicks ?? 0) || 0);
            rec.likes = Math.max(Number(rec.likes) || 0, Number(a.like_num ?? a.like_count ?? 0) || 0);
            rec.saves = Math.max(Number(rec.saves) || 0, Number(a.collect_num ?? a.collect_count ?? 0) || 0);
            rec.comments = Math.max(Number(rec.comments) || 0, Number(a.comment_num ?? a.comment_count ?? 0) || 0);
            rec.shares = Math.max(Number(rec.shares) || 0, Number(a.share_num ?? a.share_count ?? 0) || 0);
            rec.orders = Math.max(Number(rec.orders) || 0, Number(a.note_pay_order_cnt ?? a.pay_order_cnt ?? 0) || 0);
            rec.gmv = Math.max(Number(rec.gmv) || 0, Number(a.note_pay_gmv ?? a.pay_gmv ?? 0) || 0);
            if (!rec.publishedAt && a.publish_time) {
              const ms = Number(a.publish_time);
              rec.publishedAt = Number.isFinite(ms) && ms > 1e12 ? new Date(ms).toISOString() : String(a.publish_time);
            }
            if (!rec.title && aTitle) rec.title = aTitle;
          }
          creatorData.sources.push(`ark(goods-note/list:${arkItems.length})`);
          emitLog(2, `千帆后台已同步 ${arkItems.length} 条笔记指标（观看/点赞/收藏/评论/分享/挂车成交）`);
        } else {
          emitLog(2, `千帆后台笔记指标未取到（HTTP ${(arkRes && arkRes.status) || 0}）`);
        }
      }
    } catch {}
  }

  // 千帆有笔记 = 账号确实发过笔记，不能再判「账号无笔记」
  const noteCountHint = creatorData.records.length > 0
    ? 'ok'
    : (arkNoteCount > 0 ? 'ok' : (creatorData.apiOk && creatorData.apiOk.posted ? 'account_empty' : 'api_failed'));
  if (noteCountHint === 'ok' && creatorData.records.length > 0 && arkNoteCount > 0 && creatorData.okEndpoints.length === 0) {
    emitLog(3, '创作者后台接口不可用，但千帆后台已提供笔记指标，按有效数据返回');
  }

  emitResult({
    ok: true,
    platform: 'xhs',
    arkEnriched,
    sources: creatorData.sources,
    noteCount: creatorData.records.length,
    arkNoteCount,
    // ok | account_empty（账号确实没笔记）| api_failed（接口全挂，不代表没笔记）
    noteCountHint,
    noteErrors: creatorData.errors || [],
    records: creatorData.records,
  });
}

main().catch((err) => {
  emitResult({
    ok: false,
    code: 'SCRIPT_ERROR',
    stage: 'xhs_metrics_main',
    reason: String(err && err.message ? err.message : err),
  });
});
