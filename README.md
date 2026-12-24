# T-Minus Client

Node.js client SDK and CLI for the **t-minus cue dispatcher** — a multi-agent orchestration protocol for coordinating synchronized actions across distributed AI agent fleets. Provides WebSocket connectivity with auto-reconnect, a full agent lifecycle state machine, phase-group management, and a promisified API.

**What runs:** the library (`src/client.js`), the `tminus-cli` command and the tests. It talks to [tminus-dispatcher](https://github.com/SuperInstance/tminus-dispatcher), which has to be running: clone it, `npm install`, `npm start`.
**What is a sketch:** `examples/react-demo` builds, but the client is written for Node (`events`, `ws`) and does not connect from a browser yet.
**What is an essay:** the γ + η = C notes near the end.

```bash
npm install -g @superinstance/tminus-client
tminus-cli --port 8765 --name agent-alpha
```

This page describes 1.1.0. Version 1.0.2 on npm is older: it has no `ping()`, a request the dispatcher refuses never settles, and two requests in flight at once can receive each other's replies. To use the code described here, clone this repository, `npm install`, then `npm install -g .`.

## Why It Matters

Orchestrating a fleet of AI agents — each running on different hardware, with different latencies and capabilities — requires precise timing coordination. You can't just send a "go" message and hope they all start simultaneously. Network jitter alone moves them apart.

**T-Minus** solves this with a **cue-primed-fire** protocol:

1. **Cue**: an agent asks the dispatcher to cue another "t-minus N beats"; the target is told `CUED`
2. **Prime**: when the countdown ends, the dispatcher tells the target `PRIMED`
3. **Fire**: the target answers `FIRE`, does its work, and sends `REPORT`

The shape is borrowed from launch countdowns (hence "T-Minus") and has a cousin in two-phase commit. It is coordination by appointment, not a guarantee that agents execute at the same instant.

### Key Features

- **WebSocket transport** with exponential backoff reconnection (up to 3 attempts)
- **Full state machine**: `offline → registered → listening → cued → primed → firing → complete`
- **Phase groups**: agents can join/leave named groups for coordinated multi-phase operations
- **Heartbeat**: 10-second ping interval, so the dispatcher knows the agent is alive
- **Promisified API**: every request returns a Promise that resolves on the server's reply and rejects on its `ERROR`
- **EventEmitter**: emits state transitions, phase advances, and errors

## How It Works

### Agent Lifecycle State Machine

```
                    ┌──────────┐
                    │ OFFLINE  │
                    └────┬─────┘
                         │ register()
                         ▼
                    ┌──────────┐
                    │REGISTERED│
                    └────┬─────┘
                         │ subscribe()
                         ▼
              ┌──────────────────┐
         ┌───▶│    LISTENING     │◀───┐
         │    └────┬─────┬───────┘    │
         │         │     │            │
         │   cue() │     │ cue()      │
         │         ▼     ▼            │
         │    ┌──────┐ ┌──────┐      │
         │    │ CUED │ │PRIMED│      │
         │    └──┬───┘ └──┬───┘      │
         │       │        │           │
         │  fire()│   fire()│         │
         │       ▼        ▼           │
         │    ┌────────────────┐      │
         │    │    FIRING      │      │
         │    └───────┬────────┘      │
         │            │ complete()    │
         │            ▼               │
         │    ┌────────────────┐      │
         └────│   COMPLETE     │──────┘
              └────────────────┘
```

The client checks each transition against an allowed-transition table and logs a warning for one that is not in it. The dispatcher is the authority: it refuses a `FIRE` from any state but `PRIMED`. A cue with offset 0 or below goes straight to `PRIMED`, with no `CUED`.

### Message Protocol

Client → Server messages:

| Message | Payload | Purpose |
|---|---|---|
| `REGISTER` | `{name, timbre, frequency, latency_ms, context_depth}` | Announce this agent |
| `SUBSCRIBE` | `{phase_groups: [...]}` | Join phase groups |
| `UNSUBSCRIBE` | `{phase_groups: [...]}` | Leave phase groups |
| `CUE` | `{target_id, offset_beats, phase_group, payload}` | Schedule a timed action |
| `FIRE` | `{}` | Execute the cued action |
| `REPORT` | `{result, phase_group, duration_beats}` | Report completion status |
| `PING` | `{}` | Heartbeat |

Server → Client messages:

| Message | Purpose |
|---|---|
| `REGISTERED` | Reply to `REGISTER`, `SUBSCRIBE`, `UNSUBSCRIBE` and `CUE` |
| `CUED` | A cue has been scheduled for this agent |
| `PRIMED` | The countdown has ended: ready to fire |
| `FIRE_ACK` | Fire command acknowledged |
| `COMPLETE_ACK` | Completion acknowledged |
| `PHASE_ADVANCE` | Every member of a phase group has reported |
| `PONG` | Reply to `PING` |
| `ERROR` | Error notification |

### Reconnection with Exponential Backoff

```
attempt 1: wait 1000ms → connect
attempt 2: wait 2000ms → connect
attempt 3: wait 4000ms → connect
(if all fail, emit 'reconnect_failed')
```

Backoff formula: $\text{delay}_k = \text{delay}_0 \times 2^{k-1}$, capped at 3 attempts. A reconnected client is a new connection: call `register` and `subscribe` again.

### Heartbeat Protocol

Every `pingInterval` ms (default 10s), the client sends a `PING`. The dispatcher marks an agent offline after 30 seconds without one. The client does not yet watch for missing `PONG`s; noticing a stale connection that way is a goal.

### Message Correlation

Each request includes a sequence number `seq`, and the dispatcher's reply carries `seq + 1`. The pending-promises map tracks `{seq → {resolve, reject}}`:

$$\text{pending}[\text{reply.seq} - 1].\text{resolve}(\text{ack\_payload})$$

An `ERROR` reply rejects the same promise. There is no request timeout: a request is otherwise settled when the reply arrives or the connection closes.

## Quick Start

### As a Library

```bash
npm install @superinstance/tminus-client
```

With a dispatcher running on this machine, save as `demo.js` and `node demo.js`:

```javascript
const { TminusClient } = require('@superinstance/tminus-client');

async function main() {
  const client = new TminusClient('ws://localhost:8765');

  client.on('state_change', ({ from, to }) => console.log(`State: ${from} → ${to}`));

  // Fire and report when the countdown ends
  client.once('primed', async () => {
    await client.fire();
    await client.report('success', 'render-phase');
    client.disconnect();
  });

  await client.connect();
  await client.register('agent-alpha');
  await client.subscribe(['render-phase', 'inference-phase']);

  // Cue yourself, three beats out. To cue another agent, use its agent_id.
  await client.cue(client.agentId, 3, 'render-phase', { frameId: 42 });
}

main();
```

The client also prints its own `[TminusClient]` trace lines.

### As a CLI

```bash
# Install globally
npm install -g @superinstance/tminus-client

# Connect and register
tminus-cli --port 8765 --name agent-alpha
```

Then, at the `tminus>` prompt (`<id>` is the agent id printed on registration):

```
/subscribe render-phase inference-phase
/cue <id> 3 render-phase
/fire
/report success render-phase
/status
/quit
```

Wait for `PRIMED` before `/fire`. Use `/register <name>` if you started without `--name`. `--url` takes `ws://host:port` or `host:port`.

### Tests

```bash
git clone https://github.com/SuperInstance/tminus-client
cd tminus-client
npm install
npm test
```

`npm test` runs the client tests, then an end-to-end run against the published dispatcher on port 9876. Set `TMINUS_DISPATCHER_DIR` to test against your own checkout.

## API

### `TminusClient extends EventEmitter`

| Method | Returns | Description |
|---|---|---|
| `constructor(url, opts)` | — | Create client (opts: `reconnectAttempts`, `reconnectDelay`, `pingInterval`) |
| `connect()` | `Promise<void>` | Establish WebSocket connection |
| `disconnect()` | `void` | Cleanly close connection |
| `register(name, opts?)` | `Promise` | Register agent identity (opts: `timbre`, `frequency`, `latency_ms`, `context_depth`) |
| `subscribe(groups)` | `Promise` | Join a phase group, or an array of them |
| `unsubscribe(groups)` | `Promise` | Leave a phase group, or an array of them |
| `cue(targetId, offsetBeats, group, payload?)` | `Promise` | Schedule a timed action |
| `fire()` | `Promise` | Execute current cue |
| `report(result, group, durationBeats?)` | `Promise` | Report completion |
| `fireAndReport(result, group, durationBeats?)` | `Promise` | `fire()` then `report()` |
| `awaitCue(timeoutMs?)` | `Promise` | Resolves on the next `CUED` sent to this agent |
| `ping()` | `Promise` | Manual heartbeat |

### Properties
- `agentId: string | null` — current agent identity
- `state: string` — lifecycle state
- `phaseGroups: string[]` — subscribed groups
- `connected: boolean` — whether the socket is open

### Events
- `state_change({from, to})` — lifecycle transition
- `connected`, `disconnected`, `reconnect_failed`
- `registered`, `subscribed`, `unsubscribed`, `cue_sent` — replies to your requests
- `cued(cueData)` — received a cue
- `primed(cueData)` — the countdown ended
- `fire_ack`, `complete`, `pong`
- `phase_advance({group, point})` — every member of a group has reported
- `server_error({code, message})` — the dispatcher answered `ERROR`
- `error(err)` — socket error

## Architecture Notes

Within the **γ + η = C** framework:

- **γ (gamma)** — the agent's intentions: REGISTER, CUE, FIRE — the *signal* expressing what this agent wants to do
- **η (eta)** — the dispatcher's responses: REGISTERED, CUED, FIRE_ACK — the *environment response* coordinating multiple agents
- **C** — **coordinated execution**: when γ and η are synchronized across all agents, the fleet fires in unison — the distributed systems ideal

The client depends only on `ws` (WebSocket) — no other runtime dependencies. CI runs it on Node.js 18, 20 and 22.

## References

1. Gray, J. (1978). "Notes on Data Base Operating Systems." *Operating Systems: An Advanced Course*, Springer. — Two-phase commit protocol.
2. Lamport, L. (1978). "Time, Clocks, and the Ordering of Events in a Distributed System." *CACM*, 21(7), 558-565. — Distributed timing fundamentals.
3. RFC 6455. (2011). *The WebSocket Protocol*. Fette & Melnikov. — WebSocket transport specification.
4. Marz, N., & Warren, J. (2015). *Big Data*. Manning. — Lambda architecture and coordinated batch/speed layers.

## License

MIT
