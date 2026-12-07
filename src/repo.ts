// Which Repo a folder belongs to. A Repo is known by its root commit, so every
// clone and worktree of it, under any remote name, is the same Repo.
import { execFileSync } from "node:child_process"
import { realpathSync, statSync } from "node:fs"
import { basename, dirname } from "node:path"

export type Repo = {
  /** The root commit SHA (the oldest root if there are several), or null before the first commit. */
  root: string | null
  /** The top folder of this clone or worktree. */
  folder: string
  /** A short name to show: the remote URL's last part, or the main worktree's folder name. */
  name: string
  remote: string | null
}

/** The Repo that `cwd` is in, or null outside any git repo. */
export function findRepo(cwd: string): Repo | null {
  const top = git(cwd, "rev-parse", "--show-toplevel")
  if (!top) return null
  const folder = realpathSync(top)
  const remote = remoteUrl(folder)
  const name = remote
    ? basename(remote.replace(/[/:]+$/, "").replace(/\.git$/, "").replaceAll(":", "/"))
    : basename(dirname(git(folder, "rev-parse", "--path-format=absolute", "--git-common-dir") ?? `${folder}/.git`))
  return { root: oldestRoot(folder), folder, name, remote }
}

/**
 * The Repos that hold `files`, once each, even when the files sit in several
 * clones or worktrees of one Repo. A file that no longer exists counts by the
 * nearest folder above it that does.
 */
export function findRepos(files: string[]): Repo[] {
  const folders = new Set(files.map((file) => existingFolder(dirname(file))))
  const tops = new Set([...folders].flatMap((folder) => git(folder, "rev-parse", "--show-toplevel") ?? []))
  const repos = new Map<string, Repo>()
  for (const top of tops) {
    const repo = findRepo(top)
    if (repo && !repos.has(repo.root ?? repo.folder)) repos.set(repo.root ?? repo.folder, repo)
  }
  return [...repos.values()]
}

function existingFolder(path: string): string {
  while (!statSync(path, { throwIfNoEntry: false })?.isDirectory() && dirname(path) !== path) path = dirname(path)
  return path
}

/** The oldest root commit HEAD reaches, by author date then SHA; null when HEAD has no commit yet. */
function oldestRoot(folder: string): string | null {
  const roots = git(folder, "log", "--max-parents=0", "--format=%at %H", "HEAD")
  if (!roots) return null
  const [oldest] = roots
    .split("\n")
    .map((line) => line.split(" ") as [string, string])
    .sort(([timeA, shaA], [timeB, shaB]) => Number(timeA) - Number(timeB) || shaA.localeCompare(shaB))
  return oldest?.[1] ?? null
}

/** The URL of `origin`, or of the first remote when there is no `origin`. */
function remoteUrl(folder: string): string | null {
  const remotes = git(folder, "remote")?.split("\n") ?? []
  const remote = remotes.includes("origin") ? "origin" : remotes[0]
  return remote ? git(folder, "remote", "get-url", remote) : null
}

/** git's trimmed output, or null when git fails or prints nothing. */
function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null
  } catch {
    return null
  }
}
