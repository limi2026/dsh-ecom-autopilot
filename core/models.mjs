// Core data model normalizers for dsh-ecom-autopilot (pure product-card loop, zero video support).

export const ALLOWED_SEED_IMAGES = ['001.jpg', '002.jpg', '003.jpg'];
export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.avi', '.mkv', '.m4v']);
export const CONTENT_TYPES = new Set(['card', 'note', 'video']);
export const NOTE_PARADIGMS = new Set(['痛点讨论', '开箱实测', '桌面场景', '主图视频笔记']);
export const NOTE_IMAGE_MODES = new Set(['ai_ugc', 'cover_only', 'reuse_set']);
export const VIDEO_PARADIGMS = new Set(['开箱上手', '细节特写实测', '桌面随身展示']);
export const VIDEO_MODES = new Set(['ai_seedance', 'cover_only', 'reuse_main_video']);
export const IMAGE_EDIT_MODES = new Set(['copy_only', 'copy_and_bg', 'bg_only']);

export function normalizeImageEditMode(raw, fallback = 'copy_only') {
  const s = String(raw || '').trim().toLowerCase();
  if (IMAGE_EDIT_MODES.has(s)) return s;
  if (s === '只改背景') return 'bg_only';
  if (s === '只加文案和背景' || s === '改文案和背景') return 'copy_and_bg';
  if (s === '只加文案' || s === '只改文案') return 'copy_only';
  return IMAGE_EDIT_MODES.has(fallback) ? fallback : 'copy_only';
}

export function normalizeContentType(raw, fallback = 'card') {
  const s = String(raw || '').trim().toLowerCase();
  if (CONTENT_TYPES.has(s)) return s;
  return CONTENT_TYPES.has(fallback) ? fallback : 'card';
}

export const PUBLISH_STATUSES = new Set([
  'ready',
  'queued',
  'publishing',
  'waiting_auth',
  'pending_claim',
  'published',
  'failed',
]);

export const PROFILE_PUBLISH_STATUSES = new Set([
  'unpublished',
  'published',
  'delisted',
]);

export const RACE_STATUSES = new Set(['优胜加推', '观察中', '待下架', '已下架']);

export const ATOMIC_COMMANDS = new Set([
  'generate_image',
  'publish_product',
  'fetch_metrics',
  'delist_product',
]);

export const TASK_STATUSES = new Set([
  'pending',
  'running',
  'waiting_auth',
  'needs_fallback',
  'done',
  'failed',
]);

export function nowIso() {
  return new Date().toISOString();
}

export function todayDateString(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getExt(filePath = '') {
  const clean = String(filePath).split('?')[0].split('#')[0];
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx).toLowerCase() : '';
}

export function isVideoFile(filePath = '') {
  return VIDEO_EXTENSIONS.has(getExt(filePath));
}

export function isAllowedImageFile(filePath = '') {
  const s = String(filePath || '').trim();
  if (!s) return false;
  if (s.startsWith('data:image/')) return true;
  if (isVideoFile(s)) return false;
  return IMAGE_EXTENSIONS.has(getExt(s));
}

export function isAllowedVideoFile(filePath = '') {
  const s = String(filePath || '').trim();
  if (!s) return false;
  return VIDEO_EXTENSIONS.has(getExt(s));
}

export function makeId(prefix) {
  const rand = Math.random().toString(36).slice(2, 7);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function normalizeSpec(sp = {}, idx = 0) {
  return {
    color: String(sp.color || `默认款${idx + 1}`).trim(),
    model: String(sp.model || sp.fitModel || 'iPhone 18 Pro Max').trim(),
    price: Number(sp.price ?? 19.9),
    stock: Math.max(0, Math.round(Number(sp.stock ?? 500))),
    skuCode: String(sp.skuCode || `SKU-${String(idx + 1).padStart(2, '0')}`).trim(),
    previewImg: String(sp.previewImg ?? sp.skuImg ?? '').trim(),
  };
}

export function normalizeAttribute(attr = {}) {
  return {
    name: String(attr.name || '').trim(),
    value: String(attr.value || '').trim(),
  };
}

export function normalizeSellingPoints(raw, fallback = []) {
  const src = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、/|·]+/)
      : Array.isArray(fallback)
        ? fallback
        : [];
  const out = [];
  for (const item of src) {
    const clean = String(item || '').trim();
    if (clean && !out.includes(clean)) out.push(clean.slice(0, 24));
  }
  return out.slice(0, 12);
}

export const SELLING_POINT_ATTR_NAMES = new Set(['功能', '工艺', '镜头防护设计']);

export function extractSellingPointsFromAttributes(attributes = []) {
  if (!Array.isArray(attributes)) return [];
  const raw = [];
  for (const attr of attributes) {
    if (!attr || !SELLING_POINT_ATTR_NAMES.has(String(attr.name || '').trim())) continue;
    for (const part of String(attr.value || '').split(/[/,，、|+·]+/)) {
      const clean = part.trim();
      if (clean && !/^(无|无品牌|暂无|-|—|none)$/i.test(clean)) {
        raw.push(clean);
      }
    }
  }
  return normalizeSellingPoints(raw, []);
}

export function computeSellingPointsHash(sellingPoints = []) {
  const norm = normalizeSellingPoints(sellingPoints, []);
  return norm.map((s) => s.toLowerCase()).join('|');
}

export function normalizeAudienceTags(raw, fallback = []) {
  const src = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、/|;\n]+/)
      : (Array.isArray(fallback) ? fallback : []);
  const out = [];
  for (const item of src) {
    const clean = String(item || '').replace(/^#+/, '').replace(/\s{2,}/g, ' ').trim().slice(0, 22);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out.slice(0, 14);
}

export function normalizeAudienceProfile(raw, existing = null) {
  if (raw === null) return null;
  const src = raw && typeof raw === 'object' ? raw : (existing && typeof existing === 'object' ? existing : null);
  if (!src) return null;
  const rawTags = normalizeAudienceTags(src.audienceTags, []);
  const interestTopics = Array.isArray(src.interestTopics)
    ? src.interestTopics.map((s) => String(s || '').replace(/^#+/, '').trim().slice(0, 20)).filter((s, i, a) => s && a.indexOf(s) === i).slice(0, 8)
    : [];
  const rawCore = String(src.coreAudience || '').trim().slice(0, 48);
  const audienceTags = rawTags.length > 0
    ? rawTags
    : normalizeAudienceTags([
      ...rawCore.split(/[、·,/|]+/).map((s) => s.trim()).filter((s) => s.length >= 2 && s.length <= 16),
      ...interestTopics,
    ], []);
  const coreAudience = rawCore || audienceTags.slice(0, 4).join(' · ').slice(0, 48);
  if (!coreAudience && audienceTags.length === 0) return null;
  const audienceSummary = String(src.audienceSummary || (audienceTags.length ? audienceTags.join(' · ') : coreAudience)).trim().slice(0, 140);
  const evidenceMap = Array.isArray(src.evidenceMap)
    ? src.evidenceMap
      .map((item) => ({
        sellingPoint: String(item?.sellingPoint || '').trim().slice(0, 32),
        whyAudience: String(item?.whyAudience || '').trim().slice(0, 80),
      }))
      .filter((item) => item.sellingPoint && item.whyAudience)
      .slice(0, 8)
    : [];
  const usageScenes = Array.isArray(src.usageScenes)
    ? src.usageScenes.map((s) => String(s || '').trim().slice(0, 40)).filter((s, i, a) => s && a.indexOf(s) === i).slice(0, 6)
    : [];
  return {
    coreAudience,
    audienceSummary,
    audienceTags,
    evidenceMap,
    usageScenes,
    interestTopics: interestTopics.length > 0 ? interestTopics : audienceTags.slice(0, 6),
    sellingPointsHash: String(src.sellingPointsHash || '').trim(),
    engine: String(src.engine || 'audience-rules').trim(),
    updatedAt: String(src.updatedAt || nowIso()),
  };
}

export function buildSpecImagesMap(specs = []) {
  const map = {};
  if (!Array.isArray(specs)) return map;
  for (const sp of specs) {
    if (!sp) continue;
    const color = String(sp.color || '').trim();
    const img = String(sp.previewImg ?? sp.skuImg ?? '').trim();
    if (color && img && !map[color]) {
      map[color] = img;
    }
  }
  return map;
}

export function normalizeImageSet(raw = {}, idx = 0, fallback = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const id = String(src.id || fb.id || `set_${idx + 1}`).trim() || `set_${idx + 1}`;
  const name = String(src.name || fb.name || `套图${idx + 1}`).trim().slice(0, 24) || `套图${idx + 1}`;
  const mainImages = Array.isArray(src.mainImages)
    ? src.mainImages.map((x) => String(x || '').trim()).filter(Boolean)
    : (Array.isArray(fb.mainImages) ? fb.mainImages.map((x) => String(x || '').trim()).filter(Boolean) : []);
  const detailImages = Array.isArray(src.detailImages)
    ? src.detailImages.map((x) => String(x || '').trim()).filter(Boolean)
    : (Array.isArray(fb.detailImages) ? fb.detailImages.map((x) => String(x || '').trim()).filter(Boolean) : []);
  const mainVideo = String(src.mainVideo ?? fb.mainVideo ?? '').trim();
  const mainVideoCover = String(src.mainVideoCover ?? fb.mainVideoCover ?? '').trim();
  const disableMainVideo = mainVideo ? false : Boolean(src.disableMainVideo ?? fb.disableMainVideo ?? false);
  const rawSpecMap = src.specImages && typeof src.specImages === 'object'
    ? src.specImages
    : (fb.specImages && typeof fb.specImages === 'object' ? fb.specImages : {});
  const specImages = {};
  for (const [k, v] of Object.entries(rawSpecMap)) {
    const key = String(k || '').trim();
    const val = String(v || '').trim();
    if (key && val) specImages[key] = val;
  }
  const rawPub = src.publishStatus ?? fb.publishStatus;
  const publishStatus = PROFILE_PUBLISH_STATUSES.has(rawPub) ? rawPub : 'unpublished';
  return {
    id,
    name,
    title: String(src.title ?? fb.title ?? '').trim(),
    tags: String(src.tags ?? fb.tags ?? '').trim(),
    styleTheme: String(src.styleTheme ?? fb.styleTheme ?? '').trim(),
    backgroundScene: String(src.backgroundScene ?? fb.backgroundScene ?? '').trim(),
    sceneId: String(src.sceneId ?? fb.sceneId ?? '').trim(),
    variantId: String(src.variantId ?? fb.variantId ?? '').trim(),
    topic: String(src.topic ?? fb.topic ?? '').trim().slice(0, 48),
    sellingPoint: String(src.sellingPoint ?? fb.sellingPoint ?? '').trim().slice(0, 32),
    comboKey: String(src.comboKey ?? fb.comboKey ?? '').trim(),
    parentWinnerRaceId: String(src.parentWinnerRaceId ?? fb.parentWinnerRaceId ?? '').trim(),
    variantAxis: String(src.variantAxis ?? fb.variantAxis ?? '').trim(),
    expressionSummary: String(src.expressionSummary ?? fb.expressionSummary ?? '').trim().slice(0, 60),
    mainImages,
    mainVideo,
    mainVideoCover,
    disableMainVideo,
    detailImages,
    specImages,
    publishStatus,
    douyinProductId: String(src.douyinProductId ?? fb.douyinProductId ?? '').trim(),
    updatedAt: String(src.updatedAt || fb.updatedAt || nowIso()),
  };
}

export function resolveImageSetMedia(imageSets = [], activeImageSetId = '') {
  const list = Array.isArray(imageSets) ? imageSets : [];
  const baseSet = list[0] || normalizeImageSet({}, 0);
  const activeSet = list.find((s) => s.id === activeImageSetId) || baseSet;
  const isBase = activeSet.id === baseSet.id;

  const inheritMain = !isBase && activeSet.mainImages.length === 0 && baseSet.mainImages.length > 0;
  const mainImages = inheritMain ? [...baseSet.mainImages] : [...activeSet.mainImages];

  // 详情图默认实时沿用当前套图的主图：套图任意主图修改/替换/重生成，详情图自动同步；仅在手动单独自定义详情图后独立保存
  const detailFollowsMain = activeSet.detailImages.length === 0 && mainImages.length > 0;
  const inheritDetail = detailFollowsMain;
  const detailImages = detailFollowsMain ? [...mainImages] : [...activeSet.detailImages];

  const inheritVideo = !isBase && !activeSet.mainVideo && !activeSet.disableMainVideo && Boolean(baseSet.mainVideo);
  const mainVideo = activeSet.mainVideo
    ? activeSet.mainVideo
    : (inheritVideo ? baseSet.mainVideo : '');
  const mainVideoCover = activeSet.mainVideo
    ? activeSet.mainVideoCover
    : (inheritVideo ? baseSet.mainVideoCover : '');

  const specImages = isBase
    ? { ...(baseSet.specImages || {}) }
    : { ...(baseSet.specImages || {}), ...(activeSet.specImages || {}) };

  return {
    baseSet,
    activeSet,
    isBase,
    inheritMain,
    inheritDetail,
    detailFollowsMain,
    inheritVideo,
    videoDisabled: !isBase && !activeSet.mainVideo && Boolean(activeSet.disableMainVideo),
    mainImages,
    detailImages,
    mainVideo,
    mainVideoCover,
    specImages,
  };
}

export function normalizeProfile(input = {}, existing = null) {
  const base = existing || {};
  const cardType = input.cardType === '副卡' || (input.cardType == null && (input.parentId || base.parentId))
    ? '副卡'
    : '主卡';
  const parentId = cardType === '副卡'
    ? (input.parentId ?? base.parentId ?? null)
    : null;

  const rawMain = Array.isArray(input.mainImages) ? input.mainImages : (base.mainImages || ['001.jpg']);
  const explicitDetailPassed = Array.isArray(input.detailImages);
  const rawDetail = explicitDetailPassed ? input.detailImages : (base.detailImages || []);
  const rawSpecs = Array.isArray(input.specs) ? input.specs : (base.specs || [{ color: '高透经典版', model: 'iPhone 18 Pro Max', price: 19.9, stock: 500, skuCode: 'SKU-01', previewImg: rawMain[0] || '001.jpg' }]);
  const rawAttrs = Array.isArray(input.attributes) ? input.attributes : (base.attributes || []);

  let mainImages = rawMain.map((x) => String(x || '').trim()).filter(Boolean);
  let mainVideo = String(input.mainVideo ?? base.mainVideo ?? '').trim();
  let mainVideoCover = String(input.mainVideoCover ?? base.mainVideoCover ?? '').trim();
  let detailImages = rawDetail.map((x) => String(x || '').trim()).filter(Boolean);
  let specs = rawSpecs.map(normalizeSpec);

  // Normalize multi-set media (套图: mainImages, mainVideo, specImages, detailImages)
  let imageSets = [];
  let activeImageSetId = '';
  const hasExplicitSets = Array.isArray(input.imageSets) && input.imageSets.length > 0;
  const resetSets = input.imageSets === null;

  if (hasExplicitSets) {
    const seenIds = new Set();
    imageSets = input.imageSets.map((s, idx) => {
      const normalized = normalizeImageSet(s, idx);
      if (seenIds.has(normalized.id)) {
        normalized.id = makeId(`set${idx + 1}`);
      }
      seenIds.add(normalized.id);
      return normalized;
    });
    const wantedId = String(input.activeImageSetId || base.activeImageSetId || '').trim();
    const activeIdx = Math.max(0, imageSets.findIndex((s) => s.id === wantedId));
    const activeSet = imageSets[activeIdx];
    activeImageSetId = activeSet.id;

    // Detect legacy callers that spread `{ ...existingProfile, mainImages: [...] }` without editing imageSets
    const baseSets = Array.isArray(base.imageSets) ? base.imageSets : [];
    const switchedSet = Boolean(existing && base.activeImageSetId && activeSet.id !== base.activeImageSetId);
    const sameSetSnapshot = Boolean(
      existing
      && !switchedSet
      && baseSets.length === imageSets.length
      && JSON.stringify(baseSets) === JSON.stringify(input.imageSets),
    );

    if (sameSetSnapshot) {
      // Top-level edits win and sync back into the active set
      const baseHasVideo = activeIdx > 0 && Boolean(imageSets[0] && imageSets[0].mainVideo);
      const keepMirror = activeSet.detailImages.length === 0 && (!explicitDetailPassed || JSON.stringify(detailImages) === JSON.stringify(mainImages));
      imageSets[activeIdx] = normalizeImageSet({
        ...activeSet,
        mainImages,
        mainVideo,
        mainVideoCover,
        disableMainVideo: activeIdx > 0 && !mainVideo && baseHasVideo ? true : false,
        detailImages: keepMirror ? [] : detailImages,
        specImages: buildSpecImagesMap(specs),
        updatedAt: nowIso(),
      }, activeIdx);
      const resolvedAfter = resolveImageSetMedia(imageSets, activeImageSetId);
      detailImages = resolvedAfter.detailImages;
    } else {
      // Active set (with fallback inheritance from imageSets[0] and detail mirroring active mainImages) is the source of truth
      const resolved = resolveImageSetMedia(imageSets, activeImageSetId);
      mainImages = resolved.mainImages;
      mainVideo = resolved.mainVideo;
      mainVideoCover = resolved.mainVideoCover;
      detailImages = resolved.detailImages;
      specs = specs.map((sp) => ({
        ...sp,
        previewImg: resolved.specImages[sp.color] || '',
      }));
    }
  } else if (!resetSets && Array.isArray(base.imageSets) && base.imageSets.length > 0) {
    imageSets = base.imageSets.map((s, idx) => normalizeImageSet(s, idx));
    const wantedId = String(input.activeImageSetId || base.activeImageSetId || '').trim();
    const activeIdx = Math.max(0, imageSets.findIndex((s) => s.id === wantedId));
    activeImageSetId = imageSets[activeIdx].id;
    const prevSet = imageSets[activeIdx];
    const keepMirror = prevSet.detailImages.length === 0 && (!explicitDetailPassed || JSON.stringify(detailImages) === JSON.stringify(mainImages));
    imageSets[activeIdx] = normalizeImageSet({
      ...prevSet,
      mainImages,
      mainVideo,
      mainVideoCover,
      detailImages: keepMirror ? [] : detailImages,
      specImages: buildSpecImagesMap(specs),
      updatedAt: nowIso(),
    }, activeIdx);
    detailImages = resolveImageSetMedia(imageSets, activeImageSetId).detailImages;
  } else {
    const customDetail = explicitDetailPassed && detailImages.length > 0 && JSON.stringify(detailImages) !== JSON.stringify(mainImages)
      ? detailImages
      : [];
    const defaultSet = normalizeImageSet({
      id: 'set_1',
      name: '套图1',
      mainImages,
      mainVideo,
      mainVideoCover,
      detailImages: customDetail,
      specImages: buildSpecImagesMap(specs),
      updatedAt: nowIso(),
    }, 0);
    imageSets = [defaultSet];
    activeImageSetId = defaultSet.id;
    detailImages = resolveImageSetMedia(imageSets, activeImageSetId).detailImages;
  }

  const title = String(input.title ?? input.titlePrefix ?? input.name ?? base.title ?? input.shortTitle ?? base.shortTitle ?? '').trim();
  const shortTitle = String(input.shortTitle ?? base.shortTitle ?? title.slice(0, 18)).trim();
  const rawPubStatus = input.publishStatus ?? base.publishStatus;
  const publishStatus = PROFILE_PUBLISH_STATUSES.has(rawPubStatus) ? rawPubStatus : 'unpublished';
  const sellingPoints = input.sellingPoints !== undefined
    ? normalizeSellingPoints(input.sellingPoints, [])
    : (existing && Array.isArray(base.sellingPoints)
      ? normalizeSellingPoints(base.sellingPoints, [])
      : extractSellingPointsFromAttributes(rawAttrs));
  const spHash = computeSellingPointsHash(sellingPoints);
  const rawAud = input.audienceProfile !== undefined ? input.audienceProfile : base.audienceProfile;
  const normalizedAud = normalizeAudienceProfile(rawAud);
  const audienceProfile = normalizedAud && (!normalizedAud.sellingPointsHash || normalizedAud.sellingPointsHash === spHash)
    ? normalizedAud
    : null;
  const sceneImages = input.sceneImages !== undefined
    ? normalizeSceneImages(input.sceneImages, [])
    : normalizeSceneImages(base.sceneImages, []);

  // 规格参数「风格」支持多值，默认极简风、小众、气质
  const DEFAULT_PRODUCT_STYLES = ['极简风', '小众', '气质'];
  const parseStyleList = (raw) => {
    const arr = Array.isArray(raw)
      ? raw
      : (typeof raw === 'string' ? raw.split(/[,，、/|;\n]+/) : []);
    return [...new Set(arr.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 12);
  };
  const attrStyleEntry = rawAttrs.find((a) => a && String(a.name || '').trim() === '风格');
  const styles = input.styles !== undefined
    ? parseStyleList(input.styles)
    : (existing && Array.isArray(base.styles)
      ? parseStyleList(base.styles)
      : (attrStyleEntry && String(attrStyleEntry.value || '').trim()
        ? parseStyleList(attrStyleEntry.value)
        : DEFAULT_PRODUCT_STYLES.slice()));
  const normalizedAttrs = rawAttrs.map(normalizeAttribute).filter((a) => a.name);
  const existingStyleAttrIdx = normalizedAttrs.findIndex((a) => a.name === '风格');
  if (styles.length > 0) {
    if (existingStyleAttrIdx >= 0) normalizedAttrs[existingStyleAttrIdx] = { name: '风格', value: styles.join('、') };
    else normalizedAttrs.push({ name: '风格', value: styles.join('、') });
  } else if (existingStyleAttrIdx >= 0) {
    normalizedAttrs.splice(existingStyleAttrIdx, 1);
  }

  return {
    id: String(input.id || base.id || makeId('bp')),
    cardType,
    parentId,
    isTemplate: Boolean(input.isTemplate ?? base.isTemplate ?? false),
    code: String(input.code ?? base.code ?? String(379012776055131400 + Math.floor(Math.random() * 900))).trim(),
    title,
    shortTitle,
    category: String(input.category ?? base.category ?? '3C数码配件 / 手机壳/保护套').trim(),
    mainImages,
    mainVideo,
    mainVideoCover,
    styleTheme: String(input.styleTheme ?? base.styleTheme ?? '').trim(),
    backgroundScene: String(input.backgroundScene ?? base.backgroundScene ?? '').trim(),
    sceneImages,
    detailImages,
    imageSets,
    activeImageSetId,
    imageMeta: input.imageMeta !== undefined
      ? normalizeImageMeta(input.imageMeta, {})
      : normalizeImageMeta(base.imageMeta, {}),
    attributes: normalizedAttrs,
    styles,
    sellingPoints,
    audienceProfile,
    specs,
    // 店铺侧真实规格行数（千帆 variant_ids 个数）；无该字段的历史数据保持 0
    variantCount: Math.max(0, Number(input.variantCount ?? base.variantCount ?? 0) || 0),
    // 规格维度（如 颜色分类 / 手机型号 及其取值）；无该字段的历史数据保持空数组
    variantDimensions: (() => {
      const picked = input.variantDimensions !== undefined ? input.variantDimensions : base.variantDimensions;
      if (!Array.isArray(picked)) return [];
      return picked
        .filter((d) => d && String(d.name || '').trim())
        .map((d) => ({
          name: String(d.name).trim(),
          values: Array.isArray(d.values) ? d.values.map((v) => String(v || '').trim()).filter(Boolean) : [],
        }));
    })(),
    minPrice: Number(input.minPrice ?? base.minPrice ?? 15.0),
    brand: String(input.brand ?? base.brand ?? '通用').trim(),
    publishStatus,
    douyinProductId: String(input.douyinProductId ?? base.douyinProductId ?? '').trim(),
    // 平台归属：商品来自哪个平台店铺（xhs / douyin），缺省空串保持历史数据不变
    platform: String(input.platform ?? base.platform ?? '').trim().toLowerCase(),
    xhsProductId: String(input.xhsProductId ?? base.xhsProductId ?? '').trim(),
    // 主图视频元数据（bucket/path/duration/size…）：与既有 mainVideo 文件名分离，缺省继承 base，显式传 null 清空
    mainVideoMeta: (() => {
      const picked = input.mainVideoMeta !== undefined ? input.mainVideoMeta : base.mainVideoMeta;
      if (!picked || typeof picked !== 'object') return null;
      return { ...picked };
    })(),
    publishedAt: String(input.publishedAt ?? base.publishedAt ?? '').trim(),
    updatedAt: nowIso(),
  };
}

export const FABE_SLIDE_SPECS = [
  { slotIndex: 0, role: 'hook', label: '首图·钩子', maxLines: 2 },
  { slotIndex: 1, role: 'F', label: '副图1·F特征', maxLines: 3 },
  { slotIndex: 2, role: 'A', label: '副图2·A优势', maxLines: 3 },
  { slotIndex: 3, role: 'B', label: '副图3·B利益', maxLines: 3 },
  { slotIndex: 4, role: 'E', label: '副图4·E证据', maxLines: 3 },
];

export function normalizeCopyLines(raw, maxLines = 3, maxCharsPerLine = 16) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/\r?\n/)
      : [];
  const out = [];
  for (const item of arr) {
    const clean = String(item || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    out.push(clean.slice(0, maxCharsPerLine));
    if (out.length >= maxLines) break;
  }
  return out;
}

export function normalizeFabeSlides(rawSlides = [], fallbackSlides = null) {
  const src = Array.isArray(rawSlides) ? rawSlides : [];
  const fb = Array.isArray(fallbackSlides) ? fallbackSlides : [];
  return FABE_SLIDE_SPECS.map((spec, idx) => {
    const item = src.find((x) => Number(x?.slotIndex) === idx || String(x?.role || '').toUpperCase() === spec.role.toUpperCase())
      || src[idx]
      || fb[idx]
      || {};
    const lines = normalizeCopyLines(item.lines ?? item.copy ?? '', spec.maxLines, idx === 0 ? 14 : 16);
    return {
      slotIndex: idx,
      role: spec.role,
      label: spec.label,
      maxLines: spec.maxLines,
      lines,
    };
  });
}

export function normalizeCoverStyle(val = '') {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'clean' || s === 'none' || s === 'pure') return 'clean';
  if (s === 'douyin_punch' || s === 'douyin_center' || s === 'douyin') return 'douyin_punch';
  if (s === 'douyin_pill' || s === 'red_pill' || s === 'pill') return 'douyin_pill';
  if (s === 'tier_list' || s === 'tier' || s === 'rank' || s === 'hang') return 'tier_list';
  if (s === 'scrapbook' || s === 'journal' || s === 'handaccount' || s === 'shouzhuang' || s === '手账') return 'scrapbook';
  if (s === 'xhs_note' || s === 'xingtu' || s === 'xhs') return 'xhs_note';
  return '';
}

export function normalizeTierRows(raw = []) {
  if (!Array.isArray(raw)) return [];
  const validRanks = ['夯', '顶级', '人上人', 'NPC', '拉完了'];
  return raw
    .filter((r) => r && typeof r === 'object')
    .slice(0, 5)
    .map((r, idx) => ({
      rank: validRanks.includes(String(r.rank || '').trim()) ? String(r.rank).trim() : (validRanks[idx] || 'NPC'),
      label: String(r.label || r.name || r.item || '').trim().slice(0, 18),
      sub: String(r.sub || r.verdict || r.reason || '').trim().slice(0, 22),
      highlight: Boolean(r.highlight || idx === 0),
    }))
    .filter((r) => r.label);
}

export function normalizeSceneCopyVariant(raw = {}, idx = 0, existing = null) {
  const base = existing && typeof existing === 'object' ? existing : {};
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = String(src.id || base.id || makeId('var')).trim();
  const letter = String.fromCharCode(65 + (idx % 26));
  const name = String(src.name || base.name || `变体 ${letter}`).trim().slice(0, 24);
  const rawCard = (src.productCard && typeof src.productCard === 'object') ? src.productCard : (base.productCard || {});
  const rawNote = (src.graphicNote && typeof src.graphicNote === 'object') ? src.graphicNote : (base.graphicNote || {});
  const rawVideo = (src.shortVideo && typeof src.shortVideo === 'object') ? src.shortVideo : (base.shortVideo || {});
  return {
    id,
    name,
    productCard: {
      title: String(rawCard.title ?? '').trim().slice(0, 80),
      fabeSlides: normalizeFabeSlides(rawCard.fabeSlides, base.productCard?.fabeSlides),
      slidePlan: normalizeSlidePlan(rawCard.slidePlan ?? base.productCard?.slidePlan, 5),
      scenePreference: normalizeScenePreference(rawCard.scenePreference ?? base.productCard?.scenePreference),
    },
    graphicNote: {
      title: String(rawNote.title ?? '').trim().slice(0, 80),
      coverStyle: normalizeCoverStyle(rawNote.coverStyle ?? base.graphicNote?.coverStyle ?? ''),
      coverLines: normalizeCopyLines(rawNote.coverLines ?? rawNote.coverCopy ?? '', 2, 14),
      tierRows: normalizeTierRows(rawNote.tierRows ?? base.graphicNote?.tierRows ?? []),
      slideCopies: Array.isArray(rawNote.slideCopies)
        ? rawNote.slideCopies.slice(0, 9).map((x) => String(x || '').trim().slice(0, 28))
        : (Array.isArray(base.graphicNote?.slideCopies) ? base.graphicNote.slideCopies : []),
      slidePlan: normalizeSlidePlan(rawNote.slidePlan ?? base.graphicNote?.slidePlan, 5),
      scenePreference: normalizeScenePreference(rawNote.scenePreference ?? base.graphicNote?.scenePreference),
      body: String(rawNote.body ?? rawNote.description ?? '').trim().slice(0, 800),
      hashtags: normalizeHashtags(rawNote.hashtags ?? rawNote.tags, []),
    },
    shortVideo: {
      title: String(rawVideo.title ?? '').trim().slice(0, 80),
      coverLines: normalizeCopyLines(rawVideo.coverLines ?? rawVideo.coverCopy ?? '', 2, 14),
      slidePlan: normalizeSlidePlan(rawVideo.slidePlan ?? base.shortVideo?.slidePlan, 3),
      scenePreference: normalizeScenePreference(rawVideo.scenePreference ?? base.shortVideo?.scenePreference),
      script: String(rawVideo.script ?? '').trim().slice(0, 800),
      body: String(rawVideo.body ?? rawVideo.description ?? '').trim().slice(0, 800),
      hashtags: normalizeHashtags(rawVideo.hashtags ?? rawVideo.tags, []),
    },
    engine: String(src.engine ?? base.engine ?? 'scene-fabe-rules').trim(),
    fallbackReason: String(src.fallbackReason ?? base.fallbackReason ?? '').trim().slice(0, 200),
    createdAt: String(base.createdAt || src.createdAt || nowIso()),
    updatedAt: String(src.updatedAt || nowIso()),
  };
}

export function normalizeSceneImage(item = {}, idx = 0) {
  const rawVars = Array.isArray(item?.variants) ? item.variants : [];
  const seenVar = new Set();
  const variants = [];
  for (let i = 0; i < rawVars.length; i += 1) {
    const v = normalizeSceneCopyVariant(rawVars[i], i);
    if (seenVar.has(v.id)) v.id = makeId('var');
    seenVar.add(v.id);
    variants.push(v);
  }
  const wantedVar = String(item?.activeVariantId || '').trim();
  const activeVariantId = variants.some((v) => v.id === wantedVar)
    ? wantedVar
    : (variants[0]?.id || '');
  return {
    id: String(item?.id || makeId('scn')).trim(),
    topic: String(item?.topic || '').trim().slice(0, 48),
    funnelTier: String(item?.funnelTier || '').trim().slice(0, 12),
    angleTag: String(item?.angleTag || '').trim().slice(0, 16),
    painTrigger: String(item?.painTrigger || '').trim().slice(0, 100),
    conversionHook: String(item?.conversionHook || '').trim().slice(0, 120),
    kocAngle: String(item?.kocAngle || '').trim().slice(0, 140),
    visualSuggestion: String(item?.visualSuggestion || '').trim().slice(0, 100),
    scene: String(item?.scene || item?.topic || `使用场景 ${idx + 1}`).trim().slice(0, 80),
    sellingPoint: String(item?.sellingPoint || '').trim().slice(0, 32),
    painPoint: String(item?.painPoint || '').trim().slice(0, 120),
    visualSetting: String(item?.visualSetting || '').trim().slice(0, 220),
    image: String(item?.image || '').trim(),
    coverImage: String(item?.coverImage || '').trim(),
    coverStyle: normalizeCoverStyle(item?.coverStyle ?? ''),
    matchedImages: Array.isArray(item?.matchedImages)
      ? item.matchedImages.map((x) => String(x || '').trim()).filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 9)
      : [],
    coverRole: String(item?.coverRole || '').trim().slice(0, 16),
    matchSummary: String(item?.matchSummary || '').trim().slice(0, 120),
    bgSceneRefId: String(item?.bgSceneRefId || '').trim(),
    sceneLibraryId: String(item?.sceneLibraryId || '').trim(),
    sceneSource: item?.sceneSource === 'real_shot' ? 'real_shot' : (item?.sceneSource === 'ai_generated' ? 'ai_generated' : ''),
    prompt: String(item?.prompt || '').trim().slice(0, 800),
    aspectRatio: String(item?.aspectRatio || '3:4').trim() || '3:4',
    variants,
    activeVariantId,
    createdAt: String(item?.createdAt || nowIso()),
    updatedAt: String(item?.updatedAt || nowIso()),
  };
}

export function normalizeSceneImages(raw, fallback = []) {
  const src = Array.isArray(raw) ? raw : (Array.isArray(fallback) ? fallback : []);
  const out = [];
  const seen = new Set();
  for (let i = 0; i < src.length; i += 1) {
    const it = src[i];
    if (!it || typeof it !== 'object') continue;
    const norm = normalizeSceneImage(it, i);
    if (!norm.image && !norm.scene) continue;
    if (seen.has(norm.id)) norm.id = makeId('scn');
    seen.add(norm.id);
    out.push(norm);
  }
  return out.slice(0, 12);
}

export const PRODUCT_IMAGE_ROLES = ['上机背面', '音量键侧面', '相机键侧面', '底部孔位', '上机正面', '裸壳图'];
export const SLIDE_WANT_ROLES = new Set(['痛点损失', ...PRODUCT_IMAGE_ROLES]);

export function normalizeImageMeta(raw, fallback = {}) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? raw
    : ((fallback && typeof fallback === 'object' && !Array.isArray(fallback)) ? fallback : {});
  const out = {};
  let count = 0;
  for (const [fn, val] of Object.entries(src)) {
    const key = String(fn || '').trim();
    if (!key || !val || typeof val !== 'object') continue;
    const role = String(val.role || '').trim().slice(0, 12);
    const rawTags = Array.isArray(val.tags)
      ? val.tags
      : typeof val.tags === 'string'
        ? val.tags.split(/[\s,，、/|#]+/)
        : [];
    const tags = [];
    for (const t of rawTags) {
      const clean = String(t || '').replace(/^#+/, '').trim().slice(0, 16);
      if (clean && !tags.includes(clean)) tags.push(clean);
      if (tags.length >= 6) break;
    }
    const visualDesc = String(val.visualDesc || '').trim().slice(0, 120);
    const visualHook = String(val.visualHook || '').trim().slice(0, 60);
    const rawViewSide = String(val.viewSide || '').trim();
    const viewSide = ['back', 'front_screen', 'side'].includes(rawViewSide) ? rawViewSide : '';
    const indexedAt = String(val.indexedAt || '').trim();
    if (!role && tags.length === 0 && !visualDesc && !visualHook && !viewSide) continue;
    out[key] = {
      role,
      tags,
      ...(visualDesc ? { visualDesc } : {}),
      ...(visualHook ? { visualHook } : {}),
      ...(viewSide ? { viewSide } : {}),
      ...(indexedAt ? { indexedAt } : {}),
    };
    count += 1;
    if (count >= 60) break;
  }
  return out;
}

export function normalizeSlidePlan(raw, maxItems = 5) {
  const src = Array.isArray(raw) ? raw : [];
  const out = [];
  for (let i = 0; i < src.length && out.length < maxItems; i += 1) {
    const it = src[i];
    if (!it || typeof it !== 'object') continue;
    const rawRole = String(it.wantRole || it.role || '').trim().slice(0, 12);
    const wantRole = SLIDE_WANT_ROLES.has(rawRole) ? rawRole : rawRole;
    const rawTags = Array.isArray(it.wantTags)
      ? it.wantTags
      : typeof it.wantTags === 'string'
        ? it.wantTags.split(/[\s,，、/|#]+/)
        : [];
    const wantTags = [];
    for (const t of rawTags) {
      const clean = String(t || '').replace(/^#+/, '').trim().slice(0, 16);
      if (clean && !wantTags.includes(clean)) wantTags.push(clean);
      if (wantTags.length >= 5) break;
    }
    out.push({
      slotIndex: Number.isInteger(it.slotIndex) ? it.slotIndex : out.length,
      intent: String(it.intent || '').trim().slice(0, 36),
      wantRole,
      wantTags,
      overlayCopy: String(it.overlayCopy || '').trim().slice(0, 28),
      needBgSwap: it.needBgSwap === true,
    });
  }
  return out;
}

export function normalizeScenePreference(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const spaceType = String(raw.spaceType || '').trim().slice(0, 16);
  const mood = String(raw.mood || '').trim().slice(0, 32);
  const audienceSignal = String(raw.audienceSignal || '').trim().slice(0, 32);
  const needBgSwap = raw.needBgSwap === true;
  if (!spaceType && !mood && !audienceSignal && !needBgSwap) return null;
  return { spaceType, mood, audienceSignal, needBgSwap };
}

export const SCENE_SPACE_TYPES = ['咖啡馆', '工位桌搭', '居家卧室', '居家客厅', '居家餐桌', '穿衣镜', '车内通勤', '商务酒店', '户外街拍', '日常桌面'];
export const PAIN_SCENE_TYPES = ['损失痛点', '新机磨损', '按键磕损', '发黄对比', '摔机现场'];
export const SCENE_CAMERA_ANGLES = ['微俯拍', '平视', '俯拍', '对镜拍'];
export const SCENE_LIGHTINGS = ['自然光', '暖室内光', '柔和散射光', '冷白光'];

export function normalizeSceneLibraryItem(item = {}, idx = 0) {
  const image = String(item?.image || '').trim();
  const rawSource = String(item?.source || '').trim();
  const source = rawSource === 'ai_generated' ? 'ai_generated' : 'real_shot';
  const rawKind = String(item?.assetKind || '').trim().toLowerCase();
  const assetKind = rawKind === 'pain' ? 'pain' : (rawKind === 'hand' ? 'hand' : 'scene');
  const rawTags = Array.isArray(item?.audienceTags)
    ? item.audienceTags
    : typeof item?.audienceTags === 'string'
      ? item.audienceTags.split(/[\s,，、/|#]+/)
      : [];
  const audienceTags = [];
  for (const t of rawTags) {
    const clean = String(t || '').replace(/^#+/, '').trim().slice(0, 16);
    if (clean && !audienceTags.includes(clean)) audienceTags.push(clean);
    if (audienceTags.length >= 6) break;
  }
  const spaceType = String(item?.spaceType || '').trim().slice(0, 16) || (assetKind === 'pain' ? '损失痛点' : (assetKind === 'hand' ? '手模参考' : '日常桌面'));
  const cameraAngle = String(item?.cameraAngle || '').trim().slice(0, 16) || '微俯拍';
  const lighting = String(item?.lighting || '').trim().slice(0, 16) || '自然光';
  const name = String(item?.name || item?.scene || `${assetKind === 'pain' ? '痛点实拍' : (assetKind === 'hand' ? '手模参考' : `${spaceType}实拍`)} ${idx + 1}`).trim().slice(0, 48);
  return {
    id: String(item?.id || makeId('scl')).trim(),
    image,
    source,
    assetKind,
    name,
    spaceType,
    audienceTags,
    cameraAngle,
    lighting,
    notes: String(item?.notes || item?.visualSetting || '').trim().slice(0, 160),
    visualDesc: String(item?.visualDesc || '').trim().slice(0, 120),
    visualHook: String(item?.visualHook || '').trim().slice(0, 60),
    indexedAt: String(item?.indexedAt || '').trim(),
    useCount: Math.max(0, Number(item?.useCount) || 0),
    exposure: Math.max(0, Number(item?.exposure) || 0),
    orders: Math.max(0, Number(item?.orders) || 0),
    gmv: Math.max(0, Number(item?.gmv) || 0),
    createdAt: String(item?.createdAt || nowIso()),
    updatedAt: String(item?.updatedAt || nowIso()),
  };
}

export function normalizeSceneLibrary(raw) {
  const src = Array.isArray(raw) ? raw : [];
  const out = [];
  const seenIds = new Set();
  const seenImgs = new Set();
  for (let i = 0; i < src.length; i += 1) {
    const it = src[i];
    if (!it || typeof it !== 'object') continue;
    const norm = normalizeSceneLibraryItem(it, i);
    if (!norm.image) continue;
    if (seenImgs.has(norm.image)) continue;
    if (seenIds.has(norm.id)) norm.id = makeId('scl');
    seenIds.add(norm.id);
    seenImgs.add(norm.image);
    out.push(norm);
  }
  return out.slice(0, 120);
}

export function normalizeHashtags(raw, fallback = []) {
  const src = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,，、/|#]+/)
      : Array.isArray(fallback)
        ? fallback
        : [];
  const out = [];
  for (const item of src) {
    const clean = String(item || '').replace(/^#+/, '').trim().slice(0, 20);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out.slice(0, 12);
}

export const NOTE_TYPES = new Set(['cart', 'organic']);
export const CONTENT_ANGLE_KEYS = new Set(['color_compare', 'pitfall_list', 'real_test', 'honest_dissuade', 'poll_help']);

export function normalizeNoteType(raw, fallback = 'cart') {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'organic' || s === '非挂车' || s === '非挂车图文') return 'organic';
  if (s === 'cart' || s === '挂车' || s === '挂车图文') return 'cart';
  return NOTE_TYPES.has(fallback) ? fallback : 'cart';
}

export function normalizeContentAngle(raw, fallback = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (CONTENT_ANGLE_KEYS.has(s)) return s;
  if (/配色|颜值|对比/.test(s)) return 'color_compare';
  if (/踩坑|避雷|清单|避坑/.test(s)) return 'pitfall_list';
  if (/实测|较真|实录|体验/.test(s)) return 'real_test';
  if (/劝退|优缺点|缺点|坦诚/.test(s)) return 'honest_dissuade';
  if (/帮选|争议|投票|提问/.test(s)) return 'poll_help';
  return CONTENT_ANGLE_KEYS.has(fallback) ? fallback : '';
}

export function normalizeViralBlueprint(raw, fallback = null) {
  const src = raw && typeof raw === 'object' ? raw : (fallback && typeof fallback === 'object' ? fallback : null);
  if (!src) return null;
  const toList = (arr, maxItems, maxLen) => (Array.isArray(arr) ? arr : [])
    .map((x) => String(x || '').trim().slice(0, maxLen))
    .filter((x, i, a) => x && a.indexOf(x) === i)
    .slice(0, maxItems);
  const hookFormula = String(src.hookFormula || '').trim().slice(0, 80);
  const angleType = normalizeContentAngle(src.angleType, '');
  const slideStructure = toList(src.slideStructure, 6, 48);
  const commentPainPoints = toList(src.commentPainPoints, 5, 48);
  if (!hookFormula && !angleType && slideStructure.length === 0 && commentPainPoints.length === 0) {
    return null;
  }
  return {
    hookFormula,
    angleType,
    slideStructure,
    commentPainPoints,
  };
}

export function normalizeGraphicNote(input = {}, existing = null) {
  const base = existing || {};
  const id = String(input.id || base.id || makeId('note')).trim();
  const paradigm = NOTE_PARADIGMS.has(input.paradigm)
    ? input.paradigm
    : (NOTE_PARADIGMS.has(base.paradigm) ? base.paradigm : '开箱实测');
  const imageMode = NOTE_IMAGE_MODES.has(input.imageMode)
    ? input.imageMode
    : (NOTE_IMAGE_MODES.has(base.imageMode) ? base.imageMode : 'ai_ugc');
  const noteType = normalizeNoteType(input.noteType ?? base.noteType, 'cart');
  const contentAngle = normalizeContentAngle(input.contentAngle ?? base.contentAngle, '');
  const rawPubStatus = input.publishStatus ?? base.publishStatus;
  const publishStatus = PROFILE_PUBLISH_STATUSES.has(rawPubStatus) ? rawPubStatus : 'unpublished';
  const rawImages = Array.isArray(input.images) ? input.images : (base.images || []);
  return {
    id,
    platform: String(input.platform ?? base.platform ?? '').trim(),
    xhsNoteId: String(input.xhsNoteId ?? base.xhsNoteId ?? '').trim(),
    photosAlbumName: String(input.photosAlbumName ?? base.photosAlbumName ?? '').trim(),
    photosImportedAt: String(input.photosImportedAt ?? base.photosImportedAt ?? '').trim(),
    contentType: 'note',
    noteType,
    assetOnly: Boolean(input.assetOnly ?? base.assetOnly ?? false),
    contentAngle,
    baseProfileId: String(input.baseProfileId ?? base.baseProfileId ?? '').trim(),
    douyinProductId: String(input.douyinProductId ?? base.douyinProductId ?? '').trim(),
    paradigm,
    imageMode,
    aspectRatio: String(input.aspectRatio ?? base.aspectRatio ?? '3:4').trim() || '3:4',
    title: String(input.title ?? base.title ?? '').trim(),
    body: String(input.body ?? base.body ?? '').trim(),
    funnelTier: String(input.funnelTier ?? base.funnelTier ?? '').trim().slice(0, 12),
    hashtags: input.hashtags !== undefined
      ? normalizeHashtags(input.hashtags, [])
      : normalizeHashtags(base.hashtags, []),
    viralRefId: String(input.viralRefId ?? base.viralRefId ?? '').trim(),
    images: rawImages.map((x) => String(x || '').trim()).filter(Boolean),
    liveMedia: (Array.isArray(input.liveMedia) ? input.liveMedia : (Array.isArray(base.liveMedia) ? base.liveMedia : []))
      .filter((m) => m && (m.image || m.video))
      .slice(0, 9)
      .map((m) => ({
        image: String(m.image || '').trim(),
        video: String(m.video || '').trim(),
        pvtZip: String(m.pvtZip || '').trim(),
        isLive: Boolean(m.isLive || m.video),
        ...(m.viewSide ? { viewSide: String(m.viewSide).trim() } : {}),
        ...(Number.isFinite(Number(m.slideIndex)) ? { slideIndex: Number(m.slideIndex) } : {}),
      })),
    hasLivePhoto: Boolean(
      input.hasLivePhoto
      ?? base.hasLivePhoto
      ?? (Array.isArray(input.liveMedia) && input.liveMedia.some((m) => m && (m.isLive || m.video)))
      ?? (Array.isArray(base.liveMedia) && base.liveMedia.some((m) => m && (m.isLive || m.video))),
    ),
    styleTheme: String(input.styleTheme ?? base.styleTheme ?? '').trim(),
    backgroundScene: String(input.backgroundScene ?? base.backgroundScene ?? '').trim(),
    targetAudience: String(input.targetAudience ?? base.targetAudience ?? '').trim(),
    usageScene: String(input.usageScene ?? base.usageScene ?? '').trim(),
    sceneId: String(input.sceneId ?? base.sceneId ?? '').trim(),
    sceneLibraryId: String(input.sceneLibraryId ?? base.sceneLibraryId ?? '').trim(),
    appliedFactorIds: Array.isArray(input.appliedFactorIds)
      ? [...new Set(input.appliedFactorIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 12)
      : (Array.isArray(base.appliedFactorIds) ? base.appliedFactorIds.slice(0, 12) : []),
    factorMeta: (input.factorMeta && typeof input.factorMeta === 'object')
      ? {
        titleHook: String(input.factorMeta.titleHook || '').trim().slice(0, 24),
        objection: String(input.factorMeta.objection || '').trim().slice(0, 48),
        coverRole: String(input.factorMeta.coverRole || '').trim().slice(0, 16),
        commentHook: String(input.factorMeta.commentHook || '').trim().slice(0, 24),
        topicPillar: String(input.factorMeta.topicPillar || '').trim().slice(0, 24),
      }
      : ((base.factorMeta && typeof base.factorMeta === 'object') ? { ...base.factorMeta } : null),
    lastGenConfig: (input.lastGenConfig && typeof input.lastGenConfig === 'object')
      ? {
        replicateOutputMode: String(input.lastGenConfig.replicateOutputMode || '').trim(),
        liveReplicateEditMode: String(input.lastGenConfig.liveReplicateEditMode || '').trim(),
        sceneImageId: String(input.lastGenConfig.sceneImageId || '').trim(),
        handImageId: String(input.lastGenConfig.handImageId || '').trim(),
        selectedBaseImages: Array.isArray(input.lastGenConfig.selectedBaseImages)
          ? input.lastGenConfig.selectedBaseImages.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 9)
          : [],
        jimengVideoModel: String(input.lastGenConfig.jimengVideoModel || '').trim(),
        jimengVideoResolution: String(input.lastGenConfig.jimengVideoResolution || '').trim(),
        enableUnlimited: input.lastGenConfig.enableUnlimited !== undefined ? Boolean(input.lastGenConfig.enableUnlimited) : true,
        jimengModel: String(input.lastGenConfig.jimengModel || '').trim(),
        jimengResolution: String(input.lastGenConfig.jimengResolution || '').trim(),
        aspectRatio: String(input.lastGenConfig.aspectRatio || '3:4').trim() || '3:4',
        coverStyle: String(input.lastGenConfig.coverStyle || '').trim(),
        liveMotionPrompt: String(input.lastGenConfig.liveMotionPrompt || '').trim(),
      }
      : ((base.lastGenConfig && typeof base.lastGenConfig === 'object') ? { ...base.lastGenConfig } : null),
    coverRole: String(input.coverRole ?? base.coverRole ?? '').trim().slice(0, 16),
    angleTag: String(input.angleTag ?? base.angleTag ?? '').trim().slice(0, 16),
    variantId: String(input.variantId ?? base.variantId ?? '').trim(),
    topic: String(input.topic ?? base.topic ?? '').trim().slice(0, 48),
    sellingPoint: String(input.sellingPoint ?? base.sellingPoint ?? '').trim().slice(0, 32),
    comboKey: String(input.comboKey ?? base.comboKey ?? '').trim(),
    parentWinnerRaceId: String(input.parentWinnerRaceId ?? base.parentWinnerRaceId ?? '').trim(),
    variantAxis: String(input.variantAxis ?? base.variantAxis ?? '').trim(),
    expressionSummary: String(input.expressionSummary ?? base.expressionSummary ?? '').trim().slice(0, 60),
    publishStatus,
    douyinNoteId: String(input.douyinNoteId ?? base.douyinNoteId ?? '').trim(),
    publishedAt: String(input.publishedAt ?? base.publishedAt ?? '').trim(),
    updatedAt: nowIso(),
  };
}

export function normalizeShortVideo(input = {}, existing = null) {
  const base = existing || {};
  const id = String(input.id || base.id || makeId('vid')).trim();
  const paradigm = VIDEO_PARADIGMS.has(input.paradigm)
    ? input.paradigm
    : (VIDEO_PARADIGMS.has(base.paradigm) ? base.paradigm : '开箱上手');
  const videoMode = VIDEO_MODES.has(input.videoMode)
    ? input.videoMode
    : (VIDEO_MODES.has(base.videoMode) ? base.videoMode : 'ai_seedance');
  const rawPubStatus = input.publishStatus ?? base.publishStatus;
  const publishStatus = PROFILE_PUBLISH_STATUSES.has(rawPubStatus) ? rawPubStatus : 'unpublished';
  const durationSec = Math.max(3, Math.min(60, Math.round(Number(input.durationSec ?? base.durationSec ?? 5) || 5)));
  return {
    id,
    contentType: 'video',
    baseProfileId: String(input.baseProfileId ?? base.baseProfileId ?? '').trim(),
    douyinProductId: String(input.douyinProductId ?? base.douyinProductId ?? '').trim(),
    paradigm,
    videoMode,
    aspectRatio: String(input.aspectRatio ?? base.aspectRatio ?? '9:16').trim() || '9:16',
    durationSec,
    resolution: String(input.resolution ?? base.resolution ?? '720p').trim() || '720p',
    title: String(input.title ?? base.title ?? '').trim(),
    body: String(input.body ?? base.body ?? '').trim(),
    funnelTier: String(input.funnelTier ?? base.funnelTier ?? '').trim().slice(0, 12),
    hashtags: input.hashtags !== undefined
      ? normalizeHashtags(input.hashtags, [])
      : normalizeHashtags(base.hashtags, []),
    videoFile: String(input.videoFile ?? base.videoFile ?? '').trim(),
    coverImage: String(input.coverImage ?? base.coverImage ?? '').trim(),
    coverCopy: String(input.coverCopy ?? base.coverCopy ?? '').trim(),
    videoPrompt: String(input.videoPrompt ?? base.videoPrompt ?? '').trim(),
    targetAudience: String(input.targetAudience ?? base.targetAudience ?? '').trim(),
    usageScene: String(input.usageScene ?? base.usageScene ?? '').trim(),
    sceneId: String(input.sceneId ?? base.sceneId ?? '').trim(),
    sceneLibraryId: String(input.sceneLibraryId ?? base.sceneLibraryId ?? '').trim(),
    appliedFactorIds: Array.isArray(input.appliedFactorIds)
      ? [...new Set(input.appliedFactorIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 12)
      : (Array.isArray(base.appliedFactorIds) ? base.appliedFactorIds.slice(0, 12) : []),
    factorMeta: (input.factorMeta && typeof input.factorMeta === 'object')
      ? {
        titleHook: String(input.factorMeta.titleHook || '').trim().slice(0, 24),
        objection: String(input.factorMeta.objection || '').trim().slice(0, 48),
        coverRole: String(input.factorMeta.coverRole || '').trim().slice(0, 16),
        commentHook: String(input.factorMeta.commentHook || '').trim().slice(0, 24),
        topicPillar: String(input.factorMeta.topicPillar || '').trim().slice(0, 24),
      }
      : ((base.factorMeta && typeof base.factorMeta === 'object') ? { ...base.factorMeta } : null),
    coverRole: String(input.coverRole ?? base.coverRole ?? '').trim().slice(0, 16),
    angleTag: String(input.angleTag ?? base.angleTag ?? '').trim().slice(0, 16),
    variantId: String(input.variantId ?? base.variantId ?? '').trim(),
    topic: String(input.topic ?? base.topic ?? '').trim().slice(0, 48),
    sellingPoint: String(input.sellingPoint ?? base.sellingPoint ?? '').trim().slice(0, 32),
    comboKey: String(input.comboKey ?? base.comboKey ?? '').trim(),
    parentWinnerRaceId: String(input.parentWinnerRaceId ?? base.parentWinnerRaceId ?? '').trim(),
    variantAxis: String(input.variantAxis ?? base.variantAxis ?? '').trim(),
    expressionSummary: String(input.expressionSummary ?? base.expressionSummary ?? '').trim().slice(0, 60),
    publishStatus,
    douyinVideoId: String(input.douyinVideoId ?? base.douyinVideoId ?? '').trim(),
    publishedAt: String(input.publishedAt ?? base.publishedAt ?? '').trim(),
    updatedAt: nowIso(),
  };
}

export function normalizeViralRef(input = {}, existing = null) {
  const base = existing || {};
  const id = String(input.id || base.id || makeId('vr'));
  const rawPlatform = String(input.platform ?? base.platform ?? '').trim().toLowerCase();
  const platform = rawPlatform === 'douyin' || rawPlatform === 'xiaohongshu'
    ? rawPlatform
    : (/douyin\.com|iesdouyin\.com/i.test(String(input.sourceUrl ?? base.sourceUrl ?? ''))
      ? 'douyin'
      : (/xiaohongshu\.com|xhslink\.com/i.test(String(input.sourceUrl ?? base.sourceUrl ?? '')) ? 'xiaohongshu' : ''));
  const images = Array.isArray(input.images)
    ? input.images.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 9)
    : (Array.isArray(base.images) ? base.images.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 9) : []);
  const imageUrl = String(input.imageUrl ?? base.imageUrl ?? images[0] ?? '').trim();
  const rawLiveMedia = Array.isArray(input.liveMedia)
    ? input.liveMedia
    : (Array.isArray(base.liveMedia) ? base.liveMedia : []);
  const liveMedia = rawLiveMedia
    .filter((m) => m && (m.image || m.video))
    .slice(0, 9)
    .map((m) => ({
      image: String(m.image || '').trim(),
      video: String(m.video || '').trim(),
      ...(m.pvtZip ? { pvtZip: String(m.pvtZip).trim() } : {}),
      isLive: Boolean(m.isLive || m.video),
    }));
  const hasLivePhoto = input.hasLivePhoto !== undefined
    ? Boolean(input.hasLivePhoto)
    : (Array.isArray(input.liveMedia)
      ? liveMedia.some((m) => m.isLive || m.video)
      : Boolean(base.hasLivePhoto ?? liveMedia.some((m) => m.isLive || m.video)));
  const rawStats = (input.stats && typeof input.stats === 'object') ? input.stats : (base.stats && typeof base.stats === 'object' ? base.stats : {});
  return {
    id,
    contentType: normalizeContentType(input.contentType ?? base.contentType, 'note'),
    platform,
    patrolStatus: String(input.patrolStatus ?? base.patrolStatus ?? '').trim(),
    author: String(input.author ?? base.author ?? '').trim().slice(0, 40),
    code: String(input.code || base.code || id.toUpperCase()),
    title: String(input.title ?? base.title ?? '未命名爆款参考').trim(),
    body: String(input.body ?? base.body ?? '').trim().slice(0, 1200),
    hashtags: input.hashtags !== undefined
      ? normalizeHashtags(input.hashtags, [])
      : normalizeHashtags(base.hashtags, []),
    images: images.length > 0 ? images : (imageUrl ? [imageUrl] : []),
    liveMedia,
    hasLivePhoto,
    imageUrl,
    comments: Array.isArray(input.comments)
      ? input.comments.map((c) => String(c || '').trim().slice(0, 160)).filter(Boolean).slice(0, 8)
      : (Array.isArray(base.comments) ? base.comments.slice(0, 8) : []),
    stats: {
      likes: String(rawStats.likes || '').trim().slice(0, 16),
      collects: String(rawStats.collects || '').trim().slice(0, 16),
      comments: String(rawStats.comments || '').trim().slice(0, 16),
      shares: String(rawStats.shares || '').trim().slice(0, 16),
    },
    hasOrder: Boolean(input.hasOrder ?? base.hasOrder ?? false),
    refStats: String(input.refStats ?? base.refStats ?? '新导入参考').trim(),
    sourceText: String(input.sourceText ?? base.sourceText ?? '').trim().slice(0, 2000),
    sourceUrl: String(input.sourceUrl ?? base.sourceUrl ?? '').trim().slice(0, 500),
    blueprint: input.blueprint !== undefined
      ? normalizeViralBlueprint(input.blueprint, null)
      : normalizeViralBlueprint(base.blueprint, null),
    deconstructedPrompt: String(input.deconstructedPrompt ?? base.deconstructedPrompt ?? '').trim(),
    updatedAt: nowIso(),
  };
}

export function normalizeQueueItem(input = {}, existing = null) {
  const base = existing || {};
  const publishStatus = PUBLISH_STATUSES.has(input.publishStatus)
    ? input.publishStatus
    : (base.publishStatus || 'ready');
  const inferredType = (input.videoId || base.videoId || input.douyinVideoId || base.douyinVideoId)
    ? 'video'
    : (input.noteId || base.noteId || input.xhsNoteId || base.xhsNoteId ? 'note' : 'card');
  const contentType = normalizeContentType(input.contentType ?? base.contentType ?? inferredType, 'card');
  const noteType = contentType === 'note' ? normalizeNoteType(input.noteType ?? base.noteType, 'cart') : '';
  return {
    id: String(input.id || base.id || makeId('q')),
    contentType,
    platform: String(input.platform ?? base.platform ?? '').trim(),
    ...(noteType ? { noteType } : {}),
    baseProfileId: String(input.baseProfileId ?? base.baseProfileId ?? '').trim(),
    imageSetId: String(input.imageSetId ?? base.imageSetId ?? '').trim(),
    sceneId: String(input.sceneId ?? base.sceneId ?? '').trim(),
    sceneLibraryId: String(input.sceneLibraryId ?? base.sceneLibraryId ?? '').trim(),
    appliedFactorIds: Array.isArray(input.appliedFactorIds)
      ? [...new Set(input.appliedFactorIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 12)
      : (Array.isArray(base.appliedFactorIds) ? base.appliedFactorIds.slice(0, 12) : []),
    factorMeta: (input.factorMeta && typeof input.factorMeta === 'object')
      ? {
        titleHook: String(input.factorMeta.titleHook || '').trim().slice(0, 24),
        objection: String(input.factorMeta.objection || '').trim().slice(0, 48),
        coverRole: String(input.factorMeta.coverRole || '').trim().slice(0, 16),
        commentHook: String(input.factorMeta.commentHook || '').trim().slice(0, 24),
        topicPillar: String(input.factorMeta.topicPillar || '').trim().slice(0, 24),
      }
      : ((base.factorMeta && typeof base.factorMeta === 'object') ? { ...base.factorMeta } : null),
    coverRole: String(input.coverRole ?? base.coverRole ?? '').trim().slice(0, 16),
    angleTag: String(input.angleTag ?? base.angleTag ?? '').trim().slice(0, 16),
    variantId: String(input.variantId ?? base.variantId ?? '').trim(),
    topic: String(input.topic ?? base.topic ?? '').trim().slice(0, 48),
    sellingPoint: String(input.sellingPoint ?? base.sellingPoint ?? '').trim().slice(0, 32),
    comboKey: String(input.comboKey ?? base.comboKey ?? '').trim(),
    parentWinnerRaceId: String(input.parentWinnerRaceId ?? base.parentWinnerRaceId ?? '').trim(),
    variantAxis: String(input.variantAxis ?? base.variantAxis ?? '').trim(),
    expressionSummary: String(input.expressionSummary ?? base.expressionSummary ?? '').trim().slice(0, 60),
    noteId: String(input.noteId ?? base.noteId ?? '').trim(),
    videoId: String(input.videoId ?? base.videoId ?? '').trim(),
    skuBind: String(input.skuBind ?? base.skuBind ?? '').trim(),
    title: String(input.title ?? base.title ?? '').trim(),
    price: Number(input.price ?? base.price ?? 0),
    image: String(input.image ?? base.image ?? '').trim(),
    tags: String(input.tags ?? base.tags ?? '').trim(),
    checked: input.checked !== undefined ? Boolean(input.checked) : (base.checked !== undefined ? base.checked : true),
    qcPassed: input.qcPassed !== undefined ? Boolean(input.qcPassed) : (base.qcPassed !== undefined ? base.qcPassed : true),
    qcError: String(input.qcError ?? base.qcError ?? '').trim(),
    publishStatus,
    publishError: String(input.publishError ?? base.publishError ?? '').trim(),
    douyinProductId: String(input.douyinProductId ?? base.douyinProductId ?? '').trim(),
    xhsProductId: String(input.xhsProductId ?? base.xhsProductId ?? '').trim(),
    douyinNoteId: String(input.douyinNoteId ?? base.douyinNoteId ?? '').trim(),
    xhsNoteId: String(input.xhsNoteId ?? base.xhsNoteId ?? '').trim(),
    douyinVideoId: String(input.douyinVideoId ?? base.douyinVideoId ?? '').trim(),
    proofImage: String(input.proofImage ?? base.proofImage ?? '').trim(),
    createdAt: base.createdAt || input.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}

export function computeRaceStatus({ exposure, browse = 0, orders, daysZeroExposure, cleanDays = 7, currentStatus = '' }) {
  if (currentStatus === '已下架') return '已下架';
  if (Number(orders) > 0) return '优胜加推';
  const effectiveReach = Number(exposure) > 0 ? Number(exposure) : Number(browse || 0);
  if (effectiveReach === 0 && Number(daysZeroExposure) >= Number(cleanDays)) return '待下架';
  return '观察中';
}

export function sanitizeRaceTitle(rawTitle = '', { contentType = 'card', preferredTitle = '' } = {}) {
  const pref = String(preferredTitle || '').trim();
  const raw = pref || String(rawTitle || '').trim();
  if (!raw) return '';
  if (contentType !== 'note' && contentType !== 'video') {
    return raw.replace(/\s+/g, ' ').trim();
  }
  let text = raw.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || raw;
  const withoutHash = text.replace(/\s+#[^\s#]+[\s\S]*$/, '').trim();
  if (withoutHash.length >= 2) text = withoutHash;
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length > 1) {
    const kept = [parts[0]];
    for (let i = 1; i < parts.length; i += 1) {
      const tok = parts[i];
      const tail = parts.slice(i).join(' ');
      const headLen = kept.join(' ').length;
      const looksLikeBody = (tok.length >= 10 || /[，。！？：；]/.test(tok))
        && ((tail.length >= 16 && /[，。！？：；]/.test(tail)) || (headLen >= 8 && tail.length >= 24));
      if (looksLikeBody) break;
      kept.push(tok);
    }
    text = kept.join(' ');
  }
  return text.replace(/\s+/g, ' ').trim();
}

export function normalizeRaceMetric(input = {}, existing = null, cleanDays = 7) {
  const base = existing || {};
  const exposure = Math.max(0, Math.round(Number(input.exposure ?? base.exposure ?? 0)));
  // 观看（千帆 browse_num）：与曝光分开存，绝不混用/冒充曝光
  const browse = Math.max(0, Math.round(Number(input.browse ?? base.browse ?? 0)));
  // 封面点击率 CTR（百分比 0~100，保留两位小数；若未直接回传且同时具备真实曝光与观看则自动推导）
  const rawCtrInput = input.ctr ?? input.coverClickRate ?? base.ctr ?? 0;
  const parsedCtr = (() => {
    const s = String(rawCtrInput ?? '').trim();
    if (!s) return 0;
    const n = Number(s.replace(/[^0-9.-]/g, ''));
    if (!Number.isFinite(n) || n <= 0) return 0;
    const pct = (!s.includes('%') && n <= 1) ? (n * 100) : n;
    return Math.min(100, Math.round(pct * 100) / 100);
  })();
  const ctr = parsedCtr > 0
    ? parsedCtr
    : (exposure > 0 && browse > 0 ? Math.min(100, Math.round((browse / exposure) * 10000) / 100) : 0);
  const clicks = Math.max(0, Math.round(Number(input.clicks ?? base.clicks ?? 0)));
  const orders = Math.max(0, Math.round(Number(input.orders ?? base.orders ?? 0)));
  const daysZeroExposure = Math.max(0, Math.round(Number(input.daysZeroExposure ?? base.daysZeroExposure ?? 0)));
  const daysOnline = Math.max(daysZeroExposure, Math.round(Number(input.daysOnline ?? base.daysOnline ?? daysZeroExposure)));
  const rawStatus = input.status ?? base.status;
  const status = RACE_STATUSES.has(rawStatus)
    ? rawStatus
    : computeRaceStatus({ exposure, browse, orders, daysZeroExposure, cleanDays });
  const inferredType = (input.videoId || base.videoId || input.douyinVideoId || base.douyinVideoId)
    ? 'video'
    : (input.noteId || base.noteId || input.douyinNoteId || base.douyinNoteId || input.xhsNoteId || base.xhsNoteId ? 'note' : 'card');
  const contentType = normalizeContentType(input.contentType ?? base.contentType ?? inferredType, 'card');

  const price = Number(input.price ?? base.price ?? 19.9);
  const rawGmv = input.gmv !== undefined ? Number(input.gmv) : Number(base.gmv);
  const gmv = Number.isFinite(rawGmv) && rawGmv > 0
    ? Math.round(rawGmv * 100) / 100
    : Math.round(orders * Math.max(0, price) * 100) / 100;

  return {
    id: String(input.id || base.id || makeId('race')),
    contentType,
    platform: String(input.platform ?? base.platform ?? '').trim(),
    xhsNoteId: String(input.xhsNoteId ?? base.xhsNoteId ?? '').trim(),
    likes: Math.max(0, Math.round(Number(input.likes ?? base.likes ?? 0))),
    saves: Math.max(0, Math.round(Number(input.saves ?? base.saves ?? 0))),
    comments: Math.max(0, Math.round(Number(input.comments ?? base.comments ?? 0))),
    shares: Math.max(0, Math.round(Number(input.shares ?? base.shares ?? 0))),
    itemId: String(input.itemId ?? base.itemId ?? '').trim(),
    baseProfileId: String(input.baseProfileId ?? base.baseProfileId ?? '').trim(),
    imageSetId: String(input.imageSetId ?? base.imageSetId ?? '').trim(),
    sceneId: String(input.sceneId ?? base.sceneId ?? '').trim(),
    sceneLibraryId: String(input.sceneLibraryId ?? base.sceneLibraryId ?? '').trim(),
    appliedFactorIds: Array.isArray(input.appliedFactorIds)
      ? [...new Set(input.appliedFactorIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 12)
      : (Array.isArray(base.appliedFactorIds) ? base.appliedFactorIds.slice(0, 12) : []),
    factorMeta: (input.factorMeta && typeof input.factorMeta === 'object')
      ? {
        titleHook: String(input.factorMeta.titleHook || '').trim().slice(0, 24),
        objection: String(input.factorMeta.objection || '').trim().slice(0, 48),
        coverRole: String(input.factorMeta.coverRole || '').trim().slice(0, 16),
        commentHook: String(input.factorMeta.commentHook || '').trim().slice(0, 24),
        topicPillar: String(input.factorMeta.topicPillar || '').trim().slice(0, 24),
      }
      : ((base.factorMeta && typeof base.factorMeta === 'object') ? { ...base.factorMeta } : null),
    coverRole: String(input.coverRole ?? base.coverRole ?? '').trim().slice(0, 16),
    angleTag: String(input.angleTag ?? base.angleTag ?? '').trim().slice(0, 16),
    variantId: String(input.variantId ?? base.variantId ?? '').trim(),
    topic: String(input.topic ?? base.topic ?? '').trim().slice(0, 48),
    sellingPoint: String(input.sellingPoint ?? base.sellingPoint ?? '').trim().slice(0, 32),
    comboKey: String(input.comboKey ?? base.comboKey ?? '').trim(),
    parentWinnerRaceId: String(input.parentWinnerRaceId ?? base.parentWinnerRaceId ?? '').trim(),
    variantAxis: String(input.variantAxis ?? base.variantAxis ?? '').trim(),
    expressionSummary: String(input.expressionSummary ?? base.expressionSummary ?? '').trim().slice(0, 60),
    noteId: String(input.noteId ?? base.noteId ?? '').trim(),
    videoId: String(input.videoId ?? base.videoId ?? '').trim(),
    douyinProductId: String(input.douyinProductId ?? base.douyinProductId ?? '').trim(),
    douyinNoteId: String(input.douyinNoteId ?? base.douyinNoteId ?? '').trim(),
    douyinVideoId: String(input.douyinVideoId ?? base.douyinVideoId ?? '').trim(),
    title: sanitizeRaceTitle(input.title ?? base.title ?? '', { contentType }),
    image: String(input.image ?? base.image ?? '001.jpg').trim(),
    price,
    gmv,
    tags: String(input.tags ?? base.tags ?? '').trim(),
    exposure,
    browse,
    ctr,
    clicks,
    orders,
    daysZeroExposure,
    daysOnline,
    status,
    proofImage: String(input.proofImage ?? base.proofImage ?? '').trim(),
    delistProofImage: String(input.delistProofImage ?? base.delistProofImage ?? '').trim(),
    negativeKeywords: Array.isArray(input.negativeKeywords)
      ? input.negativeKeywords.map((x) => String(x).trim()).filter(Boolean)
      : (base.negativeKeywords || []),
    createdAt: String(base.createdAt || input.createdAt || nowIso()),
    updatedAt: nowIso(),
    metricsSyncedAt: String(input.metricsSyncedAt ?? base.metricsSyncedAt ?? '').trim(),
  };
}

export function normalizeComplianceRedline(input = {}, existing = null) {
  const base = existing || {};
  const phrase = String(typeof input === 'string' ? input : (input.phrase ?? base.phrase ?? '')).trim().slice(0, 40);
  if (!phrase) return null;
  return {
    id: String((typeof input === 'object' && input?.id) || base.id || makeId('red')).trim(),
    phrase,
    reason: String((typeof input === 'object' && input?.reason) ?? base.reason ?? '平台合规红线（永久禁用）').trim().slice(0, 80),
    createdAt: String(base.createdAt || (typeof input === 'object' && input?.createdAt) || nowIso()),
  };
}

export function normalizeAgentTask(input = {}, existing = null) {
  const base = existing || {};
  const command = ATOMIC_COMMANDS.has(input.command) ? input.command : (base.command || 'generate_image');
  const status = TASK_STATUSES.has(input.status) ? input.status : (base.status || 'pending');
  return {
    taskId: String(input.taskId || base.taskId || makeId('tsk')),
    command,
    prompt: String(input.prompt ?? base.prompt ?? '').trim(),
    sessionId: String(input.sessionId ?? base.sessionId ?? '').trim(),
    runnerMode: String(input.runnerMode ?? base.runnerMode ?? 'script'),
    contextRefs: {
      ...(base.contextRefs || {}),
      ...(input.contextRefs || {}),
    },
    checkpoints: {
      ...(base.checkpoints || {}),
      ...(input.checkpoints || {}),
    },
    jitterSec: input.jitterSec || base.jitterSec || (command === 'publish_product' ? [15, 45] : null),
    status,
    stepIndex: Number(input.stepIndex ?? base.stepIndex ?? 0),
    logs: Array.isArray(input.logs) ? input.logs : (base.logs || []),
    authPrompt: input.authPrompt !== undefined ? input.authPrompt : (base.authPrompt || null),
    fallbackContext: input.fallbackContext !== undefined ? input.fallbackContext : (base.fallbackContext || null),
    elapsedMs: Number(input.elapsedMs ?? base.elapsedMs ?? 0),
    resultIds: Array.isArray(input.resultIds) ? input.resultIds : (base.resultIds || []),
    resultLines: Array.isArray(input.resultLines) ? input.resultLines : (base.resultLines || []),
    error: String(input.error ?? base.error ?? '').trim(),
    createdAt: base.createdAt || input.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}

export function normalizeAutopilotState(input = {}, existing = null) {
  const base = existing || {};
  const intervalMin = Math.max(5, Math.min(240, Math.round(Number(input.intervalMin ?? base.intervalMin ?? 30))));
  const dailyLiveTarget = Math.max(1, Math.min(50, Math.round(Number(input.dailyLiveTarget ?? base.dailyLiveTarget ?? 6))));
  const dailyNoteTarget = Math.max(1, Math.min(30, Math.round(Number(input.dailyNoteTarget ?? base.dailyNoteTarget ?? 3))));
  const rawFeed = Array.isArray(input.feed) ? input.feed : (Array.isArray(base.feed) ? base.feed : []);
  return {
    enabled: Boolean(input.enabled !== undefined ? input.enabled : (base.enabled ?? false)),
    intervalMin,
    dailyLiveTarget,
    dailyNoteTarget,
    autoPatrol: input.autoPatrol !== undefined ? Boolean(input.autoPatrol) : (base.autoPatrol !== undefined ? Boolean(base.autoPatrol) : true),
    autoGenerateLive: input.autoGenerateLive !== undefined ? Boolean(input.autoGenerateLive) : (base.autoGenerateLive !== undefined ? Boolean(base.autoGenerateLive) : true),
    autoAssembleNote: input.autoAssembleNote !== undefined ? Boolean(input.autoAssembleNote) : (base.autoAssembleNote !== undefined ? Boolean(base.autoAssembleNote) : true),
    autoSyncMetrics: input.autoSyncMetrics !== undefined ? Boolean(input.autoSyncMetrics) : (base.autoSyncMetrics !== undefined ? Boolean(base.autoSyncMetrics) : true),
    autoEvolve: input.autoEvolve !== undefined ? Boolean(input.autoEvolve) : (base.autoEvolve !== undefined ? Boolean(base.autoEvolve) : true),
    currentStage: String(input.currentStage ?? base.currentStage ?? 'idle').trim() || 'idle',
    currentStatusText: String(input.currentStatusText ?? base.currentStatusText ?? '待机中 · 开启自动驾驶后系统将按规则自主巡检、造 Live、组图文与迭代').trim(),
    lastTickAt: String(input.lastTickAt ?? base.lastTickAt ?? '').trim(),
    nextTickAt: String(input.nextTickAt ?? base.nextTickAt ?? '').trim(),
    lastMetricsSyncAt: String(input.lastMetricsSyncAt ?? base.lastMetricsSyncAt ?? '').trim(),
    feed: rawFeed.slice(0, 30),
    updatedAt: nowIso(),
  };
}
