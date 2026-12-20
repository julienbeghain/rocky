// Every string rocky shows lives here, so its Project Hail Mary voice can be
// tuned in one place. Command names stay plain; only the text around them jokes.

import type { Turn } from "./claude-code.ts"
import type { LoadableSession } from "./recorder.ts"
import type { Anchor, Repo } from "./repo.ts"
import type { CallCounts, Hit, ListedSession, Snapshot } from "./store.ts"

const BAD = "Bad bad bad."

/** What a Note holds, in a usage line. */
const NOTE = "<what was decided, rejected, left open and verified>"

/** A path quoted for a POSIX shell, so an agent can paste it into a command. */
const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

const SNAPSHOT_KINDS: Record<Snapshot["kind"], string> = {
  "by-hand": "by hand",
  commit: "commit",
  "pre-compact": "before compaction",
  "session-end": "session end",
}

const HIT_KINDS: Record<Hit["kind"], string> = { session: "Session", turn: "Turn", note: "Note" }

/** The day of a text, with its `age` in whole days. */
function dated(at: string | null, age: number | null): string {
  if (at === null || age === null) return "undated"
  return `${at.slice(0, 10)}, ${age === 0 ? "today" : `${counted(age, "day")} old`}`
}

/** How many tools a match names, the most called first. */
const TOOLS = 3

/** The tool calls that could back what a Turn or a Note claims. They show what ran, not that it proves the claim. */
function backing(kind: Hit["kind"], calls: CallCounts): string {
  if (calls.length === 0) return "ran no tool, so checked nothing"
  const named = calls.slice(0, TOOLS).map(([tool, count]) => `${count} ${tool}`)
  const others = calls.slice(TOOLS).reduce((sum, [, count]) => sum + count, 0)
  return `${kind === "note" ? "ran before it" : "ran"} ${[...named, ...(others > 0 ? [`${others} more`] : [])].join(", ")}`
}

/** An Anchor in a few words, with short SHAs. */
function place({ head, branch, mergeBase }: Anchor): string {
  if (!head) return `${branch}, no commit yet`
  return `${branch ?? "detached"} at ${head.slice(0, 10)}, ${mergeBase ? `merge-base ${mergeBase.slice(0, 10)}` : "no merge-base"}`
}

/** A Snapshot in one line, then its Note, indented. */
function snapshotLines({ id, at, kind, anchor, note }: Snapshot, after = ""): string[] {
  return [`${at}  ${id}  ${SNAPSHOT_KINDS[kind]}  ${place(anchor)}${after}`, ...(note?.split("\n") ?? []).map((line) => `    ${line}`)]
}

/** A text on one line. */
const flat = (text: string) => text.trim().replaceAll(/\s+/g, " ")

/** A prompt on one line, cut at 100 characters. */
function oneLine(prompt: string): string {
  const line = flat(prompt)
  return line.length > 100 ? `${line.slice(0, 99)}…` : line
}

/** A line of a file, by its path in the repo. */
export type FileLine = { file: string; line: number }

/** A commit of a Repo, by the Repo's name, with the PR that GitHub merged as it, when rocky found one, and the `original` commit of the PR that GitHub rebased as it, if it did. */
export type Of = { sha: string; name: string; pr?: number; original?: string }

const short = (sha: string) => sha.slice(0, 10)

/** A commit in a few words, after the word "commit". */
function named({ sha, name, pr, original }: Of): string {
  const commit = `${short(sha)} of ${name}`
  if (pr === undefined) return commit
  return `${commit} (${original === undefined ? "merged from" : `rebased from ${short(original)} in`} PR #${pr} on GitHub)`
}

/**
 * The Turn that wrote a line: the commit that holds the line (null before one),
 * the call that `wrote` it, and the Transcript file it is in, `zipped` in the store.
 */
type Found = FileLine & { commit: Of | null; session: string; turn: Turn; askedIn?: number; wrote: string; raw: { file: string; zipped: boolean } }

/** A Session behind a commit, with its Snapshots, and its main Transcript file in the store. */
type Behind = { id: string; snapshots: Snapshot[]; transcript: string }

/** A Turn in a few words: its number, and its Subagent run if it is in one. */
const turnName = ({ turn, run }: Turn) => `turn ${turn}${run ? ` of Subagent run ${run}` : ""}`

/**
 * A Turn as rocky shows it without a model: the owner's prompt, with the Turn it
 * was asked in when that is an earlier one, the agent's own text, and one line per tool call, that names what it acted on, and marks the one that `wrote` a line.
 */
function compact({ prompt, work }: Turn, askedIn?: number, wrote?: string): string[] {
  const lines = (text: string) => (text.trim() ? text.trim().split("\n") : [])
  return [
    ...(askedIn === undefined ? [] : [`Asked in turn ${askedIn}:`]),
    ...lines(prompt).map((line) => `> ${line}`),
    ...work.flatMap((step) =>
      typeof step === "string" ? lines(step) : `  ${step.tool}(${oneLine(step.input)})${step.id === wrote ? "  <- wrote this line" : ""}`
    ),
  ]
}

/** A shell command that prints lines `from` to `to` of a Transcript file. */
const printed = ({ file, zipped }: Found["raw"], [from, to]: Turn["lines"]) =>
  zipped ? `gzip -dc ${quoted(file)} | sed -n '${from},${to}p'` : `sed -n '${from},${to}p' ${quoted(file)}`

/** The Sessions behind a commit, each with its Snapshots and their Notes, and the way to its Transcript. */
const behind = (sessions: Behind[]) =>
  sessions.flatMap(({ id, snapshots, transcript }) => [
    `Session ${id}`,
    ...snapshots.flatMap((snapshot) => snapshotLines(snapshot)).map((line) => `  ${line}`),
    `  Raw transcript: gzip -dc ${quoted(transcript)}`,
  ])

/** What to do with the Sessions that a load leaves out. */
const onlyStarted = (count: number) => `${counted(count, "more session")} only started there: add --all to load ${count === 1 ? "it" : "them"} too.`

/** A file rocky installed to, with the symlinks that lead to it. */
type Place = { file: string; links: string[] }

const listed = (places: Place[]) =>
  places.map(({ file, links }) => (links.length > 0 ? `${file} (also through ${links.join(", ")})` : file)).join(", ")

export const voice = {
  usage: (command: string | undefined) =>
    `${command === undefined ? "Command, question?" : `Unknown command ${command}, question?`} ` +
    "Commands: rocky install, rocky doctor, rocky watch [<repo folder>], rocky ignore [<repo folder>], " +
    'rocky snapshot [--repo <repo folder>] --note "<note>", rocky log [<repo folder>], rocky show <sha or session:turn> [<repo folder>], rocky why <file>:<line>, ' +
    'rocky record [<repo folder>] --note "<note>", rocky pending [<repo folder>] [--record <session id>], ' +
    "rocky load [<repo folder>] [--since <YYYY-MM-DD>] [--all] [--yes], " +
    'rocky search "<text>" [--repo <repo folder>], ' +
    "rocky reindex [<repo folder>], rocky relink [<repo folder>], rocky forget <session> [<repo folder>] [--yes], " +
    "rocky mark <secret|personal|client> <text> [<repo folder>], rocky rescan [<repo folder>], rocky hook <event>.",

  hooksAdded: (file: string) => `Hooks added to ${file}.`,
  hooksUpdated: (file: string) => `Hooks updated in ${file}.`,
  hooksAlreadyThere: (file: string) => `Hooks already in ${file}. Nothing to change.`,
  handledThroughTarget: (link: string, file: string) => `${link} links to ${file}: handled there.`,

  command: {
    written: (file: string) => `Command /rocky record written to ${file}.`,
    alreadyThere: (file: string) => `Command /rocky record already in ${file}. Nothing to change.`,
    missing: (file: string) => `${BAD} ${file} does not hold this version's /rocky record command. Fix: run rocky install.`,
  },
  recall: {
    written: (file: string) => `Recall skill written to ${file}.`,
    alreadyThere: (file: string) => `Recall skill already in ${file}. Nothing to change.`,
    missing: (file: string) => `${BAD} ${file} does not hold this version's recall skill. Fix: run rocky install.`,
  },

  wholeInstall: (settings: Place[], commands: Place[], recalls: Place[]) =>
    `Fist my bump. rocky's hooks are in ${listed(settings)}. The /rocky record command is in ${listed(commands)}. ` +
    `The recall skill is in ${listed(recalls)}.`,

  noConfigFolder: () => `${BAD} No Claude Code config folder found. Fix: start Claude Code once, then run rocky install.`,
  missingHook: (file: string, event: string) => `${BAD} ${file} lacks the ${event} hook. Fix: run rocky install.`,
  untimedHook: (file: string) =>
    `${BAD} ${file} gives rocky's SessionEnd hook no time limit, so Claude Code stops it after 1.5 seconds. Fix: run rocky install.`,
  unreadableSettings: (file: string) =>
    `${BAD} ${file} is not settings rocky can read. Fix: make it valid JSON with a hooks object of lists, then run rocky install.`,
  brokenLink: (link: string, target: string) =>
    `${BAD} ${link} links to ${target}, which does not exist. ` +
    `Fix: point it at a settings file that exists (ln -sf <file> ${link}), or remove it; then run rocky install.`,

  brokenSkillLink: (link: string, target: string) =>
    `${BAD} ${link} links to ${target}, which does not exist. Fix: point it at one that exists, or remove it; then run rocky install.`,

  watchQuestion: (name: string, folder: string) =>
    `rocky has no answer yet on whether to watch the repo ${name} (${folder}). ` +
    "rocky records every session that changes a watched repo, without being asked. " +
    `Ask the owner once, in these words: "Watch ${name}, question?" ` +
    `If they say yes, run: rocky watch ${quoted(folder)}. If they say no, run: rocky ignore ${quoted(folder)}. ` +
    "If they give no answer, run neither: rocky asks again at the next session.",

  /** Every Session of a Watched repo starts with this, so each word costs context each time. */
  recordsReminder: () => "rocky has records of past sessions on this repo. Before you design or change code, use the rocky-recall skill.",

  /** Comes beside a tool's result, so it is as short as the one above. */
  filesReminder: (files: string[]) =>
    `rocky recorded why lines of ${files.join(", ")} were written. Before you change some, run \`rocky why <file>:<line>\` on them.`,

  watching: (name: string) => `You sleep. I watch. (${name})`,
  ignoring: (name: string) => `Understand. No watch, and no question again. (${name})`,
  notARepo: (command: string, path: string) =>
    `${BAD} ${path} is not in a git repo. Fix: run rocky ${command} inside the repo, or name a folder in it.`,
  snapshot: {
    usage: () => `Note, question? Run: rocky snapshot [--repo <repo folder>] --note "${NOTE}".`,
    noSession: () => `${BAD} No session to take a Snapshot of. Fix: have the agent run rocky snapshot inside a Claude Code session.`,
    taken: (id: string, name: string) => `Fist my bump. Snapshot ${id} taken in ${name}.`,
  },
  record: {
    usage: () => `Note, question? Run: rocky record [<repo folder>] --note "${NOTE}".`,
    noSession: () =>
      `${BAD} No session to record. Fix: type /rocky record <repo> in a Claude Code session, or run rocky pending to record an earlier one.`,
    taken: (id: string, name: string) =>
      `Fist my bump. This session is recorded in ${name}, with Snapshot ${id}. Later turns are added until it ends.`,
  },
  snapshotEntry: (snapshot: Snapshot & { session: string; transcript: string }) =>
    [...snapshotLines(snapshot, `  session ${snapshot.session}`), `  Raw transcript: gzip -dc ${quoted(snapshot.transcript)}`].join("\n"),
  noSnapshots: (name: string) => `No Snapshots of ${name} yet. The Petrova line is dark.`,
  showWhich: () => "Show which commit or turn, question? Run: rocky show <sha or session:turn> [<repo folder>].",
  noSuchTurn: (turn: string, name: string) =>
    `${BAD} ${name} has no turn ${turn}. Fix: name it as rocky search does, <session:turn>.`,
  turnShown: ({ session, turn, askedIn, notes, raw }: Pick<Found, "session" | "turn" | "askedIn" | "raw"> & { notes: Snapshot[] }) =>
    [
      `${turn.at ?? "undated"}  ${turnName(turn)} of session ${session}`,
      ...compact(turn, askedIn),
      ...notes.flatMap((note) => snapshotLines(note)),
      `Raw transcript of this turn: ${printed(raw, turn.lines)}`,
    ].join("\n"),
  noSuchCommit: (commit: string, name: string) =>
    `${BAD} ${name} has no commit ${commit} here, and rocky has no session behind it. Fix: check the SHA, or run git fetch.`,
  noSessionBehind: (commit: Of) => `No session behind commit ${named(commit)}. rocky did not see why.`,
  gitHubFailed: (commit: Of, reason: string) =>
    `No session behind commit ${named(commit)} in rocky's store, and rocky could not ask GitHub for a PR merged as it: ${reason}`,
  noGh: () => "gh is not installed",
  unsureOriginal: (commit: Of, originals: string[]) =>
    `No sure session behind commit ${named(commit)}: ${originals.length} commits of the PR have its author, date and subject, ` +
    `and rocky cannot tell which one it was. Look at each, question? Run: ${originals.map((sha) => `rocky show ${short(sha)}`).join(", ")}.`,
  behindCommit: (commit: Of, sessions: Behind[]) =>
    [`Amaze! Commit ${named(commit)} has ${counted(sessions.length, "session")} behind it.`, ...behind(sessions)].join("\n"),
  whyUsage: () => "Why which line, question? Run: rocky why <file>:<line>.",
  noSuchLine: (file: string, line: number) => `${BAD} ${file} has no line ${line}. Fix: name a line of a file that exists, as <file>:<line>.`,
  turnFound: ({ file, line, commit, session, turn, askedIn, wrote, raw }: Found) =>
    [
      `Amaze! Turn found: line ${line} of ${file}, ${commit ? `in commit ${named(commit)}` : "not committed yet"}, ` +
        `came from ${turnName(turn)} of session ${session}.`,
      ...compact(turn, askedIn, wrote),
      `Raw transcript of this turn: ${printed(raw, turn.lines)}`,
    ].join("\n"),
  noTurnFound: ({ file, line }: FileLine, commit: Of, sessions: Behind[]) =>
    [
      `No Turn wrote line ${line} of ${file} as commit ${named(commit)} holds it: it changed after the agent's edit, or came another way. ` +
        `The commit has ${counted(sessions.length, "session")} behind it.`,
      ...behind(sessions),
    ].join("\n"),
  uncommittedNoSession: ({ file, line }: FileLine) =>
    `Line ${line} of ${file} is not committed yet, and no Claude Code session runs this command. ` +
    "rocky explains such a line from the edits of the session that asks: have its agent run rocky why.",
  uncommittedNotWritten: ({ file, line }: FileLine, session: string) =>
    `Line ${line} of ${file} is not committed yet, and session ${session} did not write it as it is. rocky did not see why.`,
  searchUsage: () => 'Search for what, question? Run: rocky search "<text>" [--repo <repo folder>].',
  hit: ({ kind, at, age, session, run, turn, snapshot, excerpt, calls }: Hit & { age: number | null }) => {
    const branch = snapshot?.anchor.branch
    const about = [HIT_KINDS[kind], dated(at, age), branch && `on ${branch}`, calls && backing(kind, calls)].filter(Boolean)
    // A Session's title names no Turn: its first one shows what it is about.
    return `${session}${run && `/${run}`}:${turn ?? 1}  ${about.join("  ")}\n    ${flat(excerpt)}`
  },
  howToShow: (folder: string | undefined) => `To read one in short: rocky show <session:turn>${folder === undefined ? "" : ` ${quoted(folder)}`}`,
  moreHits: (shown: number) => `Only the ${shown} best matches are shown. Rarer words, question?`,
  noHits: (text: string, name: string) => `Nothing about "${text}" in ${name}. rocky looked.`,
  pendingUsage: () => "Which session, question? Run: rocky pending [<repo folder>] [--record <session id>].",
  pendingEntry: ({ id, folder, started, prompt, gone }: ListedSession) =>
    `${started}  ${id}  ${folder}  ${oneLine(prompt)}${gone ? "  (transcript gone: no longer recordable)" : ""}`,
  howToRecord: (folder: string) => `Record one, question? Run: rocky pending ${quoted(folder)} --record <session id>`,
  nothingPending: (name: string, days: number) => `No unrecorded session of ${name} in the last ${days} days.`,
  notPending: (id: string, name: string, folder: string) =>
    `${BAD} ${id} is not an unrecorded session of ${name}. Fix: run rocky pending ${quoted(folder)} to see them.`,
  transcriptGone: (id: string, transcript: string) => `${BAD} Session ${id} is no longer recordable: its transcript ${transcript} is gone.`,
  sessionRecorded: (id: string, name: string) => `Amaze! Session ${id} recorded in ${name}.`,
  load: {
    usage: () => "Load from when, question? Run: rocky load [<repo folder>] [--since <YYYY-MM-DD>] [--all] [--yes].",
    entry: ({ id, folder, started, prompt, changed }: LoadableSession) =>
      `${started}  ${id}  ${folder}  ${oneLine(prompt)}${changed ? "" : "  (changed nothing here)"}`,
    question: ({ name, folder }: Repo, count: number, left: number, since: string | undefined, all: boolean) =>
      `Load ${counted(count, "session")} into ${name}, question? ${left > 0 ? `${onlyStarted(left)} ` : ""}Nothing is loaded yet. ` +
      `To load, run: rocky load ${quoted(folder)}${since === undefined ? "" : ` --since ${since}`}${all ? " --all" : ""} --yes`,
    nothing: (name: string, since: string, left: number) =>
      `No session to load that changed ${name} since ${since}.${left > 0 ? ` ${onlyStarted(left)}` : ""}`,
    done: (name: string, sessions: number, commits: number) =>
      `Amaze! ${counted(sessions, "session")} loaded into ${name}, behind ${counted(commits, "commit")}.`,
    failed: (id: string, error: unknown) =>
      `${BAD} Session ${id} did not load whole: ${error instanceof Error ? error.name : "error"}. Fix: run rocky doctor, then load again.`,
    unwatched: ({ name, folder }: Repo) => `rocky does not watch ${name}, so it records no new session there. To record them, run: rocky watch ${quoted(folder)}`,
  },
  reindexed: (name: string, sessions: number) => `Amaze! Index rebuilt for ${name}: ${counted(sessions, "session")}.`,
  relinked: (name: string, { lines, before, commits, gone }: { lines: number; before: number; commits: number; gone: number }) =>
    `Amaze! Linked the lines of ${counted(commits, "commit")} of ${name} again: ${counted(lines, "line")} ${lines === 1 ? "links" : "link"} to a Turn, ${before} did before.` +
    (gone > 0 ? ` ${counted(gone, "commit")} ${gone === 1 ? "is in no clone any more, and keeps its links" : "are in no clone any more, and keep their links"}.` : ""),
  forgetWhich: () => "Forget which session, question? Run: rocky forget <session> [<repo folder>] [--yes].",
  forgetQuestion: (session: string, name: string, folder: string) =>
    `Forget session ${session} of ${name}, question? It deletes rocky's copy of its transcript, its Snapshots and their Notes, and its links to commits, for good. ` +
    "If that session is still open, end it first, or its next turn end can record it again. " +
    `Nothing is deleted yet. To confirm, run: rocky forget ${session} ${quoted(folder)} --yes`,
  noSuchSession: (session: string, name: string) =>
    `${BAD} The store of ${name} holds no session ${session}. Fix: check the id, and name the repo that recorded it.`,
  forgotten: (session: string, name: string) => `Session ${session} is gone from ${name}. rocky forgets.`,
  damagedSession: (name: string, folder: string) =>
    `${BAD} rocky cannot read the files of a session of ${name} (${folder}). ` +
    `Fix: restore that folder from a backup, or delete it; then run rocky reindex in a clone of ${name}.`,
  damagedCommit: (name: string, file: string) =>
    `${BAD} rocky cannot read the links of a commit of ${name} (${file}). ` +
    `Fix: restore that file from a backup, or delete it; then run rocky reindex in a clone of ${name}.`,
  driftedIndex: (name: string, store: string) =>
    `${BAD} The index of ${name} (${store}) does not match its files. Fix: run rocky reindex in a clone of ${name}.`,

  // These never repeat the marked text, which may be a secret.
  marked: (name: string, kind: string, places: number, sessions: number) =>
    `Understand. Marked as ${kind} in ${name}: ${counted(places, "place")} in ${counted(sessions, "session")}. New sessions get the same mark.`,
  rescanned: (name: string, marks: number, sessions: number) =>
    `Amaze! Scanned ${name} again: ${counted(marks, "new mark")} in ${counted(sessions, "session")}.`,
  markUsage: () =>
    `${BAD} Mark what, question? Fix: run rocky mark <secret|personal|client> <text> [<repo folder>], or give - as the text and write it to stdin.`,
  noHome: () => `${BAD} HOME is not set, so rocky has nowhere to keep its store. Fix: set HOME, then run it again.`,

  /** What a stored Transcript holds in place of a picture. */
  pictureLeftOut: (bytes: number) => `[picture not kept by rocky: ${Math.max(1, Math.round(bytes / 1000))} KB]`,

  // Lines in rocky's log, one per hook error or rebuilt index. They never quote the payload, which may hold secrets.
  indexRebuilt: (name: string) => `rocky rebuilt the Index of ${name}: it was damaged.`,
  hookNotJson: (event: string, bytes: number) => `rocky hook ${event}: the payload is not valid JSON (${bytes} bytes).`,
  hookNotObject: (event: string) => `rocky hook ${event}: the payload is not a JSON object.`,
  hookNoSession: (event: string) => `rocky hook ${event}: the payload names no session id with its transcript path.`,
  hookUnknownEvent: (event: string | undefined) => `rocky hook${event === undefined ? "" : ` ${event}`}: unknown event.`,
  hookFailed: (event: string | undefined, cause: string, session: string | null) =>
    `rocky hook ${event}: ${cause}${session ? `, session ${session}` : ""}.`,
}
