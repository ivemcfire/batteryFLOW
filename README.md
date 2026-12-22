# batteryFLOW

A customer view of a home battery, inverter and solar system: more detail than the manufacturer's app,
running on Kubernetes and delivered through GitOps.

**Status: phase 2 of 7.** A simulated house reports to the API and the page shows it live.
Real hardware, login and remote control come next.

## How it fits together

```mermaid
flowchart LR
  sim[Simulator] -- "HTTPS, site key" --> api[API]
  web[Web page] --> api
  api --> store[(Telemetry, in memory)]
```

| Path | What it is |
|---|---|
| `packages/contract` | The one definition of what a site sends and a client reads |
| `apps/api` | Takes in telemetry, serves it per tenant, exposes metrics on a separate port |
| `apps/simulator` | An invented house that behaves like a real site, gaps and all |
| `apps/web` | The page |
| `charts/batteryflow` | Helm chart: non-root, read-only filesystem, default-deny network policies |

## From commit to cluster

1. A pull request runs type checks, tests, chart validation, and secret and vulnerability scans.
2. Merging builds three images and pushes them to ghcr.io.
3. CI opens a pull request in a separate GitOps repository with the new image digests.
4. Merging that is the deploy. Argo CD applies it. Reverting it is the rollback.

## Decisions

- [Sites connect out, nothing connects in](docs/adr/0001-sites-connect-out.md)
- [Telemetry in memory until real data arrives](docs/adr/0002-memory-store-first.md)
- [Deploy by digest, through a pull request](docs/adr/0003-deploy-by-digest-through-a-pull-request.md)

## Run the checks

    npm ci && npm run check

Built with AI assistance (Claude).
