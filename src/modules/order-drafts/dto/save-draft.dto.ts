import { ApiProperty } from '@nestjs/swagger';
import {
  IsDateString,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { OrderDraftFlow } from '../../../database/entities/order-draft.entity';

export class SaveDraftDto {
  @ApiProperty({ enum: ['wash', 'logistics'] })
  @IsIn(['wash', 'logistics'])
  flowKind: OrderDraftFlow;

  @ApiProperty({ description: 'The in-progress order snapshot (client-shaped).' })
  @IsObject()
  payload: Record<string, unknown>;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  currentStep?: string;

  @ApiProperty({ description: 'Device ISO timestamp this snapshot was taken.' })
  @IsDateString()
  clientUpdatedAt: string;
}
