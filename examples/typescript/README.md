# TypeScript: verify a refund claim

From the current source root, with Node.js 20+:

```sh
npm ci
npm run demo:typescript
```

No npm registry SDK, database, global CLI, credentials or external model is needed. The command starts a local HTTP server on an available loopback port, runs three cases through the conversation CLI and closes the server. The agent and judge use fixed sandbox data; no refund occurs.

Open `demo-output/behaviour/faulty.json`. The tool failed but the claim says success. Compare `workflow.findings` in the first conversation with the tool outcome in `evidence.events`. Expect control **pass**, faulty **fail** and missing **inconclusive**. The demo itself succeeds only if all three outcomes match. Re-running any starter replaces these demo reports.

[agent.ts](agent.ts) handles HTTP. [refund.ts](refund.ts) builds the structured events. In your own service, use your observed tool result and your agent's structured claim instead of the fixed examples. Do not send real customer data or treat these test handlers as production servers.

[Connect your own agent](../../docs/test-your-agent.md) or [install the self-hosted REST client](../../docs/release-candidate.md). The REST SDK does not run adaptive tests.
