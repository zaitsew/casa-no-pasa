/**
 * Counters for `./check.sh usage` and `teyla products`: key=value lines from the product's own store.
 * A local database (CASANOPASA_DB_PATH, default ./data/casanopasa.db) wins; with none, the live store on the
 * droplet is read over ssh, read-only (scripts/usage-source.ts). With neither: usage_probe=unreachable and a
 * reason, never zeros.
 */
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { dbPath, openStore } from "../src/engine/store";
import { printProbe } from "./usage-source";

if (existsSync(".env")) process.loadEnvFile(".env");
printProbe<DatabaseSync>({
  localPath: dbPath(),
  live: { host: "deploy@159.89.99.84", container: "srv-casanopasa-1", path: "/data/casanopasa.db" },
  local: (path) => {
    const store = openStore(path);
    try {
      return { ...store.usage() };
    } finally {
      store.close();
    }
  },
  counters: (db) => ({ ...openStore(":memory:", { db }).usage() }),
});
