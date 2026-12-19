#!/usr/bin/env node
// Standalone local preview server for dsh-ecom-autopilot (zero dependencies).
// Serves the exact same /ecom-autopilot/* API and oil-ui client.js workbench outside DSH Desktop.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './core/store.mjs';
import { SelectorsStore } from './core/selectors.mjs';
import { createService } from './core/mcp-tools.mjs';
import { createTaskRunner } from './core/runner.mjs';
import { API_BASE, createHttpHandler } from './core/http-handler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_JS_PATH = path.join(__dirname, 'client.js');

const SHELL_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>抖店商品卡自运营工作台 · DeepSeek Harness 插件</title>
  <style>
    html, body, #app { margin: 0; padding: 0; height: 100%; background: #fafafa; }
  </style>
</head>
<body>
  <div id="app"></div>
  <script src="/client.js"></script>
  <script>
    if (typeof window.__EcomAutopilotMount === 'function') {
      window.__EcomAutopilotMount(document.getElementById('app'), { apiBase: '${API_BASE}' });
    }
  </script>
</body>
</html>`;

export function createStandaloneServer(options = {}) {
  const store = options.store || new Store({
    dataFile: options.dataFile,
    mediaRoot: options.mediaRoot,
  });
  const selectorsStore = options.selectorsStore || new SelectorsStore();
  const service = options.service || createService(store, { selectorsStore });
  const runner = options.runner || createTaskRunner({ store, service, selectorsStore, egoExecutor: options.egoExecutor });
  const handleApi = createHttpHandler({ store, service, runner, selectorsStore, base: API_BASE });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname.startsWith(API_BASE)) {
      handleApi(req, res);
      return;
    }
    if (url.pathname === '/client.js') {
      if (!fs.existsSync(CLIENT_JS_PATH)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('client.js not built yet');
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
      });
      fs.createReadStream(CLIENT_JS_PATH).pipe(res);
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(SHELL_HTML);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  return { server, store, service };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 3890);
  const host = process.env.HOST || '127.0.0.1';
  const { server } = createStandaloneServer();
  server.listen(port, host, () => {
    console.log(`[dsh-ecom-autopilot] Workbench ready at http://${host}:${port}`);
  });
}
