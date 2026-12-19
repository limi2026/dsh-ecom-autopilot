// 0-Token deterministic local hard guards (AGENTS.md §2.2 & §5, 后端.md §5.4).
import fs from 'node:fs';
import { isAllowedVideoFile, isVideoFile, todayDateString } from './models.mjs';
import { evaluateWinnerChaseEligibility } from './gpm-loop.mjs';

export class GuardError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
    this.details = details;
    this.httpStatus = 400;
  }
}

export const BANNED_WORDS = [
  '第一',
  '全网第一',
  '销量第一',
  '最便宜',
  '全网最低',
  '最低价',
  '绝对',
  '顶级',
  '极品',
  '国家级',
  '永久不发黄',
  '永不发黄',
  '100%',
  '摔不坏',
  '砸不烂',
  '假一赔十',
  '史无前例',
  '万能',
  '最佳',
  '最好',
  '天花板级',
];

// 日常序数/摄影视角表达（如「第一天」「第一时间」「第一人称」「第一视角」）不属于广告法极限词「第一」
const SAFE_ORDINAL_FIRST_RE = /第一(?:天|时间|次|眼|步|张|个|件|行|反应|印象|感觉|批|波|秒|下|回|人称|视角)/g;

function normalizeRedlinePhrases(extraRedlines = []) {
  if (!Array.isArray(extraRedlines) || extraRedlines.length === 0) return [];
  const out = [];
  for (const item of extraRedlines) {
    const phrase = String(typeof item === 'string' ? item : (item?.phrase || '')).trim();
    if (phrase && !out.includes(phrase)) out.push(phrase);
  }
  return out;
}

export function checkBannedWords(text = '', extraRedlines = []) {
  const s = String(text || '');
  const masked = s.replace(SAFE_ORDINAL_FIRST_RE, '');
  const custom = normalizeRedlinePhrases(extraRedlines);
  const allWords = custom.length > 0 ? [...new Set([...BANNED_WORDS, ...custom])] : BANNED_WORDS;
  const hits = allWords.filter((w) => (w === '第一' ? masked.includes(w) : s.includes(w)));
  return { ok: hits.length === 0, hits };
}

export function sanitizeBannedWords(text = '', extraRedlines = []) {
  let out = String(text || '');
  const placeholders = [];
  out = out.replace(SAFE_ORDINAL_FIRST_RE, (m) => {
    const token = `__SAFE_ORD_${placeholders.length}__`;
    placeholders.push(m);
    return token;
  });
  const custom = normalizeRedlinePhrases(extraRedlines);
  const allWords = custom.length > 0 ? [...new Set([...BANNED_WORDS, ...custom])] : BANNED_WORDS;
  const sorted = [...allWords].sort((a, b) => b.length - a.length);
  for (const w of sorted) {
    if (out.includes(w)) out = out.split(w).join('');
  }
  placeholders.forEach((orig, idx) => {
    out = out.split(`__SAFE_ORD_${idx}__`).join(orig);
  });
  return out.replace(/\s{2,}/g, ' ').trim();
}

export function assertNoBannedWords(text, fieldLabel = '文案', extraRedlines = []) {
  const res = checkBannedWords(text, extraRedlines);
  if (!res.ok) {
    throw new GuardError(
      'BANNED_WORD_BLOCKED',
      `${fieldLabel}命中违禁/红线词：${res.hits.join('、')}`,
      { field: fieldLabel, hits: res.hits },
    );
  }
  return res;
}

export function assertNoVideoFiles(files = [], fieldLabel = '素材') {
  const list = Array.isArray(files) ? files : [files];
  const bad = list.filter((f) => f && isVideoFile(String(f)));
  if (bad.length > 0) {
    throw new GuardError(
      'VIDEO_NOT_ALLOWED',
      `纯商品卡系统禁止导入视频文件（${fieldLabel}）：${bad.join(', ')}`,
      { field: fieldLabel, files: bad },
    );
  }
}

/**
 * 硬锁 1：价格底线硬锁（Floor Price Guard）
 * 任何商品卡的生成、修改与发车售价严禁低于 BaseProfile.minPrice。
 */
export function assertFloorPrice({ price, specs, minPrice, profileName = '' }) {
  const floor = Number(minPrice);
  if (!Number.isFinite(floor) || floor <= 0) {
    throw new GuardError(
      'FLOOR_PRICE_VIOLATION',
      `价格底线配置异常（minPrice 必须大于 0）`,
      { minPrice },
    );
  }

  if (price !== undefined && price !== null) {
    const p = Number(price);
    if (!Number.isFinite(p) || p < floor) {
      throw new GuardError(
        'FLOOR_PRICE_VIOLATION',
        `价格底线拦截：售价 ¥${Number.isFinite(p) ? p.toFixed(2) : price} 低于底价 ¥${floor.toFixed(2)}${profileName ? `（${profileName}）` : ''}`,
        { price: p, minPrice: floor },
      );
    }
  }

  if (Array.isArray(specs)) {
    for (const sp of specs) {
      const p = Number(sp.price);
      if (!Number.isFinite(p) || p < floor) {
        throw new GuardError(
          'FLOOR_PRICE_VIOLATION',
          `价格底线拦截：规格「${sp.color || '未命名'}」售价 ¥${Number.isFinite(p) ? p.toFixed(2) : sp.price} 低于底价 ¥${floor.toFixed(2)}`,
          { color: sp.color, price: p, minPrice: floor },
        );
      }
    }
  }
}

/**
 * 硬锁 2：母体主卡与出单防误删硬锁（Anti-Misdelete Guard）
 * delist_product 仅允许下架由套图派生的非母体发车链接（带 imageSetId 或历史副卡，且 douyinProductId 不与商品母体编码重合）且满足 orders === 0 && exposure === 0。
 */
export function evaluateDelistEligibility({ profile, metric, cleanDays = 7, skipCleanDays = false, mainCardCodes = null }) {
  if (!metric) {
    return { allowed: false, reason: '未找到对应的赛马记录' };
  }
  if (!profile) {
    return { allowed: false, reason: '未找到关联的商品档案，禁止盲删' };
  }
  const isDerivedSetListing = Boolean(metric.imageSetId) || profile.cardType === '副卡';
  if (!isDerivedSetListing) {
    return { allowed: false, reason: `禁止下架商品母体主卡（${profile.shortTitle || profile.id}）` };
  }
  if (profile.code && metric.douyinProductId && String(metric.douyinProductId) === String(profile.code)) {
    return { allowed: false, reason: `禁止下架：商品 ID（${metric.douyinProductId}）与商品母体编码重合，防止误下架主卡` };
  }
  if (mainCardCodes && metric.douyinProductId && mainCardCodes.has(String(metric.douyinProductId))) {
    return { allowed: false, reason: `禁止下架：商品 ID（${metric.douyinProductId}）与主卡编码重合，防止误下架主卡` };
  }
  if (Number(metric.orders) > 0) {
    return { allowed: false, reason: `禁止下架历史出单商品（已出单 ${metric.orders} 单）` };
  }
  if (Number(metric.exposure) > 0) {
    return { allowed: false, reason: `禁止下架有曝光商品（当前曝光 ${metric.exposure}）` };
  }
  if (!skipCleanDays && Number(metric.daysZeroExposure) < Number(cleanDays)) {
    return {
      allowed: false,
      reason: `连续零曝光天数未达标（当前 ${metric.daysZeroExposure} 天 < 阈值 ${cleanDays} 天）`,
    };
  }
  return { allowed: true, reason: '' };
}

export function assertDelistAllowed({ profile, metric, cleanDays = 7, skipCleanDays = false, mainCardCodes = null }) {
  const verdict = evaluateDelistEligibility({ profile, metric, cleanDays, skipCleanDays, mainCardCodes });
  if (!verdict.allowed) {
    throw new GuardError('DELIST_GUARD_BLOCKED', `防误删硬锁拦截：${verdict.reason}`, {
      profileId: profile?.id || null,
      cardType: profile?.cardType || null,
      metricId: metric?.id || null,
      orders: metric?.orders ?? null,
      exposure: metric?.exposure ?? null,
      daysZeroExposure: metric?.daysZeroExposure ?? null,
      cleanDays,
      skipCleanDays,
    });
  }
  return verdict;
}

/**
 * 硬锁 3：必填项 + sku_bind 一致性校验
 */
export function checkQueueItemConsistency(item, profile, assetSkuBind = '全款式通用', extraRedlines = []) {
  const missing = [];
  if (!String(item?.title || '').trim()) missing.push('title');
  if (!String(item?.baseProfileId || '').trim()) missing.push('baseProfileId');
  if (!String(item?.image || '').trim()) missing.push('image');
  if (!String(item?.skuBind || '').trim()) missing.push('skuBind');
  if (!Number.isFinite(Number(item?.price)) || Number(item?.price) <= 0) missing.push('price');

  if (missing.length > 0) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_FIELD',
      reason: `缺少必填项：${missing.join(', ')}`,
      missing,
    };
  }

  if (isVideoFile(item.image)) {
    return {
      ok: false,
      code: 'VIDEO_NOT_ALLOWED',
      reason: '纯商品卡不允许绑定视频素材',
    };
  }

  const title = String(item.title);
  const skuBind = String(item.skuBind);

  const banned = checkBannedWords(title, extraRedlines);
  if (!banned.ok) {
    return {
      ok: false,
      code: 'BANNED_WORD_BLOCKED',
      reason: `标题含违禁/红线词：${banned.hits.join('、')}`,
      hits: banned.hits,
    };
  }

  if (profile) {
    const floor = Number(profile.minPrice);
    if (Number.isFinite(floor) && floor > 0 && Number(item.price) < floor) {
      return {
        ok: false,
        code: 'FLOOR_PRICE_VIOLATION',
        reason: `售价 ¥${Number(item.price).toFixed(2)} 低于底价 ¥${floor.toFixed(2)}`,
      };
    }

    if (Array.isArray(profile.specs) && profile.specs.length > 0) {
      const hasSku = profile.specs.some((sp) => sp.color === skuBind);
      if (!hasSku) {
        return {
          ok: false,
          code: 'SKU_BIND_MISMATCH',
          reason: `绑定款式「${skuBind}」不在商品规格列表中`,
        };
      }
    }
  }

  if (assetSkuBind && assetSkuBind !== '全款式通用' && assetSkuBind !== skuBind) {
    return {
      ok: false,
      code: 'SKU_BIND_MISMATCH',
      reason: `素材仅限「${assetSkuBind}」，与当前绑定「${skuBind}」不一致`,
    };
  }

  if (/(磁吸|MagSafe)/i.test(title) && !/(磁吸|MagSafe)/i.test(skuBind)) {
    return {
      ok: false,
      code: 'SKU_BIND_MISMATCH',
      reason: `标题含磁吸词，但绑定款式「${skuBind}」非磁吸版`,
    };
  }

  if (/(非磁吸|无磁吸)/.test(title) && /(磁吸|MagSafe)/i.test(skuBind)) {
    return {
      ok: false,
      code: 'SKU_BIND_MISMATCH',
      reason: `标题标明无磁吸，但绑定款式为「${skuBind}」`,
    };
  }

  return { ok: true, code: '', reason: '' };
}

export function assertQueueItemConsistency(item, profile, assetSkuBind = '全款式通用', extraRedlines = []) {
  const res = checkQueueItemConsistency(item, profile, assetSkuBind, extraRedlines);
  if (!res.ok) {
    throw new GuardError(res.code, res.reason, res);
  }
  return res;
}

/**
 * 带货图文挂车与发布前置硬锁（0 Token）
 * 1) 关联商品必须存在且已上架（具备真实 douyinProductId）
 * 2) 组图 3~9 张且禁止视频文件混入
 * 3) 标题、正文、话题无违禁词
 */
export function checkNotePublishReadiness(note, profile, { requirePublishedProduct = true, requireMinImages = true, extraRedlines = [] } = {}) {
  if (!note || typeof note !== 'object') {
    return { ok: false, code: 'MISSING_REQUIRED_FIELD', reason: '缺少带货图文作品数据' };
  }
  const title = String(note.title || '').trim();
  if (!title) {
    return { ok: false, code: 'MISSING_REQUIRED_FIELD', reason: '带货图文标题不能为空' };
  }
  const images = Array.isArray(note.images) ? note.images.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const allowSingleSlide = Boolean(note.hasLivePhoto || note.viralRefId);
  const minCount = (requireMinImages && !allowSingleSlide) ? 3 : 1;
  if (images.length < minCount || images.length > 9) {
    return {
      ok: false,
      code: 'NOTE_IMAGE_COUNT_INVALID',
      reason: minCount >= 3
        ? `带货图文组图数量需为 3~9 张（当前 ${images.length} 张）`
        : `带货图文至少需保留 1 张、最多 9 张图片（当前 ${images.length} 张）`,
    };
  }
  const badVideos = images.filter((f) => isVideoFile(f));
  if (badVideos.length > 0) {
    return {
      ok: false,
      code: 'VIDEO_NOT_ALLOWED',
      reason: `带货图文图片槽禁止混入视频文件：${badVideos.join(', ')}`,
    };
  }
  const bannedTitle = checkBannedWords(title, extraRedlines);
  if (!bannedTitle.ok) {
    return {
      ok: false,
      code: 'BANNED_WORD_BLOCKED',
      reason: `图文标题命中违禁/红线词：${bannedTitle.hits.join('、')}`,
      hits: bannedTitle.hits,
    };
  }
  const body = String(note.body || '').trim();
  if (body) {
    const bannedBody = checkBannedWords(body, extraRedlines);
    if (!bannedBody.ok) {
      return {
        ok: false,
        code: 'BANNED_WORD_BLOCKED',
        reason: `图文正文命中违禁/红线词：${bannedBody.hits.join('、')}`,
        hits: bannedBody.hits,
      };
    }
  }
  const tagsText = Array.isArray(note.hashtags) ? note.hashtags.join(' ') : String(note.hashtags || '');
  if (tagsText) {
    const bannedTags = checkBannedWords(tagsText, extraRedlines);
    if (!bannedTags.ok) {
      return {
        ok: false,
        code: 'BANNED_WORD_BLOCKED',
        reason: `图文话题命中违禁/红线词：${bannedTags.hits.join('、')}`,
        hits: bannedTags.hits,
      };
    }
  }
  const afterSearchText = Array.isArray(note.afterSearchKeywords) ? note.afterSearchKeywords.join(' ') : String(note.afterSearchKeywords || '');
  if (afterSearchText) {
    const bannedSearch = checkBannedWords(afterSearchText, extraRedlines);
    if (!bannedSearch.ok) {
      return {
        ok: false,
        code: 'BANNED_WORD_BLOCKED',
        reason: `看后搜词命中违禁/红线词：${bannedSearch.hits.join('、')}`,
        hits: bannedSearch.hits,
      };
    }
  }
  // 非挂车养号/拉互动图文：保留违禁词/图数/查重校验，豁免挂车商品已上架要求
  const isOrganic = String(note.noteType || '').toLowerCase() === 'organic';
  if (isOrganic) {
    return { ok: true, code: '', reason: '', mountProductId: '', noteType: 'organic' };
  }
  if (!profile) {
    return { ok: false, code: 'MOUNT_PRODUCT_MISSING', reason: '未找到待挂载的商品档案' };
  }
  const mountPid = String(note.douyinProductId || profile.douyinProductId || (profile.publishStatus === 'published' ? profile.code : '') || '').trim();
  if (requirePublishedProduct) {
    if (profile.publishStatus === 'delisted') {
      return {
        ok: false,
        code: 'MOUNT_PRODUCT_UNPUBLISHED',
        reason: `挂载商品「${profile.shortTitle || profile.title}」已下架，请先重新上架或更换商品`,
      };
    }
    if (!mountPid || (profile.publishStatus && profile.publishStatus !== 'published' && !note.douyinProductId && !profile.douyinProductId)) {
      return {
        ok: false,
        code: 'MOUNT_PRODUCT_UNPUBLISHED',
        reason: `挂载商品「${profile.shortTitle || profile.title}」尚未在抖店上架（缺少真实商品 ID），禁止挂车发图文`,
      };
    }
  }
  return { ok: true, code: '', reason: '', mountProductId: mountPid, noteType: 'cart' };
}

export function assertNotePublishReadiness(note, profile, opts = {}) {
  const res = checkNotePublishReadiness(note, profile, opts);
  if (!res.ok) {
    throw new GuardError(res.code, res.reason, res);
  }
  return res;
}

/**
 * 带货图文维护清理防误删硬锁（0 Token）
 * 仅允许清理满足 orders === 0 && exposure === 0（批量须满 cleanDays 天）的图文，严禁误删出单或有曝光作品。
 */
export function evaluateNoteCleanupEligibility({ note, metric, cleanDays = 7, skipCleanDays = false }) {
  if (!metric) {
    return { allowed: false, reason: '未找到对应的图文赛马记录' };
  }
  if (Number(metric.orders) > 0) {
    return { allowed: false, reason: `禁止清理历史出单图文（已出单 ${metric.orders} 单）` };
  }
  if (Number(metric.exposure) > 0) {
    return { allowed: false, reason: `禁止清理有曝光图文（当前曝光 ${metric.exposure}）` };
  }
  if (!skipCleanDays && Number(metric.daysZeroExposure) < Number(cleanDays)) {
    return {
      allowed: false,
      reason: `连续零曝光天数未达标（当前 ${metric.daysZeroExposure} 天 < 阈值 ${cleanDays} 天）`,
    };
  }
  if (!metric.douyinNoteId && !(note && note.douyinNoteId) && !metric.title) {
    return { allowed: false, reason: '缺少抖店图文标识，无法精准定位维护对象' };
  }
  return { allowed: true, reason: '' };
}

export function assertNoteCleanupAllowed(params) {
  const verdict = evaluateNoteCleanupEligibility(params);
  if (!verdict.allowed) {
    throw new GuardError('DELIST_GUARD_BLOCKED', `图文防误删硬锁拦截：${verdict.reason}`, {
      metricId: params?.metric?.id || null,
      noteId: params?.note?.id || params?.metric?.noteId || null,
      orders: params?.metric?.orders ?? null,
      exposure: params?.metric?.exposure ?? null,
      daysZeroExposure: params?.metric?.daysZeroExposure ?? null,
      cleanDays: params?.cleanDays ?? 7,
      skipCleanDays: Boolean(params?.skipCleanDays),
    });
  }
  return verdict;
}

/**
 * 带货视频挂车与发布前置硬锁（0 Token）
 * 1) 关联商品必须存在且已上架（具备真实 douyinProductId）
 * 2) 合法视频文件（MP4/MOV/WEBM 且 ≤100MB）
 * 3) 标题、正文、话题无违禁词
 */
const MAX_VIDEO_FILE_BYTES = 100 * 1024 * 1024;

export function checkVideoPublishReadiness(video, profile, { requirePublishedProduct = true, requireVideoFile = true, resolveVideoFile = null, extraRedlines = [] } = {}) {
  if (!video || typeof video !== 'object') {
    return { ok: false, code: 'MISSING_REQUIRED_FIELD', reason: '缺少带货视频作品数据' };
  }
  const title = String(video.title || '').trim();
  if (!title) {
    return { ok: false, code: 'MISSING_REQUIRED_FIELD', reason: '带货视频标题不能为空' };
  }
  const videoFile = String(video.videoFile || '').trim();
  if (requireVideoFile && !videoFile) {
    return { ok: false, code: 'VIDEO_FILE_MISSING', reason: '缺少视频文件，请先导入 MP4 或重生成视频' };
  }
  if (videoFile) {
    if (!isAllowedVideoFile(videoFile)) {
      return { ok: false, code: 'INVALID_VIDEO', reason: `带货视频仅支持 MP4/MOV/WEBM 格式：${videoFile}` };
    }
    if (typeof resolveVideoFile === 'function') {
      const fullPath = resolveVideoFile(videoFile);
      if (fullPath && fs.existsSync(fullPath)) {
        const size = fs.statSync(fullPath).size;
        if (size > MAX_VIDEO_FILE_BYTES) {
          return { ok: false, code: 'VIDEO_TOO_LARGE', reason: `视频体积超过 100MB 上限（当前 ${(size / (1024 * 1024)).toFixed(1)}MB）` };
        }
      }
    }
  }
  if (video.coverImage && isVideoFile(video.coverImage)) {
    return { ok: false, code: 'VIDEO_NOT_ALLOWED', reason: '视频封面仅支持图片格式' };
  }
  const bannedTitle = checkBannedWords(title, extraRedlines);
  if (!bannedTitle.ok) {
    return { ok: false, code: 'BANNED_WORD_BLOCKED', reason: `视频标题命中违禁/红线词：${bannedTitle.hits.join('、')}`, hits: bannedTitle.hits };
  }
  const body = String(video.body || '').trim();
  if (body) {
    const bannedBody = checkBannedWords(body, extraRedlines);
    if (!bannedBody.ok) {
      return { ok: false, code: 'BANNED_WORD_BLOCKED', reason: `视频文案命中违禁/红线词：${bannedBody.hits.join('、')}`, hits: bannedBody.hits };
    }
  }
  const tagsText = Array.isArray(video.hashtags) ? video.hashtags.join(' ') : String(video.hashtags || '');
  if (tagsText) {
    const bannedTags = checkBannedWords(tagsText, extraRedlines);
    if (!bannedTags.ok) {
      return { ok: false, code: 'BANNED_WORD_BLOCKED', reason: `视频话题命中违禁/红线词：${bannedTags.hits.join('、')}`, hits: bannedTags.hits };
    }
  }
  if (!profile) {
    return { ok: false, code: 'MOUNT_PRODUCT_MISSING', reason: '未找到待挂载的商品档案' };
  }
  const mountPid = String(video.douyinProductId || profile.douyinProductId || (profile.publishStatus === 'published' ? profile.code : '') || '').trim();
  if (requirePublishedProduct) {
    if (profile.publishStatus === 'delisted') {
      return { ok: false, code: 'MOUNT_PRODUCT_UNPUBLISHED', reason: `挂载商品「${profile.shortTitle || profile.title}」已下架，请先重新上架或更换商品` };
    }
    if (!mountPid || (profile.publishStatus && profile.publishStatus !== 'published' && !video.douyinProductId && !profile.douyinProductId)) {
      return { ok: false, code: 'MOUNT_PRODUCT_UNPUBLISHED', reason: `挂载商品「${profile.shortTitle || profile.title}」尚未在抖店上架（缺少真实商品 ID），禁止挂车发视频` };
    }
  }
  return { ok: true, code: '', reason: '', mountProductId: mountPid };
}

export function assertVideoPublishReadiness(video, profile, opts = {}) {
  const res = checkVideoPublishReadiness(video, profile, opts);
  if (!res.ok) {
    throw new GuardError(res.code, res.reason, res);
  }
  return res;
}

export function assertWinnerChaseAllowed(params = {}) {
  const verdict = evaluateWinnerChaseEligibility(params);
  if (!verdict.allowed) {
    throw new GuardError('WINNER_VARIANT_STOP_LOSS', verdict.reason, {
      entry: verdict.entry,
      baseline: verdict.baseline,
    });
  }
  return verdict;
}

/**
 * 带货视频维护清理防误删硬锁（0 Token）
 * 仅允许清理满足 orders === 0 && exposure === 0（批量须满 cleanDays 天）的视频，严禁误删出单或有曝光作品。
 */
export function evaluateVideoCleanupEligibility({ video, metric, cleanDays = 7, skipCleanDays = false }) {
  if (!metric) return { allowed: false, reason: '未找到对应的视频赛马记录' };
  if (Number(metric.orders) > 0) return { allowed: false, reason: `禁止清理历史出单视频（已出单 ${metric.orders} 单）` };
  if (Number(metric.exposure) > 0) return { allowed: false, reason: `禁止清理有播放曝光视频（当前播放 ${metric.exposure}）` };
  if (!skipCleanDays && Number(metric.daysZeroExposure) < Number(cleanDays)) {
    return { allowed: false, reason: `连续零曝光天数未达标（当前 ${metric.daysZeroExposure} 天 < 阈值 ${cleanDays} 天）` };
  }
  if (!metric.douyinVideoId && !(video && video.douyinVideoId) && !metric.title) {
    return { allowed: false, reason: '缺少抖店视频标识，无法精准定位维护对象' };
  }
  return { allowed: true, reason: '' };
}

export function assertVideoCleanupAllowed(params) {
  const verdict = evaluateVideoCleanupEligibility(params);
  if (!verdict.allowed) {
    throw new GuardError('DELIST_GUARD_BLOCKED', `视频防误删硬锁拦截：${verdict.reason}`, {
      metricId: params?.metric?.id || null,
      videoId: params?.video?.id || params?.metric?.videoId || null,
      orders: params?.metric?.orders ?? null,
      exposure: params?.metric?.exposure ?? null,
      daysZeroExposure: params?.metric?.daysZeroExposure ?? null,
      cleanDays: params?.cleanDays ?? 7,
      skipCleanDays: Boolean(params?.skipCleanDays),
    });
  }
  return verdict;
}

/**
 * 硬锁 4：7 天查重拦截
 */
export function normalizeTitleKey(title = '') {
  return String(title)
    .toLowerCase()
    .replace(/[\s\-_·|/\\,，。！!？?【】[\]()（）'"“”‘’]/g, '');
}

function charBigrams(str) {
  const set = new Set();
  if (str.length < 2) {
    if (str) set.add(str);
    return set;
  }
  for (let i = 0; i < str.length - 1; i += 1) {
    set.add(str.slice(i, i + 2));
  }
  return set;
}

function bigramSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = charBigrams(a);
  const setB = charBigrams(b);
  let inter = 0;
  for (const x of setA) {
    if (setB.has(x)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

// 标题套路查重：去标点后前 8 字相同，或二元组相似度 ≥ 0.6，即视为同一套路
export function checkTitleTemplateDup(title = '', recentTitles = []) {
  const key = normalizeTitleKey(title);
  if (!key) return { dup: false, hit: '' };
  for (const other of recentTitles) {
    const ok = normalizeTitleKey(other);
    if (!ok) continue;
    const head = Math.min(8, key.length, ok.length);
    if (head >= 6 && key.slice(0, head) === ok.slice(0, head)) return { dup: true, hit: other };
    if (bigramSimilarity(key, ok) >= 0.6) return { dup: true, hit: other };
  }
  return { dup: false, hit: '' };
}

function inferCandidateContentType(item) {
  if (!item || typeof item !== 'object') return 'card';
  if (item.contentType === 'video' || item.videoId || item.douyinVideoId) return 'video';
  if (item.contentType === 'note' || item.noteId || item.douyinNoteId) return 'note';
  return 'card';
}

export function checkSevenDayDuplicate({
  title,
  contentType = '',
  queue = [],
  raceMetrics = [],
  excludeId = null,
  excludeIds = [],
  nowMs = Date.now(),
  threshold = 0.88,
  publishedOnly = true,
}) {
  const key = normalizeTitleKey(title);
  if (!key) return { ok: true };
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const targetType = contentType ? String(contentType).trim().toLowerCase() : '';
  const excludedSet = new Set([excludeId, ...(Array.isArray(excludeIds) ? excludeIds : [])].filter(Boolean));

  const delistedItemIds = new Set();
  const delistedNoteIds = new Set();
  const delistedVideoIds = new Set();
  for (const r of raceMetrics) {
    if (r && r.status === '已下架') {
      if (r.itemId) delistedItemIds.add(r.itemId);
      if (r.noteId) delistedNoteIds.add(r.noteId);
      if (r.videoId) delistedVideoIds.add(r.videoId);
    }
  }

  const candidates = [
    ...queue.map((q) => {
      const status = String(q.publishStatus || '').trim();
      const isPublished = status === 'published';
      const isDelisted = (q.id && delistedItemIds.has(q.id))
        || (q.noteId && delistedNoteIds.has(q.noteId))
        || (q.videoId && delistedVideoIds.has(q.videoId));
      return {
        id: q.id,
        itemId: q.id,
        noteId: q.noteId || '',
        videoId: q.videoId || '',
        source: 'queue',
        contentType: inferCandidateContentType(q),
        title: q.title,
        ts: Date.parse(q.publishedAt || q.updatedAt || q.createdAt || '') || nowMs,
        // 仅已成功发布且未下架的作品参与 7 天查重；草稿(ready)/失败(failed)/暂停(waiting_auth)/已下架不拦截
        active: !isDelisted && (publishedOnly ? isPublished : status !== 'failed'),
      };
    }),
    ...raceMetrics.map((r) => ({
      id: r.id,
      itemId: r.itemId || '',
      noteId: r.noteId || '',
      videoId: r.videoId || '',
      source: 'race',
      contentType: inferCandidateContentType(r),
      title: r.title,
      ts: Date.parse(r.updatedAt || r.createdAt || '') || nowMs,
      active: r.status !== '已下架',
    })),
  ];

  for (const item of candidates) {
    if (!item.active) continue;
    if (
      excludedSet.size > 0
      && (excludedSet.has(item.id)
        || (item.itemId && excludedSet.has(item.itemId))
        || (item.noteId && excludedSet.has(item.noteId))
        || (item.videoId && excludedSet.has(item.videoId)))
    ) {
      continue;
    }
    if (targetType && item.contentType !== targetType) continue;
    if (nowMs - item.ts > sevenDaysMs) continue;
    const otherKey = normalizeTitleKey(item.title);
    const sim = bigramSimilarity(key, otherKey);
    const sameOpening = (targetType === 'note' || targetType === 'video')
      && key.length >= 10
      && otherKey.length >= 10
      && key.slice(0, 10) === otherKey.slice(0, 10);
    if (sim >= threshold || sameOpening) {
      return {
        ok: false,
        duplicateOf: item.id,
        duplicateTitle: item.title,
        source: item.source,
        similarity: Number((sameOpening ? Math.max(sim, 0.85) : sim).toFixed(2)),
        sameOpening,
      };
    }
  }
  return { ok: true };
}

export function assertNoSevenDayDuplicate(params) {
  const res = checkSevenDayDuplicate(params);
  if (!res.ok) {
    throw new GuardError(
      'DUPLICATE_7D_BLOCKED',
      `7 天发布查重拦截：标题与 7 天内已上架同载体作品「${res.duplicateTitle}」高度重复（相似度 ${Math.round(res.similarity * 100)}%），微调标题即可发布`,
      res,
    );
  }
  return res;
}

/**
 * 硬锁 5：防风控单日上限熔断
 */
export function ensureQuotaDate(quota, now = new Date()) {
  const today = todayDateString(now);
  if (quota.lastQuotaDate !== today) {
    quota.lastQuotaDate = today;
    quota.publishedToday = 0;
    quota.delistedToday = 0;
  }
  return quota;
}

export function assertDailyQuota({ command, count = 1, quota, now = new Date() }) {
  ensureQuotaDate(quota, now);
  if (command === 'publish_product') {
    const limit = Number(quota.dailyPublishLimit || 20);
    const used = Number(quota.publishedToday || 0);
    if (used + count > limit) {
      throw new GuardError(
        'DAILY_QUOTA_EXCEEDED',
        `单日上架熔断：今日已发布 ${used} 条，本次 ${count} 条将超过上限 ${limit} 条`,
        { command, used, requested: count, limit },
      );
    }
  }
  if (command === 'delist_product') {
    const limit = Number(quota.dailyDelistLimit || 20);
    const used = Number(quota.delistedToday || 0);
    if (used + count > limit) {
      throw new GuardError(
        'DAILY_QUOTA_EXCEEDED',
        `单日下架熔断：今日已下架 ${used} 条，本次 ${count} 条将超过上限 ${limit} 条`,
        { command, used, requested: count, limit },
      );
    }
  }
}

export function extractNegativeKeywords(title = '', tags = '') {
  const raw = `${title} ${tags}`
    .split(/[\s,，/·|+]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 12);
  const stopWords = new Set([
    '适用',
    'iPhone',
    'iPhone18ProMax',
    '苹果18ProMax',
    '透明手机壳',
    '透明壳',
    '保护套',
    '手机壳',
  ]);
  const out = [];
  for (const w of raw) {
    if (stopWords.has(w)) continue;
    if (/^(适用)?(iPhone|苹果)18/i.test(w)) continue;
    if (!out.includes(w)) out.push(w);
  }
  return out.slice(0, 4);
}
