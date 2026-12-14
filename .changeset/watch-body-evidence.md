---
"@omnesis/gateway": patch
"@omnesis/watch": patch
---

Refuse unsupported investigation plans and reserved judge output fields when a watch is compiled, without invalidating watches already stored. A stored watch that names `judge.evidence` still validates; the setting is ignored because every judge receives the revision-matched body.
