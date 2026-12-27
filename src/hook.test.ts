import { existsSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { hookFor, logged, sandbox, storeOf } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"
import { watched } from "./testing/watched.ts"

const LOG = ".local/share/rocky/rocky.log"
const PAYLOAD = JSON.stringify({ session_id: "abc", hook_event_name: "Stop", cwd: "/tmp" })

describe("rocky hook <event>", () => {
  it.each(["session-start", "stop", "pre-compact", "session-end"])("prints nothing on a %s payload from outside any git repo, and logs nothing", async (event) => {
    const { home, run } = sandbox()
    const session = transcript(home, home)
    session.prompt("Hello.")
    session.say("Hello.")
    const payload = JSON.stringify({ session_id: session.id, transcript_path: session.path, cwd: home, hook_event_name: "Stop" })

    const result = await run(["hook", event], { stdin: payload })

    expect(result).toEqual({ output: "", code: 0 })
    expect(existsSync(join(home, LOG))).toBe(false)
  })

  it("exits 0 on malformed JSON and logs the error without the input, which may hold secrets", async () => {
    const { home, run, read } = sandbox()

    const result = await run(["hook", "stop"], { stdin: '{"prompt": "my token is hunter2' })

    expect(result).toEqual({ output: "", code: 0 })
    const log = read(LOG)
    expect(log).toMatch(/^\S+ rocky hook stop: the payload is not valid JSON \(31 bytes\)\.\n$/)
    expect(log).not.toContain("hunter2")
    expect(statSync(join(home, LOG)).mode & 0o777).toBe(0o600)
  })

  it("logs nothing at the end of a session with no Transcript: one closed before its first prompt", async () => {
    const { home, run } = sandbox()
    const payload = JSON.stringify({ session_id: "abc", transcript_path: join(home, "abc.jsonl"), cwd: home, hook_event_name: "SessionEnd" })

    expect(await run(["hook", "session-end"], { stdin: payload })).toEqual({ output: "", code: 0 })

    expect(existsSync(join(home, LOG))).toBe(false)
  })

  it("logs what failed, where and for which session, without the path that failed", async () => {
    const { home, run, read } = sandbox()
    const payload = JSON.stringify({ session_id: "abc", transcript_path: join(home, "abc.jsonl"), cwd: home, hook_event_name: "Stop" })

    expect(await run(["hook", "stop"], { stdin: payload })).toEqual({ output: "", code: 0 })

    expect(read(LOG)).toMatch(/^\S+ rocky hook stop: Error ENOENT open at src\/claude-code\.ts:\d+, session abc\.\n$/)
  })

  it("logs an error without its message, which can repeat what a file holds", async () => {
    const { box, dir, session } = await watched()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    agent.write(join(dir, "README.md"), "goodbye\n")
    await hookFor(box, agent)
    writeFileSync(join(storeOf(box, dir), "sessions", agent.id, "session.json"), "hunter2")
    const payload = JSON.stringify({ session_id: agent.id, transcript_path: agent.path, cwd: dir, hook_event_name: "Stop" })

    expect(await box.run(["hook", "stop"], { stdin: payload })).toEqual({ output: "", code: 0 })

    expect(box.read(LOG)).toMatch(new RegExp(`^\\S+ rocky hook stop: SyntaxError at src/store/files\\.ts:\\d+, session ${agent.id}\\.\\n$`))
  })

  it.each([
    ["an empty payload", ["hook", "stop"], "", "rocky hook stop: the payload is not valid JSON (0 bytes)."],
    ["a payload that is not an object", ["hook", "stop"], "[1, 2]", "rocky hook stop: the payload is not a JSON object."],
    ["an unknown event", ["hook", "lunch"], PAYLOAD, "rocky hook lunch: unknown event."],
    ["no event", ["hook"], PAYLOAD, "rocky hook: unknown event."],
  ])("exits 0 on %s and logs it", async (_case, argv, stdin, line) => {
    const { run, read } = sandbox()

    const result = await run(argv, { stdin })

    expect(result).toEqual({ output: "", code: 0 })
    expect(read(LOG)).toContain(line)
  })

  it("does nothing at the retired PreToolUse event, which a Session started before rocky install still sends", async () => {
    const box = sandbox()

    const result = await box.run(["hook", "pre-tool-use"], { stdin: PAYLOAD })

    expect(result).toEqual({ output: "", code: 0 })
    expect(logged(box)).toEqual([])
  })

  it("appends to the log, one line per error", async () => {
    const { run, read } = sandbox()

    await run(["hook", "stop"], { stdin: "x" })
    await run(["hook", "session-end"], { stdin: "y" })

    expect(read(LOG).split("\n").filter(Boolean)).toHaveLength(2)
  })

  it("exits 0 even when the log cannot be written", async () => {
    const { run, write } = sandbox()
    write(".local/share", "a file where the folder should be")

    const result = await run(["hook", "stop"], { stdin: "not json" })

    expect(result).toEqual({ output: "", code: 0 })
  })

  it("exits 0 with no HOME, and writes no log in the working folder", async () => {
    const { home, run } = sandbox()

    const result = await run(["hook", "stop"], { stdin: "not json", env: { HOME: "" }, cwd: home })

    expect(result).toEqual({ output: "", code: 0 })
    expect(existsSync(join(process.cwd(), ".local"))).toBe(false)
  })
})
