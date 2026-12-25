import { canonical, digest } from './runtime.mjs';

// The worker posts this body itself through Linear MCP and reads it back.
import { preCaptureStop } from './delivery-criteria.mjs';

// MONO-559: two zones. The first line says what happened and whether the owner is needed; the
// human sections follow; the machine fields (phase_result=, head=, worktree=, commands, start,
// decisions, files) sit last in the folded agent block, inside a text fence longer than any run
// of backticks they carry. Nothing parses this body; the saved report stays the evidence.
const AGENT_FOLD = '>>> **Для агента**';

export function environmentProblemLines(problems, warn = () => {}) {
  if (problems === undefined) return [];
  if (!Array.isArray(problems)) {
    warn('warning: environment_problems must be an array');
    return [];
  }
  const lines = [];
  for (const [index, problem] of problems.entries()) {
    const fields = [problem?.what, problem?.impact, problem?.workaround];
    if (fields.some(value => typeof value !== 'string' || !value.trim() || /[\r\n\u2028\u2029]/u.test(value))) {
      warn(`warning: environment_problems[${index}] requires nonempty single-line what, impact and workaround strings`);
      continue;
    }
    lines.push(`Среда: ${fields.map(value => value.trim()).join('; ')}`);
  }
  return lines;
}

// A technical question goes to the orchestrator, so only needs-human names the owner.
function ownerNeed(report, first) {
  if (report.phase_result === 'needs-human')
    return report.question ? 'От владельца: нужен ответ на вопрос ниже.' : 'От владельца: нужно решение, причина ниже.';
  if (report.question) return 'Нужен ответ на вопрос ниже.';
  return /От владельца/.test(first) ? '' : 'От владельца ничего не нужно.';
}

const section = (title, lines) => lines.length ? ['', title, ...lines] : [];

export function implementationComment(report) {
  const refusal = preCaptureStop(report);
  const [first, ...rest] = report.summary.split('\n'), owner = ownerNeed(report, first);
  const human = [owner ? `${first} ${owner}` : first, ...rest,
    ...(report.question ? [`Вопрос: ${report.question}`] : []),
    ...(report.recommendation ? [`Рекомендация: ${report.recommendation}`] : []),
    ...environmentProblemLines(report.environment_problems).flatMap(line => ['', line]),
    ...section('Не проверено', report.not_verified.map(x => `- ${x.what}: ${x.why}. Риск: ${x.risk}`)),
    ...section('Найдена поломка', report.criteria.filter(x => x.outcome === 'broken').map(x => `- ${x.criterion}: ${x.result}`)),
    ...section('Доказательства', [...(refusal ? [`Остановка до захвата: ${refusal.reason}`,
      `Ожидаемый формат: ${refusal.expected_format.join(' → ')}`,
      ...(refusal.missing_labels.length ? [`Недостающие метки: ${refusal.missing_labels.join(', ')}`] : [])] : []),
    ...report.criteria.map(x => `- ${x.criterion}: ${x.outcome}. ${x.proof}. ${x.result}`),
    ...(report.verification_items ?? []).map(x => `- ${x.item}: ${x.status}. ${x.evidence}`)]),
    ...(report.text ? ['', report.text] : []),
    ...(report.tests ? ['', `Результат проверок: ${report.tests.result}`] : []),
    ...(report.notes ? [report.notes] : []),
    ...section('Не строил', report.not_built.map(x => `- ${x.what}: ${x.reason}`))];
  const machine = [`phase_result=${report.phase_result}; reason=${report.reason ?? 'none'}`,
    ...(refusal ? [`Команда: ${report.pre_capture_stop.command}; exit=${report.pre_capture_stop.exit}`] : []),
    ...report.criteria.map(x => `- ${x.criterion}: done=${x.done}, ${x.outcome}. head=${x.head}; worktree=${x.worktree_fingerprint}`),
    ...(report.tests ? [`Проверки: ${report.tests.run}`] : []),
    ...(report.changed_files?.length ? [`Файлы: ${report.changed_files.join(', ')}`] : []),
    `Старт: ${report.issue}, попытка ${report.attempt}; ${report.branch ?? 'ветка из диспатча'}; head=${report.head}`,
    ...report.capsule.decisions.map(x => `- ${typeof x === 'string' ? x : canonical(x)}`)].join('\n');
  const fence = '`'.repeat(Math.max(3, ...[...machine.matchAll(/`+/g)].map(match => match[0].length + 1)));
  const body = [...human, '', AGENT_FOLD, `${fence}text`, machine, fence, '>>>'].join('\n');
  return { id: `implementation-report:${digest(body)}`, operation: 'comment', target: report.issue, payload: { body } };
}

export function implementationExit(report) {
  return report.phase === 'code' && report.kind === 'phase' && report.phase_result !== undefined && report.phase_result !== 'in-progress';
}
