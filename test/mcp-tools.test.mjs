import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../core/store.mjs';
import { MCP_TOOL_DEFINITIONS, createService } from '../core/mcp-tools.mjs';
import { createMcpDispatcher } from '../mcp-server.mjs';
import { GuardError } from '../core/guards.mjs';
import { installPlatformForTest, makeFixtureMediaRoot } from './fixtures.mjs';

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-autopilot-test-'));
  const store = new Store({
    dataFile: path.join(dir, 'store.json'),
    mediaRoot: makeFixtureMediaRoot(),
  });
  installPlatformForTest(store, 'douyin');
  const service = createService(store);
  return { dir, store, service };
}

test('初始化种子数据严格仅导入 001.jpg/002.jpg/003.jpg 且完全忽略 .MP4 视频', () => {
  const { store } = makeTempEnv();
  const state = store.read();
  assert.deepEqual(state.importedSeedImages, ['001.jpg', '002.jpg', '003.jpg']);
  const serialized = JSON.stringify(state);
  assert.equal(/\.mp4/i.test(serialized), false, '种子数据不得包含任何 MP4 视频引用');
  assert.equal(serialized.includes('004.jpg'), false, '初始化不得导入未指定的 004.jpg');
});

test('MCP JSON-RPC 2.0 协议暴露精确 9 个纯读写工具', async () => {
  const { service } = makeTempEnv();
  const dispatch = createMcpDispatcher(service);

  const initRes = await dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initRes.result.serverInfo.name, 'dsh-ecom-autopilot');

  const listRes = await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(listRes.result.tools.length, MCP_TOOL_DEFINITIONS.length);
  assert.ok(listRes.result.tools.some((t) => t.name === 'update_site_selectors'));
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    MCP_TOOL_DEFINITIONS.map((t) => t.name),
  );

  const ctxRes = await dispatch({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'resolve_bot_context', arguments: { query: '按已出单爆款裂变磁吸壳，避开零曝光词' } },
  });
  assert.equal(ctxRes.result.isError, false);
  const parsed = JSON.parse(ctxRes.result.content[0].text);
  assert.ok(parsed.chips.some((c) => c.type === 'profile'));
  assert.ok(parsed.chips.some((c) => c.type === 'viral'));
  assert.ok(parsed.chips.some((c) => c.type === 'negative'));
});

test('save_generated_card 自动继承主卡落库副卡并入队，同时拦截低价与违禁词', () => {
  const { store, service } = makeTempEnv();

  // 低于底价拦截
  assert.throws(
    () => service.saveGeneratedCard({
      profile: { parentId: 'bp1', title: 'iPhone18ProMax 超薄极简透明壳 商务冷光版' },
      queueItem: {
        title: 'iPhone18ProMax 超薄极简透明壳 商务冷光版',
        skuBind: '高透经典版',
        price: 9.9,
        image: '001.jpg',
      },
    }),
    (err) => err instanceof GuardError && err.code === 'FLOOR_PRICE_VIOLATION',
  );

  // 正常落库为目标商品的新套图并推入今日发车（不克隆副卡）
  const beforeProfileCount = store.read().baseProfiles.length;
  const saved = service.saveGeneratedCard({
    profile: { parentId: 'bp1', mainImages: ['003.jpg'] },
    queueItem: {
      title: 'iPhone18ProMax 商务深色桌面高透壳 镜头全包款',
      skuBind: '高透经典版',
      price: 21.9,
      image: '003.jpg',
      tags: '商务极简, 高透防摔',
    },
  });

  assert.equal(saved.ok, true);
  assert.equal(saved.profileId, 'bp1');
  assert.ok(saved.imageSetId);
  assert.equal(store.read().baseProfiles.length, beforeProfileCount, '不应新增副卡克隆');
  assert.equal(saved.queueItem.baseProfileId, 'bp1');
  assert.equal(saved.queueItem.imageSetId, saved.imageSetId);
  assert.deepEqual(saved.profile.detailImages, saved.profile.mainImages, '新套图详情图应默认实时同步该套图主图');

  // 1) 生成阶段不再拦截同标题重复生成（支持生图不满意/重做择优）
  const saved2 = service.saveGeneratedCard({
    profile: { parentId: 'bp1', mainImages: ['003.jpg'] },
    queueItem: {
      title: 'iPhone18ProMax 商务深色桌面高透壳 镜头全包款',
      skuBind: '高透经典版',
      price: 21.9,
      image: '003.jpg',
    },
  });
  assert.equal(saved2.ok, true);
  assert.equal(saved2.queueItem.qcPassed, true);

  // 2) 同批次同时勾选 2 条重复标题商品卡发车 -> 被同批次重复拦截
  assert.throws(
    () => service.dispatchTask({
      command: 'publish_product',
      contextRefs: { queueIds: [saved.queueId, saved2.queueId] },
    }),
    (err) => err instanceof GuardError && err.code === 'DUPLICATE_7D_BLOCKED',
  );

  // 3) 单独发车其中 1 条（另一条仅为草稿）-> 放行，草稿不拦截发车
  const pubTask = service.dispatchTask({
    command: 'publish_product',
    contextRefs: { queueIds: [saved.queueId] },
  });
  assert.equal(pubTask.command, 'publish_product');

  // 4) 第 1 条正式上架后，第 2 条同载体同标题商品卡被 QC 标红并在发车时拦截
  service.updatePublishStatus({
    taskId: pubTask.taskId,
    items: [{ queueId: saved.queueId, status: 'published', douyinProductId: '3790999990001' }],
  });
  const q2AfterPub = store.read().queue.find((q) => q.id === saved2.queueId);
  assert.equal(q2AfterPub.qcPassed, false);
  assert.match(q2AfterPub.qcError, /重复/);
  assert.throws(
    () => service.dispatchTask({
      command: 'publish_product',
      contextRefs: { queueIds: [saved2.queueId] },
    }),
    (err) => err instanceof GuardError && err.code === 'DUPLICATE_7D_BLOCKED',
  );

  // 5) 微调第 2 条标题后自动恢复可发车状态
  const edited2 = service.updateQueueItem(saved2.queueId, { title: 'iPhone18ProMax 咖啡厅实拍高透防摔保护壳' });
  assert.equal(edited2.qcPassed, true);

  // 6) 跨载体隔离 + updateQueueItem 不误杀图文（不触发 SKU_BIND_MISMATCH）
  const savedNote = service.saveGeneratedNote({
    note: {
      baseProfileId: 'bp1',
      douyinProductId: '3790999990001',
      title: 'iPhone18ProMax 商务深色桌面高透壳 镜头全包款',
      body: '实拍高透护机分享，还原新机配色质感。',
      hashtags: ['透明手机壳', '高透防摔'],
      images: ['001.jpg', '002.jpg', '003.jpg'],
    },
  });
  assert.equal(savedNote.ok, true);
  assert.equal(savedNote.queueItem.qcPassed, true, '已上架商品卡不得跨载体拦截同标题图文');
  const toggledNote = service.updateQueueItem(savedNote.queueId, { checked: false });
  assert.equal(toggledNote.qcPassed, true, '编辑/勾选图文队列条目不得误触发商品卡 SKU_BIND_MISMATCH');

  // 7) 部分成功图文（仅 1~2 张图）允许落库为草稿，不丢弃已生成图片，但发布前仍严格拦截 3~9 张硬锁
  const partialNote = service.saveGeneratedNote({
    note: {
      baseProfileId: 'bp1',
      douyinProductId: '3790999990001',
      title: '部分生图成功图文草稿测试',
      images: ['001.jpg', '002.jpg'],
    },
  });
  assert.equal(partialNote.ok, true);
  assert.equal(partialNote.queueItem.qcPassed, false);
  assert.match(partialNote.queueItem.qcError, /3~9 张/);
  assert.throws(
    () => service.dispatchTask({
      command: 'publish_product',
      contextRefs: { queueIds: [partialNote.queueId] },
    }),
    (err) => err instanceof GuardError && err.code === 'NOTE_IMAGE_COUNT_INVALID',
  );
});

test('sync_race_metrics 遇 errors 熔断拒绝覆盖，且下架严格受防误删硬锁保护', () => {
  const { service } = makeTempEnv();
  const before = service.getRaceMetrics().items.find((x) => x.id === 'race_001');
  assert.equal(before.exposure, 2150);

  // errors 非空必须熔断不覆盖
  assert.throws(
    () => service.syncRaceMetrics({
      records: [{ id: 'race_001', exposure: 0, orders: 0 }],
      errors: ['抖店登录失效，触发 waiting_auth'],
    }),
    (err) => err instanceof GuardError && err.code === 'SYNC_ABORTED_ON_ERRORS',
  );
  const afterErr = service.getRaceMetrics().items.find((x) => x.id === 'race_001');
  assert.equal(afterErr.exposure, 2150);

  // 试图下架主卡 race_002（bp1 主卡）被硬锁拦截
  assert.throws(
    () => service.syncRaceMetrics({
      records: [{ id: 'race_002', status: '已下架' }],
      errors: [],
    }),
    (err) => err instanceof GuardError && err.code === 'DELIST_GUARD_BLOCKED',
  );

  // 试图下架已出单副卡 race_001 被硬锁拦截
  assert.throws(
    () => service.syncRaceMetrics({
      records: [{ id: 'race_001', status: '已下架' }],
      errors: [],
    }),
    (err) => err instanceof GuardError && err.code === 'DELIST_GUARD_BLOCKED',
  );

  // 合法下架连续 7 天零曝光零出单副卡 race_003 成功并沉淀避坑词
  const res = service.syncRaceMetrics({
    records: [{ id: 'race_003', status: '已下架' }],
    errors: [],
  });
  assert.equal(res.ok, true);
  assert.equal(res.delistedCount, 1);
  const updated = service.getRaceMetrics().items.find((x) => x.id === 'race_003');
  assert.equal(updated.status, '已下架');
});
