import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { DATABASE_POOL } from '../database/index.js';
import type { SafeUser, UserWithProfile } from './interfaces/user.interface.js';
import { UpdateUserDto } from './dto/update-user.dto.js';
import { QueryUserDto } from './dto/query-user.dto.js';
import { PaginatedResponse } from '../common/interfaces/index.js';

/** Columns safe to return in API responses (never includes password_hash) */
const SAFE_USER_COLUMNS = 'id, email, is_active, created_at, updated_at';

@Injectable()
export class UsersService {
  constructor(@Inject(DATABASE_POOL) private readonly pool: Pool) {}

  async findAll(query: QueryUserDto): Promise<PaginatedResponse<SafeUser>> {
    const {
      page = 1,
      limit = 10,
      email,
      sortBy = 'created_at',
      sortOrder = 'ASC',
    } = query;

    const offset = (page - 1) * limit;
    const params: unknown[] = [];
    const conditions: string[] = [];

    // --- Build WHERE conditions ---
    if (email) {
      params.push(`%${email}%`);
      conditions.push(`email ILIKE $${params.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // --- Total count for pagination meta ---
    const countResult = await this.pool.query(
      `SELECT COUNT(*) FROM users ${where}`,
      params,
    );
    const total = parseInt(countResult.rows[0].count, 10);

    // --- Fetch page of results ---
    // sortBy is validated by @IsIn in QueryUserDto — safe to interpolate
    params.push(limit, offset);
    const { rows } = await this.pool.query<SafeUser>(
      `SELECT ${SAFE_USER_COLUMNS} FROM users ${where}
       ORDER BY ${sortBy} ${sortOrder}
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    return {
      data: rows,
      meta: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: string): Promise<SafeUser> {
    const { rows } = await this.pool.query<SafeUser>(
      `SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = $1`,
      [id],
    );

    if (!rows[0]) {
      throw new NotFoundException(`User with id ${id} not found`);
    }

    return rows[0];
  }

  async findOneWithProfile(id: string): Promise<UserWithProfile> {
    const { rows } = await this.pool.query<UserWithProfile>(
      `SELECT u.id, u.email, u.is_active, u.created_at, u.updated_at,
              p.full_name, p.avatar_url, p.bio, p.timezone
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id = $1`,
      [id],
    );

    if (!rows[0]) {
      throw new NotFoundException(`User with id ${id} not found`);
    }

    return rows[0];
  }

  async update(id: string, dto: UpdateUserDto): Promise<SafeUser> {
    // Ensure user exists
    await this.findOne(id);

    // Check email conflict if email is being changed
    if (dto.email) {
      const existing = await this.pool.query(
        'SELECT id FROM users WHERE email = $1 AND id != $2',
        [dto.email, id],
      );
      if (existing.rows.length > 0) {
        throw new ConflictException('A user with this email already exists');
      }
    }

    const { rows } = await this.pool.query<SafeUser>(
      `UPDATE users
       SET email = COALESCE($1, email)
       WHERE id = $2
       RETURNING ${SAFE_USER_COLUMNS}`,
      [dto.email ?? null, id],
    );

    return rows[0];
  }

  async remove(id: string): Promise<void> {
    // Ensure user exists before deleting
    await this.findOne(id);

    await this.pool.query('DELETE FROM users WHERE id = $1', [id]);
  }
}