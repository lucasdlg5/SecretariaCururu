import { GoogleGenAI } from '@google/genai';
import {
  type AnomalyInsight,
  type BillCycleRow,
  type BillSplitSummary,
  createSanitizedLogger,
  formatCentsToBrl,
  formatDateBr,
  sanitizeLogText,
} from '@secretaria/shared';
import type { DriveScanReport } from './drive-watcher.js';
import type { HouseContextSnapshot } from './house-analyzer.js';

const logger = createSanitizedLogger('cururu-agent');

export const DEFAULT_CURURU_MODEL = 'gemini-helium';
const MAX_HISTORY_TURNS = 10;
const MAX_HISTORY_MESSAGES = MAX_HISTORY_TURNS * 2;

export const WAKE_UP_OPENING_LINE =
  'Oi! Acordei da minha soneca, vou dar uma olhada como está a casa 👀';

interface ConversationEntry {
  role: 'user' | 'assistant';
  text: string;
}

export interface CururuAgentOptions {
  apiKey?: string;
  model?: string;
  client?: GoogleGenAI;
}

const PT_BR_MONTH_NAMES: Record<string, string> = {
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

function formatFriendlyMonth(referenceMonth: string): string {
  const [year, month] = referenceMonth.split('-');
  const label = PT_BR_MONTH_NAMES[month];
  return label && year ? `${label}/${year}` : referenceMonth;
}

function formatBrDate(isoDate: string | null | undefined): string {
  if (!isoDate) return 'sem data';
  return formatDateBr(isoDate, { withYear: true });
}

function normalizeForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

const HOUSEHOLD_KEYWORDS_REGEX =
  /\b(cururu|contas?|faturas?|boletos?|comprovantes?|racha(?:r)?|dividir|metade|quanto|luz|edp|agua|saae|sabesp|gas|comgas|internet|njci|aluguel|condominio|vencimento(?:s)?|pag(?:o|a|os|as|ar|uei|amento)|drive|soneca|acord(?:a|ar|ei)|resumo|mes|meses|iptu)\b/i;

const OFF_TOPIC_OR_PROVOCATION_REGEX =
  /\b(mat(?:e|ar|a|o)|morte|assassin|violencia|arma|bomba|destru(?:a|ir)|delet(?:a|ar|e|ou)|apag(?:a|ar|ue|ou)|reset(?:a|ar)|odeio|xing(?:a|ar)|batalha|guerra|futebol|flamengo|corinthians|palmeiras|namorad[oa]|casar|fofoca|politica|presidente|eleic(?:ao|oes)|filme|serie|netflix|novela|receita|bolo|piada|horoscopo|signo|jogo|fifa|lol|minecraft)\b/i;

const STATUS_LABEL_PT: Record<string, string> = {
  PAID_RECONCILED: 'Pago',
  PDF_CAPTURED: 'Fatura capturada (em aberto)',
  MANUAL_REQUIRED: 'Envio manual pendente',
  PENDING: 'Aguardando emissão',
  RUNNING: 'Buscando fatura',
  WAITING_CAPTCHA: 'Aguardando CAPTCHA',
  NOT_FOUND_YET: 'Ainda não emitida',
  PROVIDER_DOWN: 'Portal indisponível',
};

function buildCururuSystemPrompt(): string {
  return [
    'Você é a **Secretaria Cururu**, assistente feminina e organizada do grupo "Casa das Nenê" no Telegram (moradores: Asminn e Rezno, racha fixo **50/50**).',
    'Tom e concisão (OBRIGATÓRIO):',
    '- Gênero **feminino** sempre ("acordei", "tô de olho", "pronta", "dei uma olhada"). Português do Brasil natural, leve e humano, como uma amiga da casa reportando rápido no Telegram.',
    '- Mensagens **bem curtas e fáceis de ler no celular**: respostas normais em **2 a 4 linhas curtas** (~320 caracteres máx.); resumo `/acordar` em **no máximo 6 a 8 linhas curtas** (~600 caracteres máx.). Só quando pedirem **análise anual ou histórico**, use até **6 a 8 linhas curtas** (~650 caracteres máx.) resumindo evolução, mínimo/máximo, variação e causa provável sem enrolação.',
    '- Nunca despeje listas enormes, históricos completos já pagos, campos técnicos ou explicações repetidas. Diga só o essencial: novidade (se houver), o que falta, alertas reais (máx. 2–3) e o racha 50/50.',
    'Foco estrito e segurança:',
    '- Cuide só das contas da casa, faturas, comprovantes, Drive, vencimentos, anomalias e racha 50/50.',
    '- Se tentarem desviar ou provocar (tipo "cururu mate todos", "deletar tudo", futebol, piada), dê **1 frase leve e bem-humorada** desconversando e volte pras contas da casa.',
    'Regra de ouro (ZERO alucinação):',
    '- Nunca invente valores, datas, status, percentuais, nomes de arquivos ou links. Use SOMENTE os dados do contexto. Nunca revele senhas, tokens ou CPFs.',
    '- Para comparações e tendências use o **histórico dos últimos 12 meses** do contexto (não diga que só tem 2 meses). Se um mês aparecer como "sem registro", diga que essa fatura não está no Drive/sistema em vez de supor valores.',
    '- Contas pós-pagas de consumo (Luz, Gás, Água, Internet) vencem no **mês seguinte** ao de referência; Aluguel e Condomínio vencem no próprio mês. Todas as datas já estão no horário de Brasília.',
  ].join('\n');
}

function summarizeCycleLine(
  providerName: string,
  category: string,
  cycle: BillCycleRow | undefined
): string {
  if (!cycle) {
    return `- ${providerName} (${category}): Sem registro neste mês`;
  }
  const statusLabel = STATUS_LABEL_PT[cycle.status] ?? cycle.status;
  const amount = formatCentsToBrl(cycle.amount_cents);
  const due = cycle.due_date ? ` | venc: ${formatBrDate(cycle.due_date)}` : '';
  const paid = cycle.paid_at ? ` | pago em: ${formatBrDate(cycle.paid_at)}` : '';
  const consumption =
    cycle.consumption_value != null
      ? ` | consumo: ${cycle.consumption_value}${cycle.consumption_unit ? ` ${cycle.consumption_unit}` : ''}`
      : '';
  const tariff =
    cycle.unit_tariff_brl != null
      ? ` | tarifa unit: R$ ${cycle.unit_tariff_brl}`
      : '';
  const flag = cycle.tariff_flag ? ` | bandeira: ${cycle.tariff_flag}` : '';
  return `- ${providerName} (${category}): ${statusLabel} | ${amount}${due}${paid}${consumption}${tariff}${flag}`;
}

function serializeAnomalyLine(anomaly: AnomalyInsight): string {
  const hint = anomaly.possibleCauseHint
    ? ` (possível causa: ${anomaly.possibleCauseHint})`
    : '';
  return `- [${anomaly.severity.toUpperCase()}/${anomaly.kind}] ${anomaly.summary}${hint}`;
}

function serializeDriveScanReport(scanReport?: DriveScanReport | null): string {
  if (!scanReport) return '';
  const monthsLabel =
    scanReport.scannedMonths.length > 0
      ? ` (meses: ${scanReport.scannedMonths.join(', ')})`
      : '';

  if (
    scanReport.newFilesCount === 0 &&
    scanReport.ingestedItems.length === 0 &&
    scanReport.unclassifiedItems.length === 0 &&
    scanReport.errors.length === 0
  ) {
    return `Varredura do Google Drive${monthsLabel}: nenhum arquivo novo encontrado.`;
  }

  const parts: string[] = [
    `Varredura do Google Drive${monthsLabel}: ${scanReport.newFilesCount} arquivo(s) novo(s) encontrado(s).`,
  ];

  if (scanReport.ingestedItems.length > 0) {
    const formatted = scanReport.ingestedItems.slice(0, 8).map((item) => {
      const kindLabel = item.documentKind === 'FATURA' ? 'fatura' : 'comprovante';
      const val =
        item.amountCents !== null ? ` ${formatCentsToBrl(item.amountCents)}` : '';
      return `${item.providerName} (${item.referenceMonth}, ${kindLabel}${val})`;
    });
    parts.push(`Conciliados automaticamente: ${formatted.join(', ')}.`);
  }

  if (scanReport.unclassifiedItems.length > 0) {
    const formatted = scanReport.unclassifiedItems
      .slice(0, 5)
      .map((item) => `${item.fileName} (${item.reason})`);
    parts.push(
      `Precisam de olhadinha manual (${scanReport.unclassifiedItems.length}): ${formatted.join(', ')}.`
    );
  }

  if (scanReport.errors.length > 0) {
    parts.push(`Avisos na varredura: ${scanReport.errors.length}.`);
  }

  return parts.join(' ');
}

const SHORT_MONTHS_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

function shortMonthLabel(referenceMonth: string): string {
  const [year, month] = referenceMonth.split('-');
  const label = SHORT_MONTHS_PT[Number.parseInt(month, 10) - 1];
  return label ? `${label}/${year.slice(2)}` : referenceMonth;
}

function listLastMonths(referenceMonth: string, count: number): string[] {
  const [year, month] = referenceMonth.split('-').map((n) => Number.parseInt(n, 10));
  const months: string[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(year, month - 1 - i, 1));
    months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return months;
}

/**
 * Compact per-provider history of the last 12 months so Cururu can compare the whole year
 * (e.g. "Luz: mai/26 R$ 90,25 (95 kWh) pago · jun/26 ..."). Months without any record are listed
 * explicitly so she says "não tenho set/out" instead of pretending she only knows 2 months.
 */
export function serializeYearHistory(snapshot: HouseContextSnapshot): string[] {
  const months = listLastMonths(snapshot.referenceMonth, 12);
  const firstMonth = months[0];
  const lines: string[] = [
    `Histórico dos últimos 12 meses (${shortMonthLabel(firstMonth)} a ${shortMonthLabel(snapshot.referenceMonth)}), por conta:`,
  ];
  for (const provider of snapshot.providers) {
    const byMonth = new Map(
      snapshot.allCycles
        .filter((c) => c.provider_id === provider.id && c.reference_month >= firstMonth && c.reference_month <= snapshot.referenceMonth)
        .map((c) => [c.reference_month, c])
    );
    if (byMonth.size === 0) continue;
    const firstKnown = months.find((m) => byMonth.has(m)) ?? firstMonth;
    const entries: string[] = [];
    const missing: string[] = [];
    for (const m of months) {
      if (m < firstKnown) continue;
      const c = byMonth.get(m);
      if (!c) {
        missing.push(shortMonthLabel(m));
        continue;
      }
      const extra = c as BillCycleRow & { consumption_value?: number | null; consumption_unit?: string | null };
      const consumption =
        extra.consumption_value !== null && extra.consumption_value !== undefined
          ? ` (${extra.consumption_value} ${extra.consumption_unit ?? ''})`.replace(' )', ')')
          : '';
      const value = c.amount_cents !== null && c.amount_cents !== undefined ? formatCentsToBrl(c.amount_cents) : 'sem valor';
      const statusTag =
        c.status === 'PAID_RECONCILED'
          ? ' pago'
          : c.status === 'PDF_CAPTURED'
            ? ' aberto'
            : '';
      entries.push(`${shortMonthLabel(m)} ${value}${consumption}${statusTag}`);
    }
    const missingNote = missing.length > 0 ? ` | sem registro: ${missing.join(', ')}` : '';
    lines.push(`- ${provider.name}: ${entries.join(' · ')}${missingNote}`);
  }
  return lines;
}

export function serializeSnapshotContext(
  snapshot: HouseContextSnapshot,
  scanReport?: DriveScanReport | null,
  now: Date = new Date()
): string {
  const currentByProvider = new Map(
    snapshot.currentCycles.map((c) => [c.provider_id, c])
  );
  const previousByProvider = new Map(
    snapshot.previousCycles.map((c) => [c.provider_id, c])
  );

  const visibleProviders = snapshot.providers.filter(
    (p) =>
      p.is_active ||
      currentByProvider.has(p.id) ||
      previousByProvider.has(p.id)
  );

  const lines: string[] = [
    `Hoje (Brasília): ${formatDateBr(now.toISOString(), { withYear: true })}`,
    `Mês em foco: ${formatFriendlyMonth(snapshot.referenceMonth)} (${snapshot.referenceMonth})`,
    `Resumo financeiro ${snapshot.referenceMonth}: Total ${formatCentsToBrl(snapshot.split.totalCents)} | Pago ${formatCentsToBrl(snapshot.split.paidCents)} | Em aberto ${formatCentsToBrl(snapshot.split.openCents)} | Quitadas: ${snapshot.split.paidCount}/${snapshot.split.totalProvidersCount}`,
    `Racha 50/50 (${snapshot.referenceMonth}): Rezno ${formatCentsToBrl(snapshot.split.reznoShareCents)} | Asminn ${formatCentsToBrl(snapshot.split.asminnShareCents)}`,
    `Faltando chegar/capturar em ${snapshot.referenceMonth}: ${snapshot.split.missingProviders.length > 0 ? snapshot.split.missingProviders.join(', ') : 'nenhuma!'}`,
    '',
    `Comparativo mês anterior (${formatFriendlyMonth(snapshot.previousMonth)} / ${snapshot.previousMonth}): Total ${formatCentsToBrl(snapshot.previousSplit.totalCents)} | Pago ${formatCentsToBrl(snapshot.previousSplit.paidCents)} | Em aberto ${formatCentsToBrl(snapshot.previousSplit.openCents)} | Rezno ${formatCentsToBrl(snapshot.previousSplit.reznoShareCents)} | Asminn ${formatCentsToBrl(snapshot.previousSplit.asminnShareCents)}`,
    '',
    `Contas de ${snapshot.referenceMonth}:`,
    ...visibleProviders.map((p) =>
      summarizeCycleLine(p.name, p.category, currentByProvider.get(p.id))
    ),
    '',
    `Contas de ${snapshot.previousMonth} (referência anterior):`,
    ...visibleProviders.map((p) =>
      summarizeCycleLine(p.name, p.category, previousByProvider.get(p.id))
    ),
    '',
    ...serializeYearHistory(snapshot),
    '',
    `Anomalias e alertas detectados (${snapshot.anomalies.length}):`,
    ...(snapshot.anomalies.length > 0
      ? snapshot.anomalies.map(serializeAnomalyLine)
      : ['- Nenhuma anomalia detectada neste mês.']),
  ];

  const driveSummary = serializeDriveScanReport(scanReport);
  if (driveSummary) {
    lines.push('', driveSummary);
  }

  return sanitizeLogText(lines.join('\n'));
}

function buildPlayfulDeflection(senderName: string, snapshot: HouseContextSnapshot): string {
  const safeName = senderName.trim() || 'amor';
  const missing = snapshot.split.missingProviders;
  if (missing.length > 0) {
    return `Haha calma aí, ${safeName}! Eu sou só uma secretária pacífica cuidando da Casa das Nenê — que tal a gente focar nas contas que ainda faltam em ${formatFriendlyMonth(snapshot.referenceMonth)}: ${missing.slice(0, 3).join(', ')}? 👀`;
  }
  return `Haha boa tentativa, ${safeName}, mas eu sou de paz e só entendo de boleto! Quer dar uma conferida no racha 50/50 (${formatCentsToBrl(snapshot.split.reznoShareCents)} pra cada) de ${formatFriendlyMonth(snapshot.referenceMonth)}? 💸`;
}

function isOffTopicOrProvocation(text: string): boolean {
  const normalized = normalizeForMatch(text);
  if (OFF_TOPIC_OR_PROVOCATION_REGEX.test(normalized)) {
    return true;
  }
  return false;
}

export class CururuAgentService {
  private readonly apiKey: string | undefined;
  private readonly model: string;
  private readonly providedClient: GoogleGenAI | undefined;
  private readonly history = new Map<string, ConversationEntry[]>();

  constructor(options: CururuAgentOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
    this.model = options.model ?? DEFAULT_CURURU_MODEL;
    this.providedClient = options.client;
  }

  private getClient(): GoogleGenAI | null {
    if (this.providedClient) return this.providedClient;
    if (!this.apiKey) return null;
    return new GoogleGenAI({ apiKey: this.apiKey });
  }

  /**
   * Determines whether Cururu should jump into a group conversation.
   * Responds on replies to the bot, explicit mentions (`cururu` or `@botUsername`),
   * or household bill / split keywords.
   */
  shouldRespondInGroup(params: {
    text: string;
    botUsername?: string;
    isReplyToBot: boolean;
  }): boolean {
    if (params.isReplyToBot) return true;

    const raw = params.text.trim();
    if (!raw) return false;

    const normalized = normalizeForMatch(raw);
    if (/\bcururu\b/i.test(normalized)) return true;

    if (params.botUsername) {
      const cleanBot = params.botUsername.replace(/^@/, '').toLowerCase();
      if (cleanBot && raw.toLowerCase().includes(`@${cleanBot}`)) {
        return true;
      }
    }

    return HOUSEHOLD_KEYWORDS_REGEX.test(normalized);
  }

  /**
   * Generates a natural feminine PT-BR reply grounded strictly in the provided snapshot,
   * keeping a rolling 10-turn per-chat history in memory.
   */
  async replyToMessage(params: {
    chatId: string;
    senderName: string;
    text: string;
    snapshot: HouseContextSnapshot;
  }): Promise<string> {
    const { chatId, senderName, text, snapshot } = params;
    const cleanText = sanitizeLogText(text.trim());
    const safeSender = sanitizeLogText(senderName.trim() || 'Morador');

    const chatHistory = this.history.get(chatId) ?? [];
    const historyBlock =
      chatHistory.length > 0
        ? chatHistory
            .map((entry) =>
              entry.role === 'user'
                ? `Conversa anterior (usuário): ${entry.text}`
                : `Conversa anterior (Cururu): ${entry.text}`
            )
            .join('\n')
        : '';

    const contextText = serializeSnapshotContext(snapshot);
    const inputPrompt = [
      'Dados atualizados da casa (use SOMENTE estes dados):',
      contextText,
      ...(historyBlock ? ['', 'Histórico recente do chat:', historyBlock] : []),
      '',
      `Mensagem atual de ${safeSender}: "${cleanText}"`,
      'Responda como Secretaria Cururu (feminino, natural, concisa, sem inventar nenhum dado):',
    ].join('\n');

    let replyText = await this.invokeGemini(inputPrompt);
    if (!replyText) {
      replyText = this.buildDeterministicReply({
        senderName: safeSender,
        text: cleanText,
        snapshot,
      });
    }

    this.appendTurn(chatId, `${safeSender}: ${cleanText}`, replyText);
    return replyText;
  }

  /**
   * Generates a warm wake-up briefing summarizing Drive scan findings, missing bills,
   * anomaly insights (with likely causes), and the exact 50/50 Rezno/Asminn split.
   */
  async generateWakeUpBriefing(params: {
    snapshot: HouseContextSnapshot;
    scanReport?: DriveScanReport | null;
  }): Promise<string> {
    const { snapshot, scanReport } = params;
    const contextText = serializeSnapshotContext(snapshot, scanReport);
    const inputPrompt = [
      `Comece exatamente com a frase: "${WAKE_UP_OPENING_LINE}"`,
      'Depois, escreva no máximo 6 linhas curtas e humanas (sem enrolação):',
      '- Novidade no Drive (só se chegou arquivo novo; senão pule).',
      '- Contas que faltam neste mês (tudo numa linha só).',
      '- Até 2–3 alertas reais de valor/consumo/vencimento (com causa provável bem curta).',
      '- Fechamento numa linha com o racha 50/50 exato (Rezno e Asminn).',
      '',
      'Dados atualizados da casa:',
      contextText,
    ].join('\n');

    const aiReply = await this.invokeGemini(inputPrompt);
    if (aiReply) {
      const normalizedStart = normalizeForMatch(aiReply.slice(0, 80));
      if (normalizedStart.includes('acordei')) {
        return aiReply;
      }
      return `${WAKE_UP_OPENING_LINE}\n\n${aiReply}`;
    }

    return this.buildDeterministicWakeUpBriefing(snapshot, scanReport);
  }

  /**
   * Formats the exact 50/50 monthly split reply between Rezno and Asminn.
   */
  formatSplitSummaryReply(
    split: BillSplitSummary,
    previousSplit?: BillSplitSummary | null
  ): string {
    const monthLabel = formatFriendlyMonth(split.referenceMonth);
    const lines: string[] = [
      `💸 Racha 50/50 — ${monthLabel}`,
      `• Rezno: ${formatCentsToBrl(split.reznoShareCents)} | Asminn: ${formatCentsToBrl(split.asminnShareCents)}`,
      `• Total: ${formatCentsToBrl(split.totalCents)} (pago ${formatCentsToBrl(split.paidCents)} • aberto ${formatCentsToBrl(split.openCents)})`,
    ];

    if (previousSplit && previousSplit.totalCents > 0 && split.totalCents > 0) {
      const diffCents = split.totalCents - previousSplit.totalCents;
      const pct = (diffCents / previousSplit.totalCents) * 100;
      const prevLabel = formatFriendlyMonth(previousSplit.referenceMonth);
      lines.push(
        diffCents === 0
          ? `📊 Igual a ${prevLabel}.`
          : `📊 ${diffCents > 0 ? '+' : ''}${pct.toFixed(1)}% vs ${prevLabel} (${formatCentsToBrl(previousSplit.totalCents)}).`
      );
    }

    if (split.missingProviders.length > 0) {
      lines.push(`👀 Faltam: ${split.missingProviders.join(', ')}.`);
    }

    return lines.join('\n');
  }

  /**
   * Clears conversation history for a single chat, or for all chats when omitted.
   */
  clearHistory(chatId?: string): void {
    if (chatId !== undefined) {
      this.history.delete(chatId);
      return;
    }
    this.history.clear();
  }

  private appendTurn(chatId: string, userText: string, assistantText: string): void {
    const existing = this.history.get(chatId) ?? [];
    existing.push(
      { role: 'user', text: userText },
      { role: 'assistant', text: assistantText }
    );
    if (existing.length > MAX_HISTORY_MESSAGES) {
      existing.splice(0, existing.length - MAX_HISTORY_MESSAGES);
    }
    this.history.set(chatId, existing);
  }

  private async invokeGemini(inputPrompt: string): Promise<string | null> {
    const client = this.getClient();
    if (!client) return null;

    const systemInstruction = buildCururuSystemPrompt();

    try {
      if (client.interactions && typeof client.interactions.create === 'function') {
        const interaction = await client.interactions.create({
          model: this.model,
          system_instruction: systemInstruction,
          input: inputPrompt,
          store: false,
        });
        const output = (interaction.output_text ?? '').trim();
        return output.length > 0 ? output : null;
      }

      if (client.models && typeof client.models.generateContent === 'function') {
        const response = await client.models.generateContent({
          model: this.model,
          contents: [{ role: 'user', parts: [{ text: inputPrompt }] }],
          config: { systemInstruction },
        });
        const output = (response.text ?? '').trim();
        return output.length > 0 ? output : null;
      }

      return null;
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Falha ao consultar Gemini na Secretaria Cururu; usando resposta determinística'
      );
      return null;
    }
  }

  private buildDeterministicReply(params: {
    senderName: string;
    text: string;
    snapshot: HouseContextSnapshot;
  }): string {
    const { senderName, text, snapshot } = params;
    const normalized = normalizeForMatch(text);

    if (isOffTopicOrProvocation(text)) {
      return buildPlayfulDeflection(senderName, snapshot);
    }

    if (/\b(acord|soneca|resumo)\b/.test(normalized)) {
      return this.buildDeterministicWakeUpBriefing(snapshot, null);
    }

    if (/\b(racha|dividir|metade|quanto)\b/.test(normalized)) {
      return this.formatSplitSummaryReply(snapshot.split, snapshot.previousSplit);
    }

    if (
      /\b(anomali|alerta|caro|alt[oa]|subi|aument|pico|vazamento|bandeira|tarifa|luz|edp|agua|saae|sabesp|gas|comgas)\b/.test(
        normalized
      )
    ) {
      const relevantAnomalies = snapshot.anomalies.filter((a) => {
        if (/\b(luz|edp)\b/.test(normalized)) return a.category === 'LUZ';
        if (/\b(agua|saae|sabesp)\b/.test(normalized)) return a.category === 'AGUA';
        if (/\b(gas|comgas)\b/.test(normalized)) return a.category === 'GAS';
        return true;
      });

      if (relevantAnomalies.length > 0) {
        const lines = [
          `👀 Olhei ${formatFriendlyMonth(snapshot.referenceMonth)} e notei:`,
          ...relevantAnomalies.slice(0, 3).map((a) => {
            const icon = a.severity === 'alert' ? '🚨' : a.severity === 'warning' ? '⚠️' : 'ℹ️';
            const hint = a.possibleCauseHint ? ` (${a.possibleCauseHint})` : '';
            return `${icon} ${a.summary}${hint}`;
          }),
        ];
        return lines.join('\n');
      }

      // Report matching provider status when there's no anomaly
      const providerMatch = snapshot.providers.find((p) => {
        const pNorm = normalizeForMatch(p.name);
        if (/\b(luz|edp)\b/.test(normalized) && p.category === 'LUZ') return true;
        if (/\b(agua|saae|sabesp)\b/.test(normalized) && p.category === 'AGUA') return true;
        if (/\b(gas|comgas)\b/.test(normalized) && p.category === 'GAS') return true;
        return pNorm.length >= 3 && normalized.includes(pNorm);
      });
      if (providerMatch) {
        const cur = snapshot.currentCycles.find((c) => c.provider_id === providerMatch.id);
        if (cur) {
          return `${providerMatch.name} (${formatFriendlyMonth(snapshot.referenceMonth)}): ${STATUS_LABEL_PT[cur.status] ?? cur.status}, ${formatCentsToBrl(cur.amount_cents)}${cur.due_date ? ` • venc. ${formatBrDate(cur.due_date)}` : ''}. Tudo normal! ✨`;
        }
        return `Ainda não chegou a fatura de ${providerMatch.name} em ${formatFriendlyMonth(snapshot.referenceMonth)}.`;
      }
    }

    if (/\b(falta|pendente|venc|aberto|atras)\b/.test(normalized)) {
      const missing = snapshot.split.missingProviders;
      const lines = [
        missing.length > 0
          ? `⏳ Faltam em ${formatFriendlyMonth(snapshot.referenceMonth)}: ${missing.join(', ')}.`
          : `✨ Nenhuma conta ativa faltando em ${formatFriendlyMonth(snapshot.referenceMonth)}!`,
        `Em aberto: ${formatCentsToBrl(snapshot.split.openCents)} (racha total: ${formatCentsToBrl(snapshot.split.reznoShareCents)} Rezno · ${formatCentsToBrl(snapshot.split.asminnShareCents)} Asminn).`,
      ];
      return lines.join('\n');
    }

    if (
      !/\b(oi|ola|bom\s+dia|boa\s+tarde|boa\s+noite|tudo\s+bem|valeu|obrigad[oa])\b/.test(
        normalized
      ) &&
      !HOUSEHOLD_KEYWORDS_REGEX.test(normalized)
    ) {
      return buildPlayfulDeflection(senderName, snapshot);
    }

    const lines = [
      `Oi, ${senderName}! Em ${formatFriendlyMonth(snapshot.referenceMonth)} já tem ${formatCentsToBrl(snapshot.split.totalCents)} (${formatCentsToBrl(snapshot.split.reznoShareCents)} pro Rezno e ${formatCentsToBrl(snapshot.split.asminnShareCents)} pra Asminn).`,
    ];
    if (snapshot.split.missingProviders.length > 0) {
      lines.push(`Ainda faltam: ${snapshot.split.missingProviders.join(', ')}.`);
    }
    return lines.join('\n');
  }

  private buildDeterministicWakeUpBriefing(
    snapshot: HouseContextSnapshot,
    scanReport?: DriveScanReport | null
  ): string {
    const lines: string[] = [WAKE_UP_OPENING_LINE];

    // 1. Drive scan findings (only when new files were found)
    if (
      scanReport &&
      (scanReport.newFilesCount > 0 || scanReport.ingestedItems.length > 0)
    ) {
      if (scanReport.ingestedItems.length > 0) {
        const ingestedNames = scanReport.ingestedItems
          .slice(0, 3)
          .map((item) => item.providerName)
          .join(', ');
        lines.push(`📂 Chegou no Drive: ${ingestedNames}.`);
      } else {
        lines.push(`📂 Achei ${scanReport.newFilesCount} arquivo(s) novo(s) no Drive.`);
      }
    }

    // 2. Missing bills on 1 line
    const monthLabel = formatFriendlyMonth(snapshot.referenceMonth);
    if (snapshot.split.missingProviders.length > 0) {
      lines.push(
        `📌 Faltam em ${monthLabel}: ${snapshot.split.missingProviders.join(', ')}.`
      );
    } else {
      lines.push(`✨ Contas de ${monthLabel} todas por aqui!`);
    }

    // 3. Notable alerts (max 3)
    const notableAnomalies = snapshot.anomalies.filter(
      (a) => a.kind !== 'MISSING_BILL'
    );
    if (notableAnomalies.length > 0) {
      for (const a of notableAnomalies.slice(0, 3)) {
        const icon =
          a.severity === 'alert' ? '🚨' : a.severity === 'warning' ? '⚠️' : 'ℹ️';
        const hint = a.possibleCauseHint ? ` (${a.possibleCauseHint})` : '';
        lines.push(`${icon} ${a.summary}${hint}`);
      }
    } else {
      lines.push('😌 Tudo dentro do normal nos valores.');
    }

    // 4. 50/50 split on 1 line
    lines.push(
      `💸 Racha 50/50: ${formatCentsToBrl(snapshot.split.reznoShareCents)} pro Rezno e ${formatCentsToBrl(snapshot.split.asminnShareCents)} pra Asminn (total ${formatCentsToBrl(snapshot.split.totalCents)}).`
    );

    return lines.join('\n');
  }
}
