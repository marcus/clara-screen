import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inflateSync } from 'node:zlib';

const suite = join(import.meta.dirname, '..', 'suite2');
const bench = readFileSync(join(suite, 'bench.html'), 'utf8');

function scratch(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'suite2-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return realpathSync(path);
}

for (const flags of [[], ['-S']]) {
  test(`Suite 2 stages hashed fixtures ${flags.length ? 'without site packages' : 'with the default Python'}`, t => {
    const cwd = scratch(t);
    const root = join(cwd, 'new trial');
    const token = 'Test23aZ';
    const stage = (value: string) => spawnSync('python3', [...flags, join(suite, 'stage.py'), root, value],
      { cwd, encoding: 'utf8' });
    assert.equal(stage('../escape').status, 2);
    const result = stage(token);
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
    assert.deepEqual(JSON.parse(result.stdout), manifest);
    assert.equal(manifest.root, root);
    assert.equal(manifest.token, token);
    const files = ['bench.html', `Atlas-${token}.pdf`, `s04/Source-${token}.png`];
    const [html, pdf, png] = files.map(path => readFileSync(join(root, path)));
    assert.deepEqual(manifest.hashes, Object.fromEntries(files.map(path =>
      [path, createHash('sha256').update(readFileSync(join(root, path))).digest('hex')])));
    assert.equal(html.toString(), bench);
    const document = pdf.toString('latin1');
    assert.match(document, /^%PDF-/);
    assert.equal(document.match(/\/Type\s*\/Page\b/g)?.length, 3);
    for (const word of ['ONE', 'TWO', 'THREE']) assert.ok(document.includes(`${word}-${token}`));
    const xref = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(document);
    assert.ok(xref && document.startsWith('xref', Number(xref[1])));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [640, 420]);
    assert.equal(png.toString('ascii', png.length - 8, png.length - 4), 'IEND');
    const chunks: Buffer[] = [];
    for (let offset = 8; offset < png.length;) {
      const length = png.readUInt32BE(offset);
      if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
        chunks.push(png.subarray(offset + 8, offset + 8 + length));
      }
      offset += length + 12;
    }
    const pixels = inflateSync(Buffer.concat(chunks));
    assert.equal(pixels.length, (640 * 3 + 1) * 420);
    if (flags.length) {
      const center = 160 * (640 * 3 + 1) + 1 + 320 * 3;
      assert.deepEqual([...pixels.subarray(center, center + 3)], [34, 165, 89]);
    }
    assert.equal(stage('Another').status, 2, 'refuse to overwrite an existing trial');
  });
}

test('Suite 2 public files exclude private identifiers and em dashes', () => {
  for (const entry of readdirSync(suite, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile()) assert.doesNotMatch(entry.name + '\n' + readFileSync(path, 'utf8'),
      /aerie|eagle|marcus|vorwaller|clara-ui|sleeper|bambu|\/Users\/|\u2014/i, entry.name);
  }
});

test('Suite 2 accepts all three fragments and retains the nested drag witnesses', () => {
  // The original HTML shares one hash parser across the three modes.
  const pattern = bench.match(/= \/(.+)\/\.exec\(location\.hash\)/);
  assert.ok(pattern);
  const parser = new RegExp(pattern[1]);
  for (const fragment of ['#cover', '#target', '#grid']) {
    assert.deepEqual(parser.exec(`${fragment}-Test23`)?.slice(1), [fragment.slice(1), 'Test23']);
  }
  for (const marker of ['Outer tray', 'Inner tray', 'Row ', 'attachShadow', 'aria-valuenow',
    'setPointerCapture', 'thumb downs', 'moves.size', 'released ']) assert.ok(bench.includes(marker), marker);
});

test('Suite 2 records a serial MCP card and separate operator calls without a desktop', t => {
  const cwd = scratch(t);
  const env = { ...process.env, SUITE2_LOG_DIR: cwd, SUITE2_CALLER: 'suite2-test',
    CLARA_SCREEN_SOCKET: '/nonexistent', CLARA_SCREEN_BIN: '', CLARA_SCREEN_CLI: '',
    SUITE2_VLA_URL: '', SUITE2_SHOTS_FILE: '', CLARA_SCREEN_POLICY: '', CLARA_SCREEN_AUDIT: '', HOME: cwd };
  const run = (args: string[], input?: string) => spawnSync(process.execPath,
    [join(suite, 'mcp.mjs'), 'S02', ...args], { env, cwd, input, encoding: 'utf8', timeout: 15000 });
  const messages = [
    { id: 8, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { method: 'notifications/initialized' },
    { id: 'catalog', method: 'tools/list' },
    { id: 9, method: 'tools/call', params: { name: 'desktop_policy', arguments: {} } },
  ];
  const session = run(['stdio'], messages.map(m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join(''));
  assert.equal(session.status, 0, session.stderr);
  const replies = session.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(reply => reply.id), [8, 'catalog', 9]);
  assert.ok(replies[1].result.tools.some((tool: { name: string }) => tool.name === 'desktop_window'));
  assert.equal(replies[2].result.structuredContent.caller, env.SUITE2_CALLER);
  const failed = run(['call', 'unknown_tool', '{}']);
  assert.equal(failed.status, 1, failed.stderr);
  const list = run(['list']);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).tools, replies[1].result.tools);
  const ledger = readFileSync(join(cwd, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(ledger.length, 7);
  assert.ok(ledger[1].discoveryBytes > 0);
  assert.equal(ledger[2].textBytes, Buffer.byteLength(replies[2].result.content[0].text));
  assert.equal(ledger[2].isError, false);
  assert.equal(ledger[4].isError, true);
  for (const entry of ledger) {
    const { output, ...summary } = JSON.parse(readFileSync(join(cwd, entry.callId + '.json'), 'utf8'));
    assert.deepEqual(summary, entry);
    assert.ok(output);
  }
});
