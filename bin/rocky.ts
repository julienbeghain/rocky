#!/usr/bin/env node
// The rocky binary: a thin wrapper around main.
import { enableCompileCache } from "node:module"

// node:sqlite warns that it is experimental on every run; hooks must stay quiet,
// so that warning is dropped and any other still prints.
const [printWarning] = process.listeners("warning")
process.removeAllListeners("warning")
process.on("warning", (warning) => warning.name === "ExperimentalWarning" || printWarning?.(warning))

// Claude Code waits for each hook, so rocky must start fast: Node keeps its compiled code.
enableCompileCache()

const { main } = await import("../src/main.ts")
const { gh } = await import("../src/github.ts")
const { output, code } = await main(process.argv.slice(2), { stdin: process.stdin, env: process.env, cwd: process.cwd(), github: gh })
if (output) (code === 0 ? process.stdout : process.stderr).write(`${output}\n`)
process.exitCode = code
