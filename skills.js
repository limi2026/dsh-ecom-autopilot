// DSH Agent Skills Sub-Plugin: 目录扫描式注册（内核共享技能 + 各平台包 skills/）。
// 不再硬编码技能清单：加/删平台包即自动增减技能，符合 AGENTS.md §2.2「平台级可插拔」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listPlatforms, listSkills } from './core/platforms/registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 内核共享技能目录（即梦生图等平台无关能力）；平台专属 SOP 在 platforms/<id>/skills/。
const SKILLS_DIR = path.resolve(__dirname, '..', 'skills');

export const name = 'dsh-ecom-autopilot-skills';

function readFrontmatter(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const m = /^---\n([\s\S]*?)\n---/.exec(raw);
    const out = {};
    if (m) {
      for (const line of m[1].split('\n')) {
        const i = line.indexOf(':');
        if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function scanDir(dir, source) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'SKILL.md')))
    .map((e) => {
      const locator = path.join(dir, e.name, 'SKILL.md');
      const meta = readFrontmatter(locator);
      return {
        name: meta.name || e.name,
        description: meta.description || `${e.name} SOP`,
        whenToUse: meta.whenToUse || '',
        locator,
        source,
      };
    });
}

function buildSkillCatalog() {
  const seen = new Set();
  const entries = [];
  const push = (list) => {
    for (const it of list) {
      if (seen.has(it.name)) continue;
      seen.add(it.name);
      entries.push(it);
    }
  };
  push(scanDir(SKILLS_DIR, 'bundled'));
  for (const pack of listPlatforms()) {
    push(scanDir(path.join(pack.dir, 'skills'), `platform:${pack.id}`));
  }
  return entries.map((e) => ({
    ...e,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: name,
    resourceBase: { kind: 'directory', path: path.dirname(e.locator) },
    rank: 650,
  }));
}

export function apply(ctx) {
  if (typeof ctx.inject !== 'function') return;
  try {
    ctx.inject(['skills'], (sub) => {
      const catalog = buildSkillCatalog();
      const provider = {
        name,
        list: () => Promise.resolve(catalog),
        async get(candidate) {
          // DSH passes the candidate descriptor object { name, ... } (not a raw string).
          const targetName = typeof candidate === 'string' ? candidate : candidate?.name;
          if (!targetName) return undefined;
          const found = catalog.find((s) => s.name === targetName);
          if (!found) return undefined;
          const content = fs.existsSync(found.locator)
            ? await fs.promises.readFile(found.locator, 'utf8')
            : '';
          return { ...found, content };
        },
      };
      if (sub.skills && typeof sub.skills.registerProvider === 'function') {
        return sub.skills.registerProvider(() => provider);
      }
      return undefined;
    });
  } catch { /* older DSH versions without skills service */ }
}
