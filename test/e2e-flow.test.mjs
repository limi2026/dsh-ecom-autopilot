import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStandaloneServer } from '../server.mjs';
import { Store } from '../core/store.mjs';
import { createService } from '../core/mcp-tools.mjs';
import { installPlatformForTest, makeFixtureMediaRoot } from './fixtures.mjs';

async function jsonReq(baseUrl, route, opts = {}) {
  const res = await fetch(`${baseUrl}/ecom-autopilot${route}`, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('完整闭环 E2E：素材建主卡 → 裂变副卡入队 → 发车断点续跑回写ID → 同步赛马 → 下架零曝光', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-e2e-'));
  const store = new Store({
    dataFile: path.join(tmpDir, 'store.json'),
    mediaRoot: makeFixtureMediaRoot(),
  });
  installPlatformForTest(store, 'douyin');
  const service = createService(store);
  const { server } = createStandaloneServer({ store, service });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 0. 验证只读图片服务可读取 001.jpg，且拒绝 .MP4 视频文件
    const imgRes = await fetch(`${baseUrl}/ecom-autopilot/media/001.jpg`);
    assert.equal(imgRes.status, 200);
    assert.ok((imgRes.headers.get('content-type') || '').startsWith('image/'));

    const mp4Res = await fetch(`${baseUrl}/ecom-autopilot/media/001-01.MP4`);
    assert.equal(mp4Res.status, 404);

    // 1. 从 素材/002.jpg 新建主卡（并验证低价会被底价锁拦截）
    const badProfileRes = await jsonReq(baseUrl, '/profiles', {
      method: 'POST',
      body: {
        cardType: '主卡',
        code: '379012776055139001',
        title: '适用iPhone18ProMax高透抗黄防摔手机壳 E2E主卡',
        shortTitle: 'E2E高透主卡',
        mainImages: ['002.jpg', '003.jpg'],
        detailImages: ['002.jpg'],
        minPrice: 18.0,
        specs: [{ color: '高透经典版', model: 'iPhone 18 Pro Max', price: 12.9, stock: 300, previewImg: '002.jpg' }],
      },
    });
    assert.equal(badProfileRes.status, 400);
    assert.equal(badProfileRes.data.code, 'FLOOR_PRICE_VIOLATION');

    const mainRes = await jsonReq(baseUrl, '/profiles', {
      method: 'POST',
      body: {
        cardType: '主卡',
        code: '379012776055139001',
        title: '适用iPhone18ProMax高透抗黄防摔手机壳 E2E主卡',
        shortTitle: 'E2E高透主卡',
        mainImages: ['002.jpg', '003.jpg'],
        detailImages: ['002.jpg'],
        minPrice: 18.0,
        specs: [
          { color: '高透经典版', model: 'iPhone 18 Pro Max', price: 21.9, stock: 300, previewImg: '002.jpg' },
          { color: '高透MagSafe磁吸版', model: 'iPhone 18 Pro Max', price: 26.9, stock: 200, previewImg: '003.jpg' },
        ],
      },
    });
    assert.equal(mainRes.status, 200);
    const mainProfile = mainRes.data.data;
    assert.equal(mainProfile.cardType, '主卡');

    // 2. 派发 generate_image 任务，模拟 Harness Agent 拉取并调用 save_generated_card 落库副卡入队
    const genTaskRes = await jsonReq(baseUrl, '/tasks', {
      method: 'POST',
      body: {
        command: 'generate_image',
        prompt: '基于E2E主卡按已出单爆款裂变 1 张磁吸版主图',
        contextRefs: { profileId: mainProfile.id, viralRefId: 'vr1', avoidZeroExposure: true },
      },
    });
    assert.equal(genTaskRes.status, 200);
    const genTask = genTaskRes.data.data;

    const pendingGen = await jsonReq(baseUrl, '/mcp/get_pending_tasks', {
      method: 'POST',
      body: { command: 'generate_image' },
    });
    assert.ok(pendingGen.data.data.tasks.some((t) => t.taskId === genTask.taskId));

    const saveCardRes = await jsonReq(baseUrl, '/mcp/save_generated_card', {
      method: 'POST',
      body: {
        taskId: genTask.taskId,
        profile: { parentId: mainProfile.id, mainImages: ['003.jpg'] },
        queueItem: {
          title: '适用iPhone18ProMax磁吸高透壳 MagSafe强磁极简商务款',
          skuBind: '高透MagSafe磁吸版',
          price: 26.9,
          image: '003.jpg',
          tags: 'MagSafe强磁, 商务极简',
        },
      },
    });
    assert.equal(saveCardRes.status, 200);
    const savedProfileId = saveCardRes.data.data.profileId;
    const savedSetId = saveCardRes.data.data.imageSetId;
    const queueId = saveCardRes.data.data.queueId;
    assert.equal(savedProfileId, mainProfile.id, '生成商品卡应落库为目标商品的新套图而非克隆副卡');
    assert.ok(savedSetId, '应生成独立 imageSetId');
    assert.equal(saveCardRes.data.data.imageSet.publishStatus, 'unpublished');
    assert.equal(saveCardRes.data.data.imageSet.douyinProductId, '');
    assert.deepEqual(
      saveCardRes.data.data.profile.detailImages,
      saveCardRes.data.data.profile.mainImages,
      '新套图详情图应默认实时同步该套图主图',
    );

    // 3. 派发 publish_product 任务，先模拟 waiting_auth 断点暂停，再断点续跑回写抖店商品 ID
    const pubTaskRes = await jsonReq(baseUrl, '/tasks', {
      method: 'POST',
      body: {
        command: 'publish_product',
        prompt: '发布新生成的磁吸套图商品卡',
        contextRefs: { queueIds: [queueId] },
      },
    });
    assert.equal(pubTaskRes.status, 200);
    const pubTask = pubTaskRes.data.data;
    assert.deepEqual(pubTask.jitterSec, [15, 45]);

    const authPauseRes = await jsonReq(baseUrl, '/mcp/update_publish_status', {
      method: 'POST',
      body: {
        taskId: pubTask.taskId,
        items: [{ queueId, status: 'waiting_auth', error: '触发抖店滑块验证' }],
      },
    });
    assert.equal(authPauseRes.status, 200);
    assert.equal(authPauseRes.data.data.taskStatus, 'waiting_auth');

    const resumeRes = await jsonReq(baseUrl, `/tasks/${pubTask.taskId}/resume`, { method: 'POST' });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.data.data.status, 'pending');

    const pubDoneRes = await jsonReq(baseUrl, '/mcp/update_publish_status', {
      method: 'POST',
      body: {
        taskId: pubTask.taskId,
        items: [{ queueId, status: 'published', douyinProductId: '3790999888777666' }],
      },
    });
    assert.equal(pubDoneRes.status, 200);
    assert.equal(pubDoneRes.data.data.taskStatus, 'done');

    // 校验发布状态与抖店 ID 已回写到对应套图且不覆盖主品锚点 code
    const archiveRes = await jsonReq(baseUrl, '/mcp/get_product_archive', {
      method: 'POST',
      body: { id: savedProfileId },
    });
    assert.equal(archiveRes.data.data.items[0].code, mainProfile.code, '发布衍生套图严禁覆盖主品锚点编码');
    const publishedSet = archiveRes.data.data.items[0].imageSets.find((s) => s.id === savedSetId);
    assert.equal(publishedSet.publishStatus, 'published');
    assert.equal(publishedSet.douyinProductId, '3790999888777666');
    assert.ok(archiveRes.data.data.items[0].publishedAt);

    // 4. 派发 fetch_metrics 同步赛马数据
    const syncTaskRes = await jsonReq(baseUrl, '/tasks', {
      method: 'POST',
      body: { command: 'fetch_metrics', prompt: '同步最新赛马曝光与出单' },
    });
    const syncTask = syncTaskRes.data.data;
    const syncRes = await jsonReq(baseUrl, '/mcp/sync_race_metrics', {
      method: 'POST',
      body: {
        taskId: syncTask.taskId,
        records: [{ douyinProductId: '3790999888777666', baseProfileId: savedProfileId, imageSetId: savedSetId, exposure: 1680, orders: 3, daysZeroExposure: 0 }],
        errors: [],
      },
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.data.data.records[0].status, '优胜加推');

    // 5. 派发 delist_product 下架连续 7 天零曝光零出单衍生套图 race_003，同时确认防误删硬锁拦截主品锚点与已出单卡
    const badDelist = await jsonReq(baseUrl, '/tasks', {
      method: 'POST',
      body: { command: 'delist_product', prompt: '尝试下架主卡', contextRefs: { raceIds: ['race_002'] } },
    });
    assert.equal(badDelist.status, 400);
    assert.equal(badDelist.data.code, 'DELIST_GUARD_BLOCKED');

    const delistTaskRes = await jsonReq(baseUrl, '/tasks', {
      method: 'POST',
      body: { command: 'delist_product', prompt: '清理 7 天零曝光套图' },
    });
    assert.equal(delistTaskRes.status, 200);
    const delistTask = delistTaskRes.data.data;
    assert.deepEqual(delistTask.contextRefs.raceIds, ['race_003']);

    const delistSyncRes = await jsonReq(baseUrl, '/mcp/sync_race_metrics', {
      method: 'POST',
      body: {
        taskId: delistTask.taskId,
        records: [{ id: 'race_003', status: '已下架' }],
        errors: [],
      },
    });
    assert.equal(delistSyncRes.status, 200);
    assert.equal(delistSyncRes.data.data.delistedCount, 1);
    const delistedArch = await jsonReq(baseUrl, '/mcp/get_product_archive', {
      method: 'POST',
      body: { id: 'bp1' },
    });
    const delistedSet = delistedArch.data.data.items[0].imageSets.find((s) => s.id === 'set_bp4_sub');
    assert.equal(delistedSet.publishStatus, 'delisted', '下架仅标记对应衍生套图已下架，不影响主品状态');
    assert.notEqual(delistedArch.data.data.items[0].publishStatus, 'delisted');

    // 5.5 验证更新套图主图后，对应详情图与今日发车/赛马榜缩略图自动同步
    const newImgName = store.saveUploadedImage('sync_thumb.png', Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d6cc390000000049454e44ae426082',
      'hex',
    ));
    const targetBefore = (await jsonReq(baseUrl, '/state')).data.data.baseProfiles.find((p) => p.id === savedProfileId);
    const syncMainRes = await jsonReq(baseUrl, '/profiles', {
      method: 'POST',
      body: {
        ...targetBefore,
        activeImageSetId: savedSetId,
        imageSets: targetBefore.imageSets.map((s) => (s.id === savedSetId ? { ...s, mainImages: [newImgName] } : s)),
      },
    });
    assert.equal(syncMainRes.status, 200);
    assert.deepEqual(syncMainRes.data.data.detailImages, [newImgName], '修改套图主图后详情图应实时同步');
    const stateAfterSync = (await jsonReq(baseUrl, '/state')).data.data;
    const syncedRace = stateAfterSync.raceMetrics.find((r) => r.imageSetId === savedSetId);
    assert.equal(syncedRace.image, newImgName, '赛马榜对应套图缩略图应与套图主图同步');
    const syncedQueue = stateAfterSync.queue.find((q) => q.id === queueId);
    assert.equal(syncedQueue.image, newImgName, '今日发车对应套图缩略图应与套图主图同步');

    const sessBindRes = await jsonReq(baseUrl, `/tasks/${genTask.taskId}/session`, {
      method: 'PATCH',
      body: { sessionId: 'sess_dsh_demo_001' },
    });
    assert.equal(sessBindRes.status, 200);
    assert.equal(sessBindRes.data.data.sessionId, 'sess_dsh_demo_001');

    // 6. 验证前端首页与 client.js 可正常提供服务且无禁用营销词
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const jsRes = await fetch(`${baseUrl}/client.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();
    assert.equal(jsText.includes('data-launch-sub="published"'), false, '今日发车仅保留待发布队列，已发布记录统一流转至赛马榜');
    for (const forbidden of ['AI 智能', '一键自动', '深度拆解', '魔法', '赋能', '让 Agent 去']) {
      assert.equal(jsText.includes(forbidden), false, `client.js 不得包含禁用修饰词：${forbidden}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
