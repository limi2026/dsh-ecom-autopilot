import test from 'node:test';
import assert from 'node:assert/strict';
import { planTick, executeActions, leastCoveredProfile, leastUsedCase, syncDue, getActiveWaitingAuthTask, hasWaitingAuth, describePlannedActions, diagnoseLiveMatrixGap } from '../core/autopilot.mjs';

const DAY = 86400000;
const NOW = Date.parse('2026-12-18T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

test('planTick: syncDue ignores lastTickAt and only checks lastMetricsSyncAt (regression for root cause 1)', () => {
  const state = {
    autopilot: {
      enabled: true,
      autoSyncMetrics: true,
      lastTickAt: iso(NOW - 60000), // 1 min ago!
      lastMetricsSyncAt: iso(NOW - 7 * 3600000), // 7h ago -> due!
      dailyLiveTarget: 3,
      dailyNoteTarget: 3,
    },
    baseProfiles: [{ id: 'p1', title: '商品1' }],
    viralRefs: [{ id: 'v1', hasLivePhoto: true }],
    graphicNotes: [{ id: 'n1', baseProfileId: 'p1', publishStatus: 'published', publishedAt: iso(NOW - 3 * DAY) }],
    raceMetrics: [{ id: 'r1', noteId: 'n1', contentType: 'note', status: '观察中', exposure: 30, createdAt: iso(NOW - 3 * DAY) }],
    queue: [],
    tasks: [],
  };

  assert.equal(syncDue(state.autopilot, NOW), true);
  const actions = planTick(state, { mediaAssets: [], now: NOW });
  assert.equal(actions.some((a) => a.type === 'sync_metrics'), true);
  assert.equal(actions.some((a) => a.type === 'publish'), false, 'never dispatches publish');
});

test('planTick: counts only TODAY live assets against dailyLiveTarget (regression for root cause 4)', () => {
  const yesterdayAssets = Array.from({ length: 5 }, (_, i) => ({
    id: `m${i}`, mediaType: 'live', usedCount: 1, createdAt: iso(NOW - 2 * DAY),
  }));
  const state = {
    autopilot: {
      enabled: true,
      autoSyncMetrics: true,
      lastMetricsSyncAt: iso(NOW - 3600000), // synced 1h ago -> not due
      dailyLiveTarget: 3,
      dailyNoteTarget: 2,
      autoPatrol: false,
    },
    baseProfiles: [{ id: 'p1', title: '商品1' }, { id: 'p2', title: '商品2' }],
    viralRefs: [
      { id: 'v1', hasLivePhoto: true },
      { id: 'v2', hasLivePhoto: true },
      { id: 'v3', hasLivePhoto: true },
    ],
    graphicNotes: [
      { id: 'n1', baseProfileId: 'p1', viralRefId: 'v1', publishStatus: 'published', publishedAt: iso(NOW - 2 * DAY) },
      { id: 'n2', baseProfileId: 'p1', viralRefId: 'v1', publishStatus: 'published', publishedAt: iso(NOW - 1 * DAY) },
    ],
    raceMetrics: [
      { id: 'r1', noteId: 'n1', contentType: 'note', status: '观察中', exposure: 25, createdAt: iso(NOW - 2 * DAY) },
    ],
    queue: [
      { id: 'q1', noteId: 'n3', contentType: 'note', publishStatus: 'ready' },
      { id: 'q2', noteId: 'n4', contentType: 'note', publishStatus: 'ready' },
    ],
    tasks: [],
  };

  // Yesterday had 5 live assets, today has 0 -> should still dispatch explore/generate_live
  const actions = planTick(state, { mediaAssets: yesterdayAssets, now: NOW });
  const gen = actions.find((a) => a.type === 'explore' || a.type === 'generate_live');
  assert.ok(gen, 'should plan generation because todayLiveCount is 0 < 3');
  // Rotates away from p1 and v1
  assert.equal(gen.profileId, 'p2', 'rotates to least covered profile p2');
  assert.notEqual(gen.caseId, 'v1', 'rotates away from already used case v1');
  assert.equal(leastCoveredProfile(state, NOW).id, 'p2');
  assert.notEqual(leastUsedCase(state).id, 'v1');
});

test('planTick: prioritizes waiting_auth and enforces max 1 heavy action', () => {
  const authState = {
    autopilot: { enabled: true },
    baseProfiles: [{ id: 'p1' }],
    tasks: [{ taskId: 't1', status: 'waiting_auth' }],
  };
  const a1 = planTick(authState, { now: NOW });
  assert.deepEqual(a1, [{ type: 'wait_auth' }]);

  const busyState = {
    autopilot: { enabled: true, autoSyncMetrics: true, autoPatrol: true, autoGenerateLive: true, autoEvolve: true },
    baseProfiles: [{ id: 'p1' }],
    viralRefs: [{ id: 'v1', hasLivePhoto: true }],
    raceMetrics: [{ id: 'r1', noteId: 'n1', contentType: 'note', status: '观察中', exposure: 10 }],
    queue: [],
    tasks: [],
  };
  const a2 = planTick(busyState, {
    mediaAssets: [{ id: 'm1', mediaType: 'live', usedCount: 0, baseProfileId: 'p1', createdAt: iso(NOW - 3 * DAY) }],
    now: NOW,
  });
  // Light action assemble_note + at most 1 heavy action
  const heavy = a2.filter((x) => ['sync_metrics', 'patrol', 'explore', 'generate_live', 'evolve'].includes(x.type));
  assert.equal(heavy.length, 1);
  assert.equal(a2.some((x) => x.type === 'assemble_note'), true);
  assert.equal(a2.some((x) => x.type === 'publish'), false);
});

test('planTick: 订单导向 70/20/10 槽位（有历史业绩时 proven/variant/explore 按今日已造数量切换）', () => {
  const baseState = {
    autopilot: {
      enabled: true,
      autoSyncMetrics: true,
      lastMetricsSyncAt: iso(NOW - 3600000),
      dailyLiveTarget: 10,
      dailyNoteTarget: 3,
      autoPatrol: false,
      autoEvolve: false,
    },
    baseProfiles: [{ id: 'p1', title: '商品1' }, { id: 'p2', title: '商品2' }],
    viralRefs: [{ id: 'v1', hasLivePhoto: true }, { id: 'v2', hasLivePhoto: true }],
    graphicNotes: [
      { id: 'h_proven', baseProfileId: 'p1', viralRefId: 'v1', sceneId: 'scA', publishStatus: 'published', publishedAt: iso(NOW - 2 * DAY) },
      { id: 'h_variant', baseProfileId: 'p1', viralRefId: 'v1', sceneId: 'scB', publishStatus: 'published', publishedAt: iso(NOW - 2 * DAY) },
    ],
    raceMetrics: [
      { id: 'r_proven', noteId: 'h_proven', contentType: 'note', baseProfileId: 'p1', status: '观察中', exposure: 1000, clicks: 20, orders: 3, price: 19.9, updatedAt: iso(NOW - 1 * DAY) },
      { id: 'r_variant', noteId: 'h_variant', contentType: 'note', baseProfileId: 'p1', status: '观察中', exposure: 800, clicks: 15, orders: 0, price: 19.9, updatedAt: iso(NOW - 1 * DAY) },
    ],
    queue: [
      { id: 'q1', noteId: 'n1', contentType: 'note', publishStatus: 'ready' },
      { id: 'q2', noteId: 'n2', contentType: 'note', publishStatus: 'ready' },
      { id: 'q3', noteId: 'n3', contentType: 'note', publishStatus: 'ready' },
    ],
    tasks: [],
  };
  const liveAssets = (count) => Array.from({ length: count }, (_, i) => ({
    id: `m_today_${i}`, mediaType: 'live', usedCount: 1, baseProfileId: 'p1', createdAt: iso(NOW - 60000),
  }));
  const a0 = planTick(baseState, { mediaAssets: liveAssets(0), now: NOW });
  const gen0 = a0.find((a) => a.type === 'explore' || a.type === 'generate_live');
  assert.equal(gen0.quotaTier, 'proven', '第 1 槽命中已验证组合');
  assert.equal(gen0.type, 'generate_live');
  assert.deepEqual(gen0.quota, { total: 10, proven: 7, variant: 2, explore: 1 });

  const a7 = planTick(baseState, { mediaAssets: liveAssets(7), now: NOW });
  const gen7 = a7.find((a) => a.type === 'explore' || a.type === 'generate_live');
  assert.equal(gen7.quotaTier, 'variant', '第 8 槽进入单变量变体配额');
  assert.notEqual(gen7.caseId, 'v1', '变体槽优先换用未用过的案例');

  const a9 = planTick(baseState, { mediaAssets: liveAssets(9), now: NOW });
  const gen9 = a9.find((a) => a.type === 'explore' || a.type === 'generate_live');
  assert.equal(gen9.quotaTier, 'explore', '最后 1 槽探索新组合');
  assert.equal(gen9.type, 'explore');
});

test('planTick: 陈旧 waiting_auth / 僵尸 pending 不阻断巡航，真实登录失效才返回 wait_auth 并附带扫码登录信息', () => {
  const oldAuth = {
    taskId: 't_old_auth', command: 'generate_image', status: 'waiting_auth',
    updatedAt: iso(NOW - 40 * 60000),
    authPrompt: { reason: '旧登录提示', authUrl: 'https://jimeng.jianying.com/ai-tool/generate/', authImage: 'auth_old.png' },
  };
  const newerDone = { taskId: 't_done_after', command: 'fetch_metrics', status: 'done', updatedAt: iso(NOW - 10 * 60000) };
  const stalePending = { taskId: 't_zombie', command: 'generate_image', status: 'pending', updatedAt: iso(NOW - 5 * 3600000) };
  const base = {
    autopilot: { enabled: true, autoSyncMetrics: false, autoPatrol: false, autoEvolve: false, dailyLiveTarget: 3, dailyNoteTarget: 3 },
    baseProfiles: [{ id: 'p1' }],
    viralRefs: [],
    graphicNotes: [],
    raceMetrics: [],
    queue: [],
    tasks: [oldAuth, newerDone, stalePending],
  };
  assert.equal(hasWaitingAuth(base, { now: NOW }), false, '陈旧 waiting_auth 且之后有成功任务，不得再判登录失效');
  assert.equal(getActiveWaitingAuthTask(base, { now: NOW }), null);
  const aOld = planTick(base, { mediaAssets: [], now: NOW });
  assert.equal(aOld.some((x) => x.type === 'wait_auth'), false);
  assert.equal(aOld.some((x) => x.type === 'monitoring'), false, '僵尸 pending 任务不得阻断巡航');

  const freshAuth = {
    taskId: 't_fresh_auth', command: 'publish_product', status: 'waiting_auth',
    updatedAt: iso(NOW - 5 * 60000),
    contextRefs: { publishPlatform: 'douyin' },
    authPrompt: {
      reason: '抖店需要扫码登录',
      authUrl: 'https://fxg.jinritemai.com/login/common',
      authImage: 'auth_qr_fresh.png',
      qrDetected: true,
      capturedAt: iso(NOW - 5 * 60000),
    },
  };
  const stFresh = { ...base, tasks: [freshAuth, stalePending] };
  assert.equal(hasWaitingAuth(stFresh, { now: NOW }), true);
  assert.deepEqual(planTick(stFresh, { now: NOW }), [{ type: 'wait_auth' }]);
  const desc = describePlannedActions(stFresh, [{ type: 'wait_auth' }], { now: NOW });
  assert.equal(desc[0].type, 'wait_auth');
  assert.equal(desc[0].auth.authUrl, 'https://fxg.jinritemai.com/login/common');
  assert.equal(desc[0].auth.authImage, 'auth_qr_fresh.png');
  assert.equal(desc[0].auth.qrDetected, true);
  assert.ok(Array.isArray(desc[0].auth.loginPages) && desc[0].auth.loginPages.some((p) => p.loginUrl), '须返回平台直达登录页链接');

  const stRecovered = { ...base, tasks: [freshAuth, { taskId: 't_done_new', command: 'fetch_metrics', status: 'done', updatedAt: iso(NOW - 60000) }] };
  assert.equal(hasWaitingAuth(stRecovered, { now: NOW }), false, '等待登录后若有任务成功执行，说明登录已恢复');
});

test('planTick: 自动造 Live/自动组图文严禁选择已删除、已下架或停用平台隐藏的旧商品', () => {
  const state = {
    platforms: {
      xhs: { enabled: true, selectorsKey: 'xhsArk' },
      douyin: { enabled: false, selectorsKey: 'douyin' },
    },
    autopilot: {
      enabled: true,
      autoSyncMetrics: false,
      autoPatrol: false,
      autoEvolve: false,
      autoGenerateLive: true,
      autoAssembleNote: true,
      dailyLiveTarget: 3,
      dailyNoteTarget: 2,
    },
    baseProfiles: [
      { id: 'p_xhs', platform: 'xhs', publishStatus: 'published', title: '当前小红书商品' },
      { id: 'p_hidden', platform: 'douyin', publishStatus: 'published', title: '停用平台旧商品' },
      { id: 'p_delisted', platform: 'xhs', publishStatus: 'delisted', title: '已下架商品' },
    ],
    viralRefs: [
      { id: 'case_xhs', platform: 'xhs', hasLivePhoto: true, liveMedia: [{ video: 'case_xhs.mp4' }] },
      { id: 'case_dy', platform: 'douyin', hasLivePhoto: true, liveMedia: [{ video: 'case_dy.mp4' }] },
    ],
    graphicNotes: [
      { id: 'n_xhs', baseProfileId: 'p_xhs', viralRefId: 'case_xhs', publishStatus: 'published', updatedAt: iso(NOW - 2 * DAY) },
      // 旧隐藏平台商品无近期图文，按旧逻辑会被选成“覆盖最少”
      { id: 'n_hidden', baseProfileId: 'p_hidden', viralRefId: 'case_xhs', publishStatus: 'published', updatedAt: iso(NOW - 30 * DAY) },
    ],
    queue: [],
    raceMetrics: [],
    tasks: [],
  };
  const mediaAssets = [
    { id: 'm_deleted_orphan', mediaType: 'live', sourceKind: 'note', usedCount: 0, baseProfileId: 'p_deleted_ghost', createdAt: iso(NOW - 3 * DAY) },
    { id: 'm_hidden_old', mediaType: 'live', sourceKind: 'note', usedCount: 0, baseProfileId: 'p_hidden', createdAt: iso(NOW - 3 * DAY) },
    { id: 'm_viral_case', mediaType: 'live', sourceKind: 'viral', usedCount: 0, baseProfileId: '', createdAt: iso(NOW - 3 * DAY) },
    { id: 'm_unbound_live', mediaType: 'live', sourceKind: 'note', usedCount: 0, baseProfileId: '', createdAt: iso(NOW - 3 * DAY) },
    { id: 'm_xhs_own_live', mediaType: 'live', sourceKind: 'note', usedCount: 0, baseProfileId: 'p_xhs', createdAt: iso(NOW - 3 * DAY) },
  ];

  assert.equal(leastCoveredProfile(state, NOW).id, 'p_xhs', '只能从当前启用平台的有效商品中选择');
  const actions = planTick(state, { mediaAssets, now: NOW });
  const gen = actions.find((a) => a.type === 'explore' || a.type === 'generate_live');
  assert.ok(gen, '当前有效商品存在，应继续自动造 Live');
  assert.equal(gen.profileId, 'p_xhs', '自动造 Live 不得选择隐藏/已下架/已删除商品');
  assert.notEqual(gen.profileId, 'p_hidden');
  assert.notEqual(gen.profileId, 'p_delisted');
  assert.equal(gen.caseId, 'case_xhs', '停用平台的案例也不得进入自动造 Live');

  const asm = actions.find((a) => a.type === 'assemble_note');
  assert.ok(asm, '有归属当前有效商品的未使用原创 Live 素材，应可自动组图文');
  assert.equal(asm.profileId, 'p_xhs', '自动组图文必须绑定当前有效商品');
  assert.deepEqual(asm.ids, ['m_xhs_own_live'], '严禁将外部案例(sourceKind=viral)、无归属或已删除/隐藏商品素材纳入自动组图文');
  assert.equal(asm.viralRefId, 'case_xhs', '案例仅作为文案结构参考透传，不拿案例素材当配图');

  const noActive = {
    ...state,
    baseProfiles: [
      { id: 'p_hidden', platform: 'douyin', publishStatus: 'published', title: '停用平台旧商品' },
      { id: 'p_delisted', platform: 'xhs', publishStatus: 'delisted', title: '已下架商品' },
    ],
    graphicNotes: [],
  };
  assert.deepEqual(planTick(noActive, { mediaAssets, now: NOW }), [{ type: 'waiting_product' }], '无有效商品时应等待人工处理，而不是回退到隐藏/已删除商品');
});

test('planTick: 待发库存达到 dailyNoteTarget * 3 水位上限时暂停造 Live/巡检/进化，但仍允许数据同步', () => {
  const fullQueue = Array.from({ length: 6 }, (_, i) => ({
    id: `q_full_${i}`, noteId: `n_full_${i}`, contentType: 'note', publishStatus: 'ready',
  }));
  const baseState = {
    autopilot: {
      enabled: true,
      autoSyncMetrics: true,
      lastMetricsSyncAt: iso(NOW - 3600000), // 1h 前刚同步，未到期
      dailyLiveTarget: 6,
      dailyNoteTarget: 2, // 上限 2 * 3 = 6
      autoPatrol: true,
      autoGenerateLive: true,
      autoEvolve: true,
    },
    baseProfiles: [{ id: 'p1', title: '勃艮第红手机壳' }],
    viralRefs: [{ id: 'v1', hasLivePhoto: true }],
    graphicNotes: [{ id: 'n_pub', baseProfileId: 'p1', publishStatus: 'published', publishedAt: iso(NOW - 2 * DAY) }],
    raceMetrics: [{ id: 'r1', noteId: 'n_pub', baseProfileId: 'p1', contentType: 'note', status: '观察中', exposure: 100 }],
    queue: fullQueue,
    tasks: [],
  };

  const actionsWhenSynced = planTick(baseState, { mediaAssets: [], now: NOW });
  assert.equal(actionsWhenSynced.length, 0, '待发池已满 6 篇且数据未过期时，不继续派发造 Live / 巡检 / 进化');

  const dueSyncState = {
    ...baseState,
    autopilot: { ...baseState.autopilot, lastMetricsSyncAt: iso(NOW - 7 * 3600000) },
  };
  const actionsWhenSyncDue = planTick(dueSyncState, { mediaAssets: [], now: NOW });
  assert.deepEqual(actionsWhenSyncDue, [{ type: 'sync_metrics' }], '待发池已满但数据同步到期时，仍允许同步数据');
});

test('黄金实况矩阵缺口反推造 Live + 赢家本品实况 0 积分二次换文案复用', async () => {
  const fourCoverLives = Array.from({ length: 4 }, (_, i) => ({
    id: `m_cov_${i}`,
    mediaType: 'live',
    sourceKind: 'note',
    usedCount: 1,
    baseProfileId: 'p1',
    video: `own_cov_${i}.mp4`,
    tags: ['封面首图', '阳光通透', '手持背面'],
    createdAt: iso(NOW - 2 * DAY),
  }));
  const gap = diagnoseLiveMatrixGap(fourCoverLives, 'p1');
  assert.equal(gap.gapKey, 'lifestyle', '光影封面已满 4 条时，下一缺口应优先指向生活场景实况');

  const state = {
    autopilot: {
      enabled: true,
      autoSyncMetrics: false,
      autoPatrol: false,
      autoEvolve: false,
      autoGenerateLive: true,
      autoAssembleNote: true,
      dailyLiveTarget: 4,
      dailyNoteTarget: 2,
    },
    baseProfiles: [{ id: 'p1', title: '勃艮第红透明壳' }],
    viralRefs: [
      { id: 'v_swipe', title: '左滑看我拯救这个颜色！！', hasLivePhoto: true, liveMedia: [{ video: 'sw.mp4' }] },
      { id: 'v_sun', title: '阳光下通透实拍', hasLivePhoto: true, liveMedia: [{ video: 's.mp4' }] },
      { id: 'v_cafe', title: '咖啡馆桌面日常氛围感手机壳', hasLivePhoto: true, liveMedia: [{ video: 'c.mp4' }] },
    ],
    graphicNotes: [],
    raceMetrics: [],
    queue: [],
    tasks: [],
  };
  const acts1 = planTick(state, { mediaAssets: fourCoverLives, now: NOW });
  const gen = acts1.find((a) => a.type === 'explore' || a.type === 'generate_live');
  assert.ok(gen);
  assert.equal(gen.matrixGap.gapKey, 'lifestyle', '造 Live 动作应携带精准矩阵缺口');
  assert.equal(gen.caseId, 'v_cafe', '缺生活场景时应优先挑选咖啡馆/日常场景对标案例');

  // 赢家本品实况 0 积分二次换文案复用（外部案例赢家严禁复用）
  const winnerAssets = [
    { id: 'm_viral_win', mediaType: 'live', sourceKind: 'case', rsiStatus: 'winner', usedCount: 1, baseProfileId: '', video: 'ext.mp4', createdAt: iso(NOW - 3 * DAY) },
    { id: 'm_own_win', mediaType: 'live', sourceKind: 'note', rsiStatus: 'winner', usedCount: 2, baseProfileId: 'p1', video: 'own_win.mp4', createdAt: iso(NOW - 3 * DAY) },
    { id: 'm_own_detail', mediaType: 'image', sourceKind: 'profile', usedCount: 0, baseProfileId: 'p1', image: '001.jpg', createdAt: iso(NOW - 3 * DAY) },
  ];
  const acts2 = planTick(state, { mediaAssets: winnerAssets, now: NOW });
  const asm = acts2.find((a) => a.type === 'assemble_note');
  assert.ok(asm, '无全新未使用实况但有本品赢家实况时，应允许 0 积分二次换文案组装');
  assert.equal(asm.reuseWinner, true);
  assert.equal(asm.ids[0], 'm_own_win', '首图锚点必须为本品赢家实况，绝不选外部案例');
  assert.equal(asm.ids.includes('m_viral_win'), false);

  // 待发队列中已包含该赢家视频时不再重复塞入待发池
  const stateWithPendingSameWin = {
    ...state,
    graphicNotes: [{ id: 'n_pending_win', baseProfileId: 'p1', liveMedia: [{ video: 'own_win.mp4' }] }],
    queue: [{ id: 'q_pending_win', noteId: 'n_pending_win', contentType: 'note', publishStatus: 'ready' }],
  };
  const acts3 = planTick(stateWithPendingSameWin, { mediaAssets: winnerAssets, now: NOW });
  assert.equal(acts3.some((a) => a.type === 'assemble_note'), false, '待发池已包含同一赢家实况时不再重复组装');

  // 验证 executeActions 派发自动驾驶造 Live 时严格锁定：仅复刻案例封面(index 0)、只做换产品(product_only)、禁止混入原内页(onlyGeneratedSlides)
  let dispatchedPayload = null;
  await executeActions([gen], {
    state,
    service: {
      dispatchTask(payload) {
        dispatchedPayload = payload;
        return { taskId: 'tsk_mock_cover_only' };
      },
    },
    runner: { startTaskAsync() {} },
  });
  assert.ok(dispatchedPayload);
  assert.deepEqual(dispatchedPayload.contextRefs.replicateSelectedIndices, [0], '自动驾驶造 Live 必须仅复刻爆款案例封面第 1 张');
  assert.equal(dispatchedPayload.contextRefs.onlyGeneratedSlides, true, '必须开启 onlyGeneratedSlides 防止未复刻的外部案例原内页混入产物');
  assert.equal(dispatchedPayload.contextRefs.liveReplicateEditMode, 'product_only', '自动驾驶造 Live 必须锁定单一最高 ROI 模式：换产品');
});

test('planTick: 已有本品实况的案例封面严禁重复造 Live，所有封面造完自动巡检找新案例', () => {
  const base = {
    autopilot: {
      enabled: true,
      autoSyncMetrics: false,
      autoPatrol: true,
      autoGenerateLive: true,
      autoAssembleNote: false,
      dailyLiveTarget: 6,
      dailyNoteTarget: 5,
    },
    baseProfiles: [{ id: 'p1', title: '勃艮第红透明壳' }],
    viralRefs: [
      { id: 'v1', hasLivePhoto: true, liveMedia: [{ video: 'c1.mp4' }] },
      { id: 'v2', hasLivePhoto: true, liveMedia: [{ video: 'c2.mp4' }] },
      { id: 'v3', hasLivePhoto: true, liveMedia: [{ video: 'c3.mp4' }] },
    ],
    graphicNotes: [],
    queue: [],
    raceMetrics: [],
    tasks: [],
  };

  // 1) v1、v2 在素材库中已有本品实况，必须只挑未造过的 v3
  const partialAssets = [
    { id: 'm1', mediaType: 'live', sourceKind: 'note', baseProfileId: 'p1', sourceViralRefId: 'v1', usedCount: 1, createdAt: iso(NOW - DAY) },
    { id: 'm2', mediaType: 'live', sourceKind: 'note', baseProfileId: 'p1', sourceViralRefId: 'v2', usedCount: 1, createdAt: iso(NOW - DAY) },
  ];
  const acts1 = planTick(base, { mediaAssets: partialAssets, now: NOW });
  const gen1 = acts1.find((a) => a.type === 'explore' || a.type === 'generate_live');
  assert.ok(gen1, '还有未造过的封面 v3，应派发造 Live');
  assert.equal(gen1.caseId, 'v3', '必须跳过已有实况的 v1/v2，只选未造过的 v3');

  // 2) v1、v2、v3 全部造过实况后，严禁重复造，自动转为 patrol 找新案例
  const allDoneAssets = [
    ...partialAssets,
    { id: 'm3', mediaType: 'live', sourceKind: 'note', baseProfileId: 'p1', sourceViralRefId: 'v3', usedCount: 1, createdAt: iso(NOW - DAY) },
  ];
  const acts2 = planTick(base, { mediaAssets: allDoneAssets, now: NOW });
  assert.equal(acts2.some((a) => a.type === 'explore' || a.type === 'generate_live'), false, '所有封面都已造过时严禁重复造 Live');
  const pat = acts2.find((a) => a.type === 'patrol');
  assert.ok(pat, '所有现有案例封面造完后应自动派发 patrol 巡检寻找新案例');
  assert.equal(pat.reason, 'existing_cases_exhausted');
});

test('整套复刻案例配图（上限4张）+ 同案例原序优先 + 未当过封面轮换裂变（过滤正面/侧面，内页可复用）', async () => {
  const multiSlideState = {
    autopilot: {
      enabled: true,
      autoSyncMetrics: false,
      autoPatrol: false,
      autoGenerateLive: true,
      autoAssembleNote: true,
      dailyLiveTarget: 6,
      dailyNoteTarget: 5,
    },
    baseProfiles: [{ id: 'p1', title: '勃艮第红透明壳' }],
    viralRefs: [
      {
        id: 'vr_5slides',
        title: '5图爆款案例',
        hasLivePhoto: true,
        liveMedia: [
          { image: 'c1.jpg', video: 'c1.mp4', isLive: true },
          { image: 'c2.jpg', video: 'c2.mp4', isLive: true },
          { image: 'c3.jpg', video: 'c3.mp4', isLive: true },
          { image: 'c4.jpg', video: 'c4.mp4', isLive: true },
          { image: 'c5.jpg', video: 'c5.mp4', isLive: true },
        ],
      },
    ],
    graphicNotes: [],
    queue: [],
    raceMetrics: [],
    tasks: [],
  };

  // 1) 造 Live 派发：复刻案例全部实况图（上限 4 张）且标 assetOnly: true
  const actsGen = planTick(multiSlideState, { mediaAssets: [], now: NOW });
  const genAct = actsGen.find((a) => a.type === 'explore' || a.type === 'generate_live');
  assert.ok(genAct);
  let dispatched = null;
  await executeActions([genAct], {
    state: multiSlideState,
    service: {
      dispatchTask(payload) { dispatched = payload; return { taskId: 'tsk_full_set' }; },
    },
    runner: { startTaskAsync() {} },
  });
  assert.deepEqual(dispatched.contextRefs.replicateSelectedIndices, [0, 1, 2, 3], '应复刻案例全部实况配图（上限 4 张）');
  assert.equal(dispatched.contextRefs.assetOnly, true, '自动驾驶整套复刻应以 assetOnly 入素材库，交由 Copy-First 组装文案');

  // 2) 第 1 次组装：严格按原案例顺序 [s0, s1, s2, s3]
  const freshSet = [
    { id: 'm_s0', mediaType: 'live', sourceKind: 'note', baseProfileId: 'p1', sourceViralRefId: 'vr_5slides', slideIndex: 0, viewSide: 'back', usedCount: 0, coverCount: 0, createdAt: iso(NOW - DAY) },
    { id: 'm_s1', mediaType: 'live', sourceKind: 'note', baseProfileId: 'p1', sourceViralRefId: 'vr_5slides', slideIndex: 1, viewSide: 'front_screen', usedCount: 0, coverCount: 0, createdAt: iso(NOW - DAY) },
    { id: 'm_s2', mediaType: 'live', sourceKind: 'note', baseProfileId: 'p1', sourceViralRefId: 'vr_5slides', slideIndex: 2, viewSide: 'back', usedCount: 0, coverCount: 0, createdAt: iso(NOW - DAY) },
    { id: 'm_s3', mediaType: 'live', sourceKind: 'note', baseProfileId: 'p1', sourceViralRefId: 'vr_5slides', slideIndex: 3, viewSide: 'side', usedCount: 0, coverCount: 0, createdAt: iso(NOW - DAY) },
  ];
  const acts1 = planTick(multiSlideState, { mediaAssets: freshSet, now: NOW });
  const asm1 = acts1.find((a) => a.type === 'assemble_note');
  assert.ok(asm1);
  assert.equal(asm1.assemblyStrategy, 'case_original_order');
  assert.deepEqual(asm1.ids, ['m_s0', 'm_s1', 'm_s2', 'm_s3'], '首次组装必须严格按案例原顺序');

  // 3) 第 2 次组装（原序已发：全员 usedCount=1，m_s0 的 coverCount=1）：
  //    跳过已当封面的 m_s0、跳过不适合做封面的正面图 m_s1 与侧面图 m_s3，提拔未当过封面的背面图 m_s2 做 P1，内页复用同案例其他实况
  const afterFirst = freshSet.map((m) => ({
    ...m,
    usedCount: 1,
    coverCount: m.id === 'm_s0' ? 1 : 0,
  }));
  const acts2 = planTick(multiSlideState, { mediaAssets: afterFirst, now: NOW });
  const asm2 = acts2.find((a) => a.type === 'assemble_note');
  assert.ok(asm2);
  assert.equal(asm2.assemblyStrategy, 'case_cover_rotation');
  assert.equal(asm2.ids[0], 'm_s2', '轮换封面必须挑选未当过封面且适合做封面的背面实况 m_s2');
  assert.deepEqual(asm2.ids, ['m_s2', 'm_s0', 'm_s1', 'm_s3'], '内页应复用同案例其余实况保持连拍一致性');

  // 4) 第 3 次组装（m_s0 和 m_s2 均已当过封面，仅剩 front_screen 和 side）：不再强行拿不适合的图或旧封面重复组装
  const afterSecond = afterFirst.map((m) => ({
    ...m,
    usedCount: 2,
    coverCount: (m.id === 'm_s0' || m.id === 'm_s2') ? 1 : 0,
  }));
  const acts3 = planTick(multiSlideState, { mediaAssets: afterSecond, now: NOW });
  assert.equal(acts3.some((a) => a.type === 'assemble_note'), false, '所有适合做封面的实况都当过封面后，严禁重复当封面');

  // 5) 多图案例若目前只造出 1 张（未齐套），严禁提前组装 1 图笔记，必须直接派发造 Live 补齐剩余张 [1, 2, 3]
  const partialOnlyOne = [
    { id: 'm_only_p1', mediaType: 'live', sourceKind: 'note', baseProfileId: 'p1', sourceViralRefId: 'vr_5slides', slideIndex: 0, viewSide: 'back', usedCount: 0, coverCount: 0, createdAt: iso(NOW - DAY) },
  ];
  const actsPartial = planTick(multiSlideState, { mediaAssets: partialOnlyOne, now: NOW });
  assert.equal(actsPartial.some((a) => a.type === 'assemble_note'), false, '多图案例仅造出 1 张时严禁提前组装 1 图残缺图文');
  const genMissing = actsPartial.find((a) => a.type === 'explore' || a.type === 'generate_live');
  assert.ok(genMissing, '素材不足齐套时必须派发造 Live 补齐剩余配图');
  assert.deepEqual(genMissing.replicateIndices, [1, 2, 3], '应精准补造缺失的 [1, 2, 3] 张实况');
});
