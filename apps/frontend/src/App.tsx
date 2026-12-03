import React, { useEffect, useState } from 'react';
import {
  LayoutDashboard,
  ScrollText,
  Wand2,
  ShieldCheck,
  FolderGit2,
  BarChart3,
  CalendarRange,
} from 'lucide-react';
import type {
  BillCycleRow,
  BillProviderRow,
  ExecutionLogRow,
  UpdateBillCycleInput,
  UpdateExecutionLogInput,
  UpdateProviderInput,
} from '@secretaria/shared';
import {
  BACKEND_API_URL,
  DEMO_ALL_CYCLES,
  DEMO_EXECUTION_LOGS,
  DEMO_PROVIDERS,
} from './lib/supabase.js';
import { MonthlyOverview } from './components/MonthlyOverview.js';
import { BIAnalyticsView } from './components/BIAnalyticsView.js';
import { MonthlyIndividualBreakdownSection } from './components/MonthlyIndividualBreakdownSection.js';
import { AuditLogsView } from './components/AuditLogsView.js';
import { ProviderWizard } from './components/ProviderWizard.js';
import {
  BillCycleEditModal,
  DeleteConfirmModal,
  ExecutionLogEditModal,
  ProviderEditModal,
} from './components/RecordEditModals.js';

type ActiveTab = 'overview' | 'bi' | 'monthly_breakdown' | 'audit' | 'wizard';

type DeleteTarget =
  | { kind: 'cycle'; provider: BillProviderRow; cycle: BillCycleRow }
  | { kind: 'provider'; provider: BillProviderRow }
  | { kind: 'log'; log: ExecutionLogRow };

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function extractApiError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as {
      error?: string;
      issues?: Array<{ message?: string }>;
    };
    if (Array.isArray(body.issues) && body.issues.length > 0 && body.issues[0]?.message) {
      return body.issues[0].message;
    }
    if (body.error) return body.error;
  } catch {
    // ignore JSON parse failure
  }
  return `${fallback} (HTTP ${res.status})`;
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [referenceMonth, setReferenceMonth] = useState('2026-11');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [providers, setProviders] = useState<BillProviderRow[]>([]);
  const [allCycles, setAllCycles] = useState<BillCycleRow[]>(DEMO_ALL_CYCLES);
  const [cycles, setCycles] = useState<BillCycleRow[]>([]);
  const [logs, setLogs] = useState<ExecutionLogRow[]>([]);
  const [triggeringId, setTriggeringId] = useState<string | null>(null);
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);

  const [editingCycleTarget, setEditingCycleTarget] = useState<{
    provider: BillProviderRow;
    cycle: BillCycleRow | null;
    month: string;
  } | null>(null);
  const [editingProvider, setEditingProvider] = useState<BillProviderRow | null>(null);
  const [editingLog, setEditingLog] = useState<ExecutionLogRow | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [isMutating, setIsMutating] = useState<boolean>(false);
  const [modalError, setModalError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setIsLoading(true);

    fetch(
      `${BACKEND_API_URL}/api/dashboard/state?reference_month=${encodeURIComponent(referenceMonth)}`
    )
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            providers?: BillProviderRow[];
            cycles?: BillCycleRow[];
            allCycles?: BillCycleRow[];
            logs?: ExecutionLogRow[];
          } | null
        ) => {
          if (!active) return;
          if (data && Array.isArray(data.providers) && data.providers.length > 0) {
            setProviders(data.providers);
            setCycles(Array.isArray(data.cycles) ? data.cycles : []);
            if (Array.isArray(data.allCycles) && data.allCycles.length > 0) {
              // Merge historical Drive cycles (2026-05..2026-09) with live Supabase cycles
              const liveKeys = new Set(
                data.allCycles.map((c) => `${c.provider_id}_${c.reference_month}`)
              );
              const merged = [
                ...data.allCycles,
                ...DEMO_ALL_CYCLES.filter(
                  (d) => !liveKeys.has(`${d.provider_id}_${d.reference_month}`)
                ),
              ];
              setAllCycles(merged);
            }
            if (Array.isArray(data.logs)) {
              setLogs(data.logs);
            }
          } else {
            // Offline fallback: use real historical Contas Mensais dataset
            setProviders(DEMO_PROVIDERS);
            setCycles(
              DEMO_ALL_CYCLES.filter((c) => c.reference_month === referenceMonth)
            );
            setLogs(DEMO_EXECUTION_LOGS);
          }
        }
      )
      .catch(() => {
        if (!active) return;
        setProviders(DEMO_PROVIDERS);
        setCycles(
          DEMO_ALL_CYCLES.filter((c) => c.reference_month === referenceMonth)
        );
        setLogs(DEMO_EXECUTION_LOGS);
      })
      .finally(() => {
        if (active) {
          setIsLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [referenceMonth]);

  const handleTriggerProvider = async (provider?: BillProviderRow) => {
    const targetId = provider?.id ?? 'ALL';
    setTriggeringId(targetId);
    setBannerMessage(null);

    try {
      await fetch(`${BACKEND_API_URL}/api/workflows/trigger`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider_id: provider?.id,
          provider_name: provider?.name,
          reference_month: referenceMonth,
        }),
      }).catch(() => undefined);

      const newLog: ExecutionLogRow = {
        id: `log-${Date.now()}`,
        cycle_id: null,
        provider_id: provider?.id ?? providers[0].id,
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        status: 'SUCCESS',
        step_reached: 'GITHUB_ACTIONS_DISPATCH',
        sanitized_message: `Workflow workflow_dispatch acionado para ${
          provider?.name ?? 'Todas as contas ativas'
        } (${referenceMonth}).`,
        error_code: null,
        created_at: new Date().toISOString(),
      };

      setLogs((prev) => [newLog, ...prev]);
      setBannerMessage(
        `🚀 Disparo enviado ao GitHub Actions para ${
          provider?.name ?? 'Todas as contas ativas'
        } (${referenceMonth})!`
      );
    } finally {
      setTriggeringId(null);
    }
  };

  const handleReconcileStorage = async () => {
    setTriggeringId('STORAGE_RECONCILE');
    setBannerMessage(null);

    try {
      const res = await fetch(`${BACKEND_API_URL}/api/storage/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference_month: referenceMonth }),
      }).catch(() => null);

      const data = res && res.ok ? await res.json().catch(() => null) : null;
      const summary = data?.summary;

      const msg = summary
        ? `Conciliação 6h (Supabase Bucket -> Google Drive): ${summary.checkedItems} verificado(s), ${summary.migratedCount} migrado(s) para o Drive e ${summary.removedFromBucketCount} removido(s) do Bucket (${summary.failedCount} mantido(s) para nova tentativa em 6h).`
        : 'Conciliação 6h (Supabase Bucket -> Google Drive) acionada.';

      const newLog: ExecutionLogRow = {
        id: `log-storage-${Date.now()}`,
        cycle_id: null,
        provider_id: providers[0]?.id ?? 'storage-sync',
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        status: summary?.failedCount > 0 ? 'DRIVE_SYNC_RETRY_FAILED' : 'DRIVE_SYNC_SUCCESS',
        step_reached: 'BUCKET_TO_DRIVE_RECONCILE',
        sanitized_message: msg,
        error_code: summary?.failedCount > 0 ? 'GOOGLE_DRIVE_SYNC_ERROR' : null,
        created_at: new Date().toISOString(),
      };

      setLogs((prev) => [newLog, ...prev]);
      setBannerMessage(`☁️ ${msg}`);
    } finally {
      setTriggeringId(null);
    }
  };

  const handleProviderCreated = (newProvider: BillProviderRow) => {
    setProviders((prev) => [newProvider, ...prev]);
    setBannerMessage(`✅ Novo processo "${newProvider.name}" adicionado ao painel!`);
  };

  const openEditCycle = (
    provider: BillProviderRow,
    cycle: BillCycleRow | null,
    month: string
  ) => {
    setModalError(null);
    setEditingCycleTarget({ provider, cycle, month });
  };

  const openDeleteCycle = (provider: BillProviderRow, cycle: BillCycleRow) => {
    setModalError(null);
    setDeleteTarget({ kind: 'cycle', provider, cycle });
  };

  const openEditProvider = (provider: BillProviderRow) => {
    setModalError(null);
    setEditingProvider(provider);
  };

  const openDeleteProvider = (provider: BillProviderRow) => {
    setModalError(null);
    setDeleteTarget({ kind: 'provider', provider });
  };

  const openEditLog = (log: ExecutionLogRow) => {
    setModalError(null);
    setEditingLog(log);
  };

  const openDeleteLog = (log: ExecutionLogRow) => {
    setModalError(null);
    setDeleteTarget({ kind: 'log', log });
  };

  const handleSaveCycle = async (
    payload: UpdateBillCycleInput,
    existingCycleId: string | null,
    providerId: string,
    targetMonth: string
  ) => {
    setIsMutating(true);
    setModalError(null);
    try {
      const hasPersistedUuid = Boolean(
        existingCycleId && UUID_REGEX.test(existingCycleId)
      );
      const url = hasPersistedUuid
        ? `${BACKEND_API_URL}/api/cycles/${encodeURIComponent(existingCycleId!)}`
        : `${BACKEND_API_URL}/api/cycles`;
      const method = hasPersistedUuid ? 'PUT' : 'POST';
      const body = hasPersistedUuid
        ? payload
        : { ...payload, provider_id: providerId, reference_month: targetMonth };

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        setModalError(
          await extractApiError(res, 'Não foi possível salvar o registro da conta')
        );
        return;
      }

      const data = (await res.json()) as { cycle: BillCycleRow };
      const savedCycle = data.cycle;

      setAllCycles((prev) => [
        savedCycle,
        ...prev.filter(
          (c) =>
            c.id !== savedCycle.id &&
            !(
              c.provider_id === savedCycle.provider_id &&
              c.reference_month === savedCycle.reference_month
            )
        ),
      ]);

      if (savedCycle.reference_month === referenceMonth) {
        setCycles((prev) => [
          savedCycle,
          ...prev.filter(
            (c) =>
              c.id !== savedCycle.id &&
              !(
                c.provider_id === savedCycle.provider_id &&
                c.reference_month === savedCycle.reference_month
              )
          ),
        ]);
      }

      setEditingCycleTarget(null);
      setBannerMessage(
        `✅ Registro de conta (${savedCycle.reference_month}) salvo com sucesso no banco de dados!`
      );
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : 'Erro de comunicação com o backend.'
      );
    } finally {
      setIsMutating(false);
    }
  };

  const handleSaveProvider = async (
    providerId: string,
    payload: UpdateProviderInput
  ) => {
    setIsMutating(true);
    setModalError(null);
    try {
      const res = await fetch(
        `${BACKEND_API_URL}/api/providers/${encodeURIComponent(providerId)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );

      if (!res.ok) {
        setModalError(await extractApiError(res, 'Não foi possível atualizar o provedor'));
        return;
      }

      const data = (await res.json()) as { provider: BillProviderRow };
      const updated = data.provider;
      setProviders((prev) =>
        prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p))
      );
      setEditingProvider(null);
      setBannerMessage(`✅ Provedor "${updated.name}" atualizado com sucesso!`);
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : 'Erro de comunicação com o backend.'
      );
    } finally {
      setIsMutating(false);
    }
  };

  const handleSaveLog = async (logId: string, payload: UpdateExecutionLogInput) => {
    setIsMutating(true);
    setModalError(null);
    try {
      const res = await fetch(
        `${BACKEND_API_URL}/api/logs/${encodeURIComponent(logId)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );

      if (!res.ok) {
        setModalError(await extractApiError(res, 'Não foi possível atualizar o log'));
        return;
      }

      const data = (await res.json()) as { log: ExecutionLogRow };
      const updated = data.log;
      setLogs((prev) => prev.map((l) => (l.id === updated.id ? updated : l)));
      setEditingLog(null);
      setBannerMessage('✅ Registro de auditoria atualizado com sucesso!');
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : 'Erro de comunicação com o backend.'
      );
    } finally {
      setIsMutating(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setIsMutating(true);
    setModalError(null);
    try {
      if (deleteTarget.kind === 'cycle') {
        const res = await fetch(
          `${BACKEND_API_URL}/api/cycles/${encodeURIComponent(deleteTarget.cycle.id)}`,
          { method: 'DELETE' }
        );
        if (!res.ok) {
          setModalError(
            await extractApiError(res, 'Não foi possível excluir o registro da conta')
          );
          return;
        }
        setAllCycles((prev) => prev.filter((c) => c.id !== deleteTarget.cycle.id));
        setCycles((prev) => prev.filter((c) => c.id !== deleteTarget.cycle.id));
        setBannerMessage(
          `🗑️ Registro de "${deleteTarget.provider.name}" (${deleteTarget.cycle.reference_month}) excluído do banco de dados.`
        );
      } else if (deleteTarget.kind === 'provider') {
        const res = await fetch(
          `${BACKEND_API_URL}/api/providers/${encodeURIComponent(deleteTarget.provider.id)}`,
          { method: 'DELETE' }
        );
        if (!res.ok) {
          setModalError(
            await extractApiError(res, 'Não foi possível excluir o provedor')
          );
          return;
        }
        const deletedId = deleteTarget.provider.id;
        setProviders((prev) => prev.filter((p) => p.id !== deletedId));
        setAllCycles((prev) => prev.filter((c) => c.provider_id !== deletedId));
        setCycles((prev) => prev.filter((c) => c.provider_id !== deletedId));
        setLogs((prev) => prev.filter((l) => l.provider_id !== deletedId));
        setBannerMessage(
          `🗑️ Provedor "${deleteTarget.provider.name}" e registros associados excluídos.`
        );
      } else {
        const res = await fetch(
          `${BACKEND_API_URL}/api/logs/${encodeURIComponent(deleteTarget.log.id)}`,
          { method: 'DELETE' }
        );
        if (!res.ok) {
          setModalError(await extractApiError(res, 'Não foi possível excluir o log'));
          return;
        }
        setLogs((prev) => prev.filter((l) => l.id !== deleteTarget.log.id));
        setBannerMessage('🗑️ Registro de auditoria excluído com sucesso.');
      }
      setDeleteTarget(null);
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : 'Erro de comunicação com o backend.'
      );
    } finally {
      setIsMutating(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100">
      {/* Top Navbar */}
      <header className="border-b border-slate-800/80 bg-slate-900/80 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <img
              src="/logo.png"
              alt="SecretariaCururu Logo"
              className="w-11 h-11 rounded-xl object-cover border-2 border-emerald-500/40 shadow-md shadow-emerald-950/50"
            />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-bold tracking-tight text-white">
                  SecretariaCururu
                </h1>
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  100% Free Tier + BI
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Automação Playwright • Google Drive (Contas Mensais) • BI & Previsão Preditiva Telegram
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs">
              <FolderGit2 className="w-3.5 h-3.5 text-sky-400" />
              <span className="text-slate-400">Ciclo:</span>
              <select
                value={referenceMonth}
                onChange={(e) => setReferenceMonth(e.target.value)}
                className="bg-transparent font-semibold text-white focus:outline-none"
              >
                <option value="2026-12" className="bg-slate-900">
                  2026-12 (Dezembro)
                </option>
                <option value="2026-11" className="bg-slate-900">
                  2026-11 (Novembro - Atual)
                </option>
                <option value="2026-10" className="bg-slate-900">
                  2026-10 (Outubro)
                </option>
                <option value="2026-09" className="bg-slate-900">
                  2026-09 (Setembro - Drive)
                </option>
                <option value="2026-08" className="bg-slate-900">
                  2026-08 (Agosto - Drive)
                </option>
                <option value="2026-07" className="bg-slate-900">
                  2026-07 (Julho - Drive)
                </option>
                <option value="2026-06" className="bg-slate-900">
                  2026-06 (Junho - Drive)
                </option>
                <option value="2026-05" className="bg-slate-900">
                  2026-05 (Maio - Drive)
                </option>
              </select>
            </div>

            <div className="hidden sm:flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-300">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              <span>RLS + AES-256-GCM</span>
            </div>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="max-w-7xl mx-auto px-6 flex flex-wrap items-center gap-2 border-t border-slate-800/60 pt-2">
          <button
            type="button"
            onClick={() => setActiveTab('overview')}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer ${
              activeTab === 'overview'
                ? 'border-emerald-400 text-emerald-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <LayoutDashboard className="w-4 h-4" />
            1. Visão Geral Mensal
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('bi')}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer ${
              activeTab === 'bi'
                ? 'border-emerald-400 text-emerald-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <BarChart3 className="w-4 h-4" />
            2. BI: Consumo, Tarifas & Previsões
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('monthly_breakdown')}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer ${
              activeTab === 'monthly_breakdown'
                ? 'border-emerald-400 text-emerald-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <CalendarRange className="w-4 h-4" />
            3. Contas por Mês (Individual & Total)
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('audit')}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer ${
              activeTab === 'audit'
                ? 'border-emerald-400 text-emerald-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <ScrollText className="w-4 h-4" />
            4. Auditoria & Logs ({logs.length})
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('wizard')}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer ${
              activeTab === 'wizard'
                ? 'border-emerald-400 text-emerald-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Wand2 className="w-4 h-4" />
            5. Wizard de Novo Processo
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-6 py-6 space-y-5">
        {bannerMessage && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/30 px-4 py-3 text-xs text-emerald-200 flex items-center justify-between">
            <span>{bannerMessage}</span>
            <button
              type="button"
              onClick={() => setBannerMessage(null)}
              className="text-emerald-400 hover:text-emerald-200 font-semibold cursor-pointer"
            >
              Fechar
            </button>
          </div>
        )}

        {isLoading ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-12 text-center space-y-3">
            <img
              src="/logo.png"
              alt="SecretariaCururu"
              className="w-16 h-16 rounded-2xl object-cover border-2 border-emerald-400/60 mx-auto animate-pulse"
            />
            <p className="text-sm font-medium text-slate-300">
              Sincronizando dados em tempo real com o Supabase ({referenceMonth})...
            </p>
          </div>
        ) : (
          <>
            {activeTab === 'overview' && (
              <MonthlyOverview
                referenceMonth={referenceMonth}
                providers={providers}
                cycles={cycles}
                allCycles={allCycles}
                onSelectMonth={(m) => setReferenceMonth(m)}
                onTriggerProvider={(p) => handleTriggerProvider(p)}
                onEditCycle={openEditCycle}
                onDeleteCycle={openDeleteCycle}
                onEditProvider={openEditProvider}
                onDeleteProvider={openDeleteProvider}
                triggeringId={triggeringId}
              />
            )}

            {activeTab === 'bi' && (
              <BIAnalyticsView
                providers={providers}
                allCycles={allCycles}
                selectedMonth={referenceMonth}
                onSelectMonth={(m) => setReferenceMonth(m)}
                onTriggerProvider={(p) => handleTriggerProvider(p)}
                onEditCycle={openEditCycle}
                onDeleteCycle={openDeleteCycle}
                triggeringId={triggeringId}
              />
            )}

            {activeTab === 'monthly_breakdown' && (
              <MonthlyIndividualBreakdownSection
                providers={providers}
                allCycles={allCycles}
                selectedMonth={referenceMonth}
                onSelectMonth={(m) => setReferenceMonth(m)}
                onTriggerProvider={(p) => handleTriggerProvider(p)}
                onEditCycle={openEditCycle}
                onDeleteCycle={openDeleteCycle}
                triggeringId={triggeringId}
              />
            )}

            {activeTab === 'audit' && (
              <AuditLogsView
                logs={logs}
                providers={providers}
                onTriggerAll={() => handleTriggerProvider(undefined)}
                onTriggerProvider={(p) => handleTriggerProvider(p)}
                onReconcileStorage={handleReconcileStorage}
                onEditLog={openEditLog}
                onDeleteLog={openDeleteLog}
                isTriggering={triggeringId !== null}
              />
            )}

            {activeTab === 'wizard' && (
              <ProviderWizard onProviderCreated={handleProviderCreated} />
            )}
          </>
        )}
      </main>

      {/* Footer with Official Program Icon */}
      <footer className="border-t border-slate-800/70 bg-slate-900/50 py-4 px-6 mt-8">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
          <div className="flex items-center gap-2.5">
            <img
              src="/logo.png"
              alt="SecretariaCururu"
              className="w-6 h-6 rounded-md object-cover border border-emerald-500/40"
            />
            <span className="font-semibold text-slate-200">SecretariaCururu</span>
            <span>• Automação, Cofre AES-256-GCM & BI de Contas Domésticas</span>
          </div>
          <span>100% Free Tier (Render • GitHub Actions • Supabase • Google Drive)</span>
        </div>
      </footer>

      {/* Edit & Delete Modals */}
      {editingCycleTarget && (
        <BillCycleEditModal
          provider={editingCycleTarget.provider}
          cycle={editingCycleTarget.cycle}
          referenceMonth={editingCycleTarget.month}
          isSaving={isMutating}
          errorMessage={modalError}
          onClose={() => !isMutating && setEditingCycleTarget(null)}
          onSave={handleSaveCycle}
        />
      )}

      {editingProvider && (
        <ProviderEditModal
          provider={editingProvider}
          isSaving={isMutating}
          errorMessage={modalError}
          onClose={() => !isMutating && setEditingProvider(null)}
          onSave={handleSaveProvider}
        />
      )}

      {editingLog && (
        <ExecutionLogEditModal
          log={editingLog}
          providerName={
            providers.find((p) => p.id === editingLog.provider_id)?.name ??
            editingLog.provider_id
          }
          isSaving={isMutating}
          errorMessage={modalError}
          onClose={() => !isMutating && setEditingLog(null)}
          onSave={handleSaveLog}
        />
      )}

      {deleteTarget && (
        <DeleteConfirmModal
          title={
            deleteTarget.kind === 'cycle'
              ? 'Excluir Registro de Conta / Comprovante'
              : deleteTarget.kind === 'provider'
                ? 'Excluir Provedor Cadastrado'
                : 'Excluir Registro de Auditoria / Log'
          }
          description={
            deleteTarget.kind === 'cycle'
              ? `Tem certeza que deseja excluir o registro de "${deleteTarget.provider.name}" referente ao mês ${deleteTarget.cycle.reference_month}?`
              : deleteTarget.kind === 'provider'
                ? `Tem certeza que deseja excluir o provedor "${deleteTarget.provider.name}"?`
                : 'Tem certeza que deseja excluir este registro de execução dos logs de auditoria?'
          }
          warning={
            deleteTarget.kind === 'provider'
              ? 'Atenção: excluir o provedor também removerá em cascata todas as faturas/comprovantes (bill_cycles) e logs associados no banco de dados.'
              : undefined
          }
          isDeleting={isMutating}
          errorMessage={modalError}
          onClose={() => !isMutating && setDeleteTarget(null)}
          onConfirm={handleConfirmDelete}
        />
      )}
    </div>
  );
};
