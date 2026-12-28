import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../core/store.mjs';
import { createService } from '../core/mcp-tools.mjs';
import { createPhotosSharedWatcher } from '../core/photos-watcher.mjs';

test('照片共享相册「产品图」：不足6张不触发，>=6张自动导入Live素材并创建组装商品卡与实况图文任务且去重', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eap-photos-watch-'));
  const store = new Store({
    dataFile: path.join(tmpRoot, 'store.json'),
    uploadsDir: path.join(tmpRoot, 'uploads'),
  });
  store.ensureDirs();
  const service = createService(store);

  let mockAssets = Array.from({ length: 5 }, (_, idx) => ({
    id: `PH_ASSET_${idx + 1}`,
    filename: `IMG_500${idx + 1}.JPG`,
    createdAt: '2026-12-24T03:00:00Z',
  }));

  const mockBridge = async (cmd, args) => {
    if (cmd === 'list') {
      return { ok: true, album: '产品图', albumType: 'cloudShared', totalAssets: mockAssets.length, liveCount: mockAssets.length, liveAssets: mockAssets };
    }
    if (cmd === 'export') {
      const outDir = args[args.indexOf('--out-dir') + 1];
      const ids = args[args.indexOf('--ids') + 1].split(',').filter(Boolean);
      const exported = ids.map((id, i) => {
        const imgPath = path.join(outDir, `shot_${i + 1}.jpg`);
        const vidPath = path.join(outDir, `shot_${i + 1}.mov`);
        fs.writeFileSync(imgPath, Buffer.from('mock-jpg'));
        fs.writeFileSync(vidPath, Buffer.from('mock-mov'));
        return { id, stem: `IMG_500${i + 1}`, originalFilename: `IMG_500${i + 1}.JPG`, imagePath: imgPath, videoPath: vidPath };
      });
      return { ok: true, album: '产品图', exportedCount: exported.length, exported, errors: [] };
    }
    return { ok: false, reason: 'unknown' };
  };

  const watcher = createPhotosSharedWatcher({ store, service, photosBridge: mockBridge });

  // 1) 仅 5 张新增实况：不触发
  const res1 = await watcher.checkAndImport({ force: true });
  assert.equal(res1.ok, true);
  assert.equal(res1.triggered, false);
  assert.equal(res1.newCount, 5);
  assert.equal(watcher.getWatchState().pendingNewCount, 5);

  // 2) 新增至 6 张实况：自动导出入库为 Live 素材，并创建自动剪辑 + 组装商品卡 + 组装图文任务
  mockAssets.push({ id: 'PH_ASSET_6', filename: 'IMG_5006.JPG', createdAt: '2026-12-24T03:01:00Z' });
  const res2 = await watcher.checkAndImport({ force: true });
  assert.equal(res2.ok, true);
  assert.equal(res2.triggered, true);
  assert.equal(res2.importedCount, 6);
  assert.ok(res2.taskId);

  const st = store.read();
  assert.equal(st.photosSharedWatch.importedIds.length, 6);
  assert.equal(st.photosSharedWatch.pendingAutoLaunchTaskId, res2.taskId);
  const liveMetas = Object.values(st.mediaMeta || {}).filter((m) => m && m.mediaType === 'live');
  assert.equal(liveMetas.length, 6, '应写入 6 组 Live 实况素材');
  const createdTask = (st.tasks || []).find((t) => t.taskId === res2.taskId);
  assert.ok(createdTask);
  assert.equal(createdTask.command, 'edit_product_video');
  assert.equal(createdTask.autoLaunchPending, true);
  assert.ok(createdTask.autoLaunchAgentPrompt.includes('"assembleNoteAfterCard":true'), '任务指令必须默认开启自动组装图文');

  // 3) 再次检测同批 6 张（即便任务已完成）：幂等去重不重复导入
  store.mutate((s) => {
    const tk = s.tasks.find((t) => t.taskId === res2.taskId);
    if (tk) tk.status = 'done';
  });
  const res3 = await watcher.checkAndImport({ force: true });
  assert.equal(res3.ok, true);
  assert.equal(res3.triggered, false);
  assert.equal(res3.newCount, 0);

  // 4) 认领自动拉起（防双开）
  const claim1 = watcher.claimAutoLaunchTask(res2.taskId);
  assert.equal(claim1.ok, true);
  const claim2 = watcher.claimAutoLaunchTask(res2.taskId);
  assert.equal(claim2.ok, false);
  assert.equal(claim2.alreadyClaimed, true);

  // 5) 新增 16 张实况（每轮 6 张）：分两轮各导入 6 张，余 4 张不触发
  for (let k = 7; k <= 22; k += 1) {
    mockAssets.push({ id: `PH_ASSET_${k}`, filename: `IMG_50${k}.JPG`, createdAt: `2026-12-24T03:${String(k).padStart(2, '0')}:00Z` });
  }
  const batch1 = await watcher.checkAndImport({ force: true });
  assert.equal(batch1.ok, true);
  assert.equal(batch1.triggered, true);
  assert.equal(batch1.importedCount, 6, '第 1 轮应严格只导入 6 张');
  assert.equal(watcher.getWatchState().pendingNewCount, 10, '第 1 轮后应余 10 张');

  store.mutate((s) => {
    const tk = s.tasks.find((t) => t.taskId === batch1.taskId);
    if (tk) tk.status = 'done';
  });
  const batch2 = await watcher.checkAndImport({ force: true });
  assert.equal(batch2.ok, true);
  assert.equal(batch2.triggered, true);
  assert.equal(batch2.importedCount, 6, '第 2 轮应严格只导入 6 张');
  assert.equal(watcher.getWatchState().pendingNewCount, 4, '第 2 轮后应余 4 张');

  store.mutate((s) => {
    const tk = s.tasks.find((t) => t.taskId === batch2.taskId);
    if (tk) tk.status = 'done';
  });
  const batch3 = await watcher.checkAndImport({ force: true });
  assert.equal(batch3.ok, true);
  assert.equal(batch3.triggered, false, '剩余 4 张不足 6 张不应触发');
  assert.equal(batch3.newCount, 4);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
