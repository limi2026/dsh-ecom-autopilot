// DSH Agent Tools Sub-Plugin: registers all 10 pure read/write tools in any session scope.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MCP_TOOL_DEFINITIONS } from './core/mcp-tools.mjs';
import { getSharedRuntime } from './index.js';

export const name = 'dsh-ecom-autopilot-tools';
export const inject = ['tools'];

let defineToolPromise = null;

async function loadDefineTool() {
  if (!defineToolPromise) {
    defineToolPromise = (async () => {
      try {
        const mod = await import('@deepseek-ai/dsh-tools');
        if (typeof mod.defineTool === 'function') return mod.defineTool;
      } catch { /* fallback */ }

      const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
      const candidates = [
        path.join(home, 'profiles', 'desktop', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'),
        path.join(home, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'),
      ];
      let dir = process.argv[1] ? path.dirname(process.argv[1]) : '';
      for (let i = 0; i < 10 && dir && dir !== path.dirname(dir); i += 1, dir = path.dirname(dir)) {
        candidates.push(path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'));
        candidates.push(path.join(dir, '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'));
      }
      const resources = process.resourcesPath || path.join(path.dirname(process.execPath), '..', 'Resources');
      candidates.push(path.join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'));

      for (const file of candidates) {
        try {
          if (!fs.existsSync(file)) continue;
          const mod = await import(pathToFileURL(file).href);
          if (typeof mod.defineTool === 'function') return mod.defineTool;
        } catch { /* next */ }
      }
      return null;
    })();
  }
  return defineToolPromise;
}

// Convert standard JSON Schema into DSH value-schema DSL:
// - `required: true` goes on individual properties (never `required: [...]` on nested objects)
// - freeform `{ type: 'object' }` carries `additionalProperties: true`
function toDshValueSchema(node = {}, isRequired = false) {
  if (!node || typeof node !== 'object') return { type: 'string' };
  const out = {};
  if (node.type) out.type = node.type;
  if (node.description) out.description = node.description;
  if (node.default !== undefined) out.default = node.default;
  if (Array.isArray(node.enum)) out.enum = node.enum;
  if (isRequired) out.required = true;

  if (node.type === 'object') {
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.required)) {
      out.properties = {};
      for (const [k, v] of Object.entries(node.properties)) {
        out.properties[k] = toDshValueSchema(v, false);
      }
      if (node.additionalProperties !== undefined) {
        out.additionalProperties = node.additionalProperties;
      }
    } else {
      // DSH value-schema DSL rejects nested `required` arrays; expose freeform object with clear description
      out.additionalProperties = true;
    }
  } else if (node.type === 'array') {
    out.items = node.items ? toDshValueSchema(node.items, false) : { type: 'object', additionalProperties: true };
  }
  return out;
}

function convertSchemaToParameters(inputSchema = {}) {
  const props = inputSchema.properties || {};
  const requiredSet = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
  const params = {};
  for (const [key, def] of Object.entries(props)) {
    params[key] = toDshValueSchema(def, requiredSet.has(key));
  }
  return params;
}

export function apply(ctx) {
  const { service } = getSharedRuntime();
  const disposers = [];
  let disposed = false;

  loadDefineTool().then((defineTool) => {
    if (disposed || !ctx.tools || typeof ctx.tools.register !== 'function') return;
    for (const def of MCP_TOOL_DEFINITIONS) {
      try {
        const spec = {
          name: def.name,
          description: def.description,
          parameters: convertSchemaToParameters(def.inputSchema),
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async (args = {}) => service.callMcpTool(def.name, args),
        };
        const tool = defineTool
          ? defineTool(spec)
          : { ...spec, parameters: def.inputSchema };
        const d = ctx.tools.register(tool);
        if (typeof d === 'function') disposers.push(d);
      } catch (err) {
        try { ctx.logger?.warn?.(`[dsh-ecom-autopilot] register tool "${def.name}" failed: ${err?.message || err}`); } catch {}
      }
    }
  }).catch((err) => {
    try { ctx.logger?.warn?.(`[dsh-ecom-autopilot] loadDefineTool failed: ${err?.message || err}`); } catch {}
  });

  return () => {
    disposed = true;
    for (const d of disposers) {
      try { d(); } catch { /* ignore */ }
    }
  };
}
