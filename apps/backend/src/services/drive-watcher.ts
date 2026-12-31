import {
  type BillCategory,
  type BillCycleRow,
  type TypedSupabaseClient,
  createSanitizedLogger,
  isMissingColumnError,
  sanitizeLogText,
  stripOptionalBiCycleFields,
} from '@secretaria/shared';
import {
  type GoogleDriveService,
  matchesContasMensaisFolderName,
  normalizePtBrText,
} from './drive.js';
import {
  type DetectedDocumentKind,
  type ExtractedReceiptData,
  parseImageReceiptWithGemini,
  parsePdfReceipt,
} from './receipt-parser.js';
import {
  type OpenCycleCandidate,
  buildAttachmentReconciliationOptions,
  evaluateAttachmentConfidence,
  getCurrentAndPreviousReferenceMonths,
  resolveCompetenceMonth,
} from './reconciliation.js';

const logger = createSanitizedLogger('drive-watcher');

const DRIVE_FILE_ID_MARKER_REGEX = /\[drive_file_id:([^\]]+)\]/g;
const WATCHER_LOG_STATUSES = [
  'DRIVE_WATCHER_SEEN',
  'DRIVE_WATCHER_INGESTED',
  'DRIVE_WATCHER_UNCLASSIFIED',
] as const;

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

const SKIPPED_SUBFOLDER_KEYWORDS = ['splitwise', 'compras variadas', 'variadas'];

const RECEIPT_SUBFOLDER_PATTERN =
  /^(?:comprovantes?|recibos?(?:\s+(?:contas|casa))?|pagamentos?)\b/;
const INVOICE_SUBFOLDER_PATTERN = /^(?:contas?|faturas?|boletos?)\b/;

export interface DriveIngestedItem {
  fileId: string;
  fileName: string;
  providerId: string;
  providerName: string;
  referenceMonth: string;
  documentKind: 'FATURA' | 'COMPROVANTE';
  amountCents: number | null;
  dueDate: string | null;
  paidDate: string | null;
  webViewLink: string;
}

export interface DriveUnclassifiedItem {
  fileId: string;
  fileName: string;
  folderName: string;
  reason: string;
  webViewLink?: string;
}

export interface DriveScanReport {
  scannedMonths: string[];
  newFilesCount: number;
  ingestedItems: DriveIngestedItem[];
  unclassifiedItems: DriveUnclassifiedItem[];
  errors: string[];
  ranAt: string;
}

interface ScannedDriveCandidate {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  webViewLink: string;
  folderId: string;
  folderName: string;
  monthFolderId: string;
  monthReference: string;
  isLooseInMonthRoot: boolean;
  existingSubfolders: {
    contasFolderId: string | null;
    comprovantesFolderId: string | null;
  };
}

function resolveSupportedMimeType(file: {
  name: string;
  mimeType: string;
}): string | null {
  const normalizedMime = file.mimeType.toLowerCase();
  if (ALLOWED_MIME_TYPES.has(normalizedMime)) {
    return normalizedMime;
  }

  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith('.pdf')) return 'application/pdf';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  return null;
}

function matchesMonthFolder(folderName: string, referenceMonth: string): boolean {
  const trimmed = folderName.trim();
  if (trimmed === referenceMonth) return true;
  if (matchesContasMensaisFolderName(trimmed, referenceMonth)) return true;
  return new RegExp(`(?:^|[^0-9])${referenceMonth}(?:$|[^0-9])`).test(trimmed);
}

function classifySubfolderRole(
  folderName: string
): 'FATURA' | 'COMPROVANTE' | 'SKIP' {
  const normalized = normalizePtBrText(folderName.trim()).replace(/\s+/g, ' ');
  if (!normalized) return 'SKIP';
  if (SKIPPED_SUBFOLDER_KEYWORDS.some((kw) => normalized.includes(kw))) {
    return 'SKIP';
  }
  if (RECEIPT_SUBFOLDER_PATTERN.test(normalized)) return 'COMPROVANTE';
  if (INVOICE_SUBFOLDER_PATTERN.test(normalized)) return 'FATURA';
  return 'SKIP';
}

function inferDocumentKind(params: {
  extractedKind: DetectedDocumentKind;
  folderName: string;
  fileName: string;
}): DetectedDocumentKind {
  if (
    params.extractedKind === 'FATURA' ||
    params.extractedKind === 'COMPROVANTE'
  ) {
    return params.extractedKind;
  }

  const normFolder = normalizePtBrText(params.folderName);
  if (normFolder.includes('comprovante') || normFolder.includes('recibo')) {
    return 'COMPROVANTE';
  }
  if (
    normFolder.includes('conta') ||
    normFolder.includes('fatura') ||
    normFolder.includes('boleto')
  ) {
    return 'FATURA';
  }

  const normFile = normalizePtBrText(params.fileName);
  if (normFile.includes('comprovante') || normFile.includes('recibo')) {
    return 'COMPROVANTE';
  }
  if (
    normFile.includes('fatura') ||
    normFile.includes('boleto') ||
    normFile.includes('conta')
  ) {
    return 'FATURA';
  }

  return 'UNKNOWN';
}

export class DriveWatcherService {
  private readonly driveService: GoogleDriveService;
  private readonly supabase: TypedSupabaseClient;
  private readonly geminiApiKey?: string;

  constructor(options: {
    driveService: GoogleDriveService;
    supabase: TypedSupabaseClient;
    geminiApiKey?: string;
  }) {
    this.driveService = options.driveService;
    this.supabase = options.supabase;
    this.geminiApiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY;
  }

  private async collectKnownDriveFileIds(): Promise<Set<string>> {
    const knownIds = new Set<string>();

    const { data: cycleRefs } = await this.supabase
      .from('bill_cycles')
      .select('invoice_drive_file_id, receipt_drive_file_id');

    for (const row of cycleRefs ?? []) {
      if (row.invoice_drive_file_id) knownIds.add(row.invoice_drive_file_id);
      if (row.receipt_drive_file_id) knownIds.add(row.receipt_drive_file_id);
    }

    const { data: logRows } = await this.supabase
      .from('execution_logs')
      .select('sanitized_message')
      .in('status', [...WATCHER_LOG_STATUSES]);

    for (const row of logRows ?? []) {
      const msg = row.sanitized_message ?? '';
      let match: RegExpExecArray | null;
      DRIVE_FILE_ID_MARKER_REGEX.lastIndex = 0;
      while ((match = DRIVE_FILE_ID_MARKER_REGEX.exec(msg)) !== null) {
        if (match[1]) {
          knownIds.add(match[1].trim());
        }
      }
    }

    return knownIds;
  }

  private async upsertCycleSafe(params: {
    existingCycle: BillCycleRow | null;
    providerId: string;
    referenceMonth: string;
    payload: Record<string, unknown>;
  }): Promise<BillCycleRow> {
    if (params.existingCycle) {
      let { data, error } = await this.supabase
        .from('bill_cycles')
        .update(params.payload as Partial<BillCycleRow>)
        .eq('id', params.existingCycle.id)
        .select('*')
        .single();

      if (error && isMissingColumnError(error)) {
        const stripped = stripOptionalBiCycleFields(params.payload);
        ({ data, error } = await this.supabase
          .from('bill_cycles')
          .update(stripped as Partial<BillCycleRow>)
          .eq('id', params.existingCycle.id)
          .select('*')
          .single());
      }

      if (error || !data) {
        throw new Error(
          `Falha ao atualizar bill_cycles (${params.existingCycle.id}): ${error?.message ?? 'resposta vazia'}`
        );
      }
      return data;
    }

    const insertPayload: Record<string, unknown> = {
      provider_id: params.providerId,
      reference_month: params.referenceMonth,
      attempt_count: 1,
      last_attempt_at: new Date().toISOString(),
      ...params.payload,
    };

    let { data, error } = await this.supabase
      .from('bill_cycles')
      .insert(insertPayload as never)
      .select('*')
      .single();

    if (error && isMissingColumnError(error)) {
      const stripped = stripOptionalBiCycleFields(insertPayload);
      ({ data, error } = await this.supabase
        .from('bill_cycles')
        .insert(stripped as never)
        .select('*')
        .single());
    }

    if (error || !data) {
      throw new Error(
        `Falha ao inserir bill_cycles (${params.providerId}/${params.referenceMonth}): ${error?.message ?? 'resposta vazia'}`
      );
    }

    return data;
  }

  private async logWatcherEvent(params: {
    status: (typeof WATCHER_LOG_STATUSES)[number];
    providerId: string;
    cycleId?: string | null;
    fileId: string;
    message: string;
  }): Promise<void> {
    const nowIso = new Date().toISOString();
    const sanitized = sanitizeLogText(
      `[drive_file_id:${params.fileId}] ${params.message}`
    ).slice(0, 1900);

    try {
      await this.supabase.from('execution_logs').insert({
        cycle_id: params.cycleId ?? null,
        provider_id: params.providerId,
        started_at: nowIso,
        finished_at: nowIso,
        status: params.status,
        step_reached: 'DRIVE_WATCHER',
        sanitized_message: sanitized,
        error_code: null,
      });
    } catch (err) {
      logger.warn(
        {
          fileId: params.fileId,
          err: sanitizeLogText(err instanceof Error ? err.message : String(err)),
        },
        'Falha não-fatal ao registrar log do DriveWatcherService.'
      );
    }
  }

  async scanForNewFiles(options?: {
    referenceMonths?: string[];
    maxFiles?: number;
    organizeLooseFiles?: boolean;
  }): Promise<DriveScanReport> {
    const ranAt = new Date().toISOString();
    const [currentMonth, previousMonth] = getCurrentAndPreviousReferenceMonths();
    const scannedMonths =
      options?.referenceMonths && options.referenceMonths.length > 0
        ? options.referenceMonths
        : [currentMonth, previousMonth];
    const maxFiles = Math.max(1, options?.maxFiles ?? 20);
    const organizeLooseFiles = options?.organizeLooseFiles ?? false;

    const report: DriveScanReport = {
      scannedMonths,
      newFilesCount: 0,
      ingestedItems: [],
      unclassifiedItems: [],
      errors: [],
      ranAt,
    };

    const { data: activeProviders, error: provErr } = await this.supabase
      .from('bill_providers')
      .select('id, name, category, due_day_default')
      .eq('is_active', true);

    if (provErr || !activeProviders) {
      report.errors.push(
        sanitizeLogText(
          `Erro ao carregar provedores ativos: ${provErr?.message ?? 'resposta vazia'}`
        )
      );
      return report;
    }

    const providerById = new Map(activeProviders.map((p) => [p.id, p]));
    const fallbackProviderId = activeProviders[0]?.id ?? null;

    const { data: allCycles } = await this.supabase
      .from('bill_cycles')
      .select('*')
      .order('reference_month', { ascending: false });

    const cyclesList = allCycles ?? [];
    const existingCyclesKeys = new Set<string>(
      cyclesList.map((c) => `${c.provider_id}:${c.reference_month}`)
    );
    const cycleByProviderMonth = new Map<string, BillCycleRow>(
      cyclesList.map((c) => [`${c.provider_id}:${c.reference_month}`, c])
    );

    const historicalAmountByProvider = new Map<string, number>();
    for (const c of cyclesList) {
      if (
        !historicalAmountByProvider.has(c.provider_id) &&
        c.amount_cents !== null &&
        c.amount_cents > 0
      ) {
        historicalAmountByProvider.set(c.provider_id, c.amount_cents);
      }
    }

    const openCycles: OpenCycleCandidate[] = [];
    for (const c of cyclesList) {
      if (!scannedMonths.includes(c.reference_month)) continue;
      if (c.status === 'PAID_RECONCILED') continue;
      const prov = providerById.get(c.provider_id);
      if (!prov) continue;
      openCycles.push({
        ...c,
        provider_name: prov.name,
        provider_category: prov.category,
      });
    }

    const knownFileIds = await this.collectKnownDriveFileIds();

    let rootFolders: Array<{ id: string; name: string }> = [];
    try {
      rootFolders = await this.driveService.listMonthFoldersInRoot();
    } catch (err) {
      report.errors.push(
        sanitizeLogText(
          `Erro ao listar pastas mensais no Google Drive: ${err instanceof Error ? err.message : String(err)}`
        )
      );
      return report;
    }

    const candidates: ScannedDriveCandidate[] = [];

    for (const refMonth of scannedMonths) {
      const matchedMonthFolders = rootFolders.filter((f) =>
        matchesMonthFolder(f.name, refMonth)
      );

      for (const monthFolder of matchedMonthFolders) {
        if (candidates.length >= maxFiles) break;

        let directItems;
        try {
          directItems = await this.driveService.listFilesInFolder(monthFolder.id);
        } catch (err) {
          report.errors.push(
            sanitizeLogText(
              `Erro ao listar arquivos da pasta '${monthFolder.name}': ${err instanceof Error ? err.message : String(err)}`
            )
          );
          continue;
        }

        const childFolders = directItems.filter(
          (item) => item.mimeType === 'application/vnd.google-apps.folder'
        );

        let contasFolderId: string | null = null;
        let comprovantesFolderId: string | null = null;
        const allowedSubfolders: Array<{
          id: string;
          name: string;
          role: 'FATURA' | 'COMPROVANTE';
        }> = [];

        for (const sf of childFolders) {
          const role = classifySubfolderRole(sf.name);
          if (role === 'SKIP') continue;
          if (role === 'FATURA' && !contasFolderId) contasFolderId = sf.id;
          if (role === 'COMPROVANTE' && !comprovantesFolderId) {
            comprovantesFolderId = sf.id;
          }
          allowedSubfolders.push({ id: sf.id, name: sf.name, role });
        }

        // Direct loose files inside month folder
        for (const item of directItems) {
          if (candidates.length >= maxFiles) break;
          if (item.mimeType === 'application/vnd.google-apps.folder') continue;
          if (knownFileIds.has(item.id)) continue;
          const mimeType = resolveSupportedMimeType(item);
          if (!mimeType) continue;

          candidates.push({
            id: item.id,
            name: item.name,
            mimeType,
            modifiedTime: item.modifiedTime,
            webViewLink:
              item.webViewLink ?? `https://drive.google.com/file/d/${item.id}/view`,
            folderId: monthFolder.id,
            folderName: monthFolder.name,
            monthFolderId: monthFolder.id,
            monthReference: refMonth,
            isLooseInMonthRoot: true,
            existingSubfolders: { contasFolderId, comprovantesFolderId },
          });
        }

        // Files inside allowed direct subfolders (Contas, Faturas, Comprovantes, etc.)
        for (const sf of allowedSubfolders) {
          if (candidates.length >= maxFiles) break;

          let subItems;
          try {
            subItems = await this.driveService.listFilesInFolder(sf.id);
          } catch (err) {
            report.errors.push(
              sanitizeLogText(
                `Erro ao listar subpasta '${monthFolder.name}/${sf.name}': ${err instanceof Error ? err.message : String(err)}`
              )
            );
            continue;
          }

          for (const item of subItems) {
            if (candidates.length >= maxFiles) break;
            if (item.mimeType === 'application/vnd.google-apps.folder') continue;
            if (knownFileIds.has(item.id)) continue;
            const mimeType = resolveSupportedMimeType(item);
            if (!mimeType) continue;

            candidates.push({
              id: item.id,
              name: item.name,
              mimeType,
              modifiedTime: item.modifiedTime,
              webViewLink:
                item.webViewLink ??
                `https://drive.google.com/file/d/${item.id}/view`,
              folderId: sf.id,
              folderName: sf.name,
              monthFolderId: monthFolder.id,
              monthReference: refMonth,
              isLooseInMonthRoot: false,
              existingSubfolders: { contasFolderId, comprovantesFolderId },
            });
          }
        }
      }
    }

    report.newFilesCount = candidates.length;

    for (const file of candidates) {
      try {
        const buffer = await this.driveService.downloadFileBuffer(file.id);
        const hintLabel = `${file.folderName} ${file.name}`;

        const extracted: ExtractedReceiptData =
          file.mimeType === 'application/pdf'
            ? await parsePdfReceipt(buffer, {
                geminiApiKey: this.geminiApiKey,
                hintLabel,
              })
            : await parseImageReceiptWithGemini(
                buffer,
                file.mimeType,
                this.geminiApiKey,
                hintLabel
              );

        const documentKind = inferDocumentKind({
          extractedKind: extracted.documentKind,
          folderName: file.folderName,
          fileName: file.name,
        });

        const initialCompetence = resolveCompetenceMonth({
          captionOrFilename: file.name,
          extractedReferenceMonth: extracted.referenceMonth,
          documentKind,
          paidDate: extracted.paidDate,
          dueDate: extracted.dueDate,
          category: null,
          fallbackMonth: file.monthReference,
        });

        const optionsList = buildAttachmentReconciliationOptions({
          openCycles,
          activeProviders,
          existingCyclesKeys,
          historicalAmountByProvider,
          extractedAmountCents: extracted.amountCents,
          extractedMonth: initialCompetence.referenceMonth,
          hasExplicitReferenceMonth: initialCompetence.isExplicit,
          extractedPaidDate: extracted.paidDate,
          fallbackMonth: file.monthReference,
          hintText: hintLabel,
        });

        const confidence = evaluateAttachmentConfidence({
          options: optionsList,
          extractedAmountCents: extracted.amountCents,
          extractedDueDate: extracted.dueDate,
          extractedPaidDate: extracted.paidDate,
          extractedBeneficiary: extracted.beneficiaryHint,
          extractedBeneficiaryDocument: extracted.beneficiaryDocument,
          extractedBarcodeHash: extracted.barcodeHash,
          extractedDocumentKind: documentKind,
          rawHintText: hintLabel,
        });

        const selectedOption = confidence.selectedOption;
        const isStrongFallbackMatch = Boolean(
          selectedOption &&
            documentKind !== 'UNKNOWN' &&
            !confidence.hasLargeValueDivergence &&
            confidence.confidenceScore >= 18 &&
            confidence.marginScore >= 10
        );
        const isConfident = Boolean(
          selectedOption &&
            documentKind !== 'UNKNOWN' &&
            !confidence.hasLargeValueDivergence &&
            (confidence.decision === 'AUTO_RECONCILE' || isStrongFallbackMatch)
        );

        if (!isConfident || !selectedOption || documentKind === 'UNKNOWN') {
          const reason =
            documentKind === 'UNKNOWN'
              ? 'Tipo de documento (FATURA/COMPROVANTE) não identificado.'
              : confidence.confirmationReason ??
                'Confiança insuficiente para conciliação automática.';

          report.unclassifiedItems.push({
            fileId: file.id,
            fileName: file.name,
            folderName: file.folderName,
            reason: sanitizeLogText(reason),
            webViewLink: file.webViewLink,
          });

          if (fallbackProviderId) {
            await this.logWatcherEvent({
              status: 'DRIVE_WATCHER_UNCLASSIFIED',
              providerId: selectedOption?.providerId ?? fallbackProviderId,
              fileId: file.id,
              message: `Arquivo '${file.name}' na pasta '${file.folderName}' não classificado automaticamente: ${reason}`,
            });
          }
          knownFileIds.add(file.id);
          continue;
        }

        const refinedCompetence = resolveCompetenceMonth({
          captionOrFilename: file.name,
          extractedReferenceMonth: extracted.referenceMonth,
          documentKind,
          paidDate: extracted.paidDate,
          dueDate: extracted.dueDate,
          category: selectedOption.providerCategory as BillCategory,
          fallbackMonth: selectedOption.referenceMonth || file.monthReference,
        });

        const targetReferenceMonth = refinedCompetence.referenceMonth;
        const existingCycle =
          cycleByProviderMonth.get(
            `${selectedOption.providerId}:${targetReferenceMonth}`
          ) ?? null;

        let finalWebViewLink = file.webViewLink;
        if (organizeLooseFiles && file.isLooseInMonthRoot) {
          try {
            const desiredSubName =
              documentKind === 'FATURA' ? 'Contas' : 'Comprovantes';
            const existingSubId =
              documentKind === 'FATURA'
                ? file.existingSubfolders.contasFolderId
                : file.existingSubfolders.comprovantesFolderId;
            const targetFolderId =
              existingSubId ??
              (await this.driveService.ensureFolder(
                desiredSubName,
                file.monthFolderId
              ));

            const moved = await this.driveService.moveAndRenameFile({
              fileId: file.id,
              targetFolderId,
              currentParentIds: [file.monthFolderId],
            });
            finalWebViewLink = moved.webViewLink;
          } catch (moveErr) {
            logger.warn(
              {
                fileId: file.id,
                err: sanitizeLogText(
                  moveErr instanceof Error ? moveErr.message : String(moveErr)
                ),
              },
              'Falha não-fatal ao organizar arquivo solto no Google Drive.'
            );
          }
        }

        // Strict separation: due_date only from extracted.dueDate; paid_at only from extracted.paidDate
        const cyclePayload: Record<string, unknown> =
          documentKind === 'FATURA'
            ? {
                status:
                  existingCycle?.status === 'PAID_RECONCILED'
                    ? 'PAID_RECONCILED'
                    : 'PDF_CAPTURED',
                invoice_drive_file_id: file.id,
                invoice_drive_url: finalWebViewLink,
                amount_cents:
                  extracted.amountCents ?? existingCycle?.amount_cents ?? null,
                due_date: extracted.dueDate ?? existingCycle?.due_date ?? null,
                barcode_hash:
                  extracted.barcodeHash ?? existingCycle?.barcode_hash ?? null,
              }
            : {
                status: 'PAID_RECONCILED',
                receipt_drive_file_id: file.id,
                receipt_drive_url: finalWebViewLink,
                amount_cents:
                  existingCycle?.amount_cents ?? extracted.amountCents ?? null,
                paid_at: extracted.paidDate
                  ? `${extracted.paidDate}T12:00:00.000Z`
                  : (existingCycle?.paid_at ?? null),
              };

        if (documentKind === 'FATURA') {
          if (extracted.consumptionValue !== undefined && extracted.consumptionValue !== null) {
            cyclePayload.consumption_value = extracted.consumptionValue;
          }
          if (extracted.consumptionUnit !== undefined && extracted.consumptionUnit !== null) {
            cyclePayload.consumption_unit = extracted.consumptionUnit;
          }
          if (extracted.unitTariffBrl !== undefined && extracted.unitTariffBrl !== null) {
            cyclePayload.unit_tariff_brl = extracted.unitTariffBrl;
          }
          if (extracted.taxAmountCents !== undefined && extracted.taxAmountCents !== null) {
            cyclePayload.tax_amount_cents = extracted.taxAmountCents;
          }
          if (extracted.tariffFlag !== undefined && extracted.tariffFlag !== null) {
            cyclePayload.tariff_flag = extracted.tariffFlag;
          }
          if (extracted.billingDays !== undefined && extracted.billingDays !== null) {
            cyclePayload.billing_days = extracted.billingDays;
          }
        }

        const savedCycle = await this.upsertCycleSafe({
          existingCycle,
          providerId: selectedOption.providerId,
          referenceMonth: targetReferenceMonth,
          payload: cyclePayload,
        });

        cycleByProviderMonth.set(
          `${selectedOption.providerId}:${targetReferenceMonth}`,
          savedCycle
        );
        existingCyclesKeys.add(
          `${selectedOption.providerId}:${targetReferenceMonth}`
        );
        knownFileIds.add(file.id);

        if (documentKind === 'FATURA' && savedCycle.status !== 'PAID_RECONCILED') {
          const existingOpenIdx = openCycles.findIndex(
            (oc) => oc.id === savedCycle.id
          );
          const updatedOpen: OpenCycleCandidate = {
            ...savedCycle,
            provider_name: selectedOption.providerName,
            provider_category: selectedOption.providerCategory,
          };
          if (existingOpenIdx >= 0) {
            openCycles[existingOpenIdx] = updatedOpen;
          } else {
            openCycles.push(updatedOpen);
          }
        } else if (documentKind === 'COMPROVANTE') {
          const existingOpenIdx = openCycles.findIndex(
            (oc) => oc.id === savedCycle.id
          );
          if (existingOpenIdx >= 0) {
            openCycles.splice(existingOpenIdx, 1);
          }
        }

        const ingested: DriveIngestedItem = {
          fileId: file.id,
          fileName: file.name,
          providerId: selectedOption.providerId,
          providerName: selectedOption.providerName,
          referenceMonth: targetReferenceMonth,
          documentKind,
          amountCents: savedCycle.amount_cents,
          dueDate: documentKind === 'FATURA' ? extracted.dueDate : savedCycle.due_date,
          paidDate: documentKind === 'COMPROVANTE' ? extracted.paidDate : null,
          webViewLink: finalWebViewLink,
        };
        report.ingestedItems.push(ingested);

        await this.logWatcherEvent({
          status: 'DRIVE_WATCHER_INGESTED',
          providerId: selectedOption.providerId,
          cycleId: savedCycle.id,
          fileId: file.id,
          message: `Ingestão automática (${documentKind}): '${file.name}' -> ${selectedOption.providerName} (${targetReferenceMonth}) [${refinedCompetence.reason}].`,
        });
      } catch (err) {
        const sanitizedErr = sanitizeLogText(
          err instanceof Error ? err.message : String(err)
        );
        report.errors.push(`Arquivo '${file.name}' (${file.id}): ${sanitizedErr}`);
        logger.warn(
          { fileId: file.id, err: sanitizedErr },
          'Erro ao processar arquivo no DriveWatcherService.'
        );
      }
    }

    return report;
  }
}
