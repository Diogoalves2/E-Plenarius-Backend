import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { UserRole } from '../entities/user.entity';

/** Campos editáveis via PATCH /users/:id. Qualquer outro campo é rejeitado pelo ValidationPipe. */
export class UpdateUserDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(2)
  name?: string;

  @ApiPropertyOptional() @IsOptional() @IsEmail()
  email?: string;

  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString()
  @Matches(/^[a-zA-Z0-9._-]{3,30}$/, { message: 'Usuário: 3 a 30 letras, números, ponto, hífen ou sublinhado (sem espaços nem @).' })
  username?: string | null;

  @ApiPropertyOptional({ enum: ['presidente', 'vice_presidente', 'vereador', 'secretaria'] })
  @IsOptional() @IsIn(['presidente', 'vice_presidente', 'vereador', 'secretaria'])
  role?: UserRole;

  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString()
  title?: string | null;

  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString()
  party?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(4)
  initials?: string;

  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString()
  @ValidateIf(o => !!o.avatarUrl) @Matches(/^\/uploads\/[\w.-]+$/, { message: 'Foto inválida: envie a imagem pelo sistema.' })
  avatarUrl?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class ChangePasswordDto {
  @ApiProperty() @IsString()
  currentPassword: string;

  @ApiProperty({ minLength: 8 }) @IsString() @MinLength(8, { message: 'A senha deve ter pelo menos 8 caracteres.' })
  newPassword: string;
}

export class AdminResetPasswordDto {
  @ApiProperty({ minLength: 8 }) @IsString() @MinLength(8, { message: 'A senha deve ter pelo menos 8 caracteres.' })
  newPassword: string;
}

/** PATCH /users/me — o próprio usuário troca o nome de usuário ('' remove). */
export class UpdateMeDto {
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString()
  @Matches(/^$|^[a-zA-Z0-9._-]{3,30}$/, { message: 'Usuário: 3 a 30 letras, números, ponto, hífen ou sublinhado (sem espaços nem @).' })
  username?: string;
}
