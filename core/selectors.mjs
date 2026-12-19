// Hot-reloadable external site selectors & optional Image-to-Image API configuration.
// Agent self-healing writes updated selectors back here via `update_site_selectors` so future runs stay 0-Token Script-First.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PLUGIN_ROOT } from './store.mjs';
import { nowIso } from './models.mjs';

export const DEFAULT_SELECTORS_FILE = process.env.ECOM_AUTOPILOT_SELECTORS
  || path.join(DEFAULT_PLUGIN_ROOT, 'data', 'selectors.json');

export const DEFAULT_SELECTORS = {
  version: 2,
  taskSpaceName: 'ecom-autopilot',
  imageApi: {
    enabled: false,
    apiUrl: '',
    apiKey: '',
    model: 'doubao-seedream-3-0-t2i-250415',
  },
  jimeng: {
    homeUrl: 'https://jimeng.jianying.com/ai-tool/generate/?type=image',
    fallbackUrl: 'https://jimeng.jianying.com/ai-tool/home',
    validUrlPatterns: ['/ai-tool/generate', 'type=image'],
    preferProtocol: true,
    defaultModel: '',
    defaultResolution: '1.5k',
    minCreditsToKeep: 0,
    loginTexts: ['欢迎登录即梦', '发送验证码', '扫码登录', '手机号登录', '验证码登录', '立即登录', '登录'],
    loginModalTexts: ['欢迎登录即梦', '发送验证码', '扫码登录', '手机号登录', '即刻登录'],
    uploadMechanism: 'showOpenFilePicker',
    uploadTriggerSelectors: [
      '[role="button"][aria-label="上传参考"]',
      '[aria-label="上传参考"]',
      '[class*="reference-upload"]',
    ],
    uploadFileInputs: [
      'input[type="file"][accept*="image"]',
      'input[type="file"]',
    ],
    uploadTriggerTexts: ['上传参考', '参考图', '导入参考图', '图片参考', '垫图', '上传图片', '参考'],
    promptInputs: [
      'div[contenteditable="true"][aria-label="提示词"]',
      '[contenteditable="true"][role="textbox"][aria-label="提示词"]',
      'div.prompt-editor .tiptap.ProseMirror[contenteditable="true"]',
      'textarea[placeholder*="描述"]',
      'textarea',
    ],
    submitSelectors: [
      'button[aria-label="生成"][data-testid="dreamina.generator.submit"]',
      'button[data-testid="dreamina.generator.submit"]',
      'button[aria-label="生成"]',
    ],
    submitTexts: ['立即生成', '生成图片', '开始生成', '生成'],
    resultImageHints: ['dreamina', 'byteimg', 'jianying', 'tos-cn', 'ibyteimg', 'vlabstatic'],
    hiresResultTemplate: 'aigc_resize_mark:720:720',
    fetchHeaders: { Referer: 'https://jimeng.jianying.com/' },
    minImageWidth: 320,
    waitTimeoutMs: 95000,
  },
  douyin: {
    productListUrl: 'https://fxg.jinritemai.com/ffa/g/list?tab=all',
    metricsUrl: 'https://fxg.jinritemai.com/ffa/g/list',
    loginUrlPatterns: ['login', 'passport', 'verify', 'captcha', 'sso'],
    loginTexts: ['扫码登录', '验证码登录', '密码登录', '滑块验证', '安全验证'],
    searchInputs: [
      'input[placeholder="请输入商品名称/商品ID/商家编码，多条可用逗号隔开"]',
      'input[placeholder*="商品ID"]',
      'input[placeholder*="编码"]',
      'input[placeholder*="商品名称"]',
      'input[placeholder*="搜索"]',
    ],
    searchButtonTexts: ['查询', '搜索'],
    copyButtonTexts: ['发布相似品', '复制商品', '复制'],
    copyFlow: {
      mode: 'publish_similar_product',
      rowActionText: '发布相似品',
      confirmModalTitle: '请确认要进行的操作',
      optionCardText: '发布相似品',
      forbiddenOptionText: '设置渠道品',
      confirmModalText: '确定',
      forbiddenUrlPattern: 'channel-goods-create',
      note: '点击「发布相似品」后会弹出「请确认要进行的操作」弹窗且默认选中「设置渠道品」；必须先点击「发布相似品」选项卡片，再点击「确定」，严禁进入 channel-goods-create 渠道品创建页。',
    },
    titleInputs: [
      'input[placeholder="请输入15-60个字符（8-30个汉字）"]',
      'input[placeholder*="15-60个字符"]',
      'input[placeholder*="8-30个汉字"]',
      'input[placeholder="至少输入8个字（16个字符）以上30个字（60个字符）以下"]',
      'input[placeholder*="商品标题"]',
      'input[placeholder*="标题"]',
      'textarea[placeholder*="标题"]',
    ],
    titleMaxPlatformUnits: 60,
    mainImageInputs: [
      'input[type="file"][accept="image/*"]',
      'input[type="file"][accept*="image"]',
    ],
    mainImageUploadButtonClass: '.material-upload-button',
    submitButtonTexts: ['发布商品', '提交商品', '立即发布', '提交发布'],
    delistButtonTexts: ['下架', '下架商品'],
    confirmButtonTexts: ['确认下架', '确认', '确定'],
    xhrMetricsUrlHints: ['product', 'goods', 'list', 'search', 'item', 'metric', 'compass'],
    waitTimeoutMs: 45000,
  },
  douyinNote: {
    creationUrl: 'https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=creation&from=doudian_pc_graphic_menu',
    managementUrl: 'https://fxg.jinritemai.com/ffa/content-tool/image-text-operation?activeTab=management&from=doudian_pc_graphic_menu',
    analyticsUrl: 'https://compass.jinritemai.com/shop/graphic/graphic-analysis?data_type=23&from_page=%2Fffa%2Fcontent-tool%2Fimage-text-operation&from=doudian_pc_graphic_menu',
    loginUrlPatterns: ['login', 'passport', 'verify', 'captcha', 'sso'],
    loginTexts: ['扫码登录', '验证码登录', '密码登录', '滑块验证', '安全验证'],
    imageFileInputs: [
      'input[type="file"][accept="image/*"][multiple]',
      '.material-upload-button input[type="file"]',
      'input[type="file"][accept*="image"]',
      'input[type="file"]',
    ],
    entryButtonTexts: ['发布图文', '立即创作', '创作图文'],
    entryButtonSelector: 'button:has-text("发布图文")',
    graphicTypeTexts: ['挂车图文'],
    musicRequired: true,
    musicButtonTexts: ['添加音乐'],
    musicTrackSelector: 'div.title-MpMIBp',
    musicTrackSelectors: ['.name-mHgznj', 'div.title-MpMIBp'],
    musicConfirmTexts: ['确定', '确认'],
    cartTitleInput: 'input[placeholder="请输入小黄车标题"]',
    topicTagInput: 'input.auxo-input-tag-input',
    titleInputs: [
      'input[placeholder="请输入标题"]',
      'input[placeholder*="标题"]',
      'textarea[placeholder*="标题"]',
      '[contenteditable="true"][data-placeholder*="标题"]',
    ],
    bodyInputs: [
      '.editor-kit-container[contenteditable="true"]',
      'div[contenteditable="true"][data-placeholder="请输入#关联话题"]',
      'div[contenteditable="true"][data-placeholder*="话题"]',
      'textarea[placeholder*="正文"]',
      'textarea[placeholder*="描述"]',
      'textarea[placeholder*="文案"]',
      'div[contenteditable="true"]',
    ],
    mountProductButtonTexts: ['选择商品', '添加商品', '挂载商品', '关联商品', '添加货架商品', '挂车'],
    mountProductSearchInputs: [
      'input[placeholder*="商品ID"]',
      'input[placeholder*="商品名称"]',
      'input[placeholder*="搜索商品"]',
      'input[placeholder*="搜索"]',
    ],
    publishButtonTexts: ['发布', '发布图文', '立即发布', '确认发布'],
    cleanupActionTexts: ['仅自己可见', '设为私密', '隐藏', '下架', '取消挂车', '删除'],
    confirmButtonTexts: ['确认删除', '确认隐藏', '确认', '确定'],
    xhrAnalyticsUrlHints: ['graphic', 'image_text', 'compass', 'content', 'analysis', 'item', 'list'],
    waitTimeoutMs: 55000,
  },
  douyinVideo: {
    creationUrl: 'https://fxg.jinritemai.com/ffa/content-tool/short-video',
    managementUrl: 'https://fxg.jinritemai.com/ffa/content-tool/short-video',
    analyticsUrl: 'https://compass.jinritemai.com/shop/short-video/video-analysis',
    loginUrlPatterns: ['login', 'passport', 'verify', 'captcha', 'sso'],
    loginTexts: ['扫码登录', '验证码登录', '密码登录', '滑块验证', '安全验证'],
    entryButtonTexts: ['单独发布', '发布视频', '上传视频', '发布短视频', '创作视频'],
    openPublishDrawerFallback: 'div.singlePublish-OWYaAR',
    videoTypeTexts: ['挂车短视频'],
    videoFileInputs: [
      'input[type="file"][accept*="video"]',
      'input[type="file"][accept*="mp4"]',
      'input[type="file"]',
    ],
    titleInputs: [
      'input[placeholder="请输入标题"]',
      'input.titleInput-eynA9k',
      'input[placeholder*="标题"]',
      'textarea[placeholder*="标题"]',
      '[contenteditable="true"][data-placeholder*="标题"]',
    ],
    bodyInputs: [
      'div.zone-container.editor-kit-container[contenteditable="true"]',
      '.editor-kit-container[contenteditable="true"]',
      'div[contenteditable="true"][data-placeholder*="话题"]',
      'textarea[placeholder*="描述"]',
      'textarea[placeholder*="正文"]',
      'textarea[placeholder*="文案"]',
      'div[contenteditable="true"]',
    ],
    cartTitleInput: 'input[placeholder="请输入小黄车标题"]',
    selectProductButton: 'button.auxo-btn-dashed',
    publishNowRadio: 'input[type="radio"][value="1"]',
    mountProductButtonTexts: ['选择商品', '添加商品', '挂载商品', '关联商品', '添加购物车', '挂车'],
    mountProductSearchInputs: [
      'input[placeholder*="商品ID"]',
      'input[placeholder*="商品名称"]',
      'input[placeholder*="搜索商品"]',
      'input[placeholder*="搜索"]',
    ],
    publishButtonTexts: ['发布', '发布视频', '立即发布', '确认发布'],
    cleanupActionTexts: ['仅自己可见', '设为私密', '隐藏', '下架', '取消挂车', '删除'],
    confirmButtonTexts: ['确认删除', '确认隐藏', '确认', '确定'],
    xhrAnalyticsUrlHints: ['video', 'short_video', 'compass', 'content', 'analysis', 'aweme', 'item', 'list'],
    waitTimeoutMs: 75000,
  },
  updatedAt: '',
};

function deepMerge(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  const out = { ...target };
  for (const [k, v] of Object.entries(source)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export class SelectorsStore {
  constructor(filePath = DEFAULT_SELECTORS_FILE) {
    this.filePath = filePath;
    this._cache = null;
    this._mtimeMs = 0;
  }

  read() {
    if (fs.existsSync(this.filePath)) {
      try {
        const mtime = fs.statSync(this.filePath).mtimeMs;
        if (!this._cache || this._mtimeMs !== mtime) {
          const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
          this._cache = deepMerge(DEFAULT_SELECTORS, parsed);
          this._mtimeMs = mtime;
        }
        return this._cache;
      } catch {
        // fall through to defaults
      }
    }
    if (!this._cache) {
      this._cache = deepMerge(DEFAULT_SELECTORS, { updatedAt: nowIso() });
      this.persist();
    }
    return this._cache;
  }

  persist() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (!this._cache) this._cache = deepMerge(DEFAULT_SELECTORS, {});
    this._cache.updatedAt = nowIso();
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this._cache, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
    try { this._mtimeMs = fs.statSync(this.filePath).mtimeMs; } catch { /* ignore */ }
    return this._cache;
  }

  updateSite(site, patch = {}) {
    if (!['jimeng', 'douyin', 'douyinNote', 'douyinVideo', 'imageApi'].includes(site)) {
      throw new Error(`不支持的站点配置：${site}（可选 jimeng / douyin / douyinNote / douyinVideo / imageApi）`);
    }
    const cur = this.read();
    cur[site] = deepMerge(cur[site] || {}, patch);
    this._cache = cur;
    return this.persist();
  }

  getEffectiveImageApi() {
    const cfg = this.read().imageApi || {};
    const apiUrl = String(process.env.ECOM_IMAGE_API_URL || cfg.apiUrl || '').trim();
    const apiKey = String(process.env.ECOM_IMAGE_API_KEY || cfg.apiKey || '').trim();
    const model = String(process.env.ECOM_IMAGE_API_MODEL || cfg.model || 'doubao-seedream-3-0-t2i-250415').trim();
    const enabled = Boolean((cfg.enabled || process.env.ECOM_IMAGE_API_URL) && apiUrl && apiKey);
    return { enabled, apiUrl, apiKey, model };
  }
}
