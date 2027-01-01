import { type BillCategory, type BillCycleRow, formatReferenceMonth } from '@secretaria/shared';
import { extractReferenceMonthFromHint } from './receipt-parser.js';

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
  const current = formatReferenceMonth(now);
  const [year, month] = current.split('-').map((n) => Number.parseInt(n, 10));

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
  dueDate?: string | null;
  dueDayDefault?: number | null;
  barcodeHash?: string | null;
  historicalExpectedAmountCents?: number | null;
  matchedSignals?: string[];
  hasLargeValueDivergence?: boolean;
}

export const AUTO_RECONCILE_MIN_SCORE = 55;
export const AUTO_RECONCILE_MIN_MARGIN = 20;

export interface AttachmentConfidenceResult {
  decision: 'AUTO_RECONCILE' | 'NEEDS_CONFIRMATION';
  selectedOption: AttachmentReconciliationOption | null;
  confidenceScore: number;
  marginScore: number;
  hasLargeValueDivergence: boolean;
  matchedSignals: string[];
  confirmationReason: string | null;
  rankedOptions: AttachmentReconciliationOption[];
}

const PROVIDER_STOPWORDS = new Set([
  'de',
  'do',
  'da',
  'dos',
  'das',
  'mensal',
  'residencial',
  'jacarei',
  'sao',
  'paulo',
  'ltda',
  'epp',
  'servico',
  'autonomo',
]);

const CATEGORY_VENDOR_ALIASES: Record<BillCategory, string[]> = {
  AGUA: ['saae', 'sabesp', 'agua', 'esgoto', 'saneamento'],
  INTERNET: ['njci', 'net jacarei', 'telecom', 'telecon', 'internet', 'fibra', 'vivo', 'claro'],
  LUZ: ['edp', 'enel', 'cpfl', 'energia', 'eletrica', 'luz'],
  GAS: ['comgas', 'gas', 'naturgy', 'ultragaz'],
  ALUGUEL: ['aluguel', 'imoveis', 'imobiliaria', 'corretagem', 'corret', 'sarturi', 'locacao'],
  CONDOMINIO: ['condominio', 'vista bela', 'sindico', 'condominial'],
  OUTROS: ['iptu', 'prefeitura', 'taxa de lixo', 'lixo'],
};

const KNOWN_VENDOR_DOCUMENTS: Record<BillCategory, RegExp[]> = {
  AGUA: [/^48.{6}00016/, /^43776517/],
  INTERNET: [/^50920230/],
  ALUGUEL: [/^64230660/],
  LUZ: [/^02302100/],
  GAS: [/^61856571/],
  CONDOMINIO: [],
  OUTROS: [],
};

function matchesKnownVendorDocument(
  category: BillCategory,
  doc: string | null | undefined
): boolean {
  if (!doc) return false;
  const normalized = doc.replace(/[^0-9*]/g, '');
  if (normalized.length < 8) return false;
  const patterns = KNOWN_VENDOR_DOCUMENTS[category] ?? [];
  return patterns.some((re) => re.test(normalized));
}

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
const UTILITY_EARLY_PAYMENT_CATEGORIES = new Set<BillCategory>([
  'LUZ',
  'GAS',
  'AGUA',
]);

function getPreviousReferenceMonth(referenceMonth: string): string {
  const [yearStr, monthStr] = referenceMonth.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return referenceMonth;
  }
  if (month === 1) {
    return `${year - 1}-12`;
  }
  return `${year}-${String(month - 1).padStart(2, '0')}`;
}

function extractMonthPrefix(isoDate: string | null | undefined): string | null {
  if (!isoDate || !/^\d{4}-(0[1-9]|1[0-2])/.test(isoDate)) return null;
  return isoDate.slice(0, 7);
}

/**
 * Resolves the canonical competence/reference month (`YYYY-MM`) for an invoice or payment receipt.
 * Priority:
 * 1. Explicit month in caption or filename hint (`extractReferenceMonthFromHint`).
 * 2. Explicit `extractedReferenceMonth` (`YYYY-MM`).
 * 3. `COMPROVANTE` with `paidDate` on day 1..12 (ANY category) -> previous month (`M - 1`).
 * 4. `FATURA` of utility categories (`LUZ`, `GAS`, `AGUA`) with `dueDate` on day 1..12 -> previous month (`M - 1`).
 * 5. Otherwise `dueDate` month (for `FATURA`), `paidDate` month (for `COMPROVANTE`), or `fallbackMonth`.
 */
export function resolveCompetenceMonth(params: {
  captionOrFilename?: string | null;
  extractedReferenceMonth?: string | null;
  documentKind: 'COMPROVANTE' | 'FATURA' | 'UNKNOWN';
  paidDate?: string | null;
  dueDate?: string | null;
  category?: BillCategory | null;
  fallbackMonth: string;
  now?: Date;
}): { referenceMonth: string; isExplicit: boolean; reason: string } {
  const {
    captionOrFilename,
    extractedReferenceMonth,
    documentKind,
    paidDate,
    dueDate,
    category,
    fallbackMonth,
    now,
  } = params;

  const hintMonth = extractReferenceMonthFromHint(captionOrFilename, now);
  if (hintMonth) {
    return {
      referenceMonth: hintMonth,
      isExplicit: true,
      reason: 'explicit_caption_or_filename',
    };
  }

  const trimmedExtracted = extractedReferenceMonth?.trim() ?? '';
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(trimmedExtracted)) {
    return {
      referenceMonth: trimmedExtracted,
      isExplicit: true,
      reason: 'explicit_extracted_reference_month',
    };
  }

  const paidDay = extractDayOfMonth(paidDate);
  const paidMonth = extractMonthPrefix(paidDate);
  if (
    documentKind === 'COMPROVANTE' &&
    paidDay !== null &&
    paidDay >= 1 &&
    paidDay <= 12 &&
    paidMonth
  ) {
    return {
      referenceMonth: getPreviousReferenceMonth(paidMonth),
      isExplicit: false,
      reason: 'early_month_payment_shifted_to_previous_month',
    };
  }

  const dueDay = extractDayOfMonth(dueDate);
  const dueMonth = extractMonthPrefix(dueDate);
  if (
    documentKind === 'FATURA' &&
    category &&
    UTILITY_EARLY_PAYMENT_CATEGORIES.has(category) &&
    dueDay !== null &&
    dueDay >= 1 &&
    dueDay <= 12 &&
    dueMonth
  ) {
    return {
      referenceMonth: getPreviousReferenceMonth(dueMonth),
      isExplicit: false,
      reason: 'early_month_utility_due_date_shifted_to_previous_month',
    };
  }

  if (documentKind === 'FATURA' && dueMonth) {
    return {
      referenceMonth: dueMonth,
      isExplicit: false,
      reason: 'invoice_due_date_month',
    };
  }

  if (documentKind === 'COMPROVANTE' && paidMonth) {
    return {
      referenceMonth: paidMonth,
      isExplicit: false,
      reason: 'receipt_paid_date_month',
    };
  }

  return {
    referenceMonth: fallbackMonth,
    isExplicit: false,
    reason: 'fallback_month',
  };
}

export function buildAttachmentReconciliationOptions(params: {
  openCycles: OpenCycleCandidate[];
  activeProviders: Array<{
    id: string;
    name: string;
    category: BillCategory;
    due_day_default?: number | null;
  }>;
  existingCyclesKeys?: Set<string>;
  historicalAmountByProvider?: Map<string, number>;
  extractedAmountCents: number | null;
  extractedMonth: string | null;
  hasExplicitReferenceMonth?: boolean;
  extractedPaidDate?: string | null;
  fallbackMonth: string;
  hintText: string | null;
  maxOptions?: number;
}): AttachmentReconciliationOption[] {
  const {
    openCycles,
    activeProviders,
    existingCyclesKeys,
    historicalAmountByProvider,
    extractedAmountCents,
    extractedMonth,
    hasExplicitReferenceMonth = false,
    extractedPaidDate = null,
    fallbackMonth,
    hintText,
    maxOptions = 8,
  } = params;

  const providerDueDayMap = new Map<string, number | null>(
    activeProviders.map((p) => [p.id, p.due_day_default ?? null])
  );

  const options: AttachmentReconciliationOption[] = [];
  const coveredProviderMonths = new Set<string>(existingCyclesKeys ?? []);
  const providersWithOpenCycle = new Set<string>();

  for (const cycle of openCycles) {
    providersWithOpenCycle.add(cycle.provider_id);
    coveredProviderMonths.add(`${cycle.provider_id}:${cycle.reference_month}`);
    options.push({
      cycleId: cycle.id,
      providerId: cycle.provider_id,
      providerName: cycle.provider_name,
      providerCategory: cycle.provider_category,
      referenceMonth: cycle.reference_month,
      status: cycle.status,
      amountCents: cycle.amount_cents,
      dueDate: cycle.due_date,
      dueDayDefault: providerDueDayMap.get(cycle.provider_id) ?? null,
      barcodeHash: cycle.barcode_hash,
      historicalExpectedAmountCents:
        historicalAmountByProvider?.get(cycle.provider_id) ?? null,
      matchScore: scoreProviderMatchFromHint(
        { name: cycle.provider_name, category: cycle.provider_category },
        hintText
      ),
    });
  }

  const baseTargetMonth = extractedMonth ?? fallbackMonth;
  const paidDay = extractDayOfMonth(extractedPaidDate);
  const paidMonth = extractMonthPrefix(extractedPaidDate);

  for (const provider of activeProviders) {
    // Se já há um ciclo em aberto para o provedor e o documento não trouxe mês de referência explícito,
    // evita criar um ciclo virtual concorrente no mês seguinte (ex.: pagamento nos primeiros dias do mês).
    if (!hasExplicitReferenceMonth && providersWithOpenCycle.has(provider.id)) {
      continue;
    }

    let providerTargetMonth = baseTargetMonth;
    if (
      !hasExplicitReferenceMonth &&
      paidDay !== null &&
      paidDay >= 1 &&
      paidDay <= 12 &&
      paidMonth &&
      baseTargetMonth === paidMonth
    ) {
      providerTargetMonth = getPreviousReferenceMonth(paidMonth);
    }

    const key = `${provider.id}:${providerTargetMonth}`;
    if (coveredProviderMonths.has(key)) continue;

    options.push({
      cycleId: null,
      providerId: provider.id,
      providerName: provider.name,
      providerCategory: provider.category,
      referenceMonth: providerTargetMonth,
      status: 'NEW_CYCLE',
      amountCents: null,
      dueDate: null,
      dueDayDefault: provider.due_day_default ?? null,
      barcodeHash: null,
      historicalExpectedAmountCents:
        historicalAmountByProvider?.get(provider.id) ?? null,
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

function extractDayOfMonth(isoDate: string | null | undefined): number | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}/.test(isoDate)) return null;
  const day = Number.parseInt(isoDate.slice(8, 10), 10);
  return Number.isNaN(day) ? null : day;
}

/**
 * Evaluates multiple document indicators (barcode hash, beneficiary CNPJ/CPF, full name & aliases,
 * amount proximity against cycle/historical average, and due day alignment) to decide whether the bot
 * can auto-reconcile/archive directly or must display confirmation buttons due to ambiguity or large divergence.
 */
export function evaluateAttachmentConfidence(params: {
  options: AttachmentReconciliationOption[];
  extractedAmountCents: number | null;
  extractedDueDate: string | null;
  extractedPaidDate: string | null;
  extractedBeneficiary: string | null;
  extractedBeneficiaryDocument: string | null;
  extractedBarcodeHash: string | null;
  extractedDocumentKind: 'COMPROVANTE' | 'FATURA' | 'UNKNOWN';
  rawHintText: string | null;
}): AttachmentConfidenceResult {
  const {
    options,
    extractedAmountCents,
    extractedDueDate,
    extractedPaidDate,
    extractedBeneficiary,
    extractedBeneficiaryDocument,
    extractedBarcodeHash,
    extractedDocumentKind,
    rawHintText,
  } = params;

  if (options.length === 0) {
    return {
      decision: 'NEEDS_CONFIRMATION',
      selectedOption: null,
      confidenceScore: 0,
      marginScore: 0,
      hasLargeValueDivergence: false,
      matchedSignals: [],
      confirmationReason: 'Nenhuma conta ativa encontrada para conciliação.',
      rankedOptions: [],
    };
  }

  const docDay = extractDayOfMonth(extractedDueDate ?? extractedPaidDate);

  const scoredOptions: AttachmentReconciliationOption[] = options.map((opt) => {
    let score = 0;
    const signals: string[] = [];
    let hasLargeDivergence = false;

    // 1. Exact barcode / linha digitável SHA-256 match
    if (
      extractedBarcodeHash &&
      opt.barcodeHash &&
      extractedBarcodeHash === opt.barcodeHash
    ) {
      score += 100;
      signals.push('Código de barras idêntico');
    }

    // 2. Beneficiary CNPJ / CPF match
    if (matchesKnownVendorDocument(opt.providerCategory, extractedBeneficiaryDocument)) {
      score += 45;
      signals.push('CNPJ/documento do beneficiário');
    }

    // 3. Beneficiary name & vendor alias match
    const beneficiaryScore = extractedBeneficiary
      ? Math.min(
          45,
          scoreProviderMatchFromHint(
            { name: opt.providerName, category: opt.providerCategory },
            extractedBeneficiary
          ) * 2
        )
      : 0;
    const fallbackTextScore =
      beneficiaryScore === 0 && rawHintText
        ? Math.min(
            30,
            scoreProviderMatchFromHint(
              { name: opt.providerName, category: opt.providerCategory },
              rawHintText
            )
          )
        : 0;
    const nameScore = Math.max(beneficiaryScore, fallbackTextScore);
    if (nameScore > 0) {
      score += nameScore;
      signals.push('Nome do beneficiário/provedor');
    }

    // 4. Amount proximity & large divergence detection
    const expectedCents =
      opt.amountCents ?? opt.historicalExpectedAmountCents ?? null;
    if (
      extractedAmountCents !== null &&
      extractedAmountCents > 0 &&
      expectedCents !== null &&
      expectedCents > 0
    ) {
      const absDiff = Math.abs(extractedAmountCents - expectedCents);
      const relDiff = absDiff / expectedCents;

      if (absDiff <= EXACT_MATCH_TOLERANCE_CENTS) {
        score += 35;
        signals.push('Valor exato (±R$ 0,05)');
      } else if (relDiff <= 0.1 || absDiff <= 1500) {
        score += 22;
        signals.push('Valor muito próximo ao esperado');
      } else if (relDiff <= 0.25 || absDiff <= 3000) {
        score += 12;
        signals.push('Valor compatível com histórico');
      } else if (relDiff > 0.45 && absDiff > 5000) {
        score -= 25;
        hasLargeDivergence = true;
      }
    }

    // 5. Due-day alignment (±3 days)
    const targetDay = extractDayOfMonth(opt.dueDate) ?? opt.dueDayDefault ?? null;
    if (docDay !== null && targetDay !== null && Math.abs(docDay - targetDay) <= 3) {
      score += 10;
      signals.push('Data compatível com vencimento');
    }

    return {
      ...opt,
      matchScore: score,
      matchedSignals: signals,
      hasLargeValueDivergence: hasLargeDivergence,
    };
  });

  scoredOptions.sort((a, b) => {
    if (b.matchScore !== a.matchScore) {
      return b.matchScore - a.matchScore;
    }

    if (extractedAmountCents !== null && extractedAmountCents > 0) {
      const expA = a.amountCents ?? a.historicalExpectedAmountCents ?? null;
      const expB = b.amountCents ?? b.historicalExpectedAmountCents ?? null;
      const diffA =
        expA !== null ? Math.abs(expA - extractedAmountCents) : Number.MAX_SAFE_INTEGER;
      const diffB =
        expB !== null ? Math.abs(expB - extractedAmountCents) : Number.MAX_SAFE_INTEGER;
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

  const top = scoredOptions[0];
  const second = scoredOptions[1];
  const marginScore = top.matchScore - (second?.matchScore ?? 0);
  const topHasLargeDivergence = Boolean(top.hasLargeValueDivergence);

  if (topHasLargeDivergence) {
    return {
      decision: 'NEEDS_CONFIRMATION',
      selectedOption: top,
      confidenceScore: top.matchScore,
      marginScore,
      hasLargeValueDivergence: true,
      matchedSignals: top.matchedSignals ?? [],
      confirmationReason:
        'Divergência grande entre o valor do documento e o valor esperado da conta.',
      rankedOptions: scoredOptions,
    };
  }

  const isExactCapturedFallback =
    extractedDocumentKind === 'UNKNOWN' &&
    top.status === 'PDF_CAPTURED' &&
    (top.matchedSignals ?? []).includes('Valor exato (±R$ 0,05)') &&
    marginScore >= AUTO_RECONCILE_MIN_MARGIN;

  if (extractedDocumentKind === 'UNKNOWN' && !isExactCapturedFallback) {
    return {
      decision: 'NEEDS_CONFIRMATION',
      selectedOption: top,
      confidenceScore: top.matchScore,
      marginScore,
      hasLargeValueDivergence: false,
      matchedSignals: top.matchedSignals ?? [],
      confirmationReason:
        'Não foi possível identificar com certeza se o arquivo é fatura ou comprovante.',
      rankedOptions: scoredOptions,
    };
  }

  if (
    top.matchScore >= AUTO_RECONCILE_MIN_SCORE &&
    marginScore >= AUTO_RECONCILE_MIN_MARGIN
  ) {
    return {
      decision: 'AUTO_RECONCILE',
      selectedOption: top,
      confidenceScore: top.matchScore,
      marginScore,
      hasLargeValueDivergence: false,
      matchedSignals: top.matchedSignals ?? [],
      confirmationReason: null,
      rankedOptions: scoredOptions,
    };
  }

  return {
    decision: 'NEEDS_CONFIRMATION',
    selectedOption: top,
    confidenceScore: top.matchScore,
    marginScore,
    hasLargeValueDivergence: false,
    matchedSignals: top.matchedSignals ?? [],
    confirmationReason:
      marginScore < AUTO_RECONCILE_MIN_MARGIN
        ? 'Ambiguidade entre duas ou mais contas candidatas.'
        : 'Confiança insuficiente nos indicadores do documento.',
    rankedOptions: scoredOptions,
  };
}
