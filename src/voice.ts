// Every string rocky shows lives here, so its Project Hail Mary voice can be
// tuned in one place. Command names stay plain; only the text around them jokes.

const BAD = "Bad bad bad."

export const voice = {
  usage: (command: string | undefined) =>
    `${command === undefined ? "Command, question?" : `Unknown command ${command}, question?`} ` +
    "Commands: rocky install, rocky doctor, rocky hook <event>.",

  hooksAdded: (file: string) => `Hooks added to ${file}.`,
  hooksAlreadyThere: (file: string) => `Hooks already in ${file}. Nothing to change.`,
  handledThroughTarget: (link: string, file: string) => `${link} links to ${file}: handled there.`,

  wholeInstall: (files: { file: string; links: string[] }[]) =>
    `Fist my bump. rocky's hooks are in ${files
      .map(({ file, links }) => (links.length > 0 ? `${file} (also through ${links.join(", ")})` : file))
      .join(", ")}.`,

  noConfigFolder: () => `${BAD} No Claude Code config folder found. Fix: start Claude Code once, then run rocky install.`,
  missingHook: (file: string, event: string) => `${BAD} ${file} lacks the ${event} hook. Fix: run rocky install.`,
  unreadableSettings: (file: string) =>
    `${BAD} ${file} is not settings rocky can read. Fix: make it valid JSON with a hooks object of lists, then run rocky install.`,
  brokenLink: (link: string, target: string) =>
    `${BAD} ${link} links to ${target}, which does not exist. ` +
    `Fix: point it at a settings file that exists (ln -sf <file> ${link}), or remove it; then run rocky install.`,

  // Lines in rocky's log, one per hook error. They never quote the payload, which may hold secrets.
  hookNotJson: (event: string, bytes: number) => `rocky hook ${event}: the payload is not valid JSON (${bytes} bytes).`,
  hookNotObject: (event: string) => `rocky hook ${event}: the payload is not a JSON object.`,
  hookUnknownEvent: (event: string | undefined) => `rocky hook${event === undefined ? "" : ` ${event}`}: unknown event.`,
  hookFailed: (event: string | undefined, error: unknown) =>
    `rocky hook ${event}: ${error instanceof Error ? error.name : "error"}.`,
}
