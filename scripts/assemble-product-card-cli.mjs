#!/usr/bin/env node
/**
 * 0 鉴权本地 CLI：由主图视频剪辑 Agent 在成片验收通过后直接调用，
 * 复用 core/mcp-tools.mjs 落库新商品卡，并按 Agent 创作的 Copy-First 小红书活人文案
 * 自动组装 1 篇实况图文 + 1 篇主图视频笔记推入待发布，彻底规避 DSH HTTP 网关 401 鉴权问题。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../core/store.mjs';
import { createService } from '../core/mcp-tools.mjs';
import { sanitizeOrderDrivenNoteCopy } from '../core/drafting.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let jsonStr = '';
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--json' && argv[i + 1]) {
      jsonStr = argv[i + 1];
      i += 1;
    }
  }
  if (!jsonStr) throw new Error('缺少 --json 参数');
  return JSON.parse(jsonStr);
}

function buildAutoNotePlans(ids = [], profile = null, allMedia = []) {
  const byId = new Map(allMedia.map((m) => [m.id, m]));
  const imageMeta = (profile && profile.imageMeta && typeof profile.imageMeta === 'object') ? profile.imageMeta : {};
  const roleOf = (id) => {
    const m = byId.get(id);
    const fn = m && m.image ? String(m.image).trim() : '';
    return String((fn && imageMeta[fn] && imageMeta[fn].role) || '').trim();
  };
  const roleRank = { '上机背面': 0, '相机键侧面': 1, '底部孔位': 2, '上机正面': 3, '裸壳图': 4 };
  // 侧面图只保留「相机键侧面」，过滤「音量键侧面」，默认 5 张配图
  const filtered = [...ids].filter((id) => roleOf(id) !== '音量键侧面');
  const pool = (filtered.length > 0 ? filtered : [...ids]).sort((a, b) => {
    const ra = Object.prototype.hasOwnProperty.call(roleRank, roleOf(a)) ? roleRank[roleOf(a)] : 99;
    const rb = Object.prototype.hasOwnProperty.call(roleRank, roleOf(b)) ? roleRank[roleOf(b)] : 99;
    return ra - rb;
  }).slice(0, 5);

  // 仅允许「上机背面」与「裸壳图」作为封面，默认生成 2 篇不同封面的实况图文
  const backCover = pool.find((id) => roleOf(id) === '上机背面') || '';
  const bareCover = pool.find((id) => roleOf(id) === '裸壳图') || '';
  const covers = [backCover, bareCover].filter(Boolean);
  if (covers.length === 0 && pool[0]) covers.push(pool[0]);
  return covers.slice(0, 2).map((coverId) => ({
    coverId,
    coverRole: roleOf(coverId) || '封面',
    ids: [coverId, ...pool.filter((id) => id !== coverId)].slice(0, 5),
  }));
}

async function main() {
  const payload = parseArgs(process.argv);
  const store = new Store({ pluginRoot });
  const service = createService(store);
  const res = service.assembleProductCardFromMedia(payload);

  const rawDrafts = Array.isArray(payload.noteDrafts) && payload.noteDrafts.length > 0
    ? payload.noteDrafts
    : (payload.noteDraft && typeof payload.noteDraft === 'object' ? [payload.noteDraft] : []);
  const videoDraft = (payload.videoDraft && typeof payload.videoDraft === 'object') ? payload.videoDraft : {};
  const assembledNoteIds = [];
  let assembledVideoNoteId = '';

  // 1) 自动组装 2 篇不同封面（上机背面 / 裸壳图）的 5 图实况图文（侧面只保留相机键侧面，统一走后置守卫）
  if (payload.assembleNoteAfterCard && res?.profile?.id && Array.isArray(payload.ids) && payload.ids.length > 0) {
    try {
      const allMedia = service.listMediaAssets();
      const plans = buildAutoNotePlans(payload.ids, res.profile, allMedia);
      for (let i = 0; i < plans.length; i += 1) {
        const plan = plans[i];
        const draft = (rawDrafts[i] && typeof rawDrafts[i] === 'object') ? rawDrafts[i] : {};
        const cleanNote = sanitizeOrderDrivenNoteCopy({
          title: String(draft.title || '').trim(),
          body: String(draft.body || '').trim(),
          hashtags: Array.isArray(draft.hashtags) ? draft.hashtags : [],
          profile: res.profile,
          isSingleVisual: plan.ids.length <= 1,
        });
        const noteOut = service.assembleNoteFromMedia({
          ids: plan.ids,
          profileId: res.profile.id,
          title: cleanNote.title,
          body: cleanNote.body,
          hashtags: cleanNote.hashtags,
        });
        if (noteOut?.note?.id) assembledNoteIds.push(noteOut.note.id);
      }
    } catch {}
  }

  // 2) 自动将剪辑好的主图视频组装为 1 篇待发布视频笔记（走与自动驾驶完全一致的文案后置守卫）
  const wantVideoNote = payload.assembleVideoNoteAfterCard !== false;
  if (wantVideoNote && res?.profile?.id && res?.mainVideo) {
    try {
      const cleanVideo = sanitizeOrderDrivenNoteCopy({
        title: String(videoDraft.title || '').trim(),
        body: String(videoDraft.body || '').trim(),
        hashtags: Array.isArray(videoDraft.hashtags) ? videoDraft.hashtags : [],
        profile: res.profile,
        isSingleVisual: true,
      });
      const vidOut = service.assembleVideoNoteFromMainVideo({
        profileId: res.profile.id,
        mainVideo: res.mainVideo,
        coverImage: (Array.isArray(res.mainImages) && res.mainImages[0]) || '',
        title: cleanVideo.title,
        body: cleanVideo.body,
        hashtags: cleanVideo.hashtags,
      });
      assembledVideoNoteId = vidOut?.note?.id || '';
    } catch {}
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    profileId: res?.profile?.id || '',
    title: res?.profile?.title || '',
    tags: res?.profile?.sellingPoints || [],
    mainImages: res?.mainImages || [],
    mainVideo: res?.mainVideo || '',
    skuImage: res?.skuImage || '',
    assembledNoteId: assembledNoteIds[0] || '',
    assembledNoteIds,
    assembledVideoNoteId,
  })}\n`);
}

main().catch((err) => {
  process.stderr.write(`${String(err && err.message ? err.message : err)}\n`);
  process.exit(1);
});
