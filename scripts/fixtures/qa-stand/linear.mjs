// QA stand: a local Linear MCP server (streamable HTTP, JSON replies) that keeps issues and comments in a file.
// usage: node linear.mjs <folder>; writes port, linear-state.json and linear-calls.jsonl there. Headers are never logged.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const folder = process.argv[2], stateFile = path.join(folder, 'linear-state.json'), callsFile = path.join(folder, 'linear-calls.jsonl');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const now = () => new Date().toISOString();
const STATUSES = { Backlog: 'backlog', Todo: 'unstarted', 'In Progress': 'started', 'In Review': 'started', Done: 'completed', Canceled: 'canceled' };
const WORKER = { id: 'qa-stand-worker', name: 'QA stand worker' };
const issue = id => state.issues[id] ??= { id, identifier: id, title: id, description: '', status: 'Backlog', statusType: 'backlog' };
const comments = id => state.comments[id] ??= [];

function saveComment({ id, issueId, body, parentId = null }) {
  const known = id && Object.values(state.comments).flat().find(comment => comment.id === id);
  if (known) return Object.assign(known, { body, updatedAt: now() });
  if (id) throw new Error(`comment ${id} not found`);
  if (!issueId) throw new Error('issue id required');
  const comment = { id: `stand-${Object.values(state.comments).flat().length + 1}`, issueId, body, parentId, author: WORKER, createdAt: now(), updatedAt: now() };
  comments(issueId).push(comment);
  return comment;
}
function saveIssue({ id, state: status, ...fields }) {
  return Object.assign(issue(id), fields, status ? { status, statusType: STATUSES[status] ?? 'started' } : {}, { updatedAt: now() });
}
const string = { type: 'string' }, object = { type: 'object' };
// name: [description, arguments, required, answer]
const TOOLS = {
  get_issue: ['Retrieve an issue by ID', { id: string }, ['id'], a => issue(a.id)],
  list_comments: ['List comments on an issue', { issueId: string }, ['issueId'], a => ({ comments: comments(a.issueId), hasNextPage: false })],
  list_issue_statuses: ['List statuses of a team', { team: string }, [], () => Object.entries(STATUSES).map(([name, type]) => ({ id: name, name, type }))],
  save_comment: ['Create or update a comment on an issue', { issueId: string, body: string, id: string, parentId: string }, ['body'], saveComment],
  save_issue: ['Create or update an issue', { id: string, state: string, title: string, description: string, labels: { type: 'array', items: string } }, ['id'], saveIssue],
  RetrieveEntities: ['Retrieve issues with their comments', { entities: { type: 'array', items: object }, selectByType: object }, ['entities'],
    a => ({ entities: a.entities.map(({ id }) => ({ ...issue(id), entityName: 'Issue', comments: comments(id) })) })],
  PostComment: ['Post a comment on an issue', { body: string, target: object }, ['body', 'target'], a => ({ comment: saveComment({ issueId: a.target.id, body: a.body }) })],
  EditComment: ['Edit a comment', { id: string, body: string }, ['id', 'body'], a => ({ comment: saveComment(a) })],
  UpdateIssue: ['Update an issue state', { issue: object, state: object }, ['issue'], a => ({ issue: saveIssue({ id: a.issue.id, state: a.state?.name ?? a.state?.id }) })],
};
const readOnly = name => /^(get_|list_|Retrieve)/.test(name);

function answer({ id, method, params = {} }) {
  if (id === undefined) return null;
  const reply = result => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'linear-qa-stand', version: '1' } });
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: Object.entries(TOOLS).map(([name, [description, properties, required]]) => ({ name, description,
    inputSchema: { type: 'object', properties, required }, annotations: { readOnlyHint: readOnly(name), destructiveHint: false } })) });
  if (method !== 'tools/call') return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } };
  const call = { at: now(), tool: params.name, arguments: params.arguments ?? {} };
  let result, error;
  try {
    if (!Object.hasOwn(TOOLS, params.name)) throw new Error(`the stand has no tool ${params.name}`);
    result = TOOLS[params.name][3](call.arguments);
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  } catch (caught) { error = caught.message; }
  fs.appendFileSync(callsFile, JSON.stringify({ ...call, ok: !error, ...(error ? { error } : {}) }) + '\n');
  return reply({ content: [{ type: 'text', text: JSON.stringify(error ? { error } : result) }], ...(error ? { isError: true } : {}) });
}

const server = http.createServer((request, response) => {
  if (request.method !== 'POST') return response.writeHead(405).end();
  let body = '';
  request.setEncoding('utf8').on('data', part => { body += part; }).on('end', () => {
    let message;
    try { message = JSON.parse(body); } catch { return response.writeHead(400).end(); }
    const replies = [message].flat().map(answer).filter(Boolean);
    if (!replies.length) return response.writeHead(202).end();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(message) ? replies : replies[0]));
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(path.join(folder, 'port'), String(server.address().port)));
