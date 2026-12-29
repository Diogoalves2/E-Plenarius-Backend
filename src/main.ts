import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe, Logger, ExceptionFilter, ArgumentsHost, Catch, HttpException, HttpStatus } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { join } from 'path';
import { raw } from 'express';
import { mkdirSync } from 'fs';
import { isIP } from 'net';
import { timingSafeEqual } from 'crypto';
import { AppModule } from './app.module';

@Catch()
class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('GlobalException');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<any>();
    const req = ctx.getRequest<any>();

    const status = exception instanceof HttpException
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const message = exception instanceof HttpException
      ? exception.getResponse()
      : { statusCode: 500, message: 'Internal server error' };

    if (status >= 500) {
      const err = exception as any;
      this.logger.error(
        `[${req.method}] ${req.url} -> ${status} | ${err?.message ?? exception}`,
        err?.stack ?? String(exception),
      );
    }

    res.status(status).json(message);
  }
}

async function bootstrap() {
  const uploadsDir = process.env.UPLOADS_DIR || join(process.cwd(), 'uploads');
  mkdirSync(uploadsDir, { recursive: true });

  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Atrás do Nginx: req.ip passa a ser o IP real do cliente (X-Forwarded-For).
  app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));
  app.disable('x-powered-by');
  app.enableShutdownHooks();

  const frontendOrigins = (process.env.FRONTEND_URL ?? '').split(',').map(o => o.trim()).filter(Boolean);
  app.use((req: any, res: any, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!req.path.startsWith('/uploads/')) {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    }
    next();
  });
  // Login do painel passa pelo servidor do próprio painel (Vercel), que guarda o refresh token
  // em cookie HttpOnly. Ele repassa o IP real do navegador; só aceitamos esse cabeçalho com o
  // segredo compartilhado (WEB_PROXY_SECRET) — sem ele, ninguém forja o IP de origem.
  const proxySecret = process.env.WEB_PROXY_SECRET ?? '';
  app.use((req: any, _res: any, next: () => void) => {
    const given = req.headers['x-eplen-proxy'];
    const clientIp = req.headers['x-eplen-client-ip'];
    delete req.headers['x-eplen-proxy'];
    delete req.headers['x-eplen-client-ip'];
    if (proxySecret.length >= 32 && typeof given === 'string' && given.length === proxySecret.length
        && timingSafeEqual(Buffer.from(given), Buffer.from(proxySecret))
        && typeof clientIp === 'string' && isIP(clientIp)) {
      Object.defineProperty(req, 'ip', { value: clientIp, configurable: true });
    }
    next();
  });
  // Partes da gravação da sessão chegam como binário (20 MB cada, abaixo do limite do Nginx).
  app.use('/api/recordings', raw({ type: 'application/octet-stream', limit: '21mb' }));
  // Partes/original da gravação em envio ficam fora do acesso público
  app.use('/uploads/recordings/tmp', (_req: any, res: any) => res.status(404).end());
  app.useStaticAssets(uploadsDir, {
    prefix: '/uploads',
    setHeaders: (res, filePath) => {
      // Nomes aleatórios: cada upload novo tem URL nova, o navegador pode guardar por 30 dias.
      res.setHeader('Cache-Control', 'public, max-age=2592000');
      // Leitor de PDF do painel (usado dentro do app) baixa o arquivo via fetch: libera só o painel oficial.
      const origin = (res as any).req?.headers?.origin;
      if (origin && frontendOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      if (filePath.toLowerCase().endsWith('.svg')) {
        // SVG pode carregar script: servido em sandbox, sem execução.
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      } else {
        // PDFs do regimento/pauta são exibidos em iframe no frontend.
        res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${frontendOrigins.join(' ')}`);
      }
    },
  });
  app.useGlobalFilters(new GlobalExceptionFilter());

  app.setGlobalPrefix('api');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  const allowedOrigins = process.env.FRONTEND_URL
    ? process.env.FRONTEND_URL.split(',').map(o => o.trim())
    : true;

  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
  });

  const swaggerEnabled =
    process.env.NODE_ENV !== 'production' || process.env.SWAGGER_ENABLED === 'true';
  if (swaggerEnabled) {
    const config = new DocumentBuilder()
      .setTitle('E-Plenarius API')
      .setDescription('Sistema de votação para Câmaras Municipais')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = process.env.PORT || process.env.BACKEND_PORT || 3001;
  await app.listen(port, '0.0.0.0');
  console.log(`Backend rodando em http://0.0.0.0:${port} (rede local disponível)`);
  if (swaggerEnabled) console.log(`Swagger em http://localhost:${port}/api/docs`);
}
bootstrap();
