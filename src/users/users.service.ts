import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { DATABASE_POOL } from '../database/index.js';
import { User } from './interfaces/user.interface.js';
import { CreateUserDto } from './dto/create-user.dto.js';
import { UpdateUserDto } from './dto/update-user.dto.js';
import { QueryUserDto } from './dto/query-user.dto.js';
import { PaginatedResponse } from '../common/interfaces/index.js';

@Injectable()
export class UsersService {
  constructor(@Inject(DATABASE_POOL) private readonly pool: Pool) {}

  async findAll(query: QueryUserDto): Promise<PaginatedResponse<User>> {
    const {
      page = 1,
      limit = 10,
      name,
      email,
      sortBy = 'id',
      sortOrder = 'ASC',
    } = query;

    const offset = (page - 1) * limit;
    const params: unknown[] = [];
    const conditions: string[] = [];

    // --- Build WHERE conditions ---
    if (name) {
      params.push(`%${name}%`);
      conditions.push(`name ILIKE $${params.length}`);
    }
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
    const { rows } = await this.pool.query<User>(
      `SELECT * FROM users ${where}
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

  async findOne(id: number): Promise<User> {
    const { rows } = await this.pool.query<User>(
      'SELECT * FROM users WHERE id = $1',
      [id],
    );

    if (!rows[0]) {
      throw new NotFoundException(`User with id ${id} not found`);
    }

    return rows[0];
  }

  async create(dto: CreateUserDto): Promise<User> {
    // Check if email is already taken
    const existing = await this.pool.query(
      'SELECT id FROM users WHERE email = $1',
      [dto.email],
    );
    if (existing.rows.length > 0) {
      throw new ConflictException('A user with this email already exists');
    }

    const { rows } = await this.pool.query<User>(
      `INSERT INTO users (name, email, created_at)
       VALUES ($1, $2, NOW())
       RETURNING *`,
      [dto.name, dto.email],
    );

    return rows[0];
  }

  async update(id: number, dto: UpdateUserDto): Promise<User> {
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

    const { rows } = await this.pool.query<User>(
      `UPDATE users
       SET name = COALESCE($1, name),
           email = COALESCE($2, email)
       WHERE id = $3
       RETURNING *`,
      [dto.name ?? null, dto.email ?? null, id],
    );

    return rows[0];
  }

  async remove(id: number): Promise<void> {
    // Ensure user exists before deleting
    await this.findOne(id);

    await this.pool.query('DELETE FROM users WHERE id = $1', [id]);
  }
}