// Every read and write of a Repo's store, under ~/.local/share/rocky/blip-a/.
// A Repo's store is named by its root commit SHA. Before its first commit, it
// is named by its folder (`folder-<hash>`), and moves to the SHA once one exists.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { Repo } from "./repo.ts"

/** The owner's answer to the watch question. */
export type Answer = "watch" | "ignore"

type RepoFile = { name: string; remote?: string; folder?: string; answer?: Answer } & Record<string, unknown>

/** The owner's answer for a Repo, or null when there is none yet. */
export function answerFor(home: string, repo: Repo): Answer | null {
  return readRepoFile(storeOf(home, repo))?.answer ?? null
}

/** Stores the owner's answer for a Repo, with its display name. */
export function setAnswer(home: string, repo: Repo, answer: Answer): void {
  const store = storeOf(home, repo)
  const file: RepoFile = {
    ...readRepoFile(store),
    name: repo.name,
    ...(repo.remote ? { remote: repo.remote } : {}),
    ...(repo.root ? {} : { folder: repo.folder }),
    answer,
  }
  mkdirSync(store, { recursive: true, mode: 0o700 })
  // Write beside the file and rename, so a hook never reads half a file.
  const temp = join(store, `repo.json.rocky-${process.pid}`)
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, join(store, "repo.json"))
}

/**
 * A Repo's store folder. A store kept by folder before the first commit moves
 * to the root SHA here, unless a store under that SHA already exists.
 */
function storeOf(home: string, repo: Repo): string {
  const stores = join(home, ".local/share/rocky/blip-a")
  const byFolder = join(stores, `folder-${createHash("sha256").update(repo.folder).digest("hex").slice(0, 16)}`)
  if (!repo.root) return byFolder
  const byRoot = join(stores, repo.root)
  if (existsSync(byFolder) && !existsSync(byRoot)) renameSync(byFolder, byRoot)
  return byRoot
}

function readRepoFile(store: string): RepoFile | null {
  const file = join(store, "repo.json")
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null
}
