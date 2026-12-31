// HTTP API & read-only media file handler shared by DSH host plugin and standalone preview server.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GuardError } from './guards.mjs';
import { createAutopilotRunner } from './autopilot.mjs';
import { createPhotosSharedWatcher } from './photos-watcher.mjs';
import { scopeStateByPlatforms } from './platforms/visibility.mjs';
import { buildDailyPackQrPayload, buildNotePublishQrPayload } from './mobile-publish.mjs';

export const API_BASE = '/ecom-autopilot';
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024;

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readRawBody(req, limit = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new GuardError('PAYLOAD_TOO_LARGE', '请求体超过限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit = MAX_JSON_BYTES) {
  const buf = await readRawBody(req, limit);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new GuardError('INVALID_JSON', '请求体不是合法 JSON');
  }
}

function sniffImageMime(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    fs.closeSync(fd);
    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png';
    if (head[0] === 0xff && head[1] === 0xd8) return 'image/jpeg';
    if (head.slice(0, 4).toString('ascii') === 'RIFF' && head.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (head.slice(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  } catch { /* fallback to ext */ }
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

export function createHttpHandler({ store, service, runner = null, selectorsStore = null, base = API_BASE }) {
  let autopilotTimer = null;
  let autopilotChainTimer = null;
  const { runAutopilotTick, previewAutopilotTick } = createAutopilotRunner({ store, service, runner });
  const autoPublishedProfileIds = new Set();
  function triggerAutoPublishAssembledCard(profileId, sourceTaskId = '') {
    const pid = String(profileId || '').trim();
    if (!pid || !runner || typeof runner.executeTask !== 'function') return null;
    if (autoPublishedProfileIds.has(pid)) return null;
    autoPublishedProfileIds.add(pid);
    try {
      const st = store.read();
      const prof = (st.baseProfiles || []).find((p) => p && p.id === pid);
      if (!prof || prof.publishStatus === 'published' || prof.xhsProductId || prof.douyinProductId) return null;
      const enabledPlats = service.listPlatforms().filter((p) => p && p.enabled);
      const targetPlat = enabledPlats.find((p) => p.id === (prof.platform || 'xhs'))
        || enabledPlats.find((p) => p.id === 'xhs')
        || enabledPlats[0];
      if (!targetPlat) return null;
      if (sourceTaskId) {
        store.mutate((s) => {
          const tk = (s.tasks || []).find((t) => t && t.taskId === sourceTaskId);
          if (tk) tk.autoPublishPending = false;
        });
      }
      const qItem = service.prepareRepublish({ profileId: pid });
      const titleLabel = prof.shortTitle || prof.title || pid;
      const pubTask = service.dispatchTask({
        command: 'publish_product',
        prompt: `自动上架新组装商品卡「${titleLabel}」至${targetPlat.label || targetPlat.id}`,
        contextRefs: {
          queueIds: [qItem.id],
          publishPlatform: targetPlat.id,
          isProductListing: true,
        },
      });
      if (pubTask && pubTask.taskId) {
        try {
          service.appendAutopilotFeed({
            stage: 'publish',
            status: 'ok',
            msg: `已自动发起商品卡上架「${titleLabel}」（${targetPlat.label || targetPlat.id}）`,
          });
        } catch {}
        runner.executeTask(pubTask.taskId).catch((execErr) => {
          try {
            service.appendAutopilotFeed({
              stage: 'publish',
              status: 'warn',
              msg: `自动上架「${titleLabel}」失败：${String(execErr?.message || execErr).slice(0, 120)}`,
            });
          } catch {}
        });
        return pubTask;
      }
    } catch (err) {
      autoPublishedProfileIds.delete(pid);
      try {
        service.appendAutopilotFeed({
          stage: 'publish',
          status: 'warn',
          msg: `自动上架商品卡派发失败：${String(err?.message || err).slice(0, 120)}`,
        });
      } catch {}
    }
    return null;
  }

  function scanAndTriggerAutoPublishCards() {
    if (!runner || typeof runner.executeTask !== 'function') return;
    if (process.env.NODE_TEST_CONTEXT) return;
    try {
      const st = store.read();
      for (const tk of (st.tasks || [])) {
        if (tk && tk.command === 'edit_product_video' && tk.status === 'done' && tk.autoPublishPending && tk.autoPublishProfileId) {
          triggerAutoPublishAssembledCard(tk.autoPublishProfileId, tk.taskId);
        }
      }
    } catch {}
  }

  const photosWatcher = createPhotosSharedWatcher({ store, service });
  photosWatcher.syncScheduler();
  if (process.platform === 'darwin' && !process.env.NODE_TEST_CONTEXT && process.env.EAP_DISABLE_PHOTOS_WATCH !== '1') {
    const bootWatchTimer = setTimeout(() => {
      photosWatcher.checkAndImport({ force: false }).catch(() => {});
    }, 8000);
    if (typeof bootWatchTimer.unref === 'function') bootWatchTimer.unref();
  }
  // 后台 15s 巡检待自动上架的新组装商品卡（即使关闭/最小化插件页面也能第一时间发起 0-Token 上架）
  if (!process.env.NODE_TEST_CONTEXT) {
    const autoPubScanTimer = setInterval(() => {
      scanAndTriggerAutoPublishCards();
    }, 15000);
    if (typeof autoPubScanTimer.unref === 'function') autoPubScanTimer.unref();
  }

  function scheduleAutopilotChainTick(delayMs = 5000) {
    if (autopilotChainTimer) {
      clearTimeout(autopilotChainTimer);
      autopilotChainTimer = null;
    }
    const ap = service.getAutopilotState();
    if (!ap || !ap.enabled) return;
    autopilotChainTimer = setTimeout(() => {
      autopilotChainTimer = null;
      const curAp = service.getAutopilotState();
      if (!curAp || !curAp.enabled) return;
      runAutopilotTick({ manual: false }).catch(() => {});
    }, delayMs);
    if (typeof autopilotChainTimer.unref === 'function') autopilotChainTimer.unref();
  }

  if (runner && typeof runner.setOnTaskDone === 'function') {
    runner.setOnTaskDone((doneTask) => {
      if (!doneTask || !['generate_image', 'fetch_metrics'].includes(doneTask.command)) return;
      scheduleAutopilotChainTick(5000);
    });
  }

  function syncAutopilotScheduler() {
    if (autopilotTimer) {
      clearInterval(autopilotTimer);
      autopilotTimer = null;
    }
    if (autopilotChainTimer) {
      clearTimeout(autopilotChainTimer);
      autopilotChainTimer = null;
    }
    const ap = service.getAutopilotState();
    if (ap.enabled) {
      const ms = Math.max(5, Number(ap.intervalMin || 30)) * 60000;
      autopilotTimer = setInterval(() => {
        runAutopilotTick({ manual: false }).catch(() => {});
      }, ms);
      if (typeof autopilotTimer.unref === 'function') autopilotTimer.unref();
    }
  }
  syncAutopilotScheduler();

  return async function handleHttp(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const route = url.pathname.startsWith(base) ? url.pathname.slice(base.length) || '/' : url.pathname;
      const method = (req.method || 'GET').toUpperCase();
      const query = Object.fromEntries(url.searchParams.entries());

      // Read-only image serving (strictly rejects non-image / video files)
      if (method === 'GET' && route.startsWith('/media/')) {
        const filename = decodeURIComponent(route.slice('/media/'.length));
        const filePath = store.resolveMediaFile(filename);
        if (!filePath) {
          sendJson(res, 404, { ok: false, code: 'MEDIA_NOT_FOUND', error: '图片不存在或类型不支持' });
          return;
        }
        const stat = fs.statSync(filePath);
        // Re-screenshot targets may have a .png name but contain encoded image bytes.
        const mime = sniffImageMime(filePath);
        res.writeHead(200, {
          'content-type': mime,
          'content-length': stat.size,
          'cache-control': 'private, max-age=3600',
          'x-content-type-options': 'nosniff',
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      // Image upload endpoint (base64 dataUrl or raw binary)
      if (method === 'POST' && route === '/upload-image') {
        // base64 expands ~4/3，按 16MB 原图上限放宽 JSON 请求体，避免真实照片被 2MB 默认上限误拦
        const imageJsonLimit = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 64 * 1024;
        const body = await readJson(req, imageJsonLimit);
        const filename = String(body.filename || 'upload.jpg');
        const dataUrl = String(body.dataUrl || '');
        const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i.exec(dataUrl);
        if (!match) {
          throw new GuardError('VIDEO_NOT_ALLOWED', '仅允许上传图片文件（PNG/JPG/WEBP/GIF）');
        }
        const buf = Buffer.from(match[2], 'base64');
        if (buf.length > MAX_UPLOAD_BYTES) {
          throw new GuardError('PAYLOAD_TOO_LARGE', '单张图片不能超过 16MB');
        }
        const savedName = store.saveUploadedImage(filename, buf);
        sendJson(res, 200, { ok: true, data: { filename: savedName, url: `${base}/media/${encodeURIComponent(savedName)}` } });
        return;
      }

      // Main-image video streaming (supports HTTP Range / 206 Partial Content for HTML5 <video>)
      if (method === 'GET' && route.startsWith('/video/')) {
        const filename = decodeURIComponent(route.slice('/video/'.length));
        const filePath = store.resolveVideoFile(filename);
        if (!filePath) {
          sendJson(res, 404, { ok: false, code: 'VIDEO_NOT_FOUND', error: '主图视频不存在或格式不支持' });
          return;
        }
        const stat = fs.statSync(filePath);
        const total = stat.size;
        const mime = MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'video/mp4';
        const range = req.headers && req.headers.range;
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
          if (match) {
            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
            if (start < total && end >= start) {
              res.writeHead(206, {
                'content-type': mime,
                'content-length': end - start + 1,
                'content-range': `bytes ${start}-${end}/${total}`,
                'accept-ranges': 'bytes',
                'cache-control': 'private, max-age=3600',
                'x-content-type-options': 'nosniff',
              });
              fs.createReadStream(filePath, { start, end }).pipe(res);
              return;
            }
          }
        }
        res.writeHead(200, {
          'content-type': mime,
          'content-length': total,
          'accept-ranges': 'bytes',
          'cache-control': 'private, max-age=3600',
          'x-content-type-options': 'nosniff',
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      // Main-image video upload endpoint (supports raw binary stream up to 100MB or JSON dataUrl)
      if (method === 'POST' && route === '/upload-video') {
        const ct = String(req.headers?.['content-type'] || '').toLowerCase();
        let filename = String(query.filename || 'main_video.mp4');
        let buf;
        if (ct.includes('application/json')) {
          const videoJsonLimit = Math.ceil((MAX_VIDEO_UPLOAD_BYTES * 4) / 3) + 64 * 1024;
          const body = await readJson(req, videoJsonLimit);
          filename = String(body.filename || filename);
          const dataUrl = String(body.dataUrl || '');
          const match = /^data:video\/([a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl);
          if (!match) {
            throw new GuardError('INVALID_VIDEO', '仅允许上传主图视频文件（MP4/MOV/WEBM）');
          }
          buf = Buffer.from(match[2], 'base64');
        } else {
          buf = await readRawBody(req, MAX_VIDEO_UPLOAD_BYTES);
        }
        if (!buf || buf.length < 16) {
          throw new GuardError('INVALID_VIDEO', '视频文件为空');
        }
        if (buf.length > MAX_VIDEO_UPLOAD_BYTES) {
          throw new GuardError('PAYLOAD_TOO_LARGE', '单个主图视频不能超过 100MB');
        }
        const savedName = store.saveUploadedVideo(filename, buf);
        sendJson(res, 200, { ok: true, data: { filename: savedName, url: `${base}/video/${encodeURIComponent(savedName)}` } });
        return;
      }

      // Full workbench state snapshot
      if (method === 'GET' && route === '/state') {
        scanAndTriggerAutoPublishCards();
        const since = String(query.since || '').trim();
        if (since) {
          const cur = store.read();
          if (cur && cur.updatedAt && cur.updatedAt === since) {
            sendJson(res, 200, { ok: true, unchanged: true, updatedAt: cur.updatedAt });
            return;
          }
        }
        sendJson(res, 200, { ok: true, data: service.getFullState() });
        return;
      }

      // Platform packs（S5）：已装平台清单 + 装/卸开关（只切启用位，store 数据原样保留）
      if (method === 'GET' && route === '/platforms') {
        sendJson(res, 200, { ok: true, data: service.listPlatforms() });
        return;
      }
      if (method === 'POST' && route.startsWith('/platforms/')) {
        const id = decodeURIComponent(route.slice('/platforms/'.length));
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.updatePlatform({ id, enabled: body.enabled }) });
        return;
      }

      // Resolve context chips for global Command Bot (⌘K)
      if (method === 'POST' && route === '/bot-context') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.resolveBotContext(body) });
        return;
      }

      // Profiles CRUD & light task (auto-fill attributes)
      if (method === 'POST' && route === '/profiles') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.upsertProfile(body) });
        return;
      }
      if (method === 'POST' && route.startsWith('/profiles/') && route.endsWith('/template')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/template'.length));
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.setProfileTemplate(id, body.isTemplate !== false) });
        return;
      }
      if (method === 'PATCH' && route.startsWith('/profiles/') && route.endsWith('/code')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/code'.length));
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.updateProfileCode(id, body.code) });
        return;
      }
      if (method === 'POST' && route === '/profiles/restore') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.restoreProfile(body.item, body.index) });
        return;
      }
      if (method === 'POST' && route.startsWith('/profiles/') && route.endsWith('/replace-image')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/replace-image'.length));
        const body = await readJson(req);
        sendJson(res, 200, {
          ok: true,
          data: service.replaceProfileMainImage({
            profileId: id,
            slotIndex: body.slotIndex,
            newImage: body.newImage,
          }),
        });
        return;
      }
      if (method === 'POST' && route.startsWith('/profiles/') && route.endsWith('/ai-topics')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/ai-topics'.length));
        const body = await readJson(req);
        if (runner && typeof runner.generateAiTopics === 'function') {
          const out = await runner.generateAiTopics({
            profileId: id,
            count: body.count,
            direction: body.direction || '',
            benchmarkTitle: body.benchmarkTitle || '',
            funnelFocus: body.funnelFocus || '',
            carrier: body.carrier || 'note',
            focusCoverImage: body.focusCoverImage || '',
          });
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法调用默认模型策划选题');
      }
      if (method === 'POST' && route.startsWith('/profiles/') && route.endsWith('/ai-copy')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/ai-copy'.length));
        const body = await readJson(req);
        if (runner && typeof runner.generateAiCopy === 'function') {
          const out = await runner.generateAiCopy({
            profileId: id,
            sceneId: body.sceneId || '',
            topic: body.topic || '',
            funnelTier: body.funnelTier || '',
            angleTag: body.angleTag || '',
            painTrigger: body.painTrigger || '',
            conversionHook: body.conversionHook || '',
            sellingPoint: body.sellingPoint || '',
            hookReason: body.hookReason || '',
            carrier: body.carrier || 'note',
            noteType: body.noteType || 'cart',
            userHint: body.userHint || '',
            coverImage: body.coverImage || '',
          });
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法调用默认模型创作文案');
      }
      if (method === 'POST' && route === '/vision/index-assets') {
        const body = await readJson(req);
        if (runner && typeof runner.indexVisualAssets === 'function') {
          const out = await runner.indexVisualAssets({
            profileId: body.profileId || '',
            force: Boolean(body.force),
            limit: body.limit,
          });
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪');
      }
      if (method === 'POST' && route === '/vision/save-batch') {
        const body = await readJson(req);
        sendJson(res, 200, {
          ok: true,
          data: service.batchSaveVisionIndex({
            profileImages: body.profileImages || [],
            sceneItems: body.sceneItems || [],
          }),
        });
        return;
      }
      if (method === 'POST' && route.startsWith('/profiles/') && route.endsWith('/topics/save')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/topics/save'.length));
        const body = await readJson(req);
        if (runner && typeof runner.saveTopicCopy === 'function') {
          const saved = runner.saveTopicCopy({ profileId: id, ...body });
          sendJson(res, 200, { ok: true, data: saved });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪');
      }
      if (method === 'POST' && route.startsWith('/profiles/') && route.endsWith('/match-media')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/match-media'.length));
        const body = await readJson(req);
        if (runner && typeof runner.matchMediaForTopic === 'function') {
          const matched = runner.matchMediaForTopic({ profileId: id, ...body });
          sendJson(res, 200, { ok: true, data: matched });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪');
      }
      if (method === 'PATCH' && route.startsWith('/profiles/') && route.endsWith('/image-meta')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/image-meta'.length));
        const body = await readJson(req);
        sendJson(res, 200, {
          ok: true,
          data: service.updateProfileImageMeta({
            profileId: id,
            filename: body.filename,
            role: body.role,
            tags: body.tags,
            visualDesc: body.visualDesc,
            visualHook: body.visualHook,
          }),
        });
        return;
      }
      if (method === 'POST' && route.startsWith('/profiles/') && route.endsWith('/plan-scenes-copy')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/plan-scenes-copy'.length));
        const body = await readJson(req);
        if (runner && typeof runner.planScenesAndCopy === 'function') {
          const planned = await runner.planScenesAndCopy({
            profileId: id,
            count: body.count,
            prompt: body.prompt || '',
            replace: Boolean(body.replace),
          });
          sendJson(res, 200, { ok: true, data: planned });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法策划场景与文案');
      }
      if (method === 'POST' && route.startsWith('/profiles/') && route.includes('/scenes/') && route.endsWith('/variants')) {
        const rest = route.slice('/profiles/'.length, -'/variants'.length);
        const splitIdx = rest.indexOf('/scenes/');
        const id = decodeURIComponent(rest.slice(0, splitIdx));
        const sceneId = decodeURIComponent(rest.slice(splitIdx + '/scenes/'.length));
        const body = await readJson(req);
        if (runner && typeof runner.createSceneVariant === 'function') {
          const created = await runner.createSceneVariant({
            profileId: id,
            sceneId,
            prompt: body.prompt || '',
          });
          sendJson(res, 200, { ok: true, data: created });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法生成 A/B 变体');
      }
      if (method === 'PATCH' && route.startsWith('/profiles/') && route.endsWith('/audience-tags')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/audience-tags'.length));
        const body = await readJson(req);
        sendJson(res, 200, {
          ok: true,
          data: service.updateProfileAudienceTags({
            profileId: id,
            audienceTags: body.audienceTags,
          }),
        });
        return;
      }
      if (method === 'PATCH' && route.startsWith('/profiles/') && route.includes('/scenes/')) {
        const rest = route.slice('/profiles/'.length);
        const splitIdx = rest.indexOf('/scenes/');
        const id = decodeURIComponent(rest.slice(0, splitIdx));
        const sceneId = decodeURIComponent(rest.slice(splitIdx + '/scenes/'.length));
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.updateSceneCampaign({ profileId: id, sceneId, patch: body }) });
        return;
      }
      if (method === 'POST' && route.startsWith('/profiles/') && route.endsWith('/auto-fill')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length, -'/auto-fill'.length));
        sendJson(res, 200, { ok: true, data: service.autoFillProfileAttributes(id) });
        return;
      }
      if (method === 'DELETE' && route.startsWith('/profiles/')) {
        const id = decodeURIComponent(route.slice('/profiles/'.length));
        sendJson(res, 200, { ok: true, data: service.deleteProfile(id) });
        return;
      }

      // Graphic Notes (带货图文) CRUD & single-slot replace
      if (method === 'GET' && route === '/llm/models') {
        if (runner && typeof runner.listLlmModels === 'function') {
          const out = await runner.listLlmModels();
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          data: {
            defaultKey: '',
            defaultModel: '',
            models: [{ key: '', provider: '', model: '', label: '当前默认模型', efforts: [] }],
            thinkingLevels: [
              { id: 'auto', label: '默认思考' },
              { id: 'none', label: '关闭思考' },
              { id: 'low', label: '低思考' },
              { id: 'medium', label: '中思考' },
              { id: 'high', label: '高思考' },
            ],
          },
        });
        return;
      }
      if (method === 'POST' && route === '/notes/polish-copy') {
        const body = await readJson(req);
        if (runner && typeof runner.polishNoteCopy === 'function') {
          const out = await runner.polishNoteCopy({
            field: body.field || 'all',
            title: body.title || '',
            body: body.body || '',
            hashtags: body.hashtags,
            noteType: body.noteType || 'cart',
            profileId: body.profileId || '',
            modelKey: body.modelKey || '',
            thinkingLevel: body.thinkingLevel || 'auto',
          });
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法 AI 润色文案');
      }
      if (method === 'POST' && route === '/profiles/polish-copy') {
        const body = await readJson(req);
        if (runner && typeof runner.polishProductCopy === 'function') {
          const out = await runner.polishProductCopy({
            field: body.field || 'title',
            title: body.title || '',
            tags: body.tags,
            profileId: body.profileId || '',
            profileOverride: body.profileOverride || null,
            modelKey: body.modelKey || '',
            thinkingLevel: body.thinkingLevel || 'auto',
          });
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法 AI 生成商品标题/标签');
      }
      if (method === 'POST' && route === '/notes') {
        const body = await readJson(req);
        let prevNote = null;
        if (body && body.id && typeof service.getFullState === 'function') {
          try {
            const stBefore = service.getFullState();
            prevNote = (stBefore.graphicNotes || []).find((n) => n && n.id === body.id) || null;
          } catch {}
        }
        const saved = service.upsertGraphicNote(body);
        if (prevNote && saved && typeof service.recordNoteImplicitFeedback === 'function') {
          const titleChanged = typeof body.title === 'string' && body.title.trim() !== String(prevNote.title || '').trim();
          const bodyChanged = typeof body.body === 'string' && body.body.trim() !== String(prevNote.body || '').trim();
          if (titleChanged || bodyChanged) {
            try { service.recordNoteImplicitFeedback(saved.id, 'loss', '详情页手动改文案', 0.45); } catch {}
          }
        }
        sendJson(res, 200, { ok: true, data: saved });
        return;
      }
      if (method === 'POST' && route === '/notes/restore') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.restoreGraphicNote(body.item, body.index) });
        return;
      }
      if (method === 'POST' && route.startsWith('/notes/') && route.endsWith('/reassemble')) {
        const id = decodeURIComponent(route.slice('/notes/'.length, -'/reassemble'.length));
        if (runner && typeof runner.reassembleNote === 'function') {
          const out = await runner.reassembleNote({ noteId: id });
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法重新组装笔记');
      }
      if (method === 'POST' && route.startsWith('/notes/') && route.endsWith('/live-photos')) {
        const id = decodeURIComponent(route.slice('/notes/'.length, -'/live-photos'.length));
        const body = await readJson(req);
        if (runner && typeof runner.convertNoteToLivePhotos === 'function') {
          const out = await runner.convertNoteToLivePhotos({
            noteId: id,
            livePhotoMode: body.livePhotoMode || 'free',
            liveReplicateEditMode: body.liveReplicateEditMode || 'natural',
            motionPreset: body.motionPreset || '',
          });
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法转换实况图');
      }
      const sanitizePhotosAlbumName = (rawTitle = '', fallbackId = '') => {
        const cleaned = String(rawTitle || '')
          .replace(/[\r\n\t"'`\\/:*?<>|#]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 14);
        const suffix = cleaned || String(fallbackId || '图文').slice(-6);
        return `RSI_${suffix}`;
      };

      // Direct 1-click import of Live Photos into macOS Photos.app (creates per-note album via AppleScript -> iCloud syncs to iPhone without mixing)
      const importItemsToMacPhotos = async (rawItems = [], { albumName = '', forceVideo = false } = {}) => {
        const outDir = path.join(os.tmpdir(), 'ecom-autopilot-photos', `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`);
        fs.mkdirSync(outDir, { recursive: true });
        const pathsToOpen = [];
        for (const it of rawItems) {
          if (!it) continue;
          const treatAsPlainVideo = Boolean(forceVideo || it.isLive === false || it.mediaType === 'video');
          let pvtPath = '';
          if (!treatAsPlainVideo && it.pvtZip) {
            const zipPath = path.join(store.uploadsDir, path.basename(it.pvtZip));
            if (fs.existsSync(zipPath)) {
              const beforeSet = new Set(fs.readdirSync(outDir));
              await new Promise((resolve) => {
                execFile('/usr/bin/unzip', ['-o', '-q', zipPath, '-d', outDir], { timeout: 20000 }, () => resolve());
              });
              const created = fs.readdirSync(outDir).find((f) => !beforeSet.has(f) && /\.pvt$/i.test(f));
              if (created) pvtPath = path.join(outDir, created);
            }
          }
          if (!treatAsPlainVideo && !pvtPath && it.isLive !== false && it.video && it.image && runner && typeof runner.runLocalLivePhoto === 'function') {
            const imgPath = store.resolveMediaFile(it.image);
            const vidPath = store.resolveVideoFile(it.video);
            if (imgPath && vidPath) {
              const ts = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
              const tmpMov = path.join(outDir, `live_${ts}.mov`);
              const tmpZip = path.join(outDir, `live_${ts}.pvt.zip`);
              const packed = await runner.runLocalLivePhoto({
                baseImagePath: imgPath,
                packageVideoPath: vidPath,
                outputVideoPath: tmpMov,
                outputPvtZipPath: tmpZip,
              });
              if (packed && packed.ok && fs.existsSync(tmpZip)) {
                const beforeSet = new Set(fs.readdirSync(outDir));
                await new Promise((resolve) => {
                  execFile('/usr/bin/unzip', ['-o', '-q', tmpZip, '-d', outDir], { timeout: 20000 }, () => resolve());
                });
                const created = fs.readdirSync(outDir).find((f) => !beforeSet.has(f) && /\.pvt$/i.test(f));
                if (created) pvtPath = path.join(outDir, created);
              }
            }
          }
          if (pvtPath && fs.existsSync(pvtPath)) {
            pathsToOpen.push(pvtPath);
          } else if (it.video) {
            const vp = store.resolveVideoFile(it.video);
            if (vp && fs.existsSync(vp)) pathsToOpen.push(vp);
          } else if (it.image) {
            const ip = store.resolveMediaFile(it.image);
            if (ip && fs.existsSync(ip)) pathsToOpen.push(ip);
          }
        }
        if (pathsToOpen.length === 0) {
          throw new GuardError('NO_LIVE_FILES', '未找到可导入照片 App 的实况图或素材文件');
        }
        const safeAlbum = String(albumName || '').trim();
        let albumMode = 'open';
        if (safeAlbum && process.platform === 'darwin') {
          const appleScript = [
            'on run argv',
            '  set targetName to item 1 of argv',
            '  set fileList to {}',
            '  repeat with i from 2 to count of argv',
            '    set end of fileList to (POSIX file (item i of argv))',
            '  end repeat',
            '  tell application "Photos"',
            '    activate',
            '    if not (exists album targetName) then',
            '      make new album named targetName',
            '    end if',
            '    set targetAlbum to album targetName',
            '    import fileList into targetAlbum skip check duplicates yes',
            '  end tell',
            'end run',
          ].join('\n');
          const scriptOk = await new Promise((resolve) => {
            execFile('/usr/bin/osascript', ['-e', appleScript, safeAlbum, ...pathsToOpen], { timeout: 45000 }, (err) => {
              resolve(!err);
            });
          });
          if (scriptOk) albumMode = 'album';
        }
        if (albumMode !== 'album') {
          await new Promise((resolve, reject) => {
            execFile('/usr/bin/open', ['-a', 'Photos', ...pathsToOpen], { timeout: 30000 }, (err) => {
              if (err) reject(new GuardError('OPEN_PHOTOS_FAILED', `打开照片 App 失败：${err.message}`));
              else resolve();
            });
          });
        }
        return {
          ok: true,
          importedCount: pathsToOpen.length,
          albumName: albumMode === 'album' ? safeAlbum : '',
          albumMode,
          files: pathsToOpen.map((p) => path.basename(p)),
        };
      };

      if (method === 'GET' && route.startsWith('/notes/') && route.endsWith('/publish-qr')) {
        const id = decodeURIComponent(route.slice('/notes/'.length, -'/publish-qr'.length));
        const st = store.read();
        const note = (st.graphicNotes || []).find((n) => n && n.id === id);
        if (!note) throw new GuardError('NOT_FOUND', `未找到图文：${id}`);
        const payload = await buildNotePublishQrPayload(store, note, { service, runner });
        sendJson(res, 200, { ok: true, data: payload });
        return;
      }

      if (method === 'POST' && route.startsWith('/notes/') && route.endsWith('/import-photos')) {
        const id = decodeURIComponent(route.slice('/notes/'.length, -'/import-photos'.length));
        const st = store.read();
        const note = (st.graphicNotes || []).find((n) => n && n.id === id);
        if (!note) throw new GuardError('NOT_FOUND', `未找到图文：${id}`);
        const isVideoNote = Boolean(
          note.paradigm === '主图视频笔记'
          || (!note.hasLivePhoto && Array.isArray(note.liveMedia) && note.liveMedia.some((m) => m && m.video)),
        );
        const liveList = (Array.isArray(note.liveMedia) ? note.liveMedia : []).filter((m) => m && (m.pvtZip || m.video || m.image));
        const fallbackList = liveList.length > 0 ? liveList : (note.images || []).map((im) => ({ image: im }));
        const targetAlbum = sanitizePhotosAlbumName(note.title, note.id);
        const out = await importItemsToMacPhotos(fallbackList, { albumName: targetAlbum, forceVideo: isVideoNote });
        if (typeof service.recordNoteImplicitFeedback === 'function') {
          try { service.recordNoteImplicitFeedback(id, 'win', '确认入相册准备发布'); } catch {}
        }
        store.mutate((cur) => {
          const hit = (cur.graphicNotes || []).find((n) => n && n.id === id);
          if (hit) {
            hit.photosAlbumName = out.albumName || targetAlbum;
            hit.photosImportedAt = new Date().toISOString();
          }
        });
        sendJson(res, 200, { ok: true, data: { ...out, albumName: out.albumName || targetAlbum } });
        return;
      }

      if (method === 'GET' && route.startsWith('/notes/') && route.endsWith('/live-zip')) {
        const id = decodeURIComponent(route.slice('/notes/'.length, -'/live-zip'.length));
        const stateNow = store.read();
        const note = (stateNow.graphicNotes || []).find((n) => n && n.id === id);
        if (!note) throw new GuardError('NOT_FOUND', `未找到图文作品：${id}`);
        const liveList = Array.isArray(note.liveMedia) ? note.liveMedia.filter((m) => m && m.pvtZip) : [];
        if (liveList.length === 0) throw new GuardError('NOT_FOUND', '该图文尚未生成实况包，请先点击「转实况」');
        const idxParam = url.searchParams.get('index');
        if (idxParam !== null && idxParam !== '') {
          const idx = Math.max(0, Math.min(liveList.length - 1, Number(idxParam) || 0));
          const zipPath = path.join(store.uploadsDir, path.basename(liveList[idx].pvtZip));
          if (!fs.existsSync(zipPath)) throw new GuardError('NOT_FOUND', '实况包文件不存在');
          const buf = fs.readFileSync(zipPath);
          res.writeHead(200, {
            'content-type': 'application/zip',
            'content-disposition': `attachment; filename="${encodeURIComponent(`live_${id}_${idx + 1}.pvt.zip`)}"`,
            'content-length': buf.length,
          });
          res.end(buf);
          return;
        }
        // Single slide -> return .pvt.zip directly; multi-slide -> bundle all .pvt.zip into one zip
        if (liveList.length === 1) {
          const zipPath = path.join(store.uploadsDir, path.basename(liveList[0].pvtZip));
          if (!fs.existsSync(zipPath)) throw new GuardError('NOT_FOUND', '实况包文件不存在');
          const buf = fs.readFileSync(zipPath);
          res.writeHead(200, {
            'content-type': 'application/zip',
            'content-disposition': `attachment; filename="${encodeURIComponent(`live_${id}_1.pvt.zip`)}"`,
            'content-length': buf.length,
          });
          res.end(buf);
          return;
        }
        const { execFileSync } = await import('node:child_process');
        const tmpBundle = path.join(store.uploadsDir, `_bundle_${id}_${Date.now().toString(36)}.zip`);
        const zipNames = liveList.map((m) => path.basename(m.pvtZip)).filter((fn) => fs.existsSync(path.join(store.uploadsDir, fn)));
        if (zipNames.length === 0) throw new GuardError('NOT_FOUND', '实况包文件不存在');
        try {
          execFileSync('/usr/bin/zip', ['-j', '-q', tmpBundle, ...zipNames.map((fn) => path.join(store.uploadsDir, fn))]);
          const buf = fs.readFileSync(tmpBundle);
          try { fs.unlinkSync(tmpBundle); } catch {}
          res.writeHead(200, {
            'content-type': 'application/zip',
            'content-disposition': `attachment; filename="${encodeURIComponent(`live_${id}_all.zip`)}"`,
            'content-length': buf.length,
          });
          res.end(buf);
          return;
        } catch (err) {
          try { fs.unlinkSync(tmpBundle); } catch {}
          throw new GuardError('ZIP_FAILED', `打包实况包失败：${String(err?.message || err)}`);
        }
      }
      if (method === 'POST' && route === '/rsi/evolve') {
        const body = await readJson(req);
        if (!runner || typeof runner.runAutoRsiEvolution !== 'function') {
          throw new GuardError('UNAVAILABLE', '当前环境不支持 RSI 自动进化');
        }
        const data = await runner.runAutoRsiEvolution({
          maxTasks: body.maxTasks,
          autoStart: body.autoStart !== false,
        });
        sendJson(res, 200, { ok: true, data });
        return;
      }
      if (method === 'POST' && route === '/viral-refs/patrol') {
        const body = await readJson(req);
        if (!runner || typeof runner.patrolXhsCases !== 'function') {
          throw new GuardError('UNAVAILABLE', '当前环境不支持小红书巡检');
        }
        const data = await runner.patrolXhsCases({
          keyword: body.keyword,
          minLikes: body.minLikes,
          limit: body.limit,
          finalLimit: body.finalLimit,
          maxKeywords: body.maxKeywords,
          notesPerKeyword: body.notesPerKeyword,
          profileId: body.profileId,
        });
        sendJson(res, 200, { ok: true, data });
        return;
      }
      if (method === 'POST' && route.startsWith('/notes/') && route.endsWith('/slot-cover-frames')) {
        const id = decodeURIComponent(route.slice('/notes/'.length, -'/slot-cover-frames'.length));
        const body = await readJson(req);
        if (!runner || typeof runner.extractLiveCoverFrames !== 'function') {
          throw new GuardError('UNAVAILABLE', '当前环境不支持实况抽帧');
        }
        const data = await runner.extractLiveCoverFrames({
          noteId: id,
          slotIndex: body.slotIndex,
          count: body.count,
        });
        sendJson(res, 200, { ok: true, data });
        return;
      }
      if (method === 'POST' && route.startsWith('/notes/') && route.endsWith('/slot-cover')) {
        const id = decodeURIComponent(route.slice('/notes/'.length, -'/slot-cover'.length));
        const body = await readJson(req);
        if (!runner || typeof runner.pickLiveSlotCover !== 'function') {
          throw new GuardError('UNAVAILABLE', '当前环境不支持重截实况封面');
        }
        const data = await runner.pickLiveSlotCover({
          noteId: id,
          slotIndex: body.slotIndex,
          timeSec: body.timeSec,
        });
        sendJson(res, 200, { ok: true, data });
        return;
      }
      if (method === 'POST' && route.startsWith('/notes/') && route.endsWith('/replace-image')) {
        const id = decodeURIComponent(route.slice('/notes/'.length, -'/replace-image'.length));
        const body = await readJson(req);
        sendJson(res, 200, {
          ok: true,
          data: service.replaceGraphicNoteImage({
            noteId: id,
            slotIndex: body.slotIndex,
            newImage: body.newImage,
          }),
        });
        return;
      }
      if (method === 'DELETE' && route.startsWith('/notes/')) {
        const id = decodeURIComponent(route.slice('/notes/'.length));
        sendJson(res, 200, { ok: true, data: service.deleteGraphicNote(id) });
        return;
      }

      // Short Videos (带货视频) CRUD & in-place replace
      if (method === 'POST' && route === '/videos') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.upsertShortVideo(body) });
        return;
      }
      if (method === 'POST' && route === '/videos/restore') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.restoreShortVideo(body.item, body.index) });
        return;
      }
      if (method === 'POST' && route.startsWith('/videos/') && route.endsWith('/replace-video')) {
        const id = decodeURIComponent(route.slice('/videos/'.length, -'/replace-video'.length));
        const body = await readJson(req);
        sendJson(res, 200, {
          ok: true,
          data: service.replaceShortVideoFile({
            videoId: id,
            newVideoFile: body.newVideoFile,
            durationSec: body.durationSec,
          }),
        });
        return;
      }
      if (method === 'POST' && route.startsWith('/videos/') && route.endsWith('/replace-cover')) {
        const id = decodeURIComponent(route.slice('/videos/'.length, -'/replace-cover'.length));
        const body = await readJson(req);
        sendJson(res, 200, {
          ok: true,
          data: service.replaceShortVideoCover({
            videoId: id,
            newCoverImage: body.newCoverImage,
          }),
        });
        return;
      }
      if (method === 'DELETE' && route.startsWith('/videos/')) {
        const id = decodeURIComponent(route.slice('/videos/'.length));
        sendJson(res, 200, { ok: true, data: service.deleteShortVideo(id) });
        return;
      }

      // Viral refs CRUD & light task (deconstruct / import-url)
      if (method === 'POST' && route === '/viral-refs/import-url') {
        const body = await readJson(req);
        if (runner && typeof runner.importViralCaseByUrl === 'function') {
          const out = await runner.importViralCaseByUrl({ rawInput: body.rawInput || body.url || '' });
          if (out && out.ok) scheduleAutopilotChainTick(3000);
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法抓取案例');
      }
      if (method === 'POST' && route === '/viral-refs') {
        const body = await readJson(req);
        const created = service.createViralRef(body);
        scheduleAutopilotChainTick(3000);
        sendJson(res, 200, { ok: true, data: created });
        return;
      }
      if (method === 'PATCH' && route.startsWith('/viral-refs/') && !route.endsWith('/deconstruct')) {
        const id = decodeURIComponent(route.slice('/viral-refs/'.length));
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.updateViralRef(id, body) });
        return;
      }
      if (method === 'POST' && route.startsWith('/viral-refs/') && route.endsWith('/deconstruct')) {
        const id = decodeURIComponent(route.slice('/viral-refs/'.length, -'/deconstruct'.length));
        const out = (runner && typeof runner.deconstructViralRef === 'function')
          ? await runner.deconstructViralRef(id)
          : service.deconstructViralRef(id);
        sendJson(res, 200, { ok: true, data: out });
        return;
      }
      if (method === 'DELETE' && route.startsWith('/viral-refs/')) {
        const id = decodeURIComponent(route.slice('/viral-refs/'.length));
        sendJson(res, 200, { ok: true, data: service.deleteViralRef(id) });
        return;
      }

      // Queue operations
      if (method === 'PATCH' && route === '/queue/select-all') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.toggleAllQueue(body.checked) });
        return;
      }
      if (method === 'POST' && route === '/queue/restore') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.restoreQueueItem(body.item, body.index) });
        return;
      }
      if (method === 'POST' && route === '/queue/republish') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.prepareRepublish(body) });
        return;
      }
      if (method === 'POST' && route.startsWith('/queue/') && route.endsWith('/cancel')) {
        const id = decodeURIComponent(route.slice('/queue/'.length, -'/cancel'.length));
        const resData = service.cancelQueuePublish(id);
        if (runner && typeof runner.cancelTask === 'function') {
          for (const tid of (resData.cancelledTaskIds || [])) {
            runner.cancelTask(tid);
          }
        }
        sendJson(res, 200, { ok: true, data: resData });
        return;
      }
      if (method === 'PATCH' && route.startsWith('/queue/')) {
        const id = decodeURIComponent(route.slice('/queue/'.length));
        const body = await readJson(req);
        const updated = service.updateQueueItem(id, body);
        if (body && body.checked === false && updated && updated.noteId && typeof service.recordNoteImplicitFeedback === 'function') {
          try { service.recordNoteImplicitFeedback(updated.noteId, 'loss', '首页移出待发清单'); } catch {}
        }
        sendJson(res, 200, { ok: true, data: updated });
        return;
      }
      if (method === 'DELETE' && route.startsWith('/queue/')) {
        const id = decodeURIComponent(route.slice('/queue/'.length));
        sendJson(res, 200, { ok: true, data: service.deleteQueueItem(id) });
        return;
      }

      // Race actions
      if (method === 'POST' && route === '/race/restore') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.restoreRaceMetric(body.item, body.index) });
        return;
      }
      if (method === 'POST' && route.startsWith('/race/') && route.endsWith('/promote')) {
        const id = decodeURIComponent(route.slice('/race/'.length, -'/promote'.length));
        sendJson(res, 200, { ok: true, data: service.promoteRaceToViral(id) });
        return;
      }
      if (method === 'DELETE' && route.startsWith('/race/')) {
        const id = decodeURIComponent(route.slice('/race/'.length));
        sendJson(res, 200, { ok: true, data: service.deleteRaceMetric(id) });
        return;
      }

      // Media Assets (unified images / videos / live photos)
      if (method === 'GET' && route === '/media-assets') {
        sendJson(res, 200, { ok: true, data: service.listMediaAssets() });
        return;
      }
      if (method === 'POST' && route === '/media-assets/pick-folder') {
        const pickedPath = await new Promise((resolve) => {
          execFile(
            'osascript',
            ['-e', 'POSIX path of (choose folder with prompt "选择素材导出文件夹")'],
            { timeout: 120000 },
            (err, stdout) => {
              if (err) { resolve(''); return; }
              resolve(String(stdout || '').trim());
            },
          );
        });
        sendJson(res, 200, { ok: Boolean(pickedPath), data: { path: pickedPath, cancelled: !pickedPath } });
        return;
      }
      if (method === 'POST' && route === '/media-assets/import-photos') {
        const body = await readJson(req);
        const idSet = new Set((Array.isArray(body.ids) ? body.ids : []).map((x) => String(x || '').trim()).filter(Boolean));
        if (idSet.size === 0) throw new GuardError('MISSING_REQUIRED_FIELD', '请先选择要导入照片 App 的素材');
        const allItems = service.listMediaAssets();
        const picked = allItems.filter((it) => idSet.has(it.id));
        const out = await importItemsToMacPhotos(picked);
        sendJson(res, 200, { ok: true, data: out });
        return;
      }
      if (method === 'POST' && route === '/media-assets/export') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.exportMediaAssets(body) });
        return;
      }
      if (method === 'POST' && route === '/media-assets/delete') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.deleteMediaAssets(body) });
        return;
      }
      if (method === 'POST' && route === '/media-assets/assemble-note') {
        const body = await readJson(req);
        const out = (runner && typeof runner.composeAndAssembleLiveNote === 'function')
          ? await runner.composeAndAssembleLiveNote(body)
          : service.assembleNoteFromMedia(body);
        sendJson(res, 200, { ok: true, data: out });
        return;
      }
      if (method === 'POST' && route === '/media-assets/prepare-product-card-task') {
        const body = await readJson(req);
        const host = String(req.headers.host || '127.0.0.1:18799');
        const apiBase = body.apiBase || `http://${host}`;
        sendJson(res, 200, { ok: true, data: service.prepareProductVideoEditTask({ ...body, apiBase }) });
        return;
      }
      if (method === 'POST' && route === '/media-assets/assemble-product-card') {
        const body = await readJson(req);
        const cardOut = service.assembleProductCardFromMedia(body);
        if (body.assembleNoteAfterCard && cardOut && cardOut.profile && cardOut.profile.id && Array.isArray(body.ids) && body.ids.length > 0) {
          try {
            const allMedia = service.listMediaAssets();
            const byId = new Map(allMedia.map((m) => [m.id, m]));
            const imgMeta = (cardOut.profile.imageMeta && typeof cardOut.profile.imageMeta === 'object') ? cardOut.profile.imageMeta : {};
            const roleOf = (id) => {
              const m = byId.get(id);
              return String((m && m.image && imgMeta[m.image] && imgMeta[m.image].role) || '').trim();
            };
            const filteredIds = body.ids.filter((id) => roleOf(id) !== '音量键侧面');
            const poolIds = (filteredIds.length > 0 ? filteredIds : body.ids).slice(0, 5);
            const coverIds = [
              poolIds.find((id) => roleOf(id) === '上机背面'),
              poolIds.find((id) => roleOf(id) === '裸壳图'),
            ].filter(Boolean);
            if (coverIds.length === 0 && poolIds[0]) coverIds.push(poolIds[0]);
            const assembledNotes = [];
            for (const coverId of coverIds.slice(0, 2)) {
              const orderedIds = [coverId, ...poolIds.filter((id) => id !== coverId)].slice(0, 5);
              const noteOut = (runner && typeof runner.composeAndAssembleLiveNote === 'function')
                ? await runner.composeAndAssembleLiveNote({ ids: orderedIds, profileId: cardOut.profile.id, preferredCoverId: coverId })
                : service.assembleNoteFromMedia({ ids: orderedIds, profileId: cardOut.profile.id });
              if (noteOut) assembledNotes.push(noteOut);
            }
            cardOut.assembledNote = assembledNotes[0] || null;
            cardOut.assembledNotes = assembledNotes;
          } catch {}
        }
        if (body.assembleVideoNoteAfterCard !== false && cardOut && cardOut.profile && cardOut.profile.id && cardOut.mainVideo) {
          try {
            const vidCopy = (runner && typeof runner.composeVideoNoteCopy === 'function')
              ? await runner.composeVideoNoteCopy({ profileId: cardOut.profile.id })
              : null;
            cardOut.assembledVideoNote = service.assembleVideoNoteFromMainVideo({
              profileId: cardOut.profile.id,
              mainVideo: cardOut.mainVideo,
              coverImage: (Array.isArray(cardOut.mainImages) && cardOut.mainImages[0]) || '',
              title: vidCopy?.title || '',
              body: vidCopy?.body || '',
              hashtags: Array.isArray(vidCopy?.hashtags) ? vidCopy.hashtags : [],
            });
          } catch {}
        }
        if (body.autoPublishAfterAssemble !== false && cardOut && cardOut.profile && cardOut.profile.id) {
          const pubTask = triggerAutoPublishAssembledCard(cardOut.profile.id, body.taskId || '');
          if (pubTask) cardOut.autoPublishTaskId = pubTask.taskId;
        }
        sendJson(res, 200, { ok: true, data: cardOut });
        return;
      }
      if (method === 'POST' && route === '/media-assets/stitch-video') {
        const body = await readJson(req);
        const out = service.stitchVideoFromMedia(body);
        sendJson(res, 200, { ok: true, data: out });
        return;
      }
      if (method === 'POST' && route === '/media-assets/apply-to-product') {
        const body = await readJson(req);
        const out = service.applyMediaToProduct(body);
        sendJson(res, 200, { ok: true, data: out });
        return;
      }
      if (method === 'POST' && route === '/media-assets/import') {
        store.ensureDirs();
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        const importMode = String(req.headers['x-import-mode'] || '').trim().toLowerCase();
        let origName = '';
        let buf = null;
        if (ct.includes('application/json')) {
          const body = await readJson(req);
          origName = String(body.filename || 'upload.bin');
          const rawB64 = String(body.dataUrl || body.base64 || '');
          const m = rawB64.match(/^data:[^;]+;base64,(.+)$/i);
          buf = Buffer.from(m ? m[1] : rawB64, 'base64');
        } else {
          origName = decodeURIComponent(String(req.headers['x-filename'] || 'upload.bin'));
          buf = await readRawBody(req, MAX_VIDEO_UPLOAD_BYTES);
        }
        if (!buf || buf.length === 0) {
          throw new GuardError('EMPTY_UPLOAD', '上传文件内容为空');
        }
        const safeOrig = path.basename(origName).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
        const lowName = safeOrig.toLowerCase();
        const ext = path.extname(lowName);
        const ts = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const registerMeta = String(req.headers['x-register-meta'] || '1') !== '0';

        const extractVideoCover = (vidPath, outJpgPath) => new Promise((resolve) => {
          const tryQlManage = () => {
            const tmpQl = path.join(store.uploadsDir, `_ql_${ts}`);
            try { fs.mkdirSync(tmpQl, { recursive: true }); } catch {}
            execFile('/usr/bin/qlmanage', ['-t', '-s', '1080', '-o', tmpQl, vidPath], { timeout: 15000 }, () => {
              try {
                const pngs = fs.readdirSync(tmpQl).filter((f) => /\.png$/i.test(f));
                if (pngs.length === 0) {
                  try { fs.rmSync(tmpQl, { recursive: true, force: true }); } catch {}
                  resolve(false);
                  return;
                }
                const pngPath = path.join(tmpQl, pngs[0]);
                execFile('/usr/bin/sips', ['-s', 'format', 'jpeg', pngPath, '--out', outJpgPath], { timeout: 15000 }, (sErr) => {
                  try { fs.rmSync(tmpQl, { recursive: true, force: true }); } catch {}
                  resolve(!sErr && fs.existsSync(outJpgPath));
                });
              } catch {
                try { fs.rmSync(tmpQl, { recursive: true, force: true }); } catch {}
                resolve(false);
              }
            });
          };
          const ffmpegBin = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'].find((p) => fs.existsSync(p)) || 'ffmpeg';
          execFile(ffmpegBin, ['-y', '-i', vidPath, '-vframes', '1', '-q:v', '2', outJpgPath], { timeout: 15000 }, (err) => {
            if (!err && fs.existsSync(outJpgPath)) { resolve(true); return; }
            tryQlManage();
          });
        });
        const convertHeicToJpg = (heicPath, outJpgPath) => new Promise((resolve) => {
          execFile('/usr/bin/sips', ['-s', 'format', 'jpeg', heicPath, '--out', outJpgPath], { timeout: 15000 }, (err) => {
            resolve(!err && fs.existsSync(outJpgPath));
          });
        });

        let imported = null;
        if (lowName.endsWith('.pvt.zip') || ext === '.zip') {
          const zipName = `imp_live_${ts}.pvt.zip`;
          const zipPath = path.join(store.uploadsDir, zipName);
          fs.writeFileSync(zipPath, buf);
          const tmpDir = path.join(store.uploadsDir, `_unzip_${ts}`);
          fs.mkdirSync(tmpDir, { recursive: true });
          await new Promise((resolve) => {
            execFile('/usr/bin/unzip', ['-o', '-q', zipPath, '-d', tmpDir], { timeout: 20000 }, () => resolve());
          });
          const walkFiles = (dir) => {
            let out = [];
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
              if (ent.name.startsWith('__MACOSX') || ent.name.startsWith('.')) continue;
              const full = path.join(dir, ent.name);
              if (ent.isDirectory()) out = out.concat(walkFiles(full));
              else out.push(full);
            }
            return out;
          };
          const extracted = walkFiles(tmpDir);
          const vidSrc = extracted.find((p) => /\.(mov|mp4|m4v|webm)$/i.test(p)) || '';
          const imgSrc = extracted.find((p) => /\.(jpg|jpeg|png|webp|heic|heif)$/i.test(p)) || '';
          let savedVid = '';
          let savedImg = '';
          if (vidSrc) {
            const vExt = path.extname(vidSrc).toLowerCase() || '.mov';
            savedVid = `imp_live_${ts}${vExt}`;
            fs.copyFileSync(vidSrc, path.join(store.uploadsDir, savedVid));
          }
          if (imgSrc) {
            const iExt = path.extname(imgSrc).toLowerCase();
            if (iExt === '.heic' || iExt === '.heif') {
              savedImg = `imp_live_${ts}.jpg`;
              const okConv = await convertHeicToJpg(imgSrc, path.join(store.uploadsDir, savedImg));
              if (!okConv) savedImg = '';
            } else {
              savedImg = `imp_live_${ts}${iExt || '.jpg'}`;
              fs.copyFileSync(imgSrc, path.join(store.uploadsDir, savedImg));
            }
          }
          if (!savedImg && savedVid) {
            const covCand = `imp_live_${ts}_cov.jpg`;
            const okCov = await extractVideoCover(path.join(store.uploadsDir, savedVid), path.join(store.uploadsDir, covCand));
            if (okCov) savedImg = covCand;
          }
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
          if (!savedVid && !savedImg) {
            try { fs.unlinkSync(zipPath); } catch {}
            throw new GuardError('INVALID_LIVE_ZIP', '压缩包中未找到实况视频或图片文件');
          }
          imported = {
            image: savedImg,
            video: savedVid,
            pvtZip: savedVid ? zipName : '',
            mediaType: savedVid ? 'live' : 'image',
            title: safeOrig.replace(/\.pvt\.zip$|\.zip$/i, ''),
            tags: [savedVid ? '实况图' : '图片'],
          };
        } else if (['.mp4', '.mov', '.m4v', '.webm'].includes(ext)) {
          const savedVid = `imp_vid_${ts}${ext}`;
          const vidPath = path.join(store.uploadsDir, savedVid);
          fs.writeFileSync(vidPath, buf);
          const covName = `imp_vid_${ts}_cov.jpg`;
          const okCov = await extractVideoCover(vidPath, path.join(store.uploadsDir, covName));
          const asLive = importMode === 'live';
          imported = {
            image: okCov ? covName : '',
            video: savedVid,
            pvtZip: '',
            mediaType: asLive ? 'live' : 'video',
            title: safeOrig.replace(/\.[^.]+$/, ''),
            tags: [asLive ? '实况图' : '视频'],
          };
        } else if (['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif'].includes(ext)) {
          let savedImg = '';
          if (ext === '.heic' || ext === '.heif') {
            const tmpHeic = path.join(store.uploadsDir, `_tmp_${ts}${ext}`);
            fs.writeFileSync(tmpHeic, buf);
            savedImg = `imp_img_${ts}.jpg`;
            const okConv = await convertHeicToJpg(tmpHeic, path.join(store.uploadsDir, savedImg));
            try { fs.unlinkSync(tmpHeic); } catch {}
            if (!okConv) throw new GuardError('INVALID_IMAGE', 'HEIC 图片转换失败');
          } else {
            savedImg = `imp_img_${ts}${ext}`;
            fs.writeFileSync(path.join(store.uploadsDir, savedImg), buf);
          }
          imported = {
            image: savedImg,
            video: '',
            pvtZip: '',
            mediaType: 'image',
            title: safeOrig.replace(/\.[^.]+$/, ''),
            tags: ['图片'],
          };
        } else {
          throw new GuardError('UNSUPPORTED_MEDIA', `不支持的文件格式：${ext || safeOrig}`);
        }

        if (registerMeta && imported) {
          const savedMeta = service.updateMediaAssetMeta(imported);
          sendJson(res, 200, { ok: true, data: savedMeta.item || imported });
          return;
        }
        sendJson(res, 200, { ok: true, data: imported });
        return;
      }
      if (method === 'POST' && route.startsWith('/media-assets/') && route.endsWith('/ai-tag')) {
        const id = decodeURIComponent(route.slice('/media-assets/'.length, -'/ai-tag'.length));
        const body = await readJson(req);
        if (runner && typeof runner.aiTagMediaAsset === 'function') {
          const out = await runner.aiTagMediaAsset({
            mediaId: id,
            modelKey: body.modelKey || '',
            thinkingLevel: body.thinkingLevel || '',
          });
          sendJson(res, 200, { ok: true, data: out });
          return;
        }
        throw new GuardError('RUNNER_UNAVAILABLE', '任务执行器未就绪，无法 AI 打标签');
      }
      if (method === 'PATCH' && route.startsWith('/media-assets/')) {
        const id = decodeURIComponent(route.slice('/media-assets/'.length));
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.updateMediaAssetMeta({ id, ...body }) });
        return;
      }

      // Quota
      if (method === 'PATCH' && route === '/quota') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.updateQuota(body) });
        return;
      }

      // Compliance Redlines (永久合规红线清单：仅登记平台违规处罚表达，0-Token 全局硬拦截)
      if (method === 'POST' && route === '/redlines') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.addComplianceRedline(body) });
        return;
      }
      if (method === 'DELETE' && route.startsWith('/redlines/')) {
        const id = decodeURIComponent(route.slice('/redlines/'.length));
        sendJson(res, 200, { ok: true, data: service.deleteComplianceRedline(id) });
        return;
      }

      // Prompt Factors (带置信度的正负向进化因子库：人工锁定/禁用/删除/手工新增)
      if (method === 'POST' && route === '/prompt-factors') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.addPromptFactor(body || {}) });
        return;
      }
      if (method === 'PATCH' && route.startsWith('/prompt-factors/') && route.endsWith('/lock')) {
        const id = decodeURIComponent(route.slice('/prompt-factors/'.length, -'/lock'.length));
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.lockPromptFactor(id, body?.mode || 'none') });
        return;
      }
      if (method === 'DELETE' && route.startsWith('/prompt-factors/')) {
        const id = decodeURIComponent(route.slice('/prompt-factors/'.length));
        sendJson(res, 200, { ok: true, data: service.deletePromptFactor(id) });
        return;
      }

      if (method === 'POST' && route === '/prompts/preview') {
        const body = await readJson(req);
        if (runner && typeof runner.previewPrompt === 'function') {
          const preview = await runner.previewPrompt({
            profileId: body.profileId || '',
            contextRefs: body.contextRefs || {},
          });
          sendJson(res, 200, { ok: true, data: preview });
          return;
        }
        sendJson(res, 200, { ok: true, data: { prompt: '', skipPrompt: false, hint: '' } });
        return;
      }

      // Full-shop shared real-shot scene library CRUD & inline auto-tagging
      if (method === 'GET' && route === '/scene-library') {
        sendJson(res, 200, { ok: true, data: service.listSceneLibrary() });
        return;
      }
      if (method === 'POST' && route === '/scene-library') {
        const body = await readJson(req);
        if (Array.isArray(body?.items)) {
          const saved = [];
          for (const rawItem of body.items) {
            if (!rawItem || !rawItem.image) continue;
            let enriched = rawItem;
            if (rawItem.assetKind !== 'pain' && runner && typeof runner.autoTagScenePayload === 'function' && (!rawItem.spaceType || !Array.isArray(rawItem.audienceTags) || rawItem.audienceTags.length === 0)) {
              const tags = await runner.autoTagScenePayload(rawItem);
              enriched = { ...tags, ...rawItem, audienceTags: (Array.isArray(rawItem.audienceTags) && rawItem.audienceTags.length) ? rawItem.audienceTags : tags.audienceTags, spaceType: rawItem.spaceType || tags.spaceType, cameraAngle: rawItem.cameraAngle || tags.cameraAngle, lighting: rawItem.lighting || tags.lighting, name: rawItem.name || tags.name };
            }
            saved.push(service.upsertSceneLibraryItem(enriched));
          }
          sendJson(res, 200, { ok: true, data: saved });
          return;
        }
        let enriched = body || {};
        if (runner && typeof runner.autoTagScenePayload === 'function' && body?.autoTag) {
          const tags = await runner.autoTagScenePayload(body);
          enriched = { ...tags, ...body, audienceTags: (Array.isArray(body.audienceTags) && body.audienceTags.length) ? body.audienceTags : tags.audienceTags, spaceType: body.spaceType || tags.spaceType, cameraAngle: body.cameraAngle || tags.cameraAngle, lighting: body.lighting || tags.lighting, name: body.name || tags.name };
        }
        sendJson(res, 200, { ok: true, data: service.upsertSceneLibraryItem(enriched) });
        return;
      }
      if (method === 'POST' && route.startsWith('/scene-library/') && route.endsWith('/auto-tag')) {
        const id = decodeURIComponent(route.slice('/scene-library/'.length, -'/auto-tag'.length));
        const existing = service.listSceneLibrary().find((x) => x.id === id);
        if (!existing) {
          sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `未找到实拍场景：${id}` });
          return;
        }
        const tags = (runner && typeof runner.autoTagScenePayload === 'function')
          ? await runner.autoTagScenePayload({ filename: existing.image, name: existing.name, notes: existing.notes })
          : { name: existing.name, spaceType: existing.spaceType, audienceTags: existing.audienceTags, cameraAngle: existing.cameraAngle, lighting: existing.lighting };
        const updated = service.upsertSceneLibraryItem({ ...existing, ...tags, id });
        sendJson(res, 200, { ok: true, data: updated });
        return;
      }
      if (method === 'DELETE' && route.startsWith('/scene-library/')) {
        const id = decodeURIComponent(route.slice('/scene-library/'.length));
        sendJson(res, 200, { ok: true, data: service.deleteSceneLibraryItem(id) });
        return;
      }

      if (method === 'GET' && route === '/autopilot') {
        sendJson(res, 200, { ok: true, data: service.getAutopilotState() });
        return;
      }
      if (method === 'PATCH' && route === '/autopilot') {
        const body = await readJson(req);
        const updated = service.updateAutopilotConfig(body || {});
        syncAutopilotScheduler();
        sendJson(res, 200, { ok: true, data: updated });
        return;
      }
      if (method === 'GET' && route === '/mobile/daily-pack/qr') {
        const payload = await buildDailyPackQrPayload(store, { service, runner });
        sendJson(res, 200, { ok: true, data: payload });
        return;
      }
      if (method === 'GET' && route === '/photos-watch') {
        sendJson(res, 200, { ok: true, data: photosWatcher.getWatchState() });
        return;
      }
      if (method === 'PATCH' && route === '/photos-watch') {
        const body = await readJson(req);
        const updated = photosWatcher.updateWatchConfig(body || {});
        photosWatcher.syncScheduler();
        sendJson(res, 200, { ok: true, data: updated });
        return;
      }
      if (method === 'POST' && route === '/photos-watch/check') {
        const out = await photosWatcher.checkAndImport({ force: true });
        sendJson(res, 200, { ok: true, data: { ...out, watch: photosWatcher.getWatchState() } });
        return;
      }
      const claimWatchMatch = route.match(/^\/photos-watch\/claim\/([^/]+)$/);
      if (method === 'POST' && claimWatchMatch) {
        const out = photosWatcher.claimAutoLaunchTask(decodeURIComponent(claimWatchMatch[1]));
        sendJson(res, 200, { ok: true, data: out });
        return;
      }
      if (method === 'GET' && route === '/autopilot/preview') {
        sendJson(res, 200, { ok: true, data: previewAutopilotTick() });
        return;
      }
      if (method === 'POST' && route === '/autopilot/auth-resolved') {
        const cleared = service.resolveAuthWait();
        const updatedAp = service.appendAutopilotFeed({
          stage: 'auth',
          status: 'ok',
          msg: '已确认浏览器登录有效，恢复自动派发',
        });
        sendJson(res, 200, { ok: true, data: { ...cleared, autopilot: updatedAp } });
        return;
      }
      if (method === 'POST' && route === '/autopilot/tick') {
        let body = {};
        try { body = await readJson(req); } catch { body = {}; }
        const allowedTypes = Array.isArray(body?.allowedTypes) ? body.allowedTypes : null;
        const out = await runAutopilotTick({ manual: true, allowedTypes });
        sendJson(res, 200, { ok: true, data: out });
        return;
      }
      if (method === 'POST' && route === '/autopilot/command') {
        const body = await readJson(req);
        const cmd = String(body?.command || '').trim();
        if (!cmd) throw new GuardError('MISSING_REQUIRED_FIELD', '请输入运营指令');
        const st = scopeStateByPlatforms(store.read());
        const results = [];

        // 1. Toggle autopilot
        if (/^(开启|启动|打开).*自动驾驶|开启巡航/.test(cmd)) {
          service.updateAutopilotConfig({ enabled: true });
          syncAutopilotScheduler();
          results.push('已开启 Agent 自动驾驶');
        } else if (/^(暂停|关闭|停止).*自动驾驶|暂停巡航/.test(cmd)) {
          service.updateAutopilotConfig({ enabled: false });
          syncAutopilotScheduler();
          results.push('已暂停 Agent 自动驾驶');
        }

        // 2. Rule adjustments (e.g. "每天造10条Live", "每天发5篇图文", "每15分钟巡航")
        const rulePatch = {};
        const liveNumM = cmd.match(/(?:每天|日目标|每日)[^\d]{0,6}(\d{1,2})\s*(?:条|个)?\s*(?:live|实况)/i);
        if (liveNumM) rulePatch.dailyLiveTarget = Number(liveNumM[1]);
        const noteNumM = cmd.match(/(?:每天|日目标|每日)[^\d]{0,6}(\d{1,2})\s*(?:篇|条)?\s*(?:图文|笔记)/i);
        if (noteNumM) rulePatch.dailyNoteTarget = Number(noteNumM[1]);
        const intvM = cmd.match(/每\s*(\d{1,3})\s*分钟/);
        if (intvM) rulePatch.intervalMin = Number(intvM[1]);
        if (Object.keys(rulePatch).length > 0) {
          service.updateAutopilotConfig(rulePatch);
          syncAutopilotScheduler();
          const desc = [];
          if (rulePatch.dailyLiveTarget) desc.push(`日目标 ${rulePatch.dailyLiveTarget} 条 Live`);
          if (rulePatch.dailyNoteTarget) desc.push(`日目标 ${rulePatch.dailyNoteTarget} 篇图文`);
          if (rulePatch.intervalMin) desc.push(`每 ${rulePatch.intervalMin} 分钟巡航`);
          results.push(`已更新规则：${desc.join('、')}`);
        }

        // 3. Direct operational intents
        if (/立即巡航|跑一轮|巡航一次/.test(cmd)) {
          const tRes = await runAutopilotTick({ manual: true });
          results.push((tRes.actionsTaken && tRes.actionsTaken.length) ? tRes.actionsTaken.join('；') : '已完成单次巡航');
        } else if (/同步数据|抓数据|拉数据/.test(cmd)) {
          const syncTask = service.dispatchTask({ command: 'fetch_metrics', prompt: cmd, contextRefs: { contentType: 'note' } });
          if (runner && typeof runner.startTaskAsync === 'function') runner.startTaskAsync(syncTask.taskId);
          results.push(`已派发数据同步任务（${syncTask.taskId.slice(0, 12)}）`);
        } else if (/巡检|找爆款/.test(cmd)) {
          if (runner && typeof runner.patrolXhsCases === 'function') {
            const pRes = await runner.patrolXhsCases({ limit: 5 });
            results.push(`爆款巡检完成（新增 ${Number(pRes?.addedCount || 0)} 个案例）`);
          } else {
            results.push('巡检服务暂未就绪');
          }
        } else if (/进化|放大赢家/.test(cmd)) {
          if (runner && typeof runner.runAutoRsiEvolution === 'function') {
            const evRes = await runner.runAutoRsiEvolution({ maxTasks: 2, autoStart: true });
            const cnt = Array.isArray(evRes?.dispatchedTasks) ? evRes.dispatchedTasks.length : 0;
            results.push(`已触发赢家进化（派发 ${cnt} 项任务）`);
          } else {
            results.push('进化引擎暂未就绪');
          }
        } else if (/组图文|组装图文/.test(cmd)) {
          const activeIds = new Set((st.baseProfiles || []).filter((p) => (
            p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true
          )).map((p) => p.id));
          const allM = service.listMediaAssets(st);
          const liveM = allM.filter((m) => (
            m && m.mediaType === 'live' && (!m.baseProfileId || activeIds.has(m.baseProfileId))
          )).slice(0, 4);
          if (liveM.length > 0) {
            const asm = service.assembleNoteFromMedia({ ids: liveM.map((x) => x.id) });
            results.push(`已 0 积分组装实况图文「${asm.note.title}」进入待发布`);
          } else {
            results.push('暂无可用 Live 素材，请先造 Live');
          }
        } else if (/清理|止损/.test(cmd)) {
          const clTask = service.dispatchTask({ command: 'delist_product', prompt: cmd, contextRefs: { contentType: 'note' } });
          if (runner && typeof runner.startTaskAsync === 'function') runner.startTaskAsync(clTask.taskId);
          results.push(`已派发零曝光清理任务（${clTask.taskId.slice(0, 12)}）`);
        } else if (/造\s*live|生成实况|换背景|换手模|换产品/i.test(cmd) && results.length === 0) {
          const activeProfiles = (st.baseProfiles || []).filter((p) => (
            p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true
          ));
          const prof = activeProfiles.find((p) => cmd.includes(String(p.shortTitle || '').slice(0, 4))) || activeProfiles[0];
          const vCase = (st.viralRefs || []).find((v) => v && (v.hasLivePhoto || (Array.isArray(v.liveMedia) && v.liveMedia.some((m) => m && m.video)))) || (st.viralRefs || [])[0];
          if (prof) {
            const editMode = /换手模/.test(cmd) ? 'hand_only' : (/换背景|车内|桌面|咖啡/.test(cmd) ? 'bg_only' : 'product_only');
            const gTask = service.dispatchTask({
              command: 'generate_image',
              prompt: cmd,
              contextRefs: {
                contentType: 'note',
                profileId: prof.id,
                viralRefId: vCase ? vCase.id : '',
                isReplicateModal: true,
                replicateOutputMode: 'live',
                enableLivePhoto: true,
                livePhotoMode: 'ai',
                liveReplicateEditMode: editMode,
                jimengVideoModel: 'dreamina_seedance_40_vision',
                jimengVideoResolution: '720p',
                enableUnlimited: true,
              },
            });
            if (runner && typeof runner.startTaskAsync === 'function') runner.startTaskAsync(gTask.taskId);
            results.push(`已按指令派发「${editMode === 'hand_only' ? '换手模' : (editMode === 'bg_only' ? '换背景' : '换产品')}」造 Live 任务（${gTask.taskId.slice(0, 12)}）`);
          } else {
            results.push('请先在「资产 → 产品」上传首个产品实拍图');
          }
        }

        const summary = results.length > 0 ? results.join('；') : `已收到指令「${cmd}」，当前无匹配快捷动作，建议尝试：开启自动驾驶 / 每天造10条Live / 立即巡航 / 同步数据 / 造Live`;
        const updatedAp = service.appendAutopilotFeed({
          stage: 'command',
          status: 'ok',
          msg: `老板指令「${cmd}」→ ${summary}`,
        });
        sendJson(res, 200, { ok: true, data: { summary, actions: results, autopilot: updatedAp } });
        return;
      }

      // Heavy AgentTask dispatch, polling, and checkpoint resume
      if (method === 'POST' && route === '/tasks') {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.dispatchTask(body) });
        return;
      }
      if (method === 'GET' && route === '/tasks') {
        sendJson(res, 200, { ok: true, data: service.getPendingTasks({ command: query.command }) });
        return;
      }
      if (method === 'GET' && route.startsWith('/tasks/') && !route.endsWith('/resume') && !route.endsWith('/session') && !route.endsWith('/run')) {
        scanAndTriggerAutoPublishCards();
        const id = decodeURIComponent(route.slice('/tasks/'.length));
        const task = service.getTask(id);
        if (!task) {
          sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `未找到任务：${id}` });
          return;
        }
        sendJson(res, 200, { ok: true, data: task });
        return;
      }
      if (method === 'POST' && route.startsWith('/tasks/') && route.endsWith('/run')) {
        const id = decodeURIComponent(route.slice('/tasks/'.length, -'/run'.length));
        if (!runner) {
          sendJson(res, 501, { ok: false, code: 'RUNNER_UNAVAILABLE', error: '脚本执行器未启用' });
          return;
        }
        const task = runner.startTaskAsync(id);
        sendJson(res, 200, { ok: true, data: task });
        return;
      }
      if (method === 'PATCH' && route.startsWith('/tasks/') && route.endsWith('/session')) {
        const id = decodeURIComponent(route.slice('/tasks/'.length, -'/session'.length));
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.attachTaskSession(id, body.sessionId) });
        return;
      }
      if (method === 'POST' && route.startsWith('/tasks/') && route.endsWith('/resume')) {
        const id = decodeURIComponent(route.slice('/tasks/'.length, -'/resume'.length));
        const body = await readJson(req);
        const resumed = service.resumeTask(id);
        if (runner && body.runScript === true && !resumed.sessionId) {
          runner.startTaskAsync(id);
        }
        sendJson(res, 200, { ok: true, data: service.getTask(id) || resumed });
        return;
      }
      if (method === 'POST' && route.startsWith('/tasks/') && route.endsWith('/cancel')) {
        const id = decodeURIComponent(route.slice('/tasks/'.length, -'/cancel'.length));
        if (runner && typeof runner.cancelTask === 'function') {
          runner.cancelTask(id);
        }
        store.mutate((st) => {
          const tk = (st.tasks || []).find((x) => x.taskId === id);
          if (tk && (tk.status === 'pending' || tk.status === 'running' || tk.status === 'waiting_auth')) {
            tk.status = 'failed';
            tk.error = '已手动取消';
            tk.checkpoints = { ...(tk.checkpoints || {}), waitingInLiveQueue: null, pendingLiveVideo: null, rateLimitRetry: null };
            tk.logs = Array.isArray(tk.logs) ? tk.logs : [];
            tk.logs.push({ ts: new Date().toISOString(), msg: '任务已手动取消' });
          }
        });
        sendJson(res, 200, { ok: true, data: service.getTask(id) });
        return;
      }
      if (method === 'GET' && route === '/jimeng/meta') {
        if (!runner || typeof runner.getJimengMeta !== 'function') {
          sendJson(res, 200, { ok: true, data: { signedIn: false, credits: null, models: [] } });
          return;
        }
        const meta = await runner.getJimengMeta({ refresh: query.refresh === '1' || query.refresh === 'true' });
        sendJson(res, 200, { ok: true, data: meta });
        return;
      }
      if (method === 'GET' && route === '/selectors' && selectorsStore) {
        sendJson(res, 200, { ok: true, data: selectorsStore.read() });
        return;
      }
      if (method === 'PATCH' && route === '/selectors' && selectorsStore) {
        const body = await readJson(req);
        sendJson(res, 200, { ok: true, data: service.updateSiteSelectors(body) });
        return;
      }

      // Direct MCP tool bridge endpoint (for Harness Host / E2E test runner)
      if (method === 'POST' && route.startsWith('/mcp/')) {
        const toolName = decodeURIComponent(route.slice('/mcp/'.length));
        const body = await readJson(req);
        const result = await service.callMcpTool(toolName, body);
        sendJson(res, 200, { ok: true, data: result });
        return;
      }

      sendJson(res, 404, { ok: false, code: 'ROUTE_NOT_FOUND', error: `未知路由：${method} ${route}` });
    } catch (err) {
      if (err instanceof GuardError) {
        sendJson(res, err.httpStatus || 400, {
          ok: false,
          code: err.code,
          error: err.message,
          details: err.details,
        });
        return;
      }
      sendJson(res, 500, {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: String(err && err.message ? err.message : err),
      });
    }
  };
}
