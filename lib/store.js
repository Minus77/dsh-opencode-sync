/**
 * Filesystem side of the sync: the last successful listing (served when a
 * refresh fails, so an offline boot still shows the real upstream catalog
 * instead of the stale build-time snapshot) and a status file for diagnosis.
 *
 * Dependency-free so it can be exercised outside the harness.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Directory holding the listing cache and the status file. */
export function storeDir() {
  return path.join(os.homedir(), '.cache', 'dsh-opencode-sync')
}

/** The cached gateway listing, or undefined when none was ever stored. */
export function readCache(dir = storeDir()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'))
    const data = Array.isArray(parsed) ? parsed : parsed?.data
    return Array.isArray(data) ? data : undefined
  } catch {
    return undefined
  }
}

/** Persist one successful gateway listing. */
export function writeCache(listing, dir = storeDir()) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'models.json'),
      JSON.stringify({ savedAt: new Date().toISOString(), data: listing }),
    )
  } catch {
    // A cache write failure is never worth failing the sync over.
  }
}

/** Record the outcome of one sync attempt for later diagnosis. */
export function writeStatus(status, dir = storeDir()) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status, null, 1))
  } catch {
    // Same: observability must not break the feature.
  }
}
