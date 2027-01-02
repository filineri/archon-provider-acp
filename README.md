# archon-provider-acp

An [Archon](https://archon.diy) provider plugin (descriptor id `acp`) that runs one external
[Agent Client Protocol](https://agentclientprotocol.com) coding agent per turn and maps its
ACP v1 events onto Archon `ProviderChunk`s.

It ships as a process plugin with the executable `archon-provider-acp`, built for Bun.

## Agents

The run config `model` field is either `<agent>` or `<agent>/<model-id>`:

| Agent  | Spawn command        | Native CLI                     | Model id        |
| ------ | -------------------- | ------------------------------ | --------------- |
| `agy`  | `agy acp`            | Antigravity CLI (Gemini)       | passed as `--model <id>` only when `agy acp --help` advertises that flag |
| `goat` | `command-code acp`   | Command Code                   | accepted, no CLI flag forwarded |
| `vibe` | `vibe-acp`           | Mistral Vibe                   | accepted, no CLI flag forwarded |

Executables are resolved through the inherited `PATH`. When a command is not on `PATH`,
the plugin falls back to `/home/ta-pilot/.local/bin/agy`,
`/home/ta-pilot/ta-factory-tools-20261203/bin/command-code`, and
`/home/ta-pilot/.local/bin/vibe-acp` respectively.

Each agent keeps its own native authentication. The plugin declares no vendor API-key
credentials (`{ kind: 'static', specs: [] }`), and `checkCredential` starts the agent just
far enough to answer ACP `initialize` — it never starts a session, so a credential check
never spends on a model turn. `not_checked` is returned when the agent cannot be checked.

## Using it from Archon

Install the plugin, then name `acp` as a provider in a workflow node or an alias:

```yaml
aliases:
  '@planner': { provider: acp, model: agy }
  '@builder': { provider: acp, model: goat }
  '@reviewer': { provider: acp, model: vibe }
```

A node can also select a specific upstream model:

```yaml
model: agy/gemini-2.5-pro
```

The model id is only forwarded when the agent's ACP subcommand advertises a matching flag.

## Build

```sh
bun install
bun run build
```

`bun run build` compiles `src/index.ts` into `dist/archon-provider-acp-linux-x64` and writes
`dist/checksums.txt` in `sha256sum` format.

The release asset names follow the Archon plugin rules:

- `archon-provider-acp-linux-x64`
- `checksums.txt` covering the asset

## Test

```sh
bun test
```

The suite drives a fake ACP agent through text, tool-call, permission, structured-output,
rate-limit, auth and cancellation paths, then runs `runProviderConformance` both in process
and against the compiled executable over child stdio.

## ACP client behaviour

The plugin uses `@agentclientprotocol/sdk` (`ClientSideConnection` + `ndJsonStream`) for the
ACP v1 JSON-RPC transport over the agent's stdio, and keeps process supervision, the idle
watchdog and cancellation policy around it. Per turn it:

1. spawns the agent in the request `cwd`, inheriting the host environment and `PATH`;
2. sends ACP `initialize` with protocol version 1 and
   `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }`,
   so the agent uses its own tools;
3. creates a session with `session/new { cwd, mcpServers: [] }`;
4. sends `session/prompt` with the composed prompt and streams `session/update` events;
5. auto-answers `session/request_permission` with the first `allow_always` option, else the
   first `allow_once` option;
6. emits one `result`, shuts the agent down, and only then emits `settled`.

Mapping:

- `agent_message_chunk` → `agent_message_chunk` (deltas coalesced into blocks at tool and
  turn boundaries)
- `agent_thought_chunk` → `agent_thought_chunk`
- `tool_call` / terminal `tool_call_update` → `tool_call` / `tool_call_update`; calls still
  open when the turn ends are closed as `cancelled`
- `plan`, usage, mode and other housekeeping updates → `heartbeat`
- `session/prompt` `stopReason` → the contract stop reason; `usage` → `tokens`

Prompt composition: `systemPrompt` (or `appendSystemPrompt` when no system prompt is given)
becomes a leading `## Instructions` block before the user message.

Structured output is best-effort. When the request carries an output JSON schema, the plugin
appends an instruction to end the answer with one JSON object in a ```json fenced block,
extracts the last JSON value, validates it with `ajv`, and sets `structuredOutput` only on
success. A miss leaves the field out for Archon to handle.

Failures use the contract's typed classes from structured signals (JSON-RPC error codes,
HTTP/gRPC status fields, exit codes): `auth`, `rate_limited`, `quota_exhausted`,
`overloaded`, `transient`, `misconfigured`, `unknown`. Free prose is not matched except for
the explicit vendor codes `RESOURCE_EXHAUSTED`, `usage limit`, and `HTTP 401`/`403`, and for
agy's own quota notice when it is the whole last message of a turn: that becomes
`quota_exhausted` with `resetAt`, so Archon pauses the run until the window reopens.

Cancellation sends `session/cancel`, waits up to five seconds, then kills the agent's
process group; a cancelled turn never emits `settled`. An idle watchdog fails a turn when
the agent emits nothing for fifteen minutes (override with `ACP_IDLE_TIMEOUT_MS`).

## Capabilities

Declared, and only what is enforced:

- `backgroundWork: 'unobserved'` — one agent process per turn; delegated work it starts is
  not given a lifecycle
- `sessionResume: true` — through ACP `session/resume`, or `session/load` when that is all the agent
  offers. An agent that offers neither, or no longer has the session, answers `sessionNotFound`
  before any model work and the engine starts a fresh session. `sessionFork: false`
- `mcp`, `hooks`, `skills`, `plugins`, `agents`, `toolRestrictions`, `envInjection`,
  `costControl`, `costReporting`, `settingSources`, `nativeTools`, `containerExec`: `false`
- `structuredOutput: 'best-effort'`, `requiresAllPropertiesRequired: false`
- `tokenReporting: true`, `stopReasonReporting: true`

Optional hooks: `listModels` lists `agy`, `goat`, and `vibe`; `diagnose` reports one check
per agent (executable found and ACP `initialize` answered), without secrets.

## Layout

- `src/index.ts` — plugin entrypoint (`serveProvider`)
- `src/provider.ts` — `IAgentProvider`, turn orchestration, event mapping
- `src/acp/client.ts` — SDK transport wrapper, idle watchdog and process-group cancellation
- `src/agents.ts` — agent table, `PATH` resolution, model parsing
- `src/failure.ts` — typed failure classification
- `src/structured.ts` — schema instruction and JSON extraction/validation
- `vendor/provider-contract` — vendored `@archon/provider-contract` (copied, not linked)
- `tests/` — fake ACP agent, unit tests, compiled-binary conformance
