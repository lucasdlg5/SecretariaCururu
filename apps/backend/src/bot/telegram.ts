import { Bot, type Context, InlineKeyboard, InputFile } from 'grammy';
import {
  type BillCategory,
  type TypedSupabaseClient,
  createSanitizedLogger,
  formatCentsToBrl,
  formatReferenceMonth,
  predictDueDateFromHistory,
} from '@secretaria/shared';
import type {
  GoogleDriveService,
  UploadedDriveFile,
} from '../services/drive.js';
import {
  type ExtractedReceiptData,
  parseImageReceiptWithGemini,
  parsePdfReceipt,
} from '../services/receipt-parser.js';
import {
  type AttachmentReconciliationOption,
  type OpenCycleCandidate,
  buildAttachmentReconciliationOptions,
  evaluateAttachmentConfidence,
  getCurrentAndPreviousReferenceMonths,
} from '../services/reconciliation.js';
import type { GitHubActionsTriggerService } from '../services/github-trigger.js';

const logger = createSanitizedLogger('telegram-bot');

export const DEFAULT_DASHBOARD_URL = 'https://secretaria-cururu-dashboard.onrender.com';
export const INACTIVITY_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour (3,600,000 ms)

let lastBotInteractionAt: number | null = null;
const PROCESSED_UPDATE_TTL_MS = 10 * 60 * 1000;
const processedUpdateIds = new Map<number, number>();

/**
 * Checks whether a Telegram `update_id` was already processed recently (to ignore webhook retries),
 * recording it if unseen.
 */
export function isDuplicateTelegramUpdate(
  updateId: number | undefined,
  nowMs: number = Date.now()
): boolean {
  if (updateId === undefined) return false;

  for (const [id, seenAt] of processedUpdateIds.entries()) {
    if (nowMs - seenAt > PROCESSED_UPDATE_TTL_MS) {
      processedUpdateIds.delete(id);
    }
  }

  if (processedUpdateIds.has(updateId)) {
    return true;
  }

  processedUpdateIds.set(updateId, nowMs);
  return false;
}

/**
 * Clears the deduplication cache (useful for testing).
 */
export function clearProcessedTelegramUpdates(): void {
  processedUpdateIds.clear();
}

/**
 * Checks whether the bot has been inactive (no user interaction) for >= 1 hour
 * (or since server cold start), and updates the last interaction timestamp.
 */
export function checkAndRecordBotInteraction(
  nowMs: number = Date.now(),
  thresholdMs: number = INACTIVITY_THRESHOLD_MS
): boolean {
  const shouldSendDashboardLink =
    lastBotInteractionAt === null || nowMs - lastBotInteractionAt >= thresholdMs;
  lastBotInteractionAt = nowMs;
  return shouldSendDashboardLink;
}

/**
 * Resets or sets the last interaction timestamp (useful for testing).
 */
export function setLastBotInteractionAt(timestampMs: number | null): void {
  lastBotInteractionAt = timestampMs;
}

interface PendingFileAttachment {
  buffer: Buffer;
  mimeType: string;
  extension: string;
  extractedAmountCents: number | null;
  extractedDate: string | null;
  dueDate: string | null;
  beneficiaryHint: string | null;
  barcodeHash: string | null;
  activeKind: 'FATURA' | 'COMPROVANTE';
  options: AttachmentReconciliationOption[];
  createdAt: number;
}

/**
 * Escapes special characters for Telegram legacy `Markdown` parse_mode (`_`, `*`, `` ` ``, `[`).
 */
export function escapeTelegramMarkdown(text: string): string {
  return text.replace(/([_*`\[])/g, '\\$1');
}

/**
 * Escapes special characters for Telegram `HTML` parse_mode without mangling underscores in filenames.
 */
export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function replySafeHtml(
  ctx: Context,
  html: string,
  extra?: Parameters<Context['reply']>[1]
): Promise<ReturnType<Context['reply']>> {
  try {
    return await ctx.reply(html, { ...extra, parse_mode: 'HTML' });
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Falha ao enviar mensagem em HTML no Telegram; reenviando em texto simples'
    );
    return await ctx.reply(html.replace(/<[^>]+>/g, ''), extra);
  }
}

async function editMessageSafeHtml(
  ctx: Context,
  html: string,
  extra?: Parameters<Context['editMessageText']>[1]
): Promise<ReturnType<Context['editMessageText']>> {
  try {
    return await ctx.editMessageText(html, { ...extra, parse_mode: 'HTML' });
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Falha ao editar mensagem em HTML no Telegram; reenviando em texto simples'
    );
    return await ctx.editMessageText(html.replace(/<[^>]+>/g, ''), extra);
  }
}

function formatStorageSummaryLineHtml(uploaded: UploadedDriveFile): string {
  const safeFile = escapeTelegramHtml(uploaded.fileName);
  const safeUrl = escapeTelegramHtml(uploaded.webViewLink);
  if (uploaded.storageProvider === 'GOOGLE_DRIVE') {
    const folderLabel = escapeTelegramHtml(uploaded.folderPath.join('/'));
    return `• <b>Google Drive (${folderLabel}):</b> <a href="${safeUrl}">${safeFile}</a>`;
  }

  const lines = [
    `• <b>Storage Temporário (Supabase Bucket — sync 6h → Drive):</b> <a href="${safeUrl}">${safeFile}</a>`,
  ];
  if (uploaded.fallbackReason) {
    lines.push(
      `• ⚠️ <b>Motivo do fallback do Google Drive:</b> ${escapeTelegramHtml(uploaded.fallbackReason)}`
    );
  }
  return lines.join('\n');
}

/**
 * Builds an InlineKeyboard for attachment reconciliation where every `callback_data`
 * is strictly <= 64 bytes (`rc:<cacheId>:<idx|t|x>`), avoiding Telegram's `BUTTON_DATA_INVALID`.
 */
export function buildReconciliationKeyboard(
  cacheId: string,
  options: AttachmentReconciliationOption[],
  activeKind: 'FATURA' | 'COMPROVANTE'
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const actionLabel =
    activeKind === 'FATURA' ? '📄 Salvar Fatura' : '🧾 Conciliar Pago';

  options.forEach((opt, idx) => {
    const amountSuffix =
      opt.amountCents !== null ? ` - ${formatCentsToBrl(opt.amountCents)}` : '';
    keyboard
      .text(
        `${actionLabel}: ${opt.providerName} (${opt.referenceMonth}${amountSuffix})`,
        `rc:${cacheId}:${idx}`
      )
      .row();
  });

  const toggleTargetLabel =
    activeKind === 'FATURA' ? '🧾 Conciliar Pago' : '📄 Salvar Fatura';
  keyboard
    .text(`🔄 Trocar para: ${toggleTargetLabel}`, `rc:${cacheId}:t`)
    .row();
  keyboard.text('❌ Cancelar', `rc:${cacheId}:x`);

  return keyboard;
}

/**
 * In-memory short-lived cache for pending ambiguous receipts / manual invoices
 * awaiting a 1-click InlineKeyboard confirmation from the user.
 */
const pendingAttachmentsCache = new Map<string, PendingFileAttachment>();

function cleanupExpiredAttachments(): void {
  const now = Date.now();
  for (const [key, item] of pendingAttachmentsCache.entries()) {
    if (now - item.createdAt > 15 * 60 * 1000) {
      pendingAttachmentsCache.delete(key);
    }
  }
}

/**
 * Parses `TELEGRAM_ALLOWED_CHAT_IDS` comma-separated string into a Set of normalized string IDs or @usernames (lowercase, without leading @).
 */
export function parseAllowedChatIds(raw?: string): Set<string> {
  const source = raw ?? process.env.TELEGRAM_ALLOWED_CHAT_IDS ?? '';
  const ids = source
    .split(',')
    .map((s) => s.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean);
  return new Set(ids);
}

/**
 * Returns only valid Telegram Bot API target chat identifiers:
 * - Numeric chat IDs (positive user IDs or negative group/channel IDs, e.g., `123456789` or `-100123456`)
 * - Or `@username` formatted with the required leading `@` if no numeric IDs exist,
 *   while prioritizing numeric IDs and catching per-chat errors so a non-resolvable username never crashes the Worker.
 */
export function getSendableTelegramChatIds(raw?: string): string[] {
  const source = raw ?? process.env.TELEGRAM_ALLOWED_CHAT_IDS ?? '';
  const entries = source
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const numericIds: string[] = [];
  const usernameTargets: string[] = [];

  for (const entry of entries) {
    const cleaned = entry.replace(/^@/, '');
    if (/^-?\d+$/.test(cleaned)) {
      numericIds.push(cleaned);
    } else if (/^[a-zA-Z0-9_]{4,}$/.test(cleaned)) {
      usernameTargets.push(`@${cleaned}`);
    }
  }

  return numericIds.length > 0 ? numericIds : usernameTargets;
}

/**
 * Checks if a chat ID or username matches the configured `TELEGRAM_ALLOWED_CHAT_IDS` whitelist.
 */
export function isTelegramUserAllowed(
  chatId?: string | number | null,
  username?: string | null,
  rawAllowed?: string
): boolean {
  const allowed = parseAllowedChatIds(rawAllowed);
  if (allowed.size === 0) return false;
  if (chatId !== undefined && chatId !== null && allowed.has(String(chatId).toLowerCase())) {
    return true;
  }
  if (username && allowed.has(username.replace(/^@/, '').toLowerCase())) {
    return true;
  }
  return false;
}

export interface UnpaidAnalyzedCycleItem {
  providerName: string;
  referenceMonth: string;
  status: string;
  amountCents: number | null;
  dueDate: string | null;
  isPredictedFromHistory?: boolean;
  predictionExplanation?: string | null;
  invoiceDriveUrl?: string | null;
}

/**
 * Message 1 sent when resuming chat after >= 1 hour of inactivity:
 * Explains everything the bot can do + link to the online Dashboard.
 */
export function buildBotCapabilitiesWelcomeMessage(
  dashboardUrl: string = process.env.DASHBOARD_URL ?? DEFAULT_DASHBOARD_URL
): string {
  return [
    `🤖 *Olá! Estou de volta — SecretariaCururu Online*`,
    '',
    `Aqui está o que eu posso fazer por você:`,
    `• 🧾 *Conciliar Comprovantes:* Envie uma *foto ou PDF* de qualquer comprovante (PIX/boleto) que eu extraio o valor via OCR e concilio automaticamente.`,
    `• 📄 *Arquivar Faturas Manuais:* Envie boletos de Condomínio, Aluguel ou contas pendentes para salvar no Google Drive.`,
    `• 🔮 *Previsão Inteligente (Manual Required):* Para contas que exigem envio manual, eu prevejo a data de vencimento e o valor esperado com base no histórico real dos meses anteriores.`,
    `• 📊 \`/status\` — Ver o resumo de todas as contas do mês atual.`,
    `• ⏳ \`/pendentes\` — Listar contas abertas e previsões de vencimento.`,
    `• 🚀 \`/rodar <conta>\` — Disparar a captura automática no portal agora mesmo (ex: \`/rodar EDP\`).`,
    `• 🧩 *Resolver CAPTCHA:* Se algum portal pedir confirmação visual, basta responder o código aqui no chat.`,
    '',
    `🌐 *Painel Web & BI:* ${dashboardUrl}`,
  ].join('\n');
}

/**
 * Message 2 sent when resuming chat after >= 1 hour of inactivity:
 * Lists the due dates (datas de vencimento, incluindo previsões baseadas no histórico para MANUAL_REQUIRED)
 * and amounts of already analyzed and unpaid bills.
 */
export function buildUnpaidAnalyzedBillsMessage(
  items: UnpaidAnalyzedCycleItem[]
): string {
  if (items.length === 0) {
    return [
      `📅 *Vencimentos de Contas Analisadas e Não Pagas:*`,
      '',
      `🎉 Nenhuma conta analisada pendente de pagamento no momento!`,
    ].join('\n');
  }

  const sorted = [...items].sort((a, b) => {
    const dateA = a.dueDate ?? '9999-12-31';
    const dateB = b.dueDate ?? '9999-12-31';
    return dateA.localeCompare(dateB);
  });

  const lines: string[] = [
    `📅 *Datas de Vencimento — Contas Analisadas e Não Pagas:*`,
    '',
  ];

  for (const item of sorted) {
    const formattedDue = item.dueDate
      ? item.dueDate.split('-').reverse().join('/')
      : 'Data a definir';
    const formattedAmount = formatCentsToBrl(item.amountCents);
    const driveLink = item.invoiceDriveUrl
      ? ` • [Ver Fatura](${item.invoiceDriveUrl})`
      : '';
    const predictedBadge =
      item.status === 'MANUAL_REQUIRED' || item.isPredictedFromHistory
        ? ` _(🔮 Previsto pelo histórico${item.predictionExplanation ? `: ${item.predictionExplanation}` : ''})_`
        : '';

    lines.push(
      `• *${item.providerName}* (${item.referenceMonth}) — Vencimento: *${formattedDue}*${predictedBadge} — Valor: *${formattedAmount}*${driveLink}`
    );
  }

  lines.push(
    '',
    `_Envie o comprovante ou boleto (foto ou PDF) aqui no chat assim que realizar o pagamento._`
  );

  return lines.join('\n');
}

export interface TelegramBotDependencies {
  botToken?: string;
  supabase: TypedSupabaseClient;
  driveService: GoogleDriveService;
  githubTrigger: GitHubActionsTriggerService;
}

export function createTelegramBot(deps: TelegramBotDependencies): Bot {
  const token = deps.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '';
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN não configurado.');
  }

  const bot = new Bot(token);

  // --------------------------------------------------------------------------
  // 1. Whitelist & 1-Hour Inactivity Welcome + Unpaid Due Dates Middleware
  // --------------------------------------------------------------------------
  bot.use(async (ctx, next) => {
    if (isDuplicateTelegramUpdate(ctx.update?.update_id)) {
      logger.info(
        { updateId: ctx.update.update_id },
        'Update duplicado do Telegram ignorado (retry de webhook)'
      );
      return;
    }

    const chatId = ctx.chat?.id ? String(ctx.chat.id) : null;
    const username =
      ctx.from?.username ??
      (ctx.chat as { username?: string } | undefined)?.username ??
      null;

    if (!isTelegramUserAllowed(chatId, username)) {
      logger.warn(
        { chatId, username },
        'Acesso bloqueado: Chat ID / Username fora da whitelist do Telegram'
      );
      return;
    }

    const shouldSendInactivityGreeting = checkAndRecordBotInteraction();
    if (shouldSendInactivityGreeting && ctx.chat?.id) {
      const dashboardUrl = process.env.DASHBOARD_URL ?? DEFAULT_DASHBOARD_URL;

      // 1st Message: What the bot can do + Dashboard link
      await ctx
        .reply(buildBotCapabilitiesWelcomeMessage(dashboardUrl), {
          parse_mode: 'Markdown',
        })
        .catch((err) => {
          logger.warn({ err }, 'Falha ao enviar mensagem de boas-vindas e capacidades');
        });

      // 2nd Message: Due dates of already analyzed and unpaid bills (with historical prediction for MANUAL_REQUIRED)
      try {
        const [currentMonth, prevMonth] = getCurrentAndPreviousReferenceMonths();
        const [unpaidRes, historyRes] = await Promise.all([
          deps.supabase
            .from('bill_cycles')
            .select('*, bill_providers(name, due_day_default)')
            .in('reference_month', [currentMonth, prevMonth])
            .in('status', ['PDF_CAPTURED', 'MANUAL_REQUIRED', 'WAITING_CAPTCHA'])
            .order('due_date', { ascending: true }),
          deps.supabase
            .from('bill_cycles')
            .select('provider_id, reference_month, due_date, paid_at, amount_cents')
            .order('reference_month', { ascending: false })
            .limit(100),
        ]);

        const historyByProvider = new Map<
          string,
          Array<{
            reference_month: string;
            due_date: string | null;
            paid_at: string | null;
            amount_cents: number | null;
          }>
        >();
        for (const h of historyRes.data ?? []) {
          const list = historyByProvider.get(h.provider_id) ?? [];
          list.push(h);
          historyByProvider.set(h.provider_id, list);
        }

        const unpaidItems: UnpaidAnalyzedCycleItem[] = (unpaidRes.data ?? []).map(
          (c) => {
            const prov = (
              c as unknown as {
                bill_providers?: { name: string; due_day_default?: number };
              }
            ).bill_providers;

            const isManualRequired = c.status === 'MANUAL_REQUIRED';
            const providerHistory = historyByProvider.get(c.provider_id) ?? [];
            const prediction = predictDueDateFromHistory({
              targetReferenceMonth: c.reference_month,
              historicalCycles: providerHistory,
              defaultDueDay: prov?.due_day_default ?? 10,
            });

            const resolvedDueDate = isManualRequired
              ? prediction.predictedDueDate
              : (c.due_date ?? prediction.predictedDueDate);

            const resolvedAmount =
              c.amount_cents ?? prediction.predictedAmountCents;

            return {
              providerName: prov?.name ?? 'Conta',
              referenceMonth: c.reference_month,
              status: c.status,
              amountCents: resolvedAmount,
              dueDate: resolvedDueDate,
              isPredictedFromHistory:
                isManualRequired || (!c.due_date && prediction.sampleSize > 0),
              predictionExplanation:
                isManualRequired && prediction.sampleSize > 0
                  ? `${prediction.sampleSize} meses anteriores`
                  : null,
              invoiceDriveUrl: c.invoice_drive_url,
            };
          }
        );

        await ctx.reply(buildUnpaidAnalyzedBillsMessage(unpaidItems), {
          parse_mode: 'Markdown',
        });
      } catch (err) {
        logger.warn(
          { err },
          'Falha ao consultar ou enviar resumo de vencimentos de contas não pagas'
        );
      }
    }

    await next();
  });

  // --------------------------------------------------------------------------
  // 2. Commands: /status, /pendentes, /rodar <conta>
  // --------------------------------------------------------------------------
  bot.command('status', async (ctx) => {
    const refMonth = formatReferenceMonth();
    const { data: providers } = await deps.supabase
      .from('bill_providers')
      .select('id, name, category, is_active')
      .eq('is_active', true)
      .order('name');

    const { data: cycles } = await deps.supabase
      .from('bill_cycles')
      .select('*')
      .eq('reference_month', refMonth);

    const cycleByProvider = new Map(cycles?.map((c) => [c.provider_id, c]) ?? []);

    const lines: string[] = [`📊 *Status de Contas — ${refMonth}*`, ''];
    for (const p of providers ?? []) {
      const cycle = cycleByProvider.get(p.id);
      const status = cycle?.status ?? 'PENDING';
      const val = formatCentsToBrl(cycle?.amount_cents);
      const emoji =
        status === 'PAID_RECONCILED'
          ? '✅'
          : status === 'PDF_CAPTURED'
            ? '📄'
            : status === 'MANUAL_REQUIRED' || status === 'PROVIDER_DOWN'
              ? '⚠️'
              : '⏳';
      lines.push(`${emoji} *${p.name}* (${p.category}): \`${status}\` — ${val}`);
    }

    await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
  });

  bot.command('pendentes', async (ctx) => {
    const [currentMonth, prevMonth] = getCurrentAndPreviousReferenceMonths();
    const [cyclesRes, historyRes] = await Promise.all([
      deps.supabase
        .from('bill_cycles')
        .select('*, bill_providers(name, category, due_day_default)')
        .in('reference_month', [currentMonth, prevMonth])
        .neq('status', 'PAID_RECONCILED')
        .order('reference_month', { ascending: false }),
      deps.supabase
        .from('bill_cycles')
        .select('provider_id, reference_month, due_date, paid_at, amount_cents')
        .order('reference_month', { ascending: false })
        .limit(100),
    ]);

    const cycles = cyclesRes.data;
    if (!cycles || cycles.length === 0) {
      await ctx.reply('🎉 Nenhuma conta pendente nos ciclos atuais!');
      return;
    }

    const historyByProvider = new Map<
      string,
      Array<{
        reference_month: string;
        due_date: string | null;
        paid_at: string | null;
        amount_cents: number | null;
      }>
    >();
    for (const h of historyRes.data ?? []) {
      const list = historyByProvider.get(h.provider_id) ?? [];
      list.push(h);
      historyByProvider.set(h.provider_id, list);
    }

    const lines: string[] = ['⏳ *Contas Pendentes de Pagamento ou Captura:*', ''];
    for (const c of cycles) {
      const prov = (
        c as unknown as {
          bill_providers?: { name: string; due_day_default?: number };
        }
      ).bill_providers;
      const name = prov?.name ?? c.provider_id;

      const prediction = predictDueDateFromHistory({
        targetReferenceMonth: c.reference_month,
        historicalCycles: historyByProvider.get(c.provider_id) ?? [],
        defaultDueDay: prov?.due_day_default ?? 10,
      });

      const isManual = c.status === 'MANUAL_REQUIRED';
      const effectiveDue = isManual
        ? prediction.predictedDueDate
        : (c.due_date ?? prediction.predictedDueDate);
      const formattedDue = effectiveDue
        ? effectiveDue.split('-').reverse().join('/')
        : '';
      const dueLabel = formattedDue
        ? isManual
          ? ` — 🔮 Venc. Previsto: *${formattedDue}*`
          : ` (Venc: ${formattedDue})`
        : '';
      const amount = formatCentsToBrl(
        c.amount_cents ?? prediction.predictedAmountCents
      );

      lines.push(
        `• *${name}* [${c.reference_month}]: \`${c.status}\` — ${amount}${dueLabel}`
      );
    }

    await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
  });

  bot.command('rodar', async (ctx) => {
    const query = (ctx.match ?? '').trim();
    const refMonth = formatReferenceMonth();

    let providerId: string | undefined;
    let providerName: string | undefined;

    if (query) {
      const { data: matched } = await deps.supabase
        .from('bill_providers')
        .select('id, name')
        .ilike('name', `%${query}%`)
        .limit(1)
        .maybeSingle();

      if (!matched) {
        await ctx.reply(`❌ Nenhum provedor encontrado para: "${query}".`);
        return;
      }
      providerId = matched.id;
      providerName = matched.name;
    }

    try {
      await deps.githubTrigger.dispatchReconcileWorkflow({
        providerId,
        providerName,
        referenceMonth: refMonth,
        forceRun: true,
      });

      const targetLabel = providerName ? `*${providerName}*` : '*Todas as contas ativas*';
      await ctx.reply(
        `🚀 Execução disparada no GitHub Actions para ${targetLabel} (${refMonth}). Você será notificado aqui assim que finalizar!`,
        { parse_mode: 'Markdown' }
      );
    } catch (err) {
      logger.error({ err }, 'Falha ao disparar workflow no GitHub Actions via /rodar');
      await ctx.reply('⚠️ Falha ao acionar o GitHub Actions. Verifique o GITHUB_PAT.');
    }
  });

  bot.command('sincronizar', async (ctx) => {
    await replySafeHtml(
      ctx,
      '🔄 <b>Iniciando conciliação de Storage (Supabase Bucket → Google Drive)...</b>'
    );
    try {
      const diag = deps.driveService.getDiagnostics();
      const summary = await deps.driveService.reconcileBucketToGoogleDrive();
      const firstError = summary.results.find((r) => r.errorMessage)?.errorMessage;
      const lines = [
        `☁️ <b>Conciliação Supabase Bucket → Google Drive Concluída</b>`,
        `• <b>Autenticação Google Drive:</b> <code>${escapeTelegramHtml(diag.authMode)}</code> (Pasta: <code>${escapeTelegramHtml(diag.rootFolderId)}</code>)`,
        ...(diag.initError
          ? [`• ⚠️ <b>Diagnóstico Drive:</b> ${escapeTelegramHtml(diag.initError)}`]
          : []),
        `• <b>Arquivos no Bucket Verificados:</b> ${summary.checkedItems}`,
        `• <b>Migrados para o Google Drive:</b> ${summary.migratedCount}`,
        `• <b>Removidos do Bucket (Espaço Liberado):</b> ${summary.removedFromBucketCount}`,
        `• <b>Mantidos no Bucket para Próxima Tentativa (6h):</b> ${summary.failedCount}`,
        ...(firstError
          ? [`• ❌ <b>Motivo da falha:</b> ${escapeTelegramHtml(firstError)}`]
          : []),
      ];
      await replySafeHtml(ctx, lines.join('\n'));
    } catch (err) {
      logger.error({ err }, 'Falha ao executar /sincronizar no Telegram');
      await ctx.reply('⚠️ Falha ao executar a conciliação de storage.');
    }
  });

  // --------------------------------------------------------------------------
  // 3. Text Messages -> HITL CAPTCHA Challenge Response
  // --------------------------------------------------------------------------
  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return;

    const nowIso = new Date().toISOString();
    const { data: challenge } = await deps.supabase
      .from('captcha_challenges')
      .select('*')
      .eq('status', 'PENDING')
      .gt('expires_at', nowIso)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!challenge) {
      await ctx.reply(
        '🤖 Envie uma *foto ou PDF de comprovante* para conciliar automaticamente, ou use `/status`, `/pendentes`, `/rodar <conta>` e `/sincronizar`.',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    await deps.supabase
      .from('captcha_challenges')
      .update({
        status: 'SOLVED',
        solution_text: text,
      })
      .eq('id', challenge.id);

    await ctx.reply(
      `✅ Código CAPTCHA \`${text}\` recebido e enviado para o Worker prosseguir!`,
      { parse_mode: 'Markdown' }
    );
  });

  const persistAttachmentToCycle = async (params: {
    option: AttachmentReconciliationOption;
    docKind: 'FATURA' | 'COMPROVANTE';
    buffer: Buffer;
    mimeType: string;
    extension: string;
    extractedAmountCents: number | null;
    extractedPaidDate: string | null;
    extractedDueDate: string | null;
    barcodeHash: string | null;
  }): Promise<{
    cycleRow: {
      id: string;
      provider_id: string;
      reference_month: string;
      status: string;
      amount_cents: number | null;
      due_date: string | null;
      barcode_hash: string | null;
    };
    uploaded: UploadedDriveFile;
  }> => {
    const {
      option,
      docKind,
      buffer,
      mimeType,
      extension,
      extractedAmountCents,
      extractedPaidDate,
      extractedDueDate,
      barcodeHash,
    } = params;

    let cycleRow: {
      id: string;
      provider_id: string;
      reference_month: string;
      status: string;
      amount_cents: number | null;
      due_date: string | null;
      barcode_hash: string | null;
    } | null = null;

    if (option.cycleId) {
      const { data: found } = await deps.supabase
        .from('bill_cycles')
        .select('id, provider_id, reference_month, status, amount_cents, due_date, barcode_hash')
        .eq('id', option.cycleId)
        .maybeSingle();
      cycleRow = found;
    } else {
      const { data: existing } = await deps.supabase
        .from('bill_cycles')
        .select('id, provider_id, reference_month, status, amount_cents, due_date, barcode_hash')
        .eq('provider_id', option.providerId)
        .eq('reference_month', option.referenceMonth)
        .maybeSingle();

      if (existing) {
        cycleRow = existing;
      } else {
        const { data: created, error: upsertError } = await deps.supabase
          .from('bill_cycles')
          .upsert(
            {
              provider_id: option.providerId,
              reference_month: option.referenceMonth,
              status: 'PENDING',
              amount_cents: extractedAmountCents,
              due_date: extractedDueDate ?? (docKind === 'FATURA' ? extractedPaidDate : null),
              barcode_hash: barcodeHash,
            },
            { onConflict: 'provider_id,reference_month' }
          )
          .select('id, provider_id, reference_month, status, amount_cents, due_date, barcode_hash')
          .single();

        if (upsertError) {
          throw new Error(`Falha ao criar ciclo da conta: ${upsertError.message}`);
        }
        cycleRow = created;
      }
    }

    if (!cycleRow) {
      throw new Error('Ciclo de fatura não encontrado.');
    }

    const uploaded = await deps.driveService.uploadDocument({
      referenceMonth: cycleRow.reference_month,
      category: option.providerCategory,
      providerName: option.providerName,
      kind: docKind,
      extension,
      mimeType,
      buffer,
      cycleId: cycleRow.id,
      providerId: cycleRow.provider_id,
    });

    if (docKind === 'FATURA') {
      await deps.supabase
        .from('bill_cycles')
        .update({
          status: cycleRow.status === 'PAID_RECONCILED' ? 'PAID_RECONCILED' : 'PDF_CAPTURED',
          amount_cents: extractedAmountCents ?? cycleRow.amount_cents,
          due_date: cycleRow.due_date ?? extractedDueDate ?? extractedPaidDate,
          barcode_hash: cycleRow.barcode_hash ?? barcodeHash,
          invoice_drive_file_id: uploaded.fileId,
          invoice_drive_url: uploaded.webViewLink,
        })
        .eq('id', cycleRow.id);
    } else {
      const paidAtIso =
        extractedPaidDate && /^\d{4}-\d{2}-\d{2}$/.test(extractedPaidDate)
          ? `${extractedPaidDate}T12:00:00.000Z`
          : new Date().toISOString();

      await deps.supabase
        .from('bill_cycles')
        .update({
          status: 'PAID_RECONCILED',
          amount_cents: extractedAmountCents ?? cycleRow.amount_cents,
          due_date: cycleRow.due_date ?? extractedDueDate,
          barcode_hash: cycleRow.barcode_hash ?? barcodeHash,
          receipt_drive_file_id: uploaded.fileId,
          receipt_drive_url: uploaded.webViewLink,
          paid_at: paidAtIso,
        })
        .eq('id', cycleRow.id);
    }

    return { cycleRow, uploaded };
  };

  // --------------------------------------------------------------------------
  // 4. Photo & Document Handler (Receipts & Manual Invoice Upload)
  // --------------------------------------------------------------------------
  bot.on(['message:photo', 'message:document'], async (ctx) => {
    cleanupExpiredAttachments();

    try {
      let fileId: string;
      let mimeType = 'image/jpeg';
      let extension = 'jpg';
      let docFileName = '';

      if (ctx.message.photo && ctx.message.photo.length > 0) {
        const largestPhoto = ctx.message.photo[ctx.message.photo.length - 1];
        fileId = largestPhoto.file_id;
      } else if (ctx.message.document) {
        fileId = ctx.message.document.file_id;
        docFileName = ctx.message.document.file_name ?? '';
        mimeType = ctx.message.document.mime_type ?? 'application/pdf';
      } else {
        return;
      }

      const fileInfo = await ctx.api.getFile(fileId);
      if (!fileInfo.file_path) {
        await ctx.reply('❌ Não foi possível obter o arquivo enviado pelo Telegram.');
        return;
      }

      const downloadUrl = `https://api.telegram.org/file/bot${token}/${fileInfo.file_path}`;
      const response = await fetch(downloadUrl);
      if (!response.ok) {
        throw new Error(`Erro HTTP ${response.status} ao baixar arquivo do Telegram`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());

      const isPdf =
        mimeType.toLowerCase().includes('pdf') ||
        docFileName.toLowerCase().endsWith('.pdf') ||
        buffer.subarray(0, 5).toString('ascii') === '%PDF-';

      if (isPdf) {
        mimeType = 'application/pdf';
        extension = 'pdf';
      } else if (
        mimeType.toLowerCase().includes('png') ||
        docFileName.toLowerCase().endsWith('.png')
      ) {
        extension = 'png';
      } else {
        extension = 'jpg';
      }

      // Extract multi-signal fields (amount, dates, beneficiary, CNPJ, payer, barcode, doc kind)
      let extracted: ExtractedReceiptData = {
        amountCents: null,
        paidDate: null,
        dueDate: null,
        beneficiaryHint: null,
        beneficiaryDocument: null,
        payerName: null,
        barcodeHash: null,
        documentKind: 'UNKNOWN',
        rawSummary: '',
      };
      try {
        extracted = isPdf
          ? await parsePdfReceipt(buffer)
          : await parseImageReceiptWithGemini(buffer, mimeType);
      } catch (parseErr) {
        logger.warn(
          { err: parseErr instanceof Error ? parseErr.message : String(parseErr) },
          'Falha não-fatal na extração OCR/PDF; prosseguindo para seleção manual'
        );
      }

      // Query target-month cycles, active providers, and historical cycles for expected values
      const [currentMonth, prevMonth] = getCurrentAndPreviousReferenceMonths();
      const referenceDateForMonth = extracted.dueDate ?? extracted.paidDate;
      const extractedMonth =
        referenceDateForMonth && /^\d{4}-\d{2}/.test(referenceDateForMonth)
          ? referenceDateForMonth.slice(0, 7)
          : null;
      const targetMonths = Array.from(
        new Set([currentMonth, prevMonth, ...(extractedMonth ? [extractedMonth] : [])])
      );

      const [cyclesRes, activeProvidersRes, historyRes] = await Promise.all([
        deps.supabase
          .from('bill_cycles')
          .select('*, bill_providers(name, category)')
          .in('reference_month', targetMonths)
          .in('status', [
            'PDF_CAPTURED',
            'MANUAL_REQUIRED',
            'PENDING',
            'NOT_FOUND_YET',
            'WAITING_CAPTCHA',
            'PAID_RECONCILED',
          ]),
        deps.supabase
          .from('bill_providers')
          .select('id, name, category, due_day_default')
          .eq('is_active', true)
          .order('name'),
        deps.supabase
          .from('bill_cycles')
          .select('provider_id, reference_month, amount_cents')
          .order('reference_month', { ascending: false })
          .limit(100),
      ]);

      const historicalAmountByProvider = new Map<string, number>();
      for (const h of historyRes.data ?? []) {
        if (
          !historicalAmountByProvider.has(h.provider_id) &&
          h.amount_cents !== null &&
          h.amount_cents > 0
        ) {
          historicalAmountByProvider.set(h.provider_id, h.amount_cents);
        }
      }

      const candidates: OpenCycleCandidate[] = (cyclesRes.data ?? [])
        .filter((row) => {
          if (row.status !== 'PAID_RECONCILED') return true;
          if (extracted.documentKind === 'FATURA' && !row.invoice_drive_url) {
            return true;
          }
          if (extracted.documentKind !== 'FATURA' && !row.receipt_drive_url) {
            return true;
          }
          return false;
        })
        .map((row) => {
          const prov = (
            row as unknown as {
              bill_providers?: { name: string; category: BillCategory };
            }
          ).bill_providers;
          return {
            ...row,
            provider_name: prov?.name ?? 'Provedor',
            provider_category: prov?.category ?? 'OUTROS',
          };
        });

      const hintText =
        [
          extracted.beneficiaryHint,
          extracted.beneficiaryDocument,
          extracted.payerName,
          extracted.rawSummary,
        ]
          .filter(Boolean)
          .join(' ') || null;

      const rawOptions = buildAttachmentReconciliationOptions({
        openCycles: candidates,
        activeProviders: activeProvidersRes.data ?? [],
        historicalAmountByProvider,
        extractedAmountCents: extracted.amountCents,
        extractedMonth,
        fallbackMonth: extractedMonth ?? currentMonth,
        hintText,
        maxOptions: 20,
      });

      const confidence = evaluateAttachmentConfidence({
        options: rawOptions,
        extractedAmountCents: extracted.amountCents,
        extractedDueDate: extracted.dueDate,
        extractedPaidDate: extracted.paidDate,
        extractedBeneficiary: extracted.beneficiaryHint,
        extractedBeneficiaryDocument: extracted.beneficiaryDocument,
        extractedBarcodeHash: extracted.barcodeHash,
        extractedDocumentKind: extracted.documentKind,
        rawHintText: hintText,
      });

      // Case A: High confidence across indicators (CNPJ, name, barcode, amount, due day) -> auto-save without buttons
      if (
        confidence.decision === 'AUTO_RECONCILE' &&
        confidence.selectedOption
      ) {
        const chosen = confidence.selectedOption;
        const docKind: 'FATURA' | 'COMPROVANTE' =
          extracted.documentKind === 'FATURA' ? 'FATURA' : 'COMPROVANTE';

        const { cycleRow, uploaded } = await persistAttachmentToCycle({
          option: chosen,
          docKind,
          buffer,
          mimeType,
          extension,
          extractedAmountCents: extracted.amountCents,
          extractedPaidDate: extracted.paidDate,
          extractedDueDate: extracted.dueDate,
          barcodeHash: extracted.barcodeHash,
        });

        const title =
          docKind === 'FATURA'
            ? '📄 <b>Fatura Arquivada Automaticamente!</b>'
            : '✅ <b>Comprovante Conciliado Automaticamente!</b>';
        const effectiveDate = extracted.paidDate ?? extracted.dueDate;

        const lines = [
          title,
          `• <b>Conta:</b> ${escapeTelegramHtml(chosen.providerName)} (${escapeTelegramHtml(cycleRow.reference_month)})`,
          `• <b>Valor:</b> ${escapeTelegramHtml(formatCentsToBrl(extracted.amountCents ?? cycleRow.amount_cents))}`,
          ...(effectiveDate
            ? [
                `• <b>Data:</b> ${escapeTelegramHtml(effectiveDate.split('-').reverse().join('/'))}`,
              ]
            : []),
          ...(confidence.matchedSignals.length > 0
            ? [
                `• <b>Indicadores:</b> ${escapeTelegramHtml(confidence.matchedSignals.join(', '))}`,
              ]
            : []),
          formatStorageSummaryLineHtml(uploaded),
          '',
          `<i>Caso algum dado precise de ajuste, edite ou exclua pelo Dashboard.</i>`,
        ];

        await replySafeHtml(ctx, lines.join('\n'));
        return;
      }

      // Case B: Low confidence, ambiguity, or large value divergence -> show confirmation buttons
      const topOptions = confidence.rankedOptions.slice(0, 8);
      if (topOptions.length === 0) {
        await replySafeHtml(
          ctx,
          `⚠️ Valor extraído: <b>${escapeTelegramHtml(formatCentsToBrl(extracted.amountCents))}</b>, mas não há nenhuma conta ativa cadastrada para conciliar.`
        );
        return;
      }

      const activeKind: 'FATURA' | 'COMPROVANTE' =
        extracted.documentKind === 'COMPROVANTE'
          ? 'COMPROVANTE'
          : extracted.documentKind === 'FATURA'
            ? 'FATURA'
            : topOptions[0].status === 'PDF_CAPTURED'
              ? 'COMPROVANTE'
              : 'FATURA';

      const cacheId = Math.random().toString(36).slice(2, 10).padEnd(8, '0');
      pendingAttachmentsCache.set(cacheId, {
        buffer,
        mimeType,
        extension,
        extractedAmountCents: extracted.amountCents,
        extractedDate: extracted.paidDate,
        dueDate: extracted.dueDate,
        beneficiaryHint: extracted.beneficiaryHint,
        barcodeHash: extracted.barcodeHash,
        activeKind,
        options: topOptions,
        createdAt: Date.now(),
      });

      const keyboard = buildReconciliationKeyboard(cacheId, topOptions, activeKind);
      const kindLabel =
        activeKind === 'COMPROVANTE'
          ? '🧾 Comprovante de Pagamento'
          : '📄 Boleto / Fatura';

      const messageLines = [
        `🔎 <b>Confirmação de Conciliação Necessária</b>`,
        ...(confidence.confirmationReason
          ? [`• <b>Motivo:</b> ${escapeTelegramHtml(confidence.confirmationReason)}`]
          : []),
        `• <b>Tipo Detectado:</b> ${kindLabel}`,
        `• <b>Valor Identificado:</b> ${escapeTelegramHtml(formatCentsToBrl(extracted.amountCents))}`,
      ];
      if (extracted.beneficiaryHint) {
        messageLines.push(
          `• <b>Beneficiário/Recebedor:</b> ${escapeTelegramHtml(extracted.beneficiaryHint)}`
        );
      }
      if (extracted.paidDate || extracted.dueDate) {
        const displayDate = (extracted.paidDate ?? extracted.dueDate)!
          .split('-')
          .reverse()
          .join('/');
        messageLines.push(`• <b>Data:</b> ${escapeTelegramHtml(displayDate)}`);
      }
      messageLines.push(`Selecione abaixo a qual conta este documento pertence:`);

      await replySafeHtml(ctx, messageLines.join('\n'), {
        reply_markup: keyboard,
      });
    } catch (err) {
      logger.error({ err }, 'Erro ao processar arquivo recebido no Telegram');
      await ctx.reply('❌ Ocorreu um erro ao processar seu arquivo. Tente novamente.');
    }
  });

  // --------------------------------------------------------------------------
  // 5. InlineKeyboard Callback Query Handler (1-Click Confirmation)
  // --------------------------------------------------------------------------
  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data;
    if (!data.startsWith('rc:')) return;

    try {
      const [, cacheId, action] = data.split(':');
      if (action === 'x') {
        pendingAttachmentsCache.delete(cacheId);
        await ctx.editMessageText('🚫 Operação de conciliação cancelada.');
        await ctx.answerCallbackQuery();
        return;
      }

      const attachment = pendingAttachmentsCache.get(cacheId);
      if (!attachment) {
        await ctx.answerCallbackQuery({
          text: 'Este anexo expirou. Por favor, reenvie o arquivo.',
          show_alert: true,
        });
        return;
      }

      if (action === 't') {
        attachment.activeKind =
          attachment.activeKind === 'FATURA' ? 'COMPROVANTE' : 'FATURA';
        await ctx.editMessageReplyMarkup({
          reply_markup: buildReconciliationKeyboard(
            cacheId,
            attachment.options,
            attachment.activeKind
          ),
        });
        await ctx.answerCallbackQuery({
          text: `Modo alterado para: ${attachment.activeKind === 'FATURA' ? 'Salvar Fatura' : 'Conciliar Pagamento'}`,
        });
        return;
      }

      const optionIndex = Number.parseInt(action ?? '', 10);
      const option = Number.isInteger(optionIndex)
        ? attachment.options[optionIndex]
        : undefined;

      if (!option) {
        await ctx.answerCallbackQuery({
          text: 'Opção inválida. Reenvie o arquivo se necessário.',
          show_alert: true,
        });
        return;
      }

      const docKind = attachment.activeKind;
      const { cycleRow, uploaded } = await persistAttachmentToCycle({
        option,
        docKind,
        buffer: attachment.buffer,
        mimeType: attachment.mimeType,
        extension: attachment.extension,
        extractedAmountCents: attachment.extractedAmountCents,
        extractedPaidDate: attachment.extractedDate,
        extractedDueDate: attachment.dueDate,
        barcodeHash: attachment.barcodeHash,
      });

      pendingAttachmentsCache.delete(cacheId);
      await ctx.answerCallbackQuery({ text: 'Documento arquivado com sucesso!' });
      await editMessageSafeHtml(
        ctx,
        [
          `✅ <b>${docKind === 'FATURA' ? 'Fatura Arquivada' : 'Comprovante Conciliado'} com Sucesso!</b>`,
          `• <b>Conta:</b> ${escapeTelegramHtml(option.providerName)} (${escapeTelegramHtml(cycleRow.reference_month)})`,
          `• <b>Valor:</b> ${escapeTelegramHtml(formatCentsToBrl(attachment.extractedAmountCents ?? cycleRow.amount_cents))}`,
          formatStorageSummaryLineHtml(uploaded),
        ].join('\n')
      );
    } catch (err) {
      logger.error({ err }, 'Erro ao processar callback de conciliação no Telegram');
      await ctx
        .answerCallbackQuery({
          text: '❌ Erro ao arquivar documento. Tente novamente.',
          show_alert: true,
        })
        .catch(() => {});
    }
  });

  return bot;
}

/**
 * Helper used by the Worker / Backend to send a captured invoice notification
 * with the PDF attached directly to all allowed Telegram chats.
 */
export async function sendCapturedInvoiceNotification(params: {
  bot: Bot;
  providerName: string;
  referenceMonth: string;
  amountCents: number | null;
  dueDate: string | null;
  driveUrl: string;
  pdfBuffer: Buffer;
  fileName: string;
}): Promise<void> {
  const targetChats = getSendableTelegramChatIds();
  const caption = [
    `📄 *Nova Fatura Capturada!*`,
    `• *Conta:* ${escapeTelegramMarkdown(params.providerName)} (${params.referenceMonth})`,
    `• *Valor:* ${formatCentsToBrl(params.amountCents)}`,
    `• *Vencimento:* ${params.dueDate ?? 'Não identificado'}`,
    `• *Google Drive:* [Abrir no Drive](${params.driveUrl})`,
    '',
    `_Envie a foto ou PDF do comprovante aqui no chat após pagar para conciliar automaticamente._`,
  ].join('\n');

  for (const chatId of targetChats) {
    try {
      await params.bot.api.sendDocument(
        chatId,
        new InputFile(params.pdfBuffer, params.fileName),
        {
          caption,
          parse_mode: 'Markdown',
        }
      );
    } catch (err) {
      logger.warn(
        { chatId, err: err instanceof Error ? err.message : String(err) },
        'Não foi possível entregar notificação de fatura para este destinatário do Telegram (verifique se é um Chat ID numérico válido).'
      );
    }
  }
}
