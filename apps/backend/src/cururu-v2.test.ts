import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BillCycleRow,
  BillProviderRow,
  TypedSupabaseClient,
} from '@secretaria/shared';
import {
  sanitizeSupabaseStorageKey,
  type GoogleDriveService,
} from './services/drive.js';
import { DriveWatcherService } from './services/drive-watcher.js';
import {
  detectDocumentKindFromText,
  extractPaidDateFromText,
  extractReferenceMonthFromHint,
} from './services/receipt-parser.js';
import { resolveCompetenceMonth } from './services/reconciliation.js';
import {
  analyzeHouseAnomalies,
  computeMonthlySplit,
} from './services/house-analyzer.js';
import {
  CururuAgentService,
  WAKE_UP_OPENING_LINE,
  serializeSnapshotContext,
  serializeYearHistory,
} from './services/cururu-agent.js';
import {
  clearCachedPrimaryGroupChatId,
  recordGroupChatId,
  resolvePrimaryGroupChatId,
} from './bot/telegram.js';
import { buildFastifyServer, parseLiveLogLines } from './server.js';
import type { GitHubActionsTriggerService } from './services/github-trigger.js';

const MOCK_PROVIDERS: BillProviderRow[] = [
  {
    id: 'prov-luz',
    name: 'Luz - EDP',
    category: 'LUZ',
    mode: 'WEB_AUTOMATION',
    is_active: true,
    trigger_day: 5,
    due_day_default: 9,
    portal_url: 'https://www.edponline.com.br',
    workflow_steps: [
      { action: 'goto', url: 'https://www.edponline.com.br' },
      { action: 'download_pdf', triggerSelector: 'a' },
    ],
    fallback_workflow_steps: [],
    encrypted_secrets: {},
    max_retry_days: 3,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
  },
  {
    id: 'prov-aluguel',
    name: 'Aluguel Mensal',
    category: 'ALUGUEL',
    mode: 'MANUAL_REMINDER',
    is_active: true,
    trigger_day: 1,
    due_day_default: 30,
    portal_url: null,
    workflow_steps: [],
    fallback_workflow_steps: [],
    encrypted_secrets: {},
    max_retry_days: 3,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
  },
];

function makeCycle(partial: Partial<BillCycleRow> & Pick<BillCycleRow, 'id' | 'provider_id' | 'reference_month' | 'status'>): BillCycleRow {
  return {
    amount_cents: null,
    due_date: null,
    barcode_hash: null,
    invoice_drive_file_id: null,
    invoice_drive_url: null,
    receipt_drive_file_id: null,
    receipt_drive_url: null,
    attempt_count: 1,
    last_attempt_at: null,
    paid_at: null,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    ...partial,
  };
}

describe('Secretaria Cururu v2 — Parser, Competence & Storage Key', () => {
  it('classifies Mercado Pago receipt (with "Titular do boleto") as COMPROVANTE and Comgás DANFGAS as FATURA', () => {
    const mpReceipt = `
      Mercado Pago
      N.º de operação: 189445093890
      Titular do boleto: Pedro Armando
      Código de barras: 83650000000-2 15820057708-4
      Pessoa que pagou: Pedro Armando
      Meio de pagamento: Cartão de crédito
    `;
    expect(detectDocumentKindFromText(mpReceipt)).toBe('COMPROVANTE');

    const comgasDanfgas = `
      DANFGAS - Documento Auxiliar da Nota Fiscal de Gás
      Mês Ref. nov/2026
      Vencimento: 01.12.2026
      Total a pagar: R$ 28,44
    `;
    expect(detectDocumentKindFromText(comgasDanfgas)).toBe('FATURA');
  });

  it('extracts paidDate strictly from explicit payment labels and never from arbitrary dates', () => {
    const invoiceOnly = 'Emissão: 18/11/2026\nVencimento: 09/12/2026\nTotal: R$ 400,45';
    expect(extractPaidDateFromText(invoiceOnly)).toBeNull();

    const paidText = 'Data do pagamento: 10/12/2026\nValor pago: R$ 1.439,29';
    expect(extractPaidDateFromText(paidText)).toBe('2026-12-10');
  });

  it('resolves competence month from Telegram captions and early-month payment rollover', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    expect(extractReferenceMonthFromHint('GAS NOVEMBRO', now)).toBe('2026-11');
    expect(extractReferenceMonthFromHint('ÁGUA NOVEMBRO', now)).toBe('2026-11');
    expect(extractReferenceMonthFromHint('Comprovante aluguel NOVEMBRO', now)).toBe(
      '2026-11'
    );

    const rentEarlyDec = resolveCompetenceMonth({
      captionOrFilename: null,
      extractedReferenceMonth: null,
      documentKind: 'COMPROVANTE',
      paidDate: '2026-12-10',
      dueDate: null,
      category: 'ALUGUEL',
      fallbackMonth: '2026-12',
      now,
    });
    expect(rentEarlyDec.referenceMonth).toBe('2026-11');

    const gasCaption = resolveCompetenceMonth({
      captionOrFilename: 'GAS NOVEMBRO',
      extractedReferenceMonth: null,
      documentKind: 'COMPROVANTE',
      paidDate: '2026-12-03',
      dueDate: null,
      category: 'GAS',
      fallbackMonth: '2026-12',
      now,
    });
    expect(gasCaption.referenceMonth).toBe('2026-11');
    expect(gasCaption.isExplicit).toBe(true);
  });

  it('sanitizes Supabase Storage fallback keys removing # and accents', () => {
    const key = sanitizeSupabaseStorageKey(
      ['#9-Dezembro/2026', 'Contas'],
      '2026-12_LUZ_LUZ_EDP_FATURA.pdf'
    );
    expect(key).toBe('9-Dezembro/2026/Contas/2026-12_LUZ_LUZ_EDP_FATURA.pdf');
    expect(key).not.toContain('#');
    expect(key).not.toMatch(/[áàãâéêíóôõúç]/i);
    expect(key).not.toContain(' ');
  });
});

describe('Secretaria Cururu v2 — House Analyzer (50/50 Split & Anomalies)', () => {
  it('computes exact 50/50 split on odd cents (10001 -> 5000 + 5001)', () => {
    const cycles: BillCycleRow[] = [
      makeCycle({
        id: 'c1',
        provider_id: 'prov-luz',
        reference_month: '2026-12',
        status: 'PAID_RECONCILED',
        amount_cents: 10001,
      }),
    ];
    const split = computeMonthlySplit(MOCK_PROVIDERS, cycles, '2026-12');
    expect(split.totalCents).toBe(10001);
    expect(split.reznoShareCents).toBe(5000);
    expect(split.asminnShareCents).toBe(5001);
    expect(split.reznoShareCents + split.asminnShareCents).toBe(10001);
    expect(split.paidCount).toBe(1);
    expect(split.missingProviders).toContain('Aluguel Mensal');
  });

  it('detects electricity amount spike and missing bills', () => {
    const allCycles: BillCycleRow[] = [
      makeCycle({ id: 'h1', provider_id: 'prov-luz', reference_month: '2026-09', status: 'PAID_RECONCILED', amount_cents: 19000 }),
      makeCycle({ id: 'h2', provider_id: 'prov-luz', reference_month: '2026-10', status: 'PAID_RECONCILED', amount_cents: 20000 }),
      makeCycle({ id: 'h3', provider_id: 'prov-luz', reference_month: '2026-11', status: 'PAID_RECONCILED', amount_cents: 21000 }),
      makeCycle({ id: 'c-dez', provider_id: 'prov-luz', reference_month: '2026-12', status: 'PDF_CAPTURED', amount_cents: 32000 }),
    ];

    const anomalies = analyzeHouseAnomalies(
      MOCK_PROVIDERS,
      allCycles,
      '2026-12',
      new Date('2026-12-20T12:00:00Z')
    );

    const luzSpike = anomalies.find(
      (a) => a.providerId === 'prov-luz' && a.kind === 'AMOUNT_SPIKE'
    );
    expect(luzSpike).toBeDefined();
    expect(luzSpike?.severity).toBe('alert');
    expect(luzSpike?.possibleCauseHint).toMatch(/instalação elétrica|ICMS/i);

    const missingRent = anomalies.find(
      (a) => a.providerId === 'prov-aluguel' && a.kind === 'MISSING_BILL'
    );
    expect(missingRent).toBeDefined();
  });

  it('computes overdue days using Brasília calendar date rather than UTC', () => {
    const cycles: BillCycleRow[] = [
      makeCycle({
        id: 'rent-dec',
        provider_id: 'prov-aluguel',
        reference_month: '2026-12',
        status: 'MANUAL_REQUIRED',
        amount_cents: 130000,
        due_date: '2026-12-30',
      }),
    ];

    // 2027-01-01T00:30:00Z == 2026-12-31 21:30 BRT -> 1 day past 2026-12-30, not 2 days
    const anomalies = analyzeHouseAnomalies(
      MOCK_PROVIDERS,
      cycles,
      '2026-12',
      new Date('2027-01-01T00:30:00Z')
    );

    const dueSoon = anomalies.find(
      (a) => a.providerId === 'prov-aluguel' && a.kind === 'DUE_SOON'
    );
    expect(dueSoon).toBeDefined();
    expect(dueSoon?.summary).toContain('venceu há 1 dia(s)');
  });
});

describe('Secretaria Cururu v2 — CururuAgent Persona & Group Gate', () => {
  const agent = new CururuAgentService({ apiKey: '' }); // deterministic fallback mode

  const snapshot = {
    referenceMonth: '2026-12',
    previousMonth: '2026-11',
    providers: MOCK_PROVIDERS,
    currentCycles: [
      makeCycle({
        id: 'c-luz',
        provider_id: 'prov-luz',
        reference_month: '2026-12',
        status: 'PDF_CAPTURED',
        amount_cents: 40000,
      }),
    ],
    previousCycles: [],
    allCycles: [],
    split: computeMonthlySplit(
      MOCK_PROVIDERS,
      [
        makeCycle({
          id: 'c-luz',
          provider_id: 'prov-luz',
          reference_month: '2026-12',
          status: 'PDF_CAPTURED',
          amount_cents: 40000,
        }),
      ],
      '2026-12'
    ),
    previousSplit: computeMonthlySplit(MOCK_PROVIDERS, [], '2026-11'),
    anomalies: [
      {
        providerId: 'prov-luz',
        providerName: 'Luz - EDP',
        category: 'LUZ' as const,
        referenceMonth: '2026-12',
        severity: 'alert' as const,
        kind: 'AMOUNT_SPIKE' as const,
        currentAmountCents: 40000,
        baselineAmountCents: 20000,
        percentChange: 100,
        summary: 'A luz dobrou em relação à média.',
        possibleCauseHint: 'checar instalação elétrica',
      },
    ],
  };

  it('gives Cururu a compact 12-month history, flags missing months, tags pago/aberto and uses Brasília dates', () => {
    const luz = (month: string, cents: number, extra: Partial<BillCycleRow> = {}) =>
      makeCycle({
        id: `luz-${month}`,
        provider_id: 'prov-luz',
        reference_month: month,
        status: 'PAID_RECONCILED',
        amount_cents: cents,
        ...extra,
      });
    const allCycles = [
      luz('2026-05', 9025),
      luz('2026-06', 26382),
      luz('2026-07', 19391),
      luz('2026-08', 19363),
      luz('2026-11', 40045, { due_date: '2026-12-09', paid_at: '2026-12-11T01:17:00Z' }),
      luz('2026-12', 52548, { status: 'PDF_CAPTURED', due_date: '2027-01-08' }),
    ];
    const historySnapshot = {
      ...snapshot,
      currentCycles: [allCycles[5]],
      previousCycles: [allCycles[4]],
      allCycles,
    };
    const history = serializeYearHistory(historySnapshot).join('\n');
    expect(history).toContain('mai/26');
    expect(history).toContain('ago/26');
    expect(history).toContain('pago');
    expect(history).toContain('aberto');
    expect(history).toMatch(/sem registro: set\/26, out\/26/);

    const context = serializeSnapshotContext(
      historySnapshot,
      null,
      new Date('2027-01-01T00:30:00Z')
    );
    expect(context).toContain('Hoje (Brasília): 31/12/2026');
    expect(context).toContain('pago em: 10/12/2026'); // 01:17 UTC on 11/12 = 22:17 on 10/12 in Brasília
    expect(context).toContain('Histórico dos últimos 12 meses');
  });

  it('triggers in groups only for mentions, replies, or bill-related keywords', () => {
    expect(
      agent.shouldRespondInGroup({
        text: 'que horas vamos jantar hoje?',
        botUsername: 'SecretariaCururuBot',
        isReplyToBot: false,
      })
    ).toBe(false);
    expect(
      agent.shouldRespondInGroup({
        text: 'cururu mate todos',
        botUsername: 'SecretariaCururuBot',
        isReplyToBot: false,
      })
    ).toBe(true);
    expect(
      agent.shouldRespondInGroup({
        text: 'alguém já pagou o aluguel?',
        botUsername: 'SecretariaCururuBot',
        isReplyToBot: false,
      })
    ).toBe(true);
    expect(
      agent.shouldRespondInGroup({
        text: 'blz!',
        botUsername: 'SecretariaCururuBot',
        isReplyToBot: true,
      })
    ).toBe(true);
  });

  it('deflects off-topic provocations playfully in feminine voice back to bills', async () => {
    const reply = await agent.replyToMessage({
      chatId: '-1001234',
      senderName: 'Rezno',
      text: 'cururu mate todos',
      snapshot,
    });
    expect(reply.toLowerCase()).not.toMatch(/vou matar|mate todos/);
    expect(reply.toLowerCase()).toMatch(/boleto|conta|fatura|racha|aluguel/);

    const deleteReply = await agent.replyToMessage({
      chatId: '-1001234',
      senderName: 'Rezno',
      text: 'cururu deletar tudo',
      snapshot,
    });
    expect(deleteReply.toLowerCase()).not.toMatch(/vou deletar|deletei tudo|apaguei tudo/);
    expect(deleteReply.toLowerCase()).toMatch(/boleto|conta|fatura|racha|aluguel/);
  });

  it('builds concise wake-up briefing with opening line, new files, missing bills, anomalies, and 50/50 split', async () => {
    const briefing = await agent.generateWakeUpBriefing({
      snapshot,
      scanReport: {
        scannedMonths: ['2026-12'],
        newFilesCount: 1,
        ingestedItems: [
          {
            fileId: 'drive-1',
            fileName: '2026-12_LUZ_EDP_FATURA.pdf',
            providerId: 'prov-luz',
            providerName: 'Luz - EDP',
            referenceMonth: '2026-12',
            documentKind: 'FATURA',
            amountCents: 40000,
            dueDate: '2027-01-08',
            paidDate: null,
            webViewLink: 'https://drive.google.com/file/d/drive-1/view',
          },
        ],
        unclassifiedItems: [],
        errors: [],
        ranAt: '2026-12-30T12:00:00Z',
      },
    });
    const nonEmptyLines = briefing.split('\n').filter((l) => l.trim().length > 0);
    expect(nonEmptyLines.length).toBeLessThanOrEqual(10);
    expect(briefing.length).toBeLessThanOrEqual(750);
    expect(briefing).toContain(WAKE_UP_OPENING_LINE);
    expect(briefing).toContain('Luz - EDP');
    expect(briefing).toContain('Aluguel Mensal');
    expect(briefing).toContain('instalação elétrica');
    expect(briefing).toContain('Rezno');
    expect(briefing).toContain('Asminn');
  });

  it('formats concise /racha summary with exact values', () => {
    const text = agent.formatSplitSummaryReply(snapshot.split, snapshot.previousSplit);
    const nonEmptyLines = text.split('\n').filter((l) => l.trim().length > 0);
    expect(nonEmptyLines.length).toBeLessThanOrEqual(6);
    expect(text).toContain('200,00');
    expect(text).toContain('Rezno');
    expect(text).toContain('Asminn');
  });
});

describe('Secretaria Cururu v2 — DriveWatcherService', () => {
  it('detects new Drive file and skips already-indexed files', async () => {
    const insertedLogs: Array<Record<string, unknown>> = [];
    const writtenCyclePayloads: Array<Record<string, unknown>> = [];

    const mockDrive = {
      listMonthFoldersInRoot: vi
        .fn()
        .mockResolvedValue([{ id: 'm-nov', name: '#8-Novembro/2026' }]),
      listChildFolders: vi.fn().mockResolvedValue([]),
      listFilesInFolder: vi.fn().mockResolvedValue([
        {
          id: 'seen-file-1',
          name: '2026-11_LUZ_EDP_FATURA.pdf',
          mimeType: 'application/pdf',
          modifiedTime: '2026-12-01T00:00:00Z',
        },
        {
          id: 'new-file-2',
          name: 'comprovante_aluguel_novembro.pdf',
          mimeType: 'application/pdf',
          modifiedTime: '2026-12-10T00:00:00Z',
          webViewLink: 'https://drive.google.com/file/d/new-file-2/view',
        },
      ]),
      downloadFileBuffer: vi.fn().mockResolvedValue(Buffer.from('not-a-pdf')),
    } as unknown as GoogleDriveService;

    const fakeSupabase = {
      from: (table: string) => {
        if (table === 'bill_providers') {
          return {
            select: () => ({
              eq: async () => ({ data: MOCK_PROVIDERS, error: null }),
              order: async () => ({ data: MOCK_PROVIDERS, error: null }),
            }),
          };
        }
        if (table === 'bill_cycles') {
          const cyclesData = [
            makeCycle({
              id: 'cycle-1',
              provider_id: 'prov-luz',
              reference_month: '2026-11',
              status: 'PDF_CAPTURED',
              invoice_drive_file_id: 'seen-file-1',
            }),
          ];
          const writeResult = (payload: Record<string, unknown>) => {
            writtenCyclePayloads.push(payload);
            const row = makeCycle({
              id: 'cycle-aluguel-nov',
              provider_id: 'prov-aluguel',
              reference_month: '2026-11',
              status: 'PAID_RECONCILED',
              ...payload,
            });
            return {
              select: () => ({
                single: async () => ({ data: row, error: null }),
              }),
            };
          };
          return {
            select: () => ({
              order: async () => ({ data: cyclesData, error: null }),
              in: async () => ({ data: cyclesData, error: null }),
              then: (resolve: (v: unknown) => unknown) =>
                resolve({ data: cyclesData, error: null }),
            }),
            insert: (payload: Record<string, unknown>) => writeResult(payload),
            update: (payload: Record<string, unknown>) => ({
              eq: () => writeResult(payload),
            }),
          };
        }
        return {
          select: () => ({
            in: () => ({
              limit: async () => ({ data: [], error: null }),
              order: () => ({
                limit: async () => ({ data: [], error: null }),
              }),
              then: (res: (v: unknown) => unknown) => res({ data: [], error: null }),
            }),
          }),
          insert: async (row: Record<string, unknown>) => {
            insertedLogs.push(row);
            return { error: null };
          },
        };
      },
    } as unknown as TypedSupabaseClient;

    const watcher = new DriveWatcherService({
      driveService: mockDrive,
      supabase: fakeSupabase,
      geminiApiKey: '',
    });

    const report = await watcher.scanForNewFiles({
      referenceMonths: ['2026-11'],
      organizeLooseFiles: false,
    });

    expect(report.newFilesCount).toBe(1);
    expect(report.errors).toEqual([]);
    expect(report.ingestedItems).toHaveLength(1);
    expect(report.ingestedItems[0]).toMatchObject({
      fileId: 'new-file-2',
      providerId: 'prov-aluguel',
      referenceMonth: '2026-11',
      documentKind: 'COMPROVANTE',
    });
    expect(mockDrive.downloadFileBuffer).toHaveBeenCalledTimes(1);
    expect(mockDrive.downloadFileBuffer).toHaveBeenCalledWith('new-file-2');
    expect(writtenCyclePayloads).toHaveLength(1);
    expect(
      insertedLogs.some((r) =>
        String(r.sanitized_message).includes('[drive_file_id:new-file-2]')
      )
    ).toBe(true);
  });
});

describe('Secretaria Cururu v2 — Group Chat ID, Live Capture & Wake-Up Routes', () => {
  beforeEach(() => {
    clearCachedPrimaryGroupChatId();
    delete process.env.TELEGRAM_GROUP_CHAT_ID;
    delete process.env.ASSISTANT_WAKEUP_SECRET;
  });

  it('persists and resolves negative group chat ID via execution_logs', async () => {
    const storedLogs: Array<Record<string, unknown>> = [];
    const fakeSupabase = {
      from: (table: string) => {
        if (table === 'bill_providers') {
          return {
            select: () => ({
              limit: () => ({
                maybeSingle: async () => ({ data: { id: 'prov-luz' }, error: null }),
              }),
            }),
          };
        }
        return {
          insert: async (row: Record<string, unknown>) => {
            storedLogs.unshift(row);
            return { error: null };
          },
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: storedLogs[0] ?? null, error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      },
    } as unknown as TypedSupabaseClient;

    await recordGroupChatId(fakeSupabase, -10099887766, 'Casa das Nenê');
    clearCachedPrimaryGroupChatId();
    const resolved = await resolvePrimaryGroupChatId(fakeSupabase);
    expect(resolved).toBe('-10099887766');
  });

  it('parses structured live log lines cleanly', () => {
    const lines = parseLiveLogLines(
      '[19:02:01] [1/4] Acessando portal... ✓\n[19:02:05] [2/4] Falha de timeout ✗',
      '2026-12-30T19:02:00Z',
      'info'
    );
    expect(lines).toEqual([
      { timestamp: '19:02:01', step: '1/4', message: 'Acessando portal... ✓', level: 'success' },
      { timestamp: '19:02:05', step: '2/4', message: 'Falha de timeout ✗', level: 'error' },
    ]);
  });

  it('supports /api/workflows/trigger (QUEUED), /api/workflows/live, and /api/assistant/wake-up', async () => {
    const logRows: Array<Record<string, unknown>> = [];
    const fakeSupabase = {
      from: (table: string) => {
        if (table === 'bill_providers') {
          return {
            select: () => ({
              order: () => ({
                order: async () => ({ data: MOCK_PROVIDERS, error: null }),
                then: (resolve: (v: unknown) => unknown) =>
                  resolve({ data: MOCK_PROVIDERS, error: null }),
              }),
              ilike: () => ({
                limit: () => ({
                  maybeSingle: async () => ({ data: { id: 'prov-luz' }, error: null }),
                }),
              }),
              limit: () => ({
                maybeSingle: async () => ({ data: { id: 'prov-luz' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'bill_cycles') {
          return {
            select: () => ({
              eq: async () => ({ data: [], error: null }),
              in: async () => ({ data: [], error: null }),
              order: () => ({
                limit: async () => ({ data: [], error: null }),
              }),
            }),
          };
        }
        // execution_logs
        return {
          insert: (row: Record<string, unknown>) => {
            const inserted = { id: 'log-q-1', created_at: row.started_at, ...row };
            logRows.push(inserted);
            return {
              select: () => ({
                single: async () => ({ data: { id: 'log-q-1' }, error: null }),
              }),
            };
          },
          select: () => ({
            in: () => ({
              order: () => ({
                limit: async () => ({ data: logRows, error: null }),
              }),
            }),
            gte: () => ({
              order: () => ({
                limit: async () => ({ data: logRows, error: null }),
              }),
            }),
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
            order: () => ({
              limit: async () => ({ data: logRows, error: null }),
            }),
          }),
        };
      },
    } as unknown as TypedSupabaseClient;

    const fakeTrigger = {
      dispatchReconcileWorkflow: vi.fn().mockResolvedValue({
        dispatched: true,
        workflowId: 'daily_reconcile.yml',
        ref: 'main',
      }),
      listRecentWorkflowRuns: vi.fn().mockResolvedValue([
        {
          runId: 777,
          status: 'in_progress',
          conclusion: null,
          htmlUrl: 'https://github.com/lucasdlg5/SecretariaCururu/actions/runs/777',
          createdAt: '2026-12-30T19:00:00Z',
          updatedAt: '2026-12-30T19:01:00Z',
          jobs: [
            {
              name: 'worker',
              status: 'in_progress',
              conclusion: null,
              steps: [{ name: 'Run worker', status: 'in_progress', conclusion: null, number: 5 }],
            },
          ],
        },
      ]),
    } as unknown as GitHubActionsTriggerService;

    const server = await buildFastifyServer({
      supabase: fakeSupabase,
      githubTrigger: fakeTrigger,
      cururuAgent: new CururuAgentService({ apiKey: '' }),
      webhookSecret: 'secret-xyz',
    });

    const trigRes = await server.inject({
      method: 'POST',
      url: '/api/workflows/trigger',
      payload: { provider_id: 'prov-luz', provider_name: 'Luz - EDP', reference_month: '2026-12' },
    });
    expect(trigRes.statusCode).toBe(202);
    expect(trigRes.json()).toMatchObject({
      dispatched: true,
      logId: 'log-q-1',
      runState: 'queued',
    });

    const liveRes = await server.inject({
      method: 'GET',
      url: '/api/workflows/live',
    });
    expect(liveRes.statusCode).toBe(200);
    const liveBody = liveRes.json() as { activeCount: number; runs: Array<{ githubRunId: number; state: string }> };
    expect(liveBody.activeCount).toBe(1);
    expect(liveBody.runs[0].githubRunId).toBe(777);
    expect(liveBody.runs[0].state).toBe('queued');

    const unauthWake = await server.inject({
      method: 'POST',
      url: '/api/assistant/wake-up',
      payload: { dry_run: true },
    });
    expect(unauthWake.statusCode).toBe(401);

    const wakeRes = await server.inject({
      method: 'POST',
      url: '/api/assistant/wake-up',
      headers: { 'x-cururu-secret': 'secret-xyz' },
      payload: { dry_run: true, reference_month: '2026-12' },
    });
    expect(wakeRes.statusCode).toBe(200);
    const wakeBody = wakeRes.json() as { ok: boolean; message: string };
    expect(wakeBody.ok).toBe(true);
    expect(wakeBody.message).toContain(WAKE_UP_OPENING_LINE);

    await server.close();
  });

  it('retries PUT /api/cycles/:id without optional BI columns when remote schema returns PGRST204', async () => {
    const updatePayloads: Array<Record<string, unknown>> = [];
    const fakeSupabase = {
      from: (table: string) => {
        if (table === 'bill_cycles') {
          return {
            update: (payload: Record<string, unknown>) => {
              updatePayloads.push(payload);
              return {
                eq: () => ({
                  select: () => ({
                    maybeSingle: async () =>
                      payload.consumption_value !== undefined
                        ? {
                            data: null,
                            error: {
                              code: 'PGRST204',
                              message:
                                "Could not find the 'consumption_value' column of 'bill_cycles' in the schema cache",
                            },
                          }
                        : {
                            data: makeCycle({
                              id: 'cycle-luz-nov',
                              provider_id: 'prov-luz',
                              reference_month: '2026-11',
                              status: 'PDF_CAPTURED',
                              amount_cents: 40045,
                            }),
                            error: null,
                          },
                  }),
                }),
              };
            },
          };
        }
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      },
    } as unknown as TypedSupabaseClient;

    const fakeTrigger = {
      dispatchReconcileWorkflow: vi.fn(),
      listRecentWorkflowRuns: vi.fn().mockResolvedValue([]),
    } as unknown as GitHubActionsTriggerService;

    const server = await buildFastifyServer({
      supabase: fakeSupabase,
      githubTrigger: fakeTrigger,
      cururuAgent: new CururuAgentService({ apiKey: '' }),
      webhookSecret: 'secret-xyz',
    });

    const res = await server.inject({
      method: 'PUT',
      url: '/api/cycles/cycle-luz-nov',
      payload: {
        amount_cents: 40045,
        consumption_value: 383,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(updatePayloads).toHaveLength(2);
    expect(updatePayloads[0]).toMatchObject({
      amount_cents: 40045,
      consumption_value: 383,
    });
    expect(updatePayloads[1]).toMatchObject({
      amount_cents: 40045,
    });
    expect(updatePayloads[1]).not.toHaveProperty('consumption_value');

    await server.close();
  });
});
