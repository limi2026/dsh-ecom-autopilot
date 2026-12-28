// 自动驾驶决策与执行引擎
// 原则：planTick 为纯函数（可单测、无副作用）；重任务单并发；永不自动派发 publish 动作（发布必须人工确认）。
import { computeFunnel, isNoteMetric } from './funnel.mjs';
import { buildComboPerformance, computeOrderQuota, resolveMetricReach } from './gpm-loop.mjs';
import { listEnabledPlatforms } from './platforms/registry.mjs';
import { scopeStateByPlatforms } from './platforms/visibility.mjs';

const DAY_MS = 86400000;
const SYNC_INTERVAL_MS = 6 * 3600000;
// 陈旧任务不再阻断巡航：等待登录 30 分钟后自动失效；pending/running 超过 2 小时视为僵尸任务
const AUTH_WAIT_TTL_MS = 30 * 60 * 1000;
const ACTIVE_TASK_TTL_MS = 2 * 3600 * 1000;

function ts(v) {
  const t = Date.parse(String(v || ''));
  return Number.isFinite(t) ? t : 0;
}

function taskTs(task) {
  return ts(task && (task.updatedAt || task.createdAt));
}

function todayStr(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

// 仅当存在「新鲜且未被后续成功任务证明已恢复」的 waiting_auth 任务时，才判定浏览器登录失效
export function getActiveWaitingAuthTask(state = {}, { now = Date.now(), ttlMs = AUTH_WAIT_TTL_MS } = {}) {
  const tasks = (state.tasks || []).filter(Boolean);
  const authTasks = tasks
    .filter((t) => t.status === 'waiting_auth')
    .sort((a, b) => taskTs(b) - taskTs(a));
  for (const t of authTasks) {
    const updated = taskTs(t);
    if (updated > 0 && now - updated > ttlMs) continue;
    const supersededByDone = tasks.some((x) => x && x.status === 'done' && taskTs(x) > updated);
    if (supersededByDone) continue;
    return t;
  }
  return null;
}

export function hasWaitingAuth(state = {}, opts = {}) {
  return Boolean(getActiveWaitingAuthTask(state, opts));
}

export function syncDue(ap = {}, now = Date.now(), intervalMs = SYNC_INTERVAL_MS) {
  if (ap.autoSyncMetrics === false) return false;
  const last = ts(ap.lastMetricsSyncAt);
  return !last || (now - last >= intervalMs);
}

export function todayLiveCount(mediaAssets = [], now = Date.now()) {
  const day = todayStr(now);
  return (mediaAssets || []).filter((m) => {
    if (!m || m.mediaType !== 'live') return false;
    if (String(m.createdAt || '').slice(0, 10) !== day) return false;
    // 仅统计本品自产/AI 生成的实况，严禁把外部案例原视频（含历史组装带入的 case_xhs_*）计入今日造 Live 额度
    if (m.sourceKind === 'case' || m.sourceKind === 'viral') return false;
    const refStr = String(m.video || m.id || '');
    if (/(?:^|\/|_)case_(?:xhs|dy)_/i.test(refStr)) return false;
    return true;
  }).length;
}

function isActiveProfile(profile) {
  return Boolean(profile && profile.id && profile.publishStatus !== 'delisted' && profile.deleted !== true);
}

export function activeAutopilotProfiles(state = {}) {
  const scoped = scopeStateByPlatforms(state || {});
  return (scoped.baseProfiles || []).filter(isActiveProfile);
}

export function leastCoveredProfile(state = {}, now = Date.now()) {
  const scoped = scopeStateByPlatforms(state || {});
  const profiles = (scoped.baseProfiles || []).filter(isActiveProfile);
  if (profiles.length === 0) return null;
  const counts = new Map(profiles.map((p) => [p.id, 0]));
  for (const n of (scoped.graphicNotes || [])) {
    if (!n || !counts.has(n.baseProfileId)) continue;
    const ref = ts(n.publishedAt) || ts(n.updatedAt) || ts(n.createdAt);
    if (now - ref <= 7 * DAY_MS) {
      counts.set(n.baseProfileId, (counts.get(n.baseProfileId) || 0) + 1);
    }
  }
  const sorted = [...profiles].sort((a, b) => (counts.get(a.id) || 0) - (counts.get(b.id) || 0));
  return sorted[0];
}

// 过滤明显属于「首图非产品 / 左滑悬念」的低自动化 ROI 案例（需要人额外拍裸机图，不适合自动驾驶直接换产品复刻）
const NON_PRODUCT_COVER_CASE_RE = /左滑|后滑|往后滑|右滑|图二|图2|第2张|第二张|\bP2\b/i;

export function liveCasePool(state = {}) {
  const scoped = scopeStateByPlatforms(state || {});
  return (scoped.viralRefs || []).filter((v) => (
    v
    && (v.hasLivePhoto || (Array.isArray(v.liveMedia) && v.liveMedia.some((m) => m && m.video)))
    && !NON_PRODUCT_COVER_CASE_RE.test(String(v.title || ''))
  ));
}

// 颜值深耕实况矩阵缺口诊断（纯函数 · 0 Token）：兴趣电商 30~40 元手机壳不做宽功能参数，只做深「光影出片」与「颜值场景」两大高出片桶
export function diagnoseLiveMatrixGap(mediaAssets = [], profileId = '') {
  const pid = String(profileId || '').trim();
  const ownLives = (Array.isArray(mediaAssets) ? mediaAssets : []).filter((m) => (
    m
    && m.mediaType === 'live'
    && m.sourceKind !== 'case'
    && m.sourceKind !== 'viral'
    && (!pid || m.baseProfileId === pid)
  ));
  const counts = { cover_light: 0, lifestyle: 0 };
  for (const m of ownLives) {
    const text = `${m.title || ''} ${(Array.isArray(m.tags) ? m.tags.join(' ') : '')}`;
    const hitCover = /封面首图|阳光通透|自然光|窗边光影|手持背面|通透|光影/.test(text);
    const hitLife = /咖啡馆|车内|居家桌面|通勤户外|对镜自拍|氛围补图|美甲手模|穿搭/.test(text);
    if (hitCover) counts.cover_light += 1;
    if (hitLife) counts.lifestyle += 1;
  }
  const buckets = [
    {
      gapKey: 'cover_light',
      gapLabel: '深耕光影颜值实况',
      target: 6,
      count: counts.cover_light,
      motionHint: '自然光或窗边阳光下轻转手机，把原机色泽与透明背板的通透高级光影拍到极致，一眼心动直接拿下',
      casePattern: /阳光|光影|自然光|通透|高级|手持|实况|好看/,
    },
    {
      gapKey: 'lifestyle',
      gapLabel: '深耕氛围颜值实况',
      target: 6,
      count: counts.lifestyle,
      motionHint: '美甲手持、对镜穿搭、咖啡馆或车内随手拍，轻晃镜头拍出日常拿在手里的高级氛围与颜值代入感',
      casePattern: /咖啡|车内|通勤|桌面|对镜|氛围|日常|穿搭|美甲/,
    },
  ];
  const picked = [...buckets].sort((a, b) => (a.count / a.target) - (b.count / b.target))[0];
  return {
    gapKey: picked.gapKey,
    gapLabel: picked.gapLabel,
    motionHint: picked.motionHint,
    casePattern: picked.casePattern,
    counts,
    totalOwnLive: ownLives.length,
  };
}

export function leastUsedCase(state = {}, { preferPattern = null, excludeIds = null } = {}) {
  const scoped = scopeStateByPlatforms(state || {});
  const exclude = excludeIds instanceof Set ? excludeIds : new Set(Array.isArray(excludeIds) ? excludeIds : []);
  const cases = liveCasePool(scoped).filter((c) => c && !exclude.has(c.id));
  if (cases.length === 0) return null;
  const counts = new Map(cases.map((c) => [c.id, 0]));
  for (const n of (scoped.graphicNotes || [])) {
    if (n && n.viralRefId && counts.has(n.viralRefId)) {
      counts.set(n.viralRefId, (counts.get(n.viralRefId) || 0) + 1);
    }
  }
  for (const t of (scoped.tasks || [])) {
    const vid = t && t.contextRefs && t.contextRefs.viralRefId;
    if (vid && counts.has(vid)) {
      counts.set(vid, (counts.get(vid) || 0) + 1);
    }
  }
  const matchScore = (c) => {
    if (!preferPattern) return 0;
    const txt = `${c.title || ''} ${c.body || ''} ${(Array.isArray(c.hashtags) ? c.hashtags.join(' ') : '')}`;
    return preferPattern.test(txt) ? 1 : 0;
  };
  const sorted = [...cases].sort((a, b) => (
    (counts.get(a.id) || 0) - (counts.get(b.id) || 0)
    || (matchScore(b) - matchScore(a))
  ));
  return sorted[0];
}

// 统计指定商品在素材库中每个案例已造出的本品实况滑片集合（含历史单封面只造了第 1 张的情况）
function generatedLiveSlidesByCaseForProfile(state = {}, usableMediaAssets = [], profileId = '') {
  const byCase = new Map(); // caseId -> Set<slideIndex or uniqueKey>
  const pid = String(profileId || '').trim();
  const isRawExtFile = (f) => /^case_(?:xhs|dy)_/i.test(String(f || '').trim());
  const addSlide = (vrId, idxKey) => {
    const id = String(vrId || '').trim();
    if (!id) return;
    if (!byCase.has(id)) byCase.set(id, new Set());
    byCase.get(id).add(idxKey);
  };
  for (const m of (usableMediaAssets || [])) {
    if (!m || m.mediaType !== 'live') continue;
    if (m.sourceKind === 'case' || m.sourceKind === 'viral') continue;
    if (isRawExtFile(m.video) || isRawExtFile(m.image)) continue;
    if (pid && String(m.baseProfileId || '').trim() !== pid) continue;
    const vrId = String(m.sourceViralRefId || '').trim();
    if (!vrId) continue;
    const idx = Number.isFinite(Number(m.slideIndex)) ? Number(m.slideIndex) : 0;
    addSlide(vrId, `idx:${idx}`);
  }
  for (const n of (state.graphicNotes || [])) {
    if (!n || !n.viralRefId) continue;
    if (pid && String(n.baseProfileId || '').trim() !== pid) continue;
    const liveArr = Array.isArray(n.liveMedia) ? n.liveMedia : [];
    liveArr.forEach((lm, i) => {
      if (!lm || !lm.video || isRawExtFile(lm.video)) return;
      const idx = Number.isFinite(Number(lm.slideIndex)) ? Number(lm.slideIndex) : i;
      addSlide(n.viralRefId, `idx:${idx}`);
    });
  }
  return byCase;
}

function targetLiveIndicesForCase(caseObj) {
  const liveArr = Array.isArray(caseObj?.liveMedia) ? caseObj.liveMedia : [];
  const list = [];
  for (let i = 0; i < liveArr.length && list.length < 4; i += 1) {
    if (liveArr[i] && (liveArr[i].video || liveArr[i].isLive)) list.push(i);
  }
  return list.length > 0 ? list : [0];
}

// 统计指定商品已经「整套造完」的案例 ID（目标前 4 张实况已全部造齐才算造完；若某张原视频连续 ≥2 次触发即梦参数/生成永久失败，则自动跳过该坏张，防止死循环卡死无法进入巡检补新案例）
function permanentlyFailedSlidesByCase(state = {}, profileId = '') {
  const counts = new Map(); // `${vrId}::${idx}` -> failCount
  const pid = String(profileId || '').trim();
  for (const tk of (state.tasks || [])) {
    if (!tk || tk.command !== 'generate_image' || tk.status !== 'failed') continue;
    const refs = tk.contextRefs || {};
    if (refs.mode === 'assemble_note') continue;
    if (pid && refs.profileId && String(refs.profileId).trim() !== pid) continue;
    const vrId = String(refs.viralRefId || '').trim();
    if (!vrId) continue;
    const err = String(tk.error || '');
    if (!/fail_code=1001|VIDEO_GEN_FAILED|即梦视频生成失败或被拦截/i.test(err)) continue;
    const indices = Array.isArray(refs.replicateSelectedIndices) ? refs.replicateSelectedIndices : [];
    const doneKeys = new Set(Object.keys((tk.checkpoints && tk.checkpoints.completedLiveSlides) || {}).map(Number));
    for (const rawIdx of indices) {
      const idx = Number(rawIdx);
      if (!Number.isFinite(idx) || doneKeys.has(idx)) continue;
      const k = `${vrId}::${idx}`;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  const dead = new Map(); // vrId -> Set<idx>
  for (const [k, cnt] of counts.entries()) {
    if (cnt < 2) continue;
    const [vrId, idxStr] = k.split('::');
    if (!dead.has(vrId)) dead.set(vrId, new Set());
    dead.get(vrId).add(Number(idxStr));
  }
  return dead;
}

function completedLiveCaseIdsForProfile(state = {}, usableMediaAssets = [], profileId = '') {
  const byCase = generatedLiveSlidesByCaseForProfile(state, usableMediaAssets, profileId);
  const deadByCase = permanentlyFailedSlidesByCase(state, profileId);
  const done = new Set();
  for (const c of liveCasePool(state)) {
    if (!c || !c.id) continue;
    const targetIndices = targetLiveIndicesForCase(c);
    const haveSet = byCase.get(c.id);
    const deadSet = deadByCase.get(c.id);
    const hasAnyDone = Boolean(haveSet && haveSet.size > 0);
    const missing = targetIndices.filter((idx) => (
      !(haveSet && haveSet.has(`idx:${idx}`))
      && !(deadSet && deadSet.has(idx))
    ));
    if (missing.length === 0 && (hasAnyDone || (deadSet && deadSet.size >= targetIndices.length))) {
      done.add(c.id);
    }
  }
  return done;
}

function hasAnyWinner(state = {}) {
  return (state.raceMetrics || []).some((r) => (
    r && r.status !== '已下架' && isNoteMetric(r)
    && (Number(r.orders || 0) > 0 || (resolveMetricReach(r).reach >= 500 && (Number(r.likes || 0) + Number(r.saves || 0)) >= 20))
  ));
}

const HEAVY_TYPES = new Set(['sync_metrics', 'explore', 'evolve', 'generate_live', 'patrol']);

function dedupeAndCap(actions = [], { maxHeavy = 1, maxQueuedLive = 5 } = {}) {
  const seen = new Set();
  const out = [];
  let heavyCount = 0;
  let liveQueuedCount = 0;
  for (const a of actions) {
    if (!a || !a.type || a.type === 'publish') continue;
    const isLiveAct = a.type === 'explore' || a.type === 'generate_live';
    const key = isLiveAct ? `${a.type}:${a.profileId || ''}:${a.caseId || ''}` : a.type;
    if (seen.has(key)) continue;
    if (isLiveAct) {
      if (heavyCount > 0 && liveQueuedCount === 0) continue;
      if (liveQueuedCount >= maxQueuedLive) continue;
      if (liveQueuedCount === 0) heavyCount += 1;
      liveQueuedCount += 1;
    } else if (HEAVY_TYPES.has(a.type)) {
      if (heavyCount >= maxHeavy) continue;
      heavyCount += 1;
    }
    seen.add(key);
    out.push(a);
  }
  return out;
}

// 纯函数：给定状态与漏斗，输出本轮应执行的动作清单（永不含 publish）
export function planTick(rawState = {}, { funnel = null, mediaAssets = [], now = Date.now(), manual = false } = {}) {
  // 与前端读模型共用「启用平台」裁剪口径，禁止把已停用平台/已删除/已下架商品选进自动造 Live
  const state = scopeStateByPlatforms(rawState || {});
  const ap = state.autopilot || {};
  const profiles = (state.baseProfiles || []).filter(isActiveProfile);
  if (profiles.length === 0) return [{ type: 'waiting_product' }];
  if (hasWaitingAuth(state, { now })) return [{ type: 'wait_auth' }];
  const validProfileIds = new Set(profiles.map((p) => p.id));
  const usableMediaAssets = (mediaAssets || []).filter((m) => (
    m && (!m.baseProfileId || validProfileIds.has(m.baseProfileId))
  ));

  const activeTasks = (state.tasks || []).filter((t) => {
    if (!t || (t.status !== 'running' && t.status !== 'pending')) return false;
    const updated = taskTs(t);
    return !(updated > 0 && now - updated > ACTIVE_TASK_TTL_MS);
  });

  const fn = funnel || computeFunnel(state, undefined, now);
  const actions = [];

  // 轻动作：同案例原序优先 + 未当过封面的同源实况轮换裂变（封面严禁重复，内页可复用同案例素材，跨案例穿插防平台判重）
  const pendingNotes = (state.queue || []).filter((q) => (
    q && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && (q.contentType === 'note' || Boolean(q.noteId))
  ));
  const dailyNoteTarget = Math.max(1, Number(ap.dailyNoteTarget || 3));
  // 待发库存水位上限硬锁：积压达到 3 天发帖量时暂停继续造 Live/巡检/进化，避免无意义算力消耗与筛选积压
  const maxPendingNotes = Math.max(3, Number(ap.maxPendingNotes || dailyNoteTarget * 3));
  const backlogFull = pendingNotes.length >= maxPendingNotes;
  if (ap.autoAssembleNote !== false && pendingNotes.length < dailyNoteTarget) {
    const isRawExtCaseMedia = (m) => /^case_(?:xhs|dy)_/i.test(String(m?.video || m?.image || '').trim());
    const allOwnLive = usableMediaAssets.filter((m) => (
      m.mediaType === 'live'
      && m.sourceKind !== 'case'
      && m.sourceKind !== 'viral'
      && !isRawExtCaseMedia(m)
      && Boolean(m.baseProfileId)
      && validProfileIds.has(m.baseProfileId)
    ));
    const originKeyOf = (m) => {
      const vr = String(m?.sourceViralRefId || '').trim();
      if (vr) return `${m.baseProfileId}::vr:${vr}`;
      const sid = String(m?.sourceId || '').trim();
      if (sid) return `${m.baseProfileId}::note:${sid}`;
      return `${m.baseProfileId}::id:${String(m?.id || '')}`;
    };
    const isCoverEligibleSlide = (m) => {
      const vs = String(m?.viewSide || '').trim().toLowerCase();
      return vs !== 'front_screen' && vs !== 'side';
    };
    // 找出最近一篇待发笔记所属案例分组，尽量跨案例穿插，避免同账号连续两篇发内页相同的笔记
    const latestPendingNoteId = pendingNotes[0] ? String(pendingNotes[0].noteId || '') : '';
    const latestPendingNote = latestPendingNoteId
      ? (state.graphicNotes || []).find((n) => n && n.id === latestPendingNoteId)
      : null;
    const latestPendingVr = String(latestPendingNote?.viralRefId || '').trim();
    const latestPendingKey = (latestPendingNote && latestPendingVr)
      ? `${latestPendingNote.baseProfileId}::vr:${latestPendingVr}`
      : '';

    const caseById = new Map(liveCasePool(state).map((c) => [c.id, c]));
    const groupMap = new Map();
    for (const m of allOwnLive) {
      const gk = originKeyOf(m);
      if (!groupMap.has(gk)) groupMap.set(gk, []);
      groupMap.get(gk).push(m);
    }
    const eligibleGroups = [];
    for (const [key, rawItems] of groupMap.entries()) {
      // 同案例内按 slideIndex 去重（历史重复造过的多份 P1 只保留最新 1 份，防止同图塞进同一篇）
      const bySlideIdx = new Map();
      for (const item of rawItems) {
        const sIdx = Number.isFinite(Number(item.slideIndex)) ? Number(item.slideIndex) : 0;
        const prev = bySlideIdx.get(sIdx);
        if (!prev || String(item.createdAt || '') > String(prev.createdAt || '')) {
          bySlideIdx.set(sIdx, item);
        }
      }
      const items = [...bySlideIdx.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, item]) => item);
      // 整套齐备校验：
      // 1) 多图案例已有 ≥3 张同源实况（或 2 图案例齐 2 张）即可立刻组装，不再因缺第 4 张干等；仅 1 张时严禁提前组装，交给造 Live 补齐；
      // 2) 若原案例已从案例库删除（srcVrId 存在但 srcCase 为空）且仅剩 1 张孤立实况，也不再用「1张实况+产品主图」拼凑组装
      const srcVrId = String(items[0]?.sourceViralRefId || '').trim();
      const srcCase = srcVrId ? caseById.get(srcVrId) : null;
      const requiredSlides = srcCase
        ? Math.min(3, targetLiveIndicesForCase(srcCase).length)
        : (srcVrId ? 2 : 1);
      if (requiredSlides >= 2 && items.length < requiredSlides) continue;

      const slideCoverCnt = (x) => (x.coverCount !== undefined
        ? Number(x.coverCount || 0)
        : (items.length === 1 ? Number(x.usedCount || 0) : 0));
      const coverUsedCount = items.reduce((acc, x) => acc + slideCoverCnt(x), 0);
      const anyUsedCount = items.reduce((acc, x) => acc + Number(x.usedCount || 0), 0);
      const isNeverAssembled = coverUsedCount === 0 && anyUsedCount === 0;
      const unusedCoverSlides = items.filter((x) => slideCoverCnt(x) === 0 && isCoverEligibleSlide(x));
      if (!isNeverAssembled && unusedCoverSlides.length === 0) continue;
      // 首次组装：严格按案例原顺序 [P1, P2, P3, P4]；后续轮换：选下一张未当过封面且适合做封面的同源实况置顶，其余同案例实况作内页
      const coverSlide = isNeverAssembled
        ? (items.find((x) => slideCoverCnt(x) === 0) || items[0])
        : unusedCoverSlides[0];
      if (!coverSlide || slideCoverCnt(coverSlide) > 0) continue;
      const orderedSlides = isNeverAssembled
        ? items.slice(0, 4)
        : [coverSlide, ...items.filter((x) => x.id !== coverSlide.id)].slice(0, 4);
      eligibleGroups.push({
        key,
        profileId: items[0].baseProfileId,
        sourceViralRefId: srcVrId,
        isNeverAssembled,
        coverUsedCount,
        isMultiSet: items.length >= 2,
        sameAsLatestPending: Boolean(latestPendingKey && key === latestPendingKey),
        orderedSlides,
      });
    }
    eligibleGroups.sort((a, b) => {
      // 1) 优先未组装过原序的案例（先把所有案例的第 1 篇原序发完）
      if (a.isNeverAssembled !== b.isNeverAssembled) return a.isNeverAssembled ? -1 : 1;
      // 2) 优先跨案例穿插（避开刚组装的同一案例）
      if (a.sameAsLatestPending !== b.sameAsLatestPending) return a.sameAsLatestPending ? 1 : -1;
      // 3) 其次优先多图同源组套、再按已当封面次数少优先
      if (a.isMultiSet !== b.isMultiSet) return a.isMultiSet ? -1 : 1;
      return a.coverUsedCount - b.coverUsedCount;
    });

    if (eligibleGroups.length > 0) {
      const chosen = eligibleGroups[0];
      const refCase = (chosen.sourceViralRefId && liveCasePool(state).find((c) => c && c.id === chosen.sourceViralRefId))
        || leastUsedCase(state);
      actions.push({
        type: 'assemble_note',
        ids: chosen.orderedSlides.map((x) => x.id),
        profileId: chosen.profileId,
        viralRefId: refCase ? refCase.id : (chosen.sourceViralRefId || ''),
        assemblyStrategy: chosen.isNeverAssembled ? 'case_original_order' : 'case_cover_rotation',
      });
    } else {
      // 无任何未当过封面的实况时，允许 0 积分复用本品已验证赢家实况（且当前待发池尚未包含该视频），由大模型换新标题/新正文角度二次组装
      const pendingNoteIds = new Set(pendingNotes.map((q) => q.noteId).filter(Boolean));
      const pendingVideos = new Set();
      for (const n of (state.graphicNotes || [])) {
        if (!n || !pendingNoteIds.has(n.id)) continue;
        for (const lm of (n.liveMedia || [])) {
          if (lm && lm.video) pendingVideos.add(String(lm.video));
        }
      }
      const winnerOwnLive = allOwnLive.filter((m) => (
        m.rsiStatus === 'winner'
        && (!m.video || !pendingVideos.has(String(m.video)))
      ));
      if (winnerOwnLive.length > 0) {
        const chosenProfileId = winnerOwnLive[0].baseProfileId;
        const ownSiblings = usableMediaAssets.filter((m) => (
          m.sourceKind !== 'case'
          && m.sourceKind !== 'viral'
          && m.baseProfileId === chosenProfileId
          && (m.mediaType === 'live' || m.mediaType === 'image')
          && m.id !== winnerOwnLive[0].id
        ));
        const refCase = leastUsedCase(state);
        actions.push({
          type: 'assemble_note',
          ids: [winnerOwnLive[0].id, ...ownSiblings.slice(0, 5).map((x) => x.id)],
          profileId: chosenProfileId,
          viralRefId: refCase ? refCase.id : '',
          reuseWinner: true,
        });
      }
    }
  }

  // 有后台重任务运行中时，不阻断上面的轻动作「自动组装图文」；若已在排队中的造 Live 任务未达到今日剩余排期上限，也可补排后续案例进队列排队（单并发串行执行）
  const activeLiveTasks = activeTasks.filter((t) => (
    t && t.command === 'generate_image' && !(t.contextRefs && t.contextRefs.mode === 'assemble_note')
  ));
  const activeOtherHeavyTasks = activeTasks.filter((t) => (
    t && !(t.command === 'generate_image' && !(t.contextRefs && t.contextRefs.mode === 'assemble_note'))
    && !(t.command === 'generate_image' && t.contextRefs && t.contextRefs.mode === 'assemble_note')
  ));
  const inFlightCaseIds = new Set(
    activeLiveTasks.map((t) => String(t.contextRefs?.viralRefId || '').trim()).filter(Boolean),
  );
  if (activeOtherHeavyTasks.length > 0 && !manual) {
    return actions.length > 0 ? actions : [{ type: 'monitoring', activeCount: activeTasks.length }];
  }

  // 重动作优先级 1：数据同步（只看 lastMetricsSyncAt，不受 lastTickAt 与库存水位影响）
  const publishedNotes = (state.raceMetrics || []).filter((r) => r && r.status !== '已下架' && isNoteMetric(r));
  if (activeLiveTasks.length === 0 && publishedNotes.length > 0 && syncDue(ap, now)) {
    actions.push({ type: 'sync_metrics' });
  }

  const targetProf = leastCoveredProfile(state, now);
  const targetGap = targetProf ? diagnoseLiveMatrixGap(usableMediaAssets, targetProf.id) : null;
  // 严格过滤掉素材库中已为该商品整套造齐的案例 + 当前已在队列中运行/排队的案例
  const alreadyDoneCases = targetProf ? completedLiveCaseIdsForProfile(state, usableMediaAssets, targetProf.id) : new Set();
  const excludedForNewQueue = new Set([...alreadyDoneCases, ...inFlightCaseIds]);
  const slidesByCase = targetProf ? generatedLiveSlidesByCaseForProfile(state, usableMediaAssets, targetProf.id) : new Map();
  const pickedFreshCase = leastUsedCase(state, {
    preferPattern: targetGap ? targetGap.casePattern : null,
    excludeIds: excludedForNewQueue,
  });

  // 重动作优先级 2：若案例池不足 3 个，或当前所有案例都已造完（且无在跑造 Live），自动巡检补充新案例
  const cases = liveCasePool(state);
  const dailyLiveTarget = Math.max(1, Number(ap.dailyLiveTarget || 6));
  const genToday = todayLiveCount(usableMediaAssets, now);
  const remainingLiveBudget = Math.max(0, dailyLiveTarget - genToday - activeLiveTasks.length);
  const needMoreCases = cases.length < 3 || (!pickedFreshCase && activeLiveTasks.length === 0 && targetProf && genToday < dailyLiveTarget);
  if (activeLiveTasks.length === 0 && !backlogFull && ap.autoPatrol !== false && needMoreCases) {
    actions.push({
      type: 'patrol',
      limit: cases.length < 3 ? 3 : 5,
      reason: !pickedFreshCase && cases.length >= 3 ? 'existing_cases_exhausted' : 'low_case_pool',
    });
  }

  // 重动作优先级 3：将今日剩余未造完的实况案例预排进单并发队列（最多同时排队 5 个，直观看到今日待完成清单，runner 严格 1 个接 1 个串行执行）
  const maxQueueBatch = Math.min(5 - activeLiveTasks.length, remainingLiveBudget);
  if (!backlogFull && ap.autoGenerateLive !== false && targetProf && pickedFreshCase && maxQueueBatch > 0) {
    const perf = buildComboPerformance(state);
    const hasPerf = perf.proven.length > 0 || perf.variant.length > 0;
    const quota = computeOrderQuota(dailyLiveTarget);
    const localExcluded = new Set(excludedForNewQueue);
    for (let qi = 0; qi < maxQueueBatch; qi += 1) {
      const nextCase = qi === 0
        ? pickedFreshCase
        : leastUsedCase(state, { preferPattern: targetGap ? targetGap.casePattern : null, excludeIds: localExcluded });
      if (!nextCase) break;
      let genProf = targetProf;
      let genCase = nextCase;
      let quotaTier = 'explore';
      const findPair = (list = []) => {
        for (const c of list) {
          const prof = profiles.find((p) => p && p.id === c.profileId);
          if (!prof) continue;
          const kase = (state.viralRefs || []).find((v) => v && v.id === c.caseId && (v.hasLivePhoto || (Array.isArray(v.liveMedia) && v.liveMedia.some((m) => m && m.video))))
            || nextCase;
          if (kase) return { prof, kase, combo: c };
        }
        return null;
      };
      if (hasPerf) {
        const slot = Math.min(genToday + qi, dailyLiveTarget - 1);
        if (slot < quota.proven) {
          quotaTier = 'proven';
          const pick = findPair(perf.proven);
          if (pick) { genProf = pick.prof; genCase = pick.kase; }
        } else if (slot < quota.proven + quota.variant) {
          quotaTier = 'variant';
          const pick = findPair(perf.proven) || findPair(perf.variant);
          if (pick) {
            genProf = pick.prof;
            const usedCases = completedLiveCaseIdsForProfile(state, usableMediaAssets, pick.prof.id);
            const altCase = liveCasePool(state)
              .filter((v) => v && v.id !== pick.combo.caseId && !usedCases.has(v.id) && !localExcluded.has(v.id))[0];
            genCase = altCase || nextCase;
          }
        } else {
          quotaTier = 'explore';
        }
      }
      localExcluded.add(genCase.id);
      const legacyType = (fn.bottleneck === 'exposure' || !hasAnyWinner(state)) ? 'explore' : 'generate_live';
      const actionType = hasPerf ? (quotaTier === 'explore' ? 'explore' : 'generate_live') : legacyType;
      const genGap = diagnoseLiveMatrixGap(usableMediaAssets, genProf.id);
      const doneSlidesForGenCase = (genProf.id === targetProf.id ? slidesByCase : generatedLiveSlidesByCaseForProfile(state, usableMediaAssets, genProf.id)).get(genCase.id);
      const targetIndicesForGen = targetLiveIndicesForCase(genCase);
      const missingIndicesForGen = doneSlidesForGenCase
        ? targetIndicesForGen.filter((idx) => !doneSlidesForGenCase.has(`idx:${idx}`))
        : targetIndicesForGen;
      const replicateIndices = missingIndicesForGen.length > 0 ? missingIndicesForGen : targetIndicesForGen;
      actions.push({
        type: actionType,
        profileId: genProf.id,
        caseId: genCase.id,
        replicateIndices,
        matrixGap: {
          gapKey: genGap.gapKey,
          gapLabel: genGap.gapLabel,
          motionHint: genGap.motionHint,
        },
        ...(hasPerf ? { quotaTier, quota } : {}),
      });
    }
  }

  // 重动作优先级 4：赢家 / 相对赢家单变量进化（仅存在活跃赢家且无活跃造 Live 且待发库存未满时派发）
  if (activeLiveTasks.length === 0 && !backlogFull && ap.autoEvolve !== false && hasAnyWinner(state)) {
    actions.push({ type: 'evolve', bottleneck: fn.bottleneck || '' });
  }

  const finalActions = dedupeAndCap(actions, { maxHeavy: 1, maxQueuedLive: 5 });
  if (finalActions.length === 0 && activeTasks.length > 0 && !manual) {
    return [{ type: 'monitoring', activeCount: activeTasks.length }];
  }
  return finalActions;
}

export async function executeActions(actions = [], { state, service, runner } = {}) {
  const scoped = scopeStateByPlatforms(state || {});
  const activeProfiles = activeAutopilotProfiles(scoped);
  const activeCases = liveCasePool(scoped);
  const actionsTaken = [];
  for (const act of actions) {
    if (act.type === 'assemble_note') {
      const asm = (runner && typeof runner.composeAndAssembleLiveNote === 'function')
        ? await runner.composeAndAssembleLiveNote({
          ids: act.ids,
          profileId: act.profileId,
          viralRefId: act.viralRefId || '',
          assemblyStrategy: act.assemblyStrategy || '',
          recordTask: true,
        })
        : service.assembleNoteFromMedia({ ids: act.ids, profileId: act.profileId });
      if (asm && asm.ok && asm.note) {
        const engineTag = asm.copyEngine === 'dsh_llm' ? '大模型爆款文案自动组装实况图文' : '本品原创自动组装实况图文';
        actionsTaken.push(`${engineTag}「${asm.note.title}」进入待发布`);
      }
    } else if (act.type === 'sync_metrics') {
      if (runner && typeof runner.startTaskAsync === 'function') {
        const enabledPlats = listEnabledPlatforms(scoped);
        const platLabel = enabledPlats.length > 0 ? enabledPlats.map((p) => p.label).join('/') : '全渠道';
        const onlyPlatId = enabledPlats.length === 1 ? enabledPlats[0].id : '';
        const syncTask = service.dispatchTask({
          command: 'fetch_metrics',
          prompt: `自动驾驶定时抓取${platLabel}图文曝光与出单数据`,
          contextRefs: { contentType: 'note', ...(onlyPlatId ? { platform: onlyPlatId } : {}) },
        });
        runner.startTaskAsync(syncTask.taskId);
        actionsTaken.push(`已派发${platLabel}图文数据自动同步`);
      }
    } else if (act.type === 'patrol') {
      if (runner && typeof runner.patrolXhsCases === 'function') {
        try {
          const pRes = await runner.patrolXhsCases({ limit: act.limit || 3 });
          if (pRes && pRes.ok && Number(pRes.addedCount || 0) > 0) {
            actionsTaken.push(`自动巡检新增 ${pRes.addedCount} 个小红书高赞实况案例`);
          }
        } catch {}
      }
    } else if (act.type === 'explore' || act.type === 'generate_live') {
      if (runner && typeof runner.startTaskAsync === 'function') {
        const targetProf = activeProfiles.find((p) => p && p.id === act.profileId) || null;
        const pickedCase = activeCases.find((v) => v && v.id === act.caseId) || null;
        if (targetProf && pickedCase) {
          const tag = act.type === 'explore' ? '冷启动探索' : '日目标造 Live';
          const gapLabel = act.matrixGap && act.matrixGap.gapLabel ? `（${act.matrixGap.gapLabel}）` : '';
          // 复刻案例全部未造过的实况配图（上限 4 张；若历史只造过 P1 则自动补齐剩余 [1,2,3]）
          const selectedIndices = (Array.isArray(act.replicateIndices) && act.replicateIndices.length > 0)
            ? act.replicateIndices
            : targetLiveIndicesForCase(pickedCase);
          const genTask = service.dispatchTask({
            command: 'generate_image',
            prompt: `自动驾驶${tag}${gapLabel}：整套复刻爆款实况「${pickedCase.title || pickedCase.id}」（${selectedIndices.length} 张）为「${targetProf.shortTitle || targetProf.title}」换产品 0积分造 Live`,
            contextRefs: {
              contentType: 'note',
              profileId: targetProf.id,
              viralRefId: pickedCase.id,
              isReplicateModal: true,
              replicateOutputMode: 'live',
              replicateSelectedIndices: selectedIndices,
              onlyGeneratedSlides: true,
              assetOnly: true,
              enableLivePhoto: true,
              livePhotoMode: 'ai',
              liveReplicateEditMode: 'product_only',
              ...(act.matrixGap && act.matrixGap.motionHint ? { liveMotionPrompt: act.matrixGap.motionHint } : {}),
              jimengVideoModel: state.modelConfig?.videoModel || 'dreamina_seedance_40_vision',
              jimengVideoResolution: state.modelConfig?.videoResolution || '720p',
              enableUnlimited: true,
            },
          });
          runner.startTaskAsync(genTask.taskId);
          actionsTaken.push(`已派发${tag}任务（${genTask.taskId.slice(0, 12)}）`);
        }
      }
    } else if (act.type === 'evolve') {
      if (runner && typeof runner.runAutoRsiEvolution === 'function') {
        try {
          const ev = await runner.runAutoRsiEvolution({ maxTasks: 1, autoStart: true, bottleneck: act.bottleneck || '' });
          const cnt = Array.isArray(ev?.dispatchedTasks) ? ev.dispatchedTasks.length : 0;
          if (ev && ev.ok && cnt > 0) {
            actionsTaken.push(`自动触发赢家单变量进化（新增 ${cnt} 项任务）`);
          }
        } catch {}
      }
    }
  }
  return actionsTaken;
}

export function describePlannedActions(state = {}, actions = [], { now = Date.now() } = {}) {
  const profiles = Array.isArray(state.baseProfiles) ? state.baseProfiles : [];
  const virals = Array.isArray(state.viralRefs) ? state.viralRefs : [];
  const map = {
    assemble_note: (a) => {
      const p = profiles.find((x) => x && x.id === a.profileId);
      return {
        type: a.type,
        ruleKey: 'autoAssembleNote',
        title: a.reuseWinner ? '赢家实况二次换文案组装' : 'AI 爆款文案组装本品实况图文',
        detail: a.reuseWinner
          ? `0 积分复用商品「${(p && (p.shortTitle || p.title) || '').slice(0, 14) || '当前商品'}」赢家原创实况，由大模型换新标题/正文角度二次组装`
          : `结合案例与商品「${(p && (p.shortTitle || p.title) || '').slice(0, 16) || '当前商品'}」生成原创文案，再从 ${(a.ids || []).length} 条本品原创实况中择优配图`,
        checked: true,
      };
    },
    sync_metrics: () => {
      let platText = '已启用平台';
      try {
        const enabled = listEnabledPlatforms(state);
        if (enabled.length > 0) platText = enabled.map((p) => p.label).join('与');
      } catch {}
      return {
        type: 'sync_metrics',
        ruleKey: 'autoSyncMetrics',
        title: `同步${platText}数据`,
        detail: `抓取${platText}已发图文的曝光、点击与出单数据`,
        checked: true,
      };
    },
    patrol: (a) => ({
      type: 'patrol',
      ruleKey: 'autoPatrol',
      title: '巡检高赞实况案例',
      detail: `自动采集最多 ${a.limit || 3} 个小红书高互动实况对标案例`,
      checked: true,
    }),
    explore: (a) => {
      const p = profiles.find((x) => x && x.id === a.profileId);
      const v = virals.find((x) => x && x.id === a.caseId);
      const gapTxt = a.matrixGap && a.matrixGap.gapLabel ? ` · ${a.matrixGap.gapLabel}` : '';
      return {
        type: a.type,
        ruleKey: 'autoGenerateLive',
        title: '0 积分复刻爆款封面造 Live',
        detail: `商品「${(p && (p.shortTitle || p.title) || '').slice(0, 14) || '默认'}」× 案例封面「${(v && v.title || '').slice(0, 14) || '实况案例'}」${gapTxt} · 仅换产品（0积分）`,
        checked: true,
      };
    },
    generate_live: (a) => {
      const p = profiles.find((x) => x && x.id === a.profileId);
      const v = virals.find((x) => x && x.id === a.caseId);
      const gapTxt = a.matrixGap && a.matrixGap.gapLabel ? ` · ${a.matrixGap.gapLabel}` : '';
      return {
        type: a.type,
        ruleKey: 'autoGenerateLive',
        title: '0 积分复刻爆款封面造 Live',
        detail: `商品「${(p && (p.shortTitle || p.title) || '').slice(0, 14) || '默认'}」× 案例封面「${(v && v.title || '').slice(0, 14) || '实况案例'}」${gapTxt} · 仅换产品（0积分）`,
        checked: true,
      };
    },
    evolve: () => ({
      type: 'evolve',
      ruleKey: 'autoEvolve',
      title: '赢家单变量进化',
      detail: '基于绝对赢家或相对赢家生成 1 篇单变量变体（0 积分优先）',
      checked: true,
    }),
    wait_auth: () => {
      const authTask = getActiveWaitingAuthTask(state, { now });
      const ap = (authTask && authTask.authPrompt && typeof authTask.authPrompt === 'object') ? authTask.authPrompt : {};
      let loginPages = [];
      try {
        loginPages = listEnabledPlatforms(state)
          .map((p) => ({ id: p.id, label: p.label, loginUrl: String(p.loginUrl || '').trim() }))
          .filter((p) => p.loginUrl);
      } catch { loginPages = []; }
      const refs = (authTask && authTask.contextRefs) || {};
      const wantPlat = String(refs.publishPlatform || refs.syncPlatform || refs.platform || '').toLowerCase();
      const defaultPage = loginPages.find((p) => p.id === wantPlat) || loginPages[0] || null;
      return {
        type: 'wait_auth',
        ruleKey: '',
        title: '检测到浏览器登录失效',
        detail: ap.reason || '需先完成扫码登录，本次不会自动派发任务',
        checked: false,
        readonly: true,
        auth: {
          taskId: authTask ? String(authTask.taskId || '') : '',
          command: authTask ? String(authTask.command || '') : '',
          reason: String(ap.reason || '浏览器登录失效，请完成扫码登录'),
          authUrl: String(ap.authUrl || (defaultPage && defaultPage.loginUrl) || 'https://fxg.jinritemai.com/login/common').trim(),
          authImage: String(ap.authImage || '').trim(),
          qrDetected: Boolean(ap.qrDetected),
          capturedAt: String(ap.capturedAt || (authTask && authTask.updatedAt) || ''),
          loginPages,
        },
      };
    },
    waiting_product: () => ({
      type: 'waiting_product',
      ruleKey: '',
      title: '暂无商品档案',
      detail: '需先上传首个产品实拍底图',
      checked: false,
      readonly: true,
    }),
  };
  return (actions || []).map((a) => (map[a.type] ? map[a.type](a) : {
    type: a.type,
    ruleKey: '',
    title: a.type,
    detail: '',
    checked: true,
  }));
}

export function createAutopilotRunner({ store, service, runner = null } = {}) {
  let running = false;

  function scopedRuntimeState() {
    const st = scopeStateByPlatforms(store.read());
    const profiles = (st.baseProfiles || []).filter(isActiveProfile);
    const validIds = new Set(profiles.map((p) => p.id));
    const mediaAssets = service.listMediaAssets(st).filter((m) => (
      m && (!m.baseProfileId || validIds.has(m.baseProfileId))
    ));
    return { st, mediaAssets };
  }

  function previewAutopilotTick() {
    const ap = service.getAutopilotState();
    const { st, mediaAssets } = scopedRuntimeState();
    const now = Date.now();
    const funnel = computeFunnel(st, undefined, now);
    const rawActions = planTick(st, { funnel, mediaAssets, now, manual: true });
    const actions = describePlannedActions(st, rawActions, { now });
    const rules = [
      { key: 'autoSyncMetrics', label: '定时同步曝光与出单数据', enabled: ap.autoSyncMetrics !== false },
      { key: 'autoAssembleNote', label: '0 积分自动组装待发实况图文', enabled: ap.autoAssembleNote !== false },
      { key: 'autoGenerateLive', label: `0 积分自动造 Live（日目标 ${ap.dailyLiveTarget} 条）`, enabled: ap.autoGenerateLive !== false },
      { key: 'autoPatrol', label: '案例不足时巡检小红书高赞实况', enabled: ap.autoPatrol !== false },
      { key: 'autoEvolve', label: '赢家 / 相对赢家单变量自动进化', enabled: ap.autoEvolve !== false },
    ];
    return {
      ok: true,
      autopilot: ap,
      funnel,
      actions,
      rules,
    };
  }

  async function runAutopilotTick({ manual = false, allowedTypes = null } = {}) {
    if (running) {
      return { ok: true, skipped: true, reason: '巡航周期正在执行中', autopilot: service.getAutopilotState() };
    }
    running = true;
    try {
      const ap = service.getAutopilotState();
      const { st, mediaAssets } = scopedRuntimeState();
      const now = Date.now();
      const nowStr = new Date(now).toISOString();
      const nextStr = ap.enabled ? new Date(now + ap.intervalMin * 60000).toISOString() : '';

      const funnel = computeFunnel(st, undefined, now);
      let actions = planTick(st, { funnel, mediaAssets, now, manual });
      if (Array.isArray(allowedTypes)) {
        const allowSet = new Set(allowedTypes.map((x) => String(x || '').trim()));
        actions = actions.filter((a) => a && (a.type === 'wait_auth' || a.type === 'waiting_product' || a.type === 'monitoring' || allowSet.has(a.type)));
      }

      if (actions.length === 1 && actions[0].type === 'waiting_product') {
        const updated = service.appendAutopilotFeed({
          stage: 'check',
          status: 'warn',
          msg: '暂无产品档案，等待上传首个产品实拍底图',
          currentStage: 'waiting_human',
          currentStatusText: '等待人工上传首个产品实拍图',
          lastTickAt: nowStr,
          nextTickAt: nextStr,
        });
        return { ok: true, action: 'waiting_product', actions, autopilot: updated };
      }

      if (actions.length === 1 && actions[0].type === 'wait_auth') {
        const updated = service.appendAutopilotFeed({
          stage: 'check',
          status: 'warn',
          msg: '检测到浏览器登录失效，暂停自动派发，等待扫码恢复',
          currentStage: 'waiting_auth',
          currentStatusText: '等待扫码登录以恢复自动驾驶',
          lastTickAt: nowStr,
          nextTickAt: nextStr,
        });
        return { ok: true, action: 'wait_auth', actions, autopilot: updated };
      }

      if (actions.length === 1 && actions[0].type === 'monitoring') {
        const updated = service.appendAutopilotFeed({
          stage: 'monitor',
          status: 'info',
          msg: `检测到 ${actions[0].activeCount} 个后台任务执行中，本次巡航保持监控不重复派发`,
          currentStage: 'monitoring',
          currentStatusText: `后台执行中（${actions[0].activeCount} 个任务）`,
          lastTickAt: nowStr,
          nextTickAt: nextStr,
        });
        return { ok: true, action: 'monitoring_active_tasks', actions, autopilot: updated };
      }

      const actionsTaken = await executeActions(actions, { state: st, service, runner });
      const pendingNotes = (st.queue || []).filter((q) => (
        q && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && (q.contentType === 'note' || Boolean(q.noteId))
      ));
      const dailyNoteTarget = Math.max(1, Number(ap.dailyNoteTarget || 3));
      const maxPendingNotes = Math.max(3, Number(ap.maxPendingNotes || dailyNoteTarget * 3));
      const summaryMsg = actionsTaken.length > 0
        ? actionsTaken.join('；')
        : (pendingNotes.length >= maxPendingNotes
          ? `待发库存已满（${pendingNotes.length} 篇 ≥ 上限 ${maxPendingNotes} 篇），已暂停继续造 Live，请优先发布消化`
          : `巡航完成：资产与待发队列正常（待发 ${pendingNotes.length} 篇），持续监控中`);

      const updated = service.appendAutopilotFeed({
        stage: actionsTaken.length > 0 ? 'execute' : 'monitor',
        status: 'ok',
        msg: summaryMsg,
        currentStage: ap.enabled ? 'monitoring' : 'idle',
        currentStatusText: ap.enabled
          ? `自动驾驶运行中 · ${actionsTaken.length > 0 ? actionsTaken[0] : `每 ${ap.intervalMin} 分钟自动巡航`}`
          : `已完成单次巡航 · ${actionsTaken.length > 0 ? actionsTaken[0] : '系统健康'}`,
        lastTickAt: nowStr,
        nextTickAt: nextStr,
      });
      return { ok: true, actions, actionsTaken, autopilot: updated };
    } finally {
      running = false;
    }
  }

  return { runAutopilotTick, previewAutopilotTick };
}
