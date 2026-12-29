import {
  Entity, PrimaryGeneratedColumn, Column, ManyToOne, OneToMany,
  JoinColumn, CreateDateColumn, UpdateDateColumn,
} from 'typeorm';
import { Chamber } from '../../chambers/entities/chamber.entity';
import { User } from '../../users/entities/user.entity';

export type SessionStatus = 'agendada' | 'em_andamento' | 'encerrada';
export type SessionType = 'ordinaria' | 'extraordinaria' | 'solene' | 'especial';

@Entity('sessions')
export class Session {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  chamberId: string;

  @ManyToOne(() => Chamber, { eager: false })
  @JoinColumn({ name: 'chamberId' })
  chamber: Chamber;

  @Column()
  number: number;

  @Column({ type: 'varchar', default: 'ordinaria' })
  type: SessionType;

  @Column({ type: 'date' })
  date: string;

  @Column({ nullable: true })
  scheduledAt: Date;

  @Column({ nullable: true })
  startedAt: Date;

  @Column({ nullable: true })
  endedAt: Date;

  @Column({ type: 'varchar', default: 'agendada' })
  status: SessionStatus;

  /** Fase atual do roteiro (chave de Chamber.sessionPhases / DEFAULT_PHASES). */
  @Column({ type: 'varchar', nullable: true })
  phase: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  phaseStartedAt: Date | null;

  @Column({ nullable: true })
  youtubeUrl: string;

  @Column({ nullable: true })
  youtubeThumbnailUrl: string;

  /** Ata em PDF assinada digitalmente (gov.br / ICP-Brasil), enviada depois do encerramento. */
  @Column({ type: 'varchar', length: 200, nullable: true })
  ataSignedUrl: string | null;

  /** SHA-256 do PDF assinado, registrado na auditoria (prova de qual arquivo foi publicado). */
  @Column({ type: 'varchar', length: 64, nullable: true })
  ataSignedHash: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  ataSignedAt: Date | null;

  /** Quantidade de assinaturas digitais encontradas no PDF. */
  @Column({ type: 'int', nullable: true })
  ataSignatures: number | null;

  @Column({ nullable: true })
  createdById: string;

  @ManyToOne(() => User, { eager: false })
  @JoinColumn({ name: 'createdById' })
  createdBy: User;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
