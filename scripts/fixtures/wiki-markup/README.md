# Wiki markup samples

One sample per case of the Markdown that a wiki page in `docs/` may and may not use. Two programs read this folder and must agree on it: the page check (`scripts/docs-check.mjs`, tested by `scripts/docs-check.test.mjs`) and the program that carries the pages to the wiki site. Every file in `allowed/` passes in both, every file in `forbidden/` is rejected by both.

## Layout

- `allowed/<case>.md`: markup the site can show.
- `forbidden/<case>.md`: one construct outside the set, and nothing else wrong.

Each file is the body of one page, without frontmatter, read as if it were `docs/sample.md`. Links are relative to `docs/`:

| Target | What it is |
| --- | --- |
| `workflow.md` | a wiki page |
| `../README.md` | a pack file |
| `../skills/` | a pack folder |
| `../HANDBOOK.md#validation` | a pack file with an anchor |

A test that also checks link targets or counts builds a root where these exist and where `skills/` holds two skills, the number in `allowed/count-mark.md`.

The file name is the case name. Adding or removing a case is a change to the set: update both tests in the same change.
