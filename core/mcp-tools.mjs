import { computeFunnel, buildDailyPlan, deriveDaysOnline } from './funnel.mjs';
import { getActiveWaitingAuthTask } from './autopilot.mjs';
import { normalizePhotosWatchConfig } from './photos-watcher.mjs';
import { buildLayeredNoteHashtags, buildUnifiedXhsCopyPromptGuide, COPY_PROMPT_CATALOG, normalizeCopyPrompts } from './drafting.mjs';
import {
  normalizePromptFactors,
  recordFactorSignal,
  removePromptFactor,
  settleFactorsFromRaceMetrics,
  toggleFactorLock,
} from './factors.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// 9 pure read/write MCP tools + core workbench state operations (后端.md §3).
import {
  ATOMIC_COMMANDS,
  PUBLISH_STATUSES,
  buildSpecImagesMap,
  computeRaceStatus,
  computeSellingPointsHash,
  extractSellingPointsFromAttributes,
  isAllowedVideoFile,
  makeId,
  normalizeAgentTask,
  normalizeAutopilotState,
  normalizeAudienceProfile,
  normalizeAudienceTags,
  normalizeComplianceRedline,
  normalizeContentType,
  normalizeGraphicNote,
  normalizeImageMeta,
  normalizeImageSet,
  normalizeProfile,
  normalizeQueueItem,
  normalizeRaceMetric,
  normalizeSceneCopyVariant,
  normalizeSceneImage,
  normalizeSceneImages,
  normalizeSceneLibrary,
  normalizeSceneLibraryItem,
  normalizeSellingPoints,
  normalizeShortVideo,
  normalizeViralRef,
  nowIso,
  resolveImageSetMedia,
  sanitizeRaceTitle,
  todayDateString,
} from './models.mjs';
import { getAdapter } from './adapters/index.mjs';
import { SelectorsStore } from './selectors.mjs';
import {
  buildComboKey,
  buildWinnerRegistry,
  computeAccountGpmBaseline,
  evaluateGpmVerdict,
  normalizeVariantAxis,
  resolveMetricReach,
  resolveRaceComboMeta,
  variantAxisLabel,
} from './gpm-loop.mjs';
import { allowedSelectorSites, ensurePlatformState, getPlatform, isPlatformEnabled, listEnabledPlatforms, listPlatforms as listPlatformPacks, readPlatformIcon, resolve as resolvePlatformCapability } from './platforms/registry.mjs';
import { profilePlatform, queueItemPlatform, raceMetricPlatform, scopeStateByPlatforms, taskPlatform } from './platforms/visibility.mjs';
import {
  GuardError,
  assertDailyQuota,
  assertDelistAllowed,
  assertFloorPrice,
  assertNoBannedWords,
  assertNoSevenDayDuplicate,
  assertNoVideoFiles,
  assertQueueItemConsistency,
  assertWinnerChaseAllowed,
  checkQueueItemConsistency,
  checkSevenDayDuplicate,
  ensureQuotaDate,
  evaluateDelistEligibility,
  extractNegativeKeywords,
} from './guards.mjs';

const SYNTHETIC_PUBLISH_ID_RE = /^(?:dy_(?:note|vid)_|vid_dy_|note_dy_|xhs_ark_|xhs_prod_)/i;

function isRealExternalId(value) {
  const id = String(value || '').trim();
  return Boolean(id) && !SYNTHETIC_PUBLISH_ID_RE.test(id);
}

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'resolve_bot_context',
    description: '按指令意图与当前页面自动路由并返回最小上下文记忆胶囊（1 主卡 + 1 爆款参考 + 零曝光避坑词根）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '用户自然语言指令' },
        activeView: { type: 'string', description: '当前视图：launch | race | assets | product_detail | viral_detail' },
        activeEntityId: { type: 'string', description: '当前详情页实体 ID（可选）' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_product_archive',
    description: '读取产品库主卡/副卡档案、无字底图路径、价格底线 minPrice 与 SKU 规格矩阵。',
    inputSchema: {
      type: 'object',
      properties: {
        cardType: { type: 'string', enum: ['主卡', '副卡'], description: '按主卡或副卡筛选（可选）' },
        id: { type: 'string', description: '按商品 ID 或资料编码查询（可选）' },
      },
    },
  },
  {
    name: 'list_viral_refs',
    description: '按是否已出单优胜排序返回爆款参考主图与拆解提示词。',
    inputSchema: {
      type: 'object',
      properties: {
        sortBy: { type: 'string', enum: ['hasOrder', 'updatedAt'], default: 'hasOrder' },
      },
    },
  },
  {
    name: 'get_race_metrics',
    description: '读取赛马榜曝光/出单数据与连续零曝光负向避坑词根，并标注每条记录是否通过防误删硬锁。',
    inputSchema: {
      type: 'object',
      properties: {
        onlyZeroExposure: { type: 'boolean', description: '是否仅返回连续零曝光待下架项' },
      },
    },
  },
  {
    name: 'get_pending_tasks',
    description: '拉取前端派发的 4 类待执行或待续跑原子指令任务单（含逐条 checkpoints）。',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          enum: ['generate_image', 'publish_product', 'fetch_metrics', 'delist_product'],
          description: '按原子指令过滤（可选）',
        },
      },
    },
  },
  {
    name: 'save_generated_card',
    description: '生成图片并自检后调用：经本地底价、违禁词、7天查重与 sku_bind 硬锁校验后，自动落库为副卡并推入今日发车。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '关联任务单 ID（可选）' },
        profile: { type: 'object', description: '副卡覆盖字段（parentId、title、mainImages、detailImages、specs 等）' },
        queueItem: { type: 'object', description: '待发车条目（title、skuBind、price、image、tags 等）' },
      },
      required: ['profile', 'queueItem'],
    },
  },
  {
    name: 'update_viral_prompt',
    description: '完成爆款图拆解后回写可编辑拆解提示词。',
    inputSchema: {
      type: 'object',
      properties: {
        viralRefId: { type: 'string', description: '爆款参考 ID' },
        deconstructedPrompt: { type: 'string', description: '更新后的拆解提示词' },
      },
      required: ['viralRefId', 'deconstructedPrompt'],
    },
  },
  {
    name: 'update_publish_status',
    description: '逐条回写发车状态（含 waiting_auth 断点）与抖店真实商品 ID，已上架自动同步至赛马榜。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务单 ID（可选）' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              queueId: { type: 'string' },
              status: { type: 'string', enum: ['ready', 'queued', 'publishing', 'waiting_auth', 'published', 'failed'] },
              douyinProductId: { type: 'string' },
              xhsProductId: { type: 'string' },
              douyinNoteId: { type: 'string' },
              xhsNoteId: { type: 'string' },
              douyinVideoId: { type: 'string' },
              proofImage: { type: 'string' },
              error: { type: 'string' },
            },
            required: ['queueId', 'status'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'sync_race_metrics',
    description: '回写曝光/出单/下架状态；若 errors 非空则立即熔断拒绝覆盖；下架强制执行防误删硬锁。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务单 ID（可选）' },
        records: { type: 'array', items: { type: 'object' } },
        errors: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'update_site_selectors',
    description: '自愈完成后将修正后的页面选择器或配置热更新回写到所属平台 selectors.json，供后续 0-Token 固定脚本直接复用。',
    inputSchema: {
      type: 'object',
      properties: {
        site: { type: 'string', enum: [...new Set(['jimeng', 'douyin', 'douyinNote', 'douyinVideo', 'imageApi', ...allowedSelectorSites()])], description: '目标站点配置键（由已启用平台包派生）' },
        patch: { type: 'object', description: '待合并更新的选择器字段（如 promptInputs、submitTexts、copyButtonTexts 等）' },
      },
      required: ['site', 'patch'],
    },
  },
  {
    name: 'import_shop_products',
    description: '从抖店店铺后台「售卖中」增量同步完整商品卡到产品库：严格按商品ID/编码去重，仅导入产品库尚未收录的商品卡，支持逐条实时落库（finalize=false）与完结汇总（finalize=true）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '关联任务单 ID（可选）' },
        products: { type: 'array', items: { type: 'object' }, description: '店铺后台抓取到的完整商品列表（含 douyinProductId、title、shortTitle、category、brand、mainImages、detailImages、specs、attributes、sellingPoints、minPrice）' },
        errors: { type: 'array', items: { type: 'string' }, description: '异常列表（非空时熔断不写入）' },
        skippedExisting: { type: 'number', description: '脚本端已预先跳过的已有商品数量（可选）' },
        remainingNew: { type: 'number', description: '超出单次上限后店铺仍剩余未同步的新商品数量（可选）' },
        proofImage: { type: 'string', description: '抖店后台同步网页截图凭证文件名（可选）' },
        finalize: { type: 'boolean', description: '是否完结任务单（逐条实时落库传 false，最后一步汇总传 true，默认 true）' },
      },
    },
  },
  {
    name: 'save_generated_note',
    description: '生成带货图文后调用：经本地违禁词、图数与7天查重校验后，落库 GraphicNote 并推入今日发车队列。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '关联任务单 ID（可选）' },
        note: { type: 'object', description: '带货图文作品字段（baseProfileId、title、body、hashtags、images、paradigm、imageMode）' },
        queueItem: { type: 'object', description: '待发车条目覆盖字段（可选）' },
      },
      required: ['note'],
    },
  },
];

export function createService(store, options = {}) {
  const selectorsStore = options.selectorsStore || new SelectorsStore();
  function ensureGraphicNotes(state) {
    if (!Array.isArray(state.graphicNotes)) state.graphicNotes = [];
    return state.graphicNotes;
  }

  function findNote(state, id) {
    if (!id) return null;
    return ensureGraphicNotes(state).find((n) => n.id === id
      || (n.douyinNoteId && n.douyinNoteId === id)
      || (n.xhsNoteId && n.xhsNoteId === id)) || null;
  }

  function ensureShortVideos(state) {
    if (!Array.isArray(state.shortVideos)) state.shortVideos = [];
    return state.shortVideos;
  }

  function findVideo(state, id) {
    if (!id) return null;
    return ensureShortVideos(state).find((v) => v.id === id || (v.douyinVideoId && v.douyinVideoId === id)) || null;
  }

  function resolveItemContentType(item) {
    if (!item) return 'card';
    if (item.contentType === 'video' || item.videoId || item.douyinVideoId) return 'video';
    if (item.contentType === 'note' || item.noteId || item.douyinNoteId || item.xhsNoteId) return 'note';
    return normalizeContentType(item.contentType, 'card');
  }

  function assertPublishPlatformCapability(state, platformId, cType) {
    const pack = getPlatform(platformId);
    if (!pack) {
      throw new GuardError('PLATFORM_NOT_INSTALLED', `未安装平台包：${platformId}`);
    }
    if (!isPlatformEnabled(state, pack.id)) {
      throw new GuardError('PLATFORM_DISABLED', `${pack.label}平台包已停用，请先在 配置 → 规则 里启用`);
    }
    const cap = resolvePlatformCapability({ platform: pack.id, contentType: cType, action: 'publish' });
    if (!cap) {
      const label = cType === 'note' ? '图文' : (cType === 'video' ? '视频' : '商品卡');
      throw new GuardError('PLATFORM_CAPABILITY_UNAVAILABLE', `${pack.label}暂不支持发布${label}`);
    }
    return cap;
  }

  function assertMetricPlatformCapability(state, metric, cType, action, actionLabel) {
    const platform = raceMetricPlatform(metric, state);
    const pack = getPlatform(platform);
    const cap = resolvePlatformCapability({ platform, contentType: cType, action });
    if (!cap) {
      throw new GuardError(
        'PLATFORM_CAPABILITY_UNAVAILABLE',
        `${pack ? pack.label : platform}暂不支持${actionLabel}`,
        { platform, contentType: cType, action },
      );
    }
    if (pack && !isPlatformEnabled(state, platform)) {
      throw new GuardError('PLATFORM_DISABLED', `${pack.label}平台包已停用，请先在 配置 → 规则 里启用`);
    }
    return { platform, pack, cap };
  }

  function getMainCardCodes(state) {
    return new Set(
      (state.baseProfiles || [])
        .filter((p) => p.cardType === '主卡' && p.code)
        .map((p) => String(p.code).trim()),
    );
  }

  function findProfile(state, idOrCode) {
    if (!idOrCode) return null;
    return state.baseProfiles.find((p) => p.id === idOrCode || p.code === idOrCode) || null;
  }

  function resolveProfileThumb(profile, skuBind = '', imageSetId = '') {
    if (!profile) return '';
    if (imageSetId && Array.isArray(profile.imageSets) && profile.imageSets.length > 0) {
      const resolved = resolveImageSetMedia(profile.imageSets, imageSetId);
      if (resolved.mainImages && resolved.mainImages[0]) return resolved.mainImages[0];
    }
    const main0 = Array.isArray(profile.mainImages) && profile.mainImages[0] ? profile.mainImages[0] : '';
    if (skuBind && Array.isArray(profile.specs)) {
      const spec = profile.specs.find((s) => s.color === skuBind);
      if (spec && spec.previewImg && store.isUploadedImage(spec.previewImg)) {
        return spec.previewImg;
      }
      // If product's primary main image is still a seed image (not replaced by upload),
      // keep SKU-specific seed previewImg when it exists; once user replaces main image,
      // sync all non-custom-uploaded SKU rows to the product's primary main image.
      if (spec && spec.previewImg && !store.isUploadedImage(main0) && store.resolveMediaFile(spec.previewImg)) {
        return spec.previewImg;
      }
    }
    return main0;
  }

  function syncAllThumbnails(state) {
    let changed = false;
    for (const q of state.queue) {
      const qt = resolveItemContentType(q);
      if (qt === 'video') {
        const vid = findVideo(state, q.videoId);
        const p = findProfile(state, q.baseProfileId);
        const expected = (vid && vid.coverImage) || (p && p.mainImages && p.mainImages[0]) || '';
        if (expected && q.image !== expected) {
          q.image = expected;
          changed = true;
        }
        continue;
      }
      if (qt === 'note') {
        const note = findNote(state, q.noteId);
        const expected = note && Array.isArray(note.images) && note.images[0] ? note.images[0] : '';
        if (expected && q.image !== expected) {
          q.image = expected;
          changed = true;
        }
        continue;
      }
      const p = findProfile(state, q.baseProfileId);
      if (!p) continue;
      const expected = resolveProfileThumb(p, q.skuBind, q.imageSetId || '');
      if (expected && q.image !== expected) {
        q.image = expected;
        changed = true;
      }
    }
    for (const r of state.raceMetrics) {
      const rt = resolveItemContentType(r);
      if (rt === 'video') {
        const vid = findVideo(state, r.videoId);
        const p = findProfile(state, r.baseProfileId);
        const expected = (vid && vid.coverImage) || (p && p.mainImages && p.mainImages[0]) || '';
        if (expected && r.image !== expected) {
          r.image = expected;
          changed = true;
        }
        continue;
      }
      if (rt === 'note') {
        const note = findNote(state, r.noteId);
        const expected = note && Array.isArray(note.images) && note.images[0] ? note.images[0] : '';
        if (expected && r.image !== expected) {
          r.image = expected;
          changed = true;
        }
        continue;
      }
      const p = findProfile(state, r.baseProfileId);
      if (!p) continue;
      const expected = r.imageSetId
        ? resolveProfileThumb(p, '', r.imageSetId)
        : ((Array.isArray(p.imageSets) && p.imageSets[0]?.mainImages?.[0]) || (Array.isArray(p.mainImages) && p.mainImages[0]) || '');
      if (expected && r.image !== expected) {
        r.image = expected;
        changed = true;
      }
    }
    return changed;
  }

  function syncProfilePublishState(state) {
    let changed = false;
    for (const p of state.baseProfiles) {
      if (!p.publishStatus) {
        p.publishStatus = 'unpublished';
        changed = true;
      }
      if (p.douyinProductId === undefined) {
        p.douyinProductId = '';
        changed = true;
      }
      if (p.publishedAt === undefined) {
        p.publishedAt = '';
        changed = true;
      }
      if (!Array.isArray(p.sellingPoints)) {
        p.sellingPoints = extractSellingPointsFromAttributes(p.attributes);
        changed = true;
      }
      if (!Array.isArray(p.imageSets) || p.imageSets.length === 0) {
        const mainArr = Array.isArray(p.mainImages) ? p.mainImages : [];
        const detailArr = Array.isArray(p.detailImages) ? p.detailImages : [];
        const detailSameAsMain = detailArr.length === mainArr.length && detailArr.every((img, idx) => img === mainArr[idx]);
        p.imageSets = [normalizeImageSet({
          id: 'set_1',
          name: '套图1',
          mainImages: mainArr,
          mainVideo: String(p.mainVideo || '').trim(),
          mainVideoCover: String(p.mainVideoCover || '').trim(),
          detailImages: detailSameAsMain ? [] : detailArr,
          specImages: buildSpecImagesMap(p.specs),
          updatedAt: p.updatedAt || nowIso(),
        }, 0)];
        p.activeImageSetId = 'set_1';
        changed = true;
      } else if (!p.activeImageSetId || !p.imageSets.some((s) => s.id === p.activeImageSetId)) {
        p.activeImageSetId = p.imageSets[0].id;
        changed = true;
      }
    }
    // Backfill from published queue items without overwriting user-edited BaseProfile.code
    for (const q of state.queue) {
      if (q.publishStatus !== 'published') continue;
      if (resolveItemContentType(q) !== 'card') continue;
      const p = findProfile(state, q.baseProfileId);
      if (!p) continue;
      if (q.imageSetId && Array.isArray(p.imageSets)) {
        const set = p.imageSets.find((s) => s.id === q.imageSetId);
        if (set) {
          if (set.publishStatus !== 'published' && set.publishStatus !== 'delisted') {
            set.publishStatus = 'published';
            changed = true;
          }
          if (q.douyinProductId && !set.douyinProductId) {
            set.douyinProductId = q.douyinProductId;
            changed = true;
          }
        }
      }
      if (p.publishStatus !== 'published' && p.publishStatus !== 'delisted') {
        p.publishStatus = 'published';
        changed = true;
      }
      if (q.douyinProductId && !p.douyinProductId) {
        p.douyinProductId = q.douyinProductId;
        changed = true;
      }
      if (!p.publishedAt) {
        p.publishedAt = q.updatedAt || q.createdAt || nowIso();
        changed = true;
      }
    }
    // Backfill from raceMetrics (delisted status & published Douyin ID; scoped per imageSetId so derived set delist never marks parent SPU delisted)
    for (const r of state.raceMetrics) {
      if (resolveItemContentType(r) !== 'card') continue;
      const p = findProfile(state, r.baseProfileId);
      if (!p) continue;
      if (r.imageSetId && Array.isArray(p.imageSets)) {
        const set = p.imageSets.find((s) => s.id === r.imageSetId);
        if (set) {
          if (r.status === '已下架' && set.publishStatus !== 'delisted') {
            set.publishStatus = 'delisted';
            changed = true;
          } else if (r.status !== '已下架' && r.douyinProductId && set.publishStatus === 'unpublished') {
            set.publishStatus = 'published';
            changed = true;
          }
          if (r.douyinProductId && !set.douyinProductId) {
            set.douyinProductId = r.douyinProductId;
            changed = true;
          }
        }
        continue;
      }
      if (r.status === '已下架') {
        if (p.publishStatus !== 'delisted') {
          p.publishStatus = 'delisted';
          changed = true;
        }
      } else if (r.douyinProductId && p.publishStatus === 'unpublished') {
        p.publishStatus = 'published';
        changed = true;
      }
      if (r.douyinProductId && !p.douyinProductId) {
        p.douyinProductId = r.douyinProductId;
        changed = true;
      }
    }
    return changed;
  }

  function ensureComplianceRedlines(state) {
    if (!Array.isArray(state.complianceRedlines)) state.complianceRedlines = [];
    return state.complianceRedlines;
  }

  function ensurePromptFactors(state) {
    if (!Array.isArray(state.promptFactors)) state.promptFactors = [];
    return state.promptFactors;
  }

  function recordPromptFactorSignal(signal = {}) {
    return store.mutate((state) => {
      state.promptFactors = recordFactorSignal(ensurePromptFactors(state), signal);
      return state.promptFactors;
    });
  }

  function recordNoteImplicitFeedback(noteId = '', outcome = 'win', reason = '', weightOverride = 0) {
    const nid = String(noteId || '').trim();
    if (!nid) return [];
    return store.mutate((state) => {
      const note = (state.graphicNotes || []).find((n) => n && n.id === nid);
      if (!note) return ensurePromptFactors(state);
      let factors = ensurePromptFactors(state);
      const weight = Number(weightOverride) > 0
        ? Math.max(0.25, Math.min(2, Number(weightOverride)))
        : (outcome === 'win' ? 0.7 : 0.6);
      const applied = Array.isArray(note.appliedFactorIds) ? note.appliedFactorIds : [];
      for (const fid of applied) {
        factors = recordFactorSignal(factors, { id: fid, outcome, weight, reason });
      }
      if (note.factorMeta?.titleHook) {
        factors = recordFactorSignal(factors, {
          scope: 'copy',
          axis: 'title_hook',
          label: `标题钩子·${note.factorMeta.titleHook}`,
          directive: `标题切入优先采用「${note.factorMeta.titleHook}」`,
          outcome,
          weight,
          reason,
        });
      }
      if (note.factorMeta?.objection) {
        const shortObj = String(note.factorMeta.objection).slice(0, 14);
        factors = recordFactorSignal(factors, {
          scope: 'copy',
          axis: 'objection',
          label: `顾虑打消·${shortObj}`,
          directive: `正文自然打消顾虑：${String(note.factorMeta.objection).slice(0, 32)}`,
          outcome,
          weight,
          reason,
        });
      }
      if (note.factorMeta?.commentHook) {
        factors = recordFactorSignal(factors, {
          scope: 'copy',
          axis: 'comment_hook',
          label: `评论钩子·${note.factorMeta.commentHook}`,
          directive: `结尾互动优先用「${note.factorMeta.commentHook}」`,
          outcome,
          weight,
          reason,
        });
      }
      if (note.factorMeta?.topicPillar) {
        factors = recordFactorSignal(factors, {
          scope: 'copy',
          axis: 'topic_pillar',
          label: `选题支柱·${note.factorMeta.topicPillar}`,
          directive: `选题优先倾斜「${note.factorMeta.topicPillar}」方向`,
          outcome,
          weight,
          reason,
        });
      }
      if (Array.isArray(note.images) && note.images[0]) {
        const prof = (state.baseProfiles || []).find((p) => p && p.id === note.baseProfileId);
        const coverRole = String(note.factorMeta?.coverRole || prof?.imageMeta?.[note.images[0]]?.role || '').trim();
        if (coverRole === '上机背面' || coverRole === '裸壳图') {
          factors = recordFactorSignal(factors, {
            scope: 'assemble',
            axis: 'cover',
            label: `封面·${coverRole}`,
            directive: `优先选用「${coverRole}」作为首图封面`,
            outcome,
            weight,
            reason,
          });
        }
      }
      state.promptFactors = factors;
      return factors;
    });
  }

  function addPromptFactor({ scope = 'copy', axis = 'copy_style', label = '', directive = '', locked = 'pin' } = {}) {
    const cleanLabel = String(label || '').trim();
    if (!cleanLabel) throw new GuardError('INVALID_INPUT', '请输入因子名称');
    return store.mutate((state) => {
      let factors = recordFactorSignal(ensurePromptFactors(state), {
        scope,
        axis,
        label: cleanLabel,
        directive: String(directive || cleanLabel).trim(),
        outcome: locked === 'ban' ? 'loss' : 'win',
        weight: 1,
        reason: '人工登记',
      });
      const hit = factors.find((f) => f.label === cleanLabel.slice(0, 28) && f.scope === scope);
      if (hit && (locked === 'pin' || locked === 'ban')) {
        factors = toggleFactorLock(factors, hit.id, locked);
      }
      state.promptFactors = factors;
      return factors;
    });
  }

  function lockPromptFactor(factorId = '', mode = 'none') {
    return store.mutate((state) => {
      state.promptFactors = toggleFactorLock(ensurePromptFactors(state), factorId, mode);
      return state.promptFactors;
    });
  }

  function deletePromptFactor(factorId = '') {
    return store.mutate((state) => {
      state.promptFactors = removePromptFactor(ensurePromptFactors(state), factorId);
      return state.promptFactors;
    });
  }

  // 发布前本地轻量预检：首图/视频素材存在 + 商品承接有效（未下架、底价配置正常）
  function checkPublishPreflight({ q, cType, profile, note, video }) {
    if (q.publishStatus === 'pending_claim' || q.publishStatus === 'published') return { ok: true, reason: '' };
    if (!profile && cType !== 'note') return { ok: false, reason: '关联商品档案不存在，停止发布' };
    if (profile && profile.publishStatus === 'delisted') return { ok: false, reason: '关联商品已下架，停止导流发布' };
    if (profile && (!Number.isFinite(Number(profile.minPrice)) || Number(profile.minPrice) <= 0)) {
      return { ok: false, reason: '商品底价配置异常（minPrice 必须大于 0），停止发布' };
    }
    if (cType === 'note') {
      const imgs = (Array.isArray(note?.images) && note.images.length > 0 ? note.images : [q.image]).filter(Boolean);
      if (imgs.length === 0) return { ok: false, reason: '缺少首图，无法进入发布队列' };
      if (!store.resolveMediaFile(imgs[0])) return { ok: false, reason: `首图文件不存在：${imgs[0]}` };
      if (note?.hasLivePhoto && (!Array.isArray(note.liveMedia) || note.liveMedia.length === 0)) {
        return { ok: false, reason: '已标记实况图文但缺少实况媒体素材' };
      }
    } else if (cType === 'video') {
      if (!video || !video.videoFile) return { ok: false, reason: '视频作品缺少视频文件' };
      if (!store.resolveVideoFile(video.videoFile)) return { ok: false, reason: `视频文件不存在：${video.videoFile}` };
    } else if (cType === 'card') {
      const firstImg = q.image || (Array.isArray(profile?.mainImages) ? profile.mainImages[0] : '');
      if (!firstImg) return { ok: false, reason: '商品卡缺少首图/主图' };
      if (!store.resolveMediaFile(firstImg)) return { ok: false, reason: `首图文件不存在：${firstImg}` };
    }
    return { ok: true, reason: '' };
  }

  function refreshQueueQc(state) {
    const redlines = ensureComplianceRedlines(state);
    for (const q of state.queue) {
      const p = findProfile(state, q.baseProfileId);
      const cType = resolveItemContentType(q);
      q.contentType = cType;
      const note = cType === 'note' ? findNote(state, q.noteId || q.douyinNoteId || q.xhsNoteId) : null;
      const video = cType === 'video' ? findVideo(state, q.videoId || q.douyinVideoId) : null;
      const qPlatform = queueItemPlatform(q, state);
      const isXhsNote = cType === 'note' && qPlatform === 'xhs';
      if (q.publishStatus === 'pending_claim') {
        q.updatedAt = nowIso();
        continue;
      }
      const preflight = checkPublishPreflight({ q, cType, profile: p, note, video });
      if (!preflight.ok) {
        q.qcPassed = false;
        q.qcError = preflight.reason;
        continue;
      }
      const qc = getAdapter(cType).validateQueueItem({
        queueItem: q,
        profile: p,
        note,
        video,
        requirePublishedProduct: !isXhsNote,
        requireMinImages: !isXhsNote,
        requireVideoFile: true,
        resolveVideoFile: (f) => store.resolveVideoFile(f),
        extraRedlines: redlines,
      });
      if (qc.ok && q.publishStatus !== 'published') {
        const dup = checkSevenDayDuplicate({
          title: q.title,
          contentType: cType,
          queue: state.queue,
          raceMetrics: state.raceMetrics,
          excludeId: q.id,
          publishedOnly: true,
        });
        if (!dup.ok) {
          q.qcPassed = false;
          q.qcError = `与 7 天内已上架同载体作品「${dup.duplicateTitle}」标题重复，微调标题后可发布`;
          continue;
        }
      }
      q.qcPassed = qc.ok;
      q.qcError = qc.reason || '';
    }
  }

  // ── 1. resolve_bot_context ─────────────────────────────────────────────────
  function resolveBotContext({ query = '', activeView = 'launch', activeEntityId = '' } = {}) {
    const state = scopeStateByPlatforms(store.read());
    const q = String(query || '').trim();
    const chips = [];
    let selectedProfile = null;
    let selectedViral = null;

    if (activeView === 'product_detail' && activeEntityId) {
      selectedProfile = findProfile(state, activeEntityId);
      if (selectedProfile) {
        chips.push({
          key: 'active_profile',
          type: 'profile',
          id: selectedProfile.id,
          label: `商品: ${selectedProfile.shortTitle || selectedProfile.title} (${selectedProfile.code})`,
        });
      }
    } else if (activeView === 'viral_detail' && activeEntityId) {
      selectedViral = state.viralRefs.find((v) => v.id === activeEntityId) || null;
      if (selectedViral) {
        chips.push({
          key: 'active_viral',
          type: 'viral',
          id: selectedViral.id,
          label: `参考: ${selectedViral.title}`,
        });
      }
    }

    if (!selectedProfile) {
      selectedProfile = state.baseProfiles.find((p) => (
        (q && p.code && q.includes(p.code))
        || (q.includes('磁吸') && JSON.stringify(p.specs).includes('磁吸'))
        || (q.includes('磨砂') && (p.title + p.shortTitle).includes('磨砂'))
        || (q.includes('防摔') && (p.title + p.shortTitle).includes('防摔'))
      )) || state.baseProfiles.find((p) => p.cardType === '主卡') || state.baseProfiles[0] || null;

      if (selectedProfile) {
        chips.push({
          key: 'mem_profile',
          type: 'profile',
          id: selectedProfile.id,
          label: `商品: ${selectedProfile.shortTitle || selectedProfile.title} (${selectedProfile.code})`,
        });
      }
    }

    if (!selectedViral && (/爆款|复刻|出单|优胜|风格|裂变|生成/.test(q) || q === '')) {
      selectedViral = state.viralRefs.find((v) => v.hasOrder) || state.viralRefs[0] || null;
      if (selectedViral) {
        chips.push({
          key: 'mem_viral',
          type: 'viral',
          id: selectedViral.id,
          label: `参考: ${selectedViral.title}${selectedViral.hasOrder ? ' (已出单)' : ''}`,
        });
      }
    }

    const negWords = state.negativeKeywords || [];
    const zeroItems = state.raceMetrics.filter(
      (r) => r.status !== '已下架' && resolveMetricReach(r).reach === 0 && r.daysZeroExposure >= (state.quota.cleanDays || 7),
    );
    if (negWords.length > 0 || zeroItems.length > 0) {
      if (/避开|零曝光|避坑|裂变|生成|复刻|下架|清理/.test(q) || q === '') {
        chips.push({
          key: 'mem_negative',
          type: 'negative',
          label: `禁止: ${negWords.length || zeroItems.length} 组零曝光词`,
        });
      }
    }

    if (/发车|上架|发布|队列/.test(q)) {
      const readyCount = state.queue.filter((item) => item.publishStatus !== 'published' && item.publishStatus !== 'pending_claim').length;
      chips.push({
        key: 'mem_queue',
        type: 'queue',
        label: `今日发车: ${readyCount} 条待发布`,
      });
    }

    // Minimal context slice (AGENTS.md §2.4)
    return {
      chips,
      slice: {
        profile: selectedProfile
          ? {
            id: selectedProfile.id,
            cardType: selectedProfile.cardType,
            code: selectedProfile.code,
            shortTitle: selectedProfile.shortTitle,
            minPrice: selectedProfile.minPrice,
            mainImage: selectedProfile.mainImages[0] || '',
          }
          : null,
        viralRef: selectedViral
          ? {
            id: selectedViral.id,
            title: selectedViral.title,
            imageUrl: selectedViral.imageUrl,
            deconstructedPrompt: selectedViral.deconstructedPrompt,
          }
          : null,
        negativeKeywords: negWords.slice(0, 10),
        queueCount: state.queue.filter((item) => item.publishStatus !== 'published' && item.publishStatus !== 'pending_claim').length,
      },
    };
  }

  // ── 2. get_product_archive ─────────────────────────────────────────────────
  function getProductArchive({ cardType, id } = {}) {
    const state = scopeStateByPlatforms(store.read());
    let items = state.baseProfiles;
    if (cardType) items = items.filter((p) => p.cardType === cardType);
    if (id) items = items.filter((p) => p.id === id || p.code === id);
    return { items };
  }

  // ── 3. list_viral_refs ─────────────────────────────────────────────────────
  function listViralRefs({ sortBy = 'hasOrder' } = {}) {
    return buildViralRefs(scopeStateByPlatforms(store.read()), { sortBy });
  }

  function buildViralRefs(state, { sortBy = 'hasOrder' } = {}) {
    const items = [...state.viralRefs];
    if (sortBy === 'hasOrder') {
      items.sort((a, b) => Number(b.hasOrder) - Number(a.hasOrder) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    } else {
      items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    }
    return { items };
  }

  // ── 4. get_race_metrics ────────────────────────────────────────────────────
  function getRaceMetrics({ onlyZeroExposure = false } = {}) {
    return buildRaceInfo(scopeStateByPlatforms(store.read()), { onlyZeroExposure });
  }

  // 赛马读模型：接受已按平台裁剪的 state 视图，保证 getFullState 的隐藏口径与列表一致。
  function buildRaceInfo(state, { onlyZeroExposure = false } = {}) {
    const cleanDays = Number(state.quota.cleanDays || 7);
    const mainCardCodes = getMainCardCodes(state);
    const gpmBaseline = computeAccountGpmBaseline(state.raceMetrics);
    const activeProfileIds = new Set((state.baseProfiles || []).filter((p) => (
      p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true
    )).map((p) => p.id));

    // 只有归属当前启用平台有效商品的记录才能进入赢家/追变体/换组合/清理动作；
    // 未关联账号存量笔记、已删除/下架商品孤儿记录先剔除，避免污染 RSI 信号。
    const attributableRace = [];
    for (const m of (state.raceMetrics || [])) {
      if (!m) continue;
      const cType = resolveItemContentType(m);
      const note = cType === 'note' ? findNote(state, m.noteId || m.douyinNoteId || m.xhsNoteId) : null;
      const video = cType === 'video' ? findVideo(state, m.videoId || m.douyinVideoId) : null;
      const profileId = String(m.baseProfileId || (note && note.baseProfileId) || (video && video.baseProfileId) || '').trim();
      if (!profileId || !activeProfileIds.has(profileId)) continue;
      const noteId = String(m.noteId || (note && note.id) || '').trim();
      const normalized = { ...m, baseProfileId: profileId, noteId };
      attributableRace.push(normalized);
    }
    const registry = buildWinnerRegistry({
      raceMetrics: attributableRace,
      baseProfiles: state.baseProfiles,
      queue: state.queue,
      baseline: gpmBaseline,
      todayStr: todayDateString(),
    });
    const nowMs = Date.now();
    const enriched = state.raceMetrics.map((m) => {
      const cType = resolveItemContentType(m);
      const note = cType === 'note' ? findNote(state, m.noteId || m.douyinNoteId || m.xhsNoteId) : null;
      const video = cType === 'video' ? findVideo(state, m.videoId || m.douyinVideoId) : null;
      const rawProfile = findProfile(state, m.baseProfileId);
      const resolvedProfileId = String(m.baseProfileId || (note && note.baseProfileId) || (video && video.baseProfileId) || (rawProfile && rawProfile.id) || '').trim();
      const profile = findProfile(state, resolvedProfileId) || rawProfile;
      const hasActiveProfile = Boolean(resolvedProfileId && activeProfileIds.has(resolvedProfileId));
      const attributionStatus = hasActiveProfile
        ? 'linked'
        : ((resolvedProfileId || rawProfile || note || video) ? 'orphan' : 'unlinked');
      const resolvedNoteId = String(m.noteId || (note && note.id) || '').trim();
      const metricPlatform = raceMetricPlatform(m, state);
      const cleanupSupported = Boolean(resolvePlatformCapability({ platform: metricPlatform, contentType: cType, action: 'cleanup' }));
      const adapter = getAdapter(cType);
      const verdict = adapter.evaluateCleanup({ profile: profile || null, note, video, metric: m, cleanDays, skipCleanDays: false, mainCardCodes });
      const singleVerdict = adapter.evaluateCleanup({ profile: profile || null, note, video, metric: m, cleanDays, skipCleanDays: true, mainCardCodes });
      const matchedSet = cType === 'card' && m.imageSetId && profile && Array.isArray(profile.imageSets)
        ? profile.imageSets.find((s) => s.id === m.imageSetId)
        : null;
      const matchedScene = m.sceneId && profile && Array.isArray(profile.sceneImages)
        ? profile.sceneImages.find((sc) => sc.id === m.sceneId)
        : null;
      const matchedVariant = matchedScene && m.variantId && Array.isArray(matchedScene.variants)
        ? matchedScene.variants.find((v) => v.id === m.variantId)
        : null;
      const comboMetric = { ...m, baseProfileId: resolvedProfileId || m.baseProfileId || '', noteId: resolvedNoteId };
      const combo = resolveRaceComboMeta(comboMetric, profile || null);
      const daysOnlineDerived = deriveDaysOnline(m, note || (cType === 'note' ? null : null), nowMs);
      let gpmVerdict = evaluateGpmVerdict({ ...comboMetric, daysOnline: daysOnlineDerived }, gpmBaseline);
      if (attributionStatus === 'unlinked') {
        gpmVerdict = {
          ...gpmVerdict,
          verdict: 'observing',
          label: '待关联',
          tone: '',
          trafficSignal: '',
          trafficLabel: '',
          trafficHint: '',
          originalAction: gpmVerdict.action,
          action: 'link',
          actionLabel: '待关联',
          reason: '账号存量笔记尚未关联本地图文/商品，先认领关联后再追变体',
        };
      } else if (attributionStatus === 'orphan') {
        gpmVerdict = {
          ...gpmVerdict,
          verdict: 'observing',
          label: '待绑定',
          tone: '',
          trafficSignal: '',
          trafficLabel: '',
          trafficHint: '',
          originalAction: gpmVerdict.action,
          action: 'rebind',
          actionLabel: '待绑定',
          reason: '关联商品档案已删除或已下架，无法继续追变体/换组合',
        };
      }
      const winnerEntry = registry.comboIndex.get(combo.comboKey) || null;
      const vAxis = normalizeVariantAxis(m.variantAxis);
      const cleanTitle = sanitizeRaceTitle(m.title, {
        contentType: cType,
        preferredTitle: (note && note.title) || (video && video.title) || '',
      });
      const linkReady = attributionStatus === 'linked';
      const dataReady = gpmVerdict.dataAvailable !== false;
      const cleanupBlockedReason = m.status === '已下架'
        ? '已下架'
        : (!cleanupSupported
          ? '当前平台暂不支持自动清理'
          : (!linkReady
            ? '未关联当前有效商品/本地图文，无法确认归属'
            : (!dataReady ? '指标尚未同步，无法确认零曝光' : '')));
      return {
        ...m,
        title: cleanTitle || m.title,
        contentType: cType,
        platform: metricPlatform,
        baseProfileId: resolvedProfileId || m.baseProfileId || '',
        noteId: resolvedNoteId,
        attributionStatus,
        clicks: Math.max(0, Number(m.clicks || 0)),
        daysOnline: daysOnlineDerived,
        gmv: gpmVerdict.gmv,
        gpm: gpmVerdict.gpm,
        gpmVerdict,
        topic: combo.topic,
        sellingPoint: combo.sellingPoint,
        comboKey: combo.comboKey,
        expressionSummary: combo.expressionSummary,
        variantAxis: vAxis,
        variantAxisLabel: variantAxisLabel(vAxis),
        winnerArchived: Boolean(winnerEntry && winnerEntry.archived),
        winnerArchiveReason: winnerEntry ? winnerEntry.archiveReason : '',
        winnerVariantTotal: winnerEntry ? winnerEntry.variantTotal : 0,
        winnerVariantAlive: winnerEntry ? winnerEntry.variantAlive : 0,
        winnerNextAxis: winnerEntry ? winnerEntry.nextSuggestedAxis : 'hook',
        imageSetName: matchedSet ? matchedSet.name : '',
        sceneName: matchedScene ? matchedScene.scene : combo.sceneName,
        variantName: matchedVariant ? matchedVariant.name : '',
        cardType: cType === 'video'
          ? '视频'
          : cType === 'note'
            ? '图文'
            : (m.imageSetId ? (matchedSet ? matchedSet.name : '套图') : (profile ? profile.cardType : '未知')),
        canDelist: m.status !== '已下架' && cleanupSupported && linkReady && dataReady && verdict.allowed,
        delistBlockReason: cleanupBlockedReason || verdict.reason,
        canSingleDelist: m.status !== '已下架' && cleanupSupported && linkReady && dataReady && singleVerdict.allowed,
        singleDelistBlockReason: cleanupBlockedReason || singleVerdict.reason,
      };
    });

    const items = onlyZeroExposure
      ? enriched.filter((m) => (
        m.status !== '已下架' && m.attributionStatus === 'linked' && m.gpmVerdict?.dataAvailable !== false
        && resolveMetricReach(m).reach === 0 && m.daysZeroExposure >= cleanDays
      ))
      : enriched;

    const activeEnriched = enriched.filter((m) => m.status !== '已下架');
    const linkedActive = activeEnriched.filter((m) => m.attributionStatus === 'linked');
    const activeWinnerComboKeys = new Set(registry.winners.filter((w) => !w.archived).map((w) => w.comboKey));
    const chaseCombos = new Set();
    const switchCombos = new Set();
    let chaseNextAxis = '';
    for (const m of linkedActive) {
      const v = m.gpmVerdict || {};
      if (v.dataAvailable === false || m.winnerArchived) continue;
      const comboKey = String(m.comboKey || m.id || '').trim();
      if (!comboKey) continue;
      if (v.action === 'chase_variant') {
        if (!chaseCombos.has(comboKey)) {
          chaseCombos.add(comboKey);
          if (!chaseNextAxis) chaseNextAxis = normalizeVariantAxis(m.winnerNextAxis) || 'hook';
        }
      }
      if (v.action === 'switch_combo' && !activeWinnerComboKeys.has(comboKey)) switchCombos.add(comboKey);
    }
    const actionSummary = {
      chaseCount: chaseCombos.size,
      switchCount: switchCombos.size,
      cleanCount: linkedActive.filter((m) => m.canDelist).length,
      unlinkedCount: activeEnriched.filter((m) => m.attributionStatus === 'unlinked').length,
      orphanCount: activeEnriched.filter((m) => m.attributionStatus === 'orphan').length,
      syncPendingCount: linkedActive.filter((m) => m.gpmVerdict?.verdict === 'sync_pending').length,
      chaseNextAxis: chaseNextAxis || '',
      chaseAxisLabel: chaseNextAxis ? variantAxisLabel(chaseNextAxis) : '',
    };

    return {
      items,
      negativeKeywords: state.negativeKeywords || [],
      complianceRedlines: ensureComplianceRedlines(state),
      cleanDays,
      gpmBaseline,
      winnerRegistry: registry.winners,
      dailyMix: registry.dailyMix,
      profileSceneStats: registry.profileSceneStats,
      actionSummary,
    };
  }

  // ── 5. get_pending_tasks ───────────────────────────────────────────────────
  function getPendingTasks({ command } = {}) {
    const state = store.read();
    const scoped = scopeStateByPlatforms(state);
    const tasks = visibleTasksForState(state, scoped).filter((t) => {
      const active = t.status === 'pending' || t.status === 'running' || t.status === 'waiting_auth';
      if (!active) return false;
      if (command && t.command !== command) return false;
      return true;
    });
    return { tasks };
  }

  // 读模型任务隔离：停用平台的专属任务、或指向隐藏平台商品的任务从列表/动态流隐藏
  function visibleTasksForState(state, scoped) {
    const enabledIds = new Set(listEnabledPlatforms(state).map((p) => p.id));
    const rawProfileById = new Map((state.baseProfiles || []).filter((p) => p && p.id).map((p) => [p.id, p]));
    const scopedProfileIds = new Set((scoped.baseProfiles || []).filter((p) => p && p.id).map((p) => p.id));
    return (state.tasks || []).filter((t) => {
      if (!t) return false;
      const tPlat = taskPlatform(t);
      if (tPlat && !enabledIds.has(tPlat)) return false;
      const pid = String(t?.contextRefs?.profileId || '').trim();
      if (pid && rawProfileById.has(pid) && !scopedProfileIds.has(pid)) return false;
      return true;
    });
  }

  // ── 6. save_generated_card (写入目标商品的新套图并推入今日发车，不克隆副卡) ────
  function saveGeneratedCard({ taskId = '', profile = {}, queueItem = {} } = {}) {
    return store.mutate((state) => {
      const parentId = profile.parentId || queueItem.baseProfileId;
      const parent = findProfile(state, parentId)
        || state.baseProfiles.find((p) => p.cardType === '主卡')
        || state.baseProfiles[0];
      if (!parent) {
        throw new GuardError('MISSING_REQUIRED_FIELD', '未找到可用于保存套图的商品档案');
      }

      const nextTitle = String(queueItem.title || profile.title || parent.title || '').trim();
      const nextImage = String(queueItem.image || (Array.isArray(profile.mainImages) ? profile.mainImages[0] : '') || '').trim();
      const nextSkuBind = String(queueItem.skuBind || (parent.specs[0] && parent.specs[0].color) || '').trim();
      const matchedParentSpec = parent.specs.find((sp) => sp.color === nextSkuBind) || parent.specs[0];
      const nextPrice = Number(queueItem.price ?? (matchedParentSpec ? matchedParentSpec.price : parent.minPrice));

      // Local deterministic hard locks (0 Token)
      assertNoVideoFiles([nextImage, ...(profile.mainImages || []), ...(profile.detailImages || [])], '生成商品卡素材');
      assertNoBannedWords(nextTitle, '商品标题');
      const minPrice = Number(profile.minPrice ?? parent.minPrice);
      assertFloorPrice({ price: nextPrice, specs: profile.specs, minPrice, profileName: nextTitle });

      const inheritedSpecs = Array.isArray(profile.specs) && profile.specs.length > 0
        ? profile.specs
        : parent.specs;
      assertFloorPrice({ specs: inheritedSpecs, minPrice, profileName: nextTitle });

      // Ensure parent has 套图1 anchored to its original base mainImages
      if (!Array.isArray(parent.imageSets) || parent.imageSets.length === 0) {
        parent.imageSets = [normalizeImageSet({
          id: 'set_1',
          name: '套图1',
          title: parent.title,
          mainImages: Array.isArray(parent.mainImages) ? parent.mainImages : [],
          mainVideo: parent.mainVideo || '',
          mainVideoCover: parent.mainVideoCover || '',
          detailImages: [],
          specImages: buildSpecImagesMap(parent.specs),
          updatedAt: parent.updatedAt || nowIso(),
        }, 0)];
      }
      const baseMainImages = (parent.imageSets[0] && Array.isArray(parent.imageSets[0].mainImages) && parent.imageSets[0].mainImages.length > 0)
        ? parent.imageSets[0].mainImages
        : (Array.isArray(parent.mainImages) ? parent.mainImages : []);

      const heroImage = (Array.isArray(profile.mainImages) && profile.mainImages[0]) || nextImage;
      const baseRemainingMain = baseMainImages.slice(1).filter((x) => x && x !== heroImage);
      const mainImages = Array.isArray(profile.mainImages) && (profile.mainImages.length >= 2 || (profile.exactMainImages && profile.mainImages.length >= 1))
        ? profile.mainImages
        : [heroImage, ...baseRemainingMain].filter(Boolean);

      // Detail images default to [] so they automatically live-mirror this set's mainImages!
      // Only store explicit custom detailImages if caller supplied a distinct list.
      const suppliedDetail = Array.isArray(profile.detailImages) ? profile.detailImages.filter(Boolean) : [];
      const customDetailDiffers = suppliedDetail.length > 0
        && (suppliedDetail.length !== mainImages.length || suppliedDetail.some((img, i) => img !== mainImages[i]));
      const setDetailImages = customDetailDiffers ? suppliedDetail : [];

      const parentSellingPoints = Array.isArray(parent.sellingPoints)
        ? parent.sellingPoints
        : extractSellingPointsFromAttributes(parent.attributes);
      const nextSellingPoints = profile.sellingPoints !== undefined
        ? normalizeSellingPoints(profile.sellingPoints, [])
        : [...parentSellingPoints];

      const resolvedTags = queueItem.tags !== undefined && String(queueItem.tags).trim() !== ''
        ? String(queueItem.tags).trim()
        : nextSellingPoints.join(', ');

      const nextSetIndex = parent.imageSets.length;
      const setSpecImages = {};
      if (nextSkuBind && (nextImage || mainImages[0])) {
        setSpecImages[nextSkuBind] = nextImage || mainImages[0];
      }
      const resolvedSceneId = String(profile.sceneId || queueItem.sceneId || '').trim();
      const matchedCardScene = resolvedSceneId && Array.isArray(parent.sceneImages)
        ? parent.sceneImages.find((sc) => sc.id === resolvedSceneId)
        : null;
      const resolvedTopic = String(profile.topic || queueItem.topic || matchedCardScene?.topic || matchedCardScene?.scene || '').trim().slice(0, 48);
      const resolvedSp = String(profile.sellingPoint || queueItem.sellingPoint || matchedCardScene?.sellingPoint || (nextSellingPoints && nextSellingPoints[0]) || '').trim().slice(0, 32);
      const resolvedComboKey = String(profile.comboKey || queueItem.comboKey || '').trim()
        || buildComboKey({
          baseProfileId: parent.id,
          topic: resolvedTopic,
          sellingPoint: resolvedSp,
          sceneId: resolvedSceneId || resolvedTopic || matchedCardScene?.scene || profile.backgroundScene || '',
          sceneName: matchedCardScene?.scene || profile.backgroundScene || '',
        });
      const resolvedParentWinner = String(profile.parentWinnerRaceId || queueItem.parentWinnerRaceId || '').trim();
      const resolvedVariantAxis = normalizeVariantAxis(profile.variantAxis || queueItem.variantAxis || '');
      const resolvedExprSummary = String(profile.expressionSummary || queueItem.expressionSummary || nextTitle).trim().slice(0, 60);

      const newSet = normalizeImageSet({
        id: profile.imageSetId || makeId('set'),
        name: profile.imageSetName || `套图${nextSetIndex + 1}`,
        title: nextTitle,
        tags: resolvedTags,
        styleTheme: profile.styleTheme !== undefined ? String(profile.styleTheme || '').trim() : (parent.styleTheme || ''),
        backgroundScene: profile.backgroundScene !== undefined ? String(profile.backgroundScene || '').trim() : (parent.backgroundScene || ''),
        sceneId: resolvedSceneId,
        variantId: String(profile.variantId || queueItem.variantId || '').trim(),
        topic: resolvedTopic,
        sellingPoint: resolvedSp,
        comboKey: resolvedComboKey,
        parentWinnerRaceId: resolvedParentWinner,
        variantAxis: resolvedVariantAxis,
        expressionSummary: resolvedExprSummary,
        mainImages,
        mainVideo: profile.mainVideo !== undefined ? String(profile.mainVideo || '').trim() : '',
        mainVideoCover: profile.mainVideoCover !== undefined ? String(profile.mainVideoCover || '').trim() : '',
        detailImages: setDetailImages,
        specImages: setSpecImages,
        publishStatus: 'unpublished',
        douyinProductId: '',
        updatedAt: nowIso(),
      }, nextSetIndex);

      parent.imageSets.push(newSet);
      parent.activeImageSetId = newSet.id;
      const resolvedMedia = resolveImageSetMedia(parent.imageSets, newSet.id);
      parent.mainImages = resolvedMedia.mainImages;
      parent.detailImages = resolvedMedia.detailImages;
      if (profile.styleTheme !== undefined) parent.styleTheme = String(profile.styleTheme || '').trim();
      if (profile.backgroundScene !== undefined) parent.backgroundScene = String(profile.backgroundScene || '').trim();
      parent.updatedAt = nowIso();

      const newQueueItem = normalizeQueueItem({
        ...queueItem,
        id: queueItem.id || makeId('q'),
        baseProfileId: parent.id,
        imageSetId: newSet.id,
        sceneId: resolvedSceneId,
        sceneLibraryId: String(queueItem.sceneLibraryId || profile.sceneLibraryId || '').trim(),
        coverRole: String(queueItem.coverRole || profile.coverRole || '').trim().slice(0, 16),
        angleTag: String(queueItem.angleTag || profile.angleTag || '').trim().slice(0, 16),
        variantId: String(queueItem.variantId || profile.variantId || '').trim(),
        topic: resolvedTopic,
        sellingPoint: resolvedSp,
        comboKey: resolvedComboKey,
        parentWinnerRaceId: resolvedParentWinner,
        variantAxis: resolvedVariantAxis,
        expressionSummary: resolvedExprSummary,
        skuBind: nextSkuBind,
        title: nextTitle,
        price: nextPrice,
        image: nextImage || mainImages[0] || '',
        tags: resolvedTags,
        qcPassed: true,
        qcError: '',
        publishStatus: 'ready',
        checked: true,
      });

      assertQueueItemConsistency(newQueueItem, parent, '全款式通用', ensureComplianceRedlines(state));

      state.queue.unshift(newQueueItem);
      refreshQueueQc(state);
      newQueueItem.checked = Boolean(newQueueItem.qcPassed);

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.resultIds = [...new Set([...(task.resultIds || []), parent.id, newQueueItem.id, newSet.id])];
          task.resultLines = [
            ...(task.resultLines || []),
            {
              label: `${newSet.name} · ${newQueueItem.title}`,
              status: newQueueItem.qcPassed
                ? `已保存为「${newSet.name}」并加入今日发车`
                : `已保存为「${newSet.name}」草稿（${newQueueItem.qcError}）`,
              ok: true,
              profileId: parent.id,
              imageSetId: newSet.id,
              queueId: newQueueItem.id,
            },
          ];
          task.updatedAt = nowIso();
        }
      }

      return {
        ok: true,
        profileId: parent.id,
        imageSetId: newSet.id,
        queueId: newQueueItem.id,
        profile: parent,
        imageSet: newSet,
        queueItem: newQueueItem,
      };
    });
  }

  // ── 6b. save_generated_note (带货图文落库并推入今日发车) ───────────────────
  function saveGeneratedNote({ taskId = '', note = {}, queueItem = {}, assetOnly = false } = {}) {
    return store.mutate((state) => {
      ensureGraphicNotes(state);
      const isAssetOnly = Boolean(assetOnly || note.assetOnly);
      const targetProfileId = note.baseProfileId || queueItem.baseProfileId;
      const profile = findProfile(state, targetProfileId) || state.baseProfiles.find((p) => p.cardType === '主卡') || state.baseProfiles[0];
      if (!profile) {
        throw new GuardError('MOUNT_PRODUCT_MISSING', '未找到可挂载的商品档案');
      }

      const noteSceneId = String(queueItem.sceneId || note.sceneId || '').trim();
      const matchedNoteScene = noteSceneId && Array.isArray(profile.sceneImages)
        ? profile.sceneImages.find((sc) => sc.id === noteSceneId)
        : null;
      const noteTopic = String(note.topic || queueItem.topic || matchedNoteScene?.topic || matchedNoteScene?.scene || note.usageScene || '').trim().slice(0, 48);
      const noteSp = String(note.sellingPoint || queueItem.sellingPoint || matchedNoteScene?.sellingPoint || (profile.sellingPoints && profile.sellingPoints[0]) || '').trim().slice(0, 32);
      const noteComboKey = String(note.comboKey || queueItem.comboKey || '').trim()
        || buildComboKey({
          baseProfileId: profile.id,
          topic: noteTopic,
          sellingPoint: noteSp,
          sceneId: noteSceneId || noteTopic || matchedNoteScene?.scene || note.usageScene || '',
          sceneName: matchedNoteScene?.scene || note.usageScene || '',
        });
      const noteParentWinner = String(note.parentWinnerRaceId || queueItem.parentWinnerRaceId || '').trim();
      const noteVariantAxis = normalizeVariantAxis(note.variantAxis || queueItem.variantAxis || '');
      const noteExprSummary = String(note.expressionSummary || queueItem.expressionSummary || note.title || '').trim().slice(0, 60);

      const mountProductId = String(note.douyinProductId || profile.douyinProductId || (profile.publishStatus === 'published' ? profile.code : '') || '').trim();
      const newNote = normalizeGraphicNote({
        ...note,
        id: note.id || makeId('note'),
        baseProfileId: profile.id,
        douyinProductId: mountProductId,
        topic: noteTopic,
        sellingPoint: noteSp,
        comboKey: noteComboKey,
        parentWinnerRaceId: noteParentWinner,
        variantAxis: noteVariantAxis,
        expressionSummary: noteExprSummary,
        assetOnly: isAssetOnly,
        publishStatus: 'unpublished',
      });

      const noteAdapter = getAdapter('note');
      // 生成/落库阶段仅拦截 0 图/超 9 图、视频混入与违禁/红线词，不拦截重复标题与部分成功张数（<3 张时作为草稿保留，发布前严格拦截）
      noteAdapter.assertQueueItem({ queueItem, profile, note: newNote, requirePublishedProduct: false, requireMinImages: false, extraRedlines: ensureComplianceRedlines(state) });

      // 自动驾驶造 Live 素材（assetOnly=true）：只落库素材池（usedCount=0），不把 1 张半成品推入待发布队列，交由后续 Copy-First 自动组装成 3~4 图完整实况图文
      if (isAssetOnly) {
        state.graphicNotes.unshift(newNote);
        if (taskId) {
          const task = state.tasks.find((t) => t.taskId === taskId);
          if (task) {
            task.status = 'done';
            task.stepIndex = 3;
            task.resultIds = [...new Set([...(task.resultIds || []), newNote.id])];
            task.resultLines = [
              ...(task.resultLines || []),
              {
                label: newNote.title,
                status: `已生成 ${newNote.images.length} 条本品实况素材入库（待自动组装实况图文）`,
                ok: true,
                contentType: 'note',
                noteId: newNote.id,
              },
            ];
            task.updatedAt = nowIso();
          }
        }
        return { ok: true, noteId: newNote.id, queueId: '', assetOnly: true, note: newNote, queueItem: null };
      }

      const firstSpec = (profile.specs || [])[0] || {};
      const tagText = queueItem.tags !== undefined && String(queueItem.tags).trim() !== ''
        ? String(queueItem.tags).trim()
        : newNote.hashtags.map((h) => `#${h}`).join(' ');

      const newQueueItem = normalizeQueueItem({
        ...queueItem,
        id: queueItem.id || makeId('q_note'),
        contentType: 'note',
        platform: queueItem.platform || newNote.platform || '',
        noteType: newNote.noteType,
        baseProfileId: profile.id,
        sceneId: noteSceneId,
        sceneLibraryId: String(queueItem.sceneLibraryId || newNote.sceneLibraryId || '').trim(),
        coverRole: String(queueItem.coverRole || newNote.coverRole || '').trim().slice(0, 16),
        angleTag: String(queueItem.angleTag || newNote.angleTag || '').trim().slice(0, 16),
        variantId: String(queueItem.variantId || newNote.variantId || '').trim(),
        topic: noteTopic,
        sellingPoint: noteSp,
        comboKey: noteComboKey,
        parentWinnerRaceId: noteParentWinner,
        variantAxis: noteVariantAxis,
        expressionSummary: noteExprSummary,
        noteId: newNote.id,
        skuBind: `${newNote.noteType === 'organic' ? '非挂车' : newNote.paradigm} · ${newNote.images.length}图`,
        title: newNote.title,
        price: Number(queueItem.price ?? firstSpec.price ?? profile.minPrice ?? 0),
        image: newNote.images[0] || '',
        tags: tagText,
        douyinProductId: mountProductId,
        qcPassed: true,
        qcError: '',
        publishStatus: 'ready',
        checked: true,
      });

      state.graphicNotes.unshift(newNote);
      state.queue.unshift(newQueueItem);
      refreshQueueQc(state);
      newQueueItem.checked = Boolean(newQueueItem.qcPassed);

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.resultIds = [...new Set([...(task.resultIds || []), newNote.id, newQueueItem.id])];
          task.resultLines = [
            ...(task.resultLines || []),
            {
              label: newNote.title,
              status: newQueueItem.qcPassed
                ? `已生成 ${newNote.images.length} 图带货图文并加入今日发车`
                : `已存为图文草稿（${newQueueItem.qcError}）`,
              ok: true,
              contentType: 'note',
              noteId: newNote.id,
              profileId: profile.id,
              queueId: newQueueItem.id,
            },
          ];
          task.updatedAt = nowIso();
        }
      }

      return {
        ok: true,
        noteId: newNote.id,
        queueId: newQueueItem.id,
        note: newNote,
        queueItem: newQueueItem,
      };
    });
  }

  // ── 6c. save_generated_video (带货视频落库并推入今日发车) ──────────────────
  function saveGeneratedVideo({ taskId = '', video = {}, queueItem = {} } = {}) {
    return store.mutate((state) => {
      ensureShortVideos(state);
      const targetProfileId = video.baseProfileId || queueItem.baseProfileId;
      const profile = findProfile(state, targetProfileId) || state.baseProfiles.find((p) => p.cardType === '主卡') || state.baseProfiles[0];
      if (!profile) {
        throw new GuardError('MOUNT_PRODUCT_MISSING', '未找到可挂载的商品档案');
      }

      const vidSceneId = String(queueItem.sceneId || video.sceneId || '').trim();
      const matchedVidScene = vidSceneId && Array.isArray(profile.sceneImages)
        ? profile.sceneImages.find((sc) => sc.id === vidSceneId)
        : null;
      const vidTopic = String(video.topic || queueItem.topic || matchedVidScene?.topic || matchedVidScene?.scene || video.usageScene || '').trim().slice(0, 48);
      const vidSp = String(video.sellingPoint || queueItem.sellingPoint || matchedVidScene?.sellingPoint || (profile.sellingPoints && profile.sellingPoints[0]) || '').trim().slice(0, 32);
      const vidComboKey = String(video.comboKey || queueItem.comboKey || '').trim()
        || buildComboKey({
          baseProfileId: profile.id,
          topic: vidTopic,
          sellingPoint: vidSp,
          sceneId: vidSceneId || vidTopic || matchedVidScene?.scene || video.usageScene || '',
          sceneName: matchedVidScene?.scene || video.usageScene || '',
        });
      const vidParentWinner = String(video.parentWinnerRaceId || queueItem.parentWinnerRaceId || '').trim();
      const vidVariantAxis = normalizeVariantAxis(video.variantAxis || queueItem.variantAxis || '');
      const vidExprSummary = String(video.expressionSummary || queueItem.expressionSummary || video.coverCopy || video.title || '').trim().slice(0, 60);

      const mountProductId = String(video.douyinProductId || profile.douyinProductId || (profile.publishStatus === 'published' ? profile.code : '') || '').trim();
      const coverImage = String(video.coverImage || profile.mainVideoCover || (profile.mainImages && profile.mainImages[0]) || '001.jpg').trim();
      const newVideo = normalizeShortVideo({
        ...video,
        id: video.id || makeId('vid'),
        baseProfileId: profile.id,
        douyinProductId: mountProductId,
        coverImage,
        topic: vidTopic,
        sellingPoint: vidSp,
        comboKey: vidComboKey,
        parentWinnerRaceId: vidParentWinner,
        variantAxis: vidVariantAxis,
        expressionSummary: vidExprSummary,
        publishStatus: 'unpublished',
      });

      const videoAdapter = getAdapter('video');
      // 生成/落库阶段仅拦截格式与违禁/红线词，不因标题重复拦截生成（7天查重仅在发布前对同载体已上架作品生效）
      videoAdapter.assertQueueItem({
        queueItem,
        profile,
        video: newVideo,
        requirePublishedProduct: false,
        requireVideoFile: false,
        resolveVideoFile: (f) => store.resolveVideoFile(f),
        extraRedlines: ensureComplianceRedlines(state),
      });

      const firstSpec = (profile.specs || [])[0] || {};
      const tagText = queueItem.tags !== undefined && String(queueItem.tags).trim() !== ''
        ? String(queueItem.tags).trim()
        : newVideo.hashtags.map((h) => `#${h}`).join(' ');

      const newQueueItem = normalizeQueueItem({
        ...queueItem,
        id: queueItem.id || makeId('q_vid'),
        contentType: 'video',
        baseProfileId: profile.id,
        sceneId: vidSceneId,
        sceneLibraryId: String(queueItem.sceneLibraryId || newVideo.sceneLibraryId || '').trim(),
        coverRole: String(queueItem.coverRole || newVideo.coverRole || '').trim().slice(0, 16),
        angleTag: String(queueItem.angleTag || newVideo.angleTag || '').trim().slice(0, 16),
        variantId: String(queueItem.variantId || newVideo.variantId || '').trim(),
        topic: vidTopic,
        sellingPoint: vidSp,
        comboKey: vidComboKey,
        parentWinnerRaceId: vidParentWinner,
        variantAxis: vidVariantAxis,
        expressionSummary: vidExprSummary,
        videoId: newVideo.id,
        skuBind: `${newVideo.paradigm} · ${newVideo.durationSec}s`,
        title: newVideo.title,
        price: Number(queueItem.price ?? firstSpec.price ?? profile.minPrice ?? 0),
        image: newVideo.coverImage || '001.jpg',
        tags: tagText,
        douyinProductId: mountProductId,
        qcPassed: true,
        qcError: '',
        publishStatus: 'ready',
        checked: true,
      });

      state.shortVideos.unshift(newVideo);
      state.queue.unshift(newQueueItem);
      refreshQueueQc(state);
      newQueueItem.checked = Boolean(newQueueItem.qcPassed);

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.resultIds = [...new Set([...(task.resultIds || []), newVideo.id, newQueueItem.id])];
          task.resultLines = [
            ...(task.resultLines || []),
            {
              label: newVideo.title,
              status: newQueueItem.qcPassed
                ? `已生成 ${newVideo.durationSec}s 竖屏带货视频并加入今日发车`
                : `已存为视频草稿（${newQueueItem.qcError}）`,
              ok: true,
              contentType: 'video',
              videoId: newVideo.id,
              profileId: profile.id,
              queueId: newQueueItem.id,
            },
          ];
          task.updatedAt = nowIso();
        }
      }

      return {
        ok: true,
        videoId: newVideo.id,
        queueId: newQueueItem.id,
        video: newVideo,
        queueItem: newQueueItem,
      };
    });
  }

  // ── 7. update_viral_prompt ─────────────────────────────────────────────────
  function updateViralPrompt({ viralRefId, deconstructedPrompt } = {}) {
    if (!viralRefId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 viralRefId');
    return store.mutate((state) => {
      const ref = state.viralRefs.find((v) => v.id === viralRefId);
      if (!ref) throw new GuardError('NOT_FOUND', `未找到爆款参考：${viralRefId}`);
      ref.deconstructedPrompt = String(deconstructedPrompt || '').trim();
      ref.updatedAt = nowIso();
      return { ok: true, viralRef: ref };
    });
  }

  // ── 8. update_publish_status ───────────────────────────────────────────────
  function updatePublishStatus({ taskId = '', items = [], authUrl = '', authImage = '', qrDetected = false } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new GuardError('MISSING_REQUIRED_FIELD', 'items 不能为空');
    }
    return store.mutate((state) => {
      ensureQuotaDate(state.quota);
      const updated = [];
      let hasWaitingAuth = false;
      let hasFailed = false;
      let hasPublishing = false;

      for (const entry of items) {
        const qItem = state.queue.find((q) => q.id === entry.queueId);
        if (!qItem) {
          throw new GuardError('NOT_FOUND', `未找到队列条目：${entry.queueId}`);
        }
        if (!PUBLISH_STATUSES.has(entry.status)) {
          throw new GuardError('INVALID_STATUS', `无效发车状态：${entry.status}`);
        }

        const profile = findProfile(state, qItem.baseProfileId);
        const cType = resolveItemContentType(qItem);
        const note = cType === 'note' ? findNote(state, qItem.noteId) : null;
        const video = cType === 'video' ? findVideo(state, qItem.videoId) : null;
        const linkedPubTask = taskId ? state.tasks.find((t) => t.taskId === taskId) : null;
        const rawXhsNoteId = String(entry.xhsNoteId || '').trim();
        const rawXhsProductId = String(entry.xhsProductId || '').trim();
        const isXhsTask = String(linkedPubTask?.contextRefs?.publishPlatform || '').toLowerCase() === 'xhs'
          || Boolean(rawXhsNoteId || rawXhsProductId);

        if (entry.status === 'published' || entry.status === 'publishing') {
          if (cType === 'video') {
            getAdapter('video').assertQueueItem({
              queueItem: qItem,
              profile,
              video,
              requirePublishedProduct: true,
              requireVideoFile: true,
              resolveVideoFile: (f) => store.resolveVideoFile(f),
            });
          } else if (cType === 'note') {
            getAdapter('note').assertQueueItem({
              queueItem: qItem,
              profile,
              note,
              requirePublishedProduct: !isXhsTask,
              requireMinImages: !isXhsTask,
            });
          } else if (isXhsTask) {
            // Do not require a Douyin listing or treat its old ID as an already-published XHS card.
            for (const spec of profile?.specs || []) {
              if (spec.price != null) assertFloorPrice({ price: spec.price, minPrice: profile.minPrice, profileName: qItem.title });
              if (spec.stock != null && (!Number.isInteger(Number(spec.stock)) || Number(spec.stock) < 1)) {
                throw new GuardError('INVALID_STOCK', '小红书 SKU 库存须为正整数，拒绝发布');
              }
            }
            assertQueueItemConsistency(qItem, profile);
          } else {
            if (profile) {
              assertFloorPrice({ price: qItem.price, minPrice: profile.minPrice, profileName: qItem.title });
            }
            assertQueueItemConsistency(qItem, profile);
          }
        }

        if (entry.status === 'published') {
          const extId = cType === 'video'
            ? String(entry.douyinVideoId || qItem.douyinVideoId || '').trim()
            : (cType === 'note'
              ? String(rawXhsNoteId || entry.douyinNoteId || qItem.xhsNoteId || qItem.douyinNoteId || '').trim()
              : String(isXhsTask ? (rawXhsProductId || qItem.xhsProductId || entry.douyinProductId || '') : (entry.douyinProductId || qItem.douyinProductId || rawXhsProductId || '')).trim());
          if (!isRealExternalId(extId)) {
            throw new GuardError(
              'PUBLISH_UNVERIFIED',
              cType === 'video'
                ? '视频发布成功必须提供真实 douyinVideoId，严禁空 ID 或占位 ID 标记已发布'
                : (cType === 'note'
                  ? '图文发布成功必须提供真实作品 ID（xhsNoteId/douyinNoteId），严禁空 ID 或占位 ID 标记已发布'
                  : '商品上架成功必须提供真实商品 ID（xhsProductId/douyinProductId），严禁空 ID 或占位 ID 标记已发布'),
              { queueId: qItem.id, contentType: cType },
            );
          }
        }

        const prevStatus = qItem.publishStatus;
        qItem.publishStatus = entry.status;
        qItem.publishError = String(entry.error || '').trim();
        if (entry.douyinProductId) {
          qItem.douyinProductId = String(entry.douyinProductId).trim();
        }
        if (rawXhsProductId) {
          qItem.xhsProductId = rawXhsProductId;
          qItem.platform = 'xhs';
        }
        if (rawXhsNoteId) {
          qItem.xhsNoteId = rawXhsNoteId;
          qItem.douyinNoteId = String(entry.douyinNoteId || rawXhsNoteId).trim();
          qItem.platform = 'xhs';
        } else if (entry.douyinNoteId) {
          qItem.douyinNoteId = String(entry.douyinNoteId).trim();
        }
        if (entry.douyinVideoId) {
          qItem.douyinVideoId = String(entry.douyinVideoId).trim();
        }
        if (entry.proofImage) {
          const rawProof = String(entry.proofImage).trim();
          qItem.proofImage = /^https?:\/\//i.test(rawProof) ? rawProof : path.basename(rawProof);
        }
        qItem.updatedAt = nowIso();

        if (entry.status === 'waiting_auth') hasWaitingAuth = true;
        if (entry.status === 'failed') hasFailed = true;
        if (entry.status === 'publishing' || entry.status === 'queued') hasPublishing = true;

        if (entry.status === 'published' && prevStatus !== 'published') {
          assertDailyQuota({ command: 'publish_product', count: 1, quota: state.quota });
          state.quota.publishedToday += 1;

          if (cType === 'video') {
            if (video) {
              video.publishStatus = 'published';
              video.publishedAt = video.publishedAt || nowIso();
              if (qItem.douyinVideoId) video.douyinVideoId = qItem.douyinVideoId;
              video.updatedAt = nowIso();
            }
            const existingVideoRace = state.raceMetrics.find(
              (r) => r.itemId === qItem.id
                || (video && r.videoId === video.id)
                || (qItem.douyinVideoId && r.douyinVideoId === qItem.douyinVideoId),
            );
            if (!existingVideoRace) {
              state.raceMetrics.unshift(normalizeRaceMetric({
                id: makeId('race_vid'),
                contentType: 'video',
                itemId: qItem.id,
                baseProfileId: qItem.baseProfileId,
                sceneId: qItem.sceneId || (video ? video.sceneId : '') || '',
                sceneLibraryId: qItem.sceneLibraryId || (video ? video.sceneLibraryId : '') || '',
                coverRole: qItem.coverRole || (video ? video.coverRole : '') || '',
                angleTag: qItem.angleTag || (video ? video.angleTag : '') || '',
                variantId: qItem.variantId || (video ? video.variantId : '') || '',
                topic: qItem.topic || (video ? video.topic : '') || '',
                sellingPoint: qItem.sellingPoint || (video ? video.sellingPoint : '') || '',
                comboKey: qItem.comboKey || (video ? video.comboKey : '') || '',
                parentWinnerRaceId: qItem.parentWinnerRaceId || (video ? video.parentWinnerRaceId : '') || '',
                variantAxis: qItem.variantAxis || (video ? video.variantAxis : '') || '',
                expressionSummary: qItem.expressionSummary || (video ? video.expressionSummary : '') || qItem.title,
                videoId: qItem.videoId || (video ? video.id : ''),
                douyinProductId: qItem.douyinProductId || (video ? video.douyinProductId : '') || (profile ? profile.douyinProductId : ''),
                douyinVideoId: qItem.douyinVideoId || (video ? video.douyinVideoId : ''),
                title: qItem.title,
                image: qItem.image,
                price: qItem.price,
                tags: qItem.tags,
                proofImage: qItem.proofImage || '',
                exposure: 0,
                clicks: 0,
                orders: 0,
                daysZeroExposure: 0,
                daysOnline: 0,
                status: '观察中',
              }, null, state.quota.cleanDays));
            } else if (qItem.proofImage) {
              existingVideoRace.proofImage = qItem.proofImage;
            }
          } else if (cType === 'note') {
            const noteExtId = String(qItem.xhsNoteId || qItem.douyinNoteId || '').trim();
            const noteIsXhs = isXhsTask || Boolean(qItem.xhsNoteId);
            if (note) {
              note.publishStatus = 'published';
              note.publishedAt = note.publishedAt || nowIso();
              if (noteExtId) {
                note.douyinNoteId = noteExtId;
                if (noteIsXhs) {
                  note.platform = 'xhs';
                  note.xhsNoteId = noteExtId;
                }
              }
              note.updatedAt = nowIso();
            }
            const existingNoteRace = state.raceMetrics.find(
              (r) => r.itemId === qItem.id
                || (note && r.noteId === note.id)
                || (noteExtId && (r.douyinNoteId === noteExtId || r.xhsNoteId === noteExtId)),
            );
            if (!existingNoteRace) {
              state.raceMetrics.unshift(normalizeRaceMetric({
                id: makeId('race_note'),
                contentType: 'note',
                platform: noteIsXhs ? 'xhs' : '',
                xhsNoteId: noteIsXhs ? noteExtId : '',
                itemId: qItem.id,
                baseProfileId: qItem.baseProfileId,
                sceneId: qItem.sceneId || (note ? note.sceneId : '') || '',
                sceneLibraryId: qItem.sceneLibraryId || (note ? note.sceneLibraryId : '') || '',
                coverRole: qItem.coverRole || (note ? note.coverRole : '') || '',
                angleTag: qItem.angleTag || (note ? note.angleTag : '') || '',
                variantId: qItem.variantId || (note ? note.variantId : '') || '',
                topic: qItem.topic || (note ? note.topic : '') || '',
                sellingPoint: qItem.sellingPoint || (note ? note.sellingPoint : '') || '',
                comboKey: qItem.comboKey || (note ? note.comboKey : '') || '',
                parentWinnerRaceId: qItem.parentWinnerRaceId || (note ? note.parentWinnerRaceId : '') || '',
                variantAxis: qItem.variantAxis || (note ? note.variantAxis : '') || '',
                expressionSummary: qItem.expressionSummary || (note ? note.expressionSummary : '') || qItem.title,
                noteId: qItem.noteId || (note ? note.id : ''),
                douyinProductId: qItem.douyinProductId || (note ? note.douyinProductId : '') || (profile ? profile.douyinProductId : ''),
                douyinNoteId: qItem.douyinNoteId || (note ? note.douyinNoteId : ''),
                title: qItem.title,
                image: qItem.image,
                price: qItem.price,
                tags: qItem.tags,
                proofImage: qItem.proofImage || '',
                exposure: 0,
                clicks: 0,
                orders: 0,
                daysZeroExposure: 0,
                daysOnline: 0,
                status: '观察中',
              }, null, state.quota.cleanDays));
            } else if (qItem.proofImage) {
              existingNoteRace.proofImage = qItem.proofImage;
            }
          } else {
            // Write back publish status & Douyin product ID to corresponding imageSet + BaseProfile.
            // CRITICAL: Never overwrite the anchor product's `code` (used to copy/publish future sets)!
            if (profile) {
              if (qItem.imageSetId && Array.isArray(profile.imageSets)) {
                const targetSet = profile.imageSets.find((s) => s.id === qItem.imageSetId);
                if (targetSet) {
                  targetSet.publishStatus = 'published';
                  if (qItem.douyinProductId) targetSet.douyinProductId = qItem.douyinProductId;
                  targetSet.updatedAt = nowIso();
                }
              }
              if (profile.publishStatus !== 'published') {
                profile.publishStatus = 'published';
              }
              profile.publishedAt = profile.publishedAt || nowIso();
              if (qItem.xhsProductId) {
                profile.xhsProductId = qItem.xhsProductId;
                profile.platform = 'xhs';
              }
              const listedId = isXhsTask ? qItem.xhsProductId : qItem.douyinProductId;
              if (listedId && (!qItem.imageSetId || !profile.douyinProductId)) {
                profile.douyinProductId = listedId;
              }
              if (listedId && profile.cardType === '副卡') {
                profile.code = listedId;
              }
              profile.updatedAt = nowIso();
              // 商品卡上架拿到真实平台 ID 后，自动将该商品下尚未发布的「非挂车」实况图文/视频笔记升级为「挂车 cart」，
              // 确保手机扫码发直接带出一键挂车搜品词，打通上架即挂车闭环。
              if (listedId) {
                for (const note of (state.graphicNotes || [])) {
                  if (!note || note.baseProfileId !== profile.id) continue;
                  if (note.publishStatus === 'published' || note.publishStatus === 'pending_claim') continue;
                  if (note.noteType !== 'cart') {
                    note.noteType = 'cart';
                    if (!isXhsTask && profile.douyinProductId) note.douyinProductId = profile.douyinProductId;
                    note.updatedAt = nowIso();
                  }
                }
              }
            }

            // Upsert into raceMetrics
            const isXhsCard = isXhsTask;
            const existingRace = state.raceMetrics.find(
              (r) => r.itemId === qItem.id || (!isXhsCard && qItem.douyinProductId && r.douyinProductId === qItem.douyinProductId),
            );
            if (!existingRace) {
              state.raceMetrics.unshift(normalizeRaceMetric({
                id: makeId('race'),
                contentType: 'card',
                platform: isXhsCard ? 'xhs' : '',
                itemId: qItem.id,
                baseProfileId: qItem.baseProfileId,
                imageSetId: qItem.imageSetId || '',
                sceneId: qItem.sceneId || '',
                sceneLibraryId: qItem.sceneLibraryId || '',
                coverRole: qItem.coverRole || '',
                angleTag: qItem.angleTag || '',
                variantId: qItem.variantId || '',
                topic: qItem.topic || '',
                sellingPoint: qItem.sellingPoint || '',
                comboKey: qItem.comboKey || '',
                parentWinnerRaceId: qItem.parentWinnerRaceId || '',
                variantAxis: qItem.variantAxis || '',
                expressionSummary: qItem.expressionSummary || qItem.title,
                douyinProductId: isXhsCard ? (qItem.xhsProductId || qItem.douyinProductId || (profile ? profile.code : '')) : (qItem.douyinProductId || (profile ? profile.code : '')),
                title: qItem.title,
                image: qItem.image,
                price: qItem.price,
                tags: qItem.tags,
                proofImage: qItem.proofImage || '',
                exposure: 0,
                orders: 0,
                daysZeroExposure: 0,
                daysOnline: 0,
                status: '观察中',
              }, null, state.quota.cleanDays));
            } else if (qItem.proofImage) {
              existingRace.proofImage = qItem.proofImage;
            }
          }
        }

        updated.push({
          queueId: qItem.id,
          status: qItem.publishStatus,
          douyinProductId: qItem.douyinProductId,
          error: qItem.publishError,
        });
      }

      let taskStatus = 'done';
      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.checkpoints = task.checkpoints || {};
          for (const u of updated) {
            task.checkpoints[u.queueId] = u.status;
          }
          const targetIds = task.contextRefs.queueIds || updated.map((u) => u.queueId);
          const allDone = targetIds.every((qid) => {
            const st = task.checkpoints[qid];
            return st === 'published' || st === 'failed';
          });
          if (hasWaitingAuth) {
            task.status = 'waiting_auth';
            task.stepIndex = 2;
            task.error = updated.find((u) => u.status === 'waiting_auth')?.error || '需要登录或验证，请扫码或打开登录链接后点击继续执行';
            if (authUrl || authImage) {
              task.authPrompt = {
                reason: task.error,
                authUrl: String(authUrl || ''),
                authImage: String(authImage || ''),
                qrDetected: Boolean(qrDetected || authImage),
                capturedAt: nowIso(),
              };
            }
          } else if (hasPublishing || !allDone) {
            task.status = 'running';
            task.stepIndex = 2;
            task.error = '';
          } else {
            task.status = hasFailed && updated.every((u) => u.status === 'failed') ? 'failed' : 'done';
            task.stepIndex = 3;
            task.error = '';
          }
          task.resultLines = targetIds.map((qid) => {
            const qi = state.queue.find((q) => q.id === qid);
            const st = qi ? qi.publishStatus : (task.checkpoints[qid] || 'ready');
            const label = qi ? qi.title : qid;
            const statusText = st === 'published'
              ? `已发布${qi && qi.douyinProductId ? ` (${qi.douyinProductId})` : ''}`
              : st === 'waiting_auth'
                ? '等待验证'
                : st === 'failed'
                  ? `失败: ${qi?.publishError || '未知原因'}`
                  : st === 'publishing'
                    ? '发布中'
                    : '排队中';
            return {
              label,
              status: statusText,
              ok: st === 'published',
              queueId: qid,
              publishStatus: st,
              proofImage: (qi && qi.proofImage) || '',
            };
          });
          task.updatedAt = nowIso();
          taskStatus = task.status;
        }
      }

      refreshQueueQc(state);
      return { ok: true, updated, taskStatus };
    });
  }

  // ── 9. sync_race_metrics ───────────────────────────────────────────────────
  function syncRaceMetrics({ taskId = '', records = [], errors = [], manualSingle = false } = {}) {
    if (Array.isArray(errors) && errors.length > 0) {
      // Circuit breaker: refuse to overwrite metrics when fetch encountered login redirect / page error
      if (taskId) {
        store.mutate((state) => {
          const task = state.tasks.find((t) => t.taskId === taskId);
          if (task) {
            const isAuth = errors.some((e) => /waiting_auth|登录|验证|captcha/i.test(String(e)));
            task.status = isAuth ? 'waiting_auth' : 'failed';
            task.error = errors.join('；');
            task.resultLines = errors.map((e) => ({ label: String(e), status: '已熔断，未覆盖历史数据', ok: false }));
            task.updatedAt = nowIso();
          }
        });
      }
      throw new GuardError(
        'SYNC_ABORTED_ON_ERRORS',
        `取数异常已熔断（拒绝覆盖历史赛马数据）：${errors.join('；')}`,
        { errors },
      );
    }

    return store.mutate((state) => {
      ensureQuotaDate(state.quota);
      const cleanDays = Number(state.quota.cleanDays || 7);
      const updated = [];
      const delisted = [];

      // Pre-validate all delist requests atomically before mutating state
      const linkedTask = taskId ? state.tasks.find((t) => t.taskId === taskId) : null;
      const skipCleanDays = Boolean(manualSingle || linkedTask?.contextRefs?.manualSingle);
      const mainCardCodes = getMainCardCodes(state);
      const normTitle = (s) => String(s || '').replace(/[\s…\.]+$/g, '').trim();
      const titleMatchesSynthetic = (r, rec, cType) => {
        if (resolveItemContentType(r) !== cType || resolveItemContentType(rec) !== cType) return false;
        const curExtId = cType === 'note' ? String(r.douyinNoteId || r.xhsNoteId || '') : String(r.douyinVideoId || '');
        const isSynthetic = !curExtId || /^(?:dy_(?:note|vid)_|xhs_ark_|xhs_prod_)/i.test(curExtId);
        if (!isSynthetic) return false;
        const rt = normTitle(r.title);
        const ct = normTitle(rec.title);
        if (rt.length < 6 || ct.length < 6) return false;
        const pLen = Math.min(10, rt.length, ct.length);
        return rt.includes(ct) || ct.includes(rt) || (pLen >= 8 && rt.slice(0, pLen) === ct.slice(0, pLen));
      };
      const matchRaceRecord = (r, rec) => (
        (rec.id && r.id === rec.id)
        || (rec.itemId && r.itemId === rec.itemId)
        || (rec.videoId && r.videoId === rec.videoId)
        || (rec.douyinVideoId && r.douyinVideoId === rec.douyinVideoId)
        || (rec.noteId && r.noteId === rec.noteId)
        || (rec.xhsNoteId && (r.xhsNoteId === rec.xhsNoteId || r.douyinNoteId === rec.xhsNoteId))
        || (rec.douyinNoteId && (r.douyinNoteId === rec.douyinNoteId || r.xhsNoteId === rec.douyinNoteId))
        || titleMatchesSynthetic(r, rec, 'note')
        || titleMatchesSynthetic(r, rec, 'video')
        || (resolveItemContentType(rec) === 'card' && resolveItemContentType(r) === 'card' && rec.douyinProductId && r.douyinProductId === rec.douyinProductId)
        || (resolveItemContentType(rec) === 'card' && resolveItemContentType(r) === 'card' && rec.baseProfileId && r.baseProfileId === rec.baseProfileId && (
          rec.imageSetId ? r.imageSetId === rec.imageSetId : (!rec.douyinProductId && !r.imageSetId)
        ))
      );

      let delistCount = 0;
      for (const rec of records) {
        const existing = state.raceMetrics.find((r) => matchRaceRecord(r, rec));
        if (rec.status === '已下架') {
          const cType = resolveItemContentType(rec.contentType ? rec : (existing || rec));
          const metricSnapshot = existing
            ? {
              ...existing,
              contentType: cType,
              exposure: rec.exposure ?? existing.exposure,
              browse: rec.browse ?? existing.browse ?? 0,
              orders: rec.orders ?? existing.orders,
              daysZeroExposure: rec.daysZeroExposure ?? existing.daysZeroExposure,
            }
            : normalizeRaceMetric({ ...rec, contentType: cType }, null, cleanDays);
          const profile = findProfile(state, rec.baseProfileId || existing?.baseProfileId);
          const note = cType === 'note' ? findNote(state, rec.noteId || existing?.noteId || rec.xhsNoteId || rec.douyinNoteId || existing?.xhsNoteId || existing?.douyinNoteId) : null;
          const video = cType === 'video' ? findVideo(state, rec.videoId || existing?.videoId) : null;
          getAdapter(cType).assertCleanup({ profile, note, video, metric: metricSnapshot, cleanDays, skipCleanDays, mainCardCodes });
          if (!existing || existing.status !== '已下架') delistCount += 1;
        }
      }
      if (delistCount > 0) {
        assertDailyQuota({ command: 'delist_product', count: delistCount, quota: state.quota });
      }

      for (const rec of records) {
        const idx = state.raceMetrics.findIndex((r) => matchRaceRecord(r, rec));
        const existing = idx >= 0 ? state.raceMetrics[idx] : null;
        const wasDelisted = existing?.status === '已下架';

        const nextExposure = rec.exposure !== undefined ? Math.max(0, Number(rec.exposure)) : (existing ? existing.exposure : 0);
        const nextBrowse = rec.browse !== undefined ? Math.max(0, Number(rec.browse)) : (existing ? Math.max(0, Number(existing.browse || 0)) : 0);
        const nextCtrRaw = rec.ctr !== undefined ? Number(rec.ctr) : (rec.coverClickRate !== undefined ? Number(rec.coverClickRate) : (existing ? Number(existing.ctr || 0) : 0));
        const nextCtr = Number.isFinite(nextCtrRaw) && nextCtrRaw > 0
          ? Math.min(100, Math.round((nextCtrRaw <= 1 ? nextCtrRaw * 100 : nextCtrRaw) * 100) / 100)
          : (nextExposure > 0 && nextBrowse > 0 ? Math.min(100, Math.round((nextBrowse / nextExposure) * 10000) / 100) : 0);
        const nextClicks = rec.clicks !== undefined ? Math.max(0, Number(rec.clicks)) : (existing ? Number(existing.clicks || 0) : 0);
        const nextOrders = rec.orders !== undefined ? Math.max(0, Number(rec.orders)) : (existing ? existing.orders : 0);
        const nextGmv = rec.gmv !== undefined ? Math.max(0, Number(rec.gmv)) : (existing ? Number(existing.gmv || 0) : 0);
        const nextDaysZero = rec.daysZeroExposure !== undefined
          ? Math.max(0, Number(rec.daysZeroExposure))
          : ((nextExposure === 0 && nextBrowse === 0) ? (existing ? existing.daysZeroExposure : 0) : 0);
        const nextStatus = rec.status === '已下架'
          ? '已下架'
          : computeRaceStatus({
            exposure: nextExposure,
            browse: nextBrowse,
            orders: nextOrders,
            daysZeroExposure: nextDaysZero,
            cleanDays,
            currentStatus: existing?.status,
          });

        const cType = resolveItemContentType(rec.contentType ? rec : (existing || rec));
        const linkedNote = cType === 'note'
          ? findNote(state, existing?.noteId || rec.noteId || existing?.douyinNoteId || rec.douyinNoteId || existing?.xhsNoteId || rec.xhsNoteId)
          : null;
        const linkedVideo = cType === 'video'
          ? findVideo(state, existing?.videoId || rec.videoId || existing?.douyinVideoId || rec.douyinVideoId)
          : null;
        const preservedTitle = sanitizeRaceTitle(
          existing?.title || rec.title || '',
          {
            contentType: cType,
            preferredTitle: linkedNote?.title || linkedVideo?.title || (existing?.title ? sanitizeRaceTitle(existing.title, { contentType: cType }) : ''),
          },
        );
        const recIsXhsNote = cType === 'note' && (
          String(rec.platform || '').toLowerCase() === 'xhs' || Boolean(rec.xhsNoteId)
        );
        const merged = normalizeRaceMetric({
          ...rec,
          // 小红书笔记只写 xhsNoteId，不再把真实笔记 ID 伪装成 douyinNoteId，避免平台归属混淆
          ...(recIsXhsNote ? { douyinNoteId: '', platform: 'xhs' } : {}),
          title: preservedTitle || rec.title,
          exposure: nextExposure,
          browse: nextBrowse,
          ctr: nextCtr,
          clicks: nextClicks,
          orders: nextOrders,
          gmv: nextGmv,
          daysZeroExposure: nextDaysZero,
          status: nextStatus,
          metricsSyncedAt: nowIso(),
        }, existing, cleanDays);

        if (nextStatus === '已下架') {
          if (rec.delistProofImage || rec.proofImage) {
            const rawDelProof = String(rec.delistProofImage || rec.proofImage).trim();
            merged.delistProofImage = /^https?:\/\//i.test(rawDelProof) ? rawDelProof : path.basename(rawDelProof);
          }
          const extracted = extractNegativeKeywords(merged.title, merged.tags);
          merged.negativeKeywords = [...new Set([...(merged.negativeKeywords || []), ...extracted])];
          state.negativeKeywords = [...new Set([...(state.negativeKeywords || []), ...extracted])];
          if (merged.contentType === 'video') {
            const delistedVid = findVideo(state, merged.videoId || merged.douyinVideoId);
            if (delistedVid) {
              delistedVid.publishStatus = 'delisted';
              delistedVid.updatedAt = nowIso();
            }
          } else if (merged.contentType === 'note') {
            const delistedNote = findNote(state, merged.noteId || merged.douyinNoteId || merged.xhsNoteId);
            if (delistedNote) {
              delistedNote.publishStatus = 'delisted';
              delistedNote.updatedAt = nowIso();
            }
          } else {
            const delistedProfile = findProfile(state, merged.baseProfileId);
            if (delistedProfile) {
              if (merged.imageSetId && Array.isArray(delistedProfile.imageSets)) {
                const delSet = delistedProfile.imageSets.find((s) => s.id === merged.imageSetId);
                if (delSet) {
                  delSet.publishStatus = 'delisted';
                  delSet.updatedAt = nowIso();
                }
              } else {
                delistedProfile.publishStatus = 'delisted';
              }
              delistedProfile.updatedAt = nowIso();
            }
          }
          if (!wasDelisted) {
            state.quota.delistedToday += 1;
            delisted.push(merged.id);
          }
        }

        if (idx >= 0) state.raceMetrics[idx] = merged;
        else state.raceMetrics.unshift(merged);
        updated.push(merged);
      }

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.resultIds = updated.map((u) => u.id);
          task.resultLines = updated.length > 0
            ? updated.map((u) => ({
              label: u.title || u.id,
              status: u.status === '已下架'
                ? (u.contentType === 'note' || u.contentType === 'video' ? '已清理并记入避坑' : '已下架并记入避坑')
                : (u.contentType === 'video'
                  ? `播放 ${u.exposure} · 商品点击 ${u.clicks || 0} · 出单 ${u.orders}`
                  : (u.contentType === 'note'
                    ? `曝光 ${u.exposure} · 商品点击 ${u.clicks || 0} · 出单 ${u.orders}`
                    : `曝光 ${u.exposure} · 出单 ${u.orders}`)),
              ok: true,
              proofImage: u.status === '已下架' ? (u.delistProofImage || '') : (u.proofImage || ''),
            }))
            : [{ label: '无可更新记录', status: '完成', ok: true }];
          task.updatedAt = nowIso();
        }
      }

      if (!manualSingle && delisted.length === 0) {
        state.autopilot = normalizeAutopilotState({ ...normalizeAutopilotState(state.autopilot), lastMetricsSyncAt: nowIso() });
      }
      refreshQueueQc(state);
      recalcSceneLibraryStats(state);
      // 0-Token 市场数据因子结算（CTR / GPM 相对账号基准更新正负向因子置信度）
      state.promptFactors = settleFactorsFromRaceMetrics(ensurePromptFactors(state), {
        raceMetrics: state.raceMetrics || [],
        graphicNotes: state.graphicNotes || [],
        profiles: state.baseProfiles || [],
      });
      return { ok: true, updatedCount: updated.length, delistedCount: delisted.length, delisted, records: updated };
    });
  }

  // ── 10. import_shop_products (Incremental full-detail sync: only missing products) ──
  function importShopProducts({
    taskId = '',
    products = [],
    errors = [],
    skippedExisting = 0,
    remainingNew = 0,
    proofImage = '',
    finalize = true,
  } = {}) {
    if (Array.isArray(errors) && errors.length > 0) {
      if (taskId) {
        store.mutate((state) => {
          const task = state.tasks.find((t) => t.taskId === taskId);
          if (task) {
            const isAuth = errors.some((e) => /waiting_auth|登录|验证|captcha/i.test(String(e)));
            task.status = isAuth ? 'waiting_auth' : 'failed';
            task.error = errors.join('；');
            task.resultLines = [
              ...(task.resultLines || []),
              ...errors.map((e) => ({ label: String(e), status: '已熔断，未覆盖已有数据', ok: false })),
            ];
            task.updatedAt = nowIso();
          }
        });
      }
      throw new GuardError('SYNC_ABORTED_ON_ERRORS', `同步店铺商品异常已熔断：${errors.join('；')}`, { errors });
    }

    return store.mutate((state) => {
      const existingIds = new Set();
      for (const p of state.baseProfiles) {
        if (p.code) existingIds.add(String(p.code).trim());
        if (p.douyinProductId) existingIds.add(String(p.douyinProductId).trim());
        if (p.xhsProductId) existingIds.add(String(p.xhsProductId).trim());
      }

      const imported = [];
      let skipped = Math.max(0, Number(skippedExisting || 0));

      for (const raw of (Array.isArray(products) ? products : [])) {
        if (!raw || typeof raw !== 'object') continue;
        const pid = String(raw.douyinProductId || raw.xhsProductId || raw.code || raw.productId || '').trim();
        const title = String(raw.title || raw.name || '').trim();
        if (!pid || !title) continue;
        // 平台归属：脚本显式声明 platform（或给出 xhsProductId）即按小红书落库，skuCode 前缀随平台
        const rawPlat = String(raw.platform || '').trim().toLowerCase();
        const platform = (rawPlat === 'xhs' || rawPlat === 'xiaohongshu' || (!rawPlat && raw.xhsProductId)) ? 'xhs' : 'douyin';
        const skuPrefix = platform === 'xhs' ? 'XHS' : 'DY';

        // Strictly never overwrite or touch any existing product in Product Library
        if (existingIds.has(pid)) {
          skipped += 1;
          continue;
        }

        const img = String(raw.image || (Array.isArray(raw.mainImages) ? raw.mainImages[0] : '') || '001.jpg').trim();
        const mainImages = Array.isArray(raw.mainImages) && raw.mainImages.length > 0
          ? raw.mainImages.map((x) => String(x || '').trim()).filter(Boolean)
          : [img];
        const detailImages = Array.isArray(raw.detailImages) && raw.detailImages.length > 0
          ? raw.detailImages.map((x) => String(x || '').trim()).filter(Boolean)
          : mainImages.slice(0, 1);

        const rawPrice = Math.max(0.01, Number(raw.price) || 19.9);
        const stock = Math.max(0, Math.round(Number(raw.stock ?? 500)));
        const statusText = String(raw.statusText || raw.status || '').trim();
        const publishStatus = raw.publishStatus === 'delisted' || /已下架|仓库中|已停售|商家下架/.test(statusText)
          ? 'delisted'
          : 'published';

        const specs = Array.isArray(raw.specs) && raw.specs.length > 0
          ? raw.specs.map((sp, idx) => ({
            color: String(sp.color || `默认款${idx + 1}`).trim(),
            model: String(sp.model || sp.fitModel || '通用型号').trim(),
            price: Math.max(0.01, Number(sp.price) || rawPrice),
            stock: Math.max(0, Math.round(Number(sp.stock ?? stock))),
            skuCode: String(sp.skuCode || `${skuPrefix}-${pid.slice(-6)}-${idx + 1}`).trim(),
            previewImg: String(sp.previewImg || sp.skuImg || mainImages[0] || img).trim(),
          }))
          : [{ color: String(raw.skuBind || '默认款'), model: '通用型号', price: rawPrice, stock, skuCode: `${skuPrefix}-${pid.slice(-6)}`, previewImg: mainImages[0] }];

        const mainVideo = String(raw.mainVideo || '').trim();
        const mainVideoCover = String(raw.mainVideoCover || '').trim();
        if (mainVideo && !isAllowedVideoFile(mainVideo)) {
          throw new GuardError('INVALID_VIDEO', `主图视频格式不受支持：${mainVideo}`);
        }
        assertNoVideoFiles([
          ...mainImages,
          ...detailImages,
          ...(mainVideoCover ? [mainVideoCover] : []),
          ...specs.map((s) => s.previewImg),
        ], '同步店铺商品素材');

        // Floor price = lowest SKU price (exact price, no arbitrary discount)
        const skuPrices = specs.map((s) => Number(s.price)).filter((n) => Number.isFinite(n) && n > 0);
        const lowestSkuPrice = skuPrices.length > 0 ? Math.min(...skuPrices) : rawPrice;
        const explicitMin = raw.minPrice !== undefined && raw.minPrice !== null && Number(raw.minPrice) > 0
          ? Number(raw.minPrice)
          : lowestSkuPrice;
        const minPrice = Math.max(0.01, Math.round(explicitMin * 100) / 100);

        const attributes = Array.isArray(raw.attributes)
          ? raw.attributes
            .filter((a) => a && String(a.name || '').trim() && String(a.value || '').trim())
            .map((a) => ({ name: String(a.name).trim(), value: String(a.value).trim() }))
          : [];

        const created = normalizeProfile({
          id: makeId('bp_sync'),
          cardType: raw.cardType === '副卡' ? '副卡' : '主卡',
          parentId: raw.cardType === '副卡' ? (raw.parentId || null) : null,
          code: pid,
          douyinProductId: pid,
          xhsProductId: platform === 'xhs' ? pid : '',
          platform,
          mainVideoMeta: raw.mainVideoMeta && typeof raw.mainVideoMeta === 'object' ? raw.mainVideoMeta : null,
          publishStatus,
          publishedAt: raw.publishedAt || nowIso(),
          title,
          shortTitle: String(raw.shortTitle || title.slice(0, 18)).trim(),
          category: String(raw.category || '3C数码及配件 > 手机及配件 > 手机保护套/壳').trim(),
          brand: String(raw.brand || '无品牌').trim(),
          mainImages,
          mainVideo,
          mainVideoCover,
          detailImages,
          attributes,
          sellingPoints: Array.isArray(raw.sellingPoints)
            ? raw.sellingPoints
            : (raw.tags !== undefined ? raw.tags : extractSellingPointsFromAttributes(attributes)),
          specs,
          variantCount: Math.max(0, Number(raw.variantCount) || 0),
          variantDimensions: Array.isArray(raw.variantDimensions) ? raw.variantDimensions : [],
          minPrice,
        });

        state.baseProfiles.unshift(created);
        existingIds.add(pid);
        imported.push(created);
      }

      let totalTaskImportedCount = imported.length;
      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          const prevIds = Array.isArray(task.resultIds) ? task.resultIds : [];
          const prevLines = Array.isArray(task.resultLines) ? task.resultLines : [];
          const nextIds = [...new Set([...prevIds, ...imported.map((p) => p.id)])];
          const newLines = imported.map((p) => ({
            label: p.title,
            status: `已导入（${p.code} · 主图${p.mainImages.length}${p.mainVideo ? '+视频' : ''} / 详情${p.detailImages.length} / ${p.specs.length}SKU · 底价¥${p.minPrice}）`,
            ok: true,
            profileId: p.id,
          }));
          const combinedLines = [...prevLines, ...newLines];
          totalTaskImportedCount = nextIds.length;

          if (!finalize) {
            task.status = 'running';
            task.stepIndex = 2;
            task.resultIds = nextIds;
            task.resultLines = combinedLines;
            task.updatedAt = nowIso();
          } else {
            task.status = 'done';
            task.stepIndex = 3;
            task.error = '';
            task.resultIds = nextIds;

            const finalLines = [...combinedLines];
            const cleanProof = String(proofImage || '').trim();
            if (finalLines.length === 0) {
              finalLines.push({
                label: `店铺「售卖中」商品已是最新（跳过产品库已有 ${skipped} 条）`,
                status: '无需新增',
                ok: true,
                proofImage: cleanProof,
              });
            } else {
              if (cleanProof && !finalLines.some((l) => l.proofImage)) {
                finalLines[0] = { ...finalLines[0], proofImage: cleanProof };
              }
              if (skipped > 0) {
                finalLines.push({
                  label: '自动跳过产品库已存在商品',
                  status: `跳过 ${skipped} 条`,
                  ok: true,
                });
              }
            }
            const rem = Math.max(0, Number(remainingNew || 0));
            if (rem > 0) {
              finalLines.push({
                label: `本批已达单次同步上限，店铺「售卖中」尚有 ${rem} 条未同步`,
                status: '可再次点击「同步」继续下一批',
                ok: true,
              });
            }
            task.resultLines = finalLines;
            task.updatedAt = nowIso();
          }
        }
      }

      return {
        ok: true,
        importedCount: imported.length,
        totalTaskImportedCount,
        skippedCount: skipped,
        remainingNew: Math.max(0, Number(remainingNew || 0)),
        items: imported,
      };
    });
  }

  // ── Workbench CRUD & Task Dispatch Helpers ─────────────────────────────────
  function upsertProfile(input) {
    return store.mutate((state) => {
      const existing = input.id ? state.baseProfiles.find((p) => p.id === input.id) : null;
      // 新建商品未显式指定平台时，自动归属当前主启用平台（避免停用抖音后新建商品被平台隔离隐藏）
      const defaultPlat = (!existing && !String(input.platform || '').trim())
        ? (() => {
          const plats = state.platforms || {};
          const enabledIds = Object.keys(plats).filter((k) => plats[k] && plats[k].enabled);
          if (enabledIds.length === 1) return enabledIds[0];
          if (plats.xhs?.enabled && !plats.douyin?.enabled) return 'xhs';
          return enabledIds[0] || '';
        })()
        : '';
      const normalized = normalizeProfile(defaultPlat ? { ...input, platform: defaultPlat } : input, existing);
      if (!Array.isArray(normalized.mainImages) || normalized.mainImages.length === 0) {
        throw new GuardError('MISSING_REQUIRED_FIELD', '当前启用套图至少需要 1 张商品主图');
      }
      const allSetImages = [];
      for (const s of (normalized.imageSets || [])) {
        allSetImages.push(
          ...(s.mainImages || []),
          ...(s.detailImages || []),
          ...(s.mainVideoCover ? [s.mainVideoCover] : []),
          ...Object.values(s.specImages || {}),
        );
        if (s.mainVideo && !isAllowedVideoFile(s.mainVideo)) {
          throw new GuardError('INVALID_VIDEO', `套图「${s.name}」主图视频格式不受支持：${s.mainVideo}`);
        }
      }
      assertNoVideoFiles([
        ...(normalized.mainImages || []),
        ...(normalized.detailImages || []),
        ...(normalized.mainVideoCover ? [normalized.mainVideoCover] : []),
        ...(normalized.specs || []).map((s) => s.previewImg),
        ...(normalized.sceneImages || []).map((sc) => sc.image),
        ...allSetImages,
      ], '商品档案素材');
      if (normalized.mainVideo && !isAllowedVideoFile(normalized.mainVideo)) {
        throw new GuardError('INVALID_VIDEO', `主图视频格式不受支持：${normalized.mainVideo}`);
      }
      assertNoBannedWords(normalized.title, '商品标题');
      if (Array.isArray(normalized.sellingPoints) && normalized.sellingPoints.length > 0) {
        assertNoBannedWords(normalized.sellingPoints.join(' '), '卖点标签');
      }
      assertFloorPrice({ specs: normalized.specs, minPrice: normalized.minPrice, profileName: normalized.shortTitle });

      if (normalized.isTemplate) {
        const normPlat = String(normalized.platform || '').trim().toLowerCase();
        for (const p of state.baseProfiles) {
          if (p && p.id !== normalized.id && String(p.platform || '').trim().toLowerCase() === normPlat) {
            p.isTemplate = false;
          }
        }
      }
      if (existing) {
        const idx = state.baseProfiles.findIndex((p) => p.id === existing.id);
        state.baseProfiles[idx] = normalized;
      } else {
        state.baseProfiles.unshift(normalized);
      }
      for (const sc of (normalized.sceneImages || [])) {
        if (sc && sc.image) {
          const isAiImg = sc.sceneSource === 'ai_generated' || /^scene_|jimeng/i.test(sc.image);
          mirrorSceneImageToLibrary(state, sc, isAiImg ? 'ai_generated' : 'real_shot');
        }
      }
      if (Array.isArray(input.sellingPoints)) {
        const joinedTags = normalized.sellingPoints.join(', ');
        for (const q of state.queue) {
          if (q.baseProfileId === normalized.id) q.tags = joinedTags;
        }
        for (const r of state.raceMetrics) {
          if (r.baseProfileId === normalized.id) r.tags = joinedTags;
        }
      }
      syncAllThumbnails(state);
      refreshQueueQc(state);
      return normalized;
    });
  }

  function setProfileTemplate(profileId, isTemplate = true) {
    if (!profileId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 profileId');
    return store.mutate((state) => {
      const target = state.baseProfiles.find((p) => p.id === profileId);
      if (!target) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      const enable = Boolean(isTemplate);
      const targetPlat = String(target.platform || '').trim().toLowerCase();
      if (enable) {
        for (const p of state.baseProfiles) {
          if (p && p.id !== target.id && String(p.platform || '').trim().toLowerCase() === targetPlat) {
            p.isTemplate = false;
          }
        }
      }
      target.isTemplate = enable;
      target.updatedAt = nowIso();
      return target;
    });
  }

  function updateProfileAudience(profileId, audienceProfile) {
    return store.mutate((state) => {
      const p = state.baseProfiles.find((x) => x.id === profileId);
      if (!p) return null;
      const norm = normalizeAudienceProfile(audienceProfile);
      p.audienceProfile = norm;
      p.updatedAt = nowIso();
      return norm;
    });
  }

  function updateProfileAudienceTags({ profileId, audienceTags = [] } = {}) {
    if (!profileId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 profileId');
    return store.mutate((state) => {
      const p = findProfile(state, profileId);
      if (!p) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      const prev = p.audienceProfile && typeof p.audienceProfile === 'object' ? p.audienceProfile : {};
      const cleanTags = normalizeAudienceTags(audienceTags, []);
      if (cleanTags.length === 0) {
        p.audienceProfile = prev.coreAudience
          ? normalizeAudienceProfile({ ...prev, audienceTags: [] })
          : null;
      } else {
        p.audienceProfile = normalizeAudienceProfile({
          ...prev,
          audienceTags: cleanTags,
          coreAudience: cleanTags.slice(0, 4).join(' · '),
          audienceSummary: cleanTags.join(' · '),
          interestTopics: cleanTags.slice(0, 8),
          engine: 'user-edited-tags',
          updatedAt: nowIso(),
        });
      }
      p.updatedAt = nowIso();
      return { ok: true, profileId: p.id, audienceProfile: p.audienceProfile };
    });
  }

  function saveGeneratedSceneImages({ taskId = '', profileId, sceneImages = [] } = {}) {
    if (!profileId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 profileId');
    const incoming = normalizeSceneImages(sceneImages, []);
    if (incoming.length === 0) {
      throw new GuardError('MISSING_REQUIRED_FIELD', '缺少已生成的使用场景图');
    }
    assertNoVideoFiles(incoming.map((x) => x.image).filter(Boolean), '使用场景图');
    return store.mutate((state) => {
      const profile = findProfile(state, profileId);
      if (!profile) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      const existing = normalizeSceneImages(profile.sceneImages, []);
      const next = [...existing];
      const mergePreserveVariants = (prev, item) => ({
        ...prev,
        ...item,
        id: prev.id || item.id,
        painPoint: item.painPoint || prev.painPoint || '',
        visualSetting: item.visualSetting || prev.visualSetting || '',
        image: item.image || prev.image || '',
        variants: (Array.isArray(item.variants) && item.variants.length > 0) ? item.variants : (prev.variants || []),
        activeVariantId: (Array.isArray(item.variants) && item.variants.length > 0)
          ? (item.activeVariantId || item.variants[0]?.id || '')
          : (prev.activeVariantId || (prev.variants && prev.variants[0]?.id) || ''),
        updatedAt: nowIso(),
      });
      for (const item of incoming) {
        if (item.image) {
          mirrorSceneImageToLibrary(state, item, item.sceneSource || 'ai_generated');
        }
        const byId = next.findIndex((x) => x.id === item.id);
        if (byId >= 0) {
          next[byId] = mergePreserveVariants(next[byId], item);
        } else {
          const byScene = next.findIndex((x) => x.scene === item.scene);
          if (byScene >= 0) {
            next[byScene] = mergePreserveVariants(next[byScene], item);
          } else {
            next.unshift(item);
          }
        }
      }
      profile.sceneImages = next.slice(0, 12);
      profile.updatedAt = nowIso();

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.error = '';
          task.resultIds = [profile.id];
          task.resultLines = [
            ...(task.resultLines || []),
            ...incoming.map((sc) => ({
              label: sc.scene,
              status: `已生成场景图并存入「使用场景」(${sc.image})`,
              ok: true,
              profileId: profile.id,
              sceneId: sc.id,
            })),
          ];
          task.updatedAt = nowIso();
        }
      }
      return { ok: true, profileId: profile.id, sceneImages: profile.sceneImages, addedCount: incoming.length };
    });
  }

  function savePlannedScenes({ profileId, audienceProfile = null, scenes = [], replace = false } = {}) {
    if (!profileId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 profileId');
    const incoming = normalizeSceneImages(scenes, []);
    if (incoming.length === 0) {
      throw new GuardError('MISSING_REQUIRED_FIELD', '缺少策划出的使用场景与文案');
    }
    return store.mutate((state) => {
      const profile = findProfile(state, profileId);
      if (!profile) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      if (audienceProfile) {
        profile.audienceProfile = normalizeAudienceProfile(audienceProfile);
      }
      const existing = normalizeSceneImages(profile.sceneImages, []);
      const next = replace ? [] : [...existing];
      for (const item of incoming) {
        const hitIdx = next.findIndex((x) => x.id === item.id || x.scene === item.scene);
        if (hitIdx >= 0) {
          const prev = next[hitIdx];
          next[hitIdx] = normalizeSceneImage({
            ...prev,
            ...item,
            id: prev.id,
            image: item.image || prev.image || '',
            variants: item.variants.length > 0 ? item.variants : (prev.variants || []),
            activeVariantId: item.variants.length > 0 ? (item.activeVariantId || item.variants[0]?.id) : (prev.activeVariantId || ''),
          }, hitIdx);
        } else {
          next.push(item);
        }
      }
      profile.sceneImages = next.slice(0, 12);
      profile.updatedAt = nowIso();
      return {
        ok: true,
        profileId: profile.id,
        audienceProfile: profile.audienceProfile,
        sceneImages: profile.sceneImages,
      };
    });
  }

  function addSceneVariant({ profileId, sceneId, variant } = {}) {
    if (!profileId || !sceneId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 profileId 或 sceneId');
    return store.mutate((state) => {
      const profile = findProfile(state, profileId);
      if (!profile) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      profile.sceneImages = normalizeSceneImages(profile.sceneImages, []);
      const sc = profile.sceneImages.find((s) => s.id === sceneId);
      if (!sc) throw new GuardError('NOT_FOUND', `未找到使用场景：${sceneId}`);
      const normVar = normalizeSceneCopyVariant(variant, sc.variants.length);
      if (normVar.productCard?.title) assertNoBannedWords(normVar.productCard.title, '商品卡标题');
      if (normVar.graphicNote?.title) assertNoBannedWords(normVar.graphicNote.title, '图文标题');
      if (normVar.shortVideo?.title) assertNoBannedWords(normVar.shortVideo.title, '视频标题');
      sc.variants.push(normVar);
      sc.activeVariantId = normVar.id;
      sc.updatedAt = nowIso();
      profile.updatedAt = nowIso();
      return { ok: true, profileId: profile.id, scene: sc, variant: normVar };
    });
  }

  function updateSceneCampaign({ profileId, sceneId, patch = {} } = {}) {
    if (!profileId || !sceneId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 profileId 或 sceneId');
    return store.mutate((state) => {
      const profile = findProfile(state, profileId);
      if (!profile) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      profile.sceneImages = normalizeSceneImages(profile.sceneImages, []);
      const scIdx = profile.sceneImages.findIndex((s) => s.id === sceneId);
      if (scIdx < 0) throw new GuardError('NOT_FOUND', `未找到使用场景：${sceneId}`);
      const sc = profile.sceneImages[scIdx];
      if (patch.scene !== undefined) sc.scene = String(patch.scene || '').trim().slice(0, 80) || sc.scene;
      if (patch.topic !== undefined) sc.topic = String(patch.topic || '').trim().slice(0, 48);
      if (patch.kocAngle !== undefined) sc.kocAngle = String(patch.kocAngle || '').trim().slice(0, 140);
      if (patch.sellingPoint !== undefined) sc.sellingPoint = String(patch.sellingPoint || '').trim().slice(0, 32);
      if (patch.painPoint !== undefined) sc.painPoint = String(patch.painPoint || '').trim().slice(0, 120);
      if (patch.visualSetting !== undefined) sc.visualSetting = String(patch.visualSetting || '').trim().slice(0, 220);
      if (patch.bgSceneRefId !== undefined) sc.bgSceneRefId = String(patch.bgSceneRefId || '').trim();
      if (patch.image !== undefined) {
        const cleanImg = String(patch.image || '').trim();
        if (cleanImg) assertNoVideoFiles([cleanImg], '使用场景图');
        sc.image = cleanImg;
      }
      if (patch.activeVariantId && sc.variants.some((v) => v.id === patch.activeVariantId)) {
        sc.activeVariantId = patch.activeVariantId;
      }
      if (patch.variant && typeof patch.variant === 'object') {
        const redlines = ensureComplianceRedlines(state);
        const vId = String(patch.variant.id || sc.activeVariantId || '').trim();
        const vIdx = sc.variants.findIndex((v) => v.id === vId);
        const mergedVar = normalizeSceneCopyVariant(patch.variant, vIdx >= 0 ? vIdx : sc.variants.length, vIdx >= 0 ? sc.variants[vIdx] : null);
        if (mergedVar.productCard?.title) assertNoBannedWords(mergedVar.productCard.title, '商品卡标题', redlines);
        for (const sl of (mergedVar.productCard?.fabeSlides || [])) {
          if (Array.isArray(sl.lines) && sl.lines.length > 0) {
            assertNoBannedWords(sl.lines.join(' '), sl.label || 'FABE主图文案', redlines);
          }
        }
        if (mergedVar.graphicNote?.title) assertNoBannedWords(mergedVar.graphicNote.title, '图文标题', redlines);
        if (mergedVar.shortVideo?.title) assertNoBannedWords(mergedVar.shortVideo.title, '视频标题', redlines);
        if (vIdx >= 0) sc.variants[vIdx] = mergedVar;
        else {
          sc.variants.push(mergedVar);
          sc.activeVariantId = mergedVar.id;
        }
      }
      sc.updatedAt = nowIso();
      profile.updatedAt = nowIso();
      return { ok: true, profileId: profile.id, scene: sc };
    });
  }

  function updateProfileCode(profileId, newCode) {
    return store.mutate((state) => {
      const p = state.baseProfiles.find((x) => x.id === profileId);
      if (!p) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      const code = String(newCode || '').trim();
      if (!code) throw new GuardError('MISSING_REQUIRED_FIELD', '资料编码不能为空');
      p.code = code;
      p.updatedAt = nowIso();
      return p;
    });
  }

  function deleteProfile(profileId) {
    return store.mutate((state) => {
      const idx = state.baseProfiles.findIndex((p) => p.id === profileId);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      const [removed] = state.baseProfiles.splice(idx, 1);
      return removed;
    });
  }

  function restoreProfile(item, index = 0) {
    return store.mutate((state) => {
      const normalized = normalizeProfile(item);
      state.baseProfiles.splice(Math.min(Math.max(0, Number(index) || 0), state.baseProfiles.length), 0, normalized);
      return normalized;
    });
  }

  function replaceProfileMainImage({ taskId = '', profileId, imageSetId = '', slotIndex = 0, newImage } = {}) {
    if (!profileId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 profileId');
    const cleanImg = String(newImage || '').trim();
    if (!cleanImg) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少替换后的主图文件名');
    assertNoVideoFiles([cleanImg], '重生成主图');

    return store.mutate((state) => {
      const profile = findProfile(state, profileId);
      if (!profile) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);

      const sets = Array.isArray(profile.imageSets) && profile.imageSets.length > 0 ? profile.imageSets : null;
      const targetSet = sets
        ? ((imageSetId && sets.find((s) => s.id === imageSetId))
          || sets.find((s) => s.id === profile.activeImageSetId)
          || sets[0])
        : null;

      let workingMain = targetSet
        ? [...resolveImageSetMedia(sets, targetSet.id).mainImages]
        : (Array.isArray(profile.mainImages) && profile.mainImages.length > 0 ? [...profile.mainImages] : [cleanImg]);
      if (workingMain.length === 0) workingMain = [cleanImg];

      const idx = Math.max(0, Math.min(Math.round(Number(slotIndex) || 0), workingMain.length - 1));
      const previousImage = workingMain[idx] || '';
      workingMain[idx] = cleanImg;

      if (targetSet) {
        // Copy-on-Write: materializes targetSet.mainImages independently;
        // if targetSet.detailImages is empty ([]), detailImages dynamically mirror mainImages!
        targetSet.mainImages = [...workingMain];
        if (idx === 0 && previousImage) {
          targetSet.specImages = targetSet.specImages && typeof targetSet.specImages === 'object'
            ? { ...targetSet.specImages }
            : {};
          for (const sp of (profile.specs || [])) {
            if (sp && sp.color && (targetSet.specImages[sp.color] === previousImage || (targetSet.id === sets[0].id && sp.previewImg === previousImage))) {
              targetSet.specImages[sp.color] = cleanImg;
            }
          }
        }
        targetSet.updatedAt = nowIso();
        if (!profile.activeImageSetId || targetSet.id === profile.activeImageSetId) {
          const resolved = resolveImageSetMedia(sets, targetSet.id);
          profile.mainImages = resolved.mainImages;
          profile.detailImages = resolved.detailImages;
        }
      } else {
        profile.mainImages = workingMain;
        if (!Array.isArray(profile.detailImages) || profile.detailImages.length === 0) {
          profile.detailImages = [...workingMain];
        }
      }

      if (idx === 0 && previousImage && Array.isArray(profile.specs) && (!targetSet || targetSet.id === profile.activeImageSetId)) {
        for (const sp of profile.specs) {
          if (sp && sp.previewImg === previousImage) sp.previewImg = cleanImg;
        }
      }
      profile.updatedAt = nowIso();

      syncAllThumbnails(state);
      refreshQueueQc(state);

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.error = '';
          task.resultIds = [profile.id];
          task.resultLines = [{
            label: `${profile.shortTitle || profile.title}${targetSet ? ` · ${targetSet.name}` : ''} · 第 ${idx + 1} 张主图`,
            status: idx === 0 ? '已原地替换主图并同步详情图与缩略图' : '已原地替换主图并同步详情图',
            ok: true,
            profileId: profile.id,
            imageSetId: targetSet ? targetSet.id : '',
            slotIndex: idx,
            previousImage,
            newImage: cleanImg,
          }];
          task.updatedAt = nowIso();
        }
      }

      return {
        ok: true,
        profile,
        imageSetId: targetSet ? targetSet.id : '',
        slotIndex: idx,
        previousImage,
        newImage: cleanImg,
      };
    });
  }

  function upsertGraphicNote(input = {}) {
    return store.mutate((state) => {
      const notes = ensureGraphicNotes(state);
      const existing = input.id ? notes.find((n) => n.id === input.id) : null;
      const profile = findProfile(state, input.baseProfileId || existing?.baseProfileId);
      const mountPid = String(
        input.douyinProductId
        ?? existing?.douyinProductId
        ?? profile?.douyinProductId
        ?? (profile?.publishStatus === 'published' ? profile.code : '')
        ?? '',
      ).trim();
      const normalized = normalizeGraphicNote({ ...input, douyinProductId: mountPid }, existing);
      if (!normalized.title) throw new GuardError('MISSING_REQUIRED_FIELD', '图文标题不能为空');
      if (!normalized.images.length) throw new GuardError('MISSING_REQUIRED_FIELD', '带货图文至少需要保留 1 张图片');
      assertNoVideoFiles(normalized.images, '带货图文组图');
      assertNoBannedWords(normalized.title, '图文标题');
      if (normalized.body) assertNoBannedWords(normalized.body, '图文正文');
      if (normalized.hashtags.length > 0) assertNoBannedWords(normalized.hashtags.join(' '), '图文话题');

      if (existing) {
        const idx = notes.findIndex((n) => n.id === existing.id);
        notes[idx] = normalized;
      } else {
        notes.unshift(normalized);
      }

      const tagStr = normalized.hashtags.map((h) => `#${h}`).join(' ');
      for (const q of state.queue) {
        if (q.noteId === normalized.id) {
          q.title = normalized.title;
          q.noteType = normalized.noteType;
          q.baseProfileId = normalized.baseProfileId;
          q.douyinProductId = normalized.douyinProductId;
          q.skuBind = `${normalized.noteType === 'organic' ? '非挂车' : normalized.paradigm} · ${normalized.images.length}图`;
          q.tags = tagStr;
          if (normalized.images[0]) q.image = normalized.images[0];
          q.updatedAt = nowIso();
        }
      }
      for (const r of state.raceMetrics) {
        if (r.noteId === normalized.id) {
          r.title = normalized.title;
          r.tags = tagStr;
          if (normalized.images[0]) r.image = normalized.images[0];
          r.updatedAt = nowIso();
        }
      }
      syncAllThumbnails(state);
      refreshQueueQc(state);
      return normalized;
    });
  }

  function setProfileTemplate(profileId, isTemplate = true) {
    if (!profileId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 profileId');
    return store.mutate((state) => {
      const target = state.baseProfiles.find((p) => p.id === profileId);
      if (!target) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      const enable = Boolean(isTemplate);
      const targetPlat = String(target.platform || '').trim().toLowerCase();
      if (enable) {
        for (const p of state.baseProfiles) {
          if (p && p.id !== target.id && String(p.platform || '').trim().toLowerCase() === targetPlat) {
            p.isTemplate = false;
          }
        }
      }
      target.isTemplate = enable;
      target.updatedAt = nowIso();
      return target;
    });
  }

  function replaceGraphicNoteImage({ taskId = '', noteId, slotIndex = 0, newImage, newVideo = '', newPvtZip = '', isLive = null, lastGenConfig = null, sceneLibraryId = '' } = {}) {
    if (!noteId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 noteId');
    const cleanImg = String(newImage || '').trim();
    if (!cleanImg) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少替换后的图片文件名');
    assertNoVideoFiles([cleanImg], '重生成图文图片');

    return store.mutate((state) => {
      const note = findNote(state, noteId);
      if (!note) throw new GuardError('NOT_FOUND', `未找到带货图文：${noteId}`);
      note.images = Array.isArray(note.images) && note.images.length > 0 ? [...note.images] : [cleanImg];
      const idx = Math.max(0, Math.min(Math.round(Number(slotIndex) || 0), note.images.length - 1));
      const previousImage = note.images[idx] || '';
      note.images[idx] = cleanImg;
      const cleanVid = String(newVideo || '').trim();
      const cleanZip = String(newPvtZip || '').trim();
      if (cleanVid || isLive === true || (Array.isArray(note.liveMedia) && note.liveMedia.length > 0)) {
        const nextLive = Array.isArray(note.liveMedia) ? note.liveMedia.map((m) => ({ ...m })) : [];
        while (nextLive.length < note.images.length) {
          const fillImg = note.images[nextLive.length] || '';
          nextLive.push({ image: fillImg, video: '', pvtZip: '', isLive: false });
        }
        const prevSlot = nextLive[idx] || {};
        nextLive[idx] = {
          image: cleanImg,
          video: cleanVid || (isLive === false ? '' : (prevSlot.video || '')),
          pvtZip: cleanZip || (cleanVid ? '' : (isLive === false ? '' : (prevSlot.pvtZip || ''))),
          isLive: isLive === false ? false : Boolean(cleanVid || prevSlot.video || isLive),
        };
        note.liveMedia = nextLive;
        note.hasLivePhoto = nextLive.some((m) => m && (m.isLive || m.video));
      }
      if (lastGenConfig && typeof lastGenConfig === 'object') {
        note.lastGenConfig = { ...(note.lastGenConfig || {}), ...lastGenConfig };
      }
      if (sceneLibraryId) {
        note.sceneLibraryId = String(sceneLibraryId).trim();
      }
      note.updatedAt = nowIso();

      syncAllThumbnails(state);
      refreshQueueQc(state);

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.error = '';
          task.resultIds = [note.id];
          task.resultLines = [{
            label: `${note.title} · 第 ${idx + 1} 张${cleanVid ? '实况图' : '图文配图'}`,
            status: cleanVid
              ? (idx === 0 ? '已原地替换实况图并同步封面缩略图' : '已原地替换实况图')
              : (idx === 0 ? '已原地替换并同步封面缩略图' : '已原地替换图文配图'),
            ok: true,
            contentType: 'note',
            noteId: note.id,
            slotIndex: idx,
            previousImage,
            newImage: cleanImg,
            ...(cleanVid ? { newVideo: cleanVid, newPvtZip: cleanZip } : {}),
          }];
          task.updatedAt = nowIso();
        }
      }

      return { ok: true, note, slotIndex: idx, previousImage, newImage: cleanImg, newVideo: cleanVid, newPvtZip: cleanZip };
    });
  }

  function deleteGraphicNote(noteId) {
    return store.mutate((state) => {
      const notes = ensureGraphicNotes(state);
      const idx = notes.findIndex((n) => n.id === noteId);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到带货图文：${noteId}`);
      const [removed] = notes.splice(idx, 1);
      return removed;
    });
  }

  function restoreGraphicNote(item, index = 0) {
    return store.mutate((state) => {
      const notes = ensureGraphicNotes(state);
      const normalized = normalizeGraphicNote(item);
      notes.splice(Math.min(Math.max(0, Number(index) || 0), notes.length), 0, normalized);
      return normalized;
    });
  }

  function upsertShortVideo(input = {}) {
    return store.mutate((state) => {
      const videos = ensureShortVideos(state);
      const existing = input.id ? videos.find((v) => v.id === input.id) : null;
      const profile = findProfile(state, input.baseProfileId || existing?.baseProfileId);
      const mountPid = String(
        input.douyinProductId
        ?? existing?.douyinProductId
        ?? profile?.douyinProductId
        ?? (profile?.publishStatus === 'published' ? profile.code : '')
        ?? '',
      ).trim();
      const normalized = normalizeShortVideo({ ...input, douyinProductId: mountPid }, existing);
      getAdapter('video').assertQueueItem({
        profile,
        video: normalized,
        requirePublishedProduct: false,
        requireVideoFile: false,
        resolveVideoFile: (f) => store.resolveVideoFile(f),
      });

      if (existing) {
        const idx = videos.findIndex((v) => v.id === existing.id);
        videos[idx] = normalized;
      } else {
        videos.unshift(normalized);
      }

      const tagStr = normalized.hashtags.map((h) => `#${h}`).join(' ');
      for (const q of state.queue) {
        if (q.videoId === normalized.id) {
          q.title = normalized.title;
          q.baseProfileId = normalized.baseProfileId;
          q.douyinProductId = normalized.douyinProductId;
          q.skuBind = `${normalized.paradigm} · ${normalized.durationSec}s`;
          q.tags = tagStr;
          if (normalized.coverImage) q.image = normalized.coverImage;
          q.updatedAt = nowIso();
        }
      }
      for (const r of state.raceMetrics) {
        if (r.videoId === normalized.id) {
          r.title = normalized.title;
          r.tags = tagStr;
          if (normalized.coverImage) r.image = normalized.coverImage;
          r.updatedAt = nowIso();
        }
      }
      syncAllThumbnails(state);
      refreshQueueQc(state);
      return normalized;
    });
  }

  function setProfileTemplate(profileId, isTemplate = true) {
    if (!profileId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 profileId');
    return store.mutate((state) => {
      const target = state.baseProfiles.find((p) => p.id === profileId);
      if (!target) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      const enable = Boolean(isTemplate);
      const targetPlat = String(target.platform || '').trim().toLowerCase();
      if (enable) {
        for (const p of state.baseProfiles) {
          if (p && p.id !== target.id && String(p.platform || '').trim().toLowerCase() === targetPlat) {
            p.isTemplate = false;
          }
        }
      }
      target.isTemplate = enable;
      target.updatedAt = nowIso();
      return target;
    });
  }

  function replaceShortVideoFile({ taskId = '', videoId, newVideoFile, durationSec } = {}) {
    if (!videoId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 videoId');
    const cleanFile = String(newVideoFile || '').trim();
    if (!cleanFile || !isAllowedVideoFile(cleanFile)) {
      throw new GuardError('INVALID_VIDEO', `视频格式不受支持：${cleanFile}`);
    }
    return store.mutate((state) => {
      const video = findVideo(state, videoId);
      if (!video) throw new GuardError('NOT_FOUND', `未找到带货视频：${videoId}`);
      const previousVideoFile = video.videoFile || '';
      video.videoFile = cleanFile;
      if (Number(durationSec) > 0) video.durationSec = Math.round(Number(durationSec));
      video.updatedAt = nowIso();
      refreshQueueQc(state);

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.error = '';
          task.resultIds = [video.id];
          task.resultLines = [{
            label: `${video.title} · ${video.durationSec}s 竖屏视频`,
            status: '已原地替换带货视频',
            ok: true,
            contentType: 'video',
            videoId: video.id,
            previousVideoFile,
            newVideoFile: cleanFile,
          }];
          task.updatedAt = nowIso();
        }
      }
      return { ok: true, video, previousVideoFile, newVideoFile: cleanFile };
    });
  }

  function replaceShortVideoCover({ taskId = '', videoId, newCoverImage }) {
    return store.mutate((state) => {
      const video = findVideo(state, videoId);
      if (!video) throw new GuardError('NOT_FOUND', `未找到带货视频：${videoId}`);
      const cleanImg = String(newCoverImage || '').trim();
      if (!cleanImg) throw new GuardError('MISSING_REQUIRED_FIELD', '新封面图文件名不能为空');
      assertNoVideoFiles([cleanImg], '视频封面图');
      const previousCoverImage = video.coverImage || '';
      video.coverImage = cleanImg;
      video.updatedAt = nowIso();

      for (const q of state.queue) {
        if (q.videoId === video.id) {
          q.image = cleanImg;
          q.updatedAt = nowIso();
        }
      }
      for (const r of state.raceMetrics) {
        if (r.videoId === video.id) {
          r.image = cleanImg;
          r.updatedAt = nowIso();
        }
      }

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.error = '';
          task.resultIds = [video.id];
          task.resultLines = [{
            label: `${video.title} · 9:16 封面`,
            status: '已原地替换视频封面并同步缩略图',
            ok: true,
            contentType: 'video',
            videoId: video.id,
            previousCoverImage,
            newImage: cleanImg,
          }];
          task.updatedAt = nowIso();
        }
      }

      return { ok: true, video, previousCoverImage, newCoverImage: cleanImg };
    });
  }

  function deleteShortVideo(videoId) {
    return store.mutate((state) => {
      const videos = ensureShortVideos(state);
      const idx = videos.findIndex((v) => v.id === videoId);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到带货视频：${videoId}`);
      const [removed] = videos.splice(idx, 1);
      return removed;
    });
  }

  function restoreShortVideo(item, index = 0) {
    return store.mutate((state) => {
      const videos = ensureShortVideos(state);
      const normalized = normalizeShortVideo(item);
      videos.splice(Math.min(Math.max(0, Number(index) || 0), videos.length), 0, normalized);
      return normalized;
    });
  }

  function autoFillProfileAttributes(profileId) {
    return store.mutate((state) => {
      const p = state.baseProfiles.find((x) => x.id === profileId);
      if (!p) throw new GuardError('NOT_FOUND', `未找到商品档案：${profileId}`);
      const tags = Array.isArray(p.sellingPoints) ? p.sellingPoints.map((t) => String(t || '').trim()).filter(Boolean) : [];
      const specs = Array.isArray(p.specs) ? p.specs : [];
      const tagBlob = tags.join(' ');
      const factBlob = `${tagBlob} ${p.title || ''} ${p.shortTitle || ''}`;

      // 型号：优先按规格型号/产品标签实际提取
      const specModels = [...new Set(specs.map((s) => String(s?.model || '').trim()).filter(Boolean))];
      const tagModels = tags.filter((t) => /(?:iphone|苹果)\s*\d{2}/i.test(t));
      const modelVal = specModels.length > 0
        ? specModels.slice(0, 4).join(' / ')
        : (tagModels.length > 0 ? tagModels.slice(0, 3).join(' / ') : 'iPhone 18 Pro Max');

      // 功能：完全按产品标签实际卖点组合
      const funcList = [];
      const addFunc = (v) => { if (v && !funcList.includes(v)) funcList.push(v); };
      if (/全包防摔|防摔|抗摔/.test(factBlob)) addFunc('全包防摔');
      if (/不发黄|抗黄变/.test(factBlob)) addFunc('抗黄变');
      if (/高透|透明/.test(factBlob)) addFunc('高清高透');
      if (/超薄|裸机感/.test(factBlob)) addFunc('轻薄裸机感');
      if (/磁吸|MagSafe/i.test(factBlob)) addFunc('MagSafe磁吸');
      if (/磨砂|防指纹|肤感/.test(factBlob)) addFunc('防指纹抗油污');
      if (/镜头加高|镜头全包/.test(factBlob)) addFunc('镜头加高防护');
      const funcVal = funcList.length > 0 ? funcList.slice(0, 4).join(' / ') : '防摔 / 抗黄变 / 高透';

      // 工艺：按产品标签材质工艺实际填写
      const craftList = [];
      const addCraft = (v) => { if (v && !craftList.includes(v)) craftList.push(v); };
      if (/软边硬背/.test(factBlob)) addCraft('TPU软边+PC硬背复合工艺');
      else if (/硅胶/.test(factBlob)) addCraft('液态硅胶软壳工艺');
      else if (/软壳|软边/.test(factBlob)) addCraft('全包TPU软边一体注塑');
      if (/肤感/.test(factBlob)) addCraft('微磨砂肤感涂层');
      else if (/磨砂/.test(factBlob)) addCraft('微磨砂AG工艺');
      if (/电镀/.test(factBlob)) addCraft('真空电镀工艺');
      if (/高透|透明/.test(factBlob) && craftList.length === 0) addCraft('高透一体注塑 / 德国拜耳TPU');
      const craftVal = craftList.length > 0 ? craftList.slice(0, 2).join(' / ') : '一体注塑 / 德国拜耳TPU';

      // 镜头防护设计：按产品标签实际填写
      const lensVal = /精孔/.test(factBlob)
        ? '独立精孔加高镜头框'
        : (/镜头加高/.test(factBlob) ? '镜头加高全包防护' : '全包加高镜头框');

      const attrs = [
        { name: '型号', value: modelVal },
        { name: '功能', value: funcVal },
        { name: '工艺', value: craftVal },
        { name: '镜头防护设计', value: lensVal },
        { name: '生产厂家', value: '厘米科技' },
      ];
      p.attributes = attrs;
      if (!String(p.brand || '').trim() || String(p.brand).trim() === '通用') {
        p.brand = '无品牌';
      }
      if (!Array.isArray(p.sellingPoints) || p.sellingPoints.length === 0) {
        p.sellingPoints = extractSellingPointsFromAttributes(attrs);
      }
      p.updatedAt = nowIso();
      return p;
    });
  }

  function createViralRef(input) {
    return store.mutate((state) => {
      assertNoVideoFiles([input.imageUrl], '爆款参考图');
      const ref = normalizeViralRef({
        ...input,
        deconstructedPrompt: input.deconstructedPrompt || '1:1 居中装机实拍 + 极简桌面光影 + 左上角核心材质卖点角标，锁定商品主体像素。',
      });
      state.viralRefs.unshift(ref);
      return ref;
    });
  }

  function deconstructViralRef(viralRefId, patch = null) {
    return store.mutate((state) => {
      const idx = state.viralRefs.findIndex((v) => v.id === viralRefId);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到爆款参考：${viralRefId}`);
      const ref = state.viralRefs[idx];
      if (patch && typeof patch === 'object' && (patch.blueprint || patch.deconstructedPrompt)) {
        state.viralRefs[idx] = normalizeViralRef({
          ...ref,
          ...(patch.blueprint !== undefined ? { blueprint: patch.blueprint } : {}),
          ...(patch.deconstructedPrompt ? { deconstructedPrompt: patch.deconstructedPrompt } : {}),
        }, ref);
        return state.viralRefs[idx];
      }
      const combined = `${ref.title || ''}\n${ref.sourceText || ''}`;
      const angleType = /配色|颜色|发灰|透度/.test(combined)
        ? 'color_compare'
        : (/踩坑|避雷|避坑|大坑|翻车/.test(combined)
          ? 'pitfall_list'
          : (/劝退|缺点|绕道/.test(combined)
            ? 'honest_dissuade'
            : (/帮选|纠结|怎么选|还是/.test(combined) ? 'poll_help' : 'real_test')));
      const qHits = (combined.match(/[^。！？\n]{4,28}[？?]/g) || []).slice(0, 4);
      const blueprint = {
        hookFormula: `反差/结论钩子：参考「${String(ref.title || '').slice(0, 22)}」句式，替换本品核心卖点`,
        angleType,
        slideStructure: [
          'P1 封面钩子：强反差或清单标题吸引停留',
          'P2 痛点对照：展示常见翻车/踩坑点',
          'P3 细节验证：近拍实测本品核心卖点',
          'P4 坦诚边界：讲清适合人群与劝退点',
        ],
        commentPainPoints: qHits.length > 0 ? qHits : ['日常防摔与手感能否兼顾', '真实上机透度与色差如何'],
      };
      state.viralRefs[idx] = normalizeViralRef({
        ...ref,
        blueprint,
        deconstructedPrompt: `【爆款骨架复刻】钩子公式：${blueprint.hookFormula}；分页节奏：${blueprint.slideStructure.join(' → ')}；评论痛点：${blueprint.commentPainPoints.slice(0, 2).join(' / ')}。`,
      }, ref);
      return state.viralRefs[idx];
    });
  }

  function deleteViralRef(viralRefId) {
    return store.mutate((state) => {
      const idx = state.viralRefs.findIndex((v) => v.id === viralRefId);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到爆款参考：${viralRefId}`);
      const [removed] = state.viralRefs.splice(idx, 1);
      return removed;
    });
  }

  function updateViralRef(viralRefId, patch) {
    return store.mutate((state) => {
      const idx = state.viralRefs.findIndex((v) => v.id === viralRefId);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到爆款参考：${viralRefId}`);
      const { bringToTop, ...cleanPatch } = (patch && typeof patch === 'object') ? patch : {};
      if (cleanPatch.imageUrl) assertNoVideoFiles([cleanPatch.imageUrl], '爆款参考图');
      const updated = normalizeViralRef({ ...state.viralRefs[idx], ...cleanPatch }, state.viralRefs[idx]);
      if (bringToTop && idx > 0) {
        state.viralRefs.splice(idx, 1);
        state.viralRefs.unshift(updated);
      } else {
        state.viralRefs[idx] = updated;
      }
      return updated;
    });
  }

  function promoteRaceToViral(raceId) {
    return store.mutate((state) => {
      const r = state.raceMetrics.find((x) => x.id === raceId);
      if (!r) throw new GuardError('NOT_FOUND', `未找到赛马记录：${raceId}`);
      const cType = resolveItemContentType(r);
      const ref = normalizeViralRef({
        contentType: cType,
        title: r.title,
        imageUrl: r.image,
        hasOrder: r.orders > 0,
        refStats: cType === 'card'
          ? `曝光 ${r.exposure} · 出单 ${r.orders}`
          : `${cType === 'video' ? '播放' : '曝光'} ${r.exposure} · 点击 ${r.clicks || 0} · 出单 ${r.orders}`,
        deconstructedPrompt: cType === 'video'
          ? `复刻出单带货视频「${r.title}」的 9:16 真人手机实拍 UGC 运镜与强电商结构，沿用有效话题：${r.tags || '好物分享'}。`
          : cType === 'note'
            ? `复刻出单带货图文「${r.title}」的真人手机实拍 UGC 视角与强电商种草结构，沿用有效话题：${r.tags || '好物分享'}。`
            : `复刻赛马优胜「${r.title}」构图与光影，锁定商品主体像素，沿用有效卖点：${r.tags || '高透防摔'}。`,
      });
      state.viralRefs.unshift(ref);
      return ref;
    });
  }

  function deleteRaceMetric(raceId) {
    return store.mutate((state) => {
      const idx = state.raceMetrics.findIndex((r) => r.id === raceId);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到赛马记录：${raceId}`);
      const [removed] = state.raceMetrics.splice(idx, 1);
      return removed;
    });
  }

  function restoreRaceMetric(item, index = 0) {
    return store.mutate((state) => {
      const normalized = normalizeRaceMetric(item, null, state.quota.cleanDays);
      state.raceMetrics.splice(Math.min(index, state.raceMetrics.length), 0, normalized);
      return normalized;
    });
  }

  function prepareRepublish({ queueId = '', raceId = '', profileId = '', noteId = '', videoId = '' } = {}) {
    return store.mutate((state) => {
      let qItem = queueId ? state.queue.find((q) => q.id === queueId) : null;
      const race = raceId ? state.raceMetrics.find((r) => r.id === raceId) : null;
      if (!qItem && race && race.itemId) {
        qItem = state.queue.find((q) => q.id === race.itemId) || null;
      }

      const resolvedVideoId = videoId || qItem?.videoId || race?.videoId || '';
      const resolvedNoteId = noteId || qItem?.noteId || race?.noteId || '';
      const isVideoTarget = Boolean(
        resolvedVideoId
        || (qItem && resolveItemContentType(qItem) === 'video')
        || (race && (race.contentType === 'video' || race.douyinVideoId)),
      );
      const isNoteTarget = !isVideoTarget && Boolean(
        resolvedNoteId
        || (qItem && resolveItemContentType(qItem) === 'note')
        || (race && (race.contentType === 'note' || race.douyinNoteId)),
      );

      // 1) 带货视频重新发布（支持已发布/已清理视频直接重新入队发车）
      if (isVideoTarget) {
        const video = (state.shortVideos || []).find((v) =>
          (resolvedVideoId && v.id === resolvedVideoId)
          || (race?.douyinVideoId && v.douyinVideoId === race.douyinVideoId),
        );
        if (!video) {
          throw new GuardError('NOT_FOUND', '未找到可重新发布的本地带货视频档案');
        }
        const profile = findProfile(state, profileId || video.baseProfileId || race?.baseProfileId || '');
        const mountPid = String(video.douyinProductId || profile?.douyinProductId || '').trim();
        if (!qItem) {
          qItem = state.queue.find((q) => q.videoId === video.id) || null;
        }
        if (!qItem) {
          qItem = normalizeQueueItem({
            id: makeId('q'),
            contentType: 'video',
            videoId: video.id,
            baseProfileId: video.baseProfileId || profile?.id || '',
            douyinProductId: mountPid,
            title: video.title || race?.title || '带货视频',
            image: video.coverImage || (profile?.mainImages && profile.mainImages[0]) || '001.jpg',
            tags: Array.isArray(video.hashtags) ? video.hashtags.map((h) => `#${h}`).join(' ') : (race?.tags || ''),
            sceneId: video.sceneId || race?.sceneId || '',
            variantId: video.variantId || race?.variantId || '',
            checked: true,
            publishStatus: 'ready',
            publishError: '',
          });
          state.queue.unshift(qItem);
        } else {
          qItem.contentType = 'video';
          qItem.videoId = video.id;
          qItem.baseProfileId = video.baseProfileId || qItem.baseProfileId;
          qItem.douyinProductId = mountPid || qItem.douyinProductId;
          qItem.title = video.title || qItem.title;
          qItem.image = video.coverImage || qItem.image;
          qItem.tags = Array.isArray(video.hashtags) ? video.hashtags.map((h) => `#${h}`).join(' ') : qItem.tags;
          qItem.publishStatus = 'ready';
          qItem.publishError = '';
          qItem.checked = true;
          qItem.updatedAt = nowIso();
        }
        getAdapter('video').assertQueueItem({
          queueItem: qItem,
          profile,
          video,
          requirePublishedProduct: true,
          requireVideoFile: true,
          resolveVideoFile: (f) => store.resolveVideoFile(f),
        });
        return qItem;
      }

      // 2) 带货图文重新发布（支持已发布/已清理图文直接重新入队发车）
      if (isNoteTarget) {
        const note = (state.graphicNotes || []).find((n) =>
          (resolvedNoteId && n.id === resolvedNoteId)
          || (race?.douyinNoteId && n.douyinNoteId === race.douyinNoteId),
        );
        if (!note) {
          throw new GuardError('NOT_FOUND', '未找到可重新发布的本地带货图文档案');
        }
        const profile = findProfile(state, profileId || note.baseProfileId || race?.baseProfileId || '');
        const mountPid = String(note.douyinProductId || profile?.douyinProductId || '').trim();
        if (!qItem) {
          qItem = state.queue.find((q) => q.noteId === note.id) || null;
        }
        if (!qItem) {
          qItem = normalizeQueueItem({
            id: makeId('q'),
            contentType: 'note',
            noteId: note.id,
            baseProfileId: note.baseProfileId || profile?.id || '',
            douyinProductId: mountPid,
            title: note.title || race?.title || '带货图文',
            image: (Array.isArray(note.images) && note.images[0]) || (profile?.mainImages && profile.mainImages[0]) || '001.jpg',
            tags: Array.isArray(note.hashtags) ? note.hashtags.map((h) => `#${h}`).join(' ') : (race?.tags || ''),
            sceneId: note.sceneId || race?.sceneId || '',
            variantId: note.variantId || race?.variantId || '',
            checked: true,
            publishStatus: 'ready',
            publishError: '',
          });
          state.queue.unshift(qItem);
        } else {
          qItem.contentType = 'note';
          qItem.noteId = note.id;
          qItem.baseProfileId = note.baseProfileId || qItem.baseProfileId;
          qItem.douyinProductId = mountPid || qItem.douyinProductId;
          qItem.title = note.title || qItem.title;
          qItem.image = (Array.isArray(note.images) && note.images[0]) || qItem.image;
          qItem.tags = Array.isArray(note.hashtags) ? note.hashtags.map((h) => `#${h}`).join(' ') : qItem.tags;
          qItem.publishStatus = 'ready';
          qItem.publishError = '';
          qItem.checked = true;
          qItem.updatedAt = nowIso();
        }
        getAdapter('note').assertQueueItem({
          queueItem: qItem,
          profile,
          note,
          requirePublishedProduct: false,
          requireMinImages: false,
        });
        return qItem;
      }

      // 3) 商品卡重新发布
      const resolvedProfileId = profileId || qItem?.baseProfileId || race?.baseProfileId || '';
      const profile = findProfile(state, resolvedProfileId);
      if (!qItem && profile) {
        const firstSpec = (profile.specs || [])[0] || {};
        qItem = normalizeQueueItem({
          id: makeId('q'),
          baseProfileId: profile.id,
          imageSetId: race?.imageSetId || profile.activeImageSetId || '',
          skuBind: firstSpec.color || '高透经典版',
          title: race?.title || profile.title || profile.shortTitle,
          price: Number(race?.price ?? firstSpec.price ?? profile.minPrice),
          image: race?.image || (profile.mainImages && profile.mainImages[0]) || '001.jpg',
          tags: race?.tags || (Array.isArray(profile.sellingPoints) ? profile.sellingPoints.join(', ') : ''),
          checked: true,
          publishStatus: 'ready',
          publishError: '',
          douyinProductId: '',
        });
        assertQueueItemConsistency(qItem, profile);
        state.queue.unshift(qItem);
        return qItem;
      }
      if (!qItem) {
        throw new GuardError('NOT_FOUND', '未找到可重新发布的商品卡记录');
      }
      qItem.publishStatus = 'ready';
      qItem.publishError = '';
      qItem.checked = true;
      qItem.updatedAt = nowIso();
      if (profile) {
        assertFloorPrice({ price: qItem.price, minPrice: profile.minPrice, profileName: qItem.title });
      }
      assertQueueItemConsistency(qItem, profile);
      return qItem;
    });
  }

  function cancelQueuePublish(queueId) {
    return store.mutate((state) => {
      const qItem = state.queue.find((q) => q.id === queueId);
      if (!qItem) throw new GuardError('NOT_FOUND', `未找到队列条目：${queueId}`);
      qItem.publishStatus = 'ready';
      qItem.publishError = '';
      qItem.checked = true;
      qItem.updatedAt = nowIso();

      const cancelledTaskIds = [];
      const cancelledSessionIds = [];
      for (const task of (state.tasks || [])) {
        const qIds = Array.isArray(task.contextRefs?.queueIds) ? task.contextRefs.queueIds : [];
        if (task.command !== 'publish_product' || !qIds.includes(queueId)) continue;
        if (['pending', 'running', 'waiting_auth', 'needs_fallback'].includes(task.status)) {
          task.status = 'failed';
          task.error = '已手动取消';
          task.logs = Array.isArray(task.logs) ? task.logs : [];
          task.logs.push({ ts: nowIso(), msg: '用户已从今日发车列表手动取消该发布任务' });
          task.updatedAt = nowIso();
          cancelledTaskIds.push(task.taskId);
          if (task.sessionId) cancelledSessionIds.push(task.sessionId);
        }
      }
      return {
        ok: true,
        queueId,
        item: qItem,
        cancelledTaskIds,
        cancelledSessionIds,
      };
    });
  }

  function markRelisted({ taskId = '', raceId = '', douyinProductId = '', proofImage = '', statusText = '已上架' } = {}) {
    return store.mutate((state) => {
      ensureQuotaDate(state.quota);
      const race = state.raceMetrics.find(
        (r) => (raceId && r.id === raceId) || (douyinProductId && r.douyinProductId === douyinProductId),
      );
      if (!race) throw new GuardError('NOT_FOUND', '未找到待上架的赛马记录');
      assertDailyQuota({ command: 'publish_product', count: 1, quota: state.quota });
      state.quota.publishedToday += 1;

      race.status = '观察中';
      race.daysZeroExposure = 0;
      if (proofImage) race.proofImage = String(proofImage).trim();
      race.updatedAt = nowIso();

      const profile = findProfile(state, race.baseProfileId);
      if (profile) {
        if (race.imageSetId && Array.isArray(profile.imageSets)) {
          const targetSet = profile.imageSets.find((s) => s.id === race.imageSetId);
          if (targetSet) {
            targetSet.publishStatus = 'published';
            targetSet.updatedAt = nowIso();
          }
        }
        profile.publishStatus = 'published';
        profile.publishedAt = profile.publishedAt || nowIso();
        profile.updatedAt = nowIso();
      }
      const qItem = state.queue.find((q) => q.id === race.itemId || (race.douyinProductId && q.douyinProductId === race.douyinProductId));
      if (qItem) {
        qItem.publishStatus = 'published';
        if (proofImage) qItem.proofImage = String(proofImage).trim();
        qItem.updatedAt = nowIso();
      }

      if (taskId) {
        const task = state.tasks.find((t) => t.taskId === taskId);
        if (task) {
          task.status = 'done';
          task.stepIndex = 3;
          task.error = '';
          task.resultIds = [race.id];
          task.resultLines = [{
            label: race.title || race.id,
            status: `已上架（${statusText} · ${race.douyinProductId}）`,
            ok: true,
            proofImage: proofImage || '',
          }];
          task.updatedAt = nowIso();
        }
      }
      return { ok: true, race };
    });
  }

  function updateQueueItem(queueId, patch) {
    return store.mutate((state) => {
      const idx = state.queue.findIndex((q) => q.id === queueId);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到队列条目：${queueId}`);
      const next = normalizeQueueItem({ ...state.queue[idx], ...patch }, state.queue[idx]);
      const cType = resolveItemContentType(next);
      next.contentType = cType;
      const profile = findProfile(state, next.baseProfileId);
      if (cType === 'card' && patch.price !== undefined && profile) {
        assertFloorPrice({ price: next.price, minPrice: profile.minPrice, profileName: next.title });
      }
      if (patch.title !== undefined) {
        assertNoBannedWords(next.title, cType === 'note' ? '图文标题' : (cType === 'video' ? '视频标题' : '商品标题'));
        // 行内改标题时同步到对应图文/视频实体，确保 QC 与发布读到最新标题
        if (cType === 'note' && next.noteId) {
          const note = findNote(state, next.noteId);
          if (note) {
            note.title = next.title;
            note.updatedAt = nowIso();
          }
        } else if (cType === 'video' && next.videoId) {
          const video = findVideo(state, next.videoId);
          if (video) {
            video.title = next.title;
            video.updatedAt = nowIso();
          }
        }
      }
      if (patch.image !== undefined) assertNoVideoFiles([next.image], '作品封面/主图');
      state.queue[idx] = next;
      refreshQueueQc(state);
      return state.queue[idx];
    });
  }

  function deleteQueueItem(queueId) {
    return store.mutate((state) => {
      const idx = state.queue.findIndex((q) => q.id === queueId);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到队列条目：${queueId}`);
      const [removed] = state.queue.splice(idx, 1);
      return removed;
    });
  }

  function restoreQueueItem(item, index = 0) {
    return store.mutate((state) => {
      const normalized = normalizeQueueItem(item);
      state.queue.splice(Math.min(index, state.queue.length), 0, normalized);
      return normalized;
    });
  }

  function toggleAllQueue(checked) {
    return store.mutate((state) => {
      for (const q of state.queue) {
        if (q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim') q.checked = Boolean(checked);
      }
      return state.queue;
    });
  }

  function normalizeModelConfig(raw = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const validThinking = ['auto', 'none', 'low', 'medium', 'high'];
    const validImgRes = ['1k', '1.5k', '2k'];
    const validImgRatio = ['3:4', '1:1', '9:16', '4:3'];
    const validVidRes = ['720p', '480p'];
    const tl = String(src.copyThinkingLevel || 'auto').trim().toLowerCase();
    const ttl = String(src.tagThinkingLevel || 'auto').trim().toLowerCase();
    const ir = String(src.imageResolution || '1.5k').trim().toLowerCase();
    const ia = String(src.imageAspectRatio || '3:4').trim();
    const vr = String(src.videoResolution || '720p').trim().toLowerCase();
    return {
      copyModelKey: String(src.copyModelKey || '').trim(),
      copyThinkingLevel: validThinking.includes(tl) ? tl : 'auto',
      tagModelKey: String(src.tagModelKey || '').trim(),
      tagThinkingLevel: validThinking.includes(ttl) ? ttl : 'auto',
      imageModel: String(src.imageModel || '').trim(),
      imageResolution: validImgRes.includes(ir) ? ir : '1.5k',
      imageAspectRatio: validImgRatio.includes(ia) ? ia : '3:4',
      videoModel: String(src.videoModel || 'dreamina_seedance_40_vision').trim() || 'dreamina_seedance_40_vision',
      videoResolution: validVidRes.includes(vr) ? vr : '720p',
      // 生图计费：默认 0积分畅用；关闭后才允许消耗积分（imageUnlimited=false 即授权积分生成）
      imageUnlimited: src.imageUnlimited !== false,
      imageUnlimitedGuard: (src.imageUnlimitedGuard && typeof src.imageUnlimitedGuard === 'object')
        ? {
          trippedAt: String(src.imageUnlimitedGuard.trippedAt || ''),
          delta: Number(src.imageUnlimitedGuard.delta || 0),
          taskId: String(src.imageUnlimitedGuard.taskId || ''),
        }
        : null,
    };
  }

  const LEGACY_DEFAULT_BRAND_TITLE = '商品卡自运营工作台 · iPhone 18 Pro Max 透明壳';
  const DEFAULT_UI_CONFIG = {
    brandTitle: '实况图文RSI',
    navTabs: [
      { key: 'assets', label: '知识库' },
      { key: 'launch', label: '发布台' },
      { key: 'race', label: '赛马榜' },
    ],
    subNavs: {
      assets: [
        { key: 'cases', label: '案例' },
        { key: 'products', label: '产品' },
        { key: 'media', label: '素材' },
      ],
      launch: [
        { key: 'all', label: '全部' },
        { key: 'live', label: '实况' },
        { key: 'note', label: '图文' },
      ],
      race: [
        { key: 'all', label: '全部' },
        { key: 'winners', label: '赢家' },
        { key: 'redlines', label: '红线' },
      ],
    },
  };

  function normalizeNavList(rawList, defaults) {
    const defMap = new Map(defaults.map((d) => [d.key, d.label]));
    const out = [];
    const seen = new Set();
    if (Array.isArray(rawList)) {
      for (const item of rawList) {
        const k = String(item?.key || '').trim();
        if (!k || !defMap.has(k) || seen.has(k)) continue;
        seen.add(k);
        const lbl = String(item?.label || '').trim().slice(0, 12) || defMap.get(k);
        out.push({ key: k, label: lbl });
      }
    }
    for (const d of defaults) {
      if (!seen.has(d.key)) out.push({ key: d.key, label: d.label });
    }
    return out;
  }

  function normalizeUiConfig(raw = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const rawTitle = String(src.brandTitle ?? '').trim();
    const effTitle = (!rawTitle || rawTitle === LEGACY_DEFAULT_BRAND_TITLE)
      ? DEFAULT_UI_CONFIG.brandTitle
      : rawTitle;
    const rawSub = (src.subNavs && typeof src.subNavs === 'object') ? src.subNavs : {};
    return {
      brandTitle: effTitle.slice(0, 48),
      navTabs: normalizeNavList(src.navTabs, DEFAULT_UI_CONFIG.navTabs),
      subNavs: {
        assets: normalizeNavList(rawSub.assets, DEFAULT_UI_CONFIG.subNavs.assets),
        launch: normalizeNavList(rawSub.launch, DEFAULT_UI_CONFIG.subNavs.launch),
        race: normalizeNavList(rawSub.race, DEFAULT_UI_CONFIG.subNavs.race),
      },
    };
  }

  function updateQuota(patch) {
    return store.mutate((state) => {
      ensureQuotaDate(state.quota);
      if (patch.dailyCardLimit !== undefined) state.quota.dailyCardLimit = Math.max(1, Math.min(20, Number(patch.dailyCardLimit) || 3));
      if (patch.cleanDays !== undefined) state.quota.cleanDays = Math.max(3, Math.min(30, Number(patch.cleanDays) || 7));
      if (patch.dailyPublishLimit !== undefined) state.quota.dailyPublishLimit = Math.max(1, Math.min(100, Number(patch.dailyPublishLimit) || 20));
      if (patch.dailyDelistLimit !== undefined) state.quota.dailyDelistLimit = Math.max(1, Math.min(100, Number(patch.dailyDelistLimit) || 20));
      if (patch.modelConfig && typeof patch.modelConfig === 'object') {
        const mcPatch = { ...patch.modelConfig };
        // 用户主动切换计费方式（或显式重置）即解除熔断
        if (mcPatch.imageUnlimited !== undefined && mcPatch.imageUnlimitedGuard === undefined) {
          mcPatch.imageUnlimitedGuard = null;
        }
        state.modelConfig = normalizeModelConfig({ ...(state.modelConfig || {}), ...mcPatch });
      }
      if (patch.uiConfig && typeof patch.uiConfig === 'object') {
        state.uiConfig = normalizeUiConfig({ ...(state.uiConfig || {}), ...patch.uiConfig });
      }
      if (patch.copyPrompts && typeof patch.copyPrompts === 'object') {
        state.copyPrompts = normalizeCopyPrompts({ ...(state.copyPrompts || {}), ...patch.copyPrompts });
      }
      // Recompute pending delist statuses with new cleanDays
      for (const r of state.raceMetrics) {
        if (r.status !== '已下架') {
          r.status = computeRaceStatus({
            exposure: r.exposure,
            orders: r.orders,
            daysZeroExposure: r.daysZeroExposure,
            cleanDays: state.quota.cleanDays,
          });
        }
      }
      return {
        quota: state.quota,
        modelConfig: normalizeModelConfig(state.modelConfig),
        uiConfig: normalizeUiConfig(state.uiConfig),
        copyPrompts: normalizeCopyPrompts(state.copyPrompts),
      };
    });
  }

  function stableStringify(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }

  function taskSignature(command, prompt, refs) {
    const r = { ...(refs || {}) };
    delete r.rsiAuto;
    return `${command}|${String(prompt || '').trim().slice(0, 200)}|${stableStringify(r)}`;
  }

  function dispatchTask({ command, prompt = '', contextRefs = {} } = {}) {
    if (!ATOMIC_COMMANDS.has(command)) {
      throw new GuardError('INVALID_COMMAND', `不支持的原子指令：${command}`);
    }
    return store.mutate((state) => {
      ensureQuotaDate(state.quota);
      const refs = { ...contextRefs };

      // 平台入口守卫：未安装 → 拒绝；已安装但停用 → 拒绝（0-Token，不唤醒模型）。
      const platformHint = refs.publishPlatform || refs.syncPlatform || refs.platform || '';
      if (platformHint) {
        const pack = getPlatform(platformHint);
        if (!pack) throw new GuardError('PLATFORM_NOT_INSTALLED', `未安装平台包：${platformHint}`);
        if (!isPlatformEnabled(state, pack.id)) {
          throw new GuardError('PLATFORM_DISABLED', `${pack.label} 平台包已停用，请先在 配置 → 规则 里启用`);
        }
      }
      const checkpoints = {};

      const redlines = ensureComplianceRedlines(state);
      if (command === 'generate_image') {
        if (refs.customFinalPrompt && String(prompt || '').trim()) {
          assertNoBannedWords(prompt, '生图/视频提示词', redlines);
        }
        if (refs.parentWinnerRaceId || refs.loopAction === 'chase_variant') {
          assertWinnerChaseAllowed({
            parentWinnerRaceId: refs.parentWinnerRaceId || '',
            comboKey: refs.comboKey || '',
            raceMetrics: state.raceMetrics,
            baseProfiles: state.baseProfiles,
          });
        }
      }

      if (command === 'publish_product' && refs.mode === 'relist') {
        let requestedIds = Array.isArray(refs.raceIds) && refs.raceIds.length > 0 ? refs.raceIds : null;
        if (!requestedIds && (refs.queueId || refs.profileId || refs.douyinProductId)) {
          const matchedRace = state.raceMetrics.find((r) => (
            (refs.queueId && r.itemId === refs.queueId)
            || (refs.douyinProductId && r.douyinProductId === refs.douyinProductId)
            || (refs.profileId && r.baseProfileId === refs.profileId)
          ));
          if (matchedRace) requestedIds = [matchedRace.id];
        }
        const targets = requestedIds
          ? state.raceMetrics.filter((r) => requestedIds.includes(r.id))
          : [];
        if (targets.length === 0) {
          throw new GuardError('NOT_FOUND', '未找到可上架的已下架商品记录');
        }
        for (const r of targets) {
          if (!r.douyinProductId) {
            throw new GuardError('MISSING_REQUIRED_FIELD', `商品「${r.title}」缺少抖店商品 ID，请改用「重新发布」`);
          }
          assertMetricPlatformCapability(state, r, 'card', 'relist', '重新上架商品卡');
          const profile = findProfile(state, r.baseProfileId);
          if (profile) {
            assertFloorPrice({ price: r.price, minPrice: profile.minPrice, profileName: r.title });
          }
        }
        assertDailyQuota({ command: 'publish_product', count: targets.length, quota: state.quota });
        refs.mode = 'relist';
        refs.raceIds = targets.map((r) => r.id);
      } else if (command === 'publish_product') {
        const selected = Array.isArray(refs.queueIds) && refs.queueIds.length > 0
          ? state.queue.filter((q) => refs.queueIds.includes(q.id) && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim')
          : state.queue.filter((q) => q.checked && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim');

        if (selected.length === 0) {
          throw new GuardError('EMPTY_SELECTION', '请至少勾选 1 条待发布作品');
        }
        assertDailyQuota({ command: 'publish_product', count: selected.length, quota: state.quota });

        const publishPlatform = String(refs.publishPlatform || 'douyin').toLowerCase();
        const isXhsPublish = publishPlatform === 'xhs';
        const batchSeen = [];
        for (const item of selected) {
          const profile = findProfile(state, item.baseProfileId);
          const cType = resolveItemContentType(item);
          assertPublishPlatformCapability(state, publishPlatform, cType);
          const note = cType === 'note' ? findNote(state, item.noteId || item.douyinNoteId || item.xhsNoteId) : null;
          const video = cType === 'video' ? findVideo(state, item.videoId || item.douyinVideoId) : null;
          getAdapter(cType).assertQueueItem({
            queueItem: item,
            profile,
            note,
            video,
            requirePublishedProduct: !(cType === 'note' && isXhsPublish),
            requireMinImages: !(cType === 'note' && isXhsPublish),
            requireVideoFile: true,
            resolveVideoFile: (f) => store.resolveVideoFile(f),
            extraRedlines: redlines,
          });
          // 7 天查重仅在真正发布前生效：只对比 7 天内已上架且未下架的同载体作品 + 同批次重复勾选
          assertNoSevenDayDuplicate({
            title: item.title,
            contentType: cType,
            queue: state.queue,
            raceMetrics: state.raceMetrics,
            excludeId: item.id,
            excludeIds: [item.id, item.noteId, item.videoId].filter(Boolean),
            publishedOnly: true,
          });
          const batchDup = checkSevenDayDuplicate({
            title: item.title,
            contentType: cType,
            queue: batchSeen.map((b) => ({ ...b, publishStatus: 'published' })),
            excludeId: item.id,
            publishedOnly: true,
          });
          if (!batchDup.ok) {
            throw new GuardError(
              'DUPLICATE_7D_BLOCKED',
              `同批次重复发布拦截：选中作品「${item.title}」与同批次同载体作品「${batchDup.duplicateTitle}」标题重复，请只保留 1 条或微调标题后再发车`,
              batchDup,
            );
          }
          batchSeen.push(item);
        }
        for (const item of selected) {
          item.publishStatus = 'queued';
          item.publishError = '';
          checkpoints[item.id] = 'queued';
        }
        refs.queueIds = selected.map((x) => x.id);
      }

      if (command === 'delist_product') {
        const cleanDays = Number(state.quota.cleanDays || 7);
        const manualSingle = Boolean(refs.manualSingle);
        const mainCardCodes = getMainCardCodes(state);
        const filterType = refs.contentType && refs.contentType !== 'all' ? normalizeContentType(refs.contentType, 'card') : '';
        let requestedIds = Array.isArray(refs.raceIds) && refs.raceIds.length > 0 ? refs.raceIds : null;

        // Also allow single-card dispatch by queueId / profileId / douyinProductId / noteId / videoId
        if (!requestedIds && (refs.queueId || refs.profileId || refs.douyinProductId || refs.noteId || refs.videoId)) {
          const matchedRace = state.raceMetrics.find((r) => (
            (refs.queueId && r.itemId === refs.queueId)
            || (refs.videoId && r.videoId === refs.videoId && r.status !== '已下架')
            || (refs.noteId && r.noteId === refs.noteId && r.status !== '已下架')
            || (refs.douyinProductId && r.douyinProductId === refs.douyinProductId)
            || (refs.profileId && r.baseProfileId === refs.profileId && r.status !== '已下架')
          ));
          if (matchedRace) requestedIds = [matchedRace.id];
        }

        const candidates = requestedIds
          ? state.raceMetrics.filter((r) => requestedIds.includes(r.id))
          : state.raceMetrics.filter((r) => {
            if (r.status === '已下架') return false;
            const cType = resolveItemContentType(r);
            if (filterType && cType !== filterType) return false;
            const p = findProfile(state, r.baseProfileId);
            if (!resolvePlatformCapability({ platform: raceMetricPlatform(r, state), contentType: cType, action: 'cleanup' })) return false;
            const note = cType === 'note' ? findNote(state, r.noteId || r.douyinNoteId || r.xhsNoteId) : null;
            const video = cType === 'video' ? findVideo(state, r.videoId || r.douyinVideoId) : null;
            return getAdapter(cType).evaluateCleanup({ profile: p, note, video, metric: r, cleanDays, skipCleanDays: false, mainCardCodes }).allowed;
          });

        if (requestedIds) {
          if (candidates.length === 0) {
            throw new GuardError('NOT_FOUND', '未找到对应的已上架记录');
          }
          for (const metric of candidates) {
            if (metric.status === '已下架') {
              throw new GuardError('DELIST_GUARD_BLOCKED', `防误删硬锁拦截：该记录已下架/清理（${metric.title}）`);
            }
            const cType = resolveItemContentType(metric);
            assertMetricPlatformCapability(
              state,
              metric,
              cType,
              'cleanup',
              cType === 'note' ? '清理图文' : (cType === 'video' ? '清理视频' : '下架商品卡'),
            );
            const p = findProfile(state, metric.baseProfileId);
            const note = cType === 'note' ? findNote(state, metric.noteId || metric.douyinNoteId || metric.xhsNoteId) : null;
            const video = cType === 'video' ? findVideo(state, metric.videoId || metric.douyinVideoId) : null;
            getAdapter(cType).assertCleanup({ profile: p, note, video, metric, cleanDays, skipCleanDays: manualSingle, mainCardCodes });
          }
        }
        if (candidates.length === 0) {
          throw new GuardError('NO_DELIST_CANDIDATES', `暂无满足「连续 ${cleanDays} 天零曝光 + 零出单」的可清理作品`);
        }
        assertDailyQuota({ command: 'delist_product', count: candidates.length, quota: state.quota });
        refs.raceIds = candidates.map((r) => r.id);
        if (manualSingle) refs.manualSingle = true;
      }

      // 幂等去重：同一指令 + 同一参数已有未结束任务（或 30s 内刚失败）时直接返回原任务，杜绝重试连点堆出一堆即梦生图任务
      if (command === 'generate_image') {
        const sig = taskSignature(command, prompt || command, refs);
        const nowMs = Date.now();
        const dup = (state.tasks || []).find((t) => {
          if (!t || t.command !== command) return false;
          if (taskSignature(t.command, t.prompt, t.contextRefs) !== sig) return false;
          if (t.status === 'pending' || t.status === 'running' || t.status === 'waiting_auth') return true;
          if (t.status === 'failed' || t.status === 'needs_fallback') {
            const ts = Date.parse(t.updatedAt || t.createdAt || '') || 0;
            return nowMs - ts < 30000;
          }
          return false;
        });
        if (dup) return { ...dup, deduped: true };
      }

      const task = normalizeAgentTask({
        command,
        prompt: prompt || command,
        contextRefs: refs,
        checkpoints,
        status: 'pending',
        stepIndex: 0,
      });
      state.tasks.unshift(task);
      return task;
    });
  }

  function resumeTask(taskId) {
    return store.mutate((state) => {
      const task = state.tasks.find((t) => t.taskId === taskId);
      if (!task) throw new GuardError('NOT_FOUND', `未找到任务：${taskId}`);
      if (task.status !== 'waiting_auth' && task.status !== 'failed') {
        return task;
      }
      task.status = 'pending';
      task.error = '';
      for (const [qid, st] of Object.entries(task.checkpoints || {})) {
        if (st === 'waiting_auth' || st === 'failed') {
          task.checkpoints[qid] = 'queued';
          const qItem = state.queue.find((q) => q.id === qid);
          if (qItem) {
            qItem.publishStatus = 'queued';
            qItem.publishError = '';
          }
        }
      }
      task.updatedAt = nowIso();
      return task;
    });
  }

  function attachTaskSession(taskId, sessionId) {
    return store.mutate((state) => {
      const task = state.tasks.find((t) => t.taskId === taskId);
      if (!task) throw new GuardError('NOT_FOUND', `未找到任务：${taskId}`);
      task.sessionId = String(sessionId || '').trim();
      if (task.status === 'pending' && task.sessionId) {
        task.status = 'running';
        task.stepIndex = Math.max(task.stepIndex || 0, 1);
      }
      task.updatedAt = nowIso();
      return task;
    });
  }

  function getTask(taskId) {
    const state = store.read();
    return state.tasks.find((t) => t.taskId === taskId) || null;
  }

  function addComplianceRedline({ phrase = '', reason = '' } = {}) {
    const cleanPhrase = String(phrase || '').trim().slice(0, 40);
    if (!cleanPhrase) {
      throw new GuardError('MISSING_REQUIRED_FIELD', '请输入需要永久禁用的合规红线表达');
    }
    return store.mutate((state) => {
      const list = ensureComplianceRedlines(state);
      const exists = list.find((r) => r.phrase === cleanPhrase);
      if (exists) {
        if (reason) exists.reason = String(reason).trim().slice(0, 80);
        return { ok: true, item: exists, list };
      }
      const item = normalizeComplianceRedline({ phrase: cleanPhrase, reason });
      list.unshift(item);
      refreshQueueQc(state);
      return { ok: true, item, list };
    });
  }

  function deleteComplianceRedline(id) {
    return store.mutate((state) => {
      const list = ensureComplianceRedlines(state);
      const idx = list.findIndex((r) => r.id === id);
      if (idx < 0) throw new GuardError('NOT_FOUND', `未找到红线记录：${id}`);
      const [removed] = list.splice(idx, 1);
      refreshQueueQc(state);
      return { ok: true, removed, list };
    });
  }

  // ── Shared Real-Shot Scene Library CRUD & Race Feedback ──────────────────
  function ensureSceneLibrary(state) {
    if (!Array.isArray(state.sceneLibrary)) state.sceneLibrary = [];
    return state.sceneLibrary;
  }

  function mirrorSceneImageToLibrary(state, sc, fallbackSource = 'real_shot') {
    if (!sc || !sc.image) return null;
    const lib = ensureSceneLibrary(state);
    const existing = lib.find((it) => it.image === sc.image || (sc.sceneLibraryId && it.id === sc.sceneLibraryId));
    if (existing) {
      if (!sc.sceneLibraryId) sc.sceneLibraryId = existing.id;
      return existing;
    }
    const isAi = sc.sceneSource === 'ai_generated' || (/^(gen_scene_|scene_)|jimeng/i.test(sc.image) && fallbackSource !== 'real_shot');
    const created = normalizeSceneLibraryItem({
      image: sc.image,
      source: isAi ? 'ai_generated' : 'real_shot',
      name: sc.scene || '实拍场景',
      notes: sc.visualSetting || '',
    }, lib.length);
    lib.unshift(created);
    sc.sceneLibraryId = created.id;
    sc.sceneSource = created.source;
    return created;
  }

  function recalcSceneLibraryStats(state) {
    const lib = ensureSceneLibrary(state);
    if (lib.length === 0) return false;
    // Build map from profile sceneId / image / libraryId -> libraryItem
    const byId = new Map(lib.map((it) => [it.id, it]));
    const byImg = new Map(lib.map((it) => [it.image, it]));
    const sceneToLib = new Map();
    for (const bp of (state.baseProfiles || [])) {
      for (const sc of (bp?.sceneImages || [])) {
        if (!sc) continue;
        const hit = (sc.sceneLibraryId && byId.get(sc.sceneLibraryId))
          || (sc.bgSceneRefId && byId.get(sc.bgSceneRefId))
          || (sc.image && byImg.get(sc.image));
        if (hit && sc.id) sceneToLib.set(sc.id, hit);
      }
    }
    const stats = new Map();
    for (const it of lib) stats.set(it.id, { useCount: 0, exposure: 0, orders: 0, gmv: 0 });
    for (const r of (state.raceMetrics || [])) {
      if (!r || r.status === '已下架') continue;
      const libItem = (r.sceneLibraryId && byId.get(r.sceneLibraryId))
        || (r.sceneId && (byId.get(r.sceneId) || sceneToLib.get(r.sceneId)))
        || (r.image && byImg.get(r.image)?.assetKind === 'pain' ? byImg.get(r.image) : null)
        || null;
      if (!libItem) continue;
      const st = stats.get(libItem.id);
      if (!st) continue;
      st.useCount += 1;
      st.exposure += Math.max(0, Number(r.exposure) || 0);
      st.orders += Math.max(0, Number(r.orders) || 0);
      st.gmv += Math.max(0, Number(r.gmv) || 0);
    }
    let changed = false;
    for (const it of lib) {
      const st = stats.get(it.id);
      if (!st) continue;
      if (it.useCount !== st.useCount || it.exposure !== st.exposure || it.orders !== st.orders || Math.round(it.gmv * 100) !== Math.round(st.gmv * 100)) {
        it.useCount = st.useCount;
        it.exposure = st.exposure;
        it.orders = st.orders;
        it.gmv = Math.round(st.gmv * 100) / 100;
        changed = true;
      }
    }
    return changed;
  }

  function listSceneLibrary() {
    const state = store.read();
    const lib = ensureSceneLibrary(state);
    return [...lib].sort((a, b) => {
      const realDiff = (b.source === 'real_shot' ? 1 : 0) - (a.source === 'real_shot' ? 1 : 0);
      if (realDiff !== 0) return realDiff;
      const ordDiff = (Number(b.orders) || 0) - (Number(a.orders) || 0);
      if (ordDiff !== 0) return ordDiff;
      const expDiff = (Number(b.exposure) || 0) - (Number(a.exposure) || 0);
      if (expDiff !== 0) return expDiff;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
  }

  function upsertSceneLibraryItem(payload = {}) {
    return store.mutate((state) => {
      const lib = ensureSceneLibrary(state);
      const id = String(payload.id || '').trim();
      const idx = id ? lib.findIndex((it) => it.id === id) : -1;
      const img = String(payload.image || (idx >= 0 ? lib[idx].image : '')).trim();
      if (!img) throw new GuardError('INVALID_SCENE_IMAGE', '请先上传实拍场景图片');
      const dupIdx = idx < 0 ? lib.findIndex((it) => it.image === img) : -1;
      const targetIdx = idx >= 0 ? idx : dupIdx;
      const prev = targetIdx >= 0 ? lib[targetIdx] : {};
      const merged = normalizeSceneLibraryItem({
        ...prev,
        ...payload,
        id: prev.id || id || makeId('scl'),
        image: img,
        source: payload.source || prev.source || 'real_shot',
        createdAt: prev.createdAt || nowIso(),
        updatedAt: nowIso(),
      }, targetIdx >= 0 ? targetIdx : lib.length);
      if (targetIdx >= 0) lib[targetIdx] = merged;
      else lib.unshift(merged);
      recalcSceneLibraryStats(state);
      return merged;
    });
  }

  function updateProfileImageMeta({ profileId, filename, role, tags, visualDesc, visualHook, indexedAt } = {}) {
    return store.mutate((state) => {
      const profile = findProfile(state, profileId);
      if (!profile) throw new GuardError('PROFILE_NOT_FOUND', '未找到目标商品档案');
      const key = String(filename || '').trim();
      if (!key) throw new GuardError('INVALID_IMAGE_FILENAME', '请指定要打标的商品图片');
      const nextMap = { ...(profile.imageMeta || {}) };
      const prev = (nextMap[key] && typeof nextMap[key] === 'object') ? nextMap[key] : {};
      const cleanRole = role !== undefined ? String(role || '').trim().slice(0, 12) : String(prev.role || '').trim().slice(0, 12);
      const rawTags = tags !== undefined
        ? (Array.isArray(tags)
          ? tags
          : typeof tags === 'string'
            ? tags.split(/[\s,，、/|#]+/)
            : [])
        : (Array.isArray(prev.tags) ? prev.tags : []);
      const cleanTags = [];
      for (const t of rawTags) {
        const c = String(t || '').replace(/^#+/, '').trim().slice(0, 16);
        if (c && !cleanTags.includes(c)) cleanTags.push(c);
        if (cleanTags.length >= 6) break;
      }
      const cleanDesc = visualDesc !== undefined
        ? String(visualDesc || '').trim().slice(0, 120)
        : String(prev.visualDesc || '').trim().slice(0, 120);
      const cleanHook = visualHook !== undefined
        ? String(visualHook || '').trim().slice(0, 60)
        : String(prev.visualHook || '').trim().slice(0, 60);
      const cleanIdxAt = indexedAt !== undefined
        ? String(indexedAt || '').trim()
        : String(prev.indexedAt || (cleanDesc ? nowIso() : '')).trim();
      if (!cleanRole && cleanTags.length === 0 && !cleanDesc && !cleanHook) {
        delete nextMap[key];
      } else {
        nextMap[key] = {
          role: cleanRole,
          tags: cleanTags,
          ...(cleanDesc ? { visualDesc: cleanDesc } : {}),
          ...(cleanHook ? { visualHook: cleanHook } : {}),
          ...(cleanIdxAt ? { indexedAt: cleanIdxAt } : {}),
        };
      }
      profile.imageMeta = normalizeImageMeta(nextMap, {});
      profile.updatedAt = nowIso();
      return { profileId: profile.id, filename: key, imageMeta: profile.imageMeta };
    });
  }

  function batchSaveVisionIndex({ profileImages = [], sceneItems = [] } = {}) {
    return store.mutate((state) => {
      let updatedProfiles = 0;
      let updatedScenes = 0;
      const ts = nowIso();
      for (const entry of (Array.isArray(profileImages) ? profileImages : [])) {
        if (!entry || !entry.profileId || !entry.filename) continue;
        const prof = findProfile(state, entry.profileId);
        if (!prof) continue;
        const key = String(entry.filename).trim();
        const prev = (prof.imageMeta && prof.imageMeta[key]) ? prof.imageMeta[key] : {};
        const nextRole = entry.role !== undefined && String(entry.role).trim()
          ? String(entry.role).trim().slice(0, 12)
          : String(prev.role || '').trim();
        const rawTags = Array.isArray(entry.tags)
          ? entry.tags
          : typeof entry.tags === 'string'
            ? entry.tags.split(/[\s,，、/|#]+/)
            : (Array.isArray(prev.tags) ? prev.tags : []);
        const nextTags = [...new Set(rawTags.map((x) => String(x || '').replace(/^#+/, '').trim().slice(0, 16)).filter(Boolean))].slice(0, 6);
        const nextDesc = String(entry.visualDesc ?? prev.visualDesc ?? '').trim().slice(0, 120);
        const nextHook = String(entry.visualHook ?? prev.visualHook ?? '').trim().slice(0, 60);
        prof.imageMeta = normalizeImageMeta({
          ...(prof.imageMeta || {}),
          [key]: { role: nextRole, tags: nextTags, visualDesc: nextDesc, visualHook: nextHook, indexedAt: ts },
        }, {});
        prof.updatedAt = ts;
        updatedProfiles += 1;
      }
      const lib = ensureSceneLibrary(state);
      for (const entry of (Array.isArray(sceneItems) ? sceneItems : [])) {
        if (!entry) continue;
        const idx = entry.id
          ? lib.findIndex((it) => it && it.id === entry.id)
          : (entry.image ? lib.findIndex((it) => it && it.image === entry.image) : -1);
        if (idx < 0) continue;
        const prev = lib[idx];
        const nextName = entry.name && String(entry.name).trim()
          ? String(entry.name).trim().slice(0, 48)
          : prev.name;
        const nextSpace = entry.spaceType && String(entry.spaceType).trim()
          ? String(entry.spaceType).trim().slice(0, 16)
          : prev.spaceType;
        const rawTags = Array.isArray(entry.audienceTags)
          ? entry.audienceTags
          : (Array.isArray(entry.tags) ? entry.tags : prev.audienceTags);
        lib[idx] = normalizeSceneLibraryItem({
          ...prev,
          name: nextName,
          spaceType: nextSpace,
          audienceTags: rawTags,
          visualDesc: String(entry.visualDesc ?? prev.visualDesc ?? '').trim().slice(0, 120),
          visualHook: String(entry.visualHook ?? prev.visualHook ?? '').trim().slice(0, 60),
          indexedAt: ts,
          updatedAt: ts,
        }, idx);
        updatedScenes += 1;
      }
      return { updatedProfiles, updatedScenes };
    });
  }

  function deleteSceneLibraryItem(id) {
    return store.mutate((state) => {
      const lib = ensureSceneLibrary(state);
      const idx = lib.findIndex((it) => it.id === id);
      if (idx < 0) return { deleted: false };
      const [removed] = lib.splice(idx, 1);
      return { deleted: true, item: removed };
    });
  }

  function ensureMediaMeta(state) {
    if (!state.mediaMeta || typeof state.mediaMeta !== 'object' || Array.isArray(state.mediaMeta)) {
      state.mediaMeta = {};
    }
    return state.mediaMeta;
  }

  function listMediaAssets(stateArg = null) {
    // 统一按启用平台裁剪读模型：停用抖音后不再把抖音图文/视频素材混入小红书素材列表
    const state = scopeStateByPlatforms(stateArg || store.read());
    const metaMap = ensureMediaMeta(state);
    const scopedProfileIds = new Set((state.baseProfiles || []).filter((p) => p && p.id).map((p) => p.id));
    const byKey = new Map();

    const makeMediaKey = (image, video) => String(video || image || '').trim();
    const makeMediaId = (key) => `med_${key.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const isMediaOnDisk = (img, vid) => Boolean(
      (vid && store.resolveVideoFile(vid))
      || (img && store.resolveMediaFile(img)),
    );

    const addItem = ({
      image = '',
      video = '',
      pvtZip = '',
      mediaType = 'image',
      title = '',
      tags = [],
      baseProfileId = '',
      sourceKind = 'upload',
      sourceId = '',
      sourceViralRefId = '',
      viewSide = '',
      slideIndex = undefined,
      createdAt = '',
    }) => {
      const cleanImg = String(image || '').trim();
      const cleanVid = String(video || '').trim();
      const cleanZip = String(pvtZip || '').trim();
      const key = makeMediaKey(cleanImg, cleanVid);
      if (!key) return;
      if (!isMediaOnDisk(cleanImg, cleanVid)) return;
      const id = makeMediaId(key);
      const override = metaMap[id] || metaMap[key] || null;
      if (override && override.deleted) return;
      const prev = byKey.get(key);
      // Prefer 'live' over 'video' over 'image' when deduplicating same file
      const rank = { live: 3, video: 2, image: 1 };
      if (prev && (rank[prev.mediaType] || 0) >= (rank[mediaType] || 0)) {
        if (!prev.pvtZip && cleanZip) prev.pvtZip = cleanZip;
        if (!prev.image && cleanImg) prev.image = cleanImg;
        if (!prev.baseProfileId && baseProfileId) prev.baseProfileId = baseProfileId;
        if (!prev.sourceViralRefId && sourceViralRefId) prev.sourceViralRefId = String(sourceViralRefId).trim();
        if (!prev.viewSide && viewSide) prev.viewSide = String(viewSide).trim();
        if (prev.slideIndex === undefined && Number.isFinite(Number(slideIndex))) prev.slideIndex = Number(slideIndex);
        if (sourceKind === 'profile') prev.isProfileMedia = true;
        return;
      }
      const normTags = Array.isArray(override?.tags)
        ? override.tags.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 16)
        : [...new Set((Array.isArray(tags) ? tags : []).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 12);
      byKey.set(key, {
        id,
        key,
        mediaType: override?.mediaType || mediaType,
        image: cleanImg,
        video: cleanVid,
        pvtZip: cleanZip,
        title: String(override?.title || title || cleanVid || cleanImg).trim().slice(0, 60),
        tags: normTags,
        baseProfileId: String(override?.baseProfileId !== undefined ? override.baseProfileId : (baseProfileId || '')).trim(),
        sourceKind,
        isProfileMedia: sourceKind === 'profile',
        sourceId: String(sourceId || '').trim(),
        sourceViralRefId: String(override?.sourceViralRefId || sourceViralRefId || '').trim(),
        shootBatchId: String(override?.shootBatchId || '').trim(),
        sceneTag: String(override?.sceneTag || '').trim(),
        viewSide: String(override?.viewSide || viewSide || '').trim(),
        slideIndex: Number.isFinite(Number(slideIndex)) ? Number(slideIndex) : undefined,
        createdAt: String(createdAt || override?.updatedAt || '').trim(),
      });
    };

    // 1. Graphic notes (Live Photos first, then static images)
    for (const note of (state.graphicNotes || [])) {
      if (!note) continue;
      const liveArr = Array.isArray(note.liveMedia) ? note.liveMedia : [];
      const liveImgSet = new Set();
      for (let i = 0; i < liveArr.length; i += 1) {
        const lm = liveArr[i];
        if (!lm || (!lm.image && !lm.video)) continue;
        if (lm.image) liveImgSet.add(lm.image);
        addItem({
          image: lm.image || '',
          video: lm.video || '',
          pvtZip: lm.pvtZip || '',
          mediaType: (lm.video || lm.isLive) ? 'live' : 'image',
          title: `${note.title || '图文'} #${i + 1}`,
          tags: [lm.video ? '实况图' : '图文配图', ...(note.hashtags || []).slice(0, 3)],
          baseProfileId: note.baseProfileId || '',
          sourceKind: 'note',
          sourceId: note.id,
          sourceViralRefId: note.viralRefId || '',
          viewSide: lm.viewSide || '',
          slideIndex: Number.isFinite(Number(lm.slideIndex)) ? Number(lm.slideIndex) : i,
          createdAt: note.updatedAt || '',
        });
      }
      for (let i = 0; i < (note.images || []).length; i += 1) {
        const fn = note.images[i];
        if (!fn || liveImgSet.has(fn)) continue;
        addItem({
          image: fn,
          mediaType: 'image',
          title: `${note.title || '图文'} #${i + 1}`,
          tags: ['图文配图', ...(note.hashtags || []).slice(0, 3)],
          baseProfileId: note.baseProfileId || '',
          sourceKind: 'note',
          sourceId: note.id,
          sourceViralRefId: note.viralRefId || '',
          slideIndex: i,
          createdAt: note.updatedAt || '',
        });
      }
    }

    // 1.5 进行中/断点任务已落盘的实况单张（completedLiveSlides）：每完成 1 张即刻在素材库可见，无需苦等整批 3~4 张全完
    for (const tk of (state.tasks || [])) {
      if (!tk || tk.command !== 'generate_image') continue;
      const doneMap = tk.checkpoints && tk.checkpoints.completedLiveSlides;
      if (!doneMap || typeof doneMap !== 'object') continue;
      const tkPid = String(tk.contextRefs?.profileId || '').trim();
      if (tkPid && !scopedProfileIds.has(tkPid)) continue;
      const tkVrId = String(tk.contextRefs?.viralRefId || '').trim();
      const tkTitle = String(tk.contextRefs?.customTitle || tk.prompt || '实况素材').replace(/^自动驾驶[^：]*：/, '').trim().slice(0, 28);
      for (const [idxStr, sl] of Object.entries(doneMap)) {
        if (!sl || !sl.video) continue;
        const sIdx = Number.isFinite(Number(sl.slideIndex)) ? Number(sl.slideIndex) : Number(idxStr);
        addItem({
          image: sl.image || '',
          video: sl.video || '',
          pvtZip: sl.pvtZip || '',
          mediaType: 'live',
          title: `${tkTitle} #${Number.isFinite(sIdx) ? (sIdx + 1) : 1}`,
          tags: ['实况图'],
          baseProfileId: tkPid,
          sourceKind: 'note',
          sourceId: tk.taskId,
          sourceViralRefId: tkVrId,
          viewSide: sl.viewSide || '',
          slideIndex: Number.isFinite(sIdx) ? sIdx : undefined,
          createdAt: tk.updatedAt || tk.createdAt || '',
        });
      }
    }

    // 2. Short videos
    for (const sv of (state.shortVideos || [])) {
      if (!sv) continue;
      if (sv.videoFile) {
        addItem({
          image: sv.coverImage || '',
          video: sv.videoFile,
          mediaType: 'video',
          title: sv.title || sv.videoFile,
          tags: ['带货视频', sv.paradigm || ''].filter(Boolean),
          baseProfileId: sv.baseProfileId || '',
          sourceKind: 'video',
          sourceId: sv.id,
          createdAt: sv.updatedAt || '',
        });
      }
    }

    // 3. Base profiles (mainImages, mainVideo, imageSets)
    for (const bp of (state.baseProfiles || [])) {
      if (!bp) continue;
      if (bp.mainVideo) {
        addItem({
          image: bp.mainVideoCover || (bp.mainImages && bp.mainImages[0]) || '',
          video: bp.mainVideo,
          mediaType: 'video',
          title: `${bp.shortTitle || bp.title || '商品'} 主图视频`,
          tags: ['商品视频'],
          baseProfileId: bp.id,
          sourceKind: 'profile',
          sourceId: bp.id,
          createdAt: bp.updatedAt || '',
        });
      }
      const allSets = Array.isArray(bp.imageSets) && bp.imageSets.length > 0
        ? bp.imageSets
        : [{ mainImages: bp.mainImages || [], mainVideo: bp.mainVideo || '' }];
      for (const stItem of allSets) {
        if (!stItem) continue;
        if (stItem.mainVideo) {
          addItem({
            image: (stItem.mainImages && stItem.mainImages[0]) || '',
            video: stItem.mainVideo,
            mediaType: 'video',
            title: `${bp.shortTitle || bp.title || '商品'} 视频`,
            tags: ['商品视频'],
            baseProfileId: bp.id,
            sourceKind: 'profile',
            sourceId: bp.id,
            createdAt: bp.updatedAt || '',
          });
        }
        for (let i = 0; i < (stItem.mainImages || []).length; i += 1) {
          const fn = stItem.mainImages[i];
          if (!fn) continue;
          const imgMetaRole = bp.imageMeta && bp.imageMeta[fn] && bp.imageMeta[fn].role;
          addItem({
            image: fn,
            mediaType: 'image',
            title: `${bp.shortTitle || bp.title || '商品'} 主图${i + 1}`,
            tags: ['商品主图', imgMetaRole || ''].filter(Boolean),
            baseProfileId: bp.id,
            sourceKind: 'profile',
            sourceId: bp.id,
            createdAt: bp.updatedAt || '',
          });
        }
      }
    }

    // 4. Shared scene library
    for (const sc of (state.sceneLibrary || [])) {
      if (!sc || !sc.image) continue;
      addItem({
        image: sc.image,
        mediaType: 'image',
        title: sc.scene || sc.image,
        tags: [sc.assetKind === 'pain' ? '痛点图' : (sc.assetKind === 'hand' ? '手模参考' : '场景图'), ...(sc.tags || []).slice(0, 3)],
        baseProfileId: sc.baseProfileId || '',
        sourceKind: 'scene',
        sourceId: sc.id,
        createdAt: sc.createdAt || sc.updatedAt || '',
      });
    }

    // 5. Viral cases
    for (const vr of (state.viralRefs || [])) {
      if (!vr) continue;
      const liveArr = Array.isArray(vr.liveMedia) ? vr.liveMedia : [];
      const seenVrImg = new Set();
      for (let i = 0; i < liveArr.length; i += 1) {
        const lm = liveArr[i];
        if (!lm || (!lm.image && !lm.video)) continue;
        if (lm.image) seenVrImg.add(lm.image);
        addItem({
          image: lm.image || '',
          video: lm.video || '',
          pvtZip: lm.pvtZip || '',
          mediaType: (lm.video || lm.isLive) ? 'live' : 'image',
          title: `${vr.title || '案例'} #${i + 1}`,
          tags: [lm.video ? '案例实况' : '案例图', vr.platform === 'douyin' ? '抖音' : (vr.platform === 'xiaohongshu' ? '小红书' : '')].filter(Boolean),
          baseProfileId: '',
          sourceKind: 'case',
          sourceId: vr.id,
          createdAt: vr.createdAt || '',
        });
      }
      for (let i = 0; i < (vr.images || []).length; i += 1) {
        const fn = vr.images[i];
        if (!fn || seenVrImg.has(fn)) continue;
        addItem({
          image: fn,
          mediaType: 'image',
          title: `${vr.title || '案例'} #${i + 1}`,
          tags: ['案例图', vr.platform === 'douyin' ? '抖音' : (vr.platform === 'xiaohongshu' ? '小红书' : '')].filter(Boolean),
          baseProfileId: '',
          sourceKind: 'case',
          sourceId: vr.id,
          createdAt: vr.createdAt || '',
        });
      }
    }

    // 6. Standalone uploaded assets recorded in mediaMeta
    for (const [mId, meta] of Object.entries(metaMap)) {
      if (!meta || meta.deleted) continue;
      if (!meta.image && !meta.video) continue;
      // 归属已停用平台/已删除商品的素材不进入当前平台读模型；无归属的共享上传素材保留
      if (meta.baseProfileId && !scopedProfileIds.has(meta.baseProfileId)) continue;
      addItem({
        image: meta.image || '',
        video: meta.video || '',
        pvtZip: meta.pvtZip || '',
        mediaType: meta.mediaType || (meta.video ? 'video' : 'image'),
        title: meta.title || meta.video || meta.image,
        tags: Array.isArray(meta.tags) ? meta.tags : ['素材'],
        baseProfileId: meta.baseProfileId || '',
        sourceKind: 'upload',
        sourceId: mId,
        createdAt: meta.updatedAt || '',
      });
    }

    // 去重合并：若某张商品主图静态图片已是用户导入的 Live 实况素材（sourceKind === 'upload' 或 mediaMeta 中登记为 live）的封面图
    // （即使该 Live 已被组装进图文导致 Step 1 将 sourceKind 标为 'note'，仍通过 metaMap 识别为导入实况），
    // 不再在素材库额外展示一条重复的静态“商品主图”，只保留完整 Live 素材并继承其商品主图标记。
    const uploadLiveByCoverImage = new Map();
    for (const item of byKey.values()) {
      const isImportedLive = item && item.mediaType === 'live' && item.image && (
        item.sourceKind === 'upload'
        || Boolean(metaMap[item.id] && metaMap[item.id].mediaType === 'live')
      );
      if (isImportedLive && !uploadLiveByCoverImage.has(item.image)) {
        uploadLiveByCoverImage.set(item.image, item);
      }
    }
    if (uploadLiveByCoverImage.size > 0) {
      for (const [k, item] of [...byKey.entries()]) {
        if (!item || item.mediaType !== 'image' || item.video || !item.image) continue;
        const ownerLive = uploadLiveByCoverImage.get(item.image);
        if (!ownerLive || ownerLive === item) continue;
        if (item.isProfileMedia) ownerLive.isProfileMedia = true;
        if (!ownerLive.baseProfileId && item.baseProfileId) ownerLive.baseProfileId = item.baseProfileId;
        byKey.delete(k);
      }
    }

    // Compute asset-level RSI metrics from graphicNotes & raceMetrics (Live-First RSI feedback)
    const metricByNoteId = new Map();
    for (const rm of (state.raceMetrics || [])) {
      if (!rm || rm.contentType !== 'note') continue;
      // 真实赛马记录用 noteId；兼容旧测试/历史数据的 productId 字段
      const nid = String(rm.noteId || rm.productId || '').trim();
      if (!nid) continue;
      const reachInfo = resolveMetricReach(rm);
      const prevM = metricByNoteId.get(nid) || {
        exposure: 0, browse: 0, reach: 0, orders: 0, likes: 0, saves: 0, comments: 0, shares: 0,
      };
      prevM.exposure = Math.max(prevM.exposure, Number(rm.exposure || 0));
      prevM.browse = Math.max(prevM.browse, Number(rm.browse || 0));
      prevM.reach = Math.max(prevM.reach, reachInfo.reach);
      prevM.orders = Math.max(prevM.orders, Number(rm.orders || 0));
      prevM.likes = Math.max(prevM.likes, Number(rm.likes || 0));
      prevM.saves = Math.max(prevM.saves, Number(rm.saves || 0));
      prevM.comments = Math.max(prevM.comments, Number(rm.comments || 0));
      prevM.shares = Math.max(prevM.shares, Number(rm.shares || 0));
      metricByNoteId.set(nid, prevM);
    }

    const usageByFile = new Map();
    const recordUsage = (fileKey, noteMetric, isCover) => {
      const k = String(fileKey || '').trim();
      if (!k) return;
      const cur = usageByFile.get(k) || {
        usedCount: 0, coverCount: 0, totalExposure: 0, totalBrowse: 0, totalReach: 0,
        totalOrders: 0, totalLikes: 0, totalSaves: 0, totalComments: 0, totalShares: 0,
      };
      cur.usedCount += 1;
      if (isCover) cur.coverCount += 1;
      if (noteMetric) {
        cur.totalExposure += Number(noteMetric.exposure || 0);
        cur.totalBrowse += Number(noteMetric.browse || 0);
        cur.totalReach += Number(noteMetric.reach || 0);
        cur.totalOrders += Number(noteMetric.orders || 0);
        cur.totalLikes += Number(noteMetric.likes || 0);
        cur.totalSaves += Number(noteMetric.saves || 0);
        cur.totalComments += Number(noteMetric.comments || 0);
        cur.totalShares += Number(noteMetric.shares || 0);
      }
      usageByFile.set(k, cur);
    };

    // 仅统计「已发布 / 待认领 / 仍在待发布队列中」的图文占用；用户点 × 移出待发布的未发布旧草稿自动释放实况素材（usedCount 归 0），便于自动驾驶重新组装
    const activeQueueNoteIds = new Set(
      (state.queue || [])
        .filter((q) => q && q.noteId && q.status !== 'removed' && q.status !== 'cancelled')
        .map((q) => String(q.noteId)),
    );
    for (const note of (state.graphicNotes || [])) {
      if (!note || note.assetOnly) continue;
      const isOccupied = note.publishStatus === 'published'
        || note.publishStatus === 'pending_claim'
        || activeQueueNoteIds.has(String(note.id || ''));
      if (!isOccupied) continue;
      const nm = metricByNoteId.get(note.id) || null;
      const liveArr = Array.isArray(note.liveMedia) ? note.liveMedia : [];
      const seenInNote = new Set();
      liveArr.forEach((lm, idx) => {
        if (!lm) return;
        const k = String(lm.video || lm.image || '').trim();
        if (k && !seenInNote.has(k)) {
          seenInNote.add(k);
          recordUsage(k, nm, idx === 0);
        }
      });
      (note.images || []).forEach((img, idx) => {
        const k = String(img || '').trim();
        if (k && !seenInNote.has(k)) {
          seenInNote.add(k);
          recordUsage(k, nm, idx === 0 && liveArr.length === 0);
        }
      });
    }

    const nowMs = Date.now();
    return [...byKey.values()].map((item) => {
      const u = usageByFile.get(item.key) || usageByFile.get(item.video) || usageByFile.get(item.image) || null;
      const usedCount = u ? u.usedCount : 0;
      const coverCount = u ? u.coverCount : 0;
      const totalExposure = u ? u.totalExposure : 0;
      const totalBrowse = u ? u.totalBrowse : 0;
      const totalReach = u ? u.totalReach : Math.max(totalExposure, totalBrowse);
      const totalOrders = u ? u.totalOrders : 0;
      const totalLikes = u ? u.totalLikes : 0;
      const totalSaves = u ? u.totalSaves : 0;
      const totalComments = u ? u.totalComments : 0;
      const totalShares = u ? u.totalShares : 0;
      const totalEngagement = totalLikes + totalSaves + totalComments + totalShares;
      const ageDays = item.createdAt ? Math.max(0, (nowMs - Date.parse(item.createdAt)) / 86400000) : 0;
      let rsiStatus = 'new';
      // 统一按有效触达 + 互动/出单口径判定赢家素材（小红书 browse 观看代理同样计入 totalReach）
      if (totalOrders > 0 || totalReach >= 1000 || totalEngagement >= 20) {
        rsiStatus = 'winner';
      } else if (usedCount > 0 && ageDays >= 3 && totalReach === 0 && totalOrders === 0 && totalEngagement === 0) {
        rsiStatus = 'eliminated';
      }
      return {
        ...item,
        usedCount,
        coverCount,
        totalExposure,
        totalBrowse,
        totalReach,
        totalOrders,
        totalLikes,
        totalSaves,
        totalComments,
        totalShares,
        totalEngagement,
        rsiStatus,
      };
    }).sort((a, b) => {
      const rankRsi = { winner: 2, new: 1, eliminated: 0 };
      const ra = rankRsi[a.rsiStatus] ?? 1;
      const rb = rankRsi[b.rsiStatus] ?? 1;
      if (ra !== rb) return rb - ra;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
  }

  function updateMediaAssetMeta({ id = '', tags, baseProfileId, title, image, video, pvtZip, mediaType, shootBatchId, sceneTag, viewSide, deleted } = {}) {
    const cleanId = String(id || '').trim() || ((video || image) ? `med_${String(video || image).trim().replace(/[^a-zA-Z0-9._-]/g, '_')}` : '');
    if (!cleanId) throw new GuardError('MISSING_REQUIRED_FIELD', '缺少素材 ID');
    return store.mutate((state) => {
      const metaMap = ensureMediaMeta(state);
      const prev = metaMap[cleanId] || {};
      const next = { ...prev, updatedAt: nowIso() };
      if (tags !== undefined) {
        const rawArr = Array.isArray(tags) ? tags : String(tags || '').split(/[\s,，、#]+/);
        next.tags = [...new Set(rawArr.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 16);
      }
      if (baseProfileId !== undefined) next.baseProfileId = String(baseProfileId || '').trim();
      if (title !== undefined) next.title = String(title || '').trim().slice(0, 60);
      if (image !== undefined) next.image = String(image || '').trim();
      if (video !== undefined) next.video = String(video || '').trim();
      if (pvtZip !== undefined) next.pvtZip = String(pvtZip || '').trim();
      if (mediaType !== undefined) next.mediaType = String(mediaType || '').trim();
      if (shootBatchId !== undefined) next.shootBatchId = String(shootBatchId || '').trim();
      if (sceneTag !== undefined) next.sceneTag = String(sceneTag || '').trim();
      if (viewSide !== undefined) next.viewSide = String(viewSide || '').trim();
      if (deleted !== undefined) next.deleted = Boolean(deleted);
      metaMap[cleanId] = next;
      const updatedItem = listMediaAssets(state).find((x) => x.id === cleanId) || { id: cleanId, ...next };
      return { ok: true, item: updatedItem };
    });
  }

  function deleteMediaAssets({ ids = [] } = {}) {
    const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (cleanIds.length === 0) throw new GuardError('MISSING_REQUIRED_FIELD', '请至少选择 1 个要删除的素材');
    return store.mutate((state) => {
      const metaMap = ensureMediaMeta(state);
      for (const id of cleanIds) {
        metaMap[id] = { ...(metaMap[id] || {}), deleted: true, updatedAt: nowIso() };
      }
      return { ok: true, deletedCount: cleanIds.length, deletedIds: cleanIds };
    });
  }

  function exportMediaAssets({ ids = [], targetDir = '' } = {}) {
    const rawDir = String(targetDir || '').trim();
    if (!rawDir) throw new GuardError('MISSING_REQUIRED_FIELD', '请选择或填写导出目标文件夹');
    const resolvedDir = path.resolve(rawDir.startsWith('~') ? path.join(os.homedir(), rawDir.slice(1)) : rawDir);
    const idSet = new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean));
    if (idSet.size === 0) throw new GuardError('MISSING_REQUIRED_FIELD', '请至少勾选 1 个要导出的素材');
    const allItems = listMediaAssets();
    const picked = allItems.filter((it) => idSet.has(it.id));
    if (picked.length === 0) throw new GuardError('NOT_FOUND', '未找到勾选的素材文件');

    fs.mkdirSync(resolvedDir, { recursive: true });
    const exportedFiles = [];
    const copySafe = (srcPath, preferredName) => {
      if (!srcPath || !fs.existsSync(srcPath)) return null;
      const base = path.basename(preferredName || srcPath);
      const ext = path.extname(base);
      const stem = base.slice(0, base.length - ext.length);
      let dest = path.join(resolvedDir, base);
      let n = 1;
      while (fs.existsSync(dest)) {
        dest = path.join(resolvedDir, `${stem}_${n}${ext}`);
        n += 1;
      }
      fs.copyFileSync(srcPath, dest);
      exportedFiles.push(path.basename(dest));
      return dest;
    };

    for (const it of picked) {
      if (it.mediaType === 'live') {
        let unpackedPvt = false;
        if (it.pvtZip) {
          const zipPath = path.join(store.uploadsDir, path.basename(it.pvtZip));
          if (fs.existsSync(zipPath)) {
            try {
              execFileSync('/usr/bin/unzip', ['-o', '-q', zipPath, '-d', resolvedDir], { timeout: 20000, stdio: 'ignore' });
              const pvtName = path.basename(it.pvtZip).replace(/\.zip$/i, '');
              if (fs.existsSync(path.join(resolvedDir, pvtName))) {
                exportedFiles.push(pvtName);
                unpackedPvt = true;
              }
            } catch {}
          }
        }
        if (!unpackedPvt) {
          if (it.pvtZip) {
            const zipPath = path.join(store.uploadsDir, path.basename(it.pvtZip));
            if (fs.existsSync(zipPath)) copySafe(zipPath, it.pvtZip);
          }
          if (it.video) copySafe(store.resolveVideoFile(it.video), it.video);
          if (it.image) copySafe(store.resolveMediaFile(it.image), it.image);
        }
      } else if (it.mediaType === 'video') {
        if (it.video) copySafe(store.resolveVideoFile(it.video), it.video);
      } else if (it.image) {
        copySafe(store.resolveMediaFile(it.image), it.image);
      }
    }

    return {
      ok: true,
      targetDir: resolvedDir,
      exportedItems: picked.length,
      exportedFiles,
    };
  }

  function runLocalLiveSwiftTool(cliArgs, timeoutMs = 45000) {
    const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const swiftSrc = path.join(pluginRoot, 'scripts', 'local-live-photo.swift');
    const binPath = path.join(store.dataDir || path.dirname(store.uploadsDir), '.local-live-photo-bin');
    let useBin = false;
    try {
      const srcMtime = fs.statSync(swiftSrc).mtimeMs;
      const binMtime = fs.existsSync(binPath) ? fs.statSync(binPath).mtimeMs : 0;
      if (binMtime < srcMtime) {
        execFileSync('swiftc', ['-O', swiftSrc, '-o', binPath], { timeout: 30000, stdio: 'ignore' });
      }
      useBin = fs.existsSync(binPath);
    } catch {}
    const cmd = useBin ? binPath : 'swift';
    const args = useBin ? cliArgs : [swiftSrc, ...cliArgs];
    const out = execFileSync(cmd, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    const lastLine = String(out || '').trim().split('\n').filter(Boolean).pop() || '{}';
    const parsed = JSON.parse(lastLine);
    if (!parsed || parsed.ok === false) {
      throw new GuardError('LOCAL_MEDIA_ERROR', parsed?.reason || '本地媒体处理失败');
    }
    return parsed;
  }

  function ensureCoverForVideo(videoFile) {
    const vidPath = store.resolveVideoFile(videoFile);
    if (!vidPath) return '';
    const coverName = `cover_${path.basename(videoFile, path.extname(videoFile))}_${Date.now().toString(36)}.jpg`;
    const coverPath = path.join(store.uploadsDir, coverName);
    try {
      runLocalLiveSwiftTool(['--extract-cover', vidPath, coverPath], 25000);
      if (fs.existsSync(coverPath)) return coverName;
    } catch {}
    return '';
  }

  // 0-Credit Assembly #1: Assemble selected Live/Image assets -> GraphicNote in 发布台
  // ── 17c. Batch-imported media -> Edit Main Video Agent Task & Template Product Card Assembly ──
  // 确定性视频剪辑/运镜/调色/原创配乐/loudnorm 已下沉至 scripts/build-product-main-video.py，
  // 0 鉴权商品卡落库已下沉至 scripts/assemble-product-card-cli.mjs；
  // Agent 仅负责视觉审片（判图片视角、挑稳定区间与主体中心、验收 2fps 拼图），全程 ~8 步 2~3 分钟完成。

  function classifyProductSlotRole(item, explicitRole = '') {
    const raw = String(explicitRole || '').trim().toLowerCase();
    if (raw === 'bare' || raw === 'bare_case' || raw === '裸壳' || raw === '裸壳图') return { rank: 5, roleLabel: '裸壳图' };
    if (raw === 'back' || raw === '背面' || raw === '上机背面') return { rank: 0, roleLabel: '上机背面' };
    if (raw === 'side_volume' || raw === 'volume_side' || raw === 'left_side' || raw === '音量键侧面' || raw === '左侧') return { rank: 1, roleLabel: '音量键侧面' };
    if (raw === 'side_camera' || raw === 'camera_side' || raw === 'side_power' || raw === 'right_side' || raw === '相机键侧面' || raw === '电源键侧面' || raw === '右侧') return { rank: 2, roleLabel: '相机键侧面' };
    if (raw === 'side' || raw === '侧面') return { rank: 1, roleLabel: '音量键侧面', genericSide: true };
    if (raw === 'bottom' || raw === '底部' || raw === '底部孔位') return { rank: 3, roleLabel: '底部孔位' };
    if (raw === 'front' || raw === 'front_screen' || raw === '正面' || raw === '上机正面') return { rank: 4, roleLabel: '上机正面' };

    const desc = [
      item?.title || '',
      item?.viewSide || '',
      Array.isArray(item?.tags) ? item.tags.join(' ') : '',
      item?.image || '',
    ].join(' ');
    if (/裸壳|单壳|空壳|裸机壳|白底|bare/i.test(desc)) return { rank: 5, roleLabel: '裸壳图' };
    if (/音量键|静音键|左侧|side_volume|volume_side/i.test(desc)) return { rank: 1, roleLabel: '音量键侧面' };
    if (/相机键|拍照键|电源键|右侧|side_camera|camera_side|side_power/i.test(desc)) return { rank: 2, roleLabel: '相机键侧面' };
    if (/侧面|侧边|按键|边框|side/i.test(desc)) return { rank: 1, roleLabel: '音量键侧面', genericSide: true };
    if (/底部|底口|充电口|扬声器|孔位|bottom/i.test(desc)) return { rank: 3, roleLabel: '底部孔位' };
    if (/正面|亮屏|锁屏|屏幕|front/i.test(desc)) return { rank: 4, roleLabel: '上机正面' };
    if (/背面|后背|镜头|back|rear/i.test(desc)) return { rank: 0, roleLabel: '上机背面' };
    return { rank: 4, roleLabel: '' };
  }

  function displayWidthUnits(str = '') {
    let units = 0;
    for (const ch of Array.from(String(str || ''))) {
      units += /[\u0000-\u00ff]/.test(ch) ? 1 : 2;
    }
    return units;
  }

  function truncateDisplayUnits(str = '', maxUnits = 58) {
    let out = '';
    let units = 0;
    for (const ch of Array.from(String(str || ''))) {
      const w = /[\u0000-\u00ff]/.test(ch) ? 1 : 2;
      if (units + w > maxUnits) break;
      out += ch;
      units += w;
    }
    return out.trim();
  }

  // 基于精准分层标签按「颜色 + 产品 + 适用机型 + 风格 + 人群/次机型 + 材质工艺 + 款式」紧凑拼装商品标题（≤60 字符单位）
  // 示例：勃艮第红手机壳适用苹果18promax高级感17PM软边硬背透明壳
  function buildProductTitleFromTags(tags = [], tpl = null) {
    const cleanTags = [...new Set(
      (Array.isArray(tags) ? tags : [])
        .map((t) => String(t || '').replace(/^#+/, '').trim())
        .filter((t) => t.length >= 2 && !/^(产品图|实拍图|实拍|好物分享|实况图|素材)$/.test(t)),
    )];
    const isModelRe = /(?:iphone|苹果)\s*\d{2}/i;
    const isStyleRe = /(高级感|极简风|极简|小众|气质|ins风|通勤|百搭|轻奢|纯欲|复古|温柔|甜酷)/i;
    const isAudienceRe = /(女款|女生|女士|男士|男女|情侣|学生|通勤女)/i;
    const isShellStyleRe = /(透明壳|全包壳|磨砂壳|硅胶壳|保护套|硬壳|软壳|磁吸壳|镜面壳|素皮壳|手机壳)/;
    const isColorRe = /(勃艮第红|勃艮第|酒红色|酒红|透黑|冰川蓝|奶油白|高级灰|曜石黑|远峰蓝|深空灰|暗夜紫|樱花粉|抹茶绿|焦糖棕|奶咖|玫瑰金|红|黑|白|粉|蓝|紫|绿|棕|灰|银|金)/;

    // 1. 颜色（优先主色词，排除含「透明壳」这类款式复合词中的泛词）
    const colorTag = cleanTags.find((t) => !isModelRe.test(t) && !isShellStyleRe.test(t) && isColorRe.test(t))
      || (cleanTags.find((t) => !isModelRe.test(t) && isColorRe.test(t)) || '').replace(/手机壳|保护套|透明壳|软边|硬背|高透/g, '')
      || '';

    // 2. 适用主机型 + 次机型简写（如 17PM）
    const modelTags = cleanTags.filter((t) => isModelRe.test(t));
    const rawPrimaryModel = modelTags[0]
      || (tpl?.specs?.[0]?.model ? String(tpl.specs[0].model) : '苹果18promax');
    const primaryModel = rawPrimaryModel
      .replace(/^适用/i, '')
      .replace(/手机壳|保护套/g, '')
      .replace(/\s+/g, '')
      .replace(/^iphone/i, '苹果')
      .replace(/promax/i, 'promax');
    const primaryGen = (primaryModel.match(/\d{2}/) || [])[0] || '';
    const specModels = Array.isArray(tpl?.specs)
      ? tpl.specs.map((sp) => String(sp?.model || '').replace(/\s+/g, '')).filter(Boolean)
      : [];
    const altSpecModel = specModels.find((m) => {
      const g = (m.match(/\d{2}/) || [])[0] || '';
      return g && primaryGen && g !== primaryGen;
    }) || '';
    const altModelShort = altSpecModel
      ? altSpecModel.replace(/^(?:iphone|苹果)/i, '').replace(/promax/i, 'PM').replace(/pro/i, 'Pro')
      : '';

    // 3. 风格
    const styleCandidates = [
      ...cleanTags.filter((t) => isStyleRe.test(t)),
      ...(Array.isArray(tpl?.styles) ? tpl.styles : []),
    ];
    const styleTag = styleCandidates.find((t) => /高级感/.test(t))
      || styleCandidates[0]
      || '高级感';

    // 4. 人群（优先人群标签，无则用次机型长尾如 17PM 补足搜索覆盖）
    const audienceTag = cleanTags.find((t) => isAudienceRe.test(t)) || altModelShort || '女款';

    // 5. 材质工艺 & 6. 款式
    const usedSet = new Set([colorTag, styleTag, audienceTag, ...modelTags].filter(Boolean));
    const remainTags = cleanTags.filter((t) => !usedSet.has(t) && !isModelRe.test(t));
    const shellTagRaw = remainTags.find((t) => isShellStyleRe.test(t)) || '';
    const craftTags = remainTags
      .filter((t) => t !== shellTagRaw && !isStyleRe.test(t) && !isAudienceRe.test(t))
      .map((t) => t.replace(/手机壳|保护套/g, '').trim())
      .filter((t) => t.length >= 2);
    // 若 shellTagRaw 本身是复合词（如「软边透明壳」），拆出前缀工艺「软边」+款式「透明壳」
    let shellStyleTag = shellTagRaw;
    if (/^(.{2,4})(透明壳|全包壳|磨砂壳|硅胶壳|保护套)$/.test(shellTagRaw)) {
      const m = shellTagRaw.match(/^(.{2,4})(透明壳|全包壳|磨砂壳|硅胶壳|保护套)$/);
      if (m[1] && !craftTags.includes(m[1])) craftTags.unshift(m[1]);
      shellStyleTag = m[2];
    } else if (shellStyleTag === '手机壳') {
      shellStyleTag = '';
    }
    if (!shellStyleTag) {
      shellStyleTag = craftTags.some((c) => /透明|高透/.test(c)) ? '透明壳' : '保护套';
    }

    // 按固定高转化顺序紧凑拼接（无多余空格，严格 ≤ 60 字符单位，整词边界绝不截断半个词）
    const maxTitleUnits = 60;
    const parts = [];
    const pushSeg = (seg) => {
      const s = String(seg || '').trim();
      if (!s) return false;
      const cur = parts.join('');
      if (cur.toLowerCase().includes(s.toLowerCase())) return false;
      if (displayWidthUnits(cur + s) > maxTitleUnits) return false;
      parts.push(s);
      return true;
    };

    // 预留末尾款式词空间（如「透明壳」= 6 units），确保款式词稳稳落位
    const reserveTailUnits = displayWidthUnits(shellStyleTag);
    const pushMidSeg = (seg) => {
      const s = String(seg || '').trim();
      if (!s) return false;
      const cur = parts.join('');
      if (cur.toLowerCase().includes(s.toLowerCase())) return false;
      if (displayWidthUnits(cur + s) + reserveTailUnits > maxTitleUnits) return false;
      parts.push(s);
      return true;
    };

    if (colorTag) pushMidSeg(colorTag);
    pushMidSeg('手机壳');
    pushMidSeg(`适用${primaryModel}`);
    if (styleTag) pushMidSeg(styleTag);
    if (audienceTag) pushMidSeg(audienceTag);
    for (const cr of craftTags.slice(0, 3)) pushMidSeg(cr);
    pushSeg(shellStyleTag);

    const built = parts.join('') || truncateDisplayUnits(`${colorTag || '极简'}手机壳适用${primaryModel}${styleTag}${shellStyleTag}`, maxTitleUnits);
    const shortParts = [colorTag, craftTags[0] || '', shellStyleTag].filter(Boolean);
    let shortTitle = shortParts.join('') || String(tpl?.shortTitle || '极简手机壳').replace(/(?:新品|副本)?\d+$/g, '').trim();
    if (!/壳|套/.test(shortTitle) && shortTitle.length <= 10) shortTitle = `${shortTitle}手机壳`;
    shortTitle = shortTitle.slice(0, 16);
    return { title: built, shortTitle };
  }

  function assembleProductCardFromMedia({
    ids = [],
    imageRoles = {},
    productTags = [],
    mainVideo = '',
    templateProfileId = '',
    title = '',
    taskId = '',
    autoPublishAfterAssemble = true,
  } = {}) {
    const state = store.read();
    const scoped = scopeStateByPlatforms(state);
    const allMedia = listMediaAssets(state);
    const idSet = new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean));
    const pickedMedia = allMedia.filter((m) => m && idSet.has(m.id));

    const tpl = (templateProfileId && (scoped.baseProfiles || []).find((p) => p && p.id === templateProfileId))
      || (scoped.baseProfiles || []).find((p) => p && p.isTemplate)
      || (scoped.baseProfiles || [])[0]
      || null;

    // 收集同批次全部图片并按「背面 → 侧面 → 底部 → 正面 → 其他 → 裸壳」严格排序
    const imgCandidates = [];
    const seenImg = new Set();
    const roleMap = (imageRoles && typeof imageRoles === 'object') ? imageRoles : {};
    for (const m of pickedMedia) {
      const fn = String(m.image || '').trim();
      if (!fn || seenImg.has(fn)) continue;
      seenImg.add(fn);
      const explicit = roleMap[fn] || roleMap[m.id] || '';
      const cls = classifyProductSlotRole(m, explicit);
      imgCandidates.push({ file: fn, rank: cls.rank, roleLabel: cls.roleLabel, genericSide: Boolean(cls.genericSide), origIdx: imgCandidates.length });
    }
    // 兼容调用方直接传入未入 mediaMeta 的文件名映射
    for (const [fn, rVal] of Object.entries(roleMap)) {
      const cleanFn = path.basename(String(fn || '').trim());
      if (!cleanFn || seenImg.has(cleanFn) || !store.resolveMediaFile(cleanFn)) continue;
      seenImg.add(cleanFn);
      const cls = classifyProductSlotRole({ image: cleanFn }, rVal);
      imgCandidates.push({ file: cleanFn, rank: cls.rank, roleLabel: cls.roleLabel, genericSide: Boolean(cls.genericSide), origIdx: imgCandidates.length });
    }

    // 若两张都仅泛标为 side，自动区分第 1 张「音量键侧面」与第 2 张「相机键侧面」
    let seenVolSide = imgCandidates.some((c) => c.roleLabel === '音量键侧面' && !c.genericSide);
    for (const c of imgCandidates) {
      if (c.genericSide) {
        if (!seenVolSide) {
          c.roleLabel = '音量键侧面';
          c.rank = 1;
          seenVolSide = true;
        } else {
          c.roleLabel = '相机键侧面';
          c.rank = 2;
        }
      }
    }
    imgCandidates.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.origIdx - b.origIdx));
    const sortedMainImages = imgCandidates.map((c) => c.file);
    const fallbackMains = (tpl && Array.isArray(tpl.mainImages) && tpl.mainImages.length > 0)
      ? tpl.mainImages.slice()
      : ['001.jpg'];
    const finalMainImages = sortedMainImages.length > 0 ? sortedMainImages : fallbackMains;

    // 裸壳图作为 SKU 默认图；若无裸壳图则回退主图首图
    const bareItem = imgCandidates.find((c) => c.rank === 5) || null;
    const skuDefaultImg = (bareItem && bareItem.file) || finalMainImages[0] || '001.jpg';
    const nextImageMeta = {};
    for (const c of imgCandidates) {
      if (c.roleLabel) {
        nextImageMeta[c.file] = {
          role: c.roleLabel,
          tags: c.rank === 5 ? ['裸壳图'] : [],
        };
      }
    }

    const cleanVideo = mainVideo ? path.basename(String(mainVideo).trim()) : '';
    const validVideo = cleanVideo && store.resolveVideoFile(cleanVideo) ? cleanVideo : '';
    const n = (state.baseProfiles || []).length + 1;

    // 精准分层标签：严禁把克隆模版的旧颜色（如勃艮第红）污染进新款商品（如透黑）的标签、标题与 SKU
    const colorWordRe = /(勃艮第酒红|勃艮第红|勃艮第|酒红色|酒红|透黑|冰川蓝|奶油白|高级灰|曜石黑|远峰蓝|深空灰|暗夜紫|樱花粉|抹茶绿|焦糖棕|奶咖|玫瑰金|红|黑|白|粉|蓝|紫|绿|棕|灰|银|金)/;
    const isModelWordRe = /(?:iphone|苹果)\s*\d{2}/i;
    const isShellOnlyRe = /^(?:手机壳|保护套|透明壳|软边透明壳|软边透明手机壳|全包壳|磨砂壳|硅胶壳)$/;
    const mediaSeedTags = pickedMedia
      .flatMap((m) => (Array.isArray(m?.tags) ? m.tags : []))
      .filter((t) => t && !/^(实拍|实况图|产品图|实拍图|好物分享|图文配图|商品视频|素材)$/.test(String(t).trim()));
    const tplModel = String((tpl?.specs && tpl.specs[0] && tpl.specs[0].model) || '').trim();
    const explicitProductTags = Array.isArray(productTags)
      ? productTags.map((t) => String(t || '').replace(/^#+/, '').trim()).filter(Boolean)
      : [];
    const ownSeedTags = [...explicitProductTags, ...mediaSeedTags];
    const ownColorTag = ownSeedTags.find((t) => !isModelWordRe.test(t) && !isShellOnlyRe.test(t) && colorWordRe.test(t)) || '';
    // 若新款已有显式标签或实拍颜色标签，剥离克隆模版的颜色标签且不再把模版旧标题灌入标签引擎
    const safeTplSellingPoints = (Array.isArray(tpl?.sellingPoints) ? tpl.sellingPoints : [])
      .filter((t) => !((ownColorTag || explicitProductTags.length > 0) && colorWordRe.test(String(t || ''))));
    const layeredProductTags = buildLayeredNoteHashtags({
      tags: ownSeedTags,
      phoneModel: tplModel || (ownColorTag ? '' : String(tpl?.title || '')),
      sellingPoints: safeTplSellingPoints,
      title: String(title || ((ownColorTag || explicitProductTags.length > 0) ? '' : (tpl?.title || ''))),
      negativeKeywords: state.negativeKeywords || [],
      minCount: 6,
      maxCount: 8,
    });
    const tagDerived = buildProductTitleFromTags(layeredProductTags, tpl);
    const nextTitle = String(title || '').trim() || tagDerived.title;
    const nextShort = tagDerived.shortTitle;
    // 优先使用新款实拍识别出的真实颜色词更新克隆出的 SKU 颜色名，严禁沿用老模版颜色
    const detectedColorTag = ownColorTag
      || layeredProductTags.find((t) => !isModelWordRe.test(t) && !isShellOnlyRe.test(t) && colorWordRe.test(t))
      || '';
    const detectedCraftTag = [...ownSeedTags, ...layeredProductTags]
      .find((t) => /(软边|高透|透明|磨砂|全包|防摔|电镀|轻薄)/.test(t) && t !== detectedColorTag && !colorWordRe.test(t))
      || '';
    const derivedSkuColor = detectedColorTag
      ? `${detectedColorTag}${detectedCraftTag && !detectedColorTag.includes(detectedCraftTag) ? detectedCraftTag : ''}`.slice(0, 16)
      : '';
    const clonedSpecs = (tpl && Array.isArray(tpl.specs) && tpl.specs.length > 0)
      ? tpl.specs.map((sp) => ({
        ...sp,
        color: derivedSkuColor || sp.color,
        skuCode: '',
        previewImg: skuDefaultImg,
      }))
      : [{ color: derivedSkuColor || '默认规格', model: 'iPhone 18 Pro Max', price: Math.max(19.9, Number(tpl?.minPrice || 15)), stock: 500, previewImg: skuDefaultImg }];

    const created = upsertProfile({
      cardType: '主卡',
      platform: tpl?.platform || '',
      isTemplate: false,
      publishStatus: 'unpublished',
      code: String(379012776055131380 + n),
      title: nextTitle,
      shortTitle: nextShort,
      category: tpl?.category || '3C数码配件 / 手机壳/保护套',
      brand: tpl?.brand || '通用',
      minPrice: Number(tpl?.minPrice || 15.0),
      mainImages: finalMainImages,
      detailImages: [],
      mainVideo: validVideo,
      mainVideoCover: validVideo ? (finalMainImages[0] || '') : '',
      imageMeta: nextImageMeta,
      sellingPoints: layeredProductTags,
      attributes: Array.isArray(tpl?.attributes) ? JSON.parse(JSON.stringify(tpl.attributes)) : [],
      styles: Array.isArray(tpl?.styles) && tpl.styles.length > 0 ? tpl.styles.slice() : ['极简风', '小众', '气质'],
      specs: clonedSpecs,
    });

    // 把本批次导入素材和剪辑好的主图视频一并绑定到新建商品卡，并更新关联 AgentTask 为完成
    store.mutate((st) => {
      const metaMap = ensureMediaMeta(st);
      for (const id of idSet) {
        metaMap[id] = { ...(metaMap[id] || {}), baseProfileId: created.id, updatedAt: nowIso() };
      }
      if (validVideo) {
        const vidId = `med_${validVideo.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        metaMap[vidId] = {
          ...(metaMap[vidId] || {}),
          image: finalMainImages[0] || '',
          video: validVideo,
          mediaType: 'video',
          title: `${created.shortTitle || '商品'} 主图视频`,
          baseProfileId: created.id,
          tags: ['主图视频', '剪辑成片'],
          updatedAt: nowIso(),
        };
      }
      if (taskId) {
        const tk = (st.tasks || []).find((t) => t && t.taskId === taskId);
        if (tk) {
          tk.status = 'done';
          tk.stepIndex = 4;
          tk.error = '';
          tk.resultSummary = `已剪辑主图视频并按默认模版组装商品卡「${created.shortTitle || created.title}」（${finalMainImages.length} 张主图）`;
          tk.resultLines = [{
            label: `${created.shortTitle || created.title}（${finalMainImages.length}张主图${validVideo ? ' + 主图视频' : ''}）`,
            status: '已组装商品卡',
            ok: true,
            profileId: created.id,
            newVideoFile: validVideo || '',
          }];
          tk.logs = Array.isArray(tk.logs) ? tk.logs : [];
          tk.logs.push({ ts: nowIso(), msg: `主图视频与同批 ${finalMainImages.length} 张主图已按「背面→侧面→底部→正面→裸壳」排序并组装为新商品卡（SKU图：${bareItem ? '裸壳图' : '首图'}）` });
          if (autoPublishAfterAssemble !== false) {
            tk.autoPublishPending = true;
            tk.autoPublishProfileId = created.id;
            tk.logs.push({ ts: nowIso(), msg: `已加入自动上架队列，即将自动上架新商品卡「${created.shortTitle || created.title}」…` });
          }
          tk.updatedAt = nowIso();
        }
      }
    });

    return { ok: true, profile: created, mainVideo: validVideo, mainImages: finalMainImages, skuImage: skuDefaultImg };
  }

  function prepareProductVideoEditTask({
    ids = [],
    templateProfileId = '',
    sceneTag = '',
    assembleNoteAfterCard = false,
    autoPublishAfterAssemble = true,
    apiBase = 'http://127.0.0.1:18799',
  } = {}) {
    const state = store.read();
    const scoped = scopeStateByPlatforms(state);
    const allMedia = listMediaAssets(state);
    const idSet = new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean));
    const picked = allMedia.filter((m) => m && idSet.has(m.id));
    const videoFiles = [];
    const imageFiles = [];
    for (const m of picked) {
      if (m.video) {
        const vp = store.resolveVideoFile(m.video);
        if (vp) videoFiles.push({ id: m.id, filename: m.video, absPath: vp, title: m.title || m.video });
      }
      if (m.image) {
        const ip = store.resolveMediaFile(m.image);
        if (ip) imageFiles.push({ id: m.id, filename: m.image, absPath: ip, title: m.title || m.image });
      }
    }
    const tpl = (templateProfileId && (scoped.baseProfiles || []).find((p) => p && p.id === templateProfileId))
      || (scoped.baseProfiles || []).find((p) => p && p.isTemplate)
      || (scoped.baseProfiles || [])[0]
      || null;

    const outputFilename = `prod_main_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}.mp4`;
    const outputAbsPath = path.join(store.uploadsDir, outputFilename);
    const taskId = makeId('tsk');
    const createdTask = store.mutate((st) => {
      const tk = {
        taskId,
        command: 'edit_product_video',
        status: 'running',
        runnerMode: 'agent_fallback',
        stepIndex: 0,
        prompt: `剪辑主图视频并按模版组装商品卡（${videoFiles.length} 段视频 · ${imageFiles.length} 张图片）`,
        contextRefs: {
          ids: [...idSet],
          templateProfileId: tpl?.id || '',
          outputFilename,
          sceneTag: String(sceneTag || '').trim(),
        },
        logs: [{ ts: nowIso(), msg: `已启动主图视频剪辑 Agent：${videoFiles.length} 段原始分镜视频 + ${imageFiles.length} 张同批图片，成片输出至 ${outputFilename}` }],
        resultLines: [],
        error: '',
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      st.tasks.unshift(tk);
      if (st.tasks.length > 80) st.tasks.length = 80;
      return tk;
    });

    const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const buildVideoScript = path.join(pluginRoot, 'scripts', 'build-product-main-video.py');
    const assembleCardCli = path.join(pluginRoot, 'scripts', 'assemble-product-card-cli.mjs');
    const workDir = `/tmp/${taskId}_edit`;
    const videoArgs = videoFiles.map((v) => `"${v.absPath}"`).join(' ');
    const rolePlaceholder = Object.fromEntries(imageFiles.map((im) => [im.filename, 'back|side_volume|side_camera|bottom|front|bare_case']));
    const productShortLabel = String(tpl?.shortTitle || tpl?.title || '新品手机壳').replace(/"/g, '').slice(0, 24);
    const taskLogFlags = `--task-id "${taskId}" --store-file "${store.dataFile}"`;
    const viralSamples = (scoped.viralRefs || [])
      .filter((v) => v && (v.title || v.body))
      .slice(0, 2)
      .map((v, idx) => `  ${idx + 1}. 标题：${String(v.title || '').slice(0, 28)} ｜ 正文参考：${String(v.body || '').replace(/\s+/g, ' ').slice(0, 90)}`);

    const agentPrompt = [
      '你是电商主图视频剪辑与小红书爆款文案助手。所有 ffmpeg、Ken Burns 运镜、固定调色、bt709 编码、48kHz 原创轻电子配乐与两遍 -14 LUFS 响度标准化已全部固化在确定性脚本中。',
      '**严格纪律**：全程自主执行不询问；**严禁自己手写或重写任何 ffmpeg / PIL / numpy 音频或视频脚本**，**严禁使用 `curl` 请求本地 HTTP 接口**；只用 4 步快速完成（约 1~2 分钟）。',
      '',
      '## 任务上下文',
      `- 任务 ID：\`${taskId}\``,
      `- 克隆来源商品：${tpl ? `「${tpl.shortTitle || tpl.title}」（ID: \`${tpl.id}\`，仅作为克隆模版，导入素材最终自动绑定到新建商品卡）` : '无（自动新建主卡）'}`,
      sceneTag ? `- 拍摄场景：${sceneTag}` : '',
      `- 原始分镜视频（共 ${videoFiles.length} 段，只读）：`,
      ...videoFiles.map((v, i) => `  ${i + 1}. \`${v.absPath}\`（${v.filename}）`),
      `- 同批图片（共 ${imageFiles.length} 张，只读）：`,
      ...imageFiles.map((im, i) => `  ${i + 1}. \`${im.absPath}\`（文件名键：\`${im.filename}\`）`),
      `- 成片唯一目标路径：\`${outputAbsPath}\``,
      `- 临时工作目录：\`${workDir}\``,
      ...(viralSamples.length > 0 ? ['- 爆款案例文案风格参考（只学活人情绪与节奏，严禁抄袭）：', ...viralSamples] : []),
      '',
      '## 4 步极速执行流程（按顺序做完即结束）',
      '',
      '### 第 1 步：并行读取图片，判别每张视角',
      `用读图工具一次性查看上面 ${imageFiles.length} 张图片，为每个文件名准确判定 1 个视角标签：\`back\`（上机背面/镜头面）/ \`side_volume\`（音量键侧面）/ \`side_camera\`（相机键与电源键侧面）/ \`bottom\`（底部孔位）/ \`front\`（上机正面亮屏）/ \`bare_case\`（裸壳空壳）。同时观察这款壳的真实颜色、材质纹理与视觉卖点，用于第 4 步写小红书爆款文案。`,
      '',
      '### 第 2 步：运行 probe 抽接触表，目测挑稳定区间并写 `plan.json`',
      '执行一次命令生成所有视频的 2fps / 5fps 接触表与元数据：',
      '```bash',
      `python3 "${buildVideoScript}" probe --videos ${videoArgs} --work-dir "${workDir}" ${taskLogFlags}`,
      '```',
      '查看返回的 `sheet2fps` 与 `sheet5fps` 拼图，按电商主图叙事顺序（开场最完整背面整机 → 结构/材质卖点 → 侧面按键 → 底部/细节特写 → 尾镜回到最完整主图拉远淡出；总镜头数 5~6 个，每镜 1 小节 64 帧 = 2.133s，可首尾复用同一段但相反运镜），为每镜挑出稳定无晃动/无甩手区间 `[start, end]`（掐头 0.05~0.15s，在甩动/翻转前 0.15s 收尾）与主体中心 `(cx, cy)`（如 `0.50, 0.48`），将剪辑方案写入 `' + `${workDir}/plan.json` + '`：',
      '```json',
      '{',
      `  "title": "${productShortLabel} 主图视频",`,
      '  "width": 1080, "height": 1440, "fps": 30, "barFrames": 64,',
      '  "shots": [',
      '    {"video": "<视频绝对路径>", "start": 0.12, "end": 2.30, "cx": 0.50, "cy": 0.48, "zoomStart": 1.00, "zoomEnd": 1.08}',
      '  ]',
      '}',
      '```',
      '（相邻镜头 `zoomStart` / `zoomEnd` 在 `1.00 ↔ 1.08` 之间推拉交替，尾镜拉远 `1.08 → 1.00`。）',
      '',
      '### 第 3 步：运行 render 一键出片并看 `verify_2fps.jpg` 验收',
      '```bash',
      `python3 "${buildVideoScript}" render --plan "${workDir}/plan.json" --output "${outputAbsPath}" --work-dir "${workDir}" ${taskLogFlags}`,
      '```',
      '查看脚本输出的 JSON（确认 `ok: true`、`lufs` 在 `-14.0 ± 0.6`、`truePeakDbfs <= -0.8`、`fileSizeMB` 合理）并读一眼 `' + `${workDir}/verify_2fps.jpg` + '` 确认首帧干净明亮无废帧、尾帧自然淡黑。若某镜头有明显废帧，仅修改 `plan.json` 对应 `start/end` 重跑一次 `render` 即可，禁止改脚本。',
      '',
      '### 第 4 步：生成商品分层标签 + 2 套小红书活人文案 + 调用 0 鉴权本地 CLI 落库',
      '基于你在第 1 步看到的商品真实颜色、材质、镜头框/按键结构与风格，填好以下 3 组字段：',
      '1. `productTags`（6~8 个精准分层商品标签：第1层适用机型如 `苹果18ProMax` + 第2层**实拍图真实色系**如 `透黑`/`勃艮第红`/`酒红色`（严禁照抄克隆模版的旧颜色） + 第3层材质结构如 `软边硬背`/`全包防摔`/`高透` + 第4层风格如 `高级感`/`简约干净`，**系统将自动基于这些标签生成商品标题与 SKU 颜色**）；',
      '2. `noteDrafts`（2 篇不同封面切角的实况图文：第 1 篇以「上机背面」为封面→聚焦上机配色/显白/贴合质感；第 2 篇以「裸壳图」为封面→聚焦裸壳材质/透度/镜头框做工，严禁封面与正文货不对板；默认 5 张配图且侧面仅保留相机键侧面）与 `videoDraft`（主图视频笔记），全部**严格遵守与自动驾驶完全一致的统一文案规范**（标题善用买点词/数字/反常识/轻互动，正文结尾可带半句低门槛提问拉评论，`videoDraft` 严禁写“往后翻/后面几张”等图文翻页词）：',
      buildUnifiedXhsCopyPromptGuide({ isVideoNote: false, customPrompt: state.copyPrompts?.liveNoteCopy || '' }),
      '将第 1 步判定的真实 `imageRoles`、`productTags` 与 `noteDrafts` / `videoDraft` 填入下面命令并执行（直接落库，无需 HTTP 鉴权）：',
      '```bash',
      `node "${assembleCardCli}" --json '${JSON.stringify({
        taskId,
        mainVideo: outputFilename,
        templateProfileId: tpl?.id || '',
        assembleNoteAfterCard: Boolean(assembleNoteAfterCard),
        assembleVideoNoteAfterCard: true,
        autoPublishAfterAssemble: autoPublishAfterAssemble !== false,
        ids: [...idSet],
        imageRoles: rolePlaceholder,
        productTags: ['<机型标签>', '<颜色标签>', '<材质结构标签>', '<风格标签>'],
        noteDrafts: [
          { title: '<上机背面封面·实况图文标题>', body: '<口语化极简正文25-65字>', hashtags: ['<精准标签1>', '<精准标签2>'] },
          { title: '<裸壳图封面·实况图文标题>', body: '<另一切角极简正文25-65字>', hashtags: ['<精准标签1>', '<精准标签2>'] },
        ],
        videoDraft: { title: '<主图视频笔记活人标题>', body: '<主图视频笔记极简正文25-65字>', hashtags: ['<精准标签1>', '<精准标签2>'] },
      })}' && rm -rf "${workDir}"`,
      '```',
      '确认输出 `"ok":true` 后，简短汇报成片规格（时长/分辨率/LUFS/大小）、新建商品卡 ID、实况图文与视频笔记 ID 即可结束。',
    ].filter(Boolean).join('\n');

    return {
      ok: true,
      hasVideos: videoFiles.length > 0,
      task: createdTask,
      agentPrompt,
      outputFilename,
      videoCount: videoFiles.length,
      imageCount: imageFiles.length,
    };
  }

  function assembleNoteFromMedia({ ids = [], profileId = '', noteType = '', title = '', body = '', hashtags = [] } = {}) {
    const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (cleanIds.length === 0) throw new GuardError('MISSING_REQUIRED_FIELD', '请至少勾选 1 个素材用于组装图文');
    const state = scopeStateByPlatforms(store.read());
    const allItems = listMediaAssets(state);
    const pickedRaw = cleanIds.map((id) => allItems.find((x) => x.id === id)).filter(Boolean).slice(0, 9);
    if (pickedRaw.length === 0) throw new GuardError('NOT_FOUND', '未找到勾选的素材');

    // 原创素材准入硬锁：严禁直接将外部对标案例原素材组装为待发图文，防侵权/搬运判重/货不对板
    const viralPicked = pickedRaw.filter((x) => x.sourceKind === 'case' || x.sourceKind === 'viral');
    if (viralPicked.length > 0) {
      throw new GuardError('INVALID_MEDIA_SOURCE', '禁止直接使用外部案例原素材组装图文，请先换产品复刻生成本品原创实况');
    }
    const picked = pickedRaw;

    // 只允许绑定当前启用平台内的有效商品档案；已删除/已下架/隐藏平台的旧 profileId 一律不采用
    const activeProfiles = (state.baseProfiles || []).filter((p) => (
      p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true
    ));
    const wantedProfileId = String(profileId || '').trim();
    let profile = wantedProfileId ? activeProfiles.find((p) => p.id === wantedProfileId) : null;
    if (!profile) {
      const assetProfileId = picked.find((x) => x.baseProfileId && activeProfiles.some((p) => p.id === x.baseProfileId))?.baseProfileId || '';
      profile = activeProfiles.find((p) => p.id === assetProfileId) || activeProfiles[0] || null;
    }
    if (!profile) throw new GuardError('NOT_FOUND', '当前启用平台暂无可用商品档案，无法组装图文');
    const resolvedProfileId = profile.id;
    // 货图一致硬锁：禁止把明确归属其他商品的素材混装到当前挂车商品图文
    const foreignAsset = picked.find((x) => x.baseProfileId && activeProfiles.some((p) => p.id === x.baseProfileId) && x.baseProfileId !== resolvedProfileId);
    if (foreignAsset) {
      throw new GuardError('PROFILE_MISMATCH', '所选素材归属其他商品，禁止与当前挂车商品混装，请选用本品原创素材');
    }
    // 关联商品已上架（具备小红书或抖店商品 ID）时，未显式指定 organic 则默认设为挂车 cart，打通成交闭环
    const mountProductId = String(profile.xhsProductId || profile.douyinProductId || '').trim();
    const explicitNoteType = String(noteType || '').trim().toLowerCase();
    const isCart = explicitNoteType === 'organic' ? false : Boolean(mountProductId);

    const images = [];
    const liveMedia = [];
    for (const it of picked) {
      let coverImg = it.image && store.resolveMediaFile(it.image) ? it.image : '';
      if (!coverImg && it.video) {
        coverImg = ensureCoverForVideo(it.video);
      }
      if (!coverImg && profile?.mainImages?.[0]) {
        coverImg = profile.mainImages[0];
      }
      if (coverImg) images.push(coverImg);
      if (it.video && store.resolveVideoFile(it.video)) {
        liveMedia.push({
          image: coverImg,
          video: it.video,
          pvtZip: it.pvtZip || '',
          isLive: true,
        });
      } else if (coverImg) {
        liveMedia.push({ image: coverImg, isLive: false });
      }
    }

    const cleanShort = String(profile?.shortTitle || profile?.title || '极简手机壳')
      .replace(/(?:新品|副本)?\d+$/g, '')
      .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
      .slice(0, 12) || '极简手机壳';
    const spList = Array.isArray(profile?.sellingPoints) ? profile.sellingPoints.filter(Boolean).slice(0, 3) : [];
    const finalTitle = Array.from(String(title || `原相机直出！这款${cleanShort}把质感拿捏住了`).trim()).slice(0, 20).join('');
    const finalBody = String(body || (
      `换完新壳忍不住多拍了几张实况✨\n\n`
      + `原相机直出完全不挑光线，${spList.join('、') || '边框贴合利落、上手轻薄不发滑'}，镜头和侧边按键孔位都很利落，日常拿在手里越看越耐看～\n\n`
      + (isCart ? '同款已经挂在下面啦，姐妹们按自己机型选就行👇' : '你们平时更喜欢这种干净耐看的壳，还是带图案的呀？')
    )).trim();
    const cleanedExplicitTags = Array.isArray(hashtags)
      ? hashtags.map((t) => String(t || '').replace(/^#+/, '').trim()).filter((t) => t && !/^(产品图|实拍图|实拍|好物分享|实况图|图文配图|商品视频|素材)$/.test(t))
      : [];
    const rawTags = cleanedExplicitTags.length >= 3
      ? cleanedExplicitTags.slice(0, 8)
      : buildLayeredNoteHashtags({
        tags: cleanedExplicitTags,
        phoneModel: String((profile?.specs && profile.specs[0] && profile.specs[0].model) || profile?.title || ''),
        sellingPoints: Array.isArray(profile?.sellingPoints) ? profile.sellingPoints : [],
        title: finalTitle,
        body: finalBody,
        minCount: 6,
        maxCount: 8,
      });

    const noteId = makeId('note');
    const hasLive = liveMedia.some((m) => m && m.isLive && m.video);
    const noteRecord = normalizeGraphicNote({
      id: noteId,
      platform: String(profile?.platform || '').trim(),
      baseProfileId: resolvedProfileId,
      noteType: isCart ? 'cart' : 'organic',
      douyinProductId: isCart ? String(profile?.douyinProductId || '') : '',
      title: finalTitle,
      body: finalBody,
      hashtags: rawTags,
      images,
      liveMedia,
      hasLivePhoto: hasLive,
      publishStatus: 'draft',
      updatedAt: nowIso(),
    });

    store.mutate((st) => {
      const notes = ensureGraphicNotes(st);
      notes.unshift(noteRecord);
      st.queue = st.queue || [];
      if (!st.queue.some((q) => q && q.contentType === 'note' && q.noteId === noteId)) {
        st.queue.unshift(normalizeQueueItem({
          id: makeId('q'),
          contentType: 'note',
          noteType: noteRecord.noteType,
          noteId,
          baseProfileId: resolvedProfileId,
          title: noteRecord.title,
          image: images[0] || '',
          hasLivePhoto: hasLive,
          publishStatus: 'ready',
          createdAt: nowIso(),
        }));
      }
    });

    return { ok: true, note: noteRecord, assetCount: picked.length, hasLivePhoto: hasLive };
  }

  // 将剪辑好的商品主图视频自动组装为 1 条待发布视频笔记（进入待发布队列，支持入相册直传 MP4 与扫码发）
  function assembleVideoNoteFromMainVideo({
    profileId = '',
    mainVideo = '',
    coverImage = '',
    noteType = '',
    title = '',
    body = '',
    hashtags = [],
  } = {}) {
    const cleanVid = path.basename(String(mainVideo || '').trim());
    if (!cleanVid || !store.resolveVideoFile(cleanVid)) {
      throw new GuardError('NOT_FOUND', '未找到可用的主图视频文件，无法组装视频笔记');
    }
    const state = scopeStateByPlatforms(store.read());
    const activeProfiles = (state.baseProfiles || []).filter((p) => (
      p && p.id && p.publishStatus !== 'delisted' && p.deleted !== true
    ));
    const profile = (profileId && activeProfiles.find((p) => p.id === profileId)) || activeProfiles[0] || null;
    if (!profile) throw new GuardError('NOT_FOUND', '当前启用平台暂无可用商品档案，无法组装视频笔记');

    let finalCover = coverImage && store.resolveMediaFile(coverImage) ? path.basename(coverImage) : '';
    if (!finalCover && profile.mainImages && profile.mainImages[0] && store.resolveMediaFile(profile.mainImages[0])) {
      finalCover = profile.mainImages[0];
    }
    if (!finalCover) {
      finalCover = ensureCoverForVideo(cleanVid) || '';
    }

    const mountProductId = String(profile.xhsProductId || profile.douyinProductId || '').trim();
    const explicitNoteType = String(noteType || '').trim().toLowerCase();
    const isCart = explicitNoteType === 'organic' ? false : Boolean(mountProductId);
    const cleanShort = String(profile.shortTitle || profile.title || '极简手机壳')
      .replace(/(?:新品|副本)?\d+$/g, '')
      .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
      .slice(0, 12) || '极简手机壳';
    const spList = Array.isArray(profile.sellingPoints) ? profile.sellingPoints.filter(Boolean).slice(0, 3) : [];
    const finalTitle = Array.from(String(title || `360°实拍！${cleanShort}细节真的经得起细看`).trim()).slice(0, 20).join('');
    const finalBody = String(body || (
      `直接上动态视频给你们看真实光泽和细节🎬\n\n`
      + `从背面镜头到侧边按键、底部开孔全角度转了一圈，${spList.join('、') || '手感贴合顺滑不顶膜'}，日常拿在手里高级感拉满✨\n\n`
      + (isCart ? '同款已放下方，按自己手机型号拍就行👇' : '这质感真的越看越上头，姐妹们打几分？')
    )).trim();
    const cleanedTags = Array.isArray(hashtags)
      ? hashtags.map((t) => String(t || '').replace(/^#+/, '').trim()).filter((t) => t && !/^(产品图|实拍图|实拍|好物分享|实况图|图文配图|商品视频|素材)$/.test(t))
      : [];
    const finalTags = cleanedTags.length >= 3
      ? cleanedTags.slice(0, 8)
      : buildLayeredNoteHashtags({
        tags: cleanedTags,
        phoneModel: String((profile?.specs && profile.specs[0] && profile.specs[0].model) || profile?.title || ''),
        sellingPoints: Array.isArray(profile?.sellingPoints) ? profile.sellingPoints : [],
        title: finalTitle,
        body: finalBody,
        minCount: 6,
        maxCount: 8,
      });

    const noteId = makeId('note');
    const noteRecord = normalizeGraphicNote({
      id: noteId,
      platform: String(profile.platform || '').trim(),
      baseProfileId: profile.id,
      noteType: isCart ? 'cart' : 'organic',
      douyinProductId: isCart ? String(profile.douyinProductId || '') : '',
      paradigm: '主图视频笔记',
      title: finalTitle,
      body: finalBody,
      hashtags: finalTags,
      images: finalCover ? [finalCover] : [],
      liveMedia: [{
        image: finalCover,
        video: cleanVid,
        pvtZip: '',
        isLive: false,
      }],
      hasLivePhoto: false,
      publishStatus: 'draft',
      updatedAt: nowIso(),
    });

    store.mutate((st) => {
      const notes = ensureGraphicNotes(st);
      notes.unshift(noteRecord);
      st.queue = st.queue || [];
      if (!st.queue.some((q) => q && q.contentType === 'note' && q.noteId === noteId)) {
        st.queue.unshift(normalizeQueueItem({
          id: makeId('q'),
          contentType: 'note',
          noteId,
          baseProfileId: profile.id,
          platform: String(profile.platform || '').trim(),
          title: noteRecord.title,
          image: finalCover,
          hasLivePhoto: false,
          publishStatus: 'ready',
          createdAt: nowIso(),
        }));
      }
    });

    return { ok: true, note: noteRecord, videoFile: cleanVid };
  }

  // 0-Credit Assembly #2: Stitch selected Live/video assets -> seamless 3:4 HD MP4 (optional set as product mainVideo)
  function stitchVideoFromMedia({ ids = [], profileId = '', setAsMainVideo = false } = {}) {
    const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (cleanIds.length < 2) throw new GuardError('MISSING_REQUIRED_FIELD', '请至少勾选 2 条实况/视频素材进行拼接');
    const state = scopeStateByPlatforms(store.read());
    const allItems = listMediaAssets(state);
    const picked = cleanIds.map((id) => allItems.find((x) => x.id === id)).filter((x) => x && x.video && store.resolveVideoFile(x.video)).slice(0, 12);
    if (picked.length < 2) throw new GuardError('MISSING_REQUIRED_FIELD', '所选素材中可用的实况/视频不足 2 条');

    const resolvedProfileId = String(profileId || picked.find((x) => x.baseProfileId)?.baseProfileId || '').trim();
    const clipPaths = picked.map((x) => store.resolveVideoFile(x.video)).filter(Boolean);
    const stamp = Date.now().toString(36);
    const outMp4Name = `stitched_live_${stamp}.mp4`;
    const outCoverName = `stitched_live_${stamp}_cover.jpg`;
    const outMp4Path = path.join(store.uploadsDir, outMp4Name);
    const outCoverPath = path.join(store.uploadsDir, outCoverName);

    const stitched = runLocalLiveSwiftTool(['--stitch', outMp4Path, outCoverPath, ...clipPaths], 90000);
    const hasCover = fs.existsSync(outCoverPath);
    const mediaId = `med_${outMp4Name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

    store.mutate((st) => {
      const metaMap = ensureMediaMeta(st);
      const prof = st.baseProfiles.find((p) => p.id === resolvedProfileId);
      metaMap[mediaId] = {
        mediaType: 'video',
        video: outMp4Name,
        image: hasCover ? outCoverName : (picked[0]?.image || ''),
        title: `${prof?.shortTitle || prof?.title || '实况'}拼接视频 (${picked.length}段)`,
        tags: ['拼接视频', '实况合成'],
        baseProfileId: resolvedProfileId,
        updatedAt: nowIso(),
      };
      if (setAsMainVideo && prof) {
        prof.mainVideo = outMp4Name;
        if (hasCover) prof.mainVideoCover = outCoverName;
        if (Array.isArray(prof.imageSets) && prof.imageSets.length > 0) {
          const activeSet = prof.imageSets.find((s) => s && s.id === prof.activeImageSetId) || prof.imageSets[0];
          if (activeSet) activeSet.mainVideo = outMp4Name;
        }
        prof.updatedAt = nowIso();
      }
    });

    return {
      ok: true,
      mediaId,
      videoFile: outMp4Name,
      coverImage: hasCover ? outCoverName : (picked[0]?.image || ''),
      clipCount: Number(stitched.clipCount || picked.length),
      durationSec: Number(stitched.durationSec || 0),
      profileId: resolvedProfileId,
      setAsMainVideo: Boolean(setAsMainVideo && resolvedProfileId),
    };
  }

  // 0-Credit Assembly #3: Extract HD highlight stills from selected Live/Image assets -> apply to Product mainImages (+ optional mainVideo)
  function applyMediaToProduct({ ids = [], profileId = '', includeMainVideo = true } = {}) {
    const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (cleanIds.length === 0) throw new GuardError('MISSING_REQUIRED_FIELD', '请至少勾选 1 个素材装入产品主图');
    const state = scopeStateByPlatforms(store.read());
    const allItems = listMediaAssets(state);
    const picked = cleanIds.map((id) => allItems.find((x) => x.id === id)).filter(Boolean).slice(0, 9);
    if (picked.length === 0) throw new GuardError('NOT_FOUND', '未找到勾选的素材');

    const resolvedProfileId = String(profileId || picked.find((x) => x.baseProfileId)?.baseProfileId || state.baseProfiles[0]?.id || '').trim();
    if (!resolvedProfileId) throw new GuardError('NOT_FOUND', '请先在产品库创建或关联目标产品');

    const addedImages = [];
    let chosenVideo = '';
    for (const it of picked) {
      if (it.mediaType === 'video' && it.video && includeMainVideo && !chosenVideo) {
        chosenVideo = it.video;
      }
      let imgFile = it.image && store.resolveMediaFile(it.image) ? it.image : '';
      if (!imgFile && it.video) {
        imgFile = ensureCoverForVideo(it.video);
      }
      if (imgFile && !addedImages.includes(imgFile)) {
        addedImages.push(imgFile);
      }
    }
    if (addedImages.length === 0 && !chosenVideo) {
      throw new GuardError('MISSING_REQUIRED_FIELD', '所选素材无法提取静态主图或视频');
    }

    const updatedProfile = store.mutate((st) => {
      const prof = st.baseProfiles.find((p) => p.id === resolvedProfileId);
      if (!prof) throw new GuardError('NOT_FOUND', `未找到产品档案：${resolvedProfileId}`);
      if (addedImages.length > 0) {
        const merged = [...addedImages, ...(prof.mainImages || []).filter((x) => !addedImages.includes(x))].slice(0, 9);
        prof.mainImages = merged;
        if (Array.isArray(prof.imageSets) && prof.imageSets.length > 0) {
          const activeSet = prof.imageSets.find((s) => s && s.id === prof.activeImageSetId) || prof.imageSets[0];
          if (activeSet) activeSet.mainImages = merged.slice();
        }
      }
      if (chosenVideo) {
        prof.mainVideo = chosenVideo;
        if (Array.isArray(prof.imageSets) && prof.imageSets.length > 0) {
          const activeSet = prof.imageSets.find((s) => s && s.id === prof.activeImageSetId) || prof.imageSets[0];
          if (activeSet) activeSet.mainVideo = chosenVideo;
        }
      }
      prof.updatedAt = nowIso();
      return prof;
    });

    return {
      ok: true,
      profileId: resolvedProfileId,
      profileTitle: updatedProfile.shortTitle || updatedProfile.title,
      addedImages,
      mainVideo: chosenVideo || updatedProfile.mainVideo || '',
    };
  }

  function getAutopilotState(stateArg = null) {
    const state = stateArg || store.read();
    return normalizeAutopilotState(state.autopilot);
  }

  // 用户确认已在 Ego Lite 浏览器扫码登录：归档旧等待任务并释放等待中的队列项
  function resolveAuthWait() {
    return store.mutate((state) => {
      const now = nowIso();
      let clearedTasks = 0;
      let clearedQueue = 0;
      for (const t of (state.tasks || [])) {
        if (t && t.status === 'waiting_auth') {
          t.status = 'failed';
          t.error = t.error || '已确认登录有效，原等待任务已归档';
          t.authPrompt = null;
          t.updatedAt = now;
          clearedTasks += 1;
        }
      }
      for (const q of (state.queue || [])) {
        if (q && q.publishStatus === 'waiting_auth') {
          q.publishStatus = 'ready';
          q.publishError = '';
          q.updatedAt = now;
          clearedQueue += 1;
        }
      }
      return { ok: true, clearedTasks, clearedQueue };
    });
  }

  function updateAutopilotConfig(patch = {}) {
    return store.mutate((state) => {
      const prev = normalizeAutopilotState(state.autopilot);
      const next = normalizeAutopilotState(patch, prev);
      if (patch.enabled === true && !prev.enabled) {
        next.currentStage = 'monitoring';
        next.currentStatusText = `自动驾驶运行中 · 每 ${next.intervalMin} 分钟自动巡航闭环`;
        next.nextTickAt = new Date(Date.now() + next.intervalMin * 60000).toISOString();
        next.feed = [{ ts: nowIso(), stage: 'system', status: 'ok', msg: `已开启自动驾驶（每 ${next.intervalMin} 分钟自动巡航 · 日目标 ${next.dailyLiveTarget} 条 Live / ${next.dailyNoteTarget} 篇图文）` }, ...(next.feed || [])].slice(0, 30);
      } else if (patch.enabled === false && prev.enabled) {
        next.currentStage = 'idle';
        next.currentStatusText = '自动驾驶已暂停 · 随时可一键恢复';
        next.nextTickAt = '';
        next.feed = [{ ts: nowIso(), stage: 'system', status: 'info', msg: '已暂停自动驾驶' }, ...(next.feed || [])].slice(0, 30);
      }
      state.autopilot = next;
      return next;
    });
  }

  function appendAutopilotFeed({ stage = 'system', status = 'ok', msg = '', currentStage = undefined, currentStatusText = undefined, lastTickAt = undefined, nextTickAt = undefined } = {}) {
    return store.mutate((state) => {
      const prev = normalizeAutopilotState(state.autopilot);
      const nextFeed = msg
        ? [{ ts: nowIso(), stage: String(stage || 'system'), status: String(status || 'ok'), msg: String(msg).slice(0, 220) }, ...(prev.feed || [])].slice(0, 30)
        : (prev.feed || []);
      state.autopilot = normalizeAutopilotState({
        ...prev,
        ...(currentStage !== undefined ? { currentStage } : {}),
        ...(currentStatusText !== undefined ? { currentStatusText } : {}),
        ...(lastTickAt !== undefined ? { lastTickAt } : {}),
        ...(nextTickAt !== undefined ? { nextTickAt } : {}),
        feed: nextFeed,
      }, prev);
      return state.autopilot;
    });
  }

  function getFullState() {
    const state = store.read();
    ensureQuotaDate(state.quota);
    const thumbSynced = syncAllThumbnails(state);
    const pubSynced = syncProfilePublishState(state);
    const sceneStatsSynced = recalcSceneLibraryStats(state);
    refreshQueueQc(state);
    if (thumbSynced || pubSynced || sceneStatsSynced) {
      store.persist();
    }
    // 卸载语义（S5）：停用平台的数据从读模型里完全隐藏（不做灰色只读历史），store.json 原样保留，装回即恢复。
    const scoped = scopeStateByPlatforms(state);
    const raceInfo = buildRaceInfo(scoped);
    return {
      // 平台徽标口径：商品回写归一后的平台 id（清单 id），前端只按平台清单渲染徽标，不写死平台名。
      baseProfiles: scoped.baseProfiles.map((p) => (p ? { ...p, platform: profilePlatform(p) } : p)),
      graphicNotes: ensureGraphicNotes(scoped),
      shortVideos: ensureShortVideos(scoped),
      sceneLibrary: listSceneLibrary(),
      mediaAssets: listMediaAssets(scoped),
      viralRefs: buildViralRefs(scoped, { sortBy: 'hasOrder' }).items,
      queue: scoped.queue,
      // 已装平台读模型：前端只渲染这个列表里的平台入口（未启用即不出现），并按 capabilities 决定按钮。
      platforms: listEnabledPlatforms(state).map((p) => ({
        id: p.id,
        label: p.label,
        icon: readPlatformIcon(p),
        channel: p.channel,
        cart: p.cart !== false,
        metricsIdField: p.metricsIdField || '',
        capabilities: Object.keys(p.capabilities || {}),
        // 能力 → Skill 名：前端「原子命令 + Skill」核对行直接用清单值，不再写死。
        skills: Object.entries(p.capabilities || {}).reduce((acc, [k, c]) => {
          if (c && c.skill) acc[k] = c.skill;
          return acc;
        }, {}),
      })),
      raceMetrics: raceInfo.items,
      gpmBaseline: raceInfo.gpmBaseline,
      winnerRegistry: raceInfo.winnerRegistry,
      dailyMix: raceInfo.dailyMix,
      profileSceneStats: raceInfo.profileSceneStats,
      actionSummary: raceInfo.actionSummary,
      complianceRedlines: raceInfo.complianceRedlines,
      promptFactors: normalizePromptFactors(state.promptFactors || []),
      negativeKeywords: state.negativeKeywords || [],
      tasks: (() => {
        const visibleTasks = visibleTasksForState(state, scoped);
        const activeAuth = getActiveWaitingAuthTask({ ...state, tasks: visibleTasks });
        return visibleTasks.slice(0, 20).map((t) => (
          t && t.status === 'waiting_auth' && (!activeAuth || activeAuth.taskId !== t.taskId)
            ? { ...t, status: 'failed', authPrompt: null, error: t.error || '登录等待已过期，原等待任务已归档' }
            : t
        ));
      })(),
      quota: state.quota,
      modelConfig: normalizeModelConfig(state.modelConfig),
      uiConfig: normalizeUiConfig(state.uiConfig),
      copyPrompts: normalizeCopyPrompts(state.copyPrompts),
      copyPromptCatalog: COPY_PROMPT_CATALOG,
      autopilot: normalizeAutopilotState(state.autopilot),
      photosSharedWatch: normalizePhotosWatchConfig(state.photosSharedWatch),
      funnel: computeFunnel(scoped),
      // 分渠道漏斗：只算已装平台，前端 #eaFunnelRow 直接切渠道（口径与行程漏斗一致）
      funnels: listEnabledPlatforms(state).reduce((acc, p) => {
        acc[p.id] = computeFunnel(state, undefined, Date.now(), { platform: p.id });
        return acc;
      }, {}),
      dailyPlan: buildDailyPlan(scoped),
      importedSeedImages: state.importedSeedImages || [],
      updatedAt: state.updatedAt,
    };
  }

  // 平台装/卸开关（S5）：只切启用位，不删数据；停用即隐藏，装回即恢复。
  function updatePlatform({ id, enabled } = {}) {
    const pack = getPlatform(id);
    if (!pack) throw new GuardError('PLATFORM_NOT_INSTALLED', `未安装平台包：${id}`);
    const nextEnabled = Boolean(enabled);
    return store.mutate((state) => {
      ensurePlatformState(state);
      state.platforms[pack.id] = { ...(state.platforms[pack.id] || {}), enabled: nextEnabled };
      return { id: pack.id, label: pack.label, enabled: nextEnabled, platforms: listPlatformRows(state) };
    });
  }

  function listPlatformRows(state) {
    return listPlatformPacks().map((p) => ({
      id: p.id,
      label: p.label,
      channel: p.channel,
      enabled: isPlatformEnabled(state, p.id),
      capabilities: Object.keys(p.capabilities || {}),
    }));
  }

  function listPlatforms() {
    return listPlatformRows(store.read());
  }

  function updateSiteSelectors({ site, patch } = {}) {
    if (!site || !patch || typeof patch !== 'object') {
      throw new GuardError('MISSING_REQUIRED_FIELD', '缺少 site 或 patch 参数');
    }
    const updated = selectorsStore.updateSite(site, patch);
    return { ok: true, site, selectors: updated[site], updatedAt: updated.updatedAt };
  }

  async function callMcpTool(toolName, args = {}) {
    switch (toolName) {
      case 'resolve_bot_context': return resolveBotContext(args);
      case 'get_product_archive': return getProductArchive(args);
      case 'list_viral_refs': return listViralRefs(args);
      case 'get_race_metrics': return getRaceMetrics(args);
      case 'get_pending_tasks': return getPendingTasks(args);
      case 'save_generated_card': return saveGeneratedCard(args);
      case 'save_generated_note': return saveGeneratedNote(args);
      case 'save_generated_video': return saveGeneratedVideo(args);
      case 'update_viral_prompt': return updateViralPrompt(args);
      case 'update_publish_status': return updatePublishStatus(args);
      case 'sync_race_metrics': return syncRaceMetrics(args);
      case 'update_site_selectors': return updateSiteSelectors(args);
      case 'import_shop_products': return importShopProducts(args);
      default:
        throw new GuardError('UNKNOWN_TOOL', `未知 MCP 工具：${toolName}`);
    }
  }

  return {
    // MCP tools
    resolveBotContext,
    getProductArchive,
    listViralRefs,
    getRaceMetrics,
    getPendingTasks,
    saveGeneratedCard,
    saveGeneratedNote,
    saveGeneratedVideo,
    updateViralPrompt,
    updatePublishStatus,
    syncRaceMetrics,
    updateSiteSelectors,
    importShopProducts,
    callMcpTool,
    // Workbench CRUD & task state machine
    upsertProfile,
    setProfileTemplate,
    updateProfileImageMeta,
    batchSaveVisionIndex,
    updateProfileAudience,
    updateProfileAudienceTags,
    saveGeneratedSceneImages,
    savePlannedScenes,
    listSceneLibrary,
    listMediaAssets,
    updateMediaAssetMeta,
    deleteMediaAssets,
    exportMediaAssets,
    assembleNoteFromMedia,
    assembleVideoNoteFromMainVideo,
    assembleProductCardFromMedia,
    prepareProductVideoEditTask,
    stitchVideoFromMedia,
    applyMediaToProduct,
    getAutopilotState,
    updateAutopilotConfig,
    appendAutopilotFeed,
    upsertSceneLibraryItem,
    deleteSceneLibraryItem,
    addSceneVariant,
    updateSceneCampaign,
    updateProfileCode,
    deleteProfile,
    restoreProfile,
    replaceProfileMainImage,
    upsertGraphicNote,
    replaceGraphicNoteImage,
    deleteGraphicNote,
    restoreGraphicNote,
    upsertShortVideo,
    replaceShortVideoFile,
    replaceShortVideoCover,
    deleteShortVideo,
    restoreShortVideo,
    autoFillProfileAttributes,
    createViralRef,
    deconstructViralRef,
    deleteViralRef,
    updateViralRef,
    promoteRaceToViral,
    deleteRaceMetric,
    restoreRaceMetric,
    prepareRepublish,
    cancelQueuePublish,
    markRelisted,
    updateQueueItem,
    deleteQueueItem,
    restoreQueueItem,
    toggleAllQueue,
    updateQuota,
    addComplianceRedline,
    deleteComplianceRedline,
    recordPromptFactorSignal,
    recordNoteImplicitFeedback,
    addPromptFactor,
    lockPromptFactor,
    deletePromptFactor,
    dispatchTask,
    resumeTask,
    attachTaskSession,
    getTask,
    getFullState,
    listPlatforms,
    updatePlatform,
    resolveAuthWait,
  };
}
