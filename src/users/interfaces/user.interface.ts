export interface User {
  id: string;
  email: string;
  password_hash?: string;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface UserProfile {
  user_id: string;
  full_name: string;
  avatar_url: string | null;
  bio: string | null;
  timezone: string;
  created_at: Date;
  updated_at: Date;
}

/** User without sensitive fields — safe for API responses */
export type SafeUser = Omit<User, 'password_hash'>;

/** User joined with profile data */
export interface UserWithProfile extends SafeUser {
  full_name: string;
  avatar_url: string | null;
  bio: string | null;
  timezone: string;
}
