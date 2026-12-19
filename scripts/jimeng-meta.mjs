// Zero-credit ego-browser nodejs script: Read live Jimeng credits & supported reference-image (byte_edit) models
// directly from the signed-in Ego (Lite) browser session via in-page same-origin fetch (credentials: 'include').
// Uses shared helpers from _common.mjs (emitResult, acquireTaskSpace, getOrOpenDomainPage).
const crypto = await import('node:crypto');

const ORIGIN = 'https://jimeng.jianying.com';
const AID = 513695;
const APP_VERSION = '5.8.0';
const PLATFORM_CODE = '7';
const DRAFT_VERSION = '3.3.20';
const WEB_VERSION = '7.5.0';
const WEB_ID = String(Math.floor(Math.random() * 1e18) + 7e18);

function signUri(uri, deviceTime) {
  return crypto
    .createHash('md5')
    .update(`9e2c|${uri.slice(-7)}|${PLATFORM_CODE}|${APP_VERSION}|${deviceTime}||11ac`)
    .digest('hex');
}

async function jimengApi(page, uri, data, extraParams = {}) {
  const deviceTime = Math.floor(Date.now() / 1000);
  const qs = new URLSearchParams({
    aid: String(AID),
    device_platform: 'web',
    region: 'CN',
    webId: WEB_ID,
    ...extraParams,
  }).toString();
  const sign = signUri(uri, deviceTime);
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
  const parsed = JSON.parse(resp.text);
  if (parsed.ret !== undefined && String(parsed.ret) !== '0') {
    const err = new Error(`ret=${parsed.ret}: ${parsed.errmsg || '未知错误'}`);
    err.ret = String(parsed.ret);
    throw err;
  }
  return parsed.data ?? parsed;
}

function extractByteEditModels(rawData) {
  const merged = new Map();
  (function walk(v) {
    if (!v || typeof v !== 'object') return;
    if (typeof v.model_req_key === 'string' && v.model_req_key) {
      const k = v.model_req_key;
      const prev = merged.get(k) || {
        key: k,
        name: '',
        tip: '',
        feats: [],
        blendEnable: false,
        resolutions: [],
      };
      if (typeof v.model_name === 'string' && v.model_name.trim()) prev.name = v.model_name.trim();
      if (typeof v.model_tip === 'string' && v.model_tip.trim()) prev.tip = v.model_tip.trim();
      if (Array.isArray(v.feats) && v.feats.length) prev.feats = v.feats;
      if (v.blend_enable) prev.blendEnable = true;
      if (v.resolution_map && typeof v.resolution_map === 'object') {
        prev.resolutions = Object.keys(v.resolution_map);
      }
      merged.set(k, prev);
    }
    for (const child of Object.values(v)) walk(child);
  })(rawData);

  const list = [...merged.values()]
    .filter((m) => m.name && (m.feats.includes('byte_edit') || m.blendEnable))
    .map((m) => ({
      key: m.key,
      name: m.name,
      tip: m.tip.slice(0, 60),
      resolutions: m.resolutions.length > 0 ? m.resolutions : ['1.5k', '2k'],
      isCrowdTest: m.feats.includes('crowd_test') || /内测/.test(m.name),
    }));

  // Prefer stable Seedream 5.5 / 5.0 models first, push crowd-test down
  list.sort((a, b) => Number(a.isCrowdTest) - Number(b.isCrowdTest));
  return list;
}

function extractVideoModels(rawData) {
  const merged = new Map();
  (function walk(v) {
    if (!v || typeof v !== 'object') return;
    if (typeof v.model_req_key === 'string' && v.model_req_key) {
      const k = v.model_req_key;
      const prev = merged.get(k) || {
        key: k,
        name: '',
        tip: '',
        feats: [],
        durations: [],
        ratios: [],
      };
      if (typeof v.model_name === 'string' && v.model_name.trim()) prev.name = v.model_name.trim();
      if (typeof v.model_tip === 'string' && v.model_tip.trim()) prev.tip = v.model_tip.trim();
      if (Array.isArray(v.feats) && v.feats.length) prev.feats = v.feats;
      if (Array.isArray(v.duration_option) && v.duration_option.length) {
        prev.durations = v.duration_option.filter(Number.isInteger);
      }
      if (Array.isArray(v.video_aspect_ratio_option) && v.video_aspect_ratio_option.length) {
        prev.ratios = v.video_aspect_ratio_option;
      }
      merged.set(k, prev);
    }
    for (const child of Object.values(v)) walk(child);
  })(rawData);

  const list = [...merged.values()]
    .filter((m) => m.name)
    .map((m) => ({
      key: m.key,
      name: m.name,
      tip: m.tip.slice(0, 60),
      durations: m.durations.length > 0 ? m.durations : [5, 8, 10],
      ratios: m.ratios.length > 0 ? m.ratios : ['9:16', '3:4', '16:9', '1:1'],
      supportsReference: m.feats.includes('support_first_image') || m.feats.includes('support_end_image'),
      isSeedance: /seedance/i.test(m.name) || /seedance/i.test(m.key),
    }));

  list.sort((a, b) => Number(b.supportsReference) - Number(a.supportsReference) || Number(b.isSeedance) - Number(a.isSeedance));
  return list;
}

async function run() {
  const task = await acquireTaskSpace(CONFIG.taskSpaceName || 'ecom-autopilot');
  const targetUrl = 'https://jimeng.jianying.com/ai-tool/generate/?type=image';
  const page = await getOrOpenDomainPage(task, 'jimeng.jianying.com', targetUrl);
  const curUrl = await page.url().catch(() => '');
  if (!curUrl.includes('jimeng.jianying.com')) {
    await page.goto(targetUrl, { timeout: 30000 });
    await page.waitForTimeout(1200);
  }

  const [creditRes, catalogRes, videoCatalogRes] = await Promise.allSettled([
    jimengApi(page, '/commerce/v1/benefits/user_credit', {}),
    jimengApi(
      page,
      '/mweb/v1/get_common_config',
      { is_client_filter: false, need_beta_model: true },
      {
        web_version: WEB_VERSION,
        da_version: DRAFT_VERSION,
        aigc_features: 'app_lip_sync',
        needCache: String(!CONFIG.refresh),
        needRefresh: String(Boolean(CONFIG.refresh)),
      },
    ),
    jimengApi(
      page,
      '/mweb/v1/video_generate/get_common_config',
      { scene: 'generate_video', params: { needCache: !CONFIG.refresh, needRefresh: Boolean(CONFIG.refresh) } },
      {
        web_version: WEB_VERSION,
        da_version: DRAFT_VERSION,
        aigc_features: 'app_lip_sync',
      },
    ),
  ]);

  let credits = null;
  if (creditRes.status === 'fulfilled') {
    const cr = creditRes.value?.credit || {};
    const vip = Number(cr.vip_credit ?? 0);
    const gift = Number(cr.gift_credit ?? 0);
    const purchase = Number(cr.purchase_credit ?? 0);
    credits = { vip, gift, purchase, total: vip + gift + purchase };
  }
  const creditAuthErr = creditRes.status === 'rejected'
    && /ret=(401|1001|10005|10006)|未登录|登录|session/i.test(String(creditRes.reason?.message || creditRes.reason || ''));
  if (!credits && creditAuthErr) {
    emitResult({
      ok: true,
      signedIn: false,
      credits: null,
      models: [],
      videoModels: [],
      defaultVideoModel: '',
      minCreditsToKeep: Number(CONFIG.minCreditsToKeep ?? 0),
    });
    return;
  }

  const pagePrefs = await page.evaluate(() => {
    let closeWatermark = true;
    let unlimitedImage = false;
    let unlimitedVideo = false;
    try {
      const wm = JSON.parse(localStorage.getItem('WATERMARK_SETTING') || 'null');
      if (wm && typeof wm.closeWatermark === 'boolean') closeWatermark = wm.closeWatermark;
    } catch {}
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i) || '';
        if (/^dreamina__unlimited:image:[^:]+:preference$/i.test(k) && localStorage.getItem(k) === 'true') unlimitedImage = true;
        if (/^dreamina__unlimited:video:[^:]+:preference$/i.test(k) && localStorage.getItem(k) === 'true') unlimitedVideo = true;
      }
    } catch {}
    return { closeWatermark, unlimitedImage, unlimitedVideo };
  }).catch(() => ({ closeWatermark: true, unlimitedImage: false, unlimitedVideo: false }));

  const models = catalogRes.status === 'fulfilled' ? extractByteEditModels(catalogRes.value) : [];
  const videoModels = videoCatalogRes.status === 'fulfilled' ? extractVideoModels(videoCatalogRes.value) : [];
  const defaultRes = '1.5k';
  emitResult({
    ok: true,
    signedIn: Boolean(credits || models.length > 0 || videoModels.length > 0),
    credits,
    models,
    defaultModel: models[0]?.key || '',
    defaultResolution: defaultRes,
    unlimitedImage: true,
    unlimitedVideo: true,
    closeWatermark: pagePrefs.closeWatermark,
    videoModels,
    defaultVideoModel: videoModels[0]?.key || '',
    minCreditsToKeep: Number(CONFIG.minCreditsToKeep ?? 0),
  });
}

try {
  await run();
} catch (err) {
  emitResult({
    ok: true,
    signedIn: false,
    credits: null,
    models: [],
    error: String(err && err.message ? err.message : err),
    minCreditsToKeep: Number(CONFIG.minCreditsToKeep ?? 0),
  });
}
