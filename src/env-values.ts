// The secret values in the env files of a Repo's clones, to look for wherever they
// appear. They stay in memory: no file, log line or error repeats one. Adapted
// from `runner/src/secret-values.ts` of Threadbear
// (https://github.com/mikecann/threadbear, commit 32c3bd0), under this licence:
//
//   MIT License
//
//   Copyright (c) 2026 Mike Cann
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all
//   copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.
//
// What differs from Threadbear: the files are those beside any file git tracks, at any
// depth, a name is judged by rocky's own keys too, and the password of an address counts alone.
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"

import { git, gitLayout, memo } from "./repo.ts"
import { isFillInValue, isRandomLooking, namesCredential } from "./secrets.ts"

const ENV_FILE = /^\.env(?:\.[\w.-]+)?$/
const EXAMPLE = /\.(?:example|sample|template|dist|defaults?)$/i
/** No env file is larger. */
const MAX_BYTES = 256 * 1024

/** A shorter value is too likely to be an ordinary word, which would be marked everywhere. */
const SHORTEST_VALUE = 12
/** The shortest line of a value over several lines, such as a key, that counts alone. */
const SHORTEST_LINE = 16

/** Names of values that anyone may see. */
const PUBLIC_NAME = /public|publishable/i
/** Names that hold an address, a place or a label. */
const PLAIN_NAME =
  /(?:^|_)(?:options|image|flags|release|prefix|tag|sha|commit|(?:build|commit|git|content)_?hash|url|uri|host|hostname|domain|endpoint|deployment|region|path|dir|file|port|mode|env|version|name|team|project|org|bucket|id|email|user|username|site)$/i

/** The secret values in the env files of these clones and worktrees, each once. */
export function envValues(worktrees: string[]): string[] {
  const values = envFiles(worktrees).flatMap((file) => assignments(readText(file)).flatMap(([name, value]) => secretsOf(name, value)))
  return [...new Set(values)]
}

/** The env files beside the files git tracks, so that no `node_modules` is walked. */
function envFiles(worktrees: string[]): string[] {
  return worktrees.flatMap((worktree) =>
    foldersIn(worktree).flatMap((folder) =>
      namesIn(join(worktree, folder)).flatMap((name) => (ENV_FILE.test(name) && !EXAMPLE.test(name) ? join(worktree, folder, name) : []))
    )
  )
}

const foldersCache = new Map<string, string[]>()

function foldersIn(worktree: string): string[] {
  const layout = gitLayout(worktree)
  let cacheKey: string | null = null
  if (layout) {
    const indexStat = statSync(join(layout.gitDir, "index"), { throwIfNoEntry: false })
    if (!indexStat) return ["."]
    cacheKey = `${worktree}\0${layout.gitDir}\0${indexStat.ino}\0${indexStat.mtimeMs}\0${indexStat.size}`
    const cached = foldersCache.get(cacheKey)
    if (cached) return cached
  }
  const folders = new Set(["."])
  const add = memo((folder: string) => {
    for (let at = folder; !folders.has(at); at = dirname(at)) folders.add(at)
  })
  for (const file of git(worktree, "ls-files", "-z")?.split("\0") ?? []) add(dirname(file))
  const result = [...folders]
  if (cacheKey) {
    if (foldersCache.size >= 1024) foldersCache.clear()
    foldersCache.set(cacheKey, result)
  }
  return result
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder)
  } catch {
    // git can track a file in a folder that is gone.
    return []
  }
}

/** An env file's text, or nothing when it is too large, is no file, or is not rocky's to read: the other detectors still run. */
function readText(file: string): string {
  try {
    const stat = statSync(file)
    return stat.isFile() && stat.size <= MAX_BYTES ? readFileSync(file, "utf8") : ""
  } catch {
    return ""
  }
}

/** The `NAME=value` assignments of an env file. A quoted value may run over several lines. */
function assignments(text: string): [name: string, value: string][] {
  const found: [string, string][] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const [whole, name] = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=/.exec(lines[i]!) ?? []
    if (whole === undefined) continue
    const value = lines[i]!.slice(whole.length).trim()
    const quote = value[0]
    if (quote !== '"' && quote !== "'") {
      found.push([name!, value.replace(/\s#.*$/, "").trim()])
      continue
    }
    const close = closing(value, quote, 1)
    const last = close === -1 ? lines.findIndex((line, j) => j > i && closing(line, quote, 0) !== -1) : i
    if (last === i) found.push([name!, value.slice(1, close)])
    else if (last === -1) found.push([name!, value.slice(1)])
    else {
      found.push([name!, [value.slice(1), ...lines.slice(i + 1, last), lines[last]!.slice(0, closing(lines[last]!, quote, 0))].join("\n")])
      i = last
    }
  }
  return found
}

/** Where `quote` next stands in a line from `start`, or -1. Only a double quote can be escaped. */
function closing(line: string, quote: string, start: number): number {
  for (let i = start; i < line.length; i++) {
    if (line[i] === "\\" && quote === '"') i++
    else if (line[i] === quote) return i
  }
  return -1
}

/** What to look for of one variable: its value, each line of a long one, and the password of an address. */
function secretsOf(name: string, written: string): string[] {
  const value = written.trim()
  const password = passwordIn(value)
  if (password !== null) return [value, ...(password.length >= SHORTEST_VALUE ? [password] : [])]
  if (value.length < SHORTEST_VALUE || PUBLIC_NAME.test(name) || isFillInValue(name, value)) return []
  const lines = value.split(/\r?\n|\\n/).map((line) => line.trim()).filter((line) => line.length >= SHORTEST_LINE && !line.startsWith("-----"))
  const isSecret = namesCredential(name) || (!PLAIN_NAME.test(name) && [value, ...lines].some(isRandomLooking))
  return isSecret ? [value, ...lines] : []
}

/** The password of an address such as `postgres://app:…@db/app`, or null when it has none. */
function passwordIn(value: string): string | null {
  const [, password] = /^[a-z][a-z0-9+.-]{1,31}:\/\/[^\s:@/]*:([^\s@/]{8,})@/i.exec(value) ?? []
  return password ?? null
}
