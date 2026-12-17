# @humanlyai/sdk

TypeScript client for Humanly OSS and the compatible Humanly hosted API.

**Testing a TypeScript agent?** Use the [TypeScript starter](../../examples/typescript/README.md) or [connect your HTTP endpoint](../../docs/test-your-agent.md). The adaptive runner does not require this SDK.

## Install the REST client

For self-hosted REST suites use the [GitHub prerelease and checksum instructions](../../docs/release-candidate.md). The npm registry version `0.1.0` targets the older hosted API. After verifying the download, run this in your consuming Node project:

```sh
npm install /absolute/path/to/humanlyai-sdk-0.1.1-oss.0.tgz
```

With the self-hosted API running and the API key configured in the environment:

```ts
import { HumanlyClient } from "@humanlyai/sdk";

const client = new HumanlyClient({
  apiKey: process.env.HUMANLY_API_KEY!,
  baseUrl: "http://localhost:5000",
});

const agent = await client.createAgent({ name: "Support agent" });
const connector = await client.createConnector({
  name: "Local connector",
  agentId: agent.id,
  endpointUrl: "http://host.docker.internal:3001",
});
const suite = await client.createSuite({
  name: "Greeting test",
  agentId: agent.id,
  connectorId: connector.id,
  testGoal: "Greet the customer.",
});
const run = await client.triggerRun({ suiteId: suite.id });
const report = await client.waitForRun(run.id);
```

## Build from source

```bash
npm ci
npm run build
npm run lint
```

The package ships ESM, CommonJS, and TypeScript declarations.

## Licence

AGPL-3.0-or-later. See the repository [LICENSE](../../LICENSE).