import { Body, Controller, ForbiddenException, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { MonitorService } from './monitor.service';

export class HeartbeatDto {
  /** 0 a 1 (expo-battery). */
  @IsOptional() @IsNumber() @Min(0) @Max(1)
  battery?: number;

  @IsOptional() @IsBoolean()
  charging?: boolean;

  @IsOptional() @IsString() @MaxLength(20)
  appVersion?: string;

  @IsOptional() @IsString() @MaxLength(64)
  updateId?: string;

  @IsOptional() @IsString() @MaxLength(60)
  screen?: string;
}

@ApiTags('monitor')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('monitor')
export class MonitorController {
  constructor(private readonly monitor: MonitorService) {}

  @Get()
  @UseGuards(RolesGuard)
  @Roles('superadmin')
  @ApiOperation({ summary: 'Painel de monitoramento (superadmin): sistema, sessões, tablets, erros e segurança' })
  snapshot(@Query('group') group?: string, @Query('level') level?: string) {
    return this.monitor.snapshot({ group, level });
  }

  @Get('chamber')
  @UseGuards(RolesGuard)
  @Roles('presidente', 'vice_presidente', 'secretaria')
  @ApiOperation({ summary: 'Tablets da própria câmara (sinal e bateria) para o presidente conferir antes da sessão' })
  chamberTablets(@CurrentUser() user: any) {
    if (!user.chamberId) throw new ForbiddenException('Usuário sem câmara.');
    return this.monitor.chamberTablets(user.chamberId);
  }

  @Post('heartbeat')
  @HttpCode(200)
  @ApiOperation({ summary: 'Batimento do tablet (a cada minuto): bateria, versão do app, tela atual' })
  heartbeat(@Body() dto: HeartbeatDto, @CurrentUser() user: any) {
    if (!user.device) throw new ForbiddenException('Só tablets autorizados enviam batimento.');
    return this.monitor.heartbeat(user.device, user.id, user.chamberId ?? null, dto);
  }
}
