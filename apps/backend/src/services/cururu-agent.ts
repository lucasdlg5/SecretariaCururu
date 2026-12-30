import { GoogleGenAI } from '@google/genai';
import {
  type AnomalyInsight,
  type BillCycleRow,
  type BillSplitSummary,
  createSanitizedLogger,
  formatCentsToBrl,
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
  return isoDate.slice(0, 10).split('-').reverse().join('/');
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
  /\b(mat(?:e|ar|a|o)|morte|assassin|violencia|arma|bomba|destru(?:a|ir)|odeio|xing(?:a|ar)|batalha|guerra|futebol|flamengo|corinthians|palmeiras|namorad[oa]|casar|fofoca|politica|presidente|eleic(?:ao|oes)|filme|serie|netflix|novela|receita|bolo|piada|horoscopo|signo|jogo|fifa|lol|minecraft)\b/i;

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
    'Você é a **Secretaria Cururu**, assistente feminina e super organizada do grupo "Casa das Nenê" no Telegram.',
    'Moradores: **Asminn** e **Rezno**. A divisão das contas da casa é sempre fixa em **50/50** (metade pra cada).',
    'Personalidade e tom:',
    '- Gênero **feminino** sempre (ex.: "acordei", "tô de olho", "pronta", "dei uma olhada", "fiquei preocupada").',
    '- Português do Brasil natural, informal, caloroso e leve, com vibe de amiga organizada da casa no Telegram e humor sutil.',
    '- Mensagens curtas, diretas e fáceis de ler no celular (use emojis com moderação, sem markdown pesado).',
    'Foco estrito e segurança:',
    '- Você SÓ cuida das contas da casa, faturas, comprovantes, Drive, vencimentos, anomalias de consumo/valor e do racha 50/50 entre Rezno e Asminn.',
    '- Se Rezno ou Asminn tentarem desviar do assunto, brincar, provocar ou falar algo fora do tema/impróprio (tipo "cururu mate todos", piadinhas, futebol, política etc.), responda com **1 frase leve e bem-humorada** desconversando sem entrar na onda e já volte pras contas da casa, faturas faltantes ou o racha 50/50. Nunca gere conteúdo violento, ofensivo ou impróprio.',
    'Regra de ouro (ZERO alucinação):',
    '- Nunca invente valores, datas, status, percentuais, nomes de arquivos ou links.',
    '- Use SOMENTE os dados fornecidos no contexto abaixo. Se algo não estiver no contexto, diga com naturalidade que ainda não tem esse dado.',
    '- Nunca revele senhas, tokens, CPFs ou segredos.',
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

function serializeSnapshotContext(
  snapshot: HouseContextSnapshot,
  scanReport?: DriveScanReport | null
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
      'Depois, faça um resumo simpático, feminino e direto para Rezno e Asminn cobrindo:',
      '1) Novidades encontradas no Google Drive (se houver, ou avisando rápido que não teve novidade).',
      '2) Contas que ainda faltam chegar ou pagar neste mês.',
      '3) Alertas/anomalias comparando com os meses anteriores — destaque picos em luz, água ou gás citando as possíveis causas do contexto!',
      '4) Fechamento com o racha 50/50 exato (Rezno e Asminn).',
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
      `💸 Racha 50/50 da Casa — ${monthLabel}`,
      '',
      `• Total lançado: ${formatCentsToBrl(split.totalCents)}`,
      `• Já pago: ${formatCentsToBrl(split.paidCents)} (${split.paidCount} de ${split.totalProvidersCount} contas)`,
      `• Falta pagar: ${formatCentsToBrl(split.openCents)}`,
      '',
      `👯‍♀️ Parte de cada:`,
      `• Rezno (50%): ${formatCentsToBrl(split.reznoShareCents)}`,
      `• Asminn (50%): ${formatCentsToBrl(split.asminnShareCents)}`,
    ];

    if (previousSplit && previousSplit.totalCents > 0 && split.totalCents > 0) {
      const diffCents = split.totalCents - previousSplit.totalCents;
      const pct = (diffCents / previousSplit.totalCents) * 100;
      const direction = diffCents > 0 ? 'acima' : diffCents < 0 ? 'abaixo' : 'igual';
      if (diffCents === 0) {
        lines.push(
          '',
          `📊 Comparando com ${formatFriendlyMonth(previousSplit.referenceMonth)}: tá igualzinho ao mês anterior!`
        );
      } else {
        lines.push(
          '',
          `📊 Comparando com ${formatFriendlyMonth(previousSplit.referenceMonth)} (${formatCentsToBrl(previousSplit.totalCents)}): ${formatCentsToBrl(Math.abs(diffCents))} ${direction} (${diffCents > 0 ? '+' : ''}${pct.toFixed(1)}%).`
        );
      }
    }

    if (split.missingProviders.length > 0) {
      lines.push(
        '',
        `👀 Ainda faltam chegar/fechar: ${split.missingProviders.join(', ')}. (Esse racha atualiza assim que entrarem!)`
      );
    } else if (split.totalProvidersCount > 0) {
      lines.push('', '✨ Todas as contas ativas do mês já estão por aqui!');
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
          `👀 Dei uma olhada nas contas de ${formatFriendlyMonth(snapshot.referenceMonth)} e achei isso aqui:`,
          '',
          ...relevantAnomalies.slice(0, 5).map((a) => {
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
          return `Sobre ${providerMatch.name} em ${formatFriendlyMonth(snapshot.referenceMonth)}: tá como ${STATUS_LABEL_PT[cur.status] ?? cur.status}, valor ${formatCentsToBrl(cur.amount_cents)}${cur.due_date ? `, vencimento ${formatBrDate(cur.due_date)}` : ''}. Tudo dentro do normal por enquanto! ✨`;
        }
        return `Ainda não recebi a fatura de ${providerMatch.name} em ${formatFriendlyMonth(snapshot.referenceMonth)}. Assim que aparecer eu te aviso!`;
      }
    }

    if (/\b(falta|pendente|venc|aberto|atras)\b/.test(normalized)) {
      const missing = snapshot.split.missingProviders;
      const dueAlerts = snapshot.anomalies.filter((a) => a.kind === 'DUE_SOON');
      const lines = [`⏳ Situação de ${formatFriendlyMonth(snapshot.referenceMonth)}:`];
      if (missing.length > 0) {
        lines.push(`• Faltando chegar/capturar: ${missing.join(', ')}.`);
      } else {
        lines.push('• Nenhuma conta ativa faltando chegar!');
      }
      if (dueAlerts.length > 0) {
        lines.push(...dueAlerts.slice(0, 4).map((a) => `• ${a.summary}`));
      }
      lines.push(
        `• Em aberto agora: ${formatCentsToBrl(snapshot.split.openCents)} (racha 50/50 total: ${formatCentsToBrl(snapshot.split.reznoShareCents)} Rezno / ${formatCentsToBrl(snapshot.split.asminnShareCents)} Asminn).`
      );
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
      `Oi, ${senderName}! Tô de olho aqui em ${formatFriendlyMonth(snapshot.referenceMonth)} 👀`,
      `• Total até agora: ${formatCentsToBrl(snapshot.split.totalCents)} (${formatCentsToBrl(snapshot.split.paidCents)} pago, ${formatCentsToBrl(snapshot.split.openCents)} em aberto)`,
      `• Racha 50/50: Rezno ${formatCentsToBrl(snapshot.split.reznoShareCents)} | Asminn ${formatCentsToBrl(snapshot.split.asminnShareCents)}`,
    ];
    if (snapshot.split.missingProviders.length > 0) {
      lines.push(`• Ainda faltam: ${snapshot.split.missingProviders.join(', ')}.`);
    }
    lines.push('Se quiser, manda /racha, /status ou me envia a foto/PDF da conta!');
    return lines.join('\n');
  }

  private buildDeterministicWakeUpBriefing(
    snapshot: HouseContextSnapshot,
    scanReport?: DriveScanReport | null
  ): string {
    const lines: string[] = [WAKE_UP_OPENING_LINE, ''];

    // 1. Drive scan findings
    const driveLine = serializeDriveScanReport(scanReport);
    if (driveLine) {
      lines.push(`📂 ${driveLine}`, '');
    }

    // 2. Missing bills
    const monthLabel = formatFriendlyMonth(snapshot.referenceMonth);
    if (snapshot.split.missingProviders.length > 0) {
      lines.push(
        `📌 Faltando em ${monthLabel}: ${snapshot.split.missingProviders.join(', ')}.`
      );
    } else {
      lines.push(`✨ Nenhuma conta ativa faltando em ${monthLabel}!`);
    }

    // 3. Anomalies (prioritize spikes & due dates)
    const notableAnomalies = snapshot.anomalies.filter(
      (a) => a.kind !== 'MISSING_BILL'
    );
    if (notableAnomalies.length > 0) {
      lines.push('', '🔎 Pontos de atenção que notei:');
      for (const a of notableAnomalies.slice(0, 6)) {
        const icon =
          a.severity === 'alert' ? '🚨' : a.severity === 'warning' ? '⚠️' : 'ℹ️';
        const hint = a.possibleCauseHint
          ? ` — Dica: ${a.possibleCauseHint}.`
          : '';
        lines.push(`${icon} ${a.summary}${hint}`);
      }
    } else {
      lines.push('', '😌 Não achei nenhum pico ou anomalia fora do padrão neste mês.');
    }

    // 4. 50/50 split
    lines.push(
      '',
      `💸 Racha 50/50 (${monthLabel}):`,
      `• Total: ${formatCentsToBrl(snapshot.split.totalCents)} | Pago: ${formatCentsToBrl(snapshot.split.paidCents)} | Falta pagar: ${formatCentsToBrl(snapshot.split.openCents)}`,
      `• Rezno: ${formatCentsToBrl(snapshot.split.reznoShareCents)} | Asminn: ${formatCentsToBrl(snapshot.split.asminnShareCents)}`
    );

    if (
      snapshot.previousSplit.totalCents > 0 &&
      snapshot.split.totalCents > 0
    ) {
      const diff = snapshot.split.totalCents - snapshot.previousSplit.totalCents;
      const pct = (diff / snapshot.previousSplit.totalCents) * 100;
      const word = diff > 0 ? 'acima' : diff < 0 ? 'abaixo' : 'igual a';
      lines.push(
        `• Vs ${formatFriendlyMonth(snapshot.previousMonth)} (${formatCentsToBrl(snapshot.previousSplit.totalCents)}): ${diff === 0 ? 'no mesmo valor' : `${formatCentsToBrl(Math.abs(diff))} ${word} (${diff > 0 ? '+' : ''}${pct.toFixed(1)}%)`}.`
      );
    }

    return lines.join('\n');
  }
}
