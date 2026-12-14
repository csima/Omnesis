---
"omnesis": patch
---

Fix iMessage sync failing on every run with `no such column: day_key` on a Mac whose attachment-text cache was written before each kept reading named its conversation day. The collector now adds the column to the existing cache when it opens it, keeping every reading: an unchanged photo, PDF or file is not read or OCR'd again, and a reading carried over is tied to its conversation day the next time that day is rendered, after which it is dropped with its message like any other.
