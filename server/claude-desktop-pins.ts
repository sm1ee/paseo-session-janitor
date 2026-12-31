import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ClaudeDesktopPins {
  cwds: string[];
  cliSessionIds: string[];
}

const real = (p: string) => realpath(p).catch(() => resolve(p));

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Scan ~/Library/Application Support/Claude<profile>/claude-code-sessions/<org>/<acct>/local_<uuid>.json
 * and collect cwds + cliSessionIds of all starred (pinned) Claude Desktop sessions.
 * Safe no-op on non-macOS hosts or when Claude Desktop is not installed.
 */
export async function readClaudeDesktopPins(
  appSupportDir = join(homedir(), "Library", "Application Support"),
): Promise<ClaudeDesktopPins> {
  const cwds = new Set<string>();
  const cliSessionIds = new Set<string>();
  const topEntries = await safeReaddir(appSupportDir);

  for (const name of topEntries) {
    if (!name.startsWith("Claude")) continue;
    const sessionsRoot = join(appSupportDir, name, "claude-code-sessions");
    for (const org of await safeReaddir(sessionsRoot)) {
      const orgDir = join(sessionsRoot, org);
      for (const acct of await safeReaddir(orgDir)) {
        const acctDir = join(orgDir, acct);
        for (const file of await safeReaddir(acctDir)) {
          if (!file.startsWith("local_") || !file.endsWith(".json")) continue;
          try {
            const raw = await readFile(join(acctDir, file), "utf8");
            const rec = JSON.parse(raw) as Record<string, unknown>;
            if (rec?.isStarred !== true) continue;
            for (const key of ["cwd", "originCwd", "worktreePath"] as const) {
              const val = rec[key];
              if (typeof val === "string" && val.trim()) {
                cwds.add(await real(val));
              }
            }
            if (typeof rec.cliSessionId === "string" && rec.cliSessionId.trim()) {
              cliSessionIds.add(rec.cliSessionId.trim());
            }
            if (Array.isArray(rec.bridgeSessionIds)) {
              for (const b of rec.bridgeSessionIds) {
                if (typeof b === "string" && b.trim()) cliSessionIds.add(b.trim());
              }
            }
          } catch {
            // Skip unreadable or malformed session files
          }
        }
      }
    }
  }

  return { cwds: [...cwds], cliSessionIds: [...cliSessionIds] };
}

/**
 * Best-effort read of Paseo Desktop pinned project IDs from Local Storage LevelDB.
 * Returns an empty array if Paseo Desktop is not installed on this host.
 */
export async function readPaseoPinnedProjectIds(
  appSupportDir = join(homedir(), "Library", "Application Support"),
): Promise<string[]> {
  const ldbDir = join(appSupportDir, "Paseo", "Local Storage", "leveldb");
  const files = await safeReaddir(ldbDir);
  const pinned = new Set<string>();
  const marker = /pinned[\s\S]{0,400}?((?:prj_[a-z0-9]+[\s\S]{0,40}?)+)/gi;
  const prjRe = /prj_[a-z0-9]+/g;

  for (const file of files) {
    if (!file.endsWith(".ldb") && !file.endsWith(".log")) continue;
    try {
      const buf = await readFile(join(ldbDir, file));
      const text = buf.toString("latin1");
      let m: RegExpExecArray | null;
      while ((m = marker.exec(text)) !== null) {
        const snippet = m[0];
        if (!snippet.includes("pinned__") && !snippet.includes("pinnedProject")) continue;
        let pm: RegExpExecArray | null;
        while ((pm = prjRe.exec(snippet)) !== null) {
          pinned.add(pm[0]);
        }
      }
    } catch {
      // Ignore unreadable leveldb files
    }
  }

  return [...pinned];
}
