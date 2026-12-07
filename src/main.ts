import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { text as readText } from "node:stream/consumers"

import { addHooks, missingHooks, type SettingsEntry, settingsEntries } from "./claude-code.ts"
import { hook } from "./hook.ts"
import { KINDS } from "./marks.ts"
import { markByHand, rescan } from "./recorder.ts"
import { findRepo, type Repo } from "./repo.ts"
import { type Answer, reindex, setAnswer } from "./store.ts"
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
      return { output: await hook(arg, io.stdin, io.env.HOME), code: 0 }
    case "install":
      return install(io.env)
    case "doctor":
      return doctor(io.env)
    case "watch":
    case "ignore":
      return answerQuestion(command, arg, io)
    case "reindex":
      return rebuildIndex(arg, io)
    case "mark":
      return mark(argv.slice(1), io)
    case "rescan":
      return scanAgain(arg, io)
    default:
      return { output: voice.usage(command), code: 1 }
  }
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
