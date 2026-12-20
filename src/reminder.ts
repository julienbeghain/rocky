// The reminder that a file has records: it comes when an agent first opens or
// changes the file, as the agent reads it only beside the result of that tool call.
import { existsSync, statSync } from "node:fs"
import { relative } from "node:path"

import type { ToolStart } from "./claude-code.ts"
import { foldersVisited, goTo } from "./linker.ts"
import { findRepos, type Repo, realPath } from "./repo.ts"
import { answerFor, linkedCommits, noteReminded } from "./store.ts"
import { voice } from "./voice.ts"

/** How many files one reminder names. The others wait for the next call that names them. */
const NAMED = 3

/**
 * The reminder for a tool call: the files it names, in Watched repos, with lines
 * that a Turn of another Session wrote, and that its agent was not told of yet.
 * Null when there is none, or when the call already asks rocky why.
 */
export function filesReminder(call: ToolStart, home: string): string | null {
  const files = [...new Set(namedFiles(call, home).map(realPath))]
  if (files.length === 0) return null
  const asksWhy = "command" in call && /\brocky\s+why\b/.test(call.command)
  const named: string[] = []
  for (const repo of findRepos(files)) {
    if (answerFor(home, repo) !== "watch") continue
    const recorded = recordedFiles(home, repo, call.session)
    for (const [file, top] of repo.tops) {
      const inRepo = relative(top, file)
      if (named.length === NAMED || !recorded.has(inRepo) || !noteReminded(home, repo, call, inRepo)) continue
      named.push(shownFrom(realPath(call.cwd), file))
    }
  }
  return named.length > 0 && !asksWhy ? voice.filesReminder(named) : null
}

/** The files of a Repo, by their path in it, with a line that a Turn of a Session other than `session` wrote. */
function recordedFiles(home: string, repo: Repo, session: string): Set<string> {
  const hunks = linkedCommits(home, repo).flatMap((commit) => commit.hunks ?? [])
  return new Set(hunks.flatMap((hunk) => (hunk.session === session ? [] : hunk.file)))
}

/** The path that names a file from a folder: a short one inside it, else the full one. */
function shownFrom(folder: string, file: string): string {
  const path = relative(folder, file)
  return path.startsWith("../") ? file : path
}

/** The files that a tool call names and that exist. */
function namedFiles(call: ToolStart, home: string): string[] {
  const paths = "file" in call ? [call.file] : pathsIn(call.command, call.cwd, home)
  // A path that the disk refuses, such as a text too long to be one, does not exist: statSync would throw.
  return [...new Set(paths)].filter((path) => existsSync(path) && statSync(path).isFile())
}

/**
 * What can be a path in a shell command, from each folder the command goes to, else from
 * the one it begins in: a worktree and its main clone have the same files. A script in
 * the command, such as a heredoc, names its files between quotes, and a path can hold
 * brackets, as Next.js has in `app/(auth)/[id]/page.tsx`.
 */
function pathsIn(command: string, cwd: string, home: string): string[] {
  const quoted = [...command.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)].map((match) => match[1] ?? match[2]!)
  const bare = command.replaceAll(/\\(.)/g, "$1").split(/[\s"'`;&|<>=,:]+/)
  const words = new Set([...quoted, ...bare, ...bare.map((word) => word.replaceAll(/^[$({[]+|[)}\]]+$/g, ""))])
  const visited = foldersVisited(command, cwd, home)
  const folders = new Set(visited.length > 0 ? visited : [cwd])
  // A word with no dot or slash is a command or an option far more often than a file.
  return [...words].filter((word) => /[./]/.test(word)).flatMap((word) => [...folders].flatMap((folder) => goTo(folder, word, home) ?? []))
}
