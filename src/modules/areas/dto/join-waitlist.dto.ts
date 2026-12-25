import { ApiProperty } from '@nestjs/swagger';
import {
  IsLatitude,
  IsLongitude,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class JoinWaitlistDto {
  @ApiProperty({ example: 6.6018 })
  @IsLatitude()
  latitude: number;

  @ApiProperty({ example: 3.3515 })
  @IsLongitude()
  longitude: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  addressText?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  areaLabel?: string;
}
