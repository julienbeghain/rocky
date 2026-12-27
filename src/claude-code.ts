// All knowledge of Claude Code's formats: where its user-level config folders
// are, how hooks sit in their settings.json and rocky's skills in their skills, what a
// hook reads and prints, and how a Transcript is laid out.
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"

import { bringsContent } from "./git-commands.ts"
import { isImage } from "./secrets.ts"
import { isSecretFile, namesSecretFile, printsSecrets } from "./sources.ts"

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

/**
 * The hooks an earlier version of rocky installed and this one removes: the file reminder at PreToolUse.
 * Claude Code keeps the hooks a Session started with, so one begun before `rocky install` still runs it.
 */
const RETIRED_HOOKS = { PreToolUse: "pre-tool-use" } as const

type RetiredEvent = keyof typeof RETIRED_HOOKS

/** True when `event` is the `rocky hook` event of a retired hook, which does nothing. */
export function isRetiredHookEvent(event: string | undefined): boolean {
  return Object.values<string | undefined>(RETIRED_HOOKS).includes(event)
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
export type SessionSource = { session: string; transcript: string }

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
  const [transcript] = projectFolders(home, env.CLAUDE_CONFIG_DIR)
    .map((project) => join(project, `${session}.jsonl`))
    .filter((file) => exists(file, statSync))
    .sort((a, b) => writtenAt(b) - writtenAt(a))
  return transcript ? { session, transcript } : null
}

/**
 * The Sessions whose Transcripts Claude Code still keeps, in any config folder,
 * and wrote to at `since` or later. Each is given once, by the file written last.
 */
export function keptSessions(home: string, configDir: string | undefined, since: string): SessionSource[] {
  const latest = new Map<string, { transcript: string; at: number }>()
  for (const project of projectFolders(home, configDir)) {
    for (const name of readdirSync(project).filter((each) => each.endsWith(".jsonl"))) {
      const session = basename(name, ".jsonl")
      const transcript = join(project, name)
      const at = writtenAt(transcript)
      if (isSessionId(session) && at >= Date.parse(since) && at > (latest.get(session)?.at ?? 0)) latest.set(session, { transcript, at })
    }
  }
  return [...latest].map(([session, { transcript }]) => ({ session, transcript }))
}

/** The folders that hold the Transcripts in each config folder: one for each folder that Sessions started in. */
function projectFolders(home: string, configDir: string | undefined): string[] {
  return [...configFolders(home, configDir)]
    .map((folder) => join(folder, "projects"))
    .filter(isFolder)
    .flatMap((projects) => readdirSync(projects).map((project) => join(projects, project)))
    .filter(isFolder)
}

/** When a file was last written, in milliseconds, or 0 when it is gone. */
const writtenAt = (file: string): number => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0

/** What a SessionStart hook prints to add `context` to the agent's context. */
export function sessionStartContext(context: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } })
}

const hookCommand = (event: HookEvent) => `rocky hook ${ROCKY_HOOKS[event]}`

/**
 * The time limit of the SessionEnd hook, in seconds: the most Claude Code allows. Without
 * one, Claude Code kills it after 1.5 seconds, and a long Session takes more to store.
 */
const SESSION_END_LIMIT = 60

type Hook = { type: string; command: string; timeout?: number }
type HookGroup = { matcher?: string; hooks: Hook[] }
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

/**
 * The file that holds rocky's hooks in a config folder, the one that holds its
 * `/rocky record` command and the one that holds its recall skill. A skill's path
 * in a config folder is also its path in rocky's own repo.
 */
export const SETTINGS = "settings.json"
export const COMMAND = "skills/rocky/SKILL.md"
export const RECALL = "skills/rocky-recall/SKILL.md"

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

/**
 * The hook events a settings file lacks rocky's command for, whether its SessionEnd hook is `untimed`,
 * and whether it still runs a `retired` hook, or null when rocky cannot read the file.
 */
export function hookGaps(file: string): { missing: HookEvent[]; untimed: boolean; retired: boolean } | null {
  const settings = readSettings(file)
  return settings && { missing: lacking(settings), untimed: untimedHooks(settings).length > 0, retired: hasRetired(settings) }
}

const isRetired = (event: RetiredEvent) => (hook: Hook | undefined) => hook?.command === `rocky hook ${RETIRED_HOOKS[event]}`

function hasRetired(settings: Settings): boolean {
  return (Object.keys(RETIRED_HOOKS) as RetiredEvent[]).some((event) => settings.hooks?.[event]?.some((group) => group.hooks.some(isRetired(event))))
}

/** Takes rocky's retired hooks out of the settings, with any group or event left empty; the owner's hooks stay. */
function dropRetired(settings: Settings): void {
  for (const event of Object.keys(RETIRED_HOOKS) as RetiredEvent[]) {
    const groups = settings.hooks?.[event]
    if (!groups) continue
    const kept = groups
      .map((group) => ({ ...group, hooks: group.hooks.filter((hook) => !isRetired(event)(hook)) }))
      .filter((group, index) => group.hooks.length > 0 || groups[index]!.hooks.length === 0)
    if (kept.length > 0) settings.hooks![event] = kept
    else delete settings.hooks![event]
  }
}

/** rocky's SessionEnd hooks that have no time limit. One that the owner set stays. */
function untimedHooks(settings: Settings): Hook[] {
  const hooks = settings.hooks?.SessionEnd?.flatMap((group) => group.hooks) ?? []
  return hooks.filter((hook) => hook?.command === hookCommand("SessionEnd") && hook.timeout === undefined)
}

function lacking(settings: Settings): HookEvent[] {
  const has = (event: HookEvent) =>
    settings.hooks?.[event]?.some((group) => group.hooks.some((hook) => hook?.command === hookCommand(event))) ?? false
  return (Object.keys(ROCKY_HOOKS) as HookEvent[]).filter((event) => !has(event))
}

/**
 * Adds the hooks rocky lacks to a real settings file, and the time limit its SessionEnd hook lacks,
 * and takes out its retired hooks, keeping everything else in it.
 */
export function addHooks(file: string): "added" | "updated" | "unchanged" | "unreadable" {
  const settings = readSettings(file)
  if (settings === null) return "unreadable"
  const missing = lacking(settings)
  const untimed = untimedHooks(settings)
  const retired = hasRetired(settings)
  if (missing.length === 0 && untimed.length === 0 && !retired) return "unchanged"
  for (const hook of untimed) hook.timeout = SESSION_END_LIMIT
  if (retired) dropRetired(settings)
  const hooks = (settings.hooks ??= {})
  for (const event of missing) {
    ;(hooks[event] ??= []).push({ hooks: [{ type: "command", command: hookCommand(event), ...(event === "SessionEnd" ? { timeout: SESSION_END_LIMIT } : {}) }] })
  }
  replaceFile(file, `${JSON.stringify(settings, null, 2)}\n`)
  return missing.length > 0 ? "added" : "updated"
}

/** Writes beside a file and renames, so Claude Code never reads half a file. */
function replaceFile(file: string, content: string): void {
  const temp = `${file}.rocky-${process.pid}`
  const mode = (statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777
  writeFileSync(temp, content, { mode })
  renameSync(temp, file)
}

/**
 * A skill at `path` as this version of rocky ships it: the `/rocky record`
 * command, which Claude Code runs as a slash command, or the recall skill, which the agent calls by itself.
 */
const skillText = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")

/** True when a file holds this version's skill at `path`. */
export function hasSkill(file: string, path: string): boolean {
  return exists(file, statSync) && readFileSync(file, "utf8") === skillText(path)
}

/** Writes the skill at `path` to its real file, over any other version. */
export function addSkill(file: string, path: string): "written" | "unchanged" {
  if (hasSkill(file, path)) return "unchanged"
  mkdirSync(dirname(file), { recursive: true })
  replaceFile(file, skillText(path))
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
  const folder = subagentsOf(event)
  const runs = isFolder(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^agent-[\w-]+\.jsonl$/.test(entry.name))
        .map((entry) => entry.name.slice(0, -".jsonl".length))
        .sort()
    : []
  return [null, ...runs].map((run) => ({ run, lines: completeLines(transcriptOf(event, run)) }))
}

/** Where Claude Code keeps the Transcript file of a Session's main Transcript (`run` null) or of one of its Subagent runs. */
export function transcriptOf(source: SessionSource, run: string | null): string {
  return run === null ? source.transcript : join(subagentsOf(source), `${run}.jsonl`)
}

function subagentsOf({ session, transcript }: SessionSource): string {
  return join(dirname(transcript), session, "subagents")
}

function completeLines(file: string): Buffer {
  const bytes = readFileSync(file)
  return bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1)
}

/** How the base64 of a PNG, JPEG, GIF or WebP starts. */
const MAY_HOLD_PICTURE = /iVBORw0KGgo|\/9j\/|R0lGOD|UklGR/

/** True when `lines` may contain a base64 PNG, JPEG, GIF or WebP picture. */
function hasPotentialPicture(lines: Buffer): boolean {
  return (
    lines.includes("iVBORw0KGgo") ||
    lines.includes("/9j/") ||
    lines.includes("R0lGOD") ||
    lines.includes("UklGR")
  )
}

/**
 * Transcript lines without the pictures that the agent took or opened: those in a tool
 * result, and in Claude Code's own record of it. What `note` says of its size in bytes takes the place
 * of each. The owner's pictures, all else in those lines and every other line stay as they are.
 */
export function withoutAgentPictures(lines: Buffer, note: (bytes: number) => string): Buffer {
  if (!hasPotentialPicture(lines)) return lines
  const before = lines.toString("utf8")
  const after = before.split("\n").map((line) => (MAY_HOLD_PICTURE.test(line) ? withNotes(line, note) : line)).join("\n")
  return after === before ? lines : Buffer.from(after)
}

function withNotes(line: string, note: (bytes: number) => string): string {
  const [entry] = parseLine(line)
  if (!entry) return line
  let found = false
  const noted = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (!isPicture(value)) return value
      found = true
      return note(Buffer.byteLength(value, "base64"))
    }
    if (Array.isArray(value)) return value.map(noted)
    return isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, held]) => [key, noted(held)])) : value
  }
  for (const { id, block } of toolResults(contentOf(entry))) if (!id.startsWith(OWNERS_PICK)) block.content = noted(block.content)
  if ("toolUseResult" in entry) entry.toolUseResult = noted(entry.toolUseResult)
  return found ? JSON.stringify(entry) : line
}

/** Claude Code gives what the owner selected on a page as the result of a call that no agent made, with an id that starts so. */
const OWNERS_PICK = "selectedelements_"

/** True for a whole text that is a picture in base64, and not a PDF. */
const isPicture = (text: string): boolean => isImage(text) && !/^(?:data:[^,]{1,90},)?JVBERi0/.test(text)

/**
 * A tool the agent called in a Turn: when it called it (`at`), when the result
 * came back, or when a background call was over or stopped (`ended`), what it
 * acted on (`input`, such as a file or a command), the files it changed
 * (`edits`), and what it ran, if it ran Bash.
 */
export type ToolCall = {
  id: string
  at: string | null
  ended: string | null
  tool: string
  input: string
  edits: FileEdit[]
  bash: BashRun | null
}

/** A file that a tool call changed, with the lines it `added`, if any. */
export type FileEdit = { file: string; added: string[] }

/**
 * A Bash call's command, the folder it started in, what it printed, and whether it
 * runs in the `background`, where its result comes before its end, with the id of that `task`.
 */
type BashRun = { command: string; cwd: string; output: string; background: boolean; task: string | null }

/**
 * One prompt and the agent's work until it stops: the text it wrote and its tool
 * calls in order (`work`), and its tool calls alone. It is in the main Transcript
 * (`run` null) or in a Subagent run, and takes the `lines` from its first to its last there, from 1.
 */
export type Turn = {
  run: string | null
  turn: number
  at: string | null
  prompt: string
  work: (string | ToolCall)[]
  calls: ToolCall[]
  lines: [number, number]
}

/** What rocky reads from a Session's Transcript files. */
export type Session = { title: string | null; cwd: string | null; started: string | null; ended: string | null; turns: Turn[] }

/**
 * Reads a Session from its Transcript files. A Turn starts at each prompt the
 * owner typed. An edit is an Edit or Write call whose result is not an error, or
 * a file that a Bash call changed. A Subagent run's lines carry no record of a
 * change (`toolUseResult`): the file of an Edit or Write comes from the call's own
 * `file_path`, and nothing says what its Bash calls changed.
 */
export function readSession(files: TranscriptFile[]): Session {
  const session: Session = { title: null, cwd: null, started: null, ended: null, turns: [] }
  const ends: Ends = new Map()
  for (const file of files) session.turns.push(...readTurns(file, session, ends))
  endBackground(session.turns.flatMap((turn) => turn.calls), ends)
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

/** What Claude Code adds to a prompt for the agent: reminders, notices on background work, and what a command the owner ran printed. */
const HARNESS = /<(system-reminder|task-notification|local-command-caveat|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr)>.*?<\/\1>/gs

/** The owner's own words in a prompt: as typed, without what Claude Code adds. */
export function ownersWords(prompt: string): string {
  return typed(prompt.replaceAll(HARNESS, "").trim())
}

/** One Transcript file's Turns. The main file also gives the Session its title, folder and times. */
function readTurns({ run, lines }: TranscriptFile, session: Session, ends: Ends): Turn[] {
  const turns: Turn[] = []
  const waiting: Waiting = new Map()
  // The lines end with a newline, so the text after the last one is no line.
  const texts = lines.toString("utf8").split("\n")
  const lineCount = texts.at(-1) === "" ? texts.length - 1 : texts.length
  const titles: { custom: string | null; ai: string | null } = { custom: null, ai: null }
  for (let i = 0; i < lineCount; i++) {
    const parsed = parseObject(texts[i]!)
    if (!parsed) continue
    if (run === null) noteMainEntry(session, parsed, titles)
    readEntry(parsed, i + 1, run, turns, waiting, ends)
  }
  if (run === null) session.title = titles.custom ?? titles.ai
  for (let i = 0; i < turns.length; i++) turns[i]!.lines[1] = (turns[i + 1]?.lines[0] ?? lineCount + 1) - 1
  return turns
}

function parseObject(raw: string): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function noteMainEntry(session: Session, entry: Record<string, unknown>, titles: { custom: string | null; ai: string | null }): void {
  if (entry.type === "custom-title" && typeof entry.customTitle === "string") titles.custom = entry.customTitle
  else if (entry.type === "ai-title" && typeof entry.aiTitle === "string") titles.ai = entry.aiTitle
  noteSession(session, entry)
}

/**
 * Calls waiting for their result, by tool call id, with the file that an Edit or
 * Write call names and the lines its input adds, and the task a TaskStop call `stops`.
 */
type Waiting = Map<string, WaitingCall>
type WaitingCall = { call: ToolCall; edit: FileEdit | null; stops: string | null }

/** When background work ended, by the id of its tool call or of its task: the first notice that it is over, or the TaskStop call that stopped it. */
type Ends = Map<string, string>

/** The edit tools, with the input that holds the text each one writes. */
const EDIT_TOOLS = new Map([
  ["Edit", "new_string"],
  ["Write", "content"],
])

/** Adds what one Transcript line, at `line` in its file, holds: a prompt that starts a Turn, the agent's text, tool calls, or tool results. */
function readEntry(entry: Record<string, unknown>, line: number, run: string | null, turns: Turn[], waiting: Waiting, ends: Ends): void {
  noteNotices(entry, ends)
  const content = isObject(entry.message) ? entry.message.content : undefined
  if (entry.type === "user" && isPrompt(entry, content)) {
    turns.push({ run, turn: (turns.at(-1)?.turn ?? 0) + 1, at: timestamp(entry), prompt: texts(content).join("\n"), work: [], calls: [], lines: [line, line] })
  } else if (entry.type === "assistant") {
    addWork(entry, content, () => lastTurn(turns, run, entry, line), waiting)
  } else if (entry.type === "user") {
    addResults(content, entry, waiting, ends)
  }
}

/** Adds the agent's text and tool calls in one line to their Turn. A line with neither, such as thinking, starts no Turn. */
function addWork(entry: Record<string, unknown>, content: unknown, turn: () => Turn, waiting: Waiting): void {
  for (const text of texts(content)) turn().work.push(text)
  for (const block of toolUses(content)) addCall(block, turn(), entry, waiting)
}

/** Adds a tool call to its Turn. It then waits for its result. */
function addCall(block: ToolUse, turn: Turn, entry: Record<string, unknown>, waiting: Waiting): void {
  const input = isObject(block.input) ? block.input : {}
  const { command, run_in_background: background, task_id: task } = input
  const cwd = cwdOf(entry)
  const bash = block.name === "Bash" && typeof command === "string" ? { command, cwd, output: "", background: background === true, task: null } : null
  const call: ToolCall = { id: block.id, at: timestamp(entry), ended: null, tool: block.name, input: inputOf(input, cwd), edits: [], bash }
  turn.work.push(call)
  turn.calls.push(call)
  const stops = call.tool === "TaskStop" && typeof task === "string" ? task : null
  waiting.set(call.id, { call, edit: editOf(call.tool, input, cwd), stops })
}

/** The file an Edit or Write call names, and the lines its input adds, or null for any other call. */
function editOf(tool: string, input: Record<string, unknown>, cwd: string): WaitingCall["edit"] {
  const writes = EDIT_TOOLS.get(tool)
  const [file, written] = writes ? [input.file_path, input[writes]] : []
  return typeof file === "string" ? { file: resolve(cwd, file), added: linesOf(typeof written === "string" ? written : "") } : null
}

/** The inputs that name what a tool call acts on, the most telling first. */
const INPUT_NAMES = ["file_path", "notebook_path", "command", "pattern", "url", "query", "skill", "description", "task_id", "prompt"]

/**
 * What a tool call acts on: the first input that names it, else its first text
 * input, else nothing. A path inside the folder the call ran in is given from there.
 */
function inputOf(input: Record<string, unknown>, cwd: string): string {
  const name = firstStringKey(input)
  if (name === undefined) return ""
  const value = input[name] as string
  if (!name.endsWith("_path")) return value
  const inside = relative(cwd, resolve(cwd, value))
  return inside && !/^\.\.(\/|$)/.test(inside) && !isAbsolute(inside) ? inside : value
}

function firstStringKey(input: Record<string, unknown>): string | undefined {
  for (const key of INPUT_NAMES) if (typeof input[key] === "string") return key
  for (const key of Object.keys(input)) if (typeof input[key] === "string") return key
  return undefined
}

/** A text's lines, without the empty one after a last newline. */
function linesOf(text: string): string[] {
  const lines = text.split("\n")
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines
}

/** The Turn under way; the agent's text and tool calls before the first prompt go in a Turn 0 with no prompt. */
function lastTurn(turns: Turn[], run: string | null, entry: Record<string, unknown>, line: number): Turn {
  if (turns.length === 0) turns.push({ run, turn: 0, at: timestamp(entry), prompt: "", work: [], calls: [], lines: [line, line] })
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
function addResults(content: unknown, entry: Record<string, unknown>, waiting: Waiting, ends: Ends): void {
  if (!Array.isArray(content)) return
  for (const block of content.filter(isObject)) {
    const waited = typeof block.tool_use_id === "string" ? waiting.get(block.tool_use_id) : undefined
    if (waited && block.type === "tool_result") addResult(waited, block, entry, ends)
  }
}

/**
 * Ends a call with its result: an Edit or Write call without an error gets its
 * file and the lines it added, and a Bash call the files it changed and what it printed, even when it failed. A background call
 * goes on after its result, unless it failed. A TaskStop call without an error ends the task it names.
 */
function addResult({ call, edit, stops }: WaitingCall, block: Record<string, unknown>, entry: Record<string, unknown>, ends: Ends): void {
  const failed = block.is_error === true
  if (!failed) {
    if (edit) call.edits = [{ file: edit.file, added: patched(call.tool, entry) ?? edit.added }]
    if (stops) noteEnd(ends, stops, timestamp(entry))
  }
  if (call.bash) {
    call.edits = changedBy(call.bash, entry)
    addOutput(call.bash, block.content, entry, failed)
  }
  if (!call.bash?.background) call.ended = timestamp(entry)
}

/**
 * The lines an Edit call added, by its patch record, or null without one, as in a
 * Subagent run: its input then gives them. A Write call adds the whole content it writes.
 */
function patched(tool: string, { toolUseResult }: Record<string, unknown>): string[] | null {
  if (tool !== "Edit" || !isObject(toolUseResult) || !Array.isArray(toolUseResult.structuredPatch)) return null
  return addedIn(toolUseResult.structuredPatch)
}

/** The lines that the hunks of a patch record add. */
function addedIn(hunks: unknown[]): string[] {
  const lines = hunks.flatMap((hunk) => (isObject(hunk) && Array.isArray(hunk.lines) ? hunk.lines : []))
  return lines.flatMap((line) => (typeof line === "string" && line.startsWith("+") ? line.slice(1) : []))
}

/**
 * The files a Bash call changed, by the record Claude Code makes of them: it
 * compares the folder before and after the command. It keeps the lines of a few
 * files, and only the names of the others: the lines of the command itself, such as
 * a script that holds a file's text, then stand for what it added. Content that git
 * brought in, as a pull does, is not the agent's work: such a command changed nothing here.
 */
function changedBy({ command }: BashRun, { toolUseResult, bashEditDiff }: Record<string, unknown>): FileEdit[] {
  // A failed call has its record beside its result, which is then only a text.
  const diff = isObject(toolUseResult) ? toolUseResult.bashEditDiff : bashEditDiff
  if (!isObject(diff) || bringsContent(command)) return []
  const list = (value: unknown) => (Array.isArray(value) ? value : [])
  const named = (files: unknown, added: string[]) => list(files).flatMap((file) => (typeof file === "string" ? [[file, added] as const] : []))
  const patched = list(diff.files).flatMap((file) =>
    isObject(file) && typeof file.filePath === "string" ? [[file.filePath, addedIn(list(file.hunks))] as const] : []
  )
  const edits = new Map([...named(diff.changedFiles, linesOf(command)), ...named(diff.deletedFiles, []), ...patched])
  return [...edits].map(([file, added]) => ({ file, added }))
}

/** Keeps what a Bash call printed, and the task it goes on as in the background, unless it failed. */
function addOutput(bash: BashRun, content: unknown, entry: Record<string, unknown>, failed: boolean): void {
  bash.output = texts(content).join("\n")
  bash.task = failed ? null : taskOf(bash.output, entry)
  bash.background = !failed && (bash.background || bash.task !== null)
}

/**
 * The task a Bash call goes on as in the background, as asked, at its timeout or
 * while it runs, or null. A Subagent run's lines say so only in words.
 */
function taskOf(output: string, { toolUseResult }: Record<string, unknown>): string | null {
  if (isObject(toolUseResult)) return typeof toolUseResult.backgroundTaskId === "string" ? toolUseResult.backgroundTaskId : null
  const [, task = null] = /^Command (?:running in background with ID: |(?:.* )?was moved to the background \(ID: )(\w+)/m.exec(output) ?? []
  return task
}

/** Notes when background work is over, from each notice a line holds. The notice comes up to twice: queued, then given to the agent. */
function noteNotices(entry: Record<string, unknown>, ends: Ends): void {
  for (const notice of noticesIn(entry)) {
    // One with no status only tells of its progress.
    if (!notice.includes("<status>")) continue
    for (const [, id = ""] of notice.matchAll(/<(?:tool-use|task)-id>(.*?)<\/(?:tool-use|task)-id>/g)) noteEnd(ends, id, timestamp(entry))
  }
}

/** Keeps the first time that work ended. */
function noteEnd(ends: Ends, id: string, at: string | null): void {
  const known = ends.get(id)
  if (at && (!known || at < known)) ends.set(id, at)
}

/** Ends each background Bash call at the first notice that it is over, or at the TaskStop call that stopped it, in any of the Session's Transcript files. */
function endBackground(calls: ToolCall[], ends: Ends): void {
  for (const call of calls) {
    if (!call.bash?.background) continue
    const times = [call.id, call.bash.task].flatMap((id) => (id && ends.get(id)) || [])
    call.ended = times.sort()[0] ?? null
  }
}

/** The notices on background work that a line holds. */
function noticesIn(entry: Record<string, unknown>): string[] {
  const list = texts(noticeSource(entry))
  if (list.length === 0) return []
  const out: string[] = []
  for (const text of list) {
    if (!text.includes("<task-notification>")) continue
    const matched = text.match(/<task-notification>.*?<\/task-notification>/gs)
    if (matched) out.push(...matched)
  }
  return out
}

function noticeSource({ type, content, message, attachment }: Record<string, unknown>): unknown {
  if (type === "queue-operation") return content
  if (type === "user") return isObject(message) ? message.content : undefined
  if (type === "attachment") return isObject(attachment) ? attachment.prompt : undefined
  return undefined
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

/** The texts in one Transcript file that came from a secret's source, by the place of their line in the file, from 0. */
export type SecretTexts = Map<number, Set<string>>

/** A tool call, with whether its own input says that its result holds secrets. `reads` names the outputs of other calls that it reads. */
type SourceCall = { isSecret: boolean; reads: string[] }

/**
 * The texts in a Session's Transcript files that hold secrets because of where
 * they came from, whatever they look like: the result of a tool call that prints
 * secrets by design or reads a file that holds them, what it reads of such a call's
 * output, what an agent writes to such a file, what a command the owner ran printed,
 * and a file a prompt names. `files` gives each file's lines. A line can repeat
 * a message, as the record of an API request does, so every message counts.
 */
export function secretTexts(files: string[][]): SecretTexts[] {
  const entries = files.map((lines) => lines.flatMap((line, at) => (MAY_HOLD_SOURCE.test(line) ? parseLine(line).map((entry) => ({ entry, at })) : [])))
  const isSecret = secretCalls(entries.flat().map(({ entry }) => entry))
  return entries.map((inFile) => {
    const found: SecretTexts = new Map()
    let ownersCommand = false
    for (const { entry, at } of inFile) {
      const content = contentOf(entry)
      const said = texts(content)
      const commands = said.flatMap(ownersCommands)
      if (commands.length > 0) ownersCommand = commands.some(printsSecrets)
      const printed = ownersCommand ? said.filter((text) => text.includes("<bash-stdout>")) : []
      const given = [...resultTexts(entry, content, isSecret), ...writtenTexts(content), ...attachedTexts(entry), ...printed]
      if (given.length > 0) found.set(at, new Set(given))
    }
    return found
  })
}

/** The lines worth reading for a source: JSON keeps these names as they are. */
const MAY_HOLD_SOURCE = /"tool_use"|"tool_result"|<bash-|"attachment"/

/** The commands the owner ran in a prompt. Found without a pattern: one over unclosed tags is quadratic. */
function ownersCommands(text: string): string[] {
  return text.split("<bash-input>").slice(1).flatMap((rest) => {
    const end = rest.indexOf("</bash-input>")
    return end === -1 ? [] : [rest.slice(0, end)]
  })
}

/** Tells whether the result of a tool call, by its id, holds secrets. */
function secretCalls(entries: Record<string, unknown>[]): (id: string) => boolean {
  const calls = new Map<string, SourceCall>()
  const writers = new Map<string, Set<string>>()
  for (const entry of entries) {
    const content = contentOf(entry)
    for (const { id, name, input } of toolUses(content)) if (isObject(input)) calls.set(id, sourceCall(name, input))
    for (const { id, block } of toolResults(content)) {
      for (const output of [...texts(block.content).flatMap((text) => [...outputFiles(text), ...outputsSaid(text)]), ...taskIds(entry.toolUseResult)]) {
        writers.set(output, (writers.get(output) ?? new Set()).add(id))
      }
    }
  }
  const known = new Map<string, boolean>()
  const isSecret = (id: string): boolean => {
    const call = calls.get(id)
    if (!call || known.has(id)) return known.get(id) ?? false
    // Set first, so that two calls that name each other's output end.
    known.set(id, call.isSecret)
    // With no call known to write an output, nothing says that it is safe.
    const answer = call.isSecret || call.reads.some((output) => (writers.has(output) ? [...writers.get(output)!].some((writer) => writer !== id && isSecret(writer)) : true))
    known.set(id, answer)
    return answer
  }
  return isSecret
}

function sourceCall(tool: string, input: Record<string, unknown>): SourceCall {
  const { command } = input
  // TaskOutput and BashOutput read an output by its id; TaskStop takes one too, and reads nothing.
  const ids = tool.endsWith("Output") ? [input.task_id, input.bash_id].filter((id) => typeof id === "string") : []
  return {
    isSecret: namesSecretFile(input) || (typeof command === "string" && printsSecrets(command)),
    reads: [...ids, ...[input.file_path, input.path, command].filter((text) => typeof text === "string").flatMap(outputFiles)],
  }
}

/** The ids of the outputs whose files a text names: a background call's, and one Claude Code saved because it was too long. */
const outputFiles = (text: string): string[] => [...text.matchAll(/\/(?:tasks\/([\w-]{1,100})\.output\b|tool-results\/([\w-]{1,100})\.\w)/g)].map((match) => (match[1] ?? match[2])!)

/** The ids of the background calls that a result says it started. */
const outputsSaid = (text: string): string[] => [...text.matchAll(/(?:\bwith |\()ID: ([\w-]{1,100})/g)].map((match) => match[1]!)

/** The ids that Claude Code's own record of a result gives to what goes on in the background. */
function taskIds(record: unknown): string[] {
  return isObject(record) ? [record.backgroundTaskId, record.agentId].filter((id) => typeof id === "string") : []
}

/** The texts of each result that holds secrets, in the message and in Claude Code's own record of it. */
function resultTexts(entry: Record<string, unknown>, content: unknown, isSecret: (id: string) => boolean): string[] {
  const results = toolResults(content).filter(({ id }) => isSecret(id))
  return results.length === 0 ? [] : [...results.map(({ block }) => block.content), entry.toolUseResult].flatMap(stringsIn)
}

/** What an agent writes to a file that holds secrets. */
function writtenTexts(content: unknown): string[] {
  return toolUses(content).flatMap(({ name, input }) => {
    if (!/^(?:Write|(?:Multi|Notebook)?Edit)$/.test(name) || !isObject(input) || !namesSecretFile(input)) return []
    const { file_path: _, ...written } = input
    return stringsIn(written)
  })
}

/** The text of a secret file that Claude Code attached, because a prompt names it or because it changed. */
function attachedTexts({ attachment }: Record<string, unknown>): string[] {
  if (!isObject(attachment) || typeof attachment.filename !== "string" || !isSecretFile(attachment.filename)) return []
  return [attachment.content, attachment.snippet].flatMap(stringsIn)
}

/** Fields that name or label a result and hold nothing of it. */
const LABELS = new Set(["type", "filePath", "persistedOutputPath", "backgroundOutputPath", "backgroundTaskId", "agentId"])

/** Every string with something in it that a value holds, at any depth, but for its labels. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return value.trim() === "" ? [] : [value]
  if (Array.isArray(value)) return value.flatMap(stringsIn)
  return isObject(value) ? Object.entries(value).flatMap(([name, held]) => (LABELS.has(name) ? [] : stringsIn(held))) : []
}

const contentOf = ({ message }: Record<string, unknown>): unknown => (isObject(message) ? message.content : undefined)

function toolResults(content: unknown): { id: string; block: Record<string, unknown> }[] {
  if (!Array.isArray(content)) return []
  return content.filter(isObject).flatMap((block) => (block.type === "tool_result" && typeof block.tool_use_id === "string" ? [{ id: block.tool_use_id, block }] : []))
}
