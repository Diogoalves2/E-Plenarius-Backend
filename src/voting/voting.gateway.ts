import {
  WebSocketGateway, WebSocketServer,
  SubscribeMessage, OnGatewayConnection, OnGatewayDisconnect,
  ConnectedSocket, MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { Logger } from '@nestjs/common';
import { AgendaService } from '../agenda/agenda.service';
import { ChambersService } from '../chambers/chambers.service';
import { maskSecretCounts } from '../common/integrity';
import { monitor } from '../monitor/monitor-bus';

/**
 * Navegador só conecta a partir do painel oficial (FRONTEND_URL). Bridge e clientes sem
 * Origin seguem liberados. O app Android (React Native) manda no websocket Origin = endereço
 * do próprio servidor: mesma origem da API, aceita (antes o tablet nunca conectava ao vivo).
 * Lido a cada conexão (o .env pode carregar depois do import).
 */
function originAllowed(origin: string | undefined, host?: string): boolean {
  if (!origin) return true;
  try {
    if (host && new URL(origin).host === host) return true;
  } catch {
    return false;
  }
  const list = (process.env.FRONTEND_URL ?? '').split(',').map(o => o.trim()).filter(Boolean);
  return list.length === 0 || list.includes(origin);
}

@WebSocketGateway({
  cors: { origin: (origin: string | undefined, cb: (e: Error | null, ok?: boolean) => void) => cb(null, originAllowed(origin)), credentials: true },
  // allowRequest vale também para WebSocket puro (o navegador não aplica CORS a ele)
  allowRequest: (req: any, cb: (err: string | null | undefined, ok: boolean) => void) => {
    const ok = originAllowed(req.headers.origin, req.headers.host);
    if (!ok) {
      const ip = String(req.headers['x-real-ip'] ?? req.headers['x-forwarded-for'] ?? req.socket?.remoteAddress ?? '').split(',')[0].trim();
      monitor({ kind: 'socket_recusado', level: 'warn', message: `Conexão ao vivo recusada de origem não autorizada: ${String(req.headers.origin).slice(0, 120)}`, ip });
    }
    cb(null, ok);
  },
  namespace: '/voting',
  maxHttpBufferSize: 16_000,
})
export class VotingGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(VotingGateway.name);
  /** Lido pelo monitoramento (conexões ao vivo por sessão). */
  static instance: VotingGateway | null = null;

  constructor(
    private readonly jwtService: JwtService,
    private readonly agendaService: AgendaService,
    private readonly chambersService: ChambersService,
  ) {
    VotingGateway.instance = this;
  }

  /** Conexões abertas: total, com login, visitantes (telão) e por sala de sessão. */
  stats() {
    const nsp: any = this.server;
    let total = 0, authed = 0;
    const everyone = new Set<string>();
    for (const s of nsp?.sockets?.values?.() ?? []) {
      total++;
      if (s.data?.user) { authed++; if (s.data.user.sub) everyone.add(String(s.data.user.sub)); }
    }
    // Por sessão: cada tela aberta é uma conexão (app do tablet, painel web, telão, portal);
    // "users" conta pessoas distintas com login, "guests" as telas sem login (telão/público).
    const bySession: Record<string, { sockets: number; users: number; guests: number }> = {};
    for (const [room, set] of nsp?.adapter?.rooms ?? []) {
      if (typeof room !== 'string' || !room.startsWith('session:')) continue;
      const people = new Set<string>(); let guests = 0;
      for (const id of set as Set<string>) {
        const u = nsp.sockets?.get?.(id)?.data?.user;
        if (u?.sub) people.add(String(u.sub)); else guests++;
      }
      bySession[room.slice(8)] = { sockets: set.size, users: people.size, guests };
    }
    return { total, authenticated: authed, guests: total - authed, people: everyone.size, bySession };
  }

  async handleConnection(client: Socket) {
    const token = client.handshake.auth?.token || client.handshake.headers?.authorization?.split(' ')[1];
    if (!token) {
      // Allow unauthenticated viewers (e.g. telão display screen)
      client.data.user = null;
      this.logger.log(`Guest client connected: ${client.id}`);
      return;
    }
    try {
      const payload = this.jwtService.verify(token);
      client.data.user = payload;
      this.logger.log(`Client connected: ${payload.email}`);
    } catch {
      // Expired/invalid token — allow as guest instead of disconnecting
      client.data.user = null;
      this.logger.log(`Client connected with invalid token (guest): ${client.id}`);
    }
  }

  /** Usuário com socket autenticado na sala da sessão (tablet ou painel web; telão é visitante). */
  hasUserSocket(sessionId: string, userId: string): boolean {
    const nsp: any = this.server;
    const set: Set<string> | undefined = nsp?.adapter?.rooms?.get?.(`session:${sessionId}`);
    if (!set) return false;
    for (const id of set) {
      const u = nsp.sockets?.get?.(id)?.data?.user;
      if (u?.sub && String(u.sub) === userId) return true;
    }
    return false;
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('session:join')
  async handleJoinSession(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { sessionId: string },
  ) {
    if (!data || typeof data.sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(data.sessionId)) return;
    client.join(`session:${data.sessionId}`);
    this.logger.log(`${client.data.user?.email ?? 'guest'} joined session:${data.sessionId}`);

    // Envia o estado atual da votação para quem acabou de entrar
    const active = await this.agendaService.findActiveVoting(data.sessionId);
    const item = active ? maskSecretCounts(active) : null;
    client.emit('voting:state', {
      item,
      // Secreta em andamento: placar parcial oculto (null) — só o total.
      counts: !item
        ? { sim: 0, nao: 0, abstencao: 0 }
        : item.countsHidden
          ? null
          : { sim: item.votesYes ?? 0, nao: item.votesNo ?? 0, abstencao: item.votesAbstain ?? 0 },
      totalVotes: item?.votesTotal ?? 0,
      open: !!item,
    });

    const presented = this.agendaService.getPresentation(data.sessionId);
    if (presented) client.emit('agenda:presented', presented);

    return { event: 'session:joined', data: { sessionId: data.sessionId } };
  }

  @SubscribeMessage('session:leave')
  handleLeaveSession(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { sessionId: string },
  ) {
    client.leave(`session:${data.sessionId}`);
  }

  @SubscribeMessage('chamber:join_by_slug')
  async handleJoinChamberBySlug(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { slug: string },
  ) {
    try {
      const chamber = await this.chambersService.findBySlug(data.slug);
      client.join(`chamber:${chamber.id}`);
      this.logger.log(`Bridge/client joined chamber:${chamber.id} via slug=${data.slug}`);
      return { event: 'chamber:joined', data: { chamberId: chamber.id, name: chamber.name } };
    } catch (err: any) {
      return { event: 'chamber:join_failed', data: { error: err?.message ?? 'erro' } };
    }
  }

  emitToSession(sessionId: string, event: string, data: any) {
    this.server.to(`session:${sessionId}`).emit(event, data);
  }

  emitToChamber(chamberId: string, event: string, data: any) {
    this.server.to(`chamber:${chamberId}`).emit(event, data);
  }
}
