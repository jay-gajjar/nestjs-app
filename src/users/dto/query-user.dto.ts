import { IsOptional, IsString, IsIn } from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/index.js';

export class QueryUserDto extends PaginationQueryDto {
  // --- User-specific filters ---
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  email?: string;

  // --- Whitelist allowed sort columns for users ---
  @IsOptional()
  @IsIn(['id', 'name', 'email', 'created_at'])
  sortBy?: string = 'id';
}
