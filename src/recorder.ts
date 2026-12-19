// The Recorder: the single writer to the Store. Every event that may change
// what rocky keeps goes through `handle`; marks asked for go through `rescan` and
// `markByHand`.
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"

import { type Opening, openingOf, readSession, type Session, type SessionEvent, type SessionSource, type TranscriptFile, transcriptFiles, type Turn } from "./claude-code.ts"
import { type Added, type CommitRun, commitRun, type Edit, editsHeld, type Hunk, hunksOf, isIn, namesFile, placesNamed, ranCommit, type Script, scriptEdits, scriptsIn, second, withUncommittedEdits, type Work, worktreeGone } from "./linker.ts"
import { envValues } from "./env-values.ts"
import { type Detector, detector, type HandMark, handDetector } from "./marks.ts"
import { anchorOf, clonesOf, existingCommits, findRepos, type FoundRepo, memo, realPath, type Repo, topFinder } from "./repo.ts"
import {
  addHandMark,
  addMarks,
  allCommitsBySession,
  answerFor,
  clientRules,
  handMarks,
  hasSession,
  isRequested,
  lastBranchMoves,
  lastMoves,
  linkCommit,
  type LinkedCommit,
  linkedCommit,
  linkedCommits,
  listUnrecorded,
  relinkCommits,
  requestedFolders,
  sessionIds,
  sessionTimes,
  setLastBranchMoves,
  setLastMove,
  type Snapshot,
  storedAllWork,
  storedSession,
  type StoredSessionInfo,
  storedWork,
  storeSession,
} from "./store.ts"
import { branchMovesOf, type Commit, commitsOn, commitsSeen, inOneOrder, linesAdded, linesNotCommitted, madeCommit, type Move, movesOf, type SeenCommit, stillHeld } from "./watcher.ts"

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
 * nothing else. A Session closed before its first prompt has no Transcript, so at its end there is nothing to store.
 */
export function handle(event: SessionStart | SessionEvent | RecordRequest, home: string, now: string): Snapshot[] {
  if (event.kind === "session-start" || (event.kind === "session-end" && !existsSync(event.transcript))) {
    for (const repo of findRepos(event.cwd === null ? [] : [event.cwd])) linkCommits(home, repo, null)
    return []
  }
  const files = transcriptFiles(event)
  const session = readSession(files)
  const opening = openingOf(session)
  const changes = sessionChanges(event.session, session.turns, home, now)
  const clonesCache = new Map<FoundRepo, string[][]>()
  const reflogsCache = new Map<FoundRepo, Reflogs>()
  const getClones = (repo: FoundRepo) => {
    let clones = clonesCache.get(repo)
    if (!clones) {
      clones = knownClones(home, repo)
      clonesCache.set(repo, clones)
    }
    return clones
  }
  const getReflogs = (repo: FoundRepo) => {
    let reflogs = reflogsCache.get(repo)
    if (!reflogs) {
      reflogs = reflogsOf(home, repo, getClones(repo))
      reflogsCache.set(repo, reflogs)
    }
    return reflogs
  }
  const seen =
    "repo" in event
      ? [{ repo: findRepos([event.repo.folder, ...foldersOf(changes)])[0]!, recorded: true }]
      : reposSeen(event, opening, changes, home, getReflogs)
  const folders = [...changes.edited, ...(opening ? [opening.folder] : [])]
  // Every copy is stored before any commit is linked, so that no repo's history costs another its Transcript.
  const copies = forEachRepo(seen, ({ repo, recorded }) => {
    if (recorded) {
      const { snapshot, info } = record(event, repo, files, session, home, now)
      const since = judgedSince(changes.runs, info.endedBefore ?? session.started ?? now)
      return {
        repo,
        current: { id: event.session, runs: changes.runs, since, grew: info.grew },
        earliestStart: info.earliestStart,
        inMemoryFiles: info.inMemoryFiles,
        snapshot,
      }
    }
    if (opening && folders.some((folder) => repo.tops.has(folder))) {
      listUnrecorded(home, repo, { id: event.session, ...opening, transcript: event.transcript })
    }
    return { repo, current: null, earliestStart: undefined as string | null | undefined, inMemoryFiles: null as StoredSessionInfo["inMemoryFiles"], snapshot: null }
  })
  const linked = forEachRepo(copies.done, ({ repo, current, earliestStart }) =>
    linkCommits(home, repo, current, earliestStart, getReflogs)
  )
  const recorded = copies.done.flatMap(({ repo, current, inMemoryFiles }) => (current ? [{ repo, inMemoryFiles }] : []))
  const marked = forEachRepo(recorded, ({ repo, inMemoryFiles }) => markNew(event.session, repo, home, inMemoryFiles, () => getClones(repo).flat()))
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
function record(
  event: SessionEvent | RecordRequest,
  repo: Repo,
  files: TranscriptFile[],
  session: Session,
  home: string,
  now: string
): { snapshot: Snapshot | null; info: StoredSessionInfo } {
  const { kind, session: id, transcript } = event
  const requested = "repo" in event ? event.repo.folder : undefined
  const note = kind === "by-hand" ? { note: event.note } : {}
  const silent = kind === "turn-end" || kind === "picked"
  const snapshot = silent ? null : { id: newId(), at: now, kind, anchor: anchorOf(repo.folder), ...note }
  const info = storeSession(home, repo, { id, transcript, requested }, files, snapshot, session)
  return { snapshot, info }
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
function reposSeen(
  { session, cwd }: SessionEvent,
  opening: Opening | null,
  changes: Changes,
  home: string,
  getReflogs: (repo: FoundRepo) => Reflogs
): { repo: FoundRepo; recorded: boolean }[] {
  const { edited, runs, scripts } = changes
  const folders = [...edited, ...requestedFolders(home, session), ...foldersOf(changes), cwd, opening?.folder].filter((folder) => typeof folder === "string")
  const tops = scripts.flatMap((placed) => [...placed.tops])
  const changed = (repo: FoundRepo) =>
    edited.some((folder) => repo.tops.has(folder)) ||
    // Its commit may no longer show in a reflog, once the worktree is removed.
    hasSession(home, repo, session) ||
    (runs.length > 0 && committedIn(getReflogs(repo), repo, runs)) ||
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
function linesOf({ folder, sha, files }: Pick<SeenCommit, "folder" | "sha" | "files">, isWanted: (file: string) => boolean): Added[] {
  return linesAdded(folder, sha, files.filter(isWanted))
}

/** True when one of the `git commit` runs made one of the commits that a Repo's reflogs show. */
function committedIn({ heads, branches }: Reflogs, repo: FoundRepo, runs: CommitRun[]): boolean {
  const madeOne = (moves: Move[], isThere: (folder: string) => boolean) => moves.some((move) => madeCommit(move) && runs.some((run) => ranCommit(run, move, isThere)))
  return (
    heads.some(({ worktree, moves }) => madeOne(moves, (folder) => repo.tops.get(folder) === worktree)) ||
    branches.some(({ moves, isLeft }) => madeOne(moves.filter(isLeft), (folder) => isGoneFrom(repo, folder)))
  )
}

/** True for a folder a Session worked in that was in one of a Repo's clones and is gone, as with a worktree removed since. */
function isGoneFrom(repo: FoundRepo, folder: string): boolean {
  return repo.tops.has(folder) && !existsSync(folder)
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
  const reflogs = reflogsOf(home, found)
  const changedBy = ({ edited, runs, scripts }: Changes) =>
    edited.some((folder) => found.tops.has(folder)) ||
    committedIn(reflogs, found, runs) ||
    scriptChanged(found, scripts)
  return read
    .map(({ id, transcript, opening, changes }) => ({ id, transcript, ...opening, changed: changedBy(changes) }))
    .filter(({ folder, changed }) => changed || found.tops.has(folder))
    .sort((a, b) => a.started.localeCompare(b.started))
}

/** The clones that the event's folders are in, and the Repo's other clones that rocky has seen, each with its worktrees. */
function knownClones(home: string, repo: FoundRepo): string[][] {
  const own = clonesOf(repo.tops.values())
  const ownFlat = own.flat()
  const others = Object.keys(lastMoves(home, repo)).filter((worktree) => !ownFlat.includes(worktree))
  if (others.length === 0) return own
  // Another repo may be at that path by now.
  const same = findRepos(others).filter(({ root }) => root === repo.root)
  if (same.length === 0) return own
  return clonesOf([...ownFlat, ...same.flatMap(({ tops }) => [...tops.values()])])
}

function knownWorktrees(home: string, repo: FoundRepo): string[] {
  return knownClones(home, repo).flat()
}

/**
 * What the reflogs of a Repo's clones show: the moves of each worktree's HEAD, and
 * those of each branch, read in a `folder` of its clone. `isLeft` is true for a
 * commit that only the branch still shows, as the worktree it was made in is gone.
 */
type Reflogs = {
  heads: { worktree: string; moves: Move[] }[]
  branches: { branch: string; folder: string; moves: Move[]; isLeft: (move: Move) => boolean }[]
}

function reflogsOf(home: string, repo: FoundRepo, clones = knownClones(home, repo)): Reflogs {
  const headClones = clones.map((worktrees) => worktrees.map((worktree) => ({ worktree, moves: movesOf(worktree) })))
  const branches = headClones.flatMap((heads) => {
    const shown = new Set(heads.flatMap(({ moves }) => moves.filter(madeCommit).map(({ sha }) => sha)))
    const isLeft = (move: Move) => madeCommit(move) && !shown.has(move.sha)
    const folder = heads[0]!.worktree
    return [...branchMovesOf(folder)].map(([branch, moves]) => ({ branch, folder, moves, isLeft }))
  })
  return { heads: headClones.flat(), branches }
}

/** The Session an event is about, with its `git commit` runs, and the time since when the commits are judged with them. */
type Current = { id: string; runs: CommitRun[]; since: string; grew: boolean }

/** The last time a Session's copy held before an event, or the start of a run that was still going then, as a background Subagent run can be. */
function judgedSince(runs: CommitRun[], copied: string): string {
  return [copied, ...runs.flatMap(({ from, to }) => (to >= copied ? from : []))].sort()[0]!
}

/**
 * Links the commits made in a Repo's worktrees since rocky last looked. Those
 * made after the `current` Session's last copy are judged again: when another
 * event saw them first, the store did not hold this Session's work yet.
 */
function linkCommits(
  home: string,
  repo: FoundRepo,
  current: Current | null,
  knownEarliest?: string | null,
  getReflogs?: (repo: FoundRepo) => Reflogs
): void {
  const earliest = knownEarliest !== undefined ? knownEarliest : earliestSessionStart(home, repo)
  if (earliest === null) return
  const newIn = movePredicate(earliest, current)
  const { heads, branches } = getReflogs ? getReflogs(repo) : reflogsOf(home, repo)
  const before = lastMoves(home, repo)
  const worktrees = heads.map(({ worktree, moves }) => {
    const { isNew, moved } = newIn(moves, before[worktree])
    return { worktree, moves, commits: commitsSeen(worktree, moves, isNew), moved }
  })
  const beforeOn = lastBranchMoves(home, repo)
  const left = branches.map(({ branch, folder, moves, isLeft }) => {
    const { isNew, moved } = newIn(moves, beforeOn[`${folder}:${branch}`])
    return { key: `${folder}:${branch}`, last: moves.at(-1)!, commits: commitsOn(branch, folder, moves, (move, i) => isLeft(move) && isNew(move, i)), moved }
  })
  const gone = commitsGone(home, repo, left.flatMap(({ commits }) => commits), heads, current)
  const there = linkableInWorktrees(home, repo, worktrees, current)
  linkAllCommits(home, repo, gone, there, worktrees, current)
  saveReflogPositions(home, repo, worktrees, left)
}

function earliestSessionStart(home: string, repo: Repo): string | null {
  return [...sessionTimes(home, repo).values()].map(({ started }) => started).sort()[0] ?? null
}

/** Tells which moves are to be judged, and whether there is one after the `last` that rocky saw. */
function movePredicate(earliest: string, current: Current | null) {
  return (moves: Move[], last: Move | undefined) => {
    const seen = moves.findLastIndex((move) => move.sha === last?.sha && move.at === last.at && move.action === last.action)
    const isNew = ({ at }: Move, i: number) => at >= second(earliest) && (i > seen || (current !== null && at >= second(current.since)))
    return { isNew, moved: seen < moves.length - 1 }
  }
}

function linkableInWorktrees(
  home: string,
  repo: FoundRepo,
  worktrees: { worktree: string; moves: Move[]; commits: SeenCommit[] }[],
  current: Current | null
): Linkable[] {
  let cachedAllWork: StoredWork | null = null
  const getAllWork = (): StoredWork => {
    if (!cachedAllWork) {
      const real = memo(realPath)
      const raw = storedAllWork(home, repo)
      cachedAllWork = { edits: raw.edits.map((edit) => ({ ...edit, file: real(edit.file) })), scripts: raw.scripts }
    }
    return cachedAllWork
  }
  return worktrees.flatMap(({ worktree, moves, commits }) => {
    if (commits.length === 0) return []
    const work = workIn(getAllWork(), moves)
    const isThere = (folder: string) => repo.tops.get(folder) === worktree
    return commits.map((commit) => ({ commit, work, ran: current?.runs.some((run) => ranCommit(run, commit, isThere)) ? [current.id] : [] }))
  })
}

function linkAllCommits(
  home: string,
  repo: FoundRepo,
  gone: Linkable[],
  there: Linkable[],
  worktrees: { commits: SeenCommit[] }[],
  current: Current | null
): void {
  const allLinkable = [...gone, ...there]
  if (allLinkable.length === 0) return
  const linkable = new Map(allLinkable.map((found) => [found.commit, found]))
  const changedSession = current?.grew ? current.id : null
  const { commitsFor, noteLinked } = createCommitCache(home, repo)
  const topOf = topFinder()
  for (const commit of inOneOrder([gone.map(({ commit }) => commit), ...worktrees.map(({ commits }) => commits)])) {
    linkSessions(home, repo, linkable.get(commit)!, commitsFor, noteLinked, topOf, changedSession)
  }
}

function saveReflogPositions(
  home: string,
  repo: Repo,
  worktrees: { worktree: string; moves: Move[]; moved: boolean }[],
  left: { key: string; last: Move; moved: boolean }[]
): void {
  for (const { worktree, moves, moved } of worktrees) if (moved) setLastMove(home, repo, worktree, moves.at(-1)!)
  const movedOn = left.filter(({ moved }) => moved).map(({ key, last }) => [key, last] as const)
  if (movedOn.length > 0) setLastBranchMoves(home, repo, Object.fromEntries(movedOn))
}

function createCommitCache(home: string, repo: Repo) {
  let bySession: Map<string, LinkedCommit[]> | null = null
  const commitsFor = (session: string): LinkedCommit[] => {
    bySession ??= allCommitsBySession(home, repo)
    return bySession.get(session) ?? []
  }
  const noteLinked = (updated: LinkedCommit | null) => {
    if (!updated || !bySession) return
    for (const session of updated.sessions) upsertLinkedCommit(bySession, session, updated)
  }
  return { commitsFor, noteLinked }
}

function upsertLinkedCommit(bySession: Map<string, LinkedCommit[]>, session: string, updated: LinkedCommit): void {
  const list = bySession.get(session)
  if (!list) {
    bySession.set(session, [updated])
    return
  }
  const idx = list.findIndex((c) => c.sha === updated.sha)
  if (idx >= 0) list[idx] = updated
  else list.push(updated)
}

/** A commit to link, with the stored work it can hold, and the Sessions whose runs made it. */
type Linkable = { commit: SeenCommit; work: StoredWork; ran: string[] }

/**
 * The commits that only a branch still shows, in time order, each with the
 * worktree it was made in: the one it was linked in, else the one that the runs and
 * the edits of the Sessions tell. A commit with none holds no work of a Session, and is left out.
 */
function commitsGone(home: string, repo: FoundRepo, commits: Omit<SeenCommit, "worktree">[], heads: Reflogs["heads"], current: Current | null): Linkable[] {
  if (commits.length === 0) return []
  const real = memo(realPath)
  const stored = storedWork(home, repo, sessionIds(home, repo))
  const edits = stored.edits.map((edit) => ({ ...edit, file: real(edit.file) }))
  const runs = runsAround(home, repo, commits, current)
  const firstMoves = new Map(heads.map(({ worktree, moves }) => [worktree, moves[0]]))
  return commits
    .toSorted((a, b) => a.at.localeCompare(b.at))
    .flatMap((commit) => {
      const added = linesOf(commit, () => true)
      // Another worktree may be at that path by now.
      const isGone = (folder: string) => {
        const first = firstMoves.get(folder)
        return first ? first.at > commit.at : !existsSync(folder)
      }
      const ranIn = runs.filter(({ run }) => ranCommit(run, commit, isGone)).flatMap(({ run }) => run.folders.filter(isGone).map(real))
      const worktree = linkedCommit(home, repo, commit.sha)?.worktree ?? worktreeGone(commit, added, edits, ranIn, isGone)
      if (!worktree) return []
      const ran = runs.filter(({ run }) => ranCommit(run, commit, (folder) => isGone(folder) && isIn(worktree, real(folder)))).map(({ session }) => session)
      // An edit at the same path may be older than that worktree: only its own lines tell that the commit holds it.
      return [{ commit: { ...commit, worktree }, work: { edits: editsHeld(worktree, added, edits), scripts: stored.scripts }, ran }]
    })
}

/** How long after a Session's main Transcript ends its helpers may still commit, in ms. */
const HELPERS_GO_ON = 24 * 60 * 60 * 1000

/**
 * The `git commit` runs of the `current` Session, and, when none of them made one
 * of the commits, those of the stored Sessions that were going on at that time:
 * these are read from their Transcripts, which takes time.
 */
function runsAround(home: string, repo: FoundRepo, commits: Pick<SeenCommit, "sha" | "at">[], current: Current | null): { session: string; run: CommitRun }[] {
  const own = current?.runs ?? []
  const unknown = commits.filter((commit) => !own.some((run) => ranCommit(run, commit, (folder) => isGoneFrom(repo, folder))))
  const lastOf = (ended: string) => new Date(Date.parse(ended) + HELPERS_GO_ON).toISOString()
  const around = [...sessionTimes(home, repo)].filter(
    ([id, { started, ended }]) => id !== current?.id && unknown.some(({ at }) => second(started) <= at && at <= lastOf(ended))
  )
  const stored = around.flatMap(([session, { ended }]) =>
    storedSession(home, repo, session)
      .turns.flatMap(({ calls }) => calls.flatMap((call) => commitRun(call, home, ended) ?? []))
      .map((run) => ({ session, run }))
  )
  return [...stored, ...own.map((run) => ({ session: current!.id, run }))]
}

/** The edits and the Scripts of the stored Sessions that a worktree's commits can hold. */
type StoredWork = { edits: Edit[]; scripts: Script[] }

/**
 * The stored work that a worktree's commits can hold. What is older than the first
 * move of its HEAD was in another worktree at the same path, except before a
 * Repo's first commit.
 */
function workIn(allWork: StoredWork, [first]: Move[]): StoredWork {
  const from = first && first.action !== "commit (initial)" ? first.at : ""
  if (!from) return allWork
  return {
    edits: allWork.edits.filter((edit) => second(edit.at) >= from),
    scripts: allWork.scripts.filter(({ at }) => second(at) >= from),
  }
}

/**
 * Links a commit to the Sessions of the commits it rewrites, then to those whose
 * work it holds. Each of these gets a Snapshot at the commit, unless it was behind
 * a rewritten one too: it then has its Snapshot there, as when it amends its own commit.
 */
function linkSessions(
  home: string,
  repo: FoundRepo,
  { commit, work: { edits, scripts }, ran }: Linkable,
  commitsFor: (session: string) => LinkedCommit[],
  noteLinked: (updated: LinkedCommit | null) => void,
  topOf: (path: string) => string | null,
  changedSession: string | null
): void {
  const { worktree, folder, made } = commit
  const old = commit.from.flatMap((sha) => linkedCommit(home, repo, sha) ?? [])
  // A copy keeps the time of the work: it does not hold the edits made since then.
  const copy = { ...commit, at: made ? commit.at : (old.at(-1)?.at ?? commit.at) }
  noteLinked(linkCommit(home, repo, copy, old.flatMap(({ sessions }) => sessions), hunksIn(copy, folder), undefined, changedSession))
  if (!made) return
  // A worktree that is gone is the top of nothing.
  const isThere = (script: Script) => (folder !== worktree ? placesNamed(script, home).some((place) => isIn(worktree, realPath(place))) : topsOf(script, home, topOf).has(worktree))
  const added = scripts.length > 0 ? linesOf(commit, (file) => scripts.some(({ text }) => namesFile(text, file))) : []
  const sEdits = added.length > 0 ? scriptEdits(worktree, added, scripts, isThere) : []
  const uncommitted = withUncommittedEdits(commit, sEdits.length > 0 ? [...edits, ...sEdits] : edits, (session) => stillHeld(commitsFor(session), commit))
  const snapshot = () => ({ id: newId(), at: commit.at, kind: "commit" as const, anchor: anchorOf(folder, commit) })
  noteLinked(linkCommit(home, repo, commit, [...ran, ...uncommitted], hunksIn(commit, folder), snapshot, changedSession))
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
    return hunksOf(commit, linesAdded(folder, commit.sha, files), { edits: own, scripts })
  }
}

/** Marks what is sensitive in what a Repo now holds of a Session and has not scanned yet. */
function markNew(
  session: string,
  repo: FoundRepo,
  home: string,
  inMemoryFiles: StoredSessionInfo["inMemoryFiles"],
  getWorktrees: () => string[]
): void {
  addMarks(home, repo, session, () => detectorFor(home, repo, getWorktrees()), {
    bySource: true,
    files: inMemoryFiles ?? undefined,
  })
}

/** The current detectors for a Repo, with the values that the env files of its clones and worktrees hold now. */
function detectorFor(home: string, repo: FoundRepo, worktrees = knownWorktrees(home, repo)): Detector {
  return detector(clientRules(home), handMarks(home, repo), envValues(worktrees))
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
  const shas = linked.map(({ sha }) => sha)
  const presentByWorktree = new Map(worktrees.map((wt) => [wt, existingCommits(wt, shas)]))
  const toRelink: { commit: LinkedCommit; hunks: (work: Work) => Hunk[] }[] = []
  const gone: LinkedCommit[] = []
  for (const commit of linked) {
    const folder = presentByWorktree.get(commit.worktree)?.has(commit.sha)
      ? commit.worktree
      : worktrees.find((wt) => presentByWorktree.get(wt)!.has(commit.sha))
    if (folder) toRelink.push({ commit, hunks: hunksIn(commit, folder) })
    else gone.push(commit)
  }
  const updated = relinkCommits(home, repo, toRelink)
  return { lines: linesLinked([...updated, ...gone]), before: linesLinked(linked), commits: linked.length, gone: gone.length }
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
