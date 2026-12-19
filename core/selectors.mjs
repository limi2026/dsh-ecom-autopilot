// Hot-reloadable external site selectors & optional Image-to-Image API configuration.
// Agent self-healing writes updated selectors back here via `update_site_selectors` so future runs stay 0-Token Script-First.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PLUGIN_ROOT } from './store.mjs';
import { platformSelectorsDefaults, allowedSelectorSites } from './platforms/registry.mjs';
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
  // 平台站点选择器全部由 platforms/<id>/selectors.json 声明派生（S3 起内核不再内联抖店三块）。
  ...platformSelectorsDefaults(),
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
    // 白名单由平台包派生：内核共享站点 + 各包 selectorsKeys / sites 键（含 xhsArkNote 这类自愈别名）。
    const allowed = allowedSelectorSites();
    if (!allowed.includes(site)) {
      throw new Error(`不支持的站点配置：${site}（可选 ${allowed.join(' / ')}）`);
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
