import { randomBytes } from "node:crypto";
import { redactSensitiveText } from "./redaction";

/**
 * Wraps untrusted external text (worker output, chat history, web/evidence excerpts,
 * user-supplied titles) in a unique nonce-tagged boundary so prompt injection cannot
 * spoof closing tags or override system instructions (OWASP LLM01).
 */
export function wrapUntrustedData(
  label: string,
  raw: string | null | undefined,
  maxLen = 4000,
): string {
  const safeLabel = (label || "data").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "data";
  const nonce = randomBytes(4).toString("hex");
  const tag = `untrusted_${safeLabel}_${nonce}`;
  const redacted = redactSensitiveText((raw ?? "").slice(0, Math.max(0, maxLen * 2)));
  const neutralized = redacted
    .replaceAll(/<\/?\s*untrusted_[a-zA-Z0-9_-]+[^>]*>/gi, "[redacted_tag]")
    .slice(0, maxLen);
  return `<${tag}>\n${neutralized}\n</${tag}>`;
}
