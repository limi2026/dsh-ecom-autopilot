import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GuardError,
  assertDailyQuota,
  assertDelistAllowed,
  assertFloorPrice,
  assertNoBannedWords,
  assertNoSevenDayDuplicate,
  assertNoVideoFiles,
  assertQueueItemConsistency,
} from '../core/guards.mjs';
import { todayDateString } from '../core/models.mjs';

test('价格底线硬锁：低于 BaseProfile.minPrice 时本地物理拦截', () => {
  assert.throws(
    () => assertFloorPrice({ price: 14.9, minPrice: 15.0, profileName: '18PM高透壳' }),
    (err) => err instanceof GuardError && err.code === 'FLOOR_PRICE_VIOLATION',
  );

  assert.throws(
    () => assertFloorPrice({
      minPrice: 18.0,
      specs: [
        { color: '磨砂防指纹版', price: 22.9 },
        { color: '特价测试款', price: 12.0 },
      ],
    }),
    (err) => err instanceof GuardError && err.code === 'FLOOR_PRICE_VIOLATION',
  );

  // 等于或高于底价放行
  assert.doesNotThrow(() => assertFloorPrice({ price: 15.0, minPrice: 15.0 }));
  assert.doesNotThrow(() => assertFloorPrice({ price: 19.9, minPrice: 15.0 }));
});

test('主卡与出单防误删硬锁：禁止下架主卡、出单卡、有曝光卡及未满7天零曝光卡', () => {
  const mainProfile = { id: 'bp1', cardType: '主卡', shortTitle: '主卡1' };
  const subProfile = { id: 'bp4_sub', cardType: '副卡', shortTitle: '副卡4' };

  // 1. 禁止下架主卡（即使0曝光0出单满7天）
  assert.throws(
    () => assertDelistAllowed({
      profile: mainProfile,
      metric: { id: 'r1', exposure: 0, orders: 0, daysZeroExposure: 10 },
      cleanDays: 7,
    }),
    (err) => err instanceof GuardError && err.code === 'DELIST_GUARD_BLOCKED',
  );

  // 2. 禁止下架历史出单副卡
  assert.throws(
    () => assertDelistAllowed({
      profile: subProfile,
      metric: { id: 'r2', exposure: 0, orders: 1, daysZeroExposure: 7 },
      cleanDays: 7,
    }),
    (err) => err instanceof GuardError && err.code === 'DELIST_GUARD_BLOCKED',
  );

  // 3. 禁止下架有曝光副卡
  assert.throws(
    () => assertDelistAllowed({
      profile: subProfile,
      metric: { id: 'r3', exposure: 120, orders: 0, daysZeroExposure: 7 },
      cleanDays: 7,
    }),
    (err) => err instanceof GuardError && err.code === 'DELIST_GUARD_BLOCKED',
  );

  // 4. 禁止下架连续零曝光未满阈值副卡
  assert.throws(
    () => assertDelistAllowed({
      profile: subProfile,
      metric: { id: 'r4', exposure: 0, orders: 0, daysZeroExposure: 5 },
      cleanDays: 7,
    }),
    (err) => err instanceof GuardError && err.code === 'DELIST_GUARD_BLOCKED',
  );

  // 5. 仅副卡 + 0出单 + 0曝光 + 满7天允许下架
  assert.doesNotThrow(() => assertDelistAllowed({
    profile: subProfile,
    metric: { id: 'r5', exposure: 0, orders: 0, daysZeroExposure: 7 },
    cleanDays: 7,
  }));
});

test('违禁词、视频禁入、sku_bind 一致性与 7 天查重拦截', () => {
  // 违禁词
  assert.throws(
    () => assertNoBannedWords('全网第一永久不发黄透明手机壳', '标题'),
    (err) => err instanceof GuardError && err.code === 'BANNED_WORD_BLOCKED' && err.details.hits.length >= 2,
  );

  // 禁止视频素材
  assert.throws(
    () => assertNoVideoFiles(['001-01.MP4']),
    (err) => err instanceof GuardError && err.code === 'VIDEO_NOT_ALLOWED',
  );

  // sku_bind 磁吸冲突拦截
  const profile = {
    id: 'bp1',
    minPrice: 15.0,
    specs: [
      { color: '高透经典版', price: 19.9 },
      { color: '高透MagSafe磁吸版', price: 24.9 },
    ],
  };
  assert.throws(
    () => assertQueueItemConsistency({
      baseProfileId: 'bp1',
      title: 'iPhone18ProMax MagSafe磁吸透明壳',
      skuBind: '高透经典版',
      price: 19.9,
      image: '001.jpg',
    }, profile),
    (err) => err instanceof GuardError && err.code === 'SKU_BIND_MISMATCH',
  );

  // 7 天查重拦截：仅对 7 天内已上架（published / 赛马榜未下架）同载体作品生效
  const now = Date.now();
  assert.throws(
    () => assertNoSevenDayDuplicate({
      title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
      contentType: 'card',
      queue: [{
        id: 'q1',
        contentType: 'card',
        publishStatus: 'published',
        title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
        publishedAt: new Date(now - 3600_000).toISOString(),
      }],
      nowMs: now,
    }),
    (err) => err instanceof GuardError && err.code === 'DUPLICATE_7D_BLOCKED',
  );

  // 未发布草稿(ready) / 发布失败(failed) / 暂停(waiting_auth) 不参与 7 天查重拦截
  assert.doesNotThrow(() => assertNoSevenDayDuplicate({
    title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
    contentType: 'card',
    queue: [
      { id: 'q_draft', contentType: 'card', publishStatus: 'ready', title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔', createdAt: new Date(now - 3600_000).toISOString() },
      { id: 'q_fail', contentType: 'card', publishStatus: 'failed', title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔', createdAt: new Date(now - 3600_000).toISOString() },
    ],
    nowMs: now,
  }));

  // 已下架作品（含对应已发布队列记录）不参与 7 天查重拦截
  assert.doesNotThrow(() => assertNoSevenDayDuplicate({
    title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
    contentType: 'card',
    queue: [{
      id: 'q_old',
      contentType: 'card',
      publishStatus: 'published',
      title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
      publishedAt: new Date(now - 3600_000).toISOString(),
    }],
    raceMetrics: [{
      id: 'race_old',
      itemId: 'q_old',
      contentType: 'card',
      status: '已下架',
      title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
      updatedAt: new Date(now - 1800_000).toISOString(),
    }],
    nowMs: now,
  }));

  // 跨载体隔离：已上架商品卡不拦截同标题图文或视频
  assert.doesNotThrow(() => assertNoSevenDayDuplicate({
    title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
    contentType: 'note',
    queue: [{
      id: 'q_card',
      contentType: 'card',
      publishStatus: 'published',
      title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
      publishedAt: new Date(now - 3600_000).toISOString(),
    }],
    nowMs: now,
  }));

  // 超过 7 天不拦截
  assert.doesNotThrow(() => assertNoSevenDayDuplicate({
    title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
    contentType: 'card',
    queue: [{
      id: 'q1',
      contentType: 'card',
      publishStatus: 'published',
      title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
      publishedAt: new Date(now - 9 * 86400_000).toISOString(),
    }],
    nowMs: now,
  }));
});

test('防风控单日上架/下架熔断上限', () => {
  const quota = {
    dailyPublishLimit: 3,
    dailyDelistLimit: 2,
    publishedToday: 2,
    delistedToday: 2,
    lastQuotaDate: todayDateString(),
  };
  assert.throws(
    () => assertDailyQuota({ command: 'publish_product', count: 2, quota }),
    (err) => err instanceof GuardError && err.code === 'DAILY_QUOTA_EXCEEDED',
  );
  assert.throws(
    () => assertDailyQuota({ command: 'delist_product', count: 1, quota }),
    (err) => err instanceof GuardError && err.code === 'DAILY_QUOTA_EXCEEDED',
  );
});

test('商品标题生成严禁出现未选中的材质工艺标签', async () => {
  const { polishProductCopy, stripUnselectedCraftFromTitle } = await import('../core/drafting.mjs');
  const selectedTags = [
    '透明软边', '高级感', '镜头加高', '透黑', '软壳', '简约干净',
    '苹果18promax', '苹果18pm', 'iphone18promax',
  ];

  // 1) 无 LLM 走本地兜底：严禁自动回退成未选中的「软边硬背」
  const fallbackRes = await polishProductCopy({
    dshCtx: null,
    field: 'title',
    title: '透黑手机壳适用苹果18promax高级感软边硬背透明壳',
    tags: selectedTags,
    profile: {
      specs: [{ model: 'iPhone 18 Pro Max', color: '透黑' }],
      styles: ['高级感'],
      attributes: [{ name: '材质', value: 'TPU软边+PC硬背' }],
    },
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(/软边硬背|硬背|硅胶|全包防摔|裸机感|肤感/.test(fallbackRes.title), false, `兜底标题不应含未选材质词: ${fallbackRes.title}`);
  assert.equal(/透黑/.test(fallbackRes.title), true);

  // 2) 后置硬锁：即使模型误输出未选中的「软边硬背」「硅胶」「全包防摔」，也必须剔除，同时保留已选「软壳」「镜头加高」
  const stripped = stripUnselectedCraftFromTitle(
    '透黑手机壳适用苹果18promax高级感软边硬背硅胶全包防摔软壳镜头加高透明壳',
    selectedTags,
  );
  assert.equal(/软边硬背|硬背|硅胶|全包防摔|裸机感|肤感/.test(stripped), false, `后置过滤后不应含未选材质词: ${stripped}`);
  assert.equal(/软壳/.test(stripped), true, `已选「软壳」应保留: ${stripped}`);
  assert.equal(/镜头加高/.test(stripped), true, `已选「镜头加高」应保留: ${stripped}`);
});

test('小红书笔记文案守卫：自动剥离低效泛问并补齐高评论率互动钩子', async () => {
  const { sanitizeOrderDrivenNoteCopy } = await import('../core/drafting.mjs');
  const profile = { title: '勃艮第红手机壳适用苹果18promax软边硬背透明壳', sellingPoints: ['勃艮第红', '软边硬背'] };

  // 1) 纯陈述句无互动结尾 -> 自动补高评论率钩子
  const res1 = sanitizeOrderDrivenNoteCopy({
    title: '18pm勃艮第红壳实拍✨',
    body: '透亮背板配哑光酒红边，简约不单调。\n套上轻薄好握，不顶钢化膜。',
    hashtags: ['苹果18手机壳'],
    profile,
  });
  assert.equal(/勃艮第红配全透壳还是透黑壳|帮选|举手|评论区|？/.test(res1.body.split('\n').pop()), true, `应自动补高评论率钩子: ${res1.body}`);

  // 2) 低效泛问「你们觉得这个配色显白吗？」 -> 剥离并替换为具体二选一钩子
  const res2 = sanitizeOrderDrivenNoteCopy({
    title: '18pm酒红透壳质感绝了❤️',
    body: '原机勃艮第红清清楚楚透出来。\n你们觉得这个配色显白吗？',
    hashtags: ['苹果18手机壳'],
    profile,
    commentHook: '实话实说这款没磁吸，你们平时用得上磁吸吗？',
  });
  assert.equal(res2.body.includes('显白吗'), false, `低效泛问应被剥离: ${res2.body}`);
  assert.equal(res2.body.includes('没磁吸'), true, `应替换为指定高评论率钩子: ${res2.body}`);

  // 3) 商品事实反杜撰锁：磨砂全包软壳（无透明、无透黑、无软边硬背）绝不输出透明/透黑/软边硬背钩子与标签
  const matteProfile = {
    title: '勃艮第红手机壳适用苹果18promax高级感女款磨砂全包',
    sellingPoints: ['苹果18ProMax', '勃艮第红', '磨砂全包', '软壳', '硅胶', '肤感'],
  };
  const res3 = sanitizeOrderDrivenNoteCopy({
    title: '18pm勃艮第红磨砂壳实拍✨',
    body: '磨砂哑光肤感不沾指纹，全包防摔很安心。',
    hashtags: ['苹果18手机壳', 'iphone18透明手机壳', '透明壳不发黄', '软边硬背', '透黑', '勃艮第红'],
    profile: matteProfile,
  });
  assert.equal(/透明|透黑|软边硬背/.test(res3.body), false, `磨砂软壳补齐的钩子严禁杜撰透明/透黑/软边硬背: ${res3.body}`);
  assert.equal(res3.hashtags.some((t) => /透明|不发黄|软边硬背|透黑/.test(t)), false, `磨砂软壳标签严禁含透明/软边硬背/透黑: ${res3.hashtags.join(',')}`);
});
