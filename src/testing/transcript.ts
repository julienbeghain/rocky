import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"

/**
 * A Claude Code Transcript that a test writes line by line under HOME, where
 * Claude Code keeps it: `~/.claude/projects/<cwd>/<session>.jsonl`, with each
 * Subagent run in `<session>/subagents/agent-<id>.jsonl`. Lines have the shape
 * Claude Code writes, trimmed to a few fields; their content is made up.
 */
export function transcript(home: string, cwd: string, id: string = randomUUID()) {
  const path = join(home, ".claude/projects", cwd.replaceAll(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`)
  const main = lines(path, cwd, id, false)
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
      return lines(join(dirname(path), id, "subagents", `agent-${agentId}.jsonl`), cwd, id, true)
    },
  }
}

function lines(path: string, cwd: string, sessionId: string, isSidechain: boolean) {
  let second = 0
  const add = (line: Record<string, unknown>) => {
    mkdirSync(dirname(path), { recursive: true })
    const timestamp = new Date(Date.UTC(2026, 11, 7, 12, 0, second++)).toISOString()
    const common = { parentUuid: null, isSidechain, userType: "external", cwd, sessionId, version: "2.1.0", gitBranch: "main" }
    appendFileSync(path, `${JSON.stringify({ ...common, ...line, uuid: randomUUID(), timestamp })}\n`)
  }
  const call = (name: string, input: Record<string, unknown>, result: string, toolUseResult: Record<string, unknown>) => {
    const id = `toolu_${randomUUID().replaceAll("-", "")}`
    add({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } })
    add({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result }] }, toolUseResult })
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
