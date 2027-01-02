# batteryFLOW

A customer view of a home battery, inverter and solar system: more detail than the manufacturer's app,
running on Kubernetes and delivered through GitOps.

**Status: phase 4 of 7.** Houses report to the API, their history is kept in a database, and the page shows
live power with totals up to a year. Owners sign in to see their own house. Remote control comes later.

## How it fits together

```mermaid
flowchart LR
  ha[Home Assistant] -- "read only" --> edge[Edge agent]
  edge -- "HTTPS, site key" --> api[API]
  sim[Simulator] -- "HTTPS, site key" --> api
  web[Web page] --> api
  api --> store[(VictoriaMetrics)]
```

| Path | What it is |
|---|---|
| `packages/contract` | The one definition of what a site sends and a client reads |
| `packages/reporter` | Sends samples and fills gaps; shared by everything that reports for a site |
| `apps/api` | Takes in telemetry, serves it per tenant, exposes metrics on a separate port |
| `apps/simulator` | An invented house that behaves like a real site, with a year of invented past |
| `apps/edge` | Runs at a real site: reads Home Assistant and reports. Cannot change anything there |
| `apps/web` | The page |
| `charts/batteryflow` | Helm chart: non-root, read-only filesystem, default-deny network policies |

## What a house pays

A site in `sites.json` may carry a `tariff`. Without one the page shows energy and no money. For the demo, with
invented prices:

```json
"tariff": {
  "currency": "EUR", "timeZone": "Europe/Athens",
  "day": 0.29, "night": 0.17, "export": 0.07,
  "nightHours": [{ "from": "23:00", "to": "07:00" }]
}
```

Prices are per kWh. Where the night hours differ by season, there is an entry for each, with its `"months": [1, 2, 3]`.
The simulator charges its battery in the hours above.

A real house is totalled by the calendar: today, today and the two days before, this month and year. A site marked
`"simulated": true` is there to be looked at, so its Day, 3 days, Month and Year are the last 24 hours and the last 3,
30 and 365 days. The simulator sees to it that any 24 hours have some of everything in them.

Savings count energy when it is used. What is still in the battery is stock: neither a gain nor a loss.

- **Solar** = solar used in the house, directly or out of the battery, at the price of the hour it is used, plus
  export at the export price.
- **Night charging** = grid energy out of the battery, at the price of the hour it is used, less what it cost: the
  average price paid when charging, divided by the storage efficiency. If the battery exports, the grid's share of
  that counts here too, at the export price.
- **Saved** = the two together. Night charging can be negative, when dear energy was stored and used at a low price.

Two approximations. The battery cannot tell its contents apart, so what comes out is split between solar and grid
like what went in over the same period, or over a longer one when more came out than went in. And the efficiency is
what came out over what went in since the start of the year (for a simulated site, over 365 days), kept between 75% and 97%. Until there are 30 days of
readings it is taken to be 90%.

## From commit to cluster

1. A pull request runs type checks, tests, chart validation, and secret and vulnerability scans.
2. Merging builds four images and pushes them to ghcr.io.
3. CI opens a pull request in a separate GitOps repository with the new image digests.
4. Merging that is the deploy. Argo CD applies it. Reverting it is the rollback.

## Decisions

- [Sites connect out, nothing connects in](docs/adr/0001-sites-connect-out.md)
- [Deploy by digest, through a pull request](docs/adr/0003-deploy-by-digest-through-a-pull-request.md)
- [Telemetry in VictoriaMetrics, behind the API](docs/adr/0004-victoriametrics-behind-the-api.md)
- [The edge agent can only read Home Assistant](docs/adr/0005-edge-agent-reads-only.md)
- [The API holds the login, in a stateless cookie](docs/adr/0006-login-in-the-api.md)
- [The service level objective is fresh telemetry](docs/adr/0007-slo-on-fresh-telemetry.md)

## Run the checks

    npm ci && npm run check

Set `VICTORIA_URL` to a running VictoriaMetrics to include the database tests.

Built with AI assistance (Claude).
