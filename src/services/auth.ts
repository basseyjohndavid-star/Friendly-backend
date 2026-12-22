export interface RegisterPayload {
  displayName: string;
  email: string;
  password: string;
  dateOfBirth: string; // dd/MM/yyyy
}

// Simple in‑memory store for demonstration purposes.
// In a production app you would use a database (PostgreSQL, MongoDB, etc.).
const users = new Map<string, Awaited<ReturnType<typeof registerUser>>>();

async function registerUser(payload: RegisterPayload) {
  // Basic duplicate check
  for (const existing of users.values()) {
    if (existing.email === payload.email) {
      const err = new Error('EMAIL_ALREADY_EXISTS');
      err['status'] = 409;
      throw err;
    }
  }

  const id = Math.random().toString(36).substring(2, 15);
  const createdAt = new Date();
  const user = {
    id,
    displayName: payload.displayName,
    email: payload.email,
    password: payload.password, // never store plain password in production!
    dateOfBirth: payload.dateOfBirth,
    createdAt,
  };
  users.set(id, user);
  return user;
}

export { registerUser };
