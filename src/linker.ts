// The linking rule: which Sessions are behind a commit. Pure logic: it reads
// neither the repo nor the store.
import { join, resolve } from "node:path"

import type { ToolCall } from "./claude-code.ts"
import type { Commit, Move } from "./watcher.ts"

/**
 * A Bash call that ran `git commit`, and when: the folders it ran it in, the SHAs
 * git printed, and whether it printed fewer than it should (`quiet`). When only the
 * shell knows one of the folders, the run is `anywhere`, and the call's own folder stands for it.
 */
export type CommitRun = { from: string; to: string; folders: string[]; anywhere: boolean; shas: string[]; quiet: boolean }

// A shell word: quoted, or up to the next space or operator.
const WORD = String.raw`"[^"]*"|'[^']*'|(?:\\.|[^\s;&|()\\])+`
const GIT_OPTIONS = String.raw`(?:\s+-C\s+(?<folder>${WORD})|\s+-c\s+(?:${WORD})|\s+--?[\w-]+(?:=(?:${WORD}))?)*`
const CD_OR_COMMIT = new RegExp(String.raw`(?:^|[\s;&|(])(?:cd\s+(?<cd>${WORD})|git${GIT_OPTIONS}\s+commit(?![\w-]))`, "g")

/** The commit run a tool call made, or null when it ran no `git commit`. `home` is what `~` stands for. A background call still at work ran until `now`. */
export function commitRun({ at, ended, bash }: ToolCall, home: string, now: string): CommitRun | null {
  const to = ended ?? (bash?.background ? now : null)
  if (!bash || !at || !to) return null
  const { cwd } = bash
  const folders = commitFolders(bash.command, cwd, home)
  if (folders.length === 0) return null
  // Such as `[main 1a2b3c4] Say goodbye`, or `[main (root-commit) 1a2b3c4] Say hello`.
  const shas = [...bash.output.matchAll(/^\[[^\]\n]* ([0-9a-f]{4,64})\] /gm)].map((match) => match[1]!)
  return { from: at, to, folders: folders.map((known) => known ?? cwd), anywhere: folders.includes(null), shas, quiet: shas.length < folders.length }
}

/** The folder of each `git commit` in a command that starts in `cwd`, or null when only the shell knows it. */
function commitFolders(command: string, cwd: string, home: string): (string | null)[] {
  let folder: string | null = cwd
  const folders: (string | null)[] = []
  for (const { groups } of command.matchAll(CD_OR_COMMIT)) {
    if (groups?.cd) folder = goTo(folder, groups.cd, home)
    else folders.push(groups?.folder ? goTo(folder, groups.folder, home) : folder)
  }
  return folders
}

/** The folder a shell word leads to from `folder`, or null when only the shell knows, as with a variable. */
function goTo(folder: string | null, word: string, home: string): string | null {
  const path = /^["']/.test(word) ? word.slice(1, -1) : word.replace(/^~(?=\/|$)/, home).replaceAll(/\\(.)/g, "$1")
  if (path === "-" || (!word.startsWith("'") && /[$`]/.test(word))) return null
  return folder === null && !path.startsWith("/") ? null : resolve(folder ?? "/", path)
}

/**
 * True when a run made the commit that a move of `worktree`'s HEAD shows: git
 * printed its SHA, or a quiet run was at work in that worktree, or `anywhere`, at
 * that moment. `topOf` gives the worktree that holds a folder.
 */
export function ranCommit(run: CommitRun, { sha, at }: Pick<Move, "sha" | "at">, worktree: string, topOf: Map<string, string>): boolean {
  if (run.shas.some((short) => sha.startsWith(short))) return true
  if (!run.quiet || at < second(run.from) || at > second(run.to)) return false
  return run.anywhere || run.folders.some((folder) => topOf.get(folder) === worktree)
}

/** A Session's edit of a file, by its real path, and when it was made. */
export type Edit = { session: string; file: string; at: string }

/**
 * The Sessions with uncommitted edits, just before a commit, to the files it
 * changed in its worktree. An edit is uncommitted until a commit after it changes
 * its file; `linkedTo` gives the commits linked to a Session, which hold those.
 */
export function withUncommittedEdits(commit: Commit, edits: Edit[], linkedTo: (session: string) => Commit[]): string[] {
  const files = pathsOf(commit)
  const bySession = Map.groupBy(edits.filter(({ file, at }) => files.has(file) && second(at) <= commit.at), ({ session }) => session)
  return [...bySession].flatMap(([session, own]) => {
    const earlier = linkedTo(session).filter(({ sha, at }) => sha !== commit.sha && at <= commit.at)
    const committed = earlier.map((other) => ({ at: other.at, files: pathsOf(other) }))
    return own.some((edit) => !committed.some(({ at, files }) => files.has(edit.file) && second(edit.at) <= at)) ? session : []
  })
}

function pathsOf({ worktree, files }: Commit): Set<string> {
  return new Set(files.map((file) => join(worktree, file)))
}

/** A time without its milliseconds, to compare it with the reflog's, which have none. */
export function second(at: string): string {
  return `${at.slice(0, 19)}.000Z`
}
