import { Controller, Get, Post, Patch, Delete, Body, Param, UseGuards, ParseUUIDPipe } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AgendaService } from './agenda.service';
import { CreateAgendaItemDto } from './dto/create-agenda-item.dto';
import { UpdateAgendaItemDto } from './dto/update-agenda-item.dto';
import { AuditService } from '../audit/audit.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ChamberAccessService } from '../common/access/chamber-access.service';
import { maskSecretCounts } from '../common/integrity';
import { ChambersService } from '../chambers/chambers.service';

@ApiTags('agenda')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('agenda')
export class AgendaController {
  constructor(
    private readonly agendaService: AgendaService,
    private readonly access: ChamberAccessService,
    private readonly chambers: ChambersService,
    private readonly audit: AuditService,
  ) {}

  @Patch(':id')
  @UseGuards(RolesGuard)
  @Roles('presidente')
  @ApiOperation({ summary: 'Editar item da pauta (só antes de ser votado)' })
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateAgendaItemDto, @CurrentUser() user: any) {
    await this.access.assertAgendaItem(user, id);
    const item = await this.agendaService.update(id, dto);
    await this.audit.log({
      chamberId: item.chamberId, sessionId: item.sessionId, userId: user.id, action: 'agenda:updated',
      targetType: 'agenda_item', targetId: id, detail: { number: item.number, campos: Object.keys(dto) },
    });
    return maskSecretCounts(item);
  }

  @Delete(':id')
  @UseGuards(RolesGuard)
  @Roles('presidente')
  @ApiOperation({ summary: 'Excluir item da pauta (só antes de ser votado)' })
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any) {
    await this.access.assertAgendaItem(user, id);
    const item = await this.agendaService.remove(id);
    await this.audit.log({
      chamberId: item.chamberId, sessionId: item.sessionId, userId: user.id, action: 'agenda:deleted',
      targetType: 'agenda_item', targetId: id, detail: { number: item.number, title: item.title },
    });
    return { ok: true };
  }

  @Post()
  @UseGuards(RolesGuard)
  @Roles('presidente')
  @ApiOperation({ summary: 'Adicionar item à pauta' })
  async create(@Body() dto: CreateAgendaItemDto, @CurrentUser() user: any) {
    const session = await this.access.assertSession(user, dto.sessionId);
    const rules = await this.chambers.getRules(session.chamberId);
    // chamberId sempre o da sessão — nunca o enviado pelo cliente.
    // Maioria: a escolhida no formulário ou a padrão da câmara para o tipo de matéria.
    return this.agendaService.create({
      ...dto,
      chamberId: session.chamberId,
      majority: dto.majority ?? rules.majorityByType[dto.type] ?? 'simples',
    });
  }

  @Get('session/:sessionId')
  @Public()
  @ApiOperation({ summary: 'Listar itens da pauta de uma sessão' })
  async findBySession(@Param('sessionId', ParseUUIDPipe) sessionId: string) {
    return (await this.agendaService.findBySession(sessionId)).map(maskSecretCounts);
  }

  @Get('session/:sessionId/active-voting')
  @Public()
  @ApiOperation({ summary: 'Item atualmente em votação' })
  async findActiveVoting(@Param('sessionId', ParseUUIDPipe) sessionId: string) {
    const item = await this.agendaService.findActiveVoting(sessionId);
    return item ? maskSecretCounts(item) : null;
  }

  @Get('chamber/:chamberId/voted')
  @ApiOperation({ summary: 'Listar todos os projetos votados (aprovados/rejeitados) da câmara' })
  async findVotedByChamber(@Param('chamberId', ParseUUIDPipe) chamberId: string, @CurrentUser() user: any) {
    this.access.assertChamber(user, chamberId);
    return (await this.agendaService.findVotedByChamber(chamberId)).map(maskSecretCounts);
  }

  @Get(':id')
  @Public()
  @ApiOperation({ summary: 'Buscar item por ID' })
  async findOne(@Param('id', ParseUUIDPipe) id: string) {
    return maskSecretCounts(await this.agendaService.findOne(id));
  }
}
