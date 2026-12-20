/**
 * Where `./check.sh usage` reads its counters from.
 *
 *   1. A database file on this machine (the product's own path)   -> usage_source=local
 *   2. Else the live store on the droplet, read-only over ssh       -> usage_source=live
 *   3. Else nothing measurable                                      -> usage_probe=unreachable + reason
 *
 * The live read never copies the database and never writes on the server. The repo's own counter code
 * runs here against a stand-in `db` that answers each SELECT from the live store: the SELECTs are sent
 * to the server in one batch (`ssh <host> docker exec -i <container> node -e <runner>`), where a
 * `node:sqlite` connection opened with readOnly:true runs them and returns the rows as JSON. The code
 * is replayed until it asks for nothing new (usually two or three rounds), so a counter means the same
 * thing on the live store as on a local one, and only the rows the counters select cross the wire.
 *
 * Writes the counter code makes on its way (a store's own start-up bookkeeping) are dropped, never sent.
 *
 * The ssh host defaults to the deploy target in scripts/deploy.sh. `USAGE_LIVE_SSH=user@host` changes it;
 * `USAGE_LIVE_SSH=off` turns the live read off.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

export interface LiveStore {
  /** Default ssh target: the one scripts/deploy.sh ships to. */
  host: string;
  /** The running container whose Node reads the database. */
  container: string;
  /** The database path inside that container. */
  path: string;
}

export interface Query {
  sql: string;
  params: unknown[];
}
type Row = Record<string, unknown>;
export type Answer = { rows: Row[] } | { error: string };

/** Runs a batch of read-only queries on the live store; one Answer per query, or the reason it could not. */
export type Remote = (queries: Query[]) => Answer[] | { unreachable: string };

/** A short, single-line reason with no `=`, so it stays one clean key=value line. */
export function oneLine(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "no detail";
  return line.replace(/=/g, ":").slice(0, 140);
}

// Runs on the server inside the container. No single quote may appear in it: it travels inside '…'.
const RUNNER = [
  'const { DatabaseSync } = require("node:sqlite");',
  'let buf = ""; process.stdin.on("data", (d) => { buf += d; });',
  'process.stdin.on("end", () => {',
  "  const { path, queries } = JSON.parse(buf);",
  "  const db = new DatabaseSync(path, { readOnly: true });",
  "  const out = queries.map((q) => { try { return { rows: db.prepare(q.sql).all(...q.params) }; } catch (e) { return { error: String(e && e.message || e) }; } });",
  "  process.stdout.write(JSON.stringify(out));",
  "});",
].join(" ");

export function sshRemote(live: LiveStore, host: string): Remote {
  return (queries) => {
    const remote = `docker exec -i ${live.container} node -e '${RUNNER}'`;
    const args = [
      "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
      "-o", "ControlMaster=auto", "-o", "ControlPath=/tmp/usage-ssh-%C", "-o", "ControlPersist=60",
      host, remote,
    ];
    const r = spawnSync("ssh", args, { input: JSON.stringify({ path: live.path, queries }), maxBuffer: 64 * 1024 * 1024, timeout: 90_000 });
    if (r.error) return { unreachable: `ssh: ${oneLine(r.error.message)}` };
    if (r.status !== 0) return { unreachable: `ssh exit ${r.status}: ${oneLine(r.stderr?.toString() ?? "")}` };
    try {
      const out = JSON.parse(r.stdout.toString()) as Answer[];
      if (!Array.isArray(out) || out.length !== queries.length) throw new Error("wrong answer count");
      return out;
    } catch (err) {
      return { unreachable: `bad answer from the server: ${oneLine(err instanceof Error ? err.message : String(err))}` };
    }
  };
}

const READ_ONLY = /^\s*(select|with)\b|^\s*pragma\s+[a-z_]+\s*(\(\s*[a-z_."']*\s*\))?\s*;?\s*$/i;
/** What a question not yet answered returns while discovering: a row that reads 0 in every column, so the counter code goes on to ask its next question. Its result is thrown away. */
const PLACEHOLDER: Row = new Proxy({}, { get: () => 0 });
const key = (q: Query) => `${q.sql}\u0000${JSON.stringify(q.params)}`;

/** The stand-in `db`: answers reads from `answers`, queues what it has not been told yet, drops writes. */
function standIn(answers: Map<string, Answer>, pending: Map<string, Query>) {
  const read = (sql: string, params: unknown[]): Row[] => {
    if (!READ_ONLY.test(sql)) throw new Error(`live probe is read-only; refused: ${sql.slice(0, 60)}`);
    const q = { sql, params };
    const a = answers.get(key(q));
    if (!a) {
      pending.set(key(q), q);
      return [PLACEHOLDER];
    }
    if ("error" in a) throw new Error(a.error);
    return a.rows;
  };
  const statement = (sql: string) => {
    const writes = !READ_ONLY.test(sql);
    return {
      get: (...p: unknown[]) => (writes ? undefined : read(sql, p)[0]),
      all: (...p: unknown[]) => {
        const rows = writes ? [] : read(sql, p);
        return rows[0] === PLACEHOLDER ? [] : rows;
      },
      iterate: (...p: unknown[]) => {
        const rows = writes ? [] : read(sql, p);
        return (rows[0] === PLACEHOLDER ? [] : rows)[Symbol.iterator]();
      },
      run: () => ({ changes: 0, lastInsertRowid: 0 }),
      setReadBigInts: () => {},
      setAllowBareNamedParameters: () => {},
    };
  };
  return { prepare: statement, exec: () => {}, close: () => {}, isOpen: true };
}

/**
 * Runs `fn` against the live store. `fn` must be a pure function of what it reads: it is called once
 * per round with answers gathered so far, and its result is the one from the round that asked for nothing new.
 */
export function replay<T>(fn: (db: never) => T, remote: Remote, maxRounds = 8): { value: T } | { unreachable: string } {
  // A counter that computes "7 days ago" from the clock would ask a new question every round: freeze the clock.
  const RealDate = Date;
  const frozen = RealDate.now();
  class FrozenDate extends RealDate {
    constructor(...a: unknown[]) {
      if (a.length === 0) super(frozen);
      else super(...(a as [string]));
    }
    static override now(): number {
      return frozen;
    }
  }
  globalThis.Date = FrozenDate as unknown as DateConstructor;
  try {
    return replayRounds(fn, remote, maxRounds);
  } finally {
    globalThis.Date = RealDate;
  }
}

function replayRounds<T>(fn: (db: never) => T, remote: Remote, maxRounds: number): { value: T } | { unreachable: string } {
  const answers = new Map<string, Answer>();
  for (let round = 0; round < maxRounds; round++) {
    const pending = new Map<string, Query>();
    let value: T | undefined;
    let failure: unknown;
    try {
      value = fn(standIn(answers, pending) as never);
    } catch (err) {
      failure = err;
    }
    if (pending.size === 0) {
      if (failure) return { unreachable: `read failed: ${oneLine(failure instanceof Error ? failure.message : String(failure))}` };
      return { value: value as T };
    }
    const queries = [...pending.values()];
    const got = remote(queries);
    if ("unreachable" in got) return got;
    queries.forEach((q, i) => answers.set(key(q), got[i]!));
  }
  return { unreachable: `read did not settle in ${maxRounds} rounds` };
}

export interface ProbeOptions<Db> {
  /** The product's own database path (what its server would open here). */
  localPath: string;
  live: LiveStore;
  env?: Record<string, string | undefined>;
  /** Open the local database, count, close. */
  local: (path: string) => Record<string, string | number>;
  /** Count from any db-like object; used for the live store. */
  counters: (db: Db) => Record<string, string | number>;
  /** Test seam: replaces ssh. */
  remote?: Remote;
}

/** The probe's lines, as [key, value] pairs, in print order. */
export function probeLines<Db>(opts: ProbeOptions<Db>): Array<[string, string | number]> {
  const env: Record<string, string | undefined> = opts.env ?? process.env;
  const unreachable = (reason: string): Array<[string, string | number]> => [["usage_probe", "unreachable"], ["usage_probe_reason", reason]];
  if (opts.localPath === ":memory:" || existsSync(opts.localPath)) {
    try {
      return [["usage_source", "local"], ...Object.entries(opts.local(opts.localPath))];
    } catch (err) {
      return unreachable(`read failed: ${oneLine(err instanceof Error ? err.message : String(err))}`);
    }
  }
  const host = (env.USAGE_LIVE_SSH ?? opts.live.host).trim();
  if (host === "off" || host === "") return unreachable("no local database and the live read is off (USAGE_LIVE_SSH)");
  const got = replay((db) => opts.counters(db as unknown as Db), opts.remote ?? sshRemote(opts.live, host));
  if ("unreachable" in got) return unreachable(got.unreachable);
  return [["usage_source", "live"], ...Object.entries(got.value)];
}

export function printProbe<Db>(opts: ProbeOptions<Db>): void {
  for (const [k, v] of probeLines(opts)) console.log(`${k}=${v}`);
}
