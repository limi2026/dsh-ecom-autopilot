// Script-First, LLM-Fallback Task Runner for dsh-ecom-autopilot.
// Runs deterministic ego-browser nodejs scripts (or optional Image API) with 0 Agent loops on the happy path;
// pauses with waiting_auth on login/captcha (0 Token); escalates cleanly to needs_fallback on selector/layout changes.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveDaysOnline, median } from './funnel.mjs';
import {
  CONTENT_ANGLE_META,
  REDCROW_UNIFIED_SCRAPBOOK_STYLE,
  aiTagMediaAsset as aiTagMediaAssetWithLlm,
  classifyProductRefViewWithLlm,
  inspectLiveCoverWithLlm,
  evaluateCaseCoverWithLlm,
  extractCaseVisualSpec,
  buildAiLivePhotoPrompt,
  buildBackgroundRefPrompt,
  buildProductSwapFirstFramePrompt,
  buildRedCrowJimengPrompt,
  buildSceneImagePrompt,
  buildScrapbookSlidePack,
  buildVideoCoverPrompt,
  buildVideoEditPrompt,
  clampNoteTitleGraphemes,
  composeOrderDrivenLiveNoteWithLlm,
  deconstructViralBlueprint,
  deriveAudienceFromSellingPoints,
  draftProductCard,
  generateCarrierCopyWithLlm,
  generateSceneVariantCopy,
  generateViralTopicsWithLlm,
  inferSceneLibraryTags,
  isLegacyCheapScenePrompt,
  listDshLlmModels,
  matchMediaAndSceneForTopic,
  matchRealScenesForProduct,
  pickBestPadImageForTheme,
  planGraphicNoteSet,
  planMainImageSet,
  planProductSceneImages,
  planProductScenesAndCopy,
  planShortVideo,
  polishNoteCopy as polishNoteCopyWithLlm,
  polishProductCopy as polishProductCopyWithLlm,
  resolveDistinctSceneVisual,
  resolveSellingPoints,
} from './drafting.mjs';
import { findScriptFile, getPlatform, isPlatformEnabled, resolve as resolvePlatformCapability } from './platforms/registry.mjs';
import { raceMetricPlatform, scopeStateByPlatforms } from './platforms/visibility.mjs';
import { getAdapter } from './adapters/index.mjs';
import { selectPromptFactorsForInjection } from './factors.mjs';
import {
  assertDailyQuota,
  assertFloorPrice,
  assertNoSevenDayDuplicate,
  checkSevenDayDuplicate,
  ensureQuotaDate,
  sanitizeBannedWords,
} from './guards.mjs';
import { buildComboKey, buildWinnerRegistry, normalizeVariantAxis, resolveMetricReach, resolveRaceComboMeta, variantAxisLabel } from './gpm-loop.mjs';
import { normalizeAudienceTags, normalizeImageEditMode, normalizeNoteType, nowIso, resolveImageSetMedia } from './models.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(__dirname, '..', 'scripts');
const DEFAULT_PLATFORM = 'douyin';
const SYNTHETIC_PUBLISH_ID_RE = /^(?:dy_(?:note|vid)_|vid_dy_|note_dy_|xhs_ark_|xhs_prod_)/i;

// 发布/上架成功必须以平台真实外部 ID 为准，严禁脚本占位符兜底后落库为已发布
function isRealPublishedId(value) {
  const id = String(value || '').trim();
  return Boolean(id) && !SYNTHETIC_PUBLISH_ID_RE.test(id);
}

// 平台能力查表：平台包未声明该能力时回落默认平台，保持既有「非小红书即抖店」行为逐字段等价。
function resolveExec({ platform, contentType, action }) {
  return resolvePlatformCapability({ platform, contentType, action })
    || resolvePlatformCapability({ platform: DEFAULT_PLATFORM, contentType, action });
}

// 生图/造 Live 只允许绑定当前启用平台内的有效商品档案：已删除、已下架、隐藏平台的旧 ID 一律报错，不静默换品
function resolveGenerationProfile(state, profileId = '') {
  const scoped = scopeStateByPlatforms(state || {});
  const active = (scoped.baseProfiles || []).filter((p) => (
    p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true
  ));
  const wanted = String(profileId || '').trim();
  if (wanted) {
    const hit = active.find((p) => p.id === wanted);
    if (!hit) throw new Error(`目标商品档案「${wanted}」已删除、已下架或不在当前启用平台，已停止生成`);
    return hit;
  }
  return active.find((p) => p.cardType === '主卡') || active[0] || null;
}

export function findEgoBrowserCli() {
  const home = os.homedir();
  const candidates = [
    process.env.EGO_BROWSER_CLI,
    path.join(home, '.local', 'bin', 'ego-browser'),
    path.join(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser'),
    path.join(home, 'Library', 'Application Support', 'ego', 'active_version_dir', 'ego-browser'),
    '/Applications/ego lite.app/Contents/MacOS/ego-browser',
    path.join(home, 'Applications', 'ego lite.app', 'Contents/MacOS/ego-browser'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomJitterMs(range = [15, 45]) {
  const min = Math.max(1, Number(range?.[0] ?? 15));
  const max = Math.max(min, Number(range?.[1] ?? 45));
  return Math.round((min + Math.random() * (max - min)) * 1000);
}

// 本地 0-Token 首图主色分析（视觉模型不可用时的降级）：sips 转小 BMP 后统计 HSV 色域占比
function analyzeCaseCoverLocal(imagePath, sellingPoints = []) {
  try {
    if (!imagePath || !fs.existsSync(imagePath)) return { ok: false, skipped: true, source: 'local' };
    const tmp = path.join(os.tmpdir(), `eap-cover-${process.pid}-${Date.now().toString(36)}.bmp`);
    try {
      execFileSync('sips', ['-Z', '96', '-s', 'format', 'bmp', imagePath, '--out', tmp], { stdio: 'ignore', timeout: 10000 });
    } catch {
      return { ok: false, skipped: true, source: 'local' };
    }
    if (!fs.existsSync(tmp)) return { ok: false, skipped: true, source: 'local' };
    const b = fs.readFileSync(tmp);
    try { fs.unlinkSync(tmp); } catch {}
    if (b.length < 54 || b.toString('ascii', 0, 2) !== 'BM') return { ok: false, skipped: true, source: 'local' };
    const off = b.readUInt32LE(10);
    const w = Math.abs(b.readInt32LE(18));
    const h = Math.abs(b.readInt32LE(22));
    const bpp = b.readUInt16LE(28);
    const comp = b.readUInt32LE(30);
    if (!w || !h || comp !== 0 || (bpp !== 24 && bpp !== 32)) return { ok: false, skipped: true, source: 'local' };
    const bytesPer = bpp / 8;
    const rowBytes = Math.floor((bpp * w + 31) / 32) * 4;
    const buckets = { wine: 0, pink: 0, purple: 0, blue: 0, green: 0, yellow: 0, neutral: 0, dark: 0 };
    let total = 0;
    for (let y = 0; y < h; y += 1) {
      const ro = off + y * rowBytes;
      for (let x = 0; x < w; x += 1) {
        const i = ro + x * bytesPer;
        if (i + 2 >= b.length) continue;
        const B = b[i] / 255; const G = b[i + 1] / 255; const R = b[i + 2] / 255;
        total += 1;
        const mx = Math.max(R, G, B); const mn = Math.min(R, G, B); const d = mx - mn;
        let hh = 0;
        if (d > 0) {
          if (mx === R) hh = ((G - B) / d) % 6;
          else if (mx === G) hh = (B - R) / d + 2;
          else hh = (R - G) / d + 4;
          hh *= 60;
          if (hh < 0) hh += 360;
        }
        const sat = mx > 0 ? d / mx : 0;
        const val = mx;
        if (val < 0.12) { buckets.dark += 1; continue; }
        if (sat < 0.14) { buckets.neutral += 1; continue; }
        if ((hh >= 335 || hh <= 14) && sat >= 0.28 && val <= 0.78) buckets.wine += 1;
        else if (hh >= 285 && hh < 350 && (val > 0.78 || sat < 0.45)) buckets.pink += 1;
        else if (hh >= 240 && hh < 300) buckets.purple += 1;
        else if (hh >= 170 && hh < 250) buckets.blue += 1;
        else if (hh >= 70 && hh < 170) buckets.green += 1;
        else if (hh >= 25 && hh < 70) buckets.yellow += 1;
        else buckets.neutral += 1;
      }
    }
    const spText = Array.isArray(sellingPoints) ? sellingPoints.join(' ') : String(sellingPoints || '');
    let family = 'wine';
    if (/勃艮第|酒红|红/.test(spText)) family = 'wine';
    else if (/透黑|黑色|黑/.test(spText)) family = 'dark';
    else if (/透明|高透|清透|白/.test(spText)) family = 'neutral';
    else if (/蓝/.test(spText)) family = 'blue';
    else if (/绿/.test(spText)) family = 'green';
    else if (/紫/.test(spText)) family = 'purple';
    else if (/粉/.test(spText)) family = 'pink';
    else if (/黄|橙/.test(spText)) family = 'yellow';
    const target = buckets[family] || 0;
    const conflicts = Object.keys(buckets)
      .filter((k) => k !== family && !['neutral', 'dark', 'yellow'].includes(k))
      .reduce((acc, k) => acc + buckets[k], 0);
    const ratio = total > 0 ? target / total : 0;
    const dominance = target / Math.max(1, target + conflicts);
    const needRatio = family === 'wine' ? 0.06 : 0.12;
    const colorMatch = Math.round(Math.max(0, Math.min(100, (dominance * 0.65 + Math.min(1, ratio / needRatio) * 0.35) * 100)));
    return {
      ok: true,
      skipped: false,
      source: 'local',
      colorMatch,
      clarity: 60,
      styleScore: 60,
      promoBadge: false,
      hasOtherColor: conflicts > target,
      reason: `本地主色 ${family}=${(ratio * 100).toFixed(1)}% 冲突色=${(total > 0 ? (conflicts / total) * 100 : 0).toFixed(1)}%`,
    };
  } catch {
    return { ok: false, skipped: true, source: 'local' };
  }
}

export function createTaskRunner({ store, service, selectorsStore, getDshCtx = () => null, egoExecutor = null, defaultTextRenderEngine = 'local' }) {
  let copyRotationCounter = 0;
  const activeRuns = new Set();
  const activeChildren = new Map();
  const cancelledTasks = new Set();
  let jimengMetaCache = { data: null, fetchedAt: 0 };
  let jimengMetaInflight = null;

  const pendingVideoTimers = new Map();

  function clearPendingVideoTimer(taskId) {
    const t = pendingVideoTimers.get(taskId);
    if (t) {
      clearTimeout(t);
      pendingVideoTimers.delete(taskId);
    }
  }

  function computePendingPollDelayMs(queuedAt) {
    const elapsed = Math.max(0, Date.now() - Number(queuedAt || Date.now()));
    if (elapsed < 10 * 60 * 1000) return 30 * 1000;
    if (elapsed < 60 * 60 * 1000) return 60 * 1000;
    return 120 * 1000;
  }

  function schedulePendingVideoPoll(taskId, explicitDelayMs = 0) {
    if (!taskId || cancelledTasks.has(taskId)) return;
    clearPendingVideoTimer(taskId);
    const curTask = (store.read().tasks || []).find((x) => x.taskId === taskId);
    const ck = curTask?.checkpoints?.pendingLiveVideo;
    if (!curTask || curTask.status !== 'running' || !ck?.historyId) return;
    const delayMs = explicitDelayMs > 0 ? explicitDelayMs : computePendingPollDelayMs(ck.queuedAt);
    const timer = setTimeout(() => {
      pendingVideoTimers.delete(taskId);
      if (cancelledTasks.has(taskId)) return;
      const latest = (store.read().tasks || []).find((x) => x.taskId === taskId);
      if (!latest || latest.status !== 'running' || !latest.checkpoints?.pendingLiveVideo?.historyId) return;
      executeTask(taskId).catch(() => {});
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    pendingVideoTimers.set(taskId, timer);
  }

  // 即梦 0 积分高峰期频控（ret=1312）阶梯退避：前 5 次每 60s，6~15 次每 180s，16~60 次每 300s（覆盖 > 4 小时晚高峰）
  function computeRateLimitRetryDelayMs(nextRetry = 1, explicitMs = 0) {
    if (Number(explicitMs) > 0) return Number(explicitMs);
    if (nextRetry <= 5) return 60000;
    if (nextRetry <= 15) return 180000;
    return 300000;
  }

  function scheduleRateLimitRetry(taskId, delayMs = 60000) {
    if (!taskId || cancelledTasks.has(taskId)) return;
    clearPendingVideoTimer(taskId);
    const timer = setTimeout(() => {
      pendingVideoTimers.delete(taskId);
      if (cancelledTasks.has(taskId)) return;
      const latest = (store.read().tasks || []).find((x) => x.taskId === taskId);
      if (!latest || latest.status !== 'running' || (!latest.checkpoints?.rateLimitRetry && !latest.checkpoints?.transientRetry)) return;
      executeTask(taskId).catch(() => {});
    }, Math.max(1000, Number(delayMs || 60000)));
    if (typeof timer.unref === 'function') timer.unref();
    pendingVideoTimers.set(taskId, timer);
  }

  function isLiveVideoTask(task, stateSnapshot = null) {
    if (!task || task.command !== 'generate_image') return false;
    // 组装实况图文是轻量 LLM 文案任务，不占用即梦视频单并发通道
    if (task.contextRefs && task.contextRefs.mode === 'assemble_note') return false;
    // 即梦并发通道有限且积分敏感：所有 generate_image 媒体生成任务统一单并发排队，杜绝并行爆发扣积分/触发 1312 频控
    return true;
  }

  function findActiveLiveVideoTask(excludeTaskId = '') {
    const st = store.read();
    const tasks = st.tasks || [];
    for (const tk of tasks) {
      if (!tk || tk.taskId === excludeTaskId) continue;
      if (tk.status !== 'running') continue;
      if (tk.checkpoints?.waitingInLiveQueue) continue;
      if (!isLiveVideoTask(tk, st)) continue;
      if (activeRuns.has(tk.taskId) || Boolean(tk.checkpoints?.pendingLiveVideo?.historyId) || Boolean(tk.checkpoints?.rateLimitRetry)) {
        return tk;
      }
    }
    return null;
  }

  function drainNextQueuedLiveVideoTask() {
    if (findActiveLiveVideoTask('')) return null;
    const st = store.read();
    const waiting = (st.tasks || [])
      .filter((tk) => tk && tk.status === 'running' && tk.checkpoints?.waitingInLiveQueue && !cancelledTasks.has(tk.taskId) && !activeRuns.has(tk.taskId))
      .sort((a, b) => Number(a.checkpoints.waitingInLiveQueue.queuedAt || 0) - Number(b.checkpoints.waitingInLiveQueue.queuedAt || 0));
    if (waiting.length === 0) return null;
    const nextTk = waiting[0];
    const nextCheckpoints = { ...(nextTk.checkpoints || {}), waitingInLiveQueue: null };
    updateTaskState(nextTk.taskId, { checkpoints: nextCheckpoints });
    appendLog(nextTk.taskId, '前序即梦实况/视频任务已结束，轮到当前任务，自动开始提交即梦生成…', 1);
    startTaskAsync(nextTk.taskId);
    return nextTk.taskId;
  }

  function cancelTask(taskId) {
    if (!taskId) return false;
    cancelledTasks.add(taskId);
    clearPendingVideoTimer(taskId);
    const child = activeChildren.get(taskId);
    if (child) {
      try { child.kill('SIGTERM'); } catch {}
      activeChildren.delete(taskId);
    }
    const cur = (store.read().tasks || []).find((x) => x.taskId === taskId);
    if (cur && cur.checkpoints && (cur.checkpoints.waitingInLiveQueue || cur.checkpoints.pendingLiveVideo || cur.checkpoints.rateLimitRetry)) {
      updateTaskState(taskId, {
        checkpoints: { ...cur.checkpoints, waitingInLiveQueue: null, pendingLiveVideo: null, rateLimitRetry: null },
      });
    }
    setTimeout(() => drainNextQueuedLiveVideoTask(), 50);
    return true;
  }

  function appendLog(taskId, msg, stepIndex = undefined) {
    store.mutate((state) => {
      const task = state.tasks.find((t) => t.taskId === taskId);
      if (!task) return;
      task.logs = task.logs || [];
      task.logs.push({ ts: nowIso(), msg: String(msg) });
      if (task.logs.length > 60) task.logs = task.logs.slice(-60);
      if (stepIndex !== undefined) task.stepIndex = stepIndex;
      task.updatedAt = nowIso();
    });
  }

  let onTaskDoneCb = null;
  function setOnTaskDone(fn) {
    onTaskDoneCb = typeof fn === 'function' ? fn : null;
  }
  function notifyTaskDone(taskId, command = '') {
    if (!onTaskDoneCb || !taskId) return;
    try { onTaskDoneCb({ taskId, command, status: 'done' }); } catch { /* ignore hook error */ }
  }

  function updateTaskState(taskId, patch) {
    let becameDone = null;
    store.mutate((state) => {
      const task = state.tasks.find((t) => t.taskId === taskId);
      if (!task) return;
      const prevStatus = task.status;
      Object.assign(task, patch, { updatedAt: nowIso() });
      if (prevStatus !== 'done' && task.status === 'done') {
        becameDone = { taskId: task.taskId, command: task.command, status: task.status };
      }
    });
    if (becameDone && onTaskDoneCb) {
      try { onTaskDoneCb(becameDone); } catch { /* ignore hook error */ }
    }
  }

  function makeAuthScreenshotTarget(taskId) {
    store.ensureDirs();
    const filename = `auth_qr_${taskId}_${Date.now().toString(36)}.png`;
    return {
      authScreenshotFilename: filename,
      authScreenshotPath: path.join(store.uploadsDir, filename),
    };
  }

  function makeProofScreenshotTarget(taskId, tag = 'proof') {
    store.ensureDirs();
    const filename = `proof_${tag}_${taskId}_${Date.now().toString(36)}.png`;
    return {
      proofScreenshotFilename: filename,
      proofScreenshotPath: path.join(store.uploadsDir, filename),
    };
  }

  function buildAuthPrompt(res, defaultUrl) {
    return {
      reason: res.reason || '需要登录，请扫码或打开登录页完成验证',
      authUrl: res.authUrl || res.url || defaultUrl || '',
      authImage: res.authImage || '',
      qrDetected: Boolean(res.qrDetected),
      capturedAt: nowIso(),
    };
  }

  function findRuntimeProfile(state, idOrCode) {
    if (!idOrCode) return null;
    return (state.baseProfiles || []).find((p) => p && (p.id === idOrCode || p.code === idOrCode)) || null;
  }

  function findRuntimeNote(state, id) {
    if (!id) return null;
    return (state.graphicNotes || []).find((n) => n && (n.id === id
      || (n.douyinNoteId && n.douyinNoteId === id)
      || (n.xhsNoteId && n.xhsNoteId === id))) || null;
  }

  function findRuntimeVideo(state, id) {
    if (!id) return null;
    return (state.shortVideos || []).find((v) => v && (v.id === id || (v.douyinVideoId && v.douyinVideoId === id))) || null;
  }

  function runtimeContentType(item) {
    if (!item) return 'card';
    if (item.contentType === 'video' || item.videoId || item.douyinVideoId) return 'video';
    if (item.contentType === 'note' || item.noteId || item.douyinNoteId || item.xhsNoteId) return 'note';
    return 'card';
  }

  function runtimeMainCardCodes(state) {
    return new Set(
      (state.baseProfiles || [])
        .filter((p) => p && p.cardType === '主卡' && p.code)
        .map((p) => String(p.code).trim()),
    );
  }

  function runtimeQuotaCheck(state, command, priorCount = 0) {
    const quotaSnap = { ...(state.quota || {}) };
    ensureQuotaDate(quotaSnap);
    if (priorCount > 0) {
      if (command === 'delist_product') quotaSnap.delistedToday = Number(quotaSnap.delistedToday || 0) + priorCount;
      if (command === 'publish_product') quotaSnap.publishedToday = Number(quotaSnap.publishedToday || 0) + priorCount;
    }
    assertDailyQuota({ command, count: 1, quota: quotaSnap });
  }

  // 执行期硬锁复检：堵住 dispatch 后改价、改标题、改赛马数据或经 resume/run 绕过派发校验
  function assertPublishRuntimeGuards({ state, qItem, publishPlatform = 'douyin' }) {
    const cType = runtimeContentType(qItem);
    const profile = findRuntimeProfile(state, qItem.baseProfileId);
    const note = cType === 'note' ? findRuntimeNote(state, qItem.noteId || qItem.douyinNoteId || qItem.xhsNoteId) : null;
    const video = cType === 'video' ? findRuntimeVideo(state, qItem.videoId) : null;
    const isOrganicNote = cType === 'note' && normalizeNoteType(note?.noteType || qItem.noteType, 'cart') === 'organic';
    if (!profile && !isOrganicNote) {
      throw new Error(`队列条目「${qItem.title || qItem.id}」关联的商品档案不存在，禁止继续发布`);
    }
    if (qItem.publishStatus === 'published') {
      throw new Error(`队列条目「${qItem.title || qItem.id}」已处于已发布状态，禁止重复发布`);
    }
    // 发布前商品承接与素材预检：拦住已下架商品、底价异常、缺首图/视频文件，避免低质无承接内容占用额度
    if (profile) {
      if (profile.publishStatus === 'delisted') {
        throw new Error(`队列条目「${qItem.title || qItem.id}」关联商品已下架，停止导流发布`);
      }
      if (!Number.isFinite(Number(profile.minPrice)) || Number(profile.minPrice) <= 0) {
        throw new Error(`队列条目「${qItem.title || qItem.id}」商品底价配置异常（minPrice 必须大于 0），停止发布`);
      }
    }
    if (cType === 'note') {
      const firstImage = (Array.isArray(note?.images) && note.images.length > 0 ? note.images[0] : qItem.image) || '';
      if (!firstImage) {
        throw new Error(`队列条目「${qItem.title || qItem.id}」缺少首图，停止发布`);
      }
      if (!store.resolveMediaFile(firstImage)) {
        throw new Error(`队列条目「${qItem.title || qItem.id}」首图文件不存在：${firstImage}`);
      }
      if (note?.hasLivePhoto && (!Array.isArray(note.liveMedia) || note.liveMedia.length === 0)) {
        throw new Error(`队列条目「${qItem.title || qItem.id}」已标记实况图文但缺少实况媒体素材，停止发布`);
      }
    } else if (cType === 'video') {
      if (!video || !video.videoFile) {
        throw new Error(`队列条目「${qItem.title || qItem.id}」视频作品缺少视频文件，停止发布`);
      }
      if (!store.resolveVideoFile(video.videoFile)) {
        throw new Error(`队列条目「${qItem.title || qItem.id}」视频文件不存在：${video.videoFile}`);
      }
    } else if (cType === 'card') {
      const firstCardImage = qItem.image || (Array.isArray(profile?.mainImages) ? profile.mainImages[0] : '') || '';
      if (!firstCardImage) {
        throw new Error(`队列条目「${qItem.title || qItem.id}」商品卡缺少首图/主图，停止发布`);
      }
      if (!store.resolveMediaFile(firstCardImage)) {
        throw new Error(`队列条目「${qItem.title || qItem.id}」商品卡首图文件不存在：${firstCardImage}`);
      }
    }
    const pubPack = getPlatform(publishPlatform);
    if (!pubPack) {
      throw new Error(`未安装平台包：${publishPlatform}，禁止继续发布`);
    }
    if (!isPlatformEnabled(state, pubPack.id)) {
      throw new Error(`${pubPack.label}平台包已停用，请先在 配置 → 规则 里启用`);
    }
    const pubCap = resolvePlatformCapability({ platform: pubPack.id, contentType: cType, action: 'publish' });
    if (!pubCap) {
      const label = cType === 'note' ? '图文' : (cType === 'video' ? '视频' : '商品卡');
      throw new Error(`${pubPack.label}暂不支持发布${label}，已拒绝执行`);
    }
    const isXhsPub = pubPack.id === 'xhs';
    const extraRedlines = Array.isArray(state.complianceRedlines) ? state.complianceRedlines : [];
    getAdapter(cType).assertQueueItem({
      queueItem: qItem,
      profile,
      note,
      video,
      requirePublishedProduct: !(cType === 'note' && isXhsPub),
      requireMinImages: !(cType === 'note' && isXhsPub),
      requireVideoFile: true,
      resolveVideoFile: (f) => store.resolveVideoFile(f),
      extraRedlines,
    });
    if (cType === 'card') {
      assertFloorPrice({ price: qItem.price, minPrice: profile.minPrice, profileName: qItem.title });
      if (Array.isArray(profile.specs) && profile.specs.length > 0) {
        assertFloorPrice({ specs: profile.specs, minPrice: profile.minPrice, profileName: profile.shortTitle || qItem.title });
      }
    }
    const effectiveTitle = cType === 'note'
      ? String(note?.title || qItem.title || '')
      : (cType === 'video' ? String(video?.title || qItem.title || '') : String(qItem.title || ''));
    assertNoSevenDayDuplicate({
      title: effectiveTitle,
      contentType: cType,
      queue: state.queue || [],
      raceMetrics: state.raceMetrics || [],
      excludeId: qItem.id,
      excludeIds: [qItem.id, qItem.noteId, qItem.videoId, note?.id, video?.id].filter(Boolean),
      publishedOnly: true,
    });
    runtimeQuotaCheck(state, 'publish_product');
  }

  // 可选的发布前视觉预检（宿主提供视觉模型时才调用，无 DSH 上下文时自动跳过）
  async function runPublishVisualPreflight({ profile, note, video, cType }) {
    const dshCtx = typeof getDshCtx === 'function' ? getDshCtx() : null;
    if (!dshCtx) return { ok: true, skipped: true };
    let coverName = '';
    if (cType === 'note') {
      if (!note?.hasLivePhoto) return { ok: true, skipped: true };
      const liveList = Array.isArray(note.liveMedia) ? note.liveMedia : [];
      const firstLive = liveList.find((m) => m && (m.image || m.video)) || null;
      coverName = (firstLive && firstLive.image) || (Array.isArray(note.images) ? note.images[0] : '');
    } else if (cType === 'video') {
      coverName = video?.coverImage || '';
    } else {
      return { ok: true, skipped: true };
    }
    if (!coverName) return { ok: true, skipped: true };
    const coverImagePath = store.resolveMediaFile(coverName);
    if (!coverImagePath) return { ok: true, skipped: true };
    const prodRef = (Array.isArray(profile?.mainImages) && profile.mainImages[0]) || '';
    const productRefImagePath = prodRef ? (store.resolveMediaFile(prodRef) || '') : '';
    const proseText = [
      profile?.title,
      profile?.shortTitle,
      ...(Array.isArray(profile?.sellingPoints) ? profile.sellingPoints : []),
      ...(Array.isArray(profile?.attributes) ? profile.attributes.map((a) => `${a?.name || ''}${a?.value || ''}`) : []),
    ].filter(Boolean).join(' ');
    const mc = (store.read().modelConfig || {});
    const res = await inspectLiveCoverWithLlm({
      dshCtx,
      coverImagePath,
      productRefImagePath,
      isMagSafe: /磁吸|MagSafe/i.test(proseText),
      productTitle: profile?.title || profile?.shortTitle || '',
      caseSpec: profile ? extractCaseVisualSpec(profile) : null,
      modelKey: mc.tagModelKey || '',
      thinkingLevel: mc.tagThinkingLevel || 'auto',
    });
    if (!res || res.skipped || res.passed) return { ok: true, skipped: Boolean(res?.skipped), qa: res };
    const issues = (res.issues || []).join('、') || res.summary || '外观偏差';
    return { ok: false, reason: `发布前视觉预检未通过：${issues}`, qa: res };
  }

  function assertCleanupRuntimeGuard({ state, metric, cleanDays, skipCleanDays, priorCount = 0 }) {
    const cType = runtimeContentType(metric);
    const profile = findRuntimeProfile(state, metric.baseProfileId);
    const note = cType === 'note' ? findRuntimeNote(state, metric.noteId || metric.douyinNoteId) : null;
    const video = cType === 'video' ? findRuntimeVideo(state, metric.videoId || metric.douyinVideoId) : null;
    getAdapter(cType).assertCleanup({
      profile,
      note,
      video,
      metric,
      cleanDays,
      skipCleanDays,
      mainCardCodes: runtimeMainCardCodes(state),
    });
    runtimeQuotaCheck(state, 'delist_product', priorCount);
  }

  async function runEgoScript(scriptFilename, config, onLog, onItem = null) {
    if (typeof egoExecutor === 'function') {
      return egoExecutor(scriptFilename, config, onLog, onItem);
    }

    const cli = findEgoBrowserCli();
    if (!cli) {
      return {
        ok: false,
        code: 'EGO_UNAVAILABLE',
        stage: 'ego_cli_detect',
        reason: '未找到本机 ego-browser CLI，请确认已安装 Ego (Lite) 并可正常运行',
        url: '',
        snapshot: '',
      };
    }

    const commonPath = path.join(SCRIPTS_DIR, '_common.mjs');
    const commonBody = fs.existsSync(commonPath) ? fs.readFileSync(commonPath, 'utf8') : '';
    // 脚本文件解析：内核 scripts/ 优先，其次 platforms/<id>/scripts/（抖音脚本 S3 起只在包内）。
    const scriptFile = findScriptFile(scriptFilename) || path.join(SCRIPTS_DIR, String(scriptFilename || ''));
    const scriptBody = fs.readFileSync(scriptFile, 'utf8');
    const resultFilePath = path.join(
      os.tmpdir(),
      `eap_res_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.json`,
    );
    const runtimeConfig = { ...config, resultFilePath };
    const injectedSource = `${commonBody}\nconst CONFIG = ${JSON.stringify(runtimeConfig)};\n${scriptBody}\n`;

    function cleanupResultFile() {
      try { if (fs.existsSync(resultFilePath)) fs.unlinkSync(resultFilePath); } catch {}
    }

    function readFallbackResultFile() {
      try {
        if (fs.existsSync(resultFilePath)) {
          const parsed = JSON.parse(fs.readFileSync(resultFilePath, 'utf8'));
          if (parsed && typeof parsed === 'object') return parsed;
        }
      } catch {}
      return null;
    }

    return new Promise((resolve) => {
      const child = spawn(cli, ['nodejs'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const ownerTaskId = config && config._taskId ? String(config._taskId) : '';
      if (ownerTaskId) activeChildren.set(ownerTaskId, child);
      let stdoutBuf = '';
      let stderrBuf = '';
      let rawNoiseBuf = '';
      let finalResult = null;
      const timeoutMs = Number(config?.scriptTimeoutMs || (String(scriptFilename || '').startsWith('xhs-product-publish') ? 180000 : (Number(config?.selectors?.waitTimeoutMs || 95000) + 25000)));
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        const fromFile = readFallbackResultFile();
        cleanupResultFile();
        if (fromFile) {
          resolve(fromFile);
          return;
        }
        resolve({
          ok: false,
          code: 'SELECTOR_MISMATCH',
          stage: 'ego_timeout',
          reason: `脚本执行超过 ${Math.round(timeoutMs / 1000)} 秒超时`,
          url: '',
          snapshot: '',
        });
      }, timeoutMs);

      function processLine(line) {
        const trimmed = line.trim();
        if (!trimmed) return;
        const logIdx = trimmed.indexOf('__EAP_LOG__');
        if (logIdx >= 0) {
          try {
            const payload = JSON.parse(trimmed.slice(logIdx + '__EAP_LOG__'.length));
            if (onLog) onLog(payload.step, payload.msg);
            return;
          } catch {}
        }
        const itemIdx = trimmed.indexOf('__EAP_ITEM__');
        if (itemIdx >= 0) {
          try {
            const payload = JSON.parse(trimmed.slice(itemIdx + '__EAP_ITEM__'.length));
            if (onItem) onItem(payload);
            return;
          } catch {}
        }
        const resIdx = trimmed.indexOf('__EAP_RESULT__');
        if (resIdx >= 0) {
          try {
            finalResult = JSON.parse(trimmed.slice(resIdx + '__EAP_RESULT__'.length));
            return;
          } catch {}
        }
        rawNoiseBuf = (rawNoiseBuf + '\n' + trimmed).slice(-1200);
      }

      // Note: ego-browser nodejs routes console.log() to stderr on macOS!
      // Parse BOTH stdout and stderr identically so structured logs & results are never dropped.
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        const parts = stdoutBuf.split('\n');
        stdoutBuf = parts.pop() || '';
        for (const line of parts) processLine(line);
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const parts = stderrBuf.split('\n');
        stderrBuf = parts.pop() || '';
        for (const line of parts) processLine(line);
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        cleanupResultFile();
        resolve({
          ok: false,
          code: 'EGO_UNAVAILABLE',
          stage: 'ego_spawn',
          reason: `启动 ego-browser 失败：${err.message}`,
          url: '',
          snapshot: '',
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (ownerTaskId && activeChildren.get(ownerTaskId) === child) activeChildren.delete(ownerTaskId);
        if (stdoutBuf) processLine(stdoutBuf);
        if (stderrBuf) processLine(stderrBuf);
        if (ownerTaskId && cancelledTasks.has(ownerTaskId)) {
          cleanupResultFile();
          resolve({ ok: false, code: 'TASK_CANCELLED', stage: 'cancelled', reason: '任务已手动取消' });
          return;
        }
        if (!finalResult) {
          finalResult = readFallbackResultFile();
        }
        cleanupResultFile();
        if (finalResult) {
          resolve(finalResult);
          return;
        }
        resolve({
          ok: false,
          code: 'SELECTOR_MISMATCH',
          stage: 'ego_exit',
          reason: `ego-browser 进程异常退出 (code=${code})：${rawNoiseBuf.trim().slice(0, 260) || '无结构化输出'}`,
          url: '',
          snapshot: '',
        });
      });

      child.stdin.write(injectedSource);
      child.stdin.end();
    });
  }

  async function generateViaImageApi({ apiCfg, baseImagePath, imagePrompt, outputPath }) {
    const imgBase64 = baseImagePath && fs.existsSync(baseImagePath)
      ? `data:image/jpeg;base64,${fs.readFileSync(baseImagePath).toString('base64')}`
      : undefined;

    const payload = {
      model: apiCfg.model,
      prompt: imagePrompt,
      size: '1024x1024',
      response_format: 'b64_json',
      ...(imgBase64 ? { image: imgBase64 } : {}),
    };

    const res = await fetch(apiCfg.apiUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiCfg.apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`图生图 API 返回 HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    const json = await res.json();
    const item = Array.isArray(json.data) ? json.data[0] : null;
    if (item && item.b64_json) {
      fs.writeFileSync(outputPath, Buffer.from(item.b64_json, 'base64'));
      return { ok: true, outputPath };
    }
    if (item && item.url) {
      const imgRes = await fetch(item.url);
      if (!imgRes.ok) throw new Error(`下载 API 成图失败: HTTP ${imgRes.status}`);
      fs.writeFileSync(outputPath, Buffer.from(await imgRes.arrayBuffer()));
      return { ok: true, outputPath };
    }
    throw new Error('图生图 API 响应未包含 b64_json 或 url');
  }

  async function runRegenerateSingleSlot(task) {
    const started = Date.now();
    const state = store.read();
    const selectors = selectorsStore.read();
    const refs = task.contextRefs || {};
    const profile = state.baseProfiles.find((p) => p.id === refs.profileId);
    if (!profile) throw new Error(`未找到待重生成的商品档案：${refs.profileId || '未知'}`);

    const sets = Array.isArray(profile.imageSets) && profile.imageSets.length > 0 ? profile.imageSets : [];
    const targetSet = sets.length > 0
      ? ((refs.imageSetId && sets.find((s) => s.id === refs.imageSetId))
        || sets.find((s) => s.id === profile.activeImageSetId)
        || sets[0])
      : null;
    const resolvedSetMedia = targetSet ? resolveImageSetMedia(sets, targetSet.id) : null;
    const mainList = (resolvedSetMedia && resolvedSetMedia.mainImages.length > 0)
      ? resolvedSetMedia.mainImages
      : (Array.isArray(profile.mainImages) && profile.mainImages.length > 0 ? profile.mainImages : ['001.jpg']);
    const slotIndex = Math.max(0, Math.min(Math.round(Number(refs.slotIndex) || 0), mainList.length - 1));

    // Trace back to 套图1 (clean original unedited photos) when regenerating 套图2+, avoiding compounding AI artifacts!
    const baseSet0 = sets.length > 0 ? sets[0] : null;
    const isDerivedSet = Boolean(targetSet && baseSet0 && targetSet.id !== baseSet0.id);
    const parent = (profile.cardType === '副卡' && profile.parentId)
      ? state.baseProfiles.find((p) => p.id === profile.parentId)
      : null;
    const cleanSourceImg = isDerivedSet
      ? (Array.isArray(baseSet0.mainImages) ? baseSet0.mainImages[slotIndex] : '')
      : (parent && Array.isArray(parent.mainImages) ? parent.mainImages[slotIndex] : '');
    const cleanSourcePath = cleanSourceImg ? store.resolveMediaFile(cleanSourceImg) : null;
    const padFilename = cleanSourcePath ? cleanSourceImg : mainList[slotIndex];
    const padFilePath = cleanSourcePath || store.resolveMediaFile(mainList[slotIndex]) || store.resolveMediaFile(mainList[0] || '001.jpg');
    const padSourceDesc = cleanSourcePath
      ? (isDerivedSet ? `套图1原图（${padFilename}）` : `主卡原图（${padFilename}）`)
      : `当前图（${padFilename}）`;

    const viralRef = refs.viralRefId
      ? state.viralRefs.find((v) => v.id === refs.viralRefId)
      : (state.viralRefs.find((v) => v.hasOrder) || state.viralRefs[0] || null);
    const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
    const imageEditMode = normalizeImageEditMode(refs.imageEditMode, 'copy_only');
    const { copyPack: selectedCopyPack } = resolveSelectedCopy(state, refs, 'card');

    appendLog(
      task.taskId,
      `准备原地重生成「${profile.shortTitle || profile.title}${targetSet ? ` · ${targetSet.name}` : ''}」第 ${slotIndex + 1} 张主图（${imageEditModeLabel(imageEditMode)}），垫图自动选用${padSourceDesc}`,
      0,
    );

    const plan = await planMainImageSet({
      dshCtx: getDshCtx(),
      profile,
      viralRef,
      negativeKeywords: negWords,
      userPrompt: resolveUserHintPrompt(task),
      imageEntries: [{ index: slotIndex, filename: padFilename, filePath: padFilePath }],
      preferredStyleTheme: (targetSet && targetSet.styleTheme) || profile.styleTheme || '',
      preferredBackgroundScene: (targetSet && targetSet.backgroundScene) || profile.backgroundScene || '',
      imageEditMode,
      selectedCopyPack,
    });
    const item = plan.items[0];
    const hasExplicitNewScene = /(换成|改用|改为|车内|副驾|咖啡厅|咖啡馆|书桌|办公桌|工位|卧室|床头|阳台|户外|海边|餐厅)/.test(String(task.prompt || ''));
    const productSceneRef = (isBgReplaceMode(imageEditMode) && !hasExplicitNewScene)
      ? resolveProductSceneRef(state, profile, refs)
      : null;
    const siblingBgRefPath = (!productSceneRef && isBgReplaceMode(imageEditMode) && !hasExplicitNewScene)
      ? findSiblingBgRefPath(mainList, slotIndex)
      : '';
    const activeBgRefPath = productSceneRef ? productSceneRef.filePath : siblingBgRefPath;
    const customFinalSlot = resolveCustomFinalPrompt(task);
    const effectiveItem = customFinalSlot
      ? { ...item, imagePrompt: customFinalSlot }
      : (activeBgRefPath
        ? {
          ...item,
          imagePrompt: buildBackgroundRefPrompt({
            carrier: 'card',
            aspectRatio: '1:1',
            isMagSafe: Boolean(item.imagePrompt && item.imagePrompt.includes('MagSafe 磁吸环')),
            hasHand: item.hasHand,
            imageEditMode,
            overlayCopy: item.overlayCopy,
            imageType: item.imageType,
            isPureSceneRef: Boolean(productSceneRef),
            negativeKeywords: negWords,
          }),
        }
        : item);
    appendLog(
      task.taskId,
      `单图策划完成（${plan.engine}）：第 ${slotIndex + 1} 张「${item.imageType}」${productSceneRef ? ` · 已参考产品使用场景图「${productSceneRef.scene}」` : (siblingBgRefPath ? ' · 已自动引用同组首图作背景参考' : (profile.styleTheme ? ' · 已沿用整套排版风格' : ''))}${item.overlayCopy ? ` · 文案「${item.overlayCopy}」` : ''}`,
      1,
    );

    store.ensureDirs();
    const outputFilename = `gen_${Date.now().toString(36)}_s${slotIndex + 1}.png`;
    const outputPath = path.join(store.uploadsDir, outputFilename);
    const apiCfg = selectorsStore.getEffectiveImageApi();
    let modeTag = '';
    let slotOk = false;

    if (apiCfg.enabled && !activeBgRefPath) {
      updateTaskState(task.taskId, { runnerMode: 'api' });
      try {
        await generateViaImageApi({ apiCfg, baseImagePath: padFilePath, imagePrompt: effectiveItem.imagePrompt, outputPath });
        modeTag = `API 直出 (${apiCfg.model})`;
        slotOk = true;
      } catch (err) {
        appendLog(task.taskId, `图生图 API 异常（${err.message}），自动回退即梦协议/脚本`, 2);
      }
    }

    if (!slotOk) {
      const res = await runSingleJimengImage({
        task,
        item: effectiveItem,
        baseImagePath: padFilePath,
        backgroundRefImagePath: activeBgRefPath,
        outputFilename,
        outputPath,
        selectors,
        started,
        draftForFallback: { ...plan, imagePrompt: item.imagePrompt, slotIndex, imageType: item.imageType },
      });
      if (!res.ok) return;
      modeTag = res.modeTag;
    }

    const replaced = service.replaceProfileMainImage({
      taskId: task.taskId,
      profileId: profile.id,
      imageSetId: targetSet ? targetSet.id : '',
      slotIndex,
      newImage: outputFilename,
    });
    jimengMetaCache = { data: null, fetchedAt: 0 };
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    appendLog(
      task.taskId,
      `重生成完成（${modeTag}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：已原地替换第 ${slotIndex + 1} 张主图并同步详情图（旧图 ${replaced.previousImage} 支持一键恢复）`,
      3,
    );
  }

  function isBgReplaceMode(mode) {
    const m = normalizeImageEditMode(mode, 'copy_only');
    return m === 'copy_and_bg' || m === 'bg_only';
  }

  function isCopyAddModeSimple(mode) {
    const m = normalizeImageEditMode(mode, 'copy_only');
    return m === 'copy_only' || m === 'copy_and_bg';
  }

  function findSiblingBgRefPath(imageList = [], slotIndex = 0) {
    if (!Array.isArray(imageList) || imageList.length < 2) return '';
    if (slotIndex !== 0 && typeof imageList[0] === 'string' && imageList[0].startsWith('gen_')) {
      const p0 = store.resolveMediaFile(imageList[0]);
      if (p0) return p0;
    }
    for (let i = 0; i < imageList.length; i += 1) {
      if (i === slotIndex) continue;
      const f = imageList[i];
      if (typeof f === 'string' && f.startsWith('gen_')) {
        const fp = store.resolveMediaFile(f);
        if (fp) return fp;
      }
    }
    return '';
  }

  function resolveSourceMainVideo(profile) {
    if (!profile) return { filename: '', filePath: '' };
    const baseSetVideo = (Array.isArray(profile.imageSets) && profile.imageSets[0]?.mainVideo) || '';
    const candidate = String(baseSetVideo || profile.mainVideo || '').trim();
    if (!candidate) return { filename: '', filePath: '' };
    const filePath = store.resolveVideoFile(candidate) || '';
    return { filename: filePath ? candidate : '', filePath };
  }

  function videoEditModeLabel(mode) {
    const m = normalizeImageEditMode(mode, 'copy_only');
    if (m === 'bg_only') return '只改背景';
    if (m === 'copy_and_bg') return '只加文案和背景';
    return '只加文案（字幕声音）';
  }

  function resolveCustomFinalPrompt(task) {
    const refs = task?.contextRefs || {};
    if (!refs.customFinalPrompt) return '';
    const raw = sanitizeBannedWords(String(task?.prompt || '').trim());
    return raw.length >= 12 ? raw : '';
  }

  function resolveUserHintPrompt(task) {
    const refs = task?.contextRefs || {};
    if (refs.customFinalPrompt) return '';
    return String(task?.prompt || '');
  }

  // 兜底解析视频封面主副文案，确保「只加文案」与「只加文案和背景」模式绝不会因 coverCopy 为空变成无字图
  function resolveVideoCoverCopy({ video = null, profile = null, selectedCopyAsset = null, selectedVariant = null, fallbackTitle = '' } = {}) {
    const variantLines = Array.isArray(selectedVariant?.shortVideo?.coverLines)
      ? selectedVariant.shortVideo.coverLines.map((l) => sanitizeBannedWords(String(l || '').trim()).slice(0, 16)).filter(Boolean).slice(0, 2)
      : [];
    if (variantLines.length > 0) {
      return {
        headline: variantLines[0],
        subline: variantLines[1] || '',
        lines: variantLines,
      };
    }
    const rawCover = sanitizeBannedWords(String(selectedCopyAsset?.cover_copy || video?.coverCopy || '').trim());
    if (rawCover) {
      return {
        headline: rawCover.slice(0, 24),
        subline: '',
        lines: null,
      };
    }
    const spList = resolveSellingPoints(profile);
    const rawTitle = sanitizeBannedWords(String(selectedCopyAsset?.title || video?.title || fallbackTitle || '').trim());
    if (rawTitle) {
      const segs = rawTitle.split(/[！!｜|，,？?\n]+/).map((s) => s.trim()).filter(Boolean);
      const h1 = (segs[0] || rawTitle).slice(0, 14);
      const h2 = (segs[1] || (spList[0] ? `${spList[0]}手感超顺` : '')).slice(0, 14);
      const lines = [h1, h2].filter(Boolean);
      return { headline: h1, subline: h2, lines };
    }
    const h1 = spList[0] ? `这${spList[0]}绝了！` : '上手手感真的绝！';
    const h2 = spList[1] ? `${spList[1]}超显气质` : '真机随手拍超顺手';
    return { headline: h1, subline: h2, lines: [h1, h2] };
  }

  function resolveHandModelRef(state, refs = {}) {
    const handId = String(refs.handImageId || '').trim();
    const hands = (Array.isArray(state.sceneLibrary) ? state.sceneLibrary : []).filter((it) => it && it.image && it.assetKind === 'hand');
    const hit = (handId ? hands.find((h) => h.id === handId) : null) || hands[0] || null;
    if (!hit) return null;
    const fp = store.resolveMediaFile(hit.image);
    if (!fp) return null;
    return { id: hit.id, name: hit.name || '手模参考', image: hit.image, filePath: fp };
  }

  // 识别待复刻案例单帧的拍摄视角（背面 / 正面装机 / 侧面边框），结果缓存到 mediaMeta 供后续 0-Token 复用
  async function detectCaseSlideViewSide({ state = null, caseImageName = '', caseImagePath = '', caseTitle = '', explicitViewSide = '', dshCtx = null } = {}) {
    if (['back', 'front_screen', 'side'].includes(String(explicitViewSide || '').trim())) {
      return String(explicitViewSide).trim();
    }
    const fn = String(caseImageName || '').trim();
    const mediaMeta = (state?.mediaMeta && typeof state.mediaMeta === 'object') ? state.mediaMeta : {};
    const inferFromText = (text) => {
      const s = String(text || '').trim();
      if (!s) return '';
      if (/正面屏幕|亮屏|锁屏|装机正面|正面展示|前屏|正面图|屏幕图|钢化膜正面/i.test(s)) return 'front_screen';
      if (/侧面|边框特写|按键特写|侧边/i.test(s)) return 'side';
      if (/背面|镜头|背板|后壳|对镜|摄像头|孔位/i.test(s)) return 'back';
      return '';
    };
    if (fn) {
      for (const [mk, mv] of Object.entries(mediaMeta)) {
        if (!mk || !mv || typeof mv !== 'object') continue;
        if (mk === fn || mk.endsWith(`/${fn}`) || mk.endsWith(`_${fn}`)) {
          if (['back', 'front_screen', 'side'].includes(mv.viewSide)) return mv.viewSide;
          const byTag = inferFromText(Array.isArray(mv.tags) ? mv.tags.join(' ') : '');
          if (byTag) return byTag;
        }
      }
    }
    if (dshCtx && caseImagePath && fs.existsSync(caseImagePath)) {
      const cls = await classifyProductRefViewWithLlm({ dshCtx, imagePath: caseImagePath });
      if (cls && cls.ok && cls.viewSide) {
        if (fn) {
          try {
            store.mutate((s) => {
              const mm = { ...(s.mediaMeta || {}) };
              const key = `uploads/${fn}`;
              mm[key] = { ...(mm[key] || {}), viewSide: cls.viewSide };
              s.mediaMeta = mm;
            });
          } catch { /* ignore cache write error */ }
        }
        return cls.viewSide;
      }
    }
    return inferFromText(caseTitle) || 'back';
  }

  // 换产品造 Live / 复刻前：按案例视角精准匹配产品参考图
  // - 背面案例：选背面 + 细节特写 + 侧面（过滤正面亮屏图，背面置顶为 {{IMG1}}）
  // - 正面装机案例：选正面 + 侧面（过滤背面镜头图，正面置顶为 {{IMG1}}）
  // - 侧面案例：保留全部视角，侧面置顶为 {{IMG1}}、背面次之
  async function selectMatchedProductRefImages({ taskId = '', state = null, profile = null, candidateFilenames = [], targetViewSide = 'back', dshCtx = null } = {}) {
    const viewSide = ['back', 'front_screen', 'side'].includes(String(targetViewSide || '').trim())
      ? String(targetViewSide).trim()
      : 'back';
    const rawList = Array.from(new Set((Array.isArray(candidateFilenames) ? candidateFilenames : []).map((x) => String(x || '').trim()).filter(Boolean)));
    const items = [];
    for (let idx = 0; idx < rawList.length; idx += 1) {
      const fn = rawList[idx];
      const fp = store.resolveMediaFile(fn) || '';
      if (!fp) continue;
      items.push({ fn, path: fp, idx, viewSide: '' });
    }
    if (items.length === 0) return { paths: [], filenames: [], filteredCount: 0, viewSide };

    const imgMeta = (profile?.imageMeta && typeof profile.imageMeta === 'object') ? profile.imageMeta : {};
    const mediaMeta = (state?.mediaMeta && typeof state.mediaMeta === 'object') ? state.mediaMeta : {};
    const inferFromText = (text) => {
      const s = String(text || '').trim();
      if (!s) return '';
      if (/裸壳|空壳|单壳|裸机壳|bare_case|bare/i.test(s)) return 'bare_case';
      if (/正面屏幕|亮屏|锁屏|手机屏幕|屏幕界面|正面展示|前屏|正面图|屏幕图|上机正面/i.test(s)) return 'front_screen';
      if (/底部孔位|底部|充电口|扬声器/i.test(s)) return 'bottom';
      if (/背面|上机背面|镜头|背板|后壳|摄像头|孔位|细节特写/i.test(s)) return 'back';
      if (/侧面|音量键|相机键|电源键|边框|按键|侧边/i.test(s)) return 'side';
      return '';
    };

    const discovered = {};
    for (const it of items) {
      const m = imgMeta[it.fn] || null;
      const mediaTags = [];
      for (const [mk, mv] of Object.entries(mediaMeta)) {
        if (mk && (mk === it.fn || mk.endsWith(`/${it.fn}`) || mk.endsWith(`_${it.fn}`)) && Array.isArray(mv?.tags)) {
          mediaTags.push(...mv.tags);
        }
      }
      const hintText = [m?.role || '', ...(Array.isArray(m?.tags) ? m.tags : []), m?.visualDesc || '', m?.visualHook || '', ...mediaTags].join(' ');
      const inferred = inferFromText(hintText);
      // 显式标注为「裸壳图」时，强制归类为 bare_case，覆盖历史误存的 viewSide='back'
      if (inferred === 'bare_case') {
        it.viewSide = 'bare_case';
        continue;
      }
      if (m && ['back', 'front_screen', 'side', 'bare_case', 'bottom'].includes(m.viewSide)) {
        it.viewSide = m.viewSide;
        continue;
      }
      if (inferred) {
        it.viewSide = inferred;
        continue;
      }
      if (dshCtx) {
        const cls = await classifyProductRefViewWithLlm({ dshCtx, imagePath: it.path });
        if (cls && cls.ok && cls.viewSide) {
          it.viewSide = cls.viewSide;
          discovered[it.fn] = cls.viewSide;
        }
      }
    }

    // 将首次视觉识别结果写回 profile.imageMeta，后续全部 0-Token 复用
    if (Object.keys(discovered).length > 0 && profile?.id) {
      try {
        store.mutate((s) => {
          const p = (s.baseProfiles || []).find((x) => x && x.id === profile.id);
          if (!p) return;
          const nextMeta = { ...(p.imageMeta || {}) };
          for (const [fn, vs] of Object.entries(discovered)) {
            nextMeta[fn] = { ...(nextMeta[fn] || {}), viewSide: vs };
          }
          p.imageMeta = nextMeta;
        });
      } catch { /* ignore cache write error */ }
    }

    // 生成装机实况图时，严禁混入「裸壳图（空壳无真机）」，避免视频模型把空壳与装机图混叠导致“一眼假”或镂空穿帮
    const nonBareItems = items.filter((it) => it.viewSide !== 'bare_case');
    const bareFilteredCount = items.length - nonBareItems.length;
    const basePool = nonBareItems.length > 0 ? nonBareItems : items;

    const filtered = viewSide === 'front_screen'
      ? basePool.filter((it) => it.viewSide !== 'back' && it.viewSide !== 'bottom')
      : (viewSide === 'back' ? basePool.filter((it) => it.viewSide !== 'front_screen' && it.viewSide !== 'bottom') : basePool);
    const filteredCount = items.length - filtered.length;
    const pool = filtered.length > 0 ? filtered : basePool;
    const rank = (vs) => {
      if (viewSide === 'front_screen') return vs === 'front_screen' ? 0 : (vs === '' ? 1 : (vs === 'side' ? 2 : 3));
      if (viewSide === 'side') return vs === 'side' ? 0 : (vs === 'back' ? 1 : (vs === '' ? 2 : 3));
      return vs === 'back' ? 0 : (vs === '' ? 1 : (vs === 'side' ? 2 : 3));
    };
    // 精选最多 3 张最匹配的装机视角图（如 上机背面 + 左右侧面），避免过多冲突角度干扰 Seedance 一致性
    const ordered = [...pool].sort((a, b) => (rank(a.viewSide) - rank(b.viewSide)) || (a.idx - b.idx)).slice(0, 3);
    const reordered = ordered.length > 0 && ordered[0].fn !== items[0].fn;
    if (taskId && (filteredCount > 0 || reordered)) {
      const viewLabel = viewSide === 'front_screen' ? '正面装机' : (viewSide === 'side' ? '侧面边框' : '背面装机');
      const dropParts = [];
      if (bareFilteredCount > 0) dropParts.push(`${bareFilteredCount} 张裸壳空壳图`);
      const angleDropped = Math.max(0, filteredCount - bareFilteredCount);
      if (angleDropped > 0) dropParts.push(`${angleDropped} 张非目标视角图`);
      const primaryLabel = viewSide === 'front_screen' ? '正面装机图' : (viewSide === 'side' ? '侧面装机图' : '背面装机图');
      const parts = [];
      if (dropParts.length > 0) parts.push(`已过滤 ${dropParts.join(' + ')}`);
      if (ordered[0]?.viewSide === viewSide) parts.push(`${primaryLabel}已置顶为主参考 {{IMG1}}`);
      appendLog(taskId, `产品参考图按案例视角（${viewLabel}）匹配：${parts.join('，')}（精选 ${ordered.length} 张装机图）`, 0);
    }
    return {
      paths: ordered.map((x) => x.path),
      filenames: ordered.map((x) => x.fn),
      filteredCount,
      viewSide,
    };
  }

  // 解析关联产品（若用户显式选择 sceneId / sceneImageId 则支持精准锁定或跨商品复用）的使用场景图作为背景参考
  function resolveProductSceneRef(state, profile, refs = {}) {
    if (!profile) return null;
    // 显式选择的背景图 sceneImageId 必须严格高于文案场景 sceneId（避免点「策划」后选实拍场景图被旧 sceneId 覆盖）
    const explicitImgId = String(refs.sceneImageId || '').trim();
    const fallbackSceneId = String(refs.sceneId || '').trim();
    if (explicitImgId === '__none__' || (!explicitImgId && fallbackSceneId === '__none__')) return null;

    const lib = (Array.isArray(state.sceneLibrary) ? state.sceneLibrary : []).filter((it) => it && it.assetKind !== 'pain' && it.assetKind !== 'hand');
    const resolveLibItem = (libItem) => {
      if (!libItem || !libItem.image || libItem.assetKind === 'pain' || libItem.assetKind === 'hand') return null;
      const fp = store.resolveMediaFile(libItem.image);
      if (!fp) return null;
      return {
        id: libItem.id,
        scene: libItem.name || libItem.spaceType || '实拍场景',
        image: libItem.image,
        sceneLibraryId: libItem.id,
        sceneSource: libItem.source || 'real_shot',
        filePath: fp,
      };
    };

    let pool = Array.isArray(profile.sceneImages) ? profile.sceneImages : [];
    if (pool.length === 0 && profile.parentId) {
      const parent = (state.baseProfiles || []).find((p) => p.id === profile.parentId);
      if (parent && Array.isArray(parent.sceneImages)) pool = parent.sceneImages;
    }

    const tryResolveById = (wantedId) => {
      if (!wantedId || wantedId === '__none__') return null;
      // 1) Direct hit in full-shop shared scene library (e.g. scl_*)
      const directLib = lib.find((it) => it && it.id === wantedId && it.image);
      if (directLib) {
        const resolved = resolveLibItem(directLib);
        if (resolved) return resolved;
      }
      const hitOwn = pool.find((sc) => sc && sc.id === wantedId);
      if (hitOwn) {
        if (hitOwn.image) {
          const fp = store.resolveMediaFile(hitOwn.image);
          if (fp) return { ...hitOwn, filePath: fp };
        }
        // 支持解耦复用：若当前「卖点×场景」卡引用了全店实拍场景库或跨品共享背景图
        const refId = hitOwn.sceneLibraryId || hitOwn.bgSceneRefId;
        if (refId) {
          const libHit = lib.find((it) => it && it.id === refId && it.image);
          if (libHit) {
            const fp = store.resolveMediaFile(libHit.image);
            if (fp) return { ...hitOwn, image: libHit.image, sceneLibraryId: libHit.id, sceneSource: libHit.source, filePath: fp, sharedFromSceneId: libHit.id };
          }
          const refSc = pool.find((sc) => sc && sc.id === refId && sc.image)
            || (state.baseProfiles || []).flatMap((p) => p.sceneImages || []).find((sc) => sc && sc.id === refId && sc.image);
          if (refSc) {
            const fp = store.resolveMediaFile(refSc.image);
            if (fp) return { ...hitOwn, image: refSc.image, filePath: fp, sharedFromSceneId: refSc.id };
          }
        }
      }
      // 允许用户显式跨商品复用产品库中其他商品已生成/上传的场景图
      for (const p of (state.baseProfiles || [])) {
        const hitAny = (p.sceneImages || []).find((sc) => sc && sc.id === wantedId);
        if (hitAny && hitAny.image) {
          const fp = store.resolveMediaFile(hitAny.image);
          if (fp) return { ...hitAny, filePath: fp };
        }
      }
      return null;
    };

    if (explicitImgId) {
      const hitExplicit = tryResolveById(explicitImgId);
      if (hitExplicit) return hitExplicit;
    }
    if (fallbackSceneId && fallbackSceneId !== explicitImgId) {
      const hitFallback = tryResolveById(fallbackSceneId);
      if (hitFallback) return hitFallback;
    }
    for (const sc of pool) {
      if (sc && sc.image) {
        const fp = store.resolveMediaFile(sc.image);
        if (fp) return { ...sc, filePath: fp };
      }
    }
    // 若当前商品尚无专属场景图，自动按人群卖点从全店实拍场景库匹配最佳场景（优先实拍 + 赛马出单场景）
    if (lib.length > 0) {
      const matched = matchRealScenesForProduct({
        sceneLibrary: lib,
        profile,
        audienceProfile: profile.audienceProfile || null,
        count: 3,
      });
      for (const item of matched) {
        const resolved = resolveLibItem(item);
        if (resolved) return resolved;
      }
    }
    return null;
  }

  // 解析本次生图所选底图套图（支持 Step 3 用户显式勾选的 selectedBaseImages，或已换好背景的无字套图）
  function resolveSourceMainImages(profile, refs = {}) {
    if (!profile) return ['001.jpg'];
    // 用户显式勾选的底图或显式指定套图：严格按原顺序使用，绝不轮换（尊重显式选择）
    if (Array.isArray(refs.selectedBaseImages) && refs.selectedBaseImages.length > 0) {
      const explicitList = refs.selectedBaseImages
        .map((f) => String(f || '').trim())
        .filter((f) => f && store.resolveMediaFile(f));
      if (explicitList.length > 0) return explicitList;
    }
    const wantedSetId = String(refs.sourceImageSetId || '').trim();
    if (wantedSetId && Array.isArray(profile.imageSets) && profile.imageSets.length > 0) {
      const hit = profile.imageSets.find((s) => s && s.id === wantedSetId);
      if (hit) {
        const resolved = resolveImageSetMedia(profile.imageSets, hit.id);
        if (Array.isArray(resolved.mainImages) && resolved.mainImages.length > 0) {
          return resolved.mainImages;
        }
      }
    }
    const base = (Array.isArray(profile.imageSets) && profile.imageSets[0]?.mainImages?.length > 0)
      ? profile.imageSets[0].mainImages
      : (Array.isArray(profile.mainImages) && profile.mainImages.length > 0 ? profile.mainImages : ['001.jpg']);
    const mainList = base.map((f) => String(f || '').trim()).filter(Boolean);
    // 多图轮换只作用于图文（每篇图文轮换起始封面），商品卡/视频封面的主题选图保持原顺序
    const isNote = String(refs.contentType || '') === 'note';
    if (!isNote || mainList.length <= 1 || String(refs.rotateImages || '') === 'off') return mainList.length > 0 ? mainList : ['001.jpg'];
    // 多图轮换：同一商品重复生成时按「该商品已生成图文数」轮换起始图，避免每篇图文都用同一张封面。
    const noteCount = (store.read().graphicNotes || []).filter((n) => n && n.baseProfileId === profile.id).length;
    const off = ((noteCount + Number(refs.imageRotateOffset || 0)) % mainList.length + mainList.length) % mainList.length;
    return off === 0 ? mainList : mainList.slice(off).concat(mainList.slice(0, off));
  }

  // 解析极简内容循环上下文：赢家追变体（单变量轴）、卖点×场景 comboKey、合规红线清单
  function resolveLoopContext(state, profile, refs = {}, selectedScene = null) {
    const parentWinnerRaceId = String(refs.parentWinnerRaceId || '').trim();
    const srcRace = parentWinnerRaceId
      ? (state.raceMetrics || []).find((r) => r.id === parentWinnerRaceId) || null
      : null;
    const srcMeta = srcRace ? resolveRaceComboMeta(srcRace, profile) : null;
    const variantAxis = normalizeVariantAxis(refs.variantAxis || '');
    const topic = String(
      refs.topic
      || srcMeta?.topic
      || selectedScene?.topic
      || selectedScene?.scene
      || srcMeta?.sceneName
      || '',
    ).trim().slice(0, 48);
    const sellingPoint = String(
      refs.sellingPoint
      || srcMeta?.sellingPoint
      || selectedScene?.sellingPoint
      || (Array.isArray(profile?.sellingPoints) && profile.sellingPoints[0])
      || '',
    ).trim().slice(0, 32);
    const sceneId = String(selectedScene?.id || refs.sceneId || srcMeta?.sceneId || '').trim();
    const sceneName = String(selectedScene?.scene || srcMeta?.sceneName || profile?.backgroundScene || '').trim();
    const comboKey = String(refs.comboKey || srcMeta?.comboKey || '').trim()
      || buildComboKey({
        baseProfileId: profile?.id || '',
        topic,
        sellingPoint,
        sceneId: sceneId || topic || sceneName,
        sceneName,
      });
    const parentWinner = srcRace
      ? {
        id: srcRace.id,
        title: srcRace.title,
        topic: srcMeta.topic,
        sellingPoint: srcMeta.sellingPoint,
        sceneId: srcMeta.sceneId,
        sceneName: srcMeta.sceneName,
        comboKey: srcMeta.comboKey,
        expressionSummary: srcMeta.expressionSummary,
        variantTotal: (state.raceMetrics || []).filter((r) => r.parentWinnerRaceId === srcRace.id || (r.comboKey && r.comboKey === srcMeta.comboKey && r.parentWinnerRaceId)).length,
      }
      : null;
    return {
      parentWinnerRaceId,
      parentWinner,
      variantAxis,
      variantAxisText: variantAxisLabel(variantAxis),
      topic,
      sellingPoint,
      comboKey,
      complianceRedlines: Array.isArray(state.complianceRedlines) ? state.complianceRedlines : [],
    };
  }

  // 解析选中的「场景与文案」一体单元及 A/B 变体（单轨锁死：1 个场景同时锁死背景参考图与 FABE/图文/视频文案）
  function resolveSelectedSceneCampaign(state, profile, refs = {}) {
    if (!profile) return { scene: null, variant: null };
    const wantedSceneId = String(refs.sceneId || refs.sceneImageId || '').trim();
    const wantedVarId = String(refs.variantId || '').trim();
    if (!wantedSceneId || wantedSceneId === '__none__') return { scene: null, variant: null };
    const pool = Array.isArray(profile.sceneImages) ? profile.sceneImages : [];
    let scene = pool.find((sc) => sc && sc.id === wantedSceneId) || null;
    if (!scene) {
      for (const p of (state.baseProfiles || [])) {
        const hit = (p.sceneImages || []).find((sc) => sc && sc.id === wantedSceneId);
        if (hit) { scene = hit; break; }
      }
    }
    if (!scene) return { scene: null, variant: null };
    const vars = Array.isArray(scene.variants) ? scene.variants : [];
    const variant = (wantedVarId && vars.find((v) => v.id === wantedVarId))
      || (scene.activeVariantId && vars.find((v) => v.id === scene.activeVariantId))
      || vars[0]
      || null;
    return { scene, variant };
  }

  async function runGenerateProductScenes(task) {
    const started = Date.now();
    const state = store.read();
    const selectors = selectorsStore.read();
    const refs = task.contextRefs || {};
    const profile = (state.baseProfiles || []).find((p) => p.id === refs.profileId)
      || (state.baseProfiles || []).find((p) => p.cardType === '主卡')
      || (state.baseProfiles || [])[0];
    if (!profile) throw new Error('产品库暂无可用商品档案');

    const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
    const sceneCount = Math.max(1, Math.min(6, Math.round(Number(refs.sceneCount) || 3)));
    appendLog(
      task.taskId,
      `准备按目标人群使用场景生成 ${refs.singleScene ? 1 : sceneCount} 张第一人称手机实拍场景图：商品「${profile.shortTitle || profile.title}」`,
      0,
    );

    let plan = null;
    const existingScenes = Array.isArray(profile.sceneImages) ? profile.sceneImages : [];
    const audTags = normalizeAudienceTags(profile.audienceProfile?.audienceTags, []);
    const rawUserHint = resolveUserHintPrompt(task).trim();
    const hasCustomVisualHint = Boolean(
      rawUserHint
      && !/^(?:generate_image|generate_scenes)$/i.test(rawUserHint)
      && !/按目标人群|为商品.*补齐|重生成.*使用场景图|第一人称手机实拍空场景图/.test(rawUserHint),
    );
    const buildDistinctSceneItem = (sc, idx, usedVisuals = new Set(), usedKeys = []) => {
      const customVis = hasCustomVisualHint ? rawUserHint : '';
      const candidateVis = customVis || (sc.visualSetting && !isLegacyCheapScenePrompt(sc.visualSetting) && !usedVisuals.has(sc.visualSetting) ? sc.visualSetting : '');
      const resolvedVis = resolveDistinctSceneVisual({
        scene: sc.scene,
        visualSetting: candidateVis,
        slotIndex: idx,
        excludeKeys: usedKeys,
      });
      usedKeys.push(resolvedVis.presetKey);
      const effectiveVisual = customVis || resolvedVis.visualSetting;
      const prompt = (!hasCustomVisualHint && sc.prompt && !isLegacyCheapScenePrompt(sc.prompt) && !usedVisuals.has(sc.prompt))
        ? sc.prompt
        : buildSceneImagePrompt({
          productName: profile.shortTitle || profile.title || '',
          scene: sc.scene,
          visualSetting: effectiveVisual,
          coreAudience: profile.audienceProfile?.coreAudience || '',
          audienceTags: audTags,
          slotIndex: idx,
          negativeKeywords: negWords,
        });
      usedVisuals.add(prompt);
      if (effectiveVisual) usedVisuals.add(effectiveVisual);
      return {
        id: sc.id,
        scene: sc.scene,
        visualSetting: effectiveVisual,
        prompt,
        aspectRatio: sc.aspectRatio || '3:4',
      };
    };

    if (refs.fillMissing) {
      const missing = existingScenes.filter((sc) => sc && sc.scene && !sc.image);
      if (missing.length > 0) {
        const usedVisuals = new Set();
        const usedKeys = [];
        // 先记录已有场景图占用的空间类型，避免补齐的新图撞已存在场景
        existingScenes.forEach((sc, idx) => {
          if (sc && sc.image) {
            const r = resolveDistinctSceneVisual({ scene: sc.scene, visualSetting: sc.visualSetting, slotIndex: idx, excludeKeys: [] });
            if (!usedKeys.includes(r.presetKey)) usedKeys.push(r.presetKey);
          }
        });
        plan = {
          audienceProfile: profile.audienceProfile || null,
          items: missing.map((sc) => {
            const origIdx = Math.max(0, existingScenes.findIndex((x) => x && x.id === sc.id));
            return buildDistinctSceneItem(sc, origIdx, usedVisuals, usedKeys);
          }),
        };
      }
    }
    if (!plan && refs.sceneId) {
      const hitIdx = existingScenes.findIndex((sc) => sc && sc.id === refs.sceneId);
      const hitSc = hitIdx >= 0 ? existingScenes[hitIdx] : null;
      if (hitSc) {
        const usedVisuals = new Set(
          existingScenes
            .filter((x) => x && x.id !== hitSc.id)
            .flatMap((x) => [x.prompt, x.visualSetting])
            .filter(Boolean),
        );
        const usedKeys = existingScenes
          .filter((x) => x && x.id !== hitSc.id)
          .map((x, i) => resolveDistinctSceneVisual({ scene: x.scene, visualSetting: x.visualSetting, slotIndex: i, excludeKeys: [] }).presetKey);
        const sceneLabel = String(refs.singleScene || hitSc.scene || '').trim() || hitSc.scene;
        const freshItem = buildDistinctSceneItem(
          { ...hitSc, scene: sceneLabel, prompt: '' },
          hitIdx,
          usedVisuals,
          usedKeys,
        );
        plan = {
          audienceProfile: profile.audienceProfile || null,
          items: [freshItem],
        };
      }
    }
    if (!plan) {
      plan = await planProductSceneImages({
        dshCtx: getDshCtx(),
        profile,
        copyPacks: state.copyPacks || [],
        userPrompt: task.prompt,
        count: sceneCount,
        singleScene: refs.singleScene || '',
        sceneId: refs.sceneId || '',
        negativeKeywords: negWords,
      });
    }
    if (plan && Array.isArray(plan.items) && plan.items.length === 1) {
      const customScenePrompt = resolveCustomFinalPrompt(task);
      if (customScenePrompt) {
        plan.items[0] = { ...plan.items[0], prompt: customScenePrompt };
      }
    }
    if (plan.audienceProfile && !profile.audienceProfile) {
      service.updateProfileAudience(profile.id, plan.audienceProfile);
    }
    appendLog(
      task.taskId,
      `场景策划完成（目标人群：${plan.audienceProfile?.coreAudience || '目标消费群体'}）：${plan.items.map((x, idx) => `${idx + 1}.${x.scene}`).join(' / ')}`,
      1,
    );

    store.ensureDirs();
    const checkpoints = { ...(task.checkpoints || {}) };
    const generatedScenes = [];
    const failedScenes = [];
    let lastSelectorFail = null;
    let lastModeTag = '';

    for (let i = 0; i < plan.items.length; i += 1) {
      const it = plan.items[i];
      const cpKey = `scene_${i}`;
      const existingOut = checkpoints[cpKey];
      if (existingOut && typeof existingOut === 'string' && existingOut.startsWith('gen_') && store.resolveMediaFile(existingOut)) {
        generatedScenes.push({
          id: it.id || undefined,
          scene: it.scene,
          visualSetting: it.visualSetting || '',
          image: existingOut,
          prompt: it.prompt,
          aspectRatio: it.aspectRatio || '3:4',
        });
        appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 断点复用已生成场景图「${it.scene}」(${existingOut})`, 2);
        continue;
      }

      const outputFilename = `gen_scene_${Date.now().toString(36)}_${i + 1}.png`;
      const outputPath = path.join(store.uploadsDir, outputFilename);
      appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 正在生成第一人称实拍场景图「${it.scene}」…`, 2);
      const res = await runSingleJimengImage({
        task,
        item: { imagePrompt: it.prompt, imageType: `场景图:${it.scene}` },
        baseImagePath: '',
        backgroundRefImagePath: '',
        outputFilename,
        outputPath,
        selectors,
        started,
        aspectRatio: it.aspectRatio || '3:4',
        allowPartialFailure: plan.items.length > 1,
        draftForFallback: { title: it.scene, imagePrompt: it.prompt, slotIndex: i, contentType: 'scene', profileId: profile.id },
      });
      if (!res.ok) {
        if (res.halt) return;
        const failReason = res.reason || '场景图生成失败';
        failedScenes.push({ index: i, scene: it.scene, code: res.code || 'CONTENT_REJECTED', reason: failReason });
        if (res.code !== 'CONTENT_REJECTED') {
          lastSelectorFail = { res, item: it, outputFilename, slotIndex: i };
        }
        appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 场景图「${it.scene}」生成失败：${failReason}`, 2);
        continue;
      }
      lastModeTag = res.modeTag;
      checkpoints[cpKey] = outputFilename;
      updateTaskState(task.taskId, { checkpoints });
      generatedScenes.push({
        id: it.id || undefined,
        scene: it.scene,
        visualSetting: it.visualSetting || '',
        image: outputFilename,
        prompt: it.prompt,
        aspectRatio: it.aspectRatio || '3:4',
      });
      appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 已完成场景图「${it.scene}」（${lastModeTag}）`, 2);
    }
    jimengMetaCache = { data: null, fetchedAt: 0 };

    if (generatedScenes.length === 0) {
      const failLines = failedScenes.map((f) => ({
        label: `场景「${f.scene}」`,
        status: `生成失败：${f.reason}`,
        ok: false,
      }));
      const allSelectorErr = failedScenes.length > 0 && failedScenes.every((f) => f.code !== 'CONTENT_REJECTED') && lastSelectorFail;
      if (allSelectorErr) {
        updateTaskState(task.taskId, {
          status: 'needs_fallback',
          runnerMode: 'agent_fallback',
          error: lastSelectorFail.res.reason,
          resultLines: failLines,
          fallbackContext: {
            site: 'jimeng',
            code: lastSelectorFail.res.code,
            stage: lastSelectorFail.res.stage,
            reason: lastSelectorFail.res.reason,
            url: lastSelectorFail.res.url || '',
            snapshot: lastSelectorFail.res.snapshot || '',
            draft: { title: lastSelectorFail.item.scene, imagePrompt: lastSelectorFail.item.prompt, slotIndex: lastSelectorFail.slotIndex, contentType: 'scene', profileId: profile.id },
            baseImagePath: '',
            outputFilename: lastSelectorFail.outputFilename,
          },
          elapsedMs: Date.now() - started,
        });
      } else {
        updateTaskState(task.taskId, {
          status: 'failed',
          runnerMode: 'script',
          error: `全部 ${plan.items.length} 张使用场景图均生成失败：${failedScenes.map((f) => `${f.scene}(${f.reason})`).join('；')}`,
          resultLines: failLines,
          elapsedMs: Date.now() - started,
        });
      }
      return;
    }

    if (failedScenes.length > 0) {
      updateTaskState(task.taskId, {
        resultLines: failedScenes.map((f) => ({
          label: `场景「${f.scene}」`,
          status: `生成失败：${f.reason}`,
          ok: false,
        })),
      });
    }

    const saved = service.saveGeneratedSceneImages({
      taskId: task.taskId,
      profileId: profile.id,
      sceneImages: generatedScenes,
    });
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    appendLog(
      task.taskId,
      `使用场景图生成完成（${lastModeTag || '即梦'}，成功 ${generatedScenes.length}/${plan.items.length} 张，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s），已存入产品详情「使用场景」Tab`,
      3,
    );
    return saved;
  }

  function imageEditModeLabel(mode) {
    const m = normalizeImageEditMode(mode, 'copy_only');
    if (m === 'bg_only') return '只改背景';
    if (m === 'copy_and_bg') return '只加文案和背景';
    return '只加文案';
  }

  function resolveSelectedCopy() {
    return { copyPack: null, copyAsset: null };
  }

  async function ensureProfileAudience(taskId, profile, negWords) {
    const audience = await deriveAudienceFromSellingPoints({
      dshCtx: getDshCtx(),
      profile,
      negativeKeywords: negWords,
    });
    if (profile && audience && !audience.fromCache && typeof service.updateProfileAudience === 'function') {
      service.updateProfileAudience(profile.id, audience);
    }
    if (audience && audience.coreAudience) {
      appendLog(
        taskId,
        `卖点→人群锚点（${audience.fromCache ? '缓存复用' : audience.engine}）：「${audience.coreAudience}」 · 场景「${(audience.usageScenes || [])[0] || ''}」 · 话题 ${(audience.interestTopics || []).slice(0, 3).map((t) => `#${t}`).join(' ')}`,
        0,
      );
    }
    return audience;
  }

  async function runRegenerateNoteSlot(task) {
    const started = Date.now();
    const state = store.read();
    const selectors = selectorsStore.read();
    const refs = task.contextRefs || {};
    const note = (state.graphicNotes || []).find((n) => n.id === refs.noteId);
    if (!note) throw new Error(`未找到待重生成的带货图文：${refs.noteId || '未知'}`);
    const profile = state.baseProfiles.find((p) => p.id === (refs.profileId || note.baseProfileId))
      || state.baseProfiles.find((p) => p.id === note.baseProfileId)
      || state.baseProfiles[0];

    const imgList = Array.isArray(note.images) && note.images.length > 0 ? note.images : ['001.jpg'];
    const slotIndex = Math.max(0, Math.min(Math.round(Number(refs.slotIndex) || 0), imgList.length - 1));
    const prevCfg = (note.lastGenConfig && typeof note.lastGenConfig === 'object') ? note.lastGenConfig : {};
    const slotLive = Array.isArray(note.liveMedia) ? (note.liveMedia[slotIndex] || null) : null;
    const effectiveSceneImageId = String(refs.sceneImageId || prevCfg.sceneImageId || note.sceneLibraryId || '').trim();
    const effectiveHandImageId = String(refs.handImageId || prevCfg.handImageId || '').trim();
    const isLiveSlotRegen = Boolean(
      refs.replicateOutputMode === 'live'
      || (refs.replicateOutputMode !== 'image' && (slotLive?.isLive || slotLive?.video || note.hasLivePhoto)),
    );

    if (isLiveSlotRegen) {
      store.ensureDirs();
      const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
      const validEditModes = new Set(['product_only', 'bg_only', 'hand_only', 'add_text']);
      const liveEditMode = validEditModes.has(refs.liveReplicateEditMode)
        ? refs.liveReplicateEditMode
        : (validEditModes.has(prevCfg.liveReplicateEditMode)
          ? prevCfg.liveReplicateEditMode
          : (effectiveSceneImageId ? 'bg_only' : 'product_only'));
      const liveModelSel = String(refs.jimengVideoModel || prevCfg.jimengVideoModel || selectors.jimeng?.defaultLiveVideoModel || 'dreamina_seedance_40_vision').trim();
      const liveResSel = String(refs.jimengVideoResolution || prevCfg.jimengVideoResolution || '720p').trim();
      const liveUnlimitedSel = refs.enableUnlimited !== undefined
        ? Boolean(refs.enableUnlimited)
        : (prevCfg.enableUnlimited !== undefined ? Boolean(prevCfg.enableUnlimited) : /_vision$/i.test(liveModelSel));
      const inheritedBaseImgs = (Array.isArray(refs.selectedBaseImages) && refs.selectedBaseImages.length > 0)
        ? refs.selectedBaseImages
        : ((Array.isArray(prevCfg.selectedBaseImages) && prevCfg.selectedBaseImages.length > 0)
          ? prevCfg.selectedBaseImages
          : (Array.isArray(profile?.mainImages) ? profile.mainImages : []));
      const repSlideFromRefs = Array.isArray(refs.replicateSlides) ? (refs.replicateSlides[slotIndex] || null) : null;
      const srcImgName = String(repSlideFromRefs?.image || slotLive?.image || imgList[slotIndex] || '').trim();
      const srcVidName = String(repSlideFromRefs?.video || slotLive?.video || '').trim();
      const srcImgPath = srcImgName ? (store.resolveMediaFile(srcImgName) || '') : '';
      const srcVidPath = srcVidName ? (store.resolveVideoFile(srcVidName) || '') : '';
      const slotCaseViewSide = liveEditMode === 'product_only'
        ? await detectCaseSlideViewSide({
          state,
          caseImageName: srcImgName,
          caseImagePath: srcImgPath,
          caseTitle: note.title || '',
          explicitViewSide: refs.caseViewSide || repSlideFromRefs?.viewSide || '',
          dshCtx: getDshCtx(),
        })
        : 'back';
      const prodRefPick = liveEditMode === 'product_only'
        ? await selectMatchedProductRefImages({
          taskId: task.taskId,
          state,
          profile,
          candidateFilenames: inheritedBaseImgs,
          targetViewSide: slotCaseViewSide,
          dshCtx: getDshCtx(),
        })
        : { paths: [] };
      const prodRefPaths = prodRefPick.paths;
      const prodRefPath = prodRefPaths[0] || '';
      const sceneRefForLive = liveEditMode === 'bg_only'
        ? resolveProductSceneRef(state, profile, { ...refs, sceneImageId: effectiveSceneImageId })
        : null;
      const handRefForLive = liveEditMode === 'hand_only'
        ? resolveHandModelRef(state, { ...refs, handImageId: effectiveHandImageId })
        : null;
      const bgRefPath = liveEditMode === 'bg_only' ? (sceneRefForLive?.filePath || '') : '';
      const handRefPath = liveEditMode === 'hand_only' ? (handRefForLive?.filePath || '') : '';
      const isMagSafeLive = /magsafe|磁吸/i.test(`${profile?.title || ''} ${(profile?.sellingPoints || []).join(' ')}`);
      const slideOverlayText = String(
        (Array.isArray(refs.customSlideCopies) && refs.customSlideCopies[slotIndex])
        || (Array.isArray(refs.customCoverLines) && slotIndex === 0 ? refs.customCoverLines.join('\n') : '')
        || '',
      ).trim();
      const liveMotionPrompt = String(refs.liveMotionPrompt || prevCfg.liveMotionPrompt || '').trim();
      const editActionLabel = liveEditMode === 'product_only' ? '换产品' : (liveEditMode === 'bg_only' ? '换背景' : (liveEditMode === 'hand_only' ? '换手模' : '加文案'));

      const existingCheckpoints = { ...(task.checkpoints || {}) };
      const pendingCk = existingCheckpoints.pendingLiveVideo || null;
      const resumeHistoryId = (pendingCk && pendingCk.historyId) ? String(pendingCk.historyId) : '';
      if (!resumeHistoryId) {
        appendLog(
          task.taskId,
          `准备原地重生成第 ${slotIndex + 1} 张实况图（继承上轮配置：${editActionLabel}${sceneRefForLive ? ` · 背景「${sceneRefForLive.scene || effectiveSceneImageId}」` : ''}${handRefForLive ? ` · 手模「${handRefForLive.name}」` : ''} · ${liveModelSel} · 4s · 3:4 · ${liveResSel}${liveUnlimitedSel ? ' · 0积分畅用' : ''}）`,
          0,
        );
      }

      const tsTag = `${Date.now().toString(36)}_s${slotIndex + 1}`;
      const vidName = `live_rep_${tsTag}.mov`;
      const zipName = `live_rep_${tsTag}.pvt.zip`;
      const covName = `gen_live_rep_${tsTag}.jpg`;
      const covPath = path.join(store.uploadsDir, covName);
      const presets = ['breathe', 'zoom_in', 'drift_right'];
      const liveRes = await runAiLivePhoto({
        task,
        profile,
        baseImagePath: srcImgPath || prodRefPath,
        sourceVideoPath: srcVidPath,
        productRefImagePath: prodRefPath,
        productRefImagePaths: prodRefPaths,
        caseViewSide: slotCaseViewSide,
        handRefImagePath: handRefPath,
        backgroundRefImagePath: bgRefPath,
        liveReplicateEditMode: liveEditMode,
        overlayText: slideOverlayText,
        isMagSafe: isMagSafeLive,
        outputVideoPath: path.join(store.uploadsDir, vidName),
        outputPvtZipPath: path.join(store.uploadsDir, zipName),
        outputCoverImagePath: covPath,
        jimengVideoModel: liveModelSel,
        resolution: liveResSel,
        enableUnlimited: liveUnlimitedSel,
        resumeHistoryId,
        pollTimeoutMs: resumeHistoryId ? 10000 : 120000,
        selectors,
        started,
        customMotion: liveMotionPrompt,
        negativeKeywords: negWords,
        fallbackPreset: presets[slotIndex % presets.length],
        allowFreeFallback: false,
        slideIndexForCheckpoint: slotIndex,
      });
      if (liveRes && liveRes.queued && liveRes.historyId) {
        const freshCk = ((store.read().tasks || []).find((x) => x.taskId === task.taskId)?.checkpoints) || existingCheckpoints;
        const prevPollCnt = Number(pendingCk?.pollCount || 0);
        const nextPollCnt = prevPollCnt + 1;
        const queuedAt = Number(pendingCk?.queuedAt || Date.now());
        const nextDelaySec = Math.round(computePendingPollDelayMs(queuedAt) / 1000);
        updateTaskState(task.taskId, {
          status: 'running',
          checkpoints: {
            ...freshCk,
            pendingLiveVideo: {
              historyId: liveRes.historyId,
              slideIndex: slotIndex,
              queuedAt,
              pollCount: nextPollCnt,
              lastPollAt: Date.now(),
            },
          },
        });
        if (nextPollCnt === 1 || nextPollCnt % 5 === 0) {
          const waitMin = Math.max(1, Math.round((Date.now() - queuedAt) / 60000));
          appendLog(
            task.taskId,
            nextPollCnt === 1
              ? `即梦排队渲染中（任务 ID ${liveRes.historyId}），已转入后台定时轮询拉取（每 ${nextDelaySec}s 检查一次），完成后自动原地替换第 ${slotIndex + 1} 张实况图`
              : `后台轮询中（已排队约 ${waitMin} 分钟 · 第 ${nextPollCnt} 次检查 · 任务 ID ${liveRes.historyId}），即梦仍在生成，继续等待…`,
            2,
          );
        }
        schedulePendingVideoPoll(task.taskId);
        return;
      }
      clearPendingVideoTimer(task.taskId);
      if (!liveRes || !liveRes.ok) {
        const failReason = (liveRes && liveRes.reason) || '即梦 AI 实况图编辑失败';
        const isJimengCancelled = Boolean(
          (liveRes && liveRes.code === 'VIDEO_GEN_CANCELLED')
          || /fail_code=7000000|生成已取消|即梦生成已取消/.test(failReason),
        );
        if (isJimengCancelled) {
          updateTaskState(task.taskId, {
            status: 'failed',
            error: '即梦已取消生成',
            checkpoints: { ...existingCheckpoints, waitingInLiveQueue: null, pendingLiveVideo: null, rateLimitRetry: null },
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `检测到即梦端已取消生成，任务已同步标为已取消：${failReason}`, 2);
          return;
        }
        const isRateLimited = Boolean((liveRes && liveRes.code === 'VIDEO_RATE_LIMITED') || /ret=1312\b/.test(failReason));
        if (isRateLimited) {
          const prevRetryCnt = Number(existingCheckpoints.rateLimitRetry?.retryCount || 0);
          const maxRetries = Number(refs.maxRateLimitRetries || 60);
          if (prevRetryCnt < maxRetries) {
            const nextRetry = prevRetryCnt + 1;
            const retryDelayMs = computeRateLimitRetryDelayMs(nextRetry, refs.rateLimitRetryDelayMs);
            updateTaskState(task.taskId, {
              status: 'running',
              error: '',
              checkpoints: {
                ...existingCheckpoints,
                pendingLiveVideo: null,
                rateLimitRetry: {
                  retryCount: nextRetry,
                  nextRetryAt: Date.now() + retryDelayMs,
                  reason: failReason,
                },
              },
            });
            appendLog(task.taskId, `即梦并发通道繁忙（ret=1312 · 第 ${nextRetry}/${maxRetries} 次退避），${Math.round(retryDelayMs / 1000)}s 后自动重试…`, 2);
            scheduleRateLimitRetry(task.taskId, retryDelayMs);
            return;
          }
        }
        if (liveRes && liveRes.code === 'WAITING_AUTH') {
          updateTaskState(task.taskId, {
            status: 'waiting_auth',
            error: failReason,
            authInfo: liveRes.authInfo || { site: 'jimeng', authUrl: 'https://jimeng.jianying.com/ai-tool/home', qrDetected: Boolean(liveRes.authImage), authImage: liveRes.authImage || '' },
            checkpoints: { ...existingCheckpoints, pendingLiveVideo: null, rateLimitRetry: null },
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `单张实况图重生成暂停等待即梦登录：${failReason}`, 2);
          return;
        }
        updateTaskState(task.taskId, {
          status: 'failed',
          error: failReason,
          checkpoints: { ...existingCheckpoints, pendingLiveVideo: null, rateLimitRetry: null },
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `单张实况图重生成失败：${failReason}`, 2);
        return;
      }

      const outImg = fs.existsSync(covPath) ? covName : (srcImgName || prodImgName);
      const nextLastGenConfig = {
        ...prevCfg,
        replicateOutputMode: 'live',
        liveReplicateEditMode: liveEditMode,
        sceneImageId: effectiveSceneImageId,
        handImageId: effectiveHandImageId,
        selectedBaseImages: inheritedBaseImgs.slice(0, 9),
        jimengVideoModel: liveModelSel,
        jimengVideoResolution: liveResSel,
        enableUnlimited: liveUnlimitedSel,
        liveMotionPrompt,
      };
      const replaced = service.replaceGraphicNoteImage({
        taskId: task.taskId,
        noteId: note.id,
        slotIndex,
        newImage: outImg,
        newVideo: vidName,
        newPvtZip: zipName,
        isLive: true,
        sceneLibraryId: effectiveSceneImageId,
        lastGenConfig: nextLastGenConfig,
      });
      if (existingCheckpoints.pendingLiveVideo || existingCheckpoints.rateLimitRetry) {
        updateTaskState(task.taskId, {
          checkpoints: { ...existingCheckpoints, pendingLiveVideo: null, rateLimitRetry: null },
        });
      }
      jimengMetaCache = { data: null, fetchedAt: 0 };
      updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
      appendLog(
        task.taskId,
        `实况图单张重生成完成（${editActionLabel} · 耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：已原地替换第 ${slotIndex + 1} 张实况图（旧图 ${replaced.previousImage}）`,
        3,
      );
      return;
    }

    const baseMainList = Array.isArray(profile?.mainImages) ? profile.mainImages : [];
    const padCandidate = baseMainList[slotIndex] || baseMainList[0] || imgList[slotIndex];
    const padFilePath = store.resolveMediaFile(padCandidate) || store.resolveMediaFile(imgList[slotIndex]);
    const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
    if (refs.isReplicateModal && refs.liveReplicateEditMode === 'add_text') {
      store.ensureDirs();
      const srcImgName = String(imgList[slotIndex] || padCandidate || '').trim();
      const srcImgPath = store.resolveMediaFile(srcImgName) || padFilePath;
      const outImgName = `gen_rep_img_${Date.now().toString(36)}_s${slotIndex + 1}.png`;
      const outImgPath = path.join(store.uploadsDir, outImgName);
      const slideCopy = String((Array.isArray(refs.customSlideCopies) && refs.customSlideCopies[slotIndex]) || '').trim();
      const ovLines = slideCopy.split('\n').map((s) => s.trim()).filter(Boolean);
      const repStyle = String(refs.coverStyle || prevCfg.coverStyle || 'xhs_note').trim() || 'xhs_note';
      const ovRes = srcImgPath
        ? await runLocalTextOverlay({
          baseImagePath: srcImgPath,
          outputPath: outImgPath,
          headline: ovLines[0] || String(refs.customTitle || note.title || '').trim().slice(0, 14),
          subline: ovLines[1] || '',
          aspectRatio: String(refs.aspectRatio || '3:4').trim() || '3:4',
          coverStyle: repStyle === 'clean' ? 'xhs_note' : repStyle,
          slideIndex: slotIndex,
          totalSlides: imgList.length,
        })
        : null;
      const finalImg = (ovRes && ovRes.ok && fs.existsSync(outImgPath)) ? outImgName : srcImgName;
      const replaced = service.replaceGraphicNoteImage({
        taskId: task.taskId,
        noteId: note.id,
        slotIndex,
        newImage: finalImg,
        isLive: false,
        lastGenConfig: { ...prevCfg, replicateOutputMode: 'image', liveReplicateEditMode: 'add_text', coverStyle: repStyle },
      });
      updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
      appendLog(task.taskId, `图文单张本地加字完成（0积分 · 耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：已原地替换第 ${slotIndex + 1} 张（旧图 ${replaced.previousImage}）`, 3);
      return;
    }
    const imageEditMode = normalizeImageEditMode(
      refs.imageEditMode || (refs.liveReplicateEditMode === 'bg_only' || refs.liveReplicateEditMode === 'product_only' ? 'bg_only' : ''),
      effectiveSceneImageId ? 'bg_only' : 'copy_only',
    );
    const effectiveRefs = effectiveSceneImageId && !refs.sceneImageId
      ? { ...refs, sceneImageId: effectiveSceneImageId }
      : refs;
    const { copyPack: selectedCopyPack, copyAsset: selectedCopyAsset } = resolveSelectedCopy(state, effectiveRefs, 'note');
    const { scene: selectedScene, variant: selectedVariant } = resolveSelectedSceneCampaign(state, profile, effectiveRefs);
    const audienceProfile = await ensureProfileAudience(task.taskId, profile, negWords);

    appendLog(
      task.taskId,
      `准备原地重生成图文「${note.title}」第 ${slotIndex + 1} 张 3:4 配图（${imageEditModeLabel(imageEditMode)} · 垫图：${padCandidate}）`,
      0,
    );
    const plan = await planGraphicNoteSet({
      dshCtx: getDshCtx(),
      profile,
      negativeKeywords: negWords,
      userPrompt: task.prompt,
      paradigm: note.paradigm || '开箱实测',
      imageMode: 'ai_ugc',
      imageEntries: [{ index: slotIndex, filename: padCandidate, filePath: padFilePath }],
      preferredStyleTheme: note.styleTheme || '',
      preferredBackgroundScene: note.backgroundScene || note.usageScene || '',
      audienceProfile,
      imageEditMode,
      selectedCopyPack,
      selectedCopyAsset,
      selectedScene,
      selectedVariant,
    });
    const item = plan.items[0];
    const hasExplicitNewScene = /(换成|改用|改为|车内|副驾|咖啡厅|咖啡馆|书桌|办公桌|工位|卧室|床头|阳台|户外|海边|餐厅)/.test(String(task.prompt || ''));
    const productSceneRef = (isBgReplaceMode(imageEditMode) && !hasExplicitNewScene)
      ? resolveProductSceneRef(state, profile, effectiveRefs)
      : null;
    const siblingBgRefPath = (!productSceneRef && isBgReplaceMode(imageEditMode) && !hasExplicitNewScene)
      ? findSiblingBgRefPath(imgList, slotIndex)
      : '';
    const activeBgRefPath = productSceneRef ? productSceneRef.filePath : siblingBgRefPath;
    const customFinalNoteRegen = resolveCustomFinalPrompt(task);
    const effectiveItem = customFinalNoteRegen
      ? { ...item, imagePrompt: customFinalNoteRegen }
      : (activeBgRefPath
        ? {
          ...item,
          imagePrompt: buildBackgroundRefPrompt({
            carrier: 'note',
            aspectRatio: '3:4 竖版',
            isMagSafe: Boolean(item.imagePrompt && item.imagePrompt.includes('MagSafe 磁吸环')),
            hasHand: null,
            imageEditMode,
            overlayCopy: item.overlayCopy,
            imageType: item.imageType,
            isPureSceneRef: Boolean(productSceneRef),
            negativeKeywords: negWords,
          }),
        }
        : item);
    store.ensureDirs();
    const outputFilename = `gen_note_${Date.now().toString(36)}_s${slotIndex + 1}.png`;
    const outputPath = path.join(store.uploadsDir, outputFilename);
    const res = await runSingleJimengImage({
      task,
      item: effectiveItem,
      baseImagePath: padFilePath,
      backgroundRefImagePath: activeBgRefPath,
      outputFilename,
      outputPath,
      selectors,
      started,
      aspectRatio: '3:4',
      draftForFallback: { ...plan, imagePrompt: effectiveItem.imagePrompt, slotIndex, contentType: 'note', noteId: note.id },
    });
    if (!res.ok) return;

    const replaced = service.replaceGraphicNoteImage({
      taskId: task.taskId,
      noteId: note.id,
      slotIndex,
      newImage: outputFilename,
    });
    jimengMetaCache = { data: null, fetchedAt: 0 };
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    appendLog(
      task.taskId,
      `图文单图重生成完成（${res.modeTag}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：已原地替换第 ${slotIndex + 1} 张（旧图 ${replaced.previousImage} 可恢复）`,
      3,
    );
  }

  async function runGenerateNote(task) {
    const started = Date.now();
    const state = store.read();
    const selectors = selectorsStore.read();
    const refs = task.contextRefs || {};
    const profile = resolveGenerationProfile(state, refs.profileId);
    if (!profile) throw new Error('当前启用平台暂无可用商品档案');

    const viralRef = refs.viralRefId
      ? state.viralRefs.find((v) => v.id === refs.viralRefId)
      : (state.viralRefs.find((v) => v.contentType === 'note' && v.hasOrder)
        || state.viralRefs.find((v) => v.contentType === 'note')
        || state.viralRefs.find((v) => v.hasOrder)
        || state.viralRefs[0]
        || null);
    const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
    const paradigm = refs.paradigm || '开箱实测';
    const imageMode = refs.imageMode === 'reuse_set'
      ? 'reuse_set'
      : (refs.imageMode === 'cover_only' ? 'cover_only' : 'ai_ugc');
    const imageEditMode = normalizeImageEditMode(refs.imageEditMode, 'copy_only');
    const { copyPack: selectedCopyPack, copyAsset: selectedCopyAsset } = resolveSelectedCopy(state, refs, 'note');
    const { scene: selectedScene, variant: selectedVariant } = resolveSelectedSceneCampaign(state, profile, refs);

    const sourceMains = resolveSourceMainImages(profile, refs);
    const explicitSelectedCount = Array.isArray(refs.selectedBaseImages)
      ? refs.selectedBaseImages.filter(Boolean).length
      : 0;
    const defaultNoteTarget = explicitSelectedCount > 0
      ? Math.max(3, Math.min(9, explicitSelectedCount))
      : Math.max(3, Math.min(4, sourceMains.length));
    const targetCount = Math.max(3, Math.min(9, Number(refs.noteImageCount || defaultNoteTarget)));
    const pickedSources = [];
    for (let i = 0; i < targetCount; i += 1) {
      pickedSources.push(sourceMains[i % sourceMains.length]);
    }

    const allCandidates = sourceMains.map((filename, index) => ({
      index,
      filename,
      filePath: store.resolveMediaFile(filename),
    }));

    const sourceNote = refs.sourceNoteId
      ? (state.graphicNotes || []).find((n) => n && n.id === refs.sourceNoteId) || null
      : null;
    const wantLivePhotoEarly = Boolean(refs.enableLivePhoto || (viralRef && viralRef.hasLivePhoto && refs.enableLivePhoto !== false));
    const livePhotoModeEarly = refs.livePhotoMode === 'ai'
      ? 'ai'
      : (refs.livePhotoMode === 'free' ? 'free' : (viralRef && viralRef.hasLivePhoto ? 'ai' : 'free'));
    const hasExplicitReplicateSlides = Array.isArray(refs.replicateSlides) && refs.replicateSlides.length > 0;
    const isLiveCaseReplicate = Boolean(
      hasExplicitReplicateSlides
      || (
        viralRef
        && viralRef.hasLivePhoto
        && wantLivePhotoEarly
        && livePhotoModeEarly === 'ai'
        && Array.isArray(viralRef.liveMedia)
        && viralRef.liveMedia.some((m) => m && m.video && store.resolveVideoFile(m.video))
      ),
    );

    const noteLoop = resolveLoopContext(state, profile, refs, selectedScene);
    const noteType = normalizeNoteType(refs.noteType, 'cart');
    const hasExplicitCoverParam = Array.isArray(refs.customCoverLines);
    const explicitCoverOverlay = hasExplicitCoverParam
      ? refs.customCoverLines.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 2).join('\n')
      : '';

    let audienceProfile = null;
    let chosenPad = null;
    let isAiScrapbookRequested = false;
    let imageEntries = [];
    let plan = null;

    if (isLiveCaseReplicate) {
      // 复刻快车道：0 Token / 0ms，跳过人群推理、主题选图与 45s AI 图文策划，直奔目标图片/实况编辑
      const magBlob = `${profile.title || ''} ${profile.shortTitle || ''} ${(profile.sellingPoints || []).join(' ')}`;
      const hasMagSafeProf = /magsafe|磁吸/i.test(magBlob);
      const repBaseSrc = sourceNote || viralRef || {};
      plan = {
        engine: 'replicate-fast',
        elapsedMs: 0,
        paradigm,
        noteType,
        contentAngle: refs.contentAngle || '',
        title: String(refs.customTitle || repBaseSrc.title || profile.shortTitle || profile.title || '复刻图文').trim(),
        body: String(refs.customBody || repBaseSrc.body || '').trim(),
        hashtags: Array.isArray(refs.customHashtags) && refs.customHashtags.filter(Boolean).length > 0
          ? refs.customHashtags.filter(Boolean).slice(0, 12)
          : (Array.isArray(repBaseSrc.hashtags) ? repBaseSrc.hashtags.filter(Boolean).slice(0, 12) : []),
        styleTheme: '实拍复刻',
        backgroundScene: '',
        targetAudience: '',
        usageScene: '',
        items: [{
          imagePrompt: hasMagSafeProf ? 'MagSafe 磁吸环' : '',
          overlayCopy: explicitCoverOverlay,
          imageType: '复刻实拍图',
        }],
      };
    } else {
      // Step 3 -> Step 4: Derive & cache selling-point-grounded audience BEFORE picking pad image & drafting content
      audienceProfile = await ensureProfileAudience(task.taskId, profile, negWords);

      if (imageMode === 'cover_only') {
        if (Array.isArray(refs.selectedBaseImages) && refs.selectedBaseImages.length > 0 && allCandidates[0]) {
          chosenPad = {
            ...allCandidates[0],
            engine: 'user-selected-cover',
            reason: '采用用户在「选配图」步骤指定的封面底图',
          };
        } else {
          chosenPad = await pickBestPadImageForTheme({
            dshCtx: getDshCtx(),
            profile,
            candidates: allCandidates,
            paradigm,
            userPrompt: resolveUserHintPrompt(task) || (selectedCopyAsset ? `${selectedCopyAsset.title} ${selectedCopyAsset.cover_copy}` : ''),
            contentType: 'note',
            negativeKeywords: negWords,
            audienceProfile,
          });
        }
      }

      isAiScrapbookRequested = String(
        refs.coverStyle || selectedVariant?.graphicNote?.coverStyle || selectedScene?.coverStyle || '',
      ).trim() === 'scrapbook' && refs.textRenderEngine === 'jimeng';

      imageEntries = (imageMode === 'cover_only' && !isAiScrapbookRequested) && chosenPad
        ? [{ index: 0, filename: chosenPad.filename, filePath: chosenPad.filePath }]
        : pickedSources.map((filename, index) => ({
          index,
          filename,
          filePath: store.resolveMediaFile(filename),
        }));

      appendLog(
        task.taskId,
        `准备生成图文：商品「${profile.shortTitle || profile.title}」 · 范式「${paradigm}」 · ${
          imageMode === 'reuse_set'
            ? '复用套图 (0积分)'
            : (imageMode === 'cover_only'
              ? `仅生成封面 (1张 · ${imageEditModeLabel(imageEditMode)} · 自动优选第 ${chosenPad.index + 1} 张「${chosenPad.filename}」垫图，其余沿用旧图)`
              : `3:4 全部生图 (${imageEntries.length} 张 · ${imageEditModeLabel(imageEditMode)})`)
        }${selectedCopyAsset ? ` · 已选卖点文案「${selectedCopyAsset.id}: ${selectedCopyAsset.title.slice(0, 18)}」` : ''}`,
        0,
      );
      if (imageMode === 'cover_only' && chosenPad) {
        appendLog(task.taskId, `主题选图（${chosenPad.engine}）：选用第 ${chosenPad.index + 1} 张 ${chosenPad.filename}（${chosenPad.reason}）`, 0);
      }

      const recentSameNotes = (state.graphicNotes || [])
        .filter((n) => n && n.baseProfileId === profile.id)
        .slice(0, 10);
      const recentUsedAngles = recentSameNotes.map((n) => n.contentAngle).filter(Boolean);
      const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const isWithin7d = (ts) => {
        if (!ts) return true;
        const ms = Date.parse(String(ts));
        return !Number.isFinite(ms) || ms >= sevenDaysAgo;
      };
      const recentTitleOpenings = [
        ...(state.graphicNotes || []).filter((n) => n && n.title && isWithin7d(n.publishedAt || n.updatedAt)).map((n) => n.title),
        ...(state.queue || []).filter((q) => q && (q.contentType === 'note' || q.noteId) && q.title && isWithin7d(q.createdAt || q.updatedAt)).map((q) => q.title),
        ...(state.raceMetrics || []).filter((r) => r && (r.contentType === 'note' || r.noteId) && r.status !== '已下架' && r.title && isWithin7d(r.createdAt || r.updatedAt)).map((r) => r.title),
      ].filter((t, i, arr) => t && arr.indexOf(t) === i);
      plan = await planGraphicNoteSet({
        dshCtx: getDshCtx(),
        profile,
        viralRef,
        negativeKeywords: negWords,
        complianceRedlines: noteLoop.complianceRedlines,
        userPrompt: resolveUserHintPrompt(task),
        paradigm,
        imageMode: isAiScrapbookRequested ? 'ai_ugc' : imageMode,
        imageEntries,
        audienceProfile,
        imageEditMode,
        selectedCopyPack,
        selectedCopyAsset,
        selectedScene,
        selectedVariant,
        variantAxis: noteLoop.variantAxis,
        parentWinner: noteLoop.parentWinner,
        noteType,
        contentAngle: refs.contentAngle || '',
        recentUsedAngles,
        recentTitleOpenings,
      });
      if (hasExplicitCoverParam && plan.items && plan.items[0]) {
        plan.items[0].overlayCopy = explicitCoverOverlay;
      }
      if (Array.isArray(refs.customSlideCopies) && plan.items) {
        for (let si = 1; si < plan.items.length; si += 1) {
          if (refs.customSlideCopies[si] !== undefined) {
            plan.items[si].overlayCopy = String(refs.customSlideCopies[si] || '').trim().slice(0, 28);
          }
        }
      }
      const angleLabel = CONTENT_ANGLE_META[plan.contentAngle]?.label || plan.contentAngle || '';
      appendLog(
        task.taskId,
        `图文策划完成（${plan.engine}，耗时 ${plan.elapsedMs}ms${angleLabel ? ` · 母题「${angleLabel}」` : ''}${plan.noteType === 'organic' ? ' · 非挂车互动' : ''}）：标题「${plan.title}」 · 话题 ${plan.hashtags.map((h) => `#${h}`).join(' ')}`,
        1,
      );
    }

    // 0-Token 7 天查重前置：在调用即梦生图/造 Live 之前完成校验与自动避重，避免耗尽生图时间后才被查重拦截
    const explicitCustomTitle = String(refs.customTitle || '').trim();
    const preferCaseTitle = !explicitCustomTitle
      && Boolean(isLiveCaseReplicate || refs.preserveCaseCopy)
      && Boolean(sourceNote?.title || viralRef?.title);
    let resolvedNoteTitle = explicitCustomTitle
      || (preferCaseTitle ? String(sourceNote?.title || viralRef?.title || '').trim() : String(plan?.title || '').trim());
    if (resolvedNoteTitle) {
      const preDup = checkSevenDayDuplicate({
        title: resolvedNoteTitle,
        contentType: 'note',
        state,
        excludeNoteId: refs.sourceNoteId || '',
      });
      if (preDup.duplicate) {
        if (explicitCustomTitle) {
          throw new Error(`7 天查重拦截：${preDup.reason}`);
        }
        const shortProd = String(profile?.shortTitle || profile?.title || '好物').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').slice(0, 8) || '好物';
        const fallbackCandidates = [
          String(plan?.title || '').trim(),
          `${shortProd}实况上机质感绝了`,
          `${shortProd}自然光实拍太高级`,
          `${shortProd}日常上手越看越喜欢`,
        ].filter(Boolean);
        let freshTitle = '';
        for (const cand of fallbackCandidates) {
          const check = checkSevenDayDuplicate({ title: cand, contentType: 'note', state, excludeNoteId: refs.sourceNoteId || '' });
          if (!check.duplicate) { freshTitle = cand; break; }
        }
        if (!freshTitle) {
          const mmdd = new Date().toISOString().slice(5, 10).replace('-', '');
          freshTitle = `${String(plan?.title || resolvedNoteTitle).slice(0, 14)}·${mmdd}`;
        }
        appendLog(task.taskId, `0-Token 查重前置避重：原标题「${resolvedNoteTitle}」近 7 天已用，自动切换为「${freshTitle}」`, 1);
        resolvedNoteTitle = freshTitle;
      }
    }

    let finalImages = [];
    let lastModeTag = '复用套图 (0积分)';
    const failedNoteSlots = [];
    const needsCornerWmTrim = (fn) => {
      const f = String(fn || '').trim();
      if (!f) return false;
      if (/^1040g[0-9a-z]+_/i.test(f)) return true;
      return (state.sceneLibrary || []).some((x) => x && x.assetKind === 'pain' && x.image === f);
    };
    let liveMediaPrebuilt = null;

    if (isLiveCaseReplicate) {
      store.ensureDirs();
      const repOutputMode = refs.replicateOutputMode === 'image'
        ? 'image'
        : (refs.replicateOutputMode === 'live' ? 'live' : (wantLivePhotoEarly ? 'live' : 'image'));
      const liveEditMode = refs.liveReplicateEditMode === 'bg_only'
        ? 'bg_only'
        : (refs.liveReplicateEditMode === 'hand_only'
          ? 'hand_only'
          : (refs.liveReplicateEditMode === 'add_text' ? 'add_text' : 'product_only'));
      const isMagSafeLive = Boolean(plan.items[0]?.imagePrompt?.includes('MagSafe 磁吸环'));
      const sceneRefForLive = liveEditMode === 'bg_only' ? resolveProductSceneRef(state, profile, refs) : null;
      const handRefForLive = liveEditMode === 'hand_only' ? resolveHandModelRef(state, refs) : null;
      const caseSlides = hasExplicitReplicateSlides
        ? refs.replicateSlides.filter((m) => m && (m.image || m.video)).slice(0, 9)
        : (viralRef && Array.isArray(viralRef.liveMedia) && viralRef.liveMedia.length > 0
          ? viralRef.liveMedia.filter((m) => m && (m.image || m.video)).slice(0, 9)
          : []);
      const editCoverOnly = !hasExplicitReplicateSlides && imageMode === 'cover_only';
      const selectedIdxSet = Array.isArray(refs.replicateSelectedIndices)
        ? new Set(refs.replicateSelectedIndices.map((x) => Number(x)))
        : null;
      const isSlideChecked = (cs, li) => {
        if (hasExplicitReplicateSlides && typeof cs.selected === 'boolean') return cs.selected;
        if (selectedIdxSet) return selectedIdxSet.has(li);
        return editCoverOnly ? li === 0 : true;
      };
      const checkedCount = caseSlides.filter((cs, li) => isSlideChecked(cs, li)).length;
      const presets = ['breathe', 'zoom_in', 'drift_right'];
      finalImages = [];
      liveMediaPrebuilt = [];
      const liveModelSel = String(refs.jimengVideoModel || selectors.jimeng?.defaultLiveVideoModel || 'dreamina_seedance_40_vision').trim();
      const liveResSel = String(refs.jimengVideoResolution || '720p').trim();
      const liveUnlimitedSel = refs.enableUnlimited !== undefined ? Boolean(refs.enableUnlimited) : /_vision$/i.test(liveModelSel);
      const existingCheckpoints = { ...(task.checkpoints || {}) };
      const pendingCk = existingCheckpoints.pendingLiveVideo || null;
      const doneSlidesMap = { ...(existingCheckpoints.completedLiveSlides || {}) };
      const failedSlidesMap = { ...(existingCheckpoints.failedLiveSlides || {}) };
      const prevCancelEntry = Object.entries(failedSlidesMap).find(([, msg]) => /fail_code=7000000|生成已取消|即梦生成已取消/.test(String(msg || '')));
      if (prevCancelEntry) {
        clearPendingVideoTimer(task.taskId);
        updateTaskState(task.taskId, {
          status: 'failed',
          error: '即梦已取消生成',
          checkpoints: {
            ...existingCheckpoints,
            waitingInLiveQueue: null,
            pendingLiveVideo: null,
            rateLimitRetry: null,
          },
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `检测到该任务第 ${Number(prevCancelEntry[0]) + 1} 张已在即梦端取消生成，已同步中止任务并释放队列`, 2);
        return;
      }
      const isResumePoll = Boolean(pendingCk && pendingCk.historyId);
      const editActionLabel = liveEditMode === 'product_only' ? '换产品' : (liveEditMode === 'bg_only' ? '换背景' : (liveEditMode === 'hand_only' ? '换手模' : '加文案'));
      if (!isResumePoll) {
        appendLog(
          task.taskId,
          repOutputMode === 'live'
            ? `复刻实况图文（${editActionLabel} · ${liveModelSel} · 4s · 3:4 · ${liveResSel}${liveUnlimitedSel ? ' · 0积分畅用' : ''} · 已勾选 ${checkedCount}/${caseSlides.length} 张）…`
            : `复刻图片图文（${editActionLabel} · 3:4 · 已勾选 ${checkedCount}/${caseSlides.length} 张）…`,
          2,
        );
      }
      const repCoverStyle = String(refs.coverStyle || 'xhs_note').trim() || 'xhs_note';
      const candidateProdImgs = pickedSources.length > 0 ? pickedSources : (profile.mainImages || []);
      for (let li = 0; li < caseSlides.length; li += 1) {
        if (cancelledTasks.has(task.taskId)) return;
        const cs = caseSlides[li];
        const caseImgName = String(cs.image || '').trim();
        const caseImgPath = caseImgName ? (store.resolveMediaFile(caseImgName) || '') : '';
        const caseVidPath = cs.video ? (store.resolveVideoFile(cs.video) || '') : '';
        if (!isSlideChecked(cs, li)) {
          // 自动驾驶仅复刻爆款封面时（onlyGeneratedSlides=true），严禁将未复刻的外部案例原内页混入产物，防搬运与货不对板
          if (refs.onlyGeneratedSlides) continue;
          if (caseImgName) {
            finalImages.push(caseImgName);
            liveMediaPrebuilt.push({
              image: caseImgName,
              video: cs.video || '',
              pvtZip: cs.pvtZip || '',
              isLive: Boolean(cs.video),
            });
          }
          continue;
        }
        // 已完成的页直接从断点恢复，不重复提交
        const savedSlide = doneSlidesMap[String(li)];
        if (savedSlide && (savedSlide.video ? store.resolveVideoFile(savedSlide.video) : (savedSlide.image && store.resolveMediaFile(savedSlide.image)))) {
          if (savedSlide.image) finalImages.push(savedSlide.image);
          liveMediaPrebuilt.push(savedSlide);
          continue;
        }
        // 本轮已标记失败的页直接保留原视频/原图，不重复提交
        if (failedSlidesMap[String(li)]) {
          if (caseImgName) {
            finalImages.push(caseImgName);
            liveMediaPrebuilt.push({
              image: caseImgName,
              video: cs.video || '',
              pvtZip: cs.pvtZip || '',
              isLive: Boolean(cs.video),
            });
          }
          continue;
        }
        const taskSuffix = String(task.taskId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-5) || Math.random().toString(36).slice(2, 6);
        const tsTag = `${Date.now().toString(36)}_${taskSuffix}_${li + 1}`;
        const slideCaseViewSide = liveEditMode === 'product_only'
          ? await detectCaseSlideViewSide({
            state: store.read(),
            caseImageName: caseImgName,
            caseImagePath: caseImgPath,
            caseTitle: viralRef?.title || sourceNote?.title || '',
            explicitViewSide: cs.viewSide || refs.caseViewSide || '',
            dshCtx: getDshCtx(),
          })
          : 'back';
        const slideProdRefPick = liveEditMode === 'product_only'
          ? await selectMatchedProductRefImages({
            taskId: task.taskId,
            state: store.read(),
            profile: (store.read().baseProfiles || []).find((x) => x && x.id === profile?.id) || profile,
            candidateFilenames: candidateProdImgs,
            targetViewSide: slideCaseViewSide,
            dshCtx: getDshCtx(),
          })
          : { paths: [] };
        const prodRefPaths = slideProdRefPick.paths;
        const prodRefPath = prodRefPaths[0] || '';
        const bgRefPath = liveEditMode === 'bg_only' ? (sceneRefForLive?.filePath || '') : '';
        const handRefPath = liveEditMode === 'hand_only' ? (handRefForLive?.filePath || '') : '';
        const slideOverlayText = String(
          (Array.isArray(refs.customSlideCopies) && refs.customSlideCopies[li])
          || (li === 0 ? explicitCoverOverlay : '')
          || '',
        ).trim();

        if (repOutputMode === 'image') {
          const outImgName = `gen_rep_img_${tsTag}.png`;
          const outImgPath = path.join(store.uploadsDir, outImgName);
          if (liveEditMode === 'add_text') {
            const ovLines = slideOverlayText.split('\n').map((s) => s.trim()).filter(Boolean);
            const ovRes = caseImgPath
              ? await runLocalTextOverlay({
                baseImagePath: caseImgPath,
                outputPath: outImgPath,
                headline: ovLines[0] || String(refs.customTitle || viralRef?.title || sourceNote?.title || '').trim().slice(0, 14),
                subline: ovLines[1] || '',
                aspectRatio: '3:4',
                coverStyle: repCoverStyle === 'clean' ? 'xhs_note' : repCoverStyle,
                slideIndex: li,
                totalSlides: caseSlides.length,
              })
              : null;
            const finalImg = (ovRes && ovRes.ok && fs.existsSync(outImgPath)) ? outImgName : caseImgName;
            if (finalImg) finalImages.push(finalImg);
            const slideObj = { image: finalImg, video: '', pvtZip: '', isLive: false };
            liveMediaPrebuilt.push(slideObj);
            doneSlidesMap[String(li)] = slideObj;
            continue;
          }
          const imgBasePath = caseImgPath || prodRefPath;
          const imgBgPath = liveEditMode === 'product_only' ? prodRefPath : (liveEditMode === 'hand_only' ? handRefPath : bgRefPath);
          const extraProdRefPaths = liveEditMode === 'product_only' ? prodRefPaths.slice(1) : [];
          const prodImgTokens = Array.from({ length: Math.max(1, prodRefPaths.length) }, (_, idx) => `{{IMG${idx + 2}}}`).join('、');
          const imgAngleLock = slideCaseViewSide === 'front_screen'
            ? '必须彻底替换为参考图所示手机壳的正面包边颜色、边框厚度、高出屏幕保护边与按键细节，严格保留{{IMG1}}中的手机正面屏幕壁纸与界面不变，严禁把背面镜头框画到正面屏幕上'
            : '必须彻底抹除并重构{{IMG1}}中旧手机壳的整个镜头框、镜头盖板与背板，严禁保留原图旧壳的镜头框形状，严禁把任何正面手机屏幕界面重绘到手机壳背面上';
          const repPrompt = liveEditMode === 'product_only'
            ? (prodRefPaths.length > 1
              ? `在{{IMG1}}原有画面基础上做原位只换产品替换（其余一切像素保持不变）：${imgAngleLock}；严格锁定{{IMG1}}原有的拍摄机位、视角、景别、焦距、光圈浅景深、自然光线、构图角度与全部背景环境完全不变（严禁照搬${prodImgTokens}的背景或手部）；综合参考${prodImgTokens}共同展示的同一款手机壳实拍外观（严格 1:1 对齐对应视角的开孔/包边轮廓、按键、材质纹理与真实色泽，${isMagSafeLive ? '含 MagSafe 磁吸环' : '无磁吸环背板，严禁凭空新增磁吸环'}，严禁凭空臆造多余装饰或结构），按{{IMG1}}原产品的透视角度、比例与自然光影无缝原位替换；若{{IMG1}}有人物手部，严格保持原手型、肤色、握持姿势以及手上的全部饰品（手链/戒指/手表）与美甲款式完全不变（严禁换手、改美甲或增删饰品），严禁添加任何文字水印。`
              : `在{{IMG1}}原有画面基础上做原位只换产品替换（其余一切像素保持不变）：${imgAngleLock}；严格锁定{{IMG1}}原有的拍摄机位、视角、景别、焦距、光圈浅景深、自然光线、构图角度与全部背景环境完全不变（严禁照搬{{IMG2}}的背景或手部）；仅提取{{IMG2}}中的手机壳主体外观（${isMagSafeLive ? '含 MagSafe 磁吸环' : '无磁吸环背板，严禁凭空新增磁吸环'}），按{{IMG1}}原产品的透视角度、比例与自然光影无缝原位替换；若{{IMG1}}有人物手部，严格保持原手型、肤色、握持姿势以及手上的全部饰品（手链/戒指/手表）与美甲款式完全不变（严禁换手、改美甲或增删饰品），严禁添加任何文字水印。`)
            : (liveEditMode === 'hand_only'
              ? `精准换手模（只替换图中出现的手部，其他像素完全不变）：将主参考图中出现的人物手部无缝替换为第二张参考图中的手模手型、肤色、美甲款式与手部饰品，严格贴合原图手部握持角度与手指位置（不穿帮、不多指少指）；严格锁死原图产品主体（${isMagSafeLive ? '含 MagSafe 磁吸环' : '无磁吸环背板'}）、手机屏幕内容、所有背景环境与光影透视完全不变，严禁重绘背景或产品、严禁添加文字水印。`
              : buildBackgroundRefPrompt({
                carrier: 'note',
                aspectRatio: '3:4 竖版',
                isMagSafe: isMagSafeLive,
                hasHand: null,
                imageEditMode: 'bg_only',
                headline: '',
                subline: '',
                overlayCopy: '',
                imageType: '复刻实拍图',
                isPureSceneRef: liveEditMode === 'bg_only',
                negativeKeywords: negWords,
              }));
          const repAspect = String(refs.aspectRatio || '3:4').trim() || '3:4';
          const imgRes = await runSingleJimengImage({
            task,
            item: { ...plan.items[0], imagePrompt: repPrompt, overlayCopy: '', overlayLines: [], coverStyle: 'clean' },
            baseImagePath: imgBasePath,
            backgroundRefImagePath: imgBgPath,
            extraRefImagePaths: extraProdRefPaths,
            outputFilename: outImgName,
            outputPath: outImgPath,
            selectors,
            started,
            draftForFallback: { ...plan, contentType: 'note' },
            aspectRatio: repAspect,
            imageEditMode: 'bg_only',
            productSwapMode: liveEditMode === 'product_only',
            skipBackgroundRef: !imgBgPath,
          });
          if (cancelledTasks.has(task.taskId)) return;
          if (!imgRes || !imgRes.ok) return;
          finalImages.push(outImgName);
          const slideObj = { image: outImgName, video: '', pvtZip: '', isLive: false };
          liveMediaPrebuilt.push(slideObj);
          doneSlidesMap[String(li)] = slideObj;
          continue;
        }

        const vidName = `live_rep_${tsTag}.mov`;
        const zipName = `live_rep_${tsTag}.pvt.zip`;
        const covName = `gen_live_rep_${tsTag}.jpg`;
        const covPath = path.join(store.uploadsDir, covName);
        const resumeForThisSlide = (pendingCk && Number(pendingCk.slideIndex) === li && pendingCk.historyId)
          ? String(pendingCk.historyId)
          : '';
        const liveRes = await runAiLivePhoto({
          task,
          profile,
          baseImagePath: caseImgPath || prodRefPath,
          sourceVideoPath: caseVidPath,
          productRefImagePath: prodRefPath,
          productRefImagePaths: prodRefPaths,
          caseViewSide: slideCaseViewSide,
          handRefImagePath: handRefPath,
          backgroundRefImagePath: bgRefPath,
          liveReplicateEditMode: liveEditMode,
          overlayText: slideOverlayText,
          isMagSafe: isMagSafeLive,
          outputVideoPath: path.join(store.uploadsDir, vidName),
          outputPvtZipPath: path.join(store.uploadsDir, zipName),
          outputCoverImagePath: covPath,
          jimengVideoModel: liveModelSel,
          resolution: liveResSel,
          enableUnlimited: liveUnlimitedSel,
          resumeHistoryId: resumeForThisSlide,
          pollTimeoutMs: resumeForThisSlide ? 10000 : 120000,
          selectors,
          started,
          customMotion: String(refs.liveMotionPrompt || '').trim(),
          negativeKeywords: negWords,
          fallbackPreset: presets[li % presets.length],
          allowFreeFallback: false,
          slideIndexForCheckpoint: li,
        });
        if (cancelledTasks.has(task.taskId)) return;
        if (liveRes && liveRes.queued && liveRes.historyId) {
          const freshCk = ((store.read().tasks || []).find((x) => x.taskId === task.taskId)?.checkpoints) || existingCheckpoints;
          const prevPollCnt = Number(pendingCk?.pollCount || 0);
          const nextPollCnt = prevPollCnt + 1;
          const queuedAt = Number(pendingCk?.queuedAt || Date.now());
          const nextDelaySec = Math.round(computePendingPollDelayMs(queuedAt) / 1000);
          updateTaskState(task.taskId, {
            status: 'running',
            checkpoints: {
              ...freshCk,
              completedLiveSlides: doneSlidesMap,
              failedLiveSlides: failedSlidesMap,
              pendingLiveVideo: {
                historyId: liveRes.historyId,
                slideIndex: li,
                queuedAt,
                pollCount: nextPollCnt,
                lastPollAt: Date.now(),
              },
            },
          });
          if (nextPollCnt === 1 || nextPollCnt % 5 === 0) {
            const waitMin = Math.max(1, Math.round((Date.now() - queuedAt) / 60000));
            appendLog(
              task.taskId,
              nextPollCnt === 1
                ? `即梦排队渲染中（任务 ID ${liveRes.historyId}），已转入后台定时轮询拉取（每 ${nextDelaySec}s 检查一次），可关闭窗口，生成完成后自动封装实况图并推入发布台`
                : `后台轮询中（已排队约 ${waitMin} 分钟 · 第 ${nextPollCnt} 次检查 · 任务 ID ${liveRes.historyId}），即梦仍在生成，继续等待…`,
              2,
            );
          }
          schedulePendingVideoPoll(task.taskId);
          return;
        }
        if (!liveRes || !liveRes.ok) {
          clearPendingVideoTimer(task.taskId);
          const failReason = (liveRes && liveRes.reason) || '即梦 AI 实况图编辑失败';
          const isJimengCancelled = Boolean(
            (liveRes && liveRes.code === 'VIDEO_GEN_CANCELLED')
            || /fail_code=7000000|生成已取消|即梦生成已取消/.test(failReason),
          );
          if (isJimengCancelled) {
            updateTaskState(task.taskId, {
              status: 'failed',
              error: '即梦已取消生成',
              checkpoints: {
                ...existingCheckpoints,
                waitingInLiveQueue: null,
                completedLiveSlides: doneSlidesMap,
                failedLiveSlides: failedSlidesMap,
                pendingLiveVideo: null,
                rateLimitRetry: null,
              },
              elapsedMs: Date.now() - started,
            });
            appendLog(task.taskId, `第 ${li + 1} 张在即梦端已取消生成，已中止整批任务并释放队列：${failReason}`, 2);
            return;
          }
          const isRateLimited = Boolean((liveRes && liveRes.code === 'VIDEO_RATE_LIMITED') || /ret=1312\b/.test(failReason));
          if (isRateLimited) {
            const prevRetryCnt = Number(existingCheckpoints.rateLimitRetry?.retryCount || 0);
            const maxRetries = Number(refs.maxRateLimitRetries || 60);
            if (prevRetryCnt < maxRetries) {
              const nextRetry = prevRetryCnt + 1;
              const retryDelayMs = computeRateLimitRetryDelayMs(nextRetry, refs.rateLimitRetryDelayMs);
              updateTaskState(task.taskId, {
                status: 'running',
                error: '',
                checkpoints: {
                  ...existingCheckpoints,
                  completedLiveSlides: doneSlidesMap,
                  failedLiveSlides: failedSlidesMap,
                  pendingLiveVideo: null,
                  rateLimitRetry: {
                    retryCount: nextRetry,
                    slideIndex: li,
                    nextRetryAt: Date.now() + retryDelayMs,
                    reason: failReason,
                  },
                },
              });
              appendLog(task.taskId, `第 ${li + 1} 张遇即梦并发通道繁忙（ret=1312 · 第 ${nextRetry}/${maxRetries} 次退避），${Math.round(retryDelayMs / 1000)}s 后自动重试…`, 2);
              scheduleRateLimitRetry(task.taskId, retryDelayMs);
              return;
            }
          }
          if (liveRes && liveRes.code === 'WAITING_AUTH') {
            updateTaskState(task.taskId, {
              status: 'waiting_auth',
              error: failReason,
              authInfo: liveRes.authInfo || { site: 'jimeng', authUrl: 'https://jimeng.jianying.com/ai-tool/home', qrDetected: Boolean(liveRes.authImage), authImage: liveRes.authImage || '' },
              checkpoints: {
                ...existingCheckpoints,
                completedLiveSlides: doneSlidesMap,
                failedLiveSlides: failedSlidesMap,
                pendingLiveVideo: null,
              },
              elapsedMs: Date.now() - started,
            });
            appendLog(task.taskId, `实况图复刻暂停等待即梦登录：${failReason}`, 2);
            return;
          }
          // 单张失败不中断整批任务：保留该张原视频/原图，继续处理其余勾选张；只要至少 1 张成功即推入发布台
          failedSlidesMap[String(li)] = failReason;
          updateTaskState(task.taskId, {
            checkpoints: {
              ...existingCheckpoints,
              completedLiveSlides: doneSlidesMap,
              failedLiveSlides: failedSlidesMap,
              pendingLiveVideo: null,
            },
          });
          appendLog(task.taskId, `第 ${li + 1} 张实况复刻失败，已保留原视频继续处理其余张：${failReason}`, 2);
          if (caseImgName) {
            finalImages.push(caseImgName);
            liveMediaPrebuilt.push({
              image: caseImgName,
              video: cs.video || '',
              pvtZip: cs.pvtZip || '',
              isLive: Boolean(cs.video),
            });
          }
          continue;
        }
        const outImg = (fs.existsSync(covPath) ? covName : (caseImgName || prodImgName));
        if (outImg) finalImages.push(outImg);
        const slideObj = { image: outImg, video: vidName, pvtZip: zipName, isLive: true, viewSide: slideCaseViewSide, slideIndex: li };
        liveMediaPrebuilt.push(slideObj);
        doneSlidesMap[String(li)] = slideObj;
        // 每完成 1 张立即持久化断点，避免后续失败或重启丢失已生成视频
        updateTaskState(task.taskId, {
          checkpoints: {
            ...existingCheckpoints,
            completedLiveSlides: doneSlidesMap,
            failedLiveSlides: failedSlidesMap,
            pendingLiveVideo: (pendingCk && Number(pendingCk.slideIndex) === li) ? null : (existingCheckpoints.pendingLiveVideo || null),
          },
        });
      }
      clearPendingVideoTimer(task.taskId);
      const editedCnt = liveMediaPrebuilt.filter((m) => (m.video && m.video.startsWith('live_rep_')) || (m.image && m.image.startsWith('gen_rep_img_'))).length;
      const failedEntries = Object.entries(failedSlidesMap);
      if (repOutputMode === 'live' && checkedCount > 0 && editedCnt === 0 && failedEntries.length > 0) {
        const firstFailReason = String(failedEntries[0][1] || '即梦 AI 实况图编辑失败');
        updateTaskState(task.taskId, {
          status: 'failed',
          error: firstFailReason,
          checkpoints: {
            ...existingCheckpoints,
            pendingLiveVideo: null,
            completedLiveSlides: doneSlidesMap,
            failedLiveSlides: failedSlidesMap,
          },
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `实况图复刻失败（勾选 ${checkedCount} 张全部失败）：${firstFailReason}`, 2);
        return;
      }
      if (existingCheckpoints.pendingLiveVideo || failedEntries.length > 0 || Object.keys(doneSlidesMap).length > 0) {
        updateTaskState(task.taskId, {
          checkpoints: {
            ...existingCheckpoints,
            pendingLiveVideo: null,
            completedLiveSlides: doneSlidesMap,
            failedLiveSlides: failedSlidesMap,
          },
        });
      }
      if (failedEntries.length > 0) {
        const failedLabels = failedEntries.map(([idx]) => `第${Number(idx) + 1}张`).join('、');
        lastModeTag = repOutputMode === 'live'
          ? `实况复刻(${editActionLabel}) · 成功${editedCnt}张·失败${failedEntries.length}张保留原视频`
          : `图片复刻(${editActionLabel}) · ${editedCnt}张`;
        appendLog(task.taskId, `图文复刻完成（成功 ${editedCnt} 张，${failedLabels}失败已保留原视频 · 共 ${finalImages.length} 张 · 可在发布台点「复刻」继续补齐）`, 2);
      } else {
        lastModeTag = repOutputMode === 'live'
          ? `实况复刻(${editActionLabel}) · ${editedCnt}张4s·${liveResSel}`
          : `图片复刻(${editActionLabel}) · ${editedCnt}张`;
        appendLog(task.taskId, `图文复刻完成（已处理 ${editedCnt} 张 · 共 ${finalImages.length} 张 · 原文案保留不变）`, 2);
      }
    } else if (imageMode === 'reuse_set') {
      const rawReuse = sourceMains.length >= 3 ? sourceMains.slice(0, 9) : pickedSources.slice(0, 9);
      finalImages = [];
      let trimmedCnt = 0;
      for (let ri = 0; ri < rawReuse.length; ri += 1) {
        const fn = rawReuse[ri];
        if (needsCornerWmTrim(fn)) {
          const bp = store.resolveMediaFile(fn);
          const outName = `gen_note_clean_${Date.now().toString(36)}_${ri + 1}.png`;
          const outPath = path.join(store.uploadsDir, outName);
          const tr = bp
            ? await runLocalTextOverlay({ baseImagePath: bp, outputPath: outPath, headline: '', subline: '', aspectRatio: '3:4', coverStyle: 'clean', stripCornerWatermark: true })
            : null;
          if (tr && tr.ok && tr.trimmedWatermark && fs.existsSync(outPath)) {
            finalImages.push(outName);
            trimmedCnt += 1;
            continue;
          }
        }
        finalImages.push(fn);
      }
      const pickedSetObj = refs.sourceImageSetId && Array.isArray(profile.imageSets)
        ? profile.imageSets.find((s) => s && s.id === refs.sourceImageSetId)
        : (Array.isArray(profile.imageSets) ? profile.imageSets[0] : null);
      appendLog(task.taskId, `复用商品套图${pickedSetObj?.name ? `「${pickedSetObj.name}」` : ''} ${finalImages.length} 张（0 积分消耗${trimmedCnt > 0 ? ` · 已自动去角标并刷新指纹 ${trimmedCnt} 张` : ''}），跳过生图直接组装图文`, 2);
    } else if (imageMode === 'cover_only' && !isAiScrapbookRequested) {
      store.ensureDirs();
      const checkpoints = { ...(task.checkpoints || {}) };
      const item = plan.items[0];
      const useBgRef = isBgReplaceMode(imageEditMode);
      const productSceneRef = useBgRef ? resolveProductSceneRef(state, profile, refs) : null;
      const isMagSafeNote = Boolean(plan.items[0]?.imagePrompt?.includes('MagSafe 磁吸环'));
      let coverOut = '';
      if (checkpoints.note_cover && typeof checkpoints.note_cover === 'string' && checkpoints.note_cover.startsWith('gen_') && store.resolveMediaFile(checkpoints.note_cover)) {
        coverOut = checkpoints.note_cover;
        lastModeTag = '断点复用已生成封面';
        appendLog(task.taskId, `断点复用已生成 3:4 封面（${coverOut}）`, 2);
      } else {
        const baseImagePath = (chosenPad && chosenPad.filePath) || item.filePath || store.resolveMediaFile(sourceMains[0] || '001.jpg');
        const coverOrigFilename = (chosenPad && chosenPad.filename) || item.sourceFilename || sourceMains[0] || '001.jpg';
        const outputFilename = `gen_note_cover_${Date.now().toString(36)}.png`;
        const outputPath = path.join(store.uploadsDir, outputFilename);
        const coverSubline = hasExplicitCoverParam
          ? ''
          : (selectedCopyPack?.product_card?.main_image_copy?.subline || '');
        const customFinalCover = resolveCustomFinalPrompt(task);
        const effectiveCoverStyle0 = String(
          refs.coverStyle
          || selectedVariant?.graphicNote?.coverStyle
          || selectedScene?.coverStyle
          || '',
        ).trim();
        const effectiveTierRows0 = (Array.isArray(refs.tierRows) && refs.tierRows.length > 0)
          ? refs.tierRows
          : (Array.isArray(selectedVariant?.graphicNote?.tierRows) ? selectedVariant.graphicNote.tierRows : []);
        const isCleanCover0 = effectiveCoverStyle0 === 'clean';
        const hasCoverText = !isCleanCover0 && Boolean(
          String(item?.overlayCopy || '').trim()
          || String(coverSubline || '').trim()
          || customFinalCover
          || effectiveCoverStyle0 === 'tier_list'
          || effectiveCoverStyle0 === 'scrapbook',
        );
        const totalExpectedSlides0 = Math.max(1, Math.min(9, pickedSources.length || sourceMains.length || 1));
        const sbCoverPack = effectiveCoverStyle0 === 'scrapbook'
          ? buildScrapbookSlidePack({
            profile,
            headline: String(item?.overlayCopy || '').split('\n')[0] || '',
            subline: String(item?.overlayCopy || '').split('\n')[1] || coverSubline || '',
            title: String(refs.customTitle || '').trim() || plan.title,
            body: String(refs.customBody || '').trim() || plan.body,
            sellingPoint: noteLoop.sellingPoint,
            slideCopies: Array.isArray(refs.customSlideCopies) && refs.customSlideCopies.length > 0
              ? refs.customSlideCopies
              : (Array.isArray(selectedVariant?.graphicNote?.slideCopies) ? selectedVariant.graphicNote.slideCopies : []),
            totalSlides: totalExpectedSlides0,
          })
          : null;
        if (!useBgRef && !hasCoverText) {
          if (needsCornerWmTrim(coverOrigFilename) && baseImagePath) {
            const trimRes = await runLocalTextOverlay({
              baseImagePath,
              outputPath,
              headline: '',
              subline: '',
              aspectRatio: '3:4',
              coverStyle: 'clean',
              stripCornerWatermark: true,
            });
            if (trimRes && trimRes.ok && fs.existsSync(outputPath)) {
              coverOut = outputFilename;
              lastModeTag = '纯图无字 · 裁角标 (0积分)';
              appendLog(task.taskId, `纯图封面自动裁除竞品角标完成（${coverOut}，0 积分）`, 2);
            } else {
              coverOut = coverOrigFilename;
              lastModeTag = '直用原图 (0积分)';
              appendLog(task.taskId, `封面既未改背景也无封面文案，跳过即梦直用原图（${coverOut}，0 积分）`, 2);
            }
          } else {
            coverOut = coverOrigFilename;
            lastModeTag = isCleanCover0 ? '纯图无字 · 直用原图 (0积分)' : '直用原图 (0积分)';
            appendLog(task.taskId, `封面${isCleanCover0 ? '为纯图无字模式且未改背景' : '既未改背景也无封面文案'}，跳过即梦直用原图（${coverOut}，0 积分）`, 2);
          }
        } else {
          const coverBgMode = isCleanCover0 ? 'bg_only' : imageEditMode;
          const effectiveItem = productSceneRef
            ? {
              ...item,
              ...(isCleanCover0 ? { overlayCopy: '', overlayLines: [] } : {}),
              imagePrompt: buildBackgroundRefPrompt({
                carrier: 'note',
                aspectRatio: '3:4 竖版',
                isMagSafe: isMagSafeNote,
                hasHand: null,
                imageEditMode: coverBgMode,
                headline: isCleanCover0 ? '' : item.overlayCopy,
                subline: isCleanCover0 ? '' : coverSubline,
                overlayCopy: isCleanCover0 ? '' : item.overlayCopy,
                imageType: item.imageType,
                isPureSceneRef: true,
                negativeKeywords: negWords,
              }),
            }
            : (isCleanCover0 ? { ...item, overlayCopy: '', overlayLines: [] } : item);
          appendLog(
            task.taskId,
            `正在按主题生成 3:4 图文封面（垫图：${chosenPad ? chosenPad.filename : sourceMains[0]}${productSceneRef ? ` · 参考场景图「${productSceneRef.scene}」` : ''}）…`,
            2,
          );
          const sb0 = sbCoverPack ? sbCoverPack[0] : null;
          const res = await runSingleJimengImage({
            task,
            item: {
              ...effectiveItem,
              ...(sb0 ? { overlayLines: [sb0.headline, sb0.subline].filter(Boolean), slideIndex: 0, totalSlides: totalExpectedSlides0, slideRole: 'cover', callouts: sb0.callouts || null } : {}),
              coverStyle: effectiveCoverStyle0 || effectiveItem?.coverStyle || '',
              tierRows: effectiveTierRows0,
            },
            baseImagePath,
            backgroundRefImagePath: productSceneRef ? productSceneRef.filePath : '',
            outputFilename,
            outputPath,
            selectors,
            started,
            aspectRatio: '3:4',
            draftForFallback: { ...plan, imagePrompt: effectiveItem.imagePrompt, slotIndex: 0, contentType: 'note' },
          });
          if (!res.ok) return;
          lastModeTag = effectiveCoverStyle0 === 'scrapbook' ? `${res.modeTag} · 手账整套` : `${res.modeTag} · 仅生成封面`;
          coverOut = outputFilename;
          checkpoints.note_cover = outputFilename;
          updateTaskState(task.taskId, { checkpoints });
          jimengMetaCache = { data: null, fetchedAt: 0 };
        }
      }
      // Preserve remaining untouched original images (if inner slides have explicit short overlay copies or scrapbook full-set style in copy_only mode, apply 0-credit local pixel overlay!)
      const remaining = [];
      let skippedPicked = false;
      const innerCopiesSrc = Array.isArray(refs.customSlideCopies) && refs.customSlideCopies.length > 1
        ? refs.customSlideCopies
        : (Array.isArray(selectedVariant?.graphicNote?.slideCopies) ? selectedVariant.graphicNote.slideCopies : []);
      const resolvedNoteCoverStyle = String(
        refs.coverStyle
        || selectedVariant?.graphicNote?.coverStyle
        || selectedScene?.coverStyle
        || 'xhs_note',
      ).trim();
      let innerIdx = 1;
      const isTierCover = resolvedNoteCoverStyle === 'tier_list';
      const isScrapbookSet = resolvedNoteCoverStyle === 'scrapbook';
      const innerOverlayStyle = isTierCover ? 'douyin_punch' : resolvedNoteCoverStyle;

      // Pre-build cohesive inner + summary slides for 'scrapbook' ('手账整套样式')
      const remainingSources = [];
      for (const fname of pickedSources) {
        if (!isTierCover && !skippedPicked && chosenPad && fname === chosenPad.filename && pickedSources.length >= 3) {
          skippedPicked = true;
          continue;
        }
        remainingSources.push(fname);
      }
      const totalFinalSlides = Math.min(9, 1 + remainingSources.length);
      const scrapbookSlides = isScrapbookSet
        ? buildScrapbookSlidePack({
          profile,
          headline: String(plan.items?.[0]?.overlayCopy || '').split('\n')[0] || '',
          subline: String(plan.items?.[0]?.overlayCopy || '').split('\n')[1] || '',
          title: String(refs.customTitle || '').trim() || plan.title,
          body: String(refs.customBody || '').trim() || plan.body,
          sellingPoint: noteLoop.sellingPoint,
          slideCopies: innerCopiesSrc,
          totalSlides: totalFinalSlides,
        })
        : null;

      for (const fname of remainingSources) {
        const sbSlide = scrapbookSlides ? scrapbookSlides[innerIdx] : null;
        const innerText = (!useBgRef && resolvedNoteCoverStyle !== 'clean')
          ? String((sbSlide && sbSlide.headline) || innerCopiesSrc[innerIdx] || '').trim()
          : '';
        const shouldTrimInner = needsCornerWmTrim(fname);
        if (innerText || shouldTrimInner || (isScrapbookSet && !useBgRef && sbSlide)) {
          const innerBasePath = store.resolveMediaFile(fname);
          const innerOutName = `gen_note_sl_${Date.now().toString(36)}_${innerIdx + 1}.png`;
          const innerOutPath = path.join(store.uploadsDir, innerOutName);
          const innerRes = innerBasePath
            ? await runLocalTextOverlay({
              baseImagePath: innerBasePath,
              outputPath: innerOutPath,
              headline: innerText,
              subline: sbSlide ? (sbSlide.subline || '') : '',
              aspectRatio: '3:4',
              coverStyle: (innerText || isScrapbookSet) ? innerOverlayStyle : 'clean',
              stripCornerWatermark: shouldTrimInner,
              slideIndex: innerIdx,
              totalSlides: totalFinalSlides,
              slideRole: sbSlide ? (sbSlide.slideRole || '') : '',
              summaryItems: sbSlide ? sbSlide.summaryItems : null,
              callouts: sbSlide ? sbSlide.callouts : null,
            })
            : null;
          if (innerRes && innerRes.ok && fs.existsSync(innerOutPath)) {
            remaining.push(innerOutName);
            if (innerText || isScrapbookSet) {
              appendLog(
                task.taskId,
                `第 ${innerIdx + 1}/${totalFinalSlides} 张本地无损贴字完成（0积分 · ${isScrapbookSet ? `手账/${sbSlide?.slideRole || '内页'}` : innerOverlayStyle}）：「${innerText}」`,
                2,
              );
            }
            innerIdx += 1;
            continue;
          }
        }
        remaining.push(fname);
        innerIdx += 1;
      }
      finalImages = [coverOut, ...remaining];
      for (const fallbackImg of sourceMains) {
        if (finalImages.length >= 3) break;
        finalImages.push(fallbackImg);
      }
      finalImages = finalImages.slice(0, 9);
      appendLog(task.taskId, `封面已生成（${coverOut}），其余 ${finalImages.length - 1} 张沿用原商品套图`, 2);
    } else {
      store.ensureDirs();
      const checkpoints = { ...(task.checkpoints || {}) };
      const useBgRefChain = isBgReplaceMode(imageEditMode);
      const isMagSafeNote = Boolean(plan.items[0]?.imagePrompt?.includes('MagSafe 磁吸环'));
      const productSceneRef = useBgRefChain ? resolveProductSceneRef(state, profile, refs) : null;
      if (productSceneRef) {
        appendLog(task.taskId, `已锁定关联产品使用场景图「${productSceneRef.scene}」（${productSceneRef.image}）作为整组配图背景参考`, 1);
      }
      let anchorBgRefPath = productSceneRef
        ? productSceneRef.filePath
        : ((useBgRefChain && checkpoints.note_bg_ref_img) ? (store.resolveMediaFile(checkpoints.note_bg_ref_img) || '') : '');
      const coverSubline = hasExplicitCoverParam
        ? ''
        : (selectedCopyPack?.product_card?.main_image_copy?.subline || '');
      const resolvedAllCoverStyle = String(
        refs.coverStyle
        || selectedVariant?.graphicNote?.coverStyle
        || selectedScene?.coverStyle
        || 'xhs_note',
      ).trim();
      const isCleanAll = resolvedAllCoverStyle === 'clean';
      const isAiScrapbookAll = resolvedAllCoverStyle === 'scrapbook' && refs.textRenderEngine === 'jimeng';
      const customSpecsArr = Array.isArray(refs.customSlideSpecs) ? refs.customSlideSpecs : [];
      const allScrapbookPack = resolvedAllCoverStyle === 'scrapbook'
        ? buildScrapbookSlidePack({
          profile,
          headline: String(plan.items?.[0]?.overlayCopy || '').split('\n')[0] || '',
          subline: String(plan.items?.[0]?.overlayCopy || '').split('\n')[1] || coverSubline || '',
          title: String(refs.customTitle || '').trim() || plan.title,
          body: String(refs.customBody || '').trim() || plan.body,
          sellingPoint: noteLoop.sellingPoint,
          slideCopies: Array.isArray(refs.customSlideCopies) && refs.customSlideCopies.length > 0
            ? refs.customSlideCopies
            : (Array.isArray(selectedVariant?.graphicNote?.slideCopies) ? selectedVariant.graphicNote.slideCopies : plan.items.map((it) => it?.overlayCopy || '')),
          totalSlides: plan.items.length,
        })
        : null;
      let lastSelectorFail = null;
      let generatedNoteCount = 0;
      let skippedNoteCount = 0;
      for (let i = 0; i < plan.items.length; i += 1) {
        const item = plan.items[i];
        const sbAllSlot = allScrapbookPack ? allScrapbookPack[i] : null;
        const cpKey = `note_img_${i}`;
        const existingOut = checkpoints[cpKey];
        if (existingOut && typeof existingOut === 'string' && existingOut.startsWith('gen_') && store.resolveMediaFile(existingOut)) {
          finalImages.push(existingOut);
          generatedNoteCount += 1;
          if (useBgRefChain && !anchorBgRefPath) {
            anchorBgRefPath = store.resolveMediaFile(existingOut) || '';
          }
          appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 断点复用已生成「${item.imageType}」(${existingOut})`, 2);
          continue;
        }
        const fallbackOrig = item.sourceFilename || sourceMains[i] || sourceMains[0] || '001.jpg';
        const baseImagePath = item.filePath || store.resolveMediaFile(fallbackOrig);
        const outputFilename = `gen_note_${Date.now().toString(36)}_${i + 1}.png`;
        const outputPath = path.join(store.uploadsDir, outputFilename);
        const slotBgRefPath = ((useBgRefChain || isAiScrapbookAll) && anchorBgRefPath) ? anchorBgRefPath : '';
        const customFinalNote = i === 0 ? resolveCustomFinalPrompt(task) : '';
        const hasNoteSlotText = !isCleanAll && Boolean(
          String(item.overlayCopy || '').trim()
          || (i === 0 && String(coverSubline || '').trim())
          || customFinalNote
          || Boolean(sbAllSlot),
        );
        if (!useBgRefChain && !isAiScrapbookAll && !hasNoteSlotText) {
          finalImages.push(fallbackOrig);
          skippedNoteCount += 1;
          appendLog(
            task.taskId,
            `[${i + 1}/${plan.items.length}] 「${item.imageType}」${isCleanAll ? '纯图无字模式且未改背景' : '既未改背景也无配图文案'}，跳过即梦直用原图（${fallbackOrig}，0 积分）`,
            2,
          );
          continue;
        }
        const slotBgMode = isCleanAll ? 'bg_only' : imageEditMode;
        const customSlideSpecNow = String(customSpecsArr[i] || (sbAllSlot && sbAllSlot.slideSpec) || '').trim();
        const effectiveItemBase = isAiScrapbookAll
          ? {
            ...item,
            coverStyle: 'scrapbook',
            imagePrompt: buildRedCrowJimengPrompt({
              slideSpec: customSlideSpecNow,
              unifiedStyle: REDCROW_UNIFIED_SCRAPBOOK_STYLE,
              isMagSafe: isMagSafeNote,
              hasHand: null,
              isFirstSlide: i === 0,
              hasAnchorBgRef: Boolean(slotBgRefPath),
              isPureSceneRef: Boolean(productSceneRef && slotBgRefPath === productSceneRef.filePath),
              aspectRatio: '3:4 竖版',
              negativeKeywords: negWords,
            }),
          }
          : (customFinalNote
            ? { ...item, imagePrompt: customFinalNote }
            : (slotBgRefPath
              ? {
                ...item,
                ...(isCleanAll ? { overlayCopy: '', overlayLines: [], coverStyle: 'clean' } : {}),
                imagePrompt: buildBackgroundRefPrompt({
                  carrier: 'note',
                  aspectRatio: '3:4 竖版',
                  isMagSafe: isMagSafeNote,
                  hasHand: null,
                  imageEditMode: slotBgMode,
                  headline: isCleanAll ? '' : (i === 0 ? item.overlayCopy : ''),
                  subline: isCleanAll ? '' : (i === 0 ? coverSubline : ''),
                  overlayCopy: isCleanAll ? '' : item.overlayCopy,
                  imageType: item.imageType,
                  isPureSceneRef: Boolean(productSceneRef),
                  negativeKeywords: negWords,
                }),
              }
              : (isCleanAll ? { ...item, overlayCopy: '', overlayLines: [], coverStyle: 'clean' } : item)));
        const effectiveItem = sbAllSlot
          ? {
            ...effectiveItemBase,
            coverStyle: 'scrapbook',
            overlayLines: [sbAllSlot.headline, sbAllSlot.subline].filter(Boolean),
            slideIndex: i,
            totalSlides: plan.items.length,
            slideRole: sbAllSlot.slideRole || '',
            summaryItems: sbAllSlot.summaryItems || null,
            callouts: sbAllSlot.callouts || null,
          }
          : effectiveItemBase;
        appendLog(
          task.taskId,
          `[${i + 1}/${plan.items.length}] 正在生成 3:4「${item.imageType}」${slotBgRefPath ? (productSceneRef ? `（参考场景图：${productSceneRef.scene}）` : '（复用首图背景参考）') : ''}…`,
          2,
        );
        const res = await runSingleJimengImage({
          task,
          item: effectiveItem,
          baseImagePath,
          backgroundRefImagePath: slotBgRefPath,
          outputFilename,
          outputPath,
          selectors,
          started,
          aspectRatio: '3:4',
          allowPartialFailure: plan.items.length > 1,
          draftForFallback: { ...plan, imagePrompt: effectiveItem.imagePrompt, slotIndex: i, contentType: 'note' },
        });
        if (!res.ok) {
          if (res.halt) return;
          const failReason = res.reason || '生图失败';
          // 失败槽位原位沿用原图，避免空缺或顺位错位
          finalImages.push(fallbackOrig);
          failedNoteSlots.push({
            slotIndex: i,
            imageType: item.imageType,
            sourceFilename: fallbackOrig,
            code: res.code || 'CONTENT_REJECTED',
            reason: failReason,
          });
          if (res.code !== 'CONTENT_REJECTED') {
            lastSelectorFail = { res, item: effectiveItem, baseImagePath, outputFilename, slotIndex: i };
          }
          appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 第 ${i + 1} 张「${item.imageType}」生成失败，已原位沿用原图（${fallbackOrig}）：${failReason}`, 2);
          continue;
        }
        lastModeTag = res.modeTag;
        finalImages.push(outputFilename);
        generatedNoteCount += 1;
        checkpoints[cpKey] = outputFilename;
        if ((useBgRefChain || isAiScrapbookAll) && !anchorBgRefPath) {
          anchorBgRefPath = outputPath;
          checkpoints.note_bg_ref_img = outputFilename;
        }
        updateTaskState(task.taskId, { checkpoints });
        appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 已完成「${item.imageType}」（${lastModeTag}）`, 2);
      }
      jimengMetaCache = { data: null, fetchedAt: 0 };

      if (generatedNoteCount === 0 && (failedNoteSlots.length > 0 || skippedNoteCount === 0)) {
        const failLines = failedNoteSlots.map((f) => ({
          label: `第 ${f.slotIndex + 1} 张「${f.imageType}」`,
          status: `生成失败：${f.reason}`,
          ok: false,
        }));
        const allSelectorErr = failedNoteSlots.length > 0 && failedNoteSlots.every((f) => f.code !== 'CONTENT_REJECTED') && lastSelectorFail;
        if (allSelectorErr) {
          updateTaskState(task.taskId, {
            status: 'needs_fallback',
            runnerMode: 'agent_fallback',
            error: lastSelectorFail.res.reason,
            resultLines: failLines,
            fallbackContext: {
              site: 'jimeng',
              code: lastSelectorFail.res.code,
              stage: lastSelectorFail.res.stage,
              reason: lastSelectorFail.res.reason,
              url: lastSelectorFail.res.url || '',
              snapshot: lastSelectorFail.res.snapshot || '',
              draft: { ...plan, imagePrompt: lastSelectorFail.item.imagePrompt, slotIndex: lastSelectorFail.slotIndex, contentType: 'note' },
              baseImagePath: lastSelectorFail.baseImagePath,
              outputFilename: lastSelectorFail.outputFilename,
            },
            elapsedMs: Date.now() - started,
          });
        } else {
          updateTaskState(task.taskId, {
            status: 'failed',
            runnerMode: 'script',
            error: `全部 ${plan.items.length} 张图文配图均生成失败：${failedNoteSlots.map((f) => `图${f.slotIndex + 1}(${f.reason})`).join('；')}`,
            resultLines: failLines,
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `全部 ${plan.items.length} 张图文配图均未生成成功，任务返回失败`, 3);
        }
        return;
      }

      if (generatedNoteCount === 0 && skippedNoteCount > 0 && failedNoteSlots.length === 0) {
        lastModeTag = '直用原图 (0积分)';
      }

      if (failedNoteSlots.length > 0) {
        updateTaskState(task.taskId, {
          resultLines: failedNoteSlots.map((f) => ({
            label: `第 ${f.slotIndex + 1} 张「${f.imageType}」`,
            status: `生成失败（已沿用原图 ${f.sourceFilename}）：${f.reason}`,
            ok: false,
          })),
        });
        appendLog(
          task.taskId,
          `图文生图部分完成：成功 ${generatedNoteCount}/${plan.items.length} 张${skippedNoteCount > 0 ? `，直用原图 ${skippedNoteCount} 张（0 积分）` : ''}，失败 ${failedNoteSlots.length} 张（失败槽位已原位沿用原图，无空缺）`,
          2,
        );
      } else if (skippedNoteCount > 0) {
        appendLog(
          task.taskId,
          `图文生图完成：即梦生图 ${generatedNoteCount} 张，其余 ${skippedNoteCount} 张既未改背景也无文案已直用原图（0 积分）`,
          2,
        );
      }
    }

    const resolvedNoteSceneRef = isBgReplaceMode(imageEditMode) ? resolveProductSceneRef(state, profile, refs) : null;
    const noteCoverSrc = (Array.isArray(refs.selectedBaseImages) && refs.selectedBaseImages[0]) || (chosenPad && chosenPad.filename) || sourceMains[0] || '';
    const painCoverHit = (state.sceneLibrary || []).find((x) => x && x.assetKind === 'pain' && x.image === noteCoverSrc);
    const inferredNoteCoverRole = String(
      refs.coverRole
      || (painCoverHit ? '痛点损失' : '')
      || (profile.imageMeta && profile.imageMeta[noteCoverSrc]?.role)
      || '',
    ).trim();
    const noteSceneLibId = String(
      resolvedNoteSceneRef?.sceneLibraryId
      || (refs.sceneImageId && (state.sceneLibrary || []).some((x) => x && x.id === refs.sceneImageId && x.assetKind !== 'pain') ? refs.sceneImageId : '')
      || (painCoverHit ? painCoverHit.id : ''),
    ).trim();

    // 若开启实况图(enableLivePhoto)，支持「免费实况(0积分本地微动)」与「AI实况(红鸦同款即梦AI动态 + 原生Apple .pvt.zip封装)」
    // 复刻实况图文案例时默认走 AI 实况，支持「只改产品(product_only)」或「只改背景(bg_only)」，其他保持不变
    let generatedLiveMedia = Array.isArray(liveMediaPrebuilt) ? liveMediaPrebuilt : [];
    const wantLivePhoto = Boolean(refs.enableLivePhoto || (viralRef && viralRef.hasLivePhoto && refs.enableLivePhoto !== false));
    if (!Array.isArray(liveMediaPrebuilt) && wantLivePhoto && Array.isArray(finalImages) && finalImages.length > 0) {
      const livePhotoMode = refs.livePhotoMode === 'ai'
        ? 'ai'
        : (refs.livePhotoMode === 'free' ? 'free' : (viralRef && viralRef.hasLivePhoto ? 'ai' : 'free'));
      const liveEditMode = (refs.liveReplicateEditMode === 'product_only' || refs.liveReplicateEditMode === 'bg_only')
        ? refs.liveReplicateEditMode
        : (viralRef && viralRef.hasLivePhoto ? 'product_only' : 'natural');
      const isMagSafeLive = Boolean(plan.items[0]?.imagePrompt?.includes('MagSafe 磁吸环'));
      const presets = ['breathe', 'zoom_in', 'drift_right'];
      const aiCoverOnlyLive = livePhotoMode === 'ai' && imageMode === 'cover_only';
      const targetLiveCount = aiCoverOnlyLive ? Math.min(1, finalImages.length) : finalImages.length;
      appendLog(
        task.taskId,
        livePhotoMode === 'ai'
          ? (aiCoverOnlyLive
            ? `仅生成封面模式：仅对封面图生成 1 张 AI 实况图（Seedance 2.0 mini · 4s · 3:4 · 480p，其余 ${Math.max(0, finalImages.length - 1)} 张沿用原图不消耗视频积分）…`
            : `正在按「AI 转 Live · ${liveEditMode === 'product_only' ? '只改产品' : (liveEditMode === 'bg_only' ? '只改背景' : '自然微动')}」生成 ${targetLiveCount} 张 Apple 实况图（Seedance 2.0 mini · 4s · 3:4 · 480p）…`)
          : `正在本地 0 积分批量生成 ${finalImages.length} 张 Apple 实况图（.mov + .pvt.zip）…`,
        2,
      );
      for (let li = 0; li < finalImages.length; li += 1) {
        const imgName = finalImages[li];
        const imgPath = store.resolveMediaFile(imgName);
        if (!imgPath || (aiCoverOnlyLive && li > 0)) {
          generatedLiveMedia.push({ image: imgName, video: '', pvtZip: '', isLive: false });
          continue;
        }
        const taskSuffix = String(task.taskId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-5) || Math.random().toString(36).slice(2, 6);
        const tsTag = `${Date.now().toString(36)}_${taskSuffix}_${li + 1}`;
        const vidName = `live_note_${tsTag}.mov`;
        const zipName = `live_note_${tsTag}.pvt.zip`;
        const liveRes = livePhotoMode === 'ai'
          ? await runAiLivePhoto({
            task,
            baseImagePath: imgPath,
            liveReplicateEditMode: liveEditMode,
            isMagSafe: isMagSafeLive,
            outputVideoPath: path.join(store.uploadsDir, vidName),
            outputPvtZipPath: path.join(store.uploadsDir, zipName),
            jimengVideoModel: String(refs.jimengVideoModel || selectors.jimeng?.defaultLiveVideoModel || 'dreamina_seedance_40_vision').trim(),
            resolution: String(refs.jimengVideoResolution || '720p').trim(),
            enableUnlimited: refs.enableUnlimited !== undefined ? Boolean(refs.enableUnlimited) : undefined,
            selectors,
            started,
            customMotion: String(refs.liveMotionPrompt || '').trim(),
            negativeKeywords: negWords,
            fallbackPreset: presets[li % presets.length],
          })
          : await runLocalLivePhoto({
            baseImagePath: imgPath,
            outputVideoPath: path.join(store.uploadsDir, vidName),
            outputPvtZipPath: path.join(store.uploadsDir, zipName),
            motionPreset: presets[li % presets.length],
          });
        if (liveRes && liveRes.ok) {
          generatedLiveMedia.push({ image: imgName, video: vidName, pvtZip: zipName, isLive: true });
        } else {
          generatedLiveMedia.push({ image: imgName, video: '', pvtZip: '', isLive: false });
        }
      }
      const okLiveCnt = generatedLiveMedia.filter((m) => m.video).length;
      if (okLiveCnt > 0) {
        lastModeTag = `${lastModeTag} · ${okLiveCnt}张${livePhotoMode === 'ai' ? 'AI实况' : '实况'}`;
        appendLog(task.taskId, `实况图生成完成（${okLiveCnt}/${targetLiveCount} 张 · ${livePhotoMode === 'ai' ? 'AI自然微动·4s·480p' : '0积分微动'} · 支持 .pvt.zip 隔空投送至 iPhone 相册）`, 2);
      }
    }

    const isAssetOnlyLiveGen = Boolean(refs.assetOnly || (refs.onlyGeneratedSlides && finalImages.length < 3));
    appendLog(
      task.taskId,
      isAssetOnlyLiveGen
        ? `本品实况素材已就绪（${finalImages.length} 条），落库素材池等待 Copy-First 自动组装实况图文`
        : `图文素材与文案就绪（${finalImages.length} 张），执行 0-Token 硬锁校验并入队今日发车`,
      3,
    );
    const saved = service.saveGeneratedNote({
      taskId: task.taskId,
      assetOnly: isAssetOnlyLiveGen,
      note: {
        baseProfileId: profile.id,
        platform: String(refs.platform || profile.platform || '').trim(),
        douyinProductId: plan.noteType === 'organic' ? '' : (profile.douyinProductId || (profile.publishStatus === 'published' ? profile.code : '')),
        noteType: plan.noteType || noteType,
        assetOnly: isAssetOnlyLiveGen,
        contentAngle: plan.contentAngle || '',
        viralRefId: viralRef?.id || refs.viralRefId || sourceNote?.viralRefId || '',
        paradigm: plan.paradigm,
        imageMode,
        aspectRatio: '3:4',
        title: isAssetOnlyLiveGen
          ? `${String(profile.shortTitle || profile.title || '本品').slice(0, 14)} · 实况素材`
          : (resolvedNoteTitle || String(refs.customTitle || '').trim() || ((isLiveCaseReplicate || refs.preserveCaseCopy) && (sourceNote?.title || viralRef?.title) ? (sourceNote?.title || viralRef?.title) : plan.title)),
        body: isAssetOnlyLiveGen
          ? ''
          : (String(refs.customBody || '').trim() || ((isLiveCaseReplicate || refs.preserveCaseCopy) && (sourceNote?.body || viralRef?.body) ? (sourceNote?.body || viralRef?.body) : plan.body)),
        funnelTier: String(refs.funnelTier || selectedScene?.funnelTier || '').trim(),
        hashtags: isAssetOnlyLiveGen
          ? []
          : (Array.isArray(refs.customHashtags) && refs.customHashtags.filter(Boolean).length > 0
            ? refs.customHashtags.filter(Boolean).slice(0, 12)
            : ((isLiveCaseReplicate || refs.preserveCaseCopy) && Array.isArray(sourceNote?.hashtags || viralRef?.hashtags) && (sourceNote?.hashtags || viralRef?.hashtags).length > 0
              ? (sourceNote?.hashtags || viralRef?.hashtags).slice(0, 12)
              : plan.hashtags)),
        images: finalImages,
        liveMedia: generatedLiveMedia,
        hasLivePhoto: generatedLiveMedia.some((m) => m.isLive || m.video),
        styleTheme: plan.styleTheme,
        backgroundScene: plan.backgroundScene || '',
        targetAudience: plan.targetAudience || audienceProfile?.coreAudience || '',
        usageScene: plan.usageScene || selectedScene?.scene || audienceProfile?.usageScenes?.[0] || '',
        sceneId: selectedScene?.id || refs.sceneId || '',
        sceneLibraryId: noteSceneLibId,
        lastGenConfig: {
          replicateOutputMode: refs.replicateOutputMode || (generatedLiveMedia.some((m) => m.isLive || m.video) ? 'live' : 'image'),
          liveReplicateEditMode: refs.liveReplicateEditMode || (noteSceneLibId ? 'bg_only' : 'product_only'),
          sceneImageId: String(refs.sceneImageId || noteSceneLibId || '').trim(),
          handImageId: String(refs.handImageId || '').trim(),
          selectedBaseImages: Array.isArray(refs.selectedBaseImages) ? refs.selectedBaseImages.slice(0, 9) : [],
          jimengVideoModel: String(refs.jimengVideoModel || selectors.jimeng?.defaultLiveVideoModel || 'dreamina_seedance_40_vision').trim(),
          jimengVideoResolution: String(refs.jimengVideoResolution || '720p').trim(),
          enableUnlimited: refs.enableUnlimited !== undefined ? Boolean(refs.enableUnlimited) : true,
          jimengModel: String(refs.jimengModel || '').trim(),
          jimengResolution: String(refs.jimengResolution || '1.5k').trim(),
          aspectRatio: String(refs.aspectRatio || '3:4').trim() || '3:4',
          coverStyle: String(refs.coverStyle || 'xhs_note').trim(),
          liveMotionPrompt: String(refs.liveMotionPrompt || '').trim(),
        },
        coverRole: inferredNoteCoverRole,
        angleTag: String(refs.angleTag || selectedScene?.angleTag || '').trim(),
        variantId: selectedVariant?.id || refs.variantId || '',
        topic: noteLoop.topic,
        sellingPoint: noteLoop.sellingPoint,
        comboKey: noteLoop.comboKey,
        parentWinnerRaceId: noteLoop.parentWinnerRaceId,
        variantAxis: noteLoop.variantAxis,
        expressionSummary: (plan.items?.[0]?.overlayCopy || plan.title || '').slice(0, 60),
      },
    });
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    notifyTaskDone(task.taskId, task.command);
    appendLog(
      task.taskId,
      isAssetOnlyLiveGen
        ? `本品实况素材入库完成（${lastModeTag}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s），已触发自动组装实况图文`
        : `带货图文生成完成（${lastModeTag}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：${saved.noteId} 已推入今日发车`,
      3,
    );
    // 实况落库后静默补打 5 维结构化标签（不阻塞任务完成，便于后续 Copy-First 大模型精准选图）
    const dshCtxForTag = getDshCtx();
    const freshLiveVideos = (Array.isArray(generatedLiveMedia) ? generatedLiveMedia : [])
      .filter((m) => m && m.video && /^live_rep_/i.test(String(m.video)))
      .slice(0, 4);
    if (dshCtxForTag && freshLiveVideos.length > 0 && typeof aiTagMediaAsset === 'function') {
      Promise.resolve().then(async () => {
        for (const lm of freshLiveVideos) {
          const medId = `med_${String(lm.video).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
          try { await aiTagMediaAsset({ id: medId }); } catch {}
        }
      }).catch(() => {});
    }
  }

  async function runSingleJimengVideo({
    task,
    baseImagePath = '',
    sourceVideoPath = '',
    backgroundRefImagePath = '',
    imageEditMode = 'copy_only',
    videoPrompt,
    durationSec = 5,
    outputFilename,
    outputPath,
    selectors,
    started,
    draftForFallback,
  }) {
    const refs = task.contextRefs || {};
    const authShot = makeAuthScreenshotTarget(task.taskId);
    const res = await runEgoScript('jimeng-video-gen.mjs', {
      taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
      selectors: selectors.jimeng,
      jimengVideoModel: refs.jimengVideoModel || selectors.jimeng?.defaultVideoModel || '',
      durationSec: Number(durationSec || 5),
      aspectRatio: '9:16',
      resolution: '720p',
      minCreditsToKeep: Number(selectors.jimeng?.minCreditsToKeep ?? 0),
      baseImagePath,
      sourceVideoPath,
      backgroundRefImagePath,
      imageEditMode: normalizeImageEditMode(imageEditMode, 'copy_only'),
      videoPrompt,
      outputPath,
      outputFilename,
      scriptTimeoutMs: Math.max(Number(selectors.jimeng?.waitTimeoutMs || 95000), 420000),
      ...authShot,
    }, (step, msg) => appendLog(task.taskId, msg, step));

    if (!res.ok) {
      if (res.code === 'WAITING_AUTH') {
        updateTaskState(task.taskId, {
          status: 'waiting_auth',
          stepIndex: 1,
          error: res.reason,
          authPrompt: buildAuthPrompt(res, selectors.jimeng?.homeUrl || 'https://jimeng.jianying.com/ai-tool/home'),
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `已暂停（0 Token，已完成断点已保留）：${res.reason}`, 1);
        return { ok: false };
      }
      if (res.code === 'INSUFFICIENT_CREDITS') {
        updateTaskState(task.taskId, {
          status: 'failed',
          runnerMode: 'script',
          error: res.reason,
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `积分风控拦截（未扣费）：${res.reason}`, 1);
        return { ok: false };
      }
      updateTaskState(task.taskId, {
        status: 'needs_fallback',
        runnerMode: 'agent_fallback',
        error: res.reason,
        fallbackContext: {
          site: 'jimeng',
          code: res.code,
          stage: res.stage,
          reason: res.reason,
          url: res.url || '',
          snapshot: res.snapshot || '',
          draft: draftForFallback,
          baseImagePath,
          sourceVideoPath,
          backgroundRefImagePath,
          imageEditMode,
          outputFilename,
        },
        elapsedMs: Date.now() - started,
      });
      appendLog(task.taskId, `即梦视频生成脚本触发自愈回退（${res.stage}）：${res.reason}`, 2);
      return { ok: false };
    }

    const modePrefix = sourceVideoPath
      ? (backgroundRefImagePath ? '即梦主图视频全能参考（换背景）' : '即梦主图视频全能参考')
      : '即梦视频';
    const modeTag = `${modePrefix} · ${res.modelName || res.model || 'Seedance'} · ${res.durationSec || durationSec}s`;
    return { ok: true, modeTag, res };
  }

  async function runRegenerateVideo(task) {
    const started = Date.now();
    const state = store.read();
    const selectors = selectorsStore.read();
    const refs = task.contextRefs || {};
    const video = (state.shortVideos || []).find((v) => v.id === refs.videoId);
    if (!video) throw new Error(`未找到待重生成的带货视频：${refs.videoId || '未知'}`);
    const profile = state.baseProfiles.find((p) => p.id === video.baseProfileId) || state.baseProfiles[0];
    const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
    const padCandidate = video.coverImage || profile?.mainImages?.[0] || '001.jpg';
    const padFilePath = store.resolveMediaFile(padCandidate);
    const imageEditMode = normalizeImageEditMode(refs.imageEditMode, 'copy_only');
    const sourceVid = resolveSourceMainVideo(profile);
    const productSceneRef = isBgReplaceMode(imageEditMode) ? resolveProductSceneRef(state, profile, refs) : null;
    const durationSec = [5, 8, 10].includes(Number(refs.durationSec || video.durationSec))
      ? Number(refs.durationSec || video.durationSec)
      : 5;

    const { copyPack: selectedCopyPack, copyAsset: selectedCopyAsset } = resolveSelectedCopy(state, refs, 'video');
    const { scene: selectedScene, variant: selectedVariant } = resolveSelectedSceneCampaign(state, profile, refs);
    const audienceProfile = await ensureProfileAudience(task.taskId, profile, negWords);
    appendLog(
      task.taskId,
      `准备原地重生成带货视频「${video.title}」（9:16 · ${durationSec}s · ${videoEditModeLabel(imageEditMode)} · ${
        sourceVid.filePath ? `基于主图视频 ${sourceVid.filename}` : `首帧垫图：${padCandidate}`
      }${productSceneRef ? ` · 参考场景图「${productSceneRef.scene}」` : ''}）`,
      0,
    );

    const plan = await planShortVideo({
      dshCtx: getDshCtx(),
      profile,
      negativeKeywords: negWords,
      userPrompt: resolveUserHintPrompt(task),
      paradigm: refs.paradigm || video.paradigm || '开箱上手',
      videoMode: 'ai_seedance',
      imageEditMode,
      hasSourceVideo: Boolean(sourceVid.filePath),
      hasBgRefImage: Boolean(productSceneRef),
      durationSec,
      audienceProfile,
      selectedCopyPack,
      selectedCopyAsset,
      selectedScene,
      selectedVariant,
    });
    appendLog(task.taskId, `视频策划完成（${plan.engine}）：${videoEditModeLabel(imageEditMode)} · ${plan.durationSec}s`, 1);

    const finalRegenVideoPrompt = resolveCustomFinalPrompt(task) || plan.videoPrompt;
    store.ensureDirs();
    const outputFilename = `gen_vid_${Date.now().toString(36)}.mp4`;
    const outputPath = path.join(store.uploadsDir, outputFilename);
    const res = await runSingleJimengVideo({
      task,
      baseImagePath: padFilePath,
      sourceVideoPath: sourceVid.filePath,
      backgroundRefImagePath: productSceneRef ? productSceneRef.filePath : '',
      imageEditMode,
      videoPrompt: finalRegenVideoPrompt,
      durationSec: plan.durationSec,
      outputFilename,
      outputPath,
      selectors,
      started,
      draftForFallback: { ...plan, videoPrompt: finalRegenVideoPrompt, contentType: 'video', videoId: video.id },
    });
    if (!res.ok) return;

    const replaced = service.replaceShortVideoFile({
      taskId: task.taskId,
      videoId: video.id,
      newVideoFile: outputFilename,
      durationSec: plan.durationSec,
      videoPrompt: finalRegenVideoPrompt,
    });
    jimengMetaCache = { data: null, fetchedAt: 0 };
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    appendLog(
      task.taskId,
      `带货视频重生成完成（${res.modeTag}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：已原地替换（旧视频 ${replaced.previousVideoFile || '无'} 可恢复）`,
      3,
    );
  }

  async function runRegenerateVideoCover(task) {
    const started = Date.now();
    const state = store.read();
    const selectors = selectorsStore.read();
    const refs = task.contextRefs || {};
    const video = (state.shortVideos || []).find((v) => v.id === refs.videoId);
    if (!video) throw new Error(`未找到待重生成封面的视频：${refs.videoId || '未知'}`);
    const profile = state.baseProfiles.find((p) => p.id === video.baseProfileId) || state.baseProfiles[0];
    const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
    const sourceMains = Array.isArray(profile?.mainImages) && profile.mainImages.length > 0
      ? profile.mainImages
      : [video.coverImage || '001.jpg'];
    const candidates = sourceMains.map((filename, index) => ({
      index,
      filename,
      filePath: store.resolveMediaFile(filename),
    }));
    const imageEditMode = normalizeImageEditMode(refs.imageEditMode, 'copy_only');
    const { copyAsset: selectedCopyAsset } = resolveSelectedCopy(state, refs, 'video');
    const { variant: selectedVariant } = resolveSelectedSceneCampaign(state, profile, {
      ...refs,
      sceneId: refs.sceneId || video.sceneId || '',
      variantId: refs.variantId || video.variantId || '',
    });
    const audienceProfile = await ensureProfileAudience(task.taskId, profile, negWords);
    const chosenPad = await pickBestPadImageForTheme({
      dshCtx: getDshCtx(),
      profile,
      candidates,
      paradigm: refs.paradigm || video.paradigm || '开箱上手',
      userPrompt: refs.customFinalPrompt ? (selectedCopyAsset?.title || video.title) : (task.prompt || selectedCopyAsset?.title || video.title),
      contentType: 'video',
      negativeKeywords: negWords,
      audienceProfile,
    });
    const productSceneRef = isBgReplaceMode(imageEditMode) ? resolveProductSceneRef(state, profile, refs) : null;
    const isMagSafeVid = /(磁吸|MagSafe)/i.test((profile?.sellingPoints || []).join(' ') + ' ' + (profile?.title || ''));
    const coverCopyInfo = resolveVideoCoverCopy({ video, profile, selectedCopyAsset, selectedVariant });
    const customFinal = resolveCustomFinalPrompt(task);
    const coverPrompt = customFinal || (productSceneRef
      ? buildBackgroundRefPrompt({
        carrier: 'video',
        aspectRatio: '9:16 竖屏',
        isMagSafe: isMagSafeVid,
        hasHand: null,
        imageEditMode,
        headline: coverCopyInfo.headline,
        subline: coverCopyInfo.subline,
        overlayCopy: coverCopyInfo.headline,
        lines: coverCopyInfo.lines,
        imageType: '视频封面',
        isPureSceneRef: true,
        negativeKeywords: negWords,
      })
      : buildVideoCoverPrompt({
        profile,
        paradigm: refs.paradigm || video.paradigm || '开箱上手',
        userPrompt: task.prompt || selectedCopyAsset?.title || video.title,
        title: selectedCopyAsset?.title || video.title,
        coverCopy: coverCopyInfo.headline,
        subline: coverCopyInfo.subline,
        audienceProfile,
        usageScene: video.usageScene || '',
        imageEditMode,
        negativeKeywords: negWords,
      }));
    appendLog(
      task.taskId,
      `准备重生成视频 9:16 封面（${imageEditModeLabel(imageEditMode)}${isCopyAddModeSimple(imageEditMode) && coverCopyInfo.headline ? ` · 封面文案「${coverCopyInfo.headline}」` : ''} · 按主题优选第 ${chosenPad.index + 1} 张 ${chosenPad.filename} 垫图${productSceneRef ? ` · 参考场景图「${productSceneRef.scene}」` : ''} · ${chosenPad.reason}）`,
      0,
    );
    store.ensureDirs();
    const outputFilename = `gen_vcover_${Date.now().toString(36)}.png`;
    const outputPath = path.join(store.uploadsDir, outputFilename);
    const coverLinesForOverlay = Array.isArray(coverCopyInfo.lines) && coverCopyInfo.lines.length > 0
      ? coverCopyInfo.lines
      : [coverCopyInfo.headline, coverCopyInfo.subline].filter(Boolean);
    const res = await runSingleJimengImage({
      task,
      item: { imagePrompt: coverPrompt, imageType: '视频封面', isCover: true, overlayLines: coverLinesForOverlay, overlayCopy: coverCopyInfo.headline },
      baseImagePath: chosenPad.filePath || store.resolveMediaFile(sourceMains[0]),
      backgroundRefImagePath: productSceneRef ? productSceneRef.filePath : '',
      outputFilename,
      outputPath,
      selectors,
      started,
      aspectRatio: '9:16',
      draftForFallback: { title: video.title, imagePrompt: coverPrompt, contentType: 'video', videoId: video.id },
    });
    if (!res.ok) return;

    const replaced = service.replaceShortVideoCover({
      taskId: task.taskId,
      videoId: video.id,
      newCoverImage: outputFilename,
    });
    jimengMetaCache = { data: null, fetchedAt: 0 };
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    appendLog(
      task.taskId,
      `视频封面重生成完成（${res.modeTag}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：原视频保持不变，旧封面 ${replaced.previousCoverImage || '无'} 可恢复`,
      3,
    );
  }

  async function runGenerateVideo(task) {
    const started = Date.now();
    const state = store.read();
    const selectors = selectorsStore.read();
    const refs = task.contextRefs || {};
    const profile = resolveGenerationProfile(state, refs.profileId);
    if (!profile) throw new Error('当前启用平台暂无可用商品档案');

    const viralRef = refs.viralRefId
      ? state.viralRefs.find((v) => v.id === refs.viralRefId)
      : (state.viralRefs.find((v) => v.contentType === 'video' && v.hasOrder)
        || state.viralRefs.find((v) => v.contentType === 'video')
        || state.viralRefs.find((v) => v.hasOrder)
        || state.viralRefs[0]
        || null);
    const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
    const paradigm = refs.paradigm || '开箱上手';
    const videoMode = refs.videoMode === 'reuse_main_video'
      ? 'reuse_main_video'
      : (refs.videoMode === 'cover_only' ? 'cover_only' : 'ai_seedance');
    const imageEditMode = normalizeImageEditMode(refs.imageEditMode, 'copy_only');
    const sourceVid = resolveSourceMainVideo(profile);
    const productSceneRef = isBgReplaceMode(imageEditMode) ? resolveProductSceneRef(state, profile, refs) : null;
    const { copyPack: selectedCopyPack, copyAsset: selectedCopyAsset } = resolveSelectedCopy(state, refs, 'video');
    const { scene: selectedScene, variant: selectedVariant } = resolveSelectedSceneCampaign(state, profile, refs);
    const skipVideoPlan = Boolean(refs.isReplicateModal || refs.skipPlanning);
    const durationSec = [4, 5, 8, 10].includes(Number(refs.durationSec)) ? Number(refs.durationSec) : (skipVideoPlan ? 4 : 5);
    const sourceMains = resolveSourceMainImages(profile, refs);
    const allCandidates = sourceMains.map((filename, index) => ({
      index,
      filename,
      filePath: store.resolveMediaFile(filename),
    }));
    if (skipVideoPlan) {
      store.ensureDirs();
      const repSlides = Array.isArray(refs.replicateSlides) ? refs.replicateSlides.filter((s) => s && (s.image || s.video)) : [];
      const pickedSlide = repSlides.find((s) => s.selected) || repSlides[0] || { image: sourceMains[0] || '001.jpg', video: sourceVid.filename || '' };
      const coverImgName = pickedSlide.image || sourceMains[0] || '001.jpg';
      const baseImgPath = store.resolveMediaFile(coverImgName) || '';
      const srcVidPath = pickedSlide.video ? (store.resolveVideoFile(pickedSlide.video) || '') : (sourceVid.filePath || '');
      const editAct = refs.liveReplicateEditMode === 'bg_only' ? 'bg_only' : (refs.liveReplicateEditMode === 'add_text' ? 'add_text' : 'product_only');
      const bgRef = editAct === 'bg_only' ? resolveProductSceneRef(state, profile, refs) : null;
      const prodRefPath = editAct === 'product_only' ? (store.resolveMediaFile(sourceMains[0] || '') || '') : '';
      const vidModel = String(refs.jimengVideoModel || selectors.jimeng?.defaultLiveVideoModel || 'dreamina_seedance_40_vision').trim();
      const vidRes = String(refs.jimengVideoResolution || '720p').trim();
      const vidUnlimited = refs.enableUnlimited !== undefined ? Boolean(refs.enableUnlimited) : /_vision$/i.test(vidModel);
      const vidPrompt = String(refs.customBody || '').trim() || buildAiLivePhotoPrompt({
        liveReplicateEditMode: editAct,
        hasSourceVideo: Boolean(srcVidPath),
        isMagSafe: /magsafe|磁吸/i.test(`${profile.title || ''} ${(profile.sellingPoints || []).join(' ')}`),
        overlayText: String((Array.isArray(refs.customSlideCopies) && refs.customSlideCopies[0]) || '').trim(),
        negativeKeywords: negWords,
      });
      const outVidName = `gen_vid_${Date.now().toString(36)}.mp4`;
      const outVidPath = path.join(store.uploadsDir, outVidName);
      appendLog(task.taskId, `复刻视频（${editAct === 'bg_only' ? '换背景' : (editAct === 'add_text' ? '加文案' : '换产品')} · ${vidModel} · ${durationSec}s · 9:16 · ${vidRes}${vidUnlimited ? ' · 0积分畅用' : ''}）…`, 2);
      const vRes = await runEgoScript('jimeng-video-gen.mjs', {
        taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
        selectors: selectors.jimeng || {},
        jimengVideoModel: vidModel,
        enableUnlimited: vidUnlimited,
        durationSec,
        aspectRatio: '9:16',
        resolution: vidRes,
        baseImagePath: baseImgPath,
        sourceVideoPath: srcVidPath,
        productRefImagePath: prodRefPath,
        backgroundRefImagePath: bgRef?.filePath || '',
        imageEditMode: editAct === 'bg_only' ? 'bg_only' : 'copy_only',
        videoPrompt: vidPrompt,
        outputPath: outVidPath,
        outputFilename: outVidName,
        scriptTimeoutMs: Math.max(Number(selectors.jimeng?.waitTimeoutMs || 95000), 420000),
      }, (step, msg) => appendLog(task.taskId, msg, step));
      if (!vRes || !vRes.ok) {
        updateTaskState(task.taskId, { status: 'failed', error: vRes?.reason || '视频生成失败', elapsedMs: Date.now() - started });
        appendLog(task.taskId, `复刻视频失败：${vRes?.reason || '未知错误'}`, 2);
        return;
      }
      const savedV = service.saveGeneratedVideo({
        taskId: task.taskId,
        video: {
          baseProfileId: profile.id,
          douyinProductId: profile.douyinProductId || (profile.publishStatus === 'published' ? profile.code : ''),
          paradigm,
          videoMode: 'ai_seedance',
          durationSec,
          aspectRatio: '9:16',
          title: String(refs.customTitle || profile.title || '复刻视频').trim(),
          body: String(refs.customBody || '').trim(),
          hashtags: Array.isArray(refs.customHashtags) ? refs.customHashtags.filter(Boolean).slice(0, 12) : [],
          videoFile: outVidName,
          coverImage: coverImgName,
          videoPrompt: vidPrompt,
        },
      });
      updateTaskState(task.taskId, {
        status: 'done',
        resultIds: [savedV.videoId, savedV.queueId],
        elapsedMs: Date.now() - started,
      });
      appendLog(task.taskId, `复刻视频完成（耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：${savedV.videoId} 已推入发布台`, 3);
      return;
    }
    // Step 3 -> Step 4: Derive & share selling-point-grounded audience anchor BEFORE picking pad image & drafting video
    const audienceProfile = await ensureProfileAudience(task.taskId, profile, negWords);
    const chosenPad = await pickBestPadImageForTheme({
      dshCtx: getDshCtx(),
      profile,
      candidates: allCandidates,
      paradigm,
      userPrompt: resolveUserHintPrompt(task) || (selectedCopyAsset ? `${selectedCopyAsset.title} ${selectedCopyAsset.cover_copy}` : ''),
      contentType: 'video',
      negativeKeywords: negWords,
      audienceProfile,
    });
    let coverImage = chosenPad.filename || sourceMains[0] || '001.jpg';

    appendLog(
      task.taskId,
      `准备生成视频：商品「${profile.shortTitle || profile.title}」 · 范式「${paradigm}」 · ${
        videoMode === 'reuse_main_video'
          ? '复用主图视频 (0积分)'
          : (videoMode === 'cover_only'
            ? `仅生成 9:16 封面（${imageEditModeLabel(imageEditMode)} · 自动优选第 ${chosenPad.index + 1} 张 ${chosenPad.filename} 垫图，沿用原主图视频）`
            : (sourceVid.filePath
              ? `基于主图视频 ${sourceVid.filename} 全能参考生成（${videoEditModeLabel(imageEditMode)}${productSceneRef ? ` · 参考场景图「${productSceneRef.scene}」` : ''} · ${durationSec}s）`
              : `即梦 9:16 图生视频（${videoEditModeLabel(imageEditMode)} · ${durationSec}s · 首帧优选第 ${chosenPad.index + 1} 张 ${chosenPad.filename}）`))
      }${selectedCopyAsset ? ` · 已选卖点文案「${selectedCopyAsset.id}: ${selectedCopyAsset.title.slice(0, 18)}」` : ''}`,
      0,
    );
    if (videoMode !== 'reuse_main_video') {
      appendLog(task.taskId, `主题选图（${chosenPad.engine}）：选用第 ${chosenPad.index + 1} 张 ${chosenPad.filename}（${chosenPad.reason}）`, 0);
    }

    const vidLoop = resolveLoopContext(state, profile, refs, selectedScene);
    const plan = await planShortVideo({
      dshCtx: getDshCtx(),
      profile,
      viralRef,
      negativeKeywords: negWords,
      complianceRedlines: vidLoop.complianceRedlines,
      userPrompt: resolveUserHintPrompt(task),
      paradigm,
      videoMode,
      imageEditMode,
      hasSourceVideo: videoMode === 'ai_seedance' && Boolean(sourceVid.filePath),
      hasBgRefImage: videoMode === 'ai_seedance' && Boolean(productSceneRef),
      durationSec,
      audienceProfile,
      selectedCopyPack,
      selectedCopyAsset,
      selectedScene,
      selectedVariant,
      variantAxis: vidLoop.variantAxis,
      parentWinner: vidLoop.parentWinner,
    });
    appendLog(
      task.taskId,
      `视频脚本策划完成（${plan.engine}，耗时 ${plan.elapsedMs}ms）：标题「${plan.title}」 · 话题 ${plan.hashtags.map((h) => `#${h}`).join(' ')}`,
      1,
    );

    let finalVideoFile = '';
    let lastModeTag = '复用主图视频 (0积分)';

    if (videoMode === 'reuse_main_video') {
      const reused = String(profile.mainVideo || '').trim();
      if (!reused || !store.resolveVideoFile(reused)) {
        throw new Error(`商品「${profile.shortTitle || profile.title}」暂无可用主图视频，请先上传主图视频或切换「图生视频」`);
      }
      finalVideoFile = reused;
      appendLog(task.taskId, `复用商品主图视频 ${finalVideoFile}（0 积分消耗），直接组装视频`, 2);
    } else if (videoMode === 'cover_only') {
      const reused = String(profile.mainVideo || '').trim();
      if (!reused || !store.resolveVideoFile(reused)) {
        throw new Error(`商品「${profile.shortTitle || profile.title}」暂无可沿用的主图视频，请先上传主图视频或切换「图生视频」`);
      }
      finalVideoFile = reused;
      store.ensureDirs();
      const checkpoints = { ...(task.checkpoints || {}) };
      if (checkpoints.video_cover && typeof checkpoints.video_cover === 'string' && checkpoints.video_cover.startsWith('gen_') && store.resolveMediaFile(checkpoints.video_cover)) {
        coverImage = checkpoints.video_cover;
        lastModeTag = '断点复用已生成封面 · 沿用主图视频';
        appendLog(task.taskId, `断点复用已生成 9:16 封面（${coverImage}），沿用原主图视频 ${finalVideoFile}`, 2);
      } else {
        const isMagSafeVid = /(磁吸|MagSafe)/i.test((profile?.sellingPoints || []).join(' ') + ' ' + (profile?.title || ''));
        const coverCopyInfo = resolveVideoCoverCopy({
          video: { coverCopy: plan.coverCopy, title: plan.title },
          profile,
          selectedCopyAsset,
          selectedVariant,
          fallbackTitle: plan.title,
        });
        const customFinalVidCover = resolveCustomFinalPrompt(task);
        const coverPrompt = customFinalVidCover || (productSceneRef
          ? buildBackgroundRefPrompt({
            carrier: 'video',
            aspectRatio: '9:16 竖屏',
            isMagSafe: isMagSafeVid,
            hasHand: null,
            imageEditMode,
            headline: coverCopyInfo.headline,
            subline: coverCopyInfo.subline || selectedCopyPack?.product_card?.main_image_copy?.subline || '',
            overlayCopy: coverCopyInfo.headline,
            lines: coverCopyInfo.lines,
            imageType: '视频封面',
            isPureSceneRef: true,
            negativeKeywords: negWords,
          })
          : buildVideoCoverPrompt({
            profile,
            paradigm: plan.paradigm,
            userPrompt: task.prompt,
            title: plan.title,
            coverCopy: coverCopyInfo.headline,
            subline: coverCopyInfo.subline || selectedCopyPack?.product_card?.main_image_copy?.subline || '',
            audienceProfile,
            usageScene: plan.usageScene,
            imageEditMode,
            negativeKeywords: negWords,
          }));
        const outputFilename = `gen_vcover_${Date.now().toString(36)}.png`;
        const outputPath = path.join(store.uploadsDir, outputFilename);
        appendLog(
          task.taskId,
          `正在按主题生成 9:16 视频封面（垫图：${chosenPad.filename}${productSceneRef ? ` · 参考场景图「${productSceneRef.scene}」` : ''}，原视频 ${finalVideoFile} 保持不变）…`,
          2,
        );
        const coverLinesForOverlay = Array.isArray(coverCopyInfo.lines) && coverCopyInfo.lines.length > 0
          ? coverCopyInfo.lines
          : [coverCopyInfo.headline, coverCopyInfo.subline].filter(Boolean);
        const res = await runSingleJimengImage({
          task,
          item: { imagePrompt: coverPrompt, imageType: '视频封面', isCover: true, overlayLines: coverLinesForOverlay, overlayCopy: coverCopyInfo.headline },
          baseImagePath: chosenPad.filePath || store.resolveMediaFile(sourceMains[0]),
          backgroundRefImagePath: productSceneRef ? productSceneRef.filePath : '',
          outputFilename,
          outputPath,
          selectors,
          started,
          aspectRatio: '9:16',
          draftForFallback: { ...plan, imagePrompt: coverPrompt, contentType: 'video' },
        });
        if (!res.ok) return;
        lastModeTag = `${res.modeTag} · 仅生封面+复用视频`;
        coverImage = outputFilename;
        checkpoints.video_cover = outputFilename;
        updateTaskState(task.taskId, { checkpoints });
        jimengMetaCache = { data: null, fetchedAt: 0 };
      }
    } else {
      store.ensureDirs();
      const checkpoints = { ...(task.checkpoints || {}) };
      const existingOut = checkpoints.video_file;
      if (existingOut && typeof existingOut === 'string' && store.resolveVideoFile(existingOut)) {
        finalVideoFile = existingOut;
        lastModeTag = '断点复用已生成视频';
        appendLog(task.taskId, `断点复用已生成视频（${existingOut}），跳过重复扣费`, 2);
      } else {
        const baseImagePath = chosenPad.filePath || store.resolveMediaFile(coverImage);
        const outputFilename = `gen_vid_${Date.now().toString(36)}.mp4`;
        const outputPath = path.join(store.uploadsDir, outputFilename);
        appendLog(
          task.taskId,
          sourceVid.filePath
            ? `正在通过即梦全能参考基于主图视频 ${sourceVid.filename} 生成 9:16 竖屏 ${plan.durationSec}s 视频（${videoEditModeLabel(imageEditMode)}${productSceneRef ? ` · 场景参考图「${productSceneRef.scene}」` : ''}）…`
            : `正在通过即梦 Seedance 生成 9:16 竖屏 ${plan.durationSec}s 实拍视频（${videoEditModeLabel(imageEditMode)} · 首帧：${coverImage}）…`,
          2,
        );
        const finalVideoPrompt = resolveCustomFinalPrompt(task) || plan.videoPrompt;
        const res = await runSingleJimengVideo({
          task,
          baseImagePath,
          sourceVideoPath: sourceVid.filePath,
          backgroundRefImagePath: productSceneRef ? productSceneRef.filePath : '',
          imageEditMode,
          videoPrompt: finalVideoPrompt,
          durationSec: plan.durationSec,
          outputFilename,
          outputPath,
          selectors,
          started,
          draftForFallback: { ...plan, videoPrompt: finalVideoPrompt, contentType: 'video' },
        });
        if (!res.ok) return;
        lastModeTag = res.modeTag;
        finalVideoFile = outputFilename;
        checkpoints.video_file = outputFilename;
        updateTaskState(task.taskId, { checkpoints });
        jimengMetaCache = { data: null, fetchedAt: 0 };
      }
    }

    appendLog(task.taskId, `视频素材与文案就绪（${finalVideoFile} · 封面 ${coverImage}），执行 0-Token 硬锁校验并入队今日发车`, 3);
    const vidCoverSrc = (Array.isArray(refs.selectedBaseImages) && refs.selectedBaseImages[0]) || coverImage || '';
    const vidPainHit = (state.sceneLibrary || []).find((x) => x && x.assetKind === 'pain' && x.image === vidCoverSrc);
    const vidCoverRole = String(refs.coverRole || (vidPainHit ? '痛点损失' : '') || (profile.imageMeta && profile.imageMeta[vidCoverSrc]?.role) || '').trim();
    const vidSceneLibId = String(
      (refs.sceneImageId && (state.sceneLibrary || []).some((x) => x && x.id === refs.sceneImageId && x.assetKind !== 'pain') ? refs.sceneImageId : '')
      || (vidPainHit ? vidPainHit.id : ''),
    ).trim();
    const saved = service.saveGeneratedVideo({
      taskId: task.taskId,
      video: {
        baseProfileId: profile.id,
        douyinProductId: profile.douyinProductId || (profile.publishStatus === 'published' ? profile.code : ''),
        paradigm: plan.paradigm,
        videoMode,
        durationSec: plan.durationSec,
        aspectRatio: '9:16',
        title: String(refs.customTitle || '').trim() || plan.title,
        body: String(refs.customBody || '').trim() || plan.body,
        funnelTier: String(refs.funnelTier || selectedScene?.funnelTier || '').trim(),
        hashtags: Array.isArray(refs.customHashtags) && refs.customHashtags.filter(Boolean).length > 0
          ? refs.customHashtags.filter(Boolean).slice(0, 12)
          : plan.hashtags,
        videoFile: finalVideoFile,
        coverImage,
        coverCopy: (Array.isArray(refs.customCoverLines) && refs.customCoverLines.filter(Boolean).length > 0
          ? refs.customCoverLines.filter(Boolean).slice(0, 2).join('\n')
          : '') || plan.coverCopy || '',
        videoPrompt: plan.videoPrompt,
        targetAudience: plan.targetAudience || audienceProfile?.coreAudience || '',
        usageScene: plan.usageScene || selectedScene?.scene || audienceProfile?.usageScenes?.[0] || '',
        sceneId: selectedScene?.id || refs.sceneId || '',
        sceneLibraryId: vidSceneLibId,
        coverRole: vidCoverRole,
        angleTag: String(refs.angleTag || selectedScene?.angleTag || '').trim(),
        variantId: selectedVariant?.id || refs.variantId || '',
        topic: vidLoop.topic,
        sellingPoint: vidLoop.sellingPoint,
        comboKey: vidLoop.comboKey,
        parentWinnerRaceId: vidLoop.parentWinnerRaceId,
        variantAxis: vidLoop.variantAxis,
        expressionSummary: (plan.coverCopy || plan.title || '').slice(0, 60),
      },
    });
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    appendLog(
      task.taskId,
      `视频生成完成（${lastModeTag}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：${saved.videoId} 已推入今日发车`,
      3,
    );
  }

  async function runGenerateImage(task) {
    if (task.contextRefs && task.contextRefs.mode === 'regenerate_video_cover') {
      return runRegenerateVideoCover(task);
    }
    if (task.contextRefs && task.contextRefs.mode === 'regenerate_video') {
      return runRegenerateVideo(task);
    }
    if (task.contextRefs && task.contextRefs.mode === 'regenerate_note_slot') {
      return runRegenerateNoteSlot(task);
    }
    if (task.contextRefs && task.contextRefs.mode === 'generate_scenes') {
      return runGenerateProductScenes(task);
    }
    if (task.contextRefs && task.contextRefs.mode === 'regenerate_slot') {
      return runRegenerateSingleSlot(task);
    }
    if (task.contextRefs && task.contextRefs.contentType === 'video') {
      return runGenerateVideo(task);
    }
    if (task.contextRefs && task.contextRefs.contentType === 'note') {
      return runGenerateNote(task);
    }
    const started = Date.now();
    const state = store.read();
    const selectors = selectorsStore.read();
    const refs = task.contextRefs || {};
    const profile = resolveGenerationProfile(state, refs.profileId);
    if (!profile) throw new Error('当前启用平台暂无可用商品档案');

    const viralRef = refs.viralRefId
      ? state.viralRefs.find((v) => v.id === refs.viralRefId)
      : (state.viralRefs.find((v) => v.hasOrder) || state.viralRefs[0] || null);
    const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
    const imageScope = refs.imageScope === 'first' ? 'first' : 'all';
    const imageEditMode = normalizeImageEditMode(refs.imageEditMode, 'copy_only');
    const { copyPack: selectedCopyPack } = resolveSelectedCopy(state, refs, 'card');
    const { scene: selectedScene, variant: selectedVariant } = resolveSelectedSceneCampaign(state, profile, refs);

    // Always pad from 套图1 (clean original product photos) when generating a new set, avoiding stacked AI artifacts!
    const sourceMainList = resolveSourceMainImages(profile, refs);

    if (refs.isReplicateModal || refs.skipPlanning) {
      store.ensureDirs();
      const repSlides = Array.isArray(refs.replicateSlides) && refs.replicateSlides.length > 0
        ? refs.replicateSlides.filter((s) => s && s.image).slice(0, 9)
        : sourceMainList.slice(0, 9).map((fn, idx) => ({ image: fn, selected: idx === 0 }));
      const cardEditAct = refs.liveReplicateEditMode === 'add_text' ? 'add_text' : 'bg_only';
      const cardSceneRef = cardEditAct === 'bg_only' ? resolveProductSceneRef(state, profile, refs) : null;
      const cardAspect = String(refs.aspectRatio || '1:1').trim() || '1:1';
      const cardStyle = String(refs.coverStyle || 'xhs_note').trim() || 'xhs_note';
      const isMagCard = /magsafe|磁吸/i.test(`${profile.title || ''} ${(profile.sellingPoints || []).join(' ')}`);
      const checkedCnt = repSlides.filter((s) => s.selected).length;
      appendLog(task.taskId, `复刻商品卡（${cardEditAct === 'add_text' ? '加文案·0积分本地贴字' : '换背景'} · ${cardAspect} · 已勾选 ${checkedCnt}/${repSlides.length} 张）…`, 2);
      const outMainImages = [];
      for (let ci = 0; ci < repSlides.length; ci += 1) {
        const sl = repSlides[ci];
        if (!sl.selected) {
          outMainImages.push(sl.image);
          continue;
        }
        const basePath = store.resolveMediaFile(sl.image);
        const tsTag = `${Date.now().toString(36)}_${ci + 1}`;
        const outName = `gen_card_rep_${tsTag}.png`;
        const outPath = path.join(store.uploadsDir, outName);
        if (cardEditAct === 'add_text') {
          const copyTxt = String((Array.isArray(refs.customSlideCopies) && refs.customSlideCopies[ci]) || '').trim();
          const lines = copyTxt.split('\n').map((x) => x.trim()).filter(Boolean);
          const ov = basePath
            ? await runLocalTextOverlay({
              baseImagePath: basePath,
              outputPath: outPath,
              headline: lines[0] || String(refs.customTitle || profile.shortTitle || profile.title || '').slice(0, 14),
              subline: lines[1] || '',
              aspectRatio: cardAspect,
              coverStyle: cardStyle === 'clean' ? 'xhs_note' : cardStyle,
              slideIndex: ci,
              totalSlides: repSlides.length,
            })
            : null;
          outMainImages.push((ov && ov.ok && fs.existsSync(outPath)) ? outName : sl.image);
        } else {
          const repPrompt = buildBackgroundRefPrompt({
            carrier: 'card',
            aspectRatio: cardAspect,
            isMagSafe: isMagCard,
            hasHand: null,
            imageEditMode: 'bg_only',
            headline: '',
            subline: '',
            overlayCopy: '',
            imageType: '商品主图',
            isPureSceneRef: Boolean(cardSceneRef),
            negativeKeywords: negWords,
          });
          const res = await runSingleJimengImage({
            task,
            item: { slot: ci + 1, imagePrompt: repPrompt, overlayCopy: '', overlayLines: [], coverStyle: 'clean' },
            baseImagePath: basePath,
            backgroundRefImagePath: cardSceneRef?.filePath || '',
            outputFilename: outName,
            outputPath: outPath,
            selectors,
            started,
            draftForFallback: { contentType: 'card', title: String(refs.customTitle || profile.title || '').trim() },
            aspectRatio: cardAspect,
            imageEditMode: 'bg_only',
            skipBackgroundRef: !cardSceneRef?.filePath,
          });
          if (!res || !res.ok) return;
          outMainImages.push(outName);
        }
      }
      const savedCard = service.saveGeneratedCard({
        taskId: task.taskId,
        profile: {
          parentId: profile.id,
          title: String(refs.customTitle || profile.title || '').trim(),
          mainImages: outMainImages,
          exactMainImages: true,
          sellingPoints: String(refs.customBody || '').trim()
            ? String(refs.customBody).split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean).slice(0, 5)
            : (profile.sellingPoints || []),
        },
      });
      updateTaskState(task.taskId, {
        status: 'done',
        resultIds: [savedCard.profileId, savedCard.queueId].filter(Boolean),
        elapsedMs: Date.now() - started,
      });
      appendLog(task.taskId, `复刻商品卡完成（共 ${outMainImages.length} 张 · 耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：${savedCard.profileId} 已推入发布台`, 3);
      return;
    }

    // 固定 5 幕 FABE 映射：仅当完整 5 幕均有文案且原图 < 5 张时循环复用补足 5 张；原图 > 5 张时第 6 张起作为无字补充图
    const activeFabeSlideCount = Array.isArray(selectedVariant?.productCard?.fabeSlides)
      ? selectedVariant.productCard.fabeSlides.filter((sl) => Array.isArray(sl?.lines) && sl.lines.some((l) => String(l || '').trim())).length
      : 0;
    let targetFilenames = [];
    if (imageScope === 'first') {
      targetFilenames = [sourceMainList[0]];
    } else if (activeFabeSlideCount === 5 && sourceMainList.length < 5) {
      for (let k = 0; k < 5; k += 1) {
        targetFilenames.push(sourceMainList[k % sourceMainList.length]);
      }
    } else {
      targetFilenames = sourceMainList.slice(0, 9);
    }
    const imageEntries = targetFilenames.map((filename, index) => ({
      index,
      filename,
      filePath: store.resolveMediaFile(filename),
    }));

    appendLog(
      task.taskId,
      `读取最小切片：商品「${profile.shortTitle}」（${imageScope === 'all' ? `全部 ${imageEntries.length} 张主图` : '仅首图'} · ${imageEditModeLabel(imageEditMode)}）${selectedScene ? ` + 场景「${selectedScene.scene}」${selectedVariant ? `(${selectedVariant.name}·FABE5图)` : ''}` : ''}${selectedCopyPack ? ` + 卖点文案「${selectedCopyPack.product_card.title.slice(0, 18)}」` : ''}`,
      0,
    );

    // 1. Multi-image visual type classification + unified visual style + tailored per-image prompts
    const cardLoop = resolveLoopContext(state, profile, refs, selectedScene);
    const plan = await planMainImageSet({
      dshCtx: getDshCtx(),
      profile,
      viralRef,
      negativeKeywords: negWords,
      complianceRedlines: cardLoop.complianceRedlines,
      userPrompt: resolveUserHintPrompt(task),
      imageEntries,
      imageEditMode,
      selectedCopyPack,
      selectedScene,
      selectedVariant,
      variantAxis: cardLoop.variantAxis,
      parentWinner: cardLoop.parentWinner,
    });

    const hasExplicitCardCoverParam = Array.isArray(refs.customCoverLines);
    const explicitCardCoverLines = hasExplicitCardCoverParam
      ? refs.customCoverLines.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 2)
      : [];
    if (hasExplicitCardCoverParam && imageEditMode !== 'bg_only' && plan.items && plan.items[0]) {
      plan.items[0].fabeLines = explicitCardCoverLines;
      plan.items[0].overlayCopy = explicitCardCoverLines.join(' · ');
    }

    const slotSummary = plan.items
      .map((it, idx) => `图${idx + 1}[${it.imageType}${it.hasHand === true ? '·含手' : ''}]`)
      .join(' / ');
    appendLog(
      task.taskId,
      `主图策划完成（${plan.engine}${plan.fallbackReason ? `，${plan.fallbackReason}` : ''}，耗时 ${plan.elapsedMs}ms）：${slotSummary} · 标题「${plan.title}」`,
      1,
    );

    const matchedSpec = (profile.specs || []).find((s) => s.color === plan.skuBind) || (profile.specs || [])[0];
    store.ensureDirs();
    const apiCfg = selectorsStore.getEffectiveImageApi();
    const checkpoints = { ...(task.checkpoints || {}) };
    const useBgRefChain = isBgReplaceMode(imageEditMode);
    const isMagSafeCard = Boolean(plan.items[0]?.imagePrompt?.includes('MagSafe 磁吸环'));
    const productSceneRef = useBgRefChain ? resolveProductSceneRef(state, profile, refs) : null;
    if (productSceneRef) {
      appendLog(task.taskId, `已锁定关联产品使用场景图「${productSceneRef.scene}」（${productSceneRef.image}）作为整套主图背景参考`, 1);
    }
    let anchorBgRefPath = productSceneRef
      ? productSceneRef.filePath
      : ((useBgRefChain && checkpoints.bg_ref_img) ? (store.resolveMediaFile(checkpoints.bg_ref_img) || '') : '');
    const cardHeadline = hasExplicitCardCoverParam ? '' : (selectedCopyPack?.product_card?.main_image_copy?.headline || '');
    const cardSubline = hasExplicitCardCoverParam ? '' : (selectedCopyPack?.product_card?.main_image_copy?.subline || '');
    const finalMainImages = [];
    let generatedCardCount = 0;
    let skippedCardCount = 0;
    const failedSlots = [];
    let lastSelectorFail = null;
    let lastModeTag = '';

    // 2. Generate each planned main image sequentially with per-image checkpointing
    for (let i = 0; i < plan.items.length; i += 1) {
      const item = plan.items[i];
      const cpKey = `img_${i}`;
      const existingOut = checkpoints[cpKey];
      if (existingOut && typeof existingOut === 'string' && existingOut.startsWith('gen_') && store.resolveMediaFile(existingOut)) {
        finalMainImages.push(existingOut);
        generatedCardCount += 1;
        if (useBgRefChain && !anchorBgRefPath) {
          anchorBgRefPath = store.resolveMediaFile(existingOut) || '';
        }
        appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 断点复用已生成「${item.imageType}」(${existingOut})`, 2);
        continue;
      }

      const fallbackOrig = item.sourceFilename || (profile.mainImages && profile.mainImages[i]) || (profile.mainImages && profile.mainImages[0]) || '001.jpg';
      const baseImagePath = item.filePath || store.resolveMediaFile(fallbackOrig);
      const outputFilename = `gen_${Date.now().toString(36)}_${i + 1}.png`;
      const outputPath = path.join(store.uploadsDir, outputFilename);
      const slotBgRefPath = (useBgRefChain && anchorBgRefPath) ? anchorBgRefPath : '';
      const customFinalCard = i === 0 ? resolveCustomFinalPrompt(task) : '';
      const hasFabeText = Array.isArray(item.fabeLines) && item.fabeLines.some((l) => String(l || '').trim());
      const hasOverlayText = Boolean(String(item.overlayCopy || '').trim());
      const hasCardCoverText = i === 0 && Boolean(String(cardHeadline || '').trim() || String(cardSubline || '').trim());
      const hasSlotText = hasFabeText || hasOverlayText || hasCardCoverText || Boolean(customFinalCard);
      if (!useBgRefChain && !hasSlotText) {
        finalMainImages.push(fallbackOrig);
        skippedCardCount += 1;
        appendLog(
          task.taskId,
          `[${i + 1}/${plan.items.length}] 「${item.imageType}」既未改背景也无配图文案，跳过即梦直用原图（${fallbackOrig}，0 积分）`,
          2,
        );
        continue;
      }
      const effectiveItem = customFinalCard
        ? { ...item, imagePrompt: customFinalCard }
        : (slotBgRefPath
          ? {
            ...item,
            imagePrompt: buildBackgroundRefPrompt({
              carrier: 'card',
              aspectRatio: '1:1',
              isMagSafe: isMagSafeCard,
              hasHand: item.hasHand,
              imageEditMode,
              headline: i === 0 ? cardHeadline : '',
              subline: i === 0 ? cardSubline : '',
              overlayCopy: item.overlayCopy,
              lines: Array.isArray(item.fabeLines) ? item.fabeLines : null,
              imageType: item.imageType,
              isPureSceneRef: Boolean(productSceneRef),
              negativeKeywords: negWords,
            }),
          }
          : item);

      appendLog(
        task.taskId,
        `[${i + 1}/${plan.items.length}] 正在生成「${item.imageType}」${slotBgRefPath ? (productSceneRef ? `（参考场景图：${productSceneRef.scene}）` : '（复用首图背景参考）') : ''}${item.overlayCopy ? `（文案：${item.overlayCopy}）` : ''}…`,
        2,
      );

      let slotOk = false;
      if (apiCfg.enabled && !slotBgRefPath) {
        updateTaskState(task.taskId, { runnerMode: 'api' });
        try {
          await generateViaImageApi({ apiCfg, baseImagePath, imagePrompt: effectiveItem.imagePrompt, outputPath });
          lastModeTag = `API 直出 (${apiCfg.model})`;
          slotOk = true;
        } catch (err) {
          appendLog(task.taskId, `图生图 API 异常（${err.message}），自动回退即梦协议/脚本`, 2);
        }
      }

      if (!slotOk) {
        const res = await runSingleJimengImage({
          task,
          item: effectiveItem,
          baseImagePath,
          backgroundRefImagePath: slotBgRefPath,
          outputFilename,
          outputPath,
          selectors,
          started,
          allowPartialFailure: plan.items.length > 1,
          draftForFallback: { ...plan, imagePrompt: effectiveItem.imagePrompt, slotIndex: i, imageType: item.imageType },
        });
        if (!res.ok) {
          if (res.halt) return; // WAITING_AUTH / INSUFFICIENT_CREDITS / single-image terminal failure
          const failReason = res.reason || '生图失败';
          // 失败槽位原位沿用主卡原图，避免主图空缺或顺位错位
          finalMainImages.push(fallbackOrig);
          failedSlots.push({
            slotIndex: i,
            imageType: item.imageType,
            sourceFilename: fallbackOrig,
            code: res.code || 'CONTENT_REJECTED',
            reason: failReason,
          });
          if (res.code !== 'CONTENT_REJECTED') {
            lastSelectorFail = { res, item: effectiveItem, baseImagePath, outputFilename, slotIndex: i };
          }
          appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 第 ${i + 1} 张「${item.imageType}」生成失败，已原位沿用原图（${fallbackOrig}）：${failReason}`, 2);
          continue;
        }
        lastModeTag = res.modeTag;
      }

      finalMainImages.push(outputFilename);
      generatedCardCount += 1;
      checkpoints[cpKey] = outputFilename;
      if (useBgRefChain && !anchorBgRefPath) {
        anchorBgRefPath = outputPath;
        checkpoints.bg_ref_img = outputFilename;
      }
      updateTaskState(task.taskId, { checkpoints });
      appendLog(task.taskId, `[${i + 1}/${plan.items.length}] 已完成「${item.imageType}」（${lastModeTag}）`, 2);
    }

    // 3. 只要有 >= 1 张图片生成成功（或全部跳过无改背景无文案原图且 0 失败）就算成功；失败槽位原位沿用原图避免空缺并保留失败明细；全部失败则返回失败
    if (generatedCardCount === 0 && (failedSlots.length > 0 || skippedCardCount === 0)) {
      const failLines = failedSlots.map((f) => ({
        label: `第 ${f.slotIndex + 1} 张「${f.imageType}」`,
        status: `生成失败：${f.reason}`,
        ok: false,
      }));
      const allSelectorErr = failedSlots.length > 0 && failedSlots.every((f) => f.code !== 'CONTENT_REJECTED') && lastSelectorFail;
      if (allSelectorErr) {
        updateTaskState(task.taskId, {
          status: 'needs_fallback',
          runnerMode: 'agent_fallback',
          error: lastSelectorFail.res.reason,
          resultLines: failLines,
          fallbackContext: {
            site: 'jimeng',
            code: lastSelectorFail.res.code,
            stage: lastSelectorFail.res.stage,
            reason: lastSelectorFail.res.reason,
            url: lastSelectorFail.res.url || '',
            snapshot: lastSelectorFail.res.snapshot || '',
            draft: { ...plan, imagePrompt: lastSelectorFail.item.imagePrompt, slotIndex: lastSelectorFail.slotIndex, imageType: lastSelectorFail.item.imageType },
            baseImagePath: lastSelectorFail.baseImagePath,
            outputFilename: lastSelectorFail.outputFilename,
          },
          elapsedMs: Date.now() - started,
        });
      } else {
        updateTaskState(task.taskId, {
          status: 'failed',
          runnerMode: 'script',
          error: `全部 ${plan.items.length} 张主图均生成失败：${failedSlots.map((f) => `图${f.slotIndex + 1}(${f.reason})`).join('；')}`,
          resultLines: failLines,
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `全部 ${plan.items.length} 张主图均未生成成功，任务返回失败`, 3);
      }
      return;
    }

    if (generatedCardCount === 0 && skippedCardCount > 0 && failedSlots.length === 0) {
      lastModeTag = '直用原图 (0积分)';
    }

    if (failedSlots.length > 0) {
      updateTaskState(task.taskId, {
        resultLines: failedSlots.map((f) => ({
          label: `第 ${f.slotIndex + 1} 张「${f.imageType}」`,
          status: `生成失败（已沿用原图 ${f.sourceFilename}）：${f.reason}`,
          ok: false,
        })),
      });
    }

    appendLog(
      task.taskId,
      failedSlots.length > 0
        ? `成功生成 ${generatedCardCount}/${plan.items.length} 张主图${skippedCardCount > 0 ? `（直用原图 ${skippedCardCount} 张，0 积分）` : ''}（${failedSlots.length} 张失败槽位已原位沿用原图，无空缺），执行本地硬锁校验并保存为商品新套图`
        : (skippedCardCount > 0
          ? `主图处理完毕：即梦生图 ${generatedCardCount} 张，其余 ${skippedCardCount} 张既未改背景也无文案已直用原图（0 积分），执行本地硬锁校验并保存为商品新套图`
          : `全部 ${generatedCardCount} 张主图已生成完毕，执行本地硬锁校验并保存为商品新套图`),
      3,
    );
    const cardCoverSrc = targetFilenames[0] || '';
    const cardCoverRole = String(refs.coverRole || (profile.imageMeta && profile.imageMeta[cardCoverSrc]?.role) || '').trim();
    const cardSceneLibId = String(
      productSceneRef?.sceneLibraryId
      || (refs.sceneImageId && (state.sceneLibrary || []).some((x) => x && x.id === refs.sceneImageId && x.assetKind !== 'pain') ? refs.sceneImageId : ''),
    ).trim();
    const saved = service.saveGeneratedCard({
      taskId: task.taskId,
      profile: {
        parentId: profile.id,
        mainImages: finalMainImages,
        exactMainImages: imageScope === 'all',
        styleTheme: plan.styleTheme,
        backgroundScene: plan.backgroundScene || '',
        sceneId: selectedScene?.id || refs.sceneId || '',
        sceneLibraryId: cardSceneLibId,
        coverRole: cardCoverRole,
        angleTag: String(refs.angleTag || selectedScene?.angleTag || '').trim(),
        variantId: selectedVariant?.id || refs.variantId || '',
        topic: cardLoop.topic,
        sellingPoint: cardLoop.sellingPoint,
        comboKey: cardLoop.comboKey,
        parentWinnerRaceId: cardLoop.parentWinnerRaceId,
        variantAxis: cardLoop.variantAxis,
        expressionSummary: (plan.items?.[0]?.overlayCopy || plan.title || '').slice(0, 60),
      },
      queueItem: {
        baseProfileId: profile.id,
        sceneId: selectedScene?.id || refs.sceneId || '',
        sceneLibraryId: cardSceneLibId,
        coverRole: cardCoverRole,
        angleTag: String(refs.angleTag || selectedScene?.angleTag || '').trim(),
        variantId: selectedVariant?.id || refs.variantId || '',
        topic: cardLoop.topic,
        sellingPoint: cardLoop.sellingPoint,
        comboKey: cardLoop.comboKey,
        parentWinnerRaceId: cardLoop.parentWinnerRaceId,
        variantAxis: cardLoop.variantAxis,
        expressionSummary: (plan.items?.[0]?.overlayCopy || plan.title || '').slice(0, 60),
        skuBind: plan.skuBind,
        title: String(refs.customTitle || '').trim() || plan.title,
        price: matchedSpec ? matchedSpec.price : profile.minPrice,
        image: finalMainImages[0],
        tags: plan.tags,
      },
    });
    jimengMetaCache = { data: null, fetchedAt: 0 };
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    const setLabel = saved.imageSet?.name || '新套图';
    appendLog(
      task.taskId,
      failedSlots.length > 0
        ? `部分生成成功（${lastModeTag}，成功 ${generatedCardCount}/${plan.items.length} 张${skippedCardCount > 0 ? `，直用原图 ${skippedCardCount} 张(0积分)` : ''}，${failedSlots.length} 张已沿用原图，总耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：已保存为「${setLabel}」并加入今日发车`
        : `全部完成（${lastModeTag}，即梦更新 ${generatedCardCount} 张主图${skippedCardCount > 0 ? `，直用原图 ${skippedCardCount} 张(0积分)` : ''}，总耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：已保存为「${setLabel}」并加入今日发车`,
      3,
    );
  }

  function extractOverlayLinesFromItem(item = {}) {
    const arrSrc = Array.isArray(item.overlayLines)
      ? item.overlayLines
      : (Array.isArray(item.lines) ? item.lines : []);
    const cleanArr = arrSrc.map((x) => String(x || '').trim()).filter(Boolean);
    if (cleanArr.length > 0) {
      return { headline: cleanArr[0], subline: cleanArr[1] || '' };
    }
    const rawStr = String(item.overlayCopy || item.copyText || '').trim();
    if (rawStr) {
      const parts = rawStr.split(/\n+/).map((s) => s.trim()).filter(Boolean);
      return { headline: parts[0] || '', subline: parts[1] || '' };
    }
    const pr = String(item.imagePrompt || '');
    const m1 = pr.match(/第一行主标「([^」]+)」/);
    const m2 = pr.match(/第二行[^「]*「([^」]+)」/);
    if (m1) return { headline: m1[1].trim(), subline: (m2 && m2[1].trim()) || '' };
    const mAny = pr.match(/主标「([^」]{2,24})」/);
    if (mAny) return { headline: mAny[1].trim(), subline: '' };
    return { headline: '', subline: '' };
  }

  function stripTextInstructionsForBgOnly(prompt = '') {
    let out = String(prompt || '');
    if (!out) return out;
    // 移除即梦排版与文字描述段，让即梦专注纯光学换背景（绝不画错字），成图后由本地像素引擎精准贴字
    out = out.replace(/在画面顶部或左上角自然留白空隙处[\s\S]*?(?=画面呈|严禁生成|$)/, '画面纯净无任何文字、水印或贴纸，顶部自然预留约 22% 干净柔和虚化留白区以便后期贴字。');
    out = out.replace(/顶部留白区放置[\s\S]*?(?=画面呈|严禁生成|$)/, '画面纯净无任何文字、水印或贴纸，顶部自然预留约 22% 干净留白区。');
    return out;
  }

  function runLocalTextOverlay({
    baseImagePath,
    outputPath,
    headline = '',
    subline = '',
    aspectRatio = '',
    coverStyle = 'xhs_note',
    stripCornerWatermark = false,
    tierRows = null,
    painImagePath = '',
    slideIndex = 0,
    totalSlides = 1,
    slideRole = '',
    summaryItems = null,
    callouts = null,
  }) {
    return new Promise((resolve) => {
      const scriptPath = path.join(SCRIPTS_DIR, 'local-text-overlay.py');
      if (!fs.existsSync(scriptPath) || !baseImagePath || !fs.existsSync(baseImagePath)) {
        resolve({ ok: false, code: 'LOCAL_OVERLAY_UNAVAILABLE', reason: '本地贴字脚本或底图不存在' });
        return;
      }
      const child = spawn('python3', [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve({ ok: false, code: 'LOCAL_OVERLAY_TIMEOUT', reason: '本地贴字超时(15s)' });
        }
      }, 15000);
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, code: 'LOCAL_OVERLAY_SPAWN_ERROR', reason: String(err?.message || err) });
        }
      });
      child.on('close', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          if (lines[i].startsWith('__EAP_RESULT__')) {
            try {
              resolve(JSON.parse(lines[i].slice('__EAP_RESULT__'.length)));
              return;
            } catch { /* fallthrough */ }
          }
        }
        resolve({ ok: false, code: 'LOCAL_OVERLAY_ERROR', reason: stderr.trim().slice(0, 200) || '本地贴字未返回结果' });
      });
      try {
        child.stdin.write(JSON.stringify({
          baseImagePath,
          outputPath,
          headline,
          subline,
          aspectRatio,
          coverStyle: coverStyle || 'xhs_note',
          stripCornerWatermark: Boolean(stripCornerWatermark),
          tierRows: Array.isArray(tierRows) && tierRows.length > 0 ? tierRows : undefined,
          painImagePath: painImagePath || '',
          slideIndex: Number(slideIndex || 0),
          totalSlides: Number(totalSlides || 1),
          slideRole: String(slideRole || ''),
          summaryItems: Array.isArray(summaryItems) && summaryItems.length > 0 ? summaryItems : undefined,
          callouts: Array.isArray(callouts) && callouts.length > 0 ? callouts : undefined,
        }));
        child.stdin.end();
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, code: 'LOCAL_OVERLAY_STDIN_ERROR', reason: String(err?.message || err) });
        }
      }
    });
  }

  async function runSingleJimengImage({
    task,
    item,
    baseImagePath,
    backgroundRefImagePath = '',
    extraRefImagePaths = [],
    outputFilename,
    outputPath,
    selectors,
    started,
    draftForFallback,
    aspectRatio = '1:1',
    imageEditMode: overrideImageEditMode = '',
    productSwapMode = false,
    allowPartialFailure = false,
  }) {
    const refs = task.contextRefs || {};
    const imageEditMode = normalizeImageEditMode(overrideImageEditMode || refs.imageEditMode, 'copy_only');
    // 生图计费策略：默认 0积分畅用；仅当配置显式关闭（授权积分）才允许扣积分
    const mcNow = (store.read().modelConfig) || {};
    const imageUnlimitedWanted = refs.imageUnlimited !== undefined
      ? Boolean(refs.imageUnlimited)
      : mcNow.imageUnlimited !== false;
    const unlimitedGuard = (imageUnlimitedWanted && mcNow.imageUnlimitedGuard) ? mcNow.imageUnlimitedGuard : null;
    const overlayText = extractOverlayLinesFromItem(item);
    const hasOverlayText = Boolean(overlayText.headline || overlayText.subline);
    const effectiveTextEngine = refs.textRenderEngine || defaultTextRenderEngine || 'local';
    const effectiveCoverStyle = String(refs.coverStyle || item?.coverStyle || 'xhs_note').trim() || 'xhs_note';
    const wantLocalTextOverlay = Boolean(baseImagePath)
      && effectiveCoverStyle !== 'clean'
      && (hasOverlayText || effectiveCoverStyle === 'tier_list' || effectiveCoverStyle === 'scrapbook')
      && effectiveTextEngine !== 'jimeng'
      && !refs.customFinalPrompt;

    const baseFname = path.basename(String(baseImagePath || ''));
    const curStateSnap = store.read();
    const autoStripCornerWm = /^1040g[0-9a-z]+_/i.test(baseFname)
      || (curStateSnap.sceneLibrary || []).some((x) => x && x.assetKind === 'pain' && x.image === baseFname);
    const effectiveTierRows = (Array.isArray(refs.tierRows) && refs.tierRows.length > 0)
      ? refs.tierRows
      : (Array.isArray(item?.tierRows) ? item.tierRows : null);
    const painThumbCand = effectiveCoverStyle === 'tier_list'
      ? (curStateSnap.sceneLibrary || []).find((x) => x && x.assetKind === 'pain' && x.image && /发黄|旧壳|划痕|掉漆|磨白/.test(`${x.name || ''} ${x.visualDesc || ''}`))
      : null;
    const painThumbPath = painThumbCand ? (store.resolveMediaFile(painThumbCand.image) || '') : '';
    const sbSlideArgs = effectiveCoverStyle === 'scrapbook'
      ? {
        slideIndex: Number(item?.slideIndex ?? 0),
        totalSlides: Number(item?.totalSlides ?? 1),
        slideRole: String(item?.slideRole || ''),
        summaryItems: Array.isArray(item?.summaryItems) ? item.summaryItems : null,
        callouts: Array.isArray(item?.callouts) ? item.callouts : null,
      }
      : {};
    // 1) 「只加封面字（copy_only）」或「从夯到拉排行榜封面（tier_list）」默认走本地像素级渲染（0积分、0.3s、原图100%像素无损！）
    if ((imageEditMode === 'copy_only' || effectiveCoverStyle === 'tier_list') && wantLocalTextOverlay) {
      const localRes = await runLocalTextOverlay({
        baseImagePath,
        outputPath,
        headline: overlayText.headline,
        subline: overlayText.subline,
        aspectRatio,
        coverStyle: effectiveCoverStyle,
        stripCornerWatermark: autoStripCornerWm,
        tierRows: effectiveTierRows,
        painImagePath: painThumbPath,
        ...sbSlideArgs,
      });
      if (localRes && localRes.ok && fs.existsSync(outputPath)) {
        appendLog(
          task.taskId,
          `本地像素级贴字完成（0积分 · 原图100%无损 · ${localRes.strategy || 'overlay'}）：「${overlayText.headline}」${overlayText.subline ? ` / 「${overlayText.subline}」` : ''}`,
          2,
        );
        return { ok: true, modeTag: '本地像素贴字 · 0积分', res: localRes };
      }
      const overlayReason = String(localRes?.reason || '未知原因');
      const missingPillow = /PIL|Pillow|No module named/i.test(overlayReason);
      const overlayHint = missingPillow ? '（本机缺少 Pillow：请执行 python3 -m pip install pillow）' : '';
      if (!imageUnlimitedWanted || unlimitedGuard) {
        // 非畅用/已熔断时，回退即梦会消耗积分：直接保留原图，不静默烧积分
        appendLog(task.taskId, `本地贴字不可用${overlayHint}：${overlayReason.split('\n').pop().slice(0, 80)}；当前未开启 0积分畅用，为保护积分已跳过即梦回退，保留原图`, 2);
        try { fs.copyFileSync(baseImagePath, outputPath); } catch {}
        if (fs.existsSync(outputPath)) {
          return { ok: true, modeTag: '本地贴字不可用 · 沿用原图', res: { ok: true, skippedOverlay: true } };
        }
        return { ok: false, halt: false, failed: true, code: 'LOCAL_OVERLAY_UNAVAILABLE', reason: `本地贴字不可用${overlayHint}` };
      }
      appendLog(task.taskId, `本地贴字不可用${overlayHint}（${overlayReason.split('\n').pop().slice(0, 80)}），回退即梦 0积分畅用生图`, 2);
    }

    if (unlimitedGuard) {
      const gMsg = `0积分畅用未生效（上次扣了 ${Math.abs(unlimitedGuard.delta)} 积分），已熔断全部即梦生图以保护积分；确认后到 配置 → 模型 重新选择生图计费`;
      updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: gMsg, elapsedMs: Date.now() - started });
      appendLog(task.taskId, `积分风控拦截（未扣费）：${gMsg}`, 1);
      return { ok: false, halt: true };
    }

    // 2) 「换背景 + 加封面字（copy_and_bg）」拆分为：即梦纯光学换背景(无文字干扰) + 本地像素级精准贴字(0错字)
    // 若为纯图无字（clean）且处于换背景模式，也强制按 bg_only 纯换背景执行，严禁画字
    const splitBgThenLocalText = imageEditMode === 'copy_and_bg' && wantLocalTextOverlay;
    const forceCleanBgOnly = effectiveCoverStyle === 'clean' && isBgReplaceMode(imageEditMode);
    const effectiveJimengMode = (splitBgThenLocalText || forceCleanBgOnly) ? 'bg_only' : imageEditMode;
    const effectiveJimengPrompt = (splitBgThenLocalText || forceCleanBgOnly)
      ? stripTextInstructionsForBgOnly(item.imagePrompt)
      : item.imagePrompt;

    const imgPollTimeoutMs = Math.max(
      Number(selectors.jimeng?.waitTimeoutMs || 95000),
      imageUnlimitedWanted ? 900000 : 180000,
    );
    const authShot = makeAuthScreenshotTarget(task.taskId);
    const res = await runEgoScript('jimeng-gen.mjs', {
      taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
      selectors: selectors.jimeng,
      preferProtocol: selectors.jimeng?.preferProtocol !== false,
      jimengModel: refs.jimengModel || selectors.jimeng?.defaultModel || '',
      jimengResolution: refs.jimengResolution || selectors.jimeng?.defaultResolution || '1.5k',
      aspectRatio: aspectRatio || '1:1',
      imageEditMode: effectiveJimengMode,
      productSwapMode: Boolean(productSwapMode),
      enableUnlimited: imageUnlimitedWanted,
      allowPaid: !imageUnlimitedWanted,
      minCreditsToKeep: Number(selectors.jimeng?.minCreditsToKeep ?? 0),
      baseImagePath,
      backgroundRefImagePath: backgroundRefImagePath || '',
      extraRefImagePaths: Array.isArray(extraRefImagePaths) ? extraRefImagePaths.filter(Boolean) : [],
      imagePrompt: effectiveJimengPrompt,
      outputPath,
      outputFilename,
      pollTimeoutMs: imgPollTimeoutMs,
      scriptTimeoutMs: imgPollTimeoutMs + 60000,
      ...authShot,
    }, (step, msg) => appendLog(task.taskId, msg, step));

    if (!res.ok) {
      if (res.code === 'WAITING_AUTH') {
        updateTaskState(task.taskId, {
          status: 'waiting_auth',
          stepIndex: 1,
          error: res.reason,
          authPrompt: buildAuthPrompt(res, selectors.jimeng?.homeUrl || 'https://jimeng.jianying.com/ai-tool/home'),
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `已暂停（0 Token，已完成主图断点已保留）：${res.reason}`, 1);
        return { ok: false, halt: true };
      }
      if (res.code === 'INSUFFICIENT_CREDITS') {
        updateTaskState(task.taskId, {
          status: 'failed',
          runnerMode: 'script',
          error: res.reason,
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `积分风控拦截（未扣费）：${res.reason}`, 1);
        return { ok: false, halt: true };
      }
      // 多图批量任务：单张失败不中断整批任务、不触发掩膜自愈，由外层继续生成其余图片
      if (allowPartialFailure) {
        return {
          ok: false,
          halt: false,
          failed: true,
          code: res.code || 'CONTENT_REJECTED',
          stage: res.stage || '',
          reason: res.reason || '生图失败',
          url: res.url || '',
          snapshot: res.snapshot || '',
        };
      }
      // 单图任务遇到审核拒绝/生图失败：直接返回失败，严禁触发 Agent 掩膜遮挡原图二次生图
      if (res.code === 'CONTENT_REJECTED') {
        updateTaskState(task.taskId, {
          status: 'failed',
          runnerMode: 'script',
          error: res.reason,
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `单图生成失败（严禁掩膜遮挡重画）：${res.reason}`, 2);
        return { ok: false, halt: true };
      }
      updateTaskState(task.taskId, {
        status: 'needs_fallback',
        runnerMode: 'agent_fallback',
        error: res.reason,
        fallbackContext: {
          site: 'jimeng',
          code: res.code,
          stage: res.stage,
          reason: res.reason,
          url: res.url || '',
          snapshot: res.snapshot || '',
          draft: draftForFallback,
          baseImagePath,
          outputFilename,
        },
        elapsedMs: Date.now() - started,
      });
      appendLog(task.taskId, `固定脚本触发自愈回退（${res.stage}）：${res.reason}`, 2);
      return { ok: false, halt: true };
    }

    // 畅用熔断：声明 0积分畅用却发生了扣费 → 立刻熔断后续所有即梦生图（本张已出图保留）
    if (imageUnlimitedWanted && Number.isFinite(Number(res.creditsBefore)) && Number.isFinite(Number(res.creditsAfter))) {
      const delta = Number(res.creditsAfter) - Number(res.creditsBefore);
      if (delta < 0) {
        store.mutate((cur) => {
          cur.modelConfig = {
            ...(cur.modelConfig || {}),
            imageUnlimitedGuard: { trippedAt: nowIso(), delta, taskId: task.taskId },
          };
        });
        appendLog(task.taskId, `⚠ 0积分畅用未生效：本张扣了 ${Math.abs(delta)} 积分（${res.creditsBefore} → ${res.creditsAfter}），已熔断后续即梦生图保护积分`, 2);
      }
    }

    if (splitBgThenLocalText && fs.existsSync(outputPath)) {
      const postRes = await runLocalTextOverlay({
        baseImagePath: outputPath,
        outputPath,
        headline: overlayText.headline,
        subline: overlayText.subline,
        aspectRatio,
        coverStyle: effectiveCoverStyle,
        ...sbSlideArgs,
      });
      if (postRes && postRes.ok) {
        appendLog(task.taskId, `换背景后已完成本地像素级贴字（0错字）：「${overlayText.headline}」`, 2);
      }
    }

    const bgTag = res.background === 'opaque' ? ' · 保留背景' : '';
    const postTextTag = splitBgThenLocalText ? ' + 本地贴字' : '';
    const modeTag = res.mode === 'jimeng_protocol'
      ? `协议直连 · ${res.modelName || res.model || 'Seedream'} · ${res.resolution || '1.5k'}${bgTag}${postTextTag}`
      : `DOM 兜底${postTextTag}`;
    return { ok: true, modeTag, res };
  }

  async function runRelistProduct(task) {
    const started = Date.now();
    const selectors = selectorsStore.read();
    const raceIds = (task.contextRefs && task.contextRefs.raceIds) || [];
    const state = store.read();
    const targets = state.raceMetrics.filter((r) => raceIds.includes(r.id));

    appendLog(task.taskId, `准备在抖店后台重新上架 ${targets.length} 条已下架商品卡`, 0);
    for (let i = 0; i < targets.length; i += 1) {
      const m = targets[i];
      const curState = store.read();
      const curMetric = (curState.raceMetrics || []).find((r) => r.id === m.id);
      if (!curMetric || !curMetric.douyinProductId) {
        const msg = `重新上架前复核失败：赛马记录或真实商品 ID 不存在（${m.id}）`;
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, msg, 2);
        return;
      }
      try {
        const curProfile = findRuntimeProfile(curState, curMetric.baseProfileId);
        if (curProfile) {
          assertFloorPrice({ price: curMetric.price, minPrice: curProfile.minPrice, profileName: curMetric.title });
        }
        runtimeQuotaCheck(curState, 'publish_product');
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, `执行期硬锁拦截重新上架「${curMetric.title || curMetric.id}」：${msg}`, 2);
        return;
      }
      const relistPlatform = raceMetricPlatform(curMetric, curState);
      const relistExec = resolvePlatformCapability({ platform: relistPlatform, contentType: 'card', action: 'relist' });
      const relistPack = getPlatform(relistPlatform);
      if (!relistExec) {
        const msg = `${relistPack ? relistPack.label : relistPlatform}暂不支持重新上架商品卡，已拒绝执行`;
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, msg, 2);
        return;
      }
      if (relistPack && !isPlatformEnabled(curState, relistPlatform)) {
        const msg = `${relistPack.label}平台包已停用，请先在 配置 → 规则 里启用`;
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, msg, 2);
        return;
      }
      appendLog(task.taskId, `[${i + 1}/${targets.length}] 正在上架「${curMetric.title}」(${curMetric.douyinProductId})`, 1);
      const authShot = makeAuthScreenshotTarget(task.taskId);
      const proofShot = makeProofScreenshotTarget(task.taskId, 'relist');
      const res = await runEgoScript(relistExec.script, {
        taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
        selectors: selectors[relistExec.selectors] || {},
        douyinProductId: m.douyinProductId,
        ...authShot,
        ...proofShot,
      }, (step, msg) => appendLog(task.taskId, msg, step));

      if (!res.ok) {
        if (res.code === 'WAITING_AUTH') {
          updateTaskState(task.taskId, {
            status: 'waiting_auth',
            error: res.reason,
            authPrompt: buildAuthPrompt(res, selectors.douyin?.productListUrl || 'https://fxg.jinritemai.com/login/common'),
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `已暂停（0 Token）：${res.reason}`, 2);
          return;
        }
        updateTaskState(task.taskId, {
          status: 'needs_fallback',
          runnerMode: 'agent_fallback',
          error: res.reason,
          fallbackContext: {
            site: relistExec.site,
            code: res.code,
            stage: res.stage,
            reason: res.reason,
            url: res.url || '',
            snapshot: res.snapshot || '',
            raceId: m.id,
            douyinProductId: m.douyinProductId,
          },
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `上架脚本触发自愈回退（${res.stage}）：${res.reason}`, 2);
        return;
      }

      if (res.verified !== true || String(res.douyinProductId || '') !== String(curMetric.douyinProductId)) {
        const msg = '重新上架脚本未完成真实状态核验（缺少 verified 回执或商品 ID 不一致），已拒绝标记为已上架';
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, msg, 2);
        return;
      }

      service.markRelisted({
        taskId: task.taskId,
        raceId: curMetric.id,
        douyinProductId: curMetric.douyinProductId,
        proofImage: res.proofImage || '',
        statusText: res.statusText || '售卖中',
      });
      appendLog(task.taskId, `已核验抖店上架状态（${res.statusText || '售卖中'}）并保存网页凭证`, 3);
    }
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
  }

  async function runPublishProduct(task) {
    if (task.contextRefs && task.contextRefs.mode === 'relist') {
      return runRelistProduct(task);
    }
    const started = Date.now();
    const selectors = selectorsStore.read();
    const queueIds = (task.contextRefs && task.contextRefs.queueIds) || [];
    const checkpoints = task.checkpoints || {};
    const pendingIds = queueIds.filter((qid) => checkpoints[qid] !== 'published');

    appendLog(task.taskId, `待发布队列 ${queueIds.length} 条，本次从断点续跑 ${pendingIds.length} 条`, 0);

    for (let i = 0; i < pendingIds.length; i += 1) {
      if (cancelledTasks.has(task.taskId)) return;
      const qid = pendingIds[i];
      const state = store.read();
      const qItem = state.queue.find((q) => q.id === qid);
      if (!qItem) continue;
      const profile = state.baseProfiles.find((p) => p.id === qItem.baseProfileId);
      const cType = runtimeContentType(qItem);
      const publishPlatform = String(task.contextRefs?.publishPlatform || 'douyin').toLowerCase();

      if (qItem.publishStatus === 'published') {
        appendLog(task.taskId, `队列条目「${qItem.title || qid}」已是已发布状态，跳过重复发布`, 2);
        store.mutate((cur) => {
          const tk = (cur.tasks || []).find((t) => t.taskId === task.taskId);
          if (tk) {
            tk.checkpoints = { ...(tk.checkpoints || {}), [qid]: 'published' };
            tk.updatedAt = nowIso();
          }
        });
        continue;
      }

      const publishCap = resolvePlatformCapability({ platform: getPlatform(publishPlatform)?.id || publishPlatform, contentType: cType, action: 'publish' });
      if (!publishCap) {
        const packForLabel = getPlatform(publishPlatform);
        const msg = `${packForLabel ? packForLabel.label : publishPlatform}暂不支持发布${cType === 'note' ? '图文' : (cType === 'video' ? '视频' : '商品卡')}，已拒绝执行`;
        service.updatePublishStatus({ taskId: task.taskId, items: [{ queueId: qid, status: 'failed', error: msg }] });
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, `执行期平台能力拦截「${qItem.title}」：${msg}`, 2);
        return;
      }

      try {
        assertPublishRuntimeGuards({ state, qItem, publishPlatform });
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        service.updatePublishStatus({
          taskId: task.taskId,
          items: [{ queueId: qid, status: 'failed', error: msg }],
        });
        updateTaskState(task.taskId, {
          status: 'failed',
          runnerMode: 'script',
          error: msg,
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `执行期硬锁拦截「${qItem.title}」：${msg}`, 2);
        return;
      }

      if (cType === 'video') {
        const videoPubExec = resolvePlatformCapability({ platform: getPlatform(publishPlatform)?.id || publishPlatform, contentType: 'video', action: 'publish' });
        const video = (state.shortVideos || []).find((v) => v.id === qItem.videoId);
        const mountProductId = String(video?.douyinProductId || qItem.douyinProductId || profile?.douyinProductId || '').trim();
        const videoPath = store.resolveVideoFile(video?.videoFile || '');
        const coverPath = store.resolveMediaFile(video?.coverImage || qItem.image || '');
        const visualPre = await runPublishVisualPreflight({ profile, note: null, video, cType: 'video' });
        if (!visualPre.ok) {
          service.updatePublishStatus({
            taskId: task.taskId,
            items: [{ queueId: qid, status: 'failed', error: visualPre.reason }],
          });
          updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: visualPre.reason, elapsedMs: Date.now() - started });
          appendLog(task.taskId, `发布前视觉预检拦截「${qItem.title}」：${visualPre.reason}`, 2);
          return;
        }
        service.updatePublishStatus({ taskId: task.taskId, items: [{ queueId: qid, status: 'publishing' }] });
        appendLog(task.taskId, `[${i + 1}/${pendingIds.length}] 正在发布带货视频「${qItem.title}」（挂载商品 ${mountProductId}）`, 1);

        const authShot = makeAuthScreenshotTarget(task.taskId);
        const proofShot = makeProofScreenshotTarget(task.taskId, 'video_pub');
        const res = await runEgoScript(videoPubExec.script, {
          _taskId: task.taskId,
          taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
          selectors: selectors[videoPubExec.selectors] || {},
          videoId: video?.id || qItem.videoId || '',
          mountProductId,
          title: video?.title || qItem.title,
          body: video?.body || '',
          hashtags: Array.isArray(video?.hashtags) ? video.hashtags : [],
          videoPath: videoPath || '',
          coverPath: coverPath || '',
          ...authShot,
          ...proofShot,
        }, (step, msg) => appendLog(task.taskId, msg, step));

        if (cancelledTasks.has(task.taskId) || res.code === 'TASK_CANCELLED') return;
        if (!res.ok) {
          if (res.code === 'WAITING_AUTH') {
            service.updatePublishStatus({
              taskId: task.taskId,
              items: [{ queueId: qid, status: 'waiting_auth', error: res.reason }],
              authUrl: res.authUrl || res.url,
              authImage: res.authImage,
              qrDetected: res.qrDetected,
            });
            updateTaskState(task.taskId, {
              authPrompt: buildAuthPrompt(res, selectors.douyinVideo?.creationUrl || 'https://fxg.jinritemai.com/login/common'),
              elapsedMs: Date.now() - started,
            });
            appendLog(task.taskId, `已暂停（0 Token 断点保留）：${res.reason}`, 2);
            return;
          }
          service.updatePublishStatus({
            taskId: task.taskId,
            items: [{ queueId: qid, status: 'failed', error: res.reason, proofImage: res.proofImage || '' }],
          });
          updateTaskState(task.taskId, {
            status: 'needs_fallback',
            runnerMode: 'agent_fallback',
            error: res.reason,
            fallbackContext: {
              site: videoPubExec.site,
              contentType: 'video',
              skillName: videoPubExec.skill,
              code: res.code,
              stage: res.stage,
              reason: res.reason,
              url: res.url || '',
              snapshot: res.snapshot || '',
              queueId: qid,
              videoId: video?.id || qItem.videoId || '',
              mountProductId,
              title: video?.title || qItem.title,
              body: video?.body || '',
              hashtags: Array.isArray(video?.hashtags) ? video.hashtags : [],
              videoPath: videoPath || '',
              coverPath: coverPath || '',
            },
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `带货视频发布脚本触发自愈回退（${res.stage}）：${res.reason}`, 2);
          return;
        }

        const publishedVideoId = isRealPublishedId(res.douyinVideoId) ? String(res.douyinVideoId).trim() : '';
        if (!publishedVideoId) {
          const msg = '视频发布脚本未返回真实抖店视频 ID，已拒绝标记为已发布';
          service.updatePublishStatus({
            taskId: task.taskId,
            items: [{ queueId: qid, status: 'failed', error: msg, proofImage: res.proofImage || '' }],
          });
          updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
          appendLog(task.taskId, `发布结果核验失败「${qItem.title}」：${msg}`, 2);
          return;
        }
        service.updatePublishStatus({
          taskId: task.taskId,
          items: [{
            queueId: qid,
            status: 'published',
            douyinProductId: mountProductId,
            douyinVideoId: publishedVideoId,
            proofImage: res.proofImage || '',
          }],
        });
        appendLog(task.taskId, `已发布带货视频「${qItem.title}」（视频ID: ${publishedVideoId}）${res.proofImage ? ' · 已保存网页凭证' : ''}`, 3);
        if (i < pendingIds.length - 1 && !egoExecutor) {
          const waitMs = randomJitterMs(task.jitterSec || [15, 45]);
          appendLog(task.taskId, `防风控随机节律等待 ${Math.round(waitMs / 1000)} 秒后发布下一条…`, 2);
          await sleep(waitMs);
        }
        continue;
      }

      if (cType === 'note') {
        const notePubExec = resolveExec({ platform: publishPlatform, contentType: 'note', action: 'publish' });
        const isXhsPub = publishPlatform === 'xhs';
        const note = (state.graphicNotes || []).find((n) => n.id === (qItem.noteId || qItem.douyinNoteId || qItem.xhsNoteId));
        const noteType = normalizeNoteType(note?.noteType || qItem.noteType, 'cart');
        const mountProductId = (noteType === 'organic' || isXhsPub)
          ? ''
          : String(note?.douyinProductId || qItem.douyinProductId || profile?.douyinProductId || '').trim();
        const noteImagePaths = ((note && Array.isArray(note.images) && note.images.length > 0 ? note.images : [qItem.image]).filter(Boolean))
          .map((f) => store.resolveMediaFile(f))
          .filter(Boolean);
        const visualPre = await runPublishVisualPreflight({ profile, note, video: null, cType: 'note' });
        if (!visualPre.ok) {
          service.updatePublishStatus({
            taskId: task.taskId,
            items: [{ queueId: qid, status: 'failed', error: visualPre.reason }],
          });
          updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: visualPre.reason, elapsedMs: Date.now() - started });
          appendLog(task.taskId, `发布前视觉预检拦截「${qItem.title}」：${visualPre.reason}`, 2);
          return;
        }
        service.updatePublishStatus({ taskId: task.taskId, items: [{ queueId: qid, status: 'publishing' }] });
        appendLog(
          task.taskId,
          isXhsPub
            ? `[${i + 1}/${pendingIds.length}] 正在发布小红书静态图文「${qItem.title}」（${noteImagePaths.length} 图 · 千帆网页端）`
            : `[${i + 1}/${pendingIds.length}] 正在发布${noteType === 'organic' ? '非挂车图文' : '带货图文'}「${qItem.title}」（${noteImagePaths.length} 图${noteType === 'organic' ? ' · 非挂车拉流' : ` · 挂载商品 ${mountProductId}`}）`,
          1,
        );

        const authShot = makeAuthScreenshotTarget(task.taskId);
        const proofShot = makeProofScreenshotTarget(task.taskId, isXhsPub ? 'xhs_note_pub' : 'note_pub');
        const safeCartTitle = String(profile?.shortTitle || profile?.title || note?.title || qItem.title || '')
          .replace(/[\r\n\s]+/g, '')
          .slice(0, 10);
        const res = await runEgoScript(notePubExec.script, {
          _taskId: task.taskId,
          taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
          selectors: selectors[notePubExec.selectors] || {},
          ...(notePubExec.publishUrl ? { publisherUrl: notePubExec.publishUrl } : {}),
          noteId: note?.id || qItem.noteId || '',
          noteType,
          mountProductId,
          // 挂车搜索用：小红书取千帆店铺商品 ID（精确命中），抖店沿用抖店商品 ID；完整标题兜底，禁用截断短标题
          productId: String((isXhsPub ? (profile?.xhsProductId || note?.xhsProductId || '') : mountProductId) || '').trim(),
          productTitle: String(profile?.title || '').trim(),
          title: note?.title || qItem.title,
          cartTitle: safeCartTitle,
          productShortTitle: profile?.shortTitle || '',
          body: note?.body || '',
          hashtags: Array.isArray(note?.hashtags) ? note.hashtags : [],
          imagePaths: noteImagePaths,
          ...authShot,
          ...proofShot,
        }, (step, msg) => appendLog(task.taskId, msg, step));

        if (cancelledTasks.has(task.taskId) || res.code === 'TASK_CANCELLED') return;
        if (!res.ok) {
          if (res.code === 'WAITING_AUTH') {
            service.updatePublishStatus({
              taskId: task.taskId,
              items: [{ queueId: qid, status: 'waiting_auth', error: res.reason }],
              authUrl: res.authUrl || res.url,
              authImage: res.authImage,
              qrDetected: res.qrDetected,
            });
            updateTaskState(task.taskId, {
              authPrompt: buildAuthPrompt(
                res,
                notePubExec.publishUrl
                  || selectors.douyinNote?.creationUrl
                  || 'https://fxg.jinritemai.com/login/common',
              ),
              elapsedMs: Date.now() - started,
            });
            appendLog(task.taskId, `已暂停（0 Token 断点保留）：${res.reason}`, 2);
            return;
          }
          service.updatePublishStatus({
            taskId: task.taskId,
            items: [{ queueId: qid, status: 'failed', error: res.reason, proofImage: res.proofImage || '' }],
          });
          updateTaskState(task.taskId, {
            status: 'needs_fallback',
            runnerMode: 'agent_fallback',
            error: res.reason,
            fallbackContext: {
              site: notePubExec.site,
              contentType: 'note',
              skillName: notePubExec.skill,
              code: res.code,
              stage: res.stage,
              reason: res.reason,
              url: res.url || notePubExec.publishUrl || '',
              snapshot: res.snapshot || '',
              queueId: qid,
              noteId: note?.id || qItem.noteId || '',
              mountProductId,
              title: note?.title || qItem.title,
              cartTitle: safeCartTitle,
              body: note?.body || '',
              hashtags: Array.isArray(note?.hashtags) ? note.hashtags : [],
              imagePaths: noteImagePaths,
            },
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `${isXhsPub ? '小红书图文' : '带货图文'}发布失败（${res.stage}）：${res.reason}`, 2);
          return;
        }

        const rawPublishedNoteId = isXhsPub ? (res.xhsNoteId || res.douyinNoteId || '') : (res.douyinNoteId || '');
        const publishedNoteId = isRealPublishedId(rawPublishedNoteId) ? String(rawPublishedNoteId).trim() : '';
        if (!publishedNoteId) {
          const msg = `${isXhsPub ? '小红书图文' : '带货图文'}发布脚本未返回真实作品 ID，已拒绝标记为已发布`;
          service.updatePublishStatus({
            taskId: task.taskId,
            items: [{ queueId: qid, status: 'failed', error: msg, proofImage: res.proofImage || '' }],
          });
          updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
          appendLog(task.taskId, `发布结果核验失败「${qItem.title}」：${msg}`, 2);
          return;
        }
        service.updatePublishStatus({
          taskId: task.taskId,
          items: [{
            queueId: qid,
            status: 'published',
            douyinProductId: mountProductId,
            douyinNoteId: publishedNoteId,
            proofImage: res.proofImage || '',
          }],
        });
        if (isXhsPub && note?.id) {
          store.mutate((cur) => {
            const hitNote = (cur.graphicNotes || []).find((n) => n && n.id === note.id);
            if (hitNote) {
              hitNote.platform = 'xhs';
              hitNote.xhsNoteId = publishedNoteId;
              if (res.downgradedToOrganic) hitNote.noteType = 'organic';
            }
            const hitRace = (cur.raceMetrics || []).find((r) => r && r.noteId === note.id);
            if (hitRace) {
              hitRace.platform = 'xhs';
              hitRace.xhsNoteId = publishedNoteId;
            }
          });
        }
        appendLog(task.taskId, `已发布${isXhsPub ? (res.downgradedToOrganic ? '小红书非挂车图文（未匹配到店铺商品已自动降级）' : '小红书静态图文') : '带货图文'}「${qItem.title}」（作品ID: ${publishedNoteId}）${res.proofImage ? ' · 已保存网页凭证' : ''}`, 3);
        if (i < pendingIds.length - 1 && !egoExecutor) {
          const waitMs = randomJitterMs(task.jitterSec || [15, 45]);
          appendLog(task.taskId, `防风控随机节律等待 ${Math.round(waitMs / 1000)} 秒后发布下一条…`, 2);
          await sleep(waitMs);
        }
        continue;
      }

      const mainCard = profile && profile.parentId
        ? (state.baseProfiles.find((p) => p.id === profile.parentId) || profile)
        : profile;
      const mainCardCode = (mainCard && mainCard.code) || (profile && profile.code) || '';
      const imagePath = store.resolveMediaFile(qItem.image);
      // Resolve target imageSet media (detailImages automatically mirror this set's mainImages!)
      const setMedia = (qItem.imageSetId && Array.isArray(profile?.imageSets) && profile.imageSets.length > 0)
        ? resolveImageSetMedia(profile.imageSets, qItem.imageSetId)
        : null;
      const baseSetMains = (Array.isArray(profile?.imageSets) && profile.imageSets[0] && Array.isArray(profile.imageSets[0].mainImages))
        ? profile.imageSets[0].mainImages
        : (Array.isArray(mainCard?.mainImages) ? mainCard.mainImages : []);
      const profileMains = (setMedia && setMedia.mainImages.length > 0)
        ? setMedia.mainImages
        : (Array.isArray(profile?.mainImages) && profile.mainImages.length > 0
          ? profile.mainImages
          : (qItem.image ? [qItem.image] : []));
      const profileDetails = (setMedia && setMedia.detailImages.length > 0)
        ? setMedia.detailImages
        : (Array.isArray(profile?.detailImages) && profile.detailImages.length > 0 ? profile.detailImages : profileMains);
      const detailImagePaths = profileDetails.map((f) => store.resolveMediaFile(f)).filter(Boolean);
      const imageSlots = [];
      for (let idx = 0; idx < profileMains.length; idx += 1) {
        const fname = idx === 0 ? (qItem.image || profileMains[0]) : profileMains[idx];
        const changedFromParent = idx === 0 || fname !== baseSetMains[idx] || String(fname || '').startsWith('gen_');
        if (!changedFromParent) continue;
        const resolved = store.resolveMediaFile(fname);
        if (resolved) imageSlots.push({ slotIndex: idx, filePath: resolved });
      }
      if (imageSlots.length === 0 && imagePath) {
        imageSlots.push({ slotIndex: 0, filePath: imagePath });
      }

      const cardPublishPlatform = String(task.contextRefs?.publishPlatform || 'douyin').toLowerCase();
      const isXhsCardPub = cardPublishPlatform === 'xhs';
      const cardPubExec = resolveExec({ platform: cardPublishPlatform, contentType: 'card', action: 'publish' });
      const allMainPaths = profileMains.map((f) => store.resolveMediaFile(f)).filter(Boolean);
      const firstSpecStock = Number((profile?.specs || [])[0]?.stock || 100);
      const mainVideoFile = String((setMedia && setMedia.mainVideo) || profile?.mainVideo || '').trim();
      const mainVideoPath = mainVideoFile ? (store.resolveVideoFile(mainVideoFile) || '') : '';
      // SKU 默认图优先匹配主图中的「裸壳图」，无裸壳图时回退主图首图
      const defaultSkuImgFile = (() => {
        const metaMap = (profile?.imageMeta && typeof profile.imageMeta === 'object') ? profile.imageMeta : {};
        for (const f of profileMains) {
          const m = metaMap[f] || {};
          const desc = [m.role || '', Array.isArray(m.tags) ? m.tags.join(' ') : '', String(f || '')].join(' ');
          if (/裸壳|单壳|空壳|裸机壳|白底/i.test(desc)) return f;
        }
        return profileMains[0] || '';
      })();
      const specItems = (Array.isArray(profile?.specs) ? profile.specs : []).map((sp) => {
        const col = String(sp?.color || '').trim();
        const imgFile = String((setMedia?.specImages && col && setMedia.specImages[col]) || sp?.previewImg || defaultSkuImgFile || '').trim();
        return {
          color: col || '默认规格',
          model: String(sp?.model || '').trim(),
          price: Number(sp?.price ?? qItem.price ?? 19.9),
          stock: Number(sp?.stock ?? 100),
          skuCode: String(sp?.skuCode || '').trim(),
          imagePath: imgFile ? (store.resolveMediaFile(imgFile) || '') : '',
        };
      });

      service.updatePublishStatus({ taskId: task.taskId, items: [{ queueId: qid, status: 'publishing' }] });
      appendLog(
        task.taskId,
        isXhsCardPub
          ? `[${i + 1}/${pendingIds.length}] 正在上架商品「${qItem.title}」至小红书千帆店铺（${allMainPaths.length} 张主图${mainVideoPath ? ' + 主图视频' : ''} · ${specItems.length || 1} 个规格 · 售价 ¥${qItem.price}）`
          : `[${i + 1}/${pendingIds.length}] 正在发布「${qItem.title}」（复制主品 ${mainCardCode}，同步替换 ${imageSlots.length} 张主图${mainVideoPath ? ' + 主图视频' : ''}）`,
        1,
      );

      const authShot = makeAuthScreenshotTarget(task.taskId);
      const proofShot = makeProofScreenshotTarget(task.taskId, isXhsCardPub ? 'xhs_prod_pub' : 'pub');
      const profileStyles = Array.isArray(profile?.styles) && profile.styles.length > 0
        ? profile.styles.map((x) => String(x || '').trim()).filter(Boolean)
        : ['极简风', '小众', '气质'];
      const res = await runEgoScript(cardPubExec.script, {
        scriptTimeoutMs: isXhsCardPub && profileMains.length > 0 && specItems.length > 0 ? 300000 : undefined,
        _taskId: task.taskId,
        taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
        selectors: selectors[cardPubExec.selectors] || {},
        ...(isXhsCardPub ? { createUrl: cardPubExec.publishUrl, mainImagePaths: allMainPaths, stock: firstSpecStock, minPrice: profile?.minPrice ?? qItem.price, specItems, styles: profileStyles } : {}),
        mainCardCode,
        title: qItem.title,
        price: qItem.price,
        skuBind: qItem.skuBind,
        imagePath,
        imageSlots,
        detailImagePaths,
        mainVideoPath,
        ...authShot,
        ...proofShot,
      }, (step, msg) => appendLog(task.taskId, msg, step));

      if (cancelledTasks.has(task.taskId) || res.code === 'TASK_CANCELLED') return;
      if (!res.ok) {
        if (res.code === 'WAITING_AUTH') {
          service.updatePublishStatus({
            taskId: task.taskId,
            items: [{ queueId: qid, status: 'waiting_auth', error: res.reason }],
            authUrl: res.authUrl || res.url,
            authImage: res.authImage,
            qrDetected: res.qrDetected,
          });
          updateTaskState(task.taskId, {
            authPrompt: buildAuthPrompt(
              res,
              cardPubExec.publishUrl
                || selectors.douyin?.productListUrl
                || 'https://fxg.jinritemai.com/login/common',
            ),
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `已暂停（0 Token 断点保留）：${res.reason}`, 2);
          return;
        }
        service.updatePublishStatus({
          taskId: task.taskId,
          items: [{ queueId: qid, status: 'failed', error: res.reason, proofImage: res.proofImage || '' }],
        });
        updateTaskState(task.taskId, {
          status: 'needs_fallback',
          runnerMode: 'agent_fallback',
          error: res.reason,
          fallbackContext: {
            site: cardPubExec.site,
            contentType: 'card',
            code: res.code,
            stage: res.stage,
            reason: res.reason,
            url: res.url || cardPubExec.publishUrl || '',
            snapshot: res.snapshot || '',
            queueId: qid,
            mainCardCode,
            title: qItem.title,
            price: qItem.price,
            skuBind: qItem.skuBind,
            mainImagePaths: allMainPaths,
            mainVideoPath,
            specItems,
          },
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `${isXhsCardPub ? '小红书店铺上架' : '抖店发布'}脚本触发自愈回退（${res.stage}）：${res.reason}`, 2);
        return;
      }

      const rawListedProdId = isXhsCardPub ? (res.xhsProductId || res.douyinProductId || '') : (res.douyinProductId || '');
      const listedProdId = isRealPublishedId(rawListedProdId) ? String(rawListedProdId).trim() : '';
      if (!listedProdId) {
        const msg = `${isXhsCardPub ? '小红书店铺上架' : '抖店发布'}脚本未返回真实商品 ID，已拒绝标记为已发布`;
        service.updatePublishStatus({
          taskId: task.taskId,
          items: [{ queueId: qid, status: 'failed', error: msg, proofImage: res.proofImage || '' }],
        });
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, `发布结果核验失败「${qItem.title}」：${msg}`, 2);
        return;
      }
      service.updatePublishStatus({
        taskId: task.taskId,
        items: [{
          queueId: qid,
          status: 'published',
          ...(isXhsCardPub ? { xhsProductId: listedProdId } : { douyinProductId: listedProdId }),
          proofImage: res.proofImage || '',
        }],
      });
      if (isXhsCardPub && profile?.id) {
        store.mutate((cur) => {
          const hitP = (cur.baseProfiles || []).find((p) => p && p.id === profile.id);
          if (hitP) {
            hitP.xhsProductId = listedProdId;
            hitP.platform = 'xhs';
          }
        });
      }
      appendLog(task.taskId, `已上架${isXhsCardPub ? '至小红书店铺' : '至抖店'}「${qItem.title}」（ID: ${listedProdId}）${res.proofImage ? ' · 已生成网页凭证截图' : ''}`, 3);

      // Random anti-risk jitter between batch items (15~45s, skipped if testing with custom executor)
      if (i < pendingIds.length - 1 && !egoExecutor) {
        const waitMs = randomJitterMs(task.jitterSec || [15, 45]);
        appendLog(task.taskId, `防风控随机节律等待 ${Math.round(waitMs / 1000)} 秒后发布下一条…`, 2);
        await sleep(waitMs);
      }
    }

    const latestTask = service.getTask(task.taskId);
    const latestCk = latestTask?.checkpoints || {};
    if (latestTask && latestTask.status === 'running' && queueIds.length > 0 && queueIds.every((id) => latestCk[id] === 'published')) {
      updateTaskState(task.taskId, { status: 'done', stepIndex: 3, error: '', elapsedMs: Date.now() - started });
    } else {
      updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    }
    appendLog(task.taskId, `批量发布全部完成（耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）`, 3);
  }

  async function runSyncShopProducts(task) {
    const started = Date.now();
    const selectors = selectorsStore.read();
    const state = store.read();
    const syncPlatform = String(task.contextRefs?.syncPlatform || 'douyin').toLowerCase();
    const isXhsSync = syncPlatform === 'xhs';
    const syncExec = resolveExec({ platform: syncPlatform, action: 'products.sync' });
    const shopLabel = isXhsSync ? '小红书千帆店铺' : '抖店';
    const existingCodes = [...new Set(
      (state.baseProfiles || [])
        .flatMap((p) => [p.code, p.douyinProductId, p.xhsProductId])
        .map((c) => String(c || '').trim())
        .filter(Boolean),
    )];
    // 与抖音同口径：默认每次 1 条，单次上限 10 条；超出或未指定一律按默认 1 条执行
    const rawImportLimit = Number(task.contextRefs?.maxImportPerRun);
    const maxImportPerRun = Number.isFinite(rawImportLimit) && rawImportLimit >= 1 && rawImportLimit <= 10
      ? Math.floor(rawImportLimit)
      : 1;

    appendLog(
      task.taskId,
      `产品库当前已有 ${state.baseProfiles.length} 条商品档案，准备扫描${shopLabel}「售卖中」增量同步完整详情（本次最多导入 ${maxImportPerRun} 条，逐条实时落库）`,
      0,
    );
    const authShot = makeAuthScreenshotTarget(task.taskId);
    const proofShot = makeProofScreenshotTarget(task.taskId, isXhsSync ? 'xhs_sync_products' : 'sync_products');
    let streamedCount = 0;

    const res = await runEgoScript(
      syncExec.script,
      {
        taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
        selectors: selectors[syncExec.selectors] || {},
        existingCodes,
        maxImportPerRun,
        uploadsDir: store.uploadsDir,
        scriptTimeoutMs: Math.max(240000, maxImportPerRun * 20000),
        ...authShot,
        ...proofShot,
      },
      (step, msg) => appendLog(task.taskId, msg, step),
      (item) => {
        if (!item || typeof item !== 'object') return;
        try {
          const r = service.importShopProducts({
            taskId: task.taskId,
            products: [item],
            finalize: false,
          });
          if (r.importedCount > 0) {
            streamedCount += r.importedCount;
            const p = r.items[0];
            const batchTotal = item._batchTotal || '?';
            appendLog(
              task.taskId,
              `[${streamedCount}/${batchTotal}] 已实时落库「${p.shortTitle || p.title}」（主图 ${p.mainImages.length}${p.mainVideo ? '+视频' : ''} / 详情 ${p.detailImages.length} / ${p.specs.length} SKU · 底价 ¥${p.minPrice}）`,
              2,
            );
          }
        } catch (err) {
          appendLog(task.taskId, `单条落库跳过（${item.douyinProductId || item.code || '未知ID'}）：${err.message}`, 2);
        }
      },
    );

    if (!res.ok) {
      if (res.code === 'WAITING_AUTH') {
        updateTaskState(task.taskId, {
          status: 'waiting_auth',
          error: res.reason,
          authPrompt: buildAuthPrompt(
            res,
            syncExec.landingUrl
              || selectors.douyin?.productListUrl
              || 'https://fxg.jinritemai.com/login/common',
          ),
          elapsedMs: Date.now() - started,
        });
        appendLog(
          task.taskId,
          `已暂停（0 Token${streamedCount > 0 ? `，已实时落库 ${streamedCount} 条不会丢失` : ''}）：${res.reason}`,
          2,
        );
        return;
      }
      updateTaskState(task.taskId, {
        status: 'needs_fallback',
        runnerMode: 'agent_fallback',
        error: res.reason,
        fallbackContext: {
          site: syncExec.site,
          code: res.code,
          stage: res.stage,
          reason: res.reason,
          url: res.url || syncExec.landingUrl || '',
          snapshot: res.snapshot || '',
          mode: 'sync_products',
          syncPlatform,
          existingCodes,
          maxImportPerRun,
          streamedCount,
        },
        elapsedMs: Date.now() - started,
      });
      appendLog(task.taskId, `同步${shopLabel}商品脚本触发自愈回退（${res.stage}）：${res.reason}`, 2);
      return;
    }

    const detailErrors = Array.isArray(res.errors) ? res.errors : [];
    for (const line of detailErrors.slice(0, 8)) appendLog(task.taskId, `⚠ 跳过：${line}`, 2);
    const detailWarnings = Array.isArray(res.warnings) ? res.warnings : [];
    for (const line of detailWarnings.slice(0, 8)) appendLog(task.taskId, `⚠ ${line}`, 2);
    const imported = service.importShopProducts({
      taskId: task.taskId,
      products: res.products || [],
      skippedExisting: res.skippedCount || 0,
      remainingNew: res.remainingNew || 0,
      proofImage: res.proofImage || '',
      finalize: true,
    });
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    const totalAdded = imported.totalTaskImportedCount;
    const remHint = imported.remainingNew > 0 ? `，店铺尚有 ${imported.remainingNew} 条未同步（可再次点击「同步」继续）` : '';
    appendLog(
      task.taskId,
      `店铺「售卖中」商品同步完成（耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）：新增 ${totalAdded} 条完整档案，跳过已有 ${imported.skippedCount} 条${remHint}`,
      3,
    );
  }

  function normalizeMatchTitle(str = '') {
    return String(str || '')
      .replace(/#[^\s#]+/g, '')
      .replace(/[\s\p{P}\p{S}]+/gu, '')
      .toLowerCase()
      .trim();
  }

  function titleSimilarityScore(a = '', b = '') {
    const na = normalizeMatchTitle(a);
    const nb = normalizeMatchTitle(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    if (na.length >= 6 && nb.length >= 6 && (na.includes(nb) || nb.includes(na))) return 0.9;
    const bigrams = (s) => {
      const set = new Set();
      for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
      return set;
    };
    const sa = bigrams(na);
    const sb = bigrams(nb);
    if (sa.size === 0 || sb.size === 0) return 0;
    let inter = 0;
    for (const bg of sa) if (sb.has(bg)) inter += 1;
    return (2 * inter) / (sa.size + sb.size);
  }

  /**
   * 仅保留通过当前插件发布/托管的小红书图文记录，过滤账号内历史外部笔记（避免污染已发布列表与赛马榜）。
   * 必须在 claimPublishedXhsNotes 之后调用，确保手机端刚发的待认领笔记已完成真实 xhsNoteId 绑定。
   */
  function filterPluginOwnedXhsRecords(records = []) {
    if (!Array.isArray(records) || records.length === 0) {
      return { matchedRecords: [], skippedExternalCount: 0 };
    }
    const st = store.read();
    const notes = Array.isArray(st.graphicNotes) ? st.graphicNotes : [];
    const queueList = Array.isArray(st.queue) ? st.queue : [];
    const raceList = Array.isArray(st.raceMetrics) ? st.raceMetrics : [];

    const ownedXhsIds = new Set();
    const ownedNoteIds = new Set();
    const ownedTitles = [];

    for (const n of notes) {
      if (!n) continue;
      if (n.id) ownedNoteIds.add(String(n.id).trim());
      const xid = String(n.xhsNoteId || '').trim();
      if (xid) ownedXhsIds.add(xid);
      if (n.title && (n.publishStatus === 'published' || n.publishStatus === 'pending_claim')) {
        ownedTitles.push(String(n.title));
      }
    }
    for (const q of queueList) {
      if (!q) continue;
      if (q.noteId) ownedNoteIds.add(String(q.noteId).trim());
      const xid = String(q.xhsNoteId || '').trim();
      if (xid) ownedXhsIds.add(xid);
    }
    for (const r of raceList) {
      if (!r || (!r.noteId && !r.baseProfileId)) continue;
      const xid = String(r.xhsNoteId || '').trim();
      if (xid) ownedXhsIds.add(xid);
      if (r.noteId) ownedNoteIds.add(String(r.noteId).trim());
    }

    const matchedRecords = [];
    let skippedExternalCount = 0;
    for (const rec of records) {
      if (!rec) continue;
      const xid = String(rec.xhsNoteId || (String(rec.platform || '').toLowerCase() === 'xhs' ? rec.douyinNoteId : '') || '').trim();
      const nid = String(rec.noteId || '').trim();
      const matchedById = (xid && ownedXhsIds.has(xid)) || (nid && ownedNoteIds.has(nid));
      const matchedByTitle = !matchedById && !xid && Boolean(rec.title)
        && ownedTitles.some((t) => titleSimilarityScore(t, rec.title) >= 0.65);
      if (matchedById || matchedByTitle) {
        matchedRecords.push(rec);
      } else {
        skippedExternalCount += 1;
      }
    }
    return { matchedRecords, skippedExternalCount };
  }

  function claimPublishedXhsNotes(records = []) {
    if (!Array.isArray(records) || records.length === 0) return { claimedCount: 0, claimedIds: [] };
    const claimedIds = [];
    const nowIso = new Date().toISOString();
    const isSyntheticId = (v) => /^(?:xhs_ark_|xhs_prod_|dy_(?:note|vid)_|note_dy_|vid_dy_)/i.test(String(v || '').trim());
    const metricKeys = ['exposure', 'browse', 'clicks', 'likes', 'saves', 'comments', 'shares', 'orders', 'gmv'];
    store.mutate((st) => {
      const notes = Array.isArray(st.graphicNotes) ? st.graphicNotes : [];
      const raceList = Array.isArray(st.raceMetrics) ? st.raceMetrics : [];
      const queueList = Array.isArray(st.queue) ? st.queue : [];
      const mergeMetrics = (dest, src) => {
        if (!dest || !src) return;
        for (const k of metricKeys) {
          dest[k] = Math.max(Number(dest[k] || 0), Number(src[k] || 0));
        }
        if (src.createdAt && String(src.createdAt) < String(dest.createdAt || '')) dest.createdAt = src.createdAt;
      };
      for (const rec of records) {
        if (!rec || (!rec.xhsNoteId && !rec.douyinNoteId && !rec.title)) continue;
        const xid = String(rec.xhsNoteId || (String(rec.platform || '').toLowerCase() === 'xhs' ? rec.douyinNoteId : '') || '').trim();
        if (!xid && !rec.title) continue;

        // 1) 精确已绑定真实 xhsNoteId 的已发布本地图文
        let targetNote = xid
          ? notes.find((n) => n && n.publishStatus === 'published' && String(n.xhsNoteId || '').trim() === xid)
          : null;
        // 2) 兼容旧数据：已发布本地图文仍为空或合成 xhs_ark_*，按标题认领并升级为真实 xhsNoteId
        if (!targetNote && xid && rec.title) {
          let best = null;
          let bestScore = 0;
          for (const n of notes) {
            if (!n || n.publishStatus !== 'published') continue;
            const nid = String(n.xhsNoteId || '').trim();
            if (nid && !isSyntheticId(nid)) continue;
            const sc = titleSimilarityScore(n.title, rec.title);
            if (sc >= 0.65 && sc > bestScore) {
              bestScore = sc;
              best = n;
            }
          }
          targetNote = best;
        }
        // 3) 未发布/手机端已发待认领图文：继续按标题模糊认领
        let pendingClaim = false;
        if (!targetNote && rec.title) {
          let bestNote = null;
          let bestScore = 0;
          for (const n of notes) {
            if (!n || n.publishStatus === 'published') continue;
            const sc = titleSimilarityScore(n.title, rec.title);
            if (sc >= 0.65 && sc > bestScore) {
              bestScore = sc;
              bestNote = n;
            }
          }
          if (bestNote) {
            targetNote = bestNote;
            pendingClaim = true;
          }
        }
        if (!targetNote) continue;

        const wasPending = targetNote.publishStatus !== 'published';
        targetNote.platform = 'xhs';
        if (xid) targetNote.xhsNoteId = xid;
        // 小红书笔记只保留 xhsNoteId，清理历史上误写入的 douyinNoteId / 合成占位
        if (targetNote.douyinNoteId && (isSyntheticId(targetNote.douyinNoteId) || targetNote.douyinNoteId === targetNote.xhsNoteId)) {
          delete targetNote.douyinNoteId;
        }
        if (pendingClaim || wasPending) {
          targetNote.publishStatus = 'published';
          targetNote.publishedAt = rec.publishedAt || targetNote.publishedAt || nowIso;
          targetNote.updatedAt = nowIso;
          for (const q of queueList) {
            if (q && (q.noteId === targetNote.id || q.refId === targetNote.id)) {
              q.publishStatus = 'published';
              q.checked = false;
              q.platform = 'xhs';
              q.updatedAt = nowIso;
            }
          }
          claimedIds.push(targetNote.id);
        }

        // 合并赛马记录：本地已有关联行 + 同 xhsNoteId 的未关联重复行去重合并
        let linkedRace = raceList.find((r) => r && r.noteId === targetNote.id) || null;
        const externalIdx = xid
          ? raceList.findIndex((r) => r && r !== linkedRace
            && (String(r.xhsNoteId || '').trim() === xid || String(r.douyinNoteId || '').trim() === xid))
          : -1;
        const externalRace = externalIdx >= 0 ? raceList[externalIdx] : null;
        if (linkedRace) {
          if (externalRace) {
            mergeMetrics(linkedRace, externalRace);
            raceList.splice(externalIdx, 1);
          }
          linkedRace.noteId = targetNote.id;
          linkedRace.baseProfileId = targetNote.baseProfileId || linkedRace.baseProfileId || '';
          linkedRace.platform = 'xhs';
          if (xid) linkedRace.xhsNoteId = xid;
          delete linkedRace.douyinNoteId;
          linkedRace.title = targetNote.title || linkedRace.title;
          linkedRace.image = (Array.isArray(targetNote.images) && targetNote.images[0]) || linkedRace.image || '001.jpg';
          linkedRace.metricsSyncedAt = nowIso;
        } else if (externalRace) {
          externalRace.noteId = targetNote.id;
          externalRace.baseProfileId = targetNote.baseProfileId || externalRace.baseProfileId || '';
          externalRace.platform = 'xhs';
          if (xid) externalRace.xhsNoteId = xid;
          delete externalRace.douyinNoteId;
          externalRace.title = targetNote.title || externalRace.title;
          externalRace.image = (Array.isArray(targetNote.images) && targetNote.images[0]) || externalRace.image || '001.jpg';
          externalRace.metricsSyncedAt = nowIso;
        } else if (xid) {
          raceList.unshift({
            id: `race_xhs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
            contentType: 'note',
            platform: 'xhs',
            noteId: targetNote.id,
            baseProfileId: targetNote.baseProfileId || '',
            xhsNoteId: xid,
            title: targetNote.title || rec.title || '未命名小红书笔记',
            image: (Array.isArray(targetNote.images) && targetNote.images[0]) || '001.jpg',
            exposure: Number(rec.exposure) || 0,
            browse: Number(rec.browse) || 0,
            clicks: Number(rec.clicks) || 0,
            likes: Number(rec.likes) || 0,
            saves: Number(rec.saves) || 0,
            comments: Number(rec.comments) || 0,
            shares: Number(rec.shares) || 0,
            orders: Number(rec.orders) || 0,
            gmv: Number(rec.gmv) || 0,
            daysOnline: 1,
            daysZeroExposure: ((Number(rec.exposure) || 0) + (Number(rec.browse) || 0)) > 0 ? 0 : 1,
            status: (Number(rec.orders) || 0) > 0 ? '优胜加推' : '观察中',
            publishedAt: rec.publishedAt || targetNote.publishedAt || nowIso,
            metricsSyncedAt: nowIso,
          });
        }
      }
      st.raceMetrics = raceList;
    });
    return { claimedCount: claimedIds.length, claimedIds };
  }

  async function runFetchMetrics(task) {
    if (task.contextRefs && task.contextRefs.mode === 'sync_products') {
      return runSyncShopProducts(task);
    }
    const started = Date.now();
    const selectors = selectorsStore.read();
    const rawState = store.read();
    const douyinEnabled = isPlatformEnabled(rawState, 'douyin');
    const xhsEnabled = isPlatformEnabled(rawState, 'xhs');
    // 取数按启用平台隔离：停用抖音后不再抓取/回写抖音侧在投记录，严禁偷偷调用抖店脚本
    const state = scopeStateByPlatforms(rawState);
    const platformHint = String(task.contextRefs?.platform || '').toLowerCase();
    const filterType = String(task.contextRefs?.contentType || 'all').toLowerCase();

    if (platformHint === 'douyin' && !douyinEnabled) {
      updateTaskState(task.taskId, {
        status: 'failed',
        error: '抖音平台已停用，已跳过抖音数据同步',
        elapsedMs: Date.now() - started,
      });
      appendLog(task.taskId, '抖音平台已停用，已拦截抖音数据同步请求', 1);
      return;
    }

    // Xiaohongshu Creator + Ark (千帆) auto-sync & mobile-published auto-claim
    if (platformHint === 'xhs' || (!platformHint && xhsEnabled && !douyinEnabled)) {
      if (!xhsEnabled) {
        updateTaskState(task.taskId, {
          status: 'failed',
          error: '小红书平台已停用，已跳过小红书数据同步',
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, '小红书平台已停用，已拦截小红书数据同步请求', 1);
        return;
      }
      const xhsFetchExec = resolvePlatformCapability({ platform: 'xhs', contentType: 'note', action: 'sync' });
      if (!xhsFetchExec) {
        updateTaskState(task.taskId, {
          status: 'failed',
          error: '小红书平台包未声明图文数据同步能力',
          elapsedMs: Date.now() - started,
        });
        return;
      }
      appendLog(task.taskId, '正在连接小红书创作者服务平台 + 千帆后台抓取笔记数据并自动认领已发布作品…', 1);
      const authShot = makeAuthScreenshotTarget(task.taskId);
      const xhsRes = await runEgoScript(xhsFetchExec.script, {
        taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
        enableArkEnrich: true,
        ...authShot,
      }, (step, msg) => appendLog(task.taskId, msg, step));

      if (!xhsRes.ok) {
        if (xhsRes.code === 'WAITING_AUTH') {
          try {
            service.syncRaceMetrics({ taskId: task.taskId, records: [], errors: [xhsRes.reason] });
          } catch { /* expected circuit breaker */ }
          updateTaskState(task.taskId, {
            status: 'waiting_auth',
            authPrompt: buildAuthPrompt(xhsRes, 'https://creator.xiaohongshu.com/login'),
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `小红书取数已暂停等待扫码登录（历史数据完好）：${xhsRes.reason}`, 2);
          return;
        }
        updateTaskState(task.taskId, {
          status: 'failed',
          error: xhsRes.reason || '小红书数据同步失败',
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `小红书取数失败：${xhsRes.reason}`, 2);
        return;
      }

      const xhsRecords = Array.isArray(xhsRes.records) ? xhsRes.records : [];
      // 空结果语义（S10）：区分「账号确实没笔记」与「接口全挂」，后者不得静默 ok。
      const noteCountHint = String(xhsRes.noteCountHint || '');
      if (noteCountHint === 'api_failed') {
        const errMsg = `小红书笔记数据接口未命中：${(xhsRes.noteErrors || []).join('；') || '无可用返回'}，本次未覆盖历史数据`;
        updateTaskState(task.taskId, {
          status: 'failed',
          error: errMsg,
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `⚠ ${errMsg}`, 2);
        return;
      }
      if (noteCountHint === 'account_empty') {
        appendLog(task.taskId, '创作者后台确认：该账号暂未发布笔记（健康空结果，非接口故障）', 3);
      }
      const claimed = claimPublishedXhsNotes(xhsRecords);
      const { matchedRecords, skippedExternalCount } = filterPluginOwnedXhsRecords(xhsRecords);
      const syncOut = service.syncRaceMetrics({
        taskId: task.taskId,
        records: matchedRecords.map((r) => ({ contentType: 'note', ...r })),
        errors: [],
      });
      const skipHint = skippedExternalCount > 0 ? `（已忽略 ${skippedExternalCount} 篇账号历史外部笔记）` : '';
      updateTaskState(task.taskId, {
        status: 'done',
        stepIndex: 3,
        elapsedMs: Date.now() - started,
        resultSummary: `已同步 ${matchedRecords.length} 篇本插件小红书图文${skipHint}，自动认领 ${claimed.claimedCount} 篇手机端已发作品`,
      });
      appendLog(
        task.taskId,
        `同步完成：仅同步本插件发布的 ${matchedRecords.length} 篇小红书图文${skipHint}，自动认领 ${claimed.claimedCount} 篇，更新 ${syncOut.updatedCount || 0} 条赛马记录`,
        3,
      );
      return;
    }
    const liveCards = (filterType === 'note' || filterType === 'video')
      ? []
      : state.raceMetrics.filter((r) => r.status !== '已下架' && runtimeContentType(r) === 'card' && raceMetricPlatform(r, state) !== 'xhs');
    const allLiveNotes = (filterType === 'card' || filterType === 'video')
      ? []
      : state.raceMetrics.filter((r) => r.status !== '已下架' && runtimeContentType(r) === 'note');
    const xhsLiveNotes = allLiveNotes.filter((r) => raceMetricPlatform(r, state) === 'xhs');
    const liveNotes = allLiveNotes.filter((r) => raceMetricPlatform(r, state) !== 'xhs');
    const liveVideos = (filterType === 'card' || filterType === 'note')
      ? []
      : state.raceMetrics.filter((r) => r.status !== '已下架' && runtimeContentType(r) === 'video');

    const mergedRecords = [];
    const partialFailures = [];
    let succeededCarriers = 0;

    if (douyinEnabled && (liveCards.length > 0 || (filterType !== 'note' && filterType !== 'video' && liveNotes.length === 0 && liveVideos.length === 0))) {
      const targetProductIds = liveCards.map((r) => r.douyinProductId).filter(Boolean);
      appendLog(task.taskId, `正在通过 XHR/Fetch JSON 同步 ${liveCards.length} 条在投商品卡数据`, 1);
      const authShot = makeAuthScreenshotTarget(task.taskId);
      const cardSyncExec = resolveExec({ platform: DEFAULT_PLATFORM, contentType: 'card', action: 'sync' });
      const res = await runEgoScript(cardSyncExec.script, {
        taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
        selectors: selectors[cardSyncExec.selectors] || {},
        targetProductIds,
        ...authShot,
      }, (step, msg) => appendLog(task.taskId, msg, step));

      if (!res.ok) {
        if (res.code === 'WAITING_AUTH') {
          try {
            service.syncRaceMetrics({ taskId: task.taskId, records: [], errors: [res.reason] });
          } catch { /* expected circuit breaker */ }
          updateTaskState(task.taskId, {
            status: 'waiting_auth',
            authPrompt: buildAuthPrompt(res, selectors.douyin?.metricsUrl || 'https://fxg.jinritemai.com/login/common'),
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `已熔断并暂停（历史数据完好）：${res.reason}`, 2);
          return;
        }
        partialFailures.push({
          label: '商品卡',
          site: cardSyncExec.site,
          skillName: cardSyncExec.skill,
          res,
        });
        appendLog(task.taskId, `商品卡取数暂未命中（${res.stage}：${res.reason}），继续同步其余载体…`, 2);
      } else {
        succeededCarriers += 1;
        for (const rec of (res.records || [])) mergedRecords.push({ contentType: 'card', ...rec });
      }
    }

    if (douyinEnabled && (liveNotes.length > 0 || (filterType === 'note' && xhsLiveNotes.length === 0))) {
      const targetNoteIds = liveNotes.map((r) => r.douyinNoteId).filter(Boolean);
      const targetTitles = liveNotes.map((r) => r.title).filter(Boolean);
      appendLog(task.taskId, `正在通过罗盘 XHR/Fetch JSON 同步 ${liveNotes.length} 条带货图文曝光/点击/出单数据`, 2);
      const authShot = makeAuthScreenshotTarget(task.taskId);
      const noteSyncExec = resolveExec({ platform: DEFAULT_PLATFORM, contentType: 'note', action: 'sync' });
      const noteRes = await runEgoScript(noteSyncExec.script, {
        taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
        selectors: selectors[noteSyncExec.selectors] || {},
        targetNoteIds,
        targetTitles,
        ...authShot,
      }, (step, msg) => appendLog(task.taskId, msg, step));

      if (!noteRes.ok) {
        if (noteRes.code === 'WAITING_AUTH') {
          if (mergedRecords.length > 0) {
            service.syncRaceMetrics({ records: mergedRecords, errors: [] });
            appendLog(task.taskId, `已先保底落库已同步的 ${mergedRecords.length} 条数据`, 2);
          }
          try {
            service.syncRaceMetrics({ taskId: task.taskId, records: [], errors: [noteRes.reason] });
          } catch { /* expected circuit breaker */ }
          updateTaskState(task.taskId, {
            status: 'waiting_auth',
            authPrompt: buildAuthPrompt(noteRes, selectors.douyinNote?.analyticsUrl || 'https://compass.jinritemai.com'),
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `图文罗盘取数已熔断并暂停（历史数据完好）：${noteRes.reason}`, 2);
          return;
        }
        partialFailures.push({
          label: '图文',
          site: noteSyncExec.site,
          skillName: noteSyncExec.skill,
          res: noteRes,
        });
        appendLog(task.taskId, `图文罗盘取数异常（${noteRes.stage}：${noteRes.reason}），继续同步其余载体…`, 2);
      } else {
        succeededCarriers += 1;
        for (const rec of (noteRes.records || [])) mergedRecords.push({ contentType: 'note', ...rec });
      }
    }

    if (xhsEnabled && (xhsLiveNotes.length > 0 || filterType === 'note' || filterType === 'all')) {
      const xhsSyncExec = resolvePlatformCapability({ platform: 'xhs', contentType: 'note', action: 'sync' });
      if (xhsSyncExec) {
        appendLog(task.taskId, `正在通过小红书创作者后台 + 千帆同步 ${xhsLiveNotes.length} 条小红书图文数据`, 2);
        const authShot = makeAuthScreenshotTarget(task.taskId);
        const xhsRes = await runEgoScript(xhsSyncExec.script, {
          taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
          enableArkEnrich: true,
          ...authShot,
        }, (step, msg) => appendLog(task.taskId, msg, step));

        if (!xhsRes.ok) {
          if (xhsRes.code === 'WAITING_AUTH') {
            if (mergedRecords.length > 0) {
              service.syncRaceMetrics({ records: mergedRecords, errors: [] });
              appendLog(task.taskId, `已先保底落库已同步的 ${mergedRecords.length} 条数据`, 2);
            }
            try {
              service.syncRaceMetrics({ taskId: task.taskId, records: [], errors: [xhsRes.reason] });
            } catch { /* expected circuit breaker */ }
            updateTaskState(task.taskId, {
              status: 'waiting_auth',
              authPrompt: buildAuthPrompt(xhsRes, 'https://creator.xiaohongshu.com/login'),
              elapsedMs: Date.now() - started,
            });
            appendLog(task.taskId, `小红书取数已熔断并暂停（历史数据完好）：${xhsRes.reason}`, 2);
            return;
          }
          partialFailures.push({
            label: '小红书图文',
            site: xhsSyncExec.site,
            skillName: xhsSyncExec.skill,
            res: xhsRes,
          });
          appendLog(task.taskId, `小红书取数异常（${xhsRes.stage}：${xhsRes.reason}），继续同步其余载体…`, 2);
        } else {
          const xhsRecords = Array.isArray(xhsRes.records) ? xhsRes.records : [];
          if (String(xhsRes.noteCountHint || '') === 'api_failed') {
            const reason = `小红书笔记数据接口未命中：${(xhsRes.noteErrors || []).join('；') || '无可用返回'}`;
            appendLog(task.taskId, `⚠ ${reason}（历史数据保持原样）`, 2);
            partialFailures.push({
              label: '小红书图文',
              site: xhsSyncExec.site,
              skillName: xhsSyncExec.skill,
              res: { ...xhsRes, ok: false, code: 'METRICS_API_FAILED', stage: 'xhs_metrics_api_failed', reason },
            });
          } else {
            const claimed = claimPublishedXhsNotes(xhsRecords);
            const { matchedRecords, skippedExternalCount } = filterPluginOwnedXhsRecords(xhsRecords);
            if (claimed.claimedCount > 0) {
              appendLog(task.taskId, `已自动认领 ${claimed.claimedCount} 篇手机端已发小红书笔记`, 2);
            }
            if (skippedExternalCount > 0) {
              appendLog(task.taskId, `已过滤 ${skippedExternalCount} 篇非本插件发布的账号历史笔记，仅同步本插件图文`, 2);
            }
            succeededCarriers += 1;
            for (const rec of matchedRecords) mergedRecords.push({ contentType: 'note', platform: 'xhs', ...rec });
          }
        }
      }
    }

    if (douyinEnabled && (liveVideos.length > 0 || filterType === 'video')) {
      const targetVideoIds = liveVideos.map((r) => r.douyinVideoId).filter(Boolean);
      const targetTitles = liveVideos.map((r) => r.title).filter(Boolean);
      appendLog(task.taskId, `正在通过罗盘 XHR/Fetch JSON 同步 ${liveVideos.length} 条带货视频播放/点击/出单数据`, 2);
      const authShot = makeAuthScreenshotTarget(task.taskId);
      const videoSyncExec = resolveExec({ platform: DEFAULT_PLATFORM, contentType: 'video', action: 'sync' });
      const vidRes = await runEgoScript(videoSyncExec.script, {
        taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
        selectors: selectors[videoSyncExec.selectors] || {},
        targetVideoIds,
        targetTitles,
        ...authShot,
      }, (step, msg) => appendLog(task.taskId, msg, step));

      if (!vidRes.ok) {
        if (vidRes.code === 'WAITING_AUTH') {
          if (mergedRecords.length > 0) {
            service.syncRaceMetrics({ records: mergedRecords, errors: [] });
            appendLog(task.taskId, `已先保底落库已同步的 ${mergedRecords.length} 条数据`, 2);
          }
          try {
            service.syncRaceMetrics({ taskId: task.taskId, records: [], errors: [vidRes.reason] });
          } catch { /* expected circuit breaker */ }
          updateTaskState(task.taskId, {
            status: 'waiting_auth',
            authPrompt: buildAuthPrompt(vidRes, selectors.douyinVideo?.analyticsUrl || 'https://compass.jinritemai.com'),
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `视频罗盘取数已熔断并暂停（历史数据完好）：${vidRes.reason}`, 2);
          return;
        }
        partialFailures.push({
          label: '视频',
          site: videoSyncExec.site,
          skillName: videoSyncExec.skill,
          res: vidRes,
        });
        appendLog(task.taskId, `视频罗盘取数异常（${vidRes.stage}：${vidRes.reason}）`, 2);
      } else {
        succeededCarriers += 1;
        for (const rec of (vidRes.records || [])) mergedRecords.push({ contentType: 'video', ...rec });
      }
    }

    if (partialFailures.length > 0) {
      if (mergedRecords.length > 0) {
        service.syncRaceMetrics({ records: mergedRecords, errors: [] });
        appendLog(task.taskId, `已先保底落库已同步的 ${mergedRecords.length} 条数据`, 2);
      }
      const firstFail = partialFailures[0];
      updateTaskState(task.taskId, {
        status: 'needs_fallback',
        runnerMode: 'agent_fallback',
        error: partialFailures.map((f) => `${f.label}：${f.res.reason}`).join('；'),
        fallbackContext: {
          site: firstFail.site,
          skillName: firstFail.skillName,
          code: firstFail.res.code,
          stage: firstFail.res.stage,
          reason: firstFail.res.reason,
          url: firstFail.res.url || '',
          snapshot: firstFail.res.snapshot || '',
        },
        elapsedMs: Date.now() - started,
      });
      appendLog(task.taskId, `${firstFail.label}取数脚本触发自愈回退（${firstFail.res.stage}）：${firstFail.res.reason}`, 2);
      return;
    }

    service.syncRaceMetrics({ taskId: task.taskId, records: mergedRecords, errors: [] });
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    appendLog(task.taskId, `已同步 ${mergedRecords.length} 条曝光/点击/出单数据（耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）`, 3);
  }

  async function runDelistProduct(task) {
    const started = Date.now();
    const selectors = selectorsStore.read();
    const raceIds = (task.contextRefs && task.contextRefs.raceIds) || [];
    const manualSingle = Boolean(task.contextRefs && task.contextRefs.manualSingle);
    const state = store.read();
    const targets = state.raceMetrics.filter((r) => raceIds.includes(r.id) && r.status !== '已下架');

    appendLog(
      task.taskId,
      manualSingle
        ? `准备逐条复检防误删硬锁（非主品锚点 + 0曝光 + 0出单）后单独下架 ${targets.length} 条商品卡`
        : `准备逐条复检防误删硬锁后下架 ${targets.length} 条连续零曝光零出单衍生作品`,
      0,
    );
    const succeededRecords = [];

    for (let i = 0; i < targets.length; i += 1) {
      const m0 = targets[i];
      const curState = store.read();
      const curMetric = (curState.raceMetrics || []).find((r) => r.id === m0.id);
      if (!curMetric) {
        if (succeededRecords.length > 0) service.syncRaceMetrics({ records: succeededRecords, errors: [], manualSingle });
        const msg = `下架前复核失败：赛马记录不存在（${m0.id}）`;
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, msg, 2);
        return;
      }
      if (curMetric.status === '已下架') {
        appendLog(task.taskId, `[${i + 1}/${targets.length}] 「${curMetric.title}」已是已下架状态，跳过重复执行`, 2);
        continue;
      }
      const cleanDays = Number(curState.quota?.cleanDays || 7);
      const skipCleanDays = manualSingle || Boolean(task.contextRefs?.manualSingle);
      try {
        assertCleanupRuntimeGuard({
          state: curState,
          metric: curMetric,
          cleanDays,
          skipCleanDays,
          priorCount: succeededRecords.length,
        });
      } catch (err) {
        if (succeededRecords.length > 0) service.syncRaceMetrics({ records: succeededRecords, errors: [], manualSingle });
        const msg = String(err && err.message ? err.message : err);
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, `执行期防误删硬锁拦截「${curMetric.title || curMetric.id}」：${msg}`, 2);
        return;
      }
      const m = curMetric;
      const isVideo = m.contentType === 'video' || Boolean(m.videoId);
      const isNote = !isVideo && (m.contentType === 'note' || Boolean(m.noteId) || Boolean(m.xhsNoteId) || Boolean(m.douyinNoteId));
      const cType = isVideo ? 'video' : (isNote ? 'note' : 'card');
      const cleanupPlatform = raceMetricPlatform(m, curState);
      const cleanupExec = resolvePlatformCapability({ platform: cleanupPlatform, contentType: cType, action: 'cleanup' });
      const cleanupPack = getPlatform(cleanupPlatform);
      if (!cleanupExec) {
        if (succeededRecords.length > 0) service.syncRaceMetrics({ records: succeededRecords, errors: [], manualSingle });
        const msg = `${cleanupPack ? cleanupPack.label : cleanupPlatform}暂不支持自动清理${isNote ? '图文' : (isVideo ? '视频' : '商品卡')}，已拒绝执行`;
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, msg, 2);
        return;
      }
      if (cleanupPack && !isPlatformEnabled(curState, cleanupPlatform)) {
        if (succeededRecords.length > 0) service.syncRaceMetrics({ records: succeededRecords, errors: [], manualSingle });
        const msg = `${cleanupPack.label}平台包已停用，请先在 配置 → 规则 里启用`;
        updateTaskState(task.taskId, { status: 'failed', runnerMode: 'script', error: msg, elapsedMs: Date.now() - started });
        appendLog(task.taskId, msg, 2);
        return;
      }
      appendLog(
        task.taskId,
        isVideo
          ? `[${i + 1}/${targets.length}] 清理零播放视频「${m.title}」(${m.douyinVideoId || m.videoId || ''})`
          : (isNote
            ? `[${i + 1}/${targets.length}] 清理零曝光图文「${m.title}」(${m.douyinNoteId || m.noteId || ''})`
            : `[${i + 1}/${targets.length}] 下架副卡「${m.title}」(${m.douyinProductId})`),
        1,
      );
      const authShot = makeAuthScreenshotTarget(task.taskId);
      const proofShot = makeProofScreenshotTarget(task.taskId, isVideo ? 'video_cleanup' : (isNote ? 'note_cleanup' : 'delist'));
      const res = await runEgoScript(
        cleanupExec.script,
        isVideo
          ? {
            taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
            selectors: selectors[cleanupExec.selectors] || {},
            douyinVideoId: m.douyinVideoId || '',
            title: m.title || '',
            ...authShot,
            ...proofShot,
          }
          : (isNote
            ? {
              taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
              selectors: selectors[cleanupExec.selectors] || {},
              douyinNoteId: m.douyinNoteId || '',
              title: m.title || '',
              ...authShot,
              ...proofShot,
            }
            : {
              taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
              selectors: selectors[cleanupExec.selectors] || {},
              douyinProductId: m.douyinProductId,
              ...authShot,
              ...proofShot,
            }),
        (step, msg) => appendLog(task.taskId, msg, step),
      );

      if (!res.ok) {
        if (succeededRecords.length > 0) {
          service.syncRaceMetrics({ records: succeededRecords, errors: [], manualSingle });
        }
        if (res.code === 'WAITING_AUTH') {
          updateTaskState(task.taskId, {
            status: 'waiting_auth',
            error: res.reason,
            authPrompt: buildAuthPrompt(
              res,
              isVideo
                ? (selectors.douyinVideo?.managementUrl || 'https://fxg.jinritemai.com/login/common')
                : (isNote
                  ? (selectors.douyinNote?.managementUrl || 'https://fxg.jinritemai.com/login/common')
                  : (selectors.douyin?.productListUrl || 'https://fxg.jinritemai.com/login/common')),
            ),
            elapsedMs: Date.now() - started,
          });
          appendLog(task.taskId, `已暂停（0 Token）：${res.reason}`, 2);
          return;
        }
        updateTaskState(task.taskId, {
          status: 'needs_fallback',
          runnerMode: 'agent_fallback',
          error: res.reason,
          fallbackContext: {
            site: cleanupExec.site,
            skillName: cleanupExec.skill,
            code: res.code,
            stage: res.stage,
            reason: res.reason,
            url: res.url || '',
            snapshot: res.snapshot || '',
            raceId: m.id,
            noteId: m.noteId || '',
            douyinNoteId: m.douyinNoteId || '',
            videoId: m.videoId || '',
            douyinVideoId: m.douyinVideoId || '',
            douyinProductId: m.douyinProductId,
          },
          elapsedMs: Date.now() - started,
        });
        appendLog(task.taskId, `${isVideo ? '视频清理' : (isNote ? '图文清理' : '下架')}脚本触发自愈回退（${res.stage}）：${res.reason}`, 2);
        return;
      }

      succeededRecords.push({
        id: m.id,
        contentType: cType,
        baseProfileId: m.baseProfileId,
        noteId: m.noteId || '',
        videoId: m.videoId || '',
        status: '已下架',
        delistProofImage: res.proofImage || '',
      });
      if (res.proofImage) {
        appendLog(task.taskId, `已核验抖店状态（${res.statusText || (isVideo || isNote ? '已清理' : '已下架')}）并截取网页凭证`, 2);
      }
      if (i < targets.length - 1 && !egoExecutor) {
        await sleep(randomJitterMs([5, 12]));
      }
    }

    service.syncRaceMetrics({ taskId: task.taskId, records: succeededRecords, errors: [], manualSingle });
    updateTaskState(task.taskId, { elapsedMs: Date.now() - started });
    appendLog(task.taskId, `已完成清理/下架 ${succeededRecords.length} 条记录并同步赛马榜状态`, 3);
  }

  async function executeTask(taskId, { explicit = false } = {}) {
    if (activeRuns.has(taskId)) return service.getTask(taskId);
    const task = service.getTask(taskId);
    if (!task) throw new Error(`未找到任务：${taskId}`);
    if (task.status === 'failed' && String(task.error || '') === '已手动取消' && !explicit) {
      return task;
    }
    const liveTaskFlag = isLiveVideoTask(task);
    if (liveTaskFlag) {
      const ahead = findActiveLiveVideoTask(taskId);
      if (ahead) {
        const existingCk = { ...(task.checkpoints || {}) };
        const alreadyQueued = Boolean(existingCk.waitingInLiveQueue);
        updateTaskState(taskId, {
          status: 'running',
          runnerMode: 'script',
          error: '',
          checkpoints: {
            ...existingCk,
            waitingInLiveQueue: {
              queuedAt: Number(existingCk.waitingInLiveQueue?.queuedAt || Date.now()),
              aheadTaskId: ahead.taskId,
            },
          },
        });
        if (!alreadyQueued) {
          appendLog(
            taskId,
            `即梦当前有实况/视频任务（${ahead.taskId}）正在生成中，已自动加入排队队列，前序完成后将自动提交即梦生成…`,
            0,
          );
        }
        return service.getTask(taskId);
      }
      if (task.checkpoints?.waitingInLiveQueue) {
        updateTaskState(taskId, {
          checkpoints: { ...(task.checkpoints || {}), waitingInLiveQueue: null },
        });
      }
    }

    activeRuns.add(taskId);
    cancelledTasks.delete(taskId);

    updateTaskState(taskId, {
      status: 'running',
      runnerMode: 'script',
      error: '',
      authPrompt: null,
      fallbackContext: null,
      stepIndex: 0,
    });

    try {
      if (task.command === 'generate_image') await runGenerateImage(task);
      else if (task.command === 'publish_product') await runPublishProduct(task);
      else if (task.command === 'fetch_metrics') await runFetchMetrics(task);
      else if (task.command === 'delist_product') await runDelistProduct(task);
      else throw new Error(`未知指令：${task.command}`);
    } catch (err) {
      const errMsg = String(err && err.message ? err.message : err);
      const curTkErr = service.getTask(taskId);
      const curCkErr = (curTkErr && curTkErr.checkpoints) || {};
      const prevTransRetry = Number(curCkErr.transientRetry?.retryCount || 0);
      const isNonRetryable = cancelledTasks.has(taskId)
        || /已手动取消|即梦已取消|积分不足|已停用|已下架|已删除|未找到/.test(errMsg);
      if (liveTaskFlag && !isNonRetryable && prevTransRetry < 2) {
        const nextRetry = prevTransRetry + 1;
        const delayMs = nextRetry === 1 ? 30000 : 90000;
        updateTaskState(taskId, {
          status: 'running',
          error: '',
          checkpoints: {
            ...curCkErr,
            waitingInLiveQueue: null,
            transientRetry: { retryCount: nextRetry, lastError: errMsg, nextRetryAt: Date.now() + delayMs },
          },
        });
        appendLog(taskId, `检测到运行瞬时异常（${errMsg.slice(0, 80)}），已保留已完成张数断点，${Math.round(delayMs / 1000)} 秒后自动第 ${nextRetry}/2 次重启…`, 2);
        scheduleRateLimitRetry(taskId, delayMs);
      } else {
        updateTaskState(taskId, {
          status: 'failed',
          error: errMsg,
          checkpoints: { ...curCkErr, waitingInLiveQueue: null, transientRetry: null },
        });
        appendLog(taskId, `执行异常：${errMsg}`);
      }
    } finally {
      activeRuns.delete(taskId);
      if (liveTaskFlag) {
        const latestAfter = service.getTask(taskId);
        const stillHolding = Boolean(
          latestAfter
          && latestAfter.status === 'running'
          && !latestAfter.checkpoints?.waitingInLiveQueue
          && (latestAfter.checkpoints?.pendingLiveVideo?.historyId
            || latestAfter.checkpoints?.rateLimitRetry
            || latestAfter.checkpoints?.transientRetry),
        );
        const pausedForAuth = Boolean(latestAfter && latestAfter.status === 'waiting_auth');
        if (!stillHolding && !pausedForAuth) {
          drainNextQueuedLiveVideoTask();
        }
      }
    }
    return service.getTask(taskId);
  }

  function startTaskAsync(taskId) {
    if (!activeRuns.has(taskId)) {
      executeTask(taskId, { explicit: true }).catch(() => {});
    }
    return service.getTask(taskId);
  }

  async function getJimengMeta({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && jimengMetaCache.data && (now - jimengMetaCache.fetchedAt) < 60000) {
      return jimengMetaCache.data;
    }
    if (jimengMetaInflight && !refresh) return jimengMetaInflight;
    const selectors = selectorsStore.read();
    jimengMetaInflight = runEgoScript('jimeng-meta.mjs', {
      taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
      minCreditsToKeep: Number(selectors.jimeng?.minCreditsToKeep ?? 0),
      refresh: Boolean(refresh),
      scriptTimeoutMs: 25000,
    }).then((res) => {
      const payload = {
        signedIn: Boolean(res && res.signedIn),
        credits: (res && res.credits) || null,
        models: Array.isArray(res && res.models) ? res.models : [],
        defaultModel: (res && res.defaultModel) || selectors.jimeng?.defaultModel || '',
        videoModels: Array.isArray(res && res.videoModels) ? res.videoModels : [],
        defaultVideoModel: (res && res.defaultVideoModel) || selectors.jimeng?.defaultVideoModel || '',
        defaultResolution: (res && res.defaultResolution) || selectors.jimeng?.defaultResolution || '1.5k',
        unlimitedImage: true,
        unlimitedVideo: true,
        closeWatermark: res ? res.closeWatermark !== false : true,
        minCreditsToKeep: Number(selectors.jimeng?.minCreditsToKeep ?? 0),
        error: (res && res.error) || '',
      };
      jimengMetaCache = { data: payload, fetchedAt: Date.now() };
      return payload;
    }).catch((err) => ({
      signedIn: false,
      credits: null,
      models: [],
      defaultModel: '',
      videoModels: [],
      defaultVideoModel: '',
      defaultResolution: selectors.jimeng?.defaultResolution || '1.5k',
      minCreditsToKeep: Number(selectors.jimeng?.minCreditsToKeep ?? 0),
      error: String(err && err.message ? err.message : err),
    })).finally(() => {
      jimengMetaInflight = null;
    });
    return jimengMetaInflight;
  }

  async function planScenesAndCopy({ profileId, count = 3, prompt = '', replace = false } = {}) {
    const state = store.read();
    const profile = (state.baseProfiles || []).find((p) => p.id === profileId) || (state.baseProfiles || [])[0];
    if (!profile) throw new Error('未找到目标商品档案');
    const negWords = state.negativeKeywords || [];
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const isWithin7d = (ts) => {
      if (!ts) return true;
      const ms = Date.parse(String(ts));
      return !Number.isFinite(ms) || ms >= sevenDaysAgo;
    };
    const recentTitleOpenings = [
      ...(state.graphicNotes || []).filter((n) => n && n.title && isWithin7d(n.publishedAt || n.updatedAt)).map((n) => n.title),
      ...(state.queue || []).filter((q) => q && (q.contentType === 'note' || q.noteId) && q.title && isWithin7d(q.createdAt || q.updatedAt)).map((q) => q.title),
      ...(state.raceMetrics || []).filter((r) => r && (r.contentType === 'note' || r.noteId) && r.status !== '已下架' && r.title && isWithin7d(r.createdAt || r.updatedAt)).map((r) => r.title),
    ].filter((t, i, arr) => t && arr.indexOf(t) === i);
    const planned = await planProductScenesAndCopy({
      dshCtx: getDshCtx(),
      profile,
      count,
      userPrompt: prompt,
      negativeKeywords: negWords,
      recentTitleOpenings,
    });
    // 优先匹配全店实拍场景库（实拍优先 > 赛马赢家 > 人群卖点契合），自动挂载现成实拍图，省去文生场景图积分
    const sharedLib = Array.isArray(state.sceneLibrary) ? state.sceneLibrary : [];
    const matchedReal = matchRealScenesForProduct({
      sceneLibrary: sharedLib,
      profile,
      audienceProfile: planned.audienceProfile,
      count: planned.scenes.length,
    }).filter((it) => it && it.image && store.resolveMediaFile(it.image));
    let matchedRealSceneCount = 0;
    const boundScenes = planned.scenes.map((sc, idx) => {
      if (sc.image) return sc;
      const hit = matchedReal[idx];
      if (!hit) return sc;
      matchedRealSceneCount += 1;
      return {
        ...sc,
        scene: hit.name || sc.scene,
        image: hit.image,
        sceneLibraryId: hit.id,
        bgSceneRefId: hit.id,
        sceneSource: hit.source || 'real_shot',
      };
    });
    const saved = service.savePlannedScenes({
      profileId: profile.id,
      audienceProfile: planned.audienceProfile,
      scenes: boundScenes,
      replace,
    });
    return {
      ...saved,
      matchedRealSceneCount,
      engine: planned.engine,
      fallbackReason: planned.fallbackReason,
      elapsedMs: planned.elapsedMs,
    };
  }

  async function createSceneVariant({ profileId, sceneId, prompt = '' } = {}) {
    const state = store.read();
    const profile = (state.baseProfiles || []).find((p) => p.id === profileId);
    if (!profile) throw new Error('未找到目标商品档案');
    const scene = (profile.sceneImages || []).find((s) => s.id === sceneId);
    if (!scene) throw new Error('未找到目标使用场景');
    const variant = await generateSceneVariantCopy({
      dshCtx: getDshCtx(),
      profile,
      scene,
      existingVariants: scene.variants || [],
      userPrompt: prompt,
      negativeKeywords: state.negativeKeywords || [],
    });
    return service.addSceneVariant({
      profileId: profile.id,
      sceneId: scene.id,
      variant,
    });
  }

  // 0-Token 实时提示词预览：供生图/视频弹窗在执行前直接展示真实即梦提示词，支持用户检查与微调
  async function previewPrompt({ profileId = '', contextRefs = {} } = {}) {
    const state = store.read();
    const refs = contextRefs && typeof contextRefs === 'object' ? contextRefs : {};
    const negWords = refs.avoidZeroExposure === false ? [] : (state.negativeKeywords || []);
    const mode = String(refs.mode || '').trim();
    const video = refs.videoId ? (state.shortVideos || []).find((v) => v.id === refs.videoId) : null;
    const note = refs.noteId ? (state.graphicNotes || []).find((n) => n.id === refs.noteId) : null;
    const pid = profileId || refs.profileId || video?.baseProfileId || note?.baseProfileId || '';
    const profile = (state.baseProfiles || []).find((p) => p.id === pid)
      || (state.baseProfiles || []).find((p) => p.cardType === '主卡')
      || (state.baseProfiles || [])[0];
    if (!profile) return { prompt: '', skipPrompt: false, hint: '' };

    const imageEditMode = normalizeImageEditMode(refs.imageEditMode, 'copy_only');
    const productSceneRef = isBgReplaceMode(imageEditMode) ? resolveProductSceneRef(state, profile, refs) : null;
    const { scene: selectedScene, variant: selectedVariant } = resolveSelectedSceneCampaign(state, profile, {
      ...refs,
      sceneId: refs.sceneId || video?.sceneId || note?.sceneId || '',
      variantId: refs.variantId || video?.variantId || note?.variantId || '',
    });
    const pvLoop = resolveLoopContext(state, profile, refs, selectedScene);
    const pvAxisSuffix = pvLoop.variantAxisText ? ` · 单变量「${pvLoop.variantAxisText}」` : '';
    const isMagSafe = /(磁吸|MagSafe)/i.test((profile?.sellingPoints || []).join(' ') + ' ' + (profile?.title || ''));

    // 1) 生成/重生成使用场景图
    if (mode === 'generate_scenes') {
      const existingScenes = Array.isArray(profile.sceneImages) ? profile.sceneImages : [];
      const audTags = normalizeAudienceTags(profile.audienceProfile?.audienceTags, []);
      if (refs.sceneId) {
        const hitIdx = existingScenes.findIndex((sc) => sc && sc.id === refs.sceneId);
        const hitSc = hitIdx >= 0 ? existingScenes[hitIdx] : null;
        if (hitSc) {
          const usedKeys = existingScenes
            .filter((x) => x && x.id !== hitSc.id)
            .map((x, i) => resolveDistinctSceneVisual({ scene: x.scene, visualSetting: x.visualSetting, slotIndex: i, excludeKeys: [] }).presetKey);
          const resolvedVis = resolveDistinctSceneVisual({
            scene: refs.singleScene || hitSc.scene,
            visualSetting: hitSc.visualSetting,
            slotIndex: hitIdx,
            excludeKeys: usedKeys,
          });
          return {
            prompt: buildSceneImagePrompt({
              productName: profile.shortTitle || profile.title || '',
              scene: refs.singleScene || hitSc.scene,
              visualSetting: resolvedVis.visualSetting,
              coreAudience: profile.audienceProfile?.coreAudience || '',
              audienceTags: audTags,
              slotIndex: hitIdx,
              negativeKeywords: negWords,
            }),
            skipPrompt: false,
            hint: `场景图「${refs.singleScene || hitSc.scene}」`,
          };
        }
      }
      const scPlan = await planProductSceneImages({
        dshCtx: null,
        profile,
        copyPacks: state.copyPacks || [],
        count: Math.max(1, Math.min(6, Number(refs.sceneCount) || 3)),
        singleScene: refs.singleScene || '',
        sceneId: refs.sceneId || '',
        negativeKeywords: negWords,
      });
      return {
        prompt: scPlan.items[0]?.prompt || '',
        skipPrompt: false,
        hint: scPlan.items.length > 1 ? `预览第 1 张场景图提示词（共 ${scPlan.items.length} 张）` : `场景图「${scPlan.items[0]?.scene || ''}」`,
      };
    }

    const contentType = (mode === 'regenerate_video' || mode === 'regenerate_video_cover')
      ? 'video'
      : (mode === 'regenerate_note_slot' ? 'note' : (refs.contentType || 'card'));

    // 2) 视频封面生成 / 重生成
    const videoMode = refs.videoMode === 'reuse_main_video'
      ? 'reuse_main_video'
      : (refs.videoMode === 'cover_only' ? 'cover_only' : 'ai_seedance');
    if (contentType === 'video' && (mode === 'regenerate_video_cover' || (!mode && videoMode === 'cover_only'))) {
      const { copyPack: selectedCopyPack, copyAsset: selectedCopyAsset } = resolveSelectedCopy(state, refs, 'video');
      const coverCopyInfo = resolveVideoCoverCopy({
        video,
        profile,
        selectedCopyAsset,
        selectedVariant,
        fallbackTitle: video?.title || profile.shortTitle || profile.title,
      });
      const prompt = productSceneRef
        ? buildBackgroundRefPrompt({
          carrier: 'video',
          aspectRatio: '9:16 竖屏',
          isMagSafe,
          hasHand: null,
          imageEditMode,
          headline: coverCopyInfo.headline,
          subline: coverCopyInfo.subline || selectedCopyPack?.product_card?.main_image_copy?.subline || '',
          overlayCopy: coverCopyInfo.headline,
          lines: coverCopyInfo.lines,
          imageType: '视频封面',
          isPureSceneRef: true,
          negativeKeywords: negWords,
        })
        : buildVideoCoverPrompt({
          profile,
          paradigm: refs.paradigm || video?.paradigm || '开箱上手',
          title: selectedCopyAsset?.title || video?.title || profile.shortTitle || profile.title,
          coverCopy: coverCopyInfo.headline,
          subline: coverCopyInfo.subline || selectedCopyPack?.product_card?.main_image_copy?.subline || '',
          audienceProfile: profile.audienceProfile || null,
          usageScene: selectedScene?.scene || video?.usageScene || '',
          imageEditMode,
          negativeKeywords: negWords,
        });
      return {
        prompt,
        skipPrompt: false,
        hint: `9:16 视频封面 · ${imageEditModeLabel(imageEditMode)}${productSceneRef ? ` · 场景参考「${productSceneRef.scene}」` : ''}`,
      };
    }

    // 3) 视频生成 / 重生成（主图视频全能参考 / 首帧图生视频）
    if (contentType === 'video') {
      if (!mode && videoMode === 'reuse_main_video') {
        return { prompt: '', skipPrompt: true, hint: '0 积分复用主图视频，无需生图/视频提示词' };
      }
      const { copyPack: selectedCopyPack, copyAsset: selectedCopyAsset } = resolveSelectedCopy(state, refs, 'video');
      const sourceVid = resolveSourceMainVideo(profile);
      const vidPlan = await planShortVideo({
        dshCtx: null,
        profile,
        negativeKeywords: negWords,
        complianceRedlines: pvLoop.complianceRedlines,
        paradigm: refs.paradigm || video?.paradigm || '开箱上手',
        videoMode: 'ai_seedance',
        imageEditMode,
        hasSourceVideo: Boolean(sourceVid.filePath),
        hasBgRefImage: Boolean(productSceneRef),
        durationSec: Number(refs.durationSec || video?.durationSec || 5),
        audienceProfile: profile.audienceProfile || null,
        selectedCopyPack,
        selectedCopyAsset,
        selectedScene,
        selectedVariant,
        variantAxis: pvLoop.variantAxis,
        parentWinner: pvLoop.parentWinner,
      });
      return {
        prompt: vidPlan.videoPrompt || '',
        skipPrompt: false,
        hint: `${sourceVid.filePath ? `基于主图视频 ${sourceVid.filename}` : '首帧图生视频'} · ${videoEditModeLabel(imageEditMode)}${pvAxisSuffix}${productSceneRef ? ` · 场景参考「${productSceneRef.scene}」` : ''}`,
      };
    }

    // 4) 带货图文生图 / 单图重生成
    if (contentType === 'note') {
      const imageMode = refs.imageMode === 'reuse_set' ? 'reuse_set' : (refs.imageMode === 'cover_only' ? 'cover_only' : 'ai_ugc');
      if (!mode && imageMode === 'reuse_set') {
        return { prompt: '', skipPrompt: true, hint: '0 积分复用商品套图，无需生图提示词' };
      }
      const { copyPack: selectedCopyPack, copyAsset: selectedCopyAsset } = resolveSelectedCopy(state, refs, 'note');
      const slotIndex = mode === 'regenerate_note_slot' ? Math.max(0, Number(refs.slotIndex) || 0) : 0;
      const sourceMains = resolveSourceMainImages(profile, refs);
      const notePlan = await planGraphicNoteSet({
        dshCtx: null,
        profile,
        negativeKeywords: negWords,
        complianceRedlines: pvLoop.complianceRedlines,
        paradigm: refs.paradigm || note?.paradigm || '开箱实测',
        imageMode: mode === 'regenerate_note_slot' ? 'ai_ugc' : imageMode,
        imageEntries: [{ index: slotIndex, filename: sourceMains[slotIndex] || sourceMains[0], filePath: '' }],
        audienceProfile: profile.audienceProfile || null,
        imageEditMode,
        selectedCopyPack,
        selectedCopyAsset,
        selectedScene,
        selectedVariant,
        variantAxis: pvLoop.variantAxis,
        parentWinner: pvLoop.parentWinner,
      });
      const item = notePlan.items[0] || {};
      const prompt = productSceneRef
        ? buildBackgroundRefPrompt({
          carrier: 'note',
          aspectRatio: '3:4 竖版',
          isMagSafe,
          hasHand: null,
          imageEditMode,
          headline: slotIndex === 0 ? (item.overlayCopy || '') : '',
          subline: slotIndex === 0 ? (selectedVariant?.graphicNote?.coverLines?.[1] || '') : '',
          overlayCopy: item.overlayCopy || '',
          lines: slotIndex === 0 && Array.isArray(selectedVariant?.graphicNote?.coverLines) && selectedVariant.graphicNote.coverLines.length > 0
            ? selectedVariant.graphicNote.coverLines
            : null,
          imageType: item.imageType || '封面',
          isPureSceneRef: true,
          negativeKeywords: negWords,
        })
        : (item.imagePrompt || '');
      return {
        prompt,
        skipPrompt: false,
        hint: `3:4 图文「${item.imageType || '封面'}」· ${imageEditModeLabel(imageEditMode)}${productSceneRef ? ` · 场景参考「${productSceneRef.scene}」` : ''}`,
      };
    }

    // 5) 商品卡生图 / 单张主图重生成
    const { copyPack: selectedCopyPack } = resolveSelectedCopy(state, refs, 'card');
    const slotIndex = mode === 'regenerate_slot' ? Math.max(0, Number(refs.slotIndex) || 0) : 0;
    const baseSetMains = resolveSourceMainImages(profile, refs);
    const cardPlan = await planMainImageSet({
      dshCtx: null,
      profile,
      negativeKeywords: negWords,
      complianceRedlines: pvLoop.complianceRedlines,
      imageEntries: [{ index: slotIndex, filename: baseSetMains[slotIndex] || baseSetMains[0], filePath: '' }],
      imageEditMode,
      selectedCopyPack,
      selectedScene,
      selectedVariant,
      variantAxis: pvLoop.variantAxis,
      parentWinner: pvLoop.parentWinner,
    });
    const item = cardPlan.items[0] || {};
    const prompt = productSceneRef
      ? buildBackgroundRefPrompt({
        carrier: 'card',
        aspectRatio: '1:1',
        isMagSafe,
        hasHand: item.hasHand ?? null,
        imageEditMode,
        headline: slotIndex === 0 ? (selectedCopyPack?.product_card?.main_image_copy?.headline || '') : '',
        subline: slotIndex === 0 ? (selectedCopyPack?.product_card?.main_image_copy?.subline || '') : '',
        overlayCopy: item.overlayCopy || '',
        lines: Array.isArray(item.fabeLines) ? item.fabeLines : null,
        imageType: item.imageType || '首图',
        isPureSceneRef: true,
        negativeKeywords: negWords,
      })
      : (item.imagePrompt || '');
    return {
      prompt,
      skipPrompt: false,
      hint: `1:1 商品卡「${item.imageType || '首图'}」· ${imageEditModeLabel(imageEditMode)}${productSceneRef ? ` · 场景参考「${productSceneRef.scene}」` : ''}`,
    };
  }

  async function deconstructViralRef(viralRefId) {
    const state = store.read();
    const ref = (state.viralRefs || []).find((v) => v.id === viralRefId);
    if (!ref) throw new Error(`未找到爆款参考：${viralRefId}`);
    const out = await deconstructViralBlueprint({
      dshCtx: getDshCtx(),
      viralRef: ref,
      negativeKeywords: state.negativeKeywords || [],
    });
    return service.deconstructViralRef(viralRefId, {
      blueprint: out.blueprint,
      deconstructedPrompt: out.deconstructedPrompt,
    });
  }

  async function autoTagScenePayload(payload = {}) {
    return inferSceneLibraryTags({
      filename: payload.filename || payload.image || '',
      name: payload.name || '',
      notes: payload.notes || '',
      dshCtx: getDshCtx(),
    });
  }

  function collectRecent7dTitles(state) {
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const isWithin7d = (ts) => {
      if (!ts) return true;
      const ms = Date.parse(String(ts));
      return !Number.isFinite(ms) || ms >= sevenDaysAgo;
    };
    return [
      ...(state.graphicNotes || []).filter((n) => n && n.title && isWithin7d(n.publishedAt || n.updatedAt)).map((n) => n.title),
      ...(state.shortVideos || []).filter((v) => v && v.title && isWithin7d(v.publishedAt || v.updatedAt)).map((v) => v.title),
      ...(state.queue || []).filter((q) => q && q.title && isWithin7d(q.createdAt || q.updatedAt)).map((q) => q.title),
      ...(state.raceMetrics || []).filter((r) => r && r.status !== '已下架' && r.title && isWithin7d(r.createdAt || r.updatedAt)).map((r) => r.title),
    ].filter((t, i, arr) => t && arr.indexOf(t) === i);
  }

  function saveTopicCopy({
    profileId,
    sceneId = '',
    variantId = '',
    topic = '',
    funnelTier = '',
    angleTag = '',
    painTrigger = '',
    conversionHook = '',
    sellingPoint = '',
    kocAngle = '',
    visualSuggestion = '',
    carrier = 'note',
    title = '',
    coverStyle = '',
    coverLines = [],
    tierRows = [],
    body = '',
    script = '',
    hashtags = [],
    fabeSlides = [],
    slideCopies = [],
    slidePlan = [],
    scenePreference = null,
    coverImage = '',
    matchedImages = [],
    coverRole = '',
    sceneLibraryId = '',
    matchSummary = '',
  } = {}) {
    const state = store.read();
    const profile = (state.baseProfiles || []).find((p) => p.id === profileId) || (state.baseProfiles || [])[0];
    if (!profile) throw new Error('未找到目标商品档案');
    const safeTopic = String(topic || '').trim();
    const existingScenes = Array.isArray(profile.sceneImages) ? JSON.parse(JSON.stringify(profile.sceneImages)) : [];
    let scIdx = sceneId ? existingScenes.findIndex((s) => s && s.id === sceneId) : -1;
    if (scIdx < 0 && safeTopic) {
      scIdx = existingScenes.findIndex((s) => s && String(s.topic || '').trim() === safeTopic);
    }
    let scObj;
    if (scIdx >= 0) {
      scObj = existingScenes[scIdx];
      if (safeTopic) scObj.topic = safeTopic;
      if (funnelTier) scObj.funnelTier = String(funnelTier).trim();
      if (angleTag) scObj.angleTag = String(angleTag).trim();
      if (painTrigger) scObj.painTrigger = String(painTrigger).trim();
      if (conversionHook) scObj.conversionHook = String(conversionHook).trim();
      if (sellingPoint) scObj.sellingPoint = String(sellingPoint).trim();
      if (kocAngle) scObj.kocAngle = String(kocAngle).trim();
      if (visualSuggestion) scObj.visualSuggestion = String(visualSuggestion).trim();
      if (coverImage) scObj.coverImage = String(coverImage).trim();
      if (coverStyle) scObj.coverStyle = String(coverStyle).trim();
      if (Array.isArray(matchedImages) && matchedImages.length > 0) scObj.matchedImages = matchedImages.filter(Boolean).slice(0, 9);
      if (coverRole) scObj.coverRole = String(coverRole).trim();
      if (sceneLibraryId) scObj.sceneLibraryId = String(sceneLibraryId).trim();
      if (matchSummary) scObj.matchSummary = String(matchSummary).trim();
    } else {
      scObj = {
        id: `scn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        topic: safeTopic || '新机选题',
        funnelTier: String(funnelTier || '').trim(),
        angleTag: String(angleTag || '').trim(),
        painTrigger: String(painTrigger || '').trim(),
        conversionHook: String(conversionHook || '').trim(),
        sellingPoint: String(sellingPoint || (profile.sellingPoints && profile.sellingPoints[0]) || '').trim(),
        kocAngle: String(kocAngle || '').trim(),
        visualSuggestion: String(visualSuggestion || '').trim(),
        scene: safeTopic || '实拍场景',
        painPoint: String(painTrigger || kocAngle || '').trim(),
        visualSetting: '',
        image: '',
        coverImage: String(coverImage || '').trim(),
        coverStyle: String(coverStyle || '').trim(),
        matchedImages: Array.isArray(matchedImages) ? matchedImages.filter(Boolean).slice(0, 9) : [],
        coverRole: String(coverRole || '').trim(),
        sceneLibraryId: String(sceneLibraryId || '').trim(),
        matchSummary: String(matchSummary || '').trim(),
        variants: [],
        activeVariantId: '',
      };
      existingScenes.unshift(scObj);
      scIdx = 0;
    }

    scObj.variants = Array.isArray(scObj.variants) ? scObj.variants : [];
    let targetVar = (variantId ? scObj.variants.find((v) => v && v.id === variantId) : null)
      || scObj.variants.find((v) => v && v.id === scObj.activeVariantId)
      || scObj.variants[0]
      || null;
    const hasCopyPayload = Boolean(
      String(title || '').trim()
      || String(body || '').trim()
      || String(script || '').trim()
      || (Array.isArray(coverLines) && coverLines.length > 0)
      || (Array.isArray(fabeSlides) && fabeSlides.length > 0),
    );
    if (hasCopyPayload) {
      if (!targetVar) {
        targetVar = {
          id: `var_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          name: '变体 A',
          productCard: { title: '', fabeSlides: [] },
          graphicNote: { title: '', coverLines: [], body: '', hashtags: [] },
          shortVideo: { title: '', coverLines: [], script: '', body: '', hashtags: [] },
        };
        scObj.variants.push(targetVar);
      }
      scObj.activeVariantId = targetVar.id;
      const safeCarrier = carrier === 'video' ? 'video' : (carrier === 'card' ? 'card' : 'note');
      const cleanCover = Array.isArray(coverLines) ? coverLines.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 2) : [];
      const cleanTags = Array.isArray(hashtags) ? hashtags.map((x) => String(x || '').replace(/^#+/, '').trim()).filter(Boolean).slice(0, 12) : [];
      if (safeCarrier === 'card') {
        targetVar.productCard = targetVar.productCard || { title: '', fabeSlides: [] };
        if (title) targetVar.productCard.title = String(title).trim();
        if (Array.isArray(fabeSlides) && fabeSlides.length > 0) {
          targetVar.productCard.fabeSlides = fabeSlides;
        } else if (cleanCover.length > 0) {
          targetVar.productCard.fabeSlides = Array.isArray(targetVar.productCard.fabeSlides) && targetVar.productCard.fabeSlides.length > 0
            ? targetVar.productCard.fabeSlides.map((sl, si) => (si === 0 ? { ...sl, lines: cleanCover } : sl))
            : [{ slotIndex: 0, role: 'hook', label: '首图钩子', lines: cleanCover }];
        }
        if (Array.isArray(slidePlan) && slidePlan.length > 0) targetVar.productCard.slidePlan = slidePlan;
        if (scenePreference) targetVar.productCard.scenePreference = scenePreference;
      } else if (safeCarrier === 'video') {
        targetVar.shortVideo = targetVar.shortVideo || { title: '', coverLines: [], script: '', body: '', hashtags: [] };
        if (title) targetVar.shortVideo.title = String(title).trim();
        if (cleanCover.length > 0) targetVar.shortVideo.coverLines = cleanCover;
        if (script) { targetVar.shortVideo.script = String(script).trim(); targetVar.shortVideo.body = String(body || script).trim(); }
        else if (body) targetVar.shortVideo.body = String(body).trim();
        if (cleanTags.length > 0) targetVar.shortVideo.hashtags = cleanTags;
        if (Array.isArray(slidePlan) && slidePlan.length > 0) targetVar.shortVideo.slidePlan = slidePlan;
        if (scenePreference) targetVar.shortVideo.scenePreference = scenePreference;
      } else {
        targetVar.graphicNote = targetVar.graphicNote || { title: '', coverStyle: '', coverLines: [], body: '', hashtags: [] };
        if (title) targetVar.graphicNote.title = String(title).trim();
        if (coverStyle) targetVar.graphicNote.coverStyle = String(coverStyle).trim();
        if (String(coverStyle || '').trim() === 'clean') {
          targetVar.graphicNote.coverLines = [];
        } else if (cleanCover.length > 0) {
          targetVar.graphicNote.coverLines = cleanCover;
        }
        if (Array.isArray(tierRows) && tierRows.length > 0) targetVar.graphicNote.tierRows = tierRows;
        if (Array.isArray(slideCopies) && slideCopies.length > 0) targetVar.graphicNote.slideCopies = slideCopies;
        if (Array.isArray(slidePlan) && slidePlan.length > 0) targetVar.graphicNote.slidePlan = slidePlan;
        if (scenePreference) targetVar.graphicNote.scenePreference = scenePreference;
        if (body) targetVar.graphicNote.body = String(body).trim();
        if (cleanTags.length > 0) targetVar.graphicNote.hashtags = cleanTags;
      }
    }

    // 兜底补齐封面与配图：手动保存或 Agent 兜底写入未指定 coverImage 时，0-Token 自动按选题语义补全封面
    if (!scObj.coverImage) {
      const autoMatched = matchMediaAndSceneForTopic({
        profile,
        sceneLibrary: state.sceneLibrary || [],
        raceMetrics: state.raceMetrics || [],
        carrier: carrier === 'video' ? 'video' : (carrier === 'card' ? 'card' : 'note'),
        topic: scObj.topic || safeTopic,
        title: title || scObj.topic || safeTopic,
        body: body || script || '',
        painTrigger: scObj.painTrigger || '',
        sellingPoint: scObj.sellingPoint || '',
        funnelTier: scObj.funnelTier || '',
        slidePlan: Array.isArray(slidePlan) ? slidePlan : [],
        scenePreference: scenePreference || null,
      });
      if (autoMatched.selectedBaseImages && autoMatched.selectedBaseImages.length > 0) {
        scObj.coverImage = autoMatched.selectedBaseImages[0];
        scObj.matchedImages = autoMatched.selectedBaseImages;
        if (!scObj.coverRole && autoMatched.coverRole) scObj.coverRole = autoMatched.coverRole;
        if (!scObj.sceneLibraryId && autoMatched.recommendedScene?.id) scObj.sceneLibraryId = autoMatched.recommendedScene.id;
        if (!scObj.matchSummary && autoMatched.summary) scObj.matchSummary = autoMatched.summary;
      }
    }

    service.upsertProfile({ ...profile, sceneImages: existingScenes });
    return {
      profileId: profile.id,
      sceneId: scObj.id,
      variantId: targetVar ? targetVar.id : '',
      scene: scObj,
    };
  }

  function collectWinningFormulas(state, profileId = '') {
    const scoreMap = new Map();
    for (const r of (state.raceMetrics || [])) {
      if (!r || r.status === '已下架' || !r.angleTag) continue;
      const ord = Number(r.orders) || 0;
      const exp = Number(r.exposure) || 0;
      if (ord <= 0 && exp < 300) continue;
      const mult = (profileId && r.baseProfileId === profileId) ? 1.5 : 1;
      const pts = (ord * 100 + Math.min(80, Math.floor(exp / 50))) * mult;
      scoreMap.set(r.angleTag, (scoreMap.get(r.angleTag) || 0) + pts);
    }
    return [...scoreMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([tag]) => tag)
      .slice(0, 3);
  }

  async function generateAiTopics({ profileId, count = 4, direction = '', benchmarkTitle = '', funnelFocus = '', carrier = 'note', focusCoverImage = '' } = {}) {
    const state = store.read();
    const profile = (state.baseProfiles || []).find((p) => p.id === profileId) || (state.baseProfiles || [])[0];
    if (!profile) throw new Error('未找到目标商品档案');
    const cleanFocusCover = String(focusCoverImage || '').trim();
    const out = await generateViralTopicsWithLlm({
      dshCtx: getDshCtx(),
      profile,
      sceneLibrary: state.sceneLibrary || [],
      winningFormulas: collectWinningFormulas(state, profile.id),
      count,
      direction,
      benchmarkTitle,
      funnelFocus,
      carrier,
      focusCoverImage: cleanFocusCover,
      recentTitleOpenings: collectRecent7dTitles(state),
      negativeKeywords: state.negativeKeywords || [],
      complianceRedlines: state.complianceRedlines || [],
      customPrompt: String(state.copyPrompts?.carrierCopy || ''),
    });
    if (!out.ok || out.needsAgentFallback) {
      return {
        ok: false,
        needsAgentFallback: true,
        reason: out.reason || '当前默认模型不可用',
        agentPrompt: out.agentPrompt || '',
        profileId: profile.id,
        topics: [],
        elapsedMs: out.elapsedMs || 0,
      };
    }
    const usedBatchCovers = [];
    const savedScenes = out.topics.map((tp) => {
      // 以图定题优先直取大模型指定 coverAssetId，且非点图定题模式下强制同批封面互不重复
      const rawPrefCover = cleanFocusCover || String(tp.preferredCoverImage || '').trim();
      const effectivePrefCover = cleanFocusCover
        ? cleanFocusCover
        : (rawPrefCover && !usedBatchCovers.includes(rawPrefCover) ? rawPrefCover : '');
      const matched = matchMediaAndSceneForTopic({
        profile,
        sceneLibrary: state.sceneLibrary || [],
        raceMetrics: state.raceMetrics || [],
        carrier,
        topic: tp.topic,
        title: tp.title || tp.topic,
        body: tp.body || tp.script || '',
        painTrigger: tp.painTrigger || '',
        sellingPoint: tp.sellingPoint || '',
        funnelTier: tp.funnelTier || '',
        slidePlan: tp.slidePlan || [],
        scenePreference: tp.scenePreference || null,
        preferredCoverImage: effectivePrefCover,
        preferredInnerImages: Array.isArray(tp.preferredInnerImages) ? tp.preferredInnerImages : [],
        excludeCoverFiles: cleanFocusCover ? [] : usedBatchCovers,
        coverMatchReason: tp.coverMatchReason || (cleanFocusCover ? '点图定题锁定封面' : ''),
      });
      if (!cleanFocusCover && matched.selectedBaseImages[0]) {
        usedBatchCovers.push(matched.selectedBaseImages[0]);
      }
      const persisted = saveTopicCopy({
        profileId: profile.id,
        topic: tp.topic,
        funnelTier: tp.funnelTier,
        angleTag: tp.angleTag,
        painTrigger: tp.painTrigger,
        conversionHook: tp.conversionHook,
        sellingPoint: tp.sellingPoint,
        kocAngle: tp.hookReason,
        visualSuggestion: tp.visualSuggestion,
        carrier,
        title: tp.title || '',
        coverStyle: tp.coverStyle || '',
        coverLines: tp.coverLines || [],
        tierRows: tp.tierRows || [],
        body: tp.body || '',
        script: tp.script || '',
        hashtags: tp.hashtags || [],
        slideCopies: tp.slideCopies || [],
        slidePlan: tp.slidePlan || [],
        scenePreference: tp.scenePreference || null,
        coverImage: matched.selectedBaseImages[0] || '',
        matchedImages: matched.selectedBaseImages || [],
        coverRole: matched.coverRole || '',
        sceneLibraryId: matched.recommendedScene?.id || '',
        matchSummary: matched.summary || '',
      });
      return { persisted, matched };
    });
    const enrichedTopics = out.topics.map((tp, idx) => ({
      ...tp,
      profileId: profile.id,
      douyinProductId: profile.douyinProductId || '',
      sceneId: savedScenes[idx]?.persisted?.sceneId || '',
      variantId: savedScenes[idx]?.persisted?.variantId || '',
      coverImage: savedScenes[idx]?.matched?.selectedBaseImages?.[0] || '',
      matchedImages: savedScenes[idx]?.matched?.selectedBaseImages || [],
      coverRole: savedScenes[idx]?.matched?.coverRole || '',
      recommendedScene: savedScenes[idx]?.matched?.recommendedScene || null,
      matchSummary: savedScenes[idx]?.matched?.summary || '',
    }));
    return {
      ok: true,
      needsAgentFallback: false,
      topics: enrichedTopics,
      model: out.model,
      engine: out.engine,
      elapsedMs: out.elapsedMs,
    };
  }

  async function generateAiCopy({
    profileId,
    sceneId = '',
    topic = '',
    funnelTier = '',
    angleTag = '',
    painTrigger = '',
    conversionHook = '',
    sellingPoint = '',
    hookReason = '',
    carrier = 'note',
    noteType = 'cart',
    userHint = '',
    coverImage = '',
  } = {}) {
    const state = store.read();
    const profile = (state.baseProfiles || []).find((p) => p.id === profileId) || (state.baseProfiles || [])[0];
    if (!profile) throw new Error('未找到目标商品档案');
    const sc = sceneId ? (profile.sceneImages || []).find((s) => s && s.id === sceneId) : null;
    const effectiveTopic = String(topic || sc?.topic || sc?.scene || '').trim();
    if (!effectiveTopic) throw new Error('请先选定或输入一个选题');
    const lockedCover = String(coverImage || '').trim();
    const out = await generateCarrierCopyWithLlm({
      dshCtx: getDshCtx(),
      profile,
      sceneLibrary: state.sceneLibrary || [],
      topic: effectiveTopic,
      funnelTier: funnelTier || sc?.funnelTier || '',
      angleTag: angleTag || sc?.angleTag || '',
      painTrigger: painTrigger || sc?.painTrigger || '',
      conversionHook: conversionHook || sc?.conversionHook || '',
      sellingPoint: sellingPoint || sc?.sellingPoint || '',
      hookReason: hookReason || sc?.kocAngle || sc?.painPoint || '',
      carrier,
      noteType,
      userHint,
      coverImage: lockedCover,
      recentTitleOpenings: collectRecent7dTitles(state),
      negativeKeywords: state.negativeKeywords || [],
      complianceRedlines: state.complianceRedlines || [],
      customPrompt: String(state.copyPrompts?.carrierCopy || ''),
    });
    if (!out.ok || out.needsAgentFallback) {
      return {
        ok: false,
        needsAgentFallback: true,
        reason: out.reason || '当前默认模型不可用',
        agentPrompt: out.agentPrompt || '',
        profileId: profile.id,
        sceneId: sc?.id || sceneId || '',
        copy: null,
        elapsedMs: out.elapsedMs || 0,
      };
    }
    const matched = matchMediaAndSceneForTopic({
      profile,
      sceneLibrary: state.sceneLibrary || [],
      raceMetrics: state.raceMetrics || [],
      carrier,
      topic: effectiveTopic,
      title: out.copy.title,
      body: out.copy.body || out.copy.script || '',
      painTrigger: painTrigger || sc?.painTrigger || '',
      sellingPoint: sellingPoint || sc?.sellingPoint || '',
      funnelTier: out.copy.funnelTier || funnelTier || sc?.funnelTier || '',
      slidePlan: out.copy.slidePlan || [],
      scenePreference: out.copy.scenePreference || null,
      preferredCoverImage: lockedCover || out.copy.preferredCoverImage || '',
      preferredInnerImages: Array.isArray(out.copy.preferredInnerImages) ? out.copy.preferredInnerImages : [],
      coverMatchReason: lockedCover ? '按锁定封面重写文案' : '',
    });
    const persisted = saveTopicCopy({
      profileId: profile.id,
      sceneId: sc?.id || sceneId || '',
      topic: effectiveTopic,
      funnelTier: out.copy.funnelTier || funnelTier || sc?.funnelTier || '',
      angleTag: angleTag || sc?.angleTag || '',
      painTrigger: painTrigger || sc?.painTrigger || '',
      conversionHook: conversionHook || sc?.conversionHook || '',
      sellingPoint: sellingPoint || sc?.sellingPoint || '',
      kocAngle: hookReason || sc?.kocAngle || '',
      visualSuggestion: out.copy.visualSuggestion || sc?.visualSuggestion || '',
      carrier,
      title: out.copy.title,
      coverStyle: out.copy.coverStyle || '',
      coverLines: out.copy.coverLines,
      tierRows: out.copy.tierRows || [],
      body: out.copy.body,
      script: out.copy.script,
      hashtags: out.copy.hashtags,
      fabeSlides: out.copy.fabeSlides,
      slideCopies: out.copy.slideCopies,
      slidePlan: out.copy.slidePlan,
      scenePreference: out.copy.scenePreference,
      coverImage: matched.selectedBaseImages[0] || sc?.coverImage || '',
      matchedImages: matched.selectedBaseImages || sc?.matchedImages || [],
      coverRole: matched.coverRole || sc?.coverRole || '',
      sceneLibraryId: matched.recommendedScene?.id || sc?.sceneLibraryId || '',
      matchSummary: matched.summary || sc?.matchSummary || '',
    });
    return {
      ok: true,
      needsAgentFallback: false,
      copy: out.copy,
      sceneId: persisted.sceneId,
      variantId: persisted.variantId,
      coverImage: matched.selectedBaseImages[0] || '',
      matchedImages: matched.selectedBaseImages || [],
      model: out.model,
      engine: out.engine,
      elapsedMs: out.elapsedMs,
    };
  }

  async function indexVisualAssets({ profileId = '', force = false, limit = 24 } = {}) {
    const state = store.read();
    const maxItems = Math.max(1, Math.min(40, Number(limit) || 24));
    const pendingScenes = [];
    const pendingProfileImgs = [];
    const seenFiles = new Set();

    for (const item of (state.sceneLibrary || [])) {
      if (!item || !item.image) continue;
      if (!force && item.visualDesc) continue;
      const absPath = store.resolveMediaFile(item.image);
      if (!absPath) continue;
      seenFiles.add(item.image);
      pendingScenes.push({
        id: item.id,
        assetKind: item.assetKind || 'scene',
        name: item.name || '',
        image: item.image,
        absPath,
      });
      if (pendingScenes.length + pendingProfileImgs.length >= maxItems) break;
    }

    const targetProfiles = profileId
      ? (state.baseProfiles || []).filter((p) => p && p.id === profileId)
      : (state.baseProfiles || []);
    for (const prof of targetProfiles) {
      if (pendingScenes.length + pendingProfileImgs.length >= maxItems) break;
      const meta = prof.imageMeta || {};
      const allImgs = [
        ...(Array.isArray(prof.mainImages) ? prof.mainImages : []),
        ...(Array.isArray(prof.specs) ? prof.specs.map((s) => s?.previewImg).filter(Boolean) : []),
      ];
      for (const fn of allImgs) {
        if (!fn || seenFiles.has(fn)) continue;
        if (!force && meta[fn]?.visualDesc) continue;
        const absPath = store.resolveMediaFile(fn);
        if (!absPath) continue;
        seenFiles.add(fn);
        pendingProfileImgs.push({
          profileId: prof.id,
          profileTitle: prof.shortTitle || prof.title || prof.id,
          filename: fn,
          absPath,
        });
        if (pendingScenes.length + pendingProfileImgs.length >= maxItems) break;
      }
    }

    const totalPending = pendingScenes.length + pendingProfileImgs.length;
    if (totalPending === 0) {
      return {
        ok: true,
        needsAgentFallback: false,
        alreadyIndexed: true,
        unindexedCount: 0,
        message: '全店商品底图与痛点/场景库均已完成视觉建档',
      };
    }

    const sceneLines = pendingScenes.map((s, idx) => `${idx + 1}. [sceneItem id=${s.id} kind=${s.assetKind} 原名=${s.name}] 文件路径: ${s.absPath}`);
    const profLines = pendingProfileImgs.map((p, idx) => `${idx + 1}. [profileImage profileId=${p.profileId} filename=${p.filename} 商品=${p.profileTitle}] 文件路径: ${p.absPath}`);
    const agentPrompt = [
      `【视觉建档任务】请使用本地读图工具逐一查看以下 ${totalPending} 张待建档实拍素材图，提炼真实客观画面细节，供「以图定题」精准匹配封面：`,
      sceneLines.length ? `\n一、全店共享场景/痛点库（${sceneLines.length}张）：\n${sceneLines.join('\n')}` : '',
      profLines.length ? `\n二、商品档案底图（${profLines.length}张）：\n${profLines.join('\n')}` : '',
      '',
      '查看完毕后，请一次性调用本地 HTTP 接口写入视觉索引：',
      'POST /ecom-autopilot/vision/save-batch',
      'Body JSON 格式：',
      '{"sceneItems":[{"id":"scl_...","name":"6~12字精准差异化短名(严禁多张同名)","spaceType":"损失痛点|新机磨损|按键磕损|发黄对比|摔机现场|咖啡馆|工位桌搭|居家卧室|居家客厅|穿衣镜|车内通勤|日常桌面","audienceTags":["3~4个具体画面关键词"],"visualDesc":"20~55字客观画面描述(写清具体受损部位/视角/主体/背景)","visualHook":"12~30字最适合做哪种封面或选题钩子"}],',
      '"profileImages":[{"profileId":"bp_...","filename":"xxx.jpg","role":"上机背面|音量键侧面|相机键侧面|底部孔位|上机正面|裸壳图","tags":["3~4个画面关键词"],"visualDesc":"20~55字客观画面描述","visualHook":"12~30字最适合承接什么卖点或封面钩子"}]}',
      '写入成功后告知用户刷新即可。',
    ].filter(Boolean).join('\n');

    return {
      ok: false,
      needsAgentFallback: true,
      alreadyIndexed: false,
      unindexedCount: totalPending,
      pendingScenes: pendingScenes.length,
      pendingProfileImgs: pendingProfileImgs.length,
      reason: `发现 ${totalPending} 张未视觉建档图片，交由 Agent 批量看图入库（1 次建档永久复用）`,
      agentPrompt,
    };
  }

  function matchMediaForTopic({
    profileId,
    sceneId = '',
    variantId = '',
    sourceImageSetId = '',
    carrier = 'note',
    topic = '',
    title = '',
    body = '',
    painTrigger = '',
    sellingPoint = '',
    funnelTier = '',
    slidePlan = [],
    scenePreference = null,
    preferredCoverImage = '',
    forceRematch = false,
    maxImages = 0,
  } = {}) {
    const state = store.read();
    const profile = (state.baseProfiles || []).find((p) => p.id === profileId) || (state.baseProfiles || [])[0];
    if (!profile) throw new Error('未找到目标商品档案');
    const sc = sceneId ? (profile.sceneImages || []).find((s) => s && s.id === sceneId) : null;
    const vars = Array.isArray(sc?.variants) ? sc.variants : [];
    const targetVar = (variantId ? vars.find((v) => v && v.id === variantId) : null)
      || vars.find((v) => v && v.id === sc?.activeVariantId)
      || vars[0]
      || null;
    const carrierObj = carrier === 'video'
      ? targetVar?.shortVideo
      : (carrier === 'card' ? targetVar?.productCard : targetVar?.graphicNote);
    const effectivePlan = (Array.isArray(slidePlan) && slidePlan.length > 0)
      ? slidePlan
      : (Array.isArray(carrierObj?.slidePlan) ? carrierObj.slidePlan : []);
    const effectiveScenePref = scenePreference || carrierObj?.scenePreference || null;
    const resolvedPreferredCover = forceRematch
      ? ''
      : (String(preferredCoverImage || '').trim() || (!sourceImageSetId && sc?.coverImage ? String(sc.coverImage).trim() : ''));
    return matchMediaAndSceneForTopic({
      profile,
      sourceImageSetId,
      sceneLibrary: state.sceneLibrary || [],
      raceMetrics: state.raceMetrics || [],
      carrier,
      topic: topic || sc?.topic || sc?.scene || '',
      title: title || carrierObj?.title || '',
      body: body || carrierObj?.body || carrierObj?.script || '',
      painTrigger: painTrigger || sc?.painTrigger || sc?.painPoint || '',
      sellingPoint: sellingPoint || sc?.sellingPoint || '',
      funnelTier: funnelTier || sc?.funnelTier || '',
      slidePlan: effectivePlan,
      scenePreference: effectiveScenePref,
      preferredCoverImage: resolvedPreferredCover,
      preferredInnerImages: (!forceRematch && !sourceImageSetId && Array.isArray(sc?.matchedImages)) ? sc.matchedImages.slice(1) : [],
      maxImages,
    });
  }

  // 共享：打开链接抓取单个案例详情（图片 + 实况 mp4 下载到 uploadsDir），手工添加与巡检复用同一套
  async function fetchViralCaseDetail({ rawInput = '', extractedUrl = '' } = {}) {
    store.ensureDirs();
    const selectors = selectorsStore.read();
    const authShotFile = `auth_case_${Date.now().toString(36)}.png`;
    const authShotPath = path.join(store.uploadsDir, authShotFile);
    const res = await runEgoScript('fetch-viral-case.mjs', {
      rawInput,
      url: extractedUrl,
      uploadsDir: store.uploadsDir,
      taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
      authScreenshotPath: authShotPath,
      loginTimeoutMs: 15000,
    }, { timeoutMs: 75000 });

    if (res && res.status === 'waiting_auth') {
      return {
        ok: false,
        waitingAuth: true,
        platform: res.platform || (/douyin|iesdouyin/i.test(extractedUrl) ? 'douyin' : 'xiaohongshu'),
        message: res.authMessage || '未登录或登录超时，请在弹出的 Ego Lite 浏览器完成登录后重试',
        authScreenshot: res.authScreenshot || (fs.existsSync(authShotPath) ? authShotFile : ''),
      };
    }
    if (!res || !res.ok) {
      return { ok: false, waitingAuth: false, reason: res?.reason || '抓取案例失败，请确认链接有效并已在 Ego Lite 完成登录' };
    }

    const platform = res.platform || (/douyin|iesdouyin/i.test(extractedUrl) ? 'douyin' : 'xiaohongshu');
    const title = String(res.title || '未命名爆款案例').trim();
    const body = String(res.body || '').trim();
    const hashtags = Array.isArray(res.hashtags) ? res.hashtags.map((h) => String(h || '').replace(/^#+/, '').trim()).filter(Boolean).slice(0, 12) : [];
    const comments = Array.isArray(res.comments) ? res.comments.slice(0, 8) : [];
    const images = Array.isArray(res.images) ? res.images.filter(Boolean).slice(0, 9) : [];
    const sourceUrl = String(res.url || extractedUrl).trim();
    const sourceText = [
      title,
      body,
      hashtags.length ? hashtags.map((h) => `#${h}`).join(' ') : '',
      comments.length ? `评论热问：${comments.slice(0, 4).join(' / ')}` : '',
    ].filter(Boolean).join('\n');

    const payload = {
      contentType: 'note',
      platform,
      author: String(res.author || '').trim(),
      title,
      body,
      hashtags,
      images,
      liveMedia: Array.isArray(res.liveMedia) ? res.liveMedia : [],
      hasLivePhoto: Boolean(res.hasLivePhoto),
      imageUrl: images[0] || String(res.imageUrl || '').trim(),
      comments,
      stats: res.stats || {},
      refStats: String(res.refStats || `${platform === 'douyin' ? '抖音' : '小红书'}图文案例`).trim(),
      sourceUrl,
      sourceText,
      deconstructedPrompt: `复刻${platform === 'douyin' ? '抖音' : '小红书'}爆款图文「${title}」（${body ? `正文节奏：${body.slice(0, 40)}；` : ''}${hashtags.length ? `标签参考：${hashtags.slice(0, 6).map((h) => `#${h}`).join(' ')}` : '纯图高质感实拍'}），替换为本品真实卖点与 4 层 8~12 个精准标签`,
    };
    return { ok: true, waitingAuth: false, payload };
  }

  async function importViralCaseByUrl({ rawInput = '' } = {}) {
    const raw = String(rawInput || '').trim();
    const urlMatch = raw.match(/https?:\/\/[^\s"'<>]+/i);
    const extractedUrl = urlMatch ? urlMatch[0].replace(/[),.;!?，。；！？、】》」]+$/, '') : '';
    if (!extractedUrl || !/douyin\.com|iesdouyin\.com|xiaohongshu\.com|xhslink\.com/i.test(extractedUrl)) {
      throw new Error('请粘贴有效的抖音或小红书图文分享口令/链接');
    }
    const fetched = await fetchViralCaseDetail({ rawInput: raw, extractedUrl });
    if (fetched.waitingAuth) {
      return {
        ok: false,
        status: 'waiting_auth',
        platform: fetched.platform,
        message: fetched.message,
        authScreenshot: fetched.authScreenshot,
      };
    }
    if (!fetched.ok) {
      throw new Error(fetched.reason || '抓取案例失败，请确认链接有效并已在 Ego Lite 完成登录');
    }
    const payload = fetched.payload;
    const stateNow = store.read();
    const existing = (stateNow.viralRefs || []).find((v) => v && v.sourceUrl && v.sourceUrl === payload.sourceUrl);
    const saved = existing
      ? service.updateViralRef(existing.id, { ...payload, bringToTop: true })
      : service.createViralRef(payload);

    // 静默补齐结构骨架（失败不影响导入成功）
    try {
      const dec = await deconstructViralRef(saved.id);
      if (dec && dec.viralRef) {
        return { ok: true, viralRef: dec.viralRef, duplicated: Boolean(existing) };
      }
    } catch {}
    return { ok: true, viralRef: saved, duplicated: Boolean(existing) };
  }

  let cachedLiveBinPath = '';
  async function ensureLivePhotoBinary() {
    if (cachedLiveBinPath && fs.existsSync(cachedLiveBinPath)) return cachedLiveBinPath;
    const swiftSrc = path.join(SCRIPTS_DIR, 'local-live-photo.swift');
    if (!fs.existsSync(swiftSrc)) return '';
    const binPath = path.join(os.tmpdir(), 'eap-local-live-photo-v3');
    try {
      const srcMtime = fs.statSync(swiftSrc).mtimeMs;
      if (fs.existsSync(binPath) && fs.statSync(binPath).mtimeMs >= srcMtime) {
        cachedLiveBinPath = binPath;
        return binPath;
      }
    } catch {}
    const compiled = await new Promise((resolve) => {
      const child = spawn('swiftc', ['-O', swiftSrc, '-o', binPath], { stdio: 'ignore' });
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(false); }, 45000);
      child.on('error', () => { clearTimeout(timer); resolve(false); });
      child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 && fs.existsSync(binPath)); });
    });
    if (compiled) {
      cachedLiveBinPath = binPath;
      return binPath;
    }
    return '';
  }

  async function runLocalLivePhoto({
    baseImagePath = '',
    packageVideoPath = '',
    outputVideoPath = '',
    outputPvtZipPath = '',
    outputCoverImagePath = '',
    coverTimeSec = null,
    motionPreset = 'breathe',
  } = {}) {
    if (!baseImagePath || !fs.existsSync(baseImagePath)) {
      return { ok: false, reason: '输入底图不存在' };
    }
    const swiftSrc = path.join(SCRIPTS_DIR, 'local-live-photo.swift');
    if (!fs.existsSync(swiftSrc)) {
      return { ok: false, reason: '缺少本地实况图脚本 local-live-photo.swift' };
    }
    const binPath = await ensureLivePhotoBinary();
    const cmd = binPath || 'swift';
    const isPack = Boolean(packageVideoPath && fs.existsSync(packageVideoPath));
    const coreArgs = isPack
      ? [
          '--package-video',
          baseImagePath,
          packageVideoPath,
          outputVideoPath,
          outputPvtZipPath,
          ...(outputCoverImagePath ? [outputCoverImagePath] : []),
          ...(coverTimeSec !== null && coverTimeSec !== undefined && Number.isFinite(Number(coverTimeSec)) && Number(coverTimeSec) >= 0
            ? ['--cover-time', String(Number(coverTimeSec))]
            : []),
        ]
      : [baseImagePath, outputVideoPath, outputPvtZipPath, motionPreset];
    const cmdArgs = binPath ? coreArgs : [swiftSrc, ...coreArgs];
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      const child = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ ok: false, reason: '本地实况图生成超时' });
      }, 60000);
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, reason: err.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const lines = stdout.trim().split('\n').filter(Boolean);
        const lastLine = lines[lines.length - 1] || '';
        try {
          const parsed = JSON.parse(lastLine);
          if (parsed && parsed.ok && fs.existsSync(outputVideoPath)) {
            resolve(parsed);
            return;
          }
          resolve({ ok: false, reason: parsed?.reason || stderr.trim().slice(0, 160) || `exit ${code}` });
        } catch {
          resolve({ ok: false, reason: stderr.trim().slice(0, 160) || `exit ${code}` });
        }
      });
    });
  }

  async function runAiLivePhoto({
    task = null,
    profile = null,
    caseSpec = null,
    baseImagePath = '',
    sourceVideoPath = '',
    productRefImagePath = '',
    productRefImagePaths = [],
    caseViewSide = 'back',
    handRefImagePath = '',
    backgroundRefImagePath = '',
    liveReplicateEditMode = 'natural',
    overlayText = '',
    isMagSafe = false,
    outputVideoPath = '',
    outputPvtZipPath = '',
    outputCoverImagePath = '',
    jimengVideoModel = '',
    resolution = '720p',
    enableUnlimited = undefined,
    resumeHistoryId = '',
    pollTimeoutMs = 0,
    selectors = null,
    started = Date.now(),
    customMotion = '',
    negativeKeywords = [],
    fallbackPreset = 'breathe',
    allowFreeFallback = true,
    slideIndexForCheckpoint = 0,
    enableVisualQa = true,
    _qaRetried = false,
  } = {}) {
    const sel = selectors || selectorsStore.read();
    const taskTag = String(task?.taskId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-5) || 'run';
    const rawAiMp4 = path.join(os.tmpdir(), `eap_ai_live_${taskTag}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.mp4`);
    const hasSrcVid = Boolean(sourceVideoPath && fs.existsSync(sourceVideoPath));
    const resolvedModel = String(jimengVideoModel || sel.jimeng?.defaultLiveVideoModel || 'dreamina_seedance_40_vision').trim();
    const resolvedRes = String(resolution || '720p').trim().toLowerCase();
    const resolvedUnlimited = enableUnlimited !== undefined ? Boolean(enableUnlimited) : /_vision$/i.test(resolvedModel);
    const effectivePollMs = pollTimeoutMs > 0 ? pollTimeoutMs : (resumeHistoryId ? 10000 : 120000);
    const effectiveScriptTimeoutMs = resumeHistoryId
      ? 90000
      : Math.max(effectivePollMs + 90000, Number(sel.jimeng?.waitTimeoutMs || 95000), 420000);
    const resolvedProdPaths = (hasSrcVid && liveReplicateEditMode === 'product_only')
      ? Array.from(new Set([
        ...(Array.isArray(productRefImagePaths) ? productRefImagePaths : []),
        productRefImagePath,
      ].map((p) => String(p || '').trim()).filter(Boolean))).slice(0, 6)
      : [];
    const resolvedCaseSpec = caseSpec || (profile ? extractCaseVisualSpec(profile) : null);
    const videoPrompt = buildAiLivePhotoPrompt({
      liveReplicateEditMode,
      hasSourceVideo: hasSrcVid,
      isMagSafe,
      overlayText,
      customMotion,
      negativeKeywords,
      productRefCount: Math.max(1, resolvedProdPaths.length),
      caseSpec: resolvedCaseSpec,
      caseViewSide,
    });
    let lastFailReason = '';
    let lastFailCode = '';
    let lastAuthImage = '';
    try {
      const vRes = await runEgoScript('jimeng-video-gen.mjs', {
        taskSpaceName: sel.taskSpaceName || 'ecom-autopilot',
        baseImagePath,
        sourceVideoPath: hasSrcVid ? sourceVideoPath : '',
        productRefImagePath: resolvedProdPaths[0] || '',
        productRefImagePaths: resolvedProdPaths,
        handRefImagePath: hasSrcVid && liveReplicateEditMode === 'hand_only' ? (handRefImagePath || '') : '',
        backgroundRefImagePath: hasSrcVid && liveReplicateEditMode === 'bg_only' ? (backgroundRefImagePath || '') : '',
        imageEditMode: liveReplicateEditMode === 'bg_only' ? 'bg_only' : 'copy_only',
        jimengVideoModel: resolvedModel,
        preferLowestCost: true,
        enableUnlimited: resolvedUnlimited,
        resumeHistoryId: String(resumeHistoryId || '').trim(),
        pollTimeoutMs: effectivePollMs,
        videoPrompt,
        aspectRatio: '3:4',
        durationSec: 4,
        resolution: resolvedRes,
        outputPath: rawAiMp4,
        outputFilename: path.basename(rawAiMp4),
        selectors: sel.jimeng || {},
        scriptTimeoutMs: effectiveScriptTimeoutMs,
      }, (step, msg) => {
        if (task) appendLog(task.taskId, msg, step);
      }, (item) => {
        // 即梦一返回 historyId 立即持久化到 checkpoints，防止首轮 120s 轮询期间插件重启丢失任务 ID
        if (task && item && item.type === 'jimeng_history_id' && item.historyId) {
          const curTk = (store.read().tasks || []).find((x) => x.taskId === task.taskId);
          const curCk = (curTk && curTk.checkpoints) || {};
          const slideKey = String(Number(slideIndexForCheckpoint || 0));
          const prevSubmits = { ...(curCk.slideSubmitCounts || {}) };
          const prevHid = String(curCk.pendingLiveVideo?.historyId || '');
          if (prevHid !== String(item.historyId)) {
            prevSubmits[slideKey] = Number(prevSubmits[slideKey] || 0) + 1;
          }
          updateTaskState(task.taskId, {
            checkpoints: {
              ...curCk,
              rateLimitRetry: null,
              slideSubmitCounts: prevSubmits,
              pendingLiveVideo: {
                historyId: String(item.historyId),
                slideIndex: Number(slideIndexForCheckpoint || 0),
                queuedAt: Number(curCk.pendingLiveVideo?.queuedAt || Date.now()),
                pollCount: Number(curCk.pendingLiveVideo?.pollCount || 0),
                lastPollAt: Date.now(),
              },
            },
          });
        }
      });
      if (vRes && vRes.code === 'VIDEO_QUEUED' && vRes.historyId) {
        try { fs.unlinkSync(rawAiMp4); } catch {}
        return {
          ok: false,
          queued: true,
          code: 'VIDEO_QUEUED',
          historyId: String(vRes.historyId),
          reason: String(vRes.reason || '即梦排队渲染中，已转入后台定时轮询拉取'),
        };
      }
      if (vRes && vRes.ok && fs.existsSync(rawAiMp4)) {
        // 断点续跑校验：返回的 historyId 必须严格等于本任务记录的 resumeHistoryId，防止串存其他队列任务的成品
        const expectedHid = String(resumeHistoryId || '').trim();
        const actualHid = String(vRes.historyId || '').trim();
        if (expectedHid && actualHid && actualHid !== expectedHid) {
          try { fs.unlinkSync(rawAiMp4); } catch {}
          if (task) appendLog(task.taskId, `检测到即梦返回的任务 ID（${actualHid}）与本任务（${expectedHid}）不一致，已丢弃防串存并继续轮询原任务`, 2);
          return {
            ok: false,
            queued: true,
            code: 'VIDEO_QUEUED',
            historyId: expectedHid,
            reason: `即梦返回 historyId 不一致（expected=${expectedHid} actual=${actualHid}），已丢弃并继续轮询`,
          };
        }
        const packed = await runLocalLivePhoto({
          baseImagePath,
          packageVideoPath: rawAiMp4,
          outputVideoPath,
          outputPvtZipPath,
          outputCoverImagePath,
        });
        try { fs.unlinkSync(rawAiMp4); } catch {}
        if (packed && packed.ok) {
          let qaResult = null;
          if (enableVisualQa && outputCoverImagePath && fs.existsSync(outputCoverImagePath)) {
            const dshCtx = typeof getDshCtx === 'function' ? getDshCtx() : null;
            const stNow = store.read();
            const mc = (stNow && stNow.modelConfig) || {};
            qaResult = await inspectLiveCoverWithLlm({
              dshCtx,
              coverImagePath: outputCoverImagePath,
              productRefImagePath: resolvedProdPaths[0] || '',
              isMagSafe,
              productTitle: (profile && (profile.title || profile.shortTitle)) || '',
              caseSpec: resolvedCaseSpec,
              modelKey: mc.tagModelKey || '',
              thinkingLevel: mc.tagThinkingLevel || 'auto',
            });
            const slideKeyQa = String(Number(slideIndexForCheckpoint || 0));
            const latestTaskForQa = task ? (store.read().tasks || []).find((x) => x.taskId === task.taskId) : null;
            const ckForQa = (latestTaskForQa && latestTaskForQa.checkpoints) || {};
            const persistedQaRetried = Boolean(ckForQa.qaRetriedSlides && ckForQa.qaRetriedSlides[slideKeyQa]);
            const submitCntForSlide = Number((ckForQa.slideSubmitCounts && ckForQa.slideSubmitCounts[slideKeyQa]) || 0);
            const canQaRetry = Boolean(qaResult && !qaResult.skipped && !qaResult.passed && !_qaRetried && !persistedQaRetried && submitCntForSlide < 2);
            if (canQaRetry) {
              const issueSummary = (qaResult.issues || []).join('、') || qaResult.summary || '外观偏差';
              if (task) {
                // 必须持久化 qaRetriedSlides 到 checkpoints，防止后台断点轮询续跑后 _qaRetried 内存重置导致无限重复提交即梦！
                updateTaskState(task.taskId, {
                  checkpoints: {
                    ...ckForQa,
                    pendingLiveVideo: null,
                    qaRetriedSlides: { ...(ckForQa.qaRetriedSlides || {}), [slideKeyQa]: true },
                  },
                });
                appendLog(task.taskId, `视觉自检未通过（${issueSummary}），自动按缺陷纠正重试 1 次（最多仅重试 1 次）…`, 2);
              }
              const retryMotion = [customMotion, `重点修正上轮问题（${issueSummary}），严格1:1还原参考图的镜头框、背板材质图案与颜色细节`].filter(Boolean).join('；');
              return runAiLivePhoto({
                task,
                profile,
                caseSpec: resolvedCaseSpec,
                baseImagePath,
                sourceVideoPath,
                productRefImagePath,
                productRefImagePaths,
                caseViewSide,
                handRefImagePath,
                backgroundRefImagePath,
                liveReplicateEditMode,
                overlayText,
                isMagSafe,
                outputVideoPath,
                outputPvtZipPath,
                outputCoverImagePath,
                jimengVideoModel,
                resolution,
                enableUnlimited,
                resumeHistoryId: '',
                pollTimeoutMs,
                selectors,
                started,
                customMotion: retryMotion,
                negativeKeywords,
                fallbackPreset,
                allowFreeFallback,
                slideIndexForCheckpoint,
                enableVisualQa,
                _qaRetried: true,
              });
            }
            if (qaResult && !qaResult.skipped && !qaResult.passed && task) {
              const issueSummary = (qaResult.issues || []).join('、') || qaResult.summary || '外观偏差';
              appendLog(task.taskId, `视觉自检提示（${issueSummary}），已达重试上限（1 次），保留本版成片不再重复提交即梦`, 2);
            }
          }
          return {
            ...packed,
            mode: 'ai_live',
            historyId: vRes.historyId || resumeHistoryId || '',
            liveReplicateEditMode,
            videoPrompt,
            ...(qaResult ? { qaResult } : {}),
          };
        }
        lastFailReason = (packed && packed.reason) || '本地实况封装失败';
      } else {
        lastFailCode = String(vRes?.code || '');
        lastAuthImage = String(vRes?.authImage || '');
        lastFailReason = String(vRes?.reason || '即梦视频生成未返回成片');
        const terminalResumeFail = new Set([
          'WAITING_AUTH',
          'INSUFFICIENT_CREDITS',
          'CONTENT_REJECTED',
          'VIDEO_FAILED',
          'VIDEO_GEN_FAILED',
          'VIDEO_GEN_CANCELLED',
          'VIDEO_RATE_LIMITED',
          'UNLIMITED_CHARGE_GUARD',
        ]);
        if (resumeHistoryId && !terminalResumeFail.has(lastFailCode)) {
          try { fs.unlinkSync(rawAiMp4); } catch {}
          return {
            ok: false,
            queued: true,
            code: 'VIDEO_QUEUED',
            historyId: resumeHistoryId,
            reason: `即梦轮询瞬时异常（${lastFailReason.slice(0, 80)}），保留任务 ID ${resumeHistoryId} 下轮继续拉取`,
          };
        }
      }
      try { fs.unlinkSync(rawAiMp4); } catch {}
    } catch (err) {
      lastFailReason = String(err?.message || err || '即梦视频脚本异常');
      try { fs.unlinkSync(rawAiMp4); } catch {}
      if (resumeHistoryId) {
        return {
          ok: false,
          queued: true,
          code: 'VIDEO_QUEUED',
          historyId: resumeHistoryId,
          reason: `即梦轮询瞬时异常（${lastFailReason.slice(0, 80)}），保留任务 ID ${resumeHistoryId} 下轮继续拉取`,
        };
      }
    }
    if (!allowFreeFallback) {
      return { ok: false, code: lastFailCode || 'AI_LIVE_FAILED', authImage: lastAuthImage, reason: lastFailReason || '即梦 AI 实况生成失败' };
    }
    if (task && lastFailReason) {
      appendLog(task.taskId, `AI 转 Live 异常（${lastFailReason}），已降级为本地 0 积分微动效`, 2);
    }
    const fb = await runLocalLivePhoto({
      baseImagePath,
      outputVideoPath,
      outputPvtZipPath,
      motionPreset: fallbackPreset,
    });
    return fb && fb.ok ? { ...fb, mode: 'free_fallback', liveReplicateEditMode, videoPrompt } : fb;
  }

  async function convertNoteToLivePhotos({ noteId = '', livePhotoMode = 'free', liveReplicateEditMode = 'natural', motionPreset = '' } = {}) {
    const state = store.read();
    const note = (state.graphicNotes || []).find((n) => n && n.id === noteId);
    if (!note) throw new Error(`未找到图文作品：${noteId}`);
    const imgs = Array.isArray(note.images) ? note.images.filter(Boolean) : [];
    if (imgs.length === 0) throw new Error('该图文暂无图片，无法转实况');
    store.ensureDirs();
    const profile = (state.baseProfiles || []).find((p) => p && p.id === note.baseProfileId) || null;
    const isMagSafe = Boolean(profile && /磁吸|magsafe/i.test(`${profile.title || ''} ${(profile.sellingPoints || []).join(' ')}`));
    const viralRef = note.viralRefId ? (state.viralRefs || []).find((v) => v && v.id === note.viralRefId) : null;
    const caseLiveArr = Array.isArray(viralRef?.liveMedia) ? viralRef.liveMedia : [];
    const selectors = selectorsStore.read();
    const presets = motionPreset ? [motionPreset] : ['breathe', 'zoom_in', 'drift_right'];
    const liveMedia = [];
    for (let i = 0; i < imgs.length; i += 1) {
      const imgName = imgs[i];
      const imgPath = store.resolveMediaFile(imgName);
      if (!imgPath) {
        liveMedia.push({ image: imgName, video: '', pvtZip: '', isLive: false });
        continue;
      }
      const tsTag = `${Date.now().toString(36)}_${i + 1}`;
      const vidName = `live_note_${tsTag}.mov`;
      const zipName = `live_note_${tsTag}.pvt.zip`;
      const res = livePhotoMode === 'ai'
        ? await runAiLivePhoto({
          baseImagePath: imgPath,
          liveReplicateEditMode,
          isMagSafe,
          outputVideoPath: path.join(store.uploadsDir, vidName),
          outputPvtZipPath: path.join(store.uploadsDir, zipName),
          selectors,
          fallbackPreset: presets[i % presets.length],
        })
        : await runLocalLivePhoto({
          baseImagePath: imgPath,
          outputVideoPath: path.join(store.uploadsDir, vidName),
          outputPvtZipPath: path.join(store.uploadsDir, zipName),
          motionPreset: presets[i % presets.length],
        });
      if (res && res.ok) {
        liveMedia.push({ image: imgName, video: vidName, pvtZip: zipName, isLive: true });
      } else {
        liveMedia.push({ image: imgName, video: '', pvtZip: '', isLive: false });
      }
    }
    const okCount = liveMedia.filter((m) => m.video).length;
    if (okCount === 0) throw new Error('本地实况图转换失败，请确认本机 macOS 环境支持 Swift/AVFoundation');
    const updated = service.upsertGraphicNote({
      ...note,
      liveMedia,
      hasLivePhoto: true,
    });
    return { ok: true, note: updated, liveCount: okCount, total: imgs.length, livePhotoMode };
  }

  function resumePendingVideoTasks() {
    try {
      const tasks = store.read().tasks || [];
      let hasPendingActive = false;
      const now = Date.now();
      for (const tk of tasks) {
        if (!tk || tk.status !== 'running') continue;
        const failedMap = (tk.checkpoints && tk.checkpoints.failedLiveSlides) || {};
        const prevCancel = Object.entries(failedMap).find(([, msg]) => /fail_code=7000000|生成已取消|即梦生成已取消/.test(String(msg || '')));
        if (prevCancel) {
          updateTaskState(tk.taskId, {
            status: 'failed',
            error: '即梦已取消生成',
            checkpoints: {
              ...(tk.checkpoints || {}),
              waitingInLiveQueue: null,
              pendingLiveVideo: null,
              rateLimitRetry: null,
            },
          });
          appendLog(tk.taskId, `重启恢复检测到第 ${Number(prevCancel[0]) + 1} 张已在即梦端取消生成，已标为已取消并释放后续排队任务`);
          continue;
        }
        if (tk.checkpoints?.pendingLiveVideo?.historyId) {
          hasPendingActive = true;
          schedulePendingVideoPoll(tk.taskId, 5000);
        } else if (tk.checkpoints?.rateLimitRetry) {
          hasPendingActive = true;
          scheduleRateLimitRetry(tk.taskId, 10000);
        } else if (!tk.checkpoints?.waitingInLiveQueue && !activeRuns.has(tk.taskId)) {
          const updatedTs = Date.parse(tk.updatedAt || tk.createdAt || '') || 0;
          if (updatedTs > 0 && (now - updatedTs) > 5 * 60 * 1000) {
            const isVideoGen = tk.command === 'generate_image' || tk.command === 'generate_video' || tk.command === 'replicate_note';
            updateTaskState(tk.taskId, {
              status: 'failed',
              error: isVideoGen
                ? '插件重启导致该任务中断（未收到即梦任务 ID），请重新生成'
                : '插件重启导致该任务中断，请重新执行',
            });
            appendLog(tk.taskId, isVideoGen ? '检测到重启遗留的无进度任务，已自动结束以便重新生成' : '检测到重启遗留的中断任务，已自动结束以便重新执行');
          }
        }
      }
      if (!hasPendingActive) {
        drainNextQueuedLiveVideoTask();
      }
    } catch {}
  }

  // 插件启动/重启后自动续跑后台排队中的即梦视频轮询任务（测试 mock 模式下不自动触发）
  if (typeof egoExecutor !== 'function') {
    const bootTimer = setTimeout(() => resumePendingVideoTasks(), 3000);
    if (typeof bootTimer.unref === 'function') bootTimer.unref();
  }

  async function listLlmModels() {
    const dshCtx = typeof getDshCtx === 'function' ? getDshCtx() : null;
    return listDshLlmModels(dshCtx);
  }

  async function polishNoteCopy({
    field = 'all',
    title = '',
    body = '',
    hashtags = [],
    noteType = 'cart',
    profileId = '',
    modelKey = '',
    thinkingLevel = '',
  } = {}) {
    const dshCtx = typeof getDshCtx === 'function' ? getDshCtx() : null;
    const st = store.read();
    const mc = (st && st.modelConfig && typeof st.modelConfig === 'object') ? st.modelConfig : {};
    const effectiveModelKey = String(modelKey || mc.copyModelKey || '').trim();
    const effectiveThinking = String(thinkingLevel || mc.copyThinkingLevel || 'auto').trim() || 'auto';
    const profile = profileId
      ? (st.baseProfiles || []).find((p) => p && p.id === profileId) || null
      : null;
    return polishNoteCopyWithLlm({
      dshCtx,
      field,
      title,
      body,
      hashtags,
      noteType,
      profile,
      modelKey: effectiveModelKey,
      thinkingLevel: effectiveThinking,
      customPrompt: String(st?.copyPrompts?.notePolishCopy || ''),
    });
  }

  async function polishProductCopy({
    field = 'title',
    title = '',
    tags = [],
    profileId = '',
    profileOverride = null,
    modelKey = '',
    thinkingLevel = '',
  } = {}) {
    const dshCtx = typeof getDshCtx === 'function' ? getDshCtx() : null;
    const st = store.read();
    const mc = (st && st.modelConfig && typeof st.modelConfig === 'object') ? st.modelConfig : {};
    const effectiveModelKey = String(modelKey || mc.copyModelKey || '').trim();
    const effectiveThinking = String(thinkingLevel || mc.copyThinkingLevel || 'auto').trim() || 'auto';
    const storedProfile = profileId
      ? (st.baseProfiles || []).find((p) => p && p.id === profileId) || null
      : null;
    const mergedProfile = {
      ...(storedProfile || {}),
      ...(profileOverride && typeof profileOverride === 'object' ? profileOverride : {}),
    };
    return polishProductCopyWithLlm({
      dshCtx,
      field,
      title,
      tags,
      profile: mergedProfile,
      modelKey: effectiveModelKey,
      thinkingLevel: effectiveThinking,
      customPrompt: String(field === 'tags' ? (st?.copyPrompts?.productTagsCopy || '') : (st?.copyPrompts?.productTitleCopy || '')),
    });
  }

  async function aiTagMediaAsset({
    mediaId = '',
    modelKey = '',
    thinkingLevel = '',
  } = {}) {
    const dshCtx = typeof getDshCtx === 'function' ? getDshCtx() : null;
    const st = store.read();
    const mc = (st && st.modelConfig && typeof st.modelConfig === 'object') ? st.modelConfig : {};
    const effectiveModelKey = String(modelKey || mc.tagModelKey || '').trim();
    const effectiveThinking = String(thinkingLevel || mc.tagThinkingLevel || 'auto').trim() || 'auto';
    const allMedia = service.getFullState().mediaAssets || [];
    const item = allMedia.find((x) => x && x.id === mediaId);
    if (!item) {
      throw new Error(`未找到素材：${mediaId}`);
    }
    const imgPath = item.image ? (store.resolveMediaFile(item.image) || '') : '';
    const profile = item.baseProfileId
      ? (st.baseProfiles || []).find((p) => p && p.id === item.baseProfileId) || null
      : null;
    const res = await aiTagMediaAssetWithLlm({
      dshCtx,
      imagePath: imgPath,
      mediaType: item.mediaType || 'image',
      title: item.title || '',
      existingTags: Array.isArray(item.tags) ? item.tags : [],
      profile,
      modelKey: effectiveModelKey,
      thinkingLevel: effectiveThinking,
    });
    if (res && res.ok && Array.isArray(res.tags) && res.tags.length > 0 && typeof service.updateMediaAssetMeta === 'function') {
      // 保留用户导入时显式选择的场景标签，并由视觉识别结果推导拍摄视角 viewSide（供造 Live 与组图文封面避雷）
      const mergedTags = [...new Set([
        ...(item.sceneTag ? [item.sceneTag] : []),
        ...res.tags,
        ...(Array.isArray(item.tags) ? item.tags.filter((tg) => tg === '实拍' || tg === '实况图') : []),
      ])].slice(0, 16);
      const tagBlob = mergedTags.join(' ');
      const inferredViewSide = item.viewSide || (
        /正面|亮屏|锁屏|屏幕/.test(tagBlob)
          ? 'front_screen'
          : (/侧面|按键|边框特写/.test(tagBlob)
            ? 'side'
            : (/背面|镜头|裸壳|上机/.test(tagBlob) ? 'back' : ''))
      );
      service.updateMediaAssetMeta({
        id: item.id,
        tags: mergedTags,
        ...(inferredViewSide ? { viewSide: inferredViewSide } : {}),
      });
    }
    return { ...res, id: item.id };
  }

  async function extractLiveCoverFrames({ noteId = '', slotIndex = 0, count = 8 } = {}) {
    const st = store.read();
    const note = (st.graphicNotes || []).find((n) => n && n.id === noteId);
    if (!note) throw new Error(`未找到图文：${noteId}`);
    const idx = Math.max(0, Number(slotIndex) || 0);
    const liveArr = Array.isArray(note.liveMedia) ? note.liveMedia : [];
    const liveItem = liveArr[idx];
    if (!liveItem || !liveItem.video) {
      throw new Error(`第 ${idx + 1} 张不是实况图，无法从视频抽帧`);
    }
    const sourceVidName = liveItem.sourceVideo || liveItem.video;
    const videoPath = (typeof store.resolveVideoFile === 'function' ? store.resolveVideoFile(sourceVidName) : null)
      || (typeof store.resolveVideoFile === 'function' ? store.resolveVideoFile(liveItem.video) : null)
      || path.join(store.uploadsDir, path.basename(liveItem.video));
    if (!videoPath || !fs.existsSync(videoPath)) {
      throw new Error(`实况视频文件不存在：${liveItem.video}`);
    }
    const swiftSrc = path.join(SCRIPTS_DIR, 'local-live-photo.swift');
    if (!fs.existsSync(swiftSrc)) {
      throw new Error('缺少本地实况图脚本 local-live-photo.swift');
    }
    const binPath = await ensureLivePhotoBinary();
    const cmd = binPath || 'swift';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eap-cov-frames-'));
    const safeCount = Math.max(4, Math.min(12, Number(count) || 8));
    const coreArgs = ['--extract-frames', videoPath, tmpDir, String(safeCount)];
    const cmdArgs = binPath ? coreArgs : [swiftSrc, ...coreArgs];
    try {
      const parsed = await new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const child = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          reject(new Error('视频抽帧超时'));
        }, 30000);
        child.stdout.on('data', (c) => { stdout += c.toString(); });
        child.stderr.on('data', (c) => { stderr += c.toString(); });
        child.on('error', (err) => { clearTimeout(timer); reject(err); });
        child.on('close', (code) => {
          clearTimeout(timer);
          const lines = stdout.trim().split('\n').filter(Boolean);
          const last = lines[lines.length - 1] || '';
          try {
            const obj = JSON.parse(last);
            if (obj && obj.ok) return resolve(obj);
            return reject(new Error(obj?.reason || stderr.trim().slice(0, 160) || `exit ${code}`));
          } catch {
            return reject(new Error(stderr.trim().slice(0, 160) || `exit ${code}`));
          }
        });
      });
      const frames = (Array.isArray(parsed.frames) ? parsed.frames : [])
        .map((fr) => {
          if (!fr || !fr.path || !fs.existsSync(fr.path)) return null;
          const b64 = fs.readFileSync(fr.path).toString('base64');
          return {
            index: Number(fr.index) || 0,
            timeSec: Number(fr.timeSec) || 0,
            score: Number(fr.score) || 0,
            isBest: Boolean(fr.isBest),
            dataUrl: `data:image/jpeg;base64,${b64}`,
          };
        })
        .filter(Boolean);
      return {
        ok: true,
        noteId,
        slotIndex: idx,
        durationSec: Number(parsed.durationSec) || 3,
        bestIndex: Number(parsed.bestIndex) || 0,
        frames,
      };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  async function pickLiveSlotCover({ noteId = '', slotIndex = 0, timeSec = null } = {}) {
    const st = store.read();
    const noteIdx = (st.graphicNotes || []).findIndex((n) => n && n.id === noteId);
    if (noteIdx < 0) throw new Error(`未找到图文：${noteId}`);
    const note = st.graphicNotes[noteIdx];
    const idx = Math.max(0, Number(slotIndex) || 0);
    const liveArr = Array.isArray(note.liveMedia) ? [...note.liveMedia] : [];
    const liveItem = liveArr[idx];
    if (!liveItem || !liveItem.video) {
      throw new Error(`第 ${idx + 1} 张不是实况图，无法重截封面`);
    }
    const sourceVidName = liveItem.sourceVideo || liveItem.video;
    const videoPath = (typeof store.resolveVideoFile === 'function' ? store.resolveVideoFile(sourceVidName) : null)
      || (typeof store.resolveVideoFile === 'function' ? store.resolveVideoFile(liveItem.video) : null)
      || path.join(store.uploadsDir, path.basename(liveItem.video));
    if (!videoPath || !fs.existsSync(videoPath)) {
      throw new Error(`实况视频文件不存在：${liveItem.video}`);
    }
    const curImgName = Array.isArray(note.images) ? (note.images[idx] || '') : '';
    const baseImagePath = (curImgName && store.resolveMediaFile(curImgName)) || videoPath;
    const stamp = Date.now().toString(36);
    const newCoverName = `live_cov_${stamp}_${idx + 1}.jpg`;
    const newVideoName = `live_cov_${stamp}_${idx + 1}.mov`;
    const newPvtZipName = `live_cov_${stamp}_${idx + 1}.pvt.zip`;
    const outCoverPath = path.join(store.uploadsDir, newCoverName);
    const outVideoPath = path.join(store.uploadsDir, newVideoName);
    const outPvtZipPath = path.join(store.uploadsDir, newPvtZipName);
    const parsedTime = (timeSec !== null && timeSec !== undefined && timeSec !== '' && Number.isFinite(Number(timeSec)) && Number(timeSec) >= 0)
      ? Number(timeSec)
      : null;

    const packRes = await runLocalLivePhoto({
      baseImagePath,
      packageVideoPath: videoPath,
      outputVideoPath: outVideoPath,
      outputPvtZipPath: outPvtZipPath,
      outputCoverImagePath: outCoverPath,
      coverTimeSec: parsedTime,
    });
    if (!packRes || !packRes.ok || !fs.existsSync(outCoverPath)) {
      throw new Error(packRes?.reason || '重截实况封面失败');
    }

    let updatedNote = null;
    store.mutate((cur) => {
      const nIdx = (cur.graphicNotes || []).findIndex((n) => n && n.id === noteId);
      if (nIdx < 0) return;
      const curNote = cur.graphicNotes[nIdx];
      const nextImgs = Array.isArray(curNote.images) ? [...curNote.images] : [];
      while (nextImgs.length <= idx) nextImgs.push('');
      nextImgs[idx] = newCoverName;
      const nextLive = Array.isArray(curNote.liveMedia) ? [...curNote.liveMedia] : [];
      while (nextLive.length <= idx) nextLive.push(null);
      nextLive[idx] = {
        ...(nextLive[idx] || liveItem),
        sourceVideo: (nextLive[idx] && nextLive[idx].sourceVideo) || liveItem.sourceVideo || liveItem.video,
        image: newCoverName,
        video: newVideoName,
        pvtZip: newPvtZipName,
        coverTimeSec: Number(packRes.coverTimeSec) || parsedTime || 1.5,
        updatedAt: new Date().toISOString(),
      };
      updatedNote = {
        ...curNote,
        images: nextImgs,
        liveMedia: nextLive,
        updatedAt: new Date().toISOString(),
      };
      cur.graphicNotes[nIdx] = updatedNote;
      if (idx === 0 && Array.isArray(cur.queue)) {
        cur.queue = cur.queue.map((q) => (
          q && (q.noteId === noteId || q.refId === noteId) ? { ...q, image: newCoverName } : q
        ));
      }
    });
    return {
      ok: true,
      noteId,
      slotIndex: idx,
      image: newCoverName,
      video: newVideoName,
      pvtZip: newPvtZipName,
      coverTimeSec: Number(packRes.coverTimeSec) || parsedTime || 1.5,
      note: updatedNote,
    };
  }

  async function runAutoRsiEvolution({ maxTasks = 0, autoStart = false, bottleneck = '' } = {}) {
    const st = scopeStateByPlatforms(store.read());
    const activeProfileIds = new Set((st.baseProfiles || []).filter((p) => (
      p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true
    )).map((p) => p.id));
    const nowMs = Date.now();
    const dailyCap = Math.max(1, Math.min(10, Number(maxTasks) || Number(st.quota?.dailyCardLimit || 5) || 5));
    const todayStr = new Date(nowMs).toISOString().slice(0, 10);
    const alreadyDispatchedToday = (st.tasks || []).filter((t) => (
      t && t.command === 'generate_image'
      && t.contextRefs?.rsiAuto === true
      && String(t.createdAt || '').slice(0, 10) === todayStr
    )).length;
    const remainingQuota = Math.max(0, dailyCap - alreadyDispatchedToday);

    const notes = Array.isArray(st.graphicNotes) ? st.graphicNotes : [];
    const findNoteForRace = (r) => notes.find((n) => (
      n && ((r.noteId && n.id === r.noteId) || (r.xhsNoteId && n.xhsNoteId === r.xhsNoteId) || (r.douyinNoteId && n.douyinNoteId === r.douyinNoteId))
    )) || null;

    const noteRace = (st.raceMetrics || []).filter((r) => (
      r && r.status !== '已下架'
      && r.contentType !== 'video' && !r.videoId && !r.douyinVideoId
      && (r.contentType === 'note' || Boolean(r.noteId) || Boolean(r.xhsNoteId) || Boolean(r.douyinNoteId))
    )).map((r) => ({
      ...r,
      daysOnline: deriveDaysOnline(r, findNoteForRace(r), nowMs),
    }));

    const reachOf = (r) => resolveMetricReach(r).reach;
    const registry = buildWinnerRegistry({
      raceMetrics: st.raceMetrics,
      baseProfiles: st.baseProfiles,
      queue: st.queue,
    });
    const winnerMetaById = new Map((registry.winners || []).map((w) => [String(w.bestRaceId || ''), w]));

    // 1. Extract pitfall keywords using relative judgment (统一按有效触达，含小红书 browse 代理):
    // Only extract from bottom 25% mature notes when account median reach >= 100 (protects cold-start accounts).
    const pitfallTermsAdded = [];
    const existingNeg = new Set((st.negativeKeywords || []).map((x) => String(x || '').trim()).filter(Boolean));
    const matureNotes = noteRace.filter((r) => Number(r.daysOnline || 0) >= 2);
    const medianReach = median(matureNotes.map((r) => reachOf(r)));
    if (medianReach >= 100 && matureNotes.length >= 2) {
      const sortedByReach = [...matureNotes].sort((a, b) => reachOf(a) - reachOf(b));
      const bottomCut = Math.max(1, Math.floor(sortedByReach.length * 0.25));
      const lowNotes = sortedByReach.slice(0, bottomCut).filter((r) => (
        Number(r.daysOnline || 0) >= 3 && reachOf(r) < 100 && Number(r.orders || 0) === 0
      ));
      for (const lr of lowNotes) {
        const sp = String(lr.sellingPoint || '').trim();
        if (sp && sp.length >= 2 && sp.length <= 16 && !existingNeg.has(sp)) {
          existingNeg.add(sp);
          pitfallTermsAdded.push(sp);
        }
      }
      if (pitfallTermsAdded.length > 0) {
        store.mutate((cur) => {
          cur.negativeKeywords = Array.from(new Set([...(cur.negativeKeywords || []), ...pitfallTermsAdded])).slice(0, 80);
        });
      }
    }

    // 2. Pick top absolute winners, or fall back to relative winners (top 20% & >= 2x median when >= 5 mature notes)
    const sortByPerf = (a, b) => (
      (Number(b.orders || 0) - Number(a.orders || 0))
      || (Number(b.gmv || 0) - Number(a.gmv || 0))
      || ((Number(b.likes || 0) + Number(b.saves || 0)) - (Number(a.likes || 0) + Number(a.saves || 0)))
      || (reachOf(b) - reachOf(a))
    );
    let winners = noteRace
      .filter((r) => Number(r.orders || 0) > 0 || (reachOf(r) >= 500 && (Number(r.likes || 0) + Number(r.saves || 0)) >= 20))
      .sort(sortByPerf);
    let winnerMode = 'absolute';

    if (winners.length === 0 && matureNotes.length >= 5) {
      const topCut = Math.max(1, Math.ceil(matureNotes.length * 0.2));
      const relFloor = Math.max(1, medianReach * 2);
      const relWinners = [...matureNotes]
        .sort((a, b) => reachOf(b) - reachOf(a))
        .slice(0, topCut)
        .filter((r) => reachOf(r) >= relFloor);
      if (relWinners.length > 0) {
        winners = relWinners;
        winnerMode = 'relative';
      }
    }

    const dispatchedTasks = [];
    if (remainingQuota > 0 && winners.length > 0) {
      const allLib = Array.isArray(st.sceneLibrary) ? st.sceneLibrary.filter((s) => s && s.id) : [];
      const scenes = allLib.filter((s) => s.assetKind !== 'hand');
      const hands = (Array.isArray(st.handModelLibrary) && st.handModelLibrary.length > 0)
        ? st.handModelLibrary.filter((h) => h && h.id)
        : allLib.filter((s) => s.assetKind === 'hand');

      for (const w of winners) {
        if (dispatchedTasks.length >= remainingQuota) break;
        const srcNote = findNoteForRace(w);
        if (!srcNote) continue;
        const candidateProfId = srcNote.baseProfileId || w.baseProfileId || '';
        if (!candidateProfId || !activeProfileIds.has(candidateProfId)) continue;
        const profId = candidateProfId;
        const noteComboKey = String(srcNote.comboKey || w.comboKey || '').trim();
        const registryEntry = winnerMetaById.get(String(w.id || '')) || (noteComboKey ? registry.comboIndex.get(noteComboKey) : null) || null;
        // 已止损归档的赢家不再继续追变体
        if (registryEntry && registryEntry.archived) continue;

        // 真实单变量轴：优先复用赢家清单的 nextSuggestedAxis，无样本时按瓶颈选择 hook/visual/structure
        const fallbackAxis = bottleneck === 'click'
          ? 'hook'
          : (scenes.length > 0 || hands.length > 0 ? 'visual' : 'structure');
        const chosenAxis = normalizeVariantAxis(registryEntry?.nextSuggestedAxis) || fallbackAxis;
        const axisLabel = variantAxisLabel(chosenAxis) || chosenAxis;

        const refs = {
          contentType: 'note',
          sourceNoteId: srcNote.id,
          profileId: profId,
          noteType: srcNote.noteType || 'cart',
          viralRefId: srcNote.viralRefId || '',
          parentWinnerRaceId: registryEntry?.bestRaceId || w.id || '',
          loopAction: 'chase_variant',
          variantAxis: chosenAxis,
          comboKey: registryEntry?.comboKey || noteComboKey,
          topic: registryEntry?.topic || w.topic || srcNote.topic || '',
          sellingPoint: registryEntry?.sellingPoint || w.sellingPoint || srcNote.sellingPoint || '',
          sceneId: w.sceneId || srcNote.sceneId || '',
          sceneImageId: w.sceneId || srcNote.sceneLibraryId || '',
          variantId: w.variantId || srcNote.variantId || '',
          imageMode: chosenAxis === 'hook' ? 'cover_only' : 'ai_ugc',
          imageEditMode: 'copy_only',
          rsiAuto: true,
          rsiWinnerMode: winnerMode,
          rsiSourceRaceId: w.id,
          rsiAxis: chosenAxis,
          jimengVideoModel: st.modelConfig?.videoModel || 'dreamina_seedance_40_vision',
          resolution: st.modelConfig?.videoResolution || '720p',
        };

        const created = service.dispatchTask({
          command: 'generate_image',
          prompt: `RSI 自动进化（${winnerMode === 'relative' ? '相对赢家' : '赢家'}·${axisLabel}）：基于「${String(srcNote.title || w.title || '').slice(0, 18)}」`,
          contextRefs: refs,
        });
        dispatchedTasks.push({
          taskId: created.taskId,
          sourceNoteId: srcNote.id,
          sourceTitle: srcNote.title || w.title || '',
          axis: chosenAxis,
          axisLabel,
          variantAxis: chosenAxis,
          winnerMode,
        });
        if (autoStart) {
          startTaskAsync(created.taskId);
        }
      }
    }

    const summary = dispatchedTasks.length > 0
      ? `RSI 进化已排入 ${dispatchedTasks.length} 篇单变量爆款变体（今日剩余额度 ${Math.max(0, remainingQuota - dispatchedTasks.length)} 篇）${pitfallTermsAdded.length ? `，沉淀 ${pitfallTermsAdded.length} 个避坑词` : ''}`
      : (winners.length === 0
        ? `暂无达到出单或高互动阈值的爆款笔记${pitfallTermsAdded.length ? `，已沉淀 ${pitfallTermsAdded.length} 个避坑词` : ''}`
        : `今日自动进化额度已满（上限 ${dailyCap} 篇/天）`);

    return {
      ok: true,
      dailyCap,
      remainingQuota: Math.max(0, remainingQuota - dispatchedTasks.length),
      winnersFound: winners.length,
      winnerMode,
      dispatchedCount: dispatchedTasks.length,
      dispatchedTasks,
      pitfallTermsAdded,
      summary,
    };
  }

  async function patrolXhsCases({ keyword = '', minLikes = 100, limit = 18, finalLimit = 3, maxKeywords = 6, notesPerKeyword = 3, maxDetail = 16, profileId = '' } = {}) {
    const st = scopeStateByPlatforms(store.read());
    const selectors = selectorsStore.read();
    const kwOpt = String(keyword || '').trim();
    // 当前商品（默认第一个档案）及其已配置卖点：关键词与案例围绕卖点筛，宁精勿多
    const profiles = st.baseProfiles || [];
    const targetProfile = (profileId && profiles.find((p) => p && p.id === profileId)) || profiles[0] || null;
    const sellingPoints = Array.isArray(targetProfile?.sellingPoints)
      ? targetProfile.sellingPoints.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const existingUrls = (st.viralRefs || []).map((v) => String(v?.sourceUrl || '').trim()).filter(Boolean);
    const existingNoteIds = (st.viralRefs || []).map((v) => String(v?.noteId || '').trim()).filter(Boolean);
    const authShot = makeAuthScreenshotTarget(`patrol_${Date.now().toString(36)}`);
    const patrolExec = resolveExec({ platform: 'xhs', action: 'case.patrol' });
    const pickedLimit = Math.max(1, Math.min(40, Number(limit) || 18));
    const finalCap = Math.max(1, Math.min(20, Number(finalLimit) || 3));
    const res = await runEgoScript(patrolExec.script, {
      taskSpaceName: selectors.taskSpaceName || 'ecom-autopilot',
      keyword: kwOpt,
      sellingPoints,
      productTitle: String(targetProfile?.title || ''),
      shortTitle: String(targetProfile?.shortTitle || ''),
      minLikes: Math.max(0, Number(minLikes) || 0),
      limit: pickedLimit,
      maxKeywords: Math.max(1, Math.min(10, Number(maxKeywords) || 6)),
      notesPerKeyword: Math.max(1, Math.min(5, Number(notesPerKeyword) || 3)),
      existingUrls,
      existingNoteIds,
      ...authShot,
    });
    if (!res || !res.ok) {
      return {
        ok: false,
        code: res?.code || 'PATROL_FAILED',
        authUrl: res?.url || 'https://ark.xiaohongshu.com/app-note/hot-word/v2',
        reason: res?.reason || '小红书巡检失败',
      };
    }

    const rawCandidates = Array.isArray(res.candidates) ? res.candidates : [];
    const nowIso = new Date().toISOString();
    const storeRefs = Array.isArray(st.viralRefs) ? st.viralRefs : [];
    const seenUrls = new Set(storeRefs.map((v) => String(v?.sourceUrl || '').trim()).filter(Boolean));
    const seenIds = new Set();
    for (const v of storeRefs) {
      const nid = String(v?.noteId || '').trim();
      if (nid) seenIds.add(nid);
      const m = String(v?.sourceUrl || '').match(/(?:explore|discovery\/item)\/([a-zA-Z0-9]+)/);
      if (m) seenIds.add(m[1]);
    }
    const spTerms = Array.isArray(res.sellingTerms)
      ? res.sellingTerms.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
      : (sellingPoints.length > 0 ? sellingPoints.map((t) => String(t).toLowerCase()) : []);

    const skipped = { video: 0, detailFailed: 0, notLiveFirst: 0, visualMismatch: 0, promo: 0 };
    const picked = [];
    for (const c of rawCandidates) {
      if (!c) continue;
      // 只做「实况图文」：视频笔记在卡片阶段直接排除
      if (c.noteType === 'video' || c.type === '视频' || Number(c.type) === 2) { skipped.video += 1; continue; }
      const noteId = String(c.noteId || '').trim();
      const canonicalUrl = String(c.sourceUrl || c.url || '').trim()
        || (noteId ? `https://www.xiaohongshu.com/explore/${noteId}` : '');
      if (!canonicalUrl) continue;
      if (seenUrls.has(canonicalUrl) || (noteId && seenIds.has(noteId))) continue;
      seenUrls.add(canonicalUrl);
      if (noteId) seenIds.add(noteId);
      picked.push({ ...c, noteId, canonicalUrl });
      if (picked.length >= pickedLimit) break;
    }

    const scored = [];
    const detailErrors = [];
    let detailFetchedCount = 0;
    let detailAuthBlocked = false;
    const detailCap = Math.max(0, Math.min(24, Number(maxDetail) || 16));
    const promoRe = /(清仓|秒杀|超低|折扣|特价|低价|9\.9|9块9|买一送一|买二送一|领券|优惠券|大额券|立减|满减|白菜价|羊毛|白嫖|抽奖|付邮试用|赔本|亏本)/;

    // 与复刻窗口文案生成一致的 DSH 模型调用口径：默认跟随宿主当前大模型（配置了文案模型则沿用）
    const patrolModelCfg = (() => {
      const st = store.read();
      const mc = (st && st.modelConfig && typeof st.modelConfig === 'object') ? st.modelConfig : {};
      return {
        modelKey: String(mc.copyModelKey || '').trim(),
        thinkingLevel: String(mc.copyThinkingLevel || 'auto').trim() || 'auto',
      };
    })();

    for (let i = 0; i < picked.length; i += 1) {
      if (detailAuthBlocked) break;
      const c = picked[i];
      const kwName = String(c.keyword || '').trim() || kwOpt || '千帆搜索热词';
      const typeLabel = '图文';

      // 与手工添加完全同一套：调 fetch-viral-case.mjs 打开详情、下载全部图片与实况 mp4 到 uploadsDir
      let detail = null;
      const shouldDetail = i < detailCap && !detailAuthBlocked;
      if (shouldDetail) {
        const detailUrl = c.xsecToken
          ? `${c.canonicalUrl}?xsec_token=${encodeURIComponent(c.xsecToken)}&xsec_source=pc_ark`
          : c.canonicalUrl;
        try {
          const fetched = await fetchViralCaseDetail({ rawInput: detailUrl, extractedUrl: detailUrl });
          if (fetched.waitingAuth) {
            detailAuthBlocked = true;
            detailErrors.push(`详情抓取需登录：${String(fetched.message || '').slice(0, 80)}`);
          } else if (fetched.ok && fetched.payload) {
            detail = fetched.payload;
          } else {
            detailErrors.push(`${c.noteId}: ${String(fetched.reason || '详情抓取失败').slice(0, 80)}`);
          }
        } catch (e) {
          detailErrors.push(`${c.noteId}: ${String((e && e.message) || e).slice(0, 80)}`);
        }
      }

      // 硬门槛：必须有详情、首图实况且实况视频已落盘
      if (!detail) {
        skipped.detailFailed += 1;
        continue;
      }
      detailFetchedCount += 1;
      const detailLiveMedia = Array.isArray(detail.liveMedia) ? detail.liveMedia : [];
      const firstMedia = detailLiveMedia[0] || null;
      if (!firstMedia || !firstMedia.isLive) {
        skipped.notLiveFirst += 1;
        continue;
      }
      if (!firstMedia.video) {
        skipped.detailFailed += 1;
        detailErrors.push(`${c.noteId}: 首图为实况但实况视频未下载成功，已跳过`);
        continue;
      }
      const promoText = `${detail.title || ''} ${detail.body || ''} ${(detail.hashtags || []).join(' ')}`;
      if (promoRe.test(promoText)) {
        skipped.promo += 1;
        continue;
      }

      const detailText = `${promoText} ${detail.sourceText || ''}`.toLowerCase();
      const textSellingPoint = spTerms.length === 0 ? true : spTerms.some((t) => detailText.includes(t));
      const kwLower = kwName.toLowerCase();
      const sellingKeywordMatch = Boolean(c.sellingKeyword) || (spTerms.length > 0 && spTerms.some((t) => kwLower.includes(t)));

      // 首图视觉核验：优先现有视觉模型，不可用时降级本地主色分析
      let visual = null;
      let visualLlmSkip = '';
      const imgPath = detail.imageUrl ? store.resolveMediaFile(detail.imageUrl) : null;
      const dshCtx = typeof getDshCtx === 'function' ? getDshCtx() : null;
      if (spTerms.length > 0) {
        if (!dshCtx) visualLlmSkip = 'no_dshCtx';
        else if (!imgPath) visualLlmSkip = 'no_image_path';
        if (dshCtx && imgPath) {
          try {
            const v = await evaluateCaseCoverWithLlm({
              dshCtx,
              coverImagePath: imgPath,
              sellingPoints,
              productTitle: String(targetProfile?.title || ''),
              modelKey: patrolModelCfg.modelKey,
              thinkingLevel: patrolModelCfg.thinkingLevel,
            });
            if (v && v.ok && !v.skipped) visual = v;
            else visualLlmSkip = String((v && (v.skipReason || v.reason)) || 'llm_skipped').slice(0, 120);
          } catch (e) {
            visualLlmSkip = 'llm_exception:' + String((e && e.message) || e).slice(0, 80);
          }
        }
        if (!visual && imgPath) {
          const localV = analyzeCaseCoverLocal(imgPath, sellingPoints);
          if (localV && localV.ok && !localV.skipped) visual = localV;
        }
        if (!visual) {
          visual = {
            ok: true,
            source: 'text',
            colorMatch: textSellingPoint ? 70 : (sellingKeywordMatch ? 45 : 30),
            clarity: 60,
            styleScore: 60,
            promoBadge: false,
            hasOtherColor: false,
            reason: '无视觉能力，降级按文本匹配',
          };
        }
        if (visual.promoBadge) { skipped.promo += 1; continue; }
        if (visual.colorMatch < 55) { skipped.visualMismatch += 1; continue; }
      } else {
        visual = { ok: true, source: 'none', colorMatch: 60, clarity: 60, styleScore: 60, promoBadge: false, hasOtherColor: false, reason: '未配置卖点' };
      }

      // 综合评分（视觉 40% + 互动质量 20% + 复刻适配 25% + 相关性 15%）
      const likesNum = Number(detail.stats?.likes ?? c.likes ?? 0) || 0;
      const collectsNum = Number(detail.stats?.collects ?? 0) || 0;
      const commentsNum = Number(detail.stats?.comments ?? 0) || 0;
      const sharesNum = Number(detail.stats?.shares ?? 0) || 0;
      const likeScore = Math.min(1, Math.log10(likesNum + 1) / 4);
      const engRate = likesNum > 0 ? (collectsNum + commentsNum + sharesNum) / likesNum : 0;
      const engScore = Math.min(1, engRate / 0.5);
      const interactionScore = likeScore * 0.6 + engScore * 0.4;
      const liveCount = detailLiveMedia.filter((m) => m && m.video).length;
      const imgCount = Array.isArray(detail.images) ? detail.images.length : 0;
      const liveRatio = imgCount > 0 ? Math.min(1, liveCount / imgCount) : 0;
      const bodyLen = String(detail.body || '').trim().length;
      const tagCount = Array.isArray(detail.hashtags) ? detail.hashtags.length : 0;
      const replicationScore = 0.40 + liveRatio * 0.30 + (bodyLen >= 30 ? 0.15 : 0) + (tagCount >= 5 ? 0.15 : 0);
      const relevanceScore = Math.min(1, (textSellingPoint ? 0.6 : 0) + (sellingKeywordMatch ? 0.4 : 0.15));
      const visualScore = Math.max(0, Math.min(1, (visual.colorMatch * 0.6 + (visual.clarity ?? 60) * 0.3 + (visual.styleScore ?? 60) * 0.1) / 100));
      const qualityScore = 0.40 * visualScore + 0.20 * interactionScore + 0.25 * replicationScore + 0.15 * relevanceScore;
      const hasLive = Boolean(detail.hasLivePhoto || detailLiveMedia.some((m) => m && (m.isLive || m.video)));

      const item = {
        id: `viral_patrol_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        contentType: 'note',
        platform: 'xiaohongshu',
        patrolStatus: 'candidate',
        noteId: c.noteId,
        sourceUrl: c.canonicalUrl,
        keyword: kwName,
        keywordId: String(c.keywordId || ''),
        keywordMetrics: c.keywordMetrics && typeof c.keywordMetrics === 'object' ? c.keywordMetrics : null,
        noteType: 'image',
        relatedItem: c.relatedItem && typeof c.relatedItem === 'object' ? c.relatedItem : null,
        author: String(detail.author || c.author || ''),
        title: String(detail.title || c.title || '小红书巡检案例').slice(0, 48),
        body: String(detail.body || ''),
        hashtags: Array.isArray(detail.hashtags) ? detail.hashtags : [],
        images: Array.isArray(detail.images) ? detail.images : [],
        liveMedia: detailLiveMedia,
        hasLivePhoto: hasLive,
        imageUrl: String(detail.imageUrl || (detail.images && detail.images[0]) || firstMedia.image || ''),
        comments: Array.isArray(detail.comments) ? detail.comments : [],
        stats: detail.stats && typeof detail.stats === 'object' ? detail.stats : {},
        refStats: String(detail.refStats || '').trim(),
        sourceText: String(detail.sourceText || '').trim(),
        deconstructedPrompt: String(detail.deconstructedPrompt || '').trim(),
        isLive: true,
        firstImageLive: true,
        likes: likesNum,
        detailFetched: true,
        qualityScore: Math.round(qualityScore * 1000) / 1000,
        visualColorMatch: visual.colorMatch,
        visualSource: visual.source || 'none',
        visualReason: String(visual.reason || '').slice(0, 80),
        visualLlmSkip: visualLlmSkip || '',
        textSellingPoint,
        sellingKeywordMatch,
        tags: [kwName, typeLabel, hasLive ? '实况图' : '', '高赞商品笔记'].filter(Boolean),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      scored.push({ item, score: qualityScore });
      if (shouldDetail && i < picked.length - 1) {
        await new Promise((r) => setTimeout(r, 500 + Math.round(Math.random() * 400)));
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const finalScored = scored.slice(0, finalCap);
    const added = finalScored.map((x) => x.item);

    if (added.length > 0) {
      store.mutate((cur) => {
        const refs = Array.isArray(cur.viralRefs) ? cur.viralRefs : [];
        const seenU = new Set(refs.map((v) => String(v?.sourceUrl || '').trim()).filter(Boolean));
        const seenI = new Set(refs.map((v) => String(v?.noteId || '').trim()).filter(Boolean));
        for (const v of refs) {
          const m = String(v?.sourceUrl || '').match(/(?:explore|discovery\/item)\/([a-zA-Z0-9]+)/);
          if (m) seenI.add(m[1]);
        }
        const toAdd = [];
        for (const it of added) {
          const itId = String(it.noteId || '').trim();
          const m = String(it.sourceUrl || '').match(/(?:explore|discovery\/item)\/([a-zA-Z0-9]+)/);
          const eid = itId || (m ? m[1] : '');
          if (seenU.has(it.sourceUrl) || (eid && seenI.has(eid))) continue;
          seenU.add(it.sourceUrl);
          if (eid) seenI.add(eid);
          toAdd.push(it);
        }
        cur.viralRefs = [...toAdd, ...refs];
      });
    }

    const topNames = Array.isArray(res.keywords) && res.keywords.length > 0
      ? res.keywords
      : [String(res.keyword || kwOpt || '千帆搜索热词')];
    // 把脚本在卡片阶段已剔除的视频笔记数并入 skipped.video，口径统一
    skipped.video += (Array.isArray(res.keywordStats) ? res.keywordStats : [])
      .reduce((acc, x) => acc + (Number(x && x.videoSkipped) || 0), 0);
    // 写入首页动态（autopilot.feed），让「巡检」也留痕，不再只有 toast
    try {
      if (service && typeof service.appendAutopilotFeed === 'function') {
        const kwLabel = String(res.keyword || topNames[0] || kwOpt || '千帆热词');
        const llmCnt = added.filter((x) => x.visualSource === 'llm').length;
        const localCnt = added.filter((x) => x.visualSource === 'local').length;
        const textCnt = added.filter((x) => x.visualSource === 'text').length;
        const visTxt = `视觉核验 模型${llmCnt}/本地${localCnt}${textCnt ? `/文本${textCnt}` : ''}`;
        const msg = `巡检「${kwLabel}」新增 ${added.length} 条待选案例（${visTxt}；跳过 视频${skipped.video}/非首图实况${skipped.notLiveFirst}/视觉不符${skipped.visualMismatch}/促销${skipped.promo}）`;
        service.appendAutopilotFeed({ stage: 'patrol', status: added.length > 0 ? 'ok' : 'info', msg });
      }
    } catch {}
    return {
      ok: true,
      keyword: String(res.keyword || topNames[0] || kwOpt || '千帆搜索热词'),
      keywords: topNames,
      profileId: String(targetProfile?.id || ''),
      sellingPoints,
      keywordStats: Array.isArray(res.keywordStats) ? res.keywordStats : [],
      scannedCount: Number(res.scannedCount) || rawCandidates.length,
      addedCount: added.length,
      finalLimit: finalCap,
      detailFetchedCount,
      visualMatchedCount: scored.length,
      skipped,
      detailErrors,
      candidates: added,
    };
  }

  // 订单导向 Copy-First 实况图文组装：先结合案例骨架+产品由大模型生成原创爆款文案，再按文案意图从本品原创实况池选配图顺序
  async function composeAndAssembleLiveNote({
    ids = [],
    profileId = '',
    viralRefId = '',
    assemblyStrategy = '',
    recordTask = false,
    noteType = '',
    title = '',
    body = '',
    hashtags = [],
    targetNoteId = '',
    preferredCoverId = '',
  } = {}) {
    const asmStarted = Date.now();
    let asmTaskId = '';
    if (recordTask) {
      try {
        const stratTxt = assemblyStrategy === 'case_cover_rotation' ? '换封面轮换' : '同案例原序';
        const createdTask = service.dispatchTask({
          command: 'generate_image',
          prompt: `自动组装实况图文（${stratTxt} · ${Array.isArray(ids) ? ids.length : 0} 张同源实况）`,
          contextRefs: {
            contentType: 'note',
            mode: 'assemble_note',
            profileId: String(profileId || ''),
            viralRefId: String(viralRefId || ''),
            assemblyStrategy: String(assemblyStrategy || ''),
            ids: Array.isArray(ids) ? ids : [],
          },
        });
        asmTaskId = createdTask && createdTask.taskId ? createdTask.taskId : '';
        if (asmTaskId) {
          updateTaskState(asmTaskId, { status: 'running', stepIndex: 0 });
          appendLog(asmTaskId, `已锁定 ${Array.isArray(ids) ? ids.length : 0} 张同源实况素材，开始创作极简高转化文案…`, 1);
        }
      } catch {}
    }
    const finalizeAsmTask = (resObj, errMsg = '') => {
      if (!asmTaskId) return;
      try {
        if (resObj && resObj.ok && resObj.note) {
          const n = resObj.note;
          const imgCnt = Array.isArray(n.images) ? n.images.length : 0;
          appendLog(asmTaskId, `已组装实况图文「${n.title}」（${imgCnt} 图 · ${resObj.copyEngine === 'dsh_llm' ? '大模型原创文案' : '本地文案'}）并推入待发布`, 3);
          updateTaskState(asmTaskId, {
            status: 'done',
            stepIndex: 3,
            elapsedMs: Date.now() - asmStarted,
            resultIds: [n.id],
            resultLines: [{
              label: n.title || n.id,
              status: `已组装 ${imgCnt} 图入待发布`,
              ok: true,
              noteId: n.id,
              newImage: (Array.isArray(n.images) && n.images[0]) || '',
            }],
          });
        } else {
          const reason = String(errMsg || resObj?.reason || '实况图文组装失败');
          appendLog(asmTaskId, `组装失败：${reason}`, 2);
          updateTaskState(asmTaskId, {
            status: 'failed',
            error: reason,
            elapsedMs: Date.now() - asmStarted,
          });
        }
      } catch {}
    };
    try {
    const state = scopeStateByPlatforms(store.read());
    const activeProfiles = (state.baseProfiles || []).filter((p) => (
      p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true
    ));
    const allAssets = service.listMediaAssets(state);
    const wantedIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean))];
    const pickedSeed = wantedIds.length > 0
      ? wantedIds.map((id) => allAssets.find((a) => a && a.id === id)).filter(Boolean)
      : [];
    const wantedPid = String(profileId || '').trim();
    let profile = wantedPid ? activeProfiles.find((p) => p.id === wantedPid) : null;
    if (!profile) {
      const assetPid = pickedSeed.find((a) => a.baseProfileId && activeProfiles.some((p) => p.id === a.baseProfileId))?.baseProfileId || '';
      profile = activeProfiles.find((p) => p.id === assetPid) || activeProfiles[0] || null;
    }
    if (!profile) {
      return service.assembleNoteFromMedia({ ids, profileId, noteType, title, body, hashtags });
    }

    // 仅允许本品原创素材（严禁外部案例 sourceKind === 'case'/'viral'、原始 case_xhs_*/case_dy_* 文件与跨商品素材）
    const isRawExtCaseFile = (a) => /^case_(?:xhs|dy)_/i.test(String(a?.video || a?.image || '').trim());
    const basePool = (pickedSeed.length > 0 ? pickedSeed : allAssets).filter((a) => (
      a
      && a.sourceKind !== 'case'
      && a.sourceKind !== 'viral'
      && !isRawExtCaseFile(a)
      && a.baseProfileId === profile.id
      && (a.mediaType === 'live' || a.mediaType === 'image')
    ));
    const hasExplicitCopy = Boolean(String(title || '').trim() && String(body || '').trim());
    const liveCandidatesRaw = basePool.filter((a) => a.mediaType === 'live');
    const profileImageFiles = new Set([
      ...(Array.isArray(profile.mainImages) ? profile.mainImages : []),
      ...(Array.isArray(profile.imageSets) ? profile.imageSets.flatMap((s) => (Array.isArray(s?.mainImages) ? s.mainImages : [])) : []),
    ].map((x) => String(x || '').trim()).filter(Boolean));
    const isProfileDetailAsset = (a) => Boolean(
      a
      && a.mediaType === 'image'
      && a.baseProfileId === profile.id
      && (a.sourceKind === 'profile' || a.isProfileMedia || (a.image && profileImageFiles.has(String(a.image).trim()))),
    );
    const otherOwnImages = basePool.filter((a) => a.mediaType === 'image' && !isProfileDetailAsset(a));
    const profileDetailPool = allAssets.filter(isProfileDetailAsset);

    // 【同源一致性锁】同一篇实况图文严禁混拼来自不同案例或不同实拍批次（不同人/手/背景）的实况图：
    // 1) 优先按同 shootBatchId（用户同批实拍）或同 sourceViralRefId（无则按同 sourceId）聚合，挑 1 组同源实况；
    // 2) 若该组仅 1 张单封面实况，则严格走「P1 单封面实况 + P2~P4 本品干净细节实拍图」，绝不塞入其他案例的实况图。
    const liveOriginKey = (a) => {
      const sb = String(a?.shootBatchId || '').trim();
      if (sb) return `batch:${sb}`;
      const vr = String(a?.sourceViralRefId || '').trim();
      if (vr) return `vr:${vr}`;
      const sid = String(a?.sourceId || '').trim();
      if (sid) return `note:${sid}`;
      return `id:${String(a?.id || '')}`;
    };

    const strategy = String(assemblyStrategy || '').trim();
    const isLockedOrderStrategy = strategy === 'case_original_order' || strategy === 'case_cover_rotation';
    const resolveAssetRole = (a) => {
      const fn = String(a?.image || '').trim();
      const metaRole = String((fn && profile?.imageMeta && profile.imageMeta[fn] && profile.imageMeta[fn].role) || '').trim();
      if (metaRole) return metaRole;
      const tagsStr = Array.isArray(a?.tags) ? a.tags.join(' ') : '';
      if (/音量键侧面/.test(tagsStr)) return '音量键侧面';
      if (/相机键侧面/.test(tagsStr)) return '相机键侧面';
      if (/裸壳图/.test(tagsStr)) return '裸壳图';
      if (/上机背面/.test(tagsStr)) return '上机背面';
      if (/上机正面/.test(tagsStr)) return '上机正面';
      if (/底部孔位/.test(tagsStr)) return '底部孔位';
      return '';
    };
    // 实况图文自动组装：侧面图只保留「相机键侧面」，自动过滤「音量键侧面」
    const isExcludedSideAsset = (a) => resolveAssetRole(a) === '音量键侧面';
    // 封面准入硬规则：有明确视角标签时仅「上机背面」与「裸壳图」可作封面；无视角标签的案例复刻实况沿用非正面/非侧面兜底
    const isCoverEligible = (a) => {
      const role = resolveAssetRole(a);
      if (role) return role === '上机背面' || role === '裸壳图';
      const vs = String(a?.viewSide || '').trim().toLowerCase();
      return vs !== 'front_screen' && vs !== 'side';
    };

    const filteredLiveRaw = liveCandidatesRaw.filter((a) => !isExcludedSideAsset(a));
    const effectiveLiveRaw = filteredLiveRaw.length > 0 ? filteredLiveRaw : liveCandidatesRaw;
    let selectedLiveGroup = effectiveLiveRaw;
    let coherenceMode = 'static_only';
    let coherenceGroupKey = '';
    if (effectiveLiveRaw.length > 0) {
      const groupMap = new Map();
      for (const item of effectiveLiveRaw) {
        const gk = liveOriginKey(item);
        if (!groupMap.has(gk)) groupMap.set(gk, []);
        groupMap.get(gk).push(item);
      }
      const groups = [...groupMap.entries()].map(([key, items], orderIdx) => ({
        key,
        items,
        orderIdx,
        hasPreferredCover: Boolean(preferredCoverId && items.some((x) => x.id === preferredCoverId)),
        hasUnusedCover: items.some((x) => Number(x.coverCount || 0) === 0 && isCoverEligible(x)),
        hasUnused: items.some((x) => Number(x.usedCount || 0) === 0),
        isMultiSet: items.length >= 2,
      }));
      if (!isLockedOrderStrategy) {
        groups.sort((a, b) => {
          if (a.hasPreferredCover !== b.hasPreferredCover) return a.hasPreferredCover ? -1 : 1;
          if (a.hasUnusedCover !== b.hasUnusedCover) return a.hasUnusedCover ? -1 : 1;
          if (a.hasUnused !== b.hasUnused) return a.hasUnused ? -1 : 1;
          if (a.isMultiSet !== b.isMultiSet) return a.isMultiSet ? -1 : 1;
          if (a.isMultiSet && b.isMultiSet && a.items.length !== b.items.length) return b.items.length - a.items.length;
          return a.orderIdx - b.orderIdx;
        });
      }
      const chosenGroup = groups[0];
      selectedLiveGroup = chosenGroup.items.slice(0, 5);
      // 优先置顶显式指定的封面（如上机背面 / 裸壳图）；否则若当前 P1 不符合封面条件或已当过封面，自动把未当过且合格的封面提至 P1
      if (preferredCoverId) {
        const prefIdx = selectedLiveGroup.findIndex((x) => x.id === preferredCoverId);
        if (prefIdx > 0) {
          const [prefItem] = selectedLiveGroup.splice(prefIdx, 1);
          selectedLiveGroup.unshift(prefItem);
        }
      } else if (!isLockedOrderStrategy && selectedLiveGroup.length >= 2) {
        const headBad = !isCoverEligible(selectedLiveGroup[0]) || Number(selectedLiveGroup[0].coverCount || 0) > 0;
        if (headBad) {
          const freshCoverIdx = selectedLiveGroup.findIndex((x) => Number(x.coverCount || 0) === 0 && isCoverEligible(x));
          const anyEligibleIdx = freshCoverIdx >= 0 ? freshCoverIdx : selectedLiveGroup.findIndex((x) => isCoverEligible(x));
          if (anyEligibleIdx > 0) {
            const [pickedCover] = selectedLiveGroup.splice(anyEligibleIdx, 1);
            selectedLiveGroup.unshift(pickedCover);
          }
        }
      }
      coherenceGroupKey = chosenGroup.key;
      coherenceMode = selectedLiveGroup.length >= 2
        ? (strategy === 'case_cover_rotation' ? 'case_cover_rotation' : 'same_case_set')
        : 'single_cover_plus_details';
    }

    const selectedLiveIdSet = new Set(selectedLiveGroup.map((a) => a.id));
    const lockedCoverId = ((isLockedOrderStrategy || Boolean(preferredCoverId)) && selectedLiveGroup[0]) ? selectedLiveGroup[0].id : '';
    // 自动驾驶整套实况模式（case_original_order / case_cover_rotation）或同案例 ≥2 张实况组套：严禁混入商品主图，保持 100% 纯同人实况连拍
    const needDetailCount = (isLockedOrderStrategy || selectedLiveGroup.length >= 2)
      ? 0
      : (selectedLiveGroup.length > 0
        ? Math.max(0, 5 - selectedLiveGroup.length)
        : Math.max(0, 5 - otherOwnImages.length));
    const extraProfileDetails = profileDetailPool
      .filter((a) => !isExcludedSideAsset(a) && !selectedLiveIdSet.has(a.id) && !otherOwnImages.some((b) => b.id === a.id))
      .slice(0, needDetailCount);

    // 同案例多张实况组套时只用同案例实况（保持 100% 同人同场景连拍感），不再混入其他手的产品主图
    const ownCandidates = selectedLiveGroup.length > 0
      ? [...selectedLiveGroup, ...extraProfileDetails]
      : [...otherOwnImages.filter((a) => !isExcludedSideAsset(a)), ...extraProfileDetails];

    const visualStructureHint = coherenceMode === 'case_cover_rotation'
      ? `本次采用「同案例换封面轮换实况组套」（共 ${selectedLiveGroup.length} 张同源实况），已锁定未当过封面的 P1 实况作为新封面，其余同案例实况做内页连拍承接，请围绕新封面写全新角度的短文案。`
      : (coherenceMode === 'same_case_set'
        ? `本次采用「同案例原序同人多角度实况组套」（共 ${selectedLiveGroup.length} 张同源实况，同手同光影），请保持原案例连拍顺序，文案自然呼应“实况原图直出、多角度越看越好看”。`
        : (coherenceMode === 'single_cover_plus_details'
          ? `本次采用「1 张氛围实况封面 + 本品实拍细节图」结构：必须将唯一「本品实况图」排在 P1 做封面拿点击，P2~P${Math.min(5, ownCandidates.length)} 搭配「本品实拍细节图」展示镜头框与透明背板做工，文案自然呼应“首图实况看上机氛围，往后翻看实物细节”。`
          : ''));

    const mountId = String(profile.xhsProductId || profile.douyinProductId || '').trim();
    const resolvedNoteType = String(noteType || '').trim().toLowerCase() === 'organic'
      ? 'organic'
      : (mountId ? 'cart' : 'organic');

    let finalTitle = String(title || '').trim();
    let finalBody = String(body || '').trim();
    let finalTags = Array.isArray(hashtags) && hashtags.length > 0 ? hashtags : [];
    const defaultPickIds = ownCandidates.slice(0, Math.min(5, ownCandidates.length)).map((a) => a.id);
    let finalIds = defaultPickIds.length > 0 ? defaultPickIds : wantedIds;
    let copyEngine = 'fallback';
    let selectionReason = '';
    let appliedFactorIds = [];
    let factorMeta = null;
    const copyFactorSlice = selectPromptFactorsForInjection(state.promptFactors || [], { scope: 'copy' });

    if (!hasExplicitCopy && ownCandidates.length > 0) {
      const dshCtx = getDshCtx();
      const mc = (state.modelConfig && typeof state.modelConfig === 'object') ? state.modelConfig : {};
      const lockedVrId = (selectedLiveGroup[0] && selectedLiveGroup[0].sourceViralRefId) || viralRefId || '';
      const viralRef = (lockedVrId && (state.viralRefs || []).find((v) => v && v.id === lockedVrId))
        || (viralRefId && (state.viralRefs || []).find((v) => v && v.id === viralRefId))
        || (state.viralRefs || []).find((v) => v && (v.title || v.body))
        || null;
      const sevenDaysAgo = Date.now() - 7 * 86400000;
      const recentTitles = [
        ...(state.graphicNotes || []).filter((n) => n && n.title && (Date.parse(n.publishedAt || n.updatedAt || '') || 0) >= sevenDaysAgo).map((n) => n.title),
        ...(state.queue || []).filter((q) => q && q.title && (Date.parse(q.createdAt || q.updatedAt || '') || 0) >= sevenDaysAgo).map((q) => q.title),
      ].filter((t, i, arr) => t && arr.indexOf(t) === i);

      const plannedCoverAsset = selectedLiveGroup[0] || ownCandidates[0] || null;
      const plannedCoverRole = plannedCoverAsset ? resolveAssetRole(plannedCoverAsset) : '';
      const composed = await composeOrderDrivenLiveNoteWithLlm({
        dshCtx,
        profile,
        viralRef,
        candidateAssets: ownCandidates,
        visualStructureHint,
        recentTitles,
        negativeKeywords: state.negativeKeywords || [],
        complianceRedlines: state.complianceRedlines || [],
        factorSlice: copyFactorSlice,
        promptFactors: state.promptFactors || [],
        coverRole: plannedCoverRole,
        noteType: resolvedNoteType,
        modelKey: mc.copyModelKey || '',
        thinkingLevel: mc.copyThinkingLevel || 'auto',
        maxPick: Math.min(5, ownCandidates.length),
        rotationSeed: recentTitles.length + (copyRotationCounter++),
        customPrompt: String(state.copyPrompts?.liveNoteCopy || ''),
      });
      if (composed && composed.ok) {
        copyEngine = composed.engine || 'dsh_llm';
        finalTitle = finalTitle || composed.title;
        finalBody = finalBody || composed.body;
        if (finalTags.length === 0 && Array.isArray(composed.hashtags) && composed.hashtags.length > 0) {
          finalTags = composed.hashtags;
        }
        if (Array.isArray(composed.selectedAssetIds) && composed.selectedAssetIds.length > 0) {
          finalIds = composed.selectedAssetIds;
        }
        selectionReason = composed.selectionReason || '';
        appliedFactorIds = Array.isArray(composed.appliedFactorIds) ? composed.appliedFactorIds : [];
        factorMeta = composed.factorMeta || null;
      }
    }

    // 兜底硬保底：
    // 1) 同案例原序/换封面轮换策略下，强制锁定 P1 = 未当过封面的指定实况（严禁大模型把已当过封面的图换回 P1），并保齐同案例所有内页；
    // 2) 其他场景确保 P1 必为本品实况封面；若单封面实况成篇不足 3 图且有本品实拍细节图，自动补齐到 3~4 图
    if (selectedLiveGroup.length > 0) {
      if ((isLockedOrderStrategy || Boolean(preferredCoverId)) && lockedCoverId && selectedLiveGroup.length >= 2) {
        finalIds = selectedLiveGroup.map((a) => a.id);
      } else {
        const coverFirstIdx = finalIds.findIndex((id) => {
          const hit = selectedLiveGroup.find((a) => a.id === id);
          return Boolean(hit && isCoverEligible(hit));
        });
        if (coverFirstIdx > 0) {
          const [coverHead] = finalIds.splice(coverFirstIdx, 1);
          finalIds.unshift(coverHead);
        } else if (coverFirstIdx < 0) {
          const fallbackCover = selectedLiveGroup.find((a) => isCoverEligible(a)) || selectedLiveGroup[0];
          finalIds = [fallbackCover.id, ...finalIds.filter((id) => id !== fallbackCover.id)].slice(0, 5);
        }
        if (coherenceMode === 'single_cover_plus_details' && finalIds.length < 3 && extraProfileDetails.length > 0) {
          for (const det of extraProfileDetails) {
            if (finalIds.length >= 3) break;
            if (!finalIds.includes(det.id)) finalIds.push(det.id);
          }
        }
      }
    }

    if (targetNoteId) {
      const pickedAssets = finalIds
        .map((id) => allAssets.find((a) => a && a.id === id))
        .filter(Boolean);
      const nextImages = [];
      const nextLiveMedia = [];
      for (const a of pickedAssets) {
        const img = String(a.image || '').trim();
        if (!img || nextImages.includes(img)) continue;
        nextImages.push(img);
        if (a.video) nextLiveMedia.push({ image: img, video: String(a.video).trim() });
      }
      let updatedNote = null;
      const nowIso = new Date().toISOString();
      store.mutate((st) => {
        const idx = (st.graphicNotes || []).findIndex((n) => n && n.id === targetNoteId);
        if (idx < 0) return;
        const cur = st.graphicNotes[idx];
        const useImages = nextImages.length > 0 ? nextImages : (Array.isArray(cur.images) ? cur.images : []);
        const useLive = nextImages.length > 0 ? nextLiveMedia : (Array.isArray(cur.liveMedia) ? cur.liveMedia : []);
        const nextTitleVal = clampNoteTitleGraphemes(finalTitle || cur.title || '', 20);
        const nextBodyVal = String(finalBody || cur.body || '').trim();
        const nextTagsVal = (Array.isArray(finalTags) && finalTags.length > 0) ? finalTags : (Array.isArray(cur.hashtags) ? cur.hashtags : []);
        const nextHasLive = useLive.some((m) => m && m.video);
        const imagesChanged = JSON.stringify(useImages) !== JSON.stringify(cur.images || []);
        const coverAsset = pickedAssets[0] || null;
        const resolvedCoverRole = coverAsset ? resolveAssetRole(coverAsset) : '';
        updatedNote = {
          ...cur,
          baseProfileId: profile.id,
          noteType: resolvedNoteType,
          title: nextTitleVal,
          body: nextBodyVal,
          hashtags: nextTagsVal,
          images: useImages,
          liveMedia: useLive,
          hasLivePhoto: nextHasLive,
          appliedFactorIds,
          factorMeta: (factorMeta || resolvedCoverRole) ? { ...(factorMeta || {}), coverRole: resolvedCoverRole } : (cur.factorMeta || null),
          photosAlbumName: imagesChanged ? '' : (cur.photosAlbumName || ''),
          photosImportedAt: imagesChanged ? '' : (cur.photosImportedAt || ''),
          updatedAt: nowIso,
        };
        st.graphicNotes[idx] = updatedNote;
        for (const q of (st.queue || [])) {
          if (q && (q.noteId === targetNoteId || q.productId === targetNoteId)) {
            q.title = updatedNote.title;
            q.image = (updatedNote.images && updatedNote.images[0]) || q.image;
            q.hasLivePhoto = updatedNote.hasLivePhoto;
            q.noteType = updatedNote.noteType;
            q.baseProfileId = updatedNote.baseProfileId;
            q.updatedAt = nowIso;
          }
        }
      });
      if (!updatedNote) throw new GuardError('NOTE_NOT_FOUND', '未找到对应笔记，无法重新组装');
      const outObj = {
        ok: true,
        note: updatedNote,
        copyEngine,
        selectionReason,
        coherenceMode,
        coherenceGroupKey,
      };
      finalizeAsmTask(outObj);
      return outObj;
    }

    const assembled = service.assembleNoteFromMedia({
      ids: finalIds,
      profileId: profile.id,
      noteType: resolvedNoteType,
      title: finalTitle,
      body: finalBody,
      hashtags: finalTags,
    });
    if (assembled && assembled.note && assembled.note.id && (appliedFactorIds.length > 0 || factorMeta)) {
      const firstImg = Array.isArray(assembled.note.images) ? assembled.note.images[0] : '';
      const coverRole = String((firstImg && profile?.imageMeta?.[firstImg]?.role) || '').trim();
      store.mutate((st) => {
        const hit = (st.graphicNotes || []).find((n) => n && n.id === assembled.note.id);
        if (!hit) return;
        hit.appliedFactorIds = appliedFactorIds;
        hit.factorMeta = { ...(factorMeta || {}), coverRole };
      });
    }
    const outObj = {
      ...assembled,
      copyEngine,
      selectionReason,
      coherenceMode,
      coherenceGroupKey,
      taskId: asmTaskId || '',
    };
    finalizeAsmTask(outObj);
    return outObj;
    } catch (asmErr) {
      finalizeAsmTask(null, asmErr?.message || String(asmErr));
      throw asmErr;
    }
  }

  async function composeVideoNoteCopy({
    profileId = '',
    viralRefId = '',
    noteType = '',
  } = {}) {
    const st = scopeStateByPlatforms(store.read());
    const activeProfiles = (st.baseProfiles || []).filter((p) => p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true);
    const profile = (profileId && activeProfiles.find((p) => p.id === profileId)) || activeProfiles[0] || null;
    if (!profile) return { ok: false, engine: 'fallback', reason: 'missing_profile' };
    const resolvedNoteType = noteType
      || (String(profile.xhsProductId || profile.douyinProductId || '').trim() ? 'cart' : 'organic');
    const viralRef = (viralRefId && (st.viralRefs || []).find((v) => v && v.id === viralRefId))
      || (st.viralRefs || []).find((v) => v && (v.title || v.body))
      || null;
    const sevenDaysAgo = Date.now() - 7 * 86400000;
    const recentTitles = [
      ...(st.graphicNotes || []).filter((n) => n && n.title && (Date.parse(n.publishedAt || n.updatedAt || '') || 0) >= sevenDaysAgo).map((n) => n.title),
      ...(st.queue || []).filter((q) => q && q.title && (Date.parse(q.createdAt || q.updatedAt || '') || 0) >= sevenDaysAgo).map((q) => q.title),
    ].filter((t, i, arr) => t && arr.indexOf(t) === i);
    const mc = (st.modelConfig && typeof st.modelConfig === 'object') ? st.modelConfig : {};
    const videoFactorSlice = selectPromptFactorsForInjection(st.promptFactors || [], { scope: 'copy' });
    return composeOrderDrivenLiveNoteWithLlm({
      dshCtx: getDshCtx(),
      profile,
      viralRef,
      candidateAssets: [],
      recentTitles,
      negativeKeywords: st.negativeKeywords || [],
      complianceRedlines: st.complianceRedlines || [],
      factorSlice: videoFactorSlice,
      promptFactors: st.promptFactors || [],
      noteType: resolvedNoteType,
      isVideoNote: true,
      modelKey: mc.copyModelKey || '',
      thinkingLevel: mc.copyThinkingLevel || 'auto',
      maxPick: 1,
      rotationSeed: recentTitles.length + (copyRotationCounter++),
      customPrompt: String(st.copyPrompts?.videoNoteCopy || ''),
    });
  }

  async function reassembleNote({ noteId = '' } = {}) {
    const nid = String(noteId || '').trim();
    if (!nid) throw new GuardError('INVALID_INPUT', '缺少笔记 ID');
    const st = scopeStateByPlatforms(store.read());
    const existing = (st.graphicNotes || []).find((n) => n && n.id === nid);
    if (!existing) throw new GuardError('NOTE_NOT_FOUND', '未找到对应笔记');
    // 隐式人工负向信号：用户手动点击「重组装」说明旧文案/配图未达预期
    if (typeof service.recordNoteImplicitFeedback === 'function') {
      try { service.recordNoteImplicitFeedback(nid, 'loss', '详情页点重组装'); } catch {}
    }
    const isVideoNote = Boolean(
      existing.paradigm === '主图视频笔记'
      || (!existing.hasLivePhoto && Array.isArray(existing.liveMedia) && existing.liveMedia.some((m) => m && m.video)),
    );
    if (isVideoNote) {
      // 视频笔记与实况图文完全共用同一套 composeOrderDrivenLiveNoteWithLlm 极简高转化引擎与后置守卫
      const composed = await composeVideoNoteCopy({
        profileId: existing.baseProfileId || '',
        viralRefId: existing.viralRefId || '',
        noteType: existing.noteType || '',
      });
      let updatedNote = null;
      const nowIso = new Date().toISOString();
      store.mutate((raw) => {
        const idx = (raw.graphicNotes || []).findIndex((n) => n && n.id === nid);
        if (idx < 0) return;
        const cur = raw.graphicNotes[idx];
        updatedNote = {
          ...cur,
          title: clampNoteTitleGraphemes(composed?.title || cur.title || '', 20),
          body: String(composed?.body || cur.body || '').trim(),
          hashtags: (Array.isArray(composed?.hashtags) && composed.hashtags.length > 0) ? composed.hashtags : (cur.hashtags || []),
          appliedFactorIds: Array.isArray(composed?.appliedFactorIds) ? composed.appliedFactorIds : (cur.appliedFactorIds || []),
          factorMeta: composed?.factorMeta ? { ...(cur.factorMeta || {}), ...composed.factorMeta } : (cur.factorMeta || null),
          updatedAt: nowIso,
        };
        raw.graphicNotes[idx] = updatedNote;
        for (const q of (raw.queue || [])) {
          if (q && (q.noteId === nid || q.productId === nid)) {
            q.title = updatedNote.title;
            q.updatedAt = nowIso;
          }
        }
      });
      return { ok: true, note: updatedNote || existing, copyEngine: composed?.engine || 'fallback' };
    }
    return composeAndAssembleLiveNote({
      profileId: existing.baseProfileId || '',
      viralRefId: existing.viralRefId || '',
      noteType: existing.noteType || '',
      targetNoteId: nid,
    });
  }

  return {
    executeTask,
    startTaskAsync,
    setOnTaskDone,
    cancelTask,
    resumePendingVideoTasks,
    composeAndAssembleLiveNote,
    composeVideoNoteCopy,
    reassembleNote,
    getJimengMeta,
    listLlmModels,
    polishNoteCopy,
    polishProductCopy,
    aiTagMediaAsset,
    runAutoRsiEvolution,
    patrolXhsCases,
    planScenesAndCopy,
    createSceneVariant,
    deconstructViralRef,
    importViralCaseByUrl,
    convertNoteToLivePhotos,
    runLocalLivePhoto,
    extractLiveCoverFrames,
    pickLiveSlotCover,
    autoTagScenePayload,
    previewPrompt,
    generateAiTopics,
    generateAiCopy,
    saveTopicCopy,
    matchMediaForTopic,
    indexVisualAssets,
  };
}
