// DSH Agent Skills Sub-Plugin: registers the 4 atomic SOP Skills into ctx.skills.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.resolve(__dirname, '..', 'skills');

export const name = 'dsh-ecom-autopilot-skills';

function buildSkillCatalog() {
  const entries = [
    {
      name: 'generate-image',
      description: '原子指令 generate_image：垫图一步出图，锁定主体像素与磁吸环有无，自动存为副卡并入队今日发车。',
      whenToUse: '执行纯商品卡主图生成、裂变或复刻爆款任务时加载。',
      locator: path.join(SKILLS_DIR, 'generate-image', 'SKILL.md'),
    },
    {
      name: 'publish-product',
      description: '原子指令 publish_product：通过 Ego (Lite) 按主卡编码复制商品并增量替换主图/标题，支持 waiting_auth 断点续跑。',
      whenToUse: '批量或单条发布今日发车商品卡至抖店时加载。',
      locator: path.join(SKILLS_DIR, 'publish-product', 'SKILL.md'),
    },
    {
      name: 'fetch-metrics',
      description: '原子指令 fetch_metrics：通过 Ego (Lite) 网络层拦截 XHR/Fetch JSON 获取曝光与出单数据，异常熔断不覆盖。',
      whenToUse: '同步赛马榜最新曝光与出单数据时加载。',
      locator: path.join(SKILLS_DIR, 'fetch-metrics', 'SKILL.md'),
    },
    {
      name: 'delist-product',
      description: '原子指令 delist_product：仅下架连续 7 天零曝光且零出单副卡，绝不下架主卡或出单链接，并沉淀避坑词。',
      whenToUse: '执行零曝光商品卡淘汰止损下架任务时加载。',
      locator: path.join(SKILLS_DIR, 'delist-product', 'SKILL.md'),
    },
    {
      name: 'publish-note',
      description: '带货图文发布挂车 SOP：在抖店图文创作页上传 3~9 张 3:4 组图、填种草标题正文话题、挂载已上架商品卡并发布。',
      whenToUse: '发布带货图文挂车任务触发脚本自愈时加载。',
      locator: path.join(SKILLS_DIR, 'publish-note', 'SKILL.md'),
    },
    {
      name: 'fetch-note-metrics',
      description: '罗盘带货图文数据同步 SOP：XHR 优先抓取曝光、商品点击与成交订单，异常熔断不覆盖历史数据。',
      whenToUse: '同步罗盘带货图文数据触发脚本自愈时加载。',
      locator: path.join(SKILLS_DIR, 'fetch-note-metrics', 'SKILL.md'),
    },
    {
      name: 'cleanup-note',
      description: '带货图文维护清理 SOP：在图文管理页仅清理零曝光零出单作品，严禁误删出单或有曝光图文。',
      whenToUse: '清理零表现带货图文触发脚本自愈时加载。',
      locator: path.join(SKILLS_DIR, 'cleanup-note', 'SKILL.md'),
    },
    {
      name: 'publish-video',
      description: '带货视频发布挂车 SOP：在抖店短视频创作页上传 9:16 视频、填标题正文话题、挂载已上架商品卡并发布。',
      whenToUse: '发布带货视频挂车任务触发脚本自愈时加载。',
      locator: path.join(SKILLS_DIR, 'publish-video', 'SKILL.md'),
    },
    {
      name: 'fetch-video-metrics',
      description: '罗盘带货视频数据同步 SOP：XHR 优先抓取播放、商品点击与成交订单，异常熔断不覆盖历史数据。',
      whenToUse: '同步罗盘带货视频数据触发脚本自愈时加载。',
      locator: path.join(SKILLS_DIR, 'fetch-video-metrics', 'SKILL.md'),
    },
    {
      name: 'cleanup-video',
      description: '带货视频维护清理 SOP：在短视频管理页仅清理零播放零出单视频，严禁误删出单或有播放视频。',
      whenToUse: '清理零表现带货视频触发脚本自愈时加载。',
      locator: path.join(SKILLS_DIR, 'cleanup-video', 'SKILL.md'),
    },
  ];
  return entries.map((e) => ({
    ...e,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: name,
    source: 'bundled',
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
