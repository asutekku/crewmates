import { describe, expect, test } from "bun:test";

import type { Session } from "../core/store.ts";
import { byName, decide, haikuPrompt, parseHaiku } from "../voice/route.ts";

function session(alias: string, extra: Partial<Session> = {}): Session {
  return {
    sessionId: `id-${alias}`, handle: `h-${alias}`, name: `term-${alias}`, alias, role: "", persona: "",
    status: "", blocked: "", worktree: "/tree", branch: "main", behindBase: -1, baseBranch: "",
    lineageFrom: "", intent: "", title: "", summary: "", summaryMs: 0, lastSeenMs: 0, lastTurnMs: 0,
    startedMs: 0, ...extra,
  };
}

const live = [session("Akari"), session("Hopper"), session("runner")];

describe("byName", () => {
  test("first word picks the agent, filler and punctuation ignored", () => {
    expect(byName(live, "Hey Akari, run the tests.")).toEqual({ target: "Akari", instruction: "run the tests." });
    expect(byName(live, "hopper: rebase on main")?.target).toBe("Hopper");
  });

  test("everyone broadcasts", () => {
    expect(byName(live, "everyone, pull main")).toEqual({ target: "everyone", instruction: "pull main" });
  });

  test("a prefix or an unknown word is not a name", () => {
    expect(byName(live, "run the tests")).toBeNull();
    expect(byName(live, "a car he run the tests")).toBeNull();
  });
});

describe("decide", () => {
  test("a confident roster name is sent", () => {
    const route = decide(live, "a car he run tests", { target: "akari", confidence: 0.9, instruction: "run tests" });
    expect(route).toMatchObject({ status: "sent", target: "Akari", instruction: "run tests" });
  });

  test("low confidence asks first", () => {
    expect(decide(live, "x", { target: "Hopper", confidence: 0.5, instruction: "x" }).status).toBe("confirm");
  });

  test("a name not on the roster is never sent", () => {
    expect(decide(live, "x", { target: "Vega", confidence: 1, instruction: "x" }).status).toBe("none");
    expect(decide(live, "x", null).status).toBe("none");
  });
});

describe("haiku io", () => {
  test("parses JSON inside other text", () => {
    expect(parseHaiku('sure ```json\n{"target":"Akari","confidence":0.7,"instruction":"go"}\n```'))
      .toEqual({ target: "Akari", confidence: 0.7, instruction: "go" });
    expect(parseHaiku("no idea")).toBeNull();
  });

  test("the prompt lists each agent with what it is doing", () => {
    const prompt = haikuPrompt([session("Akari", { title: "auth migration" })], "akari go");
    expect(prompt).toContain("- Akari, branch main\n  session name: auth migration");
  });

  test("the prompt carries each agent's conversation and only allows roster names", () => {
    const context = new Map([["id-Akari", { title: "Voice and channels", prompts: ["add hey claude"], said: "Pushed it." }]]);
    const prompt = haikuPrompt([session("Akari", { title: "stale" })], "the voice agent, ping", context);
    expect(prompt).toContain("session name: Voice and channels");
    expect(prompt).toContain('the user said to it: "add hey claude"');
    expect(prompt).toContain('it last said: "Pushed it."');
    expect(prompt).toContain('exactly one of ["Akari","everyone"]');
  });
});
