import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../core/store.mjs';
import { SelectorsStore } from '../core/selectors.mjs';
import { createService } from '../core/mcp-tools.mjs';
import { createTaskRunner } from '../core/runner.mjs';
import { buildDeterministicSceneVariant, buildTemplateDraft, douyinTitleUnits, inferSceneLibraryTags, matchRealScenesForProduct, planGraphicNoteSet, planMainImageSet, truncateDouyinTitle } from '../core/drafting.mjs';
import { apply as applySkills } from '../skills.js';
import { installPlatformForTest, makeFixtureMediaRoot, readScriptSource } from './fixtures.mjs';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d6cc390000000049454e44ae426082',
  'hex',
);

function makeEnv(egoExecutor, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-runner-test-'));
  const store = new Store({ dataFile: path.join(dir, 'store.json'), mediaRoot: makeFixtureMediaRoot() });
  installPlatformForTest(store, 'douyin');
  const selectorsStore = new SelectorsStore(path.join(dir, 'selectors.json'));
  const service = createService(store, { selectorsStore });
  const runner = createTaskRunner({
    store,
    service,
    selectorsStore,
    egoExecutor,
    defaultTextRenderEngine: opts.defaultTextRenderEngine || 'jimeng',
    ...(opts.getDshCtx ? { getDshCtx: opts.getDshCtx } : {}),
  });
  return { dir, store, selectorsStore, service, runner };
}

test('Script-First generate_image：0 轮 Agent 循环极速完成生图、落库副卡并入队', async () => {
  const { store, service, runner } = makeEnv(async (scriptName, cfg, onLog) => {
    assert.equal(scriptName, 'jimeng-gen.mjs');
    assert.equal(cfg.taskSpaceName, 'ecom-autopilot');
    assert.ok(cfg.imagePrompt.includes('完整保留原图手机壳主体轮廓') && cfg.imagePrompt.includes('严禁生成任何画中画小贴图'));
    onLog(2, '模拟即梦成图完成');
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename, elapsedMs: 120 };
  });

  const task = service.dispatchTask({
    command: 'generate_image',
    prompt: '面向商务极简桌面场景，生成 1 张磁吸版高透壳新主图',
    contextRefs: { profileId: 'bp1', viralRefId: 'vr1', avoidZeroExposure: true },
  });

  const finished = await runner.executeTask(task.taskId);
  assert.equal(finished.status, 'done');
  assert.equal(finished.runnerMode, 'script');
  assert.ok(finished.logs.length >= 3);
  assert.ok(finished.resultIds.length >= 2);

  const state = store.read();
  const target = state.baseProfiles.find((p) => p.id === finished.resultIds[0]);
  assert.equal(target.id, 'bp1', '生成商品卡应落库为目标商品的新套图而非克隆副卡');
  assert.ok(target.imageSets.some((s) => s.id === finished.resultIds[2]), '新生成的套图应挂在商品 imageSets 中');
  assert.deepEqual(target.detailImages, target.mainImages, '新套图详情图应默认同步该套图主图');
});

test('Script-First publish_product：遇 WAITING_AUTH 0-Token 暂停，断点续跑不重跑已发条目', async () => {
  const calledFor = [];
  let attempt = 0;
  const { service, runner } = makeEnv(async (scriptName, cfg) => {
    assert.equal(scriptName, 'douyin-publish.mjs');
    calledFor.push(cfg.title);
    attempt += 1;
    if (attempt === 2) {
      return {
        ok: false,
        code: 'WAITING_AUTH',
        stage: 'douyin_auth',
        reason: '抖店需要扫码登录',
        qrDetected: true,
        authImage: cfg.authScreenshotFilename,
        authUrl: 'https://fxg.jinritemai.com/login/common',
      };
    }
    return { ok: true, douyinProductId: '379088800000' + attempt };
  });

  const task = service.dispatchTask({
    command: 'publish_product',
    prompt: '批量发布 2 条商品卡',
    contextRefs: { queueIds: ['q_001', 'q_002'] },
  });

  const paused = await runner.executeTask(task.taskId);
  assert.equal(paused.status, 'waiting_auth');
  assert.equal(paused.checkpoints.q_001, 'published');
  assert.equal(paused.checkpoints.q_002, 'waiting_auth');
  assert.equal(paused.authPrompt.qrDetected, true);
  assert.equal(paused.authPrompt.authUrl, 'https://fxg.jinritemai.com/login/common');
  assert.ok(paused.authPrompt.authImage.startsWith('auth_qr_'));

  // Resume from checkpoint: q_001 MUST NOT be re-run!
  service.resumeTask(task.taskId);
  const done = await runner.executeTask(task.taskId);
  assert.equal(done.status, 'done');
  assert.equal(done.checkpoints.q_001, 'published');
  assert.equal(done.checkpoints.q_002, 'published');
  assert.equal(calledFor.length, 3); // q_001 once + q_002 paused + q_002 resumed
});

test('LLM-Fallback 自愈回退与 update_site_selectors 热更新沉淀', async () => {
  const { selectorsStore, service, runner } = makeEnv(async () => ({
    ok: false,
    code: 'SELECTOR_MISMATCH',
    stage: 'jimeng_submit',
    reason: '未定位到即梦「生成」按钮',
    url: 'https://jimeng.jianying.com/ai-tool/image/generate',
    snapshot: '[button "开始创作"]',
  }));

  const task = service.dispatchTask({
    command: 'generate_image',
    prompt: '裂变 1 张商务主图',
    contextRefs: { profileId: 'bp1' },
  });

  const failed = await runner.executeTask(task.taskId);
  assert.equal(failed.status, 'needs_fallback');
  assert.equal(failed.runnerMode, 'agent_fallback');
  assert.equal(failed.fallbackContext.stage, 'jimeng_submit');
  assert.equal(failed.fallbackContext.snapshot, '[button "开始创作"]');

  // Agent self-heals and persists the new selector via MCP tool
  const updated = await service.callMcpTool('update_site_selectors', {
    site: 'jimeng',
    patch: { submitTexts: ['开始创作', '立即生成'] },
  });
  assert.equal(updated.ok, true);
  assert.deepEqual(selectorsStore.read().jimeng.submitTexts, ['开始创作', '立即生成']);
});

test('runner.mjs 解析 stderr 输出的 __EAP_LOG__ 与 __EAP_RESULT__（兼容 macOS ego-browser）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-stderr-test-'));
  const fakeCli = path.join(dir, 'fake-ego');
  fs.writeFileSync(
    fakeCli,
    `#!/bin/sh
cat >/dev/null
echo '__EAP_LOG__{"step":2,"msg":"stderr 日志已收到"}' >&2
echo '__EAP_RESULT__{"ok":true,"douyinProductId":"37990011223344"}' >&2
`,
    { mode: 0o755 },
  );
  const prevCli = process.env.EGO_BROWSER_CLI;
  process.env.EGO_BROWSER_CLI = fakeCli;
  try {
    const store = new Store({ dataFile: path.join(dir, 'store.json'), mediaRoot: makeFixtureMediaRoot() });
  installPlatformForTest(store, 'douyin');
    const selectorsStore = new SelectorsStore(path.join(dir, 'selectors.json'));
    const service = createService(store, { selectorsStore });
    const runner = createTaskRunner({ store, service, selectorsStore });
    const task = service.dispatchTask({
      command: 'publish_product',
      prompt: '发布单条测试',
      contextRefs: { queueIds: ['q_001'] },
    });
    const done = await runner.executeTask(task.taskId);
    assert.equal(done.status, 'done');
    assert.equal(done.runnerMode, 'script');
    assert.ok(done.logs.some((l) => l.msg.includes('stderr 日志已收到')));
    assert.equal(done.checkpoints.q_001, 'published');
  } finally {
    if (prevCli === undefined) delete process.env.EGO_BROWSER_CLI;
    else process.env.EGO_BROWSER_CLI = prevCli;
  }
});

test('drafting.mjs 清除内部指令污染且严格遵守抖店 60 平台字符单位上限', () => {
  const draft = buildTemplateDraft({
    profile: { shortTitle: '适用iPhone18ProMax商务', specs: [{ color: '高透经典版', price: 19.9 }] },
    viralRef: { deconstructedPrompt: '木质桌面极简冷调侧光' },
    negativeKeywords: ['廉价感'],
    userPrompt: '按已出单爆款风格生成1张新主图，并避开零曝光词',
  });
  assert.ok(!draft.title.includes('避开零曝光词'), `标题不应包含指令语: ${draft.title}`);
  assert.ok(douyinTitleUnits(draft.title) <= 60, `标题超过 60 字符单位 (${douyinTitleUnits(draft.title)}): ${draft.title}`);
  assert.equal(douyinTitleUnits(truncateDouyinTitle('适用iPhone18ProMax商务 超薄裸机手感 德国拜耳TPU抗黄变保护套 超长测试文本', 60)) <= 60, true);

  const repDraft = buildTemplateDraft({
    profile: { shortTitle: '18PM商务透明壳', specs: [{ color: '高透经典版', price: 19.9 }] },
    viralRef: null,
    negativeKeywords: [],
    userPrompt: '复刻赛马优胜「适用iPhone18ProMax透明壳 超薄裸机手感 商务极简防摔款」，生成 1 张新主图并组装副卡',
  });
  assert.ok(!/新主图|组装|复刻/.test(repDraft.title), `复刻标题不应残留任务指令语: ${repDraft.title}`);
  assert.ok(douyinTitleUnits(repDraft.title) <= 60);
});

test('主卡发布不覆盖锚点 code，副卡发布同步回写 code 与 douyinProductId', () => {
  const { store, service } = makeEnv();
  const bp1Before = store.read().baseProfiles.find((p) => p.id === 'bp1');
  const origCode = bp1Before.code;
  service.updatePublishStatus({
    items: [{ queueId: 'q_001', status: 'published', douyinProductId: '3899001122334455667' }],
  });
  const bp1After = store.read().baseProfiles.find((p) => p.id === 'bp1');
  assert.equal(bp1After.code, origCode, '主卡锚点编码严禁被发布的新品 ID 覆盖');
  assert.equal(bp1After.publishStatus, 'published');
  assert.equal(bp1After.douyinProductId, '3899001122334455667');
});

test('skills.js provider.get 兼容 DSH 传入的 candidate 对象且未知 skill 返回 undefined', async () => {
  let provider = null;
  applySkills({
    inject: (_deps, fn) => fn({ skills: { registerProvider: (factory) => { provider = factory(); } } }),
  });
  assert.ok(provider);
  const loaded = await provider.get({ name: 'publish-product' });
  assert.equal(loaded.name, 'publish-product');
  assert.ok(loaded.content.includes('发布相似品'));
  assert.ok(loaded.content.includes('设置渠道品'));
  const missing = await provider.get({ name: 'non-existent' });
  assert.equal(missing, undefined);
});

test('selectors.json 锁定发布相似品流程并严禁误发渠道品', () => {
  const liveSel = JSON.parse(fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/data/selectors.json', 'utf8'));
  assert.equal(liveSel.douyin.copyFlow.mode, 'publish_similar_product');
  assert.equal(liveSel.douyin.copyFlow.optionCardText, '发布相似品');
  assert.equal(liveSel.douyin.copyFlow.forbiddenOptionText, '设置渠道品');
  assert.equal(liveSel.douyin.copyFlow.forbiddenUrlPattern, 'channel-goods-create');
});

test('已发布副卡单独下架：允许 0曝光0出单刚上架副卡，仍硬锁拦截主卡与已出单卡，并回写网页截图凭证', async () => {
  const delistedIds = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    assert.equal(scriptName, 'douyin-delist.mjs');
    assert.ok(cfg.proofScreenshotPath && cfg.proofScreenshotFilename.startsWith('proof_delist_'));
    delistedIds.push(cfg.douyinProductId);
    fs.writeFileSync(cfg.proofScreenshotPath, TINY_PNG);
    return {
      ok: true,
      verified: true,
      douyinProductId: cfg.douyinProductId,
      statusText: '已下架',
      proofImage: cfg.proofScreenshotFilename,
      elapsedMs: 80,
    };
  });

  // 1. 生成并发布一条新副卡（刚上架 daysZeroExposure=0, exposure=0, orders=0）
  const saved = service.saveGeneratedCard({
    profile: { parentId: 'bp1', mainImages: ['002.jpg'] },
    queueItem: {
      title: '适用iPhone18ProMax高透测试壳 单独下架验证款',
      skuBind: '高透经典版',
      price: 19.9,
      image: '002.jpg',
    },
  });
  service.updatePublishStatus({
    items: [{
      queueId: saved.queueId,
      status: 'published',
      douyinProductId: '3899112233445566778',
      proofImage: 'proof_pub_demo.png',
    }],
  });

  const raceList = service.getRaceMetrics().items;
  const newRace = raceList.find((r) => r.douyinProductId === '3899112233445566778');
  assert.ok(newRace);
  assert.equal(newRace.proofImage, 'proof_pub_demo.png');
  assert.equal(newRace.canDelist, false, '未满7天不进批量清理');
  assert.equal(newRace.canSingleDelist, true, '副卡且0曝光0出单允许单独下架');

  // 2. 即使传 manualSingle: true，仍严禁下架主卡(race_002)、已出单卡(race_001)或与主卡编码重合的副卡
  assert.throws(
    () => service.dispatchTask({ command: 'delist_product', contextRefs: { raceIds: ['race_002'], manualSingle: true } }),
    (err) => err.code === 'DELIST_GUARD_BLOCKED',
  );
  assert.throws(
    () => service.dispatchTask({ command: 'delist_product', contextRefs: { raceIds: ['race_001'], manualSingle: true } }),
    (err) => err.code === 'DELIST_GUARD_BLOCKED',
  );
  const bp2Code = store.read().baseProfiles.find((p) => p.id === 'bp2').code;
  const savedCollision = service.saveGeneratedCard({
    profile: { parentId: 'bp2', mainImages: ['003.jpg'] },
    queueItem: {
      title: '适用iPhone18ProMax磨砂测试壳 主卡重合防误删款',
      skuBind: '磨砂防指纹版',
      price: 22.9,
      image: '003.jpg',
    },
  });
  service.updatePublishStatus({
    items: [{ queueId: savedCollision.queueId, status: 'published', douyinProductId: bp2Code }],
  });
  const collisionRace = service.getRaceMetrics().items.find((r) => r.itemId === savedCollision.queueId);
  assert.equal(collisionRace.canSingleDelist, false, 'ID 与主卡编码重合的副卡严禁下架');
  assert.throws(
    () => service.dispatchTask({ command: 'delist_product', contextRefs: { raceIds: [collisionRace.id], manualSingle: true } }),
    (err) => err.code === 'DELIST_GUARD_BLOCKED',
  );

  // 3. 单独下架该新副卡成功，并同步更新赛马榜、产品库状态与网页凭证截图
  const task = service.dispatchTask({
    command: 'delist_product',
    prompt: '单独下架新副卡',
    contextRefs: { raceIds: [newRace.id], manualSingle: true },
  });
  const finished = await runner.executeTask(task.taskId);
  assert.equal(finished.status, 'done');
  assert.deepEqual(delistedIds, ['3899112233445566778']);
  assert.ok(finished.resultLines[0].proofImage.startsWith('proof_delist_'));

  const st = store.read();
  const updatedRace = st.raceMetrics.find((r) => r.id === newRace.id);
  assert.equal(updatedRace.status, '已下架');
  assert.ok(updatedRace.delistProofImage.startsWith('proof_delist_'));
  const targetProfile = st.baseProfiles.find((p) => p.id === saved.profileId);
  const delistedSet = targetProfile.imageSets.find((s) => s.id === saved.imageSetId);
  assert.equal(delistedSet.publishStatus, 'delisted', '单独下架应标记对应套图已下架而不污染主品状态');
});

test('支持删除/撤销赛马记录、卖点标签编辑同步、重新发布与已下架重新上架', async () => {
  const relistCalls = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'douyin-relist.mjs') {
      relistCalls.push(cfg.douyinProductId);
      fs.writeFileSync(cfg.proofScreenshotPath, TINY_PNG);
      return {
        ok: true,
        verified: true,
        douyinProductId: cfg.douyinProductId,
        statusText: '售卖中',
        proofImage: cfg.proofScreenshotFilename,
        elapsedMs: 65,
      };
    }
    return { ok: true, douyinProductId: '3899556677889900112', proofImage: 'proof_repub.png' };
  });

  // 1. 删除并撤销赛马记录
  const removed = service.deleteRaceMetric('race_003');
  assert.equal(removed.id, 'race_003');
  assert.equal(store.read().raceMetrics.some((r) => r.id === 'race_003'), false);
  service.restoreRaceMetric(removed, 0);
  assert.equal(store.read().raceMetrics.some((r) => r.id === 'race_003'), true);

  // 2. 卖点标签编辑保存并自动同步到今日发车与赛马榜（同时拦截违禁词）
  const bp1 = store.read().baseProfiles.find((p) => p.id === 'bp1');
  assert.throws(
    () => service.upsertProfile({ ...bp1, sellingPoints: ['全网第一', '抗黄变'] }),
    (err) => err.code === 'BANNED_WORD_BLOCKED',
  );
  const updatedBp1 = service.upsertProfile({ ...bp1, sellingPoints: ['德国拜耳TPU', '裸机超薄', '镜头加高'] });
  assert.deepEqual(updatedBp1.sellingPoints, ['德国拜耳TPU', '裸机超薄', '镜头加高']);
  assert.equal(store.read().queue.find((q) => q.baseProfileId === 'bp1').tags, '德国拜耳TPU, 裸机超薄, 镜头加高');

  // 3. 已下架商品支持「上架」(mode=relist) 并回写网页凭证与状态
  service.syncRaceMetrics({ records: [{ id: 'race_003', status: '已下架' }], errors: [] });
  assert.equal(store.read().raceMetrics.find((r) => r.id === 'race_003').status, '已下架');
  const relistTask = service.dispatchTask({
    command: 'publish_product',
    prompt: '重新上架已下架商品',
    contextRefs: { mode: 'relist', raceIds: ['race_003'] },
  });
  const relistDone = await runner.executeTask(relistTask.taskId);
  assert.equal(relistDone.status, 'done');
  assert.equal(relistCalls.length, 1);
  assert.ok(relistDone.resultLines[0].proofImage.startsWith('proof_relist_'));
  assert.equal(store.read().raceMetrics.find((r) => r.id === 'race_003').status, '观察中');
  const bp1AfterRelist = store.read().baseProfiles.find((p) => p.id === 'bp1');
  assert.equal(bp1AfterRelist.imageSets.find((s) => s.id === 'set_bp4_sub').publishStatus, 'published');

  // 4. 已发布商品支持「重新发布」(prepareRepublish)
  const readyItem = service.prepareRepublish({ raceId: 'race_003' });
  assert.equal(readyItem.publishStatus, 'ready');
  assert.equal(readyItem.checked, true);
});

test('产品库同步店铺后台商品：全量详情逐条实时落库、最低SKU底价、主卡归属、严格去重与单次20条上限', async () => {
  let receivedExisting = [];
  let receivedMax = 0;
  const { store, service, runner } = makeEnv(async (scriptName, cfg, onLog, onItem) => {
    assert.equal(scriptName, 'douyin-sync-products.mjs');
    receivedExisting = cfg.existingCodes;
    receivedMax = cfg.maxImportPerRun;
    fs.writeFileSync(cfg.proofScreenshotPath, TINY_PNG);

    // 模拟脚本端逐条实时推送 __EAP_ITEM__（含已有商品应被拦截、完整多图多SKU与属性）
    onItem({
      douyinProductId: cfg.existingCodes[0],
      title: '重复主卡不应覆盖或导入',
      specs: [{ color: '默认', model: 'iPhone 18', price: 9.9, stock: 10, previewImg: '001.jpg' }],
      _batchTotal: 2,
    });
    onItem({
      douyinProductId: '3899887766554433221',
      title: '抖店后台新同步透明防摔手机壳 完整详情版',
      shortTitle: '透明防摔完整版',
      category: '3C数码及配件 > 手机及配件 > 手机保护套/壳',
      brand: '无品牌',
      mainImages: ['001.jpg', '002.jpg', '003.jpg'],
      detailImages: ['002.jpg', '003.jpg'],
      attributes: [{ name: '功能', value: '防摔 / 抗黄变' }, { name: '工艺', value: '光面' }],
      sellingPoints: ['防摔', '抗黄变', '镜头全包'],
      specs: [
        { color: '透明款', model: 'iPhone18ProMax', price: 32.8, stock: 1000, skuCode: 'SKU-A1', previewImg: '001.jpg' },
        { color: '磁吸款', model: 'iPhone18Pro', price: 29.5, stock: 600, skuCode: 'SKU-A2', previewImg: '002.jpg' },
      ],
      statusText: '售卖中',
      _batchTotal: 2,
    });
    onItem({
      douyinProductId: '3899887766554433222',
      title: '抖店后台新同步磨砂手机壳',
      mainImages: ['003.jpg'],
      detailImages: ['003.jpg'],
      specs: [{ color: '磨砂黑', model: 'iPhone18ProMax', price: 25.9, stock: 120, skuCode: 'SKU-B1', previewImg: '003.jpg' }],
      statusText: '售卖中',
      _batchTotal: 2,
    });
    // 同批重复 ID 应被自动跳过
    onItem({
      douyinProductId: '3899887766554433221',
      title: '同批重复不应二次导入',
      mainImages: ['001.jpg'],
      specs: [{ color: '透明款', model: 'iPhone18ProMax', price: 32.8, stock: 1000, previewImg: '001.jpg' }],
      _batchTotal: 2,
    });

    return {
      ok: true,
      products: [],
      streamedCount: 2,
      totalScanned: 25,
      skippedCount: 1,
      remainingNew: 5,
      proofImage: cfg.proofScreenshotFilename,
      elapsedMs: 90,
    };
  });

  const beforeCount = store.read().baseProfiles.length;
  const beforeRaceCount = store.read().raceMetrics.length;
  const bp1TitleBefore = store.read().baseProfiles.find((p) => p.code === store.read().baseProfiles[0].code).title;

  const task = service.dispatchTask({
    command: 'fetch_metrics',
    prompt: '同步抖店「售卖中」缺失商品完整详情',
    contextRefs: { mode: 'sync_products', maxImportPerRun: 8 },
  });
  const finished = await runner.executeTask(task.taskId);
  assert.equal(finished.status, 'done');
  assert.equal(receivedMax, 8, '应透传用户自定义的导入条数（上限 10 内）');
  assert.ok(receivedExisting.length >= 2);

  const afterState = store.read();
  assert.equal(afterState.baseProfiles.length, beforeCount + 2, '仅应新增 2 条缺失商品，自动跳过已有与重复条目');
  assert.equal(afterState.raceMetrics.length, beforeRaceCount, '同步商品仅写入产品库，严禁自动写入赛马榜');

  const p1 = afterState.baseProfiles.find((p) => p.code === '3899887766554433221');
  assert.equal(p1.cardType, '主卡', '同步商品默认归类为主卡');
  assert.equal(p1.publishStatus, 'published');
  assert.equal(p1.minPrice, 29.5, '底价必须等于最低 SKU 价格而非打折估算');
  assert.equal(p1.mainImages.length, 3);
  assert.equal(p1.detailImages.length, 2);
  assert.equal(p1.specs.length, 2);
  assert.equal(p1.attributes.length, 2);
  assert.deepEqual(p1.sellingPoints, ['防摔', '抗黄变', '镜头全包']);

  const origProfile = afterState.baseProfiles.find((p) => p.code === receivedExisting[0]);
  assert.equal(origProfile.title, bp1TitleBefore, '已有产品库商品严禁被同步覆写');

  assert.ok(finished.resultLines[0].proofImage.startsWith('proof_sync_products_'));
  assert.ok(finished.resultLines.some((l) => l.label.includes('尚有 5 条未同步')), '超出单次导入上限时应提示剩余数量');
});

test('runner.mjs 解析 stderr 流式 __EAP_ITEM__ 并在中断(WAITING_AUTH)时保留已落库商品', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-stream-sync-test-'));
  const fakeCli = path.join(dir, 'fake-ego-sync');
  fs.writeFileSync(
    fakeCli,
    `#!/bin/sh
cat >/dev/null
echo '__EAP_ITEM__{"douyinProductId":"3899000011112222333","title":"断点前已同步完整商品","mainImages":["001.jpg","002.jpg"],"detailImages":["002.jpg"],"specs":[{"color":"默认","model":"iPhone18","price":18.8,"stock":50,"previewImg":"001.jpg"}],"_batchTotal":2}' >&2
echo '__EAP_RESULT__{"ok":false,"code":"WAITING_AUTH","stage":"douyin_sync_products_auth","reason":"同步第2条时登录失效","qrDetected":true,"authUrl":"https://fxg.jinritemai.com/login/common"}' >&2
`,
    { mode: 0o755 },
  );
  const prevCli = process.env.EGO_BROWSER_CLI;
  process.env.EGO_BROWSER_CLI = fakeCli;
  try {
    const store = new Store({ dataFile: path.join(dir, 'store.json'), mediaRoot: makeFixtureMediaRoot() });
  installPlatformForTest(store, 'douyin');
    const selectorsStore = new SelectorsStore(path.join(dir, 'selectors.json'));
    const service = createService(store, { selectorsStore });
    const runner = createTaskRunner({ store, service, selectorsStore });
    const task = service.dispatchTask({
      command: 'fetch_metrics',
      prompt: '流式同步断点测试',
      contextRefs: { mode: 'sync_products' },
    });
    const paused = await runner.executeTask(task.taskId);
    assert.equal(paused.status, 'waiting_auth');
    const saved = store.read().baseProfiles.find((p) => p.code === '3899000011112222333');
    assert.ok(saved, '即使中途触发 WAITING_AUTH，之前已逐条落库的商品必须完整保留');
    assert.equal(saved.minPrice, 18.8);
    assert.equal(saved.mainImages.length, 2);
  } finally {
    if (prevCli === undefined) delete process.env.EGO_BROWSER_CLI;
    else process.env.EGO_BROWSER_CLI = prevCli;
  }
});

test('同步默认导入10条且产品库支持删除与按原位撤销恢复', async () => {
  let defaultMax = 0;
  const { store, service, runner } = makeEnv(async (_scriptName, cfg) => {
    defaultMax = cfg.maxImportPerRun;
    return { ok: true, products: [], skippedCount: 0, remainingNew: 0 };
  });

  // 1. 不传 maxImportPerRun 时默认每次导入 1 条
  const t = service.dispatchTask({
    command: 'fetch_metrics',
    prompt: '同步店铺商品默认条数测试',
    contextRefs: { mode: 'sync_products' },
  });
  await runner.executeTask(t.taskId);
  assert.equal(defaultMax, 1, '未指定导入条数时默认应为 1 条');

  // 2. 产品库记录支持删除与原位撤销恢复
  const before = store.read().baseProfiles;
  const target = before[1];
  assert.ok(target);
  const removed = service.deleteProfile(target.id);
  assert.equal(removed.id, target.id);
  assert.equal(store.read().baseProfiles.some((p) => p.id === target.id), false);

  service.restoreProfile(removed, 1);
  const afterRestore = store.read().baseProfiles;
  assert.equal(afterRestore[1].id, target.id, '撤销恢复后应回到原列表位置');
  assert.throws(() => service.deleteProfile('bp_non_existent'), (err) => err.code === 'NOT_FOUND');
});

test('即梦协议优先融合生图：透传模型/分辨率/积分下限，积分不足硬拦截不触发Agent自愈，getJimengMeta支持缓存', async () => {
  const calls = [];
  let metaCalls = 0;
  const { service, runner } = makeEnv(async (scriptName, cfg, onLog) => {
    if (scriptName === 'jimeng-meta.mjs') {
      metaCalls += 1;
      return {
        ok: true,
        signedIn: true,
        credits: { vip: 0, gift: 40, purchase: 0, total: 40 },
        models: [
          { key: 'high_aes_general_v55', name: 'Seedream 5.5', resolutions: ['1.5k', '2k'] },
          { key: 'high_aes_general_v50_surge', name: 'Seedream 5.0 Surge', resolutions: ['2k'] },
        ],
        defaultModel: 'high_aes_general_v55',
      };
    }
    calls.push({
      model: cfg.jimengModel,
      res: cfg.jimengResolution,
      minCredits: cfg.minCreditsToKeep,
      preferProtocol: cfg.preferProtocol,
    });
    if (cfg.jimengModel === 'trigger_no_credit') {
      return {
        ok: false,
        code: 'INSUFFICIENT_CREDITS',
        stage: 'jimeng_credit',
        reason: '即梦账号积分不足（当前余额 0），已拦截提交',
      };
    }
    onLog(2, '协议直连生图完成');
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return {
      ok: true,
      mode: 'jimeng_protocol',
      model: cfg.jimengModel || 'high_aes_general_v55',
      modelName: 'Seedream 5.5',
      resolution: cfg.jimengResolution || '2k',
      creditsBefore: 40,
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
      elapsedMs: 110,
    };
  });

  // 1. getJimengMeta 缓存命中且返回实时积分与模型
  const m1 = await runner.getJimengMeta();
  const m2 = await runner.getJimengMeta();
  assert.equal(metaCalls, 1, '60秒内应复用缓存不重复唤起 Ego');
  assert.equal(m1.signedIn, true);
  assert.equal(m1.credits.total, 40);
  assert.equal(m2.models.length, 2);

  // 2. 自定义模型与分辨率透传并走协议直连落库
  const okTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '商务极简桌面风格生成1张新主图',
    contextRefs: { profileId: 'bp1', jimengModel: 'high_aes_general_v55', jimengResolution: '1.5k' },
  });
  const okDone = await runner.executeTask(okTask.taskId);
  assert.equal(okDone.status, 'done');
  assert.equal(calls[0].model, 'high_aes_general_v55');
  assert.equal(calls[0].res, '1.5k');
  assert.equal(calls[0].preferProtocol, true);
  assert.ok(okDone.logs.some((l) => l.msg.includes('协议直连') && l.msg.includes('Seedream 5.5')));

  // 3. 积分不足时直接 failed 拦截，严禁误触 needs_fallback 消耗 Agent Token
  const noCreditTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '积分不足止损测试',
    contextRefs: { profileId: 'bp1', jimengModel: 'trigger_no_credit' },
  });
  const stopped = await runner.executeTask(noCreditTask.taskId);
  assert.equal(stopped.status, 'failed');
  assert.equal(stopped.runnerMode, 'script');
  assert.ok(stopped.error.includes('积分不足'));
});

test('裂变副卡完整保留主卡全部副图与详情图；卖点严格仅从「功能」「工艺」「镜头防护设计」取值且无则留空', async () => {
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    assert.equal(scriptName, 'jimeng-gen.mjs');
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return { ok: true, mode: 'jimeng_protocol', modelName: 'Seedream 5.5', resolution: '1.5k', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
  });

  // 1. 新建主卡：含 4 张主图、3 张详情图，且属性含「功能」「工艺」「镜头防护设计」
  const richParent = service.upsertProfile({
    cardType: '主卡',
    code: '3899111122223333444',
    title: '适用iPhone18ProMax高透测试主卡',
    shortTitle: '18PM高透主卡',
    mainImages: ['001.jpg', '002.jpg', '003.jpg', '002.jpg'],
    detailImages: ['003.jpg', '002.jpg', '001.jpg'],
    attributes: [
      { name: '功能', value: '防摔 / 抗黄变' },
      { name: '工艺', value: '微磨砂AG工艺' },
      { name: '镜头防护设计', value: '开孔式镜头防护' },
      { name: '生产厂家', value: '不应混入卖点的厂家名' },
    ],
    specs: [{ color: '高透经典版', model: 'iPhone 18 Pro Max', price: 29.9, stock: 100, previewImg: '001.jpg' }],
    minPrice: 19.9,
  });
  assert.deepEqual(
    richParent.sellingPoints,
    ['防摔', '抗黄变', '微磨砂AG工艺', '开孔式镜头防护'],
    '卖点应严格从 功能/工艺/镜头防护设计 提取，不混入其他属性',
  );

  // 2. 裂变该主卡（仅首图模式）：仅替换首图，其余 3 张副图与 3 张详情图必须 100% 完整继承
  const task = service.dispatchTask({
    command: 'generate_image',
    prompt: '极简桌面风格裂变一张主图',
    contextRefs: { profileId: richParent.id, imageScope: 'first' },
  });
  const done = await runner.executeTask(task.taskId);
  assert.equal(done.status, 'done');
  const updatedProduct = store.read().baseProfiles.find((p) => p.id === done.resultIds[0]);
  assert.equal(updatedProduct.id, richParent.id, '生成主图应追加为目标商品的新套图');
  assert.equal(updatedProduct.mainImages.length, 4, '新套图仅首图模式必须保留除首图外的全部套图1副图');
  assert.notEqual(updatedProduct.mainImages[0], '001.jpg', '首图应为新生成的图片');
  assert.deepEqual(updatedProduct.mainImages.slice(1), ['002.jpg', '003.jpg', '002.jpg']);
  assert.deepEqual(updatedProduct.detailImages, updatedProduct.mainImages, '新套图详情图应默认实时同步该套图主图');
  assert.deepEqual(updatedProduct.sellingPoints, ['防摔', '抗黄变', '微磨砂AG工艺', '开孔式镜头防护']);

  // 3. 当商品没有任何 功能/工艺/镜头防护设计 属性时，卖点必须留空（绝不乱填默认卖点）
  const emptyAttrCard = service.upsertProfile({
    cardType: '主卡',
    code: '3899555566667777888',
    title: '无卖点属性商品测试款',
    shortTitle: '无卖点测试款',
    mainImages: ['001.jpg'],
    detailImages: ['001.jpg'],
    attributes: [{ name: '型号', value: '18pm' }, { name: '生产厂家', value: '某工厂' }],
    specs: [{ color: '默认款', model: 'iPhone 18', price: 25.0, stock: 50, previewImg: '001.jpg' }],
    minPrice: 20.0,
  });
  assert.deepEqual(emptyAttrCard.sellingPoints, [], '三项属性均缺失时卖点必须留空');

  // 4. 同步导入无三项属性的商品时，卖点也必须留空（经过 getFullState 也不会被乱填）
  service.importShopProducts({
    products: [{
      douyinProductId: '3899777788889999000',
      title: '同步无三项属性商品卡',
      mainImages: ['002.jpg'],
      attributes: [{ name: '品牌', value: '无品牌' }],
      specs: [{ color: '默认', model: '通用', price: 19.9, stock: 10, previewImg: '002.jpg' }],
    }],
  });
  const fullState = service.getFullState();
  const syncedEmpty = fullState.baseProfiles.find((p) => p.code === '3899777788889999000');
  assert.deepEqual(syncedEmpty.sellingPoints, [], '同步导入且刷新全局状态后仍必须保持留空，绝不乱填');
});

test('全主图裂变：识别各图类型与专属文案、锁定产品与原手部不变、支持中途断点续跑，且发车同步替换全部新主图', async () => {
  const genPrompts = [];
  let genAttempt = 0;
  let publishedSlots = [];

  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-gen.mjs') {
      genAttempt += 1;
      genPrompts.push(cfg.imagePrompt);
      // 第 2 张主图模拟 WAITING_AUTH 中断，验证第 1 张断点保留不重复生成
      if (genAttempt === 2) {
        return {
          ok: false,
          code: 'WAITING_AUTH',
          stage: 'auth',
          reason: '即梦登录态过期',
          qrDetected: true,
          authUrl: 'https://jimeng.jianying.com/ai-tool/generate/?type=image',
        };
      }
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return { ok: true, mode: 'jimeng_protocol', modelName: 'Seedream 5.5', resolution: '1.5k', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    if (scriptName === 'douyin-publish.mjs') {
      publishedSlots = cfg.imageSlots || [];
      return { ok: true, douyinProductId: '3899444455556666777' };
    }
    return { ok: true };
  });

  // 1. 直接验证 planMainImageSet 多图类型规划、原背景保真扩图与严禁画中画小贴图约束
  const bp1 = store.read().baseProfiles.find((p) => p.id === 'bp1');
  const plan = await planMainImageSet({
    profile: bp1,
    viralRef: { deconstructedPrompt: '极简木质或深色磨砂桌面自然侧光' },
    imageEntries: bp1.mainImages.map((f, i) => ({ index: i, filename: f, filePath: store.resolveMediaFile(f) })),
    userPrompt: '保留原图背景按需无缝扩图裂变全部主图',
  });
  assert.equal(plan.items.length, bp1.mainImages.length);
  assert.equal(plan.items[0].imageType, '首图');
  assert.equal(plan.items[1].imageType, '装机图');
  assert.equal(plan.items[2].imageType, '细节图');
  for (const it of plan.items) {
    assert.ok(it.imagePrompt.includes('完整保留不变'), '每张主图提示词必须包含产品与原图手部保留不变约束');
    assert.ok(it.imagePrompt.includes('原图真实实拍背景') && it.imagePrompt.includes('无缝向外扩图延伸'), '必须锁定原图真实背景不变且仅按需无缝扩图');
    assert.ok(it.imagePrompt.includes('严禁生成任何画中画小贴图'), '必须显式禁止 AI 生成假细节小贴图与底部图标栏');
    assert.ok(!it.imagePrompt.includes('替换背景'), '严禁出现替换背景指令');
    assert.ok(!it.imagePrompt.includes('极简木质或深色磨砂桌面'), '爆款参考不得将桌面场景注入提示词覆盖原背景');
    assert.ok(it.imagePrompt.includes(plan.styleTheme), '每张主图提示词必须保持整套排版风格一致');
  }

  // 2. 全主图裂变（默认 imageScope = all）：bp1 有 3 张主图，第 2 张遇 WAITING_AUTH 暂停
  const genTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '统一风格裂变全部主图',
    contextRefs: { profileId: 'bp1', imageScope: 'all' },
  });
  const paused = await runner.executeTask(genTask.taskId);
  assert.equal(paused.status, 'waiting_auth');
  assert.ok(paused.checkpoints.img_0 && paused.checkpoints.img_0.startsWith('gen_'), '第 1 张已生成主图必须记入断点');

  // 3. 断点续跑：不再重复生成第 1 张，只补齐第 2、3 张并落库副卡
  service.resumeTask(genTask.taskId);
  const genDone = await runner.executeTask(genTask.taskId);
  assert.equal(genDone.status, 'done');
  assert.equal(genAttempt, 4, '3 张图总调用应为 4 次（图1 + 图2中断 + 图2续跑 + 图3），绝不重跑图1');

  const subCard = store.read().baseProfiles.find((p) => p.id === genDone.resultIds[0]);
  assert.equal(subCard.mainImages.length, 3, '副卡应包含全部 3 张全新生成的主图');
  assert.ok(subCard.mainImages.every((f) => f.startsWith('gen_')), '3 张主图均应为本次新生成图片');

  // 4. 发车上架该副卡时，douyin-publish.mjs 必须收到全部 3 个主图槽位
  const pubTask = service.dispatchTask({
    command: 'publish_product',
    prompt: '发布全主图裂变副卡',
    contextRefs: { queueIds: [genDone.resultIds[1]] },
  });
  const pubDone = await runner.executeTask(pubTask.taskId);
  assert.equal(pubDone.status, 'done');
  assert.equal(publishedSlots.length, 3, '发车到抖店时应同步传递全部 3 张已修改主图槽位');
  assert.deepEqual(publishedSlots.map((s) => s.slotIndex), [0, 1, 2]);
});

test('主图视频支持导入、HTTP Range 流式预览、店铺同步写入与副卡继承（图片槽仍严格拦截视频）', async () => {
  const { createHttpHandler } = await import('../core/http-handler.mjs');
  const http = await import('node:http');
  const { store, service } = makeEnv();
  const handler = createHttpHandler({ store, service });

  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/ecom-autopilot`;

  try {
    // 1. 上传主图视频（raw binary）
    const fakeMp4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x41)]);
    const upRes = await fetch(`${baseUrl}/upload-video?filename=demo_case.mp4`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4' },
      body: fakeMp4,
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    const vidName = upJson.data.filename;
    assert.ok(vidName.endsWith('.mp4'));

    // 2. 流式预览（完整 200 & Range 206 Partial Content）
    const fullRes = await fetch(`${baseUrl}/video/${encodeURIComponent(vidName)}`);
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.headers.get('content-type'), 'video/mp4');
    assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(Buffer.from(await fullRes.arrayBuffer()).length, fakeMp4.length);

    const rangeRes = await fetch(`${baseUrl}/video/${encodeURIComponent(vidName)}`, {
      headers: { range: 'bytes=0-15' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-15/${fakeMp4.length}`);
    assert.equal(Buffer.from(await rangeRes.arrayBuffer()).length, 16);

    // 3. 店铺同步写入 mainVideo + mainVideoCover，且图片槽仍拦截 mp4
    const syncRes = service.importShopProducts({
      products: [{
        douyinProductId: '3899666655554444333',
        title: '带主图视频同步商品卡',
        mainImages: ['001.jpg'],
        mainVideo: vidName,
        mainVideoCover: '002.jpg',
        specs: [{ color: '透明款', model: 'iPhone 18', price: 29.9, stock: 100, previewImg: '001.jpg' }],
      }],
    });
    assert.equal(syncRes.importedCount, 1);
    const synced = store.read().baseProfiles.find((p) => p.code === '3899666655554444333');
    assert.equal(synced.mainVideo, vidName);
    assert.equal(synced.mainVideoCover, '002.jpg');

    // 4. 副卡裂变落库自动继承主卡主图视频
    const savedSub = service.saveGeneratedCard({
      profile: { parentId: synced.id, mainImages: ['003.jpg'] },
      queueItem: {
        baseProfileId: synced.id,
        skuBind: '透明款',
        title: '带主图视频同步商品卡 裂变测试款',
        price: 29.9,
        image: '003.jpg',
      },
    });
    assert.equal(savedSub.profile.mainVideo, vidName, '裂变副卡应继承主卡的主图视频');
    assert.equal(savedSub.profile.mainVideoCover, '002.jpg');

    // 5. 主图图片数组仍然严格拦截 .mp4 文件
    assert.throws(
      () => service.upsertProfile({ ...synced, mainImages: [vidName] }),
      (err) => err.code === 'VIDEO_NOT_ALLOWED',
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('单张主图原地重生成：自动溯源主卡原图垫图、沿用整套风格、不新建重复副卡、首图同步队列缩略图且支持恢复旧图', async () => {
  const seenCalls = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    assert.equal(scriptName, 'jimeng-gen.mjs');
    seenCalls.push({ baseImagePath: cfg.baseImagePath, prompt: cfg.imagePrompt });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return {
      ok: true,
      mode: 'jimeng_protocol',
      modelName: 'Seedream 5.5',
      resolution: '1.5k',
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
    };
  });

  // 1. 先完整裂变一次 bp1（3 张主图），得到副卡与保存下来的 styleTheme
  const genTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '极简清爽排版裂变全部主图',
    contextRefs: { profileId: 'bp1', imageScope: 'all' },
  });
  const genDone = await runner.executeTask(genTask.taskId);
  assert.equal(genDone.status, 'done');
  const subId = genDone.resultIds[0];
  const queueId = genDone.resultIds[1];
  const countBeforeRegen = store.read().baseProfiles.length;
  const subBefore = store.read().baseProfiles.find((p) => p.id === subId);
  const bp1 = store.read().baseProfiles.find((p) => p.id === 'bp1');
  assert.ok(subBefore.styleTheme && subBefore.styleTheme.length > 6, '全主图裂变应记录整套 styleTheme 供单图重生成复用');
  const oldImg0 = subBefore.mainImages[0];
  const oldImg1 = subBefore.mainImages[1];
  const oldImg2 = subBefore.mainImages[2];

  // 2. 重生成副卡第 3 张图（slotIndex = 2，细节图）
  seenCalls.length = 0;
  const regenSlot2 = service.dispatchTask({
    command: 'generate_image',
    prompt: '把第 3 张细节图的文字移到右上角并放大一点',
    contextRefs: { mode: 'regenerate_slot', profileId: subId, slotIndex: 2 },
  });
  const done2 = await runner.executeTask(regenSlot2.taskId);
  assert.equal(done2.status, 'done');
  assert.equal(seenCalls.length, 1, '单张重生成只应消耗 1 次即梦生图');
  assert.ok(seenCalls[0].baseImagePath.endsWith(bp1.imageSets[0].mainImages[2]), '衍生套图单图重生成必须自动溯源套图1同槽位原图做垫图');
  assert.ok(seenCalls[0].prompt.includes('细节清晰可见'), 'slotIndex=2 应正确匹配细节图专属文案而非首图');
  assert.ok(seenCalls[0].prompt.includes(subBefore.styleTheme), '单张重生成应自动沿用整套 styleTheme');

  const subAfter2 = store.read().baseProfiles.find((p) => p.id === subId);
  assert.equal(store.read().baseProfiles.length, countBeforeRegen, '单张重生成严禁新建重复档案');
  assert.equal(subAfter2.mainImages[0], oldImg0, '第 1 张主图应保持不变');
  assert.equal(subAfter2.mainImages[1], oldImg1, '第 2 张主图应保持不变');
  assert.notEqual(subAfter2.mainImages[2], oldImg2, '第 3 张主图应已原地替换为新图');
  assert.equal(subAfter2.detailImages[2], subAfter2.mainImages[2], '重生成套图主图后，对应位置的详情图应实时同步更新');
  assert.equal(done2.resultLines[0].previousImage, oldImg2, '结果行应保留旧图文件名以支持一键恢复');

  // 3. 重生成副卡第 1 张首图（slotIndex = 0）：应自动同步今日发车队列缩略图
  const regenSlot0 = service.dispatchTask({
    command: 'generate_image',
    prompt: '重生成首图',
    contextRefs: { mode: 'regenerate_slot', profileId: subId, slotIndex: 0 },
  });
  const done0 = await runner.executeTask(regenSlot0.taskId);
  assert.equal(done0.status, 'done');
  const newImg0 = done0.resultLines[0].newImage;
  assert.equal(store.read().queue.find((q) => q.id === queueId).image, newImg0, '首图重生成后应自动同步今日发车缩略图');

  // 4. 一键恢复旧图：首图与今日发车缩略图同步还原
  service.replaceProfileMainImage({ profileId: subId, slotIndex: 0, newImage: oldImg0 });
  assert.equal(store.read().baseProfiles.find((p) => p.id === subId).mainImages[0], oldImg0);
  assert.equal(store.read().queue.find((q) => q.id === queueId).image, oldImg0, '恢复旧图后应同步还原今日发车缩略图');
});

test('商品详情套图管理：未填项默认继承第1套图、视频显式关闭、单图写时拷贝替换及本地风控拦截', async () => {
  const { store, service } = makeEnv(async () => ({ ok: true }));

  // 1. 商品档案读取全量状态时自动具备「套图1」及衍生套图，先给 bp2 的套图1挂上主图视频便于测视频继承与关闭
  const full = service.getFullState();
  const bp2Init = full.baseProfiles.find((p) => p.id === 'bp2');
  assert.ok(Array.isArray(bp2Init.imageSets) && bp2Init.imageSets.length === 1, '单套图档案应自动初始化默认套图');
  assert.equal(bp2Init.activeImageSetId, 'set_1');
  assert.equal(bp2Init.imageSets[0].name, '套图1');

  const bp1Init = full.baseProfiles.find((p) => p.id === 'bp1');
  const bp1 = service.upsertProfile({
    ...bp1Init,
    mainVideo: 'base_video.mp4',
    mainVideoCover: '001.jpg',
  });
  assert.equal(bp1.imageSets[0].mainVideo, 'base_video.mp4');

  // 2. 新建「套图2」仅覆盖 1 个规格图（主图、视频、详情图、其余规格图均留空 → 自动继承套图1）
  const savedSparse = service.upsertProfile({
    ...bp1,
    activeImageSetId: 'set_2',
    imageSets: [
      bp1.imageSets[0],
      {
        id: 'set_2',
        name: '套图2',
        mainImages: [],
        mainVideo: '',
        disableMainVideo: false,
        detailImages: [],
        specImages: {
          高透经典版: '003.jpg',
        },
      },
    ],
  });

  assert.equal(savedSparse.activeImageSetId, 'set_2');
  assert.deepEqual(savedSparse.mainImages, bp1.mainImages, '第2套图未传主图时应默认继承第1套图主图');
  assert.equal(savedSparse.mainVideo, 'base_video.mp4', '第2套图未传视频时应默认继承第1套图视频');
  assert.deepEqual(savedSparse.detailImages, savedSparse.mainImages, '详情图默认实时同步当前套图主图');
  assert.equal(savedSparse.specs.find((s) => s.color === '高透经典版').previewImg, '003.jpg', '单独覆盖的规格图应生效');
  assert.equal(savedSparse.specs.find((s) => s.color === '四角气囊防摔版').previewImg, '002.jpg', '未覆盖的规格图应按颜色沿用第1套图');

  // 3. 在继承主图的「第2套图」上单张重生成主图（写时拷贝）：只改第2套图且详情图实时同步，严禁污染第1套图
  service.replaceProfileMainImage({ profileId: 'bp1', slotIndex: 1, newImage: '001.jpg' });
  const afterCow = store.read().baseProfiles.find((p) => p.id === 'bp1');
  const set1AfterCow = afterCow.imageSets.find((s) => s.id === 'set_1');
  const set2AfterCow = afterCow.imageSets.find((s) => s.id === 'set_2');
  assert.equal(set2AfterCow.mainImages[1], '001.jpg', '第2套图应已独立落盘修改后的主图');
  assert.equal(afterCow.detailImages[1], '001.jpg', '第2套图主图更新后详情图应实时同步更新');
  assert.equal(set1AfterCow.mainImages[1], '002.jpg', '第1套图原主图应保持完好不被污染');

  // 4. 在「第2套图」显式关闭主图视频（disableMainVideo: true）：应生效为无视频，而非回退继承
  const savedNoVideo = service.upsertProfile({
    ...afterCow,
    activeImageSetId: 'set_2',
    imageSets: afterCow.imageSets.map((s) => (s.id === 'set_2' ? { ...s, mainVideo: '', disableMainVideo: true } : s)),
  });
  assert.equal(savedNoVideo.mainVideo, '', '显式关闭主图视频的套图应呈现无视频');
  assert.equal(savedNoVideo.imageSets.find((s) => s.id === 'set_1').mainVideo, 'base_video.mp4', '第1套图视频不受影响');

  // 5. 本地风控硬锁：第1套图为空主图且无处继承时拦截；图片槽禁视频；非法视频格式拦截
  assert.throws(() => service.upsertProfile({
    ...savedNoVideo,
    activeImageSetId: 'set_1',
    imageSets: [
      { id: 'set_1', name: '第1套图', mainImages: [], detailImages: [], specImages: {} },
    ],
  }), (err) => err.code === 'MISSING_REQUIRED_FIELD');

  assert.throws(() => service.upsertProfile({
    ...savedNoVideo,
    imageSets: [
      ...savedNoVideo.imageSets,
      { id: 'set_bad_img', name: '非法套图', mainImages: ['bad.mp4'], detailImages: [], specImages: {} },
    ],
  }), (err) => err.code === 'VIDEO_NOT_ALLOWED');

  assert.throws(() => service.upsertProfile({
    ...savedNoVideo,
    imageSets: [
      ...savedNoVideo.imageSets,
      { id: 'set_bad_vid', name: '非法视频', mainImages: ['001.jpg'], mainVideo: 'bad.txt', detailImages: [], specImages: {} },
    ],
  }), (err) => err.code === 'INVALID_VIDEO');
});

test('带货图文完整闭环(Adapter + CLI)：3:4生图/0成本复用、单图重生成、挂车前置硬锁、发布挂车、罗盘取数与防误删清理', async () => {
  const scriptLog = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    scriptLog.push({ scriptName, cfg });
    if (scriptName === 'jimeng-gen.mjs') {
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return {
        ok: true,
        mode: 'jimeng_protocol',
        modelName: 'Seedream 5.5',
        resolution: '1.5k',
        outputPath: cfg.outputPath,
        outputFilename: cfg.outputFilename,
      };
    }
    if (scriptName === 'douyin-note-publish.mjs') {
      return { ok: true, douyinNoteId: '7499001122334455', proofImage: '001.jpg' };
    }
    if (scriptName === 'douyin-note-metrics.mjs') {
      return {
        ok: true,
        records: [{
          contentType: 'note',
          douyinNoteId: '7499001122334455',
          exposure: 3200,
          clicks: 240,
          orders: 6,
        }],
      };
    }
    if (scriptName === 'douyin-note-cleanup.mjs') {
      return { ok: true, statusText: '已仅自己可见', proofImage: '002.jpg' };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  // 1. 双模式之一：即梦 3:4 真人 UGC 生图生成带货图文
  const genNoteTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '按痛点讨论范式写一篇防摔透明壳种草图文',
    contextRefs: { contentType: 'note', profileId: 'bp1', paradigm: '痛点讨论', imageMode: 'ai_ugc', noteImageCount: 3 },
  });
  const genDone = await runner.executeTask(genNoteTask.taskId);
  assert.equal(genDone.status, 'done');
  const jimengCalls = scriptLog.filter((x) => x.scriptName === 'jimeng-gen.mjs');
  assert.equal(jimengCalls.length, 3, '应生成 3 张 3:4 种草配图');
  assert.equal(jimengCalls[0].cfg.aspectRatio, '3:4', '带货图文生图必须透传 3:4 竖版比例');
  assert.ok(jimengCalls[0].cfg.imagePrompt.includes('真人手机实拍 UGC'), '提示词应融入官方文档真人 UGC 原则');

  const noteId = genDone.resultIds[0];
  const queueId = genDone.resultIds[1];
  const createdNote = store.read().graphicNotes.find((n) => n.id === noteId);
  assert.ok(createdNote && createdNote.images.length === 3);
  assert.equal(createdNote.paradigm, '痛点讨论');

  // 2. 单张 3:4 图文配图原地重生成 + 一键恢复旧图
  const oldSlot0 = createdNote.images[0];
  const regenNoteTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '重生成第 1 张 3:4 封面图，光线更柔和',
    contextRefs: { mode: 'regenerate_note_slot', contentType: 'note', noteId, profileId: 'bp1', slotIndex: 0 },
  });
  const regenNoteDone = await runner.executeTask(regenNoteTask.taskId);
  assert.equal(regenNoteDone.status, 'done');
  const newSlot0 = store.read().graphicNotes.find((n) => n.id === noteId).images[0];
  assert.notEqual(newSlot0, oldSlot0);
  assert.equal(store.read().queue.find((q) => q.id === queueId).image, newSlot0, '封面图重生成应同步更新今日发车缩略图');
  service.replaceGraphicNoteImage({ noteId, slotIndex: 0, newImage: oldSlot0 });
  assert.equal(store.read().graphicNotes.find((n) => n.id === noteId).images[0], oldSlot0);

  // 3. 挂车前置硬锁：若商品未上架（无 douyinProductId）必须在派发 publish_product 时本地 0-Token 拦截
  const unpublishedProf = service.upsertProfile({
    cardType: '主卡',
    code: '379012776055199999',
    title: '适用iPhone18ProMax未上架测试壳',
    shortTitle: '未上架测试壳',
    publishStatus: 'unpublished',
    douyinProductId: '',
    mainImages: ['001.jpg', '002.jpg', '003.jpg'],
    specs: [{ color: '高透经典版', model: 'iPhone 18 Pro Max', price: 22.9, stock: 100, previewImg: '001.jpg' }],
    minPrice: 15,
  });
  const reuseTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '直接复用商品套图生成一篇开箱实测图文',
    contextRefs: { contentType: 'note', profileId: unpublishedProf.id, paradigm: '开箱实测', imageMode: 'reuse_set' },
  });
  const beforeReuseJimeng = scriptLog.filter((x) => x.scriptName === 'jimeng-gen.mjs').length;
  const reuseDone = await runner.executeTask(reuseTask.taskId);
  assert.equal(reuseDone.status, 'done');
  assert.equal(scriptLog.filter((x) => x.scriptName === 'jimeng-gen.mjs').length, beforeReuseJimeng, '复用套图模式必须 0 生图调用');
  const unpubNoteQueueId = reuseDone.resultIds[1];
  assert.equal(store.read().queue.find((q) => q.id === unpubNoteQueueId).qcPassed, false, '挂载未上架商品的图文质检必须标红拦截');
  assert.throws(() => service.dispatchTask({
    command: 'publish_product',
    contextRefs: { queueIds: [unpubNoteQueueId] },
  }), (err) => err.code === 'MOUNT_PRODUCT_UNPUBLISHED');

  // 4. 给 bp1 标记为已上架商品并发布带货图文挂车（路由到 douyin-note-publish.mjs）
  service.upsertProfile({
    ...store.read().baseProfiles.find((p) => p.id === 'bp1'),
    publishStatus: 'published',
    douyinProductId: '379012776055131379',
  });
  service.upsertGraphicNote({
    ...store.read().graphicNotes.find((n) => n.id === noteId),
    douyinProductId: '379012776055131379',
  });
  const pubNoteTask = service.dispatchTask({
    command: 'publish_product',
    prompt: '发布带货图文并挂载商品卡',
    contextRefs: { queueIds: [queueId] },
  });
  const pubNoteDone = await runner.executeTask(pubNoteTask.taskId);
  assert.equal(pubNoteDone.status, 'done');
  const pubCall = scriptLog.find((x) => x.scriptName === 'douyin-note-publish.mjs');
  assert.ok(pubCall, '带货图文发车必须路由到 douyin-note-publish.mjs CLI');
  assert.equal(pubCall.cfg.mountProductId, '379012776055131379');
  assert.equal(pubCall.cfg.imagePaths.length, 3);
  const raceNote = store.read().raceMetrics.find((r) => r.noteId === noteId);
  assert.ok(raceNote && raceNote.contentType === 'note' && raceNote.douyinNoteId === '7499001122334455');

  // 5. 罗盘图文数据同步（路由到 douyin-note-metrics.mjs，回写曝光/商品点击/出单）+ 设为爆款参考
  const syncNoteTask = service.dispatchTask({
    command: 'fetch_metrics',
    prompt: '同步罗盘带货图文数据',
    contextRefs: { contentType: 'note' },
  });
  const syncNoteDone = await runner.executeTask(syncNoteTask.taskId);
  assert.equal(syncNoteDone.status, 'done');
  const syncedRaceNote = store.read().raceMetrics.find((r) => r.id === raceNote.id);
  assert.equal(syncedRaceNote.exposure, 3200);
  assert.equal(syncedRaceNote.clicks, 240);
  assert.equal(syncedRaceNote.orders, 6);
  assert.equal(syncedRaceNote.status, '优胜加推');
  const promoted = service.promoteRaceToViral(raceNote.id);
  assert.equal(promoted.contentType, 'note');

  // 6. 图文维护清理防误删硬锁：禁止清理已出单图文；仅放行 0曝光0出单图文并路由 douyin-note-cleanup.mjs
  assert.throws(() => service.dispatchTask({
    command: 'delist_product',
    contextRefs: { raceIds: [raceNote.id], manualSingle: true },
  }), (err) => err.code === 'DELIST_GUARD_BLOCKED', '已出单带货图文必须被防误删硬锁拦截');

  // 造一条连续 7 天零曝光零出单的图文记录验证清理闭环
  store.mutate((st) => {
    st.graphicNotes.push({
      id: 'note_zero_1',
      contentType: 'note',
      baseProfileId: 'bp1',
      douyinProductId: '379012776055131379',
      paradigm: '桌面场景',
      imageMode: 'reuse_set',
      aspectRatio: '3:4',
      title: '零曝光桌面随拍测试图文',
      body: '测试正文内容',
      hashtags: ['冷门词根'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
      publishStatus: 'published',
      douyinNoteId: '7499000000000001',
    });
    st.raceMetrics.push({
      id: 'race_note_zero',
      contentType: 'note',
      noteId: 'note_zero_1',
      baseProfileId: 'bp1',
      douyinProductId: '379012776055131379',
      douyinNoteId: '7499000000000001',
      title: '零曝光桌面随拍测试图文',
      image: '001.jpg',
      price: 19.9,
      tags: '#冷门词根',
      exposure: 0,
      clicks: 0,
      orders: 0,
      daysZeroExposure: 7,
      daysOnline: 7,
      status: '待下架',
    });
  });

  const cleanTask = service.dispatchTask({
    command: 'delist_product',
    contextRefs: { contentType: 'note' },
  });
  const cleanDone = await runner.executeTask(cleanTask.taskId);
  assert.equal(cleanDone.status, 'done');
  assert.ok(scriptLog.some((x) => x.scriptName === 'douyin-note-cleanup.mjs'), '图文清理必须路由到 douyin-note-cleanup.mjs');
  assert.equal(store.read().raceMetrics.find((r) => r.id === 'race_note_zero').status, '已下架');
  assert.equal(store.read().graphicNotes.find((n) => n.id === 'note_zero_1').publishStatus, 'delisted');
});

test('带货视频完整闭环(Adapter + CLI)：9:16即梦图生视频/0成本复用主图视频、原地重生成+恢复、挂车硬锁、发布挂车、罗盘取数与防误删清理', async () => {
  const FAKE_MP4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x42)]);
  const scriptLog = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    scriptLog.push({ scriptName, cfg });
    if (scriptName === 'jimeng-meta.mjs') {
      return {
        ok: true,
        signedIn: true,
        credits: { total: 60 },
        models: [{ key: 'high_aes_general_v55', name: 'Seedream 5.5', resolutions: ['2k'] }],
        defaultModel: 'high_aes_general_v55',
        videoModels: [{ key: 'jimeng_video_v30_pro', name: 'Seedance 3.0 Pro' }],
        defaultVideoModel: 'jimeng_video_v30_pro',
      };
    }
    if (scriptName === 'jimeng-video-gen.mjs') {
      fs.writeFileSync(cfg.outputPath, FAKE_MP4);
      return {
        ok: true,
        mode: 'jimeng_video_protocol',
        model: cfg.jimengVideoModel || 'jimeng_video_v30_pro',
        modelName: 'Seedance 3.0 Pro',
        durationSec: cfg.durationSec || 5,
        outputPath: cfg.outputPath,
        outputFilename: cfg.outputFilename,
      };
    }
    if (scriptName === 'douyin-video-publish.mjs') {
      return { ok: true, douyinVideoId: '7599001122334455', proofImage: '001.jpg' };
    }
    if (scriptName === 'douyin-video-metrics.mjs') {
      return {
        ok: true,
        records: [{
          contentType: 'video',
          douyinVideoId: '7599001122334455',
          exposure: 8600,
          clicks: 410,
          orders: 11,
        }],
      };
    }
    if (scriptName === 'douyin-video-cleanup.mjs') {
      return { ok: true, statusText: '已仅自己可见', proofImage: '002.jpg' };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  // 0. getJimengMeta 同步返回视频模型列表 & skills.js 注册 3 个视频自愈 Skill
  const meta = await runner.getJimengMeta();
  assert.equal(meta.videoModels.length, 1);
  assert.equal(meta.defaultVideoModel, 'jimeng_video_v30_pro');
  let provider = null;
  applySkills({ inject: (_deps, fn) => fn({ skills: { registerProvider: (factory) => { provider = factory(); } } }) });
  for (const sName of ['publish-video', 'fetch-video-metrics', 'cleanup-video']) {
    const loaded = await provider.get({ name: sName });
    assert.ok(loaded && loaded.content.length > 20, `skill ${sName} 必须可读`);
  }

  // 1. 双模式之一：即梦 9:16 图生视频生成带货视频
  const genVidTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '按细节特写实测范式生成一条 8 秒防摔透明壳实拍带货视频',
    contextRefs: {
      contentType: 'video',
      profileId: 'bp1',
      paradigm: '细节特写实测',
      videoMode: 'ai_seedance',
      durationSec: 8,
    },
  });
  const genDone = await runner.executeTask(genVidTask.taskId);
  assert.equal(genDone.status, 'done');
  const vidGenCalls = scriptLog.filter((x) => x.scriptName === 'jimeng-video-gen.mjs');
  assert.equal(vidGenCalls.length, 1, '应调用 1 次 jimeng-video-gen.mjs');
  assert.equal(vidGenCalls[0].cfg.aspectRatio, '9:16');
  assert.equal(vidGenCalls[0].cfg.durationSec, 8);
  assert.ok(
    vidGenCalls[0].cfg.videoPrompt.includes('9:16 竖屏')
      && vidGenCalls[0].cfg.videoPrompt.includes('实拍')
      && vidGenCalls[0].cfg.videoPrompt.includes('严格锁定原图商品主体轮廓'),
    '运镜提示词必须强调 9:16 真人实拍质感并锁定原图商品主体轮廓',
  );

  const videoId = genDone.resultIds[0];
  const queueId = genDone.resultIds[1];
  const createdVid = store.read().shortVideos.find((v) => v.id === videoId);
  assert.ok(createdVid && createdVid.videoFile.endsWith('.mp4'));
  assert.equal(createdVid.paradigm, '细节特写实测');
  assert.equal(createdVid.durationSec, 8);

  // 2. 原地重生成视频 + 一键恢复旧视频
  const oldVideoFile = createdVid.videoFile;
  const regenVidTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '镜头推近展示边角防摔细节',
    contextRefs: { mode: 'regenerate_video', contentType: 'video', videoId, profileId: 'bp1', durationSec: 5 },
  });
  const regenDone = await runner.executeTask(regenVidTask.taskId);
  assert.equal(regenDone.status, 'done');
  const newVideoFile = store.read().shortVideos.find((v) => v.id === videoId).videoFile;
  assert.notEqual(newVideoFile, oldVideoFile);
  assert.equal(regenDone.resultLines[0].previousVideoFile, oldVideoFile);
  service.replaceShortVideoFile({ videoId, newVideoFile: oldVideoFile });
  assert.equal(store.read().shortVideos.find((v) => v.id === videoId).videoFile, oldVideoFile);

  // 3. 双模式之二：复用商品主图视频（0 积分）+ 未上架商品挂车前置硬锁拦截
  const savedMainVid = store.saveUploadedVideo('prod_main.mp4', FAKE_MP4);
  const unpubProf = service.upsertProfile({
    cardType: '主卡',
    code: '379012776055188888',
    title: '适用iPhone18ProMax未上架视频测试壳',
    shortTitle: '未上架视频测试壳',
    publishStatus: 'unpublished',
    douyinProductId: '',
    mainImages: ['001.jpg'],
    mainVideo: savedMainVid,
    specs: [{ color: '高透经典版', model: 'iPhone 18 Pro Max', price: 21.9, stock: 100, previewImg: '001.jpg' }],
    minPrice: 15,
  });
  const beforeReuseCalls = scriptLog.filter((x) => x.scriptName === 'jimeng-video-gen.mjs').length;
  const reuseTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '复用主图视频生成开箱上手带货视频',
    contextRefs: { contentType: 'video', profileId: unpubProf.id, paradigm: '开箱上手', videoMode: 'reuse_main_video' },
  });
  const reuseDone = await runner.executeTask(reuseTask.taskId);
  assert.equal(reuseDone.status, 'done');
  assert.equal(scriptLog.filter((x) => x.scriptName === 'jimeng-video-gen.mjs').length, beforeReuseCalls, '复用主图视频模式必须 0 即梦调用');
  const unpubQueueId = reuseDone.resultIds[1];
  assert.equal(store.read().queue.find((q) => q.id === unpubQueueId).qcPassed, false, '挂载未上架商品的视频必须质检标红');
  assert.throws(() => service.dispatchTask({
    command: 'publish_product',
    contextRefs: { queueIds: [unpubQueueId] },
  }), (err) => err.code === 'MOUNT_PRODUCT_UNPUBLISHED');

  // 4. 绑定已上架商品卡并发布带货视频挂车（路由到 douyin-video-publish.mjs）
  service.upsertProfile({
    ...store.read().baseProfiles.find((p) => p.id === 'bp1'),
    publishStatus: 'published',
    douyinProductId: '379012776055131379',
  });
  service.upsertShortVideo({
    ...store.read().shortVideos.find((v) => v.id === videoId),
    douyinProductId: '379012776055131379',
  });
  const pubVidTask = service.dispatchTask({
    command: 'publish_product',
    prompt: '发布带货视频并挂载商品卡',
    contextRefs: { queueIds: [queueId] },
  });
  const pubVidDone = await runner.executeTask(pubVidTask.taskId);
  assert.equal(pubVidDone.status, 'done');
  const pubCall = scriptLog.find((x) => x.scriptName === 'douyin-video-publish.mjs');
  assert.ok(pubCall, '带货视频发布必须路由到 douyin-video-publish.mjs');
  assert.equal(pubCall.cfg.mountProductId, '379012776055131379');
  assert.ok(pubCall.cfg.videoPath.endsWith('.mp4'));
  const raceVid = store.read().raceMetrics.find((r) => r.videoId === videoId);
  assert.ok(raceVid && raceVid.contentType === 'video' && raceVid.douyinVideoId === '7599001122334455');

  // 5. 罗盘短视频数据同步（路由到 douyin-video-metrics.mjs）+ 设为参考
  const syncVidTask = service.dispatchTask({
    command: 'fetch_metrics',
    prompt: '同步罗盘带货视频数据',
    contextRefs: { contentType: 'video' },
  });
  const syncVidDone = await runner.executeTask(syncVidTask.taskId);
  assert.equal(syncVidDone.status, 'done');
  const syncedRaceVid = store.read().raceMetrics.find((r) => r.id === raceVid.id);
  assert.equal(syncedRaceVid.exposure, 8600);
  assert.equal(syncedRaceVid.clicks, 410);
  assert.equal(syncedRaceVid.orders, 11);
  assert.equal(syncedRaceVid.status, '优胜加推');
  const promoted = service.promoteRaceToViral(raceVid.id);
  assert.equal(promoted.contentType, 'video');

  // 6. 防误删硬锁：严禁清理已出单视频；仅放行 0播放0出单视频并路由 douyin-video-cleanup.mjs
  assert.throws(() => service.dispatchTask({
    command: 'delist_product',
    contextRefs: { raceIds: [raceVid.id], manualSingle: true },
  }), (err) => err.code === 'DELIST_GUARD_BLOCKED', '已出单带货视频必须被防误删硬锁拦截');

  store.mutate((st) => {
    st.shortVideos.push({
      id: 'vid_zero_1',
      contentType: 'video',
      baseProfileId: 'bp1',
      douyinProductId: '379012776055131379',
      paradigm: '桌面随身展示',
      videoMode: 'reuse_main_video',
      durationSec: 5,
      aspectRatio: '9:16',
      title: '零播放桌面实拍测试视频',
      body: '测试正文',
      hashtags: ['零播放词根'],
      videoFile: savedMainVid,
      coverImage: '001.jpg',
      publishStatus: 'published',
      douyinVideoId: '7599000000000001',
    });
    st.raceMetrics.push({
      id: 'race_vid_zero',
      contentType: 'video',
      videoId: 'vid_zero_1',
      baseProfileId: 'bp1',
      douyinProductId: '379012776055131379',
      douyinVideoId: '7599000000000001',
      title: '零播放桌面实拍测试视频',
      image: '001.jpg',
      price: 19.9,
      tags: '#零播放词根',
      exposure: 0,
      clicks: 0,
      orders: 0,
      daysZeroExposure: 7,
      daysOnline: 7,
      status: '待下架',
    });
  });

  const cleanVidTask = service.dispatchTask({
    command: 'delist_product',
    contextRefs: { contentType: 'video' },
  });
  const cleanVidDone = await runner.executeTask(cleanVidTask.taskId);
  assert.equal(cleanVidDone.status, 'done');
  assert.ok(scriptLog.some((x) => x.scriptName === 'douyin-video-cleanup.mjs'), '视频清理必须路由到 douyin-video-cleanup.mjs');
  assert.equal(store.read().raceMetrics.find((r) => r.id === 'race_vid_zero').status, '已下架');
  assert.equal(store.read().shortVideos.find((v) => v.id === 'vid_zero_1').publishStatus, 'delisted');
});

test('自愈隔离与预设防回归：预设支持三载体、自愈上下文完整、防误发渠道品仅限商品卡、视频入口URL与MCP Schema完整', async () => {
  const { MCP_TOOL_DEFINITIONS } = await import('../core/mcp-tools.mjs');
  const { DEFAULT_SELECTORS } = await import('../core/selectors.mjs');

  // 1. Agent 预设 persona 由已装平台包生成：严禁残留旧单载体限制，抖店图文/视频站点必须由清单渲染
  const patchYml = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/cordis.patch.yml', 'utf8');
  assert.equal(patchYml.includes('严禁涉及短视频'), false, 'Agent 预设不得残留拒绝短视频的旧约束');
  const { createRequire } = await import('node:module');
  const personaSource = createRequire(import.meta.url)('../core/platforms/persona.cjs').buildPersonaPrefix();
  assert.ok(personaSource.includes('douyinNote') && personaSource.includes('douyinVideo'), 'Agent 预设必须覆盖图文与视频站点');
  assert.equal(patchYml.includes('site: "douyin'), false, '预设不得写死抖店站点，须按已装平台包生成');

  // 2. MCP 工具 Schema 必须放行 douyinNote/douyinVideo 与 douyinNoteId/douyinVideoId
  const selTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === 'update_site_selectors');
  assert.ok(selTool.inputSchema.properties.site.enum.includes('douyinNote'));
  assert.ok(selTool.inputSchema.properties.site.enum.includes('douyinVideo'));
  const pubTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === 'update_publish_status');
  assert.ok(pubTool.inputSchema.properties.items.items.properties.douyinNoteId);
  assert.ok(pubTool.inputSchema.properties.items.items.properties.douyinVideoId);

  // 3. 抖店短视频真实入口 URL（严禁再退回不存在的 short-video-operation）
  assert.equal(DEFAULT_SELECTORS.douyinVideo.creationUrl, 'https://fxg.jinritemai.com/ffa/content-tool/short-video');
  const liveSel = JSON.parse(fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/data/selectors.json', 'utf8'));
  assert.equal(liveSel.douyinVideo.creationUrl, 'https://fxg.jinritemai.com/ffa/content-tool/short-video');

  // 4. client.js 自愈提示词必须按 site 隔离红线（仅 site==='douyin' 注入防误发渠道品），且过滤 dsh-app:// 协议
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(clientSrc.includes("command === 'publish_product' && site === 'douyin'"), '防误发渠道品红线必须严格限定在 site === douyin');
  assert.ok(clientSrc.includes("command === 'publish_product' && site === 'douyinNote'"));
  assert.ok(clientSrc.includes("command === 'publish_product' && site === 'douyinVideo'"));
  assert.ok(clientSrc.includes('/^https?:\\/\\//i.test(window.location.origin'), '必须过滤 dsh-app:// 避免输出无效 HTTP 回退地址');

  // 5. runner.mjs 视频发布触发 needs_fallback 时，fallbackContext 必须携带完整文案与本地视频绝对路径
  const FAKE_MP4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x43)]);
  const { store, service, runner } = makeEnv(async (scriptName) => {
    if (scriptName === 'douyin-video-publish.mjs') {
      return { ok: false, code: 'SELECTOR_MISMATCH', stage: 'douyin_video_upload_input', reason: 'mock fallback', url: 'https://fxg.jinritemai.com/ffa/content-tool/short-video', snapshot: '[mock]' };
    }
    return { ok: true };
  });
  const savedVid = store.saveUploadedVideo('fb_test.mp4', FAKE_MP4);
  service.upsertProfile({
    ...store.read().baseProfiles.find((p) => p.id === 'bp1'),
    publishStatus: 'published',
    douyinProductId: '379012776055131379',
  });
  const saved = service.saveGeneratedVideo({
    video: {
      baseProfileId: 'bp1',
      douyinProductId: '379012776055131379',
      title: '自愈上下文测试带货视频',
      body: '真实开箱实测手感轻薄',
      hashtags: ['开箱实测', '手机壳推荐'],
      videoFile: savedVid,
      coverImage: '001.jpg',
    },
  });
  const fbTask = service.dispatchTask({ command: 'publish_product', contextRefs: { queueIds: [saved.queueId] } });
  const fbRes = await runner.executeTask(fbTask.taskId);
  assert.equal(fbRes.status, 'needs_fallback');
  assert.equal(fbRes.fallbackContext.site, 'douyinVideo');
  assert.equal(fbRes.fallbackContext.title, '自愈上下文测试带货视频');
  assert.equal(fbRes.fallbackContext.body, '真实开箱实测手感轻薄');
  assert.deepEqual(fbRes.fallbackContext.hashtags, ['开箱实测', '手机壳推荐']);
  assert.ok(fbRes.fallbackContext.videoPath.endsWith('.mp4'));
  assert.equal(store.read().queue.find((q) => q.id === saved.queueId).publishStatus, 'failed', '视频发布失败转自愈时队列项须标为 failed 而非滞留 publishing');

  // 6. 今日发车列表支持取消执行中的发布任务（重置条目为 ready、标记任务取消并返回 sessionId）
  service.attachTaskSession(fbTask.taskId, 'session-mock-cancel-01');
  const cancelRes = service.cancelQueuePublish(saved.queueId);
  assert.equal(cancelRes.ok, true);
  assert.deepEqual(cancelRes.cancelledTaskIds, [fbTask.taskId]);
  assert.deepEqual(cancelRes.cancelledSessionIds, ['session-mock-cancel-01']);
  assert.equal(store.read().queue.find((q) => q.id === saved.queueId).publishStatus, 'ready');
  assert.equal(service.getTask(fbTask.taskId).status, 'failed');
  assert.equal(service.getTask(fbTask.taskId).error, '已手动取消');
  assert.ok(clientSrc.includes('data-cancel-queue='), '今日发车列表执行中行必须提供取消按钮');
  assert.ok(clientSrc.includes('function resolveTaskMeta') && clientSrc.includes('function describeQueueBatch'), '批量发车弹窗必须按勾选载体动态显示文案与 Skill');

  // 7. 凭证路径规范化（防止 Agent 传入绝对路径导致前端 404）+ 图文/视频发布脚本包含真实抽屉防坑逻辑
  service.updatePublishStatus({
    items: [{
      queueId: saved.queueId,
      status: 'published',
      douyinVideoId: '7599123456789012345',
      proofImage: '/Users/cz/.dsh/ecom-autopilot/plugin/data/uploads/publish_video_list.png',
    }],
  });
  assert.equal(store.read().queue.find((q) => q.id === saved.queueId).proofImage, 'publish_video_list.png');
  const notePubSrc = readScriptSource('douyin-note-publish.mjs');
  const vidPubSrc = readScriptSource('douyin-video-publish.mjs');
  assert.ok(notePubSrc.includes('scrollIntoView') && notePubSrc.includes('auxo-drawer-open') && notePubSrc.includes('更多'), '图文脚本必须包含滚动可视、抽屉隔离与曲库更多兜底');
  assert.ok(vidPubSrc.includes('单独发布') && vidPubSrc.includes('scrollIntoView') && vidPubSrc.includes('挂车短视频'), '视频脚本必须使用精确入口「单独发布」、滚动可视与先挂车后填话题顺序');
  assert.equal(clientSrc.includes('return ui.data.baseProfiles.find(function (p) { return p.id === id; }) || ui.data.baseProfiles[0]'), false, 'getProfile 严禁静默回退到 baseProfiles[0] 导致赛马榜点进错误商品');
});

test('仅生成封面模式(图文+视频)与弹窗去噪：按主题自动选垫图、仅生1张封面、其余沿用旧图/旧视频且支持恢复旧封面', async () => {
  const { pickBestPadImageForTheme } = await import('../core/drafting.mjs');
  const FAKE_MP4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x44)]);
  const calls = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    calls.push({ scriptName, cfg });
    if (scriptName === 'jimeng-gen.mjs') {
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return {
        ok: true,
        mode: 'jimeng_protocol',
        modelName: 'Seedream 5.5',
        resolution: '2k',
        outputPath: cfg.outputPath,
        outputFilename: cfg.outputFilename,
      };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  // 1. 主题自动选图验证：SKU 匹配磁吸图、细节特写选第3张、桌面场景选末张
  const bp1 = store.read().baseProfiles.find((p) => p.id === 'bp1');
  const candidates = bp1.mainImages.map((f, i) => ({ index: i, filename: f, filePath: store.resolveMediaFile(f) }));
  const pickDetail = await pickBestPadImageForTheme({ profile: bp1, candidates, paradigm: '细节特写实测', userPrompt: '镜头细节实测' });
  assert.equal(pickDetail.index, 2, '细节特写主题应自动选中第 3 张细节图');
  const pickMag = await pickBestPadImageForTheme({ profile: bp1, candidates, paradigm: '开箱实测', userPrompt: '磁吸版实拍体验' });
  assert.equal(pickMag.filename, '003.jpg', '提及磁吸应优先匹配磁吸规格图');

  // 2. 图文「仅生成封面」(imageMode=cover_only)：仅调用 1 次 3:4 生图，其余沿用原商品主图且保持 ≥3 张
  const noteCoverTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '桌面工位日常随拍防摔壳种草封面',
    contextRefs: { contentType: 'note', profileId: 'bp1', paradigm: '桌面场景', imageMode: 'cover_only' },
  });
  const noteDone = await runner.executeTask(noteCoverTask.taskId);
  assert.equal(noteDone.status, 'done');
  assert.equal(calls.length, 1, '图文仅生成封面模式只应消耗 1 次生图');
  assert.equal(calls[0].cfg.aspectRatio, '3:4');
  assert.ok(calls[0].cfg.baseImagePath.endsWith('003.jpg'), '桌面场景应自动选末张 003.jpg 做封面垫图');
  const noteObj = store.read().graphicNotes.find((n) => n.id === noteDone.resultIds[0]);
  assert.equal(noteObj.imageMode, 'cover_only');
  assert.equal(noteObj.images.length, 3, '封面替换后仍需保留其余旧图满足 3~9 张');
  assert.ok(noteObj.images[0].startsWith('gen_note_cover_'));
  assert.deepEqual(noteObj.images.slice(1), ['001.jpg', '002.jpg'], '未生成的图必须沿用原商品旧图');

  // 3. 视频「仅生成封面」(videoMode=cover_only)：0 次图生视频、仅 1 次 9:16 封面生图，沿用原主图视频
  const mainVid = store.saveUploadedVideo('base_case.mp4', FAKE_MP4);
  service.upsertProfile({ ...bp1, mainVideo: mainVid, publishStatus: 'published', douyinProductId: '379012776055131379' });
  calls.length = 0;
  const vidCoverTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '近距离镜头细节防摔实拍视频封面',
    contextRefs: { contentType: 'video', profileId: 'bp1', paradigm: '细节特写实测', videoMode: 'cover_only' },
  });
  const vidDone = await runner.executeTask(vidCoverTask.taskId);
  assert.equal(vidDone.status, 'done');
  assert.equal(calls.length, 1, '视频仅生成封面应只调用 1 次 jimeng-gen.mjs 封面生图（0 次图生视频）');
  assert.equal(calls[0].scriptName, 'jimeng-gen.mjs');
  assert.equal(calls[0].cfg.aspectRatio, '9:16');
  assert.ok(calls[0].cfg.baseImagePath.endsWith('003.jpg'), '细节特写主题应自动优选 003.jpg 做 9:16 封面垫图');
  const vidObj = store.read().shortVideos.find((v) => v.id === vidDone.resultIds[0]);
  assert.equal(vidObj.videoMode, 'cover_only');
  assert.equal(vidObj.videoFile, mainVid, '视频文件必须沿用旧的主图视频');
  assert.ok(vidObj.coverImage.startsWith('gen_vcover_'), '封面应为新生成的 9:16 封面');
  assert.equal(store.read().queue.find((q) => q.id === vidDone.resultIds[1]).image, vidObj.coverImage);

  // 4. 视频详情页「生成封面」(regenerate_video_cover) + 恢复旧封面
  const prevCover = vidObj.coverImage;
  const regenCovTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '换一张更通透的开箱上手 9:16 封面',
    contextRefs: { mode: 'regenerate_video_cover', contentType: 'video', videoId: vidObj.id, profileId: 'bp1', paradigm: '开箱上手' },
  });
  const regenCovDone = await runner.executeTask(regenCovTask.taskId);
  assert.equal(regenCovDone.status, 'done');
  assert.equal(regenCovDone.resultLines[0].previousCoverImage, prevCover);
  const afterCov = store.read().shortVideos.find((v) => v.id === vidObj.id);
  assert.notEqual(afterCov.coverImage, prevCover);
  assert.equal(afterCov.videoFile, mainVid, '重生成封面严禁改动原视频文件');
  service.replaceShortVideoCover({ videoId: vidObj.id, newCoverImage: prevCover });
  assert.equal(store.read().shortVideos.find((v) => v.id === vidObj.id).coverImage, prevCover);

  // 5. 生成弹窗载体胶囊已去噪（图文 / 视频，无带货前缀噪音）
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(clientSrc.includes('data-modal-gen-type="note"') && clientSrc.includes('>图文</button>'));
  assert.ok(clientSrc.includes('data-modal-gen-type="video"') && clientSrc.includes('>视频</button>'));
  assert.equal(clientSrc.includes('>带货图文</button>'), false);
  assert.equal(clientSrc.includes('>带货视频</button>'), false);

  // 6. 全局弹窗极简升级与 DSH 风格多行 Composer 回归防线
  assert.ok(clientSrc.includes('max-width:min(880px,94vw)'), '主弹窗与 ⌘K 应放宽至 880px');
  assert.ok(clientSrc.includes('max-width:min(960px,94vw);height:88vh'), 'Agent 会话弹窗应放宽至 960px/88vh');
  assert.ok(clientSrc.includes('max-width:min(500px,92vw)'), '配额弹窗应升级为 500px');
  assert.equal(clientSrc.includes('animation:ea-fade-in'), false, '遮罩不得带重播入场动画，避免点击选项闪烁');
  assert.equal(clientSrc.includes('animation:ea-modal-in'), false, '弹窗不得带重播入场动画，避免点击选项闪烁');
  assert.ok(clientSrc.includes('<textarea id="eaTaskPromptInput" class="ea-composer-input"'), '重任务弹窗应使用多行 Composer 卡片');
  assert.equal(clientSrc.includes('<textarea id="eaBotInput"'), false, '全局指令助手已移除');
  assert.equal(clientSrc.includes('<input id="eaTaskPromptInput"'), false, '严禁回退为单行截断 input');
  assert.equal(clientSrc.includes('id="eaOpenBotFab"'), false, '右下角助手按钮已替换为队列入口');
  assert.equal(clientSrc.includes('id="eaToggleTaskAdv"'), false, '底栏工具栏应直接单行平铺，取消按需展开抽屉');
  assert.equal(clientSrc.includes('Enter 执行 · Shift+Enter 换行'), false, '去掉多余快捷键提示文案');
  assert.equal(clientSrc.includes('SOP\''), false, 'Skill 文案应精简去掉 SOP 后缀');
  assert.ok(clientSrc.includes('商品: '), '生图弹窗应保留精简的目标商品胶囊');
  assert.equal(clientSrc.includes('爆款记忆:') || clientSrc.includes('避坑记忆:'), false, '旧冗余胶囊前缀应彻底清除');
  assert.ok(clientSrc.includes('id="eaToggleTaskLogs"'), '执行日志应支持默认折叠按需展开');
  assert.ok(clientSrc.includes('id="eaOpenQueueFab"'), '右下角应提供全局任务队列入口');
  assert.ok(clientSrc.includes('className: \'ea-live-rail\''), 'Agent 会话弹窗应采用单行紧凑进度条');
  assert.ok(clientSrc.includes('class="ea-quota-grid"'), '配额弹窗应采用 2x2 清晰网格');
  assert.ok(clientSrc.includes('e.isComposing || e.keyCode === 229'), '键盘 Enter/Esc 必须防中文输入法误触');
});

test('产物生成 5 步预期链路对齐：卖点唯一源头 → 商品侧 + 卖点推人群(缓存/失效) → 场景/话题内容全产物 → 人群一致性硬约束', async () => {
  const {
    buildTemplateDraft,
    checkAudienceConsistency,
    deriveAudienceFromSellingPoints,
    planGraphicNoteSet,
    planMainImageSet,
    planShortVideo,
    resolveSellingPoints,
  } = await import('../core/drafting.mjs');

  const FAKE_MP4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x55)]);
  const jimengCalls = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    jimengCalls.push({ scriptName, cfg });
    if (scriptName === 'jimeng-gen.mjs') {
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return {
        ok: true,
        mode: 'jimeng_protocol',
        modelName: 'Seedream 5.5',
        resolution: '2k',
        outputPath: cfg.outputPath,
        outputFilename: cfg.outputFilename,
      };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  // 1. 卖点提取 + 商品侧产物强锚定卖点（严禁硬编码虚假材质「拜耳TPU」）
  const bp1 = store.read().baseProfiles.find((p) => p.id === 'bp1');
  const mainVid = store.saveUploadedVideo('base_drop.mp4', FAKE_MP4);
  const updatedBp = service.upsertProfile({
    ...bp1,
    mainVideo: mainVid,
    publishStatus: 'published',
    douyinProductId: '379012776055131379',
    sellingPoints: ['四角气囊防摔', '镜头全包防护'],
  });
  assert.deepEqual(resolveSellingPoints(updatedBp), ['四角气囊防摔', '镜头全包防护']);

  const tmpl = buildTemplateDraft({ profile: updatedBp, skuBind: '高透经典版' });
  assert.ok(tmpl.title.includes('四角气囊防摔') || tmpl.title.includes('镜头全包防护'), '商品卡标题必须围绕真实卖点生成');
  assert.equal(tmpl.title.includes('拜耳'), false, '严禁硬编码杜撰未标注的拜耳材质');

  const cardPlan = await planMainImageSet({ profile: updatedBp, skuBind: '高透经典版' });
  assert.ok(cardPlan.title.includes('防摔') || cardPlan.title.includes('镜头'), '主图策划标题须命中真实卖点');
  assert.ok(cardPlan.items[0].overlayCopy.includes('四角气囊防摔'), '主图文案须围绕卖点展开');

  // 2. 人群分析：由卖点直接推导（含 evidenceMap / usageScenes / interestTopics）
  const aud1 = await deriveAudienceFromSellingPoints({ profile: updatedBp });
  assert.ok(aud1.coreAudience.includes('防护') || aud1.coreAudience.includes('手滑'), '防摔+镜头防护卖点应推导出重防护/易手滑人群');
  assert.ok(aud1.evidenceMap.length >= 2, '每个卖点均须有对应的人群支撑依据');
  assert.ok(aud1.usageScenes.length >= 2, '须推导具体使用场景');
  assert.ok(aud1.interestTopics.length >= 3, '须推导人群感兴趣话题');

  // 3. 编排层：图文与视频先后生成，共享同一份 BaseProfile.audienceProfile 锚点，且视频封面文案与脚本联动
  const noteTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: { contentType: 'note', profileId: 'bp1', paradigm: '桌面场景', imageMode: 'cover_only' },
  });
  const noteDone = await runner.executeTask(noteTask.taskId);
  assert.equal(noteDone.status, 'done');
  const cachedProfile = store.read().baseProfiles.find((p) => p.id === 'bp1');
  assert.ok(cachedProfile.audienceProfile && cachedProfile.audienceProfile.coreAudience === aud1.coreAudience, '推导的人群画像应自动缓存至商品档案');

  const noteObj = store.read().graphicNotes.find((n) => n.id === noteDone.resultIds[0]);
  assert.equal(noteObj.targetAudience, aud1.coreAudience, '图文须锁定卖点推导人群');
  assert.ok(noteObj.usageScene && aud1.usageScenes.includes(noteObj.usageScene), '图文须基于人群使用场景生成');
  assert.ok(noteObj.hashtags.some((t) => aud1.interestTopics.includes(t)), '图文标签须优先来自人群兴趣话题');
  assert.equal(noteObj.body.includes('工位'), false, '即便选用桌面场景表达形式，也不得强行偏移到与防摔卖点无关的工位模板');

  const vidTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: { contentType: 'video', profileId: 'bp1', paradigm: '开箱上手', videoMode: 'cover_only' },
  });
  const vidDone = await runner.executeTask(vidTask.taskId);
  assert.equal(vidDone.status, 'done');
  const vidObj = store.read().shortVideos.find((v) => v.id === vidDone.resultIds[0]);
  assert.equal(vidObj.targetAudience, noteObj.targetAudience, '跨载体图文与视频必须锁定同一目标人群');
  assert.ok(vidObj.coverCopy && vidObj.coverCopy.length >= 4, '视频须产出与人群/卖点对齐的封面短标');
  const vidCoverCall = jimengCalls.find((c) => c.cfg.aspectRatio === '9:16');
  assert.ok(vidCoverCall && vidCoverCall.cfg.imagePrompt.includes(vidObj.coverCopy), '视频封面生图提示词须联动使用策划出的 coverCopy');
  assert.ok(vidDone.logs.some((l) => l.msg.includes('缓存复用')), '二次生成同一商品内容应复用缓存的人群锚点');

  // 4. 修改卖点 → 缓存人群自动失效并重新推导为新人群
  const matteBp = service.upsertProfile({
    ...cachedProfile,
    sellingPoints: ['细磨砂防指纹', '防手汗亲肤'],
  });
  assert.equal(matteBp.audienceProfile, null, '编辑卖点后旧人群缓存必须自动失效');
  const aud2 = await deriveAudienceFromSellingPoints({ profile: matteBp });
  assert.ok(aud2.coreAudience.includes('手汗') || aud2.coreAudience.includes('手感'), '新卖点应推导出重手感防手汗人群');
  assert.notEqual(aud2.coreAudience, aud1.coreAudience);

  // 5. 人群一致性硬约束：拦截人群偏移输出与虚假磁吸漂移
  const driftCheck = checkAudienceConsistency({
    audienceProfile: aud1,
    sellingPoints: ['四角气囊防摔', '镜头全包防护'],
    title: '周末露营野餐咖啡机好物推荐',
    body: '户外喝手冲咖啡真的太治愈了',
    hashtags: ['露营装备', '手冲咖啡'],
    isMagSafe: false,
  });
  assert.equal(driftCheck.ok, false, '完全偏离卖点与人群的内容必须被一致性硬锁拦截');

  const magDriftCheck = checkAudienceConsistency({
    audienceProfile: aud1,
    sellingPoints: ['四角气囊防摔'],
    title: 'MagSafe磁吸防摔壳实拍',
    body: '磁吸充电很方便',
    hashtags: ['防摔实测'],
    isMagSafe: false,
  });
  assert.equal(magDriftCheck.ok, false, '无磁吸商品提及磁吸必须判定为人群/卖点偏移');

  // 模拟 LLM 返回跑偏 JSON，验证 planGraphicNoteSet / planShortVideo 自动拦截并回退到对齐人群产物
  const fakeDriftedDshCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-fast' }) };
      if (key === 'llm') {
        return {
          async prepareCall() {
            return {
              config: {},
              async *stream() {
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    alignedAudience: '露营美食博主',
                    usedScene: '野外烧烤',
                    title: '周末露营野餐手冲咖啡机分享',
                    coverCopy: '露营必带咖啡',
                    body: '周末去草坪露营煮一壶手冲咖啡太治愈了，大家快冲吧。',
                    hashtags: ['露营装备', '手冲咖啡'],
                    videoPrompt: '露营烧烤场景展示',
                    items: [{ index: 0, imageType: '封面', overlayCopy: '露营咖啡', imagePrompt: '露营草坪手冲咖啡画面' }],
                  }),
                };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const guardedNote = await planGraphicNoteSet({
    dshCtx: fakeDriftedDshCtx,
    profile: updatedBp,
    audienceProfile: aud1,
    imageMode: 'reuse_set',
  });
  assert.ok(guardedNote.fallbackReason.includes('人群偏移'), '跑偏的图文 LLM 输出应被拦截并记录原因');
  assert.equal(guardedNote.title.includes('露营'), false, '被拦截后不得采用跑偏标题');
  assert.equal(guardedNote.targetAudience, aud1.coreAudience, '回退产物须严格锁定卖点推导的目标人群');
  assert.equal(guardedNote.usageScene, aud1.usageScenes[0], '回退图文须绑定目标人群使用场景元数据');
  assert.ok(
    guardedNote.body.includes(aud1.usageScenes[0]) || /日常单手刷手机|对镜拍穿搭|出差通勤|工位桌搭|窝沙发刷手机|平时出门/.test(guardedNote.body),
    '回退正文须自然口语化切入目标人群使用场景（不得生硬拼接拍摄布景名）',
  );

  const guardedVideo = await planShortVideo({
    dshCtx: fakeDriftedDshCtx,
    profile: updatedBp,
    audienceProfile: aud1,
    videoMode: 'cover_only',
  });
  assert.ok(guardedVideo.fallbackReason.includes('人群偏移'), '跑偏的视频 LLM 输出应被拦截并记录原因');
  assert.equal(guardedVideo.title.includes('露营'), false, '被拦截后不得采用跑偏标题');
});

test('即梦协议直连无水印原图(rwm) + 取消「0积分生成」+ 纯文生图与 9:16 画幅回归防线', () => {
  const genSrc = readScriptSource('jimeng-gen.mjs');
  const vidSrc = readScriptSource('jimeng-video-gen.mjs');
  const metaSrc = readScriptSource('jimeng-meta.mjs');
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');

  // 1. 无水印原图下载：读取 WATERMARK_SETTING 并调用 /mweb/v1/get_local_item_list + rwm
  assert.ok(genSrc.includes('WATERMARK_SETTING'), 'jimeng-gen.mjs 须读取页面无水印设置');
  assert.ok(genSrc.includes('/mweb/v1/get_local_item_list') && genSrc.includes("use_commerce_benefits_type: 'rwm'"), 'jimeng-gen.mjs 须通过 get_local_item_list(rwm) 拉取无水印原图');
  assert.ok(genSrc.includes('cand?.image_url || cand?.url'), 'extractHistoryItems 须优先解析 image_url');
  assert.ok(vidSrc.includes('/mweb/v1/get_local_item_list') && vidSrc.includes("use_commerce_benefits_type: 'rwm'"), 'jimeng-video-gen.mjs 须通过 get_local_item_list(rwm) 拉取无水印视频');

  // 2. 生图默认恢复「0积分畅用」（带扣费熔断），仅用户显式切换标准积分才扣费
  assert.ok(genSrc.includes('CONFIG.enableUnlimited !== undefined ? Boolean(CONFIG.enableUnlimited) : true') && genSrc.includes('enable_unlimited: enableUnlimited') && genSrc.includes('PROTOCOL_SUBMITTED_HID'), 'jimeng-gen.mjs 须默认开启 0积分畅用并防提交后降级重提');
  assert.ok(vidSrc.includes('enable_unlimited: Boolean(enableUnlimited || /_vision$/i.test(picked.modelKey))'), 'jimeng-video-gen.mjs 须按 VIP 模型支持 0 积分畅用，非 VIP 模型默认关闭');
  assert.ok(metaSrc.includes('unlimitedImage: true') && metaSrc.includes('unlimitedVideo: true') && metaSrc.includes("defaultRes = '1.5k'"), 'jimeng-meta.mjs 须默认开启 0积分畅用且默认 1.5k');
  assert.ok(clientSrc.includes('id="eaCfgImgUnlimited"') && clientSrc.includes('0积分畅用'), '前端配置弹窗须提供即梦生图 0积分畅用计费切换');

  // 3. 9:16 竖屏封面画幅 + 纯文生图生成空场景图协议支持
  assert.ok(genSrc.includes("normAr === '9:16'") && genSrc.includes("rawAr === '9:16'"), 'jimeng-gen.mjs 须支持 9:16 视频封面比例');
  assert.ok(genSrc.includes("componentGenType = 'generate'") && genSrc.includes('isTextToImg'), 'jimeng-gen.mjs 须支持无底图纯文生图生成产品使用场景图');
});

test('卖点文案一次性产出 + 赛马榜卖点文案落库 + 只加文案/只加文案和背景 + 三载体从已生成文案选用', async () => {
  const seenImagePrompts = [];
  const { store, service, runner, selectorsStore } = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-gen.mjs') {
      seenImagePrompts.push({ aspectRatio: cfg.aspectRatio, prompt: cfg.imagePrompt });
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return {
        ok: true,
        mode: 'jimeng_protocol',
        modelName: 'Seedream 5.5',
        resolution: '1.5k',
        outputPath: cfg.outputPath,
        outputFilename: cfg.outputFilename,
      };
    }
    return { ok: true };
  });

  // 给 bp1 准备主图视频用于验证视频仅生封面模式
  store.ensureDirs();
  const fakeMp4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x42)]);
  fs.writeFileSync(path.join(store.uploadsDir, 'bp1_main.mp4'), fakeMp4);
  const bp1Init = store.read().baseProfiles.find((p) => p.id === 'bp1');
  service.upsertProfile({
    ...bp1Init,
    shortTitle: 'iPhone 18promax透明手机壳',
    sellingPoints: ['防摔', '高透'],
    mainVideo: 'bp1_main.mp4',
  });

  // 1. 通过 HTTP 路由测试生成、修改、删除、恢复卖点文案包
  const { createHttpHandler } = await import('../core/http-handler.mjs');
  const http = await import('node:http');
  const handler = createHttpHandler({
    service,
    store,
    selectorsStore,
    runner,
  });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/ecom-autopilot`;

  try {
    const genRes = await fetch(`${baseUrl}/copy-packs/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        profileId: 'bp1',
        product: 'iPhone 18promax透明手机壳',
        sellingPoints: ['防摔', '高透'],
      }),
    });
    assert.equal(genRes.status, 200);
    const genJson = await genRes.json();
    assert.equal(genJson.ok, true);
    const pack = genJson.data;

    // 校验严格 JSON Schema 字段与数量要求
    assert.equal(pack.product, 'iPhone 18promax透明手机壳');
    assert.deepEqual(pack.selling_points, ['防摔', '高透']);
    assert.equal(pack.selling_point_analysis.length, 2);
    assert.equal(pack.selling_point_analysis[0].id, 'sp1');
    assert.equal(pack.selling_point_analysis[0].point, '防摔');
    assert.ok(pack.selling_point_analysis[0].pain_point.length > 0);
    assert.ok(pack.product_card.title.length >= 8);
    assert.ok(pack.product_card.main_image_copy.headline.length > 0 && pack.product_card.main_image_copy.headline.length <= 12);
    assert.ok(pack.product_card.main_image_copy.subline.length > 0 && pack.product_card.main_image_copy.subline.length <= 16);
    assert.ok(pack.target_audience.profile.length > 0);
    assert.ok(pack.target_audience.traits.length >= 1);
    assert.ok(pack.target_audience.traits.every((tr) => Array.isArray(tr.supported_by) && tr.supported_by.length >= 1));
    assert.ok(pack.scenes.length >= 3 && pack.scenes.length <= 5, 'scenes 须为 3-5 个');
    assert.ok(pack.topics.length >= 5 && pack.topics.length <= 8, 'topics 须为 5-8 个');
    assert.ok(pack.content_assets.length >= 4 && pack.content_assets.length <= 6, 'content_assets 须为 4-6 条');
    const noteAssets = pack.content_assets.filter((a) => a.type === '图文');
    const videoAssets = pack.content_assets.filter((a) => a.type === '视频');
    assert.ok(noteAssets.length >= 1 && videoAssets.length >= 1, 'content_assets 必须同时覆盖图文与视频');
    const sceneIds = new Set(pack.scenes.map((s) => s.id));
    const topicIds = new Set(pack.topics.map((t) => t.id));
    for (const ca of pack.content_assets) {
      assert.ok(ca.tags.length >= 8 && ca.tags.length <= 12, `每条内容标签须 8-12 个，实际 ${ca.tags.length}`);
      assert.ok(sceneIds.has(ca.related_scene_id), 'related_scene_id 必须关联到 scenes');
      assert.ok(topicIds.has(ca.related_topic_id), 'related_topic_id 必须关联到 topics');
    }
    assert.equal(store.read().copyPacks.length, 1, '卖点文案包须落库到 copyPacks');

    // 原地编辑标题 & 撤销删除验证
    const customCardTitle = 'iPhone18ProMax高透防摔透明保护壳 实拍定制标题';
    const patchRes = await fetch(`${baseUrl}/copy-packs/${encodeURIComponent(pack.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        product_card: {
          title: customCardTitle,
          main_image_copy: { headline: '防摔高透实拍', subline: '还原裸机透亮手感' },
        },
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()).data;
    assert.equal(patched.product_card.title, customCardTitle);

    const delRes = await fetch(`${baseUrl}/copy-packs/${encodeURIComponent(pack.id)}`, { method: 'DELETE' });
    const delJson = await delRes.json();
    assert.equal(store.read().copyPacks.length, 0);
    const restoreRes = await fetch(`${baseUrl}/copy-packs/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ item: delJson.data.removed, index: delJson.data.index }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(store.read().copyPacks.length, 1);

    // 2. 商品卡选用已生成卖点文案 + 「只加文案」vs「只加文案和背景」
    seenImagePrompts.length = 0;
    const cardOnlyTask = service.dispatchTask({
      command: 'generate_image',
      prompt: '选用卖点文案只加文案生成首图',
      contextRefs: {
        profileId: 'bp1',
        contentType: 'card',
        imageScope: 'first',
        imageEditMode: 'copy_only',
        copyPackId: pack.id,
      },
    });
    const cardOnlyDone = await runner.executeTask(cardOnlyTask.taskId);
    assert.equal(cardOnlyDone.status, 'done');
    const createdCardQ = store.read().queue.find((q) => q.id === cardOnlyDone.resultIds[1]);
    assert.equal(createdCardQ.title, customCardTitle, '商品卡须精确采用选中的卖点文案标题');
    assert.ok(seenImagePrompts[0].prompt.includes('防摔高透实拍'), '首图提示词须锁定主图主文案');
    assert.ok(seenImagePrompts[0].prompt.includes('完整保留原图真实实拍背景'), 'copy_only 须锁定原图背景不变');

    // 「只加文案和背景」模式对比
    seenImagePrompts.length = 0;
    const pickedNote = noteAssets[0];
    const noteBgTask = service.dispatchTask({
      command: 'generate_image',
      prompt: '选用卖点文案并重绘生活背景生成图文封面',
      contextRefs: {
        profileId: 'bp1',
        contentType: 'note',
        imageMode: 'cover_only',
        imageEditMode: 'copy_and_bg',
        copyPackId: pack.id,
        copyAssetId: pickedNote.id,
      },
    });
    const noteBgDone = await runner.executeTask(noteBgTask.taskId);
    assert.equal(noteBgDone.status, 'done');
    const createdNote = store.read().graphicNotes.find((n) => n.id === noteBgDone.resultIds[0]);
    assert.equal(createdNote.title, pickedNote.title, '图文须精确采用选中的卖点文案标题');
    assert.equal(createdNote.body, pickedNote.description, '图文须精确采用选中的卖点文案描述');
    assert.equal(createdNote.hashtags.length, pickedNote.tags.length, '图文须完整保留 8-12 个标签');
    assert.ok(seenImagePrompts[0].prompt.includes('重绘为真实手机实拍背景'), 'copy_and_bg 须包含按场景重绘真实背景指令');
    assert.ok(seenImagePrompts[0].prompt.includes(pickedNote.cover_copy), '图文封面提示词须包含选中封面文案');

    // 3. 视频选用已生成卖点文案 + 「只加文案和背景」9:16 封面
    seenImagePrompts.length = 0;
    const pickedVideo = videoAssets[0];
    const videoBgTask = service.dispatchTask({
      command: 'generate_image',
      prompt: '选用视频卖点文案生成9:16封面',
      contextRefs: {
        profileId: 'bp1',
        contentType: 'video',
        videoMode: 'cover_only',
        imageEditMode: 'copy_and_bg',
        copyPackId: pack.id,
        copyAssetId: pickedVideo.id,
      },
    });
    const videoBgDone = await runner.executeTask(videoBgTask.taskId);
    assert.equal(videoBgDone.status, 'done');
    const createdVideo = store.read().shortVideos.find((v) => v.id === videoBgDone.resultIds[0]);
    assert.equal(createdVideo.title, pickedVideo.title, '视频须精确采用选中的卖点文案标题');
    assert.equal(createdVideo.body, pickedVideo.description, '视频须精确采用选中的卖点文案描述');
    assert.equal(createdVideo.coverCopy, pickedVideo.cover_copy, '视频须精确采用选中的封面文案');
    assert.equal(createdVideo.hashtags.length, pickedVideo.tags.length, '视频须完整保留 8-12 个标签');
    assert.equal(seenImagePrompts[0].aspectRatio, '9:16');
    assert.ok(seenImagePrompts[0].prompt.includes('重绘为真实手机实拍背景'), '视频封面 copy_and_bg 须包含重绘背景指令');

    // 4. UI 回归标记检查（档案/案例统一卡片 + 统一复刻窗口）
    const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
    assert.ok(clientSrc.includes("assetsSubTab: 'media'") && clientSrc.includes('data-replicate-profile=') && clientSrc.includes('class="ea-rep-grid"'), '知识库须默认进 Live 素材资产池，统一使用复刻窗口');
    assert.equal(clientSrc.includes('data-assets-sub="topics"'), false, '全局已移除选题二级页签');
    assert.equal(clientSrc.includes('data-fission-profile='), false, '产品档案行与商品详情顶栏须彻底移除旧版重复「生成」按钮');
    assert.equal(clientSrc.includes('function renderCopyDetail('), false, 'v5.1 已清理不可达旧卖点文案详情死视图');
    assert.ok(clientSrc.includes('id="eaImageEditModeSelect"') && clientSrc.includes('只加文案和背景'), '弹窗高级模式须支持选择「只加文案」或「只加文案和背景」');
    assert.ok(clientSrc.includes('data-modal-pick-scene=') && clientSrc.includes('id="eaModalUploadSceneBtn"'), '生成弹窗须支持缩略图直选实拍场景与弹窗内直接上传场景');

    // 5. 违禁词序数防误伤 + 大模型完整输出防回退验证（模拟真实预期 JSON）
    const { checkBannedWords } = await import('../core/guards.mjs');
    const { generateSellingPointCopyPack } = await import('../core/drafting.mjs');
    assert.equal(checkBannedWords('新机到手第一天，我劝你别裸奔').ok, true, '日常序数「第一天」不得被违禁词误伤');
    assert.equal(checkBannedWords('全网第一防摔壳').ok, false, '广告法极限词「全网第一」仍须严格拦截');
    assert.equal(checkBannedWords('行业第一手机壳').ok, false, '广告法极限词「第一」仍须严格拦截');

    const expectedLlmJson = {
      selling_point_analysis: [
        { id: 'sp1', point: '防摔', pain_point: '旗舰机价格高，碎屏/磕碰维修成本贵，日常手滑脱手风险大' },
        { id: 'sp2', point: '高透', pain_point: '普通透明壳雾蒙蒙、遮挡原机色泽，买新配色的钱像白花，裸机质感被藏住' },
      ],
      product_card: {
        title: 'iPhone18ProMax透明手机壳 防摔保护套 高透裸机感',
        main_image_copy: { headline: '摔得起，透得亮', subline: '防摔护机，高透露原色' },
      },
      target_audience: {
        profile: '20-35岁刚入手iPhone 18 Pro Max的学生与职场人，重视新机颜值，对摔机维修成本敏感',
        traits: [
          { trait: '刚购入高价旗舰机，对碎屏维修成本敏感', supported_by: ['sp1'] },
          { trait: '在意裸机颜值，希望展示新配色和原机质感', supported_by: ['sp2'] },
        ],
      },
      scenes: [
        { id: 'sc1', scene: '通勤挤地铁、边走边回消息，手机频繁脱手落地' },
        { id: 'sc2', scene: '新机到手拍照晒配色、桌搭出镜，希望壳不遮挡原机颜色' },
        { id: 'sc3', scene: '周末出游边走边拍，手机在口袋和手持间频繁切换' },
      ],
      topics: [
        { id: 'tp1', topic: '新机开箱晒配色' },
        { id: 'tp2', topic: '透明壳发黄踩雷吐槽' },
        { id: 'tp3', topic: '裸机手感与颜值党' },
        { id: 'tp4', topic: '旗舰机维修费劝退' },
        { id: 'tp5', topic: 'iPhone桌搭与拍照' },
        { id: 'tp6', topic: '通勤打工人好物' },
      ],
      content_assets: [
        {
          id: 'c1', type: '图文',
          title: '新机到手第一天，我劝你别裸奔',
          cover_copy: '裸机一时爽，摔机两行泪',
          description: '通勤挤地铁、单手回消息，手机脱手就在一瞬间。旗舰机换屏动辄上千，不如给iPhone 18 Pro Max套上防摔透明壳。',
          tags: ['iPhone18ProMax', '手机壳', '透明手机壳', '防摔手机壳', '新机开箱', '通勤好物', '手机维修', '手滑党', '裸机手感', '数码好物'],
          related_scene_id: 'sc1', related_topic_id: 'tp4',
        },
        {
          id: 'c2', type: '图文',
          title: '买了新配色，别让手机壳把它藏起来',
          cover_copy: '高透壳身，原色直出',
          description: '高透壳身通透清澈，装机后依旧透出原机色泽和logo；防摔结构护住边角，好看和安心可以兼得。',
          tags: ['iPhone18ProMax', '新配色', '透明手机壳', '高透手机壳', '裸机质感', '桌搭', '开箱晒机', '手机壳推荐', '颜值好物'],
          related_scene_id: 'sc2', related_topic_id: 'tp3',
        },
        {
          id: 'c3', type: '视频',
          title: '手滑党通勤实录：手机是这样摔出去的',
          cover_copy: '3个脱手瞬间，你中几个',
          description: '地铁闸机前掏手机、边走边回消息、下车起身手机滑出裤兜——还原手滑党三个高频脱手场景。',
          tags: ['手滑党', '防摔手机壳', '通勤日常', 'iPhone18ProMax', '透明手机壳', '手机保护', '打工人日常', '手机壳', '好物分享', '数码好物'],
          related_scene_id: 'sc1', related_topic_id: 'tp6',
        },
        {
          id: 'c4', type: '视频',
          title: 'iPhone 18 Pro Max开箱：套上壳也要露出新配色',
          cover_copy: '开箱装壳，原色一点不挡',
          description: '新机开箱全流程对比装机前后，壳身通透、边角防摔结构给贵重旗舰多一层安心。',
          tags: ['iPhone18ProMax', '开箱视频', '新配色', '透明手机壳', '高透', '防摔', '数码开箱', '晒新机', '手机壳分享'],
          related_scene_id: 'sc2', related_topic_id: 'tp1',
        },
      ],
    };
    const mockCopyLlmCtx = {
      get(key) {
        if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
        if (key === 'llm') {
          return {
            async prepareCall() {
              return {
                config: {},
                async *stream() {
                  yield { type: 'text-delta', text: JSON.stringify(expectedLlmJson) };
                },
              };
            },
          };
        }
        return null;
      },
    };
    const llmPack = await generateSellingPointCopyPack({
      dshCtx: mockCopyLlmCtx,
      product: 'iPhone 18promax透明手机壳',
      sellingPoints: ['防摔', '高透'],
    });
    assert.equal(llmPack.engine, 'dsh-copy-llm (deepseek-chat)', '大模型返回预期 JSON 时必须采用模型结果而非回退模板');
    assert.equal(llmPack.product_card.main_image_copy.headline, '摔得起，透得亮');
    assert.equal(llmPack.content_assets[0].title, '新机到手第一天，我劝你别裸奔', '「第一天」标题须完整保留');
    assert.equal(llmPack.content_assets.length, 4);

    // 6. 原地重新生成（传 id）更新现有包而非重复新增
    const beforeLen = store.read().copyPacks.length;
    const regenPack = await runner.generateCopyPack({
      id: pack.id,
      profileId: 'bp1',
      product: 'iPhone 18promax透明手机壳',
      sellingPoints: ['防摔', '高透'],
    });
    assert.equal(regenPack.id, pack.id);
    assert.equal(store.read().copyPacks.length, beforeLen, '详情页原地重新生成不得产生重复文案包');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('禁掩膜遮挡 + 只要≥1张成功即成功(未生成返回失败) + 只加文案勾选即梦「保留背景」', async () => {
  // 1. 源码与配置防回归：彻底清除 padPreclean / preclean_pad.py，且协议+DOM 均接入「保留背景」(opaque)
  assert.equal(fs.existsSync('/Users/cz/.dsh/ecom-autopilot/plugin/scripts/preclean_pad.py'), false, '必须彻底删除 preclean_pad.py 掩膜脚本');
  const genSrc = readScriptSource('jimeng-gen.mjs');
  assert.equal(genSrc.includes('applyPadPreclean'), false, 'jimeng-gen.mjs 严禁残留 applyPadPreclean 掩膜预处理');
  assert.equal(genSrc.includes('padPreclean'), false, 'jimeng-gen.mjs 严禁引导 Agent 执行 padPreclean');
  assert.ok(genSrc.includes("background: backgroundValue") && genSrc.includes("'opaque'"), '协议直连须支持「保留背景」(background: opaque)');
  assert.ok(genSrc.includes('selectJimengBackgroundOption') && genSrc.includes("'保留背景'"), 'DOM 兜底须支持点击勾选即梦「保留背景」');
  const selJson = JSON.parse(fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/data/selectors.json', 'utf8'));
  assert.equal(selJson.jimeng.padPreclean, undefined, 'selectors.json 严禁残留 padPreclean 掩膜配置');

  // 2. 商品卡 3 张主图：仅第 2 张成功，第 1、3 张审核失败(CONTENT_REJECTED) → 整体成功，未生成的返回失败明细
  const seenModes = [];
  let callIdx = 0;
  const env1 = makeEnv(async (scriptName, cfg) => {
    assert.equal(scriptName, 'jimeng-gen.mjs');
    seenModes.push(cfg.imageEditMode);
    callIdx += 1;
    if (callIdx === 2) {
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return {
        ok: true,
        mode: 'jimeng_protocol',
        modelName: 'Seedream 5.5',
        resolution: '1.5k',
        background: cfg.imageEditMode === 'copy_only' ? 'opaque' : 'auto',
        outputPath: cfg.outputPath,
        outputFilename: cfg.outputFilename,
      };
    }
    return {
      ok: false,
      code: 'CONTENT_REJECTED',
      stage: 'jimeng_content_review',
      reason: `即梦内容审核拒绝第 ${callIdx} 张原图（fail_code=2039）`,
    };
  });

  const partialTask = env1.service.dispatchTask({
    command: 'generate_image',
    prompt: '测试部分成功与只加文案保留背景',
    contextRefs: { profileId: 'bp1', imageScope: 'all', imageEditMode: 'copy_only' },
  });
  const partialDone = await env1.runner.executeTask(partialTask.taskId);
  assert.equal(partialDone.status, 'done', '多图生图只要有 1 张成功就算成功');
  assert.deepEqual(seenModes, ['copy_only', 'copy_only', 'copy_only'], 'runner 须透传 imageEditMode=copy_only');
  const subProfile = env1.store.read().baseProfiles.find((p) => p.id === partialDone.resultIds[0]);
  assert.equal(subProfile.mainImages.length, 3, '商品卡全部生图时，失败槽位须原位沿用原图避免空缺');
  assert.equal(subProfile.mainImages[0], '001.jpg', '第 1 张失败须原位沿用原图 001.jpg');
  assert.ok(subProfile.mainImages[1].startsWith('gen_'), '第 2 张成功须使用新生成主图');
  assert.equal(subProfile.mainImages[2], '003.jpg', '第 3 张失败须原位沿用原图 003.jpg');
  const failedLines = partialDone.resultLines.filter((l) => l.ok === false);
  const okLines = partialDone.resultLines.filter((l) => l.ok === true);
  assert.equal(failedLines.length, 2, '2 张未生成图片必须明确返回失败明细');
  assert.ok(failedLines.every((l) => l.status.includes('已沿用原图')), '失败明细须告知已原位沿用原图');
  assert.equal(okLines.length, 1, '1 条成功副卡落库明细');

  // 3. 商品卡 3 张主图全部 CONTENT_REJECTED → 直接返回 failed（绝不 needs_fallback 触发掩膜重画）
  const env2 = makeEnv(async () => ({
    ok: false,
    code: 'CONTENT_REJECTED',
    stage: 'jimeng_content_review',
    reason: '即梦内容审核拒绝该原图（fail_code=2039）',
  }));
  const profilesBefore = env2.store.read().baseProfiles.length;
  const allFailTask = env2.service.dispatchTask({
    command: 'generate_image',
    prompt: '全部审核拒绝场景',
    contextRefs: { profileId: 'bp1', imageScope: 'all', imageEditMode: 'copy_and_bg' },
  });
  const allFailDone = await env2.runner.executeTask(allFailTask.taskId);
  assert.equal(allFailDone.status, 'failed', '0 张生成成功时必须返回 failed 而非 needs_fallback');
  assert.equal(allFailDone.resultLines.filter((l) => l.ok === false).length, 3);
  assert.equal(env2.store.read().baseProfiles.length, profilesBefore, '全部失败时不得创建空副卡');

  // 4. 单图任务（imageScope=first）遇 CONTENT_REJECTED → 直接返回 failed（绝不触发 Agent 掩膜）
  const singleFailTask = env2.service.dispatchTask({
    command: 'generate_image',
    prompt: '单图审核拒绝场景',
    contextRefs: { profileId: 'bp1', imageScope: 'first', imageEditMode: 'copy_only' },
  });
  const singleFailDone = await env2.runner.executeTask(singleFailTask.taskId);
  assert.equal(singleFailDone.status, 'failed', '单图审核拒绝必须直接 failed，严禁进入 needs_fallback 掩膜重画');

  // 5. 带货图文多图（ai_ugc）：1 张成功 + 2 张失败 → 整体 done，返回失败明细并保持 ≥3 张组图硬锁
  let noteCall = 0;
  const env3 = makeEnv(async (scriptName, cfg) => {
    assert.equal(scriptName, 'jimeng-gen.mjs');
    assert.equal(cfg.imageEditMode, 'copy_only');
    noteCall += 1;
    if (noteCall === 1) {
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return {
        ok: true,
        mode: 'jimeng_protocol',
        modelName: 'Seedream 5.5',
        resolution: '1.5k',
        background: 'opaque',
        outputPath: cfg.outputPath,
        outputFilename: cfg.outputFilename,
      };
    }
    return {
      ok: false,
      code: 'CONTENT_REJECTED',
      stage: 'jimeng_content_review',
      reason: `图文第 ${noteCall} 张审核未通过`,
    };
  });
  const notePartialTask = env3.service.dispatchTask({
    command: 'generate_image',
    prompt: '图文部分成功测试',
    contextRefs: { profileId: 'bp1', contentType: 'note', imageMode: 'ai_ugc', noteImageCount: 3, imageEditMode: 'copy_only' },
  });
  const notePartialDone = await env3.runner.executeTask(notePartialTask.taskId);
  assert.equal(notePartialDone.status, 'done', '图文多图只要 ≥1 张生成成功即算成功');
  assert.equal(notePartialDone.resultLines.filter((l) => l.ok === false).length, 2, '图文 2 张未生成图片须返回失败明细');
  const savedNote = env3.store.read().graphicNotes.find((n) => n.id === notePartialDone.resultIds[0]);
  assert.equal(savedNote.images.length, 3, '图文全部生图时失败槽位须原位沿用原图，数量完整无空缺');
  assert.ok(savedNote.images[0].startsWith('gen_note_'), '第 1 张成功须使用新生成图文配图');
  assert.equal(savedNote.images[1], '002.jpg', '第 2 张失败须原位沿用原图 002.jpg');
  assert.equal(savedNote.images[2], '003.jpg', '第 3 张失败须原位沿用原图 003.jpg');
});

test('生图提示词高权重分层结构：主体锁死 → 扩画布落位 → 背景重绘/保留 → 杂志风专业排版', async () => {
  const { planGraphicNoteSet, buildVideoCoverPrompt } = await import('../core/drafting.mjs');
  const { store } = makeEnv();
  const bp1 = store.read().baseProfiles.find((p) => p.id === 'bp1');
  const mockPack = {
    id: 'cp_order_test',
    product: 'iPhone 18promax透明手机壳',
    selling_points: ['防摔', '高透'],
    product_card: {
      title: 'iPhone18ProMax透明手机壳 防摔保护套 高透裸机感',
      main_image_copy: { headline: '摔得起，透得亮', subline: '防摔护机，高透露原色' },
    },
    target_audience: { profile: '20-35岁职场人与学生', traits: [{ trait: '重防护', supported_by: ['sp1'] }] },
    scenes: [{ id: 'sc1', scene: '通勤挤地铁、边走边回消息，手机频繁脱手落地' }],
    topics: [{ id: 'tp1', topic: '新机开箱晒配色' }],
    content_assets: [{
      id: 'c1',
      type: '图文',
      title: '新机到手第一天，我劝你别裸奔',
      cover_copy: '裸机一时爽，摔机两行泪',
      description: '防摔透明壳体验分享',
      tags: ['iPhone18ProMax', '手机壳', '透明手机壳', '防摔手机壳', '新机开箱', '通勤好物', '手滑党', '裸机手感'],
      related_scene_id: 'sc1',
      related_topic_id: 'tp1',
    }],
  };

  // 1. 商品卡「只加文案和背景」：严格权重序 + 主副双行层级排版 + 抽象地铁场景转译为干净视觉台面
  const cardBg = await planMainImageSet({
    profile: bp1,
    imageEntries: [{ index: 0, filename: '001.jpg', filePath: '' }],
    imageEditMode: 'copy_and_bg',
    selectedCopyPack: mockPack,
  });
  const p1 = cardBg.items[0].imagePrompt;
  const iLock = p1.indexOf('图层分离精准编辑');
  const iOutpaint = p1.indexOf('向外扩展画布');
  const iBg = p1.indexOf('去背景并局部重绘');
  const iTypo = p1.indexOf('第一行主标「摔得起，透得亮」');
  const iSub = p1.indexOf('第二行精致小字副标「防摔护机，高透露原色」');
  const iEnd = p1.indexOf('严禁生成任何画中画小贴图');
  assert.ok(iLock >= 0 && iLock < iOutpaint, '权重 1：锁定原图主体必须在扩画布之前');
  assert.ok(iOutpaint < iBg, '权重 2：先扩画布与主体落位，再重绘背景图层');
  assert.ok(iBg < iTypo && iTypo < iSub, '权重 3→4：背景重绘之后进行主副双行杂志风商业排版');
  assert.ok(iSub < iEnd, '辅助禁令须放在低权重末尾');
  assert.equal(p1.includes('挤地铁'), false, '抽象动作场景须转译为具体实拍场所，避免画出杂乱地铁人群');
  assert.ok(p1.includes('车内副驾第一人称随手实拍环境'), '通勤场景应转译为带空间锚点的车内副驾第一人称实拍环境');
  assert.ok(p1.includes('彻底去除原图旧背景') && p1.includes('严格契合原图商品与手部的真实视角和受光光影关系'), '重绘背景必须声明彻底去旧背景并匹配原图视角与光影关系');
  assert.ok(p1.includes('手机原相机 26mm 主摄') && p1.includes('严禁单反大光圈夸张奶油虚化'), '必须锁定第一人称手机原相机光学质感并拒绝单反假虚化');
  assert.equal(/杂志风|柔光散景|柔和浅景深/.test(p1), false, '去 AI 化：严禁残留杂志风/柔光散景/柔和浅景深等 AI 精修触发词');

  // 2. 商品卡「只加文案」：保留背景前置 + 顺边无缝扩图 + 专业双行排版
  const cardOnly = await planMainImageSet({
    profile: bp1,
    imageEntries: [{ index: 0, filename: '001.jpg', filePath: '' }],
    imageEditMode: 'copy_only',
    selectedCopyPack: mockPack,
  });
  const p2 = cardOnly.items[0].imagePrompt;
  assert.ok(p2.indexOf('保留背景精准编辑') >= 0 && p2.indexOf('保留背景精准编辑') < p2.indexOf('无缝向外扩图延伸'));
  assert.ok(p2.indexOf('无缝向外扩图延伸') < p2.indexOf('第一行主标「摔得起，透得亮」'));

  // 3. 图文 3:4 & 视频 9:16 封面同样严格保持高权重前置顺序
  const noteBg = await planGraphicNoteSet({
    profile: bp1,
    imageEntries: [{ index: 0, filename: '001.jpg', filePath: '' }],
    imageMode: 'cover_only',
    imageEditMode: 'copy_and_bg',
    selectedCopyPack: mockPack,
    selectedCopyAsset: mockPack.content_assets[0],
  });
  const pn = noteBg.items[0].imagePrompt;
  assert.ok(pn.indexOf('图层分离精准编辑') < pn.indexOf('3:4 竖版比例向外扩展画布'));
  assert.ok(pn.indexOf('3:4 竖版比例向外扩展画布') < pn.indexOf('去背景并局部重绘'));
  assert.ok(pn.indexOf('去背景并局部重绘') < pn.indexOf('第一行主标「裸机一时爽，摔机两行泪」'));
  assert.ok(pn.includes('第二行精致小字副标「防摔护机，高透露原色」'), '图文封面必须同时输出主标大字与副标小字');
  assert.equal(pn.includes('20-35岁'), false, '视觉提示词严禁混入人群年龄段等非视觉描述');

  const pv = buildVideoCoverPrompt({
    profile: bp1,
    userPrompt: '咖啡厅拍摄 突出高级质感',
    coverCopy: '3个脱手瞬间，你中几个',
    subline: '防摔护机 · 高透露原色',
    usageScene: '通勤挤地铁、边走边回消息，手机频繁脱手落地',
    imageEditMode: 'copy_and_bg',
  });
  assert.ok(pv.indexOf('图层分离精准编辑') < pv.indexOf('9:16 竖屏封面比例向外扩展画布'));
  assert.ok(pv.indexOf('9:16 竖屏封面比例向外扩展画布') < pv.indexOf('去背景并局部重绘'));
  assert.ok(pv.includes('咖啡厅拍摄'), '用户显式指定具体拍摄场所时应直接采用');
  assert.ok(pv.includes('第一行主标「3个脱手瞬间，你中几个」') && pv.includes('第二行精致小字副标「防摔护机 · 高透露原色」'), '视频封面必须同时输出主标大字与副标小字');

  // 4. 改文案和背景整套图背景统一锁 + 图文全槽位有文案 + 单图提示词严禁夹带「整套/整组/组图/当前图位」元词
  const FORBIDDEN_META_RE = /整套|整组|组图|当前图位|沿用整套|表达形式：/;
  const cardMulti = await planMainImageSet({
    profile: bp1,
    imageEntries: [
      { index: 0, filename: '001.jpg', filePath: '' },
      { index: 1, filename: '002.jpg', filePath: '' },
      { index: 2, filename: '003.jpg', filePath: '' },
    ],
    imageEditMode: 'copy_and_bg',
    selectedCopyPack: mockPack,
  });
  assert.ok(cardMulti.backgroundScene && cardMulti.backgroundClause, '改背景模式须产出整套锁定背景场景与背景提示词段');
  for (const item of cardMulti.items) {
    assert.ok(item.imagePrompt.includes(cardMulti.backgroundClause), `主图槽位 ${item.index} 必须完整复用同一背景段提示词`);
    assert.equal(FORBIDDEN_META_RE.test(item.imagePrompt), false, `主图槽位 ${item.index} 单图提示词不得包含整套/组图/当前图位元词`);
    assert.equal(item.imagePrompt.includes('画面不添加任何文字'), false, `主图槽位 ${item.index} 在 copy_and_bg 模式下必须添加文案`);
  }
  const cardSingleRegen = await planMainImageSet({
    profile: { ...bp1, styleTheme: cardMulti.styleTheme, backgroundScene: cardMulti.backgroundScene },
    imageEntries: [{ index: 1, filename: '002.jpg', filePath: '' }],
    preferredStyleTheme: cardMulti.styleTheme,
    preferredBackgroundScene: cardMulti.backgroundScene,
    imageEditMode: 'copy_and_bg',
  });
  assert.equal(cardSingleRegen.backgroundClause, cardMulti.backgroundClause, '主图单张重生成须沿用整套完全一致的背景段提示词');
  assert.ok(cardSingleRegen.items[0].imagePrompt.includes(cardMulti.backgroundClause));

  const noteMulti = await planGraphicNoteSet({
    profile: bp1,
    imageEntries: [
      { index: 0, filename: '001.jpg', filePath: '' },
      { index: 1, filename: '002.jpg', filePath: '' },
      { index: 2, filename: '003.jpg', filePath: '' },
      { index: 3, filename: '001.jpg', filePath: '' },
    ],
    imageMode: 'ai_ugc',
    imageEditMode: 'copy_and_bg',
    selectedCopyPack: mockPack,
    selectedCopyAsset: mockPack.content_assets[0],
  });
  assert.ok(noteMulti.backgroundScene && noteMulti.backgroundClause, '图文改背景模式须产出整组锁定背景场景与背景提示词段');
  for (const item of noteMulti.items) {
    assert.ok(item.overlayCopy && item.overlayCopy.length >= 4, `图文槽位 ${item.index} 在 copy_and_bg 模式下必须分配非空文案`);
    assert.ok(item.imagePrompt.includes(noteMulti.backgroundClause), `图文槽位 ${item.index} 必须完整复用同一背景段提示词`);
    assert.ok(item.imagePrompt.includes(`「${item.overlayCopy}」`), `图文槽位 ${item.index} 生图提示词须实际写入文案`);
    assert.equal(item.imagePrompt.includes('画面不添加任何文字'), false, `图文槽位 ${item.index} 不得出现不加文字指令`);
    assert.equal(FORBIDDEN_META_RE.test(item.imagePrompt), false, `图文槽位 ${item.index} 单图提示词不得包含整组/组图/当前图位元词`);
  }
  const noteSingleRegen = await planGraphicNoteSet({
    profile: bp1,
    imageEntries: [{ index: 2, filename: '003.jpg', filePath: '' }],
    imageMode: 'ai_ugc',
    imageEditMode: 'copy_and_bg',
    preferredStyleTheme: noteMulti.styleTheme,
    preferredBackgroundScene: noteMulti.backgroundScene,
  });
  assert.equal(noteSingleRegen.backgroundClause, noteMulti.backgroundClause, '图文单张重生成须沿用整组完全一致的背景段提示词');
  assert.ok(noteSingleRegen.items[0].imagePrompt.includes(noteMulti.backgroundClause));

  // 5. 「只改背景（bg_only）」模式：商品卡 / 图文 / 视频封面均重绘统一背景且严禁添加任何文字；即梦协议放行自动背景；UI 暴露选项
  const cardBgOnly = await planMainImageSet({
    profile: bp1,
    imageEntries: [
      { index: 0, filename: '001.jpg', filePath: '' },
      { index: 1, filename: '002.jpg', filePath: '' },
    ],
    imageEditMode: 'bg_only',
    selectedCopyPack: mockPack,
  });
  assert.equal(cardBgOnly.items[0].overlayCopy, '', '商品卡 bg_only 不得生成叠加文案');
  assert.equal(cardBgOnly.items[1].overlayCopy, '', '商品卡 bg_only 副图不得生成叠加文案');
  for (const item of cardBgOnly.items) {
    assert.ok(item.imagePrompt.includes(cardBgOnly.backgroundClause), '商品卡 bg_only 整套背景段完全一致');
    assert.ok(item.imagePrompt.includes('画面不添加任何文字、标题、贴纸或角标'), '商品卡 bg_only 必须明确不添加任何文字');
    assert.equal(FORBIDDEN_META_RE.test(item.imagePrompt), false);
  }

  const noteBgOnly = await planGraphicNoteSet({
    profile: bp1,
    imageEntries: [
      { index: 0, filename: '001.jpg', filePath: '' },
      { index: 1, filename: '002.jpg', filePath: '' },
      { index: 2, filename: '003.jpg', filePath: '' },
    ],
    imageMode: 'ai_ugc',
    imageEditMode: 'bg_only',
    selectedCopyPack: mockPack,
    selectedCopyAsset: mockPack.content_assets[0],
  });
  for (const item of noteBgOnly.items) {
    assert.equal(item.overlayCopy, '', '图文 bg_only 不得生成叠加文案');
    assert.ok(item.imagePrompt.includes(noteBgOnly.backgroundClause), '图文 bg_only 整组背景段完全一致');
    assert.ok(item.imagePrompt.includes('画面不添加任何文字、标题、贴纸或角标'), '图文 bg_only 必须明确不添加任何文字');
    assert.equal(FORBIDDEN_META_RE.test(item.imagePrompt), false);
  }

  const videoBgOnlyPrompt = buildVideoCoverPrompt({
    profile: bp1,
    userPrompt: '咖啡厅拍摄',
    coverCopy: '这段字在bg_only不得出现',
    subline: '副标也不得出现',
    imageEditMode: 'bg_only',
  });
  assert.ok(videoBgOnlyPrompt.includes('画面不添加任何文字、标题、贴纸或角标'), '视频封面 bg_only 必须明确不添加任何文字');
  assert.equal(videoBgOnlyPrompt.includes('这段字在bg_only不得出现'), false);
  assert.equal(FORBIDDEN_META_RE.test(videoBgOnlyPrompt), false);

  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(clientSrc.includes('value="bg_only"') && clientSrc.includes('>只改背景</option>'), '弹窗生图方式下拉须包含「只改背景」选项');
  const jimengSrc = readScriptSource('jimeng-gen.mjs');
  assert.ok(jimengSrc.includes("const wantKeepBackground = !isTextToImg && CONFIG.imageEditMode === 'copy_only';"), '即梦仅非文生图的 copy_only 勾选保留背景，bg_only / copy_and_bg / 场景图均不勾选保留背景');
});

test('极简双参考图换背景：首图成图自动作为后续组图与单图重生成的背景参考图', async () => {
  const calls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    assert.equal(scriptName, 'jimeng-gen.mjs');
    calls.push({
      baseImagePath: cfg.baseImagePath,
      backgroundRefImagePath: cfg.backgroundRefImagePath || '',
      imageEditMode: cfg.imageEditMode,
      imagePrompt: cfg.imagePrompt,
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
    });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return {
      ok: true,
      mode: 'jimeng_protocol',
      modelName: 'Seedream 5.5',
      resolution: '1.5k',
      background: cfg.imageEditMode === 'copy_only' ? 'opaque' : 'auto',
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
    };
  });

  // 1. 商品卡「只改背景」全部主图（3张）：第1张单图生成，第2/3张自动把第1张成图作为背景参考图
  const cardTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '咖啡厅拍摄',
    contextRefs: { profileId: 'bp1', imageScope: 'all', imageEditMode: 'bg_only' },
  });
  const cardDone = await env.runner.executeTask(cardTask.taskId);
  assert.equal(cardDone.status, 'done');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].backgroundRefImagePath, '', '首图单图生成，无需背景参考图');
  assert.equal(calls[1].backgroundRefImagePath, calls[0].outputPath, '第 2 张须自动把第 1 张已生成图作为背景参考图');
  assert.equal(calls[2].backgroundRefImagePath, calls[0].outputPath, '第 3 张须自动把第 1 张已生成图作为背景参考图');
  assert.ok(calls[1].imagePrompt.includes('{{IMG1}}') && calls[1].imagePrompt.includes('{{IMG2}}'), '后续图须使用极简双参考图替换背景提示词');
  assert.ok(calls[1].imagePrompt.includes('严禁复制背景参考图里的商品主体与文字'), '双参考图提示词须禁止复制参考图商品与文字');
  assert.ok(calls[1].imagePrompt.includes('画面不添加任何文字'), 'bg_only 双参考图提示词严禁加字');

  // 2. 单张原地重生成第 2 张（bg_only 且未指定新场所）→ 自动引用同卡首图作背景参考
  const createdCardId = cardDone.resultIds[0];
  calls.length = 0;
  const regenSameBgTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '微调主体居中构图',
    contextRefs: { mode: 'regenerate_slot', profileId: createdCardId, slotIndex: 1, imageEditMode: 'bg_only' },
  });
  const regenSameBgDone = await env.runner.executeTask(regenSameBgTask.taskId);
  assert.equal(regenSameBgDone.status, 'done');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].backgroundRefImagePath.endsWith(env.store.read().baseProfiles.find((p) => p.id === createdCardId).mainImages[0]), '单图重生成须自动沿用首图作为背景参考');

  // 3. 单张原地重生成显式指定新场所（换成车内拍摄）→ 不强行沿用旧首图背景
  calls.length = 0;
  const regenNewBgTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '换成车内拍摄',
    contextRefs: { mode: 'regenerate_slot', profileId: createdCardId, slotIndex: 2, imageEditMode: 'bg_only' },
  });
  await env.runner.executeTask(regenNewBgTask.taskId);
  assert.equal(calls[0].backgroundRefImagePath, '', '显式要求换新场所时不得锁定旧背景参考图');

  // 4. 带货图文「只加文案和背景」（3张）：首图单图，第2/3张复用首图背景参考并保留各自独立文案
  calls.length = 0;
  const noteTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '极简同场景实拍图文',
    contextRefs: { contentType: 'note', profileId: 'bp1', imageMode: 'ai_ugc', noteImageCount: 3, imageEditMode: 'copy_and_bg' },
  });
  const noteDone = await env.runner.executeTask(noteTask.taskId);
  assert.equal(noteDone.status, 'done');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].backgroundRefImagePath, '');
  assert.equal(calls[1].backgroundRefImagePath, calls[0].outputPath, '图文第 2 张须把封面成图作为背景参考图');
  assert.equal(calls[2].backgroundRefImagePath, calls[0].outputPath, '图文第 3 张须把封面成图作为背景参考图');
  assert.ok(calls[1].imagePrompt.includes('{{IMG1}}') && calls[1].imagePrompt.includes('{{IMG2}}'));
  assert.equal(calls[1].imagePrompt.includes('画面不添加任何文字'), false, '图文 copy_and_bg 第 2 张仍须保留自身中文文案');

  // 5. 「只加文案（copy_only）」严禁传入背景参考图（每张严格保留各自原图背景）
  calls.length = 0;
  const copyOnlyTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '保留各自原图背景只加文案',
    contextRefs: { profileId: 'bp1', imageScope: 'all', imageEditMode: 'copy_only' },
  });
  await env.runner.executeTask(copyOnlyTask.taskId);
  assert.ok(calls.every((c) => c.backgroundRefImagePath === ''), 'copy_only 模式下不得传入第二张背景参考图');

  // 6. 即梦协议脚本双参考图字段防回归校验
  const jimengSrc = readScriptSource('jimeng-gen.mjs');
  assert.ok(jimengSrc.includes('CONFIG.backgroundRefImagePath'), 'jimeng-gen.mjs 须接收 backgroundRefImagePath');
  assert.ok(jimengSrc.includes('imageInputNum: uploadedRefs.length'), '协议层须动态上报双参考图 imageInputNum=2');
  assert.ok(jimengSrc.includes('ability_index: idx'), '协议层须按顺序映射双参考图 prompt_placeholder_info_list');
  assert.ok(jimengSrc.includes('setInputFiles(inputSel, padFiles)'), 'DOM 兜底层须支持双参考图上传');
});

test('产品人群使用场景图生成与落库 + 改背景生图统一参考关联产品使用场景图', async () => {
  const calls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    assert.equal(scriptName, 'jimeng-gen.mjs');
    calls.push({
      baseImagePath: cfg.baseImagePath || '',
      backgroundRefImagePath: cfg.backgroundRefImagePath || '',
      aspectRatio: cfg.aspectRatio,
      imageEditMode: cfg.imageEditMode,
      imagePrompt: cfg.imagePrompt,
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
    });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return {
      ok: true,
      mode: 'jimeng_protocol',
      modelName: 'Seedream 5.5',
      resolution: '2k',
      background: cfg.imageEditMode === 'copy_only' ? 'opaque' : 'auto',
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
    };
  });

  // 1. 生成产品人群使用场景图（3张纯文生图空场景）并落库到产品详情「使用场景」Tab
  const sceneTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: { mode: 'generate_scenes', profileId: 'bp1', sceneCount: 3 },
  });
  const sceneDone = await env.runner.executeTask(sceneTask.taskId);
  assert.equal(sceneDone.status, 'done');
  assert.equal(calls.length, 3, '应生成 3 张人群使用场景图');
  for (const c of calls) {
    assert.equal(c.baseImagePath, '', '使用场景图须走纯文生图（不传入商品垫图）');
    assert.equal(c.aspectRatio, '3:4', '使用场景图默认 3:4 竖版');
    assert.ok(c.imagePrompt.includes('第一人称视角手机原相机 26mm'), '场景图须要求第一人称手机原相机实拍');
    assert.ok(c.imagePrompt.includes('严禁出现手机、手机壳、数码产品、人手'), '场景图须严格为空场景背景照');
  }
  const bp1After = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
  assert.equal(bp1After.sceneImages.length, 3, '生成的 3 张场景图须持久化在 bp1.sceneImages');
  assert.ok(bp1After.sceneImages.every((sc) => sc.scene && sc.scene !== 'generate_image'), '空提示词生成场景图不得把内部命令名 generate_image 当成场景名称');
  const firstScene = bp1After.sceneImages[0];
  const secondScene = bp1After.sceneImages[1];
  const firstScenePath = env.store.resolveMediaFile(firstScene.image);
  const secondScenePath = env.store.resolveMediaFile(secondScene.image);

  // 1b. 商品卡「仅首图 + 只改背景」同样必须带入产品使用场景图与最新背景保真硬锁提示词
  calls.length = 0;
  const firstOnlyTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '仅首图换背景',
    contextRefs: { profileId: 'bp1', imageScope: 'first', imageEditMode: 'bg_only' },
  });
  const firstOnlyDone = await env.runner.executeTask(firstOnlyTask.taskId);
  assert.equal(firstOnlyDone.status, 'done');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].backgroundRefImagePath, firstScenePath, '仅首图+只改背景同样须带入关联产品使用场景图');
  assert.ok(calls[0].imagePrompt.includes('严禁在背景中凭空新增、删减或替换任何原背景不存在的静态物件'));

  // 2. 商品卡「只改背景」全部主图（3张）：全部 3 张（含首图！）均参考关联产品的使用场景图
  calls.length = 0;
  const cardBgTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '全部主图换到统一使用场景',
    contextRefs: { profileId: 'bp1', imageScope: 'all', imageEditMode: 'bg_only' },
  });
  const cardBgDone = await env.runner.executeTask(cardBgTask.taskId);
  assert.equal(cardBgDone.status, 'done');
  assert.equal(calls.length, 3);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(calls[i].backgroundRefImagePath, firstScenePath, `商品卡第 ${i + 1} 张须直接参考产品使用场景图`);
    assert.ok(calls[i].imagePrompt.includes('自然置入{{IMG2}}所示的真实实拍使用场景背景'), '纯场景参考图须使用自然置入提示词');
    assert.ok(
      calls[i].imagePrompt.includes('拍摄焦点严格锁定在前景商品主体') && calls[i].imagePrompt.includes('自然光学散焦虚化') && !calls[i].imagePrompt.includes('拒绝单反假虚化'),
      '改背景须以商品原图为主画布锁焦前景并让参考背景自然光学散焦虚化（严禁出现矛盾的「拒绝单反假虚化」）',
    );
    assert.ok(calls[i].imagePrompt.includes('严禁在背景中凭空新增、删减或替换任何原背景不存在的静态物件'), '改背景须严禁凭空增减花瓶/水杯/笔记本等静态物件');
  }

  // 3. 带货图文「只加文案和背景」指定第 2 张场景图（sceneImageId）：全部 3 张（含封面）均参考该指定场景图
  calls.length = 0;
  const noteBgTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '按指定场景图生成带货图文',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp1',
      imageMode: 'ai_ugc',
      noteImageCount: 3,
      imageEditMode: 'copy_and_bg',
      sceneImageId: secondScene.id,
    },
  });
  const noteBgDone = await env.runner.executeTask(noteBgTask.taskId);
  assert.equal(noteBgDone.status, 'done');
  assert.equal(calls.length, 3);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(calls[i].backgroundRefImagePath, secondScenePath, `图文第 ${i + 1} 张须参考用户选中的第 2 张使用场景图`);
    assert.equal(calls[i].imagePrompt.includes('画面不添加任何文字'), false, 'copy_and_bg 图文所有配图仍须保留文案');
  }

  // 4. 带货视频封面（cover_only + bg_only）同样参考关联产品使用场景图
  env.store.ensureDirs();
  const tinyMp4Path = path.join(env.store.uploadsDir, 'scene_test_vid.mp4');
  fs.writeFileSync(tinyMp4Path, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
  env.store.mutate((st) => {
    const p = st.baseProfiles.find((x) => x.id === 'bp1');
    p.mainVideo = 'scene_test_vid.mp4';
  });
  calls.length = 0;
  const vidCoverTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '视频封面换场景',
    contextRefs: {
      contentType: 'video',
      profileId: 'bp1',
      videoMode: 'cover_only',
      imageEditMode: 'bg_only',
      sceneImageId: secondScene.id,
    },
  });
  const vidCoverDone = await env.runner.executeTask(vidCoverTask.taskId);
  assert.equal(vidCoverDone.status, 'done');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].aspectRatio, '9:16');
  assert.equal(calls[0].backgroundRefImagePath, secondScenePath, '视频封面改背景须参考关联产品使用场景图');

  // 5. UI 回归校验：案例视觉墙 + 生成弹窗横向缩略图直选与弹窗内上传场景
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(clientSrc.includes('ea-case-wall') && clientSrc.includes('id="eaImportCaseBtn"'), '产品库案例页须为视觉图墙并提供导入入口');
  assert.ok(clientSrc.includes('data-modal-pick-scene=') && clientSrc.includes('id="eaSceneImageSelect"'), '生图弹窗须支持看图选场景并在高级中保留场景参考图选择');
});

test('极简主义重构回归防线：副卡无损迁移入套图、详情图实时同步主图、旧冗余视图与无效视觉调用彻底移除', async () => {
  // 1. 旧 store.json 中存在 cardType="副卡" 记录时，Store.read() 自动无损折入父商品 imageSets 并重映射 queue / raceMetrics
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eap-migrate-'));
  const dataFile = path.join(dir, 'store.json');
  const legacyState = {
    version: 1,
    baseProfiles: [
      {
        id: 'bp_root',
        cardType: '主卡',
        parentId: null,
        code: '379012345678901234',
        title: '原品透明手机壳',
        shortTitle: '原品透明壳',
        mainImages: ['001.jpg', '002.jpg'],
        detailImages: ['001.jpg', '002.jpg'],
        minPrice: 15,
        specs: [{ color: '高透经典版', model: 'iPhone 18', price: 19.9, stock: 100, previewImg: '001.jpg' }],
      },
      {
        id: 'bp_legacy_sub',
        cardType: '副卡',
        parentId: 'bp_root',
        code: '379099999999999999',
        title: '旧副卡透明手机壳',
        shortTitle: '旧副卡',
        mainImages: ['003.jpg', '002.jpg'],
        detailImages: ['003.jpg', '002.jpg'],
        minPrice: 15,
        publishStatus: 'published',
        douyinProductId: '379099999999999999',
        specs: [{ color: '高透经典版', model: 'iPhone 18', price: 19.9, stock: 100, previewImg: '003.jpg' }],
      },
    ],
    queue: [
      { id: 'q_leg', baseProfileId: 'bp_legacy_sub', skuBind: '高透经典版', title: '旧副卡队列', price: 19.9, image: '003.jpg', publishStatus: 'ready' },
    ],
    raceMetrics: [
      { id: 'r_leg', baseProfileId: 'bp_legacy_sub', douyinProductId: '379099999999999999', title: '旧副卡赛马', exposure: 0, orders: 0, daysZeroExposure: 9, status: '零曝光待清理' },
    ],
    viralRefs: [],
    tasks: [],
    graphicNotes: [],
    shortVideos: [],
    copyPacks: [],
    negativeKeywords: [],
    quota: { date: '2026-12-02', dailyCardLimit: 3, cleanDays: 7, dailyPublishLimit: 10, dailyDelistLimit: 5 },
  };
  fs.writeFileSync(dataFile, JSON.stringify(legacyState, null, 2));
  const migratedStore = new Store({ dataFile, mediaRoot: makeFixtureMediaRoot() });
  const migrated = migratedStore.read();
  assert.equal(migrated.baseProfiles.length, 1, '旧副卡必须无损折入父商品，产品库不再保留重复副卡');
  const rootProf = migrated.baseProfiles[0];
  assert.equal(rootProf.imageSets.length, 2, '父商品应保留套图1并新增折入的套图2');
  assert.equal(rootProf.imageSets[1].id, 'set_bp_legacy_sub');
  assert.equal(rootProf.imageSets[1].douyinProductId, '379099999999999999');
  assert.equal(migrated.queue[0].baseProfileId, 'bp_root');
  assert.equal(migrated.queue[0].imageSetId, 'set_bp_legacy_sub');
  assert.equal(migrated.raceMetrics[0].baseProfileId, 'bp_root');
  assert.equal(migrated.raceMetrics[0].imageSetId, 'set_bp_legacy_sub');

  // 2. 详情图默认实时同步当前套图主图 + 写时拷贝自定义 + 一键清空恢复同步
  const svc = createService(migratedStore);
  const editedMain = svc.upsertProfile({
    ...rootProf,
    activeImageSetId: 'set_bp_legacy_sub',
    imageSets: rootProf.imageSets.map((s) => (
      s.id === 'set_bp_legacy_sub' ? { ...s, mainImages: ['002.jpg', '001.jpg'], detailImages: [] } : s
    )),
  });
  assert.deepEqual(editedMain.detailImages, ['002.jpg', '001.jpg'], '修改当前套图主图后，详情图应自动实时同步');

  // 3. UI 极简回归校验 + drafting.mjs 移除失效多模态调用
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.equal(clientSrc.includes('data-prod-sub="sub"'), false, '产品库已移除 主卡/副卡 筛选栏');
  assert.equal(clientSrc.includes('data-launch-sub="published"'), false, '今日发车已移除 已发布 冗余子页签');
  assert.equal(clientSrc.includes('data-race-sub="viral"'), false, '赛马榜已移除 爆款参考 冗余子页签');
  assert.equal(clientSrc.includes('data-race-sub="copy"'), false, '卖点文案已从赛马榜收编回商品详情页');
  assert.equal(clientSrc.includes('data-pe-tab="copy"'), false, '卖点文案已收编');
  assert.equal(clientSrc.includes('data-pe-tab="scenes"'), false, '商品详情页冗余选题页签已收口至生成弹窗，仅保留 卖点 | 详情');
  assert.ok(clientSrc.includes('data-pe-tab="selling">卖点') && clientSrc.includes('data-pe-tab="detail">详情'), '商品详情页须精简为 卖点 | 详情 2 个极简子 Tab');
  const idxTabOverview = clientSrc.indexOf("{ key: 'overview', label: '总览' }");
  const idxTabLaunch = clientSrc.indexOf("{ key: 'launch', label: '图文' }");
  const idxTabAssets = clientSrc.indexOf("{ key: 'assets', label: '资产' }");
  assert.ok(idxTabOverview > 0 && idxTabLaunch > idxTabOverview && idxTabAssets > idxTabLaunch, '一级导航须按管理者视角顺序排列：总览 | 图文 | 资产');
  assert.ok(clientSrc.includes('id="eaOverviewDash"') && clientSrc.includes('id="eaDashTodoCard"') && clientSrc.includes('id="eaLaunchStageSeg"'), '首页须为老板数据大屏与今日待办，图文页须合并待发布与已发布');
  assert.ok(clientSrc.includes("{ key: 'all', label: '全部' }") && clientSrc.includes("{ key: 'winners', label: '赢家' }") && clientSrc.includes("{ key: 'redlines', label: '红线' }") && clientSrc.includes("{ key: 'assets', label: '资产' }") && clientSrc.includes("{ key: 'products', label: '产品' }") && clientSrc.includes("{ key: 'cases', label: '案例' }"), '全局导航文案须严格精简至 ≤3 字（总览/图文/资产/全部/赢家/红线/素材/产品/案例）');
  assert.equal(clientSrc.includes('id="eaOpenGenBtn"'), false, '发布台已移除冗余「生成」按钮，生成统一收口产品库');
  assert.equal(clientSrc.includes('data-republish-profile='), false, '产品库档案行已移除冗余「发布」按钮，发布统一收口发布台');
  assert.ok(clientSrc.includes('id="eaBatchPublishBtn" class="ea-btn primary">\' + ICONS.send + \'<span>发布 (') && clientSrc.includes('id="eaSyncMetricsBtn" class="ea-btn">\' + ICONS.refresh + \'<span>同步</span>') && clientSrc.includes('id="eaCleanZeroBtn" class="ea-btn danger">清理 ('), '核心按钮文案须全局精简为标准业务动词（发布/同步/清理）');
  assert.ok(clientSrc.includes('id="eaToggleAdvGenBtn"'), '生图弹窗须将模型/分辨率折叠进 高级 开关');
  assert.equal(clientSrc.includes('id="eaNoteParadigmSelect"'), false, '生图弹窗已彻底移除冗余的图文创作范式下拉框');
  assert.equal(clientSrc.includes('id="eaVideoParadigmSelect"'), false, '生图弹窗已彻底移除冗余的视频拍摄范式下拉框');

  const draftingSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/core/drafting.mjs', 'utf8');
  assert.equal(draftingSrc.includes('contentParts: visionParts'), false, 'drafting.mjs 必须彻底移除报错耗时的失效视觉模型调用');
});

test('单轨串行场景战役单元闭环：0积分策划人群与FABE 5图(首≤2行/副≤3行) + 1+1+1文案 + 补齐场景图 + 不足5图补齐/超5图无字补充 + A/B变体与赛马归因', async () => {
  const calls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    calls.push({
      scriptName,
      baseImagePath: cfg.baseImagePath || '',
      backgroundRefImagePath: cfg.backgroundRefImagePath || '',
      imagePrompt: cfg.imagePrompt || '',
      aspectRatio: cfg.aspectRatio || '',
    });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return {
      ok: true,
      mode: 'jimeng_protocol',
      modelName: 'Seedream 5.5',
      resolution: '2k',
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
    };
  });

  // 1. 文案先行（0 即梦积分）：策划唯一人群 + 3 个使用场景 + 各场景 1+1+1（商品卡 FABE 5 图 + 图文 + 视频）
  const planned = await env.runner.planScenesAndCopy({ profileId: 'bp1', count: 3 });
  assert.equal(planned.ok, true);
  assert.ok(planned.audienceProfile && planned.audienceProfile.coreAudience, '须产出唯一目标人群');
  assert.equal(planned.sceneImages.length, 3, '须产出 3 个具体使用场景');
  assert.equal(calls.length, 0, '文案先行阶段严禁消耗任何即梦积分');

  const sc0 = planned.sceneImages[0];
  assert.equal(sc0.image, '', '文案先行阶段场景图默认留空，等用户把关后再按需生图');
  assert.ok(sc0.painPoint && sc0.painPoint.length > 0, '每个场景须具备明确核心痛点');
  assert.equal(sc0.variants.length, 1);
  const varA = sc0.variants[0];
  assert.equal(varA.name, '变体 A');
  assert.equal(varA.productCard.fabeSlides.length, 5, '商品卡固定产出 5 幕 FABE 剧本');
  assert.deepEqual(varA.productCard.fabeSlides.map((s) => s.role), ['hook', 'F', 'A', 'B', 'E']);
  assert.ok(varA.productCard.fabeSlides[0].lines.length >= 1 && varA.productCard.fabeSlides[0].lines.length <= 2, '首图严格 ≤ 2 行');
  for (let i = 1; i < 5; i += 1) {
    assert.ok(varA.productCard.fabeSlides[i].lines.length >= 1 && varA.productCard.fabeSlides[i].lines.length <= 3, `副图 ${i} 严格 ≤ 3 行`);
  }
  assert.ok(varA.graphicNote.title && varA.graphicNote.coverLines.length <= 2 && varA.graphicNote.body);
  assert.ok(varA.shortVideo.title && varA.shortVideo.coverLines.length <= 2 && varA.shortVideo.script);

  // 2. 代码层硬校验：原地编辑超行自动截断（首图≤2行、副图≤3行）+ 违禁词物理拦截
  const editedSc = env.service.updateSceneCampaign({
    profileId: 'bp1',
    sceneId: sc0.id,
    patch: {
      variant: {
        ...varA,
        productCard: {
          ...varA.productCard,
          fabeSlides: [
            { slotIndex: 0, role: 'hook', lines: ['高透防摔壳', '通勤单手稳握', '多余第三行应被截断', '多余第四行'] },
            { slotIndex: 1, role: 'F', lines: ['核心防摔结构', '镜头全包加高', '轻薄贴合机身', '多余第四行应被截断'] },
            varA.productCard.fabeSlides[2],
            varA.productCard.fabeSlides[3],
            varA.productCard.fabeSlides[4],
          ],
        },
      },
    },
  });
  assert.equal(editedSc.scene.variants[0].productCard.fabeSlides[0].lines.length, 2, '首图超过 2 行必须硬截断至 2 行');
  assert.equal(editedSc.scene.variants[0].productCard.fabeSlides[1].lines.length, 3, '副图超过 3 行必须硬截断至 3 行');
  assert.throws(
    () => env.service.updateSceneCampaign({
      profileId: 'bp1',
      sceneId: sc0.id,
      patch: { variant: { ...varA, productCard: { ...varA.productCard, title: '全网第一顶级手机壳' } } },
    }),
    (err) => err.code === 'BANNED_WORD_BLOCKED',
  );

  // 3. 按需补齐场景图（fillMissing: true）：生成 3 张场景图且完整保留已有痛点与 FABE 变体文案
  const fillTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: { mode: 'generate_scenes', profileId: 'bp1', fillMissing: true },
  });
  const fillDone = await env.runner.executeTask(fillTask.taskId);
  assert.equal(fillDone.status, 'done');
  assert.equal(calls.length, 3);
  const bp1AfterFill = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
  const filledSc0 = bp1AfterFill.sceneImages.find((s) => s.id === sc0.id);
  assert.ok(filledSc0.image && filledSc0.image.startsWith('gen_scene_'), '场景图须已补齐落盘');
  assert.equal(filledSc0.variants.length, 1, '补齐场景图严禁冲掉已有 FABE 文案变体');
  assert.deepEqual(filledSc0.variants[0].productCard.fabeSlides[0].lines, ['高透防摔壳', '通勤单手稳握']);

  // 4. 选定 1 个场景生成商品卡（原图仅 3 张 < 5）：自动循环原图补足完整 5 幕 FABE 主图 + 自动锁死该场景图作背景参考 + 归因入队/赛马榜
  calls.length = 0;
  const cardTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '按选定场景 FABE 5图生成商品卡',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'card',
      imageScope: 'all',
      imageEditMode: 'copy_and_bg',
      sceneId: filledSc0.id,
      sceneImageId: filledSc0.id,
      variantId: varA.id,
    },
  });
  const cardDone = await env.runner.executeTask(cardTask.taskId);
  assert.equal(cardDone.status, 'done');
  assert.equal(calls.length, 5, '原图仅 3 张时，按 FABE 5 幕剧本须循环补足输出全部 5 张主图');
  const expectedBgPath = env.store.resolveMediaFile(filledSc0.image);
  assert.ok(calls[0].imagePrompt.includes('第 1 行主标「高透防摔壳」') && calls[0].imagePrompt.includes('第 2 行副标「通勤单手稳握」'));
  assert.ok(calls[1].imagePrompt.includes('第 1 行核心主标「核心防摔结构」') && calls[1].imagePrompt.includes('第 3 行补充「轻薄贴合机身」'));
  for (let i = 0; i < 5; i += 1) {
    assert.equal(calls[i].backgroundRefImagePath, expectedBgPath, `FABE 第 ${i + 1} 张须自动锁死该场景参考图`);
  }

  // 验证 sceneId + variantId 完整归因到 套图 / 队列 / 赛马榜
  const qId = cardDone.resultIds[1];
  const setId = cardDone.resultIds[2];
  const stAfterCard = env.store.read();
  const createdSet = stAfterCard.baseProfiles.find((p) => p.id === 'bp1').imageSets.find((s) => s.id === setId);
  const createdQ = stAfterCard.queue.find((q) => q.id === qId);
  assert.equal(createdSet.mainImages.length, 5);
  assert.equal(createdSet.sceneId, filledSc0.id);
  assert.equal(createdSet.variantId, varA.id);
  assert.equal(createdQ.sceneId, filledSc0.id);
  assert.equal(createdQ.variantId, varA.id);

  env.service.updatePublishStatus({
    items: [{ queueId: qId, status: 'published', douyinProductId: '3899123450001' }],
  });
  const raceRec = env.service.getRaceMetrics().items.find((r) => r.douyinProductId === '3899123450001');
  assert.equal(raceRec.sceneId, filledSc0.id);
  assert.equal(raceRec.variantId, varA.id);
  assert.equal(raceRec.sceneName, filledSc0.scene);
  assert.equal(raceRec.variantName, '变体 A');

  // 5. 原图 > 5 张（6 张）时：前 5 张按 FABE 精确分行加字，第 6 张作为无字实拍补充图
  env.store.mutate((st) => {
    const p = st.baseProfiles.find((x) => x.id === 'bp1');
    p.imageSets[0].mainImages = ['001.jpg', '002.jpg', '003.jpg', '001.jpg', '002.jpg', '003.jpg'];
  });
  calls.length = 0;
  const card6Task = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '6张原图按FABE生成',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'card',
      imageScope: 'all',
      imageEditMode: 'copy_and_bg',
      sceneId: filledSc0.id,
      sceneImageId: filledSc0.id,
      variantId: varA.id,
    },
  });
  const card6Done = await env.runner.executeTask(card6Task.taskId);
  assert.equal(card6Done.status, 'done');
  assert.equal(calls.length, 6);
  assert.ok(calls[5].imagePrompt.includes('画面不添加任何文字'), '第 6 张补充图须保持纯净无字实拍');

  // 6. 出单场景一键派生全新 A/B 变体（变体 B）
  const varBRes = await env.runner.createSceneVariant({ profileId: 'bp1', sceneId: filledSc0.id });
  assert.equal(varBRes.ok, true);
  assert.equal(varBRes.variant.name, '变体 B');
  assert.equal(varBRes.scene.variants.length, 2);
  assert.equal(varBRes.scene.activeVariantId, varBRes.variant.id);
  assert.equal(varBRes.variant.productCard.fabeSlides.length, 5);
  assert.ok(varBRes.variant.productCard.fabeSlides[0].lines.length <= 2);

  // 7. 前端 client.js 真机 VM 运行时渲染防线：渲染全部 3 主 Tab + 详情页 3 子 Tab + 所有弹窗，杜绝 ReferenceError（如 sets is not defined）
  const vm = await import('node:vm');
  const fullState = env.service.getFullState();
  const clientCode = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  const makeEl = () => ({
    innerHTML: '',
    style: {},
    dataset: {},
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    closest: () => null,
    focus: () => {},
    click: () => {},
  });
  const rootContainer = makeEl();
  const sandbox = {
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    URL,
    encodeURIComponent,
    decodeURIComponent,
    Math,
    Date,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    Error,
    window: { addEventListener: () => {}, removeEventListener: () => {}, location: { origin: 'http://127.0.0.1:8080', pathname: '/ecom-autopilot/' } },
    document: { getElementById: () => null, createElement: () => makeEl(), head: { appendChild: () => {} }, body: makeEl(), addEventListener: () => {}, removeEventListener: () => {}, activeElement: null },
    fetch: async (url) => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, data: url.includes('/state') ? fullState : {} }),
      text: async () => JSON.stringify({ ok: true, data: url.includes('/state') ? fullState : {} }),
    }),
  };
  sandbox.window.document = sandbox.document;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const instrumented = clientCode.replace(
    "container.addEventListener('click', onClick);",
    "window.__test = { ui, render, openProductDetail, openTaskModal, openBotModal }; container.addEventListener('click', onClick);",
  );
  vm.runInContext(instrumented, sandbox);
  sandbox.window.__EcomAutopilotMount(rootContainer, { apiBase: '/ecom-autopilot' });
  await new Promise((r) => setTimeout(r, 40));
  const T = sandbox.window.__test;
  assert.ok(T, 'client.js 须成功挂载');
  for (const tab of ['launch', 'race', 'assets']) {
    T.ui.page = 'tabs';
    T.ui.tab = tab;
    T.render();
    assert.ok(rootContainer.innerHTML.includes('ea-toolbar'), `主 Tab ${tab} 须正常渲染`);
  }
  T.openProductDetail(fullState.baseProfiles[0].id, 'assets');
  for (const sub of ['selling', 'scenes', 'detail']) {
    T.ui.peSubTab = sub;
    T.ui.peSetPanelOpen = true;
    T.render();
  }
  T.openTaskModal({ command: 'generate_image', heading: '生成商品卡', profileId: fullState.baseProfiles[0].id, contextRefs: { contentType: 'card' } });
  T.ui.taskModal.showAdvanced = true;
  T.render();
  T.ui.taskModal = null;
  T.openBotModal();
  T.render();
});

test('视频生成基于主图视频全能参考：三模式（只加文案字幕声音 / 只改背景 / 只加文案和背景）+ 事实一致硬锁 + 前端弹窗校验', async () => {
  const videoCalls = [];
  const fakeMp4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x33)]);
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-video-gen.mjs') {
      videoCalls.push({
        sourceVideoPath: cfg.sourceVideoPath || '',
        backgroundRefImagePath: cfg.backgroundRefImagePath || '',
        baseImagePath: cfg.baseImagePath || '',
        imageEditMode: cfg.imageEditMode || '',
        videoPrompt: cfg.videoPrompt || '',
      });
      fs.writeFileSync(cfg.outputPath, fakeMp4);
      return {
        ok: true,
        mode: 'jimeng_video_protocol',
        sourceMode: cfg.sourceVideoPath ? (cfg.backgroundRefImagePath ? 'omni_video_plus_scene' : 'omni_video_ref') : 'first_frame_i2v',
        model: 'dreamina_seedance_45_pro',
        modelName: 'Seedance 2.5',
        durationSec: cfg.durationSec || 5,
        outputPath: cfg.outputPath,
        outputFilename: cfg.outputFilename,
      };
    }
    return { ok: true };
  });

  // 准备商品主图视频与场景参考图
  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'bp1_hero_main.mp4'), fakeMp4);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'scene_desk_ref.png'), TINY_PNG);
  const bp1 = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
  env.service.upsertProfile({
    ...bp1,
    shortTitle: 'iPhone17高透防摔手机壳',
    sellingPoints: ['高透还原原机色', '四角气囊防摔'],
    mainVideo: 'bp1_hero_main.mp4',
    sceneImages: [
      {
        id: 'sc_desk_1',
        scene: '原木书桌日常随手拍',
        painPoint: '新机怕摔又想露原色',
        image: 'scene_desk_ref.png',
        variants: [
          {
            id: 'var_a',
            name: '变体 A',
            shortVideo: {
              title: '新机入手别乱买壳，高透防摔一步到位',
              coverLines: ['高透防摔实拍', '原机色直接透出来'],
              script: '新机最怕壳子发黄厚重，这款高透防摔壳上手轻薄，四个角都有隐形缓冲气囊，看下左下角小黄车。',
              body: '原相机实拍高透防摔壳，轻薄还原原色。',
              hashtags: ['手机壳推荐', '高透手机壳'],
            },
          },
        ],
        activeVariantId: 'var_a',
      },
    ],
  });

  // 1) 只加文案（字幕声音）：基于主图视频，不传背景图，锁死原背景与商品主体，叠加真人中文口播配音 + 同步字幕
  const tCopy = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '基于主图视频只加字幕和配音',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'video',
      videoMode: 'ai_seedance',
      imageEditMode: 'copy_only',
      sceneId: 'sc_desk_1',
      variantId: 'var_a',
      durationSec: 5,
    },
  });
  const doneCopy = await env.runner.executeTask(tCopy.taskId);
  assert.equal(doneCopy.status, 'done');
  assert.equal(videoCalls.length, 1);
  assert.ok(videoCalls[0].sourceVideoPath.endsWith('bp1_hero_main.mp4'), '须传入商品主图视频作为全能参考');
  assert.equal(videoCalls[0].backgroundRefImagePath, '', '只加文案模式不得传场景参考背景图');
  assert.equal(videoCalls[0].imageEditMode, 'copy_only');
  assert.ok(videoCalls[0].videoPrompt.includes('{{VIDEO1}}'), '提示词须引用 {{VIDEO1}} 主图视频');
  assert.ok(!videoCalls[0].videoPrompt.includes('{{IMG1}}'), '只加文案模式不得引用 {{IMG1}} 换背景');
  assert.ok(videoCalls[0].videoPrompt.includes('完整保留{{VIDEO1}}原视频的真实实拍背景'), '须锁死原视频真实背景不变');
  assert.ok(videoCalls[0].videoPrompt.includes('口播配音') && videoCalls[0].videoPrompt.includes('中文字幕'), '只加文案模式须明确添加中文口播配音与同步字幕');
  assert.ok(videoCalls[0].videoPrompt.includes('无磁吸背板') && videoCalls[0].videoPrompt.includes('严禁凭空新增磁吸环'), '无磁吸商品须锁死不新增磁吸环');

  // 2) 只改背景：基于主图视频 + 场景参考图 {{IMG1}}，静态物件零增减 + 动态景深光圈视角光影匹配，严禁字幕和口播
  videoCalls.length = 0;
  const tBg = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '基于主图视频只换场景背景',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'video',
      videoMode: 'ai_seedance',
      imageEditMode: 'bg_only',
      sceneId: 'sc_desk_1',
      sceneImageId: 'sc_desk_1',
      variantId: 'var_a',
      durationSec: 5,
    },
  });
  const doneBg = await env.runner.executeTask(tBg.taskId);
  assert.equal(doneBg.status, 'done');
  assert.equal(videoCalls.length, 1);
  assert.ok(videoCalls[0].sourceVideoPath.endsWith('bp1_hero_main.mp4'));
  assert.ok(videoCalls[0].backgroundRefImagePath.endsWith('scene_desk_ref.png'), '只改背景模式须传入产品场景参考图');
  assert.equal(videoCalls[0].imageEditMode, 'bg_only');
  assert.ok(videoCalls[0].videoPrompt.includes('{{VIDEO1}}') && videoCalls[0].videoPrompt.includes('{{IMG1}}'));
  assert.ok(videoCalls[0].videoPrompt.includes('严禁在背景中凭空新增、删减或替换任何原背景不存在的静态物件'), '须锁死参考背景静态物件与事实一致');
  assert.ok(videoCalls[0].videoPrompt.includes('拍摄景深、光圈、俯仰视角'), '须根据原视频动态适配背景景深光圈视角与光影');
  assert.ok(videoCalls[0].videoPrompt.includes('画面不添加任何字幕') && videoCalls[0].videoPrompt.includes('不添加口播配音'), '只改背景模式严禁字幕与口播');

  // 3) 只加文案和背景：同时传主图视频 {{VIDEO1}} + 场景参考图 {{IMG1}} + 口播配音与同步字幕
  videoCalls.length = 0;
  const tBoth = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '基于主图视频换背景并加口播字幕',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'video',
      videoMode: 'ai_seedance',
      imageEditMode: 'copy_and_bg',
      sceneId: 'sc_desk_1',
      sceneImageId: 'sc_desk_1',
      variantId: 'var_a',
      durationSec: 8,
    },
  });
  const doneBoth = await env.runner.executeTask(tBoth.taskId);
  assert.equal(doneBoth.status, 'done');
  assert.equal(videoCalls.length, 1);
  assert.ok(videoCalls[0].sourceVideoPath.endsWith('bp1_hero_main.mp4'));
  assert.ok(videoCalls[0].backgroundRefImagePath.endsWith('scene_desk_ref.png'));
  assert.ok(videoCalls[0].videoPrompt.includes('{{VIDEO1}}') && videoCalls[0].videoPrompt.includes('{{IMG1}}'));
  assert.ok(videoCalls[0].videoPrompt.includes('口播配音') && videoCalls[0].videoPrompt.includes('中文字幕'));
  assert.ok(videoCalls[0].videoPrompt.includes('严禁在背景中凭空新增、删减或替换任何原背景不存在的静态物件'));

  // 4) 原地重生成视频（regenerate_video）同样优先基于主图视频 + 场景图全能参考
  const savedVidId = doneBoth.resultIds[0];
  videoCalls.length = 0;
  const tRegen = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '原地重生成并只改背景',
    contextRefs: {
      mode: 'regenerate_video',
      contentType: 'video',
      videoId: savedVidId,
      profileId: 'bp1',
      imageEditMode: 'bg_only',
      sceneImageId: 'sc_desk_1',
      durationSec: 5,
    },
  });
  const doneRegen = await env.runner.executeTask(tRegen.taskId);
  assert.equal(doneRegen.status, 'done');
  assert.equal(videoCalls.length, 1);
  assert.ok(videoCalls[0].sourceVideoPath.endsWith('bp1_hero_main.mp4'));
  assert.ok(videoCalls[0].backgroundRefImagePath.endsWith('scene_desk_ref.png'));

  // 5) 商品无主图视频时，自动降级首帧图生视频（sourceVideoPath === ''）且仍遵守事实保真约束
  env.store.mutate((st) => {
    const p = st.baseProfiles.find((x) => x.id === 'bp1');
    p.mainVideo = '';
    if (Array.isArray(p.imageSets) && p.imageSets[0]) p.imageSets[0].mainVideo = '';
  });
  videoCalls.length = 0;
  const tFallback = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '无主图视频自动降级首帧图生视频',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'video',
      videoMode: 'ai_seedance',
      imageEditMode: 'copy_only',
      durationSec: 5,
    },
  });
  const doneFallback = await env.runner.executeTask(tFallback.taskId);
  assert.equal(doneFallback.status, 'done');
  assert.equal(videoCalls.length, 1);
  assert.equal(videoCalls[0].sourceVideoPath, '', '无主图视频时应平滑降级首帧图生视频');
  assert.ok(videoCalls[0].baseImagePath.length > 0);
  assert.ok(!videoCalls[0].videoPrompt.includes('{{VIDEO1}}'));

  // 6) jimeng-video-gen.mjs 协议完整性防线 + client.js 视频三模式弹窗渲染验证
  const vidScriptSrc = readScriptSource('jimeng-video-gen.mjs');
  assert.ok(vidScriptSrc.includes('uploadVideoToVod') && vidScriptSrc.includes('ApplyUploadInner') && vidScriptSrc.includes('CommitUploadInner'));
  assert.ok(vidScriptSrc.includes('buildUnifiedEditInput') && vidScriptSrc.includes('unified_edit_input') && vidScriptSrc.includes('{{VIDEO1}}') && vidScriptSrc.includes('{{IMG1}}'));

  // 恢复主图视频并在 VM 中渲染视频弹窗验证 UI 控件
  env.store.mutate((st) => {
    const p = st.baseProfiles.find((x) => x.id === 'bp1');
    p.mainVideo = 'bp1_hero_main.mp4';
  });
  const vm = await import('node:vm');
  const fullState = env.service.getFullState();
  const clientCode = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  const makeEl = () => ({
    innerHTML: '', style: {}, dataset: {},
    addEventListener: () => {}, removeEventListener: () => {},
    querySelector: () => makeEl(), querySelectorAll: () => [], closest: () => null, focus: () => {}, click: () => {},
  });
  const rootEl = makeEl();
  const sb = {
    console, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
    URL, encodeURIComponent, decodeURIComponent, Math, Date, JSON, Array, Object, String, Number, Boolean, RegExp, Promise, Error,
    window: { addEventListener: () => {}, removeEventListener: () => {}, location: { origin: 'http://127.0.0.1:8080', pathname: '/ecom-autopilot/' } },
    document: { getElementById: () => null, createElement: () => makeEl(), head: { appendChild: () => {} }, body: makeEl(), addEventListener: () => {}, removeEventListener: () => {}, activeElement: null },
    fetch: async (url) => ({
      ok: true, status: 200,
      json: async () => ({ ok: true, data: url.includes('/state') ? fullState : {} }),
      text: async () => JSON.stringify({ ok: true, data: url.includes('/state') ? fullState : {} }),
    }),
  };
  sb.window.document = sb.document;
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(
    clientCode.replace("container.addEventListener('click', onClick);", "window.__test = { ui, render, openVideoGenModal }; container.addEventListener('click', onClick);"),
    sb,
  );
  sb.window.__EcomAutopilotMount(rootEl, { apiBase: '/ecom-autopilot' });
  await new Promise((r) => setTimeout(r, 40));
  sb.window.__test.openVideoGenModal('bp1', { contextRefs: { imageEditMode: 'copy_and_bg' } });
  sb.window.__test.render();
  assert.ok(rootEl.innerHTML.includes('ea-rep-grid') && rootEl.innerHTML.includes('ea-rep-stage') && rootEl.innerHTML.includes('eaWizCopyTitle') && rootEl.innerHTML.includes('eaWizSwitchProfileSelect') && rootEl.innerHTML.includes('ea-btn-red'), '视频生成弹窗须与复刻窗口样式统一（左预览缩略图 + 右文案选项 + 右上角红色生成）');
  assert.ok(rootEl.innerHTML.includes('id="eaWizLiveModelSelect"') && rootEl.innerHTML.includes('id="eaWizLiveResSelect"'), '视频复刻窗口须支持模型与分辨率选择');
  assert.ok(rootEl.innerHTML.includes('换产品') && rootEl.innerHTML.includes('换背景') && rootEl.innerHTML.includes('换手模') && !rootEl.innerHTML.includes('data-wiz-live-edit="add_text"'), '唯一生产入口「造 Live」须仅保留 换产品/换背景/换手模 三模式');
});

test('场景图差异化高质感防撞图 + 算法人群标签化（就地编辑与三载体全链路埋词）', async () => {
  const seenScenePrompts = [];
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-gen.mjs') {
      seenScenePrompts.push(cfg.imagePrompt || '');
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return {
        ok: true,
        mode: 'jimeng_protocol',
        modelName: 'Seedream 5.5',
        resolution: '2k',
        outputPath: cfg.outputPath,
        outputFilename: cfg.outputFilename,
      };
    }
    return { ok: true };
  });

  const bp1 = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
  env.service.upsertProfile({
    ...bp1,
    shortTitle: 'iPhone18 Pro Max透明手机壳',
    sellingPoints: ['高透还原原机色', '镜头全包防摔', '轻薄裸机手感'],
  });

  // 1) 策划场景与文案：自动产出结构化算法人群标签 + 3个空间完全不同且高级的场景（零廉价书桌撞图）
  const planned = await env.runner.planScenesAndCopy({ profileId: 'bp1', count: 3, replace: true });
  assert.equal(planned.ok, true);
  assert.ok(Array.isArray(planned.audienceProfile.audienceTags) && planned.audienceProfile.audienceTags.length >= 5, '须产出至少 5 个算法人群标签');
  assert.ok(planned.audienceProfile.audienceTags.some((t) => /iPhone18 Pro Max/i.test(t)), '人群标签须自动提取具体机型词');
  assert.ok(planned.audienceProfile.audienceTags.includes('透明手机壳'), '人群标签须自动提取品类词');
  assert.equal(planned.sceneImages.length, 3);
  const visSet = new Set(planned.sceneImages.map((s) => s.visualSetting));
  assert.equal(visSet.size, 3, '3 个场景的 visualSetting 必须完全差异化，绝不能雷同');
  for (const sc of planned.sceneImages) {
    assert.ok(!/普通居家原木书桌|合上的银灰色笔记本电脑/.test(sc.prompt), '严禁再出现廉价出租屋书桌模板');
    assert.ok(sc.prompt.includes('iPhone 原相机') && sc.prompt.includes('严禁出现 AI 3D 渲染效果图感'), '提示词须强调真实居家/酒店 iPhone 原相机随手拍并杜绝 AI 样板间渲染感');
    assert.equal(/微水泥|洞石|侘寂|莱姆石/.test(sc.prompt), false, '背景图提示词严禁夹带易触发 3D 样板间渲染的室内设计套词');
  }

  // 2) 模拟用户通过 HTTP PATCH /profiles/:id/audience-tags 原地编辑人群标签，再策划文案全链路埋词
  const { createHttpHandler } = await import('../core/http-handler.mjs');
  const http = await import('node:http');
  const handler = createHttpHandler({ service: env.service, store: env.store, selectorsStore: env.selectorsStore, runner: env.runner });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/ecom-autopilot`;
  try {
    const customTags = ['iPhone18 Pro Max', '透明手机壳', '新手', '对镜拍', '穿搭'];
    const patchRes = await fetch(`${baseUrl}/profiles/bp1/audience-tags`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audienceTags: customTags }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.deepEqual(patchJson.data.audienceProfile.audienceTags, customTags);

    const replanned = await env.runner.planScenesAndCopy({ profileId: 'bp1', count: 3, replace: true });
    assert.deepEqual(replanned.audienceProfile.audienceTags, customTags, '用户编辑锁定的人群标签须在重新策划时保持生效');
    const v0 = replanned.sceneImages[0].variants[0];
    assert.ok(v0.productCard.title.includes('iPhone18 Pro Max') || v0.productCard.title.includes('对镜拍') || v0.productCard.title.includes('穿搭'), '商品卡标题须布局人群标签');
    assert.ok(v0.graphicNote.hashtags.includes('对镜拍') && v0.graphicNote.hashtags.includes('穿搭'), '带货图文话题须布局人群标签');
    assert.ok(v0.shortVideo.hashtags.includes('对镜拍') && v0.shortVideo.hashtags.includes('穿搭'), '带货视频话题须布局人群标签');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 3) 即使历史场景存有旧「普通居家原木书桌」prompt，执行补齐场景图时也自动升级为 3 套互不雷同的高级实拍提示词
  env.store.mutate((st) => {
    const p = st.baseProfiles.find((x) => x.id === 'bp1');
    p.sceneImages.forEach((sc) => {
      sc.image = '';
      sc.visualSetting = '';
      sc.prompt = '第一人称视角手机原相机 26mm 主摄日常随手实拍：普通居家原木书桌前第一人称随手实拍环境（合上的银灰色笔记本电脑一角）';
    });
  });
  seenScenePrompts.length = 0;
  const fillTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '为商品补齐缺失场景图',
    contextRefs: { mode: 'generate_scenes', profileId: 'bp1', fillMissing: true, sceneCount: 3 },
  });
  const fillDone = await env.runner.executeTask(fillTask.taskId);
  assert.equal(fillDone.status, 'done');
  assert.equal(seenScenePrompts.length, 3);
  assert.equal(new Set(seenScenePrompts).size, 3, '补齐的 3 张场景图提示词必须完全不同，杜绝生出一样的图');
  for (const pr of seenScenePrompts) {
    assert.ok(!/普通居家原木书桌|合上的银灰色笔记本电脑/.test(pr), '旧廉价书桌提示词须自动淘汰升级');
    assert.ok(pr.includes('对镜拍') && pr.includes('穿搭'), '场景图提示词须注入人群标签调性');
  }

  // 4) 前端 VM 渲染校验：详情页「场景与文案」展示标签化人群胶囊、添加标签输入框与空间调性输入框
  const vm = await import('node:vm');
  const fullState = env.service.getFullState();
  const clientCode = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  const makeEl = () => ({
    innerHTML: '', style: {}, dataset: {},
    addEventListener: () => {}, removeEventListener: () => {},
    querySelector: () => makeEl(), querySelectorAll: () => [], closest: () => null, focus: () => {}, click: () => {},
  });
  const rootEl = makeEl();
  const sb = {
    console, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
    URL, encodeURIComponent, decodeURIComponent, Math, Date, JSON, Array, Object, String, Number, Boolean, RegExp, Promise, Error,
    window: { addEventListener: () => {}, removeEventListener: () => {}, location: { origin: 'http://127.0.0.1:8080', pathname: '/ecom-autopilot/' } },
    document: { getElementById: () => null, createElement: () => makeEl(), head: { appendChild: () => {} }, body: makeEl(), addEventListener: () => {}, removeEventListener: () => {}, activeElement: null },
    fetch: async (url) => ({
      ok: true, status: 200,
      json: async () => ({ ok: true, data: url.includes('/state') ? fullState : {} }),
      text: async () => JSON.stringify({ ok: true, data: url.includes('/state') ? fullState : {} }),
    }),
  };
  sb.window.document = sb.document;
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(
    clientCode.replace("container.addEventListener('click', onClick);", "window.__test = { ui, render, openProductDetail, openImgPreviewGroup }; container.addEventListener('click', onClick);"),
    sb,
  );
  sb.window.__EcomAutopilotMount(rootEl, { apiBase: '/ecom-autopilot' });
  await new Promise((r) => setTimeout(r, 40));
  sb.window.__test.openProductDetail('bp1', 'assets');
  sb.window.__test.ui.peSubTab = 'selling';
  sb.window.__test.render();
  assert.ok(rootEl.innerHTML.includes('人群标签'), '详情页卖点页签须展示「人群标签」标签栏');
  assert.ok(rootEl.innerHTML.includes('iPhone18 Pro Max') && rootEl.innerHTML.includes('对镜拍') && rootEl.innerHTML.includes('穿搭'), '详情页须渲染离散的人群标签胶囊');
  assert.ok(rootEl.innerHTML.includes('eaAddAudienceTagInput'), '详情页须提供人群标签就地添加输入框');
  sb.window.__test.openImgPreviewGroup('main', 0);
  assert.ok(rootEl.innerHTML.includes('eaImgPreviewBackdrop') && rootEl.innerHTML.includes('主图 1'), '产品详情页主图缩略图须正常打开原图查看器');
  sb.window.__test.openImgPreviewGroup('detail', 0);
  assert.ok(rootEl.innerHTML.includes('eaImgPreviewBackdrop') && rootEl.innerHTML.includes('详情图 1'), '产品详情页详情图缩略图须正常打开原图查看器');
  sb.window.__test.openImgPreviewGroup('scenes', 0);
  assert.ok(rootEl.innerHTML.includes('eaImgPreviewBackdrop') && rootEl.innerHTML.includes('新窗口打开原图'), '场景图缩略图须打开全屏原图查看器');
  sb.window.__test.ui.imgPreview = null;
  sb.window.__test.ui.taskModal = {
    command: 'publish_product',
    heading: '执行结果',
    prompt: '测试凭证缩略图',
    chips: [],
    contextRefs: {},
    task: {
      taskId: 't_proof_1',
      status: 'done',
      stepIndex: 3,
      logs: [],
      resultLines: [{ label: '测试商品', status: '已发布', ok: true, proofImage: '001.jpg', newImage: '002.jpg', previousImage: '003.jpg' }],
    },
  };
  sb.window.__test.render();
  assert.ok(rootEl.innerHTML.includes('ea-proof-img" data-preview-img="001.jpg"'), '执行结果页网页凭证缩略图须接入原图查看器');
  assert.ok(rootEl.innerHTML.includes('data-preview-img="002.jpg"') && rootEl.innerHTML.includes('data-preview-img="003.jpg"'), '执行结果页新旧对比缩略图须接入原图查看器');
});

test('带货图文发布防误报（Aurora挂车强校验 + 标题/小黄车≤12字隔离）+ 去书面化口语种草文案', async () => {
  // 1) 发布脚本协议防线：支持 .aurora-drawer-section、隔离图文标题与小黄车标题(≤12字)、拒绝假成功
  const notePubSrc = readScriptSource('douyin-note-publish.mjs');
  assert.ok(notePubSrc.includes('.aurora-drawer-section'), '图文发布脚本须兼容抖店新版 .aurora-drawer-section 抽屉');
  assert.ok(notePubSrc.includes("if (ph.includes('小黄车')) return false;"), '图文主标题匹配必须严格排除小黄车标题输入框');
  assert.ok(notePubSrc.includes('buildSafeCartTitle') && notePubSrc.includes('Math.min(12'), '小黄车标题必须严格控制在 12 字以内');
  assert.ok(notePubSrc.includes('MOUNT_PRODUCT_FAILED') && notePubSrc.includes('请选择关联商品'), '未成功挂车时必须硬拦截并中止发布');
  assert.ok(notePubSrc.includes('PUBLISH_VALIDATION_FAILED') && notePubSrc.includes('PUBLISH_NOT_CONFIRMED'), '表单仍有报错或弹窗未关闭时严禁误报发布成功');
  // 1.5) 0-Token 稳定性防回归：按钮优先级防点歪外层 div + 配图上传完成轮询 + 语义弹窗定位 + Lexical 键盘清空 + 已全局移除看后搜填词
  assert.ok(notePubSrc.includes('isInnermostLeafDiv') && notePubSrc.includes("root.querySelectorAll('button, a, [role=\"button\"]')"), 'smartClickByTexts 须优先命中真实交互按钮且排除外层宽表单 div');
  assert.ok(notePubSrc.includes('waitForImagesUploaded') && notePubSrc.includes("hasOverlay(page, 'product_picker')"), '须等配图上传完成再挂载商品并校验选品弹窗确实已打开');
  assert.ok(notePubSrc.includes("hasOverlay(page, 'music_picker')") && notePubSrc.includes("press('ControlOrMeta+A')"), '须校验选音乐弹窗打开并用真实键盘清空 Lexical 正文编辑器');
  assert.equal(notePubSrc.includes('fillAfterSearchKeywords') || notePubSrc.includes('看后搜'), false, '看后搜词功能已全局移除，发布脚本不得再填写看后搜配置');

  // 2) runner 透传 <=10 字 cartTitle，且脚本返回挂车失败时队列严禁标为 published 并保留 proofImage
  const seenNotePubCfgs = [];
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'douyin-note-publish.mjs') {
      seenNotePubCfgs.push(cfg);
      return {
        ok: false,
        code: 'MOUNT_PRODUCT_FAILED',
        stage: 'douyin_note_mount_verify',
        reason: '点击确定后商品仍未成功挂车（表单仍提示「请选择关联商品」）',
        proofImage: '001.jpg',
      };
    }
    return { ok: true };
  });

  const bp1 = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
  env.service.upsertProfile({
    ...bp1,
    shortTitle: 'iPhone18ProMax高透防摔手机壳',
    sellingPoints: ['酒红透感', '边边防磕碰'],
    publishStatus: 'published',
    douyinProductId: '3857132808749318280',
  });
  const savedNote = env.service.saveGeneratedNote({
    note: {
      baseProfileId: 'bp1',
      douyinProductId: '3857132808749318280',
      paradigm: '开箱实测',
      title: '这酒红透感绝了！搭新款苹果手感超顺^_^',
      body: '是软fufu的质感，边边能防磕碰，显气质～',
      hashtags: ['手机壳', '防摔手机壳', 'iphone18promax'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  const pubTask = env.service.dispatchTask({
    command: 'publish_product',
    prompt: '发布带货图文测试防误报',
    contextRefs: { queueIds: [savedNote.queueId] },
  });
  const pubRes = await env.runner.executeTask(pubTask.taskId);
  assert.notEqual(pubRes.status, 'done', '挂车失败时任务严禁标记为 done');
  assert.equal(seenNotePubCfgs.length, 1);
  assert.ok(seenNotePubCfgs[0].cartTitle.length > 0 && seenNotePubCfgs[0].cartTitle.length <= 10, '透传的小黄车标题须精简在 10 字以内');
  const qAfter = env.store.read().queue.find((q) => q.id === savedNote.queueId);
  assert.equal(qAfter.publishStatus, 'failed', '挂车失败时队列项须标为 failed，严禁标为 published');

  // 3) 高信息量口语化种草文案防线：拒绝书面机器腔且具备分段细节+劝退边界+互动提问
  const planned = await env.runner.planScenesAndCopy({ profileId: 'bp1', count: 2, replace: true });
  const v0 = planned.sceneImages[0].variants[0];
  assert.equal(/平时在「|专门把|实拍分享｜|核心表现集中在/.test(v0.graphicNote.title + v0.graphicNote.body), false, '图文文案不得出现书面化机器套话');
  assert.ok(v0.graphicNote.body.length >= 90 && v0.graphicNote.body.length <= 420, '图文正文须具备高信息增量（含实拍细节、劝退边界与评论提问）');

  // 4) 已发布图文与视频均支持重新发布（不触发自身 7 天查重拦截）
  env.store.ensureDirs();
  const fakeMp4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x55)]);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'repub_vid.mp4'), fakeMp4);
  const savedVid = env.service.saveGeneratedVideo({
    video: {
      baseProfileId: 'bp1',
      douyinProductId: '3857132808749318280',
      paradigm: '开箱上手',
      title: '这酒红透感视频也绝了！上手超顺^_^',
      body: '摸着超顺手，边边能防磕碰～',
      hashtags: ['手机壳', '防摔手机壳'],
      videoFile: 'repub_vid.mp4',
      coverImage: '001.jpg',
    },
  });
  // 将图文与视频均标为已发布（产生赛马记录）
  env.service.updatePublishStatus({
    items: [
      { queueId: savedNote.queueId, status: 'published', douyinProductId: '3857132808749318280', douyinNoteId: '7799000000000000001' },
      { queueId: savedVid.queueId, status: 'published', douyinProductId: '3857132808749318280', douyinVideoId: '7799000000000000002' },
    ],
  });
  const noteRace = env.store.read().raceMetrics.find((r) => r.noteId === savedNote.noteId);
  const vidRace = env.store.read().raceMetrics.find((r) => r.videoId === savedVid.videoId);
  assert.ok(noteRace && vidRace);

  // 通过 raceId / noteId / videoId 均可重新入队并正常派发 publish_product 任务
  const rqNote = env.service.prepareRepublish({ raceId: noteRace.id });
  assert.equal(rqNote.publishStatus, 'ready');
  const noteRepubTask = env.service.dispatchTask({ command: 'publish_product', prompt: '重新发布已发布图文', contextRefs: { queueIds: [rqNote.id] } });
  assert.ok(noteRepubTask.taskId, '已发布图文重新发布不应被自身赛马记录 7 天查重拦截');

  const rqVid = env.service.prepareRepublish({ videoId: savedVid.videoId });
  assert.equal(rqVid.publishStatus, 'ready');
  const vidRepubTask = env.service.dispatchTask({ command: 'publish_product', prompt: '重新发布已发布视频', contextRefs: { queueIds: [rqVid.id] } });
  assert.ok(vidRepubTask.taskId, '已发布视频重新发布不应被自身赛马记录 7 天查重拦截');

  // 5) 小红书原生日常手写/便签排版防线（彻底去除居中商业广告大黑字横幅味）
  const xhsPlan = await planMainImageSet({
    profile: env.store.read().baseProfiles.find((p) => p.id === 'bp1'),
    imageEntries: [
      { index: 0, filename: '001.jpg', filePath: '' },
      { index: 1, filename: '002.jpg', filePath: '' },
    ],
    imageEditMode: 'copy_only',
  });
  assert.ok(xhsPlan.items[0].imagePrompt.includes('小红书') && xhsPlan.items[0].imagePrompt.includes('手写'), '首图排版须采用小红书圆润手写体双色描边风格');
  assert.equal(xhsPlan.items[0].imagePrompt.includes('居中工整对齐'), false, '严禁再使用死板的居中商业广告海报排版');
  assert.ok(xhsPlan.items[1].imagePrompt.includes('便签') || xhsPlan.items[1].imagePrompt.includes('手帐'), '内页副图须采用轻盈手帐便签/手写角注风');
});

test('视频封面只加文案和背景必带封面文案 + 全局 0-Token 实时提示词预览与用户微调直通', async () => {
  const seenImgPrompts = [];
  const seenVidPrompts = [];
  const fakeMp4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x66)]);
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-gen.mjs') {
      seenImgPrompts.push({ prompt: cfg.imagePrompt || '', bgRef: cfg.backgroundRefImagePath || '' });
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return { ok: true, mode: 'jimeng_protocol', modelName: 'Seedream 5.5', resolution: '2k', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    if (scriptName === 'jimeng-video-gen.mjs') {
      seenVidPrompts.push({ prompt: cfg.videoPrompt || '', srcVid: cfg.sourceVideoPath || '' });
      fs.writeFileSync(cfg.outputPath, fakeMp4);
      return { ok: true, mode: 'jimeng_video_protocol', modelName: 'Seedance 2.5', durationSec: 5, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    return { ok: true };
  });

  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'vid_hero.mp4'), fakeMp4);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'sc_cafe_ref.png'), TINY_PNG);
  const bp1 = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
  env.service.upsertProfile({
    ...bp1,
    shortTitle: 'iPhone18 Pro Max透明壳',
    sellingPoints: ['酒红透感', '边边防磕碰'],
    mainVideo: 'vid_hero.mp4',
    sceneImages: [{ id: 'sc_cafe_1', scene: '精品咖啡馆洞石窗边', image: 'sc_cafe_ref.png' }],
  });
  const savedVid = env.service.saveGeneratedVideo({
    video: {
      baseProfileId: 'bp1',
      douyinProductId: '3857132808749318280',
      paradigm: '开箱上手',
      title: '这酒红透感绝了！搭新款苹果手感超顺^_^',
      body: '摸着超顺手，边边能防磕碰～',
      hashtags: ['手机壳', '防摔手机壳'],
      videoFile: 'vid_hero.mp4',
      coverImage: '001.jpg',
      coverCopy: '', // 故意留空，模拟老视频未保存 coverCopy 的场景
    },
  });

  // 1) 视频详情页生成封面选「只加文案和背景」：即使 video.coverCopy 为空且存在场景参考图，仍必须兜底加入文案，严禁回退「不添加任何文字」
  const tCover = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '生成封面',
    contextRefs: {
      mode: 'regenerate_video_cover',
      contentType: 'video',
      videoId: savedVid.videoId,
      profileId: 'bp1',
      imageEditMode: 'copy_and_bg',
      sceneImageId: 'sc_cafe_1',
    },
  });
  const doneCover = await env.runner.executeTask(tCover.taskId);
  assert.equal(doneCover.status, 'done');
  assert.equal(seenImgPrompts.length, 1);
  assert.ok(seenImgPrompts[0].bgRef.endsWith('sc_cafe_ref.png'), '须带入所选场景参考图');
  assert.ok(seenImgPrompts[0].prompt.includes('{{IMG2}}'), '须使用双参考图换背景提示词');
  assert.equal(seenImgPrompts[0].prompt.includes('画面不添加任何文字'), false, '只加文案和背景模式严禁回退成无字图');
  assert.ok(seenImgPrompts[0].prompt.includes('这酒红透感绝了'), 'coverCopy 为空时须自动从视频标题兜底封面文案');

  // 2) HTTP POST /prompts/preview 实时返回真实提示词（覆盖视频封面、主图视频、商品卡、图文、场景图）
  const { createHttpHandler } = await import('../core/http-handler.mjs');
  const http = await import('node:http');
  const handler = createHttpHandler({ service: env.service, store: env.store, selectorsStore: env.selectorsStore, runner: env.runner });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/ecom-autopilot`;
  try {
    const pvCoverRes = await fetch(`${baseUrl}/prompts/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        profileId: 'bp1',
        contextRefs: { mode: 'regenerate_video_cover', contentType: 'video', videoId: savedVid.videoId, imageEditMode: 'copy_and_bg', sceneImageId: 'sc_cafe_1' },
      }),
    });
    const pvCover = (await pvCoverRes.json()).data;
    assert.ok(pvCover.prompt.includes('{{IMG2}}') && pvCover.prompt.includes('这酒红透感绝了'), '视频封面预览提示词须同时含场景参考与封面文案');

    const pvVidRes = await fetch(`${baseUrl}/prompts/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        profileId: 'bp1',
        contextRefs: { contentType: 'video', videoMode: 'ai_seedance', imageEditMode: 'copy_only' },
      }),
    });
    const pvVid = (await pvVidRes.json()).data;
    assert.ok(pvVid.prompt.includes('{{VIDEO1}}') && pvVid.prompt.includes('口播配音'), '主图视频预览提示词须包含 {{VIDEO1}} 与口播字幕约束');

    const pvCardRes = await fetch(`${baseUrl}/prompts/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        profileId: 'bp1',
        contextRefs: { contentType: 'card', imageEditMode: 'copy_only' },
      }),
    });
    const pvCard = (await pvCardRes.json()).data;
    assert.ok(pvCard.prompt.includes('小红书') && pvCard.prompt.includes('保留背景'), '商品卡预览提示词须返回真实即梦提示词');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 3) 用户微调输入框提示词（customFinalPrompt: true）须直接透传给即梦生图/视频脚本
  const customEdited = '将{{IMG1}}主体完整保留，置入{{IMG2}}窗边光影，左上角小红书手写大字「用户自定义微调标题」';
  seenImgPrompts.length = 0;
  const tCustomCover = env.service.dispatchTask({
    command: 'generate_image',
    prompt: customEdited,
    contextRefs: {
      mode: 'regenerate_video_cover',
      contentType: 'video',
      videoId: savedVid.videoId,
      profileId: 'bp1',
      imageEditMode: 'copy_and_bg',
      sceneImageId: 'sc_cafe_1',
      customFinalPrompt: true,
    },
  });
  await env.runner.executeTask(tCustomCover.taskId);
  assert.equal(seenImgPrompts[0].prompt, customEdited, '用户微调后的生图提示词须直通传给即梦');

  const customVidEdited = '对{{VIDEO1}}原主图视频保留商品与原背景，仅叠加自定义口播「这款壳手感真的绝了」与同步手写字幕';
  seenVidPrompts.length = 0;
  const tCustomVid = env.service.dispatchTask({
    command: 'generate_image',
    prompt: customVidEdited,
    contextRefs: {
      mode: 'regenerate_video',
      contentType: 'video',
      videoId: savedVid.videoId,
      profileId: 'bp1',
      imageEditMode: 'copy_only',
      customFinalPrompt: true,
    },
  });
  await env.runner.executeTask(tCustomVid.taskId);
  assert.equal(seenVidPrompts[0].prompt, customVidEdited, '用户微调后的视频提示词须直通传给即梦');
});

test('极简内容循环 v2：GPM单指标基准与4态判定 + 赢家清单与单变量变体止损(5条上限/连输2条) + 红线硬锁 + 场景图解耦复用', async () => {
  const {
    computeAccountGpmBaseline,
    evaluateGpmVerdict,
    buildWinnerRegistry,
  } = await import('../core/gpm-loop.mjs');

  // 1) 冷启动 0 单边界保护：均值 = 0 时绝不把 GPM=0 误判为赢
  const zeroBase = computeAccountGpmBaseline([
    { id: 'r1', exposure: 1500, orders: 0, price: 20, daysOnline: 4, status: '观察中' },
  ]);
  assert.equal(zeroBase.baselineGpm, 0);
  const zeroVerdict = evaluateGpmVerdict({ exposure: 1500, orders: 0, price: 20, daysOnline: 4 }, zeroBase);
  assert.equal(zeroVerdict.verdict, 'lose', '曝光达标但 0 单即使均值=0 也必须判输');

  // 2) 近 14 天账号均值 + 4 态判定（待观察 / 输 / 赢 / 强赢）
  const nowIsoStr = new Date().toISOString();
  const sampleMetrics = [
    { id: 'w1', baseProfileId: 'bp1', sellingPoint: '镜头全包', sceneId: 'sc1', sceneName: '咖啡馆窗边', exposure: 2000, orders: 2, price: 20, daysOnline: 4, status: '优胜加推', updatedAt: nowIsoStr }, // GPM = 20
    { id: 'w2', baseProfileId: 'bp1', sellingPoint: '高透防摔', sceneId: 'sc2', sceneName: '对镜拍', exposure: 1000, orders: 3, price: 20, daysOnline: 4, status: '优胜加推', updatedAt: nowIsoStr },   // GPM = 60
    { id: 'l1', baseProfileId: 'bp1', sellingPoint: '轻薄手感', sceneId: 'sc3', sceneName: '地铁通勤', exposure: 2000, orders: 1, price: 20, daysOnline: 4, status: '优胜加推', updatedAt: nowIsoStr }, // GPM = 10
  ];
  // 均值 = (20 + 60 + 10) / 3 = 30
  const base14 = computeAccountGpmBaseline(sampleMetrics);
  assert.equal(base14.mode, 'mean_14d');
  assert.equal(base14.baselineGpm, 30);
  assert.equal(evaluateGpmVerdict({ exposure: 500, orders: 0, price: 20, daysOnline: 1 }, base14).verdict, 'observing', '曝光<1000且未满T+3判待观察');
  assert.equal(evaluateGpmVerdict({ exposure: 600, orders: 0, price: 20, daysOnline: 3 }, base14).verdict, 'lose', 'T+3仍不足1000曝光视同输');
  assert.equal(evaluateGpmVerdict({ exposure: 2000, orders: 1, price: 20, daysOnline: 4 }, base14).verdict, 'lose', '曝光达标且GPM<均值判输');
  assert.equal(evaluateGpmVerdict({ exposure: 1000, orders: 2, price: 20, daysOnline: 4 }, base14).verdict, 'win', 'GPM=40 >= 均值30 判赢');
  assert.equal(evaluateGpmVerdict({ exposure: 1000, orders: 3, price: 20, daysOnline: 4 }, base14).verdict, 'strong_win', 'GPM=60 >= 2x均值30 判强赢');

  // 3) 赢家清单 + 连续 2 条变体低于均值自动止损归档 + 商品卡≥5赢家触发迁移信号
  const regMetrics = [
    { id: 'win_a', contentType: 'card', baseProfileId: 'bp1', sellingPoint: '镜头全包', sceneId: 'sc1', sceneName: '咖啡馆', comboKey: 'bp1::镜头全包::sc1', exposure: 1000, orders: 3, price: 20, daysOnline: 5, title: '主赢家A', createdAt: '2026-12-01T01:00:00Z', updatedAt: nowIsoStr },
    { id: 'win_a_v1', contentType: 'card', baseProfileId: 'bp1', sellingPoint: '镜头全包', sceneId: 'sc1', sceneName: '咖啡馆', comboKey: 'bp1::镜头全包::sc1', parentWinnerRaceId: 'win_a', variantAxis: 'hook', exposure: 1200, orders: 0, price: 20, daysOnline: 4, title: '变体1输', createdAt: '2026-12-01T02:00:00Z', updatedAt: nowIsoStr },
    { id: 'win_a_v2', contentType: 'card', baseProfileId: 'bp1', sellingPoint: '镜头全包', sceneId: 'sc1', sceneName: '咖啡馆', comboKey: 'bp1::镜头全包::sc1', parentWinnerRaceId: 'win_a', variantAxis: 'visual', exposure: 1200, orders: 0, price: 20, daysOnline: 4, title: '变体2连输', createdAt: '2026-12-01T03:00:00Z', updatedAt: nowIsoStr },
    // 另外 5 条不同活跃商品卡赢家，验证 cardWinnerCount >= 5 触发跨载体迁移提示
    ...[1, 2, 3, 4, 5].map((n) => ({
      id: `card_w_${n}`, contentType: 'card', baseProfileId: 'bp1', sellingPoint: `卖点${n}`, sceneId: `sc_w_${n}`, sceneName: `场景${n}`, comboKey: `bp1::卖点${n}::sc_w_${n}`, exposure: 1000, orders: 2, price: 20, daysOnline: 4, title: `卡赢家${n}`, updatedAt: nowIsoStr,
    })),
  ];
  const reg = buildWinnerRegistry({ raceMetrics: regMetrics, baseProfiles: [], baseline: { baselineGpm: 30 } });
  const winAEntry = reg.comboIndex.get('bp1::镜头全包::sc1');
  assert.ok(winAEntry && winAEntry.archived, '连续 2 条变体低于账号均值必须自动止损归档');
  assert.equal(winAEntry.consecutiveLosses, 2);
  assert.equal(reg.dailyMix.targetProvenPct, 70, '今日配比统一为 70/20/10 口径');
  assert.equal(reg.dailyMix.targetVariantPct, 20);
  assert.equal(reg.dailyMix.targetExplorePct, 10);
  assert.equal('upgradeSignals' in reg, false, '已移除未使用的旧商品卡迁移信号，避免与新配额冲突');

  // 4) 真实环境集成：止损 0-Token 硬锁 + 策略判输与物理下架硬锁解耦 + 合规红线 0-Token 拦截 + 解耦场景图复用 + 单变量变体直通
  const seenCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    seenCalls.push({ scriptName, prompt: cfg.imagePrompt || cfg.videoPrompt || '', bgRef: cfg.backgroundRefImagePath || '' });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return { ok: true, mode: 'jimeng_protocol', modelName: 'Seedream 5.5', resolution: '2k', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
  });

  // 写入共享场景图 sc_bg_shared，并让另一个卖点×场景 sc_combo_b 通过 bgSceneRefId 复用它
  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'shared_bg.png'), TINY_PNG);
  env.store.mutate((s) => {
    const bp = s.baseProfiles.find((p) => p.id === 'bp1');
    bp.publishStatus = 'published';
    bp.douyinProductId = '379012776055131379';
    bp.sceneImages = [
      { id: 'sc_bg_shared', scene: '落地窗洞石圆桌', sellingPoint: '高透不发黄', image: 'shared_bg.png', variants: [] },
      { id: 'sc_combo_b', scene: '防摔上手实测', sellingPoint: '镜头全包', image: '', bgSceneRefId: 'sc_bg_shared', variants: [] },
    ];
    // 写入 1 条已止损的赢家（连输 2 条变体）、1 条活跃赢家、1 条 T+3 有 600 曝光但 0 单的策略输家
    s.raceMetrics = [
      { id: 'r_win_active', contentType: 'card', baseProfileId: 'bp1', sellingPoint: '镜头全包', sceneId: 'sc_combo_b', comboKey: 'bp1::镜头全包::sc_combo_b', title: '镜头全包实拍赢家', image: '001.jpg', price: 20, gmv: 120, exposure: 1000, clicks: 80, orders: 6, daysOnline: 4, daysZeroExposure: 0, status: '优胜加推', updatedAt: nowIsoStr },
      { id: 'r_win_stopped', contentType: 'card', baseProfileId: 'bp1', sellingPoint: '高透不发黄', sceneId: 'sc_bg_shared', comboKey: 'bp1::高透不发黄::sc_bg_shared', title: '已止损老赢家', image: '001.jpg', price: 20, gmv: 80, exposure: 1000, clicks: 50, orders: 4, daysOnline: 6, daysZeroExposure: 0, status: '优胜加推', createdAt: '2026-12-01T01:00:00Z', updatedAt: nowIsoStr },
      { id: 'r_stop_v1', contentType: 'card', baseProfileId: 'bp1', sellingPoint: '高透不发黄', sceneId: 'sc_bg_shared', comboKey: 'bp1::高透不发黄::sc_bg_shared', parentWinnerRaceId: 'r_win_stopped', variantAxis: 'hook', title: '止损变体1', image: '001.jpg', price: 20, gmv: 0, exposure: 1200, clicks: 10, orders: 0, daysOnline: 5, daysZeroExposure: 0, status: '观察中', createdAt: '2026-12-01T02:00:00Z', updatedAt: nowIsoStr },
      { id: 'r_stop_v2', contentType: 'card', baseProfileId: 'bp1', sellingPoint: '高透不发黄', sceneId: 'sc_bg_shared', comboKey: 'bp1::高透不发黄::sc_bg_shared', parentWinnerRaceId: 'r_win_stopped', variantAxis: 'visual', title: '止损变体2', image: '001.jpg', price: 20, gmv: 0, exposure: 1200, clicks: 10, orders: 0, daysOnline: 4, daysZeroExposure: 0, status: '观察中', createdAt: '2026-12-01T03:00:00Z', updatedAt: nowIsoStr },
      { id: 'r_lose_has_exp', contentType: 'card', baseProfileId: 'bp1', sellingPoint: '轻薄软边', sceneId: 'sc_other', comboKey: 'bp1::轻薄软边::sc_other', title: 'T+3不足千曝但有曝光', image: '001.jpg', price: 20, gmv: 0, exposure: 600, clicks: 8, orders: 0, daysOnline: 3, daysZeroExposure: 0, status: '观察中', updatedAt: nowIsoStr },
    ];
  });

  // 4a) 策略判输与物理防误删硬锁解耦校验
  const fullState = env.service.getFullState();
  const loseWithExp = fullState.raceMetrics.find((r) => r.id === 'r_lose_has_exp');
  assert.equal(loseWithExp.gpmVerdict.verdict, 'lose', 'T+3 600曝光0单策略上须判输并提示换组合');
  assert.equal(loseWithExp.canSingleDelist, false, '有曝光链接仍受物理防误删硬锁保护，禁止误删');

  // 4b) 已止损赢家禁止继续追变体（0-Token 拦截）
  assert.throws(
    () => env.service.dispatchTask({
      command: 'generate_image',
      prompt: '',
      contextRefs: { contentType: 'card', profileId: 'bp1', parentWinnerRaceId: 'r_win_stopped', variantAxis: 'structure' },
    }),
    (err) => err.code === 'WINNER_VARIANT_STOP_LOSS',
    '已触发连输2条止损的赢家必须在 dispatchTask 阶段被 0-Token 拦截',
  );

  // 4c) 活跃赢家单变量追变体（只换开头钩子）+ 通过 bgSceneRefId 复用共享场景图
  const chaseTask = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: {
      contentType: 'card',
      profileId: 'bp1',
      imageScope: 'first',
      imageEditMode: 'copy_and_bg',
      sceneId: 'sc_combo_b',
      parentWinnerRaceId: 'r_win_active',
      variantAxis: 'hook',
    },
  });
  const chaseDone = await env.runner.executeTask(chaseTask.taskId);
  assert.equal(chaseDone.status, 'done');
  assert.ok(seenCalls[0].bgRef.endsWith('shared_bg.png'), '解耦组合 sc_combo_b 须通过 bgSceneRefId 复用共享场景图 shared_bg.png');
  const chasedQueue = env.store.read().queue.find((q) => q.parentWinnerRaceId === 'r_win_active');
  assert.ok(chasedQueue && chasedQueue.variantAxis === 'hook' && chasedQueue.comboKey === 'bp1::镜头全包::sc_combo_b', '追变体产物须完整落库 parentWinnerRaceId、variantAxis 与 comboKey');

  // 4d) 红线清单 0-Token 全局硬拦截（HTTP POST /redlines + DELETE /redlines/:id）
  const { createHttpHandler } = await import('../core/http-handler.mjs');
  const http = await import('node:http');
  const handler = createHttpHandler({ service: env.service, store: env.store, selectorsStore: env.selectorsStore, runner: env.runner });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/ecom-autopilot`;
  try {
    const addRes = await fetch(`${baseUrl}/redlines`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phrase: '军工级防爆', reason: '平台判定虚构功效处罚' }),
    });
    const added = (await addRes.json()).data;
    assert.ok(added.item && added.item.phrase === '军工级防爆');

    assert.throws(
      () => env.service.saveGeneratedCard({
        profile: { parentId: 'bp1', mainImages: ['001.jpg'] },
        queueItem: { baseProfileId: 'bp1', skuBind: '高透经典版', title: '新款苹果壳军工级防爆保护套', price: 19.9, image: '001.jpg' },
      }),
      (err) => err.code === 'BANNED_WORD_BLOCKED',
      '命中红线清单的表达必须在本地 0-Token 硬拦截',
    );

    const delRes = await fetch(`${baseUrl}/redlines/${encodeURIComponent(added.item.id)}`, { method: 'DELETE' });
    assert.equal((await delRes.json()).ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 5) 内容即定向：策划引擎须产出「人群高流量选题(topic) + KOC 真实经历创需求(kocAngle) + 独立视觉背景(scene)」，杜绝产品说明书式功能场景
  const { planProductScenesAndCopy } = await import('../core/drafting.mjs');
  const plannedTopics = await planProductScenesAndCopy({
    dshCtx: null,
    profile: env.store.read().baseProfiles.find((p) => p.id === 'bp1'),
    count: 3,
  });
  assert.equal(plannedTopics.scenes.length, 3);
  for (const sc of plannedTopics.scenes) {
    assert.ok(sc.topic && sc.topic.length >= 6, '每个组合须产出明确的人群流量选题 topic');
    assert.ok(sc.kocAngle && sc.kocAngle.length >= 16, '每个组合须产出 KOC 真实体验/故事切入 kocAngle');
    assert.equal(/通勤挤地铁|防滑脱|放桌面防刮花/.test(sc.topic), false, '选题严禁退化成产品说明书式硬广场景');
    assert.ok(sc.sellingPoint, '每个选题组合须明确自然植入的核心卖点');
  }
  assert.ok(plannedTopics.scenes.some((s) => /选壳|配色|手滑|摔机/.test(s.topic)), '新机人群选题须命中真实高热兴趣方向');
});

test('两段解耦生图 + 即梦原生统一样式排版（扩图避让主体 + 细节手绘焦点箭头 + 逐字零错字硬锁）', async () => {
  const seen = [];
  const env = makeEnv(async (scriptName, cfg) => {
    seen.push({ scriptName, cfg });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return { ok: true, mode: 'jimeng_protocol', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
  });

  // 1) 为商品写入第 2 套「已换好背景的无字底图套图」set_clean_bg
  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'clean_bg_1.jpg'), TINY_PNG);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'clean_bg_2.jpg'), TINY_PNG);
  env.store.mutate((s) => {
    const bp = s.baseProfiles.find((p) => p.id === 'bp1');
    bp.imageSets.push({
      id: 'set_clean_bg',
      name: '套图2·居家无字底图',
      mainImages: ['clean_bg_1.jpg', 'clean_bg_2.jpg', 'clean_bg_1.jpg'],
      detailImages: [],
      specImages: {},
    });
  });

  // 2) 预览接口直接返回即梦原生扩图排版提示词（含统一风格锁 + 扩图避让主体 + 逐字防错字硬锁）
  const pv = await env.runner.previewPrompt({
    profileId: 'bp1',
    contextRefs: {
      contentType: 'note',
      imageMode: 'ai_ugc',
      imageEditMode: 'copy_only',
      sourceImageSetId: 'set_clean_bg',
    },
  });
  assert.ok(pv.prompt.includes('严格逐字照抄引号内每一个简体汉字'), '提示词须内置逐字防错字硬锁');
  assert.ok(pv.prompt.includes('严格保持原图商品主体饱满突出（主体高度占画幅 56%~68%'), '扩图须锁定主体饱满占比，严禁过度拉远缩小商品');
  assert.ok(pv.prompt.includes('纯净奶白色主字配细腻深炭黑外描边'), '封面须锁死单一小红书统一字体配色');
  assert.equal(/荧光黄|牛皮纸|白字配黑描边或|底框或|或极细手写/.test(pv.prompt), false, '严禁出现随机“或”字风格分支导致每张字色错乱');

  // 2.5) 封面双行去重防回归：coverLines 两行绝不把第 2 行拼进主标导致重复渲染
  const dupPlan = await planGraphicNoteSet({
    profile: env.store.read().baseProfiles.find((p) => p.id === 'bp1'),
    imageEditMode: 'copy_only',
    imageEntries: [{ index: 0, filename: 'clean_bg_1.jpg', filePath: '' }],
    selectedScene: { id: 'sc_dup', scene: '居家床头' },
    selectedVariant: {
      id: 'var_dup',
      graphicNote: {
        title: '新机手滑差点心碎',
        coverLines: ['新机手滑吓出一身冷汗', '还好提前套了这防摔壳'],
        body: '昨天手滑摔了一下，还好套了这个壳。',
        hashtags: ['新机保护'],
      },
    },
  });
  const coverPrompt = dupPlan.items[0].imagePrompt;
  assert.ok(coverPrompt.includes('第一行主标「新机手滑吓出一身冷汗」'), '主标只能保留第 1 行，严禁拼入第 2 行');
  assert.ok(coverPrompt.includes('第二行精致小字副标「还好提前套了这防摔壳」'), '副标保留第 2 行');
  assert.equal((coverPrompt.match(/还好提前套了这防摔壳/g) || []).length, 1, '副标文案在整个提示词中只能出现 1 次，严禁重复');

  // 3) 图文「只加文案（保留背景）+ 选用 set_clean_bg 无字底图套图」走即梦原生生图
  const tNote = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp1',
      imageMode: 'ai_ugc',
      noteImageCount: 3,
      imageEditMode: 'copy_only',
      sourceImageSetId: 'set_clean_bg',
    },
  });
  const doneNote = await env.runner.executeTask(tNote.taskId);
  assert.equal(doneNote.status, 'done');
  assert.equal(seen.length, 3, '3 张图文全部走即梦原生生图');
  assert.ok(seen.every((s) => s.scriptName === 'jimeng-gen.mjs'), '只加文案须走 jimeng-gen.mjs 而非本地静态叠字');
  assert.ok(seen[0].cfg.baseImagePath.endsWith('clean_bg_1.jpg'), '须精准使用所选无字底图套图 set_clean_bg 第 1 张');
  assert.ok(seen[1].cfg.baseImagePath.endsWith('clean_bg_2.jpg'), '须精准使用所选无字底图套图 set_clean_bg 第 2 张');
  for (const call of seen) {
    assert.ok(call.cfg.imagePrompt.includes('严格逐字照抄引号内每一个简体汉字'), '每一张图都须携带逐字防错字硬锁');
  }
  const innerPrompts = seen.slice(1).map((s) => s.cfg.imagePrompt);
  assert.ok(
    innerPrompts.every((p) => p.includes('极简半透明纯白圆角小便签条内、严格固定为深炭黑清秀圆润手写体') && p.includes('单字约占画幅宽度 6.5%~8%') && !p.includes('4.5%')),
    '所有内页须严格锁死同一套醒目易读小红书手帐便签样式（严禁把字缩小到 4.5%）'
  );
  assert.ok(
    innerPrompts.some((p) => p.includes('极细白色手绘短弯箭头精准指向该真实部位以引导视觉焦点')),
    '细节特写内页须包含指向真实结构细节的手绘短弯箭头视觉焦点引导'
  );

  // 4) 前端静态断言：保留底图套图选择与两段解耦模式，已彻底清理本地叠字分支
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(clientSrc.includes('id="eaSourceSetSelect"'), '弹窗须保留已生成好的无字底图套图选择器');
  assert.ok(clientSrc.includes("curImgMode === 'reuse_set'") && clientSrc.includes('选择要复用的商品套图'), '图文切换「复用套图」后须显示套图下拉选择器');

  // 4.5) 复用套图模式选中 set_clean_bg 时必须 0 积分直接复用该套图全部图片
  const tReuseSet = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp1',
      imageMode: 'reuse_set',
      sourceImageSetId: 'set_clean_bg',
    },
  });
  const seenBeforeReuse = seen.length;
  const doneReuseSet = await env.runner.executeTask(tReuseSet.taskId);
  assert.equal(doneReuseSet.status, 'done');
  assert.equal(seen.length, seenBeforeReuse, '复用套图严禁调用任何生图脚本');
  const reusedNote = env.store.read().graphicNotes.find((n) => n.id === doneReuseSet.resultIds[0]);
  assert.deepEqual(reusedNote.images, ['clean_bg_1.jpg', 'clean_bg_2.jpg', 'clean_bg_1.jpg'], '复用套图须精准使用所选 set_clean_bg 的图片');
  assert.ok(clientSrc.includes('>只加文案</option>') && clientSrc.includes('>只改背景</option>'), '图片生图须收口为干净的 只加文案 与 只改背景');
  assert.equal(clientSrc.includes('（保留背景）') || clientSrc.includes('（无字底图）'), false, '下拉选项不应夹带多余括号说明文字');
  assert.equal(clientSrc.includes('shouldUseLocalOverlay'), false, '前端须彻底清理本地叠字分支');
  assert.equal(fs.existsSync('/Users/cz/.dsh/ecom-autopilot/plugin/scripts/local-text-overlay.mjs'), false, '须已删除废弃的本地叠字脚本');
});

test('赛马榜 0-Token 同步稳定性防线（先导航后挂拦截器 + 罗盘嵌套 cell_info/兄弟字段解析 + 临时ID标题回写 + 分载体保底落库）', async () => {
  const noteMetSrc = readScriptSource('douyin-note-metrics.mjs');
  const vidMetSrc = readScriptSource('douyin-video-metrics.mjs');
  const cardMetSrc = readScriptSource('douyin-metrics.mjs');

  // 1) 静态防线：严禁在 page.goto / page.reload 之前安装 XHR 拦截器导致导航清空 window
  assert.ok(noteMetSrc.indexOf('await page.goto(analyticsUrl') < noteMetSrc.indexOf('await installLiveSniffer(page'), '图文取数须在 page.goto 之后安装拦截器');
  assert.ok(vidMetSrc.indexOf('await page.goto(analyticsUrl') < vidMetSrc.indexOf('await installLiveSniffer(page'), '视频取数须在 page.goto 之后安装拦截器');
  assert.equal(cardMetSrc.includes('page.reload'), false, '商品卡取数直调罗盘推荐接口，不再用 page.reload 清空拦截器');

  // 2) 字段解析防线：支持罗盘 cell_info 嵌套结构、图文管理页实时兜底、以及商品卡 recommend_optimized_product_v2 兄弟配对
  assert.ok(noteMetSrc.includes('cell_info') && noteMetSrc.includes('graphic_info') && noteMetSrc.includes('图文管理'), '图文取数须兼容罗盘 cell_info 与图文管理实时兜底');
  assert.ok(vidMetSrc.includes('cell_info') && vidMetSrc.includes('video_info') && vidMetSrc.includes('短视频管理'), '视频取数须兼容罗盘 cell_info 与短视频管理实时兜底');
  assert.ok(cardMetSrc.includes('recommend_optimized_product_v2') && cardMetSrc.includes('product_base_info') && cardMetSrc.includes('search_index_map'), '商品卡取数须直调罗盘推荐接口并解析兄弟节点');

  // 3) 临时 ID 标题匹配回写 + GMV 落库 + 多载体同步部分成功保底落库
  const env = makeEnv(async (scriptName) => {
    if (scriptName === 'douyin-note-metrics.mjs') {
      return {
        ok: true,
        records: [{
          contentType: 'note',
          douyinNoteId: '7719988776655443322',
          title: '新机到手第一天，还是别轻易裸奔',
          exposure: 1850,
          clicks: 92,
          orders: 4,
          gmv: 119.6,
        }],
      };
    }
    if (scriptName === 'douyin-video-metrics.mjs') {
      return {
        ok: false,
        code: 'SELECTOR_MISMATCH',
        stage: 'douyin_video_metrics_xhr',
        reason: '模拟视频罗盘暂未匹配到数据',
      };
    }
    return { ok: true, records: [] };
  });

  env.store.mutate((s) => {
    s.raceMetrics = [
      {
        id: 'race_note_syn',
        contentType: 'note',
        baseProfileId: 'bp1',
        noteId: 'note_syn',
        douyinNoteId: 'dy_note_synthetic1',
        title: '新机到手第一天，还是别轻易裸奔',
        status: '观察中',
        exposure: 0,
        clicks: 0,
        orders: 0,
        gmv: 0,
        daysZeroExposure: 0,
      },
      {
        id: 'race_vid_1',
        contentType: 'video',
        baseProfileId: 'bp1',
        videoId: 'vid_1',
        douyinVideoId: '7713161844143169378',
        title: '近距离细节实测防摔壳',
        status: '观察中',
        exposure: 0,
        clicks: 0,
        orders: 0,
        gmv: 0,
        daysZeroExposure: 0,
      },
    ];
  });

  const tSync = env.service.dispatchTask({
    command: 'fetch_metrics',
    contextRefs: { contentType: 'all' },
  });
  const afterSync = await env.runner.executeTask(tSync.taskId);
  assert.equal(afterSync.status, 'needs_fallback', '视频载体异常仍须正常走自愈回退');

  const raceAfter = env.store.read().raceMetrics;
  assert.equal(raceAfter.length, 2, '临时 ID 命中标题回写时须原地更新，不得产生重复赛马行');
  const noteRec = raceAfter.find((r) => r.id === 'race_note_syn');
  assert.equal(noteRec.douyinNoteId, '7719988776655443322', '须自动把临时 dy_note_* 升级回写为真实 19 位图文 ID');
  assert.equal(noteRec.exposure, 1850, '即使后续视频同步失败，已同步成功的图文曝光也须先保底落库');
  assert.equal(noteRec.orders, 4, '已同步成功的图文出单须保底落库');
  assert.equal(noteRec.gmv, 119.6, '已同步成功的图文成交额 GMV 须保底落库');
});

test('内容破流三合一：5大高流母题反重复轮换 + 爆款骨架拆解复刻 + 非挂车图文与看后搜≤3词协同', async () => {
  const pubCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'douyin-note-publish.mjs') {
      pubCalls.push(cfg);
      return { ok: true, douyinNoteId: `77880000000000000${pubCalls.length}`, proofImage: '001.jpg' };
    }
    return { ok: true };
  });

  // 1) 为同一商品连续生成 5 篇复用套图图文：必须轮换命中 5 个不同母题、标题开头 10 字零碰撞、正文高信息量且自动产出 <=3 个看后搜词
  const angles = [];
  const openings = [];
  for (let i = 0; i < 5; i += 1) {
    const t = env.service.dispatchTask({
      command: 'generate_image',
      contextRefs: {
        contentType: 'note',
        profileId: 'bp1',
        imageMode: 'reuse_set',
        noteType: i === 4 ? 'organic' : 'cart',
      },
    });
    const done = await env.runner.executeTask(t.taskId);
    assert.equal(done.status, 'done');
    const note = env.store.read().graphicNotes.find((n) => n.id === done.resultIds[0]);
    assert.ok(note && note.contentAngle, '每篇图文必须标记命中的内容母题');
    angles.push(note.contentAngle);
    openings.push(note.title.replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 10));
    assert.ok(note.body.length >= 100, `第 ${i + 1} 篇正文须 >=100 字高信息量（当前 ${note.body.length} 字）`);
    assert.ok(/劝退|绕道|跳过|边界/.test(note.body), '正文须包含主动交代的适用边界/劝退点以建立信任');
    assert.ok(/[？?]|评论区/.test(note.body), '正文须包含低门槛评论区互动引导');
    assert.equal('afterSearchKeywords' in note, false, '看后搜词已全局移除，不再产出');
  }
  assert.equal(new Set(angles).size, 5, `连续 5 篇必须轮换命中全部 5 大母题，实际：${angles.join(',')}`);
  assert.equal(new Set(openings).size, 5, `连续 5 篇标题前 10 字绝不得碰撞，实际：${openings.join(' | ')}`);

  // 2) 爆款原文结构拆解 → 复刻注入
  const createdVr = env.service.createViralRef({
    contentType: 'note',
    title: '买新机壳踩过的3个大坑，第2个真的别买！',
    refStats: '点赞 1.8万 · 收藏 6200',
    sourceText: '刚换iPhone18 Pro Max连踩3个雷\n硬壳拆装刮边框\n镜头全包拍夜景反光发雾\n评论区都在问：透明壳戴一个月会不会发黄？不带磁吸方便吗？\n#18pm透明壳 #手机壳避坑',
  });
  const decon = await env.runner.deconstructViralRef(createdVr.id);
  assert.ok(decon.blueprint, '爆款拆解必须产出结构化 blueprint');
  assert.equal(decon.blueprint.angleType, 'pitfall_list', '应精准识别避坑清单母题');
  assert.ok(decon.blueprint.hookFormula.length >= 8, '须提取钩子公式');
  assert.ok(decon.blueprint.slideStructure.length >= 3, '须提取分页叙事骨架');
  assert.ok(decon.blueprint.commentPainPoints.some((p) => /发黄|磁吸/.test(p)), '须提取评论区高频疑问痛点');
  assert.equal(decon.blueprint.searchKeywords, undefined, '爆款拆解不再产出看后搜词');

  const tRep = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp1',
      imageMode: 'reuse_set',
      viralRefId: decon.id,
    },
  });
  const doneRep = await env.runner.executeTask(tRep.taskId);
  assert.equal(doneRep.status, 'done');
  const repNote = env.store.read().graphicNotes.find((n) => n.id === doneRep.resultIds[0]);
  assert.equal(repNote.viralRefId, decon.id, '复刻图文须记录关联 viralRefId');
  assert.equal(repNote.contentAngle, 'pitfall_list', '复刻图文须承接爆款母题');
  assert.equal('afterSearchKeywords' in repNote, false, '复刻图文不再携带看后搜词');

  // 3) 未上架商品的「非挂车图文」vs「挂车图文」质检硬锁 & 透传发车验证
  const unpubProf = env.service.upsertProfile({
    title: '未上架测试高透软壳适用苹果18PM',
    shortTitle: '未上架18PM软壳',
    code: 'UNPUB-ORG-01',
    publishStatus: 'unpublished',
    douyinProductId: '',
    mainImages: ['001.jpg', '002.jpg', '003.jpg'],
    sellingPoints: ['高透防摔', '轻薄贴合'],
    minPrice: 19.9,
  });
  const savedCartUnpub = env.service.saveGeneratedNote({
    note: {
      baseProfileId: unpubProf.id,
      noteType: 'cart',
      title: '未上架商品挂车测试标题一',
      body: '挂车商品未上架必须拦截。',
      images: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  assert.equal(env.store.read().queue.find((q) => q.id === savedCartUnpub.queueId).qcPassed, false, '未上架商品的挂车图文必须被本地硬锁拦截');

  const savedOrgUnpub = env.service.saveGeneratedNote({
    note: {
      baseProfileId: unpubProf.id,
      noteType: 'organic',
      title: '换新机到底裸奔还是套壳？算完账老实了',
      body: '真实讨论贴，不挂车纯拉互动，你们都在用啥壳？',
      hashtags: ['18pm手机壳', '新机避坑'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  const orgQueue = env.store.read().queue.find((q) => q.id === savedOrgUnpub.queueId);
  assert.equal(orgQueue.qcPassed, true, '非挂车养号图文在商品未上架时也应通过本地质检');
  assert.equal(orgQueue.noteType, 'organic');
  const tPubOrg = env.service.dispatchTask({
    command: 'publish_product',
    contextRefs: { queueIds: [savedOrgUnpub.queueId] },
  });
  const donePubOrg = await env.runner.executeTask(tPubOrg.taskId);
  assert.equal(donePubOrg.status, 'done');
  assert.equal(pubCalls.length, 1);
  assert.equal(pubCalls[0].noteType, 'organic', '须向发布脚本透传 noteType=organic');
  assert.equal(pubCalls[0].mountProductId, '', '非挂车图文不得传挂车商品 ID');
  assert.equal(pubCalls[0].afterSearchKeywords, undefined, '看后搜词已全局移除，发布脚本不再接收该参数');

  // 4) 同品开头 10 字反模板重复硬锁 + 前端极简 UI 静态校验
  const savedOpeningDup = env.service.saveGeneratedNote({
    note: {
      baseProfileId: unpubProf.id,
      noteType: 'organic',
      title: '换新机到底裸奔还是套壳？今天换个结尾再发一次',
      body: '测试开头 10 字雷同拦截。',
      images: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  assert.throws(() => env.service.dispatchTask({
    command: 'publish_product',
    contextRefs: { queueIds: [savedOpeningDup.queueId] },
  }), (err) => err.code === 'DUPLICATE_7D_BLOCKED', '同载体开头 10 字完全一致的模板重复标题必须被 7 天查重硬锁拦截');

  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  const notePubSrc = readScriptSource('douyin-note-publish.mjs');
  assert.equal(clientSrc.includes('function renderViralDetail('), false, 'v5.1 已清理不可达旧爆款详情死视图（由案例详情弹窗接管）');
  assert.ok(clientSrc.includes('id="eaNoteTypeSelect"'), '生成弹窗须支持挂车/非挂车切换');
  assert.equal(clientSrc.includes('id="eaNeAfterSearch"'), false, '看后搜词已全局移除，图文详情页不再有看后搜编辑框');
  assert.ok(notePubSrc.includes('非挂车图文'), '图文发布脚本须支持非挂车分支');
  assert.equal(notePubSrc.includes('fillAfterSearchKeywords'), false, '图文发布脚本不得再写入看后搜配置');
});

test('E2E 审计闭环加固：即梦去 CDP 读 Cookie + 发布防蓝底提示误拦 + 赛马多载体故障隔离 + 文案防叠字与劝退句保真', async () => {
  // 1) 即梦全线脚本严禁再调用 CDP Network.getCookies，统一改走页面内同源 fetch(credentials: include)
  for (const fname of ['jimeng-gen.mjs', 'jimeng-meta.mjs', 'jimeng-video-gen.mjs']) {
    const src = fs.readFileSync(`/Users/cz/.dsh/ecom-autopilot/plugin/scripts/${fname}`, 'utf8');
    assert.equal(src.includes("Network.getCookies"), false, `${fname} 不得再依赖被 Ego Browser 禁用的 Network.getCookies`);
    assert.ok(src.includes("credentials: 'include'"), `${fname} 须使用页面内同源 fetch(credentials: 'include')`);
  }

  // 2) 图文发布脚本防误拦：排除蓝底「已有素材图片，一键添加」提示条 & 强化多信号配图计数
  const notePubSrc = readScriptSource('douyin-note-publish.mjs');
  assert.ok(notePubSrc.includes('已有素材图片') && notePubSrc.includes('alert-info'), '表单校验须排除蓝底信息提示条');
  assert.ok(notePubSrc.includes('uploadThumbs') && notePubSrc.includes('previewDots'), '配图上传检测须支持缩略图与预览圆点多信号兜底');

  // 3) 赛马榜多载体同步故障隔离：即使商品卡取数失败，仍须继续同步图文并保底落库；若商品卡健康 0 曝光返回 ok:true 则整单完成
  const calledScripts = [];
  const env = makeEnv(async (scriptName) => {
    calledScripts.push(scriptName);
    if (scriptName === 'douyin-metrics.mjs') {
      return { ok: false, code: 'SELECTOR_MISMATCH', stage: 'douyin_metrics_xhr', reason: 'mock card fail' };
    }
    if (scriptName === 'douyin-note-metrics.mjs') {
      return {
        ok: true,
        records: [{ douyinNoteId: '7719988776655449999', title: '测试图文隔离同步', exposure: 920, clicks: 45, orders: 2, gmv: 65.2 }],
      };
    }
    return { ok: true, records: [] };
  });
  env.store.mutate((s) => {
    s.raceMetrics = [
      { id: 'r_card_1', contentType: 'card', baseProfileId: 'bp1', douyinProductId: '3857673014720200771', title: '新上副卡', status: '观察中', exposure: 0, orders: 0, gmv: 0 },
      { id: 'r_note_1', contentType: 'note', baseProfileId: 'bp1', noteId: 'n1', douyinNoteId: '7719988776655449999', title: '测试图文隔离同步', status: '观察中', exposure: 0, clicks: 0, orders: 0, gmv: 0 },
    ];
  });
  const tIso = env.service.dispatchTask({ command: 'fetch_metrics', contextRefs: { contentType: 'all' } });
  const isoDone = await env.runner.executeTask(tIso.taskId);
  assert.ok(calledScripts.includes('douyin-note-metrics.mjs'), '商品卡失败时不得阻断后续图文取数');
  assert.equal(isoDone.status, 'needs_fallback', '存在真实失败载体时仍须标记回退以便排查');
  const noteSynced = env.store.read().raceMetrics.find((r) => r.id === 'r_note_1');
  assert.equal(noteSynced.exposure, 920, '即使前置商品卡取数失败，后续图文真实曝光仍须保底落库');

  // 4) 文案策划防叠字、卖点去重、劝退句磁吸词保真 & 物理布景不漏进口语句
  const wineProfile = {
    id: 'bp_wine',
    title: '勃艮第酒红全软壳适用苹果iPhone18promax防摔手机壳裸机感',
    shortTitle: '勃艮第酒红全软壳适用苹果iPhone18promax',
    sellingPoints: ['酒红色', '透明', '软壳'],
  };
  const variant = buildDeterministicSceneVariant({
    profile: wineProfile,
    sellingPoint: '软壳',
    scene: '真实居家卧室床边自然光随手拍',
    topic: 'iPhone18promax手滑摔机与两周真实实测',
    kocAngle: '不吹不黑先说边界：想要厚重防撞或强磁吸配件的别看，这款软壳日常护边挺稳。',
  });
  const noteBody = variant.graphicNote.body;
  const hookText = (variant.productCard.fabeSlides[0]?.lines || []).join(' ');
  assert.equal(noteBody.includes('软壳壳'), false, '卖点「软壳」不得拼出叠字「软壳壳」');
  assert.equal(variant.shortVideo.title.includes('软壳壳'), false, '视频标题不得拼出叠字「软壳壳」');
  assert.equal(hookText.includes('软壳 · 软壳'), false, '主钩子不得重复拼接同一卖点');
  assert.equal(noteBody.includes('真实居家卧室床边自然光随手拍'), false, '物理拍摄容器名不得直接拼进第一人称口语句');
  assert.ok(noteBody.includes('不带磁吸环') && noteBody.includes('无线磁吸支架'), '非磁吸商品的劝退否定句不得被误删为语病');
});

test('全店共享实拍场景库：批量入库自动打标 → 策划 0 积分优先匹配实拍场景 → 跨品融合复用 → 赛马出单反哺排序', async () => {
  const genCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    genCalls.push({ scriptName, cfg });
    if (scriptName === 'jimeng-gen.mjs') {
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename, elapsedMs: 90 };
    }
    return { ok: true };
  });

  // 1) 实拍场景自动打标（0-Token 规则优先）
  const cafeTag = await inferSceneLibraryTags({ filename: '星巴克咖啡馆木桌皮椅.jpg', name: '咖啡馆原木圆桌' });
  assert.equal(cafeTag.spaceType, '咖啡馆');
  assert.equal(cafeTag.cameraAngle, '微俯拍');
  assert.ok(cafeTag.audienceTags.length >= 2);

  const deskTag = await inferSceneLibraryTags({ filename: '办公室工位桌搭.jpg' });
  assert.equal(deskTag.spaceType, '工位桌搭');

  const bedTag = await inferSceneLibraryTags({ filename: '卧室床边自然光.jpg' });
  assert.equal(bedTag.spaceType, '居家卧室');

  // 2) 批量入库 3 张实拍空景 + 1 张 AI 场景图（验证实拍绝对优先于 AI 场景）
  const scAi = env.service.upsertSceneLibraryItem({ image: '003.jpg', source: 'ai_generated', name: 'AI生成样板间', spaceType: '居家卧室', audienceTags: ['新机党'] });
  const scCafe = env.service.upsertSceneLibraryItem({ image: '001.jpg', source: 'real_shot', ...cafeTag });
  const scDesk = env.service.upsertSceneLibraryItem({ image: '002.jpg', source: 'real_shot', ...deskTag });
  const list0 = env.service.listSceneLibrary();
  assert.equal(list0.length, 3);
  assert.equal(list0[0].source, 'real_shot', '场景库默认排序实拍场景须排在 AI 场景之前');
  assert.equal(list0[list0.length - 1].id, scAi.id);

  // 3) 商品策划场景与文案：自动从全店实拍场景库 0 积分匹配挂载，免去文生场景图
  const planned = await env.runner.planScenesAndCopy({ profileId: 'bp1', count: 3, replace: true });
  assert.ok(planned.matchedRealSceneCount >= 2, '策划时须自动匹配全店实拍场景库中的现成实拍图');
  const bpAfterPlan = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
  const boundReal = (bpAfterPlan.sceneImages || []).filter((s) => s.image && s.sceneLibraryId);
  assert.ok(boundReal.length >= 2, '策划产出的场景卡须自动绑定 sceneLibraryId 与现成图片');

  // 4) 全新商品（自身 0 场景图）直接「只改背景」融合生图：自动跨品调用全店实拍场景库
  const brandNewProf = env.service.upsertProfile({
    cardType: '主卡',
    code: '385999000111222',
    title: '勃艮第酒红全软壳适用苹果iPhone18ProMax裸机感',
    shortTitle: '勃艮第酒红全软壳',
    sellingPoints: ['酒红色', '透明', '软壳'],
    mainImages: ['001.jpg', '002.jpg'],
    specs: [{ color: '酒红软壳', model: 'iPhone 18 Pro Max', price: 32.6, stock: 100, previewImg: '001.jpg' }],
    minPrice: 28,
  });
  assert.equal((brandNewProf.sceneImages || []).length, 0);
  const tBg = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: { profileId: brandNewProf.id, imageScope: 'first', imageEditMode: 'bg_only' },
  });
  const bgDone = await env.runner.executeTask(tBg.taskId);
  assert.equal(bgDone.status, 'done');
  const bgCall = genCalls.find((c) => c.scriptName === 'jimeng-gen.mjs');
  assert.ok(bgCall && bgCall.cfg.backgroundRefImagePath, '无专属场景图的新品在只改背景时须自动命中全店实拍场景库作为第 2 参考图');

  // 5) 赛马数据反哺场景库：将出单记录关联到工位场景后，同步赛马数据须自动汇总并抬升该场景优先级
  env.store.mutate((s) => {
    s.raceMetrics.push({
      id: 'race_scl_win',
      contentType: 'note',
      baseProfileId: brandNewProf.id,
      noteId: 'n_scl_1',
      douyinNoteId: '7799887766554433221',
      title: '工位实拍酒红壳测试',
      sceneId: scDesk.id,
      status: '观察中',
      exposure: 0,
      clicks: 0,
      orders: 0,
      gmv: 0,
    });
  });
  env.service.syncRaceMetrics({
    records: [{ contentType: 'note', douyinNoteId: '7799887766554433221', exposure: 2600, clicks: 180, orders: 7, gmv: 228.2 }],
    errors: [],
  });
  const libAfterRace = env.service.listSceneLibrary();
  const deskAfter = libAfterRace.find((x) => x.id === scDesk.id);
  assert.equal(deskAfter.orders, 7, '赛马出单须自动反哺累加到实拍场景库条目');
  assert.equal(deskAfter.exposure, 2600, '赛马曝光须自动反哺累加到实拍场景库条目');
  assert.equal(libAfterRace[0].id, scDesk.id, '出单实拍场景须自动跃居场景库首位');
  const topMatched = matchRealScenesForProduct({ sceneLibrary: libAfterRace, profile: brandNewProf, count: 2 });
  assert.equal(topMatched[0].id, scDesk.id, '智能匹配须优先推荐已被赛马验证出单的实拍场景');

  // 6) 前端极简交互静态核验：零新增一级 Tab，产品库保留 选题|档案|案例 三页签，弹窗内支持场景直选与出单场景徽标
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(clientSrc.includes("{ key: 'cases', label: '案例' }") && clientSrc.includes('data-modal-pick-scene='), '产品库须内置案例页签且生成弹窗支持实拍场景看图直选');
  assert.ok(clientSrc.includes('出单场景'), '生成弹窗场景列表须保留出单场景徽标');
});

test('人机协作极简飞轮(P0+P1)：冷启动流量信号与今日行动汇总 + 赛马榜减负 + 发布台连播灯箱快检 + 生成弹窗静默免策划', async () => {
  const env = makeEnv(async () => ({ ok: true }));
  // 1) 冷启动 0 单期流量信号补位与 actionSummary 汇总
  env.store.mutate((s) => {
    s.raceMetrics = [
      {
        id: 'r_cs_traffic',
        contentType: 'note',
        baseProfileId: 'bp1',
        douyinNoteId: '7701',
        title: '冷启动有流量图文',
        status: '观察中',
        exposure: 520,
        clicks: 24,
        orders: 0,
        gmv: 0,
        daysOnline: 1,
        daysZeroExposure: 0,
      },
      {
        id: 'r_cs_low',
        contentType: 'note',
        baseProfileId: 'bp1',
        douyinNoteId: '7702',
        title: '冷启动未起量图文',
        status: '观察中',
        exposure: 65,
        clicks: 0,
        orders: 0,
        gmv: 0,
        daysOnline: 2,
        daysZeroExposure: 0,
      },
    ];
  });
  const rm = env.service.getRaceMetrics();
  const hi = rm.items.find((x) => x.id === 'r_cs_traffic');
  const lo = rm.items.find((x) => x.id === 'r_cs_low');
  assert.equal(hi.gpmVerdict.trafficSignal, 'has_traffic');
  assert.equal(hi.gpmVerdict.trafficLabel, '有流量');
  assert.equal(hi.gpmVerdict.action, 'chase_variant', '冷启动有流量 0 单图文须给出追变体行动建议');
  assert.equal(lo.gpmVerdict.trafficSignal, 'low_traffic');
  assert.equal(lo.gpmVerdict.trafficLabel, '未起量');
  assert.equal(lo.gpmVerdict.action, 'switch_combo', '冷启动连续低曝光图文须给出换组合行动建议');
  assert.equal(rm.actionSummary.chaseCount, 1);
  assert.equal(rm.actionSummary.switchCount, 1);

  // 2) 前端极简协作结构防回归校验
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(clientSrc.includes('id="eaRaceActionBar"') && clientSrc.includes('data-race-action-filter="'), '赛马榜顶部须具备今日行动条胶囊');
  assert.equal(clientSrc.includes('data-race-filter="observing"'), false, '赛马榜须移除冗余的第 3 组状态筛选栏');
  assert.ok(clientSrc.includes('data-open-note-qr=') && clientSrc.includes('data-lightbox-toggle-queue=') && clientSrc.includes('data-lightbox-open-queue='), '发布台须支持直达发布码与队列连播快检灯箱');
  assert.ok(clientSrc.includes('/ai-topics') && clientSrc.includes('/ai-copy') && clientSrc.includes('launchWizardAgentFallback'), '生成弹窗须走 DSH 当前默认大模型选题与写文案，失败转 Agent 兜底且不用模板');
});

test('弹窗显式实拍背景优先级 + 全店 7 天防重标题避让 + 看后搜防叠字回归防线', async () => {
  const genCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    genCalls.push({ scriptName, cfg });
    if (scriptName === 'jimeng-gen.mjs') {
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename, elapsedMs: 60 };
    }
    return { ok: true };
  });

  // 1) 在全店共享实拍场景库入库「写字楼电梯」(003.jpg)，同时商品自身已有旧场景(002.jpg)
  const elevatorScene = env.service.upsertSceneLibraryItem({
    image: '003.jpg',
    source: 'real_shot',
    name: '写字楼电梯',
    spaceType: '户外街拍',
  });
  const profA = env.service.upsertProfile({
    cardType: '主卡',
    code: '3857673014720200771',
    douyinProductId: '3857673014720200771',
    publishStatus: 'published',
    title: '勃艮第酒红全软壳适用苹果iPhone18pro透明软壳',
    shortTitle: '勃艮第酒红全软壳',
    sellingPoints: ['透明软壳', '酒红色', '防摔'],
    mainImages: ['001.jpg', '002.jpg', '003.jpg'],
    specs: [{ color: '酒红', model: 'iPhone 18 Pro', price: 32.8, stock: 100, previewImg: '001.jpg' }],
    minPrice: 28,
    sceneImages: [{ id: 'scn_old_cafe', scene: '旧咖啡厅场景', image: '002.jpg', variants: [{ id: 'var_dup_1', name: '变体 A', graphicNote: { title: '酒红新机别乱配壳！试了3款才懂怎么挑不发灰', body: '测试正文内容', hashtags: ['iPhone18pro'] } }] }],
  });

  // 2) 全店另一个商品在 7 天内已上架同标题图文
  env.store.mutate((s) => {
    s.raceMetrics.push({
      id: 'race_other_7d',
      contentType: 'note',
      baseProfileId: 'bp1',
      douyinNoteId: '7799001122334455',
      title: '酒红新机别乱配壳！试了3款才懂怎么挑不发灰',
      status: '观察中',
      exposure: 120,
      orders: 0,
      gmv: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });

  // 3) 模拟用户先点策划（带 sceneId=scn_old_cafe + variantId=var_dup_1），再手动选「写字楼电梯」(sceneImageId=elevatorScene.id)
  const tNote = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: {
      contentType: 'note',
      profileId: profA.id,
      imageMode: 'cover_only',
      imageEditMode: 'bg_only',
      sceneId: 'scn_old_cafe',
      variantId: 'var_dup_1',
      sceneImageId: elevatorScene.id,
    },
  });
  const doneNote = await env.runner.executeTask(tNote.taskId);
  assert.equal(doneNote.status, 'done');

  // 断言 1：必须严格采用用户显式选择的「写字楼电梯」(003.jpg)，绝不得被 sceneId(002.jpg) 覆盖
  const jCall = genCalls.find((c) => c.scriptName === 'jimeng-gen.mjs');
  assert.ok(jCall && jCall.cfg.backgroundRefImagePath.endsWith('003.jpg'), '用户显式选择的 sceneImageId(写字楼电梯) 必须严格高于文案 sceneId');

  // 断言 2：新生成的图文标题必须自动避开全店 7 天内已上架的重复标题，且通过入队 7 天查重质检
  const createdNote = env.store.read().graphicNotes.find((n) => n.id === doneNote.resultIds[0]);
  const createdQueue = env.store.read().queue.find((q) => q.id === doneNote.resultIds[1]);
  assert.notEqual(createdNote.title, '酒红新机别乱配壳！试了3款才懂怎么挑不发灰', '即使所选变体标题撞了全店 7 天已发作品，也须自动旋转出不重复的新标题');
  assert.equal(createdQueue.qcPassed, true, '自动避重后的图文入队质检必须直接通过，不再被 7 天查重红字拦截');

  // 断言 3：卖点为「透明软壳」时，看后搜词与话题不得拼出叠字「透明软壳壳」
  assert.equal((createdNote.afterSearchKeywords || []).some((k) => k.includes('壳壳')), false, '看后搜长尾词不得拼出叠字「壳壳」');
  assert.equal((createdNote.hashtags || []).some((h) => h.includes('壳壳')), false, '话题词不得拼出叠字「壳壳」');
});

test('三端职责归位与极简可视化生成弹窗：customTitle 透传 + 产品库图墙 + 弹窗看图直选与换一条', async () => {
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-gen.mjs') {
      fs.copyFileSync(cfg.baseImagePath, cfg.outputPath);
      return { ok: true, outputPath: cfg.outputPath };
    }
    return { ok: true };
  });
  const prof = env.store.read().baseProfiles[0];
  env.service.upsertProfile({ ...prof, douyinProductId: '3857673014720200999', publishStatus: 'published' });

  // 1. 图文生成透传 customTitle（用户在极简生成弹窗原地修改后的标题）
  const tNote = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: {
      contentType: 'note',
      profileId: prof.id,
      imageMode: 'reuse_set',
      customTitle: '通勤电梯随手拍！酒红机配高透壳质感拉满',
    },
  });
  const doneNote = await env.runner.executeTask(tNote.taskId);
  assert.equal(doneNote.status, 'done');
  const savedNote = env.store.read().graphicNotes.find((n) => n.id === doneNote.resultIds[0]);
  assert.equal(savedNote.title, '通勤电梯随手拍！酒红机配高透壳质感拉满', '生成弹窗原地编辑的 customTitle 必须精确落库图文标题');

  // 2. 商品卡生成透传 customTitle
  const tCard = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: {
      contentType: 'card',
      profileId: prof.id,
      imageScope: 'first',
      customTitle: '适用iPhone18ProMax高透防摔手机壳极简透明软壳',
    },
  });
  const doneCard = await env.runner.executeTask(tCard.taskId);
  assert.equal(doneCard.status, 'done');
  const savedQueueCard = env.store.read().queue.find((q) => q.id === doneCard.resultIds[1]);
  assert.equal(savedQueueCard.title, '适用iPhone18ProMax高透防摔手机壳极简透明软壳', '生成弹窗原地编辑的 customTitle 必须精确落库商品卡标题');

  // 3. 产品库二级页签已精简为 档案 | 案例（全局移除选题）
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(
    clientSrc.includes("{ key: 'products', label: '产品' }")
      && clientSrc.includes("{ key: 'cases', label: '案例' }")
      && !clientSrc.includes('data-assets-sub="topics">选题 '),
    '产品库须仅保留 档案 | 案例 两个 ≤3 字二级页签并全局移除选题',
  );
});

test('4步递进生成流 + DSH当前默认大模型直连（失败转Agent兜底，不用模板）+ Step3 选底图直通', async () => {
  // 1) 无默认模型时：ai-topics 与 ai-copy 严禁伪造模板，必须返回 needsAgentFallback=true + agentPrompt
  const noLlmEnv = makeEnv(async () => ({ ok: true }));
  const profNoLlm = noLlmEnv.store.read().baseProfiles[0];
  const fbTopics = await noLlmEnv.runner.generateAiTopics({ profileId: profNoLlm.id, count: 4, carrier: 'note' });
  assert.equal(fbTopics.ok, false);
  assert.equal(fbTopics.needsAgentFallback, true, '无默认大模型时必须转 Agent 兜底');
  assert.equal(fbTopics.topics.length, 0, '严禁返回任何模板假选题');
  assert.ok(fbTopics.agentPrompt.includes('/topics/save'), '转 Agent 兜底须附带完整回写指令');

  const fbCopy = await noLlmEnv.runner.generateAiCopy({ profileId: profNoLlm.id, topic: '勃艮第红丑？不存在的！', carrier: 'note' });
  assert.equal(fbCopy.ok, false);
  assert.equal(fbCopy.needsAgentFallback, true, '写文案无默认模型时必须转 Agent 兜底');
  assert.equal(fbCopy.copy, null, '严禁返回模板假文案');

  // 2) 接入 DSH 当前 Agent 默认大模型（mock dshCtx.get('llm') + agentDefaultModel）时：直接出高人感爆款选题与文案并落库
  let llmCallCount = 0;
  const mockDshCtx = {
    get(key) {
      if (key === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat-default' }) };
      }
      if (key === 'llm') {
        return {
          async prepareCall(cfg) {
            return {
              config: cfg,
              async *stream() {
                llmCallCount += 1;
                const payload = llmCallCount === 1
                  ? JSON.stringify({
                    topics: [
                      {
                        topic: '好像..又要换手机壳了..? 吃个饭相机按键丢了',
                        funnelTier: '大盘破圈',
                        angleTag: '新机槽点',
                        painTrigger: '新款iPhone侧面拍照键裸露开孔，吃个饭按键盖居然脱落露出触点',
                        conversionHook: '正文0硬广吐槽筛出所有怕伤拍照键的机主，置顶神评晒全包拍照键新壳实拍图精准收割',
                        sellingPoint: '全包拍照键',
                        hookReason: '全体新机用户瞬间焦虑+4秒反转高完播',
                        visualSuggestion: '选侧面全包拍照键特写+手持实拍',
                      },
                      {
                        topic: '樱桃红丑？不存在的！18pm显白配壳公式',
                        funnelTier: '精准种草',
                        angleTag: '配色反转',
                        painTrigger: '全网吐槽酒红/樱桃红新机难配壳',
                        conversionHook: '高透不发灰原机色实拍反转种草',
                        sellingPoint: '高透不发黄',
                        hookReason: '借全网对酒红配色的争议做反差，评论区天然高互动',
                        visualSuggestion: '选酒红真机手持图做封面，配2张细节图',
                      },
                    ],
                  })
                  : JSON.stringify({
                    title: '好像..又要换手机壳了..?',
                    coverLines: ['吃个饭相机按键丢了？', '差点心疼死'],
                    body: '这拍照键设置出来就是想让我想方设法爱护它的.. 吃个饭低头一看开孔壳按键盖直接没了',
                    hashtags: ['苹果手机', '手机壳', 'iPhone18promax', '全包手机壳', '拍照按键'],
                    afterSearchKeywords: ['18pm全包手机壳', '苹果18拍照键壳'],
                    pinnedComment: '血泪教训，手机壳一定要全包拍照键！刚刚换了这款独立按键的踏实多了🥹',
                    visualSuggestion: '第1张选侧面拍照键实拍图做封面，其余选细节图',
                  });
                yield { type: 'text-delta', text: payload };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            };
          },
        };
      }
      return null;
    },
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eap-wiz-'));
  const store = new Store({ dataFile: path.join(dir, 'store.json'), mediaRoot: makeFixtureMediaRoot() });
  installPlatformForTest(store, 'douyin');
  const selectorsStore = new SelectorsStore(path.join(dir, 'selectors.json'));
  const service = createService(store, { selectorsStore });
  const genCalls = [];
  const runner = createTaskRunner({
    store,
    service,
    selectorsStore,
    getDshCtx: () => mockDshCtx,
    egoExecutor: async (scriptName, cfg) => {
      genCalls.push({ scriptName, cfg });
      if (scriptName === 'jimeng-gen.mjs') {
        fs.copyFileSync(cfg.baseImagePath, cfg.outputPath);
        return { ok: true, outputPath: cfg.outputPath };
      }
      return { ok: true };
    },
  });

  const prof = store.read().baseProfiles[0];
  service.upsertProfile({ ...prof, douyinProductId: '3857673014720200888', publishStatus: 'published' });

  // Step 1: DSH 默认模型生成「大盘破圈 + 精准种草」双轨选题
  const tpRes = await runner.generateAiTopics({ profileId: prof.id, count: 2, direction: '相机按键保护', funnelFocus: 'wide_pain', carrier: 'note' });
  assert.equal(tpRes.ok, true);
  assert.equal(tpRes.model, 'deepseek-chat-default');
  assert.equal(tpRes.topics.length, 2);
  assert.equal(tpRes.topics[0].funnelTier, '大盘破圈');
  assert.ok(tpRes.topics[0].painTrigger.includes('拍照键'), '选题须输出筛选精准人群的大盘痛点槽点');
  assert.ok(tpRes.topics[0].conversionHook.includes('全包拍照键'), '选题须输出痛点到转化的收口路径');
  assert.ok(tpRes.topics[0].sceneId, 'AI 选题必须自动落库产品库→选题');

  // Step 2: 基于选定的大盘破圈选题，DSH 默认模型定向写克制正文 + 置顶神评软转化话术
  const cpRes = await runner.generateAiCopy({
    profileId: prof.id,
    sceneId: tpRes.topics[0].sceneId,
    topic: tpRes.topics[0].topic,
    funnelTier: tpRes.topics[0].funnelTier,
    painTrigger: tpRes.topics[0].painTrigger,
    conversionHook: tpRes.topics[0].conversionHook,
    carrier: 'note',
  });
  assert.equal(cpRes.ok, true);
  assert.equal(cpRes.copy.funnelTier, '大盘破圈');
  assert.equal(cpRes.copy.title, '好像..又要换手机壳了..?');
  assert.deepEqual(cpRes.copy.coverLines, ['吃个饭相机按键丢了？', '差点心疼死']);
  assert.ok(cpRes.copy.hashtags.includes('苹果手机') && cpRes.copy.hashtags.includes('拍照按键'), '话题须兼顾大盘基础机型词与精准痛点词');
  assert.equal(cpRes.copy.pinnedComment, undefined, '置顶评论已全局移除，文案不再产出置顶神评');
  assert.equal(cpRes.copy.afterSearchKeywords, undefined, '看后搜词已全局移除，文案不再产出看后搜词');

  // Step 3 -> Step 4: 显式勾选商品底图（002.jpg 做封面 + 003.jpg + 001.jpg）并透传 Step 2 文案与置顶神评生图
  const tNote = service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: {
      contentType: 'note',
      profileId: prof.id,
      sceneId: cpRes.sceneId,
      variantId: cpRes.variantId,
      funnelTier: cpRes.copy.funnelTier,
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      selectedBaseImages: ['002.jpg', '003.jpg', '001.jpg'],
      customTitle: cpRes.copy.title,
      customBody: cpRes.copy.body,
      customHashtags: cpRes.copy.hashtags,
      customCoverLines: cpRes.copy.coverLines,
    },
  });
  const done = await runner.executeTask(tNote.taskId);
  assert.equal(done.status, 'done');
  assert.ok(done.logs.some((l) => l.msg.includes('垫图：002.jpg')), 'Step 3 显式排第 1 的底图（002.jpg）必须精准作为封面垫图');
  assert.ok(done.logs.some((l) => l.msg.includes('本地像素级贴字完成（0积分 · 原图100%无损')), 'copy_only 封面须默认走 0 积分本地像素级贴字不篡改底图');
  const savedNote = store.read().graphicNotes.find((n) => n.id === done.resultIds[0]);
  assert.equal(savedNote.title, '好像..又要换手机壳了..?');
  assert.equal(savedNote.funnelTier, '大盘破圈');
  assert.ok(savedNote.body.includes('拍照键'), 'Step 2 创作的正文必须完整落库');
  assert.equal(savedNote.pinnedComment, undefined, '置顶评论已全局移除，图文作品不再落库置顶神评');
  assert.equal(savedNote.afterSearchKeywords, undefined, '看后搜词已全局移除，图文作品不再落库看后搜词');

  // 3) 回归防线：推理模型首次仅输出 reasoning-delta 导致正文为空时，须自动提额重试一次并直接成功（避免误转 Agent 兜底）
  let retryAttempt = 0;
  const seenMaxTokens = [];
  const reasoningRetryCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-reasoner' }) };
      if (key === 'llm') {
        return {
          async prepareCall(cfg) {
            seenMaxTokens.push(cfg.maxTokens);
            return {
              config: cfg,
              async *stream() {
                retryAttempt += 1;
                if (retryAttempt === 1) {
                  yield { type: 'reasoning-delta', text: '正在深度思考 5 幕 FABE 排版...' };
                  yield { type: 'finish', reason: { kind: 'length' } };
                  return;
                }
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    title: '裸奔三天后悔了！18PM酒红高透全包防摔壳',
                    coverLines: ['裸奔三天后悔了', '全包护住新机'],
                    fabeSlides: [{ slotIndex: 0, role: 'hook', lines: ['裸奔三天后悔了', '全包护住新机'] }],
                  }),
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const retryRunner = createTaskRunner({ store, service, selectorsStore, getDshCtx: () => reasoningRetryCtx });
  const retryCopy = await retryRunner.generateAiCopy({
    profileId: prof.id,
    sceneId: tpRes.topics[0].sceneId,
    topic: '新机到手先裸奔三天，我后悔了',
    carrier: 'card',
  });
  assert.equal(retryCopy.ok, true, '推理模型首次思考截断后须自动提额重试并直接成功');
  assert.equal(retryAttempt, 2);
  assert.ok(seenMaxTokens[0] >= 4096 && seenMaxTokens[1] >= 6144, '首次与重试 maxTokens 均须留足推理余量');
  assert.equal(retryCopy.copy.title, '裸奔三天后悔了！18PM酒红高透全包防摔壳');

  // 4) 前端 Agent 兜底实时同步与关闭窗口自动刷新防回归校验
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(
    clientSrc.includes('function syncWizardStateFromStore')
      && clientSrc.includes('liveModal.isWizardFallback && liveModal.wizardWatch')
      && clientSrc.includes('closingSpec.onClose()'),
    'Agent 兜底期间须实时轮询更新完成态，并在关闭窗口时自动刷新回填文案与清除报错条',
  );
});

test('零积分防浪费硬锁：既未改背景也无文案（文案少于配图数或清空封面字）的配图须跳过即梦直用原图', async () => {
  const jimengCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    jimengCalls.push({ scriptName, baseImagePath: cfg.baseImagePath, imageEditMode: cfg.imageEditMode, imagePrompt: cfg.imagePrompt });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return {
      ok: true,
      mode: 'jimeng_protocol',
      modelName: 'Seedream 5.5',
      resolution: '1.5k',
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
    };
  });

  // 准备商品卡 6 张原图 + 仅前 2 张有 FABE 文案的场景变体（后 4 张无文案）
  env.store.mutate((st) => {
    const p = st.baseProfiles.find((x) => x.id === 'bp1');
    p.imageSets[0].mainImages = ['001.jpg', '002.jpg', '003.jpg', '001.jpg', '002.jpg', '003.jpg'];
    p.mainImages = ['001.jpg', '002.jpg', '003.jpg', '001.jpg', '002.jpg', '003.jpg'];
    p.sceneImages = [{
      id: 'scn_partial_copy',
      scene: '新机防摔实拍',
      topic: '新机摔怕了才换全包壳',
      image: '',
      activeVariantId: 'var_partial_1',
      variants: [{
        id: 'var_partial_1',
        name: '变体 A',
        productCard: {
          title: '适用iPhone18ProMax高透全包防摔手机壳',
          fabeSlides: [
            { slotIndex: 0, role: 'hook', lines: ['新机摔怕了', '全包才踏实'] },
            { slotIndex: 1, role: 'F', lines: ['相机键全包保护'] },
            { slotIndex: 2, role: 'A', lines: [] },
            { slotIndex: 3, role: 'B', lines: [] },
            { slotIndex: 4, role: 'E', lines: [] },
          ],
        },
        graphicNote: {
          title: '新机到手先套全包壳才安心',
          coverLines: ['吃个饭相机按键丢了？'],
          body: '今天吃完饭低头一看，拍照键差点磕坏，赶紧换了全包壳。',
          hashtags: ['苹果手机', '手机壳', '全包手机壳'],
        },
      }],
    }];
  });

  // 1) 商品卡 copy_only（不改背景）：6 张底图但仅 2 张有文案 → 只调即梦 2 次，后 4 张 0 积分直用原图
  jimengCalls.length = 0;
  const tCard = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'card',
      imageScope: 'all',
      imageEditMode: 'copy_only',
      sceneId: 'scn_partial_copy',
      variantId: 'var_partial_1',
    },
  });
  const doneCard = await env.runner.executeTask(tCard.taskId);
  assert.equal(doneCard.status, 'done');
  assert.equal(jimengCalls.length, 2, '商品卡不改背景且仅前 2 张有文案时，严禁为后 4 张无文案图调用即梦浪费积分');
  const setAfter = env.store.read().baseProfiles.find((x) => x.id === 'bp1').imageSets.find((s) => s.id === doneCard.resultIds[2]);
  assert.equal(setAfter.mainImages.length, 6, '最终套图仍保留全部 6 张顺序');
  assert.ok(setAfter.mainImages[0].startsWith('gen_') && setAfter.mainImages[1].startsWith('gen_'), '前 2 张有文案槽位应为新生成图');
  assert.deepEqual(setAfter.mainImages.slice(2), ['003.jpg', '001.jpg', '002.jpg', '003.jpg'], '后 4 张无文案无换背景槽位须原位直用原图');

  // 2) 图文 ai_ugc + copy_only（不改背景）：4 张底图但选题变体仅封面有文案 → 只调即梦 1 次，后 3 张 0 积分直用原图
  jimengCalls.length = 0;
  const tNote = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      imageMode: 'ai_ugc',
      noteImageCount: 4,
      imageEditMode: 'copy_only',
      sceneId: 'scn_partial_copy',
      variantId: 'var_partial_1',
    },
  });
  const doneNote = await env.runner.executeTask(tNote.taskId);
  assert.equal(doneNote.status, 'done');
  assert.equal(jimengCalls.length, 1, '图文不改背景且仅封面有文案时，只应为封面调用 1 次即梦，内页无文案图须 0 积分直用原图');
  const noteAfter = env.store.read().graphicNotes.find((n) => n.id === doneNote.resultIds[0]);
  assert.equal(noteAfter.images.length, 4);
  assert.ok(noteAfter.images[0].startsWith('gen_note_'), '封面有文案应为新生成图');
  assert.deepEqual(noteAfter.images.slice(1), ['002.jpg', '003.jpg', '001.jpg'], '内页无文案无换背景槽位须直用原图');

  // 3) 图文 cover_only + copy_only 且显式清空封面文案（customCoverLines: []）→ 0 次即梦调用，直接 0 积分成功落库
  jimengCalls.length = 0;
  const tNoteZero = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      sceneId: 'scn_partial_copy',
      variantId: 'var_partial_1',
      selectedBaseImages: ['002.jpg', '003.jpg', '001.jpg'],
      customTitle: '今天新机裸奔一天差点翻车',
      customCoverLines: [],
    },
  });
  const doneNoteZero = await env.runner.executeTask(tNoteZero.taskId);
  assert.equal(doneNoteZero.status, 'done');
  assert.equal(jimengCalls.length, 0, '封面既不改背景也无封面大字时须 0 次调用即梦直接用原图');
  const noteZeroAfter = env.store.read().graphicNotes.find((n) => n.id === doneNoteZero.resultIds[0]);
  assert.deepEqual(noteZeroAfter.images, ['002.jpg', '003.jpg', '001.jpg']);
});

test('人货场第一性原理闭环：档案底图角色打标 + 全店共享痛点图分类隔离 + 0-Token按选题自动选1~5张底图与1张场景图 + 赛马归因反哺', async () => {
  const genCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    genCalls.push({ scriptName, baseImagePath: cfg.baseImagePath, bgRef: cfg.backgroundRefImagePath });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return {
      ok: true,
      mode: 'jimeng_protocol',
      modelName: 'Seedream 5.5',
      resolution: '1.5k',
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
    };
  });

  // 1) 档案底图 0-Token 人工打标：001=上机实拍，002=结构防护(软边/拍照键)，003=配色展示(勃艮第红)
  env.store.mutate((st) => {
    const p = st.baseProfiles.find((x) => x.id === 'bp1');
    p.publishStatus = 'published';
    p.douyinProductId = '3857673014720200888';
  });
  env.service.updateProfileImageMeta({ profileId: 'bp1', filename: '001.jpg', role: '上机实拍', tags: ['正面实拍'] });
  env.service.updateProfileImageMeta({ profileId: 'bp1', filename: '002.jpg', role: '结构防护', tags: ['软边', '拍照键', '全包'] });
  env.service.updateProfileImageMeta({ profileId: 'bp1', filename: '003.jpg', role: '配色展示', tags: ['勃艮第红', '显白'] });
  const profAfterTag = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
  assert.equal(profAfterTag.imageMeta['002.jpg'].role, '结构防护');
  assert.deepEqual(profAfterTag.imageMeta['002.jpg'].tags, ['软边', '拍照键', '全包']);

  // 2) 全店共享场景库同时入库「实拍场景(居家餐桌 / 咖啡馆)」与「痛点损失图(新机磨损拍照键磕损)」
  const painImgName = 'pain_wear_test.jpg';
  fs.writeFileSync(path.join(env.store.uploadsDir, painImgName), TINY_PNG);
  const scDining = env.service.upsertSceneLibraryItem({
    image: '001.jpg',
    name: '居家餐桌日常实拍',
    assetKind: 'scene',
    spaceType: '居家餐桌',
    audienceTags: ['苹果机主', '日常用餐'],
  });
  const scCafe = env.service.upsertSceneLibraryItem({
    image: '003.jpg',
    name: '咖啡馆下午茶实拍',
    assetKind: 'scene',
    spaceType: '咖啡馆',
    audienceTags: ['颜值党', '穿搭'],
  });
  const painItem = env.service.upsertSceneLibraryItem({
    image: painImgName,
    name: '新机拍照键磕损磨损实拍',
    assetKind: 'pain',
    spaceType: '按键磕损',
    audienceTags: ['新机磨损', '拍照键', '磕损'],
  });
  assert.equal(painItem.assetKind, 'pain');

  // 校验：场景匹配函数严禁把痛点图当成换背景参考图
  const pureMatched = matchRealScenesForProduct({
    sceneLibrary: env.store.read().sceneLibrary,
    profile: profAfterTag,
    count: 5,
  });
  assert.equal(pureMatched.some((x) => x.assetKind === 'pain'), false, '实拍场景匹配必须严格排除痛点损失图');

  // 3) 图文「新机保护/拍照键」选题：AI 自动挑痛点损失图作封面 + 软边结构防护作图2 + 居家餐桌作场景图
  const noteMatch = env.runner.matchMediaForTopic({
    profileId: 'bp1',
    carrier: 'note',
    topic: '吃个饭发现手机侧面拍照键磕坏了',
    title: '好像..又要换全包手机壳了..?',
    body: '吃了个饭发现新机拍照键裸露被桌面磕出痕，真的太心疼了',
    painTrigger: '拍照键裸露磕损磨损',
    sellingPoint: '全包软边保护拍照键',
    maxImages: 4,
  });
  assert.equal(noteMatch.selectedBaseImages[0], painImgName, '新机保护痛点选题须自动选中全店痛点损失图作为图文封面');
  assert.equal(noteMatch.selectedBaseImages[1], '002.jpg', '第 2 张解法证据位须自动选中标有「结构防护/软边/拍照键」的底图');
  assert.equal(noteMatch.coverRole, '痛点损失');
  assert.equal(noteMatch.recommendedScene.id, scDining.id, '吃饭痛点语境须自动匹配「居家餐桌」实拍场景图而非咖啡馆');

  // 4) 商品卡同选题：严禁混入全店痛点图，自动将「结构防护(002.jpg)」提前作首图
  const cardMatch = env.runner.matchMediaForTopic({
    profileId: 'bp1',
    carrier: 'card',
    topic: '新机拍照键全包防摔保护',
    sellingPoint: '全包软边防摔',
    maxImages: 3,
  });
  assert.equal(cardMatch.selectedBaseImages.includes(painImgName), false, '商品卡发货主图严禁混入痛点损失图');
  assert.equal(cardMatch.selectedBaseImages[0], '002.jpg', '商品卡保护类选题须优先把「结构防护」底图排首位');

  // 5) 完整生成图文并发布：验证 coverRole 与 sceneLibraryId 贯通落库到图文 / 队列 / 赛马榜
  const tNote = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      selectedBaseImages: noteMatch.selectedBaseImages,
      sceneImageId: scDining.id,
      coverRole: noteMatch.coverRole,
      angleTag: '贬值账单',
      customTitle: '吃个饭发现新机拍照键磕出痕了',
      customCoverLines: ['吃个饭相机按键磕坏了？'],
      customBody: '真得套全包软边壳，裸露拍照键太容易刮花。',
    },
  });
  const doneNote = await env.runner.executeTask(tNote.taskId);
  assert.equal(doneNote.status, 'done');
  assert.ok(genCalls[0].baseImagePath.endsWith(painImgName), '封面生图垫图须精准使用自动选中的痛点损失图');
  const savedNote = env.store.read().graphicNotes.find((n) => n.id === doneNote.resultIds[0]);
  const savedQ = env.store.read().queue.find((q) => q.id === doneNote.resultIds[1]);
  assert.equal(savedNote.coverRole, '痛点损失');
  assert.equal(savedNote.sceneLibraryId, scDining.id);
  assert.equal(savedQ.coverRole, '痛点损失');
  assert.equal(savedQ.sceneLibraryId, scDining.id);

  env.service.updatePublishStatus({
    items: [{ queueId: savedQ.id, status: 'published', douyinNoteId: '799887766554433' }],
  });
  const raceItem = env.store.read().raceMetrics.find((r) => r.douyinNoteId === '799887766554433');
  assert.equal(raceItem.coverRole, '痛点损失', '赛马榜须完整承接 coverRole 归因');
  assert.equal(raceItem.sceneLibraryId, scDining.id, '赛马榜须完整承接 sceneLibraryId 归因');
  assert.equal(raceItem.angleTag, '贬值账单', '赛马榜须完整承接场景价值母公式 angleTag 归因');
  // 模拟该「贬值账单」作品跑出出单，验证下一轮 AI 选题自动反哺优先母公式
  env.store.mutate((st) => {
    const r = st.raceMetrics.find((x) => x.douyinNoteId === '799887766554433');
    if (r) { r.orders = 5; r.exposure = 3200; r.gmv = 199; }
  });

  // 6) 多张痛点损失图连续匹配（如二手卖机边框掉漆/划痕损失具像化）+ 选题/文案上下文透传全店痛点图与算法反馈铁律
  const painImg2 = 'pain_frame_scratch.jpg';
  fs.writeFileSync(path.join(env.store.uploadsDir, painImg2), TINY_PNG);
  env.service.upsertSceneLibraryItem({
    image: painImg2,
    name: '手机边角磨损掉漆划痕实拍',
    assetKind: 'pain',
    spaceType: '新机磨损',
    audienceTags: ['边角磨损', '掉漆', '划痕', '二手贬值'],
  });
  const multiPainMatch = env.runner.matchMediaForTopic({
    profileId: 'bp1',
    carrier: 'note',
    topic: '去二手平台卖手机因边框一条小划痕少卖大几百',
    title: '卖二手手机就因一条小划痕少卖600..',
    body: '拆硬壳把手机边角磨出划痕掉漆，验机直接扣钱，血泪教训一定要换软边全包壳',
    painTrigger: '硬壳刮花边框导致二手卖机少卖大几百',
    sellingPoint: '软边不伤机',
    maxImages: 4,
  });
  assert.equal(multiPainMatch.slots[0].source, 'pain_library', '多图磨损损失选题图 1 须优先配痛点损失图');
  assert.equal(multiPainMatch.slots[1].source, 'pain_library', '全店有≥2张痛点图时图 2 须继续配第 2 张痛点损失图强化视觉冲击');
  assert.notEqual(multiPainMatch.selectedBaseImages[0], multiPainMatch.selectedBaseImages[1], '多张痛点图严禁重复选同一张');
  assert.equal(multiPainMatch.selectedBaseImages[2], '002.jpg', '第 3 张解法证据位须自动衔接「结构防护/软边」底图');

  let capturedTopicUserMsg = '';
  let capturedTopicSysMsg = '';
  const promptAuditCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
      if (key === 'llm') {
        return {
          async prepareCall(cfg) {
            return {
              config: cfg,
              async *stream(req) {
                capturedTopicSysMsg = String(req?.system || '');
                const c0 = req?.messages?.[0]?.content;
                capturedTopicUserMsg = Array.isArray(c0) ? c0.map((x) => x?.text || '').join('\n') : String(c0 || '');
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    topics: [{
                      topic: '去二手平台卖手机因一条划痕少卖600',
                      funnelTier: '大盘破圈',
                      angleTag: '损失经历',
                      painTrigger: '硬壳拆装刮花中框导致卖二手被砍价600元',
                      feedbackSignal: '触发新机主评论晒划痕与收藏避坑→沉淀高客单保值人群标签',
                      conversionHook: '置顶神评晒全包软边拆装实拍收割换壳需求',
                      sellingPoint: '软边不刮中框',
                      hookReason: '真实经济损失引发强烈共鸣与收藏',
                      visualSuggestion: '前2张边角磨损掉漆痛点图→图3软边全包特写→图4上机实拍',
                      title: '卖二手手机就因一条小划痕少卖600..',
                      coverLines: ['一条划痕少卖600？', '硬壳拆装太伤框'],
                      body: '今天去卖旧机，验机师傅指着中框一条硬壳刮出来的细痕直接砍掉600块，心都在滴血，你们拆硬壳边框有划痕吗？',
                      hashtags: ['苹果手机', '手机壳', '二手保值', '软边全包壳'],
                      afterSearchKeywords: ['不刮边框手机壳', '18pm软边全包壳'],
                      pinnedComment: '血泪教训，新机千万别套硬壳！刚换了这个全包软边壳拆装完全不伤中框🥹',
                    }],
                  }),
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const promptAuditRunner = createTaskRunner({ store: env.store, service: env.service, selectorsStore: env.selectorsStore, getDshCtx: () => promptAuditCtx });
  const tpRes = await promptAuditRunner.generateAiTopics({ profileId: 'bp1', count: 2, carrier: 'note' });
  assert.equal(tpRes.ok, true);
  assert.ok(capturedTopicSysMsg.includes('卖点 4 阶跃迁') && capturedTopicSysMsg.includes('贬值账单') && capturedTopicSysMsg.includes('灾祸分级'), '选题 System Prompt 须刻入 4 阶跃迁与 6 大场景价值母公式');
  assert.ok(capturedTopicUserMsg.includes('全店已有痛点损失实拍图') && capturedTopicUserMsg.includes('手机边角磨损掉漆划痕实拍'), '选题请求须自动注入全店已有痛点图最小上下文');
  assert.ok(capturedTopicUserMsg.includes('本店赛马榜历史已跑出曝光/出单的优先母公式') && capturedTopicUserMsg.includes('贬值账单'), '赛马榜出单的母公式须自动反哺注入下一轮选题 Prompt');
  assert.ok(tpRes.topics[0].feedbackSignal.includes('人群标签'), '选题输出须保留算法反馈与人群标签信号');
  assert.equal(tpRes.topics[0].profileId, 'bp1', '策划选题须精准挂载卖点事实所属商品 ID');
  assert.equal(tpRes.topics[0].douyinProductId, '3857673014720200888', '策划选题须透传挂载商品的真实抖店商品 ID');
  assert.ok(tpRes.topics[0].coverImage && tpRes.topics[0].matchedImages.length >= 3, '策划选题时须 0-Token 自动预选封面底图与配图方案');
  const persistedTopic = env.store.read().baseProfiles.find((p) => p.id === 'bp1').sceneImages.find((s) => s.id === tpRes.topics[0].sceneId);
  assert.equal(persistedTopic.coverImage, tpRes.topics[0].coverImage, 'AI 选取的封面底图须持久落库作为选题预览图');
  assert.equal(persistedTopic.variants[0].graphicNote.title, '卖二手手机就因一条小划痕少卖600..', '策划选题时须同步落库可审核产物文案');
  assert.equal(persistedTopic.variants[0].graphicNote.pinnedComment, undefined, '置顶评论已全局移除，策划选题不再落库置顶神评');

  // 6.5) 校验「灾祸分级」母公式在 Step 2 文案创作时自动注入专属指令与视觉锤
  let capturedCopyUserMsg = '';
  const copyAuditCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
      if (key === 'llm') {
        return {
          async prepareCall(cfg) {
            return {
              config: cfg,
              async *stream(req) {
                const c0 = req?.messages?.[0]?.content;
                capturedCopyUserMsg = Array.isArray(c0) ? c0.map((x) => x?.text || '').join('\n') : String(c0 || '');
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    title: '不同手机壳能替18PM挡几级灾？你的扛几级',
                    coverLines: ['能替新机挡几级灾？'],
                    body: '1级防桌面磨镜头，2级防硬壳拆装刮中框，3级防桌角磕碰。你们现在戴的壳能扛到第几级？',
                    hashtags: ['苹果手机', '手机壳', 'iPhone18promax', '软边全包手机壳'],
                    pinnedComment: '血泪教训，想保二手残值至少选能扛住2级不刮框的软边全包壳🥹',
                  }),
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const copyAuditRunner = createTaskRunner({ store: env.store, service: env.service, selectorsStore: env.selectorsStore, getDshCtx: () => copyAuditCtx });
  const cpGrade = await copyAuditRunner.generateAiCopy({
    profileId: 'bp1',
    topic: '不同手机壳能替新机挡几级灾？',
    angleTag: '灾祸分级',
    carrier: 'note',
  });
  assert.equal(cpGrade.ok, true);
  assert.ok(capturedCopyUserMsg.includes('场景价值母公式：灾祸分级') && capturedCopyUserMsg.includes('1~5 级日常灾祸'), '文案生成须按所选母公式自动注入对应场景价值指令与视觉锤');

  // 7) 前端静态防回归校验：商品底图1秒打标、Step3自动配图配场与案例页签
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(
    clientSrc.includes("{ key: 'cases', label: '案例' }")
      && clientSrc.includes('data-pdp-img-role=')
      && clientSrc.includes('function runWizardAutoMatch')
      && clientSrc.includes('id="eaWizAutoMatchBtn"'),
    '前端须具备案例页签、商品详情底图角色1秒打标与 Step3 自动配图配场交互',
  );
});

test('纯推理默认模型（如 hy4flash-free）策划选题自动提额防思考耗尽且不误转 Agent + saveTopicCopy 兜底补封面', async () => {
  const env = makeEnv(async () => ({ ok: true }));
  let capturedPrepareMaxTokens = 0;
  let capturedStreamMaxTokens = 0;
  const reasoningOnlyCtx = {
    get(key) {
      if (key === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'workbuddy', model: 'hy4flash-free' }) };
      }
      if (key === 'llm') {
        return {
          async prepareCall(params, _signal, mapControls) {
            capturedPrepareMaxTokens = Number(params.maxTokens || 0);
            const controls = mapControls({}, {
              id: 'hy4flash-free',
              maxTokens: 64000,
              supportsImages: true,
              reasoning: {
                supports: true,
                onlyReasoning: true,
                supportedEfforts: ['high'],
                defaultEffort: 'high',
                canDisableThinking: false,
              },
            });
            return {
              config: { maxTokens: params.maxTokens, ...controls },
              async *stream(cfg) {
                capturedStreamMaxTokens = Number(cfg.maxTokens || 0);
                // 模拟纯推理模型先输出较长 reasoning-delta，再输出紧凑 JSON
                yield { type: 'reasoning-delta', text: '快速构思4条不同场景价值母公式的爆款选题...' };
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    topics: [
                      {
                        topic: '以旧换新因边框小划痕少卖600太亏了',
                        funnelTier: '大盘破圈',
                        angleTag: '贬值账单',
                        painTrigger: '换机估价边框掉漆直接扣600',
                        sellingPoint: '软边全包',
                        title: '以旧换新就因边框一条小划痕，少卖600..',
                        coverLines: ['一条划痕少卖600？'],
                        body: '昨天去估价，验机师一眼挑出边框硬壳磨出的白痕，直接少给600。你们拆完硬壳边框有细痕吗？',
                        hashtags: ['苹果手机', '手机壳', '二手手机保值'],
                        afterSearchKeywords: ['不刮边框软壳'],
                        pinnedComment: '血泪教训，新机千万别套硬壳，换全包软边稳保二手残值🥹',
                      },
                    ],
                  }),
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const r = createTaskRunner({ store: env.store, service: env.service, selectorsStore: env.selectorsStore, getDshCtx: () => reasoningOnlyCtx });
  const out = await r.generateAiTopics({ profileId: 'bp1', count: 4, carrier: 'note' });
  assert.equal(out.ok, true, '纯推理默认模型应直连成功，严禁误转 Agent');
  assert.equal(out.needsAgentFallback, false);
  assert.ok(capturedPrepareMaxTokens >= 16384, `prepareCall maxTokens 须 >= 16384，实际为 ${capturedPrepareMaxTokens}`);
  assert.ok(capturedStreamMaxTokens >= 24576, `onlyReasoning 模型 stream maxTokens 须自动提额至 >= 24576，实际为 ${capturedStreamMaxTokens}`);
  assert.equal(out.topics.length, 1);
  assert.ok(out.topics[0].coverImage, '直连策划落库后必须自动绑定 coverImage');

  // saveTopicCopy 未传 coverImage 时须自动 0-Token 补齐封面
  const manualSaved = r.saveTopicCopy({
    profileId: 'bp1',
    topic: '硬壳拆装把中框磨掉漆太心梗',
    angleTag: '血泪惨状',
    carrier: 'note',
    title: '劝你别套硬壳了，拆开中框全掉漆',
    body: '拆开一看边框全是细划痕，心疼死了。',
  });
  assert.ok(manualSaved.scene.coverImage, 'saveTopicCopy 即使未传 coverImage 也须 0-Token 自动补全封面');
});

test('方案 A+B：视觉建档 + 以图定题直指唯一封面 + 点图定题 + 换封面按图重写', async () => {
  const env = makeEnv(async () => ({ ok: true }));
  const p1 = env.service.upsertSceneLibraryItem({
    image: '002.jpg',
    assetKind: 'pain',
    name: '新机摔破损',
    spaceType: '损失痛点',
  });
  const p2 = env.service.upsertSceneLibraryItem({
    image: '003.jpg',
    assetKind: 'pain',
    name: '新机摔破损',
    spaceType: '损失痛点',
  });

  // 1) 批量写入视觉建档（含 visualDesc / visualHook），且后续单独改角色不擦除 visualDesc
  const savedIdx = env.service.batchSaveVisionIndex({
    profileImages: [
      {
        profileId: 'bp1',
        filename: '001.jpg',
        role: '结构防护',
        tags: ['软边弯折', '全包防护'],
        visualDesc: '手指轻捏高透软壳边框弯折展示柔韧弹性，不刮中框',
        visualHook: '硬壳刮花痛点后的软边解法铁证',
      },
    ],
    sceneItems: [
      {
        id: p1.id,
        name: '验机台边框磕坑',
        spaceType: '损失痛点',
        audienceTags: ['二手验机', '边框磕坑'],
        visualDesc: '蓝色维修垫与双苹果原盒背景，酒红新机顶框清晰磕坑掉漆',
        visualHook: '以旧换新少卖600的贬值账单王炸封面',
      },
      {
        id: p2.id,
        name: '顶角水泥地深砸坑',
        spaceType: '摔机现场',
        audienceTags: ['水泥地摔机', '顶角深坑'],
        visualDesc: '微距特写铝合金顶角砸出密密麻麻深麻坑，震撼惨状',
        visualHook: '下车滑落水泥地血泪惨状封面',
      },
    ],
  });
  assert.equal(savedIdx.updatedProfiles, 1);
  assert.equal(savedIdx.updatedScenes, 2);

  // 修改 role 不得清空 visualDesc
  env.service.updateProfileImageMeta({ profileId: 'bp1', filename: '001.jpg', role: '细节特写' });
  const afterPartial = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
  assert.equal(afterPartial.imageMeta['001.jpg'].role, '细节特写');
  assert.ok(afterPartial.imageMeta['001.jpg'].visualDesc.includes('弯折'), '局部更新 role 时须保留已建档的 visualDesc');

  // 2) 以图定题：验证带编号的真实画面清单喂给大模型，且按 coverAssetId 精准绑定唯一封面 + 批内去重
  let capturedTopicUserMsg = '';
  let capturedCopyUserMsg = '';
  const visionGroundedCtx = {
    get(key) {
      if (key === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'workbuddy', model: 'hy4flash-free' }) };
      }
      if (key === 'llm') {
        return {
          async prepareCall(params) {
            return {
              config: { maxTokens: params.maxTokens },
              async *stream(cfg) {
                const u = cfg.messages?.[0]?.content?.[0]?.text || '';
                if (u.includes('已拍板的唯一选题')) {
                  capturedCopyUserMsg = u;
                  yield {
                    type: 'text-delta',
                    text: JSON.stringify({
                      title: '刚拆封去验机，顶角这坑直接砍600',
                      coverLines: ['验机台当场砍600'],
                      body: '蓝色验机垫上一放，验机师一眼指出顶角掉漆坑，心疼坏了。你们换机被扣过钱吗？',
                      hashtags: ['苹果手机', '二手手机保值'],
                      afterSearchKeywords: ['不刮边框软壳'],
                      pinnedComment: '血泪教训，新机一定第一时间套全包软边壳护住中框🥹',
                    }),
                  };
                } else {
                  capturedTopicUserMsg = u;
                  yield {
                    type: 'text-delta',
                    text: JSON.stringify({
                      topics: [
                        {
                          topic: '验机台顶角一个小磕坑少卖600太亏了',
                          funnelTier: '大盘破圈',
                          angleTag: '贬值账单',
                          coverAssetId: 'P1',
                          innerAssetIds: ['M1'],
                          coverMatchReason: '验机台顶框磕坑与贬值账单100%契合',
                          painTrigger: '二手验机顶角磕坑直接扣600',
                          sellingPoint: '软边全包',
                          title: '去验机台估价，顶角这小坑直接少卖600',
                          coverLines: ['小磕坑少卖600'],
                          body: '在蓝色验机垫上验机师一眼挑出顶框掉漆，直接少给600。',
                          hashtags: ['苹果手机', '二手保值'],
                          pinnedComment: '劝大家新机直接换全包软边护框🥹',
                        },
                        {
                          topic: '下车滑落水泥地顶角砸出深麻坑太心梗',
                          funnelTier: '大盘破圈',
                          angleTag: '血泪惨状',
                          coverAssetId: 'P2',
                          innerAssetIds: ['M1'],
                          coverMatchReason: '水泥地深麻坑实拍直击摔机心梗',
                          painTrigger: '下车掏兜滑落水泥地顶角砸变形',
                          sellingPoint: '软边防摔',
                          title: '下车手滑砸水泥地，顶角直接砸出麻坑',
                          coverLines: ['顶角砸出深麻坑'],
                          body: '刚下车手机飞出去，捡起来顶角全是麻坑，心碎一地。',
                          hashtags: ['苹果手机', '防摔手机壳'],
                          pinnedComment: '换了这个加厚软边全包壳安心多了🥹',
                        },
                      ],
                    }),
                  };
                }
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            };
          },
        };
      }
      return null;
    },
  };

  const r = createTaskRunner({ store: env.store, service: env.service, selectorsStore: env.selectorsStore, getDshCtx: () => visionGroundedCtx });
  const topicRes = await r.generateAiTopics({ profileId: 'bp1', count: 2, carrier: 'note' });
  assert.equal(topicRes.ok, true);
  assert.ok(capturedTopicUserMsg.includes('[P1]') && capturedTopicUserMsg.includes('蓝色维修垫') && capturedTopicUserMsg.includes('以图定题铁律'), '策划选题须把带编号的真实视觉画面清单喂给大模型');
  assert.equal(topicRes.topics[0].coverImage, '003.jpg', '第1条选题须精准命中 coverAssetId=P1（unshift后首位003.jpg）');
  assert.equal(topicRes.topics[1].coverImage, '002.jpg', '第2条选题须精准命中 coverAssetId=P2（002.jpg）且与第1条不撞封面');

  // 3) 点图定题：锁定 focusCoverImage 时所有选题封面强制锁定为该图
  const focusedRes = await r.generateAiTopics({ profileId: 'bp1', count: 2, carrier: 'note', focusCoverImage: '003.jpg' });
  assert.equal(focusedRes.ok, true);
  assert.ok(capturedTopicUserMsg.includes('点图定题 · 强锁定封面') && capturedTopicUserMsg.includes('顶角水泥地深砸坑'), '点图定题须将指定图片真实画面注入 Prompt');
  assert.ok(focusedRes.topics.every((tp) => tp.coverImage === '003.jpg'), '点图定题返回的所有选题必须锁定该封面图');

  // 4) 换封面按图重写：generateAiCopy 传入 coverImage 须把该图画面细节注入 Prompt 并锁定该封面
  const copyRes = await r.generateAiCopy({
    profileId: 'bp1',
    topic: '验机台顶角磕坑少卖600',
    carrier: 'note',
    coverImage: '002.jpg',
  });
  assert.equal(copyRes.ok, true);
  assert.ok(capturedCopyUserMsg.includes('用户已锁定的封面实拍图') && capturedCopyUserMsg.includes('蓝色维修垫'), '换封面重写须注入当前锁定封面的真实画面描述');
  assert.equal(copyRes.coverImage, '002.jpg', '按锁定封面重写后须保持该封面图不变');

  // 5) indexVisualAssets 建档检查（先检测出未建档图片返回 Agent Prompt，补齐建档后返回 alreadyIndexed=true）+ 前端静态入口校验
  const idxPending = await r.indexVisualAssets({ profileId: 'bp1' });
  assert.equal(idxPending.needsAgentFallback, true);
  assert.ok(idxPending.unindexedCount > 0 && idxPending.agentPrompt.includes('/vision/save-batch'), '存在未建档图片时须生成一键 Agent 识图建档指令');
  env.service.batchSaveVisionIndex({
    profileImages: [
      { profileId: 'bp1', filename: '002.jpg', role: '上机实拍', tags: ['透明壳'], visualDesc: '真机上机实拍', visualHook: '实拍信任' },
      { profileId: 'bp1', filename: '003.jpg', role: '配色展示', tags: ['防摔'], visualDesc: '四角气囊展示', visualHook: '防摔证据' },
    ],
  });
  const idxCheck = await r.indexVisualAssets({ profileId: 'bp1' });
  assert.equal(idxCheck.ok, true, '所有图片均已建档时 indexVisualAssets 应返回 alreadyIndexed=true');
  assert.equal(idxCheck.alreadyIndexed, true);

  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(clientSrc.includes('data-topic-from-asset') && clientSrc.includes('coverImage: lockedCoverImg'), '前端须保留「选题」点图定题能力与弹窗按锁定封面重写');
});

test('本地像素级醒图风贴字（生产默认）：加封面字 0 次调即梦 0 积分 100% 无损保原图 + 换背景加字拆分为纯换背景再本地贴字', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-local-overlay-test-'));
  const store = new Store({ dataFile: path.join(dir, 'store.json'), mediaRoot: makeFixtureMediaRoot() });
  installPlatformForTest(store, 'douyin');
  const selectorsStore = new SelectorsStore(path.join(dir, 'selectors.json'));
  const service = createService(store, { selectorsStore });
  const jimengCalls = [];
  // 不传 defaultTextRenderEngine，严格测试真实生产默认（'local'）
  const runner = createTaskRunner({
    store,
    service,
    selectorsStore,
    egoExecutor: async (scriptName, cfg) => {
      if (scriptName === 'jimeng-gen.mjs') {
        jimengCalls.push({ imageEditMode: cfg.imageEditMode, imagePrompt: cfg.imagePrompt, backgroundRefImagePath: cfg.backgroundRefImagePath });
        // 模拟即梦输出一张干净实拍底图
        fs.copyFileSync(cfg.baseImagePath, cfg.outputPath);
        return { ok: true, mode: 'jimeng_protocol', modelName: 'Seedream 5.5', resolution: '1.5k', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
      }
      return { ok: true };
    },
  });

  // 1) 「加封面字（copy_only）」：默认走本地像素级贴字，0 次调即梦、0 积分、输出真实 PNG 封面
  const t1 = service.dispatchTask({
    command: 'generate_image',
    prompt: '二手估价划痕贬值对比',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      customTitle: '以旧换新有划痕少卖600',
      customCoverLines: ['有痕少600', '香菇难受～'],
    },
  });
  const done1 = await runner.executeTask(t1.taskId);
  assert.equal(done1.status, 'done');
  assert.equal(jimengCalls.length, 0, '生产默认 copy_only（只加封面字）严禁调用即梦，须走 0 积分本地像素级贴字');
  assert.ok(done1.logs.some((l) => l.msg.includes('本地像素级贴字完成（0积分 · 原图100%无损')), '日志须记录本地像素级贴字完成');
  const savedNote1 = store.read().graphicNotes.find((n) => n.id === done1.resultIds[0]);
  assert.ok(savedNote1 && savedNote1.images[0]);
  const outPath1 = store.resolveMediaFile(savedNote1.images[0]);
  assert.ok(outPath1 && fs.statSync(outPath1).size > 5000, '本地像素贴字必须输出真实有效图片文件');

  // 2) 「换背景 + 加封面字（copy_and_bg）」：先调即梦纯换背景（imageEditMode=bg_only 且提示词不含文字排版指令），再本地精准贴字
  const scItem = service.upsertSceneLibraryItem({ image: '002.jpg', assetKind: 'scene', name: '咖啡厅实拍', spaceType: '咖啡馆' });
  const t2 = service.dispatchTask({
    command: 'generate_image',
    prompt: '换咖啡厅背景并加封面字',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      imageMode: 'cover_only',
      imageEditMode: 'copy_and_bg',
      sceneImageId: scItem.id,
      customTitle: '咖啡厅换背景贴字测试',
      customCoverLines: ['一道划痕少600', '软边护框真香'],
    },
  });
  const done2 = await runner.executeTask(t2.taskId);
  assert.equal(done2.status, 'done');
  assert.equal(jimengCalls.length, 1, 'copy_and_bg 封面应调即梦 1 次做纯光学换背景');
  assert.equal(jimengCalls[0].imageEditMode, 'bg_only', 'copy_and_bg 传给即梦时应降级为纯 bg_only 避免即梦画错字');
  assert.ok(!jimengCalls[0].imagePrompt.includes('第一行主标「'), '传给即梦的纯换背景提示词不应夹杂文字排版指令');
  assert.ok(done2.logs.some((l) => l.msg.includes('换背景后已完成本地像素级贴字（0错字）')), '换背景后须紧接本地像素级贴字');

  // 3) 前端按钮提示校验：不换背景只加字时展示「贴字 · 0积分」
  const clientSrc = fs.readFileSync('/Users/cz/.dsh/ecom-autopilot/plugin/client.js', 'utf8');
  assert.ok(clientSrc.includes('贴字 · 0积分'), '前端在只加封面字模式下须清晰展示「贴字 · 0积分」');
});

test('带货五步闭环升级：价格锚点注入 + 禁复读痛点与看图说话腔 + 图文必含 ≥2 张本品实拍代码级硬锁', async () => {
  const env = makeEnv(async () => ({ ok: true }));
  // 添加 3 张痛点图
  env.service.upsertSceneLibraryItem({ image: '002.jpg', assetKind: 'pain', name: '验机台边框磕坑', spaceType: '损失痛点', visualDesc: '验机台顶框磕坑掉漆' });
  env.service.upsertSceneLibraryItem({ image: '003.jpg', assetKind: 'pain', name: '顶角水泥地深坑', spaceType: '摔机现场', visualDesc: '水泥地深砸坑' });
  // 给商品 3 张主图打上不同文件名/角色，便于验证本品图硬锁
  const p = env.store.read().baseProfiles.find((x) => x.id === 'bp1');
  const pImgA = 'prod_soft_bend_test.jpg';
  const pImgB = 'prod_onphone_test.jpg';
  fs.copyFileSync(env.store.resolveMediaFile('001.jpg'), path.join(env.store.uploadsDir, pImgA));
  fs.copyFileSync(env.store.resolveMediaFile('001.jpg'), path.join(env.store.uploadsDir, pImgB));
  env.service.upsertProfile({
    ...p,
    minPrice: 32.6,
    specs: (p.specs || []).map((sp) => ({ ...sp, price: Math.max(32.6, Number(sp.price) || 32.6) })),
    mainImages: [pImgA, pImgB, '001.jpg'],
    imageSets: [{ ...(p.imageSets?.[0] || {}), id: 'set_1', name: '套图1', mainImages: [pImgA, pImgB, '001.jpg'] }],
    imageMeta: {
      [pImgA]: { role: '结构防护', tags: ['软边弯折', '不刮框'], visualDesc: '手指掰弯软边展示柔韧性' },
      [pImgB]: { role: '上机实拍', tags: ['酒红上机', '透亮'], visualDesc: '酒红新机套壳上机质感实拍' },
    },
  });

  // 1) 代码级硬锁：哪怕大模型把 innerAssetIds 全选成 P 痛点图，matchMediaForTopic 仍必须强保 ≥2 张本品实拍图！
  const matchedAllPainInput = env.runner.matchMediaForTopic({
    profileId: 'bp1',
    carrier: 'note',
    topic: '验机台顶角磕坑少卖600',
    title: '验机台顶角磕坑少卖600',
    painTrigger: '顶角露白少卖600',
    preferredCoverImage: '002.jpg',
    slidePlan: [
      { slotIndex: 0, wantRole: '痛点损失', wantTags: ['磕坑'] },
      { slotIndex: 1, wantRole: '痛点损失', wantTags: ['深坑'] },
      { slotIndex: 2, wantRole: '痛点损失', wantTags: ['掉漆'] },
    ],
  });
  const painFiles = new Set(['002.jpg', '003.jpg']);
  const prodSlots = matchedAllPainInput.selectedBaseImages.filter((fn) => !painFiles.has(fn));
  assert.equal(matchedAllPainInput.selectedBaseImages[0], '002.jpg', '封面位仍须保留强冲击痛点图');
  assert.ok(prodSlots.length >= 2, `图文配图硬锁须保证至少 2 张本品实拍图，实际选出：${JSON.stringify(matchedAllPainInput.selectedBaseImages)}`);
  assert.ok(prodSlots.includes(pImgA), '后半段本品图应优先挑出「结构防护」对症解法图');

  // 2) Prompt 审计：策划请求须自动注入价格价值锚点、五步带货闭环与禁用老梗/看图说话约束
  let seenSys = '';
  let seenUsr = '';
  const auditCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'workbuddy', model: 'hy4flash-free' }) };
      if (key === 'llm') {
        return {
          async prepareCall(params) {
            return {
              config: { maxTokens: params.maxTokens },
              async *stream(cfg) {
                seenSys = cfg.system || '';
                seenUsr = cfg.messages?.[0]?.content?.[0]?.text || '';
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    topics: [{
                      topic: '验机台边框一处掉漆直接少卖600',
                      funnelTier: '大盘破圈',
                      angleTag: '贬值账单',
                      coverAssetId: 'P1',
                      innerAssetIds: ['P2', 'P1'], // 故意模拟模型只选痛点图，验证后端硬锁仍补齐 ≥2 张本品实拍
                      painTrigger: '验机台边框掉漆扣600',
                      sellingPoint: '软壳',
                      title: '去验机台估价，顶角米粒坑少给600',
                      coverLines: ['一条划痕少600', '验机台真砍价'],
                      body: '昨天去以旧换新，验机师翻到顶角米粒大掉漆直接扣600。回来立刻把硬壳换成了30来块的全软边壳，拆装不刮中框还透原色，几十块守住600残值太值了。你们换机前会先套软边壳吗？',
                      hashtags: ['苹果手机', '手机壳', '二手手机保值', '全软边手机壳'],
                      afterSearchKeywords: ['不刮边框全软壳', '酒红透明软壳'],
                      pinnedComment: '血泪教训真别裸奔了，换全包软边安心太多，想要左下角/搜同款～',
                    }],
                  }),
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const auditRunner = createTaskRunner({ store: env.store, service: env.service, selectorsStore: env.selectorsStore, getDshCtx: () => auditCtx });
  const tp = await auditRunner.generateAiTopics({ profileId: 'bp1', count: 1, carrier: 'note' });
  assert.equal(tp.ok, true);
  assert.ok(seenSys.includes('五步带货闭环') && seenSys.includes('一抛一接') && seenSys.includes('18pm首摔！！！') && seenSys.includes('禁止看图说话腔') && seenSys.includes('香菇难受') && seenSys.includes('「一抛一接」绝不复读'), 'System Prompt 须包含五步带货闭环、封面抛情绪×标题接壳呼应、禁复读与看图说话/过时老梗');
  assert.ok(seenUsr.includes('价格价值锚点') && seenUsr.includes('¥32.6') && seenUsr.includes('必须至少包含 2 张 M/S'), 'User Prompt 须自动注入售价价格锚点与必露 ≥2 张本品实拍约束');
  assert.equal(tp.topics[0].pinnedComment, undefined, '置顶评论已全局移除，选题不再产出置顶神评');
  const genProdImgs = tp.topics[0].matchedImages.filter((fn) => !painFiles.has(fn));
  assert.ok(genProdImgs.length >= 2, `即便模型 innerAssetIds 只给痛点图，落库图文仍须硬锁包含 ≥2 张本品实拍，实际：${JSON.stringify(tp.topics[0].matchedImages)}`);
});

test('赛马榜视觉降噪 + 标题防描述/话题污染（sanitizeRaceTitle 与 syncRaceMetrics 保留纯标题）', async () => {
  const { sanitizeRaceTitle } = await import('../core/models.mjs');

  assert.equal(
    sanitizeRaceTitle(
      '这种惨度我不敢裸机了… 小磕我以前还能装没事，水泥地这一砸是真服了，铝合金果真脆皮，边角一圈麻点看着就疼。 #iPhone18Promax #苹果新机 #软壳',
      { contentType: 'note' },
    ),
    '这种惨度我不敢裸机了…',
    '图文标题须自动剥离正文描述与 #话题 尾巴',
  );
  assert.equal(
    sanitizeRaceTitle(
      '挑壳踩坑总结：全软壳适用苹果iPhone18pro 防摔实拍 挑手机壳最怕看着厚重或者用几天就不顺眼，换了好几个之后留下来常戴的是这款。 #好物分享',
      { contentType: 'note' },
    ),
    '挑壳踩坑总结：全软壳适用苹果iPhone18pro 防摔实拍',
    '标题内短词空格须保留，仅剥离正文长句与 #话题',
  );
  assert.equal(
    sanitizeRaceTitle('适用苹果 iPhone 18 Pro Max 勃艮第酒红全软防摔壳', { contentType: 'card' }),
    '适用苹果 iPhone 18 Pro Max 勃艮第酒红全软防摔壳',
    '商品卡标题不受正文剥离影响',
  );

  const env = makeEnv();
  env.store.mutate((s) => {
    s.graphicNotes.push({
      id: 'note_clean_1',
      baseProfileId: 'bp1',
      douyinProductId: '3856944835227418948',
      douyinNoteId: '7716871504058780928',
      title: '这种惨度我不敢裸机了…',
      body: '小磕我以前还能装没事，水泥地这一砸是真服了。',
      images: ['001.jpg', '002.jpg', '003.jpg'],
      publishStatus: 'published',
    });
    s.raceMetrics.push({
      id: 'race_note_clean_1',
      contentType: 'note',
      noteId: 'note_clean_1',
      douyinNoteId: 'dy_note_temp123',
      title: '这种惨度我不敢裸机了…',
      exposure: 0,
      clicks: 0,
      orders: 0,
      gmv: 0,
      status: '观察中',
    });
  });

  env.service.syncRaceMetrics({
    records: [{
      contentType: 'note',
      douyinNoteId: '7716871504058780928',
      title: '这种惨度我不敢裸机了… 小磕我以前还能装没事，水泥地这一砸是真服了，铝合金果真脆皮。 #iPhone18Promax #软壳',
      exposure: 40,
      clicks: 3,
      orders: 0,
      gmv: 0,
    }],
  });

  const synced = env.store.read().raceMetrics.find((r) => r.id === 'race_note_clean_1');
  assert.equal(synced.douyinNoteId, '7716871504058780928', '临时 ID 仍须正常按标题回填真实抖店图文 ID');
  assert.equal(synced.exposure, 40, '观看/曝光数须同步落库');
  assert.equal(synced.title, '这种惨度我不敢裸机了…', '同步取数严禁把抖店返回的正文描述与 #话题 覆写到赛马榜标题');

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('ea-race-stats') && clientSrc.includes('cleanRaceDisplayTitle') && clientSrc.includes('ea-race-sub'),
    'client.js 赛马榜列表须具备降噪纯标题净化与对齐指标列',
  );
});

test('生成弹窗图文配图完整保留（严禁因 3 步 slidePlan 把 4~6 张图文底图截断成仅前 3 张）', async () => {
  const { matchMediaAndSceneForTopic } = await import('../core/drafting.mjs');
  const prof = {
    id: 'bp_note_4',
    title: '勃艮第酒红全软壳适用苹果iPhone18ProMax',
    mainImages: ['m1.jpg', 'm2.jpg', 'm3.jpg', 'm4.jpg', 'm5.jpg'],
    imageMeta: {
      'm1.jpg': { role: '结构防护' },
      'm2.jpg': { role: '上机实拍' },
      'm3.jpg': { role: '细节特写' },
      'm4.jpg': { role: '手持场景' },
      'm5.jpg': { role: '配色展示' },
    },
    specs: [],
  };
  const sceneLib = [{
    id: 'pain_1',
    assetKind: 'pain',
    name: '边框磕损',
    image: 'p1.jpg',
    visualDesc: '边框摔出麻点磕痕',
  }];
  const threeStepPlan = [
    { slotIndex: 0, intent: '痛点钩子', wantRole: '痛点损失', wantTags: ['磕痕'] },
    { slotIndex: 1, intent: '结构解法', wantRole: '结构防护', wantTags: ['软壳'] },
    { slotIndex: 2, intent: '上机信任', wantRole: '上机实拍', wantTags: ['实拍'] },
  ];
  const res4 = matchMediaAndSceneForTopic({
    profile: prof,
    sceneLibrary: sceneLib,
    carrier: 'note',
    topic: '下车一滑，还是软壳吧…',
    slidePlan: threeStepPlan,
    preferredCoverImage: 'p1.jpg',
    preferredInnerImages: ['m1.jpg', 'm2.jpg', 'm3.jpg'],
    maxImages: 0,
  });
  assert.deepEqual(
    res4.selectedBaseImages,
    ['p1.jpg', 'm1.jpg', 'm2.jpg', 'm3.jpg'],
    'slidePlan 仅 3 步时，仍须完整保留全部 4 张已配图文底图，不得截断为前 3 张',
  );

  const res6 = matchMediaAndSceneForTopic({
    profile: prof,
    sceneLibrary: sceneLib,
    carrier: 'note',
    topic: '全组 6 图实拍展示',
    slidePlan: threeStepPlan,
    preferredCoverImage: 'p1.jpg',
    preferredInnerImages: ['m1.jpg', 'm2.jpg', 'm3.jpg', 'm4.jpg', 'm5.jpg'],
    maxImages: 0,
  });
  assert.equal(res6.selectedBaseImages.length, 6, '图文配图上限支持 3~9 张，用户已选 6 张不得被压回 3 或 5 张');
});

test('抖音搜索爆款图文方法论升级：双引擎10大母公式 + 纯图无字(clean) + 抖音原生居中字(douyin_punch)/红条(douyin_pill)逐图0积分渲染', async () => {
  const { VALUE_FORMULA_META } = await import('../core/drafting.mjs');
  for (const key of ['颜值氛围', '反差吐槽', '多色PK', '凡尔赛反转']) {
    assert.ok(VALUE_FORMULA_META[key], `VALUE_FORMULA_META 须包含抖音实证高赞母公式「${key}」`);
  }
  assert.equal(VALUE_FORMULA_META['颜值氛围'].defaultCoverStyle, 'clean', '颜值氛围默认须为纯图无字 clean');
  assert.equal(VALUE_FORMULA_META['反差吐槽'].defaultCoverStyle, 'douyin_punch', '反差吐槽默认须为抖音原生居中白字黑边 douyin_punch');
  assert.equal(VALUE_FORMULA_META['多色PK'].defaultCoverStyle, 'clean', '多色PK默认须为纯图无字 clean');

  const env = makeEnv();
  // 1) 验证 generateAiTopics 支持同时产出 clean（纯图无字）与 douyin_punch（连环翻页短字）并完整落库 coverStyle
  const mockCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'workbuddy', model: 'hy4flash-free' }) };
      if (key === 'llm') {
        return {
          async prepareCall(params) {
            return {
              config: { maxTokens: params.maxTokens },
              async *stream() {
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    topics: [
                      {
                        topic: '再说一万次也是勃艮第红颜值的神',
                        funnelTier: '大盘破圈',
                        angleTag: '颜值氛围',
                        coverStyle: 'clean',
                        coverAssetId: 'M1',
                        innerAssetIds: ['M2', 'M3'],
                        painTrigger: '原机酒红质感被厚重壳毁掉',
                        sellingPoint: '透亮不发灰',
                        title: '再说一万次也是勃艮第红颜值的神',
                        coverLines: ['不应被保留的字'],
                        body: '阳光下透出来的酒红原色真的美晕了',
                        hashtags: ['iphone18promax', '勃艮第红', '手机壳', '美甲'],
                        afterSearchKeywords: ['苹果18promax酒红壳', '透亮软壳'],
                        pinnedComment: '高清透亮还不发灰，终于没白买酒红新机🥹',
                        slidePlan: [
                          { slotIndex: 0, wantRole: '上机实拍', wantTags: ['酒红'], overlayCopy: '' },
                          { slotIndex: 1, wantRole: '结构防护', wantTags: ['软边'], overlayCopy: '' },
                          { slotIndex: 2, wantRole: '手持场景', wantTags: ['日常'], overlayCopy: '' },
                        ],
                      },
                      {
                        topic: '我一般很少差评 主要是丑到忍不住了！',
                        funnelTier: '大盘破圈',
                        angleTag: '反差吐槽',
                        coverStyle: 'douyin_punch',
                        coverAssetId: 'M1',
                        innerAssetIds: ['M2', 'M3'],
                        painTrigger: '劣质透明壳发灰毁掉勃艮第红',
                        sellingPoint: '高清透亮',
                        title: '我一般很少差评 主要是丑到忍不住了！',
                        coverLines: ['貌美原皮'],
                        body: '连买两个发灰丑壳气到睡不着，换回高清透亮软边壳才把酒红颜值救回来。',
                        hashtags: ['iphone18promax', 'iphone新品开箱', '勃艮第红', '手机壳'],
                        afterSearchKeywords: ['18pm不发灰透明壳', '勃艮第红手机壳'],
                        pinnedComment: '透亮酒红软边终于不发灰了，看图3上机质感直接拿捏🥹',
                        slidePlan: [
                          { slotIndex: 0, wantRole: '上机实拍', wantTags: ['酒红'], overlayCopy: '貌美原皮' },
                          { slotIndex: 1, wantRole: '对比实拍', wantTags: ['对比'], overlayCopy: '这是什么东西啊！' },
                          { slotIndex: 2, wantRole: '结构防护', wantTags: ['软边'], overlayCopy: '' },
                        ],
                      },
                    ],
                  }),
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const dyRunner = createTaskRunner({
    store: env.store,
    service: env.service,
    selectorsStore: env.selectorsStore,
    getDshCtx: () => mockCtx,
  });
  const tpRes = await dyRunner.generateAiTopics({ profileId: 'bp1', count: 2, carrier: 'note' });
  assert.equal(tpRes.ok, true);
  assert.equal(tpRes.topics[0].coverStyle, 'clean');
  assert.deepEqual(tpRes.topics[0].coverLines, [], 'coverStyle=clean 须强制清空封面字，保持纯图无字');
  assert.equal(tpRes.topics[1].coverStyle, 'douyin_punch');
  assert.deepEqual(tpRes.topics[1].slideCopies.slice(0, 2), ['貌美原皮', '这是什么东西啊！'], '反差吐槽须保留逐图翻页短字');

  // 2) 验证 douyin_punch 逐图 0 积分本地像素贴字（0 次调用即梦，图1+图2 均本地无损出图，图3 保持原图）
  let jimengCalls = 0;
  const noteRunner = createTaskRunner({
    store: env.store,
    service: env.service,
    selectorsStore: env.selectorsStore,
    scriptExecutor: async () => {
      jimengCalls += 1;
      return { ok: false, reason: '不应调用即梦' };
    },
  });
  const task = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      coverStyle: 'douyin_punch',
      customTitle: '我一般很少差评 主要是丑到忍不住了！',
      customCoverLines: ['貌美原皮'],
      customSlideCopies: ['貌美原皮', '这是什么东西啊！', ''],
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  await noteRunner.executeTask(task.taskId);
  assert.equal(jimengCalls, 0, 'douyin_punch 逐图短字贴字须 0 次调用即梦（0 积分）');
  const noteDone = env.store.read().tasks.find((t) => t.taskId === task.taskId);
  assert.equal(noteDone.status, 'done');
  const savedNote = env.store.read().graphicNotes[0];
  assert.ok(savedNote.images[0].startsWith('gen_note_'), '图1 须生成本地 douyin_punch 居中贴字图');
  assert.ok(savedNote.images[1].startsWith('gen_note_sl_'), '图2 有逐图短字时须自动执行 0 积分本地贴字');
  assert.equal(savedNote.images[2], '003.jpg', '图3 无贴字文案须原封不动直用原图');

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('data-wiz-cover-style') && clientSrc.includes('ea-pv-overlay-punch') && clientSrc.includes('ea-pv-overlay-pill'),
    'client.js 须支持抖音居中字/红条字效切换与所见即所得预览',
  );
});

test('换背景手部策略：有手时自然替换为带精致美甲的年轻女生的手（无手保持无手，不换背景保持原手）', async () => {
  const { buildBackgroundRefPrompt } = await import('../core/drafting.mjs');

  const pBgAuto = buildBackgroundRefPrompt({
    carrier: 'note',
    imageEditMode: 'bg_only',
    hasHand: null,
    isPureSceneRef: true,
  });
  assert.ok(
    pBgAuto.includes('美甲的年轻女生的手') && pBgAuto.includes('无手则保持无手'),
    '双参考图换背景（默认未知有无手）须声明：有手则替换为带精致美甲的年轻女生的手，无手保持无手',
  );
  assert.equal(pBgAuto.includes('商品主体与手部完整保留不变'), false, '换背景 Prompt 严禁同时出现“手部完整保留不变”与“替换为美甲女生的手”的矛盾指令');

  const pBgHasHand = buildBackgroundRefPrompt({
    carrier: 'card',
    imageEditMode: 'copy_and_bg',
    hasHand: true,
    isPureSceneRef: true,
  });
  assert.ok(pBgHasHand.includes('美甲的年轻女生的手') && pBgHasHand.includes('握持姿态与手指位置不变'), '确认含手换背景须保留握持姿态并替换为美甲女生的手');

  const pBgNoHand = buildBackgroundRefPrompt({
    carrier: 'card',
    imageEditMode: 'bg_only',
    hasHand: false,
    isPureSceneRef: true,
  });
  assert.ok(pBgNoHand.includes('保持原图无手纯摆拍形态、不凭空加手'), '确认无手纯摆拍换背景不得凭空加手');
});

test('100倍曝光破流五项硬锁：封面禁空壳 + 低质电梯场景降权 + 精确机型标签防串号 + 竞品角标自动裁边 + 大盘破圈默认非挂车', async () => {
  const { matchMediaAndSceneForTopic, alignModelHashtags, buildBackgroundRefPrompt } = await import('../core/drafting.mjs');

  // 1) 精确机型标签防串号 + 5标签上限
  assert.deepEqual(
    alignModelHashtags(['iphone18promax', '手机壳', '勃艮第红', '透明手机壳', 'iphone壳分享', '多余废标签'], 'iPhone 18 Pro', 5),
    ['iphone18pro', '手机壳', '勃艮第红', '透明手机壳', 'iphone壳分享'],
    '18 Pro 商品严禁误打 #iphone18promax，且标签上限严格为 5 个',
  );

  // 2) 封面禁空壳硬锁 + 低质电梯场景降权
  const prof = {
    id: 'bp_18pro_test',
    title: '勃艮第酒红适用苹果iPhone18pro透明软边手机壳',
    mainImages: ['empty_shell.jpg', 'mounted_real.jpg', 'detail_side.jpg', 'front_screen.jpg'],
    imageMeta: {
      'empty_shell.jpg': { role: '空壳展示', tags: ['空壳', '透明背板'], visualDesc: '手持空壳（壳内无手机）' },
      'mounted_real.jpg': { role: '上机实拍', tags: ['酒红上机', '真机背面'], visualDesc: '手持套好壳的酒红真机背面全貌' },
      'detail_side.jpg': { role: '细节特写', tags: ['侧边按键', '真机实拍'], visualDesc: '侧面按键与加高镜框特写' },
      'front_screen.jpg': { role: '手持场景', tags: ['正面亮屏', '真机实拍'], visualDesc: '正面亮屏日常手持图' },
    },
    specs: [],
  };
  const scenes = [
    { id: 'sc_elev', assetKind: 'scene', source: 'real_shot', spaceType: '通勤电梯', name: '写字楼电梯广告牌', image: 'elev.jpg' },
    { id: 'sc_cafe', assetKind: 'scene', source: 'real_shot', spaceType: '咖啡馆', name: '精品咖啡厅木桌暖光', image: 'cafe.jpg' },
  ];
  const matched = matchMediaAndSceneForTopic({
    profile: prof,
    sceneLibrary: scenes,
    carrier: 'note',
    topic: '勃艮第红颜值实拍',
    preferredCoverImage: 'empty_shell.jpg',
    preferredInnerImages: ['mounted_real.jpg', 'detail_side.jpg', 'front_screen.jpg'],
  });
  assert.equal(matched.selectedBaseImages[0], 'mounted_real.jpg', '颜值图文即使传入空壳作 preferredCover，仍须自动替换为真机上机实拍当封面');
  assert.ok(matched.selectedBaseImages.includes('empty_shell.jpg'), '空壳应顺延保留为内页材质自证图');
  assert.equal(matched.recommendedScene.id, 'sc_cafe', '场景匹配须优先咖啡厅暖光并降权冷灰电梯广告牌场景');

  // 3) 换背景防杂乱广告海报硬约束
  const bgP = buildBackgroundRefPrompt({ carrier: 'note', imageEditMode: 'bg_only', isPureSceneRef: true });
  assert.ok(bgP.includes('严禁背景中出现杂乱商业广告海报'), '换背景 Prompt 须声明严禁杂乱广告海报');

  // 4) 本地贴字脚本自动裁切竖屏小红书底部角标水印（5.5%）
  const { execFileSync } = await import('node:child_process');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eap-wm-'));
  const srcPortrait = path.join(tmpDir, '1040g_test_portrait.png');
  const outClean = path.join(tmpDir, 'out_clean.png');
  execFileSync('python3', ['-c', `from PIL import Image; Image.new("RGB",(600,1000),(140,60,70)).save(${JSON.stringify(srcPortrait)})`]);
  const pyOut = execFileSync(
    'python3',
    [path.resolve('scripts/local-text-overlay.py')],
    {
      input: JSON.stringify({
        baseImagePath: srcPortrait,
        outputPath: outClean,
        headline: '',
        subline: '',
        coverStyle: 'clean',
        stripCornerWatermark: true,
      }),
      encoding: 'utf8',
    },
  );
  const resLine = pyOut.split('\n').find((l) => l.startsWith('__EAP_RESULT__'));
  const parsed = JSON.parse(resLine.slice('__EAP_RESULT__'.length));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.trimmedWatermark, true, '竖屏痛点/小红书图开启 stripCornerWatermark 后须自动裁切底部 5.5% 角标边');
  assert.equal(parsed.height, 945, '1000px 竖屏图裁底 5.5% 后高度应为 945px');

  // 5) 前端大盘破圈默认非挂车破流 + 一键切换胶囊
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes("initRefs.noteType = 'organic'") && clientSrc.includes('非挂车破流'),
    'client.js 须对大盘破圈图文默认开启非挂车破流并提供一键切换胶囊',
  );
});

test('借势破局 4 大母公式 + 0 积分「从夯到拉」排行榜封面(1080x1440)与内页逐图短字完整闭环', async () => {
  const { VALUE_FORMULA_META, buildDefaultTierRows } = await import('../core/drafting.mjs');
  for (const key of ['从夯到拉', '配色怎么搭', '跨品好物合集', '配件红黑榜']) {
    assert.ok(VALUE_FORMULA_META[key], `VALUE_FORMULA_META 须包含借势破权母公式「${key}」`);
  }
  assert.equal(VALUE_FORMULA_META['从夯到拉'].defaultCoverStyle, 'tier_list');
  assert.equal(VALUE_FORMULA_META['配件红黑榜'].defaultCoverStyle, 'tier_list');
  const defRows = buildDefaultTierRows({ topic: '透明手机壳从夯到拉', sellingPoint: '全包软边', colorHint: '勃艮第红' });
  assert.equal(defRows.length, 5);
  assert.equal(defRows[0].rank, '夯');

  const env = makeEnv();
  let jimengCalls = 0;
  const tierRunner = createTaskRunner({
    store: env.store,
    service: env.service,
    selectorsStore: env.selectorsStore,
    scriptExecutor: async () => {
      jimengCalls += 1;
      return { ok: false, reason: 'tier_list 封面与内页短字均应走本地 0 积分渲染' };
    },
  });
  const task = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      coverStyle: 'tier_list',
      customTitle: '透明手机壳从夯到拉！买过6款踩坑总结',
      customCoverLines: ['透明手机壳从夯到拉', '买过6款不服来辩'],
      tierRows: defRows,
      customSlideCopies: ['透明手机壳从夯到拉', '夯：透亮软边不发灰', '拉完了：发黄硬壳刮边框', ''],
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  await tierRunner.executeTask(task.taskId);
  assert.equal(jimengCalls, 0, '从夯到拉排行榜封面与内页短字须 0 次调用即梦（0 积分）');
  const doneTask = env.store.read().tasks.find((t) => t.taskId === task.taskId);
  assert.equal(doneTask.status, 'done');
  const savedNote = env.store.read().graphicNotes[0];
  assert.equal(savedNote.noteType, 'organic', '借势榜单图文须落库为非挂车破流(organic)');
  assert.equal(savedNote.images.length, 4, 'tier_list 首图为独立排行榜封面，须保留全部 3 张原实拍图作为内页（共 4 张）');
  assert.ok(savedNote.images[0].startsWith('gen_note_cover_'), '图1 须为本地生成的 3:4 从夯到拉排行榜封面');
  assert.ok(savedNote.images[1].startsWith('gen_note_sl_'), '图2 有逐页短字须用 douyin_punch 本地无损贴字');
  assert.ok(savedNote.images[2].startsWith('gen_note_sl_'), '图3 有逐页短字须用 douyin_punch 本地无损贴字');
  assert.equal(savedNote.images[3], '003.jpg', '图4 无短字须直用原图');

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes("['tier_list', '排行']") && clientSrc.includes('direction: planDirection'),
    'client.js 须支持排行字效切换与选题输入框直接传借势方向给策划',
  );
});

test('0 积分「手账整套样式」(scrapbook) 按页切换 6 角色版式(封面/云朵/留白/标签/双胶囊/和纸胶带便利贴)完整闭环', async () => {
  const { normalizeCoverStyle } = await import('../core/models.mjs');
  const { buildScrapbookSlidePack } = await import('../core/drafting.mjs');
  assert.equal(normalizeCoverStyle('scrapbook'), 'scrapbook');
  assert.equal(normalizeCoverStyle('手账'), 'scrapbook');

  const pack6 = buildScrapbookSlidePack({
    profile: { title: '勃艮第红全软壳适用苹果18ProMax', sellingPoints: ['高透不发黄', '全包护镜头', '轻薄裸机感'] },
    headline: '以为会发黄',
    subline: '勃艮第红全软壳实拍一周感受',
    totalSlides: 6,
  });
  assert.equal(pack6.length, 6);
  assert.equal(Array.isArray(pack6[0].callouts) && pack6[0].callouts.length, 2, '手账封面 P1 须自动产出 2 条 ☑ 卖点勾选气泡项（对齐红鸦封面样式）');
  const { VALUE_FORMULA_META: vfmSb } = await import('../core/drafting.mjs');
  assert.equal(vfmSb['真实测评']?.defaultCoverStyle, 'scrapbook', '须内置红鸦同款「真实测评」母公式并默认匹配 scrapbook 手账整套样式');
  assert.deepEqual(
    pack6.map((s) => s.slideRole),
    ['cover', 'cloud_callout', 'margin_note', 'frosted_tag', 'dual_highlight', 'summary'],
    '6 张手账整套样式须依次轮换 cover → cloud_callout → margin_note → frosted_tag → dual_highlight → summary',
  );
  assert.equal(pack6[5].summaryItems.length, 3, '尾页和纸胶带便利贴须自动提炼 3 条勾选清单');

  const env = makeEnv();
  let jimengCalls = 0;
  const sbRunner = createTaskRunner({
    store: env.store,
    service: env.service,
    selectorsStore: env.selectorsStore,
    scriptExecutor: async () => {
      jimengCalls += 1;
      return { ok: false, reason: '手账整套样式在 copy_only 下须全程 0 积分本地出图' };
    },
  });

  const task = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      coverStyle: 'scrapbook',
      customTitle: '勃艮第红全软壳实拍一周感受，颜值手感都在线',
      customCoverLines: ['以为会发黄', '勃艮第红全软壳实拍感受'],
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg', '004.jpg'],
    },
  });
  await sbRunner.executeTask(task.taskId);
  assert.equal(jimengCalls, 0, '手账整套样式须 0 次调用即梦（0 积分）');
  const doneTask = env.store.read().tasks.find((t) => t.taskId === task.taskId);
  assert.equal(doneTask.status, 'done');
  const savedNote = env.store.read().graphicNotes[0];
  assert.equal(savedNote.images.length, 4, '4 张选图须整套全部完成手账样式叠加（P1封面+P2云朵+P3留白+P4便利贴总结）');
  assert.ok(savedNote.images[0].startsWith('gen_note_cover_'), 'P1 须为本地手账封面');
  assert.ok(savedNote.images[1].startsWith('gen_note_sl_'), 'P2 须为本地手账云朵指向页');
  assert.ok(savedNote.images[2].startsWith('gen_note_sl_'), 'P3 须为本地手账留白批注页');
  assert.ok(savedNote.images[3].startsWith('gen_note_sl_'), 'P4 尾页须为本地和纸胶带便利贴总结页');

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes("['scrapbook', '手账']") && clientSrc.includes('ea-pv-sb-sticky'),
    'client.js 须提供「手账」字效切换与所见即所得便利贴/云朵预览',
  );
});

test('小红书爆款「素颜晒单」纯图零文字闭环：防误选痛点图 + clean硬锁(0积分直出/纯换背景无字) + 前端「纯图」字效', async () => {
  const { VALUE_FORMULA_META, resolveDistinctSceneVisual } = await import('../core/drafting.mjs');
  assert.ok(VALUE_FORMULA_META['素颜晒单'], '须内置小红书爆款「素颜晒单」母公式');
  assert.equal(VALUE_FORMULA_META['素颜晒单'].defaultCoverStyle, 'clean');
  assert.equal(VALUE_FORMULA_META['素颜晒单'].funnelTier, '大盘破圈');

  // 1) 轻奢车内与暖光苹果桌面场景预设升级校验
  const carScene = resolveDistinctSceneVisual({ scene: '车内通勤随手拍' });
  assert.equal(carScene.presetKey, 'modern_car_interior');
  assert.ok(carScene.visualSetting.includes('菱格'), '车内场景预设须升级为浅米白菱格真皮高赞实拍感');
  const deskScene = resolveDistinctSceneVisual({ scene: '极简冰川蓝iPad暖光桌面晒单' });
  assert.equal(deskScene.presetKey, 'apple_desk_warm');

  // 2) 防误判痛点图硬锁 + clean 硬锁（使用 makeEnv 注入 mock scriptExecutor）
  let jimengCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    jimengCalls.push({ scriptName, imageEditMode: cfg.imageEditMode, imagePrompt: cfg.imagePrompt });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return { ok: true, mode: 'jimeng_protocol', modelName: 'Seedream 5.5', resolution: '1.5k', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
  });
  env.store.mutate((st) => {
    const p = st.baseProfiles.find((x) => x.id === 'bp1');
    p.imageMeta = {
      '001.jpg': { role: '上机实拍', tags: ['酒红', '勃艮第', '上机'] },
      '002.jpg': { role: '配色展示', tags: ['透黑', '高透', '原色'] },
      '003.jpg': { role: '细节特写', tags: ['侧边', '全包', '拍照键', '软边'] },
    };
    st.sceneLibrary = [
      { id: 'pain_1', assetKind: 'pain', name: '边框磕损掉漆惨状', image: 'pain_scratch.jpg', spaceType: '痛点损失', audienceTags: ['拍照键', '全包', '软边'] },
      { id: 'scn_car', assetKind: 'scene', source: 'real_shot', name: '浅米白真皮车内实拍', image: '001.jpg', spaceType: '车内通勤', audienceTags: ['酒红', '极简'] },
    ];
  });

  const matched1 = env.runner.matchMediaForTopic({
    profileId: 'bp1',
    carrier: 'note',
    topic: '极简主义 冰川蓝',
    title: '极简主义 冰川蓝',
    body: '还是全包拍照键滴',
    sellingPoint: '全包拍照键',
    maxImages: 3,
  });
  assert.equal(matched1.slots.some((s) => s.source === 'pain_library'), false, '「极简主义 冰川蓝 + 还是全包拍照键滴」绝不能混入痛点损失图');
  assert.equal(matched1.slots[0].filename, '001.jpg', '素颜晒单首图须锁定真机上机实拍');

  const matched2 = env.runner.matchMediaForTopic({
    profileId: 'bp1',
    carrier: 'note',
    topic: '苹果18勃艮第红搭透黑壳无敌了',
    title: '苹果18勃艮第红搭透黑壳无敌了',
    body: '还是全包软壳！',
    sellingPoint: '全包软壳',
    maxImages: 3,
  });
  assert.equal(matched2.slots.some((s) => s.source === 'pain_library'), false, '「勃艮第红搭透黑壳 + 还是全包软壳！」绝不能混入痛点损失图');

  // 3) runner.mjs coverStyle='clean' 硬锁：
  // 3a) copy_only 即使带残留 customCoverLines，也必须 0 次调用即梦、0 贴字直接原图直出
  jimengCalls = [];
  const tCleanZero = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      coverStyle: 'clean',
      customTitle: '极简主义 冰川蓝',
      customBody: '还是全包拍照键滴',
      customCoverLines: ['残留旧封面字不应渲染'],
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  const doneZero = await env.runner.executeTask(tCleanZero.taskId);
  assert.equal(doneZero.status, 'done');
  assert.equal(jimengCalls.length, 0, 'clean 纯图无字模式在 copy_only 下即使有残留文案也须 0 积分直用原图');
  const savedZero = env.store.read().graphicNotes.find((n) => n.id === doneZero.resultIds[0]);
  assert.deepEqual(savedZero.images, ['001.jpg', '002.jpg', '003.jpg'], 'clean 纯图无字 copy_only 须保持 100% 原图无贴字');

  // 3b) copy_and_bg + all_slides + coverStyle='clean' 须强制降级为 bg_only 纯换背景且零文字
  jimengCalls = [];
  const tCleanBg = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'ai_ugc',
      noteImageCount: 3,
      imageEditMode: 'copy_and_bg',
      coverStyle: 'clean',
      sceneImageId: 'scn_car',
      customTitle: '苹果18勃艮第红搭透黑壳无敌了',
      customBody: '还是全包软壳！',
      customCoverLines: ['不应出现在纯图上的字'],
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  const doneBg = await env.runner.executeTask(tCleanBg.taskId);
  assert.equal(doneBg.status, 'done');
  assert.equal(jimengCalls.length, 3, 'clean 纯图全套换背景须为 3 张图统一执行纯换背景');
  assert.ok(jimengCalls.every((c) => c.imageEditMode === 'bg_only'), 'clean 模式下即梦参数必须强制为 bg_only 严禁画字');
  assert.ok(jimengCalls.every((c) => !c.imagePrompt.includes('不应出现在纯图上的字')), 'clean 模式下生图提示词严禁混入残留封面字');

  // 4) 前端 client.js 「纯图」字效选项与 clean 态保持校验
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes("['clean', '纯图']") && clientSrc.includes("activeStyleEst === 'clean'") && clientSrc.includes('isCleanPreview'),
    'client.js 须在字效栏提供「纯图」选项并正确保持 clean 预览无浮层与 0 积分估算',
  );
});

test('4 层人货场精准标签矩阵（8~12个）：全系列机型 + 颜色 + 品类工艺 + 风格泛词，自动过滤跨代串号/低质泛词/虚假磁吸', async () => {
  const { buildLayeredNoteHashtags } = await import('../core/drafting.mjs');

  // 1) LLM 仅输出少量标签且混入跨代错型号、低质泛词、虚假磁吸 → 0-Token 自动清洗并按 4 层补齐至 8~12 个
  const backfilled = buildLayeredNoteHashtags({
    tags: ['苹果18', 'iphone15promax', '好物分享', '磁吸手机壳', '勃艮第酒红色'],
    phoneModel: 'iPhone 18 Pro Max',
    colorHints: ['勃艮第酒红色', '冰川蓝'],
    sellingPoints: ['高透透明', '全包按键', '软边硬背'],
    title: '苹果18勃艮第红搭透明软边壳无敌了',
    body: '还是全包拍照键滴',
    angleTag: '素颜晒单',
    isMagSafe: false,
  });
  assert.ok(backfilled.length >= 8 && backfilled.length <= 12, `标签总数须在 8~12 之间，实际 ${backfilled.length}: ${backfilled.join(',')}`);
  assert.equal(backfilled.includes('iphone15promax'), false, '18 系列严禁混入跨代错型号 iphone15promax');
  assert.equal(backfilled.includes('好物分享'), false, '严禁保留低质商家泛词 #好物分享');
  assert.equal(backfilled.some((t) => /磁吸/i.test(t)), false, '无磁吸商品严禁混入磁吸标签');
  // 校验 4 层全覆盖
  const modelCnt = backfilled.filter((t) => /^(?:iphone|苹果)18/i.test(t) && !/手机壳|颜色/.test(t)).length;
  const colorCnt = backfilled.filter((t) => /红|蓝|颜色/.test(t) && !/手机壳/.test(t)).length;
  const catCnt = backfilled.filter((t) => /透明手机壳|全包按键手机壳|软边硬背手机壳|手机壳推荐/.test(t)).length;
  const styleCnt = backfilled.filter((t) => /极简手机壳|高级感手机壳|高颜值手机壳/.test(t)).length;
  assert.ok(modelCnt >= 3 && modelCnt <= 5, `第1层机型词须 3~5 个，实际 ${modelCnt}`);
  assert.ok(colorCnt >= 2 && colorCnt <= 3, `第2层颜色词须 2~3 个，实际 ${colorCnt}`);
  assert.ok(catCnt >= 2 && catCnt <= 3, `第3层品类工艺词须 2~3 个，实际 ${catCnt}`);
  assert.ok(styleCnt >= 1 && styleCnt <= 2, `第4层风格泛词须 1~2 个，实际 ${styleCnt}`);

  // 2) LLM 已按 4 层完整产出 12 个精准标签 → 完整保留且不截断为 5 个
  const full12 = [
    '苹果18', '苹果18p', '苹果18pm', '苹果18promax',
    '勃艮第酒红色', '冰川蓝',
    'iphone18透明手机壳', '全包按键手机壳', '苹果18手机壳推荐', '软边硬背手机壳',
    '极简手机壳', '高级感手机壳',
  ];
  const kept = buildLayeredNoteHashtags({
    tags: full12,
    phoneModel: 'iPhone 18 Pro Max',
    colorHints: ['勃艮第酒红色', '冰川蓝'],
    sellingPoints: ['透明', '全包按键', '软边硬背'],
    isMagSafe: false,
  });
  assert.ok(kept.length >= 10 && kept.length <= 12, `完整 4 层标签矩阵须保留 10~12 个，实际 ${kept.length}`);
  assert.ok(kept.includes('苹果18') && kept.includes('苹果18pm') && kept.includes('全包按键手机壳') && kept.includes('极简手机壳'));
});

test('产品库「案例」替换「场景」：抖音/小红书口令导入、未登录/超时提示与一键复刻图文闭环', async () => {
  let mockMode = 'xhs_ok';
  const env = makeEnv(async (scriptName, cfg) => {
    assert.equal(scriptName, 'fetch-viral-case.mjs');
    if (mockMode === 'waiting_auth') {
      return {
        ok: false,
        status: 'waiting_auth',
        platform: 'douyin',
        authMessage: '抖音未登录或登录超时，请在弹出的 Ego Lite 浏览器完成登录后重试',
      };
    }
    if (mockMode === 'dy_ok') {
      return {
        ok: true,
        platform: 'douyin',
        url: 'https://www.douyin.com/note/7688266941202882161',
        title: '秋天的水果就是漂亮 特别是我的iPhone18 promax',
        body: '秋天的水果就是漂亮',
        hashtags: ['哇牛3d热弯ar膜', 'xksu手机壳'],
        author: '早点睡',
        stats: { likes: '111.9万', collects: '3.8万', comments: '8519', shares: '33.3万' },
        refStats: '抖音 · 赞 111.9万 / 藏 3.8万 / 评 8519 / 转 33.3万',
        comments: ['求壳链接'],
        images: ['001.jpg'],
        imageUrl: '001.jpg',
      };
    }
    return {
      ok: true,
      platform: 'xiaohongshu',
      url: 'https://www.xiaohongshu.com/explore/6aa7783c00000000110351e0',
      title: '苹果18勃艮第红搭透黑壳无敌了',
      body: '还是全包软壳！',
      hashtags: ['苹果18', '苹果18p', '苹果18pm', '全包按键手机壳'],
      author: '小红书博主',
      stats: { likes: '4043', collects: '2033', comments: '347', shares: '2421' },
      refStats: '小红书 · 赞 4043 / 藏 2033 / 评 347 / 转 2421',
      comments: ['厚不厚', '防摔吗'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
      imageUrl: '001.jpg',
    };
  });

  // 1) 无效链接拦截
  await assert.rejects(
    () => env.runner.importViralCaseByUrl({ rawInput: '这是一段没有链接的文字' }),
    /请粘贴有效的抖音或小红书/,
  );

  // 2) 未登录或登录超时返回 waiting_auth 提示登录
  mockMode = 'waiting_auth';
  const authRes = await env.runner.importViralCaseByUrl({
    rawInput: '5.82 复制打开抖音 https://v.douyin.com/XHQ8HH3atGY/',
  });
  assert.equal(authRes.ok, false);
  assert.equal(authRes.status, 'waiting_auth');
  assert.equal(authRes.platform, 'douyin');
  assert.ok(authRes.message.includes('未登录'));

  // 3) 抖音口令导入落库
  mockMode = 'dy_ok';
  const dyRes = await env.runner.importViralCaseByUrl({
    rawInput: '5.82 复制打开抖音，看看【早点睡的图文作品】https://v.douyin.com/XHQ8HH3atGY/',
  });
  assert.equal(dyRes.ok, true);
  assert.equal(dyRes.viralRef.platform, 'douyin');
  assert.equal(dyRes.viralRef.contentType, 'note');
  assert.equal(dyRes.viralRef.title, '秋天的水果就是漂亮 特别是我的iPhone18 promax');
  assert.equal(dyRes.viralRef.images.length, 1);

  // 4) 小红书口令导入落库 + 同 URL 二次导入去重更新不重复堆砌
  mockMode = 'xhs_ok';
  const xhsRes1 = await env.runner.importViralCaseByUrl({
    rawInput: '苹果18勃艮第红搭透黑壳无敌了 还是全包软壳！ https://xhslink.com/o/8iCLTJxPg 存下口令',
  });
  assert.equal(xhsRes1.ok, true);
  assert.equal(xhsRes1.viralRef.platform, 'xiaohongshu');
  assert.equal(xhsRes1.viralRef.body, '还是全包软壳！');
  assert.equal(xhsRes1.viralRef.images.length, 3);
  const countBeforeDup = env.store.read().viralRefs.length;

  const xhsRes2 = await env.runner.importViralCaseByUrl({
    rawInput: 'https://xhslink.com/o/8iCLTJxPg',
  });
  assert.equal(xhsRes2.duplicated, true);
  assert.equal(env.store.read().viralRefs.length, countBeforeDup, '相同案例 URL 重复导入须原地更新不重复入库');

  // 5) 实况图（Live Photo）保存与筛选 + 删除案例服务 + 案例详情分屏弹窗回归校验
  const liveCase = env.service.createViralRef({
    contentType: 'note',
    platform: 'xiaohongshu',
    title: '秋冬本命唇色！实况图测试',
    body: '实况图动态展示光泽感',
    images: ['001.jpg', '002.jpg'],
    liveMedia: [
      { image: '001.jpg', video: 'case_xhs_live_1.mp4', isLive: true },
      { image: '002.jpg', video: '', isLive: false },
    ],
    hasLivePhoto: true,
  });
  assert.equal(liveCase.hasLivePhoto, true, '实况图案例须保留 hasLivePhoto=true');
  assert.equal(liveCase.liveMedia.length, 2);
  assert.equal(liveCase.liveMedia[0].video, 'case_xhs_live_1.mp4');
  env.service.deleteViralRef(liveCase.id);
  assert.equal(env.store.read().viralRefs.some((v) => v.id === liveCase.id), false, 'deleteViralRef 须正确删除案例');

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(clientSrc.includes("{ key: 'cases', label: '案例' }"), '产品库二级导航须替换为「案例」');
  assert.equal(clientSrc.includes('data-assets-sub="scenes">场景 '), false, '产品库二级导航须移除旧「场景」');
  assert.ok(
    clientSrc.includes('id="eaCaseUrlInput"')
      && clientSrc.includes('id="eaImportCaseBtn"')
      && clientSrc.includes('/viral-refs/import-url')
      && clientSrc.includes('data-replicate-case=')
      && clientSrc.includes('viralReplicateHint')
      && clientSrc.includes('caseAuthAlert')
      && clientSrc.includes('ea-case-wall')
      && clientSrc.includes('ea-case-live-badge')
      && clientSrc.includes('data-case-media="live"')
      && clientSrc.includes('function renderCaseDetailModal()')
      && clientSrc.includes('id="eaCaseModalBackdrop" class="ea-backdrop"')
      && clientSrc.includes('id="eaToggleCaseRepInfo"')
      && clientSrc.includes('showRepInfo: false')
      && clientSrc.includes('data-case-media-mode="live"')
      && clientSrc.includes('data-case-media-mode="image"')
      && clientSrc.includes('videoUrl(curMedia.video)'),
    '前端须支持5列案例卡片墙、全部/图片/实况图筛选、LIVE实况视频播放、独立删除与分屏案例详情弹窗',
  );
  assert.ok(
    clientSrc.indexOf("t.closest('[data-del-case]')") < clientSrc.indexOf("t.closest('[data-preview-img]')"),
    '删除案例事件监听必须优先于图片预览，严禁点击删除按钮被预览遮罩拦截',
  );
});

test('0 积分本地 Apple 实况图生成闭环：图文生成(enableLivePhoto) + 已有图文转实况 + .pvt.zip 实况包与前端切换', async () => {
  const env = makeEnv(async () => ({ ok: false, reason: 'clean + enableLivePhoto 不应调用即梦' }));
  // 1) 图文生成开启 enableLivePhoto + clean 纯图模式 → 0 次调即梦、本地产出 Apple 实况 .mov + .pvt.zip
  const tLive = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      coverStyle: 'clean',
      enableLivePhoto: true,
      customTitle: '极简主义 冰川蓝实况实拍',
      customBody: '还是全包拍照键滴',
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  const done = await env.runner.executeTask(tLive.taskId);
  assert.equal(done.status, 'done');
  const savedNote = env.store.read().graphicNotes.find((n) => n.id === done.resultIds[0]);
  assert.equal(savedNote.hasLivePhoto, true, '开启 enableLivePhoto 后图文须标记 hasLivePhoto=true');
  assert.equal(savedNote.liveMedia.length, 3, '3 张配图须全部生成实况媒体记录');
  assert.ok(savedNote.liveMedia.every((m) => m.video.endsWith('.mov') && m.pvtZip.endsWith('.pvt.zip') && m.isLive), '每张实况须产出 .mov 视频与 .pvt.zip 实况包');
  assert.ok(fs.existsSync(path.join(env.store.uploadsDir, savedNote.liveMedia[0].video)), '实况 .mov 文件须真实落盘');
  assert.ok(fs.existsSync(path.join(env.store.uploadsDir, savedNote.liveMedia[0].pvtZip)), '实况 .pvt.zip 打包文件须真实落盘');

  // 2) 前端与 HTTP 接口校验
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const httpSrc = fs.readFileSync(new URL('../core/http-handler.mjs', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('data-wiz-live-toggle="1"')
      && !clientSrc.includes('id="eaConvertNoteLiveBtn"')
      && !clientSrc.includes('id="eaConvertNoteAiLiveBtn"')
      && clientSrc.includes('id="eaNoteImportPhotosBtn"')
      && !clientSrc.includes('esc(API_BASE')
      && clientSrc.includes('/import-photos')
      && clientSrc.includes('data-ne-live-mode="live"')
      && clientSrc.includes('data-ne-live-mode="image"'),
    '前端须移除图文详情误触的转实况/AI实况按钮，保留实况/图片切换与一键入相册（免解压导入 Mac 照片 App）',
  );
  assert.ok(
    httpSrc.includes('/live-photos') && httpSrc.includes('/live-zip'),
    'HTTP 接口须暴露 /notes/:id/live-photos 与 /notes/:id/live-zip',
  );
});

test('红鸦式每页可改结构化配图文案 + 可选 AI 直接画手账融合（首图自动锚定 P2~PN 背景与画风一致性）', async () => {
  const { buildScrapbookSlidePack } = await import('../core/drafting.mjs');
  const pack = buildScrapbookSlidePack({
    profile: { title: '勃艮第红全软壳适用苹果18ProMax', sellingPoints: ['高透不发黄', '全包拍照键'] },
    headline: '勃艮第红软壳',
    subline: '实拍一周真实感受',
    totalSlides: 4,
  });
  assert.equal(pack.length, 4);
  assert.ok(pack[0].slideSpec.includes('[封面]') && pack[0].slideSpec.includes('封面大字：勃艮第红软壳'), 'P1 须产出红鸦式结构化配图文案');
  assert.ok(pack[1].slideSpec.includes('[内容]') && pack[1].slideSpec.includes('文字形式：'), 'P2 须产出红鸦式内容页结构化配图文案');
  assert.ok(pack[3].slideSpec.includes('[总结]') && pack[3].slideSpec.includes('使用绑定图片作为画面内容'), '尾页须产出总结结构化配图文案');

  // AI 直接画手账模式（textRenderEngine='jimeng' + coverStyle='scrapbook'）：
  // P1 生成后自动锁定为 P2/P3 的 backgroundRefImagePath，并透传用户自定义的 customSlideSpecs
  const calls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    calls.push({
      scriptName,
      baseImagePath: cfg.baseImagePath,
      backgroundRefImagePath: cfg.backgroundRefImagePath || '',
      imagePrompt: cfg.imagePrompt || '',
      outputPath: cfg.outputPath,
    });
    fs.writeFileSync(cfg.outputPath, TINY_PNG);
    return {
      ok: true,
      mode: 'jimeng_protocol',
      modelName: 'Seedream 5.5',
      resolution: '1.5k',
      outputPath: cfg.outputPath,
      outputFilename: cfg.outputFilename,
    };
  });

  const customSpec0 = '[封面]\n封面大字：自定义酒红实拍\n文字形式：明黄色粗描边大字 + 右下角双勾选气泡';
  const customSpec1 = '[内容]\n图片小字：自定义侧边按键特写\n文字形式：手绘云朵气泡 + 弯箭头指向拍照键';
  const tAiSb = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      imageEditMode: 'copy_only',
      coverStyle: 'scrapbook',
      textRenderEngine: 'jimeng',
      customTitle: '勃艮第红软壳一周真实测评',
      customSlideSpecs: [customSpec0, customSpec1, ''],
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  const done = await env.runner.executeTask(tAiSb.taskId);
  assert.equal(done.status, 'done');
  assert.equal(calls.length, 3, 'AI手账模式下须为 3 张配图全部调用 AI 直接画手账融合');
  assert.ok(calls[0].imagePrompt.includes('「自定义酒红实拍」') && calls[0].imagePrompt.includes('【唯一允许出现在画面中的文字'), 'P1 提示词须将用户文案锁入唯一文字白名单，严禁画多余指令词');
  assert.ok(calls[1].imagePrompt.includes('「自定义侧边按键特写」') && !calls[1].imagePrompt.includes('镜头框开孔与无磁吸背板'), 'P2 提示词须透传用户文案且严禁暴露易被模型误画成文字的技术约束词');
  assert.equal(calls[0].backgroundRefImagePath, '', 'P1 无预设场景图时首次生成场景锚点');
  assert.equal(calls[1].backgroundRefImagePath, calls[0].outputPath, 'P2 须自动以 P1 成图作为背景与画风锚点参考图');
  assert.equal(calls[2].backgroundRefImagePath, calls[0].outputPath, 'P3 须自动以 P1 成图作为背景与画风锚点参考图');

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('id="eaWizSlideSpecInput"')
      && clientSrc.includes('data-wiz-render-engine="local"')
      && clientSrc.includes('data-wiz-render-engine="jimeng"')
      && clientSrc.includes('customSlideSpecs'),
    '前端须支持逐页查看/编辑配图文案，以及本地字/AI手账切换并透传 customSlideSpecs',
  );
});

test('红鸦式 AI 转 Live：复刻实况图文保留原文案 + 原实况作垫图(换产品/换背景) + 仅封面1次 + 4s/3:4/480p', async () => {
  const { buildAiLivePhotoPrompt } = await import('../core/drafting.mjs');

  // 1. 提示词验证：静态图自然微动锁手指 + 原实况视频编辑(换产品/换背景)带 {{VIDEO1}} / {{IMG1}}
  const pNatural = buildAiLivePhotoPrompt({ liveReplicateEditMode: 'natural', hasSourceVideo: false });
  const pProdSwap = buildAiLivePhotoPrompt({ liveReplicateEditMode: 'product_only', hasSourceVideo: true });
  const pBgSwap = buildAiLivePhotoPrompt({ liveReplicateEditMode: 'bg_only', hasSourceVideo: true });
  assert.ok(pNatural.includes('自然微动') && pNatural.includes('手指与握持姿势完全与首帧保持静止一致'), '自然微动须锁死手指防止穿帮');
  assert.ok(
    pProdSwap.includes('只换产品')
      && pProdSwap.includes('{{VIDEO1}}')
      && pProdSwap.includes('{{IMG1}}')
      && pProdSwap.includes('景别、焦距、光圈浅景深、自然光线、构图角度')
      && pProdSwap.includes('饰品（手链/戒指/手表）与美甲款式完全不变'),
    '实况换产品须以 {{VIDEO1}} 为基底、{{IMG1}} 为产品参考图，锁死镜头光学参数及原手/饰品/美甲不变',
  );
  assert.ok(pBgSwap.includes('原位背景与内饰材质渲染') && pBgSwap.includes('{{VIDEO1}}') && pBgSwap.includes('{{IMG1}}') && pBgSwap.includes('严禁照搬图片{{IMG1}}的构图') && pBgSwap.includes('严禁开头静止后突然启动'), '实况换背景须锁定原视频视角/焦距/光圈/连续速度，仅提取参考图材质风格做原位渲染');

  // 2. 构造真实本地 .mov 作为原实况案例视频与即梦编辑产物，验证 --package-video + 抽帧封面全链路
  const imgCalls = [];
  const videoCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-gen.mjs') {
      imgCalls.push(cfg);
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return { ok: true, mode: 'jimeng_protocol', modelName: 'Seedream 5.5', resolution: '1.5k', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    if (scriptName === 'jimeng-video-gen.mjs') {
      videoCalls.push(cfg);
      const tmpMov = path.join(env.store.uploadsDir, `seed_ai_live_${videoCalls.length}.mov`);
      const tmpZip = path.join(env.store.uploadsDir, `seed_ai_live_${videoCalls.length}.pvt.zip`);
      const seedRes = await env.runner.runLocalLivePhoto({
        baseImagePath: cfg.baseImagePath,
        outputVideoPath: tmpMov,
        outputPvtZipPath: tmpZip,
      });
      assert.equal(seedRes.ok, true, `seed local live photo failed: ${seedRes.reason || ''}`);
      fs.copyFileSync(tmpMov, cfg.outputPath);
      return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  // 写入带实况图的爆款案例 + 1 张场景图供换背景测试
  const caseVidName = 'case_live_src_1.mov';
  const caseVidPath = path.join(env.store.uploadsDir, caseVidName);
  const caseZipPath = path.join(env.store.uploadsDir, 'case_live_src_1.pvt.zip');
  const seedCaseLive = await env.runner.runLocalLivePhoto({
    baseImagePath: env.store.resolveMediaFile('001.jpg'),
    outputVideoPath: caseVidPath,
    outputPvtZipPath: caseZipPath,
  });
  assert.equal(seedCaseLive.ok, true, `seed case live photo failed: ${seedCaseLive.reason || ''}`);
  const viralCase = env.service.createViralRef({
    title: '秋天的水果就是漂亮 特别是我的iPhone18 promax',
    body: '原实况图文正文原封不动保留',
    hashtags: ['苹果18', '勃艮第酒红色', '极简手机壳'],
    platform: 'douyin',
    sourceUrl: 'https://v.douyin.com/live-case-test/',
    hasLivePhoto: true,
    images: ['001.jpg', '002.jpg', '003.jpg'],
    liveMedia: [
      { image: '001.jpg', video: caseVidName, isLive: true },
      { image: '002.jpg', video: caseVidName, isLive: true },
      { image: '003.jpg', video: caseVidName, isLive: true },
    ],
  });
  const sceneAdded = env.service.upsertSceneLibraryItem({ image: '002.jpg', source: 'real_shot', name: '阳光咖啡馆木桌', spaceType: '咖啡馆' });

  // 2a. 复刻实况图文(换产品) + 仅生成封面(cover_only)：
  //     - 原文案/标题/标签全部原样保留
  //     - 0 次静态生图，仅 1 次 AI 实况编辑（4s · 3:4 · 480p · Seedance 2.0 mini）
  //     - 以原实况视频作垫图(sourceVideoPath)，本品装机图作产品参考图(productRefImagePath)
  const tCoverSwapProd = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      viralRefId: viralCase.id,
      liveReplicateEditMode: 'product_only',
      selectedBaseImages: ['003.jpg', '001.jpg', '002.jpg'],
    },
  });
  const doneProd = await env.runner.executeTask(tCoverSwapProd.taskId);
  assert.equal(doneProd.status, 'done');
  assert.equal(imgCalls.length, 0, '复刻实况图文直接编辑原实况视频，不额外消耗 4 积分静态生图');
  assert.equal(videoCalls.length, 1, '仅生成封面模式只编辑第 1 张实况图，其余页原样保留不烧积分');
  assert.equal(videoCalls[0].durationSec, 4, '须锁定最低 4s');
  assert.equal(videoCalls[0].aspectRatio, '3:4', '须锁定 3:4 比例');
  assert.equal(videoCalls[0].resolution, '720p', '默认须使用 Seedance 2.0 Fast VIP 720p');
  assert.equal(videoCalls[0].enableUnlimited, true, 'VIP 模型默认须开启 0 积分畅用');
  assert.ok(Number(videoCalls[0].scriptTimeoutMs) >= 420000, 'AI 实况视频须配置 ≥7 分钟超时，严禁 120s 误杀');
  assert.equal(videoCalls[0].jimengVideoModel, 'dreamina_seedance_40_vision', 'AI 转 Live 须默认使用 Seedance 2.0 Fast VIP');
  assert.ok(String(videoCalls[0].sourceVideoPath || '').endsWith(caseVidName), '须以原实况视频作为编辑垫图');
  assert.ok(String(videoCalls[0].productRefImagePath || '').endsWith('003.jpg'), '换产品须传入选中的本品装机图/裸壳图作为产品参考图');
  assert.equal(videoCalls[0].backgroundRefImagePath, '', '换产品不应误传背景参考图');
  assert.ok(videoCalls[0].videoPrompt.includes('只换产品') && videoCalls[0].videoPrompt.includes('{{VIDEO1}}') && videoCalls[0].videoPrompt.includes('{{IMG1}}'));
  const noteProd = env.store.read().graphicNotes.find((n) => n.id === doneProd.resultIds[0]);
  assert.equal(noteProd.title, viralCase.title, '复刻实况图文须原样保留原标题');
  assert.equal(noteProd.body, viralCase.body, '复刻实况图文须原样保留原正文');
  assert.deepEqual(noteProd.hashtags, viralCase.hashtags, '复刻实况图文须原样保留原标签');
  assert.equal(noteProd.hasLivePhoto, true);
  assert.ok(noteProd.images[0].startsWith('gen_live_rep_'), '编辑后的实况封面静图须从新视频抽帧保持画面对齐');
  assert.ok(noteProd.liveMedia[0].video.startsWith('live_rep_') && noteProd.liveMedia[0].pvtZip);
  assert.equal(noteProd.liveMedia[1].video, caseVidName, '仅生成封面模式下第 2 张起须保留原实况图');

  // 2b. 复刻实况图文(换背景) + 仅生成封面(cover_only)：以原实况视频作垫图 + 选取的背景图作 backgroundRefImagePath
  videoCalls.length = 0;
  const tCoverSwapBg = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      viralRefId: viralCase.id,
      liveReplicateEditMode: 'bg_only',
      sceneImageId: sceneAdded.id,
      jimengVideoModel: 'dreamina_seedance_40_mini',
      jimengVideoResolution: '480p',
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  const doneBg = await env.runner.executeTask(tCoverSwapBg.taskId);
  assert.equal(doneBg.status, 'done');
  assert.equal(videoCalls.length, 1);
  assert.equal(videoCalls[0].jimengVideoModel, 'dreamina_seedance_40_mini', '弹窗修改模型后须透传到即梦脚本');
  assert.equal(videoCalls[0].resolution, '480p', '弹窗修改分辨率后须透传到即梦脚本');
  assert.equal(videoCalls[0].enableUnlimited, false, '非 VIP 模型不应强制 0 积分畅用');
  assert.ok(String(videoCalls[0].sourceVideoPath || '').endsWith(caseVidName), '换背景须以原实况视频作为编辑垫图');
  assert.equal(videoCalls[0].productRefImagePath, '', '换背景不应误传产品参考图');
  assert.ok(String(videoCalls[0].backgroundRefImagePath || '').endsWith('002.jpg'), '换背景须传入选取的场景背景图');
  assert.ok(videoCalls[0].videoPrompt.includes('原位背景与内饰材质渲染') && videoCalls[0].videoPrompt.includes('{{VIDEO1}}') && videoCalls[0].videoPrompt.includes('{{IMG1}}'));

  // 2c. 1 张实况案例复刻时，成品必须严格保持 1 张（绝不额外塞入不相关的本品配图）
  const singleSlideCase = env.service.createViralRef({
    title: '单张实况原图测试',
    body: '单张实况正文保留',
    hashtags: ['苹果18'],
    platform: 'douyin',
    sourceUrl: 'https://v.douyin.com/single-live-test/',
    hasLivePhoto: true,
    images: ['001.jpg'],
    liveMedia: [{ image: '001.jpg', video: caseVidName, isLive: true }],
  });
  videoCalls.length = 0;
  const tSingle = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      viralRefId: singleSlideCase.id,
      liveReplicateEditMode: 'bg_only',
      sceneImageId: sceneAdded.id,
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  const doneSingle = await env.runner.executeTask(tSingle.taskId);
  assert.equal(doneSingle.status, 'done');
  const noteSingle = env.store.read().graphicNotes.find((n) => n.id === doneSingle.resultIds[0]);
  assert.equal(noteSingle.images.length, 1, '原文 1 张实况图复刻后必须严格保持 1 张，绝不塞入不相关配图');
  assert.equal(noteSingle.liveMedia.length, 1);

  // 3. 脚本与前端防回归检查
  const vidScriptSrc = readScriptSource('jimeng-video-gen.mjs');
  assert.ok(
    vidScriptSrc.includes("o.key === 'frames'")
      && vidScriptSrc.includes('resolution_price_configs')
      && vidScriptSrc.includes('productRefImagePath')
      && vidScriptSrc.includes('dreamina_seedance_40_mini'),
    'jimeng-video-gen.mjs 须支持 productRefImagePath、options.frames(4s)、resolution(480p) 与 480p 计费',
  );
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('data-wiz-live-mode="ai"')
      && clientSrc.includes('data-wiz-live-edit="product_only"')
      && clientSrc.includes('data-wiz-live-edit="bg_only"')
      && clientSrc.includes('data-wiz-live-scope="cover_only"')
      && clientSrc.includes('useCasePreview')
      && clientSrc.includes('initRefs.preserveCaseCopy = true')
      && clientSrc.includes('换产品')
      && clientSrc.includes('换背景')
      && clientSrc.includes('id="eaWizLiveModelSelect"')
      && clientSrc.includes('id="eaWizLiveResSelect"')
      && clientSrc.includes('dreamina_seedance_40_vision')
      && !clientSrc.includes('置顶神评'),
    '前端复刻实况案例须展示案例图预览、隐藏商品卡/视频切换、保留原文案、全局无置顶神评',
  );
});

test('即梦长排队不报超时失败：VIDEO_QUEUED 转后台 resumeHistoryId 轮询直至完成，仅 VIDEO_GEN_FAILED 才判失败', async () => {
  const calls = [];
  let pollStep = 0;
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName !== 'jimeng-video-gen.mjs') throw new Error(`unexpected ${scriptName}`);
    calls.push({ resumeHistoryId: cfg.resumeHistoryId || '', pollTimeoutMs: cfg.pollTimeoutMs });
    pollStep += 1;
    if (pollStep === 1) {
      // 首次提交：即梦排队中，返回 VIDEO_QUEUED + historyId
      return {
        ok: false,
        code: 'VIDEO_QUEUED',
        historyId: 'hist_long_queue_001',
        reason: '即梦视频排队生成中，已转入后台定时轮询拉取',
      };
    }
    if (pollStep === 2) {
      // 第二次轮询：即梦已生成完成
      const tmpMov = path.join(env.store.uploadsDir, 'seed_queue_done.mov');
      const tmpZip = path.join(env.store.uploadsDir, 'seed_queue_done.pvt.zip');
      const seed = await env.runner.runLocalLivePhoto({
        baseImagePath: cfg.baseImagePath,
        outputVideoPath: tmpMov,
        outputPvtZipPath: tmpZip,
      });
      assert.equal(seed.ok, true);
      fs.copyFileSync(tmpMov, cfg.outputPath);
      return { ok: true, historyId: cfg.resumeHistoryId, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    // 第三次（另一条任务）：即梦明确返回生成失败/拦截
    return {
      ok: false,
      code: 'VIDEO_GEN_FAILED',
      historyId: 'hist_blocked_002',
      reason: '即梦视频生成失败或被拦截（status=30）',
    };
  });

  const caseVidName = 'case_queue_src.mov';
  const seedCase = await env.runner.runLocalLivePhoto({
    baseImagePath: env.store.resolveMediaFile('001.jpg'),
    outputVideoPath: path.join(env.store.uploadsDir, caseVidName),
    outputPvtZipPath: path.join(env.store.uploadsDir, 'case_queue_src.pvt.zip'),
  });
  assert.equal(seedCase.ok, true);
  const viralCase = env.service.createViralRef({
    title: '长排队实况复刻测试',
    body: '长排队正文保留',
    hashtags: ['苹果18'],
    platform: 'douyin',
    sourceUrl: 'https://v.douyin.com/queue-live-test/',
    hasLivePhoto: true,
    images: ['001.jpg'],
    liveMedia: [{ image: '001.jpg', video: caseVidName, isLive: true }],
  });

  // 1. 首次执行遇排队 -> 保持 running（绝不判 failed），落盘 pendingLiveVideo.historyId
  const tk = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      viralRefId: viralCase.id,
      liveReplicateEditMode: 'product_only',
      selectedBaseImages: ['002.jpg'],
    },
  });
  const afterQueue = await env.runner.executeTask(tk.taskId);
  assert.equal(afterQueue.status, 'running', '即梦排队超时绝不可判为 failed，须保持 running 转后台轮询');
  assert.equal(afterQueue.checkpoints?.pendingLiveVideo?.historyId, 'hist_long_queue_001');
  assert.equal(calls[0].resumeHistoryId, '', '首次提交不应携带 resumeHistoryId');

  // 2. 后台轮询拉取 -> 携带 resumeHistoryId 直接查询历史记录（不重复提交），完成后自动落库并置 done
  const afterDone = await env.runner.executeTask(tk.taskId);
  assert.equal(calls[1].resumeHistoryId, 'hist_long_queue_001', '后台轮询必须携带原 historyId 拉取，严禁重复提交');
  assert.equal(afterDone.status, 'done');
  assert.equal(afterDone.checkpoints?.pendingLiveVideo, null);
  const savedNote = env.store.read().graphicNotes.find((n) => n.id === afterDone.resultIds[0]);
  assert.ok(savedNote && savedNote.hasLivePhoto && savedNote.images.length === 1);

  // 3. 仅当即梦明确返回 VIDEO_GEN_FAILED 时才标记 failed
  const tkFail = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      imageMode: 'cover_only',
      viralRefId: viralCase.id,
      liveReplicateEditMode: 'product_only',
      selectedBaseImages: ['002.jpg'],
    },
  });
  const afterFail = await env.runner.executeTask(tkFail.taskId);
  assert.equal(afterFail.status, 'failed');
  assert.ok(String(afterFail.error || '').includes('即梦视频生成失败或被拦截'));

  // 清理测试中的后台 timer
  env.runner.cancelTask(tk.taskId);
});

test('统一复刻窗口全链路：实况/图片模式 + 自定义勾选单张 + 已生成图文复刻 + 加文案 + 左图右文右上角红色生成', async () => {
  const { buildAiLivePhotoPrompt } = await import('../core/drafting.mjs');
  const pAddTxt = buildAiLivePhotoPrompt({ liveReplicateEditMode: 'add_text', hasSourceVideo: true, overlayText: '酒红软壳真绝了' });
  assert.ok(pAddTxt.includes('酒红软壳真绝了') && pAddTxt.includes('{{VIDEO1}}'), '实况加文案提示词须携带叠加文案与原视频引用');
  const pBgOnly = buildAiLivePhotoPrompt({ liveReplicateEditMode: 'bg_only', hasSourceVideo: true });
  assert.ok(
    pBgOnly.includes('严禁重绘屏幕内容')
      && pBgOnly.includes('严禁把人物画成坐在桌子'),
    '实况换背景提示词须锁死非替换区(防屏幕时间数字重绘叠字)并约束人物坐姿与空间承托物理逻辑',
  );

  const imgCalls = [];
  const videoCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-gen.mjs') {
      imgCalls.push(cfg);
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return { ok: true, mode: 'jimeng_protocol', modelName: 'Seedream 5.5', resolution: '1.5k', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    if (scriptName === 'jimeng-video-gen.mjs') {
      videoCalls.push(cfg);
      const tmpMov = path.join(env.store.uploadsDir, `seed_rep_u_${videoCalls.length}.mov`);
      const tmpZip = path.join(env.store.uploadsDir, `seed_rep_u_${videoCalls.length}.pvt.zip`);
      const seed = await env.runner.runLocalLivePhoto({
        baseImagePath: cfg.baseImagePath,
        outputVideoPath: tmpMov,
        outputPvtZipPath: tmpZip,
      });
      assert.equal(seed.ok, true);
      fs.copyFileSync(tmpMov, cfg.outputPath);
      return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    throw new Error(`unexpected ${scriptName}`);
  });

  // 1. 先保存一条已生成的图文（用于验证「已生成的图文也支持复刻」）
  const savedSrc = env.service.saveGeneratedNote({
    note: {
      baseProfileId: 'bp1',
      noteType: 'organic',
      title: '已生成图文原标题',
      body: '已生成图文原正文保留测试',
      hashtags: ['苹果18', '勃艮第酒红色'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });

  // 2. 基于已生成图文复刻：图片模式 + 加文案 + 仅勾选第 2 张（index=1）-> 0 次调即梦、仅第 2 张贴字、第 1/3 张保持原图
  const tImgText = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      sourceNoteId: savedSrc.noteId,
      preserveCaseCopy: true,
      replicateOutputMode: 'image',
      liveReplicateEditMode: 'add_text',
      coverStyle: 'douyin_punch',
      customSlideCopies: ['', '第二张自定义加字', ''],
      replicateSlides: [
        { image: '001.jpg', video: '', isLive: false, selected: false },
        { image: '002.jpg', video: '', isLive: false, selected: true },
        { image: '003.jpg', video: '', isLive: false, selected: false },
      ],
    },
  });
  const doneImgText = await env.runner.executeTask(tImgText.taskId);
  assert.equal(doneImgText.status, 'done');
  assert.equal(imgCalls.length, 0, '图片模式+加文案走 0 积分本地像素贴字');
  assert.equal(videoCalls.length, 0);
  const noteRep = env.store.read().graphicNotes.find((n) => n.id === doneImgText.resultIds[0]);
  assert.equal(noteRep.title, '已生成图文原标题', '复刻已生成图文须原样保留原标题');
  assert.equal(noteRep.body, '已生成图文原正文保留测试', '复刻已生成图文须原样保留原正文');
  assert.equal(noteRep.images.length, 3);
  assert.equal(noteRep.images[0], '001.jpg', '未勾选的第 1 张须保持原图');
  assert.ok(noteRep.images[1].startsWith('gen_rep_img_'), '勾选的第 2 张须生成加字新图');
  assert.equal(noteRep.images[2], '003.jpg', '未勾选的第 3 张须保持原图');
  const repLogBlob = (doneImgText.logs || []).map((l) => l.msg || '').join('\n');
  assert.equal(repLogBlob.includes('卖点→人群锚点'), false, '复刻快车道不得执行无关的人群推理步骤');
  assert.equal(repLogBlob.includes('图文策划完成'), false, '复刻快车道不得执行无关的 AI 图文策划步骤');

  // 3. 前端统一「造 Live」唯一生产入口防回归检查（去除静态 AI 生图与加文案冗余）
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('data-replicate-note=')
      && clientSrc.includes('data-rep-out-mode="live">造 Live')
      && !clientSrc.includes('data-rep-out-mode="image"')
      && clientSrc.includes('data-rep-toggle-check=')
      && !clientSrc.includes('data-wiz-live-edit="add_text"')
      && clientSrc.includes('id="eaRepImportInput"')
      && clientSrc.includes('id="eaRepReplaceInput"')
      && clientSrc.includes('id="eaRepDeleteBtn"')
      && clientSrc.includes('id="eaWizLiveModelSelect"')
      && clientSrc.includes('id="eaWizLiveResSelect"')
      && clientSrc.includes('ea-rep-grid')
      && clientSrc.includes('ea-btn-red'),
    '前端唯一生产入口「造 Live」须仅保留实况生产（换产品/换背景/换手模）与文案润色，移除静态 AI 生图与加文案冗余控件',
  );

  // 4. 商品卡统一复刻 0ms 快车道（跳过人群推理与 AI 策划，仅对勾选第 1 张本地 0 积分贴字）
  const tCardFast = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'card',
      isReplicateModal: true,
      skipPlanning: true,
      liveReplicateEditMode: 'add_text',
      aspectRatio: '1:1',
      customTitle: '复刻商品卡极简标题',
      customSlideCopies: ['防摔高透软壳', ''],
      replicateSlides: [
        { image: '001.jpg', selected: true },
        { image: '002.jpg', selected: false },
      ],
    },
  });
  const doneCardFast = await env.runner.executeTask(tCardFast.taskId);
  assert.equal(doneCardFast.status, 'done');
  const cardLogBlob = (doneCardFast.logs || []).map((l) => l.msg || '').join('\n');
  assert.equal(cardLogBlob.includes('卖点→人群锚点'), false, '商品卡复刻快车道不得执行无关的人群推理');
  const savedQueueCard = env.store.read().queue.find((q) => q.id === doneCardFast.resultIds[1]);
  assert.ok(savedQueueCard, '复刻商品卡须成功推入发布台');
  assert.equal(savedQueueCard.title, '复刻商品卡极简标题');
  assert.ok(savedQueueCard.image.startsWith('gen_card_rep_'), '勾选第 1 张须本地加字生成');
  const savedCardProf = env.store.read().baseProfiles.find((c) => c.id === doneCardFast.resultIds[0]);
  const latestSet = savedCardProf && Array.isArray(savedCardProf.imageSets) ? savedCardProf.imageSets[savedCardProf.imageSets.length - 1] : null;
  assert.ok(latestSet && latestSet.mainImages[0].startsWith('gen_card_rep_') && latestSet.mainImages[1] === '002.jpg', '勾选第 1 张本地加字，未勾选第 2 张保持原图');
});

test('实况图文批量复刻部分失败容错：单张失败保留原视频继续执行，只要≥1张成功即推入发布台，全部失败才标 failed', async () => {
  let callIdx = 0;
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-video-gen.mjs') {
      callIdx += 1;
      // 模拟：第 1 次成功、第 2 次失败、第 3 次成功；第 4~5 次用于测试全失败场景
      if (callIdx === 2 || callIdx >= 4) {
        return {
          ok: false,
          code: 'VIDEO_GEN_FAILED',
          reason: '即梦视频生成失败或被拦截（status=30 fail_code=1001：Param）',
        };
      }
      const tmpMov = path.join(env.store.uploadsDir, `seed_partial_${callIdx}.mov`);
      const tmpZip = path.join(env.store.uploadsDir, `seed_partial_${callIdx}.pvt.zip`);
      const seed = await env.runner.runLocalLivePhoto({
        baseImagePath: cfg.baseImagePath,
        outputVideoPath: tmpMov,
        outputPvtZipPath: tmpZip,
      });
      assert.equal(seed.ok, true);
      fs.copyFileSync(tmpMov, cfg.outputPath);
      return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    throw new Error(`unexpected ${scriptName}`);
  });

  // 准备 3 张带原实况视频的案例素材
  env.store.ensureDirs();
  const origMov1 = path.join(env.store.uploadsDir, 'orig_case_1.mp4');
  const origMov2 = path.join(env.store.uploadsDir, 'orig_case_2.mp4');
  const origMov3 = path.join(env.store.uploadsDir, 'orig_case_3.mp4');
  fs.writeFileSync(origMov1, Buffer.from('fake-mp4-1'));
  fs.writeFileSync(origMov2, Buffer.from('fake-mp4-2'));
  fs.writeFileSync(origMov3, Buffer.from('fake-mp4-3'));

  // 1. 3 张实况复刻：第 1 张成功、第 2 张失败、第 3 张成功 -> 整批必须成功入发布台，第 2 张保留原视频
  const tPartial = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      isReplicateModal: true,
      skipPlanning: true,
      preserveCaseCopy: true,
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'product_only',
      selectedBaseImages: ['001.jpg'],
      customTitle: '部分成功实况复刻容错测试',
      customBody: '原正文保留',
      customHashtags: ['苹果18', '酒红色'],
      replicateSlides: [
        { image: '001.jpg', video: 'orig_case_1.mp4', isLive: true, selected: true },
        { image: '002.jpg', video: 'orig_case_2.mp4', isLive: true, selected: true },
        { image: '003.jpg', video: 'orig_case_3.mp4', isLive: true, selected: true },
      ],
    },
  });
  const donePartial = await env.runner.executeTask(tPartial.taskId);
  assert.equal(donePartial.status, 'done', '只要至少 1 张实况视频成功，整批任务就应成功落库');
  assert.equal(callIdx, 3, '单张失败不得中断后续张的执行');
  const savedNote = env.store.read().graphicNotes.find((n) => n.id === donePartial.resultIds[0]);
  const savedQueue = env.store.read().queue.find((q) => q.id === donePartial.resultIds[1]);
  assert.ok(savedNote && savedQueue, '部分成功的实况图文必须落库并推入发布台');
  assert.equal(savedNote.liveMedia.length, 3);
  assert.ok(savedNote.liveMedia[0].video.startsWith('live_rep_'), '第 1 张成功应使用新生成的实况视频');
  assert.equal(savedNote.liveMedia[1].video, 'orig_case_2.mp4', '第 2 张失败应保留原实况视频');
  assert.equal(savedNote.liveMedia[1].image, '002.jpg', '第 2 张失败应保留原图');
  assert.ok(savedNote.liveMedia[2].video.startsWith('live_rep_'), '第 3 张成功应使用新生成的实况视频');

  // 2. 勾选的 2 张全部失败（0 张成功）-> 应标记为 failed 且不推入发布台
  const qCountBefore = env.store.read().queue.length;
  const tAllFail = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      isReplicateModal: true,
      skipPlanning: true,
      preserveCaseCopy: true,
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'product_only',
      selectedBaseImages: ['001.jpg'],
      customTitle: '全部失败实况复刻测试',
      replicateSlides: [
        { image: '001.jpg', video: 'orig_case_1.mp4', isLive: true, selected: true },
        { image: '002.jpg', video: 'orig_case_2.mp4', isLive: true, selected: true },
      ],
    },
  });
  const doneAllFail = await env.runner.executeTask(tAllFail.taskId);
  assert.equal(doneAllFail.status, 'failed', '全部勾选张均失败（0张成功）时应标记 failed');
  assert.equal(env.store.read().queue.length, qCountBefore, '全部失败时不得推入发布台');
});

test('实况图单张重生成继承上轮生成配置：默认沿用上轮换背景/场景ID/模型/分辨率并原地替换 liveMedia 槽位', async () => {
  const videoCalls = [];
  let failOnceOnSlide1 = true;
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-video-gen.mjs') {
      videoCalls.push(cfg);
      // 第 1 轮第 2 张故意失败（保留原视频），用于验证随后单张重生成无缝衔接
      if (videoCalls.length === 2 && failOnceOnSlide1) {
        failOnceOnSlide1 = false;
        return { ok: false, code: 'VIDEO_GEN_FAILED', reason: '单张临时失败' };
      }
      const tmpMov = path.join(env.store.uploadsDir, `seed_inherit_${videoCalls.length}.mov`);
      const tmpZip = path.join(env.store.uploadsDir, `seed_inherit_${videoCalls.length}.pvt.zip`);
      const seed = await env.runner.runLocalLivePhoto({
        baseImagePath: cfg.baseImagePath,
        outputVideoPath: tmpMov,
        outputPvtZipPath: tmpZip,
      });
      assert.equal(seed.ok, true);
      fs.copyFileSync(tmpMov, cfg.outputPath);
      return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    throw new Error(`unexpected ${scriptName}`);
  });

  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'orig_inherit_1.mp4'), Buffer.from('fake-mp4-1'));
  fs.writeFileSync(path.join(env.store.uploadsDir, 'orig_inherit_2.mp4'), Buffer.from('fake-mp4-2'));
  const addedScene = {
    id: 'scl_test_inherit_car',
    image: '003.jpg',
    scene: '酒红豪车副驾内饰',
    source: 'real_shot',
    assetKind: 'scene',
  };
  env.store.mutate((st) => {
    st.sceneLibrary = Array.isArray(st.sceneLibrary) ? st.sceneLibrary : [];
    st.sceneLibrary.unshift(addedScene);
  });

  // 1. 首轮按「换背景 + 指定实拍场景 + Seedance 2.0 Fast VIP · 720p · 0积分」复刻 2 张，第 2 张失败保留原视频
  const tBatch = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      isReplicateModal: true,
      skipPlanning: true,
      preserveCaseCopy: true,
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'bg_only',
      sceneImageId: addedScene.id,
      jimengVideoModel: 'dreamina_seedance_40_vision',
      jimengVideoResolution: '720p',
      enableUnlimited: true,
      customTitle: '实况继承配置测试',
      customBody: '正文保留',
      customHashtags: ['苹果18', '酒红色'],
      replicateSlides: [
        { image: '001.jpg', video: 'orig_inherit_1.mp4', isLive: true, selected: true },
        { image: '002.jpg', video: 'orig_inherit_2.mp4', isLive: true, selected: true },
      ],
    },
  });
  const doneBatch = await env.runner.executeTask(tBatch.taskId);
  assert.equal(doneBatch.status, 'done');
  const noteId = doneBatch.resultIds[0];
  const noteAfterBatch = env.store.read().graphicNotes.find((n) => n.id === noteId);
  assert.ok(noteAfterBatch.lastGenConfig, '落库图文须持久化上轮 lastGenConfig');
  assert.equal(noteAfterBatch.lastGenConfig.liveReplicateEditMode, 'bg_only');
  assert.equal(noteAfterBatch.lastGenConfig.sceneImageId, addedScene.id);
  assert.equal(noteAfterBatch.lastGenConfig.jimengVideoModel, 'dreamina_seedance_40_vision');
  assert.equal(noteAfterBatch.lastGenConfig.jimengVideoResolution, '720p');
  assert.equal(noteAfterBatch.liveMedia[1].video, 'orig_inherit_2.mp4', '首轮失败的第 2 张应保留原视频');

  // 2. 对失败的第 2 张发起单张重生成（仅传 noteId + slotIndex，不手传背景/模型/模式 -> 须自动继承上轮配置！）
  const prevSlot0Vid = noteAfterBatch.liveMedia[0].video;
  const tRegen = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      mode: 'regenerate_note_slot',
      contentType: 'note',
      noteId,
      profileId: 'bp1',
      slotIndex: 1,
    },
  });
  const doneRegen = await env.runner.executeTask(tRegen.taskId);
  assert.equal(doneRegen.status, 'done');
  assert.equal(videoCalls.length, 3, '单张实况重生成必须走实况视频生成而非静态图片生图');
  const regenCall = videoCalls[2];
  assert.equal(regenCall.jimengVideoModel, 'dreamina_seedance_40_vision', '须继承上轮视频模型');
  assert.equal(regenCall.resolution, '720p', '须继承上轮分辨率');
  assert.equal(regenCall.enableUnlimited, true, '须继承上轮 0 积分畅用设置');
  assert.ok(String(regenCall.backgroundRefImagePath || '').endsWith('003.jpg'), '须自动继承上轮勾选的背景参考图');
  assert.ok(String(regenCall.sourceVideoPath || '').endsWith('orig_inherit_2.mp4'), '须以该槽位原实况视频为垫视频');

  const noteAfterRegen = env.store.read().graphicNotes.find((n) => n.id === noteId);
  assert.equal(noteAfterRegen.liveMedia[0].video, prevSlot0Vid, '未重生成的第 1 张实况视频应保持不变');
  assert.ok(noteAfterRegen.liveMedia[1].video.startsWith('live_rep_'), '第 2 张实况视频应已原地替换为新生成的实况');
  assert.ok(noteAfterRegen.liveMedia[1].pvtZip.endsWith('.pvt.zip'), '第 2 张应同步生成 .pvt.zip 实况包');
  assert.ok(noteAfterRegen.images[1].startsWith('gen_live_rep_'), '第 2 张封面图应同步更新');

  // 3. 前端单张实况重生成与复刻配置继承防回归
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('isLiveNoteRegenModal')
      && clientSrc.includes("(!initRefs.mode || initRefs.mode === 'regenerate_note_slot')")
      && clientSrc.includes('srcNoteObj.lastGenConfig')
      && clientSrc.includes('ui.neDraft.liveMedia = latestNote.liveMedia'),
    '前端须在 regenerate_note_slot 时进入统一复刻布局、继承 lastGenConfig 并在完成后原地刷新 liveMedia',
  );
});

test('实况/视频多任务 FIFO 自动排队：前序任务在即梦生成或排队时，新任务自动排队等待并在前序完成后自动提交', async () => {
  const videoCalls = [];
  let callNum = 0;
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-video-gen.mjs') {
      callNum += 1;
      videoCalls.push({ callNum, resumeHistoryId: cfg.resumeHistoryId || '', outputFilename: cfg.outputFilename });
      // 第 1 次（任务 A 首次提交）：返回 VIDEO_QUEUED，模拟即梦排队中
      if (callNum === 1) {
        return {
          ok: false,
          queued: true,
          code: 'VIDEO_QUEUED',
          historyId: 'hist_fifo_task_a',
          reason: '即梦排队中',
        };
      }
      // 第 2 次（任务 A 轮询完成）& 第 3 次（任务 B 自动出队提交）：生成成功
      const tmpMov = path.join(env.store.uploadsDir, `seed_fifo_${callNum}.mov`);
      const tmpZip = path.join(env.store.uploadsDir, `seed_fifo_${callNum}.pvt.zip`);
      const seed = await env.runner.runLocalLivePhoto({
        baseImagePath: cfg.baseImagePath,
        outputVideoPath: tmpMov,
        outputPvtZipPath: tmpZip,
      });
      assert.equal(seed.ok, true);
      fs.copyFileSync(tmpMov, cfg.outputPath);
      return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    throw new Error(`unexpected ${scriptName}`);
  });

  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'fifo_orig_1.mp4'), Buffer.from('fake-mp4-1'));

  const makeLiveTask = (title) => env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      isReplicateModal: true,
      skipPlanning: true,
      preserveCaseCopy: true,
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'product_only',
      selectedBaseImages: ['001.jpg'],
      customTitle: title,
      customBody: '正文保留',
      customHashtags: ['苹果18'],
      replicateSlides: [
        { image: '001.jpg', video: 'fifo_orig_1.mp4', isLive: true, selected: true },
      ],
    },
  });

  // 1. 启动任务 A -> 进入即梦排队（占用即梦视频槽位）
  const taskA = makeLiveTask('队列任务A');
  const resA1 = await env.runner.executeTask(taskA.taskId);
  assert.equal(resA1.status, 'running');
  assert.equal(resA1.checkpoints?.pendingLiveVideo?.historyId, 'hist_fifo_task_a');
  assert.equal(videoCalls.length, 1);

  // 2. 在任务 A 仍在排队时启动任务 B -> 必须自动排队等待，不得并发冲击即梦、不得报失败
  const taskB = makeLiveTask('队列任务B');
  const resB1 = await env.runner.executeTask(taskB.taskId);
  assert.equal(resB1.status, 'running', '任务 B 应保持 running 排队态而非 failed');
  assert.equal(resB1.checkpoints?.waitingInLiveQueue?.aheadTaskId, taskA.taskId, '任务 B 须记录前序排队任务 A');
  assert.equal(videoCalls.length, 1, '任务 B 排队期间严禁提前向即梦发起视频生成请求');

  // 3. 任务 A 轮询拉取完成 -> 自动唤醒任务 B 提交即梦并完成落库
  const resA2 = await env.runner.executeTask(taskA.taskId);
  assert.equal(resA2.status, 'done');
  // 等待异步唤醒的任务 B 完成
  const deadline = Date.now() + 5000;
  let finalB = env.service.getTask(taskB.taskId);
  while (Date.now() < deadline && finalB && finalB.status !== 'done' && finalB.status !== 'failed') {
    await new Promise((r) => setTimeout(r, 40));
    finalB = env.service.getTask(taskB.taskId);
  }
  assert.equal(finalB.status, 'done', '前序任务 A 完成后，排队中的任务 B 必须自动被唤醒并执行成功');
  assert.equal(finalB.checkpoints?.waitingInLiveQueue, null);
  assert.equal(videoCalls.length, 3, '总计 3 次调用：A提交 -> A轮询完成 -> B自动出队提交完成');
  assert.ok(env.store.read().graphicNotes.some((n) => n.title === '队列任务B' && n.hasLivePhoto));

  env.runner.cancelTask(taskA.taskId);
  env.runner.cancelTask(taskB.taskId);
});

test('即梦 ret=1312 限流自动退避重试 + 轮询阶段偶发异常保留 historyId 防误杀', async () => {
  let callCnt = 0;
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-video-gen.mjs') {
      callCnt += 1;
      // 第 1 次提交触发 ret=1312 通道繁忙
      if (callCnt === 1) {
        return {
          ok: false,
          code: 'VIDEO_RATE_LIMITED',
          retryable: true,
          reason: '即梦当前并发通道繁忙或触发频控（ret=1312），已自动延后 60s 重试',
        };
      }
      // 第 2 次退避重试提交成功进入排队
      if (callCnt === 2) {
        return {
          ok: false,
          queued: true,
          code: 'VIDEO_QUEUED',
          historyId: 'hist_resilient_999',
          reason: '即梦排队中',
        };
      }
      // 第 3 次轮询偶发 ret=1015 抛出异常 -> 严禁判失败、必须保留 historyId
      if (callCnt === 3) {
        assert.equal(cfg.resumeHistoryId, 'hist_resilient_999');
        throw new Error('即梦视频接口错误 ret=1015：login error');
      }
      // 第 4 次轮询成功拉取
      assert.equal(cfg.resumeHistoryId, 'hist_resilient_999');
      const tmpMov = path.join(env.store.uploadsDir, 'seed_resilient.mov');
      const tmpZip = path.join(env.store.uploadsDir, 'seed_resilient.pvt.zip');
      const seed = await env.runner.runLocalLivePhoto({
        baseImagePath: cfg.baseImagePath,
        outputVideoPath: tmpMov,
        outputPvtZipPath: tmpZip,
      });
      assert.equal(seed.ok, true);
      fs.copyFileSync(tmpMov, cfg.outputPath);
      return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    throw new Error(`unexpected ${scriptName}`);
  });

  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'resilient_orig.mp4'), Buffer.from('fake-mp4'));
  const saved = env.service.saveGeneratedNote({
    note: {
      baseProfileId: 'bp1',
      noteType: 'organic',
      title: '退避防误杀测试',
      body: '正文',
      hashtags: ['苹果18'],
      images: ['001.jpg'],
      liveMedia: [{ image: '001.jpg', video: 'resilient_orig.mp4', isLive: true }],
      hasLivePhoto: true,
    },
  });

  const tk = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      mode: 'regenerate_note_slot',
      contentType: 'note',
      noteId: saved.noteId,
      profileId: 'bp1',
      slotIndex: 0,
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'product_only',
      rateLimitRetryDelayMs: 60000,
    },
  });

  // 1. 首次提交遇 ret=1312 -> 不判 failed，记录 rateLimitRetry
  const r1 = await env.runner.executeTask(tk.taskId);
  assert.equal(r1.status, 'running', 'ret=1312 应退避重试而非直接失败');
  assert.equal(r1.checkpoints?.rateLimitRetry?.retryCount, 1);

  // 2. 退避重试提交 -> 返回 VIDEO_QUEUED
  const r2 = await env.runner.executeTask(tk.taskId);
  assert.equal(r2.status, 'running');
  assert.equal(r2.checkpoints?.pendingLiveVideo?.historyId, 'hist_resilient_999');

  // 3. 轮询偶发 ret=1015 抛错 -> 必须保留 historyId 继续 running，严禁误杀
  const r3 = await env.runner.executeTask(tk.taskId);
  assert.equal(r3.status, 'running', '轮询阶段瞬时 ret=1015 不得将任务判失败');
  assert.equal(r3.checkpoints?.pendingLiveVideo?.historyId, 'hist_resilient_999', 'historyId 必须完好保留');

  // 4. 下轮轮询拉取成功 -> 原地替换实况并置 done
  const r4 = await env.runner.executeTask(tk.taskId);
  assert.equal(r4.status, 'done');
  assert.equal(r4.checkpoints?.pendingLiveVideo, null);
  assert.equal(r4.checkpoints?.rateLimitRetry, null);
  const noteAfter = env.store.read().graphicNotes.find((n) => n.id === saved.noteId);
  assert.ok(noteAfter.liveMedia[0].video.startsWith('live_rep_'));

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const httpSrc = fs.readFileSync(new URL('../core/http-handler.mjs', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('eaToggleNoteQueueBtn')
      && clientSrc.includes('data-cancel-gen-task')
      && httpSrc.includes("route.startsWith('/tasks/') && route.endsWith('/cancel')"),
    '详情页须提供生成中任务队列入口（查看/取消）及后端取消接口',
  );

  env.runner.cancelTask(tk.taskId);
});

test('产品库「素材」全链路：聚合图片/视频/实况、编辑标签与关联产品、勾选批量导出到指定文件夹与复刻入口', async () => {
  const env = makeEnv(async () => ({ ok: true }));
  env.store.ensureDirs();

  // 造 1 条带实况视频的图文（含 .mov + .pvt.zip）
  const liveMov = 'med_live_test_1.mov';
  const liveZip = 'med_live_test_1.pvt.zip';
  fs.writeFileSync(path.join(env.store.uploadsDir, liveMov), Buffer.from('fake-live-mov'));
  fs.writeFileSync(path.join(env.store.uploadsDir, liveZip), Buffer.from('fake-live-zip'));
  env.service.saveGeneratedNote({
    note: {
      baseProfileId: 'bp1',
      noteType: 'organic',
      title: '素材聚合测试图文',
      body: '正文',
      hashtags: ['苹果18', '酒红色'],
      images: ['001.jpg', '002.jpg'],
      liveMedia: [
        { image: '001.jpg', video: liveMov, pvtZip: liveZip, isLive: true },
        { image: '002.jpg', video: '', pvtZip: '', isLive: false },
      ],
      hasLivePhoto: true,
    },
  });

  // 1. 聚合列表包含实况图与静态图
  const assets = env.service.listMediaAssets();
  const liveAsset = assets.find((a) => a.video === liveMov);
  const imgAsset = assets.find((a) => a.image === '002.jpg' && a.mediaType === 'image');
  assert.ok(liveAsset && liveAsset.mediaType === 'live', '应聚合出实况素材');
  assert.ok(imgAsset, '应聚合出静态图片素材');

  // 2. 编辑素材标签与关联产品
  const upd = env.service.updateMediaAssetMeta({
    id: liveAsset.id,
    title: '酒红车内实况封面',
    tags: ['实拍实况', '勃艮第酒红', '副驾场景'],
    baseProfileId: 'bp2',
  });
  assert.equal(upd.ok, true);
  const afterUpd = env.service.listMediaAssets().find((a) => a.id === liveAsset.id);
  assert.equal(afterUpd.title, '酒红车内实况封面');
  assert.deepEqual(afterUpd.tags, ['实拍实况', '勃艮第酒红', '副驾场景']);
  assert.equal(afterUpd.baseProfileId, 'bp2');

  // 3. 批量导出到指定文件夹
  const exportDir = path.join(env.store.uploadsDir, 'exported_batch_dir');
  const exp = env.service.exportMediaAssets({
    ids: [liveAsset.id, imgAsset.id],
    targetDir: exportDir,
  });
  assert.equal(exp.ok, true);
  assert.equal(exp.exportedItems, 2);
  assert.ok(fs.existsSync(path.join(exportDir, liveMov)), '应导出实况 .mov 视频');
  assert.ok(fs.existsSync(path.join(exportDir, liveZip)), '应导出实况 .pvt.zip 包');
  assert.ok(fs.existsSync(path.join(exportDir, '001.jpg')), '应导出实况封面图');
  assert.ok(fs.existsSync(path.join(exportDir, '002.jpg')), '应导出静态图');

  // 4. 批量/单条删除素材
  const delRes = env.service.deleteMediaAssets({ ids: [imgAsset.id] });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.deletedCount, 1);
  assert.equal(env.service.listMediaAssets().some((a) => a.id === imgAsset.id), false, '已删除素材不应再出现在素材列表中');

  // 5. 前端「素材」在「档案」左边 + 图墙/详情/批量导出/批量删除/默认隐藏勾选/复刻防回归
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const idxCases = clientSrc.indexOf("{ key: 'cases', label: '案例' }");
  const idxMedia = clientSrc.indexOf("{ key: 'media', label: '素材' }");
  const idxProducts = clientSrc.indexOf("{ key: 'products', label: '产品' }");
  assert.ok(idxMedia > 0 && idxCases > idxMedia && idxProducts > idxCases, '知识库二级页签默认按 Live-First RSI 顺序：素材 | 案例 | 产品');
  const httpSrc = fs.readFileSync(new URL('../core/http-handler.mjs', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('renderMediaDetailModal')
      && clientSrc.includes('id="eaMediaImportBtn"')
      && clientSrc.includes('id="eaMediaImportInput"')
      && clientSrc.includes('id="eaMediaBatchDelBtn"')
      && clientSrc.includes('data-del-media=')
      && clientSrc.includes('id="eaMediaExportBtn"')
      && clientSrc.includes('id="eaMediaProfileSelect"')
      && clientSrc.includes('id="eaMediaAddTagBtn"')
      && clientSrc.includes('data-replicate-media=')
      && clientSrc.includes('[8, 16, 32, 128]')
      && clientSrc.includes('data-wall-page=')
      && clientSrc.includes('data-wall-page-size=')
      && clientSrc.includes('.ea-case-card:hover .ea-media-chk,.ea-media-chk.checked{opacity:1}')
      && clientSrc.includes('id="eaNeAddImgInput" type="file" accept="image/*,video/*,.heic,.heif,.zip,.pvt.zip"')
      && clientSrc.includes('id="eaNoteImportPhotosBtn"')
      && clientSrc.includes('id="eaMediaImportPhotosBtn"')
      && clientSrc.includes('data-photos-single-media=')
      && httpSrc.includes("route === '/media-assets/import'")
      && httpSrc.includes("route === '/media-assets/import-photos'")
      && httpSrc.includes("route.endsWith('/import-photos')")
      && httpSrc.includes("'-a', 'Photos'")
      && httpSrc.includes("route === '/media-assets/delete'")
      && httpSrc.includes('/usr/bin/qlmanage'),
    '素材页与图文详情须完整支持导入图片/视频/实况图(含macOS qlmanage抽帧)、勾选批量导出与删除、悬停/选中显勾选、去Live/视频角标与8/16/32/128分页',
  );
});

test('复刻窗口「换手模」模式与统一虚线导入卡片：只替换手部 + 手模参考图导入删除 + lastGenConfig 持久继承', async () => {
  const { buildAiLivePhotoPrompt } = await import('../core/drafting.mjs');
  const pHand = buildAiLivePhotoPrompt({ liveReplicateEditMode: 'hand_only', hasSourceVideo: true });
  assert.ok(
    pHand.includes('只换手模') && pHand.includes('{{VIDEO1}}') && pHand.includes('{{IMG1}}') && pHand.includes('严禁重绘屏幕内容'),
    '换手模提示词须锁死背景/产品/屏幕内容，仅按手模参考图替换手部',
  );

  const videoCalls = [];
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-video-gen.mjs') {
      videoCalls.push(cfg);
      const tmpMov = path.join(env.store.uploadsDir, 'seed_hand_swap.mov');
      const tmpZip = path.join(env.store.uploadsDir, 'seed_hand_swap.pvt.zip');
      const seed = await env.runner.runLocalLivePhoto({
        baseImagePath: cfg.baseImagePath,
        outputVideoPath: tmpMov,
        outputPvtZipPath: tmpZip,
      });
      assert.equal(seed.ok, true);
      fs.copyFileSync(tmpMov, cfg.outputPath);
      return { ok: true, outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    throw new Error(`unexpected ${scriptName}`);
  });

  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'hand_case_1.mp4'), Buffer.from('fake-mp4'));
  const addedHands = env.service.upsertSceneLibraryItem({
    image: '002.jpg',
    name: '精致裸粉美甲手模',
    assetKind: 'hand',
    source: 'real_shot',
  });
  const handItem = addedHands && addedHands.item ? addedHands.item : addedHands;
  assert.equal(handItem.assetKind, 'hand', '手模参考图须以 assetKind=hand 独立持久化');

  const tk = env.service.dispatchTask({
    command: 'generate_image',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      isReplicateModal: true,
      skipPlanning: true,
      preserveCaseCopy: true,
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'hand_only',
      handImageId: handItem.id,
      customTitle: '换手模实况测试',
      customBody: '正文',
      customHashtags: ['苹果18'],
      replicateSlides: [
        { image: '001.jpg', video: 'hand_case_1.mp4', isLive: true, selected: true },
      ],
    },
  });
  const done = await env.runner.executeTask(tk.taskId);
  assert.equal(done.status, 'done');
  assert.equal(videoCalls.length, 1);
  assert.ok(String(videoCalls[0].handRefImagePath || '').endsWith('002.jpg'), '换手模模式须透传手模参考图路径');
  assert.equal(videoCalls[0].backgroundRefImagePath, '', '换手模模式不得误传背景参考图');
  assert.equal(videoCalls[0].productRefImagePath, '', '换手模模式不得误传产品参考图');
  const savedNote = env.store.read().graphicNotes.find((n) => n.id === done.resultIds[0]);
  assert.equal(savedNote.lastGenConfig.liveReplicateEditMode, 'hand_only');
  assert.equal(savedNote.lastGenConfig.handImageId, handItem.id);

  // 前端顺序与样式检查：换手模在换背景右侧 + 虚线导入卡片 + 手模删除按钮
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const idxBg = clientSrc.indexOf('data-wiz-live-edit="bg_only">换背景');
  const idxHand = clientSrc.indexOf('data-wiz-live-edit="hand_only">换手模');
  assert.ok(idxBg > 0 && idxHand > idxBg, '「换手模」按钮必须位于「换背景」右侧');
  assert.ok(
    clientSrc.includes('id="eaModalUploadSceneBtn" class="ea-rep-ref-tile import-tile"')
      && clientSrc.includes('id="eaModalUploadHandBtn" class="ea-rep-ref-tile import-tile"')
      && clientSrc.includes('data-del-hand-ref='),
    '换背景与换手模均须使用尾部虚线导入卡片，且手模支持删除',
  );
});

test('图文详情手机端小红书与抖音发布码：离线 SVG 二维码 + 小红书零SDK全自动填图文与蓝字话题 + 局域网配图托管', async () => {
  const { encodeQrMatrix, renderQrSvg } = await import('../core/qr-svg.mjs');
  const {
    buildXhsIosTopicContent,
    buildXhsIosPublishRoute,
    renderMobilePublishPage,
    buildNotePublishQrPayload,
  } = await import('../core/mobile-publish.mjs');

  // 1. 离线纯 JS SVG 二维码生成 + 格式信息位 ISO 18004 坐标防回归（Level L Mask 0 = 0x77c4 = 111011111000100）
  const qrMat = encodeQrMatrix('http://192.168.3.10:18932/p/note_demo?platform=xhs');
  const fb = 0x77c4;
  for (let i = 0; i <= 5; i += 1) assert.equal(qrMat.modules[i][8], (fb >> i) & 1, `col8 row${i} 格式位`);
  assert.equal(qrMat.modules[7][8], (fb >> 6) & 1);
  assert.equal(qrMat.modules[8][8], (fb >> 7) & 1);
  assert.equal(qrMat.modules[8][7], (fb >> 8) & 1);
  for (let i = 9; i < 15; i += 1) assert.equal(qrMat.modules[8][14 - i], (fb >> i) & 1, `row8 col${14 - i} 格式位`);
  for (let i = 0; i < 8; i += 1) assert.equal(qrMat.modules[8][qrMat.size - 1 - i], (fb >> i) & 1);
  for (let i = 8; i < 15; i += 1) assert.equal(qrMat.modules[qrMat.size - 15 + i][8], (fb >> i) & 1);

  const svg = renderQrSvg('http://192.168.3.10:18932/p/note_demo?platform=xhs');
  assert.ok(svg.startsWith('<svg ') && svg.includes('<path d="M') && svg.endsWith('</svg>'), '应离线输出完整 SVG 二维码');

  // 2. 小红书 iOS 蓝字话题转换与零 SDK 全自动填图填文案路由（红鸦同款协议）
  assert.equal(
    buildXhsIosTopicContent('超好看 #苹果18 #勃艮第酒红色'),
    '超好看 #苹果18[话题]# #勃艮第酒红色[话题]#',
    '小红书 iOS 话题须转换为 #话题[话题]# 以自动识别蓝字标签',
  );
  const xhsRoute = buildXhsIosPublishRoute({
    title: '勃艮第酒红软壳实拍',
    content: '高透不泛白\n\n#苹果18 #勃艮第酒红色',
    images: ['http://192.168.3.10:18932/m/001.jpg'],
  });
  assert.ok(xhsRoute.universalUrl.startsWith('https://oia.xiaohongshu.com/oia?deeplink='), '须通过 oia.xiaohongshu.com/oia Universal Link 唤起');
  assert.ok(xhsRoute.schema.startsWith('xhsdiscover://post_new_note?attach='), '内部 deeplink 须走 xhsdiscover://post_new_note?attach=...');

  // 3. 移动端 H5 中转页包含完整配图预览、小红书全自动填充逻辑与抖音唤起
  const sampleNote = {
    id: 'note_qr_test_1',
    title: '勃艮第酒红软壳实拍',
    body: '高透不泛白，全包按键很轻薄',
    hashtags: ['苹果18', '勃艮第酒红色'],
    images: ['001.jpg'],
    liveMedia: [{ image: '001.jpg', video: 'live_1.mov', isLive: true }],
  };
  const xhsHtml = renderMobilePublishPage(sampleNote, 'xhs', { baseOrigin: 'http://192.168.3.10:18932' });
  assert.ok(xhsHtml.includes('https://oia.xiaohongshu.com/oia?deeplink='), '小红书发布页须内置 oia.xiaohongshu.com 全自动填充唤起');
  assert.ok(xhsHtml.includes('xhsdiscover://post_new_note?attach='), '小红书发布页须内置 post_new_note attach JSON 协议');
  assert.ok(xhsHtml.includes('http://192.168.3.10:18932/m/001.jpg'), '小红书发布页须通过局域网 /m/ 托管配图供 App 自动拉取');
  assert.ok(xhsHtml.includes('勃艮第酒红软壳实拍') && xhsHtml.includes('#苹果18 #勃艮第酒红色'), '小红书发布页须携带完整标题、正文与话题');

  const dyHtml = renderMobilePublishPage(sampleNote, 'douyin', { baseOrigin: 'http://192.168.3.10:18932' });
  assert.ok(dyHtml.includes('snssdk1128://video/select'), '抖音发布页须使用 iPhone 实测可用的发布入口 Scheme');
  assert.ok(dyHtml.includes('高透不泛白，全包按键很轻薄'), '抖音发布页须携带完整正文');

  // 4. 局域网中转服务（含 /m/:filename 配图直出）+ 双平台发布码载荷
  const env = makeEnv(async () => ({ ok: true }));
  const qrPayload = await buildNotePublishQrPayload(env.store, sampleNote);
  assert.ok(qrPayload.port > 0 && qrPayload.xhs.url.includes('platform=xhs') && qrPayload.douyin.url.includes('platform=douyin'));
  assert.ok(qrPayload.xhs.qrSvg.startsWith('<svg ') && qrPayload.douyin.qrSvg.startsWith('<svg '));
  const mediaRes = await fetch(`http://127.0.0.1:${qrPayload.port}/m/001.jpg`);
  assert.equal(mediaRes.status, 200, '局域网 /m/:filename 接口须正常返回配图二进制供小红书 App 拉取');

  // 5. 前端入口与后端路由防回归
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const httpSrc = fs.readFileSync(new URL('../core/http-handler.mjs', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('id="eaNotePublishQrBtn"')
      && clientSrc.includes('renderNoteQrModal')
      && httpSrc.includes("route.endsWith('/publish-qr')"),
    '图文详情须提供「发布码」按钮与双平台扫码弹窗',
  );
});

test('复刻窗口「文案」模式（模型+思考档位）与复刻/图文详情单字段 AI 润色小按钮：KOL挂车推荐 vs KOC非挂车分享', async () => {
  const { listDshLlmModels, polishNoteCopy } = await import('../core/drafting.mjs');

  // 1. 构造 Mock DSH LLM，验证模型发现、思考档位透传与 KOL/KOC 提示词规则
  const capturedCalls = [];
  const mockDshCtx = {
    get(key) {
      if (key === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
      }
      if (key === 'llm') {
        return {
          listProviders: () => [
            { id: 'deepseek', label: 'DeepSeek 账号' },
            { id: 'workbuddy', label: 'WorkBuddy 国内版' },
          ],
          listModels: async (providerId) => {
            if (providerId === 'deepseek') {
              return [
                { id: 'deepseek-chat', name: 'DeepSeek-V4.1-Flash' },
                { id: 'deepseek-reasoner', name: 'DeepSeek-V4-Pro', reasoning: { supports: true, efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } },
              ];
            }
            if (providerId === 'workbuddy') {
              return [
                { id: 'hy4flash-free', name: 'Hy4 flash' },
                { id: 'glm-5.4', name: 'GLM-5.4' },
              ];
            }
            return [];
          },
          prepareCall: async (reqCfg, _signal, adjustControls) => {
            const ctrl = adjustControls({}, {
              maxTokens: 16384,
              reasoning: { supports: true, efforts: [{ id: 'none' }, { id: 'low' }, { id: 'medium' }, { id: 'high' }] },
            });
            capturedCalls.push({ reqCfg, ctrl });
            return {
              config: { ...reqCfg, ...ctrl },
              stream: async function* (args) {
                capturedCalls[capturedCalls.length - 1].system = args.system;
                capturedCalls[capturedCalls.length - 1].user = args.messages?.[0]?.content?.[0]?.text || '';
                const isCart = String(args.system || '').includes('KOL 好物推荐');
                const payload = isCart
                  ? { title: '酒红透黑壳实测！这手感直接冲左下角', body: '上手不发黄不粘指纹，全包按键超清脆，左下角直接拍同款～', hashtags: ['苹果18', '勃艮第酒红色', '透明手机壳'] }
                  : { title: '自用一周实拍｜酒红透黑壳真的百看不腻', body: '平时随手拿在手里太显高级了，高透背板完全不泛白，你们喜欢透黑还是纯透？', hashtags: ['苹果18', '酒红色手机壳', '好物分享'] };
                yield { type: 'text-delta', text: JSON.stringify(payload) };
              },
            };
          },
        };
      }
      return null;
    },
  };

  const meta = await listDshLlmModels(mockDshCtx);
  assert.ok(meta.models.some((m) => m.model === 'deepseek-reasoner'), '应列出宿主可用 LLM 模型');
  assert.ok(meta.thinkingLevels.some((t) => t.id === 'high') && meta.thinkingLevels.some((t) => t.id === 'none'), '应提供完整思考档位');

  // 2. 挂车图文（cart）→ KOL 好物推荐 + 显式模型与高思考档位透传
  const cartOut = await polishNoteCopy({
    dshCtx: mockDshCtx,
    field: 'all',
    title: '勃艮第酒红壳不错',
    body: '质感很好，透黑背板',
    hashtags: ['苹果18'],
    noteType: 'cart',
    modelKey: 'deepseek::deepseek-reasoner',
    thinkingLevel: 'high',
  });
  assert.equal(cartOut.ok, true);
  assert.equal(cartOut.styleLabel, 'KOL 好物推荐');
  assert.equal(capturedCalls[0].reqCfg.model, 'deepseek-reasoner', '应透传所选生成模型');
  assert.equal(capturedCalls[0].ctrl.reasoningEffort, 'high', '应透传所选思考档位');
  assert.ok(capturedCalls[0].system.includes('选题和中心思想完全不变') && capturedCalls[0].system.includes('KOL 好物推荐'));

  // 3. 非挂车图文（organic）→ KOC 好物分享 + 单字段仅修改正文（标题与标签保持原样）
  const organicBodyOut = await polishNoteCopy({
    dshCtx: mockDshCtx,
    field: 'body',
    title: '保留原标题不动',
    body: '原正文内容',
    hashtags: ['原标签'],
    noteType: 'organic',
    thinkingLevel: 'none',
  });
  assert.equal(organicBodyOut.ok, true);
  assert.equal(organicBodyOut.styleLabel, 'KOC 好物分享');
  assert.equal(organicBodyOut.title, '保留原标题不动', '单字段润色正文时严禁改动原标题');
  assert.deepEqual(organicBodyOut.hashtags, ['原标签'], '单字段润色正文时严禁改动原话题');
  assert.equal(capturedCalls[1].ctrl.reasoningEffort, 'none', '关闭思考档位应透传 none');
  assert.ok(capturedCalls[1].system.includes('KOC 视角好物分享'));

  // 4. 前端 UI 回归防线：复刻窗口「实况|图片|文案」+ 模型/思考档位 + 复刻与图文详情 6 处单字段 AI 图标按钮
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const httpSrc = fs.readFileSync(new URL('../core/http-handler.mjs', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('data-rep-out-mode="copy">文案')
      && clientSrc.includes('id="eaWizCopyModelSelect"')
      && clientSrc.includes('id="eaWizCopyThinkingSelect"')
      && clientSrc.includes('data-ai-polish-scope="wizard" data-ai-polish-field="title"')
      && clientSrc.includes('data-ai-polish-scope="wizard" data-ai-polish-field="body"')
      && clientSrc.includes('data-ai-polish-scope="wizard" data-ai-polish-field="hashtags"')
      && clientSrc.includes('data-ai-polish-scope="note" data-ai-polish-field="title"')
      && clientSrc.includes('data-ai-polish-scope="note" data-ai-polish-field="body"')
      && clientSrc.includes('data-ai-polish-scope="note" data-ai-polish-field="hashtags"')
      && httpSrc.includes("route === '/llm/models'")
      && httpSrc.includes("route === '/notes/polish-copy'"),
    '复刻窗口文案模式、模型/思考档位选择与双端单字段 AI 润色小按钮须完整接入',
  );
});

test('换产品多角度参考图防失真（实况+图片多图透传 + 全套图主图池 + 顶部实况|图片|文案切换栏）', async () => {
  const { buildAiLivePhotoPrompt } = await import('../core/drafting.mjs');

  // 1. 多角度换产品提示词自动生成 {{IMG1}}、{{IMG2}}、{{IMG3}} 并锁死禁止臆造未展示角度
  const multiPrompt = buildAiLivePhotoPrompt({
    liveReplicateEditMode: 'product_only',
    hasSourceVideo: true,
    isMagSafe: false,
    productRefCount: 3,
  });
  assert.ok(multiPrompt.includes('{{IMG1}}、{{IMG2}}、{{IMG3}}'), '多角度换产品提示词须引用全部所选参考图占位符');
  assert.ok(multiPrompt.includes('严禁对任何角度凭空臆造'), '多角度换产品提示词须明确禁止臆造未展示角度细节');

  // 2. 复刻实况图文「换产品」多选 3 张不同角度主图时，透传 productRefImagePaths 给 jimeng-video-gen.mjs
  const videoCalls = [];
  const imgCalls = [];
  const fakeMp4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x22)]);
  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'jimeng-video-gen.mjs') {
      videoCalls.push(cfg);
      const tmpMov = path.join(env.store.uploadsDir, 'seed_multi_prod.mov');
      const tmpZip = path.join(env.store.uploadsDir, 'seed_multi_prod.pvt.zip');
      const seed = await env.runner.runLocalLivePhoto({
        baseImagePath: cfg.baseImagePath,
        outputVideoPath: tmpMov,
        outputPvtZipPath: tmpZip,
      });
      assert.equal(seed.ok, true);
      fs.copyFileSync(tmpMov, cfg.outputPath);
      return { ok: true, mode: 'jimeng_video_protocol', modelName: 'Seedance 2.0 Fast VIP', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    if (scriptName === 'jimeng-gen.mjs') {
      imgCalls.push(cfg);
      fs.writeFileSync(cfg.outputPath, TINY_PNG);
      return { ok: true, mode: 'jimeng_protocol', modelName: 'Seedream 5.5', resolution: '1.5k', outputPath: cfg.outputPath, outputFilename: cfg.outputFilename };
    }
    return { ok: true };
  });

  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'case_multi_1.mp4'), fakeMp4);
  const tkLive = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '多角度换产品复刻实况',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      isReplicateModal: true,
      skipPlanning: true,
      preserveCaseCopy: true,
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'product_only',
      customTitle: '多角度换产品实况测试',
      customBody: '实测正文',
      customHashtags: ['苹果18'],
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
      replicateSlides: [{ image: '001.jpg', video: 'case_multi_1.mp4', isLive: true, selected: true }],
    },
  });
  const doneLive = await env.runner.executeTask(tkLive.taskId);
  assert.equal(doneLive.status, 'done');
  assert.equal(videoCalls.length, 1);
  assert.equal(videoCalls[0].productRefImagePaths.length, 3, '实况换产品须透传全部 3 张多角度产品参考图');
  assert.ok(videoCalls[0].videoPrompt.includes('{{IMG1}}、{{IMG2}}、{{IMG3}}'));

  // 3. 复刻静态图片「换产品」多选 3 张不同角度主图时，透传 backgroundRefImagePath + extraRefImagePaths 给 jimeng-gen.mjs
  const tkImg = env.service.dispatchTask({
    command: 'generate_image',
    prompt: '多角度换产品复刻静态图',
    contextRefs: {
      profileId: 'bp1',
      contentType: 'note',
      noteType: 'organic',
      isReplicateModal: true,
      skipPlanning: true,
      preserveCaseCopy: true,
      replicateOutputMode: 'image',
      liveReplicateEditMode: 'product_only',
      customTitle: '多角度换产品图片测试',
      customBody: '实测正文',
      customHashtags: ['苹果18'],
      selectedBaseImages: ['001.jpg', '002.jpg', '003.jpg'],
      replicateSlides: [{ image: '001.jpg', video: '', selected: true }],
    },
  });
  const doneImg = await env.runner.executeTask(tkImg.taskId);
  assert.equal(doneImg.status, 'done');
  assert.equal(imgCalls.length, 1);
  assert.ok(String(imgCalls[0].backgroundRefImagePath || '').endsWith('001.jpg'));
  assert.equal(imgCalls[0].extraRefImagePaths.length, 2, '静态图换产品须透传其余 2 张多角度产品参考图');
  assert.ok(imgCalls[0].imagePrompt.includes('{{IMG2}}、{{IMG3}}、{{IMG4}}'));

  // 4. 前端防回归：全套图聚合 + 多选序号徽章 + 顶部「挂车|非挂车」右侧紧邻「造 Live|文案」
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const idxOrganic = clientSrc.indexOf('data-modal-note-type="organic">非挂车');
  const idxRepLive = clientSrc.indexOf('data-rep-out-mode="live">造 Live');
  assert.ok(idxOrganic > 0 && idxRepLive > idxOrganic && (idxRepLive - idxOrganic) < 500, '「造 Live|文案」切换栏须位于顶部左上角「挂车|非挂车」右侧');
  assert.ok(clientSrc.includes('ea-rep-prod-idx') && clientSrc.includes('含全部套图主图'), '换产品须支持多选序号徽章并聚合全部套图主图');
});

test('标题 20 字硬限实时计数 + 输入框内置 AI 圆形按钮 + 右上角「配置」全局文案/生图/生视频默认参数', async () => {
  const { polishNoteCopy } = await import('../core/drafting.mjs');

  // 1. 后端润色标题严格不超过 20 字
  const longTitleRes = await polishNoteCopy({
    dshCtx: null,
    field: 'title',
    title: '这是一个故意写得非常非常非常长的测试图文标题超过二十个字限制',
    noteType: 'cart',
  });
  assert.equal(longTitleRes.ok, true);
  assert.ok(longTitleRes.title.length <= 20, `AI 润色标题须严格 ≤ 20 字，实际 ${longTitleRes.title.length} 字`);

  // 2. 全局 modelConfig 持久化（通过 updateQuota）+ getFullState 返回 + runner.polishNoteCopy 默认继承
  const env = makeEnv(async () => ({ ok: true }));
  const saved = env.service.updateQuota({
    dailyCardLimit: 5,
    modelConfig: {
      copyModelKey: 'workbuddy::glm-5.4',
      copyThinkingLevel: 'medium',
      imageModel: 'seedream_4_5',
      imageResolution: '2k',
      imageAspectRatio: '3:4',
      videoModel: 'dreamina_seedance_40_pro_vision',
      videoResolution: '480p',
    },
  });
  assert.equal(saved.modelConfig.copyModelKey, 'workbuddy::glm-5.4');
  assert.equal(saved.modelConfig.copyThinkingLevel, 'medium');
  assert.equal(saved.modelConfig.imageModel, 'seedream_4_5');
  assert.equal(saved.modelConfig.imageResolution, '2k');
  assert.equal(saved.modelConfig.videoModel, 'dreamina_seedance_40_pro_vision');
  assert.equal(saved.modelConfig.videoResolution, '480p');

  const fullState = env.service.getFullState();
  assert.equal(fullState.modelConfig.copyModelKey, 'workbuddy::glm-5.4');
  assert.equal(fullState.modelConfig.copyThinkingLevel, 'medium');

  const inheritedPolish = await env.runner.polishNoteCopy({
    field: 'title',
    title: '勃艮第酒红壳实拍',
    noteType: 'organic',
  });
  assert.equal(inheritedPolish.thinkingLevel, 'medium', '未显式传思考档位时应自动继承全局默认配置');

  // 3. 前端防回归：右上角「配置」、全局文案/生图/生视频配置项、20字实时计数与输入框内 AI 圆形按钮
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('id="eaOpenQuotaBtn"') && clientSrc.includes('>配置</button>')
      && clientSrc.includes('id="eaCfgCopyModel"')
      && clientSrc.includes('id="eaCfgCopyThinking"')
      && clientSrc.includes('id="eaCfgImgModel"')
      && clientSrc.includes('id="eaCfgImgRes"')
      && clientSrc.includes('id="eaCfgImgRatio"')
      && clientSrc.includes('id="eaCfgVidModel"')
      && clientSrc.includes('id="eaCfgVidRes"')
      && clientSrc.includes('id="eaWizTitleCount"')
      && clientSrc.includes('id="eaNeTitleCount"')
      && clientSrc.includes('class="ea-ai-orb-btn"')
      && clientSrc.includes('maxlength="20"'),
    '须将右上角配额改为配置并支持全局模型默认参数、20字实时计数与输入框内置 AI 圆形按钮',
  );
});

test('打标签大模型默认配置 + 素材详情视觉 AI 打标签与自动落库 + 统一配置下拉框样式', async () => {
  const { aiTagMediaAsset } = await import('../core/drafting.mjs');

  // 1. Mock DSH attachments + llm 验证视觉读图附件传入与标签提取
  const seenCalls = [];
  const mockDshCtx = {
    get(key) {
      if (key === 'attachments') {
        return {
          saveImage: async ({ data, mediaType }) => ({ id: 'att_img_1', size: data.length, mediaType }),
        };
      }
      if (key === 'llm') {
        return {
          prepareCall: async (reqCfg, _signal, adjustControls) => {
            const ctrl = adjustControls({}, { maxTokens: 16384, reasoning: { supports: true, efforts: [{ id: 'low' }, { id: 'high' }] } });
            seenCalls.push({ reqCfg, ctrl });
            return {
              config: { ...reqCfg, ...ctrl },
              stream: async function* (args) {
                seenCalls[seenCalls.length - 1].content = args.messages?.[0]?.content || [];
                yield { type: 'text-delta', text: JSON.stringify({ tags: ['背面实拍', '车内', '勃艮第酒红', '无磁吸', '手持装机', '换产品参考'] }) };
              },
            };
          },
        };
      }
      return null;
    },
  };

  const env = makeEnv(async () => ({ ok: true }));
  env.store.ensureDirs();
  const imgPath = env.store.resolveMediaFile('001.jpg');
  const tagRes = await aiTagMediaAsset({
    dshCtx: mockDshCtx,
    imagePath: imgPath,
    mediaType: 'image',
    title: '酒红壳背面',
    modelKey: 'workbuddy::hy4flash-free',
    thinkingLevel: 'high',
  });
  assert.equal(tagRes.ok, true);
  assert.equal(tagRes.usedVision, true, '存在图片且宿主提供 attachments.saveImage 时应走视觉读图打标');
  assert.equal(seenCalls[0].reqCfg.model, 'hy4flash-free', '应透传打标签默认模型');
  assert.equal(seenCalls[0].ctrl.reasoningEffort, 'high', '应透传打标签思考档位');
  assert.ok(seenCalls[0].content.some((p) => p.type === 'image' && p.attachment?.id === 'att_img_1'), '应向模型发送图片附件');
  assert.ok(tagRes.tags.includes('背面实拍') && tagRes.tags.includes('换产品参考'));

  // 2. 全局 modelConfig 持久化 tagModelKey / tagThinkingLevel + runner.aiTagMediaAsset 自动落库
  const saved = env.service.updateQuota({
    modelConfig: { tagModelKey: 'workbuddy::hy4flash-free', tagThinkingLevel: 'low' },
  });
  assert.equal(saved.modelConfig.tagModelKey, 'workbuddy::hy4flash-free');
  assert.equal(saved.modelConfig.tagThinkingLevel, 'low');

  const firstMedia = (env.service.getFullState().mediaAssets || [])[0];
  assert.ok(firstMedia && firstMedia.id);
  const runnerTagOut = await env.runner.aiTagMediaAsset({ mediaId: firstMedia.id });
  assert.equal(runnerTagOut.ok, true);
  assert.equal(runnerTagOut.thinkingLevel, 'low', 'runner.aiTagMediaAsset 须自动继承全局 tagThinkingLevel');
  assert.ok(runnerTagOut.tags.length > 0);
  const afterMedia = (env.service.getFullState().mediaAssets || []).find((m) => m.id === firstMedia.id);
  assert.deepEqual(afterMedia.tags, runnerTagOut.tags, 'AI 打标签结果须自动持久化到素材资产');

  // 3. 前端防回归：统一 .ea-select 样式 + 配置弹窗打标签模型项 + 素材详情 AI 打标按钮 + HTTP 路由
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const httpSrc = fs.readFileSync(new URL('../core/http-handler.mjs', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('.ea-quota-field .ea-input,.ea-quota-field .ea-select')
      && clientSrc.includes('id="eaCfgTagModel"')
      && clientSrc.includes('id="eaCfgTagThinking"')
      && clientSrc.includes('id="eaMediaAiTagBtn"')
      && httpSrc.includes("route.endsWith('/ai-tag')"),
    '全局配置下拉框样式统一、打标签模型配置与素材详情 AI 打标签按钮须完整接入',
  );
});

test('全局配置极简联动（模型/界面/风控 + 单栏联动模型）与插件标题、一二级导航自定义名称及排序', async () => {
  const env = makeEnv(async () => ({ ok: true }));

  // 1. 持久化自定义插件标题、一级导航重命名与重排、二级导航重命名与重排
  const res = env.service.updateQuota({
    uiConfig: {
      brandTitle: '我的抖店自运营中心',
      navTabs: [
        { key: 'launch', label: '发车台' },
        { key: 'assets', label: '资产库' },
        { key: 'race', label: '战绩榜' },
      ],
      subNavs: {
        assets: [
          { key: 'cases', label: '爆款案例' },
          { key: 'media', label: '全店素材' },
          { key: 'products', label: '商品库' },
        ],
        launch: [
          { key: 'live', label: '实况' },
          { key: 'all', label: '全部' },
          { key: 'note', label: '图文' },
        ],
        race: [
          { key: 'winners', label: '爆单' },
          { key: 'all', label: '全部' },
          { key: 'redlines', label: '红线' },
        ],
      },
    },
  });
  assert.equal(res.uiConfig.brandTitle, '我的抖店自运营中心');
  assert.deepEqual(res.uiConfig.navTabs.map((x) => `${x.key}:${x.label}`), ['launch:发车台', 'assets:资产库', 'race:战绩榜']);
  assert.deepEqual(res.uiConfig.subNavs.assets.map((x) => `${x.key}:${x.label}`), ['cases:爆款案例', 'media:全店素材', 'products:商品库']);
  assert.deepEqual(res.uiConfig.subNavs.launch.map((x) => x.key), ['live', 'all', 'note']);
  assert.deepEqual(res.uiConfig.subNavs.race.map((x) => `${x.key}:${x.label}`), ['winners:爆单', 'all:全部', 'redlines:红线']);

  const fullState = env.service.getFullState();
  assert.equal(fullState.uiConfig.brandTitle, '我的抖店自运营中心');
  assert.equal(fullState.uiConfig.navTabs[0].key, 'launch');

  // 2. 前端防回归：配置弹窗 3 页签（模型/界面/风控）+ 模型单栏 4 联动（文案/打标签/生图/视频）+ 标题/导航排序控件 + 背景删除按钮
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('data-cfg-tab="model"')
      && clientSrc.includes('data-cfg-tab="ui"')
      && clientSrc.includes('data-cfg-tab="risk"')
      && clientSrc.includes('data-cfg-model-tab="copy"')
      && clientSrc.includes('data-cfg-model-tab="tag"')
      && clientSrc.includes('data-cfg-model-tab="image"')
      && clientSrc.includes('data-cfg-model-tab="video"')
      && clientSrc.includes('id="eaCfgBrandTitle"')
      && clientSrc.includes('data-cfg-nav-l1=')
      && clientSrc.includes('data-cfg-nav-l2=')
      && clientSrc.includes('data-cfg-move=')
      && clientSrc.includes('data-del-bg-ref='),
    '配置弹窗联动面板、插件标题与一二级导航排序控件、背景删除按钮须完整接入',
  );
});

test('实况图智能高光抽帧与图片预览模式「重生成」快速换封面闭环（0积分秒换 + 同步重打 .pvt.zip）', async () => {
  const { store, runner } = makeEnv(async () => ({ ok: true }));

  // 1. 生成一段真实本地实况图 .mov 并挂载到一条带货图文
  const baseImg = store.resolveMediaFile('001.jpg');
  const liveVidName = 'live_test_cov_1.mov';
  const liveZipName = 'live_test_cov_1.pvt.zip';
  const outVid = path.join(store.uploadsDir, liveVidName);
  const outZip = path.join(store.uploadsDir, liveZipName);
  const made = await runner.runLocalLivePhoto({
    baseImagePath: baseImg,
    outputVideoPath: outVid,
    outputPvtZipPath: outZip,
    motionPreset: 'breathe',
  });
  assert.equal(made.ok, true, '本地实况图应成功生成');
  assert.ok(fs.existsSync(outVid) && fs.existsSync(outZip));

  const noteId = 'note_live_cov_test';
  store.mutate((st) => {
    st.graphicNotes.push({
      id: noteId,
      contentType: 'note',
      baseProfileId: 'bp1',
      title: '实况高光封面测试图文',
      body: '测试正文',
      hashtags: ['实况图'],
      images: ['001.jpg'],
      liveMedia: [{ image: '001.jpg', video: liveVidName, pvtZip: liveZipName }],
      publishStatus: 'ready',
      updatedAt: new Date().toISOString(),
    });
  });

  // 2. 抽取候选高光帧并自动打分推荐 bestIndex
  const framesRes = await runner.extractLiveCoverFrames({ noteId, slotIndex: 0, count: 6 });
  assert.equal(framesRes.ok, true);
  assert.equal(framesRes.frames.length, 6, '应返回 6 张候选封面帧');
  assert.ok(framesRes.frames.some((f) => f.isBest), '应自动标记最高分高光帧');
  assert.ok(framesRes.frames[0].dataUrl.startsWith('data:image/jpeg;base64,'), '候选帧应返回可即时渲染的 JPEG dataUrl');

  // 3. 指定时间点重截封面并同步重打 .pvt.zip
  const targetTime = framesRes.frames[3].timeSec;
  const pickRes = await runner.pickLiveSlotCover({ noteId, slotIndex: 0, timeSec: targetTime });
  assert.equal(pickRes.ok, true);
  assert.ok(pickRes.image.startsWith('live_cov_') && pickRes.image.endsWith('.jpg'));
  assert.ok(fs.existsSync(path.join(store.uploadsDir, pickRes.image)), '新封面 JPG 必须落盘');
  assert.ok(fs.existsSync(path.join(store.uploadsDir, pickRes.pvtZip)), '新实况包 .pvt.zip 必须同步重打');
  const updated = store.read().graphicNotes.find((n) => n.id === noteId);
  assert.equal(updated.images[0], pickRes.image);
  assert.equal(updated.liveMedia[0].image, pickRes.image);
  assert.equal(updated.liveMedia[0].pvtZip, pickRes.pvtZip);

  // 4. Swift 脚本、HTTP 路由与前端图片预览模式接入防回归
  const swiftSrc = fs.readFileSync(new URL('../scripts/local-live-photo.swift', import.meta.url), 'utf8');
  const httpSrc = fs.readFileSync(new URL('../core/http-handler.mjs', import.meta.url), 'utf8');
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(swiftSrc.includes('pickBestHighlightFrame') && swiftSrc.includes('--extract-frames') && swiftSrc.includes('--cover-time'));
  assert.ok(httpSrc.includes('/slot-cover-frames') && httpSrc.includes('/slot-cover'));
  assert.ok(
    clientSrc.includes("ui.neLiveMode === 'image'")
      && clientSrc.includes('/slot-cover-frames')
      && clientSrc.includes('data-pick-live-cover='),
    '图片预览模式下点重生成必须进入 0 积分选封面帧流程',
  );
});

test('实况图文RSI 重定位与极简去噪防回归：默认标题/导航聚焦实况图文、发布台直达入相册与发布码、赛马榜去商品卡视频噪音并直达改图文', async () => {
  const { service } = makeEnv(async () => ({ ok: true }));
  const full = service.getFullState();
  assert.equal(full.uiConfig.brandTitle, '实况图文RSI');
  assert.deepEqual(full.uiConfig.subNavs.assets.map((x) => x.key), ['cases', 'products', 'media']);
  assert.deepEqual(full.uiConfig.subNavs.launch.map((x) => x.key), ['all', 'live', 'note']);

  // 旧默认标题自动迁移为「实况图文RSI」
  const migrated = service.updateQuota({
    uiConfig: { brandTitle: '商品卡自运营工作台 · iPhone 18 Pro Max 透明壳' },
  });
  assert.equal(migrated.uiConfig.brandTitle, '实况图文RSI');

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(clientSrc.includes("var PANEL_LABEL = '实况图文RSI'"));
  assert.ok(clientSrc.includes('id="eaBatchImportPhotosBtn"'), '发布台须提供批量入相册入口');
  assert.ok(clientSrc.includes('data-open-note-qr='), '发布台卡片须直达发布码');
  assert.equal(clientSrc.includes('data-race-type="card"'), false, '赛马榜须去除商品卡筛选噪音');
  assert.equal(clientSrc.includes('data-race-type="video"'), false, '赛马榜须去除短视频筛选噪音');
  assert.equal(clientSrc.includes('data-migrate-carrier="video"'), false, '赢家列表须去除转视频按钮');
  assert.ok(clientSrc.includes('>改图文</button>'), '赛马榜须聚焦改图文迭代闭环');
});

test('P0 闭环：小红书创作者+千帆自动抓数自动认领手机已发笔记 + Mac 照片独立相簿与发布码联动', async () => {
  const seenScripts = [];
  const { store, service, runner } = makeEnv(async (scriptName) => {
    seenScripts.push(scriptName);
    if (scriptName === 'xhs-metrics.mjs') {
      return {
        ok: true,
        platform: 'xhs',
        arkEnriched: true,
        records: [
          {
            contentType: 'note',
            platform: 'xhs',
            xhsNoteId: '6ab94a13000000001b02d00f',
            douyinNoteId: '6ab94a13000000001b02d00f',
            title: '勃艮第酒红苹果18透明壳实拍太绝了',
            exposure: 4820,
            clicks: 512,
            likes: 138,
            saves: 96,
            comments: 21,
            orders: 7,
            gmv: 229.6,
          },
        ],
      };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  // 1. 造一条待发实况图文（模拟用户已在手机端扫码发完，但插件未手动点已发）
  const noteId = 'note_xhs_autoclaim_1';
  store.mutate((st) => {
    st.graphicNotes.push({
      id: noteId,
      contentType: 'note',
      baseProfileId: 'bp1',
      title: '勃艮第酒红苹果18透明壳实拍太绝了',
      body: '实拍分享',
      hashtags: ['苹果18手机壳'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
      photosAlbumName: 'RSI_勃艮第酒红苹果18',
      publishStatus: 'ready',
    });
    st.queue.push({
      id: 'q_xhs_autoclaim_1',
      contentType: 'note',
      noteId,
      baseProfileId: 'bp1',
      title: '勃艮第酒红苹果18透明壳实拍太绝了',
      image: '001.jpg',
      checked: true,
      qcPassed: true,
      publishStatus: 'ready',
    });
  });

  // 2. 触发小红书数据同步 -> 路由 xhs-metrics.mjs，自动认领已发布并回写赛马榜曝光/出单/GMV
  const syncTask = service.dispatchTask({
    command: 'fetch_metrics',
    prompt: '同步小红书数据',
    contextRefs: { contentType: 'note', platform: 'xhs' },
  });
  const done = await runner.executeTask(syncTask.taskId);
  assert.equal(done.status, 'done');
  assert.deepEqual(seenScripts, ['xhs-metrics.mjs']);

  const stAfter = store.read();
  const claimedNote = stAfter.graphicNotes.find((n) => n.id === noteId);
  assert.equal(claimedNote.publishStatus, 'published', '匹配到小红书后台已发笔记后应自动标为 published');
  assert.equal(claimedNote.xhsNoteId, '6ab94a13000000001b02d00f');
  assert.equal(stAfter.queue.find((q) => q.id === 'q_xhs_autoclaim_1').publishStatus, 'published', '发布台队列应同步退列为已发布');

  const raceRow = stAfter.raceMetrics.find((r) => r.noteId === noteId);
  assert.ok(raceRow, '自动认领后应自动进入赛马榜');
  assert.equal(raceRow.exposure, 4820);
  assert.equal(raceRow.orders, 7);
  assert.equal(raceRow.platform, 'xhs');

  // 3. 发布码接口携带独立相簿名 & http-handler 具备 AppleScript 独立相簿逻辑
  const { buildNotePublishQrPayload } = await import('../core/mobile-publish.mjs');
  const qrPayload = await buildNotePublishQrPayload(store, claimedNote);
  assert.equal(qrPayload.photosAlbumName, 'RSI_勃艮第酒红苹果18');

  const httpSrc = fs.readFileSync(new URL('../core/http-handler.mjs', import.meta.url), 'utf8');
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(httpSrc.includes('make new album named targetName') && httpSrc.includes('sanitizePhotosAlbumName'));
  assert.ok(clientSrc.includes('data.photosAlbumName') && clientSrc.includes('data-qr-import-photos=') && clientSrc.includes("platform: 'xhs'"));
});

test('P1-P2 闭环：视觉 AI 自动质检防穿帮 + 全自动 RSI 单变量进化（配额上限+避坑沉淀）+ 小红书巡检待选案例', async () => {
  const { inspectLiveCoverWithLlm } = await import('../core/drafting.mjs');

  // 1. 视觉 AI 自动质检：模拟检测到手指穿帮与误加磁吸环 -> passed=false；离线无上下文优雅跳过
  const skippedQa = await inspectLiveCoverWithLlm({ dshCtx: null, coverImagePath: '' });
  assert.equal(skippedQa.ok, true);
  assert.equal(skippedQa.skipped, true);
  assert.equal(skippedQa.passed, true);

  const mockDshCtx = {
    get(key) {
      if (key === 'attachments') {
        return { saveImage: async () => ({ id: 'att_cov_1' }) };
      }
      if (key === 'llm') {
        return {
          prepareCall: async (reqCfg) => ({
            config: { ...reqCfg, model: 'vision-test' },
            stream: async function* () {
              yield {
                type: 'text-delta',
                text: JSON.stringify({ passed: false, score: 35, issues: ['手指穿帮', '乱加磁吸环'], summary: '手指畸形且误加磁吸环' }),
              };
            },
          }),
        };
      }
      return null;
    },
  };
  const { store, runner } = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'xhs-patrol.mjs') {
      return {
        ok: true,
        keyword: '透明壳 实况',
        scannedCount: 12,
        sellingTerms: [],
        candidates: [
          {
            noteId: '6ac99900000000001a000001',
            title: '苹果18酒红壳咖啡厅实况图太绝了',
            url: 'https://www.xiaohongshu.com/explore/6ac99900000000001a000001',
            likes: 860,
            type: '图文',
            noteType: 'image',
            isLive: true,
            author: '实拍博主',
          },
        ],
      };
    }
    if (scriptName === 'fetch-viral-case.mjs') {
      return {
        ok: true,
        platform: 'xiaohongshu',
        url: cfg.url,
        title: '苹果18酒红壳咖啡厅实况图太绝了',
        body: '实拍体验正文',
        hashtags: ['苹果18手机壳', '实况图'],
        author: '实拍博主',
        stats: { likes: '860', collects: '120', comments: '30', shares: '15' },
        images: ['case_xhs_patrol_1.jpg'],
        liveMedia: [{ image: 'case_xhs_patrol_1.jpg', video: 'case_xhs_patrol_1_live.mp4', isLive: true }],
        hasLivePhoto: true,
        imageUrl: 'case_xhs_patrol_1.jpg',
      };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  const sampleCover = store.resolveMediaFile('001.jpg');
  const failQa = await inspectLiveCoverWithLlm({
    dshCtx: mockDshCtx,
    coverImagePath: sampleCover,
    isMagSafe: false,
    productTitle: '无磁吸酒红壳',
    modelKey: 'workbuddy::hy4flash-free',
  });
  assert.equal(failQa.ok, true);
  assert.equal(failQa.skipped, false);
  assert.equal(failQa.passed, false, '存在明显穿帮与乱加磁吸环时视觉质检应拦截');
  assert.ok(failQa.issues.includes('手指穿帮'));

  // 2. 全自动 RSI 进化：基于出单爆款按单变量入队 + 低曝光自动沉淀避坑词 + 每日配额上限
  store.mutate((st) => {
    st.sceneLibrary.push({ id: 'sc_rsi_1', name: '咖啡厅木桌', image: '002.jpg' });
    st.graphicNotes.push({
      id: 'note_rsi_win_1',
      contentType: 'note',
      baseProfileId: 'bp1',
      title: '酒红壳出单爆款笔记',
      body: '实拍体验',
      hashtags: ['苹果18手机壳'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
      publishStatus: 'published',
      xhsNoteId: 'xhs_win_001',
    });
    st.raceMetrics.push(
      {
        id: 'race_rsi_win_1',
        contentType: 'note',
        platform: 'xhs',
        noteId: 'note_rsi_win_1',
        baseProfileId: 'bp1',
        xhsNoteId: 'xhs_win_001',
        title: '酒红壳出单爆款笔记',
        image: '001.jpg',
        exposure: 6500,
        clicks: 420,
        likes: 180,
        saves: 95,
        orders: 9,
        gmv: 288,
        daysOnline: 2,
        status: '优胜加推',
      },
      {
        id: 'race_rsi_low_1',
        contentType: 'note',
        platform: 'xhs',
        noteId: 'note_rsi_low_1',
        baseProfileId: 'bp1',
        title: '冷门低曝光测试笔记',
        sellingPoint: '过时花纹边框',
        image: '001.jpg',
        exposure: 25,
        clicks: 1,
        orders: 0,
        daysOnline: 5,
        status: '观察中',
      },
    );
  });

  const evoRes = await runner.runAutoRsiEvolution({ maxTasks: 2, autoStart: false });
  assert.equal(evoRes.ok, true);
  assert.equal(evoRes.winnersFound, 1);
  assert.equal(evoRes.dispatchedTasks.length, 1, '应为爆款笔记自动派发 1 条单变量进化任务');
  assert.equal(evoRes.dispatchedTasks[0].axis, 'hook', '首条变体须按赢家清单 nextSuggestedAxis 单变量进化');
  const evoTask = store.read().tasks.find((t) => t.taskId === evoRes.dispatchedTasks[0].taskId);
  assert.equal(evoTask.contextRefs.parentWinnerRaceId, 'race_rsi_win_1', '自动进化必须携带赢家 ID');
  assert.equal(evoTask.contextRefs.variantAxis, 'hook', '自动进化必须把单变量轴写入 variantAxis 供生成链路消费');
  assert.equal(evoTask.contextRefs.loopAction, 'chase_variant');
  assert.equal(evoTask.contextRefs.sourceNoteId, 'note_rsi_win_1');
  assert.ok(evoRes.pitfallTermsAdded.includes('过时花纹边框'), '连续低曝光笔记卖点应自动沉淀至避坑词');
  assert.ok((store.read().negativeKeywords || []).includes('过时花纹边框'));

  // 3. P2 小红书巡检「待选案例」：自动入库并标记 patrolStatus=candidate 且去重
  const patrol1 = await runner.patrolXhsCases({ keyword: '透明壳 实况', minLikes: 100, limit: 5 });
  assert.equal(patrol1.ok, true);
  assert.equal(patrol1.addedCount, 1);
  const addedCase = store.read().viralRefs.find((v) => v.sourceUrl === 'https://www.xiaohongshu.com/explore/6ac99900000000001a000001');
  assert.ok(addedCase && addedCase.patrolStatus === 'candidate', '巡检入库案例须标记为待选状态');

  const patrol2 = await runner.patrolXhsCases({ keyword: '透明壳 实况', minLikes: 100, limit: 5 });
  assert.equal(patrol2.addedCount, 0, '重复巡检同一链接应自动去重不重复入库');

  // 4. 路由与前端按钮防回归
  const httpSrc2 = fs.readFileSync(new URL('../core/http-handler.mjs', import.meta.url), 'utf8');
  const clientSrc2 = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(httpSrc2.includes("route === '/rsi/evolve'") && httpSrc2.includes("route === '/viral-refs/patrol'"));
  assert.ok(clientSrc2.includes('id="eaRsiEvolveBtn"') && clientSrc2.includes('id="eaPatrolCasesBtn"') && clientSrc2.includes("vr.patrolStatus === 'candidate'"));
});

test('图文发布窗口支持小红书千帆静态图文发布（ark.xiaohongshu.com/app-note/publisher）与平台切换', async () => {
  const seenCalls = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    seenCalls.push({ scriptName, cfg });
    if (scriptName === 'xhs-note-publish.mjs') {
      return {
        ok: true,
        platform: 'xhs',
        xhsNoteId: '6ac88800000000001b009999',
        douyinNoteId: '6ac88800000000001b009999',
        proofImage: '001.jpg',
      };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  // 1. 造一条无 douyinProductId、仅 2 张静态图的图文（小红书静态图文应放行，不被抖店挂车硬锁拦截）
  const noteId = 'note_xhs_static_pub_1';
  const qId = 'q_xhs_static_pub_1';
  store.mutate((st) => {
    st.graphicNotes.push({
      id: noteId,
      contentType: 'note',
      noteType: 'cart',
      baseProfileId: 'bp1',
      douyinProductId: '',
      title: '酒红苹果18透明壳实拍静态图文',
      body: '真实开箱体验分享',
      hashtags: ['苹果18手机壳', '酒红色'],
      images: ['001.jpg', '002.jpg'],
      publishStatus: 'ready',
    });
    st.queue.push({
      id: qId,
      contentType: 'note',
      noteType: 'cart',
      noteId,
      baseProfileId: 'bp1',
      douyinProductId: '',
      title: '酒红苹果18透明壳实拍静态图文',
      image: '001.jpg',
      checked: true,
      qcPassed: true,
      publishStatus: 'ready',
    });
  });

  // 2. 以 publishPlatform: 'xhs' 派发并执行发布任务
  const pubTask = service.dispatchTask({
    command: 'publish_product',
    prompt: '通过小红书千帆发布静态图文',
    contextRefs: { queueIds: [qId], publishPlatform: 'xhs' },
  });
  const done = await runner.executeTask(pubTask.taskId);
  assert.equal(done.status, 'done', done.error || 'expected done');
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].scriptName, 'xhs-note-publish.mjs');
  assert.equal(
    seenCalls[0].cfg.publisherUrl,
    'https://ark.xiaohongshu.com/app-note/publisher?source=noteCreation-CreateCard',
  );
  assert.equal(seenCalls[0].cfg.imagePaths.length, 2);

  const stAfter = store.read();
  const noteAfter = stAfter.graphicNotes.find((n) => n.id === noteId);
  assert.equal(noteAfter.publishStatus, 'published');
  assert.equal(noteAfter.platform, 'xhs');
  assert.equal(noteAfter.xhsNoteId, '6ac88800000000001b009999');

  const raceAfter = stAfter.raceMetrics.find((r) => r.noteId === noteId);
  assert.ok(raceAfter && raceAfter.platform === 'xhs' && raceAfter.xhsNoteId === '6ac88800000000001b009999');

  // 3. 前端发布窗口平台按钮按能力渲染 + 脚本入口防回归
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const scriptSrc = readScriptSource('xhs-note-publish.mjs');
  assert.ok(
    clientSrc.includes('data-modal-pub-platform="\' + esc(pid) + \'"')
      && clientSrc.includes('platformIdsForCaps(ui.data, pubCaps)')
      && clientSrc.includes("cmd: 'publish_xhs_note'")
      && clientSrc.includes("site === 'xhsArkNote'")
      && clientSrc.includes('⚠ 触发原因：'),
    '发布窗口平台按钮须按 platforms[].capabilities 渲染且自愈窗口始终显示执行信息流',
  );
  assert.equal(
    clientSrc.includes('data-modal-pub-platform="douyin"'),
    false,
    '发布窗口不得再写死平台按钮（S9 起由平台清单能力驱动）',
  );
  assert.ok(
    scriptSrc.includes('https://ark.xiaohongshu.com/app-note/publisher?source=noteCreation-CreateCard')
      && scriptSrc.includes('data-eap-xhs-img-upload')
      && scriptSrc.includes('downgradedToOrganic'),
    '小红书千帆发布脚本须精准区分上传图片控件并支持无对应商品时自动转非挂车发布',
  );
});

test('同步店铺商品支持小红书千帆店铺 + 全局任务（发布/同步/生成/清理）关闭弹窗不中断并统一入队列', async () => {
  const seenCalls = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg, _onLog, onItem) => {
    seenCalls.push({ scriptName, cfg });
    if (scriptName === 'xhs-sync-products.mjs') {
      const prod = {
        code: 'xhs_item_99887766',
        douyinProductId: 'xhs_item_99887766',
        xhsProductId: 'xhs_item_99887766',
        platform: 'xhs',
        title: '小红书店铺在售酒红全包透明手机壳',
        shortTitle: '小红书酒红透明壳',
        cardType: '主卡',
        publishStatus: 'published',
        mainImages: ['001.jpg', '002.jpg'],
        detailImages: ['001.jpg'],
        specs: [{ color: '酒红色', model: 'iPhone 18 Pro Max', price: 29.9, stock: 200 }],
        minPrice: 29.9,
        _batchTotal: 1,
      };
      if (typeof onItem === 'function') onItem(prod);
      return { ok: true, platform: 'xhs', totalScanned: 1, remainingNew: 0, products: [prod] };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  const syncTask = service.dispatchTask({
    command: 'fetch_metrics',
    prompt: '从小红书千帆同步在售商品',
    contextRefs: { mode: 'sync_products', syncPlatform: 'xhs', maxImportPerRun: 10 },
  });
  const done = await runner.executeTask(syncTask.taskId);
  assert.equal(done.status, 'done');
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].scriptName, 'xhs-sync-products.mjs');

  const imported = store.read().baseProfiles.find((p) => p.code === 'xhs_item_99887766');
  assert.ok(imported, '小红书千帆商品应已实时落库至产品档案');
  assert.equal(imported.minPrice, 29.9);

  // 前端：同步窗口平台按钮按能力渲染 + 全局任务队列展示全部任务类型 + 关闭弹窗转入后台提示
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('data-modal-sync-platform="\' + esc(pid) + \'"')
      && clientSrc.includes("platformIdsForCaps(ui.data, ['products.sync'])")
      && clientSrc.includes("cmd: 'sync_xhs_products'")
      && clientSrc.includes('全局任务队列')
      && clientSrc.includes('任务已转入后台队列运行'),
    '同步弹窗平台按钮须按 platforms[].capabilities 渲染（未声明商品的平台不出现）且全局任务队列防回归',
  );
  assert.equal(
    clientSrc.includes('data-modal-sync-platform="douyin"'),
    false,
    '同步弹窗不得再写死平台按钮（S9 起由平台清单能力驱动）',
  );
  assert.equal(
    clientSrc.includes("tk.command === 'generate_image' && (tk.status === 'pending'"),
    false,
    '右下角队列角标不得仅统计 generate_image，须统计全局运行中任务',
  );
});

test('商品详情「上架」按钮与双平台上架路由（小红书千帆店铺 / 抖店）', async () => {
  const seenCalls = [];
  const { store, service, runner } = makeEnv(async (scriptName, cfg) => {
    seenCalls.push({ scriptName, cfg });
    if (scriptName === 'xhs-product-publish.mjs') {
      return {
        ok: true,
        platform: 'xhs',
        xhsProductId: 'xhs_good_11223344',
        douyinProductId: 'xhs_good_11223344',
        proofImage: '001.jpg',
      };
    }
    if (scriptName === 'douyin-publish.mjs') {
      return {
        ok: true,
        douyinProductId: 'dy_good_55667788',
        proofImage: '001.jpg',
      };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  // 1. 新增未上架且带主图视频的商品档案，通过 prepareRepublish 入队并上架到小红书千帆店铺
  const FAKE_MP4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x51)]);
  const savedProdVid = store.saveUploadedVideo('prod_list_vid.mp4', FAKE_MP4);
  const pXhs = service.upsertProfile({
    cardType: '主卡',
    code: 'XHS_LIST_001',
    title: '小红书专属酒红全包镜头保护苹果18壳',
    shortTitle: '酒红全包壳',
    mainImages: ['001.jpg', '002.jpg'],
    mainVideo: savedProdVid,
    specs: [{ color: '酒红色', model: 'iPhone 18 Pro Max', price: 29.9, stock: 120, previewImg: '001.jpg' }],
    minPrice: 19.9,
  });
  const qItem1 = service.prepareRepublish({ profileId: pXhs.id });
  const xhsTask = service.dispatchTask({
    command: 'publish_product',
    prompt: '上架商品到小红书店铺',
    contextRefs: { queueIds: [qItem1.id], publishPlatform: 'xhs', isProductListing: true },
  });
  const xhsDone = await runner.executeTask(xhsTask.taskId);
  assert.equal(xhsDone.status, 'done');
  assert.equal(seenCalls[0].scriptName, 'xhs-product-publish.mjs');
  assert.equal(seenCalls[0].cfg.createUrl, 'https://ark.xiaohongshu.com/app-item/good/create');
  assert.ok(seenCalls[0].cfg.mainImagePaths.length >= 1);
  assert.ok(seenCalls[0].cfg.mainVideoPath && seenCalls[0].cfg.mainVideoPath.endsWith('.mp4'), '小红书上架必须透传主图视频路径');
  assert.ok(Array.isArray(seenCalls[0].cfg.specItems) && seenCalls[0].cfg.specItems[0].imagePath.endsWith('001.jpg'), '小红书上架必须透传 SKU 规格图路径');

  // 2. 选择上架到抖店 -> 路由 douyin-publish.mjs 并同步透传主图视频路径
  const pDy = service.upsertProfile({
    cardType: '主卡',
    code: 'DY_LIST_002',
    title: '抖店专属冰川蓝防摔磨砂苹果18保护壳',
    shortTitle: '冰川蓝磨砂壳',
    mainImages: ['001.jpg', '002.jpg'],
    mainVideo: savedProdVid,
    specs: [{ color: '冰川蓝', model: 'iPhone 18 Pro Max', price: 25.9, stock: 100, previewImg: '001.jpg' }],
    minPrice: 15.9,
  });
  const qItem2 = service.prepareRepublish({ profileId: pDy.id });
  const dyTask = service.dispatchTask({
    command: 'publish_product',
    prompt: '上架商品到抖店',
    contextRefs: { queueIds: [qItem2.id], publishPlatform: 'douyin', isProductListing: true },
  });
  const dyDone = await runner.executeTask(dyTask.taskId);
  assert.equal(dyDone.status, 'done');
  assert.equal(seenCalls[1].scriptName, 'douyin-publish.mjs');
  assert.ok(seenCalls[1].cfg.mainVideoPath && seenCalls[1].cfg.mainVideoPath.endsWith('.mp4'), '抖店上架必须透传主图视频路径');

  // 3. 前端商品详情「上架」按钮与双平台上架脚本（含两步发品 + 主图视频上传）防回归
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const xhsProdScript = readScriptSource('xhs-product-publish.mjs');
  const dyProdScript = readScriptSource('douyin-publish.mjs');
  assert.ok(xhsProdScript.includes('信息已确认，下一步') && xhsProdScript.includes('uploadViaArkImagePicker') && xhsProdScript.includes('data-eap-xhs-prod-video') && xhsProdScript.includes('data-eap-sku-img') && xhsProdScript.includes('data-eap-sku-stock'), '小红书上架脚本须完成两步发品并上传主图视频、规格图与全量SKU库存');
  assert.ok(clientSrc.includes('MemoizedSessionSlot') && clientSrc.includes('深度求索中') && clientSrc.includes('onReattach'), '自愈窗口须使用零打扰 MemoizedSessionSlot、自动展开思考流并支持原地刷新');
  assert.ok(dyProdScript.includes('data-eap-main-vid-slot'), '抖店上架脚本须支持上传主图视频');
  assert.ok(
    clientSrc.includes('id="eaListProductBtn"')
      && clientSrc.includes('data-list-profile=')
      && clientSrc.includes("cmd: 'list_xhs_product'")
      && clientSrc.includes('isProductListing: true'),
    '商品详情须具备「上架」按钮并支持小红书/抖店双平台上架',
  );
});

test('Live-First RSI 资产化与 0 积分组装闭环：资产级赢家指标 + 组图文 + 装主图 + 拼视频', async () => {
  const { store, service } = makeEnv();
  const baseProf = store.read().baseProfiles[0];
  assert.ok(baseProf, '应存在种子产品档案');

  // Seed a Live asset via graphic note + race metric (orders > 0 -> winner)
  const sampleImg = baseProf.mainImages[0];
  assert.ok(sampleImg, '种子产品应有主图');

  // Generate 2 tiny real Live .mov clips via local-live-photo.swift to test real native --stitch!
  const imgFullPath = store.resolveMediaFile(sampleImg);
  const clip1Name = 'test_live_clip1.mov';
  const clip2Name = 'test_live_clip2.mov';
  const clip1Path = path.join(store.uploadsDir, clip1Name);
  const clip2Path = path.join(store.uploadsDir, clip2Name);
  const zip1Path = path.join(store.uploadsDir, 'test_live_clip1.pvt.zip');
  const zip2Path = path.join(store.uploadsDir, 'test_live_clip2.pvt.zip');

  const swiftSrc = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../scripts/local-live-photo.swift');
  const binPath = path.join(store.dataDir || path.dirname(store.uploadsDir), '.local-live-photo-bin');
  const { execFileSync } = await import('node:child_process');
  const realBin = fs.existsSync('/Users/cz/.dsh/ecom-autopilot/plugin/data/.local-live-photo-bin')
    ? '/Users/cz/.dsh/ecom-autopilot/plugin/data/.local-live-photo-bin'
    : (fs.existsSync(binPath) ? binPath : null);
  const runSwift = (args) => execFileSync(realBin || 'swift', realBin ? args : [swiftSrc, ...args], { timeout: 30000, encoding: 'utf8' });
  runSwift([imgFullPath, clip1Path, zip1Path, 'zoom_in']);
  runSwift([imgFullPath, clip2Path, zip2Path, 'drift_right']);

  service.updateMediaAssetMeta({
    mediaType: 'live',
    video: clip1Name,
    image: sampleImg,
    pvtZip: 'test_live_clip1.pvt.zip',
    title: '赢家实况1',
    tags: ['实况图', '酒红色'],
    baseProfileId: baseProf.id,
  });
  service.updateMediaAssetMeta({
    mediaType: 'live',
    video: clip2Name,
    image: sampleImg,
    pvtZip: 'test_live_clip2.pvt.zip',
    title: '实况素材2',
    tags: ['实况图', '全软壳'],
    baseProfileId: baseProf.id,
  });

  // 1. 0-Credit Assemble Note (组图文)
  const assets1 = service.listMediaAssets();
  const c1 = assets1.find((a) => a.video === clip1Name);
  const c2 = assets1.find((a) => a.video === clip2Name);
  assert.ok(c1 && c2, '素材库应包含两条新建实况素材');

  const asmNote = service.assembleNoteFromMedia({ ids: [c1.id, c2.id], profileId: baseProf.id });
  assert.equal(asmNote.ok, true);
  assert.equal(asmNote.hasLivePhoto, true);
  assert.equal(asmNote.note.liveMedia.length, 2);

  // Inject race metric for assembled note -> clip1 & clip2 should become rsiStatus='winner'
  store.mutate((st) => {
    st.raceMetrics.unshift({
      id: 'rm_live_win_test',
      contentType: 'note',
      productId: asmNote.note.id,
      title: asmNote.note.title,
      exposure: 2800,
      orders: 4,
      likes: 65,
      saves: 24,
      updatedAt: new Date().toISOString(),
    });
  });

  const assetsWithRsi = service.listMediaAssets();
  const c1Rsi = assetsWithRsi.find((a) => a.video === clip1Name);
  assert.equal(c1Rsi.rsiStatus, 'winner', '出单/高曝光图文引用的实况素材应自动标记为 winner');
  assert.ok(c1Rsi.usedCount >= 1 && c1Rsi.totalOrders >= 4 && c1Rsi.totalExposure >= 2800);

  // 2. 0-Credit Native Stitch Video (拼视频 -> 自动设为产品主图视频)
  const stitched = service.stitchVideoFromMedia({ ids: [c1.id, c2.id], profileId: baseProf.id, setAsMainVideo: true });
  assert.equal(stitched.ok, true);
  assert.equal(stitched.clipCount, 2);
  assert.ok(stitched.durationSec >= 3.0, '拼接视频时长应大于单段');
  assert.equal(stitched.setAsMainVideo, true);
  assert.ok(store.resolveVideoFile(stitched.videoFile), '拼接 MP4 应真实落盘');
  assert.equal(store.read().baseProfiles.find((p) => p.id === baseProf.id).mainVideo, stitched.videoFile);

  // 3. 0-Credit Apply Media to Product (装主图)
  const applied = service.applyMediaToProduct({ ids: [c1.id], profileId: baseProf.id });
  assert.equal(applied.ok, true);
  assert.ok(applied.addedImages.length >= 1, '装主图应提取/写入高光静态主图');

  // 4. Frontend Live-First RSI slimming & assembly bar regression checks
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('id="eaMediaAssembleBar"')
      && clientSrc.includes('id="eaMediaAssembleNoteBtn"')
      && clientSrc.includes('id="eaMediaStitchVideoBtn"')
      && clientSrc.includes('id="eaMediaApplyProductBtn"')
      && clientSrc.includes('id="eaRaceWinnerMediaBar"')
      && clientSrc.includes('data-media-rsi-filter=')
      && clientSrc.includes('ea-float-dock'),
    '前端须具备 Live 资产池 0 积分组装条（组图文/拼视频/装主图）、RSI 状态筛选与赛马榜赢家 Live 资产条',
  );
});

test('AI 原生自动驾驶系统闭环：规则配置 + 开关启停 + 自主巡航自动组图文写动态流 + 驾驶舱大屏', async () => {
  const { createHttpHandler } = await import('../core/http-handler.mjs');
  const { store, service, runner } = makeEnv();
  const httpHandler = createHttpHandler({ store, service, runner });
  const baseProf = store.read().baseProfiles[0];
  const sampleImg = baseProf.mainImages[0];

  // Seed an unused Live media asset
  const dummyMov = path.join(store.uploadsDir, 'ap_unused_live.mov');
  fs.writeFileSync(dummyMov, Buffer.from('0000001866747970717420200000020071742020', 'hex'));
  service.updateMediaAssetMeta({
    mediaType: 'live',
    video: 'ap_unused_live.mov',
    image: sampleImg,
    title: '未使用实况素材',
    tags: ['实况图'],
    baseProfileId: baseProf.id,
  });

  const { Readable } = await import('node:stream');
  const callApi = async (method, route, body = null) => {
    const req = Readable.from(body !== null ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.url = `/ecom-autopilot${route}`;
    req.headers = { 'content-type': 'application/json' };
    let statusCode = 200;
    let rawOut = '';
    const res = {
      writeHead(code) { statusCode = code; },
      setHeader() {},
      end(chunk) { rawOut += chunk ? String(chunk) : ''; },
    };
    await httpHandler(req, res);
    return { statusCode, json: JSON.parse(rawOut || '{}') };
  };

  // 1. Enable autopilot & configure rules
  const patchRes = await callApi('PATCH', '/autopilot', { enabled: true, intervalMin: 15, dailyLiveTarget: 8, dailyNoteTarget: 4 });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.json.data.enabled, true);
  assert.equal(patchRes.json.data.intervalMin, 15);
  assert.equal(patchRes.json.data.dailyLiveTarget, 8);

  // 2. Run one autonomous tick -> should 0-credit assemble the unused Live asset into a pending note and log to feed!
  const tickRes = await callApi('POST', '/autopilot/tick', {});
  assert.equal(tickRes.statusCode, 200);
  assert.equal(tickRes.json.data.ok, true);
  assert.ok(Array.isArray(tickRes.json.data.actionsTaken) && tickRes.json.data.actionsTaken.some((s) => s.includes('自动组装实况图文')), '自主巡航应自动 0 积分组装未使用实况素材为待发布图文');
  assert.ok(tickRes.json.data.autopilot.feed.length >= 2, '巡航动态应实时写入 autopilot.feed');

  // 3. Natural language CEO command bar: adjust rule + verify feed writeback
  const cmdRes = await callApi('POST', '/autopilot/command', { command: '每天造 12 条 Live，每 10 分钟巡航' });
  assert.equal(cmdRes.statusCode, 200);
  assert.equal(cmdRes.json.data.autopilot.dailyLiveTarget, 12);
  assert.equal(cmdRes.json.data.autopilot.intervalMin, 10);
  assert.ok(cmdRes.json.data.summary.includes('日目标 12 条 Live'));

  // 4. 1-Code Mobile Daily Pack QR endpoint
  const qrRes = await callApi('GET', '/mobile/daily-pack/qr');
  assert.equal(qrRes.statusCode, 200);
  assert.ok(qrRes.json.data.qrSvg.includes('<svg') && qrRes.json.data.url.endsWith('/daily') && qrRes.json.data.count >= 1, '今日待发聚合码须返回可用 SVG 二维码与待发列表');

  // Turn off autopilot cleanly so no lingering timer
  const offRes = await callApi('PATCH', '/autopilot', { enabled: false });
  assert.equal(offRes.json.data.enabled, false);

  // 5. Frontend AI-Native Cockpit + Command Bar + 1-Code Daily Pack + Rules panel regression check
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('id="eaAutopilotBar"')
      && clientSrc.includes('id="eaApToggleBtn"')
      && clientSrc.includes('id="eaApTickBtn"')
      && clientSrc.includes('id="eaApCommandInput"')
      && clientSrc.includes('id="eaApCommandSendBtn"')
      && clientSrc.includes('id="eaDashBatchPhotosBtn"')
      && clientSrc.includes('id="eaDashDailyPackQrBtn"')
      && clientSrc.includes('id="eaDashTodoCard"')
      && clientSrc.includes('id="eaDashFeedCard"')
      && clientSrc.includes('id="eaRulesPanel"')
      && clientSrc.includes('id="eaSaveApRulesBtn"'),
    '前端须具备实时自动驾驶总控条、一句话指挥框、1码连发+全量入相册待办、实时动态流与自动驾驶规则面板',
  );
});

test('v5.1 relative winner evolution, cold-start pitfall guard, and /state?since incremental check', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eap-v51-'));
  const store = new Store({
    dataFile: path.join(tmpDir, 'store.json'),
    mediaRoot: path.join(tmpDir, 'media'),
    uploadsDir: path.join(tmpDir, 'uploads'),
  });
  const service = createService(store);
  const runner = createTaskRunner({ store, service });
  const { createHttpHandler } = await import('../core/http-handler.mjs');
  const handler = createHttpHandler({ store, service, runner });

  const now = Date.now();
  const daysAgo = (d) => new Date(now - d * 86400000).toISOString();
  store.mutate((st) => {
    st.baseProfiles = [{ id: 'bp1', title: '测试手机壳', platform: 'xhs', minPrice: 29, douyinProductId: '3858000001' }];
    st.negativeKeywords = [];
    st.sceneLibrary = [{ id: 'sc1', scene: '咖啡馆桌面', image: '001.jpg', assetKind: 'scene' }];
    // 5 mature cold-start notes: median = 30 (< 100), top note = 90 (>= 2x median = 60)
    const exps = [15, 25, 30, 35, 90];
    st.graphicNotes = exps.map((_, i) => ({
      id: `n_rel_${i}`,
      baseProfileId: 'bp1',
      title: `冷启动笔记${i}`,
      body: '测试正文',
      hashtags: ['手机壳'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
      publishStatus: 'published',
      publishedAt: daysAgo(4),
    }));
    st.raceMetrics = exps.map((exp, i) => ({
      id: `r_rel_${i}`,
      contentType: 'note',
      noteId: `n_rel_${i}`,
      baseProfileId: 'bp1',
      title: `冷启动笔记${i}`,
      sellingPoint: `卖点${i}`,
      exposure: exp,
      clicks: 0,
      likes: 1,
      saves: 0,
      orders: 0,
      daysOnline: 0, // intentionally 0 to verify deriveDaysOnline!
      createdAt: daysAgo(4),
      status: '观察中',
    }));
  });

  // Relative winner triggers even with 0 orders and exposure < 500; cold-start median < 100 protects negativeKeywords
  const evo = await runner.runAutoRsiEvolution({ maxTasks: 1, autoStart: false, bottleneck: 'click' });
  assert.equal(evo.ok, true);
  assert.equal(evo.winnerMode, 'relative');
  assert.equal(evo.dispatchedTasks.length, 1);
  assert.equal(evo.dispatchedTasks[0].sourceNoteId, 'n_rel_4');
  assert.equal(evo.dispatchedTasks[0].axis, 'hook', 'click bottleneck prioritizes hook/cover axis');
  assert.equal(evo.pitfallTermsAdded.length, 0, 'median < 100 must NOT pollute negativeKeywords');
  assert.equal((store.read().negativeKeywords || []).length, 0);

  // Verify GET /state?since=<updatedAt> returns unchanged: true
  const callApi = async (route) => {
    let statusCode = 200;
    let body = '';
    const req = { method: 'GET', url: `/ecom-autopilot${route}`, headers: {} };
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { body += String(chunk || ''); },
    };
    await handler(req, res);
    return { statusCode, json: JSON.parse(body) };
  };
  const full = await callApi('/state');
  assert.equal(full.statusCode, 200);
  assert.ok(full.json.data.funnel && Array.isArray(full.json.data.funnel.stages));
  assert.ok(full.json.data.dailyPlan && Array.isArray(full.json.data.dailyPlan.items));

  const inc = await callApi(`/state?since=${encodeURIComponent(full.json.data.updatedAt)}`);
  assert.equal(inc.statusCode, 200);
  assert.equal(inc.json.unchanged, true);
});

test('v5.2 生图0积分畅用与幂等去重 + 自动驾驶确认预览与勾选过滤 + 实况镜头孔位/背板色泽锁定', async () => {
  const { extractCaseVisualSpec, buildAiLivePhotoPrompt } = await import('../core/drafting.mjs');
  const { createHttpHandler } = await import('../core/http-handler.mjs');

  // 1. 镜头孔位与透明/透黑背板色泽结构化提取 + Prompt 强锁
  const clearProf = {
    title: '勃艮第酒红色适用苹果iPhone18promax透明硬壳冰透裸机感防摔手机壳',
    attributes: [{ name: '镜头防护设计', value: '开孔式镜头防护' }],
    sellingPoints: ['防摔', '光面', '开孔式镜头防护'],
  };
  const clearSpec = extractCaseVisualSpec(clearProf);
  assert.ok(clearSpec.lensCutout.includes('开孔式大孔镜头框'), '须识别开孔式大孔镜头框');
  assert.ok(clearSpec.backplateColor.includes('高清纯透明无色背板'), '须识别纯透明无色背板');
  const clearPrompt = buildAiLivePhotoPrompt({ liveReplicateEditMode: 'product_only', hasSourceVideo: true, isMagSafe: false, caseSpec: clearSpec });
  assert.ok(clearPrompt.includes('开孔式大孔镜头框') && clearPrompt.includes('高清纯透明无色背板') && clearPrompt.includes('沿用原视频旧壳'), 'Live Prompt 须强锁镜头孔位与透明背板色泽');

  const smokeSpec = extractCaseVisualSpec({ title: '全软透黑适用苹果iPhone18promax精孔镜头防摔壳' });
  assert.ok(smokeSpec.lensCutout.includes('精孔') && smokeSpec.backplateColor.includes('半透明透黑背板'), '须区分精孔与透黑背板');

  // 2. dispatchTask 幂等去重 + 0积分畅用默认配置
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eap-v52-'));
  const store = new Store({
    dataFile: path.join(tmpDir, 'store.json'),
    mediaRoot: path.join(tmpDir, 'media'),
    uploadsDir: path.join(tmpDir, 'uploads'),
  });
  const service = createService(store);
  const runner = createTaskRunner({ store, service });
  const handler = createHttpHandler({ store, service, runner });

  assert.equal(service.getFullState().modelConfig.imageUnlimited, true, '生图计费须默认 0积分畅用');
  const t1 = service.dispatchTask({ command: 'generate_image', prompt: '复刻测试', contextRefs: { contentType: 'note', profileId: 'bp1', viralRefId: 'v1' } });
  const t2 = service.dispatchTask({ command: 'generate_image', prompt: '复刻测试', contextRefs: { contentType: 'note', profileId: 'bp1', viralRefId: 'v1' } });
  assert.equal(t2.taskId, t1.taskId, '同参数活跃生图任务重复派发须幂等去重返回原任务');
  assert.equal(t2.deduped, true);

  // 3. 自动驾驶预览接口 + 按勾选 allowedTypes 过滤执行
  const callApi = async (method, route, bodyObj = null) => {
    let statusCode = 200;
    let body = '';
    const rawBody = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : null;
    const req = {
      method,
      url: `/ecom-autopilot${route}`,
      headers: rawBody ? { 'content-type': 'application/json' } : {},
      async *[Symbol.asyncIterator]() { if (rawBody) yield rawBody; },
    };
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { body += String(chunk || ''); },
    };
    await handler(req, res);
    return { statusCode, json: JSON.parse(body) };
  };

  const prevRes = await callApi('GET', '/autopilot/preview');
  assert.equal(prevRes.statusCode, 200);
  assert.ok(Array.isArray(prevRes.json.data.actions) && Array.isArray(prevRes.json.data.rules), '预览接口须返回 actions 与 rules 清单');

  // 取消所有动作勾选时执行 tick 不应派发任何动作
  const emptyTick = await callApi('POST', '/autopilot/tick', { allowedTypes: [] });
  assert.equal(emptyTick.statusCode, 200);
  assert.equal((emptyTick.json.data.actionsTaken || []).length, 0, 'allowedTypes 为空时不得执行任何动作');

  // 4. 前端防回归：确认弹窗 + 失败任务走 /resume 原地重试
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(clientSrc.includes('id="eaApConfirmBackdrop"') && clientSrc.includes('id="eaApConfirmSubmitBtn"') && clientSrc.includes('/autopilot/preview'), '前端须具备自动驾驶确认弹窗与预览拉取');
  assert.ok(clientSrc.includes("'/resume'") && clientSrc.includes("m.task.status === 'failed'"), '前端失败任务重试须原地走 /resume 而非新建重复任务');
});

test('小红书巡检只收录首图实况的图文（排除视频与静态），并复用 fetch-viral-case 下载实况视频', async () => {
  const calls = [];
  let patrolRound = 0;
  const { store, runner } = makeEnv(async (scriptName, cfg) => {
    calls.push({ scriptName, cfg });
    if (scriptName === 'xhs-patrol.mjs') {
      patrolRound += 1;
      if (patrolRound === 1) {
        return {
          ok: true,
          keyword: '勃艮第红手机壳',
          keywords: ['勃艮第红手机壳', '18pro手机壳勃艮第红'],
          keywordStats: [{ keyword: '勃艮第红手机壳', total: 26, eligible: 23, maxLikes: 1870, picked: 2 }],
          sellingTerms: ['勃艮第红', '勃艮第酒红', '酒红'],
          scannedCount: 26,
          candidates: [
            {
              noteId: '6adcb36100000000330207ae',
              title: '卡片标题',
              url: 'https://www.xiaohongshu.com/explore/6adcb36100000000330207ae',
              coverUrl: 'http://ci.xiaohongshu.com/a.jpg',
              likes: 5422,
              type: '图文',
              noteType: 'image',
              author: 'Cherry壳作社',
              keyword: '手机壳18promax',
              xsecToken: 'TOKEN_A',
              keywordMetrics: { searchQv7d: 15903 },
            },
            {
              noteId: '6acbbba4000000001500c78a',
              title: '视频卡片',
              url: 'https://www.xiaohongshu.com/explore/6acbbba4000000001500c78a',
              coverUrl: 'http://ci.xiaohongshu.com/b.jpg',
              likes: 3271,
              type: '视频',
              noteType: 'video',
              author: '阿妮儿',
              keyword: '18promax手机壳',
            },
            {
              noteId: '6aa7783c00000000110351e0',
              title: '静态首图卡片',
              url: 'https://www.xiaohongshu.com/explore/6aa7783c00000000110351e0',
              coverUrl: 'http://ci.xiaohongshu.com/c.jpg',
              likes: 4125,
              type: '图文',
              noteType: 'image',
              author: '希希小柚子',
              keyword: '苹果18pro手机壳',
            },
            {
              noteId: '6bb111111111111111111111',
              title: '粉紫搭配高级住了～',
              url: 'https://www.xiaohongshu.com/explore/6bb111111111111111111111',
              coverUrl: 'http://ci.xiaohongshu.com/d.jpg',
              likes: 1187,
              type: '图文',
              noteType: 'image',
              author: '猫壳儿Moker',
              keyword: '勃艮第红手机壳',
            },
            {
              noteId: '6bb222222222222222222222',
              title: '勃艮第红手机壳9.9清仓',
              url: 'https://www.xiaohongshu.com/explore/6bb222222222222222222222',
              coverUrl: 'http://ci.xiaohongshu.com/e.jpg',
              likes: 999,
              type: '图文',
              noteType: 'image',
              author: '清仓店',
              keyword: '勃艮第红手机壳',
            },
          ],
        };
      }
      return {
        ok: true,
        keyword: '手机壳18promax',
        keywords: ['手机壳18promax'],
        scannedCount: 53,
        candidates: [{ noteId: '6adcb36100000000330207ae', title: '重复', url: 'https://www.xiaohongshu.com/explore/6adcb36100000000330207ae', likes: 5422, type: '图文', noteType: 'image' }],
      };
    }
    if (scriptName === 'fetch-viral-case.mjs') {
      assert.ok(cfg.uploadsDir, '须传入 uploadsDir 下载本地素材');
      if (/6adcb361/.test(cfg.url)) {
        assert.ok(String(cfg.url).includes('xsec_token=TOKEN_A'), '应带上千帆卡片的 xsec_token 打开详情');
        return {
          ok: true,
          platform: 'xiaohongshu',
          url: 'https://www.xiaohongshu.com/explore/6adcb36100000000330207ae?xsec_token=TOKEN_A',
          title: '是的‼️买波漾壳还送防尘收纳袋哦～',
          body: '完整正文内容 勃艮第红',
          hashtags: ['话题A', '话题B'],
          author: 'Cherry壳作社',
          stats: { likes: '5425', collects: '1746', comments: '633', shares: '765' },
          refStats: '小红书 · 赞 5425 / 藏 1746 / 评 633 / 转 765',
          comments: ['评论1', '评论2'],
          images: ['case_xhs_1_1.jpg', 'case_xhs_1_2.jpg'],
          liveMedia: [
            { image: 'case_xhs_1_1.jpg', video: 'case_xhs_1_1_live.mp4', isLive: true },
            { image: 'case_xhs_1_2.jpg', video: 'case_xhs_1_2_live.mp4', isLive: true },
          ],
          hasLivePhoto: true,
          imageUrl: 'case_xhs_1_1.jpg',
        };
      }
      if (/6aa7783c/.test(cfg.url)) {
        // 静态图文（首图不是实况）
        return {
          ok: true,
          platform: 'xiaohongshu',
          url: cfg.url,
          title: '静态首图图文',
          body: '静态正文',
          hashtags: ['话题D'],
          author: '希希小柚子',
          stats: { likes: '4125', collects: '900', comments: '120', shares: '66' },
          images: ['case_xhs_3_1.jpg'],
          liveMedia: [{ image: 'case_xhs_3_1.jpg', video: '', isLive: false }],
          hasLivePhoto: false,
          imageUrl: 'case_xhs_3_1.jpg',
        };
      }
      if (/6bb111111111111111111111/.test(cfg.url)) {
        // 首图实况，但内容不是当前卖点颜色（粉紫）
        return {
          ok: true,
          platform: 'xiaohongshu',
          url: cfg.url,
          title: '粉紫搭配高级住了～',
          body: '粉紫色也好看',
          hashtags: ['粉紫'],
          author: '猫壳儿Moker',
          stats: { likes: '1187', collects: '500', comments: '80', shares: '40' },
          images: ['case_xhs_4_1.jpg'],
          liveMedia: [{ image: 'case_xhs_4_1.jpg', video: 'case_xhs_4_1_live.mp4', isLive: true }],
          hasLivePhoto: true,
          imageUrl: 'case_xhs_4_1.jpg',
        };
      }
      if (/6bb222222222222222222222/.test(cfg.url)) {
        // 卖点匹配但属于清仓/9.9 促销爆款
        return {
          ok: true,
          platform: 'xiaohongshu',
          url: cfg.url,
          title: '勃艮第红手机壳9.9清仓',
          body: '勃艮第红清仓价',
          hashtags: ['勃艮第红'],
          author: '清仓店',
          stats: { likes: '999', collects: '300', comments: '60', shares: '20' },
          images: ['case_xhs_5_1.jpg'],
          liveMedia: [{ image: 'case_xhs_5_1.jpg', video: 'case_xhs_5_1_live.mp4', isLive: true }],
          hasLivePhoto: true,
          imageUrl: 'case_xhs_5_1.jpg',
        };
      }
      throw new Error('unexpected detail url ' + cfg.url);
    }
    throw new Error(`unexpected script ${scriptName}`);
  });

  store.mutate((st) => { if (st.baseProfiles[0]) st.baseProfiles[0].sellingPoints = ['勃艮第红']; });
  const res = await runner.patrolXhsCases({ minLikes: 100 });
  assert.equal(res.ok, true);
  assert.equal(res.addedCount, 1, '只有首图为实况且匹配卖点的图文应被收录');
  assert.equal(res.visualMatchedCount, 1);
  assert.equal(res.detailFetchedCount, 4, '视频卡片不进详情，其余四条都调了 fetch-viral-case');
  assert.deepEqual(res.skipped, { video: 1, detailFailed: 0, notLiveFirst: 1, visualMismatch: 1, promo: 1 });
  assert.equal(calls.filter((c) => c.scriptName === 'fetch-viral-case.mjs').length, 4, '视频卡片不进详情，其余四条调 fetch-viral-case');
  const patrolCall = calls.find((c) => c.scriptName === 'xhs-patrol.mjs');
  assert.deepEqual(patrolCall.cfg.sellingPoints, ['勃艮第红'], '应把当前商品卖点传给巡检脚本');
  assert.equal(patrolCall.cfg.maxKeywords, 6, '双路宽召回默认 6 个热词');
  assert.equal(patrolCall.cfg.notesPerKeyword, 3, '每词默认取 3 条');
  assert.equal(patrolCall.cfg.limit, 18, '卡片候选上限默认 18');
  assert.equal(patrolCall.cfg.minLikes, 100);

  const refs = store.read().viralRefs.filter((v) => v.patrolStatus === 'candidate');
  assert.equal(refs.length, 1);
  const first = refs.find((v) => v.noteId === '6adcb36100000000330207ae');
  assert.ok(first, '巡检候选应按 noteId 落库');
  assert.equal(first.detailFetched, true);
  assert.equal(first.title, '是的‼️买波漾壳还送防尘收纳袋哦～');
  assert.ok(first.body.includes('完整正文'));
  assert.deepEqual(first.hashtags, ['话题A', '话题B']);
  assert.deepEqual(first.images, ['case_xhs_1_1.jpg', 'case_xhs_1_2.jpg']);
  assert.equal(first.liveMedia[0].video, 'case_xhs_1_1_live.mp4');
  assert.equal(first.hasLivePhoto, true);
  assert.equal(first.firstImageLive, true);
  assert.equal(first.noteType, 'image');
  assert.ok(first.visualColorMatch >= 55, '通过视觉/文本卖点核验');
  assert.ok(first.qualityScore > 0, '应带综合质量分');
  assert.equal(first.imageUrl, 'case_xhs_1_1.jpg');
  assert.equal(first.stats.collects, '1746');
  assert.equal(first.stats.comments, '633');
  assert.equal(first.stats.shares, '765');
  assert.deepEqual(first.comments, ['评论1', '评论2']);
  assert.equal(first.keyword, '手机壳18promax');
  assert.ok(first.tags.includes('实况图') && first.tags.includes('高赞商品笔记'));
  assert.ok(!refs.some((v) => v.noteId === '6acbbba4000000001500c78a'), '视频笔记不得收录');
  assert.ok(!refs.some((v) => v.noteId === '6aa7783c00000000110351e0'), '首图非实况图文不得收录');
  assert.ok(!refs.some((v) => v.noteId === '6bb111111111111111111111'), '视觉/卖点核验不匹配图文不得收录');
  assert.ok(!refs.some((v) => v.noteId === '6bb222222222222222222222'), '清仓/9.9 促销爆款不得收录');

  const feed = store.read().autopilot.feed || [];
  assert.ok(feed.some((f) => String(f.msg || '').includes('巡检') && String(f.msg || '').includes('新增 1 条')), '巡检结果应写入首页动态 feed');

  const res2 = await runner.patrolXhsCases({ minLikes: 100 });
  assert.equal(res2.addedCount, 0, '同一 noteId 重复巡检应去重');
});

test('巡检首图视觉核验对齐复刻窗口 DSH 调用方式（WebP 真实字节嗅探 + 推理模型 maxTokens 在 prepareCall 内定稿）', async () => {
  const seen = [];
  const strictDshCtx = {
    get(key) {
      if (key === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'xdpool', model: 'deepseek-v4.1-flash' }) };
      }
      if (key === 'attachments') {
        return {
          // 模拟 DSH LocalAttachmentStore.saveImage：声明类型必须与真实字节一致
          saveImage: async ({ data, mediaType }) => {
            const isWebp = data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
            const isJpeg = data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
            if ((mediaType === 'image/jpeg' && isWebp) || (mediaType === 'image/webp' && isJpeg)) {
              throw new Error('Declared image type does not match its bytes.');
            }
            return { attachmentId: 'att_cover_webp_1', mediaType, bytes: data.length, width: 800, height: 1000 };
          },
        };
      }
      if (key === 'llm') {
        return {
          prepareCall: async (reqCfg, _signal, configure) => {
            const controls = configure({ maxTokens: reqCfg.maxTokens }, {
              id: 'deepseek-v4.1-flash',
              maxTokens: 128000,
              inputModalities: ['text', 'image'],
              reasoning: { supports: true, efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
            });
            const resolved = { ...reqCfg, ...controls };
            seen.push({ prepared: resolved });
            return {
              config: resolved,
              async *stream(options) {
                // 模拟 DSH prepareCall().stream：配置与 resolvedConfig 不一致即抛 INVALID_PREPARED_CALL
                if (
                  options.provider !== resolved.provider
                  || options.model !== resolved.model
                  || options.maxTokens !== resolved.maxTokens
                  || options.reasoningEffort !== resolved.reasoningEffort
                ) {
                  throw new Error('prepared LLM call config changed before adapter dispatch');
                }
                seen.push({ streamed: { ...options } });
                yield { type: 'text-delta', text: JSON.stringify({ colorMatch: 86, clarity: 82, styleScore: 78, promoBadge: false, hasOtherColor: false, reason: '酒红主色清晰' }) };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            };
          },
        };
      }
      return null;
    },
  };

  const env = makeEnv(async (scriptName, cfg) => {
    if (scriptName === 'xhs-patrol.mjs') {
      return {
        ok: true,
        keyword: '勃艮第红手机壳',
        keywords: ['勃艮第红手机壳'],
        scannedCount: 1,
        sellingTerms: ['勃艮第红'],
        candidates: [{
          noteId: '6adcb36100000000330207ae',
          title: '勃艮第红手机壳首图实况',
          url: 'https://www.xiaohongshu.com/explore/6adcb36100000000330207ae',
          likes: 1200,
          type: '图文',
          noteType: 'image',
          keyword: '勃艮第红手机壳',
        }],
      };
    }
    if (scriptName === 'fetch-viral-case.mjs') {
      return {
        ok: true,
        platform: 'xiaohongshu',
        url: cfg.url,
        title: '勃艮第红手机壳首图实况',
        body: '勃艮第红实拍正文',
        hashtags: ['勃艮第红'],
        author: '实拍博主',
        stats: { likes: '1200', collects: '400', comments: '60', shares: '30' },
        images: ['case_webp_cover_1.jpg'],
        liveMedia: [{ image: 'case_webp_cover_1.jpg', video: 'case_webp_cover_1_live.mp4', isLive: true }],
        hasLivePhoto: true,
        imageUrl: 'case_webp_cover_1.jpg',
      };
    }
    throw new Error(`unexpected script ${scriptName}`);
  }, { getDshCtx: () => strictDshCtx });

  env.store.ensureDirs();
  // 小红书 CDN 实际返回 WebP 字节，但下载落盘文件名是 .jpg
  const webpBuf = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 '), Buffer.alloc(20)]);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'case_webp_cover_1.jpg'), webpBuf);
  env.store.mutate((st) => { if (st.baseProfiles[0]) st.baseProfiles[0].sellingPoints = ['勃艮第红']; });

  const patrol = await env.runner.patrolXhsCases({ minLikes: 100, finalLimit: 1 });
  assert.equal(patrol.ok, true);
  assert.equal(patrol.addedCount, 1);
  const added = env.store.read().viralRefs.find((v) => v.noteId === '6adcb36100000000330207ae');
  assert.ok(added, '巡检候选应落库');
  assert.equal(added.visualSource, 'llm', '有 DSH 宿主时必须真实走视觉大模型，不得静默降级本地');
  assert.equal(added.visualLlmSkip, '', '视觉大模型不得因附件格式或调用配置被跳过');
  assert.equal(added.visualColorMatch, 86);
  assert.ok(String(added.visualReason || '').includes('酒红'));

  const prep = seen.find((x) => x.prepared);
  const streamed = seen.find((x) => x.streamed);
  assert.ok(prep && streamed, '应真实调用 prepareCall 与 stream');
  assert.equal(prep.prepared.maxTokens, 12288, '低 maxTokens 视觉请求须在 prepareCall 内自动提额至推理思考预算');
  assert.equal(prep.prepared.reasoningEffort, 'low', 'auto + 轻量档应沿用模型最低思考档（与复刻窗口文案生成一致）');
  assert.equal(streamed.streamed.maxTokens, prep.prepared.maxTokens, 'stream 传入配置必须与 prepareCall 解析结果逐字段一致');
  const parts = streamed.streamed.messages[0].content;
  assert.equal(parts[0].type, 'image');
  assert.equal(parts[0].attachment.mediaType, 'image/webp', '.jpg 扩展名 + WebP 字节必须按真实字节声明 image/webp');
});

test('runner 执行期硬锁复检：派发后改价/改标题/注入7天重复标题均拒绝外呼', async () => {
  const scriptCalls = [];
  const env = makeEnv(async (scriptName) => {
    scriptCalls.push(scriptName);
    return { ok: true, douyinProductId: '3899999999999999999' };
  });

  // 1) 派发后改价低于底价
  const t1 = env.service.dispatchTask({ command: 'publish_product', contextRefs: { queueIds: ['q_001'] } });
  env.store.mutate((st) => { st.queue.find((q) => q.id === 'q_001').price = 9.9; });
  const r1 = await env.runner.executeTask(t1.taskId);
  assert.equal(r1.status, 'failed');
  assert.ok(r1.error.includes('底价') || r1.error.includes('价格底线'), `应提示底价拦截，实际：${r1.error}`);
  assert.equal(scriptCalls.length, 0, '价格底线拦截后严禁调用发布脚本');
  assert.equal(env.store.read().queue.find((q) => q.id === 'q_001').publishStatus, 'failed');
  assert.equal(env.store.read().raceMetrics.some((r) => r.itemId === 'q_001'), false, '执行期硬锁拦截后严禁写入赛马榜');

  // 2) 派发后注入违禁词（发布队列门槛复检）
  const t2 = env.service.dispatchTask({ command: 'publish_product', contextRefs: { queueIds: ['q_002'] } });
  env.store.mutate((st) => { st.queue.find((q) => q.id === 'q_002').title = '全网第一磁吸透明壳 MagSafe强磁超薄裸机手感'; });
  const r2 = await env.runner.executeTask(t2.taskId);
  assert.equal(r2.status, 'failed');
  assert.ok(/违禁|红线|BANNED/i.test(r2.error), `应提示违禁词拦截，实际：${r2.error}`);
  assert.equal(scriptCalls.length, 0, '违禁词拦截后严禁调用发布脚本');

  // 3) 派发后赛马榜出现 7 天内同标题已发布作品
  const t3 = env.service.dispatchTask({ command: 'publish_product', contextRefs: { queueIds: ['q_003'] } });
  const q3 = env.store.read().queue.find((q) => q.id === 'q_003');
  env.store.mutate((st) => {
    st.raceMetrics.push({
      id: 'race_dup_runtime',
      contentType: 'card',
      itemId: 'q_seed_dup_runtime',
      baseProfileId: 'bp1',
      douyinProductId: '3899888777666555444',
      title: q3.title,
      status: '观察中',
      exposure: 200,
      orders: 0,
      daysZeroExposure: 0,
      updatedAt: new Date().toISOString(),
    });
  });
  const r3 = await env.runner.executeTask(t3.taskId);
  assert.equal(r3.status, 'failed');
  assert.ok(r3.error.includes('7 天发布查重拦截'), `应提示 7 天查重拦截，实际：${r3.error}`);
  assert.equal(scriptCalls.length, 0, '7 天查重拦截后严禁调用发布脚本');
});

test('runner 执行期防误删硬锁复检：派发后赛马数据变为有曝光时拒绝调用下架脚本', async () => {
  const calls = [];
  const env = makeEnv(async (scriptName) => {
    calls.push(scriptName);
    return { ok: true, verified: true, statusText: '已下架', proofImage: 'proof_should_not_exist.png' };
  });
  const saved = env.service.saveGeneratedCard({
    profile: { parentId: 'bp1', mainImages: ['002.jpg'] },
    queueItem: {
      title: '适用iPhone18ProMax高透测试壳 执行期防误删复检款',
      skuBind: '高透经典版',
      price: 19.9,
      image: '002.jpg',
    },
  });
  env.service.updatePublishStatus({
    items: [{ queueId: saved.queueId, status: 'published', douyinProductId: '3899112233445566779' }],
  });
  const race = env.store.read().raceMetrics.find((r) => r.itemId === saved.queueId);
  assert.ok(race);
  const task = env.service.dispatchTask({
    command: 'delist_product',
    contextRefs: { raceIds: [race.id], manualSingle: true },
  });
  env.store.mutate((st) => {
    const row = st.raceMetrics.find((r) => r.id === race.id);
    row.exposure = 180;
  });
  const done = await env.runner.executeTask(task.taskId);
  assert.equal(done.status, 'failed');
  assert.ok(done.error.includes('防误删硬锁拦截'), `应提示防误删硬锁拦截，实际：${done.error}`);
  assert.equal(calls.length, 0, '防误删硬锁拦截后严禁调用清理脚本');
  assert.notEqual(env.store.read().raceMetrics.find((r) => r.id === race.id).status, '已下架');
});

test('runner 发布/上架结果必须带回真实外部 ID：脚本未返回 ID 或仅占位 ID 时拒绝标记已发布', async () => {
  // 商品卡：空 ID
  {
    const env = makeEnv(async () => ({ ok: true }));
    const task = env.service.dispatchTask({ command: 'publish_product', contextRefs: { queueIds: ['q_001'] } });
    const done = await env.runner.executeTask(task.taskId);
    assert.equal(done.status, 'failed');
    assert.ok(done.error.includes('真实商品 ID'), done.error);
    assert.equal(env.store.read().queue.find((q) => q.id === 'q_001').publishStatus, 'failed');
    assert.equal(env.store.read().raceMetrics.some((r) => r.itemId === 'q_001'), false, '缺真实 ID 时严禁写入赛马榜');
  }
  // 带货视频：占位 ID
  {
    const FAKE_MP4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64, 0x71)]);
    const env = makeEnv(async () => ({ ok: true, douyinVideoId: 'dy_vid_placeholder' }));
    const savedVid = env.store.saveUploadedVideo('no_id_vid.mp4', FAKE_MP4);
    const bp1 = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
    env.service.upsertProfile({ ...bp1, publishStatus: 'published', douyinProductId: '379012776055131379' });
    const saved = env.service.saveGeneratedVideo({
      video: {
        baseProfileId: 'bp1',
        douyinProductId: '379012776055131379',
        title: '无真实ID视频拦截测试开箱款',
        body: '真实开箱实测',
        hashtags: ['开箱实测'],
        videoFile: savedVid,
        coverImage: '001.jpg',
      },
    });
    const task = env.service.dispatchTask({ command: 'publish_product', contextRefs: { queueIds: [saved.queueId] } });
    const done = await env.runner.executeTask(task.taskId);
    assert.equal(done.status, 'failed');
    assert.ok(done.error.includes('真实抖店视频 ID'), done.error);
    assert.equal(env.store.read().queue.find((q) => q.id === saved.queueId).publishStatus, 'failed');
    assert.equal(env.store.read().raceMetrics.some((r) => r.videoId === saved.video.id), false);
  }
  // 带货图文：占位 ID
  {
    const env = makeEnv(async () => ({ ok: true, douyinNoteId: 'dy_note_placeholder' }));
    const bp1 = env.store.read().baseProfiles.find((p) => p.id === 'bp1');
    env.service.upsertProfile({ ...bp1, publishStatus: 'published', douyinProductId: '379012776055131379' });
    const saved = env.service.saveGeneratedNote({
      note: {
        baseProfileId: 'bp1',
        douyinProductId: '379012776055131379',
        paradigm: '开箱实测',
        title: '无真实ID图文拦截测试开箱分享款',
        body: '真实开箱体验分享正文内容',
        hashtags: ['手机壳', '防摔手机壳'],
        images: ['001.jpg', '002.jpg', '003.jpg'],
      },
    });
    const task = env.service.dispatchTask({ command: 'publish_product', contextRefs: { queueIds: [saved.queueId] } });
    const done = await env.runner.executeTask(task.taskId);
    assert.equal(done.status, 'failed');
    assert.ok(done.error.includes('真实作品 ID'), done.error);
    assert.equal(env.store.read().queue.find((q) => q.id === saved.queueId).publishStatus, 'failed');
    const noteAfter = env.store.read().graphicNotes.find((n) => n.id === saved.note.id);
    assert.notEqual(noteAfter.publishStatus, 'published');
    assert.equal(env.store.read().raceMetrics.some((r) => r.noteId === saved.note.id), false);
  }
  // MCP 回写同样拒绝空 ID / 占位 ID 标记已发布
  {
    const env = makeEnv();
    assert.throws(
      () => env.service.updatePublishStatus({ items: [{ queueId: 'q_001', status: 'published' }] }),
      (err) => err.code === 'PUBLISH_UNVERIFIED',
    );
    assert.throws(
      () => env.service.updatePublishStatus({ items: [{ queueId: 'q_001', status: 'published', douyinProductId: 'xhs_prod_fake' }] }),
      (err) => err.code === 'PUBLISH_UNVERIFIED',
    );
  }
});

test('发布脚本防占位与假成功回归：缺真实 ID/成功回执必须 ok:false 且无占位符兜底', () => {
  const vid = readScriptSource('douyin-video-publish.mjs');
  const note = readScriptSource('douyin-note-publish.mjs');
  const xhsProd = readScriptSource('xhs-product-publish.mjs');
  const dyProd = readScriptSource('douyin-publish.mjs');
  for (const src of [vid, note, xhsProd, dyProd]) {
    assert.equal(/`dy_vid_|`dy_note_|`xhs_prod_|`xhs_ark_/.test(src), false, '发布脚本严禁生成占位 ID 兜底');
  }
  assert.ok(
    vid.includes('PUBLISH_NOT_CONFIRMED') && vid.includes('PUBLISH_VALIDATION_FAILED') && vid.includes('if (!capturedVideoId || !(apiSucceeded || sawSuccessToast))'),
    '抖店视频发布须同时校验真实视频 ID 与成功回执',
  );
  assert.ok(
    note.includes('PUBLISH_NOT_CONFIRMED') && note.includes('if (!capturedNoteId || !(apiSucceeded || sawSuccessToast))'),
    '抖店图文发布须同时校验真实图文 ID 与成功回执，弹窗关闭不得视为成功',
  );
  assert.ok(
    xhsProd.includes('PUBLISH_NOT_CONFIRMED') && xhsProd.includes('PUBLISH_UNVERIFIED') && !xhsProd.includes("!url.includes('/good/create')"),
    '小红书商品上架须校验成功回执与真实商品 ID，跳离创建页不得直接视为成功',
  );
  assert.ok(dyProd.includes('PUBLISH_UNVERIFIED'), '抖店商品上架未捕获到真实新商品 ID 时必须返回 ok:false');
});

test('全渠道数据同步按平台分流：小红书图文走 xhs-metrics.mjs，不再把 xhsNoteId 误送抖店罗盘脚本', async () => {
  const called = [];
  const env = makeEnv(async (scriptName) => {
    called.push(scriptName);
    if (scriptName === 'douyin-note-metrics.mjs') {
      return {
        ok: true,
        records: [{ contentType: 'note', douyinNoteId: '7719988776655449999', exposure: 320, clicks: 12, orders: 1 }],
      };
    }
    if (scriptName === 'xhs-metrics.mjs') {
      return {
        ok: true,
        platform: 'xhs',
        records: [{
          contentType: 'note',
          platform: 'xhs',
          xhsNoteId: '6ac88800000000001b009999',
          douyinNoteId: '6ac88800000000001b009999',
          title: '小红书测试图文',
          exposure: 880,
          clicks: 46,
          likes: 18,
          orders: 2,
        }],
      };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });
  env.store.mutate((s) => {
    s.raceMetrics = [
      {
        id: 'r_dy_note_sync',
        contentType: 'note',
        baseProfileId: 'bp1',
        douyinNoteId: '7719988776655449999',
        title: '抖音测试图文',
        status: '观察中',
        exposure: 0,
        clicks: 0,
        orders: 0,
        gmv: 0,
      },
      {
        id: 'r_xhs_note_sync',
        contentType: 'note',
        platform: 'xhs',
        baseProfileId: 'bp1',
        xhsNoteId: '6ac88800000000001b009999',
        douyinNoteId: '6ac88800000000001b009999',
        title: '小红书测试图文',
        status: '观察中',
        exposure: 0,
        clicks: 0,
        orders: 0,
        gmv: 0,
      },
    ];
  });
  const task = env.service.dispatchTask({ command: 'fetch_metrics', contextRefs: { contentType: 'note' } });
  const done = await env.runner.executeTask(task.taskId);
  assert.equal(done.status, 'done');
  assert.ok(called.includes('douyin-note-metrics.mjs'));
  assert.ok(called.includes('xhs-metrics.mjs'), '含小红书在投图文时必须路由 xhs-metrics.mjs');
  const st = env.store.read();
  const dyRow = st.raceMetrics.find((r) => r.id === 'r_dy_note_sync');
  const xhsRow = st.raceMetrics.find((r) => r.id === 'r_xhs_note_sync');
  assert.equal(dyRow.exposure, 320);
  assert.equal(xhsRow.exposure, 880, '小红书图文曝光须由 xhs-metrics.mjs 回写');
  assert.equal(xhsRow.platform, 'xhs');
  const dySyncCfg = called.filter(Boolean);
  assert.ok(dySyncCfg.includes('douyin-note-metrics.mjs'));
});

test('小红书取数接口全部未命中（api_failed）不得静默 done；发布脚本补齐 XHR 监听与双回执等待', async () => {
  const env = makeEnv(async (scriptName) => {
    if (scriptName === 'xhs-metrics.mjs') {
      return { ok: true, platform: 'xhs', noteCountHint: 'api_failed', noteErrors: ['列表接口 HTTP 500'], records: [] };
    }
    throw new Error(`unexpected script ${scriptName}`);
  });
  const task = env.service.dispatchTask({
    command: 'fetch_metrics',
    contextRefs: { contentType: 'note', platform: 'xhs' },
  });
  const done = await env.runner.executeTask(task.taskId);
  assert.equal(done.status, 'failed', '接口全挂不得静默标记完成');
  assert.ok(done.error.includes('接口未命中'), done.error);

  const noteSrc = readScriptSource('douyin-note-publish.mjs');
  const vidSrc = readScriptSource('douyin-video-publish.mjs');
  assert.ok(noteSrc.includes('XMLHttpRequest.prototype.open') && vidSrc.includes('XMLHttpRequest.prototype.open'), '图文/视频发布脚本须同时监听 XHR 与 fetch 响应');
  assert.ok(noteSrc.includes('if (capturedNoteId && (apiSucceeded || sawSuccessToast))'), '图文发布需同时拿到真实ID与成功回执才结束轮询，防止只有 toast 提前中断');
});

test('手机端发布回执「我已发布，下一篇」：队列转 pending_claim 并自动触发小红书增量取数', async () => {
  const { ensureMobilePublishServer, renderMobilePublishPage } = await import('../core/mobile-publish.mjs');
  const env = makeEnv(async () => ({ ok: true }));
  const noteObj = {
    id: 'note_mobile_done_1',
    contentType: 'note',
    noteType: 'organic',
    baseProfileId: 'bp1',
    title: '手机回执测试待认领图文',
    body: '测试正文内容',
    hashtags: ['手机壳'],
    images: ['001.jpg', '002.jpg', '003.jpg'],
    publishStatus: 'ready',
  };
  env.store.mutate((st) => {
    st.graphicNotes.push(noteObj);
    st.queue.push({
      id: 'q_mobile_done_1',
      contentType: 'note',
      noteId: noteObj.id,
      baseProfileId: 'bp1',
      title: noteObj.title,
      image: '001.jpg',
      publishStatus: 'ready',
      qcPassed: true,
      checked: true,
    });
  });
  const pageHtml = renderMobilePublishPage(noteObj, 'xhs', { baseOrigin: 'http://192.168.3.10:18932' });
  assert.ok(pageHtml.includes('id="doneBtn"') && pageHtml.includes('/published?platform='), '手机发布页须提供「我已发布，下一篇」回执按钮与回执接口');

  const syncStarted = [];
  const fakeRunner = { startTaskAsync: (taskId) => { syncStarted.push(taskId); } };
  const { port } = await ensureMobilePublishServer(env.store, { service: env.service, runner: fakeRunner });
  const postDone = () => fetch(`http://127.0.0.1:${port}/p/${encodeURIComponent(noteObj.id)}/published?platform=xhs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'xhs' }),
  }).then(async (res) => ({ status: res.status, json: await res.json() }));

  const first = await postDone();
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.data.triggeredSync, true, '小红书回执后须自动触发一次增量取数');
  assert.equal(syncStarted.length, 1);
  const stAfter = env.store.read();
  const noteAfter = stAfter.graphicNotes.find((n) => n.id === noteObj.id);
  assert.ok(noteAfter.mobilePublishedAt && noteAfter.mobilePublishedPlatform === 'xhs');
  const qAfter = stAfter.queue.find((q) => q.id === 'q_mobile_done_1');
  assert.equal(qAfter.publishStatus, 'pending_claim', '回执仅标待认领，不得伪造已发布 ID');
  assert.equal(qAfter.platform, 'xhs');
  const syncTask = stAfter.tasks.find((t) => t.taskId === syncStarted[0]);
  assert.ok(syncTask && syncTask.command === 'fetch_metrics');
  assert.equal(syncTask.contextRefs.platform, 'xhs');
  assert.equal(syncTask.contextRefs.contentType, 'note');

  const dailyRes = await fetch(`http://127.0.0.1:${port}/daily`);
  const dailyHtml = await dailyRes.text();
  assert.equal(dailyHtml.includes('手机回执测试待认领图文'), false, '待认领条目不得再出现在今日待发清单重复发布');

  const second = await postDone();
  assert.equal(second.status, 200);
  assert.equal(second.json.data.triggeredSync, false, '已有活跃小红书取数任务时不得重复派发');
  assert.equal(syncStarted.length, 1);
});

test('发布前质量与商品承接预检：队列 QC 与执行期双重拦截缺图/缺实况/已下架/底价异常', async () => {
  const calls = [];
  const env = makeEnv(async (scriptName) => {
    calls.push(scriptName);
    return { ok: true, douyinNoteId: '7799000000000008888' };
  });
  env.store.mutate((st) => {
    const bp = st.baseProfiles.find((p) => p.id === 'bp1');
    bp.publishStatus = 'published';
    bp.douyinProductId = '3857000000000000001';
    bp.minPrice = 15;
    const mkNote = (suffix, overrides = {}) => ({
      id: `note_pf_${suffix}`,
      contentType: 'note',
      noteType: 'organic',
      baseProfileId: 'bp1',
      title: `预检样例${suffix}标题文字`,
      body: '测试正文内容',
      hashtags: ['手机壳'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
      publishStatus: 'unpublished',
      ...overrides,
    });
    st.graphicNotes.push(
      mkNote('img'),
      mkNote('live'),
      mkNote('delisted'),
      mkNote('minprice'),
      mkNote('ok'),
    );
    for (const s of ['img', 'live', 'delisted', 'minprice', 'ok']) {
      st.queue.push({
        id: `q_pf_${s}`,
        contentType: 'note',
        noteType: 'organic',
        noteId: `note_pf_${s}`,
        baseProfileId: 'bp1',
        title: `预检样例${s}标题文字`,
        image: '001.jpg',
        publishStatus: 'ready',
        qcPassed: true,
        checked: true,
      });
    }
    st.queue.push({
      id: 'q_pf_claim',
      contentType: 'note',
      noteType: 'organic',
      noteId: 'note_pf_ok',
      baseProfileId: 'bp1',
      title: '预检待认领样例标题',
      image: '001.jpg',
      publishStatus: 'pending_claim',
      qcPassed: true,
      checked: false,
    });
  });

  // 1) 队列 QC 轻量预检：缺首图 / 缺实况媒体拦截；pending_claim 保留不误判
  env.store.mutate((st) => {
    const nImg = st.graphicNotes.find((n) => n.id === 'note_pf_img');
    nImg.images = ['missing_pf_001.jpg'];
    st.queue.find((q) => q.id === 'q_pf_img').image = 'missing_pf_001.jpg';
    const nLive = st.graphicNotes.find((n) => n.id === 'note_pf_live');
    nLive.hasLivePhoto = true;
    nLive.liveMedia = [];
  });
  let full = env.service.getFullState();
  assert.equal(full.queue.find((q) => q.id === 'q_pf_img').qcPassed, false);
  assert.ok(full.queue.find((q) => q.id === 'q_pf_img').qcError.includes('首图文件不存在'));
  assert.equal(full.queue.find((q) => q.id === 'q_pf_live').qcPassed, false);
  assert.ok(full.queue.find((q) => q.id === 'q_pf_live').qcError.includes('实况媒体素材'));
  assert.equal(full.queue.find((q) => q.id === 'q_pf_claim').publishStatus, 'pending_claim');
  assert.equal(full.queue.find((q) => q.id === 'q_pf_ok').qcPassed, true);

  // 2) 关联商品已下架 / 底价异常均被队列 QC 拦截
  env.store.mutate((st) => { st.baseProfiles.find((p) => p.id === 'bp1').publishStatus = 'delisted'; });
  full = env.service.getFullState();
  assert.equal(full.queue.find((q) => q.id === 'q_pf_ok').qcPassed, false);
  assert.ok(full.queue.find((q) => q.id === 'q_pf_ok').qcError.includes('已下架'));
  env.store.mutate((st) => {
    const bp = st.baseProfiles.find((p) => p.id === 'bp1');
    bp.publishStatus = 'published';
    bp.minPrice = 0;
  });
  full = env.service.getFullState();
  assert.equal(full.queue.find((q) => q.id === 'q_pf_ok').qcPassed, false);
  assert.ok(full.queue.find((q) => q.id === 'q_pf_ok').qcError.includes('底价配置异常'));

  // 恢复正常后派发任务，再在派发后篡改状态验证执行期复检
  env.store.mutate((st) => {
    const bp = st.baseProfiles.find((p) => p.id === 'bp1');
    bp.publishStatus = 'published';
    bp.minPrice = 15;
    const nImg = st.graphicNotes.find((n) => n.id === 'note_pf_img');
    nImg.images = ['001.jpg', '002.jpg', '003.jpg'];
    st.queue.find((q) => q.id === 'q_pf_img').image = '001.jpg';
    const nLive = st.graphicNotes.find((n) => n.id === 'note_pf_live');
    nLive.hasLivePhoto = false;
    nLive.liveMedia = [];
  });
  env.service.getFullState();
  const mkPublishTask = (qid) => env.service.dispatchTask({
    command: 'publish_product',
    prompt: `预检测试 ${qid}`,
    contextRefs: { queueIds: [qid] },
  });
  const tImg = mkPublishTask('q_pf_img');
  const tLive = mkPublishTask('q_pf_live');
  const tDelisted = mkPublishTask('q_pf_delisted');
  const tMinPrice = mkPublishTask('q_pf_minprice');

  env.store.mutate((st) => {
    const nImg = st.graphicNotes.find((n) => n.id === 'note_pf_img');
    nImg.images = ['missing_after_dispatch.jpg'];
    st.queue.find((q) => q.id === 'q_pf_img').image = 'missing_after_dispatch.jpg';
    const nLive = st.graphicNotes.find((n) => n.id === 'note_pf_live');
    nLive.hasLivePhoto = true;
    nLive.liveMedia = [];
  });
  const rImg = await env.runner.executeTask(tImg.taskId);
  assert.equal(rImg.status, 'failed');
  assert.ok(rImg.error.includes('首图文件不存在'), rImg.error);
  const rLive = await env.runner.executeTask(tLive.taskId);
  assert.equal(rLive.status, 'failed');
  assert.ok(rLive.error.includes('实况媒体素材'), rLive.error);

  env.store.mutate((st) => { st.baseProfiles.find((p) => p.id === 'bp1').publishStatus = 'delisted'; });
  const rDelisted = await env.runner.executeTask(tDelisted.taskId);
  assert.equal(rDelisted.status, 'failed');
  assert.ok(rDelisted.error.includes('已下架'), rDelisted.error);

  env.store.mutate((st) => {
    const bp = st.baseProfiles.find((p) => p.id === 'bp1');
    bp.publishStatus = 'published';
    bp.minPrice = 0;
  });
  const rMinPrice = await env.runner.executeTask(tMinPrice.taskId);
  assert.equal(rMinPrice.status, 'failed');
  assert.ok(rMinPrice.error.includes('底价配置异常'), rMinPrice.error);
  assert.equal(calls.length, 0, '预检拦截后严禁调用任何发布脚本');
});

test('发布前视觉预检：DSH 视觉模型判穿帮时阻断发布且不调用发布脚本', async () => {
  const scriptCalls = [];
  const qaCtx = {
    get(key) {
      if (key === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek', model: 'vision-default' }) };
      }
      if (key === 'attachments') {
        return { saveImage: async () => ({ id: 'att_qa_1' }) };
      }
      if (key === 'llm') {
        return {
          prepareCall: async (reqCfg) => ({
            config: { ...reqCfg, model: 'vision-test' },
            stream: async function* () {
              yield { type: 'text-delta', text: JSON.stringify({ passed: false, score: 30, issues: ['镜头孔位不一致'], summary: '外观明显穿帮' }) };
              yield { type: 'finish', reason: { kind: 'stop' } };
            },
          }),
        };
      }
      return null;
    },
  };
  const env = makeEnv(async (scriptName) => {
    scriptCalls.push(scriptName);
    return { ok: true, douyinNoteId: '7799000000000007777' };
  }, { getDshCtx: () => qaCtx });
  env.store.mutate((st) => {
    const bp = st.baseProfiles.find((p) => p.id === 'bp1');
    bp.publishStatus = 'published';
    bp.douyinProductId = '3857000000000000002';
    st.graphicNotes.push({
      id: 'note_pf_visual',
      contentType: 'note',
      noteType: 'organic',
      baseProfileId: 'bp1',
      title: '视觉预检实况穿帮拦截测试篇',
      body: '测试正文内容',
      hashtags: ['手机壳'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
      hasLivePhoto: true,
      liveMedia: [{ image: '001.jpg', video: '', isLive: true }],
      publishStatus: 'unpublished',
    });
    st.queue.push({
      id: 'q_pf_visual',
      contentType: 'note',
      noteType: 'organic',
      noteId: 'note_pf_visual',
      baseProfileId: 'bp1',
      title: '视觉预检实况穿帮拦截测试篇',
      image: '001.jpg',
      publishStatus: 'ready',
      qcPassed: true,
      checked: true,
    });
  });
  env.service.getFullState();
  const task = env.service.dispatchTask({
    command: 'publish_product',
    prompt: '视觉预检测试',
    contextRefs: { queueIds: ['q_pf_visual'] },
  });
  const res = await env.runner.executeTask(task.taskId);
  assert.equal(res.status, 'failed');
  assert.ok(res.error.includes('视觉预检未通过') && res.error.includes('镜头孔位不一致'), res.error);
  assert.equal(scriptCalls.length, 0, '视觉预检未通过后严禁调用发布脚本');
  assert.equal(env.store.read().queue.find((q) => q.id === 'q_pf_visual').publishStatus, 'failed');
});

test('自动驾驶登录态：陈旧 waiting_auth 不误报，真实失效返回扫码/直达登录页并可确认已登录恢复', async () => {
  const { createHttpHandler } = await import('../core/http-handler.mjs');
  const env = makeEnv(async () => ({ ok: true }));
  const handler = createHttpHandler({ store: env.store, service: env.service, runner: env.runner });
  const callApi = async (method, route, bodyObj = null) => {
    let statusCode = 200;
    let body = '';
    const rawBody = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : null;
    const req = {
      method,
      url: `/ecom-autopilot${route}`,
      headers: rawBody ? { 'content-type': 'application/json' } : {},
      async *[Symbol.asyncIterator]() { if (rawBody) yield rawBody; },
    };
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { body += String(chunk || ''); },
    };
    await handler(req, res);
    return { statusCode, json: JSON.parse(body) };
  };
  const now = Date.now();
  const isoAgo = (ms) => new Date(now - ms).toISOString();

  // 1) 陈旧 waiting_auth（超过 30 分钟且之后有成功任务）不得误报登录失效
  env.store.mutate((st) => {
    st.tasks.unshift(
      {
        taskId: 't_stale_auth',
        command: 'generate_image',
        status: 'waiting_auth',
        updatedAt: isoAgo(3 * 86400000),
        authPrompt: { reason: '旧登录提示', authUrl: 'https://jimeng.jianying.com/ai-tool/generate/', authImage: 'auth_old.png' },
      },
      { taskId: 't_done_after', command: 'fetch_metrics', status: 'done', updatedAt: isoAgo(86400000) },
    );
  });
  const prevStale = await callApi('GET', '/autopilot/preview');
  assert.equal(prevStale.statusCode, 200);
  assert.equal(prevStale.json.data.actions.some((a) => a.type === 'wait_auth'), false, '陈旧 waiting_auth 不得让确认弹窗误报登录失效');
  const fullStale = env.service.getFullState();
  assert.equal(fullStale.tasks.find((t) => t.taskId === 't_stale_auth').status, 'failed', '陈旧等待任务在读模型里不得继续显示为待登录');
  assert.equal(fullStale.tasks.find((t) => t.taskId === 't_stale_auth').authPrompt, null);

  // 2) 真实新鲜 waiting_auth：预览须返回二维码/直达登录页/已登录刷新入口
  const freshAt = isoAgo(60 * 1000);
  env.store.mutate((st) => {
    st.tasks.unshift({
      taskId: 't_fresh_auth',
      command: 'publish_product',
      status: 'waiting_auth',
      updatedAt: freshAt,
      contextRefs: { publishPlatform: 'douyin' },
      authPrompt: {
        reason: '抖店需要扫码登录',
        authUrl: 'https://fxg.jinritemai.com/login/common',
        authImage: 'auth_qr_fresh.png',
        qrDetected: true,
        capturedAt: freshAt,
      },
    });
    st.queue.push({
      id: 'q_wait_auth_fresh',
      contentType: 'note',
      title: '等待登录的发布条目',
      image: '001.jpg',
      publishStatus: 'waiting_auth',
      qcPassed: true,
      checked: true,
    });
  });
  const prevFresh = await callApi('GET', '/autopilot/preview');
  const waitAct = prevFresh.json.data.actions.find((a) => a.type === 'wait_auth');
  assert.ok(waitAct && waitAct.auth, '真实登录失效时预览须返回 auth 登录信息');
  assert.equal(waitAct.auth.authUrl, 'https://fxg.jinritemai.com/login/common');
  assert.equal(waitAct.auth.authImage, 'auth_qr_fresh.png');
  assert.equal(waitAct.auth.qrDetected, true);
  assert.ok(
    Array.isArray(waitAct.auth.loginPages) && waitAct.auth.loginPages.some((p) => p.loginUrl),
    '须附带已启用平台的直达登录页链接',
  );

  // 3) 点击「已登录」：归档等待任务、释放等待中的队列项并恢复正常巡航预览
  const cleared = await callApi('POST', '/autopilot/auth-resolved', {});
  assert.equal(cleared.statusCode, 200);
  assert.ok(cleared.json.data.clearedTasks >= 1);
  const stAfter = env.store.read();
  assert.equal(stAfter.tasks.find((t) => t.taskId === 't_fresh_auth').status, 'failed');
  assert.equal(stAfter.queue.find((q) => q.id === 'q_wait_auth_fresh').publishStatus, 'ready');
  const prevRecovered = await callApi('GET', '/autopilot/preview');
  assert.equal(prevRecovered.json.data.actions.some((a) => a.type === 'wait_auth'), false, '确认已登录后预览不得再提示登录失效');

  // 4) 前端防回归：确认弹窗内嵌登录二维码/登录页链接/已登录按钮；首页登录待办直达扫码页
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes('id="eaApAuthResolvedBtn"')
      && clientSrc.includes('/autopilot/auth-resolved')
      && clientSrc.includes('去登录 ↗')
      && clientSrc.includes('au.loginPages')
      && clientSrc.includes('登录二维码截图')
      && clientSrc.includes('id="eaDashAuthLoginBtn"')
      && clientSrc.includes('data-open-task-session="\' + esc(authTask0.taskId) + \'"'),
    '登录失效交互须提供直达扫码登录页/平台登录链接与「已登录」一键刷新恢复',
  );
});

test('P0 RSI 信号修正：缺指标待同步 + 代理互动阈值 + 动作按组合聚合去噪 + 未关联/孤儿剔除', async () => {
  const { evaluateGpmVerdict } = await import('../core/gpm-loop.mjs');
  const base = { baselineGpm: 0 };
  const syncedAt = new Date().toISOString();

  // 1) 缺指标状态：全 0 且未同步 -> 待同步，不判输/待改图
  const missing = evaluateGpmVerdict({ exposure: 0, browse: 0, clicks: 0, orders: 0, daysOnline: 3 }, base);
  assert.equal(missing.verdict, 'sync_pending');
  assert.equal(missing.dataAvailable, false);
  assert.equal(missing.action, 'sync_metrics');
  const syncedZero = evaluateGpmVerdict({ exposure: 0, browse: 0, clicks: 0, orders: 0, daysOnline: 3, metricsSyncedAt: syncedAt }, base);
  assert.equal(syncedZero.verdict, 'lose', '已同步且确认 0 触达的作品 T+3 仍应正常判输');

  // 2) 小红书 browse 代理通量阈值：528 观看 3 赞 0 点击不得叫“追爆款”
  const weakProxy = evaluateGpmVerdict({ platform: 'xhs', exposure: 0, browse: 528, clicks: 0, likes: 3, saves: 0, orders: 0, daysOnline: 1, metricsSyncedAt: syncedAt }, base);
  assert.notEqual(weakProxy.trafficSignal, 'has_traffic');
  assert.notEqual(weakProxy.action, 'chase_variant');
  const strongProxy = evaluateGpmVerdict({ platform: 'xhs', exposure: 0, browse: 528, clicks: 0, likes: 12, saves: 3, orders: 0, daysOnline: 1, metricsSyncedAt: syncedAt }, base);
  assert.equal(strongProxy.trafficSignal, 'has_traffic', '高互动率代理流量才可触发有流量信号');

  const env = makeEnv(async () => ({ ok: true }));
  const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
  env.store.mutate((st) => {
    const mkNote = (id, title, pid = 'bp1', xhsNoteId = '') => ({
      id, contentType: 'note', baseProfileId: pid, title, body: '正文', hashtags: [],
      images: ['001.jpg', '002.jpg', '003.jpg'], publishStatus: 'published',
      platform: 'xhs', ...(xhsNoteId ? { xhsNoteId } : {}), publishedAt: daysAgo(3),
    });
    st.graphicNotes.push(
      mkNote('note_chase_a', '赢家A1', 'bp1', 'x1'),
      mkNote('note_chase_b', '赢家A2', 'bp1', 'x2'),
      mkNote('note_switch_c', '输家换组合', 'bp1', 'x3'),
      mkNote('note_missing_d', '缺指标待同步', 'bp1', 'xhs_ark_pending'),
      mkNote('note_orphan_e', '已删商品孤儿图文', 'bp_deleted', 'xorph'),
    );
    st.raceMetrics = [
      { id: 'r_chase_1', contentType: 'note', platform: 'xhs', noteId: 'note_chase_a', baseProfileId: 'bp1', xhsNoteId: 'x1', title: '赢家A1', sellingPoint: '防摔', sceneId: 'sc1', comboKey: 'bp1::防摔::sc1', exposure: 0, browse: 1200, clicks: 50, orders: 2, gmv: 60, daysZeroExposure: 0, status: '观察中', metricsSyncedAt: syncedAt },
      { id: 'r_chase_2', contentType: 'note', platform: 'xhs', noteId: 'note_chase_b', baseProfileId: 'bp1', xhsNoteId: 'x2', title: '赢家A2', sellingPoint: '防摔', sceneId: 'sc1', comboKey: 'bp1::防摔::sc1', exposure: 0, browse: 1500, clicks: 60, orders: 3, gmv: 90, daysZeroExposure: 0, status: '观察中', metricsSyncedAt: syncedAt },
      { id: 'r_switch', contentType: 'note', platform: 'xhs', noteId: 'note_switch_c', baseProfileId: 'bp1', xhsNoteId: 'x3', title: '输家换组合', sellingPoint: '轻薄', sceneId: 'sc2', comboKey: 'bp1::轻薄::sc2', exposure: 0, browse: 1200, clicks: 5, orders: 0, gmv: 0, daysZeroExposure: 0, status: '观察中', metricsSyncedAt: syncedAt },
      { id: 'r_missing', contentType: 'note', platform: 'xhs', noteId: 'note_missing_d', baseProfileId: 'bp1', xhsNoteId: 'xhs_ark_pending', title: '缺指标待同步', exposure: 0, browse: 0, clicks: 0, orders: 0, gmv: 0, daysZeroExposure: 0, status: '观察中' },
      { id: 'r_orphan', contentType: 'note', platform: 'xhs', noteId: 'note_orphan_e', baseProfileId: 'bp_deleted', xhsNoteId: 'xorph', title: '已删商品孤儿图文', exposure: 0, browse: 0, clicks: 0, orders: 0, gmv: 0, daysZeroExposure: 10, status: '待下架' },
      { id: 'r_unlinked', contentType: 'note', platform: 'xhs', xhsNoteId: 'x_unlinked', title: '账号存量弱互动', exposure: 0, browse: 528, clicks: 0, likes: 3, saves: 0, orders: 0, gmv: 0, daysZeroExposure: 0, status: '观察中', metricsSyncedAt: syncedAt },
    ];
  });
  const info = env.service.getRaceMetrics();
  const byId = new Map(info.items.map((r) => [r.id, r]));
  assert.equal(byId.get('r_unlinked').attributionStatus, 'unlinked');
  assert.equal(byId.get('r_unlinked').gpmVerdict.action, 'link', '未关联账号笔记不得进入追爆款/待改图动作');
  assert.notEqual(byId.get('r_unlinked').gpmVerdict.action, 'chase_variant');
  assert.equal(byId.get('r_orphan').attributionStatus, 'orphan');
  assert.equal(byId.get('r_orphan').gpmVerdict.action, 'rebind');
  assert.equal(byId.get('r_orphan').canDelist, false, '已删除商品孤儿记录不得进入清理信号');
  assert.equal(byId.get('r_missing').gpmVerdict.verdict, 'sync_pending');
  assert.equal(byId.get('r_missing').gpmVerdict.action, 'sync_metrics');
  assert.equal(byId.get('r_missing').canDelist, false, '缺指标不得误判零曝光可清理');
  assert.equal(info.actionSummary.chaseCount, 1, '同组合两条赢家笔记按组合聚合只计 1 个追变体动作');
  assert.equal(info.actionSummary.switchCount, 1);
  assert.equal(info.actionSummary.cleanCount, 0);
  assert.equal(info.actionSummary.unlinkedCount, 1);
  assert.equal(info.actionSummary.orphanCount, 1);
  assert.equal(info.actionSummary.syncPendingCount, 1);
  assert.equal(info.actionSummary.chaseNextAxis, 'hook', '追变体信号须附带下一单变量轴供悬停解释');
});

test('P1 首页 RSI 信号可读性：代理观看/GPM 说明 + 悬停原因 + 赢家基准/下一轴 + 素材代理触达赢家', async () => {
  const { store, service } = makeEnv(async () => ({ ok: true }));
  store.mutate((st) => {
    const pid = st.baseProfiles[0].id;
    st.graphicNotes.push(
      { id: 'note_asset_proxy_reach', contentType: 'note', baseProfileId: pid, title: '代理观看赢家素材', body: '正文', hashtags: [], images: ['001.jpg'], liveMedia: [{ image: '001.jpg', video: '', isLive: true }], publishStatus: 'published' },
      { id: 'note_asset_proxy_inter', contentType: 'note', baseProfileId: pid, title: '代理互动赢家素材', body: '正文', hashtags: [], images: ['002.jpg'], liveMedia: [{ image: '002.jpg', video: '', isLive: true }], publishStatus: 'published' },
    );
    st.raceMetrics = [
      { id: 'race_asset_proxy_reach', contentType: 'note', platform: 'xhs', noteId: 'note_asset_proxy_reach', xhsNoteId: 'xr1', baseProfileId: pid, title: '代理观看赢家素材', exposure: 0, browse: 1200, likes: 3, saves: 0, comments: 0, shares: 0, orders: 0, gmv: 0, price: 20 },
      { id: 'race_asset_proxy_inter', contentType: 'note', platform: 'xhs', noteId: 'note_asset_proxy_inter', xhsNoteId: 'xr2', baseProfileId: pid, title: '代理互动赢家素材', exposure: 0, browse: 300, likes: 15, saves: 5, comments: 0, shares: 0, orders: 0, gmv: 0, price: 20 },
    ];
  });
  const assets = service.listMediaAssets();
  const reachAsset = assets.find((a) => a.mediaType === 'live' && a.image === '001.jpg');
  const interAsset = assets.find((a) => a.mediaType === 'live' && a.image === '002.jpg');
  assert.ok(reachAsset && interAsset);
  assert.equal(reachAsset.rsiStatus, 'winner', '小红书 browse 有效触达达标即可标记赢家素材');
  assert.ok(reachAsset.totalBrowse >= 1200 && reachAsset.totalReach >= 1200);
  assert.equal(interAsset.rsiStatus, 'winner', '互动量达标（点赞+收藏+评论+分享≥20）也可标记赢家素材');
  assert.ok(interAsset.totalEngagement >= 20);

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(
    clientSrc.includes("proxyView ? '观看*' : '曝光'")
      && clientSrc.includes('按有效触达（千帆观看 browse 代理，非曝光）计算 GPM')
      && clientSrc.includes("GPM' + (isProxyGpm ? '*' : '')"),
    '赛马行须显示 观看 528* 并带 GPM 代理计算说明',
  );
  assert.ok(
    clientSrc.includes('未关联')
      && clientSrc.includes("attribution === 'unlinked'")
      && clientSrc.includes("attribution === 'orphan'"),
    '未关联记录须显示「未关联」，不能与删除档案混淆',
  );
  assert.ok(
    clientSrc.includes('chaseSignalTitle')
      && clientSrc.includes('赢家组合，下一轴 ')
      && clientSrc.includes('T+3 观看不足或低转化')
      && clientSrc.includes('data-race-action-filter="chase" title=')
      && clientSrc.includes('data-race-action-filter="switch" title='),
    'RSI 三按钮保留极简形态，悬停须解释追变体下一轴与待改图原因',
  );
  assert.ok(
    clientSrc.includes('id="eaWinnerBaseline"')
      && clientSrc.includes('GPM 基准 ¥')
      && clientSrc.includes('（样本 ')
      && clientSrc.includes('下一轴：')
      && clientSrc.includes("data-next-axis=\"' + esc(wNextAxis) + '\""),
    '赢家 tab 须展示 GPM 基准、样本数与下一单变量轴',
  );
  assert.ok(
    clientSrc.includes("('观看 ' + wmBrowse + '*')")
      && clientSrc.includes("' · 互动 ' + wmInter"),
    '首页赢家 Live 资产须按有效触达展示代理观看 / 互动 / 出单',
  );
});

test('平台数据隔离：抖音停用后读模型/素材/取数/自动进化均不混入抖音平台数据', async () => {
  const env = makeEnv(async () => ({ ok: true }));
  const now = new Date().toISOString();
  env.store.mutate((st) => {
    st.platforms = {
      xhs: { ...(st.platforms?.xhs || {}), enabled: true },
      douyin: { ...(st.platforms?.douyin || {}), enabled: false },
    };
    st.baseProfiles = [
      { id: 'bp_xhs_only', platform: 'xhs', cardType: '主卡', title: '小红书当前商品', shortTitle: '小红书商品', publishStatus: 'published', mainImages: ['001.jpg'], minPrice: 20, updatedAt: now },
      { id: 'bp_dy_only', platform: 'douyin', cardType: '主卡', title: '抖音停用商品', shortTitle: '抖音商品', publishStatus: 'published', mainImages: ['002.jpg'], minPrice: 20, updatedAt: now },
    ];
    st.graphicNotes = [
      { id: 'note_xhs_iso', contentType: 'note', platform: 'xhs', baseProfileId: 'bp_xhs_only', xhsNoteId: 'xhs_iso_1', title: '小红书隔离图文', body: '正文', hashtags: [], images: ['001.jpg'], liveMedia: [{ image: '001.jpg', video: '', isLive: true }], publishStatus: 'published', publishedAt: now },
      { id: 'note_dy_iso', contentType: 'note', platform: 'douyin', baseProfileId: 'bp_dy_only', douyinNoteId: 'dy_iso_1', title: '抖音隔离图文', body: '正文', hashtags: [], images: ['002.jpg'], liveMedia: [{ image: '002.jpg', video: '', isLive: true }], publishStatus: 'published', publishedAt: now },
    ];
    st.raceMetrics = [
      { id: 'r_xhs_iso', contentType: 'note', platform: 'xhs', noteId: 'note_xhs_iso', baseProfileId: 'bp_xhs_only', xhsNoteId: 'xhs_iso_1', title: '小红书隔离图文', exposure: 0, browse: 600, clicks: 10, orders: 0, gmv: 0, daysOnline: 2, daysZeroExposure: 0, status: '观察中', metricsSyncedAt: now },
      { id: 'r_dy_iso', contentType: 'note', platform: 'douyin', noteId: 'note_dy_iso', baseProfileId: 'bp_dy_only', douyinNoteId: 'dy_iso_1', title: '抖音隔离图文', exposure: 2000, clicks: 100, orders: 8, gmv: 300, daysOnline: 2, daysZeroExposure: 0, status: '优胜加推', metricsSyncedAt: now },
    ];
    st.queue = [
      { id: 'q_xhs_iso', contentType: 'note', noteId: 'note_xhs_iso', baseProfileId: 'bp_xhs_only', title: '小红书隔离图文', image: '001.jpg', publishStatus: 'ready', qcPassed: true, platform: 'xhs' },
      { id: 'q_dy_iso', contentType: 'note', noteId: 'note_dy_iso', baseProfileId: 'bp_dy_only', title: '抖音隔离图文', image: '002.jpg', publishStatus: 'ready', qcPassed: true, platform: 'douyin' },
    ];
    st.shortVideos = [{ id: 'v_dy_iso', platform: 'douyin', baseProfileId: 'bp_dy_only', title: '抖音隔离视频', videoFile: 'x.mp4' }];
    st.tasks = [
      { taskId: 't_xhs_iso', command: 'generate_image', status: 'done', contextRefs: { contentType: 'note', platform: 'xhs', profileId: 'bp_xhs_only' }, createdAt: now, updatedAt: now },
      { taskId: 't_dy_iso', command: 'generate_image', status: 'done', contextRefs: { contentType: 'note', platform: 'douyin', profileId: 'bp_dy_only' }, createdAt: now, updatedAt: now },
    ];
  });

  const full = env.service.getFullState();
  assert.deepEqual(full.baseProfiles.map((p) => p.id), ['bp_xhs_only']);
  assert.deepEqual(full.graphicNotes.map((n) => n.id), ['note_xhs_iso']);
  assert.deepEqual(full.raceMetrics.map((r) => r.id), ['r_xhs_iso']);
  assert.deepEqual(full.queue.map((q) => q.id), ['q_xhs_iso']);
  assert.deepEqual(full.shortVideos, []);
  assert.equal(full.tasks.some((t) => t.taskId === 't_dy_iso'), false, '抖音专属任务不得出现在停用平台后的动态列表');
  assert.equal(full.tasks.some((t) => t.taskId === 't_xhs_iso'), true);
  assert.equal(full.mediaAssets.some((a) => a.image === '002.jpg' || a.baseProfileId === 'bp_dy_only'), false, '抖音图文的 Live 素材不得混入素材库');
  assert.equal(full.mediaAssets.some((a) => a.image === '001.jpg'), true);

  const serviceAssets = env.service.listMediaAssets();
  assert.equal(serviceAssets.some((a) => a.baseProfileId === 'bp_dy_only' || a.image === '002.jpg'), false, '默认素材列表接口同样按启用平台隔离');
  const raceInfo = env.service.getRaceMetrics();
  assert.equal(raceInfo.items.some((r) => r.id === 'r_dy_iso'), false);

  const evo = await env.runner.runAutoRsiEvolution({ maxTasks: 1, autoStart: false });
  assert.equal(evo.dispatchedTasks.length, 0, '抖音出单赢家不得在抖音停用后触发自动进化任务');
});

test('P0 RSI 自动进化与小红书认领：代理触达相对赢家 + 真单变量 refs + 归档跳过 + 认领合并去重', async () => {
  // 1) 小红书认领：已发布旧图文 xhs_ark_* 按标题升级真实 xhsNoteId，合并未关联重复行且不再写 douyinNoteId
  const env = makeEnv(async (scriptName) => {
    if (scriptName === 'xhs-metrics.mjs') {
      return {
        ok: true,
        platform: 'xhs',
        arkEnriched: true,
        records: [{
          contentType: 'note',
          platform: 'xhs',
          xhsNoteId: '6ac111111111111111111111',
          title: '酒红壳真实爆款测试',
          exposure: 900,
          browse: 450,
          clicks: 30,
          likes: 20,
          saves: 8,
          orders: 3,
          gmv: 66,
        }],
      };
    }
    if (scriptName === 'douyin-note-metrics.mjs') return { ok: true, records: [] };
    throw new Error(`unexpected script ${scriptName}`);
  });
  const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
  env.store.mutate((st) => {
    st.graphicNotes.push({
      id: 'note_claim_pub',
      contentType: 'note',
      baseProfileId: 'bp1',
      title: '酒红壳真实爆款测试',
      body: '实拍正文',
      hashtags: ['手机壳'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
      publishStatus: 'published',
      platform: 'xhs',
      xhsNoteId: 'xhs_ark_placeholder',
      publishedAt: daysAgo(2),
    });
    st.raceMetrics = [
      { id: 'r_claim_linked', contentType: 'note', platform: 'xhs', noteId: 'note_claim_pub', baseProfileId: 'bp1', xhsNoteId: 'xhs_ark_placeholder', title: '酒红壳真实爆款测试', status: '观察中', exposure: 0, browse: 0, clicks: 0, orders: 0, gmv: 0, daysZeroExposure: 0 },
      { id: 'r_claim_unlinked', contentType: 'note', platform: 'xhs', xhsNoteId: '6ac111111111111111111111', title: '酒红壳真实爆款测试', status: '观察中', exposure: 880, browse: 420, clicks: 20, orders: 2, gmv: 50, daysZeroExposure: 0 },
    ];
  });
  const syncTask = env.service.dispatchTask({
    command: 'fetch_metrics',
    prompt: '同步小红书数据',
    contextRefs: { contentType: 'note', platform: 'xhs' },
  });
  const syncDone = await env.runner.executeTask(syncTask.taskId);
  assert.equal(syncDone.status, 'done');
  const stAfter = env.store.read();
  const claimedNote = stAfter.graphicNotes.find((n) => n.id === 'note_claim_pub');
  assert.equal(claimedNote.xhsNoteId, '6ac111111111111111111111');
  assert.equal(Boolean(claimedNote.douyinNoteId), false, '小红书笔记不得写入 douyinNoteId');
  const linkedRows = stAfter.raceMetrics.filter((r) => r.noteId === 'note_claim_pub');
  assert.equal(linkedRows.length, 1, '关联行与同 xhsNoteId 未关联行必须合并去重');
  const raceRow = linkedRows[0];
  assert.equal(raceRow.xhsNoteId, '6ac111111111111111111111');
  assert.equal(Boolean(raceRow.douyinNoteId), false);
  assert.ok(raceRow.metricsSyncedAt, '同步后须标记 metricsSyncedAt');
  assert.equal(raceRow.exposure, 900);
  assert.equal(raceRow.browse, 450);
  assert.equal(raceRow.orders, 3);
  assert.equal(stAfter.raceMetrics.some((r) => r.xhsNoteId === '6ac111111111111111111111' && !r.noteId), false);

  // 2) 自动进化按有效触达找相对赢家、沉淀避坑词，并真正把单变量轴写入生成链路 refs
  const env2 = makeEnv(async () => ({ ok: true }));
  env2.store.mutate((st) => {
    const publishedAt = daysAgo(4);
    const browses = [40, 250, 300, 350, 900];
    st.graphicNotes = browses.map((_, i) => ({
      id: `note_proxy_${i}`, contentType: 'note', baseProfileId: 'bp1',
      title: `代理流量测试${i}`, body: '正文', hashtags: [],
      images: ['001.jpg', '002.jpg', '003.jpg'], publishStatus: 'published', publishedAt,
    }));
    st.raceMetrics = browses.map((br, i) => ({
      id: `race_proxy_${i}`, contentType: 'note', platform: 'xhs', noteId: `note_proxy_${i}`,
      baseProfileId: 'bp1', xhsNoteId: `x_proxy_${i}`, title: `代理流量测试${i}`,
      sellingPoint: i === 0 ? '过时花纹' : `卖点${i}`, exposure: 0, browse: br,
      clicks: 0, likes: 0, saves: 0, orders: 0, gmv: 0, daysZeroExposure: 0, daysOnline: 4,
      status: '观察中', metricsSyncedAt: new Date().toISOString(),
    }));
    st.tasks = [];
    st.negativeKeywords = [];
  });
  const evo = await env2.runner.runAutoRsiEvolution({ maxTasks: 1, autoStart: false, bottleneck: 'click' });
  assert.equal(evo.ok, true);
  assert.equal(evo.winnerMode, 'relative', '仅有小红书 browse 代理触达时也必须能识别相对赢家');
  assert.equal(evo.dispatchedTasks.length, 1);
  assert.equal(evo.dispatchedTasks[0].sourceNoteId, 'note_proxy_4');
  assert.equal(evo.dispatchedTasks[0].axis, 'hook');
  assert.ok(evo.pitfallTermsAdded.includes('过时花纹'), '低代理触达卖点应沉淀避坑词');
  const evoTask = env2.store.read().tasks.find((t) => t.taskId === evo.dispatchedTasks[0].taskId);
  assert.equal(evoTask.contextRefs.parentWinnerRaceId, 'race_proxy_4');
  assert.equal(evoTask.contextRefs.loopAction, 'chase_variant');
  assert.equal(evoTask.contextRefs.variantAxis, 'hook', '单变量轴必须写入 variantAxis 供生成策划消费');
  assert.equal(evoTask.contextRefs.rsiAuto, true);

  // 3) 已触发连续 2 条变体止损归档的赢家不得继续自动追变体
  const env3 = makeEnv(async () => ({ ok: true }));
  env3.store.mutate((st) => {
    const now = new Date().toISOString();
    st.graphicNotes = [{
      id: 'note_arch_win', contentType: 'note', baseProfileId: 'bp1', title: '归档赢家',
      body: '正文', hashtags: [], images: ['001.jpg', '002.jpg', '003.jpg'],
      publishStatus: 'published', publishedAt: now,
    }];
    st.raceMetrics = [
      { id: 'race_arch_win', contentType: 'note', platform: 'xhs', noteId: 'note_arch_win', baseProfileId: 'bp1', xhsNoteId: 'xa0', title: '归档赢家', sellingPoint: '防摔', sceneId: 'sc1', comboKey: 'bp1::防摔::sc1', exposure: 1500, clicks: 50, orders: 5, gmv: 150, daysOnline: 4, daysZeroExposure: 0, status: '优胜加推', metricsSyncedAt: now, createdAt: now, updatedAt: now },
      { id: 'race_arch_v1', contentType: 'note', platform: 'xhs', xhsNoteId: 'xa1', title: '止损变体1', sellingPoint: '防摔', sceneId: 'sc1', comboKey: 'bp1::防摔::sc1', parentWinnerRaceId: 'race_arch_win', variantAxis: 'hook', exposure: 1500, clicks: 10, orders: 0, gmv: 0, daysOnline: 4, daysZeroExposure: 0, status: '观察中', metricsSyncedAt: now, createdAt: now, updatedAt: now },
      { id: 'race_arch_v2', contentType: 'note', platform: 'xhs', xhsNoteId: 'xa2', title: '止损变体2', sellingPoint: '防摔', sceneId: 'sc1', comboKey: 'bp1::防摔::sc1', parentWinnerRaceId: 'race_arch_win', variantAxis: 'visual', exposure: 1500, clicks: 10, orders: 0, gmv: 0, daysOnline: 4, daysZeroExposure: 0, status: '观察中', metricsSyncedAt: now, createdAt: now, updatedAt: now },
    ];
    st.tasks = [];
  });
  const evoArchived = await env3.runner.runAutoRsiEvolution({ maxTasks: 1, autoStart: false });
  assert.equal(evoArchived.dispatchedTasks.length, 0, '已止损归档的赢家不得继续自动派发变体');
});

test('自动造 Live 严禁对已删除/已下架/停用平台隐藏商品静默换品生成', async () => {
  let scriptCalls = 0;
  const { store, service, runner } = makeEnv(async () => {
    scriptCalls += 1;
    return { ok: false, reason: '不应调用即梦脚本' };
  });

  // 1) 任务引用了早已删除的商品档案：必须失败并明确报错，不能静默回退到其他商品
  const goneTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '自动驾驶造 Live',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp_deleted_missing',
      isReplicateModal: true,
      replicateOutputMode: 'live',
      enableLivePhoto: true,
      livePhotoMode: 'ai',
      liveReplicateEditMode: 'product_only',
    },
  });
  const goneRes = await runner.executeTask(goneTask.taskId);
  assert.equal(goneRes.status, 'failed');
  assert.match(String(goneRes.error || ''), /已删除、已下架或不在当前启用平台/);

  // 2) 任务引用了停用平台隐藏的商品档案：同样必须拦截
  store.mutate((st) => {
    st.baseProfiles[1].platform = 'douyin';
    if (st.platforms && st.platforms.douyin) st.platforms.douyin.enabled = false;
  });
  const hiddenTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '自动驾驶造 Live',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp2',
      isReplicateModal: true,
      replicateOutputMode: 'live',
      enableLivePhoto: true,
      livePhotoMode: 'ai',
      liveReplicateEditMode: 'product_only',
    },
  });
  const hiddenRes = await runner.executeTask(hiddenTask.taskId);
  assert.equal(hiddenRes.status, 'failed');
  assert.match(String(hiddenRes.error || ''), /已删除、已下架或不在当前启用平台/);
  assert.equal(scriptCalls, 0, '被拦截的任务不得触发任何即梦脚本调用');
});
