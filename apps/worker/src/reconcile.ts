import { chromium, type Browser } from 'playwright';
import { Bot, InputFile } from 'grammy';
import {
  type BillCycleRow,
  type BillProviderRow,
  type TypedSupabaseClient,
  createSanitizedLogger,
  createServiceSupabaseClient,
  decryptSecretsMap,
  formatCentsToBrl,
  formatReferenceMonth,
  isMissingColumnError,
  predictDueDateFromHistory,
  sanitizeLogText,
  stripOptionalBiCycleFields,
} from '@secretaria/shared';
import {
  GoogleDriveService,
  getSendableTelegramChatIds,
  sendCapturedInvoiceNotification,
} from '@secretaria/backend';
import {
  CaptchaManualRequiredError,
  InvoiceNotFoundYetError,
  executeDeclarativeWorkflow,
} from './engine.js';
import { extractMetadataFromInvoicePdf } from './pdf-extractor.js';

const logger = createSanitizedLogger('worker-reconcile');

const MAX_LIVE_LOG_CHARS = 3800;
const QUEUED_LOG_REUSE_WINDOW_MS = 20 * 60 * 1000;

/**
 * Exponential backoff delays for transient network/timeout failures within an execution:
 * 3 retries: 15s, 45s, 120s
 */
export const INTRA_EXECUTION_BACKOFF_MS = [15_000, 45_000, 120_000] as const;

export function isTransientError(err: unknown): boolean {
  if (
    err instanceof CaptchaManualRequiredError ||
    err instanceof InvoiceNotFoundYetError
  ) {
    return false;
  }

  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  // Non-transient login or broken selector indicator
  if (
    msg.includes('credenciais inválidas') ||
    msg.includes('senha incorreta') ||
    msg.includes('secret')
  ) {
    return false;
  }

  return (
    msg.includes('timeout') ||
    msg.includes('net::') ||
    msg.includes('navigation') ||
    msg.includes('econnreset') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504')
  );
}

/**
 * Runs an async operation with up to 3 intra-execution retries (15s, 45s, 120s)
 * on transient network/timeout errors.
 */
export async function runWithExponentialBackoff<T>(
  fn: (attemptIndex: number) => Promise<T>,
  backoffDelaysMs: readonly number[] = INTRA_EXECUTION_BACKOFF_MS,
  sleepFn: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms))
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= backoffDelaysMs.length; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (!isTransientError(err) || attempt === backoffDelaysMs.length) {
        throw err;
      }

      const delayMs = backoffDelaysMs[attempt];
      logger.warn(
        {
          attempt: attempt + 1,
          nextRetryInSeconds: delayMs / 1000,
          error: err instanceof Error ? err.message : String(err),
        },
        'Falha transitória detectada; aguardando backoff exponencial antes de tentar novamente'
      );
      await sleepFn(delayMs);
    }
  }

  throw lastError;
}

/**
 * Updates a `bill_cycles` row safely, stripping optional BI columns (migration 0003)
 * and retrying once if the remote PostgREST schema cache lacks those columns.
 */
export async function updateCycleSafe(
  supabase: TypedSupabaseClient,
  cycleId: string,
  payload: Record<string, unknown>
): Promise<BillCycleRow> {
  let { data, error } = await supabase
    .from('bill_cycles')
    .update(payload as Partial<BillCycleRow>)
    .eq('id', cycleId)
    .select('*')
    .single();

  if (error && isMissingColumnError(error)) {
    const stripped = stripOptionalBiCycleFields(payload);
    logger.warn(
      { cycleId, err: sanitizeLogText(error.message) },
      'Coluna opcional ausente em bill_cycles; reexecutando update sem colunas BI.'
    );
    ({ data, error } = await supabase
      .from('bill_cycles')
      .update(stripped as Partial<BillCycleRow>)
      .eq('id', cycleId)
      .select('*')
      .single());
  }

  if (error || !data) {
    const msg = `Falha ao atualizar bill_cycles (${cycleId}): ${error?.message ?? 'resposta vazia'}`;
    logger.error({ cycleId, err: sanitizeLogText(msg) }, msg);
    throw new Error(msg);
  }

  return data;
}

/**
 * Resolves sendable Telegram chat IDs combining persisted `BOT_GROUP_CONFIG` from `execution_logs`,
 * `TELEGRAM_GROUP_CHAT_ID`, and `getSendableTelegramChatIds()`.
 * Prefers numeric chat IDs exclusively whenever at least one numeric ID exists to avoid spamming usernames.
 */
export async function resolveWorkerTelegramChatIds(
  supabase: TypedSupabaseClient
): Promise<string[]> {
  const candidates = new Set<string>();

  try {
    const { data: configRows } = await supabase
      .from('execution_logs')
      .select('sanitized_message')
      .eq('status', 'BOT_GROUP_CONFIG')
      .eq('step_reached', 'TELEGRAM_GROUP_CHAT_ID')
      .order('created_at', { ascending: false })
      .limit(5);

    for (const row of configRows ?? []) {
      const match = (row.sanitized_message ?? '').match(/-?\d{5,}/);
      if (match?.[0]) {
        candidates.add(match[0]);
      }
    }
  } catch (err) {
    logger.warn(
      { err: sanitizeLogText(err instanceof Error ? err.message : String(err)) },
      'Falha não-fatal ao consultar BOT_GROUP_CONFIG no Supabase.'
    );
  }

  const envGroupChatId = process.env.TELEGRAM_GROUP_CHAT_ID?.trim();
  if (envGroupChatId) {
    for (const part of envGroupChatId.split(',')) {
      const cleaned = part.trim();
      if (cleaned) candidates.add(cleaned);
    }
  }

  for (const chatId of getSendableTelegramChatIds()) {
    candidates.add(chatId);
  }

  const all = [...candidates];
  const numericOnly = all.filter((id) => /^-?\d+$/.test(id));
  return numericOnly.length > 0 ? numericOnly : all;
}

function formatLiveTimestamp(date: Date = new Date()): string {
  try {
    return date.toLocaleTimeString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return date.toISOString().slice(11, 19);
  }
}

function formatCappedLogMessage(
  lines: string[],
  maxChars: number = MAX_LIVE_LOG_CHARS
): string {
  const joined = lines.join('\n');
  if (joined.length <= maxChars) return joined;

  const kept: string[] = [];
  let currentLength = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const extra = kept.length === 0 ? line.length : line.length + 1;
    if (currentLength + extra > maxChars - 16) {
      break;
    }
    kept.unshift(line);
    currentLength += extra;
  }
  return `...\n${kept.join('\n')}`;
}

async function notifyTelegramChats(
  bot: Bot | null,
  supabase: TypedSupabaseClient,
  markdownText: string
): Promise<void> {
  if (!bot) return;
  const chats = await resolveWorkerTelegramChatIds(supabase);
  for (const chatId of chats) {
    try {
      await bot.api.sendMessage(chatId, markdownText, { parse_mode: 'Markdown' });
    } catch (err) {
      logger.warn(
        {
          chatId,
          err: sanitizeLogText(err instanceof Error ? err.message : String(err)),
        },
        'Falha não-fatal ao enviar mensagem no Telegram (configure o Chat ID numérico em TELEGRAM_ALLOWED_CHAT_IDS ou TELEGRAM_GROUP_CHAT_ID).'
      );
    }
  }
}

export interface ReconcileProviderOptions {
  supabase: TypedSupabaseClient;
  driveService: GoogleDriveService;
  bot: Bot | null;
  browser: Browser;
  provider: BillProviderRow;
  referenceMonth: string;
  backoffDelaysMs?: readonly number[];
}

/**
 * Reconciles a single bill provider for a given referenceMonth.
 */
export async function reconcileSingleProvider(
  opts: ReconcileProviderOptions
): Promise<void> {
  const { supabase, driveService, bot, browser, provider, referenceMonth } = opts;
  const startedAt = new Date().toISOString();

  // 1. Ensure or fetch bill_cycle record
  const { data: existingCycle } = await supabase
    .from('bill_cycles')
    .select('*')
    .eq('provider_id', provider.id)
    .eq('reference_month', referenceMonth)
    .maybeSingle();

  if (
    existingCycle &&
    (existingCycle.status === 'PDF_CAPTURED' ||
      existingCycle.status === 'PAID_RECONCILED')
  ) {
    logger.info(
      { provider: provider.name, referenceMonth, status: existingCycle.status },
      'Ciclo já capturado ou pago; pulando execução.'
    );
    return;
  }

  let cycle: BillCycleRow;
  if (!existingCycle) {
    const dueDayStr = String(provider.due_day_default).padStart(2, '0');
    const { data: inserted, error: insertErr } = await supabase
      .from('bill_cycles')
      .insert({
        provider_id: provider.id,
        reference_month: referenceMonth,
        status: 'RUNNING',
        due_date: `${referenceMonth}-${dueDayStr}`,
        attempt_count: 1,
        last_attempt_at: startedAt,
      })
      .select('*')
      .single();

    if (insertErr || !inserted) {
      throw new Error(`Falha ao criar ciclo para ${provider.name}`);
    }
    cycle = inserted;
  } else {
    cycle = await updateCycleSafe(supabase, existingCycle.id, {
      status: 'RUNNING',
      attempt_count: existingCycle.attempt_count + 1,
      last_attempt_at: startedAt,
    });
  }

  // 1.5 Fetch historical cycles of this provider for due date & amount prediction
  const { data: historicalCycles } = await supabase
    .from('bill_cycles')
    .select('reference_month, due_date, paid_at, amount_cents')
    .eq('provider_id', provider.id)
    .lt('reference_month', referenceMonth)
    .order('reference_month', { ascending: false })
    .limit(12);

  const duePrediction = predictDueDateFromHistory({
    targetReferenceMonth: referenceMonth,
    historicalCycles: historicalCycles ?? [],
    defaultDueDay: provider.due_day_default,
  });

  // 2. Handle MANUAL_REMINDER mode (Condomínio, Aluguel, IPTU)
  if (provider.mode === 'MANUAL_REMINDER') {
    await updateCycleSafe(supabase, cycle.id, {
      status: 'MANUAL_REQUIRED',
      due_date: duePrediction.predictedDueDate,
      predicted_due_date: duePrediction.predictedDueDate,
      amount_cents: cycle.amount_cents ?? duePrediction.predictedAmountCents,
    });

    const formattedPredictedDue = duePrediction.predictedDueDate
      .split('-')
      .reverse()
      .join('/');

    await notifyTelegramChats(
      bot,
      supabase,
      [
        `🔔 *Lembrete Mensal de Conta Manual*`,
        `• *Conta:* ${provider.name} (${referenceMonth})`,
        `• *🔮 Vencimento Previsto:* *${formattedPredictedDue}* _(${duePrediction.explanation})_`,
        duePrediction.predictedAmountCents
          ? `• *Valor Estimado (Histórico):* ${formatCentsToBrl(duePrediction.predictedAmountCents)}`
          : '',
        '',
        `Por favor, envie o PDF ou foto do boleto aqui no chat para arquivar na pasta \`Faturas\` e registrar o ciclo como \`PDF_CAPTURED\`.`,
      ]
        .filter(Boolean)
        .join('\n')
    );

    await supabase.from('execution_logs').insert({
      cycle_id: cycle.id,
      provider_id: provider.id,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      status: 'MANUAL_REMINDER_SENT',
      step_reached: 'MANUAL_REMINDER',
      sanitized_message: `Lembrete manual enviado com vencimento previsto para ${formattedPredictedDue} (${duePrediction.explanation}).`,
    });
    return;
  }

  // 3. Decrypt secrets in memory only
  const decryptedSecrets = decryptSecretsMap(provider.encrypted_secrets ?? {});
  const secretValues = Object.values(decryptedSecrets);

  // 4. Initialize or reuse recent QUEUED execution_logs row for live capture progress
  const liveLogLines: string[] = [
    `[${formatLiveTimestamp()}] Iniciando captura...`,
  ];
  let liveLogId: string | null = null;

  const pushLiveLogLine = (rawLine: string): string => {
    const clean = sanitizeLogText(rawLine, secretValues);
    liveLogLines.push(clean);
    return formatCappedLogMessage(liveLogLines);
  };

  try {
    const queuedCutoffIso = new Date(
      Date.now() - QUEUED_LOG_REUSE_WINDOW_MS
    ).toISOString();
    const { data: queuedRows } = await supabase
      .from('execution_logs')
      .select('id')
      .eq('provider_id', provider.id)
      .eq('status', 'QUEUED')
      .gte('created_at', queuedCutoffIso)
      .order('created_at', { ascending: false })
      .limit(1);

    const existingQueuedId = queuedRows?.[0]?.id ?? null;
    if (existingQueuedId) {
      const { error: reuseErr } = await supabase
        .from('execution_logs')
        .update({
          cycle_id: cycle.id,
          started_at: startedAt,
          finished_at: null,
          status: 'RUNNING',
          step_reached: 'STEP_0_INIT',
          sanitized_message: formatCappedLogMessage(liveLogLines),
          error_code: null,
        })
        .eq('id', existingQueuedId);

      if (!reuseErr) {
        liveLogId = existingQueuedId;
      }
    }

    if (!liveLogId) {
      const { data: createdLog } = await supabase
        .from('execution_logs')
        .insert({
          cycle_id: cycle.id,
          provider_id: provider.id,
          started_at: startedAt,
          finished_at: null,
          status: 'RUNNING',
          step_reached: 'STEP_0_INIT',
          sanitized_message: formatCappedLogMessage(liveLogLines),
          error_code: null,
        })
        .select('id')
        .single();

      liveLogId = createdLog?.id ?? null;
    }
  } catch (initLogErr) {
    logger.warn(
      {
        provider: provider.name,
        err: sanitizeLogText(
          initLogErr instanceof Error ? initLogErr.message : String(initLogErr),
          secretValues
        ),
      },
      'Falha não-fatal ao iniciar log ao vivo em execution_logs.'
    );
  }

  const updateLiveLogProgress = async (
    stepReached: string,
    message: string
  ): Promise<void> => {
    if (!liveLogId) return;
    try {
      await supabase
        .from('execution_logs')
        .update({
          step_reached: stepReached,
          sanitized_message: message,
        })
        .eq('id', liveLogId);
    } catch {
      // Never break workflow execution on progress log write errors
    }
  };

  const finalizeLiveLog = async (params: {
    status: string;
    stepReached: string;
    finishedAt: string;
    finalLine: string;
    errorCode?: string | null;
  }): Promise<void> => {
    const cappedMessage = pushLiveLogLine(
      `[${formatLiveTimestamp(new Date(params.finishedAt))}] ${params.finalLine}`
    );

    if (liveLogId) {
      const { error: updateLogErr } = await supabase
        .from('execution_logs')
        .update({
          finished_at: params.finishedAt,
          status: params.status,
          step_reached: params.stepReached,
          sanitized_message: cappedMessage,
          error_code: params.errorCode ?? null,
        })
        .eq('id', liveLogId);

      if (!updateLogErr) {
        return;
      }
    }

    await supabase.from('execution_logs').insert({
      cycle_id: cycle.id,
      provider_id: provider.id,
      started_at: startedAt,
      finished_at: params.finishedAt,
      status: params.status,
      step_reached: params.stepReached,
      sanitized_message: cappedMessage,
      error_code: params.errorCode ?? null,
    });
  };

  try {
    const result = await runWithExponentialBackoff(
      async (attemptIndex) => {
        if (attemptIndex > 0) {
          const retryMsg = pushLiveLogLine(
            `[${formatLiveTimestamp()}] Tentativa ${attemptIndex + 1} após falha transitória...`
          );
          await updateLiveLogProgress('RETRY_BACKOFF', retryMsg);
        }

        const context = await browser.newContext({ acceptDownloads: true });
        const page = await context.newPage();
        try {
          return await executeDeclarativeWorkflow(provider.workflow_steps, {
            page,
            cycleId: cycle.id,
            providerName: provider.name,
            portalUrl: provider.portal_url,
            decryptedSecrets,
            supabase,
            onStepProgress: async (evt) => {
              const ts = formatLiveTimestamp();
              let line: string;
              if (evt.status === 'started') {
                line = `[${ts}] [${evt.stepIndex}/${evt.totalSteps}] ${evt.description}`;
              } else if (evt.status === 'completed') {
                line = `[${ts}] [${evt.stepIndex}/${evt.totalSteps}] ${evt.description} ✓`;
              } else {
                const errSuffix = evt.error
                  ? ` — ${sanitizeLogText(evt.error, secretValues)}`
                  : '';
                line = `[${ts}] [${evt.stepIndex}/${evt.totalSteps}] ${evt.description} ✗${errSuffix}`;
              }
              const capped = pushLiveLogLine(line);
              await updateLiveLogProgress(evt.stepKey, capped);
            },
            onSendCaptchaImage: async ({ providerName, imageBuffer }) => {
              if (!bot) return;
              const chats = await resolveWorkerTelegramChatIds(supabase);
              for (const chatId of chats) {
                try {
                  await bot.api.sendPhoto(
                    chatId,
                    new InputFile(imageBuffer, 'captcha.png'),
                    {
                      caption: `🧩 *Desafio CAPTCHA — ${providerName}*\nResponda esta mensagem com o texto da imagem em até 5 minutos.`,
                      parse_mode: 'Markdown',
                    }
                  );
                } catch (err) {
                  logger.warn(
                    {
                      chatId,
                      err: sanitizeLogText(
                        err instanceof Error ? err.message : String(err),
                        secretValues
                      ),
                    },
                    'Falha não-fatal ao enviar foto de CAPTCHA no Telegram.'
                  );
                }
              }
            },
            onSendManualLinkRequired: async ({ providerName, portalUrl, reason }) => {
              await notifyTelegramChats(
                bot,
                supabase,
                [
                  `⚠️ *Ação Manual Necessária — ${providerName}*`,
                  `• *Motivo:* ${reason}`,
                  portalUrl ? `• *Link Direto do Portal:* [Acessar Portal](${portalUrl})` : '',
                  '',
                  `Baixe o PDF manualmente e encaminhe aqui no chat do bot.`,
                ]
                  .filter(Boolean)
                  .join('\n')
              );
            },
          });
        } finally {
          await context.close();
        }
      },
      opts.backoffDelaysMs ?? INTRA_EXECUTION_BACKOFF_MS
    );

    if (!result.pdfBuffer) {
      throw new InvoiceNotFoundYetError(
        'Workflow concluído sem buffer PDF capturado.',
        result.lastStepReached
      );
    }

    // Extract fallback metadata from downloaded PDF via pdf-parse
    const pdfMeta = await extractMetadataFromInvoicePdf(result.pdfBuffer);
    const finalAmountCents = result.extractedAmountCents ?? pdfMeta.amountCents;
    const finalDueDate = pdfMeta.dueDate ?? cycle.due_date;

    const uploaded = await driveService.uploadDocument({
      referenceMonth,
      category: provider.category,
      providerName: provider.name,
      kind: 'FATURA',
      extension: 'pdf',
      mimeType: 'application/pdf',
      buffer: result.pdfBuffer,
      cycleId: cycle.id,
      providerId: provider.id,
    });

    await updateCycleSafe(supabase, cycle.id, {
      status: 'PDF_CAPTURED',
      amount_cents: finalAmountCents,
      due_date: finalDueDate,
      barcode_hash: pdfMeta.barcodeHash,
      invoice_drive_file_id: uploaded.fileId,
      invoice_drive_url: uploaded.webViewLink,
    });

    const storageNote =
      uploaded.storageProvider === 'SUPABASE_STORAGE'
        ? `no Supabase Bucket (${uploaded.fileId}) com conciliação 6h agendada para o Google Drive`
        : `no Google Drive (${uploaded.fileName})`;

    await finalizeLiveLog({
      status: 'SUCCESS',
      stepReached: result.lastStepReached,
      finishedAt: new Date().toISOString(),
      finalLine: `Fatura capturada e salva ${storageNote}.`,
      errorCode: null,
    });

    if (bot) {
      await sendCapturedInvoiceNotification({
        bot,
        providerName: provider.name,
        referenceMonth,
        amountCents: finalAmountCents,
        dueDate: finalDueDate,
        driveUrl: uploaded.webViewLink,
        pdfBuffer: result.pdfBuffer,
        fileName: uploaded.fileName,
      });
    }
  } catch (err) {
    const finishedAt = new Date().toISOString();

    // Case 1: Invoice not emitted yet on the portal -> silent NOT_FOUND_YET
    if (err instanceof InvoiceNotFoundYetError) {
      logger.info(
        { provider: provider.name, referenceMonth, step: err.stepReached },
        'Fatura ainda não emitida no portal (NOT_FOUND_YET). Nova tentativa amanhã.'
      );

      await updateCycleSafe(supabase, cycle.id, { status: 'NOT_FOUND_YET' });

      await finalizeLiveLog({
        status: 'NOT_FOUND_YET',
        stepReached: err.stepReached,
        finishedAt,
        finalLine: sanitizeLogText(err.message, secretValues),
        errorCode: null,
      });
      return;
    }

    // Case 2: CAPTCHA HITL timed out or interactive challenge -> MANUAL_REQUIRED
    if (err instanceof CaptchaManualRequiredError) {
      await updateCycleSafe(supabase, cycle.id, { status: 'MANUAL_REQUIRED' });

      await finalizeLiveLog({
        status: 'MANUAL_REQUIRED',
        stepReached: err.stepReached,
        finishedAt,
        finalLine: sanitizeLogText(err.message, secretValues),
        errorCode: 'CAPTCHA_MANUAL_REQUIRED',
      });
      return;
    }

    // Case 3: Broken selector, login failure, or >= max_retry_days consecutive failures
    const rawMsg = err instanceof Error ? err.message : String(err);
    const sanitizedMsg = sanitizeLogText(rawMsg, secretValues);
    const stepReached =
      (err as { stepReached?: string }).stepReached ?? 'UNKNOWN_STEP';

    const shouldEscalate =
      cycle.attempt_count >= provider.max_retry_days || !isTransientError(err);

    const nextStatus = shouldEscalate ? 'MANUAL_REQUIRED' : 'PROVIDER_DOWN';

    await updateCycleSafe(supabase, cycle.id, { status: nextStatus });

    await finalizeLiveLog({
      status: 'FAILED',
      stepReached,
      finishedAt,
      finalLine: sanitizedMsg,
      errorCode: shouldEscalate ? 'ESCALATED_MANUAL_REQUIRED' : 'TRANSIENT_FAILURE',
    });

    if (shouldEscalate) {
      await notifyTelegramChats(
        bot,
        supabase,
        [
          `🚨 *Alerta de Falha na Captura Automática*`,
          `• *Conta:* ${provider.name} (${referenceMonth})`,
          `• *Tentativas Consecutivas:* ${cycle.attempt_count}/${provider.max_retry_days}`,
          `• *Passo Onde Falhou:* \`${stepReached}\``,
          `• *Diagnóstico Sanitizado:* \`${sanitizedMsg}\``,
          provider.portal_url
            ? `• *Link do Portal:* [Acessar Portal](${provider.portal_url})`
            : '',
          '',
          `💡 *Sugestão:* Acesse o link acima, baixe o PDF da fatura e envie diretamente aqui no chat do bot.`,
        ]
          .filter(Boolean)
          .join('\n')
      );
    }
  }
}

/**
 * Main entrypoint for GitHub Actions 6-hour cron & workflow_dispatch.
 * Always runs the 6-hour Supabase Storage Bucket -> Google Drive reconciliation first,
 * and then reconciles any active bill providers due for capture.
 */
export async function runDailyReconciliation(): Promise<void> {
  const supabase = createServiceSupabaseClient();
  const driveService = new GoogleDriveService({ supabaseClient: supabase });
  const bot = process.env.TELEGRAM_BOT_TOKEN
    ? new Bot(process.env.TELEGRAM_BOT_TOKEN)
    : null;

  // 1. Run 6-Hour Storage Reconciliation (Supabase Bucket -> Google Drive + Bucket Cleanup + Audit Log)
  logger.info(
    'Iniciando conciliação de storage (6 em 6 horas): verificando arquivos no Supabase Bucket pendentes de migração para o Google Drive...'
  );
  const storageSyncSummary = await driveService.reconcileBucketToGoogleDrive();
  logger.info(
    {
      checkedItems: storageSyncSummary.checkedItems,
      migratedCount: storageSyncSummary.migratedCount,
      removedFromBucketCount: storageSyncSummary.removedFromBucketCount,
      failedCount: storageSyncSummary.failedCount,
    },
    'Conciliação de storage (Supabase Bucket -> Google Drive) concluída.'
  );

  if (process.env.INPUT_ONLY_STORAGE_SYNC === 'true') {
    logger.info('Execução exclusiva de conciliação de storage concluída.');
    return;
  }

  const targetProviderId = process.env.INPUT_PROVIDER_ID?.trim();
  const targetProviderName = process.env.INPUT_PROVIDER_NAME?.trim();
  const referenceMonth =
    process.env.INPUT_REFERENCE_MONTH?.trim() || formatReferenceMonth();
  const forceRun = process.env.INPUT_FORCE_RUN === 'true';
  const currentDay = new Date().getUTCDate();

  let query = supabase
    .from('bill_providers')
    .select('*')
    .eq('is_active', true);

  if (targetProviderId) {
    query = query.eq('id', targetProviderId);
  } else if (targetProviderName) {
    query = query.ilike('name', `%${targetProviderName}%`);
  } else if (!forceRun) {
    query = query.lte('trigger_day', currentDay);
  }

  const { data: providers, error } = await query;
  if (error) {
    throw new Error(`Erro ao buscar provedores ativos no Supabase: ${error.message}`);
  }

  if (!providers || providers.length === 0) {
    logger.info('Nenhum provedor elegível para execução hoje.');
    return;
  }

  const browser = await chromium.launch({ headless: true });
  try {
    for (const provider of providers) {
      await reconcileSingleProvider({
        supabase,
        driveService,
        bot,
        browser,
        provider,
        referenceMonth,
      });
    }
  } finally {
    await browser.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runDailyReconciliation().catch((err) => {
    logger.fatal({ err }, 'Erro fatal no worker de reconciliação');
    process.exit(1);
  });
}
