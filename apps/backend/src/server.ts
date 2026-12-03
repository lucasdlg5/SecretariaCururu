import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { webhookCallback } from 'grammy';
import type { Bot } from 'grammy';
import {
  CreateProviderInputSchema,
  type TypedSupabaseClient,
  type UpdateBillCycleInput,
  UpdateBillCycleInputSchema,
  UpdateExecutionLogInputSchema,
  UpdateProviderInputSchema,
  UpsertBillCycleInputSchema,
  createSanitizedLogger,
  encryptSecretsMap,
  formatReferenceMonth,
  redactObject,
  sanitizeLogText,
} from '@secretaria/shared';
import type { GitHubActionsTriggerService } from './services/github-trigger.js';
import type { GoogleDriveService } from './services/drive.js';

const logger = createSanitizedLogger('fastify-server');

export interface ServerDependencies {
  supabase: TypedSupabaseClient;
  githubTrigger: GitHubActionsTriggerService;
  driveService?: GoogleDriveService;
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

      return reply.status(200).send({
        providers: (providersRes.data ?? []).map((p) => ({
          ...p,
          encrypted_secrets: {},
        })),
        cycles: cyclesRes.data ?? [],
        allCycles: allCyclesRes.data ?? [],
        logs: logsRes.data ?? [],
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

    const { data, error } = await deps.supabase
      .from('bill_cycles')
      .upsert(payload, { onConflict: 'provider_id,reference_month' })
      .select('*')
      .single();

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
    const { data, error } = await deps.supabase
      .from('bill_cycles')
      .update(updates)
      .eq('id', request.params.id)
      .select('*')
      .maybeSingle();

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

      return reply.status(202).send({
        message: 'Workflow acionado com sucesso no GitHub Actions',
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
