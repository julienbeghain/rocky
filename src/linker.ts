// The linking rule: which Sessions are behind a commit. Pure logic: it reads
// neither the repo nor the store.
import { basename, join, resolve } from "node:path"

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
export function goTo(folder: string | null, word: string, home: string): string | null {
  const path = /^["']/.test(word) ? word.slice(1, -1) : word.replace(/^~(?=\/|$)/, home).replaceAll(/\\(.)/g, "$1")
  if (path === "-" || (!word.startsWith("'") && /[$`]/.test(word))) return null
  return folder === null && !path.startsWith("/") ? null : resolve(folder ?? "/", path)
}

/**
 * True when a run made the commit that a move shows: git printed its SHA, or a
 * quiet run was at work in the commit's worktree (`isThere`), or `anywhere`, at that moment.
 */
export function ranCommit(run: CommitRun, { sha, at }: Pick<Move, "sha" | "at">, isThere: (folder: string) => boolean): boolean {
  if (run.shas.some((short) => sha.startsWith(short))) return true
  if (!run.quiet || at < second(run.from) || at > second(run.to)) return false
  return run.anywhere || run.folders.some(isThere)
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

/** The edits that wrote one of the lines `added` to a file, by its path in the repo: a line with no word says nothing. */
export function editsHeld(worktree: string, added: Added[], edits: TurnEdit[]): TurnEdit[] {
  const lines = wordedLines(added)
  return edits.filter((edit) => {
    const own = edit.file.startsWith(`${worktree}/`) && lines.get(edit.file.slice(worktree.length + 1))
    return own && edit.added.some((line) => own.has(line))
  })
}

/**
 * The top folder of the worktree that a commit was made in, when no reflog says it
 * any more, or null. It is where a run that made the commit was (`ranIn`), else
 * where the edits made before the commit wrote lines it `added`. Of several, it is the
 * one where they wrote the most. `isGone` is true for a folder that may have been it.
 */
export function worktreeGone({ at, files }: Pick<Commit, "at" | "files">, added: Added[], edits: TurnEdit[], ranIn: string[], isGone: (folder: string) => boolean): string | null {
  const held = linesHeldIn(files, added, edits.filter((edit) => second(edit.at) <= at))
  const count = (folder: string) => held.get(folder) ?? 0
  const most = (folders: Iterable<string>) => [...folders].filter(isGone).sort((a, b) => count(b) - count(a))
  // A run can be in a folder of the worktree.
  const topOf = (folder: string) => most(held.keys()).find((top) => isIn(top, folder)) ?? folder
  const [first, other] = most(new Set(ranIn.map(topOf)))
  // Two runs that were going on at that moment, with nothing to tell which one made it.
  if (first && other && count(first) === count(other)) return null
  return first ?? most(held.keys()).find((folder) => count(folder) > 0) ?? null
}

/** The folders that the edited files would be in if they were the commit's `files`, each with the number of lines `added` that the edits wrote there. */
function linesHeldIn(files: string[], added: Added[], edits: TurnEdit[]): Map<string, number> {
  const lines = wordedLines(added)
  const held = new Map<string, Set<string>>()
  for (const edit of edits) {
    for (const file of files.filter((name) => edit.file.endsWith(`/${name}`))) {
      const folder = edit.file.slice(0, -file.length - 1)
      const own = edit.added.filter((line) => lines.get(file)?.has(line)).map((line) => `${file}\n${line}`)
      held.set(folder, new Set([...(held.get(folder) ?? []), ...own]))
    }
  }
  return new Map([...held].map(([folder, own]) => [folder, own.size]))
}

/** True for a folder, and for every path in it. */
export function isIn(folder: string, path: string): boolean {
  return path === folder || path.startsWith(`${folder}/`)
}

/** The lines added to each file that hold a word. */
function wordedLines(added: Added[]): Map<string, Set<string>> {
  const byFile = Map.groupBy(added, ({ file }) => file)
  return new Map([...byFile].map(([file, runs]) => [file, new Set(runs.flatMap(({ lines }) => lines.filter((line) => /\w/.test(line))))]))
}

function pathsOf({ worktree, files }: Commit): Set<string> {
  return new Set(files.map((file) => join(worktree, file)))
}

/** A tool call of a Session that wrote lines, in a Turn of its main Transcript (`run` null) or of a Subagent run. */
export type Writer = { session: string; run: string | null; turn: number; call: string }

/** An edit that a tool call made, with the lines it added. */
export type TurnEdit = Edit & Writer & { added: string[] }

/** The edits made in a Session's Turns, with each file's path as the Transcript gives it. A call that is not over has none yet. */
export function turnEditsIn(session: string, turns: Turn[]): TurnEdit[] {
  return turns.flatMap(({ run, turn, calls }) =>
    calls.flatMap(({ id, at, ended, bash, edits }) => {
      const times = bash ? { at, until: ended } : { at: ended, until: null }
      return ended && times.at ? edits.map((edit) => ({ session, run, turn, call: id, ...times, at: times.at!, ...edit })) : []
    })
  )
}

/**
 * A shell command of several lines, begun at `at` in the folder `cwd`, for which Claude Code kept no
 * record of a change: nothing but its own `text` says what it may have written.
 */
export type Script = Writer & { at: string; text: string; cwd: string }

/** The Scripts in a Session's Turns. */
export function scriptsIn(session: string, turns: Turn[]): Script[] {
  return turns.flatMap(({ run, turn, calls }) =>
    calls.flatMap(({ id, at, bash, edits }) => (bash?.command.includes("\n") && at && edits.length === 0 ? { session, run, turn, call: id, at, text: bash.command, cwd: bash.cwd } : []))
  )
}

const CD = new RegExp(String.raw`(?:^|[\s;&|(])cd\s+(${WORD})`, "g")

/** The folders that a shell command begun in `cwd` goes to with `cd`, in order, as far as its text says. */
export function foldersVisited(command: string, cwd: string, home: string): string[] {
  let folder: string | null = cwd
  return [...command.matchAll(CD)].flatMap((match) => (folder = goTo(folder, match[1]!, home)) ?? [])
}

/**
 * The places a Script may have worked in: the folders it went to, else the one it
 * began in, and each path its text gives in full. `home` is what `~` stands for.
 */
export function placesNamed({ text, cwd }: Script, home: string): string[] {
  const known = text.replaceAll(/\$(?:HOME\b|\{HOME\})/g, home)
  const visited = foldersVisited(known, cwd, home)
  const paths = known.match(/(?<![\w.~:/-])~?\/[^\s"'`$;&|()<>,:*?=\\]+/g) ?? []
  return [...new Set([...(visited.length > 0 ? visited : [cwd]), ...paths.map((path) => path.replace(/^~/, home))])]
}

/**
 * The edits that Scripts made of files in a worktree, as far as their text says:
 * a Script that worked there (`isThere`), that names a file and holds one of the
 * lines `added` to it, as it is.
 */
export function scriptEdits(worktree: string, added: Added[], scripts: Script[], isThere: (script: Script) => boolean): Edit[] {
  return scripts.flatMap((script) => {
    const lines = new Set(script.text.split("\n").filter((line) => /\w/.test(line)))
    const held = added.filter((run) => run.lines.some((line) => lines.has(line)) && namesFile(script.text, run.file))
    if (held.length === 0 || !isThere(script)) return []
    const { session, at } = script
    return [...new Set(held.map(({ file }) => file))].map((file) => ({ session, file: join(worktree, file), at, until: at }))
  })
}

/** What Sessions did that can have written a line. Each edit gives its file by its real path, when linked. */
export type Work = { edits: TurnEdit[]; scripts: Script[] }

/** Lines a commit added to a file, by its path in the repo, from line `start` of its new content. */
export type Added = { file: string; start: number; lines: string[] }

/** Lines `start` to `end` that a commit added to a file, by its path in the repo, and the Turn whose tool call wrote them. */
export type Hunk = Writer & { file: string; start: number; end: number }

/**
 * Links each line a commit added to the Turn that wrote it, by the time of the
 * commit, as `writersOf` finds it. A line nothing wrote is left out: it falls
 * back to the commit's Sessions.
 */
export function hunksOf(commit: Commit, added: Added[], { edits, scripts }: Work): Hunk[] {
  const before = ({ at }: { at: string }) => second(at) <= commit.at
  const made = { edits: edits.filter(before), scripts: scripts.filter(before) }
  return [...Map.groupBy(added, ({ file }) => file)].flatMap(([file, runs]) => {
    const writers = writersOf(join(commit.worktree, file), made)
    return runs.flatMap(({ start, lines }) => {
      const hunks: Hunk[] = []
      for (const [i, writer] of writers(lines).entries()) {
        if (!writer) continue
        const { session, run, turn, call } = writer
        const last = hunks.at(-1)
        if (last?.end === start + i - 1 && last.call === call && last.session === session) last.end++
        else hunks.push({ file, start: start + i, end: start + i, session, run, turn, call })
      }
      return hunks
    })
  })
}

/**
 * Finds what wrote each of some lines of a file, one after the other, as it is:
 * the last edit of the file whose added lines hold it, else a Script that names
 * the file and holds it. A line with neither, such as one changed by hand since, has none.
 */
export function writersOf(file: string, { edits, scripts }: Work): (lines: string[]) => (Writer | undefined)[] {
  const byEdit = editorsOf(edits.filter((edit) => edit.file === file))
  const byScript = scriptersOf(scripts.filter(({ text }) => namesFile(text, file)))
  return (lines) => {
    const editors = byEdit(lines)
    return byScript(lines, editors)
  }
}

/**
 * The last of a file's edits that added each line. A line with no word, such as a
 * closing brace, is in many edits: it goes with the line before it when the same edit added both.
 */
function editorsOf(edits: TurnEdit[]): (lines: string[]) => (Writer | undefined)[] {
  const own = ownEdits(edits).toSorted((a, b) => a.at.localeCompare(b.at))
  const last = new Map(own.flatMap((edit) => edit.added.map((line) => [line, edit] as const)))
  const added = new Map(own.map((edit) => [edit, new Set(edit.added)]))
  return (lines) => {
    let before: TurnEdit | undefined
    return lines.map((text) => (before = !/\w/.test(text) && before && added.get(before)!.has(text) ? before : last.get(text)))
  }
}

/**
 * Fills the lines that no edit wrote with the Script that holds them. A later
 * Script can repeat a line only to find its place in the file, so the one that
 * holds the most lines in a row wrote them, and the first of those that hold as many.
 */
function scriptersOf(scripts: Script[]): (lines: string[], writers: (Writer | undefined)[]) => (Writer | undefined)[] {
  const own = scripts.toSorted((a, b) => a.at.localeCompare(b.at)).map((script) => ({ script, held: new Set(script.text.split("\n")) }))
  return (lines, writers) => {
    const filled = [...writers]
    const heldFrom = (held: Set<string>, start: number) => {
      let end = start
      while (end < lines.length && !filled[end] && held.has(lines[end]!)) end++
      return end - start
    }
    for (let i = 0; i < lines.length; i++) {
      if (filled[i] || !/\w/.test(lines[i]!)) continue
      const runs = own.map(({ script, held }) => ({ script, length: heldFrom(held, i) }))
      const longest = runs.reduce((best, run) => (run.length > best.length ? run : best), { script: undefined as Script | undefined, length: 0 })
      filled.fill(longest.script, i, i + longest.length)
      i += Math.max(longest.length - 1, 0)
    }
    return filled
  }
}

/** True when a command's text names a file, by its own name: the folder it is in is often given once, in a `cd`. */
export function namesFile(text: string, file: string): boolean {
  const name = basename(file)
  // Asked first, as most commands do not name it.
  return text.includes(name) && new RegExp(`(?<![\\w.-])${name.replaceAll(/\W/g, "\\$&")}(?![\\w-])`).test(text)
}

/** A time without its milliseconds, to compare it with the reflog's, which have none. */
export function second(at: string): string {
  return `${at.slice(0, 19)}.000Z`
}
