import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateWashRepTutorialStepDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @IsInt()
  @Min(0)
  orderIndex?: number;

  @ApiProperty({ example: 'Welcome to Washermann' })
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  title: string;

  @ApiProperty({ example: 'As a Wash Rep you pick up, wash and deliver orders in your area.' })
  @IsString()
  @MinLength(2)
  body: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class UpdateWashRepTutorialStepDto extends PartialType(CreateWashRepTutorialStepDto) {}

export class CreateWashRepQuestionDto {
  @ApiProperty({ example: 'What should you do before collecting a customer’s laundry?' })
  @IsString()
  @MinLength(2)
  prompt: string;

  @ApiProperty({ type: [String], example: ['Count and log the items', 'Nothing', 'Wash immediately'] })
  @IsArray()
  @ArrayMinSize(2)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  options: string[];

  @ApiProperty({ example: 0, description: '0-based index of the correct option' })
  @IsInt()
  @Min(0)
  correctIndex: number;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class UpdateWashRepQuestionDto extends PartialType(CreateWashRepQuestionDto) {}

export class SubmitWashRepAssessmentDto {
  @ApiProperty({
    description: 'Map of question id → selected option index',
    example: { 'a1b2': 0, 'c3d4': 2 },
  })
  @IsObject()
  answers: Record<string, number>;
}
