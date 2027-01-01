import React from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  CheckCircle2,
  Clock,
  ExternalLink,
  FileText,
  Play,
  AlertTriangle,
  ShieldCheck,
  Pencil,
  Trash2,
  Users,
} from 'lucide-react';
import {
  type BillCategory,
  type BillCycleRow,
  type BillProviderRow,
  type CycleStatus,
  type LiveCaptureRun,
  type ProviderMode,
  formatCentsToBrl,
  toSaoPauloDate,
} from '@secretaria/shared';
import { DEMO_ALL_CYCLES, DEMO_MONTHLY_HISTORY } from '../lib/supabase.js';
import { LiveCapturePanel } from './LiveCapturePanel.js';
import { MonthlyIndividualBreakdownSection } from './MonthlyIndividualBreakdownSection.js';

interface MonthlyOverviewProps {
  referenceMonth: string;
  providers: BillProviderRow[];
  cycles: BillCycleRow[];
  allCycles?: BillCycleRow[];
  onSelectMonth?: (month: string) => void;
  onTriggerProvider: (provider: BillProviderRow) => void;
  onEditCycle?: (
    provider: BillProviderRow,
    cycle: BillCycleRow | null,
    month: string
  ) => void;
  onDeleteCycle?: (provider: BillProviderRow, cycle: BillCycleRow) => void;
  onEditProvider?: (provider: BillProviderRow) => void;
  onDeleteProvider?: (provider: BillProviderRow) => void;
  triggeringId: string | null;
  liveRuns?: LiveCaptureRun[];
  expandedLiveIds?: Record<string, boolean>;
  onToggleLiveExpand?: (providerId: string, open?: boolean) => void;
}

const MODE_LABEL: Record<ProviderMode, string> = {
  WEB_AUTOMATION: '🤖 Automático',
  MANUAL_REMINDER: '✋ Manual',
  EMAIL_WATCH: '📧 E-mail',
};

const CATEGORY_LABEL: Record<BillCategory, string> = {
  LUZ: '⚡ Energia',
  AGUA: '💧 Água',
  INTERNET: '🌐 Internet',
  GAS: '🔥 Gás',
  CONDOMINIO: '🏢 Condomínio',
  ALUGUEL: '🏠 Aluguel',
  OUTROS: '🧾 Outros',
};

function formatDateBr(iso?: string | null): string {
  if (!iso) return '';
  const clean = toSaoPauloDate(iso) ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return iso;
  return clean.split('-').reverse().join('/');
}

const STATUS_BADGE: Record<
  CycleStatus,
  { label: string; classes: string; icon: React.ReactNode }
> = {
  PAID_RECONCILED: {
    label: 'Pago',
    classes: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    icon: <CheckCircle2 className="w-3.5 h-3.5" />,
  },
  PDF_CAPTURED: {
    label: 'Fatura pronta',
    classes: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    icon: <FileText className="w-3.5 h-3.5" />,
  },
  WAITING_CAPTCHA: {
    label: 'Resolver CAPTCHA',
    classes: 'bg-purple-500/15 text-purple-300 border-purple-500/30',
    icon: <Clock className="w-3.5 h-3.5" />,
  },
  RUNNING: {
    label: 'Buscando fatura...',
    classes: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
    icon: <Clock className="w-3.5 h-3.5 animate-spin" />,
  },
  NOT_FOUND_YET: {
    label: 'Ainda não emitida',
    classes: 'bg-slate-700/40 text-slate-300 border-slate-600/40',
    icon: <Clock className="w-3.5 h-3.5" />,
  },
  MANUAL_REQUIRED: {
    label: 'Envio manual',
    classes: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    icon: <AlertTriangle className="w-3.5 h-3.5" />,
  },
  PROVIDER_DOWN: {
    label: 'Portal indisponível',
    classes: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
    icon: <AlertTriangle className="w-3.5 h-3.5" />,
  },
  PENDING: {
    label: 'Aguardando emissão',
    classes: 'bg-slate-800 text-slate-300 border-slate-700',
    icon: <Clock className="w-3.5 h-3.5" />,
  },
};

export const MonthlyOverview: React.FC<MonthlyOverviewProps> = ({
  referenceMonth,
  providers,
  cycles,
  allCycles = DEMO_ALL_CYCLES,
  onSelectMonth,
  onTriggerProvider,
  onEditCycle,
  onDeleteCycle,
  onEditProvider,
  onDeleteProvider,
  triggeringId,
  liveRuns = [],
  expandedLiveIds,
  onToggleLiveExpand,
}) => {
  const cycleByProvider = new Map(cycles.map((c) => [c.provider_id, c]));
  const liveRunByProvider = new Map(liveRuns.map((r) => [r.providerId, r]));

  const totalCents = cycles.reduce((acc, c) => acc + (c.amount_cents ?? 0), 0);
  const paidCents = cycles
    .filter((c) => c.status === 'PAID_RECONCILED')
    .reduce((acc, c) => acc + (c.amount_cents ?? 0), 0);
  const openCents = totalCents - paidCents;
  const reznoShareCents = Math.floor(totalCents / 2);
  const asminnShareCents = totalCents - reznoShareCents;
  const reznoOpenCents = Math.floor(openCents / 2);
  const asminnOpenCents = openCents - reznoOpenCents;

  const trackedProviders = providers.filter(
    (p) => p.is_active || cycleByProvider.has(p.id)
  );
  const paidItems = trackedProviders.filter(
    (p) => cycleByProvider.get(p.id)?.status === 'PAID_RECONCILED'
  );
  const unpaidItems = trackedProviders.filter(
    (p) => cycleByProvider.get(p.id)?.status !== 'PAID_RECONCILED'
  );
  const activeProvidersCount = trackedProviders.length;
  const reconciledCount = paidItems.length;
  const progressPct =
    activeProvidersCount > 0
      ? Math.round((reconciledCount / activeProvidersCount) * 100)
      : 0;

  return (
    <div className="space-y-6">
      {/* KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
          <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
            Total do Mês ({referenceMonth})
          </p>
          <p className="mt-2 text-2xl font-bold text-white">
            {formatCentsToBrl(totalCents)}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {cycles.length} conta(s) registradas no mês
          </p>
        </div>

        <div className="rounded-xl border border-emerald-500/25 bg-emerald-950/25 p-5">
          <p className="text-xs font-medium uppercase tracking-wider text-emerald-400">
            Já Pago
          </p>
          <p className="mt-2 text-2xl font-bold text-emerald-300">
            {formatCentsToBrl(paidCents)}
          </p>
          <p className="mt-1 text-xs text-emerald-300/80">
            {reconciledCount} de {activeProvidersCount} contas pagas no mês
          </p>
        </div>

        <div className="rounded-xl border border-amber-500/25 bg-amber-950/25 p-5">
          <p className="text-xs font-medium uppercase tracking-wider text-amber-400">
            Falta Pagar
          </p>
          <p className="mt-2 text-2xl font-bold text-amber-300">
            {formatCentsToBrl(openCents)}
          </p>
          <p className="mt-1 text-xs text-amber-300/80">
            {unpaidItems.length} conta(s) ainda em aberto
          </p>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Segurança dos Dados
            </p>
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
          </div>
          <p className="mt-2 text-lg font-bold text-slate-100">Cofre Criptografado</p>
          <p className="mt-1 text-xs text-slate-400">
            Senhas e CPFs protegidos (AES-256)
          </p>
        </div>
      </div>

      {/* Racha 50/50 (Rezno & Asminn) */}
      <div className="rounded-xl border border-sky-500/25 bg-slate-900/75 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-sky-500/15 border border-sky-500/30 text-sky-300">
              <Users className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white">
                Racha 50/50 (Rezno & Asminn) — {referenceMonth}
              </h2>
              <p className="text-xs text-slate-400">
                Total do mês ({formatCentsToBrl(totalCents)}) dividido igualmente entre os dois moradores
              </p>
            </div>
          </div>
          <span className="text-[11px] font-mono px-2.5 py-1 rounded-full bg-slate-950 border border-slate-800 text-slate-300">
            Em aberto total: {formatCentsToBrl(openCents)}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 flex items-center justify-between gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-sky-300">
                Rezno (50%)
              </p>
              <p className="mt-1 text-2xl font-bold text-white">
                {formatCentsToBrl(reznoShareCents)}
              </p>
            </div>
            <div className="text-right">
              <p className="text-[11px] text-slate-400">Falta pagar (metade)</p>
              <p className="text-sm font-semibold text-amber-300">
                {formatCentsToBrl(reznoOpenCents)}
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 flex items-center justify-between gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                Asminn (50%)
              </p>
              <p className="mt-1 text-2xl font-bold text-white">
                {formatCentsToBrl(asminnShareCents)}
              </p>
            </div>
            <div className="text-right">
              <p className="text-[11px] text-slate-400">Falta pagar (metade)</p>
              <p className="text-sm font-semibold text-amber-300">
                {formatCentsToBrl(asminnOpenCents)}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Resumo Rápido: O que já foi pago x O que falta pagar */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-white">
              Resumo de Pagamentos — {referenceMonth}
            </h2>
            <p className="text-xs text-slate-400">
              Veja rapidamente o que já está quitado e o que ainda precisa de atenção neste mês
            </p>
          </div>
          <div className="flex items-center gap-2.5 text-xs">
            <span className="font-semibold text-emerald-300">
              {reconciledCount} de {activeProvidersCount} pagas ({progressPct}%)
            </span>
          </div>
        </div>

        <div className="h-2.5 w-full rounded-full bg-slate-950 overflow-hidden border border-slate-800">
          <div
            className="h-full bg-emerald-500 transition-all duration-300"
            style={{ width: `${progressPct}%` }}
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-xl border border-emerald-500/20 bg-emerald-950/15 p-3.5 space-y-2">
            <p className="text-xs font-semibold text-emerald-300 flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4" />
              Já pagas neste mês ({paidItems.length})
            </p>
            {paidItems.length === 0 ? (
              <p className="text-xs text-slate-400">
                Nenhuma conta marcada como paga neste mês ainda.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {paidItems.map((p) => {
                  const c = cycleByProvider.get(p.id);
                  return (
                    <span
                      key={p.id}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs bg-emerald-500/15 text-emerald-200 border border-emerald-500/30"
                    >
                      <span className="font-semibold">{p.name}</span>
                      <span className="text-emerald-300/90">
                        • {formatCentsToBrl(c?.amount_cents)}
                      </span>
                      {c?.paid_at && (
                        <span className="text-[11px] text-emerald-300/75">
                          ({formatDateBr(c.paid_at)})
                        </span>
                      )}
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-amber-500/20 bg-amber-950/15 p-3.5 space-y-2">
            <p className="text-xs font-semibold text-amber-300 flex items-center gap-1.5">
              <Clock className="w-4 h-4" />
              Faltam pagar / em aberto ({unpaidItems.length})
            </p>
            {unpaidItems.length === 0 ? (
              <p className="text-xs text-emerald-300">
                🎉 Todas as contas deste mês já estão pagas!
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {unpaidItems.map((p) => {
                  const c = cycleByProvider.get(p.id);
                  const st = c?.status ?? 'PENDING';
                  return (
                    <span
                      key={p.id}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs bg-slate-900/90 text-slate-200 border border-slate-700"
                    >
                      <span className="font-semibold">{p.name}</span>
                      <span className="text-amber-300">
                        • {c?.amount_cents ? formatCentsToBrl(c.amount_cents) : STATUS_BADGE[st].label}
                      </span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Provider Status Table */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <img
              src="/logo.png"
              alt="SecretariaCururu"
              className="w-9 h-9 rounded-lg object-cover border border-emerald-500/40 shrink-0"
            />
            <div>
              <h2 className="text-base font-semibold text-white">
                Contas da Casa ({referenceMonth})
              </h2>
              <p className="text-xs text-slate-400">
                Envie comprovantes ou boletos no Telegram para atualizar automaticamente, ou edite qualquer dado abaixo
              </p>
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800 text-xs uppercase text-slate-400 bg-slate-900/90">
                <th className="py-3.5 px-6">Conta</th>
                <th className="py-3.5 px-4">Captura</th>
                <th className="py-3.5 px-4">Datas</th>
                <th className="py-3.5 px-4">Situação</th>
                <th className="py-3.5 px-4">Valor</th>
                <th className="py-3.5 px-4">Arquivos</th>
                <th className="py-3.5 px-6 text-right">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-sm">
              {providers.map((provider) => {
                const cycle = cycleByProvider.get(provider.id);
                const status: CycleStatus = cycle?.status ?? 'PENDING';
                const badge = STATUS_BADGE[status];
                const isPaid = status === 'PAID_RECONCILED';
                const run = liveRunByProvider.get(provider.id);
                const isRunActive = run?.state === 'queued' || run?.state === 'running';
                const isExpanded = Boolean(expandedLiveIds?.[provider.id]);

                return (
                  <React.Fragment key={provider.id}>
                    <tr
                      className={`hover:bg-slate-800/40 transition-colors ${
                        isPaid ? 'border-l-2 border-l-emerald-500/70' : ''
                      } ${!provider.is_active ? 'opacity-80' : ''}`}
                    >
                      <td className="py-4 px-6">
                        <div className="font-medium text-white flex items-center gap-2">
                          <span>{provider.name}</span>
                          {!provider.is_active && (
                            <span className="text-[10px] px-2 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
                              Inativo
                            </span>
                          )}
                          {onEditProvider && (
                            <button
                              type="button"
                              onClick={() => onEditProvider(provider)}
                              title={`Editar provedor ${provider.name}`}
                              aria-label={`Editar provedor ${provider.name}`}
                              className="p-1 rounded text-slate-400 hover:text-sky-300 hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                          )}
                          {onDeleteProvider && (
                            <button
                              type="button"
                              onClick={() => onDeleteProvider(provider)}
                              title={`Excluir provedor ${provider.name}`}
                              aria-label={`Excluir provedor ${provider.name}`}
                              className="p-1 rounded text-slate-400 hover:text-rose-300 hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                        <div className="text-xs text-slate-400 mt-0.5">
                          {CATEGORY_LABEL[provider.category]}
                        </div>
                      </td>

                      <td className="py-4 px-4">
                        <span className="text-xs px-2.5 py-1 rounded-md bg-slate-800 text-slate-200 border border-slate-700 whitespace-nowrap">
                          {MODE_LABEL[provider.mode]}
                        </span>
                      </td>

                      <td className="py-4 px-4 text-xs text-slate-300">
                        <div>Busca: Dia {provider.trigger_day}</div>
                        <div className="text-slate-400">
                          Venc:{' '}
                          {cycle?.due_date
                            ? formatDateBr(cycle.due_date)
                            : `Dia ${provider.due_day_default}`}
                        </div>
                      </td>

                      <td className="py-4 px-4">
                        <div className="space-y-1">
                          <span
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border whitespace-nowrap ${badge.classes}`}
                          >
                            {badge.icon}
                            {badge.label}
                          </span>
                          {isPaid && cycle?.paid_at && (
                            <div className="text-[11px] text-emerald-300/80 pl-1">
                              Pago em {formatDateBr(cycle.paid_at)}
                            </div>
                          )}
                        </div>
                      </td>

                      <td className="py-4 px-4 font-semibold text-white whitespace-nowrap">
                        {formatCentsToBrl(cycle?.amount_cents)}
                      </td>

                      <td className="py-4 px-4">
                        <div className="flex items-center gap-2 flex-wrap">
                          {cycle?.invoice_drive_url ? (
                            <a
                              href={cycle.invoice_drive_url}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded bg-sky-500/10 text-sky-300 border border-sky-500/20 hover:bg-sky-500/20"
                            >
                              Fatura <ExternalLink className="w-3 h-3" />
                            </a>
                          ) : (
                            <span className="text-xs text-slate-500">Sem fatura</span>
                          )}

                          {cycle?.receipt_drive_url && (
                            <a
                              href={cycle.receipt_drive_url}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 hover:bg-emerald-500/20"
                            >
                              Comprovante <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                      </td>

                      <td className="py-4 px-6 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5 flex-nowrap">
                          {onEditCycle && (
                            <button
                              type="button"
                              onClick={() =>
                                onEditCycle(provider, cycle ?? null, referenceMonth)
                              }
                              title="Editar conta / comprovante deste mês"
                              aria-label={`Editar conta ${provider.name} (${referenceMonth})`}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 transition-colors cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                              Editar
                            </button>
                          )}

                          {onDeleteCycle && cycle && (
                            <button
                              type="button"
                              onClick={() => onDeleteCycle(provider, cycle)}
                              title="Excluir registro deste mês"
                              aria-label={`Excluir registro ${provider.name} (${referenceMonth})`}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-rose-950/70 text-rose-300 border border-slate-700 hover:border-rose-500/40 transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              Excluir
                            </button>
                          )}

                          {provider.mode !== 'MANUAL_REMINDER' && (
                            <button
                              type="button"
                              onClick={() => onTriggerProvider(provider)}
                              disabled={triggeringId === provider.id || isRunActive}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
                            >
                              {run?.state === 'queued' ? (
                                <>
                                  <progress
                                    className="cururu-spinner"
                                    aria-label="Na fila"
                                  />
                                  Na fila...
                                </>
                              ) : run?.state === 'running' ? (
                                <>
                                  <progress
                                    className="cururu-spinner"
                                    aria-label="Rodando"
                                  />
                                  {`Rodando (${
                                    run.currentStep > 0 && run.totalSteps > 0
                                      ? `${run.currentStep}/${run.totalSteps}`
                                      : '...'
                                  })`}
                                </>
                              ) : triggeringId === provider.id ? (
                                <>
                                  <progress
                                    className="cururu-spinner"
                                    aria-label="Enviando"
                                  />
                                  Buscando...
                                </>
                              ) : (
                                <>
                                  <Play className="w-3.5 h-3.5" />
                                  Capturar
                                </>
                              )}
                            </button>
                          )}

                          {run && onToggleLiveExpand && (
                            <button
                              type="button"
                              onClick={() => onToggleLiveExpand(provider.id)}
                              className="inline-flex items-center px-2.5 py-1.5 rounded-lg text-xs font-medium bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/30 transition-colors cursor-pointer whitespace-nowrap"
                            >
                              {isRunActive ? 'Ver rodando' : 'Ver logs'}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>

                    {run && (isRunActive || isExpanded) && (
                      <tr className="bg-slate-950/60">
                        <td colSpan={7} className="px-6 py-3">
                          <LiveCapturePanel
                            run={run}
                            defaultOpen={isExpanded}
                            onToggle={(open) => onToggleLiveExpand?.(provider.id, open)}
                            compact
                          />
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Monthly Evolution Chart by Category */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-6">
        <div className="mb-4">
          <h3 className="text-base font-semibold text-white">
            Evolução Mensal de Despesas Domésticas por Categoria (R$)
          </h3>
          <p className="text-xs text-slate-400">
            Histórico consolidado dos últimos 6 meses por categoria de despesa
          </p>
        </div>

        <div className="h-72 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={DEMO_MONTHLY_HISTORY}>
              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
              <XAxis dataKey="month" stroke="#94a3b8" fontSize={12} />
              <YAxis stroke="#94a3b8" fontSize={12} />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#0f172a',
                  borderColor: '#334155',
                  borderRadius: '0.5rem',
                  color: '#f8fafc',
                }}
              />
              <Legend />
              <Bar dataKey="LUZ" stackId="a" fill="#f59e0b" name="Luz (EDP)" />
              <Bar dataKey="AGUA" stackId="a" fill="#60a5fa" name="Água (SAAE)" />
              <Bar dataKey="INTERNET" stackId="a" fill="#38bdf8" name="Internet (NJCI)" />
              <Bar dataKey="GAS" stackId="a" fill="#fb7185" name="Gás (Comgás)" />
              <Bar dataKey="CONDOMINIO" stackId="a" fill="#a78bfa" name="Condomínio" />
              <Bar dataKey="ALUGUEL" stackId="a" fill="#34d399" name="Aluguel" />
              <Bar dataKey="OUTROS" stackId="a" fill="#f472b6" name="IPTU & Lixo" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Individual Bill Breakdown Section with Month Filter & Total Month Card */}
      <MonthlyIndividualBreakdownSection
        providers={providers}
        allCycles={allCycles}
        selectedMonth={referenceMonth}
        onSelectMonth={onSelectMonth}
        onTriggerProvider={onTriggerProvider}
        onEditCycle={onEditCycle}
        onDeleteCycle={onDeleteCycle}
        triggeringId={triggeringId}
        liveRuns={liveRuns}
        expandedLiveIds={expandedLiveIds}
        onToggleLiveExpand={onToggleLiveExpand}
      />
    </div>
  );
};
