import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { PresidingService } from './presiding.service';

const WEB_ROLES = ['presidente', 'vice_presidente'];

/**
 * Controles da sessão (roteiro, votação, expediente).
 * - Painel web (token sem `device`): como sempre, presidente ou vice.
 * - App do tablet com sessão em andamento: só quem preside AGORA
 *   (presidente → vice → 1º → 2º secretário, o primeiro presente e conectado).
 */
@Injectable()
export class SessionControlGuard implements CanActivate {
  constructor(
    private readonly presiding: PresidingService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const user = req.user;
    if (!user) throw new ForbiddenException('Acesso não autorizado para este perfil');
    const webAllowed = WEB_ROLES.includes(user.role);
    if (!user.device) {
      if (webAllowed) return true;
      throw new ForbiddenException('Acesso não autorizado para este perfil');
    }

    const sessionId = await this.sessionIdFrom(req.params ?? {});
    const [s] = sessionId
      ? await this.dataSource.query(`SELECT status FROM sessions WHERE id = $1`, [sessionId])
      : [];
    // Fora de sessão em andamento não há "quem preside": vale o perfil (o serviço recusa o resto)
    if (!s || s.status !== 'em_andamento') {
      if (webAllowed) return true;
      throw new ForbiddenException('Acesso não autorizado para este perfil');
    }

    const p = await this.presiding.resolve(sessionId!);
    if (p?.userId === user.id) return true;
    throw new ForbiddenException(p
      ? `Quem preside a sessão agora é ${p.cargo} ${p.name}.`
      : 'Ninguém da Mesa Diretora está presidindo a sessão neste momento.');
  }

  private async sessionIdFrom(params: Record<string, string>): Promise<string | null> {
    const uuid = (v?: string) => (v && /^[0-9a-f-]{36}$/i.test(v) ? v : null);
    if (uuid(params.sessionId)) return params.sessionId;
    if (uuid(params.agendaItemId)) {
      const [a] = await this.dataSource.query(`SELECT "sessionId" FROM agenda_items WHERE id = $1`, [params.agendaItemId]);
      return a?.sessionId ?? null;
    }
    return uuid(params.id);
  }
}
