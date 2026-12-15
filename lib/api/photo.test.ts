// @vitest-environment node
//
// Node, not the suite-wide jsdom: jsdom's File has no `arrayBuffer()`, which is
// the exact method the upload path calls. Running this in jsdom would fail on
// the polyfill rather than on the behaviour under test.

/**
 * lib/api/photo.test.ts — the photo volume's failure behaviour.
 *
 * These pin the fix for the silent-upload-failure bug: a photo directory the
 * container cannot write produced a bare 500 with nothing logged, so submitting
 * a chore with a photo just failed while `docker ps` still said "healthy".
 *
 * The suite runs as an unprivileged user, so `chmod 0o555` genuinely blocks
 * writes — the same EACCES the deployed container hit once the directory was
 * restored from a backup under the wrong owner.
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './errors'
import { PHOTO_PRESET } from './image'
import { ensurePhotoDir, readPhoto, saveAvatar, savePhoto } from './photo'

let dir: string
const original = process.env.PHOTO_DIR

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'habithero-photo-'))
  process.env.PHOTO_DIR = dir
})

afterEach(async () => {
  // Restore write permission first or the cleanup itself fails.
  await fs.chmod(dir, 0o755).catch(() => {})
  await fs.rm(dir, { recursive: true, force: true })
  if (original === undefined) delete process.env.PHOTO_DIR
  else process.env.PHOTO_DIR = original
})

/** A minimal File, as the route handlers receive from multipart form data. */
function fakeFile(name = 'proof.jpg', bytes = 32): File {
  return new File([new Uint8Array(bytes)], name, { type: 'image/jpeg' })
}

describe('savePhoto', () => {
  it('stores the file and returns its serve URL', async () => {
    const url = await savePhoto(fakeFile())

    expect(url).toMatch(/^\/api\/photos\/[0-9a-f-]{36}\.jpg$/)
    expect(await fs.readdir(dir)).toHaveLength(1)
  })

  it('reports an unwritable directory as STORAGE_UNAVAILABLE, not a bare 500', async () => {
    await fs.chmod(dir, 0o555) // readable + traversable, not writable

    const err = await savePhoto(fakeFile()).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe('STORAGE_UNAVAILABLE')
    expect((err as ApiError).status).toBe(503)
    // Nothing was written, and the message says what an operator must fix.
    expect(await fs.readdir(dir)).toHaveLength(0)
  })

  it('still rejects a bad upload as BAD_REQUEST, not as a volume failure', async () => {
    // A 13 MB file is over MAX_UPLOAD_BYTES: the caller's problem, not the
    // mount's. Volume mapping must not swallow ordinary validation.
    const err = await savePhoto(fakeFile('huge.jpg', 13 * 1024 * 1024)).catch(
      (e: unknown) => e,
    )

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe('BAD_REQUEST')
  })
})

/** A real encoded image of the given size — the upload path now decodes what
 * it is handed, so a buffer of zero bytes no longer exercises it. */
async function imageFile(
  name: string,
  width: number,
  height: number,
  type = 'image/jpeg',
): Promise<File> {
  const channels = 3
  const raw = Buffer.alloc(width * height * channels)
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 97 + ((i / width) | 0) * 31) % 256
  const bytes = await sharp(raw, { raw: { width, height, channels } })
    .jpeg({ quality: 95 })
    .toBuffer()
  return new File([bytes], name, { type })
}

/** Longest edge of an image on disk. */
async function longestEdge(file: string): Promise<number> {
  const meta = await sharp(await fs.readFile(file)).metadata()
  return Math.max(meta.width ?? 0, meta.height ?? 0)
}

describe('savePhoto — normalization on the way in', () => {
  // The bug this pins: the gateway agent POSTs a photo straight from Telegram,
  // bypassing the browser downscaler entirely, so files well over the app's own
  // 1280px promise were landing on the volume — 2048×1536 among them.
  it('caps an oversized upload at the photo dimension, whatever client sent it', async () => {
    const url = await savePhoto(await imageFile('from-agent.jpg', 2048, 1536))

    const stored = path.join(dir, path.basename(url))
    expect(await longestEdge(stored)).toBeLessThanOrEqual(PHOTO_PRESET.maxDim)
  })

  it('caps an avatar much tighter — it is inlined into the public /pin page', async () => {
    const url = await saveAvatar(await imageFile('face.jpg', 2048, 1536))

    const stored = path.join(dir, path.basename(url))
    expect(await longestEdge(stored)).toBe(256)
  })

  it('names the file after the bytes, not after what the client called it', async () => {
    // A JPEG announced as `.png`: the serve route derives the content type from
    // the extension, so trusting the name would hand a browser the wrong one.
    const url = await savePhoto(await imageFile('mislabelled.png', 1600, 1200))

    expect(url).toMatch(/\.jpg$/)
  })

  it('still stores something it cannot decode, rather than failing the upload', async () => {
    const url = await savePhoto(fakeFile('proof.jpg')) // 32 zero bytes

    expect(url).toMatch(/^\/api\/photos\/[0-9a-f-]{36}\.jpg$/)
    expect(await fs.readdir(dir)).toHaveLength(1)
  })

  it('refuses an undecodable avatar too big to shrink, which /pin would inline', async () => {
    // An avatar is base64-inlined into the PUBLIC login page. Bytes no encoder
    // can shrink (an iPhone .heic reaching the API directly — the prebuilt
    // libvips has no HEVC decoder) must not be waved through at megabytes.
    const huge = new File([new Uint8Array(1024 * 1024)], 'shot.heic', { type: 'image/heic' })

    const err = await saveAvatar(huge).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe('BAD_REQUEST')
    expect(await fs.readdir(dir)).toHaveLength(0)
  })

  it('applies no such ceiling to a chore photo — nothing public inlines it', async () => {
    const huge = new File([new Uint8Array(1024 * 1024)], 'shot.heic', { type: 'image/heic' })

    await expect(savePhoto(huge)).resolves.toMatch(/\.heic$/)
  })
})

describe('ensurePhotoDir', () => {
  it('reports a writable directory', async () => {
    await expect(ensurePhotoDir()).resolves.toEqual({
      writable: true,
      dir,
      repaired: false,
    })
  })

  it('creates the directory when it does not exist yet', async () => {
    process.env.PHOTO_DIR = path.join(dir, 'nested', 'photos')

    const status = await ensurePhotoDir()

    expect(status.writable).toBe(true)
    await expect(fs.stat(process.env.PHOTO_DIR)).resolves.toBeTruthy()
  })

  it('reports an unwritable directory with the errno, so health can name it', async () => {
    await fs.chmod(dir, 0o555)

    const status = await ensurePhotoDir()

    // The chown repair runs but cannot help here: the directory is already
    // owned by this process, so it is the mode bits — not the owner — that
    // block the write, and the original errno is what gets reported.
    expect(status).toEqual({ writable: false, dir, reason: 'EACCES' })
  })

  // The real failure is ownership, not mode: a restore hands the directory back
  // owned by someone else and chown fixes it. Reproducing that for real needs
  // CAP_CHOWN, which the test runner does not have, so the privileged chown is
  // stubbed here to pin the logic — the capability itself was verified against
  // the built image with `docker run --cap-drop ALL --cap-add CHOWN`.
  it('reports repaired: true when taking ownership makes it writable', async () => {
    await fs.chmod(dir, 0o555)
    const chown = vi.spyOn(fs, 'chown').mockImplementation(async () => {
      await fs.chmod(dir, 0o755) // stand-in for "now we own it"
    })

    const status = await ensurePhotoDir()

    expect(chown).toHaveBeenCalledWith(dir, process.getuid?.() ?? 0, process.getgid?.() ?? 0)
    expect(status).toEqual({ writable: true, dir, repaired: true })
    chown.mockRestore()
  })
})

describe('savePhoto self-repair', () => {
  it('repairs and retries once, so a restored directory costs no uploads', async () => {
    await fs.chmod(dir, 0o555)
    const chown = vi.spyOn(fs, 'chown').mockImplementation(async () => {
      await fs.chmod(dir, 0o755)
    })

    const url = await savePhoto(fakeFile())

    expect(url).toMatch(/^\/api\/photos\/[0-9a-f-]{36}\.jpg$/)
    // The photo really landed — the retry wrote it, not just the repair.
    expect(await fs.readdir(dir)).toHaveLength(1)
    chown.mockRestore()
  })

  it('still fails cleanly when the repair cannot help', async () => {
    await fs.chmod(dir, 0o555) // owned by us, so chown changes nothing

    const err = await savePhoto(fakeFile()).catch((e: unknown) => e)

    expect((err as ApiError).code).toBe('STORAGE_UNAVAILABLE')
    expect(await fs.readdir(dir)).toHaveLength(0)
  })
})

// The restore that hands the directory back under the wrong owner hands the
// files back the same way. A host-side `tar` of the photo volume stores them
// as the host user, mode 0600, and under `cap_drop: ALL` root cannot read a
// 0600 file it does not own — so every photo and avatar 404s while health
// stays green. Real cross-owner files need CAP_CHOWN, which the runner lacks,
// so "owned by someone else" is stood in for by mode 0000 (unreadable to us,
// same EACCES) and the privileged lchown is stubbed to restore the owner bits.
describe('ensurePhotoDir — files restored under another owner', () => {
  async function unreadable(name: string): Promise<string> {
    const file = path.join(dir, name)
    await fs.writeFile(file, 'jpeg-bytes')
    await fs.chmod(file, 0o000)
    return file
  }

  /** lchown stand-in: "now we own it" means the 0600 owner bits apply to us. */
  function stubLchown() {
    return vi.spyOn(fs, 'lchown').mockImplementation(async (p) => {
      await fs.chmod(p, 0o600)
    })
  }

  afterEach(async () => {
    // Let the outer cleanup delete whatever a test left unreadable.
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      await fs.chmod(path.join(dir, name), 0o600).catch(() => {})
    }
  })

  it('takes ownership of unreadable files once, leaving readable ones alone', async () => {
    const a = await unreadable('a.jpg')
    const b = await unreadable('b.jpg')
    await fs.writeFile(path.join(dir, 'ok.jpg'), 'fine')
    const lchown = stubLchown()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await ensurePhotoDir()

    const uid = process.getuid?.() ?? 0
    const gid = process.getgid?.() ?? 0
    expect(lchown).toHaveBeenCalledTimes(2)
    expect(lchown).toHaveBeenCalledWith(a, uid, gid)
    expect(lchown).toHaveBeenCalledWith(b, uid, gid)
    await expect(fs.readFile(a, 'utf8')).resolves.toBe('jpeg-bytes')
    // Ownership only: nothing is opened up to group/other.
    expect((await fs.stat(a)).mode & 0o077).toBe(0)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/took ownership of 2 file/))

    // Startup-only: the 30s healthcheck must not rescan the directory.
    await fs.chmod(a, 0o000)
    await ensurePhotoDir()
    expect(lchown).toHaveBeenCalledTimes(2)

    lchown.mockRestore()
    warn.mockRestore()
  })

  it('never follows a symlink out of PHOTO_DIR', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'habithero-outside-'))
    const target = path.join(outside, 'secret')
    await fs.writeFile(target, 'x')
    await fs.chmod(target, 0o000)
    await fs.symlink(target, path.join(dir, 'link.jpg'))
    const lchown = stubLchown()

    await ensurePhotoDir()

    expect(lchown).not.toHaveBeenCalled()
    lchown.mockRestore()
    await fs.chmod(target, 0o600)
    await fs.rm(outside, { recursive: true, force: true })
  })

  it('logs and carries on when the chown is refused', async () => {
    await unreadable('a.jpg')
    const lchown = vi
      .spyOn(fs, 'lchown')
      .mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const status = await ensurePhotoDir()

    expect(status.writable).toBe(true)
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/1 file.*could not/))
    lchown.mockRestore()
    error.mockRestore()
  })
})

describe('readPhoto', () => {
  it('serves a restored file the serve route hits before any healthcheck ran', async () => {
    await fs.writeFile(path.join(dir, 'p.jpg'), 'jpeg-bytes')
    await fs.chmod(path.join(dir, 'p.jpg'), 0o000)
    const lchown = vi.spyOn(fs, 'lchown').mockImplementation(async (p) => {
      await fs.chmod(p, 0o600)
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const photo = await readPhoto('p.jpg')

    expect(photo.data.toString()).toBe('jpeg-bytes')
    expect(photo.contentType).toBe('image/jpeg')
    // The permission failure is named in the log, not hidden behind a 404.
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/EACCES/))
    lchown.mockRestore()
    error.mockRestore()
    warn.mockRestore()
  })

  it('still answers a missing file with a quiet 404', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const err = await readPhoto('gone.jpg').catch((e: unknown) => e)

    expect((err as ApiError).status).toBe(404)
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()
  })

  it('keeps a permission failure a 404 to the client when repair cannot help', async () => {
    await fs.writeFile(path.join(dir, 'p.jpg'), 'x')
    await fs.chmod(path.join(dir, 'p.jpg'), 0o000)
    const lchown = vi.spyOn(fs, 'lchown').mockRejectedValue(
      Object.assign(new Error('EPERM'), { code: 'EPERM' }),
    )
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const err = await readPhoto('p.jpg').catch((e: unknown) => e)

    expect((err as ApiError).status).toBe(404)
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/EACCES/))
    lchown.mockRestore()
    error.mockRestore()
    await fs.chmod(path.join(dir, 'p.jpg'), 0o600)
  })
})
