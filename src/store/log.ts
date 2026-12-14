// rocky's log, beside the stores.
import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

/**
 * Appends a line to rocky's log, readable only by its owner. With no HOME, or
 * a log that cannot be written, the line is let go: never a file in the cwd.
 */
export function log(home: string | undefined, line: string): void {
  if (!home) return
  try {
    const folder = join(home, ".local/share/rocky")
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    appendFileSync(join(folder, "rocky.log"), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch {
    // Nowhere left to report it, and the caller, such as a hook, must still go on.
  }
}
