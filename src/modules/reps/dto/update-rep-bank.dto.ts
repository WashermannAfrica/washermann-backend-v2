import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * A rep's saved payout bank account. Stored for prefill; the auditable snapshot
 * of the account used for a given payout lives on each PayoutRequest.
 */
export class UpdateRepBankDto {
  @ApiProperty({ example: '044', description: 'Paystack bank code' })
  @IsString()
  @MaxLength(20)
  bankCode: string;

  @ApiProperty({ example: '0123456789', description: '10-digit NUBAN account number' })
  @IsString()
  @Matches(/^\d{10}$/, { message: 'accountNumber must be a 10-digit NUBAN' })
  accountNumber: string;

  @ApiProperty({ example: 'Ada Obi' })
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  accountName: string;
}
