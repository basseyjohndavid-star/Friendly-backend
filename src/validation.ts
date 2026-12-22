import { z } from 'zod';

/** Parse a dd/mm/yyyy (also dd-mm-yyyy or dd.mm.yyyy) date. Returns null for impossible dates. */
export function parseBirthday(value: string): Date | null {
  const clean = value.replace(/\s/g, '');
  const match = clean.match(/^(\d{2})[\/\-.](\d{2})[\/\-.](\d{4})$/);
  if (!match) return null;

  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const dob = new Date(year, month - 1, day);

  if (dob.getFullYear() !== year || dob.getMonth() !== month - 1 || dob.getDate() !== day) {
    return null;
  }

  return dob;
}

export function computeAge(dob: Date): number {
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  const month = today.getMonth() - dob.getMonth();
  if (month < 0 || (month === 0 && today.getDate() < dob.getDate())) age--;
  return age;
}

/** Store dates as ISO YYYY-MM-DD in Postgres. */
export function toIsoDate(dob: Date): string {
  const year = dob.getFullYear();
  const month = String(dob.getMonth() + 1).padStart(2, '0');
  const day = String(dob.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export const registerSchema = z.object({
  displayName: z
    .string()
    .min(2, 'Display name must be at least 2 characters')
    .max(24, 'Display name must be 24 characters or fewer')
    .regex(
      /^[a-zA-Z0-9 _-]+$/,
      'Display name can only contain letters, numbers, spaces, hyphens and underscores'
    )
    .refine((val) => {
      const banned = ['admin', 'support', 'root', 'mod'];
      return !banned.includes(val.toLowerCase());
    }, 'Display name is reserved.'),
  email: z.string().trim().email('Enter a valid e-mail address'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters long')
    .regex(/[A-Z]/, 'Password needs at least one uppercase letter')
    .regex(/[a-z]/, 'Password needs at least one lowercase letter')
    .regex(/[0-9]/, 'Password needs at least one number'),
  dateOfBirth: z
    .string()
    .refine(
      (val) => parseBirthday(val) !== null,
      'Date of birth must be a real date in dd/mm/yyyy format (e.g., 29/02/2000)'
    )
    .refine((val) => {
      const dob = parseBirthday(val);
      return dob !== null && computeAge(dob) >= 13;
    }, 'You must be at least 13 years old to use Freendly.'),
});

export const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid e-mail address'),
  password: z.string().min(1, 'Password is required'),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;

export function firstZodError(error: z.ZodError, fallback: string): string {
  return error.issues[0]?.message ?? fallback;
}
