import { Bot, type Context, InlineKeyboard, InputFile } from 'grammy';
import {
  type BillCategory,
  type BillProviderRow,
  type TypedSupabaseClient,
  createSanitizedLogger,
  formatCentsToBrl,
  formatReferenceMonth,
  isMissingColumnError,
  predictDueDateFromHistory,
  stripOptionalBiCycleFields,
} from '@secretaria/shared';
import type {
  GoogleDriveService,
  UploadedDriveFile,
} from '../services/drive.js';
import type {
  DriveScanReport,
  DriveWatcherService,
} from '../services/drive-watcher.js';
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
  resolveCompetenceMonth,
} from '../services/reconciliation.js';
import {
  buildHouseContextSnapshot,
  computeMonthlySplit,
} from '../services/house-analyzer.js';
import { CururuAgentService } from '../services/cururu-agent.js';
import type { GitHubActionsTriggerService } from '../services/github-trigger.js';

const logger = createSanitizedLogger('telegram-bot');

export const DEFAULT_DASHBOARD_URL = 'https://secretaria-cururu-dashboard.onrender.com';
export const INACTIVITY_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour (3,600,000 ms)

let lastBotInteractionAt: number | null = null;
let cachedPrimaryGroupChatId: string | null = null;
const PROCESSED_UPDATE_TTL_MS = 10 * 60 * 1000;
const processedUpdateIds = new Map<number, number>();

/**
 * Clears the cached primary Telegram group chat ID (useful for testing).
 */
export function clearCachedPrimaryGroupChatId(): void {
  cachedPrimaryGroupChatId = null;
}

/**
 * Resolves the primary negative numeric Telegram group chat ID using:
 * 1. In-memory cache
 * 2. `TELEGRAM_GROUP_CHAT_ID` env var
 * 3. `execution_logs` config row (`status='BOT_GROUP_CONFIG'`, `step_reached='TELEGRAM_GROUP_CHAT_ID'`)
 * 4. First negative numeric ID found in `TELEGRAM_ALLOWED_CHAT_IDS`
 */
export async function resolvePrimaryGroupChatId(
  supabase: TypedSupabaseClient
): Promise<string | null> {
  if (cachedPrimaryGroupChatId && /^-\d+$/.test(cachedPrimaryGroupChatId)) {
    return cachedPrimaryGroupChatId;
  }

  const envGroupId = (process.env.TELEGRAM_GROUP_CHAT_ID ?? '').trim();
  if (/^-\d+$/.test(envGroupId)) {
    cachedPrimaryGroupChatId = envGroupId;
    return envGroupId;
  }

  try {
    const { data } = await supabase
      .from('execution_logs')
      .select('sanitized_message')
      .eq('status', 'BOT_GROUP_CONFIG')
      .eq('step_reached', 'TELEGRAM_GROUP_CHAT_ID')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const match = data?.sanitized_message?.match(/GROUP_CHAT_ID=(-\d+)/);
    if (match?.[1]) {
      cachedPrimaryGroupChatId = match[1];
      return match[1];
    }
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Falha ao consultar GROUP_CHAT_ID persistido em execution_logs'
    );
  }

  const allowedEntries = (process.env.TELEGRAM_ALLOWED_CHAT_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const entry of allowedEntries) {
    if (/^-\d+$/.test(entry)) {
      cachedPrimaryGroupChatId = entry;
      return entry;
    }
  }

  return null;
}

/**
 * Records a negative numeric Telegram group chat ID in memory and persists it
 * to `execution_logs` (`status='BOT_GROUP_CONFIG'`, `step_reached='TELEGRAM_GROUP_CHAT_ID'`).
 * Positive/private chat IDs are ignored.
 */
export async function recordGroupChatId(
  supabase: TypedSupabaseClient,
  chatId: string | number,
  title?: string
): Promise<void> {
  const chatIdStr = String(chatId).trim();
  if (!/^-\d+$/.test(chatIdStr)) return;

  if (cachedPrimaryGroupChatId === chatIdStr) return;
  cachedPrimaryGroupChatId = chatIdStr;

  const safeTitle = (title ?? 'Grupo')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 120);
  const sanitizedMessage = `GROUP_CHAT_ID=${chatIdStr} TITLE=${safeTitle}`;

  try {
    const { data: existing } = await supabase
      .from('execution_logs')
      .select('id, sanitized_message')
      .eq('status', 'BOT_GROUP_CONFIG')
      .eq('step_reached', 'TELEGRAM_GROUP_CHAT_ID')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existing) {
      if (existing.sanitized_message === sanitizedMessage) return;
      await supabase
        .from('execution_logs')
        .update({
          sanitized_message: sanitizedMessage,
          finished_at: new Date().toISOString(),
        })
        .eq('id', existing.id);
      return;
    }

    const { data: firstProvider } = await supabase
      .from('bill_providers')
      .select('id')
      .limit(1)
      .maybeSingle();

    if (!firstProvider?.id) {
      logger.warn(
        { chatId: chatIdStr },
        'Nenhum bill_provider disponível para persistir GROUP_CHAT_ID em execution_logs; mantido apenas em memória'
      );
      return;
    }

    await supabase.from('execution_logs').insert({
      provider_id: firstProvider.id,
      status: 'BOT_GROUP_CONFIG',
      step_reached: 'TELEGRAM_GROUP_CHAT_ID',
      sanitized_message: sanitizedMessage,
      finished_at: new Date().toISOString(),
    });
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), chatId: chatIdStr },
      'Falha ao persistir GROUP_CHAT_ID em execution_logs'
    );
  }
}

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
  extractedMonth: string | null;
  hasExplicitReferenceMonth: boolean;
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
    const paidSuffix = opt.status === 'PAID_RECONCILED' ? ' [Já pago]' : '';
    keyboard
      .text(
        `${actionLabel}: ${opt.providerName} (${opt.referenceMonth}${amountSuffix})${paidSuffix}`,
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

export function formatFriendlyCycleStatus(status: string): string {
  switch (status) {
    case 'PAID_RECONCILED':
      return 'Pago';
    case 'PDF_CAPTURED':
      return 'Fatura pronta (em aberto)';
    case 'MANUAL_REQUIRED':
      return 'Envio manual pendente';
    case 'PENDING':
      return 'Aguardando emissão';
    case 'RUNNING':
      return 'Buscando fatura...';
    case 'WAITING_CAPTCHA':
      return 'Aguardando código CAPTCHA';
    case 'NOT_FOUND_YET':
      return 'Ainda não emitida';
    case 'PROVIDER_DOWN':
      return 'Portal indisponível';
    default:
      return status;
  }
}

const PT_BR_MONTH_LABELS: Record<string, string> = {
  '01': 'Janeiro',
  '02': 'Fevereiro',
  '03': 'Março',
  '04': 'Abril',
  '05': 'Maio',
  '06': 'Junho',
  '07': 'Julho',
  '08': 'Agosto',
  '09': 'Setembro',
  '10': 'Outubro',
  '11': 'Novembro',
  '12': 'Dezembro',
};

const PT_BR_MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  janeiro: 1,
  fev: 2,
  fevereiro: 2,
  mar: 3,
  marco: 3,
  abr: 4,
  abril: 4,
  mai: 5,
  maio: 5,
  jun: 6,
  junho: 6,
  jul: 7,
  julho: 7,
  ago: 8,
  agosto: 8,
  set: 9,
  setembro: 9,
  out: 10,
  outubro: 10,
  nov: 11,
  novembro: 11,
  dez: 12,
  dezembro: 12,
};

export function formatFriendlyMonthLabel(referenceMonth: string): string {
  const [year, month] = referenceMonth.split('-');
  const monthName = PT_BR_MONTH_LABELS[month];
  return monthName && year ? `${monthName}/${year}` : referenceMonth;
}

export function resolveStatusReferenceMonth(
  rawArg: string | undefined,
  now: Date = new Date()
): string {
  const cleaned = (rawArg ?? '').trim();
  if (!cleaned) return formatReferenceMonth(now);

  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(cleaned)) {
    return cleaned;
  }

  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth() + 1;

  let targetMonth: number | null = null;
  if (/^(0?[1-9]|1[0-2])$/.test(cleaned)) {
    targetMonth = Number.parseInt(cleaned, 10);
  } else {
    const normalized = cleaned
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    targetMonth = PT_BR_MONTH_ALIASES[normalized] ?? null;
  }

  if (!targetMonth) {
    return formatReferenceMonth(now);
  }

  const targetYear =
    currentMonth <= 2 && targetMonth >= 11 ? currentYear - 1 : currentYear;
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}`;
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
  driveWatcher?: DriveWatcherService;
  cururuAgent?: CururuAgentService;
}

export function createTelegramBot(deps: TelegramBotDependencies): Bot {
  const token = deps.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '';
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN não configurado.');
  }

  const bot = new Bot(token);
  const cururuAgent = deps.cururuAgent ?? new CururuAgentService();

  // --------------------------------------------------------------------------
  // 1. Whitelist, Group Auto-Record & Private-Only Greeting Middleware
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
    const isGroupChat =
      ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup';
    const username =
      ctx.from?.username ??
      (ctx.chat as { username?: string } | undefined)?.username ??
      null;
    const fromId = ctx.from?.id ? String(ctx.from.id) : null;

    let isAllowed =
      isTelegramUserAllowed(chatId, username) ||
      (fromId !== null && isTelegramUserAllowed(fromId, username));

    if (!isAllowed && isGroupChat && chatId) {
      const configuredGroupId = await resolvePrimaryGroupChatId(deps.supabase);
      if (configuredGroupId && chatId === configuredGroupId) {
        isAllowed = true;
      }
    }

    if (!isAllowed) {
      logger.warn(
        { chatId, fromId, username },
        'Acesso bloqueado: Chat ID / Username fora da whitelist do Telegram'
      );
      return;
    }

    const isUserDirectlyAllowed =
      isTelegramUserAllowed(chatId, username) ||
      (fromId !== null && isTelegramUserAllowed(fromId, username));
    if (isGroupChat && ctx.chat?.id && isUserDirectlyAllowed) {
      const groupTitle = 'title' in ctx.chat ? ctx.chat.title : undefined;
      await recordGroupChatId(deps.supabase, ctx.chat.id, groupTitle);
    }

    const shouldSendInactivityGreeting = checkAndRecordBotInteraction();
    // In group chats, stay quiet instead of dumping two long messages after inactivity.
    if (
      shouldSendInactivityGreeting &&
      ctx.chat?.id &&
      !isGroupChat &&
      !ctx.myChatMember
    ) {
      const dashboardUrl = process.env.DASHBOARD_URL ?? DEFAULT_DASHBOARD_URL;
      const shortGreeting = [
        'Oi! Voltei da minha sonequinha por aqui 👀',
        'Pode me mandar fotos ou PDFs de contas/comprovantes, ou perguntar com /status, /racha, /pendentes ou /acordar!',
        `Painel Web & BI: ${dashboardUrl}`,
      ].join('\n');
      await ctx.reply(shortGreeting).catch((err) => {
        logger.warn({ err }, 'Falha ao enviar saudação curta no privado');
      });
    }

    await next();
  });

  // Track when the bot is added to a group/supergroup so its negative ID is logged & saved immediately.
  bot.on('my_chat_member', async (ctx) => {
    const chat = ctx.chat;
    if (chat.type !== 'group' && chat.type !== 'supergroup') return;

    const oldStatus = ctx.myChatMember.old_chat_member.status;
    const newStatus = ctx.myChatMember.new_chat_member.status;
    const groupTitle = 'title' in chat ? chat.title : undefined;

    if (newStatus === 'member' || newStatus === 'administrator') {
      logger.info(
        { chatId: String(chat.id), title: groupTitle, status: newStatus },
        'Bot adicionado/ativo em grupo do Telegram'
      );
      await recordGroupChatId(deps.supabase, chat.id, groupTitle);

      if (oldStatus === 'left' || oldStatus === 'kicked') {
        await ctx
          .reply(
            'Oi, gente! Sou a Secretaria Cururu, pronta pra ajudar a cuidar das contas da casa e do racha 50/50 👀\nUse /acordar pra eu conferir tudo, /racha pra ver a divisão ou /chatid se precisar do ID do grupo!'
          )
          .catch((err) => {
            logger.warn({ err }, 'Falha ao enviar apresentação no grupo');
          });
      }
    }
  });

  // --------------------------------------------------------------------------
  // 2. Commands: /status, /racha, /acordar, /chatid, /pendentes, /rodar, /sincronizar
  // --------------------------------------------------------------------------
  bot.command('status', async (ctx) => {
    const rawArg = (ctx.match ?? '').trim();
    const [currentMonth, prevMonth] = getCurrentAndPreviousReferenceMonths();
    let refMonth = resolveStatusReferenceMonth(rawArg);

    const { data: providers } = await deps.supabase
      .from('bill_providers')
      .select(
        'id, name, category, mode, is_active, trigger_day, due_day_default, portal_url, max_retry_days, created_at, updated_at'
      )
      .order('is_active', { ascending: false })
      .order('name');

    let { data: cycles } = await deps.supabase
      .from('bill_cycles')
      .select('*')
      .eq('reference_month', refMonth);

    if (
      !rawArg &&
      !(cycles ?? []).some(
        (c) => c.status === 'PAID_RECONCILED' || c.status === 'PDF_CAPTURED'
      )
    ) {
      const { data: prevCycles } = await deps.supabase
        .from('bill_cycles')
        .select('*')
        .eq('reference_month', prevMonth);
      if (prevCycles && prevCycles.length > 0) {
        refMonth = prevMonth;
        cycles = prevCycles;
      }
    }

    const safeProviders: BillProviderRow[] = (providers ?? []).map((p) => ({
      ...p,
      workflow_steps: [],
      fallback_workflow_steps: [],
      encrypted_secrets: {},
    }));
    const cycleList = cycles ?? [];
    const cycleByProvider = new Map(cycleList.map((c) => [c.provider_id, c]));
    const visibleProviders = safeProviders.filter(
      (p) => p.is_active || cycleByProvider.has(p.id)
    );

    const paidLines: string[] = [];
    const openLines: string[] = [];

    for (const p of visibleProviders) {
      const cycle = cycleByProvider.get(p.id);
      const status = cycle?.status ?? 'PENDING';

      const safeName = escapeTelegramHtml(p.name);
      const valLabel = escapeTelegramHtml(formatCentsToBrl(cycle?.amount_cents));

      if (status === 'PAID_RECONCILED') {
        const paidDateStr = cycle?.paid_at
          ? ` em ${escapeTelegramHtml(cycle.paid_at.slice(0, 10).split('-').reverse().join('/'))}`
          : '';
        const receiptLink = cycle?.receipt_drive_url
          ? ` • <a href="${escapeTelegramHtml(cycle.receipt_drive_url)}">Comprovante</a>`
          : '';
        paidLines.push(
          `✅ <b>${safeName}</b> — <b>${valLabel}</b> (Pago${paidDateStr})${receiptLink}`
        );
      } else {
        const emoji =
          status === 'PDF_CAPTURED'
            ? '📄'
            : status === 'MANUAL_REQUIRED' || status === 'PROVIDER_DOWN'
              ? '⚠️'
              : '⏳';
        const friendlyStatus = escapeTelegramHtml(formatFriendlyCycleStatus(status));
        const invoiceLink = cycle?.invoice_drive_url
          ? ` • <a href="${escapeTelegramHtml(cycle.invoice_drive_url)}">Ver Fatura</a>`
          : '';
        openLines.push(
          `${emoji} <b>${safeName}</b> — ${friendlyStatus} (${valLabel})${invoiceLink}`
        );
      }
    }

    const split = computeMonthlySplit(safeProviders, cycleList, refMonth);
    const friendlyMonth = escapeTelegramHtml(formatFriendlyMonthLabel(refMonth));

    const messageLines: string[] = [
      `📊 <b>Resumo das Contas — ${friendlyMonth}</b>`,
      '',
      `✅ <b>Contas Já Pagas (${paidLines.length} de ${visibleProviders.length})</b>`,
      ...(paidLines.length > 0 ? paidLines : ['• Nenhuma conta quitada ainda neste mês.']),
      '',
      `⏳ <b>Contas em Aberto / Pendentes (${openLines.length})</b>`,
      ...(openLines.length > 0 ? openLines : ['🎉 Todas as contas deste mês estão pagas!']),
      '',
      `💰 <b>Total:</b> ${escapeTelegramHtml(formatCentsToBrl(split.totalCents))} | ✅ <b>Pago:</b> ${escapeTelegramHtml(formatCentsToBrl(split.paidCents))} | ⏳ <b>Falta pagar:</b> ${escapeTelegramHtml(formatCentsToBrl(split.openCents))}`,
      `🤝 <b>Racha 50/50:</b> Rezno <b>${escapeTelegramHtml(formatCentsToBrl(split.reznoShareCents))}</b> | Asminn <b>${escapeTelegramHtml(formatCentsToBrl(split.asminnShareCents))}</b>`,
      `<i>Dica: consulte outro mês com /status novembro ou /status ${escapeTelegramHtml(currentMonth)}, ou use /racha.</i>`,
    ];

    await replySafeHtml(ctx, messageLines.join('\n'));
  });

  bot.command('racha', async (ctx) => {
    const rawArg = (ctx.match ?? '').trim();
    const refMonth = resolveStatusReferenceMonth(rawArg);

    try {
      let snapshot = await buildHouseContextSnapshot(deps.supabase, refMonth);
      if (
        !rawArg &&
        snapshot.split.totalCents === 0 &&
        snapshot.previousSplit.totalCents > 0
      ) {
        snapshot = await buildHouseContextSnapshot(
          deps.supabase,
          snapshot.previousMonth
        );
      }

      const reply = cururuAgent.formatSplitSummaryReply(
        snapshot.split,
        snapshot.previousSplit
      );
      await ctx.reply(reply);
    } catch (err) {
      logger.error({ err }, 'Falha ao calcular /racha no Telegram');
      await ctx.reply('⚠️ Ai, deu um probleminha pra calcular o racha 50/50 agora. Tenta de novo já já!');
    }
  });

  bot.command('acordar', async (ctx) => {
    await ctx.replyWithChatAction('typing').catch(() => {});

    let scanReport: DriveScanReport | null = null;
    if (deps.driveWatcher) {
      try {
        scanReport = await deps.driveWatcher.scanForNewFiles();
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Falha não-fatal na varredura do Google Drive via /acordar'
        );
      }
    }

    try {
      const snapshot = await buildHouseContextSnapshot(deps.supabase);
      const briefing = await cururuAgent.generateWakeUpBriefing({
        snapshot,
        scanReport,
      });
      await ctx.reply(briefing);
    } catch (err) {
      logger.error({ err }, 'Falha ao gerar briefing de /acordar no Telegram');
      await ctx.reply(
        'Oi! Acordei da minha soneca, mas enrolei pra ler o resumo das contas agora 😅 Tenta /acordar ou /status daqui a pouquinho!'
      );
    }
  });

  bot.command('chatid', async (ctx) => {
    const chat = ctx.chat;
    const chatType = chat?.type ?? 'desconhecido';
    const chatTitle =
      chat && 'title' in chat && chat.title
        ? ` (${escapeTelegramHtml(chat.title)})`
        : '';
    await replySafeHtml(
      ctx,
      `🪪 <b>Chat ID:</b> <code>${escapeTelegramHtml(String(chat.id))}</code>\n• <b>Tipo:</b> <code>${escapeTelegramHtml(chatType)}</code>${chatTitle}`
    );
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
        `• *${name}* [${formatFriendlyMonthLabel(c.reference_month)}]: ${formatFriendlyCycleStatus(c.status)} — ${amount}${dueLabel}`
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
  // 3. Text Messages -> HITL CAPTCHA Response or Conversational Secretaria Cururu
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

    if (challenge) {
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
      return;
    }

    const isGroupChat =
      ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup';
    const isReplyToBot = Boolean(
      ctx.message.reply_to_message?.from?.id &&
        ctx.me?.id &&
        ctx.message.reply_to_message.from.id === ctx.me.id
    );

    if (
      isGroupChat &&
      !cururuAgent.shouldRespondInGroup({
        text,
        botUsername: ctx.me?.username,
        isReplyToBot,
      })
    ) {
      return;
    }

    try {
      await ctx.replyWithChatAction('typing').catch(() => {});
      const snapshot = await buildHouseContextSnapshot(deps.supabase);
      const senderName =
        ctx.from?.first_name?.trim() ||
        ctx.from?.username?.trim() ||
        'Morador';
      const reply = await cururuAgent.replyToMessage({
        chatId: String(ctx.chat.id),
        senderName,
        text,
        snapshot,
      });
      await ctx.reply(reply);
    } catch (err) {
      logger.error({ err }, 'Falha ao responder mensagem conversacional da Cururu');
      await ctx.reply(
        'Ai, deu uma engasgadinha pra consultar as contas agora 😅 Tenta /status ou /racha, ou me manda a foto/PDF do comprovante!'
      );
    }
  });

  const upsertBillCycleSafely = async (payload: Record<string, unknown>) => {
    const firstTry = await deps.supabase
      .from('bill_cycles')
      .upsert(payload as never, { onConflict: 'provider_id,reference_month' })
      .select('id, provider_id, reference_month, status, amount_cents, due_date, barcode_hash')
      .single();

    if (firstTry.error && isMissingColumnError(firstTry.error)) {
      return deps.supabase
        .from('bill_cycles')
        .upsert(stripOptionalBiCycleFields(payload) as never, {
          onConflict: 'provider_id,reference_month',
        })
        .select('id, provider_id, reference_month, status, amount_cents, due_date, barcode_hash')
        .single();
    }

    return firstTry;
  };

  const updateBillCycleSafely = async (
    cycleId: string,
    payload: Record<string, unknown>
  ) => {
    const firstTry = await deps.supabase
      .from('bill_cycles')
      .update(payload as never)
      .eq('id', cycleId);

    if (firstTry.error && isMissingColumnError(firstTry.error)) {
      return deps.supabase
        .from('bill_cycles')
        .update(stripOptionalBiCycleFields(payload) as never)
        .eq('id', cycleId);
    }

    return firstTry;
  };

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
        const { data: created, error: upsertError } = await upsertBillCycleSafely({
          provider_id: option.providerId,
          reference_month: option.referenceMonth,
          status: 'PENDING',
          amount_cents: extractedAmountCents,
          due_date: extractedDueDate,
          barcode_hash: barcodeHash,
        });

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
      const { error: updateError } = await updateBillCycleSafely(cycleRow.id, {
        status: cycleRow.status === 'PAID_RECONCILED' ? 'PAID_RECONCILED' : 'PDF_CAPTURED',
        amount_cents: extractedAmountCents ?? cycleRow.amount_cents,
        due_date: cycleRow.due_date ?? extractedDueDate,
        barcode_hash: cycleRow.barcode_hash ?? barcodeHash,
        invoice_drive_file_id: uploaded.fileId,
        invoice_drive_url: uploaded.webViewLink,
      });
      if (updateError) {
        throw new Error(`Falha ao atualizar ciclo da fatura: ${updateError.message}`);
      }
    } else {
      const paidAtIso =
        extractedPaidDate && /^\d{4}-\d{2}-\d{2}$/.test(extractedPaidDate)
          ? `${extractedPaidDate}T12:00:00.000Z`
          : new Date().toISOString();

      const { error: updateError } = await updateBillCycleSafely(cycleRow.id, {
        status: 'PAID_RECONCILED',
        amount_cents: extractedAmountCents ?? cycleRow.amount_cents,
        due_date: cycleRow.due_date ?? extractedDueDate,
        barcode_hash: cycleRow.barcode_hash ?? barcodeHash,
        receipt_drive_file_id: uploaded.fileId,
        receipt_drive_url: uploaded.webViewLink,
        paid_at: paidAtIso,
      });
      if (updateError) {
        throw new Error(`Falha ao atualizar ciclo do comprovante: ${updateError.message}`);
      }
    }

    // Best-effort activation if the user reconciled a document for an inactive provider (e.g., Água - Sabesp)
    await deps.supabase
      .from('bill_providers')
      .update({ is_active: true })
      .eq('id', option.providerId);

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

      // Extract multi-signal fields (amount, dates, reference month, beneficiary, CNPJ, payer, barcode, doc kind)
      let extracted: ExtractedReceiptData = {
        amountCents: null,
        paidDate: null,
        dueDate: null,
        referenceMonth: null,
        beneficiaryHint: null,
        beneficiaryDocument: null,
        payerName: null,
        barcodeHash: null,
        documentKind: 'UNKNOWN',
        rawSummary: '',
      };
      const captionHint = ctx.message.caption?.trim() ?? '';
      const hintLabel =
        [captionHint, docFileName].filter(Boolean).join(' ') || undefined;

      try {
        extracted = isPdf
          ? await parsePdfReceipt(buffer, { hintLabel })
          : await parseImageReceiptWithGemini(buffer, mimeType, undefined, hintLabel);
      } catch (parseErr) {
        logger.warn(
          { err: parseErr instanceof Error ? parseErr.message : String(parseErr) },
          'Falha não-fatal na extração OCR/PDF; prosseguindo para seleção manual'
        );
      }

      // Query target-month cycles, active providers, and historical cycles for expected values
      const [currentMonth, prevMonth] = getCurrentAndPreviousReferenceMonths();
      const competence = resolveCompetenceMonth({
        captionOrFilename: hintLabel ?? null,
        extractedReferenceMonth: extracted.referenceMonth,
        documentKind: extracted.documentKind,
        paidDate: extracted.paidDate,
        dueDate: extracted.dueDate,
        category: null,
        fallbackMonth: currentMonth,
      });
      const extractedMonth = competence.referenceMonth;
      const targetMonths = Array.from(
        new Set([currentMonth, prevMonth, extractedMonth])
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
          .select('id, name, category, due_day_default, is_active')
          .order('is_active', { ascending: false })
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
          captionHint,
          docFileName,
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
        hasExplicitReferenceMonth: competence.isExplicit,
        extractedPaidDate: extracted.paidDate,
        fallbackMonth: extractedMonth,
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
            ? '📄 <b>Fatura arquivada automaticamente!</b>'
            : '✅ <b>Comprovante salvo e conta marcada como PAGA!</b>';
        const effectiveDate =
          docKind === 'COMPROVANTE'
            ? (extracted.paidDate ?? extracted.dueDate)
            : (extracted.dueDate ?? extracted.paidDate);

        const lines = [
          title,
          `• <b>Conta:</b> ${escapeTelegramHtml(chosen.providerName)} (${escapeTelegramHtml(formatFriendlyMonthLabel(cycleRow.reference_month))})`,
          `• <b>Valor:</b> ${escapeTelegramHtml(formatCentsToBrl(extracted.amountCents ?? cycleRow.amount_cents))}`,
          ...(effectiveDate
            ? [
                `• <b>${docKind === 'COMPROVANTE' && extracted.paidDate ? 'Pagamento' : 'Vencimento'}:</b> ${escapeTelegramHtml(effectiveDate.split('-').reverse().join('/'))}`,
              ]
            : []),
          ...(confidence.matchedSignals.length > 0
            ? [
                `• <b>Reconhecido por:</b> ${escapeTelegramHtml(confidence.matchedSignals.join(', '))}`,
              ]
            : []),
          formatStorageSummaryLineHtml(uploaded),
          '',
          `<i>Dica: use /status para conferir tudo que já está pago ou /racha para ver a divisão 50/50.</i>`,
        ];

        await replySafeHtml(ctx, lines.join('\n'));
        return;
      }

      // Case B: Low confidence, ambiguity, or large value divergence -> show confirmation buttons
      const topOptions = confidence.rankedOptions.slice(0, 8);
      if (topOptions.length === 0) {
        await replySafeHtml(
          ctx,
          `⚠️ Li o valor <b>${escapeTelegramHtml(formatCentsToBrl(extracted.amountCents))}</b>, mas não há nenhuma conta cadastrada para vincular.`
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
        extractedMonth,
        hasExplicitReferenceMonth: competence.isExplicit,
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
        `🤔 <b>Preciso da sua confirmação</b>`,
        ...(confidence.confirmationReason
          ? [`• <b>Por quê:</b> ${escapeTelegramHtml(confidence.confirmationReason)}`]
          : []),
        `• <b>Documento:</b> ${kindLabel}`,
        `• <b>Valor lido:</b> ${escapeTelegramHtml(formatCentsToBrl(extracted.amountCents))}`,
      ];
      if (extracted.beneficiaryHint) {
        messageLines.push(
          `• <b>Recebedor:</b> ${escapeTelegramHtml(extracted.beneficiaryHint)}`
        );
      }
      if (extracted.paidDate) {
        const paidLabel = extracted.paidDate.split('-').reverse().join('/');
        messageLines.push(`• <b>Pagamento:</b> ${escapeTelegramHtml(paidLabel)}`);
      }
      if (extracted.dueDate) {
        const dueLabel = extracted.dueDate.split('-').reverse().join('/');
        messageLines.push(`• <b>Vencimento:</b> ${escapeTelegramHtml(dueLabel)}`);
      }
      messageLines.push(`Escolha abaixo a conta correta:`);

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
