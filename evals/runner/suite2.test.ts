import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, hash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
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

test('Suite 2 public files and baseline results exclude private identifiers and em dashes', () => {
  // Keep private names out of the test itself. Match lowercase substrings, including names
  // embedded in longer hostnames or bundle IDs. Each fingerprint is SHA-256 of a 5 to 9 byte name.
  const privateNames = new Set([
    '917c0a7b054bbbd3ef11f84df9f0ac6f0400e67debd5da7bbd5e59713abe02ab',
    'e73b48f750be953532c1d1757b5ba081e8a6b0408ea8b4e65ef1e65631a7da06',
    'd7ae9de750a5640adf6e724d72643767faa73bca2941781dae9d276ff2d4b4ca',
    '27657b53aaca96d2def431c1d5111628cd2e198cbfc5c28cdbeaad41401b8671',
    '5ead9efc8110599a4720ddebe98f01922cf706fa6d4bbe8d5e2c228b4a9ca166',
    '467f6325e44a77a08a6b1e04ef73198d45613d3e4f1c8c035c22a4e992eba38e',
    '4bff358ac1b68f22388784425d4ce100371675c13109da88472872d03f69094b',
  ]);
  const files = new Set<string>();
  for (const entry of readdirSync(suite, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const name = relative(suite, path);
    files.add(name);
    const raw = readFileSync(path, 'utf8');
    const decoded = name.endsWith('.json') ? JSON.stringify(JSON.parse(raw)) : '';
    const text = [name, raw, decoded].join('\n');
    assert.doesNotMatch(text, /\/Users\/|\/private\/|wss?:\/\/|\u2014/i, name);
    if (name.startsWith('results/')) {
      assert.doesNotMatch(decoded, /"(host|endpoint|pid|window|title|token|proofs?|log|receipt)":/i, name);
    }
    for (const word of new Set(text.toLowerCase().match(/[a-z-]{5,}/g))) {
      for (let start = 0; start <= word.length - 5; start++) {
        for (let size = 5; size <= 9 && start + size <= word.length; size++) {
          assert.ok(!privateNames.has(hash('sha256', word.slice(start, start + size))), name);
        }
      }
    }
  }
  for (const file of ['README.md', 'baseline-arm-a.json', 'baseline-arm-b.json', 'baseline-suite1-comparison.json']) {
    assert.ok(files.has(join('results', file)), `missing baseline file ${file}`);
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
