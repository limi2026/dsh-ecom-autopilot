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
    return () => { activeDshCtx = null; };
  }
  const disposeRoute = ctx.webServer.register({
    kind: 'prefix',
    path: API_BASE,
    handler: (req, res) => { handleHttp(req, res); },
  });
  return () => {
    if (activeDshCtx === ctx) activeDshCtx = null;
    try { if (typeof disposeRoute === 'function') disposeRoute(); } catch { /* ignore */ }
  };
}
