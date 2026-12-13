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
  // This part holds the transfer of one page: the text of a wiki page from docs/ becomes
  // the fields of a site record, the record text as HTML, the code blocks as separate
  // elements and the data the later comparison with the site needs.
  // The transfer reads a fixed markup set and nothing else. Whatever is outside the set
  // is an error that names the page and the line, never a guess. The samples of both
  // kinds live in scripts/fixtures/wiki-markup/ and the page check reads the same list.
  // The text stays plain ASCII: that is the delivery the probe has proven.

  // Fence language -> the language value of the Code Block component of the site.
  const LANGUAGES = { sh: "Shell", bash: "Shell", shell: "Shell" }
  // The values of the Section field of the collection, in Russian, written with escapes.
  const SECTIONS = ["\u041d\u0430\u0447\u0430\u043b\u043e", "\u042d\u0442\u0430\u043f\u044b", "\u0423\u0441\u0442\u0440\u043e\u0439\u0441\u0442\u0432\u043e", "\u0421\u043f\u0440\u0430\u0432\u043a\u0430"]
  const HEAD_KEYS = ["title", "section", "order", "summary", "sources"]
  const COUNT_MARK = /<!--\s*count:([a-z-]+)\s*-->(\d+)<!--\s*\/count\s*-->/g
  const COUNT_MARK_AT = /^<!--\s*count:([a-z-]+)\s*-->(\d+)<!--\s*\/count\s*-->/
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
    if (/^https:\/\//.test(href)) return href
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href) || href.startsWith("//")) fail("link " + href + " must be relative or start with https://")
    if (href.startsWith("#")) fail("link " + href + " points to a section of this page; the site has no section addresses")
    if (href.startsWith("/")) fail("link " + href + " must be relative to the page")
    const cut = href.indexOf("#")
    const rel = cut < 0 ? href : href.slice(0, cut)
    const anchor = cut < 0 ? null : href.slice(cut + 1)
    if (!/^[A-Za-z0-9._\/-]+$/.test(rel)) fail("link " + href + " has characters outside letters, digits, . _ - and / in its path")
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
      return target === SETTINGS.docsDir + "/README.md" ? "/" : "/wiki/" + slugOf(target)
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
        if (/^<[A-Za-z\/!?]/.test(rest)) fail("HTML outside code; only the count mark <!-- count:name -->N<!-- /count --> is allowed")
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

  function piece(src, ctx, fail) {
    const nodes = inline(src, ctx, fail)
    return { text: visible(nodes), marks: marks(nodes, []), html: html(nodes) }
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
    const fields = { title: plain("title"), slug: slugOf(page), section: home ? "" : head.section, order: Number(head.order), summary: plain("summary") }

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
      const element = /<!--|<\/?[A-Za-z][^<>]*>/.exec(joined)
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
        blocks.push({ kind: "paragraph", content: { text: read.map(line => line.text).join(" "), marks: read.flatMap(line => line.marks), html: read.map(line => line.html).join(" ") } })
      }
    }

    // One parse feeds everything: the record text, the code blocks, the outline and the counts.
    const bare = content => ({ text: content.text, marks: content.marks })
    const tag = (name, content) => "<" + name + ">" + content.html + "</" + name + ">"
    const parts = []
    const codeBlocks = []
    const outline = []
    const counts = { headings: 0, tables: 0, tableRows: 0, codeBlocks: 0, firstParagraph: null, cellTexts: [], codeTexts: [] }
    blocks.forEach((block, position) => {
      if (block.kind === "code") {
        codeBlocks.push({ index: position, language: block.language, code: block.code })
        outline.push({ kind: "code", language: block.language, code: block.code })
        counts.codeBlocks++
        counts.codeTexts.push(block.code)
      } else if (block.kind === "heading") {
        parts.push(tag("h" + block.level, block.content))
        outline.push({ kind: "heading", level: block.level, text: block.content.text, marks: block.content.marks })
        counts.headings++
      } else if (block.kind === "paragraph") {
        parts.push(tag("p", block.content))
        outline.push({ kind: "paragraph", text: block.content.text, marks: block.content.marks })
        if (counts.firstParagraph === null) counts.firstParagraph = block.content.text
      } else if (block.kind === "list") {
        const name = block.ordered ? "ol" : "ul"
        parts.push("<" + name + ">" + block.items.map(item => "<li>" + tag("p", item) + "</li>").join("") + "</" + name + ">")
        outline.push({ kind: "list", ordered: block.ordered, items: block.items.map(bare) })
      } else {
        const row = (cells, cell) => "<tr>" + cells.map(content => tag(cell, content)).join("") + "</tr>"
        parts.push("<table>" + (block.header ? "<thead>" + row(block.header, "th") + "</thead>" : "") + "<tbody>" + block.rows.map(cells => row(cells, "td")).join("") + "</tbody></table>")
        outline.push({ kind: "table", header: block.header ? block.header.map(bare) : null, rows: block.rows.map(cells => cells.map(bare)) })
        counts.tables++
        counts.tableRows += block.rows.length + (block.header ? 1 : 0)
        for (const cells of (block.header ? [block.header] : []).concat(block.rows)) for (const cell of cells) counts.cellTexts.push(cell.text)
      }
    })
    return { page, ok: true, fields, html: parts.join(""), codeBlocks, outline, counts }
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
    failures: [],
    published: false,
    liveCheck: null,
    liveUrl: null,
    writes: 0,
  }
  const stop = (status, reason) => {
    report.status = status
    report.failures.push({ page: null, reason })
    return report
  }

  if (testing !== undefined) {
    // The argument serves the repository tests only and never runs next to the real site.
    if (typeof api !== "undefined") return stop("test-argument-in-framer", "a test argument was passed where the Framer API is available; nothing was read or written")
    const plainObject = value => value !== null && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    if (!plainObject(testing) || testing.mode !== "convert" || !plainObject(testing.pages)) return stop("unknown-test-argument", "the test argument must be { mode: \"convert\", pages: { path: text } }")
    return { program: report.program, mode: "convert", hash: report.hash, pages: convertPages(testing.pages) }
  }

  // The comparison with the site is not connected yet: this run reads nothing from
  // GitHub or Framer and writes nothing. The reason is the Russian phrase the task
  // names, written with escapes to keep the text ASCII.
  return stop("reconcile-not-connected", "\u0441\u0432\u0435\u0440\u043a\u0430 \u0435\u0449\u0451 \u043d\u0435 \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0430")
})()
