// Lightweight atomic JSON store for dsh-ecom-autopilot.
// Strictly imports ONLY 001.jpg, 002.jpg, 003.jpg from 素材/ on first seed (ignores all .MP4 videos).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_SEED_IMAGES,
  buildSpecImagesMap,
  isAllowedImageFile,
  isAllowedVideoFile,
  normalizeImageSet,
  normalizeProfile,
  normalizeSceneLibrary,
  normalizeSceneLibraryItem,
  nowIso,
  todayDateString,
} from './models.mjs';
import { checkQueueItemConsistency } from './guards.mjs';
import { ensurePlatformState } from './platforms/registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..');

function resolveDefaultMediaRoot() {
  const candidates = [
    process.env.ECOM_AUTOPILOT_MEDIA_ROOT,
    path.resolve(DEFAULT_PLUGIN_ROOT, '..', '..', '素材'),
    path.resolve(DEFAULT_PLUGIN_ROOT, '..', '素材'),
    '/Users/cz/project/agent/素材',
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

export const DEFAULT_MEDIA_ROOT = resolveDefaultMediaRoot();
const IS_NODE_MODULES_INSTALL = DEFAULT_PLUGIN_ROOT.includes(`${path.sep}node_modules${path.sep}`);
// 在线安装/更新（位于 node_modules 内）时，数据目录固定落在 ~/.dsh/ecom-autopilot/plugin/data，
// 确保每次点击 DeepSeek Harness 在线更新绝不覆盖或丢失用户商品、笔记与素材。
export const DEFAULT_DATA_DIR = IS_NODE_MODULES_INSTALL
  ? path.join(os.homedir(), '.dsh', 'ecom-autopilot', 'plugin', 'data')
  : path.join(DEFAULT_PLUGIN_ROOT, 'data');
export const DEFAULT_DATA_FILE = process.env.ECOM_AUTOPILOT_DATA
  || path.join(DEFAULT_DATA_DIR, 'store.json');

export function scanSeedImages(mediaRoot = DEFAULT_MEDIA_ROOT) {
  const imported = [];
  for (const name of ALLOWED_SEED_IMAGES) {
    if (!isAllowedImageFile(name)) continue;
    const full = path.join(mediaRoot, name);
    if (fs.existsSync(full)) {
      imported.push(name);
    }
  }
  return imported.length > 0 ? imported : [...ALLOWED_SEED_IMAGES];
}

export function buildSeedState(mediaRoot = DEFAULT_MEDIA_ROOT) {
  const imgs = scanSeedImages(mediaRoot);
  const img1 = imgs[0] || '001.jpg';
  const img2 = imgs[1] || img1;
  const img3 = imgs[2] || img1;
  const ts = nowIso();
  const today = todayDateString();

  const baseProfiles = [
    normalizeProfile({
      id: 'bp1',
      cardType: '主卡',
      parentId: null,
      code: '379012776055131379',
      title: '适用iPhone18ProMax高透透明手机壳 德国拜耳TPU硅胶软边防摔壳',
      shortTitle: '18PM高透防摔壳',
      category: '3C数码及配件 > 手机及配件 > 手机保护套/壳',
      mainImages: [img1, img2, img3],
      detailImages: [],
      imageSets: [
        {
          id: 'set_1',
          name: '套图1',
          title: '适用iPhone18ProMax高透透明手机壳 德国拜耳TPU硅胶软边防摔壳',
          mainImages: [img1, img2, img3],
          detailImages: [],
          specImages: { 高透经典版: img1, 高透MagSafe磁吸版: img3, 四角气囊防摔版: img2 },
        },
        {
          id: 'set_bp3_sub',
          name: '套图2',
          title: '适用iPhone18ProMax透明壳 超薄裸机手感 商务极简防摔款',
          tags: '德国拜耳TPU, 抗黄变',
          mainImages: [img3, img1],
          detailImages: [],
          publishStatus: 'published',
          douyinProductId: '379012776055131381',
        },
        {
          id: 'set_bp4_sub',
          name: '套图3',
          title: 'iPhone18ProMax透明防尘网保护套 轻薄软壳基础款',
          tags: '防尘网, 轻薄软壳',
          mainImages: [img2, img1],
          detailImages: [],
          publishStatus: 'published',
          douyinProductId: '379012776055131382',
        },
      ],
      activeImageSetId: 'set_1',
      attributes: [
        { name: '型号', value: 'iPhone 18 Pro Max' },
        { name: '功能', value: '防摔 / 抗黄变 / 高透' },
        { name: '工艺', value: '一体注塑 / 德国拜耳TPU' },
        { name: '镜头防护设计', value: '全包加高镜头框' },
        { name: '生产厂家', value: '厘米科技' },
      ],
      specs: [
        { color: '高透经典版', model: 'iPhone 18 Pro Max', price: 19.9, stock: 999, skuCode: '61092146552231153118', previewImg: img1 },
        { color: '高透MagSafe磁吸版', model: 'iPhone 18 Pro Max', price: 24.9, stock: 999, skuCode: '61092146552151115318', previewImg: img3 },
        { color: '四角气囊防摔版', model: 'iPhone 18 Pro Max', price: 16.9, stock: 999, skuCode: '61092146552231153119', previewImg: img2 },
      ],
      minPrice: 15.0,
      brand: '通用',
      updatedAt: ts,
    }),
    normalizeProfile({
      id: 'bp2',
      cardType: '主卡',
      parentId: null,
      code: '379012776055131380',
      title: '适用iPhone18ProMax磨砂肤感透明壳 防指纹抗手汗全包保护套',
      shortTitle: '18PM磨砂防指纹壳',
      category: '3C数码及配件 > 手机及配件 > 手机保护套/壳',
      mainImages: [img2, img3],
      detailImages: [],
      attributes: [
        { name: '型号', value: 'iPhone 18 Pro Max' },
        { name: '功能', value: '防指纹 / 防手汗 / 抗摔' },
        { name: '工艺', value: '微磨砂AG工艺' },
        { name: '镜头防护设计', value: '开孔式镜头防护' },
        { name: '生产厂家', value: '厘米科技' },
      ],
      specs: [
        { color: '磨砂防指纹版', model: 'iPhone 18 Pro Max', price: 22.9, stock: 500, skuCode: '61092146552231153211', previewImg: img2 },
        { color: '买一送一组合装', model: 'iPhone 18 Pro Max', price: 29.9, stock: 300, skuCode: '61092146552231153212', previewImg: img3 },
      ],
      minPrice: 18.0,
      brand: '通用',
      updatedAt: ts,
    }),
  ];

  const viralRefs = [
    {
      id: 'vr1',
      code: 'VR1',
      title: '桌面极简高透主图 · 竞品爆款',
      imageUrl: img1,
      hasOrder: true,
      refStats: '点击率 6.8%',
      deconstructedPrompt: '1:1 居中装机实拍，深色磨砂桌面与冷调侧光，左上角德国拜耳抗黄卖点角标，锁定透明背板与镜头框像素细节。',
      updatedAt: ts,
    },
    {
      id: 'vr2',
      code: 'VR2',
      title: 'MagSafe 磁吸吸力对比图 · 爆款',
      imageUrl: img3,
      hasOrder: false,
      refStats: '转化率 4.2%',
      deconstructedPrompt: '45° 侧拍突出磁吸环光晕与稳固吸附场景，极简办公桌自然光背景，右下角加高镜头防摔卖点贴纸。',
      updatedAt: ts,
    },
  ];

  const queue = [
    {
      id: 'q_001',
      baseProfileId: 'bp1',
      skuBind: '高透经典版',
      title: '适用iPhone18ProMax透明手机壳 德国拜耳TPU抗黄变防摔',
      price: 19.9,
      image: img1,
      tags: '德国拜耳TPU, 抗黄变, 裸机手感',
      checked: true,
      qcPassed: true,
      qcError: '',
      publishStatus: 'ready',
      publishError: '',
      douyinProductId: '',
      createdAt: ts,
      updatedAt: ts,
    },
    {
      id: 'q_002',
      baseProfileId: 'bp1',
      skuBind: '高透MagSafe磁吸版',
      title: 'iPhone18ProMax磁吸透明壳 MagSafe强磁超薄裸机手感',
      price: 24.9,
      image: img3,
      tags: 'MagSafe强磁, 超薄裸机, 镜头全包',
      checked: true,
      qcPassed: true,
      qcError: '',
      publishStatus: 'ready',
      publishError: '',
      douyinProductId: '',
      createdAt: ts,
      updatedAt: ts,
    },
    {
      id: 'q_003',
      baseProfileId: 'bp1',
      skuBind: '四角气囊防摔版',
      title: '苹果18ProMax全包镜头透明壳 四角气囊抗摔保护套',
      price: 16.9,
      image: img2,
      tags: '四角气囊, 镜头全包, 抗摔保护',
      checked: true,
      qcPassed: true,
      qcError: '',
      publishStatus: 'ready',
      publishError: '',
      douyinProductId: '',
      createdAt: ts,
      updatedAt: ts,
    },
  ];

  const raceMetrics = [
    {
      id: 'race_001',
      itemId: 'q_seed_1',
      baseProfileId: 'bp1',
      imageSetId: 'set_bp3_sub',
      douyinProductId: '379012776055131381',
      title: '适用iPhone18ProMax透明壳 超薄裸机手感 商务极简防摔款',
      image: img3,
      price: 19.9,
      tags: '德国拜耳TPU, 抗黄变',
      exposure: 2150,
      orders: 2,
      daysZeroExposure: 0,
      daysOnline: 4,
      status: '优胜加推',
      negativeKeywords: [],
      updatedAt: ts,
    },
    {
      id: 'race_002',
      itemId: 'q_seed_2',
      baseProfileId: 'bp1',
      imageSetId: '',
      douyinProductId: '379012776055131379',
      title: '适用iPhone18ProMax高透透明手机壳 德国拜耳TPU硅胶软边防摔壳',
      image: img1,
      price: 19.9,
      tags: '高透晶莹, 硅胶软边',
      exposure: 520,
      orders: 0,
      daysZeroExposure: 0,
      daysOnline: 2,
      status: '观察中',
      negativeKeywords: [],
      updatedAt: ts,
    },
    {
      id: 'race_003',
      itemId: 'q_seed_3',
      baseProfileId: 'bp1',
      imageSetId: 'set_bp4_sub',
      douyinProductId: '379012776055131382',
      title: 'iPhone18ProMax透明防尘网保护套 轻薄软壳基础款',
      image: img2,
      price: 16.9,
      tags: '防尘网, 轻薄软壳',
      exposure: 0,
      orders: 0,
      daysZeroExposure: 7,
      daysOnline: 7,
      status: '待下架',
      negativeKeywords: ['防尘网', '轻薄软壳基础款'],
      updatedAt: ts,
    },
  ];

  for (const item of queue) {
    const p = baseProfiles.find((x) => x.id === item.baseProfileId);
    const qc = checkQueueItemConsistency(item, p);
    item.qcPassed = qc.ok;
    item.qcError = qc.reason || '';
  }

  return {
    version: 1,
    mediaRoot,
    importedSeedImages: imgs,
    baseProfiles,
    graphicNotes: [],
    shortVideos: [],
    sceneLibrary: [],
    viralRefs,
    queue,
    raceMetrics,
    tasks: [],
    negativeKeywords: ['防尘网', '轻薄软壳基础款'],
    complianceRedlines: [],
    quota: {
      dailyCardLimit: 3,
      cleanDays: 7,
      dailyPublishLimit: 20,
      dailyDelistLimit: 20,
      publishedToday: 0,
      delistedToday: 0,
      lastQuotaDate: today,
    },
    updatedAt: ts,
  };
}

// 无损迁移：将历史「副卡」合并为对应母体商品的「套图」，并自动重映射队列/赛马/图文/视频/文案引用
export function migrateSubCardsToImageSets(state) {
  if (!state || !Array.isArray(state.baseProfiles)) return false;
  const byId = new Map(state.baseProfiles.map((p) => [p.id, p]));
  const subs = state.baseProfiles.filter((p) => p && (p.cardType === '副卡' || p.parentId));
  if (subs.length === 0) return false;

  const resolveRootParent = (sub) => {
    const visited = new Set([sub.id]);
    let cur = sub;
    while (cur && cur.parentId && !visited.has(cur.parentId)) {
      visited.add(cur.parentId);
      const next = byId.get(cur.parentId);
      if (!next) break;
      cur = next;
    }
    return cur && cur.id !== sub.id ? cur : null;
  };

  const remapped = new Map(); // subId -> { parentId, imageSetId }
  const mergedIds = new Set();

  // 按创建/逆序遍历，让较早的副卡排在套图2、较新的排在后面
  for (let i = subs.length - 1; i >= 0; i -= 1) {
    const sub = subs[i];
    const root = resolveRootParent(sub);
    if (!root) {
      // 无有效母体则直接扶正为独立商品，不丢失数据
      sub.cardType = '主卡';
      sub.parentId = null;
      continue;
    }
    if (!Array.isArray(root.imageSets) || root.imageSets.length === 0) {
      root.imageSets = [normalizeImageSet({
        id: 'set_1',
        name: '套图1',
        title: root.title,
        mainImages: root.mainImages || [],
        mainVideo: root.mainVideo || '',
        mainVideoCover: root.mainVideoCover || '',
        detailImages: [],
        specImages: buildSpecImagesMap(root.specs || []),
      }, 0)];
      root.activeImageSetId = root.imageSets[0].id;
    }
    const setId = `set_${sub.id}`;
    if (!root.imageSets.some((s) => s.id === setId)) {
      const nextNum = root.imageSets.length + 1;
      root.imageSets.push(normalizeImageSet({
        id: setId,
        name: `套图${nextNum}`,
        title: sub.title || root.title,
        styleTheme: sub.styleTheme || '',
        backgroundScene: sub.backgroundScene || '',
        mainImages: Array.isArray(sub.mainImages) ? sub.mainImages : [],
        detailImages: [],
        specImages: buildSpecImagesMap(sub.specs || []),
        publishStatus: sub.publishStatus || 'unpublished',
        douyinProductId: sub.douyinProductId || '',
        updatedAt: sub.updatedAt || nowIso(),
      }, nextNum - 1));
    }
    // 合并副卡上可能新生成的场景图到母体商品
    if (Array.isArray(sub.sceneImages) && sub.sceneImages.length > 0) {
      root.sceneImages = Array.isArray(root.sceneImages) ? root.sceneImages : [];
      for (const sc of sub.sceneImages) {
        if (sc && sc.image && !root.sceneImages.some((x) => x.image === sc.image)) {
          root.sceneImages.push(sc);
        }
      }
    }
    remapped.set(sub.id, { parentId: root.id, imageSetId: setId });
    mergedIds.add(sub.id);
  }

  if (mergedIds.size === 0) return false;
  state.baseProfiles = state.baseProfiles.filter((p) => !mergedIds.has(p.id));

  for (const q of (state.queue || [])) {
    const hit = remapped.get(q.baseProfileId);
    if (hit) {
      q.baseProfileId = hit.parentId;
      if (!q.imageSetId && (!q.contentType || q.contentType === 'card')) q.imageSetId = hit.imageSetId;
    }
  }
  for (const r of (state.raceMetrics || [])) {
    const hit = remapped.get(r.baseProfileId);
    if (hit) {
      r.baseProfileId = hit.parentId;
      if (!r.imageSetId && (!r.contentType || r.contentType === 'card')) r.imageSetId = hit.imageSetId;
    }
  }
  for (const n of (state.graphicNotes || [])) {
    const hit = remapped.get(n.baseProfileId);
    if (hit) n.baseProfileId = hit.parentId;
  }
  for (const v of (state.shortVideos || [])) {
    const hit = remapped.get(v.baseProfileId);
    if (hit) v.baseProfileId = hit.parentId;
  }
  return true;
}

export class Store {
  constructor(options = {}) {
    this.dataFile = options.dataFile
      || (options.pluginRoot ? path.join(options.pluginRoot, 'data', 'store.json') : DEFAULT_DATA_FILE);
    this.mediaRoot = options.mediaRoot || DEFAULT_MEDIA_ROOT;
    this.uploadsDir = options.uploadsDir || path.join(path.dirname(this.dataFile), 'uploads');
    this._state = null;
  }

  ensureDirs() {
    fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
    fs.mkdirSync(this.uploadsDir, { recursive: true });
  }

  read() {
    if (fs.existsSync(this.dataFile)) {
      try {
        const mtimeMs = fs.statSync(this.dataFile).mtimeMs;
        if (!this._state || this._lastMtimeMs !== mtimeMs) {
          const raw = fs.readFileSync(this.dataFile, 'utf8');
          this._state = JSON.parse(raw);
          if (!Array.isArray(this._state.graphicNotes)) this._state.graphicNotes = [];
          if (!Array.isArray(this._state.shortVideos)) this._state.shortVideos = [];
          delete this._state.copyPacks;
          if (!Array.isArray(this._state.complianceRedlines)) this._state.complianceRedlines = [];
          if (!Array.isArray(this._state.promptFactors)) this._state.promptFactors = [];
          let sceneLibBootstrapped = false;
          if (!Array.isArray(this._state.sceneLibrary)) {
            this._state.sceneLibrary = [];
            const seenImgs = new Set();
            for (const bp of (this._state.baseProfiles || [])) {
              for (const sc of (bp?.sceneImages || [])) {
                if (!sc || !sc.image || seenImgs.has(sc.image)) continue;
                seenImgs.add(sc.image);
                const isAi = /^(gen_scene_|scene_)|jimeng/i.test(sc.image);
                const item = normalizeSceneLibraryItem({
                  image: sc.image,
                  source: isAi ? 'ai_generated' : 'real_shot',
                  name: sc.scene || '实拍场景',
                  notes: sc.visualSetting || '',
                }, this._state.sceneLibrary.length);
                this._state.sceneLibrary.push(item);
                if (!sc.sceneLibraryId) sc.sceneLibraryId = item.id;
                sceneLibBootstrapped = true;
              }
            }
          } else {
            this._state.sceneLibrary = normalizeSceneLibrary(this._state.sceneLibrary);
            for (const sl of this._state.sceneLibrary) {
              if (sl.source === 'real_shot' && /^(gen_scene_|scene_)|jimeng/i.test(sl.image)) {
                sl.source = 'ai_generated';
                sceneLibBootstrapped = true;
              }
            }
          }
          const migrated = migrateSubCardsToImageSets(this._state) || sceneLibBootstrapped
            || ensurePlatformState(this._state);
          this._lastMtimeMs = mtimeMs;
          if (migrated) this.persist();
        }
        return this._state;
      } catch {
        if (this._state) return this._state;
      }
    }
    if (!this._state) {
      this._state = buildSeedState(this.mediaRoot);
      ensurePlatformState(this._state);
      this.persist();
    }
    return this._state;
  }

  persist() {
    this.ensureDirs();
    if (!this._state) this._state = buildSeedState(this.mediaRoot);
    this._state.updatedAt = nowIso();
    const tmp = `${this.dataFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this._state, null, 2), 'utf8');
    fs.renameSync(tmp, this.dataFile);
    try { this._lastMtimeMs = fs.statSync(this.dataFile).mtimeMs; } catch { /* ignore */ }
    return this._state;
  }

  mutate(fn) {
    const state = this.read();
    const snapshot = typeof structuredClone === 'function' ? structuredClone(state) : JSON.parse(JSON.stringify(state));
    try {
      const result = fn(state);
      this.persist();
      return result;
    } catch (err) {
      // 校验/写入中途抛错时回滚内存状态，避免校验失败留下半写入脏数据
      this._state = snapshot;
      throw err;
    }
  }

  reset() {
    this._state = buildSeedState(this.mediaRoot);
    this.persist();
    return this._state;
  }

  isUploadedImage(filename) {
    const base = path.basename(String(filename || '').trim());
    if (!base || !isAllowedImageFile(base)) return false;
    return fs.existsSync(path.join(this.uploadsDir, base));
  }

  resolveMediaFile(filename) {
    const base = path.basename(String(filename || '').trim());
    if (!base || !isAllowedImageFile(base)) return null;
    const candidates = [
      path.join(this.uploadsDir, base),
      path.join(this.mediaRoot, base),
      path.join('/Users/cz/project/agent/素材', base),
    ];
    for (const full of candidates) {
      if (fs.existsSync(full)) return full;
    }
    return null;
  }

  saveUploadedImage(originalName, buffer) {
    const ext = path.extname(String(originalName || '')).toLowerCase() || '.jpg';
    const safeBase = path.basename(String(originalName || 'upload.jpg'), ext)
      .replace(/[^\w\u4e00-\u9fa5-]/g, '_')
      .slice(0, 40) || 'img';
    const finalName = `${safeBase}_${Date.now().toString(36)}${ext}`;
    if (!isAllowedImageFile(finalName)) {
      throw new Error(`仅支持图片格式，已拒绝文件：${originalName}`);
    }
    this.ensureDirs();
    fs.writeFileSync(path.join(this.uploadsDir, finalName), buffer);
    return finalName;
  }

  resolveVideoFile(filename) {
    const base = path.basename(String(filename || '').trim());
    if (!base || !isAllowedVideoFile(base)) return null;
    const candidates = [
      path.join(this.uploadsDir, base),
      path.join(this.mediaRoot, base),
      path.join('/Users/cz/project/agent/素材', base),
    ];
    for (const full of candidates) {
      if (fs.existsSync(full)) return full;
    }
    return null;
  }

  saveUploadedVideo(originalName, buffer) {
    const ext = path.extname(String(originalName || '')).toLowerCase() || '.mp4';
    const safeBase = path.basename(String(originalName || 'main_video.mp4'), ext)
      .replace(/[^\w\u4e00-\u9fa5-]/g, '_')
      .slice(0, 40) || 'vid';
    const finalName = `vid_${safeBase}_${Date.now().toString(36)}${ext}`;
    if (!isAllowedVideoFile(finalName)) {
      throw new Error(`仅支持主图视频格式（MP4/MOV/WEBM），已拒绝文件：${originalName}`);
    }
    this.ensureDirs();
    fs.writeFileSync(path.join(this.uploadsDir, finalName), buffer);
    return finalName;
  }
}
