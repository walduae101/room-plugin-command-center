const REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "[REDACTED_GH_PAT]"],
  [/\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, "[REDACTED_GH_TOKEN]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\b(?:sk_live|rk_live|sk_test|rk_test)_[A-Za-z0-9]{12,}\b/g, "[REDACTED_STRIPE_KEY]"],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, "[REDACTED_NPM_TOKEN]"],
  [/\bpypi-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_PYPI_TOKEN]"],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, "[REDACTED_HF_TOKEN]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_GOOGLE_KEY]"],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_GITLAB_PAT]"],
  [/\bgsk_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_GROQ_KEY]"],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_SENDGRID_KEY]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{12,}/gi, "Basic [REDACTED]"],
  [/([a-z][a-z0-9+.-]*:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, "$1[REDACTED]:[REDACTED]@"],
  [
    /((?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|signing[_-]?key|secret|token|password|passwd|cookie)\s*[:=]\s*['"]?)([^'"\s,;]{8,})/gi,
    "$1[REDACTED]",
  ],
];

/**
 * Redacts common API keys, tokens, PEM keys, JWTs, URL credentials, and secret assignments.
 * Shared across server memory, terminal tails, verification receipts, DB storage, and errors.
 */
export function redactSensitiveText(text: string): string {
  if (!text) return "";
  let out = text;
  for (const [re, replacement] of REDACT_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}
