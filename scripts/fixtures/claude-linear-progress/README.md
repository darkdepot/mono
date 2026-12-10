# Claude Linear connector comment

This fixture uses lines 33–38 of the real Claude worker stream recorded by the
orchestrator on 10 December 2026, 15:57–15:59 UTC. The worker ran through
`dispatch.mjs` on MONO-683 at `c181a0bcf7aa137af42d34c8331cbe978d573508`.
The init event on line 3 reports subscription authentication (`apiKeySource:
none`) and a connected `claude.ai Linear` server.

The excerpt preserves the event order, tool names, call IDs and result
envelopes for the initial list, save and read-back. The task key, comment ID
and body are replaced consistently. Account metadata and unrelated fields are
omitted. The test adds two simulated deaths around the excerpt. The separate
UUID response test uses synthetic issue data.

Original stream SHA-256
`e59de5b029376ba36dba8abaad9113fdda0e74ac5f8c58456d9f557ab08c04f7`.
