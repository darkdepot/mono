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
const SHA40_RE = /^[a-f0-9]{40}$/;
const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/;

function parsePrNumber(raw, label = "green ship report requires a valid PR number") {
  const value = typeof raw === "object" && raw !== null ? raw.number : raw;
  const pr = Number(value);
  if (!Number.isSafeInteger(pr) || pr < 1) throw new Error(label);
  return pr;
}

// Accept either the legacy `mono-ship green certificate` string or the new PR-based green Ship report (`pr` / `prReport`).
export function shipBinding(report, repo) {
  if (repo !== undefined && repo !== null && !REPO_RE.test(repo)) throw new Error("invalid record repository");
  const expectedRepo = repo ?? undefined;
  if (report?.certificate !== undefined) {
    const bound = validateShipCertificate({ ...report, certificate: shipCertificateCore(report.certificate) }, expectedRepo);
    if (report.pr !== undefined && report.pr !== null && parsePrNumber(report.pr, "ship certificate PR numbers mismatch") !== bound.pr)
      throw new Error("ship certificate PR numbers mismatch");
    if (report.prReport?.pr !== undefined && report.prReport.pr !== null && parsePrNumber(report.prReport.pr, "ship certificate PR numbers mismatch") !== bound.pr)
      throw new Error("ship certificate PR numbers mismatch");
    if (report.prReport?.repo !== undefined && report.prReport.repo !== null) {
      if (typeof report.prReport.repo !== "string" || !REPO_RE.test(report.prReport.repo)) throw new Error("invalid ship report repository");
      if (bound.repo !== undefined && report.prReport.repo !== bound.repo) throw new Error("ship certificate repository mismatch");
    }
    return bound;
  }
  if (typeof report?.issue !== "string" || !report.issue.trim() || !SHA40_RE.test(report?.head ?? ""))
    throw new Error("green ship report issue/head missing");
  if (report?.prReport?.head !== undefined && report.prReport.head !== null && report.prReport.head !== report.head)
    throw new Error("green ship report head mismatch");
  if (report?.prReport?.issue !== undefined && report.prReport.issue !== null && report.prReport.issue !== report.issue)
    throw new Error("green ship report issue mismatch");

  const urlMatch = typeof report?.prReport?.url === "string" ? GITHUB_PR_URL_RE.exec(report.prReport.url.trim()) : null;
  const prCandidates = [];
  if (report?.pr !== undefined && report.pr !== null) prCandidates.push(parsePrNumber(report.pr));
  if (report?.prReport?.pr !== undefined && report.prReport.pr !== null) prCandidates.push(parsePrNumber(report.prReport.pr));
  if (urlMatch) prCandidates.push(parsePrNumber(urlMatch[2]));
  if (!prCandidates.length) throw new Error("green ship report requires a valid PR number");
  const pr = prCandidates[0];
  if (prCandidates.some(candidate => candidate !== pr)) throw new Error("green ship report PR number mismatch");

  const repoCandidates = [
    report?.prReport?.repo,
    report?.repo,
    typeof report?.pr === "object" && report.pr !== null ? report.pr.repo : undefined,
    urlMatch?.[1],
  ].filter(value => value !== undefined && value !== null);
  let reportRepo;
  for (const candidate of repoCandidates) {
    if (typeof candidate !== "string" || !REPO_RE.test(candidate)) throw new Error("invalid ship report repository");
    if (reportRepo !== undefined && candidate !== reportRepo) throw new Error("ship report repository mismatch");
    reportRepo = candidate;
  }
  if (reportRepo !== undefined && expectedRepo !== undefined && reportRepo !== expectedRepo)
    throw new Error("ship report repository mismatch");
  return { repo: expectedRepo ?? reportRepo, pr, head: report.head };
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
  const expectedRepo = expected.repo ?? undefined;
  const bound = shipBinding(raw, expectedRepo);
  if (expected.pr !== undefined && expected.pr !== null) {
    const expectedPr = parsePrNumber(expected.pr, "invalid expected PR number");
    if (bound.pr !== expectedPr) throw new Error(`ship PR number mismatch (expected #${expectedPr}, got #${bound.pr})`);
  }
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
  if (repo !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("invalid record repository");
  let remaining = field("PR"), pr, urlRepo;
  const component = /^(?:https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)|#?([1-9][0-9]*))(?=$|[\s/,\[\]()])/;
  while (remaining) {
    remaining = remaining.replace(/^[\s/,\[\]()]+/, "");
    if (!remaining) break;
    const match = component.exec(remaining);
    if (!match) throw new Error("ship certificate PR must contain only GitHub PR URLs and numbers");
    const number = Number(match[2] ?? match[3]);
    if (!Number.isSafeInteger(number)) throw new Error("invalid ship certificate PR number");
    if (pr !== undefined && number !== pr) throw new Error("ship certificate PR numbers mismatch");
    if (match[1] && urlRepo !== undefined && match[1] !== urlRepo) throw new Error("ship certificate URL repositories mismatch");
    pr = number;
    urlRepo ??= match[1];
    remaining = remaining.slice(match[0].length);
  }
  if (pr === undefined) throw new Error("ship certificate PR requires a GitHub PR URL or number");
  if (urlRepo && repo !== undefined && urlRepo !== repo) throw new Error("ship certificate repository mismatch");
  repo ??= urlRepo;
  if (certificate.split("\n").some(line => line.startsWith("Простой Greptile:")) &&
      !/^(?:не мерили|не звали|(?:0|[1-9]\d*) мин)$/.test(field("Простой Greptile")))
    throw new Error("invalid ship certificate Greptile idle time");
  const botLines = certificate.split("\n").filter(line => line.startsWith("Бот:"));
  if (botLines.length) {
    if (botLines.length !== 1) throw new Error("ship certificate Бот ambiguous");
    const bot = field("Бот");
    if (!["ответил", "молчал", "нет"].includes(bot)) throw new Error("invalid ship certificate bot outcome");
    return { repo, pr, head: report.head, bot };
  }
  return { repo, pr, head: report.head };
}
