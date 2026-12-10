import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { text as readText } from "node:stream/consumers"
import { parseArgs } from "node:util"

import {
  addCommand,
  addHooks,
  COMMAND,
  type ConfigEntry,
  configEntries,
  currentSession,
  hasCommand,
  missingHooks,
  SETTINGS,
} from "./claude-code.ts"
import { hook } from "./hook.ts"
import { KINDS } from "./marks.ts"
import { handle, markByHand, rescan } from "./recorder.ts"
import { commitNamed, findRepo, type Repo } from "./repo.ts"
import {
  type Answer,
  checkStores,
  forget,
  hasSession,
  linkedCommit,
  linkedSha,
  type ListedSession,
  pendingSessions,
  reindex,
  search,
  setAnswer,
  storedSnapshots,
} from "./store.ts"
import { voice } from "./voice.ts"

type Io = {
  stdin: AsyncIterable<string | Uint8Array>
  env: Record<string, string | undefined>
  cwd: string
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
    case "log":
    case "petrova":
      return log(arg, io)
    case "show":
      return show(arg, argv[2], io)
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
    default:
      return { output: voice.usage(command), code: 1 }
  }
}

/** The time, as an ISO string. Tests set it through `ROCKY_NOW`. */
function now(env: Io["env"]): string {
  return env.ROCKY_NOW ?? new Date().toISOString()
}

/** Adds rocky's hooks and its `/rocky record` command to every user-level Claude Code config folder in use. */
function install(env: Io["env"]): Result {
  const { settings, commands, shown } = userConfig(env)
  if (settings.length === 0) return { output: voice.noConfigFolder(), code: 1 }
  const steps = [
    ...settings.map((entry) => installIn(entry, shown, installHooks, voice.brokenLink)),
    ...commands.map((entry) => installIn(entry, shown, installCommand, voice.brokenSkillLink)),
  ]
  return { output: steps.map(({ output }) => output).join("\n"), code: Math.max(...steps.map(({ code }) => code)) }
}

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
    case "unchanged":
      return { output: voice.hooksAlreadyThere(shown(file)), code: 0 }
    case "unreadable":
      return { output: voice.unreadableSettings(shown(file)), code: 1 }
  }
}

function installCommand(file: string, shown: Shown): Result {
  const line = addCommand(file) === "written" ? voice.commandWritten : voice.commandAlreadyThere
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

/**
 * Lists the unrecorded Sessions from the last 30 days of the Repo that holds the
 * folder named (the cwd by default), or records the one `--record` picks.
 */
function pending(args: string[], io: Io): Result {
  const options = parse(args, ["record"])
  if (!options || options.positionals.length > 1) return { output: voice.pendingUsage(), code: 1 }
  const found = repoArgument("pending", options.positionals[0], io)
  if ("code" in found) return found
  const since = new Date(Date.parse(now(io.env)) - PENDING_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const sessions = pendingSessions(found.home, found.repo, since)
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

/** Lists the Snapshots of the Repo that holds `folder` (the cwd by default), in time order, with their Notes. */
function log(folder: string | undefined, io: Io): Result {
  const found = repoArgument("log", folder, io)
  if ("code" in found) return found
  const snapshots = storedSnapshots(found.home, found.repo)
  return { output: snapshots.length > 0 ? snapshots.map(voice.snapshotEntry).join("\n") : voice.noSnapshots(found.repo.name), code: 0 }
}

/** Lists the Sessions behind a commit of the Repo that holds `folder` (the cwd by default), with their Snapshots and Notes. */
function show(name: string | undefined, folder: string | undefined, io: Io): Result {
  if (!name) return { output: voice.showWhich(), code: 1 }
  const found = repoArgument("show", folder, io)
  if ("code" in found) return found
  const { home, repo } = found
  const sha = commitNamed(repo.folder, name) ?? linkedSha(home, repo, name)
  if (!sha) return { output: voice.noSuchCommit(name, repo.name), code: 1 }
  const commit = linkedCommit(home, repo, sha)
  if (!commit) return { output: voice.noSessionBehind(sha, repo.name), code: 0 }
  const snapshots = storedSnapshots(home, repo)
  const sessions = commit.sessions.map((id) => ({ id, snapshots: snapshots.filter(({ session }) => session === id) }))
  return { output: voice.behindCommit(sha, repo.name, sessions), code: 0 }
}

const SEARCH_HITS = 20

/** Lists the 20 best matches for a text among the Sessions, Turns and Notes of the Repo that holds `--repo` (the cwd by default). */
function searchRepo(args: string[], io: Io): Result {
  const options = parse(args, ["repo"])
  const text = options?.positionals.join(" ").trim()
  if (!options || !text) return { output: voice.searchUsage(), code: 1 }
  const found = repoArgument("search", options.values.repo, io)
  if ("code" in found) return found
  // One more than shown, to know whether there are more.
  const hits = search(found.home, found.repo, text, SEARCH_HITS + 1)
  if (hits.length === 0) return { output: voice.noHits(text, found.repo.name), code: 0 }
  const more = hits.length > SEARCH_HITS ? [voice.moreHits(SEARCH_HITS)] : []
  return { output: [...hits.slice(0, SEARCH_HITS).map(voice.hit), ...more].join("\n"), code: 0 }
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

/** The Repo that holds `folder` (the cwd by default), with HOME; or the failure `command` shows. */
function repoArgument(command: string, folder: string | undefined, io: Io): { home: string; repo: Repo } | Result {
  if (!io.env.HOME) return { output: voice.noHome(), code: 1 }
  const path = resolve(io.cwd, folder ?? ".")
  const repo = findRepo(path)
  if (!repo) return { output: voice.notARepo(command, path), code: 1 }
  return { home: io.env.HOME, repo }
}

/** Says whether the install is whole, and names each problem with its fix. */
function doctor(env: Io["env"]): Result {
  const { settings, commands, shown } = userConfig(env)
  if (settings.length === 0) return { output: voice.noConfigFolder(), code: 1 }
  const problems = [
    ...settings.flatMap((entry) => problemsIn(entry, shown, hookProblems, voice.brokenLink)),
    ...commands.flatMap((entry) => problemsIn(entry, shown, commandProblems, voice.brokenSkillLink)),
  ]
  if (env.HOME) problems.push(...storeProblems(env.HOME, shown))
  if (problems.length > 0) return { output: problems.join("\n"), code: 1 }
  return { output: voice.wholeInstall(places(settings, shown), places(commands, shown)), code: 0 }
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
  const missing = missingHooks(file)
  if (missing === null) return [voice.unreadableSettings(shown(file))]
  return missing.map((event) => voice.missingHook(shown(file), event))
}

function commandProblems(file: string, shown: Shown): string[] {
  return hasCommand(file) ? [] : [voice.missingCommand(shown(file))]
}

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

/** The user's Claude Code settings and `/rocky record` command files, and a way to show a path with HOME as `~`. */
function userConfig(env: Io["env"]): { settings: ConfigEntry[]; commands: ConfigEntry[]; shown: Shown } {
  if (!env.HOME) return { settings: [], commands: [], shown: (path) => path }
  const home = realpathSync(env.HOME)
  const shown = (path: string) => {
    const prefix = [home, env.HOME].find((dir) => path.startsWith(`${dir}/`))
    return prefix ? `~${path.slice(prefix.length)}` : path
  }
  const entries = (path: string) => configEntries(home, env.CLAUDE_CONFIG_DIR, path)
  return { settings: entries(SETTINGS), commands: entries(COMMAND), shown }
}
