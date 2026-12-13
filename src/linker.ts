// The linking rule: which Sessions are behind a commit. Pure logic: it reads
// neither the repo nor the store.
import { join, resolve } from "node:path"

import type { ToolCall, Turn } from "./claude-code.ts"
import { GIT_OPTIONS, WORD } from "./git-commands.ts"
import type { Commit, Move } from "./watcher.ts"

/**
 * A Bash call that ran `git commit`, and when: the folders it ran it in, the SHAs
 * git printed, and whether it printed fewer than it should (`quiet`). When only the
 * shell knows one of the folders, the run is `anywhere`, and the call's own folder stands for it.
 */
export type CommitRun = { from: string; to: string; folders: string[]; anywhere: boolean; shas: string[]; quiet: boolean }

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

/**
 * A Session's edit of a file, by its real path, and when it was made. One made by a
 * shell command was made between `at`, when the command began, and `until`, when it
 * was over: a commit that the same command made after it holds it.
 */
export type Edit = { session: string; file: string; at: string; until: string | null }

/**
 * Edits without those of a shell command that are not its own: Claude Code gives a
 * command every change to a file while it ran, also one that an Edit or Write call
 * made then, in any Session or Subagent run.
 */
function ownEdits<Kind extends Edit>(edits: Kind[]): Kind[] {
  const direct = Map.groupBy(edits.filter(({ until }) => until === null), ({ file }) => file)
  return edits.filter(({ file, at, until }) => until === null || !direct.get(file)?.some((other) => at <= other.at && other.at <= until))
}

/**
 * The Sessions with uncommitted edits, just before a commit, to the files it
 * changed in its worktree. An edit is uncommitted until a commit after it changes
 * its file; `linkedTo` gives the commits linked to a Session, which hold those.
 */
export function withUncommittedEdits(commit: Commit, edits: Edit[], linkedTo: (session: string) => Commit[]): string[] {
  const files = pathsOf(commit)
  const bySession = Map.groupBy(ownEdits(edits.filter(({ file }) => files.has(file))).filter(({ at }) => second(at) <= commit.at), ({ session }) => session)
  return [...bySession].flatMap(([session, own]) => {
    const earlier = linkedTo(session).filter(({ sha, at }) => sha !== commit.sha && at <= commit.at)
    const committed = earlier.map((other) => ({ at: other.at, files: pathsOf(other) }))
    return own.some((edit) => !committed.some(({ at, files }) => files.has(edit.file) && second(edit.at) <= at)) ? session : []
  })
}

function pathsOf({ worktree, files }: Commit): Set<string> {
  return new Set(files.map((file) => join(worktree, file)))
}

/** An edit that a tool call of a Session made, in a Turn of its main Transcript (`run` null) or of a Subagent run, with the lines it added. */
export type TurnEdit = Edit & { run: string | null; turn: number; call: string; added: string[] }

/** The edits made in a Session's Turns, with each file's path as the Transcript gives it. A call that is not over has none yet. */
export function turnEditsIn(session: string, turns: Turn[]): TurnEdit[] {
  return turns.flatMap(({ run, turn, calls }) =>
    calls.flatMap(({ id, at, ended, bash, edits }) => {
      const times = bash ? { at, until: ended } : { at: ended, until: null }
      return ended && times.at ? edits.map((edit) => ({ session, run, turn, call: id, ...times, at: times.at!, ...edit })) : []
    })
  )
}

/** Lines a commit added to a file, by its path in the repo, from line `start` of its new content. */
export type Added = { file: string; start: number; lines: string[] }

/** Lines `start` to `end` that a commit added to a file, by its path in the repo, and the Turn whose edit (`call`) wrote them. */
export type Hunk = { file: string; start: number; end: number; session: string; run: string | null; turn: number; call: string }

/**
 * Links each line a commit added to the Turn whose edit wrote it, by the time of
 * the commit, as `writersOf` finds it. A line no edit wrote is left out: it falls
 * back to the commit's Sessions. `edits` gives each file by its real path.
 */
export function hunksOf(commit: Commit, added: Added[], edits: TurnEdit[]): Hunk[] {
  const made = edits.filter(({ at }) => second(at) <= commit.at)
  return added.flatMap(({ file, start, lines }) => {
    const hunks: Hunk[] = []
    for (const [i, edit] of writersOf(join(commit.worktree, file), lines, made).entries()) {
      if (!edit) continue
      const { session, run, turn, call } = edit
      const last = hunks.at(-1)
      if (last?.end === start + i - 1 && last.call === call && last.session === session) last.end++
      else hunks.push({ file, start: start + i, end: start + i, session, run, turn, call })
    }
    return hunks
  })
}

/**
 * The edit that wrote each of these lines of a file, one after the other, as it
 * is: the last edit of the file whose added lines hold it. A line with no word,
 * such as a closing brace, is in many edits: it goes with the line before it when
 * the same edit added both. A line no edit wrote, such as one changed by hand
 * since, has none.
 */
export function writersOf(file: string, lines: string[], edits: TurnEdit[]): (TurnEdit | undefined)[] {
  const own = ownEdits(edits.filter((edit) => edit.file === file)).toSorted((a, b) => a.at.localeCompare(b.at))
  const last = new Map(own.flatMap((edit) => edit.added.map((line) => [line, edit] as const)))
  const added = new Map(own.map((edit) => [edit, new Set(edit.added)]))
  let before: TurnEdit | undefined
  return lines.map((text) => (before = !/\w/.test(text) && before && added.get(before)!.has(text) ? before : last.get(text)))
}

/** A time without its milliseconds, to compare it with the reflog's, which have none. */
export function second(at: string): string {
  return `${at.slice(0, 19)}.000Z`
}
