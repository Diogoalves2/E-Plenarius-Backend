import { OmitType, PartialType } from '@nestjs/swagger';
import { CreateAgendaItemDto } from './create-agenda-item.dto';

/** Edição de item da pauta: tudo opcional; sessão e câmara não mudam. pdfUrl '' remove o PDF. */
export class UpdateAgendaItemDto extends PartialType(OmitType(CreateAgendaItemDto, ['sessionId', 'chamberId'] as const)) {}
