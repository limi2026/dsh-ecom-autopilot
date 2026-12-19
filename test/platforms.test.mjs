// S5 分渠道漏斗：4 格订单漏斗按已装平台统计（纯本地，0 Token）
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeFunnel } from '../core/funnel.mjs';

test('computeFunnel({platform})：按已装平台分渠道统计，未装平台数据不进统计', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const daysAgo = (d) => new Date(now - d * 86400000).toISOString();
  const state = {
    platforms: { xhs: { enabled: true }, douyin: { enabled: false } },
    autopilot: { dailyNoteTarget: 1, lastMetricsSyncAt: daysAgo(0) },
    graphicNotes: [
      { id: 'nx', platform: 'xhs', publishStatus: 'published', publishedAt: daysAgo(4) },
      { id: 'nd', publishStatus: 'published', publishedAt: daysAgo(4) },
    ],
    raceMetrics: [
      { id: 'rx', platform: 'xhs', noteId: 'nx', contentType: 'note', exposure: 1000, clicks: 40, orders: 2, createdAt: daysAgo(4) },
      { id: 'rd', noteId: 'nd', contentType: 'note', exposure: 1000, clicks: 40, orders: 2, createdAt: daysAgo(4) },
    ],
  };

  const agg = computeFunnel(state, undefined, now);
  assert.equal(agg.totalExp, 1000, '聚合口径只统计已装平台');
  assert.equal(agg.published7d, 1);
  assert.equal(agg.orders, 2);

  const xhs = computeFunnel(state, undefined, now, { platform: 'xhs' });
  assert.equal(xhs.totalExp, 1000, '分渠道口径只含该平台');
  assert.equal(xhs.matureCount, 1);

  const douyin = computeFunnel(state, undefined, now, { platform: 'douyin' });
  assert.equal(douyin.totalExp, 0, '停用平台的分渠道漏斗必须为空');
  assert.equal(douyin.published7d, 0);
  assert.equal(douyin.orders, 0);
});
