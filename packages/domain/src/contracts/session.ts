import { z } from 'zod';

export const UserRoleSchema = z.enum(['planner', 'admin']);
export type UserRole = z.infer<typeof UserRoleSchema>;

/** The signed-in user as the SPA sees it (`GET /api/me`); the session cookie itself is HttpOnly. */
export const SessionUserSchema = z.strictObject({
  email: z.string().min(1),
  role: UserRoleSchema,
});
export type SessionUser = z.infer<typeof SessionUserSchema>;
