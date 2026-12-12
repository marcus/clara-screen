#!/usr/bin/env node
// A serial MCP recorder. Use stdio for a card, list/call for operator checks.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const [cardId, action, tool, rawArgs, ...extra] = process.argv.slice(2);
const { SUITE2_LOG_DIR: dir, SUITE2_CALLER: caller = `suite2-${cardId}`,
  SUITE2_VLA_URL: endpoint, CLARA_SCREEN_BIN: bin, CLARA_SCREEN_CLI: cli } = process.env;
if (!dir || !/^S(0[1-9]|10)$/.test(cardId) || extra.length ||
    (action === 'call' ? !tool : !['list', 'stdio'].includes(action) || tool)) {
  console.error('Usage: SUITE2_LOG_DIR=<dir> node mcp.mjs S01..S10 stdio | list | call <tool> [jsonArgs]');
  process.exit(2);
}
let args;
if (action === 'call') {
  try {
    args = JSON.parse(rawArgs ?? '{}');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error();
  } catch {
    console.error('Expected tool arguments as a JSON object');
    process.exit(2);
  }
}

mkdirSync(dir, { recursive: true, mode: 0o700 });
const env = { ...process.env };
delete env.CLARA_SCREEN_CDP_URL;
delete env.CLARA_SCREEN_VLA_URLS;
if (endpoint) env.CLARA_SCREEN_VLA_URLS = endpoint;
env.CLARA_SCREEN_SHOTS_FILE = env.SUITE2_SHOTS_FILE || join(dir, 'shots.json');
const entry = cli || fileURLToPath(new URL('../../packages/cli/src/cli.ts', import.meta.url));
const child = spawn(bin || process.execPath, [...(bin ? [] : [entry]), 'mcp', '--caller', caller],
  { env, stdio: ['pipe', 'pipe', 'inherit'] });
const closed = new Promise(resolve => child.once('close', resolve));
child.on('error', error => console.error('MCP process error:', error.code));
child.stdin.on('error', error => console.error('MCP input error:', error.code));
const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let sequence = 0;
const receiptPattern = new RegExp(`^${cardId}-(\\d+)\\.json$`);
for (const name of readdirSync(dir)) {
  const match = receiptPattern.exec(name);
  if (match) sequence = Math.max(sequence, Number(match[1]));
}

function record(request, reply, ts, wallMs) {
  const { method, id, params } = request;
  const callId = `${cardId}-${String(++sequence).padStart(2, '0')}`;
  const result = reply.result;
  const content = result?.content ?? [];
  const texts = content.filter(c => c.type === 'text').map(c => c.text);
  const images = content.filter(c => c.type === 'image');
  const imageBytes = images.reduce((n, c) => n + Buffer.byteLength(c.data, 'base64'), 0);
  const isError = Boolean(reply.error || result?.isError);
  const isCall = method === 'tools/call';
  const discovery = method === 'initialize' ? result?.instructions : method === 'tools/list' && result?.tools;
  const summary = {
    callId, cardId, id, ts, wallMs, method, tool: isCall ? params?.name : null,
    args: isCall ? params?.arguments : null, isError,
    textBytes: texts.reduce((n, text) => n + Buffer.byteLength(text), 0),
    discoveryBytes: discovery ? Buffer.byteLength(typeof discovery === 'string' ? discovery : JSON.stringify(discovery)) : 0,
    images: images.length, imageBytes,
  };
  // Keep the original image on the wire only. For proof, request a private shot path.
  const output = reply.error ? { error: reply.error }
    : isCall ? result?.structuredContent ?? { texts } : result;
  const line = value => {
    const json = JSON.stringify(value);
    return (endpoint ? json.replaceAll(endpoint, '[endpoint]') : json) + '\n';
  };
  writeFileSync(join(dir, `${callId}.json`), line({ ...summary, output }), { flag: 'wx', mode: 0o600 });
  appendFileSync(join(dir, 'calls.jsonl'), line(summary), { mode: 0o600 });
  return { output, isError };
}

async function send(request) {
  const ts = new Date().toISOString();
  const start = performance.now();
  child.stdin.write(JSON.stringify(request) + '\n');
  if (request.id === undefined) return;
  for (;;) {
    const { value, done } = await replies.next();
    const reply = done ? { id: request.id, error: { message: 'no_reply' } } : JSON.parse(value);
    if (reply.id === undefined) {
      if (action === 'stdio') process.stdout.write(value + '\n');
      continue;
    }
    if (reply.id !== request.id) throw new Error('MCP response ID mismatch');
    const receipt = record(request, reply, ts, Math.round(performance.now() - start));
    if (done) throw new Error('MCP closed before responding');
    if (action === 'stdio') process.stdout.write(value + '\n');
    return receipt;
  }
}

try {
  if (action === 'stdio') {
    for await (const line of createInterface({ input: process.stdin })) {
      if (line.trim()) await send(JSON.parse(line));
    }
  } else {
    const init = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: caller, version: '1' },
    } });
    if (init.isError) throw new Error('MCP initialization failed');
    await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const { output, isError } = await send({ jsonrpc: '2.0', id: 2, method: `tools/${action}`,
      params: action === 'call' ? { name: tool, arguments: args } : {} });
    const result = action === 'list' ? { ...init.output, ...output } : output;
    process.stdout.write(JSON.stringify(result) + '\n');
    if (isError) process.exitCode = 1;
  }
} finally {
  child.stdin.end();
  if (await closed !== 0) process.exitCode = 1;
}
