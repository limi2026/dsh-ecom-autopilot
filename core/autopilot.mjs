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
  return (mediaAssets || []).filter((m) => (
    m && m.mediaType === 'live' && String(m.createdAt || '').slice(0, 10) === day
  )).length;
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

export function liveCasePool(state = {}) {
  const scoped = scopeStateByPlatforms(state || {});
  return (scoped.viralRefs || []).filter((v) => (
    v && (v.hasLivePhoto || (Array.isArray(v.liveMedia) && v.liveMedia.some((m) => m && m.video)))
  ));
}

export function leastUsedCase(state = {}) {
  const scoped = scopeStateByPlatforms(state || {});
  const cases = liveCasePool(scoped);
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
  const sorted = [...cases].sort((a, b) => (counts.get(a.id) || 0) - (counts.get(b.id) || 0));
  return sorted[0];
}

function hasAnyWinner(state = {}) {
  return (state.raceMetrics || []).some((r) => (
    r && r.status !== '已下架' && isNoteMetric(r)
    && (Number(r.orders || 0) > 0 || (resolveMetricReach(r).reach >= 500 && (Number(r.likes || 0) + Number(r.saves || 0)) >= 20))
  ));
}

const HEAVY_TYPES = new Set(['sync_metrics', 'explore', 'evolve', 'generate_live', 'patrol']);

function dedupeAndCap(actions = [], { maxHeavy = 1 } = {}) {
  const seen = new Set();
  const out = [];
  let heavyCount = 0;
  for (const a of actions) {
    if (!a || !a.type || a.type === 'publish') continue;
    if (seen.has(a.type)) continue;
    if (HEAVY_TYPES.has(a.type)) {
      if (heavyCount >= maxHeavy) continue;
      heavyCount += 1;
    }
    seen.add(a.type);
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
  if (activeTasks.length > 0 && !manual) {
    return [{ type: 'monitoring', activeCount: activeTasks.length }];
  }

  const fn = funnel || computeFunnel(state, undefined, now);
  const actions = [];

  // 轻动作：0 积分从未使用 Live 素材组装待发图文
  const pendingNotes = (state.queue || []).filter((q) => (
    q && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && (q.contentType === 'note' || Boolean(q.noteId))
  ));
  const dailyNoteTarget = Math.max(1, Number(ap.dailyNoteTarget || 3));
  if (ap.autoAssembleNote !== false && pendingNotes.length < dailyNoteTarget) {
    const unusedLive = usableMediaAssets.filter((m) => m.mediaType === 'live' && Number(m.usedCount || 0) === 0);
    if (unusedLive.length > 0) {
      const chosenProfileId = unusedLive.find((m) => m.baseProfileId)?.baseProfileId
        || leastCoveredProfile(state, now)?.id
        || profiles[0].id;
      const pool = unusedLive.filter((m) => !m.baseProfileId || m.baseProfileId === chosenProfileId);
      actions.push({
        type: 'assemble_note',
        ids: pool.slice(0, Math.min(4, pool.length)).map((x) => x.id),
        profileId: chosenProfileId,
      });
    }
  }

  // 重动作优先级 1：数据同步（只看 lastMetricsSyncAt，不受 lastTickAt 影响）
  const publishedNotes = (state.raceMetrics || []).filter((r) => r && r.status !== '已下架' && isNoteMetric(r));
  if (publishedNotes.length > 0 && syncDue(ap, now)) {
    actions.push({ type: 'sync_metrics' });
  }

  // 重动作优先级 2：若案例池不足 3 个且开启巡检，优先补案例
  const cases = liveCasePool(state);
  if (ap.autoPatrol !== false && cases.length < 3) {
    actions.push({ type: 'patrol', limit: 3 });
  }

  const targetProf = leastCoveredProfile(state, now);
  const pickedCase = leastUsedCase(state);

  // 重动作优先级 3：按 70/20/10 订单导向配额造 Live（无历史订单样本时自动退化为商品平均轮转）
  const dailyLiveTarget = Math.max(1, Number(ap.dailyLiveTarget || 6));
  const genToday = todayLiveCount(usableMediaAssets, now);
  if (ap.autoGenerateLive !== false && targetProf && pickedCase && genToday < dailyLiveTarget) {
    const perf = buildComboPerformance(state);
    const hasPerf = perf.proven.length > 0 || perf.variant.length > 0;
    const quota = computeOrderQuota(dailyLiveTarget);
    let genProf = targetProf;
    let genCase = pickedCase;
    let quotaTier = 'explore';
    const findPair = (list = []) => {
      for (const c of list) {
        const prof = profiles.find((p) => p && p.id === c.profileId);
        if (!prof) continue;
        const kase = (state.viralRefs || []).find((v) => v && v.id === c.caseId && (v.hasLivePhoto || (Array.isArray(v.liveMedia) && v.liveMedia.some((m) => m && m.video))))
          || pickedCase;
        if (kase) return { prof, kase, combo: c };
      }
      return null;
    };
    if (hasPerf) {
      const slot = Math.min(genToday, dailyLiveTarget - 1);
      if (slot < quota.proven) {
        quotaTier = 'proven';
        const pick = findPair(perf.proven);
        if (pick) { genProf = pick.prof; genCase = pick.kase; }
      } else if (slot < quota.proven + quota.variant) {
        quotaTier = 'variant';
        const pick = findPair(perf.proven) || findPair(perf.variant);
        if (pick) {
          genProf = pick.prof;
          const usedCases = new Set((state.graphicNotes || []).filter((n) => n && n.viralRefId).map((n) => n.viralRefId));
          const altCase = liveCasePool(state)
            .filter((v) => v && v.id !== pick.combo.caseId)
            .sort((a, b) => (Number(usedCases.has(a.id)) - Number(usedCases.has(b.id))))[0];
          genCase = altCase || pickedCase;
        }
      } else {
        quotaTier = 'explore';
      }
    }
    const legacyType = (fn.bottleneck === 'exposure' || !hasAnyWinner(state)) ? 'explore' : 'generate_live';
    const actionType = hasPerf ? (quotaTier === 'explore' ? 'explore' : 'generate_live') : legacyType;
    actions.push({
      type: actionType,
      profileId: genProf.id,
      caseId: genCase.id,
      ...(hasPerf ? { quotaTier, quota } : {}),
    });
  }

  // 重动作优先级 4：赢家 / 相对赢家单变量进化
  if (ap.autoEvolve !== false) {
    actions.push({ type: 'evolve', bottleneck: fn.bottleneck || '' });
  }

  return dedupeAndCap(actions, { maxHeavy: 1 });
}

export async function executeActions(actions = [], { state, service, runner } = {}) {
  const scoped = scopeStateByPlatforms(state || {});
  const activeProfiles = activeAutopilotProfiles(scoped);
  const activeCases = liveCasePool(scoped);
  const actionsTaken = [];
  for (const act of actions) {
    if (act.type === 'assemble_note') {
      const asm = service.assembleNoteFromMedia({ ids: act.ids, profileId: act.profileId });
      if (asm && asm.ok && asm.note) {
        actionsTaken.push(`0 积分自动组装实况图文「${asm.note.title}」进入待发布`);
      }
    } else if (act.type === 'sync_metrics') {
      if (runner && typeof runner.startTaskAsync === 'function') {
        const syncTask = service.dispatchTask({
          command: 'fetch_metrics',
          prompt: '自动驾驶定时抓取小红书/抖音图文曝光与出单数据',
          contextRefs: { contentType: 'note' },
        });
        runner.startTaskAsync(syncTask.taskId);
        actionsTaken.push('已派发全渠道图文数据自动同步');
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
          const genTask = service.dispatchTask({
            command: 'generate_image',
            prompt: `自动驾驶${tag}：基于爆款实况「${pickedCase.title || pickedCase.id}」为「${targetProf.shortTitle || targetProf.title}」0积分造 Live`,
            contextRefs: {
              contentType: 'note',
              profileId: targetProf.id,
              viralRefId: pickedCase.id,
              isReplicateModal: true,
              replicateOutputMode: 'live',
              enableLivePhoto: true,
              livePhotoMode: 'ai',
              liveReplicateEditMode: 'product_only',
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
        title: '0 积分组装待发实况图文',
        detail: `使用 ${(a.ids || []).length} 条未使用 Live 素材，关联商品「${(p && (p.shortTitle || p.title) || '').slice(0, 16) || '默认商品'}」`,
        checked: true,
      };
    },
    sync_metrics: () => ({
      type: 'sync_metrics',
      ruleKey: 'autoSyncMetrics',
      title: '同步全渠道数据',
      detail: '抓取小红书与抖店已发图文的曝光、点击与出单数据',
      checked: true,
    }),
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
      return {
        type: a.type,
        ruleKey: 'autoGenerateLive',
        title: '0 积分冷启动探索造 Live',
        detail: `商品「${(p && (p.shortTitle || p.title) || '').slice(0, 14) || '默认'}」× 案例「${(v && v.title || '').slice(0, 14) || '实况案例'}」（Seedance VIP 0积分）`,
        checked: true,
      };
    },
    generate_live: (a) => {
      const p = profiles.find((x) => x && x.id === a.profileId);
      const v = virals.find((x) => x && x.id === a.caseId);
      return {
        type: a.type,
        ruleKey: 'autoGenerateLive',
        title: '0 积分日目标造 Live',
        detail: `商品「${(p && (p.shortTitle || p.title) || '').slice(0, 14) || '默认'}」× 案例「${(v && v.title || '').slice(0, 14) || '实况案例'}」（Seedance VIP 0积分）`,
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
      const summaryMsg = actionsTaken.length > 0
        ? actionsTaken.join('；')
        : `巡航完成：资产与待发队列正常（待发 ${pendingNotes.length} 篇），持续监控中`;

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
