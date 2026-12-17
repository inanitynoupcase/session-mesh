import crypto from 'node:crypto';

const DEFAULT_SECRET_ENV_KEYS = [
  'ANTIGRAVITY_CSRF_TOKEN',
  'SESSION_MESH_DATABASE_URL',
  'DATABASE_URL',
  'PGPASSWORD',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GH_TOKEN',
  'GITHUB_TOKEN',
];

const REGEX_REDACTIONS = [
  { re: /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]+PRIVATE KEY-----|$)/g, rep: '[REDACTED:PRIVATE_KEY]' },
  { re: /(postgresql|postgres):\/\/[^:\s"']+:[^@\s"']+@/gi, rep: '$1://[REDACTED]@' },
  { re: /(x-antigravity-csrf-token\s*[:=]\s*)([^\s"']+)/gi, rep: '$1[REDACTED]' },
  { re: /(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s"']+)/gi, rep: '$1[REDACTED]' },
  { re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g, rep: '[REDACTED:KEY]' },
  { re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, rep: '[REDACTED:GH_TOKEN]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, rep: '[REDACTED:GH_TOKEN]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, rep: '[REDACTED:AWS_KEY]' },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, rep: '[REDACTED:JWT]' },
  {
    re: /^([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASS|API_KEY|PRIVATE_KEY|CSRF|DATABASE_URL)[A-Z0-9_]*)\s*=\s*.+$/gm,
    rep: '$1=[REDACTED]',
  },
];

export function collectEnvSecrets(env = process.env, extraSecrets = []) {
  const secrets = new Set();
  for (const key of DEFAULT_SECRET_ENV_KEYS) {
    const val = env?.[key];
    if (typeof val === 'string' && val.length >= 8) {
      secrets.add(val);
    }
  }
  for (const [k, v] of Object.entries(env || {})) {
    if (
      typeof v === 'string' &&
      v.length >= 12 &&
      /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|DATABASE_URL)/i.test(k)
    ) {
      secrets.add(v);
    }
  }
  for (const s of extraSecrets) {
    if (typeof s === 'string' && s.length >= 8) {
      secrets.add(s);
    }
  }
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

export function redactSecrets(text, { env = process.env, extraSecrets = [] } = {}) {
  let out = String(text ?? '');
  if (!out) return '';

  for (const secret of collectEnvSecrets(env, extraSecrets)) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED:ENV]');
    }
  }

  for (const { re, rep } of REGEX_REDACTIONS) {
    re.lastIndex = 0;
    out = out.replace(re, rep);
  }
  return out;
}

export function sanitizeTitle(str, { maxLen = 60, env = process.env } = {}) {
  const cleaned = redactSecrets(String(str ?? ''), { env })
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

export function wrapUntrusted(text, srcLabel = 'unknown') {
  const nonce = crypto.randomBytes(4).toString('hex');
  const safeSrc = String(srcLabel || 'unknown').replace(/[^A-Za-z0-9:._-]/g, '_');
  const escapedBody = String(text ?? '').replace(/<\/?\s*untrusted\b/gi, (m) =>
    m.replace('<', '&lt;'),
  );
  return `<untrusted src="${safeSrc}" nonce="${nonce}">\n${escapedBody}\n</untrusted>`;
}

export function toAsciiJson(value) {
  return JSON.stringify(value, null, 2).replace(/[\u007F-\uFFFF]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}
