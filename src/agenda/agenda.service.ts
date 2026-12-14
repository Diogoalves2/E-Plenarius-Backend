import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AgendaItem } from './entities/agenda-item.entity';
import { CreateAgendaItemDto } from './dto/create-agenda-item.dto';
import { UpdateAgendaItemDto } from './dto/update-agenda-item.dto';

@Injectable()
export class AgendaService {
  /** Matéria exibida no telão para leitura, por sessão. */
  private readonly presented = new Map<string, any>();

  getPresentation(sessionId: string): any | null {
    return this.presented.get(sessionId) ?? null;
  }

  setPresentation(sessionId: string, payload: any | null) {
    if (payload) this.presented.set(sessionId, payload);
    else this.presented.delete(sessionId);
  }

  constructor(
    @InjectRepository(AgendaItem)
    private readonly agendaRepo: Repository<AgendaItem>,
  ) {}

  async create(dto: CreateAgendaItemDto): Promise<AgendaItem> {
    const item = this.agendaRepo.create(dto);
    return this.agendaRepo.save(item);
  }

  findBySession(sessionId: string): Promise<AgendaItem[]> {
    return this.agendaRepo.find({
      where: { sessionId },
      order: { orderIndex: 'ASC' },
      relations: ['authorUser'],
    });
  }

  async findVotedByChamber(chamberId: string): Promise<AgendaItem[]> {
    return this.agendaRepo
      .createQueryBuilder('item')
      .leftJoinAndSelect('item.authorUser', 'author')
      .leftJoinAndSelect('item.session', 'session')
      .where('item.chamberId = :chamberId', { chamberId })
      .andWhere('item.status IN (:...statuses)', { statuses: ['aprovado', 'rejeitado'] })
      .orderBy('item.votingClosedAt', 'DESC')
      .addOrderBy('item.createdAt', 'DESC')
      .getMany();
  }

  /**
   * Edita o item só enquanto pendente. A condição de status vai no próprio UPDATE: se a
   * votação abrir ao mesmo tempo, nada é alterado (sem janela entre conferir e gravar).
   */
  async update(id: string, dto: UpdateAgendaItemDto): Promise<AgendaItem> {
    const before = await this.findOne(id);
    const patch: Record<string, any> = { ...dto };
    if (patch.pdfUrl === '') patch.pdfUrl = null;
    // Autor digitado de novo: o vínculo antigo com o vereador deixa de valer
    if (patch.authorName !== undefined && patch.authorUserId === undefined && patch.authorName !== before.authorName) patch.authorUserId = null;
    delete patch.status;
    const r = await this.agendaRepo.update({ id, status: 'pendente' } as any, patch);
    if (!r.affected) throw new BadRequestException('Projeto em votação ou já votado: não pode ser alterado.');
    return this.findOne(id);
  }

  /** Exclui o item só enquanto pendente (mesma trava no próprio DELETE). */
  async remove(id: string): Promise<AgendaItem> {
    const item = await this.findOne(id);
    const r = await this.agendaRepo.delete({ id, status: 'pendente' } as any);
    if (!r.affected) throw new BadRequestException('Projeto em votação ou já votado: não pode ser excluído.');
    if (this.getPresentation(item.sessionId)?.item?.id === id) this.setPresentation(item.sessionId, null);
    return item;
  }

  async findOne(id: string): Promise<AgendaItem> {
    const item = await this.agendaRepo.findOne({
      where: { id },
      relations: ['authorUser'],
    });
    if (!item) throw new NotFoundException('Item da pauta não encontrado');
    return item;
  }

  async findActiveVoting(sessionId: string): Promise<AgendaItem | null> {
    return this.agendaRepo.findOne({
      where: { sessionId, status: 'em_votacao' },
      relations: ['authorUser'],
    });
  }

  async openVoting(id: string): Promise<AgendaItem> {
    const item = await this.findOne(id);
    if (item.status !== 'pendente')
      throw new BadRequestException('Apenas itens pendentes podem ter votação aberta');

    const activeVoting = await this.findActiveVoting(item.sessionId);
    if (activeVoting)
      throw new BadRequestException('Já existe uma votação em andamento nessa sessão');

    item.status = 'em_votacao';
    item.votingOpenedAt = new Date();
    item.votesYes = 0;
    item.votesNo = 0;
    item.votesAbstain = 0;
    return this.agendaRepo.save(item);
  }
}
