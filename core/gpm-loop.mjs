// 0-Token Minimal Content Loop Engine (GPM single metric + Winner Registry + Single-Variable Variant Stop-Loss).
// Pure deterministic functions with zero external dependencies and zero LLM calls.

export const VARIANT_AXES = [
  { key: 'hook', label: '开头钩子', desc: '锁死选题×卖点，只换封面/前3秒情绪反差钩子' },
  { key: 'visual', label: '画面风格', desc: '锁死选题×卖点与故事内核，只换拍摄场景/景别/光影' },
  { key: 'structure', label: '文案结构', desc: '锁死选题×卖点与画面风格，只换 KOC 讲述节奏与句式结构' },
];

export const VARIANT_AXIS_MAP = Object.fromEntries(VARIANT_AXES.map((a) => [a.key, a]));

export const DEFAULT_GPM_CONFIG = {
  exposureThreshold: 1000,
  observeMaxDays: 3,
  windowDays: 14,
  maxVariantsPerWinner: 5,
  consecutiveLossStop: 2,
  winCountReviewThreshold: 3,
  cardWinnersMigrateThreshold: 5,
};

export function normalizeVariantAxis(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'hook' || s === '开头钩子' || s === '钩子') return 'hook';
  if (s === 'visual' || s === '画面风格' || s === '画面') return 'visual';
  if (s === 'structure' || s === '文案结构' || s === '文案') return 'structure';
  return '';
}

export function variantAxisLabel(axis = '') {
  const norm = normalizeVariantAxis(axis);
  return VARIANT_AXIS_MAP[norm]?.label || '';
}

function round2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 100) / 100;
}

function median(values = []) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return 0;
  const mid = Math.floor(nums.length / 2);
  if (nums.length % 2 === 1) return round2(nums[mid]);
  return round2((nums[mid - 1] + nums[mid]) / 2);
}

export function resolveMetricGmv(metric = {}) {
  const explicit = Number(metric?.gmv);
  if (Number.isFinite(explicit) && explicit > 0) return round2(explicit);
  const orders = Math.max(0, Number(metric?.orders || 0));
  const price = Math.max(0, Number(metric?.price || 0));
  return round2(orders * price);
}

// 统一「有效触达」口径：优先真实曝光；曝光缺失时以千帆观看 browse 作为代理指标，绝不把两者相加。
export function resolveMetricReach(metric = {}) {
  const exposure = Math.max(0, Number(metric?.exposure || 0));
  const browse = Math.max(0, Number(metric?.browse || 0));
  if (exposure > 0) return { reach: exposure, exposure, browse, isProxy: false };
  if (browse > 0) return { reach: browse, exposure, browse, isProxy: true };
  return { reach: 0, exposure, browse, isProxy: false };
}

export function resolveMetricGpm(metric = {}) {
  const { reach } = resolveMetricReach(metric);
  if (reach <= 0) return 0;
  const gmv = resolveMetricGmv(metric);
  if (gmv <= 0) return 0;
  return round2((gmv / reach) * 1000);
}

export function buildComboKey({ baseProfileId = '', topic = '', sellingPoint = '', sceneId = '', sceneName = '' } = {}) {
  const pid = String(baseProfileId || '').trim() || 'unknown';
  const sp = String(sellingPoint || '').trim().replace(/\s+/g, '') || '默认卖点';
  const sc = String(sceneId || topic || sceneName || '').trim().replace(/\s+/g, '') || '默认选题';
  return `${pid}::${sp}::${sc}`;
}

// 订单导向 70/20/10 配额（无历史业绩样本时调用方自行退化为平均轮转）
export function computeOrderQuota(total = 1) {
  const t = Math.max(1, Math.round(Number(total) || 1));
  const explore = Math.min(t, Math.max(1, Math.round(t * 0.1)));
  const variant = Math.min(t - explore, Math.max(0, Math.round(t * 0.2)));
  const proven = Math.max(0, t - explore - variant);
  return { total: t, proven, variant, explore };
}

// 按「商品 × 场景/母题」汇总历史出单/GPM/触达，用于 70/20/10 配额排序
export function buildComboPerformance(state = {}) {
  const notes = Array.isArray(state.graphicNotes) ? state.graphicNotes : [];
  const races = Array.isArray(state.raceMetrics) ? state.raceMetrics : [];
  const noteById = new Map(notes.filter(Boolean).map((n) => [n.id, n]));
  const byCombo = new Map();
  for (const r of races) {
    if (!r || r.status === '已下架') continue;
    const n = r.noteId ? noteById.get(r.noteId) : null;
    if (!n && r.contentType !== 'note' && !r.noteId && !r.douyinNoteId && !r.xhsNoteId) continue;
    const profileId = String((n && n.baseProfileId) || r.baseProfileId || '').trim();
    if (!profileId) continue;
    const sceneId = String((n && n.sceneId) || r.sceneId || '').trim();
    const comboTopic = String(r.topic || (n && n.title) || '').trim();
    const comboKey = `${profileId}::${sceneId || String(r.contentAngle || (n && n.contentAngle) || '').trim() || comboTopic.slice(0, 16)}`;
    const reachInfo = resolveMetricReach(r);
    const prev = byCombo.get(comboKey) || {
      comboKey,
      profileId,
      caseId: String((n && n.viralRefId) || '').trim(),
      sceneId,
      topic: comboTopic,
      sellingPoint: String(r.sellingPoint || '').trim(),
      orders: 0,
      gmv: 0,
      reach: 0,
      clicks: 0,
      notes: 0,
    };
    prev.orders += Math.max(0, Number(r.orders || 0));
    prev.gmv += resolveMetricGmv(r);
    prev.reach += reachInfo.reach;
    prev.clicks += Math.max(0, Number(r.clicks || 0));
    prev.notes += 1;
    if (!prev.caseId && n && n.viralRefId) prev.caseId = String(n.viralRefId).trim();
    byCombo.set(comboKey, prev);
  }
  const all = [...byCombo.values()].map((c) => ({
    ...c,
    gpm: c.reach > 0 ? round2((c.gmv / c.reach) * 1000) : 0,
    ctr: c.reach > 0 ? round2((c.clicks / c.reach) * 100) / 100 : 0,
  }));
  const proven = all
    .filter((c) => c.orders > 0 || c.gpm > 0)
    .sort((a, b) => (b.orders - a.orders) || (b.gpm - a.gpm) || (b.reach - a.reach));
  const variant = all
    .filter((c) => !(c.orders > 0 || c.gpm > 0) && (c.clicks >= 10 || c.reach >= 300 || c.ctr >= 0.01))
    .sort((a, b) => (b.reach - a.reach) || (b.clicks - a.clicks));
  return { all, proven, variant };
}

function isWithinWindowDays(isoOrDate, windowDays = 14, nowMs = Date.now()) {
  if (!isoOrDate) return true;
  const parsed = Date.parse(String(isoOrDate));
  if (!Number.isFinite(parsed)) return true;
  return (nowMs - parsed) <= windowDays * 24 * 60 * 60 * 1000;
}

/**
 * 账号均值 = 近 14 天所有曝光达标内容的 GPM 平均值；
 * 冷启动前两周无足够达标样本时，用当批有效内容中位数代替。
 */
export function computeAccountGpmBaseline(raceMetrics = [], opts = {}) {
  const cfg = { ...DEFAULT_GPM_CONFIG, ...opts };
  const nowMs = Number(opts.nowMs || Date.now());
  const list = Array.isArray(raceMetrics) ? raceMetrics : [];

  const qualified14d = list.filter((m) => (
    m
    && m.status !== '已下架'
    && resolveMetricReach(m).reach >= cfg.exposureThreshold
    && isWithinWindowDays(m.updatedAt || m.createdAt, cfg.windowDays, nowMs)
  ));

  const qualified14dGpms = qualified14d.map((m) => resolveMetricGpm(m));
  const positive14d = qualified14dGpms.filter((g) => g > 0);
  if (qualified14d.length >= 3 && positive14d.length > 0) {
    const sum = qualified14dGpms.reduce((acc, g) => acc + g, 0);
    return {
      baselineGpm: round2(sum / qualified14d.length),
      mode: 'mean_14d',
      modeLabel: '近14天均值',
      sampleCount: qualified14d.length,
      exposureThreshold: cfg.exposureThreshold,
    };
  }

  // 冷启动回退：优先用当批曝光达标内容的中位数（非零优先）；若全未破千次曝光则用已出单样本中位数
  const allQualified = list
    .filter((m) => m && m.status !== '已下架' && resolveMetricReach(m).reach >= cfg.exposureThreshold)
    .map((m) => resolveMetricGpm(m));
  const positiveQualified = allQualified.filter((g) => g > 0);
  if (positiveQualified.length > 0) {
    return {
      baselineGpm: median(allQualified.length >= 2 ? allQualified : positiveQualified),
      mode: 'median_coldstart',
      modeLabel: '冷启动中位数',
      sampleCount: allQualified.length,
      exposureThreshold: cfg.exposureThreshold,
    };
  }

  const orderSamples = list
    .filter((m) => m && m.status !== '已下架' && Number(m.orders || 0) > 0 && resolveMetricReach(m).reach > 0)
    .map((m) => resolveMetricGpm(m))
    .filter((g) => g > 0);
  if (orderSamples.length > 0) {
    return {
      baselineGpm: median(orderSamples),
      mode: 'median_coldstart',
      modeLabel: '冷启动中位数',
      sampleCount: orderSamples.length,
      exposureThreshold: cfg.exposureThreshold,
    };
  }

  return {
    baselineGpm: 0,
    mode: 'coldstart_empty',
    modeLabel: '冷启动待破零',
    sampleCount: 0,
    exposureThreshold: cfg.exposureThreshold,
  };
}

/**
 * 单指标 GPM 4 态判定：待观察 / 输 / 赢 / 强赢（+ 已下架）
 * 严格防护冷启动 0 单边界：GPM === 0 绝不判赢。
 */
export function evaluateGpmVerdict(metric = {}, baselineObj = null, opts = {}) {
  const cfg = { ...DEFAULT_GPM_CONFIG, ...opts };
  const reachInfo = resolveMetricReach(metric);
  const exposure = reachInfo.reach;
  const reachLabel = reachInfo.isProxy ? '观看(代理)' : '曝光';
  const clicks = Math.max(0, Number(metric?.clicks || 0));
  const orders = Math.max(0, Number(metric?.orders || 0));
  const daysOnline = Math.max(0, Number(metric?.daysOnline ?? metric?.daysZeroExposure ?? 0));
  const gmv = resolveMetricGmv(metric);
  const gpm = resolveMetricGpm(metric);
  const baselineGpm = Math.max(0, Number(baselineObj?.baselineGpm ?? baselineObj ?? 0));
  const reachMeta = { reach: exposure, reachIsProxy: reachInfo.isProxy };
  const likes = Math.max(0, Number(metric?.likes || 0));
  const saves = Math.max(0, Number(metric?.saves || 0));
  const comments = Math.max(0, Number(metric?.comments || 0));
  const shares = Math.max(0, Number(metric?.shares || 0));
  const daysZeroExposure = Math.max(0, Number(metric?.daysZeroExposure || 0));
  const metricDataObserved = Boolean(
    String(metric?.metricsSyncedAt || '').trim()
    || exposure > 0
    || clicks > 0
    || orders > 0
    || gmv > 0
    || likes > 0
    || saves > 0
    || comments > 0
    || shares > 0
    || daysZeroExposure > 0
  );
  const engagement = likes + saves * 2 + comments * 2 + shares * 3;
  const engagementRate = exposure > 0 ? engagement / exposure : 0;

  // 冷启动 0 单期流量信号补位：不破坏 GPM 单指标核心，仅在 0 单时区分「破流有流量」与「未起量」给出明确下一步动作
  const computeTrafficSignal = () => {
    if (!metricDataObserved) return { trafficSignal: '', trafficLabel: '', trafficHint: '' };
    if (orders > 0 || metric?.status === '已下架') return { trafficSignal: '', trafficLabel: '', trafficHint: '' };
    const proxyTrafficQualified = reachInfo.isProxy
      ? (exposure >= 300 && (engagementRate >= 0.02 || engagement >= 10))
      : (exposure >= 300 || clicks >= 10);
    if (clicks >= 10 || proxyTrafficQualified) {
      return {
        trafficSignal: 'has_traffic',
        trafficLabel: '有流量',
        trafficHint: '已有真实流量/点击但暂未出单，建议锁选题追变体优化转化',
      };
    }
    if (daysOnline >= 2 && exposure < 200) {
      return {
        trafficSignal: 'low_traffic',
        trafficLabel: '未起量',
        trafficHint: '有效触达偏低未破流，建议换新母题+实拍场景或发非挂车图文拉互动',
      };
    }
    return { trafficSignal: '', trafficLabel: '', trafficHint: '' };
  };
  const traffic = computeTrafficSignal();

  if (metric?.status === '已下架') {
    return {
      gmv,
      gpm,
      baselineGpm,
      verdict: 'delisted',
      label: '已下架',
      tone: '',
      action: '',
      actionLabel: '',
      dataAvailable: metricDataObserved,
      ...reachMeta,
      reason: '该内容已下架归档',
    };
  }

  // 指标缺失保护：T+N 但仍未拿到任何同步指标时，先判「待同步」而不是误判输/待改图
  if (!metricDataObserved && daysOnline > 0) {
    return {
      gmv,
      gpm,
      baselineGpm,
      verdict: 'sync_pending',
      label: '待同步',
      tone: '',
      action: 'sync_metrics',
      actionLabel: '待同步',
      dataAvailable: false,
      ...reachMeta,
      reason: '尚未同步到该作品的有效指标，先完成数据同步/认领后再判输赢',
    };
  }

  const qualified = exposure >= cfg.exposureThreshold;

  // 1) 强赢：GPM ≥ 2 × 账号均值（且有真实成交）
  if (gpm > 0 && baselineGpm > 0 && gpm >= baselineGpm * 2 && (qualified || orders >= 2)) {
    return {
      gmv,
      gpm,
      baselineGpm,
      verdict: 'strong_win',
      label: '强赢',
      tone: 'ok',
      action: 'chase_variant',
      actionLabel: '追变体',
      ...reachMeta,
      reason: `GPM ¥${gpm.toFixed(1)} ≥ 2×均值(¥${baselineGpm.toFixed(1)})，优先追单变量变体${reachInfo.isProxy ? '（按观看代理触达计算）' : ''}`,
    };
  }

  // 2) 赢：曝光达标且 GPM ≥ 均值；或冷启动期首单破零且 GPM 达标
  if (gpm > 0 && (
    (qualified && (baselineGpm === 0 || gpm >= baselineGpm))
    || (!qualified && orders >= 1 && (baselineGpm === 0 || gpm >= baselineGpm))
  )) {
    return {
      gmv,
      gpm,
      baselineGpm,
      verdict: 'win',
      label: '赢',
      tone: 'ok',
      action: 'chase_variant',
      actionLabel: '追变体',
      ...reachMeta,
      reason: baselineGpm > 0
        ? `GPM ¥${gpm.toFixed(1)} ≥ 均值(¥${baselineGpm.toFixed(1)})，锁死卖点×场景追变体${reachInfo.isProxy ? '（按观看代理触达计算）' : ''}`
        : `冷启动破零出单（GPM ¥${gpm.toFixed(1)}），进入赢家清单追变体`,
    };
  }

  // 3) 输：曝光达标但 GPM < 均值（含 0 单），或 T+3 曝光仍不足阈值且 0 单
  if (qualified || daysOnline >= cfg.observeMaxDays) {
    return {
      gmv,
      gpm,
      baselineGpm,
      verdict: 'lose',
      label: '输',
      tone: 'err',
      action: traffic.trafficSignal === 'has_traffic' && baselineGpm === 0 ? 'chase_variant' : 'switch_combo',
      actionLabel: traffic.trafficSignal === 'has_traffic' && baselineGpm === 0 ? '追变体' : '换组合',
      ...traffic,
      ...reachMeta,
      reason: qualified
        ? `${reachLabel}达标但 GPM ¥${gpm.toFixed(1)} < 均值(¥${baselineGpm.toFixed(1)})，放弃并换下一组卖点×场景`
        : `T+${daysOnline} ${reachLabel}仍不足 ${cfg.exposureThreshold}，视同输并直接换新组合`,
    };
  }

  // 4) 待观察：曝光 < 1000 且未满 T+3（冷启动 0 单期可按流量信号提前给出追变体/换组合建议）
  return {
    gmv,
    gpm,
    baselineGpm,
    verdict: 'observing',
    label: '待观察',
    tone: traffic.trafficSignal === 'has_traffic' ? 'sub' : '',
    action: traffic.trafficSignal === 'has_traffic'
      ? 'chase_variant'
      : (traffic.trafficSignal === 'low_traffic' ? 'switch_combo' : 'wait'),
    actionLabel: traffic.trafficSignal === 'has_traffic'
      ? '追变体'
      : (traffic.trafficSignal === 'low_traffic' ? '换组合' : ''),
    ...traffic,
    ...reachMeta,
    reason: traffic.trafficHint || `T+${daysOnline} ${reachLabel} ${exposure} < ${cfg.exposureThreshold}，继续等数据`,
  };
}

export function resolveRaceComboMeta(metric = {}, profile = null) {
  const matchedScene = metric?.sceneId && profile && Array.isArray(profile.sceneImages)
    ? profile.sceneImages.find((sc) => sc.id === metric.sceneId)
    : null;
  const sellingPoint = String(
    metric?.sellingPoint
    || matchedScene?.sellingPoint
    || (Array.isArray(profile?.sellingPoints) && profile.sellingPoints[0])
    || (String(metric?.tags || '').split(/[,，、/|]+/)[0] || '')
    || '核心卖点',
  ).trim().slice(0, 24);
  const sceneId = String(metric?.sceneId || matchedScene?.id || '').trim();
  const topic = String(
    metric?.topic
    || matchedScene?.topic
    || matchedScene?.scene
    || metric?.sceneName
    || '核心人群选题',
  ).trim().slice(0, 48);
  const sceneName = String(
    matchedScene?.scene
    || metric?.sceneName
    || topic
    || profile?.backgroundScene
    || '实拍背景',
  ).trim().slice(0, 36);
  const comboKey = String(metric?.comboKey || '').trim()
    || buildComboKey({
      baseProfileId: metric?.baseProfileId || profile?.id || '',
      topic,
      sellingPoint,
      sceneId: sceneId || topic || sceneName,
      sceneName,
    });
  const expressionSummary = String(
    metric?.expressionSummary
    || metric?.title
    || '',
  ).trim().slice(0, 48);
  return { topic, sellingPoint, sceneId, sceneName, comboKey, expressionSummary };
}

/**
 * 唯一核心资产：赢家清单（卖点 | 场景 | 表达要点 | 最高GPM | 变体存活数）
 * 同时计算止损状态（5条上限 / 连续2条变体低于均值）、升级触发信号与每日 70/30 配比。
 */
export function buildWinnerRegistry({
  raceMetrics = [],
  baseProfiles = [],
  queue = [],
  baseline = null,
  todayStr = '',
  opts = {},
} = {}) {
  const cfg = { ...DEFAULT_GPM_CONFIG, ...opts };
  const resolvedBaseline = baseline || computeAccountGpmBaseline(raceMetrics, cfg);
  const profileById = new Map((Array.isArray(baseProfiles) ? baseProfiles : []).map((p) => [p.id, p]));

  const evaluated = (Array.isArray(raceMetrics) ? raceMetrics : []).map((m) => {
    const profile = profileById.get(m.baseProfileId) || null;
    const combo = resolveRaceComboMeta(m, profile);
    const verdict = evaluateGpmVerdict(m, resolvedBaseline, cfg);
    return { metric: m, profile, combo, verdict };
  });

  // 按 comboKey 分组
  const groups = new Map();
  for (const row of evaluated) {
    const key = row.combo.comboKey;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const winners = [];
  const comboIndex = new Map(); // comboKey -> winnerEntry
  const byProfileScene = new Map(); // `${profileId}::${sceneId}` -> winnerEntry

  for (const [comboKey, rows] of groups.entries()) {
    const winningRows = rows.filter((r) => r.verdict.verdict === 'win' || r.verdict.verdict === 'strong_win');
    if (winningRows.length === 0) continue;

    // 按时间正序排，识别最早赢家与后续变体
    const sortedByTime = [...rows].sort((a, b) => String(a.metric.createdAt || a.metric.updatedAt || '').localeCompare(String(b.metric.createdAt || b.metric.updatedAt || '')));
    const bestRow = [...winningRows].sort((a, b) => b.verdict.gpm - a.verdict.gpm || b.metric.orders - a.metric.orders)[0];

    const chasedVariants = sortedByTime.filter((r) => Boolean(r.metric.parentWinnerRaceId || normalizeVariantAxis(r.metric.variantAxis)));
    const variantTotal = chasedVariants.length;
    const variantAlive = chasedVariants.filter((r) => r.verdict.verdict === 'win' || r.verdict.verdict === 'strong_win').length;

    // 连续 2 条已出结果变体 GPM < 均值 → 止损归档
    const settledVariants = chasedVariants.filter((r) => ['win', 'strong_win', 'lose'].includes(r.verdict.verdict));
    let consecutiveLosses = 0;
    for (let i = settledVariants.length - 1; i >= 0; i -= 1) {
      if (settledVariants[i].verdict.verdict === 'lose') consecutiveLosses += 1;
      else break;
    }

    let archived = false;
    let archiveReason = '';
    if (variantTotal >= cfg.maxVariantsPerWinner) {
      archived = true;
      archiveReason = `已达 ${cfg.maxVariantsPerWinner} 条变体上限，停止榨取`;
    } else if (consecutiveLosses >= cfg.consecutiveLossStop) {
      archived = true;
      archiveReason = `连续 ${consecutiveLosses} 条变体低于账号均值，已止损归档`;
    }

    // 推荐下一个单变量维度（在 hook -> visual -> structure 中轮换，避开最近一次使用的轴）
    const usedAxes = chasedVariants.map((r) => normalizeVariantAxis(r.metric.variantAxis)).filter(Boolean);
    const lastAxis = usedAxes[usedAxes.length - 1] || '';
    const axisCounts = { hook: 0, visual: 0, structure: 0 };
    for (const ax of usedAxes) axisCounts[ax] = (axisCounts[ax] || 0) + 1;
    const nextSuggestedAxis = VARIANT_AXES
      .map((a) => a.key)
      .sort((a, b) => (axisCounts[a] - axisCounts[b]) || ((a === lastAxis ? 1 : 0) - (b === lastAxis ? 1 : 0)))[0] || 'hook';

    const carriers = [...new Set(winningRows.map((r) => r.metric.contentType || 'card'))];
    const entry = {
      comboKey,
      baseProfileId: bestRow.metric.baseProfileId || '',
      profileTitle: bestRow.profile?.shortTitle || bestRow.profile?.title || '',
      topic: bestRow.combo.topic,
      sellingPoint: bestRow.combo.sellingPoint,
      sceneId: bestRow.combo.sceneId,
      sceneName: bestRow.combo.sceneName,
      expressionSummary: bestRow.combo.expressionSummary,
      maxGpm: bestRow.verdict.gpm,
      maxGmv: bestRow.verdict.gmv,
      totalOrders: rows.reduce((s, r) => s + Math.max(0, Number(r.metric.orders || 0)), 0),
      bestRaceId: bestRow.metric.id,
      bestImage: bestRow.metric.image || '',
      bestContentType: bestRow.metric.contentType || 'card',
      carriers,
      winCount: winningRows.length,
      strongWinCount: winningRows.filter((r) => r.verdict.verdict === 'strong_win').length,
      variantTotal,
      variantAlive,
      maxVariants: cfg.maxVariantsPerWinner,
      consecutiveLosses,
      archived,
      archiveReason,
      nextSuggestedAxis,
      needsAttributionReview: winningRows.length >= cfg.winCountReviewThreshold,
      updatedAt: bestRow.metric.updatedAt || '',
    };

    winners.push(entry);
    comboIndex.set(comboKey, entry);
    if (entry.baseProfileId && entry.sceneId) {
      const psKey = `${entry.baseProfileId}::${entry.sceneId}`;
      const prev = byProfileScene.get(psKey);
      if (!prev || entry.maxGpm > prev.maxGpm) byProfileScene.set(psKey, entry);
    }
  }

  winners.sort((a, b) => Number(a.archived) - Number(b.archived) || b.maxGpm - a.maxGpm || b.totalOrders - a.totalOrders);

  // 今日 70/20/10 订单导向配比统计（与 computeOrderQuota 保持同一口径，不再维护两套配额）
  const todayPrefix = String(todayStr || new Date().toISOString().slice(0, 10));
  const todayQueue = (Array.isArray(queue) ? queue : []).filter((q) => String(q.createdAt || q.updatedAt || '').startsWith(todayPrefix));
  const activeWinnerComboKeys = new Set(winners.filter((w) => !w.archived).map((w) => w.comboKey));
  let provenCount = 0;
  let variantCountToday = 0;
  let exploreCount = 0;
  for (const q of todayQueue) {
    const isVariant = Boolean(q.parentWinnerRaceId || normalizeVariantAxis(q.variantAxis));
    const comboKey = String(q.comboKey || '').trim();
    if (isVariant) variantCountToday += 1;
    else if (comboKey && activeWinnerComboKeys.has(comboKey)) provenCount += 1;
    else exploreCount += 1;
  }
  const totalToday = provenCount + variantCountToday + exploreCount;
  const pctOf = (n) => (totalToday > 0 ? Math.round((n / totalToday) * 100) : 0);
  const activeWinnerCount = winners.filter((w) => !w.archived).length;
  const targetDaily = Math.max(1, Number(opts.dailyNoteTarget || 3) || 3);
  const slotPlan = computeOrderQuota(targetDaily);
  const nextRecommendation = activeWinnerCount === 0
    ? 'explore'
    : (slotPlan.explore > 0 && exploreCount < slotPlan.explore
      ? 'explore'
      : (variantCountToday < slotPlan.variant ? 'variant' : 'proven'));
  const dailyMix = {
    provenCount,
    variantCount: variantCountToday,
    exploreCount,
    newComboCount: exploreCount,
    totalCount: totalToday,
    provenPct: pctOf(provenCount),
    variantPct: pctOf(variantCountToday),
    explorePct: pctOf(exploreCount),
    targetProvenPct: 70,
    targetVariantPct: 20,
    targetExplorePct: 10,
    quota: slotPlan,
    nextRecommendation,
    hint: activeWinnerCount === 0
      ? '暂无赢家：今日优先探索新「卖点×场景」组合（目标 70/20/10）'
      : `今日配比 ${provenCount} 已验证 / ${variantCountToday} 单变量 / ${exploreCount} 探索（目标 70/20/10）`,
  };

  // 汇总每个商品下按 sceneId 的赢家摘要（供产品详情页直接显示）
  const profileSceneStats = {};
  for (const [psKey, entry] of byProfileScene.entries()) {
    profileSceneStats[psKey] = {
      comboKey: entry.comboKey,
      maxGpm: entry.maxGpm,
      totalOrders: entry.totalOrders,
      winCount: entry.winCount,
      variantTotal: entry.variantTotal,
      variantAlive: entry.variantAlive,
      maxVariants: entry.maxVariants,
      archived: entry.archived,
      archiveReason: entry.archiveReason,
      needsAttributionReview: entry.needsAttributionReview,
      bestRaceId: entry.bestRaceId,
    };
  }

  return {
    baseline: resolvedBaseline,
    winners,
    comboIndex,
    profileSceneStats,
    dailyMix,
  };
}

/**
 * 0-Token 变体止损校验：检查源赢家是否已达 5 条上限或连续 2 条低于均值。
 */
export function evaluateWinnerChaseEligibility({ parentWinnerRaceId = '', comboKey = '', raceMetrics = [], baseProfiles = [], opts = {} } = {}) {
  const cfg = { ...DEFAULT_GPM_CONFIG, ...opts };
  const reg = buildWinnerRegistry({ raceMetrics, baseProfiles, opts: cfg });
  let targetKey = String(comboKey || '').trim();
  if (!targetKey && parentWinnerRaceId) {
    const src = (Array.isArray(raceMetrics) ? raceMetrics : []).find((r) => r.id === parentWinnerRaceId);
    if (src) {
      const profile = (Array.isArray(baseProfiles) ? baseProfiles : []).find((p) => p.id === src.baseProfileId) || null;
      targetKey = resolveRaceComboMeta(src, profile).comboKey;
    }
  }
  const entry = targetKey ? reg.comboIndex.get(targetKey) : null;
  if (!entry) {
    return { allowed: true, reason: '', entry: null, baseline: reg.baseline };
  }
  if (entry.archived) {
    return {
      allowed: false,
      reason: `该赢家组合「${entry.sellingPoint} × ${entry.sceneName}」已触发止损归档（${entry.archiveReason}），请换下一组卖点×场景`,
      entry,
      baseline: reg.baseline,
    };
  }
  return { allowed: true, reason: '', entry, baseline: reg.baseline };
}
