// Post-hoc Claude CLI authentication error classification and profile keychain naming.
// Pre-launch login probes, paid refresh runs, and periodic keepalive checks were removed (MONO-1081).
import crypto from 'node:crypto';

export const LOGIN_FAILURE_REASON = 'вход Claude истёк или не найден';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';

// A second profile (CLAUDE_CONFIG_DIR) keeps its login under the entry suffixed with the first eight hex
// characters of the SHA-256 of the directory as given, NFC-normalized as Claude Code does.
export function keychainService(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? `${KEYCHAIN_SERVICE}-${crypto.createHash('sha256').update(env.CLAUDE_CONFIG_DIR.normalize('NFC')).digest('hex').slice(0, 8)}` : KEYCHAIN_SERVICE;
}

// Signs of an expired or missing login in a failed Claude role: stderr, plain lines,
// and the CLI's own error events. The model's answer text is never scanned, so a
// reviewed diff about HTTP 401 does not count.
// A bare 401 (for example in a file path) is not enough: it must come with authentication wording.
const LOGIN_SIGNS = new RegExp([
  String.raw`\b401\b[^\n]{0,200}\b(?:auth\w*|oauth|unauthori[sz]ed|token|credentials?|log(?:ged)? ?in)\b`,
  String.raw`\b(?:auth\w*|oauth|unauthori[sz]ed)\b[^\n]{0,200}\b401\b`,
  'authentication_error', 'authentication_failed', String.raw`OAuth (?:access )?token (?:has )?expired`, 'token has expired',
  'Not logged in', String.raw`Please run \/login`, 'Invalid bearer token', 'Invalid API key'].join('|'), 'i');
const errorTexts = event => [event.error, ...(Array.isArray(event.errors) ? event.errors : [])]
  .filter(value => value !== undefined && value !== null).map(value => typeof value === 'string' ? value : JSON.stringify(value));
export function claudeLoginFailure({ stdout = '', stderr = '' } = {}) {
  const texts = [String(stderr)];
  for (const line of String(stdout).split('\n')) {
    let event; try { event = JSON.parse(line); } catch { texts.push(line); continue; }
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'result' && event.is_error === true) texts.push(String(event.result ?? ''), ...errorTexts(event));
    if (event.type === 'assistant' && event.error) texts.push(...errorTexts(event),
      ...(Array.isArray(event.message?.content) ? event.message.content.map(part => String(part?.text ?? '')) : []));
  }
  return texts.some(value => LOGIN_SIGNS.test(value));
}
