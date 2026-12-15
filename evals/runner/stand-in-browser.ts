// A stand-in for a browser, for the tests of how a page's driver waits for one. It is a process that prints a
// DevTools port as a browser does, lists one page there, takes that page's socket, and answers each command with
// nothing in it: after the wait it was given for that command, or never. It opens no window and starts nothing.
//
//   node stand-in-browser.ts '[400]'      the first command is answered after 400 ms, every later one at once
//   node stand-in-browser.ts '[0,null]'   the first is answered at once and the second never
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The wait before each command's answer, in the order the commands arrive. `null` is no answer. Past the list: at once. */
const waits = JSON.parse(process.argv[2] ?? '[]') as (number | null)[];
let commands = 0;

const server = createServer((req, res) => {
  const { port } = server.address() as AddressInfo;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(req.url === '/json' ? [{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }] : []));
});

server.on('upgrade', (req, socket) => {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('error', () => {});
  let unread = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    unread = Buffer.concat([unread, chunk]);
    // Several frames can arrive at once, and one can arrive in pieces.
    for (;;) {
      if (unread.length < 2) return;
      let length = unread[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (unread.length < 4) return;
        length = unread.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (unread.length < 10) return;
        length = Number(unread.readBigUInt64BE(2));
        offset = 10;
      }
      if (unread.length < offset + 4 + length) return;
      const opcode = unread[0]! & 0x0f;
      const mask = unread.subarray(offset, offset + 4);
      const payload = Buffer.from(unread.subarray(offset + 4, offset + 4 + length));
      unread = unread.subarray(offset + 4 + length);
      if (opcode === 8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      if (opcode !== 1) continue;
      for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
      const { id } = JSON.parse(payload.toString('utf8')) as { id: number };
      const wait = waits[commands++];
      if (wait === null) continue;
      // An answer this short fits a frame with a one-byte length.
      const answer = Buffer.from(JSON.stringify({ id, result: {} }));
      setTimeout(() => socket.write(Buffer.concat([Buffer.from([0x81, answer.length]), answer])), wait ?? 0);
    }
  });
});

server.listen(0, '127.0.0.1', () => {
  process.stderr.write(`DevTools listening on ws://127.0.0.1:${(server.address() as AddressInfo).port}/devtools/browser/stand-in\n`);
});
