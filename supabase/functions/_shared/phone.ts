/** Nigerian mobile numbers, as people type them: 0803 123 4567,
 * +234 803 123 4567, 234-803-123-4567. Returns 234XXXXXXXXXX or null. */
export function normalizeNigerianPhone(input: string): string | null {
  const match = /^(?:\+?2340?|0)([789][01]\d{8})$/.exec(input.replace(/[\s().-]/g, ""));
  return match ? `234${match[1]}` : null;
}

/** 0803..., the form VTpass's documentation uses. */
export function toLocalPhone(normalized: string): string {
  return `0${normalized.slice(3)}`;
}
