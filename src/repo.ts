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

/** A Snapshot's place in a Repo's history. */
export type Anchor = {
  /** The commit checked out, or null before the first commit. */
  head: string | null
  /** The branch checked out, or null on a detached HEAD. */
  branch: string | null
  /** The last commit HEAD shares with the default branch, or null when there is none. */
  mergeBase: string | null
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
 * The Repos that hold `folders`, once each, even when the folders sit in several
 * clones or worktrees of one Repo: the first one's clone or worktree is kept. A
 * folder that no longer exists counts by the nearest one above it that does.
 */
export function findRepos(folders: string[]): Repo[] {
  const existing = new Set(folders.map(existingFolder))
  const tops = new Set([...existing].flatMap((folder) => git(folder, "rev-parse", "--show-toplevel") ?? []))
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

/** Where a clone or worktree stands now. It only reads the repo. */
export function anchorOf(folder: string): Anchor {
  return {
    head: git(folder, "rev-parse", "--verify", "HEAD"),
    branch: git(folder, "symbolic-ref", "HEAD")?.replace("refs/heads/", "") ?? null,
    mergeBase: git(folder, "merge-base", "HEAD", ...defaultBranch(folder)),
  }
}

/**
 * The refs of the default branch: the local one and the remote's, as either can
 * be ahead, and `git merge-base` takes both. Its name is the remote's HEAD, else
 * `main` or `master`, else the only local branch.
 */
function defaultBranch(folder: string): string[] {
  const local = "refs/heads/"
  const remote = `refs/remotes/${remoteName(folder) ?? "origin"}/`
  const refs = git(folder, "for-each-ref", "--format=%(refname)", local, remote)?.split("\n") ?? []
  const refsOf = (name: string | undefined) => refs.filter((ref) => ref === `${local}${name}` || ref === `${remote}${name}`)
  const remoteHead = git(folder, "symbolic-ref", `${remote}HEAD`)?.replace(remote, "")
  const known = [remoteHead, "main", "master"].map(refsOf).find((found) => found.length > 0)
  if (known) return known
  const locals = refs.filter((ref) => ref.startsWith(local))
  return locals.length === 1 ? locals : []
}

/** The URL of `origin`, or of the first remote when there is no `origin`. */
function remoteUrl(folder: string): string | null {
  const remote = remoteName(folder)
  return remote ? git(folder, "remote", "get-url", remote) : null
}

function remoteName(folder: string): string | undefined {
  const remotes = git(folder, "remote")?.split("\n") ?? []
  return remotes.includes("origin") ? "origin" : remotes[0]
}

/** git's trimmed output, or null when git fails or prints nothing. */
function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null
  } catch {
    return null
  }
}
