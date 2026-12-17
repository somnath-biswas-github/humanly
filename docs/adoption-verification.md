# Verify a local installation

Run `npm ci` and `npm run demo` from the source root with Node.js 20+.
The [refund walkthrough](behavioural-demo.md) shows how to read the three
reports and distinguish a failed check from missing evidence.

## Verify the Python integration

With Python 3.10+ and the [LangGraph requirements](../examples/langgraph/requirements.txt)
installed, run `npm run test:adoption`. For a manual run, follow the
[starter](../examples/langgraph/README.md) and wait for the agent to print
`Ready http://127.0.0.1:8765` before starting the evaluation.

The graph executes a sandbox tool. The simulator and judge use controlled
responses. These checks verify the HTTP adapter, runtime evidence and CI
exit codes, not live simulator diversity, judge accuracy or production safety.

## Verify the source

Run `npm run verify` from the repository root to check the source and bundled
server. See [contributing](../CONTRIBUTING.md) and [release downloads](release-candidate.md).
