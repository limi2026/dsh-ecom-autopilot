import test from 'node:test';
import assert from 'node:assert/strict';
import { computeFunnel, buildDailyPlan, deriveDaysOnline } from '../core/funnel.mjs';
import { checkTitleTemplateDup } from '../core/guards.mjs';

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
