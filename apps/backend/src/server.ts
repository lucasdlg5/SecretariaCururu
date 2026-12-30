import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { webhookCallback } from 'grammy';
import type { Bot } from 'grammy';
import {
  type BillCycleRow,
  type BillProviderRow,
  CreateProviderInputSchema,
  type LiveCaptureLogLevel,
  type LiveCaptureLogLine,
  type LiveCaptureRun,
  type LiveCaptureState,
  type TypedSupabaseClient,
  type UpdateBillCycleInput,
  UpdateBillCycleInputSchema,
  UpdateExecutionLogInputSchema,
  UpdateProviderInputSchema,
  UpsertBillCycleInputSchema,
  createSanitizedLogger,
  encryptSecretsMap,
  formatReferenceMonth,
  isMissingColumnError,
  redactObject,
  sanitizeLogText,
  stripOptionalBiCycleFields,
} from '@secretaria/shared';
import type { GitHubActionsTriggerService } from './services/github-trigger.js';
import type { GoogleDriveService } from './services/drive.js';
import type { DriveWatcherService } from './services/drive-watcher.js';
import {
  analyzeHouseAnomalies,
  buildHouseContextSnapshot,
  computeMonthlySplit,
} from './services/house-analyzer.js';
import { CururuAgentService } from './services/cururu-agent.js';
import { resolvePrimaryGroupChatId } from './bot/telegram.js';

const logger = createSanitizedLogger('fastify-server');

const EXCLUDED_LIVE_LOG_STATUSES = new Set([
  'BOT_GROUP_CONFIG',
  'DRIVE_WATCHER_SEEN',
  'DRIVE_WATCHER_INGESTED',
  'DRIVE_WATCHER_UNCLASSIFIED',
  'DRIVE_FALLBACK_BUCKET',
  'DRIVE_SYNC_SUCCESS',
  'DRIVE_SYNC_RETRY_FAILED',
]);

function mapLogStatusToLiveState(status: string): LiveCaptureState {
  const upper = status.toUpperCase();
  if (upper === 'QUEUED') return 'queued';
  if (upper === 'RUNNING' || upper === 'WAITING_CAPTCHA') return 'running';
  if (
    upper === 'SUCCESS' ||
    upper === 'NOT_FOUND_YET' ||
    upper === 'MANUAL_REMINDER_SENT'
  ) {
    return 'completed';
  }
  return 'failed';
}

function inferLogLevel(
  message: string,
  fallbackLevel: LiveCaptureLogLevel
): LiveCaptureLogLevel {
  const lower = message.toLowerCase();
  if (
    message.includes('✗') ||
    lower.includes('erro') ||
    lower.includes('falh') ||
    lower.includes('timeout')
  ) {
    return 'error';
  }
  if (
    message.includes('✓') ||
    lower.includes('conclu') ||
    lower.includes('sucesso') ||
    lower.includes('capturada')
  ) {
    return 'success';
  }
  if (
    lower.includes('aviso') ||
    lower.includes('retry') ||
    lower.includes('backoff') ||
    lower.includes('aguardando')
  ) {
    return 'warn';
  }
  return fallbackLevel;
}

export function parseLiveLogLines(
  rawMessage: string,
  fallbackTimestamp: string,
  defaultLevel: LiveCaptureLogLevel
): LiveCaptureLogLine[] {
  if (!rawMessage.trim()) return [];

  const fallbackTime = fallbackTimestamp.slice(11, 19) || fallbackTimestamp;
  return rawMessage
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const matched = line.match(
        /^\[(\d{2}:\d{2}:\d{2})\]\s*(?:\[([^\]]+)\]\s*)?(.*)$/
      );
      if (matched) {
        const [, timeStr, stepStr, rest] = matched;
        const msg = rest.trim() || line;
        return {
          timestamp: timeStr,
          step: stepStr?.trim() || null,
          message: msg,
          level: inferLogLevel(msg, defaultLevel),
        };
      }
      return {
        timestamp: fallbackTime,
        step: null,
        message: line,
        level: inferLogLevel(line, defaultLevel),
      };
    });
}

function parseStepProgressFromReached(
  stepReached: string | null | undefined,
  logs: LiveCaptureLogLine[],
  totalSteps: number
): { currentStep: number; currentStepLabel: string | null } {
  const stepMatch = (stepReached ?? '').match(/^STEP_(\d+)/i);
  let currentStep = stepMatch ? Number.parseInt(stepMatch[1], 10) : 0;

  if (currentStep === 0) {
    for (let i = logs.length - 1; i >= 0; i--) {
      const ratioMatch = (logs[i].step ?? '').match(/^(\d+)\s*\/\s*(\d+)$/);
      if (ratioMatch) {
        currentStep = Number.parseInt(ratioMatch[1], 10);
        break;
      }
    }
  }

  const lastLog = logs.length > 0 ? logs[logs.length - 1] : null;
  const currentStepLabel =
    lastLog?.message ?? (stepReached ? stepReached.replace(/_/g, ' ') : null);

  return {
    currentStep:
      totalSteps > 0 ? Math.min(currentStep, totalSteps) : currentStep,
    currentStepLabel,
  };
}

export interface ServerDependencies {
  supabase: TypedSupabaseClient;
  githubTrigger: GitHubActionsTriggerService;
  driveService?: GoogleDriveService;
  driveWatcher?: DriveWatcherService;
  cururuAgent?: CururuAgentService;
  telegramBot?: Bot;
  webhookSecret?: string;
}

export async function buildFastifyServer(
  deps: ServerDependencies
): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger as unknown as FastifyBaseLogger,
  });

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  // --------------------------------------------------------------------------
  // 1. Healthcheck Endpoint (Render Free Tier keep-alive / readiness check)
  // --------------------------------------------------------------------------
  app.get('/health', async () => {
    const mem = process.memoryUsage();
    return {
      status: 'ok',
      service: 'secretaria-cururu-backend',
      uptimeSeconds: Math.round(process.uptime()),
      memoryMb: {
        rss: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        heapUsed: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
      },
      timestamp: new Date().toISOString(),
    };
  });

  // --------------------------------------------------------------------------
  // 2. Telegram Webhook Endpoint protected by X-Telegram-Bot-Api-Secret-Token
  // --------------------------------------------------------------------------
  const expectedSecret =
    deps.webhookSecret ?? process.env.TELEGRAM_WEBHOOK_SECRET ?? '';

  if (deps.telegramBot) {
    const handleUpdate = webhookCallback(deps.telegramBot, 'fastify', {
      timeoutMilliseconds: 55_000,
      onTimeout: 'return',
    });

    app.post('/webhooks/telegram', async (request, reply) => {
      const headerToken = request.headers['x-telegram-bot-api-secret-token'];
      if (!expectedSecret || headerToken !== expectedSecret) {
        logger.warn('Tentativa de acesso ao webhook Telegram com secret token inválido');
        return reply.status(401).send({ error: 'Unauthorized Telegram Webhook Secret' });
      }

      return handleUpdate(request, reply);
    });
  } else {
    app.post('/webhooks/telegram', async (request, reply) => {
      const headerToken = request.headers['x-telegram-bot-api-secret-token'];
      if (!expectedSecret || headerToken !== expectedSecret) {
        return reply.status(401).send({ error: 'Unauthorized Telegram Webhook Secret' });
      }
      return reply.status(200).send({ ok: true });
    });
  }

  // --------------------------------------------------------------------------
  // 2.5. Dashboard API: Get Live State (Providers, Cycles, All Historical Cycles for BI, Execution Logs)
  // --------------------------------------------------------------------------
  app.get<{ Querystring: { reference_month?: string } }>(
    '/api/dashboard/state',
    async (request, reply) => {
      const refMonth = request.query.reference_month ?? formatReferenceMonth();

      const [providersRes, cyclesRes, allCyclesRes, logsRes] = await Promise.all([
        deps.supabase
          .from('bill_providers')
          .select(
            'id, name, category, mode, is_active, trigger_day, due_day_default, portal_url, max_retry_days, workflow_steps, fallback_workflow_steps, created_at, updated_at'
          )
          .order('name'),
        deps.supabase
          .from('bill_cycles')
          .select('*')
          .eq('reference_month', refMonth),
        deps.supabase
          .from('bill_cycles')
          .select('*')
          .order('reference_month', { ascending: true })
          .limit(200),
        deps.supabase
          .from('execution_logs')
          .select('*')
          .order('started_at', { ascending: false })
          .limit(50),
      ]);

      const providers = (providersRes.data ?? []).map((p) => ({
        ...p,
        encrypted_secrets: {},
      })) as unknown as BillProviderRow[];
      const cycles = (cyclesRes.data ?? []) as BillCycleRow[];
      const allCycles = (allCyclesRes.data ?? []) as BillCycleRow[];
      const splitSummary = computeMonthlySplit(providers, cycles, refMonth);
      const anomalies = analyzeHouseAnomalies(providers, allCycles, refMonth);

      return reply.status(200).send({
        providers,
        cycles,
        allCycles,
        logs: logsRes.data ?? [],
        splitSummary,
        anomalies,
      });
    }
  );

  // --------------------------------------------------------------------------
  // 3. Dashboard API: Create / Update Bill Provider (Encrypts Secrets with AES-256-GCM)
  // --------------------------------------------------------------------------
  app.post('/api/providers', async (request, reply) => {
    const parsed = CreateProviderInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Validation failed',
        issues: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const encryptedSecrets = input.plain_secrets
      ? encryptSecretsMap(input.plain_secrets)
      : {};

    const { data, error } = await deps.supabase
      .from('bill_providers')
      .insert({
        name: input.name,
        category: input.category,
        mode: input.mode,
        is_active: input.is_active,
        trigger_day: input.trigger_day,
        due_day_default: input.due_day_default,
        portal_url: input.portal_url ?? null,
        max_retry_days: input.max_retry_days,
        workflow_steps: input.workflow_steps,
        fallback_workflow_steps: input.fallback_workflow_steps,
        encrypted_secrets: encryptedSecrets,
      })
      .select(
        'id, name, category, mode, is_active, trigger_day, due_day_default, portal_url, max_retry_days, workflow_steps, fallback_workflow_steps, created_at'
      )
      .single();

    if (error) {
      logger.error({ err: redactObject(error) }, 'Erro ao salvar provedor no Supabase');
      return reply.status(500).send({ error: 'Falha ao cadastrar provedor' });
    }

    return reply.status(201).send({ provider: data });
  });

  // Helper to normalize bill_cycle mutation fields (dates & cleared Drive URLs)
  const normalizeCycleMutationFields = (input: UpdateBillCycleInput) => {
    const normalizedPaidAt =
      typeof input.paid_at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.paid_at)
        ? `${input.paid_at}T12:00:00.000Z`
        : input.paid_at;

    return {
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.amount_cents !== undefined ? { amount_cents: input.amount_cents } : {}),
      ...(input.due_date !== undefined ? { due_date: input.due_date } : {}),
      ...(input.paid_at !== undefined ? { paid_at: normalizedPaidAt } : {}),
      ...(input.invoice_drive_url !== undefined
        ? {
            invoice_drive_url: input.invoice_drive_url,
            invoice_drive_file_id:
              input.invoice_drive_url === null &&
              input.invoice_drive_file_id === undefined
                ? null
                : input.invoice_drive_file_id,
          }
        : input.invoice_drive_file_id !== undefined
          ? { invoice_drive_file_id: input.invoice_drive_file_id }
          : {}),
      ...(input.receipt_drive_url !== undefined
        ? {
            receipt_drive_url: input.receipt_drive_url,
            receipt_drive_file_id:
              input.receipt_drive_url === null &&
              input.receipt_drive_file_id === undefined
                ? null
                : input.receipt_drive_file_id,
          }
        : input.receipt_drive_file_id !== undefined
          ? { receipt_drive_file_id: input.receipt_drive_file_id }
          : {}),
      ...(input.consumption_value !== undefined
        ? { consumption_value: input.consumption_value }
        : {}),
      ...(input.consumption_unit !== undefined
        ? { consumption_unit: input.consumption_unit }
        : {}),
      ...(input.unit_tariff_brl !== undefined
        ? { unit_tariff_brl: input.unit_tariff_brl }
        : {}),
      ...(input.tax_amount_cents !== undefined
        ? { tax_amount_cents: input.tax_amount_cents }
        : {}),
      ...(input.tariff_flag !== undefined ? { tariff_flag: input.tariff_flag } : {}),
      ...(input.billing_days !== undefined ? { billing_days: input.billing_days } : {}),
    };
  };

  // --------------------------------------------------------------------------
  // 3.1. Dashboard API: Upsert / Edit / Delete Bill Cycles (Bills & Receipts)
  // --------------------------------------------------------------------------
  app.post('/api/cycles', async (request, reply) => {
    const parsed = UpsertBillCycleInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Validation failed',
        issues: parsed.error.issues,
      });
    }

    const { provider_id, reference_month, ...rest } = parsed.data;
    const payload = {
      provider_id,
      reference_month,
      ...normalizeCycleMutationFields(rest),
    };

    let { data, error } = await deps.supabase
      .from('bill_cycles')
      .upsert(payload, { onConflict: 'provider_id,reference_month' })
      .select('*')
      .single();

    if (error && isMissingColumnError(error)) {
      logger.warn(
        'Colunas opcionais de BI ausentes em bill_cycles; reexecutando upsert sem campos de BI.'
      );
      const fallbackPayload = stripOptionalBiCycleFields(payload);
      const retry = await deps.supabase
        .from('bill_cycles')
        .upsert(fallbackPayload as typeof payload, {
          onConflict: 'provider_id,reference_month',
        })
        .select('*')
        .single();
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      logger.error({ err: redactObject(error) }, 'Erro ao salvar ciclo no Supabase');
      return reply.status(500).send({ error: 'Falha ao salvar registro da conta' });
    }

    return reply.status(200).send({ cycle: data });
  });

  app.put<{ Params: { id: string } }>('/api/cycles/:id', async (request, reply) => {
    const parsed = UpdateBillCycleInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Validation failed',
        issues: parsed.error.issues,
      });
    }

    const updates = normalizeCycleMutationFields(parsed.data);
    let { data, error } = await deps.supabase
      .from('bill_cycles')
      .update(updates)
      .eq('id', request.params.id)
      .select('*')
      .maybeSingle();

    if (error && isMissingColumnError(error)) {
      logger.warn(
        'Colunas opcionais de BI ausentes em bill_cycles; reexecutando update sem campos de BI.'
      );
      const fallbackUpdates = stripOptionalBiCycleFields(updates);
      const retry = await deps.supabase
        .from('bill_cycles')
        .update(fallbackUpdates as typeof updates)
        .eq('id', request.params.id)
        .select('*')
        .maybeSingle();
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      logger.error({ err: redactObject(error) }, 'Erro ao atualizar ciclo no Supabase');
      return reply.status(500).send({ error: 'Falha ao atualizar registro da conta' });
    }
    if (!data) {
      return reply.status(404).send({ error: 'Registro de conta não encontrado' });
    }

    return reply.status(200).send({ cycle: data });
  });

  app.delete<{ Params: { id: string } }>('/api/cycles/:id', async (request, reply) => {
    const { data, error } = await deps.supabase
      .from('bill_cycles')
      .delete()
      .eq('id', request.params.id)
      .select('id')
      .maybeSingle();

    if (error) {
      logger.error({ err: redactObject(error) }, 'Erro ao excluir ciclo no Supabase');
      return reply.status(500).send({ error: 'Falha ao excluir registro da conta' });
    }
    if (!data) {
      return reply.status(404).send({ error: 'Registro de conta não encontrado' });
    }

    return reply.status(200).send({ deletedId: data.id });
  });

  // --------------------------------------------------------------------------
  // 3.2. Dashboard API: Edit / Delete Bill Providers
  // --------------------------------------------------------------------------
  app.put<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    const parsed = UpdateProviderInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Validation failed',
        issues: parsed.error.issues,
      });
    }

    const { data, error } = await deps.supabase
      .from('bill_providers')
      .update(parsed.data)
      .eq('id', request.params.id)
      .select(
        'id, name, category, mode, is_active, trigger_day, due_day_default, portal_url, max_retry_days, workflow_steps, fallback_workflow_steps, created_at, updated_at'
      )
      .maybeSingle();

    if (error) {
      logger.error({ err: redactObject(error) }, 'Erro ao atualizar provedor no Supabase');
      return reply.status(500).send({ error: 'Falha ao atualizar provedor' });
    }
    if (!data) {
      return reply.status(404).send({ error: 'Provedor não encontrado' });
    }

    return reply.status(200).send({
      provider: {
        ...data,
        encrypted_secrets: {},
      },
    });
  });

  app.delete<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    const { data, error } = await deps.supabase
      .from('bill_providers')
      .delete()
      .eq('id', request.params.id)
      .select('id')
      .maybeSingle();

    if (error) {
      logger.error({ err: redactObject(error) }, 'Erro ao excluir provedor no Supabase');
      return reply.status(500).send({ error: 'Falha ao excluir provedor' });
    }
    if (!data) {
      return reply.status(404).send({ error: 'Provedor não encontrado' });
    }

    return reply.status(200).send({ deletedId: data.id });
  });

  // --------------------------------------------------------------------------
  // 3.3. Dashboard API: Edit / Delete Execution Logs
  // --------------------------------------------------------------------------
  app.put<{ Params: { id: string } }>('/api/logs/:id', async (request, reply) => {
    const parsed = UpdateExecutionLogInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Validation failed',
        issues: parsed.error.issues,
      });
    }

    const updates = {
      ...parsed.data,
      ...(parsed.data.sanitized_message !== undefined
        ? { sanitized_message: sanitizeLogText(parsed.data.sanitized_message) }
        : {}),
    };

    const { data, error } = await deps.supabase
      .from('execution_logs')
      .update(updates)
      .eq('id', request.params.id)
      .select('*')
      .maybeSingle();

    if (error) {
      logger.error({ err: redactObject(error) }, 'Erro ao atualizar log no Supabase');
      return reply.status(500).send({ error: 'Falha ao atualizar log' });
    }
    if (!data) {
      return reply.status(404).send({ error: 'Log não encontrado' });
    }

    return reply.status(200).send({ log: data });
  });

  app.delete<{ Params: { id: string } }>('/api/logs/:id', async (request, reply) => {
    const { data, error } = await deps.supabase
      .from('execution_logs')
      .delete()
      .eq('id', request.params.id)
      .select('id')
      .maybeSingle();

    if (error) {
      logger.error({ err: redactObject(error) }, 'Erro ao excluir log no Supabase');
      return reply.status(500).send({ error: 'Falha ao excluir log' });
    }
    if (!data) {
      return reply.status(404).send({ error: 'Log não encontrado' });
    }

    return reply.status(200).send({ deletedId: data.id });
  });

  // --------------------------------------------------------------------------
  // 4. Dashboard API: Trigger GitHub Actions Worker ("Executar Agora")
  // --------------------------------------------------------------------------
  app.post<{
    Body: { provider_id?: string; provider_name?: string; reference_month?: string };
  }>('/api/workflows/trigger', async (request, reply) => {
    const body = request.body ?? {};
    const referenceMonth = body.reference_month ?? formatReferenceMonth();

    try {
      const result = await deps.githubTrigger.dispatchReconcileWorkflow({
        providerId: body.provider_id,
        providerName: body.provider_name,
        referenceMonth,
        forceRun: true,
      });

      let logId: string | null = null;
      try {
        let resolvedProviderId = body.provider_id ?? null;
        if (!resolvedProviderId && body.provider_name) {
          const { data: prov } = await deps.supabase
            .from('bill_providers')
            .select('id')
            .ilike('name', `%${body.provider_name}%`)
            .limit(1)
            .maybeSingle();
          resolvedProviderId = prov?.id ?? null;
        }
        if (!resolvedProviderId) {
          const { data: firstProv } = await deps.supabase
            .from('bill_providers')
            .select('id')
            .order('name')
            .limit(1)
            .maybeSingle();
          resolvedProviderId = firstProv?.id ?? null;
        }

        if (resolvedProviderId) {
          const nowIso = new Date().toISOString();
          const hhmmss = nowIso.slice(11, 19);
          const targetLabel = body.provider_name ?? 'Todas as contas ativas';
          const { data: logRow } = await deps.supabase
            .from('execution_logs')
            .insert({
              cycle_id: null,
              provider_id: resolvedProviderId,
              started_at: nowIso,
              finished_at: null,
              status: 'QUEUED',
              step_reached: 'GITHUB_ACTIONS_QUEUED',
              sanitized_message: `[${hhmmss}] [0/0] Captura enfileirada no GitHub Actions para ${targetLabel} (${referenceMonth}).`,
              error_code: null,
            })
            .select('id')
            .single();
          logId = logRow?.id ?? null;
        }
      } catch (logErr) {
        logger.warn(
          { err: redactObject(logErr) },
          'Falha não-fatal ao registrar log QUEUED de captura ao vivo'
        );
      }

      return reply.status(202).send({
        message: 'Workflow acionado com sucesso no GitHub Actions',
        logId,
        runState: 'queued' as LiveCaptureState,
        ...result,
      });
    } catch (err) {
      logger.error({ err: redactObject(err) }, 'Erro ao acionar GitHub Actions');
      return reply.status(500).send({
        error: 'Não foi possível acionar o workflow no GitHub Actions.',
      });
    }
  });

  // --------------------------------------------------------------------------
  // 4.1. Dashboard API: Live Capture Status (execution_logs + GitHub Actions)
  // --------------------------------------------------------------------------
  app.get('/api/workflows/live', async (_request, reply) => {
    const cutoffIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const [providersRes, activeLogsRes, recentLogsRes, ghRuns] = await Promise.all([
      deps.supabase
        .from('bill_providers')
        .select('id, name, workflow_steps')
        .order('name'),
      deps.supabase
        .from('execution_logs')
        .select('*')
        .in('status', ['QUEUED', 'RUNNING', 'WAITING_CAPTCHA'])
        .order('started_at', { ascending: false })
        .limit(20),
      deps.supabase
        .from('execution_logs')
        .select('*')
        .gte('started_at', cutoffIso)
        .order('started_at', { ascending: false })
        .limit(40),
      typeof deps.githubTrigger.listRecentWorkflowRuns === 'function'
        ? deps.githubTrigger.listRecentWorkflowRuns(10).catch(() => [])
        : Promise.resolve([]),
    ]);

    const providerMap = new Map<string, { name: string; totalSteps: number }>();
    for (const p of providersRes.data ?? []) {
      const stepsLen = Array.isArray(p.workflow_steps) ? p.workflow_steps.length : 0;
      providerMap.set(p.id, { name: p.name, totalSteps: stepsLen });
    }

    const latestByProvider = new Map<string, (typeof recentLogsRes.data extends Array<infer T> | null ? T : never)>();
    const combinedLogs = [...(activeLogsRes.data ?? []), ...(recentLogsRes.data ?? [])];
    combinedLogs.sort((a, b) => b.started_at.localeCompare(a.started_at));

    for (const row of combinedLogs) {
      if (EXCLUDED_LIVE_LOG_STATUSES.has(row.status.toUpperCase())) continue;
      if (!latestByProvider.has(row.provider_id)) {
        latestByProvider.set(row.provider_id, row);
      }
    }

    const activeGhRun =
      ghRuns.find((r) => r.status === 'in_progress' || r.status === 'queued') ?? null;
    const latestGhRun = activeGhRun ?? ghRuns[0] ?? null;

    const runs: LiveCaptureRun[] = [];
    for (const [providerId, row] of latestByProvider.entries()) {
      const meta = providerMap.get(providerId) ?? {
        name: providerId,
        totalSteps: 0,
      };
      const state = mapLogStatusToLiveState(row.status);
      const defaultLevel: LiveCaptureLogLevel =
        state === 'failed'
          ? 'error'
          : state === 'completed'
            ? 'success'
            : state === 'queued'
              ? 'warn'
              : 'info';
      const parsedLogs = parseLiveLogLines(
        row.sanitized_message,
        row.started_at,
        defaultLevel
      );
      const { currentStep, currentStepLabel } = parseStepProgressFromReached(
        row.step_reached,
        parsedLogs,
        meta.totalSteps
      );

      const refMonthMatch = row.sanitized_message.match(/\b(20\d{2}-(?:0[1-9]|1[0-2]))\b/);
      const matchedGh =
        state === 'queued' || state === 'running' ? activeGhRun : latestGhRun;

      const ghStepInfo =
        state === 'running' && matchedGh?.jobs?.[0]?.steps
          ? matchedGh.jobs[0].steps.find((s) => s.status === 'in_progress')
          : undefined;

      runs.push({
        providerId,
        providerName: meta.name,
        referenceMonth: refMonthMatch?.[1] ?? formatReferenceMonth(),
        state,
        currentStep,
        totalSteps: meta.totalSteps,
        currentStepLabel: currentStepLabel ?? ghStepInfo?.name ?? null,
        logId: row.id,
        githubRunId: matchedGh?.runId ?? null,
        githubRunUrl: matchedGh?.htmlUrl ?? null,
        startedAt: row.started_at,
        updatedAt: row.finished_at ?? row.started_at,
        logs: parsedLogs,
      });
    }

    const activeCount = runs.filter(
      (r) => r.state === 'queued' || r.state === 'running'
    ).length;

    return reply.status(200).send({
      runs,
      activeCount,
      polledAt: new Date().toISOString(),
    });
  });

  // --------------------------------------------------------------------------
  // 4.2. Assistant Wake-Up Endpoint (Weekly Cron & On-Demand Drive Scan + Briefing)
  // --------------------------------------------------------------------------
  app.post<{
    Body?: {
      reference_month?: string;
      reference_months?: string[];
      organize_loose_files?: boolean;
      dry_run?: boolean;
    };
  }>('/api/assistant/wake-up', async (request, reply) => {
    const requiredWakeSecret = process.env.ASSISTANT_WAKEUP_SECRET ?? '';
    const allowedSecrets = [requiredWakeSecret, expectedSecret].filter(Boolean);
    if (allowedSecrets.length > 0) {
      const provided = request.headers['x-cururu-secret'];
      if (typeof provided !== 'string' || !allowedSecrets.includes(provided)) {
        logger.warn('Tentativa não autorizada de acionar /api/assistant/wake-up');
        return reply.status(401).send({ error: 'Unauthorized wake-up secret' });
      }
    }

    const body = request.body ?? {};
    const agent = deps.cururuAgent ?? new CururuAgentService();

    try {
      const scanReport = deps.driveWatcher
        ? await deps.driveWatcher.scanForNewFiles({
            referenceMonths: body.reference_months,
            organizeLooseFiles: body.organize_loose_files ?? true,
          })
        : null;

      const snapshot = await buildHouseContextSnapshot(
        deps.supabase,
        body.reference_month
      );
      const message = await agent.generateWakeUpBriefing({
        snapshot,
        scanReport,
      });

      let chatId: string | null = null;
      let sentToTelegram = false;
      if (!body.dry_run && deps.telegramBot) {
        chatId = await resolvePrimaryGroupChatId(deps.supabase);
        if (chatId) {
          await deps.telegramBot.api.sendMessage(chatId, message);
          sentToTelegram = true;
        } else {
          logger.warn(
            'Nenhum Chat ID de grupo configurado/detectado para enviar briefing semanal da Cururu.'
          );
        }
      }

      return reply.status(200).send({
        ok: true,
        chatId,
        sentToTelegram,
        scanReport,
        split: snapshot.split,
        anomalies: snapshot.anomalies,
        message,
      });
    } catch (err) {
      logger.error(
        { err: redactObject(err) },
        'Erro ao executar rotina de acordar da Secretaria Cururu'
      );
      return reply.status(500).send({
        error: 'Falha ao executar rotina de acordar da assistente.',
      });
    }
  });

  // --------------------------------------------------------------------------
  // 5. Storage Reconciliation Endpoint: Supabase Bucket -> Google Drive (6h Sync)
  // --------------------------------------------------------------------------
  app.post<{
    Body?: { reference_month?: string };
  }>('/api/storage/reconcile', async (request, reply) => {
    if (!deps.driveService) {
      return reply.status(503).send({
        error: 'Serviço GoogleDriveService não disponível.',
      });
    }

    const referenceMonth = request.body?.reference_month;
    try {
      const summary = await deps.driveService.reconcileBucketToGoogleDrive({
        referenceMonth,
      });
      return reply.status(200).send({
        message:
          'Conciliação de Storage (Supabase Bucket -> Google Drive) executada com sucesso.',
        summary,
      });
    } catch (err) {
      logger.error(
        { err: redactObject(err) },
        'Erro ao executar conciliação de storage Supabase Bucket -> Google Drive'
      );
      return reply.status(500).send({
        error: 'Falha ao executar conciliação do Supabase Bucket para o Google Drive.',
      });
    }
  });

  return app;
}
