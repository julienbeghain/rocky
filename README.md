Your agent wakes up like Ryland Grace: no memory, a ship full of code. Rocky remembers why.

# rocky

rocky keeps the reasoning behind a repo's code: what coding agents were asked, what they decided and why. It runs on your machine, changes nothing in your repos and pushes nothing to GitHub: it only reads from GitHub, to follow a commit back to the PR it was merged from (see **Merges on GitHub**). Terms follow [GLOSSARY.md](GLOSSARY.md); the big decisions are in [docs/adr/](docs/adr/).

## Install

Needs Node 24 and pnpm.

```sh
pnpm install
pnpm link --global   # puts `rocky` on your PATH
rocky install
rocky doctor
```

`rocky install` adds five hooks (SessionStart, PreToolUse, Stop, PreCompact, SessionEnd) to the user-level settings of each Claude Code config folder in use, and to no repo's settings. Each hook runs `rocky hook <event>`. The SessionEnd hook gets a time limit of 60 seconds: without one, Claude Code stops it after 1.5 seconds, and a long session takes more to store. The PreToolUse hook runs only for Read, Edit, Write and Bash, and stops after 5 seconds. Running it again changes nothing. It keeps every hook and setting already there.

It also writes two skills in each config folder: the `/rocky record` command to `skills/rocky/SKILL.md`, and the recall skill to `skills/rocky-recall/SKILL.md` (see **Recall skill**). Those files are rocky's: each install replaces any other version of them.

A config folder is in use when it is `~/.claude`, the folder `CLAUDE_CONFIG_DIR` names, or a `~/.claude-*` folder that holds a `settings.json`. A `settings.json` or `skills` folder that is a symlink to another is handled once, through its target.

`rocky doctor` says "Fist my bump." when every hook, the `/rocky record` command and the recall skill are in place and every repo's index matches its store files. Otherwise it names each problem with its fix, and exits 1: a missing hook, a SessionEnd hook with no time limit, a missing or outdated command or recall skill, a broken symlink, an unreadable settings file, a stored session or a commit's file it cannot read, or an index that has drifted from the files (or is missing), which `rocky reindex` rebuilds. It reads every stored transcript to compare, and changes nothing.

## Watching

At the first session in a repo, the agent asks you once: "Watch human-hum, question?" Answer it, or from a terminal:

```sh
rocky watch [<repo folder>]    # "You sleep. I watch. (human-hum)"
rocky ignore [<repo folder>]   # never asked again
```

The folder defaults to the current one. With no answer, the question comes again at the next session in that repo. One answer covers every clone and worktree of the repo.

## Recording

In a watched repo, rocky records every session that edits a file or makes a commit there, from the end of the first turn that does. At each turn end (the Stop hook), before compaction (PreCompact) and at session end, it adds the transcript lines written since the last time, its subagent runs' included. A session that changes two watched repos is stored in full in each; a repo it only read gets nothing. A session in a repo you did not watch, or one that changes nothing, is not stored, unless you ask (see **Recording on request**).

An edit is an Edit or Write call whose result is not an error, in the session or in any of its subagent runs. A failed edit does not count. A file that a Bash call changed is an edit too, as by a script, `sed` or a formatter, even when the command failed. rocky knows it from the record Claude Code (2.1.280 or later) keeps with the call's result, with three limits:

- Claude Code keeps no such record for a subagent run's Bash calls, nor for most of those in a session that started outside a git repo: what they change is not an edit, but a script, as below;
- a command that has git bring content in, such as `git pull`, `git merge`, `git stash pop` or a checkout of another branch, makes no edit, whatever else it does;
- a file that an Edit or Write call also changed while the command ran, in any recorded session, is not the command's edit: the record holds every change made in that time. A change you make by hand in that time does count as the command's.

A script is a Bash command of several lines with no record of a change. It counts as a change when git shows what it wrote: at each turn end, rocky looks in the clones and worktrees the command went to or names, when their repo is watched. One of the lines not committed there yet, or added by a commit made there since, must be in the command's text as it is, and the command must name that line's file. So a `sed -i` with no record still goes unseen, and so does a script in a folder that is gone, or that only a variable names.

A commit counts when a Bash call ran `git commit` and one of the repo's reflogs shows the commit.

## Recording on request

To keep a session that rocky does not record by itself, such as a grilling, research or a review, type this in it:

```
/rocky record <repo>   # a folder, or a name the agent finds the folder of
```

The agent writes a Note and runs `rocky record [<repo folder>] --note "<note>"`. The whole session is then recorded in that repo, watched or not and whatever it edits: the turns so far, and each later one until it ends. The session can have started anywhere, outside any git repo too. The request also takes a Snapshot that carries the Note. So does `rocky snapshot`, which records the session in the same way (see **Snapshots**).

For a session you forgot:

```sh
rocky pending [<repo folder>]                         # the unrecorded sessions of the last 30 days, oldest first
rocky pending [<repo folder>] --record <session id>   # "Amaze! Session 3f2a… recorded in human-hum."
```

A repo's list holds each session that started in it or edited it, and that its store does not hold, from the end of the session's first turn. The repo can be watched, ignored or without an answer. Each line shows the start time, id, start folder and first prompt. rocky keeps no transcript of these sessions: once Claude Code deletes the source (after 30 days by default), the line says "no longer recordable". A session picked this way gets no Snapshot, because the repo has moved on since. A session that started outside any git repo and edited none is in no list.

## Loading older sessions

rocky sees only the sessions whose hooks ran. To add the ones from before you installed rocky or watched the repo, load them from the transcripts Claude Code still keeps:

```sh
rocky load [<repo folder>] [--since <YYYY-MM-DD>] [--all]         # lists them, and loads nothing
rocky load [<repo folder>] [--since <YYYY-MM-DD>] [--all] --yes   # "Amaze! 8 sessions loaded into core, behind 53 commits."
```

It lists each session that edited a file or made a commit in the repo, that its store does not hold, and whose last line is from the `--since` day or later (30 days ago by default). `--all` adds the sessions that only started there. Each session is stored whole and linked to its commits and lines, as if rocky had seen it, with a Snapshot at each commit. You can run it again: it skips what the store holds. The repo need not be watched, and loading does not watch it. If you go on with a loaded session, rocky keeps adding to it.

Three limits. Claude Code deletes transcripts, after 30 days by default, and rocky cannot load those. A commit is linked only while a reflog still shows it: that of its worktree, or that of its branch once the worktree is gone. git keeps a reflog's lines for 90 days by default. And a session you made rocky forget is listed again for as long as Claude Code keeps its transcript.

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

Each Snapshot ends with the command that prints its session's raw transcript, `Raw transcript: gzip -dc '…/transcript.jsonl.gz'`.

## Commits

rocky links each commit to the sessions behind it, with no git hook, trailer, note or ref. At each turn end and session start in a repo (and before compaction, at session end, and when a session is recorded on request), it reads the reflog of `HEAD` in each worktree of each clone it knows, and the reflog of each branch, and looks at the commits made since the last time. So a commit you make from a terminal is linked at the next turn end of an open session, or at the next session start. A commit links to:

- the session that ran `git commit`, itself or through a subagent run. rocky knows the commit by the SHA git printed. After a quiet commit, or one made in a background call, it goes by the time and the worktree, or by the time alone when the command names its folder with a variable. A background call lasts until Claude Code says it is over, in any of the session's transcripts, or until the agent stops it with TaskStop;
- each recorded session with uncommitted edits, in that worktree, to the files the commit changed. An edit is uncommitted until the first commit after it that changes its file. It is uncommitted again when `git reset` takes that commit off the branch, and the new commit puts back some of what the reset took out of the file: one of the lines, or the whole content. A commit that the new commit or any branch still holds is not undone, as when another reset put it back. A script counts as an edit of each file it names when its text holds a line that the commit added to that file.

A helper often commits in a worktree of its own, which is removed as soon as its work is merged. The worktree takes the reflog of its `HEAD` with it, and the branch keeps its own. So rocky also looks at each commit that only a branch's reflog shows. It finds the folder the worktree had from the `git commit` runs going on at that moment, in this session and in the others stored, else from the edits that wrote the commit's lines. Such a commit links to the session that ran `git commit` in that folder, and to each session with uncommitted edits there that wrote one of the lines the commit added. When two runs fit and no line tells them apart, it is not linked.

Each session linked gets a Snapshot at the commit. After `git commit --amend` or a rebase, the new commit has the links of the old one, and those sessions get no second Snapshot. The old commit keeps its links too. A fixup or a squash puts the links of both commits on the one they become.

Four cases are not covered. A commit that a script makes is linked only by the edits it holds, when the command the agent ran does not say `git commit`. A quiet commit in another repo that only a variable names is not linked. A commit made in a worktree that is gone before the next turn end is not linked when its branch is deleted too, when it was made on a detached `HEAD`, or when a rebase there copied it. And amending or rebasing the repo's first commit makes a new repo for rocky, as a store is named by that commit.

```sh
rocky show <sha> [<repo folder>]            # the sessions behind a commit, with all their Snapshots and Notes
rocky show <session:turn> [<repo folder>]   # one turn in short form, as rocky search names it
```

Each session ends with the command that prints its raw transcript. `<sha>` can be short, or any name git knows, such as `HEAD~2`. When a commit has no session behind it, rocky asks GitHub whether it merged a PR as that commit (see **Merges on GitHub**), and otherwise says so.

## Why

```sh
rocky why <file>:<line>   # <file> from the current folder
```

`git blame` names the commit that added the line, and rocky shows the Turn that wrote it, built without a model: the owner's prompt after `>`, the agent's own text, and one line per tool call with what it acted on, such as a file, from the folder the call ran in, or a command.

```
Amaze! Turn found: line 1 of README.md, in commit 1a2b3c4d5e of human-hum, came from turn 3 of session 3f2a….
> Make it say goodbye.
I will change the greeting.
  Edit(README.md)  <- wrote this line
  Bash(git commit -qam 'Say goodbye')
Done.
Raw transcript of this turn: gzip -dc '…/sessions/3f2a…/transcript.jsonl.gz' | sed -n '12,18p'
```

Tool outputs, thinking and what Claude Code adds to a prompt (reminders, notices on background work, what a `!` command printed) are left out. A Turn that a notice on background work started shows the owner's last prompt before it. The last line prints the Turn's lines of the raw transcript.

When rocky links a commit (see **Commits**), it also links each line the commit added to the Turn that wrote it: the last edit of that file (see **Recording**), in a session linked to the commit and before the commit, whose added lines hold the line as it is. An Edit's added lines come from its patch record, and a Write adds its whole content. A Bash call's come from its record, which holds the lines of five files at most: for any other file it changed, the lines of the command itself count, such as the text a script writes. A line that a formatter wrote again links to the Turn that ran the formatter. A subagent run's Edit has no patch record, so its new text counts instead, and a line it changed only in part matches nothing. A line with no word, such as a closing brace, goes with the line before it when the same edit added both.

For a line that no edit holds, rocky looks at the Bash commands that Claude Code kept no record for: those of several lines that name the file, by its name without its folder, and hold the line as it is. The one that holds the most lines in a row gets them, and the first of those that hold as many. This is a guess from the text, so it can be wrong. Measured on 5,844 lines whose real writer was known, it named the right Turn for 96%.

A line that nothing wrote as it is, because someone changed it after the agent, gets the commit's sessions instead, with their Snapshots and Notes and the command that prints each transcript. So do the lines of a merge.

When a commit moved lines from one place to another, in the same file or between files it changed, `git blame` names that commit and not the one that wrote them. So rocky follows the move, with `git blame -C`, and answers from the commit that first added the line, also when a Turn typed the line again to move it. Git follows a block of lines only when it holds enough text, 40 letters and digits between files, so a short line moved alone is not followed. A line that a Turn wrote and that only reads like an older one keeps its Turn: the commit did not remove the older one.

A commit keeps the line links of the day it was linked. To link its lines again, after you update rocky:

```sh
rocky relink [<repo folder>]   # "Amaze! Linked the lines of 12 commits of human-hum again: 340 lines link to a Turn, 190 did before."
```

It looks only at the work of the sessions already linked to each commit: it links no other session, and adds no Snapshot. A commit that no clone holds any more keeps its links.

A line not committed yet is explained from the edits of the Claude Code session that runs `rocky why` (`CLAUDE_CODE_SESSION_ID`), read from Claude Code's own transcript; in a plain terminal, rocky says so. A commit is linked at the next turn end, so until then a line it holds has no session behind it.

## Merges on GitHub

When GitHub merges a PR, it makes new commits on the default branch: one from all the PR's commits ("Squash and merge"), a copy of each ("Rebase and merge"), or a merge commit. You pull them; rocky never saw them made. So when `rocky show` or `rocky why` meets a commit with no session behind it, in a repo with a remote, rocky asks GitHub through `gh`: did you make this commit when you merged a PR? If so, rocky answers from the PR's original commits, which it linked when they were made:

```
Amaze! Commit 1a2b3c4d5e of human-hum (merged from PR #12 on GitHub) has 2 sessions behind it.
Amaze! Commit 6f7a8b9c0d of human-hum (rebased from 5e4d3c2b1a in PR #13 on GitHub) has 1 session behind it.
```

After a squash merge or a merge commit, `rocky show` lists the sessions behind any of the PR's commits. `rocky why` links the line as **Why** links a commit's lines, by its text, since the squash may have moved it: to the last edit whose added lines hold the line as it is, among the edits that the PR's commits link their own lines to. A line none of them wrote as it is gets the sessions instead. So a file that a later Write in the PR rewrote whole links to that Write. A PR's commits count up to 250, as GitHub lists no more.

After "Rebase and merge", each new commit has the sessions and the line links of its own original, and not those of the PR's other commits. Its original is the PR's commit with the same author, date and subject, which GitHub keeps. So rocky finds it when the default branch had moved, when GitHub dropped another commit that had nothing left to change, and when your clone no longer has the originals. When several of the PR's commits share all three, the lines they change tell which one it is. When those cannot tell, for example because your clone no longer has the originals, rocky names the commits it can be, and gives no session.

rocky must have seen the PR's original commits made. When GitHub's "Update branch" rebased them before the merge, or another machine did, there is no session behind them.

When GitHub merged no PR as that commit, or its original commits have no session behind them, rocky says there is no session behind it. When `gh` cannot ask, because it is not installed, not logged in or offline, rocky says so with `gh`'s reason. Each of these exits 0. rocky sends only GET requests through `gh api`, keeps nothing of the answer, and asks again each time; `gh` must be logged in to GitHub. The clone must have the commit: run `git pull` or `git fetch` first.

## Sensitive marks

When rocky records a session, it scans the new lines and the Notes of its Snapshots, and writes a mark for each secret, piece of personal data and client name it sees. The text itself never changes; the marks are for hiding text when reasoning is shared, which rocky does not do yet.

- **secret**: API keys, tokens, private keys, passwords, connection strings, and any text that reads as random. Two kinds of secret need more than their own text:
  - **by source**: the whole result of a call that prints secrets by design (`printenv`, `security find-generic-password`) or reads a file that holds them (`.env`, `.pem`, `~/.ssh/`). It also covers a later call that reads such a call's output, what an agent writes to such a file, such a file attached to a prompt, and what your own `!` command printed (`by` is `secret-source`).
  - **by value**: the secret values in the repo's `.env` files, wherever they appear (`by` is `env-value`). rocky reads the files at each scan and keeps the values in memory only, never in the store or in `rocky.log`. It knows only the values the files hold at that moment, and skips examples (`.env.example`), files it cannot read, values under 12 characters, and names that hold an address or a label.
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

`rocky rescan` scans every stored session of the repo again, with the current detectors, client rules and `.env` values: run it after you add a client rule or update rocky. It adds marks and removes none.

The scan runs after the transcript is stored, so a scan that fails loses nothing; the next turn end scans those lines. A text the detectors cannot read, which takes one of many MB, is marked `secret` as a whole (`by` is `unscanned`). Only transcripts and Notes are scanned: `session.json`, `repo.json`, and the first prompt an unrecorded session keeps in `pending/` get no marks. The scan reads about 4 MB of transcript a second.

## Search

```sh
rocky search "<text>" [--repo <repo folder>]   # the 10 best matches, best first
```

It finds the repo's recorded sessions by their title, their turns by the prompt and the agent's own text (subagent runs included), and Notes by their text. Thinking, tool calls and tool results are not searched. A match holds at least one of the words, whole and in any case; rarer words count more, and so do texts that repeat a word or are short. It looks only in the repo of the current folder, or in the one `--repo` names.

```
3f2a91c4:2  Note  2026-12-07, 6 days old  on main  ran before it 12 Bash, 5 Read, 3 Edit
    Decided: teal. Rejected: salmon, too loud.
To read one in short: rocky show <session:turn>
```

A match is short, because an agent reads all of them into its context: what `rocky show` takes to print it, what it is (Session, Turn or Note), its date and age, the branch its Snapshot was taken on, the tool calls that could back what it claims, and the words around the match. `3f2a91c4` is the start of the session's id, as long as it takes to name no other one; a subagent run's turn is `3f2a91c4/agent-<id>:1`. A Note has the turn it was taken in, and a session matched by its title has its first one.

The tool calls are counted by tool, the 3 most called by name: for a turn, those it made; for a Note, those that were over in its session, subagent runs included, before it was taken. They tell you what ran, not that it proves the claim: "I checked production" beside `ran no tool, so checked nothing` has nothing behind it in that turn. Beside `ran 3 Bash`, read the turn to see what the commands were.

`rocky show 3f2a91c4:2` prints that turn as `rocky why` does: the owner's prompt, the agent's own text and one line per tool call, then the Notes taken in it, and the command that prints its raw transcript. That short form is a small part of the raw one, which holds every tool result.

## Recall skill

`rocky install` gives every Claude Code session a skill, `rocky-recall`, that the agent uses by itself, with no word from you:

- `rocky why` when you ask why a line or a piece of code exists, before it changes code it does not know, and on the changed lines of a PR or a commit it reviews;
- `rocky show` on each commit of a PR or a commit it reviews, and on a match of `rocky search` it needs to read;
- `rocky search` before it adds something new, as no line holds its reasons yet, and when you ask what was decided about something.

A skill alone is easy to miss, so in a watched repo with recorded sessions, the SessionStart hook also gives the agent one line of context:

```
rocky has records of past sessions on this repo. Before you design or change code, use the rocky-recall skill.
```

It comes when a session starts, and again after `/clear` or a compaction, which drop it; a resumed session still has it.

A session can go on for hours before it changes code. So when an agent first opens or changes a file with lines that a turn of another session wrote, the PreToolUse hook names that file:

```
rocky recorded why lines of src/recorder.ts were written. Before you change some, run `rocky why <file>:<line>` on them.
```

An agent reads this beside the result of the tool call, so on an edit it would come too late: most files are opened first. It comes once for each file in a session, and once in each subagent run. It names 3 files at most, and the others at the next call that names them. A Bash command counts when its text names the file; one that only a variable or a pattern such as `*.ts` leads to is missed. The hook never blocks the call.

For code that exists it starts from `rocky why`: the link from a line to its turn is exact and costs little context, and a search is for what no line holds.

It also tells the agent how far to trust a record: to check a claim about the code in the code, and to call a claim about production, an outside service or a person unverified, with its date and session, until someone checks it.

The skill lets the agent run these three commands without asking you each time: none of them changes the repo or a stored session. You can also call it by hand with `/rocky-recall`.

## Store

The store is part of rocky's interface: you and your agents can open and grep it without rocky, and a change to its layout comes with a migration.

```
~/.local/share/rocky/
  rocky.log                          hook errors, never the payload, and each damaged index rocky rebuilt
  clients.txt                        your client rules; you write it, rocky only reads it
  blip-a/<root-sha>/                 one store per repo
    repo.json                        display name, remote URL, watch answer
    hand-marks.json                  the texts marked by hand: kind, text
    index.sqlite                     a cache of the files below; rocky rebuilds it when it is damaged, and rocky reindex on request
    worktrees.json                   the last move of HEAD rocky saw in each worktree, by folder (sha, at, action, detail)
    branches.json                    the last move rocky saw of each branch, by clone and name
    reminded/<session-id>/           an empty file for each file the session was reminded of, until it ends
    unindexed/<id>.json              the sessions and commits a write is changing; it goes once index.sqlite holds the change
    commits/<sha>.json               a linked commit: sha, at, worktree, files (those it changed), from (the commits it rewrites), sessions (the ids linked to it), hunks (its lines that a Turn wrote)
    sessions/<session-id>/
      session.json                   id, agent, transcript (the source path), requested (see below), copied (how much of each file is stored)
      transcript.jsonl.gz            the session's transcript, without the pictures the agent took or opened
      subagents/agent-<id>.jsonl.gz  each subagent run's transcript, in the same way
      snapshots/<snapshot-id>.json   id, at, kind (by-hand, commit, pre-compact or session-end), anchor (head, branch, mergeBase), note
      marks.json                     the sensitive marks of these transcripts and Snapshots
    pending/<session-id>.json        an unrecorded session: id, folder, started, prompt (the first one), transcript (the source path)
```

Each store is named by the repo's root commit (the oldest, if it has several), so a re-clone, a worktree or a renamed remote finds the same store. `repo.json` holds the display name (the remote URL's last part, or the folder name), the remote URL and your watch answer. A repo with no commits is stored under `folder-<hash>/`, with its folder in `repo.json`; the next time rocky looks at the repo after its first commit, it moves the store to `<root-sha>/`.

A transcript is stored unredacted, as Claude Code wrote it, but for one thing: the pictures the agent took or opened. These are the PNG, JPEG, GIF and WebP pictures in a tool's result, such as a screenshot or an image file it read. A note takes the place of each, such as `[picture not kept by rocky: 120 KB]`. No command of rocky shows them, they take about a third of a store, and the scan for sensitive text cannot read them. The pictures you paste in a prompt are kept, and so is a PDF. A picture you only name by its path is one the agent opens, so it is not kept. Once Claude Code deletes its own transcript, a picture rocky did not keep is gone. Transcript lines that rocky stored before it left pictures out keep theirs.

Each turn end appends the new lines as one more gzip member, so `gzip -dc transcript.jsonl.gz` prints every source line, in order; a last line Claude Code is still writing waits for the next turn end. `session.json` counts, for each stored file, the source bytes copied (`source`) and the stored file's size after them (`stored`), and has the `hash` of the stored text if the source held that same text at the last copy. Once the two differ, because a picture was left out or something rewrote the source, rocky reads the stored file again at each turn end, so that the marks and the index follow the text it holds. A stored file that was deleted or cut short is stored again from its start, at the next turn end that adds lines. `requested` is there only when the session was recorded on request: it is the clone or worktree the request named. A session's `pending/` file goes when the session is recorded.

In a Snapshot's `anchor`, `head` is null before the first commit, `branch` is null on a detached `HEAD`, and `mergeBase` is null when rocky finds no default branch or no shared commit. Only a Snapshot made by hand has a `note`.

In a commit's file, `at` is when the commit was made, and a commit that a rebase copied keeps the time of the old one. Each of its `hunks` is a run of lines the commit added that one edit wrote: `file` (its path in the repo), `start` and `end` (line numbers in the commit's version of the file, `end` included), `session`, `run` (null for the main transcript, else `agent-<id>`), `turn` and `call` (the edit's tool call id). Deleting `worktrees.json` and `branches.json` is safe: rocky then looks at every commit the reflogs still hold, and links none twice.

`marks.json` holds, for each transcript file, how many lines were scanned as they came in (`scanned`) and its `marks`, and the `marks` of each Snapshot that has one. A mark has `line` (from 1), `start` and `end` (bytes in that line, `end` not included), `kind` (secret, personal or client) and `by` (the detector, or `hand`). It does not repeat the sensitive text. `hand-marks.json` does hold the texts you marked, because rocky looks for them in later sessions.

Every folder in the store is readable only by you (700), and every file too (600).

`index.sqlite` has six tables, rebuilt from the files at any time: `sessions` (id, agent, cwd, started, ended), `turns` (session, run, turn, at, prompt), `edits` (session, run, turn, call, file, at, until, added), `scripts` (session, run, turn, call, at, text, cwd), `commits` (session, sha) and `texts`, the full-text table behind `rocky search` (text, kind, session, run, turn, snapshot, at, calls). `run` is empty for the main transcript and `agent-<id>` for a subagent run; an edit's `call` is its tool call id, `at` is when it was made, and `added` is the lines it added, as a JSON list. A Bash call's edit was made between `at`, when the command began, and `until`, when it was over; `until` is null for any other. A script is a Bash command of several lines with no record of a change. A text's `calls` are the tool calls that could back it, as a JSON list of tool and count. Delete the index whenever you like:

```sh
rocky reindex [<repo folder>]   # "Amaze! Index rebuilt for human-hum: 12 sessions."
```

The first command or hook that finds the index damaged rebuilds it from the files, then goes on. It prints nothing more, and writes one line to `rocky.log`: `rocky rebuilt the Index of human-hum: it was damaged.` A rebuild reads every stored transcript, so on a large store that command or hook takes longer. A hook that is killed can leave the files ahead of the index. Its note in `unindexed/` then stays, and the next command or hook that uses the index adds what is missing. When a store file cannot be read, the rebuild cannot finish: each command and hook that needs the index tries again and fails (a hook logs the error), until you fix the file that `rocky doctor` names.

Sessions are kept until you delete one:

```sh
rocky forget <session-id> [<repo folder>]         # asks, and deletes nothing yet
rocky forget <session-id> [<repo folder>] --yes   # "Session <session-id> is gone from human-hum. rocky forgets."
```

It deletes the session's folder, with its Snapshots and their Notes, its links to commits and to their lines, and its rows in the index. Only this repo's store changes: a session recorded in two repos has a copy in each. Claude Code's own transcript stays. End a session before you forget it: while it is open, its next turn end can record it again, or list it as unrecorded.

One real session, measured: 3.4 MB of transcript (with one subagent run) takes 0.8 MB in the store; a long one of 24.8 MB (14 subagent runs) takes 6.0 MB.

## Hooks

`rocky hook <event>` reads the hook payload from stdin. At SessionStart in a repo with no answer, it prints context that tells the agent to ask the watch question. At PreToolUse, it names the files with records, as **Recall skill** describes, and stores only which ones it named. At Stop, PreCompact and SessionEnd, it records the session as **Recording** describes, or lists it as unrecorded; the last two also take a Snapshot of a recorded one. At all but PreToolUse, it links new commits as **Commits** describes. Last, it marks what is sensitive in a recorded session, as **Sensitive marks** describes. A session closed before its first prompt has no transcript, so its SessionEnd stores nothing. It always exits 0, so it never blocks the agent. Errors go to `~/.local/share/rocky/rocky.log`: the kind of error, where in rocky it happened and the session's id, without the error's message or the payload, which can hold secrets.

## Develop

```sh
pnpm check   # typecheck, tests, fallow
```

The CLI enters through one function, `main(argv, { stdin, env, cwd, github })` in `src/main.ts`; `bin/rocky.ts` is a thin wrapper, which passes the `gh` adapter as `github`. `src/claude-code.ts` owns every Claude Code format, `src/recorder.ts` (`handle(event)`) is the only writer to the store, `src/watcher.ts` finds new commits in the reflogs (`src/rebase.ts` pairs a rebase's old and new ones, also for GitHub's "Rebase and merge"), `src/linker.ts` holds the linking rule and the rule that links a line to its Turn, `src/store.ts` owns every read and write of the store files, the index and rocky's log (its implementation is in `src/store/`, which nothing else imports), and `src/github.ts` is the GitHub port: one question, from a commit to the PR GitHub merged as it and that PR's original commits. Tests drive `main` against a temp HOME and temp git repos (`src/testing/harness.ts`), with GitHub faked at its port (and `gh` faked on the `PATH` for the adapter itself), with the time set through `ROCKY_NOW`, with a session trimmed from real transcripts and scrubbed (`src/testing/fixtures/claude-code/`, see its README), and made-up transcripts in the same shape for edge cases (`src/testing/transcript.ts`). Every string rocky shows lives in `src/voice.ts`, the `/rocky record` command in `skills/rocky/SKILL.md`, and the recall skill in `skills/rocky-recall/SKILL.md`.

`src/marks.ts` finds what is sensitive, with no reads or writes of its own. `src/sources.ts` tells from a tool call whether its result holds secrets, and `src/env-values.ts` reads the secret values of the `.env` files. Both, and some patterns of `src/secrets.ts`, are adapted from [Threadbear](https://github.com/mikecann/threadbear) (MIT, Copyright (c) 2026 Mike Cann). Its secret passes (`src/secrets.ts`) are ported, and its email, phone and street address rules (`src/personal.ts`) adapted, from [Entire's CLI](https://github.com/entireio/cli) (MIT, Copyright (c) 2026 Entire Inc.); each licence is at the top of the files it covers and stays there.
