# Wiki delivery: what the probe and the live runs showed

The delivery probe (MONO-797) and its files `scripts/wiki-sync/probe.js`, `probe-tampered.js`, `probe.sha256` and `scripts/wiki-sync-probe.test.mjs` were removed once the real program took over. This file keeps what they proved, so the agent instruction (`scripts/wiki-sync/agent-instruction.md`) stands on recorded facts.

## Delivery probe, 13.12.2026, Linear automation, Framer project «Mono Wiki Trial»

| Run | File | Verdict | Fingerprint in the report | Length | Task for the owner |
| --- | --- | --- | --- | --- | --- |
| Button | `probe.js` from `main` | `match` | `de99b80762f348fcbcca24bb19a7478ac398daa31def586de425c043f67caf06`, equal to `probe.sha256` | 19592 | none |
| Button | `probe-tampered.js` from `main` | `mismatch` | `246d85b4…d747b`, equal to the local SHA-256 of the tampered function text | 19592 | created, with the file, the reason and the report |

- Both runs: `writes` 0, unpublished changes 0 before and after, the start page of the trial site answered 200.
- The agent carried the program text character for character: the fingerprint it reported is the one computed locally for the same file.
- Not checked: a run by schedule. The owner dropped it on 13.12.2026; the schedule is checked at acceptance (MONO-803).

## Live runs of the program on the trial site, 13.12.2026 (MONO-800)

Fourteen runs of the trial build (branch `wiki-sync-trial`) on «Mono Wiki Trial», each passed on the first attempt. Samples of the reports as Framer returned them; `liveCheck` was not part of the program yet.

First run, every page created and the site published:

```json
{"program": "wiki-sync", "hash": "e519bf32d6a329f684f39c3fbc4dadf914ef3175898476c0a58c43077f36debd", "length": 58425, "branch": "wiki-sync-trial", "status": "updated", "created": ["docs/README.md", "docs/internals/checks.md", "docs/internals/roles.md", "docs/internals/storage.md", "docs/internals/structure.md", "docs/reference/references.md", "docs/reference/skills.md", "docs/reference/templates.md", "docs/stages/deploy.md", "docs/stages/design.md", "docs/stages/discovery.md", "docs/stages/handoff.md", "docs/stages/idea.md", "docs/stages/implement.md", "docs/stages/qa.md", "docs/stages/research.md", "docs/stages/review.md", "docs/stages/tech-evaluation.md", "docs/what-is-mono.md", "docs/workflow.md"], "updated": [], "deleted": [], "restored": [], "cleared": [], "failures": [], "published": true, "liveCheck": null, "liveUrl": "https://thoughtful-play-097513.framer.app", "writes": 43}
```

A text edit of one page:

```json
{"program": "wiki-sync", "hash": "e519bf32d6a329f684f39c3fbc4dadf914ef3175898476c0a58c43077f36debd", "length": 58425, "branch": "wiki-sync-trial", "status": "updated", "created": [], "updated": ["docs/workflow.md"], "deleted": [], "restored": [], "cleared": [], "failures": [], "published": true, "liveCheck": null, "liveUrl": "https://thoughtful-play-097513.framer.app", "writes": 6}
```

The trial build with a forced failure: the spoiled replacement went back to its copy and the other pages were published:

```json
{"program": "wiki-sync", "hash": "50d3c168d8301b62746a8e97e227779cf8d2ae3bcf96c5be343414cea97eb0a4", "length": 58444, "branch": "wiki-sync-trial", "status": "failures", "created": [], "updated": [], "deleted": [], "restored": ["idea"], "cleared": [], "failures": [{"page": "docs/stages/idea.md", "reason": "the replacement differs from the page at record/body/0/kind; the record was returned from its copy"}], "published": true, "liveCheck": null, "liveUrl": "https://thoughtful-play-097513.framer.app", "writes": 7}
```

A repeated run with nothing to change:

```json
{"program": "wiki-sync", "hash": "e519bf32d6a329f684f39c3fbc4dadf914ef3175898476c0a58c43077f36debd", "length": 58425, "branch": "wiki-sync-trial", "status": "up-to-date", "created": [], "updated": [], "deleted": [], "restored": [], "cleared": [], "failures": [], "published": false, "liveCheck": null, "liveUrl": "https://thoughtful-play-097513.framer.app", "writes": 0}
```

What the runs taught the program and the instruction:

- A tool layer on the way into Framer decoded `\u` escapes in the program text and so changed its fingerprint; the program text holds none.
- The program text passed twice in one call ran only the first `return`; the instruction asks for the text once.
- Right after a publication Framer first answers a page with an empty shell of about 24 KB without the text layer; a repeat a few seconds later gives the full page. The live check reads such a page again.
