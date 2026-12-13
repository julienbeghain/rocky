// The commit watcher: reads the reflog of each worktree's HEAD, which says every
// move HEAD made, and finds the commits made since rocky last looked. A worktree
// takes that reflog with it when it is removed: the reflogs of the branches then
// still show its commits. It only reads the repo.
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
 * git reads it in `folder`: its worktree, or another one of the clone when that one is gone.
 */
export type SeenCommit = Commit & { folder: string; made: boolean; branch: string | null; resets: Reset[] }

/** Every move of a worktree's HEAD that its reflog still holds, oldest first. */
export function movesOf(worktree: string): Move[] {
  return reflogs(worktree, "HEAD").map(({ move }) => move)
}

/** Every move of each branch of a clone that the branch's own reflog still holds, oldest first, by the branch's name. */
export function branchMovesOf(folder: string): Map<string, Move[]> {
  const byRef = Map.groupBy(reflogs(folder, "--branches"), ({ ref }) => ref.replace("refs/heads/", ""))
  return new Map([...byRef].map(([branch, moves]) => [branch, moves.map(({ move }) => move)]))
}

/** The moves in the reflogs of some refs, oldest first for each. */
function reflogs(folder: string, refs: string): { ref: string; move: Move }[] {
  const lines = git(folder, "log", "-g", "--no-show-signature", "--date=unix", "--format=%H%x00%gD%x00%gs", refs)?.split("\n") ?? []
  return lines.reverse().map((line) => {
    const [sha = "", selector = "", message = ""] = line.split("\0")
    const [, ref = "", time] = /^(.*)@\{(\d+)\}$/.exec(selector) ?? []
    const [action = "", ...detail] = message.split(": ")
    return { ref, move: { sha, at: new Date(Number(time) * 1000).toISOString(), action, detail: detail.join(": ") } }
  })
}

/** True when the move made a commit from work in the worktree: `git commit`, or a rebase that went on after a conflict. */
export function madeCommit({ action }: Move): boolean {
  return /^commit( \(|$)|\(continue\)$/.test(action)
}

/** The commits that the moves `isNew` accepts made in a worktree, oldest first. Those a rebase rewrites come when its steps end. */
export function commitsSeen(worktree: string, moves: Move[], isNew: (move: Move, index: number) => boolean): SeenCommit[] {
  const seen = moves.flatMap((move, i) => {
    const made = madeCommit(move) && isNew(move, i) ? [{ ...madeAt(moves, i), branch: branchAfter(moves, i, worktree) }] : []
    return [...made, ...rebasedBy(worktree, moves, i, isNew).map((rewrite) => ({ ...rewrite, made: false, branch: null, resets: [] }))]
  })
  const files = filesOf(worktree, seen.map(({ sha }) => sha))
  return seen.map((commit) => ({ ...commit, worktree, folder: worktree, files: files.get(commit.sha) ?? [] }))
}

/** The commits that the moves `isNew` accepts made on a branch, oldest first. Its reflog does not say in which worktree. */
export function commitsOn(branch: string, folder: string, moves: Move[], isNew: (move: Move, index: number) => boolean): Omit<SeenCommit, "worktree">[] {
  const seen = moves.flatMap((move, i) => (madeCommit(move) && isNew(move, i) ? [madeAt(moves, i)] : []))
  const files = filesOf(folder, seen.map(({ sha }) => sha))
  return seen.map((commit) => ({ ...commit, branch, folder, files: files.get(commit.sha) ?? [] }))
}

/** The commit that the move at `i` made, with the one it amends, and the resets before it. */
function madeAt(moves: Move[], i: number): Pick<SeenCommit, "sha" | "at" | "from" | "resets"> & { made: true } {
  const { sha, at, action } = moves[i]!
  const from = action === "commit (amend)" ? moves.slice(i - 1, i).map((old) => old.sha) : []
  return { sha, at, made: true, from, resets: resetsIn(moves.slice(0, i)) }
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
  const { sha, worktree, folder, files, resets } = commit
  const shared = linked.filter((other) => other.worktree === worktree && other.files.some((file) => files.includes(file)))
  if (shared.length === 0) return linked
  const later = resets.filter(({ at }) => shared.some((other) => other.at <= at))
  const undoings = later.map((reset) => {
    const { from, to } = reset
    const undone = new Set(git(folder, "rev-list", from, `^${to}`)?.split("\n"))
    // A Set also goes through what is added on the way.
    for (const newer of undone) for (const old of linked.find((other) => other.sha === newer)?.from ?? []) undone.add(old)
    const gone = notHeld(folder, shared.filter((other) => undone.has(other.sha)), sha)
    return { gone, putBack: gone.length > 0 ? files.filter((file) => putsBack(folder, file, sha, reset)) : [] }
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

/** The lines a commit added to some of its files, by their paths in the repo, in runs, each from its line in the new content. A merge adds none. */
export function linesAdded(worktree: string, sha: string, files: string[]): Added[] {
  if (files.length === 0) return []
  // One call for all: git gives the patches in the order of the files, as it listed them.
  const patches = patchesOf(worktree, files, sha)?.split(/^(?=diff --git )/m) ?? []
  if (patches.length === files.length) return files.flatMap((file, i) => runsIn(file, hunksOf(patches[i]!)))
  return files.flatMap((file) => runsIn(file, patchOf(worktree, file, sha)))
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
  return hunksOf(patchesOf(worktree, [file], ...commits))
}

function patchesOf(worktree: string, files: string[], ...commits: string[]): string | null {
  return git(worktree, "--literal-pathspecs", "diff-tree", "-r", "--root", "--no-commit-id", ...PATCH, ...commits, "--", ...files)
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
