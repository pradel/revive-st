---
"@revive-st/api": patch
---

Traces no longer record household account ids: the server replaces them with `REDACTED` in request paths, including for speaker calls it doesn't serve.
