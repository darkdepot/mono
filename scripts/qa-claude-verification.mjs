import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { hostNotice, successfulHandback } from './workbench-log.mjs';
import { verifyClaudeQaLog } from './agent-launch.mjs';
import { qaPublicationTask, readFences } from './qa-publication.mjs';

const incomplete = 'журнал не охватывает проверку';
const differs = 'отчёт помощника и сохранённый различаются';

function messageText(row) {
  const content = row.message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
    : '';
}

function fencedReports(text) {
  return readFences(text).flatMap(block => {
    try {
      const value = JSON.parse(block);
      return value && (Object.hasOwn(value, 'launchId') || Object.hasOwn(value, 'certificate')) ? [value] : [];
    } catch { return []; }
  });
}

function returnedReport(rows, agentId, session, launch) {
  let launched = false;
  let checking = false;
  let publishing = false;
  let reports = [];
  let handback, delivered = false, ended = false, pauseText = false;
  const launchMarker = `mono-qa launch: ${launch.id}`;
  const checkMarker = `mono-qa check: ${launch.id}`;
  const video = `mono-qa video: ${launch.mainVideo ?? launch.videoOmissionReason}`;
  const publication = qaPublicationTask(launch);
  for (const row of rows) {
    if (row.agentId !== agentId || (row.session_id ?? row.sessionId) !== session) continue;
    if (row.type === 'user') {
      if (handback && Array.isArray(row.message?.content)) {
        const receipt = row.message.content.find(p => p.type === 'tool_result' && p.tool_use_id === handback);
        if (receipt) {
          if (!successfulHandback(receipt, true)) throw new Error(incomplete);
          handback = null;
          delivered = true;
        }
      }
      if (launch.workbench && hostNotice(row)) continue;
      const body = messageText(row);
      if (!body.trim()) continue; // Tool results are user-role records, not tasks.
      // A pause is not a report. Only a new instruction delivered by
      // the same parent can resume this check after a successful pause.
      if (handback) throw new Error(incomplete);
      if (delivered && !reports.length) delivered = false;
      pauseText = false;
      const lines = body.split(/\r?\n/u);
      const check = lines.some(line => line.startsWith('mono-qa check: '));
      if (!launched) {
        launched = lines[0] === launchMarker;
      } else if (reports.length) {
        if ((launch.workbench && !delivered && !ended) || check || (!publishing && !lines.includes(publication))) throw new Error(incomplete);
        publishing = true;
      } else if (check) {
        checking = lines.includes(checkMarker) && lines.includes(video) && /\bmono:qa\b/u.test(body);
      } else if (lines.includes(publication)) {
        throw new Error(incomplete);
      }
    } else if (row.type === 'assistant' && checking && !publishing && row.message?.model !== '<synthetic>') {
      const { content, stop_reason: stop } = row.message ?? {};
      if (launch.workbench) {
        // A handback is a separate, receipted control call. It can carry
        // the report itself, or finish the immediately preceding report.
        const parts = Array.isArray(content) ? content.filter(p => p.type !== 'thinking') : null;
        if (parts && !parts.length) continue;
        const only = parts?.length === 1 && parts[0];
        if (handback || delivered) throw new Error(incomplete);
        if (only?.type === 'tool_use' && only.name === 'SubagentHandback' && only.id) {
          if (Object.hasOwn(only.input, 'message')) {
            const message = only.input.message;
            if (typeof message !== 'string' || !message.trim()) throw new Error(differs);
            if (!reports.length && !/`{3}|~{3}/u.test(message)) {
              handback = only.id;
              continue;
            }
            if (readFences(message).length !== 1) throw new Error(differs);
            const sent = fencedReports(message);
            if (sent.length !== 1 ||
                (reports.length && !isDeepStrictEqual(sent, reports))) throw new Error(differs);
            reports = sent;
          }
          if (!reports.length) {
            const summary = only.input.summary;
            if (!pauseText && !(typeof summary === 'string' && summary.trim() && !/`{3}|~{3}/u.test(summary))) {
              throw new Error(incomplete);
            }
          } else if (reports.length !== 1) throw new Error(differs);
          handback = only.id;
          continue;
        }
        if (reports.length) throw new Error(differs);
      }
      // Native transcripts can omit the stop reason. Require terminal text with closed fences
      // and discard it if the assistant subsequently continues with tools or other text.
      const terminal = (stop == null || stop === 'end_turn') &&
        !(Array.isArray(content) && content.some(part => part?.type === 'tool_use' || part?.type === 'server_tool_use'));
      const text = messageText(row);
      reports = terminal ? fencedReports(text) : [];
      // In Workbench a report without a handback counts only when the journal itself records the end of the turn.
      ended = terminal && stop === 'end_turn';
      pauseText = terminal && !!text.trim() && !/`{3}|~{3}/u.test(text);
    }
  }
  if (handback || !reports.length || (launch.workbench && !delivered && !ended)) throw new Error(incomplete);
  if (reports.length !== 1) throw new Error(differs);
  return reports[0];
}

export function verifyClaudeQaPassLog(log, agentId, launch, report, reconcile = false, budget) {
  let model = null;
  try {
    const transcript = fs.readFileSync(log, 'utf8');
    const proof = verifyClaudeQaLog(log, agentId, launch, reconcile, budget);
    if (fs.readFileSync(log, 'utf8') !== transcript) throw new Error('журнал изменился во время итоговой сверки');
    model = proof.model;
    const rows = transcript.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
    // Ignore only summaries authenticated by the Workbench timeline on this same log.
    const messages = proof.summaries ? rows.filter((_, index) => !proof.summaries.includes(index)) : rows;
    const returned = returnedReport(messages, agentId, proof.session, launch);
    if (returned.launchId !== launch.id || !isDeepStrictEqual(returned, report)) throw new Error(differs);
    return { model };
  } catch (error) {
    return { model, reason: error.code ? 'журнал запущенного помощника Claude прочитать не удалось' : error.message };
  }
}
