// All knowledge of Claude Code's formats: where its user-level config folders
// are, how hooks sit in their settings.json, and what a hook reads and prints.
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

/** The Claude Code hook events rocky listens to, and the `rocky hook` event each one runs. */
const ROCKY_HOOKS = {
  SessionStart: "session-start",
  Stop: "stop",
  PreCompact: "pre-compact",
  SessionEnd: "session-end",
} as const

type HookEvent = keyof typeof ROCKY_HOOKS

/** True when `event` is one `rocky hook` handles. */
export function isRockyHookEvent(event: string | undefined): event is string {
  return Object.values<string | undefined>(ROCKY_HOOKS).includes(event)
}

/** The folder a hook payload says its Session runs in, or null when it names none. */
export function payloadCwd(payload: Record<string, unknown>): string | null {
  return typeof payload.cwd === "string" ? payload.cwd : null
}

/** What a SessionStart hook prints to add `context` to the agent's context. */
export function sessionStartContext(context: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } })
}

const hookCommand = (event: HookEvent) => `rocky hook ${ROCKY_HOOKS[event]}`

type HookGroup = { matcher?: string; hooks: { type: string; command: string }[] }
type Settings = { hooks?: Record<string, HookGroup[]> } & Record<string, unknown>

/**
 * A config folder's settings.json, seen through any symlink: the real `file`
 * rocky writes, a `link` to a file listed before it, or a `broken` link.
 */
export type SettingsEntry =
  | { kind: "file"; file: string }
  | { kind: "link"; link: string; file: string }
  | { kind: "broken"; link: string; target: string }

/**
 * The settings files of the user-level Claude Code config folders in use:
 * `~/.claude`, the folder `CLAUDE_CONFIG_DIR` names, and each `~/.claude-*`
 * folder that holds a settings.json (such as `~/.claude-work`, used through an
 * alias). A repo's own `.claude/` is never one of them. Settings files that
 * resolve to the same real file are listed once, as a file, then as links.
 * `home` must be a real path, so that only a real symlink reads as a link.
 */
export function settingsEntries(home: string, configDir: string | undefined): SettingsEntry[] {
  const named = [join(home, ".claude"), ...(configDir ? [resolve(home, configDir)] : [])]
    .filter(isFolder)
    .map((folder) => realpathSync(folder))
  const others = readdirSync(home)
    .filter((name) => name.startsWith(".claude-"))
    .map((name) => join(home, name))
    .filter((folder) => isFolder(folder) && exists(join(folder, "settings.json")))

  const files: SettingsEntry[] = []
  const links: SettingsEntry[] = []
  const broken: SettingsEntry[] = []
  const seen = new Set<string>()
  for (const folder of new Set([...named, ...others])) {
    const path = join(folder, "settings.json")
    const file = realFile(path)
    if (file === null) {
      broken.push({ kind: "broken", link: path, target: resolve(folder, readlinkSync(path)) })
      continue
    }
    if (!seen.has(file)) files.push({ kind: "file", file })
    seen.add(file)
    if (file !== path) links.push({ kind: "link", link: path, file })
  }
  return [...files, ...links, ...broken]
}

/** The real path of a settings file, whether or not it exists yet; null for a broken symlink. */
function realFile(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat === undefined) return join(realpathSync(dirname(path)), "settings.json")
  if (stat.isSymbolicLink() && !exists(path, statSync)) return null
  return realpathSync(path)
}

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false
}

/** True when `path` exists; with lstat, a symlink whose target is gone exists too. */
function exists(path: string, stat = lstatSync): boolean {
  return stat(path, { throwIfNoEntry: false }) !== undefined
}

/** A settings file's content, `{}` when it does not exist yet, or null when it is not settings rocky can read. */
function readSettings(file: string): Settings | null {
  if (!exists(file, statSync)) return {}
  let settings: unknown
  try {
    settings = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
  if (!isObject(settings)) return null
  if (settings.hooks === undefined) return settings
  const hooks = settings.hooks
  const readable =
    isObject(hooks) &&
    Object.values(hooks).every(
      (groups) => Array.isArray(groups) && groups.every((group) => isObject(group) && Array.isArray(group.hooks))
    )
  return readable ? (settings as Settings) : null
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The hook events a settings file lacks rocky's command for, or null when rocky cannot read the file. */
export function missingHooks(file: string): HookEvent[] | null {
  const settings = readSettings(file)
  return settings && lacking(settings)
}

function lacking(settings: Settings): HookEvent[] {
  const has = (event: HookEvent) =>
    settings.hooks?.[event]?.some((group) => group.hooks.some((hook) => hook?.command === hookCommand(event))) ?? false
  return (Object.keys(ROCKY_HOOKS) as HookEvent[]).filter((event) => !has(event))
}

/** Adds the hooks rocky lacks to a real settings file, keeping everything else in it. */
export function addHooks(file: string): "added" | "unchanged" | "unreadable" {
  const settings = readSettings(file)
  if (settings === null) return "unreadable"
  const missing = lacking(settings)
  if (missing.length === 0) return "unchanged"
  const hooks = (settings.hooks ??= {})
  for (const event of missing) {
    ;(hooks[event] ??= []).push({ hooks: [{ type: "command", command: hookCommand(event) }] })
  }
  // Write beside the file and rename, so Claude Code never reads half a file.
  const temp = `${file}.rocky-${process.pid}`
  const mode = (statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode })
  renameSync(temp, file)
  return "added"
}
