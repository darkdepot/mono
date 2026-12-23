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

// Validate PR-based green Ship report (`pr` / `prReport`); falls back to reading `PR: #N` from old records.
export function shipBinding(report, repo) {
  const expectedRepo = repo !== undefined && repo !== null ? parseRepoRef(repo, "invalid record repository") : null;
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
  for (const field of [report?.pr, report?.prReport?.pr, report?.prReport?.number, report?.prReport?.url]) {
    if (field === undefined || field === null || (typeof field === "string" && !field.trim())) continue;
    const parsed = parsePrRef(field);
    prCandidates.push(parsed.pr);
    urlRepos.push(...parsed.repos);
  }
  if (!prCandidates.length && typeof report?.certificate === "string") {
    const certIssue = /^Issue\(s\):[ \t]*(.+)$/mu.exec(report.certificate)?.[1]?.trim();
    if (certIssue && certIssue !== report.issue) throw new Error("green ship report issue mismatch");
    const certHead = /^Head SHA:[ \t]*([a-f0-9]{40})$/mu.exec(report.certificate)?.[1];
    if (certHead && certHead !== report.head) throw new Error("green ship report head mismatch");
    const prLine = /^PR:[ \t]*(.+)$/mu.exec(report.certificate)?.[1]?.trim();
    if (prLine) {
      const refs = [
        ...Array.from(prLine.matchAll(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*\b/gi), m => m[0]),
        ...Array.from(prLine.matchAll(/(?:^|[\s(/[])(#[1-9][0-9]*)\b/g), m => m[1]),
      ];
      if (!refs.length && PR_NUM_RE.test(prLine)) refs.push(prLine);
      for (const ref of refs) {
        const parsed = parsePrRef(ref);
        prCandidates.push(parsed.pr);
        urlRepos.push(...parsed.repos);
      }
    }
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
  return source.ship != null || source.shipCertificate !== undefined || source.certificate !== undefined
    || source.shipReport != null || source.pr != null || source.prReport != null;
}

function unwrapShipSource(source, fallback = {}) {
  if (!source || typeof source !== "object") return null;
  if (source.ship != null) return unwrapShipSource(source.ship, fallback);
  const base = source.shipReport != null
    ? (typeof source.shipReport === "object" ? source.shipReport : (() => { throw new Error("green ship report must be an object"); })())
    : source;
  return {
    ...base,
    issue: base.issue ?? source.issue ?? fallback.issue,
    head: base.head ?? source.head ?? fallback.head,
    ...(base.certificate === undefined && source.shipCertificate !== undefined ? { certificate: source.shipCertificate } : {}),
  };
}

// Single canonical Ship binding representation ({ issue, head, pr, repo? }) validated through shipBinding.
export function normalizeShipBinding(source, expected = {}) {
  const raw = unwrapShipSource(source, expected);
  if (!raw) throw new Error("green ship report requires a valid PR number");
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
  if (requireIncoming && !incomingPresent) throw new Error("green ship report requires a valid PR number");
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
  throw new Error("green ship report requires a valid PR number");
}
