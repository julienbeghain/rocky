---
name: rocky-recall
description: "rocky's record of the agent sessions that wrote this repo: what the owner asked, decided, rejected and corrected, which the code does not show. Use before you design or change code in a repo, when asked why code exists or what was decided, and when you review a PR or a commit."
allowed-tools: Bash(rocky why *) Bash(rocky show *) Bash(rocky search *)
---

rocky keeps the owner's prompts, the agent's own words and its tool calls, linked to the commits and the lines they made. Run each command inside the repo. "No session behind" and "Nothing about" are real answers: say so, and fall back to the code and `git log`.

A line is linked to the Turn that wrote it, so `rocky why` gives the exact reason for little context. Search only for what no line holds: a new feature, a rejected idea, a rule the owner gave elsewhere.

| You are about to | Run |
|---|---|
| change or explain code that exists | `rocky why` on a line of each part you will change; `rocky search` only when that leaves the reason open |
| add something new, or say what was decided, rejected or left open | `rocky search` on the topic |
| review a PR or a commit | `rocky show` on each commit (`gh pr view <number> --json commits`), and `rocky why` on each changed line whose reason the diff does not show |

The Turn that wrote a line, or the sessions behind its commit:

```sh
rocky why src/recorder.ts:42
```

The sessions behind a commit, with their Notes; or one Turn in short, by the name a search gives it, such as `a10611a9:242`:

```sh
rocky show 1a2b3c4
```

The 10 best matches for any of the words, 2 lines each:

```sh
rocky search "squash merge"
```

Words match whole: use the owner's likely words, one topic per search, and rarer words when the matches are too broad. An excerpt shows only the words around the match, so `rocky show` each match that bears on the task, and leave the rest. The raw transcript, whose command `rocky show` prints last, holds whole tool results and can fill your context: open it only for a result you need, cut with `jq` or `grep`.

## What a record proves

A record proves that someone said something on that day. Weigh a claim by where it can be checked:

- **Inside the repo** (code, tests, migrations, docs): check it there. The repo as it is now outweighs the record, and the owner's later decision outweighs an earlier one.
- **Outside the repo** (production data and settings, an outside service, what a person did or wants): the claim is **unverified**, however sure it sounds, until you check it at its source or the owner confirms it. "I checked production" counts only when the Turn holds the call that checked, and only for that day: a match that "ran no tool" checked nothing. The owner's own prompt settles what the owner decided, not what production holds.

The repo cannot warn you that an unverified claim is wrong: the types still check and the tests still pass. So build on what the task and the repo say, and put the claim to the owner as a question. Wherever you repeat it, in your answer, a code comment, a migration, a commit message or a PR, call it unverified and give its date and session.
