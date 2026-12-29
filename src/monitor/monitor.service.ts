import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, LessThan, Repository } from 'typeorm';
import { monitorEventLoopDelay, IntervalHistogram } from 'perf_hooks';
import { statfs } from 'fs/promises';
import { join } from 'path';
import * as os from 'os';
import { MonitorEvent } from './monitor-event.entity';
import { MonitorInput, monitor, setMonitorSink } from './monitor-bus';
import { Device } from '../devices/entities/device.entity';
import { VotingGateway } from '../voting/voting.gateway';

const RETENTION_DAYS = 30;
/** Mesmo tipo de evento do mesmo IP: no máximo isso por minuto (o resto vira um resumo). */
const MAX_PER_MINUTE = 20;
/** Sem batimento há mais que isso = tablet offline. */
const ONLINE_MS = 150_000;
const LOW_BATTERY = 20;

export const EVENT_GROUPS: Record<string, string[]> = {
  erros: ['erro_api', 'erro_processo'],
  seguranca: ['login_falhou', 'pin_errado', 'mfa_falhou', 'bloqueio_tentativas', 'limite_requisicoes', 'acesso_negado',
    'token_reutilizado', 'varredura', 'upload_suspeito', 'socket_recusado', 'integridade'],
  tablets: ['bateria_baixa', 'tablet_novo'],
  sistema: ['api_iniciada'],
};

export interface HeartbeatInput {
  battery?: number; charging?: boolean; appVersion?: string; updateId?: string; screen?: string;
}

@Injectable()
export class MonitorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MonitorService.name);
  private buffer: Partial<MonitorEvent>[] = [];
  private readonly rate = new Map<string, { n: number; until: number; dropped: number; sample: MonitorInput }>();
  private readonly lowBatteryAlerted = new Map<string, number>();
  private readonly lag: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  private timers: NodeJS.Timeout[] = [];
  readonly startedAt = new Date();

  constructor(
    @InjectRepository(MonitorEvent) private readonly events: Repository<MonitorEvent>,
    @InjectRepository(Device) private readonly devices: Repository<Device>,
    private readonly db: DataSource,
  ) {}

  onModuleInit() {
    this.lag.enable();
    setMonitorSink(e => this.push(e), () => this.flush());
    this.timers.push(setInterval(() => void this.flush(), 2000));
    this.timers.push(setInterval(() => void this.prune(), 3_600_000));
    monitor({ kind: 'api_iniciada', level: 'info', message: `API iniciada (Node ${process.version}, pid ${process.pid})` });
  }

  async onModuleDestroy() {
    this.timers.forEach(clearInterval);
    this.lag.disable();
    await this.flush();
  }

  // ── Registro ──────────────────────────────────────────────────────────────

  private push(e: MonitorInput) {
    const now = Date.now();
    const key = `${e.kind}|${e.ip ?? ''}`;
    let r = this.rate.get(key);
    if (!r || r.until < now) {
      if (r?.dropped) this.summarize(r);
      r = { n: 0, until: now + 60_000, dropped: 0, sample: e };
      this.rate.set(key, r);
    }
    if (++r.n > MAX_PER_MINUTE) { r.dropped++; return; }
    if (this.buffer.length >= 2000) return; // banco fora do ar: não acumula sem limite
    this.buffer.push({
      kind: e.kind.slice(0, 40),
      level: e.level,
      message: String(e.message ?? '').slice(0, 300),
      chamberId: e.chamberId ? String(e.chamberId).slice(0, 36) : null,
      userId: e.userId ? String(e.userId).slice(0, 36) : null,
      ip: e.ip ? String(e.ip).slice(0, 64) : null,
      detail: e.detail ?? null,
    });
  }

  private summarize(r: { dropped: number; sample: MonitorInput }) {
    this.buffer.push({
      kind: r.sample.kind, level: r.sample.level, ip: r.sample.ip ?? null, chamberId: r.sample.chamberId ?? null,
      message: `+${r.dropped} evento(s) iguais em 1 min (agrupados): ${String(r.sample.message).slice(0, 200)}`,
      detail: { agrupados: r.dropped },
    });
  }

  async flush() {
    const now = Date.now();
    for (const [k, r] of this.rate) {
      if (r.until < now) { if (r.dropped) this.summarize(r); this.rate.delete(k); }
    }
    if (!this.buffer.length) return;
    const rows = this.buffer.splice(0, 500);
    try {
      await this.events.insert(rows as any);
    } catch (err: any) {
      this.logger.warn(`monitor: falha ao gravar ${rows.length} evento(s): ${err?.message}`);
    }
  }

  private async prune() {
    try {
      await this.events.delete({ at: LessThan(new Date(Date.now() - RETENTION_DAYS * 86_400_000)) });
    } catch { /* tenta de novo na próxima hora */ }
    const cut = Date.now() - 3_600_000;
    for (const [k, t] of this.lowBatteryAlerted) if (t < cut) this.lowBatteryAlerted.delete(k);
  }

  // ── Tablets da câmara (visão do presidente) ───────────────────────────────

  async chamberTablets(chamberId: string) {
    const rows: any[] = await this.db.query(`
      SELECT d.id, COALESCE(d.label, d.name, d.code) AS label, d."lastHeartbeatAt", d."loggedOutAt", d."lastSeenAt",
        d."batteryLevel", d.charging, d."appVersion", u.name AS "userName", u."avatarUrl", u.initials
      FROM devices d LEFT JOIN users u ON u.id::text = d."lastUserId"::text
      WHERE d.status = 'aprovado' AND d."chamberId"::text = $1
      ORDER BY u.name NULLS LAST, label`, [chamberId]);
    const now = Date.now();
    const tablets = rows.map(t => {
      const beat = t.lastHeartbeatAt ? new Date(t.lastHeartbeatAt).getTime() : 0;
      const loggedOut = !!t.loggedOutAt && new Date(t.loggedOutAt).getTime() >= beat;
      const online = !loggedOut && !!beat && now - beat < ONLINE_MS;
      return {
        id: t.id, label: t.label, userName: t.userName, avatarUrl: t.avatarUrl, initials: t.initials,
        online, loggedOut, lastSeenAt: t.lastHeartbeatAt ?? t.lastSeenAt,
        batteryLevel: t.batteryLevel, charging: t.charging, appVersion: t.appVersion,
        lowBattery: online && t.batteryLevel != null && t.batteryLevel <= LOW_BATTERY && !t.charging,
      };
    });
    return {
      generatedAt: new Date().toISOString(),
      lowBatteryThreshold: LOW_BATTERY,
      summary: {
        total: tablets.length,
        online: tablets.filter(t => t.online).length,
        lowBattery: tablets.filter(t => t.lowBattery).length,
      },
      tablets,
    };
  }

  // ── Batimento do tablet ───────────────────────────────────────────────────

  async heartbeat(deviceId: string, userId: string, chamberId: string | null, b: HeartbeatInput) {
    const level = typeof b.battery === 'number' ? Math.round(Math.max(0, Math.min(1, b.battery)) * 100) : null;
    await this.devices.update(deviceId, {
      lastHeartbeatAt: new Date(), lastSeenAt: new Date(), lastUserId: userId,
      ...(level !== null ? { batteryLevel: level, charging: b.charging ?? null } : {}),
      ...(b.appVersion ? { appVersion: b.appVersion.slice(0, 20) } : {}),
      ...(b.updateId ? { otaUpdateId: b.updateId.slice(0, 64) } : {}),
      ...(b.screen ? { lastScreen: b.screen.slice(0, 60) } : {}),
    });
    if (level !== null && level <= LOW_BATTERY && !b.charging) {
      const last = this.lowBatteryAlerted.get(deviceId) ?? 0;
      if (Date.now() - last > 3_600_000) {
        this.lowBatteryAlerted.set(deviceId, Date.now());
        const [d] = await this.db.query(
          `SELECT d.code, d.label, u.name FROM devices d LEFT JOIN users u ON u.id::text = d."lastUserId"::text WHERE d.id::text = $1`, [deviceId]);
        monitor({ kind: 'bateria_baixa', level: 'warn', chamberId, userId,
          message: `Bateria em ${level}% no tablet ${d?.label || d?.code || ''}${d?.name ? ` (${d.name})` : ''}, fora da tomada.` });
      }
    }
    return { ok: true };
  }

  // ── Painel ────────────────────────────────────────────────────────────────

  async snapshot(opts: { group?: string; level?: string }) {
    const t0 = Date.now();
    await this.db.query('SELECT 1');
    const dbLatencyMs = Date.now() - t0;

    const kinds = opts.group && EVENT_GROUPS[opts.group];
    const where: string[] = [];
    const params: any[] = [];
    if (kinds) { params.push(kinds); where.push(`e.kind = ANY($${params.length})`); }
    if (opts.level && ['info', 'warn', 'error', 'critical'].includes(opts.level)) { params.push(opts.level); where.push(`e.level = $${params.length}`); }

    const [dbInfo, live, tablets, events, stats24h, topIps, timeline, disk] = await Promise.all([
      this.db.query(`SELECT pg_database_size(current_database())::bigint AS size,
          (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS connections`).catch(() => [{}]),
      this.db.query(`
        SELECT s.id, s."chamberId", c.name AS "chamberName", s.number, s.type, s.phase, s."startedAt",
          (SELECT count(*) FROM session_presences p WHERE p."sessionId"::text = s.id::text)::int AS present,
          (SELECT count(*) FROM users u WHERE u."chamberId"::text = s."chamberId"::text AND u."isActive"
             AND u.role IN ('vereador','presidente','vice_presidente'))::int AS members,
          (SELECT json_build_object('number', a.number, 'title', a.title, 'votingType', a."votingType",
             'votes', (SELECT count(*) FROM votes v WHERE v."agendaItemId"::text = a.id::text), 'openedAt', a."votingOpenedAt")
             FROM agenda_items a WHERE a."sessionId"::text = s.id::text AND a.status = 'em_votacao' LIMIT 1) AS voting
        FROM sessions s JOIN chambers c ON c.id::text = s."chamberId"::text
        WHERE s.status = 'em_andamento' ORDER BY s."startedAt"`),
      this.db.query(`
        SELECT d.id, d.code, d.label, d.name, d."chamberId", c.name AS "chamberName", d."lastSeenAt", d."lastHeartbeatAt",
          d."batteryLevel", d.charging, d."appVersion", d."otaUpdateId", d."lastScreen", d."loggedOutAt", u.name AS "userName",
          EXISTS (SELECT 1 FROM sessions s WHERE s."chamberId"::text = d."chamberId"::text AND s.status = 'em_andamento') AS "chamberLive"
        FROM devices d JOIN chambers c ON c.id::text = d."chamberId"::text
        LEFT JOIN users u ON u.id::text = d."lastUserId"::text
        WHERE d.status = 'aprovado'
        ORDER BY c.name, COALESCE(d.label, d.code)`),
      this.db.query(`
        SELECT e.id, e.at, e.kind, e.level, e.message, e."chamberId", c.name AS "chamberName", e.ip, e.detail,
          u.name AS "userName"
        FROM monitor_events e
        LEFT JOIN chambers c ON c.id::text = e."chamberId"
        LEFT JOIN users u ON u.id::text = e."userId"
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY e.at DESC LIMIT 150`, params),
      this.db.query(`SELECT kind, level, count(*)::int AS n FROM monitor_events
        WHERE at > now() - interval '24 hours' GROUP BY kind, level`),
      this.db.query(`SELECT ip, count(*)::int AS n, max(at) AS "lastAt", array_agg(DISTINCT kind) AS kinds FROM monitor_events
        WHERE at > now() - interval '24 hours' AND ip IS NOT NULL AND kind = ANY($1)
        GROUP BY ip ORDER BY n DESC LIMIT 10`, [EVENT_GROUPS.seguranca]),
      this.db.query(`
        SELECT a.id, a."createdAt" AS at, a.action, a."chamberId", c.name AS "chamberName", u.name AS "userName", a.detail
        FROM audit_logs a JOIN chambers c ON c.id::text = a."chamberId"::text
        LEFT JOIN users u ON u.id::text = a."userId"::text
        WHERE a."createdAt" > now() - interval '24 hours'
          AND (a.action LIKE 'session:%' OR a.action IN ('voting:opened', 'voting:closed', 'device:requested', 'chamber:suspended', 'chamber:reactivated'))
        ORDER BY a.seq DESC LIMIT 60`).catch(() => []),
      statfs(process.env.UPLOADS_DIR || join(process.cwd(), 'uploads')).then(s => ({
        totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize,
      })).catch(() => null),
    ]);

    const now = Date.now();
    const sockets = VotingGateway.instance?.stats() ?? { total: 0, authenticated: 0, guests: 0, people: 0, bySession: {} as Record<string, { sockets: number; users: number; guests: number }> };
    const tabletRows = tablets.map((t: any) => {
      const beat = t.lastHeartbeatAt ? new Date(t.lastHeartbeatAt).getTime() : 0;
      const loggedOut = !!t.loggedOutAt && new Date(t.loggedOutAt).getTime() >= beat;
      return { ...t, loggedOut, online: !loggedOut && !!beat && now - beat < ONLINE_MS };
    });
    const mem = process.memoryUsage();
    const lagMs = { mean: this.lag.mean / 1e6, p99: this.lag.percentile(99) / 1e6, max: this.lag.max / 1e6 };
    this.lag.reset();

    const count = (pred: (r: any) => boolean) => stats24h.filter(pred).reduce((n: number, r: any) => n + r.n, 0);
    const alerts: { level: 'critical' | 'warn' | 'info'; message: string }[] = [];
    const critical24 = count(r => r.level === 'critical');
    if (critical24) alerts.push({ level: 'critical', message: `${critical24} evento(s) crítico(s) nas últimas 24 h (integridade, token reutilizado ou falha do processo).` });
    const errors24 = count(r => r.level === 'error');
    if (errors24) alerts.push({ level: 'warn', message: `${errors24} erro(s) da API nas últimas 24 h.` });
    const locks24 = count(r => r.kind === 'bloqueio_tentativas');
    if (locks24) alerts.push({ level: 'warn', message: `${locks24} bloqueio(s) por tentativas erradas de senha/PIN nas últimas 24 h.` });
    const offlineLive = tabletRows.filter((t: any) => t.chamberLive && !t.online && !t.loggedOut && t.lastHeartbeatAt);
    if (offlineLive.length) alerts.push({ level: 'warn', message: `${offlineLive.length} tablet(s) sem sinal em câmara com sessão ao vivo.` });
    const lowBat = tabletRows.filter((t: any) => t.online && t.batteryLevel != null && t.batteryLevel <= LOW_BATTERY && !t.charging);
    if (lowBat.length) alerts.push({ level: 'warn', message: `${lowBat.length} tablet(s) com bateria baixa (≤ ${LOW_BATTERY}%) fora da tomada.` });
    if (disk && disk.totalBytes && disk.freeBytes / disk.totalBytes < 0.1) alerts.push({ level: 'critical', message: 'Disco do servidor com menos de 10% livre.' });
    if (dbLatencyMs > 300) alerts.push({ level: 'warn', message: `Banco de dados lento (${dbLatencyMs} ms).` });
    if (lagMs.p99 > 200) alerts.push({ level: 'warn', message: `API sobrecarregada (atraso de ${Math.round(lagMs.p99)} ms no processamento).` });
    if (mem.rss > 1.5 * 1024 ** 3) alerts.push({ level: 'warn', message: 'Uso de memória da API acima de 1,5 GB.' });

    return {
      generatedAt: new Date().toISOString(),
      status: alerts.some(a => a.level === 'critical') ? 'critical' : alerts.length ? 'warn' : 'ok',
      alerts,
      system: {
        startedAt: this.startedAt.toISOString(),
        uptimeSec: Math.round(process.uptime()),
        node: process.version,
        memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal },
        host: { loadavg: os.loadavg(), cpus: os.cpus().length, totalMem: os.totalmem(), freeMem: os.freemem() },
        eventLoopLagMs: lagMs,
        db: { latencyMs: dbLatencyMs, sizeBytes: dbInfo[0]?.size ? Number(dbInfo[0].size) : null, connections: dbInfo[0]?.connections ?? null },
        disk,
        sockets: { total: sockets.total, authenticated: sockets.authenticated, guests: sockets.guests, people: sockets.people },
      },
      live: live.map((s: any) => {
        const c = sockets.bySession[s.id] ?? { sockets: 0, users: 0, guests: 0 };
        return { ...s, connected: c.users, connectedGuests: c.guests, connectedSockets: c.sockets };
      }),
      tablets: tabletRows,
      events,
      stats24h,
      topIps,
      timeline,
      groups: EVENT_GROUPS,
    };
  }
}
