// All knowledge of Claude Code's formats: where its user-level config folders
// are, how hooks sit in their settings.json and a command in their skills, what a
// hook reads and prints, and how a Transcript is laid out.
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"

/** The Claude Code hook events rocky listens to, and the `rocky hook` event each one runs. */
const ROCKY_HOOKS = {
  SessionStart: "session-start",
  Stop: "stop",
  PreCompact: "pre-compact",
  SessionEnd: "session-end",
} as const

type HookEvent = keyof typeof ROCKY_HOOKS
type RockyHookEvent = (typeof ROCKY_HOOKS)[HookEvent]

/** True when `event` is one `rocky hook` handles. */
export function isRockyHookEvent(event: string | undefined): event is RockyHookEvent {
  return Object.values<string | undefined>(ROCKY_HOOKS).includes(event)
}

/** The folder a hook payload says its Session runs in, or null when it names none. */
export function payloadCwd(payload: Record<string, unknown>): string | null {
  return typeof payload.cwd === "string" ? payload.cwd : null
}

/**
 * A turn end (Stop), a compaction about to start (PreCompact) or a session end
 * (SessionEnd), with the Session's id, the path of its Transcript and the folder it runs in.
 */
export type SessionEvent = { kind: "turn-end" | "pre-compact" | "session-end"; cwd: string | null } & SessionSource

/** A Session's id, and where Claude Code keeps its Transcript. */
type SessionSource = { session: string; transcript: string }

/**
 * The rocky event a Stop, PreCompact or SessionEnd payload stands for, or null
 * when the payload lacks a session id and a Transcript path that belong together.
 * The id becomes a folder name in the store, so it must be a plain name.
 */
export function sessionEvent(event: Exclude<RockyHookEvent, "session-start">, payload: Record<string, unknown>): SessionEvent | null {
  const { session_id: session, transcript_path: transcript } = payload
  if (!isSessionId(session)) return null
  if (typeof transcript !== "string" || !isAbsolute(transcript) || basename(transcript) !== `${session}.jsonl`) return null
  return { kind: event === "stop" ? "turn-end" : event, cwd: payloadCwd(payload), session, transcript }
}

function isSessionId(id: unknown): id is string {
  return typeof id === "string" && /^[\w-]+$/.test(id)
}

/**
 * The Session whose agent runs rocky, with its Transcript, or null when no agent
 * does. Claude Code gives the id to the commands its agent runs, and not the
 * Transcript's path, so this looks in each config folder, and takes the file
 * written last when a resumed Session left several.
 */
export function currentSession(home: string, env: Record<string, string | undefined>): SessionSource | null {
  const session = env.CLAUDE_CODE_SESSION_ID
  if (!isSessionId(session)) return null
  const [transcript] = [...configFolders(home, env.CLAUDE_CONFIG_DIR)]
    .map((folder) => join(folder, "projects"))
    .filter(isFolder)
    .flatMap((projects) => readdirSync(projects).map((project) => join(projects, project, `${session}.jsonl`)))
    .filter((file) => exists(file, statSync))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return transcript ? { session, transcript } : null
}

/** What a SessionStart hook prints to add `context` to the agent's context. */
export function sessionStartContext(context: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } })
}

const hookCommand = (event: HookEvent) => `rocky hook ${ROCKY_HOOKS[event]}`

type HookGroup = { matcher?: string; hooks: { type: string; command: string }[] }
type Settings = { hooks?: Record<string, HookGroup[]> } & Record<string, unknown>

/**
 * One file of a config folder, seen through any symlink: the real `file` rocky
 * writes, a `link` to a file listed before it, or a `broken` link on its path.
 */
export type ConfigEntry =
  | { kind: "file"; file: string }
  | { kind: "link"; link: string; file: string }
  | ({ kind: "broken" } & BrokenLink)

type BrokenLink = { link: string; target: string }

/**
 * The user-level Claude Code config folders in use: `~/.claude`, the folder
 * `CLAUDE_CONFIG_DIR` names, and each `~/.claude-*` folder that holds a
 * settings.json (such as `~/.claude-work`, used through an alias). A repo's own
 * `.claude/` is never one of them.
 */
function configFolders(home: string, configDir: string | undefined): Set<string> {
  const named = [join(home, ".claude"), ...(configDir ? [resolve(home, configDir)] : [])]
    .filter(isFolder)
    .map((folder) => realpathSync(folder))
  const others = readdirSync(home)
    .filter((name) => name.startsWith(".claude-"))
    .map((name) => join(home, name))
    .filter((folder) => isFolder(folder) && exists(join(folder, "settings.json")))
  return new Set([...named, ...others])
}

/** The file that holds rocky's hooks in a config folder, and the one that holds its `/rocky record` command. */
export const SETTINGS = "settings.json"
export const COMMAND = "skills/rocky/SKILL.md"

/**
 * The file at `path` in each config folder in use. Those that resolve to the same
 * real file are listed once, as a file, then as links. `home` must be a real path,
 * so that only a real symlink reads as a link.
 */
export function configEntries(home: string, configDir: string | undefined, path: string): ConfigEntry[] {
  const files: ConfigEntry[] = []
  const links: ConfigEntry[] = []
  const broken: ConfigEntry[] = []
  const seen = new Set<string>()
  for (const folder of configFolders(home, configDir)) {
    const link = join(folder, path)
    const file = realFile(link)
    if (typeof file !== "string") {
      broken.push({ kind: "broken", ...file })
      continue
    }
    if (!seen.has(file)) files.push({ kind: "file", file })
    seen.add(file)
    if (file !== link) links.push({ kind: "link", link, file })
  }
  return [...files, ...links, ...broken]
}

/** The real path of a file, whether or not it and its folders exist yet; or the broken symlink on its path. */
function realFile(path: string): string | BrokenLink {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat === undefined) {
    const folder = realFile(dirname(path))
    return typeof folder === "string" ? join(folder, basename(path)) : folder
  }
  if (stat.isSymbolicLink() && !exists(path, statSync)) return { link: path, target: resolve(dirname(path), readlinkSync(path)) }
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
  replaceFile(file, `${JSON.stringify(settings, null, 2)}\n`)
  return "added"
}

/** Writes beside a file and renames, so Claude Code never reads half a file. */
function replaceFile(file: string, content: string): void {
  const temp = `${file}.rocky-${process.pid}`
  const mode = (statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777
  writeFileSync(temp, content, { mode })
  renameSync(temp, file)
}

/** The `/rocky record` command as this version of rocky ships it: a skill, which Claude Code runs as a slash command. */
const commandText = () => readFileSync(new URL(`../${COMMAND}`, import.meta.url), "utf8")

/** True when a file holds this version's `/rocky record` command. */
export function hasCommand(file: string): boolean {
  return exists(file, statSync) && readFileSync(file, "utf8") === commandText()
}

/** Writes the `/rocky record` command to its real file, over any other version. */
export function addCommand(file: string): "written" | "unchanged" {
  if (hasCommand(file)) return "unchanged"
  mkdirSync(dirname(file), { recursive: true })
  replaceFile(file, commandText())
  return "written"
}

/**
 * One file of a Session's Transcript: the main one (`run` null) or a Subagent
 * run's (`run` its `agent-<id>` name). `lines` holds the complete lines only,
 * byte for byte: a last line Claude Code is still writing waits for the next read.
 */
export type TranscriptFile = { run: string | null; lines: Buffer }

/** A Session's Transcript files: the main one, then each Subagent run in `<session>/subagents/`. */
export function transcriptFiles(event: SessionSource): TranscriptFile[] {
  const folder = join(dirname(event.transcript), event.session, "subagents")
  const runs = isFolder(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^agent-[\w-]+\.jsonl$/.test(entry.name))
        .map((entry) => entry.name)
        .sort()
    : []
  return [
    { run: null, lines: completeLines(event.transcript) },
    ...runs.map((name) => ({ run: name.slice(0, -".jsonl".length), lines: completeLines(join(folder, name)) })),
  ]
}

function completeLines(file: string): Buffer {
  const bytes = readFileSync(file)
  return bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1)
}

/**
 * A tool the agent called in a Turn: when it called it (`at`), when the result
 * came back, or the notice that a background call is over (`ended`), the file it
 * edited, if it edited one, and what it ran, if it ran Bash.
 */
export type ToolCall = { id: string; at: string | null; ended: string | null; tool: string; file: string | null; bash: BashRun | null }

/** A Bash call's command, the folder it started in, what it printed, and whether it runs in the `background`, where its result comes before its end. */
type BashRun = { command: string; cwd: string; output: string; background: boolean }

/**
 * One prompt and the agent's work until it stops, with the text it wrote (`said`)
 * and its tool calls: in the main Transcript (`run` null) or in a Subagent run.
 */
type Turn = { run: string | null; turn: number; at: string | null; prompt: string; said: string[]; calls: ToolCall[] }

/** What rocky reads from a Session's Transcript files. */
export type Session = { title: string | null; cwd: string | null; started: string | null; ended: string | null; turns: Turn[] }

/**
 * Reads a Session from its Transcript files. A Turn starts at each prompt the
 * owner typed. An edit is an Edit or Write call whose result is not an error:
 * a Subagent run's lines carry no patch record (`toolUseResult`), so the file
 * comes from the call's own `file_path`.
 */
export function readSession(files: TranscriptFile[]): Session {
  const session: Session = { title: null, cwd: null, started: null, ended: null, turns: [] }
  for (const file of files) session.turns.push(...readTurns(file, session))
  return session
}

/** How a Session opened: the folder and time it started, and its first prompt. */
export type Opening = { folder: string; started: string; prompt: string }

/** How a Session opened, or null before its first prompt. */
export function openingOf({ cwd, started, turns }: Session): Opening | null {
  const first = turns.find((turn) => turn.run === null && turn.prompt !== "")
  return cwd && started && first ? { folder: cwd, started, prompt: typed(first.prompt) } : null
}

/** A prompt as the owner typed it: Claude Code wraps a slash command and its arguments in tags. */
export function typed(prompt: string): string {
  const [, command] = /<command-name>(.*?)<\/command-name>/s.exec(prompt) ?? []
  const [, args] = /<command-args>(.*?)<\/command-args>/s.exec(prompt) ?? []
  return command && /^<command-(name|message)>/.test(prompt) ? `${command} ${args ?? ""}`.trim() : prompt
}

/** One Transcript file's Turns. The main file also gives the Session its title, folder and times. */
function readTurns({ run, lines }: TranscriptFile, session: Session): Turn[] {
  const turns: Turn[] = []
  const waiting: Waiting = new Map()
  const entries = lines.toString("utf8").split("\n").flatMap(parseLine)
  if (run === null) session.title = titleOf(entries)
  for (const entry of entries) {
    if (run === null) noteSession(session, entry)
    readEntry(entry, run, turns, waiting)
  }
  return turns
}

/** The last title the owner gave a Session, else the last one Claude Code made, or null when it has none. */
function titleOf(entries: Record<string, unknown>[]): string | null {
  const last = (type: string) => entries.findLast((entry) => entry.type === type)
  const title = last("custom-title")?.customTitle ?? last("ai-title")?.aiTitle
  return typeof title === "string" ? title : null
}

/** Calls waiting for their result, by tool call id, with the file that an Edit or Write call names. */
type Waiting = Map<string, WaitingCall>
type WaitingCall = { call: ToolCall; file: string | null }

const EDIT_TOOLS = new Set(["Edit", "Write"])

/** Adds what one Transcript line holds: a prompt that starts a Turn, the agent's text, tool calls, or tool results. */
function readEntry(entry: Record<string, unknown>, run: string | null, turns: Turn[], waiting: Waiting): void {
  endBackground(entry, waiting)
  const content = isObject(entry.message) ? entry.message.content : undefined
  if (entry.type === "user" && isPrompt(entry, content)) {
    turns.push({ run, turn: (turns.at(-1)?.turn ?? 0) + 1, at: timestamp(entry), prompt: texts(content).join("\n"), said: [], calls: [] })
  } else if (entry.type === "assistant") {
    addWork(entry, content, () => lastTurn(turns, run, entry), waiting)
  } else if (entry.type === "user") {
    addResults(content, entry, waiting)
  }
}

/** Adds the agent's text and tool calls in one line to their Turn. A line with neither, such as thinking, starts no Turn. */
function addWork(entry: Record<string, unknown>, content: unknown, turn: () => Turn, waiting: Waiting): void {
  for (const text of texts(content)) turn().said.push(text)
  for (const block of toolUses(content)) addCall(block, turn(), entry, waiting)
}

/** Adds a tool call to its Turn. It then waits for its result. */
function addCall(block: ToolUse, turn: Turn, entry: Record<string, unknown>, waiting: Waiting): void {
  const { file_path: file, command, run_in_background: background } = isObject(block.input) ? block.input : {}
  const cwd = cwdOf(entry)
  const bash = block.name === "Bash" && typeof command === "string" ? { command, cwd, output: "", background: background === true } : null
  const call: ToolCall = { id: block.id, at: timestamp(entry), ended: null, tool: block.name, file: null, bash }
  turn.calls.push(call)
  waiting.set(call.id, { call, file: EDIT_TOOLS.has(call.tool) && typeof file === "string" ? resolve(cwd, file) : null })
}

/** The Turn under way; the agent's text and tool calls before the first prompt go in a Turn 0 with no prompt. */
function lastTurn(turns: Turn[], run: string | null, entry: Record<string, unknown>): Turn {
  if (turns.length === 0) turns.push({ run, turn: 0, at: timestamp(entry), prompt: "", said: [], calls: [] })
  return turns.at(-1)!
}

function timestamp(entry: Record<string, unknown>): string | null {
  return typeof entry.timestamp === "string" ? entry.timestamp : null
}

function noteSession(session: Session, entry: Record<string, unknown>): void {
  const at = timestamp(entry)
  if (at) {
    session.started ??= at
    session.ended = at
  }
  if (typeof entry.cwd === "string") session.cwd ??= entry.cwd
}

function cwdOf(entry: Record<string, unknown>): string {
  return typeof entry.cwd === "string" ? entry.cwd : "/"
}

type ToolUse = Record<string, unknown> & { id: string; name: string }

function toolUses(content: unknown): ToolUse[] {
  if (!Array.isArray(content)) return []
  return content.filter(
    (block): block is ToolUse =>
      isObject(block) && block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string"
  )
}

/** Ends each call whose result came back. */
function addResults(content: unknown, entry: Record<string, unknown>, waiting: Waiting): void {
  if (!Array.isArray(content)) return
  for (const block of content.filter(isObject)) {
    const waited = typeof block.tool_use_id === "string" ? waiting.get(block.tool_use_id) : undefined
    if (waited && block.type === "tool_result") addResult(waited, block, entry)
  }
}

/**
 * Ends a call with its result: an Edit or Write call without an error gets its
 * file, and a Bash call what it printed, even when it failed. A background call
 * goes on after its result, unless it failed.
 */
function addResult({ call, file }: WaitingCall, block: Record<string, unknown>, entry: Record<string, unknown>): void {
  const { bash } = call
  const failed = block.is_error === true
  if (!failed) call.file = file
  if (bash) {
    bash.output = texts(block.content).join("\n")
    bash.background = !failed && (bash.background || wasMoved(bash.output, entry))
  }
  if (!bash?.background) call.ended = timestamp(entry)
}

/** True for the result of a Bash call that went on in the background, such as at its timeout. A Subagent run's lines say so only in words. */
function wasMoved(output: string, { toolUseResult }: Record<string, unknown>): boolean {
  return (isObject(toolUseResult) && typeof toolUseResult.backgroundTaskId === "string") || /^Command .* was moved to the background \(ID: /m.test(output)
}

/** Ends each background call that a line says is over. The notice comes up to twice: queued, then given to the agent. */
function endBackground(entry: Record<string, unknown>, waiting: Waiting): void {
  for (const notice of noticesIn(entry)) {
    const [, id = ""] = /<tool-use-id>(.*?)<\/tool-use-id>/.exec(notice) ?? []
    const call = waiting.get(id)?.call
    // One with no status only tells of its progress.
    if (call?.bash?.background && notice.includes("<status>")) call.ended ??= timestamp(entry)
  }
}

/** The notices on background work that a line holds. */
function noticesIn({ type, content, message, attachment }: Record<string, unknown>): string[] {
  const said = { "queue-operation": content, user: isObject(message) && message.content, attachment: isObject(attachment) && attachment.prompt }
  return texts(said[type as keyof typeof said]).flatMap((text) => text.match(/<task-notification>.*?<\/task-notification>/gs) ?? [])
}

/** A Transcript line as an object, or none when it is empty or not a JSON object. */
function parseLine(line: string): Record<string, unknown>[] {
  try {
    const entry: unknown = JSON.parse(line)
    return isObject(entry) ? [entry] : []
  } catch {
    return []
  }
}

/** True for a prompt the owner typed: not a tool result, a meta line or a compaction summary. */
function isPrompt(entry: Record<string, unknown>, content: unknown): boolean {
  if (entry.isMeta || entry.isCompactSummary) return false
  return typeof content === "string" || (Array.isArray(content) && !content.some((block) => isObject(block) && block.type === "tool_result"))
}

/** The texts in a message or a tool result: not its thinking, tool calls or tool results. */
function texts(content: unknown): string[] {
  if (typeof content === "string") return [content]
  if (!Array.isArray(content)) return []
  return content.flatMap((block) => (isObject(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []))
}
