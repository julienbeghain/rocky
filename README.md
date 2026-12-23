![Rocky with the Hail Mary and Blip-A in orbit](docs/rocky-banner.jpg)

# rocky

> Your agent wakes up like Ryland Grace: no memory, a ship full of code. Rocky remembers why.

rocky keeps the reasoning behind a repo's code: what coding agents were asked, what they decided, and why. It runs locally, changes nothing in your repos, and pushes nothing to GitHub—it only reads from GitHub to follow a merged commit back to its PR ([Merges on GitHub](#merges-on-github)).

Terms follow [GLOSSARY.md](GLOSSARY.md); architectural decisions live in [docs/adr/](docs/adr/).

## Install

Requires **Node 24** and **pnpm**.

```sh
pnpm install
pnpm link --global   # puts `rocky` on your PATH
rocky install
rocky doctor
```

**`rocky install`** (idempotent; preserves existing hooks and settings):

- Adds five hooks (`SessionStart`, `PreToolUse`, `Stop`, `PreCompact`, `SessionEnd`) to user-level `settings.json` in every active Config folder, never in a repo's settings. Each runs `rocky hook <event>`.
  - `SessionEnd` gets a 60s timeout (Claude Code's 1.5s default cuts off long sessions).
  - `PreToolUse` runs only for `Read`, `Edit`, `Write`, and `Bash`, with a 5s timeout.
- Writes two rocky-owned skills into each Config folder, replacing any earlier version: `skills/rocky/SKILL.md` (`/rocky record`) and `skills/rocky-recall/SKILL.md` ([Recall skill](#recall-skill)).
- Treats a Config folder as active when it is `~/.claude`, `CLAUDE_CONFIG_DIR`, or a `~/.claude-*` folder containing a `settings.json`. Symlinked `settings.json` or `skills` folders are handled once via their target.

**`rocky doctor`** is read-only and checks every stored transcript against the Index:

- Prints `"Fist my bump."` when all hooks, skills, files, and Indexes are healthy.
- Otherwise reports each problem with its fix and exits 1: missing hook, `SessionEnd` without a timeout, missing/outdated command or recall skill, broken symlink, unreadable settings/session/commit file, or a missing/drifted Index (rebuilt with `rocky reindex`).

## Commands

All commands accept an optional `<repo folder>` (defaulting to the current directory) unless noted.

| Command | Purpose |
| --- | --- |
| `rocky install` / `rocky doctor` | Install hooks and skills / verify setup and store health |
| `rocky watch` / `rocky ignore` | Watch a repo or permanently skip asking ([Watching](#watching)) |
| `/rocky record <repo>` | Record the current session with a Note ([Recording on request](#recording-on-request)) |
| `rocky pending [--record <id>]` | List or record unrecorded sessions from the last 30 days ([Pending](#pending-and-older-sessions)) |
| `rocky load [--since YYYY-MM-DD] [--all] [--yes]` | Import older Claude Code transcripts ([Loading older sessions](#pending-and-older-sessions)) |
| `rocky snapshot [--repo <dir>] --note "<note>"` | Take a manual Snapshot with a Note ([Snapshots](#snapshots)) |
| `rocky log` / `rocky petrova` | List a repo's Snapshots and Notes, oldest first ([Snapshots](#snapshots)) |
| `rocky show <sha \| session:turn>` | Show sessions behind a commit, or one turn in short form ([Commits](#commits)) |
| `rocky why <file>:<line>` | Show the Turn that wrote a line ([Why](#why)) |
| `rocky search "<text>" [--repo <dir>]` | Search titles, turns, and Notes ([Search](#search)) |
| `rocky mark <secret\|personal\|client> <text>` | Manually mark sensitive text (`-` reads stdin) ([Sensitive marks](#sensitive-marks)) |
| `rocky rescan` / `rocky relink` / `rocky reindex` | [Re-scan marks](#sensitive-marks) / [re-link lines](#why) / [rebuild Index](#index) |
| `rocky forget <session-id> [--yes]` | Delete a session and its links from this repo's store ([Forgetting](#forgetting-a-session)) |

## Recording

### Watching

On your first session in an unanswered repo, the agent asks once: `"Watch human-hum, question?"` Answer in-session or from a terminal:

```sh
rocky watch [<repo folder>]    # "You sleep. I watch. (human-hum)"
rocky ignore [<repo folder>]   # never asked again
```

Unanswered repos ask again next session. One answer covers every clone and worktree of the repo.

### Automatic recording

In a Watched repo, rocky records any session that edits a file or makes a commit there, starting at the end of the first turn that does. At each `Stop`, `PreCompact`, and `SessionEnd`, it appends new transcript lines—including subagent runs.

- A session editing multiple watched repos is stored in full in each; repos it only read get nothing.
- Unwatched repos and read-only sessions are not stored unless requested.

What counts as a change:

- **Edit / Write**: a non-error `Edit` or `Write` call (main session or subagent run). Failed edits do not count.
- **Bash**: a file changed by a Bash call (script, `sed`, formatter, etc.), even if the command failed—detected via Claude Code (2.1.280+) result records, with three limits:
  1. Subagent Bash calls and most Bash calls in sessions started outside a git repo have no file-change record (handled as **Scripts** below).
  2. Git commands bringing content in (`git pull`, `git merge`, `git stash pop`, branch checkouts) never count as edits, whatever else they do.
  3. Files also modified by an `Edit`/`Write` call during the command (in any recorded session) are excluded because the record spans that whole window; manual edits you make during it do count.
- **Script**: a multi-line Bash command with no file-change record. Counts when, at turn end, git shows uncommitted lines (or lines added by a commit since) in a watched clone/worktree the command visited or named, one appears verbatim in the command text, and the command names that file. Unrecorded `sed -i`, deleted folders, and variable-only paths go unseen.
- **Commit**: a Bash call ran `git commit` and one of the repo's reflogs shows the commit.

### Recording on request

To keep a session rocky would not record automatically (grilling, research, review), type:

```
/rocky record <repo>   # a folder, or a name the agent resolves
```

The agent writes a Note and runs `rocky record [<repo folder>] --note "<note>"`. The entire session (past and future turns) is recorded in that repo regardless of watch status, edits, or where it started (including outside any git repo), and gets a Snapshot carrying the Note—just like `rocky snapshot`.

### Pending and older sessions

**Record a session you forgot:**

```sh
rocky pending [<repo folder>]                         # unrecorded sessions from the last 30 days, oldest first
rocky pending [<repo folder>] --record <session id>   # "Amaze! Session 3f2a… recorded in human-hum."
```

Lists every unstored session that started in or edited the repo (watched, ignored, or unanswered) after its first turn ends, showing start time, id, start folder, and first prompt. Sessions started outside any git repo that edited none are omitted. rocky does not keep their transcripts: once Claude Code purges the source (30 days by default), the entry says `"no longer recordable"`. Recording this way takes no Snapshot since the repo has moved on.

**Import pre-install or pre-watch sessions** from transcripts Claude Code still retains:

```sh
rocky load [<repo folder>] [--since <YYYY-MM-DD>] [--all]         # dry run: lists matching sessions
rocky load [<repo folder>] [--since <YYYY-MM-DD>] [--all] --yes   # "Amaze! 8 sessions loaded into core, behind 53 commits."
```

Matches unstored sessions that edited or committed in the repo with a last line on or after `--since` (default: 30 days ago); `--all` adds sessions that only started there. Each session is stored whole, linked to its commits and lines, and given a Snapshot at each commit. Re-running skips stored sessions; loading does not watch the repo; continuing a loaded session keeps appending.

Three limits:
1. Transcripts already purged by Claude Code (30 days default) cannot be loaded.
2. Commits only link while still present in a worktree or branch reflog (90 days git default).
3. Forgotten sessions reappear here as long as Claude Code keeps their transcript.

## Snapshots

A Snapshot marks a point in a recorded session. rocky takes one automatically at each linked commit, before compaction, and at session end. An agent can take one manually with a Note covering what was decided, rejected, left open, and verified:

```sh
rocky snapshot [--repo <repo folder>] --note "<note>"   # "Fist my bump. Snapshot 3fa9c1d2e4b5 taken in human-hum."
```

Uses `CLAUDE_CODE_SESSION_ID` (so it fails in a plain terminal), defaults to the current folder, and records the session on request if not already recorded.

Each Snapshot records an **Anchor** (`HEAD`, branch, and merge-base with the default branch—`HEAD` when on it) without creating any git commit, ref, or file:

- **Default branch:** remote `HEAD`, else `main`/`master`, else the sole local branch.
- **Source:** commit Snapshots use the commit's SHA, branch, and time; other automatic Snapshots read the last-edited clone/worktree; manual ones read the named folder.

```sh
rocky log [<repo folder>]       # repo's Snapshots oldest first, with Notes
rocky petrova [<repo folder>]   # alias
```

Each entry ends with `Raw transcript: gzip -dc '…/transcript.jsonl.gz'`.

## Commits

rocky links commits to sessions without git hooks, trailers, notes, or refs. At `Stop`, `SessionStart`, `PreCompact`, `SessionEnd`, and on-request recording, it scans `HEAD` reflogs across all known worktrees of all known clones plus every branch reflog for new commits. Commits made in a plain terminal link at the next turn end or session start.

A commit links to:

- **The committing session** (main session or subagent run) that ran `git commit`—matched by the SHA git printed, or for quiet/background commits by timestamp and worktree (or timestamp alone when the folder is a variable). Background calls span until Claude Code marks them done (in any session transcript) or `TaskStop`.
- **Every recorded session with uncommitted edits** in that worktree to files changed by the commit. An edit stays uncommitted until the first commit modifying its file; it becomes uncommitted again if `git reset` drops that commit off the branch and a new commit restores at least one removed line or the full file (unless any branch or the new commit still contains the reset commit). A Script counts as an edit of each file it names when its text holds a line the commit added there.

**Removed worktrees:** When a helper commits in a worktree deleted right after merge, the branch reflog outlives the worktree's `HEAD` reflog. For branch-reflog-only commits, rocky infers the worktree folder from concurrent `git commit` runs (across stored sessions) or edits that wrote the commit's lines, then links the committing session and matching uncommitted-edit sessions there. Ambiguous matches (two runs, no distinguishing line) stay unlinked.

**Rewrites:** Each linked session gets a Snapshot at the commit. `git commit --amend` and rebase copy links to the new commit with no duplicate Snapshot (the old commit keeps its links). Fixup and squash merge both commits' links onto the result.

**Uncovered cases:**
- Commits made by a script whose agent command does not mention `git commit` link only via their edits.
- Quiet commits in another repo named only by a variable are not linked.
- Commits in a worktree removed before the next turn end are not linked if the branch is also deleted, on a detached `HEAD`, or copied by a rebase there.
- Amending or rebasing the repo's root commit creates a new repo identity for rocky (stores are keyed by root commit).

```sh
rocky show <sha> [<repo folder>]            # sessions behind a commit, with Snapshots, Notes, and transcript commands
rocky show <session:turn> [<repo folder>]   # one turn in short form, as named by rocky search
```

`<sha>` accepts short SHAs and git revspecs like `HEAD~2`. Unlinked commits fall back to [Merges on GitHub](#merges-on-github).

## Why

```sh
rocky why <file>:<line>   # <file> relative to current folder
```

Uses `git blame` to find the commit that added the line, then prints the Turn that wrote it (no model involved): the owner's prompt (`>`), agent text, one line per tool call (with file relative to call cwd, or command), and the command to read that Turn's raw transcript lines.

```
Amaze! Turn found: line 1 of README.md, in commit 1a2b3c4d5e of human-hum, came from turn 3 of session 3f2a….
> Make it say goodbye.
I will change the greeting.
  Edit(README.md)  <- wrote this line
  Bash(git commit -qam 'Say goodbye')
Done.
Raw transcript of this turn: gzip -dc '…/sessions/3f2a…/transcript.jsonl.gz' | sed -n '12,18p'
```

Tool outputs, thinking, and Claude Code prompt injections (reminders, background notices, `!` command output) are omitted. Turns triggered by a background notice display the owner's last prompt before it.

**How lines link to Turns** (computed when the commit is linked):

- **Direct edits:** Matches the last edit to that file (before the commit, in a linked session) whose added lines contain the exact line:
  - `Edit` uses its patch record (subagent `Edit` lacks one, so it uses `new_string`—partial-line edits do not match).
  - `Write` uses its full content.
  - `Bash` uses its Claude Code result record (capped at 5 files; beyond 5, falls back to the command's own lines). Formatter-rewritten lines link to the formatter's Turn.
  - Punctuation-only lines (no word characters, e.g. `}`) follow the preceding line when added by the same edit.
- **Script fallback:** Unmatched lines check multi-line Bash commands without a file-change record that mention the filename (basename) and contain the exact line. The longest consecutive run wins (ties go to earliest). Measured at 96% accuracy on 5,844 lines with known writers.
- **No matching edit** (hand-edited after the agent, or merge lines): prints the commit's linked sessions with Snapshots, Notes, and transcript commands instead.
- **Moved lines:** Follows moves within or across files via `git blame -C` (even when retyped), answering from the original commit. Git requires ≥40 alphanumeric characters between files, so small standalone moves are not followed. Newly written lines that merely resemble older ones keep their Turn (the older line was not removed).
- **Uncommitted / brand-new commits:** Uncommitted lines are explained from the calling Claude Code session's transcript (`CLAUDE_CODE_SESSION_ID`); a plain terminal reports them as uncommitted. Newly committed lines have no linked session until the next turn end.

Line links are stored as of the day the commit was linked. After upgrading rocky, re-run line linking across already-linked sessions (adds no new sessions or Snapshots; commits pruned from clones keep existing links):

```sh
rocky relink [<repo folder>]   # "Amaze! Linked the lines of 12 commits of human-hum again: 340 lines link to a Turn, 190 did before."
```

## Merges on GitHub

When GitHub merges a PR ("Squash and merge", "Rebase and merge", or a merge commit), it creates new commits on the default branch that rocky never saw made locally. When `rocky show` or `rocky why` encounters an unlinked commit in a repo with a remote, it queries GitHub via `gh api` (GET only; nothing stored; re-queried each time) and answers from the PR's original commits:

```
Amaze! Commit 1a2b3c4d5e of human-hum (merged from PR #12 on GitHub) has 2 sessions behind it.
Amaze! Commit 6f7a8b9c0d of human-hum (rebased from 5e4d3c2b1a in PR #13 on GitHub) has 1 session behind it.
```

- **Squash / merge commit:** `rocky show` combines sessions from all PR commits (up to GitHub's 250-commit limit). `rocky why` matches the line's text to the last edit among edits linked by the PR's commits (so a later full-file `Write` wins), falling back to the sessions if unmatched.
- **Rebase and merge:** Maps each new commit to its single original PR commit by author, date, and subject (works even if the default branch moved, empty commits were dropped, or local originals are gone). Ties are broken by changed lines; if still ambiguous (e.g. originals unavailable locally), rocky lists the candidate commits and returns no session.
- **Requirements & failures:** `gh` must be logged in, and the commit must exist locally (`git pull`/`git fetch` first). rocky must have seen the PR's original commits—commits rebased by GitHub's "Update branch" or made on another machine have no linked session. If no PR matches, originals have no sessions, or `gh` is missing/offline/logged out, rocky reports why and exits 0.

## Search

```sh
rocky search "<text>" [--repo <repo folder>]   # top 10 matches, best first
```

Searches session titles, turns (owner prompts and agent text, subagent runs included), and Notes within the target repo. Thinking, tool calls, and tool results are excluded. Matches whole words (case-insensitive, at least one word), ranked by word rarity, repetition, and brevity.

```
3f2a91c4:2  Note  2026-12-07, 6 days old  on main  ran before it 12 Bash, 5 Read, 3 Edit
    Decided: teal. Rejected: salmon, too loud.
To read one in short: rocky show <session:turn>
```

Results stay compact for agent context:

- **Ref:** shortest unique session prefix + turn (`3f2a91c4/agent-<id>:1` for subagents; Notes use their turn; title matches use turn 1). Pass to `rocky show <session:turn>` for the short turn view (prompt, agent text, tool call lines, Notes, and raw transcript command).
- **Metadata:** kind (`Session`, `Turn`, `Note`), date/age, Snapshot branch, and snippet.
- **Tool counts:** top 3 tools by count (calls made in that turn for a Turn; prior session + subagent calls for a Note). They indicate what ran, not proof of claims—`"I checked production"` beside `ran no tool, so checked nothing` has no backing; beside `ran 3 Bash`, inspect the turn.

## Recall skill

`rocky install` provides the `rocky-recall` skill (also invocable via `/rocky-recall`) so agents use rocky automatically—without asking permission for these read-only commands:

- **`rocky why`** (preferred starting point for existing code—exact and low-context): when asked why code exists, before editing unfamiliar code, and on changed lines during PR/commit reviews.
- **`rocky show`**: on each commit in a PR/commit review, and to inspect a `rocky search` match.
- **`rocky search`**: before adding new code (no lines yet) and when asked what was decided about a topic.

To ensure agents notice available records, two hooks inject lightweight nudges:

- **`SessionStart`** (in watched repos with recorded sessions, and again after `/clear` or compaction; preserved on resume):
  ```
  rocky has records of past sessions on this repo. Before you design or change code, use the rocky-recall skill.
  ```
- **`PreToolUse`** (first time a session or subagent run opens, edits, or names a file with recorded line links; never blocks; up to 3 files per call, rest on the next):
  ```
  rocky recorded why lines of src/recorder.ts were written. Before you change some, run `rocky why <file>:<line>` on them.
  ```
  Because agents see this alongside the tool result, it arrives too late on an `Edit` (most files are read first). Bash commands match literal filenames and miss variables or globs like `*.ts`.

The skill also sets trust rules: verify claims about code in the code itself, and mark claims about production, external services, or people as unverified (with date and session) until checked.

## Sensitive marks

As rocky records a session, it scans new transcript lines and Snapshot Notes for secrets, personal data, and client names. Text is never altered—marks control what will be hidden when reasoning is shared (not implemented yet).

- **secret:** API keys, tokens, private keys, passwords, connection strings, random/high-entropy strings, plus:
  - *By source* (`by: secret-source`): entire results of secret-printing commands (`printenv`, `security find-generic-password`), reads/writes/attachments of secret files (`.env`, `.pem`, `~/.ssh/`), later calls reading their output, and user `!` command output.
  - *By value* (`by: env-value`): values from the repo's `.env` files, read into memory at scan time only (never saved to the store or `rocky.log`). Reflects current file contents; skips `.env.example`, unreadable files, values under 12 chars, and address/label keys.
- **personal:** emails, phone numbers, street addresses, UK National Insurance numbers.
- **client:** names listed in `~/.local/share/rocky/clients.txt` (one per line, `#` comments). Case-insensitive whole-word match; spaces also match `-` and `_` (`Tau Ceti` matches `tau-ceti`).

Manual marks (case-sensitive exact match across stored sessions, Notes, and future sessions) and rescanning:

```sh
rocky mark <secret|personal|client> <text> [<repo folder>]   # "Understand. Marked as client in human-hum: 8 places in 2 sessions. …"
pbpaste | rocky mark secret -                                # stdin keeps secrets out of shell history
rocky rescan [<repo folder>]                                 # "Amaze! Scanned human-hum again: 4 new marks in 12 sessions."
```

`rocky rescan` re-scans stored sessions with current detectors, client rules, and `.env` values (adds marks, removes none).

Scans run after transcript writes (~4 MB/s), so a failed scan loses nothing and retries next turn end. Texts too large to parse (many MB) are marked `secret` whole (`by: unscanned`). Only transcripts and Notes are scanned (`session.json`, `repo.json`, and `pending/` prompts are not).

## Store

The store is part of rocky's public interface—you and your agents can inspect and grep it directly, and layout changes ship with migrations. Every directory is `700` and every file is `600`.

```
~/.local/share/rocky/
  rocky.log                          hook errors (no payload/message) and damaged-index rebuild notices
  clients.txt                        user-maintained client rules (read-only for rocky)
  blip-a/<root-sha>/                 one store per repo (folder-<hash>/ until first commit)
    repo.json                        display name, remote URL, watch answer
    hand-marks.json                  manually marked texts: kind, text
    index.sqlite                     searchable, rebuildable Index of the files below
    worktrees.json                   last seen HEAD move per worktree (sha, at, action, detail)
    branches.json                    last seen move per branch, by clone and name
    reminded/<session-id>/           empty marker file per file reminded of, cleared at session end
    unindexed/<id>.json              in-flight write marker; removed once index.sqlite catches up
    commits/<sha>.json               sha, at, worktree, files, from (rewritten commits), sessions, hunks
    sessions/<session-id>/
      session.json                   id, agent, transcript path, requested folder, copied byte/hash stats
      transcript.jsonl.gz            unredacted transcript (minus agent-opened/taken pictures)
      subagents/agent-<id>.jsonl.gz  subagent run transcripts (same format)
      snapshots/<snapshot-id>.json   id, at, kind (by-hand|commit|pre-compact|session-end), anchor, note
      marks.json                     per-file scanned line count + sensitive marks for transcripts and Snapshots
    pending/<session-id>.json        unrecorded session: id, folder, started, first prompt, transcript path
```

### Storage details

- **Repo identity:** Keyed by the repo's oldest root commit so clones, worktrees, and renamed remotes share one store. Display name comes from the remote URL's last segment (or folder name). Repos with no commits start under `folder-<hash>/` (with folder recorded in `repo.json`) and migrate to `<root-sha>/` after the first commit.
- **Transcripts & pictures:** Appended as gzip members at each turn end (`gzip -dc transcript.jsonl.gz` outputs every line in order; lines Claude Code is still writing wait for the next turn end). Agent-opened or captured images (PNG, JPEG, GIF, WebP in tool results—including path-named images opened by the agent) are replaced with `[picture not kept by rocky: 120 KB]`, saving ~1/3 of store size; they are unscannable, unused by rocky, and gone once Claude Code purges its source (older stored lines keep theirs). User-pasted images and PDFs are kept.
- **Incremental sync:** `session.json` tracks `source` bytes copied, `stored` size, and `hash` (while stored equals source). If source and stored diverge (omitted images or rewritten source), rocky re-reads the stored file at turn end so marks and Index stay aligned. Deleted or truncated stored files re-copy from the start on the next turn end. `requested` holds the target clone/worktree for on-request sessions. A session's `pending/` file is deleted once recorded.
- **Snapshots, commits & marks:**
  - In a Snapshot `anchor`, `head` is null before the first commit, `branch` is null on detached `HEAD`, and `mergeBase` is null without a default branch or shared commit. Only manual Snapshots have `note`.
  - In a commit file, `at` is commit time (preserved across rebases). Each entry in `hunks` records `{ file, start, end (inclusive), session, run (null or agent-<id>), turn, call }`. Deleting `worktrees.json` and `branches.json` is safe: rocky re-scans reflogs without duplicating links.
  - `marks.json` stores each transcript's `scanned` line count plus marks (`line` 1-based, byte `start`..`end` exclusive, `kind`, `by`) without repeating sensitive text. `hand-marks.json` stores manual texts so future sessions match them.
- **Measured size:** A 3.4 MB transcript (1 subagent run) takes 0.8 MB stored; a 24.8 MB session (14 subagent runs) takes 6.0 MB.

### Index

`index.sqlite` holds six tables (`run` is `""` for main transcript, `agent-<id>` for subagents):

| Table | Columns |
| --- | --- |
| `sessions` | `id, agent, cwd, started, ended` |
| `turns` | `session, run, turn, at, prompt` |
| `edits` | `session, run, turn, call, file, at, until, added` (`until` set for Bash window; `added` is JSON list) |
| `scripts` | `session, run, turn, call, at, text, cwd` |
| `commits` | `session, sha` |
| `texts` | `text, kind, session, run, turn, snapshot, at, calls` (full-text table for `rocky search`; `calls` is JSON tool/count list) |

Delete or rebuild the Index anytime:

```sh
rocky reindex [<repo folder>]   # "Amaze! Index rebuilt for human-hum: 12 sessions."
```

Damaged Indexes rebuild automatically on first access (silently on stdout; logs `rocky rebuilt the Index of <repo>: it was damaged.` to `rocky.log`). Interrupted hooks leave markers in `unindexed/` that the next Index user reconciles. If a store file is unreadable, rebuilds fail (hooks log the error) until you fix the file `rocky doctor` reports.

### Forgetting a session

```sh
rocky forget <session-id> [<repo folder>]         # dry run: asks, deletes nothing
rocky forget <session-id> [<repo folder>] --yes   # "Session <session-id> is gone from human-hum. rocky forgets."
```

Removes the session folder (with Snapshots and Notes), its commit/line links, and its Index rows in this repo only. Copies in other repos and Claude Code's own transcript remain. End the session first—an open session will be re-recorded or re-listed at its next turn end.

## Hooks

`rocky hook <event>` reads the hook payload from stdin and always exits 0 so it never blocks the agent. Sessions closed before their first prompt have no transcript and store nothing. Errors log to `~/.local/share/rocky/rocky.log` with error kind, location, and session id only—never the error message or payload, which may contain secrets.

| Event | What it does |
| --- | --- |
| `SessionStart` | Prompts watch question (unanswered repo) or injects recall context (watched repo with records); links new commits |
| `PreToolUse` | Reminds agent of files with recorded line links (`Read`/`Edit`/`Write`/`Bash`); records only which files were reminded |
| `Stop` | Records session (or updates `pending/`); links new commits; scans sensitive marks |
| `PreCompact` | Same as `Stop`, plus takes a `pre-compact` Snapshot for recorded sessions |
| `SessionEnd` | Same as `Stop`, plus takes a `session-end` Snapshot for recorded sessions |

## Develop

```sh
pnpm check   # typecheck, tests, fallow
```

| Path | Role |
| --- | --- |
| `bin/rocky.ts` | Thin CLI wrapper; wires the `gh` adapter |
| `src/main.ts` | Single entry point: `main(argv, { stdin, env, cwd, github })` |
| `src/claude-code.ts` | Owns all Claude Code transcript and hook formats |
| `src/recorder.ts` | `handle(event)` — sole writer to the store |
| `src/watcher.ts`, `src/rebase.ts` | Reflog commit discovery; rebase pairing (also for GitHub "Rebase and merge") |
| `src/linker.ts` | Commit-to-session and line-to-Turn linking rules |
| `src/store.ts` (`src/store/`) | All store file, Index, and log I/O (`src/store/` is private to `src/store.ts`) |
| `src/github.ts` | GitHub port: commit → merged PR and its original commits |
| `src/marks.ts`, `src/sources.ts`, `src/env-values.ts`, `src/secrets.ts`, `src/personal.ts` | Pure sensitive-mark scanner, secret-source & `.env` value detection, secret and personal-data detectors |
| `src/voice.ts` | All user-facing strings |
| `skills/rocky/SKILL.md`, `skills/rocky-recall/SKILL.md` | `/rocky record` and recall skills |

**Testing:** Drives `main` against a temp `HOME` and temp git repos (`src/testing/harness.ts`), with GitHub faked at its port (`gh` faked on `PATH` for adapter tests), clock controlled via `ROCKY_NOW`, scrubbed real transcripts (`src/testing/fixtures/claude-code/`, see its README), and synthetic transcripts (`src/testing/transcript.ts`).

**Credits & licences:** `src/sources.ts`, `src/env-values.ts`, and some patterns in `src/secrets.ts` are adapted from [Threadbear](https://github.com/mikecann/threadbear) (MIT, Copyright (c) 2026 Mike Cann). Secret passes in `src/secrets.ts` are ported, and email/phone/street-address rules in `src/personal.ts` are adapted, from [Entire's CLI](https://github.com/entireio/cli) (MIT, Copyright (c) 2026 Entire Inc.). Each licence remains at the top of the files it covers.
