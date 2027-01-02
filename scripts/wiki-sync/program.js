return (async function wikiSync(testing) {
  // Settings come first and are part of the fingerprint.
  const SETTINGS = {
    repo: "darkdepot/mono",
    branch: "main",
    docsDir: "docs",
    collection: "Wiki",
    failReplaceOf: "",
  }

  // The Mono wiki sync program. An agent carries this file from the repository into
  // Framer and runs it there unchanged; the repository checks run the same text in Node.
  // The first part holds the transfer of one page: the text of a wiki page from docs/
  // becomes the fields of a site record, the record text as HTML, the code blocks as
  // separate elements and the shape the comparison with the site needs. The second part
  // is the run: it reads the page list and the pages from GitHub, compares every page
  // with what Framer reads back, writes only what differs and publishes the site.
  // The transfer reads a fixed markup set and nothing else. Whatever is outside the set
  // is an error that names the page and the line, never a guess. The samples of both
  // kinds live in scripts/fixtures/wiki-markup/ and the page check reads the same list.
  // The text stays plain ASCII: that is the delivery the probe has proven.

  // Fence language -> the language value of the Code Block component of the site.
  const LANGUAGES = { sh: "Shell", bash: "Shell", shell: "Shell" }
  // The values of the Section field of the collection, in Russian, built from character codes.
  // Russian words are built from character codes: the text of the program holds no
  // escape that a layer on the way into Framer could decode and so change the fingerprint.
  const chars = codes => codes.map(code => String.fromCharCode(code)).join("")
  const SECTIONS = [chars([1053, 1072, 1095, 1072, 1083, 1086]), chars([1069, 1090, 1072, 1087, 1099]), chars([1059, 1089, 1090, 1088, 1086, 1081, 1089, 1090, 1074, 1086]), chars([1057, 1087, 1088, 1072, 1074, 1082, 1072])]
  const HEAD_KEYS = ["title", "section", "order", "summary", "tagline", "sources"]
  const COUNT_MARK = /<!--\s*count:([a-z-]+)\s*-->(\d+)<!--\s*[/]count\s*-->/g
  const COUNT_MARK_AT = /^<!--\s*count:([a-z-]+)\s*-->(\d+)<!--\s*[/]count\s*-->/
  const LINK_AT = /^\[((?:[^\[\]`]|`[^`]*`)+)\]\(([^()\s<>]+)\)/
  const WORD = /[\p{L}\p{N}]/u
  const ENTITY_AT = /^&(?:#\d+|#[xX][0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]*);/

  // An underscore is a letter of a name only between two letters or digits.
  function looseUnderscore(text) {
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "_" && !(WORD.test(i > 0 ? text[i - 1] : "") && WORD.test(i + 1 < text.length ? text[i + 1] : ""))) return true
    }
    return false
  }

  function esc(text) {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
  }

  function slugOf(page) { return page.split("/").pop().replace(/\.md$/, "") }

  // ---- Links ----
  // A wiki page becomes its site address, a pack file or folder goes to GitHub on the
  // settings branch, an https:// address stays as it is. Everything else is an error.
  function linkAddress(href, ctx, fail) {
    if (/^https:[/][/]/.test(href)) return href
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href) || href.startsWith("//")) fail("link " + href + " must be relative or start with https://")
    if (href.startsWith("#")) fail("link " + href + " points to a section of this page; the site has no section addresses")
    if (href.startsWith("/")) fail("link " + href + " must be relative to the page")
    const cut = href.indexOf("#")
    const rel = cut < 0 ? href : href.slice(0, cut)
    const anchor = cut < 0 ? null : href.slice(cut + 1)
    if (!/^[A-Za-z0-9._/-]+$/.test(rel)) fail("link " + href + " has characters outside letters, digits, . _ - and / in its path")
    if (anchor === "") fail("link " + href + " ends with an empty anchor")
    const parts = ctx.page.split("/").slice(0, -1)
    const segments = rel.split("/")
    const last = segments[segments.length - 1]
    const folder = last === "" || last === "." || last === ".."
    let named = ""
    for (const segment of segments) {
      if (segment === "..") {
        if (!parts.length) fail("link " + href + " points outside the repository")
        parts.pop()
        named = ""
      } else if (segment !== "." && segment !== "") { parts.push(segment); named = segment }
    }
    if (folder && named.includes(".")) fail("link " + href + " is written as a folder but names a file: " + named)
    const target = parts.join("/")
    if (target === "") fail("link " + href + " points to the repository root; link to a file or a folder")
    if (!folder && target.startsWith(SETTINGS.docsDir + "/") && target.endsWith(".md")) {
      if (anchor !== null) fail("link " + href + " points to a section of a wiki page; link to the page itself")
      if (!ctx.pages.has(target)) fail("link " + href + " points to " + target + ", which is not a page of the wiki")
      return target === SETTINGS.docsDir + "/README.md" ? "/" : "/wiki/" + slugOf(target).toLowerCase()
    }
    const base = "https://github.com/" + SETTINGS.repo + "/"
    if (folder) {
      if (anchor !== null) fail("link " + href + " puts an anchor on a folder")
      return base + "tree/" + SETTINGS.branch + "/" + target
    }
    return base + "blob/" + SETTINGS.branch + "/" + target + (anchor === null ? "" : "#" + anchor)
  }

  // ---- Text inside one block ----
  // Returns nodes: { text } | { code } | { bold: nodes } | { link: nodes, href }.
  function inline(src, ctx, fail) {
    const nodes = []
    let plain = ""
    const flush = () => { if (plain !== "") { nodes.push({ text: plain }); plain = "" } }
    let i = 0
    while (i < src.length) {
      const ch = src[i]
      const rest = src.slice(i)
      if (ch === "\t") fail("tab in the text; write a space")
      if (ch === " " && src[i + 1] === " ") fail("two spaces in a row; write one")
      if (ch === "`") {
        const close = src.indexOf("`", i + 1)
        if (src[i + 1] === "`" || (close >= 0 && src[close + 1] === "`")) fail("code in a line is written with single backquotes")
        if (close < 0) fail("code in a line is never closed")
        const code = src.slice(i + 1, close)
        if (/^\s|\s$/.test(code)) fail("code in a line starts or ends with a space")
        if (code.includes("\t")) fail("tab in the text; write a space")
        if (code.includes("  ")) fail("two spaces in a row; write one")
        flush(); nodes.push({ code }); i = close + 1; continue
      }
      if (ch === "*") {
        if (src[i + 1] !== "*" || src[i + 2] === "*") fail("italic or a stray * is not in the wiki markup set; bold is **text**")
        let close = -1
        for (let k = i + 2; k < src.length; k++) {
          if (src[k] === "`") { const end = src.indexOf("`", k + 1); if (end < 0) break; k = end; continue }
          if (src[k] === "*" && src[k + 1] === "*") { close = k; break }
        }
        if (close < 0) fail("bold is never closed")
        const inner = src.slice(i + 2, close)
        if (inner === "" || /^\s|\s$/.test(inner) || src[close + 2] === "*") fail("bold must wrap text without spaces at its edges: **text**")
        flush(); nodes.push({ bold: inline(inner, ctx, fail) }); i = close + 2; continue
      }
      if (ch === "_") {
        const before = i > 0 ? src[i - 1] : ""
        const after = i + 1 < src.length ? src[i + 1] : ""
        if (!WORD.test(before) || !WORD.test(after)) fail("emphasis with _ is not in the wiki markup set; bold is **text**")
        plain += ch; i++; continue
      }
      if (ch === "\\") fail("backslash escape is not in the wiki markup set")
      if (ch === "!" && src[i + 1] === "[") fail("image is not in the wiki markup set")
      if (ch === "[") {
        const link = LINK_AT.exec(rest)
        if (!link) fail("link does not parse; keep [text](address) on one line, without brackets in the text and without spaces, a title, <> or parentheses in the address")
        if (link[2].includes("`")) fail("link address holds a backquote")
        const href = linkAddress(link[2], ctx, fail)
        flush(); nodes.push({ link: inline(link[1], ctx, fail), href }); i += link[0].length; continue
      }
      if (ch === "]") fail("stray ] outside a link; brackets belong to [text](address) only")
      if (ch === "<") {
        const mark = COUNT_MARK_AT.exec(rest)
        if (mark) { plain += mark[2]; i += mark[0].length; continue }
        if (/^<[A-Za-z/!?]/.test(rest)) fail("HTML outside code; only the count mark <!-- count:name -->N<!-- /count --> is allowed")
      }
      if (ch === "&" && ENTITY_AT.test(rest)) fail("HTML entity is not in the wiki markup set; write the character itself")
      if (ch === ":" && rest.startsWith("://")) fail("bare address in the text; write it as [text](https://...)")
      plain += ch; i++
    }
    flush()
    return nodes
  }

  function html(nodes) {
    return nodes.map(node => {
      if (node.text !== undefined) return esc(node.text)
      if (node.code !== undefined) return "<code>" + esc(node.code) + "</code>"
      if (node.bold) return "<strong>" + html(node.bold) + "</strong>"
      return '<a href="' + esc(node.href) + '">' + html(node.link) + "</a>"
    }).join("")
  }

  function visible(nodes) {
    return nodes.map(node => node.text !== undefined ? node.text : node.code !== undefined ? node.code : visible(node.bold || node.link)).join("")
  }

  // Bold, code and links of one block in reading order, an outer mark before what it wraps.
  function marks(nodes, out) {
    for (const node of nodes) {
      if (node.code !== undefined) out.push({ mark: "code", text: node.code })
      else if (node.bold) { out.push({ mark: "bold", text: visible(node.bold) }); marks(node.bold, out) }
      else if (node.link) { out.push({ mark: "link", text: visible(node.link), href: node.href }); marks(node.link, out) }
    }
    return out
  }

  // The text as Framer reads it back: runs in a row, each with its own bold, code and
  // link address; neighbours that look the same are one run.
  function addRun(out, text, bold, code, href) {
    const last = out[out.length - 1]
    if (last && last.bold === bold && last.code === code && last.href === href) last.text += text
    else out.push({ text, bold, code, href })
    return out
  }

  function runs(nodes, bold, href, out) {
    for (const node of nodes) {
      if (node.text !== undefined) addRun(out, node.text, bold, false, href)
      else if (node.code !== undefined) addRun(out, node.code, bold, true, href)
      else if (node.bold) runs(node.bold, true, href, out)
      else runs(node.link, bold, node.href, out)
    }
    return out
  }

  function piece(src, ctx, fail) {
    const nodes = inline(src, ctx, fail)
    return { text: visible(nodes), marks: marks(nodes, []), html: html(nodes), runs: runs(nodes, false, "", []) }
  }

  // ---- Blocks ----
  function lineKind(line, fail) {
    if (/^\s/.test(line)) fail("line starts with a space or a tab; nested lists and indented code are not in the wiki markup set")
    if (/\s$/.test(line)) fail("line ends with a space")
    if (/^(?:`{3}|~{3})/.test(line)) return "fence"
    if (line.startsWith("#")) return "heading"
    if (line.startsWith("|")) return "table"
    if (line.startsWith(">")) fail("block quote is not in the wiki markup set")
    if (/^(?:=+|-+)$/.test(line)) fail("setext heading or rule (a line of = or -); write ## or ### before the text")
    if (/^([-*_])(?:\s*\1){2,}$/.test(line)) fail("horizontal rule is not in the wiki markup set")
    if (/^:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?$/.test(line)) fail("table rows must start with |")
    if (/^\[[^\]]+\]:(?:\s|$)/.test(line)) fail("link definition; reference-style links are not in the wiki markup set")
    if (/^[-*+](?:\s|$)/.test(line)) {
      if (!/^- \S/.test(line)) fail("a list item is written as '- text'")
      return "bullet"
    }
    if (/^\d+[.)](?:\s|$)/.test(line)) {
      if (!/^\d+\. \S/.test(line)) fail("a numbered list item is written as '1. text'")
      return "number"
    }
    return "text"
  }

  function tableRow(line, fail) {
    const cells = []
    let cell = ""
    let inCode = false
    let closed = false
    for (let i = 1; i < line.length; i++) {
      const ch = line[i]
      closed = false
      if (ch === "\\" && line[i + 1] === "|") { cell += "|"; i++; continue }
      if (ch === "`") inCode = !inCode
      if (ch === "|") {
        if (inCode) fail("| inside code in a table row; write it as \\|")
        cells.push(cell.trim()); cell = ""; closed = true; continue
      }
      cell += ch
    }
    if (!closed) fail("table row must end with |")
    return cells
  }

  function convertPage(page, source, pages) {
    const lines = source.replace(/\r\n/g, "\n").split("\n")
    const fail = (index, message) => { throw new Error(page + ":" + (index + 1) + ": " + message) }
    const ctx = { page, pages }
    const home = page === SETTINGS.docsDir + "/README.md"

    // Characters a reader cannot see change what the site shows without a trace in review.
    if (source.charCodeAt(0) === 0xfeff) fail(0, "page starts with a byte order mark; save the file without it")
    lines.forEach((line, at) => {
      for (let i = 0; i < line.length; i++) {
        const code = line.charCodeAt(i)
        if (code === 13 || code === 0xa0 || (code >= 0x200b && code <= 0x200d) || code === 0x2028 || code === 0x2029 || code === 0xfeff) {
          fail(at, "character U+" + code.toString(16).toUpperCase().padStart(4, "0") + " cannot be seen by a reader; remove it or write a plain space")
        }
      }
    })

    // Frontmatter: the five keys the page check requires, read without interpretation.
    if (lines[0] !== "---") fail(0, "page must open with frontmatter")
    const end = lines.indexOf("---", 1)
    if (end < 0) fail(0, "frontmatter is never closed")
    const head = {}
    const lineOf = {}
    let list = null
    for (let index = 1; index < end; index++) {
      const line = lines[index]
      if (line === "") continue
      if (/\s#/.test(line) || /\s$/.test(line)) fail(index, "comment or trailing space in frontmatter")
      const item = /^\s+-\s+(\S.*)$/.exec(line)
      if (item && list) { head[list].push(item[1]); continue }
      const pair = /^([a-z]+):(?:\s+(\S.*))?$/.exec(line)
      if (!pair || !HEAD_KEYS.includes(pair[1])) fail(index, "frontmatter line is not one of " + HEAD_KEYS.join(", "))
      if (pair[1] in head) fail(index, "frontmatter repeats " + pair[1])
      const value = pair[2] || ""
      if (/^(["']).*\1$/.test(value)) fail(index, "quoted value in frontmatter; write the text itself")
      if ((pair[1] === "sources") !== (value === "")) fail(index, pair[1] === "sources" ? "sources is a list, one '  - file' per line" : "frontmatter needs " + pair[1])
      lineOf[pair[1]] = index
      if (value === "") { head.sources = []; list = "sources" } else { head[pair[1]] = value; list = null }
    }
    for (const name of home ? ["title", "order", "summary"] : ["title", "section", "order", "summary"]) if (head[name] === undefined) fail(0, "frontmatter needs " + name)
    // Title and summary are plain text: count marks are cut out, nothing else is read as markup.
    const plain = name => {
      const text = head[name].replace(COUNT_MARK, "$2")
      if (text.includes("<!--")) fail(lineOf[name], name + " holds a count mark that is not <!-- count:name -->N<!-- /count -->")
      if (text.includes("\t")) fail(lineOf[name], "tab in the text; write a space")
      if (text.includes("  ")) fail(lineOf[name], "two spaces in a row; write one")
      if (/[`*\[\]<>]/.test(text) || /&(?:#\d+|#[xX][0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]*);/.test(text) || looseUnderscore(text) || /^[>|][+-]?$/.test(text)) {
        fail(lineOf[name], name + " is plain text: no backquotes, *, _emphasis_, brackets, < >, HTML entities or a YAML block mark")
      }
      return text
    }
    if (home && head.section !== undefined) fail(lineOf.section, "the start page has no section")
    if (!home && !SECTIONS.includes(head.section)) fail(lineOf.section, "section must be one of " + SECTIONS.join(", "))
    if (!/^(?:0|[1-9]\d{0,3})$/.test(head.order)) fail(lineOf.order, "order must be a whole number from 0 to 9999, written without leading zeros")
    if (!head.sources || head.sources.length === 0) fail(0, "frontmatter needs at least one entry in sources")
    const fields = { title: plain("title"), slug: slugOf(page), section: home ? "" : head.section, order: Number(head.order), summary: plain("summary"), tagline: head.tagline === undefined ? "" : plain("tagline") }

    // Body: blocks are runs of lines of one kind, separated by empty lines.
    const blocks = []
    let index = end + 1
    while (index < lines.length) {
      if (lines[index] === "") { index++; continue }
      const start = index
      const kind = lineKind(lines[index], message => fail(start, message))

      if (kind === "fence") {
        const open = /^```([a-z]*)$/.exec(lines[index])
        if (!open) fail(index, "code block opens with ``` and a language on a line of its own")
        if (open[1] === "") fail(index, "code block needs a language after ```")
        if (!Object.keys(LANGUAGES).includes(open[1])) fail(index, "code language " + open[1] + " is not known to the site; known: " + Object.keys(LANGUAGES).join(", "))
        const code = []
        index++
        while (index < lines.length && lines[index] !== "```") {
          if (/^\s{0,3}`{3,}\s*$/.test(lines[index])) fail(index, "a line of backquotes inside a code block; the block closes with ``` alone")
          code.push(lines[index++])
        }
        if (index >= lines.length) fail(start, "code block is never closed")
        index++
        if (index < lines.length && lines[index] !== "") fail(index, "leave an empty line after a code block")
        blocks.push({ kind: "code", language: LANGUAGES[open[1]], code: code.join("\n") })
        continue
      }

      const run = []
      while (index < lines.length && lines[index] !== "") {
        const at = index
        if (lineKind(lines[index], message => fail(at, message)) !== kind) fail(index, "two kinds of block without an empty line between them")
        run.push(lines[index++])
      }
      const text = (src, offset) => piece(src, ctx, message => fail(start + offset, message))

      // The page check reads these four on lines where code in a line is blanked to
      // letters. The same reading here, so that nothing it refuses is carried.
      const masked = run.map(line => line.replace(/(`+)(.+?)\1(?!`)/g, span => "c".repeat(span.length)))
      masked.forEach((line, offset) => {
        if (line.includes("~~")) fail(start + offset, "strikethrough (~~) is not in the wiki markup set, in a link address too")
        if (/\[\^[^\]]*\]/.test(line)) fail(start + offset, "footnote is not in the wiki markup set")
        if (/\]\[[^\]]*\]/.test(line)) fail(start + offset, "reference-style link or image; write the address in the link itself")
      })
      const joined = masked.map(line => line.replace(COUNT_MARK, "$2")).join("\n")
      const element = /<!--|<[/]?[A-Za-z][^<>]*>/.exec(joined)
      if (element) fail(start + joined.slice(0, element.index).split("\n").length - 1, "HTML outside code; only the count mark <!-- count:name -->N<!-- /count --> is allowed")

      if (kind === "heading") {
        const heading = /^(#{1,6})(?: (\S.*))?$/.exec(run[0])
        if (!heading || !heading[2]) fail(start, "heading is written as '## text' or '### text'")
        if (heading[1].length !== 2 && heading[1].length !== 3) fail(start, "heading of level " + heading[1].length + "; the site shows levels 2 and 3 only")
        if (heading[2].endsWith("#")) fail(start, "heading ends with #")
        if (run.length > 1) fail(start + 1, "leave an empty line after a heading")
        blocks.push({ kind: "heading", level: heading[1].length, content: text(heading[2], 0) })
      } else if (kind === "table") {
        const rows = run.map((line, offset) => tableRow(line, message => fail(start + offset, message)))
        if (rows.length < 2 || !rows[1].every(cell => /^:?-+:?$/.test(cell))) fail(start, "table has no delimiter row (| --- | --- |) under its first row")
        if (!rows[1].every(cell => /^-+$/.test(cell))) fail(start + 1, "column alignment (:) in a table is not in the wiki markup set")
        rows.forEach((cells, row) => {
          if (cells.length !== rows[0].length) fail(start + row, "table row has " + cells.length + " cell(s), the first row has " + rows[0].length)
        })
        // An empty header row is not carried to the site.
        const header = rows[0].every(cell => cell === "") ? null : rows[0].map(cell => text(cell, 0))
        const body = rows.slice(2).map((cells, row) => cells.map(cell => text(cell, row + 2)))
        if (!header && body.length === 0) fail(start, "table has neither a header nor rows")
        blocks.push({ kind: "table", header, rows: body })
      } else if (kind === "bullet" || kind === "number") {
        const ordered = kind === "number"
        const previous = blocks[blocks.length - 1]
        if (previous && previous.kind === "list" && previous.ordered === ordered) fail(start, "two lists of one kind in a row; Markdown reads them as one list, so remove the empty line or put text between them")
        const items = run.map((line, offset) => {
          const item = /^(?:- |(\d+)\. )(.*)$/.exec(line)
          if (ordered && Number(item[1]) !== offset + 1) fail(start + offset, "numbered list counts 1, 2, 3; this item should be " + (offset + 1))
          if (/^(?:[-*+]|\d+[.)])(?:\s|$)/.test(item[2])) fail(start + offset, "nested list; lists must be flat")
          if (/^(?:#{1,6}(?:\s|$)|>|`{3,}|~{3,})/.test(item[2])) fail(start + offset, "heading, quote or code block inside a list item; a list item holds text only")
          return text(item[2], offset)
        })
        blocks.push({ kind: "list", ordered, items })
      } else {
        // Lines of one paragraph are one text; a line break in the file is a space.
        // Each line is read on its own, so bold, code or a link never runs over a line end.
        const read = run.map(text)
        const whole = []
        read.forEach((line, at) => {
          if (at > 0) addRun(whole, " ", false, false, "")
          for (const run of line.runs) addRun(whole, run.text, run.bold, run.code, run.href)
        })
        blocks.push({ kind: "paragraph", content: { text: read.map(line => line.text).join(" "), marks: read.flatMap(line => line.marks), html: read.map(line => line.html).join(" "), runs: whole } })
      }
    }

    // One parse feeds everything: the record text, the code blocks, the outline, the counts
    // and the shape, which is the page in the form Framer gives a record back.
    const bare = content => ({ text: content.text, marks: content.marks })
    const tag = (name, content) => "<" + name + ">" + content.html + "</" + name + ">"
    const parts = []
    const codeBlocks = []
    const outline = []
    const shape = []
    const counts = { headings: 0, tables: 0, tableRows: 0, codeBlocks: 0, firstParagraph: null, cellTexts: [], codeTexts: [] }
    blocks.forEach((block, position) => {
      if (block.kind === "code") {
        codeBlocks.push({ index: position, language: block.language, code: block.code })
        outline.push({ kind: "code", language: block.language, code: block.code })
        shape.push({ kind: "code", language: block.language, code: block.code })
        counts.codeBlocks++
        counts.codeTexts.push(block.code)
      } else if (block.kind === "heading") {
        parts.push(tag("h" + block.level, block.content))
        outline.push({ kind: "heading", level: block.level, text: block.content.text, marks: block.content.marks })
        shape.push({ kind: "h" + block.level, runs: block.content.runs })
        counts.headings++
      } else if (block.kind === "paragraph") {
        parts.push(tag("p", block.content))
        outline.push({ kind: "paragraph", text: block.content.text, marks: block.content.marks })
        shape.push({ kind: "p", runs: block.content.runs })
        if (counts.firstParagraph === null) counts.firstParagraph = block.content.text
      } else if (block.kind === "list") {
        const name = block.ordered ? "ol" : "ul"
        parts.push("<" + name + ">" + block.items.map(item => "<li>" + tag("p", item) + "</li>").join("") + "</" + name + ">")
        outline.push({ kind: "list", ordered: block.ordered, items: block.items.map(bare) })
        shape.push({ kind: name, items: block.items.map(item => item.runs) })
      } else {
        const row = (cells, cell) => "<tr>" + cells.map(content => tag(cell, content)).join("") + "</tr>"
        parts.push("<table>" + (block.header ? "<thead>" + row(block.header, "th") + "</thead>" : "") + "<tbody>" + block.rows.map(cells => row(cells, "td")).join("") + "</tbody></table>")
        outline.push({ kind: "table", header: block.header ? block.header.map(bare) : null, rows: block.rows.map(cells => cells.map(bare)) })
        shape.push({ kind: "table", rows: (block.header ? [{ header: true, cells: block.header.map(cell => cell.runs) }] : []).concat(block.rows.map(cells => ({ header: false, cells: cells.map(cell => cell.runs) }))) })
        counts.tables++
        counts.tableRows += block.rows.length + (block.header ? 1 : 0)
        for (const cells of (block.header ? [block.header] : []).concat(block.rows)) for (const cell of cells) counts.cellTexts.push(cell.text)
      }
    })
    return { page, ok: true, fields, html: parts.join(""), codeBlocks, outline, shape, counts }
  }

  // The transfer of the given pages; a page that fails does not stop the others.
  // `texts` maps the repository path of every wiki page to its text: the keys are the
  // page list, so a link to a page outside it is an error.
  function convertPages(texts) {
    const pages = new Set(Object.keys(texts))
    const names = new Map()
    for (const page of pages) {
      const name = slugOf(page).toLowerCase()
      names.set(name, (names.get(name) || []).concat(page))
    }
    return Array.from(pages, page => {
      try {
        const dir = SETTINGS.docsDir + "/"
        const segments = page.startsWith(dir) ? page.slice(dir.length).split("/") : []
        const plainPath = page.endsWith(".md") && slugOf(page) !== "" && segments.every(segment => /^[A-Za-z0-9._-]+$/.test(segment) && segment !== "." && segment !== "..")
        if (segments.length === 0 || !plainPath) throw new Error(page + ": a wiki page is a .md file in " + dir + " with only letters, digits, . _ - in its folder and file names")
        if (slugOf(page).toLowerCase() === "readme" && page !== dir + "README.md") throw new Error(page + ": only " + dir + "README.md may be named README; it is the start page")
        const same = names.get(slugOf(page).toLowerCase())
        if (same.length > 1) throw new Error(page + ": file name is shared by " + same.join(", ") + "; the site address is the file name")
        if (typeof texts[page] !== "string") throw new Error(page + ": page text is missing")
        return convertPage(page, texts[page], pages)
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        return { page, ok: false, error: message.startsWith(page + ":") ? message : page + ": " + message }
      }
    })
  }

  // ---- Fingerprint of the function's own text ----
  function utf8(text) {
    // Own encoder: the program reads no outside names but the Framer API, the network and crypto.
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

  // ---- The record as Framer reads it back ----
  // The Code Block component of Framer, the same in every project.
  const CODE_BLOCK = "pVk4QsoHxASnVtUBp6jr"
  // A work record is a rehearsal draft or the copy made before a replacement. Its address
  // ends with the time it was made, in milliseconds; Framer may add -2 to a taken address.
  const WORK_ADDRESS = /^wiki-sync-(draft|copy)-(.+)-(\d{10,})(?:-\d{1,3})?$/
  const COPY_TITLE = /^wiki-sync copy \d+ /
  const FRESH = 600000
  // The live site: rounds of reading the pages that came without their text, and the pause between them.
  const LIVE_ROUNDS = 9
  const LIVE_PAUSE = 10000
  const OTHER_RUN = chars([1080, 1076, 1105, 1090, 32, 1076, 1088, 1091, 1075, 1086, 1081, 32, 1079, 1072, 1087, 1091, 1089, 1082])

  function siteRuns(block) {
    const out = []
    // Framer keeps an empty table cell as a paragraph with a line break and no text.
    if ((block.children || []).length === 1 && block.children[0].type === "TextLineBreak") return out
    for (const run of block.children || []) {
      if (run.type !== "TextRun" || run.italic === true) out.push({ odd: run.type === "TextRun" ? "italic" : String(run.type) })
      else addRun(out, String(run.text), run.bold === true, run.inlineCode === true, run.link ? String(run.link.href) : "")
    }
    return out
  }

  // A list item and a table cell hold one paragraph; an empty cell holds none.
  function siteInner(node) {
    const blocks = node.children || []
    if (blocks.length === 0) return []
    if (blocks.length > 1 || blocks[0].type !== "TextBlock" || blocks[0].tag !== "p") return [{ odd: "blocks" }]
    return siteRuns(blocks[0])
  }

  function siteShape(body) {
    return (Array.isArray(body) ? body : []).map(node => {
      const children = node.children || []
      if (node.type === "TextBlock") return { kind: String(node.tag), runs: siteRuns(node) }
      if (node.type === "TextBulletList" || node.type === "TextNumberedList") return { kind: node.type === "TextBulletList" ? "ul" : "ol", items: children.map(siteInner) }
      if (node.type === "TextTable") {
        return { kind: "table", rows: children.map(row => {
          const cells = row.children || []
          const heads = cells.filter(cell => cell.cellType === "header").length
          return { header: heads === 0 ? false : heads === cells.length ? true : "mixed", cells: cells.map(siteInner) }
        }) }
      }
      if (node.type === "TextComponentInstance" && node.component === CODE_BLOCK) return { kind: "code", language: node["$control__language"], code: node["$control__code"] }
      return { kind: "other " + String(node.type) }
    })
  }

  // The first place where two values differ, as a path; "" when they are the same.
  function differs(a, b, at) {
    if (a === b) return ""
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return at
    if (Array.isArray(a)) {
      for (let i = 0; i < a.length || i < b.length; i++) {
        const found = differs(a[i], b[i], at + "/" + i)
        if (found) return found
      }
      return ""
    }
    for (const key of Object.keys(a).concat(Object.keys(b))) {
      const found = differs(a[key], b[key], at + "/" + key)
      if (found) return found
    }
    return ""
  }

  // ---- The live site ----
  // A published page as a visitor gets it: the text field of the record is the layer
  // named Body. The page is read up to the end of that layer; a page without it (Framer
  // first answers with an empty shell after a publication) reads as null. The counts are
  // the ones the transfer gives for the file: headings, tables, table rows, code blocks,
  // the first paragraph, the texts of the cells and of the code blocks.
  const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: String.fromCharCode(160) }
  function decode(text) {
    return text.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, code) => {
      if (code[0] === "#") return String.fromCodePoint(code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : Number(code.slice(1)))
      return NAMED[code] !== undefined ? NAMED[code] : whole
    })
  }

  function liveShape(html) {
    const at = html.indexOf('data-framer-name="Body"')
    if (at < 0) return null
    const token = /<!--[\s\S]*?-->|<([/]?)([a-zA-Z][a-zA-Z0-9]*)(?:[\s/][^>]*)?>/g
    token.lastIndex = html.lastIndexOf("<", at)
    const shape = { headings: 0, tables: 0, tableRows: 0, codeBlocks: 0, firstParagraph: null, cellTexts: [], codeTexts: [] }
    const open = []
    const hidden = []
    let variant = null
    let depth = 0
    let capture = null
    let found
    // The text of a capture is gathered from the stretches between tags, so tags, comments,
    // styles and scripts never become part of it.
    let prev = token.lastIndex
    while ((found = token.exec(html)) !== null) {
      if (capture) capture.text += html.slice(prev, found.index)
      prev = token.lastIndex
      if (found[0].startsWith("<!--")) continue
      const closing = found[1] === "/"
      const name = found[2].toLowerCase()
      if (!closing && (name === "style" || name === "script")) {
        const close = html.indexOf("</" + name, token.lastIndex)
        const end = close < 0 ? -1 : html.indexOf(">", close)
        if (end < 0) return null
        // Past the closing tag as well: it closes nothing of the text.
        token.lastIndex = end + 1
        prev = token.lastIndex
        continue
      }
      if (name === "div") {
        if (closing) {
          hidden.pop()
          depth--
          if (depth === 0) return shape
          continue
        }
        depth++
        // Framer renders a code block once per breakpoint, each copy in an "ssr-variant"
        // wrapper; only the copies of the first breakpoint seen count, the rest is skipped.
        const wrapper = /\sclass="([^"]*)"/.exec(found[0])
        let skip = hidden.length > 0 && hidden[hidden.length - 1]
        if (wrapper && /(^|\s)ssr-variant(\s|$)/.test(wrapper[1])) {
          if (variant === null) variant = wrapper[1]
          if (wrapper[1] !== variant) skip = true
        }
        hidden.push(skip)
        continue
      }
      if (hidden.length > 0 && hidden[hidden.length - 1]) continue
      if (["br", "img", "hr", "input", "meta", "link", "wbr", "source"].includes(name)) continue
      if (!closing) {
        if (/^h[1-6]$/.test(name)) shape.headings++
        if (name === "table") shape.tables++
        if (name === "tr") shape.tableRows++
        if (name === "pre") shape.codeBlocks++
        const inside = open.some(tag => tag === "li" || tag === "td" || tag === "th")
        if (!capture && (name === "td" || name === "th" || name === "pre" || (name === "p" && shape.firstParagraph === null && !inside))) capture = { name, text: "", depth: open.length }
        open.push(name)
      } else {
        while (open.length > 0 && open[open.length - 1] !== name) open.pop()
        open.pop()
        if (capture && capture.name === name && open.length === capture.depth) {
          const text = decode(capture.text)
          if (name === "pre") shape.codeTexts.push(text)
          else if (name === "p") shape.firstParagraph = text
          else shape.cellTexts.push(text)
          capture = null
        }
      }
    }
    return null
  }

  // ---- The run ----
  const source = wikiSync.toString()
  const report = {
    program: "wiki-sync",
    hash: await sha256(source),
    length: source.length,
    branch: SETTINGS.branch,
    status: "",
    created: [],
    updated: [],
    deleted: [],
    restored: [],
    cleared: [],
    failures: [],
    published: false,
    liveCheck: null,
    liveUrl: null,
    writes: 0,
  }
  const fail = (page, reason) => { report.failures.push({ page, reason }) }
  const stop = (status, reason) => {
    report.status = status
    fail(null, reason)
    return report
  }

  if (testing !== undefined) {
    // The argument serves the repository tests only and never runs next to the real site.
    if (typeof api !== "undefined") return stop("test-argument-in-framer", "a test argument was passed where the Framer API is available; nothing was read or written")
    const plainObject = value => value !== null && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    const stand = plainObject(testing) && testing.mode === "run" && testing.api !== null && typeof testing.api === "object" && typeof testing.fetch === "function"
    if (!stand && (!plainObject(testing) || testing.mode !== "convert" || !plainObject(testing.pages))) return stop("unknown-test-argument", "the test argument must be { mode: \"convert\", pages: { path: text } } or the stand-ins of a run")
    if (!stand) return { program: report.program, mode: "convert", hash: report.hash, pages: convertPages(testing.pages) }
  }
  // The run reaches Framer and the network through these two names only: the real ones,
  // or the stand-ins a repository test hands over.
  const framer = testing === undefined ? api : testing.api
  const net = testing === undefined ? fetch : testing.fetch
  const pause = testing === undefined ? ms => new Promise(done => setTimeout(done, ms)) : typeof testing.pause === "function" ? testing.pause : () => Promise.resolve()
  if (!framer || typeof net !== "function") return stop("no-framer", "the Framer API or the network is not available here; nothing was read or written")

  const RAW = "https://raw.githubusercontent.com/" + SETTINGS.repo + "/" + SETTINGS.branch + "/"
  const TREE = "https://api.github.com/repos/" + SETTINGS.repo + "/git/trees/" + SETTINGS.branch + "?recursive=1"
  const LIST = SETTINGS.docsDir + "/sources.lock.json"

  const READ_PAUSES = [2000, 5000]
  async function readRetry(step) {
    for (let attempt = 0; ; attempt++) {
      try {
        const value = await step()
        if (value !== null) return value
      } catch (error) {
        // Retry below.
      }
      if (attempt >= READ_PAUSES.length) return null
      await pause(READ_PAUSES[attempt])
    }
  }

  // A text of the settings branch, or null: Framer shows every failed answer as not ok.
  async function readText(path) {
    return readRetry(async () => {
      const answer = await net(RAW + path)
      if (!answer || answer.ok !== true) return null
      const text = await answer.text()
      return typeof text === "string" ? text : null
    })
  }

  // 1. Integrity. Before anything else the function compares its own fingerprint with
  // the one recorded in the settings branch. No match: no page is read, nothing is written.
  const recorded = await readText("scripts/wiki-sync/program.sha256")
  if (recorded === null) return stop("hash-unreadable", "the recorded fingerprint was not read from " + RAW + "scripts/wiki-sync/program.sha256; nothing was written")
  if (recorded.trim() !== report.hash) return stop("hash-mismatch", "the fingerprint of this text is " + report.hash + " and the settings branch records " + recorded.trim().slice(0, 64) + "; nothing was written")

  try {
    // 2. The page list. Unread, unparsed or empty: the run stops before the first write.
    const listText = await readText(LIST)
    let pages = null
    try {
      const list = JSON.parse(listText === null ? "" : listText)
      if (list && typeof list.pages === "object" && list.pages !== null && !Array.isArray(list.pages)) pages = Object.keys(list.pages)
    } catch (error) {
      pages = null
    }
    if (pages === null || pages.length === 0) return stop("list-unreadable", "the page list " + LIST + " was not read, was not understood or is empty; nothing was written")

    // 3. The page texts and their transfer. A page that was not read or not carried is
    // a failure of that page: its record stays as it is.
    const read = await Promise.all(pages.map(page => readText(page)))
    const texts = {}
    pages.forEach((page, at) => { texts[page] = read[at] })
    const carried = convertPages(texts)
    const wanted = []
    const failed = new Map()
    for (const entry of carried) {
      const before = report.failures.length
      if (texts[entry.page] === null) fail(entry.page, "the page text was not read from GitHub; its record is not touched")
      else if (!entry.ok) fail(entry.page, entry.error)
      else if (WORK_ADDRESS.test(entry.fields.slug.toLowerCase())) fail(entry.page, "the file name is the address of a work record of this program")
      else wanted.push(entry)
      if (report.failures.length > before) failed.set(slugOf(entry.page).toLowerCase(), report.failures[before])
    }
    // The site shows the record with the order 0 as the start page and keeps it out of
    // the menu, so the order 0 belongs to the start page and to no other page.
    const home = SETTINGS.docsDir + "/README.md"
    for (const entry of wanted) {
      if (entry.page === home && entry.fields.order !== 0) return stop("start-page-order", entry.page + ": the start page must have the order 0 and has " + entry.fields.order + "; nothing was written")
      if (entry.page !== home && entry.fields.order === 0) return stop("start-page-order", entry.page + ": the order 0 belongs to the start page " + home + " alone; nothing was written")
    }
    // Pages go in reading order: the site links each record to the one added before and
    // after it, so new records are added in the order of the pages, not of the list.
    wanted.sort((a, b) => a.fields.order - b.fields.order || (a.page < b.page ? -1 : a.page > b.page ? 1 : 0))

    // 4. The site: the collection by name, its fields by name, the publishing state.
    const tree = framer.tree
    const named = tree.getNodesOfTypes("CollectionNode").filter(node => node.name === SETTINGS.collection)
    if (named.length !== 1) return stop("site-unreadable", "the project has " + named.length + " collections named " + SETTINGS.collection + "; nothing was written")
    const collection = named[0]
    const variables = collection.variables || []
    const variable = (name, type) => variables.find(entry => entry.type === type && (type === "slug" || entry.name === name))
    const V = { title: variable("Title", "string"), slug: variable("Slug", "slug"), section: variable("Section", "enum"), order: variable("Order", "number"), summary: variable("Summary", "string"), tagline: variable("Tagline", "string"), body: variable("Body", "richtext") }
    const missing = Object.keys(V).filter(name => !V[name] || (name === "body" && V.body.contentType !== "html"))
    if (missing.length > 0) return stop("site-unreadable", "the collection " + SETTINGS.collection + " lacks the fields: " + missing.join(", ") + " (the text field must hold HTML); nothing was written")
    const K = {}
    for (const name of Object.keys(V)) K[name] = "$control__" + V[name].id
    const state = await framer.publishing.status()
    if (state.status !== "ready" || state.target !== "production") return stop("site-unreadable", "publishing is " + state.status + " with the target " + state.target + "; the run needs it ready for production; nothing was written")
    report.liveUrl = state.urls && typeof state.urls.production === "string" ? state.urls.production : null

    const string = value => typeof value === "string" ? value : ""
    const records = () => tree.getDescendantsOfTypes(collection, "CollectionItemNode")
    const addressOf = node => string(node[K.slug])
    const find = address => records().find(node => addressOf(node) === address) || null
    const workOf = node => {
      const found = WORK_ADDRESS.exec(addressOf(node))
      return found ? { id: node.id, kind: found[1], address: found[2], time: Number(found[3]), title: string(node[K.title]) } : null
    }
    const workRecords = () => records().map(workOf).filter(work => work !== null)
    const normal = node => ({ title: string(node[K.title]), slug: addressOf(node), section: string(node[K.section]), order: typeof node[K.order] === "number" ? node[K.order] : 0, summary: string(node[K.summary]), tagline: string(node[K.tagline]), draft: node.draft === true, body: siteShape(node[K.body]) })
    // What Framer reads back for a record, or null when the record is gone.
    const readBack = async id => {
      const node = tree.get(id) ? await tree.serialize(id, { depth: 8 }) : null
      return node ? normal(node) : null
    }

    // The copy Framer makes of the record "<title>" at "<address>" is a draft "<title> Copy"
    // at "<address>-copy", the next one "<title> Copy 2" at "<address>-copy-2". Such a
    // draft next to the record of a listed page was left by a run that died before it
    // gave the copy its work name. It is a work record too, though it carries no time.
    // Anything else at such an address is an ordinary record.
    const listed = new Set(pages.map(page => slugOf(page).toLowerCase()))
    const strayOf = node => {
      const found = node.draft === true ? /^(.+)-copy(?:-(\d+))?$/.exec(addressOf(node)) : null
      const origin = found && !listed.has(addressOf(node)) && listed.has(found[1]) ? find(found[1]) : null
      return origin && string(node[K.title]) === string(origin[K.title]) + " Copy" + (found[2] ? " " + found[2] : "") ? { id: node.id, kind: "unnamed copy", address: found[1], own: addressOf(node) } : null
    }
    const strays = () => records().map(strayOf).filter(stray => stray !== null)

    // Other run. A work record stamped less than ten minutes from now, before or after,
    // that this run did not make means another run is at work or broke off a moment ago:
    // stop before the first write. Anything further away is a leftover.
    const started = Date.now()
    const young = workRecords().filter(work => started - work.time < FRESH && work.time - started < FRESH)
    if (young.length > 0) return stop("other-run", OTHER_RUN)

    // ---- Writes: every call that changes the project goes through here ----
    let serial = 0
    const write = (action, a, b, c) => {
      report.writes++
      return action === "insert" ? tree.insert(a, b, c) : action === "patch" ? tree.patch(a, b) : action === "duplicate" ? tree.duplicate(a, b) : tree.remove(a)
    }
    const stamp = () => "wiki-sync-" + Date.now() + "-" + (serial++)
    const cases = V.section.cases || []
    // The record a page asks for, in the form Framer reads back.
    const wish = entry => {
      const section = entry.fields.section ? cases.find(one => one.name === entry.fields.section) : null
      return { title: entry.fields.title, slug: entry.fields.slug.toLowerCase(), section: section ? section.id : "", order: entry.fields.order, summary: entry.fields.summary, tagline: entry.fields.tagline, draft: false, body: entry.shape }
    }
    const values = (want, html) => {
      const attrs = {}
      attrs[K.title] = want.title
      attrs[K.slug] = want.slug
      attrs[K.order] = want.order
      attrs[K.summary] = want.summary
      attrs[K.tagline] = want.tagline
      attrs[K.body] = html
      return attrs
    }
    const addCode = (id, entry) => {
      for (const block of entry.codeBlocks) write("insert", "TextComponentInstance", stamp(), { parent: id + "/" + V.body.id, index: block.index, component: CODE_BLOCK, "$control__code": block.code, "$control__language": block.language })
    }
    const errorText = error => String(error && error.message ? error.message : error)
    // Set when a page is left in a state that must not reach the visitors: nothing is published.
    let held = false
    // The rehearsal record of a page: a draft under a work name, with the page in it.
    const rehearse = (entry, trial) => {
      const attrs = values(trial, entry.html)
      attrs.parent = collection.id
      if (trial.section) attrs[K.section] = trial.section
      attrs.draft = true
      return write("insert", "CollectionItemNode", stamp(), attrs).id
    }
    // A record returned from its copy is named once, and so is the page that failed before it.
    const restore = address => {
      if (report.restored.includes(address)) return
      report.restored.push(address)
      const lost = failed.get(address)
      if (lost) lost.reason = lost.reason.replace("; its record is not touched", "") + "; its record was returned from the copy a broken run left"
    }
    // Takes away a rehearsal record or a copy this run made. One that stays holds the
    // publication: as a work record, or by the hold of this run when it does not look like one.
    const takeBack = (page, id, what) => {
      try {
        if (id && tree.get(id)) write("remove", id)
      } catch (error) {
        const node = tree.get(id)
        if (node && !workOf(node) && !strayOf(node)) held = true
        fail(page, what + " was not removed: " + errorText(error) + "; nothing is published")
      }
    }
    // A replacement that failed: the spoiled record goes and the copy becomes the real
    // record with its former title and address. The spoiled record is removed only while
    // the copy is there to take its place. This never throws: whatever breaks is told in
    // the failure of the page, after the reason that led here.
    const giveBack = async (page, job, why) => {
      const slug = job.snapshot.slug
      let note = ""
      let named = false
      let checked = "unknown"
      try {
        const holder = find(slug)
        if (!tree.get(job.copy)) {
          note = "; the copy is gone"
          if (holder && holder.id === job.real) {
            held = true
            note += " and the record keeps what the failed write left; nothing is published"
          }
        } else if (holder && holder.id === job.copy) {
          note = "; another run has already returned the record from this copy"
        } else if (holder && holder.id !== job.real) {
          write("remove", job.copy)
          note = "; another record holds the address now, the copy was removed"
        } else {
          if (holder) write("remove", job.real)
          const former = { draft: job.snapshot.draft }
          former[K.title] = job.snapshot.title
          former[K.slug] = job.snapshot.slug
          write("patch", job.copy, former)
          named = true
          checked = differs(await readBack(job.copy), job.snapshot, "record")
          note = "; the record was returned from its copy"
          if (checked !== "") {
            held = true
            note = "; the returned copy differs from the record before the replacement at " + checked + "; nothing is published"
          }
        }
      } catch (error) {
        note = (named ? "; the record was returned from its copy and its check broke off: " : "; the return from the copy broke off: ") + errorText(error)
        if (named) held = true
      }
      let now = null
      try {
        now = find(slug)
      } catch (error) {
        now = null
      }
      if (named && now && now.id === job.copy && (checked === "" || checked === "unknown")) restore(slug)
      if (now && named && checked === "unknown") note += "; nothing is published"
      if (!now) {
        held = true
        note += "; the page has no record now; nothing is published"
      }
      fail(page, why + note)
    }

    // 5. Leftovers. Every work record seen here is older than ten minutes: a run broke
    // off. A draft is removed. A copy means a replacement did not finish: when the real
    // record already holds the page the copy goes, otherwise the copy becomes the real
    // record again with its former title and address.
    const wishes = new Map()
    for (const entry of wanted) wishes.set(entry.fields.slug.toLowerCase(), entry)
    const stale = workRecords().sort((one, two) => two.time - one.time)
    for (const seen of stale) {
      let returned = false
      try {
        // Another run may have been here since the list was read: look again every time.
        const node = tree.get(seen.id)
        const work = node ? workOf(node) : null
        if (!work) continue
        if (work.kind === "draft") { write("remove", work.id); continue }
        const first = find(work.address)
        const entry = wishes.get(work.address)
        const equal = first && entry ? differs(await readBack(first.id), wish(entry), "record") === "" : false
        // The read took time. Go on only when the copy and the record are still what they were.
        const again = tree.get(work.id)
        if (!again || !workOf(again)) continue
        const real = find(work.address)
        if ((real ? real.id : "") !== (first ? first.id : "") || (real && real.id === work.id)) continue
        if (real && equal) { write("remove", work.id); continue }
        if (real) write("remove", real.id)
        const title = work.title.replace(COPY_TITLE, "")
        const attrs = { draft: false }
        attrs[K.title] = title
        attrs[K.slug] = work.address
        write("patch", work.id, attrs)
        returned = true
        const back = await readBack(work.id)
        if (back && back.title === title && back.slug === work.address && !back.draft) {
          restore(work.address)
        } else {
          held = true
          fail(null, "record " + work.address + ": the copy left by a broken run did not become the real record again; nothing is published")
        }
      } catch (error) {
        if (returned) {
          held = true
          let now = null
          try { now = find(seen.address) } catch (again) { now = null }
          if (now && now.id === seen.id) restore(seen.address)
          fail(null, "record " + seen.address + ": the copy left by a broken run was put in place and its check broke off: " + errorText(error) + "; nothing is published")
        } else fail(null, "record " + seen.address + ": the " + seen.kind + " left by a broken run was not cleared: " + errorText(error))
      }
    }
    for (const stray of strays()) {
      try {
        write("remove", stray.id)
        report.cleared.push(stray.own)
      } catch (error) {
        fail(null, "record " + stray.address + ": the unnamed copy left by a broken run was not cleared: " + errorText(error))
      }
    }

    // 6. Page by page. Equal to the site: the record is not touched. Different: a
    // rehearsal on a draft record first, then the real record.
    for (const entry of wanted) {
      const page = entry.page
      const job = { phase: "", real: null, copy: null, snapshot: null }
      let trialId = null
      try {
        const want = wish(entry)
        if (entry.fields.section && want.section === "") { fail(page, "section " + entry.fields.section + " is not among the values of the Section field of the site; the record is not touched"); continue }
        const seen = find(want.slug)
        if (seen && differs(await readBack(seen.id), want, "record") === "") continue

        // Rehearsal: the page on a draft record under a work name, read back and compared.
        const trial = { title: "wiki-sync draft " + Date.now() + " " + want.title, slug: "wiki-sync-draft-" + want.slug + "-" + Date.now(), section: want.section, order: want.order, summary: want.summary, tagline: want.tagline, draft: true, body: want.body }
        trialId = rehearse(entry, trial)
        addCode(trialId, entry)
        const rehearsed = await readBack(trialId)
        const trialAt = rehearsed === null ? "record" : differs({ section: rehearsed.section, order: rehearsed.order, summary: rehearsed.summary, tagline: rehearsed.tagline, draft: rehearsed.draft, body: rehearsed.body }, { section: trial.section, order: trial.order, summary: trial.summary, tagline: trial.tagline, draft: true, body: trial.body }, "record")
        if (trialAt !== "") {
          if (tree.get(trialId)) write("remove", trialId)
          fail(page, "the rehearsal on a draft record differs from the page at " + trialAt + "; the real record is not touched")
          continue
        }

        const real = find(want.slug)
        if (!real) {
          // A new page: the checked rehearsal record becomes the real one in one write,
          // so no record stands at a real address before it was checked.
          const name = { draft: false }
          name[K.title] = want.title
          name[K.slug] = want.slug
          write("patch", trialId, name)
          const at = differs(await readBack(trialId), want, "record")
          if (at === "") { report.created.push(page); continue }
          if (tree.get(trialId)) write("remove", trialId)
          fail(page, "the new record differs from the page at " + at + "; it was removed")
          continue
        }
        if (tree.get(trialId)) write("remove", trialId)

        // Replacement: a snapshot, a copy, the new text, the check.
        const snapshot = normal(tree.get(real.id))
        if (differs(snapshot, want, "record") === "") continue
        job.real = real.id
        job.snapshot = snapshot
        job.phase = "copying"
        const copy = write("duplicate", real.id, stamp())
        job.copy = copy.id
        // The copy is compared before it gets its work name: one that differs never
        // carries the name by which a later run would put it back over the record.
        const copied = normal(tree.get(copy.id))
        const copyAt = differs({ section: copied.section, order: copied.order, summary: copied.summary, tagline: copied.tagline, body: copied.body }, { section: snapshot.section, order: snapshot.order, summary: snapshot.summary, tagline: snapshot.tagline, body: snapshot.body }, "record")
        if (copyAt !== "") {
          write("remove", copy.id)
          fail(page, "the copy made before the replacement differs from the record at " + copyAt + "; the real record is not touched")
          continue
        }
        const mark = {}
        mark[K.title] = "wiki-sync copy " + Date.now() + " " + snapshot.title
        mark[K.slug] = "wiki-sync-copy-" + snapshot.slug + "-" + Date.now()
        write("patch", copy.id, mark)
        if (!WORK_ADDRESS.test(addressOf(tree.get(copy.id)))) {
          write("remove", copy.id)
          fail(page, "the copy made before the replacement did not get its work name; the real record is not touched")
          continue
        }
        job.phase = "replacing"
        const forced = SETTINGS.failReplaceOf === page
        const attrs = values(want, forced ? "<p>wiki-sync forced failure of the replacement</p>" : entry.html)
        attrs[K.section] = want.section || null
        attrs.draft = false
        write("patch", real.id, attrs)
        if (!forced) addCode(real.id, entry)
        const at = differs(await readBack(real.id), want, "record")
        if (at === "") {
          job.phase = "done"
          report.updated.push(page)
          if (tree.get(copy.id)) write("remove", copy.id)
          continue
        }
        await giveBack(page, job, "the replacement differs from the page at " + at)
      } catch (error) {
        // A write that broke off leaves nothing of this page half done: a replacement
        // goes back to its copy at once, a rehearsal record or a copy just made is taken
        // away. A new record that got its name and could not be checked holds the publication.
        const why = "the write broke off: " + errorText(error)
        if (job.phase === "replacing") await giveBack(page, job, why)
        else {
          fail(page, why)
          const trial = trialId ? tree.get(trialId) : null
          if (trial && workOf(trial)) takeBack(page, trialId, "the rehearsal record")
          else if (trial) {
            held = true
            fail(page, "the new record got its name and its check broke off; nothing is published")
          }
          if (job.phase === "copying") takeBack(page, job.copy, "the copy this run made")
        }
      }
    }

    // 7. Deletion. A record without a page in the list goes only after GitHub confirms
    // that the branch has no such file. The file list is asked for only when needed.
    // A record without an address cannot be told from a page that is gone: while there is
    // one, it is named and nothing is deleted.
    const nameless = records().filter(node => addressOf(node) === "")
    for (const node of nameless) fail(null, "record " + node.id + " (" + string(node[K.title]) + ") has no address; it stays and no record is deleted in this run")
    const extra = nameless.length > 0 ? [] : records().filter(node => !workOf(node) && !strayOf(node) && !listed.has(addressOf(node)))
    if (extra.length > 0) {
      const files = await readRetry(async () => {
        const answer = await net(TREE)
        const body = answer && answer.ok === true ? await answer.json() : null
        return body && body.truncated === false && Array.isArray(body.tree) && body.tree.some(file => file.path === LIST) ? body.tree.map(file => String(file.path)) : null
      })
      for (const node of extra) {
        const address = addressOf(node)
        if (files === null) { fail(null, "record " + address + ": it has no page in the list, and the file list of the branch was not received whole from GitHub; the record stays"); continue }
        const file = files.find(path => path.startsWith(SETTINGS.docsDir + "/") && path.toLowerCase().endsWith("/" + address + ".md"))
        if (file) { fail(null, "record " + address + ": it has no page in the list, but the branch has the file " + file + "; the record stays"); continue }
        try {
          if (!tree.get(node.id)) continue
          write("remove", node.id)
          report.deleted.push(address)
        } catch (error) {
          fail(null, "record " + address + ": the removal broke off: " + errorText(error))
        }
      }
    }

    // 8. Publication. A work record that is still in the collection holds it back.
    const left = workRecords().concat(strays())
    if (left.length > 0) fail(null, "work records are left in the collection: " + left.map(work => work.kind + " of " + work.address).join(", ") + "; nothing is published")
    const after = await framer.publishing.status()
    // The answer took time: another run may have made a work record since. Look again.
    const late = left.length === 0 ? workRecords().concat(strays()) : []
    if (late.length > 0) fail(null, "work records appeared in the collection before the publication: " + late.map(work => work.kind + " of " + work.address).join(", ") + "; nothing is published")
    const changed = report.created.length + report.updated.length + report.deleted.length + report.restored.length + report.cleared.length > 0
    // A publication that failed is not tried again in this run.
    let free = left.length === 0 && late.length === 0 && !held
    const publish = async () => {
      try {
        await framer.publishing.publish()
        report.published = true
        return true
      } catch (error) {
        fail(null, "publication failed: " + errorText(error))
        free = false
        return false
      }
    }
    if (free && (changed || after.changesCount !== 0)) await publish()

    // 9. The live site. Every page carried in this run is read from the published site and
    // compared with its file; a record removed in this run must be gone from the menu of the
    // start page. A difference while the publication is free: publish once more and look
    // again. A difference that stays is a failure. When the publication is held, what the
    // site shows is only named in the report: the run has failed already.
    const checked = wanted.filter(entry => !report.failures.some(failure => failure.page === entry.page))
    const look = async () => {
      const differences = []
      const menu = []
      if (report.liveUrl === null) {
        differences.push({ page: null, reason: "the address of the live site is unknown" })
        return { differences, menu }
      }
      const base = report.liveUrl.replace(/[/]+$/, "") + "/"
      const addressOfPage = entry => (entry.page === home ? "" : "wiki/" + entry.fields.slug.toLowerCase())
      const want = entry => {
        const counts = entry.counts
        return { headings: counts.headings, tables: counts.tables, tableRows: counts.tableRows, codeBlocks: counts.codeBlocks, firstParagraph: counts.firstParagraph, cellTexts: counts.cellTexts, codeTexts: counts.codeTexts }
      }
      const linked = html => report.deleted.filter(address => html.includes("wiki/" + address + '"'))
      const targets = checked.map(entry => ({ entry, menu: entry.page === home && report.deleted.length > 0, address: addressOfPage(entry), html: null, shape: null }))
      if (report.deleted.length > 0 && !targets.some(target => target.address === "")) targets.push({ entry: null, menu: true, address: "", html: null, shape: null })
      // Settled: the page came with its text, matches its file and, for the start page after a
      // removal, no longer links to the removed records. Right after a publication Framer serves
      // an empty shell or the page of the publication before for a few seconds, so a page that
      // is not settled is read again in the next round.
      const settled = target => target.shape !== null && (!target.entry || differs(target.shape, want(target.entry), "page") === "") && (!target.menu || linked(target.html).length === 0)
      for (let round = 0; round < LIVE_ROUNDS; round++) {
        const waiting = targets.filter(target => !settled(target))
        if (waiting.length === 0) break
        if (round > 0) await pause(LIVE_PAUSE)
        await Promise.all(waiting.map(async target => {
          try {
            const answer = await net(base + target.address + "?wiki-sync=" + Date.now() + "-" + round)
            const html = answer && answer.ok === true ? await answer.text() : null
            const shape = typeof html === "string" ? liveShape(html) : null
            // An answer without the text layer does not replace a full page read before.
            if (shape !== null || target.shape === null) { target.html = html; target.shape = shape }
          } catch (error) {
            // A refused request leaves what was read before.
          }
        }))
      }
      for (const target of targets) {
        if (!target.entry) continue
        if (target.shape === null) { differences.push({ page: target.entry.page, reason: "the page did not open with its text" }); continue }
        const at = differs(target.shape, want(target.entry), "page")
        if (at !== "") differences.push({ page: target.entry.page, reason: "the text differs from the file at " + at })
      }
      if (report.deleted.length > 0) {
        const start = targets.find(target => target.address === "")
        if (!start.shape) differences.push({ page: null, reason: "the start page did not open, so the menu was not checked" })
        else for (const address of linked(start.html)) menu.push(address)
      }
      return { differences, menu }
    }
    let seen = await look()
    let again = false
    if (free && (seen.differences.length > 0 || seen.menu.length > 0) && report.liveUrl !== null) {
      if (await publish()) {
        again = true
        seen = await look()
      }
    }
    report.liveCheck = { pages: checked.length, matched: report.liveUrl === null ? 0 : checked.length - seen.differences.filter(one => one.page !== null).length, differences: seen.differences, stillInMenu: seen.menu, republished: again }
    if (free) {
      const after = again ? " after one more publication" : ""
      for (const one of seen.differences) fail(one.page, one.page === null ? "the live site was not checked" + after + ": " + one.reason : "the live page: " + one.reason + after)
      for (const address of seen.menu) fail(null, "record " + address + ": the start page still links to it after its removal" + (again ? " and one more publication" : ""))
    }
    report.status = report.failures.length > 0 ? "failures" : changed ? "updated" : "up-to-date"
    return report
  } catch (error) {
    report.status = "failures"
    fail(null, "the run broke off: " + String(error && error.message ? error.message : error))
    return report
  }
})()
