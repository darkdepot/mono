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

// Accept either the legacy `mono-ship green certificate` string or the new PR-based green Ship report (`pr` / `prReport`).
export function shipBinding(report, repo) {
  if (report?.certificate !== undefined) return validateShipCertificate(report, repo);
  const prRaw = report?.prReport?.pr ?? (typeof report?.pr === 'object' && report.pr !== null ? report.pr.number : report?.pr);
  const pr = Number(prRaw);
  if (!Number.isSafeInteger(pr) || pr < 1) throw new Error("green ship report requires a valid PR number");
  if (typeof report?.issue !== "string" || !report.issue.trim() || !/^[a-f0-9]{40}$/.test(report?.head ?? ""))
    throw new Error("green ship report issue/head missing");
  const reportHead = report?.prReport?.head ?? report?.head;
  if (reportHead !== report.head) throw new Error("green ship report head mismatch");
  if (report?.prReport?.issue && report.prReport.issue !== report.issue)
    throw new Error("green ship report issue mismatch");
  const reportRepo = report?.prReport?.repo ?? report?.repo ?? (typeof report?.pr === 'object' && report.pr !== null ? report.pr.repo : undefined) ?? undefined;
  if (repo !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("invalid record repository");
  if (reportRepo !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(reportRepo)) throw new Error("invalid ship report repository");
  if (reportRepo && repo !== undefined && reportRepo !== repo) throw new Error("ship report repository mismatch");
  return { repo: repo ?? reportRepo, pr, head: report.head };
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
