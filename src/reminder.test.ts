import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { describe, expect, it } from "vitest"

import { hookFor, logged, type Sandbox, storeOf } from "./testing/harness.ts"
import { watched } from "./testing/watched.ts"

const reminder = (...files: string[]) =>
  `rocky recorded why lines of ${files.join(", ")} were written. Before you change some, run \`rocky why <file>:<line>\` on them.`

type Call = { tool?: string; input: Record<string, unknown>; cwd: string; session?: string; agent?: string }

/** What the agent reads beside the result of a tool call, or an empty text. */
async function before(box: Sandbox, { tool = "Read", input, cwd, session = "later", agent }: Call): Promise<string> {
  const payload = { session_id: session, cwd, hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, ...(agent ? { agent_id: agent } : {}) }
  const { output, code } = await box.run(["hook", "pre-tool-use"], { stdin: JSON.stringify(payload) })
  expect(code).toBe(0)
  expect(logged(box)).toEqual([])
  if (output === "") return ""
  const { hookSpecificOutput } = JSON.parse(output)
  expect(hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", additionalContext: expect.any(String) })
  return hookSpecificOutput.additionalContext
}

/** A Watched repo where one Session wrote `files` and committed them, and where `plain.md` has no record. */
async function recorded(...files: string[]) {
  const repo = await watched()
  const { box, dir, git, session, edit } = repo
  writeFileSync(join(dir, "plain.md"), "plain\n")
  git(dir, "add", ".")
  git(dir, "commit", "-m", "by hand")
  const author = session()
  author.prompt("Write it.")
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    edit(author, join(dir, file), `this is ${file}\n`)
  }
  git(dir, "add", ".")
  git(dir, "commit", "-m", "Write it")
  await hookFor(box, author)
  return {
    ...repo,
    author,
    open: (file: string, more: Partial<Call> = {}) => before(box, { input: { file_path: join(dir, file) }, cwd: dir, ...more }),
    shell: (command: string, more: Partial<Call> = {}) => before(box, { tool: "Bash", input: { command }, cwd: dir, ...more }),
  }
}

describe("the reminder that a file has records", () => {
  it.each(["Read", "Edit", "Write"])("comes when a session first opens or changes the file, at a %s call, and only once", async (tool) => {
    const { open } = await recorded("a.md")

    expect(await open("a.md", { tool })).toBe(reminder("a.md"))
    expect(await open("a.md", { tool: "Edit" })).toBe("")
  })

  it("names a command that works: rocky why gives the turn of the line", async () => {
    const { box, dir, open } = await recorded("a.md")
    await open("a.md")

    expect((await box.run(["why", "a.md:1"], { cwd: dir })).output).toContain("Write it.")
  })

  it("does not come for a file with no record, one that does not exist, or a folder", async () => {
    const { open, shell } = await recorded("src/a.md")

    expect(await open("plain.md")).toBe("")
    expect(await open("src/new.md", { tool: "Write" })).toBe("")
    expect(await shell("ls src/ && pnpm test")).toBe("")
  })

  it("does not come in the session that wrote the lines, which knows why", async () => {
    const { open, author } = await recorded("a.md")

    expect(await open("a.md", { session: author.id })).toBe("")
  })

  it("comes again in a subagent run, which did not read it, and in another session", async () => {
    const { open } = await recorded("a.md")
    await open("a.md")

    expect(await open("a.md", { agent: "a1" })).toBe(reminder("a.md"))
    expect(await open("a.md", { agent: "a1" })).toBe("")
    expect(await open("a.md", { session: "other" })).toBe(reminder("a.md"))
  })

  it.each([
    ["a path from the folder of the session", "sed -n 1,20p src/a.md"],
    ["a path from the folder it goes to", "cd src && cat a.md"],
    ["a quoted path", "cat 'src/a.md' | head"],
    ["a script that changes the file", "python3 - <<'EOF'\np = open('src/a.md').read()\nopen('src/a.md', 'w').write(p.replace('is', 'was'))\nEOF"],
    ["a command in a command", "echo $(cat src/a.md)"],
  ])("comes when a command names the file by %s", async (_how, command) => {
    const { shell } = await recorded("src/a.md")

    expect(await shell(command)).toBe(reminder("src/a.md"))
  })

  it("reads a path that holds brackets or spaces", async () => {
    const { shell } = await recorded("app/(auth)/[id]/page.md", "my notes.md")

    expect(await shell("cat app/\\(auth\\)/\\[id\\]/page.md")).toBe(reminder("app/(auth)/[id]/page.md"))
    expect(await shell('cat "my notes.md"')).toBe(reminder("my notes.md"))
  })

  it("reads past a quoted text that is too long for a path", async () => {
    const { shell } = await recorded("a.md")

    expect(await shell(`git commit -m "${"A long message. ".repeat(400)}" a.md`)).toBe(reminder("a.md"))
  })

  it("does not come when the command asks rocky why, nor for that file after it", async () => {
    const { shell, open } = await recorded("a.md")

    expect(await shell("rocky why a.md:1")).toBe("")
    expect(await open("a.md", { tool: "Edit" })).toBe("")
  })

  it("names 3 files at most, and the others at the next call that names them", async () => {
    const { shell } = await recorded("a.md", "b.md", "c.md", "d.md")

    expect(await shell("cat a.md b.md c.md d.md")).toBe(reminder("a.md", "b.md", "c.md"))
    expect(await shell("cat a.md b.md c.md d.md")).toBe(reminder("d.md"))
  })

  it("names a file in another worktree of the repo by its full path", async () => {
    const { box, dir, shell } = await recorded("a.md")
    const worktree = join(box.home, "other tree")
    box.git(dir, "worktree", "add", "--quiet", "-b", "other", worktree)

    expect(await shell(`cd "${worktree}" && cat a.md`)).toBe(reminder(join(realpathSync.native(worktree), "a.md")))
  })

  it("does not come in a repo the owner ignores, and stores nothing outside a repo", async () => {
    const { box, dir, open } = await recorded("a.md")
    await box.run(["ignore", dir])
    const outside = box.write("notes/a.md", "a note")

    expect(await open("a.md")).toBe("")
    expect(await before(box, { input: { file_path: outside }, cwd: box.home })).toBe("")
    expect(existsSync(join(storeOf(box, dir), "reminded"))).toBe(false)
  })

  it("keeps no trace of what it named once the session ends", async () => {
    const { box, dir, open, session } = await recorded("a.md")
    const reader = session()
    reader.prompt("Read it.")
    await open("a.md", { session: reader.id })
    const kept = join(storeOf(box, dir), "reminded")
    expect(readdirSync(join(kept, reader.id))).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/)])

    await hookFor(box, reader, "session-end")

    expect(readdirSync(kept)).toEqual([])
  })

  it.each([
    ["a command that is missing", { tool_name: "Bash", tool_input: {} }],
    ["no tool input", { tool_name: "Read" }],
    ["a session id that is a path", { session_id: "../x", tool_name: "Read", tool_input: { file_path: "a.md" } }],
  ])("says nothing and logs nothing on a payload with %s", async (_case, payload) => {
    const { box, dir } = await recorded("a.md")

    expect(await box.run(["hook", "pre-tool-use"], { stdin: JSON.stringify({ session_id: "later", cwd: dir, ...payload }) })).toEqual({ output: "", code: 0 })
    expect(logged(box)).toEqual([])
  })
})
