import { Controller, Get, Post, Delete, Param, Body, Patch, UseGuards, HttpCode, ParseUUIDPipe, BadRequestException, Ip } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { ChambersService } from '../chambers/chambers.service';
import { SessionsService } from './sessions.service';
import { CreateSessionDto } from './dto/create-session.dto';
import { UpdateStreamDto } from './dto/update-stream.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SessionControlGuard } from '../voting/session-control.guard';
import { PresidingService } from '../voting/presiding.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { ChamberAccessService } from '../common/access/chamber-access.service';
import { AtaService } from './ata.service';
import { DevicesService } from '../devices/devices.service';
import { IsString, Matches } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class SignedAtaDto {
  @ApiProperty({ example: '/uploads/doc_0123456789abcdef0123456789abcdef.pdf' })
  @IsString()
  @Matches(/^\/uploads\/doc_[0-9a-f]{32}\.pdf$/, { message: 'Envie o PDF da ata pelo painel.' })
  url: string;
}

export class SetPhaseDto {
  @ApiProperty({ example: 'ordem_do_dia' })
  @IsString() @Matches(/^[a-z0-9_]{2,40}$/)
  phase: string;
}

@ApiTags('sessions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('sessions')
export class SessionsController {
  constructor(
    private readonly sessionsService: SessionsService,
    private readonly access: ChamberAccessService,
    private readonly ataService: AtaService,
    private readonly chambers: ChambersService,
    private readonly devices: DevicesService,
    private readonly presiding: PresidingService,
  ) {}

  @Post()
  @UseGuards(RolesGuard)
  @Roles('presidente')
  @ApiOperation({ summary: 'Criar sessão' })
  create(@Body() dto: CreateSessionDto, @CurrentUser() user: any) {
    this.access.assertChamber(user, dto.chamberId);
    return this.sessionsService.create(dto, user.id);
  }

  @Get('chamber/:chamberId')
  @Public()
  @ApiOperation({ summary: 'Listar sessões da câmara' })
  findByChamber(@Param('chamberId', ParseUUIDPipe) chamberId: string) {
    return this.sessionsService.findByChamber(chamberId);
  }

  @Get('active/:chamberId')
  @Public()
  @ApiOperation({ summary: 'Sessão em andamento' })
  findActive(@Param('chamberId', ParseUUIDPipe) chamberId: string) {
    return this.sessionsService.findActive(chamberId);
  }

  @Get('current/:chamberId')
  @Public()
  @ApiOperation({ summary: 'Sessão atual (em andamento ou agendada mais próxima)' })
  findCurrent(@Param('chamberId', ParseUUIDPipe) chamberId: string) {
    return this.sessionsService.findCurrent(chamberId);
  }

  @Get(':id')
  @Public()
  @ApiOperation({ summary: 'Buscar sessão por ID' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.sessionsService.findOne(id);
  }

  @Patch(':id/start')
  @UseGuards(RolesGuard)
  @Roles('presidente', 'vice_presidente')
  @ApiOperation({ summary: 'Iniciar sessão' })
  async start(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any) {
    await this.access.assertSession(user, id);
    return this.sessionsService.start(id, user.id);
  }

  @Patch(':id/end')
  @UseGuards(RolesGuard)
  @Roles('presidente', 'vice_presidente')
  @ApiOperation({ summary: 'Encerrar sessão' })
  async end(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any) {
    await this.access.assertSession(user, id);
    return this.sessionsService.end(id, user.id);
  }

  @Patch(':id/phase')
  @UseGuards(SessionControlGuard)
  @ApiOperation({ summary: 'Mudar a fase do roteiro da sessão' })
  async setPhase(@Param('id', ParseUUIDPipe) id: string, @Body() body: SetPhaseDto, @CurrentUser() user: any) {
    await this.access.assertSession(user, id);
    return this.sessionsService.setPhase(id, body.phase, user.id);
  }

  @Get(':id/presiding')
  @ApiOperation({ summary: 'Quem preside a sessão agora no app (presidente → vice → 1º → 2º secretário presentes e conectados)' })
  async presidingNow(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any) {
    await this.access.assertSession(user, id);
    return (await this.presiding.resolve(id)) ?? { sessionId: id, userId: null };
  }

  @Get(':id/ata')
  @Public()
  @ApiOperation({ summary: 'Ata da sessão montada da auditoria (presenças, roteiro, falas, votações, hashes)' })
  ata(@Param('id', ParseUUIDPipe) id: string) {
    return this.ataService.build(id);
  }

  @Patch(':id/ata/assinada')
  @UseGuards(RolesGuard)
  @Roles('presidente', 'vice_presidente', 'secretaria')
  @ApiOperation({ summary: 'Publicar a ata assinada digitalmente (PDF com assinatura gov.br/ICP-Brasil)' })
  async attachSignedAta(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SignedAtaDto,
    @CurrentUser() user: any,
  ) {
    await this.access.assertSession(user, id);
    return this.sessionsService.attachSignedAta(id, body.url, user.id);
  }

  @Patch(':id/stream')
  @UseGuards(RolesGuard)
  @Roles('presidente', 'vice_presidente')
  @ApiOperation({ summary: 'Atualizar dados da transmissão (YouTube)' })
  async updateStream(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateStreamDto,
    @CurrentUser() user: any,
  ) {
    await this.access.assertSession(user, id);
    return this.sessionsService.updateStream(id, body);
  }

  @Post(':id/presence')
  @ApiOperation({ summary: 'Confirmar presença na sessão' })
  async confirmPresence(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any, @Ip() ip: string) {
    const session = await this.access.assertSession(user, id);
    if (session.status === 'encerrada') throw new BadRequestException('Sessão já encerrada');
    await this.chambers.assertVotingAccess(user, ip);
    return this.sessionsService.confirmPresence(id, user.id);
  }

  @Post(':id/presence/:userId')
  @UseGuards(RolesGuard)
  @Roles('presidente')
  @ApiOperation({ summary: 'Presidente marca manualmente a presença de um membro' })
  async markPresence(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) memberId: string,
    @CurrentUser() user: any,
    @Ip() ip: string,
  ) {
    await this.access.assertSession(user, id);
    await this.chambers.assertVotingAccess(user, ip);
    return this.sessionsService.markPresenceManually(id, memberId, user.id, ip);
  }

  @Delete(':id/presence/:userId')
  @HttpCode(200)
  @UseGuards(RolesGuard)
  @Roles('presidente')
  @ApiOperation({ summary: 'Presidente desmarca manualmente a presença de um membro' })
  async unmarkPresence(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) memberId: string,
    @CurrentUser() user: any,
    @Ip() ip: string,
  ) {
    await this.access.assertSession(user, id);
    await this.chambers.assertVotingAccess(user, ip);
    await this.sessionsService.unmarkPresenceManually(id, memberId, user.id, ip);
    return { ok: true };
  }

  @Get(':id/presences')
  @Public()
  @ApiOperation({ summary: 'Listar presenças da sessão' })
  getPresences(@Param('id', ParseUUIDPipe) id: string) {
    return this.sessionsService.getPresences(id);
  }

  @Delete('leave')
  @HttpCode(200)
  @ApiOperation({ summary: 'Sair da sessão ativa (remove presença e notifica quórum)' })
  async leaveActiveSession(@CurrentUser() user: any) {
    // O app do tablet chama esta rota ao sair da conta (inclusive APKs antigos)
    if (user.device) await this.devices.markLoggedOut(user.device);
    return this.sessionsService.leaveActiveSession(user.id, user.chamberId ?? undefined);
  }
}
