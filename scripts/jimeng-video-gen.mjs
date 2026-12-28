// Deterministic ego-browser nodejs script: Jimeng Seedance Image-to-Video (9:16 vertical, 5~10s, 720p).
// Architecture: Protocol-First (Ego CDP Cookies -> credit guard -> live video_generate catalog -> ImageX STS first-frame upload ->
// /mweb/v1/aigc_draft/generate gen_video -> /mweb/v1/get_history_by_ids MP4 download).
// Uses shared helpers from _common.mjs (emitLog, emitResult, acquireTaskSpace, getOrOpenDomainPage, safeSnapshot).
const fs = await import('node:fs/promises');
const crypto = await import('node:crypto');
const path = await import('node:path');

const ORIGIN = 'https://jimeng.jianying.com';
const AID = 513695;
const APP_VERSION = '5.8.0';
const PLATFORM_CODE = '7';
const DRAFT_VERSION = '3.3.20';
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
  const isSubmitCall = /aigc_draft\/generate/i.test(uri);
  let resp;
  for (let attempt = 0; attempt < (isSubmitCall ? 1 : 2); attempt += 1) {
    try {
      resp = await page.evaluate(async ({ url: reqUrl, bodyStr, reqHeaders }) => {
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
      break;
    } catch (evalErr) {
      const em = String(evalErr?.message || evalErr || '');
      const isTransient = /timed out|Failed to fetch|Execution context was destroyed/i.test(em);
      if (attempt === 0 && !isSubmitCall && isTransient) {
        await new Promise((r) => setTimeout(r, 2500));
        continue;
      }
      throw evalErr;
    }
  }
  const text = resp.text || '';
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`即梦视频接口返回非 JSON（HTTP ${resp.status}）：${text.slice(0, 180)}`);
  }
  if (parsed.ret !== undefined && String(parsed.ret) !== '0') {
    const retStr = String(parsed.ret);
    const err = new Error(`即梦视频接口错误 ret=${retStr}：${parsed.errmsg || '未知错误'}`);
    err.ret = retStr;
    if (['401', '1001', '10005', '10006'].includes(retStr) || /未登录|登录|session/i.test(String(parsed.errmsg || ''))) {
      err.isAuthError = true;
    }
    throw err;
  }
  return parsed.data ?? parsed;
}

async function imageXSignedRequest(sts, { method = 'GET', queryObj = {}, bodyStr = '' }) {
  const host = 'imagex.bytedanceapi.com';
  const region = 'cn-north-1';
  const service = 'imagex';
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const sortedKeys = Object.keys(queryObj).sort();
  const canonicalQuery = sortedKeys
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(queryObj[k]))}`)
    .join('&');
  const payloadHash = sha256Hex(bodyStr);
  const canonicalHeaders = `host:${host}\nx-amz-date:${amzDate}\nx-amz-security-token:${sts.session_token}\n`;
  const signedHeaders = 'host;x-amz-date;x-amz-security-token';
  const canonicalRequest = `${method}\n/\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = hmacSha256(`AWS4${sts.secret_access_key}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${sts.access_key_id}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(`https://${host}/?${canonicalQuery}`, {
    method,
    headers: {
      Host: host,
      'X-Amz-Date': amzDate,
      'X-Amz-Security-Token': sts.session_token,
      Authorization: authorization,
      ...(bodyStr ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(bodyStr ? { body: bodyStr } : {}),
  });
  return res.json();
}

async function uploadFirstFrameToImageX(page, imagePath) {
  const imgBuf = await fs.readFile(imagePath);
  const sts = await jimengApiCall(page, '/mweb/v1/get_upload_token', { scene: 2 });
  if (!sts || !sts.access_key_id || !sts.secret_access_key || !sts.session_token || !sts.space_name) {
    throw new Error('获取即梦 ImageX 首帧上传凭证失败');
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
    throw new Error(`ApplyImageUpload 失败：${JSON.stringify(applyRes?.ResponseMetadata?.Error || applyRes).slice(0, 180)}`);
  }
  const putRes = await fetch(`https://${uploadHost}/upload/v1/${storeInfo.StoreUri}`, {
    method: 'POST',
    headers: {
      Authorization: storeInfo.Auth,
      'Content-Type': 'application/octet-stream',
      'Content-CRC32': crc32Hex(imgBuf),
    },
    body: imgBuf,
  });
  const putJson = await putRes.json();
  if (putJson?.code !== 2000) {
    throw new Error(`ImageX 上传字节失败：${JSON.stringify(putJson).slice(0, 160)}`);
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
  if (!uri) throw new Error('CommitImageUpload 未返回 ImageUri');
  return {
    uri,
    width: Number(pluginInfo.ImageWidth || 1080),
    height: Number(pluginInfo.ImageHeight || 1920),
    format: String(pluginInfo.ImageFormat || ''),
    title: path.basename(imagePath, path.extname(imagePath)) || 'ref',
  };
}

async function vodSignedRequest(sts, { method = 'GET', queryObj = {}, bodyStr = '' }) {
  const host = sts.upload_domain || 'vod.bytedanceapi.com';
  const region = 'cn-north-1';
  const service = 'vod';
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const sortedKeys = Object.keys(queryObj).sort();
  const canonicalQuery = sortedKeys
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(queryObj[k]))}`)
    .join('&');
  const payloadHash = sha256Hex(bodyStr);
  const canonicalHeaders = `host:${host}\nx-amz-date:${amzDate}\nx-amz-security-token:${sts.session_token}\n`;
  const signedHeaders = 'host;x-amz-date;x-amz-security-token';
  const canonicalRequest = `${method}\n/\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = hmacSha256(`AWS4${sts.secret_access_key}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${sts.access_key_id}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(`https://${host}/?${canonicalQuery}`, {
    method,
    headers: {
      Host: host,
      'X-Amz-Date': amzDate,
      'X-Amz-Security-Token': sts.session_token,
      Authorization: authorization,
      ...(bodyStr ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(bodyStr ? { body: bodyStr } : {}),
  });
  return res.json();
}

async function uploadVideoToVod(page, videoPath) {
  const vidBuf = await fs.readFile(videoPath);
  const sts = await jimengApiCall(page, '/mweb/v1/get_upload_token', { scene: 1 });
  if (!sts || !sts.access_key_id || !sts.secret_access_key || !sts.session_token || !sts.space_name) {
    throw new Error('获取即梦 VOD 视频上传凭证失败');
  }
  const applyRes = await vodSignedRequest(sts, {
    method: 'GET',
    queryObj: {
      Action: 'ApplyUploadInner',
      Version: '2020-11-19',
      SpaceName: sts.space_name,
      FileType: 'video',
      IsInner: '1',
      FileSize: String(vidBuf.length),
      s: Math.random().toString(36).slice(2, 13),
    },
  });
  const node = applyRes?.Result?.InnerUploadAddress?.UploadNodes?.[0];
  const storeInfo = node?.StoreInfos?.[0];
  const sessionKey = node?.SessionKey;
  const uploadHost = node?.UploadHost;
  if (!storeInfo || !uploadHost || !sessionKey) {
    throw new Error(`ApplyUploadInner 失败：${JSON.stringify(applyRes?.ResponseMetadata?.Error || applyRes).slice(0, 180)}`);
  }
  const putRes = await fetch(`https://${uploadHost}/upload/v1/${storeInfo.StoreUri}`, {
    method: 'POST',
    headers: {
      Authorization: storeInfo.Auth,
      'Content-Type': 'application/octet-stream',
      'Content-CRC32': crc32Hex(vidBuf),
    },
    body: vidBuf,
  });
  const putJson = await putRes.json();
  if (putJson?.code !== 2000) {
    throw new Error(`VOD 上传视频字节失败：${JSON.stringify(putJson).slice(0, 160)}`);
  }
  const commitRes = await vodSignedRequest(sts, {
    method: 'POST',
    queryObj: {
      Action: 'CommitUploadInner',
      Version: '2020-11-19',
      SpaceName: sts.space_name,
    },
    bodyStr: JSON.stringify({ SessionKey: sessionKey, Functions: [] }),
  });
  const result = commitRes?.Result?.Results?.[0] || {};
  const vid = String(result.Vid || '').trim();
  if (!vid) {
    throw new Error(`CommitUploadInner 未返回 Vid：${JSON.stringify(commitRes).slice(0, 180)}`);
  }
  const meta = result.VideoMeta || {};
  const durationSec = Number(meta.Duration || 5);
  return {
    vid,
    width: Number(meta.Width || meta.OriginWidth || 1080),
    height: Number(meta.Height || meta.OriginHeight || 1920),
    durationMs: Math.max(1000, Math.round(durationSec * 1000)),
    durationSec,
    fps: Number(meta.Fps || 24),
    name: path.basename(videoPath),
  };
}

function buildUnifiedEditInput({ uploadedVideo = null, uploadedBgImage = null, uploadedRefImages = null, refImageRole = 'background', prompt = '' }) {
  const materialList = [];
  let videoIdx = -1;
  const imageIdxs = [];

  if (uploadedVideo) {
    videoIdx = materialList.length;
    materialList.push({
      type: '',
      id: crypto.randomUUID().toUpperCase(),
      material_type: 'video',
      video_info: {
        type: 'video',
        id: crypto.randomUUID().toUpperCase(),
        source_from: 'upload',
        name: uploadedVideo.name || '',
        vid: uploadedVideo.vid,
        fps: uploadedVideo.fps || 24,
        width: uploadedVideo.width || 1080,
        height: uploadedVideo.height || 1920,
        duration: uploadedVideo.durationMs || 5000,
      },
    });
  }

  const refImgs = Array.isArray(uploadedRefImages) && uploadedRefImages.length > 0
    ? uploadedRefImages.filter(Boolean)
    : (uploadedBgImage ? [uploadedBgImage] : []);

  for (let idx = 0; idx < refImgs.length; idx += 1) {
    const img = refImgs[idx];
    imageIdxs.push(materialList.length);
    materialList.push({
      type: '',
      id: crypto.randomUUID().toUpperCase(),
      material_type: 'image',
      image_info: {
        type: 'image',
        id: crypto.randomUUID().toUpperCase(),
        source_from: 'upload',
        platform_type: 1,
        name: '',
        image_uri: img.uri,
        uri: img.uri,
        width: img.width || 1080,
        height: img.height || 1440,
        format: img.format || '',
        title: img.title || (refImageRole === 'product' ? `product_ref_${idx + 1}` : 'scene_bg'),
      },
    });
  }

  // 解析提示词中的 {{VIDEO1}} 与 {{IMG1}}..{{IMGn}} 占位符，构建官方 DAUnifiedEditMeta 精确引用列表
  const rawPrompt = String(prompt || '').trim();
  const metaList = [];
  const tokenRe = /(\{\{VIDEO1\}\}|\{\{IMG(\d+)\}\})/g;
  let lastIndex = 0;
  let hasVideoRef = false;
  const referencedImgSlots = new Set();
  let m;
  while ((m = tokenRe.exec(rawPrompt)) !== null) {
    const before = rawPrompt.slice(lastIndex, m.index);
    if (before) {
      metaList.push({ type: '', id: crypto.randomUUID().toUpperCase(), meta_type: 'text', text: before });
    }
    if (m[1] === '{{VIDEO1}}' && videoIdx >= 0) {
      hasVideoRef = true;
      metaList.push({
        type: '',
        id: crypto.randomUUID().toUpperCase(),
        meta_type: 'video',
        text: '',
        material_ref: { type: '', id: crypto.randomUUID().toUpperCase(), material_idx: videoIdx },
      });
    } else if (m[2]) {
      const slot = Number(m[2]) - 1;
      if (slot >= 0 && slot < imageIdxs.length) {
        referencedImgSlots.add(slot);
        metaList.push({
          type: '',
          id: crypto.randomUUID().toUpperCase(),
          meta_type: 'image',
          text: '',
          material_ref: { type: '', id: crypto.randomUUID().toUpperCase(), material_idx: imageIdxs[slot] },
        });
      }
    }
    lastIndex = tokenRe.lastIndex;
  }
  const tail = rawPrompt.slice(lastIndex);
  if (tail) {
    metaList.push({ type: '', id: crypto.randomUUID().toUpperCase(), meta_type: 'text', text: tail });
  }
  // 若提示词中未显式写占位符，补齐素材引用确保全能参考生效
  if (videoIdx >= 0 && !hasVideoRef) {
    metaList.unshift(
      { type: '', id: crypto.randomUUID().toUpperCase(), meta_type: 'text', text: '基于主图参考视频' },
      {
        type: '',
        id: crypto.randomUUID().toUpperCase(),
        meta_type: 'video',
        text: '',
        material_ref: { type: '', id: crypto.randomUUID().toUpperCase(), material_idx: videoIdx },
      },
      { type: '', id: crypto.randomUUID().toUpperCase(), meta_type: 'text', text: '：' },
    );
  }
  const missingImgSlots = imageIdxs.map((_, idx) => idx).filter((idx) => !referencedImgSlots.has(idx));
  if (missingImgSlots.length > 0) {
    const imgPrefix = refImageRole === 'product'
      ? (imageIdxs.length > 1 ? '，同时综合参考多角度商品实拍图' : '，将视频中的产品替换为参考图')
      : (refImageRole === 'hand' ? '，将人物手部替换为手模参考图' : '，背景严格参考实拍场景图');
    metaList.push({ type: '', id: crypto.randomUUID().toUpperCase(), meta_type: 'text', text: imgPrefix });
    missingImgSlots.forEach((slot, i) => {
      if (i > 0) metaList.push({ type: '', id: crypto.randomUUID().toUpperCase(), meta_type: 'text', text: '、' });
      metaList.push({
        type: '',
        id: crypto.randomUUID().toUpperCase(),
        meta_type: 'image',
        text: '',
        material_ref: { type: '', id: crypto.randomUUID().toUpperCase(), material_idx: imageIdxs[slot] },
      });
    });
  }

  return {
    type: '',
    id: crypto.randomUUID().toUpperCase(),
    material_list: materialList,
    meta_list: metaList,
  };
}

function pickVideoModel(rawCatalog, wantedKey, wantedDuration = 5, wantedRatio = '9:16', preferOmniRef = false, wantedResolution = '720p', preferLowestCost = false) {
  const merged = new Map();
  (function walk(v) {
    if (!v || typeof v !== 'object') return;
    if (typeof v.model_req_key === 'string' && v.model_req_key) {
      const k = v.model_req_key;
      const prev = merged.get(k) || { key: k, name: '', feats: [], durations: [], ratios: [], resolutions: [], commercial: null };
      if (typeof v.model_name === 'string' && v.model_name.trim()) prev.name = v.model_name.trim();
      if (Array.isArray(v.feats) && v.feats.length) prev.feats = v.feats;
      if (Array.isArray(v.duration_option) && v.duration_option.length) prev.durations = v.duration_option.filter(Number.isInteger);
      if (Array.isArray(v.video_aspect_ratio_option) && v.video_aspect_ratio_option.length) prev.ratios = v.video_aspect_ratio_option;
      if (v.commercial_config && typeof v.commercial_config === 'object') prev.commercial = v.commercial_config;
      if (Array.isArray(v.options)) {
        const fpsOpt = v.options.find((o) => o && o.key === 'fps');
        const fps = Number(fpsOpt?.enum_val?.int_value?.[0] || 24) || 24;
        const framesOpt = v.options.find((o) => o && o.key === 'frames');
        if (Array.isArray(framesOpt?.enum_val?.int_value) && framesOpt.enum_val.int_value.length) {
          const secs = [...new Set(framesOpt.enum_val.int_value.map((f) => Math.round(Number(f) / fps)).filter((s) => s >= 2))];
          if (secs.length) prev.durations = secs;
        }
        const ratioOpt = v.options.find((o) => o && o.key === 'video_aspect_ratio');
        if (Array.isArray(ratioOpt?.enum_val?.string_value) && ratioOpt.enum_val.string_value.length) {
          prev.ratios = ratioOpt.enum_val.string_value;
        }
        const resOpt = v.options.find((o) => o && o.key === 'resolution');
        if (Array.isArray(resOpt?.enum_val?.string_value) && resOpt.enum_val.string_value.length) {
          prev.resolutions = resOpt.enum_val.string_value;
        }
        const inputOpt = v.options.find((o) => o && o.key === 'input_media_type');
        if (Array.isArray(inputOpt?.enum_val?.string_value) && inputOpt.enum_val.string_value.includes('first_frame')) {
          if (!prev.feats.includes('support_first_image')) prev.feats.push('support_first_image');
        }
      }
      merged.set(k, prev);
    }
    for (const c of Object.values(v)) walk(c);
  })(rawCatalog);

  const list = [...merged.values()].filter((m) => m.name);
  const isOmniCapable = (m) => /seedance_(?:45|40)/i.test(m.key) || /seedance\s*2\./i.test(m.name);
  const costRank = (m) => {
    if (/seedance_40_vision/i.test(m.key)) return 1;
    if (/seedance_40_pro_vision/i.test(m.key)) return 2;
    if (/seedance_40_mini/i.test(m.key)) return 3;
    if (/seedance_40(?!_pro)/i.test(m.key)) return 4;
    if (/seedance_45_flash/i.test(m.key)) return 5;
    if (/vgfm_3\.0_fast/i.test(m.key)) return 6;
    return 10;
  };
  list.sort((a, b) => {
    if (preferLowestCost) {
      const ca = costRank(a);
      const cb = costRank(b);
      if (ca !== cb) return ca - cb;
    }
    if (preferOmniRef) {
      const aOmni = isOmniCapable(a) ? 1 : 0;
      const bOmni = isOmniCapable(b) ? 1 : 0;
      if (bOmni !== aOmni) return bOmni - aOmni;
      const aDraft = /draft/i.test(a.key) ? 1 : 0;
      const bDraft = /draft/i.test(b.key) ? 1 : 0;
      if (aDraft !== bDraft) return aDraft - bDraft;
    }
    const aRef = a.feats.includes('support_first_image') ? 1 : 0;
    const bRef = b.feats.includes('support_first_image') ? 1 : 0;
    const aSeed = /seedance/i.test(a.name + a.key) ? 1 : 0;
    const bSeed = /seedance/i.test(b.name + b.key) ? 1 : 0;
    return (bRef - aRef) || (bSeed - aSeed);
  });

  const want = String(wantedKey || '').trim();
  const chosen = (want && (list.find((m) => m.key === want) || list.find((m) => m.name.toLowerCase().includes(want.toLowerCase()))))
    || list[0]
    || { key: preferLowestCost ? 'dreamina_seedance_40_mini' : (preferOmniRef ? 'dreamina_seedance_45_flash' : 'dreamina_seedance_45_pro'), name: preferLowestCost ? 'Seedance 2.0 mini' : 'Seedance 2.5 Flash', feats: ['support_first_image'], durations: [4, 5, 8, 10], ratios: ['9:16', '3:4', '16:9'], resolutions: ['480p', '720p'], commercial: null };

  const durations = chosen.durations.length > 0 ? chosen.durations : [4, 5, 8, 10];
  let duration = durations.includes(Number(wantedDuration))
    ? Number(wantedDuration)
    : durations.reduce((best, cur) => (Math.abs(cur - Number(wantedDuration)) < Math.abs(best - Number(wantedDuration)) ? cur : best), durations[0]);
  const ratios = chosen.ratios.length > 0 ? chosen.ratios : ['9:16', '3:4', '16:9', '1:1'];
  const ratio = ratios.includes(wantedRatio) ? wantedRatio : ratios[0];
  const resolutions = chosen.resolutions.length > 0 ? chosen.resolutions : ['480p', '720p'];
  const wantRes = String(wantedResolution || '720p').toLowerCase();
  const resolution = resolutions.includes(wantRes) ? wantRes : (resolutions.includes('480p') && preferLowestCost ? '480p' : resolutions[0]);

  let benefitType = '';
  const priceCfgs = chosen.commercial?.resolution_price_configs;
  if (Array.isArray(priceCfgs)) {
    const matchedCfg = priceCfgs.find((c) => String(c?.resolution || '').toLowerCase() === resolution);
    if (matchedCfg) {
      benefitType = (!preferOmniRef && matchedCfg.no_input_video_price?.benefit_type)
        ? matchedCfg.no_input_video_price.benefit_type
        : (matchedCfg.price?.benefit_type || '');
    }
  } else if (chosen.commercial?.default?.benefit_type) {
    benefitType = chosen.commercial.default.benefit_type;
  }

  return {
    modelKey: chosen.key,
    modelName: chosen.name || chosen.key,
    supportsFirstFrame: chosen.feats.includes('support_first_image') || chosen.feats.length === 0,
    supportsOmniRef: isOmniCapable(chosen),
    duration,
    ratio,
    resolution,
    benefitType,
  };
}

function extractVideoInfo(record, expectedItemId = '') {
  const wantId = String(expectedItemId || '').trim();
  for (const item of (record?.item_list || [])) {
    const itemId = String(item?.common_attr?.id || item?.id || '').trim();
    if (wantId && itemId !== wantId) continue;
    const video = item?.video || {};
    const url = video?.transcoded_video?.origin?.video_url
      || video?.play_url
      || video?.download_url
      || video?.url
      || '';
    if (typeof url === 'string' && url.length > 0) return { itemId, url };
  }
  return { itemId: '', url: '' };
}

function findHistoryRecordById(pollData, targetHistoryId) {
  const tid = String(targetHistoryId || '').trim();
  if (!tid || !pollData || typeof pollData !== 'object') return null;
  const direct = pollData[tid];
  if (direct && typeof direct === 'object') {
    const did = String(direct?.history_record_id || direct?.id || direct?.history_id || direct?.task?.history_record_id || '').trim();
    if (!did || did === tid) return direct;
  }
  if (Array.isArray(pollData.history_list)) {
    const matched = pollData.history_list.find((r) => {
      const rid = String(r?.history_record_id || r?.id || r?.history_id || r?.task?.history_record_id || '').trim();
      return Boolean(rid) && rid === tid;
    });
    if (matched) return matched;
  }
  return null;
}

async function readJimengVideoPrefs(page) {
  try {
    return await page.evaluate(() => {
      let closeWatermark = true;
      let unlimitedVideo = false;
      try {
        const wm = JSON.parse(localStorage.getItem('WATERMARK_SETTING') || 'null');
        if (wm && typeof wm.closeWatermark === 'boolean') closeWatermark = wm.closeWatermark;
      } catch {}
      try {
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i) || '';
          if (/^dreamina__unlimited:video:[^:]+:preference$/i.test(k) && localStorage.getItem(k) === 'true') {
            unlimitedVideo = true;
          }
        }
      } catch {}
      return { closeWatermark, unlimitedVideo };
    });
  } catch {
    return { closeWatermark: true, unlimitedVideo: false };
  }
}

async function fetchWatermarkFreeVideoUrl(page, itemId) {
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
        is_for_video_download: true,
      },
      { da_version: DRAFT_VERSION, web_version: WEB_VERSION },
    );
    // 严格按 itemId 精确匹配，严禁盲取 item_list[0] 导致串存其他队列任务的成品视频
    const info = extractVideoInfo(data, itemId);
    return info.url || '';
  } catch {
    return '';
  }
}

async function run() {
  const started = Date.now();
  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  emitLog(1, '连接即梦会话（协议直连 Seedance 图生视频）…');
  const targetUrl = 'https://jimeng.jianying.com/ai-tool/video/generate';
  const page = await getOrOpenDomainPage(task, 'jimeng.jianying.com', targetUrl);
  const curUrl = await page.url().catch(() => '');
  if (!curUrl.includes('jimeng.jianying.com')) {
    await page.goto(targetUrl, { timeout: 30000 });
    await page.waitForTimeout(1400);
  }

  // 1. Pre-flight session & credit check via in-page same-origin fetch (no CDP cookie reading required)
  let creditData = null;
  try {
    creditData = await jimengApiCall(page, '/commerce/v1/benefits/user_credit', {});
  } catch (err) {
    if (err?.isAuthError || /未登录|登录|session|ret=(401|1001|10005|10006)/i.test(String(err?.message || ''))) {
      let authImage = '';
      if (CONFIG.authScreenshotPath) {
        try { await page.screenshot({ path: CONFIG.authScreenshotPath }); authImage = CONFIG.authScreenshotFilename || ''; } catch {}
      }
      emitResult({
        ok: false,
        code: 'WAITING_AUTH',
        stage: 'jimeng_video_auth',
        qrDetected: Boolean(authImage),
        authImage,
        authUrl: 'https://jimeng.jianying.com/ai-tool/home',
        reason: '即梦尚未登录，请扫码登录后点击「我已登录，继续执行」',
      });
      return;
    }
    throw err;
  }

  const pagePrefs = await readJimengVideoPrefs(page);
  const enableUnlimited = CONFIG.enableUnlimited !== undefined
    ? Boolean(CONFIG.enableUnlimited)
    : /_vision$/i.test(String(CONFIG.jimengVideoModel || ''));
  const wantNoWatermark = CONFIG.closeWatermark !== undefined
    ? Boolean(CONFIG.closeWatermark)
    : (pagePrefs.closeWatermark !== false);

  const cr = creditData?.credit || {};
  const totalCredits = Number(cr.vip_credit ?? 0) + Number(cr.gift_credit ?? 0) + Number(cr.purchase_credit ?? 0);
  const minKeep = Math.max(0, Number(CONFIG.minCreditsToKeep ?? 0));
  emitLog(1, `即梦当前可用积分 ${totalCredits}${enableUnlimited ? ' · 0积分畅用' : ''}${wantNoWatermark ? ' · 无水印下载' : ''}`);
  if (!enableUnlimited && (totalCredits <= 0 || (minKeep > 0 && totalCredits <= minKeep))) {
    emitResult({
      ok: false,
      code: 'INSUFFICIENT_CREDITS',
      stage: 'jimeng_video_credit',
      reason: totalCredits <= 0
        ? '即梦账号积分不足（余额 0），已拦截视频生成'
        : `即梦积分 ${totalCredits} 触及保留下限 ${minKeep}，已拦截视频生成`,
    });
    return;
  }

  // 2. Resume existing history_record_id directly (0 upload, 0 re-submit, instant poll check)
  const resumeHistoryId = String(CONFIG.resumeHistoryId || '').trim();
  const useOmniVideoRef = Boolean(CONFIG.sourceVideoPath);
  let picked = {
    modelKey: String(CONFIG.jimengVideoModel || 'dreamina_seedance_40_vision'),
    modelName: String(CONFIG.jimengVideoModel || 'Seedance 2.0 Fast VIP'),
    supportsFirstFrame: true,
    supportsOmniRef: true,
    duration: Number(CONFIG.durationSec || 4),
    ratio: String(CONFIG.aspectRatio || '3:4'),
    resolution: String(CONFIG.resolution || '720p'),
    benefitType: '',
  };
  let sourceMode = resumeHistoryId ? 'resume_history_poll' : 'first_frame_i2v';
  let historyId = resumeHistoryId;

  if (!historyId) {
    // Live video model catalog (when sourceVideoPath is present, prefer Seedance 2.0/2.5 全能参考)
    const catalogData = await jimengApiCall(
      page,
      '/mweb/v1/video_generate/get_common_config',
      { scene: 'generate_video', params: { needCache: true, needRefresh: false } },
      { web_version: WEB_VERSION, da_version: DRAFT_VERSION, aigc_features: 'app_lip_sync' },
    );
    picked = pickVideoModel(
      catalogData,
      CONFIG.jimengVideoModel,
      CONFIG.durationSec || 5,
      CONFIG.aspectRatio || '9:16',
      useOmniVideoRef,
      CONFIG.resolution || '720p',
      Boolean(CONFIG.preferLowestCost),
    );
    emitLog(1, `已选视频模型：${picked.modelName}（${picked.ratio} · ${picked.duration}s · ${picked.resolution} · ${useOmniVideoRef ? '全能参考·基于主图视频' : '首帧图生视频'}）`);

    // 3. Upload reference media
    let firstFrameObj = null;
    let unifiedEditInput = null;
    if (useOmniVideoRef) {
      const prodRefList = Array.isArray(CONFIG.productRefImagePaths) && CONFIG.productRefImagePaths.length > 0
        ? CONFIG.productRefImagePaths.map((p) => String(p || '').trim()).filter(Boolean).slice(0, 6)
        : (CONFIG.productRefImagePath ? [String(CONFIG.productRefImagePath).trim()] : []);
      const refImageRole = prodRefList.length > 0 ? 'product' : (CONFIG.handRefImagePath ? 'hand' : 'background');
      const refImgPaths = prodRefList.length > 0
        ? prodRefList
        : (CONFIG.handRefImagePath ? [String(CONFIG.handRefImagePath).trim()] : (CONFIG.backgroundRefImagePath ? [String(CONFIG.backgroundRefImagePath).trim()] : []));
      emitLog(1, refImageRole === 'product'
        ? `正在上传原实况视频至即梦 VOD（作为编辑垫图，搭配 ${refImgPaths.length} 张多角度商品参考图）…`
        : (refImageRole === 'hand'
          ? '正在上传原实况视频至即梦 VOD（锁死背景与产品，仅替换手部）…'
          : '正在上传原视频至即梦 VOD（锁定原视频主体与运镜）…'));
      const uploadedVideo = await uploadVideoToVod(page, CONFIG.sourceVideoPath);
      const uploadedRefImages = [];
      for (let ri = 0; ri < refImgPaths.length; ri += 1) {
        emitLog(1, refImageRole === 'product'
          ? `正在上传第 ${ri + 1}/${refImgPaths.length} 张商品多角度参考图…`
          : (refImageRole === 'hand'
            ? '正在上传选取的手模参考图作为手部替换参考图…'
            : '正在上传选取的背景图作为场景替换参考图…'));
        const up = await uploadFirstFrameToImageX(page, refImgPaths[ri]);
        if (up) uploadedRefImages.push(up);
      }
      unifiedEditInput = buildUnifiedEditInput({
        uploadedVideo,
        uploadedRefImages,
        refImageRole,
        prompt: String(CONFIG.videoPrompt || '').trim(),
      });
      sourceMode = uploadedRefImages.length > 0
        ? (refImageRole === 'product' ? 'omni_video_swap_product' : (refImageRole === 'hand' ? 'omni_video_swap_hand' : 'omni_video_plus_scene'))
        : 'omni_video_ref';
    } else if (CONFIG.baseImagePath && picked.supportsFirstFrame) {
      emitLog(1, '正在上传商品首帧垫图（锁主体外观）…');
      const uploaded = await uploadFirstFrameToImageX(page, CONFIG.baseImagePath);
      firstFrameObj = {
        type: 'image',
        id: crypto.randomUUID().toUpperCase(),
        source_from: 'upload',
        platform_type: 1,
        name: '',
        image_uri: uploaded.uri,
        width: uploaded.width,
        height: uploaded.height,
        format: uploaded.format || '',
        title: uploaded.title,
        uri: uploaded.uri,
      };
    }

    // 4. Submit Seedance gen_video task
    emitLog(2, `正在提交即梦${unifiedEditInput ? '全能参考视频生成' : '图生视频'}任务（${picked.modelName} · ${picked.ratio} · ${picked.duration}s · ${picked.resolution}）…`);
    const componentId = crypto.randomUUID().toUpperCase();
    const metrics = JSON.stringify({
      enterFrom: 'click',
      isDefaultSeed: 1,
      promptSource: 'custom',
      isRegenerate: false,
      originSubmitId: crypto.randomUUID().toUpperCase(),
    });
    const commerce = { benefit_type: picked.benefitType || '', resource_id: 'generate_video', resource_id_type: 'str', resource_sub_type: 'aigc' };
    const videoGenInput = {
      duration_ms: picked.duration * 1000,
      first_frame_image: unifiedEditInput ? null : firstFrameObj,
      end_frame_image: null,
      fps: 24,
      id: crypto.randomUUID().toUpperCase(),
      min_version: unifiedEditInput ? '3.3.9' : '3.0.5',
      prompt: unifiedEditInput ? '' : String(CONFIG.videoPrompt || '').trim(),
      resolution: picked.resolution || String(CONFIG.resolution || '720p'),
      type: '',
      video_mode: 2,
      ...(unifiedEditInput ? { unified_edit_input: unifiedEditInput } : {}),
    };
    const draft = {
      type: 'draft',
      id: crypto.randomUUID().toUpperCase(),
      min_version: unifiedEditInput ? '3.3.9' : '3.0.5',
      is_from_tsn: true,
      version: DRAFT_VERSION,
      main_component_id: componentId,
      component_list: [
        {
          type: 'video_base_component',
          id: componentId,
          min_version: '1.0.0',
          metadata: {
            type: '',
            id: crypto.randomUUID().toUpperCase(),
            created_platform: 3,
            created_platform_version: '',
            created_time_in_ms: Date.now(),
            created_did: '',
          },
          generate_type: 'gen_video',
          aigc_mode: 'workbench',
          abilities: {
            type: '',
            id: crypto.randomUUID().toUpperCase(),
            gen_video: {
              id: crypto.randomUUID().toUpperCase(),
              type: '',
              text_to_video_params: {
                type: '',
                id: crypto.randomUUID().toUpperCase(),
                model_req_key: picked.modelKey,
                priority: 0,
                seed: Math.floor(Math.random() * 100000000) + 2500000000,
                video_aspect_ratio: picked.ratio,
                video_gen_inputs: [videoGenInput],
              },
              video_task_extra: metrics,
            },
          },
        },
      ],
    };

    let submitData;
    try {
      submitData = await jimengApiCall(
        page,
        '/mweb/v1/aigc_draft/generate',
        {
          extend: { root_model: picked.modelKey, m_video_commerce_info: commerce, m_video_commerce_info_list: [commerce] },
          submit_id: crypto.randomUUID().toUpperCase(),
          enable_unlimited: Boolean(enableUnlimited || /_vision$/i.test(picked.modelKey)),
          is_regenerate: false,
          metrics_extra: metrics,
          draft_content: JSON.stringify(draft),
          http_common_info: { aid: AID },
        },
        { aigc_features: 'app_lip_sync', web_version: WEB_VERSION, da_version: DRAFT_VERSION, web_component_open_flag: '1' },
      );
    } catch (err) {
      if (err.ret === '1006' || err.ret === '5000' || err.ret === '5006') {
        emitResult({ ok: false, code: 'INSUFFICIENT_CREDITS', stage: 'jimeng_video_submit', reason: err.message });
        return;
      }
      if (err.ret === '1312' || /ret=1312\b/.test(String(err.message || ''))) {
        emitResult({
          ok: false,
          code: 'VIDEO_RATE_LIMITED',
          retryable: true,
          stage: 'jimeng_video_submit',
          reason: '即梦当前并发通道繁忙或触发频控（ret=1312），已自动延后 60s 重试',
        });
        return;
      }
      throw err;
    }

    historyId = String(submitData?.aigc_data?.history_record_id || '').trim();
    if (!historyId) throw new Error('即梦视频接口未返回 history_record_id');
    if (typeof emitItem === 'function') {
      emitItem({ type: 'jimeng_history_id', historyId });
    }
    emitLog(2, `已提交即梦视频任务（historyId=${historyId}），等待生成…`);
  }

  // 5. Poll until video URL ready (or hand off to background poller via VIDEO_QUEUED when queuing)
  const timeoutMs = Number(CONFIG.pollTimeoutMs || (resumeHistoryId ? 10000 : 360000));
  const deadline = Date.now() + timeoutMs;
  let videoInfo = { itemId: '', url: '' };
  let lastStatus = null;
  let pollCount = 0;
  while (Date.now() < deadline || pollCount === 0) {
    pollCount += 1;
    if (!(resumeHistoryId && pollCount === 1)) {
      await new Promise((r) => setTimeout(r, 5000));
    }
    let pollData;
    try {
      pollData = await jimengApiCall(page, '/mweb/v1/get_history_by_ids', { history_ids: [historyId] });
    } catch (pollErr) {
      // 轮询阶段偶发 ret=1015/网络抖动不直接判失败、不丢 historyId，交给后台下轮继续轮询拉取
      emitLog(2, `即梦进度查询瞬时异常（${String(pollErr?.message || pollErr).slice(0, 80)}），保留任务 ID ${historyId} 下轮继续轮询…`);
      break;
    }
    // 严格按 historyId 匹配记录，严禁盲取 history_list[0] 导致拉回其他队列任务的成品视频
    const record = findHistoryRecordById(pollData, historyId);
    if (!record) {
      if (resumeHistoryId && Date.now() >= deadline) break;
      continue;
    }
    const st = record?.task?.status ?? record?.status;
    lastStatus = st;
    videoInfo = extractVideoInfo(record);
    if (videoInfo.url) break;
    if (STATUS_FAILED.has(st)) {
      const failCode = String(record?.fail_code ?? record?.task?.fail_code ?? '').trim();
      const failMsg = String(record?.fail_starling_message || record?.fail_msg || record?.errmsg || '').trim();
      const isCancelled = failCode === '7000000' || /生成已取消|已取消|cancel/i.test(failMsg);
      emitResult({
        ok: false,
        code: isCancelled ? 'VIDEO_GEN_CANCELLED' : 'VIDEO_GEN_FAILED',
        historyId,
        status: st,
        failCode,
        stage: 'jimeng_video_poll',
        reason: isCancelled
          ? `即梦生成已取消（status=${st}${failCode ? ` fail_code=${failCode}` : ''}${failMsg ? `：${failMsg}` : ''}）`
          : `即梦视频生成失败或被拦截（status=${st}${failCode ? ` fail_code=${failCode}` : ''}${failMsg ? `：${failMsg}` : ''}）`,
      });
      return;
    }
    if (STATUS_DONE.has(st)) {
      emitResult({
        ok: false,
        code: 'VIDEO_GEN_FAILED',
        historyId,
        status: st,
        stage: 'jimeng_video_poll',
        reason: `即梦视频任务已结束但未返回下载地址（status=${st}）`,
      });
      return;
    }
    if (pollCount % 3 === 0 && !resumeHistoryId) {
      emitLog(2, `即梦视频渲染中…（已等待 ${Math.round((Date.now() - started) / 1000)}s）`);
    }
    if (resumeHistoryId && Date.now() >= deadline) break;
  }
  if (!videoInfo.url) {
    emitResult({
      ok: false,
      code: 'VIDEO_QUEUED',
      historyId,
      status: lastStatus,
      model: picked.modelKey,
      modelName: picked.modelName,
      durationSec: picked.duration,
      aspectRatio: picked.ratio,
      resolution: picked.resolution || String(CONFIG.resolution || '720p'),
      stage: 'jimeng_video_queued',
      reason: `即梦视频排队生成中（historyId=${historyId}），已转入后台定时轮询拉取`,
    });
    return;
  }

  // 6. Prefer watermark-free MP4 via /mweb/v1/get_local_item_list (use_commerce_benefits_type: 'rwm')
  let videoUrl = videoInfo.url;
  let watermarkFree = false;
  if (wantNoWatermark && videoInfo.itemId) {
    const rwmUrl = await fetchWatermarkFreeVideoUrl(page, videoInfo.itemId);
    if (rwmUrl) {
      videoUrl = rwmUrl;
      watermarkFree = true;
    }
  }

  emitLog(2, watermarkFree ? '视频渲染完成，正在下载无水印高清 MP4（rwm 权益直出）…' : '视频渲染完成，正在下载高清 MP4 到本地素材库…');
  const dlRes = await fetch(videoUrl, { headers: { Referer: `${ORIGIN}/` } });
  if (!dlRes.ok) throw new Error(`下载视频失败 HTTP ${dlRes.status}`);
  const buf = Buffer.from(await dlRes.arrayBuffer());
  await fs.mkdir(path.dirname(CONFIG.outputPath), { recursive: true });
  await fs.writeFile(CONFIG.outputPath, buf);

  emitResult({
    ok: true,
    mode: 'jimeng_video_protocol',
    historyId,
    itemId: videoInfo.itemId || '',
    sourceMode,
    model: picked.modelKey,
    modelName: picked.modelName,
    durationSec: picked.duration,
    aspectRatio: picked.ratio,
    resolution: picked.resolution || String(CONFIG.resolution || '720p'),
    enableUnlimited: Boolean(enableUnlimited || /_vision$/i.test(picked.modelKey)),
    watermarkFree,
    outputPath: CONFIG.outputPath,
    outputFilename: CONFIG.outputFilename,
    sizeBytes: buf.length,
    elapsedMs: Date.now() - started,
  });
}

try {
  await run();
} catch (err) {
  emitResult({
    ok: false,
    code: 'SELECTOR_MISMATCH',
    stage: 'jimeng_video_runtime',
    reason: String(err && err.message ? err.message : err),
    url: 'https://jimeng.jianying.com/ai-tool/video/generate',
    snapshot: '',
  });
}
