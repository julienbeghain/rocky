// Which files a Session was reminded of, so that none comes twice: an empty file for
// each, in `reminded/<session>/`, until the Session ends.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { Repo } from "../repo.ts"
import { storeOf, storesOf } from "./files.ts"

/** A Session, or one of its Subagent runs, which reads none of the Session's reminders. */
export type Reader = { session: string; run: string | null }

/** Notes that a reader knows of a file's records, and says whether that is new. Of two hooks at the same moment, only one is told so. */
export function noteReminded(home: string, repo: Repo, { session, run }: Reader, file: string): boolean {
  const folder = join(storeOf(home, repo), "reminded", session)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  try {
    writeFileSync(join(folder, createHash("sha256").update(`${run ?? ""}\0${file}`).digest("hex").slice(0, 16)), "", { flag: "wx", mode: 0o600 })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
}

/** Forgets what a Session was reminded of, in every store. */
export function dropReminded(home: string, session: string): void {
  const stores = storesOf(home)
  if (!existsSync(stores)) return
  for (const store of readdirSync(stores)) rmSync(join(stores, store, "reminded", session), { recursive: true, force: true })
}
