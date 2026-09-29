import {
  ConflictException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Pool } from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { DATABASE_POOL } from '../database/index.js';
import type { User, SafeUser, UserWithProfile } from '../users/interfaces/user.interface.js';
import type { AuthTokens, JwtPayload, StoredRefreshToken } from './interfaces/index.js';
import { RegisterDto } from './dto/register.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { RefreshTokenDto } from './dto/refresh-token.dto.js';

const BCRYPT_ROUNDS = 12;

@Injectable()
export class AuthService {
  constructor(
    @Inject(DATABASE_POOL) private readonly pool: Pool,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  // ──────────────────────────────────────────────
  // REGISTER
  // ──────────────────────────────────────────────

  async register(dto: RegisterDto): Promise<SafeUser> {
    // Check email uniqueness
    const existing = await this.pool.query(
      'SELECT id FROM users WHERE email = $1',
      [dto.email],
    );
    if (existing.rows.length > 0) {
      throw new ConflictException('A user with this email already exists');
    }

    // Hash password
    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);

    // Transaction: insert user + profile
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: [user] } = await client.query<SafeUser>(
        `INSERT INTO users (email, password_hash)
         VALUES ($1, $2)
         RETURNING id, email, is_active, created_at, updated_at`,
        [dto.email, passwordHash],
      );

      await client.query(
        `INSERT INTO user_profiles (user_id, full_name, timezone)
         VALUES ($1, $2, $3)`,
        [user.id, dto.full_name, dto.timezone ?? 'UTC'],
      );

      await client.query('COMMIT');
      return user;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // ──────────────────────────────────────────────
  // LOGIN
  // ──────────────────────────────────────────────

  async login(dto: LoginDto): Promise<AuthTokens> {
    // Find user with password_hash (explicitly selected)
    const { rows } = await this.pool.query<User>(
      'SELECT id, email, password_hash, is_active FROM users WHERE email = $1',
      [dto.email],
    );
    const user = rows[0];

    if (!user || !user.password_hash) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const isPasswordValid = await bcrypt.compare(dto.password, user.password_hash);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    if (!user.is_active) {
      throw new UnauthorizedException('Account is deactivated');
    }

    return this.generateTokens(user.id, user.email);
  }

  // ──────────────────────────────────────────────
  // REFRESH TOKENS (with reuse detection)
  // ──────────────────────────────────────────────

  async refreshTokens(dto: RefreshTokenDto): Promise<AuthTokens> {
    // 1. Hash the incoming token to look it up
    const tokenHash = createHash('sha256').update(dto.refresh_token).digest('hex');

    // 2. Find the stored token
    const { rows } = await this.pool.query<StoredRefreshToken>(
      `SELECT id, user_id, family_id, is_revoked, expires_at
       FROM refresh_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    const storedToken = rows[0];

    if (!storedToken) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // 3. 🚨 REUSE DETECTION
    // If token was already revoked, someone is replaying a stolen token.
    // Revoke the entire family to protect the user.
    if (storedToken.is_revoked) {
      await this.pool.query(
        'UPDATE refresh_tokens SET is_revoked = TRUE WHERE family_id = $1',
        [storedToken.family_id],
      );
      throw new UnauthorizedException('Token reuse detected — session has been revoked for security');
    }

    // 4. Check expiry
    if (new Date(storedToken.expires_at) < new Date()) {
      throw new UnauthorizedException('Refresh token has expired');
    }

    // 5. Verify user still exists and is active
    const { rows: users } = await this.pool.query<Pick<User, 'id' | 'email' | 'is_active'>>(
      'SELECT id, email, is_active FROM users WHERE id = $1',
      [storedToken.user_id],
    );

    if (!users[0] || !users[0].is_active) {
      throw new UnauthorizedException('Account not found or deactivated');
    }

    // 6. Rotate: revoke old, issue new (same family_id)
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Revoke old token
      await client.query(
        'UPDATE refresh_tokens SET is_revoked = TRUE WHERE id = $1',
        [storedToken.id],
      );

      // Generate new pair
      const tokens = await this.generateAndStoreRefreshToken(
        client,
        users[0].id,
        users[0].email,
        storedToken.family_id, // Preserve the family
      );

      await client.query('COMMIT');
      return tokens;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // ──────────────────────────────────────────────
  // LOGOUT
  // ──────────────────────────────────────────────

  async logout(dto: RefreshTokenDto): Promise<void> {
    const tokenHash = createHash('sha256').update(dto.refresh_token).digest('hex');

    // Find the token's family and revoke ALL tokens in it
    const { rows } = await this.pool.query<Pick<StoredRefreshToken, 'family_id'>>(
      'SELECT family_id FROM refresh_tokens WHERE token_hash = $1',
      [tokenHash],
    );

    if (rows[0]) {
      await this.pool.query(
        'UPDATE refresh_tokens SET is_revoked = TRUE WHERE family_id = $1',
        [rows[0].family_id],
      );
    }
    // Silently succeed even if token not found (idempotent logout)
  }

  // ──────────────────────────────────────────────
  // GET CURRENT USER PROFILE
  // ──────────────────────────────────────────────

  async getMe(userId: string): Promise<UserWithProfile> {
    const { rows } = await this.pool.query<UserWithProfile>(
      `SELECT u.id, u.email, u.is_active, u.created_at, u.updated_at,
              p.full_name, p.avatar_url, p.bio, p.timezone
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id = $1`,
      [userId],
    );

    if (!rows[0]) {
      throw new UnauthorizedException('User not found');
    }

    return rows[0];
  }

  // ──────────────────────────────────────────────
  // PRIVATE HELPERS
  // ──────────────────────────────────────────────

  /**
   * Generate access + refresh token pair, store refresh hash in DB.
   * Used by login() — creates a NEW token family.
   */
  private async generateTokens(userId: string, email: string): Promise<AuthTokens> {
    const client = await this.pool.connect();
    try {
      const tokens = await this.generateAndStoreRefreshToken(
        client,
        userId,
        email,
        undefined, // New family
      );
      return tokens;
    } finally {
      client.release();
    }
  }

  /**
   * Core token generation + DB storage.
   * If familyId is provided, reuses it (rotation). Otherwise creates a new family.
   */
  private async generateAndStoreRefreshToken(
    client: import('pg').PoolClient,
    userId: string,
    email: string,
    familyId?: string,
  ): Promise<AuthTokens> {
    const payload: JwtPayload = { sub: userId, email };
    const accessExpiresIn = this.configService.get<string>('JWT_ACCESS_EXPIRES_IN', '15m');
    const refreshExpiresIn = this.configService.get<string>('JWT_REFRESH_EXPIRES_IN', '7d');

    // Sign access token
    const access_token = await this.jwtService.signAsync(payload, {
      secret: this.configService.get<string>('JWT_ACCESS_SECRET'),
      expiresIn: accessExpiresIn as any,
    });

    // Sign refresh token with a unique jti
    const tokenId = randomUUID();
    const refresh_token = await this.jwtService.signAsync(
      { ...payload, jti: tokenId },
      {
        secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
        expiresIn: refreshExpiresIn as any,
      },
    );

    // Hash the refresh token for storage (never store raw)
    const tokenHash = createHash('sha256').update(refresh_token).digest('hex');

    // Calculate expiry from config
    const expiresAt = new Date(Date.now() + this.parseDuration(refreshExpiresIn));

    // Store in DB
    if (familyId) {
      // Token rotation — reuse existing family
      await client.query(
        `INSERT INTO refresh_tokens (user_id, token_hash, family_id, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [userId, tokenHash, familyId, expiresAt],
      );
    } else {
      // New login — new family (gen_random_uuid() default in schema)
      await client.query(
        `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [userId, tokenHash, expiresAt],
      );
    }

    return { access_token, refresh_token };
  }

  /**
   * Parse duration strings like '15m', '7d', '1h' into milliseconds.
   */
  private parseDuration(duration: string): number {
    const match = duration.match(/^(\d+)([smhd])$/);
    if (!match) {
      return 7 * 24 * 60 * 60 * 1000; // default 7 days
    }

    const value = parseInt(match[1], 10);
    const unit = match[2];

    switch (unit) {
      case 's': return value * 1000;
      case 'm': return value * 60 * 1000;
      case 'h': return value * 60 * 60 * 1000;
      case 'd': return value * 24 * 60 * 60 * 1000;
      default:  return 7 * 24 * 60 * 60 * 1000;
    }
  }
}
