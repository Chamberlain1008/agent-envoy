export interface RedactionFinding {
  type: string;
  severity: "block";
  length: number;
  hint: string;
}

export interface ScanOutboundResult {
  ok: boolean;
  findings: RedactionFinding[];
  suggestedRedactedText: string;
}

export interface ScanOptions {
  strictEmails?: boolean;
}

interface PatternRule {
  type: string;
  regex: RegExp;
  hint: string;
  replace?: (match: string, ...groups: string[]) => {
    replacement: string;
    secretLen: number;
  };
}

const FEISHU_OR_SAFE_ID = /^(?:oc|om|omt|ou|on|cli|tbl|app|fld|rec)_[A-Za-z0-9_-]+$/;
const SAFE_VALUE_PLACEHOLDER = /^<REDACTED(?::[^>]*)?>$/i;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function shannonEntropy(input: string): number {
  const counts = new Map<string, number>();
  for (const ch of input) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelySafeToken(value: string): boolean {
  if (!value) return true;
  if (SAFE_VALUE_PLACEHOLDER.test(value)) return true;
  if (FEISHU_OR_SAFE_ID.test(value)) return true;
  if (IPV4_PATTERN.test(value)) return true;
  if (/^https?:\/\//i.test(value) && !/:[^/\s@]+@/.test(value)) return true;
  if (/^(?:true|false|null|none|empty|unset|missing|redacted)$/i.test(value)) return true;
  return false;
}

const PATTERN_RULES: PatternRule[] = [
  {
    type: "local_path",
    regex: /(?:file:\/\/|(?<![A-Za-z0-9._/-])(?:\/(?:Users|home|private|Volumes|var|tmp)\/|~\/|[a-z]:[\\/]))[^\s"<>)}\]，。：、（）]*/gi,
    hint: "Remove local file references before sending.",
  },
  {
    type: "feishu_token",
    regex: /(?<![A-Za-z0-9_\/-])[tu]-[A-Za-z0-9._~+]{16,}={0,2}(?![A-Za-z0-9_-])/g,
    hint: "Remove Feishu access tokens before sending.",
  },
  {
    type: "private_key",
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    hint: "Remove PEM private key material before sending.",
  },
  {
    type: "private_key_header",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
    hint: "Remove private key header before sending.",
  },
  {
    type: "url_credentials",
    regex: /(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    hint: "Remove embedded credentials from URL.",
    replace: (_m, prefix, secret, at) => {
      if (isLikelySafeToken(secret)) return { replacement: _m, secretLen: 0 };
      return {
        replacement: `${prefix}<REDACTED:url_credentials:len=${secret.length}>${at}`,
        secretLen: secret.length,
      };
    },
  },
  {
    type: "openai_or_api_sk",
    regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    hint: "Replace API key with <REDACTED:openai_or_api_sk:len=N>.",
  },
  {
    type: "github_token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    hint: "Replace GitHub token with <REDACTED:github_token:len=N>.",
  },
  {
    type: "aws_access_key",
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    hint: "Replace AWS access key with <REDACTED:aws_access_key:len=N>.",
  },
  {
    type: "slack_token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    hint: "Replace Slack token with <REDACTED:slack_token:len=N>.",
  },
  {
    type: "authorization",
    regex: /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:basic|bearer|token)\s+[^\s"',;})，。：、（）]+/gi,
    hint: "Remove authorization credentials before sending.",
  },
  {
    type: "bearer_token",
    regex: /(\bBearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/gi,
    hint: "Replace Bearer token value with <REDACTED:bearer_token:len=N>.",
    replace: (_m, prefix, token) => ({
      replacement: `${prefix}<REDACTED:bearer_token:len=${token.length}>`,
      secretLen: token.length,
    }),
  },
  {
    type: "jwt",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    hint: "Replace JWT with <REDACTED:jwt:len=N>.",
  },
  {
    // A redaction label such as <REDACTED:feishu_token:len=32> is not an assignment.
    type: "secret_assignment",
    regex:
      /(?![a-z_]+:len=\d+>)\b([A-Z0-9_-]*(?:TOKEN|PASSWORD|PASSWD|SECRET|API[_-]?KEY|PRIVATE[_-]?KEY|SECRET[_-]?KEY|COOKIE)(?:[_-][A-Z0-9_-]+)?["']?)(\s*[:=]\s*)(["']?)(<REDACTED(?::[^>\s]*)?>(?=$|[\s"',;}\]():，。：、（）])|[^\s"',;}\]()，。：、（）]{6,})(\3)/gi,
    hint: "Replace secret value with <REDACTED:secret_assignment:len=N> (share length only, never value).",
    replace: (match, key, sep, quote, value, endQuote) => {
      if (isLikelySafeToken(value)) {
        return { replacement: match, secretLen: 0 };
      }
      return {
        replacement: `${key}${sep}${quote}<REDACTED:secret_assignment:len=${value.length}>${endQuote}`,
        secretLen: value.length,
      };
    },
  },
  {
    type: "cn_id_card",
    regex: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    hint: "Remove 18-digit resident ID number (PII).",
  },
  {
    type: "cn_mobile",
    regex: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    hint: "Remove mobile phone number (PII).",
  },
];

const HIGH_ENTROPY_ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:secret|token|key|passwd|password|credential|sig|hmac)[A-Za-z0-9_]*)\b(\s*[:=]\s*)(["']?)([A-Za-z0-9+/_=-]{20,})(\3)/gi;

const EMAIL_RULE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function scanText(
  text: string,
  options: ScanOptions = {},
): ScanOutboundResult {
  const findings: RedactionFinding[] = [];
  let redacted = text;

  for (const rule of PATTERN_RULES) {
    rule.regex.lastIndex = 0;
    redacted = redacted.replace(rule.regex, (...args) => {
      const fullMatch = args[0] as string;
      if (rule.replace) {
        const groupArgs = args.slice(1, -2) as string[];
        const res = rule.replace(fullMatch, ...groupArgs);
        if (res.secretLen > 0) {
          findings.push({
            type: rule.type,
            severity: "block",
            length: res.secretLen,
            hint: rule.hint,
          });
        }
        return res.replacement;
      }
      if (isLikelySafeToken(fullMatch)) {
        return fullMatch;
      }
      findings.push({
        type: rule.type,
        severity: "block",
        length: fullMatch.length,
        hint: rule.hint,
      });
      return `<REDACTED:${rule.type}:len=${fullMatch.length}>`;
    });
  }

  HIGH_ENTROPY_ASSIGNMENT.lastIndex = 0;
  redacted = redacted.replace(
    HIGH_ENTROPY_ASSIGNMENT,
    (fullMatch, key: string, sep: string, quote: string, value: string, endQuote: string) => {
      if (isLikelySafeToken(value)) return fullMatch;
      if (/(?:sha256|commit|fingerprint|hash|revision|checksum)/i.test(key)) {
        return fullMatch;
      }
      if (shannonEntropy(value) < 3.8) return fullMatch;
      findings.push({
        type: "high_entropy_secret",
        severity: "block",
        length: value.length,
        hint: "High-entropy value assigned to a sensitive key. Replace with length only.",
      });
      return `${key}${sep}${quote}<REDACTED:high_entropy_secret:len=${value.length}>${endQuote}`;
    },
  );

  if (options.strictEmails) {
    EMAIL_RULE.lastIndex = 0;
    redacted = redacted.replace(EMAIL_RULE, (match) => {
      if (/^[\w+-]+@users\.noreply\.github\.com$/i.test(match)) return match;
      findings.push({
        type: "email",
        severity: "block",
        length: match.length,
        hint: "strictEmails enabled: remove email address before sending.",
      });
      return `<REDACTED:email:len=${match.length}>`;
    });
  }

  return {
    ok: findings.length === 0,
    findings,
    suggestedRedactedText: redacted,
  };
}

// Inspect each representation. Never return a partially decoded secret as a suggestion.
export function scanOutbound(text: string, options: ScanOptions = {}): ScanOutboundResult {
  const raw = scanText(text, options);
  const sanitized = raw.suggestedRedactedText;
  let normalized = sanitized.normalize("NFKC");
  for (let depth = 0; ; depth++) {
    if (normalized !== sanitized) {
      const checked = scanText(normalized, options);
      if (!checked.ok) return { ...checked, suggestedRedactedText: "<REDACTED:encoded_text>" };
    }
    if (!/%[0-9a-f]{2}/i.test(normalized)) return raw;
    if (depth === 2) break;
    try {
      normalized = decodeURIComponent(normalized.replace(/%(?![0-9a-f]{2})/gi, "%25")).normalize("NFKC");
    } catch { break; }
  }
  return { ok: false, suggestedRedactedText: "<REDACTED:encoded_text>", findings: [{
    type: "encoded_text", severity: "block", length: text.length, hint: "Remove malformed or nested URL encoding.",
  }] };
}

export function safeDiagnostic(message: string): string {
  const clean = scanOutbound(message, { strictEmails: true }).suggestedRedactedText;
  return clean.replace(/(\bbearer\s+|(?![a-z_]+:len=\d+>)\b[A-Za-z0-9_-]*(?:token|password|passwd|secret|api[_-]?key|private[_-]?key|cookie)["']?\s*[:=]\s*["']?)[^\s"',;})，。：、（）]+/gi,
    "$1<REDACTED>").slice(0, 512);
}
