# Documentation

Start with the [project README](../README.md). This index lists everything else.

## Understand

| Doc | What it covers |
| --- | --- |
| [`architecture.md`](architecture.md) | Components, which key lives where, the path of one payment, data stores, and the vault's ordered checks. |
| [`security.md`](security.md) | What the vault protects and does not, trust assumptions, key custody, known limitations. |
| [`threat-model.md`](threat-model.md) | Threats, controls and tests, plus the two reviews and their open items. |
| [`data-model.md`](data-model.md) | How data is keyed per vault, authorization per resource, retention. |
| [`dependency-audit.md`](dependency-audit.md) | Why the npm advisories do not reach Guardian and what CI enforces. |
| [`design/decisions.md`](design/decisions.md) | Decisions D1 to D9 with measurements. |
| [`design/project-brief.md`](design/project-brief.md) | The original design brief v3.3, with a note on how the product differs. |
| [`design/prd.md`](design/prd.md) | The original product requirements, with the same note. |

## Use

| Doc | What it covers |
| --- | --- |
| [`owner-guide.md`](owner-guide.md) | Setting up and running a vault in the owner console. |
| [`agent-api.md`](agent-api.md) | The agent HTTP API v1: credentials, requests, signing, errors. |
| [`openapi.yaml`](openapi.yaml) | Machine-readable spec of the same API. |
| [`agent-integration.md`](agent-integration.md) | The earlier two-step agent routes and the helper client. |
| [`../packages/guardian-agent-mcp/README.md`](../packages/guardian-agent-mcp/README.md) | The MCP server for any MCP client. |

## Operate

| Doc | What it covers |
| --- | --- |
| [`development.md`](development.md) | Prerequisites, checks, running the stack locally, OCR assets, repository layout. |
| [`deployment.md`](deployment.md) | Environments, isolated build, app-only and full releases, secrets, payment recovery, arena, release history. |
| [`operations/incident-runbook.md`](operations/incident-runbook.md) | What to do when something breaks: stop switch, stuck nonce, key leaks, outages, restores. |
| [`operations/key-rotation-runbook.md`](operations/key-rotation-runbook.md) | Where each key lives and how to rotate it. |
| [`operations/alerting.md`](operations/alerting.md) | The monitor's alerts and what triggers them. |

## Evidence

| Doc | What it covers |
| --- | --- |
| [`release/acceptance.md`](release/acceptance.md) | The release acceptance checklist and its status. |
| [`submission.md`](submission.md) | The HARBOR submission text, run records and a demo video outline. |
| [`../evidence/README.md`](../evidence/README.md) | What each evidence folder holds and what it does not cover. |
