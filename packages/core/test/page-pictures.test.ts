import assert from 'node:assert/strict'
import { chmodSync, existsSync, lutimesSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CapabilityRegistry, CdpBackend } from '../src/capabilities/index.ts'
import { PAGE_PICTURE_KEEP_MS, PAGE_PICTURE_SWEEP_MS, PagePictures } from '../src/page-pictures.ts'
import { DesktopSession } from '../src/router/index.ts'
import type { AuditEntry } from '../src/types.ts'

const agent = { id: 'agent-a', name: 'Agent A' }
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
/** Who may do what with a file or a folder: its permission bits. */
const mode = (path: string): number => statSync(path).mode & 0o777
/** A scratch folder for one test, removed when the test is over. */
async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'cs-pictures-'))
  try { return await run(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}
/** A folder with these permission bits, whatever the process's own mask would make of them. */
const folder = (path: string, bits: number): string => { mkdirSync(path); chmodSync(path, bits); return path }

test('the place for a page\'s picture is the person\'s alone before the picture goes into it, and a name that is taken is not written through', async () => {
  await scratch(async dir => {
    const pictures = new PagePictures()
    // The folder this tool chose, as it was left open to others before: it is made the person's alone, and the
    // file is there, empty and the person's alone, before anything is written to it.
    const own = folder(join(dir, 'own'), 0o755)
    const first = join(own, 'shot_1b9d6bcd-bbf.jpg')
    await pictures.place(own, first, true)
    assert.deepEqual([mode(own), mode(first), statSync(first).size], [0o700, 0o600, 0])
    // A folder the session was given keeps the modes it has. The file in it is the person's alone all the same.
    const given = folder(join(dir, 'given'), 0o755)
    const second = join(given, 'shot_2c0e7ade-cc0.jpg')
    await pictures.place(given, second, false)
    assert.deepEqual([mode(given), mode(second)], [0o755, 0o600])
    // A name that is taken is refused. Nothing is written through what is there: a link to another file is not followed.
    const elsewhere = join(dir, 'elsewhere.txt')
    writeFileSync(elsewhere, 'kept')
    const taken = join(own, 'shot_3d1f8bef-dd1.jpg')
    symlinkSync(elsewhere, taken)
    await assert.rejects(pictures.place(own, taken, true), (error: unknown) => (error as NodeJS.ErrnoException).code === 'EEXIST')
    assert.equal(readFileSync(elsewhere, 'utf8'), 'kept')
  })
})

test('the pictures of pages are removed once they are an hour old, when another is written and at most once in ten minutes, and nothing else in the folder is', async () => {
  // The helper's own times for the pictures of windows: an hour, looked through every ten minutes.
  assert.deepEqual([PAGE_PICTURE_KEEP_MS, PAGE_PICTURE_SWEEP_MS], [3_600_000, 600_000])
  await scratch(async dir => {
    let now = Date.now()
    const pictures = new PagePictures(() => now)
    /** A file that was last written `age` ms ago by the test's clock. */
    const aged = (name: string, age: number): string => {
      writeFileSync(join(dir, name), 'x')
      utimesSync(join(dir, name), (now - age) / 1000, (now - age) / 1000)
      return name
    }
    const minute = 60_000, long = 3 * PAGE_PICTURE_KEEP_MS
    const old = aged('shot_00000000-001.jpg', PAGE_PICTURE_KEEP_MS + minute)
    const young = aged('shot_00000000-002.jpg', PAGE_PICTURE_KEEP_MS - minute)
    // Not this tool's pictures by their names, however old: another kind of file, another ending, an id that is no
    // id, a longer name that ends like a picture's.
    const others = [aged('notes.txt', long), aged('shot_00000000-003.png', long), aged('shot_zzzzzzzz-004.jpg', long), aged('my-shot_00000000-005.jpg', long)]
    // A link under a picture's name is judged by its own age and removed by itself: what it names is not this tool's.
    const named = aged('kept.txt', 0)
    const link = 'shot_00000000-006.jpg'
    symlinkSync(join(dir, named), join(dir, link))
    lutimesSync(join(dir, link), (now - long) / 1000, (now - long) / 1000)
    const left = (): string[] => readdirSync(dir).sort()
    const write = async (name: string): Promise<string> => { await pictures.place(dir, join(dir, name), false); return name }

    const first = await write('shot_00000000-00a.jpg')
    assert.deepEqual(left(), [named, ...others, young, first].sort(), `the old picture and the old link are gone, and nothing else: ${old}, ${link}`)
    // Within ten minutes of that the folder is not looked through again, and after them it is.
    const later = aged('shot_00000000-007.jpg', PAGE_PICTURE_KEEP_MS + minute)
    now += PAGE_PICTURE_SWEEP_MS - 1
    const second = await write('shot_00000000-00b.jpg')
    assert.deepEqual(left(), [named, ...others, young, first, later, second].sort())
    now += 1
    const third = await write('shot_00000000-00c.jpg')
    // By now the picture that was young is past its hour too. The ones written in the last ten minutes are not.
    assert.deepEqual(left(), [named, ...others, first, second, third].sort())
    // Each folder has its own time: one that was not looked through yet is, at once.
    const other = folder(join(dir, 'other'), 0o700)
    writeFileSync(join(other, 'shot_00000000-008.jpg'), 'x')
    utimesSync(join(other, 'shot_00000000-008.jpg'), (now - long) / 1000, (now - long) / 1000)
    await pictures.place(other, join(other, 'shot_00000000-00d.jpg'), false)
    assert.deepEqual(readdirSync(other), ['shot_00000000-00d.jpg'])
  })
})

/** A page that is not there, for a session with no helper: it answers what a look and a listing ask of it. */
const page = () => Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => { throw new Error('this page has no socket') } }), {
  viewport: async () => ({ width: 800, height: 600, scale: 1 }),
  layout: async () => ({ width: 800, height: 600, zoom: 1, scale: 1, visible: true, title: 'Ferry booking' }),
  pageInfo: async () => ({ title: 'Ferry booking', url: 'https://ferry.example/book' }),
  screenshot: async () => JPEG,
  evaluate: async () => 'button "Book" 10,10 80x24',
  blocker: async () => undefined,
})

test('a session writes a page\'s picture into a place that is the person\'s alone and removes the ones past their hour, and a place the caller named is left as it is', async () => {
  await scratch(async dir => {
    const registry = new CapabilityRegistry({ surface: 'headless-cdp' })
    const window = registry.attachCdp(page())
    // A folder the session is given, open to others as its owner made it, with a picture from an hour and more
    // ago, as an earlier session left it, and a file that is not a picture.
    const pictures = folder(join(dir, 'pictures'), 0o755)
    for (const name of ['shot_00000000-001.jpg', 'notes.txt']) {
      writeFileSync(join(pictures, name), 'x')
      utimesSync(join(pictures, name), (Date.now() - 2 * PAGE_PICTURE_KEEP_MS) / 1000, (Date.now() - 2 * PAGE_PICTURE_KEEP_MS) / 1000)
    }
    const lines: AuditEntry[] = []
    const session = new DesktopSession({ registry, shotDir: pictures, audit: { record: entry => { lines.push(entry) } } })
    const look = await session.look(agent, { window })
    assert.deepEqual([look.path, mode(look.path), [...readFileSync(look.path)]], [join(pictures, `${look.shot}.jpg`), 0o600, [...JPEG]])
    assert.deepEqual(readdirSync(pictures).sort(), ['notes.txt', `${look.shot}.jpg`].sort(), 'the old picture went as this one was written')
    assert.equal(mode(pictures), 0o755, 'the folder is its owner\'s to open or close')

    // The picture after an act is written the same way, and its own line of the trail says where its file is.
    const after = await session.lookAfter(agent, window) as { shot: string; path: string }
    assert.deepEqual([after.path, mode(after.path)], [join(pictures, `${after.shot}.jpg`), 0o600])
    assert.deepEqual(lines.filter(entry => entry.event === 'screen.look').map(entry => entry.detail), [{ window, shot: look.shot }, { window, shot: after.shot, path: after.path, after: true }])

    // A place the caller named is the caller's: what is there is written over as before, and nothing beside it is removed.
    const named = join(dir, 'named.jpg'), beside = join(dir, 'shot_00000000-002.jpg')
    writeFileSync(named, 'what was there')
    writeFileSync(beside, 'x')
    utimesSync(beside, (Date.now() - 2 * PAGE_PICTURE_KEEP_MS) / 1000, (Date.now() - 2 * PAGE_PICTURE_KEEP_MS) / 1000)
    const kept = await session.look(agent, { window, out: named })
    assert.deepEqual([kept.path, [...readFileSync(named)], existsSync(beside)], [named, [...JPEG], true])

    // A session that is given no folder uses one of this tool's own in the system's temporary folder, and makes
    // that one the person's alone. The test names the temporary folder for as long as it looks.
    const temporary = process.env.TMPDIR
    process.env.TMPDIR = dir
    try {
      const chosen = folder(join(dir, 'clara-screen-shots'), 0o755)
      const plain = new DesktopSession({ registry })
      const seen = await plain.look(agent, { window })
      assert.deepEqual([seen.path, mode(chosen), mode(seen.path)], [join(chosen, `${seen.shot}.jpg`), 0o700, 0o600])
      await plain.close()
    } finally { if (temporary === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = temporary }
    await session.close()
  })
})
