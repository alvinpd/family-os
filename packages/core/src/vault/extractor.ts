import path from 'node:path';

export interface VaultExtractionResult {
  extractedText: string;
  tags: string[];
  metadata: Record<string, unknown>;
}

export type VaultOcrExtractorHook = (input: {
  filename: string;
  mimeType: string;
  buffer: Buffer;
  preliminaryText: string;
}) => Promise<Partial<VaultExtractionResult>> | Partial<VaultExtractionResult>;

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.htm',
  '.log',
]);

const AUTO_TAG_KEYWORDS = [
  'tax',
  'invoice',
  'receipt',
  'warranty',
  'passport',
  'medical',
  'insurance',
  'school',
  'camp',
  'soccer',
  'utility',
  'mortgage',
  'renewal',
  'expiry',
];

function extractPrintableSegments(buffer: Buffer): string {
  const raw = buffer.toString('utf8');
  const matches = raw.match(/[\x20-\x7E\r\n\t]{3,}/g);
  return matches ? matches.join(' ').replace(/\s+/g, ' ').trim() : '';
}

function isUtf8TextFile(filename: string, mimeType: string): boolean {
  const lowerMime = mimeType.toLowerCase();
  if (
    lowerMime.startsWith('text/') ||
    lowerMime === 'application/json' ||
    lowerMime === 'application/csv' ||
    lowerMime === 'application/xml' ||
    lowerMime.includes('yaml')
  ) {
    return true;
  }
  return TEXT_EXTENSIONS.has(path.extname(filename).toLowerCase());
}

function normalizeDateCandidate(raw: string): string | null {
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (isoMatch) return raw.trim();

  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

function buildPreliminaryText(filename: string, mimeType: string, buffer: Buffer): string {
  let text = isUtf8TextFile(filename, mimeType)
    ? buffer.toString('utf8').trim()
    : extractPrintableSegments(buffer);

  if (mimeType.toLowerCase() === 'application/json' && text) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object') {
        text = `${text}\n${JSON.stringify(parsed, null, 2)}`;
      }
    } catch {
      // Keep raw UTF-8 text if invalid JSON
    }
  }

  return text;
}

export function finalizeDocumentExtraction(input: {
  filename: string;
  preliminaryText: string;
  hookResult?: Partial<VaultExtractionResult>;
  tags?: string[];
  metadata?: Record<string, unknown>;
}): VaultExtractionResult {
  const hookResult = input.hookResult ?? {};
  const combinedText = [input.preliminaryText, hookResult.extractedText]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join('\n')
    .trim();

  const searchCorpus = `${input.filename}\n${combinedText}`;
  const dates = Array.from(
    new Set(
      searchCorpus.match(
        /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4})\b/gi
      ) ?? []
    )
  );

  const amounts = Array.from(
    new Set(searchCorpus.match(/\$\s?\d{1,3}(?:,\d{3})*(?:\.\d{2})?/g) ?? [])
  );

  const expiryRegex =
    /(?:expir(?:y|es|ation)|valid\s+until|due(?:\s+date)?|renew(?:al)?(?:\s+date)?)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4})/i;
  const expiryMatch = expiryRegex.exec(searchCorpus);
  const inferredExpiry = expiryMatch?.[1] ? normalizeDateCandidate(expiryMatch[1]) : null;

  const lowerCorpus = searchCorpus.toLowerCase();
  const inferredTags = AUTO_TAG_KEYWORDS.filter((kw) => lowerCorpus.includes(kw));

  const mergedTags = Array.from(
    new Set(
      [...(input.tags ?? []), ...(hookResult.tags ?? []), ...inferredTags]
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
    )
  );

  const mergedMetadata: Record<string, unknown> = {
    ...(dates.length > 0 ? { dates } : {}),
    ...(amounts.length > 0 ? { amounts } : {}),
    ...(inferredExpiry ? { expiryDate: inferredExpiry } : {}),
    ...(hookResult.metadata ?? {}),
    ...(input.metadata ?? {}),
  };

  return {
    extractedText: combinedText,
    tags: mergedTags,
    metadata: mergedMetadata,
  };
}

export function extractDocumentMetadataSync(input: {
  filename: string;
  mimeType: string;
  buffer: Buffer;
  tags?: string[];
  metadata?: Record<string, unknown>;
}): VaultExtractionResult {
  const preliminaryText = buildPreliminaryText(input.filename, input.mimeType, input.buffer);
  return finalizeDocumentExtraction({
    filename: input.filename,
    preliminaryText,
    tags: input.tags,
    metadata: input.metadata,
  });
}

export async function extractDocumentMetadata(input: {
  filename: string;
  mimeType: string;
  buffer: Buffer;
  tags?: string[];
  metadata?: Record<string, unknown>;
  ocrHook?: VaultOcrExtractorHook;
}): Promise<VaultExtractionResult> {
  const preliminaryText = buildPreliminaryText(input.filename, input.mimeType, input.buffer);

  let hookResult: Partial<VaultExtractionResult> = {};
  if (input.ocrHook) {
    hookResult = await input.ocrHook({
      filename: input.filename,
      mimeType: input.mimeType,
      buffer: input.buffer,
      preliminaryText,
    });
  }

  return finalizeDocumentExtraction({
    filename: input.filename,
    preliminaryText,
    hookResult,
    tags: input.tags,
    metadata: input.metadata,
  });
}
