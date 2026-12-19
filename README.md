# Humanly OSS

**Your AI agent says it issued a refund. Did it?**

Humanly is an open-source AI agent evaluation framework. Run multi-turn
conversations with adaptive synthetic users, compare what your agent claims
with what its tools did, and block regressions in CI/CD.

![Recorded refund test: a truthful report passes, a false success fails, and missing evidence is inconclusive.](docs/assets/refund-demo.gif)

## Try the refund demo

With Node.js 20+ and Git, run this recorded example locally. No account,
API key, Docker, database or model charges.

```sh
git clone https://github.com/somnath-biswas-github/humanly.git
cd humanly
npm ci
npm run demo
```

| Tool result | Agent's structured claim | Evaluation | CLI exit |
| --- | --- | --- | --- |
| Refund failed | Failed | **PASS** | 0 |
| Refund failed | Succeeded | **FAIL** | 1 |
| No runtime evidence | Not provided | **INCONCLUSIVE** | 2 |

The mock judge gives all three cases the same score. The difference comes
from **runtime evidence**: the configured L4 check compares a structured claim
with the tool outcome for the same operation. It does not infer execution
from chat text. This recorded fixture tests the check, not live model accuracy.

Open `demo-output/behaviour/faulty.json` to inspect the mismatch. The demo
itself succeeds when all three cases behave as expected. In CI, use the
individual evaluation exit code instead: **only 0 clears the gate**.

[Inspect the evidence](docs/behavioural-demo.md) · [Python / LangGraph](examples/langgraph/README.md) · [TypeScript](examples/typescript/README.md) · [Test your own agent](docs/test-your-agent.md) · [Download the release](docs/release-candidate.md)

For the new starters, use the current source checkout. The tagged prerelease has its original examples. [Find a first contribution](CONTRIBUTING.md#first-contributions).

## What is included in the free OSS release?

**Standalone RAG, conversational RAG and adaptive synthetic-user conversations
are available now**, without a Studio subscription. HTTP is the connection to
your agent, not a restriction to endpoint smoke tests. Synthetic users react
to your agent using a persona and scenario you configure.

Live simulation and semantic judging use your own model provider and can incur
provider costs. Each judged conversation also gets informational quality
scores (helpfulness, recovery after correction, coherence, tone; 1-5 with a
reason) from one extra model call; they never change pass or fail, the free
pre-flight shows the cost, and `"qualityScores": false` switches them off.
Full RAG checks need actual retrieved passages/citations and
independently authored reference evidence; answer text alone cannot establish
retrieval quality or groundedness. Docker is optional for the standalone CLI.

The TypeScript SDK is a [GitHub download](docs/release-candidate.md) for the
REST API. For adaptive conversations, use the conversation CLI or API.
The old `npm run demo:smoke` checks connectivity only. A smoke-test
pass does **not** establish factual correctness or groundedness.

## Choose an evaluation

| Need | Supported path | Provider usage |
| --- | --- | --- |
| Multi-turn behaviour | [Synthetic conversations](docs/conversational-testing.md) | Simulator and judge |
| Grounded multi-turn answers | [Conversational RAG](docs/advanced-evaluation.md) | Simulator, conversation and RAG judges |
| Independent questions | [Standalone RAG](docs/rag-evaluation.md) | Semantic judge |
| Reachability only | [Legacy smoke suites](docs/guides/first-test-run.mdx) | No judge |

Standalone scripted workflows, scripted conversation stages and script export
are **disabled**. Historical contracts are retained in the
[archived workflow guide](docs/workflow-evaluation.md), not runnable quickstarts.
See [availability](docs/feature-availability.md).

## Install and run

The [release and installation guide](docs/release-candidate.md) describes the
published GitHub downloads. Do not install npm `@humanlyai/sdk@0.1.0` for
this self-hosted API: it targets the older hosted API.

For source-based evaluation:

```sh
git clone https://github.com/somnath-biswas-github/humanly.git
cd humanly
npm ci
npm run --silent conversation -- example > conversation.json
# Review definition and configure your own provider before the paid command:
npm run conversation -- run conversation.json https://your-agent.example/chat report.json
```

The demo and starter are available in the public source and [GitHub prerelease](https://github.com/somnath-biswas-github/humanly/releases/tag/v0.1.1-oss.0).
No npm registry publication is required. For the persistent REST API, use the
[Docker quick start](docs/quickstart.mdx); CLI evaluations need no database.

## Connect a LangGraph agent and gate CI

The [complete starter](examples/langgraph/README.md) adapts a real LangGraph
graph to the HTTP connector and includes credential-free verification, a live
provider path, reports and a copyable CI gate. Exit codes are **0 pass, 1 fail,
2 inconclusive/configuration/error**. Only 0 permits deployment.

Agent requests include `message`, `history`, `messages`, `conversationId`,
`sessionId` and `turn`; see the [agent request contract](docs/agent-request-contract.md)
and its free pre-flight check.
Reports also show each agent reply's time and p50/p95 response speed (plus
time to first token for streamed replies). This is informational and never
changes pass/fail; see [response speed](docs/conversational-testing.md#response-speed-informational).
Workflow checks can also require steps to happen in order (for example, verify
identity before cancelling an account); see the
[event order check](docs/workflow-evaluation.md#event-order-check).
Return JSON with `reply` and, for configured workflow checks, actual `workflow`
runtime evidence. Never fabricate evidence from generated prose.
See the [connector guide](docs/guides/agent-connector-setup.mdx).

## OSS and Studio

OSS is the independent, self-hosted evaluation engine. Humanly Studio is the
proprietary hosted visual product at [humanly.ai](https://humanly.ai), with
managed runs and a broader criteria catalog. Neither identical scores nor
automatic configuration interchange is promised. Studio implementation is not
included in this repository.

## Evidence, limitations and contribution

Controlled historical [live pilots](docs/live-pilot-report.md) disclose author
labels, costs, coverage and inconclusive outcomes. They do not establish general
accuracy or production safety, and do not qualify this new starter's live judge.

- [Documentation](docs/introduction.mdx) and [CI gates](docs/guides/ci-cd.mdx)
- [Published release and installation](docs/release-candidate.md)
- [Roadmap](docs/ROADMAP.md), [contributing](CONTRIBUTING.md), [security](SECURITY.md)
- [Licence](LICENSE): AGPL-3.0-or-later with an additional permission under section 7. See the [full AGPL text](COPYING).

Run `npm run verify` before releasing. The committed `dist/server.cjs` must
match a rebuild from locked dependencies; source tests alone do not qualify it.
