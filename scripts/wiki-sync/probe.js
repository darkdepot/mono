return (async function wikiSyncProbe() {
  // Settings come first and are part of the fingerprint.
  const SETTINGS = {
    repo: "darkdepot/mono",
    branch: "main",
    hashPath: "scripts/wiki-sync/probe.sha256",
    mark: "delivery-check-A",
  }

  // Delivery probe for the Mono wiki sync program (MONO-797). It answers one question:
  // does the text of a program of working size reach Framer unchanged when an agent
  // carries it from the repository? The function fingerprints its own text, compares
  // the fingerprint with the one recorded in the repository and reports what it sees.
  // It only reads: the project tree, the publishing status, two public URLs.
  // The Markdown converter below is real code from the technical evaluation. It gives
  // the probe the size of the future program and runs on a built-in sample page.

  function parseFrontmatter(text) {
    const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)
    if (!m) throw new Error("no frontmatter")
    const meta = { sources: [] }
    let listKey = null
    for (const line of m[1].split("\n")) {
      const item = /^\s+-\s+(.*)$/.exec(line)
      if (item && listKey) { meta[listKey].push(item[1].trim()); continue }
      const kv = /^([a-z]+):\s*(.*)$/.exec(line)
      if (!kv) throw new Error("bad frontmatter line: " + line)
      if (kv[2] === "") { listKey = kv[1]; meta[listKey] = [] } else { listKey = null; meta[kv[1]] = kv[2] }
    }
    return { meta, body: m[2] }
  }

  function stripMarkers(s) { return s.replace(/<!--\s*\/?count(:[a-z-]+)?\s*-->/g, "") }

  function esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;") }

  function resolvePath(fromFile, rel) {
    const parts = fromFile.split("/").slice(0, -1)
    for (const seg of rel.split("/")) {
      if (seg === "..") { if (!parts.length) throw new Error("link leaves repo: " + rel); parts.pop() }
      else if (seg !== "." && seg !== "") parts.push(seg)
    }
    return parts.join("/")
  }

  function slugOf(path) { return path.split("/").pop().replace(/\.md$/, "").toLowerCase() }

  // ctx: { file, repo, ref, docsDir, pagePath(slug) }
  function rewriteLink(href, ctx, stats) {
    if (/^https?:\/\//.test(href)) { stats.external++; return href }
    if (href.startsWith("#")) throw new Error("in-page anchor link is not allowed: " + href)
    const [rel, hash] = href.split("#")
    const target = resolvePath(ctx.file, rel)
    if (target.startsWith(ctx.docsDir + "/") && target.endsWith(".md")) {
      if (hash) throw new Error("anchor into a wiki page is not allowed: " + href)
      stats.wiki++
      return ctx.pagePath(slugOf(target))
    }
    stats.repo++
    return "https://github.com/" + ctx.repo + "/blob/" + ctx.ref + "/" + target + (hash ? "#" + hash : "")
  }

  function inline(src, ctx, stats) {
    let out = ""
    let i = 0
    let plain = ""
    const flush = () => { out += esc(plain); plain = "" }
    while (i < src.length) {
      const ch = src[i]
      if (ch === "`") {
        const j = src.indexOf("`", i + 1)
        if (j < 0) throw new Error("unclosed code span: " + src)
        flush(); out += "<code>" + esc(src.slice(i + 1, j)) + "</code>"; i = j + 1; continue
      }
      if (ch === "*" && src[i + 1] === "*") {
        const j = src.indexOf("**", i + 2)
        if (j < 0) throw new Error("unclosed bold: " + src)
        flush(); out += "<strong>" + inline(src.slice(i + 2, j), ctx, stats) + "</strong>"; i = j + 2; continue
      }
      if (ch === "[") {
        const m = /^\[((?:[^\]`]|`[^`]*`)*)\]\(([^)\s]+)\)/.exec(src.slice(i))
        if (m) {
          flush(); out += '<a href="' + esc(rewriteLink(m[2], ctx, stats)) + '">' + inline(m[1], ctx, stats) + "</a>"
          i += m[0].length; continue
        }
      }
      if (ch === "<" || ch === "!" && src[i + 1] === "[") throw new Error("unsupported inline syntax: " + src)
      plain += ch; i++
    }
    flush()
    return out
  }

  function text(src) { // visible text of an inline source, for comparing with the page
    return src.replace(/\[((?:[^\]`]|`[^`]*`)*)\]\(([^)\s]+)\)/g, "$1").replace(/`([^`]*)`/g, "$1").replace(/\*\*/g, "")
  }

  function splitRow(line) {
    const cells = []
    let cur = "", inCode = false
    const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "")
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]
      if (ch === "`") inCode = !inCode
      if (ch === "\\" && inner[i + 1] === "|") { cur += "|"; i++; continue }
      if (ch === "|" && !inCode) { cells.push(cur.trim()); cur = ""; continue }
      cur += ch
    }
    cells.push(cur.trim())
    return cells
  }

  const LANG = { sh: "Shell", bash: "Shell", shell: "Shell", js: "JavaScript", json: "JavaScript", yaml: "YAML", md: "Markdown", "": "Shell" }

  function convert(markdown, ctx) {
    const { meta, body } = parseFrontmatter(markdown)
    for (const k of Object.keys(meta)) if (typeof meta[k] === "string") meta[k] = stripMarkers(meta[k])
    const lines = stripMarkers(body).split("\n")
    const blocks = [] // { html } | { code, language }
    const counts = { h2: 0, h3: 0, p: 0, ul: 0, ol: 0, li: 0, tables: 0, rows: 0, code: 0, links: 0 }
    const stats = { external: 0, wiki: 0, repo: 0 }
    const texts = [] // visible text of every text block in order
    let i = 0
    const il = s => inline(s, ctx, stats)
    while (i < lines.length) {
      const line = lines[i]
      if (line.trim() === "") { i++; continue }
      const fence = /^```([a-z]*)\s*$/.exec(line)
      if (fence) {
        const buf = []
        i++
        while (i < lines.length && !/^```\s*$/.test(lines[i])) buf.push(lines[i++])
        if (i >= lines.length) throw new Error("unclosed code fence")
        i++
        if (!(fence[1] in LANG)) throw new Error("unknown code language: " + fence[1])
        blocks.push({ code: buf.join("\n"), language: LANG[fence[1]] }); counts.code++; continue
      }
      const h = /^(#{2,3}) (.+)$/.exec(line)
      if (h) { const tag = "h" + h[1].length; counts[tag]++; texts.push(text(h[2])); blocks.push({ html: "<" + tag + ">" + il(h[2]) + "</" + tag + ">" }); i++; continue }
      if (/^#/.test(line)) throw new Error("unsupported heading level: " + line)
      if (line.startsWith("|")) {
        const rows = []
        while (i < lines.length && lines[i].startsWith("|")) rows.push(splitRow(lines[i++]))
        if (rows.length < 2 || !rows[1].every(c => /^:?-{3,}:?$/.test(c))) throw new Error("table without header separator")
        const width = rows[0].length
        const data = [rows[0], ...rows.slice(2)]
        for (const r of data) if (r.length !== width) throw new Error("ragged table row: " + r.join(" | "))
        let html = "<table><thead><tr>" + rows[0].map(c => "<th>" + il(c) + "</th>").join("") + "</tr></thead><tbody>"
        for (const r of rows.slice(2)) html += "<tr>" + r.map(c => "<td>" + il(c) + "</td>").join("") + "</tr>"
        html += "</tbody></table>"
        for (const r of data) for (const c of r) texts.push(text(c))
        counts.tables++; counts.rows += data.length; blocks.push({ html }); continue
      }
      const li = /^(- |\d+\. )(.+)$/.exec(line)
      if (li) {
        const ordered = li[1] !== "- "
        const tag = ordered ? "ol" : "ul"
        const items = []
        while (i < lines.length) {
          const m = /^(- |\d+\. )(.+)$/.exec(lines[i])
          if (!m || (m[1] !== "- ") !== ordered) break
          items.push(m[2]); i++
        }
        counts[tag]++; counts.li += items.length
        for (const it of items) texts.push(text(it))
        blocks.push({ html: "<" + tag + ">" + items.map(it => "<li><p>" + il(it) + "</p></li>").join("") + "</" + tag + ">" }); continue
      }
      if (/^(\s+[-\d]|>|<|\s{4})/.test(line)) throw new Error("unsupported block syntax: " + line)
      const para = [line]
      i++
      while (i < lines.length && lines[i].trim() !== "" && !/^(#|\||```|- |\d+\. )/.test(lines[i])) para.push(lines[i++])
      const src = para.join(" ")
      counts.p++; texts.push(text(src)); blocks.push({ html: "<p>" + il(src) + "</p>" })
    }
    counts.links = stats.external + stats.wiki + stats.repo
    // Body is written as HTML without code blocks; code blocks are inserted afterwards at their block index.
    const html = blocks.filter(b => b.html).map(b => b.html).join("")
    const embeds = []
    blocks.forEach((b, index) => { if (!b.html) embeds.push({ index, code: b.code, language: b.language }) })
    return { meta, html, embeds, counts, stats, texts, blockCount: blocks.length }
  }

  // ---- Sample page for the converter self-check ----
  const SAMPLE = [
    "---",
    "title: Delivery probe sample",
    "section: Reference",
    "order: 7",
    "summary: A page with every block kind the wiki uses.",
    "sources:",
    "  - scripts/wiki-sync/probe.js",
    "---",
    "",
    "## Why this page exists",
    "",
    "The probe converts this page on every run. The counts in the report must stay the same",
    "wherever the program runs: in Node during the repository checks and inside Framer.",
    "",
    "A paragraph can carry **bold text**, `inline code`, a [wiki link](../what-is-mono.md),",
    "a [repository link](../../scripts/verify.mjs#L10) and an [external link](https://example.com/page).",
    "",
    "### Lists",
    "",
    "- first bullet with `code`",
    "- second bullet with **bold**",
    "- third bullet with a [link](https://example.com/list)",
    "",
    "1. first step",
    "2. second step",
    "",
    "### Table",
    "",
    "| Stage | Owner | Output |",
    "| --- | --- | --- |",
    "| Idea | owner | approved description |",
    "| Research | agent | `research` document |",
    "| Delivery | agent | a pull request with an escaped \\| pipe |",
    "",
    "### Code",
    "",
    "```sh",
    "node scripts/verify.mjs",
    "git status --short",
    "```",
    "",
    "```json",
    "{ \"probe\": true, \"pages\": 20 }",
    "```",
    "",
    "## How the delivery is checked",
    "",
    "The agent reads the program file from the repository and passes its text to Framer without",
    "changing a single character. The program then takes the text of its own function, computes",
    "the SHA-256 fingerprint and compares it with the fingerprint recorded next to the file.",
    "",
    "A match means the text arrived whole. A mismatch means the agent rewrote, shortened or",
    "reformatted the program on the way, and the run must stop before anything is written.",
    "",
    "### What the report contains",
    "",
    "| Field | Meaning | Example |",
    "| --- | --- | --- |",
    "| hash | fingerprint computed inside Framer | 64 hexadecimal characters |",
    "| recordedHash | fingerprint stored in the repository | the same 64 characters |",
    "| verdict | `match`, `mismatch` or `hash-unreadable` | `match` |",
    "| length | length of the function text | about twenty thousand characters |",
    "| collections | collections of the project with item counts | Wiki Trial, 3 items |",
    "| unpublishedChanges | changes waiting for publication | 0 |",
    "| liveUrl | address of the published site | taken from Framer |",
    "| homeStatus | answer code of the start page | 200 |",
    "",
    "### Three runs",
    "",
    "1. A manual run with the untouched file: the verdict must be `match`.",
    "2. A scheduled run with the same file: the verdict must be `match` again.",
    "3. A manual run with the tampered file: the verdict must be `mismatch`.",
    "",
    "### What the probe never does",
    "",
    "- it does not create, change or remove anything in the Framer project",
    "- it does not publish the site",
    "- it does not read anything except the project tree, the publishing status and two public addresses",
    "- it does not depend on the **converter result** for the verdict: the converter only gives the file its working size",
    "",
    "### When something goes wrong",
    "",
    "If the recorded fingerprint cannot be read, the report says `hash-unreadable` and still carries",
    "the computed fingerprint, so the run can be compared by hand with",
    "[the recorded value](../../scripts/wiki-sync/probe.sha256). A missing fingerprint is not a mismatch.",
    "",
    "If Framer does not answer a question about the project, the report names the failed step in",
    "`problems` and keeps the rest. See [how the wiki is updated](../how-it-works/wiki-sync.md) and",
    "the [Framer developer documentation](https://www.framer.com/developers/) for the background.",
    "",
    "```yaml",
    "verdict: match",
    "writes: 0",
    "```",
    "",
    "## Why the size matters",
    "",
    "A short program can reach Framer whole even when a long one would not. The real sync program",
    "carries the converter, the page list handling and the checks, so the probe is built to the same",
    "size: between eighteen and twenty-two kilobytes of plain ASCII text, one character per byte.",
    "",
    "### What a damaged delivery looks like",
    "",
    "- a comment or a blank line is dropped, and the length in the report becomes smaller",
    "- a long string is cut in the middle, and the program does not start at all",
    "- quotes or indentation are rewritten, and the length stays close while the fingerprint changes",
    "- the function is wrapped into other code, and the report does not come back",
    "",
    "Every one of these cases ends the same way: the verdict is not `match`, nothing is written,",
    "and the owner gets a task with the report attached.",
    "",
    "### Where the numbers come from",
    "",
    "| Number | Source | Checked by |",
    "| --- | --- | --- |",
    "| fingerprint | the function text | the repository checks and the program itself |",
    "| length | the function text | the repository checks |",
    "| item count | the Framer project tree | the owner, by eye |",
    "| answer code | the published start page | the owner, in a browser |",
    "",
    "The page has <!-- count:blocks -->12<!-- /count --> blocks after the markers are removed.",
  ].join("\n")

  function outline(html) {
    // Counts opening tags in converter output without a DOM: the same code runs in Node and in Framer.
    const seen = {}
    const re = /<([a-z0-9]+)(?:\s[^>]*)?>/g
    let m
    while ((m = re.exec(html)) !== null) seen[m[1]] = (seen[m[1]] || 0) + 1
    return seen
  }

  function selfCheck() {
    const ctx = { file: "docs/reference/sample.md", repo: SETTINGS.repo, ref: SETTINGS.branch, docsDir: "docs", pagePath: slug => "/wiki/" + slug }
    try {
      const page = convert(SAMPLE, ctx)
      const tags = outline(page.html)
      const expected = { h2: 3, h3: 9, p: 9, ul: 3, ol: 2, li: 16, tables: 3, rows: 18, code: 3, links: 7 }
      const problems = []
      for (const key of Object.keys(expected)) {
        if (page.counts[key] !== expected[key]) problems.push(key + ": expected " + expected[key] + ", got " + page.counts[key])
      }
      if ((tags.table || 0) !== page.counts.tables) problems.push("table tags: " + (tags.table || 0))
      if ((tags.a || 0) !== page.counts.links) problems.push("link tags: " + (tags.a || 0))
      if ((tags.li || 0) !== page.counts.li) problems.push("list item tags: " + (tags.li || 0))
      if (page.embeds.length !== page.counts.code) problems.push("code embeds: " + page.embeds.length)
      if (page.html.indexOf("count:") >= 0) problems.push("count marker left in the text")
      return { ok: problems.length === 0, problems, counts: page.counts, links: page.stats, title: page.meta.title, htmlLength: page.html.length }
    } catch (error) {
      return { ok: false, problems: [String(error && error.message ? error.message : error)] }
    }
  }

  // ---- Fingerprint of the function's own text ----
  function utf8(text) {
    // Own encoder: the probe must not depend on anything but the Framer API, the network and crypto.
    const bytes = []
    for (let i = 0; i < text.length; i++) {
      let code = text.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const low = text.charCodeAt(i + 1)
        if (low >= 0xdc00 && low <= 0xdfff) { code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00); i++ }
      }
      if (code < 0x80) bytes.push(code)
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
      else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
      else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
    return new Uint8Array(bytes)
  }

  async function sha256(text) {
    const digest = await crypto.subtle.digest("SHA-256", utf8(text))
    return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, "0")).join("")
  }

  async function readText(url) {
    // Inside Framer a failed request and a non-2xx answer look alike, so both are "unreadable".
    try {
      const response = await fetch(url)
      if (!response.ok) return { ok: false, status: response.status || 0, text: null }
      return { ok: true, status: response.status || 200, text: await response.text() }
    } catch (error) {
      return { ok: false, status: 0, text: null, error: String(error && error.message ? error.message : error) }
    }
  }

  async function step(report, name, read) {
    // A failed read must not hide the fingerprint: the report names the step and goes on.
    try { return await read() } catch (error) {
      report.problems.push(name + ": " + String(error && error.message ? error.message : error))
      return null
    }
  }

  const source = wikiSyncProbe.toString()
  const sourceBytes = utf8(source).length
  const report = {
    probe: "wiki-sync-probe",
    mark: SETTINGS.mark,
    branch: SETTINGS.branch,
    hash: await sha256(source),
    recordedHash: null,
    verdict: "hash-unreadable",
    match: null,
    length: source.length,
    bytes: sourceBytes,
    collections: null,
    unpublishedChanges: null,
    liveUrl: null,
    homeStatus: null,
    converter: selfCheck(),
    writes: 0,
    problems: [],
  }

  const hashUrl = "https://raw.githubusercontent.com/" + SETTINGS.repo + "/" + SETTINGS.branch + "/" + SETTINGS.hashPath
  const recorded = await readText(hashUrl)
  if (recorded.ok && /^[a-f0-9]{64}\s*$/.test(recorded.text)) {
    report.recordedHash = recorded.text.trim()
    report.match = report.recordedHash === report.hash
    report.verdict = report.match ? "match" : "mismatch"
  } else {
    report.problems.push("recorded fingerprint is unreadable: " + hashUrl + " status " + recorded.status)
  }

  report.collections = await step(report, "collections", async () =>
    api.tree.getNodesOfTypes("CollectionNode").map(collection => ({
      name: collection.name,
      items: api.tree.getDescendantsOfTypes(collection, "CollectionItemNode").length,
    })))

  const publishing = await step(report, "publishing status", () => api.publishing.status())
  if (publishing) {
    report.unpublishedChanges = typeof publishing.changesCount === "number" ? publishing.changesCount : null
    report.liveUrl = (publishing.urls && publishing.urls.production) || null
  }
  if (report.liveUrl) {
    const home = await readText(report.liveUrl)
    report.homeStatus = home.status
    if (!home.ok) report.problems.push("live start page did not answer: " + report.liveUrl)
  } else {
    report.problems.push("Framer did not name the live site address")
  }
  return report
})()
