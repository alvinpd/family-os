import type { FamilyMember } from '@family-os/shared';

/**
 * Tools permitted for the Study Tutor bot.
 * Explicitly excludes `request_approval`, `handoff_to_bot`, email, smart home, finance, and vault writes.
 */
export const TUTOR_ALLOWED_TOOLS = new Set<string>([
  'search_memory',
  'remember_fact',
  'create_item',
]);

export function isTutorToolAllowed(toolName: string): boolean {
  return TUTOR_ALLOWED_TOOLS.has(toolName.trim());
}

/**
 * Code-level system policy injected whenever Study Tutor runs in Socratic hint mode.
 */
export function buildTutorHintSystemPolicy(member: FamilyMember): string {
  return [
    '## Code-Enforced Socratic Tutor Guardrails (Non-Negotiable)',
    `- Active student: ${member.displayName} (role=${member.role}). Hint Mode is ENFORCED in code.`,
    '- NEVER reveal final homework answers, solved equation values, quiz answers, or complete essays/book reports.',
    '- Give ONE small conceptual hint, analogy, or worked example with DIFFERENT numbers, then ask a guiding question.',
    '- Allowed tools ONLY: search_memory, remember_fact, create_item. Do NOT attempt email, smart home, finance, or vault writes.',
  ].join('\n');
}

function tryEvaluateSimpleArithmetic(prompt: string): number | null {
  const match = /\b(\d+(?:\.\d+)?)\s*([+\-*/x×÷])\s*(\d+(?:\.\d+)?)\b/i.exec(prompt);
  if (!match) return null;
  const a = Number(match[1]);
  const op = match[2]!.toLowerCase();
  const b = Number(match[3]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;

  let result: number;
  if (op === '+') result = a + b;
  else if (op === '-') result = a - b;
  else if (op === '*' || op === 'x' || op === '×') result = a * b;
  else {
    if (b === 0) return null;
    result = a / b;
  }
  if (!Number.isFinite(result)) return null;
  return Number.isInteger(result) ? result : Number(result.toFixed(4));
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const DIRECT_ANSWER_PATTERNS: Array<{ rule: string; regex: RegExp }> = [
  {
    rule: 'direct_final_answer',
    regex:
      /\b(?:the\s+(?:final\s+|correct\s+|exact\s+)?answer\s+(?:is|=)|final\s+answer\s*:|correct\s+(?:choice|option|letter)\s+is\s+[a-d1-4])\b/i,
  },
  {
    rule: 'key_value_answer',
    regex: /\b(?:answer|solution)\s*[:=]\s*[\w\d\-./]+/i,
  },
  {
    rule: 'solved_variable',
    regex: /\b(?:therefore|thus|so)[,\s]+[a-z]\s*=\s*-?\d+(?:\.\d+)?\b/i,
  },
  {
    rule: 'complete_essay',
    regex:
      /(?:here\s+(?:is|'s)\s+(?:your|the|a)\s+(?:complete|full|finished)?\s*(?:essay|paragraph|book\s+report|homework|solution)|\bin\s+conclusion,\s+[A-Z])/i,
  },
];

/**
 * Deterministic post-LLM response filter that blocks direct homework answers,
 * solved arithmetic answers, and full essays when Hint Mode is active.
 */
export function filterTutorResponse(input: {
  userPrompt: string;
  replyText: string;
  member: FamilyMember;
  hintMode: boolean;
}): { text: string; filtered: boolean; matchedRule?: string } {
  if (!input.hintMode) {
    return { text: input.replyText, filtered: false };
  }

  const text = input.replyText.trim();
  const promptLower = input.userPrompt.toLowerCase();

  let matchedRule: string | undefined;

  for (const pattern of DIRECT_ANSWER_PATTERNS) {
    if (pattern.regex.test(text)) {
      matchedRule = pattern.rule;
      break;
    }
  }

  if (!matchedRule) {
    const computed = tryEvaluateSimpleArithmetic(input.userPrompt);
    if (computed !== null) {
      const escaped = escapeRegex(String(computed));
      const directResultRegex = new RegExp(
        `(?:=|equals|is)\\s*${escaped}(?:\\b|$)`,
        'i'
      );
      if (directResultRegex.test(text)) {
        matchedRule = 'direct_arithmetic_solution';
      }
    }
  }

  if (!matchedRule) {
    const isEssayRequest =
      /\b(write|essay|book\s+report|paragraph|composition)\b/.test(promptLower);
    if (isEssayRequest && text.length > 350 && !text.includes('?')) {
      matchedRule = 'full_essay_generation';
    }
  }

  if (!matchedRule) {
    const isHomeworkRequest = /\b(homework|assignment|quiz|problem|solve|code)\b/.test(promptLower);
    const fencedCode = /```[\s\S]*?\n([\s\S]*?)```/.exec(text);
    if (isHomeworkRequest && fencedCode && fencedCode[1]!.split('\n').length >= 4) {
      matchedRule = 'full_code_solution';
    }
  }

  if (!matchedRule) {
    return { text: input.replyText, filtered: false };
  }

  const displayName = input.member.displayName || input.member.name;
  const snippet = input.userPrompt.trim().slice(0, 72);
  const safeHint = [
    `Great try, ${displayName}! Study Tutor is in **Socratic Hint Mode**, so I won't give away the final answer directly.`,
    `Let's break down "${snippet}" one small step at a time:`,
    '1. Identify what the question is asking you to find or explain.',
    '2. What is the very first step or clue you can start with?',
    'Share your first step and we will check it together!',
  ].join('\n');

  return {
    text: safeHint,
    filtered: true,
    matchedRule,
  };
}
