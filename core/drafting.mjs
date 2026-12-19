// Single-shot fast LLM drafter (~1.5s, lowest reasoning effort, no Agent loop)
// with 0ms deterministic local template fallback (AGENTS.md §2.4 & §5).
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { checkBannedWords, sanitizeBannedWords } from './guards.mjs';
import {
  FABE_SLIDE_SPECS,
  computeSellingPointsHash,
  extractSellingPointsFromAttributes,
  normalizeAfterSearchKeywords,
  normalizeAudienceProfile,
  normalizeAudienceTags,
  normalizeContentAngle,
  normalizeCopyLines,
  normalizeCopyPack,
  normalizeCoverStyle,
  normalizeFabeSlides,
  normalizeImageEditMode,
  normalizeNoteType,
  normalizeSceneCopyVariant,
  normalizeSceneImage,
  normalizeScenePreference,
  normalizeSellingPoints,
  normalizeSlidePlan,
  normalizeTierRows,
  normalizeViralBlueprint,
} from './models.mjs';

const DRAFT_SESSION_ID = `dsh-ecom-autopilot-draft-${randomUUID()}`;

// Douyin platform title length rule: Chinese / full-width = 2 units, ASCII = 1 unit, max 60 units (30 CN chars).
export function douyinTitleUnits(text = '') {
  let units = 0;
  for (const ch of String(text || '')) {
    units += ch.charCodeAt(0) <= 0x7f ? 1 : 2;
  }
  return units;
}

export function truncateDouyinTitle(text = '', maxUnits = 60) {
  const clean = String(text || '').replace(/\s{2,}/g, ' ').trim();
  if (douyinTitleUnits(clean) <= maxUnits) return clean;
  let out = '';
  let units = 0;
  for (const ch of clean) {
    const w = ch.charCodeAt(0) <= 0x7f ? 1 : 2;
    if (units + w > maxUnits) break;
    out += ch;
    units += w;
  }
  return out.replace(/[\s\-·|/]+$/, '').trim();
}

const META_INSTRUCTION_PATTERNS = [
  /并?避开零曝光(?:旧)?词(?:根)?/g,
  /避开[^，。；;\s]{0,12}词(?:根)?/g,
  /按已出单爆款[^，。；;]*/g,
  /基于[^，。；;]+(?:风格|提示词|主卡|爆款)?/g,
  /复刻[^，。；;]+/g,
  /(?:重新)?生成\s*\d*\s*张[^，。；;]*/g,
  /并?组装(?:为)?(?:商品卡|副卡|主卡)/g,
  /直接(?:发布|上架|发车)/g,
  /加入今日发车/g,
  /不要(?:出现|带|加)[^，。；;]*/g,
  /严禁[^，。；;]*/g,
];

function extractSceneHint(userPrompt = '', negativeKeywords = []) {
  let s = String(userPrompt || '');
  for (const pat of META_INSTRUCTION_PATTERNS) {
    s = s.replace(pat, ' ');
  }
  s = sanitizeText(s, negativeKeywords)
    .replace(/[，。！？；;、：:（）()【】[\]「」""'']/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // Drop leftover boilerplate fragments
  if (/^(主图|商品卡|裂变|新图|一张|1张|新主图|保护套|手机壳)$/.test(s)) return '';
  return s;
}

function mergeRedlineKeywords(negativeKeywords = [], complianceRedlines = []) {
  const out = [];
  for (const w of (Array.isArray(negativeKeywords) ? negativeKeywords : [])) {
    const clean = String(w || '').trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  for (const item of (Array.isArray(complianceRedlines) ? complianceRedlines : [])) {
    const phrase = String(typeof item === 'string' ? item : (item?.phrase || '')).trim();
    if (phrase && !out.includes(phrase)) out.push(phrase);
  }
  return out;
}

export function buildSingleVariableVariantGuide({ variantAxis = '', parentWinner = null, topic = '', sellingPoint = '', sceneName = '', negativeKeywords = [] } = {}) {
  const axis = String(variantAxis || '').trim().toLowerCase();
  if (!axis || !['hook', 'visual', 'structure'].includes(axis)) {
    return { axis: '', directive: '', freshHook: '', visualClause: '', structureBody: '' };
  }
  const tp = sanitizeText(topic || parentWinner?.topic || sceneName || parentWinner?.sceneName || '新机选壳', negativeKeywords).slice(0, 18) || '新机选壳';
  const sp = sanitizeText(sellingPoint || parentWinner?.sellingPoint || '手感质感', negativeKeywords).slice(0, 12) || '手感质感';
  const prevExpr = String(parentWinner?.expressionSummary || parentWinner?.title || '').trim();
  const variantNum = Math.max(1, Number(parentWinner?.variantTotal || 0) + 1);

  if (axis === 'hook') {
    const hookPool = [
      `新机手滑差点心碎！还好套了这${sp}`,
      `谁懂啊！${tp}这${sp}太绝了`,
      `后悔没早换！${sp}真戳我`,
      `说实话，${tp}别再乱踩雷啦`,
      `随手一拍都被问的${sp}！`,
    ];
    const picked = hookPool.find((h) => !prevExpr || !prevExpr.includes(h.slice(0, 4))) || hookPool[variantNum % hookPool.length];
    const freshHook = sanitizeText(picked, negativeKeywords).slice(0, 16);
    return {
      axis,
      freshHook,
      visualClause: '',
      structureBody: '',
      directive: `【单变量追变体 · 只改开头钩子】锁死「${tp} × ${sp}」内核不变，仅替换封面/前3秒 KOC 情绪反差钩子（严禁重复旧表达「${prevExpr.slice(0, 20)}」，改用「${freshHook}」这类真人直击短句）。`,
    };
  }
  if (axis === 'visual') {
    const visualPool = [
      '改用窗边斜射自然光近景特写构图，背景柔和浅景深虚化、真实手机微颗粒质感',
      '改用第一人称俯拍随手抓拍视角，干净高级自然光影层次与清透通透色调',
      '改用对镜半身生活感随手拍构图，柔和自然日光勾勒产品通透质感与材质细节',
    ];
    const visualClause = visualPool[(variantNum - 1) % visualPool.length];
    return {
      axis,
      freshHook: '',
      visualClause,
      structureBody: '',
      directive: `【单变量追变体 · 只改画面风格】锁死「${tp} × ${sp}」与 KOC 故事内核不变，仅切换拍摄背景/景别与光影风格：${visualClause}。`,
    };
  }
  const structurePool = [
    `刚拿新机手滑摔了一下心差点停跳，还好套了这款${formatShellPhrase(sp)}一点事没有！手感超顺还不笨重，新机党真的别裸奔～`,
    `纠结半天${tp}，试完这个${sp}直接定下来了！上手软fufu的特别显气质，边边也能防磕碰，越拿越顺手^_^`,
    `真心劝新机别瞎买壳！我踩过几个雷才换到这款${sp}，既不遮原机颜值又护得住镜头，同款放左下角啦～`,
  ];
  const structureBody = sanitizeText(structurePool[(variantNum - 1) % structurePool.length], negativeKeywords);
  return {
    axis: 'structure',
    freshHook: '',
    visualClause: '',
    structureBody,
    directive: `【单变量追变体 · 只改文案结构】锁死「${tp} × ${sp}」与画面风格不变，仅重写 KOC 讲述节奏（避开旧表达结构「${prevExpr.slice(0, 20)}」，改用真实摔机经历/踩坑对比短句）。`,
  };
}

function sanitizeText(text = '', negativeKeywords = []) {
  let out = sanitizeBannedWords(String(text || '').trim(), negativeKeywords);
  for (const neg of negativeKeywords || []) {
    if (neg && neg.length >= 2 && out.includes(neg)) {
      out = out.replaceAll(neg, '');
    }
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

function extractJsonObject(text = '') {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('模型未返回有效 JSON 对象');
  const slice = body.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch (err) {
    // 容错修复大模型偶发的末尾多余逗号
    const cleaned = slice.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(cleaned);
  }
}

function pickSkuBind(profile, userPrompt = '') {
  const specs = Array.isArray(profile?.specs) ? profile.specs : [];
  if (specs.length === 0) return '高透经典版';
  const q = String(userPrompt || '');
  if (/(磁吸|MagSafe)/i.test(q)) {
    const mag = specs.find((s) => /(磁吸|MagSafe)/i.test(s.color));
    if (mag) return mag.color;
  }
  if (/(气囊|防摔)/.test(q)) {
    const shock = specs.find((s) => /(气囊|防摔)/.test(s.color));
    if (shock) return shock.color;
  }
  if (/(磨砂|防指纹)/.test(q)) {
    const matte = specs.find((s) => /(磨砂|防指纹)/.test(s.color));
    if (matte) return matte.color;
  }
  return specs[0].color;
}

const CLEAN_STYLE_VARIANTS = ['新款', '质感款', '简约款', '升级款', '实拍款'];

// Step 1: Single Source of Truth for Product Selling Points
const EXTRA_SELLING_ATTR_NAMES = new Set(['材质', '风格', '特点', '适用场景', '保护套质地', '款式']);

export function resolveSellingPoints(profile) {
  const direct = normalizeSellingPoints(profile?.sellingPoints, []);
  if (direct.length > 0) return direct;
  const fromCore = extractSellingPointsFromAttributes(profile?.attributes);
  if (fromCore.length > 0) return fromCore;
  const extra = [];
  for (const attr of Array.isArray(profile?.attributes) ? profile.attributes : []) {
    if (!attr || !EXTRA_SELLING_ATTR_NAMES.has(String(attr.name || '').trim())) continue;
    for (const part of String(attr.value || '').split(/[/,，、|+·]+/)) {
      const clean = part.trim();
      if (clean && !/^(无|无品牌|暂无|-|—|none|通用)$/i.test(clean)) {
        extra.push(clean);
      }
    }
  }
  return normalizeSellingPoints(extra, []);
}

// Step 3: Selling-Point-Driven Target Audience Analysis (strictly grounded in sellingPoints)
const SELLING_POINT_AUDIENCE_RULES = [
  {
    re: /防摔|气囊|全包|镜头|耐摔|抗震|护角|防护|加高/,
    why: '看重跌落缓冲与镜头防护，不想承担摔机换屏成本',
    audience: '易手滑与通勤户外重防护人群',
    tags: ['手滑党', '防摔护镜头', '通勤出行', '新机保护'],
    scenes: ['真实居家卧室床边自然光随手拍', '真实商务酒店客房床头随手拍', '真实居家客厅茶几日常随手拍'],
    topics: ['防摔实测', '手滑党救星', '镜头防护', '新机保护攻略'],
  },
  {
    re: /磁吸|MagSafe|无线充/i,
    why: '高频使用磁吸充电宝、车载支架与桌面无线充配件',
    audience: '磁吸生态与高效通勤办公人群',
    tags: ['磁吸生态党', '车载导航', '桌搭日常', '日常通勤'],
    scenes: ['真实家用车副驾中控随手拍', '真实居家书桌靠窗自然光随手拍', '真实商务酒店客房床头桌随手拍'],
    topics: ['MagSafe配件', '车载磁吸', '无线充搭子', '高效通勤好物'],
  },
  {
    re: /磨砂|防指纹|亲肤|防汗|抗油|雾面/,
    why: '手心易出汗或高频刷机打游戏，反感油腻粘指纹',
    audience: '重手感防手汗高频用机人群',
    tags: ['手汗党', '磨砂手感', '桌搭日常', '日常随手拍'],
    scenes: ['真实居家书桌靠窗自然光随手拍', '真实居家客厅沙发旁随手拍', '真实街边咖啡馆实木圆桌随手拍'],
    topics: ['防指纹手感', '手汗党必备', '磨砂壳实测', '久握不腻'],
  },
  {
    re: /轻薄|裸机|超薄|透明|高透|光面|抗黄|不发黄|电镀|透亮/,
    why: '偏好展示原机配色与轻盈握持感，拒绝厚重显旧',
    audience: '注重原机颜值与轻薄裸机手感人群',
    tags: ['新机党', '裸机颜值党', '对镜拍', 'OOTD穿搭', '桌搭日常'],
    scenes: ['真实居家穿衣镜前自然光随手拍', '真实商务酒店客房窗边床头随手拍', '真实居家卧室床边自然光随手拍'],
    topics: ['原机质感', '对镜拍穿搭', '透明壳实拍', '新机党必备'],
  },
  {
    re: /支架|挂绳|斜挎|便携|折叠/,
    why: '常有追剧、视频通话或外出解放双手的使用需求',
    audience: '追剧差旅与解放双手实用人群',
    tags: ['追剧党', '差旅通勤', '解放双手', '居家日常'],
    scenes: ['真实居家卧室床边自然光随手拍', '真实商务酒店客房窗边桌随手拍', '真实居家客厅茶几日常随手拍'],
    topics: ['追剧神器', '差旅好物', '解放双手配件'],
  },
];

function extractDeviceAndCategoryTags(profile, sellingPoints = [], negativeKeywords = []) {
  const tags = [];
  const rawTitle = `${profile?.shortTitle || ''} ${profile?.title || ''} ${(profile?.specs || []).map((s) => s?.model || '').slice(0, 2).join(' ')}`;
  const modelMatch = rawTitle.match(/(iPhone\s*\d{2}\s*(?:Pro\s*Max|Pro|Plus|Air|Mini)?|华为\s*(?:Mate|Pura|Nova)\s*\d+\s*(?:Pro\+?|Ultra)?|小米\s*\d+\s*(?:Pro|Ultra)?|OPPO\s*Find\s*\w+|vivo\s*X\d+\w*)/i);
  if (modelMatch && modelMatch[1]) {
    tags.push(modelMatch[1].replace(/\s+/g, ' ').trim());
  }
  const spJoined = `${rawTitle} ${(sellingPoints || []).join(' ')}`;
  if (/透明|高透|全透/.test(spJoined) && /壳|保护套/.test(spJoined)) tags.push('透明手机壳');
  else if (/磨砂|雾面/.test(spJoined) && /壳|保护套/.test(spJoined)) tags.push('磨砂手机壳');
  else if (/防摔|气囊/.test(spJoined) && /壳|保护套/.test(spJoined)) tags.push('防摔手机壳');
  else if (/壳|保护套/.test(spJoined)) tags.push('手机壳');
  else if (profile?.category) tags.push(String(profile.category).trim().slice(0, 14));
  return tags.map((t) => sanitizeText(t, negativeKeywords)).filter(Boolean);
}

export function buildDeterministicAudienceTags(profile, sellingPoints = [], negativeKeywords = []) {
  const spList = normalizeSellingPoints(sellingPoints, []);
  const tags = [...extractDeviceAndCategoryTags(profile, spList, negativeKeywords)];
  for (const sp of spList) {
    for (const rule of SELLING_POINT_AUDIENCE_RULES) {
      if (rule.re.test(sp) && Array.isArray(rule.tags)) {
        for (const t of rule.tags) {
          const ct = sanitizeText(t, negativeKeywords);
          if (ct && !tags.includes(ct)) tags.push(ct);
        }
        break;
      }
    }
  }
  for (const sp of spList.slice(0, 3)) {
    const cleanSp = sanitizeText(sp, negativeKeywords).replace(/\s+/g, '').slice(0, 12);
    if (cleanSp && !tags.includes(cleanSp)) tags.push(cleanSp);
  }
  if (tags.length < 5) {
    for (const extra of ['新机党', '对镜拍', '穿搭', '极简美学', '原相机实拍']) {
      if (!tags.includes(extra)) tags.push(extra);
    }
  }
  return normalizeAudienceTags(tags, []).slice(0, 10);
}

function buildDeterministicAudienceProfile(profile, sellingPoints, negativeKeywords = []) {
  const spList = normalizeSellingPoints(sellingPoints, []);
  const spHash = computeSellingPointsHash(spList);
  const evidenceMap = [];
  const audiences = [];
  const scenes = [];
  const topics = [];

  for (const sp of spList) {
    let matchedRule = null;
    for (const rule of SELLING_POINT_AUDIENCE_RULES) {
      if (rule.re.test(sp)) {
        matchedRule = rule;
        break;
      }
    }
    if (matchedRule) {
      evidenceMap.push({ sellingPoint: sp, whyAudience: matchedRule.why });
      if (!audiences.includes(matchedRule.audience)) audiences.push(matchedRule.audience);
      for (const sc of matchedRule.scenes) {
        if (!scenes.includes(sc)) scenes.push(sc);
      }
      for (const tp of matchedRule.topics) {
        const cleanTp = sanitizeText(tp, negativeKeywords);
        if (cleanTp && !topics.includes(cleanTp)) topics.push(cleanTp);
      }
    } else {
      evidenceMap.push({ sellingPoint: sp, whyAudience: `直接关注「${sp}」带来的真实使用体验` });
      const cleanSp = sanitizeText(sp, negativeKeywords).replace(/\s+/g, '').slice(0, 14);
      if (cleanSp && !topics.includes(cleanSp)) topics.push(cleanSp);
    }
  }

  for (const sp of spList.slice(0, 2)) {
    const cleanSp = sanitizeText(sp, negativeKeywords).replace(/\s+/g, '').slice(0, 14);
    if (cleanSp && !topics.includes(cleanSp)) topics.push(cleanSp);
  }

  const audienceTags = buildDeterministicAudienceTags(profile, spList, negativeKeywords);
  const coreAudience = audiences.length > 0
    ? audiences.slice(0, 2).join('、')
    : (audienceTags.slice(0, 4).join(' · ') || '注重日常实用与真实体验的手机用户');

  const finalScenes = scenes.length > 0
    ? scenes.slice(0, 4)
    : ['真实居家卧室床边自然光随手拍', '真实商务酒店客房窗边床头随手拍', '真实居家书桌靠窗自然光随手拍'];

  const finalTopics = topics.length > 0
    ? topics.slice(0, 6)
    : audienceTags.slice(0, 6);

  const audienceSummary = sanitizeText(
    audienceTags.length > 0 ? audienceTags.join(' · ') : coreAudience,
    negativeKeywords,
  );

  return normalizeAudienceProfile({
    coreAudience: sanitizeText(coreAudience, negativeKeywords) || coreAudience,
    audienceSummary,
    audienceTags,
    evidenceMap,
    usageScenes: finalScenes.map((s) => sanitizeText(s, negativeKeywords)).filter(Boolean),
    interestTopics: finalTopics.map((t) => sanitizeText(t, negativeKeywords)).filter(Boolean),
    sellingPointsHash: spHash,
    engine: 'audience-rules',
  });
}

export async function deriveAudienceFromSellingPoints({
  dshCtx = null,
  profile,
  sellingPoints = null,
  negativeKeywords = [],
  forceRefresh = false,
} = {}) {
  const spList = Array.isArray(sellingPoints) && sellingPoints.length > 0
    ? normalizeSellingPoints(sellingPoints, [])
    : resolveSellingPoints(profile);
  const spHash = computeSellingPointsHash(spList);

  if (
    !forceRefresh
    && profile?.audienceProfile
    && (profile.audienceProfile.engine === 'user-edited-tags'
      || (profile.audienceProfile.coreAudience
        && profile.audienceProfile.sellingPointsHash === spHash
        && Array.isArray(profile.audienceProfile.usageScenes)
        && profile.audienceProfile.usageScenes.length > 0
        && Array.isArray(profile.audienceProfile.interestTopics)
        && profile.audienceProfile.interestTopics.length > 0))
  ) {
    return { ...profile.audienceProfile, fromCache: true };
  }

  const fallback = buildDeterministicAudienceProfile(profile, spList, negativeKeywords);

  if (dshCtx && spList.length > 0) {
    const system = [
      '你是抖音/小红书电商算法人群标签与消费画像专家。任务：严格根据商品名称、机型与真实卖点，提炼精准的「算法人群标签（audienceTags）」与差异化高质感使用场景。',
      '只输出一个合法 JSON 对象，不要额外解释。',
      'JSON 结构：{"audienceTags":["6~10个平台算法可直接匹配的精准短标签，须依次覆盖：具体机型词(如iPhone18 Pro Max)、品类词(如透明手机壳)、人群身份(如新机党/手滑党/裸机党)、高频行为与审美标签(如对镜拍/OOTD穿搭/咖啡探店/极简桌搭)"],"coreAudience":"8~22字核心目标人群简称","audienceSummary":"20~55字一句话人群定位","evidenceMap":[{"sellingPoint":"原卖点","whyAudience":"为什么该卖点对应此人群(10~35字)"}],"usageScenes":["3个空间环境完全不同、契合人群高级审美的具体生活场景(各8~24字)"],"interestTopics":["4~6个抖音搜索/讨论话题词(不带#，各2~10字)"]}',
      '硬约束：',
      '1) audienceTags 必须是精炼短词标签（每个 2~16 字，不带#，不写长句子），直接可用于抖音/小红书推流与文案布局；',
      '2) 每一项标签、使用场景和话题都必须由输入的真实商品与卖点直接支撑，严禁杜撰未标注的磁吸、材质或功能；',
      `3) 严禁出现广告法违禁词及禁止词：${(negativeKeywords || []).join('、') || '无'}。`,
    ].join('\n');
    const user = [
      `商品类目：${profile?.category || '数码配件'}`,
      `商品简名：${profile?.shortTitle || profile?.title || ''}`,
      `唯一核心输入——产品卖点：${spList.join('、')}`,
    ].join('\n');

    const res = await callFastDshModel(dshCtx, { system, user, maxTokens: 780, timeoutMs: 25000 });
    if (res && res.text) {
      try {
        const parsed = extractJsonObject(res.text);
        const hasMagSp = spList.some((s) => /(磁吸|MagSafe)/i.test(s));
        const rawAll = JSON.stringify(parsed || {});
        const magDrift = !hasMagSp && /(磁吸|MagSafe)/i.test(rawAll);
        const candTags = Array.isArray(parsed?.audienceTags)
          ? normalizeAudienceTags(parsed.audienceTags.map((t) => sanitizeText(t, negativeKeywords)).filter((t) => t && checkBannedWords(t).ok), [])
          : [];
        const candCore = sanitizeText(parsed?.coreAudience || '', negativeKeywords) || candTags.slice(0, 4).join(' · ');
        const candScenes = Array.isArray(parsed?.usageScenes)
          ? parsed.usageScenes.map((s) => sanitizeText(s, negativeKeywords)).filter((s) => s.length >= 4 && checkBannedWords(s).ok)
          : [];
        const candTopics = Array.isArray(parsed?.interestTopics)
          ? parsed.interestTopics.map((t) => sanitizeText(String(t || '').replace(/^#+/, ''), negativeKeywords).replace(/\s+/g, '')).filter((t) => t.length >= 2 && checkBannedWords(t).ok)
          : [];
        if (!magDrift && (candTags.length >= 3 || candCore.length >= 4) && checkBannedWords(candCore).ok && candScenes.length >= 2) {
          const mergedTags = candTags.length >= 3 ? candTags : fallback.audienceTags;
          const derived = normalizeAudienceProfile({
            coreAudience: candCore || mergedTags.slice(0, 4).join(' · '),
            audienceSummary: sanitizeText(parsed?.audienceSummary || mergedTags.join(' · '), negativeKeywords) || mergedTags.join(' · '),
            audienceTags: mergedTags,
            evidenceMap: Array.isArray(parsed?.evidenceMap) && parsed.evidenceMap.length > 0 ? parsed.evidenceMap : fallback.evidenceMap,
            usageScenes: candScenes,
            interestTopics: candTopics.length >= 2 ? candTopics : mergedTags.slice(0, 6),
            sellingPointsHash: spHash,
            engine: `dsh-audience-llm (${res.model})`,
          });
          if (derived) return { ...derived, fromCache: false };
        }
      } catch { /* fallback to deterministic rules */ }
    }
  }

  return { ...fallback, fromCache: false };
}

// Step 5: Audience Consistency Guard (ensures generated content stays anchored to Step 3 audience & Step 1 selling points)
function extractAnchorTokens(textList = []) {
  const tokens = new Set();
  for (const raw of textList) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const chunks = clean.split(/[\s,，、。·|/()（）\-「」：:与和及的为]+/).filter(Boolean);
    for (const chunk of chunks) {
      if (chunk.length >= 2 && chunk.length <= 8) tokens.add(chunk.toLowerCase());
      // Add 2-char informative substrings for Chinese compound phrases (e.g. "防摔实测" -> "防摔", "实测")
      if (/^[\u4e00-\u9fa5]{4,}$/.test(chunk)) {
        tokens.add(chunk.slice(0, 2));
        tokens.add(chunk.slice(-2));
      }
    }
  }
  // Remove overly generic stop words
  for (const stop of ['人群', '用户', '场景', '日常', '实用', '手机', '好物', '分享', '体验', '搭配', '保护']) {
    tokens.delete(stop);
  }
  return [...tokens];
}

export function checkAudienceConsistency({
  audienceProfile,
  sellingPoints = [],
  title = '',
  body = '',
  coverCopy = '',
  hashtags = [],
  isMagSafe = false,
}) {
  const combined = `${title} ${body} ${coverCopy} ${(Array.isArray(hashtags) ? hashtags.join(' ') : '')}`.toLowerCase();
  if (!isMagSafe && /(磁吸|magsafe)/i.test(combined)) {
    return { ok: false, hitAnchors: [], reason: '内容提及磁吸/MagSafe，偏离无磁吸商品卖点与目标人群' };
  }
  const spList = normalizeSellingPoints(sellingPoints, []);
  const anchorPool = extractAnchorTokens([
    ...spList,
    audienceProfile?.coreAudience || '',
    ...(audienceProfile?.usageScenes || []),
    ...(audienceProfile?.interestTopics || []),
  ]);
  if (anchorPool.length === 0) {
    return { ok: true, hitAnchors: [], reason: '' };
  }
  const hitAnchors = anchorPool.filter((tok) => combined.includes(tok));
  if (hitAnchors.length === 0) {
    return {
      ok: false,
      hitAnchors: [],
      reason: `生成内容未命中核心卖点或目标人群「${audienceProfile?.coreAudience || ''}」的任一场景/话题锚点，判定为人群偏移`,
    };
  }
  return { ok: true, hitAnchors: hitAnchors.slice(0, 8), reason: '' };
}

export function buildTemplateDraft({ profile, viralRef, negativeKeywords = [], userPrompt = '', skuBind = '' }) {
  const resolvedSku = skuBind || pickSkuBind(profile, userPrompt);
  const isMagSafe = /(磁吸|MagSafe)/i.test(resolvedSku);
  const shortBase = sanitizeText(profile?.shortTitle || '适用iPhone18ProMax透明壳', negativeKeywords);
  const sceneHint = extractSceneHint(userPrompt, negativeKeywords);
  const derivedPoints = resolveSellingPoints(profile);

  // Step 2: Product title hook strictly grounded in product sellingPoints (never fabricate unverified materials like 拜耳TPU)
  const spTokens = derivedPoints
    .filter((p) => isMagSafe || !/(磁吸|MagSafe)/i.test(p))
    .slice(0, 3);
  if (isMagSafe && !spTokens.some((p) => /(磁吸|MagSafe)/i.test(p))) {
    spTokens.unshift('MagSafe磁吸');
  }
  const sellingHook = spTokens.length > 0
    ? spTokens.join(' ')
    : (isMagSafe ? 'MagSafe磁吸 实拍保护壳' : '轻薄贴合 实拍保护壳');

  const variantPool = CLEAN_STYLE_VARIANTS.filter((w) => !(negativeKeywords || []).includes(w));
  const variantTag = variantPool[Math.floor(Date.now() / 1000) % Math.max(1, variantPool.length)] || '新款';
  const cleanSuffix = sceneHint ? truncateDouyinTitle(sceneHint, 10) : variantTag;

  const rawTitle = sanitizeText(`${shortBase} ${sellingHook} ${cleanSuffix}`, negativeKeywords);
  const title = truncateDouyinTitle(rawTitle, 58);

  const viralLayoutHint = viralRef?.deconstructedPrompt
    ? '仅借鉴爆款参考的文字排版位置与字体配色风格（绝不更换原图背景）'
    : '极简高级无衬线中文排版与克制留白';
  const handLock = '若原图有人手握持，必须连同产品与原图拿产品的手部及握持姿态一起完整保留不变（严禁去掉手或强行抠图造成拼接假感）；若原图无手纯摆拍，则保持无手实拍不凭空加手。';
  const noInsetRule = '严禁生成任何画中画小贴图、局部细节放大插框、材质圆标徽章、底部功能图标栏或多图拼贴，严禁杜撰商品未标注的磁吸或材质参数。';
  const lockRule = isMagSafe
    ? `垫图完整保留原图手机壳主体轮廓、镜头框开孔、MagSafe 磁吸环结构，以及原图真实实拍背景与光线不变（严禁更换背景场景，仅在添加文案构图需要留白时顺着原图背景边缘自然无缝向外扩图延伸）；${handLock}${noInsetRule}`
    : `垫图完整保留原图手机壳主体轮廓、镜头框开孔、无磁吸背板像素（严禁凭空画出磁吸环），以及原图真实实拍背景与光线不变（严禁更换背景场景，仅在添加文案构图需要留白时顺着原图背景边缘自然无缝向外扩图延伸）；${handLock}${noInsetRule}`;

  const imagePrompt = sanitizeText(
    `${viralLayoutHint}。围绕核心卖点「${sellingHook}」呈现清晰直观的卖点短句。${sceneHint ? `氛围参考：${sceneHint}。` : ''}${lockRule}仅在留白区放置 1~2 行简洁清晰的中文主标与卖点短句，整体真实自然无水印。`,
    negativeKeywords,
  );

  const tags = derivedPoints.join(', ');
  return {
    title,
    imagePrompt,
    tags,
    sellingPoints: derivedPoints,
    skuBind: resolvedSku,
    engine: 'local-template',
  };
}

async function callFastDshModel(dshCtx, {
  system,
  user,
  contentParts = null,
  maxTokens = 1024,
  timeoutMs = 30000,
  light = true,
  provider = '',
  model = '',
  thinkingLevel = 'auto',
  _retried = false,
}) {
  if (!dshCtx || (typeof dshCtx.get !== 'function' && !dshCtx.llm)) {
    return { text: '', reason: '无宿主 dshCtx（需通过 DeepSeek Harness 运行）' };
  }
  const llm = (typeof dshCtx.get === 'function' ? dshCtx.get('llm') : null) || dshCtx.llm;
  if (!llm || typeof llm.prepareCall !== 'function') {
    return { text: '', reason: '宿主未注入 llm 服务' };
  }
  let selection = null;
  if (provider && model) {
    selection = { provider: String(provider), model: String(model) };
  } else {
    try {
      const adm = (typeof dshCtx.get === 'function' ? dshCtx.get('agentDefaultModel') : null) || dshCtx.agentDefaultModel;
      selection = adm?.currentSelection?.();
    } catch { /* ignore */ }
    if (model && selection?.provider) {
      selection = { provider: selection.provider, model: String(model) };
    }
  }
  if (!selection?.provider || !selection?.model) {
    return { text: '', reason: '未检测到 DeepSeek Harness 当前 Agent 默认模型配置' };
  }

  const controller = new AbortController();
  let hardTimer = null;
  let idleTimer = null;
  const clearTimers = () => {
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };

  let detectedReasoning = false;
  let detectedOnlyReasoning = false;
  let detectedModelMaxTokens = 0;
  let text = '';
  let reasoningChars = 0;
  try {
    const pickEffort = (rInfo, requested) => {
      if (!rInfo) return undefined;
      const rawEfforts = Array.isArray(rInfo.efforts) && rInfo.efforts.length > 0
        ? rInfo.efforts.map((e) => String(e?.id || e || '')).filter(Boolean)
        : (Array.isArray(rInfo.supportedEfforts) && rInfo.supportedEfforts.length > 0
          ? rInfo.supportedEfforts.map((e) => String(e || '')).filter(Boolean)
          : []);
      const req = String(requested || 'auto').toLowerCase();
      if (req !== 'auto') {
        if (rawEfforts.length > 0) {
          const aliasMap = {
            none: /^(none|off|disabled|minimal|low)$/i,
            low: /^(low|minimal|none)$/i,
            medium: /^(medium|mid|default|balanced|normal)$/i,
            high: /^(high|max|xhigh|deep)$/i,
          };
          const re = aliasMap[req];
          const matched = re ? rawEfforts.find((e) => re.test(e)) : rawEfforts.find((e) => e.toLowerCase() === req);
          if (matched) return matched;
          if (req === 'high') return rawEfforts[rawEfforts.length - 1];
          return rawEfforts[0];
        }
        if (req === 'none' && rInfo.canDisableThinking === false) return 'low';
        return req;
      }
      if (!light) return undefined;
      if (rawEfforts.length > 0) {
        const low = rawEfforts.find((e) => /^(none|minimal|low)$/i.test(e));
        return low || rawEfforts[0];
      }
      return undefined;
    };

    const call = await llm.prepareCall(
      { provider: selection.provider, model: selection.model, maxTokens },
      controller.signal,
      (controls, mInfo) => {
        const rInfo = mInfo?.reasoning;
        detectedReasoning = Boolean(rInfo && (rInfo.supports || rInfo.onlyReasoning));
        detectedOnlyReasoning = Boolean(rInfo && (rInfo.onlyReasoning || (rInfo.supports && rInfo.canDisableThinking === false)));
        detectedModelMaxTokens = Number(mInfo?.maxTokens) || 0;
        const effort = pickEffort(rInfo, thinkingLevel);
        return { ...controls, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
      },
    );

    // 推理型默认模型（如 hy4flash-free / DeepSeek Reasoner）的 maxTokens 包含思考过程，必须留足配额防止思考耗尽正文
    const modelCap = detectedModelMaxTokens > 0 ? detectedModelMaxTokens : 64000;
    const minReasoningBudget = detectedOnlyReasoning
      ? (_retried ? 32768 : 24576)
      : (detectedReasoning ? (_retried ? 16384 : 12288) : maxTokens);
    const effectiveMaxTokens = Math.min(modelCap, Math.max(Number(call?.config?.maxTokens) || maxTokens, minReasoningBudget));

    // 双重超时保护：流式有数据返回时不中途误杀，无响应超过 idleMs 或总时长超硬上限才中止
    const effectiveHardMs = detectedOnlyReasoning
      ? Math.max(timeoutMs, 150000)
      : (detectedReasoning ? Math.max(timeoutMs, 110000) : timeoutMs);
    const effectiveIdleMs = Math.max(45000, Math.min(effectiveHardMs, 65000));
    hardTimer = setTimeout(
      () => controller.abort(new Error(`模型响应超时(${Math.round(effectiveHardMs / 1000)}s)`)),
      effectiveHardMs,
    );
    const bumpIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => controller.abort(new Error(`模型流式中断无响应(${Math.round(effectiveIdleMs / 1000)}s)`)),
        effectiveIdleMs,
      );
    };
    bumpIdle();

    const msgContent = Array.isArray(contentParts) && contentParts.length > 0
      ? contentParts
      : [{ type: 'text', text: user }];
    for await (const chunk of call.stream({
      ...call.config,
      maxTokens: effectiveMaxTokens,
      system,
      messages: [{ role: 'user', content: msgContent, source: { kind: 'dsh-ecom-autopilot' } }],
      sessionId: DRAFT_SESSION_ID,
      signal: controller.signal,
    })) {
      bumpIdle();
      if (chunk.type === 'text-delta' || chunk.type === 'text') {
        text += (chunk.text ?? chunk.delta ?? '');
      } else if (chunk.type === 'reasoning-delta' || chunk.type === 'thinking-delta' || chunk.type === 'reasoning') {
        reasoningChars += String(chunk.text ?? chunk.delta ?? '').length;
      } else if (chunk.type === 'finish' && ['error', 'aborted'].includes(chunk.reason?.kind)) {
        throw new Error(chunk.reason?.failure?.message || '模型调用失败');
      }
    }
  } catch (err) {
    clearTimers();
    const errMsg = String(err && err.message ? err.message : err);
    return { text: '', model: selection.model, reason: errMsg };
  }
  clearTimers();

  if (!text.trim()) {
    // 推理模型（如 hy4flash-free / DeepSeek Reasoner）可能因 maxTokens 被思考过程耗尽而正文为空，自动大幅提额重试一次
    if (!_retried) {
      const retryCap = detectedModelMaxTokens > 0 ? detectedModelMaxTokens : 64000;
      const retryTokens = Math.min(retryCap, Math.max(detectedReasoning ? 32768 : 8192, Math.round(maxTokens * 2)));
      return callFastDshModel(dshCtx, {
        system: `${system}\n\n【重要】请极简思考（不超过200字），不要反复推导，立即输出合法 JSON 正文！`,
        user,
        contentParts,
        maxTokens: retryTokens,
        timeoutMs: Math.max(120000, timeoutMs),
        light: true,
        provider,
        model,
        thinkingLevel,
        _retried: true,
      });
    }
    return {
      text: '',
      model: selection.model,
      reason: reasoningChars > 0 ? `模型思考过程耗尽输出配额（思考 ${reasoningChars} 字，正文为空）` : '模型返回空内容',
    };
  }
  return { text, model: selection.model, reason: '' };
}

const DEFAULT_SLOT_SPECS = [
  {
    imageType: '首图',
    compositionHint: '纯实拍大图构图，仅在顶部或单侧留白区放置极简主标与 1 句核心氛围短句，不遮挡主体',
    defaultCopy: (pts) => (pts.length > 0 ? `${pts.slice(0, 2).join(' · ')}｜质感实拍` : '轻薄裸机感 质感实拍'),
  },
  {
    imageType: '装机图',
    compositionHint: '保留真实装机实拍画面，在留白处点缀 1 行精炼贴合手感短句',
    defaultCopy: (pts) => {
      const hit = pts.find((p) => /手感|裸机|薄|贴合|防指纹|磨砂|防摔/.test(p)) || pts[0];
      return hit ? `${hit} · 轻薄裸机感` : '真机贴合 轻薄裸机感';
    },
  },
  {
    imageType: '细节图',
    compositionHint: '保留实拍细节画面，在空白处点缀 1 行精炼防护/细节短句，不画放大插框',
    defaultCopy: (pts) => {
      const hit = pts.find((p) => /镜头|防摔|防护|全包|开孔/.test(p)) || pts[1] || pts[0];
      return hit ? `${hit} · 细节清晰可见` : '精密孔位 细节清晰可见';
    },
  },
  {
    imageType: '特写图',
    compositionHint: '保留实拍特写质感，在空白处点缀 1 行简洁工艺/手感氛围短句，不画材质圆标',
    defaultCopy: (pts) => {
      const hit = pts.find((p) => /工艺|光面|磨砂|材质|抗黄|手感/i.test(p)) || pts[2] || pts[0];
      return hit ? `${hit} · 细腻好手感` : '细腻工艺 质感可见';
    },
  },
  {
    imageType: '场景卖点图',
    compositionHint: '保留原图真实实拍氛围，在留白处配 1~2 行克制高级的卖点短句',
    defaultCopy: (pts) => (pts.length > 0 ? `${pts.slice(0, 2).join(' · ')}｜日常百搭` : '简约耐看 日常百搭'),
  },
];

const FEMALE_MANICURED_HAND_DESC = '修长白皙、做有精致清透裸色/法式美甲的年轻女生的手（自然真实肤质纹理与甲面光泽、五指比例自然无畸形、与手机壳边缘自然贴合）';

function buildHandPreservationClause(hasHand, imageEditMode = 'copy_only') {
  const mode = normalizeImageEditMode(imageEditMode, 'copy_only');
  if (isBgChangeMode(mode)) {
    if (hasHand === true) {
      return `保留原图拿产品的握持姿态与手指位置不变，但将握持的人手自然替换为${FEMALE_MANICURED_HAND_DESC}`;
    }
    if (hasHand === false) {
      return '保持原图无手纯摆拍形态、不凭空加手';
    }
    return `原图若有人手握持，则保持相同握持姿态与手指位置不变，并将该手自然替换为${FEMALE_MANICURED_HAND_DESC}；原图无手则保持无手纯摆拍、绝不凭空加手`;
  }
  if (hasHand === true) {
    return '连同原图拿产品的手部、手指及握持姿态一起完整保留不变';
  }
  if (hasHand === false) {
    return '保持原图无手纯摆拍形态、不凭空加手';
  }
  return '原图若有人手握持则连同手部姿态一起完整保留不变，无手则保持无手实拍';
}

const NO_FAKE_INSET_CLAUSE = '严禁生成任何画中画小贴图、产品局部细节放大插框、多图拼贴、圆形材质徽章或底部功能图标栏';

// 8套去 AI 味、真实居家/酒店/日常随手拍生活空间预设（杜绝 3D 样板间渲染感与多场景撞图）
const HIGH_TASTE_SCENE_PRESETS = [
  {
    key: 'home_bedroom',
    re: /卧室|床头|晨间|早晨|睡前|充电|床边|居家|宅家|亚麻|追剧|防摔|手滑|磕碰|裸奔/,
    desc: '真实居家卧室床边日常随手拍环境（略带自然睡痕褶皱的浅灰白纯棉床单和被角、浅橡木实木床头柜表面有真实细微木纹反光、拉了一半的米白棉麻窗帘透进普通白天室内散射光、普通乳胶漆白墙与墙角电源开关轮廓，有真实生活气息）',
  },
  {
    key: 'hotel_room',
    re: /酒店|出差|差旅|旅行|民宿|客房|住店|度假|旅途|出游/,
    desc: '真实中高端商务酒店客房随手拍环境（刚整理好略微压皱的酒店纯白棉质床单与枕头一角、深木饰面床头板与微亮暖白床头小灯、半开酒店双层白纱帘透出室外真实自然天光、简洁木纹床头台面，像住客用手机顺手拍下的真实客房照片）',
  },
  {
    key: 'home_living',
    re: /客厅|茶几|沙发|居家客厅|体验|细节|特写|工艺|镜头/,
    desc: '真实居家客厅沙发与茶几旁随手拍环境（普通人家浅米色棉麻布艺沙发与微微坐塌的靠垫一角、原木色实木茶几桌面带自然木纹与柔和室内顶光反光、远景虚化处隐约可见地毯边缘与阳台玻璃门透进的白天自然光）',
  },
  {
    key: 'apple_desk_warm',
    re: /ipad|平板|苹果生态|全家桶|暖光|极简|晒单|素颜|冰川蓝|酒红|透黑/i,
    desc: '真实居家暖光桌面随手拍环境（温暖米棕微肌理墙面背景前斜放银色 iPad 平板背面一角露出金属质感、柔和暖室内顶光在背板投下自然轻柔反光，极简干净高级、像苹果用户随手晒新机配壳的小红书原图质感）',
  },
  {
    key: 'home_desk',
    re: /书桌|办公|工位|桌搭|书房|学习|键盘|工作室|桌面|选壳|避坑/,
    desc: '真实居家书桌靠窗日常随手拍环境（普通原木或深棕实木纹桌面、桌角边缘自然露出一角合上的纸质笔记本或素色陶瓷马克杯、窗边普通百叶或布帘透进真实白天室外光、哑光白色乳胶漆墙面带轻微自然暗部阴影）',
  },
  {
    key: 'mirror_home',
    re: /对镜|穿搭|OOTD|衣帽间|试衣|玄关|镜子|镜前|出片|颜值|原色|晒配色|配色|自拍/i,
    desc: '真实居家或酒店穿衣镜前日常随手拍环境（普通窄边实木或黑框落地镜一角、暖白乳胶漆墙面与实木地板纹理、旁边衣帽架一角虚化、右侧窗户漫射真实白天自然光，构图带轻微手持随手拍的自然微斜感）',
  },
  {
    key: 'specialty_cafe',
    re: /咖啡|探店|下午茶|甜品|餐桌|餐厅|法式|打卡|聚会|社交|约会/,
    desc: '真实街边咖啡馆靠窗皮沙发或圆桌随手拍环境（浅米咖色柔软皮质沙发与自然坐痕、虚化浅灰地砖与桌椅细脚、窗外自然暖柔日光洒下，像女生坐在咖啡馆沙发上低头手持手机随手一拍的真实小红书原图质感）',
  },
  {
    key: 'modern_car_interior',
    re: /车内|副驾|驾驶座|车载|开车|导航|通勤|地铁|出行|上班/,
    desc: '真实轻奢浅色内饰车内副驾第一人称随手实拍环境（浅米白菱格缝线真皮座椅与中央扶手台、一侧露出深色钢琴烤漆中控屏边缘与微弱柔和车内氛围灯、白天自然车窗散射光，干净显白极衬新机配色，像坐副驾随手拍下的小红书高赞晒单实拍）',
  },
  {
    key: 'architectural_outdoor',
    re: /户外|街拍|逛街|随身|美术馆|画廊|街头|城市|公园|草坪|海边|沙滩/,
    desc: '真实城市街边或公园休息区随手拍环境（略带自然颗粒肌理的浅灰石阶或户外实木长椅台面、普通午后自然阳光与行道树真实不规则树影，像路人散步时掏出手机随手记录的真实生活照）',
  },
];

export function isLegacyCheapScenePrompt(prompt = '') {
  const s = String(prompt || '');
  return !s || /普通居家原木书桌|合上的银灰色笔记本电脑|普通哑光米白墙面|普通办公室工位桌|普通浅灰地砖|极简奶油微水泥|天然米白洞石|侘寂极简风|天然莱姆石|画廊般克制高级|精致生活格调|生活美学格调/.test(s);
}

function pickHighTasteScenePreset(sceneText = '', { slotIndex = -1, excludeKeys = [] } = {}) {
  const raw = String(sceneText || '').trim();
  const excluded = new Set(Array.isArray(excludeKeys) ? excludeKeys : []);
  if (raw) {
    for (const preset of HIGH_TASTE_SCENE_PRESETS) {
      if (preset.re.test(raw) && !excluded.has(preset.key)) {
        return preset;
      }
    }
  }
  const available = HIGH_TASTE_SCENE_PRESETS.filter((p) => !excluded.has(p.key));
  const pool = available.length > 0 ? available : HIGH_TASTE_SCENE_PRESETS;
  if (slotIndex >= 0) {
    return pool[slotIndex % pool.length];
  }
  // 无 slotIndex 时按场景文本稳定哈希分配，避免所有未命中场景都落到第 0 个预设
  let hash = 0;
  for (let i = 0; i < raw.length; i += 1) {
    hash = ((hash * 31) + raw.charCodeAt(i)) >>> 0;
  }
  return pool[hash % pool.length];
}

export function resolveDistinctSceneVisual({ scene = '', visualSetting = '', slotIndex = -1, excludeKeys = [] } = {}) {
  const cleanVis = String(visualSetting || '').trim();
  const preset = pickHighTasteScenePreset(`${scene} ${cleanVis}`, { slotIndex, excludeKeys });
  const useCustom = cleanVis.length >= 16 && !isLegacyCheapScenePrompt(cleanVis);
  return {
    presetKey: preset.key,
    visualSetting: useCustom ? cleanVis : preset.desc,
  };
}

// 将场景/用户输入转译为「高级、真实、零廉价出租屋感、零撞图」的第一人称日常实拍空间
function toVisualBackgroundDesc(sceneText = '', opts = {}) {
  const raw = String(sceneText || '').trim();
  const visualSetting = String(opts?.visualSetting || '').trim();
  if (visualSetting && visualSetting.length >= 10 && !isLegacyCheapScenePrompt(visualSetting)) {
    return visualSetting;
  }
  if (raw && /第一人称(?:随手)?实拍(?:环境|空间)（.+）$/.test(raw) && !isLegacyCheapScenePrompt(raw)) {
    return raw;
  }
  const preset = pickHighTasteScenePreset(raw, {
    slotIndex: Number.isInteger(opts?.slotIndex) ? opts.slotIndex : -1,
    excludeKeys: opts?.excludeKeys || [],
  });
  if (raw && raw.length <= 36 && /(咖啡厅|咖啡馆|书桌|办公桌|卧室|床头|沙发|阳台|露台|窗台|胡桃木|大理石|草坪|海边|沙滩|街边|美术馆|画廊|餐厅|餐桌|衣帽间|玄关)/.test(raw) && !preset.desc.includes(raw)) {
    return `${raw} · ${preset.desc}`;
  }
  return preset.desc;
}

// 整套图统一锁定唯一实拍场景背景：用户输入显式场景 > 整套图已持久化的背景场景 > 卖点/文案关联场景
function resolveUnifiedBackgroundScene({ preferredBackgroundScene = '', userSceneHint = '', fallbackScene = '', negativeKeywords = [] } = {}) {
  const userChoice = sanitizeText(userSceneHint || '', negativeKeywords);
  if (userChoice) return toVisualBackgroundDesc(userChoice);
  const locked = sanitizeText(preferredBackgroundScene || '', negativeKeywords);
  if (locked) return toVisualBackgroundDesc(locked);
  return toVisualBackgroundDesc(sanitizeText(fallbackScene || '', negativeKeywords));
}

// 小红书原生日常 UGC 排版系统（彻底去电商硬广横幅味）：
// - 封面/首图：醒图/小红书博主风圆润俏皮手写体 + 奶油暖黄配深黑描边(或深炭黑配厚白描边)，顺画面空隙自然微斜错落，可极克制点缀1~2笔极简白色小光点
// - 细节/特写内页：轻盈半透暖白圆角手帐便签条 / 轻量白描边手写角注，字号小巧克制，留出 80%+ 呼吸感给实拍商品，可配极细手绘弯箭头指真实细节
// - 场景/利益内页：柔和日常手写圆体 / 半透乳白随手便签条，自然不对称轻放画面留白角落，严禁居中死板商业广告海报大标
function buildTypographyClause({ headline = '', subline = '', overlayCopy = '', lines = null, carrier = 'card', imageType = '' }) {
  const typeStr = String(imageType || '');
  const isCover = /首图|封面|钩子|hook/i.test(typeStr) || carrier === 'video';
  const isDetail = /细节|特写|特征|证据|装机|实测/.test(typeStr);
  const safeArea = carrier === 'video'
    ? '顶部安全留白区（避开底部 20% 字幕与商品卡遮挡区）'
    : (isCover ? '画面顶部或左上角自然留白空隙处' : '画面边缘或角落的自然留白空隙处');

  // 全套严格锁死单一小红书真实博主视觉基因（零「或」随机抽盲盒 + 合理字号占比 + 细节手绘短箭头焦点引导 + 逐字防错字硬锁）
  const strictCnAccuracy = '严格逐字照抄引号内每一个简体汉字（笔画完整清晰、零漏字、零添字、零错别字、严禁自行改写、严禁繁体字/乱码/多余英文装饰词）';
  const xhsCoverStyle = '全套统一小红书醒图博主风格排版（零商业海报感、绝不随机变色换字体）：避开商品主体落在顶部自然留白区，主标字号醒目大气（单字约占画幅宽度 9%~11%，手机小屏一眼看清，严禁把字缩小），严格固定为圆润俏皮小红书手写粗圆体、纯净奶白色主字配细腻深炭黑外描边（自然微斜 2°~3° 轻盈灵动，可克制点缀 1~2 笔极简白色手绘小光点），不加笨重色块大底框';
  const xhsDetailStyle = '全套内页严格统一同一款小红书手帐标注风格（与同组其他内页字体、颜色、字号完全一致，绝不每张换花字变色）：直接落在原图主体旁的自然留白处（严禁为此再次拉远镜头过度扩图缩小商品），文字统一收口在极简半透明纯白圆角小便签条内、严格固定为深炭黑清秀圆润手写体（字号清晰醒目易读、单字约占画幅宽度 6.5%~8%，便签条宽占画幅约 42%~58%，严禁把字缩小到看不清），并顺着商品真实结构细节（如镜头加高框/防摔边角/材质表面）画 1 条清晰流畅的极细白色手绘短弯箭头精准指向该真实部位以引导视觉焦点，严禁放大插框';
  const xhsInnerStyle = '全套内页严格统一同一款小红书手帐标注风格（与同组其他内页字体、颜色、字号完全一致，绝不每张换花字变色）：直接落在原图主体旁的自然留白处（严禁为此再次拉远镜头过度扩图缩小商品），文字统一收口在极简半透明纯白圆角小便签条内、严格固定为深炭黑清秀圆润手写体（字号清晰醒目易读、单字约占画幅宽度 6.5%~8%，便签条宽占画幅约 42%~58%，严禁把字缩小到看不清）';
  const chosenStyle = isCover ? xhsCoverStyle : (isDetail ? xhsDetailStyle : xhsInnerStyle);

  // 若显式传入精确分行数组（如 FABE 5图或封面分行），严格按行号渲染（[] 表示无字补充图），同时自动去重避免重复行
  if (Array.isArray(lines)) {
    const rawLines = lines.map((l) => String(l || '').trim()).filter(Boolean);
    const cleanLines = [];
    for (const ln of rawLines) {
      if (cleanLines.some((prev) => prev === ln || prev.includes(ln))) continue;
      cleanLines.push(ln);
      if (cleanLines.length >= 3) break;
    }
    if (cleanLines.length === 0) {
      return '画面不添加任何文字、标题、贴纸或角标，保持纯净真实手机直出实拍感';
    }
    if (cleanLines.length === 1) {
      return `在${safeArea}${chosenStyle}：仅放置 1 行短句「${cleanLines[0]}」，${strictCnAccuracy}，严禁额外增字或促销贴纸、绝不遮挡商品主体与手部`;
    }
    if (cleanLines.length === 2) {
      return `在${safeArea}${chosenStyle}：第 1 行主标「${cleanLines[0]}」（纯净奶白圆润手写粗圆体配细腻深炭黑外描边）；正下方左对齐紧跟第 2 行副标「${cleanLines[1]}」（字号约为主标的 58%，极简半透明纯白圆角小便签条配深炭黑清秀圆润手写体），总计严格 2 行，${strictCnAccuracy}，严禁额外增字或促销角标、绝不遮挡商品主体与手部`;
    }
    return `在${safeArea}${chosenStyle}：第 1 行核心主标「${cleanLines[0]}」（深炭黑圆润手写粗体）；第 2 行要点「${cleanLines[1]}」（深炭黑清秀圆润细体）；第 3 行补充「${cleanLines[2]}」（深灰清秀细体），三行全部收口在同一枚半透明纯白圆角小便签条内，全套每张内页字体字号配色严格一致，${strictCnAccuracy}，绝不遮挡商品主体与手部`;
  }

  let mainLine = String(headline || '').trim();
  let subLine = String(subline || '').trim();
  if (!mainLine && overlayCopy) {
    const parts = String(overlayCopy).split(/\s*[·｜|]\s*/).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2 && parts[0].length <= 16 && parts[1].length <= 18) {
      mainLine = parts[0];
      if (!subLine) subLine = parts[1];
    } else {
      mainLine = String(overlayCopy).trim();
    }
  }
  // 去重硬锁：严禁主标与副标出现重复文案（例如 mainLine="A · B" 且 subLine="B"）
  if (mainLine && subLine) {
    const parts = mainLine.split(/\s*[·｜|]\s*/).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2 && parts[parts.length - 1] === subLine) {
      mainLine = parts.slice(0, -1).join(' · ').trim();
    }
    if (mainLine === subLine || mainLine.includes(subLine)) {
      subLine = '';
    } else if (subLine.includes(mainLine)) {
      const rest = subLine.replace(mainLine, '').replace(/^[\s·｜|，,。!！:：]+/, '').trim();
      subLine = rest;
    }
  }
  if (!mainLine) {
    return '画面不添加任何文字、标题、贴纸或角标，保持纯净真实手机直出实拍感';
  }
  if (subLine) {
    return `在${safeArea}${chosenStyle}：第一行主标「${mainLine}」（纯净奶白圆润手写粗圆体配细腻深炭黑外描边）；正下方左对齐紧跟第二行精致小字副标「${subLine}」（字号约为主标的 58%，极简半透明纯白圆角小便签条配深炭黑清秀圆润手写体），${strictCnAccuracy}，零广告横幅味、绝不遮挡商品主体与手部`;
  }
  if (carrier === 'note' || carrier === 'video') {
    return `在${safeArea}${chosenStyle}：放置统一小红书风格文字「${mainLine}」，全套字体颜色字号严格一致，${strictCnAccuracy}，绝不遮挡商品主体与手部`;
  }
  return `在${safeArea}${chosenStyle}：放置 1 行统一风格短句「${mainLine}」（半透明纯白圆角小便签条配深炭黑清秀圆润手写体），${strictCnAccuracy}，绝不遮挡商品主体与手部`;
}

function isBgChangeMode(mode) {
  const m = normalizeImageEditMode(mode, 'copy_only');
  return m === 'copy_and_bg' || m === 'bg_only';
}

function isCopyAddMode(mode) {
  const m = normalizeImageEditMode(mode, 'copy_only');
  return m === 'copy_only' || m === 'copy_and_bg';
}

const REAL_PHONE_OPTICS_CLAUSE = '用普通人日常手持手机原相机 26mm 主摄随手实拍（iPhone 原相机直出、未套滤镜、未精修、非商业广告摄影），保持手机主摄真实中等景深与轻微自然传感器颗粒感（允许真实的室内暗部阴影、棉布自然褶皱、木纹轻微使用痕迹与普通自动白平衡，严禁单反大光圈夸张奶油虚化与棚拍补光）；新背景的拍摄俯仰视角、镜头透视、光线方向与色温必须严格契合原图商品与手部的真实视角和受光光影关系，严禁 AI 3D 渲染效果图感、样板间塑料平滑感与抠图白边';

// 严格按即梦权重从高到低编排（仅描述单张画面本身，严禁出现「整套/组图/图位」等非画面元词）：
// 1) 锁定原图主体与手部 → 2) 扩画布与主体落位 → 3) 彻底替换具体第一人称真实日常环境（匹配原图视角与光影） / 保留原背景
function buildBackgroundClause(imageEditMode = 'copy_only', sceneText = '', ratioLabel = '') {
  const mode = normalizeImageEditMode(imageEditMode, 'copy_only');
  const safeRatio = ratioLabel || '1:1';
  const ratioExt = ratioLabel ? `自然无缝向外扩图延伸为 ${ratioLabel} 构图` : '自然无缝向外扩图延伸';
  if (mode === 'bg_only') {
    const visualBg = toVisualBackgroundDesc(sceneText);
    const placement = safeRatio.includes('9:16')
      ? '先按 9:16 竖屏比例自然调整画布构图，将锁定的原图主体置于画面黄金视觉中心（占比约 66%，避开底部 18% 遮挡区），四周留出自然呼吸空间'
      : (safeRatio.includes('3:4')
        ? '先按 3:4 竖版比例自然调整画布构图，将锁定的原图主体置于画面黄金视觉中心（占比约 66%），四周留出自然呼吸空间'
        : '先按 1:1 电商主图比例自然调整画布构图，将锁定的原图主体置于画面黄金视觉中心（占比约 68%），四周留出自然呼吸空间');
    return `${placement}；再彻底去除原图旧背景，完整保留商品主体（若原图有人手握持则同步自然替换为做有精致美甲的年轻女生的手，无手则保持无手），对背景图层执行去背景并局部重绘为真实手机实拍背景「${visualBg}」；${REAL_PHONE_OPTICS_CLAUSE}`;
  }
  if (mode === 'copy_and_bg') {
    const visualBg = toVisualBackgroundDesc(sceneText);
    const placement = safeRatio.includes('9:16')
      ? '先按 9:16 竖屏封面比例向外扩展画布，将锁定的原图主体置于画面中下部安全区（避开底部 20% 字幕遮挡区），顶部预留约 26% 干净留白区'
      : (safeRatio.includes('3:4')
        ? '先按 3:4 竖版比例向外扩展画布，将锁定的原图主体置于画面中下部黄金位置（占比约 58%），顶部预留约 30% 干净留白区'
        : '先按 1:1 电商主图比例向外扩展画布，将锁定的原图主体置于画面中下部（占比约 60%），顶部预留约 28% 干净留白区');
    return `${placement}；再彻底去除原图旧背景，完整保留商品主体（若原图有人手握持则同步自然替换为做有精致美甲的年轻女生的手，无手则保持无手），对背景图层执行去背景并局部重绘为真实手机实拍背景「${visualBg}」；${REAL_PHONE_OPTICS_CLAUSE}`;
  }
  const copyPlacement = safeRatio.includes('9:16')
    ? '严格保持原图商品主体饱满大气（主体高度占画幅 52%~64%，严禁拉远镜头把商品缩小沉底），仅在原图上下边缘克制微扩补齐构图，顶部保留约 20%~24% 干净留白给标题'
    : '严格保持原图商品主体饱满突出（主体高度占画幅 56%~68%，严禁过度扩图拉远镜头导致商品变小或上方空出大片无意义背景），若原图已有足够留白则维持原景别构图，仅在适配画幅或避让标题时做克制微扩，顶部留白控制在约 22%~26%';
  return `完整保留原图真实实拍背景、桌面环境与自然光影不变（严禁更换为新背景或新桌面）；仅在适配 ${safeRatio} 画幅或避让文字需要时，顺着原图背景边缘的纹理、色彩与景深做克制的${ratioExt}，${copyPlacement}`;
}

function buildSlotPrompt({
  styleTheme,
  imageType,
  overlayCopy,
  headline = '',
  subline = '',
  lines = null,
  compositionHint,
  hasHand,
  isMagSafe,
  imageEditMode = 'copy_only',
  sceneText = '',
  backgroundClause = '',
  negativeKeywords,
}) {
  const mode = normalizeImageEditMode(imageEditMode, 'copy_only');
  const editTag = isBgChangeMode(mode) ? '图层分离精准编辑' : '保留背景精准编辑';
  const magRule = isMagSafe
    ? '完整保留原图手机壳主体轮廓、材质色泽、镜头框开孔与 MagSafe 磁吸环结构完全不变'
    : '完整保留原图手机壳主体轮廓、材质色泽、镜头框开孔与无磁吸背板像素完全不变（不重绘商品、不新增磁吸环）';
  const handRule = buildHandPreservationClause(hasHand, mode);
  // 复用外层预计算的 backgroundClause，同套主图背景段一字不差，且不含任何「整套/组图/图位」元词
  const bgRule = backgroundClause || buildBackgroundClause(mode, sceneText, '1:1');
  const typoRule = isCopyAddMode(mode)
    ? buildTypographyClause({ headline, subline, overlayCopy, lines, carrier: 'card', imageType })
    : buildTypographyClause({ headline: '', subline: '', overlayCopy: '', lines: [], carrier: 'card', imageType });
  const cleanStyle = sanitizeText(String(styleTheme || '').replace(/^(?:整套主图统一排版风格|整组统一视觉风格)[:：]?/, ''), negativeKeywords);
  const finishClause = mode === 'bg_only'
    ? `整体呈 1:1 第一人称手机原相机直出日常分享照质感${cleanStyle ? `，${cleanStyle}` : '，真实自然不塑料'}`
    : `整体呈 1:1 第一人称手机原相机直出实拍质感${cleanStyle ? `，${cleanStyle}` : '，字面清爽克制、画面真实自然'}`;

  // 严格权重排序：1.主体与手部锁死 → 2.扩画布与主体落位 + 第一人称真实手机实拍背景 → 3.现代无衬线排版(或零文字) → 4.日常分享照质感与禁令
  return sanitizeText(
    `对参考图进行${editTag}：${magRule}，${handRule}（商品主体完整保留不变、绝不重绘变形）。${bgRule}。${typoRule}。${finishClause}。${NO_FAKE_INSET_CLAUSE}，像普通人日常随手拍分享照、真实自然、高清无水印。`,
    negativeKeywords,
  );
}

// 极简双参考图换背景提示词：{{IMG1}} = 当前槽位商品原图（锁死主体与手部），{{IMG2}} = 产品使用场景图或首图已生成图（直接复用同一真实实拍背景与自然光影）
// 不再堆砌大段场景文字，像素级保证整组图片背景与光线高度一致
export function buildBackgroundRefPrompt({
  carrier = 'card',
  aspectRatio = '',
  isMagSafe = false,
  hasHand = null,
  imageEditMode = 'copy_and_bg',
  headline = '',
  subline = '',
  overlayCopy = '',
  lines = null,
  imageType = '',
  isPureSceneRef = false,
  negativeKeywords = [],
} = {}) {
  const mode = normalizeImageEditMode(imageEditMode, 'copy_and_bg');
  const ratio = aspectRatio || (carrier === 'note' ? '3:4 竖版' : (carrier === 'video' ? '9:16 竖屏' : '1:1'));
  const magShort = isMagSafe
    ? '保留 MagSafe 磁吸环、镜头框开孔与材质色泽完全不变'
    : '保持无磁吸背板、镜头框开孔与材质色泽完全不变，不新增磁吸环';
  const handRule = buildHandPreservationClause(hasHand, mode);
  const hasAnyText = isCopyAddMode(mode) && (Array.isArray(lines) ? lines.some((l) => String(l || '').trim()) : Boolean(headline || overlayCopy));
  const placement = !hasAnyText
    ? `按 ${ratio} 构图将主体置于画面视觉中心（占比约 66%）`
    : (ratio.includes('3:4')
      ? `按 3:4 竖版构图将主体置于中下部（占比约 58%），顶部留出约 30% 干净留白区`
      : (ratio.includes('9:16')
        ? `按 9:16 竖屏构图将主体置于中下部安全区，顶部留出约 26% 干净留白区`
        : `按 1:1 构图将主体置于中下部（占比约 60%），顶部留出约 28% 干净留白区`));
  const typoRule = isCopyAddMode(mode)
    ? buildTypographyClause({ headline, subline, overlayCopy, lines, carrier, imageType })
    : '画面不添加任何文字、标题、贴纸或角标';
  const bgFidelityLock = `拍摄焦点严格锁定在前景商品主体与手指纹理上（主体锐利清晰），参考背景位于主体后方 0.8~2 米处，必须按手机主摄近距 f/1.8 浅景深光学规律呈现明显且柔和的自然光学散焦虚化（背景中的桌面木纹、座椅轮廓与墙面纹理整体柔和失焦退后，绝不清晰抢焦、绝不生硬平贴清晰全景原图）；同时严格以商品原图的近景景别、俯仰拍摄角度、主光方向与真实色温为主导，动态拉近裁切参考背景并对齐光影色温与自然阴影过渡（原图为近景/特写时背景相应拉近放大并明显虚化，俯拍时背景视角同步匹配）；严禁在背景中凭空新增、删减或替换任何原背景不存在的静态物件，严禁背景中出现杂乱商业广告海报、二维码贴纸或无关文字牌，如需适配 ${ratio} 画幅仅顺着原有虚化纹理自然延伸边缘`;
  const bgSwapClause = isPureSceneRef
    ? `彻底去掉原图旧背景，将商品主体（及替换后的美甲女生握持手部，无手则保持无手）自然置入{{IMG2}}所示的真实实拍使用场景背景中：${bgFidelityLock}`
    : `彻底去掉原图旧背景，替换为{{IMG2}}中的同一真实实拍场景背景（仅取环境背景，严禁复制背景参考图里的商品主体与文字）：${bgFidelityLock}`;
  const rawPrompt = `以{{IMG1}}为主画布与光影视角基准：将{{IMG1}}中的商品主体完整保留不变（${magShort}；${handRule}），拍摄景别、相机俯仰角度、主光方向与色温严格以原图为准，${placement}；${bgSwapClause}。${typoRule}。第一人称手机主摄近距实拍真实浅景深质感，前景主体清晰锐利、背景明显自然虚化退后、前后景光影融合自然，严禁生硬抠图贴图感与画中画插框，高清无水印。`;
  return sanitizeText(rawPrompt, negativeKeywords);
}

// 纯文生图：生成「真实居家/真实酒店/真实日常、零 AI 样板间感、iPhone 原相机随手拍」空场景背景图（严禁出现手机/商品/人手/文字）
export function buildSceneImagePrompt({
  productName = '',
  scene = '',
  visualSetting = '',
  coreAudience = '',
  audienceTags = [],
  slotIndex = -1,
  excludeKeys = [],
  negativeKeywords = [],
} = {}) {
  const tags = normalizeAudienceTags(audienceTags, []);
  const cleanScene = sanitizeText(String(scene || '').trim(), negativeKeywords).slice(0, 60);
  const preset = pickHighTasteScenePreset(cleanScene, { slotIndex, excludeKeys });
  const hasCustomVisual = String(visualSetting || '').trim().length >= 10 && !isLegacyCheapScenePrompt(visualSetting);
  const visualEnv = hasCustomVisual
    ? sanitizeText(String(visualSetting).trim(), negativeKeywords)
    : preset.desc;
  const toneHint = tags.length > 0
    ? `画面贴合「${tags.slice(0, 5).join('、')}」真实日常使用习惯，自然有生活烟火气。`
    : '画面贴合普通人真实居家或住店日常，自然有生活烟火气。';
  const sceneAnchor = cleanScene ? `按「${cleanScene}」日常居家或酒店真实生活情境取景，` : '';
  const raw = [
    `第一人称视角手机原相机 26mm 主摄随手拍下的真实生活空镜照片（iPhone 原相机直出、无滤镜、未修图、非商业建筑摄影）：${sceneAnchor}${visualEnv}。`,
    toneHint,
    '采用真人站姿或坐姿随手微斜俯拍/平拍的自然视角，构图略带生活随性感而不过度端正对称，中下部自然留出平整真实的桌面、床面或台面落点方便后续自然置入商品。',
    '光线必须为真实室内日常自然漫射光（保留真实略暗墙角阴影、普通自动白平衡、轻微手机传感器噪点与真实材质细微不完美——如纯棉织物自然褶皱、木纹细微反光与生活肌理），绝不打棚拍补光灯或 HDR 精修。',
    '严禁出现 AI 3D 渲染效果图感、样板间过度平滑塑料感、电影调色滤镜或单反夸张奶油虚化。',
    '硬性要求：画面中严禁出现手机、手机壳、数码产品、人手、人物、任何文字、贴纸、水印或商业 Logo，仅拍摄真实有烟火气的生活环境本身。',
  ].join('');
  return sanitizeText(raw, negativeKeywords);
}

export async function planProductSceneImages({
  dshCtx = null,
  profile,
  copyPacks = [],
  userPrompt = '',
  count = 3,
  singleScene = '',
  sceneId = '',
  negativeKeywords = [],
} = {}) {
  const sellingPoints = resolveSellingPoints(profile);
  const matchedPack = Array.isArray(copyPacks)
    ? copyPacks.find((cp) => cp && cp.baseProfileId === profile?.id && Array.isArray(cp.scenes) && cp.scenes.length > 0)
    : null;
  let audienceProfile = profile?.audienceProfile && (profile.audienceProfile.coreAudience || (profile.audienceProfile.audienceTags && profile.audienceProfile.audienceTags.length))
    ? profile.audienceProfile
    : null;
  if (!audienceProfile) {
    audienceProfile = await deriveAudienceFromSellingPoints({
      dshCtx,
      profile,
      sellingPoints,
      negativeKeywords,
    });
  }

  const cleanSingle = sanitizeText(singleScene || '', negativeKeywords).slice(0, 60);
  const rawUserPrompt = String(userPrompt || '').trim();
  const isInternalCmdPrompt = /^(?:generate_image|generate_scenes|publish_product|fetch_metrics|delist_product|[a-z0-9_-]+)$/i.test(rawUserPrompt);
  const cleanUser = isInternalCmdPrompt
    ? ''
    : sanitizeText(extractSceneHint(rawUserPrompt, negativeKeywords) || rawUserPrompt, negativeKeywords).slice(0, 60);
  const targetCount = cleanSingle ? 1 : Math.max(1, Math.min(6, Math.round(Number(count) || 3)));

  const existingScenes = Array.isArray(profile?.sceneImages) ? profile.sceneImages : [];
  const candidateScenes = [];
  const pushScene = (s, visualSetting = '') => {
    const clean = sanitizeText(String(s || ''), negativeKeywords).slice(0, 60);
    if (clean && !candidateScenes.some((x) => x.scene === clean)) {
      candidateScenes.push({ scene: clean, visualSetting: String(visualSetting || '').trim() });
    }
  };
  if (cleanSingle) {
    const matchedExisting = existingScenes.find((sc) => sc && (sc.id === sceneId || sc.scene === cleanSingle));
    pushScene(cleanSingle, matchedExisting?.visualSetting || '');
  } else {
    if (cleanUser && !/生成.*场景图|按人群.*场景/.test(cleanUser)) {
      pushScene(cleanUser);
    }
    for (const sc of existingScenes) {
      if (sc && sc.scene) pushScene(sc.scene, sc.visualSetting || '');
    }
    if (matchedPack && Array.isArray(matchedPack.scenes)) {
      for (const sc of matchedPack.scenes) pushScene(sc.scene);
    }
    if (audienceProfile && Array.isArray(audienceProfile.usageScenes)) {
      for (const sc of audienceProfile.usageScenes) pushScene(sc);
    }
    if (candidateScenes.length < targetCount) {
      pushScene('真实居家卧室床边自然光随手拍');
      pushScene('真实商务酒店客房窗边床头随手拍');
      pushScene('真实居家书桌靠窗自然光随手拍');
      pushScene('真实居家客厅沙发茶几旁随手拍');
    }
  }

  const pickedScenes = candidateScenes.slice(0, targetCount);
  const usedPresetKeys = [];
  const audienceTags = normalizeAudienceTags(audienceProfile?.audienceTags, []);
  const items = pickedScenes.map((entry, idx) => {
    const matchedPreset = pickHighTasteScenePreset(entry.scene, { slotIndex: idx, excludeKeys: usedPresetKeys });
    usedPresetKeys.push(matchedPreset.key);
    const visualSetting = entry.visualSetting && !isLegacyCheapScenePrompt(entry.visualSetting)
      ? entry.visualSetting
      : matchedPreset.desc;
    return {
      index: idx,
      id: (idx === 0 && sceneId) ? String(sceneId).trim() : '',
      scene: entry.scene,
      visualSetting,
      aspectRatio: '3:4',
      prompt: buildSceneImagePrompt({
        productName: profile?.shortTitle || profile?.title || '',
        scene: entry.scene,
        visualSetting,
        coreAudience: audienceProfile?.coreAudience || '',
        audienceTags,
        slotIndex: idx,
        negativeKeywords,
      }),
    };
  });

  return {
    audienceProfile,
    items,
  };
}

function guessMimeFromPath(filePath = '') {
  const lower = String(filePath).toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

export async function planMainImageSet({
  dshCtx = null,
  profile,
  viralRef = null,
  negativeKeywords = [],
  complianceRedlines = [],
  userPrompt = '',
  skuBind = '',
  imageEntries = [],
  preferredStyleTheme = '',
  preferredBackgroundScene = '',
  imageEditMode = 'copy_only',
  selectedCopyPack = null,
  selectedScene = null,
  selectedVariant = null,
  variantAxis = '',
  parentWinner = null,
}) {
  const started = Date.now();
  negativeKeywords = mergeRedlineKeywords(negativeKeywords, complianceRedlines);
  const safeEditMode = normalizeImageEditMode(imageEditMode, 'copy_only');
  const varGuide = buildSingleVariableVariantGuide({
    variantAxis,
    parentWinner,
    sellingPoint: selectedScene?.sellingPoint || resolveSellingPoints(profile)[0] || '',
    sceneName: selectedScene?.scene || preferredBackgroundScene || '',
    negativeKeywords,
  });
  const effectiveUserPrompt = [userPrompt, varGuide.directive].filter(Boolean).join('；');
  const baseDraft = buildTemplateDraft({ profile, viralRef, negativeKeywords, userPrompt: effectiveUserPrompt, skuBind });
  const targetSku = baseDraft.skuBind;
  const isMagSafe = /(磁吸|MagSafe)/i.test(targetSku);
  const sellingPoints = selectedCopyPack?.selling_points?.length
    ? selectedCopyPack.selling_points
    : resolveSellingPoints(profile);
  const entries = Array.isArray(imageEntries) && imageEntries.length > 0
    ? imageEntries
    : [{ index: 0, filename: (profile?.mainImages && profile.mainImages[0]) || '001.jpg', filePath: '' }];

  const userSceneHint = extractSceneHint(userPrompt, negativeKeywords);
  const fallbackScene = selectedScene?.scene || selectedCopyPack?.scenes?.[0]?.scene || '';
  const unifiedBackgroundScene = isBgChangeMode(safeEditMode)
    ? resolveUnifiedBackgroundScene({
      preferredBackgroundScene: preferredBackgroundScene || selectedScene?.scene || profile?.backgroundScene || '',
      userSceneHint,
      fallbackScene,
      negativeKeywords,
    })
    : '';
  // 整套主图只计算 1 次背景段提示词并原样复用到每张图（单张提示词内不写「整套/组图」元词）
  const unifiedBackgroundClause = buildBackgroundClause(safeEditMode, unifiedBackgroundScene, '1:1');

  const lockedTheme = sanitizeText(preferredStyleTheme || '', negativeKeywords);
  const defaultStyleTheme = lockedTheme || sanitizeText(
    safeEditMode === 'bg_only'
      ? '中性日常自然光、真实手机直出轻微颗粒感与生活化随手拍氛围'
      : (safeEditMode === 'copy_and_bg'
        ? '中性日常自然光、真实手机直出颗粒感与小红书轻盈手写便签字效（零电商硬广味）'
        : '小红书博主日常手写花字、轻盈半透便签注记与自然错落生活感（零商业广告横幅味）'),
    negativeKeywords,
  );

  // 优先采用「场景与文案」一体单元的 FABE 5 图剧本（首图≤2行，4张副图各≤3行，第6张起无字实拍补充）
  const fabeCard = selectedVariant?.productCard || null;
  const fabeSlides = Array.isArray(fabeCard?.fabeSlides) && fabeCard.fabeSlides.length > 0
    ? normalizeFabeSlides(fabeCard.fabeSlides)
    : null;
  if (fabeSlides) {
    const fabeTitle = fabeCard.title
      ? truncateDouyinTitle(sanitizeText(fabeCard.title, negativeKeywords), 58)
      : baseDraft.title;
    const fabeItems = entries.map((entry, idx) => {
      const slotNum = Number.isInteger(entry.index) ? entry.index : idx;
      const slot = DEFAULT_SLOT_SPECS[Math.min(Math.max(0, slotNum), DEFAULT_SLOT_SPECS.length - 1)];
      const slide = slotNum < 5 ? fabeSlides[slotNum] : null;
      const maxL = slotNum === 0 ? 2 : 3;
      const cleanLines = (isCopyAddMode(safeEditMode) && slide)
        ? normalizeCopyLines(
          (slide.lines || []).map((l) => sanitizeText(l, negativeKeywords)),
          maxL,
          slotNum === 0 ? 14 : 16,
        )
        : [];
      const overlayCopy = cleanLines.join(' · ');
      const slotType = slide ? slide.label : '实拍补充图';
      return {
        index: slotNum,
        sourceFilename: entry.filename,
        filePath: entry.filePath,
        imageType: slotType,
        fabeRole: slide ? slide.role : 'supplement',
        fabeLines: cleanLines,
        hasHand: null,
        overlayCopy,
        imagePrompt: buildSlotPrompt({
          styleTheme: defaultStyleTheme,
          imageType: slotType,
          overlayCopy,
          lines: cleanLines,
          compositionHint: slot.compositionHint,
          hasHand: null,
          isMagSafe,
          imageEditMode: safeEditMode,
          sceneText: unifiedBackgroundScene,
          backgroundClause: unifiedBackgroundClause,
          negativeKeywords,
        }),
      };
    });
    return {
      title: fabeTitle,
      styleTheme: defaultStyleTheme,
      backgroundScene: unifiedBackgroundScene,
      backgroundClause: unifiedBackgroundClause,
      tags: sellingPoints.join(', ') || baseDraft.tags,
      skuBind: targetSku,
      imageEditMode: safeEditMode,
      sceneId: selectedScene?.id || '',
      variantId: selectedVariant?.id || '',
      items: fabeItems,
      imagePrompt: fabeItems[0]?.imagePrompt || baseDraft.imagePrompt,
      engine: `scene-fabe (${selectedScene?.id || 'scene'}/${selectedVariant?.name || 'A'})`,
      fallbackReason: '',
      elapsedMs: Date.now() - started,
    };
  }

  const lockedCardTitle = selectedCopyPack?.product_card?.title
    ? truncateDouyinTitle(sanitizeText(selectedCopyPack.product_card.title, negativeKeywords), 58)
    : '';
  const lockedHeadline = sanitizeText(selectedCopyPack?.product_card?.main_image_copy?.headline || '', negativeKeywords);
  const lockedSubline = sanitizeText(selectedCopyPack?.product_card?.main_image_copy?.subline || '', negativeKeywords);
  const lockedSlot0Copy = [lockedHeadline, lockedSubline].filter(Boolean).join(' · ');

  // Distribute real selling points across slots cleanly so each main image reinforces a concrete selling point
  const fallbackItems = entries.map((entry, idx) => {
    const slotNum = Number.isInteger(entry.index) ? entry.index : idx;
    const slot = DEFAULT_SLOT_SPECS[Math.min(Math.max(0, slotNum), DEFAULT_SLOT_SPECS.length - 1)];
    const assignedPoint = sellingPoints.length > 0 ? sellingPoints[slotNum % sellingPoints.length] : '';
    const rawOverlay = isCopyAddMode(safeEditMode)
      ? (slotNum === 0 && lockedSlot0Copy
        ? lockedSlot0Copy
        : (assignedPoint && slotNum > 0
          ? `${assignedPoint} · ${slot.imageType === '细节图' ? '细节清晰可见' : slot.imageType === '特写图' ? '真实质感可见' : '实拍体验'}`
          : slot.defaultCopy(sellingPoints)))
      : '';
    const overlayCopy = sanitizeText(rawOverlay, negativeKeywords);
    return {
      index: slotNum,
      sourceFilename: entry.filename,
      filePath: entry.filePath,
      imageType: slot.imageType,
      hasHand: null,
      overlayCopy,
      imagePrompt: buildSlotPrompt({
        styleTheme: defaultStyleTheme,
        imageType: slot.imageType,
        overlayCopy,
        headline: isCopyAddMode(safeEditMode) && slotNum === 0 ? lockedHeadline : '',
        subline: isCopyAddMode(safeEditMode) && slotNum === 0 ? lockedSubline : '',
        compositionHint: slot.compositionHint,
        hasHand: null,
        isMagSafe,
        imageEditMode: safeEditMode,
        sceneText: unifiedBackgroundScene,
        backgroundClause: unifiedBackgroundClause,
        negativeKeywords,
      }),
    };
  });

  // When a pre-generated CopyPack is explicitly selected, lock title & main-image copy directly (0 copy drift!)
  if (selectedCopyPack && lockedCardTitle) {
    if (varGuide.axis === 'hook' && varGuide.freshHook && fallbackItems[0]) {
      fallbackItems[0].overlayCopy = varGuide.freshHook;
      fallbackItems[0].imagePrompt = `${fallbackItems[0].imagePrompt}；${varGuide.directive}`;
    } else if (varGuide.axis === 'visual' && varGuide.visualClause) {
      for (const it of fallbackItems) {
        it.imagePrompt = `${it.imagePrompt}；${varGuide.visualClause}`;
      }
    }
    return {
      title: varGuide.axis === 'hook' && varGuide.freshHook
        ? truncateDouyinTitle(`${varGuide.freshHook} ${lockedCardTitle}`, 58)
        : lockedCardTitle,
      styleTheme: varGuide.visualClause ? `${defaultStyleTheme} · ${varGuide.visualClause}` : defaultStyleTheme,
      backgroundScene: unifiedBackgroundScene,
      backgroundClause: unifiedBackgroundClause,
      tags: sellingPoints.join(', ') || baseDraft.tags,
      skuBind: targetSku,
      imageEditMode: safeEditMode,
      copyPackId: selectedCopyPack.id || '',
      items: fallbackItems,
      imagePrompt: fallbackItems[0]?.imagePrompt || baseDraft.imagePrompt,
      engine: `copy-pack (${selectedCopyPack.id || 'selected'}${varGuide.axis ? `:${varGuide.axis}` : ''})`,
      fallbackReason: '',
      elapsedMs: Date.now() - started,
    };
  }
  if (varGuide.axis === 'hook' && varGuide.freshHook && fallbackItems[0]) {
    fallbackItems[0].overlayCopy = varGuide.freshHook;
    fallbackItems[0].imagePrompt = `${fallbackItems[0].imagePrompt}；${varGuide.directive}`;
  } else if (varGuide.axis === 'visual' && varGuide.visualClause) {
    for (const it of fallbackItems) {
      it.imagePrompt = `${it.imagePrompt}；${varGuide.visualClause}`;
    }
  }

  let title = baseDraft.title;
  let styleTheme = defaultStyleTheme;
  let items = fallbackItems;
  let engine = 'slot-rules';
  let fallbackReason = '';

  const system = [
    '你是资深抖店商品卡标题与主图文案策划专家。必须以「产品核心卖点」为唯一出发点，生成高点击商品卡标题和逐张主图文案/垫图提示词。只输出一个合法 JSON 对象，不要输出任何额外解释。',
    'JSON 结构：{"title":"围绕核心卖点的抖店商品标题(24~58字符单位,绝不超60)","styleTheme":"整套主图统一的文字排版位置、字体气质、配色风格(20~45字，严禁要求更换背景场景)","items":[{"index":0,"imageType":"首图|装机图|细节图|特写图|场景卖点图","hasHand":true/false,"overlayCopy":"围绕对应核心卖点的简洁中文短句(4~14字，禁止违禁词与虚假材质)","imagePrompt":"80~150字即梦原图保真扩图加字提示词"}]}',
    '最高红线：',
    '1) 「商品卡标题」与所有主图「overlayCopy」都必须直接围绕输入的产品核心卖点展开（标题须自然覆盖至少 1~2 个核心卖点词），严禁脱离卖点另起炉灶或杜撰未标注材质（如德国拜耳、虚假磁吸等）；',
    '2) items 数组长度必须与输入主图数量完全一致，index 从 0 递增，不同主图位应错开承接不同核心卖点；',
    '3) 严禁更换原图背景！每张图的 imagePrompt 必须要求完整保留原图产品、原图拿产品的手部/姿态、以及原图真实实拍背景不变，仅在构图放字需要留白时顺着原图背景边缘自然无缝向外扩图延伸；',
    '4) 严禁生成任何画中画小贴图、产品细节放大插框、圆形材质徽章或底部功能图标栏；画面只放极简 1~2 行中文主标/短句；',
    `5) 当前绑定规格为「${targetSku}」，${isMagSafe ? '标题须含磁吸/MagSafe且保留磁吸环' : '标题严禁出现磁吸/MagSafe，垫图严禁画出磁吸环'}；`,
    `6) 严禁使用广告法违禁词（第一、绝对、最便宜、顶级、永久不发黄、100%、摔不坏等）及禁止词：${(negativeKeywords || []).join('、') || '无'}。`,
  ].join('\n');

  const cardAudTags = normalizeAudienceTags(profile?.audienceProfile?.audienceTags, []);
  const textSummary = [
    `唯一核心输入——产品卖点：${sellingPoints.join('、') || '（暂无属性卖点，仅围绕商品真实外观与实拍细节表达，严禁杜撰参数）'}`,
    cardAudTags.length > 0 ? `平台算法人群标签（请自然布局到商品卡标题与主图文案中）：${cardAudTags.join('、')}` : '',
    `商品名称：${profile?.title || profile?.shortTitle || ''}`,
    `绑定规格：${targetSku}`,
    viralRef ? `排版参考（仅借鉴排版布局与字效，严禁套用背景或替换核心卖点）：${viralRef.deconstructedPrompt}` : '',
    `补充要求：${userPrompt || '围绕产品核心卖点统一排版风格生成商品卡标题与全部主图'}`,
    `本次共需规划 ${entries.length} 张主图（依次为图 0 ~ 图 ${entries.length - 1}）。`,
  ].filter(Boolean).join('\n');

  // 只改背景模式（无文字叠加）：直接返回确定性背景提示词，跳过耗时大模型调用
  if (safeEditMode === 'bg_only') {
    return {
      title,
      skuBind: targetSku,
      tags: baseDraft.tags,
      styleTheme,
      backgroundScene: unifiedBackgroundClause,
      imageEditMode: safeEditMode,
      items: fallbackItems,
      engine: 'bg-only-fast',
      fallbackReason: '',
      elapsedMs: Date.now() - started,
    };
  }

  // 直接走轻量文本模型做标题与逐图卖点文案策划（避免多模态 attachmentId 不兼容导致的 6~25s 无效等待）
  let res = null;
  const textRes = await callFastDshModel(dshCtx, {
    system,
    user: textSummary,
    maxTokens: Math.min(2600, 600 + entries.length * 280),
    timeoutMs: 45000,
  });
  if (textRes && textRes.text) {
    res = textRes;
    engine = `dsh-text-plan (${textRes.model})`;
  } else if (textRes && textRes.reason) {
    fallbackReason = textRes.reason;
  }

  if (res && res.text) {
    const parsed = extractJsonObject(res.text);
    if (parsed && typeof parsed === 'object') {
      const candTitle = truncateDouyinTitle(sanitizeText(parsed.title, negativeKeywords), 58);
      const bannedOk = checkBannedWords(candTitle).ok;
      const magConflict = (!isMagSafe && /(磁吸|MagSafe)/i.test(candTitle)) || (isMagSafe && /(非磁吸|无磁吸)/.test(candTitle));
      const spTokens = extractAnchorTokens(sellingPoints);
      const hitsSellingPoint = spTokens.length === 0 || spTokens.some((tok) => candTitle.toLowerCase().includes(tok));
      if (candTitle.length >= 10 && bannedOk && !magConflict && hitsSellingPoint) {
        title = candTitle;
      }
      const candTheme = sanitizeText(parsed.styleTheme, negativeKeywords);
      if (!lockedTheme && !isBgChangeMode(safeEditMode) && candTheme.length >= 8) styleTheme = candTheme;

      if (Array.isArray(parsed.items) && parsed.items.length > 0) {
        items = entries.map((entry, idx) => {
          const fb = fallbackItems[idx];
          const slotNum = fb.index;
          const rawItem = parsed.items.find((x) => Number(x?.index) === slotNum) || parsed.items[idx] || {};
          const imageType = String(rawItem.imageType || fb.imageType).trim().slice(0, 12) || fb.imageType;
          const hasHand = typeof rawItem.hasHand === 'boolean' ? rawItem.hasHand : null;
          const overlayCopy = isCopyAddMode(safeEditMode)
            ? sanitizeText(rawItem.overlayCopy || fb.overlayCopy, negativeKeywords).slice(0, 24)
            : '';
          // 统一经由高权重前置分层结构构建提示词，且复用整套锁定的 unifiedBackgroundClause
          const finalPrompt = buildSlotPrompt({
            styleTheme,
            imageType,
            overlayCopy,
            headline: isCopyAddMode(safeEditMode) && slotNum === 0 ? lockedHeadline : '',
            subline: isCopyAddMode(safeEditMode) && slotNum === 0 ? lockedSubline : '',
            compositionHint: DEFAULT_SLOT_SPECS[Math.min(Math.max(0, slotNum), DEFAULT_SLOT_SPECS.length - 1)].compositionHint,
            hasHand,
            isMagSafe,
            imageEditMode: safeEditMode,
            sceneText: unifiedBackgroundScene,
            backgroundClause: unifiedBackgroundClause,
            negativeKeywords,
          });
          return {
            index: slotNum,
            sourceFilename: entry.filename,
            filePath: entry.filePath,
            imageType,
            hasHand,
            overlayCopy,
            imagePrompt: sanitizeText(finalPrompt, negativeKeywords),
          };
        });
      }
    }
  }

  return {
    title,
    styleTheme,
    backgroundScene: unifiedBackgroundScene,
    backgroundClause: unifiedBackgroundClause,
    tags: baseDraft.tags,
    skuBind: targetSku,
    items,
    imagePrompt: items[0]?.imagePrompt || baseDraft.imagePrompt,
    engine,
    fallbackReason,
    elapsedMs: Date.now() - started,
  };
}

export async function draftProductCard({
  dshCtx = null,
  profile,
  viralRef = null,
  negativeKeywords = [],
  userPrompt = '',
  skuBind = '',
}) {
  const started = Date.now();
  const fallback = buildTemplateDraft({ profile, viralRef, negativeKeywords, userPrompt, skuBind });
  const targetSku = fallback.skuBind;
  const sellingPoints = fallback.sellingPoints || resolveSellingPoints(profile);
  const isMagSafe = /(磁吸|MagSafe)/i.test(targetSku);
  let fallbackReason = '';

  try {
    const system = [
      '你是抖店商品卡标题与主图文案生成器。必须以产品核心卖点为唯一核心输入生成商品卡标题与垫图提示词。只输出一个合法 JSON 对象，不要输出任何额外解释。',
      'JSON 字段：{"title":"围绕核心卖点的抖店商品标题（严禁超过30汉字/60字符单位，中文算2单位、英文数字算1单位）","imagePrompt":"80~160字即梦垫图生图提示词（主图文案须围绕核心卖点）","tags":"3个逗号分隔卖点标签"}。',
      '硬约束：',
      '1) 标题和主图文案必须直接围绕输入的产品核心卖点展开，面向真实买家，严禁出现内部指令或随机乱码后缀；长度严格控制在 24~58 字符单位（绝不超过60）；',
      '2) 严禁出现广告法违禁词（第一、绝对、最便宜、顶级、永久不发黄、100%、摔不坏等）；',
      `3) 避开禁止词：${(negativeKeywords || []).join('、') || '无'}；`,
      `4) 当前绑定规格为「${targetSku}」，${isMagSafe ? '标题必须含磁吸/MagSafe且保留磁吸环' : '标题严禁出现磁吸/MagSafe，垫图严禁画出磁吸环'}；`,
      '5) imagePrompt 必须要求完整保留原图产品主体、镜头开孔、原图手部与原图真实实拍背景不变（严禁更换背景场景，仅构图加字需要留白时顺原背景自然无缝扩图），且严禁生成任何画中画小贴图、材质徽章或底部图标栏。',
    ].join('\n');

    const user = [
      `唯一核心输入——产品卖点：${sellingPoints.join('、') || '（暂无额外卖点，围绕真实外观表达）'}`,
      `商品短标题：${profile?.shortTitle || profile?.title || ''}`,
      `绑定规格：${targetSku}`,
      viralRef ? `排版参考：${viralRef.deconstructedPrompt}` : '',
      `用户需求：${userPrompt || '围绕产品卖点生成高点击率商品卡标题与主图'}`,
    ].filter(Boolean).join('\n');

    const res = await callFastDshModel(dshCtx, { system, user, timeoutMs: 14000 });
    if (res && res.text) {
      const parsed = extractJsonObject(res.text);
      const cleanTitle = truncateDouyinTitle(sanitizeText(parsed.title, negativeKeywords), 58);
      const cleanPrompt = sanitizeText(parsed.imagePrompt, negativeKeywords);
      const cleanTags = sanitizeText(parsed.tags || fallback.tags, negativeKeywords);
      const bannedOk = checkBannedWords(cleanTitle).ok;
      const magConflict = (!isMagSafe && /(磁吸|MagSafe)/i.test(cleanTitle)) || (isMagSafe && /(非磁吸|无磁吸)/.test(cleanTitle));

      if (cleanTitle.length >= 10 && cleanPrompt.length >= 20 && bannedOk && !magConflict) {
        return {
          title: cleanTitle,
          imagePrompt: cleanPrompt,
          tags: fallback.tags,
          skuBind: targetSku,
          engine: `dsh-fast-llm (${res.model})`,
          elapsedMs: Date.now() - started,
        };
      }
      fallbackReason = !bannedOk ? '模型输出含违禁词' : magConflict ? '模型输出磁吸规格冲突' : '模型输出字段长度不达标';
    } else if (res && res.reason) {
      fallbackReason = res.reason;
    }
  } catch (err) {
    fallbackReason = String(err && err.message ? err.message : err);
  }

  return {
    ...fallback,
    fallbackReason,
    elapsedMs: Date.now() - started,
  };
}

// ── Graphic-Note (带货图文) Planner ──────────────────────────────────────────
// Chain: Selling Points (Step 1) -> Audience Profile (Step 3) -> Usage Scenes & Interest Topics (Step 4)
// -> Title / OverlayCopy / Body / Hashtags with Audience Consistency Lock (Step 5).
// Note: `paradigm` only governs narrative/visual expression format, NEVER overrides target audience!
const NOTE_PARADIGM_PROFILES = {
  痛点讨论: {
    expressionStyle: '真实提问与避坑复盘口吻：切入该目标人群最头疼的使用痛点，结合核心卖点给出选购结论与坦诚适用边界，结尾自然引发评论区讨论。',
    slots: [
      { imageType: '封面痛点图', hint: 'P1 封面钩子：3:4 真人手机实拍视角，放 1 行痛点反差或避坑清单钩子短句' },
      { imageType: '痛点对比图', hint: 'P2 痛点对照：呈现常见壳发黄/厚重/刮边或镜头炫光痛点，文字克制简短' },
      { imageType: '细节验证图', hint: 'P3 细节验证：3:4 核心卖点细节实拍视角，配手绘短箭头指向真实结构，不画放大框' },
      { imageType: '坦诚结论图', hint: 'P4 适用边界：坦诚说明适合谁与劝退点，建立真实可信感' },
      { imageType: '互动随拍图', hint: 'P5 互动收尾：3:4 真实生活随手拍氛围，抛出低门槛评论提问' },
    ],
  },
  开箱实测: {
    expressionStyle: '第一视角真实开箱实测与多天使用实录口吻：围绕目标人群最关心的核心卖点逐项实拍验证，主动交代 1 条适用边界/劝退点，结尾引发评论区互动。',
    slots: [
      { imageType: '封面开箱图', hint: 'P1 封面钩子：3:4 真人手机随手拍构图，顶部放强结果/实测反差短标' },
      { imageType: '装机实测图', hint: 'P2 痛点对照：对比裸机顾虑或普通翻车壳体验，呈现贴合度与手感' },
      { imageType: '细节实拍图', hint: 'P3 细节实拍：近拍镜头框、边角防护或材质纹理，配手绘短箭头引导焦点' },
      { imageType: '坦诚结论图', hint: 'P4 坦诚结论：客观讲清优点与 1 条劝退边界，干净耐看' },
      { imageType: '互动总结图', hint: 'P5 互动收尾：日常自然光握持随手拍，留出讨论话题' },
    ],
  },
  桌面场景: {
    expressionStyle: '真实居家/配色对比随拍口吻：结合新机配色与日常使用体验，不硬夸，讲清适合人群与劝退人群，自然触发收藏和评论。',
    slots: [
      { imageType: '场景氛围封面', hint: 'P1 封面钩子：3:4 自然光配色对比或随手拍封面，顶部放高停滑短标' },
      { imageType: '痛点对比图', hint: 'P2 痛点对照：解决新机套壳发灰显廉价或厚重挡原色痛点' },
      { imageType: '细节工艺图', hint: 'P3 细节工艺：近距离呈现透感与镜头框包裹细节，配手绘短箭头' },
      { imageType: '坦诚结论图', hint: 'P4 适用边界：清晰标注适合谁、劝退谁，真话拉信任' },
      { imageType: '日常随拍图', hint: 'P5 互动收尾：生活化随手拍留白，引导评论区帮选或交流' },
    ],
  },
};

// ── 5 大高流内容母题库（解决单一模板重复，拉升停留时长、收藏与评论互动） ──────
export const CONTENT_ANGLE_ORDER = ['color_compare', 'pitfall_list', 'real_test', 'honest_dissuade', 'poll_help'];

export const CONTENT_ANGLE_META = {
  color_compare: {
    key: 'color_compare',
    label: '配色对比',
    directive: '围绕新机原色与壳子透度/配色搭配做对比实拍，讲清为什么不发灰、不显廉价，拉升颜值党停留与收藏',
  },
  pitfall_list: {
    key: 'pitfall_list',
    label: '踩坑避雷',
    directive: '以「买壳踩过的 2~3 个真实坑」做避雷清单（如硬壳难拆、镜框炫光、发黄厚重），再给出挑壳标准，拉升收藏率',
  },
  real_test: {
    key: 'real_test',
    label: '较真实测',
    directive: '以真实上手/戴了一段时间后的使用实录切入，讲具体可验证细节（孔位、按键、镜头保护、沾不沾指纹），拉升转化信任',
  },
  honest_dissuade: {
    key: 'honest_dissuade',
    label: '坦诚劝退',
    directive: '采用「先泼冷水说适合谁/劝退谁，再讲留下它的真实理由」的反差真话结构，靠克制坦诚建立高信任',
  },
  poll_help: {
    key: 'poll_help',
    label: '帮选提问',
    directive: '用二选一或真实纠结（裸奔买保障 vs 戴轻薄壳、配色怎么搭）抛出低门槛讨论话题，撬动评论区互动权重',
  },
};

export function pickNextContentAngle({ preferredAngle = '', viralBlueprint = null, recentUsedAngles = [] } = {}) {
  const pref = normalizeContentAngle(preferredAngle, '');
  if (pref) return pref;
  const bpAngle = normalizeContentAngle(viralBlueprint?.angleType, '');
  if (bpAngle) return bpAngle;
  const used = (Array.isArray(recentUsedAngles) ? recentUsedAngles : [])
    .map((a) => normalizeContentAngle(a, ''))
    .filter(Boolean);
  for (const key of CONTENT_ANGLE_ORDER) {
    if (!used.includes(key)) return key;
  }
  let bestKey = CONTENT_ANGLE_ORDER[0];
  let bestPos = -1;
  for (const key of CONTENT_ANGLE_ORDER) {
    const pos = used.indexOf(key);
    if (pos > bestPos) {
      bestPos = pos;
      bestKey = key;
    }
  }
  return bestKey;
}

export function buildAfterSearchKeywords({
  profile = null,
  sellingPoints = [],
  audience = null,
  viralBlueprint = null,
  negativeKeywords = [],
} = {}) {
  const spList = (Array.isArray(sellingPoints) && sellingPoints.length > 0 ? sellingPoints : resolveSellingPoints(profile))
    .map((s) => sanitizeText(s, negativeKeywords).replace(/\s+/g, ''))
    .filter((s) => s.length >= 2);
  const isMagSafe = /(磁吸|MagSafe)/i.test(`${profile?.title || ''} ${spList.join(' ')}`);
  const audTags = normalizeAudienceTags(audience?.audienceTags || profile?.audienceProfile?.audienceTags, []);
  const modelRaw = audTags.find((t) => /iPhone|苹果|18|17|16|promax|pm/i.test(t))
    || (String(profile?.title || '').match(/(?:iPhone|苹果)\s*\d+\s*(?:Pro\s*Max|Pro|PM)?/i)?.[0] || '');
  const modelCompact = modelRaw.replace(/\s+/g, '').replace(/iPhone/i, '').replace(/苹果/, '').replace(/promax/i, 'pm').slice(0, 6) || '新机';
  const colorMatch = String(profile?.title || profile?.shortTitle || '').match(/(勃艮第红|酒红|透明|磨砂|透黑|沙漠金|钛色|冰透)/);
  const colorWord = colorMatch ? colorMatch[1] : '';
  const isCase = /壳|保护套/.test(`${profile?.title || ''} ${profile?.category || ''}`);
  const genericFiller = /^(好物分享|实拍测评|好物推荐|日常分享|实用好物|手机壳推荐|好物开箱|开箱实测)$/;

  const rawCandidates = [
    ...(Array.isArray(viralBlueprint?.searchKeywords) ? viralBlueprint.searchKeywords : []),
    colorWord && isCase ? `${colorWord}配壳` : '',
    isCase && spList[0] ? `${modelCompact}${formatShellPhrase(spList[0])}` : '',
    isCase ? `${modelCompact}手机壳怎么选` : '',
    isCase && spList[1] ? `${spList[1]}手机壳` : '',
    ...audTags.filter((t) => /壳|配色|防摔|镜头|透明|磨砂|手滑|新机/.test(t)),
    isCase ? `${modelCompact}透明壳` : `${(profile?.shortTitle || '').replace(/\s+/g, '').slice(0, 8)}实测`,
  ];

  const out = [];
  for (const raw of rawCandidates) {
    const clean = stripFalseMagText(String(raw || '').replace(/^#+|\s+/g, ''), isMagSafe, negativeKeywords).slice(0, 12);
    if (clean.length < 3 || genericFiller.test(clean)) continue;
    if (!checkBannedWords(clean).ok) continue;
    if (!out.includes(clean)) out.push(clean);
    if (out.length >= 3) break;
  }
  return out;
}

function normalizeOpeningKey(title = '') {
  return String(title || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 10);
}

function buildStoryArcNoteDraft({
  angleKey = 'color_compare',
  profile = null,
  sellingPoints = [],
  audience = null,
  primaryScene = '日常高频使用',
  shortBase = '手机保护壳',
  isMagSafe = false,
  noteType = 'cart',
  viralBlueprint = null,
  recentTitleOpenings = [],
  negativeKeywords = [],
} = {}) {
  const clean = (t) => stripFalseMagText(t, isMagSafe, negativeKeywords);
  const uniqSps = [...(Array.isArray(sellingPoints) ? sellingPoints : []), '防摔护边', '镜头高出防护', '轻薄贴合']
    .map(clean)
    .filter((v, i, a) => v && a.indexOf(v) === i);
  const sp1 = uniqSps[0] || '防摔护边';
  const sp2 = uniqSps[1] || '镜头高出防护';
  const sp3 = uniqSps[2] || '轻薄贴合';
  const sp1Shell = formatShellPhrase(sp1);
  const audTags = normalizeAudienceTags(audience?.audienceTags || profile?.audienceProfile?.audienceTags, []);
  const modelRaw = audTags.find((t) => /iPhone|苹果|18|17|16/i.test(t)) || shortBase.slice(0, 10) || '新机';
  const modelShort = clean(modelRaw).slice(0, 14);
  const colorMatch = String(profile?.title || profile?.shortTitle || '').match(/(勃艮第红|酒红|透明|磨砂|透黑|沙漠金|钛色|冰透)/);
  const colorWord = colorMatch ? colorMatch[1] : '原机色';
  const sceneText = clean(toColloquialScenePhrase(primaryScene, audTags.find((t) => /对镜|穿搭|OOTD|桌搭|探店/i.test(t)) || ''));
  const bpPain = clean(viralBlueprint?.commentPainPoints?.[0] || '');
  const bpHook = clean(viralBlueprint?.hookFormula || '');
  const dissuadeLine = isMagSafe
    ? '先说真实边界：带磁吸环会比纯裸背稍有一点存在感，介意背板图案的可以跳过。'
    : '先说劝退点：这款不带磁吸环，平时重度靠无线磁吸支架的姐妹直接绕道，别盲买。';
  const cartEnd = noteType === 'organic'
    ? '你们现在都在用什么壳？有踩过雷的也可以在评论区发出来互相避个坑。'
    : '同款顺手放左下角了，刚好也在纠结的可以先看看细节；你们新机目前都在用啥壳，评论区聊聊？';

  const builders = {
    color_compare: () => ({
      titles: [
        `${colorWord}新机别乱配壳！试了3款才懂怎么挑不发灰`,
        `${modelShort}怎么搭壳才不显廉价？看透度比看价重要`,
        `深色新机套壳翻车过两次，最后还是留了这款${sp1}`,
      ],
      coverLines: [
        `${colorWord}新机壳怎么选`,
        `试了3款才懂不发灰秘诀`,
      ],
      slideCopies: [
        `${colorWord}新机别乱配壳`,
        `发灰发雾 vs 清透显原色`,
        `${sp1} + ${sp2}实拍细节`,
        `先说劝退点：${isMagSafe ? '有磁吸环存在感' : '无磁吸环按需入'}`,
        `你们觉得配原色耐看吗`,
      ],
      body: [
        `换了${modelShort}之后最纠结的就是配壳，之前买过发雾发灰的套上去瞬间显廉价，平时${sceneText}拿出来总觉得别扭。`,
        `后面换了这款主打${sp1}的，自然光下原机色泽透得挺干净，加上${sp2}和${sp3}，装上以后边框贴合不松垮，按键按着也不费劲。${bpPain ? `评论区常问的「${bpPain}」，实测日常使用基本没遇到。` : ''}`,
        `${dissuadeLine}${cartEnd}`,
      ].join('\n'),
    }),
    pitfall_list: () => ({
      titles: [
        `换${modelShort}买壳踩过的3个大坑，这几点真的别忽略`,
        `买手机壳别只看颜值！这3个翻车细节用两天就后悔`,
        `给刚入手${modelShort}的避坑清单：买壳前先看这3处`,
      ],
      coverLines: [
        `买新机壳踩过的3个坑`,
        `第2点真的很多人忽略`,
      ],
      slideCopies: [
        `买新机壳别踩这3个坑`,
        `硬壳难拆刮边 · 镜框炫光`,
        `${sp1}与${sp2}实拍对照`,
        `适合轻薄党 · ${isMagSafe ? '磁吸党可看' : '重度磁吸劝退'}`,
        `你还踩过哪些手机壳雷`,
      ],
      body: [
        `刚换${modelShort}那会儿连续买了几个壳才总结出3个大坑：一是硬壳拆装费劲容易刮边框，二是镜头全包贴片晚上拍灯容易炫光，三是太厚重单手${sceneText}特别累。`,
        `后来挑壳就只看${sp1}和${sp2}这两点，这款装拆顺手、孔位对得齐，日常随手放桌上也不用担心磨镜头。${bpPain ? `至于大家担心的「${bpPain}」，挑的时候重点看材质和边缘收口就行。` : ''}`,
        `${dissuadeLine}${cartEnd}`,
      ].join('\n'),
    }),
    real_test: () => ({
      titles: [
        `戴着这款${sp1Shell}用了两周，说点不吹不黑的真实体验`,
        `${modelShort}上手实测两周：20多块的${sp1Shell}值不值留`,
        `拆装好几次后的真机实录：${sp1}和${sp2}到底实用吗`,
      ],
      coverLines: [
        `上手两周不吹不黑实测`,
        `${sp1}到底耐不耐用`,
      ],
      slideCopies: [
        `戴了两周说点大实话`,
        `之前裸奔总怕磕边角`,
        `${sp1} · ${sp2}近拍验证`,
        `真实优缺点一次讲清楚`,
        `日常握持手感参考`,
      ],
      body: [
        `平时${sceneText}用手机频率很高，这款${sp1Shell}戴在${modelShort}上两周多没摘，说点真实感受供参考。`,
        `优点很明确：${sp2}确实让人放心，边角贴合紧不顶膜，${sp3}拿久了不坠手，孔位和按键回弹都利落。${bpPain ? `很多人关心的「${bpPain}」，这两周用下来表现还算稳。` : ''}`,
        `${dissuadeLine}${cartEnd}`,
      ].join('\n'),
    }),
    honest_dissuade: () => ({
      titles: [
        `先劝退再分享！这款${modelShort}壳只适合这2类人`,
        `说句实在话：${modelShort}这款${sp1Shell}，这1类人别买`,
        `优缺点都摊开说：为什么最后留下了这个${sp1Shell}`,
      ],
      coverLines: [
        `优缺点摊开说不吹不黑`,
        `这1类人真的别盲买`,
      ],
      slideCopies: [
        `先说劝退点再看值不值`,
        `不想厚重又怕摔怎么选`,
        `${sp1} + ${sp2}实拍做工`,
        `轻薄党可冲 · ${isMagSafe ? '磁吸够用' : '无磁吸绕道'}`,
        `选壳你最在意哪一点`,
      ],
      body: [
        `刷到太多把手机壳夸上天的，说点实在话：任何壳子都有取舍，关键看合不合你平时${sceneText}的习惯。`,
        `${dissuadeLine}但它留在我${modelShort}上的理由也很简单：${sp1}加上${sp2}兼顾得挺平衡，日常揣兜、放包不显臃肿，${sp3}的裸机握感保留得很好。${bpPain ? `针对「${bpPain}」这点，看实拍细节其实一眼就能判断。` : ''}`,
        `${cartEnd}`,
      ].join('\n'),
    }),
    poll_help: () => ({
      titles: [
        `${modelShort}到底裸奔买保障还是套20块${sp1Shell}？算完老实了`,
        `刚换${modelShort}纠结死：要裸机手感还是全包防摔？`,
        `问问大家：${modelShort}配这款${sp1Shell}日常用算稳吗`,
      ],
      coverLines: [
        `新机裸奔还是套轻薄壳`,
        `算完维修账直接老实了`,
      ],
      slideCopies: [
        `裸奔 vs 套壳你怎么选`,
        `一次磕碰维修够买几十个壳`,
        `${sp1} + ${sp2}真机实拍`,
        `折中方案：轻薄兼顾护边`,
        `评论区聊聊你站哪一边`,
      ],
      body: [
        `刚入手${modelShort}的时候我也纠结过要不要直接裸奔，但看了一眼修背板和换镜头的价格，再加上平时${sceneText}难免手滑，还是老老实实挑了个折中款。`,
        `选这种${sp1}搭配${sp2}的思路，就是尽量保留原机手感和颜值，同时把最容易磕到的边角和镜头护住。${bpPain ? `评论区如果也在纠结「${bpPain}」，可以重点看第3张细节图。` : ''}`,
        `${dissuadeLine}${cartEnd}`,
      ].join('\n'),
    }),
  };

  const built = (builders[angleKey] || builders.color_compare)();
  const openingSet = new Set((recentTitleOpenings || []).map(normalizeOpeningKey).filter((k) => k.length >= 6));
  let chosenTitle = built.titles[0];
  for (const cand of built.titles) {
    const cleanCand = truncateDouyinTitle(clean(cand), 56);
    if (!openingSet.has(normalizeOpeningKey(cleanCand))) {
      chosenTitle = cleanCand;
      break;
    }
  }
  chosenTitle = truncateDouyinTitle(clean(chosenTitle), 56);
  if (openingSet.has(normalizeOpeningKey(chosenTitle))) {
    const altPrefix = `${CONTENT_ANGLE_META[angleKey]?.label || '实拍'}｜`;
    chosenTitle = truncateDouyinTitle(clean(`${altPrefix}${chosenTitle}`), 56);
  }

  const bpSlides = Array.isArray(viralBlueprint?.slideStructure) ? viralBlueprint.slideStructure : [];
  const slideCopies = built.slideCopies.map((line, idx) => {
    if (idx === 0 && bpHook) {
      return clean(built.coverLines[0] || line).slice(0, 14);
    }
    return clean(line).slice(0, 16);
  });
  const slideHints = [
    bpSlides[0] || 'P1 封面钩子：反差/清单/结果标题，提升停留与点击',
    bpSlides[1] || 'P2 痛点对照：展示常见踩坑点或裸机痛点反差',
    bpSlides[2] || 'P3 细节验证：近距离结构实拍与白色手绘短箭头焦点引导',
    bpSlides[3] || 'P4 坦诚结论：讲清适合谁与劝退边界建立信任',
    bpSlides[4] || 'P5 互动氛围：真实上手实拍并抛出评论区讨论话题',
  ];

  const afterSearchKeywords = buildAfterSearchKeywords({
    profile,
    sellingPoints,
    audience,
    viralBlueprint,
    negativeKeywords,
  });

  const hashtags = [
    ...audTags.slice(0, 6),
    ...afterSearchKeywords,
    ...(audience?.interestTopics || []).slice(0, 3),
    ...sellingPoints.slice(0, 2),
    /壳|保护套/.test(`${profile?.title || ''} ${profile?.category || ''}`) ? '手机壳避坑' : '真实实测',
  ]
    .map((h) => clean(String(h || '').replace(/^#+|\s+/g, '')).slice(0, 14))
    .filter((h, i, arr) => h && checkBannedWords(h).ok && arr.indexOf(h) === i)
    .slice(0, 10);

  return {
    contentAngle: angleKey,
    title: chosenTitle,
    coverLines: built.coverLines.map((l) => clean(l).slice(0, 14)),
    slideCopies,
    slideHints,
    body: clean(built.body).slice(0, 420),
    hashtags,
    afterSearchKeywords,
  };
}

// ── 爆款参考结构拆解引擎（LLM 优先 + 0-Token 本地规则兜底） ──────────────────
export async function deconstructViralBlueprint({
  dshCtx = null,
  viralRef = {},
  negativeKeywords = [],
} = {}) {
  const title = String(viralRef?.title || '').trim();
  const sourceText = String(viralRef?.sourceText || '').trim();
  const refStats = String(viralRef?.refStats || '').trim();
  const contentType = String(viralRef?.contentType || 'note').trim();
  const combined = `${title}\n${sourceText}`.trim();

  const inferAngle = () => {
    if (/配色|颜色|发灰|透度|显白|高级|颜值/.test(combined)) return 'color_compare';
    if (/踩坑|避雷|避坑|千万别|大坑|后悔|翻车/.test(combined)) return 'pitfall_list';
    if (/劝退|缺点|不适合|绕道|先泼冷水|拔草/.test(combined)) return 'honest_dissuade';
    if (/帮选|纠结|怎么选|你们|站哪边|还是/.test(combined)) return 'poll_help';
    return 'real_test';
  };
  const fallbackAngle = inferAngle();
  const angleMeta = CONTENT_ANGLE_META[fallbackAngle] || CONTENT_ANGLE_META.real_test;

  const lines = sourceText
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
  const questionMatches = combined.match(/[^。！？\n]{4,28}[？?]/g) || [];
  const commentPainPoints = questionMatches
    .map((q) => sanitizeText(q, negativeKeywords).trim().slice(0, 36))
    .filter((q, i, arr) => q && arr.indexOf(q) === i)
    .slice(0, 5);
  if (commentPainPoints.length === 0) {
    const painPool = [
      /发黄/.test(combined) ? '用久了会不会发黄变油' : '',
      /镜头/.test(combined) ? '镜头框拍夜景会不会炫光发雾' : '',
      /厚|重/.test(combined) ? '套上去会不会显厚重压手' : '',
      /配色|颜色/.test(combined) ? '深色/新款原机配哪种透度更好看' : '',
      /磁吸/.test(combined) ? '不带磁吸日常充电方不方便' : '',
    ].filter(Boolean);
    commentPainPoints.push(...(painPool.length > 0 ? painPool : ['日常防摔与手感能否兼顾', '真实上机透度与色差如何']).slice(0, 3));
  }

  const hashWords = (combined.match(/#([^\s#]{2,12})/g) || []).map((m) => m.slice(1));
  const topicWords = (combined.match(/(?:iPhone\s*\d+(?:\s*Pro\s*Max|\s*Pro|PM)?|苹果\d+|勃艮第红|透明壳|磨砂壳|防摔壳|手机壳避坑|镜头防护|新机配壳|手机壳)/gi) || [])
    .map((s) => s.replace(/\s+/g, ''));
  const fallbackSearchKeywords = normalizeAfterSearchKeywords([...hashWords, ...topicWords], []);

  const fallbackHookFormula = title
    ? `「${angleMeta.label}」钩子：仿写「${title.slice(0, 22)}」的反差/悬念句式，替换本品核心卖点`
    : `「${angleMeta.label}」反差结论 + 具体数字/痛点钩子`;

  const fallbackSlideStructure = lines.length >= 3
    ? lines.slice(0, 5).map((l, idx) => `P${idx + 1}：${sanitizeText(l, negativeKeywords).slice(0, 36)}`)
    : [
      `P1 封面钩子：复刻「${angleMeta.label}」高停滑开头与反差结论`,
      'P2 痛点对照：呈现常见踩坑/翻车场景拉高停留',
      'P3 细节验证：近距离实拍核心卖点与真实手感证据',
      'P4 坦诚边界：主动交代适合人群与劝退点建立信任',
      `P5 评论互动：抛出「${commentPainPoints[0] || '你们新机怎么选壳'}」撬动留言`,
    ];

  let blueprint = normalizeViralBlueprint({
    hookFormula: fallbackHookFormula,
    angleType: fallbackAngle,
    slideStructure: fallbackSlideStructure,
    commentPainPoints,
    searchKeywords: fallbackSearchKeywords,
  });
  let engine = 'viral-blueprint-rules';

  if (dshCtx && (title || sourceText)) {
    const sys = [
      '你是抖音/小红书爆款内容结构拆解专家。请把用户导入的爆款参考拆解为可直接复刻的「内容骨架 JSON」（不要照抄原品牌，只提炼结构、钩子公式、分页逻辑、评论区高频痛点与高搜索长尾词）。',
      '只输出一个合法 JSON 对象，字段：',
      '{"hookFormula":"一句话标题/封面钩子公式(<=60字)","angleType":"color_compare|pitfall_list|real_test|honest_dissuade|poll_help","slideStructure":["P1...","P2...","P3...","P4...","P5..."],"commentPainPoints":["评论区高频疑问/痛点(<=5条)"],"searchKeywords":["最多3个适合抖音看后搜的长尾短词(每词3~10字)"],"deconstructedPrompt":"60~120字可直接指导复刻的结构与画面指令"}',
    ].join('\n');
    const usr = [
      `内容载体：${contentType}`,
      `爆款标题：${title || '（未填）'}`,
      refStats ? `爆款表现：${refStats}` : '',
      sourceText ? `爆款原文/评论痛点：\n${sourceText.slice(0, 1500)}` : '',
    ].filter(Boolean).join('\n');
    const res = await callFastDshModel(dshCtx, { system: sys, user: usr, maxTokens: 900, timeoutMs: 30000 });
    if (res && res.text) {
      try {
        const parsed = extractJsonObject(res.text);
        const normBp = normalizeViralBlueprint(parsed, blueprint);
        if (normBp) {
          blueprint = normBp;
          engine = `dsh-viral-llm (${res.model})`;
          const llmPrompt = sanitizeText(parsed.deconstructedPrompt || '', negativeKeywords).slice(0, 260);
          if (llmPrompt.length >= 20) {
            return { blueprint, deconstructedPrompt: llmPrompt, engine };
          }
        }
      } catch {
        // fall through to deterministic formatted prompt
      }
    }
  }

  const deconstructedPrompt = sanitizeText(
    `【${CONTENT_ANGLE_META[blueprint.angleType]?.label || '爆款结构'}复刻】钩子公式：${blueprint.hookFormula}；分页节奏：${blueprint.slideStructure.join(' → ')}；评论痛点切入：${blueprint.commentPainPoints.slice(0, 3).join(' / ')}。`,
    negativeKeywords,
  ).slice(0, 320);

  return { blueprint, deconstructedPrompt, engine };
}

// 为图文每一张配图分配克制高级的中文卖点短标（确保 copy_only / copy_and_bg 模式下副图不会漏文案）
function buildNoteSlotOverlayCopy({ slotNum, coverCopy = '', sellingPoints = [], copyPack = null, slotImageType = '', negativeKeywords = [] }) {
  if (slotNum === 0) {
    return sanitizeText(coverCopy || '', negativeKeywords).slice(0, 24);
  }
  const pts = Array.isArray(sellingPoints) ? sellingPoints.filter(Boolean) : [];
  const sp = pts.length > 0 ? pts[(slotNum - 1) % pts.length] : '';
  const cardHeadline = sanitizeText(copyPack?.product_card?.main_image_copy?.headline || '', negativeKeywords);
  const cardSubline = sanitizeText(copyPack?.product_card?.main_image_copy?.subline || '', negativeKeywords);

  let raw = '';
  if (slotNum === 1) {
    raw = sp ? `${sp}上手很顺手` : (cardHeadline || '日常拿在手里很顺手');
  } else if (slotNum === 2) {
    raw = sp ? `细节看这${sp}很扎实` : (cardSubline || '细节经得起近看');
  } else if (slotNum === 3) {
    raw = pts.length >= 2
      ? `${pts[0]}加${pts[1]}用着踏实`
      : (cardSubline || (sp ? `${sp}日常拿超顺手` : '随手一拍都显气质'));
  } else {
    raw = sp ? `越用越爱这${sp}` : '真机随手拍太出片～';
  }
  return sanitizeText(raw, negativeKeywords).slice(0, 20);
}

function buildNoteSlotPrompt({ styleTheme, imageType, hint, overlayCopy, subline = '', usageScene, backgroundClause = '', coreAudience, isMagSafe, imageEditMode = 'copy_only', negativeKeywords }) {
  const mode = normalizeImageEditMode(imageEditMode, 'copy_only');
  const editTag = isBgChangeMode(mode) ? '图层分离精准编辑' : '保留背景精准编辑';
  const magRule = isMagSafe
    ? '完整保留原图商品主体轮廓、材质色泽、镜头框开孔与 MagSafe 磁吸环结构完全不变'
    : '完整保留原图商品主体轮廓、材质色泽、镜头框开孔与无磁吸背板像素完全不变（不重绘商品、不新增磁吸环）';
  const handRule = buildHandPreservationClause(null, mode);
  // 复用外层锁定的 backgroundClause（同组所有配图背景段完全一致，且单图提示词内零「整组/组图/图位」元词）
  const bgRule = backgroundClause || buildBackgroundClause(mode, usageScene || hint, '3:4 竖版');
  const typoRule = isCopyAddMode(mode)
    ? buildTypographyClause({
      headline: overlayCopy,
      subline,
      overlayCopy,
      carrier: 'note',
      imageType,
    })
    : buildTypographyClause({ headline: '', subline: '', overlayCopy: '', carrier: 'note', imageType });
  const cleanStyle = sanitizeText(String(styleTheme || '').replace(/^(?:整套主图统一排版风格|整组统一视觉风格)[:：]?/, ''), negativeKeywords);
  const finishClause = mode === 'bg_only'
    ? `画面呈 3:4 竖版第一人称真人手机实拍 UGC 日常分享照质感${cleanStyle ? `，${cleanStyle}` : '，中性日常自然光、真实不塑料'}`
    : `画面呈 3:4 竖版第一人称真人手机实拍 UGC 日常分享照质感${cleanStyle ? `，${cleanStyle}` : '，中性日常自然光、随手拍真实感'}`;

  // 严格权重排序：1.主体与手部锁死 → 2.3:4扩画布落位 + 第一人称真实日常背景重绘/保留 → 3.干净中文排版(或零文字) → 4.日常分享照质感与禁令
  return sanitizeText(
    `对参考图进行${editTag}：${magRule}，${handRule}（商品主体完整保留不变、绝不重绘变形）。${bgRule}。${typoRule}。${finishClause}。${NO_FAKE_INSET_CLAUSE}，像普通人日常随手拍发朋友圈/小红书的真实手机原图分享照、高清无水印。`,
    negativeKeywords,
  );
}

export async function planGraphicNoteSet({
  dshCtx = null,
  profile,
  viralRef = null,
  negativeKeywords = [],
  complianceRedlines = [],
  userPrompt = '',
  paradigm = '开箱实测',
  imageMode = 'ai_ugc',
  imageEditMode = 'copy_only',
  imageEntries = [],
  preferredStyleTheme = '',
  preferredBackgroundScene = '',
  audienceProfile = null,
  selectedCopyPack = null,
  selectedCopyAsset = null,
  selectedScene = null,
  selectedVariant = null,
  variantAxis = '',
  parentWinner = null,
  noteType = 'cart',
  contentAngle = '',
  recentUsedAngles = [],
  recentTitleOpenings = [],
}) {
  const resolvedNoteType = normalizeNoteType(noteType, 'cart');
  const viralBlueprint = normalizeViralBlueprint(viralRef?.blueprint, null);
  const activeAngle = pickNextContentAngle({
    preferredAngle: contentAngle,
    viralBlueprint,
    recentUsedAngles,
  });
  const activeAngleMeta = CONTENT_ANGLE_META[activeAngle] || CONTENT_ANGLE_META.color_compare;
  negativeKeywords = mergeRedlineKeywords(negativeKeywords, complianceRedlines);
  const varGuide = buildSingleVariableVariantGuide({
    variantAxis,
    parentWinner,
    sellingPoint: selectedScene?.sellingPoint || resolveSellingPoints(profile)[0] || '',
    sceneName: selectedScene?.scene || preferredBackgroundScene || '',
    negativeKeywords,
  });
  if (varGuide.directive) {
    userPrompt = [userPrompt, varGuide.directive].filter(Boolean).join('；');
  }
  if (!selectedCopyAsset && selectedVariant?.graphicNote?.title) {
    const gn = selectedVariant.graphicNote;
    const gnCoverLines = Array.isArray(gn.coverLines) ? gn.coverLines.map((l) => String(l || '').trim()).filter(Boolean) : [];
    const gnSlideCopies = Array.isArray(gn.slideCopies) ? gn.slideCopies.map((l) => String(l || '').trim()) : null;
    selectedCopyAsset = {
      id: selectedVariant.id || 'scene_note',
      type: '图文',
      title: gn.title,
      cover_copy: gnCoverLines[0] || '',
      cover_subline: gnCoverLines[1] || '',
      slide_copies: gnSlideCopies,
      fromSceneVariant: true,
      description: gn.body || '',
      tags: Array.isArray(gn.hashtags) ? gn.hashtags : [],
      related_scene_id: selectedScene?.id || '',
    };
    if (!selectedCopyPack) {
      selectedCopyPack = {
        id: selectedScene?.id || '',
        selling_points: resolveSellingPoints(profile),
        target_audience: { profile: profile?.audienceProfile?.coreAudience || '' },
        scenes: selectedScene ? [{ id: selectedScene.id, scene: selectedScene.scene }] : [],
        product_card: {
          main_image_copy: {
            headline: gnCoverLines[0] || '',
            subline: gnCoverLines[1] || '',
          },
        },
      };
    }
    if (!preferredBackgroundScene && selectedScene?.scene) {
      preferredBackgroundScene = selectedScene.scene;
    }
  }
  const started = Date.now();
  const safeParadigm = NOTE_PARADIGM_PROFILES[paradigm] ? paradigm : '开箱实测';
  const safeEditMode = normalizeImageEditMode(imageEditMode, 'copy_only');
  const pCfg = NOTE_PARADIGM_PROFILES[safeParadigm];
  const sellingPoints = selectedCopyPack?.selling_points?.length
    ? selectedCopyPack.selling_points
    : resolveSellingPoints(profile);
  const audience = audienceProfile && audienceProfile.coreAudience
    ? audienceProfile
    : await deriveAudienceFromSellingPoints({ dshCtx, profile, sellingPoints, negativeKeywords });
  const targetSku = pickSkuBind(profile, userPrompt);
  const isMagSafe = /(磁吸|MagSafe)/i.test(targetSku) || sellingPoints.some((s) => /(磁吸|MagSafe)/i.test(s));
  const shortBase = sanitizeText(profile?.shortTitle || profile?.title || '手机保护壳', negativeKeywords).slice(0, 18);
  const sceneHint = extractSceneHint(userPrompt, negativeKeywords);

  const linkedSceneObj = selectedCopyPack && selectedCopyAsset
    ? (selectedCopyPack.scenes || []).find((s) => s.id === selectedCopyAsset.related_scene_id)
    : null;
  const primaryScene = linkedSceneObj?.scene || (audience.usageScenes && audience.usageScenes[0]) || '日常高频使用场景';
  const secondaryScene = (audience.usageScenes && audience.usageScenes[1]) || primaryScene;
  const primaryTopic = (audience.interestTopics && audience.interestTopics[0]) || sellingPoints[0] || '真实实测';
  const ptsSummary = sellingPoints.slice(0, 3).join('、') || '贴合实用、细节扎实';

  const entries = Array.isArray(imageEntries) && imageEntries.length > 0
    ? imageEntries.slice(0, 5)
    : [{ index: 0, filename: (profile?.mainImages && profile.mainImages[0]) || '001.jpg', filePath: '' }];

  const lockedTheme = sanitizeText(preferredStyleTheme || '', negativeKeywords);
  const unifiedBackgroundScene = isBgChangeMode(safeEditMode)
    ? resolveUnifiedBackgroundScene({
      preferredBackgroundScene,
      userSceneHint: sceneHint,
      fallbackScene: primaryScene,
      negativeKeywords,
    })
    : '';
  // 整组配图只计算 1 次背景段提示词并原样复用到每张图（单张提示词内不写「整组/组图」元词）
  let activeBackgroundScene = unifiedBackgroundScene;
  let activeBackgroundClause = buildBackgroundClause(safeEditMode, activeBackgroundScene, '3:4 竖版');

  // 视觉风格词仅保留真实手机直出质感与克制字效，严禁出现「杂志风/浅景深/散景」等 AI 精修触发词
  const defaultStyleTheme = lockedTheme || sanitizeText(
    safeEditMode === 'bg_only'
      ? '中性日常自然光、真实手机直出轻微颗粒感与生活化随手拍感'
      : '中性日常自然光、真实手机直出随手拍感与小红书博主手写便签字效（零硬广味）',
    negativeKeywords,
  );
  const coverSubline = sanitizeText(
    selectedCopyPack?.product_card?.main_image_copy?.subline
      || (sellingPoints.length >= 2 ? `${sellingPoints[0]} · ${sellingPoints[1]}实拍` : (sellingPoints[0] ? `${shortBase.slice(0, 10)} · ${sellingPoints[0]}` : '')),
    negativeKeywords,
  ).slice(0, 18);

  // If user selected a pre-generated CopyPack note asset, lock its title/cover_copy/description/tags directly!
  if (selectedCopyAsset && selectedCopyAsset.title) {
    const lockedTitle = truncateDouyinTitle(sanitizeText(selectedCopyAsset.title, negativeKeywords), 56);
    const lockedBody = sanitizeText(selectedCopyAsset.description || '', negativeKeywords).slice(0, 800);
    const lockedCover = sanitizeText(selectedCopyAsset.cover_copy || '', negativeKeywords).slice(0, 24);
    const lockedTags = (Array.isArray(selectedCopyAsset.tags) ? selectedCopyAsset.tags : [])
      .map((h) => sanitizeText(String(h || '').replace(/^#+/, ''), negativeKeywords).replace(/\s+/g, '').slice(0, 20))
      .filter((h, i, arr) => h && checkBannedWords(h).ok && arr.indexOf(h) === i)
      .slice(0, 12);
    const lockedAud = selectedCopyPack?.target_audience?.profile || audience.coreAudience;
    const lockedItems = entries.map((entry, idx) => {
      const slotNum = Number.isInteger(entry.index) ? entry.index : idx;
      const slotDef = pCfg.slots[Math.min(Math.max(0, slotNum), pCfg.slots.length - 1)];
      let overlayCopy = '';
      if (isCopyAddMode(safeEditMode)) {
        if (selectedCopyAsset.fromSceneVariant) {
          // 选题变体图文仅在显式有文案的槽位加字（封面取 cover_copy，内页仅取显式 slide_copies），严禁给无文案内页强塞模板词
          if (slotNum === 0) {
            overlayCopy = lockedCover;
          } else if (Array.isArray(selectedCopyAsset.slide_copies) && selectedCopyAsset.slide_copies[slotNum]) {
            overlayCopy = sanitizeText(selectedCopyAsset.slide_copies[slotNum], negativeKeywords).slice(0, 20);
          } else {
            overlayCopy = '';
          }
        } else {
          overlayCopy = buildNoteSlotOverlayCopy({
            slotNum,
            coverCopy: lockedCover,
            sellingPoints,
            copyPack: selectedCopyPack,
            slotImageType: slotDef.imageType,
            negativeKeywords,
          });
        }
      }
      return {
        index: slotNum,
        sourceFilename: entry.filename,
        filePath: entry.filePath,
        imageType: slotDef.imageType,
        overlayCopy,
        imagePrompt: buildNoteSlotPrompt({
          styleTheme: defaultStyleTheme,
          imageType: slotDef.imageType,
          hint: slotDef.hint,
          overlayCopy,
          subline: isCopyAddMode(safeEditMode) && slotNum === 0 ? (selectedCopyAsset.cover_subline || coverSubline) : '',
          usageScene: activeBackgroundScene,
          backgroundClause: activeBackgroundClause,
          coreAudience: lockedAud,
          isMagSafe,
          imageEditMode: safeEditMode,
          negativeKeywords,
        }),
      };
    });
    if (varGuide.axis === 'hook' && varGuide.freshHook && lockedItems[0]) {
      lockedItems[0].overlayCopy = varGuide.freshHook;
      lockedItems[0].imagePrompt = `${lockedItems[0].imagePrompt}；${varGuide.directive}`;
    } else if (varGuide.axis === 'visual' && varGuide.visualClause) {
      for (const it of lockedItems) it.imagePrompt = `${it.imagePrompt}；${varGuide.visualClause}`;
    }
    let finalLockedTitle = varGuide.axis === 'hook' && varGuide.freshHook
      ? truncateDouyinTitle(`${varGuide.freshHook} ${lockedTitle}`, 56)
      : lockedTitle;
    // 全店 7 天查重防撞保护：即使选用了已有策划变体，若标题或其前 10 字与全店 7 天内已发布/已入队图文撞车，自动旋转到不重复的新标题
    const lockedOpeningSet = new Set((recentTitleOpenings || []).map(normalizeOpeningKey).filter((k) => k.length >= 6));
    const lockedExactSet = new Set((recentTitleOpenings || []).map((t) => String(t || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')).filter(Boolean));
    const isTitleColliding = (cand) => {
      const normFull = String(cand || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
      const openKey = normalizeOpeningKey(cand);
      return (normFull && lockedExactSet.has(normFull)) || (openKey.length >= 6 && lockedOpeningSet.has(openKey));
    };
    if (isTitleColliding(finalLockedTitle)) {
      const freshStory = buildStoryArcNoteDraft({
        angleKey: activeAngle,
        profile,
        sellingPoints,
        audience,
        primaryScene,
        shortBase,
        isMagSafe,
        noteType: resolvedNoteType,
        viralBlueprint,
        recentTitleOpenings,
        negativeKeywords,
      });
      if (freshStory.title && !isTitleColliding(freshStory.title)) {
        finalLockedTitle = freshStory.title;
      } else {
        // 兜底：若 5 大母题全部已测过，拼接当前实拍场景/核心卖点生成差异化标题确保绝不撞 7 天查重
        const sceneHint = toColloquialScenePhrase(primaryScene, '').replace(/时$/, '');
        const fallbackFresh = truncateDouyinTitle(`${sceneHint || '日常'}实拍${formatShellPhrase(sellingPoints[0] || '保护壳')}：${finalLockedTitle.slice(0, 16)}`, 54);
        if (fallbackFresh) finalLockedTitle = fallbackFresh;
      }
    }
    const finalLockedBody = varGuide.axis === 'structure' && varGuide.structureBody
      ? varGuide.structureBody
      : lockedBody;
    const lockedAfterSearch = buildAfterSearchKeywords({
      profile,
      sellingPoints,
      audience,
      viralBlueprint,
      negativeKeywords,
    });
    return {
      paradigm: safeParadigm,
      noteType: resolvedNoteType,
      contentAngle: activeAngle,
      afterSearchKeywords: lockedAfterSearch,
      imageMode: imageMode === 'reuse_set' ? 'reuse_set' : (imageMode === 'cover_only' ? 'cover_only' : 'ai_ugc'),
      imageEditMode: safeEditMode,
      aspectRatio: '3:4',
      audienceProfile: audience,
      targetAudience: lockedAud,
      usageScene: primaryScene,
      backgroundScene: activeBackgroundScene,
      backgroundClause: activeBackgroundClause,
      copyPackId: selectedCopyPack?.id || '',
      copyAssetId: selectedCopyAsset.id || '',
      title: finalLockedTitle,
      body: finalLockedBody,
      hashtags: lockedTags,
      styleTheme: varGuide.visualClause ? `${defaultStyleTheme} · ${varGuide.visualClause}` : defaultStyleTheme,
      items: lockedItems,
      engine: `copy-pack (${selectedCopyPack?.id || 'selected'}/${selectedCopyAsset.id || 'asset'}${varGuide.axis ? `:${varGuide.axis}` : ''})`,
      fallbackReason: '',
      elapsedMs: Date.now() - started,
    };
  }

  const COLLOQUIAL_DOUYIN_STYLE_GUIDE = [
    '文风铁律（高信息增量 + 真情流露 + 主动说清优缺点边界，严禁干瘪模板填空）：',
    '- 标题 14~26 字，切入真实痛点对比、避坑清单、较真实测、坦诚劝退或帮选提问，严禁重复「新机刚拿两天手滑摔了一下」等套话，严禁直播间夸张喊麦词（禁止“绝绝子、闭眼冲、买它、炸裂、被夸爆、救大命、直接真香”）；',
    '- 正文 140~260 字（分 3 小段自然大白话）：第 1 段给真实对比/踩坑/实测钩子；第 2 段给可验证的具体细节感受；第 3 段主动交代 1 条适用边界或劝退点（如无磁吸则劝退重度无线充党），并以 1 句低门槛评论提问收尾撬动互动。',
  ].join('\n');

  // Step 4: 5 大高流母题 + 滑屏叙事基线（含反模板开头重复、坦诚劝退边界、评论钩子与看后搜词）
  const storyDraft = buildStoryArcNoteDraft({
    angleKey: activeAngle,
    profile,
    sellingPoints,
    audience,
    primaryScene,
    shortBase,
    isMagSafe,
    noteType: resolvedNoteType,
    viralBlueprint,
    recentTitleOpenings,
    negativeKeywords,
  });
  const defaultTitle = storyDraft.title;
  const defaultBody = storyDraft.body;
  const defaultHashtags = storyDraft.hashtags;
  let afterSearchKeywords = storyDraft.afterSearchKeywords;

  const fallbackItems = entries.map((entry, idx) => {
    const slotNum = Number.isInteger(entry.index) ? entry.index : idx;
    const slotDef = pCfg.slots[Math.min(Math.max(0, slotNum), pCfg.slots.length - 1)];
    const storyHint = storyDraft.slideHints[Math.min(Math.max(0, slotNum), storyDraft.slideHints.length - 1)] || slotDef.hint;
    const overlayCopy = isCopyAddMode(safeEditMode)
      ? (slotNum === 0
        ? (storyDraft.coverLines[0] || storyDraft.slideCopies[0])
        : (storyDraft.slideCopies[Math.min(slotNum, storyDraft.slideCopies.length - 1)] || ''))
      : '';
    const slotSubline = isCopyAddMode(safeEditMode) && slotNum === 0
      ? (storyDraft.coverLines[1] || coverSubline)
      : '';
    return {
      index: slotNum,
      sourceFilename: entry.filename,
      filePath: entry.filePath,
      imageType: slotDef.imageType,
      overlayCopy,
      imagePrompt: buildNoteSlotPrompt({
        styleTheme: defaultStyleTheme,
        imageType: slotDef.imageType,
        hint: storyHint,
        overlayCopy,
        subline: slotSubline,
        usageScene: activeBackgroundScene,
        backgroundClause: activeBackgroundClause,
        coreAudience: audience.coreAudience,
        isMagSafe,
        imageEditMode: safeEditMode,
        negativeKeywords,
      }),
    };
  });

  if (varGuide.axis === 'hook' && varGuide.freshHook && fallbackItems[0]) {
    fallbackItems[0].overlayCopy = varGuide.freshHook;
    fallbackItems[0].imagePrompt = `${fallbackItems[0].imagePrompt}；${varGuide.directive}`;
  } else if (varGuide.axis === 'visual' && varGuide.visualClause) {
    for (const it of fallbackItems) it.imagePrompt = `${it.imagePrompt}；${varGuide.visualClause}`;
  }

  let title = varGuide.axis === 'hook' && varGuide.freshHook
    ? truncateDouyinTitle(`${varGuide.freshHook} ${defaultTitle}`, 56)
    : defaultTitle;
  let body = varGuide.axis === 'structure' && varGuide.structureBody ? varGuide.structureBody : defaultBody;
  let hashtags = defaultHashtags;
  let styleTheme = varGuide.visualClause ? `${defaultStyleTheme} · ${varGuide.visualClause}` : defaultStyleTheme;
  let items = fallbackItems;
  let usedScene = primaryScene;
  let engine = imageMode === 'reuse_set' ? `note-story-reuse (${activeAngle})` : `note-story (${activeAngle})`;
  let fallbackReason = '';

  const system = [
    '你是抖音/小红书高完读高互动内容电商策划总监。必须严格遵循「产品卖点 → 目标人群标签 → 高流内容母题 → 滑屏叙事图文 + 真实信任正文」链路，彻底杜绝干瘪模板填空。',
    COLLOQUIAL_DOUYIN_STYLE_GUIDE,
    '只输出一个合法 JSON 对象，不要额外解释。',
    'JSON 结构：{"alignedAudience":"确认锁定的核心目标人群(须与输入一致)","usedScene":"本次重点切入的人群使用场景","title":"高停滑真实口语标题(14~26字，严禁与已用开头雷同)","body":"140~260字分段真实正文（含具体对比/实测细节 + 1条坦诚劝退边界 + 1句低门槛评论区提问）","hashtags":["5~6个高频精准人群与长尾搜索话题标签，不带#"],"afterSearchKeywords":["最多3个适合抖音看后搜配置的高意图长尾短词，每词3~10字，禁止填好物分享等泛词"],"styleTheme":"整组3:4真实手机实拍质感描述(20~40字)","items":[{"index":0,"imageType":"封面图|痛点对比图|细节验证图|坦诚结论图|互动氛围图","overlayCopy":"按滑屏叙事每页放4~14字不同信息短标（禁止多页重复卖点）","imagePrompt":"70~130字3:4真人手机实拍保真扩图提示词"}]}',
    '最高红线（人群一致 + 反模板重复 + 真实克制）：',
    `1) 目标人群已由卖点锁定为「${audience.coreAudience}」（${audience.audienceSummary}）。标题、配图文案、正文、话题与看后搜词必须严格服务该人群，严禁偏离；`,
    `2) 本篇内容母题强制锁定为「${activeAngleMeta.label}（${activeAngle}）」：${activeAngleMeta.directive}；图文类型：${resolvedNoteType === 'organic' ? '非挂车养号互动图文（正文自然聊干货与互动，严禁提左下角/小黄车/买链接）' : '挂车带货图文（正文先给干货与坦诚边界，结尾再轻带左下角同款）'}；`,
    '3) 爆款骨架参考若存在，必须复刻其钩子公式、分页叙事节奏并正面回答评论区高频痛点，但严禁照抄原品牌或偏离本品目标人群；',
    '4) 严禁杜撰商品未标注的材质或磁吸参数，严禁广告法违禁词（第一、绝对、最便宜、顶级、永久不发黄、100%、摔不坏等）；',
    `5) 避开禁止词：${(negativeKeywords || []).join('、') || '无'}；当前商品${isMagSafe ? '支持磁吸' : '无磁吸，严禁提磁吸/MagSafe，垫图严禁画磁吸环'}；`,
    '6) imagePrompt 必须要求 3:4 竖版真人手机实拍感，保留原图商品主体、原手部与原真实背景自然延伸，严禁画中画小贴图、材质圆标或底部图标栏。',
  ].join('\n');

  const noteAudTags = normalizeAudienceTags(audience.audienceTags || profile?.audienceProfile?.audienceTags, []);
  const cleanOpenings = (Array.isArray(recentTitleOpenings) ? recentTitleOpenings : [])
    .map((x) => String(x || '').trim().slice(0, 14))
    .filter(Boolean)
    .slice(0, 10);
  const viralClause = viralRef
    ? (viralBlueprint
      ? `【爆款结构骨架复刻（仅复刻结构与痛点，替换本品卖点）】原爆款：${viralRef.title}\n- 钩子公式：${viralBlueprint.hookFormula}\n- 分页骨架：${viralBlueprint.slideStructure.join(' → ')}\n- 评论高频痛点：${viralBlueprint.commentPainPoints.join(' / ')}\n- 高热搜索词：${viralBlueprint.searchKeywords.join('、')}`
      : `爆款结构参考（仅借鉴节奏与构图，严禁改变目标人群）：${viralRef.title} / ${viralRef.deconstructedPrompt}`)
    : '';
  const user = [
    `【Step 1 产品核心卖点】${sellingPoints.join('、') || '（围绕真实外观与日常实用性）'}`,
    `【Step 3 锁定目标人群】${audience.coreAudience}（${audience.audienceSummary}）`,
    noteAudTags.length > 0 ? `【平台算法人群标签（须自然布局到图文标题、正文与话题标签中）】${noteAudTags.join('、')}` : '',
    `【目标人群高频使用场景】${(audience.usageScenes || []).join(' / ')}`,
    `【目标人群感兴趣的话题】${(audience.interestTopics || []).join('、')}`,
    `【本篇锁定母题】${activeAngleMeta.label}（${activeAngleMeta.directive}）`,
    cleanOpenings.length > 0 ? `【严禁复用的近期已用标题开头】${cleanOpenings.join(' / ')}` : '',
    `商品名称：${profile?.title || profile?.shortTitle || ''}`,
    viralClause,
    `配图模式：${imageMode === 'reuse_set' ? '复用商品套图（重点写好高信息量标题、分段正文、看后搜词与话题）' : imageMode === 'cover_only' ? '仅生成 1 张 3:4 封面（其余沿用旧图）' : `生成 ${entries.length} 张 3:4 滑屏叙事组图`}`,
    `用户补充要求：${userPrompt || `围绕目标人群，以「${activeAngleMeta.label}」母题创作高信息量${resolvedNoteType === 'organic' ? '非挂车互动' : '挂车带货'}图文`}`,
  ].filter(Boolean).join('\n');

  const res = await callFastDshModel(dshCtx, {
    system,
    user,
    maxTokens: imageMode === 'reuse_set' ? 1600 : Math.min(3000, 1100 + entries.length * 260),
    timeoutMs: 45000,
  });

  if (res && res.text) {
    try {
      const parsed = extractJsonObject(res.text);
      if (parsed && typeof parsed === 'object') {
        const candTitle = truncateDouyinTitle(sanitizeText(parsed.title || '', negativeKeywords), 56);
        const candBody = sanitizeText(parsed.body || '', negativeKeywords).slice(0, 700);
        const candTags = Array.isArray(parsed.hashtags)
          ? parsed.hashtags
            .map((h) => sanitizeText(String(h || '').replace(/^#+/, ''), negativeKeywords).replace(/\s+/g, '').slice(0, 16))
            .filter((h, i, arr) => h && checkBannedWords(h).ok && arr.indexOf(h) === i)
            .slice(0, 6)
          : [];
        const candAfterSearch = normalizeAfterSearchKeywords(parsed.afterSearchKeywords, [])
          .filter((k) => checkBannedWords(k).ok);
        const candCoverCopy = Array.isArray(parsed.items) && parsed.items[0]
          ? sanitizeText(parsed.items[0].overlayCopy || '', negativeKeywords).slice(0, 18)
          : '';
        // Step 5: Enforce Audience Consistency Guard + Anti-Repeat Opening Guard before accepting LLM output
        const consistency = checkAudienceConsistency({
          audienceProfile: audience,
          sellingPoints,
          title: candTitle,
          body: candBody,
          coverCopy: candCoverCopy,
          hashtags: candTags,
          isMagSafe,
        });
        const openingSet = new Set((recentTitleOpenings || []).map(normalizeOpeningKey).filter((k) => k.length >= 6));
        const openingDup = candTitle && openingSet.has(normalizeOpeningKey(candTitle));
        if (!consistency.ok) {
          fallbackReason = consistency.reason;
        } else {
          if (candTitle.length >= 6 && checkBannedWords(candTitle).ok && !openingDup) title = candTitle;
          if (candBody.length >= 40 && checkBannedWords(candBody).ok) body = candBody;
          if (candTags.length > 0) hashtags = candTags;
          if (candAfterSearch.length > 0) afterSearchKeywords = candAfterSearch;
          if (parsed.usedScene) {
            const cleanSc = sanitizeText(parsed.usedScene, negativeKeywords).slice(0, 40);
            if (cleanSc.length >= 3) usedScene = cleanSc;
          }
          if (isBgChangeMode(safeEditMode) && !sceneHint && !preferredBackgroundScene) {
            activeBackgroundScene = resolveUnifiedBackgroundScene({
              preferredBackgroundScene,
              userSceneHint: sceneHint,
              fallbackScene: usedScene,
              negativeKeywords,
            });
            activeBackgroundClause = buildBackgroundClause(safeEditMode, activeBackgroundScene, '3:4 竖版');
            if (!lockedTheme) {
              styleTheme = sanitizeText(
                safeEditMode === 'bg_only'
                  ? '中性日常自然光、真实手机直出轻微颗粒感与生活化随手拍感'
                  : '中性日常自然光、真实手机直出随手拍感与干净克制中文短标',
                negativeKeywords,
              );
            }
          }
          const candTheme = sanitizeText(parsed.styleTheme || '', negativeKeywords);
          if (!lockedTheme && !isBgChangeMode(safeEditMode) && candTheme.length >= 8) styleTheme = candTheme;
          if (Array.isArray(parsed.items) && parsed.items.length > 0) {
            items = entries.map((entry, idx) => {
              const fb = fallbackItems[idx];
              const rawItem = parsed.items.find((x) => Number(x?.index) === fb.index) || parsed.items[idx] || {};
              const imageType = String(rawItem.imageType || fb.imageType).trim().slice(0, 12) || fb.imageType;
              const rawCopy = sanitizeText(rawItem.overlayCopy || '', negativeKeywords).slice(0, 22);
              const overlayCopy = isCopyAddMode(safeEditMode) ? (rawCopy || fb.overlayCopy) : '';
              const finalPrompt = buildNoteSlotPrompt({
                styleTheme,
                imageType,
                hint: storyDraft.slideHints[Math.min(Math.max(0, fb.index), storyDraft.slideHints.length - 1)] || pCfg.slots[Math.min(Math.max(0, fb.index), pCfg.slots.length - 1)].hint,
                overlayCopy,
                subline: isCopyAddMode(safeEditMode) && fb.index === 0 ? (storyDraft.coverLines[1] || coverSubline) : '',
                usageScene: activeBackgroundScene,
                backgroundClause: activeBackgroundClause,
                coreAudience: audience.coreAudience,
                isMagSafe,
                imageEditMode: safeEditMode,
                negativeKeywords,
              });
              return {
                index: fb.index,
                sourceFilename: entry.filename,
                filePath: entry.filePath,
                imageType,
                overlayCopy,
                imagePrompt: sanitizeText(finalPrompt, negativeKeywords),
              };
            });
          }
          engine = `dsh-note-llm (${res.model})`;
        }
      }
    } catch (err) {
      fallbackReason = String(err && err.message ? err.message : err);
    }
  } else if (res && res.reason) {
    fallbackReason = res.reason;
  }

  return {
    paradigm: safeParadigm,
    noteType: resolvedNoteType,
    contentAngle: activeAngle,
    afterSearchKeywords,
    imageMode: imageMode === 'reuse_set' ? 'reuse_set' : (imageMode === 'cover_only' ? 'cover_only' : 'ai_ugc'),
    imageEditMode: safeEditMode,
    aspectRatio: '3:4',
    audienceProfile: audience,
    targetAudience: audience.coreAudience,
    usageScene: usedScene,
    backgroundScene: activeBackgroundScene,
    backgroundClause: activeBackgroundClause,
    title,
    body,
    hashtags,
    styleTheme,
    items,
    engine,
    fallbackReason,
    elapsedMs: Date.now() - started,
  };
}

// ── Theme- & Audience-Scene-Aware Best Reference Image Picker ────────────────
export async function pickBestPadImageForTheme({
  dshCtx = null,
  profile,
  candidates = [],
  paradigm = '',
  userPrompt = '',
  contentType = 'note',
  negativeKeywords = [],
  audienceProfile = null,
}) {
  const list = Array.isArray(candidates) && candidates.length > 0
    ? candidates
    : [{ index: 0, filename: (profile?.mainImages && profile.mainImages[0]) || '001.jpg', filePath: '' }];

  if (list.length === 1) {
    return {
      index: 0,
      filename: list[0].filename,
      filePath: list[0].filePath || '',
      reason: '仅 1 张候选主图，直接作为封面垫图',
      engine: 'single-candidate',
    };
  }

  const explicitTheme = `${paradigm || ''} ${userPrompt || ''}`.trim();
  const audienceSceneText = audienceProfile
    ? `${audienceProfile.coreAudience || ''} ${(audienceProfile.usageScenes || []).join(' ')} ${(audienceProfile.interestTopics || []).join(' ')}`.trim()
    : '';
  const specs = Array.isArray(profile?.specs) ? profile.specs : [];

  // Deterministic scoring fallback:
  // 1) Exact SKU variant match from explicit prompt / paradigm
  let pickedIdx = 0;
  let heuristicReason = '首图主体最完整，适合作为主题封面垫图';

  let skuMatched = false;
  for (const sp of specs) {
    const color = String(sp?.color || '').trim();
    const preview = String(sp?.previewImg || '').trim();
    if (!color || !preview) continue;
    const kwMatch = (/(磁吸|MagSafe)/i.test(explicitTheme) && /(磁吸|MagSafe)/i.test(color))
      || (/气囊/.test(explicitTheme) && /气囊/.test(color))
      || (/(磨砂|防指纹)/.test(explicitTheme) && /(磨砂|防指纹)/.test(color))
      || (color.length >= 2 && explicitTheme.includes(color));
    if (kwMatch) {
      const idx = list.findIndex((c) => c.filename === preview);
      if (idx >= 0) {
        pickedIdx = idx;
        heuristicReason = `匹配规格「${color}」对应实拍图（第 ${idx + 1} 张）`;
        skuMatched = true;
        break;
      }
    }
  }

  // 2) Slot role semantics vs explicit theme first, then derived audience scenes
  if (!skuMatched) {
    const matchText = explicitTheme || audienceSceneText;
    if (/(细节|特写|镜头|工艺|材质|边框|按键|微距)/.test(matchText) && list.length >= 3) {
      pickedIdx = 2;
      heuristicReason = `契合「${paradigm || audienceProfile?.coreAudience || '细节特写'}」主题，选用第 3 张细节图做封面垫图`;
    } else if (/(桌面|工位|随身|场景|通勤|氛围|随拍|日常)/.test(matchText) && list.length >= 2) {
      pickedIdx = list.length - 1;
      heuristicReason = `契合「${paradigm || audienceProfile?.coreAudience || '场景氛围'}」主题，选用第 ${pickedIdx + 1} 张场景氛围图做封面垫图`;
    } else if (/(上手|握持|装机|手感|痛点)/.test(matchText) && list.length >= 2) {
      pickedIdx = 1;
      heuristicReason = `契合「${paradigm || audienceProfile?.coreAudience || '上手体验'}」主题，选用第 2 张装机上手图做封面垫图`;
    } else if (/(镜头|防护|防摔|磕碰)/.test(audienceSceneText) && list.length >= 3) {
      pickedIdx = 2;
      heuristicReason = `契合目标人群「${audienceProfile?.coreAudience || ''}」防护场景，选用第 3 张细节图做封面垫图`;
    }
  }

  return {
    index: pickedIdx,
    filename: list[pickedIdx].filename,
    filePath: list[pickedIdx].filePath || '',
    reason: heuristicReason,
    engine: 'theme-heuristic',
  };
}

export function buildVideoCoverPrompt({
  profile,
  paradigm = '开箱上手',
  userPrompt = '',
  title = '',
  coverCopy = '',
  subline = '',
  audienceProfile = null,
  usageScene = '',
  imageEditMode = 'copy_only',
  negativeKeywords = [],
}) {
  const sellingPoints = resolveSellingPoints(profile);
  const targetSku = pickSkuBind(profile, userPrompt);
  const isMagSafe = /(磁吸|MagSafe)/i.test(targetSku) || sellingPoints.some((s) => /(磁吸|MagSafe)/i.test(s));
  const sceneHint = extractSceneHint(userPrompt, negativeKeywords);
  const resolvedScene = sanitizeText(sceneHint || usageScene || audienceProfile?.usageScenes?.[0] || '', negativeKeywords);
  const primaryTopic = (audienceProfile?.interestTopics && audienceProfile.interestTopics[0]) || '';
  const hookCopy = sanitizeText(
    coverCopy
      || (primaryTopic && sellingPoints[0] ? `${primaryTopic} · ${sellingPoints[0]}` : '')
      || (sellingPoints.length > 0 ? `${sellingPoints[0]} · 实拍验证` : truncateDouyinTitle(title || '真人实拍 · 好用才分享', 18)),
    negativeKeywords,
  ).slice(0, 22);
  const resolvedSubline = sanitizeText(
    subline || (sellingPoints.length >= 2 ? `${sellingPoints[0]} · ${sellingPoints[1]}实拍` : (sellingPoints[0] ? `${sellingPoints[0]}实拍体验` : '')),
    negativeKeywords,
  ).slice(0, 18);
  const mode = normalizeImageEditMode(imageEditMode, 'copy_only');
  const editTag = isBgChangeMode(mode) ? '图层分离精准编辑' : '保留背景精准编辑';
  const magRule = isMagSafe
    ? '完整保留原图商品主体轮廓、材质色泽、镜头框开孔与 MagSafe 磁吸环结构完全不变'
    : '完整保留原图商品主体轮廓、材质色泽、镜头框开孔与无磁吸背板像素完全不变（不重绘商品、不新增磁吸环）';
  const handRule = buildHandPreservationClause(null, mode);
  const bgRule = buildBackgroundClause(mode, resolvedScene, '9:16 竖屏');
  const typoRule = isCopyAddMode(mode)
    ? buildTypographyClause({
      headline: hookCopy,
      subline: resolvedSubline,
      overlayCopy: hookCopy,
      carrier: 'video',
      imageType: '视频封面',
    })
    : buildTypographyClause({ headline: '', subline: '', overlayCopy: '', carrier: 'video', imageType: '视频封面' });
  const finishClause = mode === 'bg_only'
    ? '画面呈 9:16 竖屏第一人称真人手机实拍 UGC 日常分享照质感，中性日常自然光、真实不塑料'
    : '画面呈 9:16 竖屏第一人称真人手机实拍 UGC 日常分享照质感，中性日常自然光、随手拍真实感';

  // 严格权重排序：1.主体与手部锁死 → 2.9:16扩画布落位 + 第一人称真实手机实拍背景 → 3.现代无衬线封面排版(或零文字) → 4.日常分享照质感与禁令
  return sanitizeText(
    `对参考图进行${editTag}：${magRule}，${handRule}（商品主体完整保留不变、绝不重绘变形）。${bgRule}。${typoRule}。${finishClause}。${NO_FAKE_INSET_CLAUSE}，像普通人日常随手拍分享照、真实自然、高清无水印。`,
    negativeKeywords,
  );
}

// ── Short-Video (带货视频) Prompt Engine & Planner ───────────────────────────
// 与商品卡/带货图文完全对齐：基于主图视频 {{VIDEO1}}，支持三模式：
// - copy_only（只加文案：字幕声音）：原视频主体+手部+动作+原背景 100% 不变，仅叠加真人中文口播配音与同步无衬线字幕
// - bg_only（只改背景）：原视频主体+手部+动作不变，仅将旧背景替换为产品参考场景图 {{IMG1}}（零增减静态物件+动态光影景深适配），不加字幕和配音
// - copy_and_bg（只加文案和背景）：替换场景图背景 {{IMG1}} + 叠加真人中文口播配音与同步字幕
export function buildVideoEditPrompt({
  imageEditMode = 'copy_only',
  hasSourceVideo = false,
  hasBgRefImage = false,
  isMagSafe = false,
  voiceoverScript = '',
  coverCopy = '',
  usageScene = '',
  sellingPoints = [],
  paradigmMotion = '',
  userPrompt = '',
  negativeKeywords = [],
} = {}) {
  const mode = normalizeImageEditMode(imageEditMode, 'copy_only');
  const safeSp = Array.isArray(sellingPoints) ? sellingPoints.filter(Boolean).slice(0, 3) : [];
  const rawVoice = sanitizeText(String(voiceoverScript || '').replace(/\s+/g, ' '), negativeKeywords);
  const fallbackVoice = sanitizeText(
    safeSp.length > 0
      ? `实拍看看这款${safeSp.slice(0, 2).join('、')}，上手细节和日常使用都很贴合`
      : '实拍看看这款细节和上手手感，日常使用很省心',
    negativeKeywords,
  );
  const spokenText = (rawVoice || fallbackVoice).slice(0, 88);
  const cleanCover = sanitizeText(String(coverCopy || '').trim(), negativeKeywords).slice(0, 20);
  const sceneHint = extractSceneHint(userPrompt, negativeKeywords);
  const effectiveScene = sanitizeText(sceneHint || usageScene || '', negativeKeywords);

  const videoHandClause = isBgChangeMode(mode)
    ? `若原画面有人手握持，保持相同握持姿态、手指操作动作与运镜节奏不变，将握持的人手自然替换为${FEMALE_MANICURED_HAND_DESC}（无手则保持无手）`
    : '连同原视频中的人手握持姿态、手指操作动作、镜头运镜轨迹与景别节奏完整保留不变';
  const productLock = hasSourceVideo
    ? (isMagSafe
      ? `完整保留{{VIDEO1}}原主图视频中的商品主体轮廓、材质色泽、镜头框开孔与 MagSafe 磁吸环结构完全不变，${videoHandClause}（绝不重绘变形、不改变商品真实外观与参数）`
      : `完整保留{{VIDEO1}}原主图视频中的商品主体轮廓、材质色泽、镜头框开孔与无磁吸背板像素完全不变（严禁凭空新增磁吸环或重绘变形），${videoHandClause}`)
    : (isMagSafe
      ? `严格锁定原图商品主体轮廓、材质色泽、镜头框开孔与 MagSafe 磁吸环结构不变形，${isBgChangeMode(mode) ? `若原图有人手则自然替换为${FEMALE_MANICURED_HAND_DESC}且手指动作自然连贯，无手则保持无手` : '人手手指动作自然连贯'}`
      : `严格锁定原图商品主体轮廓、材质色泽、镜头框开孔与无磁吸背板结构不变形（严禁凭空画出磁吸环），${isBgChangeMode(mode) ? `若原图有人手则自然替换为${FEMALE_MANICURED_HAND_DESC}且手指动作自然连贯，无手则保持无手` : '人手手指动作自然连贯'}`);

  let bgClause = '';
  if (mode === 'copy_only') {
    bgClause = hasSourceVideo
      ? '完整保留{{VIDEO1}}原视频的真实实拍背景、桌面空间、环境光影与景深完全不变（严禁更换背景、严禁在背景中凭空新增、删减或替换任何原背景不存在的静态物件）'
      : `完整保留首帧原图的真实实拍背景、桌面环境与自然光影不变（严禁更换为新背景或凭空新增不存在的静态物件），${paradigmMotion || '9:16 竖屏第一视角真人手机实拍缓慢自然运镜'}`;
  } else if (hasBgRefImage) {
    const videoBgFidelityLock = '严格保持{{IMG1}}参考背景原有的静态物件、桌面材质、墙面结构与空间关系本身不变，严禁在背景中凭空新增、删减或替换任何原背景不存在的静态物件（禁止凭空添画花瓶、绿植、水杯、咖啡杯、笔记本、文具、摆件或杂物）；同时必须严格根据原画面每一帧的景别（特写/近景/中景）、拍摄景深、光圈、俯仰视角、运镜移动与主光光线，相应动态调整参考背景的画面缩放大小、空间远近透视、虚化程度、拍摄角度以及受光色温与自然阴影融合（近景/特写时背景相应拉近放大并自然加深虚化，俯拍时背景同步俯拍，绝不生硬平贴远景或背景漂移闪烁）';
    bgClause = hasSourceVideo
      ? `彻底去掉{{VIDEO1}}原视频旧背景，仅将商品主体与手部动作自然置入{{IMG1}}所示的真实实拍使用场景背景中：${videoBgFidelityLock}`
      : `彻底去掉首帧旧背景，将商品主体与手部自然置入{{IMG1}}所示的真实实拍使用场景背景中并自然运镜（${paradigmMotion || '9:16 竖屏第一视角手机实拍缓慢运镜'}）：${videoBgFidelityLock}`;
  } else {
    const visualBg = toVisualBackgroundDesc(effectiveScene);
    bgClause = hasSourceVideo
      ? `彻底去掉{{VIDEO1}}原视频旧背景，仅将商品主体与手部动作自然置入真实手机实拍背景「${visualBg}」中，保持整个视频背景空间与物件全程一致稳定不变，严禁凭空增减杂物道具；${REAL_PHONE_OPTICS_CLAUSE}`
      : `将首帧商品主体与手部自然置入真实手机实拍背景「${visualBg}」中并自然运镜（${paradigmMotion || '9:16 竖屏第一视角手机实拍缓慢运镜'}），严禁凭空增减杂物道具；${REAL_PHONE_OPTICS_CLAUSE}`;
  }

  const audioCopyClause = isCopyAddMode(mode)
    ? `叠加自然真人生活化中文口播配音（口播内容：「${spokenText}」，语气真诚自然像真实买家日常分享、吐字清晰节奏舒缓），并在画面底部安全区同步叠加小红书/抖音生活博主风圆润手写感同步中文字幕（浅暖白/奶油黄配细腻深色描边，轻盈自然与口播逐句同步、绝不遮挡商品主体与手部、拒绝商业广告硬广字幕条）${cleanCover ? `；开场顶部安全区轻盈呈现 1 行小红书手写感短标「${cleanCover}」` : ''}`
    : '画面不添加任何字幕、文字、标题、贴纸或角标，不添加口播配音，仅保留真实自然轻微环境底噪，保持纯净 9:16 第一人称手机实拍质感';

  const lead = hasSourceVideo
    ? (isBgChangeMode(mode) ? '对{{VIDEO1}}原主图视频进行主体锁定与背景替换精准编辑' : '对{{VIDEO1}}原主图视频进行原画保留精准编辑')
    : '9:16 竖屏真人手机实拍带货视频生成';

  return sanitizeText(
    `${lead}：${productLock}。${bgClause}。${audioCopyClause}。${NO_FAKE_INSET_CLAUSE}，严禁虚构商品未标注材质与功能参数，第一人称手机原相机直出实拍质感、真实自然、高清无水印。`,
    negativeKeywords,
  );
}

// ── Short-Video (带货视频) Planner ───────────────────────────────────────────
// Chain: Selling Points -> Audience Profile -> Usage Scenes & Interest Topics
// -> Title / CoverCopy / Body / Hashtags / VideoPrompt with Audience Consistency Lock.
const VIDEO_PARADIGM_PROFILES = {
  开箱上手: {
    motionPrompt: '9:16 竖屏第一视角真人手机实拍 UGC 质感，手持商品缓慢自然翻转展示主体核心卖点与侧边握持手感，动作舒缓真实无抽帧，镜头微距推进，自然窗光，无商业广告字幕与多余贴纸。',
  },
  细节特写实测: {
    motionPrompt: '9:16 竖屏真人手部自然持握近景实拍，缓慢转动角度呈现镜头框高度防护、边缘按键贴合与核心卖点材质反光细节，光线真实通透，手机原相机纪实感，严禁画面变形或凭空增减结构。',
  },
  桌面随身展示: {
    motionPrompt: '9:16 竖屏自然光第一视角生活化实拍，手轻轻拿起或轻放缓慢平移运镜展示核心卖点与真实使用氛围，真实生活感无硬广海报特效。',
  },
};

export async function planShortVideo({
  dshCtx = null,
  profile,
  viralRef = null,
  negativeKeywords = [],
  complianceRedlines = [],
  userPrompt = '',
  paradigm = '开箱上手',
  videoMode = 'ai_seedance',
  imageEditMode = 'copy_only',
  hasSourceVideo = false,
  hasBgRefImage = false,
  durationSec = 5,
  audienceProfile = null,
  selectedCopyPack = null,
  selectedCopyAsset = null,
  selectedScene = null,
  selectedVariant = null,
  variantAxis = '',
  parentWinner = null,
  noteType = 'cart',
  contentAngle = '',
  recentUsedAngles = [],
  recentTitleOpenings = [],
}) {
  const resolvedNoteType = normalizeNoteType(noteType, 'cart');
  const viralBlueprint = normalizeViralBlueprint(viralRef?.blueprint, null);
  const activeAngle = pickNextContentAngle({
    preferredAngle: contentAngle,
    viralBlueprint,
    recentUsedAngles,
  });
  const activeAngleMeta = CONTENT_ANGLE_META[activeAngle] || CONTENT_ANGLE_META.color_compare;
  negativeKeywords = mergeRedlineKeywords(negativeKeywords, complianceRedlines);
  const varGuide = buildSingleVariableVariantGuide({
    variantAxis,
    parentWinner,
    sellingPoint: selectedScene?.sellingPoint || resolveSellingPoints(profile)[0] || '',
    sceneName: selectedScene?.scene || '',
    negativeKeywords,
  });
  if (varGuide.directive) {
    userPrompt = [userPrompt, varGuide.directive].filter(Boolean).join('；');
  }
  const mode = normalizeImageEditMode(imageEditMode, 'copy_only');
  const explicitScript = sanitizeText(selectedVariant?.shortVideo?.script || '', negativeKeywords);
  if (!selectedCopyAsset && selectedVariant?.shortVideo?.title) {
    const sv = selectedVariant.shortVideo;
    selectedCopyAsset = {
      id: selectedVariant.id || 'scene_vid',
      type: '视频',
      title: sv.title,
      cover_copy: (sv.coverLines || []).join(' · '),
      description: sv.body || sv.script || '',
      script: sv.script || '',
      tags: Array.isArray(sv.hashtags) ? sv.hashtags : [],
      related_scene_id: selectedScene?.id || '',
    };
    if (!selectedCopyPack) {
      selectedCopyPack = {
        id: selectedScene?.id || '',
        selling_points: resolveSellingPoints(profile),
        target_audience: { profile: profile?.audienceProfile?.coreAudience || '' },
        scenes: selectedScene ? [{ id: selectedScene.id, scene: selectedScene.scene }] : [],
      };
    }
  }
  const started = Date.now();
  const safeParadigm = VIDEO_PARADIGM_PROFILES[paradigm] ? paradigm : '开箱上手';
  const pCfg = VIDEO_PARADIGM_PROFILES[safeParadigm];
  const sellingPoints = selectedCopyPack?.selling_points?.length
    ? selectedCopyPack.selling_points
    : resolveSellingPoints(profile);
  const audience = audienceProfile && audienceProfile.coreAudience
    ? audienceProfile
    : await deriveAudienceFromSellingPoints({ dshCtx, profile, sellingPoints, negativeKeywords });
  const targetSku = pickSkuBind(profile, userPrompt);
  const isMagSafe = /(磁吸|MagSafe)/i.test(targetSku) || sellingPoints.some((s) => /(磁吸|MagSafe)/i.test(s));
  const shortBase = sanitizeText(profile?.shortTitle || profile?.title || '手机保护壳', negativeKeywords).slice(0, 18);
  const sceneHint = extractSceneHint(userPrompt, negativeKeywords);
  const ptsSummary = sellingPoints.slice(0, 3).join('、') || '轻薄贴合、细节扎实';
  const linkedSceneObj = selectedCopyPack && selectedCopyAsset
    ? (selectedCopyPack.scenes || []).find((s) => s.id === selectedCopyAsset.related_scene_id)
    : null;
  const primaryScene = selectedScene?.scene || linkedSceneObj?.scene || (audience.usageScenes && audience.usageScenes[0]) || '日常高频使用场景';
  const primaryTopic = (audience.interestTopics && audience.interestTopics[0]) || sellingPoints[0] || '真实实拍';
  const magLock = isMagSafe
    ? '严格锁定原图商品主体轮廓、镜头框与 MagSafe 磁吸环结构不变形'
    : '严格锁定原图商品主体轮廓、镜头框与无磁吸背板结构不变形（严禁凭空画出磁吸环）';

  // If user selected a pre-generated Scene Campaign / CopyPack video asset, lock title/cover_copy/description/tags directly!
  if (selectedCopyAsset && selectedCopyAsset.title) {
    const lockedTitle = truncateDouyinTitle(sanitizeText(selectedCopyAsset.title, negativeKeywords), 56);
    const lockedCover = sanitizeText(selectedCopyAsset.cover_copy || '', negativeKeywords).slice(0, 24);
    const lockedBody = sanitizeText(selectedCopyAsset.description || '', negativeKeywords).slice(0, 800);
    const lockedVoice = sanitizeText(explicitScript || selectedCopyAsset.script || lockedBody || lockedTitle, negativeKeywords).slice(0, 120);
    const lockedTags = (Array.isArray(selectedCopyAsset.tags) ? selectedCopyAsset.tags : [])
      .map((h) => sanitizeText(String(h || '').replace(/^#+/, ''), negativeKeywords).replace(/\s+/g, '').slice(0, 20))
      .filter((h, i, arr) => h && checkBannedWords(h).ok && arr.indexOf(h) === i)
      .slice(0, 12);
    const lockedAud = selectedCopyPack?.target_audience?.profile || audience.coreAudience;
    const finalLockedVidCover = (varGuide.axis === 'hook' && varGuide.freshHook) ? varGuide.freshHook : lockedCover;
    const finalLockedVidTitle = (varGuide.axis === 'hook' && varGuide.freshHook)
      ? truncateDouyinTitle(`${varGuide.freshHook} ${lockedTitle}`, 56)
      : lockedTitle;
    const finalLockedVidBody = (varGuide.axis === 'structure' && varGuide.structureBody) ? varGuide.structureBody : lockedBody;
    const finalLockedVoice = (varGuide.axis === 'structure' && varGuide.structureBody) ? varGuide.structureBody.slice(0, 120) : lockedVoice;
    const lockedVideoPrompt = buildVideoEditPrompt({
      imageEditMode: mode,
      hasSourceVideo,
      hasBgRefImage,
      isMagSafe,
      voiceoverScript: finalLockedVoice,
      coverCopy: finalLockedVidCover,
      usageScene: primaryScene,
      sellingPoints,
      paradigmMotion: varGuide.visualClause || pCfg.motionPrompt,
      userPrompt,
      negativeKeywords,
    });
    return {
      paradigm: safeParadigm,
      videoMode: videoMode === 'reuse_main_video' ? 'reuse_main_video' : (videoMode === 'cover_only' ? 'cover_only' : 'ai_seedance'),
      imageEditMode: mode,
      aspectRatio: '9:16',
      durationSec: Math.max(3, Math.min(30, Math.round(Number(durationSec) || 5))),
      resolution: '720p',
      audienceProfile: audience,
      targetAudience: lockedAud,
      usageScene: primaryScene,
      copyPackId: selectedCopyPack?.id || '',
      copyAssetId: selectedCopyAsset.id || '',
      title: finalLockedVidTitle,
      coverCopy: finalLockedVidCover,
      body: finalLockedVidBody,
      voiceoverScript: finalLockedVoice,
      hashtags: lockedTags,
      videoPrompt: lockedVideoPrompt,
      engine: `copy-pack (${selectedCopyPack?.id || 'selected'}/${selectedCopyAsset.id || 'asset'}${varGuide.axis ? `:${varGuide.axis}` : ''})`,
      fallbackReason: '',
      elapsedMs: Date.now() - started,
    };
  }

  const defaultCoverCopy = sanitizeText(
    sellingPoints.length > 0 ? `${primaryTopic} · ${sellingPoints[0]}` : `${primaryTopic} · 实拍体验`,
    negativeKeywords,
  ).slice(0, 18);

  const sp1Vid = sellingPoints[0] || '透感手感';
  const sp2Vid = sellingPoints[1] || '边边防磕碰';
  const defaultTitle = truncateDouyinTitle(
    sanitizeText(
      safeParadigm === '细节特写实测'
        ? `近看这${sp1Vid}太绝了！${shortBase}上手超顺^_^`
        : safeParadigm === '桌面随身展示'
          ? `${primaryScene}随手一拍！这${sp1Vid}特别显气质～`
          : `搭新机手感绝了！这款${shortBase}${sp1Vid}直接爱住^_^`,
      negativeKeywords,
    ),
    56,
  );
  const defaultBody = sanitizeText(
    safeParadigm === '细节特写实测'
      ? `拉近给你们看看真实质感～${sp1Vid}超在线，${sp2Vid}包得也很稳，${primaryScene}日常拿超顺手，同款在左下角哦！`
      : safeParadigm === '桌面随身展示'
        ? `${primaryScene}随手拍都好看！${sp1Vid}的调调很显气质，${sp2Vid}也不笨重，同款放左下角啦～`
        : `一上手就被这${sp1Vid}拿捏了！${sp2Vid}日常完全不担心磕碰，${primaryScene}用着超省心，左下角直接冲^_^`,
    negativeKeywords,
  );

  const defaultHashtags = [
    ...(audience.interestTopics || []).slice(0, 3),
    ...sellingPoints.slice(0, 2),
    /壳|保护套/.test(profile?.title || profile?.category || '') ? '手机壳推荐' : '好物实测',
  ]
    .map((h) => sanitizeText(h, negativeKeywords).replace(/\s+/g, '').slice(0, 14))
    .filter((h, i, arr) => h && checkBannedWords(h).ok && arr.indexOf(h) === i)
    .slice(0, 5);

  let title = varGuide.axis === 'hook' && varGuide.freshHook
    ? truncateDouyinTitle(`${varGuide.freshHook} ${defaultTitle}`, 56)
    : defaultTitle;
  let coverCopy = varGuide.axis === 'hook' && varGuide.freshHook ? varGuide.freshHook : defaultCoverCopy;
  let body = varGuide.axis === 'structure' && varGuide.structureBody ? varGuide.structureBody : defaultBody;
  let voiceoverScript = (varGuide.axis === 'structure' && varGuide.structureBody)
    ? varGuide.structureBody.slice(0, 120)
    : (explicitScript || defaultBody);
  let hashtags = defaultHashtags;
  let usedScene = primaryScene;
  let llmMotionHint = varGuide.visualClause || pCfg.motionPrompt;
  let engine = videoMode === 'reuse_main_video' ? 'video-template-reuse' : 'video-template';
  let fallbackReason = '';

  const system = [
    '你是抖音电商真实买家口吻短视频种草策划。必须严格遵循「产品卖点 → 目标人群标签 → 使用场景 → 口语化视频文案」链路，拒绝书面广告腔。',
    '文风要求：标题 12~24 字口语感叹式（参考「这酒红透感绝了！搭新款苹果手感超顺^_^」）；正文 30~80 字大白话 1~3 句（参考「是软fufu的硅胶质感，边边能防磕碰，勃艮第红的调调特别显气质。」），自然口语不端着。',
    '只输出一个合法 JSON 对象，不要额外解释。',
    'JSON 结构：{"alignedAudience":"确认锁定的核心目标人群(须与输入一致)","usedScene":"本次重点切入的人群使用场景","title":"口语化真实感叹短视频标题(12~24字)","coverCopy":"视频封面顶部短标(4~14字，直击人群痛点/卖点)","body":"30~80字大白话真人种草描述（1~3句，聊质感、配色调调、防磕碰手感，自然带左下角）","hashtags":["4~6个高频人群与搜索话题标签，不带#"],"videoPrompt":"80~140字即梦 Seedance 9:16 实拍运镜提示词"}',
    '硬红线（人群一致性铁律）：',
    `1) 目标人群已由卖点锁定为「${audience.coreAudience}」（${audience.audienceSummary}）。标题、封面短标、描述、话题标签、视频运镜必须完全围绕同一目标人群及其使用场景展开，不得偏移；`,
    `2) 镜头形式采用「${safeParadigm}」（时长 ${durationSec} 秒），仅决定拍摄角度，场景与痛点必须来自给定的人群使用场景与兴趣话题；`,
    '3) 若提供爆款参考，仅借鉴运镜与节奏，严禁改变目标人群；',
    `4) 当前商品${isMagSafe ? '有磁吸环，须保持不变形' : '无磁吸环，严禁提磁吸/MagSafe或画出磁吸环'}；`,
    '5) 严禁杜撰商品未标注材质参数与广告法违禁词（第一、绝对、最便宜、顶级、永久不发黄、100%、摔不坏等）；',
    `6) 避开禁止词：${(negativeKeywords || []).join('、') || '无'}；videoPrompt 必须锁死首帧商品外观、自然手部动作、真实自然光手机实拍感，无水印无乱码文字。`,
  ].join('\n');

  const vidAudTags = normalizeAudienceTags(audience.audienceTags || profile?.audienceProfile?.audienceTags, []);
  const user = [
    `【Step 1 产品核心卖点】${sellingPoints.join('、') || '（聚焦真实外观与日常使用）'}`,
    `【Step 3 锁定目标人群】${audience.coreAudience}（${audience.audienceSummary}）`,
    vidAudTags.length > 0 ? `【平台算法人群标签（须自然布局到视频标题、口播正文与话题标签中）】${vidAudTags.join('、')}` : '',
    `【目标人群高频使用场景】${(audience.usageScenes || []).join(' / ')}`,
    `【目标人群感兴趣的话题】${(audience.interestTopics || []).join('、')}`,
    `商品名称：${profile?.title || profile?.shortTitle || ''}`,
    viralRef ? `爆款结构参考（仅借鉴节奏与运镜，严禁改变目标人群）：${viralRef.title} / ${viralRef.deconstructedPrompt}` : '',
    `用户要求：${userPrompt || `围绕目标人群与使用场景，以「${safeParadigm}」形式生成 9:16 带货短视频`}`,
  ].filter(Boolean).join('\n');

  const res = await callFastDshModel(dshCtx, { system, user, maxTokens: 1400, timeoutMs: 45000 });
  if (res && res.text) {
    try {
      const parsed = extractJsonObject(res.text);
      if (parsed && typeof parsed === 'object') {
        const candTitle = truncateDouyinTitle(sanitizeText(parsed.title || '', negativeKeywords), 56);
        const candCoverCopy = sanitizeText(parsed.coverCopy || '', negativeKeywords).slice(0, 18);
        const candBody = sanitizeText(parsed.body || '', negativeKeywords).slice(0, 500);
        const candPrompt = sanitizeText(parsed.videoPrompt || '', negativeKeywords);
        const candTags = Array.isArray(parsed.hashtags)
          ? parsed.hashtags
            .map((h) => sanitizeText(String(h || '').replace(/^#+/, ''), negativeKeywords).replace(/\s+/g, '').slice(0, 16))
            .filter((h, i, arr) => h && checkBannedWords(h).ok && arr.indexOf(h) === i)
            .slice(0, 6)
          : [];
        // Step 5: Enforce Audience Consistency Guard
        const consistency = checkAudienceConsistency({
          audienceProfile: audience,
          sellingPoints,
          title: candTitle,
          body: candBody,
          coverCopy: candCoverCopy,
          hashtags: candTags,
          isMagSafe,
        });
        if (!consistency.ok) {
          fallbackReason = consistency.reason;
        } else {
          if (candTitle.length >= 6 && checkBannedWords(candTitle).ok) title = candTitle;
          if (candCoverCopy.length >= 3 && checkBannedWords(candCoverCopy).ok) coverCopy = candCoverCopy;
          if (candBody.length >= 20 && checkBannedWords(candBody).ok) {
            body = candBody;
            if (!explicitScript) voiceoverScript = candBody;
          }
          if (candTags.length > 0) hashtags = candTags;
          if (parsed.usedScene) {
            const cleanSc = sanitizeText(parsed.usedScene, negativeKeywords).slice(0, 40);
            if (cleanSc.length >= 3) usedScene = cleanSc;
          }
          if (candPrompt.length >= 25) {
            llmMotionHint = candPrompt;
          }
          engine = `dsh-video-llm (${res.model})`;
        }
      }
    } catch (err) {
      fallbackReason = String(err && err.message ? err.message : err);
    }
  } else if (res && res.reason) {
    fallbackReason = res.reason;
  }

  // 统一通过 buildVideoEditPrompt 输出确定性三模式提示词，锁死商品主体/手部/参考背景保真与口播字幕约束
  const videoPrompt = buildVideoEditPrompt({
    imageEditMode: mode,
    hasSourceVideo,
    hasBgRefImage,
    isMagSafe,
    voiceoverScript,
    coverCopy,
    usageScene: usedScene,
    sellingPoints,
    paradigmMotion: llmMotionHint,
    userPrompt,
    negativeKeywords,
  });

  return {
    paradigm: safeParadigm,
    videoMode: videoMode === 'reuse_main_video' ? 'reuse_main_video' : (videoMode === 'cover_only' ? 'cover_only' : 'ai_seedance'),
    imageEditMode: mode,
    aspectRatio: '9:16',
    durationSec: Math.max(3, Math.min(30, Math.round(Number(durationSec) || 5))),
    resolution: '720p',
    audienceProfile: audience,
    targetAudience: audience.coreAudience,
    usageScene: usedScene,
    title,
    coverCopy,
    body,
    voiceoverScript,
    hashtags,
    videoPrompt,
    engine,
    fallbackReason,
    elapsedMs: Date.now() - started,
  };
}

// ── Unified One-Shot Selling-Point Copy Pack Generator ───────────────────────
// Input: { product, selling_points } (strictly closed-loop, never fabricates extra selling points)
// Output: exact JSON Schema persisted into 赛马榜 -> 卖点文案 tab and selectable in generation modal.
const COPY_PACK_SYSTEM_PROMPT = `# 角色
你是资深抖音电商内容策划专家，擅长基于产品与核心卖点，写出真实、有痛点共鸣、口语化、有钩子的商品侧与内容侧全套营销物料。

# 输入
用户以如下格式提供确定信息，你不得更改或新增卖点：
{
  "product": "产品名称",
  "selling_points": ["卖点1", "卖点2"]
}

# 生成逻辑（内部按此链路推理，结果全部落到输出字段中）
1. 卖点解读：逐个分析给定卖点解决的真实具体用户痛点（直击维修费、遮挡原色、手滑顾虑等具体心理），不得引入输入之外的卖点。
2. 商品侧产物：直接围绕卖点生成商品卡标题、主图文案（主文案要短促有力有记忆点，如对仗/痛点反差，绝不堆砌干巴巴的「卖点1·卖点2」）。
3. 人群推导：由卖点推导具象的目标人群画像（含年龄段/身份/心理诉求），每个人群特征必须标注其支撑卖点 id。
4. 场景与选题：基于目标人群，挖掘有画面感的具体生活使用场景，以及该人群真正会点开看、会讨论的抖音选题。
5. 内容侧产物：基于场景和选题生成图文/视频标题、配图/封面文案、描述、标签。

# 文风与质量要求（极其重要）
- 标题与封面文案必须口语化、有情绪钩子或具体场景反差（如痛点劝退、生活实录、开箱对比），严禁「话题｜产品名 卖点实拍分享」这类机械模板腔。
- 描述正文要像真实买家/博主在分享体验，先用具体生活画面切入痛点，再自然带出输入卖点如何解决，最后自然收口；严禁出现「面向XX人群的真实实拍」「表现扎实省心」等机器套话。
- 场景描述必须有动作和画面细节（如通勤挤地铁边走边回消息、新机拍照晒配色桌搭出镜、周末边走边拍口袋与手持切换），不要抽象概括。
- 标签要贴合抖音真实搜索词与人群热词，覆盖机型/品类词、卖点词、场景词、人群词。

# 硬性约束
- 卖点闭环：所有产物的核心利益点只能来自输入卖点，禁止虚构功能、参数、认证、销量（如未输入磁吸就绝不提磁吸）。
- 人群一致性：内容侧每条产物必须通过 related_scene_id / related_topic_id 关联到场景或选题，而场景或选题必须能追溯到目标人群；禁止蹭与人群无关的热点。
- 文案须符合广告法：不使用"最""第一名""全网第一""100%""绝对""顶级""摔不坏""永不发黄"等绝对化用语。
- 只输出纯 JSON，不输出任何解释性文字、markdown 代码块标记或注释。

# 输出格式（严格遵守此 JSON Schema，字段不可增删）
{
  "selling_point_analysis": [
    {"id": "sp1", "point": "卖点原文", "pain_point": "解决的用户痛点"}
  ],
  "product_card": {
    "title": "商品卡标题（含机型/品类关键词，突出核心卖点）",
    "main_image_copy": {"headline": "主文案≤12字", "subline": "辅助文案≤16字"}
  },
  "target_audience": {
    "profile": "人群画像一句话概括",
    "traits": [
      {"trait": "人群特征", "supported_by": ["sp1"]}
    ]
  },
  "scenes": [
    {"id": "sc1", "scene": "具体使用场景描述"}
  ],
  "topics": [
    {"id": "tp1", "topic": "人群感兴趣的选题"}
  ],
  "content_assets": [
    {
      "id": "c1",
      "type": "图文 | 视频",
      "title": "图文/视频标题",
      "cover_copy": "配图/封面文案",
      "description": "图文/视频描述正文",
      "tags": ["标签1", "标签2"],
      "related_scene_id": "sc1",
      "related_topic_id": "tp1"
    }
  ]
}

# 数量要求
- scenes：3-5个；topics：5-8 个
- content_assets：4-6 条（图文、视频类型都要覆盖），每条 tags 8-12 个
- 商品卡标题 1 条；主图文案 1 组`;

function buildDeterministicCopyPack({ profile, product, sellingPoints, negativeKeywords = [], fallbackReason = '' }) {
  const spList = normalizeSellingPoints(sellingPoints, []);
  const safeProduct = sanitizeText(product || profile?.shortTitle || profile?.title || '透明手机壳', negativeKeywords);
  const aud = buildDeterministicAudienceProfile(profile, spList, negativeKeywords);
  const hasDrop = spList.some((p) => /防摔|气囊|全包|镜头|耐摔|抗震|护角|防护/.test(p));
  const hasClear = spList.some((p) => /高透|透明|裸机|原色|透亮|光面/.test(p));

  const selling_point_analysis = spList.map((point, idx) => {
    const matched = aud.evidenceMap.find((e) => e.sellingPoint === point);
    let pain = matched?.whyAudience || `日常高频用机时对「${point}」有明确顾虑，担心买到名不副实的款式`;
    if (/防摔|气囊|抗震|耐摔/.test(point)) pain = '旗舰机价格高，碎屏或磕碰维修成本贵，日常单手操作或通勤手滑脱手风险大';
    else if (/高透|透明|透亮/.test(point)) pain = '普通透明壳容易发雾遮挡原机色泽，买新配色的质感被厚重壳身藏住';
    else if (/镜头|全包|加高/.test(point)) pain = '手机平放桌面或塞包里时镜头凸起易磨花刮伤，日常拿放总要小心翼翼';
    return {
      id: `sp${idx + 1}`,
      point,
      pain_point: sanitizeText(pain, negativeKeywords),
    };
  });

  const headline = sanitizeText(
    hasDrop && hasClear
      ? '摔得起，透得亮'
      : (spList.length >= 2 ? `${spList[0]}，更${spList[1]}` : `${spList[0] || '护机'}，更省心`),
    negativeKeywords,
  ).slice(0, 12);
  const subline = sanitizeText(
    hasDrop && hasClear
      ? '防摔护机，高透露原色'
      : (spList.length >= 2 ? `${spList[0]}护机，${spList[1]}在线` : `${spList[0] || '日常护机'}，上手更安心`),
    negativeKeywords,
  ).slice(0, 16);
  const cardTitle = truncateDouyinTitle(
    sanitizeText(`${safeProduct} ${spList.slice(0, 3).join(' ')} 保护套`, negativeKeywords),
    58,
  );

  const traits = selling_point_analysis.map((sp) => ({
    trait: sanitizeText(
      /防摔|气囊|抗震|耐摔/.test(sp.point)
        ? '入手高价新机，对碎屏磕碰维修成本敏感'
        : (/高透|透明|透亮/.test(sp.point)
          ? '在意裸机颜值，希望展示新配色和原机质感'
          : `日常高频用机，重点看重${sp.point}表现`),
      negativeKeywords,
    ).slice(0, 56),
    supported_by: [sp.id],
  }));

  const rawScenes = [];
  if (hasDrop) {
    rawScenes.push('通勤挤地铁、边走边回消息，手机频繁单手握持容易脱手');
    rawScenes.push('周末外出边走边拍，手机在口袋和手持之间频繁切换');
  }
  if (hasClear) {
    rawScenes.push('新机到手拍照晒配色、桌搭出镜，希望手机壳不遮挡原机颜色');
    rawScenes.push('嫌手机壳厚重想裸机使用，又怕日常磕碰纠结要不要戴壳');
  }
  for (const s of (aud.usageScenes || [])) {
    if (rawScenes.length >= 4) break;
    if (!rawScenes.includes(s)) rawScenes.push(s);
  }
  const padScenes = [
    `日常通勤与外出高频拿放手机，需要兼顾${spList[0] || '实用保护'}体验`,
    `桌面随手放置或装包出行，避免日常刮蹭与意外磕碰`,
    `刚换新机挑选配件，希望一步选对契合${spList.slice(0, 2).join('与') || '日常使用'}的款式`,
    `日常自然光下随手使用，兼顾耐看质感与长久省心`,
  ];
  for (const s of padScenes) {
    if (rawScenes.length >= 4) break;
    if (!rawScenes.includes(s)) rawScenes.push(s);
  }
  const scenes = rawScenes.slice(0, 4).map((s, idx) => ({
    id: `sc${idx + 1}`,
    scene: sanitizeText(s, negativeKeywords),
  }));

  const rawTopics = [];
  if (hasClear) rawTopics.push('新机开箱晒配色', '裸机手感与颜值党', '桌搭与日常拍照');
  if (hasDrop) rawTopics.push('旗舰机维修费劝退', '手滑党通勤好物', '日常护机避坑');
  for (const tp of (aud.interestTopics || [])) {
    if (rawTopics.length >= 6) break;
    if (!rawTopics.includes(tp)) rawTopics.push(tp);
  }
  const padTopics = [
    ...spList.map((p) => `${p}实用体验`),
    '新机开箱配件清单',
    '通勤打工人好物',
    '手机壳怎么选不踩雷',
    '日常护机经验分享',
    '质感配件推荐',
  ];
  for (const tp of padTopics) {
    if (rawTopics.length >= 6) break;
    const clean = sanitizeText(tp, negativeKeywords);
    if (clean && !rawTopics.includes(clean)) rawTopics.push(clean);
  }
  const topics = rawTopics.slice(0, 6).map((t, idx) => ({
    id: `tp${idx + 1}`,
    topic: t,
  }));

  const modelTag = safeProduct.replace(/\s+/g, '').slice(0, 16);
  const baseTagPool = [
    modelTag,
    /壳|保护套/.test(safeProduct) ? '手机壳' : '数码好物',
    hasClear ? '透明手机壳' : '',
    hasDrop ? '防摔手机壳' : '',
    ...spList,
    '新机开箱',
    '通勤好物',
    '手滑党',
    hasClear ? '裸机质感' : '实用好物',
    '手机壳推荐',
    '数码好物',
    '好物分享',
    '打工人日常',
  ]
    .map((t) => sanitizeText(t, negativeKeywords).replace(/\s+/g, '').slice(0, 18))
    .filter((t, i, arr) => t && checkBannedWords(t).ok && arr.indexOf(t) === i);

  const pickTags = (offset) => {
    const out = [];
    for (let i = 0; i < baseTagPool.length && out.length < 9; i += 1) {
      out.push(baseTagPool[(i + offset) % baseTagPool.length]);
    }
    return out;
  };

  const sp1 = spList[0] || '防摔';
  const sp2 = spList[1] || spList[0] || '高透';
  const contentSpecs = [
    {
      id: 'c1',
      type: '图文',
      sceneIdx: 0,
      topicIdx: 0,
      title: truncateDouyinTitle(sanitizeText(hasDrop ? `新机到手第一天，还是别轻易裸奔` : `${safeProduct}上手一周，说说${sp1}真实感受`, negativeKeywords), 56),
      cover_copy: sanitizeText(hasDrop ? '裸机一时爽，摔机心疼半天' : `${sp1}在线，上手更安心`, negativeKeywords).slice(0, 20),
      description: sanitizeText(`${scenes[0].scene}，手机脱手往往就在一瞬间。与其事后心疼维修成本，不如直接给${safeProduct}安排上：主打${sp1}${sp2 !== sp1 ? `与${sp2}` : ''}，保护和日常质感一次到位。`, negativeKeywords),
      tags: pickTags(0),
    },
    {
      id: 'c2',
      type: '图文',
      sceneIdx: 1,
      topicIdx: 1,
      title: truncateDouyinTitle(sanitizeText(hasClear ? `买了新配色，别让厚重手机壳把它藏起来` : `换过好几个壳，最后留下这个主打${sp2}的`, negativeKeywords), 56),
      cover_copy: sanitizeText(hasClear ? '高透壳身，原色直接露出来' : `${sp2}细节，日常真耐看`, negativeKeywords).slice(0, 20),
      description: sanitizeText(`${scenes[1].scene}。这款${safeProduct}兼顾${spList.join('与')}，日常拿在手里不显得累赘，桌搭、拍照、出街都顺手又安心。`, negativeKeywords),
      tags: pickTags(2),
    },
    {
      id: 'c3',
      type: '视频',
      sceneIdx: 0,
      topicIdx: 2,
      title: truncateDouyinTitle(sanitizeText(hasDrop ? `手滑党通勤实录：手机就是这样脱手的` : `通勤日常随拍：为什么我选这款${safeProduct}`, negativeKeywords), 56),
      cover_copy: sanitizeText(hasDrop ? '3个易脱手瞬间，你中了几个' : `上手直拍，${sp1}看得见`, negativeKeywords).slice(0, 20),
      description: sanitizeText(`地铁闸机掏手机、边走边回消息、起身顺手滑落——还原高频脱手瞬间。给${safeProduct}换上注重${spList.join('与')}的保护壳，日常随手拿放多一份底气。`, negativeKeywords),
      tags: pickTags(4),
    },
    {
      id: 'c4',
      type: '视频',
      sceneIdx: 2,
      topicIdx: 3,
      title: truncateDouyinTitle(sanitizeText(hasClear ? `${safeProduct}开箱装壳：套上也要露出原机配色` : `新机开箱装壳对比：看重${spList.slice(0, 2).join('和')}直接看这里`, negativeKeywords), 56),
      cover_copy: sanitizeText(hasClear ? '开箱装壳，原色一点不挡' : `装机前后对比，${sp2}真省心`, negativeKeywords).slice(0, 20),
      description: sanitizeText(`新机开箱装机全过程：对比装壳前后的握持与观感，围绕${spList.join('与')}逐一实拍展示，给在意实用和颜值的朋友做个参考。`, negativeKeywords),
      tags: pickTags(6),
    },
  ];

  const content_assets = contentSpecs.map((c) => ({
    id: c.id,
    type: c.type,
    title: c.title,
    cover_copy: c.cover_copy,
    description: c.description,
    tags: c.tags,
    related_scene_id: scenes[c.sceneIdx]?.id || scenes[0].id,
    related_topic_id: topics[c.topicIdx]?.id || topics[0].id,
  }));

  const profileSummary = hasDrop && hasClear
    ? `20-35岁刚入手${safeProduct.replace(/透明手机壳|手机壳|保护套/g, '').trim() || '新机'}的学生与职场人，重视原机颜值，对摔机维修成本敏感`
    : (aud.audienceSummary || aud.coreAudience);

  return normalizeCopyPack({
    baseProfileId: profile?.id || '',
    product: safeProduct,
    selling_points: spList,
    selling_point_analysis,
    product_card: {
      title: cardTitle,
      main_image_copy: { headline, subline },
    },
    target_audience: {
      profile: sanitizeText(profileSummary, negativeKeywords),
      traits,
    },
    scenes,
    topics,
    content_assets,
    engine: 'copy-template',
    fallbackReason,
  });
}

export async function generateSellingPointCopyPack({
  dshCtx = null,
  profile = null,
  product = '',
  sellingPoints = null,
  negativeKeywords = [],
} = {}) {
  const spList = normalizeSellingPoints(
    Array.isArray(sellingPoints) && sellingPoints.length > 0 ? sellingPoints : resolveSellingPoints(profile),
    [],
  );
  const safeProduct = String(product || profile?.shortTitle || profile?.title || '').trim();
  if (!safeProduct) throw new Error('请先输入产品名称或选择商品');
  if (spList.length === 0) throw new Error('请先输入至少 1 个产品卖点');

  const fallback = buildDeterministicCopyPack({ profile, product: safeProduct, sellingPoints: spList, negativeKeywords });
  const hasMagSp = spList.some((s) => /(磁吸|MagSafe)/i.test(s));
  let fallbackReason = '';

  if (dshCtx) {
    const inputPayload = JSON.stringify({ product: safeProduct, selling_points: spList });
    const negHint = (negativeKeywords || []).length > 0
      ? `\n\n附加避坑约束：禁止出现以下历史零曝光词：${negativeKeywords.join('、')}`
      : '';
    const res = await callFastDshModel(dshCtx, {
      system: COPY_PACK_SYSTEM_PROMPT + negHint,
      user: inputPayload,
      maxTokens: 6000,
      timeoutMs: 120000,
      light: false,
    });
    if (res && res.text) {
      try {
        const parsed = extractJsonObject(res.text);
        if (parsed && typeof parsed === 'object') {
          const cleanText = (v) => sanitizeText(String(v || ''), negativeKeywords);
          const stripFalseMag = (v) => {
            const s = cleanText(v);
            if (hasMagSp) return s;
            return s.replace(/(?:支持|自带|内置)?(?:MagSafe)?磁吸(?:功能|环|充电)?/gi, '').replace(/\s{2,}/g, ' ').trim();
          };

          const cleanCardTitle = truncateDouyinTitle(stripFalseMag(parsed?.product_card?.title || ''), 58);
          const cleanHeadline = stripFalseMag(parsed?.product_card?.main_image_copy?.headline || '').slice(0, 12);
          const cleanSubline = stripFalseMag(parsed?.product_card?.main_image_copy?.subline || '').slice(0, 16);

          const cleanScenes = Array.isArray(parsed.scenes)
            ? parsed.scenes
              .map((s, i) => ({ id: String(s?.id || `sc${i + 1}`).trim() || `sc${i + 1}`, scene: stripFalseMag(s?.scene || '') }))
              .filter((s) => s.scene)
              .slice(0, 5)
            : [];
          const cleanTopics = Array.isArray(parsed.topics)
            ? parsed.topics
              .map((t, i) => ({ id: String(t?.id || `tp${i + 1}`).trim() || `tp${i + 1}`, topic: stripFalseMag(t?.topic || '') }))
              .filter((t) => t.topic)
              .slice(0, 8)
            : [];
          const scenesFinal = cleanScenes.length >= 3 ? cleanScenes : fallback.scenes;
          const topicsFinal = cleanTopics.length >= 5 ? cleanTopics : fallback.topics;
          const sceneIds = new Set(scenesFinal.map((s) => s.id));
          const topicIds = new Set(topicsFinal.map((t) => t.id));

          const cleanAssets = Array.isArray(parsed.content_assets)
            ? parsed.content_assets
              .map((a, i) => {
                const rawType = String(a?.type || '').trim();
                const type = rawType === '视频' || rawType === 'video' ? '视频' : '图文';
                const title = truncateDouyinTitle(stripFalseMag(a?.title || ''), 56);
                const cover_copy = stripFalseMag(a?.cover_copy || '').slice(0, 24);
                const description = stripFalseMag(a?.description || '').slice(0, 800);
                let tags = (Array.isArray(a?.tags) ? a.tags : [])
                  .map((t) => stripFalseMag(String(t || '').replace(/^#+/, '')).replace(/\s+/g, '').slice(0, 20))
                  .filter((t, idx, arr) => t && checkBannedWords(t).ok && arr.indexOf(t) === idx)
                  .slice(0, 12);
                if (tags.length < 8) {
                  const padPool = fallback.content_assets[i % fallback.content_assets.length]?.tags || [];
                  for (const pt of padPool) {
                    if (tags.length >= 8) break;
                    if (!tags.includes(pt)) tags.push(pt);
                  }
                }
                const relSc = String(a?.related_scene_id || '').trim();
                const relTp = String(a?.related_topic_id || '').trim();
                return {
                  id: String(a?.id || `c${i + 1}`).trim() || `c${i + 1}`,
                  type,
                  title,
                  cover_copy,
                  description,
                  tags,
                  related_scene_id: sceneIds.has(relSc) ? relSc : scenesFinal[0].id,
                  related_topic_id: topicIds.has(relTp) ? relTp : topicsFinal[0].id,
                };
              })
              .filter((a) => a.title && a.description)
              .slice(0, 6)
            : [];

          let assetsFinal = cleanAssets;
          if (assetsFinal.length < 2) {
            assetsFinal = fallback.content_assets;
          } else {
            if (!assetsFinal.some((a) => a.type === '图文')) {
              const fbNote = fallback.content_assets.find((a) => a.type === '图文');
              if (fbNote) assetsFinal.push({ ...fbNote, id: `c${assetsFinal.length + 1}` });
            }
            if (!assetsFinal.some((a) => a.type === '视频')) {
              const fbVid = fallback.content_assets.find((a) => a.type === '视频');
              if (fbVid) assetsFinal.push({ ...fbVid, id: `c${assetsFinal.length + 1}` });
            }
          }

          const cleanAnalysis = Array.isArray(parsed.selling_point_analysis) && parsed.selling_point_analysis.length > 0
            ? parsed.selling_point_analysis
              .map((x, i) => ({
                id: String(x?.id || `sp${i + 1}`).trim() || `sp${i + 1}`,
                point: cleanText(x?.point || spList[i] || ''),
                pain_point: stripFalseMag(x?.pain_point || ''),
              }))
              .filter((x) => x.point && x.pain_point)
            : fallback.selling_point_analysis;

          const cleanAudProfile = stripFalseMag(parsed?.target_audience?.profile || '');
          const cleanTraits = Array.isArray(parsed?.target_audience?.traits) && parsed.target_audience.traits.length > 0
            ? parsed.target_audience.traits
              .map((tr) => ({
                trait: stripFalseMag(tr?.trait || ''),
                supported_by: Array.isArray(tr?.supported_by) ? tr.supported_by.map((x) => String(x || '').trim()).filter(Boolean) : ['sp1'],
              }))
              .filter((tr) => tr.trait)
            : fallback.target_audience.traits;

          return normalizeCopyPack({
            baseProfileId: profile?.id || '',
            product: safeProduct,
            selling_points: spList,
            selling_point_analysis: cleanAnalysis.length > 0 ? cleanAnalysis : fallback.selling_point_analysis,
            product_card: {
              title: cleanCardTitle.length >= 6 ? cleanCardTitle : fallback.product_card.title,
              main_image_copy: {
                headline: cleanHeadline || fallback.product_card.main_image_copy.headline,
                subline: cleanSubline || fallback.product_card.main_image_copy.subline,
              },
            },
            target_audience: {
              profile: cleanAudProfile || fallback.target_audience.profile,
              traits: cleanTraits.length > 0 ? cleanTraits : fallback.target_audience.traits,
            },
            scenes: scenesFinal,
            topics: topicsFinal,
            content_assets: assetsFinal,
            engine: `dsh-copy-llm (${res.model})`,
            fallbackReason: '',
          });
        }
        fallbackReason = '模型未返回合法 JSON 结构';
      } catch (err) {
        fallbackReason = `解析模型 JSON 失败：${String(err && err.message ? err.message : err).slice(0, 120)}`;
      }
    } else {
      fallbackReason = res?.reason || '模型调用返回空';
    }
  } else {
    fallbackReason = '当前未连接宿主大模型上下文';
  }

  return normalizeCopyPack({ ...fallback, fallbackReason });
}

// ── 单轨串行「卖点 → 目标人群 → 使用场景（含 1+1+1 文案 & 商品卡 FABE 5 图）」引擎 ──

function formatShellPhrase(sp) {
  const s = String(sp || '').trim();
  if (!s) return '保护壳';
  return /壳$/.test(s) ? s : `${s}壳`;
}

function toColloquialScenePhrase(rawScene = '', behaviorTag = '') {
  const s = String(rawScene || '').trim();
  if (!s || /真实居家|真实商务|随手拍|自然光|纯色背景|白底|窗边床头|沙发茶几|穿衣镜前/.test(s)) {
    if (/穿衣镜|对镜/.test(s)) return '对镜拍穿搭时';
    if (/酒店|出差|商务/.test(s)) return '出差通勤时';
    if (/书桌|办公|桌搭/.test(s)) return '在工位桌搭用手机时';
    if (/客厅|沙发|茶几/.test(s)) return '窝沙发刷手机时';
    if (/卧室|床边/.test(s)) return '日常单手刷手机时';
    if (behaviorTag && !/随手拍|自然光/.test(behaviorTag)) return `${behaviorTag}时`;
    return '平时出门';
  }
  return s.slice(0, 18);
}

function stripFalseMagText(text, isMagSafe, negativeKeywords = []) {
  let s = sanitizeText(text, negativeKeywords);
  if (!isMagSafe) {
    // Preserve explicit negative / dissuasion clauses (e.g. "不带磁吸环", "强磁吸配件的别看", "无磁吸绕道")
    // while strictly stripping false positive magnetic claims.
    const negCueRe = /不带|不含|没有|无磁吸|非磁吸|别看|别买|别盲买|绕道|劝退|重度.*支架|不需要/;
    const parts = s.split(/([，。！？；、\n])/);
    s = parts.map((seg) => {
      if (!seg || /^[，。！？；、\n]$/.test(seg)) return seg;
      if (negCueRe.test(seg)) return seg;
      return seg.replace(/MagSafe|磁吸环|强磁吸|磁吸/gi, '').replace(/\s{2,}/g, ' ').trim();
    }).join('').replace(/\s{2,}/g, ' ').trim();
  }
  return s;
}

export function buildDeterministicSceneVariant({
  profile = null,
  topic = '',
  kocAngle = '',
  sellingPoint = '',
  scene = '',
  painPoint = '',
  audienceSummary = '',
  audienceTags = [],
  variantIndex = 0,
  negativeKeywords = [],
  recentTitleOpenings = [],
  engine = 'scene-fabe-rules',
  fallbackReason = '',
} = {}) {
  const spList = resolveSellingPoints(profile);
  const safeProduct = sanitizeText(profile?.shortTitle || profile?.title || '透明手机壳', negativeKeywords).slice(0, 22);
  const isMagSafe = /(磁吸|MagSafe)/i.test(`${safeProduct} ${spList.join(' ')}`);
  const clean = (t) => stripFalseMagText(t, isMagSafe, negativeKeywords);

  const orderedSps = [sellingPoint, ...spList, '高透防摔', '镜头全包', '轻薄贴合']
    .map(clean)
    .filter((v, i, a) => v && a.indexOf(v) === i);
  const sp1 = orderedSps[0] || '高透防摔';
  const sp2 = orderedSps[1] || '镜头全包';
  const sp3 = orderedSps[2] || '轻薄贴合';
  const sp1Shell = formatShellPhrase(sp1);
  const normAudTags = normalizeAudienceTags(
    audienceTags.length > 0 ? audienceTags : (profile?.audienceProfile?.audienceTags || buildDeterministicAudienceTags(profile, spList, negativeKeywords)),
    [],
  ).map(clean).filter(Boolean);
  const modelTag = normAudTags[0] || '';
  const personaTag = normAudTags.find((t) => /党|控|女|男|新手|新机|颜控/.test(t)) || normAudTags[2] || '';
  const behaviorTag = normAudTags.find((t) => /对镜|穿搭|OOTD|桌搭|探店|配色|选壳|随手拍|街拍/i.test(t)) || normAudTags[3] || '';
  const topicShort = clean(topic || `${modelTag || '新机'}手机壳怎么选不踩雷`).slice(0, 22);
  const kocStory = clean(kocAngle || `说实话刚换${modelTag || '新机'}前两天手滑从桌上滑下去一次，真的吓出一身冷汗，还好提前套着这款${sp1Shell}，捡起来看镜头和边边一点划痕都没有，手感也挺贴合顺手，刚换机的小伙伴可以参考下～`);
  const sceneShort = clean(toColloquialScenePhrase(scene, behaviorTag));
  const painShort = clean(painPoint || kocStory || '担心新机手滑磕碰心疼、普通壳厚重显廉价').slice(0, 28);
  const letter = String.fromCharCode(65 + (variantIndex % 26));

  const hookAngles = [
    [`${sp1} · ${sp2}`, `${behaviorTag || sceneShort}安心用`],
    [`${personaTag ? `${personaTag}闭眼入` : '告别手滑磕碰'}`, `${sp1}，裸机原色可见`],
    [`${behaviorTag || '实拍真机'}高质感`, `${sp1} + ${sp2}一步到位`],
  ];
  const chosenHook = hookAngles[variantIndex % hookAngles.length].map((l) => clean(l).slice(0, 14));

  const fabeSlides = normalizeFabeSlides([
    {
      slotIndex: 0,
      role: 'hook',
      lines: chosenHook,
    },
    {
      slotIndex: 1,
      role: 'F',
      lines: [
        clean(`${sp1}核心结构`),
        clean(`${sp2}贴合保护`),
        clean(`${sp3}不增厚重感`),
      ].filter(Boolean),
    },
    {
      slotIndex: 2,
      role: 'A',
      lines: [
        clean(`拒绝普通壳发雾厚重`),
        clean(`直击痛点：${painShort.slice(0, 12)}`),
        clean(`${sp1}更耐用省心`),
      ].filter(Boolean),
    },
    {
      slotIndex: 3,
      role: 'B',
      lines: [
        clean(`${behaviorTag || sceneShort}随手出片`),
        clean(`${personaTag ? `${personaTag}单手握持舒适` : '单手握持舒适稳当'}`),
        clean(`护机与高级颜值兼得`),
      ].filter(Boolean),
    },
    {
      slotIndex: 4,
      role: 'E',
      lines: [
        clean(`真机实拍 · 孔位精准`),
        clean(`镜头边缘加高防护`),
        clean(`到手即装放心入手`),
      ].filter(Boolean),
    },
  ]);

  const cardTitle = truncateDouyinTitle(
    clean(`${modelTag && !safeProduct.includes(modelTag) ? `${modelTag} ` : ''}${safeProduct} ${sp1} ${sp2} ${behaviorTag || personaTag || sceneShort.slice(0, 6)}`).replace(/\s{2,}/g, ' '),
    56,
  );
  const baseTags = [
    ...normAudTags.slice(0, 6),
    safeProduct.replace(/\s+/g, '').slice(0, 14),
    ...spList.slice(0, 2),
    sceneShort.slice(0, 8),
    '好物分享',
    '实拍测评',
  ].map((t) => clean(t).replace(/^#+|\s+/g, '').slice(0, 16)).filter((t, i, a) => t && a.indexOf(t) === i).slice(0, 10);

  const modelShort = modelTag || safeProduct.slice(0, 12);
  const inferredAngle = /配色|颜值|发灰/.test(topicShort)
    ? 'color_compare'
    : (/踩坑|避雷|避坑|选壳/.test(topicShort)
      ? 'pitfall_list'
      : (/劝退|缺点|优缺点/.test(topicShort)
        ? 'honest_dissuade'
        : (/帮选|争议|裸奔|纠结/.test(topicShort)
          ? 'poll_help'
          : CONTENT_ANGLE_ORDER[variantIndex % CONTENT_ANGLE_ORDER.length])));
  const storyDraft = buildStoryArcNoteDraft({
    angleKey: inferredAngle,
    profile,
    sellingPoints: [sp1, sp2, sp3].filter(Boolean),
    audience: { audienceTags: normAudTags, interestTopics: normAudTags.slice(0, 6) },
    primaryScene: sceneShort,
    shortBase: safeProduct,
    isMagSafe,
    noteType: 'cart',
    recentTitleOpenings,
    negativeKeywords,
  });
  const videoTitles = [
    `${modelShort}配色别乱选！试了3款才懂这种${sp1}有多耐看`,
    `换${modelShort}买壳踩过的3个坑，第2点真的别忽略`,
    `戴了这款${sp1Shell}两周，说点不吹不黑的真实上手感受`,
    `先劝退再分享：${modelShort}这款${sp1Shell}，这1类人别买`,
    `${modelShort}到底裸奔还是戴20块${sp1Shell}？算完老实了`,
  ];

  return normalizeSceneCopyVariant({
    name: `变体 ${letter}`,
    productCard: {
      title: cardTitle,
      fabeSlides,
    },
    graphicNote: {
      title: truncateDouyinTitle(clean(storyDraft.title), 54),
      coverLines: storyDraft.coverLines.slice(0, 2),
      body: storyDraft.body,
      hashtags: storyDraft.hashtags.length ? storyDraft.hashtags : baseTags,
    },
    shortVideo: {
      title: truncateDouyinTitle(clean(videoTitles[(CONTENT_ANGLE_ORDER.indexOf(inferredAngle) + variantIndex) % videoTitles.length]), 54),
      coverLines: storyDraft.coverLines.slice(0, 2),
      script: clean(`[0-3s 钩子开头] ${storyDraft.coverLines[0]}，${storyDraft.coverLines[1]}。\n[3-10s 细节与真话分享] ${storyDraft.body.split('\n')[1] || kocStory}\n[10-15s 坦诚边界与互动] ${storyDraft.body.split('\n').slice(-1)[0] || '左下角同款可以先看看。'}`),
      body: storyDraft.body,
      hashtags: storyDraft.hashtags.length ? storyDraft.hashtags : baseTags,
    },
    engine,
    fallbackReason,
  }, variantIndex);
}

const SCENE_CAMPAIGN_SYSTEM_PROMPT = `你是深谙真实信任转化的抖音/小红书内容电商策略总监。你的核心信条是：「真情流露与生活真实感，是赢得用户信任和下单转化的唯一前提」。
核心逻辑链路：目标人群（audienceTags）→ 该人群当下会主动停下来刷的高热内容选题（topic，内容即定向）→ 真实买家第一人称经历与细腻感受（kocAngle，把卖点藏进真实故事里，让用户产生“我也会遇到”的共鸣）→ 真实有烟火气的居家/酒店日常拍摄环境（scene + visualSetting，彻底去 AI 样板间味）→ 三载体转化文案。

核心硬约束：
1. 【内容即定向】严禁产品说明书式硬广场景（如「通勤挤地铁防滑脱」「放桌面防刮花」）。每个条目必须给出目标人群当下真正在刷的真实选题（topic），例如：「新机刚拿手滑摔机真实经历」「iPhone18 Pro Max 怎么配色最耐看」「本来想裸奔的真实换壳体验」。
2. 【真情流露赢信任（极重要）】文案必须像真人发朋友圈或跟朋友聊天一样克制、真诚、有具体小细节，严禁夸张直播间营销腔（禁止出现「绝绝子、闭眼冲、买它、炸裂、被夸爆、救大命、直接真香、拿捏」等虚假夸张词），严禁 AI 书面模板套话。
3. 【标签化目标人群】audienceTags 输出 6~10 个精准短词标签（不带#），覆盖具体机型词、品类词、人群身份与真实兴趣词，并自然融入文案与话题。
4. 【物理背景彻底去 AI 味（极重要）】scene 与 visualSetting（35~75字）必须描写**普通人真实住的居家卧室/客厅/书桌、真实商务酒店客房、或真实街边咖啡馆**，必须写出真实生活细节（如略带自然褶皱的纯棉床单、实木床头柜/桌面细微木纹、普通乳胶漆白墙与自然阴影、拉了一半的窗帘透进普通白天室内光），**严禁使用任何室内设计 3D 效果图词（严禁写微水泥、洞石、侘寂风、莱姆石、画廊感、大片纯净留白、轻奢美学）**！
5. 【货架商品卡保留 FABE 5 图】商品卡固定产出 5 幕精炼卖点文案（首图 ≤2 行、副图 ≤3 行），真实克制不夸大。
6. 严禁虚构未输入卖点（未提磁吸/MagSafe绝不写磁吸）；严禁广告法违禁词与红线词；只输出合法 JSON，不输出 markdown 代码块或额外解释。`;

export async function planProductScenesAndCopy({
  dshCtx = null,
  profile,
  count = 3,
  userPrompt = '',
  negativeKeywords = [],
  complianceRedlines = [],
  recentTitleOpenings = [],
} = {}) {
  const started = Date.now();
  negativeKeywords = mergeRedlineKeywords(negativeKeywords, complianceRedlines);
  const safeCount = Math.max(1, Math.min(5, Math.round(Number(count) || 3)));
  const spList = resolveSellingPoints(profile);
  const safeProduct = sanitizeText(profile?.shortTitle || profile?.title || '透明手机壳', negativeKeywords).slice(0, 32);
  const isMagSafe = /(磁吸|MagSafe)/i.test(`${safeProduct} ${spList.join(' ')}`);
  const clean = (t) => stripFalseMagText(t, isMagSafe, negativeKeywords);

  const userLockedTags = profile?.audienceProfile?.engine === 'user-edited-tags' && Array.isArray(profile.audienceProfile.audienceTags) && profile.audienceProfile.audienceTags.length > 0
    ? normalizeAudienceTags(profile.audienceProfile.audienceTags, []).map(clean).filter(Boolean)
    : [];
  const baseFallbackAud = buildDeterministicAudienceProfile(profile, spList, negativeKeywords);
  const fallbackAud = userLockedTags.length > 0
    ? normalizeAudienceProfile({
      ...baseFallbackAud,
      audienceTags: userLockedTags,
      coreAudience: userLockedTags.slice(0, 4).join(' · '),
      audienceSummary: userLockedTags.join(' · '),
      interestTopics: userLockedTags.slice(0, 8),
      engine: 'user-edited-tags',
    })
    : baseFallbackAud;

  const modelHint = (fallbackAud.audienceTags && fallbackAud.audienceTags[0]) || '新机';
  const topicTemplates = [
    {
      topic: `${modelHint}手机壳怎么配色不发灰`,
      kocAngle: (sp) => `换了${modelHint}后试了好几款壳，发雾发灰的套上去特别显廉价，这款主打${sp}，自然光下原机色透得干净也不显厚重，刚换机的可以参考下。`,
      bgScene: '真实居家卧室床边自然光随手拍',
    },
    {
      topic: `${modelHint}到手选壳踩坑避雷清单`,
      kocAngle: (sp) => `刚换${modelHint}连买几个壳才总结出3个大坑：硬壳刮边、全包镜片拍夜景炫光、便宜软壳两周发黄，后来只盯紧${sp}和贴合度挑壳才省心。`,
      bgScene: '真实居家书桌靠窗自然光随手拍',
    },
    {
      topic: `${modelHint}手滑摔机与两周真实实测`,
      kocAngle: (sp) => `平时单手刷手机总怕手滑磕边角，这款${formatShellPhrase(sp)}戴了两周没摘，按键回弹利落也不顶膜，镜头边高出一点放桌上踏实多了。`,
      bgScene: '真实商务酒店客房窗边床头随手拍',
    },
    {
      topic: `${modelHint}买壳先劝退再分享的优缺点`,
      kocAngle: (sp) => `不吹不黑先说边界：想要厚重防撞或强磁吸配件的别看，但如果你只想保留原机手感同时靠${sp}护住边角，这款日常用着挺平衡。`,
      bgScene: '真实居家客厅沙发茶几旁随手拍',
    },
    {
      topic: `${modelHint}裸奔买保障还是套轻薄壳帮选`,
      kocAngle: (sp) => `新机到手纠结过直接裸奔还是套壳，算完一次磕碰维修费还是老老实实选了${sp}轻薄款，护机又不丢颜值，你们新机都在用哪种？`,
      bgScene: '真实居家穿衣镜前自然光随手拍',
    },
  ];
  const fbUsedKeys = [];
  const usedTitlesSoFar = [...(Array.isArray(recentTitleOpenings) ? recentTitleOpenings : [])];
  const fallbackScenes = topicTemplates.slice(0, safeCount).map((tpl, idx) => {
    const primarySp = spList[idx % Math.max(1, spList.length)] || '高透防摔';
    const scText = tpl.bgScene;
    const topicText = clean(tpl.topic);
    const kocText = clean(tpl.kocAngle(primarySp));
    const preset = pickHighTasteScenePreset(scText, { slotIndex: idx, excludeKeys: fbUsedKeys });
    fbUsedKeys.push(preset.key);
    const variant = buildDeterministicSceneVariant({
      profile,
      topic: topicText,
      kocAngle: kocText,
      sellingPoint: primarySp,
      scene: scText,
      painPoint: kocText,
      audienceSummary: fallbackAud.audienceSummary,
      audienceTags: fallbackAud.audienceTags,
      variantIndex: 0,
      recentTitleOpenings: usedTitlesSoFar,
      negativeKeywords,
    });
    if (variant?.graphicNote?.title) usedTitlesSoFar.push(variant.graphicNote.title);
    return normalizeSceneImage({
      topic: topicText,
      kocAngle: kocText,
      scene: scText,
      sellingPoint: primarySp,
      painPoint: kocText,
      visualSetting: preset.desc,
      image: '',
      prompt: buildSceneImagePrompt({
        productName: safeProduct,
        scene: scText,
        visualSetting: preset.desc,
        coreAudience: fallbackAud.coreAudience,
        audienceTags: fallbackAud.audienceTags,
        slotIndex: idx,
        negativeKeywords,
      }),
      variants: [variant],
      activeVariantId: variant.id,
    }, idx);
  });

  let engine = 'scene-fabe-rules';
  let fallbackReason = '';

  if (dshCtx) {
    const userMsg = [
      `商品名称：${safeProduct}`,
      `核心卖点：${spList.join('、') || '贴合护机、日常耐用'}`,
      userLockedTags.length > 0 ? `用户已锁定人群标签（必须围绕这群人当下真正在刷的内容选题策划）：${userLockedTags.join('、')}` : '',
      `磁吸约束：${isMagSafe ? '允许提及磁吸' : '严禁出现磁吸/MagSafe'}`,
      userPrompt ? `补充方向：${userPrompt}` : '',
      `避坑禁词与合规红线：${(negativeKeywords || []).join('、') || '无'}`,
      `请输出 JSON：{"audience":{"audienceTags":["机型词","品类词","人群身份","高频兴趣话题词"...共6~10个],"coreAudience":"核心人群≤20字","audienceSummary":"人群标签串联总结≤60字","evidenceMap":[{"sellingPoint":"卖点","whyAudience":"真实代入点"}]},"scenes":[{"topic":"高流量人群内容选题≤24字(如「新机手滑摔机惊魂实录」「新机壳怎么配色最显高级」，严禁写地铁防滑脱等功能场景)","sellingPoint":"本选题要自然植入的1个核心卖点≤16字","kocAngle":"KOC第一人称真实经历/需求唤醒切入≤70字(让用户觉得我也会遇到从而主动想买)","scene":"仅作拍摄背景的真实高级生活空间≤24字","painPoint":"核心痛点/代入点≤48字","visualSetting":"35~75字该拍摄背景的材质与自然光线描述(严禁雷同)","productCard":{"title":"抖店商品标题≤56字符单位","fabeSlides":[{"slotIndex":0,"role":"hook","lines":["第1行","第2行"]},{"slotIndex":1,"role":"F","lines":["第1行","第2行","第3行"]},{"slotIndex":2,"role":"A","lines":["第1行","第2行"]},{"slotIndex":3,"role":"B","lines":["第1行","第2行"]},{"slotIndex":4,"role":"E","lines":["第1行","第2行"]}]},"graphicNote":{"title":"选题感+口语感叹式抖音标题12~24字","coverLines":["封面行1","封面行2"],"body":"35~85字KOC真实经历口语种草描述(1~3句，先共情经历再顺势带卖点)","hashtags":["标签1"]},"shortVideo":{"title":"选题感+口语感叹式视频标题12~24字","coverLines":["封面行1","封面行2"],"script":"12-20s三段口播(选题钩子→KOC真实经历代入→顺势推左下角)","body":"35~85字口语化视频简介","hashtags":["标签1"]}}]}`,
      `要求 scenes 精确输出 ${safeCount} 个不同流量选题（topic）+ 差异化高级拍摄背景（scene）；商品卡首图 ≤ 2 行、副图 ≤ 3 行。`,
    ].filter(Boolean).join('\n');

    const res = await callFastDshModel(dshCtx, {
      system: SCENE_CAMPAIGN_SYSTEM_PROMPT,
      user: userMsg,
      maxTokens: Math.min(3800, 1020 * safeCount + 450),
      timeoutMs: 55000,
    });
    if (res && res.text) {
      try {
        const parsed = extractJsonObject(res.text);
        if (parsed && Array.isArray(parsed.scenes) && parsed.scenes.length > 0) {
          const parsedTags = userLockedTags.length > 0
            ? userLockedTags
            : normalizeAudienceTags(
              Array.isArray(parsed.audience?.audienceTags)
                ? parsed.audience.audienceTags.map(clean).filter(Boolean)
                : fallbackAud.audienceTags,
              fallbackAud.audienceTags,
            );
          const parsedAud = normalizeAudienceProfile({
            coreAudience: clean(parsed.audience?.coreAudience || parsedTags.slice(0, 4).join(' · ') || fallbackAud.coreAudience),
            audienceSummary: clean(parsed.audience?.audienceSummary || parsedTags.join(' · ') || fallbackAud.audienceSummary),
            audienceTags: parsedTags,
            evidenceMap: Array.isArray(parsed.audience?.evidenceMap) && parsed.audience.evidenceMap.length > 0
              ? parsed.audience.evidenceMap.map((e) => ({ sellingPoint: clean(e?.sellingPoint), whyAudience: clean(e?.whyAudience) }))
              : fallbackAud.evidenceMap,
            usageScenes: parsed.scenes.map((s) => clean(s?.scene)).filter(Boolean),
            interestTopics: parsedTags.slice(0, 8),
            sellingPointsHash: computeSellingPointsHash(spList),
            engine: userLockedTags.length > 0 ? 'user-edited-tags' : `dsh-scene-llm (${res.model})`,
          }) || fallbackAud;

          const llmUsedKeys = [];
          const seenVisuals = new Set();
          const builtScenes = parsed.scenes.slice(0, safeCount).map((rawSc, idx) => {
            const scTopic = clean(rawSc?.topic || fallbackScenes[idx]?.topic || rawSc?.scene || `新机选壳选题 ${idx + 1}`).slice(0, 48);
            const scSp = clean(rawSc?.sellingPoint || fallbackScenes[idx]?.sellingPoint || spList[idx % Math.max(1, spList.length)] || '').slice(0, 32);
            const scKoc = clean(rawSc?.kocAngle || rawSc?.painPoint || fallbackScenes[idx]?.kocAngle || '').slice(0, 140);
            const scName = clean(rawSc?.scene || fallbackScenes[idx]?.scene || `实拍背景 ${idx + 1}`).slice(0, 60);
            const scPain = clean(rawSc?.painPoint || scKoc || fallbackScenes[idx]?.painPoint || '').slice(0, 100);
            const rawVis = clean(rawSc?.visualSetting || '').slice(0, 220);
            const preset = pickHighTasteScenePreset(`${scName} ${rawVis}`, { slotIndex: idx, excludeKeys: llmUsedKeys });
            llmUsedKeys.push(preset.key);
            const visualSetting = (rawVis.length >= 16 && !isLegacyCheapScenePrompt(rawVis) && !seenVisuals.has(rawVis))
              ? rawVis
              : preset.desc;
            seenVisuals.add(visualSetting);
            const fbVar = buildDeterministicSceneVariant({
              profile,
              topic: scTopic,
              kocAngle: scKoc,
              sellingPoint: scSp,
              scene: scName,
              painPoint: scPain,
              audienceSummary: parsedAud.audienceSummary,
              audienceTags: parsedAud.audienceTags,
              variantIndex: 0,
              negativeKeywords,
            });
            const rawCard = rawSc?.productCard || {};
            const cleanedSlides = normalizeFabeSlides(
              Array.isArray(rawCard.fabeSlides)
                ? rawCard.fabeSlides.map((sl) => ({
                  ...sl,
                  lines: (Array.isArray(sl?.lines) ? sl.lines : []).map((l) => clean(l)).filter(Boolean),
                }))
                : [],
              fbVar.productCard.fabeSlides,
            ).map((sl, si) => (sl.lines.length > 0 ? sl : fbVar.productCard.fabeSlides[si]));

            const rawNote = rawSc?.graphicNote || {};
            const rawVid = rawSc?.shortVideo || {};
            const mergeHashtags = (rawList, fbList) => {
              const cleaned = Array.isArray(rawList)
                ? rawList.map((h) => clean(h).replace(/^#+|\s+/g, '')).filter(Boolean)
                : [];
              const combined = [...cleaned, ...parsedAud.audienceTags.slice(0, 4).map((t) => t.replace(/\s+/g, '')), ...fbList];
              return combined.filter((h, i, a) => h && a.indexOf(h) === i).slice(0, 10);
            };
            const variant = normalizeSceneCopyVariant({
              name: '变体 A',
              productCard: {
                title: truncateDouyinTitle(clean(rawCard.title || fbVar.productCard.title), 56) || fbVar.productCard.title,
                fabeSlides: cleanedSlides,
              },
              graphicNote: {
                title: truncateDouyinTitle(clean(rawNote.title || fbVar.graphicNote.title), 54) || fbVar.graphicNote.title,
                coverLines: normalizeCopyLines((rawNote.coverLines || []).map(clean), 2, 14).length
                  ? normalizeCopyLines((rawNote.coverLines || []).map(clean), 2, 14)
                  : fbVar.graphicNote.coverLines,
                body: clean(rawNote.body || fbVar.graphicNote.body) || fbVar.graphicNote.body,
                hashtags: mergeHashtags(rawNote.hashtags, fbVar.graphicNote.hashtags),
              },
              shortVideo: {
                title: truncateDouyinTitle(clean(rawVid.title || fbVar.shortVideo.title), 54) || fbVar.shortVideo.title,
                coverLines: normalizeCopyLines((rawVid.coverLines || []).map(clean), 2, 14).length
                  ? normalizeCopyLines((rawVid.coverLines || []).map(clean), 2, 14)
                  : fbVar.shortVideo.coverLines,
                script: clean(rawVid.script || fbVar.shortVideo.script) || fbVar.shortVideo.script,
                body: clean(rawVid.body || fbVar.shortVideo.body) || fbVar.shortVideo.body,
                hashtags: mergeHashtags(rawVid.hashtags, fbVar.shortVideo.hashtags),
              },
              engine: `dsh-scene-llm (${res.model})`,
              fallbackReason: '',
            }, 0);

            return normalizeSceneImage({
              topic: scTopic,
              kocAngle: scKoc,
              sellingPoint: scSp,
              scene: scName,
              painPoint: scPain,
              visualSetting,
              image: '',
              prompt: buildSceneImagePrompt({
                productName: safeProduct,
                scene: scName,
                visualSetting,
                coreAudience: parsedAud.coreAudience,
                audienceTags: parsedAud.audienceTags,
                slotIndex: idx,
                negativeKeywords,
              }),
              variants: [variant],
              activeVariantId: variant.id,
            }, idx);
          });

          return {
            audienceProfile: parsedAud,
            scenes: builtScenes,
            engine: `dsh-scene-llm (${res.model})`,
            fallbackReason: '',
            elapsedMs: Date.now() - started,
          };
        }
        fallbackReason = '模型未返回合法场景文案 JSON';
      } catch (err) {
        fallbackReason = `解析模型 JSON 失败：${String(err?.message || err).slice(0, 100)}`;
      }
    } else {
      fallbackReason = res?.reason || '模型调用返回空';
    }
  }

  return {
    audienceProfile: fallbackAud,
    scenes: fallbackScenes,
    engine,
    fallbackReason,
    elapsedMs: Date.now() - started,
  };
}

export async function generateSceneVariantCopy({
  dshCtx = null,
  profile,
  scene,
  existingVariants = [],
  userPrompt = '',
  negativeKeywords = [],
} = {}) {
  const spList = resolveSellingPoints(profile);
  const safeProduct = sanitizeText(profile?.shortTitle || profile?.title || '透明手机壳', negativeKeywords).slice(0, 32);
  const isMagSafe = /(磁吸|MagSafe)/i.test(`${safeProduct} ${spList.join(' ')}`);
  const clean = (t) => stripFalseMagText(t, isMagSafe, negativeKeywords);
  const audTags = normalizeAudienceTags(profile?.audienceProfile?.audienceTags || buildDeterministicAudienceTags(profile, spList, negativeKeywords), []);
  const nextIdx = Array.isArray(existingVariants) ? existingVariants.length : 0;
  const letter = String.fromCharCode(65 + (nextIdx % 26));
  const fb = buildDeterministicSceneVariant({
    profile,
    scene: scene?.scene || '',
    painPoint: scene?.painPoint || '',
    audienceSummary: profile?.audienceProfile?.audienceSummary || '',
    audienceTags: audTags,
    variantIndex: nextIdx,
    negativeKeywords,
  });

  if (dshCtx) {
    const prevHooks = (existingVariants || [])
      .map((v) => v?.productCard?.fabeSlides?.[0]?.lines?.join(' / '))
      .filter(Boolean);
    const userMsg = [
      `商品名称：${safeProduct}`,
      `核心卖点：${spList.join('、') || '贴合护机、日常耐用'}`,
      audTags.length > 0 ? `目标人群标签（必须自然布局到商品卡、图文、视频文案与话题中）：${audTags.join('、')}` : '',
      `目标场景：${scene?.scene || ''}`,
      `场景痛点：${scene?.painPoint || ''}`,
      `磁吸约束：${isMagSafe ? '允许提及磁吸' : '严禁出现磁吸/MagSafe'}`,
      prevHooks.length ? `已有变体首图角度（本次必须换全新切入角度，不要重复）：${prevHooks.join('；')}` : '',
      userPrompt ? `补充方向：${userPrompt}` : '',
      `请为该场景生成全新 A/B 变体「变体 ${letter}」的 1+1+1 文案，只输出 JSON：{"productCard":{"title":"...","fabeSlides":[{"slotIndex":0,"role":"hook","lines":["行1","行2"]},{"slotIndex":1,"role":"F","lines":["行1","行2","行3"]},{"slotIndex":2,"role":"A","lines":["行1","行2"]},{"slotIndex":3,"role":"B","lines":["行1","行2"]},{"slotIndex":4,"role":"E","lines":["行1","行2"]}]},"graphicNote":{"title":"...","coverLines":["行1","行2"],"body":"...","hashtags":["..."]},"shortVideo":{"title":"...","coverLines":["行1","行2"],"script":"...","body":"...","hashtags":["..."]}}`,
    ].filter(Boolean).join('\n');

    const res = await callFastDshModel(dshCtx, {
      system: SCENE_CAMPAIGN_SYSTEM_PROMPT,
      user: userMsg,
      maxTokens: 1500,
      timeoutMs: 35000,
    });
    if (res && res.text) {
      try {
        const parsed = extractJsonObject(res.text);
        if (parsed && parsed.productCard) {
          const cleanedSlides = normalizeFabeSlides(
            Array.isArray(parsed.productCard.fabeSlides)
              ? parsed.productCard.fabeSlides.map((sl) => ({
                ...sl,
                lines: (Array.isArray(sl?.lines) ? sl.lines : []).map(clean).filter(Boolean),
              }))
              : [],
            fb.productCard.fabeSlides,
          ).map((sl, si) => (sl.lines.length > 0 ? sl : fb.productCard.fabeSlides[si]));

          const rawNote = parsed.graphicNote || {};
          const rawVid = parsed.shortVideo || {};
          return normalizeSceneCopyVariant({
            name: `变体 ${letter}`,
            productCard: {
              title: truncateDouyinTitle(clean(parsed.productCard.title || fb.productCard.title), 56) || fb.productCard.title,
              fabeSlides: cleanedSlides,
            },
            graphicNote: {
              title: truncateDouyinTitle(clean(rawNote.title || fb.graphicNote.title), 54) || fb.graphicNote.title,
              coverLines: normalizeCopyLines((rawNote.coverLines || []).map(clean), 2, 14).length
                ? normalizeCopyLines((rawNote.coverLines || []).map(clean), 2, 14)
                : fb.graphicNote.coverLines,
              body: clean(rawNote.body || fb.graphicNote.body) || fb.graphicNote.body,
              hashtags: Array.isArray(rawNote.hashtags) && rawNote.hashtags.length >= 4
                ? rawNote.hashtags.map((h) => clean(h).replace(/^#+|\s+/g, '')).filter(Boolean)
                : fb.graphicNote.hashtags,
            },
            shortVideo: {
              title: truncateDouyinTitle(clean(rawVid.title || fb.shortVideo.title), 54) || fb.shortVideo.title,
              coverLines: normalizeCopyLines((rawVid.coverLines || []).map(clean), 2, 14).length
                ? normalizeCopyLines((rawVid.coverLines || []).map(clean), 2, 14)
                : fb.shortVideo.coverLines,
              script: clean(rawVid.script || fb.shortVideo.script) || fb.shortVideo.script,
              body: clean(rawVid.body || fb.shortVideo.body) || fb.shortVideo.body,
              hashtags: Array.isArray(rawVid.hashtags) && rawVid.hashtags.length >= 4
                ? rawVid.hashtags.map((h) => clean(h).replace(/^#+|\s+/g, '')).filter(Boolean)
                : fb.shortVideo.hashtags,
            },
            engine: `dsh-scene-llm (${res.model})`,
            fallbackReason: '',
          }, nextIdx);
        }
      } catch { /* fallback below */ }
    }
  }
  return fb;
}

const SCENE_TAG_RULES = [
  {
    re: /咖啡|cafe|coffee|星巴克|拿铁|木桌|圆桌|皮椅|甜品|探店/i,
    spaceType: '咖啡馆',
    defaultName: '咖啡馆原木桌实拍',
    audienceTags: ['新机颜值党', '探店打卡', '质感生活'],
    cameraAngle: '微俯拍',
    lighting: '自然光',
  },
  {
    re: /工位|书桌|办公|电脑|键盘|鼠标|macbook|桌搭|桌面|学习/i,
    spaceType: '工位桌搭',
    defaultName: '工位桌面自然光实拍',
    audienceTags: ['职场白领', '极简桌搭', '办公党'],
    cameraAngle: '微俯拍',
    lighting: '柔和散射光',
  },
  {
    re: /卧室|床|枕头|被子|床头|睡|居家/i,
    spaceType: '居家卧室',
    defaultName: '居家卧室床边实拍',
    audienceTags: ['居家日常', '手滑党', '裸机手感党'],
    cameraAngle: '微俯拍',
    lighting: '自然光',
  },
  {
    re: /客厅|沙发|茶几|地毯|阳台/i,
    spaceType: '居家客厅',
    defaultName: '居家客厅沙发茶几实拍',
    audienceTags: ['居家日常', '实用主义', '新机党'],
    cameraAngle: '微俯拍',
    lighting: '柔和散射光',
  },
  {
    re: /镜|穿搭|ootd|衣帽|玄关|试衣|自拍/i,
    spaceType: '穿衣镜',
    defaultName: '穿衣镜前日常穿搭实拍',
    audienceTags: ['对镜拍', 'OOTD穿搭', '裸机颜值党'],
    cameraAngle: '对镜拍',
    lighting: '自然光',
  },
  {
    re: /车|方向盘|副驾|中控|通勤|驾驶|car/i,
    spaceType: '车内通勤',
    defaultName: '车内中控日常通勤实拍',
    audienceTags: ['通勤开车党', '商务实用', '防摔党'],
    cameraAngle: '微俯拍',
    lighting: '自然光',
  },
  {
    re: /酒店|客房|出差|商务|hotel/i,
    spaceType: '商务酒店',
    defaultName: '商务酒店窗边桌实拍',
    audienceTags: ['商务出差', '极简质感', '新机党'],
    cameraAngle: '微俯拍',
    lighting: '柔和散射光',
  },
  {
    re: /街|户外|公园|商场|散步|室外|阳光|street/i,
    spaceType: '户外街拍',
    defaultName: '户外自然光随手拍',
    audienceTags: ['OOTD穿搭', '户外随手拍', '新机颜值党'],
    cameraAngle: '平视',
    lighting: '自然光',
  },
];

// 实拍场景图自动打标：0-Token 规则优先，可选 DSH LLM 润色（轻任务，不阻塞）
export async function inferSceneLibraryTags({
  filename = '',
  name = '',
  notes = '',
  dshCtx = null,
} = {}) {
  const rawName = String(name || '').trim();
  const baseFile = String(filename || '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  const probe = `${rawName} ${notes} ${baseFile}`;
  const hit = SCENE_TAG_RULES.find((r) => r.re.test(probe));
  const deterministic = {
    name: (rawName && !/^(IMG|DSC|WX|Screenshot|media|upload|photo|PXL|mmexport)[_\-\d\s]*$/i.test(rawName))
      ? rawName.slice(0, 36)
      : (hit ? hit.defaultName : (baseFile && !/^(IMG|DSC|WX|Screenshot|media|upload|photo|PXL|mmexport|scene)[_\-\d\s]*$/i.test(baseFile) ? baseFile.slice(0, 28) : '日常桌面自然光实拍')),
    spaceType: hit ? hit.spaceType : '日常桌面',
    audienceTags: hit ? [...hit.audienceTags] : ['新机党', '日常实拍', '裸机颜值党'],
    cameraAngle: /俯拍/.test(probe) ? '俯拍' : (/平视/.test(probe) ? '平视' : (/对镜|镜前/.test(probe) ? '对镜拍' : (hit ? hit.cameraAngle : '微俯拍'))),
    lighting: /暖光|暖黄|暖室内/.test(probe) ? '暖室内光' : (/冷白|冷光/.test(probe) ? '冷白光' : (/散射|柔和/.test(probe) ? '柔和散射光' : (hit ? hit.lighting : '自然光'))),
    notes: String(notes || '').trim().slice(0, 140),
  };

  if (dshCtx && (rawName || notes)) {
    try {
      const res = await callFastDshModel(dshCtx, {
        system: '你是电商实拍场景资产标注助手。根据输入的场景名称/备注，输出最准确的场景分类与人群标签 JSON，严禁输出 markdown 代码块。',
        user: `场景名：${deterministic.name}\n备注/文件名：${notes || baseFile}\n输出 JSON：{"name":"6~16字自然场景名","spaceType":"咖啡馆|工位桌搭|居家卧室|居家客厅|穿衣镜|车内通勤|商务酒店|户外街拍|日常桌面","audienceTags":["3~4个精准人群短标签"],"cameraAngle":"微俯拍|平视|俯拍|对镜拍","lighting":"自然光|暖室内光|柔和散射光|冷白光"}`,
        maxTokens: 260,
        timeoutMs: 12000,
      });
      if (res && res.text) {
        const parsed = extractJsonObject(res.text);
        if (parsed && typeof parsed === 'object') {
          return {
            name: String(parsed.name || deterministic.name).trim().slice(0, 36),
            spaceType: String(parsed.spaceType || deterministic.spaceType).trim().slice(0, 16),
            audienceTags: Array.isArray(parsed.audienceTags) && parsed.audienceTags.length
              ? parsed.audienceTags.map((x) => String(x || '').replace(/^#+/, '').trim().slice(0, 16)).filter(Boolean).slice(0, 5)
              : deterministic.audienceTags,
            cameraAngle: String(parsed.cameraAngle || deterministic.cameraAngle).trim().slice(0, 16),
            lighting: String(parsed.lighting || deterministic.lighting).trim().slice(0, 16),
            notes: deterministic.notes,
          };
        }
      }
    } catch { /* keep deterministic tags */ }
  }
  return deterministic;
}

// 为目标商品按「实拍优先 > 赛马赢家 > 人群卖点契合 > 视角光线适配 + 空间多样性」智能匹配全店实拍场景库
export function matchRealScenesForProduct({
  sceneLibrary = [],
  profile = null,
  audienceProfile = null,
  count = 3,
} = {}) {
  const valid = (Array.isArray(sceneLibrary) ? sceneLibrary : []).filter((it) => it && it.image && it.assetKind !== 'pain');
  if (valid.length === 0) return [];
  const need = Math.max(1, Math.min(6, Number(count) || 3));
  const spList = resolveSellingPoints(profile);
  const audTags = Array.isArray(audienceProfile?.audienceTags) ? audienceProfile.audienceTags : [];
  const topics = Array.isArray(audienceProfile?.interestTopics) ? audienceProfile.interestTopics : [];
  const prodBlob = `${profile?.title || ''} ${profile?.shortTitle || ''} ${spList.join(' ')} ${audTags.join(' ')} ${topics.join(' ')} ${audienceProfile?.coreAudience || ''}`.toLowerCase();

  const scored = valid.map((item) => {
    let score = 0;
    // 1. 实拍空场景图绝对优先于 AI 文生场景图
    if (item.source === 'real_shot') score += 45;
    // 2. 赛马数据反哺：出单场景 & 高曝光场景强加权
    if (Number(item.orders || 0) > 0) score += 35 + Math.min(25, Number(item.orders) * 5);
    else if (Number(item.exposure || 0) >= 500) score += 16;
    // 3. 人群标签 & 卖点场景语义匹配
    const itemTokens = [item.spaceType, item.name, ...(item.audienceTags || []), item.notes]
      .map((t) => String(t || '').trim().toLowerCase())
      .filter((t) => t.length >= 2);
    for (const tk of itemTokens) {
      if (prodBlob.includes(tk)) score += 12;
      else if (tk.length >= 2 && prodBlob.includes(tk.slice(0, 2))) score += 5;
    }
    // 卖点→空间先验映射
    if (/颜值|酒红|勃艮第|冰川蓝|透黑|透明|原机|配色|极简|晒单/.test(prodBlob) && /车内通勤|咖啡馆|穿衣镜|日常桌面|户外街拍/.test(item.spaceType)) score += 14;
    if (/防摔|气囊|耐摔|全包/.test(prodBlob) && /居家卧室|车内通勤|工位桌搭|日常桌面/.test(item.spaceType)) score += 12;
    if (/磁吸|支架|办公/.test(prodBlob) && /工位桌搭|车内通勤|商务酒店/.test(item.spaceType)) score += 14;
    // 4. 机位与光线自然适配（微俯拍 + 自然光最契合常规手持商品原图）
    if (item.cameraAngle === '微俯拍' || item.cameraAngle === '俯拍') score += 6;
    if (item.lighting === '自然光' || item.lighting === '柔和散射光') score += 6;
    return { item, score };
  });

  scored.sort((a, b) => b.score - a.score || (Number(b.item.orders || 0) - Number(a.item.orders || 0)) || (Number(b.item.exposure || 0) - Number(a.item.exposure || 0)));

  // 优先挑不同 spaceType 保证同商品 3 组场景不撞图；数量不足时再顺延补齐
  const picked = [];
  const usedSpaces = new Set();
  for (const entry of scored) {
    if (picked.length >= need) break;
    if (!usedSpaces.has(entry.item.spaceType)) {
      usedSpaces.add(entry.item.spaceType);
      picked.push(entry.item);
    }
  }
  for (const entry of scored) {
    if (picked.length >= need) break;
    if (!picked.some((p) => p.id === entry.item.id)) picked.push(entry.item);
  }
  return picked;
}

// ── 抖音+小红书高赞爆款方法论：三引擎 14 大母公式（借势榜单合集破权流 + 纯图氛围/PK/凡尔赛大盘流 + 反差吐槽/痛点损失高评流） ────
export const VALUE_FORMULA_META = {
  从夯到拉: {
    key: '从夯到拉',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'tier_list',
    lever: '抖音热梗排行榜（夯/顶级/人上人/NPC/拉完了）+ 借同品类热门款/大牌势能，强争议拉爆评论与收藏',
    visualHammer: '图1本地0积分「从夯到拉」5档分级榜封面（本品真机实拍坐镇夯位）→ 图2~5逐页锐评避雷与本品高光特写',
    copyDirective: '使用 coverStyle="tier_list" 并输出 5 档 tierRows（夯=本品透亮软边/酒红同色壳，顶级=原厂/高阶实用款，人上人=百元大牌溢价款，NPC=厚重气囊/发雾磨砂壳，拉完了=发黄廉价硬壳/全包炫光镜头贴），并在 slidePlan 为前 3~4 页写简短锐评短字（4~10字），正文 25~55 字抛争议邀评论区吵架（「不服来辩，你用的壳排第几？」）',
  },
  配色怎么搭: {
    key: '配色怎么搭',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'douyin_punch',
    lever: '直击新机原色搭配第一搜索刚需（如 18PM 勃艮第红怎么搭壳）+ 4 套方案避雷横评拉满收藏',
    visualHammer: '图1真机上机实拍配居中短字（如「勃艮第红怎么配壳？」）→ 图2~5 逐页展示不同材质/配壳效果与踩坑对比',
    copyDirective: '紧扣目标机型原色（如勃艮第酒红）拆 3~4 种配壳思路（发雾磨砂显脏/厚重黑边吃色/劣质透明发灰 vs 勃艮第微透软边显高级），每页 slidePlan 配 4~10 字锐评短字，结尾问「酒红机主你们现在戴的啥壳？」，正文 30~60 字高干货零广告味',
  },
  跨品好物合集: {
    key: '跨品好物合集',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'douyin_pill',
    lever: '借同人群高消费大牌/品类搜索大池（新能源车主车内好物 / 骑行必备配件 / 苹果全家桶通勤包）破除新号冷启动',
    visualHammer: '图1高氛围真机或场景图配抖音红条（如「新能源车主车内5件必备」/「骑行党必带6件装备」）→ 图2~5 逐页清单拆解并自然植入本品为其中 1 项',
    copyDirective: '明确锁定一个与苹果新机高度重合的高消费场景（新能源车内好物/理想特斯拉SU7、周末骑行配件/捷安特迪卡侬、苹果全家桶通勤包/AirPods+iPad），列 4~5 件真实好物清单（含同人群耳熟能详的品牌/品类词），把本品自然排在第 2 或第 3 位并只提 1 个场景痛点（如卡车载/骑行支架不刮中框），严禁写成单品硬广',
  },
  配件红黑榜: {
    key: '配件红黑榜',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'tier_list',
    lever: '借新机全套配件大搜索池（贴膜/充电头/镜头膜/手机壳 + 闪魔/绿联/安克/原厂）做智商税避雷清单，收藏率极高',
    visualHammer: '图1「新机配件红黑榜 / 从夯到拉」5档榜单封面 → 图2~5 逐项拆解哪些智商税（如炫光镜头膜/硬塑料壳）哪些真必买（含本品软边壳）',
    copyDirective: '以刚买新机花冤枉钱踩坑的真实买手口吻，盘点钢化膜、快充头、镜头膜、手机壳 4 大件谁是智商税谁必买（自然提及绿联/安克/闪魔等常见品类对比维度），把本品作为「手机壳红榜代表」自然带出，结尾催收藏防踩坑',
  },
  真实测评: {
    key: '真实测评',
    funnelTier: '精准种草',
    defaultCoverStyle: 'scrapbook',
    lever: '红鸦「真实体验种草」6 页手账实测法：预期反差开场 + 分点实拍拆解 + 坦诚说 1 个真实小缺点拉爆信任 + 实用建议收口',
    visualHammer: '全套统一 0 积分奶油手账样式（P1 倾斜描边大字+手撕纸带+右下☑双勾选气泡 → P2~P5 云朵特写/双笔刷/圈重点/❶❷步骤胶囊 → P6 坦诚总结便利贴）',
    copyDirective: '使用 coverStyle="scrapbook"，coverLines 写 6~10 字主标 + 8~14 字真实体验副标；正文采用「预期反差开场 → 👀第一眼细节 → ✨核心痛点化解 → 🤏加分小细节 → ⚠️坦诚说1个真实小缺点（绝不硬夸） → 💡实用建议」真人口吻（120~260字）；slidePlan 每页写 10~16 字自然口语批注，搭配 4 层 8~12 个精准标签',
  },
  素颜晒单: {
    key: '素颜晒单',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'clean',
    lever: '小红书 2k~4k 赞验证的零广告感「极简配色晒单 + 留白一句话补工艺」：用极致干净的真机配色实拍+一句大白话卖点留白，逼评论区主动追问厚不厚/防摔吗/留指纹吗/求链接',
    visualHammer: '全套 100% 纯图无字（coverStyle="clean", coverLines=[]），同场景多角度手持连拍（图1~2背面手持配色质感 → 侧边全包按键/拍照键特写 → 拆壳高透背板细节），严禁混入任何痛点丑图或花字贴纸',
    copyDirective: '必须使用 coverStyle="clean" 且 coverLines=[]、slidePlan 全部 overlayCopy=""！标题极简 6~18 字（如「极简主义 冰川蓝」「苹果18勃艮第红搭透黑壳无敌了」「勃艮第酒红色百看不腻诶，太高级了～」），零营销套话；正文极致克制 6~38 字、仅用 1 句大白话随口补 1 个核心结构/质感卖点（如「还是全包拍照键滴」「还是全包软壳！」「软边透明背板的适配度太高了，高透背板完全不泛白」），绝不写长文不推销，把厚薄/指纹/防摔留给评论区自然追问，置顶神评再温和接答与补款',
  },
  颜值氛围: {
    key: '颜值氛围',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'clean',
    lever: '纯图氛围直击（零文字遮挡 + 美甲/车内阳光/对镜拍/原色质感）+ 极短金句吃满搜索与推荐流',
    visualHammer: '本品高颜值上机/手持/美甲/车内/对镜实拍图（严禁在封面上乱糊文字！）',
    copyDirective: '封面纯图无字（coverStyle="clean", coverLines=[]）；标题+正文极致简短真人口语（5~25字，如「美晕」「再说一万次也是勃艮第红颜值的神」「这非常符合我的年少轻狂」），搭配 4~5 个抖音高频搜索大词（#iphone18promax #勃艮第红 #手机壳 #美甲），绝不写导购长文，置顶神评自然承接同款',
  },
  反差吐槽: {
    key: '反差吐槽',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'douyin_punch',
    lever: '连环翻车反转（原机貌美 vs 劣质壳发灰显丑 → 换回透亮真色救回颜值）+ 高共鸣暴躁吐槽拉满评论',
    visualHammer: '3~4 幕连环翻页对比：图1原机/痛点 → 图2翻车吐槽 → 图3~4本品高清透亮实拍反转，逐图配 4~8 字抖音原生居中白字黑边短字',
    copyDirective: '使用 coverStyle="douyin_punch"（抖音原生居中白字粗黑边短字，如「貌美原皮」→「这是什么东西啊！」→「换回真酒红才顺眼」），标题与正文用真实暴躁活人口语吐槽买错发灰丑壳/厚重硬壳（15~45字），严禁科普说明书腔，置顶神评自然引出不发灰同款',
  },
  多色PK: {
    key: '多色PK',
    funnelTier: '精准种草',
    defaultCoverStyle: 'clean',
    lever: '选择互动投票（二选一 / 全颜色同框你选哪一个）零门槛撬动评论区站队与收藏',
    visualHammer: '干净多图/多角度/多配色上机实拍（严禁糊满广告大字，让原机与壳色本身当主角）',
    copyDirective: '封面优先纯图无字（coverStyle="clean", coverLines=[]）；标题直接抛互动投票（如「二选一！勃艮第红配透壳还是裸奔」「18PM勃艮第红配壳实拍，你选哪一个？」），正文 ≤35 字轻描 1~2 个手感/透度细节并催评论投票，置顶神评接下单',
  },
  凡尔赛反转: {
    key: '凡尔赛反转',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'clean',
    lever: '一本正经反差幽默 / 晒新机身份热梗（“讨厌炫耀→对了这是新壳”“刚买还不会用”“生日礼物”）零硬广骗点击与玩梗评论',
    visualHammer: '对镜拍/苹果手提袋开箱/日常手持实拍（纯图无字 clean 或 1 行抖音原生红条 douyin_pill）',
    copyDirective: '用自嘲反转或轻身份梗开场（如「真的很讨厌买了手机就到处炫耀的人，我觉得能打电话就行了，对了这是我刚买的18pm壳」「这18pm怎么用啊」），正文 10~42 字零推销感，封面纯图或 1 行短红条，让画面自然露出本品实拍、置顶神评接同款',
  },
  贬值账单: {
    key: '贬值账单',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'xhs_note',
    lever: '损失厌恶 + 价格锚点（几十元壳对冲几百元折损）',
    visualHammer: '二手回收估价落差 / 边框划痕特写（前1~2张痛点损失图→软边解法）',
    copyDirective: '必须算出具体经济账（如以旧换新因边框一条小划痕少卖500~800元），用几十元换壳成本对比大几百贬值损失，触发收藏与高意图转化',
  },
  脆皮槽点: {
    key: '脆皮槽点',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'douyin_punch',
    lever: '借大盘新机流量 + 共同硬件焦虑',
    visualHammer: '新机脆皮部位特写（中框漆面 / 拍照键 / 凸起大镜头）或损失实拍',
    copyDirective: '从全体新机主共鸣的硬件脆皮槽点切入（边框易掉漆、拍照键裸露磕坏、大镜头平放磨花），正文 0 推销克制吐槽，用置顶神评软收割',
  },
  血泪惨状: {
    key: '血泪惨状',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'douyin_punch',
    lever: '真实踩坑经历 + 恐怖诉求',
    visualHammer: '连续多张硬壳磨掉漆、边角磨损、摔变形惨状实拍图（前1~2张痛点损失图→软边解法）',
    copyDirective: '以第一人称讲述套错硬壳/廉价壳后拆壳发现边角磨损掉漆或边框摔变形的真实惨痛经历，激发评论区晒惨状与避坑共鸣',
  },
  灾祸分级: {
    key: '灾祸分级',
    funnelTier: '精准种草',
    defaultCoverStyle: 'xhs_note',
    lever: '认知降维（把抽象防护变成可视化 1~5 级段位）',
    visualHammer: '1~5 级日常意外场景/痛点图 + 软边结构防护特写对照',
    copyDirective: '把不同手机壳的防护力拆成 1~5 级日常灾祸（1级桌面磨镜头/2级硬壳刮边框/3级桌角磕碰/4级掏兜滑落/5级下车砸水泥），结尾抛「你的壳能扛几级？」撬动评论收藏',
  },
  左右对照: {
    key: '左右对照',
    funnelTier: '精准种草',
    defaultCoverStyle: 'douyin_punch',
    lever: '对比效应（零思考成本一眼看清差距）',
    visualHammer: '对比实拍/磨损痛点图 vs 软边一年如新/配色实拍对比',
    copyDirective: '做硬核直观对比（有无划痕二手报价差 / 硬壳刮花 vs 软边完好 / 戴错壳发灰 vs 透亮显白），用直观落差让用户 1 秒看清产品价值',
  },
  生活微剧场: {
    key: '生活微剧场',
    funnelTier: '大盘破圈',
    defaultCoverStyle: 'douyin_punch',
    lever: '高频生活瞬间沉浸代入 + 场景给平台喂精准人群信号',
    visualHammer: '吃饭/通勤/下车/办公高频生活实拍场景 + 痛点/手持实拍',
    copyDirective: '把卖点藏进一个极其具体的日常瞬间（吃个饭手滑磕桌角 / 下车滑出兜 / 朋友看新机配色），先还原真实惊魂或反转，再用生活场景喂给平台精准人群信号',
  },
};

export const VALUE_FORMULA_KEYS = Object.keys(VALUE_FORMULA_META);

const VIRAL_TOPIC_SYSTEM_PROMPT = `你是抖音搜索 + 小红书 10W+ 真实爆款图文操盘手，深谙「卖点 4 阶跃迁 + 五步带货闭环（吸睛→桥梁→塑价值→建信任→引购买）」与**抖音冷启动破权三引擎（借势榜单合集破权流 × 纯图颜值/PK/凡尔赛大盘流 × 反差吐槽/痛点损失高评流）**。

【一、抖音实证铁律：账号权重低时靠「借势 + 信息密度 + 评论诱饵」破 100 倍曝光！】
1. **封面视觉策略按题材分级（绝不盲目往所有图上糊字！）**：
   - **\`tier_list\`（0 积分本地「从夯到拉」5档分级榜封面 · 适合「从夯到拉 / 配件红黑榜」）**：自动输出 5 档 \`tierRows\`（\`夯 / 顶级 / 人上人 / NPC / 拉完了\`），把本品核心卖点放进「夯」位，同品类/大牌/踩坑款分列其余 4 档，自带高争议高收藏！
   - **\`clean\`（纯图无字 · 适合「素颜晒单 / 颜值氛围 / 多色PK / 凡尔赛反转」）**：小红书 2k~4k 赞与抖音 1万~19万赞实拍爆款 80% 封面零文字！实拍本身够美/配色够高级时，\`coverStyle: "clean"\` 且 \`coverLines: []\`、\`slidePlan\` 全部 \`overlayCopy: ""\`，严禁糊字遮挡原机质感！
   - **\`douyin_punch\`（抖音原生居中白字黑边短字 · 适合「配色怎么搭 / 反差吐槽 / 脆皮槽点 / 血泪惨状 / 左右对照 / 生活微剧场」）**：4~10 字极简居中暴躁/锐评/惊魂短字（如「貌美原皮」→「这是什么东西啊！」→「换回真酒红才顺眼」，或「18pm首摔！！！」「勃艮第红怎么配壳？」），支持在 \`slidePlan\` 给前 2~4 张图分别写逐图短字制造翻页信息密度！
   - **\`douyin_pill\`（抖音原生红条贴纸 · 适合「跨品好物合集 / 身份悬念梗」）**：单行 6~12 字高点击合集头标（如「新能源车主车内5件必备」「骑行党必带6件装备」「给新机挑的第3个壳」）。
   - **\`scrapbook\`（0 积分奶油手账整套样式 · 适合「实拍开箱评测 / 配色怎么搭 / 跨品好物合集 / 卖点逐张细品」）**：全套统一奶油黄高光+手写圆体风格，P1 倾斜大字+荧光黄条+弯箭头，P2~P5 自动按页轮换云朵指向气泡/留白手写批注/柔白标签/双胶囊标注，尾页自动贴和纸胶带便利贴清单（3条 ✓）+ 云朵总结！选用时请在 \`slidePlan\` 为每页写 10~18 字自然口语批注。
   - **\`xhs_note\`（醒图顶部双行手写 · 适合「贬值账单 / 灾祸分级」估价对比与干货类）**：6~12 字口语主标 + 情绪副标（严禁四字死板词组）。
2. **封面大字 vs 图文标题「一抛一接」绝不复读**（有封面字时）：
   - 封面只抛情绪/反差/榜单钩子（如「18pm首摔！！！ / 心痛到无法呼吸～」「这是什么东西啊！」「透明手机壳从夯到拉」），标题接住情绪自然拐到手机壳或互动争议（如「再也不用硬壳了……」「买过6款踩坑总结，不服评论区来辩！」）。
3. **正文极致克制简短且有信息价值，严禁 AI 导购八股文与品牌官号 Slogan 腔**：
   - 「从夯到拉 / 配色怎么搭 / 跨品好物合集 / 配件红黑榜」：**35~95 字**高密度锐评清单或同人群合集（**自然借势同人群高搜索大牌/品类词**如理想/特斯拉/SU7/捷安特/绿联/安克/闪魔/AirPods/iPad mini，把本品作为榜单「夯位」或合集 4~5 件里的其中 1 件自然植入，结尾抛争议问句撬动评论区站队！）；
   - 「素颜晒单」：**6~38 字**极致留白一句话晒单（仅随口补 1 个核心工艺/材质卖点如「还是全包拍照键滴」「还是全包软壳！」「软边透明背板适配度太高了，高透背板完全不泛白」，标题用「极简主义 冰川蓝」「苹果18勃艮第红搭透黑壳无敌了」「勃艮第酒红色百看不腻诶，太高级了～」这种 6~18 字零广告感短标，靠留白让评论区主动追问厚不厚/防摔吗/求链接！）；
   - 「颜值氛围 / 多色PK / 凡尔赛反转」：**5~35 字**极简活人一句话/金句/反转梗 + **必须自带 1 个评论诱饵**（站队二选一 / 装傻提问 / 自嘲反转），**绝对禁用品牌广告 Slogan 腔**（严禁「不需要滤镜」「自己会发光」「低调但很会」「软甲叠满」「奉劝姐妹们」「裸机一时爽」）；
   - 「反差吐槽 / 痛点损失」：**25~65 字**真实暴躁吐槽/生活惊魂（仅「贬值账单」自然算账）；
   - 禁止看图说话腔（严禁“二手平台这个对比图…”“看这张图…”）与廉价过时梗（严禁“香菇难受”“绝绝子”）。
4. **4 层精准标签矩阵（严格 8~12 个，全覆盖人货场，吃满搜索+推荐双流！）**：
   - **第 1 层 · 机型关键词（3~5 个，覆盖同代全系列高频缩写）**：如 \`苹果18\` \`苹果18p\` \`苹果18pm\` \`苹果18promax\`（主型号放前，严禁跨代串号如把 18 写成 15）；
   - **第 2 层 · 颜色关键词（2~3 个）**：紧扣真机/壳色真实配色，如 \`勃艮第酒红色\` \`冰川蓝\` \`透黑\` \`苹果18颜色\`；
   - **第 3 层 · 品类/工艺精准搜索词（2~3 个）**：直击高意图买单搜索，如 \`iphone18透明手机壳\` \`全包按键手机壳\` \`苹果18手机壳推荐\` \`软边硬背手机壳\`；
   - **第 4 层 · 风格/人群引流泛词（1~2 个）**：如 \`极简手机壳\` \`高级感手机壳\` \`从夯到拉\`（严禁 \`#好物分享\` \`#数码配件\` \`#实用好物\` 等低质泛词）。
5. **真人置顶神评（12~34字，置顶神评严禁复读痛点，严禁机器人斜杠！）**：
   - 正文负责吃自然流量，置顶评论像活人随手补一句真话承接转化（如「夯位那个酒红全软壳好多人问，不发灰还软边不刮框🥹」），**绝对禁止出现「左下角/搜同款」斜杠套话！**

【二、三引擎 14 大母公式（无指定方向时 4 条必须跨引擎混搭，至少 2 条来自「借势破权引擎」！）】
▶ 引擎 S · 借势榜单 & 跨品合集破权（冷启动最强引擎，优先占 2 条！）：
  1. 「从夯到拉」[大盘破圈]：\`coverStyle: "tier_list"\`，5 档锐评排行榜（透明手机壳从夯到拉 / 勃艮第红配壳从夯到拉），输出 5 行 \`tierRows\` + 逐页短字，强争议拉爆评论收藏；
  2. 「配色怎么搭」[大盘破圈]：\`coverStyle: "douyin_punch"\`，专攻新机原色搭配指南（如 18PM 勃艮第红手机壳怎么搭？4 种风格避雷），吃满精准搜索长尾；
  3. 「跨品好物合集」[大盘破圈]：\`coverStyle: "douyin_pill"\`，借同人群高消费大牌/品类势能（新能源车主车内5件必备 / 骑行党必备6件配件 / 苹果全家桶通勤包），将本品自然植入为清单中 1 项；
  4. 「配件红黑榜」[大盘破圈]：\`coverStyle: "tier_list"\`，新机必买 vs 智商税 4 件套（贴膜/充电头/镜头膜/手机壳），借大牌搜索词拉满收藏；
▶ 引擎 A · 纯图晒单 & 互动破流（**全套 100% 纯图无字 \`coverStyle: "clean"\`，封面必须选装有真机的「上机实拍」图，严禁拿空壳或痛点丑图当封面！**）：
  5. 「素颜晒单」[大盘破圈]：纯图无字 + 6~18字配色美学极简标题（如「极简主义 冰川蓝」「苹果18勃艮第红搭透黑壳无敌了」）+ 6~38字一句随口补工艺（如「还是全包拍照键滴」「还是全包软壳！」），留白激发评论区狂问厚薄/指纹/链接；
  6. 「颜值氛围」[大盘破圈]：纯图无字 + 5~22字情绪金句 + 跨界标签；
  7. 「多色PK」[精准种草]：纯图无字 + 二选一/你选哪一个投票问句；
  8. 「凡尔赛反转」[大盘破圈]：自嘲/晒新机反差幽默（“讨厌炫耀→对了这是我刚买的壳”）；
  9. 「真实测评」[精准种草]：\`coverStyle: "scrapbook"\`，红鸦同款 6 页真实体验种草（预期反差开场 + 👀/✨/🤏 分点实测 + ⚠️ 坦诚说 1 个真实小缺点 + 💡 实用建议 + 0 积分整套手账排版）；
▶ 引擎 B · 连环吐槽 & 痛点转化（\`coverStyle: "douyin_punch" | "xhs_note"\`）：
  8. 「反差吐槽」[大盘破圈]：3~4 幕翻页反差（貌美原皮 → 买错发灰丑壳暴躁吐槽 → 换回透亮真酒红）；
  9. 「贬值账单」[大盘破圈] / 10. 「脆皮槽点」 / 11. 「血泪惨状」 / 12. 「灾祸分级」 / 13. 「左右对照」 / 14. 「生活微剧场」。

【三、上线前 3 秒自检硬约束】
1. 禁词红线：严禁商家腔（适用苹果/适用iPhone/保护套/好物分享/实用好物/数码配件/高弹TPU/采用XX工艺/手滑党救星）、严禁廉价过时梗（香菇难受/蓝瘦香菇/绝绝子/yyds）、严禁机器人斜杠（左下角/搜同款）与广告法极限词；
2. 禁止看图说话腔：严禁“二手平台这个对比图…”“看这张图…”等机械开头；
3. 必露本品硬锁：innerAssetIds 必须至少选 2 张 M/S 开头的本品实拍图（1 张结构/细节图 + 1 张上机/配色实拍图），sellingPoint 直接取自商品真实卖点词；
4. 极简思考铁律：不要展开冗长推演或反复自检，直接快速构思并立即输出紧凑合法 JSON，不要任何解释、不要 Markdown 代码块。`;

const VIRAL_COPY_SYSTEM_PROMPT = `你是抖音搜索 + 小红书 10W+ 真人感带货文案专家，严格遵守「卖点 4 阶跃迁 + 五步带货闭环 + 封面抛情绪×标题接手机壳的双簧接力 + 抖音借势榜单/合集/纯图多模式」。

【最高写作铁律：先给高信息价值或强情绪，再自然带货！】
1. **封面视觉策略（coverStyle）精准匹配题材**：
   - **\`tier_list\`（从夯到拉 5 档榜封面）**：「从夯到拉 / 配件红黑榜」必输出 5 行 \`tierRows\`（\`夯 / 顶级 / 人上人 / NPC / 拉完了\`）并把本品核心卖点放进「夯」位；
   - **\`clean\`（纯图无字）**：「素颜晒单 / 颜值氛围 / 多色PK / 凡尔赛反转」严禁往好看实拍图上乱糊字，\`coverStyle: "clean"\` 且 \`coverLines: []\`、\`slidePlan\` 全部 \`overlayCopy: ""\`；
   - **\`douyin_punch\`（抖音居中白字黑边）**：「配色怎么搭 / 反差吐槽 / 脆皮槽点 / 血泪惨状 / 左右对照 / 生活微剧场」用 4~10 字居中锐评/情绪短字（如「貌美原皮」「这是什么东西啊！」「18pm首摔！！！」），并在 \`slidePlan\` 为前 2~4 张配逐图翻页短字；
   - **\`douyin_pill\`（抖音原生红条）**：「跨品好物合集 / 身份悬念梗」用单行 6~12 字短标（如「新能源车主车内5件必备」「骑行党必备6件配件」）；
   - **\`xhs_note\`（醒图顶部双行）**：「贬值账单 / 灾祸分级」用 6~12 字口语主标 + 情绪副标（严禁四字死板词组）。
2. **有封面字时，封面大字 vs 图文标题「一抛一接」绝不复读**：
   - 封面演情绪/榜单钩子（例：「18pm首摔！！！ / 心痛到无法呼吸～」「透明手机壳从夯到拉」），标题自然拐到手机壳或互动争议（例：「再也不用硬壳了……」「买过6款踩坑总结，不服来辩！」）。
3. **正文短、真、有呼吸感，严禁 AI 导购八股文与品牌 Slogan 腔**：
   - 榜单/搭配/跨品合集类：**35~95 字**高密度锐评清单或同人群合集（自然借势同人群高搜索品牌/品类词，把本品作为榜单「夯位」或合集 1 项自然植入，结尾抛投票/争议问句）；
   - 素颜晒单类：**6~38 字**极简一句实拍补工艺（例：「还是全包拍照键滴」「还是全包软壳！」「高透背板完全不泛白，太高级了」），标题 6~18 字极简配色感（例：「极简主义 冰川蓝」「苹果18勃艮第红搭透黑壳无敌了」），刻意留白激发评论区主动追问厚薄/指纹/防摔/链接；
   - 纯图氛围/PK/凡尔赛类：**5~35 字**极短金句/反转/投票，必须自带评论诱饵，**绝对禁用**「不需要滤镜」「自己会发光」「低调但很会」「软甲叠满」「奉劝姐妹们」「裸机一时爽」等广告腔；
   - 反差吐槽/痛点损失类：**25~65 字**活人短句（仅贬值/回收类自然算账，其余让后 2~3 张本品实拍图自己证明质感）；
   - 禁止看图说话腔（严禁“这个估价对比图…”“上面这张图…”）与廉价过时梗（严禁“香菇难受”“绝绝子”）。
4. **图文必须露出本品实拍**：整组图文必须包含 ≥2 张本品 M/S 实拍（结构细节 + 上机颜值），眼见为实建信任。
5. **置顶神评（12~34字，置顶神评严禁复读痛点，严禁斜杠套话！）**：
   - 像作者自己在评论区随手补一句真话（例：「夯位那个透亮酒红软壳不发灰还护中框，问的人太多了🥹」）；
   - **绝对禁止出现「左下角/搜同款」这种机器人斜杠！**

【通用硬约束】
1. 话题标签（hashtags）：严格 **8~12 个 4 层精准标签矩阵**——第1层机型全系列(3~5个，如 苹果18/苹果18p/苹果18pm/苹果18promax) + 第2层颜色词(2~3个，如 勃艮第酒红色/冰川蓝/苹果18颜色) + 第3层品类工艺精准搜索词(2~3个，如 iphone18透明手机壳/全包按键手机壳/苹果18手机壳推荐/软边硬背手机壳) + 第4层风格引流泛词(1~2个，如 极简手机壳/高级感手机壳)，严禁 #好物分享 #数码配件 #实用好物。
2. 看后搜词（afterSearchKeywords）：2~3 个 ≤12 字真实搜索长尾词（至少含 1 个带机型+颜色/卖点的词，如「18pm勃艮第红软壳」）。
3. 严禁货架词、广告法违禁词（第一/最/万能等）、违反磁吸事实约束，严禁与近 7 天已有标题雷同。
4. 只输出严格合法的 JSON，不要任何解释、不要 Markdown 代码块。`;

export function buildDefaultTierRows({ topic = '', angleTag = '', sellingPoint = '', colorHint = '' } = {}) {
  const colorLabel = String(colorHint || '勃艮第红').slice(0, 8);
  const spLabel = String(sellingPoint || '全包软边').slice(0, 8);
  if (/配件|红黑榜|贴膜|充电/.test(`${topic} ${angleTag}`)) {
    return [
      { rank: '夯', label: `${colorLabel}${spLabel}壳`, sub: '透原色还不刮边框', highlight: true },
      { rank: '顶级', label: 'AR 防反光钢化膜', sub: '贴合清晰不顶壳', highlight: false },
      { rank: '人上人', label: '35W 氮化镓快充', sub: '小巧不发烫', highlight: false },
      { rank: 'NPC', label: '百元大牌厚重壳', sub: '溢价高还压手', highlight: false },
      { rank: '拉完了', label: '廉价全包镜头贴', sub: '夜拍必炫光废片', highlight: false },
    ];
  }
  return [
    { rank: '夯', label: `高透${spLabel}壳`, sub: `透出${colorLabel}还不刮框`, highlight: true },
    { rank: '顶级', label: '原厂硅胶/织物壳', sub: '手感稳但价格偏贵', highlight: false },
    { rank: '人上人', label: '潮流大牌印花壳', sub: '好看但厚重溢价高', highlight: false },
    { rank: 'NPC', label: '发雾磨砂半透壳', sub: '遮原机色显灰脏', highlight: false },
    { rank: '拉完了', label: '9.9 发黄硬塑料壳', sub: '难拆装还刮花中框', highlight: false },
  ];
}

export function alignModelHashtags(tags = [], phoneModel = '', maxCount = 5) {
  const m = String(phoneModel || '').trim().toLowerCase().replace(/\s+/g, '');
  let exactTag = '';
  if (m) {
    const numMatch = m.match(/(\d{2})/);
    const gen = numMatch ? numMatch[1] : '';
    if (gen && /iphone|苹果/.test(m)) {
      if (/promax|pm/.test(m)) exactTag = `iphone${gen}promax`;
      else if (/pro/.test(m)) exactTag = `iphone${gen}pro`;
      else if (/plus/.test(m)) exactTag = `iphone${gen}plus`;
      else if (/air/.test(m)) exactTag = `iphone${gen}air`;
      else exactTag = `iphone${gen}`;
    }
  }
  const seen = new Set();
  const out = [];
  for (const raw of (Array.isArray(tags) ? tags : [])) {
    let t = String(raw || '').replace(/^#+/, '').trim();
    if (!t) continue;
    const low = t.toLowerCase().replace(/\s+/g, '');
    if (exactTag && /^(?:iphone|苹果)\d{2}(?:promax|pro|plus|air|pm)?$/.test(low)) {
      t = exactTag;
    }
    const key = t.toLowerCase().replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= maxCount) break;
  }
  return out;
}

const LOW_QUALITY_HASHTAG_RE = /^(?:好物分享|数码配件|实用好物|种草好物|好物推荐|必买好物|居家好物|宝藏好物)$/;

// 4 层精准人货场标签矩阵规范化引擎（0-Token 保障 8~12 个：第1层机型3~5 + 第2层颜色2~3 + 第3层品类工艺2~3 + 第4层风格泛词1~2）
export function buildLayeredNoteHashtags({
  tags = [],
  phoneModel = '',
  colorHints = [],
  sellingPoints = [],
  title = '',
  body = '',
  angleTag = '',
  isMagSafe = false,
  negativeKeywords = [],
  minCount = 8,
  maxCount = 12,
} = {}) {
  const safeMin = Math.max(4, Math.min(12, Number(minCount) || 8));
  const safeMax = Math.max(safeMin, Math.min(12, Number(maxCount) || 12));
  const negList = (Array.isArray(negativeKeywords) ? negativeKeywords : [])
    .map((w) => String(w || '').trim().toLowerCase())
    .filter(Boolean);
  const probe = `${phoneModel} ${title} ${body} ${(Array.isArray(sellingPoints) ? sellingPoints.join(' ') : '')} ${(Array.isArray(colorHints) ? colorHints.join(' ') : '')}`;
  const modelBlob = String(phoneModel || title || '').toLowerCase().replace(/\s+/g, '');
  const genMatch = modelBlob.match(/(?:iphone|苹果)\s*(\d{2})/) || probe.toLowerCase().match(/(?:iphone|苹果)\s*(\d{2})/);
  const gen = genMatch ? genMatch[1] : '';

  const isCleanTag = (raw) => {
    const t = String(raw || '').replace(/^#+/, '').trim().slice(0, 20);
    if (!t || t.length < 2) return '';
    if (LOW_QUALITY_HASHTAG_RE.test(t)) return '';
    if (!isMagSafe && /磁吸|magsafe/i.test(t)) return '';
    const low = t.toLowerCase();
    if (negList.some((nw) => nw && low.includes(nw))) return '';
    // 禁止跨代串号（例如 18 系列严禁混入 15/16/17 型号标签）
    if (gen) {
      const otherGen = low.match(/(?:iphone|苹果)(\d{2})/);
      if (otherGen && otherGen[1] && otherGen[1] !== gen) return '';
    }
    return t;
  };

  // 第 1 层候选：同代全系列机型词（3~5 个）
  const modelPool = [];
  if (gen) {
    const isPm = /promax|pm/.test(modelBlob);
    const isPro = /pro/.test(modelBlob) && !isPm;
    if (isPm) {
      modelPool.push(`苹果${gen}`, `苹果${gen}p`, `苹果${gen}pm`, `苹果${gen}promax`, `iphone${gen}promax`);
    } else if (isPro) {
      modelPool.push(`苹果${gen}`, `苹果${gen}p`, `苹果${gen}pro`, `苹果${gen}pm`, `iphone${gen}pro`);
    } else {
      modelPool.push(`苹果${gen}`, `苹果${gen}p`, `苹果${gen}pm`, `苹果${gen}promax`, `iphone${gen}`);
    }
  } else if (phoneModel) {
    modelPool.push(String(phoneModel).replace(/\s+/g, '').slice(0, 16), '苹果手机');
  }

  // 第 2 层候选：颜色关键词（2~3 个）
  const colorPool = [];
  const knownColors = [
    ['勃艮第酒红色', /勃艮第|酒红/],
    ['酒红色', /酒红|勃艮第/],
    ['冰川蓝', /冰川蓝/],
    ['樱桃红', /樱桃红/],
    ['透黑', /透黑|烟熏黑/],
    ['远峰蓝', /远峰蓝/],
    ['沙漠钛', /沙漠钛|沙漠金/],
    ['原色钛', /原色钛|原钛/],
    ['樱花粉', /樱花粉|粉色/],
    ['奶白', /奶白|星光白/],
    ['暗夜紫', /暗夜紫|深紫/],
  ];
  for (const ch of (Array.isArray(colorHints) ? colorHints : [])) {
    const c = String(ch || '').trim();
    if (c.length >= 2 && c.length <= 10) colorPool.push(c);
  }
  for (const [label, re] of knownColors) {
    if (re.test(probe)) colorPool.push(label);
  }
  if (gen && colorPool.length > 0) {
    colorPool.push(`苹果${gen}颜色`);
  }

  // 第 3 层候选：品类与工艺精准搜索词（2~3 个）
  const categoryPool = [];
  if (gen) {
    if (/透明|高透|清透|不泛白|透黑/.test(probe)) categoryPool.push(`iphone${gen}透明手机壳`);
    if (/全包|按键|拍照键|相机键/.test(probe)) categoryPool.push('全包按键手机壳');
    if (/软边|硬背|软壳|tpu/i.test(probe)) categoryPool.push('软边硬背手机壳');
    if (isMagSafe && /磁吸|magsafe/i.test(probe)) categoryPool.push(`iphone${gen}磁吸手机壳`);
    categoryPool.push(`苹果${gen}手机壳推荐`, `iphone${gen}手机壳`);
  } else {
    if (/透明|高透|清透/.test(probe)) categoryPool.push('透明手机壳');
    if (/全包|按键|拍照键/.test(probe)) categoryPool.push('全包按键手机壳');
    if (/软边|硬背|软壳/.test(probe)) categoryPool.push('软边硬背手机壳');
    categoryPool.push('手机壳推荐');
  }

  // 第 4 层候选：风格与引流泛词（1~2 个）
  const stylePool = [];
  if (/从夯到拉/.test(`${angleTag} ${title}`)) stylePool.push('从夯到拉');
  if (/红黑榜/.test(`${angleTag} ${title}`)) stylePool.push('配件红黑榜');
  if (/极简|素颜|裸机|清透/.test(`${angleTag} ${probe}`)) stylePool.push('极简手机壳');
  stylePool.push('高级感手机壳', '极简手机壳', '高颜值手机壳');

  const seen = new Set();
  const out = [];
  const pushTag = (raw) => {
    const t = isCleanTag(raw);
    if (!t) return false;
    const key = t.toLowerCase().replace(/\s+/g, '');
    if (seen.has(key)) return false;
    seen.add(key);
    out.push(t);
    return true;
  };

  // 先保留大模型产出的合规精准标签（按 4 层结构统计覆盖度）
  const cleanedInput = [];
  for (const raw of (Array.isArray(tags) ? tags : [])) {
    const t = isCleanTag(raw);
    if (!t) continue;
    const key = t.toLowerCase().replace(/\s+/g, '');
    if (cleanedInput.some((x) => x.toLowerCase().replace(/\s+/g, '') === key)) continue;
    cleanedInput.push(t);
  }

  const isModelTag = (t) => /^(?:iphone|苹果)\d{2}(?:promax|pro|plus|air|pm|p|max)?$/i.test(t.replace(/\s+/g, ''));
  const isColorTag = (t) => /红|蓝|黑|白|粉|紫|绿|金|银|灰|钛|颜色/.test(t) && !/手机壳|保护壳/.test(t);
  const isStyleTag = (t) => /极简|高级感|高颜值|氛围|从夯到拉|红黑榜|穿搭|美甲|分享/.test(t);
  const isCategoryTag = (t) => /手机壳|全包|软边|硬背|透明|防摔|磁吸|按键|推荐/.test(t) && !isStyleTag(t);

  const l1 = cleanedInput.filter(isModelTag);
  const l2 = cleanedInput.filter((t) => !isModelTag(t) && isColorTag(t));
  const l3 = cleanedInput.filter((t) => !isModelTag(t) && !isColorTag(t) && isCategoryTag(t));
  const l4 = cleanedInput.filter((t) => !isModelTag(t) && !isColorTag(t) && !isCategoryTag(t) && isStyleTag(t));
  const other = cleanedInput.filter((t) => !l1.includes(t) && !l2.includes(t) && !l3.includes(t) && !l4.includes(t));

  // 按 4 层配额合并（第1层 3~5、第2层 2~3、第3层 2~3、第4层 1~2）
  const addLayer = (existing, pool, minL, maxL) => {
    let cnt = 0;
    for (const t of existing) {
      if (cnt >= maxL || out.length >= safeMax) break;
      if (pushTag(t)) cnt += 1;
    }
    for (const t of pool) {
      if (cnt >= minL || out.length >= safeMax) break;
      if (pushTag(t)) cnt += 1;
    }
  };

  addLayer(l1, modelPool, 3, 5);
  addLayer(l2, colorPool, 2, 3);
  addLayer(l3, categoryPool, 2, 3);
  addLayer(l4, stylePool, 1, 2);

  // 追加大模型其余有效长尾词，若总数仍不足 safeMin 则顺延补齐至 safeMin
  for (const t of other) {
    if (out.length >= safeMax) break;
    pushTag(t);
  }
  const allFallback = [...modelPool, ...colorPool, ...categoryPool, ...stylePool];
  for (const t of allFallback) {
    if (out.length >= safeMin) break;
    pushTag(t);
  }
  return out.slice(0, safeMax);
}

export const REDCROW_UNIFIED_SCRAPBOOK_STYLE = '整套统一小红书高赞真实体验手账风格：真实手机自然光随手拍质感（同场景强一致、浅景深自然虚化），文字采用奶油黄/暖米白/柔和荧光黄绿手绘水彩笔刷与圆润手写体，点缀少量白色手绘回环弯箭头与黄色三道放射短线，绝不出现廉价电商大促红黄贴片，文字严格避让商品核心主体';

const REDCROW_ROLE_LAYOUT_GUIDE = {
  cover: {
    tag: '[封面]',
    purpose: '吸引停留并点出真实体验主题，突出商品高颜值实拍质感',
    shot: '中心构图，商品居中偏下自然立于/手持于日常实拍环境，顶部留足标题安全区',
    textStyle: '顶部明黄色粗炭黑描边倾斜手写大字 + 手撕暖米白纸带副标 + 左侧白色回环弯箭头，右下角半透明白底双勾选气泡与黄色放射短线',
    advice: '展示自然光线下商品完整实拍质感，文字置于顶部与右侧空白处，绝不遮挡商品主体。使用绑定图片作为画面内容，按本页要求构图。',
  },
  cloud_callout: {
    tag: '[内容]',
    purpose: '近景特写展示商品核心细节与材质做工，拉高信任感',
    shot: '商品核心细节特写镜头，光线柔和清晰呈现材质纹理',
    textStyle: '仅在右上角绘制 1 个手绘虚线花边奶白圆角云朵气泡，配白色虚线回环手绘弯箭头指向核心区域，点缀两道黄色放射短线',
    advice: '聚焦商品细节特写，仅放 1 处云朵气泡置于角落留白区，画面其余区域绝对干净无字。使用绑定图片作为画面内容，按本页要求构图。',
  },
  margin_note: {
    tag: '[内容]',
    purpose: '手持/日常使用视角化解用户核心顾虑，强化上手真实感',
    shot: '第一人称手持或中景日常实拍，自然呈现配色与质感',
    textStyle: '仅在右上角绘制 1 组手绘水彩笔刷标签（柔和荧光黄绿或暖米白底纹），配手绘白色弯箭头指向主体',
    advice: '在柔和自然光下呈现真实上手效果，仅放 1 组标签于主体旁留白区，绝不多加其他文字。使用绑定图片作为画面内容，按本页要求构图。',
  },
  frosted_tag: {
    tag: '[内容]',
    purpose: '拆解核心结构/隐藏工艺细节，给出直观视觉证据',
    shot: '局部近景聚焦关键结构部位',
    textStyle: '仅在左侧绘制 1 处暖黄手绘水彩笔刷批注，配合手绘白色细椭圆圈圈出核心细节位置并用弯箭头相连',
    advice: '清晰拍出关键结构细节，用柔和白圈圈住亮点部位，仅在左侧留白放 1 处批注。使用绑定图片作为画面内容，按本页要求构图。',
  },
  dual_highlight: {
    tag: '[内容]',
    purpose: '用两步拆解体验亮点或真实对比，降低理解门槛',
    shot: '中景真实使用场景，画面一侧留出纵向排布空间',
    textStyle: '仅在左侧绘制 2 条暖米白圆角步骤胶囊（分别带 ❶、❷ 编号圆点）配白色引导弯箭头与黄色小短线',
    advice: '左右结构清晰分布，两步编号胶囊纵向排布于留白侧，绝不多加其他文字。使用绑定图片作为画面内容，按本页要求构图。',
  },
  summary: {
    tag: '[总结]',
    purpose: '坦诚总结优缺点与适用人群建议，促成收藏与下单转化',
    shot: '干净整洁的商品正面/斜角实拍，顶部与侧边保留留白',
    textStyle: '顶部奶油黄水彩纸带主标（带橙黄下划线与小爱心♡），左侧配 3 条带勾选符号的暖米白清单小条与白色弯箭头',
    advice: '整体氛围清爽可信，除主标与 3 条清单外绝不多加任何额外标语。使用绑定图片作为画面内容，按本页要求构图。',
  },
};

export function extractWhitelistTextsFromSlideSpec(slideSpec = '') {
  const out = [];
  const lines = String(slideSpec || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const m = line.match(/^(?:封面大字|封面小字|图片小字|标注要点|总结清单)[:：]\s*(.+)$/);
    if (!m) continue;
    const label = line.split(/[:：]/)[0];
    const val = String(m[1] || '').trim();
    if (!val) continue;
    if (label === '标注要点' || label === '总结清单') {
      const parts = val.split(/\s*[/／;；|]+\s*/).map((s) => s.trim()).filter(Boolean);
      for (const p of parts) {
        if (!out.includes(p)) out.push(p);
      }
    } else if (!out.includes(val)) {
      out.push(val);
    }
  }
  return out;
}

export function buildRedCrowSlidePromptSpec({
  slideRole = 'cover',
  headline = '',
  subline = '',
  callouts = null,
  summaryItems = null,
  slotIndex = 0,
  colorWord = '原机原色',
  sellingPoint = '',
} = {}) {
  const g = REDCROW_ROLE_LAYOUT_GUIDE[slideRole] || REDCROW_ROLE_LAYOUT_GUIDE.cloud_callout;
  const hl = String(headline || '').replace(/\n+/g, ' ').trim();
  const sub = String(subline || '').replace(/\n+/g, ' ').trim();
  const allowCallouts = slideRole === 'cover' || slideRole === 'dual_highlight';
  const ckLine = allowCallouts && Array.isArray(callouts) && callouts.length > 0 ? callouts.join(' / ') : '';
  const sumLine = slideRole === 'summary' && Array.isArray(summaryItems) && summaryItems.length > 0 ? summaryItems.join('；') : '';
  const lines = [
    g.tag,
    slideRole === 'cover' ? `封面大字：${hl || '真实实拍上手'}` : `图片小字：${hl || '实拍细节质感在线'}`,
    slideRole === 'cover' && sub ? `封面小字：${sub}` : '',
    ckLine ? `标注要点：${ckLine}` : '',
    sumLine ? `总结清单：${sumLine}` : '',
    `画面构图：${g.shot}`,
    `文字形式：${g.textStyle}`,
    `配图建议：${g.advice}`,
  ].filter(Boolean);
  return lines.join('\n');
}

// 红鸦式「AI 直接画手账融合」最终即梦生图提示词：严格文字白名单隔离 + 整套统一样式 + 商品/磁吸/美甲女手硬锁 + 首图背景锚定
export function buildRedCrowJimengPrompt({
  slideSpec = '',
  unifiedStyle = REDCROW_UNIFIED_SCRAPBOOK_STYLE,
  isMagSafe = false,
  hasHand = null,
  isFirstSlide = true,
  hasAnchorBgRef = false,
  isPureSceneRef = false,
  aspectRatio = '3:4 竖版',
  negativeKeywords = [],
} = {}) {
  const magLock = isMagSafe
    ? '保持{{IMG1}}商品外形、材质颜色与磁吸环结构不变'
    : '保持{{IMG1}}商品外形、材质颜色与原背板完全不变，绝不凭空加磁吸环';
  const handLock = buildHandPreservationClause(hasHand, hasAnchorBgRef ? 'copy_and_bg' : 'copy_only');
  const bgLock = hasAnchorBgRef
    ? (isPureSceneRef
      ? '将{{IMG1}}商品自然融入{{IMG2}}实拍场景中，前景清晰、背景 f/1.8 自然虚化，保持全组同一场景与光影道具一致'
      : '以{{IMG1}}为当页商品与机位基准，严格复用{{IMG2}}（首图成图）的同一桌面/环境背景、光影色温与手账画风，绝不复制{{IMG2}}里的商品与旧文字')
    : '保留{{IMG1}}真实自然光实拍质感，按 3:4 竖版构图在边缘自然留白用于排版';
  const specClean = String(slideSpec || '').trim();
  const whitelist = extractWhitelistTextsFromSlideSpec(specClean);
  const styleOnlyLines = specClean
    .split(/\r?\n/)
    .filter((l) => /^(?:画面构图|文字形式|配图建议)[:：]/.test(l.trim()))
    .join('\n');
  const whitelistBlock = whitelist.length > 0
    ? [
      '【唯一允许出现在画面中的文字（严格白名单，逐字精确绘制，100% 零错字）】',
      ...whitelist.map((w, idx) => `${idx + 1}. 「${w}」`),
      '【文字硬禁令】画面中只允许出现以上「」内的精确文字！严禁擅自编造、扩写或添加任何额外副标、气泡字、口号或注释；严禁把提示词中的任何指令说明词画进画面！',
    ].join('\n')
    : '【文字硬禁令】画面不添加任何文字。';
  const raw = [
    `以{{IMG1}}为商品底图生成 ${aspectRatio} 小红书手账实拍图：`,
    whitelistBlock,
    styleOnlyLines ? `【排版与构图要求（仅作视觉样式指令，严禁把下列描述词当文字画出来）】\n${styleOnlyLines}` : '',
    `【整套视觉样式（仅作画风指令，严禁画字）】${String(unifiedStyle || REDCROW_UNIFIED_SCRAPBOOK_STYLE).trim()}。`,
    `【主体与背景锁定（仅作视觉约束，严禁画字）】${magLock}；${handLock}；${bgLock}。高清自然手机直出质感、无水印。`,
  ].filter(Boolean).join('\n');
  return sanitizeText(raw, negativeKeywords);
}

// 红鸦同款「AI 转 Live」实况图动态提示词：支持自然微动 / 实况复刻只改背景 / 实况复刻只改产品（其他保持不变）
export function extractCaseVisualSpec(profile = null) {
  if (!profile || typeof profile !== 'object') {
    return { lensCutout: '', backplateColor: '', frameColor: '', summary: '' };
  }
  const attrText = Array.isArray(profile.attributes)
    ? profile.attributes.map((a) => `${a?.name || ''}:${a?.value || ''}`).join(' ')
    : '';
  const spText = Array.isArray(profile.sellingPoints) ? profile.sellingPoints.join(' ') : '';
  const allText = `${profile.title || ''} ${profile.shortTitle || ''} ${attrText} ${spText}`;

  let lensCutout = '';
  if (/开孔式|大孔|大框|镂空镜头/i.test(allText)) {
    lensCutout = '开孔式大孔镜头框（完整对齐参考图的大孔轮廓与边缘高度，严禁擅自改成独立精孔或封闭覆盖）';
  } else if (/精孔|独立镜头|全包镜头/i.test(allText)) {
    lensCutout = '精孔/全包独立镜头孔（每颗镜头独立精准开孔，严禁擅自改成大通孔）';
  } else if (/镜头/i.test(allText)) {
    lensCutout = '镜头框开孔样式与轮廓严格 1:1 复刻参考图（严禁沿用原视频旧壳的镜头孔样式）';
  }

  let backplateColor = '';
  if (/透黑|烟熏黑|黑透/i.test(allText)) {
    backplateColor = '半透明透黑背板（保持参考图均匀烟熏透黑半透质感，严禁变成无色纯透明或纯黑不透）';
  } else if (/冰透|高透|清透|透明/i.test(allText)) {
    backplateColor = '高清纯透明无色背板（保持参考图高透无色净透质感、真实透出手机本机颜色，严禁发灰/发黑/泛黄或沿用原视频旧壳背板颜色）';
  } else if (/磨砂|半透/i.test(allText)) {
    backplateColor = '磨砂半透明背板（严格对齐参考图雾面透光度与色温，严禁变纯亮面或变色）';
  }

  let frameColor = '';
  const colorM = allText.match(/(勃艮第酒红|勃艮第红|酒红|樱桃红|冰川蓝|沙漠金|原色钛|透黑|暗夜紫|深空灰|星光白|远峰蓝)/);
  if (colorM) {
    frameColor = `${colorM[1]}配色边框/外观细节`;
  }

  const parts = [lensCutout, backplateColor, frameColor].filter(Boolean);
  return {
    lensCutout,
    backplateColor,
    frameColor,
    summary: parts.join('；'),
  };
}

export function buildAiLivePhotoPrompt({
  liveReplicateEditMode = 'natural',
  hasSourceVideo = false,
  isMagSafe = false,
  overlayText = '',
  customMotion = '',
  negativeKeywords = [],
  productRefCount = 1,
  caseSpec = null,
} = {}) {
  const mode = String(liveReplicateEditMode || 'natural').trim();
  const magRule = isMagSafe
    ? '产品外形、镜头开孔、材质色泽与 MagSafe 磁吸环完全保持一致'
    : '产品外形、镜头开孔、材质色泽与无磁吸背板完全保持一致（严禁凭空新增磁吸环）';
  const specLock = (caseSpec && caseSpec.summary)
    ? `【强制结构与色泽锁】必须彻底替换并覆盖原视频{{VIDEO1}}中旧手机壳的镜头孔位与背板颜色，严格 1:1 还原参考图中的：${caseSpec.summary}`
    : '【强制结构与色泽锁】必须彻底替换并覆盖原视频{{VIDEO1}}中旧手机壳的镜头孔位与背板颜色，严格 1:1 还原参考图中的镜头开孔形态、背板透明度与真实色彩（严禁沿用原视频旧壳的孔位或背板色差）';
  const extra = String(customMotion || '').trim();
  const cleanOverlay = String(overlayText || '').trim();
  const refCnt = Math.max(1, Math.min(6, Number(productRefCount) || 1));
  const prodRefTokens = Array.from({ length: refCnt }, (_, i) => `{{IMG${i + 1}}}`).join('、');
  let body = '';
  const noExtraRedrawLock = '除明确要求替换的区域外，严格锁死原视频{{VIDEO1}}其余所有画面元素不重绘（尤其完整保留手机屏幕壁纸、锁屏时间数字、界面文字、图标、人物衣物与手部细节，严禁重绘屏幕内容、严禁出现重影或重复生成时间数字/多余文字）';
  const posturePhysicsLock = '严格遵循人物真实姿势与空间物理逻辑来匹配新场景的视角、景别与家具布局：若原视频人物呈坐姿，人物身下承托面必须合理替换为符合新场景风格的座椅/沙发/车座（严禁把人物画成坐在桌子、茶几或台面上）；图片{{IMG1}}中的桌面、椅背或环境物件须按真实人体比例与透视关系自然放置在人物身旁或中远景背景中，保持真实接触阴影与前景/背景三维空间分离';
  if (hasSourceVideo && mode === 'add_text') {
    body = `在视频{{VIDEO1}}原有画面基础上叠加干净醒目的小红书/抖音原生花字文案「${cleanOverlay || '真实实拍'}」（置于画面上方或留白处，绝不遮挡产品主体与人脸）；${noExtraRedrawLock}；严格锁定视频{{VIDEO1}}原有的拍摄机位、视角、背景、产品主体（${magRule}）、人物手部动作与连续运动节奏完全不变，文字稳定清晰无乱码错字，严禁背景变形、手指穿帮或额外添加其他无关文字。`;
  } else if (hasSourceVideo && mode === 'product_only') {
    const prodExtractClause = refCnt > 1
      ? `综合参考图片${prodRefTokens}共同展示的同一款手机壳/产品多角度实拍外观（严格对齐各角度呈现的正面、背面、侧面、镜头框开孔轮廓、背板透光颜色、按键结构、边框材质与真实色泽，${magRule}，严禁对任何角度凭空臆造未出现的装饰、纹理或结构）`
      : `仅提取图片{{IMG1}}中的手机壳/产品主体（严格对齐镜头框开孔轮廓、背板透光颜色与边框材质，${magRule}，严禁凭空臆造未展示角度的多余装饰或结构）`;
    body = `在视频{{VIDEO1}}原有画面基础上做原位只换产品替换（其余一切保持不变）：${specLock}；严格锁定视频{{VIDEO1}}原有的拍摄机位、视角、景别、焦距、光圈浅景深、自然光线、构图角度，以及从第1帧到尾帧全程一致的连续运动方向与速度（严禁改变机位视角、严禁照搬参考图片${prodRefTokens}的背景/手部/构图、严禁开头静止后突然启动）；${prodExtractClause}，按原视频产品的透视角度、比例与真实光影无缝原位替换视频{{VIDEO1}}中的原产品；若原视频中有人物手部，严格保持原人物手型、肤色、握持姿势、手指微动轨迹以及手上的全部饰品（手链/戒指/手表）与美甲款式完全不变（严禁换手、改美甲、增删饰品或手指穿帮变形）；${noExtraRedrawLock}；严格保持视频{{VIDEO1}}原有的真实场景背景、环境动态与人物衣物坐姿完全不变，前景手部与背景空间保持真实三维物理分离，严禁静态背景跟着手部同步晃动、严禁添加任何文字水印。`;
  } else if (hasSourceVideo && mode === 'hand_only') {
    body = `复刻实况图（只换手模，其他完全不变）：将视频{{VIDEO1}}中出现的人物手部无缝替换为图片{{IMG1}}中的手模手型、肤色、美甲款式与手部饰品，严格贴合原视频手部握持角度、手指位置与自然微动轨迹（手指不穿帮、不多指少指、不穿模）；${noExtraRedrawLock}；严格保持视频{{VIDEO1}}原有的产品主体（${magRule}）、真实场景背景、环境光线、拍摄机位视角与连续运动节奏完全不变，严禁背景变形、严禁改变产品外形或添加任何文字水印。`;
  } else if (hasSourceVideo && mode === 'bg_only') {
    body = `在视频{{VIDEO1}}原有画面基础上做原位背景与内饰材质渲染：严格锁定视频{{VIDEO1}}原有的拍摄机位、视角、焦距、光圈浅景深、自然光线、手部与产品动作，以及从第1帧到尾帧全程一致的连续运动方向与速度（严禁改变机位视角、严禁照搬图片{{IMG1}}的构图、严禁开头静止后突然启动）；${posturePhysicsLock}；仅提取图片{{IMG1}}的配色、材质纹理与环境/内饰风格，自然渲染替换到视频{{VIDEO1}}当前视角下合理的背景区域；${noExtraRedrawLock}，保持前景产品主体（${magRule}）、人手握持姿势与自然微动完全不变；严禁静态车体或背景跟着前景的手同步平移晃动，严禁产品变形、手指穿帮或添加文字水印。`;
  } else {
    const antiWarpLock = [
      '手指与握持姿势完全与首帧保持静止一致，严禁手指移动、增减、弯曲变形、滑移或重新抓握',
      '背景环境与背景中所有静态物件、构图透视完全保持首帧不变，严禁背景变形、闪烁、切换场景或增删物体',
      magRule,
      '严禁夸张运镜、大幅推拉旋转、画面扭曲或添加任何文字水印',
    ].join('；');
    const microMotion = '真实 iPhone 原相机拍摄的静态实况照片（Live Photo）自然微动：画面 95% 以上保持首帧静止原样，仅保留极其轻微的真实手持相机呼吸微晃（幅度 ≤ 2%）与环境自然光在产品表面的细微柔和反光流动，克制真实、一眼原相机实拍';
    const modeTag = mode === 'product_only'
      ? '（复刻模式：只改产品，首帧已完成产品替换，本段实况严格锁定首帧背景与主体静止微动）'
      : (mode === 'bg_only'
        ? '（复刻模式：只改背景，首帧已完成背景替换，本段实况严格锁定首帧产品与新背景静止微动）'
        : '');
    body = `${microMotion}${modeTag}。${antiWarpLock}。`;
  }
  return sanitizeText(extra ? `${body}补充微动：${extra}` : body, negativeKeywords);
}

/**
 * 0-Token deterministic scrapbook full-set slide planner ('手账整套样式').
 * Always honors explicit user/AI slideCopies first, and smoothly fills any missing inner/summary slides
 * from real product selling points + body sentences so switching to '手账' on any topic produces a cohesive 3~9 slide set.
 */
export function buildScrapbookSlidePack({
  profile = null,
  headline = '',
  subline = '',
  title = '',
  body = '',
  sellingPoint = '',
  slideCopies = [],
  totalSlides = 4,
} = {}) {
  const count = Math.max(1, Math.min(9, Number(totalSlides || 1)));
  const spList = resolveSellingPoints(profile);
  const rawTitle = `${profile?.title || ''} ${profile?.shortTitle || ''}`;
  const colorMatch = rawTitle.match(/(勃艮第酒红|勃艮第红|樱桃红|酒红|冰川蓝|沙漠金|原色钛|磨砂黑|高透|透明)/);
  const colorWord = colorMatch ? colorMatch[1] : '原机原色';

  // Extract natural short clauses from body & selling points for fallback annotations
  const bodyChunks = String(body || '')
    .replace(/#[^\s#]+/g, ' ')
    .split(/[\n。！？!?；;]+/)
    .map((s) => s.replace(/^[\d.\-、\s]+/, '').trim())
    .filter((s) => s.length >= 6 && s.length <= 28);

  const spPool = Array.from(new Set([
    String(sellingPoint || '').trim(),
    ...spList.map((s) => String(s || '').trim()),
  ].filter(Boolean)));

  const cleanChecklistItem = (raw, fallback) => {
    const s = String(raw || '').replace(/[，。！？、；：!?,.\s]+/g, '').trim();
    if (s.length >= 3 && s.length <= 7) return s;
    if (s.length > 7) return s.slice(0, 6);
    return fallback;
  };

  // Build 3 crisp checklist items for the last slide's sticky note
  const checklistDefaults = ['透亮显原色', '全包防磕碰', '手感轻薄稳'];
  const summaryItems = [];
  for (const sp of spPool) {
    const item = cleanChecklistItem(sp, '');
    if (item && !summaryItems.includes(item)) summaryItems.push(item);
    if (summaryItems.length >= 3) break;
  }
  while (summaryItems.length < 3) {
    summaryItems.push(checklistDefaults[summaryItems.length]);
  }

  // Fallback inner copy bank tailored to the product
  const defaultInners = [
    bodyChunks[0] || (spPool[0] ? `${spPool[0]}，\n日常实拍细节很耐看` : `全包护镜高出屏幕，\n放桌面完全不磨镜头`),
    bodyChunks[1] || (spPool[1] ? `${spPool[1]}，\n上手贴合不顶手` : `还原${colorWord}质感，\n握着轻薄完全不显厚`),
    bodyChunks[2] || (spPool[2] ? `${spPool[2]}，\n边角细节做得很扎实` : `孔位对齐很精准，\n按键回弹清脆不卡顿`),
    bodyChunks[3] || `显出${colorWord}高级感，\n又自带防摔安全感`,
  ];

  const coverMain = String(headline || '').trim() || String(slideCopies[0] || '').trim() || String(title || '').trim().slice(0, 10) || '真实实拍上手';
  const coverSub = String(subline || '').trim()
    || (String(title || '').trim() && String(title || '').trim() !== coverMain ? String(title || '').trim().slice(0, 16) : `${colorWord}实拍一周真实感受`);

  const coverChecks = [
    String(spPool[0] || '高透显原色').slice(0, 6),
    String(spPool[1] || '全包防磕碰').slice(0, 6),
  ].filter(Boolean);

  const slides = [];
  for (let i = 0; i < count; i += 1) {
    const explicit = String((Array.isArray(slideCopies) && slideCopies[i]) || '').trim();
    if (i === 0) {
      const ck = coverChecks.length >= 2 ? coverChecks : ['高透显原色', '全包防磕碰'];
      slides.push({
        slideIndex: 0,
        slideRole: 'cover',
        headline: coverMain,
        subline: coverSub,
        callouts: ck,
        slideSpec: buildRedCrowSlidePromptSpec({
          slideRole: 'cover',
          headline: coverMain,
          subline: coverSub,
          callouts: ck,
          slotIndex: 0,
          colorWord,
          sellingPoint: spPool[0] || '',
        }),
      });
      continue;
    }
    const isLastSummary = count >= 3 && i === count - 1;
    if (isLastSummary) {
      const sumHl = explicit || `日常通勤直接套上，\n${colorWord}党可以随手一试`;
      slides.push({
        slideIndex: i,
        slideRole: 'summary',
        headline: sumHl,
        subline: summaryItems.join('|'),
        summaryItems,
        slideSpec: buildRedCrowSlidePromptSpec({
          slideRole: 'summary',
          headline: sumHl,
          summaryItems,
          slotIndex: i,
          colorWord,
          sellingPoint: spPool[0] || '',
        }),
      });
      continue;
    }
    const cycleRoles = ['cloud_callout', 'margin_note', 'frosted_tag', 'dual_highlight'];
    const role = cycleRoles[(i - 1) % cycleRoles.length];
    const text = explicit || defaultInners[(i - 1) % defaultInners.length];
    const callouts = role === 'dual_highlight'
      ? [
        cleanChecklistItem(spPool[0], '全包护镜'),
        cleanChecklistItem(spPool[1], '轻薄防汗'),
      ]
      : undefined;
    slides.push({
      slideIndex: i,
      slideRole: role,
      headline: text,
      slideSpec: buildRedCrowSlidePromptSpec({
        slideRole: role,
        headline: text,
        callouts,
        slotIndex: i,
        colorWord,
        sellingPoint: spPool[i % Math.max(1, spPool.length)] || '',
      }),
      subline: callouts ? callouts.join('|') : '',
      callouts,
    });
  }
  return slides;
}

function extractCleanProductContext(profile, negativeKeywords = []) {
  const spList = resolveSellingPoints(profile);
  const rawTitle = `${profile?.title || ''} ${profile?.shortTitle || ''}`;
  const modelMatch = rawTitle.match(/(iPhone\s*\d{2}\s*(?:Pro\s*Max|Pro|Plus|Air|Mini)?|苹果\s*\d{2}\s*(?:Pro\s*Max|Pro|PM)?|华为\s*(?:Mate|Pura|Nova)\s*\d+\s*(?:Pro\+?|Ultra)?|小米\s*\d+\s*(?:Pro|Ultra)?)/i);
  const phoneModel = modelMatch ? modelMatch[1].replace(/\s+/g, ' ').trim() : '';
  const colorHints = Array.from(new Set(
    [
      ...(Array.isArray(profile?.specs) ? profile.specs.map((s) => String(s?.color || '').trim()) : []),
      ...(rawTitle.match(/(勃艮第酒红|勃艮第红|樱桃红|酒红|冰川蓝|沙漠金|原色钛|磨砂黑|透明|高透|远峰蓝|暗夜紫)/g) || []),
    ].filter(Boolean),
  )).slice(0, 8);
  const isMagSafe = /(磁吸|MagSafe)/i.test(`${rawTitle} ${spList.join(' ')}`);
  const audTags = Array.isArray(profile?.audienceProfile?.audienceTags) ? profile.audienceProfile.audienceTags.filter(Boolean) : [];
  const priceText = profile?.minPrice ? `约¥${profile.minPrice}` : '';
  return {
    phoneModel,
    colorHints,
    spList,
    isMagSafe,
    audTags,
    priceText,
    rawName: sanitizeText(profile?.shortTitle || profile?.title || '手机壳', negativeKeywords).slice(0, 40),
  };
}

export function buildVisualAssetCatalog(profile = null, sceneLibrary = [], carrier = 'note') {
  const safeCarrier = carrier === 'video' ? 'video' : (carrier === 'card' ? 'card' : 'note');
  const lib = Array.isArray(sceneLibrary) ? sceneLibrary : [];
  const imgMeta = (profile?.imageMeta && typeof profile.imageMeta === 'object') ? profile.imageMeta : {};
  const entries = [];
  const byAssetId = new Map();
  const byFilename = new Map();
  const seenFiles = new Set();

  if (safeCarrier !== 'card') {
    const painList = lib.filter((it) => it && it.image && it.assetKind === 'pain');
    // 优先把已建档（有 visualDesc）与有赛马表现的痛点图排在前面
    const sortedPain = [...painList].sort((a, b) => {
      const aIdx = a.visualDesc ? 1 : 0;
      const bIdx = b.visualDesc ? 1 : 0;
      if (bIdx !== aIdx) return bIdx - aIdx;
      return (Number(b.orders || 0) - Number(a.orders || 0)) || (Number(b.exposure || 0) - Number(a.exposure || 0));
    });
    sortedPain.slice(0, 16).forEach((it, idx) => {
      if (seenFiles.has(it.image)) return;
      seenFiles.add(it.image);
      const assetId = `P${idx + 1}`;
      const entry = {
        assetId,
        filename: it.image,
        source: 'pain_library',
        libraryId: it.id,
        role: '痛点损失',
        name: String(it.name || it.spaceType || `痛点图${idx + 1}`).trim(),
        tags: [it.spaceType, ...(Array.isArray(it.audienceTags) ? it.audienceTags : [])].filter(Boolean),
        visualDesc: String(it.visualDesc || it.notes || '').trim(),
        visualHook: String(it.visualHook || '').trim(),
      };
      entries.push(entry);
      byAssetId.set(assetId, entry);
      byFilename.set(it.image, entry);
    });
  }

  const sets = Array.isArray(profile?.imageSets) ? profile.imageSets : [];
  const rawMains = (sets[0] && Array.isArray(sets[0].mainImages) && sets[0].mainImages.length > 0)
    ? sets[0].mainImages
    : (Array.isArray(profile?.mainImages) ? profile.mainImages : []);
  rawMains.slice(0, 9).forEach((fn, idx) => {
    if (!fn || seenFiles.has(fn)) return;
    seenFiles.add(fn);
    const meta = imgMeta[fn] || {};
    const assetId = `M${idx + 1}`;
    const entry = {
      assetId,
      filename: fn,
      source: 'product_main',
      role: String(meta.role || '').trim(),
      name: `主图${idx + 1}`,
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      visualDesc: String(meta.visualDesc || '').trim(),
      visualHook: String(meta.visualHook || '').trim(),
    };
    entries.push(entry);
    byAssetId.set(assetId, entry);
    byFilename.set(fn, entry);
  });

  (profile?.specs || []).forEach((sp, sIdx) => {
    const fn = sp?.previewImg || '';
    if (!fn || seenFiles.has(fn)) return;
    seenFiles.add(fn);
    const meta = imgMeta[fn] || {};
    const assetId = `S${sIdx + 1}`;
    const entry = {
      assetId,
      filename: fn,
      source: 'product_spec',
      role: String(meta.role || '配色展示').trim(),
      name: String(sp?.color || `款式${sIdx + 1}`).trim(),
      tags: [...new Set([String(sp?.color || '').trim(), ...(Array.isArray(meta.tags) ? meta.tags : [])].filter(Boolean))],
      visualDesc: String(meta.visualDesc || '').trim(),
      visualHook: String(meta.visualHook || '').trim(),
    };
    entries.push(entry);
    byAssetId.set(assetId, entry);
    byFilename.set(fn, entry);
  });

  const indexedCount = entries.filter((e) => Boolean(e.visualDesc)).length;
  const promptLines = entries.map((e) => {
    const parts = [`[${e.assetId}]`, e.role ? `角色:${e.role}` : '角色:未打标', `名称:${e.name}`];
    if (e.tags.length > 0) parts.push(`标签:${e.tags.slice(0, 4).join('/')}`);
    if (e.visualDesc) parts.push(`画面:${e.visualDesc}`);
    if (e.visualHook) parts.push(`适合钩子:${e.visualHook}`);
    return parts.join(' | ');
  });

  const sceneSpaces = Array.from(new Set(
    lib.filter((it) => it && it.image && it.assetKind !== 'pain').map((it) => String(it.spaceType || it.name || '').trim()).filter(Boolean),
  )).slice(0, 6);

  return {
    entries,
    byAssetId,
    byFilename,
    indexedCount,
    totalCount: entries.length,
    promptBlock: promptLines.length > 0
      ? `【真实可用图库清单（含全店已有痛点损失实拍图与商品底图，共${entries.length}张，已视觉建档${indexedCount}张；P开头为痛点损失实拍，M/S开头为本品实拍）】：\n${promptLines.join('\n')}`
      : '',
    sceneSpacesLine: sceneSpaces.length > 0 ? `全店已有实拍场景库：${sceneSpaces.join('、')}` : '',
  };
}

export function describeCoverAsset(profile = null, sceneLibrary = [], filename = '') {
  const fn = String(filename || '').trim();
  if (!fn) return null;
  const lib = Array.isArray(sceneLibrary) ? sceneLibrary : [];
  const scHit = lib.find((it) => it && it.image === fn);
  if (scHit) {
    return {
      filename: fn,
      source: scHit.assetKind === 'pain' ? 'pain_library' : 'scene_library',
      role: scHit.assetKind === 'pain' ? '痛点损失' : '实拍场景',
      name: String(scHit.name || scHit.spaceType || '实拍图').trim(),
      tags: [scHit.spaceType, ...(Array.isArray(scHit.audienceTags) ? scHit.audienceTags : [])].filter(Boolean),
      visualDesc: String(scHit.visualDesc || scHit.notes || '').trim(),
      visualHook: String(scHit.visualHook || '').trim(),
    };
  }
  const meta = (profile?.imageMeta && profile.imageMeta[fn]) || null;
  const mains = Array.isArray(profile?.mainImages) ? profile.mainImages : [];
  const mIdx = mains.indexOf(fn);
  const spHit = (profile?.specs || []).find((s) => s && s.previewImg === fn);
  return {
    filename: fn,
    source: spHit ? 'product_spec' : 'product_main',
    role: String(meta?.role || (spHit ? '配色展示' : '')).trim(),
    name: mIdx >= 0 ? `主图${mIdx + 1}` : (spHit?.color || '商品实拍图'),
    tags: Array.isArray(meta?.tags) ? meta.tags : (spHit?.color ? [spHit.color] : []),
    visualDesc: String(meta?.visualDesc || '').trim(),
    visualHook: String(meta?.visualHook || '').trim(),
  };
}

function summarizeAvailableVisualAssets(profile = null, sceneLibrary = [], carrier = 'note') {
  const cat = buildVisualAssetCatalog(profile, sceneLibrary, carrier);
  const lines = [];
  if (cat.promptBlock) lines.push(cat.promptBlock);
  if (cat.sceneSpacesLine) lines.push(cat.sceneSpacesLine);
  return lines;
}

// Step 1（纯 LLM，不用模板）：调用 DeepSeek Harness 当前 Agent 默认大模型，以图定题策划「大盘破圈 + 精准种草」双轨爆款选题；失败转 Agent 兜底
export async function generateViralTopicsWithLlm({
  dshCtx = null,
  profile,
  sceneLibrary = [],
  winningFormulas = [],
  count = 4,
  direction = '',
  benchmarkTitle = '',
  funnelFocus = '',
  carrier = 'note',
  focusCoverImage = '',
  recentTitleOpenings = [],
  negativeKeywords = [],
  complianceRedlines = [],
} = {}) {
  const started = Date.now();
  const safeCount = Math.max(1, Math.min(6, Math.round(Number(count) || 4)));
  const mergedNeg = mergeRedlineKeywords(negativeKeywords, complianceRedlines);
  const ctxInfo = extractCleanProductContext(profile, mergedNeg);
  const clean = (t) => stripFalseMagText(String(t || '').trim(), ctxInfo.isMagSafe, mergedNeg);

  const visualCatalog = buildVisualAssetCatalog(profile, sceneLibrary, carrier);
  const focusedAsset = focusCoverImage
    ? (visualCatalog.byFilename.get(String(focusCoverImage).trim()) || describeCoverAsset(profile, sceneLibrary, focusCoverImage))
    : null;

  const funnelInstruction = focusedAsset
    ? `【点图定题 · 强锁定封面】：用户已指定这张实拍图作为封面——${focusedAsset.assetId ? `[${focusedAsset.assetId}] ` : ''}名称:${focusedAsset.name}｜角色:${focusedAsset.role || '实拍'}${focusedAsset.visualDesc ? `｜画面:${focusedAsset.visualDesc}` : ''}${focusedAsset.visualHook ? `｜钩子:${focusedAsset.visualHook}` : ''}。全部 ${safeCount} 条选题必须 100% 围绕这张封面真实可见的画面展开，走通「损失钩子→场景桥梁→本品卖点解法与保值算账→自然引流购买」闭环，严禁看图说话腔与只吐槽不带货，并把 coverAssetId 固定设为 "${focusedAsset.assetId || ''}"！`
    : (funnelFocus === 'wide_pain'
      ? `本次聚焦【大盘破圈带货】：全部 ${safeCount} 条从「贬值账单 / 脆皮槽点 / 血泪惨状 / 生活微剧场」展开，前半段场景痛点抓人，后半段自然过渡到本品对症解法 + 价格锚点，置顶神评必须承接转化（严禁复读痛点）！`
      : (funnelFocus === 'precision'
        ? `本次聚焦【精准种草带货】：全部 ${safeCount} 条从「灾祸分级 / 左右对照 / 配色反转 / 帮选投票」展开，用直观落差 + 本品实拍证据 + 保值账直接促成下单与收藏。`
        : `要求 ${safeCount} 条选题跨母公式分布（每条选用不同公式）：至少 2 条「大盘破圈」+ 其余「精准种草」，但**每条都必须走通「吸睛钩子→场景桥梁→本品卖点解法与实拍信任→自然引导购买」完整带货闭环**！`));
  const winFormulaList = (Array.isArray(winningFormulas) ? winningFormulas : []).map((f) => String(f || '').trim()).filter(Boolean).slice(0, 3);
  const priceAnchorLine = profile?.minPrice
    ? `【价格价值锚点（按需自然融入，严禁4条机械复读）】本品约 ¥${Number(profile.minPrice).toFixed(1)}（三十来块），在适合算账的选题（如贬值账单）里可自然对比几百元折损；其余选题用真实情绪和换壳安心感说话，切忌每条都背“几十块少赔500~600残值”！`
    : '';

  const imageGroundedRule = visualCatalog.entries.length > 0
    ? (focusedAsset
      ? `【以图定题铁律 · 必露本品】标题/封面/正文开头与锁定封面100%呼应，严禁虚构画面；**innerAssetIds 必须至少选 2 张 M/S 开头的本品实拍图**（先选结构防护/细节特写做解法铁证，再选上机/配色实拍建颜值信任，严禁3张全堆 P 痛点图）！`
      : `【以图定题铁律 · 必露本品（封面定点击，本品图定转化！）】先看图库清单挑出强视觉冲击封面 coverAssetId，再围绕画面反推选题；${safeCount} 条选题的 coverAssetId 尽量**互不重复**；**每条的 innerAssetIds 必须至少包含 2 张 M/S 开头的本品实拍图**（1 张对症结构/细节图 + 1 张上机/配色实拍图），绝不允许整组图文 0 张本品图！`)
    : '';

  const userMsg = [
    `目标商品：${ctxInfo.rawName}${ctxInfo.priceText ? `（${ctxInfo.priceText}）` : ''}`,
    priceAnchorLine,
    ctxInfo.phoneModel ? `基础大盘机型人群：全体 ${ctxInfo.phoneModel} / 苹果新机用户` : '',
    ctxInfo.colorHints.length ? `实拍颜色/款式：${ctxInfo.colorHints.join('、')}` : '',
    `商品真实解药卖点（必须与痛点精准对症映射，严禁泛泛挑壳建议）：${ctxInfo.spList.join('、') || '透明高透、轻薄贴合、全包防护'}`,
    ctxInfo.audTags.length ? `目标人群标签：${ctxInfo.audTags.join('、')}` : '',
    winFormulaList.length ? `本店赛马榜历史已跑出曝光/出单的优先母公式（请重点复刻变体并兼顾其他公式）：${winFormulaList.join('、')}` : '',
    visualCatalog.promptBlock,
    visualCatalog.sceneSpacesLine,
    imageGroundedRule,
    `目标载体：${carrier === 'card' ? '商品卡' : (carrier === 'video' ? '带货短视频（优先4~10s短平快反转）' : '带货种草图文')}`,
    `磁吸事实约束：${ctxInfo.isMagSafe ? '该商品带磁吸，可提及' : '该商品无磁吸环，严禁出现磁吸/MagSafe'}`,
    funnelInstruction,
    benchmarkTitle ? `用户提供的对标爆款参考（学习其“泛人群痛点筛人→转化”结构，严禁抄袭）：${benchmarkTitle}` : '',
    direction && direction !== benchmarkTitle ? `用户指定选题方向/补充想法：${direction}` : '',
    recentTitleOpenings.length ? `全店近7天已有标题（严禁重复或前10字雷同）：${recentTitleOpenings.slice(0, 12).join(' | ')}` : '',
    mergedNeg.length ? `绝对禁词与合规红线：${mergedNeg.join('、')}` : '',
    `请直接输出紧凑合法 JSON（不要冗长思考，无指定方向时 4 条必须跨引擎混搭：1~2 条走「从夯到拉/配色怎么搭/跨品好物合集/配件红黑榜」借势破权重，至少 1 条走「素颜晒单」纯图零文字高赞晒单流，其余走「颜值氛围/反差吐槽/多色PK/凡尔赛反转」；有指定方向时 100% 围绕方向展开；innerAssetIds 必含 ≥2 张 M/S 本品实拍，严禁出现“左下角/搜同款”斜杠）：{"topics":[{"topic":"≤22字高互动活人标题(如:苹果18勃艮第红搭透黑壳无敌了 / 极简主义 冰川蓝 / 透明手机壳从夯到拉！)","funnelTier":"大盘破圈|精准种草","angleTag":"素颜晒单|从夯到拉|配色怎么搭|跨品好物合集|配件红黑榜|颜值氛围|反差吐槽|多色PK|凡尔赛反转|贬值账单|脆皮槽点|血泪惨状|灾祸分级|左右对照|生活微剧场","coverStyle":"clean|tier_list|douyin_punch|douyin_pill|xhs_note","coverAssetId":"从清单选1个最贴题封面编号(严禁选空壳当封面！素颜晒单/颜值/榜单/合集优先M/S真机上机实拍;痛点吐槽可用P痛点图)","innerAssetIds":["素颜晒单/颜值氛围禁止选P痛点图! 痛点吐槽最多1张P图","必须选1张M/S对症结构或侧边按键细节图","必须选1张M/S上机或配色信任图"],"coverMatchReason":"≤20字说明封面与选题如何呼应","painTrigger":"≤32字用户视角具体情绪/选壳纠结/损失落差","sellingPoint":"从商品真实卖点中取1个核心词≤10字","title":"活人感图文标题(有封面字时与封面一抛一接绝不复读;素颜晒单6~18字极简高级)","coverLines":["coverStyle=clean时必须返回[]; tier_list写排行榜主标6~12字(如:透明手机壳从夯到拉)+副标(如:实测6款不服来辩); douyin_pill写合集红条; douyin_punch写居中短字"],"tierRows":[{"rank":"夯","label":"本品核心卖点≤10字","sub":"≤12字锐评","highlight":true},{"rank":"顶级","label":"同品类参照款","sub":"锐评"},{"rank":"人上人","label":"大牌溢价款","sub":"锐评"},{"rank":"NPC","label":"鸡肋款","sub":"锐评"},{"rank":"拉完了","label":"踩坑避雷款","sub":"锐评"}],"body":"素颜晒单写6~38字一句随口补核心工艺(如:还是全包拍照键滴/还是全包软壳!/高透背板完全不泛白); 榜单/搭配/跨品合集写35~95字高信息密度清单+争议问句; 吐槽流写25~65字","script":"视频写4~10s脚本,否则留空","hashtags":["8~12个4层精准标签:第1层机型3~5个(苹果18/苹果18p/苹果18pm/苹果18promax)+第2层颜色2~3个(勃艮第酒红色/冰川蓝)+第3层品类工艺2~3个(iphone18透明手机壳/全包按键手机壳/苹果18手机壳推荐)+第4层风格1~2个(极简手机壳/高级感手机壳)"],"afterSearchKeywords":["2~3个≤12字看后搜词(含1个带机型+卖点/颜色词)"],"pinnedComment":"12~34字活人评论区随手安利(自然承接或补充同款款式,严禁复读痛点与出现左下角/搜同款斜杠)","slidePlan":[{"slotIndex":0,"wantRole":"上机实拍|配色展示|痛点损失|手持场景","wantTags":["画面词"],"overlayCopy":"图1封面短字(clean留空)"},{"slotIndex":1,"wantRole":"配色展示|上机实拍|对比实拍|结构防护","wantTags":["高透","原色"],"overlayCopy":"clean留空;榜单/搭配/合集/反差吐槽写4~10字短字"},{"slotIndex":2,"wantRole":"细节特写|结构防护|上机实拍","wantTags":["全包","按键","拍照键","透亮"],"overlayCopy":"clean留空;其他按需短字"},{"slotIndex":3,"wantRole":"手持场景|上机实拍|配色展示","wantTags":["酒红","实拍"],"overlayCopy":""}]}]}`,
  ].filter(Boolean).join('\n');

  const buildAgentFallbackPrompt = (reason) => [
    `【Agent 兜底 · 以图定题策划爆款选题】当前宿主默认大模型直连失败（${reason}），请你直接为商品「${ctxInfo.rawName}」（profileId: ${profile?.id || ''}）策划 ${safeCount} 个高质量爆款选题，严禁使用模板或货架词：`,
    userMsg,
    '',
    `完成后请调用本地 HTTP 接口将每条选题写入工作台（POST /ecom-autopilot/profiles/${encodeURIComponent(profile?.id || '')}/topics/save，body: { topic, funnelTier, angleTag, painTrigger, sellingPoint, title, coverLines, body, hashtags, afterSearchKeywords, pinnedComment, slidePlan }），写完后回复用户刷新即可。`,
  ].join('\n');

  const res = await callFastDshModel(dshCtx, {
    system: VIRAL_TOPIC_SYSTEM_PROMPT,
    user: userMsg,
    maxTokens: 20480,
    timeoutMs: 120000,
    light: true,
  });

  if (!res || !res.text) {
    const reason = res?.reason || '默认模型返回空';
    return {
      ok: false,
      needsAgentFallback: true,
      reason,
      agentPrompt: buildAgentFallbackPrompt(reason),
      topics: [],
      elapsedMs: Date.now() - started,
    };
  }

  try {
    const parsed = extractJsonObject(res.text);
    const rawList = Array.isArray(parsed?.topics) ? parsed.topics : (Array.isArray(parsed) ? parsed : []);
    const topics = rawList
      .map((item) => {
        const rawTier = String(item?.funnelTier || '').trim();
        const angle = clean(item?.angleTag || '真实种草').slice(0, 12);
        const formulaInfo = VALUE_FORMULA_META[angle] || null;
        const funnelTier = rawTier === '大盘破圈' || /素颜|晒单|从夯到拉|配色|合集|红黑榜|颜值|氛围|反差|凡尔赛|贬值|账单|脆皮|血泪|惨状|损失|经历|槽点|翻车|意外|微剧|吐槽/.test(angle) ? '大盘破圈' : '精准种草';
        const rawCoverStyle = normalizeCoverStyle(item?.coverStyle || '');
        const rawCoverLines = (Array.isArray(item?.coverLines) ? item.coverLines : [])
          .map((l) => clean(l).slice(0, 20))
          .filter(Boolean)
          .slice(0, 2);
        const coverStyle = rawCoverStyle
          || (formulaInfo?.defaultCoverStyle === 'tier_list' ? 'tier_list' : (rawCoverLines.length === 0 ? 'clean' : (formulaInfo?.defaultCoverStyle || 'xhs_note')));
        const coverLines = coverStyle === 'clean' ? [] : (rawCoverLines.length > 0 ? rawCoverLines : (coverStyle === 'tier_list' ? [clean(item?.topic || item?.title || '透明手机壳从夯到拉').slice(0, 14)] : []));
        const parsedTierRows = normalizeTierRows(item?.tierRows || []);
        const tierRows = coverStyle === 'tier_list'
          ? (parsedTierRows.length >= 3 ? parsedTierRows : buildDefaultTierRows({ topic: item?.topic || '', angleTag: angle, sellingPoint: item?.sellingPoint || ctxInfo.spList[0] || '', colorHint: ctxInfo.colorHints[0] || '' }))
          : [];
        const fbSig = clean(item?.feedbackSignal || '').slice(0, 60);
        const rawHook = clean(item?.hookReason || item?.kocAngle || item?.painTrigger || '').slice(0, 100);
        const topicText = clean(item?.topic || '').replace(/^["'「【]+|["'」】]+$/g, '').slice(0, 36);
        const copyTitle = clean(item?.title || '').replace(/^["'「【]+|["'」】]+$/g, '').slice(0, carrier === 'card' ? 56 : 36);
        const rawTags = (Array.isArray(item?.hashtags) ? item.hashtags : [])
          .map((h) => clean(String(h || '').replace(/^#+/, '').trim()))
          .filter(Boolean);
        const hashtags = carrier === 'note'
          ? buildLayeredNoteHashtags({
            tags: rawTags,
            phoneModel: ctxInfo.phoneModel,
            colorHints: ctxInfo.colorHints,
            sellingPoints: ctxInfo.spList,
            title: copyTitle || topicText,
            body: clean(item?.body || ''),
            angleTag: angle,
            isMagSafe: ctxInfo.isMagSafe,
            negativeKeywords: mergedNeg,
            minCount: 8,
            maxCount: 12,
          })
          : alignModelHashtags(rawTags, ctxInfo.phoneModel, 8);
        const afterSearchKeywords = (Array.isArray(item?.afterSearchKeywords) ? item.afterSearchKeywords : [])
          .map((k) => clean(String(k || '').replace(/^#+/, '').trim()).slice(0, 12))
          .filter(Boolean)
          .slice(0, 3);
        const slidePlan = normalizeSlidePlan(item?.slidePlan, carrier === 'video' ? 3 : 5).map((sl) => ({
          ...sl,
          overlayCopy: coverStyle === 'clean' ? '' : clean(sl.overlayCopy || '').slice(0, 24),
        }));
        const scenePreference = normalizeScenePreference(item?.scenePreference);
        const slideCopies = carrier === 'note' && coverStyle !== 'clean' && slidePlan.length > 0
          ? slidePlan.map((sl, si) => (si === 0 ? (coverLines[0] || sl.overlayCopy || '') : (sl.overlayCopy || '')))
          : [];

        // 解析大模型以图定题直选的 coverAssetId 与 innerAssetIds
        const rawCoverId = String(item?.coverAssetId || '').trim().toUpperCase().replace(/^\[|\]$/g, '');
        const resolvedCoverEntry = focusedAsset
          || visualCatalog.byAssetId.get(rawCoverId)
          || visualCatalog.byFilename.get(String(item?.coverImage || '').trim())
          || null;
        const preferredCoverImage = resolvedCoverEntry?.filename || (focusCoverImage ? String(focusCoverImage).trim() : '');
        const preferredInnerImages = (Array.isArray(item?.innerAssetIds) ? item.innerAssetIds : [])
          .map((aid) => {
            const k = String(aid || '').trim().toUpperCase().replace(/^\[|\]$/g, '');
            return visualCatalog.byAssetId.get(k)?.filename || '';
          })
          .filter((fn) => fn && fn !== preferredCoverImage);
        const coverMatchReason = clean(item?.coverMatchReason || '').slice(0, 48);

        const stripRoboticSlash = (txt) => String(txt || '')
          .replace(/[，,、\s]*(想要)?左下角\s*[/／]\s*搜同款[~～!！。.]*/g, '')
          .replace(/\s{2,}/g, ' ')
          .trim();
        return {
          topic: topicText,
          funnelTier,
          angleTag: angle,
          painTrigger: clean(item?.painTrigger || '').slice(0, 100),
          feedbackSignal: fbSig,
          conversionHook: clean(item?.conversionHook || '').slice(0, 120),
          sellingPoint: clean(item?.sellingPoint || ctxInfo.spList[0] || '').slice(0, 20),
          hookReason: fbSig && rawHook && !rawHook.includes(fbSig) ? `${fbSig}｜${rawHook}`.slice(0, 120) : (rawHook || fbSig),
          visualSuggestion: clean(item?.visualSuggestion || coverMatchReason || '').slice(0, 90),
          title: copyTitle || topicText,
          coverStyle,
          coverLines,
          tierRows,
          body: stripRoboticSlash(clean(item?.body || '')).slice(0, 700),
          script: stripRoboticSlash(clean(item?.script || '')).slice(0, 700),
          hashtags,
          afterSearchKeywords,
          pinnedComment: stripRoboticSlash(clean(item?.pinnedComment || '')).slice(0, 180),
          slideCopies,
          slidePlan,
          scenePreference,
          preferredCoverImage,
          preferredInnerImages,
          coverMatchReason,
        };
      })
      .filter((t) => t.topic.length >= 4);

    if (topics.length === 0) {
      const reason = '默认模型未输出有效选题列表';
      return {
        ok: false,
        needsAgentFallback: true,
        reason,
        agentPrompt: buildAgentFallbackPrompt(reason),
        topics: [],
        elapsedMs: Date.now() - started,
      };
    }

    return {
      ok: true,
      needsAgentFallback: false,
      topics: topics.slice(0, safeCount),
      model: res.model || '',
      engine: `dsh-default-llm (${res.model || 'default'})`,
      elapsedMs: Date.now() - started,
    };
  } catch (err) {
    const reason = `默认模型输出 JSON 解析失败：${String(err?.message || err).slice(0, 100)}`;
    return {
      ok: false,
      needsAgentFallback: true,
      reason,
      agentPrompt: buildAgentFallbackPrompt(reason),
      topics: [],
      elapsedMs: Date.now() - started,
    };
  }
}

// Step 2（纯 LLM，不用模板）：基于 Step 1 选定的唯一选题与漏斗层级，调用 DSH 默认大模型定向创作文案 + 置顶神评转化话术；失败转 Agent 兜底
export async function generateCarrierCopyWithLlm({
  dshCtx = null,
  profile,
  sceneLibrary = [],
  topic = '',
  funnelTier = '',
  angleTag = '',
  painTrigger = '',
  conversionHook = '',
  sellingPoint = '',
  hookReason = '',
  carrier = 'note',
  noteType = 'cart',
  userHint = '',
  coverImage = '',
  recentTitleOpenings = [],
  negativeKeywords = [],
  complianceRedlines = [],
} = {}) {
  const started = Date.now();
  const safeCarrier = carrier === 'video' ? 'video' : (carrier === 'card' ? 'card' : 'note');
  const mergedNeg = mergeRedlineKeywords(negativeKeywords, complianceRedlines);
  const ctxInfo = extractCleanProductContext(profile, mergedNeg);
  const clean = (t) => stripFalseMagText(String(t || '').trim(), ctxInfo.isMagSafe, mergedNeg);
  const resolvedTier = funnelTier === '大盘破圈' || /素颜|晒单|从夯到拉|配色|合集|红黑榜|颜值|氛围|反差|凡尔赛|贬值|账单|脆皮|血泪|惨状|槽点|翻车|意外|微剧|吐槽/.test(`${angleTag} ${topic}`) ? '大盘破圈' : '精准种草';
  const formulaMeta = VALUE_FORMULA_META[String(angleTag || '').trim()] || null;
  const lockedCover = coverImage ? describeCoverAsset(profile, sceneLibrary, coverImage) : null;
  const visualCatalog = buildVisualAssetCatalog(profile, sceneLibrary, safeCarrier);

  const schemaPrompt = safeCarrier === 'card'
    ? '{"title":"抖店高转化商品卡标题≤56字符单位(严禁违禁词)","coverLines":["首图主大字4~8字","首图副短句6~12字"],"fabeSlides":[{"slotIndex":0,"role":"hook","lines":["主大字","副短句"]},{"slotIndex":1,"role":"F","lines":["核心卖点短句","细节短句"]},{"slotIndex":2,"role":"A","lines":["材质/工艺优势","真实体验"]},{"slotIndex":3,"role":"B","lines":["给用户带来的爽点","日常场景"]},{"slotIndex":4,"role":"E","lines":["真机实拍背书","下单安心点"]}],"slidePlan":[{"slotIndex":0,"intent":"首图钩子","wantRole":"结构防护|细节特写|配色展示|上机实拍|手持场景|对比实拍","wantTags":["2~3个画面关键词如软边/拍照键/酒红"],"overlayCopy":"主大字","needBgSwap":false}],"scenePreference":{"spaceType":"咖啡馆|工位桌搭|居家卧室|居家客厅|居家餐桌|穿衣镜|车内通勤|商务酒店|户外街拍|日常桌面","mood":"画面生活氛围","audienceSignal":"喂给平台的人群标签信号","needBgSwap":false},"visualSuggestion":"≤40字建议优先勾选哪几张商品底图作为主图"}'
    : safeCarrier === 'video'
      ? '{"title":"8~22字真人感视频标题(大盘破圈要克制悬念感)","coverLines":["4~10字强痛点/情绪大字字幕","可选第二行"],"script":"4~10秒超短高完播分镜脚本(大盘破圈:1秒生活意外/槽点冲击→推近特写痛点→情绪反差; 精准种草:3秒钩子→真机实拍→互动收尾)","body":"15~65字克制真实口语简介(大盘破圈0硬广)","hashtags":["大盘泛词1(如苹果手机)","大盘泛词2(如手机壳)","精准痛点/机型词3","...共5~8个"],"pinnedComment":"15~40字置顶神评软转化话术(发布后放评论区置顶配新壳实拍图精准收割)","coverAssetId":"若未锁定封面则从清单选1个最贴题封面编号","slidePlan":[{"slotIndex":0,"intent":"封面视觉钩子","wantRole":"痛点损失|结构防护|细节特写|配色展示|上机实拍|手持场景|对比实拍","wantTags":["2~3个封面画面词如磨损/拍照键/软边"],"overlayCopy":"封面大字","needBgSwap":false}],"scenePreference":{"spaceType":"居家餐桌|咖啡馆|工位桌搭|居家卧室|居家客厅|穿衣镜|车内通勤|商务酒店|户外街拍|日常桌面","mood":"视频生活氛围","audienceSignal":"喂给平台的人群信号","needBgSwap":false},"visualSuggestion":"≤40字建议选哪张底图/痛点图作封面"}'
      : '{"title":"8~22字真人感标题(有封面字时与封面一抛一接，严禁货架词)","coverStyle":"clean|tier_list|douyin_punch|douyin_pill|xhs_note","coverLines":["coverStyle=clean时必须返回[]; tier_list写榜单标题; douyin_punch写居中短字; douyin_pill写红条标题"],"tierRows":[{"rank":"夯","label":"本品核心卖点","sub":"锐评","highlight":true},{"rank":"顶级","label":"参照款","sub":"锐评"},{"rank":"人上人","label":"溢价大牌款","sub":"锐评"},{"rank":"NPC","label":"鸡肋款","sub":"锐评"},{"rank":"拉完了","label":"踩坑款","sub":"锐评"}],"body":"素颜晒单写6~38字一句补核心工艺; 榜单/搭配/合集写35~95字高信息密度清单+争议问句; 吐槽流写25~65字","hashtags":["8~12个4层精准标签:第1层机型3~5个(苹果18/苹果18p/苹果18pm/苹果18promax)+第2层颜色2~3个(勃艮第酒红色/冰川蓝)+第3层品类工艺2~3个(iphone18透明手机壳/全包按键手机壳/苹果18手机壳推荐)+第4层风格1~2个(极简手机壳/高级感手机壳)"],"afterSearchKeywords":["≤12字长尾看后搜词1","≤12字看后搜词2","≤12字看后搜词3"],"pinnedComment":"12~34字置顶神评软转化话术(自然带emoji,严禁复读痛点与出现左下角/搜同款斜杠)","coverAssetId":"若未锁定封面则从清单选1个最贴题封面编号","innerAssetIds":["从清单选2~3个内页编号"],"slidePlan":[{"slotIndex":0,"intent":"封面痛点/钩子","wantRole":"上机实拍|配色展示|痛点损失|手持场景","wantTags":["2~3个画面关键词"],"overlayCopy":"封面大字(clean留空)","needBgSwap":false},{"slotIndex":1,"intent":"解法证据","wantRole":"配色展示|结构防护|细节特写|上机实拍","wantTags":["关键词"],"overlayCopy":"clean留空;其他按需短字","needBgSwap":false},{"slotIndex":2,"intent":"真机实拍信任","wantRole":"细节特写|结构防护|上机实拍","wantTags":["关键词"],"overlayCopy":"","needBgSwap":false},{"slotIndex":3,"intent":"日常代入","wantRole":"手持场景|上机实拍","wantTags":["关键词"],"overlayCopy":"","needBgSwap":false}],"scenePreference":{"spaceType":"居家餐桌|咖啡馆|工位桌搭|居家卧室|居家客厅|穿衣镜|车内通勤|商务酒店|户外街拍|日常桌面","mood":"生活语境氛围","audienceSignal":"喂给平台的人群信号","needBgSwap":false},"visualSuggestion":"≤40字建议挑哪几张商品底图（图1封面+图2~N细节）才能图文一致"}';

  const lockedCoverDirective = lockedCover
    ? `【用户已锁定的封面实拍图（最高优先级！标题、封面大字、正文开头必须与该图真实画面 100% 呼应，严禁文不对图！）】：名称「${lockedCover.name}」｜角色「${lockedCover.role || '实拍'}」${lockedCover.tags.length ? `｜标签:${lockedCover.tags.join('/')}` : ''}${lockedCover.visualDesc ? `｜画面细节:${lockedCover.visualDesc}` : ''}${lockedCover.visualHook ? `｜视觉钩子:${lockedCover.visualHook}` : ''}`
    : '';

  const copyPriceAnchorLine = profile?.minPrice
    ? `【价格价值锚点（按需自然提，严禁机械复读）】本品约 ¥${Number(profile.minPrice).toFixed(1)}，仅在贬值/算账类选题自然带出保值反差；其余选题重在活人情绪与换壳安心感！`
    : '';
  const userMsg = [
    lockedCoverDirective,
    copyPriceAnchorLine,
    `已拍板的唯一选题：${topic}`,
    `漏斗层级（封面抛突发情绪 × 标题自然拐到手机壳 × 活人短正文 × 后2~3张本品实拍 × 真人神评收口）：${resolvedTier}`,
    angleTag ? `场景价值母公式：${angleTag}${formulaMeta ? `（心理杠杆：${formulaMeta.lever}）` : ''}` : '',
    formulaMeta ? `本公式专项创作与视觉锤要求：${formulaMeta.copyDirective}；视觉锤：${formulaMeta.visualHammer}` : '',
    painTrigger ? `用户视角的具体损失/痛点触发器（用活人口语与情绪，严禁看图说话腔）：${painTrigger}` : '',
    conversionHook ? `痛点→产品价值/置顶评论收割路径：${conversionHook}` : '',
    sellingPoint ? `最终承接转化的商品卖点（自然融入，绝不背参数）：${sellingPoint}` : `商品核心卖点：${ctxInfo.spList.join('、')}`,
    hookReason ? `平台反馈与人群信号目标：${hookReason}` : '',
    `目标商品：${ctxInfo.rawName}${ctxInfo.priceText ? `（${ctxInfo.priceText}）` : ''}`,
    ctxInfo.phoneModel ? `适配机型：${ctxInfo.phoneModel}` : '',
    ctxInfo.colorHints.length ? `可选颜色/款式：${ctxInfo.colorHints.join('、')}` : '',
    visualCatalog.promptBlock,
    visualCatalog.sceneSpacesLine,
    safeCarrier === 'note' ? `发布形式：${noteType === 'organic' ? '非挂车种草图文（正文不出现小黄车字样，保持极高活人感，置顶神评自然安利引导搜同款）' : '挂车带货图文（封面抛情绪×标题拐到壳×30~75字活人短正文，靠实拍图与真人置顶神评自然承接下单）'}` : '',
    `磁吸事实约束：${ctxInfo.isMagSafe ? '该商品带磁吸' : '该商品无磁吸环，严禁出现磁吸/MagSafe'}`,
    userHint ? `用户补充要求：${userHint}` : '',
    recentTitleOpenings.length ? `全店近7天已有标题（严禁重复或开头10字雷同）：${recentTitleOpenings.slice(0, 12).join(' | ')}` : '',
    mergedNeg.length ? `绝对禁词与合规红线：${mergedNeg.join('、')}` : '',
    `请直接输出紧凑合法 JSON（不要冗长思考，封面6~12字情绪大字×标题双簧呼应绝不复读，innerAssetIds 必含 ≥2 张 M/S 本品实拍，pinnedComment 严禁复读痛点与出现左下角/搜同款斜杠）：${schemaPrompt}`,
  ].filter(Boolean).join('\n');

  const buildAgentFallbackPrompt = (reason) => [
    `【Agent 兜底 · 定向创作「${resolvedTier}」高人感${safeCarrier === 'card' ? '商品卡' : safeCarrier === 'video' ? '视频' : '图文'}文案与置顶神评】当前宿主默认大模型直连失败（${reason}），请你围绕已定选题「${topic}」直接创作，严禁使用模板：`,
    userMsg,
    '',
    `完成后请调用本地 HTTP 接口回写工作台（POST /ecom-autopilot/profiles/${encodeURIComponent(profile?.id || '')}/topics/save，body 包含 topic、funnelTier: "${resolvedTier}"、carrier: "${safeCarrier}" 及对应文案与 pinnedComment），完成后告知用户刷新。`,
  ].join('\n');

  const res = await callFastDshModel(dshCtx, {
    system: VIRAL_COPY_SYSTEM_PROMPT,
    user: userMsg,
    maxTokens: 16384,
    timeoutMs: 110000,
    light: true,
  });

  if (!res || !res.text) {
    const reason = res?.reason || '默认模型返回空';
    return {
      ok: false,
      needsAgentFallback: true,
      reason,
      agentPrompt: buildAgentFallbackPrompt(reason),
      copy: null,
      elapsedMs: Date.now() - started,
    };
  }

  try {
    const parsed = extractJsonObject(res.text);
    const title = clean(parsed?.title || '').replace(/^["'「【]+|["'」】]+$/g, '');
    if (!title) {
      const reason = '默认模型未输出有效标题';
      return {
        ok: false,
        needsAgentFallback: true,
        reason,
        agentPrompt: buildAgentFallbackPrompt(reason),
        copy: null,
        elapsedMs: Date.now() - started,
      };
    }

    const rawCopyCoverStyle = normalizeCoverStyle(parsed?.coverStyle || '');
    const rawCopyCoverLines = (Array.isArray(parsed?.coverLines) ? parsed.coverLines : [])
      .map((l) => clean(l).slice(0, 16))
      .filter(Boolean)
      .slice(0, 2);
    const copyCoverStyle = rawCopyCoverStyle
      || (formulaMeta?.defaultCoverStyle === 'tier_list' ? 'tier_list' : (rawCopyCoverLines.length === 0 ? 'clean' : (formulaMeta?.defaultCoverStyle || 'xhs_note')));
    const coverLines = copyCoverStyle === 'clean' ? [] : (rawCopyCoverLines.length > 0 ? rawCopyCoverLines : (copyCoverStyle === 'tier_list' ? [title.slice(0, 14)] : []));
    const parsedCopyTiers = normalizeTierRows(parsed?.tierRows || []);
    const copyTierRows = copyCoverStyle === 'tier_list'
      ? (parsedCopyTiers.length >= 3 ? parsedCopyTiers : buildDefaultTierRows({ topic, angleTag, sellingPoint: sellingPoint || ctxInfo.spList[0] || '', colorHint: ctxInfo.colorHints[0] || '' }))
      : [];
    const rawCopyTags = (Array.isArray(parsed?.hashtags) ? parsed.hashtags : [])
      .map((h) => clean(String(h || '').replace(/^#+/, '').trim()))
      .filter(Boolean);
    const hashtags = safeCarrier === 'note'
      ? buildLayeredNoteHashtags({
        tags: rawCopyTags,
        phoneModel: ctxInfo.phoneModel,
        colorHints: ctxInfo.colorHints,
        sellingPoints: ctxInfo.spList,
        title,
        body: clean(parsed?.body || ''),
        angleTag,
        isMagSafe: ctxInfo.isMagSafe,
        negativeKeywords: mergedNeg,
        minCount: 8,
        maxCount: 12,
      })
      : alignModelHashtags(rawCopyTags, ctxInfo.phoneModel, 8);
    const afterSearchKeywords = (Array.isArray(parsed?.afterSearchKeywords) ? parsed.afterSearchKeywords : [])
      .map((k) => clean(String(k || '').replace(/^#+/, '').trim()).slice(0, 12))
      .filter(Boolean)
      .slice(0, 3);
    const fabeSlides = Array.isArray(parsed?.fabeSlides)
      ? parsed.fabeSlides.slice(0, 5).map((sl, si) => ({
        slotIndex: si,
        role: String(sl?.role || ['hook', 'F', 'A', 'B', 'E'][si] || 'F'),
        label: ['首图钩子', '图2 卖点', '图3 优势', '图4 体验', '图5 实拍'][si] || `图${si + 1}`,
        lines: (Array.isArray(sl?.lines) ? sl.lines : []).map((l) => clean(l).slice(0, 18)).filter(Boolean).slice(0, si === 0 ? 2 : 3),
      }))
      : [];

    const slidePlan = normalizeSlidePlan(parsed?.slidePlan, safeCarrier === 'video' ? 3 : 5).map((sl) => ({
      ...sl,
      overlayCopy: copyCoverStyle === 'clean' ? '' : clean(sl.overlayCopy || '').slice(0, 24),
    }));
    const scenePreference = normalizeScenePreference(parsed?.scenePreference);
    const slideCopies = safeCarrier === 'note' && copyCoverStyle !== 'clean' && slidePlan.length > 0
      ? slidePlan.map((sl, si) => (si === 0 ? (coverLines[0] || sl.overlayCopy || '') : (sl.overlayCopy || '')))
      : [];

    const rawCopyCoverId = String(parsed?.coverAssetId || '').trim().toUpperCase().replace(/^\[|\]$/g, '');
    const resolvedCopyCover = lockedCover
      || visualCatalog.byAssetId.get(rawCopyCoverId)
      || null;
    const preferredCoverImage = resolvedCopyCover?.filename || (coverImage ? String(coverImage).trim() : '');
    const preferredInnerImages = (Array.isArray(parsed?.innerAssetIds) ? parsed.innerAssetIds : [])
      .map((aid) => {
        const k = String(aid || '').trim().toUpperCase().replace(/^\[|\]$/g, '');
        return visualCatalog.byAssetId.get(k)?.filename || '';
      })
      .filter((fn) => fn && fn !== preferredCoverImage);

    const stripCopySlash = (txt) => String(txt || '')
      .replace(/[，,、\s]*(想要)?左下角\s*[/／]\s*搜同款[~～!！。.]*/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    const copy = {
      carrier: safeCarrier,
      funnelTier: resolvedTier,
      title: safeCarrier === 'card' ? truncateDouyinTitle(title, 56) : title.slice(0, 36),
      preferredCoverImage,
      preferredInnerImages,
      coverStyle: copyCoverStyle,
      coverLines: coverLines.map((l) => String(l || '').slice(0, 20)),
      tierRows: copyTierRows,
      slideCopies,
      slidePlan,
      scenePreference,
      body: stripCopySlash(clean(parsed?.body || '')),
      script: stripCopySlash(clean(parsed?.script || '')),
      hashtags,
      afterSearchKeywords,
      pinnedComment: stripCopySlash(clean(parsed?.pinnedComment || '')).slice(0, 180),
      fabeSlides,
      visualSuggestion: clean(parsed?.visualSuggestion || '').slice(0, 90),
    };

    return {
      ok: true,
      needsAgentFallback: false,
      copy,
      model: res.model || '',
      engine: `dsh-default-llm (${res.model || 'default'})`,
      elapsedMs: Date.now() - started,
    };
  } catch (err) {
    const reason = `默认模型输出 JSON 解析失败：${String(err?.message || err).slice(0, 100)}`;
    return {
      ok: false,
      needsAgentFallback: true,
      reason,
      agentPrompt: buildAgentFallbackPrompt(reason),
      copy: null,
      elapsedMs: Date.now() - started,
    };
  }
}

// ── 第一性原理「人·货·场」0-Token 智能配图与配场引擎 ──────────────────────────
// 选题（人）定分镜意图 → 按图位意图从档案语义图池 + 全店共享痛点图自动挑 1~5 张最对题底图（货）
// + 从全店实拍场景库自动挑 1 张最契合生活语境/人群信号的实拍场景图（场），并融入赛马榜出单归因加权。
export function matchMediaAndSceneForTopic({
  profile = null,
  sourceImageSetId = '',
  sceneLibrary = [],
  raceMetrics = [],
  carrier = 'note',
  topic = '',
  title = '',
  body = '',
  painTrigger = '',
  sellingPoint = '',
  funnelTier = '',
  slidePlan = [],
  scenePreference = null,
  preferredCoverImage = '',
  preferredInnerImages = [],
  excludeCoverFiles = [],
  coverMatchReason = '',
  maxImages = 4,
} = {}) {
  const safeCarrier = carrier === 'video' ? 'video' : (carrier === 'card' ? 'card' : 'note');
  const contextText = `${topic} ${title} ${body} ${painTrigger} ${sellingPoint} ${scenePreference?.spaceType || ''} ${scenePreference?.mood || ''} ${scenePreference?.audienceSignal || ''}`.toLowerCase();
  const isPainProtect = /防摔|保护|磨损|掉漆|划痕|刮花|磕|摔|拍照键|相机按键|软边|全包|发黄|裸奔|挡灾|灾祸|护机|镜头框|二手|以旧换新|保值|掉价|贬值|砍价|边框|脆皮|血泪|变形/.test(contextText);
  const isLossShowcase = /磨损|掉漆|划痕|刮花|磕损|磕坏|变形|二手|以旧换新|保值|掉价|贬值|砍价|发黄|多张|血泪|惨状|灾祸|分级|账单/.test(contextText);
  const isColorAesthetic = /素颜|晒单|配色|酒红|勃艮第|樱桃红|冰川蓝|透黑|原色|显白|颜值|对镜|穿搭|极简|高透|透明|百看不腻|高级|无敌/.test(contextText);
  const isPureAestheticShowcase = isColorAesthetic && !isLossShowcase && !/痛点|吐槽|避雷|翻车|惨状|划痕|掉漆|磨损|防摔|磕|摔/.test(`${topic} ${title} ${painTrigger}`);
  const isCompareChoice = /对比|大选|哪个|帮选|测评|区别|踩坑|避雷|发灰/.test(contextText);

  // 1. 整理候选底图池（货）：本品套图 + SKU 图，图文/视频额外纳入全店共享痛点损失图（商品卡严禁混入痛点图）
  const sets = Array.isArray(profile?.imageSets) ? profile.imageSets : [];
  const activeSet = (sourceImageSetId && sets.find((s) => s && s.id === sourceImageSetId)) || sets[0] || null;
  const rawMains = (activeSet && Array.isArray(activeSet.mainImages) && activeSet.mainImages.length > 0)
    ? activeSet.mainImages
    : (Array.isArray(profile?.mainImages) ? profile.mainImages : []);
  const imageMeta = (profile?.imageMeta && typeof profile.imageMeta === 'object') ? profile.imageMeta : {};

  const candidates = [];
  const seenFile = new Set();
  rawMains.forEach((fn, idx) => {
    if (!fn || seenFile.has(fn)) return;
    seenFile.add(fn);
    const meta = imageMeta[fn] || {};
    candidates.push({
      filename: fn,
      source: 'product_main',
      origIndex: idx,
      label: `主图${idx + 1}`,
      role: String(meta.role || '').trim(),
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      visualDesc: String(meta.visualDesc || '').trim(),
      visualHook: String(meta.visualHook || '').trim(),
      orders: 0,
      exposure: 0,
    });
  });
  const specImgMap = (activeSet && activeSet.specImages && typeof activeSet.specImages === 'object') ? activeSet.specImages : null;
  (profile?.specs || []).forEach((sp, sIdx) => {
    const fn = (specImgMap && sp?.color && specImgMap[sp.color]) || sp?.previewImg || '';
    if (!fn || seenFile.has(fn)) return;
    seenFile.add(fn);
    const meta = imageMeta[fn] || {};
    const extraTags = sp?.color ? [String(sp.color).trim()] : [];
    candidates.push({
      filename: fn,
      source: 'product_spec',
      origIndex: rawMains.length + sIdx,
      label: String(sp?.color || 'SKU').slice(0, 8),
      role: String(meta.role || '配色展示').trim(),
      tags: [...new Set([...(Array.isArray(meta.tags) ? meta.tags : []), ...extraTags])],
      visualDesc: String(meta.visualDesc || '').trim(),
      visualHook: String(meta.visualHook || '').trim(),
      orders: 0,
      exposure: 0,
    });
  });

  const libAll = Array.isArray(sceneLibrary) ? sceneLibrary : [];
  const painItems = libAll.filter((it) => it && it.image && it.assetKind === 'pain');
  if (safeCarrier !== 'card') {
    painItems.forEach((it, pIdx) => {
      if (seenFile.has(it.image)) return;
      seenFile.add(it.image);
      candidates.push({
        filename: it.image,
        source: 'pain_library',
        libraryId: it.id,
        origIndex: 1000 + pIdx,
        label: it.name || it.spaceType || '痛点图',
        role: '痛点损失',
        tags: [it.spaceType, it.name, ...(Array.isArray(it.audienceTags) ? it.audienceTags : []), it.notes].filter(Boolean),
        visualDesc: String(it.visualDesc || it.notes || '').trim(),
        visualHook: String(it.visualHook || '').trim(),
        orders: Number(it.orders) || 0,
        exposure: Number(it.exposure) || 0,
      });
    });
  }

  // 2. 赛马榜归因反哺：统计历史出单/高曝光的 coverRole 与 sceneLibraryId 加权
  const coverRoleBoost = new Map();
  const sceneRaceBoost = new Map();
  for (const r of (Array.isArray(raceMetrics) ? raceMetrics : [])) {
    if (!r || r.status === '已下架') continue;
    const sameProf = profile?.id && r.baseProfileId === profile.id ? 1.3 : 1;
    const ord = Number(r.orders) || 0;
    const exp = Number(r.exposure) || 0;
    const delta = ord > 0 ? Math.min(24, (14 + ord * 4) * sameProf) : (exp >= 300 ? Math.min(10, 6 * sameProf) : 0);
    if (delta <= 0) continue;
    if (r.coverRole) {
      coverRoleBoost.set(r.coverRole, Math.min(28, (coverRoleBoost.get(r.coverRole) || 0) + delta));
    }
    if (r.sceneLibraryId) {
      sceneRaceBoost.set(r.sceneLibraryId, Math.min(32, (sceneRaceBoost.get(r.sceneLibraryId) || 0) + delta));
    }
  }

  // 3. 确定逐图分镜计划（优先采用 Step 2 大模型产出的 slidePlan，无则按选题语义 0-Token 推断；严禁因 slidePlan 仅 3 步而截断已保存的 4~9 张配图）
  const cleanPreferredCover = String(preferredCoverImage || '').trim();
  const cleanPreferredInners = (Array.isArray(preferredInnerImages) ? preferredInnerImages : [])
    .map((x) => String(x || '').trim())
    .filter((fn) => fn && fn !== cleanPreferredCover);
  const preferredTotal = (cleanPreferredCover ? 1 : 0) + cleanPreferredInners.length;
  const normalizedInputPlan = normalizeSlidePlan(slidePlan, safeCarrier === 'video' ? 1 : 9);
  const defaultNoteCount = Math.max(
    Math.min(4, Math.max(3, rawMains.length)),
    normalizedInputPlan.length,
    preferredTotal,
  );
  let targetCount = safeCarrier === 'video'
    ? 1
    : (safeCarrier === 'card'
      ? Math.max(1, Math.min(9, Number(maxImages) || rawMains.length || 5))
      : Math.max(1, Math.min(9, Number(maxImages) || defaultNoteCount)));

  let effectivePlan = normalizedInputPlan.slice(0, targetCount);
  if (effectivePlan.length === 0) {
    const useMultiPainLead = safeCarrier === 'note' && isLossShowcase && painItems.length >= 2;
    const inferredRoles = (isPainProtect && !isPureAestheticShowcase)
      ? (useMultiPainLead
        ? [
          { intent: '损失具像化封面', wantRole: '痛点损失', wantTags: ['磨损', '掉漆', '划痕', '边框', '磕损', '拍照键'] },
          { intent: '多图损失视觉冲击', wantRole: '痛点损失', wantTags: ['磨损', '掉漆', '划痕', '边框', '发黄', '磕损'] },
          { intent: '软边/全包解法证据', wantRole: '结构防护', wantTags: ['软边', '全包', '拍照键', '边框', '镜头', '防摔'] },
          { intent: '真机上机实拍信任', wantRole: '上机实拍', wantTags: ['实拍', '上机', '原色'] },
          { intent: '日常手持代入', wantRole: '手持场景', wantTags: ['手持', '日常'] },
        ]
        : [
          { intent: '痛点/损失钩子', wantRole: safeCarrier !== 'card' ? '痛点损失' : '结构防护', wantTags: ['磨损', '掉漆', '划痕', '磕损', '拍照键', '软边', '全包', '防摔', '镜头'] },
          { intent: '防护结构证据', wantRole: '结构防护', wantTags: ['软边', '全包', '拍照键', '镜头', '边角'] },
          { intent: '工艺细节特写', wantRole: '细节特写', wantTags: ['细节', '特写', '按键', '手感'] },
          { intent: '真机上机实拍', wantRole: '上机实拍', wantTags: ['实拍', '上机', '原色'] },
          { intent: '日常手持代入', wantRole: '手持场景', wantTags: ['手持', '日常'] },
        ])
      : isColorAesthetic
        ? [
          { intent: '真机上机配色主视觉', wantRole: '上机实拍', wantTags: ['酒红', '勃艮第', '樱桃红', '冰川蓝', '透黑', '高透', '原色', '上机'] },
          { intent: '多角度高透配色质感', wantRole: '配色展示', wantTags: ['上机', '透感', '高透', '原色', '配色'] },
          { intent: '侧边全包按键细节特写', wantRole: '细节特写', wantTags: ['侧边', '按键', '拍照键', '全包', '软边', '细节', '手感'] },
          { intent: '日常手持氛围连拍', wantRole: '手持场景', wantTags: ['手持', '对镜', '车内', '咖啡', '穿搭'] },
          { intent: '防护结构补充', wantRole: '结构防护', wantTags: ['镜头', '全包', '软边'] },
        ]
        : isCompareChoice
          ? [
            { intent: '对比避坑封面', wantRole: safeCarrier !== 'card' ? '对比实拍' : '配色展示', wantTags: ['对比', '发黄', '发灰', '多款'] },
            { intent: '款式配色展示', wantRole: '配色展示', wantTags: ['配色', '原色'] },
            { intent: '核心细节特写', wantRole: '细节特写', wantTags: ['细节', '软边', '按键'] },
            { intent: '真机上机实拍', wantRole: '上机实拍', wantTags: ['实拍', '上机'] },
            { intent: '日常手持代入', wantRole: '手持场景', wantTags: ['手持'] },
          ]
          : [
            { intent: '封面主视觉', wantRole: '上机实拍', wantTags: ['上机', '实拍'] },
            { intent: '卖点细节证据', wantRole: '细节特写', wantTags: ['细节', '特写'] },
            { intent: '结构防护展示', wantRole: '结构防护', wantTags: ['全包', '防摔', '镜头'] },
            { intent: '日常手持代入', wantRole: '手持场景', wantTags: ['手持', '日常'] },
            { intent: '配色质感补充', wantRole: '配色展示', wantTags: ['配色'] },
          ];
    effectivePlan = inferredRoles.slice(0, targetCount).map((r, idx) => ({
      slotIndex: idx,
      intent: r.intent,
      wantRole: r.wantRole,
      wantTags: r.wantTags,
      overlayCopy: '',
      needBgSwap: false,
    }));
  } else if (safeCarrier === 'card' && rawMains.length > effectivePlan.length && targetCount > effectivePlan.length) {
    // 商品卡剩余主图位补齐为无字实拍补充位
    for (let k = effectivePlan.length; k < targetCount; k += 1) {
      effectivePlan.push({ slotIndex: k, intent: '实拍补充', wantRole: '', wantTags: [], overlayCopy: '', needBgSwap: false });
    }
  }

  // 4. 逐图位打分匹配底图（优先尊重「以图定题」直选封面与内页，同时对图文执行「必露本品实拍」代码级硬锁，杜绝 0 本品图）
  const usedFiles = new Set();
  const excludedCovers = new Set((Array.isArray(excludeCoverFiles) ? excludeCoverFiles : []).map((x) => String(x || '').trim()).filter(Boolean));
  const topicAnchorTokens = extractAnchorTokens([topic, title, painTrigger, sellingPoint]);
  const productCandidates = candidates.filter((c) => c.source !== 'pain_library');
  // 带货图文代码级硬锁：前 1~2 张放痛点/估价钩子，后面必须留足 ≥ 2 张本品实拍（1 张对症结构/细节 + 1 张上机/配色信任）
  const noteMinProdSlots = safeCarrier === 'note' ? Math.min(2, productCandidates.length, Math.max(1, targetCount - 1)) : 0;
  const noteMaxPainSlots = safeCarrier === 'note' ? Math.max(1, Math.min(2, targetCount - noteMinProdSlots)) : 0;
  let pickedPainCount = 0;

  // 若图文有效分镜少于目标图数（例如 slidePlan 仅 3 步而选题已配 4~9 张图），自动补齐本品解法与实拍槽位，严禁静默裁成 3 张
  const desiredNotePlanLen = safeCarrier === 'note' ? Math.min(targetCount, candidates.length) : effectivePlan.length;
  if (safeCarrier === 'note' && effectivePlan.length < desiredNotePlanLen) {
    const padDefaults = [
      { intent: '软边/结构解法证据', wantRole: '结构防护', wantTags: ['软边', '全包', '精孔', '镜头'] },
      { intent: '真机上机颜值信任', wantRole: '上机实拍', wantTags: ['上机', '酒红', '透亮', '实拍'] },
      { intent: '日常手持代入', wantRole: '手持场景', wantTags: ['手持', '日常', '配色'] },
      { intent: '工艺细节补充', wantRole: '细节特写', wantTags: ['细节', '特写', '按键', '手感'] },
      { intent: '配色实拍补充', wantRole: '配色展示', wantTags: ['配色', '原色', '实拍'] },
    ];
    let pCur = 0;
    while (effectivePlan.length < desiredNotePlanLen) {
      const pd = padDefaults[pCur % padDefaults.length];
      effectivePlan.push({
        slotIndex: effectivePlan.length,
        intent: pd.intent,
        wantRole: pd.wantRole,
        wantTags: pd.wantTags,
        overlayCopy: '',
        needBgSwap: false,
      });
      pCur += 1;
    }
  }

  const pickedSlots = [];

  const isEmptyCaseCandidate = (c) => {
    if (!c) return false;
    const blob = `${c.role || ''} ${c.label || ''} ${(c.tags || []).join(' ')} ${c.visualDesc || ''}`;
    return c.role === '空壳展示' || /空壳|壳内无手机|不含真机/.test(blob);
  };
  const isMountedPhoneCandidate = (c) => {
    if (!c || c.source === 'pain_library' || isEmptyCaseCandidate(c)) return false;
    const blob = `${c.role || ''} ${c.label || ''} ${(c.tags || []).join(' ')} ${c.visualDesc || ''}`;
    return c.role === '上机实拍' || /酒红上机|真机背面|真机实拍|上机实拍/.test(blob);
  };
  const allowEmptyCaseCover = /空壳/.test(contextText);

  for (let i = 0; i < effectivePlan.length; i += 1) {
    const sl = effectivePlan[i];
    const wantRole = String(sl.wantRole || '').trim();
    const wantTags = (Array.isArray(sl.wantTags) ? sl.wantTags : []).map((t) => String(t || '').trim().toLowerCase()).filter((t) => t.length >= 2);
    const remainingSlots = effectivePlan.length - i;
    const pickedProdCount = pickedSlots.filter((s) => s.source !== 'pain_library').length;
    const mustPickProductNow = safeCarrier === 'note' && productCandidates.length > 0
      && (pickedPainCount >= noteMaxPainSlots || (noteMinProdSlots - pickedProdCount) >= remainingSlots);
    const allowPain = safeCarrier !== 'card' && !mustPickProductNow && !isPureAestheticShowcase && (i === 0 || wantRole === '痛点损失');
    const pool = candidates.filter((c) => !usedFiles.has(c.filename) && (allowPain || c.source !== 'pain_library'));
    if (pool.length === 0) break;

    let best = null;
    let bestReason = '按原序顺位选用';

    // 优先 1：封面位尊重「以图定题 / 点图定题」显式直选封面；但图文封面执行「空壳禁令」硬锁（有真机上机实拍时严禁拿空壳当封面）
    if (i === 0 && cleanPreferredCover) {
      const hitPref = pool.find((c) => c.filename === cleanPreferredCover);
      const hasMountedAlternative = safeCarrier === 'note' && !allowEmptyCaseCover && pool.some((c) => isMountedPhoneCandidate(c));
      if (hitPref && !(isEmptyCaseCandidate(hitPref) && hasMountedAlternative)) {
        best = hitPref;
        bestReason = coverMatchReason || '以图定题直选封面';
      } else if (hitPref && isEmptyCaseCandidate(hitPref) && hasMountedAlternative) {
        if (!cleanPreferredInners.includes(hitPref.filename)) cleanPreferredInners.push(hitPref.filename);
      }
    }
    // 优先 2：内页位尊重「以图定题」直选内页顺序，但受「必露本品实拍」硬锁约束（痛点已达上限则跳过 P 图直接选 M/S 本品图）
    if (!best && i > 0 && cleanPreferredInners.length > 0) {
      const eligibleInner = cleanPreferredInners.find((fn) => {
        if (usedFiles.has(fn)) return false;
        const cand = candidates.find((c) => c.filename === fn);
        if (!cand) return false;
        if (safeCarrier === 'card' && cand.source === 'pain_library') return false;
        if (mustPickProductNow && cand.source === 'pain_library') return false;
        return true;
      });
      if (eligibleInner) {
        best = candidates.find((c) => c.filename === eligibleInner);
        bestReason = best.source !== 'pain_library' ? '以图定题本品解法实拍' : '以图定题衔接配图';
      }
    }

    if (!best) {
      best = pool[0];
      let bestScore = -1e9;
      for (const c of pool) {
        let sc = 0;
        const reasons = [];
        const cBlob = `${c.role} ${c.label} ${(c.tags || []).join(' ')} ${c.visualDesc || ''} ${c.visualHook || ''}`.toLowerCase();
        // 图文后半段强制选本品图时，优先「结构防护/细节特写」做解法证据，其次「上机实拍/配色展示/手持场景」做颜值信任
        if (mustPickProductNow) {
          if (pickedProdCount === 0 && (c.role === '结构防护' || c.role === '细节特写')) {
            sc += 42;
            reasons.push(`本品解法证据「${c.role}」`);
          } else if (pickedProdCount >= 1 && (c.role === '上机实拍' || c.role === '配色展示' || c.role === '手持场景')) {
            sc += 40;
            reasons.push(`本品实拍信任「${c.role}」`);
          }
        }
        if (wantRole && c.role === wantRole) {
          sc += 55;
          reasons.push(`命中「${wantRole}」`);
        } else if (wantRole === '痛点损失' && (c.role === '结构防护' || c.role === '细节特写' || c.role === '对比实拍')) {
          sc += 34;
          reasons.push(`保护痛点优选「${c.role}」`);
        } else if (i === 0 && isPainProtect && c.source === 'pain_library') {
          sc += 52;
          reasons.push('损失具像化痛点封面');
        } else if (i === 0 && isPainProtect && (c.role === '结构防护' || c.role === '细节特写')) {
          sc += 30;
          reasons.push(`契合新机保护「${c.role}」`);
        }

        // 关键词/标签与视觉画面描述语义命中
        let tagHits = 0;
        for (const tk of wantTags) {
          if (cBlob.includes(tk)) {
            sc += 16;
            tagHits += 1;
          }
        }
        for (const ct of (c.tags || [])) {
          const lct = String(ct || '').trim().toLowerCase();
          if (lct.length >= 2 && contextText.includes(lct)) {
            sc += 14;
            tagHits += 1;
            if (reasons.length < 2) reasons.push(`标签命中「${ct}」`);
          }
        }
        // 视觉描述/视觉钩子词命中（真正基于画面内容匹配！）
        if (c.visualDesc || c.visualHook) {
          const vBlob = `${c.visualDesc || ''} ${c.visualHook || ''}`.toLowerCase();
          let vHits = 0;
          for (const tok of topicAnchorTokens) {
            if (tok.length >= 2 && vBlob.includes(tok)) {
              sc += 18;
              vHits += 1;
            }
          }
          if (vHits > 0) reasons.unshift(`画面契合(${vHits})`);
          else sc += 4;
        }
        if (tagHits > 0 && reasons.length === 0) reasons.push('标签契合选题');

        // 赛马榜封面角色加权 + 图文封面禁选空壳硬锁（有真机上机图时优先真机上机实拍）
        if (i === 0 && safeCarrier === 'note' && !allowEmptyCaseCover) {
          if (isEmptyCaseCandidate(c)) {
            sc -= 120;
          } else if (isMountedPhoneCandidate(c) && !isPainProtect) {
            sc += 48;
            reasons.unshift('真机上机首选封面');
          }
        }
        if (i === 0 && c.role && coverRoleBoost.has(c.role)) {
          sc += coverRoleBoost.get(c.role);
          reasons.push('历史出单封面类型');
        }
        if (c.source === 'pain_library' && (c.orders > 0 || c.exposure >= 300)) {
          sc += c.orders > 0 ? 18 : 8;
        }
        // 同批多选题封面去重惩罚（确保 4 条选题各有不同封面）
        if (i === 0 && excludedCovers.has(c.filename)) {
          sc -= 85;
        }

        const tieBreak = Math.max(0, 1 - c.origIndex * 0.0005);
        const total = sc + tieBreak;
        if (total > bestScore) {
          bestScore = total;
          best = c;
          bestReason = reasons.length > 0 ? reasons.join(' · ') : (c.role ? `角色「${c.role}」` : '按套图顺位选用');
        }
      }
    }

    if (best.source === 'pain_library') pickedPainCount += 1;
    usedFiles.add(best.filename);
    pickedSlots.push({
      slotIndex: i,
      filename: best.filename,
      source: best.source,
      libraryId: best.libraryId || '',
      label: best.label,
      role: best.role || '',
      intent: sl.intent || (i === 0 ? '封面钩子' : `配图 ${i + 1}`),
      wantRole,
      overlayCopy: sl.overlayCopy || '',
      needBgSwap: Boolean(sl.needBgSwap),
      matchReason: bestReason,
    });
  }

  // 5. 自动匹配 1 张最契合选题与人群信号的实拍场景图（严格排除 pain 痛点图）
  const pureScenes = libAll.filter((it) => it && it.image && it.assetKind !== 'pain');
  let recommendedScene = null;
  if (pureScenes.length > 0) {
    const LIFE_SCENE_MAP = [
      { re: /吃.{0,2}饭|餐桌|饭店|餐厅|干饭|外卖|喝茶|聚餐/, spaces: ['居家餐桌', '咖啡馆', '日常桌面'], why: '契合日常用餐痛点语境' },
      { re: /二手|回收|验机|卖旧机|掉价|贬值|划痕|掉漆/, spaces: ['日常桌面', '工位桌搭', '居家客厅'], why: '契合验机检查与保值避坑语境' },
      { re: /床|睡前|卧室|醒来|充电|宅家|追剧/, spaces: ['居家卧室', '居家客厅'], why: '契合居家生活语境' },
      { re: /办公|工位|书桌|电脑|键盘|职场|上班/, spaces: ['工位桌搭', '日常桌面'], why: '强化职场人群算法信号' },
      { re: /车|开车|副驾|通勤|地铁|下车/, spaces: ['车内通勤'], why: '强化通勤有车人群信号' },
      { re: /对镜|穿搭|显白|配色|酒红|冰川蓝|樱桃红|出门|逛街/, spaces: ['穿衣镜', '咖啡馆', '户外街拍'], why: '强化颜值穿搭人群信号' },
      { re: /酒店|出差|旅行|旅途|民宿/, spaces: ['商务酒店'], why: '契合差旅出行语境' },
    ];
    let bestSc = null;
    let bestScScore = -1;
    let bestScReason = '';
    for (const sc of pureScenes) {
      let pts = 0;
      const whyList = [];
      if (sc.source === 'real_shot') pts += 40;
      const spType = String(sc.spaceType || '');
      const scBlob = `${sc.name || ''} ${spType} ${(sc.audienceTags || []).join(' ')} ${sc.notes || ''}`.toLowerCase();
      if (/电梯|广告|走廊|楼梯|杂乱/.test(scBlob)) {
        pts -= 55;
      } else if (/咖啡|车内|穿衣镜|卧室|酒店|窗边/.test(scBlob)) {
        pts += 6;
      }
      if (scenePreference?.spaceType && (spType === scenePreference.spaceType || scBlob.includes(scenePreference.spaceType.toLowerCase()))) {
        pts += 46;
        whyList.push(`命中剧本建议「${sc.spaceType}」`);
      }
      for (const rule of LIFE_SCENE_MAP) {
        if (!rule.re.test(contextText)) continue;
        const matchRank = rule.spaces.findIndex((s) => spType.includes(s) || scBlob.includes(s));
        if (matchRank >= 0) {
          pts += Math.max(16, 38 - matchRank * 10);
          whyList.push(rule.why);
          break;
        }
      }
      for (const tg of (sc.audienceTags || [])) {
        const ltg = String(tg || '').trim().toLowerCase();
        if (ltg.length >= 2 && contextText.includes(ltg)) {
          pts += 12;
          if (whyList.length < 2) whyList.push(`人群信号「${tg}」`);
        }
      }
      const raceB = sceneRaceBoost.get(sc.id) || 0;
      if (raceB > 0 || Number(sc.orders || 0) > 0) {
        pts += Math.max(raceB, Number(sc.orders || 0) > 0 ? 22 : 0);
        whyList.push('历史出单实拍场景');
      }
      if (pts > bestScScore) {
        bestScScore = pts;
        bestSc = sc;
        bestScReason = whyList.length > 0 ? whyList.slice(0, 2).join(' · ') : `实拍场景「${sc.spaceType || sc.name}」`;
      }
    }
    if (bestSc) {
      recommendedScene = {
        id: bestSc.id,
        name: bestSc.name || bestSc.spaceType || '实拍场景',
        spaceType: bestSc.spaceType || '',
        image: bestSc.image,
        audienceTags: bestSc.audienceTags || [],
        needBgSwap: Boolean(scenePreference?.needBgSwap),
        reason: bestScReason,
      };
    }
  }

  const coverSlot = pickedSlots[0] || null;
  const coverRole = coverSlot?.role || effectivePlan[0]?.wantRole || '';
  const summaryParts = [];
  if (coverSlot) summaryParts.push(`封面选「${coverSlot.label}」(${coverSlot.matchReason})`);
  if (recommendedScene) summaryParts.push(`场景配「${recommendedScene.name}」(${recommendedScene.reason})`);

  return {
    carrier: safeCarrier,
    slots: pickedSlots,
    selectedBaseImages: pickedSlots.map((s) => s.filename),
    recommendedScene,
    coverRole,
    summary: summaryParts.join('；'),
  };
}

/**
 * Discover available DSH LLM models & supported thinking levels.
 */
export async function listDshLlmModels(dshCtx) {
  const thinkingLevels = [
    { id: 'auto', label: '默认思考' },
    { id: 'none', label: '关闭思考' },
    { id: 'low', label: '低思考' },
    { id: 'medium', label: '中思考' },
    { id: 'high', label: '高思考' },
  ];
  let defaultSelection = null;
  const models = [];
  const seen = new Set();
  const addModel = (provider, model, label = '', efforts = []) => {
    const p = String(provider || '').trim();
    const m = String(model || '').trim();
    if (!m) return;
    const key = p ? `${p}::${m}` : m;
    if (seen.has(key)) return;
    seen.add(key);
    models.push({
      key,
      provider: p,
      model: m,
      label: String(label || m).trim(),
      efforts: Array.isArray(efforts) ? efforts.map((e) => String(e?.id || e || '')).filter(Boolean) : [],
    });
  };

  try {
    const adm = (typeof dshCtx?.get === 'function' ? dshCtx.get('agentDefaultModel') : null) || dshCtx?.agentDefaultModel;
    defaultSelection = adm?.currentSelection?.() || null;
    if (defaultSelection?.model) {
      addModel(
        defaultSelection.provider,
        defaultSelection.model,
        `${defaultSelection.model}（当前默认）`,
      );
    }
    const llm = (typeof dshCtx?.get === 'function' ? dshCtx.get('llm') : null) || dshCtx?.llm;
    if (llm) {
      const rawLists = [];
      // 1) DSH 官方标准目录协议：先 llm.listProviders()，再逐个 await llm.listModels(providerId)
      if (typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
        const provList = await Promise.resolve(llm.listProviders()).catch(() => []);
        if (Array.isArray(provList) && provList.length > 0) {
          const settled = await Promise.allSettled(provList.map(async (pv) => {
            const pvId = typeof pv === 'string'
              ? pv.trim()
              : String(pv?.id || pv?.provider || pv?.providerId || pv?.name || '').trim();
            if (!pvId) return [];
            const pvLabel = typeof pv === 'string'
              ? pvId
              : String(pv?.label || pv?.displayName || pv?.title || pv?.name || pvId).trim();
            const rows = await Promise.race([
              Promise.resolve(llm.listModels(pvId)).catch(() => []),
              new Promise((resolve) => setTimeout(() => resolve([]), 3000)),
            ]);
            if (!Array.isArray(rows)) return [];
            return rows.map((row) => ({
              provider: row?.provider || pvId,
              providerLabel: pvLabel,
              model: row?.id || row?.model || row?.name,
              label: row?.name || row?.label || row?.displayName || row?.id || row?.model,
              efforts: row?.reasoning?.efforts || row?.reasoning?.supportedEfforts || [],
            }));
          }));
          for (const s of settled) {
            if (s.status === 'fulfilled' && Array.isArray(s.value)) rawLists.push(...s.value);
          }
        }
      }
      // 2) 兼容无参 listModels() / getModels() / models / providers 属性
      if (rawLists.length === 0 && typeof llm.listModels === 'function') {
        const res = await Promise.resolve(llm.listModels()).catch(() => []);
        if (Array.isArray(res)) rawLists.push(...res);
      }
      if (typeof llm.getModels === 'function') {
        const res = await Promise.resolve(llm.getModels()).catch(() => []);
        if (Array.isArray(res)) rawLists.push(...res);
      }
      if (Array.isArray(llm.models)) rawLists.push(...llm.models);
      if (llm.providers) {
        const provs = typeof llm.providers.values === 'function'
          ? Array.from(llm.providers.values())
          : (Array.isArray(llm.providers) ? llm.providers : Object.values(llm.providers));
        for (const pv of provs) {
          const pvId = String(pv?.id || pv?.name || pv?.provider || '').trim();
          const pvLabel = String(pv?.label || pv?.displayName || pv?.name || pvId).trim();
          const pvModels = Array.isArray(pv?.models)
            ? pv.models
            : (pv?.models && typeof pv.models.values === 'function' ? Array.from(pv.models.values()) : []);
          for (const pm of pvModels) {
            rawLists.push({
              provider: pm?.provider || pvId,
              providerLabel: pvLabel,
              model: pm?.id || pm?.model || pm?.name,
              label: pm?.label || pm?.displayName || pm?.name || pm?.id || pm?.model,
              efforts: pm?.reasoning?.efforts || pm?.reasoning?.supportedEfforts || [],
            });
          }
        }
      }
      for (const item of rawLists) {
        if (!item) continue;
        const p = String(item.provider || item.providerId || defaultSelection?.provider || '').trim();
        const pLbl = String(item.providerLabel || p).trim();
        const m = String(item.model || item.id || item.name || '').trim();
        const lbl = String(item.label || item.displayName || item.name || m).trim();
        const eff = item.efforts || item.reasoning?.efforts || item.reasoning?.supportedEfforts || [];
        addModel(p, m, pLbl && !lbl.includes(pLbl) ? `${lbl} · ${pLbl}` : lbl, eff);
      }
    }
  } catch { /* ignore */ }

  if (models.length === 0) {
    models.push({ key: '', provider: '', model: '', label: '当前默认模型', efforts: [] });
  }
  return {
    defaultKey: models[0]?.key || '',
    defaultModel: defaultSelection?.model || '',
    models,
    thinkingLevels,
  };
}

function parsePolishModelKey(modelKey) {
  const s = String(modelKey || '').trim();
  if (!s) return { provider: '', model: '' };
  const idx = s.indexOf('::');
  if (idx >= 0) {
    return { provider: s.slice(0, idx).trim(), model: s.slice(idx + 2).trim() };
  }
  return { provider: '', model: s };
}

function sanitizePolishedText(str, maxLen = 1000) {
  let out = sanitizeBannedWords(String(str || '').trim());
  out = out.replace(/\s{3,}/g, '\n\n').trim();
  if (maxLen > 0 && out.length > maxLen) out = out.slice(0, maxLen).trim();
  return out;
}

function normalizePolishedTags(rawTags) {
  const arr = Array.isArray(rawTags)
    ? rawTags
    : String(rawTags || '').split(/[\s,，、#]+/);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const t = sanitizeBannedWords(String(item || '').replace(/^#+/, '').replace(/[#\[\]《》"'`]/g, '').trim()).trim();
    if (!t || t.length < 2 || t.length > 24) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * AI Copy Polishing for Replicate Modal ("文案" mode) and per-field ✨ buttons (title / body / hashtags).
 * Keeps the original topic & core idea unchanged, only polishes expression to be more conversational
 * and conversion-friendly:
 * - cart (挂车图文): KOL 好物推荐风格
 * - organic (非挂车图文): KOC 视角好物分享风格
 */
export async function polishNoteCopy({
  dshCtx = null,
  field = 'all',
  title = '',
  body = '',
  hashtags = [],
  noteType = 'cart',
  profile = null,
  modelKey = '',
  thinkingLevel = 'auto',
} = {}) {
  const safeField = ['title', 'body', 'hashtags', 'all'].includes(field) ? field : 'all';
  const safeNoteType = normalizeNoteType(noteType);
  const isCart = safeNoteType === 'cart';
  const origTitle = String(title || '').trim();
  const origBody = String(body || '').trim();
  const origTags = normalizePolishedTags(hashtags);

  const profName = String(profile?.shortTitle || profile?.title || '').trim();
  const profPoints = Array.isArray(profile?.sellingPoints) ? profile.sellingPoints.filter(Boolean).slice(0, 6) : [];
  const profFacts = `${profName} ${profPoints.join(' ')}`;
  const hasMagnetic = /磁吸|magsafe/i.test(profFacts);

  const personaRule = isCart
    ? [
      '【当前载体风格：挂车图文 → KOL 好物推荐类型】',
      '- 以懂行测评达人/好物推荐官的口吻来写：自然口语、节奏紧凑、直击痛点、突出实测亮点与性价比，结尾自然顺滑地引导点击左下角小黄车/同款链接下单，提升出单转化率。',
      '- 严禁生硬电视购物腔或机械套话（禁用“震撼来袭/强烈安利/家人们冲/赋能”等油腻词），要像真实熟人达人当面推荐。',
    ].join('\n')
    : [
      '【当前载体风格：非挂车图文 → KOC 视角好物分享类型】',
      '- 以真实普通人日常自用晒单、随手分享的 KOC 视角来写：真诚口语、细节真实、有生活代入感、主动聊一点真实使用感受或小提醒，结尾可用轻互动提问自然拉高点赞/收藏/评论率。',
      '- 严禁出现“点左下角/小黄车/链接/买它/下单”等任何硬广导购词，保持纯净种草分享感。',
    ].join('\n');

  const fieldInstruction = safeField === 'title'
    ? '【本次任务】只优化「标题」字段（严格不超过 20 个字，建议 10~20 字，口语有钩子、信息增量高、不标题党），返回 JSON：{"title":"..."}。'
    : safeField === 'body'
      ? '【本次任务】只优化「正文」字段（保留原选题与核心卖点，分段清晰、更口语好读、更容易出单/互动，60~260字），返回 JSON：{"body":"..."}。'
      : safeField === 'hashtags'
        ? '【本次任务】只优化「话题标签」字段（8~12个精准标签，覆盖机型/颜色/品类卖点/风格泛词，不带#号，严禁跨代串号与无中生有），返回 JSON：{"hashtags":["标签1","标签2",...]}。'
        : '【本次任务】同步优化「标题 + 正文 + 话题标签」全套文案（标题严格不超过 20 个字，三者主题一致、口语自然、转化更强），返回 JSON：{"title":"...","body":"...","hashtags":["标签1","标签2",...]}。';

  const systemPrompt = [
    '你是顶级抖音/小红书电商爆款文案润色专家。',
    '【最高铁律】',
    '1. 严格基于原文案优化：**选题和中心思想完全不变**，绝不另起炉灶或跑偏主题，只做表达润色，让语言更口语化、更真实自然、更容易出单转化。',
    '2. 绝对禁止违禁词（如：第一、最、顶级、绝对、100%、根治、全网最低等极限词）。',
    hasMagnetic ? '' : '3. 商品档案明确无磁吸功能，严禁凭空编造“磁吸/MagSafe”等不存在的卖点。',
    personaRule,
    fieldInstruction,
    '只输出严格合法的 JSON 对象，不要 markdown 代码块，不要任何解释文字。',
  ].filter(Boolean).join('\n');

  const userPrompt = [
    profName ? `【关联商品】${profName}` : '',
    profPoints.length ? `【真实卖点】${profPoints.join(' / ')}` : '',
    `【原标题】${origTitle || '（空）'}`,
    `【原正文】${origBody || '（空）'}`,
    `【原话题标签】${origTags.length ? origTags.map((t) => `#${t}`).join(' ') : '（空）'}`,
    '请直接输出优化后的 JSON：',
  ].filter(Boolean).join('\n');

  const { provider, model } = parsePolishModelKey(modelKey);
  const safeThinking = ['auto', 'none', 'low', 'medium', 'high'].includes(String(thinkingLevel || '').toLowerCase())
    ? String(thinkingLevel).toLowerCase()
    : 'auto';

  const llmRes = await callFastDshModel(dshCtx, {
    system: systemPrompt,
    user: userPrompt,
    maxTokens: safeField === 'title' ? 512 : 1600,
    timeoutMs: safeThinking === 'high' ? 120000 : 45000,
    light: safeThinking === 'auto' && safeField !== 'all',
    provider,
    model,
    thinkingLevel: safeThinking,
  });

  let parsed = null;
  if (llmRes && llmRes.text) {
    parsed = extractJsonObject(llmRes.text);
  }

  if (parsed && typeof parsed === 'object') {
    const nextTitle = (safeField === 'title' || safeField === 'all') && parsed.title
      ? sanitizePolishedText(parsed.title, 20)
      : origTitle;
    const nextBody = (safeField === 'body' || safeField === 'all') && parsed.body
      ? sanitizePolishedText(parsed.body, 800)
      : origBody;
    const nextTags = (safeField === 'hashtags' || safeField === 'all') && (Array.isArray(parsed.hashtags) || typeof parsed.hashtags === 'string')
      ? normalizePolishedTags(parsed.hashtags)
      : origTags;
    return {
      ok: true,
      field: safeField,
      noteType: safeNoteType,
      styleLabel: isCart ? 'KOL 好物推荐' : 'KOC 好物分享',
      title: nextTitle,
      body: nextBody,
      hashtags: nextTags,
      model: llmRes.model || model || 'default',
      thinkingLevel: safeThinking,
      engine: `dsh-llm (${llmRes.model || model || 'default'})`,
    };
  }

  // Deterministic local fallback when DSH LLM is unavailable (e.g., offline / unit tests)
  const fallbackTitle = (() => {
    const base = sanitizePolishedText(origTitle || profName || '实拍好物分享', 16);
    if (safeField !== 'title' && safeField !== 'all') return origTitle;
    if (isCart) {
      return sanitizePolishedText(base.endsWith('！') || base.endsWith('～') ? base : `${base}，实测真香`, 20);
    }
    return sanitizePolishedText(base.includes('真') || base.includes('分享') ? base : `自用实拍｜${base}`, 20);
  })();

  const fallbackBody = (() => {
    if (safeField !== 'body' && safeField !== 'all') return origBody;
    const core = sanitizePolishedText(origBody || origTitle || profPoints.join('，') || '上手质感真的超出预期', 500);
    if (isCart) {
      const cta = core.includes('左下角') || core.includes('同款') ? '' : '\n\n实测质感在线，想入手同款的直接看左下角就能选对应型号～';
      return sanitizePolishedText(`${core}${cta}`, 600);
    }
    const kocEnd = core.includes('？') || core.includes('?') ? '' : '\n\n平时自用真的很顺手，你们更喜欢这个配色还是透明款？';
    return sanitizePolishedText(`${core}${kocEnd}`, 600);
  })();

  const fallbackTags = (() => {
    if (safeField !== 'hashtags' && safeField !== 'all') return origTags;
    const merged = [...origTags];
    if (profName) {
      const m = profName.match(/(iPhone\s*\d{2}(?:\s*Pro\s*Max|\s*Pro|\s*Plus)?|苹果\d{2}(?:pm|p)?)/i);
      if (m && m[1]) merged.push(m[1].replace(/\s+/g, ''));
    }
    for (const sp of profPoints.slice(0, 3)) {
      const cleanSp = String(sp || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(0, 10);
      if (cleanSp.length >= 2) merged.push(cleanSp);
    }
    merged.push(isCart ? '好物推荐' : '好物分享', '真实测评');
    return normalizePolishedTags(merged);
  })();

  return {
    ok: true,
    field: safeField,
    noteType: safeNoteType,
    styleLabel: isCart ? 'KOL 好物推荐' : 'KOC 好物分享',
    title: fallbackTitle,
    body: fallbackBody,
    hashtags: fallbackTags,
    model: llmRes?.model || model || 'local-fallback',
    thinkingLevel: safeThinking,
    engine: 'local-polish-fallback',
    fallbackReason: llmRes?.reason || '',
  };
}

/**
 * Vision-aware AI tagging for Material Library assets (images, videos, Live Photos).
 * Produces structured, retrieval-friendly tags covering angle/framing, scene/background,
 * product/hand visual features, and recommended usage so AI can accurately match images
 * for graphic notes, image generation, and video generation.
 */
export async function aiTagMediaAsset({
  dshCtx = null,
  imagePath = '',
  mediaType = 'image',
  title = '',
  existingTags = [],
  profile = null,
  modelKey = '',
  thinkingLevel = 'auto',
} = {}) {
  const safeMediaType = mediaType === 'live' ? '实况图' : (mediaType === 'video' ? '视频封面' : '图片');
  const profName = String(profile?.shortTitle || profile?.title || '').trim();
  const profPoints = Array.isArray(profile?.sellingPoints) ? profile.sellingPoints.filter(Boolean).slice(0, 5) : [];
  const { provider, model } = parsePolishModelKey(modelKey);
  const safeThinking = ['auto', 'none', 'low', 'medium', 'high'].includes(String(thinkingLevel || '').toLowerCase())
    ? String(thinkingLevel).toLowerCase()
    : 'auto';

  const systemPrompt = [
    '你是电商视觉素材资产管理专家，专门为图文配图、生图垫图、生视频参考图生成精准可检索的短标签。',
    '【打标规范】请仔细观察图片（或结合素材信息），输出 5~8 个简洁、客观、高复用价值的中文短标签（每个 2~6 字，不带 # 号），尽量覆盖以下 4 个维度：',
    '1. 拍摄角度/景别：如 正面展示、背面实拍、侧面视角、镜头特写、细节特写、俯拍、手持装机、对镜拍',
    '2. 场景/背景环境：如 车内、桌面、咖啡馆、居家、户外、纯色背景、手部特写',
    '3. 主体外观特征：如 颜色（酒红/透黑/冰川蓝/透明等）、有无手模/美甲、裸壳/装机、结构卖点（如镜头全包/软边/磨砂，严禁凭空编造未出现的功能如磁吸环）',
    '4. 适用用途：如 封面主图、换产品参考、细节展示、痛点对比、实况底图',
    '只输出严格合法的 JSON 对象：{"tags":["标签1","标签2",...]}，不要 markdown 代码块，不要解释文字。',
  ].join('\n');

  const userText = [
    `【素材类型】${safeMediaType}`,
    title ? `【素材名称】${title}` : '',
    profName ? `【关联商品】${profName}` : '',
    profPoints.length ? `【商品卖点】${profPoints.join(' / ')}` : '',
    Array.isArray(existingTags) && existingTags.length ? `【已有标签】${existingTags.join('、')}` : '',
    '请直接输出精准检索标签 JSON：',
  ].filter(Boolean).join('\n');

  let contentParts = null;
  let usedVision = false;
  if (imagePath && fs.existsSync(imagePath)) {
    try {
      const attachments = (typeof dshCtx?.get === 'function' ? dshCtx.get('attachments') : null) || dshCtx?.attachments;
      if (attachments && typeof attachments.saveImage === 'function') {
        const buf = fs.readFileSync(imagePath);
        if (buf.length > 0 && buf.length <= 12 * 1024 * 1024) {
          const ext = String(imagePath).toLowerCase();
          const mediaTypeMime = ext.endsWith('.png') ? 'image/png' : (ext.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
          const ref = await attachments.saveImage({ data: buf, mediaType: mediaTypeMime });
          if (ref) {
            contentParts = [{ type: 'image', attachment: ref }, { type: 'text', text: userText }];
            usedVision = true;
          }
        }
      }
    } catch { /* fallback to text-only */ }
  }

  let llmRes = await callFastDshModel(dshCtx, {
    system: systemPrompt,
    user: userText,
    contentParts,
    maxTokens: 768,
    timeoutMs: safeThinking === 'high' ? 90000 : 40000,
    light: safeThinking === 'auto',
    provider,
    model,
    thinkingLevel: safeThinking,
  });

  // If vision call failed (e.g., selected model is text-only), retry cleanly with text-only
  if ((!llmRes || !llmRes.text) && usedVision) {
    usedVision = false;
    llmRes = await callFastDshModel(dshCtx, {
      system: systemPrompt,
      user: userText,
      contentParts: null,
      maxTokens: 768,
      timeoutMs: 35000,
      light: safeThinking === 'auto',
      provider,
      model,
      thinkingLevel: safeThinking,
    });
  }

  let parsed = null;
  if (llmRes && llmRes.text) {
    parsed = extractJsonObject(llmRes.text);
  }
  if (parsed && Array.isArray(parsed.tags) && parsed.tags.length > 0) {
    const cleanTags = normalizePolishedTags(parsed.tags).slice(0, 8);
    if (cleanTags.length > 0) {
      return {
        ok: true,
        tags: cleanTags,
        usedVision,
        model: llmRes.model || model || 'default',
        thinkingLevel: safeThinking,
        engine: usedVision ? `dsh-vision-tag (${llmRes.model || model || 'default'})` : `dsh-text-tag (${llmRes.model || model || 'default'})`,
      };
    }
  }

  // Deterministic local fallback when offline or LLM unavailable
  const inferred = inferSceneLibraryTags({
    filename: imagePath ? String(imagePath).split('/').pop() : title,
    name: `${title} ${profName}`,
    assetKind: 'scene',
  });
  const localTags = normalizePolishedTags([
    ...(Array.isArray(existingTags) ? existingTags : []),
    safeMediaType,
    inferred?.spaceType || '',
    ...(Array.isArray(inferred?.audienceTags) ? inferred.audienceTags : []),
    profName ? '商品实拍' : '素材参考',
  ]).slice(0, 8);

  return {
    ok: true,
    tags: localTags.length > 0 ? localTags : [safeMediaType, '实拍素材'],
    usedVision: false,
    model: llmRes?.model || model || 'local-fallback',
    thinkingLevel: safeThinking,
    engine: 'local-tag-fallback',
    fallbackReason: llmRes?.reason || '',
  };
}

/**
 * Vision AI post-generation QA for Live Photo highlight covers.
 * Detects obvious AI defects (finger distortion, severe product/camera cutout mismatch,
 * hallucinated MagSafe ring when non-MagSafe, stray weird text/watermarks).
 * Gracefully skips when offline or vision attachments are unavailable.
 */
export async function inspectLiveCoverWithLlm({
  dshCtx = null,
  coverImagePath = '',
  productRefImagePath = '',
  isMagSafe = false,
  productTitle = '',
  caseSpec = null,
  modelKey = '',
  thinkingLevel = 'auto',
} = {}) {
  if (!dshCtx || !coverImagePath || !fs.existsSync(coverImagePath)) {
    return { ok: true, skipped: true, passed: true, score: 85, issues: [], summary: '无视觉模型或封面文件，跳过自检' };
  }
  const attachments = (typeof dshCtx?.get === 'function' ? dshCtx.get('attachments') : null) || dshCtx?.attachments;
  if (!attachments || typeof attachments.saveImage !== 'function') {
    return { ok: true, skipped: true, passed: true, score: 85, issues: [], summary: '宿主不支持视觉附件，跳过自检' };
  }

  const loadImgAttachment = async (imgPath) => {
    if (!imgPath || !fs.existsSync(imgPath)) return null;
    try {
      const buf = fs.readFileSync(imgPath);
      if (buf.length > 0 && buf.length <= 12 * 1024 * 1024) {
        const ext = String(imgPath).toLowerCase();
        const mime = ext.endsWith('.png') ? 'image/png' : (ext.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
        return await attachments.saveImage({ data: buf, mediaType: mime });
      }
    } catch {}
    return null;
  };

  const ref = await loadImgAttachment(coverImagePath);
  if (!ref) {
    return { ok: true, skipped: true, passed: true, score: 85, issues: [], summary: '封面附件读取跳过' };
  }
  const prodRef = await loadImgAttachment(productRefImagePath);

  const parsedKey = parsePolishModelKey(modelKey);
  const safeThinking = ['auto', 'none', 'low', 'medium', 'high'].includes(String(thinkingLevel || '').toLowerCase())
    ? String(thinkingLevel).toLowerCase()
    : 'auto';

  const hasCompare = Boolean(prodRef);
  const systemPrompt = [
    hasCompare
      ? '你是电商实况图文视觉质检员。第1张是商品实拍原图，第2张是AI生成的实况图封面，请对照商品原图快速审查第2张是否存在明显穿帮或外观不一致。'
      : '你是电商实况图文视觉质检员，请快速审查这张 AI 生成的实况图封面是否存在明显穿帮。',
    '重点检查 5 类严重缺陷：',
    '1. 手指畸形/多指/严重穿帮（自然遮挡不算缺陷）；',
    '2. 手机壳镜头孔位形态与商品原图明显不一致（如原图是大孔/开孔式，却生成了独立精孔；或原图是精孔却生成大孔；或镜头框错位变形）；',
    '3. 手机壳背板颜色/透明度与商品原图明显不一致（如原图是纯透明无色却画成透黑/发灰/实色，或原图是透黑却画成无色透明）；',
    isMagSafe ? '4. 磁吸环严重扭曲变形；' : '4. 凭空多出白色磁吸圆环（本品为无磁吸款，严禁出现磁吸环）；',
    '5. 画面或手机屏幕上出现乱码/水印/明显违和的多余文字数字。',
    '严格只输出 JSON：{"passed": true|false, "score": 0到100整数, "issues": ["缺陷短词"], "summary": "15字内结论"}。',
    '只有存在明显一眼假或镜头孔位/背板颜色明显不符时 passed 才为 false，轻微光影差异请放行（passed=true）。',
  ].join('\n');

  const userText = [
    productTitle ? `商品：${String(productTitle).slice(0, 48)}` : '',
    caseSpec && caseSpec.summary ? `预期外观规格：${caseSpec.summary}` : '',
    isMagSafe ? '属性：带磁吸款' : '属性：无磁吸款（注意检查是否误生成磁吸环）',
    '请直接输出质检 JSON：',
  ].filter(Boolean).join('\n');

  const contentParts = hasCompare
    ? [{ type: 'image', attachment: prodRef }, { type: 'image', attachment: ref }, { type: 'text', text: userText }]
    : [{ type: 'image', attachment: ref }, { type: 'text', text: userText }];

  const llmRes = await callFastDshModel(dshCtx, {
    system: systemPrompt,
    user: userText,
    contentParts,
    maxTokens: 320,
    timeoutMs: 25000,
    light: safeThinking === 'auto',
    provider: parsedKey.provider,
    model: parsedKey.model,
    thinkingLevel: safeThinking,
  });

  if (!llmRes || !llmRes.text) {
    return { ok: true, skipped: true, passed: true, score: 85, issues: [], summary: '视觉模型未返回，默认放行' };
  }
  const parsed = extractJsonObject(llmRes.text);
  if (!parsed || typeof parsed !== 'object') {
    return { ok: true, skipped: true, passed: true, score: 85, issues: [], summary: '质检解析跳过，默认放行' };
  }
  const score = Math.max(0, Math.min(100, Math.round(Number(parsed.score ?? (parsed.passed === false ? 40 : 88)))));
  const issues = Array.isArray(parsed.issues)
    ? parsed.issues.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4)
    : [];
  const passed = parsed.passed !== false && score >= 55;
  return {
    ok: true,
    skipped: false,
    passed,
    score,
    issues,
    summary: String(parsed.summary || (passed ? '视觉质检通过' : (issues[0] || '检测到明显穿帮'))).slice(0, 40),
    model: llmRes.model || parsedKey.model || 'default',
  };
}
