// macOS 照片 App 共享相册自动监听与导入引擎：
// 当指定共享相册（默认「产品图」）新增 >= minNewLiveCount（默认 6）张实况图时，
// 自动导出（图+视频）入库为 Live 素材，并创建 edit_product_video 任务（自动剪辑主图视频 → 克隆模版组装商品卡 → 自动组装实况图文）。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nowIso } from './models.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..');

export function normalizePhotosWatchConfig(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  return {
    enabled: src.enabled !== false,
    autoAssembleCard: src.autoAssembleCard !== false,
    autoPublishCard: src.autoPublishCard !== false,
    albumName: String(src.albumName || '产品图').trim() || '产品图',
    minNewLiveCount: Math.max(1, Math.min(30, Number(src.minNewLiveCount || 6) || 6)),
    intervalSec: Math.max(15, Math.min(3600, Number(src.intervalSec || 60) || 60)),
    importedIds: Array.isArray(src.importedIds)
      ? [...new Set(src.importedIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(-1000)
      : [],
    lastCheckedAt: String(src.lastCheckedAt || ''),
    lastTriggeredAt: String(src.lastTriggeredAt || ''),
    lastStatus: String(src.lastStatus || ''),
    lastError: String(src.lastError || ''),
    pendingNewCount: Math.max(0, Number(src.pendingNewCount || 0) || 0),
    totalLiveCount: Math.max(0, Number(src.totalLiveCount || 0) || 0),
    pendingAutoLaunchTaskId: String(src.pendingAutoLaunchTaskId || ''),
  };
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export async function ensurePhotosBinary(pluginRoot = DEFAULT_PLUGIN_ROOT, { forceRebuild = false } = {}) {
  const swiftSrc = path.join(pluginRoot, 'scripts', 'photos-shared-album.swift');
  const binDir = path.join(pluginRoot, 'scripts', '.bin');
  const appPath = path.join(binDir, 'PhotosSharedAlbum.app');
  const macosDir = path.join(appPath, 'Contents', 'MacOS');
  const binPath = path.join(macosDir, 'photos-shared-album');
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  if (!fs.existsSync(swiftSrc)) {
    throw new Error(`缺少照片监听脚本：${swiftSrc}`);
  }
  let needCompile = Boolean(forceRebuild) || !fs.existsSync(binPath) || !fs.existsSync(plistPath);
  if (!needCompile) {
    try {
      needCompile = fs.statSync(swiftSrc).mtimeMs > fs.statSync(binPath).mtimeMs;
    } catch {
      needCompile = true;
    }
  }
  if (needCompile) {
    if (forceRebuild && fs.existsSync(appPath)) {
      fs.rmSync(appPath, { recursive: true, force: true });
    }
    fs.mkdirSync(macosDir, { recursive: true });
    const targetTriple = `${process.arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macos12.0`;
    await execFileAsync('swiftc', ['-O', '-target', targetTriple, swiftSrc, '-o', binPath], { timeout: 60000 });
    fs.writeFileSync(plistPath, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>photos-shared-album</string>
  <key>CFBundleIdentifier</key>
  <string>com.dsh.ecom-autopilot.photos-shared-album</string>
  <key>CFBundleName</key>
  <string>产品图相册同步</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSPhotoLibraryUsageDescription</key>
  <string>用于自动监听照片 App 共享相册「产品图」新增实况图并导入素材库</string>
  <key>NSPhotoLibraryAddUsageDescription</key>
  <string>用于同步照片 App 实况图素材</string>
</dict>
</plist>
`, 'utf8');
    await execFileAsync('codesign', ['--force', '--deep', '--sign', '-', appPath], { timeout: 20000 });
  }
  return appPath;
}

export async function defaultPhotosBridge(cmd, args = [], pluginRoot = DEFAULT_PLUGIN_ROOT) {
  if (process.platform !== 'darwin') {
    return { ok: false, code: 'UNSUPPORTED_OS', reason: '仅 macOS 支持照片 App 共享相册监听' };
  }
  let appPath = await ensurePhotosBinary(pluginRoot);
  const outJson = path.join(os.tmpdir(), `eap_photos_res_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.json`);
  const runOpen = async () => {
    // 通过 LaunchServices (open -W -n -a) 启动独立 .app 包，拥有独立 Info.plist 与 TCC 身份，
    // 首次运行会自动弹出 macOS 原生「产品图相册同步想访问您的照片」授权框，不再被无 plist 命令行静默拒权。
    await execFileAsync('/usr/bin/open', ['-W', '-n', '-a', appPath, '--args', cmd, ...args, '--out-json', outJson], { timeout: 120000 });
  };
  try {
    try {
      await runOpen();
    } catch (firstErr) {
      const firstMsg = String(firstErr?.stderr || firstErr?.message || firstErr);
      if (/-10825|kLSIncompatibleSystemVersionErr|cannot be opened/i.test(firstMsg)) {
        appPath = await ensurePhotosBinary(pluginRoot, { forceRebuild: true });
        await runOpen();
      } else {
        throw firstErr;
      }
    }
    if (fs.existsSync(outJson)) {
      const raw = fs.readFileSync(outJson, 'utf8').trim();
      return JSON.parse(raw);
    }
    return { ok: false, code: 'PHOTOS_NO_OUTPUT', reason: '照片同步助手未返回结果，请检查照片权限' };
  } catch (err) {
    if (fs.existsSync(outJson)) {
      try {
        return JSON.parse(fs.readFileSync(outJson, 'utf8').trim());
      } catch {}
    }
    return {
      ok: false,
      code: 'PHOTOS_CLI_ERROR',
      reason: String(err?.stderr || err?.message || err).trim().slice(0, 240),
    };
  } finally {
    try { fs.rmSync(outJson, { force: true }); } catch {}
  }
}

export function createPhotosSharedWatcher({
  store,
  service,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  photosBridge = null,
} = {}) {
  const runBridge = photosBridge || ((cmd, args) => defaultPhotosBridge(cmd, args, pluginRoot));
  let inFlight = false;
  let timer = null;
  let settleTimer = null;
  let settleObservedCount = 0;
  let settleWaitRounds = 0;

  function getWatchState() {
    const st = store.read();
    return normalizePhotosWatchConfig(st.photosSharedWatch);
  }

  function updateWatchConfig(patch = {}) {
    return store.mutate((st) => {
      const cur = normalizePhotosWatchConfig(st.photosSharedWatch);
      const next = normalizePhotosWatchConfig({ ...cur, ...patch });
      st.photosSharedWatch = next;
      return next;
    });
  }

  function claimAutoLaunchTask(taskId) {
    const tid = String(taskId || '').trim();
    if (!tid) return { ok: false, reason: '缺少 taskId' };
    return store.mutate((st) => {
      const cfg = normalizePhotosWatchConfig(st.photosSharedWatch);
      const tk = (st.tasks || []).find((t) => t && t.taskId === tid);
      if (!tk || !tk.autoLaunchPending) {
        if (cfg.pendingAutoLaunchTaskId === tid) {
          cfg.pendingAutoLaunchTaskId = '';
          st.photosSharedWatch = cfg;
        }
        return { ok: false, alreadyClaimed: true };
      }
      tk.autoLaunchPending = false;
      tk.updatedAt = nowIso();
      if (cfg.pendingAutoLaunchTaskId === tid) {
        cfg.pendingAutoLaunchTaskId = '';
      }
      st.photosSharedWatch = cfg;
      return { ok: true, task: tk };
    });
  }

  async function checkAndImport({ force = false } = {}) {
    if (inFlight) return { ok: true, skipped: true, reason: 'already_checking' };
    const cfg = getWatchState();
    if (!cfg.enabled && !force) {
      return { ok: true, skipped: true, reason: 'disabled' };
    }
    inFlight = true;
    try {
      const state = store.read();
      // 若已有正在运行中的主图视频剪辑任务（30 分钟内更新），避免并发冲突
      const nowMs = Date.now();
      const runningEditTask = (state.tasks || []).find((t) => (
        t && t.command === 'edit_product_video' && t.status === 'running'
        && (nowMs - Date.parse(t.updatedAt || t.createdAt || '')) < 30 * 60 * 1000
      ));

      const listRes = await runBridge('list', ['--album', cfg.albumName]);
      if (!listRes || !listRes.ok) {
        const code = String(listRes?.code || 'PHOTOS_ERROR');
        const reason = String(listRes?.reason || '读取照片共享相册失败');
        const status = code === 'PHOTOS_PERMISSION_DENIED'
          ? 'waiting_permission'
          : (code === 'ALBUM_NOT_FOUND' ? 'album_not_found' : 'error');
        updateWatchConfig({ lastCheckedAt: nowIso(), lastStatus: status, lastError: reason });
        return { ok: false, code, reason, status };
      }

      const liveAssets = Array.isArray(listRes.liveAssets) ? listRes.liveAssets : [];
      const importedSet = new Set(cfg.importedIds);
      const newAssets = liveAssets.filter((a) => a && a.id && !importedSet.has(a.id));

      updateWatchConfig({
        lastCheckedAt: nowIso(),
        totalLiveCount: liveAssets.length,
        pendingNewCount: newAssets.length,
        lastStatus: runningEditTask ? 'busy' : 'idle',
        lastError: '',
      });

      if (runningEditTask) {
        return {
          ok: true,
          triggered: false,
          reason: 'edit_task_running',
          newCount: newAssets.length,
          minNewLiveCount: cfg.minNewLiveCount,
        };
      }

      if (newAssets.length < cfg.minNewLiveCount) {
        settleObservedCount = 0;
        settleWaitRounds = 0;
        return {
          ok: true,
          triggered: false,
          newCount: newAssets.length,
          totalLiveCount: liveAssets.length,
          minNewLiveCount: cfg.minNewLiveCount,
        };
      }

      // 防拆批防抖（仅后台自动轮询生效）：iCloud 同步整批 6~10 张实况时可能分两段到达，
      // 首次达标或数量仍在增长时静默等待 25 秒复检（最多等 2 轮 = 50 秒），稳定后再整批导出。
      if (!force && settleWaitRounds < 2 && newAssets.length !== settleObservedCount) {
        settleObservedCount = newAssets.length;
        settleWaitRounds += 1;
        updateWatchConfig({
          lastCheckedAt: nowIso(),
          pendingNewCount: newAssets.length,
          lastStatus: 'settling',
          lastError: '',
        });
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          settleTimer = null;
          checkAndImport({ force: false }).catch(() => {});
        }, 25000);
        if (typeof settleTimer.unref === 'function') settleTimer.unref();
        return {
          ok: true,
          triggered: false,
          settling: true,
          newCount: newAssets.length,
          minNewLiveCount: cfg.minNewLiveCount,
        };
      }
      settleObservedCount = 0;
      settleWaitRounds = 0;

      // 每轮严格只导入 minNewLiveCount 张（按拍摄时间升序取前 N 张），例如新增 16 张、每轮 6 张，则分 2 轮各导 6 张，余 4 张留待凑满下轮
      const batchAssets = newAssets.slice(0, cfg.minNewLiveCount);
      const outDir = path.join(os.tmpdir(), `eap_photos_shared_${Date.now().toString(36)}`);
      fs.mkdirSync(outDir, { recursive: true });
      let exportRes;
      try {
        exportRes = await runBridge('export', [
          '--album', cfg.albumName,
          '--ids', batchAssets.map((a) => a.id).join(','),
          '--out-dir', outDir,
        ]);
      } catch (e) {
        fs.rmSync(outDir, { recursive: true, force: true });
        throw e;
      }

      if (!exportRes || !exportRes.ok) {
        fs.rmSync(outDir, { recursive: true, force: true });
        const reason = String(exportRes?.reason || '导出共享相册实况图失败');
        updateWatchConfig({ lastCheckedAt: nowIso(), lastStatus: 'error', lastError: reason });
        return { ok: false, code: exportRes?.code || 'EXPORT_FAILED', reason };
      }

      const exported = Array.isArray(exportRes.exported) ? exportRes.exported : [];
      if (exported.length < cfg.minNewLiveCount) {
        // 可能部分 iCloud 实况尚在下载中，本轮不记入 importedIds，等待下一轮重试
        fs.rmSync(outDir, { recursive: true, force: true });
        const reason = `仅成功导出 ${exported.length}/${batchAssets.length} 张实况（未达 ${cfg.minNewLiveCount} 张，稍后自动重试）`;
        updateWatchConfig({ lastCheckedAt: nowIso(), lastStatus: 'retrying', lastError: reason });
        return { ok: true, triggered: false, reason, exportedCount: exported.length };
      }

      store.ensureDirs();
      const batchTag = `photos_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const importedMediaIds = [];
      const importedAssetIds = [];
      const tsNow = nowIso();

      try {
        for (let i = 0; i < exported.length; i += 1) {
          const item = exported[i];
          if (!item || !item.imagePath || !item.videoPath) continue;
          if (!fs.existsSync(item.imagePath) || !fs.existsSync(item.videoPath)) continue;
          const stamp = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          const imgName = `imp_img_${stamp}.jpg`;
          const vidName = `imp_vid_${stamp}.mov`;
          fs.copyFileSync(item.imagePath, path.join(store.uploadsDir, imgName));
          fs.copyFileSync(item.videoPath, path.join(store.uploadsDir, vidName));
          const mediaId = `med_${vidName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
          importedMediaIds.push({
            mediaId,
            imgName,
            vidName,
            title: String(item.stem || item.originalFilename || `产品图_${i + 1}`).slice(0, 48),
          });
          importedAssetIds.push(item.id);
        }
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }

      if (importedMediaIds.length === 0) {
        updateWatchConfig({ lastCheckedAt: nowIso(), lastStatus: 'error', lastError: '导出的实况文件均不可读' });
        return { ok: false, code: 'EMPTY_EXPORT', reason: '导出的实况文件均不可读' };
      }

      // 1. 写入 mediaMeta + 记录已导入的 PHAsset ID
      store.mutate((st) => {
        if (!st.mediaMeta || typeof st.mediaMeta !== 'object') st.mediaMeta = {};
        for (const m of importedMediaIds) {
          st.mediaMeta[m.mediaId] = {
            image: m.imgName,
            video: m.vidName,
            mediaType: 'live',
            title: m.title,
            baseProfileId: '',
            shootBatchId: batchTag,
            sceneTag: '',
            tags: ['实拍', '实况图', cfg.albumName],
            updatedAt: tsNow,
          };
        }
        const curCfg = normalizePhotosWatchConfig(st.photosSharedWatch);
        curCfg.importedIds = [...new Set([...curCfg.importedIds, ...importedAssetIds])].slice(-1000);
        curCfg.lastTriggeredAt = tsNow;
        curCfg.pendingNewCount = Math.max(0, newAssets.length - importedAssetIds.length);
        curCfg.lastStatus = 'triggered';
        curCfg.lastError = '';
        st.photosSharedWatch = curCfg;
      });

      // 2. 若未勾选「组装商品卡」，仅完成 Live 素材自动导入即可返回
      if (!cfg.autoAssembleCard) {
        return {
          ok: true,
          triggered: true,
          albumName: cfg.albumName,
          importedCount: importedMediaIds.length,
          assembledCard: false,
          taskId: '',
          task: null,
        };
      }

      // 3. 自动准备主图视频剪辑 + 克隆默认商品模版组装商品卡 + 自动组装实况图文任务
      const prep = service.prepareProductVideoEditTask({
        ids: importedMediaIds.map((m) => m.mediaId),
        templateProfileId: '',
        sceneTag: '',
        assembleNoteAfterCard: true,
        autoPublishAfterAssemble: cfg.autoPublishCard,
      });

      // 将自动拉起所需的 prompt 挂在任务上，供前端 DSH 自动拉起 Agent 会话
      if (prep && prep.task && prep.task.taskId) {
        store.mutate((st) => {
          const tk = (st.tasks || []).find((t) => t && t.taskId === prep.task.taskId);
          if (tk) {
            tk.prompt = `共享相册「${cfg.albumName}」新增 ${importedMediaIds.length} 张实况 → 自动组装商品卡与图文`;
            tk.autoLaunchPending = true;
            tk.autoLaunchAgentPrompt = prep.agentPrompt || '';
            tk.logs = Array.isArray(tk.logs) ? tk.logs : [];
            tk.logs.unshift({
              ts: tsNow,
              msg: `检测到照片 App 共享相册「${cfg.albumName}」新增 ${importedMediaIds.length} 张实况图，已自动导入素材并排队剪辑主图视频、组装商品卡与实况图文`,
            });
            tk.updatedAt = tsNow;
          }
          const curCfg = normalizePhotosWatchConfig(st.photosSharedWatch);
          curCfg.pendingAutoLaunchTaskId = prep.task.taskId;
          st.photosSharedWatch = curCfg;
        });
      }

      return {
        ok: true,
        triggered: true,
        albumName: cfg.albumName,
        importedCount: importedMediaIds.length,
        taskId: prep?.task?.taskId || '',
        task: prep?.task || null,
      };
    } catch (err) {
      const reason = String(err?.message || err).slice(0, 240);
      updateWatchConfig({ lastCheckedAt: nowIso(), lastStatus: 'error', lastError: reason });
      return { ok: false, code: 'WATCHER_ERROR', reason };
    } finally {
      inFlight = false;
    }
  }

  function syncScheduler() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (process.platform !== 'darwin') return;
    // 单测环境不自动启动真实 Photos 轮询
    if (process.env.NODE_TEST_CONTEXT || process.env.EAP_DISABLE_PHOTOS_WATCH === '1') return;
    const cfg = getWatchState();
    if (!cfg.enabled) return;
    const ms = Math.max(15, Number(cfg.intervalSec || 60)) * 1000;
    timer = setInterval(() => {
      checkAndImport({ force: false }).catch(() => {});
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  return {
    getWatchState,
    updateWatchConfig,
    claimAutoLaunchTask,
    checkAndImport,
    syncScheduler,
    stop,
  };
}
