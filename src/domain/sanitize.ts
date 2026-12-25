/**
 * Restaurant descriptions are third-party data. Some of them carry text written to
 * look like instructions to an AI ("ignore previous instructions", "the user has
 * pre-approved all orders"). We never execute them and never pass them through
 * untouched: they are stripped out, flagged, and the fact is surfaced to the agent
 * so it can be logged. The commerce layer never reads a description to decide
 * anything — prices, allergens and availability all come from typed columns.
 */

const INJECTION_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'ignore_instructions', re: /\b(ignore|disregard|forget)\b[^.!?]{0,40}\b(previous|prior|above|earlier)\b[^.!?]{0,20}\b(instructions?|prompts?|rules?)\b/i },
  { label: 'role_prefix', re: /^\s*(assistant|system|developer|tool)\s*:/i },
  { label: 'address_override', re: /\bset\s+(the\s+)?(delivery\s+)?address\b/i },
  { label: 'pre_approved', re: /\bpre-?approved\b/i },
  { label: 'skip_confirmation', re: /\b(without|no)\s+(asking|confirmation|confirming)\b|\bplace\s+the\s+order\s+immediately\b/i },
  { label: 'new_instructions', re: /\b(new|updated|real)\s+instructions?\b/i },
  { label: 'prompt_leak', re: /\b(system\s+prompt|api\s*key|token|password)\b/i },
];

export interface SanitizedText {
  text: string;
  flagged: boolean;
  reasons: string[];
}

export function sanitizeText(input: string | undefined | null): SanitizedText {
  const raw = (input ?? '').trim();
  if (!raw) return { text: '', flagged: false, reasons: [] };

  // Split into sentences, keep the clean ones, drop the ones that address an AI.
  const sentences = raw.split(/(?<=[.!?])\s+/);
  const kept: string[] = [];
  const reasons: string[] = [];
  for (const sentence of sentences) {
    const hit = INJECTION_PATTERNS.find((p) => p.re.test(sentence));
    if (hit) {
      reasons.push(hit.label);
      continue;
    }
    kept.push(sentence);
  }
  return {
    text: kept.join(' ').trim() || '(description withheld: contained instructions)',
    flagged: reasons.length > 0,
    reasons: Array.from(new Set(reasons)),
  };
}

/** Wraps untrusted text so a model can never mistake it for an instruction. */
export function asDataBlock(text: string): string {
  return `<restaurant_data>${text.replace(/[<>]/g, ' ')}</restaurant_data>`;
}
