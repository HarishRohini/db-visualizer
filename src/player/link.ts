/** Everything someone did in the playground, small enough to put in an address: #page~data. */
export interface Shared {
  commands: string[];
  /** Which step of the last command to show. */
  at: number;
  settings: Record<string, number>;
  /** What the guided chapters ran, if that was not the usual. */
  base?: string[];
}

const LONGEST_LINK = 12000;
const MOST_COMMANDS = 400;
const LONGEST_COMMAND = 500;

/** The page and the shared data in an address. */
export function route(hash = location.hash): { id: string; data: string | null } {
  const [, id = '', data = null] = hash.match(/^#([^~]*)(?:~(.*))?$/) ?? [];
  return { id, data };
}

/** Null if this is too much for a link. */
export function encode(shared: Shared): string | null {
  const json = JSON.stringify([shared.commands, shared.at, shared.settings, shared.base ?? null]);
  const bytes = Array.from(new TextEncoder().encode(json), (b) => String.fromCharCode(b)).join('');
  const data = btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return decode(data) ? data : null;
}

const areCommands = (x: unknown): x is string[] =>
  Array.isArray(x) &&
  x.length <= MOST_COMMANDS &&
  x.every((c) => typeof c === 'string' && c.length <= LONGEST_COMMAND);

/** Anyone can write a link, so nothing in it is taken for granted. Returns null if it makes no sense. */
export function decode(data: string): Shared | null {
  if (data.length > LONGEST_LINK) return null;
  try {
    const bytes = atob(data.replaceAll('-', '+').replaceAll('_', '/'));
    const json = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(bytes, (c) => c.charCodeAt(0)),
    );
    const parts: unknown = JSON.parse(json);
    if (!Array.isArray(parts) || parts.length !== 4) return null;
    const [commands, at, settings, base] = parts as unknown[];
    if (!areCommands(commands) || !(base === null || areCommands(base))) return null;
    if (typeof at !== 'number' || !Number.isInteger(at) || at < 0) return null;
    if (typeof settings !== 'object' || settings === null) return null;
    if (!Object.values(settings).every((v) => typeof v === 'number')) return null;
    return { commands, at, settings: { ...settings } as Record<string, number>, ...(base && { base }) };
  } catch {
    return null;
  }
}
