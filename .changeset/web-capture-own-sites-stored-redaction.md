---
"omnesis": minor
---

Browser capture: the operator's own sites, set once as `webCapture.ownSites` on the gateway, are skipped by every paired browser and refused on ingest. The gateway refuses `web:<account>` source ids from browser tokens, and redacts web pages and page visits already stored once, in the background, with the credential-shape rules only. A captured URL that carried a `session_token`, `csrf_token` or Google signed-URL parameter, or a credential parameter in a fragment's query, gets a new identity. Agent host tokens (`ahk_`, `bxt_`) are redacted like other prefixed keys. Slack, Discord, Proton and Fastmail are skipped whole, on every subdomain and path.
