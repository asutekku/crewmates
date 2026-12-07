#!/usr/bin/env bun
/**
 * The crew channel: an MCP stdio server that wakes an idle session when a
 * message is addressed to it. Start Claude Code with
 *   claude --dangerously-load-development-channels server:crew
 * Without that flag Claude Code drops channel events, so this server then
 * delivers nothing and the hooks keep the messages.
 *
 * Plain JSON-RPC over stdio, so the installed copy needs no node_modules.
 * Stdout is the protocol. Log only to stderr.
 */

import { listAgents } from "../core/agents.ts";
import { isInternalSession } from "../core/shared.ts";
import { bind, CHANNEL_NAME, drain, probe, type Binding } from "./delivery.ts";

const POLL_MS = 1000;
const BIND_RETRY_MS = 3000;
const BIND_TRIES = 20;
/** How often to ask `claude agents` (~1 s per call) when the store cannot tell. */
const GROUND_TRUTH_MS = 10_000;

const INSTRUCTIONS =
  `Events from <channel source="${CHANNEL_NAME}"> are crew messages: lines that ` +
  "other Claude Code sessions in this project, or the user, addressed to this " +
  "session. They arrive here only while this session is idle. Read them like the " +
  "messages crew hooks deliver. To answer a peer, run `crew msg <name> \"<text>\"`.";

type Json = Record<string, unknown>;

function send(message: Json): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function log(text: string): void {
  console.error(`[crew-channel] ${text}`);
}

function answer(request: Json): void {
  const id = request["id"];
  if (id === undefined) return;
  const params = (request["params"] ?? {}) as Json;
  switch (request["method"]) {
    case "initialize":
      return send({
        id,
        result: {
          protocolVersion: params["protocolVersion"] ?? "2025-06-18",
          capabilities: { experimental: { "claude/channel": {} } },
          serverInfo: { name: CHANNEL_NAME, version: "0.1.0" },
          instructions: INSTRUCTIONS,
        },
      });
    case "ping":
      return send({ id, result: {} });
    case "tools/list":
      return send({ id, result: { tools: [] } });
    default:
      return send({ id, error: { code: -32601, message: `unsupported: ${String(request["method"])}` } });
  }
}

async function readStdin(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line !== "") {
        try {
          answer(JSON.parse(line) as Json);
        } catch (err) {
          log(`bad message: ${String(err)}`);
        }
      }
      newline = buffer.indexOf("\n");
    }
  }
}

async function bindWithRetry(): Promise<Binding | null> {
  for (let attempt = 0; attempt < BIND_TRIES; attempt++) {
    const binding = bind();
    if (binding) return binding;
    await Bun.sleep(BIND_RETRY_MS);
  }
  return null;
}

function idleByClaude(sessionId: string): boolean {
  return listAgents().find((a) => a.sessionId === sessionId)?.status === "idle";
}

async function deliverLoop(binding: Binding): Promise<void> {
  let askedMs = 0;
  for (;;) {
    await Bun.sleep(POLL_MS);
    try {
      const state = probe(binding.dbPath, binding.sessionId);
      if (!state?.pending) continue;
      let idle = state.turnOver;
      // An interrupted turn writes no `last_turn_ms`, and neither does a
      // session that never had a turn. Ask Claude Code, at a slow rate.
      if (!idle && Date.now() - askedMs >= GROUND_TRUTH_MS) {
        askedMs = Date.now();
        idle = idleByClaude(binding.sessionId);
      }
      if (!idle) continue;
      const delivery = drain(binding, Date.now());
      if (!delivery) continue;
      send({
        method: "notifications/claude/channel",
        params: { content: delivery.content, meta: delivery.meta },
      });
      askedMs = 0;
    } catch (err) {
      log(`delivery failed: ${String(err)}`);
    }
  }
}

async function main(): Promise<void> {
  // Claude Code closes stdin when the session ends. Stop binding or polling then.
  const reading = readStdin().then(() => process.exit(0));
  if (isInternalSession()) return reading;
  const binding = await bindWithRetry();
  if (!binding) {
    log("no Claude Code session found for this process; delivering nothing");
    return reading;
  }
  if (!binding.active) {
    log(`session ${binding.sessionId} was not started with the channel flag; hooks deliver instead`);
    return reading;
  }
  log(`bound to session ${binding.sessionId}`);
  await deliverLoop(binding);
}

await main();
