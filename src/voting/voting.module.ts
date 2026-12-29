import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Vote } from './entities/vote.entity';
import { User } from '../users/entities/user.entity';
import { VotingService } from './voting.service';
import { VotingController } from './voting.controller';
import { VotingGateway } from './voting.gateway';
import { PresidingService } from './presiding.service';
import { SessionControlGuard } from './session-control.guard';
import { AgendaModule } from '../agenda/agenda.module';
import { AuditModule } from '../audit/audit.module';
import { ChambersModule } from '../chambers/chambers.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Vote, User]),
    AgendaModule,
    AuditModule,
    ChambersModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET'),
        signOptions: { expiresIn: config.get('JWT_EXPIRES_IN', '15m') },
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [VotingService, VotingGateway, PresidingService, SessionControlGuard],
  controllers: [VotingController],
  exports: [VotingService, VotingGateway, PresidingService, SessionControlGuard],
})
export class VotingModule {}
