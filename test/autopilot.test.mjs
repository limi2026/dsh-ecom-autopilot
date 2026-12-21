import test from 'node:test';
import assert from 'node:assert/strict';
import { planTick, leastCoveredProfile, leastUsedCase, syncDue, getActiveWaitingAuthTask, hasWaitingAuth, describePlannedActions } from '../core/autopilot.mjs';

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
    { id: 'm_deleted_orphan', mediaType: 'live', usedCount: 0, baseProfileId: 'p_deleted_ghost', createdAt: iso(NOW - 3 * DAY) },
    { id: 'm_hidden_old', mediaType: 'live', usedCount: 0, baseProfileId: 'p_hidden', createdAt: iso(NOW - 3 * DAY) },
    { id: 'm_case_live', mediaType: 'live', usedCount: 0, baseProfileId: '', createdAt: iso(NOW - 3 * DAY) },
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
  assert.ok(asm, '仍有未使用且归属有效的 Live 素材，应可自动组图文');
  assert.equal(asm.profileId, 'p_xhs', '自动组图文必须绑定当前有效商品');
  assert.deepEqual(asm.ids, ['m_case_live'], '已删除/隐藏商品的遗留素材不得进入自动组图文');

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
