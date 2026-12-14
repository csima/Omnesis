---
"omnesis": patch
---

The collector and the CLI no longer follow a redirect answered at the gateway's address: a 307 or 308 there is reported as an error instead of resending the request, and the documents in it, to the address it names.
