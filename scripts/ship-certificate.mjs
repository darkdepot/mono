// Build Ship status report directly from the live PR snapshot; no manual certificate needed.
export function shipReportFromPr({ repo, number, url, issue = null, head, snapshot, targetVerification = null, preflight = null }) {
  const prUrl = url ?? (repo && number ? `https://github.com/${repo}/pull/${number}` : `#${number}`);
  const sha = head ?? snapshot?.head ?? null;
  const checks = (snapshot?.checks ?? []).filter(check => !sha || check.head === sha);
  const latest = new Map();
  for (const check of checks) {
    const name = check.name ?? check.context;
    const at = Date.parse(check.completedAt ?? check.startedAt ?? check.createdAt ?? '');
    const prev = latest.get(name);
    if (!prev || (Number.isFinite(at) && (!Number.isFinite(prev.at) || at >= prev.at)) || (!Number.isFinite(at) && !Number.isFinite(prev.at))) {
      latest.set(name, { check, at });
    }
  }
  const latestChecks = [...latest.values()].map(item => item.check);
  const passed = latestChecks.filter(c => c.__typename === 'StatusContext' ? c.state === 'SUCCESS' : c.status === 'COMPLETED' && c.conclusion === 'SUCCESS').length;
  const failed = latestChecks.filter(c => c.__typename === 'StatusContext' ? ['FAILURE', 'ERROR'].includes(c.state) : c.status === 'COMPLETED' && !['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(c.conclusion)).map(c => c.name ?? c.context);
  const pending = latestChecks.filter(c => c.__typename === 'StatusContext' ? ['PENDING', 'EXPECTED'].includes(c.state) : c.status !== 'COMPLETED').map(c => c.name ?? c.context);
  const unresolvedThreads = (snapshot?.threads ?? []).filter(thread => thread.isResolved !== true).length;
  const botComments = (snapshot?.botComments ?? []).length;
  const mergeState = snapshot?.mergeStateStatus ?? 'UNKNOWN';
  const mergeable = snapshot?.mergeable ?? 'UNKNOWN';
  const lines = [
    `PR: ${prUrl}`,
    ...(issue ? [`Задача: ${issue}`] : []),
    ...(sha ? [`Head SHA: ${sha}`] : []),
    `Проверки: ${passed} из ${latestChecks.length} прошли${failed.length ? `; упало: ${failed.join(', ')}` : ''}${pending.length ? `; идёт: ${pending.join(', ')}` : ''}`,
    `Слияние: ${mergeState} (${mergeable}); нерешённых обсуждений: ${unresolvedThreads}; комментариев ботов: ${botComments}`,
    ...(targetVerification ? [`Целевая проверка: exit=${targetVerification.exitCode}${targetVerification.command ? ` (${targetVerification.command})` : ''}`] : []),
    ...(preflight ? [`Preflight: ${preflight.path ?? preflight.runId ?? 'выполнен'}`] : []),
  ];
  return {
    repo: repo ?? null, pr: number ?? null, url: prUrl, issue, head: sha,
    checks: { total: latestChecks.length, passed, failed, pending },
    unresolvedThreads, botComments, mergeState, mergeable,
    targetVerification, preflight,
    summary: lines.join('\n'),
  };
}

// MONO-559: a Ship certificate copied from its Linear comment arrives folded: a human lead, the line
// `>>> **Для агента**`, a text fence holding the block, `>>>`. The core runs from the marker line to the
// closing fence; an unfolded certificate (the older form, or a report's core) comes back unchanged, and
// so does a record with more than one marker, which validateShipCertificate then refuses as ambiguous.
export function shipCertificateCore(certificate) {
  if (typeof certificate !== "string" || !certificate.split("\n").includes(">>> **Для агента**") ||
      certificate.split("mono-ship green certificate").length !== 2) return certificate;
  const lines = certificate.split("\n"), start = lines.findIndex(line => line.startsWith("mono-ship green certificate"));
  if (start < 0) return certificate;
  const end = lines.findIndex((line, index) => index > start && (/^`{3,}\s*$/.test(line) || line === ">>>"));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_REPO_URL_RE = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;
const SHA40_RE = /^[a-f0-9]{40}$/;
const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/i;
const PR_NUM_RE = /^#?([1-9][0-9]*)$/;

function parseRepoRef(raw, label = "invalid ship report repository") {
  if (typeof raw !== "string") throw new Error(label);
  const trimmed = raw.trim();
  const urlMatch = GITHUB_REPO_URL_RE.exec(trimmed);
  let slug = urlMatch ? urlMatch[1] : trimmed.replace(/\/+$/, "");
  if (/\.git$/i.test(slug)) slug = slug.slice(0, -4);
  if (!REPO_RE.test(slug)) throw new Error(label);
  const [owner, name] = slug.split("/");
  if (!owner || !name || owner === "." || owner === ".." || name === "." || name === "..") throw new Error(label);
  return { raw: trimmed, slug, key: slug.toLowerCase() };
}

function parsePrRef(raw, label = "green ship report requires a valid PR number") {
  const prNumbers = [];
  const repos = [];
  const addValue = val => {
    if (typeof val === "number") {
      if (!Number.isSafeInteger(val) || val < 1) throw new Error(label);
      prNumbers.push(val);
      return;
    }
    if (typeof val === "string") {
      const trimmed = val.trim();
      const numMatch = PR_NUM_RE.exec(trimmed);
      if (numMatch) {
        const pr = Number(numMatch[1]);
        if (!Number.isSafeInteger(pr) || pr < 1) throw new Error(label);
        prNumbers.push(pr);
        return;
      }
      const urlMatch = GITHUB_PR_URL_RE.exec(trimmed);
      if (urlMatch) {
        const pr = Number(urlMatch[2]);
        if (!Number.isSafeInteger(pr) || pr < 1) throw new Error(label);
        prNumbers.push(pr);
        repos.push(urlMatch[1]);
        return;
      }
    }
    throw new Error(label);
  };
  if (typeof raw === "object" && raw !== null) {
    if (raw.repo !== undefined && raw.repo !== null) repos.push(raw.repo);
    if (raw.pr !== undefined && raw.pr !== null) addValue(raw.pr);
    if (raw.number !== undefined && raw.number !== null) addValue(raw.number);
    if (raw.url !== undefined && raw.url !== null) addValue(raw.url);
    if (!prNumbers.length) throw new Error(label);
  } else {
    addValue(raw);
  }
  const pr = prNumbers[0];
  if (prNumbers.some(candidate => candidate !== pr)) throw new Error(label);
  return { pr, repos };
}

// Accept either the legacy `mono-ship green certificate` string or the new PR-based green Ship report (`pr` / `prReport`).
export function shipBinding(report, repo) {
  const expectedRepo = repo !== undefined && repo !== null ? parseRepoRef(repo, "invalid record repository") : null;
  if (report?.certificate !== undefined) {
    const bound = validateShipCertificate({ ...report, certificate: shipCertificateCore(report.certificate) }, expectedRepo?.slug);
    const boundRepo = bound.repo !== undefined ? parseRepoRef(bound.repo, "invalid ship report repository") : null;
    const explicitRepos = [];
    const urlRepos = [];
    if (report.repo !== undefined && report.repo !== null) explicitRepos.push(report.repo);
    if (report.prReport?.repo !== undefined && report.prReport.repo !== null) explicitRepos.push(report.prReport.repo);
    for (const field of [report.pr, report.prReport?.pr, report.prReport?.number]) {
      if (field === undefined || field === null) continue;
      const parsed = parsePrRef(field, "ship certificate PR numbers mismatch");
      if (parsed.pr !== bound.pr) throw new Error("ship certificate PR numbers mismatch");
      urlRepos.push(...parsed.repos);
    }
    if (typeof report.prReport?.url === "string" && report.prReport.url.trim()) {
      const parsed = parsePrRef(report.prReport.url, "ship certificate PR numbers mismatch");
      if (parsed.pr !== bound.pr) throw new Error("ship certificate PR numbers mismatch");
      urlRepos.push(...parsed.repos);
    }
    let resolvedRepo = boundRepo;
    for (const candidate of [...explicitRepos, ...urlRepos]) {
      const parsed = parseRepoRef(candidate, "invalid ship report repository");
      if (resolvedRepo && parsed.key !== resolvedRepo.key) throw new Error("ship certificate repository mismatch");
      resolvedRepo ??= parsed;
    }
    return { ...bound, ...(resolvedRepo ? { repo: expectedRepo?.slug ?? boundRepo?.slug ?? resolvedRepo.slug } : {}) };
  }
  if (typeof report?.issue !== "string" || !report.issue.trim() || !SHA40_RE.test(report?.head ?? ""))
    throw new Error("green ship report issue/head missing");
  if (report?.prReport?.head !== undefined && report.prReport.head !== null && report.prReport.head !== report.head)
    throw new Error("green ship report head mismatch");
  if (report?.prReport?.issue !== undefined && report.prReport.issue !== null && report.prReport.issue !== report.issue)
    throw new Error("green ship report issue mismatch");

  const prCandidates = [];
  const explicitRepos = [];
  const urlRepos = [];
  if (report?.repo !== undefined && report.repo !== null) explicitRepos.push(report.repo);
  if (report?.prReport?.repo !== undefined && report.prReport.repo !== null) explicitRepos.push(report.prReport.repo);
  for (const field of [report?.pr, report?.prReport?.pr, report?.prReport?.number]) {
    if (field === undefined || field === null) continue;
    const parsed = parsePrRef(field);
    prCandidates.push(parsed.pr);
    urlRepos.push(...parsed.repos);
  }
  if (typeof report?.prReport?.url === "string" && report.prReport.url.trim()) {
    const parsed = parsePrRef(report.prReport.url);
    prCandidates.push(parsed.pr);
    urlRepos.push(...parsed.repos);
  }
  if (!prCandidates.length) throw new Error("green ship report requires a valid PR number");
  const pr = prCandidates[0];
  if (prCandidates.some(candidate => candidate !== pr)) throw new Error("green ship report PR number mismatch");

  let reportRepo = null;
  for (const candidate of [...explicitRepos, ...urlRepos]) {
    const parsed = parseRepoRef(candidate, "invalid ship report repository");
    if (reportRepo && parsed.key !== reportRepo.key) throw new Error("ship report repository mismatch");
    reportRepo ??= parsed;
  }
  if (reportRepo && expectedRepo && reportRepo.key !== expectedRepo.key)
    throw new Error("ship report repository mismatch");
  return { repo: expectedRepo?.slug ?? reportRepo?.slug, pr, head: report.head };
}

export function hasShipEvidence(source) {
  if (!source || typeof source !== "object") return false;
  return (source.ship !== undefined && source.ship !== null)
    || source.shipCertificate !== undefined
    || source.certificate !== undefined
    || (source.shipReport !== undefined && source.shipReport !== null)
    || (source.pr !== undefined && source.pr !== null)
    || (source.prReport !== undefined && source.prReport !== null);
}

function unwrapShipSource(source, fallback = {}) {
  if (!source || typeof source !== "object") return null;
  if (source.ship !== undefined && source.ship !== null) return unwrapShipSource(source.ship, fallback);
  if (source.shipCertificate !== undefined) {
    return {
      issue: source.issue ?? fallback.issue,
      head: source.head ?? fallback.head,
      certificate: source.shipCertificate,
      ...(source.pr !== undefined ? { pr: source.pr } : {}),
      ...(source.prReport !== undefined ? { prReport: source.prReport } : {}),
      ...(source.repo !== undefined ? { repo: source.repo } : {}),
    };
  }
  if (source.certificate !== undefined) {
    return {
      ...source,
      issue: source.issue ?? fallback.issue,
      head: source.head ?? fallback.head,
    };
  }
  if (source.shipReport !== undefined && source.shipReport !== null) {
    const inner = source.shipReport;
    if (typeof inner !== "object") throw new Error("green ship report must be an object");
    return {
      ...inner,
      issue: inner.issue ?? source.issue ?? fallback.issue,
      head: inner.head ?? source.head ?? fallback.head,
    };
  }
  return {
    ...source,
    issue: source.issue ?? fallback.issue,
    head: source.head ?? fallback.head,
  };
}

// Single canonical Ship binding representation ({ issue, head, pr, repo? }) validated through shipBinding.
export function normalizeShipBinding(source, expected = {}) {
  const raw = unwrapShipSource(source, expected);
  if (!raw) throw new Error("one green ship certificate required");
  if (expected.issue !== undefined && raw.issue !== expected.issue)
    throw new Error("green ship report issue mismatch");
  if (expected.head !== undefined && raw.head !== expected.head)
    throw new Error("green ship report head mismatch");
  const expectedPr = expected.pr !== undefined && expected.pr !== null
    ? parsePrRef(expected.pr, "invalid expected PR number")
    : null;
  let expectedRepo = expected.repo !== undefined && expected.repo !== null
    ? parseRepoRef(expected.repo, "invalid record repository")
    : null;
  if (expectedPr) {
    for (const candidate of expectedPr.repos) {
      const parsed = parseRepoRef(candidate, "invalid record repository");
      if (expectedRepo && parsed.key !== expectedRepo.key)
        throw new Error("ship report repository mismatch");
      expectedRepo ??= parsed;
    }
  }
  const bound = shipBinding(raw, expectedRepo?.slug);
  if (expectedPr && bound.pr !== expectedPr.pr)
    throw new Error(`ship PR number mismatch (expected #${expectedPr.pr}, got #${bound.pr})`);
  return {
    issue: raw.issue,
    head: bound.head,
    pr: bound.pr,
    ...(bound.repo !== undefined ? { repo: bound.repo } : {}),
  };
}

// Validate QA Ship binding without letting caller fields overwrite saved PR/repo identity.
export function verifyQaShipBinding(saved, incoming, expected = {}, { requireIncoming = false } = {}) {
  const incomingPresent = hasShipEvidence(incoming);
  const savedPresent = hasShipEvidence(saved);
  if (requireIncoming && !incomingPresent) {
    return validateShipCertificate({ issue: expected.issue, head: expected.head, certificate: undefined });
  }
  if (incomingPresent) {
    const incomingBound = normalizeShipBinding(incoming, expected);
    if (savedPresent) {
      const savedBound = normalizeShipBinding(saved, {
        issue: incomingBound.issue,
        head: incomingBound.head,
        pr: incomingBound.pr,
        ...(incomingBound.repo !== undefined ? { repo: incomingBound.repo } : expected.repo !== undefined ? { repo: expected.repo } : {}),
      });
      return {
        ...incomingBound,
        ...(incomingBound.repo === undefined && savedBound.repo !== undefined ? { repo: savedBound.repo } : {}),
      };
    }
    return incomingBound;
  }
  if (savedPresent) return normalizeShipBinding(saved, expected);
  return validateShipCertificate({ issue: expected.issue, head: expected.head, certificate: undefined });
}

// Shared publication/landing validation; confirmation is a separate barrier.
export function validateShipCertificate(report, repo) {
  const certificate = report.certificate;
  if (typeof certificate !== "string" || certificate.split("mono-ship green certificate").length !== 2)
    throw new Error("one green ship certificate required");
  const field = name => {
    const values = certificate.split("\n").filter(line => line.startsWith(`${name}: `)).map(line => line.slice(name.length + 2).trim());
    if (values.length !== 1) throw new Error(`ship certificate ${name} missing or ambiguous`);
    return values[0];
  };
  if (field("Ship") !== "green" || field("Issue(s)") !== report.issue || field("Head SHA") !== report.head)
    throw new Error("ship certificate issue/head mismatch");
  const expectedRepo = repo !== undefined ? parseRepoRef(repo, "invalid record repository") : null;
  let remaining = field("PR"), pr, urlRepo;
  const component = /^(?:https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)|#?([1-9][0-9]*))(?=$|[\s/,\[\]()])/i;
  while (remaining) {
    remaining = remaining.replace(/^[\s/,\[\]()]+/, "");
    if (!remaining) break;
    const match = component.exec(remaining);
    if (!match) throw new Error("ship certificate PR must contain only GitHub PR URLs and numbers");
    const number = Number(match[2] ?? match[3]);
    if (!Number.isSafeInteger(number)) throw new Error("invalid ship certificate PR number");
    if (pr !== undefined && number !== pr) throw new Error("ship certificate PR numbers mismatch");
    if (match[1]) {
      const parsed = parseRepoRef(match[1], "invalid ship report repository");
      if (urlRepo && parsed.key !== urlRepo.key) throw new Error("ship certificate URL repositories mismatch");
      urlRepo ??= parsed;
    }
    pr = number;
    remaining = remaining.slice(match[0].length);
  }
  if (pr === undefined) throw new Error("ship certificate PR requires a GitHub PR URL or number");
  if (urlRepo && expectedRepo && urlRepo.key !== expectedRepo.key) throw new Error("ship certificate repository mismatch");
  const resolvedRepo = expectedRepo?.slug ?? urlRepo?.slug;
  if (certificate.split("\n").some(line => line.startsWith("Простой Greptile:")) &&
      !/^(?:не мерили|не звали|(?:0|[1-9]\d*) мин)$/.test(field("Простой Greptile")))
    throw new Error("invalid ship certificate Greptile idle time");
  const botLines = certificate.split("\n").filter(line => line.startsWith("Бот:"));
  if (botLines.length) {
    if (botLines.length !== 1) throw new Error("ship certificate Бот ambiguous");
    const bot = field("Бот");
    if (!["ответил", "молчал", "нет"].includes(bot)) throw new Error("invalid ship certificate bot outcome");
    return { repo: resolvedRepo, pr, head: report.head, bot };
  }
  return { repo: resolvedRepo, pr, head: report.head };
}
