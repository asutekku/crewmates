# Channel delivery and voice

## The crew channel

Hooks deliver messages to a session that is working. A session that is idle
runs no hooks, so before this a message waited until the user typed something.

`channel/server.ts` is an MCP server that Claude Code runs as a
[channel](https://code.claude.com/docs/en/channels-reference). Every second it
checks the store. When a directed message or a user note is waiting and the
session is idle, it pushes all unread lines into the session, which starts a
new turn. While the session is busy, the hooks deliver, as before.

`install.ts` registers the server (`claude mcp add --scope user crew`) and adds a
`claude-crew` launcher. Channels are a research preview, so a custom channel
needs a flag, and Claude Code asks you to confirm it at every start:

    claude-crew            # = claude --dangerously-load-development-channels server:crew

A session started with plain `claude` still runs the server, but the server
sees that the flag is missing and delivers nothing. The hooks keep those
messages, so nothing is lost.

How the server finds its session: Claude Code starts it, so one of its first
three ancestor processes is the Claude process. `claude agents --json` maps
that pid to the session id.

## Voice

    pip install -r voice/requirements.txt
    python voice/listen.py --project C:/path/to/repo

1. The listener waits for the wake phrase (`--wake`, default "hey claude"). Whisper transcribes each utterance and checks it, loosely ("Hey Cloud" counts), so a command can follow in the same breath: "Hey Claude, Akari, run the tests". An openWakeWord name (`hey_jarvis`, `alexa`, `hey_mycroft`, `hey_rhasspy`) or an `.onnx` path uses openWakeWord instead.
2. Recording stops after 1.2 s of quiet (`--silence`).
3. faster-whisper transcribes (`--whisper`, default `large-v3-turbo`, on CUDA
   when it can).
4. `voice/route.ts` picks the agent:
   - First word is a live agent name ("Akari, run the tests"): sent at once.
   - "everyone, ...": sent to all agents.
   - Otherwise `claude -p --model haiku` gets the roster with what each agent
     is doing, and picks one. At confidence 0.8 or more it is sent. Below that
     the listener asks "For Hopper?" and sends only after a yes.
   - Haiku can only pick a name that is on the roster.
5. The message is posted as a note from the user to that agent, and the channel
   wakes the agent if it is idle.

To route a transcript by hand: `bun voice/route.ts --project . "akari, check CI"`.
