# Changelog

All notable changes to Humanly OSS are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Conversation agent requests include `maxTurns` and `mayEndEarlier`. Adaptive
  workflow checks accept `end` on every reply (the last is authoritative) and
  still fail a completion contradicted by later state or unfinished actions.
  Scripted workflow semantics are unchanged. Pre-flight explains both.
- Standalone RAG API and CLI with configurable OpenAI-compatible judge provider,
  source recall, semantic findings, strict evidence handling and fail-closed gates.
  No Studio account or hosted Humanly service is required.
- Uploaded and live-agent RAG runs, persisted API reports, fixed/faulty examples,
  bounded judge transport, and controlled-judge API/CLI regression coverage.

### Fixed

- Conversation judge reliability (third tester's reports): reports now carry
  `judgeFlags`, separate from agent failures. `judge_contradicts_transcript`
  catches explanations claiming something is missing that the reply contains;
  `grounding_unverifiable` marks grounding criteria in runs without retrieval
  evidence; `consent_not_addressed` marks an ignored follow-up refusal. Flagged
  criteria keep their score but cannot pass. Judge instructions now cover
  explicit refusals and consent. Pre-flight warns about grounding criteria
  without per-turn RAG checks.
- Providers without strict JSON-schema output, such as DeepSeek, can now be used
  without a proxy. Opt in with `CONVERSATION_MODEL_JSON_MODE=json_object` and
  `RAG_JUDGE_JSON_MODE=json_object`: the schema is sent in the instructions and
  every reply is validated locally against the same schema, failing closed.
  There is no automatic downgrade. Strict-mode rejections show a hint naming the
  setting. Optional `CONVERSATION_MODEL_JSON_REPAIR_RETRIES` (1 or 2) is bounded
  and counted against `maxModelCalls`. Reports record `jsonMode` or
  `judgeJsonMode`. DeepSeek and OpenRouter examples are in the
  [agent request contract](docs/agent-request-contract.md).
- External evaluation feedback (24 Nov 2026): a wrong inline citation that resolved
  to a retrieved chunk could pass. An advisory citation-support check now makes such
  a turn inconclusive (`citation_support_unconfirmed`). Provider failures now report
  the HTTP status and provider error code instead of a generic message. Malformed RAG
  evidence on one turn no longer stops later turns. The conversation CLI prints its
  usage line again. Judges without retrieved passages can no longer return
  passage-cited claims, and invalid diagnostics have their own error code.
- Added `conversation check` (free pre-flight), opt-in
  `CONVERSATION_MODEL_RATE_LIMIT_RETRIES` for HTTP 429, OpenRouter setup notes and a
  single [agent request contract](docs/agent-request-contract.md).
- Conversational RAG judge payloads now number every transcript message and
  current-turn passage explicitly (`messageIndex`, `sourceIndex`). Previously the
  judge could count messages from zero, and every conversational RAG run became
  inconclusive. A context reference that still cannot be verified is removed and
  counted in `droppedContextReferences` instead of discarding the turn's scores.
  Claim and passage excerpts remain strictly validated.
- Default suite evaluator now recognises `reply`, `content`, `text` and `answer`
  alongside existing response aliases, with workflow-compatible reply-first
  precedence. Empty replies cannot be masked by fallback fields.
- JSON primitives without answer text no longer pass the non-empty check.

### Planned

- Additional deterministic evaluation checks
- Multi-turn synthetic-user execution
- Packaged CLI distribution

## [0.1.0] - Unreleased

### Added

- Standalone AGPL-3.0-or-later Humanly OSS server
- Versioned PostgreSQL migrations with startup retry
- API-key authenticated `/v1` endpoints
- HTTP AgentConnector support with private-network protection
- Deterministic non-empty-response evaluation
- Run reports and regression baselines
- OSS-compatible `@humanlyai/sdk` prerelease source
- CLI and Python SDK source distributions
- Docker Compose quick start and health check
- End-to-end self-hosted smoke test
- Included passing-baseline and intentional-regression demo

[Unreleased]: https://github.com/somnath-biswas-github/humanly/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/somnath-biswas-github/humanly/releases/tag/v0.1.0