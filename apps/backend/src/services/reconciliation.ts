import type { BillCategory, BillCycleRow } from '@secretaria/shared';

export const EXACT_MATCH_TOLERANCE_CENTS = 5; // R$ 0,05 tolerance

export interface OpenCycleCandidate extends BillCycleRow {
  provider_name: string;
  provider_category: BillCategory;
}

export type ReconciliationResult =
  | {
      kind: 'EXACT_UNIQUE_MATCH';
      matchedCycle: OpenCycleCandidate;
      diffCents: number;
    }
  | {
      kind: 'AMBIGUOUS_OR_DIVERGENT';
      reason: 'MULTIPLE_MATCHES' | 'VALUE_DIVERGENCE' | 'AMOUNT_NOT_DETECTED';
      candidates: OpenCycleCandidate[];
    }
  | {
      kind: 'NO_OPEN_CYCLES';
      candidates: [];
    };

/**
 * Evaluates extracted receipt amount against all open cycles (`PDF_CAPTURED`)
 * from the current and previous reference month:
 * - Unique match within ±5 cents (R$ 0,05): automatic reconciliation (`EXACT_UNIQUE_MATCH`)
 * - Multiple matches within ±5 cents OR divergent amount (interest/discount) OR null amount:
 *   returns `AMBIGUOUS_OR_DIVERGENT` so the Telegram bot sends an InlineKeyboard for 1-click confirmation.
 */
export function evaluateReceiptReconciliation(
  extractedAmountCents: number | null,
  openCycles: OpenCycleCandidate[],
  toleranceCents: number = EXACT_MATCH_TOLERANCE_CENTS
): ReconciliationResult {
  if (openCycles.length === 0) {
    return {
      kind: 'NO_OPEN_CYCLES',
      candidates: [],
    };
  }

  if (extractedAmountCents === null || extractedAmountCents <= 0) {
    return {
      kind: 'AMBIGUOUS_OR_DIVERGENT',
      reason: 'AMOUNT_NOT_DETECTED',
      candidates: openCycles,
    };
  }

  const exactMatches: Array<{ cycle: OpenCycleCandidate; diffCents: number }> = [];

  for (const cycle of openCycles) {
    if (cycle.amount_cents !== null && cycle.amount_cents !== undefined) {
      const diff = Math.abs(cycle.amount_cents - extractedAmountCents);
      if (diff <= toleranceCents) {
        exactMatches.push({ cycle, diffCents: diff });
      }
    }
  }

  if (exactMatches.length === 1) {
    return {
      kind: 'EXACT_UNIQUE_MATCH',
      matchedCycle: exactMatches[0].cycle,
      diffCents: exactMatches[0].diffCents,
    };
  }

  if (exactMatches.length > 1) {
    return {
      kind: 'AMBIGUOUS_OR_DIVERGENT',
      reason: 'MULTIPLE_MATCHES',
      candidates: exactMatches.map((m) => m.cycle),
    };
  }

  // Sort open cycles by closest value to the extracted receipt amount for user convenience
  const sortedByProximity = [...openCycles].sort((a, b) => {
    const diffA =
      a.amount_cents !== null ? Math.abs(a.amount_cents - extractedAmountCents) : Number.MAX_SAFE_INTEGER;
    const diffB =
      b.amount_cents !== null ? Math.abs(b.amount_cents - extractedAmountCents) : Number.MAX_SAFE_INTEGER;
    return diffA - diffB;
  });

  return {
    kind: 'AMBIGUOUS_OR_DIVERGENT',
    reason: 'VALUE_DIVERGENCE',
    candidates: sortedByProximity,
  };
}

/**
 * Returns the current and previous reference months (`YYYY-MM`) for querying open bill cycles.
 */
export function getCurrentAndPreviousReferenceMonths(now: Date = new Date()): [string, string] {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1; // 1..12
  const current = `${year}-${String(month).padStart(2, '0')}`;

  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const previous = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;

  return [current, previous];
}

export interface AttachmentReconciliationOption {
  cycleId: string | null;
  providerId: string;
  providerName: string;
  providerCategory: BillCategory;
  referenceMonth: string;
  status: string; // CycleStatus or 'NEW_CYCLE'
  amountCents: number | null;
  matchScore: number;
}

const PROVIDER_STOPWORDS = new Set(['de', 'do', 'da', 'dos', 'das', 'mensal', 'residencial']);

const CATEGORY_VENDOR_ALIASES: Record<BillCategory, string[]> = {
  AGUA: ['saae', 'sabesp', 'agua', 'esgoto', 'saneamento'],
  INTERNET: ['njci', 'net jacarei', 'telecom', 'telecon', 'internet', 'fibra', 'vivo', 'claro'],
  LUZ: ['edp', 'enel', 'cpfl', 'energia', 'eletrica', 'luz'],
  GAS: ['comgas', 'gas', 'naturgy', 'ultragaz'],
  ALUGUEL: ['aluguel', 'imoveis', 'imobiliaria', 'corretagem', 'corret', 'sarturi', 'locacao'],
  CONDOMINIO: ['condominio', 'vista bela', 'sindico', 'condominial'],
  OUTROS: ['iptu', 'prefeitura', 'taxa de lixo', 'lixo'],
};

function normalizeHintText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Scores how strongly a provider matches an extracted beneficiary / document hint string.
 */
export function scoreProviderMatchFromHint(
  provider: { name: string; category: BillCategory },
  hintText: string | null | undefined
): number {
  if (!hintText) return 0;
  const normalizedHint = normalizeHintText(hintText);
  if (!normalizedHint.trim()) return 0;

  let score = 0;

  const nameTokens = normalizeHintText(provider.name)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !PROVIDER_STOPWORDS.has(token));

  for (const token of nameTokens) {
    if (normalizedHint.includes(token)) {
      score += 10;
    }
  }

  const aliases = CATEGORY_VENDOR_ALIASES[provider.category] ?? [];
  for (const alias of aliases) {
    if (normalizedHint.includes(alias)) {
      score += 8;
    }
  }

  return score;
}

/**
 * Builds a ranked list of open cycles and virtual new-cycle options for active providers
 * that do not yet have a cycle in the target month, prioritizing beneficiary matches
 * and amount proximity.
 */
export function buildAttachmentReconciliationOptions(params: {
  openCycles: OpenCycleCandidate[];
  activeProviders: Array<{ id: string; name: string; category: BillCategory }>;
  existingCyclesKeys?: Set<string>;
  extractedAmountCents: number | null;
  extractedMonth: string | null;
  fallbackMonth: string;
  hintText: string | null;
  maxOptions?: number;
}): AttachmentReconciliationOption[] {
  const {
    openCycles,
    activeProviders,
    existingCyclesKeys,
    extractedAmountCents,
    extractedMonth,
    fallbackMonth,
    hintText,
    maxOptions = 8,
  } = params;

  const options: AttachmentReconciliationOption[] = [];
  const coveredProviderMonths = new Set<string>(existingCyclesKeys ?? []);

  for (const cycle of openCycles) {
    coveredProviderMonths.add(`${cycle.provider_id}:${cycle.reference_month}`);
    options.push({
      cycleId: cycle.id,
      providerId: cycle.provider_id,
      providerName: cycle.provider_name,
      providerCategory: cycle.provider_category,
      referenceMonth: cycle.reference_month,
      status: cycle.status,
      amountCents: cycle.amount_cents,
      matchScore: scoreProviderMatchFromHint(
        { name: cycle.provider_name, category: cycle.provider_category },
        hintText
      ),
    });
  }

  const targetMonth = extractedMonth ?? fallbackMonth;
  for (const provider of activeProviders) {
    const key = `${provider.id}:${targetMonth}`;
    if (coveredProviderMonths.has(key)) continue;

    options.push({
      cycleId: null,
      providerId: provider.id,
      providerName: provider.name,
      providerCategory: provider.category,
      referenceMonth: targetMonth,
      status: 'NEW_CYCLE',
      amountCents: null,
      matchScore: scoreProviderMatchFromHint(provider, hintText),
    });
  }

  options.sort((a, b) => {
    if (b.matchScore !== a.matchScore) {
      return b.matchScore - a.matchScore;
    }

    if (extractedAmountCents !== null && extractedAmountCents > 0) {
      const diffA =
        a.amountCents !== null
          ? Math.abs(a.amountCents - extractedAmountCents)
          : Number.MAX_SAFE_INTEGER;
      const diffB =
        b.amountCents !== null
          ? Math.abs(b.amountCents - extractedAmountCents)
          : Number.MAX_SAFE_INTEGER;
      if (diffA !== diffB) {
        return diffA - diffB;
      }
    }

    const aHasCycle = a.cycleId !== null ? 1 : 0;
    const bHasCycle = b.cycleId !== null ? 1 : 0;
    if (bHasCycle !== aHasCycle) {
      return bHasCycle - aHasCycle;
    }

    return b.referenceMonth.localeCompare(a.referenceMonth);
  });

  return options.slice(0, maxOptions);
}
