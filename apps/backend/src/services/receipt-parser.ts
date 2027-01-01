import { createHash } from 'node:crypto';
import pdfParse from 'pdf-parse';
import { GoogleGenAI } from '@google/genai';
import {
  createSanitizedLogger,
  formatReferenceMonth,
  parseBrlToCents,
  sanitizeLogText,
} from '@secretaria/shared';

const logger = createSanitizedLogger('receipt-parser');

export type DetectedDocumentKind = 'COMPROVANTE' | 'FATURA' | 'UNKNOWN';

export interface ExtractedReceiptData {
  amountCents: number | null;
  paidDate: string | null; // YYYY-MM-DD
  dueDate: string | null; // YYYY-MM-DD
  referenceMonth: string | null; // YYYY-MM
  beneficiaryHint: string | null;
  beneficiaryDocument: string | null;
  payerName: string | null;
  barcodeHash: string | null;
  documentKind: DetectedDocumentKind;
  rawSummary: string;
  consumptionValue?: number | null;
  consumptionUnit?: string | null;
  unitTariffBrl?: number | null;
  taxAmountCents?: number | null;
  tariffFlag?: string | null;
  billingDays?: number | null;
}

export interface ConsumptionMetrics {
  consumptionValue: number | null;
  consumptionUnit: string | null;
  unitTariffBrl: number | null;
  tariffFlag: string | null;
  billingDays: number | null;
}

const MONTH_NAME_MAP: Record<string, string> = {
  jan: '01',
  janeiro: '01',
  fev: '02',
  fevereiro: '02',
  mar: '03',
  marco: '03',
  abr: '04',
  abril: '04',
  mai: '05',
  maio: '05',
  jun: '06',
  junho: '06',
  jul: '07',
  julho: '07',
  ago: '08',
  agosto: '08',
  set: '09',
  setembro: '09',
  out: '10',
  outubro: '10',
  nov: '11',
  novembro: '11',
  dez: '12',
  dezembro: '12',
};

function normalizeAsciiLower(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function parseLocaleDecimal(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return null;
  let normalized = cleaned;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    normalized =
      cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
        ? cleaned.replace(/\./g, '').replace(',', '.')
        : cleaned.replace(/,/g, '');
  } else if (cleaned.includes(',')) {
    normalized = cleaned.replace(',', '.');
  }
  const value = Number.parseFloat(normalized);
  return Number.isFinite(value) ? value : null;
}

function formatValidatedIsoDate(
  yearStr: string,
  monthStr: string,
  dayStr: string
): string | null {
  const year = Number.parseInt(yearStr, 10);
  const month = Number.parseInt(monthStr, 10);
  const day = Number.parseInt(dayStr, 10);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 2000 ||
    year > 2099 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Extracts monetary values in cents from raw text (PDF or OCR) by looking for
 * keywords like "Valor Pago", "Valor Cobrado", "Valor do Documento", or general R$ patterns.
 */
export function extractAmountCentsFromText(text: string): number | null {
  if (!text) return null;

  // Priority 1: Explicit payment / charged amount patterns (supports multiline values)
  const priority1Matches = [
    ...text.matchAll(
      /(?:valor\s*(?:pago|total|do\s*pagamento|cobrado|da\s*transa[cç][aã]o)|total\s*a\s*pagar)\s*[:\-]?\s*(?:\r?\n\s*)?(?:R\$\s*)?([\d.]+,\d{2})/gi
    ),
  ];
  for (const m of priority1Matches) {
    if (m[1]) {
      const cents = parseBrlToCents(m[1]);
      if (cents && cents > 0) return cents;
    }
  }

  // Priority 2: Boleto "Valor do Documento" (frequently lacks R$ prefix)
  const priority2Matches = [
    ...text.matchAll(
      /(?:\(=\)\s*)?valor\s*do\s*documento\s*[:\-]?\s*(?:\r?\n\s*)?(?:R\$\s*)?([\d.]+,\d{2})/gi
    ),
  ];
  for (const m of priority2Matches) {
    if (m[1]) {
      const cents = parseBrlToCents(m[1]);
      if (cents && cents > 0) return cents;
    }
  }

  // Priority 3: Labeled standalone "Valor:" / "Total:" (e.g., Santander & Mercado Pago receipts)
  const priority3Matches = [
    ...text.matchAll(
      /(?:^|\r?\n)\s*(?:valor|total)\s*[:\-]\s*(?:\r?\n\s*)?(?:R\$\s*)?([\d.]+,\d{2})/gi
    ),
  ];
  for (const m of priority3Matches) {
    if (m[1]) {
      const cents = parseBrlToCents(m[1]);
      if (cents && cents > 0) return cents;
    }
  }

  // Priority 4: All R$ occurrences - pick the first positive amount
  const allMatches = [...text.matchAll(/R\$\s*([\d.]+,\d{2})/gi)];
  const amounts = allMatches
    .map((m) => parseBrlToCents(m[1]))
    .filter((v): v is number => v !== null && v > 0);

  if (amounts.length === 0) return null;
  return amounts[0];
}

/**
 * Extracts a date (DD/MM/YYYY -> YYYY-MM-DD) from receipt text.
 * Kept for backward compatibility; prefer `extractPaidDateFromText` for payment dates.
 */
export function extractDateFromText(text: string): string | null {
  const match = text.match(/\b(0[1-9]|[12]\d|3[01])\/(0[1-9]|1[0-2])\/(20\d{2})\b/);
  if (!match) return null;
  const [, day, month, year] = match;
  return `${year}-${month}-${day}`;
}

/**
 * Strictly extracts an explicit payment date (YYYY-MM-DD) from labeled payment lines.
 * Never returns arbitrary dates such as emission, reading, presentation, or due dates.
 */
export function extractPaidDateFromText(text: string): string | null {
  if (!text) return null;

  const labeledPatterns = [
    /(?:data\s*(?:do|de)\s*pagamento|pago\s*em|pagamento\s*efetuado(?:\s*em)?|efetivado\s*em|realizado\s*em)\s*[:\-]?\s*(?:\r?\n\s*)?(0?[1-9]|[12]\d|3[01])[\/.](0?[1-9]|1[0-2])[\/.](20\d{2})/i,
    /(?:data\s*(?:da|de)\s*transa[cç][aã]o|data\s*\/\s*hora(?:\s*(?:da|de)\s*transa[cç][aã]o)?|data\s+e\s+hora(?:\s*(?:da|de)\s*transa[cç][aã]o)?)\s*[:\-]?\s*(?:\r?\n\s*)?(0?[1-9]|[12]\d|3[01])[\/.](0?[1-9]|1[0-2])[\/.](20\d{2})/i,
    /(?:^|\r?\n)\s*pagamento\s*[:\-]?\s*(?:\r?\n\s*)?(0?[1-9]|[12]\d|3[01])[\/.](0?[1-9]|1[0-2])[\/.](20\d{2})/i,
  ];

  for (const pattern of labeledPatterns) {
    const match = text.match(pattern);
    if (match) {
      const iso = formatValidatedIsoDate(match[3], match[2], match[1]);
      if (iso) return iso;
    }
  }

  // Portuguese written date on explicit payment label or directly under Mercado Pago receipt header
  const writtenPatterns = [
    /(?:data\s*(?:do|de)\s*pagamento|pago\s*em|pagamento\s*efetuado(?:\s*em)?|efetivado\s*em|realizado\s*em|data\s*(?:da|de)\s*transa[cç][aã]o)\s*[:\-]?\s*(?:\r?\n\s*)?(?:[^\r\n,]{0,20},\s*)?(0?[1-9]|[12]\d|3[01])\s*(?:de\s+|\/)\s*([a-zçãéêíóôú]{3,12})\s*(?:de\s+|\/)\s*(20\d{2})/i,
    /comprovante\s+(?:de\s+|do\s+)?(?:pagamento|pix)[^\r\n]*\r?\n\s*(?:[^\r\n,]{0,24},\s*)?(0?[1-9]|[12]\d|3[01])\s*(?:de\s+|\/)\s*([a-zçãéêíóôú]{3,12})\s*(?:de\s+|\/)\s*(20\d{2})/i,
  ];

  for (const pattern of writtenPatterns) {
    const match = text.match(pattern);
    if (match) {
      const monthKey = normalizeAsciiLower(match[2]);
      const monthNum = MONTH_NAME_MAP[monthKey];
      if (monthNum) {
        const iso = formatValidatedIsoDate(match[3], monthNum, match[1]);
        if (iso) return iso;
      }
    }
  }

  return null;
}

/**
 * Classifies whether extracted document text (plus optional caption/filename hint)
 * corresponds to a payment receipt (`COMPROVANTE`) or an unpaid invoice/boleto (`FATURA`).
 */
export function detectDocumentKindFromText(
  text: string,
  hintLabel?: string | null
): DetectedDocumentKind {
  const safeText = text ?? '';
  const safeHint = hintLabel ?? '';

  // Strong COMPROVANTE signals in document text take precedence over boleto/fatura words
  // (e.g., Mercado Pago receipts contain "Titular do boleto" and "Código de barras").
  const strongComprovantePatterns = [
    /comprovante/i,
    /recibo\s+de\s+pagamento/i,
    /autentica[cç][aã]o\s*banc[aá]ria/i,
    /c[oó]digo\s*de\s*autentica[cç][aã]o/i,
    /n\.?[º°o]?\s*de\s*opera[cç][aã]o/i,
    /mercado\s*pago/i,
    /meio\s*de\s*pagamento/i,
    /pessoa\s*que\s*pagou/i,
    /pagamento\s*efetuado/i,
    /comprovante\s*pix/i,
    /id\s*(?:da|de|\/)\s*transa[cç][aã]o/i,
    /\be2e\d{10,}/i,
    /data\s*(?:de|do)\s*pagamento\s*[:\-]?\s*\r?\n?\s*\d{2}[\/.]\d{2}[\/.]20\d{2}/i,
  ];
  if (safeText && strongComprovantePatterns.some((re) => re.test(safeText))) {
    return 'COMPROVANTE';
  }

  // Caption/filename hint check (when no strong comprovante signal matched in text)
  if (safeHint.trim()) {
    const normalizedHint = normalizeAsciiLower(safeHint);
    const hasReciboDoPagador = /\brecibo\s+do\s+pagador\b/.test(normalizedHint);
    const hasHintComprovante =
      /\bcomprovante\b/.test(normalizedHint) ||
      (!hasReciboDoPagador && /\brecibo\b/.test(normalizedHint));
    if (hasHintComprovante) {
      return 'COMPROVANTE';
    }
    if (/\b(?:boleto|fatura)\b/.test(normalizedHint)) {
      return 'FATURA';
    }
  }

  const faturaPatterns = [
    /documento\s+auxiliar\s+da\s+nota\s+fiscal/i,
    /\bdanfgas\b|\bdanfe\b/i,
    /nota\s+fiscal\s*\/\s*conta\s+de/i,
    /m[eê]s\s*(?:de\s*)?refer[eê]ncia/i,
    /valor\s+total\s+a\s+pagar/i,
    /recibo\s*do\s*pagador/i,
    /ficha\s*de\s*compensa[cç][aã]o/i,
    /pag[aá]vel\s*preferencialmente/i,
    /valor\s*do\s*documento/i,
    /nosso\s*n[uú]mero/i,
    /segunda\s*via/i,
    /\bboleto\b/i,
    /\bfatura\b/i,
    /conta\s*de\s*(?:energia|luz|[aá]gua|g[aá]s)/i,
  ];
  if (safeText && faturaPatterns.some((re) => re.test(safeText))) {
    return 'FATURA';
  }

  // Weak fallback: only match "valor pago" as a field label followed by R$
  // (avoids false positives on fine print like "Sobre o valor pago após o vencimento...")
  if (
    safeText &&
    /(?:^|\r?\n)\s*valor\s*pago\s*[:\-]?\s*(?:\r?\n\s*)?R\$/i.test(safeText)
  ) {
    return 'COMPROVANTE';
  }

  return 'UNKNOWN';
}

const BENEFICIARY_HEADER_STOPWORDS = [
  'cnpj',
  'cpf',
  'institui',
  'documento',
  'código',
  'codigo',
  'agência',
  'agencia',
  'pagador',
];

function sanitizeBeneficiaryLine(rawLine: string): string | null {
  const cleaned = rawLine
    .replace(/\s*-\s*\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length < 3) return null;
  const lower = cleaned.toLowerCase();
  if (BENEFICIARY_HEADER_STOPWORDS.some((word) => lower.startsWith(word))) {
    return null;
  }
  return cleaned;
}

/**
 * Extracts beneficiary/payee name from Brazilian bank receipts and boletos.
 */
export function extractBeneficiaryFromText(text: string): string | null {
  if (!text) return null;

  const patterns = [
    /nome\s+do\s+benefici[aá]rio\s+final\s*[:\-]?\s*\r?\n?\s*([^\r\n]+)/i,
    /nome\s+do\s+benefici[aá]rio\s*[:\-]?\s*\r?\n?\s*([^\r\n]+)/i,
    /dados\s+do\s+recebedor[\s\S]{0,120}?\bpara\b\s*[:\-]?\s*\r?\n?\s*([^\r\n]+)/i,
    /(?:^|\r?\n)\s*(?:benefici[aá]rio|recebedor|favorecido|cedente|empresa)\s*[:\-]?\s*\r?\n?\s*([^\r\n]+)/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const candidate = sanitizeBeneficiaryLine(match[1]);
      if (candidate) return candidate;
    }
  }

  return null;
}

export function extractReferenceMonthFromText(text: string): string | null {
  if (!text) return null;

  const namedMatch = text.match(
    /(?:m[eê]s\s*(?:de\s*)?refer[eê]ncia|m[eê]s\s*ref\.?|compet[eê]ncia|refer[eê]ncia)\s*[:.\-]?\s*\r?\n?\s*([a-zçãéêíóôú]{3,12})\s*[\/.\-]\s*(20\d{2})/i
  );
  if (namedMatch) {
    const rawMonth = normalizeAsciiLower(namedMatch[1]);
    const monthNum = MONTH_NAME_MAP[rawMonth];
    if (monthNum) {
      return `${namedMatch[2]}-${monthNum}`;
    }
  }

  const numericMatch = text.match(
    /(?:m[eê]s\s*(?:de\s*)?refer[eê]ncia|m[eê]s\s*ref\.?|compet[eê]ncia|refer[eê]ncia)\s*[:.\-]?\s*\r?\n?\s*(0?[1-9]|1[0-2])\s*[\/.\-]\s*(20\d{2})/i
  );
  if (numericMatch) {
    return `${numericMatch[2]}-${numericMatch[1].padStart(2, '0')}`;
  }

  // EDP-style compact header lines like "NOV/202609/12/2026R$ 400,45"
  const compactMonthHeader = text.match(
    /(?:^|\r?\n)\s*(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)\s*\/\s*(20\d{2})(?=\d{2}[\/.]\d{2}[\/.]20\d{2}|\s|$)/i
  );
  if (compactMonthHeader) {
    const monthNum = MONTH_NAME_MAP[normalizeAsciiLower(compactMonthHeader[1])];
    if (monthNum) {
      return `${compactMonthHeader[2]}-${monthNum}`;
    }
  }

  return null;
}

/**
 * Extracts competence month (`YYYY-MM`) from a caption or filename hint such as
 * "GAS NOVEMBRO", "ÁGUA NOVEMBRO", "Comprovante aluguel NOVEMBRO", "2026-11", or "11/2026".
 * When `now` is in Jan/Feb and the hint names Nov/Dec without a year, rolls back to `year - 1`.
 */
export function extractReferenceMonthFromHint(
  hint: string | null | undefined,
  now: Date = new Date()
): string | null {
  if (!hint) return null;
  const normalized = normalizeAsciiLower(hint).trim();
  if (!normalized) return null;

  // 1. Explicit ISO YYYY-MM
  const isoMatch = normalized.match(/(?:^|[^0-9])(20\d{2})-(0[1-9]|1[0-2])(?:[^0-9]|$)/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}`;
  }

  // 2. Explicit MM/YYYY, MM-YYYY, or MM.YYYY
  const numericMatch = normalized.match(
    /(?:^|[^0-9])(0?[1-9]|1[0-2])\s*[\/.-]\s*(20\d{2})(?:[^0-9]|$)/
  );
  if (numericMatch) {
    return `${numericMatch[2]}-${numericMatch[1].padStart(2, '0')}`;
  }

  // 3. Portuguese month name with explicit year (e.g., "nov/2026", "novembro de 2026")
  const namedWithYear = normalized.match(
    /\b(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)\b\s*(?:de\s+|\/|\s|-|_|\.)+\s*(20\d{2})\b/
  );
  if (namedWithYear) {
    const monthNum = MONTH_NAME_MAP[namedWithYear[1]];
    if (monthNum) {
      return `${namedWithYear[2]}-${monthNum}`;
    }
  }

  // 4. Standalone Portuguese month name without year (with Jan/Feb rollover for Nov/Dec)
  const namedOnly = normalized.match(
    /(?:^|[^a-z])(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)(?:[^a-z]|$)/
  );
  if (namedOnly) {
    const monthNum = MONTH_NAME_MAP[namedOnly[1]];
    if (monthNum) {
      const parsedMonth = Number.parseInt(monthNum, 10);
      const [currentYear, currentMonth] = formatReferenceMonth(now)
        .split('-')
        .map((n) => Number.parseInt(n, 10));
      const year = currentMonth <= 2 && parsedMonth >= 11 ? currentYear - 1 : currentYear;
      return `${year}-${monthNum}`;
    }
  }

  return null;
}

/**
 * Extracts explicit due date (`Data de Vencimento` / `Vencimento`) in YYYY-MM-DD.
 */
export function extractDueDateFromText(text: string): string | null {
  if (!text) return null;

  const labeledMatch = text.match(
    /(?:data\s*de\s*)?vencimento\s*[:\-]?\s*\r?\n?\s*(0[1-9]|[12]\d|3[01])[\/.](0[1-9]|1[0-2])[\/.](20\d{2})/i
  );
  if (labeledMatch) {
    return formatValidatedIsoDate(labeledMatch[3], labeledMatch[2], labeledMatch[1]);
  }

  // EDP-style compact summary row: "NOV/202609/12/2026R$ 400,45"
  const compactEdpMatch = text.match(
    /(?:jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)\/20\d{2}\s*(0[1-9]|[12]\d|3[01])[\/.](0[1-9]|1[0-2])[\/.](20\d{2})\s*R\$/i
  );
  if (compactEdpMatch) {
    return formatValidatedIsoDate(
      compactEdpMatch[3],
      compactEdpMatch[2],
      compactEdpMatch[1]
    );
  }

  return null;
}

/**
 * Extracts utility consumption BI metrics (kWh / m³, unit tariff, tariff flag, billing days)
 * from raw invoice text.
 */
export function extractConsumptionMetricsFromText(text: string): ConsumptionMetrics {
  const empty: ConsumptionMetrics = {
    consumptionValue: null,
    consumptionUnit: null,
    unitTariffBrl: null,
    tariffFlag: null,
    billingDays: null,
  };
  if (!text) return empty;

  let consumptionValue: number | null = null;
  let consumptionUnit: string | null = null;
  let unitTariffBrl: number | null = null;
  let tariffFlag: string | null = null;
  let billingDays: number | null = null;

  // 1. Consumption & unit (kWh or m³)
  const kwhPatterns = [
    /tusd\s*-\s*consumo\s*kwh\s*(\d{1,5},\d{2,4})/i,
    /consumo\s*(?:em\s*)?\(?kwh\)?\s*[:\-]?\s*(\d{1,5}(?:[.,]\d{1,4})?)/i,
    /\b(\d{1,5}(?:,\d{1,4})?)\s*kwh\b/i,
  ];
  for (const pattern of kwhPatterns) {
    const match = text.match(pattern);
    const val = parseLocaleDecimal(match?.[1]);
    if (val !== null && val > 0 && val < 50000) {
      consumptionValue = val;
      consumptionUnit = 'kWh';
      break;
    }
  }

  if (consumptionValue === null) {
    const m3Patterns = [
      /consumo\s*\r?\n?\s*corrigido\s*\(m[³3]\)\s*[:\-]?\s*\r?\n?\s*(\d{1,5}(?:,\d{1,4})?)/i,
      /consumo\s*(?:em\s*)?\(?m[³3]\)?\s*[:\-]?\s*(\d{1,5}(?:,\d{1,4})?)/i,
      /\b(\d{1,5}(?:,\d{1,4})?)\s*m[³3]\b/i,
    ];
    for (const pattern of m3Patterns) {
      const match = text.match(pattern);
      const val = parseLocaleDecimal(match?.[1]);
      if (val !== null && val > 0 && val < 10000) {
        consumptionValue = val;
        consumptionUnit = 'm³';
        break;
      }
    }
  }

  // 2. Unit tariff (BRL per unit)
  const tusdMatch = text.match(/tusd\s*-\s*consumo\s*kwh\s*\d{1,5},\d{2,4}(\d{1,3},\d{4,8})/i);
  const teMatch = text.match(/te\s*-\s*consumo\s*kwh\s*\d{1,5},\d{2,4}(\d{1,3},\d{4,8})/i);
  const tusdVal = parseLocaleDecimal(tusdMatch?.[1]);
  const teVal = parseLocaleDecimal(teMatch?.[1]);
  if (tusdVal !== null && teVal !== null) {
    unitTariffBrl = Number((tusdVal + teVal).toFixed(6));
  } else {
    const tariffPatterns = [
      /tarifa\s*\r?\n?\s*aplicada\s*\(R\$\)\s*[:\-]?\s*\r?\n?\s*(\d{1,4}(?:,\d{2,8})?)/i,
      /tarifa\s*(?:unit[aá]ria|aplicada)\s*[:\-]?\s*(?:R\$\s*)?(\d{1,4},\d{2,8})/i,
    ];
    for (const pattern of tariffPatterns) {
      const match = text.match(pattern);
      const val = parseLocaleDecimal(match?.[1]);
      if (val !== null && val > 0 && val < 1000) {
        unitTariffBrl = val;
        break;
      }
    }
  }

  // 3. Electricity tariff flag (bandeira)
  const flagMatch = text.match(
    /bandeira(?:\s+tarif[aá]ria)?\s*[:\-]?\s*(verde|amarela|vermelha(?:\s*(?:p(?:atamar)?\s*)?([12]))?)/i
  );
  if (flagMatch) {
    const base = normalizeAsciiLower(flagMatch[1]);
    if (base.startsWith('verde')) tariffFlag = 'VERDE';
    else if (base.startsWith('amarela')) tariffFlag = 'AMARELA';
    else if (flagMatch[2] === '1') tariffFlag = 'VERMELHA_1';
    else if (flagMatch[2] === '2') tariffFlag = 'VERMELHA_2';
    else tariffFlag = 'VERMELHA';
  } else {
    const standaloneFlag = text.match(/(?:^|\r?\n)\s*(verde|amarela|vermelha)\s*:/i);
    if (standaloneFlag) {
      tariffFlag = standaloneFlag[1].toUpperCase();
    }
  }

  // 4. Billing days (avoid matching late-payment fine clauses like "após 15 dias")
  const daysPatterns = [
    /dias\s+de\s+consumo\s*[:\-]?\s*(\d{1,2})\s*dias?/i,
    /\d{2}[\/.]\d{2}[\/.]20\d{2}\s*(?:a|at[eé]|-)\s*\d{2}[\/.]\d{2}[\/.]20\d{2}\s*[-–]\s*(\d{1,2})\s*dias?/i,
    /(?:per[ií]odo|leitura|faturamento)[^\r\n]{0,40}\b(\d{2})\s*dias?\b/i,
  ];
  for (const pattern of daysPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const days = Number.parseInt(match[1], 10);
      if (days >= 15 && days <= 45) {
        billingDays = days;
        break;
      }
    }
  }

  return {
    consumptionValue,
    consumptionUnit,
    unitTariffBrl,
    tariffFlag,
    billingDays,
  };
}

/**
 * Extracts beneficiary CNPJ/CPF (formatted or masked, e.g. `48.***.***\/0001-6*` or `64.230.660/0001-41`).
 */
export function extractBeneficiaryDocumentFromText(text: string): string | null {
  if (!text) return null;

  const patterns = [
    /documento\s+do\s+benefici[aá]rio(?:\s+final)?\s*[:\-]?\s*\r?\n?\s*([0-9.*\/-]{11,20})/i,
    /dados\s+do\s+recebedor[\s\S]{0,180}?\bcnpj\b\s*[:\-]?\s*\r?\n?\s*([0-9.*\/-]{11,20})/i,
    /benefici[aá]rio[\s\S]{0,140}?(\d{2}\.[0-9*]{3}\.[0-9*]{3}\/\d{4}-[0-9*]{2})/i,
    /\bcnpj\b\s*[:\-]?\s*\r?\n?\s*(\d{2}\.[0-9*]{3}\.[0-9*]{3}\/\d{4}-[0-9*]{2})/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      return match[1].trim();
    }
  }

  return null;
}

/**
 * Extracts payer full name (`Nome do pagador`, `Dados do pagador -> De`, or `Pagador: ...`).
 */
export function extractPayerNameFromText(text: string): string | null {
  if (!text) return null;

  const patterns = [
    /nome\s+do\s+pagador(?:\s+final)?\s*[:\-]?\s*\r?\n?\s*([^\r\n]+)/i,
    /dados\s+do\s+pagador[\s\S]{0,80}?\bde\b\s*[:\-]?\s*\r?\n?\s*([^\r\n]+)/i,
    /(?:^|\r?\n)\s*pagador\s*[:\-]\s*([^\r\n]+)/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const cleaned = match[1]
        .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b.*$/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned.length >= 3) return cleaned;
    }
  }

  return null;
}

/**
 * Extracts a 44-48 digit boleto/concessionária barcode or linha digitável and returns its SHA-256 hash.
 */
export function extractBarcodeHashFromText(text: string): string | null {
  if (!text) return null;

  const patterns = [
    // Standard 47-digit Brazilian bank boleto linha digitável (avoids prefixing bank code like "033-7")
    /\b\d{5}\.\d{5}\s+\d{5}\.\d{6}\s+\d{5}\.\d{6}\s+\d\s+\d{14}\b/,
    // Standard 48-digit utility/tax (concessionária) barcode (delimited or contiguous from pdf-parse)
    /\b\d{11}[-\s]?\d[\s.]+\d{11}[-\s]?\d[\s.]+\d{11}[-\s]?\d[\s.]+\d{11}[-\s]?\d\b/,
    /\b\d{47,48}\b/,
    // Generic 44-48 digit delimited barcode fallback (excluding 44-digit NF-e chave de acesso when possible)
    /(?<!\d)(?:\d[\s.-]*){43,47}\d(?!\d)/,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[0]) {
      const digitsOnly = match[0].replace(/\D/g, '');
      if (digitsOnly.length >= 44 && digitsOnly.length <= 48) {
        return createHash('sha256').update(digitsOnly).digest('hex');
      }
    }
  }

  return null;
}

function normalizeGeminiDocumentKind(raw?: string | null): DetectedDocumentKind {
  const normalized = (raw ?? '').trim().toUpperCase();
  if (normalized === 'COMPROVANTE' || normalized === 'FATURA') {
    return normalized;
  }
  return 'UNKNOWN';
}

const GEMINI_RECEIPT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    amount_brl: {
      type: ['string', 'null'],
      description: 'Valor monetário principal em reais no formato "123,45", ou null se ausente.',
    },
    paid_date: {
      type: ['string', 'null'],
      description: 'Data explícita do pagamento efetuado (YYYY-MM-DD) apenas para comprovantes, ou null.',
    },
    due_date: {
      type: ['string', 'null'],
      description: 'Data de vencimento explícita (YYYY-MM-DD), ou null.',
    },
    reference_month: {
      type: ['string', 'null'],
      description: 'Mês de referência/competência explícito (YYYY-MM), ou null.',
    },
    beneficiary: {
      type: ['string', 'null'],
      description: 'Nome do recebedor/beneficiário, ou null.',
    },
    beneficiary_document: {
      type: ['string', 'null'],
      description: 'CNPJ do beneficiário (não incluir CPF do pagador), ou null.',
    },
    payer_name: {
      type: ['string', 'null'],
      description: 'Nome do pagador sem CPF, ou null.',
    },
    document_kind: {
      type: 'string',
      enum: ['COMPROVANTE', 'FATURA', 'UNKNOWN'],
      description: 'COMPROVANTE para pagamentos já realizados (incl. Mercado Pago mesmo se mencionar boleto), FATURA para boletos/contas em aberto.',
    },
    consumption_value: {
      type: ['number', 'null'],
      description: 'Consumo numérico (ex.: 383 para kWh ou 1.955 para m³), ou null.',
    },
    consumption_unit: {
      type: ['string', 'null'],
      description: 'Unidade de consumo (ex.: "kWh", "m³"), ou null.',
    },
    unit_tariff_brl: {
      type: ['number', 'null'],
      description: 'Tarifa unitária aplicada em R$ por unidade, ou null.',
    },
    tax_amount_brl: {
      type: ['string', 'null'],
      description: 'Total de tributos/impostos em reais no formato "12,34", ou null.',
    },
    tariff_flag: {
      type: ['string', 'null'],
      description: 'Bandeira tarifária (VERDE, AMARELA, VERMELHA_1, VERMELHA_2), ou null.',
    },
    billing_days: {
      type: ['integer', 'null'],
      description: 'Quantidade de dias do ciclo de leitura/consumo, ou null.',
    },
  },
  required: [
    'amount_brl',
    'paid_date',
    'due_date',
    'reference_month',
    'beneficiary',
    'beneficiary_document',
    'payer_name',
    'document_kind',
    'consumption_value',
    'consumption_unit',
    'unit_tariff_brl',
    'tax_amount_brl',
    'tariff_flag',
    'billing_days',
  ],
  additionalProperties: false,
} as const;

interface GeminiReceiptJson {
  amount_brl?: string | number | null;
  paid_date?: string | null;
  due_date?: string | null;
  reference_month?: string | null;
  beneficiary?: string | null;
  beneficiary_document?: string | null;
  payer_name?: string | null;
  document_kind?: string | null;
  consumption_value?: number | null;
  consumption_unit?: string | null;
  unit_tariff_brl?: number | null;
  tax_amount_brl?: string | number | null;
  tariff_flag?: string | null;
  billing_days?: number | null;
}

/**
 * Parses a receipt or boleto document (Image or PDF) using `@google/genai` (`gemini-helium`)
 * via the Interactions API (`ai.interactions.create`) with strict JSON schema output.
 * Falls back to `ai.models.generateContent` only if `interactions.create` is unavailable on a mocked client.
 */
export async function parseDocumentWithGemini(
  buffer: Buffer,
  mimeType: string,
  apiKey?: string,
  hintLabel?: string
): Promise<ExtractedReceiptData> {
  const key = apiKey ?? process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error('GEMINI_API_KEY não configurada para OCR de comprovantes e faturas.');
  }

  const ai = new GoogleGenAI({ apiKey: key });
  const sanitizedHint = hintLabel ? sanitizeLogText(hintLabel).slice(0, 180) : '';

  const promptLines = [
    'Você é um extrator financeiro rigoroso de comprovantes e boletos/faturas brasileiras (PIX, Mercado Pago, boleto, débito, DANFGAS, DANFE, conta de energia/água/gás).',
    'Use "COMPROVANTE" para qualquer recibo/comprovante de pagamento já efetuado (incluindo Mercado Pago, mesmo quando o texto citar "Titular do boleto" ou "Código de barras").',
    'Use "FATURA" para boletos/faturas/notas fiscais em aberto.',
    'Nunca invente datas: preencha paid_date apenas se houver data explícita de pagamento efetuado; preencha due_date apenas se houver data de vencimento explícita.',
    'Extraia métricas de consumo/tarifa/tributos/bandeira/dias quando constarem no documento.',
    'Nunca inclua CPF do pagador na resposta.',
  ];
  if (sanitizedHint) {
    promptLines.push(`Dica opcional de legenda/nome do arquivo: "${sanitizedHint}".`);
  }
  const prompt = promptLines.join('\n');
  const b64 = buffer.toString('base64');

  let rawText = '';
  const interactionsApi = (ai as unknown as {
    interactions?: {
      create?: (params: Record<string, unknown>) => Promise<{ output_text?: string }>;
    };
  }).interactions;

  if (typeof interactionsApi?.create === 'function') {
    const mediaBlock = mimeType.startsWith('image/')
      ? ({ type: 'image', data: b64, mime_type: mimeType } as const)
      : ({ type: 'document', data: b64, mime_type: mimeType } as const);

    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      input: [{ type: 'text', text: prompt }, mediaBlock],
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: GEMINI_RECEIPT_JSON_SCHEMA,
      },
    });
    rawText = (interaction.output_text ?? '').trim();
  } else {
    // Runtime fallback strictly for mocked clients without `interactions.create`
    const response = await ai.models.generateContent({
      model: 'gemini-helium',
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType,
                data: b64,
              },
            },
          ],
        },
      ],
    });
    rawText = (response.text ?? '').trim();
  }

  logger.info('Resposta de OCR Gemini recebida com sucesso');

  try {
    const cleanedJson = rawText
      .replace(/^```json\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const parsed = JSON.parse(cleanedJson) as GeminiReceiptJson;

    const amountCents =
      typeof parsed.amount_brl === 'number'
        ? Math.round(parsed.amount_brl * 100)
        : parsed.amount_brl
          ? parseBrlToCents(String(parsed.amount_brl))
          : null;

    const taxAmountCents =
      typeof parsed.tax_amount_brl === 'number'
        ? Math.round(parsed.tax_amount_brl * 100)
        : parsed.tax_amount_brl
          ? parseBrlToCents(String(parsed.tax_amount_brl))
          : null;

    const normalizedReferenceMonth =
      parsed.reference_month && /^\d{4}-(0[1-9]|1[0-2])$/.test(parsed.reference_month.trim())
        ? parsed.reference_month.trim()
        : extractReferenceMonthFromText(rawText) ?? extractReferenceMonthFromHint(hintLabel);

    const normalizedPaidDate =
      parsed.paid_date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.paid_date.trim())
        ? parsed.paid_date.trim()
        : null;
    const normalizedDueDate =
      parsed.due_date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.due_date.trim())
        ? parsed.due_date.trim()
        : null;

    const parsedKind = normalizeGeminiDocumentKind(parsed.document_kind);

    return {
      amountCents,
      paidDate: normalizedPaidDate,
      dueDate: normalizedDueDate,
      referenceMonth: normalizedReferenceMonth,
      beneficiaryHint: parsed.beneficiary ?? null,
      beneficiaryDocument: parsed.beneficiary_document ?? null,
      payerName: parsed.payer_name ?? null,
      barcodeHash: extractBarcodeHashFromText(rawText),
      documentKind:
        parsedKind === 'UNKNOWN' ? detectDocumentKindFromText(rawText, hintLabel) : parsedKind,
      rawSummary: `OCR Gemini: beneficiary=${parsed.beneficiary ?? 'N/A'}`,
      consumptionValue:
        typeof parsed.consumption_value === 'number' && Number.isFinite(parsed.consumption_value)
          ? parsed.consumption_value
          : null,
      consumptionUnit: parsed.consumption_unit ?? null,
      unitTariffBrl:
        typeof parsed.unit_tariff_brl === 'number' && Number.isFinite(parsed.unit_tariff_brl)
          ? parsed.unit_tariff_brl
          : null,
      taxAmountCents: taxAmountCents !== null && taxAmountCents >= 0 ? taxAmountCents : null,
      tariffFlag: parsed.tariff_flag ? parsed.tariff_flag.trim().toUpperCase() : null,
      billingDays:
        typeof parsed.billing_days === 'number' && Number.isInteger(parsed.billing_days)
          ? parsed.billing_days
          : null,
    };
  } catch {
    // Fallback regex on raw text if model returned non-strict JSON
    const metrics = extractConsumptionMetricsFromText(rawText);
    return {
      amountCents: extractAmountCentsFromText(rawText),
      paidDate: extractPaidDateFromText(rawText),
      dueDate: extractDueDateFromText(rawText),
      referenceMonth:
        extractReferenceMonthFromText(rawText) ?? extractReferenceMonthFromHint(hintLabel),
      beneficiaryHint: extractBeneficiaryFromText(rawText),
      beneficiaryDocument: extractBeneficiaryDocumentFromText(rawText),
      payerName: extractPayerNameFromText(rawText),
      barcodeHash: extractBarcodeHashFromText(rawText),
      documentKind: detectDocumentKindFromText(rawText, hintLabel),
      rawSummary: 'OCR Gemini fallback text extraction',
      ...metrics,
      taxAmountCents: null,
    };
  }
}

/**
 * Parses a PDF receipt or invoice buffer using `pdf-parse`, with optional Gemini PDF OCR fallback
 * when monetary amount, document kind, or both dates could not be extracted from text.
 * Never throws; returns empty extracted fields on parse failure.
 */
export async function parsePdfReceipt(
  buffer: Buffer,
  options?: { geminiApiKey?: string; hintLabel?: string }
): Promise<ExtractedReceiptData> {
  let text = '';
  try {
    const pdfParseFn =
      typeof pdfParse === 'function'
        ? pdfParse
        : (pdfParse as unknown as { default?: typeof pdfParse }).default;
    if (typeof pdfParseFn !== 'function') {
      throw new Error('pdf-parse export is not a callable function');
    }
    const data = await pdfParseFn(buffer);
    text = data?.text ?? '';
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Falha ao extrair texto do PDF via pdf-parse; tentando fallback'
    );
  }

  let amountCents = extractAmountCentsFromText(text);
  let paidDate = extractPaidDateFromText(text);
  let dueDate = extractDueDateFromText(text);
  let referenceMonth =
    extractReferenceMonthFromText(text) ?? extractReferenceMonthFromHint(options?.hintLabel);
  let beneficiaryHint = extractBeneficiaryFromText(text);
  let beneficiaryDocument = extractBeneficiaryDocumentFromText(text);
  let payerName = extractPayerNameFromText(text);
  let barcodeHash = extractBarcodeHashFromText(text);
  let documentKind = detectDocumentKindFromText(text, options?.hintLabel);
  let rawSummary = sanitizeLogText(text.slice(0, 400).replace(/\s+/g, ' ').trim());

  const metrics = extractConsumptionMetricsFromText(text);
  let consumptionValue = metrics.consumptionValue;
  let consumptionUnit = metrics.consumptionUnit;
  let unitTariffBrl = metrics.unitTariffBrl;
  let taxAmountCents: number | null = null;
  let tariffFlag = metrics.tariffFlag;
  let billingDays = metrics.billingDays;

  const geminiKey = options?.geminiApiKey ?? process.env.GEMINI_API_KEY;
  const needsGeminiFallback =
    amountCents === null ||
    documentKind === 'UNKNOWN' ||
    (dueDate === null && paidDate === null);

  if (needsGeminiFallback && geminiKey) {
    try {
      const geminiResult = await parseDocumentWithGemini(
        buffer,
        'application/pdf',
        geminiKey,
        options?.hintLabel
      );
      amountCents = amountCents ?? geminiResult.amountCents;
      paidDate = paidDate ?? geminiResult.paidDate;
      dueDate = dueDate ?? geminiResult.dueDate;
      referenceMonth = referenceMonth ?? geminiResult.referenceMonth;
      beneficiaryHint = beneficiaryHint ?? geminiResult.beneficiaryHint;
      beneficiaryDocument = beneficiaryDocument ?? geminiResult.beneficiaryDocument;
      payerName = payerName ?? geminiResult.payerName;
      barcodeHash = barcodeHash ?? geminiResult.barcodeHash;
      consumptionValue = consumptionValue ?? geminiResult.consumptionValue ?? null;
      consumptionUnit = consumptionUnit ?? geminiResult.consumptionUnit ?? null;
      unitTariffBrl = unitTariffBrl ?? geminiResult.unitTariffBrl ?? null;
      taxAmountCents = taxAmountCents ?? geminiResult.taxAmountCents ?? null;
      tariffFlag = tariffFlag ?? geminiResult.tariffFlag ?? null;
      billingDays = billingDays ?? geminiResult.billingDays ?? null;
      if (documentKind === 'UNKNOWN') {
        documentKind = geminiResult.documentKind;
      }
      if (!rawSummary) {
        rawSummary = geminiResult.rawSummary;
      }
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Falha no fallback Gemini OCR para PDF'
      );
    }
  }

  return {
    amountCents,
    paidDate,
    dueDate,
    referenceMonth,
    beneficiaryHint,
    beneficiaryDocument,
    payerName,
    barcodeHash,
    documentKind,
    rawSummary,
    consumptionValue,
    consumptionUnit,
    unitTariffBrl,
    taxAmountCents,
    tariffFlag,
    billingDays,
  };
}

/**
 * Parses a receipt image (JPEG/PNG/WebP) using `@google/genai` (`gemini-helium`).
 */
export async function parseImageReceiptWithGemini(
  imageBuffer: Buffer,
  mimeType: string,
  apiKey?: string,
  hintLabel?: string
): Promise<ExtractedReceiptData> {
  return parseDocumentWithGemini(imageBuffer, mimeType, apiKey, hintLabel);
}
