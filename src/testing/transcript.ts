import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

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
export function transcript(home: string, cwd: string, id: string = randomUUID()) {
  const path = join(home, ".claude/projects", cwd.replaceAll(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`)
  // One clock for the main Transcript and its Subagent runs, so their lines are in the order the test wrote them.
  const clock = { second: 0 }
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

function lines(path: string, cwd: string, sessionId: string, isSidechain: boolean, clock: { second: number }) {
  const add = (line: Record<string, unknown>) => {
    mkdirSync(dirname(path), { recursive: true })
    const timestamp = new Date(Date.UTC(2026, 11, 7, 12, 0, clock.second++)).toISOString()
    const common = { parentUuid: null, isSidechain, userType: "external", cwd, sessionId, version: "2.1.0", gitBranch: "main" }
    appendFileSync(path, `${JSON.stringify({ ...common, ...line, uuid: randomUUID(), timestamp })}\n`)
  }
  const call = (name: string, input: Record<string, unknown>, result: string, toolUseResult: Record<string, unknown>) => {
    const id = `toolu_${randomUUID().replaceAll("-", "")}`
    add({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } })
    // As in real Transcripts, a Subagent run's tool results carry no `toolUseResult`.
    const record = isSidechain ? {} : { toolUseResult }
    add({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result }] }, ...record })
  }
  return {
    path,
    call,
    prompt: (text: string) => add({ type: "user", message: { role: "user", content: text } }),
    say: (text: string) => add({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }),
    read: (file: string) =>
      call("Read", { file_path: file }, "1\thello", { type: "text", file: { filePath: file, content: "hello\n", numLines: 1 } }),
    edit: (file: string, oldString: string, newString: string) =>
      call("Edit", { file_path: file, old_string: oldString, new_string: newString, replace_all: false }, `The file ${file} has been updated.`, {
        filePath: file,
        oldString,
        newString,
        originalFile: `${oldString}\n`,
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`-${oldString}`, `+${newString}`] }],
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
