// 0-Token Prompt Factor Registry & Bayesian Confidence Engine.
// Tracks atomic positive/negative factors across copy, live generation, and assembly:
//   - Fast feedback loop: implicit user signals (remove/reassemble/regenerate/approve) + visual self-check
//   - Slow feedback loop: T+1~T+7 market signals (CTR / GPM relative to account median baseline)
//   - Confidence gating: observing (n<3) -> soft (3<=n<8) -> hard (n>=8) + 30-day half-life decay
//   - Minimal context slicing: injects at most Top-3 positive + Top-3 negative (<150 chars) per call

const HALF_LIFE_DAYS = 30;
const HALF_LIFE_MS = HALF_LIFE_DAYS * 86400000;
const VALID_SCOPES = new Set(['copy', 'live_gen', 'assemble']);
const VALID_AXES = new Set(['cover', 'title_hook', 'objection', 'comment_hook', 'topic_pillar', 'visual_lock', 'copy_style']);
const VALID_LOCKS = new Set(['none', 'pin', 'ban']);

function nowIso() {
  return new Date().toISOString();
}

function makeFactorId(scope, axis, label) {
  const clean = `${String(scope || 'copy').trim()}:${String(axis || 'copy_style').trim()}:${String(label || '').trim()}`
    .toLowerCase()
    .replace(/\s+/g, '');
  let h = 2166136261;
  for (let i = 0; i < clean.length; i += 1) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `fac_${(h >>> 0).toString(36)}`;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function computeDecayFactor(lastTs, nowMs = Date.now()) {
  const t = Date.parse(String(lastTs || ''));
  if (!Number.isFinite(t) || t <= 0 || nowMs <= t) return 1;
  const elapsed = nowMs - t;
  return Math.pow(0.5, elapsed / HALF_LIFE_MS);
}

/**
 * Bayesian-shrunk directional confidence in [0, 1] using Beta(2, 2) prior.
 * Returns polarity ('positive' | 'negative'), confidence (0..1), and status ('observing' | 'soft' | 'hard').
 */
export function evaluateFactorConfidence({ wins = 0, losses = 0, locked = 'none' } = {}) {
  const w = Math.max(0, Number(wins) || 0);
  const l = Math.max(0, Number(losses) || 0);
  const trials = round2(w + l);
  if (locked === 'pin') {
    return { trials, polarity: 'positive', winRate: trials > 0 ? round2(w / trials) : 1, confidence: 1, status: 'hard' };
  }
  if (locked === 'ban') {
    return { trials, polarity: 'negative', winRate: trials > 0 ? round2(w / trials) : 0, confidence: 1, status: 'hard' };
  }
  // Prior Beta(2, 2) prevents 1/1 or 0/1 from claiming high confidence
  const posteriorWin = (w + 2) / (w + l + 4);
  const isPos = posteriorWin >= 0.5;
  const directionalProb = isPos ? posteriorWin : (1 - posteriorWin);
  // Sample-size ramp: reaches full weight around n >= 8
  const sampleFactor = Math.min(1, trials / 8);
  const confidence = round2(Math.max(0, Math.min(1, (directionalProb - 0.5) * 2 * (0.35 + 0.65 * sampleFactor) + 0.5 * sampleFactor * (directionalProb >= 0.58 ? 0.6 : 0.2))));
  let status = 'observing';
  if (trials >= 8 && directionalProb >= 0.64) {
    status = 'hard';
  } else if (trials >= 3 && directionalProb >= 0.56) {
    status = 'soft';
  }
  return {
    trials,
    polarity: isPos ? 'positive' : 'negative',
    winRate: trials > 0 ? round2(w / trials) : 0.5,
    confidence,
    status,
  };
}

export function normalizePromptFactor(input = {}, existing = null) {
  const base = existing || {};
  const scope = VALID_SCOPES.has(input.scope) ? input.scope : (VALID_SCOPES.has(base.scope) ? base.scope : 'copy');
  const axis = VALID_AXES.has(input.axis) ? input.axis : (VALID_AXES.has(base.axis) ? base.axis : 'copy_style');
  const label = String(input.label ?? base.label ?? '').trim().slice(0, 28);
  if (!label) return null;
  const directive = String(input.directive ?? base.directive ?? label).trim().slice(0, 48);
  const locked = VALID_LOCKS.has(input.locked) ? input.locked : (VALID_LOCKS.has(base.locked) ? base.locked : 'none');
  const wins = Math.max(0, round2(input.wins ?? base.wins ?? 0));
  const losses = Math.max(0, round2(input.losses ?? base.losses ?? 0));
  const ctrSum = Math.max(0, round2(input.ctrSum ?? base.ctrSum ?? 0));
  const ctrCount = Math.max(0, Math.round(Number(input.ctrCount ?? base.ctrCount ?? 0)));
  const gpmSum = Math.max(0, round2(input.gpmSum ?? base.gpmSum ?? 0));
  const gpmCount = Math.max(0, Math.round(Number(input.gpmCount ?? base.gpmCount ?? 0)));
  const cesSum = Math.max(0, round2(input.cesSum ?? base.cesSum ?? 0));
  const cesCount = Math.max(0, Math.round(Number(input.cesCount ?? base.cesCount ?? 0)));
  const evalRes = evaluateFactorConfidence({ wins, losses, locked });
  const settledRaceIds = Array.isArray(input.settledRaceIds)
    ? [...new Set(input.settledRaceIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(-80)
    : (Array.isArray(base.settledRaceIds) ? base.settledRaceIds.slice(-80) : []);
  return {
    id: String(input.id || base.id || makeFactorId(scope, axis, label)),
    scope,
    axis,
    label,
    directive,
    locked,
    wins,
    losses,
    trials: evalRes.trials,
    winRate: evalRes.winRate,
    polarity: evalRes.polarity,
    confidence: evalRes.confidence,
    status: evalRes.status,
    ctrSum,
    ctrCount,
    avgCtr: ctrCount > 0 ? round2(ctrSum / ctrCount) : 0,
    gpmSum,
    gpmCount,
    avgGpm: gpmCount > 0 ? round2(gpmSum / gpmCount) : 0,
    cesSum,
    cesCount,
    avgCes: cesCount > 0 ? round2(cesSum / cesCount) : 0,
    lastReason: String(input.lastReason ?? base.lastReason ?? '').trim().slice(0, 60),
    bestSnippet: String(input.bestSnippet ?? base.bestSnippet ?? '').trim().slice(0, 60),
    settledRaceIds,
    updatedAt: String(input.updatedAt || base.updatedAt || nowIso()),
  };
}

export function normalizePromptFactors(list = []) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const f = normalizePromptFactor(item);
    if (!f || seen.has(f.id)) continue;
    seen.add(f.id);
    out.push(f);
  }
  return out;
}

/**
 * Record a fast or slow signal for an atomic factor (mutates & returns updated factor list).
 */
export function recordFactorSignal(rawFactors = [], {
  id = '',
  scope = 'copy',
  axis = 'copy_style',
  label = '',
  directive = '',
  outcome = 'win', // 'win' | 'loss'
  weight = 1,
  ctr = 0,
  gpm = 0,
  ces = 0,
  raceId = '',
  reason = '',
  bestSnippet = '',
  nowMs = Date.now(),
} = {}) {
  const factors = normalizePromptFactors(rawFactors);
  const safeWeight = Math.max(0.25, Math.min(3, Number(weight) || 1));
  const cleanLabel = String(label || '').trim().slice(0, 28);
  const targetId = String(id || (cleanLabel ? makeFactorId(scope, axis, cleanLabel) : '')).trim();
  if (!targetId) return factors;

  const idx = factors.findIndex((f) => f.id === targetId);
  const prev = idx >= 0 ? factors[idx] : null;
  if (!prev && !cleanLabel) return factors;

  if (raceId && prev && Array.isArray(prev.settledRaceIds) && prev.settledRaceIds.includes(raceId)) {
    return factors; // idempotent: never double-count the same race record
  }

  const decay = prev ? computeDecayFactor(prev.updatedAt, nowMs) : 1;
  const nextWins = round2((prev ? prev.wins * decay : 0) + (outcome === 'win' ? safeWeight : 0));
  const nextLosses = round2((prev ? prev.losses * decay : 0) + (outcome === 'loss' ? safeWeight : 0));
  const ctrNum = Number(ctr) || 0;
  const gpmNum = Number(gpm) || 0;
  const cesNum = Number(ces) || 0;
  const nextCtrSum = round2((prev ? prev.ctrSum : 0) + (ctrNum > 0 ? ctrNum : 0));
  const nextCtrCount = (prev ? prev.ctrCount : 0) + (ctrNum > 0 ? 1 : 0);
  const nextGpmSum = round2((prev ? prev.gpmSum : 0) + (gpmNum > 0 ? gpmNum : 0));
  const nextGpmCount = (prev ? prev.gpmCount : 0) + (gpmNum > 0 ? 1 : 0);
  const nextCesSum = round2((prev ? prev.cesSum : 0) + (cesNum > 0 ? cesNum : 0));
  const nextCesCount = (prev ? prev.cesCount : 0) + (cesNum > 0 ? 1 : 0);
  const nextSettled = raceId
    ? [...(prev?.settledRaceIds || []), raceId]
    : (prev?.settledRaceIds || []);

  const updated = normalizePromptFactor({
    id: targetId,
    scope: prev ? prev.scope : scope,
    axis: prev ? prev.axis : axis,
    label: cleanLabel || prev?.label || targetId,
    directive: String(directive || prev?.directive || cleanLabel || '').trim(),
    locked: prev ? prev.locked : 'none',
    wins: nextWins,
    losses: nextLosses,
    ctrSum: nextCtrSum,
    ctrCount: nextCtrCount,
    gpmSum: nextGpmSum,
    gpmCount: nextGpmCount,
    cesSum: nextCesSum,
    cesCount: nextCesCount,
    lastReason: reason || prev?.lastReason || '',
    bestSnippet: (outcome === 'win' && bestSnippet) ? String(bestSnippet).trim().slice(0, 60) : (prev?.bestSnippet || ''),
    settledRaceIds: nextSettled,
    updatedAt: new Date(nowMs).toISOString(),
  }, prev);

  if (!updated) return factors;
  if (idx >= 0) factors[idx] = updated;
  else factors.unshift(updated);
  return factors.slice(0, 60);
}

function median(nums = []) {
  const arr = nums.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (arr.length === 0) return 0;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

/**
 * 小红书官方 CES 互动评分：点赞×1 + 收藏×1 + 评论×4 + 转发×4 (+ 关注×8 如可用)
 */
export function computeCesScore(r = {}) {
  const likes = Math.max(0, Number(r?.likes || 0));
  const saves = Math.max(0, Number(r?.saves || 0));
  const comments = Math.max(0, Number(r?.comments || 0));
  const shares = Math.max(0, Number(r?.shares || 0));
  const follows = Math.max(0, Number(r?.follows || 0));
  return Math.round(likes * 1 + saves * 1 + comments * 4 + shares * 4 + follows * 8);
}

/**
 * 0-Token market settlement: updates factor confidence from synced raceMetrics (CTR / CES / GPM vs account median).
 */
export function settleFactorsFromRaceMetrics(rawFactors = [], {
  raceMetrics = [],
  graphicNotes = [],
  profiles = [],
  nowMs = Date.now(),
} = {}) {
  let factors = normalizePromptFactors(rawFactors);
  const noteMetrics = (Array.isArray(raceMetrics) ? raceMetrics : [])
    .filter((r) => r && r.contentType === 'note' && (r.metricsSyncedAt || Number(r.ctr || 0) > 0 || Number(r.exposure || 0) > 0 || Number(r.browse || 0) > 0));
  if (noteMetrics.length === 0) return factors;

  const noteById = new Map((Array.isArray(graphicNotes) ? graphicNotes : []).filter((n) => n && n.id).map((n) => [n.id, n]));
  const profileById = new Map((Array.isArray(profiles) ? profiles : []).filter((p) => p && p.id).map((p) => [p.id, p]));

  const ctrSamples = noteMetrics.map((r) => Number(r.ctr || 0)).filter((v) => v > 0);
  const baseCtr = ctrSamples.length >= 2 ? median(ctrSamples) : 6.0; // 6% cold-start CTR reference
  const gpmSamples = noteMetrics
    .map((r) => {
      const reach = Number(r.exposure || 0) > 0 ? Number(r.exposure) : Number(r.browse || 0);
      return reach > 0 && Number(r.gmv || 0) > 0 ? (Number(r.gmv) / reach) * 1000 : 0;
    })
    .filter((v) => v > 0);
  const baseGpm = gpmSamples.length >= 2 ? median(gpmSamples) : 0;
  const cesRateSamples = noteMetrics
    .map((r) => {
      const reach = Number(r.exposure || 0) > 0 ? Number(r.exposure) : Number(r.browse || 0);
      const ces = computeCesScore(r);
      return reach > 0 && ces > 0 ? (ces / reach) * 100 : 0;
    })
    .filter((v) => v > 0);
  const baseCesRate = cesRateSamples.length >= 2 ? median(cesRateSamples) : 5.0;

  for (const r of noteMetrics) {
    const reach = Number(r.exposure || 0) > 0 ? Number(r.exposure) : Number(r.browse || 0);
    const browse = Number(r.browse || 0);
    const comments = Number(r.comments || 0);
    const saves = Number(r.saves || 0);
    const commentRate = browse > 0 ? round2((comments / browse) * 100) : 0;
    const ctr = Number(r.ctr || 0);
    const orders = Number(r.orders || 0);
    const gmv = Number(r.gmv || 0);
    const gpm = reach > 0 && gmv > 0 ? round2((gmv / reach) * 1000) : 0;
    const ces = computeCesScore(r);
    const cesRate = reach > 0 && ces > 0 ? round2((ces / reach) * 100) : 0;
    const daysOnline = Number(r.daysOnline || 0);
    // Only settle notes with meaningful signal (has CTR, CES, orders, >= 30 reach, or T+3 low traffic)
    if (ctr <= 0 && ces <= 0 && orders <= 0 && reach < 30 && daysOnline < 3) continue;

    let outcome = '';
    let reason = '';
    if (orders > 0 && (baseGpm <= 0 || gpm >= baseGpm)) {
      outcome = 'win';
      reason = `出单 ${orders} · GPM ¥${gpm.toFixed(1)}`;
    } else if (comments >= 2 || (browse >= 20 && commentRate >= 2.0)) {
      outcome = 'win';
      reason = `评论 ${comments}（评论率 ${commentRate.toFixed(1)}% · CES ${ces}）`;
    } else if (ctr > 0 && ctr >= baseCtr * 1.15) {
      outcome = 'win';
      reason = `CTR ${ctr.toFixed(1)}% 高于基准 ${baseCtr.toFixed(1)}%` + (ces > 0 ? ` · CES ${ces}` : '');
    } else if (ces >= 8 && cesRate >= baseCesRate * 1.2) {
      outcome = 'win';
      reason = `CES ${ces}（互动率 ${cesRate.toFixed(1)}% 高于基准）`;
    } else if (ctr > 0 && ctr <= baseCtr * 0.7 && (reach >= 30 || daysOnline >= 2)) {
      outcome = 'loss';
      reason = `CTR ${ctr.toFixed(1)}% 低于基准 ${baseCtr.toFixed(1)}%`;
    } else if (orders === 0 && browse >= 30 && comments === 0 && saves === 0 && daysOnline >= 2) {
      outcome = 'loss';
      reason = `阅读 ${browse} 但 0 评论 0 收藏`;
    } else if (orders === 0 && daysOnline >= 3 && reach >= 50 && ces <= 1) {
      outcome = 'loss';
      reason = `T+${daysOnline} 触达 ${reach} 但 CES 仅 ${ces}`;
    } else if (orders === 0 && daysOnline >= 3 && reach < 20) {
      outcome = 'loss';
      reason = `T+${daysOnline} 触达仅 ${reach}`;
    }
    if (!outcome) continue;

    const note = r.noteId ? noteById.get(r.noteId) : null;
    const raceKey = `${r.id}:${outcome}`;

    // 1. Settle explicit appliedFactorIds recorded on the note
    const appliedIds = Array.isArray(note?.appliedFactorIds) ? note.appliedFactorIds : [];
    for (const fid of appliedIds) {
      factors = recordFactorSignal(factors, {
        id: fid,
        outcome,
        weight: orders > 0 ? 1.5 : 1,
        ctr,
        gpm,
        ces,
        raceId: raceKey,
        reason,
        nowMs,
      });
    }

    // 2. Settle cover role factor (上机背面 / 裸壳图) when CTR or CES is available
    if (note && Array.isArray(note.images) && note.images[0]) {
      const prof = note.baseProfileId ? profileById.get(note.baseProfileId) : null;
      const coverRole = String(note.factorMeta?.coverRole || prof?.imageMeta?.[note.images[0]]?.role || r.coverRole || '').trim();
      if (coverRole === '上机背面' || coverRole === '裸壳图') {
        factors = recordFactorSignal(factors, {
          scope: 'assemble',
          axis: 'cover',
          label: `封面·${coverRole}`,
          directive: `优先选用「${coverRole}」作为首图封面`,
          outcome,
          weight: ctr > 0 ? 1.2 : 0.8,
          ctr,
          gpm,
          ces,
          raceId: `${raceKey}:cover`,
          reason,
          nowMs,
        });
      }
    }

    // 3. Settle title hook & objection factors recorded in note.factorMeta
    if (note?.factorMeta?.titleHook) {
      factors = recordFactorSignal(factors, {
        scope: 'copy',
        axis: 'title_hook',
        label: `标题钩子·${note.factorMeta.titleHook}`,
        directive: `标题切入优先采用「${note.factorMeta.titleHook}」`,
        outcome,
        weight: ctr > 0 ? 1.2 : 0.8,
        ctr,
        gpm,
        ces,
        raceId: `${raceKey}:hook`,
        reason,
        nowMs,
      });
    }
    if (note?.factorMeta?.objection) {
      const shortObj = String(note.factorMeta.objection).slice(0, 14);
      factors = recordFactorSignal(factors, {
        scope: 'copy',
        axis: 'objection',
        label: `顾虑打消·${shortObj}`,
        directive: `正文自然打消顾虑：${String(note.factorMeta.objection).slice(0, 32)}`,
        outcome,
        weight: orders > 0 ? 1.5 : (ces >= 8 ? 1.1 : 0.8),
        ctr,
        gpm,
        ces,
        raceId: `${raceKey}:obj`,
        reason,
        nowMs,
      });
    }
    if (note?.factorMeta?.commentHook) {
      // 彻底解耦裁判权：comment_hook 只认评论率/评论数与出单，绝不因高 CTR 给 0 评论钩子白加分
      let hookOutcome = '';
      let hookReason = '';
      if (orders > 0) {
        hookOutcome = 'win';
        hookReason = `出单 ${orders}（评论 ${comments}）`;
      } else if (comments >= 2 || (browse >= 20 && commentRate >= 2.0) || (comments >= 1 && browse > 0 && commentRate >= 1.5)) {
        hookOutcome = 'win';
        hookReason = `评论 ${comments}（评论率 ${commentRate.toFixed(1)}%）`;
      } else if (orders === 0 && comments === 0 && (browse >= 20 || (daysOnline >= 2 && reach >= 40))) {
        hookOutcome = 'loss';
        hookReason = browse >= 20 ? `阅读 ${browse} 但 0 评论` : `T+${daysOnline} 触达 ${reach} 但 0 评论`;
      }
      if (hookOutcome) {
        const closingLine = hookOutcome === 'win'
          ? String(note.body || '').split(/\n+/).map((l) => l.trim()).filter(Boolean).pop() || ''
          : '';
        factors = recordFactorSignal(factors, {
          scope: 'copy',
          axis: 'comment_hook',
          label: `评论钩子·${note.factorMeta.commentHook}`,
          directive: `结尾互动优先用「${note.factorMeta.commentHook}」`,
          outcome: hookOutcome,
          weight: orders > 0 ? 1.8 : (comments >= 2 ? 1.5 : 1.2),
          ctr,
          gpm,
          ces,
          raceId: `${r.id}:${hookOutcome}:cmt`,
          reason: hookReason,
          bestSnippet: closingLine,
          nowMs,
        });
      }
    }
    if (note?.factorMeta?.topicPillar) {
      factors = recordFactorSignal(factors, {
        scope: 'copy',
        axis: 'topic_pillar',
        label: `选题支柱·${note.factorMeta.topicPillar}`,
        directive: `选题优先倾斜「${note.factorMeta.topicPillar}」方向`,
        outcome,
        weight: orders > 0 ? 1.5 : (comments >= 1 ? 1.2 : 0.9),
        ctr,
        gpm,
        ces,
        raceId: `${raceKey}:pillar`,
        reason,
        nowMs,
      });
    }
  }
  return factors;
}

/**
 * Minimal context slice: pick at most Top-3 positive + Top-3 negative qualified factors (<150 chars total).
 */
export function selectPromptFactorsForInjection(rawFactors = [], {
  scope = 'copy',
  maxPositive = 3,
  maxNegative = 3,
  maxChars = 150,
} = {}) {
  const factors = normalizePromptFactors(rawFactors).filter((f) => {
    if (scope && f.scope !== scope) return false;
    return f.status === 'hard' || f.status === 'soft' || f.locked === 'pin' || f.locked === 'ban';
  });

  const rankSort = (a, b) => {
    const aHard = a.status === 'hard' || a.locked !== 'none' ? 1 : 0;
    const bHard = b.status === 'hard' || b.locked !== 'none' ? 1 : 0;
    if (bHard !== aHard) return bHard - aHard;
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    return b.trials - a.trials;
  };

  const positives = factors
    .filter((f) => f.polarity === 'positive' && f.locked !== 'ban')
    .sort(rankSort)
    .slice(0, maxPositive);
  const negatives = factors
    .filter((f) => f.polarity === 'negative' || f.locked === 'ban')
    .sort(rankSort)
    .slice(0, maxNegative);

  const lines = [];
  const usedIds = [];
  let charBudget = Math.max(60, Number(maxChars) || 150);

  if (positives.length > 0) {
    const posItems = [];
    for (const f of positives) {
      const seg = f.directive.slice(0, 26);
      if (charBudget - seg.length < 10 && posItems.length > 0) break;
      posItems.push(seg);
      usedIds.push(f.id);
      charBudget -= seg.length;
    }
    if (posItems.length > 0) {
      lines.push(`【本账号已验证正向因子（优先沿用）】${posItems.join('；')}`);
    }
  }
  if (negatives.length > 0) {
    const negItems = [];
    for (const f of negatives) {
      const seg = f.directive.slice(0, 26);
      if (charBudget - seg.length < 10 && negItems.length > 0) break;
      negItems.push(seg);
      usedIds.push(f.id);
      charBudget -= seg.length;
    }
    if (negItems.length > 0) {
      lines.push(`【本账号已验证避坑因子（严禁触犯）】${negItems.join('；')}`);
    }
  }

  return {
    positives,
    negatives,
    appliedFactorIds: usedIds,
    promptBlock: lines.join('\n'),
  };
}

export function toggleFactorLock(rawFactors = [], factorId = '', mode = 'none') {
  const factors = normalizePromptFactors(rawFactors);
  const safeMode = VALID_LOCKS.has(mode) ? mode : 'none';
  return factors.map((f) => (f.id === factorId
    ? normalizePromptFactor({ ...f, locked: safeMode, updatedAt: nowIso() }, f)
    : f)).filter(Boolean);
}

export function removePromptFactor(rawFactors = [], factorId = '') {
  return normalizePromptFactors(rawFactors).filter((f) => f.id !== factorId);
}

/**
 * 70 / 20 / 10 评论钩子赢家加权与变异探索选择器（0-Token）：
 * - 过滤掉已拉黑或已确认低评论率的钩子；
 * - 有已验证赢家时：70% 复用赢家（带真实跑赢原句 bestSnippet）、20% 赢家骨架单变量微调、10% 自由探索新精准人群问句；
 * - 冷启动无赢家时：在未被禁用的精准人群候选中轮转，避免把流量浪费在泛闲聊上。
 */
export function selectCommentHookSlot(rawFactors = [], { candidates = [], rotationIdx = 0 } = {}) {
  const safeCandidates = Array.isArray(candidates) ? candidates.filter((c) => c && c.name) : [];
  if (safeCandidates.length === 0) {
    return { mode: 'explore', hook: { name: '探索新精准钩', sample: '' }, bestSnippet: '' };
  }
  const hookFactors = normalizePromptFactors(rawFactors)
    .filter((f) => f.scope === 'copy' && f.axis === 'comment_hook');
  const byName = new Map();
  for (const f of hookFactors) {
    const nm = String(f.label || '').replace(/^评论钩子·/, '').trim();
    if (nm) byName.set(nm, f);
  }

  const isBanned = (name) => {
    const f = byName.get(name);
    if (!f) return false;
    return f.locked === 'ban' || (f.polarity === 'negative' && f.status === 'hard');
  };

  const eligible = safeCandidates.filter((c) => !isBanned(c.name));
  const pool = eligible.length > 0 ? eligible : safeCandidates;

  const winners = hookFactors
    .filter((f) => f.locked !== 'ban' && (f.locked === 'pin' || (f.polarity === 'positive' && (f.status === 'hard' || f.status === 'soft' || f.wins >= 1.4))))
    .sort((a, b) => {
      const aPin = a.locked === 'pin' ? 1 : 0;
      const bPin = b.locked === 'pin' ? 1 : 0;
      if (bPin !== aPin) return bPin - aPin;
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return b.winRate - a.winRate;
    });

  const idx = Math.max(0, Number(rotationIdx) || 0);
  if (winners.length > 0) {
    const slot10 = idx % 10;
    const topFac = winners[0];
    const topName = String(topFac.label || '').replace(/^评论钩子·/, '').trim();
    const matchedCand = pool.find((c) => c.name === topName) || { name: topName, sample: topFac.bestSnippet || pool[0].sample };
    if (slot10 < 7) {
      return { mode: 'exploit', hook: matchedCand, bestSnippet: topFac.bestSnippet || '' };
    }
    if (slot10 < 9) {
      return { mode: 'variant', hook: matchedCand, bestSnippet: topFac.bestSnippet || '' };
    }
    return { mode: 'explore', hook: { name: '探索新精准钩', sample: '' }, bestSnippet: '' };
  }

  // 冷启动无赢家时：前 9 槽在精准候选中轮转测数据，第 10 槽允许 10% 自由探索
  if (idx >= 5 && idx % 10 === 9) {
    return { mode: 'explore', hook: { name: '探索新精准钩', sample: '' }, bestSnippet: '' };
  }
  return { mode: 'cold_rotate', hook: pool[idx % pool.length], bestSnippet: '' };
}
