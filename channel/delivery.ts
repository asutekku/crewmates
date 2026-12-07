/**
 * What the crew channel delivers, and when. The MCP transport is in server.ts.
 *
 * The hooks deliver to a session that is working. This module covers the one
 * case they cannot: a session that is idle, where no hook will fire again.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { listAgents, type AgentInfo } from "../core/agents.ts";
import { resolveProject } from "../core/repo.ts";
import { formatMessages, TRUST_NOTE } from "../core/shared.ts";
import { withStore } from "../core/store.ts";
import { procInfo } from "./proc.ts";

export const CHANNEL_NAME = "crew";

export interface Binding {
  readonly sessionId: string;
  readonly dbPath: string;
  readonly claudePid: number;
  /** False when Claude Code runs this server without the channel flag. */
  readonly active: boolean;
}

/** True when the command line loads this server as a channel. */
export function loadsChannel(cmd: string): boolean {
  const flag = /--dangerously-load-development-channels|--channels/.test(cmd);
  return flag && new RegExp(`\\b(server|plugin):${CHANNEL_NAME}\\b`).test(cmd);
}

/**
 * Finds the session this server belongs to. Claude Code starts the server, so
 * one of the first few ancestors is the Claude process that `claude agents`
 * lists. Some launchers put a shell between them; three levels cover that.
 */
export function bind(
  agents: readonly AgentInfo[] = listAgents(),
  startPid: number = process.ppid,
  info = procInfo,
): Binding | null {
  let pid = startPid;
  for (let depth = 0; depth < 3 && pid > 1; depth++) {
    const proc = info(pid);
    const agent = agents.find((a) => a.pid === pid);
    if (agent) {
      return {
        sessionId: agent.sessionId,
        dbPath: resolveProject(agent.cwd).dbPath,
        claudePid: pid,
        active: proc !== null && loadsChannel(proc.cmd),
      };
    }
    if (!proc) return null;
    pid = proc.ppid;
  }
  return null;
}

export interface Pending {
  readonly pending: boolean;
  /** The Stop hook wrote `last_turn_ms` and nothing has run since. */
  readonly turnOver: boolean;
  /** No turn has ended yet, so the store cannot tell idle from busy. */
  readonly neverStopped: boolean;
}

/**
 * Read-only probe, cheap enough to run every second. Its filter is the same
 * as `drainDirected`: directed messages and user notes only.
 */
export function probe(dbPath: string, sessionId: string): Pending | null {
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query(
      `SELECT s.last_turn_ms AS turn, s.last_seen_ms AS seen, EXISTS(
         SELECT 1 FROM messages m
          WHERE m.id > s.last_read_id AND m.handle != s.handle
            AND (m.to_session = '' OR m.to_session = s.session_id)
            AND (m.kind = 'note' OR m.to_session = s.session_id)
       ) AS pending
       FROM sessions s WHERE s.session_id = ?`,
    ).get(sessionId) as { turn: number; seen: number; pending: number } | null;
    if (!row) return null;
    return {
      pending: row.pending === 1,
      turnOver: row.turn > 0 && row.turn >= row.seen,
      neverStopped: row.turn === 0,
    };
  } finally {
    db.close();
  }
}

export interface Delivery {
  readonly content: string;
  readonly meta: Record<string, string>;
}

/**
 * Drains ALL unread lines, not only the directed ones that caused the wake-up.
 * `drainDirected` cannot move the cursor past an older broadcast, so the same
 * directed line would wake the session again after every turn.
 */
export function drain(binding: Binding, nowMs: number): Delivery | null {
  const messages = withStore(binding.dbPath, (store) => store.drainUnread(binding.sessionId));
  if (messages.length === 0) return null;
  const from = [...new Set(messages.map((m) => (m.kind === "note" ? "the user" : m.from)))];
  const lines = [`${messages.length} crew message(s) while this session was idle:`];
  lines.push(...formatMessages(messages, nowMs), "", TRUST_NOTE);
  return {
    content: lines.join("\n"),
    meta: { from: from.join(", "), count: String(messages.length) },
  };
}
