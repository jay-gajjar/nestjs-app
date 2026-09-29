import { IsEmail, IsIn, IsOptional, IsString } from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/index.js';

export class QueryUserDto extends PaginationQueryDto {
  @IsEmail()
  @IsOptional()
  email?: string;

  @IsString()
  @IsOptional()
  @IsIn(['id', 'email', 'created_at', 'updated_at'])
  override sortBy?: string = 'created_at';
}
