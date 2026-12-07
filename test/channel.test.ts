import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test } from "bun:test";

import type { AgentInfo } from "../core/agents.ts";
import { withStore } from "../core/store.ts";
import { bind, drain, loadsChannel, probe } from "../channel/delivery.ts";

let n = 0;
const paths: string[] = [];

function freshDb(): string {
  const path = `${tmpdir().replace(/\\/g, "/")}/crew-channel-test-${process.pid}-${n++}.db`;
  paths.push(path);
  return path;
}

afterEach(() => {
  for (const p of paths.splice(0)) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        unlinkSync(p + suffix);
      } catch {
        /* already gone */
      }
    }
  }
});

const agent = (pid: number, sessionId: string): AgentInfo => ({
  sessionId, name: "", status: "idle", cwd: "/nowhere", pid, startedAtMs: 0,
});

describe("loadsChannel", () => {
  test("needs the flag and this server's name", () => {
    expect(loadsChannel("claude --dangerously-load-development-channels server:crew")).toBe(true);
    expect(loadsChannel("claude --channels plugin:crew@local")).toBe(true);
    expect(loadsChannel("claude")).toBe(false);
    expect(loadsChannel("claude --channels server:crewmates")).toBe(false);
    expect(loadsChannel("claude --dangerously-load-development-channels server:webhook")).toBe(false);
  });
});

describe("bind", () => {
  test("finds the session through a shell between it and Claude Code", () => {
    const tree: Record<number, { ppid: number; cmd: string }> = {
      200: { ppid: 100, cmd: "cmd.exe /c bun server.ts" },
      100: { ppid: 1, cmd: "claude --dangerously-load-development-channels server:crew" },
    };
    const found = bind([agent(100, "sess-a"), agent(300, "sess-b")], 200, (pid) => tree[pid] ?? null);
    expect(found?.sessionId).toBe("sess-a");
    expect(found?.active).toBe(true);
  });

  test("a session started without the flag binds but stays inactive", () => {
    const found = bind([agent(100, "sess-a")], 100, () => ({ ppid: 1, cmd: "claude -p" }));
    expect(found?.active).toBe(false);
  });

  test("no matching ancestor binds nothing", () => {
    expect(bind([agent(999, "x")], 100, () => ({ ppid: 1, cmd: "" }))).toBeNull();
  });
});

describe("probe and drain", () => {
  test("only directed messages and user notes wake a session", () => {
    const dbPath = freshDb();
    const now = 1_700_000_000_000;
    withStore(dbPath, (store) => {
      store.register("me", "/t", "main", now);
      store.register("peer", "/t", "main", now);
      store.endTurn("me", now);
      store.post(store.handleFor("peer")!, "done", "routine broadcast", now + 1);
    });
    expect(probe(dbPath, "me")).toEqual({ pending: false, turnOver: true, neverStopped: false });

    withStore(dbPath, (store) =>
      store.postFromCaller({
        sessionId: "", projectRoot: "", kind: "note", body: "run the tests", nowMs: now + 2,
        to: { sessionId: "me", name: "Akari" },
      }),
    );
    expect(probe(dbPath, "me")?.pending).toBe(true);

    const binding = { sessionId: "me", dbPath, claudePid: 1, active: true };
    const delivery = drain(binding, now + 3);
    expect(delivery?.content).toContain("the user, to Akari: run the tests");
    expect(delivery?.content).toContain("routine broadcast");
    expect(delivery?.meta.count).toBe("2");
    expect(drain(binding, now + 4)).toBeNull();
    expect(probe(dbPath, "me")?.pending).toBe(false);
  });

  test("a new prompt after the last stop reads as busy", () => {
    const dbPath = freshDb();
    const now = 1_700_000_000_000;
    withStore(dbPath, (store) => {
      store.register("me", "/t", "main", now);
      store.endTurn("me", now);
      store.touch("me", now + 5);
    });
    expect(probe(dbPath, "me")?.turnOver).toBe(false);
  });
});
