// The commit watcher: reads the reflog of each worktree's HEAD, which says every
// move HEAD made, and finds the commits made since rocky last looked. It only
// reads the repo.
import { readFileSync } from "node:fs"
import { join } from "node:path"

import type { Added } from "./linker.ts"
import { isRebaseStart, isRebaseStep, type Rewrite, rewritesOf } from "./rebase.ts"
import { branchOf, git, gitWith } from "./repo.ts"

/** One move of a worktree's HEAD: the commit it moved to, when, and why, such as `commit (amend)`, with git's `detail`. */
export type Move = { sha: string; at: string; action: string; detail: string }

/** A commit, with the worktree it was made in, the files it changed, by their path in the repo, and the commits it rewrites (`from`). */
export type Commit = { sha: string; at: string; worktree: string; files: string[]; from: string[] }

/** A `git reset` that moved HEAD from one commit to another, and when. */
type Reset = { from: string; to: string; at: string }

/**
 * A commit the watcher found, with the branch it was made on, and the resets
 * before it in its worktree. It is not `made` when a rebase only copied it: it then holds no new work.
 */
export type SeenCommit = Commit & { made: boolean; branch: string | null; resets: Reset[] }

/** Every move of a worktree's HEAD that its reflog still holds, oldest first. */
export function movesOf(worktree: string): Move[] {
  const lines = git(worktree, "log", "-g", "--no-show-signature", "--date=unix", "--format=%H%x00%gd%x00%gs", "HEAD")?.split("\n") ?? []
  return lines.reverse().map((line) => {
    const [sha = "", selector = "", message = ""] = line.split("\0")
    const [action = "", ...detail] = message.split(": ")
    return { sha, at: new Date(Number(/\{(\d+)\}/.exec(selector)?.[1]) * 1000).toISOString(), action, detail: detail.join(": ") }
  })
}

/** True when the move made a commit from work in the worktree: `git commit`, or a rebase that went on after a conflict. */
export function madeCommit({ action }: Move): boolean {
  return /^commit( \(|$)|\(continue\)$/.test(action)
}

/** The commits that the moves `isNew` accepts made in a worktree, oldest first. Those a rebase rewrites come when its steps end. */
export function commitsSeen(worktree: string, moves: Move[], isNew: (move: Move, index: number) => boolean): SeenCommit[] {
  const seen = moves.flatMap((move, i) => {
    const { sha, at, action } = move
    const from = action === "commit (amend)" ? moves.slice(i - 1, i).map((old) => old.sha) : []
    const made =
      madeCommit(move) && isNew(move, i) ? [{ sha, at, made: true, branch: branchAfter(moves, i, worktree), from, resets: resetsIn(moves.slice(0, i)) }] : []
    return [...made, ...rebasedBy(worktree, moves, i, isNew).map((rewrite) => ({ ...rewrite, made: false, branch: null, resets: [] }))]
  })
  const files = filesOf(worktree, seen.map(({ sha }) => sha))
  return seen.map((commit) => ({ ...commit, worktree, files: files.get(commit.sha) ?? [] }))
}

/** The resets among a worktree's moves that left a commit for another: `git reset` alone only unstages. */
function resetsIn(moves: Move[]): Reset[] {
  return moves.flatMap(({ sha, at, action }, i) => {
    const from = moves[i - 1]?.sha
    return action === "reset" && from && from !== sha ? [{ from, to: sha, at }] : []
  })
}

/** The commits seen in several worktrees, in one order that keeps each worktree's own, and puts a commit before those that rewrite it. */
export function inOneOrder(seen: SeenCommit[][]): SeenCommit[] {
  const ordered: SeenCommit[] = []
  const queues = seen.map((commits) => [...commits])
  const take = (queue: SeenCommit[]) => {
    const commit = queue.shift()!
    for (const old of commit.from) for (const other of queues) while (other.some(({ sha }) => sha === old)) take(other)
    ordered.push(commit)
  }
  for (const queue of queues) while (queue.length > 0) take(queue)
  return ordered
}

/**
 * The commits linked to a Session, each with the files whose edits it still holds
 * at `commit`. A `git reset` that undid one may have left its edits in the
 * worktree, and the reflog does not say. So an undone commit, like those it
 * rewrites, lets a file go when `commit` puts back some of what the reset took out of it.
 * It is not undone while `commit` or a branch holds it, as when another reset put it back.
 */
export function stillHeld(linked: Commit[], commit: SeenCommit): Commit[] {
  const { sha, worktree, files, resets } = commit
  const shared = linked.filter((other) => other.worktree === worktree && other.files.some((file) => files.includes(file)))
  if (shared.length === 0) return linked
  const later = resets.filter(({ at }) => shared.some((other) => other.at <= at))
  const undoings = later.map((reset) => {
    const { from, to } = reset
    const undone = new Set(git(worktree, "rev-list", from, `^${to}`)?.split("\n"))
    // A Set also goes through what is added on the way.
    for (const newer of undone) for (const old of linked.find((other) => other.sha === newer)?.from ?? []) undone.add(old)
    const gone = notHeld(worktree, shared.filter((other) => undone.has(other.sha)), sha)
    return { gone, putBack: gone.length > 0 ? files.filter((file) => putsBack(worktree, file, sha, reset)) : [] }
  })
  return linked.map((other) => {
    const letGo = undoings.flatMap(({ gone, putBack }) => (gone.includes(other) ? putBack : []))
    return { ...other, files: other.files.filter((file) => !letGo.includes(file)) }
  })
}

/** The commits that neither `sha` nor any branch holds. */
function notHeld(worktree: string, commits: Commit[], sha: string): Commit[] {
  if (commits.length === 0) return []
  const out = new Set(git(worktree, "rev-list", ...commits.map((commit) => commit.sha), `^${sha}`, "--not", "--branches")?.split("\n"))
  return commits.filter((commit) => out.has(commit.sha))
}

/** True when a commit puts back in a file some of what a reset took out. */
function putsBack(worktree: string, file: string, sha: string, { from, to }: Reset): boolean {
  const takenOut = contentPut(worktree, file, to, from)
  return contentPut(worktree, file, sha).some((content) => takenOut.includes(content))
}

/** What a commit put in a file, or what changed in it between two: the lines added that hold a word, and the id of the whole content. */
function contentPut(worktree: string, file: string, ...commits: string[]): string[] {
  const [header = "", ...hunks] = patchOf(worktree, file, ...commits)
  const id = /^index \w+\.\.(\w+)/m.exec(header)?.[1]
  return [...(id ? [id] : []), ...hunks.join("").split("\n").filter((line) => /^\+.*\w/.test(line))]
}

/** The lines a commit added to a file, by its path in the repo, in runs, each from its line in the new content. A merge adds none. */
export function linesAdded(worktree: string, sha: string, file: string): Added[] {
  return runsIn(file, patchOf(worktree, file, sha))
}

/** The lines that the files `isWanted` accepts have in a worktree and not in its last commit, in runs: those of a new file that git does not ignore too. */
export function linesNotCommitted(worktree: string, isWanted: (file: string) => boolean): Added[] {
  const list = (...args: string[]) => git(worktree, ...args)?.split("\0").filter((file) => file !== "" && isWanted(file)) ?? []
  const changed = list("diff-index", "--name-only", "--no-renames", "-z", "HEAD")
  const untracked = list("ls-files", "--others", "--exclude-standard", "-z")
  return [
    ...changed.flatMap((file) => runsIn(file, hunksOf(git(worktree, "--literal-pathspecs", "diff-index", ...PATCH, "HEAD", "--", file)))),
    ...untracked.flatMap((file) => ({ file, start: 1, lines: contentOf(join(worktree, file)).split("\n") })),
  ]
}

/** A file's text, or none when it cannot be read, as for a repo inside the repo. */
function contentOf(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

/** The lines that a patch of a file adds, in runs. */
function runsIn(file: string, [, ...hunks]: string[]): Added[] {
  return hunks.map((hunk) => {
    const [header = "", ...lines] = hunk.split("\n")
    const start = Number(/^@@ -\S+ \+(\d+)/.exec(header)?.[1])
    return { file, start, lines: lines.flatMap((line) => (line.startsWith("+") ? line.slice(1) : [])) }
  })
}

/** The options for a patch with no lines around each change. */
const PATCH = ["-p", "-U0", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv"]

/** The patch of a file in a commit, or between two: its header, then each hunk. */
function patchOf(worktree: string, file: string, ...commits: string[]): string[] {
  return hunksOf(git(worktree, "--literal-pathspecs", "diff-tree", "-r", "--root", "--no-commit-id", ...PATCH, ...commits, "--", file))
}

/** A patch's header, then each of its hunks. */
function hunksOf(patch: string | null): string[] {
  return (patch ?? "").split(/^(?=@@ )/m)
}

/** The commits rewritten by the rebase whose last step is the move at `last`, if it is one and any of its moves is new. */
function rebasedBy(worktree: string, moves: Move[], last: number, isNew: (move: Move, index: number) => boolean): Rewrite[] {
  const next = moves[last + 1]
  if (!isRebaseStep(moves[last]!) || (next && isRebaseStep(next))) return []
  const start = moves.findLastIndex((move, i) => i < last && !isRebaseStep(move))
  if (start < 0 || !isRebaseStart(moves[start]!)) return []
  if (!moves.slice(start, last + 2).some((move, i) => isNew(move, start + i))) return []
  return rewritesOf(worktree, { before: moves[start - 1], start: moves[start]!, steps: moves.slice(start + 1, last + 1), finish: next })
}

/** The branch HEAD was on after a move: the one the next checkout left, else the one checked out now. */
function branchAfter(moves: Move[], index: number, worktree: string): string | null {
  for (const { action, detail } of moves.slice(index + 1)) {
    const left = action === "checkout" && /^moving from (\S+) to /.exec(detail)?.[1]
    // From a detached HEAD, it names the commit.
    if (left) return /^[0-9a-f]{40,64}$/.test(left) ? null : left
  }
  return branchOf(worktree)
}

/** The files each commit changed. A merge changed only those that differ from all its parents. */
function filesOf(worktree: string, shas: string[]): Map<string, string[]> {
  const files = new Map<string, string[]>(shas.map((sha) => [sha, []]))
  if (shas.length === 0) return files
  const output = gitWith(`${shas.join("\n")}\n`, worktree, "diff-tree", "--stdin", "-r", "-c", "--root", "--name-only", "--no-renames", "-z")
  let current: string[] = []
  for (const name of output?.split("\0") ?? []) {
    if (files.has(name)) current = files.get(name)!
    else if (name) current.push(name)
  }
  return files
}
