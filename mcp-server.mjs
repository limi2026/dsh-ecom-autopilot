#!/usr/bin/env node
// Zero-dependency MCP JSON-RPC 2.0 stdio server exposing all 9 pure read/write tools.
import readline from 'node:readline';
import { Store } from './core/store.mjs';
import { MCP_TOOL_DEFINITIONS, createService } from './core/mcp-tools.mjs';
import { GuardError } from './core/guards.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'dsh-ecom-autopilot', version: '1.0.0' };

export function createMcpDispatcher(service) {
  return async function dispatch(message) {
    if (!message || typeof message !== 'object') return null;
    const { id, method, params = {} } = message;

    // Notifications (no id) require no response
    if (id === undefined || id === null) return null;

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: MCP_TOOL_DEFINITIONS.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          },
        };
      }

      if (method === 'tools/call') {
        const toolName = String(params.name || '');
        const toolArgs = params.arguments || {};
        try {
          const data = await service.callMcpTool(toolName, toolArgs);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data) }],
              isError: false,
            },
          };
        } catch (err) {
          const payload = err instanceof GuardError
            ? { ok: false, code: err.code, error: err.message, details: err.details }
            : { ok: false, code: 'TOOL_ERROR', error: String(err && err.message ? err.message : err) };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
              isError: true,
            },
          };
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: String(err && err.message ? err.message : err) },
      };
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = new Store();
  const service = createService(store);
  const dispatch = createMcpDispatcher(service);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    const reply = await dispatch(msg);
    if (reply) {
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  });
}
