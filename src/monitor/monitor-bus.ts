/**
 * Canal de eventos do monitoramento. Qualquer parte da API registra um evento chamando
 * monitor(...) sem depender de injeção (filtro global, gateway, funções soltas). Nunca lança:
 * falha no monitoramento não pode atrapalhar login, voto ou sessão.
 */
export type MonitorLevel = 'info' | 'warn' | 'error' | 'critical';

export interface MonitorInput {
  kind: string;
  level: MonitorLevel;
  message: string;
  chamberId?: string | null;
  userId?: string | null;
  ip?: string | null;
  detail?: Record<string, any> | null;
}

let sink: ((e: MonitorInput) => void) | null = null;
let flusher: (() => Promise<void>) | null = null;
const early: MonitorInput[] = [];

export function monitor(e: MonitorInput): void {
  try {
    if (sink) sink(e);
    else if (early.length < 200) early.push(e);
  } catch { /* monitoramento nunca derruba a requisição */ }
}

export function setMonitorSink(fn: (e: MonitorInput) => void, flush: () => Promise<void>): void {
  sink = fn;
  flusher = flush;
  for (const e of early.splice(0)) fn(e);
}

/** Grava o que estiver pendente (usado antes de o processo sair). */
export async function flushMonitor(): Promise<void> {
  try { await flusher?.(); } catch { /* ignore */ }
}

/** "abc@x.com" → "abc***": identifica a tentativa sem guardar o que foi digitado inteiro. */
export function maskIdentifier(v: unknown): string {
  const s = String(v ?? '').trim();
  return s.length <= 3 ? '***' : `${s.slice(0, 3)}***`;
}
