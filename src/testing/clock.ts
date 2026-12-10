/** A test's clock: each Transcript line and git command on it comes one second after the one before. */
export type Clock = { second: number }

/** The clock's time, as it moves on by a second. */
export function tick(clock: Clock): string {
  return new Date(Date.UTC(2026, 11, 7, 12, 0, clock.second++)).toISOString()
}

/** The environment that makes git run as a test user at the clock's next second. */
export function gitEnv(clock: Clock): Record<string, string> {
  const now = tick(clock)
  return {
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_AUTHOR_DATE: now,
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_COMMITTER_DATE: now,
    GIT_EDITOR: "true",
  }
}
