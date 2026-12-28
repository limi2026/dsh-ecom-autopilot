// 订单漏斗与今日批次（纯函数 · 0 Token）
// 订单 = 发布量 × 篇均曝光 × 点击率 × 转化率。每次只找「第一个不达标的环节」，其余动作都围绕疏通它。
import { checkTitleTemplateDup } from './guards.mjs';
import { buildComboPerformance, computeOrderQuota, resolveMetricReach } from './gpm-loop.mjs';
import { profilePlatform, scopeStateByPlatforms } from './platforms/visibility.mjs';

export const FUNNEL_DEFAULTS = {
  minExpPerNote: 200,
  minCtr: 0.01,
  minCvr: 0.02,
  matureDays: 2,
  staleSyncHours: 24,
  minExpForCtr: 500,
  minClicksForCvr: 50,
};

const DAY_MS = 86400000;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function ts(v) {
  const t = Date.parse(String(v || ''));
  return Number.isFinite(t) ? t : 0;
}

export function median(values = []) {
  const arr = values.map(num).sort((a, b) => a - b);
  if (arr.length === 0) return 0;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

export function isNoteMetric(r) {
  if (!r || r.contentType === 'video' || r.videoId || r.douyinVideoId) return false;
  return r.contentType === 'note' || Boolean(r.noteId) || Boolean(r.douyinNoteId) || Boolean(r.xhsNoteId);
}

// 由 publishedAt / createdAt 派生上线天数；数据里已有更大值时以数据为准
export function deriveDaysOnline(metric = {}, note = null, now = Date.now()) {
  const ref = ts(note && note.publishedAt) || ts(metric.publishedAt) || ts(metric.createdAt);
  const derived = ref ? Math.max(0, Math.floor((now - ref) / DAY_MS)) : 0;
  return Math.max(derived, Math.max(0, Math.round(num(metric.daysOnline))));
}

function noteOf(state, metric) {
  const notes = state.graphicNotes || [];
  return notes.find((n) => n && ((metric.noteId && n.id === metric.noteId)
    || (metric.xhsNoteId && n.xhsNoteId === metric.xhsNoteId)
    || (metric.douyinNoteId && n.douyinNoteId === metric.douyinNoteId))) || null;
}

function fmtExp(n) {
  return n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(Math.round(n));
}

export function computeFunnel(state = {}, cfg = {}, now = Date.now(), { platform = '' } = {}) {
  // 平台分渠道：未装/停用平台的数据不进统计；传 platform 时只看该渠道。
  const scoped = scopeStateByPlatforms(state, { platform });
  const c = { ...FUNNEL_DEFAULTS, ...cfg };
  const ap = scoped.autopilot || {};
  const dailyTarget = Math.max(1, num(ap.dailyNoteTarget) || 3);

  const notes = (scoped.graphicNotes || []).filter(Boolean);
  const published7d = notes.filter((n) => n.publishStatus === 'published'
    && now - (ts(n.publishedAt) || ts(n.updatedAt)) <= 7 * DAY_MS).length;
  const publishedAll = notes.filter((n) => n.publishStatus === 'published').length;

  // 隔离历史未关联/孤儿商品旧账：只统计归属当前有效商品的笔记，避免过时老帖污染从 0 起步的冷启动漏斗
  const activeProfileIds = new Set(
    (scoped.baseProfiles || [])
      .filter((p) => p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true)
      .map((p) => p.id),
  );
  const rawRace = (scoped.raceMetrics || []).filter((r) => isNoteMetric(r) && r.status !== '已下架');
  const race = rawRace.filter((r) => {
    const linkedNote = noteOf(scoped, r);
    const pid = String((linkedNote && linkedNote.baseProfileId) || r.baseProfileId || '').trim();
    if (activeProfileIds.size > 0) return Boolean(pid && activeProfileIds.has(pid));
    return Boolean(linkedNote || pid);
  });
  const unlinkedRaceCount = Math.max(0, rawRace.length - race.length);
  const mature = race.filter((r) => deriveDaysOnline(r, noteOf(scoped, r), now) >= c.matureDays);
  const totalExp = race.reduce((s, r) => s + num(r.exposure), 0);
  const totalClicks = race.reduce((s, r) => s + num(r.clicks), 0);
  const orders = race.reduce((s, r) => s + num(r.orders), 0);
  const expPerNote = Math.round(median(mature.map((r) => r.exposure)));
  const reachInfoList = race.map((r) => ({ r, info: resolveMetricReach(r) }));
  const totalReach = reachInfoList.reduce((s, x) => s + x.info.reach, 0);
  const totalBrowse = race.reduce((s, r) => s + num(r.browse), 0);
  const reachPerNote = Math.round(median(mature.map((r) => resolveMetricReach(r).reach)));
  // 只有所有有效触达都来自 browse 代理时才标记为代理观看；有真实曝光时优先真实曝光
  const reachIsProxy = totalReach > 0 && reachInfoList
    .filter((x) => x.info.reach > 0)
    .every((x) => x.info.isProxy);
  const ctr = totalReach > 0 ? totalClicks / totalReach : 0;
  const cvr = totalClicks > 0 ? orders / totalClicks : 0;

  const lastSync = ts(ap.lastMetricsSyncAt);
  const syncStale = publishedAll > 0 && (!lastSync || now - lastSync > c.staleSyncHours * 3600000);
  const publishLow = published7d < Math.ceil(dailyTarget * 7 * 0.5);
  const expLow = mature.length > 0 && reachPerNote < c.minExpPerNote;
  const clickLow = totalReach >= c.minExpForCtr && ctr < c.minCtr;
  const convLow = totalClicks >= c.minClicksForCvr && cvr < c.minCvr;

  const stages = [
    { key: 'publish', label: '发布', value: `${published7d}`, unit: '篇/7天', bad: publishLow,
      reason: `近 7 天仅发 ${published7d} 篇 < ${Math.ceil(dailyTarget * 7 * 0.5)}`, action: 'publish' },
    reachIsProxy
      ? { key: 'exposure', label: '观看', value: fmtExp(reachPerNote), unit: '/篇', bad: expLow, proxy: true,
        proxyNote: '代理指标：千帆 browse_num（观看），非曝光',
        reason: `篇均观看 ${reachPerNote} < ${c.minExpPerNote}（代理指标，非曝光）`, action: 'explore' }
      : { key: 'exposure', label: '曝光', value: fmtExp(reachPerNote), unit: '/篇', bad: expLow,
        reason: `篇均曝光 ${reachPerNote} < ${c.minExpPerNote}`, action: 'explore' },
    { key: 'click', label: '点击', value: `${(ctr * 100).toFixed(1)}%`, unit: '', bad: clickLow,
      reason: `点击率 ${(ctr * 100).toFixed(1)}% < ${(c.minCtr * 100).toFixed(0)}%`, action: 'cover' },
    { key: 'order', label: '出单', value: `${orders}`, unit: '', bad: convLow,
      reason: `转化率 ${(cvr * 100).toFixed(1)}% < ${(c.minCvr * 100).toFixed(0)}%`, action: 'listing' },
  ];

  let bottleneck = '';
  let reason = '';
  let action = '';
  if (syncStale) {
    bottleneck = 'data';
    reason = lastSync ? `数据已超过 ${c.staleSyncHours} 小时未同步` : '尚未同步过数据，无法判断堵点';
    action = 'sync';
  } else {
    const hit = stages.find((s) => s.bad);
    if (hit) { bottleneck = hit.key; reason = hit.reason; action = hit.action; }
  }

  return {
    published7d, publishedAll, matureCount: mature.length, unlinkedRaceCount, expPerNote, totalExp, totalClicks,
    totalReach, reachPerNote, reachIsProxy, totalBrowse,
    ctr, cvr, orders, stages, bottleneck, reason, action, syncStale,
    lastMetricsSyncAt: ap.lastMetricsSyncAt || '',
  };
}

function profileOf(state, id) {
  return (state.baseProfiles || []).find((p) => p && p.id === id) || null;
}

function channelFor(note, profile) {
  if (note && note.hasLivePhoto) return 'phone';
  const plat = profilePlatform(profile);
  if (plat === 'douyin') return 'douyin_pc';
  if (plat === 'xhs') return 'xhs_pc';
  return 'xhs_pc';
}

// 今日批次：待发中通过 QC 的图文，按商品轮转 + 标题套路去重，取前 N 篇
export function buildDailyPlan(state = {}, { limit, now = Date.now(), platform = '' } = {}) {
  const scoped = scopeStateByPlatforms(state, { platform });
  const lim = Math.max(1, num(limit) || num(scoped.autopilot && scoped.autopilot.dailyNoteTarget) || 3);
  const notes = (scoped.graphicNotes || []).filter(Boolean);
  const pending = (scoped.queue || []).filter((q) => q && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim'
    && q.qcPassed !== false && q.contentType !== 'video' && !q.videoId
    && (q.contentType === 'note' || q.noteId || q.xhsNoteId));
  const publishedByProfile = {};
  const recentTitles = [];
  for (const n of notes) {
    if (n.publishStatus !== 'published') continue;
    if (now - (ts(n.publishedAt) || ts(n.updatedAt)) > 7 * DAY_MS) continue;
    publishedByProfile[n.baseProfileId] = (publishedByProfile[n.baseProfileId] || 0) + 1;
    if (n.title) recentTitles.push(n.title);
  }

  const perf = buildComboPerformance(scoped);
  const hasOrderPerf = perf.proven.length > 0 || perf.variant.length > 0;
  const provenKeys = new Set(perf.proven.map((c) => c.comboKey));
  const variantKeys = new Set(perf.variant.map((c) => c.comboKey));
  const provenProfiles = new Set(perf.proven.map((c) => c.profileId));
  const variantProfiles = new Set(perf.variant.map((c) => c.profileId));

  const cands = pending.map((q) => {
    const note = notes.find((n) => n.id === q.noteId) || null;
    const profileId = (note && note.baseProfileId) || q.baseProfileId || '';
    const title = (note && note.title) || q.title || '';
    const sceneKey = String((note && (note.sceneId || note.contentAngle)) || q.sceneId || '').trim() || title.slice(0, 16);
    const comboKey = `${profileId}::${sceneKey}`;
    let quotaTier = 'explore';
    if (hasOrderPerf) {
      if (provenKeys.has(comboKey)) quotaTier = 'proven';
      else if (provenProfiles.has(profileId) || variantKeys.has(comboKey) || variantProfiles.has(profileId)) quotaTier = 'variant';
    }
    return { q, note, profileId, title, comboKey, quotaTier, at: ts(q.updatedAt) || ts(q.createdAt) };
  }).filter((x) => x.note).sort((a, b) => b.at - a.at);

  const picked = [];
  const used = { ...publishedByProfile };
  const chosenTitles = [...recentTitles];
  const pickFromPool = (pool, maxCount) => {
    let count = 0;
    while (count < maxCount && picked.length < lim) {
      const eligible = pool
        .filter((x) => !picked.includes(x) && !checkTitleTemplateDup(x.title, chosenTitles).dup)
        .sort((a, b) => ((used[a.profileId] || 0) - (used[b.profileId] || 0)) || (b.at - a.at));
      if (eligible.length === 0) break;
      const best = eligible[0];
      picked.push(best);
      used[best.profileId] = (used[best.profileId] || 0) + 1;
      chosenTitles.push(best.title);
      count += 1;
    }
  };
  if (hasOrderPerf) {
    // 订单导向 70/20/10：已验证组合优先，其次同商品/相对赢家单变量，最后新品探索
    const quota = computeOrderQuota(lim);
    pickFromPool(cands.filter((x) => x.quotaTier === 'proven'), quota.proven);
    pickFromPool(cands.filter((x) => x.quotaTier === 'variant'), quota.variant);
    pickFromPool(cands.filter((x) => x.quotaTier === 'explore'), quota.explore);
    // 配额池候选不足时按平均轮转兜底补满
    pickFromPool(cands, lim - picked.length);
  } else {
    // 冷启动无历史订单样本：自动退化为商品平均轮转
    pickFromPool(cands, lim);
  }

  const items = picked.map((x) => ({
    queueId: x.q.id,
    noteId: x.note.id,
    profileId: x.profileId,
    title: x.title,
    image: (x.note.images && x.note.images[0]) || x.q.image || '',
    hasLivePhoto: Boolean(x.note.hasLivePhoto),
    channel: channelFor(x.note, profileOf(scoped, x.profileId)),
  }));
  return { items, backlog: Math.max(0, pending.length - items.length), pendingTotal: pending.length, limit: lim };
}
