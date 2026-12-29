import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { randomBytes, randomUUID } from 'crypto';
import { sha256 } from '../common/integrity';
import { DevicesService } from '../devices/devices.service';
import { LoginAttemptsService } from '../common/access/login-attempts.service';
import { UsersService } from '../users/users.service';
import { RefreshToken } from './entities/refresh-token.entity';
import { Session } from '../sessions/entities/session.entity';
import { LoginDto, RefreshTokenDto, MobileLoginDto } from './dto/login.dto';
import { JwtPayload } from './strategies/jwt.strategy';
import { MfaService } from './mfa/mfa.service';
import { monitor, maskIdentifier } from '../monitor/monitor-bus';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly usersService: UsersService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    @InjectRepository(RefreshToken)
    private readonly refreshTokenRepo: Repository<RefreshToken>,
    @InjectRepository(Session)
    private readonly sessionRepo: Repository<Session>,
    private readonly devices: DevicesService,
    private readonly attempts: LoginAttemptsService,
    private readonly mfa: MfaService,
  ) {}

  async login(dto: LoginDto, ip = '') {
    this.logger.log(`[login] tentativa identifier=${dto.identifier}`);
    let user;
    try {
      user = await this.usersService.findByIdentifierWithPassword(dto.identifier);
    } catch (err: any) {
      this.logger.error(`[login] erro findByIdentifier: ${err?.message}`, err?.stack);
      throw err;
    }
    if (!user) {
      this.logger.warn(`[login] user not found: ${dto.identifier}`);
      monitor({ kind: 'login_falhou', level: 'warn', ip, message: `Login com usuário inexistente (${maskIdentifier(dto.identifier)})` });
      throw new UnauthorizedException('Credenciais inválidas');
    }

    // Trava por usuário+IP (5 em 5 min) e teto geral por usuário (30 → 30 min): alguém de fora
    // não tranca o presidente só errando a senha dele.
    const pwdKeys = [`pwd:${user.id}:${ip}`, `pwd:${user.id}`];
    pwdKeys.forEach(k => this.attempts.assertNotLocked(k));
    let valid: boolean;
    try {
      valid = await user.validatePassword(dto.password);
    } catch (err: any) {
      this.logger.error(`[login] erro validatePassword: ${err?.message}`, err?.stack);
      throw err;
    }
    if (!valid) {
      this.logger.warn(`[login] senha invalida user=${user.id}`);
      monitor({ kind: 'login_falhou', level: 'warn', ip, userId: user.id, chamberId: user.chamberId,
        message: `Senha incorreta para ${user.name} (${user.role})` });
      this.attempts.registerFailure(pwdKeys[0]);
      this.attempts.registerFailure(pwdKeys[1], 30, 30 * 60 * 1000);
      throw new UnauthorizedException('Credenciais inválidas');
    }
    this.attempts.clear(pwdKeys[0]);

    if (!user.isActive) throw new ForbiddenException('Conta desativada');
    await this.assertChamberActive(user);

    // Vereador só entra se houver sessão em andamento.
    // Presidente, secretaria e superadmin sempre.
    if (user.role === 'vereador') {
      const activeSession = await this.sessionRepo.findOne({
        where: { chamberId: user.chamberId as string, status: 'em_andamento' },
      });
      if (!activeSession) {
        throw new ForbiddenException('Sem sessão em andamento. Aguarde o presidente abrir a sessão para entrar.');
      }
    }

    // Painel web de superadmin/presidente: senha sozinha não basta (2FA na própria API,
    // então chamar a API direto também exige o segundo fator).
    if (this.mfa.requiresMfa(user.role) && !this.mfa.trustValid(dto.trustToken, user)) {
      return {
        mfaRequired: !!user.mfaEnabledAt,
        mfaSetupRequired: !user.mfaEnabledAt,
        mfaToken: this.mfa.challenge(user.id),
      };
    }
    return this.completeLogin(user);
  }

  private async completeLogin(user: any, extra: Record<string, any> = {}) {
    await this.usersService.update(user.id, { lastLoginAt: new Date() });
    return { ...(await this.generateTokens(user)), ...extra };
  }

  /** Lê o desafio e confere se o usuário ainda pode entrar (pode ter sido desativado nesse meio-tempo). */
  private async challengeUser(mfaToken: string) {
    const user = await this.usersService.findRawById(this.mfa.readChallenge(mfaToken));
    if (!user || !user.isActive) throw new UnauthorizedException('Conta desativada');
    return user;
  }

  async mfaSetup(mfaToken: string) {
    const user = await this.challengeUser(mfaToken);
    return this.mfa.setup(user.id);
  }

  async mfaEnable(mfaToken: string, code: string, remember: boolean, ip?: string) {
    const user = await this.challengeUser(mfaToken);
    const { recoveryCodes, mfaEnabledAt } = await this.mfa.enable(user.id, code, ip);
    user.mfaEnabledAt = mfaEnabledAt;
    return this.completeLogin(user, {
      recoveryCodes,
      ...(remember ? { trustToken: this.mfa.trustToken(user) } : {}),
    });
  }

  async mfaVerify(mfaToken: string, code: string, remember: boolean, ip?: string) {
    const user = await this.challengeUser(mfaToken);
    const method = await this.mfa.verify(user.id, code, ip);
    return this.completeLogin(user, {
      ...(remember ? { trustToken: this.mfa.trustToken(user) } : {}),
      ...(method === 'recovery' ? { usedRecoveryCode: true } : {}),
    });
  }

  async mobileLogin(dto: MobileLoginDto, ip = '') {
    this.logger.log(`[mobile-login] userId=${dto.userId}`);

    const user = await this.usersService.findByIdWithPin(dto.userId);
    if (!user) throw new UnauthorizedException('Usuário não encontrado');
    if (!user.isActive) throw new ForbiddenException('Conta desativada');
    await this.assertChamberActive(user);
    if (!['vereador', 'presidente', 'vice_presidente'].includes(user.role)) {
      throw new ForbiddenException('Acesso ao app restrito a vereadores e presidente');
    }
    if (!user.pinHash) {
      throw new UnauthorizedException('PIN não cadastrado. Solicite ao presidente.');
    }


    // Tablet precisa estar cadastrado e aprovado pelo presidente da câmara.
    const device = await this.devices.findByKey(dto.deviceKey);
    if (device && device.chamberId !== user.chamberId) {
      throw new ForbiddenException('Este tablet está registrado em outra câmara.');
    }
    if (device?.status === 'revogado') {
      throw new ForbiddenException(`Este tablet (código ${device.code}) foi bloqueado. Procure o presidente da câmara.`);
    }
    if (device?.status === 'pendente') {
      throw new ForbiddenException(this.pendingMessage(device.code));
    }

    // Tablet aprovado da câmara: trava só dele (a chave do tablet é secreta, quem está de fora
    // não consegue travar o vereador no tablet oficial). Tablet desconhecido: por IP + teto geral.
    const trusted = device?.status === 'aprovado';
    const pinKeys = trusted ? [`pin:dev:${device!.id}:${user.id}`] : [`pin:ip:${user.id}:${ip}`, `pin:new:${user.id}`];
    pinKeys.forEach(k => this.attempts.assertNotLocked(k));
    const valid = await user.validatePin(dto.pin);
    if (!valid) {
      monitor({ kind: 'pin_errado', level: 'warn', ip, userId: user.id, chamberId: user.chamberId,
        message: `PIN incorreto no login do app: ${user.name} (${trusted ? `tablet ${device!.label || device!.code}` : 'aparelho não autorizado'})` });
      this.attempts.registerFailure(pinKeys[0]);
      if (pinKeys[1]) this.attempts.registerFailure(pinKeys[1], 20, 60 * 60 * 1000);
      throw new UnauthorizedException('PIN incorreto');
    }
    this.attempts.clear(pinKeys[0]);

    // Tablet novo + PIN correto: registra como pendente. Só entra depois da aprovação.
    if (!device) {
      const created = await this.devices.createPending(user.chamberId as string, dto.deviceKey, dto.deviceName, user.id);
      this.logger.warn(`[mobile-login] tablet novo ${created.code} aguardando aprovação (user=${user.id})`);
      throw new ForbiddenException(this.pendingMessage(created.code));
    }

    // Regra: vereadores só podem entrar se houver sessão em andamento na câmara.
    // Presidente entra sempre (precisa abrir/gerenciar sessão).
    if (user.role === 'vereador') {
      const activeSession = await this.sessionRepo.findOne({
        where: { chamberId: user.chamberId as string, status: 'em_andamento' },
      });
      if (!activeSession) {
        throw new ForbiddenException('Sem sessão em andamento. Aguarde o presidente abrir a sessão para entrar.');
      }
    }

    // Single-device session: novo mobileDevice invalida tokens mobile antigos no próximo
    // request (JwtStrategy compara com users.mobileDeviceId). Sessão web não é afetada.
    const mobileDevice = randomUUID();
    user.mobileDeviceId = mobileDevice;
    user.lastLoginAt = new Date();
    await this.usersService.saveRaw(user);
    await this.devices.touch(device.id, user.id);

    return this.generateTokens(user, { mobileDevice, deviceId: device.id });
  }

  private pendingMessage(code: string) {
    return `Tablet não autorizado (código ${code}). Peça ao presidente para aprovar este código em Dispositivos, no painel web.`;
  }

  async refresh(dto: RefreshTokenDto) {
    const stored = await this.refreshTokenRepo.findOne({
      where: { token: sha256(dto.refreshToken) },
      relations: ['user'],
    });
    if (!stored) throw new UnauthorizedException('Refresh token inválido ou expirado');
    // Câmara suspensa: responde com o motivo (não é reuso de token, não dispara alarme de roubo)
    if (stored.user) await this.assertChamberActive(stored.user);

    // Token já usado sendo reapresentado = provável roubo: revoga tudo do usuário.
    if (stored.revoked) {
      this.logger.warn(`[refresh] reuso de token revogado user=${stored.userId} — revogando todos`);
      monitor({ kind: 'token_reutilizado', level: 'critical', userId: stored.userId, chamberId: stored.user?.chamberId ?? null,
        message: `Token de sessão já usado foi reapresentado (possível roubo): todas as sessões de ${stored.user?.name ?? 'usuário'} foram encerradas.` });
      await this.refreshTokenRepo.update({ userId: stored.userId, revoked: false }, { revoked: true });
      throw new UnauthorizedException('Refresh token inválido ou expirado');
    }
    if (stored.expiresAt < new Date() || !stored.user?.isActive) {
      throw new UnauthorizedException('Refresh token inválido ou expirado');
    }

    if (stored.mobileDevice) {
      if (stored.user.mobileDeviceId !== stored.mobileDevice) {
        throw new UnauthorizedException('Sessão encerrada: este usuário fez login em outro dispositivo.');
      }
      if (stored.deviceId && !(await this.devices.isApproved(stored.deviceId))) {
        throw new UnauthorizedException('Sessão encerrada: tablet bloqueado pelo presidente.');
      }
    }

    // Rotate: revoke old, issue new (mantendo o vínculo com o tablet)
    const used = await this.refreshTokenRepo.update({ id: stored.id, revoked: false }, { revoked: true });
    if (!used.affected) throw new UnauthorizedException('Refresh token inválido ou expirado');
    return this.generateTokens(stored.user, {
      mobileDevice: stored.mobileDevice ?? undefined,
      deviceId: stored.deviceId ?? undefined,
    });
  }

  /** Com refreshToken encerra só aquela sessão (ex.: este navegador); sem ele, todas. */
  async logout(userId: string, refreshToken?: string, deviceId?: string | null) {
    if (deviceId) await this.devices.markLoggedOut(deviceId);
    if (refreshToken) {
      await this.refreshTokenRepo.update({ userId, token: sha256(refreshToken), revoked: false }, { revoked: true });
    } else {
      await this.refreshTokenRepo.update({ userId, revoked: false }, { revoked: true });
    }
    return { message: 'Logout realizado com sucesso' };
  }

  private refreshTtlMs(): number {
    const raw = String(this.config.get('JWT_REFRESH_EXPIRES_IN', '7d'));
    const m = /^(\d+)\s*([dhm])$/.exec(raw);
    if (!m) return 7 * 24 * 3600 * 1000;
    const unit = { d: 24 * 3600 * 1000, h: 3600 * 1000, m: 60 * 1000 }[m[2] as 'd' | 'h' | 'm'];
    return Number(m[1]) * unit;
  }

  private async assertChamberActive(user: { role: string; chamberId?: string | null }) {
    if (user.role === 'superadmin') return;
    if (!(await this.usersService.isChamberActive(user.chamberId))) {
      throw new ForbiddenException(UsersService.CHAMBER_SUSPENDED);
    }
  }

  private async generateTokens(user: any, mobile?: { mobileDevice?: string; deviceId?: string }) {
    // Toda emissão de token (login, 2FA, tablet, renovação) passa aqui
    await this.assertChamberActive(user);
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      chamberId: user.chamberId,
      ...(mobile?.mobileDevice ? { mobileDevice: mobile.mobileDevice } : {}),
      ...(mobile?.deviceId ? { device: mobile.deviceId } : {}),
    };

    const accessToken = this.jwtService.sign(payload);

    const expiresAt = new Date(Date.now() + this.refreshTtlMs());
    const refreshToken = randomBytes(32).toString('base64url');
    await this.refreshTokenRepo.save(
      this.refreshTokenRepo.create({
        userId: user.id,
        token: sha256(refreshToken),
        expiresAt,
        mobileDevice: mobile?.mobileDevice ?? null,
        deviceId: mobile?.deviceId ?? null,
      }),
    );

    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        chamberId: user.chamberId,
        initials: user.initials,
        party: user.party,
        title: user.title ?? null,
        avatarUrl: user.avatarUrl ?? null,
      },
    };
  }
}
