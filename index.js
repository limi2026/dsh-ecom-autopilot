// Shared runtime + DSH Cordis Host Plugin Entry for dsh-ecom-autopilot.
import { Store } from './core/store.mjs';
import { SelectorsStore } from './core/selectors.mjs';
import { createService } from './core/mcp-tools.mjs';
import { createTaskRunner } from './core/runner.mjs';
import { API_BASE, createHttpHandler } from './core/http-handler.mjs';

export const name = 'dsh-ecom-autopilot';
export const inject = ['webServer'];

let sharedRuntime = null;
let activeDshCtx = null;

export function getSharedRuntime() {
  if (!sharedRuntime) {
    const store = new Store();
    const selectorsStore = new SelectorsStore();
    const service = createService(store, { selectorsStore });
    const runner = createTaskRunner({
      store,
      service,
      selectorsStore,
      getDshCtx: () => activeDshCtx,
    });
    sharedRuntime = { store, selectorsStore, service, runner };
  }
  return sharedRuntime;
}

export function apply(ctx) {
  activeDshCtx = ctx;
  const { store, selectorsStore, service, runner } = getSharedRuntime();
  const handleHttp = createHttpHandler({ store, service, runner, selectorsStore, base: API_BASE });
  if (!ctx.webServer || typeof ctx.webServer.register !== 'function') {
    const noop = () => { if (activeDshCtx === ctx) activeDshCtx = null; };
    if (typeof ctx.on === 'function') ctx.on('dispose', noop);
    return noop;
  }
  // 先清理任何上一次热重载残留的路由句柄，彻底杜绝热更新报 duplicate prefix route
  if (typeof globalThis.__eapDisposeRoute === 'function') {
    try { globalThis.__eapDisposeRoute(); } catch { /* ignore */ }
    globalThis.__eapDisposeRoute = null;
  }
  const disposeRoute = ctx.webServer.register({
    kind: 'prefix',
    path: API_BASE,
    handler: (req, res) => { handleHttp(req, res); },
  });
  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    if (activeDshCtx === ctx) activeDshCtx = null;
    if (globalThis.__eapDisposeRoute === cleanup) globalThis.__eapDisposeRoute = null;
    try { if (typeof disposeRoute === 'function') disposeRoute(); } catch { /* ignore */ }
  };
  globalThis.__eapDisposeRoute = cleanup;
  // Cordis 卸载/热更新通过 ctx.on('dispose') 释放路由，绝不能只依赖 return 函数
  if (typeof ctx.on === 'function') {
    ctx.on('dispose', cleanup);
  }
  return cleanup;
}
