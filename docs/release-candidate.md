# Install Humanly OSS v0.1.1-oss.0

Download the four attached files from the [GitHub prerelease](https://github.com/somnath-biswas-github/humanly/releases/tag/v0.1.1-oss.0).
Use the named assets, not GitHub's automatically generated source archives.
The released archives are immutable. Their preparation notes describe the
build process, not the current availability of the release.

## Run the recorded demo

With Node.js 20+ installed, open a terminal in the download directory.
Verify both archives before extracting or installing. Stop if a checksum fails.

```sh
sha256sum -c SHA256SUMS
tar -xzf humanly-oss-0.1.1-oss.0.tar.gz
cd humanly
npm ci
npm run demo
```

See the [expected results](behavioural-demo.md) and [verification steps](adoption-verification.md).
For live tests use the [conversation CLI](conversational-testing.md) with your own provider and budget.

## Install the TypeScript REST client

The GitHub SDK is for legacy REST suites, not the synthetic conversation runner.
Do not substitute npm `@humanlyai/sdk@0.1.0`: that version targets the older hosted API.

In a separate consuming Node project:

```sh
npm init -y
npm install /absolute/path/to/humanlyai-sdk-0.1.1-oss.0.tgz
node --input-type=module -e 'import { HumanlyClient } from "@humanlyai/sdk"; console.log(typeof HumanlyClient)'
```

Expected import result: `function`. No provider or API call is made.
Use the downloaded SDK tarball, not an npm registry version. npm remains the
local dependency/package installation tool; registry publication is not required.

## Published on GitHub

No registry publication or dist-tag change is planned for this prerelease.

| Artifact | Contents |
| --- | --- |
| `humanly-oss-0.1.1-oss.0.tar.gz` | OSS-only source, locked dependencies, committed server bundle, docs, behavioural fixture, LangGraph starter, CI recipes and licence. No Studio source or credentials. |
| `humanlyai-sdk-0.1.1-oss.0.tgz` | Built TypeScript legacy REST API client with ESM, CJS, declarations and AGPL licence; clean local consumer checks. Not a synthetic runner client. |
| `SHA256SUMS` | Exact hashes of the above archives, generated with the payload. |
| `source-files.json` | Auditable source-file manifest for the source archive. |

The server API version is 0.1.0. `CANDIDATE_VERSION` identifies the archive version.
The Python SDK is experimental source. To test a Python agent, try the
[LangGraph example](../examples/langgraph/README.md) instead.
