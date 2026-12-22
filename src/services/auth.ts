import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import type { SignOptions } from 'jsonwebtoken';
import { eq } from 'drizzle-orm';

import { db } from '../db';
import { users } from '../db/schema';
import { HttpError } from '../errors';
import { computeAge, parseBirthday, toIsoDate, type LoginInput, type RegisterInput } from '../validation';

export interface PublicUser {
  id: string;
  displayName: string;
  email: string;
  ageGroup: string;
  isVerified: boolean;
}

export interface AuthResult {
  user: PublicUser;
  token: string;
}

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 16) {
    throw new HttpError(500, 'Server misconfigured: JWT_SECRET must be set to a strong value');
  }
  return secret;
}

function signToken(user: PublicUser): string {
  const expiresIn = (process.env.JWT_EXPIRES_IN ?? '30d') as SignOptions['expiresIn'];
  return jwt.sign({ email: user.email }, getJwtSecret(), {
    subject: user.id,
    expiresIn,
  });
}

function toPublicUser(row: typeof users.$inferSelect): PublicUser {
  return {
    id: row.id,
    displayName: row.displayName,
    email: row.email,
    ageGroup: row.ageGroup,
    isVerified: row.isVerified,
  };
}

function bcryptRounds(): number {
  const parsed = Number(process.env.BCRYPT_ROUNDS ?? 10);
  return Number.isFinite(parsed) && parsed >= 8 && parsed <= 14 ? parsed : 10;
}

export async function registerUser(input: RegisterInput): Promise<AuthResult> {
  const email = input.email.trim().toLowerCase();

  const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
  if (existing.length > 0) {
    throw new HttpError(409, 'An account with this email already exists');
  }

  const dob = parseBirthday(input.dateOfBirth);
  if (!dob) {
    throw new HttpError(400, 'Date of birth must be a real date in dd/mm/yyyy format');
  }

  const age = computeAge(dob);
  if (age < 13) {
    throw new HttpError(400, 'You must be at least 13 years old to use Freendly.');
  }

  const passwordHash = await bcrypt.hash(input.password, bcryptRounds());

  try {
    const [row] = await db
      .insert(users)
      .values({
        displayName: input.displayName.trim(),
        email,
        passwordHash,
        dateOfBirth: toIsoDate(dob),
        ageGroup: age < 18 ? '13-17' : '18+',
      })
      .returning();

    if (!row) {
      throw new HttpError(500, 'Could not create the account');
    }

    const user = toPublicUser(row);
    return { user, token: signToken(user) };
  } catch (error) {
    if ((error as { code?: string })?.code === '23505') {
      throw new HttpError(409, 'An account with this email already exists');
    }
    throw error;
  }
}

export async function loginUser(input: LoginInput): Promise<AuthResult> {
  const email = input.email.trim().toLowerCase();
  const [row] = await db.select().from(users).where(eq(users.email, email)).limit(1);

  if (!row) {
    throw new HttpError(401, 'Invalid email or password');
  }

  const passwordMatches = await bcrypt.compare(input.password, row.passwordHash);
  if (!passwordMatches) {
    throw new HttpError(401, 'Invalid email or password');
  }

  const user = toPublicUser(row);
  return { user, token: signToken(user) };
}
