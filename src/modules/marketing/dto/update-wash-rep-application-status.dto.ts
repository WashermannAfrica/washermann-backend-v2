import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { WashRepApplicationStatus } from '../../../database/entities/wash-rep-application.entity';

export class UpdateWashRepApplicationStatusDto {
  @ApiProperty({ enum: ['new', 'reviewing', 'accepted', 'rejected'] })
  @IsIn(['new', 'reviewing', 'accepted', 'rejected'])
  status: WashRepApplicationStatus;
}
