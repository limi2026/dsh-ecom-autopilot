// S5 平台装卸语义：停用平台数据完全隐藏、store 原样保留、装回即恢复（纯本地，0 Token）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../core/store.mjs';
import { SelectorsStore } from '../core/selectors.mjs';
import { createService } from '../core/mcp-tools.mjs';
import { computeFunnel } from '../core/funnel.mjs';
import { makeFixtureMediaRoot } from './fixtures.mjs';

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-platform-test-'));
  const store = new Store({ dataFile: path.join(dir, 'store.json'), mediaRoot: makeFixtureMediaRoot() });
  const selectorsStore = new SelectorsStore(path.join(dir, 'selectors.json'));
  const service = createService(store, { selectorsStore });
  return { dir, store, service };
}

test('平台装卸：抖音停用后其图文/资产/漏斗数据完全隐藏且 store 原样保留，装回即恢复', () => {
  const { store, service } = makeEnv();
  const before = store.read();
  assert.ok(before.baseProfiles.length > 0, '种子商品档案必须存在');
  assert.equal(before.platforms.douyin.enabled, false, '抖音包默认不装');
  assert.equal(before.platforms.xhs.enabled, true, '小红书包默认已装');

  const note = service.upsertGraphicNote({ baseProfileId: 'bp1', title: '抖音历史带货图文', images: ['001.jpg'], noteType: 'cart' });

  const hidden = service.getFullState();
  assert.equal(hidden.baseProfiles.length, 0, '停用平台的商品档案必须完全隐藏');
  assert.equal(hidden.graphicNotes.some((n) => n.id === note.id), false, '停用平台的图文必须完全隐藏');
  assert.equal(hidden.raceMetrics.length, 0, '停用平台的赛马数据必须完全隐藏');
  assert.equal(hidden.funnel.publishedAll, 0, '停用平台的数据不得进漏斗');
  assert.deepEqual(hidden.platforms.map((p) => p.id), ['xhs'], '/state.platforms 只回已装平台');
  assert.equal(service.getProductArchive().items.length, 0, 'MCP get_product_archive 同样不得泄露停用平台商品');
  assert.equal(service.getRaceMetrics().items.length, 0, 'MCP get_race_metrics 同样不得泄露停用平台赛马数据');
  assert.equal(service.resolveBotContext({ query: '' }).slice.profile, null, 'MCP resolve_bot_context 上下文切片不得引用停用平台商品');

  const kept = store.read();
  assert.equal(kept.baseProfiles.length, before.baseProfiles.length, 'store.json 商品档案必须原样保留');
  assert.ok(kept.graphicNotes.some((n) => n.id === note.id), 'store.json 图文必须原样保留');
  assert.ok(kept.raceMetrics.length > 0, 'store.json 赛马数据必须原样保留');

  service.updatePlatform({ id: 'douyin', enabled: true });
  const restored = service.getFullState();
  assert.equal(restored.baseProfiles.length, before.baseProfiles.length, '装回即恢复商品档案');
  assert.equal(restored.graphicNotes.length, kept.graphicNotes.length, '装回即恢复图文');
  assert.equal(restored.raceMetrics.length, service.getRaceMetrics().items.length, '装回即恢复赛马数据');
  assert.ok(restored.platforms.some((p) => p.id === 'douyin'), '装回后 /state.platforms 重新出现抖音');
});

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

test('预设 persona 按已装平台包生成，不再写死抖店站点', async () => {
  const { createRequire } = await import('node:module');
  const { buildPersonaPrefix } = createRequire(import.meta.url)('../core/platforms/persona.cjs');
  const text = buildPersonaPrefix();
  const patchYml = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');

  assert.equal(patchYml.includes('site: "douyin'), false, '预设不得写死抖店站点');
  assert.ok(patchYml.includes('persona.cjs') && patchYml.includes('buildPersonaPrefix'), 'persona 必须由平台清单同步生成');
  assert.ok(text.includes('小红书（商品卡 / 带货图文）'), '已装小红书包必须出现在载体清单');
  assert.ok(text.includes('xhsArkNote'), '已装小红书包必须渲染站点');
  assert.ok(text.includes('douyinNote') && text.includes('douyinVideo'), '已装抖音包必须渲染图文/视频站点');
});

test('停用抖音后历史抖店同步任务与前端默认抖店文案/按钮彻底剥离，且运行中自动驾驶点击打开管理弹窗', async () => {
  const { taskPlatform } = await import('../core/platforms/visibility.mjs');
  const { describePlannedActions } = await import('../core/autopilot.mjs');
  const { renderMobileDailyPackPage } = await import('../core/mobile-publish.mjs');

  assert.equal(taskPlatform({
    command: 'fetch_metrics',
    prompt: '连接 Ego (Lite) 分页扫描抖店「售卖中」商品',
    contextRefs: { mode: 'sync_products' },
  }), 'douyin', '未标 syncPlatform 的历史抖店商品同步任务应归属 douyin');
  assert.equal(taskPlatform({
    command: 'fetch_metrics',
    prompt: '连接 Ego (Lite) 抓取已上架商品卡最新曝光与出单数据',
    contextRefs: {},
  }), 'douyin', '历史商品卡取数任务应归属 douyin');
  assert.equal(taskPlatform({
    command: 'fetch_metrics',
    prompt: '自动驾驶定时抓取小红书图文曝光与出单数据',
    contextRefs: { contentType: 'note' },
  }), 'xhs', '仅含小红书的同步任务应归属 xhs');

  const xhsOnlyState = {
    platforms: { xhs: { enabled: true }, douyin: { enabled: false } },
    baseProfiles: [],
    viralRefs: [],
  };
  const syncDesc = describePlannedActions(xhsOnlyState, [{ type: 'sync_metrics' }]);
  assert.equal(syncDesc[0].detail.includes('抖店'), false, '仅启用小红书时同步预览文案不得出现抖店');
  assert.equal(syncDesc[0].detail.includes('小红书'), true);

  const dailyHtml = renderMobileDailyPackPage(
    [{ id: 'n1', title: '勃艮第红实况', hasLivePhoto: true, images: ['001.jpg'] }],
    { baseOrigin: 'http://192.168.1.2:18932', enabledPlatforms: ['xhs'] },
  );
  assert.equal(dailyHtml.includes('发小红书'), true);
  assert.equal(dailyHtml.includes('发抖音'), false, '停用抖音后手机日清单不渲染发抖音按钮');

  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.equal(clientSrc.includes("? '小红书' : '抖店'"), false, '前端不得硬编码将空 platform 同步任务显示为抖店');
  assert.equal(clientSrc.includes("openApConfirmModal(curApEn ? 'manage' : 'enable')"), true, '运行中点击顶栏自动驾驶按钮应打开管理弹窗');
  assert.equal(clientSrc.includes('id="eaApPauseBtn"'), true, '管理弹窗须提供暂停自动驾驶按钮');
  assert.equal(clientSrc.includes("['auto', 'product_only'].map("), true, '首页 Composer 模式应精简为智能指令与换产品');
  assert.equal(clientSrc.includes("if (!hasPlatform('douyin') && imageSets.length <= 1) return '';"), true, '仅启用小红书且单套底图时隐藏多套图切换栏');
});
