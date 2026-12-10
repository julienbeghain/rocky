---
name: rocky-recall
description: Recall why code is the way it is, from rocky's record of the agent sessions that wrote it. Use when asked why a line or a piece of code exists, before you change code you do not know, when you review a PR or a commit, and when the owner asks what was decided about something.
allowed-tools: Bash(rocky why *) Bash(rocky show *) Bash(rocky search *)
---

rocky records the agent sessions of a repo on this machine and links them to the commits they made and to the lines they wrote. It keeps the owner's prompts, the agent's own words and its tool calls: the reasoning the code no longer shows. Ask rocky first, then the code and `git log`.

Run each command inside the repo. Each prints a short view without a model, and a command that prints the raw transcript when you need more. "No session behind" is a real answer: rocky did not see that change, so say so and fall back to the code.

## rocky why

Shows the Turn that wrote a line: the owner's prompt, the agent's own text and one line per tool call. When no Turn wrote the line as it is, it shows the sessions behind the line's commit, with their Notes. A line not committed yet is explained from this session's own edits.

Use it:

- when you are asked why a line or a piece of code exists: run it on that line, and answer from the Turn it shows;
- before you change code that this session did not write: run it on the lines you will change, and keep what their reasons still require;
- when you review a PR or a commit, on each changed line whose reason the diff does not show.

```sh
rocky why src/recorder.ts:42
```

## rocky show

Lists the sessions behind a commit, with their Snapshots and the Notes on what was decided, rejected, left open and verified. It takes a full or short SHA, or any name git knows, such as `HEAD~2`. On a commit that GitHub made when it merged a PR, such as a squash merge, rocky asks GitHub through `gh` and answers from the PR's original commits; `rocky why` does the same for a line of that commit.

Use it when you review a PR or a commit: run it on each of the PR's commits (`gh pr view <number> --json commits`), then weigh the change against the reasons it shows.

```sh
rocky show 1a2b3c4
```

## rocky search

Finds the repo's sessions, Turns and Notes by their words, best match first.

Use it when the owner asks what was decided, rejected or left open about something: search with the words of the topic, then read the Notes and Turns it lists. When the matches are too broad, search with rarer words.

```sh
rocky search "squash merge"
```
