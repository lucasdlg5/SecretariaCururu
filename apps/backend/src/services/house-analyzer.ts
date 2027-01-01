import {
  type AnomalyInsight,
  type AnomalySeverity,
  type BillCategory,
  type BillCycleRow,
  type BillProviderRow,
  type BillSplitSummary,
  type TypedSupabaseClient,
  formatDateBr,
  formatReferenceMonth,
  toSaoPauloDate,
} from '@secretaria/shared';

export interface HouseContextSnapshot {
  referenceMonth: string;
  previousMonth: string;
  providers: BillProviderRow[];
  currentCycles: BillCycleRow[];
  previousCycles: BillCycleRow[];
  allCycles: BillCycleRow[];
  split: BillSplitSummary;
  previousSplit: BillSplitSummary;
  anomalies: AnomalyInsight[];
}

const UTILITY_CATEGORIES = new Set<BillCategory>(['LUZ', 'AGUA', 'GAS']);
const FIXED_BILL_CATEGORIES = new Set<BillCategory>([
  'INTERNET',
  'CONDOMINIO',
  'ALUGUEL',
]);

const SEVERITY_RANK: Record<AnomalySeverity, number> = {
  alert: 0,
  warning: 1,
  info: 2,
};

function getPreviousMonthKey(referenceMonth: string): string {
  const [yearStr, monthStr] = referenceMonth.split('-');
  const year = Number.parseInt(yearStr, 10);
  const month = Number.parseInt(monthStr, 10);
  if (!Number.isFinite(year) || !Number.isFinite(month)) {
    return referenceMonth;
  }
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  return `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return sorted[mid];
}

function formatBrDate(isoDate: string): string {
  return formatDateBr(isoDate, { withYear: true });
}

function formatBrlPlain(cents: number): string {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(cents / 100);
}

function getUtilityCauseHint(category: BillCategory): string {
  switch (category) {
    case 'LUZ':
      return 'checar instalação elétrica, chuveiro/eletrodoméstico, bandeira tarifária ou salto de ICMS (>200 kWh)';
    case 'AGUA':
      return 'possível vazamento ou leitura acumulada';
    case 'GAS':
      return 'possível vazamento, aquecedor ou reajuste tarifário';
    default:
      return 'conferir a fatura para entender a variação';
  }
}

function normalizeTariffFlag(raw: string | null | undefined): string {
  return (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
}

function getTariffFlagSeverityRank(flag: string): number {
  const norm = normalizeTariffFlag(flag);
  if (!norm) return -1;
  if (norm.includes('VERMELH') && (norm.includes('2') || norm.includes('II'))) return 3;
  if (norm.includes('VERMELH')) return 2;
  if (norm.includes('AMAREL')) return 1;
  if (norm.includes('VERDE')) return 0;
  return -1;
}

/**
 * Computes the exact 50/50 split between Rezno and Asminn for a given reference month,
 * including paid/open totals and active providers still missing an invoice or receipt.
 */
export function computeMonthlySplit(
  providers: BillProviderRow[],
  cycles: BillCycleRow[],
  referenceMonth: string
): BillSplitSummary {
  const monthCycles = cycles.filter((c) => c.reference_month === referenceMonth);
  const cycleByProvider = new Map<string, BillCycleRow>();
  for (const cycle of monthCycles) {
    cycleByProvider.set(cycle.provider_id, cycle);
  }

  let totalCents = 0;
  let paidCents = 0;
  let paidCount = 0;

  for (const cycle of cycleByProvider.values()) {
    const amount = Math.max(0, cycle.amount_cents ?? 0);
    totalCents += amount;
    if (cycle.status === 'PAID_RECONCILED') {
      paidCents += amount;
      paidCount += 1;
    }
  }

  const openCents = Math.max(0, totalCents - paidCents);
  const reznoShareCents = Math.floor(totalCents / 2);
  const asminnShareCents = totalCents - reznoShareCents;

  const knownProviderIds = new Set(providers.map((p) => p.id));
  const visibleProviders = providers.filter(
    (p) => p.is_active || cycleByProvider.has(p.id)
  );
  const extraCycleProvidersCount = [...cycleByProvider.keys()].filter(
    (id) => !knownProviderIds.has(id)
  ).length;

  const missingProviders = providers
    .filter((p) => {
      if (!p.is_active) return false;
      const cycle = cycleByProvider.get(p.id);
      return (
        !cycle ||
        (cycle.status !== 'PDF_CAPTURED' && cycle.status !== 'PAID_RECONCILED')
      );
    })
    .map((p) => p.name)
    .sort((a, b) => a.localeCompare(b, 'pt-BR'));

  return {
    referenceMonth,
    totalCents,
    paidCents,
    openCents,
    reznoShareCents,
    asminnShareCents,
    paidCount,
    totalProvidersCount: visibleProviders.length + extraCycleProvidersCount,
    missingProviders,
  };
}

/**
 * Analyzes household bill cycles for a target month against up to 6 prior months
 * of each provider's history to detect cost spikes, consumption surges, tariff shifts,
 * fixed-bill changes, missing bills, and upcoming/overdue due dates.
 */
export function analyzeHouseAnomalies(
  providers: BillProviderRow[],
  allCycles: BillCycleRow[],
  targetMonth: string,
  now: Date = new Date()
): AnomalyInsight[] {
  const insights: AnomalyInsight[] = [];
  const currentCalendarMonth = formatReferenceMonth(now);
  const todayBr = toSaoPauloDate(now.toISOString()) ?? now.toISOString().slice(0, 10);
  const [todayY, todayM, todayD] = todayBr
    .split('-')
    .map((n) => Number.parseInt(n, 10));
  const todayUtcMs = Date.UTC(todayY, todayM - 1, todayD);

  const cyclesByProvider = new Map<string, BillCycleRow[]>();
  for (const cycle of allCycles) {
    const list = cyclesByProvider.get(cycle.provider_id) ?? [];
    list.push(cycle);
    cyclesByProvider.set(cycle.provider_id, list);
  }

  for (const provider of providers) {
    const providerCycles = cyclesByProvider.get(provider.id) ?? [];
    const currentCycle = providerCycles.find(
      (c) => c.reference_month === targetMonth
    );

    if (!provider.is_active && !currentCycle) {
      continue;
    }

    const priorCycles = providerCycles
      .filter((c) => c.reference_month < targetMonth)
      .sort((a, b) => b.reference_month.localeCompare(a.reference_month))
      .slice(0, 6);

    const priorAmounts = priorCycles
      .map((c) => c.amount_cents)
      .filter((v): v is number => typeof v === 'number' && v > 0);
    const baselineAmountRaw = computeMedian(priorAmounts);
    const baselineAmountCents =
      baselineAmountRaw !== null ? Math.round(baselineAmountRaw) : null;

    // 1. Utility AMOUNT_SPIKE (LUZ, AGUA, GAS)
    if (
      UTILITY_CATEGORIES.has(provider.category) &&
      currentCycle?.amount_cents != null &&
      currentCycle.amount_cents > 0 &&
      baselineAmountCents != null &&
      baselineAmountCents > 0
    ) {
      const deltaCents = currentCycle.amount_cents - baselineAmountCents;
      const percent = (deltaCents / baselineAmountCents) * 100;
      const roundedPercent = Math.round(percent * 10) / 10;

      if (percent >= 35 && deltaCents >= 3000) {
        insights.push({
          providerId: provider.id,
          providerName: provider.name,
          category: provider.category,
          referenceMonth: targetMonth,
          severity: 'alert',
          kind: 'AMOUNT_SPIKE',
          currentAmountCents: currentCycle.amount_cents,
          baselineAmountCents,
          percentChange: roundedPercent,
          summary: `${provider.name} veio em ${formatBrlPlain(currentCycle.amount_cents)}, +${roundedPercent.toFixed(1)}% (+${formatBrlPlain(deltaCents)}) acima da mediana de ${formatBrlPlain(baselineAmountCents)}.`,
          possibleCauseHint: getUtilityCauseHint(provider.category),
        });
      } else if (percent >= 20 && deltaCents >= 2000) {
        insights.push({
          providerId: provider.id,
          providerName: provider.name,
          category: provider.category,
          referenceMonth: targetMonth,
          severity: 'warning',
          kind: 'AMOUNT_SPIKE',
          currentAmountCents: currentCycle.amount_cents,
          baselineAmountCents,
          percentChange: roundedPercent,
          summary: `${provider.name} subiu para ${formatBrlPlain(currentCycle.amount_cents)}, +${roundedPercent.toFixed(1)}% (+${formatBrlPlain(deltaCents)}) acima da mediana de ${formatBrlPlain(baselineAmountCents)}.`,
          possibleCauseHint: getUtilityCauseHint(provider.category),
        });
      }
    }

    // 2. CONSUMPTION_SPIKE (kWh / m³ / etc.)
    if (
      currentCycle?.consumption_value != null &&
      currentCycle.consumption_value > 0
    ) {
      const currentUnit = (currentCycle.consumption_unit ?? '').trim().toLowerCase();
      const priorConsumptions = priorCycles
        .filter((c) => {
          if (c.consumption_value == null || c.consumption_value <= 0) return false;
          if (!currentUnit) return true;
          const priorUnit = (c.consumption_unit ?? '').trim().toLowerCase();
          return !priorUnit || priorUnit === currentUnit;
        })
        .map((c) => c.consumption_value as number);

      const baselineConsumption = computeMedian(priorConsumptions);
      if (baselineConsumption != null && baselineConsumption > 0) {
        const consPct =
          ((currentCycle.consumption_value - baselineConsumption) /
            baselineConsumption) *
          100;
        if (consPct >= 20) {
          const roundedConsPct = Math.round(consPct * 10) / 10;
          const unitLabel = currentCycle.consumption_unit?.trim()
            ? ` ${currentCycle.consumption_unit.trim()}`
            : '';
          insights.push({
            providerId: provider.id,
            providerName: provider.name,
            category: provider.category,
            referenceMonth: targetMonth,
            severity: consPct >= 35 ? 'alert' : 'warning',
            kind: 'CONSUMPTION_SPIKE',
            currentAmountCents: currentCycle.amount_cents ?? null,
            baselineAmountCents,
            percentChange: roundedConsPct,
            summary: `Consumo de ${provider.name} saltou para ${currentCycle.consumption_value}${unitLabel} (+${roundedConsPct.toFixed(1)}% vs mediana de ${Math.round(baselineConsumption * 100) / 100}${unitLabel}).`,
            possibleCauseHint: UTILITY_CATEGORIES.has(provider.category)
              ? getUtilityCauseHint(provider.category)
              : 'verificar uso fora do padrão no período',
          });
        }
      }
    }

    // 3. TARIFF_JUMP (unit tariff >= +10% or tariff_flag change)
    if (currentCycle) {
      const priorTariffs = priorCycles
        .map((c) => c.unit_tariff_brl)
        .filter((v): v is number => typeof v === 'number' && v > 0);
      const baselineTariff = computeMedian(priorTariffs);
      let tariffPercentJump: number | null = null;

      if (
        currentCycle.unit_tariff_brl != null &&
        currentCycle.unit_tariff_brl > 0 &&
        baselineTariff != null &&
        baselineTariff > 0
      ) {
        const pct =
          ((currentCycle.unit_tariff_brl - baselineTariff) / baselineTariff) * 100;
        if (pct >= 10) {
          tariffPercentJump = Math.round(pct * 10) / 10;
        }
      }

      const currentFlagRaw = currentCycle.tariff_flag?.trim() ?? '';
      const currentFlagNorm = normalizeTariffFlag(currentFlagRaw);
      const priorFlagCycle = priorCycles.find(
        (c) => (c.tariff_flag ?? '').trim().length > 0
      );
      const priorFlagRaw = priorFlagCycle?.tariff_flag?.trim() ?? '';
      const priorFlagNorm = normalizeTariffFlag(priorFlagRaw);
      const flagChanged =
        Boolean(currentFlagNorm) &&
        Boolean(priorFlagNorm) &&
        currentFlagNorm !== priorFlagNorm;

      if (tariffPercentJump !== null || flagChanged) {
        const parts: string[] = [];
        let severity: AnomalySeverity = 'info';

        if (tariffPercentJump !== null && baselineTariff !== null) {
          parts.push(
            `tarifa unitária subiu +${tariffPercentJump.toFixed(1)}% (de ${baselineTariff.toFixed(4)} para ${currentCycle.unit_tariff_brl!.toFixed(4)})`
          );
          severity = tariffPercentJump >= 25 ? 'alert' : 'warning';
        }

        if (flagChanged) {
          parts.push(`bandeira tarifária mudou de ${priorFlagRaw} para ${currentFlagRaw}`);
          const prevRank = getTariffFlagSeverityRank(priorFlagRaw);
          const curRank = getTariffFlagSeverityRank(currentFlagRaw);
          if (curRank > prevRank) {
            severity = severity === 'alert' ? 'alert' : 'warning';
          } else if (tariffPercentJump === null) {
            severity = 'info';
          }
        }

        insights.push({
          providerId: provider.id,
          providerName: provider.name,
          category: provider.category,
          referenceMonth: targetMonth,
          severity,
          kind: 'TARIFF_JUMP',
          currentAmountCents: currentCycle.amount_cents ?? null,
          baselineAmountCents,
          percentChange: tariffPercentJump,
          summary: `${provider.name}: ${parts.join(' e ')}.`,
          possibleCauseHint:
            'reajuste tarifário ou mudança de bandeira impactou o valor da conta',
        });
      }
    }

    // 4. FIXED_BILL_CHANGE (INTERNET, CONDOMINIO, ALUGUEL)
    if (
      FIXED_BILL_CATEGORIES.has(provider.category) &&
      currentCycle?.amount_cents != null &&
      currentCycle.amount_cents > 0 &&
      baselineAmountCents != null &&
      baselineAmountCents > 0
    ) {
      const deltaCents = currentCycle.amount_cents - baselineAmountCents;
      const absDeltaCents = Math.abs(deltaCents);
      const signedPercent = (deltaCents / baselineAmountCents) * 100;
      const absPercent = Math.abs(signedPercent);

      if (absPercent >= 5 && absDeltaCents >= 1000) {
        const roundedPercent = Math.round(signedPercent * 10) / 10;
        const direction = deltaCents > 0 ? 'subiu' : 'caiu';
        const sign = deltaCents > 0 ? '+' : '';
        insights.push({
          providerId: provider.id,
          providerName: provider.name,
          category: provider.category,
          referenceMonth: targetMonth,
          severity: deltaCents > 0 ? 'warning' : 'info',
          kind: 'FIXED_BILL_CHANGE',
          currentAmountCents: currentCycle.amount_cents,
          baselineAmountCents,
          percentChange: roundedPercent,
          summary: `${provider.name} (conta fixa) ${direction} para ${formatBrlPlain(currentCycle.amount_cents)} (${sign}${roundedPercent.toFixed(1)}% vs mediana de ${formatBrlPlain(baselineAmountCents)}).`,
          possibleCauseHint:
            deltaCents > 0
              ? 'checar reajuste contratual, taxa extra, multa ou fim de desconto'
              : 'possível desconto ou estorno aplicado neste ciclo',
        });
      }
    }

    // 5. MISSING_BILL
    const isMissingEligible =
      targetMonth < currentCalendarMonth ||
      (targetMonth === currentCalendarMonth &&
        todayD >= provider.trigger_day);

    if (
      provider.is_active &&
      isMissingEligible &&
      (!currentCycle ||
        (currentCycle.status !== 'PDF_CAPTURED' &&
          currentCycle.status !== 'PAID_RECONCILED'))
    ) {
      const isPastMonth = targetMonth < currentCalendarMonth;
      insights.push({
        providerId: provider.id,
        providerName: provider.name,
        category: provider.category,
        referenceMonth: targetMonth,
        severity: isPastMonth ? 'alert' : 'warning',
        kind: 'MISSING_BILL',
        currentAmountCents: currentCycle?.amount_cents ?? null,
        baselineAmountCents,
        percentChange: null,
        summary: `${provider.name} ainda não tem fatura capturada nem comprovante pago em ${targetMonth}.`,
        possibleCauseHint:
          provider.mode === 'MANUAL_REMINDER'
            ? 'conta de envio manual — basta mandar a fatura ou comprovante aqui no grupo'
            : 'verificar o portal da concessionária ou disparar /rodar',
      });
    }

    // 6. DUE_SOON (overdue or within 5 days of now)
    if (
      currentCycle &&
      currentCycle.status !== 'PAID_RECONCILED' &&
      currentCycle.due_date &&
      /^\d{4}-\d{2}-\d{2}$/.test(currentCycle.due_date)
    ) {
      const [y, m, d] = currentCycle.due_date
        .split('-')
        .map((n) => Number.parseInt(n, 10));
      const dueUtcMs = Date.UTC(y, m - 1, d);
      const daysUntilDue = Math.round((dueUtcMs - todayUtcMs) / 86_400_000);

      if (daysUntilDue <= 5) {
        const dueLabel = formatBrDate(currentCycle.due_date);
        if (daysUntilDue < 0) {
          insights.push({
            providerId: provider.id,
            providerName: provider.name,
            category: provider.category,
            referenceMonth: targetMonth,
            severity: 'alert',
            kind: 'DUE_SOON',
            currentAmountCents: currentCycle.amount_cents ?? null,
            baselineAmountCents,
            percentChange: null,
            summary: `${provider.name} venceu há ${Math.abs(daysUntilDue)} dia(s) (${dueLabel}) e segue em aberto.`,
            possibleCauseHint: 'confirmar se já foi paga e enviar o comprovante para evitar juros',
          });
        } else if (daysUntilDue === 0) {
          insights.push({
            providerId: provider.id,
            providerName: provider.name,
            category: provider.category,
            referenceMonth: targetMonth,
            severity: 'alert',
            kind: 'DUE_SOON',
            currentAmountCents: currentCycle.amount_cents ?? null,
            baselineAmountCents,
            percentChange: null,
            summary: `${provider.name} vence hoje (${dueLabel}) e ainda não consta como paga.`,
            possibleCauseHint: 'lembrar de pagar hoje e mandar o comprovante aqui',
          });
        } else {
          insights.push({
            providerId: provider.id,
            providerName: provider.name,
            category: provider.category,
            referenceMonth: targetMonth,
            severity: 'warning',
            kind: 'DUE_SOON',
            currentAmountCents: currentCycle.amount_cents ?? null,
            baselineAmountCents,
            percentChange: null,
            summary: `${provider.name} vence em ${daysUntilDue} dia(s) (${dueLabel}).`,
            possibleCauseHint: 'já deixar programado para não atrasar',
          });
        }
      }
    }
  }

  return insights.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const pctDiff =
      Math.abs(b.percentChange ?? 0) - Math.abs(a.percentChange ?? 0);
    if (pctDiff !== 0) return pctDiff;
    return a.providerName.localeCompare(b.providerName, 'pt-BR');
  });
}

/**
 * Loads a sanitized household context snapshot from Supabase without ever querying `encrypted_secrets`.
 */
export async function buildHouseContextSnapshot(
  supabase: TypedSupabaseClient,
  targetMonth?: string,
  now: Date = new Date()
): Promise<HouseContextSnapshot> {
  const referenceMonth =
    targetMonth && /^\d{4}-(0[1-9]|1[0-2])$/.test(targetMonth)
      ? targetMonth
      : formatReferenceMonth(now);
  const previousMonth = getPreviousMonthKey(referenceMonth);

  const [providersRes, cyclesRes] = await Promise.all([
    supabase
      .from('bill_providers')
      .select(
        'id, name, category, mode, is_active, trigger_day, due_day_default, portal_url, max_retry_days, created_at, updated_at'
      )
      .order('is_active', { ascending: false })
      .order('name'),
    supabase
      .from('bill_cycles')
      .select('*')
      .order('reference_month', { ascending: false })
      .limit(500),
  ]);

  if (providersRes.error) {
    throw new Error(`Falha ao carregar provedores: ${providersRes.error.message}`);
  }
  if (cyclesRes.error) {
    throw new Error(`Falha ao carregar ciclos: ${cyclesRes.error.message}`);
  }

  const providers: BillProviderRow[] = (providersRes.data ?? []).map((row) => ({
    ...row,
    workflow_steps: [],
    fallback_workflow_steps: [],
    encrypted_secrets: {},
  }));

  const allCycles = cyclesRes.data ?? [];
  const currentCycles = allCycles.filter((c) => c.reference_month === referenceMonth);
  const previousCycles = allCycles.filter((c) => c.reference_month === previousMonth);

  const split = computeMonthlySplit(providers, allCycles, referenceMonth);
  const previousSplit = computeMonthlySplit(providers, allCycles, previousMonth);
  const anomalies = analyzeHouseAnomalies(providers, allCycles, referenceMonth, now);

  return {
    referenceMonth,
    previousMonth,
    providers,
    currentCycles,
    previousCycles,
    allCycles,
    split,
    previousSplit,
    anomalies,
  };
}
