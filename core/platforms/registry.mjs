// 平台包注册表（S1：纯声明层，尚无调用方接入）
// 只做「目录 + platform.json 清单」发现与校验：包内 JS 一律不 import，仅由既有 CLI 子进程协议执行（AGENTS.md §2.2）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
export const PLATFORMS_DIR = path.join(PLUGIN_ROOT, 'platforms');
export const KERNEL_SCRIPTS_DIR = path.join(PLUGIN_ROOT, 'scripts');

const CONTENT_TYPES = new Set(['card', 'note', 'video']);
const CONTENT_ACTIONS = new Set(['generate', 'publish', 'sync', 'cleanup', 'relist']);
const SCOPED_CAPABILITIES = new Set(['products.sync', 'case.fetch', 'case.patrol']);

let cache = null;

function dirOf(id) {
  return path.join(PLATFORMS_DIR, String(id || ''));
}

// 能力键两种形态：`<载体>.<动作>`（note.publish）与平台级动作（products.sync / case.patrol）。
export function parseCapabilityKey(key) {
  const raw = String(key || '').trim().toLowerCase();
  if (SCOPED_CAPABILITIES.has(raw)) return { key: raw, scoped: true, contentType: '', action: raw };
  const [contentType, action] = raw.split('.');
  if (!CONTENT_TYPES.has(contentType) || !CONTENT_ACTIONS.has(action)) return null;
  return { key: raw, scoped: false, contentType, action };
}

export function listPlatformDirs() {
  if (!fs.existsSync(PLATFORMS_DIR)) return [];
  return fs.readdirSync(PLATFORMS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(PLATFORMS_DIR, e.name, 'platform.json')))
    .map((e) => path.join(PLATFORMS_DIR, e.name));
}

export function readManifest(dir, label = path.basename(dir)) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'platform.json'), 'utf8'));
  } catch (err) {
    throw new Error(`平台包 ${label} 的 platform.json 无法解析：${err.message}`);
  }
}

// 只校验清单自身与脚本可解析性；Skill 缺失留给补齐 SOP 的步骤，不阻塞声明落地。
export function validateManifest(manifest = {}, id = '') {
  const errors = [];
  const push = (msg) => errors.push(msg);
  if (!manifest.id) push('缺少 id');
  if (manifest.id && id && manifest.id !== id) push(`id 与目录名不一致（${manifest.id} ≠ ${id}）`);
  if (!manifest.label) push('缺少 label');
  if (!manifest.channel) push('缺少 channel');
  const caps = manifest.capabilities;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    push('capabilities 必须是对象');
  } else {
    for (const [key, cap] of Object.entries(caps)) {
      if (!parseCapabilityKey(key)) { push(`未知能力键：${key}`); continue; }
      if (!cap || typeof cap !== 'object') { push(`能力 ${key} 必须是对象`); continue; }
      if (cap.script && !resolveScriptPath(manifest.id, cap.script)) push(`能力 ${key} 的脚本不存在：${cap.script}`);
      if (cap.selectors && !(manifest.selectorsKeys || []).includes(cap.selectors)) {
        push(`能力 ${key} 声明的选择器键 ${cap.selectors} 未在 selectorsKeys 列出`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

// 脚本解析：平台包内优先，其次内核 scripts/（S1 脚本尚未迁入包内，故回落内核）。
export function resolveScriptPath(platformId, scriptName) {
  const base = path.basename(String(scriptName || ''));
  if (!base) return '';
  const inPack = path.join(dirOf(platformId), 'scripts', base);
  if (fs.existsSync(inPack)) return inPack;
  const inKernel = path.join(KERNEL_SCRIPTS_DIR, base);
  return fs.existsSync(inKernel) ? inKernel : '';
}

export function listPlatforms({ refresh = false } = {}) {
  if (cache && !refresh) return cache;
  const out = [];
  for (const dir of listPlatformDirs()) {
    const id = path.basename(dir);
    let manifest = null;
    try {
      manifest = readManifest(dir, id);
    } catch {
      continue; // 清单坏掉的包不参与解析，避免拖垮内核
    }
    if (manifest.id && manifest.id !== id) continue;
    const check = validateManifest(manifest, id);
    out.push({ ...manifest, id, dir, valid: check.ok, errors: check.errors });
  }
  out.sort((a, b) => (Number(a.order) || 99) - (Number(b.order) || 99) || String(a.id).localeCompare(String(b.id)));
  cache = out;
  return out;
}

export function getPlatform(idOrAlias) {
  const key = String(idOrAlias || '').trim().toLowerCase();
  if (!key) return null;
  return listPlatforms().find((p) => String(p.id).toLowerCase() === key
    || (Array.isArray(p.aliases) && p.aliases.map((a) => String(a).toLowerCase()).includes(key))) || null;
}

// 纯查表：不判断启用状态（启用位在 S5 接 store），未声明即视为不支持。
export function resolve({ platform, contentType = '', action = '' } = {}) {
  const pack = getPlatform(platform);
  if (!pack) return null;
  const key = contentType ? `${String(contentType).toLowerCase()}.${String(action).toLowerCase()}` : String(action).toLowerCase();
  const cap = pack.capabilities && pack.capabilities[key];
  if (!cap) return null;
  return {
    platform: pack.id,
    capability: key,
    script: cap.script || '',
    scriptPath: cap.script ? resolveScriptPath(pack.id, cap.script) : '',
    skill: cap.skill || '',
    selectors: cap.selectors || '',
    site: cap.site || '',
    publishUrl: cap.publishUrl || '',
    // 非发布类能力（店铺同步/巡检等）的落地页：用于登录跳转与回退上下文，语义上区别于发布页。
    landingUrl: cap.landingUrl || '',
  };
}

export function readPlatformSelectors(platformId) {
  const file = path.join(dirOf(platformId), 'selectors.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function readPlatformRules(platformId) {
  const file = path.join(dirOf(platformId), 'rules.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 平台徽标：清单 icon 指向包内文件，原样读文本交给前端内联；未声明或文件缺失即无徽标。
export function readPlatformIcon(pack) {
  if (!pack || !pack.icon) return '';
  const file = path.join(dirOf(pack.id), path.basename(String(pack.icon)));
  if (!fs.existsSync(file)) return '';
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

export function listSkills(platformId) {
  const dir = path.join(dirOf(platformId), 'skills');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'SKILL.md')))
    .map((e) => ({ name: e.name, locator: path.join(dir, e.name, 'SKILL.md') }));
}

// 显示名到脚本文件的解析：内核 scripts/ 优先，其次各平台包 scripts/（S3 起抖音脚本只在包内）。
export function findScriptFile(scriptName) {
  const base = path.basename(String(scriptName || ''));
  if (!base) return '';
  const inKernel = path.join(KERNEL_SCRIPTS_DIR, base);
  if (fs.existsSync(inKernel)) return inKernel;
  for (const dir of listPlatformDirs()) {
    const inPack = path.join(dir, 'scripts', base);
    if (fs.existsSync(inPack)) return inPack;
  }
  return '';
}

// 平台启用位：store.state.platforms[id].enabled，缺省取清单 enabledByDefault。
export function isPlatformEnabled(state, idOrAlias) {
  const pack = getPlatform(idOrAlias);
  if (!pack) return false;
  const row = state && state.platforms && state.platforms[pack.id];
  if (row && typeof row.enabled === 'boolean') return row.enabled;
  return pack.enabledByDefault !== false;
}

export function listEnabledPlatforms(state) {
  return listPlatforms().filter((p) => isPlatformEnabled(state, p.id));
}

export function defaultPlatformState() {
  const out = {};
  for (const p of listPlatforms()) {
    out[p.id] = { enabled: p.enabledByDefault !== false, selectorsKey: (p.selectorsKeys || [])[0] || '' };
  }
  return out;
}

// 旧 store 无 platforms 字段时幂等补齐；已存在的 enabled 一律尊重，不覆盖。
export function ensurePlatformState(state) {
  if (!state || typeof state !== 'object') return false;
  if (!state.platforms || typeof state.platforms !== 'object') state.platforms = {};
  let changed = false;
  for (const [id, def] of Object.entries(defaultPlatformState())) {
    const cur = state.platforms[id];
    if (!cur) {
      state.platforms[id] = { ...def };
      changed = true;
      continue;
    }
    if (typeof cur.enabled !== 'boolean') { cur.enabled = def.enabled; changed = true; }
  }
  return changed;
}

// 选择器默认值：内核共享站点在前，平台包 sites 依 order 叠加（包内声明优先于内核同名键）。
export function platformSelectorsDefaults() {
  const out = {};
  for (const pack of listPlatforms()) {
    const declared = readPlatformSelectors(pack.id);
    const sites = (declared && declared.sites) || {};
    for (const [key, val] of Object.entries(sites)) {
      if (val && typeof val === 'object') out[key] = { ...(out[key] || {}), ...val };
    }
  }
  return out;
}

// update_site_selectors 白名单：内核站点 + 各包 selectorsKeys + 各包 sites 键（含自愈别名）。
export function allowedSelectorSites() {
  const set = new Set(['jimeng', 'imageApi']);
  for (const pack of listPlatforms()) {
    for (const k of (pack.selectorsKeys || [])) set.add(k);
    for (const k of Object.values(pack.sites || {})) set.add(k);
  }
  return [...set];
}

