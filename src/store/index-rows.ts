// The tables of a store's SQLite index: what each row holds, how the rows are made
// from the store's files, and every query that reads them back.
import type { DatabaseSync } from "node:sqlite"
import { join } from "node:path"

import { readSession, type Session, type ToolCall, type Turn, typed } from "../claude-code.ts"
import { type Edit, type Script, scriptsIn, type TurnEdit, turnEditsIn, type Work, type Writer } from "../linker.ts"
import { commitFile, sessionFile, type Snapshot, snapshotsOf } from "./files.ts"
import { storedFiles } from "./transcripts.ts"

/** Bump when the index's tables change: an index of another version is rebuilt from the files. */
export const INDEX_VERSION = 9

export const INDEX_TABLES = `
  DROP TABLE IF EXISTS sessions;
  DROP TABLE IF EXISTS turns;
  DROP TABLE IF EXISTS tool_calls;
  DROP TABLE IF EXISTS edits;
  DROP TABLE IF EXISTS scripts;
  DROP TABLE IF EXISTS texts;
  DROP TABLE IF EXISTS commits;
  CREATE TABLE sessions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, cwd TEXT, started TEXT, ended TEXT);
  CREATE TABLE turns (
    session TEXT NOT NULL, run TEXT NOT NULL, turn INTEGER NOT NULL, at TEXT, prompt TEXT NOT NULL,
    PRIMARY KEY (session, run, turn)
  );
  CREATE TABLE edits (
    session TEXT NOT NULL, run TEXT NOT NULL, turn INTEGER NOT NULL, call TEXT NOT NULL, file TEXT NOT NULL, at TEXT NOT NULL, until TEXT, added TEXT NOT NULL,
    PRIMARY KEY (session, run, call, file)
  );
  CREATE TABLE scripts (
    session TEXT NOT NULL, run TEXT NOT NULL, turn INTEGER NOT NULL, call TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL, cwd TEXT NOT NULL,
    PRIMARY KEY (session, run, call)
  );
  CREATE VIRTUAL TABLE texts USING fts5 (
    text, kind UNINDEXED, session UNINDEXED, run UNINDEXED, turn UNINDEXED, snapshot UNINDEXED, at UNINDEXED, calls UNINDEXED
  );
  INSERT INTO texts (texts, rank) VALUES ('secure-delete', 1);
  CREATE TABLE commits (session TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (session, sha));
  PRAGMA user_version = ${INDEX_VERSION};
`

/** How many times each tool was called, by its name, the most called first. */
export type CallCounts = [tool: string, count: number][]

/**
 * A row of the index's `texts`, without its text: a Session's title, a Turn, or
 * a Note with the id of its Snapshot and the Turn it was taken in.
 * `calls` are the tool calls that could back what the text claims: a Turn's own, or those of a Note's Session that were over before it.
 */
export type TextRow = {
  kind: "session" | "turn" | "note"
  session: string
  run: string
  turn: number | null
  snapshot: string | null
  at: string | null
  calls: CallCounts | null
}

/** Replaces a Session's rows in the index with what its stored files hold. */
export function indexSession(db: DatabaseSync, store: string, id: string, { fresh = false, session: parsed }: { fresh?: boolean; session?: Session } = {}): void {
  if (!fresh) deleteSessionRows(db, id)
  const folder = join(store, "sessions", id)
  const meta = sessionFile(store, id)
  if (!meta) return
  const session = parsed ?? readSession(storedFiles(folder))
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)").run(id, meta.agent, session.cwd, session.started, session.ended)
  insertSessionRows(db, id, session)
  indexTexts(db, id, session, snapshotsOf(store, id))
}

function deleteSessionRows(db: DatabaseSync, id: string): void {
  db.prepare("DELETE FROM sessions WHERE id = ?").run(id)
  db.prepare("DELETE FROM turns WHERE session = ?").run(id)
  db.prepare("DELETE FROM edits WHERE session = ?").run(id)
  db.prepare("DELETE FROM scripts WHERE session = ?").run(id)
  db.prepare("DELETE FROM texts WHERE session = ?").run(id)
}

function insertSessionRows(db: DatabaseSync, id: string, session: Session): void {
  const turn = db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?, ?)")
  const edit = db.prepare("INSERT OR REPLACE INTO edits VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  for (const { run, turn: number, at, prompt } of session.turns) turn.run(id, run ?? "", number, at, prompt)
  for (const { run, turn: number, call, file, at, until, added } of turnEditsIn(id, session.turns)) {
    edit.run(id, run ?? "", number, call, file, at, until, JSON.stringify(added))
  }
  const script = db.prepare("INSERT OR REPLACE INTO scripts VALUES (?, ?, ?, ?, ?, ?, ?)")
  for (const { run, turn: number, call, at, text, cwd } of scriptsIn(id, session.turns)) script.run(id, run ?? "", number, call, at, text, cwd)
}

/** Adds what `rocky search` finds of a Session to the index: its title, its Turns and its Notes. */
function indexTexts(db: DatabaseSync, id: string, { title, started, turns }: Session, snapshots: Snapshot[]): void {
  const insert = db.prepare("INSERT INTO texts VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  const add = (text: string, { kind, run, turn, snapshot, at, calls }: Omit<TextRow, "session">) =>
    insert.run(text, kind, id, run, turn, snapshot, at, calls && JSON.stringify(calls))
  if (title) add(title, { kind: "session", run: "", turn: null, snapshot: null, at: started, calls: null })
  for (const { run, turn, at, prompt, work, calls } of turns) {
    const said = work.filter((step) => typeof step === "string")
    add([typed(prompt), ...said].join("\n"), { kind: "turn", run: run ?? "", turn, snapshot: null, at, calls: counted(calls) })
  }
  const noted = snapshots.filter(({ note }) => note !== undefined)
  if (noted.length === 0) return
  const called = turns.flatMap(({ calls }) => calls)
  for (const { id: snapshot, at, note } of noted) {
    const before = called.filter(({ ended }) => ended !== null && ended <= at)
    add(note!, { kind: "note", run: "", turn: turnAt(turns, at), snapshot, at, calls: counted(before) })
  }
}

/** The number of the main Transcript's Turn under way at a time, or null before its first. */
export function turnAt(turns: Turn[], at: string): number | null {
  return turns.findLast((turn) => turn.run === null && turn.at !== null && turn.at <= at)?.turn ?? null
}

/** Counts tool calls by tool, the most called first, then by name. */
function counted(calls: ToolCall[]): CallCounts {
  const counts = new Map<string, number>()
  for (const { tool } of calls) counts.set(tool, (counts.get(tool) ?? 0) + 1)
  return [...counts].sort(([a, most], [b, next]) => next - most || (a < b ? -1 : 1))
}

/** Replaces a commit's rows in the index, one per Session linked to it, with what its file holds. */
export function indexCommit(db: DatabaseSync, store: string, sha: string, fresh = false): void {
  if (!fresh) db.prepare("DELETE FROM commits WHERE sha = ?").run(sha)
  const row = db.prepare("INSERT INTO commits VALUES (?, ?)")
  for (const session of commitFile(store, sha)?.sessions ?? []) row.run(session, sha)
}

/** Whether the index holds a Session, and when that one was last added to. */
export function indexedSession(db: DatabaseSync, id: string): { hasRow: boolean; endedBefore: string | null } {
  const row = db.prepare("SELECT ended FROM sessions WHERE id = ?").get(id)
  return { hasRow: row !== undefined, endedBefore: typeof row?.ended === "string" ? row.ended : null }
}

/** When the first Session in an index began, or null when none has a time. */
export function earliestStart(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT MIN(started) AS earliest FROM sessions WHERE started IS NOT NULL").get()
  return typeof row?.earliest === "string" ? row.earliest : null
}

/** When each Session in an index began and was last added to, by id. */
export function timesOf(db: DatabaseSync): Map<string, { started: string; ended: string }> {
  const rows = db.prepare("SELECT id, started, ended FROM sessions WHERE started IS NOT NULL").all()
  return new Map(rows.map(({ id, started, ended }) => [String(id), { started: String(started), ended: String(ended) }]))
}

/** The SHAs of the commits linked to a Session. */
export function commitsOf(db: DatabaseSync, session: string): string[] {
  return db.prepare("SELECT sha FROM commits WHERE session = ?").all(session).map(({ sha }) => String(sha))
}

/** Every Session and commit that are linked. */
export function allLinksOf(db: DatabaseSync): { session: string; sha: string }[] {
  return db.prepare("SELECT session, sha FROM commits").all().map(({ session, sha }) => ({ session: String(session), sha: String(sha) }))
}

/** The texts that hold any word of `query`, each with the words around the match, the best match first and `limit` at most. */
export function matchingTexts(db: DatabaseSync, query: string, limit: number): (TextRow & { excerpt: string })[] {
  // Each word is quoted, so that FTS5 reads none as an operator.
  const match = query.split(/\s+/).map((word) => `"${word.replaceAll('"', '""')}"`).join(" OR ")
  // Equal matches are put in an order that does not depend on when each one was indexed.
  const rows = db
    .prepare(
      `SELECT *, snippet(texts, 0, '', '', '…', 24) AS excerpt FROM texts WHERE texts MATCH ?
      ORDER BY rank, at DESC, session, run, turn, snapshot LIMIT ?`
    )
    .all(match, limit) as (Omit<TextRow, "calls"> & { calls: string | null; excerpt: string })[]
  return rows.map((row) => ({ ...row, calls: row.calls === null ? null : JSON.parse(row.calls) }))
}

/** The work of Sessions, with each edited file's path as the Transcript gives it. */
export function workOf(db: DatabaseSync, sessions: string[]): Work {
  const edits = db.prepare("SELECT * FROM edits WHERE session = ?")
  const scripts = db.prepare("SELECT * FROM scripts WHERE session = ?")
  return {
    edits: sessions.flatMap((session) =>
      edits.all(session).map((row): TurnEdit => ({ ...writerOf(session, row), ...changeOf(row), added: JSON.parse(String(row.added)) }))
    ),
    scripts: sessions.flatMap((session) =>
      scripts.all(session).map(scriptOf)
    ),
  }
}

/** Every edit and Script in an index. */
export function allWorkOf(db: DatabaseSync): { edits: Edit[]; scripts: Script[] } {
  return {
    edits: db
      .prepare("SELECT session, file, at, until FROM edits")
      .all()
      .map((row) => ({ session: String(row.session), ...changeOf(row) })),
    scripts: db.prepare("SELECT * FROM scripts").all().map(scriptOf),
  }
}

/** The Script that a row of the index holds. */
function scriptOf(row: Record<string, unknown>): Script {
  return { ...writerOf(String(row.session), row), at: String(row.at), text: String(row.text), cwd: String(row.cwd) }
}

/** The tool call that a row of a Session in the index is about. */
function writerOf(session: string, { run, turn, call }: Record<string, unknown>): Writer {
  return { session, run: run === "" ? null : String(run), turn: Number(turn), call: String(call) }
}

/** The file of an edit in the index, and when it was made. */
function changeOf({ file, at, until }: Record<string, unknown>): Omit<Edit, "session"> {
  return { file: String(file), at: String(at), until: until === null ? null : String(until) }
}

/** An index's version and rows, whatever the order they were added in. */
export function contentOf(db: DatabaseSync): unknown {
  const rows = ["sessions", "turns", "edits", "scripts", "texts", "commits"].map((table) =>
    db.prepare(`SELECT * FROM ${table}`).all().map((row) => JSON.stringify(row)).sort()
  )
  return [db.prepare("PRAGMA user_version").get(), ...rows]
}
