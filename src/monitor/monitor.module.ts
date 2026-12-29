import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MonitorEvent } from './monitor-event.entity';
import { Device } from '../devices/entities/device.entity';
import { MonitorService } from './monitor.service';
import { MonitorController } from './monitor.controller';

@Module({
  imports: [TypeOrmModule.forFeature([MonitorEvent, Device])],
  providers: [MonitorService],
  controllers: [MonitorController],
})
export class MonitorModule {}
