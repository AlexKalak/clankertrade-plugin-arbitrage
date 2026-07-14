# Working with Claude Code on the arbitrage-plugin

Practical guidance for driving Claude Code effectively while building this plugin.

## 1. Specs are the shared source of truth

These `specs/` files are the contract between you and Claude. Claude Code loads
`CLAUDE.md` and the specs into context, so keeping them accurate is the highest-
leverage thing you can do.

- When a design decision changes, **update the spec first**, then ask Claude to
  implement against it. Don't let code and spec drift.
- Point Claude at the exact file/section: *"Implement M4 from `ROADMAP.md`
  following `ARCHITECTURE.md` §Detector."* Precise references beat vague asks.
- Add a plugin-local `arbitrage-plugin/CLAUDE.md` once code exists, documenting the
  real commands (`npm run dev`, `npm test`, client generation). Claude reads the
  nearest `CLAUDE.md` automatically.

## 2. Hold the core mental model in every prompt

The one idea everything hangs on: **the strategy is the unit.** A per-pair
strategy composes a **pure detector** and a **stateful executor**. When you ask
for work, name which part you mean — "the detector," "the executor," "the runtime
manager" — so Claude edits the right seam and doesn't blur decision logic into
order mechanics.

## 3. Work milestone by milestone

`ROADMAP.md` is sequenced so each milestone reviews in one sitting. Ask for **one
at a time**, review, then continue. A "build the whole plugin" prompt produces
code you can't audit and Claude can't keep coherent.

## 4. Use plan mode for anything non-trivial

Before a big change, have Claude produce a plan and approve it before it writes
code — this catches architectural misunderstandings before they become diffs. For
M4 (detector), M5 (runtime), and M6 (venue + executor), always plan first.

## 5. Lead with the correctness-critical parts and test them hard

Two areas cost real money if wrong:

- **Detector (M4)** — orientation, price-scale normalization, depth-based sizing,
  fees. Ask Claude to write the **tests with fixed both-leg fixtures first**, then
  the implementation. Review the fixtures yourself — they encode your understanding
  of the arbitrage. The detector is pure, so it's fully testable with no I/O.
- **Executor + venues (M6)** — ask Claude to keep it dry-run by default, honor the
  kill switch and per-strategy caps, use client-order-ids, and never leave a naked
  leg. Drive it in tests with synthetic detections and fills.

Run `/code-review` after M4 and M6; run `/security-review` on M6's credential and
order-placement paths.

## 6. Give Claude the real contracts, not descriptions

The upstream gRPC `.proto` files are copied into `proto/`; point Claude at them
when building the ingestion clients so it generates matching types. For execution,
have Claude read the installed `@polymarket/clob-client` types and the Kalshi API
docs before writing the venue services — user-fill payload shapes especially.

## 7. Guard the two invariants — restate them when relevant

- **Plugin boundary:** order-book data only through the data plugins' gRPC; user
  fills only through the venue APIs. If Claude reaches into another plugin's DB or
  Go source, stop it and point at `AGENTS.md`.
- **Detector is pure; only the executor places orders; HTTP never does.** Easy to
  violate accidentally — restate it in prompts touching detection or execution.

## 8. Let Claude verify its own work

After a change with runtime surface, ask Claude to actually run it — boot the
service, hit an endpoint, run the tests — not just typecheck. Use `/verify` and
`/run`. "Prove M5 emits detections from live streams with nothing placed" beats
"implement M5."

## 9. Useful prompt patterns for this repo

- *"Following `ROADMAP.md` M4 and `ARCHITECTURE.md` §Detector, write the detector
  as a pure component. Start with unit tests using these both-leg fixtures: …
  Then implement until they pass. No I/O, no order placement."*
- *"Read `proto/kalshi_data.proto` and `proto/polymarket_data.proto`, then build
  the two ingestion clients per `ARCHITECTURE.md` §Ingestion, with reconnect,
  resubscribe, and normalization into `NormalizedBook`."*
- *"Build the `ArbitrageStrategy` per M5: subscribe both legs from the state store,
  feed the detector, emit `DetectionResult`, persist debounced. Executor stays
  dry-run — record intended orders, place nothing."*
- *"Review the executor against `AGENTS.md` safety rules: kill switch, dry-run
  default, per-strategy caps, no naked legs. Flag any path that could place a live
  order when it shouldn't."*

## 10. When to ask vs. when to decide

For reversible implementation details (a library within the stack, file layout),
let Claude pick and move on. For anything touching money, the plugin boundary, the
detector/executor split, or the safety fences, make the call yourself and state it
— those are the decisions worth your attention.
