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

`rocky doctor` says "Fist my bump." when every hook is in place. Otherwise it names each missing hook, broken symlink or unreadable settings file, with its fix, and exits 1.

## Watching

At the first session in a repo, the agent asks you once: "Watch human-hum, question?" Answer it, or from a terminal:

```sh
rocky watch [<repo folder>]    # "You sleep. I watch. (human-hum)"
rocky ignore [<repo folder>]   # never asked again
```

The folder defaults to the current one. With no answer, the question comes again at the next session in that repo. One answer covers every clone and worktree of the repo.

## Recording

In a watched repo, rocky records every session that edits a file there, from the end of the first turn that edits one. At each turn end (the Stop hook), before compaction (PreCompact) and at session end, it adds the transcript lines written since the last time, its subagent runs' included. A session that edits files in two watched repos is stored in full in each; a repo it only read gets nothing. A session in a repo you did not watch, or one that edits nothing, is not stored.

The exception is a session whose agent takes a Snapshot by hand (see **Snapshots**). It is recorded in the repo the Snapshot names, watched or not and whatever it edits, and each later turn is added there too.

An edit is an Edit or Write call whose result is not an error, in the session or in any of its subagent runs. A failed edit does not count, and nor does a file changed through Bash, yet.

## Snapshots

A Snapshot marks a point in a recorded session. rocky takes one before each compaction and at session end. An agent takes one by hand, with a Note on what was decided, rejected, left open and verified:

```sh
rocky snapshot [--repo <repo folder>] --note "<note>"   # "Fist my bump. Snapshot 3fa9c1d2e4b5 taken in human-hum."
```

It marks the Claude Code session that runs the command (`CLAUDE_CODE_SESSION_ID`), so it fails in a plain terminal. The folder defaults to the current one.

Each Snapshot has an Anchor, its place in the repo's history: the commit at `HEAD`, the branch, and the merge-base, which is the last commit shared with the default branch. On the default branch, the merge-base is `HEAD`. An automatic Snapshot reads them in the clone or worktree the session edited last; one made by hand, in the folder it names. The default branch is the remote's `HEAD`, else `main` or `master`, else the only local branch. rocky only reads the repo: a Snapshot makes no commit, ref or file there.

```sh
rocky log [<repo folder>]       # the repo's Snapshots, oldest first, with their Notes
rocky petrova [<repo folder>]   # the same
```

## Sensitive marks

When rocky records a session, it scans the new lines and the Notes of its Snapshots, and writes a mark for each secret, piece of personal data and client name it sees. The text itself never changes; the marks are for hiding text when reasoning is shared, which rocky does not do yet.

- **secret**: API keys, tokens, private keys, passwords, connection strings, and any text that reads as random.
- **personal**: emails, phone numbers, street addresses and UK National Insurance numbers.
- **client**: the names in your client rules, `~/.local/share/rocky/clients.txt`, one a line (`#` starts a comment). A name matches as a whole word in any case, and its spaces also match `-` and `_`: `Tau Ceti` covers `tau-ceti`.

Detectors miss things. You or an agent can mark a text by hand:

```sh
rocky mark <secret|personal|client> <text> [<repo folder>]   # "Understand. Marked as client in human-hum: 8 places in 2 sessions. …"
pbpaste | rocky mark secret -                                # from stdin: a secret stays out of your shell history
```

The mark covers every place that exact text appears in the repo's stored sessions, Notes included, and in the ones recorded later. It is case-sensitive.

```sh
rocky rescan [<repo folder>]   # "Amaze! Scanned human-hum again: 4 new marks in 12 sessions."
```

`rocky rescan` scans every stored session of the repo again, with the current detectors and client rules: run it after you add a client rule or update rocky. It adds marks and removes none.

The scan runs after the transcript is stored, so a scan that fails loses nothing; the next turn end scans those lines. It reads about 4 MB of transcript a second.

## Store

The store is part of rocky's interface: you and your agents can open and grep it without rocky, and a change to its layout comes with a migration.

```
~/.local/share/rocky/
  rocky.log                          hook errors, never the payload
  clients.txt                        your client rules; you write it, rocky only reads it
  blip-a/<root-sha>/                 one store per repo
    repo.json                        display name, remote URL, watch answer
    hand-marks.json                  the texts marked by hand: kind, text
    index.sqlite                     a cache of the files below; rocky reindex rebuilds it
    sessions/<session-id>/
      session.json                   id, agent, transcript (the source path), requested (see below), copied (how much of each file is stored)
      transcript.jsonl.gz            the session's transcript, byte for byte
      subagents/agent-<id>.jsonl.gz  each subagent run's transcript, byte for byte
      snapshots/<snapshot-id>.json   id, at, kind (by-hand, pre-compact or session-end), anchor (head, branch, mergeBase), note
      marks.json                     the sensitive marks of these transcripts and Snapshots
```

Each store is named by the repo's root commit (the oldest, if it has several), so a re-clone, a worktree or a renamed remote finds the same store. `repo.json` holds the display name (the remote URL's last part, or the folder name), the remote URL and your watch answer. A repo with no commits is stored under `folder-<hash>/`, with its folder in `repo.json`; the next time rocky looks at the repo after its first commit, it moves the store to `<root-sha>/`.

A transcript is stored whole and unredacted, as Claude Code wrote it. Each turn end appends the new lines as one more gzip member, so `gzip -dc transcript.jsonl.gz` prints the exact source lines; a last line Claude Code is still writing waits for the next turn end. `session.json` counts, for each stored file, the source bytes copied (`source`) and the stored file's size after them (`stored`). `requested` is there only when a Snapshot made by hand asked to record the session: it is the clone or worktree that Snapshot named.

In a Snapshot's `anchor`, `head` is null before the first commit, `branch` is null on a detached `HEAD`, and `mergeBase` is null when rocky finds no default branch or no shared commit. Only a Snapshot made by hand has a `note`.

`marks.json` holds, for each transcript file, how many lines were scanned as they came in (`scanned`) and its `marks`, and the `marks` of each Snapshot that has one. A mark has `line` (from 1), `start` and `end` (bytes in that line, `end` not included), `kind` (secret, personal or client) and `by` (the detector, or `hand`). It does not repeat the sensitive text. `hand-marks.json` does hold the texts you marked, because rocky looks for them in later sessions.

Every folder in the store is readable only by you (700), and every file too (600).

`index.sqlite` has three tables, rebuilt from the files at any time: `sessions` (id, agent, cwd, started, ended), `turns` (session, run, turn, at, prompt) and `tool_calls` (session, run, turn, id, tool, file). `run` is empty for the main transcript and `agent-<id>` for a subagent run; `file` is the file a tool call edited. Delete the index whenever you like:

```sh
rocky reindex [<repo folder>]   # "Amaze! Index rebuilt for human-hum: 12 sessions."
```

One real session, measured: 3.4 MB of transcript (with one subagent run) takes 0.8 MB in the store; a long one of 24.8 MB (14 subagent runs) takes 6.0 MB.

## Hooks

`rocky hook <event>` reads the hook payload from stdin. At SessionStart in a repo with no answer, it prints context that tells the agent to ask the watch question. At Stop, PreCompact and SessionEnd, it records the session as **Recording** describes, then marks it as **Sensitive marks** describes; the last two also take a Snapshot. It always exits 0, so it never blocks the agent. Errors go to `~/.local/share/rocky/rocky.log`, without the payload, which can hold secrets.

## Develop

```sh
pnpm check   # typecheck, tests, fallow
```

The CLI enters through one function, `main(argv, { stdin, env, cwd })` in `src/main.ts`; `bin/rocky.ts` is a thin wrapper. `src/claude-code.ts` owns every Claude Code format, `src/recorder.ts` (`handle(event)`) is the only writer to the store, and `src/store.ts` owns every read and write of the store files and the index. Tests drive `main` against a temp HOME and temp git repos (`src/testing/harness.ts`), with the time set through `ROCKY_NOW`, with a session trimmed from real transcripts and scrubbed (`src/testing/fixtures/claude-code/`, see its README), and made-up transcripts in the same shape for edge cases (`src/testing/transcript.ts`). Every string rocky shows lives in `src/voice.ts`.

`src/marks.ts` finds what is sensitive, with no reads or writes of its own. Its secret passes, in `src/secrets.ts`, are ported from [Entire's CLI](https://github.com/entireio/cli) (MIT, Copyright (c) 2026 Entire Inc.); the licence is at the top of that file and stays there.
