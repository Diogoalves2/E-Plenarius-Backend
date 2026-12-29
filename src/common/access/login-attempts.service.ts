import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { monitor } from '../../monitor/monitor-bus';

/**
 * Bloqueio após tentativas erradas de senha/PIN (login e confirmação de voto).
 * Em memória — o backend roda em instância única.
 */
@Injectable()
export class LoginAttemptsService {
  private readonly logger = new Logger(LoginAttemptsService.name);
  private readonly failures = new Map<string, { count: number; lockedUntil: number }>();
  static readonly MAX_FAILURES = 5;
  static readonly LOCK_MS = 5 * 60 * 1000;

  assertNotLocked(key: string) {
    const entry = this.failures.get(key);
    if (entry && entry.lockedUntil > Date.now()) {
      const min = Math.ceil((entry.lockedUntil - Date.now()) / 60000);
      throw new HttpException(
        `Muitas tentativas incorretas. Tente novamente em ${min} min.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * max/lockMs por chave: travas por usuário+origem usam o padrão (5 em 5 min); o teto geral
   * por usuário é mais alto, para quem está de fora não conseguir travar o vereador sozinho.
   */
  registerFailure(key: string, max = LoginAttemptsService.MAX_FAILURES, lockMs = LoginAttemptsService.LOCK_MS) {
    const now = Date.now();
    const entry = this.failures.get(key) ?? { count: 0, lockedUntil: 0 };
    if (entry.lockedUntil && entry.lockedUntil <= now) { entry.count = 0; entry.lockedUntil = 0; }
    entry.count += 1;
    if (entry.count >= max) {
      entry.lockedUntil = now + lockMs;
      this.logger.warn(`bloqueado ${key} por ${lockMs / 60000} min`);
      const userId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(key)?.[0] ?? null;
      const what = key.startsWith('pwd:') ? 'senha' : key.startsWith('mfa:') ? 'código 2FA'
        : key.startsWith('pin:vote:') ? 'PIN de voto' : key.startsWith('pin:dev:') ? 'PIN (tablet autorizado)'
        : key.startsWith('pin:new:') ? 'PIN (limite geral, aparelhos não autorizados)' : 'PIN';
      monitor({ kind: 'bloqueio_tentativas', level: 'warn', userId, message: `Bloqueio de ${lockMs / 60000} min após ${max} tentativas erradas de ${what}.`, detail: { key } });
    }
    this.failures.set(key, entry);
    // Mapa em memória não cresce sem limite (chaves por IP)
    if (this.failures.size > 50_000) {
      for (const [k, e] of this.failures) if (!e.lockedUntil || e.lockedUntil <= now) this.failures.delete(k);
    }
  }

  clear(key: string) {
    this.failures.delete(key);
  }
}
