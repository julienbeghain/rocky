import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { text as readText } from "node:stream/consumers"
import { parseArgs } from "node:util"

import {
  addHooks,
  addSkill,
  COMMAND,
  type ConfigEntry,
  configEntries,
  currentSession,
  hasSkill,
  hookGaps,
  keptSessions,
  ownersWords,
  readSession,
  RECALL,
  SETTINGS,
  transcriptFiles,
  transcriptOf,
  type Turn,
} from "./claude-code.ts"
import type { GitHub, PullRequest } from "./github.ts"
import { hook } from "./hook.ts"
import { hunksOf, scriptsIn, turnEditsIn, writersOf } from "./linker.ts"
import { KINDS } from "./marks.ts"
import { copiedFrom } from "./rebase.ts"
import { handle, type LoadableSession, loadableSessions, markByHand, relink, rescan } from "./recorder.ts"
import { blame, type Blamed, commitNamed, findRepo, memo, realPath, removesLine, type Repo } from "./repo.ts"
import {
  type Answer,
  answerFor,
  checkStores,
  commitsLinkedTo,
  forget,
  hasSession,
  type LinkedCommit,
  linkedCommit,
  linkedSha,
  type ListedSession,
  pendingSessions,
  reindex,
  search,
  sessionIds,
  sessionsNamed,
  setAnswer,
  shortId,
  storedSnapshots,
  storedTranscript,
  storedTurns,
  storedWork,
  turnAt,
} from "./store.ts"
import { type FileLine, type Of, voice } from "./voice.ts"
import { linesAdded } from "./watcher.ts"

type Io = {
  stdin: AsyncIterable<string | Uint8Array>
  env: Record<string, string | undefined>
  cwd: string
  github: GitHub
}

type Result = { output: string; code: number }

/** rocky's one entry: every command a user or agent runs enters here. */
export async function main(argv: string[], io: Io): Promise<Result> {
  const [command, arg] = argv
  switch (command) {
    case "hook":
      return { output: await hook(arg, io.stdin, io.env.HOME, now(io.env)), code: 0 }
    case "install":
      return install(io.env)
    case "doctor":
      return doctor(io.env)
    case "watch":
    case "ignore":
      return answerQuestion(command, arg, io)
    case "snapshot":
      return snapshot(argv.slice(1), io)
    case "record":
      return record(argv.slice(1), io)
    case "pending":
      return pending(argv.slice(1), io)
    case "load":
      return load(argv.slice(1), io)
    case "log":
    case "petrova":
      return log(arg, io)
    case "show":
      return show(arg, argv[2], io)
    case "why":
      return why(argv.slice(1), io)
    case "search":
      return searchRepo(argv.slice(1), io)
    case "reindex":
      return rebuildIndex(arg, io)
    case "forget":
      return forgetSession(argv.slice(1), io)
    case "mark":
      return mark(argv.slice(1), io)
    case "rescan":
      return scanAgain(arg, io)
    case "relink":
      return linkAgain(arg, io)
    default:
      return { output: voice.usage(command), code: 1 }
  }
}

/** The time, as an ISO string. Tests set it through `ROCKY_NOW`. */
function now(env: Io["env"]): string {
  return env.ROCKY_NOW ?? new Date().toISOString()
}

/** Adds rocky's hooks, its `/rocky record` command and its recall skill to every user-level Claude Code config folder in use. */
function install(env: Io["env"]): Result {
  const { settings, commands, recalls, shown } = userConfig(env)
  if (settings.length === 0) return { output: voice.noConfigFolder(), code: 1 }
  const steps = [
    ...settings.map((entry) => installIn(entry, shown, installHooks, voice.brokenLink)),
    ...commands.map((entry) => installIn(entry, shown, installSkill(COMMAND, voice.command), voice.brokenSkillLink)),
    ...recalls.map((entry) => installIn(entry, shown, installSkill(RECALL, voice.recall), voice.brokenSkillLink)),
  ]
  return { output: once(steps.map(({ output }) => output)).join("\n"), code: Math.max(...steps.map(({ code }) => code)) }
}

/** Lines without repeats: a broken link that both skills sit behind is named once. */
const once = (lines: string[]) => [...new Set(lines)]

type Shown = (path: string) => string

/** Runs `add` on a real file. A link is handled through its target, and a broken one is left alone. */
function installIn(entry: ConfigEntry, shown: Shown, add: (file: string, shown: Shown) => Result, brokenLink: typeof voice.brokenLink): Result {
  switch (entry.kind) {
    case "file":
      return add(entry.file, shown)
    case "link":
      return { output: voice.handledThroughTarget(shown(entry.link), shown(entry.file)), code: 0 }
    case "broken":
      return { output: brokenLink(shown(entry.link), shown(entry.target)), code: 1 }
  }
}

function installHooks(file: string, shown: Shown): Result {
  switch (addHooks(file)) {
    case "added":
      return { output: voice.hooksAdded(shown(file)), code: 0 }
    case "updated":
      return { output: voice.hooksUpdated(shown(file)), code: 0 }
    case "unchanged":
      return { output: voice.hooksAlreadyThere(shown(file)), code: 0 }
    case "unreadable":
      return { output: voice.unreadableSettings(shown(file)), code: 1 }
  }
}

/** Writes rocky's skill at `path`, and says so in that skill's words. */
const installSkill =
  (path: string, said: typeof voice.command) =>
  (file: string, shown: Shown): Result => {
    const line = addSkill(file, path) === "written" ? said.written : said.alreadyThere
    return { output: line(shown(file)), code: 0 }
  }

/** Stores the owner's answer to the watch question for the Repo that holds `folder` (the cwd by default). */
function answerQuestion(answer: Answer, folder: string | undefined, io: Io): Result {
  const found = repoArgument(answer, folder, io)
  if ("code" in found) return found
  setAnswer(found.home, found.repo, answer)
  return { output: answer === "watch" ? voice.watching(found.repo.name) : voice.ignoring(found.repo.name), code: 0 }
}

/** Takes a Snapshot of the current Session, with the agent's Note, in the Repo that holds `--repo` (the cwd by default). */
function snapshot(args: string[], io: Io): Result {
  const options = parse(args, ["repo", "note"])
  if (options?.positionals.length !== 0) return { output: voice.snapshot.usage(), code: 1 }
  return snapshotByHand("snapshot", options.values.repo, options.values.note, io)
}

/** Records the current Session in the Repo that holds the folder named (the cwd by default), with a Snapshot that carries the agent's Note. */
function record(args: string[], io: Io): Result {
  const options = parse(args, ["note"])
  if (!options || options.positionals.length > 1) return { output: voice.record.usage(), code: 1 }
  return snapshotByHand("record", options.positionals[0], options.values.note, io)
}

/** Takes a Snapshot by hand for `command`: it also records the current Session in the Repo that holds `folder`, from its first turn to its last. */
function snapshotByHand(command: "snapshot" | "record", folder: string | undefined, note: string | undefined, io: Io): Result {
  if (!note?.trim()) return { output: voice[command].usage(), code: 1 }
  const found = repoArgument(command, folder, io)
  if ("code" in found) return found
  const session = currentSession(found.home, io.env)
  if (!session) return { output: voice[command].noSession(), code: 1 }
  const [taken] = handle({ kind: "by-hand", ...session, repo: found.repo, note }, found.home, now(io.env))
  return { output: voice[command].taken(taken!.id, found.repo.name), code: 0 }
}

const PENDING_DAYS = 30

/** The time `days` days before now, as an ISO string. */
const daysAgo = (days: number, env: Io["env"]) => new Date(Date.parse(now(env)) - days * 24 * 60 * 60 * 1000).toISOString()

/**
 * Lists the unrecorded Sessions from the last 30 days of the Repo that holds the
 * folder named (the cwd by default), or records the one `--record` picks.
 */
function pending(args: string[], io: Io): Result {
  const options = parse(args, ["record"])
  if (!options || options.positionals.length > 1) return { output: voice.pendingUsage(), code: 1 }
  const found = repoArgument("pending", options.positionals[0], io)
  if ("code" in found) return found
  const sessions = pendingSessions(found.home, found.repo, daysAgo(PENDING_DAYS, io.env))
  if (options.values.record !== undefined) return recordPicked(options.values.record, sessions, found, io)
  if (sessions.length === 0) return { output: voice.nothingPending(found.repo.name, PENDING_DAYS), code: 0 }
  const how = sessions.some(({ gone }) => !gone) ? [voice.howToRecord(found.repo.folder)] : []
  return { output: [...sessions.map(voice.pendingEntry), ...how].join("\n"), code: 0 }
}

/** Records the Session with this id, one of the unrecorded `sessions` of a Repo, in that Repo. */
function recordPicked(id: string, sessions: ListedSession[], { home, repo }: { home: string; repo: Repo }, io: Io): Result {
  const picked = sessions.find((session) => session.id === id)
  if (!picked) return { output: voice.notPending(id, repo.name, repo.folder), code: 1 }
  if (picked.gone) return { output: voice.transcriptGone(id, picked.transcript), code: 1 }
  handle({ kind: "picked", session: id, transcript: picked.transcript, repo }, home, now(io.env))
  return { output: voice.sessionRecorded(id, repo.name), code: 0 }
}

/** Claude Code deletes a Transcript after 30 days, unless its settings say otherwise. */
const KEPT_DAYS = 30

/**
 * Loads the Sessions Claude Code still keeps into the Repo that holds the folder
 * named (the cwd by default): those that changed it and went on at `--since` (30
 * days ago by default) or later, and with `--all` also those that only started in it. Without
 * `--yes`, only lists them.
 */
function load(args: string[], io: Io): Result {
  const flags = ["--all", "--yes"]
  const options = parse(args.filter((arg) => !flags.includes(arg)), ["since"])
  const since = options?.values.since === undefined ? daysAgo(KEPT_DAYS, io.env) : dayStart(options.values.since)
  if (!options || !since || options.positionals.length > 1) return { output: voice.load.usage(), code: 1 }
  const found = repoArgument("load", options.positionals[0], io)
  if ("code" in found) return found
  const { home, repo } = found
  const loadable = loadableSessions(home, repo, keptSessions(home, io.env.CLAUDE_CONFIG_DIR, since), since, now(io.env))
  const all = args.includes("--all")
  const chosen = loadable.filter(({ changed }) => all || changed)
  const left = loadable.length - chosen.length
  if (chosen.length === 0) return { output: voice.load.nothing(repo.name, options.values.since ?? since.slice(0, "YYYY-MM-DD".length), left), code: 0 }
  if (args.includes("--yes")) return loadSessions(found, chosen, io)
  return { output: [...chosen.map(voice.load.entry), voice.load.question(repo, chosen.length, left, options.values.since, all)].join("\n"), code: 0 }
}

/** The start of a day given as YYYY-MM-DD, here, as an ISO string, or null when there is no such day. */
function dayStart(day: string): string | null {
  const [, year, month, date] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) ?? []
  const start = new Date(Number(year), Number(month) - 1, Number(date))
  return start.getMonth() === Number(month) - 1 && start.getDate() === Number(date) ? start.toISOString() : null
}

/** Records each of these Sessions in a Repo, with its links to commits. One that fails does not stop the others. */
function loadSessions({ home, repo }: Found, sessions: LoadableSession[], io: Io): Result {
  const failed = sessions.flatMap(({ id, transcript }) => {
    try {
      handle({ kind: "picked", session: id, transcript, repo }, home, now(io.env))
      return []
    } catch (error) {
      return voice.load.failed(id, error)
    }
  })
  const stored = sessions.filter(({ id }) => hasSession(home, repo, id))
  const commits = new Set(stored.flatMap(({ id }) => commitsLinkedTo(home, repo, id).map(({ sha }) => sha)))
  const unwatched = answerFor(home, repo) === "watch" ? [] : [voice.load.unwatched(repo)]
  return { output: [voice.load.done(repo.name, stored.length, commits.size), ...failed, ...unwatched].join("\n"), code: failed.length > 0 ? 1 : 0 }
}

/** Lists the Snapshots of the Repo that holds `folder` (the cwd by default), in time order, with their Notes and their Sessions' Transcripts. */
function log(folder: string | undefined, io: Io): Result {
  const found = repoArgument("log", folder, io)
  if ("code" in found) return found
  const { home, repo } = found
  const snapshots = storedSnapshots(home, repo).map((snapshot) => ({ ...snapshot, transcript: storedTranscript(home, repo, snapshot.session, null) }))
  return { output: snapshots.length > 0 ? snapshots.map(voice.snapshotEntry).join("\n") : voice.noSnapshots(repo.name), code: 0 }
}

/**
 * Lists the Sessions behind a commit of the Repo that holds `folder` (the cwd by
 * default), with their Snapshots and Notes, or shows the Turn that `name` names, as `rocky search` does.
 */
function show(name: string | undefined, folder: string | undefined, io: Io): Result {
  if (!name) return { output: voice.showWhich(), code: 1 }
  const found = repoArgument("show", folder, io)
  if ("code" in found) return found
  const { home, repo } = found
  if (TURN_NAME.test(name)) return showTurn(found, name)
  const sha = commitNamed(repo.folder, name) ?? linkedSha(home, repo, name)
  if (!sha) return { output: voice.noSuchCommit(name, repo.name), code: 1 }
  const links = linksOf(found, sha, io.github)
  if ("code" in links) return links
  return { output: voice.behindCommit(links.of, sessionsBehind(found, links.commit)), code: 0 }
}

/** A Turn's name in `rocky search`: the start of its Session's id, its Subagent run if it is in one, and its number. */
const TURN_NAME = /^([\w-]+)(?:\/(agent-[\w-]+))?:(\d+)$/

/** Shows the Turn that `name` names without a model, with the Notes taken in it. */
function showTurn({ home, repo }: Found, name: string): Result {
  const [, start = "", run = null, digits] = TURN_NAME.exec(name) ?? []
  const number = Number(digits)
  const [id, ...others] = sessionsNamed(home, repo, start)
  const turns = (id !== undefined && others.length === 0 && storedTurns(home, repo, id, run)) || []
  const turn = turns.find((each) => each.turn === number)
  if (!id || !turn) return { output: voice.noSuchTurn(name, repo.name), code: 1 }
  const notes = run ? [] : storedSnapshots(home, repo).filter(({ session, at, note }) => session === id && note !== undefined && turnAt(turns, at) === number)
  const raw = { file: storedTranscript(home, repo, id, run), zipped: true }
  return { output: voice.turnShown({ session: id, ...spoken(turn, turns), notes, raw }), code: 0 }
}

/** The links of a commit, with the commit as rocky names it. */
type Links = { commit: LinkedCommit; of: Of }

/**
 * The links of a commit: those in the store, else those of the PR that GitHub
 * merged as it, with the lines it added to `file` linked again. Or what rocky
 * says when there are none.
 */
function linksOf(found: Found, sha: string, github: GitHub, file?: string): Links | Result {
  const { home, repo } = found
  const of = { sha, name: repo.name }
  const stored = linkedCommit(home, repo, sha)
  if (stored) return { commit: stored, of }
  let pr: PullRequest | null = null
  try {
    // GitHub knows only a repo with a remote.
    if (repo.remote) pr = github.mergedAs(repo.folder, sha)
  } catch (error) {
    return { output: voice.gitHubFailed(of, error instanceof Error ? error.message : String(error)), code: 0 }
  }
  return (pr && linksFrom(found, sha, pr, file)) ?? { output: voice.noSessionBehind(of), code: 0 }
}

/**
 * The links of a commit that GitHub made when it merged a PR: those of its own
 * original after a rebase, else those of all the PR's commits, as after a squash
 * merge. Or what rocky says when they have none, or when it cannot tell the original.
 * Null for one of the PR's own commits, which GitHub did not make: it holds only its own work.
 */
function linksFrom({ home, repo }: Found, sha: string, { number: pr, mergeCommit, commits }: PullRequest, file?: string): Links | Result | null {
  const own = commits.map((commit) => commit.sha)
  if (own.includes(sha)) return null
  const alike = copiedFrom(repo.folder, sha, commits)
  // GitHub lists 250 of the PR's own commits at most, so this can be another one.
  if (alike.length === 0 && sha !== mergeCommit) return null
  const of = { sha, name: repo.name, pr }
  if (alike.length > 1) return { output: voice.unsureOriginal(of, alike), code: 0 }
  const merged = { ...of, original: alike[0] }
  const originals = (alike.length === 1 ? alike : own).flatMap((original) => linkedCommit(home, repo, original) ?? [])
  if (originals.length === 0) return { output: voice.noSessionBehind(merged), code: 0 }
  return { commit: mergedFrom({ home, repo }, sha, originals, file), of: merged }
}

/**
 * A commit that holds the work of `originals`, as GitHub merged them: their
 * Sessions, and each line it added to `file` linked to the Turn that wrote it,
 * among the edits and Scripts that the originals link their own lines to. A line
 * is found by its text, as it may have moved since.
 */
function mergedFrom({ home, repo }: Found, sha: string, originals: LinkedCommit[], file: string | undefined): LinkedCommit {
  const sessions = [...new Set(originals.flatMap(({ sessions }) => sessions))]
  // Each edit an original links to came before it, so before the last one.
  const at = originals.map((original) => original.at).sort().at(-1)!
  const commit = { sha, at, worktree: repo.folder, files: file === undefined ? [] : [file], from: [], sessions }
  if (file === undefined) return commit
  // An original may have been made in another worktree: its lines name each edit's file by its path in the repo.
  const key = (session: string, call: string, path: string) => [session, call, path].join("\0")
  const paths = new Map(
    originals.flatMap(({ worktree, hunks = [] }) => hunks.map((hunk) => [key(hunk.session, hunk.call, join(worktree, hunk.file)), hunk.file] as const))
  )
  const real = memo(realPath)
  const work = storedWork(home, repo, sessions)
  const edits = work.edits.flatMap((edit) => {
    const path = paths.get(key(edit.session, edit.call, real(edit.file)))
    return path === undefined ? [] : { ...edit, file: join(repo.folder, path) }
  })
  const calls = new Set(originals.flatMap(({ hunks = [] }) => hunks.map(({ session, call }) => key(session, call, ""))))
  const scripts = work.scripts.filter(({ session, call }) => calls.has(key(session, call, "")))
  return { ...commit, hunks: hunksOf(commit, linesAdded(repo.folder, sha, [file]), { edits, scripts }) }
}

/**
 * Explains a line of a file: the Turn whose edit wrote it, found through the
 * commit `git blame` names, else the Sessions behind that commit. A line not
 * committed yet is explained from the edits of the current Session.
 */
function why(args: string[], io: Io): Result {
  const asked = lineArgument(args)
  if (!asked) return { output: voice.whyUsage(), code: 1 }
  const given = resolve(io.cwd, asked.path)
  const file = realPath(given)
  const lines = linesOf(file)
  if (!lines || asked.line < 1 || asked.line > lines.length) return { output: voice.noSuchLine(asked.path, asked.line), code: 1 }
  const found = repoArgument("why", dirname(given), io)
  if ("code" in found) return found
  const place = { file: relative(found.repo.folder, file), line: asked.line }
  const blamed = blame(file, asked.line)
  return isCommitted(blamed) ? committed(found, file, lines, blamed, place, io.github) : uncommitted(found.home, file, lines, place, io)
}

/** The file and the line that `rocky why` takes, as `<file>:<line>`, or null when it is given no such one. */
function lineArgument(args: string[]): { path: string; line: number } | null {
  const [, path, line] = (args.length === 1 && /^(.+):(\d+)$/.exec(args[0]!)) || []
  return path && line ? { path, line: Number(line) } : null
}

type Committed = Blamed & { sha: string }

function isCommitted(blamed: Blamed | null): blamed is Committed {
  return blamed !== null && blamed.sha !== null
}

/**
 * Explains a committed line, of a file and its `lines`, from its commit, or from the one that first added it when its
 * commit only moved it. A Turn that moved a line can have typed it again, so its edit holds the line too: but the line
 * was moved if the same commit removed it elsewhere. If not, the Turn wrote a line that only reads like an older one.
 */
function committed(found: Found, file: string, lines: string[], blamed: Committed, place: FileLine, github: GitHub): Result {
  const here = explainedBy(found, blamed, place, github)
  const first = blame(file, place.line, { followMoved: true })
  if (!isCommitted(first) || first.sha === blamed.sha) return here.result
  if (here.turn && !removesLine(found.repo.folder, blamed.sha, lines[place.line - 1]!)) return here.result
  return explainedBy(found, first, place, github).result
}

/** What a commit says of a line it added: the `turn` it links the line to, when there is one, else the Sessions behind it. */
function explainedBy(found: Found, blamed: Committed, place: FileLine, github: GitHub): { turn: boolean; result: Result } {
  const links = linksOf(found, blamed.sha, github, blamed.file)
  if ("code" in links) return { turn: false, result: links }
  const { home, repo } = found
  const { commit, of: from } = links
  const hunk = commit.hunks?.find(({ file, start, end }) => file === blamed.file && start <= blamed.line && blamed.line <= end)
  const turns = hunk && storedTurns(home, repo, hunk.session, hunk.run)
  const turn = hunk && turns?.find((each) => each.turn === hunk.turn)
  if (hunk && turns && turn) {
    const raw = { file: storedTranscript(home, repo, hunk.session, hunk.run), zipped: true }
    const output = voice.turnFound({ ...place, commit: from, session: hunk.session, ...spoken(turn, turns), wrote: hunk.call, raw })
    return { turn: true, result: { output, code: 0 } }
  }
  return { turn: false, result: { output: voice.noTurnFound(place, from, sessionsBehind(found, commit)), code: 0 } }
}

/** The Sessions behind a commit, each with its Snapshots and its main Transcript file in the store. */
function sessionsBehind({ home, repo }: Found, commit: LinkedCommit) {
  const snapshots = storedSnapshots(home, repo)
  return commit.sessions.map((id) => ({
    id,
    snapshots: snapshots.filter(({ session }) => session === id),
    transcript: storedTranscript(home, repo, id, null),
  }))
}

/** The lines of a file, or null when it does not exist. */
function linesOf(file: string): string[] | null {
  if (!existsSync(file)) return null
  const lines = readFileSync(file, "utf8").split("\n")
  // A last newline ends the last line: the empty text after it is no line.
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines
}

/** Explains a line not committed yet, of a file and its `lines`, from the work of the Session whose agent runs rocky. */
function uncommitted(home: string, file: string, lines: string[], place: FileLine, io: Io): Result {
  const source = currentSession(home, io.env)
  if (!source) return { output: voice.uncommittedNoSession(place), code: 0 }
  const { turns } = readSession(transcriptFiles(source))
  const edits = turnEditsIn(source.session, turns).map((edit) => ({ ...edit, file: realPath(edit.file) }))
  const writer = writersOf(file, { edits, scripts: scriptsIn(source.session, turns) })(lines)[place.line - 1]
  const turn = writer && turns.find((each) => each.run === writer.run && each.turn === writer.turn)
  if (!writer || !turn) return { output: voice.uncommittedNotWritten(place, source.session), code: 0 }
  const raw = { file: transcriptOf(source, writer.run), zipped: false }
  return { output: voice.turnFound({ ...place, commit: null, session: source.session, ...spoken(turn, turns), wrote: writer.call, raw }), code: 0 }
}

/**
 * A Turn with the owner's own words as its prompt, without what Claude Code adds.
 * A Turn that a notice on background work started has none: it gets those of
 * the last Turn before it that has some (`askedIn`), as the owner asked for that work there.
 */
function spoken(turn: Turn, turns: Turn[]): { turn: Turn; askedIn?: number } {
  const asked = turns.findLast((each) => each.run === turn.run && each.turn <= turn.turn && ownersWords(each.prompt) !== "")
  return { turn: { ...turn, prompt: asked ? ownersWords(asked.prompt) : "" }, ...(asked && asked !== turn ? { askedIn: asked.turn } : {}) }
}

/** Few, as an agent reads them all and searches several times: each match costs it context. */
const SEARCH_HITS = 10

/**
 * Lists the 10 best matches for a text among the Sessions, Turns and Notes of
 * the Repo that holds `--repo` (the cwd by default), each with its age and the name that `rocky show` takes.
 */
function searchRepo(args: string[], io: Io): Result {
  const options = parse(args, ["repo"])
  const text = options?.positionals.join(" ").trim()
  if (!options || !text) return { output: voice.searchUsage(), code: 1 }
  const found = repoArgument("search", options.values.repo, io)
  if ("code" in found) return found
  const { home, repo } = found
  // One more than shown, to know whether there are more.
  const hits = search(home, repo, text, SEARCH_HITS + 1)
  if (hits.length === 0) return { output: voice.noHits(text, repo.name), code: 0 }
  const more = hits.length > SEARCH_HITS ? [voice.moreHits(SEARCH_HITS)] : []
  const ids = sessionIds(home, repo)
  const shown = hits.slice(0, SEARCH_HITS).map((hit) => voice.hit({ ...hit, session: shortId(hit.session, ids), age: daysSince(hit.at, now(io.env)) }))
  return { output: [...shown, voice.howToShow(options.values.repo), ...more].join("\n"), code: 0 }
}

/** The whole days from `at` to `until`, or null when there is no time to count from. */
function daysSince(at: string | null, until: string): number | null {
  return at === null ? null : Math.max(0, Math.floor((Date.parse(until) - Date.parse(at)) / 86_400_000))
}

/** Rebuilds the index of the Repo that holds `folder` (the cwd by default) from its store files. */
function rebuildIndex(folder: string | undefined, io: Io): Result {
  const found = repoArgument("reindex", folder, io)
  if ("code" in found) return found
  return { output: voice.reindexed(found.repo.name, reindex(found.home, found.repo)), code: 0 }
}

/** Looks for sensitive text again in every Session of the Repo that holds `folder` (the cwd by default). */
function scanAgain(folder: string | undefined, io: Io): Result {
  const found = repoArgument("rescan", folder, io)
  if ("code" in found) return found
  const { marks, sessions } = rescan(found.home, found.repo)
  return { output: voice.rescanned(found.repo.name, marks, sessions), code: 0 }
}

/** Links the lines of every linked commit of the Repo that holds `folder` (the cwd by default) to their Turns again. */
function linkAgain(folder: string | undefined, io: Io): Result {
  const found = repoArgument("relink", folder, io)
  if ("code" in found) return found
  return { output: voice.relinked(found.repo.name, relink(found.home, found.repo)), code: 0 }
}

/**
 * Marks a text by hand as secret, personal or client, in the Repo that holds
 * `folder` (the cwd by default). The text `-` stands for stdin, without its last newline.
 */
async function mark([kindName, given, folder]: string[], io: Io): Promise<Result> {
  const kind = KINDS.find((name) => name === kindName)
  const text = kind && given === "-" ? (await readText(io.stdin)).replace(/\r?\n$/, "") : given
  if (!kind || !text?.trim()) return { output: voice.markUsage(), code: 1 }
  const found = repoArgument("mark", folder, io)
  if ("code" in found) return found
  const { places, sessions } = markByHand(found.home, found.repo, { kind, text })
  return { output: voice.marked(found.repo.name, kind, places, sessions), code: 0 }
}

/**
 * Deletes a Session from the store of the Repo that holds the named folder (the
 * cwd by default). Without `--yes`, only asks: the answer is to run it again with it.
 */
function forgetSession(args: string[], io: Io): Result {
  const [session, folder] = args.filter((arg) => arg !== "--yes")
  if (!session) return { output: voice.forgetWhich(), code: 1 }
  const found = repoArgument("forget", folder, io)
  if ("code" in found) return found
  const { home, repo } = found
  if (!hasSession(home, repo, session)) return { output: voice.noSuchSession(session, repo.name), code: 1 }
  if (!args.includes("--yes")) return { output: voice.forgetQuestion(session, repo.name, repo.folder), code: 1 }
  forget(home, repo, session)
  return { output: voice.forgotten(session, repo.name), code: 0 }
}

/** A command's positional arguments and its options, each one of `names` with a text; null when an option is unknown or has no text. */
function parse(args: string[], names: string[]): { positionals: string[]; values: Record<string, string | undefined> } | null {
  // Not strict: a strict parse refuses a Note that starts with a dash, such as a Markdown list.
  const { values, positionals } = parseArgs({ args, strict: false, options: Object.fromEntries(names.map((name) => [name, { type: "string" }])) })
  const texts = Object.entries(values).flatMap(([name, value]) => (names.includes(name) && typeof value === "string" ? [[name, value]] : []))
  return texts.length === Object.keys(values).length ? { positionals, values: Object.fromEntries(texts) } : null
}

/** A Repo, with the HOME its store is under. */
type Found = { home: string; repo: Repo }

/** The Repo that holds `folder` (the cwd by default), with HOME; or the failure `command` shows. */
function repoArgument(command: string, folder: string | undefined, io: Io): Found | Result {
  if (!io.env.HOME) return { output: voice.noHome(), code: 1 }
  const path = resolve(io.cwd, folder ?? ".")
  const repo = findRepo(path)
  if (!repo) return { output: voice.notARepo(command, path), code: 1 }
  return { home: io.env.HOME, repo }
}

/** Says whether the install is whole, and names each problem with its fix. */
function doctor(env: Io["env"]): Result {
  const { settings, commands, recalls, shown } = userConfig(env)
  if (settings.length === 0) return { output: voice.noConfigFolder(), code: 1 }
  const problems = [
    ...settings.flatMap((entry) => problemsIn(entry, shown, hookProblems, voice.brokenLink)),
    ...commands.flatMap((entry) => problemsIn(entry, shown, skillProblems(COMMAND, voice.command), voice.brokenSkillLink)),
    ...recalls.flatMap((entry) => problemsIn(entry, shown, skillProblems(RECALL, voice.recall), voice.brokenSkillLink)),
  ]
  if (env.HOME) problems.push(...storeProblems(env.HOME, shown))
  if (problems.length > 0) return { output: once(problems).join("\n"), code: 1 }
  return { output: voice.wholeInstall(places(settings, shown), places(commands, shown), places(recalls, shown)), code: 0 }
}

/** What `check` finds in a real file. A link is checked through its target, and a broken one is a problem. */
function problemsIn(entry: ConfigEntry, shown: Shown, check: (file: string, shown: Shown) => string[], brokenLink: typeof voice.brokenLink): string[] {
  switch (entry.kind) {
    case "file":
      return check(entry.file, shown)
    case "link":
      return []
    case "broken":
      return [brokenLink(shown(entry.link), shown(entry.target))]
  }
}

function hookProblems(file: string, shown: Shown): string[] {
  const gaps = hookGaps(file)
  if (gaps === null) return [voice.unreadableSettings(shown(file))]
  return [
    ...gaps.missing.map((event) => voice.missingHook(shown(file), event)),
    ...(gaps.untimed ? [voice.untimedHook(shown(file))] : []),
    ...(gaps.retired ? [voice.retiredHook(shown(file))] : []),
  ]
}

/** A file that lacks this version of rocky's skill at `path`, in that skill's words. */
const skillProblems =
  (path: string, said: typeof voice.command) =>
  (file: string, shown: Shown): string[] =>
    hasSkill(file, path) ? [] : [said.missing(shown(file))]

/** Each store's files that cannot be read, or else its drifted index: reindex works only once every file can be read. */
function storeProblems(home: string, shown: Shown): string[] {
  return checkStores(home).flatMap(({ name, store, damaged, damagedCommits, drifted }) => {
    const unreadable = [
      ...damaged.map((folder) => voice.damagedSession(name, shown(folder))),
      ...damagedCommits.map((file) => voice.damagedCommit(name, shown(file))),
    ]
    if (unreadable.length > 0) return unreadable
    return drifted ? [voice.driftedIndex(name, shown(store))] : []
  })
}

/** Each real file in `entries`, with the links to it. */
function places(entries: ConfigEntry[], shown: Shown): { file: string; links: string[] }[] {
  const links = (file: string) => entries.flatMap((entry) => (entry.kind === "link" && entry.file === file ? [shown(entry.link)] : []))
  return entries.flatMap((entry) => (entry.kind === "file" ? [{ file: shown(entry.file), links: links(entry.file) }] : []))
}

/** The user's Claude Code settings, `/rocky record` command and recall skill files, and a way to show a path with HOME as `~`. */
function userConfig(env: Io["env"]): { settings: ConfigEntry[]; commands: ConfigEntry[]; recalls: ConfigEntry[]; shown: Shown } {
  if (!env.HOME) return { settings: [], commands: [], recalls: [], shown: (path) => path }
  const home = realpathSync(env.HOME)
  const shown = (path: string) => {
    const prefix = [home, env.HOME].find((dir) => path.startsWith(`${dir}/`))
    return prefix ? `~${path.slice(prefix.length)}` : path
  }
  const entries = (path: string) => configEntries(home, env.CLAUDE_CONFIG_DIR, path)
  return { settings: entries(SETTINGS), commands: entries(COMMAND), recalls: entries(RECALL), shown }
}
