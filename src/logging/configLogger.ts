export interface Logger {
  debug: (...args: unknown[]) => void;
  debugJson: (label: string, value: unknown) => void;
  log: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
}

const MAX_LINE = 2000;
// Text from a request or a backend could fake log lines with these, or hide
// them in a terminal. Tabs, bold, dim and colors (but not black) stay.
const CONTROLS =
  /(?!\t|\u001b\[(?:1|22?|3[1-79]|9[0-7])m)[\p{Cc}\u2028\u2029]/gu;

function escapeControl(character: string): string {
  return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/** The arguments as one short line. Line breaks around it stay. */
function toLine(args: unknown[]): string {
  const text = args.map((a) => String(a)).join(" ");
  const short =
    text.length > MAX_LINE
      ? `${text.slice(0, MAX_LINE)}… (${text.length} characters)`
      : text;
  const line = short.trim();
  return (
    short.replace(line, () => line.replace(CONTROLS, escapeControl)) + "\n"
  );
}

export function debug(debugMode: boolean, ...args: unknown[]): void {
  if (debugMode) {
    try {
      process.stdout.write(args.map((a) => String(a)).join(" ") + "\n");
    } catch {}
  }
}

export function error(...args: unknown[]): void {
  try {
    process.stderr.write(toLine(args));
  } catch {}
}

export function warn(...args: unknown[]): void {
  try {
    process.stderr.write(toLine(args));
  } catch {}
}

export function info(...args: unknown[]): void {
  try {
    process.stdout.write(toLine(args));
  } catch {}
}

export function createLogger(debugMode: boolean | string = false): Logger {
  const isDebugEnabled =
    typeof debugMode === "string" ? debugMode === "true" : Boolean(debugMode);

  return {
    debug: (...args: unknown[]) => debug(isDebugEnabled, ...args),
    debugJson: (label: string, value: unknown) => {
      if (isDebugEnabled) {
        debug(true, label, JSON.stringify(value, null, 2));
      }
    },
    log: (...args: unknown[]) => debug(isDebugEnabled, ...args),
    error,
    warn,
    info,
  };
}

export default { debug, error, warn, info, createLogger };
