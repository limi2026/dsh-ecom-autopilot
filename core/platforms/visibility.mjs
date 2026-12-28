// 平台可见性（S5）：`enabled:false` 的平台，其数据从 /state 与漏斗统计里完全隐藏，
// store.json 原样保留（不做灰色只读历史），装回即恢复。共享资产（素材/实拍场景）不随平台隐藏。
import { getPlatform, isPlatformEnabled, listPlatforms } from './registry.mjs';

// 历史数据未标平台时归抖音（迁移前唯一平台），与 S6 字段中性化前的现状一致。
export const LEGACY_PLATFORM = 'douyin';

// 归一平台标识：清单 id / aliases（douyin、抖店、xiaohongshu…）→ 清单 id。
export function platformIdOf(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const pack = getPlatform(raw);
  return pack ? pack.id : raw.toLowerCase();
}

export function profilePlatform(profile) {
  if (!profile) return '';
  const explicit = platformIdOf(profile.platform);
  if (explicit) return explicit;
  const dy = String(profile.douyinProductId || '').trim();
  if (/^xhs_/i.test(dy)) return 'xhs';
  if (dy) return 'douyin';
  if (String(profile.xhsProductId || '').trim()) return 'xhs';
  return LEGACY_PLATFORM;
}

// 公开版：按任务显式目标平台判定；若未显式指定则识别历史单平台任务（如抖店商品同步/商品卡/视频），其余视为全渠道共享任务（返回 ''）。
export function taskPlatform(task) {
  if (!task) return '';
  const refs = task.contextRefs || {};
  const raw = refs.publishPlatform || refs.syncPlatform || refs.platform || '';
  if (raw) return platformIdOf(raw);
  if (refs.contentType === 'video' || refs.contentType === 'card') return 'douyin';
  const prompt = String(task.prompt || '');
  const mentionsDouyin = /抖店|抖音|fxg\.jinritemai/i.test(prompt);
  const mentionsXhs = /小红书|千帆|ark\.xiaohongshu/i.test(prompt);
  if (mentionsDouyin && !mentionsXhs) return 'douyin';
  if (mentionsXhs && !mentionsDouyin) return 'xhs';
  if (task.command === 'fetch_metrics' && /商品卡/.test(prompt) && !mentionsXhs) return 'douyin';
  if (task.command === 'fetch_metrics' && Array.isArray(task.logs) && task.logs.length > 0) {
    const logText = task.logs.map((l) => String(l?.msg || '')).join(' ');
    const logDouyin = /抖店|罗盘|fxg\.jinritemai|compass\.jinritemai/i.test(logText);
    const logXhs = /小红书|千帆|creator\.xiaohongshu|ark\.xiaohongshu/i.test(logText);
    if (logDouyin && !logXhs) return 'douyin';
    if (logXhs && !logDouyin) return 'xhs';
  }
  return '';
}

function notePlatform(note, ctx) {
  if (!note) return '';
  const explicit = platformIdOf(note.platform);
  if (explicit) return explicit;
  if (String(note.xhsNoteId || '').trim()) return 'xhs';
  if (String(note.douyinNoteId || '').trim()) return 'douyin';
  const profile = ctx.profileById.get(String(note.baseProfileId || ''));
  return profile ? profilePlatform(profile) : LEGACY_PLATFORM;
}

function videoPlatform(video) {
  if (!video) return '';
  // 视频载体目前只有抖音包声明，未标平台即抖音。
  return platformIdOf(video.platform) || LEGACY_PLATFORM;
}

function racePlatform(metric, ctx) {
  if (!metric) return '';
  const explicit = platformIdOf(metric.platform);
  if (explicit) return explicit;
  if (String(metric.xhsNoteId || '').trim()) return 'xhs';
  if (String(metric.douyinNoteId || '').trim()
    || String(metric.douyinProductId || '').trim()
    || String(metric.douyinVideoId || '').trim()
    || String(metric.videoId || '').trim()
    || metric.contentType === 'video') {
    return 'douyin';
  }
  const profile = ctx.profileById.get(String(metric.baseProfileId || ''));
  return profile ? profilePlatform(profile) : LEGACY_PLATFORM;
}

// 公开版：给 dispatch / runner / 读模型判定赛马记录归属平台（缺失字段回落商品档案与历史默认抖音）。
export function raceMetricPlatform(metric, state = {}) {
  return racePlatform(metric, buildContext(state || {}));
}

// 公开版：给队列 QC / 发布路由判定队列条目归属平台。
export function queueItemPlatform(item, state = {}) {
  return queuePlatform(item, buildContext(state || {}));
}

function queuePlatform(item, ctx) {
  if (!item) return '';
  const explicit = platformIdOf(item.platform);
  if (explicit) return explicit;
  const isVideo = item.contentType === 'video' || Boolean(item.videoId);
  const isNote = !isVideo && (item.contentType === 'note' || Boolean(item.noteId));
  if (isVideo) return 'douyin';
  if (isNote) {
    const note = ctx.noteById.get(String(item.noteId || ''));
    if (note) return notePlatform(note, ctx);
  }
  if (String(item.douyinProductId || '').trim()) return 'douyin';
  const profile = ctx.profileById.get(String(item.baseProfileId || ''));
  return profile ? profilePlatform(profile) : LEGACY_PLATFORM;
}

// 案例未标平台即共享灵感库，不随平台隐藏。
function viralRefPlatform(ref) {
  return ref ? platformIdOf(ref.platform) : '';
}

function buildContext(state) {
  const profileById = new Map();
  for (const p of state.baseProfiles || []) {
    if (p && p.id) profileById.set(String(p.id), p);
  }
  const noteById = new Map();
  for (const n of state.graphicNotes || []) {
    if (n && n.id) noteById.set(String(n.id), n);
  }
  return { profileById, noteById };
}

// 已启用平台集合；旧 store 未声明 platforms 字段时返回 null 表示不裁剪（首次 read 会由 ensurePlatformState 补齐）。
export function enabledPlatformIds(state) {
  if (!state || !state.platforms || typeof state.platforms !== 'object') return null;
  return new Set(listPlatforms().filter((p) => isPlatformEnabled(state, p.id)).map((p) => p.id));
}

/**
 * 按平台裁剪状态视图（纯函数，不改原 state）。
 * - 不传 platform：只保留已启用平台的数据（未装/停用平台的数据不进统计与列表）。
 * - 传 platform：只保留该平台的数据，且该平台须已启用。
 */
export function scopeStateByPlatforms(state = {}, { platform = '' } = {}) {
  const only = platformIdOf(platform);
  const enabled = enabledPlatformIds(state);
  if (!only && !enabled) return state;
  const allow = (pid) => {
    if (!pid) return !only; // 无平台归属的共享对象：聚合时保留，按平台拆分时不进任何渠道
    if (only) return pid === only && (!enabled || enabled.has(pid));
    return enabled.has(pid);
  };
  const ctx = buildContext(state);
  return {
    ...state,
    baseProfiles: (state.baseProfiles || []).filter((p) => p && allow(profilePlatform(p))),
    graphicNotes: (state.graphicNotes || []).filter((n) => n && allow(notePlatform(n, ctx))),
    shortVideos: (state.shortVideos || []).filter((v) => v && allow(videoPlatform(v))),
    viralRefs: (state.viralRefs || []).filter((v) => v && allow(viralRefPlatform(v))),
    queue: (state.queue || []).filter((q) => q && allow(queuePlatform(q, ctx))),
    raceMetrics: (state.raceMetrics || []).filter((r) => r && allow(racePlatform(r, ctx))),
  };
}
