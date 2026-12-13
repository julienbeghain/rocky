import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { type Clock, gitEnv, tick } from "./clock.ts"

const FIXTURES = fileURLToPath(new URL("./fixtures/claude-code/", import.meta.url))
const FIXTURE_SESSION = "00000000-0000-4000-8000-000000000001"

/**
 * The Session trimmed from real Transcripts in `fixtures/claude-code/`, written
 * where Claude Code keeps it under HOME, with each placeholder path replaced by
 * a folder: `repo` for the session's own Edit and Write, `subagent` for its
 * Subagent run's, `failed` for an Edit that failed and `read` for a Read.
 */
export function fixtureSession(home: string, folders: Record<"repo" | "subagent" | "failed" | "read", string>) {
  const fill = (text: string) =>
    Object.entries(folders).reduce((filled, [role, folder]) => filled.replaceAll(`__${role.toUpperCase()}__`, folder), text)
  const copy = (from: string, to: string) => {
    mkdirSync(dirname(to), { recursive: true })
    writeFileSync(to, fill(readFileSync(join(FIXTURES, from), "utf8")))
    return to
  }
  const path = copy(`${FIXTURE_SESSION}.jsonl`, join(home, ".claude/projects/fixture", `${FIXTURE_SESSION}.jsonl`))
  const run = `${FIXTURE_SESSION}/subagents/agent-afixture00000001.jsonl`
  return {
    id: FIXTURE_SESSION,
    path,
    subagent: copy(run, join(dirname(path), run)),
    /** The Stop or SessionEnd payload Claude Code sends for this Session. */
    payload: (event: "stop" | "session-end") => fill(readFileSync(join(FIXTURES, `${event}.json`), "utf8")).replaceAll("__TRANSCRIPT__", path),
  }
}

/**
 * A Claude Code Transcript that a test writes line by line under HOME, where
 * Claude Code keeps it: `~/.claude/projects/<cwd>/<session>.jsonl`, with each
 * Subagent run in `<session>/subagents/agent-<id>.jsonl`. Lines follow the
 * shape of the fixtures, trimmed to a few fields; their content is made up.
 * For edge cases the fixtures do not hold, such as half-written lines.
 */
export function transcript(home: string, cwd: string, id: string = randomUUID(), clock: Clock = { second: 0 }) {
  const path = join(home, ".claude/projects", cwd.replaceAll(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`)
  // One clock for the main Transcript and its Subagent runs, so their lines are in the order the test wrote them.
  const main = lines(path, cwd, id, false, clock)
  return {
    id,
    cwd,
    ...main,
    /** Starts a Subagent run from the main Transcript, and returns its own Transcript. */
    agent(agentId: string) {
      main.call("Agent", { description: "Help", prompt: "Help me.", subagent_type: "general-purpose" }, "Done.", {
        status: "completed",
        agentId,
      })
      return lines(join(dirname(path), id, "subagents", `agent-${agentId}.jsonl`), cwd, id, true, clock)
    },
  }
}

/** A Bash call that went on in the background, with the id of its task. */
export type Background = { id: string; task: string; command: string }

/** What Claude Code records of the files a Bash call changed: the lines added to some, and only the names of the others. */
type Changed = { added?: Record<string, string>; named?: string[]; deleted?: string[] }

/** The record of a Bash call's changes, in the shape of real Transcripts. */
function bashEditDiff({ added = {}, named = [], deleted = [] }: Changed) {
  const files = Object.entries(added).map(([filePath, text]) => {
    const own = text.split("\n")
    return { filePath, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: own.length + 1, lines: [" kept", "-old", ...own.map((line) => `+${line}`)] }] }
  })
  return { files, moreFiles: named.length, changedFiles: [...Object.keys(added), ...named], deletedFiles: deleted }
}

/** A block of a message or a tool result, such as a text or a picture. */
export type Block = Record<string, unknown> & { type: string }

/** A picture as Claude Code writes it in a message or a tool result. */
export const picture = (data: string, media_type = "image/png"): Block => ({ type: "image", source: { type: "base64", media_type, data } })

function lines(path: string, cwd: string, sessionId: string, isSidechain: boolean, clock: Clock) {
  const add = (line: Record<string, unknown>) => {
    mkdirSync(dirname(path), { recursive: true })
    const common = { parentUuid: null, isSidechain, userType: "external", cwd, sessionId, version: "2.1.0", gitBranch: "main" }
    appendFileSync(path, `${JSON.stringify({ ...common, ...line, uuid: randomUUID(), timestamp: tick(clock) })}\n`)
  }
  const use = (name: string, input: Record<string, unknown>) => {
    const id = `toolu_${randomUUID().replaceAll("-", "")}`
    add({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } })
    return id
  }
  const result = (id: string, content: string | Block[], toolUseResult: Record<string, unknown> | Block[] | string, error = {}, beside = {}) => {
    // As in real Transcripts, a Subagent run's tool results carry no `toolUseResult`.
    const record = isSidechain ? {} : { toolUseResult, ...beside }
    add({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...error }] }, ...record })
  }
  const call = (name: string, input: Record<string, unknown>, content: string | Block[], toolUseResult: Record<string, unknown> | Block[], error = {}) =>
    result(use(name, input), content, toolUseResult, error)
  const run = (command: string) => spawnSync("bash", ["-c", command], { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv(clock) } })
  const start = (command: string, changed?: Changed) => {
    const id = use("Bash", { command, description: "Run it" })
    const { status, stdout, stderr } = run(command)
    const content = [...(status ? [`Exit code ${status}`] : []), stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n")
    const diff = changed ? { bashEditDiff: bashEditDiff(changed) } : {}
    // The record of a failed call is beside its result, which is then only a text.
    if (changed && status) return () => result(id, content, `Error: ${content}`, { is_error: true }, diff)
    return () => result(id, content, { stdout, stderr, interrupted: false, isImage: false, ...diff }, { is_error: status !== 0 })
  }
  return {
    path,
    call,
    /** Runs a command for real in the Session's folder, as the Bash tool does, with the record of the files it `changed`, when given. */
    bash: (command: string, changed?: Changed) => start(command, changed)(),
    /** As `bash`, with the result held back until the test calls what this returns. */
    start,
    /**
     * Runs a command as a background Bash call does: its result comes at once, before the command does its work.
     * It goes there as the agent asked, or is moved there at its timeout, or while it runs. Returns the call, with its task.
     */
    background(command: string, how: "asked" | "timeout" | "running" = "asked"): Background {
      const id = use("Bash", { command, description: "Run it", ...(how === "asked" ? { run_in_background: true } : {}) })
      const task = `b${randomUUID().slice(0, 8)}`
      const where = `Output is being written to: /tmp/tasks/${task}.output.`
      const text = {
        asked: `Command running in background with ID: ${task}. ${where}`,
        timeout: `Command did not complete within its 120s timeout and was moved to the background (ID: ${task}). ${where}`,
        running: `Command was moved to the background (ID: ${task}) after running for 180s. ${where}`,
      }[how]
      result(id, text, { stdout: "", stderr: "", interrupted: false, isImage: false, backgroundTaskId: task }, { is_error: false })
      run(command)
      return { id, task, command }
    },
    /**
     * Writes a notice on a background call, as real Transcripts do: `queued`, then `given` to the agent. In a Subagent run,
     * it is only given, and may come in the main Transcript. One with no `status` tells of its progress. A few name no task.
     */
    notify({ id, task }: Background, step: "queued" | "given", status = "<status>completed</status>") {
      const ids = `${task ? `<task-id>${task}</task-id>\n` : ""}<tool-use-id>${id}</tool-use-id>`
      const notice = `<task-notification>\n${ids}\n${status}\n</task-notification>`
      if (step === "queued") add({ type: "queue-operation", operation: "enqueue", content: notice })
      else add({ type: "attachment", attachment: { type: "queued_command", prompt: notice, commandMode: "task-notification" } })
    },
    /** Stops a background call with TaskStop, which writes no notice. */
    stop({ task, command }: Background) {
      const stopped = { message: `Successfully stopped task: ${task} (${command})`, task_id: task, task_type: "local_bash", command }
      call("TaskStop", { task_id: task }, JSON.stringify(stopped), stopped)
    },
    prompt: (text: string | Block[]) => add({ type: "user", message: { role: "user", content: text } }),
    say: (text: string) => add({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }),
    read: (file: string) =>
      call("Read", { file_path: file }, "1\thello", { type: "text", file: { filePath: file, content: "hello\n", numLines: 1 } }),
    /** Opens a picture with the Read tool, which keeps it in its own record too. */
    look: (file: string, data: string) =>
      call("Read", { file_path: file }, [picture(data)], { type: "image", file: { base64: data, type: "image/png", originalSize: 9 } }),
    edit: (file: string, oldString: string, newString: string) =>
      call("Edit", { file_path: file, old_string: oldString, new_string: newString, replace_all: false }, `The file ${file} has been updated.`, {
        filePath: file,
        oldString,
        newString,
        originalFile: `${oldString}\n`,
        // One patch line per line of the file, as Claude Code writes them.
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: oldString.split("\n").length,
            newStart: 1,
            newLines: newString.split("\n").length,
            lines: [...oldString.split("\n").map((line) => `-${line}`), ...newString.split("\n").map((line) => `+${line}`)],
          },
        ],
        userModified: false,
        replaceAll: false,
      }),
    write: (file: string, content: string) =>
      call("Write", { file_path: file, content }, `File created successfully at: ${file}`, {
        type: "create",
        filePath: file,
        content,
        structuredPatch: [],
        originalFile: null,
      }),
    /** Appends raw text, such as half a line Claude Code is still writing. */
    raw: (text: string) => appendFileSync(path, text),
  }
}
