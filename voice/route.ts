#!/usr/bin/env bun
/**
 * Routes one spoken instruction to one crew session.
 *
 *   bun voice/route.ts --project <dir> "<transcript>"
 *   bun voice/route.ts --project <dir> --to <name> "<instruction>"
 *
 * Prints one JSON line: { status, target, instruction, via, reason }.
 * status is "sent", "confirm" (nothing posted; ask the user, then call again
 * with --to) or "none". The message is posted as a note from the user.
 */

import { displayName, withStore, type Session } from "../core/store.ts";
import { resolveProject } from "../core/repo.ts";

export const BROADCAST = "everyone";
const SURE = 0.8;
const FILLER = new Set(["hey", "ok", "okay", "so", "um", "uh", "please"]);

export interface Route {
  readonly status: "sent" | "confirm" | "none";
  readonly target: string;
  readonly instruction: string;
  readonly via: "name" | "haiku" | "forced" | "";
  readonly reason: string;
}

function words(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

function bare(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, "");
}

function namesOf(s: Session): string[] {
  return [s.alias, s.name, s.handle, displayName(s)].filter((n) => n !== "").map((n) => n.toLowerCase());
}

/** Exact name in the first word, after filler. Never a prefix: "run" is not "runner". */
export function byName(live: readonly Session[], transcript: string): { target: string; instruction: string } | null {
  const all = words(transcript);
  let i = 0;
  while (i < all.length - 1 && FILLER.has(bare(all[i]!))) i++;
  const first = bare(all[i] ?? "");
  if (first === "") return null;
  const instruction = all.slice(i + 1).join(" ").replace(/^[,.:;!\s]+/, "");
  if (first === BROADCAST || first === "all") return { target: BROADCAST, instruction };
  const hits = live.filter((s) => namesOf(s).includes(first));
  return hits.length === 1 ? { target: displayName(hits[0]!), instruction } : null;
}

export function rosterText(live: readonly Session[]): string {
  return live.map((s) => {
    const about = [s.title, s.intent, s.summary].filter((t) => t !== "").join(" | ");
    return `- ${displayName(s)} (branch ${s.branch || "?"}, ${s.worktree}): ${about || "no description"}`;
  }).join("\n");
}

export function haikuPrompt(live: readonly Session[], transcript: string): string {
  return [
    "You route a spoken instruction to one of several coding agents.",
    "The text comes from speech recognition, so names can be misheard.",
    `Agents:\n${rosterText(live)}`,
    `Transcript: ${JSON.stringify(transcript)}`,
    `Answer with JSON only: {"target": "<agent name, \\"${BROADCAST}\\", or null>",` +
      ` "confidence": <0 to 1>, "instruction": "<the instruction without the name or filler words>"}.`,
    "Use low confidence when two agents fit or the transcript does not say who it is for.",
  ].join("\n\n");
}

export interface HaikuAnswer {
  readonly target: string | null;
  readonly confidence: number;
  readonly instruction: string;
}

export function parseHaiku(out: string): HaikuAnswer | null {
  const json = /\{[\s\S]*\}/.exec(out)?.[0];
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    return {
      target: typeof raw["target"] === "string" && raw["target"] !== "" ? raw["target"] : null,
      confidence: typeof raw["confidence"] === "number" ? raw["confidence"] : 0,
      instruction: typeof raw["instruction"] === "string" ? raw["instruction"] : "",
    };
  } catch {
    return null;
  }
}

async function askHaiku(prompt: string, timeoutMs = 30_000): Promise<string> {
  const proc = Bun.spawn(["claude", "-p", "--model", "haiku"], {
    stdin: new TextEncoder().encode(prompt),
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, PRESENCE_INTERNAL: "1" },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? out : "";
  } finally {
    clearTimeout(timer);
  }
}

/** Haiku may only pick a name that is on the roster. */
export function decide(live: readonly Session[], transcript: string, answer: HaikuAnswer | null): Route {
  if (!answer || answer.target === null) {
    return { status: "none", target: "", instruction: transcript, via: "haiku", reason: "no agent fits" };
  }
  const wanted = answer.target.toLowerCase();
  const session = live.find((s) => namesOf(s).includes(wanted));
  const target = wanted === BROADCAST ? BROADCAST : session ? displayName(session) : "";
  if (target === "") {
    return { status: "none", target: "", instruction: transcript, via: "haiku", reason: `unknown agent ${answer.target}` };
  }
  const instruction = answer.instruction || transcript;
  const status = answer.confidence >= SURE ? "sent" : "confirm";
  return { status, target, instruction, via: "haiku", reason: `confidence ${answer.confidence}` };
}

function post(dbPath: string, live: readonly Session[], target: string, instruction: string, nowMs: number): void {
  const to = target === BROADCAST ? undefined : live.find((s) => displayName(s) === target);
  withStore(dbPath, (store) =>
    store.postFromCaller({
      sessionId: "",
      projectRoot: "",
      kind: "note",
      body: instruction,
      nowMs,
      to: to ? { sessionId: to.sessionId, name: displayName(to) } : undefined,
    }),
  );
}

async function main(argv: string[]): Promise<Route> {
  let project = process.cwd();
  let forced = "";
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--project") project = argv[++i] ?? project;
    else if (argv[i] === "--to") forced = argv[++i] ?? "";
    else rest.push(argv[i]!);
  }
  const transcript = rest.join(" ").trim();
  const none = (reason: string): Route => ({ status: "none", target: "", instruction: transcript, via: "", reason });
  if (transcript === "") return none("empty transcript");

  const now = Date.now();
  const { dbPath } = resolveProject(project);
  const live = withStore(dbPath, (store) => store.liveSessions(now));

  let route: Route;
  if (forced !== "") {
    const known = forced === BROADCAST || live.some((s) => displayName(s) === forced);
    route = known
      ? { status: "sent", target: forced, instruction: transcript, via: "forced", reason: "" }
      : none(`no live agent ${forced}`);
  } else {
    const named = byName(live, transcript);
    route = named && named.instruction !== ""
      ? { status: "sent", ...named, via: "name", reason: "" }
      : live.length === 0
        ? none("no live agents")
        : decide(live, transcript, parseHaiku(await askHaiku(haikuPrompt(live, transcript))));
  }
  if (route.status === "sent") post(dbPath, live, route.target, route.instruction, now);
  return route;
}

if (import.meta.main) {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
}
