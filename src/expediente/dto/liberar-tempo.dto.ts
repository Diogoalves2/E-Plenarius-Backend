import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

export class LiberarTempoDto {
  @ApiPropertyOptional({ description: 'Fala sem limite de tempo: cronômetro crescente, encerrada pelo presidente' })
  @IsOptional() @IsBoolean()
  livre?: boolean;
}
