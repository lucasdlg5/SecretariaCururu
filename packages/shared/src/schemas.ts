import { z } from 'zod';

// ============================================================================
// 1. Enums & Core Domain Schemas
// ============================================================================
export const BillCategorySchema = z.enum([
  'LUZ',
  'AGUA',
  'INTERNET',
  'GAS',
  'CONDOMINIO',
  'ALUGUEL',
  'OUTROS',
]);
export type BillCategory = z.infer<typeof BillCategorySchema>;

export const ProviderModeSchema = z.enum([
  'WEB_AUTOMATION',
  'MANUAL_REMINDER',
  'EMAIL_WATCH',
]);
export type ProviderMode = z.infer<typeof ProviderModeSchema>;

export const CycleStatusSchema = z.enum([
  'PENDING',
  'RUNNING',
  'WAITING_CAPTCHA',
  'NOT_FOUND_YET',
  'PDF_CAPTURED',
  'PAID_RECONCILED',
  'MANUAL_REQUIRED',
  'PROVIDER_DOWN',
]);
export type CycleStatus = z.infer<typeof CycleStatusSchema>;

export const CaptchaStatusSchema = z.enum(['PENDING', 'SOLVED', 'EXPIRED']);
export type CaptchaStatus = z.infer<typeof CaptchaStatusSchema>;

export const DriveFolderLayoutSchema = z.enum([
  'BY_MONTH',
  'BY_TYPE',
  'CONTAS_MENSAIS',
]);
export type DriveFolderLayout = z.infer<typeof DriveFolderLayoutSchema>;

// ============================================================================
// 2. Declarative Playwright Workflow Step Schemas (JSONB validation)
// ============================================================================
export const GotoStepSchema = z.object({
  action: z.literal('goto'),
  url: z.string().url('URL inválida no passo goto'),
  timeoutMs: z.number().int().min(500).max(60000).optional(),
  description: z.string().optional(),
});

export const FillSecretStepSchema = z.object({
  action: z.literal('fill_secret'),
  selector: z.string().min(1, 'Seletor obrigatório em fill_secret'),
  fallbackSelectors: z.array(z.string().min(1)).optional(),
  secretKey: z
    .string()
    .min(1, 'Chave de secret obrigatória')
    .regex(/^[A-Z0-9_]+$/, 'secretKey deve estar em UPPER_SNAKE_CASE'),
  timeoutMs: z.number().int().min(500).max(60000).optional(),
  description: z.string().optional(),
});

export const ClickStepSchema = z.object({
  action: z.literal('click'),
  selector: z.string().min(1, 'Seletor obrigatório em click'),
  fallbackSelectors: z.array(z.string().min(1)).optional(),
  textFallback: z.string().optional(),
  timeoutMs: z.number().int().min(500).max(60000).optional(),
  description: z.string().optional(),
});

export const DismissOptionalModalStepSchema = z.object({
  action: z.literal('dismiss_optional_modal'),
  selector: z.string().min(1, 'Seletor obrigatório em dismiss_optional_modal'),
  fallbackSelectors: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().min(500).max(30000).default(4000),
  description: z.string().optional(),
});

export const WaitForStepSchema = z.object({
  action: z.literal('wait_for'),
  selector: z.string().min(1, 'Seletor obrigatório em wait_for'),
  fallbackSelectors: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().min(500).max(60000).default(15000),
  description: z.string().optional(),
});

export const CaptchaHitlStepSchema = z.object({
  action: z.literal('captcha_hitl'),
  imageSelector: z.string().min(1, 'imageSelector obrigatório em captcha_hitl'),
  inputSelector: z.string().min(1, 'inputSelector obrigatório em captcha_hitl'),
  fallbackSelectors: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().min(500).max(300000).optional(),
  mode: z.enum(['IMAGE_OR_MANUAL_LINK']).default('IMAGE_OR_MANUAL_LINK'),
  description: z.string().optional(),
});

export const DownloadPdfStepSchema = z.object({
  action: z.literal('download_pdf'),
  triggerSelector: z.string().min(1, 'triggerSelector obrigatório em download_pdf'),
  fallbackSelectors: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().min(500).max(60000).optional(),
  description: z.string().optional(),
});

export const ExtractValueStepSchema = z.object({
  action: z.literal('extract_value'),
  selector: z.string().min(1, 'Seletor obrigatório em extract_value'),
  fallbackSelectors: z.array(z.string().min(1)).optional(),
  regex: z.string().default('R\\$\\s*([\\d\\.,]+)'),
  timeoutMs: z.number().int().min(500).max(60000).optional(),
  description: z.string().optional(),
});

export const WorkflowStepSchema = z.discriminatedUnion('action', [
  GotoStepSchema,
  FillSecretStepSchema,
  ClickStepSchema,
  DismissOptionalModalStepSchema,
  WaitForStepSchema,
  CaptchaHitlStepSchema,
  DownloadPdfStepSchema,
  ExtractValueStepSchema,
]);

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowStepsArraySchema = z.array(WorkflowStepSchema);

// ============================================================================
// 3. Encrypted Secrets Schema (AES-256-GCM Payload)
// ============================================================================
export const EncryptedPayloadSchema = z.object({
  ciphertext: z.string().min(1),
  iv: z.string().min(1),
  authTag: z.string().min(1),
});
export type EncryptedPayload = z.infer<typeof EncryptedPayloadSchema>;

export const EncryptedSecretsMapSchema = z.record(
  z.string().regex(/^[A-Z0-9_]+$/),
  EncryptedPayloadSchema
);
export type EncryptedSecretsMap = z.infer<typeof EncryptedSecretsMapSchema>;

// ============================================================================
// 4. Provider Creation / Update Wizard Schema
// ============================================================================
export const CreateProviderInputSchema = z
  .object({
    name: z.string().min(2, 'Nome deve ter pelo menos 2 caracteres').max(80),
    category: BillCategorySchema,
    mode: ProviderModeSchema,
    is_active: z.boolean().default(true),
    trigger_day: z.number().int().min(1).max(31),
    due_day_default: z.number().int().min(1).max(31),
    portal_url: z.string().url('URL do portal inválida').nullable().optional(),
    max_retry_days: z.number().int().min(1).max(15).default(3),
    workflow_steps: WorkflowStepsArraySchema.default([]),
    fallback_workflow_steps: WorkflowStepsArraySchema.default([]),
    plain_secrets: z.record(z.string().regex(/^[A-Z0-9_]+$/), z.string().min(1)).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.mode === 'WEB_AUTOMATION' && data.workflow_steps.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['workflow_steps'],
        message: 'Provedores com automação web devem ter pelo menos 1 passo de workflow.',
      });
    }
  });

export type CreateProviderInput = z.infer<typeof CreateProviderInputSchema>;

// ============================================================================
// 5. Manual Dashboard Edit / Delete Schemas (Cycles, Providers, Audit Logs)
// ============================================================================
export const UpdateBillCycleInputSchema = z.object({
  status: CycleStatusSchema.optional(),
  amount_cents: z.number().int().min(0).nullable().optional(),
  due_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Data de vencimento deve estar no formato YYYY-MM-DD')
    .nullable()
    .optional(),
  paid_at: z.string().min(10).nullable().optional(),
  invoice_drive_url: z.string().url('URL da fatura inválida').nullable().optional(),
  invoice_drive_file_id: z.string().nullable().optional(),
  receipt_drive_url: z.string().url('URL do comprovante inválida').nullable().optional(),
  receipt_drive_file_id: z.string().nullable().optional(),
  consumption_value: z.number().min(0).nullable().optional(),
  consumption_unit: z.string().max(24).nullable().optional(),
  unit_tariff_brl: z.number().min(0).nullable().optional(),
  tax_amount_cents: z.number().int().min(0).nullable().optional(),
  tariff_flag: z.string().max(40).nullable().optional(),
  billing_days: z.number().int().min(0).max(366).nullable().optional(),
});
export type UpdateBillCycleInput = z.infer<typeof UpdateBillCycleInputSchema>;

export const UpsertBillCycleInputSchema = UpdateBillCycleInputSchema.extend({
  provider_id: z.string().min(1, 'provider_id obrigatório'),
  reference_month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mês de referência deve estar no formato YYYY-MM'),
});
export type UpsertBillCycleInput = z.infer<typeof UpsertBillCycleInputSchema>;

export const UpdateProviderInputSchema = z.object({
  name: z.string().min(2, 'Nome deve ter pelo menos 2 caracteres').max(80).optional(),
  category: BillCategorySchema.optional(),
  mode: ProviderModeSchema.optional(),
  is_active: z.boolean().optional(),
  trigger_day: z.number().int().min(1).max(31).optional(),
  due_day_default: z.number().int().min(1).max(31).optional(),
  portal_url: z.string().url('URL do portal inválida').nullable().optional(),
  max_retry_days: z.number().int().min(1).max(15).optional(),
});
export type UpdateProviderInput = z.infer<typeof UpdateProviderInputSchema>;

export const UpdateExecutionLogInputSchema = z.object({
  status: z.string().min(1).max(60).optional(),
  step_reached: z.string().max(120).nullable().optional(),
  sanitized_message: z.string().min(1).max(2000).optional(),
  error_code: z.string().max(80).nullable().optional(),
});
export type UpdateExecutionLogInput = z.infer<typeof UpdateExecutionLogInputSchema>;

// ============================================================================
// 6. Live Capture Streaming/Polling & Assistant Insight Schemas
// ============================================================================
export const LiveCaptureStateSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
]);
export type LiveCaptureState = z.infer<typeof LiveCaptureStateSchema>;

export const LiveCaptureLogLevelSchema = z.enum([
  'info',
  'warn',
  'error',
  'success',
]);
export type LiveCaptureLogLevel = z.infer<typeof LiveCaptureLogLevelSchema>;

export const LiveCaptureLogLineSchema = z.object({
  timestamp: z.string(),
  step: z.string().nullable().optional(),
  message: z.string(),
  level: LiveCaptureLogLevelSchema,
});
export type LiveCaptureLogLine = z.infer<typeof LiveCaptureLogLineSchema>;

export const LiveCaptureRunSchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  referenceMonth: z.string(),
  state: LiveCaptureStateSchema,
  currentStep: z.number().int().min(0),
  totalSteps: z.number().int().min(0),
  currentStepLabel: z.string().nullable(),
  logId: z.string().nullable(),
  githubRunId: z.number().int().nullable(),
  githubRunUrl: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
  logs: z.array(LiveCaptureLogLineSchema),
});
export type LiveCaptureRun = z.infer<typeof LiveCaptureRunSchema>;

export const BillSplitSummarySchema = z.object({
  referenceMonth: z.string(),
  totalCents: z.number().int().min(0),
  paidCents: z.number().int().min(0),
  openCents: z.number().int().min(0),
  reznoShareCents: z.number().int().min(0),
  asminnShareCents: z.number().int().min(0),
  paidCount: z.number().int().min(0),
  totalProvidersCount: z.number().int().min(0),
  missingProviders: z.array(z.string()),
});
export type BillSplitSummary = z.infer<typeof BillSplitSummarySchema>;

export const AnomalySeveritySchema = z.enum(['info', 'warning', 'alert']);
export type AnomalySeverity = z.infer<typeof AnomalySeveritySchema>;

export const AnomalyKindSchema = z.enum([
  'AMOUNT_SPIKE',
  'CONSUMPTION_SPIKE',
  'TARIFF_JUMP',
  'FIXED_BILL_CHANGE',
  'MISSING_BILL',
  'DUE_SOON',
]);
export type AnomalyKind = z.infer<typeof AnomalyKindSchema>;

export const AnomalyInsightSchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  category: BillCategorySchema,
  referenceMonth: z.string(),
  severity: AnomalySeveritySchema,
  kind: AnomalyKindSchema,
  currentAmountCents: z.number().int().nullable(),
  baselineAmountCents: z.number().int().nullable(),
  percentChange: z.number().nullable(),
  summary: z.string(),
  possibleCauseHint: z.string().nullable(),
});
export type AnomalyInsight = z.infer<typeof AnomalyInsightSchema>;
