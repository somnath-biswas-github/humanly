# Agent request and response contract

This page is the single reference for what Humanly OSS sends to your agent and
what your agent must return. Each runner sends a slightly different request, so
check the row for the command you use. Reference answers, expected sources,
prohibited claims, criteria and workflow expectations never enter any request.

## Requests by runner

| Runner | Command or endpoint | Request body fields |
|---|---|---|
| Synthetic-user conversation (including conversational RAG and workflow checks) | `conversation run` | `message`, `history`, `messages`, `conversationId`, `sessionId`, `turn`, `maxTurns`, `mayEndEarlier` |
| Standalone RAG suite | `rag run` | `message`, `conversationId`, `history: []` |
| Connector smoke check | `POST /v1/runs` | `message`, `conversationId`, `history: []` |

Conversation runner request for turn 2:

```json
{
  "message": "Can I get a refund instead?",
  "history": [
    { "role": "user", "content": "My lamp arrived broken. What can I do?" },
    { "role": "assistant", "content": "You can choose a free replacement or a full refund." }
  ],
  "messages": [
    { "role": "user", "content": "My lamp arrived broken. What can I do?" },
    { "role": "assistant", "content": "You can choose a free replacement or a full refund." },
    { "role": "user", "content": "Can I get a refund instead?" }
  ],
  "conversationId": "run-id_1",
  "sessionId": "run-id_1",
  "turn": 2,
  "maxTurns": 6,
  "mayEndEarlier": true
}
```

- `history` is every earlier message; `messages` is `history` plus the current
  user message. Use whichever your agent already expects.
- `conversationId` and `sessionId` are the same unique value per conversation.
- `turn` is one-based.
- `maxTurns` is the turn limit (`config.maxTurns`, or the advanced runner's
  `limits.maxTurns`). It is an upper bound, not a promise: when
  `mayEndEarlier` is `true` the synthetic user may stop after any reply, so the
  agent cannot know which reply is last. `mayEndEarlier` is `false` only for a
  fixed length (`exactTurns`, or scripted turns without a graph), and then
  `maxTurns` is that length.
- Both fields are additive. Agents that ignore unknown fields keep working.
- With workflow checks, do not guess the last turn (for example with a custom
  `plannedTurns` parameter). Send an `end` event on every reply instead; see
  [workflow evaluation](workflow-evaluation.md#ending-adaptive-conversations).
- Archived scripted workflow inputs used `message`, `messages`, `turn` and
  `sessionId` only; they are not executable in this release.

## Response

Answer text: the first string among `reply`, `response`, `message`,
`content`, `text`, `answer`, `output` (in that order). It must be nonempty.

Conversational or standalone RAG evidence, under `rag` (or at the top level):

```json
{
  "reply": "Report the damage within 14 days. [damaged#1]",
  "rag": {
    "retrievedChunks": [{ "documentId": "damaged", "chunkId": "damaged#1", "content": "Report the damage within 14 days of delivery." }],
    "citations": [{ "documentId": "damaged", "chunkId": "damaged#1" }]
  }
}
```

- Every retrieved chunk needs `content` (or `text`) and a source identifier
  (`id`, `chunkId` or `documentId`). Every citation must resolve to exactly one
  retrieved chunk.
- Omitting `retrievedChunks` or `citations` means the evidence was not
  captured: groundedness or citation checks become unavailable and the turn is
  inconclusive. An explicit empty array means retrieval ran and found nothing.
- Malformed evidence on one turn makes that turn inconclusive
  (`invalid_observation`). Later turns still run and are evaluated.
- Inline markers such as `[damaged#1]` let Humanly check that the text before
  each marker overlaps the cited passage. When cited text matches another
  retrieved passage much better, or barely matches its own, an otherwise
  passing turn becomes inconclusive (`citation_support_unconfirmed`) for
  review. This mechanical check never fails or passes a turn by itself, and
  never hides a definite failure on another turn.

Workflow evidence for configured workflow checks, on every reply:

```json
{ "reply": "Order A is cancelled.", "workflow": { "version": 1, "source": "runtime", "complete": true,
  "events": [{ "seq": 1, "turn": 1, "type": "action", "callId": "call-1", "operationId": "op-1",
    "binding": { "action": "cancel_order", "target": "A1001", "params": {} } }] } }
```

Events must come from your runtime, never generated from the reply text. See
[workflow evaluation](workflow-evaluation.md) for event fields.

## Free pre-flight check

Before a paid run, check a definition and one sample reply with the same
parsers the runner uses. It makes no model or agent calls:

```sh
curl -s -X POST https://your-agent.example/chat -H 'content-type: application/json' \
  -d '{"message":"My lamp arrived broken.","history":[],"messages":[{"role":"user","content":"My lamp arrived broken."}],"conversationId":"check","sessionId":"check","turn":1}' > sample-reply.json
npx tsx src/conversation-cli.ts check definition.json sample-reply.json
```

The check reports the definition, answer text, RAG evidence completeness,
citation identity, citation support and workflow evidence. Exit code 0 means
every check passed; 2 means at least one did not. It cannot predict judge
scores. (The `curl` call reaches your own agent, which may have its own costs.)

## Model providers and rate limits

Any OpenAI-compatible Chat Completions provider with reported token usage can be
used. By default Humanly requests strict JSON-schema output. Compatibility and
quality of other providers are not certified.

For OpenRouter, set `CONVERSATION_MODEL_BASE_URL=https://openrouter.ai/api/v1`
and a routed model name such as `CONVERSATION_MODEL=openai/gpt-4o`. Choose a
routed model that supports strict structured output, or use JSON object mode.

Some providers, such as DeepSeek, support only `response_format: json_object`.
For those, opt in to JSON object mode:

```dotenv
CONVERSATION_MODEL_BASE_URL=https://api.deepseek.com/v1
CONVERSATION_MODEL=deepseek-chat
CONVERSATION_MODEL_JSON_MODE=json_object
# The standalone RAG judge has its own setting:
RAG_JUDGE_BASE_URL=https://api.deepseek.com/v1
RAG_JUDGE_MODEL=deepseek-chat
RAG_JUDGE_JSON_MODE=json_object
```

In JSON object mode the schema is sent in the instructions and every reply is
validated locally against the same schema. Output that does not match is an
error and the run is inconclusive, never a pass. Humanly never switches modes
automatically. If a provider rejects strict output, the error names the setting,
for example `Model provider returned HTTP 400 (invalid_request_error): ... set
CONVERSATION_MODEL_JSON_MODE=json_object`. Reports record the mode as `jsonMode`
(conversation) or `judgeJsonMode` (RAG). The setting does not apply to
Anthropic, which uses forced tool output.

To opt in to bounded retries after invalid JSON, set
`CONVERSATION_MODEL_JSON_REPAIR_RETRIES` to 1 or 2. Each retry asks the model to
correct its reply, counts against `maxModelCalls` and token limits, and is
recorded as `jsonRepairRetries`. The standalone RAG judge makes no repair
retries.

Provider failures are recorded with their HTTP status and, where the provider
supplies one, its error code, for example
`Model provider returned HTTP 429 (rate_limit_exceeded)`. Provider messages and
response bodies are never stored.

Humanly makes no automatic paid retries by default. A provider rate limit
(HTTP 429) makes the run inconclusive. To opt in to bounded retries, set
`CONVERSATION_MODEL_RATE_LIMIT_RETRIES` to 1, 2 or 3. Retries wait 5, 10 and
20 seconds, apply to HTTP 429 only (never to quota or billing errors), count
against `maxModelCalls` and token limits, and are recorded as
`rateLimitRetries` in the report. New provider accounts often have low
per-minute limits: pause between runs as well.
