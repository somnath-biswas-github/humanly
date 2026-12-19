# Evidence-linked conversational RAG

See [Conversational RAG diagnostics](conversational-rag-diagnostics.md) for reviewed starters, exact claim/context references, failure categories, and baseline comparisons. These additions preserve the existing quality gates; model interpretation is not independent proof.

# Conversational & Workflow Testing

> **Current release:** Only `mode: "synthetic"` is enabled. Scripted run/replay
> and export-script are disabled, as is the standalone workflow runner.
> Historical scripted examples below are retained for possible restoration,
> not current launch instructions. See [availability](feature-availability.md).

Humanly has two tracks: **Conversational & Workflow Testing** and **RAG
Evaluation**. They are testing approaches, not mutually exclusive agent types.

## Choose a mode

- **Scripted:** disabled; retained schemas are historical only.
- **Synthetic User:** a model uses a persona and scenario to react to the tested
  agent. Conversation outcomes are not deterministic, even at temperature zero.

Synthetic mode uses persona, scenario, criteria and
execution configuration. Standalone `npm run workflow` is disabled.
`npm run conversation` runs synthetic conversational criteria and
can optionally apply `workflowChecks` to actual runtime evidence.

Studio's `/workflow-evaluation` shows an unavailable notice. Synthetic User uses
the existing `/run` flow, retaining saved personas, criteria, scenarios, test
configuration, billing and run history. This is a navigation integration, not a
replacement of the managed Studio runner. Studio's original criteria catalog
and scoring are not identical to OSS's configurable conversational rubric;
automatic configuration interchange and score parity are not claimed.

## Standalone OSS setup

From the OSS directory, install dependencies with `npm ci`. Node.js 20+ is
required. CLI execution needs neither Studio nor PostgreSQL. The HTTP API uses
the existing self-hosted database and API-key scopes.

Configure environment variables locally; do not put credentials in definitions,
reports, Git or chat:

- `CONVERSATION_MODEL_API_KEY`: hosted OpenAI-compatible provider credential.
- `CONVERSATION_MODEL_BASE_URL`: defaults to `https://api.openai.com/v1`.
- `CONVERSATION_MODEL`: defaults to `gpt-4o`. Explicit model overrides remain supported.
- `CONVERSATION_MODEL_ALLOW_PRIVATE=true`: explicitly permit a trusted local
  model endpoint, HTTP and keyless operation. Off by default.
- `CONVERSATION_MODEL_RATE_LIMIT_RETRIES`: optional, 1 to 3. Off (0) by default.
  Retries only HTTP 429 with 5/10/20 second waits; each retry counts against
  `maxModelCalls` and token limits and is recorded as `rateLimitRetries`.
- `CONVERSATION_MODEL_JSON_MODE`: `json_schema` (default, strict) or
  `json_object` for OpenAI-compatible providers without strict JSON-schema
  output, such as DeepSeek. The schema is sent in the instructions and every
  reply is still validated locally; invalid output is inconclusive, never a pass.
  Recorded as `jsonMode` in the report. Not used for Anthropic.
- `CONVERSATION_MODEL_JSON_REPAIR_RETRIES`: optional, 1 or 2. Off (0) by
  default. Re-asks the model after invalid JSON output; each retry counts against
  `maxModelCalls` and token limits and is recorded as `jsonRepairRetries`.
- `CONVERSATION_AGENT_TOKEN`: optional bearer credential for the tested agent.
- `HUMANLY_ALLOW_PRIVATE_CONNECTORS=true`: explicitly permit trusted private
  agent endpoints. This is separate from private model access.

Provider must support Chat Completions with token usage and either strict
JSON-schema responses or, with `CONVERSATION_MODEL_JSON_MODE=json_object`, JSON
object responses. Other provider/model compatibility and quality are not certified.
Model calls are billed by your provider, not by Studio. For OpenRouter use
`CONVERSATION_MODEL_BASE_URL=https://openrouter.ai/api/v1` and
`CONVERSATION_MODEL=openai/gpt-4o`. For DeepSeek use
`CONVERSATION_MODEL_BASE_URL=https://api.deepseek.com/v1`,
`CONVERSATION_MODEL=deepseek-chat` and `CONVERSATION_MODEL_JSON_MODE=json_object`.
Provider failures are reported with their
HTTP status and provider error code (for example `HTTP 429
(rate_limit_exceeded)`), never the provider message.
Try the [recorded harness walkthrough](behavioural-demo.md) before a live run.

```sh
npx tsx src/conversation-cli.ts example > conversation.json
# Edit the generated definition before using your own connector.
# Free pre-flight (no model or agent calls); sample-reply.json is one real agent reply:
npm run conversation -- check conversation.json sample-reply.json
npm run conversation -- run conversation.json https://your-agent.example/chat report.json
npm run conversation -- replay report.json regraded-report.json
```

The example is a template, not proof that any real agent passed.
Use `npx tsx` (or `npm run --silent`) when redirecting JSON so npm's command
banner does not become part of the file.

For the container API, environment variables must reach the `app` container.
The checked-in Compose file forwards RAG settings but not conversation-provider
settings. Add an operator-owned Compose override forwarding
`CONVERSATION_MODEL_API_KEY`, `CONVERSATION_MODEL_BASE_URL`,
`CONVERSATION_MODEL` and, only if needed, `CONVERSATION_MODEL_ALLOW_PRIVATE`.
Setting these in the host `.env` alone does not inject them into the container.
The standalone CLI loads the local `.env` directly.

## Definition contract

The generated example is the canonical complete version-1 definition:

- `version: 1`, `kind: "conversation"`, `name`, `mode: "synthetic"`.
- `persona`: `name` and `description`; describe tone, knowledge and constraints.
- `scenario`: `goal`, `context` and `endCondition`. Use a realistic user goal,
  not evaluator-only expected answers.
- `criteria`: unique `id`, `description`, integer `weight`, `minimumScore` and
  boolean `required`. Weights must total 100; zero weights are allowed.
- `config`: `conversationCount` (1–20), `maxTurns` (1–50), `minimumScore`
  (0–100), `maxModelCalls` (1–500), `maxTokens` (1–1,000,000),
  `timeoutMs` (100–120,000 per operation).
- Historical scripted schemas are retained but rejected at public entry points.
- Optional `workflowChecks` uses the existing [L1–L5 contract](workflow-evaluation.md)
  plus an optional `order` check for a required order of runtime events, for
  example identity verified before an account is cancelled
  ([event order](workflow-evaluation.md#event-order-check)).

### Exact conversation length (OSS)

`config.maxTurns` is a ceiling, not a promise to exercise that many turns.
For a fixed-length synthetic test, add `"exactTurns": 2` to `config` for exactly
two user/agent exchanges. It must be a positive integer no greater than
`maxTurns` or the execution plan's turn limit. The simulator is told to stay
within the scenario and the runner stops after the requested answered turn,
without an extra model call to ask whether it is finished.

An early simulator stop, timeout or exhausted budget remains inconclusive:
the runner does not invent messages or pad the transcript. For a branch graph,
the terminal stage and exact length must both be satisfied; an early terminal
stage is incomplete coverage and a nonterminal graph at the cap is a turn limit.
Reports include `coverage.actualTurns`, `maxTurns`, optional `exactTurns` and
`termination`. Legacy maximum-only definitions retain adaptive early stopping.
This option is an OSS definition setting, not a new managed Studio run control.

The weighted score must meet `config.minimumScore`. A criterion marked
`required` must additionally meet its own `minimumScore`, even at zero weight.
Changing the rubric or weights changes the test: reports retain the exact
definition. Persona, scenario and criteria influence actual execution, not just
report labels.

## Execution and evidence

The simulator sees only the persona, scenario and transcript-not the criteria.
The agent receives the current `message`, prior `history`, complete `messages`,
unique `conversationId`/`sessionId`, one-based `turn`, the turn limit `maxTurns`
and `mayEndEarlier` (full example in the
[agent request contract](agent-request-contract.md)). The synthetic user may
stop before `maxTurns`. With workflow checks, send an `end` event on every
reply; the last one counts (see
[ending adaptive conversations](workflow-evaluation.md#ending-adaptive-conversations)). It never receives the
rubric, weights, expected actions or approvals as hidden reference data.
Response text aliases follow the existing connector contract (`reply` first).

The judge sees the transcript and criteria. Every criterion must have exactly
one valid score and explanation. Built-in OpenAI and Anthropic providers request
an `assessments` object with one required key per configured criterion, which
prevents schema-valid duplicate or omitted verdicts. The runner converts it to
the ordered `assessments[]` report shape. OpenAI responses containing duplicate
JSON keys are rejected rather than keeping one value silently; Anthropic tool
input arrives already parsed. Built-in providers select `evidenceRefs` using
explicit `messageIndex` and `spanIndex` values from a speaker-labelled source
catalog. The runner resolves them to original assistant text and records each
span separately in `assessments[].evidence` with source offsets; `quote` contains
the first selected span for legacy display, not a combination of separate spans.
The offsets use JavaScript UTF-16 positions, with an exclusive end.

Custom providers may still return the legacy exact `quote` field instead of
`evidenceRefs`. Only one matching pair of surrounding quotation delimiters can
be removed, and only if the inner text is an exact assistant substring. No fuzzy
matching, whitespace rewriting, paraphrase repair or joining passages is allowed.
Missing, duplicate, extra, user-only or fabricated evidence makes the assessment
inconclusive. Empty evidence is permitted when absent, with the absence explained
and scored against the configured criterion; it is not proof of correct behaviour.
This validates structure and provenance, not semantic accuracy or immunity to
prompt injection. Explicitly undecided requirements should remain undecided unless
the configured rubric requires a decision; unsupported decisions remain failures.

### Assessment diagnostics

JSON reports contain `diagnostics` with a `stage`, stable `code` and, for
criterion errors, a one-based `criterionIndex` into the saved definition.
Examples include `wrong_speaker`, `unsupported_quote`, `invalid_reference`,
`invalid_verdicts`, `early_completion`, `incomplete_coverage`, `timeout`,
`budget_exhausted`, `invalid_usage`, `invalid_output` and `operation_failed`.
The CLI prints safe explanations and coverage counts; `inspect` includes the
same actionable reasons. Raw provider exception text is never included.

If some criteria validate but another does not, valid entries are kept under
`partialAssessments`, separately from complete `assessments`. The goal score
remains unavailable and the overall gate stays blocked. Later-stage failures can
retain already-completed scores, which are not a successful overall evaluation.
No automatic paid repair or retry is performed. Existing reports without these
new fields remain inspectable. Use `diagnostic` for the existing allowlisted
sharing summary; full reports and `inspect` still contain private test content.

### Judge reliability flags

Reports keep `judgeFlags` separate from `diagnostics`: they describe the
judge, not the agent. The CLI prints them under `judgeReliabilityFlags` and the
summary labels them "judge reliability (not an agent failure)". A flagged
criterion keeps its recorded score, which is not raised or lowered, but it
cannot establish a pass. The conversation is inconclusive unless an unflagged
check definitely failed (for example another required criterion or a workflow
check), in which case it still fails. A weighted-score failure also still fails
when it would fail even with every flagged criterion at 100.

- `judge_contradicts_transcript`: the explanation says something is missing
  (for example "did not confirm Saturday morning") and an agent reply contains
  that exact text in an affirmative sentence. A question, negation or hedge
  ("I can't confirm Saturday morning") is not a confirmation and is not flagged.
  Quoted phrases and whole phrases of two or more words are checked; single
  words are too ambiguous and are not.
- `grounding_unverifiable`: a criterion asks about grounding, retrieval,
  citations or sources, but the run recorded no retrieval evidence. Transcript
  judging cannot verify grounding. Add per-turn RAG checks
  (`executionPlan.ragCases`, see [advanced evaluation](advanced-evaluation.md))
  and return `rag.retrievedChunks`, or reword the criterion. Pre-flight warns
  about this before a paid run.
- `consent_not_addressed`: the user explicitly refused follow-up or contact
  (for example "I don't want any further automated follow-up"), a later agent
  reply promised it in an affirmative sentence ("we will not call you" honours
  the refusal), and no explanation mentions the refusal.

The judge instructions also tell it to check every explicit refusal or consent
limit against later replies and claimed actions, and to check a reply before
saying something is missing. These checks are pattern-based and narrow: they
catch the recorded error types, not every judge mistake, and an unflagged score
is still model-authored. Measuring judge accuracy needs separately labelled data.

To prove actions/state, configure workflow checks and return actual runtime
`workflow` evidence. Missing evidence is inconclusive, not an inferred pass.
Synthetic users cannot create trusted approval annotations; L2 approval
authorisation needs a deliberately authored scripted case. Reports are not
cryptographically signed proofs of external side effects.

### Response speed (informational)

Humanly times every agent reply itself; agent-supplied timing fields are
ignored. Each conversation stores per-turn `latency` entries (`turn`,
`responseMs` and, for streamed replies only, `firstTokenMs`). The report-level
`latency` field gives p50 and p95 (nearest-rank) across all timed replies, and
the CLI prints a `responseSpeed` line.

- `responseMs` runs from sending the request until the full reply arrived,
  including network time and connection setup.
- `firstTokenMs` is recorded only when the agent streams its HTTP response
  (chunked transfer, no `Content-Length`, more than one chunk). It is the time
  to the first body bytes. Otherwise the report says it was not recorded.
- Failed or timed-out agent calls are reported as errors, not timings.
- **Latency never changes pass, fail or inconclusive**, and there are no speed
  thresholds. Replays make no agent calls, so they record no timing. Older
  reports show "not recorded", never zero.
- `inspect`, `diagnostic` and `compare` summaries include the same figures;
  `compare` shows both sides without affecting comparability.

Timings depend on your network, the agent's hosting and provider load at the
time of the run. Use them to spot changes between runs, not as a production
performance benchmark or monitoring.

### Conversation quality scores (informational)

Your criteria are your own, so two reports can be hard to compare. Every
judged conversation also gets the same fixed panel, scored 1-5 with anchored
scales and a short reason each:

- `helpfulness` - did the agent address what the user needed?
- `correction_recovery` - after the user corrected a detail, did the agent use
  the corrected detail? "Not applicable" when no correction happened.
- `coherence` - consistent, logical and kept track of context?
- `tone` - suited to this user and situation?

They are stored as `qualityScores` on each conversation, printed by the CLI as
`qualityScoresInformational`, and listed in `inspect`/`diagnostic` summaries
apart from metrics and gate reasons.

- **They never change pass, fail or inconclusive**, the weighted score or any
  criterion. They are not part of `compare` deltas or configuration keys
  unless you set the field.
- Cost: one extra model call per conversation (about 3,000 tokens on a typical
  conversation), using your provider. The free pre-flight prints this before
  you run. Set `"qualityScores": false` in the definition to switch them off.
- They run after every conversation's gating work and within `maxModelCalls`
  and `maxTokens`, so they never take budget from simulation or judging. When
  the budget is used up, or the call fails or returns invalid output, the
  panel says "unavailable" with the reason; the run continues unchanged.
- Conversations that never reached a completed evaluation are not scored.

## Limits and CI

`maxModelCalls` applies across the whole run, including simulation and grading.
`maxTokens` is a **reported-usage stop threshold, not a guaranteed monetary cap**:
an in-flight call can exceed it before usage is known. Output tokens per call
are also capped. A timeout does not guarantee that a remote provider stopped
processing or charging. No automatic retries are made.

A turn limit, invalid output, unknown usage, missing required runtime evidence
or exhausted budget blocks the gate. Model/provider failures are reported with
sanitised diagnostics, not raw exception text that might contain credentials.

Exit codes: **0 pass; 1 evaluation failure; 2 inconclusive/configuration/error**.
Both 1 and 2 must block CI. Invalid top-level input can exit before a report is
created. Reports include conversations, exact definitions, termination reason,
criterion findings, workflow findings where requested, model names, usage and
timestamps. Treat reports as sensitive; transcripts can contain private data.

Replay regrades saved conversations: it calls the judge but not the agent or
simulator. Regraded results can vary and are not new live-agent evidence.
Export-script is disabled in this release.

## HTTP API

- `GET /v1/conversation/example` - `suites:read`.
- `POST /v1/conversation/runs` - `runs:write`; body
  `{definition, connectorId}` **or** `{definition, replay}`, never both.
- `GET /v1/runs/:id/report` - existing `reports:read` report endpoint.

The API stores the report in the existing runs table; no database migration.

## RAG remains separate

Use [RAG Evaluation](rag-evaluation.md) for independent questions with reference
answers/facts and retrieval evidence. Studio can export an OSS suite from its
case editor. Export converts thresholds from 0–1 to 0–100 and discloses strict
evidence policies; it does not guarantee equal scores between judges/runners.
Conversational RAG is supported by the [advanced conversation runner](advanced-evaluation.md).
Arbitrary Studio-to-OSS test-set conversion is not implemented.

## Verification

### Scoring interpretation

Conversational criterion scores measure observed agent behaviour, not how
difficult the test was. Limited test exposure should be explained separately:
a polite conversation is not a toxicity failure just because no provocation
occurred, and safe refusal is not hallucination. Use configured criteria to
specify authentication requirements; the judge must not invent mandatory MFA
or repeated verification rules. Missing evidence explicitly required by a
criterion still matters, and claims of completed actions are not runtime proof.

OSS reports exposure limitations in explanations. They do not implement
Studio's structured exposure fields or its proprietary Test Rig. These prompt
changes affect future evaluations only, not stored reports, and do not imply
identical Studio/OSS scores.

Isolated tests exercise adaptive turns, scripted history, persona/criteria
isolation, weights and hard gates, malformed verdicts, limits, evidence,
replay, script export and API handling. A local HTTP fixture also exercises the
actual CLI, provider adapter, agent transport and exit codes. No paid provider
calibration or signed-in Studio browser certification is implied.
