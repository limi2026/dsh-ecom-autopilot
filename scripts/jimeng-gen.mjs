// Deterministic ego-browser nodejs script: Jimeng (jimeng.jianying.com) single-reference-image generation.
// Architecture: Protocol-First (Ego CDP Cookies -> credit guard -> live model catalog -> ImageX STS upload ->
// /mweb/v1/aigc_draft/generate blend -> /mweb/v1/get_history_by_ids lossless original) with automatic DOM fallback!
// Uses shared helpers from _common.mjs (emitLog, emitResult, acquireTaskSpace, getOrOpenDomainPage, safeSnapshot).
const fs = await import('node:fs/promises');
const cp = await import('node:child_process');
const crypto = await import('node:crypto');
const path = await import('node:path');

const ORIGIN = 'https://jimeng.jianying.com';
const AID = 513695;
const APP_VERSION = '5.8.0';
const PLATFORM_CODE = '7';
const DRAFT_VERSION = '3.3.32';
const CATALOG_DRAFT_VERSION = '3.3.20';
const WEB_VERSION = '7.5.0';
const WEB_ID = String(Math.floor(Math.random() * 1e18) + 7e18);
const STATUS_FAILED = new Set([30, 40]);
const STATUS_DONE = new Set([21, 50]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Hex(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ((c ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function signJimengUri(uri, deviceTime) {
  return crypto
    .createHash('md5')
    .update(`9e2c|${uri.slice(-7)}|${PLATFORM_CODE}|${APP_VERSION}|${deviceTime}||11ac`)
    .digest('hex');
}

function isPngBuffer(buf) {
  return buf && buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}

function isWebpBuffer(buf) {
  return buf && buf.length >= 12
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WEBP';
}

async function writeRealPng(outputPath, buf) {
  if (isPngBuffer(buf)) {
    await fs.writeFile(outputPath, buf);
    return;
  }
  if (isWebpBuffer(buf)) {
    const tmpWebp = `${outputPath}.tmp.webp`;
    await fs.writeFile(tmpWebp, buf);
    try {
      await new Promise((resolve, reject) => {
        cp.execFile('sips', ['-s', 'format', 'png', tmpWebp, '--out', outputPath], (err) => {
          if (err) reject(err); else resolve();
        });
      });
      await fs.unlink(tmpWebp).catch(() => {});
      return;
    } catch {
      await fs.unlink(tmpWebp).catch(() => {});
    }
  }
  // Convert JPEG/other formats to real PNG via macOS sips so Douyin never rejects .png extension mismatch
  if (buf && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    const tmpJpg = `${outputPath}.tmp.jpg`;
    await fs.writeFile(tmpJpg, buf);
    try {
      await new Promise((resolve, reject) => {
        cp.execFile('sips', ['-s', 'format', 'png', tmpJpg, '--out', outputPath], (err) => {
          if (err) reject(err); else resolve();
        });
      });
      await fs.unlink(tmpJpg).catch(() => {});
      return;
    } catch {
      await fs.unlink(tmpJpg).catch(() => {});
    }
  }
  await fs.writeFile(outputPath, buf);
}

// ── Shared Auth & QR Capture ─────────────────────────────────────────────────
async function detectAuthNeeded(page, sel) {
  const url = await page.url().catch(() => '');
  if (/login|passport|auth/i.test(url)) return { needed: true, modalOpen: true, reason: '即梦页面跳转至登录页', url };
  const probe = await page.evaluate((texts) => {
    const modals = [...document.querySelectorAll('[role="dialog"], .lv-modal-mask, [class*="login-modal"], [class*="login"], [class*="modal"], [class*="passport"]')];
    for (const m of modals) {
      const rect = m.getBoundingClientRect();
      const st = window.getComputedStyle(m);
      if (rect.width < 120 || rect.height < 120 || st.display === 'none' || st.visibility === 'hidden') continue;
      const t = (m.innerText || '').trim();
      if (texts.some((k) => t.includes(k))) {
        return { needed: true, modalOpen: true, reason: '即梦弹出登录窗口' };
      }
    }
    const btns = [...document.querySelectorAll('button, a, [role="button"]')];
    for (const b of btns) {
      const r = b.getBoundingClientRect();
      const st = window.getComputedStyle(b);
      if (r.width < 28 || r.height < 18 || r.top > 120 || st.display === 'none' || st.visibility === 'hidden') continue;
      const t = (b.innerText || '').trim();
      if (t === '登录' || t === '立即登录') {
        b.setAttribute('data-eap-login-btn', '1');
        return { needed: true, modalOpen: false, reason: '即梦当前未登录' };
      }
    }
    return { needed: false, modalOpen: false, reason: '' };
  }, sel.loginModalTexts || ['欢迎登录即梦', '发送验证码', '扫码登录', '手机号登录', '验证码登录']);
  return { ...probe, url };
}

async function dismissPromoModals(page, sel) {
  const loginKeywords = sel.loginModalTexts || ['欢迎登录即梦', '发送验证码', '扫码登录', '手机号登录'];
  for (let i = 0; i < 4; i += 1) {
    const tagged = await page.evaluate((loginKeys) => {
      document.querySelectorAll('[data-eap-promo-close]').forEach((e) => e.removeAttribute('data-eap-promo-close'));
      const modals = [...document.querySelectorAll('[role="dialog"], [class*="modal-content"], [class*="modal-wrap"]')];
      for (const m of modals) {
        const r = m.getBoundingClientRect();
        const st = window.getComputedStyle(m);
        if (r.width < 150 || r.height < 120 || st.display === 'none' || st.visibility === 'hidden') continue;
        const txt = m.innerText || '';
        if (loginKeys.some((k) => txt.includes(k))) return false;
        const closeEl = m.querySelector('button[aria-label="关闭"], [aria-label="关闭"], [class*="close-icon"], [class*="close"]');
        if (closeEl) {
          closeEl.setAttribute('data-eap-promo-close', '1');
          return true;
        }
      }
      return false;
    }, loginKeywords);
    if (!tagged) break;
    await page.click('[data-eap-promo-close="1"]', { label: 'close jimeng promo modal' }).catch(() => {});
    await page.waitForTimeout(450);
  }
}

async function captureAuthQr(page, authCheck) {
  emitLog(1, '检测到即梦需要登录，正在尝试切换「扫码登录」并截取二维码…');
  if (!authCheck.modalOpen) {
    await page.click('[data-eap-login-btn="1"]', { label: 'open jimeng login modal' }).catch(() => {});
    await page.waitForTimeout(1500);
  }

  const switchedQr = await page.evaluate(() => {
    document.querySelectorAll('[data-eap-qr-tab]').forEach((e) => e.removeAttribute('data-eap-qr-tab'));
    const qrTabTexts = ['扫码登录', '抖音扫码', 'App扫码', '二维码登录', '扫码'];
    const els = [...document.querySelectorAll('button, a, div, span, [role="tab"], [role="button"]')];
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.height < 16 || r.width > 240) continue;
      const t = (el.innerText || '').trim();
      if (t && t.length <= 12 && qrTabTexts.some((k) => t === k || t.includes(k))) {
        el.setAttribute('data-eap-qr-tab', '1');
        return true;
      }
    }
    const qrIcon = document.querySelector('[class*="qrcode-switch"], [class*="qr-switch"], [aria-label*="扫码"], [title*="扫码"]');
    if (qrIcon) {
      qrIcon.setAttribute('data-eap-qr-tab', '1');
      return true;
    }
    return false;
  });
  if (switchedQr) {
    await page.click('[data-eap-qr-tab="1"]', { label: 'switch to QR login' }).catch(() => {});
    await page.waitForTimeout(1400);
  }

  const qrDetected = await page.evaluate(() => {
    const candidates = [...document.querySelectorAll('img, canvas')];
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      if (r.width < 90 || r.height < 90 || r.width > 420 || r.height > 420) continue;
      if (Math.abs(r.width - r.height) > 40) continue;
      const cls = String(el.className || '') + ' ' + String(el.parentElement?.className || '');
      const src = String(el.src || '');
      if (/qr|code|scan|passport|login/i.test(cls) || /qr|code|data:image/i.test(src) || el.tagName === 'CANVAS') {
        return true;
      }
    }
    return false;
  });

  let authImage = '';
  if (CONFIG.authScreenshotPath) {
    try {
      await page.screenshot({ path: CONFIG.authScreenshotPath });
      authImage = CONFIG.authScreenshotFilename || '';
    } catch {}
  }
  const authUrl = await page.url().catch(() => authCheck.url || 'https://jimeng.jianying.com/ai-tool/generate/?type=image');

  return {
    ok: false,
    code: 'WAITING_AUTH',
    stage: 'auth',
    qrDetected,
    authImage,
    authUrl,
    reason: qrDetected
      ? '即梦需要登录，请直接扫描下方二维码（扫码完成后点击「我已登录，继续执行」）'
      : '即梦需要登录（当前页面未识别到二维码），请点击下方登录链接完成登录后点击「我已登录，继续执行」',
  };
}

// ── Phase A: Protocol-First Jimeng Reference-Image Generation ────────────────
async function jimengApiCall(page, uri, data, extraParams = {}) {
  const deviceTime = Math.floor(Date.now() / 1000);
  const qs = new URLSearchParams({
    aid: String(AID),
    device_platform: 'web',
    region: 'CN',
    webId: WEB_ID,
    ...extraParams,
  }).toString();
  const sign = signJimengUri(uri, deviceTime);
  const url = `${ORIGIN}${uri}?${qs}`;

  const resp = await page.evaluate(async ({ url: reqUrl, bodyStr, reqHeaders }) => {
    const res = await fetch(reqUrl, {
      method: 'POST',
      credentials: 'include',
      headers: reqHeaders,
      body: bodyStr,
    });
    return { status: res.status, text: await res.text() };
  }, {
    url,
    bodyStr: JSON.stringify(data),
    reqHeaders: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'Device-Time': String(deviceTime),
      Sign: sign,
      'Sign-Ver': '1',
      Appid: String(AID),
      Appvr: APP_VERSION,
      Pf: PLATFORM_CODE,
    },
  });
  const text = resp.text || '';
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`即梦接口返回非 JSON（${uri} HTTP ${resp.status}）：${text.slice(0, 160)}`);
  }
  const retStr = parsed.ret !== undefined ? String(parsed.ret) : '0';
  if (retStr !== '0') {
    const err = new Error(`即梦接口错误 ret=${retStr}：${parsed.errmsg || '未知错误'}`);
    err.ret = retStr;
    if (['401', '1001', '10005', '10006'].includes(retStr) || /未登录|登录|session/i.test(String(parsed.errmsg || ''))) {
      err.isAuthError = true;
    }
    throw err;
  }
  return parsed.data ?? parsed;
}

async function imageXSignedRequest(sts, { method, queryObj, bodyStr = '' }) {
  const host = sts.upload_domain || 'imagex.bytedanceapi.com';
  const region = 'cn-north-1';
  const service = 'imagex';
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const sortedKeys = Object.keys(queryObj).sort();
  const canonicalQS = sortedKeys.map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(queryObj[k])}`).join('&');
  const payloadHash = sha256Hex(bodyStr);
  const headersMap = {
    'x-amz-date': amzDate,
    'x-amz-security-token': sts.session_token,
  };
  if (method === 'POST') headersMap['x-amz-content-sha256'] = payloadHash;
  const headerKeys = Object.keys(headersMap).sort();
  const canonicalHeaders = headerKeys.map((k) => `${k}:${headersMap[k]}\n`).join('');
  const signedHeaders = headerKeys.join(';');
  const canonicalRequest = `${method}\n/\n${canonicalQS}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const credScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credScope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = hmacSha256(`AWS4${sts.secret_access_key}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const auth = `AWS4-HMAC-SHA256 Credential=${sts.access_key_id}/${credScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(`https://${host}/?${canonicalQS}`, {
    method,
    headers: {
      ...headersMap,
      Authorization: auth,
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    },
    body: method === 'POST' ? bodyStr : undefined,
  });
  return await res.json();
}

async function uploadReferenceToImageX(page, baseImagePath) {
  const imgBuf = await fs.readFile(baseImagePath);
  const sts = await jimengApiCall(page, '/mweb/v1/get_upload_token', { scene: 2 });
  if (!sts || !sts.access_key_id || !sts.secret_access_key || !sts.session_token || !sts.space_name) {
    throw new Error('获取即梦 ImageX 上传凭证失败');
  }

  const applyRes = await imageXSignedRequest(sts, {
    method: 'GET',
    queryObj: {
      Action: 'ApplyImageUpload',
      Version: '2018-08-01',
      ServiceId: sts.space_name,
      FileSize: String(imgBuf.length),
      s: Math.random().toString(36).slice(2, 13),
    },
  });
  const uploadAddr = applyRes?.Result?.UploadAddress;
  const storeInfo = uploadAddr?.StoreInfos?.[0];
  const uploadHost = uploadAddr?.UploadHosts?.[0];
  const sessionKey = uploadAddr?.SessionKey;
  if (!storeInfo || !uploadHost || !sessionKey) {
    throw new Error(`ApplyImageUpload 失败：${JSON.stringify(applyRes?.ResponseMetadata?.Error || applyRes).slice(0, 200)}`);
  }

  const crc = crc32Hex(imgBuf);
  const putRes = await fetch(`https://${uploadHost}/upload/v1/${storeInfo.StoreUri}`, {
    method: 'POST',
    headers: {
      Authorization: storeInfo.Auth,
      'Content-Type': 'application/octet-stream',
      'Content-CRC32': crc,
    },
    body: imgBuf,
  });
  const putJson = await putRes.json();
  if (putJson?.code !== 2000) {
    throw new Error(`ImageX 上传字节失败：${JSON.stringify(putJson).slice(0, 180)}`);
  }

  const commitRes = await imageXSignedRequest(sts, {
    method: 'POST',
    queryObj: {
      Action: 'CommitImageUpload',
      Version: '2018-08-01',
      ServiceId: sts.space_name,
    },
    bodyStr: JSON.stringify({ SessionKey: sessionKey }),
  });
  const pluginInfo = commitRes?.Result?.PluginResult?.[0] || {};
  const uri = pluginInfo.ImageUri || commitRes?.Result?.Results?.[0]?.Uri || storeInfo.StoreUri;
  if (!uri) {
    throw new Error(`CommitImageUpload 未返回 ImageUri：${JSON.stringify(commitRes).slice(0, 200)}`);
  }
  return {
    uri,
    width: Number(pluginInfo.ImageWidth || 800),
    height: Number(pluginInfo.ImageHeight || 800),
    format: String(pluginInfo.ImageFormat || ''),
    title: path.basename(baseImagePath, path.extname(baseImagePath)) || 'ref',
  };
}

function resolveCatalogModelAndSize(rawCatalog, wantedModel, wantedResolution, isVip = true, aspectRatio = '1:1', enableUnlimited = false) {
  const normAr = String(aspectRatio || '1:1').trim();
  const is916 = normAr === '9:16';
  const is34 = normAr === '3:4';
  const safeAr = is916 ? '9:16' : (is34 ? '3:4' : '1:1');
  const merged = new Map();
  (function walk(v) {
    if (!v || typeof v !== 'object') return;
    if (typeof v.model_req_key === 'string' && v.model_req_key) {
      const k = v.model_req_key;
      const prev = merged.get(k) || { key: k, name: '', feats: [], blendEnable: false, resolutionMap: null, backgroundOptions: [] };
      if (typeof v.model_name === 'string' && v.model_name.trim()) prev.name = v.model_name.trim();
      if (Array.isArray(v.feats) && v.feats.length) prev.feats = v.feats;
      if (v.blend_enable) prev.blendEnable = true;
      if (v.resolution_map && typeof v.resolution_map === 'object') prev.resolutionMap = v.resolution_map;
      if (Array.isArray(v.generation_param_config?.background_options) && v.generation_param_config.background_options.length) {
        prev.backgroundOptions = v.generation_param_config.background_options;
      }
      merged.set(k, prev);
    }
    for (const c of Object.values(v)) walk(c);
  })(rawCatalog);

  const candidates = [...merged.values()]
    .filter((m) => m.name && (m.feats.includes('byte_edit') || m.blendEnable))
    .sort((a, b) => Number(a.feats.includes('crowd_test')) - Number(b.feats.includes('crowd_test')));

  let chosen = null;
  const want = String(wantedModel || '').trim();
  if (want) {
    chosen = candidates.find((m) => m.key === want)
      || candidates.find((m) => m.name.toLowerCase().includes(want.toLowerCase()) || m.key.toLowerCase().includes(want.toLowerCase()));
  }
  if (!chosen) {
    chosen = candidates.find((m) => m.key === 'high_aes_general_v55')
      || candidates.find((m) => /seedream\s*5/i.test(m.name))
      || candidates[0]
      || { key: 'high_aes_general_v55', name: 'Seedream 5.5', resolutionMap: null };
  }

  function sizeForResolution(resType) {
    const resMap = chosen.resolutionMap || {};
    let width = is916
      ? (resType === '1.5k' ? 1152 : resType === '1k' ? 960 : 1440)
      : is34
        ? (resType === '1.5k' ? 1296 : resType === '1k' ? 1152 : 1728)
        : (resType === '1.5k' ? 1536 : resType === '1k' ? 1328 : 2048);
    let height = is916
      ? (resType === '1.5k' ? 2048 : resType === '1k' ? 1704 : 2560)
      : is34
        ? (resType === '1.5k' ? 1728 : resType === '1k' ? 1536 : 2304)
        : width;
    let ratioType = is916 ? 3 : (is34 ? 2 : 1);
    const sizes = resMap[resType]?.image_ratio_sizes;
    if (Array.isArray(sizes)) {
      const target = is916
        ? sizes.find((s) => {
          const w = Number(s.width);
          const h = Number(s.height);
          return w > 0 && h > 0 && Math.abs((w / h) - (9 / 16)) < 0.04;
        })
        : is34
          ? sizes.find((s) => {
            const w = Number(s.width);
            const h = Number(s.height);
            return w > 0 && h > 0 && Math.abs((w / h) - 0.75) < 0.04;
          })
          : sizes.find((s) => Number(s.ratio_type) === 1 || Number(s.width) === Number(s.height));
      if (target && Number(target.width) > 0 && Number(target.height) > 0) {
        width = Number(target.width);
        height = Number(target.height);
        if (Number(target.ratio_type) > 0) ratioType = Number(target.ratio_type);
      }
    }
    return { resolutionType: resType, width, height, ratioType, aspectRatio: safeAr };
  }

  // Pick resolution ladder: when 0-credit Unlimited is enabled, prioritize 1.5k so Jimeng unlimited policy matches!
  const resMap = chosen.resolutionMap || {};
  const availableRes = Object.keys(resMap);
  const wantRes = String(wantedResolution || '').trim().toLowerCase();
  const preferredOrder = enableUnlimited
    ? (wantRes && wantRes !== '2k'
      ? [wantRes, '1.5k', '1k', '2k', ...availableRes]
      : ['1.5k', '1k', '2k', ...availableRes])
    : wantRes
      ? [wantRes, '1.5k', '2k', '1k', ...availableRes]
      : ['1.5k', '2k', '1k', ...availableRes];
  const dedupOrder = [...new Set(preferredOrder.filter((r) => !availableRes.length || availableRes.includes(r)))];
  const resChain = (dedupOrder.length ? dedupOrder : ['1.5k', '2k']).map(sizeForResolution);

  return {
    modelKey: chosen.key,
    modelName: chosen.name || chosen.key,
    backgroundOptions: Array.isArray(chosen.backgroundOptions) ? chosen.backgroundOptions : [],
    resChain,
    ...resChain[0],
  };
}

function extractHistoryItems(record) {
  const items = [];
  for (const item of (record?.item_list || [])) {
    const itemId = String(item?.common_attr?.id || item?.id || '').trim();
    const image = item?.image || {};
    const urls = [];
    for (const cand of (image.large_images || [])) {
      const u = cand?.image_url || cand?.url || '';
      if (typeof u === 'string' && u) urls.push(u);
    }
    if (typeof image.image_url === 'string' && image.image_url) urls.push(image.image_url);
    if (typeof image.url === 'string' && image.url) urls.push(image.url);
    if (typeof item?.common_attr?.cover_url === 'string' && item.common_attr.cover_url) {
      urls.push(item.common_attr.cover_url);
    }
    const dedupUrls = [...new Set(urls)];
    if (itemId || dedupUrls.length > 0) {
      items.push({ itemId, urls: dedupUrls });
    }
  }
  return items;
}

async function readJimengPagePrefs(page) {
  try {
    return await page.evaluate(() => {
      let closeWatermark = true;
      let hasWatermarkSetting = false;
      let unlimitedImage = false;
      try {
        const wmRaw = localStorage.getItem('WATERMARK_SETTING');
        if (wmRaw) {
          hasWatermarkSetting = true;
          const wm = JSON.parse(wmRaw);
          closeWatermark = Boolean(wm && wm.closeWatermark);
        }
      } catch {}
      try {
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i) || '';
          if (/^dreamina__unlimited:image:[^:]+:preference$/i.test(k) && localStorage.getItem(k) === 'true') {
            unlimitedImage = true;
          }
        }
      } catch {}
      return { closeWatermark, hasWatermarkSetting, unlimitedImage };
    });
  } catch {
    return { closeWatermark: true, hasWatermarkSetting: false, unlimitedImage: false };
  }
}

async function fetchWatermarkFreeImageUrl(page, itemId) {
  if (!itemId) return '';
  try {
    const data = await jimengApiCall(
      page,
      '/mweb/v1/get_local_item_list',
      {
        item_id_list: [String(itemId)],
        pack_item_opt: {
          scene: 1, // Download
          need_data_integrity: true,
          use_commerce_benefits_type: 'rwm', // RemoveWaterMark
        },
        image_info: { width: 2048, height: 2048, format: 'webp', image_scene_list: [] },
        is_for_video_download: false,
      },
      { da_version: DRAFT_VERSION, web_version: WEB_VERSION },
    );
    const it = data?.item_list?.[0];
    const large = it?.image?.large_images?.[0];
    return String(large?.image_url || large?.url || '').trim();
  } catch {
    return '';
  }
}

// 协议已提交（已产生扣费风险）后的任务 ID：之后任何异常都禁止降级 DOM 重提，防止同一张图重复扣积分
let PROTOCOL_SUBMITTED_HID = '';

async function tryProtocolGenerate({ page, preflightCreditData = null, pagePrefs = {}, sel, started }) {
  // 1. Pre-flight Credit Guard (0 cost) & Unlimited Mode Detection
  const creditData = preflightCreditData || await jimengApiCall(page, '/commerce/v1/benefits/user_credit', {});
  const cr = creditData?.credit || {};
  const vip = Number(cr.vip_credit ?? 0);
  const gift = Number(cr.gift_credit ?? 0);
  const purchase = Number(cr.purchase_credit ?? 0);
  const totalCredits = vip + gift + purchase;
  const minKeep = Math.max(0, Number(CONFIG.minCreditsToKeep ?? sel.minCreditsToKeep ?? 0));
  // 默认走即梦「0积分畅用」通道；仅当调用方显式 enableUnlimited=false（并 allowPaid=true）才走标准积分出图
  const enableUnlimited = CONFIG.enableUnlimited !== undefined ? Boolean(CONFIG.enableUnlimited) : true;
  const allowPaid = Boolean(CONFIG.allowPaid);
  const wantNoWatermark = CONFIG.closeWatermark !== undefined
    ? Boolean(CONFIG.closeWatermark)
    : (pagePrefs.closeWatermark !== false);

  emitLog(
    1,
    `协议直连就绪 · 即梦积分 ${totalCredits}（VIP ${vip} / 赠送 ${gift} / 购买 ${purchase}）${enableUnlimited ? ' · 0积分畅用' : ' · 标准积分生成'}${wantNoWatermark ? ' · 无水印下载' : ''}`,
  );
  if (!enableUnlimited && !allowPaid) {
    return {
      terminal: true,
      result: {
        ok: false,
        code: 'INSUFFICIENT_CREDITS',
        stage: 'jimeng_paid_blocked',
        reason: '已关闭 0积分畅用且未授权积分生成，已拦截提交（未扣费）。如需消耗积分请在 配置 → 模型 中开启「允许积分」',
      },
    };
  }
  if (!enableUnlimited && totalCredits <= 0) {
    return {
      terminal: true,
      result: {
        ok: false,
        code: 'INSUFFICIENT_CREDITS',
        stage: 'jimeng_credit',
        reason: '即梦账号积分不足（当前余额 0），已拦截提交，请先补充积分后再试',
      },
    };
  }
  if (!enableUnlimited && minKeep > 0 && totalCredits <= minKeep) {
    return {
      terminal: true,
      result: {
        ok: false,
        code: 'INSUFFICIENT_CREDITS',
        stage: 'jimeng_credit',
        reason: `即梦当前积分 ${totalCredits} 已触及保留下限 ${minKeep}，已拦截提交防止扣穿`,
      },
    };
  }

  // 2. Dynamic Live Model Catalog (0 cost)
  const catalogData = await jimengApiCall(
    page,
    '/mweb/v1/get_common_config',
    { is_client_filter: false, need_beta_model: true },
    {
      web_version: WEB_VERSION,
      da_version: CATALOG_DRAFT_VERSION,
      aigc_features: 'app_lip_sync',
      needCache: 'true',
      needRefresh: 'false',
    },
  );
  const rawAr = String(CONFIG.aspectRatio || '1:1').trim();
  const aspectRatio = rawAr === '9:16' ? '9:16' : (rawAr === '3:4' ? '3:4' : '1:1');
  const isTextToImg = !String(CONFIG.baseImagePath || '').trim();
  const wantKeepBackground = !isTextToImg && CONFIG.imageEditMode === 'copy_only';
  const picked = resolveCatalogModelAndSize(catalogData, CONFIG.jimengModel, CONFIG.jimengResolution, vip > 0, aspectRatio, enableUnlimited);
  const bgOpts = Array.isArray(picked.backgroundOptions) ? picked.backgroundOptions : [];
  const keepBgOpt = bgOpts.find((o) => o && (o.value === 'opaque' || String(o.label || '').includes('保留背景')));
  const autoBgOpt = bgOpts.find((o) => o && o.value === 'auto');
  const backgroundValue = wantKeepBackground
    ? (keepBgOpt ? keepBgOpt.value : 'opaque')
    : (autoBgOpt ? autoBgOpt.value : 'auto');
  const backgroundLabel = isTextToImg ? '纯文生图' : (backgroundValue === 'opaque' ? '保留背景' : '自动背景');
  emitLog(1, `已选模型：${picked.modelName}（${aspectRatio} · ${picked.resolutionType} · ${picked.width}×${picked.height} · ${backgroundLabel}）`);

  // 3. Reference Image Upload via ImageX STS
  //    - 0 张底图（text2img）：纯文生图生成空场景实拍背景图
  //    - 1 张底图：单图保真编辑（只加文案/首图）
  //    - 2 张参考图：图1=当前槽位商品主体原图，图2=产品使用场景图或首图背景参考
  //    - 3+ 张参考图：图1=原画布/案例底图，图2..N=多角度商品实拍参考图（换产品防臆造未展示角度细节）
  const rawBgRefPath = String(CONFIG.backgroundRefImagePath || '').trim();
  const rawExtraRefPaths = Array.isArray(CONFIG.extraRefImagePaths)
    ? CONFIG.extraRefImagePaths.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  const candidateExtras = [];
  const seenExtra = new Set();
  for (const p of [rawBgRefPath, ...rawExtraRefPaths]) {
    if (!p || seenExtra.has(p) || p === String(CONFIG.baseImagePath || '').trim()) continue;
    seenExtra.add(p);
    if (await fs.access(p).then(() => true, () => false)) candidateExtras.push(p);
    if (candidateExtras.length >= 5) break;
  }
  const hasBgRef = Boolean(!isTextToImg && candidateExtras.length > 0);
  let uploadedRefs = [];
  if (!isTextToImg) {
    emitLog(1, candidateExtras.length > 1
      ? `正在上传多参考图（图1=原画面基准 · 图2~图${candidateExtras.length + 1}=多角度商品参考图）…`
      : (hasBgRef ? '正在上传双参考图（图1=商品主体原图 · 图2=使用场景背景参考图）…' : '正在通过协议接口上传原始底图（严格单垫图锁主体）…'));
    const uploadedRef = await uploadReferenceToImageX(page, CONFIG.baseImagePath);
    uploadedRefs = [uploadedRef];
    for (const ep of candidateExtras) {
      const upEx = await uploadReferenceToImageX(page, ep);
      if (upEx) uploadedRefs.push(upEx);
    }
  }

  // 4. Submit Generation Task (text-to-image `generate` or image-to-image `blend`)
  const cleanPrompt = String(CONFIG.imagePrompt || '').trim();
  // Normalize both {{IMG1}}..{{IMG6}} and user-typed @图片1/@图1.. into canonical placeholders
  const normPrompt = cleanPrompt
    .replace(/@图片(\d+)|@图(\d+)/g, (_, a, b) => `{{IMG${a || b}}}`);
  let finalPrompt = normPrompt;
  let dynamicPlaceholderOrder = null;
  if (!isTextToImg) {
    if (uploadedRefs.length >= 2) {
      const refCnt = uploadedRefs.length;
      const hasAllPlaceholders = Array.from({ length: refCnt }, (_, i) => `{{IMG${i + 1}}}`).every((tk) => normPrompt.includes(tk));
      if (hasAllPlaceholders) {
        // 精确映射：按出现顺序为首次出现的 {{IMG1}}..{{IMGn}} 绑定协议占位符 ##
        const order = [];
        const seenSlot = new Set();
        finalPrompt = normPrompt
          .replace(/##/g, '')
          .replace(/\{\{IMG(\d+)\}\}/g, (_, nStr) => {
            const idx = Number(nStr) - 1;
            if (idx >= 0 && idx < refCnt && !seenSlot.has(idx)) {
              seenSlot.add(idx);
              order.push(idx);
              return '##';
            }
            return `图${nStr}`;
          });
        dynamicPlaceholderOrder = order;
      } else if (refCnt === 2) {
        const stripped = normPrompt.replace(/##/g, '').replace(/\{\{IMG\d+\}\}/g, '').trim();
        finalPrompt = `以##为主画布与光影视角基准，将商品主体与手部完整保留不变，背景替换为##的真实实拍场景并呈现自然浅景深虚化：${stripped}`;
        dynamicPlaceholderOrder = [0, 1];
      } else {
        const stripped = normPrompt.replace(/##/g, '').replace(/\{\{IMG\d+\}\}/g, '').trim();
        const extraHashes = Array.from({ length: refCnt - 1 }, () => '##').join('、');
        finalPrompt = `以##为主画布与光影视角基准，综合参考${extraHashes}的多角度商品实拍外观原位替换产品主体：${stripped}`;
        dynamicPlaceholderOrder = uploadedRefs.map((_, idx) => idx);
      }
    } else {
      const stripped = normPrompt.replace(/\{\{IMG1\}\}/g, '参考图').replace(/\{\{IMG\d+\}\}/g, '').trim();
      finalPrompt = stripped.startsWith('##') ? stripped : `##${stripped}`;
    }
  } else {
    finalPrompt = normPrompt.replace(/##/g, '').replace(/\{\{IMG\d+\}\}/g, '').trim();
  }

  let submitData = null;
  let activeRes = picked.resChain[0];
  for (let ri = 0; ri < picked.resChain.length; ri += 1) {
    activeRes = picked.resChain[ri];
    const modeTag = isTextToImg ? '文生场景图' : (uploadedRefs.length === 2 ? '双参考图换背景' : '垫图生图');
    emitLog(2, `正在提交即梦协议级${modeTag}任务（${picked.modelName} · ${aspectRatio} ${activeRes.resolutionType} · ${backgroundLabel}）…`);
    const componentId = crypto.randomUUID();
    const submitId = crypto.randomUUID();

    let componentAbilities;
    let componentGenType;
    let sceneOptionAbilityList = [];
    if (isTextToImg) {
      componentGenType = 'generate';
      componentAbilities = {
        type: '',
        id: crypto.randomUUID(),
        generate: {
          type: '',
          id: crypto.randomUUID(),
          core_param: {
            type: '',
            id: crypto.randomUUID(),
            model: picked.modelKey,
            prompt: finalPrompt,
            negative_prompt: '',
            seed: Math.floor(Math.random() * 2147483647),
            sample_strength: 0.5,
            image_ratio: activeRes.ratioType || 1,
            large_image_info: {
              type: '',
              id: crypto.randomUUID(),
              height: activeRes.height,
              width: activeRes.width,
              resolution_type: activeRes.resolutionType,
            },
            intelligent_ratio: false,
          },
          history_option: {
            type: '',
            id: crypto.randomUUID(),
          },
        },
        gen_option: {
          type: '',
          id: crypto.randomUUID(),
          gen_count: 1,
          generate_all: false,
        },
      };
    } else {
      componentGenType = 'blend';
      // 权重分配：
      // - 换产品（productSwapMode=true）：图1(idx=0)是含旧壳的案例场景底图，降权至 0.42（只保手势/构图/背景，不让旧壳颜色与磨砂质感带偏）；
      //   图2(idx=1)是本品主参考图，提权至 0.85 强锁产品背板材质/颜色/镜头孔位；图3+(idx>=2)辅助角度图给 0.68
      // - 换背景（默认）：图1(idx=0)商品原图 0.72，图2(idx=1)实拍场景图 0.35（多角度参考图 0.62）
      const isProductSwap = Boolean(CONFIG.productSwapMode);
      const refStrength = (idx) => {
        if (isProductSwap && uploadedRefs.length >= 2) {
          if (idx === 0) return 0.42;
          if (idx === 1) return 0.85;
          return 0.68;
        }
        return uploadedRefs.length === 2
          ? (idx === 0 ? 0.72 : 0.35)
          : (uploadedRefs.length > 2 ? (idx === 0 ? 0.72 : 0.62) : 0.5);
      };
      const abilityList = uploadedRefs.map((ref, idx) => ({
        type: '',
        id: crypto.randomUUID(),
        name: 'byte_edit',
        image_uri_list: [ref.uri],
        image_list: [
          {
            type: 'image',
            id: crypto.randomUUID(),
            source_from: 'upload',
            platform_type: 1,
            name: '',
            image_uri: ref.uri,
            width: ref.width,
            height: ref.height,
            format: '',
            title: ref.title,
            uri: ref.uri,
          },
        ],
        strength: refStrength(idx),
      }));
      const placeholderOrder = Array.isArray(dynamicPlaceholderOrder) && dynamicPlaceholderOrder.length === uploadedRefs.length
        ? dynamicPlaceholderOrder
        : uploadedRefs.map((_, idx) => idx);
      const placeholderInfoList = placeholderOrder.map((idx) => ({
        type: '',
        id: crypto.randomUUID(),
        ability_index: idx,
      }));
      sceneOptionAbilityList = uploadedRefs.map((ref, idx) => ({
        abilityName: 'byte_edit',
        strength: refStrength(idx),
        source: {
          imageUri: ref.uri,
          width: ref.width,
          height: ref.height,
          title: ref.title,
        },
      }));
      componentAbilities = {
        type: '',
        id: crypto.randomUUID(),
        blend: {
          type: '',
          id: crypto.randomUUID(),
          min_features: ['AIGC_Image_GenerationParams'],
          core_param: {
            type: '',
            id: crypto.randomUUID(),
            model: picked.modelKey,
            background: backgroundValue,
            prompt: finalPrompt,
            sample_strength: 0.5,
            image_ratio: activeRes.ratioType || 1,
            large_image_info: {
              type: '',
              id: crypto.randomUUID(),
              height: activeRes.height,
              width: activeRes.width,
              resolution_type: activeRes.resolutionType,
            },
            intelligent_ratio: false,
            generate_type: 0,
          },
          ability_list: abilityList,
          prompt_placeholder_info_list: placeholderInfoList,
          postedit_param: {
            type: '',
            id: crypto.randomUUID(),
            generate_type: 0,
          },
        },
        gen_option: {
          type: '',
          id: crypto.randomUUID(),
          gen_count: 1,
          generate_all: false,
        },
      };
    }

    const draftContent = {
      type: 'draft',
      id: crypto.randomUUID(),
      min_version: DRAFT_VERSION,
      min_features: ['AIGC_Image_GenerationParams'],
      is_from_tsn: true,
      version: DRAFT_VERSION,
      main_component_id: componentId,
      component_list: [
        {
          type: 'image_base_component',
          id: componentId,
          min_version: '3.0.2',
          aigc_mode: 'workbench',
          gen_type: isTextToImg ? 1 : 12,
          metadata: {
            type: '',
            id: crypto.randomUUID(),
            created_platform: 3,
            created_platform_version: '',
            created_time_in_ms: String(Date.now()),
            created_did: '',
          },
          generate_type: componentGenType,
          abilities: componentAbilities,
        },
      ],
    };

    const submitPayload = {
      extend: { root_model: picked.modelKey },
      submit_id: submitId,
      enable_unlimited: enableUnlimited,
      is_regenerate: false,
      metrics_extra: JSON.stringify({
        promptSource: 'custom',
        generateCount: 1,
        enterFrom: 'click',
        position: 'page_bottom_box',
        isCustomResolutionSelected: false,
        sceneOptions: JSON.stringify([
          {
            type: 'image',
            scene: 'ImageBasicGenerate',
            modelReqKey: picked.modelKey,
            generateType: isTextToImg ? 0 : 1,
            resolutionType: activeRes.resolutionType,
            abilityList: sceneOptionAbilityList,
            imageInputNum: uploadedRefs.length,
            benefitCount: 1,
            enableUnlimited,
          },
        ]),
        isBoxSelect: false,
        isCutout: false,
        hasRejectedAudit: 0,
        generateId: submitId,
        isRegenerate: false,
      }),
      draft_content: JSON.stringify(draftContent),
      http_common_info: { aid: AID },
    };

    try {
      submitData = await jimengApiCall(
        page,
        '/mweb/v1/aigc_draft/generate',
        submitPayload,
        {
          da_version: DRAFT_VERSION,
          web_component_open_flag: '1',
          web_version: WEB_VERSION,
        },
      );
      break;
    } catch (err) {
      if (err.ret === '1006' || err.ret === '5000') {
        return {
          terminal: true,
          result: {
            ok: false,
            code: 'INSUFFICIENT_CREDITS',
            stage: 'jimeng_submit_credit',
            reason: `即梦积分不足无法提交（${err.message}），请补充积分后重试`,
          },
        };
      }
      if (err.ret === '5006' && ri + 1 < picked.resChain.length) {
        emitLog(1, `当前账号权限不支持 ${activeRes.resolutionType}（需会员权益），自动降档为 ${picked.resChain[ri + 1].resolutionType} 继续协议直连…`);
        continue;
      }
      throw err;
    }
  }

  const historyId = submitData?.aigc_data?.history_record_id;
  if (historyId === undefined || historyId === null) {
    throw new Error('即梦协议提交未返回 history_record_id');
  }
  const hid = String(historyId);
  PROTOCOL_SUBMITTED_HID = hid;
  emitLog(2, `已提交任务 ${hid}，正在轮询获取高清原图…`);

  // 5. Poll /mweb/v1/get_history_by_ids until original full-res image item is ready
  // 0积分畅用队列在高峰期排队较久，默认给足 900s（15 分钟）轮询等待，避免提前超时
  const minPollMs = enableUnlimited ? 900000 : 180000;
  const timeoutMs = Math.max(Number(CONFIG.pollTimeoutMs || 0), Number(sel.waitTimeoutMs || 95000), minPollMs);
  const pollStartAt = Date.now();
  const deadline = pollStartAt + timeoutMs;
  let historyItems = [];
  let lastStatus = null;
  let lastProgressLogAt = pollStartAt;

  let pollErrStreak = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    let histData;
    try {
      histData = await jimengApiCall(
        page,
        '/mweb/v1/get_history_by_ids',
        {
          history_ids: [hid],
          image_info: { width: 2048, height: 2048, format: 'webp', image_scene_list: [] },
        },
        { da_version: DRAFT_VERSION, web_version: WEB_VERSION },
      );
      pollErrStreak = 0;
    } catch (pollErr) {
      if (pollErr?.isAuthError) throw pollErr;
      pollErrStreak += 1;
      if (pollErrStreak >= 6) throw pollErr;
      continue;
    }
    const record = histData?.[hid] || histData?.history_list?.[0];
    lastStatus = record?.task?.status ?? record?.status;
    historyItems = extractHistoryItems(record);
    if (historyItems.some((it) => it.urls.length > 0)) break;
    if (Date.now() - lastProgressLogAt >= 30000) {
      lastProgressLogAt = Date.now();
      const waitedSec = Math.round((lastProgressLogAt - pollStartAt) / 1000);
      emitLog(2, `即梦定妆图仍在生成中（已等待 ${waitedSec}s · status=${lastStatus ?? '排队中'}），继续等待成图…`);
    }
    if (STATUS_FAILED.has(lastStatus)) {
      return {
        terminal: true,
        result: {
          ok: false,
          code: 'CONTENT_REJECTED',
          stage: 'jimeng_content_review',
          reason: `即梦生图失败或未通过内容审核（status=${lastStatus}, fail_code=${record?.fail_code ?? '未知'}），已直接返回失败`,
          url: `${ORIGIN}/ai-tool/generate/?type=image`,
          snapshot: '',
        },
      };
    }
    if (STATUS_DONE.has(lastStatus)) {
      return {
        terminal: true,
        result: {
          ok: false,
          code: 'CONTENT_REJECTED',
          stage: 'jimeng_empty_result',
          reason: `即梦任务 ${hid} 已完成但未返回成图（status=${lastStatus}），已直接返回失败`,
          url: `${ORIGIN}/ai-tool/generate/?type=image`,
          snapshot: '',
        },
      };
    }
  }

  const firstItem = historyItems.find((it) => it.urls.length > 0);
  if (!firstItem) {
    throw new Error(`等待 ${Math.round(timeoutMs / 1000)} 秒未拿到即梦任务 ${hid} 成图（status=${lastStatus ?? '未知'}）`);
  }

  // 6. Fetch official watermark-free original PNG via /mweb/v1/get_local_item_list (use_commerce_benefits_type: 'rwm')
  let bestUrl = firstItem.urls[0];
  let watermarkFree = false;
  if (wantNoWatermark && firstItem.itemId) {
    const rwmUrl = await fetchWatermarkFreeImageUrl(page, firstItem.itemId);
    if (rwmUrl) {
      bestUrl = rwmUrl;
      watermarkFree = !/aigc_resize_mark/i.test(rwmUrl);
    }
  }
  emitLog(3, watermarkFree ? '无水印高清原图已生成（rwm 权益直出），正在落盘…' : '高清原图已生成，正在下载并转为标准 PNG 落盘…');
  const imgRes = await fetch(bestUrl, {
    headers: { Referer: `${ORIGIN}/`, 'User-Agent': 'Mozilla/5.0' },
  });
  if (!imgRes.ok) {
    throw new Error(`下载即梦高清原图失败 HTTP ${imgRes.status}`);
  }
  const buf = Buffer.from(await imgRes.arrayBuffer());
  if (buf.length < 2048) {
    throw new Error(`下载即梦高清原图字节异常（${buf.length} bytes）`);
  }

  await writeRealPng(CONFIG.outputPath, buf);
  let creditsAfter = null;
  try {
    const afterData = await jimengApiCall(page, '/commerce/v1/benefits/user_credit', {});
    const acr = afterData?.credit || {};
    creditsAfter = Number(acr.vip_credit ?? 0) + Number(acr.gift_credit ?? 0) + Number(acr.purchase_credit ?? 0);
  } catch {}
  return {
    terminal: true,
    result: {
      ok: true,
      mode: 'jimeng_protocol',
      model: picked.modelKey,
      modelName: picked.modelName,
      resolution: activeRes.resolutionType,
      aspectRatio,
      background: backgroundValue,
      enableUnlimited,
      watermarkFree,
      creditsBefore: totalCredits,
      creditsAfter,
      historyId: hid,
      itemId: firstItem.itemId,
      outputPath: CONFIG.outputPath,
      outputFilename: CONFIG.outputFilename,
      imageUrl: bestUrl,
      elapsedMs: Date.now() - started,
    },
  };
}

// ── Phase B: Automatic Ego DOM Fallback (Zero-Regression Guarantee) ──────────
async function selectJimengBackgroundOption(page, wantKeepBackground) {
  const targetOptText = wantKeepBackground ? '保留背景' : '自动';
  const expectedBtnTexts = wantKeepBackground ? ['保留背景'] : ['自动背景', '自动'];
  try {
    const state = await page.evaluate((expectedTexts) => {
      document.querySelectorAll('[data-eap-bg-btn]').forEach((e) => e.removeAttribute('data-eap-bg-btn'));
      const btns = [...document.querySelectorAll('button, [role="button"]')];
      for (const b of btns) {
        const r = b.getBoundingClientRect();
        const st = window.getComputedStyle(b);
        if (r.width < 24 || r.height < 18 || st.display === 'none' || st.visibility === 'hidden') continue;
        const txt = (b.innerText || '').trim();
        if (txt === '自动背景' || txt === '保留背景' || txt === '透明背景') {
          if (expectedTexts.includes(txt)) return { status: 'already', text: txt };
          b.setAttribute('data-eap-bg-btn', '1');
          return { status: 'click', text: txt };
        }
      }
      return { status: 'missing', text: '' };
    }, expectedBtnTexts);

    if (state.status === 'already') {
      emitLog(1, `[DOM 兜底] 即梦背景已处于「${state.text}」`);
      return true;
    }
    if (state.status !== 'click') return false;

    await page.click('[data-eap-bg-btn="1"]', { label: 'open jimeng background menu' });
    await page.waitForTimeout(450);

    const optTagged = await page.evaluate((optText) => {
      document.querySelectorAll('[data-eap-bg-opt]').forEach((e) => e.removeAttribute('data-eap-bg-opt'));
      const els = [...document.querySelectorAll('button, [role="radio"], [role="option"], [role="button"], label, div, span')];
      const matches = [];
      for (const el of els) {
        const r = el.getBoundingClientRect();
        const st = window.getComputedStyle(el);
        if (r.width < 20 || r.height < 18 || r.width > 220 || r.height > 64) continue;
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const txt = (el.innerText || '').trim();
        if (txt === optText && el.children.length <= 2) {
          matches.push({ el, area: r.width * r.height });
        }
      }
      if (!matches.length) return false;
      matches.sort((a, b) => a.area - b.area);
      matches[0].el.setAttribute('data-eap-bg-opt', '1');
      return true;
    }, targetOptText);

    if (optTagged) {
      await page.click('[data-eap-bg-opt="1"]', { label: `select jimeng background: ${targetOptText}` });
      await page.waitForTimeout(300);
      emitLog(1, `[DOM 兜底] 已勾选即梦背景选项「${targetOptText}」`);
      return true;
    }
  } catch {}
  return false;
}

async function runDomFallback(page, sel, started) {
  await dismissPromoModals(page, sel);
  const authCheck = await detectAuthNeeded(page, sel);
  if (authCheck.needed) {
    return await captureAuthQr(page, authCheck);
  }

  const effectivePad = String(CONFIG.baseImagePath || '').trim();
  const isTextToImg = !effectivePad;
  const rawBgRefPath = String(CONFIG.backgroundRefImagePath || '').trim();
  const hasBgRef = Boolean(!isTextToImg && rawBgRefPath && await fs.access(rawBgRefPath).then(() => true, () => false));
  const padFiles = hasBgRef ? [effectivePad, rawBgRefPath] : (effectivePad ? [effectivePad] : []);
  const wantKeepBackground = !isTextToImg && CONFIG.imageEditMode === 'copy_only';
  if (!isTextToImg) {
    await selectJimengBackgroundOption(page, wantKeepBackground);
  }
  const beforeSrcs = await page.evaluate((hints) => {
    return [...document.querySelectorAll('img')]
      .map((img) => img.currentSrc || img.src || '')
      .filter((s) => s && (!hints.length || hints.some((h) => s.includes(h))));
  }, sel.resultImageHints || []);
  const beforeSet = new Set(beforeSrcs);

  if (CONFIG.baseImagePath) {
    emitLog(1, hasBgRef ? '[DOM 兜底] 正在上传双参考图（图1=商品原图 · 图2=同场景背景参考图）' : '[DOM 兜底] 正在上传主卡无字垫图至即梦参考图槽位');
    let uploaded = false;

    const beforeRefCount = await page.evaluate(() => {
      return document.querySelectorAll('[data-content-generator-references] img[src^="blob:"], [data-content-generator-references] img[src^="data:"], [class*="reference"] img[src^="blob:"]').length;
    });

    if (!uploaded && sel.uploadMechanism !== 'input_only') {
      try {
        const serializedFiles = [];
        for (const fp of padFiles) {
          const imgBuf = await fs.readFile(fp);
          const fname = fp.split('/').pop() || 'reference.jpg';
          const mime = /\.png$/i.test(fname) ? 'image/png' : 'image/jpeg';
          serializedFiles.push({ b64: imgBuf.toString('base64'), fname, mime });
        }
        await page.evaluate(({ files }) => {
          const handles = files.map(({ b64, fname, mime }) => {
            const raw = atob(b64);
            const arr = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i += 1) arr[i] = raw.charCodeAt(i);
            const file = new File([arr], fname, { type: mime });
            return {
              kind: 'file',
              name: fname,
              getFile: async () => file,
              isSameEntry: async () => false,
              queryPermission: async () => 'granted',
              requestPermission: async () => 'granted',
            };
          });
          window.__eapFilePicked = false;
          window.showOpenFilePicker = async () => {
            window.__eapFilePicked = true;
            return handles;
          };
        }, { files: serializedFiles });

        for (const tSel of (sel.uploadTriggerSelectors || [
          '[role="button"][aria-label="上传参考"]',
          '[aria-label="上传参考"]',
          '[class*="reference-upload"]',
        ])) {
          const tagged = await page.evaluate((s) => {
            document.querySelectorAll('[data-eap-upload-trigger]').forEach((e) => e.removeAttribute('data-eap-upload-trigger'));
            let els = [];
            try { els = [...document.querySelectorAll(s)]; } catch { return false; }
            for (const el of els) {
              const r = el.getBoundingClientRect();
              const st = window.getComputedStyle(el);
              if (r.width >= 12 && r.height >= 12 && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0) {
                el.setAttribute('data-eap-upload-trigger', '1');
                return true;
              }
            }
            return false;
          }, tSel);
          if (!tagged) continue;
          try {
            await page.click('[data-eap-upload-trigger="1"]', { label: 'upload reference (showOpenFilePicker)' });
            await page.waitForTimeout(1800);

            const authAfterUploadClick = await detectAuthNeeded(page, sel);
            if (authAfterUploadClick.needed) return await captureAuthQr(page, authAfterUploadClick);

            const uploadVerify = await page.evaluate((prevCnt) => {
              const curCnt = document.querySelectorAll('[data-content-generator-references] img[src^="blob:"], [data-content-generator-references] img[src^="data:"], [class*="reference"] img[src^="blob:"]').length;
              return { picked: Boolean(window.__eapFilePicked), curCnt, grew: curCnt > prevCnt };
            }, beforeRefCount);
            if (uploadVerify.picked || uploadVerify.grew) uploaded = true;
          } catch {}
          await page.evaluate(() => document.querySelectorAll('[data-eap-upload-trigger]').forEach((e) => e.removeAttribute('data-eap-upload-trigger')));
          if (uploaded) break;
        }
      } catch {}
    }

    if (!uploaded) {
      for (const inputSel of (sel.uploadFileInputs || ['input[type="file"][accept*="image"]', 'input[type="file"]'])) {
        try {
          const exists = await page.evaluate((s) => {
            try { return Boolean(document.querySelector(s)); } catch { return false; }
          }, inputSel);
          if (exists) {
            await page.setInputFiles(inputSel, padFiles);
            uploaded = true;
            break;
          }
        } catch {}
      }
    }

    if (!uploaded) {
      return {
        ok: false,
        code: 'SELECTOR_MISMATCH',
        stage: 'jimeng_upload',
        reason: '未找到即梦参考图上传入口（页面可能改版或尚未进入图片生成页）',
        url: await page.url().catch(() => ''),
        snapshot: await safeSnapshot(page),
      };
    }
    await page.waitForTimeout(1000);
  }

  emitLog(2, '[DOM 兜底] 正在填入生图提示词并点击即梦生成');
  let promptFilled = false;
  const promptCandidates = [
    ...(sel.promptInputs || []),
    'div[contenteditable="true"][aria-label="提示词"]',
    '[contenteditable="true"][role="textbox"][aria-label="提示词"]',
    'div.prompt-editor .tiptap.ProseMirror[contenteditable="true"]',
    'div[contenteditable="true"]',
    'textarea',
  ];
  for (const pSel of promptCandidates) {
    try {
      const tagged = await page.evaluate((s) => {
        document.querySelectorAll('[data-eap-prompt]').forEach((e) => e.removeAttribute('data-eap-prompt'));
        let els = [];
        try { els = [...document.querySelectorAll(s)]; } catch { return false; }
        for (const el of els) {
          const r = el.getBoundingClientRect();
          const st = window.getComputedStyle(el);
          if (r.width > 80 && r.height > 20 && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0) {
            el.setAttribute('data-eap-prompt', '1');
            return true;
          }
        }
        return false;
      }, pSel);
      if (tagged) {
        const domPrompt = String(CONFIG.imagePrompt || '')
          .replace(/\{\{IMG1\}\}/g, hasBgRef ? '图1' : '参考图')
          .replace(/\{\{IMG2\}\}/g, hasBgRef ? '图2' : '');
        await page.click('[data-eap-prompt="1"]', { label: 'focus jimeng prompt input' }).catch(() => page.focus('[data-eap-prompt="1"]'));
        await page.keyboard.press('ControlOrMeta+A').catch(() => {});
        try {
          await page.keyboard.paste(domPrompt);
        } catch {
          await page.fill('[data-eap-prompt="1"]', domPrompt);
        }
        promptFilled = true;
        break;
      }
    } catch {}
  }

  if (!promptFilled) {
    return {
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'jimeng_prompt',
      reason: '未定位到即梦提示词输入框',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    };
  }

  await page.waitForTimeout(400);
  const submitCandidates = [
    ...(sel.submitSelectors || []),
    'button[aria-label="生成"][data-testid="dreamina.generator.submit"]',
    'button[data-testid="dreamina.generator.submit"]',
    'button[aria-label="生成"]',
  ];
  let hasSubmit = false;
  for (const sSel of submitCandidates) {
    const ok = await page.evaluate((s) => {
      document.querySelectorAll('[data-eap-submit]').forEach((e) => e.removeAttribute('data-eap-submit'));
      let els = [];
      try { els = [...document.querySelectorAll(s)]; } catch { return false; }
      for (const el of els) {
        const r = el.getBoundingClientRect();
        const st = window.getComputedStyle(el);
        const cls = String(el.className || '');
        if (r.width < 20 || r.height < 20) continue;
        if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) continue;
        if (el.disabled || /collapsed-submit/i.test(cls)) continue;
        el.setAttribute('data-eap-submit', '1');
        return true;
      }
      return false;
    }, sSel);
    if (ok) { hasSubmit = true; break; }
  }
  if (!hasSubmit) {
    return {
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'jimeng_submit',
      reason: '未定位到可见的即梦「生成」按钮',
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    };
  }

  await page.click('[data-eap-submit="1"]', { label: 'click jimeng generate' });
  await page.waitForTimeout(1500);

  const authAfter = await detectAuthNeeded(page, sel);
  if (authAfter.needed) return await captureAuthQr(page, authAfter);

  emitLog(2, '[DOM 兜底] 已提交即梦生图请求，等待成图输出…');
  const timeoutMs = Number(sel.waitTimeoutMs || 95000);
  const pollStart = Date.now();
  let newImgUrl = '';

  while (Date.now() - pollStart < timeoutMs) {
    // Fast-fail on visible content-moderation rejection instead of waiting the full timeout
    if (sel.failFastOnRejection) {
      const rejected = await page.evaluate(({ texts, chipSel }) => {
        const body = document.body?.innerText || '';
        if (texts.some((t) => body.includes(t))) return true;
        try { if (chipSel && document.querySelector(chipSel)) return true; } catch {}
        return false;
      }, { texts: sel.rejectionTexts || [], chipSel: sel.rejectedReferenceChipSelector || '' });
      if (rejected) {
        return {
          ok: false,
          code: 'CONTENT_REJECTED',
          stage: 'jimeng_content_review',
          reason: '即梦内容审核拒绝该原图（页面提示不符合平台规则/未通过），已直接返回失败',
          url: await page.url().catch(() => ''),
          snapshot: await safeSnapshot(page),
        };
      }
    }
    const found = await page.evaluate(({ oldList, hints, minW }) => {
      const old = new Set(oldList);
      const imgs = [...document.querySelectorAll('img')];
      const candidates = [];
      for (const img of imgs) {
        const src = img.currentSrc || img.src || '';
        if (!src || old.has(src) || src.startsWith('data:image/svg') || src.startsWith('blob:')) continue;
        if (hints.length > 0 && !hints.some((h) => src.includes(h))) continue;
        if (img.complete && img.naturalWidth >= minW && img.naturalHeight >= minW) {
          candidates.push({ img, src, w: img.naturalWidth, isHiRes: src.includes('.image') || img.naturalWidth >= 720 });
        }
      }
      if (!candidates.length) return '';
      candidates.sort((a, b) => Number(b.isHiRes) - Number(a.isHiRes) || b.w - a.w);
      candidates[0].img.setAttribute('data-eap-new-img', '1');
      return candidates[0].src;
    }, { oldList: [...beforeSet], hints: sel.resultImageHints || [], minW: Number(sel.minImageWidth || 320) });

    if (found) { newImgUrl = found; break; }
    await page.waitForTimeout(2000);
  }

  if (!newImgUrl) {
    return {
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'jimeng_wait_result',
      reason: `等待 ${Math.round(timeoutMs / 1000)} 秒未检测到即梦新生成主图`,
      url: await page.url().catch(() => ''),
      snapshot: await safeSnapshot(page),
    };
  }

  let outBuf = null;
  const referer = (sel.fetchHeaders && sel.fetchHeaders.Referer) || 'https://jimeng.jianying.com/';
  try {
    const res = await fetch(newImgUrl, { headers: { Referer: referer, 'User-Agent': 'Mozilla/5.0' } });
    if (res.ok) {
      const b = Buffer.from(await res.arrayBuffer());
      if (b.length >= 2048) outBuf = b;
    }
  } catch {}
  if (!outBuf) {
    try {
      const b64Png = await page.evaluate(async (url) => {
        const img = [...document.querySelectorAll('img')].find((i) => (i.currentSrc || i.src || '') === url && i.complete && i.naturalWidth >= 300);
        if (!img) return '';
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext('2d').drawImage(img, 0, 0);
        return (c.toDataURL('image/png') || '').split(',')[1] || '';
      }, newImgUrl);
      if (b64Png) outBuf = Buffer.from(b64Png, 'base64');
    } catch {}
  }

  if (!outBuf || outBuf.length < 1024) {
    return {
      ok: false,
      code: 'SELECTOR_MISMATCH',
      stage: 'jimeng_download',
      reason: '获取到生成图 URL 但下载或转码 PNG 失败',
      url: newImgUrl,
      snapshot: await safeSnapshot(page),
    };
  }

  await writeRealPng(CONFIG.outputPath, outBuf);
  return {
    ok: true,
    mode: 'jimeng_dom_fallback',
    outputPath: CONFIG.outputPath,
    outputFilename: CONFIG.outputFilename,
    imageUrl: newImgUrl,
    elapsedMs: Date.now() - started,
  };
}

// ── Main Entrypoint ──────────────────────────────────────────────────────────
async function run() {
  const started = Date.now();
  const sel = CONFIG.selectors || {};
  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  emitLog(1, '已连接常驻 Ego (Lite) 空间，读取即梦登录态');

  const targetUrl = sel.homeUrl || 'https://jimeng.jianying.com/ai-tool/generate/?type=image';
  const page = await getOrOpenDomainPage(task, 'jimeng.jianying.com', targetUrl);
  const curUrl = await page.url().catch(() => '');
  if (!curUrl.includes('jimeng.jianying.com')) {
    await page.goto(targetUrl, { timeout: 30000 });
    await page.waitForTimeout(1600);
  }

  // Verify signed-in session via in-page same-origin fetch (no CDP cookie reading required)
  let preflightCreditData = null;
  let hasSession = false;
  try {
    preflightCreditData = await jimengApiCall(page, '/commerce/v1/benefits/user_credit', {});
    hasSession = Boolean(preflightCreditData && (preflightCreditData.credit || typeof preflightCreditData === 'object'));
  } catch (err) {
    if (!err?.isAuthError) {
      // Transient non-auth error (e.g. page still bootstrapping): check DOM auth state before pausing
      const authCheck = await detectAuthNeeded(page, sel).catch(() => ({ needed: false }));
      hasSession = !authCheck.needed;
    }
  }

  if (!hasSession) {
    if (!curUrl.includes('/ai-tool/generate') && !curUrl.includes('/image/generate')) {
      await page.goto(targetUrl, { timeout: 30000 });
      await page.waitForTimeout(1600);
    }
    await dismissPromoModals(page, sel);
    const authCheck = await detectAuthNeeded(page, sel);
    emitResult(await captureAuthQr(page, authCheck.needed ? authCheck : { needed: true, modalOpen: false, reason: '即梦当前未登录', url: targetUrl }));
    return;
  }

  // Phase A: Protocol-First (immune to DOM layout changes, checks credits & inherits page unlimited/watermark prefs)
  if (CONFIG.preferProtocol !== false && sel.preferProtocol !== false) {
    try {
      const pagePrefs = await readJimengPagePrefs(page);
      const proto = await tryProtocolGenerate({ page, preflightCreditData, pagePrefs, sel, started });
      if (proto && proto.terminal) {
        emitResult(proto.result);
        return;
      }
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      // 已提交即梦任务后任何异常都不得降级 DOM 重提（否则同一张图会被二次扣费）
      if (PROTOCOL_SUBMITTED_HID) {
        emitResult({
          ok: false,
          code: 'JIMENG_POLL_FAILED',
          stage: 'jimeng_poll',
          reason: `即梦任务 ${PROTOCOL_SUBMITTED_HID} 已提交但取图失败（${msg.slice(0, 120)}），为防重复扣积分已禁止降级重提，请稍后在即梦历史中查看`,
          historyId: PROTOCOL_SUBMITTED_HID,
          url: targetUrl,
          snapshot: '',
        });
        return;
      }
      // Content-moderation rejection (e.g. fail_code=2039): fail fast instead of a 95s DOM wait
      const rejectCodes = (sel.failCodeRejected || ['2039']).map(String);
      if (sel.failFastOnRejection !== false && rejectCodes.some((code) => msg.includes(code))) {
        emitResult({
          ok: false,
          code: 'CONTENT_REJECTED',
          stage: 'jimeng_content_review',
          reason: `即梦内容审核拒绝该原图（${msg}），已直接返回失败`,
          url: targetUrl,
          snapshot: '',
        });
        return;
      }
      // If session expired mid-call, pause cleanly with QR screenshot instead of wasting DOM retries
      if (/未登录|登录失效|session|ret=401|ret=1001|ret=10005/i.test(msg)) {
        await page.goto(targetUrl, { timeout: 30000 }).catch(() => {});
        await page.waitForTimeout(1400);
        const authCheck = await detectAuthNeeded(page, sel);
        emitResult(await captureAuthQr(page, authCheck.needed ? authCheck : { needed: true, modalOpen: false, reason: `即梦登录态失效（${msg}）`, url: targetUrl }));
        return;
      }
      const wantUnlimitedFb = CONFIG.enableUnlimited !== undefined ? Boolean(CONFIG.enableUnlimited) : true;
      if (!CONFIG.allowPaid) {
        const fbPrefs = await readJimengPagePrefs(page);
        if (!wantUnlimitedFb || !fbPrefs.unlimitedImage) {
          emitResult({
            ok: false,
            code: 'DOM_FALLBACK_BLOCKED',
            stage: 'jimeng_dom_fallback_guard',
            reason: `协议直连失败（${msg.slice(0, 100)}），且即梦页面未开启「畅享」偏好，为防止页面兜底误扣积分已拦截降级`,
            url: targetUrl,
            snapshot: '',
          });
          return;
        }
      }
      emitLog(1, `协议直连暂不可用（${msg.slice(0, 120)}），自动降级为 Ego 页面垫图兜底模式…`);
    }
  }

  // Phase B: Seamless DOM Fallback
  const curAfter = await page.url().catch(() => '');
  if (!curAfter.includes('/ai-tool/generate') && !curAfter.includes('/image/generate')) {
    await page.goto(targetUrl, { timeout: 30000 });
    await page.waitForTimeout(1600);
  }
  emitResult(await runDomFallback(page, sel, started));
}

try {
  await run();
} catch (err) {
  emitResult({
    ok: false,
    code: 'SELECTOR_MISMATCH',
    stage: 'jimeng_runtime',
    reason: String(err && err.message ? err.message : err),
    url: '',
    snapshot: '',
  });
}
