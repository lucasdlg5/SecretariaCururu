import { describe, expect, it, vi } from 'vitest';
import {
  buildDriveFolderHierarchy,
  buildStandardDriveFileName,
  GoogleDriveService,
} from './services/drive.js';
import {
  detectDocumentKindFromText,
  extractAmountCentsFromText,
  extractBarcodeHashFromText,
  extractBeneficiaryDocumentFromText,
  extractBeneficiaryFromText,
  extractDateFromText,
  extractDueDateFromText,
  extractPayerNameFromText,
  extractReferenceMonthFromText,
  parsePdfReceipt,
} from './services/receipt-parser.js';
import {
  type OpenCycleCandidate,
  buildAttachmentReconciliationOptions,
  evaluateAttachmentConfidence,
  evaluateReceiptReconciliation,
} from './services/reconciliation.js';
import { buildFastifyServer } from './server.js';
import {
  buildReconciliationKeyboard,
  checkAndRecordBotInteraction,
  clearProcessedTelegramUpdates,
  escapeTelegramHtml,
  escapeTelegramMarkdown,
  formatFriendlyCycleStatus,
  formatFriendlyMonthLabel,
  INACTIVITY_THRESHOLD_MS,
  isDuplicateTelegramUpdate,
  resolveStatusReferenceMonth,
  setLastBotInteractionAt,
} from './bot/telegram.js';
import type { TypedSupabaseClient } from '@secretaria/shared';
import type { GitHubActionsTriggerService } from './services/github-trigger.js';

describe('Google Drive Folder Layout & Standard File Naming', () => {
  it('generates standardized file names {YYYY-MM}_{CATEGORIA}_{NOME_PROVEDOR}_{TIPO}.{ext}', () => {
    const fileName = buildStandardDriveFileName({
      referenceMonth: '2026-11',
      category: 'LUZ',
      providerName: 'Luz - EDP São Paulo',
      kind: 'FATURA',
      extension: '.PDF',
    });

    expect(fileName).toBe('2026-11_LUZ_LUZ_EDP_SAO_PAULO_FATURA.pdf');
  });

  it('builds BY_MONTH (default) and BY_TYPE folder hierarchies accurately', () => {
    const byMonth = buildDriveFolderHierarchy({
      referenceMonth: '2026-11',
      category: 'GAS',
      kind: 'COMPROVANTE',
      layout: 'BY_MONTH',
    });
    expect(byMonth).toEqual(['2026', '2026-11', 'Comprovantes']);

    const byType = buildDriveFolderHierarchy({
      referenceMonth: '2026-11',
      category: 'INTERNET',
      kind: 'FATURA',
      layout: 'BY_TYPE',
    });
    expect(byType).toEqual(['INTERNET', '2026-11', 'Faturas']);
  });

  it('creates folders idempotently using Google Drive API client mock', async () => {
    const listMock = vi
      .fn()
      .mockResolvedValueOnce({ data: { files: [{ id: 'folder-2026' }] } })
      .mockResolvedValueOnce({ data: { files: [] } })
      .mockResolvedValueOnce({ data: { files: [] } });

    const createMock = vi
      .fn()
      .mockResolvedValueOnce({ data: { id: 'folder-2026-11' } })
      .mockResolvedValueOnce({ data: { id: 'folder-faturas' } })
      .mockResolvedValueOnce({
        data: {
          id: 'file-123',
          webViewLink: 'https://drive.google.com/file/d/file-123/view',
        },
      });

    const driveService = new GoogleDriveService({
      rootFolderId: 'root-contas-casa',
      driveClient: {
        files: {
          list: listMock,
          create: createMock,
        },
      } as unknown as NonNullable<
        ConstructorParameters<typeof GoogleDriveService>[0]
      >['driveClient'],
    });

    const uploaded = await driveService.uploadDocument(
      {
        referenceMonth: '2026-11',
        category: 'LUZ',
        providerName: 'Luz - EDP',
        kind: 'FATURA',
        extension: 'pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 dummy'),
      },
      'BY_MONTH'
    );

    expect(uploaded.fileId).toBe('file-123');
    expect(uploaded.fileName).toBe('2026-11_LUZ_LUZ_EDP_FATURA.pdf');
    expect(uploaded.folderPath).toEqual(['2026', '2026-11', 'Faturas']);
    expect(uploaded.storageProvider).toBe('GOOGLE_DRIVE');
  });

  it('automatically recognizes existing #N-Mês/YYYY folders in Contas Mensais and uses Google Drive as primary', async () => {
    const {
      buildContasMensaisMonthFolderName,
      matchesContasMensaisFolderName,
    } = await import('./services/drive.js');

    expect(buildContasMensaisMonthFolderName('2026-04')).toBe('#1-Abril/2026');
    expect(buildContasMensaisMonthFolderName('2026-11')).toBe('#8-Novembro/2026');
    expect(matchesContasMensaisFolderName('#8-Novembro/2026', '2026-11')).toBe(true);
    expect(matchesContasMensaisFolderName('#10Janeiro-/2027', '2027-01')).toBe(true);
    expect(matchesContasMensaisFolderName('#12-Março/2027', '2027-03')).toBe(true);

    const listMock = vi
      .fn()
      // 1st call: list root children -> finds #8-Novembro/2026
      .mockResolvedValueOnce({
        data: {
          files: [
            { id: 'folder-out-2026', name: '#7-Outubro/2026' },
            { id: 'folder-nov-2026', name: '#8-Novembro/2026' },
          ],
        },
      })
      // 2nd call: list children of #8-Novembro/2026 -> finds existing "Contas"
      .mockResolvedValueOnce({
        data: {
          files: [{ id: 'folder-nov-contas', name: 'Contas' }],
        },
      });

    const createMock = vi.fn().mockResolvedValueOnce({
      data: {
        id: 'drive-file-nov-1',
        webViewLink: 'https://drive.google.com/file/d/drive-file-nov-1/view',
      },
    });

    const supabaseUploadMock = vi.fn();

    const driveService = new GoogleDriveService({
      rootFolderId: '1Xe9NditnlI8eLQl-kMZgPVoCUlvgVZ73',
      driveClient: {
        files: {
          list: listMock,
          create: createMock,
        },
      } as unknown as NonNullable<
        ConstructorParameters<typeof GoogleDriveService>[0]
      >['driveClient'],
      supabaseClient: {
        storage: {
          from: () => ({
            upload: supabaseUploadMock,
          }),
        },
      } as unknown as TypedSupabaseClient,
    });

    const uploaded = await driveService.uploadDocument({
      referenceMonth: '2026-11',
      category: 'LUZ',
      providerName: 'Luz - EDP',
      kind: 'FATURA',
      extension: 'pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 nov'),
    });

    expect(uploaded.storageProvider).toBe('GOOGLE_DRIVE');
    expect(uploaded.fileId).toBe('drive-file-nov-1');
    expect(uploaded.folderPath).toEqual(['#8-Novembro/2026', 'Contas']);
    // Supabase Storage MUST NOT be called when primary Google Drive succeeds
    expect(supabaseUploadMock).not.toHaveBeenCalled();
  });

  it('falls back to Supabase Storage ONLY when primary Google Drive throws an error', async () => {
    const listMock = vi
      .fn()
      .mockRejectedValue(new Error('Google Drive API quota or permission error'));
    const createMock = vi
      .fn()
      .mockRejectedValue(new Error('Google Drive API quota or permission error'));

    const supabaseUploadMock = vi.fn().mockResolvedValue({ error: null });
    const getPublicUrlMock = vi.fn().mockReturnValue({
      data: { publicUrl: 'https://supabase.co/storage/v1/object/public/CururuBucket/doc.pdf' },
    });

    const driveService = new GoogleDriveService({
      rootFolderId: '1Xe9NditnlI8eLQl-kMZgPVoCUlvgVZ73',
      driveClient: {
        files: {
          list: listMock,
          create: createMock,
        },
      } as unknown as NonNullable<
        ConstructorParameters<typeof GoogleDriveService>[0]
      >['driveClient'],
      supabaseClient: {
        storage: {
          from: () => ({
            upload: supabaseUploadMock,
            getPublicUrl: getPublicUrlMock,
          }),
        },
      } as unknown as TypedSupabaseClient,
    });

    const uploaded = await driveService.uploadDocument(
      {
        referenceMonth: '2026-11',
        category: 'LUZ',
        providerName: 'Luz - EDP',
        kind: 'FATURA',
        extension: 'pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 fallback'),
      },
      'CONTAS_MENSAIS'
    );

    expect(uploaded.storageProvider).toBe('SUPABASE_STORAGE');
    expect(uploaded.folderPath).toEqual(['#8-Novembro/2026', 'Contas']);
    expect(supabaseUploadMock).toHaveBeenCalledOnce();
  });

  it('reconciles Supabase Bucket files to Google Drive every 6h, removes migrated files from the bucket, and logs all attempts in execution_logs', async () => {
    const auditLogsInserted: Array<Record<string, unknown>> = [];
    const cycleUpdates: Array<Record<string, unknown>> = [];
    const bucketRemovedPaths: string[][] = [];

    const listMock = vi
      .fn()
      // 1st file (EDP): succeeds on Google Drive
      .mockResolvedValueOnce({
        data: { files: [{ id: 'folder-nov-2026', name: '#8-Novembro/2026' }] },
      })
      .mockResolvedValueOnce({
        data: { files: [{ id: 'folder-nov-contas', name: 'Contas' }] },
      })
      // 2nd file (Comgás): fails on Google Drive
      .mockRejectedValueOnce(new Error('Google Drive temporary 503 error'))
      .mockRejectedValueOnce(new Error('Google Drive temporary 503 error'));

    const createMock = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          id: 'drive-migrated-edp-123',
          webViewLink: 'https://drive.google.com/file/d/drive-migrated-edp-123/view',
        },
      })
      .mockRejectedValueOnce(new Error('Google Drive temporary 503 error'));

    const downloadMock = vi.fn().mockResolvedValue({
      data: new Blob([Buffer.from('%PDF-1.4 stored-in-bucket')]),
      error: null,
    });

    const removeMock = vi.fn().mockImplementation(async (paths: string[]) => {
      bucketRemovedPaths.push(paths);
      return { data: paths, error: null };
    });

    const fakeCyclesInBucket = [
      {
        id: 'cycle-edp-nov',
        provider_id: 'prov-edp',
        reference_month: '2026-11',
        status: 'PDF_CAPTURED',
        invoice_drive_file_id:
          '#8-Novembro/2026/Contas/2026-11_LUZ_LUZ_EDP_FATURA.pdf',
        invoice_drive_url:
          'https://supabase.co/storage/v1/object/public/CururuBucket/%238-Novembro/2026/Contas/2026-11_LUZ_LUZ_EDP_FATURA.pdf',
        receipt_drive_file_id: null,
        receipt_drive_url: null,
        bill_providers: {
          id: 'prov-edp',
          name: 'Luz - EDP',
          category: 'LUZ',
        },
      },
      {
        id: 'cycle-comgas-nov',
        provider_id: 'prov-comgas',
        reference_month: '2026-11',
        status: 'PDF_CAPTURED',
        invoice_drive_file_id:
          '#8-Novembro/2026/Contas/2026-11_GAS_GAS_COMGAS_FATURA.pdf',
        invoice_drive_url:
          'https://supabase.co/storage/v1/object/public/CururuBucket/%238-Novembro/2026/Contas/2026-11_GAS_GAS_COMGAS_FATURA.pdf',
        receipt_drive_file_id: null,
        receipt_drive_url: null,
        bill_providers: {
          id: 'prov-comgas',
          name: 'Gás - Comgás',
          category: 'GAS',
        },
      },
    ];

    const supabaseMock = {
      storage: {
        from: () => ({
          download: downloadMock,
          remove: removeMock,
        }),
      },
      from: (table: string) => {
        if (table === 'bill_cycles') {
          return {
            select: () => ({
              order: () => Promise.resolve({ data: fakeCyclesInBucket, error: null }),
            }),
            update: (payload: Record<string, unknown>) => ({
              eq: (col: string, val: string) => {
                cycleUpdates.push({ col, val, payload });
                return Promise.resolve({ error: null });
              },
            }),
          };
        }
        if (table === 'execution_logs') {
          return {
            insert: (row: Record<string, unknown>) => {
              auditLogsInserted.push(row);
              return Promise.resolve({ error: null });
            },
          };
        }
        return {};
      },
    } as unknown as TypedSupabaseClient;

    const driveService = new GoogleDriveService({
      rootFolderId: '1Xe9NditnlI8eLQl-kMZgPVoCUlvgVZ73',
      driveClient: {
        files: {
          list: listMock,
          create: createMock,
        },
      } as unknown as NonNullable<
        ConstructorParameters<typeof GoogleDriveService>[0]
      >['driveClient'],
      supabaseClient: supabaseMock,
    });

    const summary = await driveService.reconcileBucketToGoogleDrive();

    expect(summary.checkedItems).toBe(2);
    expect(summary.migratedCount).toBe(1);
    expect(summary.removedFromBucketCount).toBe(1);
    expect(summary.failedCount).toBe(1);

    // 1. EDP migrated to Google Drive and was removed from Supabase Bucket
    expect(cycleUpdates).toHaveLength(1);
    expect(cycleUpdates[0]).toEqual({
      col: 'id',
      val: 'cycle-edp-nov',
      payload: {
        invoice_drive_file_id: 'drive-migrated-edp-123',
        invoice_drive_url: 'https://drive.google.com/file/d/drive-migrated-edp-123/view',
      },
    });
    expect(bucketRemovedPaths).toEqual([
      ['#8-Novembro/2026/Contas/2026-11_LUZ_LUZ_EDP_FATURA.pdf'],
    ]);

    // 2. Both attempts (1 success + 1 failure) were recorded in execution_logs for audit
    expect(auditLogsInserted).toHaveLength(2);
    expect(auditLogsInserted[0].status).toBe('DRIVE_SYNC_SUCCESS');
    expect(auditLogsInserted[0].step_reached).toBe('BUCKET_TO_DRIVE_RECONCILE');
    expect(String(auditLogsInserted[0].sanitized_message)).toContain(
      'removido do Supabase Bucket'
    );

    expect(auditLogsInserted[1].status).toBe('DRIVE_SYNC_RETRY_FAILED');
    expect(auditLogsInserted[1].step_reached).toBe('BUCKET_TO_DRIVE_RECONCILE');
    expect(String(auditLogsInserted[1].sanitized_message)).toContain(
      'Arquivo mantido no Supabase Bucket'
    );
  });
});

describe('Receipt Text Extraction & Reconciliation Tolerance (±R$ 0,05)', () => {
  const sampleCandidates: OpenCycleCandidate[] = [
    {
      id: 'cycle-edp',
      provider_id: 'prov-edp',
      provider_name: 'Luz - EDP',
      provider_category: 'LUZ',
      reference_month: '2026-11',
      status: 'PDF_CAPTURED',
      amount_cents: 18450, // R$ 184,50
      due_date: '2026-11-15',
      barcode_hash: null,
      invoice_drive_file_id: 'f1',
      invoice_drive_url: 'https://drive/f1',
      receipt_drive_file_id: null,
      receipt_drive_url: null,
      attempt_count: 1,
      last_attempt_at: null,
      paid_at: null,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'cycle-comgas',
      provider_id: 'prov-comgas',
      provider_name: 'Gás - Comgás',
      provider_category: 'GAS',
      reference_month: '2026-11',
      status: 'PDF_CAPTURED',
      amount_cents: 9230, // R$ 92,30
      due_date: '2026-11-22',
      barcode_hash: null,
      invoice_drive_file_id: 'f2',
      invoice_drive_url: 'https://drive/f2',
      receipt_drive_file_id: null,
      receipt_drive_url: null,
      attempt_count: 1,
      last_attempt_at: null,
      paid_at: null,
      created_at: '',
      updated_at: '',
    },
  ];

  it('extracts BRL amount in cents and date from receipt text', () => {
    const sampleReceipt =
      'COMPROVANTE DE PAGAMENTO PIX\nData: 15/11/2026\nValor Pago: R$ 184,53\nRecebedor: EDP SAO PAULO';
    expect(extractAmountCentsFromText(sampleReceipt)).toBe(18453);
    expect(extractDateFromText(sampleReceipt)).toBe('2026-11-15');
  });

  it('matches uniquely when difference is within ±5 cents (R$ 0,05)', () => {
    const res = evaluateReceiptReconciliation(18454, sampleCandidates);
    expect(res.kind).toBe('EXACT_UNIQUE_MATCH');
    if (res.kind === 'EXACT_UNIQUE_MATCH') {
      expect(res.matchedCycle.id).toBe('cycle-edp');
      expect(res.diffCents).toBe(4);
    }
  });

  it('flags AMBIGUOUS_OR_DIVERGENT when value diverges by more than R$ 0,05 (interest/discount)', () => {
    const res = evaluateReceiptReconciliation(18990, sampleCandidates);
    expect(res.kind).toBe('AMBIGUOUS_OR_DIVERGENT');
    if (res.kind === 'AMBIGUOUS_OR_DIVERGENT') {
      expect(res.reason).toBe('VALUE_DIVERGENCE');
      // Sorted by closest value first
      expect(res.candidates[0].id).toBe('cycle-edp');
    }
  });
});

describe('Fastify Webhook Security (X-Telegram-Bot-Api-Secret-Token)', () => {
  it('rejects requests without valid X-Telegram-Bot-Api-Secret-Token header', async () => {
    const server = await buildFastifyServer({
      supabase: {} as TypedSupabaseClient,
      githubTrigger: {} as GitHubActionsTriggerService,
      webhookSecret: 'super_secret_webhook_token',
    });

    const unauthorizedResponse = await server.inject({
      method: 'POST',
      url: '/webhooks/telegram',
      payload: { update_id: 1 },
    });
    expect(unauthorizedResponse.statusCode).toBe(401);

    const authorizedResponse = await server.inject({
      method: 'POST',
      url: '/webhooks/telegram',
      headers: {
        'x-telegram-bot-api-secret-token': 'super_secret_webhook_token',
      },
      payload: { update_id: 1 },
    });
    expect(authorizedResponse.statusCode).toBe(200);
  });

  it('triggers dashboard link after 1 hour of bot inactivity', () => {
    setLastBotInteractionAt(null);
    const t0 = 1_000_000_000;

    // First interaction after cold start -> sends dashboard link
    expect(checkAndRecordBotInteraction(t0)).toBe(true);

    // Interaction 30 minutes later -> does NOT send dashboard link
    expect(checkAndRecordBotInteraction(t0 + 30 * 60 * 1000)).toBe(false);

    // Interaction 1 hour after the 30-min interaction -> sends dashboard link again
    expect(
      checkAndRecordBotInteraction(t0 + 30 * 60 * 1000 + INACTIVITY_THRESHOLD_MS)
    ).toBe(true);
  });

  it('normalizes sendable Telegram chat IDs prioritizing numeric IDs and preserving @ prefix for usernames', async () => {
    const { getSendableTelegramChatIds } = await import('./bot/telegram.js');
    expect(getSendableTelegramChatIds('123456789, @lucasdlg5')).toEqual(['123456789']);
    expect(getSendableTelegramChatIds('lucasdlg5')).toEqual(['@lucasdlg5']);
  });

  it('builds the two inactivity messages: (1) bot capabilities and (2) due dates of analyzed unpaid bills', async () => {
    const {
      buildBotCapabilitiesWelcomeMessage,
      buildUnpaidAnalyzedBillsMessage,
    } = await import('./bot/telegram.js');

    const msg1 = buildBotCapabilitiesWelcomeMessage('https://painel.exemplo.com');
    expect(msg1).toContain('Aqui está o que eu posso fazer por você');
    expect(msg1).toContain('/status');
    expect(msg1).toContain('/pendentes');
    expect(msg1).toContain('/rodar <conta>');
    expect(msg1).toContain('https://painel.exemplo.com');

    const msg2 = buildUnpaidAnalyzedBillsMessage([
      {
        providerName: 'Gás - Comgás',
        referenceMonth: '2026-11',
        status: 'PDF_CAPTURED',
        amountCents: 8740,
        dueDate: '2026-11-22',
        invoiceDriveUrl: 'https://drive.google.com/file/d/comgas/view',
      },
      {
        providerName: 'Luz - EDP',
        referenceMonth: '2026-11',
        status: 'PDF_CAPTURED',
        amountCents: 24890,
        dueDate: '2026-11-15',
        invoiceDriveUrl: 'https://drive.google.com/file/d/edp/view',
      },
    ]);

    expect(msg2).toContain('Datas de Vencimento — Contas Analisadas e Não Pagas');
    // Ordered chronologically by due date (15/11/2026 before 22/11/2026)
    expect(msg2.indexOf('15/11/2026')).toBeLessThan(msg2.indexOf('22/11/2026'));
    expect(msg2).toContain('Luz - EDP');
    expect(msg2).toContain('248,90');
    expect(msg2).toContain('Gás - Comgás');
    expect(msg2).toContain('87,40');
  });
});

describe('Santander PDFs, Resilient Parsing, Telegram Callback Bounds & Candidate Ranking', () => {
  it('parses all 4 Santander PDF OCR texts (Pix, payment receipts, and boleto with/without Valor Cobrado)', () => {
    const saaePix = [
      'Comprovante do Pix',
      '21/11/2026 - 13:50:53',
      'Valor pago',
      'R$ 96,74',
      'Dados do recebedor',
      'Para',
      'Saae Servico Autonomo de Agua e Esgoto de Jacarei',
      'CNPJ',
      '48.***.***/0001-6*',
      'Código de autenticação',
      '89BE486AF8FC3CF89814848',
    ].join('\n');

    expect(extractAmountCentsFromText(saaePix)).toBe(9674);
    expect(extractDateFromText(saaePix)).toBe('2026-11-21');
    expect(extractBeneficiaryFromText(saaePix)).toBe(
      'Saae Servico Autonomo de Agua e Esgoto de Jacarei'
    );
    expect(detectDocumentKindFromText(saaePix)).toBe('COMPROVANTE');

    const netJacareiReceipt = [
      'Comprovante de Pagamento',
      '21/11/2026 13:53:03',
      'Valor Pago',
      'R$ 129,90',
      'Data de Vencimento',
      '20/11/2026',
      'Nome do Beneficiário',
      'Net Jacarei Telecon Ltda Epp',
      'Nome do Beneficiário Final',
      'Net Jacarei Telecom Ltda',
      'Valor nominal',
      'R$ 134,90',
      'Autenticação bancária',
      'MBBMXsl19RtnvPY4mjbrPRV',
    ].join('\n');

    expect(extractAmountCentsFromText(netJacareiReceipt)).toBe(12990);
    expect(extractDateFromText(netJacareiReceipt)).toBe('2026-11-21');
    expect(extractBeneficiaryFromText(netJacareiReceipt)).toBe(
      'Net Jacarei Telecom Ltda'
    );
    expect(detectDocumentKindFromText(netJacareiReceipt)).toBe('COMPROVANTE');

    const aluguelReceipt = [
      'Comprovante de Pagamento',
      '30/11/2026 23:27:11',
      'Valor pago',
      'R$ 1.439,29',
      'Nome do beneficiário',
      'Cristina Sarturi Rosendo Corret',
      'Autenticação bancária',
      'MBB49cPTMwbu8liovKRpWyP',
    ].join('\n');

    expect(extractAmountCentsFromText(aluguelReceipt)).toBe(143929);
    expect(extractDateFromText(aluguelReceipt)).toBe('2026-11-30');
    expect(extractBeneficiaryFromText(aluguelReceipt)).toBe(
      'Cristina Sarturi Rosendo Corret'
    );
    expect(detectDocumentKindFromText(aluguelReceipt)).toBe('COMPROVANTE');

    const aluguelBoletoWithCobrado = [
      '033-7 RECIBO DO PAGADOR',
      'PAGÁVEL PREFERENCIALMENTE NO SANTANDER',
      'Vencimento',
      '30/11/2026',
      'Beneficiário',
      'CRISTINA SARTURI ROSENDO CORRETAGEM DE IMOVEIS E G - 64.230.660/0001-41',
      'Nosso Número',
      '287',
      '(=) Valor do Documento',
      '1.439,29',
      '(=) Valor Cobrado',
      '1.439,29',
      'Autenticação Mecânica',
    ].join('\n');

    expect(extractAmountCentsFromText(aluguelBoletoWithCobrado)).toBe(143929);
    expect(extractDateFromText(aluguelBoletoWithCobrado)).toBe('2026-11-30');
    expect(extractBeneficiaryFromText(aluguelBoletoWithCobrado)).toBe(
      'CRISTINA SARTURI ROSENDO CORRETAGEM DE IMOVEIS E G'
    );
    expect(detectDocumentKindFromText(aluguelBoletoWithCobrado)).toBe('FATURA');

    const aluguelBoletoOnlyValorDocumento = [
      '033-7 RECIBO DO PAGADOR',
      'Vencimento',
      '30/11/2026',
      'Beneficiário',
      'CRISTINA SARTURI ROSENDO CORRETAGEM DE IMOVEIS E G - 64.230.660/0001-41',
      '(=) Valor do Documento',
      '1.439,29',
    ].join('\n');

    expect(extractAmountCentsFromText(aluguelBoletoOnlyValorDocumento)).toBe(143929);
    expect(detectDocumentKindFromText(aluguelBoletoOnlyValorDocumento)).toBe('FATURA');
  });

  it('does not throw when parsePdfReceipt receives malformed PDF bytes', async () => {
    const res = await parsePdfReceipt(Buffer.from('not-a-valid-pdf'), {
      geminiApiKey: '',
    });
    expect(res.amountCents).toBeNull();
    expect(res.documentKind).toBe('UNKNOWN');
  });

  it('keeps all InlineKeyboard callback_data payloads <= 64 bytes and includes toggle + cancel', () => {
    const keyboard = buildReconciliationKeyboard(
      'a1b2c3d4',
      [
        {
          cycleId: '123e4567-e89b-12d3-a456-426614174000',
          providerId: '223e4567-e89b-12d3-a456-426614174000',
          providerName: 'Água - SAAE Jacareí',
          providerCategory: 'AGUA',
          referenceMonth: '2026-11',
          status: 'PDF_CAPTURED',
          amountCents: 9674,
          matchScore: 18,
        },
        {
          cycleId: null,
          providerId: '323e4567-e89b-12d3-a456-426614174000',
          providerName: 'Aluguel Mensal',
          providerCategory: 'ALUGUEL',
          referenceMonth: '2026-11',
          status: 'NEW_CYCLE',
          amountCents: null,
          matchScore: 10,
        },
      ],
      'COMPROVANTE'
    );

    const callbackDataList = keyboard.inline_keyboard
      .flat()
      .map((btn) => ('callback_data' in btn ? btn.callback_data : undefined))
      .filter((d): d is string => Boolean(d));

    expect(callbackDataList).toContain('rc:a1b2c3d4:0');
    expect(callbackDataList).toContain('rc:a1b2c3d4:1');
    expect(callbackDataList).toContain('rc:a1b2c3d4:t');
    expect(callbackDataList).toContain('rc:a1b2c3d4:x');
    for (const cb of callbackDataList) {
      expect(Buffer.byteLength(cb, 'utf8')).toBeLessThanOrEqual(64);
    }
  });

  it('includes active providers without existing bill_cycles rows and ranks by beneficiary hint', () => {
    const activeProviders = [
      { id: 'prov-luz', name: 'Luz - EDP', category: 'LUZ' as const },
      { id: 'prov-agua', name: 'Água - SAAE Jacareí', category: 'AGUA' as const },
      { id: 'prov-net', name: 'Internet - NJCI', category: 'INTERNET' as const },
      { id: 'prov-aluguel', name: 'Aluguel Mensal', category: 'ALUGUEL' as const },
    ];

    const openCycles: OpenCycleCandidate[] = [
      {
        id: 'cycle-luz',
        provider_id: 'prov-luz',
        provider_name: 'Luz - EDP',
        provider_category: 'LUZ',
        reference_month: '2026-11',
        status: 'PDF_CAPTURED',
        amount_cents: 40045,
        due_date: '2026-11-15',
        barcode_hash: null,
        invoice_drive_file_id: null,
        invoice_drive_url: null,
        receipt_drive_file_id: null,
        receipt_drive_url: null,
        attempt_count: 1,
        last_attempt_at: null,
        paid_at: null,
        created_at: '',
        updated_at: '',
      },
    ];

    const saaeRanked = buildAttachmentReconciliationOptions({
      openCycles,
      activeProviders,
      extractedAmountCents: 9674,
      extractedMonth: '2026-11',
      fallbackMonth: '2026-11',
      hintText: 'Saae Servico Autonomo de Agua e Esgoto de Jacarei',
    });
    expect(saaeRanked[0].providerName).toBe('Água - SAAE Jacareí');
    expect(saaeRanked[0].cycleId).toBeNull();
    expect(saaeRanked[0].status).toBe('NEW_CYCLE');

    const netRanked = buildAttachmentReconciliationOptions({
      openCycles,
      activeProviders,
      extractedAmountCents: 12990,
      extractedMonth: '2026-11',
      fallbackMonth: '2026-11',
      hintText: 'Net Jacarei Telecom Ltda',
    });
    expect(netRanked[0].providerName).toBe('Internet - NJCI');

    const aluguelRanked = buildAttachmentReconciliationOptions({
      openCycles,
      activeProviders,
      extractedAmountCents: 143929,
      extractedMonth: '2026-11',
      fallbackMonth: '2026-11',
      hintText: 'CRISTINA SARTURI ROSENDO CORRETAGEM DE IMOVEIS',
    });
    expect(aluguelRanked[0].providerName).toBe('Aluguel Mensal');
  });

  it('escapes underscores and Markdown tokens in filenames for Telegram messages', () => {
    expect(
      escapeTelegramMarkdown('2026-11_AGUA_AGUA_SAAE_JACAREI_COMPROVANTE.pdf')
    ).toBe('2026-11\\_AGUA\\_AGUA\\_SAAE\\_JACAREI\\_COMPROVANTE.pdf');
  });
});

describe('Dashboard CRUD API Routes (Edit & Delete Cycles, Providers, and Logs)', () => {
  it('supports POST /api/cycles, PUT /api/cycles/:id (clearing file_id when url=null), DELETE /api/cycles/:id, and 404/400 responses', async () => {
    const cycleUpdates: Array<Record<string, unknown>> = [];
    const upsertedPayloads: Array<Record<string, unknown>> = [];
    const deletedIds: string[] = [];

    const supabaseMock = {
      from: (table: string) => {
        if (table === 'bill_cycles') {
          return {
            upsert: (payload: Record<string, unknown>) => {
              upsertedPayloads.push(payload);
              return {
                select: () => ({
                  single: async () => ({
                    data: { id: 'cycle-upserted-1', ...payload },
                    error: null,
                  }),
                }),
              };
            },
            update: (payload: Record<string, unknown>) => {
              cycleUpdates.push(payload);
              return {
                eq: (_col: string, val: string) => ({
                  select: () => ({
                    maybeSingle: async () =>
                      val === 'missing-id'
                        ? { data: null, error: null }
                        : { data: { id: val, ...payload }, error: null },
                  }),
                }),
              };
            },
            delete: () => ({
              eq: (_col: string, val: string) => ({
                select: () => ({
                  maybeSingle: async () => {
                    if (val === 'missing-id') return { data: null, error: null };
                    deletedIds.push(val);
                    return { data: { id: val }, error: null };
                  },
                }),
              }),
            }),
          };
        }
        return {};
      },
    } as unknown as TypedSupabaseClient;

    const server = await buildFastifyServer({
      supabase: supabaseMock,
      githubTrigger: {} as GitHubActionsTriggerService,
    });

    const upsertRes = await server.inject({
      method: 'POST',
      url: '/api/cycles',
      payload: {
        provider_id: 'prov-agua',
        reference_month: '2026-11',
        status: 'PAID_RECONCILED',
        amount_cents: 9674,
        paid_at: '2026-11-21',
      },
    });
    expect(upsertRes.statusCode).toBe(200);
    expect(upsertedPayloads[0].paid_at).toBe('2026-11-21T12:00:00.000Z');

    const updateRes = await server.inject({
      method: 'PUT',
      url: '/api/cycles/cycle-123',
      payload: {
        status: 'PDF_CAPTURED',
        amount_cents: 13490,
        receipt_drive_url: null,
      },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(cycleUpdates[0].receipt_drive_url).toBeNull();
    expect(cycleUpdates[0].receipt_drive_file_id).toBeNull();

    const invalidUpdateRes = await server.inject({
      method: 'PUT',
      url: '/api/cycles/cycle-123',
      payload: { due_date: 'invalid-date' },
    });
    expect(invalidUpdateRes.statusCode).toBe(400);

    const notFoundDeleteRes = await server.inject({
      method: 'DELETE',
      url: '/api/cycles/missing-id',
    });
    expect(notFoundDeleteRes.statusCode).toBe(404);

    const deleteRes = await server.inject({
      method: 'DELETE',
      url: '/api/cycles/cycle-123',
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(deletedIds).toEqual(['cycle-123']);
  });

  it('supports PUT/DELETE /api/providers/:id (stripping encrypted_secrets) and PUT/DELETE /api/logs/:id (sanitizing PII)', async () => {
    const logUpdates: Array<Record<string, unknown>> = [];

    const supabaseMock = {
      from: (table: string) => {
        if (table === 'bill_providers') {
          return {
            update: (payload: Record<string, unknown>) => ({
              eq: (_col: string, val: string) => ({
                select: () => ({
                  maybeSingle: async () =>
                    val === 'missing'
                      ? { data: null, error: null }
                      : {
                          data: {
                            id: val,
                            name: 'Luz - EDP',
                            category: 'LUZ',
                            mode: 'WEB_AUTOMATION',
                            is_active: true,
                            trigger_day: 5,
                            due_day_default: 15,
                            portal_url: 'https://www.edponline.com.br/',
                            max_retry_days: 3,
                            workflow_steps: [],
                            fallback_workflow_steps: [],
                            created_at: '',
                            updated_at: '',
                            ...payload,
                          },
                          error: null,
                        },
                }),
              }),
            }),
            delete: () => ({
              eq: (_col: string, val: string) => ({
                select: () => ({
                  maybeSingle: async () =>
                    val === 'missing'
                      ? { data: null, error: null }
                      : { data: { id: val }, error: null },
                }),
              }),
            }),
          };
        }
        if (table === 'execution_logs') {
          return {
            update: (payload: Record<string, unknown>) => {
              logUpdates.push(payload);
              return {
                eq: (_col: string, val: string) => ({
                  select: () => ({
                    maybeSingle: async () => ({
                      data: { id: val, ...payload },
                      error: null,
                    }),
                  }),
                }),
              };
            },
            delete: () => ({
              eq: (_col: string, val: string) => ({
                select: () => ({
                  maybeSingle: async () => ({ data: { id: val }, error: null }),
                }),
              }),
            }),
          };
        }
        return {};
      },
    } as unknown as TypedSupabaseClient;

    const server = await buildFastifyServer({
      supabase: supabaseMock,
      githubTrigger: {} as GitHubActionsTriggerService,
    });

    const provPut = await server.inject({
      method: 'PUT',
      url: '/api/providers/prov-1',
      payload: { name: 'Luz - EDP SP', due_day_default: 10 },
    });
    expect(provPut.statusCode).toBe(200);
    const provBody = provPut.json() as { provider: Record<string, unknown> };
    expect(provBody.provider.name).toBe('Luz - EDP SP');
    expect(provBody.provider.encrypted_secrets).toEqual({});

    const provDel = await server.inject({
      method: 'DELETE',
      url: '/api/providers/prov-1',
    });
    expect(provDel.statusCode).toBe(200);
    expect(provDel.json()).toEqual({ deletedId: 'prov-1' });

    const logPut = await server.inject({
      method: 'PUT',
      url: '/api/logs/log-1',
      payload: {
        status: 'SUCCESS',
        sanitized_message: 'Ajuste manual para CPF 123.456.789-01 concluído',
      },
    });
    expect(logPut.statusCode).toBe(200);
    expect(logUpdates[0].sanitized_message).toBe(
      'Ajuste manual para CPF [REDACTED_CPF] concluído'
    );

    const logDel = await server.inject({
      method: 'DELETE',
      url: '/api/logs/log-1',
    });
    expect(logDel.statusCode).toBe(200);
    expect(logDel.json()).toEqual({ deletedId: 'log-1' });
  });
});

describe('Multi-Signal Auto-Identification Confidence Engine & Google Drive OAuth2 / Diagnostics', () => {
  const activeProviders = [
    { id: 'prov-luz', name: 'Luz - EDP', category: 'LUZ' as const, due_day_default: 15 },
    { id: 'prov-agua', name: 'Água - SAAE Jacareí', category: 'AGUA' as const, due_day_default: 13 },
    { id: 'prov-net', name: 'Internet - NJCI', category: 'INTERNET' as const, due_day_default: 20 },
    { id: 'prov-gas', name: 'Gás - Comgás', category: 'GAS' as const, due_day_default: 22 },
    { id: 'prov-aluguel', name: 'Aluguel Mensal', category: 'ALUGUEL' as const, due_day_default: 30 },
    { id: 'prov-condo', name: 'Condomínio Residencial', category: 'CONDOMINIO' as const, due_day_default: 10 },
  ];

  const historicalAmountByProvider = new Map<string, number>([
    ['prov-luz', 19363],
    ['prov-agua', 7942],
    ['prov-net', 13490],
    ['prov-gas', 4788],
    ['prov-aluguel', 130000],
    ['prov-condo', 22566],
  ]);

  const saaePixText = [
    'Comprovante do Pix',
    '21/11/2026 - 13:50:53',
    'Valor pago',
    'R$ 96,74',
    'Dados do recebedor',
    'Para',
    'Saae Servico Autonomo de Agua e Esgoto de Jacarei',
    'CNPJ',
    '48.***.***/0001-6*',
    'Dados do pagador',
    'De',
    'Pedro Armando Macedo Lopes',
    'Código de autenticação',
    '89BE486AF8FC3CF89814848',
  ].join('\n');

  const netJacareiText = [
    'Comprovante de Pagamento',
    '21/11/2026 13:53:03',
    'Valor Pago',
    'R$ 129,90',
    'Código de barras',
    '34191.09016 77981.075334 30463.150000 5 16360000013490',
    'Data de Vencimento',
    '20/11/2026',
    'Nome do Beneficiário',
    'Net Jacarei Telecon Ltda Epp',
    'Documento do Beneficiário',
    '50.920.230/0001-47',
    'Nome do Beneficiário Final',
    'Net Jacarei Telecom Ltda',
    'Nome do pagador',
    'Pedro Armando Macedo Lopes',
    'Autenticação bancária',
    'MBBMXsl19RtnvPY4mjbrPRV',
  ].join('\n');

  const aluguelReceiptText = [
    'Comprovante de Pagamento',
    '30/11/2026 23:27:11',
    'Valor pago',
    'R$ 1.439,29',
    'Código de barras',
    '03399.07875 31500.000000 00028.701019 1 16460000143929',
    'Data de vencimento',
    '30/11/2026',
    'Nome do beneficiário',
    'Cristina Sarturi Rosendo Corret',
    'Documento do beneficiário',
    '64.230.660/0001-41',
    'Nome do pagador',
    'Pedro Armando Macedo',
    'Autenticação bancária',
    'MBB49cPTMwbu8liovKRpWyP',
  ].join('\n');

  const aluguelBoletoText = [
    '033-7 RECIBO DO PAGADOR',
    'PAGÁVEL PREFERENCIALMENTE NO SANTANDER',
    'Vencimento',
    '30/11/2026',
    'Beneficiário',
    'CRISTINA SARTURI ROSENDO CORRETAGEM DE IMOVEIS E G - 64.230.660/0001-41',
    'Nosso Número',
    '287',
    'Pagador: PEDRO ARMANDO MACEDO 479.839.258-83',
    '033-7 03399.07875 31500.000000 00028.701019 1 16460000143929',
    '(=) Valor do Documento',
    '1.439,29',
    '(=) Valor Cobrado',
    '1.439,29',
    'Autenticação Mecânica',
  ].join('\n');

  it('extracts due dates, beneficiary CNPJs, payer names, and identical barcodeHash across boleto + receipt', () => {
    expect(extractDueDateFromText(saaePixText)).toBeNull();
    expect(extractBeneficiaryDocumentFromText(saaePixText)).toBe('48.***.***/0001-6*');
    expect(extractPayerNameFromText(saaePixText)).toBe('Pedro Armando Macedo Lopes');

    expect(extractDueDateFromText(netJacareiText)).toBe('2026-11-20');
    expect(extractBeneficiaryDocumentFromText(netJacareiText)).toBe('50.920.230/0001-47');
    expect(extractPayerNameFromText(netJacareiText)).toBe('Pedro Armando Macedo Lopes');
    expect(extractBarcodeHashFromText(netJacareiText)).toMatch(/^[0-9a-f]{64}$/);

    const receiptBarcodeHash = extractBarcodeHashFromText(aluguelReceiptText);
    const boletoBarcodeHash = extractBarcodeHashFromText(aluguelBoletoText);
    expect(receiptBarcodeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(boletoBarcodeHash).toBe(receiptBarcodeHash);
    expect(extractDueDateFromText(aluguelBoletoText)).toBe('2026-11-30');
    expect(extractBeneficiaryDocumentFromText(aluguelBoletoText)).toBe('64.230.660/0001-41');
    expect(extractPayerNameFromText(aluguelBoletoText)).toBe('PEDRO ARMANDO MACEDO');
  });

  it('auto-reconciles all 4 Santander PDFs with zero buttons when indicators have high confidence', () => {
    const cases = [
      { text: saaePixText, expectedProvider: 'Água - SAAE Jacareí', expectedKind: 'COMPROVANTE' },
      { text: netJacareiText, expectedProvider: 'Internet - NJCI', expectedKind: 'COMPROVANTE' },
      { text: aluguelReceiptText, expectedProvider: 'Aluguel Mensal', expectedKind: 'COMPROVANTE' },
      { text: aluguelBoletoText, expectedProvider: 'Aluguel Mensal', expectedKind: 'FATURA' },
    ];

    for (const c of cases) {
      const amountCents = extractAmountCentsFromText(c.text);
      const paidDate = extractDateFromText(c.text);
      const dueDate = extractDueDateFromText(c.text);
      const beneficiary = extractBeneficiaryFromText(c.text);
      const beneficiaryDocument = extractBeneficiaryDocumentFromText(c.text);
      const barcodeHash = extractBarcodeHashFromText(c.text);
      const documentKind = detectDocumentKindFromText(c.text);

      expect(documentKind).toBe(c.expectedKind);

      const options = buildAttachmentReconciliationOptions({
        openCycles: [],
        activeProviders,
        historicalAmountByProvider,
        extractedAmountCents: amountCents,
        extractedMonth: '2026-11',
        fallbackMonth: '2026-11',
        hintText: `${beneficiary ?? ''} ${beneficiaryDocument ?? ''}`,
        maxOptions: 10,
      });

      const confidence = evaluateAttachmentConfidence({
        options,
        extractedAmountCents: amountCents,
        extractedDueDate: dueDate,
        extractedPaidDate: paidDate,
        extractedBeneficiary: beneficiary,
        extractedBeneficiaryDocument: beneficiaryDocument,
        extractedBarcodeHash: barcodeHash,
        extractedDocumentKind: documentKind,
        rawHintText: c.text,
      });

      expect(confidence.decision).toBe('AUTO_RECONCILE');
      expect(confidence.selectedOption?.providerName).toBe(c.expectedProvider);
      expect(confidence.confidenceScore).toBeGreaterThanOrEqual(55);
      expect(confidence.marginScore).toBeGreaterThanOrEqual(20);
    }
  });

  it('shows confirmation buttons when there is a large value divergence or ambiguous/unknown indicators', () => {
    const divergentOptions = buildAttachmentReconciliationOptions({
      openCycles: [],
      activeProviders,
      historicalAmountByProvider,
      extractedAmountCents: 40000, // R$ 400,00 vs expected R$ 1.300,00 (-69%)
      extractedMonth: '2026-11',
      fallbackMonth: '2026-11',
      hintText: 'Cristina Sarturi Rosendo Corret',
    });

    const divergentConfidence = evaluateAttachmentConfidence({
      options: divergentOptions,
      extractedAmountCents: 40000,
      extractedDueDate: '2026-11-30',
      extractedPaidDate: '2026-11-30',
      extractedBeneficiary: 'Cristina Sarturi Rosendo Corret',
      extractedBeneficiaryDocument: '64.230.660/0001-41',
      extractedBarcodeHash: null,
      extractedDocumentKind: 'COMPROVANTE',
      rawHintText: 'Cristina Sarturi Rosendo Corret',
    });

    expect(divergentConfidence.decision).toBe('NEEDS_CONFIRMATION');
    expect(divergentConfidence.hasLargeValueDivergence).toBe(true);

    const ambiguousOptions = buildAttachmentReconciliationOptions({
      openCycles: [],
      activeProviders,
      historicalAmountByProvider,
      extractedAmountCents: 15000,
      extractedMonth: '2026-11',
      fallbackMonth: '2026-11',
      hintText: null,
    });

    const ambiguousConfidence = evaluateAttachmentConfidence({
      options: ambiguousOptions,
      extractedAmountCents: 15000,
      extractedDueDate: null,
      extractedPaidDate: '2026-11-18',
      extractedBeneficiary: null,
      extractedBeneficiaryDocument: null,
      extractedBarcodeHash: null,
      extractedDocumentKind: 'COMPROVANTE',
      rawHintText: null,
    });

    expect(ambiguousConfidence.decision).toBe('NEEDS_CONFIRMATION');
  });

  it('auto-reconciles by exact barcodeHash match even without beneficiary text', () => {
    const barcodeHash = extractBarcodeHashFromText(aluguelBoletoText)!;
    const cycleWithBarcode: OpenCycleCandidate = {
      id: 'cyc-aluguel-nov',
      provider_id: 'prov-aluguel',
      provider_name: 'Aluguel Mensal',
      provider_category: 'ALUGUEL',
      reference_month: '2026-11',
      status: 'PDF_CAPTURED',
      amount_cents: 143929,
      due_date: '2026-11-30',
      barcode_hash: barcodeHash,
      invoice_drive_file_id: 'drive-1',
      invoice_drive_url: 'https://drive/1',
      receipt_drive_file_id: null,
      receipt_drive_url: null,
      attempt_count: 1,
      last_attempt_at: null,
      paid_at: null,
      created_at: '',
      updated_at: '',
    };

    const options = buildAttachmentReconciliationOptions({
      openCycles: [cycleWithBarcode],
      activeProviders,
      historicalAmountByProvider,
      extractedAmountCents: 143929,
      extractedMonth: '2026-11',
      fallbackMonth: '2026-11',
      hintText: null,
    });

    const confidence = evaluateAttachmentConfidence({
      options,
      extractedAmountCents: 143929,
      extractedDueDate: null,
      extractedPaidDate: null,
      extractedBeneficiary: null,
      extractedBeneficiaryDocument: null,
      extractedBarcodeHash: barcodeHash,
      extractedDocumentKind: 'COMPROVANTE',
      rawHintText: null,
    });

    expect(confidence.decision).toBe('AUTO_RECONCILE');
    expect(confidence.selectedOption?.providerName).toBe('Aluguel Mensal');
    expect(confidence.matchedSignals).toContain('Código de barras idêntico');
  });

  it('initializes GoogleDriveService in OAuth2 mode and reports actionable fallbackReason on Service Account 0-byte quota error', async () => {
    const oauthDrive = new GoogleDriveService({
      rootFolderId: '1Xe9NditnlI8eLQl-kMZgPVoCUlvgVZ73',
      oauthClientId: 'test-client-id',
      oauthClientSecret: 'test-client-secret',
      oauthRefreshToken: 'test-refresh-token',
    });
    expect(oauthDrive.getDiagnostics().authMode).toBe('OAUTH2');
    expect(oauthDrive.getDiagnostics().initError).toBeNull();

    const quotaErr = new Error(
      'Service Accounts do not have storage quota. Leverage shared drives, or use OAuth delegation instead.'
    );
    const supabaseUploadMock = vi.fn().mockResolvedValue({ error: null });
    const getPublicUrlMock = vi.fn().mockReturnValue({
      data: {
        publicUrl:
          'https://supabase.co/storage/v1/object/public/CururuBucket/2026-11_ALUGUEL_ALUGUEL_MENSAL_COMPROVANTE.pdf',
      },
    });

    const fallbackDrive = new GoogleDriveService({
      rootFolderId: '1Xe9NditnlI8eLQl-kMZgPVoCUlvgVZ73',
      driveClient: {
        files: {
          list: vi.fn().mockRejectedValue(quotaErr),
          create: vi.fn().mockRejectedValue(quotaErr),
        },
      } as unknown as NonNullable<
        ConstructorParameters<typeof GoogleDriveService>[0]
      >['driveClient'],
      supabaseClient: {
        storage: {
          from: () => ({
            upload: supabaseUploadMock,
            getPublicUrl: getPublicUrlMock,
          }),
        },
      } as unknown as TypedSupabaseClient,
    });

    const uploaded = await fallbackDrive.uploadDocument(
      {
        referenceMonth: '2026-11',
        category: 'ALUGUEL',
        providerName: 'Aluguel Mensal',
        kind: 'COMPROVANTE',
        extension: 'pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 dummy'),
      },
      'CONTAS_MENSAIS'
    );

    expect(uploaded.storageProvider).toBe('SUPABASE_STORAGE');
    expect(uploaded.fallbackReason).toContain('OAuth2');
    expect(uploaded.fallbackReason).toContain('Shared Drive');
  });

  it('escapes Telegram HTML without adding backslashes before underscores in filenames', () => {
    expect(
      escapeTelegramHtml('2026-11_ALUGUEL_ALUGUEL_MENSAL_COMPROVANTE.pdf')
    ).toBe('2026-11_ALUGUEL_ALUGUEL_MENSAL_COMPROVANTE.pdf');
    expect(escapeTelegramHtml('<Luz & "Gás">')).toBe('&lt;Luz &amp; &quot;Gás&quot;&gt;');
  });

  it('updates existing Drive file in place and trashes extra duplicates instead of creating duplicate files', async () => {
    const listMock = vi
      .fn()
      // 1st call: list root children
      .mockResolvedValueOnce({
        data: { files: [{ id: 'folder-nov-2026', name: '#8-Novembro/2026' }] },
      })
      // 2nd call: list children of #8-Novembro/2026
      .mockResolvedValueOnce({
        data: { files: [{ id: 'folder-nov-comp', name: 'Comprovantes' }] },
      })
      // 3rd call: check existing fileName inside folder-nov-comp -> 2 duplicates found!
      .mockResolvedValueOnce({
        data: {
          files: [
            {
              id: 'drive-file-primary',
              name: '2026-11_ALUGUEL_ALUGUEL_MENSAL_COMPROVANTE.pdf',
              webViewLink: 'https://drive.google.com/file/d/drive-file-primary/view',
            },
            {
              id: 'drive-file-dup-1',
              name: '2026-11_ALUGUEL_ALUGUEL_MENSAL_COMPROVANTE.pdf',
            },
          ],
        },
      });

    const createMock = vi.fn();
    const updateMock = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          id: 'drive-file-primary',
          name: '2026-11_ALUGUEL_ALUGUEL_MENSAL_COMPROVANTE.pdf',
          webViewLink: 'https://drive.google.com/file/d/drive-file-primary/view',
        },
      })
      .mockResolvedValueOnce({ data: { id: 'drive-file-dup-1' } });

    const driveService = new GoogleDriveService({
      rootFolderId: '1Xe9NditnlI8eLQl-kMZgPVoCUlvgVZ73',
      driveClient: {
        files: {
          list: listMock,
          create: createMock,
          update: updateMock,
        },
      } as unknown as NonNullable<
        ConstructorParameters<typeof GoogleDriveService>[0]
      >['driveClient'],
    });

    const uploaded = await driveService.uploadDocument({
      referenceMonth: '2026-11',
      category: 'ALUGUEL',
      providerName: 'Aluguel Mensal',
      kind: 'COMPROVANTE',
      extension: 'pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 receipt'),
    });

    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledTimes(2);
    expect(updateMock.mock.calls[0][0]).toMatchObject({ fileId: 'drive-file-primary' });
    expect(updateMock.mock.calls[1][0]).toMatchObject({
      fileId: 'drive-file-dup-1',
      requestBody: { trashed: true },
    });
    expect(uploaded.fileId).toBe('drive-file-primary');
  });

  it('deduplicates concurrent reconcileBucketToGoogleDrive runs via in-flight lock and ignores duplicate Telegram update_ids', async () => {
    let queryCount = 0;
    const supabaseMock = {
      from: () => ({
        select: () => ({
          order: async () => {
            queryCount++;
            await new Promise((resolve) => setTimeout(resolve, 25));
            return { data: [], error: null };
          },
        }),
      }),
    } as unknown as TypedSupabaseClient;

    const driveService = new GoogleDriveService({
      rootFolderId: 'root-1',
      driveClient: {
        files: { list: vi.fn(), create: vi.fn() },
      } as unknown as NonNullable<
        ConstructorParameters<typeof GoogleDriveService>[0]
      >['driveClient'],
      supabaseClient: supabaseMock,
    });

    const [res1, res2] = await Promise.all([
      driveService.reconcileBucketToGoogleDrive(),
      driveService.reconcileBucketToGoogleDrive(),
    ]);
    expect(queryCount).toBe(1);
    expect(res1).toBe(res2);

    clearProcessedTelegramUpdates();
    expect(isDuplicateTelegramUpdate(998877, 1_000)).toBe(false);
    expect(isDuplicateTelegramUpdate(998877, 2_000)).toBe(true);
    expect(isDuplicateTelegramUpdate(998878, 2_000)).toBe(false);
  });

  it('resolves friendly /status months, human-friendly status labels, and matches Água - Sabesp for SAAE Pix', () => {
    const decNow = new Date('2026-12-03T12:00:00Z');
    expect(resolveStatusReferenceMonth('2026-11', decNow)).toBe('2026-11');
    expect(resolveStatusReferenceMonth('11', decNow)).toBe('2026-11');
    expect(resolveStatusReferenceMonth('novembro', decNow)).toBe('2026-11');
    expect(resolveStatusReferenceMonth('nov', decNow)).toBe('2026-11');
    expect(resolveStatusReferenceMonth(undefined, decNow)).toBe('2026-12');

    expect(formatFriendlyMonthLabel('2026-11')).toBe('Novembro/2026');
    expect(formatFriendlyCycleStatus('PAID_RECONCILED')).toBe('Pago');
    expect(formatFriendlyCycleStatus('PDF_CAPTURED')).toBe('Fatura pronta (em aberto)');
    expect(formatFriendlyCycleStatus('MANUAL_REQUIRED')).toBe('Envio manual pendente');

    const providersWithSabespName = [
      { id: 'prov-luz', name: 'Luz - EDP', category: 'LUZ' as const, due_day_default: 15 },
      { id: 'prov-agua', name: 'Água - Sabesp', category: 'AGUA' as const, due_day_default: 18 },
      { id: 'prov-net', name: 'Internet - NJCI', category: 'INTERNET' as const, due_day_default: 20 },
      { id: 'prov-aluguel', name: 'Aluguel Mensal', category: 'ALUGUEL' as const, due_day_default: 30 },
    ];

    const options = buildAttachmentReconciliationOptions({
      openCycles: [],
      activeProviders: providersWithSabespName,
      historicalAmountByProvider: new Map([['prov-agua', 7942]]),
      extractedAmountCents: 9674,
      extractedMonth: '2026-11',
      fallbackMonth: '2026-11',
      hintText: 'Saae Servico Autonomo de Agua e Esgoto de Jacarei 48.***.***/0001-6*',
    });

    const confidence = evaluateAttachmentConfidence({
      options,
      extractedAmountCents: 9674,
      extractedDueDate: null,
      extractedPaidDate: '2026-11-21',
      extractedBeneficiary: 'Saae Servico Autonomo de Agua e Esgoto de Jacarei',
      extractedBeneficiaryDocument: '48.***.***/0001-6*',
      extractedBarcodeHash: null,
      extractedDocumentKind: 'COMPROVANTE',
      rawHintText: saaePixText,
    });

    expect(confidence.decision).toBe('AUTO_RECONCILE');
    expect(confidence.selectedOption?.providerName).toBe('Água - Sabesp');
  });

  it('correctly classifies Comgás DANFGAS invoice (with "valor pago" fine print) as FATURA for nov/2026 and routes Dec 3 Santander receipt back to 2026-11', () => {
    const comgasDanfgasText = `
Companhia de Gás de São Paulo
COMGAS
CNPJ 61.856.571/0006-21
DOCUMENTO AUXILIAR DA NOTA FISCAL ELETRÔNICA DO GÁS - DANFGAS
CHAVE DE ACESSO
3526 1161 8565 7100 0621 7600 1001 2721 0110 9474 3373
Vencimento
01.12.2026
Mês Ref. nov/2026
Valor total
R$28,44
836500000002284400577417004937615005006773021305
O pagamento desta conta não quita débitos anteriores. Sobre o valor pago após o vencimento incidirá multa de 2% e juros de mora de 0,033% ao dia.
Valor Total a Pagar
R$28,44
Vencimento
01.12.2026
Mês de Referência
nov/2026
NOTA FISCAL / CONTA DE GÁS
`;

    const comgasReceiptText = `
Comprovante de Pagamento
03/12/2026 - 09:05:19
Empresa:
COMGAS CIA DE GAS DE SP
Convenio de Arrecadacao:
00330154001004001308
Codigo de Barras:
83650000000-2 28440057741-7 00493761500-5 00677302130-5
Data de Pagamento:
03/12/2026
Valor:
R$ 28,44
Canal:
Mobile Banking
Autenticacao:
MBB0ekQfhlPTEkc6tSHo7pS
Central de Atendimento Santander
Comprovante de Pagamento1/1
`;

    // 1. Verificar extração da DANFGAS Comgás
    const danfgasKind = detectDocumentKindFromText(comgasDanfgasText);
    const danfgasRefMonth = extractReferenceMonthFromText(comgasDanfgasText);
    const danfgasDueDate = extractDueDateFromText(comgasDanfgasText);
    const danfgasAmount = extractAmountCentsFromText(comgasDanfgasText);
    const danfgasCnpj = extractBeneficiaryDocumentFromText(comgasDanfgasText);
    const danfgasBarcodeHash = extractBarcodeHashFromText(comgasDanfgasText);

    expect(danfgasKind).toBe('FATURA');
    expect(danfgasRefMonth).toBe('2026-11');
    expect(danfgasDueDate).toBe('2026-12-01');
    expect(danfgasAmount).toBe(2844);
    expect(danfgasCnpj).toBe('61.856.571/0006-21');
    expect(danfgasBarcodeHash).not.toBeNull();

    // 2. Verificar extração do comprovante Santander (mesmo código de barras, empresa e data)
    const receiptKind = detectDocumentKindFromText(comgasReceiptText);
    const receiptRefMonth = extractReferenceMonthFromText(comgasReceiptText);
    const receiptPaidDate = extractDateFromText(comgasReceiptText);
    const receiptAmount = extractAmountCentsFromText(comgasReceiptText);
    const receiptBeneficiary = extractBeneficiaryFromText(comgasReceiptText);
    const receiptBarcodeHash = extractBarcodeHashFromText(comgasReceiptText);

    expect(receiptKind).toBe('COMPROVANTE');
    expect(receiptRefMonth).toBeNull();
    expect(receiptPaidDate).toBe('2026-12-03');
    expect(receiptAmount).toBe(2844);
    expect(receiptBeneficiary).toBe('COMGAS CIA DE GAS DE SP');
    expect(receiptBarcodeHash).toBe(danfgasBarcodeHash);

    const gasProviders = [
      { id: 'prov-gas', name: 'Gás - Comgás', category: 'GAS' as const, due_day_default: 1 },
      { id: 'prov-luz', name: 'Luz - EDP', category: 'LUZ' as const, due_day_default: 15 },
    ];

    // 3. Arquivamento da DANFGAS -> Gás - Comgás (2026-11)
    const invoiceOptions = buildAttachmentReconciliationOptions({
      openCycles: [],
      activeProviders: gasProviders,
      extractedAmountCents: danfgasAmount,
      extractedMonth: danfgasRefMonth,
      hasExplicitReferenceMonth: Boolean(danfgasRefMonth),
      extractedPaidDate: null,
      fallbackMonth: '2026-12',
      hintText: `COMGAS ${danfgasCnpj} ${comgasDanfgasText}`,
    });

    const invoiceConfidence = evaluateAttachmentConfidence({
      options: invoiceOptions,
      extractedAmountCents: danfgasAmount,
      extractedDueDate: danfgasDueDate,
      extractedPaidDate: null,
      extractedBeneficiary: 'COMGAS',
      extractedBeneficiaryDocument: danfgasCnpj,
      extractedBarcodeHash: danfgasBarcodeHash,
      extractedDocumentKind: danfgasKind,
      rawHintText: comgasDanfgasText,
    });

    expect(invoiceConfidence.decision).toBe('AUTO_RECONCILE');
    expect(invoiceConfidence.selectedOption?.providerName).toBe('Gás - Comgás');
    expect(invoiceConfidence.selectedOption?.referenceMonth).toBe('2026-11');

    // 4a. Comprovante com ciclo de novembro em aberto -> não cria ciclo virtual em 2026-12 e concilia em 2026-11
    const openNovCycle: OpenCycleCandidate = {
      id: 'cycle-gas-nov',
      provider_id: 'prov-gas',
      provider_name: 'Gás - Comgás',
      provider_category: 'GAS',
      reference_month: '2026-11',
      status: 'PDF_CAPTURED',
      amount_cents: 2844,
      due_date: '2026-12-01',
      barcode_hash: danfgasBarcodeHash,
      invoice_drive_file_id: 'drive-gas-nov',
      invoice_drive_url: 'https://drive/gas-nov',
      receipt_drive_file_id: null,
      receipt_drive_url: null,
      attempt_count: 1,
      last_attempt_at: null,
      paid_at: null,
      created_at: '',
      updated_at: '',
    };

    const receiptWithOpenCycleOptions = buildAttachmentReconciliationOptions({
      openCycles: [openNovCycle],
      activeProviders: gasProviders,
      extractedAmountCents: receiptAmount,
      extractedMonth: '2026-12',
      hasExplicitReferenceMonth: false,
      extractedPaidDate: receiptPaidDate,
      fallbackMonth: '2026-12',
      hintText: `${receiptBeneficiary} ${comgasReceiptText}`,
    });

    expect(
      receiptWithOpenCycleOptions.filter((o) => o.providerId === 'prov-gas')
    ).toHaveLength(1);

    const receiptWithOpenCycleConfidence = evaluateAttachmentConfidence({
      options: receiptWithOpenCycleOptions,
      extractedAmountCents: receiptAmount,
      extractedDueDate: null,
      extractedPaidDate: receiptPaidDate,
      extractedBeneficiary: receiptBeneficiary,
      extractedBeneficiaryDocument: null,
      extractedBarcodeHash: receiptBarcodeHash,
      extractedDocumentKind: receiptKind,
      rawHintText: comgasReceiptText,
    });

    expect(receiptWithOpenCycleConfidence.decision).toBe('AUTO_RECONCILE');
    expect(receiptWithOpenCycleConfidence.selectedOption?.cycleId).toBe('cycle-gas-nov');
    expect(receiptWithOpenCycleConfidence.selectedOption?.referenceMonth).toBe('2026-11');

    // 4b. Comprovante enviado no início do mês (03/12) sem ciclo aberto prévio -> utilidade desloca para 2026-11
    const receiptNoOpenCycleOptions = buildAttachmentReconciliationOptions({
      openCycles: [],
      activeProviders: gasProviders,
      historicalAmountByProvider: new Map([['prov-gas', 2844]]),
      extractedAmountCents: receiptAmount,
      extractedMonth: '2026-12',
      hasExplicitReferenceMonth: false,
      extractedPaidDate: receiptPaidDate,
      fallbackMonth: '2026-12',
      hintText: `${receiptBeneficiary} ${comgasReceiptText}`,
    });

    const receiptNoOpenCycleConfidence = evaluateAttachmentConfidence({
      options: receiptNoOpenCycleOptions,
      extractedAmountCents: receiptAmount,
      extractedDueDate: null,
      extractedPaidDate: receiptPaidDate,
      extractedBeneficiary: receiptBeneficiary,
      extractedBeneficiaryDocument: null,
      extractedBarcodeHash: receiptBarcodeHash,
      extractedDocumentKind: receiptKind,
      rawHintText: comgasReceiptText,
    });

    expect(receiptNoOpenCycleConfidence.decision).toBe('AUTO_RECONCILE');
    expect(receiptNoOpenCycleConfidence.selectedOption?.providerName).toBe('Gás - Comgás');
    expect(receiptNoOpenCycleConfidence.selectedOption?.referenceMonth).toBe('2026-11');
  });
});
