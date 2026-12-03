import { createHash } from 'node:crypto';
import pdfParse from 'pdf-parse';
import { GoogleGenAI } from '@google/genai';
import {
  createSanitizedLogger,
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
      /(?:valor\s*(?:pago|total|do\s*pagamento|cobrado|da\s*transa[cç][aã]o)|total\s*a\s*pagar)\s*[:\-]?\s*(?:R\$\s*)?([\d.]+,\d{2})/gi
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
      /(?:\(=\)\s*)?valor\s*do\s*documento\s*[:\-]?\s*(?:R\$\s*)?([\d.]+,\d{2})/gi
    ),
  ];
  for (const m of priority2Matches) {
    if (m[1]) {
      const cents = parseBrlToCents(m[1]);
      if (cents && cents > 0) return cents;
    }
  }

  // Priority 3: All R$ occurrences - pick the first positive amount
  const allMatches = [...text.matchAll(/R\$\s*([\d.]+,\d{2})/gi)];
  const amounts = allMatches
    .map((m) => parseBrlToCents(m[1]))
    .filter((v): v is number => v !== null && v > 0);

  if (amounts.length === 0) return null;
  return amounts[0];
}

/**
 * Extracts a date (DD/MM/YYYY -> YYYY-MM-DD) from receipt text.
 */
export function extractDateFromText(text: string): string | null {
  const match = text.match(/\b(0[1-9]|[12]\d|3[01])\/(0[1-9]|1[0-2])\/(20\d{2})\b/);
  if (!match) return null;
  const [, day, month, year] = match;
  return `${year}-${month}-${day}`;
}

/**
 * Classifies whether extracted document text corresponds to a payment receipt (`COMPROVANTE`)
 * or an unpaid invoice/boleto (`FATURA`).
 */
export function detectDocumentKindFromText(text: string): DetectedDocumentKind {
  if (!text) return 'UNKNOWN';

  // Comprovantes têm precedência quando apresentam cabeçalho explícito de recibo/autenticação bancária
  const strongComprovantePatterns = [
    /comprovante\s*(?:do\s*pix|de\s*pagamento|pix|de\s*transfer|banc[aá]rio)/i,
    /autentica[cç][aã]o\s*banc[aá]ria/i,
    /c[oó]digo\s*de\s*autentica[cç][aã]o/i,
    /\bid\/transa[cç][aã]o\b/i,
    /pagamento\s*efetuado/i,
    /data\s*(?:de|do)\s*pagamento\s*[:\-]?\s*\r?\n?\s*\d{2}[\/.]\d{2}[\/.]20\d{2}/i,
  ];
  if (strongComprovantePatterns.some((re) => re.test(text))) {
    return 'COMPROVANTE';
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
  if (faturaPatterns.some((re) => re.test(text))) {
    return 'FATURA';
  }

  // Fallback fraco: só considera "valor pago" quando for rótulo de campo com valor monetário
  // (evita falsos positivos em letras miúdas de fatura como "Sobre o valor pago após o vencimento...")
  if (/(?:^|\r?\n)\s*valor\s*pago\s*[:\-]?\s*(?:\r?\n\s*)?R\$/i.test(text)) {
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

/**
 * Extracts explicit due date (`Data de Vencimento` / `Vencimento`) in YYYY-MM-DD.
 */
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

export function extractReferenceMonthFromText(text: string): string | null {
  if (!text) return null;

  const namedMatch = text.match(
    /(?:m[eê]s\s*(?:de\s*)?refer[eê]ncia|m[eê]s\s*ref\.?|compet[eê]ncia|refer[eê]ncia)\s*[:.\-]?\s*\r?\n?\s*([a-zçãéêíóôú]{3,12})\s*[\/.\-]\s*(20\d{2})/i
  );
  if (namedMatch) {
    const rawMonth = namedMatch[1]
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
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

  return null;
}

export function extractDueDateFromText(text: string): string | null {
  if (!text) return null;
  const match = text.match(
    /(?:data\s*de\s*)?vencimento\s*[:\-]?\s*\r?\n?\s*(0[1-9]|[12]\d|3[01])[\/.](0[1-9]|1[0-2])[\/.](20\d{2})/i
  );
  if (!match) return null;
  const [, day, month, year] = match;
  return `${year}-${month}-${day}`;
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

/**
 * Parses a receipt or boleto document (Image or PDF) using `@google/genai` (Gemini 2.5 Flash).
 */
export async function parseDocumentWithGemini(
  buffer: Buffer,
  mimeType: string,
  apiKey?: string
): Promise<ExtractedReceiptData> {
  const key = apiKey ?? process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error('GEMINI_API_KEY não configurada para OCR de comprovantes e faturas.');
  }

  const ai = new GoogleGenAI({ apiKey: key });

  const prompt = [
    'Você é um extrator financeiro de comprovantes e boletos bancários brasileiros (PIX, boleto, débito, fatura).',
    'Analise o documento e retorne APENAS um JSON válido com as chaves:',
    '{"amount_brl": "123,45", "paid_date": "YYYY-MM-DD", "due_date": "YYYY-MM-DD ou null", "reference_month": "YYYY-MM ou null", "beneficiary": "nome do recebedor/beneficiário ou null", "beneficiary_document": "CNPJ do beneficiário ou null", "payer_name": "nome do pagador ou null", "document_kind": "COMPROVANTE | FATURA | UNKNOWN"}',
    'Use "COMPROVANTE" para comprovantes de pagamento/PIX já efetuados e "FATURA" para boletos/faturas em aberto.',
    'Não inclua markdown, explicações ou CPF do pagador.',
  ].join('\n');

  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: [
      {
        role: 'user',
        parts: [
          { text: prompt },
          {
            inlineData: {
              mimeType,
              data: buffer.toString('base64'),
            },
          },
        ],
      },
    ],
  });

  const rawText = (response.text ?? '').trim();
  logger.info('Resposta de OCR Gemini recebida com sucesso');

  try {
    const cleanedJson = rawText
      .replace(/^```json\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const parsed = JSON.parse(cleanedJson) as {
      amount_brl?: string | number | null;
      paid_date?: string | null;
      due_date?: string | null;
      reference_month?: string | null;
      beneficiary?: string | null;
      beneficiary_document?: string | null;
      payer_name?: string | null;
      document_kind?: string | null;
    };

    const amountCents =
      typeof parsed.amount_brl === 'number'
        ? Math.round(parsed.amount_brl * 100)
        : parsed.amount_brl
          ? parseBrlToCents(String(parsed.amount_brl))
          : null;

    const normalizedReferenceMonth =
      parsed.reference_month && /^\d{4}-(0[1-9]|1[0-2])$/.test(parsed.reference_month.trim())
        ? parsed.reference_month.trim()
        : extractReferenceMonthFromText(rawText);

    return {
      amountCents,
      paidDate: parsed.paid_date ?? null,
      dueDate: parsed.due_date ?? null,
      referenceMonth: normalizedReferenceMonth,
      beneficiaryHint: parsed.beneficiary ?? null,
      beneficiaryDocument: parsed.beneficiary_document ?? null,
      payerName: parsed.payer_name ?? null,
      barcodeHash: extractBarcodeHashFromText(rawText),
      documentKind: normalizeGeminiDocumentKind(parsed.document_kind),
      rawSummary: `OCR Gemini: beneficiary=${parsed.beneficiary ?? 'N/A'}`,
    };
  } catch {
    // Fallback regex on raw text if model returned non-strict JSON
    return {
      amountCents: extractAmountCentsFromText(rawText),
      paidDate: extractDateFromText(rawText),
      dueDate: extractDueDateFromText(rawText),
      referenceMonth: extractReferenceMonthFromText(rawText),
      beneficiaryHint: extractBeneficiaryFromText(rawText),
      beneficiaryDocument: extractBeneficiaryDocumentFromText(rawText),
      payerName: extractPayerNameFromText(rawText),
      barcodeHash: extractBarcodeHashFromText(rawText),
      documentKind: detectDocumentKindFromText(rawText),
      rawSummary: 'OCR Gemini fallback text extraction',
    };
  }
}

/**
 * Parses a PDF receipt or invoice buffer using `pdf-parse`, with optional Gemini PDF OCR fallback
 * when no monetary amount could be extracted from text (e.g., scanned PDFs or image-only PDFs).
 * Never throws; returns empty extracted fields on parse failure.
 */
export async function parsePdfReceipt(
  buffer: Buffer,
  options?: { geminiApiKey?: string }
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
  let paidDate = extractDateFromText(text);
  let dueDate = extractDueDateFromText(text);
  let referenceMonth = extractReferenceMonthFromText(text);
  let beneficiaryHint = extractBeneficiaryFromText(text);
  let beneficiaryDocument = extractBeneficiaryDocumentFromText(text);
  let payerName = extractPayerNameFromText(text);
  let barcodeHash = extractBarcodeHashFromText(text);
  let documentKind = detectDocumentKindFromText(text);
  let rawSummary = sanitizeLogText(text.slice(0, 400).replace(/\s+/g, ' ').trim());

  const geminiKey = options?.geminiApiKey ?? process.env.GEMINI_API_KEY;
  if (amountCents === null && geminiKey) {
    try {
      const geminiResult = await parseDocumentWithGemini(
        buffer,
        'application/pdf',
        geminiKey
      );
      amountCents = geminiResult.amountCents ?? amountCents;
      paidDate = paidDate ?? geminiResult.paidDate;
      dueDate = dueDate ?? geminiResult.dueDate;
      referenceMonth = referenceMonth ?? geminiResult.referenceMonth;
      beneficiaryHint = beneficiaryHint ?? geminiResult.beneficiaryHint;
      beneficiaryDocument = beneficiaryDocument ?? geminiResult.beneficiaryDocument;
      payerName = payerName ?? geminiResult.payerName;
      barcodeHash = barcodeHash ?? geminiResult.barcodeHash;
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
  };
}

/**
 * Parses a receipt image (JPEG/PNG/WebP) using `@google/genai` (Gemini 2.5 Flash on Free Tier).
 */
export async function parseImageReceiptWithGemini(
  imageBuffer: Buffer,
  mimeType: string,
  apiKey?: string
): Promise<ExtractedReceiptData> {
  return parseDocumentWithGemini(imageBuffer, mimeType, apiKey);
}
