/**
 * Where this tool keeps the pictures of pages that have no window of their own. The helper writes the picture of a
 * window. A page's is written by the session, into `clara-screen-shots` in the system's temporary folder or into
 * the folder the session was given (`SessionOptions.shotDir`).
 *
 * A picture shows what was on the page, and what an act typed there with it. So its file is the person's alone,
 * and so is the folder this tool chose. A picture is removed once it is an hour old, as the helper removes its own.
 * Nothing here runs by itself: a folder is looked through when a picture is about to be written into it.
 */
import { chmod, lstat, open, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** How long a page's picture is kept: the helper's own time for the picture of a window. */
export const PAGE_PICTURE_KEEP_MS = 60 * 60_000
/** How often a folder is looked through for pictures past that time, at most: the helper's own. */
export const PAGE_PICTURE_SWEEP_MS = 10 * 60_000
const FOLDER_MODE = 0o700, FILE_MODE = 0o600
/** A picture's file as the session names it: `shot_`, twelve characters of a random id, `.jpg`. No other file is removed. */
const OWN_PICTURE = /^shot_[0-9a-f-]{12}\.jpg$/

export class PagePictures {
  /** When each folder was last looked through, by `now`. */
  private readonly swept = new Map<string, number>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) { this.now = now }

  /**
   * Makes the place for a picture that is about to be written to `path` in the folder `dir`, which is there.
   *
   * The file is made first, empty and the person's alone (0600), so that the picture is at no moment anyone
   * else's to read. It is made only where no file is: a name that is taken is refused, not written through.
   * `own` says that the folder is the one this tool chose. That one is made the person's alone (0700) when it is
   * not, and a folder that cannot be made so gets no picture. A folder the session was given keeps its modes.
   *
   * The pictures in the folder that are past their time are removed then, at most once in ten minutes.
   */
  async place(dir: string, path: string, own: boolean): Promise<void> {
    if (own && ((await stat(dir)).mode & 0o077) !== 0) await chmod(dir, FOLDER_MODE)
    await (await open(path, 'wx', FILE_MODE)).close()
    await this.sweep(dir)
  }

  /** Removes this tool's pictures in `dir` that are more than an hour old. One that cannot be read or removed is left. */
  private async sweep(dir: string): Promise<void> {
    const now = this.now(), last = this.swept.get(dir)
    if (last !== undefined && now - last < PAGE_PICTURE_SWEEP_MS) return
    this.swept.set(dir, now)
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (!OWN_PICTURE.test(name)) continue
      const file = join(dir, name)
      // The age of the name itself: a link is not followed to what it names.
      const written = await lstat(file).then(info => info.mtimeMs, () => undefined)
      if (written !== undefined && now - written > PAGE_PICTURE_KEEP_MS) await rm(file, { force: true }).catch(() => {})
    }
  }
}
