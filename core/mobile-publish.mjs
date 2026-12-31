// Lightweight LAN Mobile Publish Handoff Server for iPhone/Android QR code scanning.
// - Xiaohongshu: implements the full zero-SDK auto-fill deep link protocol (iOS oia.xiaohongshu.com Universal Link
//   -> xhsdiscover://post_new_note with attach JSON + #话题[话题]# formatting + LAN-hosted images, Android share_sdk),
//   auto-launching straight into Xiaohongshu's edit page with images, title, body, and clickable topics pre-filled.
// - Douyin: 1-tap copies full formatted copy (title + body + hashtags) and opens Douyin publish/album picker.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { renderQrSvg } from './qr-svg.mjs';
import { buildDailyPlan } from './funnel.mjs';
import { enabledPlatformIds, scopeStateByPlatforms } from './platforms/visibility.mjs';

const DEFAULT_DAILY_PACK_LIMIT = 9;

function isLiveOrVideoNote(n) {
  if (!n) return false;
  return Boolean(
    n.hasLivePhoto
    || n.paradigm === '主图视频笔记'
    || (Array.isArray(n.liveMedia) && n.liveMedia.some((m) => m && m.video))
  );
}

function pickDailyPackNotes(rawSt, { limit = DEFAULT_DAILY_PACK_LIMIT } = {}) {
  if (!rawSt) return [];
  const st = scopeStateByPlatforms(rawSt);
  const notes = Array.isArray(st.graphicNotes) ? st.graphicNotes : [];
  const pendingQ = Array.isArray(st.queue)
    ? st.queue.filter((q) => q && q.checked !== false && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && (q.contentType === 'note' || Boolean(q.noteId)))
    : [];
  const allPending = pendingQ
    .map((q) => notes.find((n) => n && n.id === (q.noteId || q.productId)))
    .filter(Boolean);
  const liveOnly = allPending.filter(isLiveOrVideoNote);
  const picked = liveOnly.length > 0 ? liveOnly : allPending;
  const maxItems = Math.max(1, Math.min(50, Math.round(Number(limit) || DEFAULT_DAILY_PACK_LIMIT)));
  return picked.slice(0, maxItems);
}

const DEFAULT_MOBILE_PORT = 18932;

let lanServer = null;
let lanPort = 0;
let boundStore = null;
let boundService = null;
let boundRunner = null;

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function guessMime(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.heic') return 'image/heic';
  return 'image/jpeg';
}

export function getLanIpv4() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const info of (list || [])) {
      if (!info || info.internal || info.family !== 'IPv4') continue;
      const addr = String(info.address || '');
      if (!addr || addr.startsWith('169.254.')) continue;
      // Prefer Wi-Fi en0/en1 on macOS
      const prio = /^en0$/i.test(name) ? 0 : (/^en\d+$/i.test(name) ? 1 : 2);
      candidates.push({ addr, prio });
    }
  }
  candidates.sort((a, b) => a.prio - b.prio);
  return candidates[0]?.addr || '127.0.0.1';
}

export function buildNoteMobileCopy(note = {}) {
  const title = String(note.title || '').trim();
  const body = String(note.body || '').trim();
  const tags = Array.isArray(note.hashtags)
    ? note.hashtags.map((h) => `#${String(h || '').replace(/^#/, '').trim()}`).filter((h) => h.length > 1)
    : [];
  const tagsLine = tags.join(' ');
  const bodyWithTags = [body, tagsLine].filter(Boolean).join('\n\n');
  const fullCopy = [title, bodyWithTags].filter(Boolean).join('\n\n');
  return { title, body, tagsLine, bodyWithTags, fullCopy };
}

/**
 * Converts `#话题` markers into Xiaohongshu iOS native clickable topic syntax `#话题[话题]#`.
 */
export function buildXhsIosTopicContent(content) {
  const value = String(content || '');
  const stopChars = '#[]{}()（）<>《》【】.,，。!！?？;；:：、/\\|"“”‘’`~@$%^&*=+';
  const isTopicChar = (ch) => Boolean(ch && !/\s/.test(ch) && stopChars.indexOf(ch) === -1);
  let out = '';
  let i = 0;
  while (i < value.length) {
    const ch = value.charAt(i);
    const prev = i > 0 ? value.charAt(i - 1) : '';
    const next = value.charAt(i + 1);
    if (ch !== '#' || !next || !isTopicChar(next) || (prev && /[A-Za-z0-9_/-]/.test(prev))) {
      out += ch;
      i += 1;
      continue;
    }
    const start = i + 1;
    let end = start;
    while (end < value.length && isTopicChar(value.charAt(end))) end += 1;
    const topicName = value.slice(start, end);
    if (value.slice(end, end + 5) === '[话题]#') {
      out += `#${topicName}[话题]#`;
      i = end + 5;
    } else {
      out += `#${topicName}[话题]#`;
      i = end;
    }
  }
  return out;
}

/**
 * Builds Xiaohongshu iOS Universal Link & direct xhsdiscover:// schema for auto-filling
 * images + title + body + clickable topics (zero SDK / zero AppKey).
 */
export function buildXhsIosPublishRoute({ title = '', content = '', images = [] } = {}) {
  const iosContent = buildXhsIosTopicContent(content);
  const validImages = (Array.isArray(images) ? images : []).filter((u) => /^https?:\/\//i.test(String(u || '')));
  const attach = {
    image_resources: validImages.map((url) => ({ image_url: url, url, imageUrl: url, uri: url })),
    images: validImages,
    note_title: String(title || ''),
    note_text: iosContent,
    note_text_v2: { content: iosContent },
    now_edit_info: { tti_open_keyboard: false },
  };
  const pageInfo = { page_type: 'photo_publish' };
  const source = {
    type: 'system_album_other',
    externalSource: 'rednote_publish_direct',
    extraInfo: { subType: 'external_app' },
  };
  const schema = `xhsdiscover://post_new_note?attach=${encodeURIComponent(JSON.stringify(attach))}`
    + `&page=${encodeURIComponent(JSON.stringify(pageInfo))}`
    + `&source=${encodeURIComponent(JSON.stringify(source))}`;
  const universalUrl = `https://oia.xiaohongshu.com/oia?deeplink=${encodeURIComponent(schema)}`;
  return {
    schema,
    universalUrl,
    preferredUrl: universalUrl.length > 8000 ? schema : universalUrl,
  };
}

export function resolveMobileCartInfo(note = {}, profile = null, platform = 'xhs') {
  const isDouyin = platform === 'douyin';
  const noteType = String(note?.noteType || '').trim().toLowerCase();
  const productName = String(profile?.shortTitle || profile?.title || '').trim().slice(0, 28);
  const productId = isDouyin
    ? String(profile?.douyinProductId || note?.mountProductId || '').trim()
    : String(profile?.xhsProductId || note?.mountProductId || profile?.douyinProductId || '').trim();
  const isCart = noteType !== 'organic' && Boolean(productName || productId);
  return {
    isCart,
    productName,
    productId,
    searchTerm: productName || productId,
  };
}

export function renderMobilePublishPage(note, platform = 'xhs', { baseOrigin = '', profile = null } = {}) {
  const isDouyin = platform === 'douyin';
  const platName = isDouyin ? '抖音' : '小红书';
  const accent = isDouyin ? '#18181b' : '#ff2442';
  const copy = buildNoteMobileCopy(note);
  const cartInfo = resolveMobileCartInfo(note, profile, platform);
  const liveCnt = Array.isArray(note.liveMedia) ? note.liveMedia.filter((m) => m && m.video).length : 0;
  const rawImages = Array.isArray(note.images) ? note.images.filter(Boolean) : [];
  const imgCnt = rawImages.length;
  const mediaHint = liveCnt > 0 ? `${liveCnt} 张实况图 / 共 ${imgCnt} 张` : `${imgCnt} 张配图`;

  // Resolve image URLs served from the same LAN HTTP server so Xiaohongshu App can fetch them directly
  const imageUrls = rawImages.map((img) => {
    const s = String(img || '');
    if (/^https?:\/\//i.test(s)) return s;
    const clean = path.basename(s);
    return baseOrigin ? `${baseOrigin}/m/${encodeURIComponent(clean)}` : `/m/${encodeURIComponent(clean)}`;
  });

  const payloadJson = JSON.stringify({
    noteId: String(note.id || ''),
    platform: isDouyin ? 'douyin' : 'xhs',
    platName,
    title: copy.title,
    bodyWithTags: copy.bodyWithTags,
    fullCopy: copy.fullCopy,
    images: imageUrls,
    liveCnt,
    cartSearchTerm: cartInfo.isCart ? cartInfo.searchTerm : '',
    douyinScheme: 'snssdk1128://video/select',
  }).replace(/</g, '\\u003c');

  const cartBarHtml = cartInfo.isCart
    ? `<div class="cart-bar"><div class="cart-txt"><span class="cart-tag">挂车</span><b>${escHtml(cartInfo.productName || cartInfo.productId)}</b></div><button type="button" class="cart-copy" id="copyCartBtn">复制搜品词</button></div>`
    : '';

  const thumbsHtml = imageUrls.length
    ? `<div class="pics">${imageUrls.map((u, idx) => `<img src="${escHtml(u)}" alt="配图 ${idx + 1}" />`).join('')}</div>`
    : '';

  const tipText = isDouyin
    ? '点上方按钮自动复制完整文案并打开抖音发布页，直接勾选同步好的实况图/图片，粘贴文案即可发布。'
    : (liveCnt > 0
      ? '已自动带入图片、标题、正文与蓝字话题直达小红书编辑页！如需发实况图，进入编辑页后点「+」从相册勾选同步好的实况图替换即可，文案无需粘贴。'
      : '点上方按钮自动带入全部配图、标题、正文与蓝字话题直达小红书编辑页，核对后直接点发布即可！');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<title>发布到${escHtml(platName)}</title>
<style>
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  body{margin:0;padding:16px 14px calc(110px + env(safe-area-inset-bottom));font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;background:#fff8f7;color:#18181b;line-height:1.5}
  .card{max-width:520px;margin:0 auto;background:#fff;border:1px solid #efdfdf;border-radius:16px;padding:16px;box-shadow:0 4px 20px rgba(0,0,0,.05);display:flex;flex-direction:column;gap:12px}
  .hd{display:flex;align-items:center;justify-content:space-between;gap:8px}
  .badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:${accent};color:#fff;font-size:12px;font-weight:700}
  .sub{font-size:12px;color:#71717a}
  .pics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
  .pics img{display:block;width:100%;aspect-ratio:3/4;object-fit:cover;border-radius:8px;background:#f4f4f5}
  .title{font-size:18px;font-weight:700;margin:0;line-height:1.35}
  .body{font-size:14px;color:#3f3f46;white-space:pre-wrap;word-break:break-word;margin:0}
  .tip{font-size:12px;color:#752a20;background:#fff4ed;border:1px solid #fde2d2;border-radius:10px;padding:9px 11px}
  .cart-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:8px 10px}
  .cart-txt{display:flex;align-items:center;gap:6px;min-width:0;font-size:12.5px;color:#991b1b}
  .cart-txt b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .cart-tag{flex-shrink:0;font-size:10px;font-weight:700;padding:2px 6px;border-radius:999px;background:#dc2626;color:#fff}
  .cart-copy{flex-shrink:0;border:1px solid #fca5a5;background:#fff;color:#b91c1c;border-radius:8px;padding:5px 9px;font-size:11.5px;font-weight:600;cursor:pointer}
  .notice{font-size:13px;background:#fefce8;border:1px solid #fef08a;color:#713f12;border-radius:10px;padding:8px 11px;display:none}
  .notice.show{display:block}
  footer{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #efdfdf;padding:10px 14px calc(12px + env(safe-area-inset-bottom));z-index:20}
  .foot-in{max-width:520px;margin:0 auto;display:flex;flex-direction:column;gap:8px}
  .btn-main{width:100%;height:46px;border:none;border-radius:12px;background:${accent};color:#fff;font-size:16px;font-weight:700;cursor:pointer}
  .btn-main:active{opacity:.88}
  .btn-row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
  .btn-sub{height:34px;border:1px solid #e4e4e7;border-radius:9px;background:#fff;color:#52525b;font-size:12px;font-weight:600;cursor:pointer}
  .btn-sub:active{background:#f4f4f5}
  .toast{position:fixed;left:50%;top:20px;transform:translateX(-50%);background:rgba(24,24,27,.9);color:#fff;padding:8px 16px;border-radius:999px;font-size:13px;opacity:0;pointer-events:none;transition:opacity .2s;z-index:99}
  .toast.show{opacity:1}
</style>
</head>
<body>
<div class="card">
  <div class="hd">
    <span class="badge">${escHtml(platName)}一键发布</span>
    <span class="sub">${escHtml(mediaHint)}</span>
  </div>
  <div class="notice" id="notice"></div>
  ${cartBarHtml}
  ${thumbsHtml}
  ${copy.title ? `<h1 class="title">${escHtml(copy.title)}</h1>` : ''}
  ${copy.bodyWithTags ? `<p class="body">${escHtml(copy.bodyWithTags)}</p>` : ''}
  <div class="tip">${escHtml(tipText)}</div>
</div>
<footer>
  <div class="foot-in">
    <button type="button" class="btn-main" id="goBtn">${isDouyin ? '复制文案并打开抖音发布' : '一键同步图文到小红书编辑页'}</button>
    <div class="btn-row">
      <button type="button" class="btn-sub" id="copyTitleBtn">仅复制标题</button>
      <button type="button" class="btn-sub" id="copyBodyBtn">仅复制正文+标签</button>
    </div>
    <button type="button" class="btn-sub" id="doneBtn" style="height:40px;font-size:13px;font-weight:700;border-color:#bbf7d0;background:#f0fdf4;color:#047857">我已发布，下一篇 →</button>
  </div>
</footer>
<div class="toast" id="toast"></div>
<script>
const DATA = ${payloadJson};
const STOP_CHARS = '#[]{}()（）<>《》【】.,，。!！?？;；:：、/\\\\|"“”‘’\`~@$%^&*=+';
function isTopicChar(ch){ return Boolean(ch && !/\\s/.test(ch) && STOP_CHARS.indexOf(ch) === -1); }
function buildIOSTopicContent(content){
  const value = String(content || '');
  let out = '', i = 0;
  while (i < value.length) {
    const ch = value.charAt(i);
    const prev = i > 0 ? value.charAt(i - 1) : '';
    const next = value.charAt(i + 1);
    if (ch !== '#' || !next || !isTopicChar(next) || (prev && /[A-Za-z0-9_/-]/.test(prev))) {
      out += ch; i += 1; continue;
    }
    const start = i + 1;
    let end = start;
    while (end < value.length && isTopicChar(value.charAt(end))) end += 1;
    const name = value.slice(start, end);
    if (value.slice(end, end + 5) === '[话题]#') { out += '#' + name + '[话题]#'; i = end + 5; }
    else { out += '#' + name + '[话题]#'; i = end; }
  }
  return out;
}
function encodeUtf8Base64(str){
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
function getAbsImages(){
  return (DATA.images || []).map((u) => {
    try { return new URL(u, location.origin).href; } catch { return u; }
  }).filter((u) => /^https?:\\/\\//i.test(u));
}
function isIOS(){ return /iPad|iPhone|iPod/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
function isWeChat(){ return /MicroMessenger/i.test(navigator.userAgent || ''); }
function isSystemSafari(){
  const ua = navigator.userAgent || '';
  return isIOS() && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|MicroMessenger|QQ\\/|Weibo/i.test(ua);
}
function showNotice(msg){
  const el = document.getElementById('notice');
  el.textContent = msg;
  el.classList.add('show');
}
function showToast(msg){
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2200);
}
function openUrlViaAnchor(url){
  const a = document.createElement('a');
  a.href = url;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 0);
}
function copyTextSync(txt){
  if (!txt) return false;
  try {
    const ta = document.createElement('textarea');
    ta.value = txt;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, txt.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) return true;
  } catch {}
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).catch(() => {});
      return true;
    }
  } catch {}
  return false;
}
async function copyText(txt){
  if (copyTextSync(txt)) return true;
  if (!txt) return false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(txt);
      return true;
    }
  } catch {}
  return false;
}
function buildXhsUrl(){
  const images = getAbsImages();
  const title = DATA.title || '';
  const content = DATA.bodyWithTags || '';
  if (isIOS()) {
    const iosContent = buildIOSTopicContent(content);
    const attach = {
      image_resources: images.map((url) => ({ image_url: url, url, imageUrl: url, uri: url })),
      images,
      note_title: title,
      note_text: iosContent,
      note_text_v2: { content: iosContent },
      now_edit_info: { tti_open_keyboard: false },
    };
    const schema = 'xhsdiscover://post_new_note?attach=' + encodeURIComponent(JSON.stringify(attach))
      + '&page=' + encodeURIComponent(JSON.stringify({ page_type: 'photo_publish' }))
      + '&source=' + encodeURIComponent(JSON.stringify({
        type: 'system_album_other',
        externalSource: 'rednote_publish_direct',
        extraInfo: { subType: 'external_app' },
      }));
    const uni = 'https://oia.xiaohongshu.com/oia?deeplink=' + encodeURIComponent(schema);
    return uni.length > 8000 ? schema : uni;
  }
  const shareData = {
    note_info: {
      title: { value: title },
      content: { value: content },
      image_info: images.map((url) => ({ uri: null, url })),
    },
    share_type: 'note',
    sdk_version: '1.0.0',
    third_app_package: 'system_album_other',
    third_app_version: '1.0.0',
    share_session_id: 'eap_' + Date.now() + '_' + Math.random().toString(36).slice(2),
    did: '',
    start_share_timestamp: Date.now(),
    fromJsSdk: false,
  };
  return 'xhsdiscover://share_sdk?data=' + encodeURIComponent(encodeUtf8Base64(JSON.stringify(shareData)));
}
function launchApp(customScheme){
  if (isWeChat()) {
    showNotice('当前在微信内置浏览器中打开，请点击右上角「…」选择「在默认浏览器（Safari）中打开」。');
    return;
  }
  // 同步复制文案，避免 await / setTimeout 破坏 iOS Safari 用户手势链导致无法唤起 App
  copyTextSync(DATA.fullCopy);
  if (DATA.platform === 'xhs') {
    const url = buildXhsUrl();
    showToast('正在同步图片与文案到小红书…');
    if (isIOS()) openUrlViaAnchor(url);
    else window.location.href = url;
    return;
  }
  const target = customScheme || DATA.douyinScheme;
  showToast('文案已复制，正在打开抖音…');
  if (isIOS()) openUrlViaAnchor(target);
  else window.location.href = target;
}
document.getElementById('copyTitleBtn').onclick = async () => {
  const ok = await copyText(DATA.title);
  showToast(ok ? '已复制标题' : '请长按上方文字手动复制');
};
document.getElementById('copyBodyBtn').onclick = async () => {
  const ok = await copyText(DATA.bodyWithTags);
  showToast(ok ? '已复制正文与标签' : '请长按上方文字手动复制');
};
const copyCartBtn = document.getElementById('copyCartBtn');
if (copyCartBtn) {
  copyCartBtn.onclick = async () => {
    const ok = await copyText(DATA.cartSearchTerm);
    showToast(ok ? '已复制搜品词，编辑页点「添加商品」粘贴即可' : '请手动输入上方商品名搜索挂载');
  };
}
async function markPublishedAndNext(){
  if (!DATA.noteId) { showToast('缺少图文记录'); return; }
  const btn = document.getElementById('doneBtn');
  if (btn) { btn.disabled = true; btn.textContent = '正在记录…'; }
  try {
    const resp = await fetch('/p/' + encodeURIComponent(DATA.noteId) + '/published?platform=' + encodeURIComponent(DATA.platform || 'xhs'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: DATA.platform || 'xhs' }),
    });
    const out = await resp.json().catch(() => ({}));
    if (!resp.ok || !out.ok) throw new Error(out.error || '记录失败');
    showToast(out.data && out.data.triggeredSync ? '已记录，已自动触发数据同步' : '已记录为已发布待认领');
    if (btn) btn.textContent = '已记录 ✓';
    setTimeout(() => { window.location.href = '/daily'; }, 650);
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = '我已发布，下一篇 →'; }
    showToast('记录失败：' + (err && err.message ? err.message : '请重试'));
  }
}
document.getElementById('goBtn').onclick = () => launchApp();
document.getElementById('doneBtn').onclick = () => markPublishedAndNext();
if (DATA.platform === 'xhs' && isSystemSafari() && !sessionStorage.getItem('eap_xhs_auto:' + location.pathname)) {
  sessionStorage.setItem('eap_xhs_auto:' + location.pathname, '1');
  window.addEventListener('DOMContentLoaded', () => { setTimeout(() => launchApp(), 150); }, { once: true });
}
</script>
</body>
</html>`;
}

export async function ensureMobilePublishServer(store, { service = undefined, runner = undefined } = {}) {
  boundStore = store;
  if (service !== undefined) boundService = service;
  if (runner !== undefined) boundRunner = runner;
  if (lanServer && lanPort > 0) {
    return { lanIp: getLanIpv4(), port: lanPort };
  }
  const server = http.createServer((req, res) => {
    try {
      const host = req.headers.host || `${getLanIpv4()}:${lanPort || DEFAULT_MOBILE_PORT}`;
      const baseOrigin = `http://${host}`;
      const urlObj = new URL(req.url || '/', baseOrigin);

      // Serve note images over LAN for Xiaohongshu App auto-fill & H5 preview
      const mediaMatch = urlObj.pathname.match(/^\/m\/([^/]+)$/);
      if (mediaMatch) {
        const filename = path.basename(decodeURIComponent(mediaMatch[1]));
        const fp = boundStore && typeof boundStore.resolveMediaFile === 'function'
          ? boundStore.resolveMediaFile(filename)
          : '';
        if (!fp || !fs.existsSync(fp)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Media not found');
          return;
        }
        const stat = fs.statSync(fp);
        res.writeHead(200, {
          'Content-Type': guessMime(filename),
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=3600',
          'Access-Control-Allow-Origin': '*',
        });
        fs.createReadStream(fp).pipe(res);
        return;
      }

      // 手机端发布完成回执：标记待认领并自动触发一次小红书增量取数
      const pubDoneMatch = urlObj.pathname.match(/^\/p\/([^/]+)\/published$/);
      if (req.method === 'POST' && pubDoneMatch) {
        const nid = decodeURIComponent(pubDoneMatch[1]);
        const platform = urlObj.searchParams.get('platform') === 'douyin' ? 'douyin' : 'xhs';
        let marked = false;
        if (boundStore) {
          const now = new Date().toISOString();
          boundStore.mutate((st) => {
            const note = (st.graphicNotes || []).find((n) => n && n.id === nid);
            if (!note) return;
            marked = true;
            note.mobilePublishedAt = now;
            note.mobilePublishedPlatform = platform;
            note.updatedAt = now;
            for (const q of (st.queue || [])) {
              if (q && (q.noteId === nid || q.refId === nid) && q.publishStatus !== 'published') {
                q.publishStatus = 'pending_claim';
                q.platform = platform;
                q.mobilePublishedAt = now;
                q.updatedAt = now;
              }
            }
          });
        }
        if (marked && boundService && typeof boundService.recordNoteImplicitFeedback === 'function') {
          try { boundService.recordNoteImplicitFeedback(nid, 'win', '手机端确认发布', 0.7); } catch {}
        }
        let triggeredSync = false;
        if (marked && platform === 'xhs' && boundService && boundRunner) {
          try {
            const stNow = boundStore.read();
            const activeXhsSync = (stNow.tasks || []).find((t) => t && t.command === 'fetch_metrics'
              && ['pending', 'running', 'waiting_auth'].includes(t.status)
              && String(t.contextRefs?.platform || '').toLowerCase() === 'xhs');
            if (!activeXhsSync && typeof boundService.dispatchTask === 'function') {
              const syncTask = boundService.dispatchTask({
                command: 'fetch_metrics',
                prompt: '手机端已发布回执自动增量取数',
                contextRefs: { contentType: 'note', platform: 'xhs' },
              });
              if (syncTask && syncTask.taskId && typeof boundRunner.startTaskAsync === 'function') {
                boundRunner.startTaskAsync(syncTask.taskId);
                triggeredSync = true;
              }
            }
          } catch {}
        }
        res.writeHead(marked ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(marked
          ? { ok: true, data: { noteId: nid, platform, triggeredSync } }
          : { ok: false, error: '未找到对应图文记录' }));
        return;
      }

      if (urlObj.pathname === '/daily') {
        const st = boundStore ? boundStore.read() : null;
        const pickedNotes = pickDailyPackNotes(st);
        const enabledSet = enabledPlatformIds(st);
        const enabledPlats = enabledSet ? [...enabledSet] : ['xhs', 'douyin'];
        const html = renderMobileDailyPackPage(pickedNotes, { baseOrigin, profiles: (st && st.baseProfiles) || [], enabledPlatforms: enabledPlats });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      const m = urlObj.pathname.match(/^\/p\/([^/]+)$/);
      if (!m) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const noteId = decodeURIComponent(m[1]);
      const platform = urlObj.searchParams.get('platform') === 'douyin' ? 'douyin' : 'xhs';
      const st = boundStore ? boundStore.read() : null;
      const note = (st && Array.isArray(st.graphicNotes))
        ? st.graphicNotes.find((n) => n && n.id === noteId)
        : null;
      if (!note) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<meta charset="utf-8"><p style="font-family:sans-serif;padding:24px">未找到对应图文记录</p>');
        return;
      }
      const profile = (st && Array.isArray(st.baseProfiles) && note.baseProfileId)
        ? st.baseProfiles.find((p) => p && p.id === note.baseProfileId) || null
        : null;
      const html = renderMobilePublishPage(note, platform, { baseOrigin, profile });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err?.message || err));
    }
  });

  const tryListen = (port) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    });
  });

  try {
    lanPort = await tryListen(DEFAULT_MOBILE_PORT);
  } catch {
    lanPort = await tryListen(0);
  }
  if (typeof server.unref === 'function') server.unref();
  lanServer = server;
  return { lanIp: getLanIpv4(), port: lanPort };
}

export async function buildNotePublishQrPayload(store, note, deps = {}) {
  const { lanIp, port } = await ensureMobilePublishServer(store, deps);
  const xhsUrl = `http://${lanIp}:${port}/p/${encodeURIComponent(note.id)}?platform=xhs`;
  const douyinUrl = `http://${lanIp}:${port}/p/${encodeURIComponent(note.id)}?platform=douyin`;
  const copy = buildNoteMobileCopy(note);
  return {
    noteId: note.id,
    noteTitle: copy.title,
    fullCopy: copy.fullCopy,
    photosAlbumName: String(note.photosAlbumName || '').trim(),
    photosImportedAt: String(note.photosImportedAt || '').trim(),
    lanIp,
    port,
    xhs: {
      url: xhsUrl,
      scheme: 'xhsdiscover://post_new_note',
      qrSvg: renderQrSvg(xhsUrl, { pxSize: 184, fg: '#18181b' }),
    },
    douyin: {
      url: douyinUrl,
      scheme: 'snssdk1128://video/select',
      qrSvg: renderQrSvg(douyinUrl, { pxSize: 184, fg: '#18181b' }),
    },
  };
}

export function renderMobileDailyPackPage(notes = [], { baseOrigin = '', profiles = [], enabledPlatforms = null } = {}) {
  const list = Array.isArray(notes) ? notes : [];
  const platSet = Array.isArray(enabledPlatforms) && enabledPlatforms.length > 0
    ? new Set(enabledPlatforms.map((x) => String(x || '').toLowerCase()))
    : new Set(['xhs', 'douyin']);
  const showXhs = platSet.has('xhs');
  const showDouyin = platSet.has('douyin');
  const platGuide = [showXhs ? '发小红书' : '', showDouyin ? '发抖音' : ''].filter(Boolean).join(' / ') || '发小红书';
  const appGuide = [showXhs ? '小红书' : '', showDouyin ? '抖音' : ''].filter(Boolean).join(' / ') || '小红书';
  const profileById = new Map((Array.isArray(profiles) ? profiles : []).filter((p) => p && p.id).map((p) => [p.id, p]));
  const cardsHtml = list.length > 0
    ? list.map((n, idx) => {
      const copy = buildNoteMobileCopy(n);
      const prof = n.baseProfileId ? profileById.get(n.baseProfileId) || null : null;
      const cartInfo = resolveMobileCartInfo(n, prof, showXhs ? 'xhs' : 'douyin');
      const img0 = (Array.isArray(n.liveMedia) && n.liveMedia[0] && n.liveMedia[0].image)
        || (Array.isArray(n.images) && n.images[0])
        || '';
      const imgUrl = img0 ? `${baseOrigin}/m/${encodeURIComponent(img0)}` : '';
      const album = String(n.photosAlbumName || '').trim();
      const xhsHref = `${baseOrigin}/p/${encodeURIComponent(n.id)}?platform=xhs`;
      const dyHref = `${baseOrigin}/p/${encodeURIComponent(n.id)}?platform=douyin`;
      return `<div class="card" data-nid="${escHtml(n.id)}">`
        + `<div class="row">`
        + (imgUrl ? `<img class="thumb" src="${escHtml(imgUrl)}" alt="" />` : `<div class="thumb"></div>`)
        + `<div class="info">`
        + `<div class="top"><span class="idx">#${String(idx + 1).padStart(2, '0')}</span>${n.hasLivePhoto ? '<span class="badge live">LIVE</span>' : ''}${cartInfo.isCart ? `<span class="badge cart">挂车 · ${escHtml((cartInfo.productName || cartInfo.productId).slice(0, 12))}</span>` : ''}${album ? `<span class="badge album">相簿 ${escHtml(album)}</span>` : ''}</div>`
        + `<div class="title">${escHtml(copy.title || '未命名图文')}</div>`
        + `<div class="tags">${escHtml(copy.tagsLine || copy.body.slice(0, 40))}</div>`
        + `</div></div>`
        + `<div class="acts">`
        + (showXhs ? `<a class="btn xhs" href="${escHtml(xhsHref)}" onclick="rememberPlat('${escHtml(n.id)}','xhs')">发小红书</a>` : '')
        + (showDouyin ? `<a class="btn dy" href="${escHtml(dyHref)}" onclick="rememberPlat('${escHtml(n.id)}','douyin')">发抖音</a>` : '')
        + `<button type="button" class="btn done" onclick="toggleDone('${escHtml(n.id)}',this)">标为已发</button>`
        + `</div></div>`;
    }).join('')
    : `<div class="empty">今日待发布笔记已全部清空 🎉</div>`;

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><title>今日待发清单 · 实况图文RSI</title><style>
*{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#f5f5f7;color:#18181b;padding:16px 14px 40px}
.hd{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:14px}.hd h1{font-size:19px;font-weight:700}.hd span{font-size:12px;color:#71717a}
.card{background:#fff;border-radius:16px;padding:14px;margin-bottom:12px;box-shadow:0 2px 10px rgba(0,0,0,.04);transition:opacity .2s}.card.is-done{opacity:.48}
.row{display:flex;gap:12px}.thumb{width:64px;height:84px;border-radius:10px;object-fit:cover;background:#e4e4e7;flex-shrink:0}
.info{min-width:0;flex:1;display:flex;flex-direction:column;gap:5px}.top{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.idx{font-size:12px;font-weight:700;color:#18181b}.badge{font-size:10px;padding:2px 6px;border-radius:999px;font-weight:600}
.badge.live{background:#18181b;color:#fff}.badge.cart{background:#fef2f2;color:#b91c1c;border:1px solid #fecaca}.badge.album{background:#ecfdf5;color:#047857}
.title{font-size:14px;font-weight:600;line-height:1.35}.tags{font-size:11.5px;color:#71717a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.acts{display:flex;gap:8px;margin-top:12px}.btn{flex:1;text-align:center;text-decoration:none;border:none;border-radius:10px;padding:10px 8px;font-size:13px;font-weight:600;cursor:pointer}
.btn.xhs{background:#ff2442;color:#fff}.btn.dy{background:#18181b;color:#fff}.btn.done{background:#f4f4f5;color:#3f3f46;flex:.7}
.tips{background:#fff;border-radius:12px;padding:10px 12px;margin-bottom:12px;font-size:12px;color:#52525b;line-height:1.55;border:1px solid #ececef}
.tips b{color:#18181b}.wx-tip{display:none;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412;border-radius:12px;padding:10px 12px;margin-bottom:12px;font-size:12px;line-height:1.5}
.empty{background:#fff;border-radius:16px;padding:42px 20px;text-align:center;color:#71717a;font-size:14px}
</style></head><body><div class="hd"><h1>今日待发清单</h1><span>共 ${list.length} 篇</span></div>
<div id="wxTip" class="wx-tip">当前在微信内打开，请点右上角「…」选择「在默认浏览器（Safari）中打开」，才能正常唤起${escHtml(appGuide)} App。</div>
<div class="tips"><b>连发指引：</b>① 点下方「${escHtml(platGuide)}」自动带图文案跳转 App；② 若含实况图，选图时进入对应「相簿」勾选即可；③ 发完切回 Safari 点「标为已发」继续下一篇。</div>
${cardsHtml}<script>
if(/MicroMessenger/i.test(navigator.userAgent||'')){var wt=document.getElementById('wxTip');if(wt)wt.style.display='block';}
var KEY='rsi_daily_done_v1';
function loadDone(){try{return JSON.parse(localStorage.getItem(KEY)||'{}')}catch(e){return{}}}
function saveDone(m){try{localStorage.setItem(KEY,JSON.stringify(m))}catch(e){}}
function rememberPlat(id,plat){try{var m=loadDone();m['plat:'+id]=plat||'xhs';saveDone(m);}catch(e){}}
function applyDone(){var m=loadDone();document.querySelectorAll('.card').forEach(function(c){var id=c.getAttribute('data-nid');var b=c.querySelector('.btn.done');if(m[id]){c.classList.add('is-done');if(b)b.textContent='已发 ✓';}else{c.classList.remove('is-done');if(b)b.textContent='标为已发';}});}
async function toggleDone(id,btn){
  var m=loadDone();
  if(m[id]){delete m[id];saveDone(m);applyDone();return;}
  var plat=(m['plat:'+id]==='douyin')?'douyin':'xhs';
  if(btn){btn.disabled=true;btn.textContent='记录中…';}
  try{
    var resp=await fetch('/p/'+encodeURIComponent(id)+'/published?platform='+plat,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({platform:plat})});
    var out=await resp.json().catch(function(){return{};});
    if(!resp.ok||!out.ok)throw new Error(out.error||'记录失败');
    m[id]=1;saveDone(m);applyDone();
    if(btn){btn.textContent='已发 ✓';}
    if(out.data&&out.data.triggeredSync){var tip=document.querySelector('.tips');if(tip)tip.innerHTML='<b>已记录并自动触发数据增量同步。</b>继续下一篇即可，胜者与曝光将在同步后自动更新。';}
  }catch(err){
    if(btn){btn.disabled=false;btn.textContent='标为已发';}
    alert('记录失败：'+(err&&err.message?err.message:'请重试'));
  }
}
applyDone();
</script></body></html>`;
}

export async function buildDailyPackQrPayload(store, deps = {}) {
  const { lanIp, port } = await ensureMobilePublishServer(store, deps);
  const st = store.read();
  const items = pickDailyPackNotes(st)
    .map((n) => ({
      id: n.id,
      title: String(n.title || '').trim(),
      hasLivePhoto: Boolean(n.hasLivePhoto),
      photosAlbumName: String(n.photosAlbumName || '').trim(),
    }));
  const url = `http://${lanIp}:${port}/daily`;
  return {
    url,
    lanIp,
    port,
    count: items.length,
    items,
    qrSvg: renderQrSvg(url, { pxSize: 204, fg: '#18181b' }),
  };
}
