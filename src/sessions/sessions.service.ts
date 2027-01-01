import { Logger, OnModuleDestroy, OnModuleInit, Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Session } from './entities/session.entity';
import { SessionPresence } from './entities/session-presence.entity';
import { CreateSessionDto } from './dto/create-session.dto';
import { withPublicUser } from '../common/serialize';
import { VotingGateway } from '../voting/voting.gateway';
import { AuditService } from '../audit/audit.service';
import { ChambersService } from '../chambers/chambers.service';
import { PresidingService } from '../voting/presiding.service';
import { createHash } from 'crypto';
import { readFile, stat } from 'fs/promises';
import { join } from 'path';

const UPLOADS_DIR = process.env.UPLOADS_DIR || join(process.cwd(), 'uploads');

/** Assinaturas digitais de um PDF (dicionários /Sig com /ByteRange, padrão PAdES / gov.br / ICP-Brasil). */
export function countPdfSignatures(pdf: Buffer): number {
  const text = pdf.toString('latin1');
  if (!text.startsWith('%PDF-')) return 0;
  const ranges = text.match(/\/ByteRange\s*\[\s*\d+\s+\d+\s+\d+\s+\d+\s*\]/g)?.length ?? 0;
  const sigs = text.match(/\/SubFilter\s*\/(adbe\.pkcs7\.detached|adbe\.pkcs7\.sha1|ETSI\.CAdES\.detached|ETSI\.RFC3161)/g)?.length ?? 0;
  return Math.min(ranges, sigs);
}

@Injectable()
export class SessionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SessionsService.name);
  constructor(
    @InjectRepository(Session)
    private readonly sessionsRepo: Repository<Session>,
    @InjectRepository(SessionPresence)
    private readonly presenceRepo: Repository<SessionPresence>,
    private readonly gateway: VotingGateway,
    private readonly audit: AuditService,
    private readonly chambers: ChambersService,
    private readonly presiding: PresidingService,
  ) {}

  async create(dto: CreateSessionDto, createdById: string): Promise<Session> {
    const running = await this.sessionsRepo.findOne({
      where: { chamberId: dto.chamberId, status: 'em_andamento' },
    });
    if (running)
      throw new BadRequestException('Existe uma sessão em andamento. Encerre-a antes de criar uma nova.');
    const session = this.sessionsRepo.create({ ...dto, createdById });
    return this.sessionsRepo.save(session);
  }

  findByChamber(chamberId: string): Promise<Session[]> {
    return this.sessionsRepo.find({
      where: { chamberId },
      order: { date: 'DESC', number: 'DESC' },
    });
  }

  async findOne(id: string): Promise<Session> {
    const session = await this.sessionsRepo.findOne({ where: { id } });
    if (!session) throw new NotFoundException('Sessão não encontrada');
    return session;
  }

  async findActive(chamberId: string): Promise<Session | null> {
    return this.sessionsRepo.findOne({
      where: { chamberId, status: 'em_andamento' },
    });
  }

  async findCurrent(chamberId: string): Promise<Session | null> {
    const running = await this.sessionsRepo.findOne({
      where: { chamberId, status: 'em_andamento' },
    });
    if (running) return running;
    return this.sessionsRepo.findOne({
      where: { chamberId, status: 'agendada' },
      order: { date: 'ASC', number: 'ASC' },
    });
  }

  async start(id: string, userId: string): Promise<Session> {
    const session = await this.findOne(id);
    if (session.status !== 'agendada')
      throw new BadRequestException('Apenas sessões agendadas podem ser iniciadas');
    const { sessionPhases } = await this.chambers.getRules(session.chamberId);
    session.status = 'em_andamento';
    session.startedAt = new Date();
    session.phase = sessionPhases[0]?.key ?? null;
    session.phaseStartedAt = session.startedAt;
    const saved = await this.sessionsRepo.save(session);
    await this.audit.log({
      chamberId: session.chamberId, sessionId: id, userId, action: 'session:started',
      detail: { number: session.number, type: session.type, phase: session.phase },
    });
    this.gateway.emitToSession(id, 'session:phase', { sessionId: id, phase: session.phase, at: session.phaseStartedAt });
    return saved;
  }

  /** Avança/volta o roteiro da sessão (presidente). */
  async setPhase(id: string, phase: string, userId: string): Promise<Session> {
    const session = await this.findOne(id);
    if (session.status !== 'em_andamento') throw new BadRequestException('Sessão não está em andamento');
    const { sessionPhases } = await this.chambers.getRules(session.chamberId);
    const def = sessionPhases.find(p => p.key === phase);
    if (!def) throw new BadRequestException('Fase desconhecida no roteiro desta câmara');
    if (session.phase === phase) return session;
    const previous = session.phase;
    session.phase = phase;
    session.phaseStartedAt = new Date();
    const saved = await this.sessionsRepo.save(session);
    await this.audit.log({
      chamberId: session.chamberId, sessionId: id, userId, action: 'session:phase',
      detail: { phase, label: def.label, previous },
    });
    this.gateway.emitToSession(id, 'session:phase', { sessionId: id, phase, label: def.label, at: session.phaseStartedAt });
    return saved;
  }

  /**
   * Publica a ata assinada digitalmente (PDF exportado da ata, assinado no gov.br ou com
   * certificado ICP-Brasil e enviado por /upload/pdf). Só depois do encerramento.
   */
  async attachSignedAta(id: string, url: string, userId: string) {
    const session = await this.findOne(id);
    if (session.status !== 'encerrada') throw new BadRequestException('A ata assinada só pode ser enviada depois do encerramento da sessão.');
    const m = /^\/uploads\/(doc_[0-9a-f]{32}\.pdf)$/.exec(url ?? '');
    if (!m) throw new BadRequestException('Envie o PDF da ata pelo painel.');
    const path = join(UPLOADS_DIR, m[1]);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new BadRequestException('Arquivo da ata não encontrado. Envie novamente.');
    const pdf = await readFile(path);
    const signatures = countPdfSignatures(pdf);
    if (!signatures) {
      throw new BadRequestException('O PDF não tem assinatura digital. Assine a ata no gov.br (assinador.iti.br) ou com certificado ICP-Brasil e envie o arquivo assinado.');
    }
    const hash = createHash('sha256').update(pdf).digest('hex');
    const previous = session.ataSignedHash;
    session.ataSignedUrl = url;
    session.ataSignedHash = hash;
    session.ataSignedAt = new Date();
    session.ataSignatures = signatures;
    await this.sessionsRepo.save(session);
    await this.audit.log({
      chamberId: session.chamberId, sessionId: id, userId, action: 'ata:assinada',
      targetType: 'session', targetId: id,
      detail: { number: session.number, sha256: hash, assinaturas: signatures, bytes: pdf.length, substitui: previous ?? null },
    });
    return { ataSignedUrl: url, ataSignedHash: hash, ataSignedAt: session.ataSignedAt, ataSignatures: signatures };
  }

  async updateStream(id: string, dto: { youtubeUrl?: string; youtubeThumbnailUrl?: string }): Promise<Session> {
    const session = await this.findOne(id);
    if (dto.youtubeUrl !== undefined) session.youtubeUrl = dto.youtubeUrl;
    if (dto.youtubeThumbnailUrl !== undefined) session.youtubeThumbnailUrl = dto.youtubeThumbnailUrl;
    return this.sessionsRepo.save(session);
  }

  async end(id: string, userId: string | null, auto?: { idleHours: number; lastActivity: string }): Promise<Session> {
    const session = await this.findOne(id);
    if (session.status !== 'em_andamento')
      throw new BadRequestException('Sessão não está em andamento');
    session.status = 'encerrada';
    session.endedAt = new Date();
    session.phase = null;
    const saved = await this.sessionsRepo.save(session);
    const minutes = session.startedAt
      ? Math.round((session.endedAt.getTime() - new Date(session.startedAt).getTime()) / 60000)
      : null;
    await this.audit.log({
      chamberId: session.chamberId, sessionId: id, userId: userId ?? undefined,
      action: auto ? 'session:auto_ended' : 'session:ended',
      detail: { number: session.number, durationMin: minutes, ...(auto ?? {}) },
    });
    this.gateway.emitToSession(id, 'session:phase', { sessionId: id, phase: null, ended: true });
    return saved;
  }

  private idleTimer?: NodeJS.Timeout;

  /**
   * Sessão esquecida aberta permite presença/voto fora de hora. Encerra sozinha depois de
   * SESSION_IDLE_HOURS (padrão 12) sem nenhuma atividade: auditoria, presença ou voto.
   * Uma sessão longa mas ativa nunca é encerrada. 0 desliga.
   */
  onModuleInit() {
    const hours = Number(process.env.SESSION_IDLE_HOURS ?? 12);
    if (!(hours > 0)) return;
    const every = Math.min(10 * 60_000, Math.max(5_000, (hours * 3_600_000) / 4));
    const run = () => this.endIdleSessions(hours).catch(e => this.logger.error(`[sessão ociosa] ${e?.message}`));
    setTimeout(run, Math.min(every, 60_000));
    this.idleTimer = setInterval(run, every);
  }

  onModuleDestroy() {
    if (this.idleTimer) clearInterval(this.idleTimer);
  }

  async endIdleSessions(hours: number): Promise<string[]> {
    const rows: { id: string; last: string }[] = await this.sessionsRepo.query(
      `SELECT s.id, GREATEST(
          COALESCE(s."startedAt", s."createdAt"),
          COALESCE((SELECT MAX(a."createdAt") FROM audit_logs a WHERE a."sessionId"::text = s.id::text), 'epoch'),
          COALESCE((SELECT MAX(p."confirmedAt") FROM session_presences p WHERE p."sessionId"::text = s.id::text), 'epoch'),
          COALESCE((SELECT MAX(v."createdAt") FROM votes v WHERE v."sessionId"::text = s.id::text), 'epoch')
        ) AS last
         FROM sessions s WHERE s.status = 'em_andamento'`,
    );
    const ended: string[] = [];
    for (const r of rows) {
      if (Date.now() - new Date(r.last).getTime() < hours * 3_600_000) continue;
      await this.end(r.id, null, { idleHours: hours, lastActivity: new Date(r.last).toISOString() });
      this.logger.warn(`[sessão ociosa] sessão ${r.id} encerrada após ${hours}h sem atividade`);
      ended.push(r.id);
    }
    return ended;
  }

  async confirmPresence(sessionId: string, userId: string): Promise<SessionPresence> {
    const existing = await this.presenceRepo.findOne({ where: { sessionId, userId } });
    if (existing) return existing;
    const presence = this.presenceRepo.create({ sessionId, userId });
    const saved = await this.presenceRepo.save(presence);
    const session = await this.findOne(sessionId);
    await this.audit.log({ chamberId: session.chamberId, sessionId, userId, action: 'presence:confirmed' });
    const presentCount = await this.presenceRepo.count({ where: { sessionId } });
    this.gateway.emitToSession(sessionId, 'quorum:updated', { sessionId, presentCount, userId, action: 'added' });
    this.presiding.refresh(sessionId).catch(() => undefined);
    return saved;
  }

  /**
   * Presidente marca a presença de um membro pelo painel (além da automática pelo tablet).
   * Fica na auditoria como `presence:manual`, com o presidente como autor.
   */
  async markPresenceManually(sessionId: string, memberId: string, byUserId: string, ip?: string): Promise<SessionPresence> {
    const session = await this.findOne(sessionId);
    if (session.status !== 'em_andamento')
      throw new BadRequestException('A presença só pode ser marcada com a sessão em andamento.');
    const [member] = await this.presenceRepo.query(
      `SELECT id, role, "isActive", "chamberId" FROM users WHERE id = $1`, [memberId]);
    if (!member || String(member.chamberId) !== String(session.chamberId))
      throw new NotFoundException('Membro não encontrado nesta câmara');
    if (!member.isActive) throw new BadRequestException('Membro inativo não pode ter presença marcada.');
    if (!['vereador', 'presidente', 'vice_presidente'].includes(member.role))
      throw new BadRequestException('Só vereadores e membros da Mesa têm presença na sessão.');
    const existing = await this.presenceRepo.findOne({ where: { sessionId, userId: memberId } });
    if (existing) return existing;
    const saved = await this.presenceRepo.save(this.presenceRepo.create({ sessionId, userId: memberId }));
    await this.audit.log({
      chamberId: session.chamberId, sessionId, userId: byUserId, action: 'presence:manual',
      targetType: 'user', targetId: memberId, ipAddress: ip,
    });
    const presentCount = await this.presenceRepo.count({ where: { sessionId } });
    this.gateway.emitToSession(sessionId, 'quorum:updated', { sessionId, presentCount, userId: memberId, action: 'added' });
    this.presiding.refresh(sessionId).catch(() => undefined);
    return saved;
  }

  /** Presidente desmarca a presença de um membro pelo painel. Auditoria: `presence:manual_removed`. */
  async unmarkPresenceManually(sessionId: string, memberId: string, byUserId: string, ip?: string): Promise<void> {
    const session = await this.findOne(sessionId);
    if (session.status !== 'em_andamento')
      throw new BadRequestException('A presença só pode ser desmarcada com a sessão em andamento.');
    const [member] = await this.presenceRepo.query(`SELECT id, "chamberId" FROM users WHERE id = $1`, [memberId]);
    if (!member || String(member.chamberId) !== String(session.chamberId))
      throw new NotFoundException('Membro não encontrado nesta câmara');
    const res = await this.presenceRepo.delete({ sessionId, userId: memberId });
    if (!res.affected) return;
    await this.audit.log({
      chamberId: session.chamberId, sessionId, userId: byUserId, action: 'presence:manual_removed',
      targetType: 'user', targetId: memberId, ipAddress: ip,
    });
    const presentCount = await this.presenceRepo.count({ where: { sessionId } });
    this.gateway.emitToSession(sessionId, 'quorum:updated', { sessionId, presentCount, userId: memberId, action: 'removed' });
    this.presiding.refresh(sessionId).catch(() => undefined);
  }

  async getPresences(sessionId: string) {
    const list = await this.presenceRepo.find({ where: { sessionId }, relations: ['user'] });
    return list.map(p => withPublicUser(p, 'user'));
  }

  async removePresence(sessionId: string, userId: string): Promise<void> {
    const res = await this.presenceRepo.delete({ sessionId, userId });
    if (res.affected) {
      const session = await this.findOne(sessionId);
      await this.audit.log({ chamberId: session.chamberId, sessionId, userId, action: 'presence:removed' });
    }
    const presentCount = await this.presenceRepo.count({ where: { sessionId } });
    this.gateway.emitToSession(sessionId, 'quorum:updated', { sessionId, presentCount, userId, action: 'removed' });
    this.presiding.refresh(sessionId).catch(() => undefined);
  }

  async leaveActiveSession(userId: string, chamberId?: string): Promise<void> {
    let sessionId: string | null = null;

    // Caminho primário: busca pelo chamberId do JWT (rápido)
    if (chamberId) {
      const session = await this.sessionsRepo.findOne({
        where: { chamberId, status: 'em_andamento' },
      });
      sessionId = session?.id ?? null;
    }

    // Fallback: JOIN direto entre sessão ativa e presença do usuário
    // Funciona independente do chamberId, e nunca retorna sessão encerrada
    if (!sessionId) {
      const activeSession = await this.sessionsRepo
        .createQueryBuilder('s')
        .innerJoin('session_presences', 'p', 'p."sessionId" = s.id AND p."userId" = :userId', { userId })
        .where('s.status = :status', { status: 'em_andamento' })
        .getOne();
      sessionId = activeSession?.id ?? null;
    }

    if (!sessionId) return;
    await this.removePresence(sessionId, userId);
  }
}
