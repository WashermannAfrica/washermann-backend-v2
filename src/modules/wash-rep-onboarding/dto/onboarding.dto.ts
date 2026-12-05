import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, Length, MaxLength } from 'class-validator';

export class UpdateProfileImageDto {
  @ApiProperty()
  @IsString()
  @MaxLength(500)
  profileImageUrl: string;
}

export class UpdateNinDto {
  @ApiProperty({ example: '12345678901' })
  @IsString()
  @Length(11, 11, { message: 'NIN must be 11 digits' })
  ninNumber: string;

  @ApiProperty({ required: false, description: 'URL of the uploaded NIN slip/card image' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  ninImageUrl?: string;
}

export class UpdateGuarantorDto {
  @ApiProperty()
  @IsString()
  @Length(2, 200)
  name: string;

  @ApiProperty()
  @IsString()
  @Length(7, 30)
  phone: string;

  @ApiProperty()
  @IsString()
  @Length(2, 120)
  occupation: string;

  @ApiProperty()
  @IsString()
  @Length(2, 120)
  relationship: string;
}
