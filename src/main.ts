import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"

import { addHooks, currentSession, missingHooks, type SettingsEntry, settingsEntries } from "./claude-code.ts"
import { hook } from "./hook.ts"
import { handle } from "./recorder.ts"
import { findRepo, type Repo } from "./repo.ts"
import { type Answer, type ListedSession, pendingSessions, reindex, setAnswer, storedSnapshots } from "./store.ts"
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
    case "reindex":
      return rebuildIndex(arg, io)
    default:
      return { output: voice.usage(command), code: 1 }
  }
}

/** The time, as an ISO string. Tests set it through `ROCKY_NOW`. */
function now(env: Io["env"]): string {
  return env.ROCKY_NOW ?? new Date().toISOString()
}

/** Adds rocky's hooks to every user-level Claude Code settings file in use. */
function install(env: Io["env"]): Result {
  const { entries, shown } = userSettings(env)
  if (entries.length === 0) return { output: voice.noConfigFolder(), code: 1 }
  let code = 0
  const lines = entries.map((entry) => {
    switch (entry.kind) {
      case "file":
        switch (addHooks(entry.file)) {
          case "added":
            return voice.hooksAdded(shown(entry.file))
          case "unchanged":
            return voice.hooksAlreadyThere(shown(entry.file))
          case "unreadable":
            code = 1
            return voice.unreadableSettings(shown(entry.file))
        }
      case "link":
        return voice.handledThroughTarget(shown(entry.link), shown(entry.file))
      case "broken":
        code = 1
        return voice.brokenLink(shown(entry.link), shown(entry.target))
    }
  })
  return { output: lines.join("\n"), code }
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

/** Rebuilds the index of the Repo that holds `folder` (the cwd by default) from its store files. */
function rebuildIndex(folder: string | undefined, io: Io): Result {
  const found = repoArgument("reindex", folder, io)
  if ("code" in found) return found
  return { output: voice.reindexed(found.repo.name, reindex(found.home, found.repo)), code: 0 }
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
  const { entries, shown } = userSettings(env)
  if (entries.length === 0) return { output: voice.noConfigFolder(), code: 1 }
  const problems = entries.flatMap((entry) => {
    switch (entry.kind) {
      case "file": {
        const missing = missingHooks(entry.file)
        if (missing === null) return [voice.unreadableSettings(shown(entry.file))]
        return missing.map((event) => voice.missingHook(shown(entry.file), event))
      }
      case "link":
        return []
      case "broken":
        return [voice.brokenLink(shown(entry.link), shown(entry.target))]
    }
  })
  if (problems.length > 0) return { output: problems.join("\n"), code: 1 }
  const files = entries.flatMap((entry) => (entry.kind === "file" ? [entry.file] : []))
  const links = (file: string) => entries.flatMap((entry) => (entry.kind === "link" && entry.file === file ? [shown(entry.link)] : []))
  return { output: voice.wholeInstall(files.map((file) => ({ file: shown(file), links: links(file) }))), code: 0 }
}

/** The user's Claude Code settings files, and a way to show a path with HOME as `~`. */
function userSettings(env: Io["env"]): { entries: SettingsEntry[]; shown: (path: string) => string } {
  if (!env.HOME) return { entries: [], shown: (path) => path }
  const home = realpathSync(env.HOME)
  const shown = (path: string) => {
    const prefix = [home, env.HOME].find((dir) => path.startsWith(`${dir}/`))
    return prefix ? `~${path.slice(prefix.length)}` : path
  }
  return { entries: settingsEntries(home, env.CLAUDE_CONFIG_DIR), shown }
}
