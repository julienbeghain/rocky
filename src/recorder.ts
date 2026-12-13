// The Recorder: the single writer to the Store. Every event that may change
// what rocky keeps goes through `handle`; marks asked for go through `rescan` and
// `markByHand`.
import { randomBytes } from "node:crypto"
import { dirname, join } from "node:path"

import { type Opening, openingOf, readSession, type SessionEvent, type SessionSource, type TranscriptFile, transcriptFiles, type Turn } from "./claude-code.ts"
import { type Added, type CommitRun, commitRun, type Edit, type Hunk, hunksOf, namesFile, placesNamed, ranCommit, type Script, scriptEdits, scriptsIn, second, withUncommittedEdits, type Work } from "./linker.ts"
import { envValues } from "./env-values.ts"
import { type Detector, detector, type HandMark, handDetector } from "./marks.ts"
import { anchorOf, commitNamed, findRepos, type FoundRepo, memo, realPath, type Repo, topFinder, worktreesOf } from "./repo.ts"
import {
  addHandMark,
  addMarks,
  answerFor,
  clientRules,
  commitsLinkedTo,
  handMarks,
  hasSession,
  isRequested,
  lastMoves,
  linkCommit,
  type LinkedCommit,
  linkedCommit,
  linkedCommits,
  listUnrecorded,
  requestedFolders,
  sessionIds,
  sessionTimes,
  setLastMove,
  type Snapshot,
  storedEdits,
  storedScripts,
  storeSession,
} from "./store.ts"
import { type Commit, commitsSeen, inOneOrder, linesAdded, linesNotCommitted, madeCommit, type Move, movesOf, type SeenCommit, stillHeld } from "./watcher.ts"

/** A Session starting in `cwd`. */
type SessionStart = { kind: "session-start"; cwd: string }

/**
 * A request to record a Session in `repo`, whatever it edits: an agent's Snapshot
 * of its own Session (`by-hand`), with its Note, or an unrecorded Session the owner
 * `picked`. A picked one gets no Snapshot: where `repo` stands now is not its place.
 */
type RecordRequest = Omit<SessionEvent, "kind" | "cwd"> & { repo: Repo } & ({ kind: "by-hand"; note: string } | { kind: "picked" })

/**
 * Stores the Session in full, its Subagent runs included, in each Repo it
 * belongs to. Every event but a turn end and a pick also adds a Snapshot, taken at
 * `now`, to each Repo's copy. Returns those Snapshots. Any other Repo the Session
 * started in or edited lists it as unrecorded, so that the owner can still pick it.
 * Every event, a session start included, then links the commits made since the last one.
 * What is sensitive in the new lines is marked last, so that a failed scan costs
 * nothing else.
 */
export function handle(event: SessionStart | SessionEvent | RecordRequest, home: string, now: string): Snapshot[] {
  if (event.kind === "session-start") {
    for (const repo of findRepos([event.cwd])) linkCommits(home, repo, null)
    return []
  }
  const files = transcriptFiles(event)
  const session = readSession(files)
  const opening = openingOf(session)
  const changes = sessionChanges(event.session, session.turns, home, now)
  const seen =
    "repo" in event
      ? [{ repo: findRepos([event.repo.folder, ...foldersOf(changes)])[0]!, recorded: true }]
      : reposSeen(event, opening, changes, home)
  const folders = [...changes.edited, ...(opening ? [opening.folder] : [])]
  // Every copy is stored before any commit is linked, so that no repo's history costs another its Transcript.
  const copies = forEachRepo(seen, ({ repo, recorded }) => {
    if (recorded) {
      const since = judgedSince(changes.runs, sessionTimes(home, repo).get(event.session)?.ended ?? session.started ?? now)
      return { repo, current: { id: event.session, runs: changes.runs, since }, snapshot: record(event, repo, files, home, now) }
    }
    if (opening && folders.some((folder) => repo.tops.has(folder))) {
      listUnrecorded(home, repo, { id: event.session, ...opening, transcript: event.transcript })
    }
    return { repo, current: null, snapshot: null }
  })
  const linked = forEachRepo(copies.done, ({ repo, current }) => linkCommits(home, repo, current))
  const recorded = copies.done.flatMap(({ repo, current }) => (current ? repo : []))
  const marked = forEachRepo(recorded, (repo) => markNew(event.session, repo, home))
  const errors = [...copies.errors, ...linked.errors, ...marked.errors]
  if (errors.length > 0) throw errors[0]
  return copies.done.flatMap(({ snapshot }) => snapshot ?? [])
}

/** Does the `work` for each Repo, so that a failure in one, such as a damaged index, does not stop the others. */
function forEachRepo<Item, Done>(items: Item[], work: (item: Item) => Done): { done: Done[]; errors: unknown[] } {
  const done: Done[] = []
  const errors: unknown[] = []
  for (const item of items) {
    try {
      done.push(work(item))
    } catch (error) {
      errors.push(error)
    }
  }
  return { done, errors }
}

/** Stores the Session in a Repo, with the Snapshot the event calls for, and returns it. */
function record(event: SessionEvent | RecordRequest, repo: Repo, files: TranscriptFile[], home: string, now: string): Snapshot | null {
  const { kind, session: id, transcript } = event
  const requested = "repo" in event ? event.repo.folder : undefined
  const note = kind === "by-hand" ? { note: event.note } : {}
  const silent = kind === "turn-end" || kind === "picked"
  const snapshot = silent ? null : { id: newId(), at: now, kind, anchor: anchorOf(repo.folder), ...note }
  storeSession(home, repo, { id, transcript, requested }, files, snapshot)
  return snapshot
}

function newId(): string {
  return randomBytes(6).toString("hex")
}

/**
 * What a Session did that can change a Repo, the latest first: the folders it
 * edited files in, its `git commit` runs, and its Scripts, each with the clones
 * and worktrees it may have worked in (`tops`).
 */
type Changes = { edited: string[]; runs: CommitRun[]; scripts: PlacedScript[] }
type PlacedScript = { script: Script; tops: Set<string> }

function sessionChanges(session: string, turns: Turn[], home: string, now: string, topOf = topFinder()): Changes {
  const latest = turns.flatMap((turn) => turn.calls).sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))
  return {
    edited: latest.flatMap((call) => call.edits.map(({ file }) => dirname(file))),
    runs: latest.flatMap((call) => commitRun(call, home, now) ?? []),
    scripts: scriptsIn(session, turns)
      .sort((a, b) => b.at.localeCompare(a.at))
      .map((script) => ({ script, tops: topsOf(script, home, topOf) })),
  }
}

/** The clones and worktrees that a Script may have worked in. */
function topsOf(script: Script, home: string, topOf: (path: string) => string | null): Set<string> {
  return new Set(placesNamed(script, home).flatMap((path) => topOf(path) ?? []))
}

function foldersOf({ edited, runs }: Changes): string[] {
  return [...edited, ...runs.flatMap((run) => run.folders)]
}

/**
 * The Repos a Session edited, committed in, started or runs in, or is recorded in on request.
 * It is `recorded` in each Watched repo it edited a file or made a commit in, and
 * in each Repo a request named. One that only a Script names counts when the Script changed it. A Repo is seen from the clone or worktree the
 * Session edited last, else from the one the request named.
 */
function reposSeen({ session, cwd }: SessionEvent, opening: Opening | null, changes: Changes, home: string): { repo: FoundRepo; recorded: boolean }[] {
  const { edited, runs, scripts } = changes
  const folders = [...edited, ...requestedFolders(home, session), ...foldersOf(changes), cwd, opening?.folder].filter((folder) => typeof folder === "string")
  const tops = scripts.flatMap((placed) => [...placed.tops])
  const changed = (repo: FoundRepo) =>
    edited.some((folder) => repo.tops.has(folder)) ||
    // Its commit may no longer show in a reflog, once the worktree is removed.
    hasSession(home, repo, session) ||
    (runs.length > 0 && knownWorktrees(home, repo).some((worktree) => committedIn(worktree, movesOf(worktree), repo, runs))) ||
    scriptChanged(repo, scripts)
  return findRepos([...folders, ...new Set(tops)])
    .map((repo) => ({ repo, recorded: isRequested(home, repo, session) || (answerFor(home, repo) === "watch" && changed(repo)) }))
    .filter(({ repo, recorded }) => recorded || folders.some((folder) => repo.tops.has(folder)))
}

/**
 * True when a Script changed a Repo, in one of the clones or worktrees it may have
 * worked in: it holds a line of a file it names that is not committed there yet,
 * or that a commit made there since added.
 */
function scriptChanged(repo: FoundRepo, scripts: PlacedScript[]): boolean {
  return [...new Set(repo.tops.values())].some((worktree) => {
    const own = scripts.filter(({ tops }) => tops.has(worktree)).map(({ script }) => script)
    if (own.length === 0) return false
    const isNamed = (file: string) => own.some(({ text }) => namesFile(text, file))
    if (scriptEdits(worktree, linesNotCommitted(worktree, isNamed), own, () => true).length > 0) return true
    const first = second(own.at(-1)!.at)
    return commitsSeen(worktree, movesOf(worktree), ({ at }) => at >= first).some((commit) => {
      const before = own.filter(({ at }) => second(at) <= commit.at)
      return commit.made && scriptEdits(worktree, linesOf(commit, isNamed), before, () => true).length > 0
    })
  })
}

/** The lines a commit added to the files `isWanted` accepts. */
function linesOf({ worktree, sha, files }: Commit, isWanted: (file: string) => boolean): Added[] {
  return files.filter(isWanted).flatMap((file) => linesAdded(worktree, sha, file))
}

/** True when one of the `git commit` runs made one of the moves of a worktree's HEAD. */
function committedIn(worktree: string, moves: Move[], repo: FoundRepo, runs: CommitRun[]): boolean {
  return moves.some((move) => madeCommit(move) && runs.some((run) => ranCommit(run, move, worktree, repo.tops)))
}

/** A Session that a Repo's store does not hold and that has to do with the Repo: it `changed` it, or only started in it. */
export type LoadableSession = Opening & { id: string; transcript: string; changed: boolean }

/**
 * Those among `sources` that a Repo's store does not hold, that went on at `since`
 * or later, and that started in the Repo or changed it, in time order. It
 * changed the Repo by the rule that records a Session in a Watched repo.
 */
export function loadableSessions(home: string, repo: Repo, sources: SessionSource[], since: string, now: string): LoadableSession[] {
  const topOf = topFinder()
  const read = sources.flatMap((source) => {
    if (hasSession(home, repo, source.session)) return []
    const session = readSession(transcriptFiles(source))
    const opening = openingOf(session)
    if (!opening || (session.ended ?? "") < since) return []
    return { id: source.session, transcript: source.transcript, opening, changes: sessionChanges(source.session, session.turns, home, now, topOf) }
  })
  // One search for the folders of every Session: each asks git.
  const folders = read.flatMap(({ opening, changes }) => [opening.folder, ...foldersOf(changes), ...changes.scripts.flatMap(({ tops }) => [...tops])])
  const found = findRepos([repo.folder, ...new Set(folders)])[0]!
  const worktrees = knownWorktrees(home, found).map((worktree) => ({ worktree, moves: movesOf(worktree) }))
  const changedBy = ({ edited, runs, scripts }: Changes) =>
    edited.some((folder) => found.tops.has(folder)) ||
    worktrees.some(({ worktree, moves }) => committedIn(worktree, moves, found, runs)) ||
    scriptChanged(found, scripts)
  return read
    .map(({ id, transcript, opening, changes }) => ({ id, transcript, ...opening, changed: changedBy(changes) }))
    .filter(({ folder, changed }) => changed || found.tops.has(folder))
    .sort((a, b) => a.started.localeCompare(b.started))
}

/** The worktrees of the clones that the event's folders are in, and of the Repo's other clones that rocky has seen. */
function knownWorktrees(home: string, repo: FoundRepo): string[] {
  const own = worktreesOf(repo.tops.values())
  const others = Object.keys(lastMoves(home, repo)).filter((worktree) => !own.includes(worktree))
  // Another repo may be at that path by now.
  const same = findRepos(others).filter(({ root }) => root === repo.root)
  return worktreesOf([...own, ...same.flatMap(({ tops }) => [...tops.values()])])
}

/** The Session an event is about, with its `git commit` runs, and the time since when the commits are judged with them. */
type Current = { id: string; runs: CommitRun[]; since: string }

/** The last time a Session's copy held before an event, or the start of a run that was still going then, as a background Subagent run can be. */
function judgedSince(runs: CommitRun[], copied: string): string {
  return [copied, ...runs.flatMap(({ from, to }) => (to >= copied ? from : []))].sort()[0]!
}

/**
 * Links the commits made in a Repo's worktrees since rocky last looked. Those
 * made after the `current` Session's last copy are judged again: when another
 * event saw them first, the store did not hold this Session's work yet.
 */
function linkCommits(home: string, repo: FoundRepo, current: Current | null): void {
  const starts = [...sessionTimes(home, repo).values()].map(({ started }) => started)
  if (starts.length === 0) return
  const earliest = starts.sort()[0]!
  const before = lastMoves(home, repo)
  const worktrees = knownWorktrees(home, repo).map((worktree) => {
    const moves = movesOf(worktree)
    const last = before[worktree]
    const seen = moves.findLastIndex((move) => move.sha === last?.sha && move.at === last.at && move.action === last.action)
    const isNew = ({ at }: Move, i: number) => at >= second(earliest) && (i > seen || (current !== null && at >= second(current.since)))
    return { worktree, moves, commits: commitsSeen(worktree, moves, isNew), moved: seen < moves.length - 1 }
  })
  const work = new Map(worktrees.flatMap(({ worktree, moves, commits }) => (commits.length > 0 ? [[worktree, workIn(home, repo, moves)] as const] : [])))
  for (const commit of inOneOrder(worktrees.map(({ commits }) => commits))) linkSessions(home, repo, commit, work.get(commit.worktree)!, current)
  for (const { worktree, moves, moved } of worktrees) if (moved) setLastMove(home, repo, worktree, moves.at(-1)!)
}

/** The edits and the Scripts of the stored Sessions that a worktree's commits can hold. */
type StoredWork = { edits: Edit[]; scripts: Script[] }

/**
 * The stored work that a worktree's commits can hold. What is older than the first
 * move of its HEAD was in another worktree at the same path, except before a
 * Repo's first commit.
 */
function workIn(home: string, repo: Repo, [first]: Move[]): StoredWork {
  const from = first && first.action !== "commit (initial)" ? first.at : ""
  const real = memo(realPath)
  return {
    edits: storedEdits(home, repo).flatMap((edit) => (second(edit.at) >= from ? { ...edit, file: real(edit.file) } : [])),
    scripts: storedScripts(home, repo).filter(({ at }) => second(at) >= from),
  }
}

/**
 * Links a commit to the Sessions of the commits it rewrites, then to those whose
 * work it holds. Each of these gets a Snapshot at the commit, unless it was behind
 * a rewritten one too: it then has its Snapshot there, as when it amends its own commit.
 */
function linkSessions(home: string, repo: FoundRepo, commit: SeenCommit, { edits, scripts }: StoredWork, current: Current | null): void {
  const { worktree, made } = commit
  const old = commit.from.flatMap((sha) => linkedCommit(home, repo, sha) ?? [])
  // A copy keeps the time of the work: it does not hold the edits made since then.
  const copy = { ...commit, at: made ? commit.at : (old.at(-1)?.at ?? commit.at) }
  linkCommit(home, repo, copy, old.flatMap(({ sessions }) => sessions), hunksIn(copy))
  if (!made) return
  const ran = current?.runs.some((run) => ranCommit(run, commit, worktree, repo.tops)) ? [current.id] : []
  const topOf = topFinder()
  const isThere = (script: Script) => topsOf(script, home, topOf).has(worktree)
  const added = linesOf(commit, (file) => scripts.some(({ text }) => namesFile(text, file)))
  const uncommitted = withUncommittedEdits(commit, [...edits, ...scriptEdits(worktree, added, scripts, isThere)], (session) => stillHeld(commitsLinkedTo(home, repo, session), commit))
  const snapshot = () => ({ id: newId(), at: commit.at, kind: "commit" as const, anchor: anchorOf(worktree, commit) })
  linkCommit(home, repo, commit, [...ran, ...uncommitted], hunksIn(commit), snapshot)
}

/**
 * How to link the lines a commit added to the Turns that wrote them, among the
 * work of the Sessions linked to it. git reads the commit in `folder`: any worktree of a clone that has it.
 */
function hunksIn(commit: Commit, folder = commit.worktree): (work: Work) => Hunk[] {
  return ({ edits, scripts }) => {
    const real = memo(realPath)
    const own = edits.map((edit) => ({ ...edit, file: real(edit.file) }))
    const files = commit.files.filter((file) => {
      const path = join(commit.worktree, file)
      return own.some((edit) => edit.file === path) || scripts.some(({ text }) => namesFile(text, path))
    })
    return hunksOf(commit, files.flatMap((file) => linesAdded(folder, commit.sha, file)), { edits: own, scripts })
  }
}

/** Marks what is sensitive in what a Repo now holds of a Session and has not scanned yet. */
function markNew(session: string, repo: FoundRepo, home: string): void {
  addMarks(home, repo, session, detectorFor(home, repo), { bySource: true })
}

/** The current detectors for a Repo, with the values that the env files of its clones and worktrees hold now. */
function detectorFor(home: string, repo: FoundRepo): Detector {
  return detector(clientRules(home), handMarks(home, repo), envValues(knownWorktrees(home, repo)))
}

/** Scans every Session in a Repo's store again with the current detectors, and adds the marks they lack. */
export function rescan(home: string, repo: Repo): { marks: number; sessions: number } {
  const detect = detectorFor(home, findRepos([repo.folder])[0]!)
  const added = sessionIds(home, repo).map((id) => addMarks(home, repo, id, detect, { again: true, bySource: true }).added)
  return { marks: added.reduce((sum, marks) => sum + marks, 0), sessions: added.length }
}

/**
 * Links the lines of every linked commit in a Repo's store again, by the current
 * linking rule, among the work of the Sessions linked to it. A commit that no
 * clone holds any more (`gone`) keeps its links. `lines` counts those linked to a Turn, and `before` those that were.
 */
export function relink(home: string, repo: Repo): { lines: number; before: number; commits: number; gone: number } {
  const worktrees = knownWorktrees(home, findRepos([repo.folder])[0]!)
  const linked = linkedCommits(home, repo)
  const gone = linked.filter((commit) => {
    const folder = [commit.worktree, ...worktrees].find((worktree) => worktrees.includes(worktree) && commitNamed(worktree, commit.sha))
    if (folder) linkCommit(home, repo, commit, commit.sessions, hunksIn(commit, folder))
    return !folder
  })
  return { lines: linesLinked(linkedCommits(home, repo)), before: linesLinked(linked), commits: linked.length, gone: gone.length }
}

function linesLinked(commits: LinkedCommit[]): number {
  return commits.flatMap(({ hunks = [] }) => hunks).reduce((sum, { start, end }) => sum + end - start + 1, 0)
}

/**
 * Marks a text as sensitive wherever it appears in a Repo's store. The text is
 * kept first: a Session stored while the others are scanned then looks for it too.
 */
export function markByHand(home: string, repo: Repo, mark: HandMark): { places: number; sessions: number } {
  addHandMark(home, repo, mark)
  const detect = handDetector([mark])
  const places = sessionIds(home, repo).map((id) => addMarks(home, repo, id, detect, { again: true }).found)
  return { places: places.reduce((sum, found) => sum + found, 0), sessions: places.filter((found) => found > 0).length }
}
