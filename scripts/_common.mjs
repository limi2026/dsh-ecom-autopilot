// Shared Ego (Lite) helpers prepended into every deterministic script by runner.mjs.
// Guarantees stdout/stderr + file-backed result delivery and safe TaskSpace/Tab reuse.
import * as __eapFs from 'node:fs';

function emitLog(step, msg) {
  console.log('__EAP_LOG__' + JSON.stringify({ step, msg }));
}

function emitItem(payload) {
  console.log('__EAP_ITEM__' + JSON.stringify(payload));
}

function emitResult(payload) {
  try {
    if (CONFIG && CONFIG.resultFilePath) {
      __eapFs.writeFileSync(CONFIG.resultFilePath, JSON.stringify(payload), 'utf8');
    }
  } catch {}
  console.log('__EAP_RESULT__' + JSON.stringify(payload));
}

async function acquireTaskSpace(spaceName = 'ecom-autopilot') {
  const targetName = spaceName || 'ecom-autopilot';
  let entry = null;
  try {
    if (typeof listTaskSpaces === 'function') {
      const spaces = await listTaskSpaces();
      if (Array.isArray(spaces)) {
        entry = spaces.find((s) => s && s.name === targetName) || null;
      }
    }
  } catch {}

  if (!entry) {
    return await taskSpace(targetName);
  }
  if (entry.ownership === 'user' && typeof claimTaskSpace === 'function') {
    return await claimTaskSpace(entry.id);
  }
  if (entry.ownership === 'agentDelegatedToUser' && typeof takeOverTaskSpace === 'function') {
    return await takeOverTaskSpace(entry.id);
  }
  try {
    return await taskSpace(entry.id);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (/claim|user|not assigned|no longer assigned/i.test(msg) && typeof claimTaskSpace === 'function') {
      return await claimTaskSpace(entry.id);
    }
    if (/handOff|delegated|user/i.test(msg) && typeof takeOverTaskSpace === 'function') {
      return await takeOverTaskSpace(entry.id);
    }
    throw err;
  }
}

async function getOrOpenDomainPage(task, domainHint, targetUrl) {
  // 1. Reuse already-managed page matching domainHint
  try {
    const pages = await task.pages();
    for (const info of pages || []) {
      const p = task.page(info.label);
      try {
        const u = await p.url();
        if (u && u.includes(domainHint)) return p;
      } catch {}
    }
  } catch {}

  // 2. Adopt unmanaged tab matching domainHint (common after claimTaskSpace / takeOverTaskSpace)
  try {
    if (typeof task.tabs === 'function') {
      const tabs = await task.tabs();
      for (const tab of tabs || []) {
        if (tab && tab.url && tab.url.includes(domainHint)) {
          if (tab.label) return task.page(tab.label);
          if (tab.page && typeof task.adopt === 'function') {
            return await task.adopt(tab.page);
          }
        }
      }
      // 3. Reuse a blank tab if present
      for (const tab of tabs || []) {
        const u = String(tab?.url || '');
        if (!u || u === 'about:blank' || u.startsWith('chrome://')) {
          const p = tab.label ? task.page(tab.label) : (tab.page && typeof task.adopt === 'function' ? await task.adopt(tab.page) : null);
          if (p) {
            await p.goto(targetUrl, { timeout: 30000 });
            return p;
          }
        }
      }
    }
  } catch {}

  // 4. Reuse blank managed page
  try {
    const pages = await task.pages();
    if (pages && pages.length > 0) {
      const p1 = task.page(pages[0].label);
      const u1 = await p1.url().catch(() => '');
      if (!u1 || u1 === 'about:blank' || u1.startsWith('chrome://')) {
        await p1.goto(targetUrl, { timeout: 30000 });
        return p1;
      }
    }
  } catch {}

  // 5. Create new page in existing space
  const np = await task.newPage();
  await np.goto(targetUrl, { timeout: 30000 });
  return np;
}

async function safeSnapshot(page) {
  try {
    return String((await page.snapshot()) || '').slice(0, 3500);
  } catch {
    return '';
  }
}

function douyinTitleUnits(str = '') {
  let units = 0;
  for (const ch of String(str || '')) {
    units += ch.charCodeAt(0) <= 0x7f ? 1 : 2;
  }
  return units;
}

function truncateDouyinTitle(str = '', maxUnits = 60) {
  let out = '';
  let units = 0;
  for (const ch of String(str || '').trim()) {
    const w = ch.charCodeAt(0) <= 0x7f ? 1 : 2;
    if (units + w > maxUnits) break;
    out += ch;
    units += w;
  }
  return out.trim();
}
