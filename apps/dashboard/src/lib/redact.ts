/**
 * Shared redaction for text that may reach the screen, the clipboard or the diagnostics log.
 *
 * Tokens must never be rendered or copied: error messages can carry a URL query string, a
 * credential-shaped JSON body or an auth header, so every outbound message passes through here.
 */

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/([?&](?:token|access_token|api_key|apikey|key|secret|password|auth)=)[^&\s]+/gi, '$1***'],
  [
    /((?:"|')(?:token|access_token|api[_-]?key|apikey|key|secret|password|auth|authorization)(?:"|')\s*:\s*)"[^"]*"/gi,
    '$1"***"',
  ],
  [
    /((?:"|')(?:token|access_token|api[_-]?key|apikey|key|secret|password|auth|authorization)(?:"|')\s*:\s*)'[^']*'/gi,
    "$1'***'",
  ],
  [/\b(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1***'],
  // An unquoted Authorization value runs to the end of its line. Matching only the
  // scheme (e.g. Basic/Digest) would leave the credential itself in the text.
  [/\b(authorization[ \t]*[:=][ \t]*)[^\r\n]+/gi, '$1***'],
  [
    /\b((?:x-)?(?:api[_-]?key|access[_-]?token|token|secret|password|authorization)\s*[:=]\s*)[^\s,;"'}]+/gi,
    '$1***',
  ],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***'],
];

/** Replace credential-shaped values in free text; never throws and keeps the text length bounded by the caller. */
export function redact(text: string): string {
  return REDACTIONS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text);
}
