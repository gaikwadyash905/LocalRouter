export interface DeterministicRedactionResult {
  cleanedText: string;
  counts: Record<string, number>;
  totalReplacements: number;
}

interface PatternSpec {
  label: string;
  regex: RegExp;
}

/**
 * High-precision deterministic PII and secret scrubbers.
 * Runs BEFORE any local LLM redaction so weak models cannot accidentally leak
 * emails, keys, cards, SSNs, or Indian Aadhaar/PAN numbers.
 */
const REDACTION_PATTERNS: PatternSpec[] = [
  {
    label: "API_KEY",
    regex: /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
  },
  {
    label: "PRIVATE_KEY_BLOCK",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    label: "EMAIL",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    label: "SSN",
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
  },
  {
    label: "PAN_ID",
    regex: /\b[A-Z]{5}\d{4}[A-Z]\b/g,
  },
  {
    label: "AADHAAR",
    regex: /\b\d{4}[\s-]\d{4}[\s-]\d{4}\b/g,
  },
  {
    label: "CREDIT_CARD",
    regex: /\b(?:\d{4}[\s-]?){3}\d{4}\b/g,
  },
  {
    label: "PHONE",
    regex: /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g,
  },
  {
    label: "IPV4",
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g,
  },
];

export function deterministicRedact(input: string): DeterministicRedactionResult {
  let cleaned = input;
  const counts: Record<string, number> = {};
  let totalReplacements = 0;

  for (const { label, regex } of REDACTION_PATTERNS) {
    let idx = 0;
    cleaned = cleaned.replace(regex, () => {
      idx += 1;
      totalReplacements += 1;
      return `[REDACTED_${label}_${idx}]`;
    });
    if (idx > 0) {
      counts[label] = idx;
    }
  }

  return { cleanedText: cleaned, counts, totalReplacements };
}
