# Circuit breaker replay with PingRoom

Replay a request trace under a documented circuit breaker profile. A named service owner selects the failure threshold, cooldown and recovery-probe profile in PingRoom. The replay shows which requests would pass or be blocked, with every state transition and counter change.

Use it to inspect a proposed configuration before adapting it to a service. This starter writes local JSON. It does not call the downstream service, enforce a breaker, retry requests or deploy configuration.

## Try it offline

Choose **Use this template**, clone your copy and use Node.js 22 or newer:

```sh
npm ci
npm test
npm run demo
```

The demo compares Standard, Cautious and Unknown for a fictional trace. Tests and demos use published `@pingroom/sdk` **0.9.0** with local mock transports. After installation they need no credentials or network and send no live pings. Dependencies are pinned in the lockfile; `.npmrc` requests a 14-day release age where supported by npm.

## Prepare the trace

```sh
cp examples/trace.json trace.json
cp config.example.json config.json
npm run preview
```

| Field | Contract |
| --- | --- |
| `traceId` | 1–40 characters: lowercase letter first, then lowercase letters, digits, `_` or `-`. |
| `title`, `context` | Nonempty trimmed single lines, at most 40 and 80 UTF-16 units. Identify the trace and its source. |
| `attempts` | 1–256 objects with exactly `id`, `atMs` and `outcome`. |
| `profiles` | 1–3 distinct documented profiles, described below. |

Attempt IDs use the `traceId` format, at most 24 characters, and must be unique. `atMs` is a relative integer millisecond value from 0 through 1,000,000,000. Times must be nondecreasing; ties retain input order. `outcome` is exactly `success` or `failure`. Negative zero, fractional times and nonfinite numbers are rejected.

Each profile has exactly:

| Field | Contract |
| --- | --- |
| `id` | Same lowercase format, at most 12 characters. `unknown`, `constructor`, `prototype` and `__proto__` are reserved. |
| `label`, `reference` | Nonempty trimmed single lines, at most 24 and 40 UTF-16 units. Reference the document defining the profile. Labels cannot be Unknown. |
| `failureThreshold` | Integer 1–10 consecutive failures required to open. |
| `cooldownMs` | Integer 1–1,000,000 milliseconds to block after opening. |
| `probeSuccesses` | Integer 1–10 successful half-open probes required to close. |

Profile IDs, labels and parameter triples must be distinct. Preview rejects extra fields, sparse arrays, malformed Unicode and control/format characters. The input file is limited to 64 KiB and the Question to 500 UTF-16 units; shorten metadata or references if needed.

## Replay semantics

Every replay starts **closed**, with zero failure and probe streaks. Attempts are **serialized and instantaneous**: an admitted attempt finishes before the next attempt, including when timestamps tie. The replay does not model concurrent requests.

| State | Behavior |
| --- | --- |
| Closed | Admit normally. Success clears the consecutive failure streak; failure increments it. Reaching `failureThreshold` opens the breaker. |
| Open | Block while `atMs < openUntilMs`. Ignore the supplied outcome entirely. At the first request with `atMs >= openUntilMs`, enter half-open and admit a probe. |
| Half-open | Each request is a probe. Any failure immediately reopens. Reaching `probeSuccesses` successful probes closes. |

Opening sets `openUntilMs = atMs + cooldownMs` and clears both streaks. Closing clears both streaks and the deadline. Entering half-open clears the deadline and starts probes at zero. A request may produce two transitions: open → half-open → open after a failed probe, or open → half-open → closed when one successful probe suffices.

There is **no autonomous timer**. A cooldown can elapse without a state transition until the next request arrives. `finalState` is the state after the last supplied attempt, as of `asOfMs`; it never advances with the wall clock. The deadline may extend beyond the last attempt or beyond the input timestamp limit.

The [Microsoft Circuit Breaker pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/circuit-breaker) explains closed/open/half-open states and recovery probes. This starter's consecutive-failure, request-driven policy differs from that article's illustrative time-window failure counter and timer transitions. It does not claim compatibility with a particular breaker library.

Supplied outcomes are **counterfactual inputs**: the replay assumes an admitted request would have that outcome and that blocking earlier requests would not change later outcomes. Rows preserve the supplied outcome for inspection but apply it only when admitted. Use a reference trace or synthetic fixture with these assumptions understood. Outcomes missing because a real breaker blocked a request cannot be recovered by this tool. Counts do not predict production recovery, avoided load or reliability.

## Connect and select a profile

Install [PingRoom](https://pingroom.io/i), then:

```sh
npm run connect
npm run inspect
```

Approve pairing and grant a standard private room containing the service owner, with room-list and Question create/read permissions. Verify the person in the app and enter their exact member UUID and a descriptive label in `config.json`. Names alone do not establish identity.

For an existing granted connection, copy `.env.example` to `.env` and set **both** `PINGROOM_TOKEN` and `PINGROOM_ROOM`. Blank or partial pairs are rejected; credential sources cannot be mixed.

```sh
npm run preview
npm start
# After the owner answers:
npm start
npm run export
```

Each run creates at most one direct, 15-minute Question or reads the original Question once. Choices are the configured profiles plus **Unknown**. The owner should review the local preview and profile documentation first; a short snapshot hash in the Question identifies the preview.

PingRoom receives the trace ID, title/context, attempt count, profile labels/references/parameters, snapshot reference, owner UUID, attempt identifier and input/attempts/profiles/policy hashes. Individual request IDs, times and outcomes stay local. Keep sensitive data out of metadata and references.

Missing, Unknown, expired, cancelled, invalid or misattributed answers withhold replay and export. There is no background polling or replacement Question.

## Read the result

```sh
npm run status
npm run report
npm run export
```

These commands are local and need no credentials. `report` writes `.breaker/report.json`, including incomplete answer evidence. A verified profile allows `export` to write private `.breaker/replay.json`, containing the original input, attributed answer, hashes and analysis.

Each analysis row contains `id`, `atMs`, `suppliedOutcome`, `appliedOutcome`, `admission`, `before`, `after` and ordered `transitions`. Admission is `normal`, `probe` or `blocked`; blocked rows have `appliedOutcome: null`, unchanged state and no transitions. States contain `mode` (`closed`, `open`, `half_open`), `failureStreak`, `probeStreak` and nullable `openUntilMs`.

`counts` separates normal admissions, probes and blocked attempts. Its success/failure counts include only applied outcomes. `openings` and `closings` count transitions; a completed replay can finish open or half-open. Top-level `status: "complete"` means the owner selected a verified profile, not that the simulated service recovered. All input attempts receive a row; output is not truncated.

## Adapt and resume

Write an adapter from your tracing or test tool into `trace.json`. Classify success/failure using a documented rule outside this starter. Reject or explicitly model overlapping calls, request durations and missing outcomes; sorting a concurrent production trace does not make it serialized.

The pure API is independent of PingRoom:

```js
import { replayTrace } from './src/model.js';

const result = replayTrace(input, 'standard');
// Inspect result.rows, counts and finalState under the selected assumptions.
```

`breakerPlan(input, choice)` withholds analysis for null or `unknown`. The CLI records the owner's verified answer. The starter includes no live middleware, distributed coordination, rolling failure-rate policies or deployment adapters. Change bounds or semantics only with corresponding tests and a new policy definition.

Real inputs, configuration, credentials, state and outputs are ignored by Git. Keep `.breaker/` and `.pingroom/` private on persistent storage. Writes are atomic under a local lock. Sessions bind all input, owner, room and credentials; changed attempts, metadata or profiles cannot reuse an answer. A refused export preserves older output. Consume it only after a successful export with the expected source and policy hashes.

A lost creation response leaves `create_unknown` and never triggers an automatic resend:

```sh
npm run status
npm run find-id
npm run recover -- EXACT-QUESTION-UUID
```

Recover only the original Question. An empty bounded search does not prove creation failed. Resolve or revoke uncertain/expired pairing in Connected Agents before archiving its pending record. Remove a stale `.lock` only after confirming its process stopped. Keep the original input and session while resolving uncertainty.

Run commands serially. Exit codes: `0` complete selection/local result; `1` invalid setup/evidence or refused export; `2` incomplete/Unknown/failed answer; `3` ready/pending/interrupted; `4` uncertain creation. Local status/report return 0 even for incomplete states; inspect their JSON. A completed replay with blocked requests or an open final state also returns 0.

Tests cover threshold and cooldown boundaries, ignored blocked outcomes, probe failure/recovery, tied timestamps, maximum exports, strict inputs, provenance, recovery, pairing and real CLI subprocesses. GitHub Actions checks Node.js 22 and 24. Live phone delivery is not tested. MIT licensed.
