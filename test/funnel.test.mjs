import test from 'node:test';
import assert from 'node:assert/strict';
import { computeFunnel, buildDailyPlan, deriveDaysOnline } from '../core/funnel.mjs';
import { buildComboPerformance, computeOrderQuota, resolveMetricGpm, resolveMetricReach } from '../core/gpm-loop.mjs';
import { checkTitleTemplateDup, evaluateNoteCleanupEligibility } from '../core/guards.mjs';

const DAY = 86400000;
const NOW = Date.parse('2026-12-18T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

test('deriveDaysOnline: derives from publishedAt / createdAt and respects larger explicit daysOnline', () => {
  assert.equal(deriveDaysOnline({ createdAt: iso(NOW - 5 * DAY), daysOnline: 0 }, null, NOW), 5);
  assert.equal(deriveDaysOnline({ createdAt: iso(NOW - 10 * DAY), daysOnline: 0 }, { publishedAt: iso(NOW - 3 * DAY) }, NOW), 3);
  assert.equal(deriveDaysOnline({ createdAt: iso(NOW - 2 * DAY), daysOnline: 7 }, null, NOW), 7);
  assert.equal(deriveDaysOnline({}, null, NOW), 0);
});

test('computeFunnel: detects all 6 bottleneck states in funnel order', () => {
  const mkNotes = (count, daysAgo = 3) => Array.from({ length: count }, (_, i) => ({
    id: `n${i}`, publishStatus: 'published', publishedAt: iso(NOW - daysAgo * DAY), baseProfileId: 'p1',
  }));
  const mkRace = (count, { exposure = 300, clicks = 10, orders = 1, daysAgo = 3 } = {}) => Array.from({ length: count }, (_, i) => ({
    id: `r${i}`, noteId: `n${i}`, contentType: 'note', status: '观察中',
    exposure, clicks, orders, createdAt: iso(NOW - daysAgo * DAY),
  }));

  // 1. data stale (never synced)
  const fData = computeFunnel({
    autopilot: { dailyNoteTarget: 2, lastMetricsSyncAt: '' },
    graphicNotes: mkNotes(10),
    raceMetrics: mkRace(10),
  }, undefined, NOW);
  assert.equal(fData.bottleneck, 'data');
  assert.equal(fData.action, 'sync');

  // 2. publish low (published7d < ceil(3 * 7 * 0.5) = 11)
  const fPub = computeFunnel({
    autopilot: { dailyNoteTarget: 3, lastMetricsSyncAt: iso(NOW - 3600000) },
    graphicNotes: mkNotes(2),
    raceMetrics: mkRace(2, { exposure: 400, clicks: 20, orders: 2 }),
  }, undefined, NOW);
  assert.equal(fPub.bottleneck, 'publish');
  assert.equal(fPub.action, 'publish');

  // 3. exposure low (mature median < 200)
  const fExp = computeFunnel({
    autopilot: { dailyNoteTarget: 2, lastMetricsSyncAt: iso(NOW - 3600000) },
    graphicNotes: mkNotes(8),
    raceMetrics: mkRace(8, { exposure: 35, clicks: 0, orders: 0 }),
  }, undefined, NOW);
  assert.equal(fExp.bottleneck, 'exposure');
  assert.equal(fExp.action, 'explore');

  // 4. click low (totalExp >= 500, ctr < 1%)
  const fClick = computeFunnel({
    autopilot: { dailyNoteTarget: 2, lastMetricsSyncAt: iso(NOW - 3600000) },
    graphicNotes: mkNotes(8),
    raceMetrics: mkRace(8, { exposure: 300, clicks: 1, orders: 0 }),
  }, undefined, NOW);
  assert.equal(fClick.bottleneck, 'click');
  assert.equal(fClick.action, 'cover');

  // 5. order / conversion low (totalClicks >= 50, cvr < 2%)
  const fOrder = computeFunnel({
    autopilot: { dailyNoteTarget: 2, lastMetricsSyncAt: iso(NOW - 3600000) },
    graphicNotes: mkNotes(8),
    raceMetrics: mkRace(8, { exposure: 500, clicks: 20, orders: 0 }),
  }, undefined, NOW);
  assert.equal(fOrder.bottleneck, 'order');
  assert.equal(fOrder.action, 'listing');

  // 6. all healthy
  const fOk = computeFunnel({
    autopilot: { dailyNoteTarget: 2, lastMetricsSyncAt: iso(NOW - 3600000) },
    graphicNotes: mkNotes(8),
    raceMetrics: mkRace(8, { exposure: 500, clicks: 20, orders: 2 }),
  }, undefined, NOW);
  assert.equal(fOk.bottleneck, '');
  assert.equal(fOk.action, '');
});

test('buildDailyPlan: rotates products, deduplicates title templates, assigns channels and caps limit', () => {
  const state = {
    autopilot: { dailyNoteTarget: 3 },
    baseProfiles: [
      { id: 'p1', douyinProductId: '3858000001' },
      { id: 'p2', xhsProductId: 'xhs_prod_2' },
      { id: 'p3', douyinProductId: '3858000003' },
    ],
    graphicNotes: [
      // p1 already published twice in last 7 days
      { id: 'pub1', baseProfileId: 'p1', title: '新机刚拿两天手滑摔了一下还好有它', publishStatus: 'published', publishedAt: iso(NOW - 1 * DAY) },
      { id: 'pub2', baseProfileId: 'p1', title: '酒红配透明壳高级感拉满', publishStatus: 'published', publishedAt: iso(NOW - 2 * DAY) },
      // pending notes
      { id: 'n1', baseProfileId: 'p1', title: '新机刚拿两天手滑摔了一下救命壳', publishStatus: 'unpublished', images: ['1.jpg'], hasLivePhoto: false }, // dup template with pub1
      { id: 'n2', baseProfileId: 'p2', title: '勃艮第红实况阳光下太通透了', publishStatus: 'unpublished', images: ['2.jpg'], hasLivePhoto: true },
      { id: 'n3', baseProfileId: 'p3', title: '全包按键磁吸壳防摔实测', publishStatus: 'unpublished', images: ['3.jpg'], hasLivePhoto: false },
      { id: 'n4', baseProfileId: 'p2', title: '通勤党防摔轻薄壳一周体验', publishStatus: 'unpublished', images: ['4.jpg'], hasLivePhoto: false },
      { id: 'n5', baseProfileId: 'p1', title: '透黑壳搭配酒红新机绝了', publishStatus: 'unpublished', images: ['5.jpg'], hasLivePhoto: false },
    ],
    queue: [
      { id: 'q1', noteId: 'n1', contentType: 'note', publishStatus: 'ready', qcPassed: true, updatedAt: iso(NOW - 1000) },
      { id: 'q2', noteId: 'n2', contentType: 'note', publishStatus: 'ready', qcPassed: true, updatedAt: iso(NOW - 2000) },
      { id: 'q3', noteId: 'n3', contentType: 'note', publishStatus: 'ready', qcPassed: true, updatedAt: iso(NOW - 3000) },
      { id: 'q4', noteId: 'n4', contentType: 'note', publishStatus: 'ready', qcPassed: true, updatedAt: iso(NOW - 4000) },
      { id: 'q5', noteId: 'n5', contentType: 'note', publishStatus: 'ready', qcPassed: true, updatedAt: iso(NOW - 5000) },
    ],
  };

  const plan = buildDailyPlan(state, { limit: 3, now: NOW });
  assert.equal(plan.items.length, 3);
  assert.equal(plan.backlog, 2);
  // n1 should be filtered out due to title template dup with pub1
  assert.equal(plan.items.some((it) => it.noteId === 'n1'), false);
  // p2 and p3 have 0 published in 7d, so they come before p1
  assert.ok(plan.items.some((it) => it.noteId === 'n2' && it.channel === 'phone'));
  assert.ok(plan.items.some((it) => it.noteId === 'n3' && it.channel === 'douyin_pc'));
  assert.ok(plan.items.some((it) => it.noteId === 'n4' && it.channel === 'xhs_pc'));
});

test('checkTitleTemplateDup: catches shared 8-char prefix and high bigram similarity', () => {
  assert.equal(checkTitleTemplateDup('新机刚拿两天手滑摔了一下，还好戴着软壳', ['新机刚拿两天手滑摔了一下，还好戴着硬壳']).dup, true);
  assert.equal(checkTitleTemplateDup('换iPhone18pro买壳踩过的3个大坑', ['换iPhone18买壳踩过的3个大坑']).dup, true);
  assert.equal(checkTitleTemplateDup('勃艮第红实况阳光下太通透了', ['换iPhone18买壳踩过的3个大坑']).dup, false);
});

test('有效触达口径：优先真实曝光，曝光缺失时回落 browse 代理且不叠加，漏斗第二格显示观看并标 proxy', () => {
  assert.deepEqual(resolveMetricReach({ exposure: 1200, browse: 300 }), { reach: 1200, exposure: 1200, browse: 300, isProxy: false });
  const proxyInfo = resolveMetricReach({ exposure: 0, browse: 420 });
  assert.deepEqual(proxyInfo, { reach: 420, exposure: 0, browse: 420, isProxy: true });
  assert.deepEqual(resolveMetricReach({ exposure: 0, browse: 0 }), { reach: 0, exposure: 0, browse: 0, isProxy: false });
  assert.equal(resolveMetricGpm({ exposure: 0, browse: 420, orders: 2, price: 20 }), 95.24, '曝光缺失时 GPM 以 browse 代理触达为分母');

  const notes = Array.from({ length: 8 }, (_, i) => ({
    id: `xn${i}`, publishStatus: 'published', publishedAt: iso(NOW - 3 * DAY), baseProfileId: 'p1', xhsNoteId: `6ac9000000000000${i}`,
  }));
  const race = Array.from({ length: 2 }, (_, i) => ({
    id: `xr${i}`, noteId: `xn${i}`, contentType: 'note', platform: 'xhs', status: '观察中',
    exposure: 0, browse: 600, clicks: 12, orders: 1, createdAt: iso(NOW - 3 * DAY),
  }));
  const fn = computeFunnel({
    autopilot: { dailyNoteTarget: 2, lastMetricsSyncAt: iso(NOW - 3600000) },
    graphicNotes: notes,
    raceMetrics: race,
  }, undefined, NOW);
  assert.equal(fn.totalReach, 1200, '两篇各 browse 600，有效触达合计 1200');
  assert.equal(fn.totalBrowse, 1200);
  assert.equal(fn.reachPerNote, 600);
  assert.equal(fn.reachIsProxy, true);
  assert.equal(fn.stages[1].label, '观看');
  assert.equal(fn.stages[1].proxy, true);
  assert.equal(fn.ctr, 0.02, '点击率分母改用有效触达');
  assert.equal(fn.bottleneck, '', '观看 600 ≥ 200、点击率 2% ≥ 1%、转化率达标时无堵点');
  const cleanupVerdict = evaluateNoteCleanupEligibility({
    note: { id: 'xn0', xhsNoteId: '6ac90000000000000' },
    metric: { exposure: 0, browse: 420, orders: 0, daysZeroExposure: 10, xhsNoteId: '6ac90000000000000' },
    cleanDays: 7,
  });
  assert.equal(cleanupVerdict.allowed, false, '仅有 browse 观看代理触达的图文同样禁止按零曝光清理');
});

test('订单导向 70/20/10：computeOrderQuota 与 buildDailyPlan 按已验证/变体/探索配额选篇', () => {
  assert.deepEqual(computeOrderQuota(10), { total: 10, proven: 7, variant: 2, explore: 1 });
  assert.deepEqual(computeOrderQuota(6), { total: 6, proven: 4, variant: 1, explore: 1 });
  assert.deepEqual(computeOrderQuota(1), { total: 1, proven: 0, variant: 0, explore: 1 });

  const openings = ['手滑党防摔实测', '通勤党磁吸实测', '卧室床头实拍款', '咖啡馆桌搭实拍', '公交地铁通勤拍', '周末逛街随手拍', '宿舍书桌实测款', '健身房运动实测'];
  const graphicNotes = [
    { id: 'h_proven', baseProfileId: 'p1', sceneId: 'scA', title: '历史已出单爆款验证篇', publishStatus: 'published', publishedAt: iso(NOW - 2 * DAY) },
    { id: 'h_variant', baseProfileId: 'p1', sceneId: 'scB', title: '历史有流量未出单篇', publishStatus: 'published', publishedAt: iso(NOW - 2 * DAY) },
    ...openings.map((op, i) => ({
      id: `prov_${i}`, baseProfileId: 'p1', sceneId: 'scA', title: `${op}已验证款${i}`, publishStatus: 'unpublished', images: ['001.jpg'], hasLivePhoto: false,
    })),
    ...['对比实拍有流量', '细节特写显质感', '上机实拍看配色'].map((op, i) => ({
      id: `var_${i}`, baseProfileId: 'p1', sceneId: 'scB', title: `${op}变体${i}`, publishStatus: 'unpublished', images: ['001.jpg'], hasLivePhoto: false,
    })),
    ...['新品探索甲款', '新品探索乙款'].map((op, i) => ({
      id: `exp_${i}`, baseProfileId: 'p2', sceneId: 'scNew', title: `${op}${i}`, publishStatus: 'unpublished', images: ['001.jpg'], hasLivePhoto: false,
    })),
  ];
  const queue = graphicNotes.filter((n) => n.id !== 'h_proven' && n.id !== 'h_variant').map((n, i) => ({
    id: `q_${n.id}`, noteId: n.id, contentType: 'note', baseProfileId: n.baseProfileId,
    publishStatus: 'ready', qcPassed: true, updatedAt: iso(NOW - (i + 1) * 1000),
  }));
  const state = {
    autopilot: { dailyNoteTarget: 3 },
    baseProfiles: [{ id: 'p1', douyinProductId: '3858000001' }, { id: 'p2', douyinProductId: '3858000002' }],
    graphicNotes,
    raceMetrics: [
      { id: 'r_proven', noteId: 'h_proven', contentType: 'note', baseProfileId: 'p1', status: '观察中', exposure: 1000, clicks: 20, orders: 3, price: 19.9, updatedAt: iso(NOW - 1 * DAY) },
      { id: 'r_variant', noteId: 'h_variant', contentType: 'note', baseProfileId: 'p1', status: '观察中', exposure: 800, clicks: 15, orders: 0, price: 19.9, updatedAt: iso(NOW - 1 * DAY) },
    ],
    queue,
  };
  const perf = buildComboPerformance(state);
  assert.equal(perf.proven.some((c) => c.comboKey === 'p1::scA' && c.orders === 3), true);
  assert.equal(perf.variant.some((c) => c.comboKey === 'p1::scB'), true);

  const plan = buildDailyPlan(state, { limit: 10, now: NOW });
  assert.equal(plan.items.length, 10);
  const idList = plan.items.map((it) => it.noteId);
  assert.equal(idList.filter((id) => id.startsWith('prov_')).length, 7, '已验证组合占 70%（7/10）');
  assert.equal(idList.filter((id) => id.startsWith('var_')).length, 2, '同商品/相对赢家变体占 20%（2/10）');
  assert.equal(idList.filter((id) => id.startsWith('exp_')).length, 1, '新组合探索占 10%（1/10）');
});

test('computeFunnel: 隔离历史未关联与孤儿商品旧账，不污染当前有效商品漏斗诊断', () => {
  const state = {
    autopilot: { dailyNoteTarget: 2, lastMetricsSyncAt: iso(NOW - 3600000) },
    baseProfiles: [
      { id: 'p_cur', platform: 'xhs', publishStatus: 'published', title: '勃艮第红软边手机壳' },
      { id: 'p_delisted', platform: 'xhs', publishStatus: 'delisted', title: '已下架旧商品' },
    ],
    graphicNotes: Array.from({ length: 8 }, (_, i) => ({
      id: `cur_n${i}`, baseProfileId: 'p_cur', publishStatus: 'published', publishedAt: iso(NOW - 3 * DAY),
    })),
    raceMetrics: [
      // 当前有效商品的 2 条真实笔记：观看 600、点击 18、出单 1
      { id: 'r_cur_1', noteId: 'cur_n0', baseProfileId: 'p_cur', contentType: 'note', platform: 'xhs', status: '观察中', exposure: 0, browse: 600, clicks: 18, orders: 1, createdAt: iso(NOW - 3 * DAY) },
      { id: 'r_cur_2', noteId: 'cur_n1', baseProfileId: 'p_cur', contentType: 'note', platform: 'xhs', status: '观察中', exposure: 0, browse: 600, clicks: 18, orders: 1, createdAt: iso(NOW - 3 * DAY) },
      // 10 条历史老号未关联低观看旧账（若混入会把中位数拉到 20，误判 exposure 堵点）
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `r_old_${i}`, contentType: 'note', platform: 'xhs', status: '观察中', exposure: 0, browse: 20, clicks: 0, orders: 0, createdAt: iso(NOW - 10 * DAY),
      })),
      // 1 条已下架旧商品记录
      { id: 'r_delisted', baseProfileId: 'p_delisted', contentType: 'note', platform: 'xhs', status: '观察中', exposure: 0, browse: 15, clicks: 0, orders: 0, createdAt: iso(NOW - 5 * DAY) },
    ],
  };

  const fn = computeFunnel(state, undefined, NOW);
  assert.equal(fn.matureCount, 2, '只统计归属当前有效商品的 2 条成熟笔记');
  assert.equal(fn.unlinkedRaceCount, 11, '10 条未关联历史旧帖 + 1 条已下架商品记录被隔离');
  assert.equal(fn.reachPerNote, 600, '篇均观看不受历史旧账拉低');
  assert.equal(fn.totalReach, 1200);
  assert.equal(fn.bottleneck, '', '当前商品漏斗健康，不被过时老帖误报曝光堵点');
});
