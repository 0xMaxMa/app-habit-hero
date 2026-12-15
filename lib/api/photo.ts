/**
 * lib/api/photo.ts — chore-completion photo storage on the local volume.
 *
 * Decision #1: photos live on a mounted volume (env.PHOTO_DIR, default
 * ./data/photos), NOT object storage. `savePhoto` writes an uploaded File and
 * returns a stable app-relative URL; `readPhoto` reads it back for the serve
 * route (GET /api/photos/[name]).
 *
 * Uploads are normalized on the way in (see ./image): whatever a client hands
 * over is fitted to a longest-edge cap and re-encoded before it is written, so
 * the size of what is stored does not depend on which client sent it.
 */

import { randomUUID } from 'node:crypto'
import { constants as fsConstants, promises as fs } from 'node:fs'
import path from 'node:path'
import { badRequest, notFound, storageUnavailable } from './errors'
import { AVATAR_PRESET, normalizeImage, PHOTO_PRESET, type ImagePreset } from './image'

/** Absolute directory photos are stored in. */
function photoDir(): string {
  // Tests MUST point PHOTO_DIR somewhere disposable. The default resolves to
  // ./data/photos, which on a deployed host is the very directory the container
  // bind-mounts — a test run there writes 1px fixtures straight into the
  // family's real photos. Fail loudly instead of quietly polluting it.
  if (process.env.NODE_ENV === 'test' && !process.env.PHOTO_DIR) {
    throw new Error(
      'PHOTO_DIR must be set when running tests — refusing to fall back to ./data/photos',
    )
  }
  return path.resolve(process.env.PHOTO_DIR || './data/photos')
}

/** Derive a safe lowercase extension from the original filename (default .jpg). */
function safeExt(originalName: string): string {
  const ext = path.extname(originalName).toLowerCase()
  // Allow only a small alnum extension; fall back to .jpg otherwise.
  return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : '.jpg'
}

/**
 * Persist an uploaded photo to the local volume. Returns an app-relative URL
 * (`/api/photos/<filename>`) suitable for storing on ChoreCompletion.photoUrl.
 */
export async function savePhoto(file: File): Promise<string> {
  const filename = await writeUpload(file, PHOTO_PRESET)
  return `/api/photos/${filename}`
}

/**
 * Persist an uploaded avatar image to the same local volume. Returns an
 * app-relative URL (`/api/avatars/<filename>`) for User.avatarUrl. Served by a
 * distinct route so authorization keys off the owning user, not a completion.
 */
export async function saveAvatar(file: File): Promise<string> {
  const filename = await writeUpload(file, AVATAR_PRESET)
  return `/api/avatars/${filename}`
}

/** Hard ceiling on what will even be decoded. Normalization (./image) is what
 * bounds the stored size; this only stops a pathological upload from being
 * read into memory in the first place. */
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024 // 12 MB

/** Shared: validate, normalize, and write a File to the upload dir, returning
 * its filename. */
async function writeUpload(file: File, preset: ImagePreset): Promise<string> {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw badRequest('A file is required')
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw badRequest('ไฟล์ใหญ่เกินไป (สูงสุด 12 MB)')
  }

  const dir = photoDir()
  const uploaded = Buffer.from(await file.arrayBuffer())
  const image = await normalizeImage(uploaded, preset)
  const buffer = image.data
  // Normalization could not get it under the preset's ceiling — which only
  // happens for bytes it could not decode at all. Storing it anyway would put
  // an unbounded payload somewhere it hurts (see AVATAR_PRESET), so this is the
  // caller's problem to fix, with a message that says how.
  if (preset.hardMaxBytes !== undefined && buffer.byteLength > preset.hardMaxBytes) {
    throw badRequest('รูปนี้ใหญ่เกินไปและย่อไม่ได้ — ลองใช้รูปถ่ายปกติ (JPEG/PNG)')
  }
  // The detected format beats the uploaded filename even when nothing was
  // re-encoded — the extension is what the serve route derives the content type
  // from, and a client is free to name a JPEG anything it likes. Only bytes we
  // could not identify at all fall back to the name.
  const filename = `${randomUUID()}${image.ext ?? safeExt(file.name || '')}`

  if (image.reencoded) {
    console.info(
      `[photo] normalized upload: ${uploaded.byteLength} → ${buffer.byteLength} bytes (max ${preset.maxDim}px) as ${filename}`,
    )
  }

  try {
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, filename), buffer)
    return filename
  } catch (err) {
    // A failure here is the volume, not the upload. Left unwrapped it becomes a
    // bare 500 "Internal server error" and the real cause never reaches anyone
    // — which is exactly how an unwritable mount stayed hidden until a parent
    // noticed photos silently failing to attach.
    if (!isVolumeFailure(err)) throw err

    // One self-repair attempt, then one retry: a restore that hands the
    // directory back under the wrong owner should cost this upload a few
    // milliseconds, not a support call.
    const status = await ensurePhotoDir()
    if (status.writable) {
      try {
        await fs.writeFile(path.join(dir, filename), buffer)
        return filename
      } catch (retryErr) {
        if (!isVolumeFailure(retryErr)) throw retryErr
      }
    }

    console.error(
      `[photo] cannot write to PHOTO_DIR ${dir}: ${(err as NodeJS.ErrnoException).code}`,
    )
    throw storageUnavailable()
  }
}

/** errno values that mean "the volume is wrong", not "this request is wrong". */
const VOLUME_ERRNOS = new Set([
  'EACCES', // directory not writable by the container user
  'EPERM',
  'EROFS', // mounted read-only
  'ENOSPC', // volume full
  'EDQUOT',
  'ENOENT', // mount point vanished (mkdir -p could not create it either)
])

function isVolumeFailure(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && VOLUME_ERRNOS.has(code)
}

export type PhotoDirStatus =
  | { writable: true; dir: string; repaired: boolean }
  | { writable: false; dir: string; reason: string }

/**
 * Make sure uploads can be stored, repairing the directory if they cannot, and
 * report the outcome. Called by /api/health and by the upload path on failure.
 *
 * Why a repair and not just a check: claude-gateway's app restore replays the
 * backup's ownership verbatim (`tar xzf` as root in a helper container, the
 * archive's `./` entry included). A backup captured while the directory was
 * owned by the host user therefore hands it back that way on every restore,
 * and this container's `cap_drop: ALL` leaves root subject to the mode bits —
 * so uploads break again, silently, however carefully it was fixed by hand.
 * Taking ownership makes the app survive that round trip on its own; it needs
 * `cap_add: [CHOWN]` in app.yaml and degrades to reporting unwritable without.
 *
 * The files get the same treatment, once per process (see repairPhotoFiles):
 * uploads are written 0644 and read fine whoever owns them, but a restore made
 * from a host-side archive hands them back 0600 under the host user, and then
 * every photo and avatar 404s. Only ownership changes — the mode is left alone.
 *
 * The check is access(W_OK) rather than a probe write — the healthcheck runs
 * every 30s and should not churn the family's photo directory. access() is
 * often called unreliable for root, since the kernel short-circuits it when
 * CAP_DAC_OVERRIDE is held, but this container drops that capability, so it is
 * subject to the same permission bits as the real write; verified to return
 * EACCES on a directory the container cannot write.
 */
export async function ensurePhotoDir(): Promise<PhotoDirStatus> {
  const dir = photoDir()
  let status: PhotoDirStatus
  try {
    await fs.mkdir(dir, { recursive: true })
    await fs.access(dir, fsConstants.W_OK)
    status = { writable: true, dir, repaired: false }
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    status = await repairPhotoDir(dir, reason)
  }
  await repairPhotoFilesOnce(dir)
  return status
}

/** One file sweep per directory per process: the first healthcheck after
 * start (or the first photo read, if a request beats it) pays for it, and the
 * 30s healthcheck after that never rescans the family's photos. */
const fileSweeps = new Map<string, Promise<void>>()

function repairPhotoFilesOnce(dir: string): Promise<void> {
  let sweep = fileSweeps.get(dir)
  if (!sweep) {
    sweep = repairPhotoFiles(dir).catch(() => {})
    fileSweeps.set(dir, sweep)
  }
  return sweep
}

/**
 * Take ownership of the stored files this process cannot read. Never throws:
 * a refused chown is logged and the app carries on serving what it can.
 *
 * Only regular files directly inside PHOTO_DIR are considered — uploads are
 * never nested. readdir's Dirent comes from lstat, so a symlink is never a
 * "file" here, and lchown would not follow one even if it raced in.
 */
async function repairPhotoFiles(dir: string): Promise<void> {
  const uid = process.getuid?.() ?? 0
  const gid = process.getgid?.() ?? 0
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (err) {
    console.error(
      `[photo] cannot list PHOTO_DIR ${dir} to check file ownership: ${(err as NodeJS.ErrnoException).code}`,
    )
    return
  }

  let repaired = 0
  let failed = 0
  let lastError = ''
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const file = path.join(dir, entry.name)
    try {
      await fs.access(file, fsConstants.R_OK)
      continue
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EACCES' && code !== 'EPERM') continue
    }
    try {
      await fs.lchown(file, uid, gid)
      await fs.access(file, fsConstants.R_OK)
      repaired++
    } catch (err) {
      failed++
      lastError = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    }
  }

  if (repaired > 0) {
    console.warn(
      `[photo] took ownership of ${repaired} file(s) in PHOTO_DIR ${dir} that were unreadable (uid=${uid} gid=${gid})`,
    )
  }
  if (failed > 0) {
    console.error(
      `[photo] ${failed} file(s) in PHOTO_DIR ${dir} are unreadable and could not be repaired (${lastError}); they will 404`,
    )
  }
}

/** Take ownership of the directory so the mode bits stop blocking writes. */
async function repairPhotoDir(dir: string, reason: string): Promise<PhotoDirStatus> {
  const uid = process.getuid?.() ?? 0
  const gid = process.getgid?.() ?? 0
  try {
    await fs.chown(dir, uid, gid)
    await fs.access(dir, fsConstants.W_OK)
  } catch {
    // Repair impossible (no CAP_CHOWN, read-only mount, disk full). Report the
    // original reason — that is the one that explains the outage.
    return { writable: false, dir, reason }
  }
  console.warn(
    `[photo] PHOTO_DIR ${dir} was not writable (${reason}); took ownership (uid=${uid} gid=${gid}) and recovered`,
  )
  return { writable: true, dir, repaired: true }
}

/**
 * Delete a stored upload by the app-relative URL `savePhoto` / `saveAvatar`
 * returned. For undoing a write whose database row never landed: the file is
 * on the volume, nothing references it, and no screen will ever show it.
 *
 * Never throws. It is called from a failure path, where the error worth
 * reporting is the one that got us here — not a second one about cleanup.
 */
export async function discardPhoto(url: string): Promise<void> {
  const filename = path.basename(url)
  if (!filename || filename === '.' || filename === '..') return
  try {
    await fs.unlink(path.join(photoDir(), filename))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // Already gone is the outcome we wanted.
    if (code === 'ENOENT') return
    console.warn(`[photo] could not discard orphaned upload ${filename}: ${code}`)
  }
}

/** Bytes returned by readPhoto for the serve route. */
export interface StoredPhoto {
  data: Buffer
  contentType: string
}

/** Extension → content type for the serve routes. Exported so the upload path's
 * own extension table can be checked against it: an extension missing here is
 * served as `application/octet-stream`, which an <img> renders as nothing. */
export const CONTENT_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  // Phone-library formats. Both clients transcode these before storing, so they
  // should never land here — but a HEIC the prebuilt libvips cannot decode is
  // stored as sent, and serving the right type still lets an Apple device
  // render it instead of downloading an octet-stream blob.
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
}

/**
 * Read a stored photo by filename for the serve route. `name` is treated as a
 * bare filename; any path separators are stripped to prevent traversal.
 */
export async function readPhoto(name: string): Promise<StoredPhoto> {
  const filename = path.basename(name)
  if (!filename || filename !== name) {
    throw badRequest('Invalid photo name')
  }

  const dir = photoDir()
  const filePath = path.join(dir, filename)
  const contentType = CONTENT_TYPES[path.extname(filename).toLowerCase()] ??
    'application/octet-stream'
  try {
    return { data: await fs.readFile(filePath), contentType }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // A missing file is an ordinary 404. A file that exists but cannot be read
    // is the volume, not the request — still a 404 to the client, but logged,
    // because otherwise "every photo is broken" looks like missing data.
    if (code !== 'EACCES' && code !== 'EPERM') throw notFound('Photo not found')
    console.error(`[photo] cannot read ${filename} in PHOTO_DIR ${dir}: ${code}`)
  }

  // A request can land before the first healthcheck has swept the directory.
  // The sweep is once-per-process, so this costs nothing after the first time.
  await repairPhotoFilesOnce(dir)
  try {
    return { data: await fs.readFile(filePath), contentType }
  } catch {
    throw notFound('Photo not found')
  }
}
