import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../core/store.mjs';
import { MCP_TOOL_DEFINITIONS, createService } from '../core/mcp-tools.mjs';
import { createMcpDispatcher } from '../mcp-server.mjs';
import { GuardError } from '../core/guards.mjs';
import { renderMobileDailyPackPage, renderMobilePublishPage, resolveMobileCartInfo } from '../core/mobile-publish.mjs';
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

test('update_publish_status 支持小红书 xhsNoteId / xhsProductId 回写并写入真实平台字段', () => {
  const { store, service } = makeTempEnv();

  // 1) 小红书静态图文：无 douyinProductId 也能发布，回写 xhsNoteId 后同步笔记/赛马/队列
  const noteId = 'note_xhs_fallback_1';
  const qNoteId = 'q_xhs_fallback_1';
  store.mutate((st) => {
    st.graphicNotes.push({
      id: noteId,
      contentType: 'note',
      noteType: 'cart',
      baseProfileId: 'bp1',
      douyinProductId: '',
      title: '小红书千帆回写测试静态图文',
      body: '真实开箱体验分享正文',
      hashtags: ['苹果18手机壳'],
      images: ['001.jpg', '002.jpg'],
      publishStatus: 'ready',
    });
    st.queue.push({
      id: qNoteId,
      contentType: 'note',
      noteType: 'cart',
      noteId,
      baseProfileId: 'bp1',
      douyinProductId: '',
      title: '小红书千帆回写测试静态图文',
      image: '001.jpg',
      checked: true,
      qcPassed: true,
      publishStatus: 'ready',
    });
  });
  const noteTask = service.dispatchTask({
    command: 'publish_product',
    contextRefs: { queueIds: [qNoteId], publishPlatform: 'xhs' },
  });
  assert.throws(
    () => service.updatePublishStatus({
      taskId: noteTask.taskId,
      items: [{ queueId: qNoteId, status: 'published', proofImage: 'proof.png' }],
    }),
    (err) => err.code === 'PUBLISH_UNVERIFIED',
    '仅靠 proofImage 无真实 xhsNoteId 必须拒绝标记已发布',
  );
  service.updatePublishStatus({
    taskId: noteTask.taskId,
    items: [{ queueId: qNoteId, status: 'published', xhsNoteId: '6ac88800000000001b009999', proofImage: 'proof.png' }],
  });
  const stAfter = store.read();
  const noteAfter = stAfter.graphicNotes.find((n) => n.id === noteId);
  const qNoteAfter = stAfter.queue.find((q) => q.id === qNoteId);
  const raceAfter = stAfter.raceMetrics.find((r) => r.noteId === noteId);
  assert.equal(noteAfter.publishStatus, 'published');
  assert.equal(noteAfter.platform, 'xhs');
  assert.equal(noteAfter.xhsNoteId, '6ac88800000000001b009999');
  assert.equal(noteAfter.douyinNoteId, '6ac88800000000001b009999');
  assert.equal(qNoteAfter.xhsNoteId, '6ac88800000000001b009999');
  assert.equal(qNoteAfter.douyinNoteId, '6ac88800000000001b009999');
  assert.equal(qNoteAfter.platform, 'xhs');
  assert.ok(raceAfter && raceAfter.platform === 'xhs' && raceAfter.xhsNoteId === '6ac88800000000001b009999');
  assert.equal(service.getTask(noteTask.taskId).status, 'done');

  // 2) 小红书店铺商品上架：回写 xhsProductId 同步商品档案 xhsProductId/platform 与赛马记录
  service.updatePublishStatus({
    items: [{ queueId: 'q_001', status: 'published', xhsProductId: '6b238ecc23c7910001d7b995', proofImage: 'proof_prod.png' }],
  });
  const stCard = store.read();
  const profileAfter = stCard.baseProfiles.find((p) => p.id === 'bp1');
  const qCardAfter = stCard.queue.find((q) => q.id === 'q_001');
  const raceCard = stCard.raceMetrics.find((r) => r.itemId === 'q_001');
  assert.equal(profileAfter.xhsProductId, '6b238ecc23c7910001d7b995');
  assert.equal(profileAfter.platform, 'xhs');
  assert.equal(qCardAfter.xhsProductId, '6b238ecc23c7910001d7b995');
  // 历史平台的专用 ID 不覆盖；兼容旧读取器时仅将真实千帆 ID 作为赛马榜的展示用 douyinProductId 回退。
  assert.equal(qCardAfter.douyinProductId, '');
  if (profileAfter.platform !== 'xhs') assert.equal(profileAfter.douyinProductId, '');
  assert.ok(raceCard && raceCard.platform === 'xhs' && raceCard.douyinProductId === '6b238ecc23c7910001d7b995');

  // 3) 小红书赛马数据按 xhsNoteId 精准匹配已有赛马记录而非重复新增
  const beforeCount = store.read().raceMetrics.length;
  service.syncRaceMetrics({
    records: [{
      contentType: 'note',
      platform: 'xhs',
      xhsNoteId: '6ac88800000000001b009999',
      title: '小红书千帆回写测试静态图文',
      exposure: 860,
      clicks: 42,
      orders: 0,
    }],
  });
  const stSynced = store.read();
  assert.equal(stSynced.raceMetrics.length, beforeCount, 'xhsNoteId 命中已有赛马记录时不得重复新增');
  assert.equal(stSynced.raceMetrics.find((r) => r.noteId === noteId).exposure, 860);
});

test('store.mutate 失败自动回滚 + 多条目发布部分失败不留下半写入脏状态', () => {
  const { store, service } = makeTempEnv();
  const beforeQuota = Number(store.read().quota.publishedToday || 0);
  assert.throws(
    () => service.updatePublishStatus({
      items: [
        { queueId: 'q_001', status: 'published', douyinProductId: '3899000011112222333' },
        { queueId: 'q_002', status: 'published' }, // 缺真实 ID，必抛 PUBLISH_UNVERIFIED
      ],
    }),
    (err) => err.code === 'PUBLISH_UNVERIFIED',
  );
  const st = store.read();
  assert.equal(st.queue.find((q) => q.id === 'q_001').publishStatus, 'ready', '首条已写入状态须随失败整体回滚');
  assert.equal(st.raceMetrics.some((r) => r.itemId === 'q_001'), false, '失败回滚后不得残留赛马记录');
  assert.equal(Number(st.quota.publishedToday || 0), beforeQuota, '失败回滚后当日发布计数不得增加');
});

test('POST /upload-image 放宽 JSON 上限：超过 2MB 的真实照片 dataUrl 可正常上传入库', async () => {
  const http = await import('node:http');
  const { createHttpHandler } = await import('../core/http-handler.mjs');
  const { store, service } = makeTempEnv();
  const handler = createHttpHandler({ store, service });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const imgBuf = Buffer.alloc(3 * 1024 * 1024, 0x5a);
    const dataUrl = `data:image/png;base64,${imgBuf.toString('base64')}`;
    const res = await fetch(`http://127.0.0.1:${port}/ecom-autopilot/upload-image`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'real_photo_3mb.png', dataUrl }),
    });
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    assert.equal(json.ok, true);
    assert.ok(json.data.filename.endsWith('.png'));
    const saved = fs.readFileSync(path.join(store.uploadsDir, json.data.filename));
    assert.equal(saved.length, imgBuf.length, '3MB 原图须完整落盘，不得被 2MB JSON 默认上限误拦');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('平台能力守卫：小红书图文/商品不提供清理与重新上架能力时读模型禁用按钮且派发被拦截', () => {
  const { store, service } = makeTempEnv();
  store.mutate((st) => {
    st.graphicNotes.push({
      id: 'note_xhs_cleanup_probe',
      contentType: 'note',
      platform: 'xhs',
      xhsNoteId: '6ac88800000000001b008888',
      baseProfileId: 'bp1',
      title: '小红书零曝光待清理探测图文',
      body: '测试正文',
      images: ['001.jpg', '002.jpg', '003.jpg'],
      publishStatus: 'published',
    });
    st.raceMetrics.push({
      id: 'race_xhs_cleanup_probe',
      contentType: 'note',
      platform: 'xhs',
      noteId: 'note_xhs_cleanup_probe',
      baseProfileId: 'bp1',
      xhsNoteId: '6ac88800000000001b008888',
      douyinNoteId: '6ac88800000000001b008888',
      title: '小红书零曝光待清理探测图文',
      status: '待下架',
      exposure: 0,
      clicks: 0,
      orders: 0,
      daysZeroExposure: 10,
      daysOnline: 10,
    });
    st.raceMetrics.push({
      id: 'race_xhs_relist_probe',
      contentType: 'card',
      platform: 'xhs',
      baseProfileId: 'bp1',
      douyinProductId: '6b238ecc23c7910001d70001',
      title: '小红书已下架商品探测卡',
      price: 29.9,
      status: '已下架',
      exposure: 0,
      clicks: 0,
      orders: 0,
    });
  });
  const info = service.getRaceMetrics();
  const xhsNoteRow = info.items.find((r) => r.id === 'race_xhs_cleanup_probe');
  assert.equal(xhsNoteRow.platform, 'xhs');
  assert.equal(xhsNoteRow.canDelist, false, '小红书未声明 note.cleanup 能力时不得显示批量清理');
  assert.equal(xhsNoteRow.canSingleDelist, false, '小红书未声明 note.cleanup 能力时不得显示单条清理');
  assert.match(xhsNoteRow.delistBlockReason, /不支持自动清理/);
  assert.throws(
    () => service.dispatchTask({ command: 'delist_product', contextRefs: { raceIds: [xhsNoteRow.id], manualSingle: true } }),
    (err) => err.code === 'PLATFORM_CAPABILITY_UNAVAILABLE',
  );
  assert.throws(
    () => service.dispatchTask({ command: 'publish_product', contextRefs: { mode: 'relist', raceIds: ['race_xhs_relist_probe'] } }),
    (err) => err.code === 'PLATFORM_CAPABILITY_UNAVAILABLE',
  );
});

test('assembleNoteFromMedia: 传入已删除/隐藏旧 profileId 时自动绑定当前启用平台有效商品，无有效商品则拒绝生成孤儿图文', () => {
  const { store, service } = makeTempEnv();
  store.mutate((st) => {
    st.platforms = {
      xhs: { ...(st.platforms?.xhs || {}), enabled: true },
      douyin: { ...(st.platforms?.douyin || {}), enabled: false },
    };
    st.baseProfiles[0].platform = 'xhs';
  });
  const asset = service.listMediaAssets().find((a) => a && (a.baseProfileId === 'bp1' || !a.baseProfileId));
  assert.ok(asset, '测试夹具应至少存在一条归属当前商品或共享的素材');

  const out = service.assembleNoteFromMedia({ ids: [asset.id], profileId: 'bp_deleted_missing' });
  assert.equal(out.ok, true);
  assert.equal(out.note.baseProfileId, 'bp1', '不得把已删除/隐藏 profileId 写入图文');
  const raw = store.read();
  assert.equal(raw.graphicNotes.find((n) => n.id === out.note.id).baseProfileId, 'bp1');
  assert.equal(raw.queue.find((q) => q.noteId === out.note.id).baseProfileId, 'bp1');

  store.mutate((st) => {
    st.baseProfiles = st.baseProfiles.map((p) => ({ ...p, publishStatus: 'delisted' }));
  });
  assert.throws(
    () => service.assembleNoteFromMedia({ ids: [asset.id], profileId: 'bp_deleted_missing' }),
    (err) => err.code === 'NOT_FOUND',
    '当前启用平台无有效商品时应拒绝组装，避免生成孤儿 baseProfileId 图文',
  );
});

test('发布平台守卫：未安装平台、停用平台在派发 publish_product 前本地 0-Token 拦截', () => {
  const { store, service } = makeTempEnv();
  assert.throws(
    () => service.dispatchTask({ command: 'publish_product', contextRefs: { queueIds: ['q_001'], publishPlatform: 'not-exist' } }),
    (err) => err.code === 'PLATFORM_NOT_INSTALLED',
  );
  store.mutate((st) => { st.platforms.douyin.enabled = false; });
  assert.throws(
    () => service.dispatchTask({ command: 'publish_product', contextRefs: { queueIds: ['q_001'] } }),
    (err) => err.code === 'PLATFORM_DISABLED',
  );
});

test('队列 QC 按平台区分：小红书静态图文 2 图且无抖店商品 ID 不被抖店挂车门槛误判', () => {
  const { service } = makeTempEnv();
  const saved = service.saveGeneratedNote({
    note: {
      platform: 'xhs',
      baseProfileId: 'bp1',
      title: '小红书静态两图质检测试款',
      body: '真实开箱体验分享正文',
      hashtags: ['苹果18手机壳'],
      images: ['001.jpg', '002.jpg'],
    },
  });
  assert.equal(saved.queueItem.platform, 'xhs');
  assert.equal(saved.queueItem.qcPassed, true, '小红书静态图文不应被抖店挂车 3~9 图/商品已上架门槛误拦');
  assert.equal(saved.queueItem.checked, true);
  assert.equal(saved.queueItem.qcError, '');
});

test('实况组装默认挂车与手机落地页挂车搜品词提示：有 xhsProductId 时默认 cart，显式 organic 可覆盖', () => {
  const { store, service } = makeTempEnv();
  installPlatformForTest(store, 'xhs');
  store.ensureDirs();
  fs.writeFileSync(path.join(store.uploadsDir, 'live_xhs_cart.mp4'), 'mock-mp4');
  store.mutate((st) => {
    st.platforms = { xhs: { enabled: true, selectorsKey: 'xhsArk' }, douyin: { enabled: false, selectorsKey: 'douyin' } };
    st.baseProfiles = [{
      id: 'bp_xhs_burgundy',
      platform: 'xhs',
      title: '勃艮第红软边硬背透明手机壳',
      shortTitle: '勃艮第红软边手机壳',
      xhsProductId: 'xhs_item_9988',
      minPrice: 37.6,
      publishStatus: 'published',
      mainImages: ['001.jpg'],
    }];
    st.graphicNotes.push({
      id: 'note_seed_live_src',
      platform: 'xhs',
      baseProfileId: 'bp_xhs_burgundy',
      title: '实况素材来源',
      images: ['001.jpg'],
      liveMedia: [{ image: '001.jpg', video: 'live_xhs_cart.mp4', isLive: true }],
      hasLivePhoto: true,
      publishStatus: 'draft',
    });
  });
  const assets = service.listMediaAssets();
  const liveAsset = assets.find((a) => a.video === 'live_xhs_cart.mp4');
  assert.ok(liveAsset, '应能列出小红书有效商品的实况素材');

  // 默认不传 noteType -> 自动设为 cart，且不把 xhsProductId 误写入 douyinProductId
  const cartRes = service.assembleNoteFromMedia({ ids: [liveAsset.id], profileId: 'bp_xhs_burgundy' });
  assert.equal(cartRes.note.noteType, 'cart', '商品具备 xhsProductId 时默认组装为挂车图文');
  assert.equal(cartRes.note.platform, 'xhs');
  assert.equal(cartRes.note.douyinProductId, '', '小红书商品 ID 不得写入 douyinProductId');

  // 显式传 organic -> 仍尊重非挂车
  const orgRes = service.assembleNoteFromMedia({ ids: [liveAsset.id], profileId: 'bp_xhs_burgundy', noteType: 'organic' });
  assert.equal(orgRes.note.noteType, 'organic');

  // 手机发布落地页与日清单页展示挂车商品与搜品词复制入口
  const profile = store.read().baseProfiles[0];
  const info = resolveMobileCartInfo(cartRes.note, profile, 'xhs');
  assert.equal(info.isCart, true);
  assert.equal(info.searchTerm, '勃艮第红软边手机壳');
  const pubHtml = renderMobilePublishPage(cartRes.note, 'xhs', { baseOrigin: 'http://192.168.1.2:18932', profile });
  assert.ok(pubHtml.includes('复制搜品词'), '单篇落地页应提供一键复制搜品词按钮');
  assert.ok(pubHtml.includes('勃艮第红软边手机壳'), '单篇落地页应显示关联挂车商品名');
  const dailyHtml = renderMobileDailyPackPage([cartRes.note], { baseOrigin: 'http://192.168.1.2:18932', profiles: [profile] });
  assert.ok(dailyHtml.includes('挂车 · 勃艮第红软边手机壳'), '日清单卡片应标明挂车商品');
  const orgHtml = renderMobilePublishPage(orgRes.note, 'xhs', { baseOrigin: 'http://192.168.1.2:18932', profile });
  assert.equal(orgHtml.includes('class="cart-bar"'), false, '非挂车图文不展示挂车条');

  // 原创素材准入硬锁：外部对标案例原素材严禁直接组装为待发图文
  fs.writeFileSync(path.join(store.uploadsDir, 'viral_ext_case.mp4'), 'mock-mp4');
  store.mutate((st) => {
    st.viralRefs.push({
      id: 'vr_ext_lock',
      platform: 'xiaohongshu',
      title: '外部对标案例',
      hasLivePhoto: true,
      liveMedia: [{ image: '002.jpg', video: 'viral_ext_case.mp4', isLive: true }],
    });
  });
  const viralAsset = service.listMediaAssets().find((a) => a.video === 'viral_ext_case.mp4');
  assert.ok(viralAsset && viralAsset.sourceKind === 'case');
  assert.throws(
    () => service.assembleNoteFromMedia({ ids: [viralAsset.id], profileId: 'bp_xhs_burgundy' }),
    (err) => err.code === 'INVALID_MEDIA_SOURCE',
    '外部案例原素材禁止直接组装为待发图文，防搬运与货不对板',
  );
});

test('saveGeneratedNote(assetOnly:true)：自动驾驶单条造 Live 只入素材库（usedCount=0），不把 1 图残缺图文推入待发队列', () => {
  const { store, service } = makeTempEnv();
  store.ensureDirs();
  fs.writeFileSync(path.join(store.uploadsDir, 'live_rep_asset_only.mov'), 'mock-mov');
  const beforeQueueLen = (store.read().queue || []).length;
  const saved = service.saveGeneratedNote({
    assetOnly: true,
    note: {
      baseProfileId: 'bp1',
      title: '勃艮第红透明壳 · 实况素材',
      images: ['001.jpg'],
      liveMedia: [{ image: '001.jpg', video: 'live_rep_asset_only.mov', isLive: true }],
      hasLivePhoto: true,
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.assetOnly, true);
  assert.equal(saved.queueId, '', 'assetOnly 模式不得创建待发队列项');
  assert.equal((store.read().queue || []).length, beforeQueueLen, '待发队列长度不得增加');
  const asset = service.listMediaAssets().find((a) => a.video === 'live_rep_asset_only.mov');
  assert.ok(asset, '生成的 Live 必须出现在素材库中');
  assert.equal(asset.usedCount, 0, 'assetOnly 落库素材 usedCount 必须保持 0，供后续 Copy-First 自动组装成 3~4 图完整图文');
});
