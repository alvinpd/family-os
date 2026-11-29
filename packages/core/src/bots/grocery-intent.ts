export interface ParsedGroceryIntent {
  matched: boolean;
  items: string[];
  triggerPhrase?: string;
}

const COMPOUND_PHRASES = [
  'half and half',
  'mac and cheese',
  'salt and pepper',
  'oil and vinegar',
  'chips and salsa',
  'peanut butter and jelly',
];

const BLOCKED_FULL_INTENT_PATTERNS = [
  /\border\s+groceries\b/i,
  /\bplace\s+(?:an?\s+)?(?:grocery\s+|delivery\s+)?order\b/i,
  /\bcheckout\b/i,
  /\bapprove\b/i,
  /^\s*(?:please\s+)?(?:remember|save\s+note|create\s+item|add\s+task|add\s+todo|search\s+memory|what\s+do\s+you\s+know\s+about|handoff\s+to)\b/i,
];

const EXPLICIT_LIST_ADD_REGEX =
  /(?:^|\b)(?:please\s+)?(?:add|put)\s+(.+?)\s+(?:to|on|onto|in|into)\s+(?:the\s+)?(?:shared\s+)?(?:grocery|groceries|shopping)(?:\s+list)?\b/i;

const OUT_OF_STOCK_REGEX =
  /(?:^|\b)(?:(?:we(?:'re|’re|\s+are)?|i(?:'m|’m|\s+am)?|they(?:'re|’re|\s+are)?)\s+)?(?:all\s+out\s+of|out\s+of|ran\s+out\s+of|running\s+(?:low|out)\s+(?:on|of)|low\s+on|no\s+more|don(?:'t|’t)\s+have\s+(?:any\s+more|any)|finished\s+(?:the|all\s+the))\s+(.+)/i;

const NEED_BUY_REGEX =
  /(?:^|\b)(?:(?:we|i)\s+)?(?:need\s+to\s+(?:buy|get|pick\s+up|grab)|need\s+(?:more|some)|(?:pick\s+up|grab)\s+(?:some\s+)?|buy\s+|need\s+)(.+)/i;

function stripTrailingQualifiers(input: string): string {
  let result = input.trim();
  const suffixPatterns = [
    /\s*\(original request:[^)]*\)\s*$/i,
    /\s+(?:to|on|onto|in|into)\s+(?:the\s+)?(?:shared\s+)?(?:grocery|groceries|shopping)(?:\s+list)?\s*$/i,
    /\s+(?:from|at)\s+(?:the\s+)?(?:store|grocery\s+store|supermarket|market)\s*$/i,
    /\s+(?:in|from)\s+(?:the\s+)?(?:fridge|refrigerator|pantry|kitchen|freezer)\s*$/i,
    /\s+(?:for\s+(?:dinner|breakfast|lunch|tonight|tomorrow|this\s+week))\s*$/i,
    /,?\s*\b(?:please|thanks|thank\s+you|asap|right\s+now|today|tonight|at\s+home)\b\s*$/i,
    /[!.?]+$/,
  ];

  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of suffixPatterns) {
      const next = result.replace(pattern, '').trim();
      if (next !== result) {
        result = next;
        changed = true;
      }
    }
  }
  return result;
}

function toTitleCaseItem(raw: string): string {
  const words = raw.trim().split(/\s+/).filter(Boolean);
  return words
    .map((word, idx) => {
      const lower = word.toLowerCase();
      if (idx > 0 && (lower === 'and' || lower === 'of' || lower === 'with')) {
        return lower;
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function splitAndNormalizeItems(rawCapture: string): string[] {
  let working = stripTrailingQualifiers(rawCapture);
  if (!working) return [];

  const placeholders = new Map<string, string>();
  COMPOUND_PHRASES.forEach((phrase, idx) => {
    const token = `__COMPOUND_${idx}__`;
    const regex = new RegExp(`\\b${phrase.replace(/\s+/g, '\\s+')}\\b`, 'gi');
    if (regex.test(working)) {
      placeholders.set(token, phrase);
      working = working.replace(regex, token);
    }
  });

  const parts = working
    .split(/,\s*(?:and|plus)\s+|,\s*|\s*;\s*|\s*&\s*|\s+\band\b\s+|\s+\bplus\b\s+/i)
    .map((part) => part.trim())
    .filter(Boolean);

  const items: string[] = [];
  const seen = new Set<string>();

  for (let part of parts) {
    for (const [token, phrase] of placeholders.entries()) {
      part = part.replace(token, phrase);
    }
    part = part
      .replace(/^(?:some|more|any|the|a\s+few|a\s+little|extra)\s+/i, '')
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim();

    if (!part || part.length > 60) continue;
    const wordCount = part.split(/\s+/).length;
    if (wordCount > 5) continue;

    const formatted = toTitleCaseItem(part);
    const key = formatted.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      items.push(formatted);
    }
  }

  return items;
}

/**
 * Extracts natural-language grocery / pantry restock items from household messages.
 *
 * Examples:
 * - `"no more milk and coffee"` -> `["Milk", "Coffee"]`
 * - `"we're out of eggs and sourdough bread"` -> `["Eggs", "Sourdough Bread"]`
 * - `"need bread, butter and apples"` -> `["Bread", "Butter", "Apples"]`
 * - `"add oat milk to grocery list"` -> `["Oat Milk"]`
 */
export function parseGroceryRestockIntent(rawText: string): ParsedGroceryIntent {
  let normalized = rawText.trim();
  if (!normalized) {
    return { matched: false, items: [] };
  }

  // Strip InterBotOrchestrator envelope prefix if present and inspect body lines
  if (/^\[Inter-bot\b/i.test(normalized)) {
    const newlineIdx = normalized.indexOf('\n');
    if (newlineIdx >= 0) {
      normalized = normalized.slice(newlineIdx + 1).trim();
    } else {
      normalized = normalized.replace(/^\[Inter-bot[^\]]*\]\s*/i, '').trim();
    }
  }

  for (const blocked of BLOCKED_FULL_INTENT_PATTERNS) {
    if (blocked.test(normalized)) {
      return { matched: false, items: [] };
    }
  }

  const explicitMatch = EXPLICIT_LIST_ADD_REGEX.exec(normalized);
  if (explicitMatch?.[1]) {
    const items = splitAndNormalizeItems(explicitMatch[1]);
    if (items.length > 0) {
      return { matched: true, items, triggerPhrase: 'explicit_add' };
    }
  }

  const outOfStockMatch = OUT_OF_STOCK_REGEX.exec(normalized);
  if (outOfStockMatch?.[1]) {
    const items = splitAndNormalizeItems(outOfStockMatch[1]);
    if (items.length > 0) {
      return { matched: true, items, triggerPhrase: 'out_of_stock' };
    }
  }

  // Only treat "need ..." / "buy ..." as grocery intent when it isn't a question or action phrase
  if (!normalized.includes('?')) {
    const needMatch = NEED_BUY_REGEX.exec(normalized);
    if (needMatch?.[1]) {
      const candidate = needMatch[1].trim();
      const nonGroceryLead =
        /^(?:to\s+|help\b|a\s+meeting\b|an\s+appointment\b|your\b|you\b|me\b|time\b|someone\b|advice\b)/i;
      if (!nonGroceryLead.test(candidate)) {
        const items = splitAndNormalizeItems(candidate);
        if (items.length > 0) {
          return { matched: true, items, triggerPhrase: 'need_restock' };
        }
      }
    }
  }

  return { matched: false, items: [] };
}
