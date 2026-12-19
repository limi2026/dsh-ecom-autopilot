// Deterministic Ego (Lite) script: fetch a Douyin or Xiaohongshu graphic-note case by share text or URL.
// Uses Ego Lite's logged-in browser context; returns WAITING_AUTH when login is required or timed out.
import * as fs from 'node:fs';
import * as path from 'node:path';

function extractUrlAndPlatform(rawInput) {
  const txt = String(rawInput || '').trim();
  const urlMatch = txt.match(/https?:\/\/[^\s"'<>]+/i);
  const url = urlMatch ? urlMatch[0].replace(/[),.;!?，。；！？、】》」]+$/, '') : '';
  if (!url) return { url: '', platform: '' };
  const low = url.toLowerCase();
  if (/douyin\.com|iesdouyin\.com/.test(low)) return { url, platform: 'douyin' };
  if (/xiaohongshu\.com|xhslink\.com/.test(low)) return { url, platform: 'xiaohongshu' };
  return { url, platform: '' };
}

function cleanXhsDesc(rawDesc) {
  return String(rawDesc || '')
    .replace(/#[^#\n\r]+?\[话题\]#/g, '')
    .replace(/#[^\s#\n\r]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function extractInlineTags(text) {
  const tags = [];
  const s = String(text || '');
  const re = /#([^\s#\[\n\r]+?)(?:\[话题\]#|\s|$)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const t = String(m[1] || '').replace(/^#+|#+$/g, '').trim();
    if (t && !tags.includes(t)) tags.push(t);
  }
  return tags;
}

async function main() {
  const rawInput = String(CONFIG.rawInput || CONFIG.url || '').trim();
  const { url, platform } = extractUrlAndPlatform(rawInput);
  if (!url || !platform) {
    emitResult({
      ok: false,
      status: 'failed',
      reason: '未识别到有效的抖音或小红书链接，请粘贴包含 v.douyin.com / douyin.com / xhslink.com / xiaohongshu.com 的分享口令或链接',
    });
    return;
  }

  const spaceName = CONFIG.taskSpaceName || 'ecom-autopilot';
  const uploadsDir = String(CONFIG.uploadsDir || '').trim();
  const authShotPath = String(CONFIG.authScreenshotPath || '').trim();
  const loginTimeoutMs = Math.max(8000, Math.min(45000, Number(CONFIG.loginTimeoutMs) || 15000));
  const platformLabel = platform === 'douyin' ? '抖音' : '小红书';

  emitLog(1, `正在通过 Ego Lite 打开${platformLabel}链接：${url}`);
  const task = await acquireTaskSpace(spaceName);
  const domainHint = platform === 'douyin' ? 'douyin.com' : 'xiaohongshu.com';
  const page = await getOrOpenDomainPage(task, domainHint, url);

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  } catch (navErr) {
    emitLog(1, `页面导航等待超时，继续检测页面状态：${String(navErr?.message || navErr).slice(0, 80)}`);
  }

  // Poll up to loginTimeoutMs until either content is loaded OR hard login wall is confirmed
  const deadline = Date.now() + loginTimeoutMs;
  let extracted = null;
  let lastAuthBlocked = false;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1400));
    const probe = await page.evaluate((plat) => {
      const href = String(location.href || '');
      const docTitle = String(document.title || '').trim();
      const bodyText = String(document.body?.innerText || '');

      if (plat === 'xiaohongshu') {
        let stateNote = null;
        let stateMedia = [];
        try {
          const st = window.__INITIAL_STATE__;
          if (st?.note?.noteDetailMap) {
            for (const k of Object.keys(st.note.noteDetailMap)) {
              const n = st.note.noteDetailMap[k]?.note;
              if (n && (n.title || n.desc || (Array.isArray(n.imageList) && n.imageList.length > 0))) {
                stateNote = {
                  title: String(n.title || '').trim(),
                  desc: String(n.desc || '').trim(),
                  author: String(n.user?.nickname || '').trim(),
                  interactInfo: n.interactInfo || {},
                  tagList: Array.isArray(n.tagList) ? n.tagList.map((t) => t?.name).filter(Boolean) : [],
                };
                stateMedia = (n.imageList || [])
                  .map((img) => {
                    const imgUrl = img?.urlDefault || img?.urlPre || img?.infoList?.[0]?.url || '';
                    const streamObj = (img && img.stream && typeof img.stream === 'object') ? img.stream : {};
                    const preferredKeys = ['h264', 'EF4', 'h265', 'EF5', 'av1', 'EF6', 'EF7', ...Object.keys(streamObj)];
                    let liveUrl = '';
                    const liveCandidates = [];
                    for (const sk of preferredKeys) {
                      const arr = Array.isArray(streamObj[sk]) ? streamObj[sk] : [];
                      for (const item of arr) {
                        if (item?.masterUrl && !liveCandidates.includes(item.masterUrl)) liveCandidates.push(item.masterUrl);
                        if (Array.isArray(item?.backupUrls)) {
                          for (const bu of item.backupUrls) {
                            if (bu && !liveCandidates.includes(bu)) liveCandidates.push(bu);
                          }
                        }
                      }
                    }
                    liveUrl = String(liveCandidates[0] || '').trim();
                    const isLive = Boolean(img?.livePhoto || liveUrl);
                    return { imageUrl: imgUrl, liveVideoUrl: isLive ? liveUrl : '', liveVideoFallbacks: liveCandidates.slice(1, 3), isLive };
                  })
                  .filter((m) => m.imageUrl && m.imageUrl.startsWith('http'));
                break;
              }
            }
          }
        } catch {}

        const domTitle = String(document.querySelector('#detail-title, .title')?.innerText || '').trim();
        const domDesc = String(document.querySelector('#detail-desc, .desc')?.innerText || '').trim();
        const domAuthor = String(document.querySelector('.author-wrapper .username, .username')?.innerText || '').trim();
        const domImgs = Array.from(document.querySelectorAll('.swiper-slide img, .note-slider-img, .media-container img'))
          .map((img) => img.src)
          .filter((s) => s && s.startsWith('http') && !s.includes('avatar'));
        const domVideos = Array.from(document.querySelectorAll('.swiper-slide video, .note-slider video, .live-photo video, video'))
          .map((v) => String(v.currentSrc || v.src || v.querySelector('source')?.src || '').trim())
          .filter((u) => u && /^https?:\/\//i.test(u));
        const comments = Array.from(document.querySelectorAll('.comment-item .content'))
          .slice(0, 8)
          .map((e) => String(e.innerText || '').trim())
          .filter(Boolean);

        const title = stateNote?.title || domTitle;
        const rawDesc = stateNote?.desc || domDesc;
        const mediaItems = stateMedia.length
          ? stateMedia
          : [...new Set(domImgs)].map((u, idx) => ({
            imageUrl: u,
            liveVideoUrl: domVideos[idx] || '',
            isLive: Boolean(domVideos[idx]),
          }));
        const images = mediaItems.map((m) => m.imageUrl);
        const hasContent = Boolean(title || rawDesc || images.length > 0);
        const loginBlocked = !hasContent && (
          /\/login|passport|captcha|verify/i.test(href)
          || Boolean(document.querySelector('.login-modal, .login-container, [class*="loginModal"]'))
          || /登录后查看更多|手机号登录|扫码登录|请先登录/.test(bodyText)
        );
        const ii = stateNote?.interactInfo || {};
        return {
          hasContent,
          loginBlocked,
          href,
          title: title || docTitle.replace(/\s*-\s*小红书\s*$/, '').trim(),
          rawDesc,
          author: stateNote?.author || domAuthor,
          tags: stateNote?.tagList || [],
          images,
          mediaItems,
          hasLivePhoto: mediaItems.some((m) => m.isLive),
          comments,
          stats: {
            likes: String(ii.likedCount || '').trim(),
            collects: String(ii.collectedCount || '').trim(),
            comments: String(ii.commentCount || '').trim(),
            shares: String(ii.shareCount || '').trim(),
          },
        };
      }

      // Douyin graphic note / video note
      const mainTitle = docTitle.replace(/\s*-\s*抖音\s*$/, '').trim();
      const awemeImgs = Array.from(document.querySelectorAll('img'))
        .map((img) => ({ src: String(img.src || ''), w: img.naturalWidth || 0, h: img.naturalHeight || 0 }))
        .filter((it) => it.src.startsWith('http') && (it.src.includes('aweme_images') || (it.src.includes('douyinpic.com') && it.w >= 480 && !it.src.includes('avatar'))))
        .map((it) => it.src);
      const uniqImgs = [];
      const seenPath = new Set();
      for (const u of awemeImgs) {
        const key = u.split('?')[0].replace(/~.*$/, '');
        if (!seenPath.has(key)) {
          seenPath.add(key);
          uniqImgs.push(u);
        }
      }
      const tagLinks = Array.from(document.querySelectorAll('a[href*="/hashtag/"], a[href*="/search/"]'))
        .map((a) => String(a.innerText || '').trim())
        .filter((t) => t.startsWith('#'))
        .map((t) => t.replace(/^#+/, '').trim())
        .filter(Boolean);

      const detailNode = document.querySelector('[data-e2e="detail-video-info"]') || document.querySelector('main') || document.body;
      const detailText = String(detailNode?.innerText || '');
      const lines = detailText.split('\n').map((l) => l.trim()).filter(Boolean);
      // Extract likes/comments/collects/shares from top numeric counters
      const statNums = lines.slice(0, 8).filter((l) => /^[\d.]+万?$/.test(l));
      const authorLine = lines.find((l, idx) => idx > 0 && idx < 12 && !/^[\d.]+万?$/.test(l) && !/粉丝|获赞|关注|发布时间|相关推荐|评论/.test(l) && l.length <= 24) || '';
      const descLine = lines.find((l) => mainTitle && l.includes(mainTitle.slice(0, Math.min(8, mainTitle.length)))) || mainTitle;
      const comments = Array.from(document.querySelectorAll('[data-e2e="comment-item"] [class*="content"], .comment-mainContent'))
        .slice(0, 8)
        .map((e) => String(e.innerText || '').trim())
        .filter(Boolean);

      const hasContent = Boolean((mainTitle && mainTitle !== '抖音-记录美好生活') && (uniqImgs.length > 0 || tagLinks.length > 0 || statNums.length > 0));
      const loginBlocked = !hasContent && (
        /\/login|passport|verify|captcha/i.test(href)
        || Boolean(document.querySelector('#login-pannel, [id*="login-pannel"], [class*="captcha"]'))
        || /扫码登录|验证码登录|请完成验证|登录后查看/.test(bodyText)
      );

      const dyLiveVideos = Array.from(document.querySelectorAll('.swiper-slide video, [class*="slider"] video, [class*="live"] video, xg-video-container video'))
        .map((v) => String(v.currentSrc || v.src || v.querySelector('source')?.src || '').trim())
        .filter((u) => u && /^https?:\/\//i.test(u) && !u.startsWith('blob:'));
      const dyHasLiveBadge = Boolean(document.querySelector('[class*="live-photo"], [class*="livePhoto"], [data-e2e*="live-photo"]'))
        || dyLiveVideos.length > 0;
      const dyMediaItems = uniqImgs.map((u, idx) => ({
        imageUrl: u,
        liveVideoUrl: dyLiveVideos[idx] || '',
        isLive: Boolean(dyLiveVideos[idx] || (dyHasLiveBadge && idx === 0)),
      }));

      return {
        hasContent,
        loginBlocked,
        href,
        title: mainTitle,
        rawDesc: descLine,
        author: authorLine,
        tags: [...new Set(tagLinks)],
        images: uniqImgs,
        mediaItems: dyMediaItems,
        hasLivePhoto: dyMediaItems.some((m) => m.isLive),
        comments,
        stats: {
          likes: statNums[0] || '',
          comments: statNums[1] || '',
          collects: statNums[2] || '',
          shares: statNums[3] || '',
        },
      };
    }, platform);

    if (probe && probe.hasContent) {
      extracted = probe;
      break;
    }
    if (probe && probe.loginBlocked) {
      lastAuthBlocked = true;
      break;
    }
  }

  if (!extracted) {
    if (authShotPath) {
      try {
        fs.mkdirSync(path.dirname(authShotPath), { recursive: true });
        await page.screenshot({ path: authShotPath });
      } catch {}
    }
    try {
      if (typeof task.handOff === 'function') await task.handOff();
    } catch {}
    emitResult({
      ok: false,
      status: 'waiting_auth',
      platform,
      authMessage: lastAuthBlocked
        ? `${platformLabel}未登录或触发验证，请在弹出的 Ego Lite 浏览器完成登录后点击「添加」重试`
        : `${platformLabel}页面加载超时（可能未登录或登录态过期），请在 Ego Lite 浏览器确认已登录后重试`,
      authScreenshot: authShotPath && fs.existsSync(authShotPath) ? path.basename(authShotPath) : '',
      url,
    });
    return;
  }

  // Download up to 9 high-res images (and live-photo .mp4 streams when present) into uploadsDir
  const localImages = [];
  const liveMedia = [];
  const rawMediaItems = Array.isArray(extracted.mediaItems) && extracted.mediaItems.length > 0
    ? extracted.mediaItems.slice(0, 9)
    : (Array.isArray(extracted.images) ? extracted.images : []).slice(0, 9).map((u) => ({ imageUrl: u, liveVideoUrl: '', isLive: false }));
  const fetchHeaders = {
    Referer: platform === 'douyin' ? 'https://www.douyin.com/' : 'https://www.xiaohongshu.com/',
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  };
  if (uploadsDir) {
    fs.mkdirSync(uploadsDir, { recursive: true });
    const ts = Date.now().toString(36);
    const platPrefix = platform === 'douyin' ? 'dy' : 'xhs';
    for (let i = 0; i < rawMediaItems.length; i += 1) {
      const mItem = rawMediaItems[i];
      const fname = `case_${platPrefix}_${ts}_${i + 1}.jpg`;
      const destPath = path.join(uploadsDir, fname);
      let savedImg = '';
      try {
        const res = await fetch(mItem.imageUrl, { headers: fetchHeaders });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 512) {
            fs.writeFileSync(destPath, buf);
            savedImg = fname;
            localImages.push(fname);
          }
        }
      } catch {}

      let savedVid = '';
      const vidUrlQueue = [mItem.liveVideoUrl, ...(Array.isArray(mItem.liveVideoFallbacks) ? mItem.liveVideoFallbacks : [])]
        .filter((u) => u && /^https?:\/\//i.test(u));
      if (vidUrlQueue.length > 0) {
        const vname = `case_${platPrefix}_${ts}_${i + 1}_live.mp4`;
        const vdest = path.join(uploadsDir, vname);
        for (const vUrl of vidUrlQueue) {
          try {
            const vres = await fetch(vUrl, { headers: fetchHeaders });
            if (vres.ok) {
              const vbuf = Buffer.from(await vres.arrayBuffer());
              if (vbuf.length > 1024) {
                fs.writeFileSync(vdest, vbuf);
                savedVid = vname;
                break;
              }
            }
          } catch {}
        }
      }
      if (savedImg || savedVid) {
        liveMedia.push({
          image: savedImg,
          video: savedVid,
          isLive: Boolean(mItem.isLive || savedVid),
        });
      }
    }
  }

  const hasLivePhoto = Boolean(extracted.hasLivePhoto || liveMedia.some((m) => m.isLive || m.video));
  const inlineTags = extractInlineTags(`${extracted.title} ${extracted.rawDesc}`);
  const hashtags = [...new Set([...(extracted.tags || []), ...inlineTags].map((t) => String(t || '').replace(/^#+/, '').trim()).filter(Boolean))].slice(0, 12);
  const cleanTitle = String(extracted.title || '').replace(/#[^\s#]+/g, '').trim().slice(0, 60) || '未命名爆款案例';
  const cleanBody = platform === 'xiaohongshu'
    ? cleanXhsDesc(extracted.rawDesc)
    : String(extracted.rawDesc || '').replace(/#[^\s#]+/g, '').trim();

  const st = extracted.stats || {};
  const statParts = [];
  if (st.likes) statParts.push(`赞 ${st.likes}`);
  if (st.collects) statParts.push(`藏 ${st.collects}`);
  if (st.comments) statParts.push(`评 ${st.comments}`);
  if (st.shares) statParts.push(`转 ${st.shares}`);
  const refStats = statParts.length > 0 ? `${platformLabel} · ${statParts.join(' / ')}` : `${platformLabel}图文案例`;

  emitLog(2, `抓取成功：${cleanTitle}（${localImages.length} 张图${hasLivePhoto ? ' · 含实况' : ''} · ${hashtags.length} 个标签）`);
  emitResult({
    ok: true,
    platform,
    url: extracted.href || url,
    title: cleanTitle,
    body: cleanBody,
    hashtags,
    author: extracted.author || '',
    stats: st,
    refStats,
    comments: (extracted.comments || []).slice(0, 8),
    images: localImages,
    liveMedia,
    hasLivePhoto,
    imageUrl: localImages[0] || '',
  });
}

main().catch((err) => {
  emitResult({
    ok: false,
    status: 'failed',
    reason: String(err?.message || err).slice(0, 240),
  });
});
