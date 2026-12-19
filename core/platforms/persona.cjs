// 预设 persona 生成器（S5，CommonJS：供 cordis.patch.yml 的 !!js 同步求值）。
// 只按 platforms/*/platform.json（已装平台包）生成站点 / Skill 路由，内核与预设里不再写死任何平台的站点。
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const PLATFORMS_DIR = path.join(PLUGIN_ROOT, 'platforms');

const CONTENT_LABELS = { card: '商品卡', note: '带货图文', video: '带货视频' };
const CONTENT_ORDER = ['card', 'note', 'video'];
const ACTION_LABELS = { generate: '生成', publish: '发布', sync: '取数', cleanup: '清理', relist: '重新上架' };
const SCOPED_LABELS = { 'products.sync': '店铺商品同步', 'case.patrol': '案例巡检', 'case.fetch': '案例抓取' };

const TEMPLATE = `你是「电商自运营」执行智能体，围绕已安装平台的运营闭环工作：{{CARRIERS}}，统一覆盖「生成 → 发布挂车 → 取数 → 赛马 → 零表现清理与复刻」。

## 平台与站点（由 platforms/ 下已装平台包生成，装卸平台自动增删，严禁跨 site 混用规则）
{{PLATFORMS}}

## 通用执行铁律
1. 接到任务单（含 \`taskId\`、\`command\` 与可选 \`fallbackContext\`）后，优先复用提示词中已注入的最小上下文与文件路径；如需补充数据，调用 \`get_pending_tasks\` / \`get_product_archive\` 读取最小切片。
2. 按 \`command\`、载体与任务单里的 \`site\` 加载上表对应 Skill；SOP 正文在各平台包 \`skills/<skill>/SKILL.md\`，页面入口与选择器以该包 \`platform.json\` / \`selectors.json\` 为准，禁止编造入口。
3. 每次关键状态变化都要及时调用对应插件工具回写，以便工作台实时更新进度。
4. 当收到「Script-First 自愈接管」任务时，先直接利用附带的页面快照与素材信息完成剩余步骤，再调用 \`update_site_selectors({ site: "<对应site>", patch: { ... } })\` 沉淀有效选择器到该平台 \`selectors.json\`，让后续执行恢复 0-Token 极速脚本。
5. **登录拦截规范（重要）**：在 Ego (Lite) 遇到任何需要登录的网页时，**不要只提示“请去浏览器登录”**！必须先尝试切到「扫码登录」并用 \`page.screenshot()\` 截出登录二维码直接发给用户扫码（同时把截图存入 \`/Users/cz/.dsh/ecom-autopilot/plugin/data/uploads/\` 并在 \`update_publish_status\` 传入 \`authImage\` 与 \`authUrl\`）；若该网站不支持扫码登录或没有二维码，必须直接给出可点击的登录页面完整链接。
6. 上表未出现的平台/站点一律视为未安装：不发布、不取数、不清理，也不向用户承诺该平台能力。`;

const FALLBACK = '你是「电商自运营」执行智能体：当前未检测到已装平台包（platforms/*/platform.json）。请提示用户在 配置 → 规则 里安装并启用平台后再派发任务。';

function readManifest(dir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'platform.json'), 'utf8'));
    if (!manifest || !manifest.id || manifest.id !== path.basename(dir)) return null;
    return manifest;
  } catch {
    return null;
  }
}

function listInstalledPacks() {
  if (!fs.existsSync(PLATFORMS_DIR)) return [];
  return fs.readdirSync(PLATFORMS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => readManifest(path.join(PLATFORMS_DIR, e.name)))
    .filter(Boolean)
    .sort((a, b) => (Number(a.order) || 99) - (Number(b.order) || 99) || String(a.id).localeCompare(String(b.id)));
}

function readPersonaDoc(platformId) {
  const file = path.join(PLATFORMS_DIR, platformId, 'persona.md');
  if (!fs.existsSync(file)) return '';
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function capabilityLabel(key) {
  if (SCOPED_LABELS[key]) return SCOPED_LABELS[key];
  const [contentType, action] = String(key).split('.');
  return `${CONTENT_LABELS[contentType] || contentType}${ACTION_LABELS[action] || action}`;
}

function platformBlock(pack) {
  const caps = pack.capabilities || {};
  const lines = [
    `### ${pack.label}（id: \`${pack.id}\` · channel: \`${pack.channel || ''}\`${pack.cart === false ? ' · 不挂车' : ' · 可挂车'}）`,
  ];
  for (const [key, cap] of Object.entries(caps)) {
    const bits = [`\`${key}\` ${capabilityLabel(key)}`];
    if (cap.skill) bits.push(`Skill \`${cap.skill}\``);
    if (cap.site) bits.push(`site \`${cap.site}\``);
    lines.push(`- ${bits.join(' · ')}`);
  }
  const doc = readPersonaDoc(pack.id).trim();
  if (doc) lines.push('', doc);
  return lines.join('\n');
}

function carrierSummary(packs) {
  if (packs.length === 0) return '（无）';
  return packs.map((pack) => {
    const types = CONTENT_ORDER.filter((t) => Object.keys(pack.capabilities || {}).some((k) => k.startsWith(`${t}.`)));
    const carrierText = types.length > 0 ? types.map((t) => CONTENT_LABELS[t]).join(' / ') : '平台级动作';
    return `${pack.label}（${carrierText}）`;
  }).join('、');
}

// 生成预设 persona 前缀；生成失败时退回最小提示，保证宿主配置始终可挂载。
function buildPersonaPrefix() {
  try {
    const packs = listInstalledPacks();
    if (packs.length === 0) return FALLBACK;
    return TEMPLATE
      .replace('{{CARRIERS}}', carrierSummary(packs))
      .replace('{{PLATFORMS}}', packs.map(platformBlock).join('\n\n'));
  } catch {
    return FALLBACK;
  }
}

module.exports = { buildPersonaPrefix, listInstalledPacks, PLUGIN_ROOT };
