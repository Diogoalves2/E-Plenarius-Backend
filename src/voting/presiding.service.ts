import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { mesaRank } from '../common/legislative';
import { VotingGateway } from './voting.gateway';

export type PresidingRole = 'presidente' | 'vice_presidente' | 'secretario_1' | 'secretario_2';

export interface Presiding {
  sessionId: string;
  userId: string;
  name: string;
  role: PresidingRole;
  cargo: string;
}

const RANK_ROLE: PresidingRole[] = ['presidente', 'vice_presidente', 'secretario_1', 'secretario_2'];
const CARGO: Record<PresidingRole, string> = {
  presidente: 'Presidente', vice_presidente: 'Vice-presidente',
  secretario_1: '1º Secretário', secretario_2: '2º Secretário',
};

/** Tablet "na sessão": heartbeat recente (a cada 60 s; 150 s tolera ~2 perdidos) e sem logout depois dele. */
const HEARTBEAT_WINDOW_S = 150;
const TICK_MS = 5_000;

/**
 * Quem preside a sessão no app dos tablets, reavaliado sempre:
 * presidente → vice-presidente → 1º secretário → 2º secretário, o primeiro que estiver
 * NA SESSÃO agora = presença confirmada (sai no logout) + conectado: heartbeat recente do tablet
 * ou socket aberto na sala da sessão (tablet ou painel web, ex.: presidente conduzindo pelo painel).
 * Mudou → emite `session:presiding` para a sala da sessão.
 */
@Injectable()
export class PresidingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PresidingService.name);
  private readonly last = new Map<string, string | null>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly gateway: VotingGateway,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => { this.tick().catch(e => this.logger.warn(`presiding tick: ${e?.message ?? e}`)); }, TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * @param requireLive false = ignora a conexão do tablet (só presença). Usado na regra regimental
   *   de voto quando ninguém da Mesa está conectado, para não deixar a regra sem dono.
   */
  async resolve(sessionId: string, requireLive = true): Promise<Presiding | null> {
    const rows: { id: string; name: string; role: string; title: string | null; beat: boolean }[] = await this.dataSource.query(
      `SELECT u.id, u.name, u.role, u.title,
              EXISTS (SELECT 1 FROM devices d
                       WHERE d."lastUserId"::text = u.id::text
                         AND d."lastHeartbeatAt" > now() - make_interval(secs => $2)
                         AND (d."loggedOutAt" IS NULL OR d."loggedOutAt" < d."lastHeartbeatAt")) AS beat
         FROM session_presences p JOIN users u ON u.id = p."userId"
        WHERE p."sessionId" = $1 AND u."isActive" = true`,
      [sessionId, HEARTBEAT_WINDOW_S],
    );
    const best = rows
      .map(r => ({ ...r, rank: mesaRank(r) }))
      .filter(r => r.rank <= 3 && (!requireLive || r.beat || this.gateway.hasUserSocket(sessionId, r.id)))
      .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name, 'pt-BR'))[0];
    if (!best) return null;
    const role = RANK_ROLE[best.rank];
    return { sessionId, userId: best.id, name: best.name, role, cargo: best.title?.trim() || CARGO[role] };
  }

  /** Reavalia agora (ex.: presença confirmada/removida) e avisa os tablets se mudou. */
  async refresh(sessionId: string): Promise<void> {
    const p = await this.resolve(sessionId);
    const id = p?.userId ?? null;
    if (this.last.has(sessionId) && this.last.get(sessionId) === id) return;
    const before = this.last.get(sessionId);
    this.last.set(sessionId, id);
    this.gateway.emitToSession(sessionId, 'session:presiding', p ?? { sessionId, userId: null });
    if (before !== undefined) this.logger.log(`sessão ${sessionId}: preside agora ${p ? `${p.cargo} ${p.name}` : 'ninguém da Mesa'}`);
  }

  private async tick() {
    const live: { id: string }[] = await this.dataSource.query(`SELECT id FROM sessions WHERE status = 'em_andamento'`);
    const ids = new Set(live.map(s => s.id));
    for (const k of [...this.last.keys()]) if (!ids.has(k)) this.last.delete(k);
    for (const id of ids) await this.refresh(id);
  }
}
