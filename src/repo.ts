// Which Repo a folder belongs to. A Repo is known by its root commit, so every
// clone and worktree of it, under any remote name, is the same Repo.
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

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

/** Resolved filesystem layout of a git worktree: its real top folder, its gitdir, and its commondir. */
export type GitLayout = { top: string; gitDir: string; commonDir: string }

function hasCustomGitEnv(): boolean {
  const { GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR, GIT_CEILING_DIRECTORIES } = process.env
  return Boolean(GIT_DIR || GIT_WORK_TREE || GIT_COMMON_DIR || GIT_CEILING_DIRECTORIES)
}

/** The layout of the clone or worktree that holds a file or a folder, or null outside any. One that is gone counts by the nearest folder above it. */
export function gitLayout(folder: string): GitLayout | null {
  return layoutFrom(existingFolder(folder))
}

/** Resolves the git top, gitdir, and commondir of an `existingFolder` directly from `.git` when safe, falling back to `git rev-parse`. */
function layoutFrom(folder: string): GitLayout | null {
  if (hasCustomGitEnv()) return gitLayoutViaCli(folder)
  let dir = folder
  while (true) {
    if (basename(dir) === ".git") return gitLayoutViaCli(dir)
    const found = layoutAtDir(dir)
    if (found !== undefined) return found
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** The layout of the worktree whose top folder is `top`, a path on disk, or undefined when `top` is not one. */
function layoutAtDir(top: string): GitLayout | null | undefined {
  const dotGit = join(top, ".git")
  const st = statSync(dotGit, { throwIfNoEntry: false })
  if (st?.isDirectory() && existsSync(join(dotGit, "HEAD"))) return { top, gitDir: dotGit, commonDir: dotGit }
  return st?.isFile() ? layoutFromGitFile(top, dotGit) : undefined
}

function layoutFromGitFile(top: string, dotGit: string): GitLayout | null | undefined {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))
    if (!match) return undefined
    const rawGitDir = resolve(top, match[1]!.trim())
    if (!existsSync(rawGitDir)) return gitLayoutViaCli(top)
    const gitDir = onDisk(rawGitDir)
    const commonFile = join(gitDir, "commondir")
    const commonDir = existsSync(commonFile)
      ? onDisk(resolve(gitDir, readFileSync(commonFile, "utf8").trim()))
      : gitDir
    return { top, gitDir, commonDir }
  } catch {
    return gitLayoutViaCli(top)
  }
}

function gitLayoutViaCli(folder: string): GitLayout | null {
  const out = git(folder, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir")
  if (!out) return null
  const [rawTop, rawGitDir, rawCommonDir] = out.split("\n")
  if (!rawTop || !rawGitDir || !rawCommonDir) return null
  return { top: onDisk(rawTop), gitDir: onDisk(rawGitDir), commonDir: onDisk(rawCommonDir) }
}

/** True when a repo uses git's reftable ref storage backend instead of files/packed-refs. */
export function isReftable(commonDir: string): boolean {
  return existsSync(join(commonDir, "reftable"))
}

/** The Repo that `cwd` is in, or null outside any git repo. */
export function findRepo(cwd: string): Repo | null {
  const layout = gitLayout(cwd)
  if (!layout) return null
  return repoFromLayout(layout)
}

function repoFromLayout(layout: GitLayout): Repo {
  const { url: remote } = remoteInfo(layout)
  const name = remote
    ? basename(remote.replace(/[/:]+$/, "").replace(/\.git$/, "").replaceAll(":", "/"))
    : basename(dirname(layout.commonDir))
  return { root: oldestRoot(layout), folder: layout.top, name, remote }
}

/** A Repo found from several folders: `tops` gives the clone or worktree that holds each of them. */
export type FoundRepo = Repo & { tops: Map<string, string> }

/**
 * The Repos that hold `folders`, once each, even when the folders sit in several
 * clones or worktrees of one Repo: the first one's clone or worktree is kept. A
 * folder that is gone, or that cannot be entered, counts by the nearest one above it.
 */
export function findRepos(folders: string[]): FoundRepo[] {
  const layoutOf = memo(layoutFrom)
  const repoByTop = new Map<string, Repo>()
  const found = new Map<string, FoundRepo>()
  for (const folder of folders) {
    const layout = layoutOf(existingFolder(folder))
    if (!layout) continue
    let repo = repoByTop.get(layout.top)
    if (!repo) {
      repo = repoFromLayout(layout)
      repoByTop.set(layout.top, repo)
    }
    const key = repo.root ?? repo.folder
    if (!found.has(key)) found.set(key, { ...repo, tops: new Map() })
    found.get(key)!.tops.set(folder, layout.top)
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
    const worktrees = worktreesOf(folder)
    if (worktrees.length > 0 && !clones.some(([first]) => first === worktrees[0])) clones.push(worktrees)
  }
  return clones
}

function worktreesOf(folder: string): string[] {
  const layout = gitLayout(folder)
  if (!layout || basename(layout.commonDir) !== ".git" || isBareConfig(layout.commonDir)) return worktreesViaCli(folder)
  const linked = linkedWorktrees(layout.commonDir)
  if (linked === null) return worktreesViaCli(folder)
  const mainTop = dirname(layout.commonDir)
  const result = new Set<string>(existsSync(mainTop) ? [onDisk(mainTop)] : [])
  for (const wt of linked) result.add(wt)
  return result.size > 0 ? [...result] : worktreesViaCli(folder)
}

function linkedWorktrees(commonDir: string): string[] | null {
  const wtRoot = join(commonDir, "worktrees")
  if (!existsSync(wtRoot)) return []
  try {
    const out: string[] = []
    for (const name of readdirSync(wtRoot)) {
      const wtMetaDir = join(wtRoot, name)
      const gitdirFile = join(wtMetaDir, "gitdir")
      if (!existsSync(gitdirFile)) continue
      const wtPath = dirname(resolve(wtMetaDir, readFileSync(gitdirFile, "utf8").trim()))
      if (existsSync(wtPath)) out.push(onDisk(wtPath))
    }
    return out
  } catch {
    return null
  }
}

function isBareConfig(commonDir: string): boolean {
  try {
    const cfg = readFileSync(join(commonDir, "config"), "utf8")
    return /^\s*bare\s*=\s*true\b/im.test(cfg)
  } catch {
    return false
  }
}

function worktreesViaCli(folder: string): string[] {
  const lines = git(folder, "worktree", "list", "--porcelain")?.split("\n") ?? []
  const listed = lines.flatMap((line) => (line.startsWith("worktree ") ? line.slice("worktree ".length) : []))
  // A worktree whose folder was deleted stays listed until git prunes it.
  return [...new Set(listed.filter((path) => existsSync(path)).map(onDisk))]
}

/** The one path of a file or folder that exists, as git gives it: without symlinks, and in the letter case that the disk has. */
function onDisk(path: string): string {
  return realpathSync.native(path)
}

/** A path on disk, as far as the file and its folders still exist. */
export function realPath(path: string): string {
  if (existsSync(path)) return onDisk(path)
  return dirname(path) === path ? path : join(realPath(dirname(path)), basename(path))
}

/**
 * Finds the top folder of the clone or worktree that holds a file or a folder, or
 * null outside any. It asks git only once for each, so it can look at many paths.
 * One that is gone has none: it may have been in a worktree removed since, inside another clone.
 */
export function topFinder(): (path: string) => string | null {
  return memo((path) => {
    if (!existsSync(path)) return null
    return gitLayout(path)?.top ?? null
  })
}

/**
 * The nearest folder at or above a path that can be entered, as git cannot start in any other. It is the path on disk:
 * the folders above a symlink are not those above the folder it leads to, where git looks.
 */
function existingFolder(path: string): string {
  while (!canEnter(path) && dirname(path) !== path) path = dirname(path)
  return onDisk(path)
}

/** True for a folder that can be entered. A path that the disk refuses, such as one too long, is no error: that would cost the Session. */
function canEnter(path: string): boolean {
  // Only a folder that can be entered has a "." in it.
  return path !== "" && existsSync(`${path}/.`)
}

/** Immutable cache: a commit SHA in a repo uniquely determines its oldest root commit. */
const rootCache = new Map<string, string | null>()

/** The oldest root commit HEAD reaches, by author date then SHA; null when HEAD has no commit yet. */
function oldestRoot(layout: GitLayout): string | null {
  const sha = headSha(layout)
  if (sha === null) return null
  const key = `${layout.commonDir}\0${sha}`
  if (rootCache.has(key)) return rootCache.get(key)!
  const raw = git(layout.top, "rev-list", "--max-parents=0", "HEAD")
  let result: string | null = null
  if (raw) {
    const shas = raw.split("\n")
    if (shas.length === 1) {
      result = shas[0]!
    } else {
      const dated = git(layout.top, "log", "--no-walk", "--format=%at %H", ...shas)
      if (dated) {
        const [oldest] = dated
          .split("\n")
          .map((line) => line.split(" ") as [string, string])
          .sort(([timeA, shaA], [timeB, shaB]) => Number(timeA) - Number(timeB) || shaA.localeCompare(shaB))
        result = oldest?.[1] ?? null
      }
    }
  }
  if (rootCache.size >= 4096) rootCache.clear()
  rootCache.set(key, result)
  return result
}

type ParsedHead = { kind: "symref"; ref: string } | { kind: "detached"; sha: string }

function readHead(gitDir: string): ParsedHead | null {
  try {
    const text = readFileSync(join(gitDir, "HEAD"), "utf8").trim()
    if (text.startsWith("ref: ")) return { kind: "symref", ref: text.slice(5).trim() }
    if (/^[0-9a-f]{40,64}$/.test(text)) return { kind: "detached", sha: text }
    return null
  } catch {
    return null
  }
}

function resolveRef(commonDir: string, ref: string, depth = 0): string | null {
  if (depth > 5) return null
  const loose = readLooseRef(commonDir, ref, depth)
  return loose !== undefined ? loose : readPackedRef(commonDir, ref)
}

function readLooseRef(commonDir: string, ref: string, depth: number): string | null | undefined {
  try {
    const text = readFileSync(join(commonDir, ref), "utf8").trim()
    if (text.startsWith("ref: ")) return resolveRef(commonDir, text.slice(5).trim(), depth + 1)
    return /^[0-9a-f]{40,64}$/.test(text) ? text : undefined
  } catch {
    return undefined
  }
}

function readPackedRef(commonDir: string, ref: string): string | null {
  const packed = join(commonDir, "packed-refs")
  if (!existsSync(packed)) return null
  try {
    for (const line of readFileSync(packed, "utf8").split("\n")) {
      const entry = parsePackedRefLine(line)
      if (entry && entry.ref === ref) return entry.sha
    }
  } catch {
    return null
  }
  return null
}

function parsePackedRefLine(line: string): { sha: string; ref: string } | null {
  if (!line || line[0] === "#" || line[0] === "^") return null
  const sp = line.indexOf(" ")
  return sp > 0 ? { sha: line.slice(0, sp), ref: line.slice(sp + 1) } : null
}

function headSha(layout: GitLayout): string | null {
  if (isReftable(layout.commonDir)) return git(layout.top, "rev-parse", "--verify", "HEAD")
  const head = readHead(layout.gitDir)
  if (!head) return git(layout.top, "rev-parse", "--verify", "HEAD")
  if (head.kind === "detached") return head.sha
  return resolveRef(layout.commonDir, head.ref)
}

/** Collects every ref under `prefix` (e.g. `refs/heads/`), with its resolved SHA, from loose refs and packed-refs. */
function collectRefs(commonDir: string, prefixes: string[]): Map<string, string> {
  const refs = new Map<string, string>()
  collectPackedRefs(commonDir, prefixes, refs)
  // Loose refs override packed-refs.
  for (const prefix of prefixes) {
    const root = join(commonDir, prefix)
    if (existsSync(root)) walkLooseRefs(commonDir, root, prefix, refs)
  }
  return refs
}

function collectPackedRefs(commonDir: string, prefixes: string[], refs: Map<string, string>): void {
  const packed = join(commonDir, "packed-refs")
  if (!existsSync(packed)) return
  try {
    for (const line of readFileSync(packed, "utf8").split("\n")) {
      const entry = parsePackedRefLine(line)
      if (entry && prefixes.some((p) => entry.ref.startsWith(p))) refs.set(entry.ref, entry.sha)
    }
  } catch {
    // ignore
  }
}

function walkLooseRefs(commonDir: string, dir: string, prefix: string, refs: Map<string, string>): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    const ref = `${prefix}${entry.name}`
    if (entry.isDirectory()) {
      walkLooseRefs(commonDir, full, `${ref}/`, refs)
    } else if (entry.isFile()) {
      const sha = resolveRef(commonDir, ref)
      if (sha) refs.set(ref, sha)
    }
  }
}

/** Names of all local branches in a repo (without `refs/heads/`), or null on reftable. */
export function listBranchNames(commonDir: string): string[] | null {
  if (isReftable(commonDir)) return null
  const refs = collectRefs(commonDir, ["refs/heads/"])
  return [...refs.keys()].map((ref) => ref.slice("refs/heads/".length))
}

/** Where a clone or worktree stands now, or stood at a `commit`. It only reads the repo. */
export function anchorOf(folder: string, commit?: { sha: string; branch: string | null }): Anchor {
  const layout = gitLayout(folder)
  const head = commit ? commit.sha : layout ? headSha(layout) : git(folder, "rev-parse", "--verify", "HEAD")
  const branch = commit ? commit.branch : branchOf(folder, layout)
  return {
    head,
    branch,
    mergeBase: mergeBaseOf(folder, layout, head),
  }
}

function mergeBaseOf(folder: string, layout: GitLayout | null, head: string | null): string | null {
  if (!head) return null
  if (layout && !isReftable(layout.commonDir)) {
    const { refs, refShas } = defaultBranchDirect(layout)
    if (refs.length === 0) return null
    // If every default branch ref already points at `head`, merge-base(head, ...refs) is `head`.
    if (refs.every((ref) => refShas.get(ref) === head)) return head
    return git(folder, "merge-base", head, ...refs)
  }
  const refs = defaultBranchViaCli(folder)
  return refs.length > 0 ? git(folder, "merge-base", head, ...refs) : null
}

/** The branch checked out in a clone or worktree, or null on a detached HEAD. */
export function branchOf(folder: string, knownLayout?: GitLayout | null): string | null {
  const layout = knownLayout === undefined ? gitLayout(folder) : knownLayout
  if (layout && !isReftable(layout.commonDir)) {
    const head = readHead(layout.gitDir)
    if (head?.kind === "detached") return null
    if (head?.kind === "symref") return head.ref.replace("refs/heads/", "")
  }
  return git(folder, "symbolic-ref", "HEAD")?.replace("refs/heads/", "") ?? null
}

/** The full SHA of the commit that `name` (a short SHA, a branch or a tag) stands for in a clone, or null when it has none. */
export function commitNamed(folder: string, name: string): string | null {
  return git(folder, "rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`)
}

/** The subset of `shas` that exist as commits in `folder`, checked in one git call. */
export function existingCommits(folder: string, shas: string[]): Set<string> {
  const present = new Set<string>()
  if (shas.length === 0) return present
  const out = gitWith(`${shas.join("\n")}\n`, folder, "cat-file", "--batch-check=%(objecttype)")
  if (!out) return present
  const lines = out.split("\n")
  for (let i = 0; i < shas.length; i++) {
    if (lines[i] === "commit") present.add(shas[i]!)
  }
  return present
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

/**
 * Where line `line` of a file comes from when the commit that added it there moved or copied it, from the same file or
 * another one it changed: as `blame`, but for the commit that first added it. Git follows only a block with enough
 * text, so it reads the whole file here: one line alone is mostly too short.
 */
export function blameMoved(file: string, line: number): Blamed | null {
  const entries = git(dirname(file), "-c", "core.quotePath=true", "blame", "-C", "--incremental", "--", basename(file)) ?? ""
  for (const [, sha, from, to, count, path] of entries.matchAll(/^([0-9a-f]{40,64}) (\d+) (\d+) (\d+)\n(?:.*\n)*?filename (.*)$/gm)) {
    const below = line - Number(to)
    if (below < 0 || below >= Number(count)) continue
    return { sha: /^0+$/.test(sha!) ? null : sha!, file: unquoted(path!), line: Number(from) + below }
  }
  return null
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
function defaultBranchDirect(layout: GitLayout): { refs: string[]; refShas: Map<string, string> } {
  const local = "refs/heads/"
  const { name: rName } = remoteInfo(layout)
  const remote = `refs/remotes/${rName ?? "origin"}/`
  const refShas = collectRefs(layout.commonDir, [local, remote])
  const allRefs = [...refShas.keys()]
  const refsOf = (name: string | undefined) => (name ? allRefs.filter((ref) => ref === `${local}${name}` || ref === `${remote}${name}`) : [])
  let remoteHead: string | undefined
  try {
    const raw = readFileSync(join(layout.commonDir, `${remote}HEAD`), "utf8").trim()
    if (raw.startsWith(`ref: ${remote}`)) remoteHead = raw.slice(`ref: ${remote}`.length)
  } catch {
    // no remote HEAD symref
  }
  const known = [remoteHead, "main", "master"].map(refsOf).find((found) => found.length > 0)
  if (known) return { refs: known, refShas }
  const locals = allRefs.filter((ref) => ref.startsWith(local))
  return { refs: locals.length === 1 ? locals : [], refShas }
}

function defaultBranchViaCli(folder: string): string[] {
  const local = "refs/heads/"
  const remote = `refs/remotes/${remoteNameViaCli(folder) ?? "origin"}/`
  const refs = git(folder, "for-each-ref", "--format=%(refname)", local, remote)?.split("\n") ?? []
  const refsOf = (name: string | undefined) => refs.filter((ref) => ref === `${local}${name}` || ref === `${remote}${name}`)
  const remoteHead = git(folder, "symbolic-ref", `${remote}HEAD`)?.replace(remote, "")
  const known = [remoteHead, "main", "master"].map(refsOf).find((found) => found.length > 0)
  if (known) return known
  const locals = refs.filter((ref) => ref.startsWith(local))
  return locals.length === 1 ? locals : []
}

let globalInsteadOfCache: { key: string; value: boolean } | null = null

function globalHasInsteadOf(): boolean {
  const home = process.env.HOME ?? homedir()
  const candidates = [join(home, ".gitconfig"), join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "git", "config")]
  const key = candidates
    .map((file) => {
      const st = statSync(file, { throwIfNoEntry: false })
      return st ? `${file}:${st.mtimeMs}:${st.size}` : ""
    })
    .filter(Boolean)
    .join("|")
  if (globalInsteadOfCache?.key === key) return globalInsteadOfCache.value
  const value = candidates.some(fileHasInsteadOf)
  globalInsteadOfCache = { key, value }
  return value
}

function fileHasInsteadOf(file: string): boolean {
  try {
    return /insteadof|\[include/i.test(readFileSync(file, "utf8"))
  } catch {
    return false
  }
}

function hasCustomGitConfigEnv(): boolean {
  const { GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT } = process.env
  return Boolean(GIT_CONFIG_GLOBAL || GIT_CONFIG_SYSTEM || GIT_CONFIG_PARAMETERS || GIT_CONFIG_COUNT)
}

/** Parses `[remote "<name>"]` URLs from a git config, returning null if includes/insteadOf/complex syntax requires git CLI. */
function parseConfigRemotes(config: string): Map<string, string | undefined> | null {
  if (/\[include|insteadof/i.test(config)) return null
  const remotes = new Map<string, string | undefined>()
  const state: { current: string | null } = { current: null }
  for (const rawLine of config.split("\n")) {
    if (!stepConfigLine(rawLine.trim(), state, remotes)) return null
  }
  return remotes
}

function stepConfigLine(line: string, state: { current: string | null }, remotes: Map<string, string | undefined>): boolean {
  if (!line || line[0] === "#" || line[0] === ";") return true
  if (line[0] === "[") return stepSectionLine(line, state, remotes)
  return state.current === null || recordRemoteUrl(line, state.current, remotes)
}

function stepSectionLine(line: string, state: { current: string | null }, remotes: Map<string, string | undefined>): boolean {
  const parsed = parseSectionHeader(line)
  if (parsed === "fallback") return false
  state.current = parsed
  if (parsed !== null && !remotes.has(parsed)) remotes.set(parsed, undefined)
  return true
}

function parseSectionHeader(line: string): string | null | "fallback" {
  const match = /^\[remote\s+"([^"\\]+)"\]$/i.exec(line)
  if (match) return match[1]!
  return /^\[remote\b/i.test(line) ? "fallback" : null
}

function recordRemoteUrl(line: string, remote: string, remotes: Map<string, string | undefined>): boolean {
  const match = /^url\s*=\s*(.+)$/i.exec(line)
  if (!match) return true
  const val = match[1]!.trim()
  if (/["\\#;]/.test(val)) return false
  if (remotes.get(remote) === undefined) remotes.set(remote, val)
  return true
}

/** The name and URL of `origin`, or of the first remote when there is no `origin`. */
function remoteInfo(layout: GitLayout): { name: string | undefined; url: string | null } {
  if (hasCustomGitConfigEnv()) return remoteInfoViaCli(layout.top)
  let config: string
  try {
    config = readFileSync(join(layout.commonDir, "config"), "utf8")
  } catch {
    return remoteInfoViaCli(layout.top)
  }
  const remotes = parseConfigRemotes(config)
  if (remotes === null) return remoteInfoViaCli(layout.top)
  if (remotes.size === 0) return { name: undefined, url: null }
  const name = remotes.has("origin") ? "origin" : [...remotes.keys()].sort()[0]
  if (!name) return { name: undefined, url: null }
  const url = remotes.get(name)
  return url === undefined || globalHasInsteadOf() ? { name, url: git(layout.top, "remote", "get-url", name) } : { name, url }
}

function remoteInfoViaCli(folder: string): { name: string | undefined; url: string | null } {
  const name = remoteNameViaCli(folder)
  return { name, url: name ? git(folder, "remote", "get-url", name) : null }
}

function remoteNameViaCli(folder: string): string | undefined {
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
