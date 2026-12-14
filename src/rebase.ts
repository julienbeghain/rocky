// What a rebase rewrote. The reflog gives the new commits, one step at a time,
// and not the old commit each one comes from, so this pairs them. It also finds the
// old commit behind one that GitHub's "Rebase and merge" made, which no reflog shows.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import type { GitHubCommit } from "./github.ts"
import { git, gitLayout, isReftable } from "./repo.ts"
import type { Move } from "./watcher.ts"

/** A commit a rebase made, with the commits it rewrites. */
export type Rewrite = { sha: string; at: string; from: string[] }

type Info = { sha: string; parents: string; author: string; subject: string }

/** The old commits left out of a rebase, dropped or already upstream, that rocky looks through at most. */
const MOST_DROPPED = 100

/** True for a move that a rebase under way makes: each of its steps, and each commit made by hand in between. */
export function isRebaseStep({ action }: Move): boolean {
  return /^((rebase|pull)\b.*\((?!start\)|finish\)|abort\))\w+\)|rebase|commit( \(\w+\))?)$/.test(action)
}

/** True for the move that starts a rebase, to the commit it rebases onto. */
export function isRebaseStart({ action }: Move): boolean {
  return /^(rebase|pull)\b.*\(start\)$/.test(action)
}

/**
 * The commits that a rebase made, oldest first: `steps` are the moves after its
 * `start`, `before` is the move before that, and `finish` the one after the steps, if any.
 */
export function rewritesOf(worktree: string, rebase: { before?: Move; start: Move; steps: Move[]; finish?: Move }): Rewrite[] {
  const { start } = rebase
  const tip = oldTip(worktree, rebase.finish) ?? rebase.before?.sha
  if (!tip) return []
  const made = new Map(infoOf(worktree, "--no-walk", start.sha, ...rebase.steps.map(({ sha }) => sha)).map((info) => [info.sha, info]))
  const steps = rebase.steps.map((step, i) => ({ ...step, ...made.get(step.sha)!, previous: (rebase.steps[i - 1] ?? start).sha }))
  const old = infoOf(worktree, "--topo-order", `--max-count=${steps.length + MOST_DROPPED}`, tip, `^${start.sha}`).reverse()
  const sources = pair(
    worktree,
    // An amend, or a fast-forward to a commit kept as it was, takes no old commit.
    steps.filter(({ action }) => action !== "commit (amend)" && action !== "rebase"),
    old.filter(({ sha }) => !made.has(sha))
  )
  return steps.map(({ sha, at, parents, previous }) => {
    // A fixup, a squash, a reword or an amend puts a new commit in the place of the one just made.
    const replaced = previous !== sha && made.get(previous)?.parents === parents ? [previous] : []
    return { sha, at, from: [...replaced, ...(sources.get(sha) ?? [])] }
  })
}

/**
 * The commits of a PR that `sha`, on its base branch, can be a copy of: one after a
 * merge by rebase, several when nothing tells them apart, and none after a squash
 * merge. GitHub gives each copy the author, date and subject of its original. What the
 * copy changes can differ, as the base branch may have moved, so that only tells apart
 * originals that share all three, while the clone still has them.
 */
export function copiedFrom(folder: string, sha: string, commits: GitHubCommit[]): string[] {
  const [copy] = infoOf(folder, "--no-walk", sha)
  const isOriginal = ({ author, message }: GitHubCommit) =>
    copy?.author === `${author.name} <${author.email}> ${Date.parse(author.date) / 1000}` && subjectOf(copy.subject) === subjectOf(message)
  const alike = commits.filter(isOriginal).map((commit) => commit.sha)
  if (alike.length < 2) return alike
  const { lines } = changesOf(folder, sha)
  const same = alike.filter((original) => lines !== "" && changesOf(folder, original).lines === lines)
  return same.length === 1 ? same : alike
}

/** The subject of a commit message, as git has it: its first paragraph, on one line. */
const subjectOf = (message: string) => message.trim().split(/\n\s*\n/)[0]!.trim().replaceAll(/\s+/g, " ")

/** Where a branch was before the rebase that `finish` ends, from the branch's own reflog: HEAD may have been elsewhere. */
function oldTip(worktree: string, finish: Move | undefined): string | undefined {
  const branch = finish && /^returning to (refs\/heads\/.+)$/.exec(finish.detail)?.[1]
  if (!branch) return undefined
  const direct = oldTipFromReflog(worktree, branch, finish.sha)
  if (direct !== null) return direct
  const moves = git(worktree, "log", "-g", "--no-show-signature", "--format=%H %gs", branch)?.split("\n") ?? []
  const end = moves.findIndex((line) => line.startsWith(finish.sha) && line.includes("(finish): "))
  return end < 0 ? undefined : moves[end + 1]?.split(" ")[0]
}

function oldTipFromReflog(worktree: string, branch: string, finishSha: string): string | undefined | null {
  const layout = gitLayout(worktree)
  if (!layout || isReftable(layout.commonDir)) return null
  const file = join(layout.commonDir, "logs", branch)
  if (!existsSync(file)) return null
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
    const idx = lines.findLastIndex((line) => isFinishEntry(line, finishSha))
    return idx > 0 ? newShaOf(lines[idx - 1]!) : undefined
  } catch {
    return null
  }
}

function isFinishEntry(line: string, finishSha: string): boolean {
  const tab = line.indexOf("\t")
  return tab >= 0 && newShaOf(line.slice(0, tab)) === finishSha && line.slice(tab + 1).includes("(finish): ")
}

function newShaOf(left: string): string | undefined {
  const sp1 = left.indexOf(" ")
  const sp2 = sp1 >= 0 ? left.indexOf(" ", sp1 + 1) : -1
  return sp2 > sp1 ? left.slice(sp1 + 1, sp2) : undefined
}

function infoOf(worktree: string, ...commits: string[]): Info[] {
  const lines = git(worktree, "log", "--no-show-signature", "--format=%H%x00%P%x00%an <%ae> %at%x00%s", ...commits)?.split("\n") ?? []
  return lines.map((line) => {
    const [sha = "", parents = "", author = "", subject = ""] = line.split("\0")
    return { sha, parents, author, subject }
  })
}

/**
 * The old commit behind each step, by the step's SHA. A rebase takes each old
 * commit once, and keeps its author, date and subject. A fixup, a squash or a
 * reword does not, so it is known by the lines it changes; and a step whose
 * conflicts were solved by hand, by the files it changes.
 */
function pair(worktree: string, steps: (Info & { previous: string })[], old: Info[]): Map<string, string[]> {
  const sources = new Map<string, string[]>()
  /** Pairs a step with the first commit left that matches, and says whether there was one. */
  const take = <Old extends Info>(step: Info, left: Old[], match: (old: Old) => boolean): boolean => {
    const i = left.findIndex(match)
    if (i >= 0) sources.set(step.sha, [left.splice(i, 1)[0]!.sha])
    return i >= 0
  }
  const left = [...old]
  const unknown = steps.filter((step) => !take(step, left, ({ author, subject }) => author === step.author && subject === step.subject))
  if (unknown.length === 0 || left.length === 0) return sources
  const changed = left.map((commit) => ({ ...commit, ...changesOf(worktree, commit.sha) }))
  const conflicted = unknown
    .map((step) => ({ ...step, ...changesOf(worktree, step.previous, step.sha) }))
    .filter((step) => !take(step, changed, ({ lines }) => lines !== "" && lines === step.lines))
  for (const step of conflicted) take(step, changed, ({ files }) => files.some((file) => step.files.includes(file)))
  return sources
}

/** What a commit changed, or what changed between two: the files, and the lines without their place in the file. */
function changesOf(worktree: string, ...commits: string[]): { files: string[]; lines: string } {
  const patch = git(worktree, "diff-tree", "-r", "--root", "--no-commit-id", "-p", "-U0", "--no-renames", "--no-ext-diff", ...commits)?.split("\n") ?? []
  return {
    files: patch.filter((line) => line.startsWith("diff --git ")),
    lines: patch.filter((line) => !/^(@@|index) /.test(line)).join("\n"),
  }
}
