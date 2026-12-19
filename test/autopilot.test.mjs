import test from 'node:test';
import assert from 'node:assert/strict';
import { planTick, leastCoveredProfile, leastUsedCase, syncDue } from '../core/autopilot.mjs';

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
