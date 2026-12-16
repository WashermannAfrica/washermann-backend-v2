import { ApiProperty } from '@nestjs/swagger';
import { IsLatitude, IsLongitude, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * A rep setting / overriding their operating location from the app.
 * `label` is the human-readable place name for dashboard display.
 */
export class UpdateRepLocationDto {
  @ApiProperty({ example: 6.5244 })
  @IsLatitude()
  latitude: number;

  @ApiProperty({ example: 3.3792 })
  @IsLongitude()
  longitude: number;

  @ApiProperty({ required: false, example: 'Yaba, Lagos' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  label?: string;
}
