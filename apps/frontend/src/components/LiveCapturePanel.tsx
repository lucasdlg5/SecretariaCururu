import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
} from 'lucide-react';
import type { LiveCaptureLogLine, LiveCaptureRun } from '@secretaria/shared';

export interface LiveCapturePanelProps {
  run: LiveCaptureRun;
  defaultOpen?: boolean;
  onToggle?: (open: boolean) => void;
  compact?: boolean;
}

const LOG_LEVEL_CLASS: Record<LiveCaptureLogLine['level'], string> = {
  info: 'text-slate-300',
  warn: 'text-amber-300',
  error: 'text-rose-300',
  success: 'text-emerald-300',
};

function formatTimeBr(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return timestamp;
  }
  return date.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function getStatusLabel(run: LiveCaptureRun): string {
  if (run.state === 'queued') return 'Na fila...';
  if (run.state === 'running') {
    return run.currentStep > 0 && run.totalSteps > 0
      ? `Rodando • Passo ${run.currentStep}/${run.totalSteps}`
      : 'Rodando...';
  }
  if (run.state === 'completed') return 'Concluído';
  return 'Falhou';
}

function getContainerTone(state: LiveCaptureRun['state']): string {
  switch (state) {
    case 'queued':
      return 'border-sky-500/35 bg-sky-950/20';
    case 'running':
      return 'border-emerald-500/40 bg-emerald-950/20';
    case 'completed':
      return 'border-emerald-500/30 bg-slate-900/80';
    case 'failed':
      return 'border-rose-500/35 bg-rose-950/20';
  }
}

function getStatusPillTone(state: LiveCaptureRun['state']): string {
  switch (state) {
    case 'queued':
      return 'bg-sky-500/15 text-sky-300 border-sky-500/30';
    case 'running':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
    case 'completed':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
    case 'failed':
      return 'bg-rose-500/15 text-rose-300 border-rose-500/30';
  }
}

export const LiveCapturePanel: React.FC<LiveCapturePanelProps> = ({
  run,
  defaultOpen,
  onToggle,
  compact = false,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(Boolean(defaultOpen));
  const logContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (defaultOpen !== undefined) {
      setIsOpen(defaultOpen);
    }
  }, [defaultOpen]);

  useEffect(() => {
    if (isOpen && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [run.logs.length, isOpen]);

  const isActive = run.state === 'queued' || run.state === 'running';
  const statusLabel = getStatusLabel(run);

  const handleNativeToggle = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    const nextOpen = e.currentTarget.open;
    if (nextOpen !== isOpen) {
      setIsOpen(nextOpen);
      onToggle?.(nextOpen);
    }
  };

  return (
    <details
      className={`cururu-live-details rounded-xl border ${getContainerTone(
        run.state
      )} overflow-hidden`}
      open={isOpen}
      onToggle={handleNativeToggle}
    >
      <summary
        className={`flex items-center justify-between gap-2 select-none hover:bg-slate-800/30 transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-emerald-400 ${
          compact ? 'px-3 py-2 text-xs' : 'px-4 py-3 text-xs'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <ChevronRight
            className="cururu-chevron w-3.5 h-3.5 text-slate-400 shrink-0"
            aria-hidden="true"
          />

          {isActive ? (
            <progress
              className="cururu-spinner"
              aria-label={
                run.state === 'queued' ? 'Captura na fila' : 'Captura em andamento'
              }
            />
          ) : run.state === 'completed' ? (
            <CheckCircle2
              className="w-3.5 h-3.5 text-emerald-400 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <AlertCircle
              className="w-3.5 h-3.5 text-rose-400 shrink-0"
              aria-hidden="true"
            />
          )}

          {!compact && (
            <span className="font-semibold text-white shrink-0">
              {run.providerName}
            </span>
          )}

          <span
            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border whitespace-nowrap shrink-0 ${getStatusPillTone(
              run.state
            )}`}
          >
            {statusLabel}
          </span>

          {run.currentStepLabel && (
            <span
              className="text-slate-300 truncate min-w-0"
              title={run.currentStepLabel}
            >
              {run.currentStepLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="text-[11px] font-medium text-sky-300 underline decoration-sky-500/40 underline-offset-2 whitespace-nowrap">
            {isActive ? 'Ver rodando' : 'Ver logs'}
          </span>

          {run.githubRunUrl && (
            <a
              href={run.githubRunUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
              title="Abrir execução no GitHub Actions"
              aria-label={`Abrir execução de ${run.providerName} no GitHub Actions`}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] bg-slate-900/80 hover:bg-slate-800 text-slate-200 border border-slate-700 transition-colors"
            >
              Actions
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
            </a>
          )}
        </div>
      </summary>

      <div className={compact ? 'px-3 pb-3 pt-1' : 'px-4 pb-4 pt-1'}>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400 mb-1.5 px-1">
          <span>
            Ciclo <span className="font-mono text-slate-300">{run.referenceMonth}</span>
            {run.githubRunId ? ` • Run #${run.githubRunId}` : ''}
          </span>
          <span>
            Início {formatTimeBr(run.startedAt)} • Atualizado{' '}
            {formatTimeBr(run.updatedAt)}
          </span>
        </div>

        <div
          ref={logContainerRef}
          role="log"
          aria-live="polite"
          aria-label={`Logs ao vivo de ${run.providerName}`}
          className="max-h-60 overflow-y-auto rounded-lg bg-slate-950/90 border border-slate-800/80 p-3 font-mono text-[11px] space-y-1.5"
        >
          {run.logs.length === 0 ? (
            <p className="text-slate-400 italic">
              Aguardando início do runner no GitHub Actions...
            </p>
          ) : (
            run.logs.map((line, index) => (
              <div
                key={`${line.timestamp}-${index}`}
                className="flex items-start gap-2 leading-relaxed"
              >
                <span className="text-slate-500 shrink-0">
                  [{formatTimeBr(line.timestamp)}]
                </span>
                {line.step && (
                  <span className="px-1.5 py-0 rounded bg-slate-800 text-sky-300 border border-slate-700 shrink-0 text-[10px]">
                    {line.step}
                  </span>
                )}
                <span className={`${LOG_LEVEL_CLASS[line.level]} break-words`}>
                  {line.message}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </details>
  );
};
