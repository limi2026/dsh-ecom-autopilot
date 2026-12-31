import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCesScore,
  recordFactorSignal,
  selectCommentHookSlot,
  selectPromptFactorsForInjection,
  settleFactorsFromRaceMetrics,
  toggleFactorLock,
} from '../core/factors.mjs';

test('prompt factors: n<3 stays observing (not injected), promotes to soft at n>=3 and hard at n>=8', () => {
  let factors = [];
  for (let i = 0; i < 2; i += 1) {
    factors = recordFactorSignal(factors, {
      scope: 'copy',
      axis: 'title_hook',
      label: '标题钩子·轻互动提问钩',
      directive: '标题优先用轻互动提问钩',
      outcome: 'win',
      ctr: 12.5,
    });
  }
  assert.equal(factors[0].status, 'observing');
  assert.equal(selectPromptFactorsForInjection(factors, { scope: 'copy' }).positives.length, 0);

  // 3rd win -> soft
  factors = recordFactorSignal(factors, {
    scope: 'copy',
    axis: 'title_hook',
    label: '标题钩子·轻互动提问钩',
    outcome: 'win',
    ctr: 13.1,
  });
  assert.equal(factors[0].status, 'soft');
  assert.equal(selectPromptFactorsForInjection(factors, { scope: 'copy' }).positives.length, 1);

  // Up to 8 wins -> hard
  for (let i = 0; i < 5; i += 1) {
    factors = recordFactorSignal(factors, {
      scope: 'copy',
      axis: 'title_hook',
      label: '标题钩子·轻互动提问钩',
      outcome: 'win',
      ctr: 14.0,
    });
  }
  assert.equal(factors[0].status, 'hard');
  assert.equal(factors[0].polarity, 'positive');
});

test('prompt factors: 30-day half-life decay reduces stale signal weight', () => {
  const t0 = Date.parse('2026-11-01T00:00:00Z');
  const t30 = t0 + 30 * 86400000;
  let factors = recordFactorSignal([], {
    scope: 'copy',
    axis: 'copy_style',
    label: '短句口语',
    outcome: 'win',
    weight: 2,
    nowMs: t0,
  });
  factors = recordFactorSignal(factors, {
    scope: 'copy',
    axis: 'copy_style',
    label: '短句口语',
    outcome: 'win',
    weight: 1,
    nowMs: t30,
  });
  // After 30 days, previous 2 decays to 1.0, plus new 1 = 2.0
  assert.equal(factors[0].wins, 2);
});

test('prompt factors: market settlement is idempotent and attributes cover role + title hook from CTR/GPM', () => {
  const profiles = [{
    id: 'p1',
    imageMeta: { 'back.jpg': { role: '上机背面' }, 'bare.jpg': { role: '裸壳图' } },
  }];
  const graphicNotes = [
    { id: 'n1', baseProfileId: 'p1', images: ['back.jpg'], factorMeta: { titleHook: '原相机实拍反差钩', objection: '高清透背完全不泛白' } },
    { id: 'n2', baseProfileId: 'p1', images: ['bare.jpg'], factorMeta: { titleHook: '质感显白种草钩', objection: '软边有弹性' } },
  ];
  const raceMetrics = [
    { id: 'r1', contentType: 'note', noteId: 'n1', exposure: 500, browse: 75, ctr: 15.0, orders: 2, gmv: 79.6, daysOnline: 3, metricsSyncedAt: '2026-12-28T01:00:00Z' },
    { id: 'r2', contentType: 'note', noteId: 'n2', exposure: 500, browse: 15, ctr: 3.0, orders: 0, gmv: 0, daysOnline: 3, metricsSyncedAt: '2026-12-28T01:00:00Z' },
  ];

  let factors = settleFactorsFromRaceMetrics([], { raceMetrics, graphicNotes, profiles });
  const coverBack = factors.find((f) => f.label === '封面·上机背面');
  const coverBare = factors.find((f) => f.label === '封面·裸壳图');
  assert.ok(coverBack && coverBack.wins > 0);
  assert.ok(coverBare && coverBare.losses > 0);

  // Second settlement with same raceMetrics must NOT double count
  const prevWins = coverBack.wins;
  factors = settleFactorsFromRaceMetrics(factors, { raceMetrics, graphicNotes, profiles });
  assert.equal(factors.find((f) => f.label === '封面·上机背面').wins, prevWins);
});

test('prompt factors: selectPromptFactorsForInjection caps at Top-3 positive + Top-3 negative and honors pin/ban locks', () => {
  let factors = [];
  for (let i = 1; i <= 5; i += 1) {
    factors = recordFactorSignal(factors, { scope: 'copy', axis: 'copy_style', label: `正因子${i}`, directive: `正向做法${i}`, outcome: 'win', weight: 1 });
    factors = toggleFactorLock(factors, factors[0].id, 'pin');
  }
  for (let i = 1; i <= 5; i += 1) {
    factors = recordFactorSignal(factors, { scope: 'copy', axis: 'copy_style', label: `负因子${i}`, directive: `避坑雷区${i}`, outcome: 'loss', weight: 1 });
    factors = toggleFactorLock(factors, factors[0].id, 'ban');
  }
  const slice = selectPromptFactorsForInjection(factors, { scope: 'copy', maxPositive: 3, maxNegative: 3, maxChars: 150 });
  assert.equal(slice.positives.length, 3);
  assert.equal(slice.negatives.length, 3);
  assert.ok(slice.promptBlock.includes('正向因子'));
  assert.ok(slice.promptBlock.includes('避坑因子'));
  assert.ok(slice.appliedFactorIds.length <= 6);
});

test('prompt factors: CES score (likes*1 + saves*1 + comments*4 + shares*4) settles cold-start win without orders', () => {
  assert.equal(computeCesScore({ likes: 3, saves: 2, comments: 2, shares: 1 }), 17);
  const graphicNotes = [
    { id: 'n_ces', baseProfileId: 'p1', images: ['back.jpg'], factorMeta: { titleHook: '数字反直觉买点钩', coverRole: '上机背面' } },
  ];
  const raceMetrics = [
    { id: 'r_ces', contentType: 'note', noteId: 'n_ces', exposure: 100, browse: 12, ctr: 0, likes: 3, saves: 2, comments: 2, shares: 1, orders: 0, gmv: 0, daysOnline: 1, metricsSyncedAt: '2026-12-28T04:00:00Z' },
  ];
  const factors = settleFactorsFromRaceMetrics([], { raceMetrics, graphicNotes, profiles: [] });
  const hookFac = factors.find((f) => f.label === '标题钩子·数字反直觉买点钩');
  assert.ok(hookFac && hookFac.wins > 0 && hookFac.avgCes === 17);
});

test('prompt factors: commentHook & topicPillar settle by comment rate (high comment wins, high browse 0 comment loses)', () => {
  const graphicNotes = [
    { id: 'n_cmt_win', baseProfileId: 'p1', factorMeta: { commentHook: '二选一站队钩', topicPillar: '测评避坑' } },
    { id: 'n_cmt_loss', baseProfileId: 'p1', factorMeta: { commentHook: '同款晒机钩', topicPillar: '颜值穿搭' } },
  ];
  const raceMetrics = [
    { id: 'r_cmt_win', contentType: 'note', noteId: 'n_cmt_win', exposure: 260, browse: 30, ctr: 11.5, likes: 1, saves: 0, comments: 2, shares: 0, orders: 0, gmv: 0, daysOnline: 1, metricsSyncedAt: '2026-12-31T04:00:00Z' },
    { id: 'r_cmt_loss', contentType: 'note', noteId: 'n_cmt_loss', exposure: 400, browse: 40, ctr: 10.0, likes: 0, saves: 0, comments: 0, shares: 0, orders: 0, gmv: 0, daysOnline: 2, metricsSyncedAt: '2026-12-31T04:00:00Z' },
  ];
  const factors = settleFactorsFromRaceMetrics([], { raceMetrics, graphicNotes, profiles: [] });
  const winHook = factors.find((f) => f.axis === 'comment_hook' && f.label === '评论钩子·二选一站队钩');
  const lossHook = factors.find((f) => f.axis === 'comment_hook' && f.label === '评论钩子·同款晒机钩');
  const winPillar = factors.find((f) => f.axis === 'topic_pillar' && f.label === '选题支柱·测评避坑');
  assert.ok(winHook && winHook.wins >= 1.4 && winHook.losses === 0);
  assert.ok(lossHook && lossHook.losses > 0 && lossHook.wins === 0);
  assert.ok(winPillar && winPillar.wins > 0);
});

test('prompt factors: high CTR with 0 comments never gives comment_hook fake win, winning closing line saved as bestSnippet, and 70/20/10 bandit routes slots', () => {
  const graphicNotes = [
    {
      id: 'n_hi_ctr_0_cmt',
      baseProfileId: 'p1',
      body: '上机超显白。\n拿到18PM勃艮第红的姐妹举手🙋',
      factorMeta: { titleHook: '情绪共鸣种草钩', commentHook: '真实边界筛客钩' },
    },
    {
      id: 'n_hi_cmt',
      baseProfileId: 'p1',
      body: '秋冬配灰大衣绝了。\n拿到18PM勃艮第红的姐妹举手🙋，你们都配了啥颜色的壳？',
      factorMeta: { commentHook: '同款机型举手钩' },
    },
  ];
  const raceMetrics = [
    { id: 'r0', contentType: 'note', noteId: 'n_base', exposure: 100, browse: 6, ctr: 6.0, likes: 0, saves: 0, comments: 0, shares: 0, orders: 0, gmv: 0, daysOnline: 1, metricsSyncedAt: '2026-12-31T08:00:00Z' },
    { id: 'r1', contentType: 'note', noteId: 'n_hi_ctr_0_cmt', exposure: 120, browse: 15, ctr: 12.5, likes: 0, saves: 0, comments: 0, shares: 0, orders: 0, gmv: 0, daysOnline: 1, metricsSyncedAt: '2026-12-31T08:00:00Z' },
    { id: 'r2', contentType: 'note', noteId: 'n_hi_cmt', exposure: 250, browse: 30, ctr: 6.5, likes: 2, saves: 1, comments: 3, shares: 0, orders: 0, gmv: 0, daysOnline: 1, metricsSyncedAt: '2026-12-31T08:00:00Z' },
  ];
  const factors = settleFactorsFromRaceMetrics([], { raceMetrics, graphicNotes, profiles: [] });

  // 1) 高 CTR 0 评论笔记：标题钩子可以 win，但 comment_hook 绝不能沾 CTR 的光拿 win
  const titleFac = factors.find((f) => f.axis === 'title_hook' && f.label === '标题钩子·情绪共鸣种草钩');
  const fakeWinHook = factors.find((f) => f.axis === 'comment_hook' && f.label === '评论钩子·真实边界筛客钩');
  assert.ok(titleFac && titleFac.wins > 0);
  assert.equal(fakeWinHook, undefined, '高 CTR 但 0 评论不应给 comment_hook 记正向分');

  // 2) 高评论笔记：comment_hook 记 win 并沉淀真实结尾互动原句 bestSnippet
  const winHook = factors.find((f) => f.axis === 'comment_hook' && f.label === '评论钩子·同款机型举手钩');
  assert.ok(winHook && winHook.wins >= 1.5);
  assert.equal(winHook.bestSnippet, '拿到18PM勃艮第红的姐妹举手🙋，你们都配了啥颜色的壳？');

  // 3) 70 / 20 / 10 赢家加权与变异探索
  const candidates = [
    { name: '同款机型举手钩', sample: 's1' },
    { name: '穿搭配色帮选钩', sample: 's2' },
    { name: '真实边界筛客钩', sample: 's3' },
  ];
  const s0 = selectCommentHookSlot(factors, { candidates, rotationIdx: 0 });
  const s7 = selectCommentHookSlot(factors, { candidates, rotationIdx: 7 });
  const s9 = selectCommentHookSlot(factors, { candidates, rotationIdx: 9 });
  assert.equal(s0.mode, 'exploit');
  assert.equal(s0.hook.name, '同款机型举手钩');
  assert.equal(s0.bestSnippet, winHook.bestSnippet);
  assert.equal(s7.mode, 'variant');
  assert.equal(s7.hook.name, '同款机型举手钩');
  assert.equal(s9.mode, 'explore');
});
