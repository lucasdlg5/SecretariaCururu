import React, { useState } from 'react';
import { AlertTriangle, Pencil, Save, Trash2, Unlink, X } from 'lucide-react';
import {
  type BillCategory,
  type BillCycleRow,
  type BillProviderRow,
  type CycleStatus,
  type ExecutionLogRow,
  type ProviderMode,
  type UpdateBillCycleInput,
  type UpdateExecutionLogInput,
  type UpdateProviderInput,
  parseBrlToCents,
  toSaoPauloDate,
} from '@secretaria/shared';

const CYCLE_STATUS_OPTIONS: Array<{ value: CycleStatus; label: string }> = [
  { value: 'PENDING', label: 'PENDING — Aguardando Gatilho' },
  { value: 'RUNNING', label: 'RUNNING — Em Execução' },
  { value: 'WAITING_CAPTCHA', label: 'WAITING_CAPTCHA — Aguardando CAPTCHA' },
  { value: 'NOT_FOUND_YET', label: 'NOT_FOUND_YET — Ainda Não Emitida' },
  { value: 'PDF_CAPTURED', label: 'PDF_CAPTURED — Fatura Capturada (Em Aberto)' },
  { value: 'PAID_RECONCILED', label: 'PAID_RECONCILED — Pago & Conciliado' },
  { value: 'MANUAL_REQUIRED', label: 'MANUAL_REQUIRED — Ação Manual Solicitada' },
  { value: 'PROVIDER_DOWN', label: 'PROVIDER_DOWN — Portal Indisponível' },
];

const CATEGORY_OPTIONS: BillCategory[] = [
  'LUZ',
  'AGUA',
  'INTERNET',
  'GAS',
  'CONDOMINIO',
  'ALUGUEL',
  'OUTROS',
];

const MODE_OPTIONS: ProviderMode[] = [
  'WEB_AUTOMATION',
  'MANUAL_REMINDER',
  'EMAIL_WATCH',
];

function centsToInputBrl(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return '';
  return (cents / 100).toFixed(2).replace('.', ',');
}

function ModalShell({
  title,
  subtitle,
  icon,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  icon: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-2xl rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl overflow-hidden my-8">
        <div className="px-6 py-4 border-b border-slate-800 flex items-start justify-between gap-4 bg-slate-900/95">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-slate-800 border border-slate-700 shrink-0">
              {icon}
            </div>
            <div>
              <h3 className="text-base font-bold text-white">{title}</h3>
              {subtitle && <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar modal"
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ============================================================================
// 1. BillCycleEditModal — Corrigir conta / fatura / comprovante manualmente
// ============================================================================
export interface BillCycleEditModalProps {
  provider: BillProviderRow;
  cycle: BillCycleRow | null;
  referenceMonth: string;
  isSaving: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onSave: (
    payload: UpdateBillCycleInput,
    existingCycleId: string | null,
    providerId: string,
    referenceMonth: string
  ) => Promise<void>;
}

export const BillCycleEditModal: React.FC<BillCycleEditModalProps> = ({
  provider,
  cycle,
  referenceMonth,
  isSaving,
  errorMessage,
  onClose,
  onSave,
}) => {
  const [status, setStatus] = useState<CycleStatus>(cycle?.status ?? 'PENDING');
  const [amountInput, setAmountInput] = useState<string>(
    centsToInputBrl(cycle?.amount_cents)
  );
  const [dueDate, setDueDate] = useState<string>(cycle?.due_date?.slice(0, 10) ?? '');
  const [paidDate, setPaidDate] = useState<string>(toSaoPauloDate(cycle?.paid_at) ?? '');
  const [invoiceUrl, setInvoiceUrl] = useState<string>(cycle?.invoice_drive_url ?? '');
  const [receiptUrl, setReceiptUrl] = useState<string>(cycle?.receipt_drive_url ?? '');
  const [consumptionValue, setConsumptionValue] = useState<string>(
    cycle?.consumption_value !== null && cycle?.consumption_value !== undefined
      ? String(cycle.consumption_value)
      : ''
  );
  const [consumptionUnit, setConsumptionUnit] = useState<string>(
    cycle?.consumption_unit ?? ''
  );
  const [unitTariff, setUnitTariff] = useState<string>(
    cycle?.unit_tariff_brl !== null && cycle?.unit_tariff_brl !== undefined
      ? String(cycle.unit_tariff_brl)
      : ''
  );
  const [taxAmountInput, setTaxAmountInput] = useState<string>(
    centsToInputBrl(cycle?.tax_amount_cents)
  );
  const [tariffFlag, setTariffFlag] = useState<string>(cycle?.tariff_flag ?? '');
  const [billingDays, setBillingDays] = useState<string>(
    cycle?.billing_days !== null && cycle?.billing_days !== undefined
      ? String(cycle.billing_days)
      : ''
  );
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    let parsedAmountCents: number | null = null;
    if (amountInput.trim()) {
      parsedAmountCents = parseBrlToCents(amountInput);
      if (parsedAmountCents === null) {
        setLocalError('Valor inválido. Informe no formato 123,45.');
        return;
      }
    }

    let parsedTaxCents: number | null = null;
    if (taxAmountInput.trim()) {
      parsedTaxCents = parseBrlToCents(taxAmountInput);
      if (parsedTaxCents === null) {
        setLocalError('Valor de impostos inválido. Informe no formato 12,34.');
        return;
      }
    }

    const parsedConsumption = consumptionValue.trim()
      ? Number.parseFloat(consumptionValue.replace(',', '.'))
      : null;
    if (
      parsedConsumption !== null &&
      (Number.isNaN(parsedConsumption) || parsedConsumption < 0)
    ) {
      setLocalError('Consumo físico inválido.');
      return;
    }

    const parsedTariff = unitTariff.trim()
      ? Number.parseFloat(unitTariff.replace(',', '.'))
      : null;
    if (parsedTariff !== null && (Number.isNaN(parsedTariff) || parsedTariff < 0)) {
      setLocalError('Tarifa unitária inválida.');
      return;
    }

    const parsedBillingDays = billingDays.trim()
      ? Number.parseInt(billingDays, 10)
      : null;
    if (
      parsedBillingDays !== null &&
      (Number.isNaN(parsedBillingDays) ||
        parsedBillingDays < 0 ||
        parsedBillingDays > 366)
    ) {
      setLocalError('Dias de leitura deve estar entre 0 e 366.');
      return;
    }

    const payload: UpdateBillCycleInput = {
      status,
      amount_cents: parsedAmountCents,
      due_date: dueDate.trim() ? dueDate.trim() : null,
      paid_at: paidDate.trim() ? paidDate.trim() : null,
      invoice_drive_url: invoiceUrl.trim() ? invoiceUrl.trim() : null,
      receipt_drive_url: receiptUrl.trim() ? receiptUrl.trim() : null,
      consumption_value: parsedConsumption,
      consumption_unit: consumptionUnit.trim() ? consumptionUnit.trim() : null,
      unit_tariff_brl: parsedTariff,
      tax_amount_cents: parsedTaxCents,
      tariff_flag: tariffFlag.trim() ? tariffFlag.trim() : null,
      billing_days: parsedBillingDays,
    };

    await onSave(payload, cycle?.id ?? null, provider.id, referenceMonth);
  };

  const displayError = localError ?? errorMessage;

  return (
    <ModalShell
      title={cycle ? 'Editar Conta & Comprovante' : 'Registrar / Corrigir Ciclo Mensal'}
      subtitle={`${provider.name} • Referência ${referenceMonth}`}
      icon={<Pencil className="w-4 h-4 text-emerald-400" />}
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="p-6 space-y-4 text-xs">
        {displayError && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-rose-200">
            {displayError}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-slate-300 font-medium mb-1">Status</label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as CycleStatus)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            >
              {CYCLE_STATUS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">
              Valor (R$) — ex: 129,90
            </label>
            <input
              type="text"
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              placeholder="Ex: 129,90 (vazio limpa)"
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">
              Data de Vencimento
            </label>
            <input
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-slate-300 font-medium">Data de Pagamento</label>
              {paidDate && (
                <button
                  type="button"
                  onClick={() => setPaidDate('')}
                  className="text-[11px] text-amber-300 hover:text-amber-200 cursor-pointer"
                >
                  Limpar
                </button>
              )}
            </div>
            <input
              type="date"
              value={paidDate}
              onChange={(e) => setPaidDate(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        {/* Document links (Fatura + Comprovante) */}
        <div className="space-y-3 pt-2 border-t border-slate-800">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-slate-300 font-medium">
                URL da Fatura (Google Drive / Storage)
              </label>
              {invoiceUrl && (
                <button
                  type="button"
                  onClick={() => setInvoiceUrl('')}
                  className="inline-flex items-center gap-1 text-[11px] text-rose-300 hover:text-rose-200 cursor-pointer"
                >
                  <Unlink className="w-3 h-3" />
                  Remover Fatura
                </button>
              )}
            </div>
            <input
              type="url"
              value={invoiceUrl}
              onChange={(e) => setInvoiceUrl(e.target.value)}
              placeholder="https://drive.google.com/file/d/..."
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-slate-300 font-medium">
                URL do Comprovante (Google Drive / Storage)
              </label>
              {receiptUrl && (
                <button
                  type="button"
                  onClick={() => setReceiptUrl('')}
                  className="inline-flex items-center gap-1 text-[11px] text-rose-300 hover:text-rose-200 cursor-pointer"
                >
                  <Unlink className="w-3 h-3" />
                  Remover Comprovante
                </button>
              )}
            </div>
            <input
              type="url"
              value={receiptUrl}
              onChange={(e) => setReceiptUrl(e.target.value)}
              placeholder="https://drive.google.com/file/d/..."
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        {/* Optional BI fields */}
        <div className="pt-2 border-t border-slate-800 space-y-3">
          <p className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
            Métricas Opcionais de BI & Consumo
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">Consumo</label>
              <input
                type="text"
                value={consumptionValue}
                onChange={(e) => setConsumptionValue(e.target.value)}
                placeholder="Ex: 199"
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Unidade</label>
              <input
                type="text"
                value={consumptionUnit}
                onChange={(e) => setConsumptionUnit(e.target.value)}
                placeholder="kWh / m³ / plano"
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Tarifa Unit. (R$)</label>
              <input
                type="text"
                value={unitTariff}
                onChange={(e) => setUnitTariff(e.target.value)}
                placeholder="Ex: 0.97"
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Impostos (R$)</label>
              <input
                type="text"
                value={taxAmountInput}
                onChange={(e) => setTaxAmountInput(e.target.value)}
                placeholder="Ex: 33,32"
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Bandeira / Regime</label>
              <input
                type="text"
                value={tariffFlag}
                onChange={(e) => setTariffFlag(e.target.value)}
                placeholder="AMARELA / NORMAL"
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Dias Leitura</label>
              <input
                type="number"
                min={0}
                max={366}
                value={billingDays}
                onChange={(e) => setBillingDays(e.target.value)}
                placeholder="30"
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>
        </div>

        <div className="pt-4 border-t border-slate-800 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={isSaving}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold disabled:opacity-50 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            {isSaving ? 'Salvando...' : 'Salvar Alterações'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
};

// ============================================================================
// 2. ProviderEditModal — Editar conta/provedor cadastrado
// ============================================================================
export interface ProviderEditModalProps {
  provider: BillProviderRow;
  isSaving: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onSave: (providerId: string, payload: UpdateProviderInput) => Promise<void>;
}

export const ProviderEditModal: React.FC<ProviderEditModalProps> = ({
  provider,
  isSaving,
  errorMessage,
  onClose,
  onSave,
}) => {
  const [name, setName] = useState(provider.name);
  const [category, setCategory] = useState<BillCategory>(provider.category);
  const [mode, setMode] = useState<ProviderMode>(provider.mode);
  const [isActive, setIsActive] = useState(provider.is_active);
  const [triggerDay, setTriggerDay] = useState(String(provider.trigger_day));
  const [dueDayDefault, setDueDayDefault] = useState(String(provider.due_day_default));
  const [maxRetryDays, setMaxRetryDays] = useState(String(provider.max_retry_days));
  const [portalUrl, setPortalUrl] = useState(provider.portal_url ?? '');
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    const parsedTrigger = Number.parseInt(triggerDay, 10);
    const parsedDue = Number.parseInt(dueDayDefault, 10);
    const parsedRetry = Number.parseInt(maxRetryDays, 10);

    if (Number.isNaN(parsedTrigger) || parsedTrigger < 1 || parsedTrigger > 31) {
      setLocalError('Dia de gatilho deve estar entre 1 e 31.');
      return;
    }
    if (Number.isNaN(parsedDue) || parsedDue < 1 || parsedDue > 31) {
      setLocalError('Dia de vencimento padrão deve estar entre 1 e 31.');
      return;
    }
    if (Number.isNaN(parsedRetry) || parsedRetry < 1 || parsedRetry > 15) {
      setLocalError('Máximo de tentativas deve estar entre 1 e 15.');
      return;
    }

    await onSave(provider.id, {
      name: name.trim(),
      category,
      mode,
      is_active: isActive,
      trigger_day: parsedTrigger,
      due_day_default: parsedDue,
      max_retry_days: parsedRetry,
      portal_url: portalUrl.trim() ? portalUrl.trim() : null,
    });
  };

  const displayError = localError ?? errorMessage;

  return (
    <ModalShell
      title="Editar Provedor / Conta Cadastrada"
      subtitle={`ID: ${provider.id}`}
      icon={<Pencil className="w-4 h-4 text-sky-400" />}
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="p-6 space-y-4 text-xs">
        {displayError && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-rose-200">
            {displayError}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="sm:col-span-2">
            <label className="block text-slate-300 font-medium mb-1">Nome</label>
            <input
              type="text"
              required
              minLength={2}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">Categoria</label>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as BillCategory)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            >
              {CATEGORY_OPTIONS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">Modo</label>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as ProviderMode)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            >
              {MODE_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">
              Dia de Gatilho (1–31)
            </label>
            <input
              type="number"
              min={1}
              max={31}
              required
              value={triggerDay}
              onChange={(e) => setTriggerDay(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">
              Dia Vencimento Padrão (1–31)
            </label>
            <input
              type="number"
              min={1}
              max={31}
              required
              value={dueDayDefault}
              onChange={(e) => setDueDayDefault(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">
              Máx. Tentativas (1–15)
            </label>
            <input
              type="number"
              min={1}
              max={15}
              required
              value={maxRetryDays}
              onChange={(e) => setMaxRetryDays(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div className="flex items-center gap-2.5 pt-5">
            <input
              id="provider-active-checkbox"
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="w-4 h-4 accent-emerald-500 cursor-pointer"
            />
            <label
              htmlFor="provider-active-checkbox"
              className="text-slate-200 font-medium cursor-pointer"
            >
              Provedor Ativo
            </label>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-slate-300 font-medium mb-1">
              URL do Portal (opcional)
            </label>
            <input
              type="url"
              value={portalUrl}
              onChange={(e) => setPortalUrl(e.target.value)}
              placeholder="https://..."
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        <div className="pt-4 border-t border-slate-800 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={isSaving}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-semibold disabled:opacity-50 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            {isSaving ? 'Salvando...' : 'Salvar Provedor'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
};

// ============================================================================
// 3. ExecutionLogEditModal — Editar registro de log/auditoria
// ============================================================================
export interface ExecutionLogEditModalProps {
  log: ExecutionLogRow;
  providerName: string;
  isSaving: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onSave: (logId: string, payload: UpdateExecutionLogInput) => Promise<void>;
}

export const ExecutionLogEditModal: React.FC<ExecutionLogEditModalProps> = ({
  log,
  providerName,
  isSaving,
  errorMessage,
  onClose,
  onSave,
}) => {
  const [status, setStatus] = useState(log.status);
  const [stepReached, setStepReached] = useState(log.step_reached ?? '');
  const [errorCode, setErrorCode] = useState(log.error_code ?? '');
  const [sanitizedMessage, setSanitizedMessage] = useState(log.sanitized_message);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSave(log.id, {
      status: status.trim(),
      step_reached: stepReached.trim() ? stepReached.trim() : null,
      error_code: errorCode.trim() ? errorCode.trim() : null,
      sanitized_message: sanitizedMessage.trim(),
    });
  };

  return (
    <ModalShell
      title="Editar Registro de Auditoria / Log"
      subtitle={`${providerName} • ${new Date(log.started_at).toLocaleString('pt-BR')}`}
      icon={<Pencil className="w-4 h-4 text-amber-400" />}
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="p-6 space-y-4 text-xs">
        {errorMessage && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-rose-200">
            {errorMessage}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-slate-300 font-medium mb-1">Status</label>
            <input
              type="text"
              required
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">
              Passo Alcançado
            </label>
            <input
              type="text"
              value={stepReached}
              onChange={(e) => setStepReached(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">
              Código de Erro
            </label>
            <input
              type="text"
              value={errorCode}
              onChange={(e) => setErrorCode(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        <div>
          <label className="block text-slate-300 font-medium mb-1">
            Mensagem Sanitizada
          </label>
          <textarea
            rows={4}
            required
            value={sanitizedMessage}
            onChange={(e) => setSanitizedMessage(e.target.value)}
            className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-white focus:outline-none focus:border-emerald-500"
          />
        </div>

        <div className="pt-4 border-t border-slate-800 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={isSaving}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-semibold disabled:opacity-50 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            {isSaving ? 'Salvando...' : 'Salvar Log'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
};

// ============================================================================
// 4. DeleteConfirmModal — Confirmação segura de exclusão
// ============================================================================
export interface DeleteConfirmModalProps {
  title: string;
  description: string;
  warning?: string;
  isDeleting: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export const DeleteConfirmModal: React.FC<DeleteConfirmModalProps> = ({
  title,
  description,
  warning,
  isDeleting,
  errorMessage,
  onClose,
  onConfirm,
}) => {
  return (
    <ModalShell
      title={title}
      icon={<AlertTriangle className="w-4 h-4 text-rose-400" />}
      onClose={onClose}
    >
      <div className="p-6 space-y-4 text-xs">
        {errorMessage && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-rose-200">
            {errorMessage}
          </div>
        )}

        <p className="text-sm text-slate-200 leading-relaxed">{description}</p>

        {warning && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-950/25 px-3.5 py-2.5 text-amber-200">
            {warning}
          </div>
        )}

        <div className="pt-4 border-t border-slate-800 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={isDeleting}
            className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={() => void onConfirm()}
            disabled={isDeleting}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold disabled:opacity-50 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            {isDeleting ? 'Excluindo...' : 'Confirmar Exclusão'}
          </button>
        </div>
      </div>
    </ModalShell>
  );
};
