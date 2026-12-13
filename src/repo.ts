// Which Repo a folder belongs to. A Repo is known by its root commit, so every
// clone and worktree of it, under any remote name, is the same Repo.
import { execFileSync } from "node:child_process"
import { existsSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join } from "node:path"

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
  const folder = topFolder(cwd)
  if (!folder) return null
  const remote = remoteUrl(folder)
  const name = remote
    ? basename(remote.replace(/[/:]+$/, "").replace(/\.git$/, "").replaceAll(":", "/"))
    : basename(dirname(git(folder, "rev-parse", "--path-format=absolute", "--git-common-dir") ?? `${folder}/.git`))
  return { root: oldestRoot(folder), folder, name, remote }
}

/** A Repo found from several folders: `tops` gives the clone or worktree that holds each of them. */
export type FoundRepo = Repo & { tops: Map<string, string> }

/**
 * The Repos that hold `folders`, once each, even when the folders sit in several
 * clones or worktrees of one Repo: the first one's clone or worktree is kept. A
 * folder that no longer exists counts by the nearest one above it that does.
 */
export function findRepos(folders: string[]): FoundRepo[] {
  const topOf = memo(topFolder)
  const repoOf = memo(findRepo)
  const found = new Map<string, FoundRepo>()
  for (const folder of folders) {
    const top = topOf(existingFolder(folder))
    const repo = top && repoOf(top)
    if (!repo) continue
    const key = repo.root ?? repo.folder
    if (!found.has(key)) found.set(key, { ...repo, tops: new Map() })
    found.get(key)!.tops.set(folder, top)
  }
  return [...found.values()]
}

/** `find`, called once for each key. */
export function memo<T>(find: (key: string) => T): (key: string) => T {
  const known = new Map<string, T>()
  return (key) => {
    if (!known.has(key)) known.set(key, find(key))
    return known.get(key)!
  }
}

/** The clones that hold `folders`, once each: the top folder of each of its worktrees. */
export function clonesOf(folders: Iterable<string>): string[][] {
  const clones: string[][] = []
  for (const folder of folders) {
    if (clones.some((worktrees) => worktrees.includes(folder))) continue
    const lines = git(folder, "worktree", "list", "--porcelain")?.split("\n") ?? []
    const listed = lines.flatMap((line) => (line.startsWith("worktree ") ? line.slice("worktree ".length) : []))
    // A worktree whose folder was deleted stays listed until git prunes it.
    const worktrees = [...new Set(listed.filter((path) => existsSync(path)).map((path) => realpathSync(path)))]
    if (worktrees.length > 0 && !clones.some(([first]) => first === worktrees[0])) clones.push(worktrees)
  }
  return clones
}

/** The top folder of the clone or worktree that holds `folder`. */
function topFolder(folder: string): string | null {
  const top = git(folder, "rev-parse", "--show-toplevel")
  return top && realpathSync(top)
}

/** A path without symlinks, as git gives it, even when the file or its folders no longer exist. */
export function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  return dirname(path) === path ? path : join(realPath(dirname(path)), basename(path))
}

/**
 * Finds the top folder of the clone or worktree that holds a file or a folder, or
 * null outside any. It asks git only once for each, so it can look at many paths.
 * One that is gone has none: it may have been in a worktree removed since, inside another clone.
 */
export function topFinder(): (path: string) => string | null {
  const topAt = memo(topFolder)
  return memo((path) => {
    if (!existsSync(path)) return null
    let folder = existingFolder(path)
    while (!existsSync(join(folder, ".git"))) {
      if (dirname(folder) === folder) return null
      folder = dirname(folder)
    }
    return topAt(folder)
  })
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

/** Where a clone or worktree stands now, or stood at a `commit`. It only reads the repo. */
export function anchorOf(folder: string, commit?: { sha: string; branch: string | null }): Anchor {
  return {
    head: commit ? commit.sha : git(folder, "rev-parse", "--verify", "HEAD"),
    branch: commit ? commit.branch : branchOf(folder),
    mergeBase: git(folder, "merge-base", commit?.sha ?? "HEAD", ...defaultBranch(folder)),
  }
}

/** The branch checked out in a clone or worktree, or null on a detached HEAD. */
export function branchOf(folder: string): string | null {
  return git(folder, "symbolic-ref", "HEAD")?.replace("refs/heads/", "") ?? null
}

/** The full SHA of the commit that `name` (a short SHA, a branch or a tag) stands for in a clone, or null when it has none. */
export function commitNamed(folder: string, name: string): string | null {
  return git(folder, "rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`)
}

/** A line of a file as `git blame` gives it: the commit that added it, or null when it is not committed yet, with its path and its number there. */
export type Blamed = { sha: string | null; file: string; line: number }

/** Where line `line` of a file in a clone or worktree comes from, or null when git cannot say, as for a file it does not track. */
export function blame(file: string, line: number): Blamed | null {
  const porcelain = git(dirname(file), "-c", "core.quotePath=true", "blame", "--porcelain", "-L", `${line},${line}`, "--", basename(file))
  const [, sha, number] = /^([0-9a-f]{40,64}) (\d+) /.exec(porcelain ?? "") ?? []
  const [, path] = /^filename (.*)$/m.exec(porcelain ?? "") ?? []
  if (!sha || !path) return null
  return { sha: /^0+$/.test(sha) ? null : sha, file: unquoted(path), line: Number(number) }
}

/** A path as git shows it: in double quotes, with C escapes, when it holds a quote, a backslash, a control character or a byte above ASCII. */
function unquoted(path: string): string {
  if (!path.startsWith('"')) return path
  const escapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" }
  const bytes = path.slice(1, -1).replaceAll(/\\([0-7]{3}|.)/g, (_, code: string) => (code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : (escapes[code] ?? code)))
  return Buffer.from(bytes, "latin1").toString("utf8")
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
export function git(cwd: string, ...args: string[]): string | null {
  return gitWith("", cwd, ...args)
}

/** As `git`, with `input` on its stdin. */
export function gitWith(input: string, cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, input, encoding: "utf8", maxBuffer: Infinity, stdio: ["pipe", "pipe", "ignore"] }).trim() || null
  } catch {
    return null
  }
}
