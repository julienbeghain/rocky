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

`rocky doctor` says "Fist my bump." when every hook is in place and every repo's index matches its store files. Otherwise it names each problem with its fix, and exits 1: a missing hook, a broken symlink, an unreadable settings file, a stored session it cannot read, or an index that has drifted from the files (or is missing), which `rocky reindex` rebuilds. It reads every stored transcript to compare, and changes nothing.

## Watching

At the first session in a repo, the agent asks you once: "Watch human-hum, question?" Answer it, or from a terminal:

```sh
rocky watch [<repo folder>]    # "You sleep. I watch. (human-hum)"
rocky ignore [<repo folder>]   # never asked again
```

The folder defaults to the current one. With no answer, the question comes again at the next session in that repo. One answer covers every clone and worktree of the repo.

## Recording

In a watched repo, rocky records every session that edits a file there, from the end of the first turn that edits one. At each turn end (the Stop hook) and at session end, it adds the transcript lines written since the last time, its subagent runs' included. A session that edits files in two watched repos is stored in full in each; a repo it only read gets nothing. A session in a repo you did not watch, or one that edits nothing, is not stored.

An edit is an Edit or Write call whose result is not an error, in the session or in any of its subagent runs. A failed edit does not count, and nor does a file changed through Bash, yet.

## Store

The store is part of rocky's interface: you and your agents can open and grep it without rocky, and a change to its layout comes with a migration.

```
~/.local/share/rocky/
  rocky.log                          hook errors, never the payload
  blip-a/<root-sha>/                 one store per repo
    repo.json                        display name, remote URL, watch answer
    index.sqlite                     a cache of the files below; rocky reindex rebuilds it
    sessions/<session-id>/
      session.json                   id, agent, transcript (the source path), copied (how much of each file is stored)
      transcript.jsonl.gz            the session's transcript, byte for byte
      subagents/agent-<id>.jsonl.gz  each subagent run's transcript, byte for byte
```

Each store is named by the repo's root commit (the oldest, if it has several), so a re-clone, a worktree or a renamed remote finds the same store. `repo.json` holds the display name (the remote URL's last part, or the folder name), the remote URL and your watch answer. A repo with no commits is stored under `folder-<hash>/`, with its folder in `repo.json`; the next time rocky looks at the repo after its first commit, it moves the store to `<root-sha>/`.

A transcript is stored whole and unredacted, as Claude Code wrote it. Each turn end appends the new lines as one more gzip member, so `gzip -dc transcript.jsonl.gz` prints the exact source lines; a last line Claude Code is still writing waits for the next turn end. `session.json` counts, for each stored file, the source bytes copied (`source`) and the stored file's size after them (`stored`).

Every folder in the store is readable only by you (700), and every file too (600).

`index.sqlite` has three tables, rebuilt from the files at any time: `sessions` (id, agent, cwd, started, ended), `turns` (session, run, turn, at, prompt) and `tool_calls` (session, run, turn, id, tool, file). `run` is empty for the main transcript and `agent-<id>` for a subagent run; `file` is the file a tool call edited. Delete the index whenever you like:

```sh
rocky reindex [<repo folder>]   # "Amaze! Index rebuilt for human-hum: 12 sessions."
```

Sessions are kept until you delete one:

```sh
rocky forget <session-id> [<repo folder>]         # asks, and deletes nothing yet
rocky forget <session-id> [<repo folder>] --yes   # "Session <session-id> is gone from human-hum. rocky forgets."
```

It deletes the session's folder and its rows in the index (a damaged index is rebuilt), from this repo's store only: a session that changed two watched repos has a copy in each. Claude Code's own transcript stays. End a session before you forget it: while it is open, its next turn end records it again.

One real session, measured: 3.4 MB of transcript (with one subagent run) takes 0.8 MB in the store; a long one of 24.8 MB (14 subagent runs) takes 6.0 MB.

## Hooks

`rocky hook <event>` reads the hook payload from stdin. At SessionStart in a repo with no answer, it prints context that tells the agent to ask the watch question. At Stop and SessionEnd, it records the session as **Recording** describes. It always exits 0, so it never blocks the agent. Errors go to `~/.local/share/rocky/rocky.log`, without the payload, which can hold secrets.

## Develop

```sh
pnpm check   # typecheck, tests, fallow
```

The CLI enters through one function, `main(argv, { stdin, env, cwd })` in `src/main.ts`; `bin/rocky.ts` is a thin wrapper. `src/claude-code.ts` owns every Claude Code format, `src/recorder.ts` (`handle(event)`) is the only writer to the store, and `src/store.ts` owns every read and write of the store files and the index. Tests drive `main` against a temp HOME and temp git repos (`src/testing/harness.ts`), with a session trimmed from real transcripts and scrubbed (`src/testing/fixtures/claude-code/`, see its README), and made-up transcripts in the same shape for edge cases (`src/testing/transcript.ts`). Every string rocky shows lives in `src/voice.ts`.
