import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../core/store.mjs';
import { SelectorsStore } from '../core/selectors.mjs';
import { createService } from '../core/mcp-tools.mjs';
import { createTaskRunner } from '../core/runner.mjs';
import { buildAiLivePhotoPrompt, buildDeterministicSceneVariant, buildTemplateDraft, douyinTitleUnits, inferSceneLibraryTags, matchRealScenesForProduct, planGraphicNoteSet, planMainImageSet, truncateDouyinTitle } from '../core/drafting.mjs';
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

test('即梦视频断点轮询收到 VIDEO_GEN_FAILED（status=30）立即终止失败并释放队列，不再误判 VIDEO_QUEUED 死循环', async () => {
  const { store, service, runner } = makeEnv(async (script) => {
    if (script === 'jimeng-video-gen.mjs') {
      return {
        ok: false,
        code: 'VIDEO_GEN_FAILED',
        historyId: '56270264298252',
        status: 30,
        stage: 'jimeng_video_poll',
        reason: '即梦视频生成失败或被拦截（status=30 fail_code=2048：你上传的图片不符合平台规则，请修改后重试）',
      };
    }
    return { ok: true };
  });
  store.ensureDirs();
  fs.writeFileSync(path.join(store.uploadsDir, 'case_fail_30.mp4'), 'mock-mp4');
  store.mutate((st) => {
    st.viralRefs.push({
      id: 'vr_fail_30',
      platform: 'xhs',
      title: '测试实况案例',
      hasLivePhoto: true,
      liveMedia: [{ image: '001.jpg', video: 'case_fail_30.mp4', isLive: true }],
    });
  });

  const dispatched = service.dispatchTask({
    command: 'generate_image',
    prompt: '测试即梦轮询终态失败不再死循环',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp1',
      viralRefId: 'vr_fail_30',
      isReplicateModal: true,
      replicateOutputMode: 'live',
      enableLivePhoto: true,
      livePhotoMode: 'ai',
      liveReplicateEditMode: 'product_only',
    },
  });
  // 模拟已有 pendingLiveVideo 断点进入 resumeHistoryId 轮询路径
  store.mutate((st) => {
    const tk = st.tasks.find((x) => x.taskId === dispatched.taskId);
    tk.status = 'running';
    tk.checkpoints = {
      pendingLiveVideo: {
        historyId: '56270264298252',
        slideIndex: 0,
        queuedAt: Date.now() - 600000,
        pollCount: 5,
        lastPollAt: Date.now() - 60000,
      },
    };
  });

  const res = await runner.executeTask(dispatched.taskId);
  assert.equal(res.status, 'failed', '收到 VIDEO_GEN_FAILED 必须立即结束为 failed，不能保持 running 继续轮询');
  assert.match(String(res.error || ''), /2048|不符合平台规则|生成失败/);
  assert.equal(res.checkpoints?.pendingLiveVideo || null, null, '终态失败后必须清除 pendingLiveVideo 断点');
});

test('即梦取消生成（VIDEO_GEN_CANCELLED / fail_code=7000000）立即中止整批任务并标为已取消，不再继续提交后续张', async () => {
  let videoGenCalls = 0;
  const { store, service, runner } = makeEnv(async (script) => {
    if (script === 'jimeng-video-gen.mjs') {
      videoGenCalls += 1;
      return {
        ok: false,
        code: 'VIDEO_GEN_CANCELLED',
        historyId: '56270264299999',
        status: 30,
        failCode: '7000000',
        stage: 'jimeng_video_poll',
        reason: '即梦生成已取消（status=30 fail_code=7000000：生成已取消。积分已返还）',
      };
    }
    return { ok: true };
  });
  store.ensureDirs();
  fs.writeFileSync(path.join(store.uploadsDir, 'case_cancel_1.mp4'), 'mock-mp4');
  fs.writeFileSync(path.join(store.uploadsDir, 'case_cancel_2.mp4'), 'mock-mp4');
  fs.writeFileSync(path.join(store.uploadsDir, 'case_cancel_3.mp4'), 'mock-mp4');
  store.mutate((st) => {
    st.viralRefs.push({
      id: 'vr_cancel_3',
      platform: 'xhs',
      title: '三张实况案例',
      hasLivePhoto: true,
      liveMedia: [
        { image: '001.jpg', video: 'case_cancel_1.mp4', isLive: true },
        { image: '002.jpg', video: 'case_cancel_2.mp4', isLive: true },
        { image: '003.jpg', video: 'case_cancel_3.mp4', isLive: true },
      ],
    });
  });

  const dispatched = service.dispatchTask({
    command: 'generate_image',
    prompt: '测试即梦取消同步中止整批任务',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp1',
      viralRefId: 'vr_cancel_3',
      isReplicateModal: true,
      replicateOutputMode: 'live',
      enableLivePhoto: true,
      livePhotoMode: 'ai',
      liveReplicateEditMode: 'product_only',
    },
  });
  const res = await runner.executeTask(dispatched.taskId);
  assert.equal(videoGenCalls, 1, '第 1 张在即梦取消后必须立刻中止，绝不继续提交第 2/3 张');
  assert.equal(res.status, 'failed');
  assert.equal(res.error, '即梦已取消生成', '错误文案应明确标为已取消，前端据此展示「已取消」标签');
  assert.equal(res.checkpoints?.pendingLiveVideo || null, null);
  assert.equal(res.checkpoints?.rateLimitRetry || null, null);

  // 断点恢复兜底：若历史 failedLiveSlides 中已有 fail_code=7000000 取消记录且处于 rateLimitRetry，恢复时应立刻标为已取消不再继续调即梦
  const legacyTask = service.dispatchTask({
    command: 'generate_image',
    prompt: '测试历史已取消断点恢复直接中止',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp1',
      viralRefId: 'vr_cancel_3',
      isReplicateModal: true,
      replicateOutputMode: 'live',
      enableLivePhoto: true,
      livePhotoMode: 'ai',
      liveReplicateEditMode: 'product_only',
    },
  });
  store.mutate((st) => {
    const tk = st.tasks.find((x) => x.taskId === legacyTask.taskId);
    tk.status = 'running';
    tk.checkpoints = {
      waitingInLiveQueue: null,
      completedLiveSlides: {},
      failedLiveSlides: {
        1: '即梦视频生成失败或被拦截（status=30 fail_code=7000000：生成已取消。积分已返还）',
      },
      pendingLiveVideo: null,
      rateLimitRetry: { retryCount: 5, slideIndex: 2, nextRetryAt: Date.now() + 60000, reason: 'ret=1312' },
    };
  });
  const callsBefore = videoGenCalls;
  const legacyRes = await runner.executeTask(legacyTask.taskId);
  assert.equal(videoGenCalls, callsBefore, '历史断点已有即梦取消记录时不再调即梦脚本');
  assert.equal(legacyRes.status, 'failed');
  assert.equal(legacyRes.error, '即梦已取消生成');
  assert.equal(legacyRes.checkpoints?.rateLimitRetry || null, null);
});

test('Copy-First 自动组装实况图文：结合案例骨架+产品由大模型生成爆款文案，再按文案精准挑选本品原创实况图顺序', async () => {
  let capturedPrompt = '';
  const fakeLlmCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-copy' }) };
      if (key === 'llm') {
        return {
          async prepareCall(req) {
            capturedPrompt += JSON.stringify(req || {});
            return {
              config: {},
              async *stream(messages) {
                capturedPrompt += JSON.stringify(messages || {});
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    title: '勃艮第红配透壳光影太绝',
                    body: '拿在手里阳光一打，原机酒红完全透出来，软边贴手不顶膜，同款就在下方。',
                    hashtags: ['iPhone18ProMax', '勃艮第红', '透明手机壳', '手机壳推荐'],
                    selectedAssetIds: ['med_own_live_sunlight.mp4', 'med_own_live_desk.mp4'],
                    selectionReason: '阳光光影实况放首图贴合标题钩子，桌面细节放第二张承接材质',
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
  const { store, service, runner } = makeEnv(async () => ({ ok: true }), { getDshCtx: () => fakeLlmCtx });
  installPlatformForTest(store, 'xhs');
  store.ensureDirs();
  fs.writeFileSync(path.join(store.uploadsDir, 'own_live_desk.mp4'), 'mock-mp4-a');
  fs.writeFileSync(path.join(store.uploadsDir, 'own_live_sunlight.mp4'), 'mock-mp4-b');
  fs.writeFileSync(path.join(store.uploadsDir, 'viral_forbidden.mp4'), 'mock-mp4-v');
  store.mutate((st) => {
    st.platforms = { xhs: { enabled: true, selectorsKey: 'xhsArk' }, douyin: { enabled: false, selectorsKey: 'douyin' } };
    st.baseProfiles = [{
      id: 'bp_burgundy',
      platform: 'xhs',
      title: 'iPhone18ProMax勃艮第红软边硬背透明手机壳',
      shortTitle: '勃艮第红透明壳',
      xhsProductId: 'xhs_item_18pm',
      sellingPoints: ['酒红软边', '高透硬背', '露原机勃艮第红'],
      minPrice: 37.6,
      publishStatus: 'published',
      mainImages: ['001.jpg'],
    }];
    st.graphicNotes.push({
      id: 'note_own_pool',
      platform: 'xhs',
      baseProfileId: 'bp_burgundy',
      title: '本品原创实况池',
      images: ['001.jpg', '002.jpg'],
      liveMedia: [
        { image: '001.jpg', video: 'own_live_desk.mp4', isLive: true },
        { image: '002.jpg', video: 'own_live_sunlight.mp4', isLive: true },
      ],
      hasLivePhoto: true,
      publishStatus: 'draft',
    });
    st.viralRefs.push({
      id: 'vr_style_ref',
      platform: 'xiaohongshu',
      title: '勃艮第红在阳光下真的高级到失语',
      body: '实况原图直出，光线一打高级感拉满。',
      hasLivePhoto: true,
      liveMedia: [{ image: '003.jpg', video: 'viral_forbidden.mp4', isLive: true }],
    });
  });

  const out = await runner.composeAndAssembleLiveNote({
    profileId: 'bp_burgundy',
    viralRefId: 'vr_style_ref',
  });
  assert.equal(out.ok, true);
  assert.equal(out.copyEngine, 'dsh_llm', '应调用大模型生成原创文案');
  assert.equal(out.note.title, '勃艮第红配透壳光影太绝');
  assert.equal(out.note.noteType, 'cart', '具备小红书商品 ID 默认挂车');
  assert.equal(out.note.liveMedia[0].video, 'own_live_sunlight.mp4', '首图必须按大模型根据文案选出的实况图排在第一位');
  assert.equal(out.note.liveMedia[1].video, 'own_live_desk.mp4');
  assert.equal(capturedPrompt.includes('viral_forbidden.mp4'), false, '外部案例原素材绝不得进入大模型选图清单');
  assert.equal(capturedPrompt.includes('勃艮第红在阳光下真的高级到失语'), true, '参考案例仅作为文案结构参考注入');

  // 实况素材不足（仅 1 张原创实况）时，自动把本品实拍主图作为细节候选补位，组出完整 3 图挂车实况图文
  let capturedSparsePrompt = '';
  const sparseLlmCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-copy' }) };
      if (key === 'llm') {
        return {
          async prepareCall(req) {
            capturedSparsePrompt += JSON.stringify(req || {});
            return {
              config: {},
              async *stream(messages) {
                capturedSparsePrompt += JSON.stringify(messages || {});
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    title: '勃艮第红透壳实拍细节很稳',
                    body: '实况看原机酒红通透感，后两张看软边贴合与镜头全包细节，同款已挂下方。',
                    hashtags: ['iPhone18ProMax', '勃艮第红', '透明手机壳'],
                    selectedAssetIds: ['med_only_one_live.mp4', 'med_001.jpg', 'med_002.jpg'],
                    selectionReason: '单张实况做首图定点击，2张本品实拍主图做细节承接',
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
  const env2 = makeEnv(async () => ({ ok: true }), { getDshCtx: () => sparseLlmCtx });
  installPlatformForTest(env2.store, 'xhs');
  env2.store.ensureDirs();
  fs.writeFileSync(path.join(env2.store.uploadsDir, 'only_one_live.mp4'), 'mock-mp4-only');
  env2.store.mutate((st) => {
    st.platforms = { xhs: { enabled: true, selectorsKey: 'xhsArk' }, douyin: { enabled: false, selectorsKey: 'douyin' } };
    st.baseProfiles = [{
      id: 'bp_sparse',
      platform: 'xhs',
      title: '勃艮第红软边硬背透明手机壳',
      shortTitle: '勃艮第红透明壳',
      xhsProductId: 'xhs_item_sparse',
      sellingPoints: ['酒红软边', '高透硬背'],
      minPrice: 37.6,
      publishStatus: 'published',
      mainImages: ['001.jpg', '002.jpg'],
    }];
    st.graphicNotes.push({
      id: 'note_one_live',
      platform: 'xhs',
      baseProfileId: 'bp_sparse',
      title: '单张实况来源',
      images: ['003.jpg'],
      liveMedia: [{ image: '003.jpg', video: 'only_one_live.mp4', isLive: true }],
      hasLivePhoto: true,
      publishStatus: 'draft',
    });
  });
  const sparseOut = await env2.runner.composeAndAssembleLiveNote({
    ids: ['med_only_one_live.mp4'],
    profileId: 'bp_sparse',
  });
  assert.equal(sparseOut.ok, true);
  assert.equal(sparseOut.note.images.length, 3, '1 张实况不足 3 图时应自动补入本品实拍细节图凑足 3 图');
  assert.equal(sparseOut.note.liveMedia[0].video, 'only_one_live.mp4', 'P1 封面保持本品实况图');
  assert.equal(capturedSparsePrompt.includes('本品实拍细节图'), true, '候选清单应标注本品实拍细节图供大模型编排');
});

test('换产品造 Live 应强锁抹除旧镜头框与禁止背面画屏幕，且自动过滤正面亮屏图并将背面图置顶为 IMG1', async () => {
  // 1) Prompt 硬锁校验
  const prompt = buildAiLivePhotoPrompt({
    liveReplicateEditMode: 'product_only',
    hasSourceVideo: true,
    productRefCount: 2,
    isMagSafe: false,
  });
  assert.equal(prompt.includes('彻底重构旧手机壳的镜头框'), true, 'Prompt 必须要求彻底重构旧壳镜头框');
  assert.equal(prompt.includes('不画多余装饰或屏幕画面'), true, 'Prompt 必须避免在背面画屏幕画面');
  assert.equal(prompt.length <= 260, true, `精简后 Prompt 应 ≤ 260 字避免注意力稀释，当前 ${prompt.length} 字`);
  assert.equal(prompt.includes('完整保留手机屏幕壁纸'), false, 'Prompt 不得包含误导背面画屏幕壁纸的文案');

  // 2) runner 过滤 front_screen 并将 back 置顶为 productRefImagePaths[0]
  const capturedPayloads = [];
  const env = makeEnv(async (scriptName, payload) => {
    if (scriptName === 'jimeng-video-gen.mjs') {
      capturedPayloads.push(payload);
      return { ok: false, code: 'VIDEO_GEN_CANCELLED', historyId: 'mock_cap', reason: 'mock_stop_after_capture' };
    }
    return { ok: true };
  });
  installPlatformForTest(env.store, 'xhs');
  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'front_screen.jpg'), TINY_PNG);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'side_edge.jpg'), TINY_PNG);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'back_camera.jpg'), TINY_PNG);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'case_cover.jpg'), TINY_PNG);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'case_cover.mov'), 'mock-case-mov');

  env.store.mutate((st) => {
    st.platforms = { xhs: { enabled: true, selectorsKey: 'xhsArk' }, douyin: { enabled: false, selectorsKey: 'douyin' } };
    st.baseProfiles = [{
      id: 'bp_back_filter',
      platform: 'xhs',
      title: '勃艮第红软边硬背透明手机壳',
      shortTitle: '勃艮第红透明壳',
      xhsProductId: 'xhs_item_bf',
      sellingPoints: ['酒红软边', '高透硬背'],
      minPrice: 37.6,
      publishStatus: 'published',
      mainImages: ['front_screen.jpg', 'side_edge.jpg', 'back_camera.jpg'],
      imageMeta: {
        'front_screen.jpg': { viewSide: 'front_screen' },
        'side_edge.jpg': { viewSide: 'side' },
        'back_camera.jpg': { viewSide: 'back' },
      },
    }];
    st.viralRefs = [{
      id: 'vr_back_filter',
      platform: 'xhs',
      title: '勃艮第红质感壳实拍',
      images: ['case_cover.jpg'],
      liveMedia: [{ image: 'case_cover.jpg', video: 'case_cover.mov', isLive: true }],
      hasLivePhoto: true,
    }];
  });

  const task = env.service.dispatchTask({
    command: 'generate_image',
    targetId: 'bp_back_filter',
    title: '复刻测试换产品参考图过滤',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp_back_filter',
      platform: 'xhs',
      viralRefId: 'vr_back_filter',
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'product_only',
      replicateSelectedIndices: [0],
      onlyGeneratedSlides: true,
      enableLivePhoto: true,
    },
  });
  await env.runner.executeTask(task.taskId);
  assert.equal(capturedPayloads.length, 1, '应调用 1 次 jimeng-video-gen.mjs');
  const sentBasenames = (capturedPayloads[0].productRefImagePaths || []).map((p) => path.basename(p));
  assert.equal(sentBasenames.includes('front_screen.jpg'), false, '正面亮屏图 front_screen.jpg 必须被自动过滤');
  assert.equal(sentBasenames[0], 'back_camera.jpg', '背面/镜头细节图 back_camera.jpg 必须置顶为 {{IMG1}}');
  assert.equal(sentBasenames[1], 'side_edge.jpg', '侧面边框图应排在背面图之后');
  assert.equal(String(capturedPayloads[0].videoPrompt || '').includes('彻底重构旧手机壳的镜头框'), true, '背面案例送入即梦的 videoPrompt 应包含重构旧壳镜头框锁');

  // 3) 正面装机案例：应反过来选 正面+侧面（过滤背面镜头图），并将正面图置顶为 {{IMG1}}，且 Prompt 切换为正面包边锁
  const frontTask = env.service.dispatchTask({
    command: 'generate_image',
    targetId: 'bp_back_filter',
    title: '复刻测试正面装机参考图匹配',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp_back_filter',
      platform: 'xhs',
      viralRefId: 'vr_back_filter',
      caseViewSide: 'front_screen',
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'product_only',
      replicateSelectedIndices: [0],
      onlyGeneratedSlides: true,
      enableLivePhoto: true,
    },
  });
  await env.runner.executeTask(frontTask.taskId);
  assert.equal(capturedPayloads.length, 2, '正面装机案例应再调用 1 次 jimeng-video-gen.mjs');
  const frontSent = (capturedPayloads[1].productRefImagePaths || []).map((p) => path.basename(p));
  assert.equal(frontSent.includes('back_camera.jpg'), false, '正面装机案例应过滤背面镜头图 back_camera.jpg');
  assert.equal(frontSent[0], 'front_screen.jpg', '正面装机案例应将正面图 front_screen.jpg 置顶为 {{IMG1}}');
  assert.equal(frontSent[1], 'side_edge.jpg', '正面装机案例应附带侧面边框图 side_edge.jpg');
  const frontPrompt = String(capturedPayloads[1].videoPrompt || '');
  assert.equal(frontPrompt.includes('正面包边颜色'), true, '正面案例 Prompt 应还原正面包边并保留原视频屏幕');
  assert.equal(frontPrompt.includes('完整保留原视频{{VIDEO1}}原有的手机屏幕画面'), true, '正面案例 Prompt 应保留原视频手机屏幕画面');
  assert.equal(frontPrompt.includes('彻底重构旧手机壳的镜头框'), false, '正面案例 Prompt 不应混入背面镜头框指令');
});

test('换产品造 Live 直走 Seedance 视频编辑（不额外排队定妆图），且强化防幻觉锁与 0 积分生图 15 分钟轮询', async () => {
  const imgPayloads = [];
  const vidPayloads = [];
  const env = makeEnv(async (scriptName, payload) => {
    if (scriptName === 'jimeng-gen.mjs') {
      imgPayloads.push(payload);
      if (payload.outputPath) fs.writeFileSync(payload.outputPath, TINY_PNG);
      return { ok: true, outputPath: payload.outputPath };
    }
    if (scriptName === 'jimeng-video-gen.mjs') {
      vidPayloads.push(payload);
      return { ok: false, code: 'VIDEO_GEN_CANCELLED', historyId: 'mock_direct', reason: 'mock_stop_after_capture' };
    }
    return { ok: true };
  });

  installPlatformForTest(env.store, 'xhs');
  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'front_s.jpg'), TINY_PNG);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'back_c.jpg'), TINY_PNG);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'side_e.jpg'), TINY_PNG);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'case_v.jpg'), TINY_PNG);
  fs.writeFileSync(path.join(env.store.uploadsDir, 'case_v.mov'), 'mock-real-shot-mov');

  env.store.mutate((st) => {
    st.platforms = { xhs: { enabled: true, selectorsKey: 'xhsArk' }, douyin: { enabled: false, selectorsKey: 'douyin' } };
    st.baseProfiles = [{
      id: 'bp_direct_v',
      platform: 'xhs',
      title: '勃艮第红透明软边壳适用苹果iPhone18promax手机壳',
      shortTitle: '勃艮第红透明壳',
      xhsProductId: 'xhs_item_dv',
      sellingPoints: ['勃艮第红'],
      minPrice: 37.6,
      publishStatus: 'published',
      mainImages: ['front_s.jpg', 'back_c.jpg', 'side_e.jpg'],
      imageMeta: {
        'front_s.jpg': { viewSide: 'front_screen' },
        'back_c.jpg': { viewSide: 'back' },
        'side_e.jpg': { viewSide: 'side' },
      },
    }];
    st.viralRefs = [{
      id: 'vr_direct_v',
      platform: 'xhs',
      title: '勃艮第红实拍',
      images: ['case_v.jpg'],
      liveMedia: [{ image: 'case_v.jpg', video: 'case_v.mov', isLive: true }],
      hasLivePhoto: true,
    }];
  });

  // 1) 造 Live 应直接走 Seedance 视频编辑（不经缓慢的生图定妆队列），并带上按视角匹配的本品实拍图与防幻觉强锁
  const liveTask = env.service.dispatchTask({
    command: 'generate_image',
    targetId: 'bp_direct_v',
    title: '直驱视频换产品测试',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp_direct_v',
      platform: 'xhs',
      viralRefId: 'vr_direct_v',
      caseViewSide: 'back',
      replicateOutputMode: 'live',
      liveReplicateEditMode: 'product_only',
      replicateSelectedIndices: [0],
      onlyGeneratedSlides: true,
      enableLivePhoto: true,
    },
  });
  await env.runner.executeTask(liveTask.taskId);
  assert.equal(imgPayloads.length, 0, '造 Live 不再前置生图排队，直接提交 Seedance 支持长队列断点拉回');
  assert.equal(vidPayloads.length, 1, '应直接调用 1 次 jimeng-video-gen.mjs');
  assert.equal(path.basename(vidPayloads[0].sourceVideoPath), 'case_v.mov', '应完整保留原实拍视频驱动动作与光影');
  const vidRefNames = (vidPayloads[0].productRefImagePaths || []).map((p) => path.basename(p));
  assert.deepEqual(vidRefNames, ['back_c.jpg', 'side_e.jpg'], '背面案例应直接送入过滤后的背面+侧面实拍图');
  const vPrompt = String(vidPayloads[0].videoPrompt || '');
  assert.equal(vPrompt.includes('一体哑光磨砂软边与同材质哑光镜头外框'), true, '视频 Prompt 应精确锁定软边与同材质哑光镜头外框');
  assert.equal(vPrompt.includes('高清纯透明无色背板'), true, '视频 Prompt 对纯透明壳应锁定高清纯透明无色背板');
  assert.equal(vPrompt.length <= 280, true, `精简后带规格 Prompt 应 ≤ 280 字防注意力稀释，当前 ${vPrompt.length} 字`);

  // 2) 独立静态换产品生图：0 积分畅用轮询窗口放宽至 >= 900s 且启用 productSwapMode
  const imgTask = env.service.dispatchTask({
    command: 'generate_image',
    targetId: 'bp_direct_v',
    title: '静态换产品超时测试',
    contextRefs: {
      contentType: 'note',
      profileId: 'bp_direct_v',
      platform: 'xhs',
      viralRefId: 'vr_direct_v',
      caseViewSide: 'back',
      replicateOutputMode: 'image',
      liveReplicateEditMode: 'product_only',
      replicateSelectedIndices: [0],
      onlyGeneratedSlides: true,
    },
  });
  await env.runner.executeTask(imgTask.taskId);
  assert.equal(imgPayloads.length, 1, '静态换产品应调用 jimeng-gen.mjs');
  assert.equal(imgPayloads[0].productSwapMode, true, '静态换产品应启用 productSwapMode 权重（案例 0.42 / 本品 0.85）');
  assert.equal(imgPayloads[0].pollTimeoutMs >= 900000, true, '0 积分生图轮询窗口应 >= 900s（15 分钟）');
});

test('v5.2: 非纯透明背板动态对齐参考图 & 实况轮询严禁串存其他队列任务成品', async () => {
  const { extractCaseVisualSpec } = await import('../core/drafting.mjs');

  // 1) 印花/波点/编织/纯色硅胶等非纯透明背板，绝不能写死「纯透明无色背板」
  const patternSpec = extractCaseVisualSpec({
    title: 'iPhone 18 Pro Max 透明波点爱心软边手机壳',
    sellingPoints: ['可爱小波点印花'],
  });
  assert.equal(patternSpec.backplateColor.includes('纯透明无色背板'), false, '带图案/波点的透明壳不应强制纯透明无色背板');
  assert.equal(patternSpec.backplateColor.includes('1:1 对齐参考图'), true, '带图案背板应回落到 1:1 对齐参考图');

  const wovenSpec = extractCaseVisualSpec({
    title: '勃艮第酒红编织纹素皮手机壳',
    sellingPoints: ['精致编织皮纹'],
  });
  assert.equal(wovenSpec.backplateColor.includes('纯透明无色背板'), false, '编织/素皮壳不应出现纯透明无色背板');
  assert.equal(wovenSpec.backplateColor.includes('1:1 对齐参考图'), true, '非透明材质应回落到 1:1 对齐参考图');

  const siliconeSpec = extractCaseVisualSpec({
    title: '纯色液态硅胶酒红手机壳',
    sellingPoints: ['亲肤液态硅胶'],
  });
  assert.equal(siliconeSpec.backplateColor.includes('1:1 对齐参考图'), true, '纯色液态硅胶壳应按参考图对齐背板');

  // 2) jimeng-video-gen.mjs 源码必须严格按 historyId / itemId 匹配，严禁盲取 history_list[0]
  const videoScriptSrc = fs.readFileSync(path.join(process.cwd(), 'scripts/jimeng-video-gen.mjs'), 'utf8');
  assert.equal(videoScriptSrc.includes('pollData?.history_list?.[0]'), false, '严禁盲取 history_list[0] 防止串存其他任务成品');
  assert.equal(videoScriptSrc.includes('findHistoryRecordById(pollData, historyId)'), true, '轮询必须严格按 historyId 匹配记录');
  assert.equal(videoScriptSrc.includes('extractVideoInfo(data, itemId)'), true, '无水印下载必须严格按 itemId 精确匹配');
});

test('停用抖音后：首页同步数据严禁调用抖店脚本，自动路由小红书取数并隐藏历史抖店日志任务', async () => {
  const executedScripts = [];
  const env = makeEnv(async (scriptName) => {
    executedScripts.push(scriptName);
    if (scriptName === 'xhs-metrics.mjs') {
      return { ok: true, records: [], noteCountHint: 'account_empty' };
    }
    return { ok: true, records: [] };
  });
  installPlatformForTest(env.store, 'xhs');
  env.store.mutate((s) => {
    s.platforms = { douyin: { enabled: false }, xhs: { enabled: true } };
    s.raceMetrics = [];
    // 模拟历史未标平台但实际跑了抖店的同步任务
    s.tasks.unshift({
      taskId: 'tsk_legacy_dy_sync',
      command: 'fetch_metrics',
      status: 'done',
      prompt: '连接 Ego (Lite) 抓取小红书与抖音图文曝光/赞藏/出单数据并回写赛马榜',
      contextRefs: { contentType: 'note' },
      logs: [{ ts: new Date().toISOString(), msg: '连接抖店「图文运营 → 图文管理」，读取实时观看次数与成交数据…' }],
    });
  });

  // 1) 未显式传 platform 时（如旧客户端/定时任务），停用抖音后应只调用 xhs-metrics.mjs，绝不调用抖店脚本
  const syncTask = env.service.dispatchTask({
    command: 'fetch_metrics',
    title: '同步数据',
    contextRefs: { contentType: 'note' },
  });
  await env.runner.executeTask(syncTask.taskId);
  assert.deepEqual(executedScripts, ['xhs-metrics.mjs'], '停用抖音后同步数据应仅执行 xhs-metrics.mjs，严禁调用抖店脚本');

  // 2) 读模型应自动过滤历史实际执行抖店日志的同步任务
  const viewState = env.service.getFullState();
  assert.equal((viewState.tasks || []).some((t) => t.taskId === 'tsk_legacy_dy_sync'), false, '停用抖音后不应再展示历史抖店同步任务');
});

test('同源一致性锁：单封面实况严禁跨案例混拼不同人的手/背景，同案例多张组套优先', async () => {
  const env = makeEnv(async () => ({ ok: true }));
  installPlatformForTest(env.store, 'xhs');
  env.store.ensureDirs();
  fs.writeFileSync(path.join(env.store.uploadsDir, 'live_case_a.mov'), 'mock-mov-a');
  fs.writeFileSync(path.join(env.store.uploadsDir, 'live_case_b.mov'), 'mock-mov-b');
  fs.writeFileSync(path.join(env.store.uploadsDir, 'live_case_c1.mov'), 'mock-mov-c1');
  fs.writeFileSync(path.join(env.store.uploadsDir, 'live_case_c2.mov'), 'mock-mov-c2');

  env.store.mutate((st) => {
    st.platforms = { xhs: { enabled: true, selectorsKey: 'xhsArk' }, douyin: { enabled: false, selectorsKey: 'douyin' } };
    st.baseProfiles = [{
      id: 'bp_coh',
      platform: 'xhs',
      title: '勃艮第红软边硬背透明手机壳',
      shortTitle: '勃艮第红透明壳',
      xhsProductId: 'xhs_item_coh',
      sellingPoints: ['酒红软边', '高清透明背板'],
      minPrice: 37.6,
      publishStatus: 'published',
      mainImages: ['001.jpg', '002.jpg', '003.jpg'],
    }];
    // 场景 1：两个不同案例（vr_a / vr_b）各 1 张单封面实况，且商品主图 001/002/003 曾被历史旧笔记引用（导致去重后 sourceKind='note'）
    st.graphicNotes = [
      {
        id: 'note_old_used_main',
        platform: 'xhs',
        baseProfileId: 'bp_coh',
        title: '历史旧笔记引用过商品主图',
        images: ['001.jpg', '002.jpg', '003.jpg'],
        liveMedia: [],
        publishStatus: 'unpublished',
      },
      {
        id: 'note_vr_a',
        platform: 'xhs',
        baseProfileId: 'bp_coh',
        viralRefId: 'vr_a',
        assetOnly: true,
        title: '案例A实况',
        images: ['001.jpg'],
        liveMedia: [{ image: '001.jpg', video: 'live_case_a.mov', isLive: true }],
        hasLivePhoto: true,
        publishStatus: 'draft',
      },
      {
        id: 'note_vr_b',
        platform: 'xhs',
        baseProfileId: 'bp_coh',
        viralRefId: 'vr_b',
        assetOnly: true,
        title: '案例B实况',
        images: ['002.jpg'],
        liveMedia: [{ image: '002.jpg', video: 'live_case_b.mov', isLive: true }],
        hasLivePhoto: true,
        publishStatus: 'draft',
      },
    ];
  });

  // 即使传入两个不同案例的实况 ID，也必须只选 1 个案例做 P1 实况封面 + 本品实拍细节图补足
  const singleOut = await env.runner.composeAndAssembleLiveNote({
    ids: ['med_live_case_a.mov', 'med_live_case_b.mov'],
    profileId: 'bp_coh',
  });
  assert.equal(singleOut.ok, true);
  assert.equal(singleOut.coherenceMode, 'single_cover_plus_details', '单封面不同案例必须走单封面+本品细节实拍结构');
  const singleLiveVideos = (singleOut.note.liveMedia || []).filter((x) => x.isLive && x.video).map((x) => x.video);
  assert.deepEqual(singleLiveVideos, ['live_case_a.mov'], '严禁把案例B的实况混拼进同一篇笔记');
  assert.equal(singleOut.note.images.length >= 3, true, '单封面实况应自动用本品实拍细节图补齐至少 3 张');

  // 场景 2：加入案例 C 的 2 张同源实况组套（同 viralRefId = vr_c），应优先成套组装
  env.store.mutate((st) => {
    st.graphicNotes.push(
      {
        id: 'note_vr_c1',
        platform: 'xhs',
        baseProfileId: 'bp_coh',
        viralRefId: 'vr_c',
        assetOnly: true,
        title: '案例C实况1',
        images: ['001.jpg'],
        liveMedia: [{ image: '001.jpg', video: 'live_case_c1.mov', isLive: true }],
        hasLivePhoto: true,
        publishStatus: 'draft',
      },
      {
        id: 'note_vr_c2',
        platform: 'xhs',
        baseProfileId: 'bp_coh',
        viralRefId: 'vr_c',
        assetOnly: true,
        title: '案例C实况2',
        images: ['002.jpg'],
        liveMedia: [{ image: '002.jpg', video: 'live_case_c2.mov', isLive: true }],
        hasLivePhoto: true,
        publishStatus: 'draft',
      },
    );
  });

  const setOut = await env.runner.composeAndAssembleLiveNote({
    ids: ['med_live_case_b.mov', 'med_live_case_c1.mov', 'med_live_case_c2.mov'],
    profileId: 'bp_coh',
  });
  assert.equal(setOut.ok, true);
  assert.equal(setOut.coherenceMode, 'same_case_set', '存在同案例多张实况时应优先走同案例组套');
  assert.equal(setOut.coherenceGroupKey, 'vr:vr_c', '应锁定 vr_c 同源分组');
  const setLiveVideos = (setOut.note.liveMedia || []).filter((x) => x.isLive && x.video).map((x) => x.video);
  assert.deepEqual(setLiveVideos, ['live_case_c1.mov', 'live_case_c2.mov'], '只应包含 vr_c 同源实况，绝不混入 vr_b');
});

test('极简高转化文案守卫：动态注入机型/色系标题锚点、哑光软边物理事实锁、纠偏贬义语病与单图禁提往后翻', async () => {
  const { composeOrderDrivenLiveNoteWithLlm } = await import('../core/drafting.mjs');
  let capturedPrompt = '';
  const mockDshCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-copy' }) };
      if (key === 'llm') {
        return {
          async prepareCall(req) {
            capturedPrompt += JSON.stringify(req || {});
            return {
              config: {},
              async *stream(messages) {
                capturedPrompt += JSON.stringify(messages || {});
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    title: '18pm勃艮第红套这壳太绝🍷',
                    body: '拆开快递就被壳边膈应到了，高透背板真显原机色🥹\n想看细节的姐妹往后面翻翻',
                    hashtags: ['iPhone18ProMax手机壳', '勃艮第红手机壳'],
                    selectedAssetIds: ['med_single_1.mov'],
                    selectionReason: '单图实况测试',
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

  const res = await composeOrderDrivenLiveNoteWithLlm({
    dshCtx: mockDshCtx,
    profile: {
      id: 'bp_copy_guard',
      title: '勃艮第红软边透明壳适用苹果iPhone18promax手机壳裸机感硅胶',
      shortTitle: '勃艮第红透明壳',
      sellingPoints: ['勃艮第红'],
      minPrice: 37.6,
    },
    candidateAssets: [{ id: 'med_single_1.mov', mediaType: 'live', title: '实况1', sourceKind: 'note' }],
    maxPick: 1,
  });

  assert.equal(res.ok, true);
  assert.equal(capturedPrompt.includes('18pm'), true, 'Prompt 应动态提取机型锚点 18pm');
  assert.equal(capturedPrompt.includes('勃艮第红'), true, 'Prompt 应动态提取色系锚点');
  assert.equal(capturedPrompt.includes('哑光不透明软边材质'), true, 'Prompt 应锁定哑光软边不透明事实防止杜撰透光红边');
  assert.equal(capturedPrompt.includes('40~85 字'), true, 'Prompt 应约束正文为 40~85 字简短口语、有温度、活人感强的短句');
  assert.equal(capturedPrompt.includes('颜值配色'), true, 'Prompt 应聚焦颜值配色主轴');
  assert.equal(capturedPrompt.includes('有温度的精准人群短互动问句'), true, 'Prompt 应要求结尾带温暖精准人群高评论率短问句');
  assert.equal(res.body.includes('膈应'), false, '后置守卫应自动纠偏“膈应”等贬义语病');
  assert.equal(res.body.includes('惊艳'), true, '“被壳边膈应到了”应纠偏为“被壳边惊艳到了”');
  assert.equal(res.body.includes('往后面翻'), false, '单图时后置守卫应剥离“往后面翻”穿帮话术');
});
