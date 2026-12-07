Your agent wakes up like Ryland Grace: no memory, a ship full of code. Rocky remembers why.

# rocky

rocky keeps the reasoning behind a repo's code: what coding agents were asked, what they decided and why. It runs on your machine, changes nothing in your repos and pushes nothing to GitHub. Terms follow [GLOSSARY.md](GLOSSARY.md); the big decisions are in [docs/adr/](docs/adr/).

## Install

Needs Node 24 and pnpm.

```sh
pnpm install
pnpm link --global   # puts `rocky` on your PATH
rocky install
rocky doctor
```

`rocky install` adds four hooks (SessionStart, Stop, PreCompact, SessionEnd) to the user-level settings of each Claude Code config folder in use, and to no repo's settings. Each hook runs `rocky hook <event>`. Running it again changes nothing. It keeps every hook and setting already there.

A config folder is in use when it is `~/.claude`, the folder `CLAUDE_CONFIG_DIR` names, or a `~/.claude-*` folder that holds a `settings.json`. A `settings.json` that is a symlink to another is handled once, through its target.

`rocky doctor` says "Fist my bump." when every hook is in place and every repo's index matches its store files. Otherwise it names each problem with its fix, and exits 1: a missing hook, a broken symlink, an unreadable settings file, a stored session or a commit's file it cannot read, or an index that has drifted from the files (or is missing), which `rocky reindex` rebuilds. It reads every stored transcript to compare, and changes nothing.

## Watching

At the first session in a repo, the agent asks you once: "Watch human-hum, question?" Answer it, or from a terminal:

```sh
rocky watch [<repo folder>]    # "You sleep. I watch. (human-hum)"
rocky ignore [<repo folder>]   # never asked again
```

The folder defaults to the current one. With no answer, the question comes again at the next session in that repo. One answer covers every clone and worktree of the repo.

## Recording

In a watched repo, rocky records every session that edits a file or makes a commit there, from the end of the first turn that does. At each turn end (the Stop hook), before compaction (PreCompact) and at session end, it adds the transcript lines written since the last time, its subagent runs' included. A session that changes two watched repos is stored in full in each; a repo it only read gets nothing. A session in a repo you did not watch, or one that changes nothing, is not stored.

The exception is a session whose agent takes a Snapshot by hand (see **Snapshots**). It is recorded in the repo the Snapshot names, watched or not and whatever it edits, and each later turn is added there too.

An edit is an Edit or Write call whose result is not an error, in the session or in any of its subagent runs. A failed edit does not count, and nor does a file changed through Bash. A commit counts when a Bash call ran `git commit` and the repo's reflog shows the commit.

## Snapshots

A Snapshot marks a point in a recorded session. rocky takes one at each commit linked to the session (see **Commits**), before each compaction and at session end. An agent takes one by hand, with a Note on what was decided, rejected, left open and verified:

```sh
rocky snapshot [--repo <repo folder>] --note "<note>"   # "Fist my bump. Snapshot 3fa9c1d2e4b5 taken in human-hum."
```

It marks the Claude Code session that runs the command (`CLAUDE_CODE_SESSION_ID`), so it fails in a plain terminal. The folder defaults to the current one.

Each Snapshot has an Anchor, its place in the repo's history: the commit at `HEAD`, the branch, and the merge-base, which is the last commit shared with the default branch. On the default branch, the merge-base is `HEAD`. A Snapshot at a commit has that commit, the branch it was made on, and the time it was made. Any other automatic Snapshot reads them in the clone or worktree the session edited last; one made by hand, in the folder it names. The default branch is the remote's `HEAD`, else `main` or `master`, else the only local branch. rocky only reads the repo: a Snapshot makes no commit, ref or file there.

```sh
rocky log [<repo folder>]       # the repo's Snapshots, oldest first, with their Notes
rocky petrova [<repo folder>]   # the same
```

## Commits

rocky links each commit to the sessions behind it, with no git hook, trailer, note or ref. At each turn end and session start in a repo (and before compaction, at session end and at `rocky snapshot`), it reads the reflog of `HEAD` in each worktree, and looks at the commits made since the last time. So a commit you make from a terminal is linked at the next turn end of an open session, or at the next session start. A commit links to:

- the session that ran `git commit`, itself or through a subagent run;
- each recorded session with uncommitted edits, in that worktree, to the files the commit changed. An edit is uncommitted until the first commit after it that changes its file.

Each session linked gets a Snapshot at the commit. After `git commit --amend` or a rebase, the new commit has the links of the old one, and those sessions get no second Snapshot. The old commit keeps its links too. A fixup or a squash puts the links of both commits on the one they become. 
Two cases are not covered. A worktree takes its reflog with it when it is removed, so a commit made in one that is gone before the next turn end is not linked. And amending or rebasing the repo's first commit makes a new repo for rocky, as a store is named by that commit.

```sh
rocky show <sha> [<repo folder>]   # the sessions behind a commit, with all their Snapshots and Notes
```

`<sha>` can be short, or any name git knows, such as `HEAD~2`. When a commit has no session behind it, rocky says so.

## Store

The store is part of rocky's interface: you and your agents can open and grep it without rocky, and a change to its layout comes with a migration.

```
~/.local/share/rocky/
  rocky.log                          hook errors, never the payload
  blip-a/<root-sha>/                 one store per repo
    repo.json                        display name, remote URL, watch answer
    index.sqlite                     a cache of the files below; rocky reindex rebuilds it
    worktrees.json                   the last move of HEAD rocky saw in each worktree, by folder (sha, at, action, detail)
    commits/<sha>.json               a linked commit: sha, at, worktree, files (those it changed), sessions (the ids linked to it)
    sessions/<session-id>/
      session.json                   id, agent, transcript (the source path), requested (see below), copied (how much of each file is stored)
      transcript.jsonl.gz            the session's transcript, byte for byte
      subagents/agent-<id>.jsonl.gz  each subagent run's transcript, byte for byte
      snapshots/<snapshot-id>.json   id, at, kind (by-hand, commit, pre-compact or session-end), anchor (head, branch, mergeBase), note
```

Each store is named by the repo's root commit (the oldest, if it has several), so a re-clone, a worktree or a renamed remote finds the same store. `repo.json` holds the display name (the remote URL's last part, or the folder name), the remote URL and your watch answer. A repo with no commits is stored under `folder-<hash>/`, with its folder in `repo.json`; the next time rocky looks at the repo after its first commit, it moves the store to `<root-sha>/`.

A transcript is stored whole and unredacted, as Claude Code wrote it. Each turn end appends the new lines as one more gzip member, so `gzip -dc transcript.jsonl.gz` prints the exact source lines; a last line Claude Code is still writing waits for the next turn end. `session.json` counts, for each stored file, the source bytes copied (`source`) and the stored file's size after them (`stored`). `requested` is there only when a Snapshot made by hand asked to record the session: it is the clone or worktree that Snapshot named.

In a Snapshot's `anchor`, `head` is null before the first commit, `branch` is null on a detached `HEAD`, and `mergeBase` is null when rocky finds no default branch or no shared commit. Only a Snapshot made by hand has a `note`.

In a commit's file, `at` is when the commit was made, and a commit that a rebase copied keeps the time of the old one. Deleting `worktrees.json` is safe: rocky then looks at every commit the reflogs still hold, and links none twice.

Every folder in the store is readable only by you (700), and every file too (600).

`index.sqlite` has four tables, rebuilt from the files at any time: `sessions` (id, agent, cwd, started, ended), `turns` (session, run, turn, at, prompt), `tool_calls` (session, run, turn, id, tool, file, ended) and `commits` (session, sha). `run` is empty for the main transcript and `agent-<id>` for a subagent run; `file` is the file a tool call edited, and `ended` is when its result came back. Delete the index whenever you like:

```sh
rocky reindex [<repo folder>]   # "Amaze! Index rebuilt for human-hum: 12 sessions."
```

Sessions are kept until you delete one:

```sh
rocky forget <session-id> [<repo folder>]         # asks, and deletes nothing yet
rocky forget <session-id> [<repo folder>] --yes   # "Session <session-id> is gone from human-hum. rocky forgets."
```

It deletes the session's folder, with its Snapshots and their Notes, its links to commits, and its rows in the index (a damaged index is rebuilt). Only this repo's store changes: a session recorded in two repos has a copy in each. Claude Code's own transcript stays. End a session before you forget it: while it is open, its next turn end can record it again.

One real session, measured: 3.4 MB of transcript (with one subagent run) takes 0.8 MB in the store; a long one of 24.8 MB (14 subagent runs) takes 6.0 MB.

## Hooks

`rocky hook <event>` reads the hook payload from stdin. At SessionStart in a repo with no answer, it prints context that tells the agent to ask the watch question. At Stop, PreCompact and SessionEnd, it records the session as **Recording** describes; the last two also take a Snapshot. At all four, it links new commits as **Commits** describes. It always exits 0, so it never blocks the agent. Errors go to `~/.local/share/rocky/rocky.log`, without the payload, which can hold secrets.

## Develop

```sh
pnpm check   # typecheck, tests, fallow
```

The CLI enters through one function, `main(argv, { stdin, env, cwd })` in `src/main.ts`; `bin/rocky.ts` is a thin wrapper. `src/claude-code.ts` owns every Claude Code format, `src/recorder.ts` (`handle(event)`) is the only writer to the store, `src/watcher.ts` finds new commits in the reflogs (`src/rebase.ts` pairs a rebase's old and new ones), `src/linker.ts` holds the linking rule, and `src/store.ts` owns every read and write of the store files and the index. Tests drive `main` against a temp HOME and temp git repos (`src/testing/harness.ts`), with the time set through `ROCKY_NOW`, with a session trimmed from real transcripts and scrubbed (`src/testing/fixtures/claude-code/`, see its README), and made-up transcripts in the same shape for edge cases (`src/testing/transcript.ts`). Every string rocky shows lives in `src/voice.ts`.
