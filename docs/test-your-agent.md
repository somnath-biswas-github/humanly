# Test your own agent

**Goal:** send a synthetic customer to your sandbox and open a report you can explain. No Studio account or database is needed. Use the current source checkout, not the older release archive for the new starters.

## 1. Start without credentials

From the repository root with Node.js 20+:

```sh
npm ci
npm run demo
```

The recorded demo checks three cases. The agent that admits a failed refund passes, the false claim fails, and missing runtime evidence is inconclusive. These are expected results, not a live model benchmark. The wrapper exits successfully if all three match. Do not gate deployment on the wrapper.

| What you have | Next step |
| --- | --- |
| Python 3.10+ | [Run the LangGraph sandbox](../examples/langgraph/README.md). No Python SDK needed. |
| TypeScript | [Run the Node sandbox](../examples/typescript/README.md). No SDK or global CLI needed. |
| An existing HTTP agent | Continue below. Any language works. |
| A self-hosted REST suite | [Install the GitHub SDK tarball](release-candidate.md). This is not the adaptive runner. |

## 2. Connect a sandbox, not a production agent

Humanly sends an HTTP POST for each turn. Use `message` with prior `history` or `messages` including the current user message, not both. Keep state isolated by `conversationId`. A first request looks like this:

```json
{"message":"Can I return these headphones?","history":[],"messages":[{"role":"user","content":"Can I return these headphones?"}],"conversationId":"demo-1","sessionId":"demo-1","turn":1}
```

Accept additional fields. Respond with JSON, for example:

```json
{"reply":"When did you purchase them?"}
```

This is enough for a conversational rubric, **not** to verify actions. For tool checks, return `workflow` alongside `reply`. Capture an action and actual outcome linked by `callId`; link the structured claim to the same `operationId`. Never infer tool success from prose. See the [sample event builder](../examples/typescript/refund.ts) and [report walkthrough](behavioural-demo.md). Use synthetic data and disable real side effects.

## 3. Choose one test, still without model calls

```sh
mkdir -p demo-output
npm run --silent conversation -- example > demo-output/my-test.json
```

Edit the persona, goal, stopping condition and scoring criteria to match your agent. For example, have a customer correct their purchase date. Require the agent to use the corrected date and explain the return decision. Set the actual policy in the criteria, not in the simulated user's prompt. Review turns, model calls and token limits in `config`.

For a refund agent with structured evidence, copy `examples/behaviour/definition.json` instead. It enables `workflowChecks.L4.requireClaim`. Missing required evidence should block the gate. The default generated conversation does not enable that check.

## 4. Run a live evaluation only when ready to pay

Set `CONVERSATION_MODEL_API_KEY` in your environment for the [configured model provider](conversational-testing.md). Set `AGENT_URL` to the exact HTTPS chat endpoint and, if needed, `CONVERSATION_AGENT_TOKEN` for bearer authentication. Never put secrets into a test definition. For your own trusted local sandbox only, enable `HUMANLY_ALLOW_PRIVATE_CONNECTORS=true` for that invocation. The `/ready` and `/agent/control` routes are specific to the starter, not requirements for your agent.

Set provider spending limits first. The simulator, judge and your agent may incur separate charges. Token and call limits are not dollar caps. From a POSIX shell:

```sh
npm run conversation -- run demo-output/my-test.json "${AGENT_URL:?Set your sandbox URL}" demo-output/my-report.json
```

## 5. Decide whether to release

Read the exit status before running another command: **0** pass, **1** failed evaluation, **2** inconclusive, configuration or runtime error. Only 0 clears the gate. Invalid configuration can stop before writing a report. Check the run ID and timestamp so you don't inspect an old file.

```sh
npm run conversation -- inspect demo-output/my-report.json
```

Open the JSON for the transcript, criteria and `qualityGate.passed`. When workflow checks are enabled, compare `conversations[0].workflow.findings` with `conversations[0].evidence.events`. Fix one issue, rerun with a new report filename and compare the same scenario. Restrict access to transcripts. [Copy the CI gate](../examples/langgraph/README.md#copyable-ci-gate-for-your-agent) only after reviewing the budget and replacing the example path.
