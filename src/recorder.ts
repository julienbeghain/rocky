// The Recorder: the single writer to the Store. Every event that may change
// what rocky keeps goes through `handle`.
import { randomBytes } from "node:crypto"
import { dirname } from "node:path"

import { readSession, type SessionEvent, type ToolCall, transcriptFiles } from "./claude-code.ts"
import { type CommitRun, commitRun, type Edit, ranCommit, second, withUncommittedEdits } from "./linker.ts"
import { anchorOf, findRepos, type FoundRepo, memo, realPath, type Repo, worktreesOf } from "./repo.ts"
import {
  answerFor,
  commitsLinkedTo,
  hasSession,
  isRequested,
  lastMove,
  linkCommit,
  linkedCommit,
  requestedFolders,
  sessionTimes,
  setLastMove,
  type Snapshot,
  storedEdits,
  storeSession,
} from "./store.ts"
import { commitsSeen, madeCommit, type Move, movesOf, type SeenCommit } from "./watcher.ts"

/** A Session starting in `cwd`. */
type SessionStart = { kind: "session-start"; cwd: string }

/** An agent's request for a Snapshot of its Session in `repo`, with its Note. It is also a request to record the Session there. */
type SnapshotRequest = Omit<SessionEvent, "kind" | "cwd"> & { kind: "by-hand"; repo: Repo; note: string }

/**
 * Stores the Session in full, its Subagent runs included, in each Repo it
 * belongs to. Every event but a turn end also adds a Snapshot, taken at `now`, to
 * each Repo's copy. Returns those Snapshots. Every event, a session start
 * included, then links the commits made since the last one.
 */
export function handle(event: SessionStart | SessionEvent | SnapshotRequest, home: string, now: string): Snapshot[] {
  if (event.kind === "session-start") {
    for (const repo of findRepos([event.cwd])) linkCommits(home, repo, null)
    return []
  }
  const { kind, session: id, transcript } = event
  const files = transcriptFiles(event)
  const session = readSession(files)
  const changes = changesOf(session.turns.flatMap((turn) => turn.calls), home)
  const request = event.kind === "by-hand" ? event : null
  const seen =
    event.kind === "by-hand"
      ? [{ repo: findRepos([event.repo.folder, ...foldersOf(changes)])[0]!, recorded: true }]
      : reposSeen(event, changes, home)
  const copies = seen.map(({ repo, recorded }) => {
    const since = sessionTimes(home, repo).get(id)?.ended ?? session.started ?? now
    return { repo, current: recorded ? { id, runs: changes.runs, since } : null }
  })
  // Every copy is stored before any commit is linked, so that no repo's history costs another its Transcript.
  const taken = copies.flatMap(({ repo, current }) => {
    if (!current) return []
    const note = request ? { note: request.note } : {}
    const snapshot = kind === "turn-end" ? null : { id: newId(), at: now, kind, anchor: anchorOf(repo.folder), ...note }
    storeSession(home, repo, { id, transcript, requested: request?.repo.folder }, files, snapshot)
    return snapshot ?? []
  })
  for (const { repo, current } of copies) linkCommits(home, repo, current)
  return taken
}

function newId(): string {
  return randomBytes(6).toString("hex")
}

/** What a Session did that can change a Repo, the latest first: the folders it edited files in, and its `git commit` runs. */
type Changes = { edited: string[]; runs: CommitRun[] }

function changesOf(calls: ToolCall[], home: string): Changes {
  const latest = calls.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))
  return { edited: latest.flatMap((call) => (call.file ? dirname(call.file) : [])), runs: latest.flatMap((call) => commitRun(call, home) ?? []) }
}

function foldersOf({ edited, runs }: Changes): string[] {
  return [...edited, ...runs.flatMap((run) => run.folders)]
}

/**
 * The Repos a Session edited, committed in, runs in, or is recorded in on request.
 * It is `recorded` in each Watched repo it edited a file or made a commit in, and
 * in each Repo a request named. A Repo is seen from the clone or worktree the
 * Session edited last, else from the one the request named.
 */
function reposSeen({ session, cwd }: SessionEvent, changes: Changes, home: string): { repo: FoundRepo; recorded: boolean }[] {
  const { edited, runs } = changes
  const folders = [...edited, ...requestedFolders(home, session), ...foldersOf(changes), ...(cwd ? [cwd] : [])]
  const changed = (repo: FoundRepo) =>
    edited.some((folder) => repo.tops.has(folder)) ||
    // Its commit may no longer show in a reflog, once the worktree is removed.
    hasSession(home, repo, session) ||
    (runs.length > 0 && worktreesOf(repo.tops.values()).some((worktree) => committedIn(worktree, repo, runs)))
  return findRepos(folders).map((repo) => ({
    repo,
    recorded: isRequested(home, repo, session) || (answerFor(home, repo) === "watch" && changed(repo)),
  }))
}

function committedIn(worktree: string, repo: FoundRepo, runs: CommitRun[]): boolean {
  return movesOf(worktree).some((move) => madeCommit(move) && runs.some((run) => ranCommit(run, move, worktree, repo.tops)))
}

/** The Session an event is about, with its `git commit` runs, and the last time its copy in the store held before the event. */
type Current = { id: string; runs: CommitRun[]; since: string }

/**
 * Links the commits made in a Repo's worktrees since rocky last looked. Those
 * made after the `current` Session's last copy are judged again: when another
 * Session's event saw them first, the store did not hold this one's edits yet.
 */
function linkCommits(home: string, repo: FoundRepo, current: Current | null): void {
  const starts = [...sessionTimes(home, repo).values()].map(({ started }) => started)
  if (starts.length === 0) return
  const earliest = starts.sort()[0]!
  for (const worktree of worktreesOf(repo.tops.values())) {
    const moves = movesOf(worktree)
    const last = lastMove(home, repo, worktree)
    const seen = moves.findLastIndex((move) => move.sha === last?.sha && move.at === last.at && move.action === last.action)
    const isNew = ({ at }: Move, i: number) => at >= second(earliest) && (i > seen || (current !== null && at >= second(current.since)))
    const commits = commitsSeen(worktree, moves, isNew)
    const edits = commits.length > 0 ? editsIn(home, repo, moves) : []
    for (const commit of commits) linkSessions(home, repo, commit, edits, current)
    if (seen < moves.length - 1) setLastMove(home, repo, worktree, moves.at(-1)!)
  }
}

/**
 * The stored edits that a worktree's commits can hold. One older than the first
 * move of its HEAD was in another worktree at the same path, except before a
 * Repo's first commit.
 */
function editsIn(home: string, repo: Repo, [first]: Move[]): Edit[] {
  const from = first && first.action !== "commit (initial)" ? first.at : ""
  const real = memo(realPath)
  return storedEdits(home, repo).flatMap((edit) => (second(edit.at) >= from ? { ...edit, file: real(edit.file) } : []))
}

/**
 * Links a commit to the Sessions of the commits it rewrites, then to those whose
 * work it holds. Each of these gets a Snapshot at the commit; the others have
 * theirs, at the commit that was rewritten.
 */
function linkSessions(home: string, repo: FoundRepo, commit: SeenCommit, edits: Edit[], current: Current | null): void {
  const { worktree, made } = commit
  const old = commit.from.flatMap((sha) => linkedCommit(home, repo, sha) ?? [])
  // A copy keeps the time of the work: it does not hold the edits made since then.
  const at = made ? commit.at : (old.at(-1)?.at ?? commit.at)
  linkCommit(home, repo, { ...commit, at }, old.flatMap(({ sessions }) => sessions))
  if (!made) return
  const ran = current?.runs.some((run) => ranCommit(run, commit, worktree, repo.tops)) ? [current.id] : []
  const uncommitted = withUncommittedEdits(commit, edits, (session) => commitsLinkedTo(home, repo, session))
  linkCommit(home, repo, commit, [...ran, ...uncommitted], () => ({ id: newId(), at: commit.at, kind: "commit", anchor: anchorOf(worktree, commit) }))
}
