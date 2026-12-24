import { z } from 'zod';

// Remote control. A command names the state to end up in, never a change, so carrying it out twice does no harm.
// The site has limits of its own and may refuse what is valid here.

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/); // HH:MM in the site's own time zone

export const Command = z.discriminatedUnion('control', [
  /** Charge to 100%, or call that off. */
  z.strictObject({ control: z.literal('charge-full'), value: z.boolean() }),
  /** When a charge to 100% has to be finished. */
  z.strictObject({ control: z.literal('finish-by'), value: clock.refine((t) => t >= '07:00' && t <= '12:59', 'must be from 07:00 to 12:59') }),
  /** What to charge to at night, in percent, with a clear day ahead. */
  z.strictObject({ control: z.literal('night-target'), value: z.number().int().min(50).max(90).multipleOf(5) }),
]);
export type Command = z.infer<typeof Command>;
export type Control = Command['control'];

/** How long a site has to collect a command. */
export const COMMAND_TTL_MS = 2 * 60_000;
/** How recent a sign-in must be to send a command. */
export const FRESH_LOGIN_MS = 15 * 60_000;

export const PendingCommand = z.object({
  id: z.uuid(),
  expiresAt: z.number().int().positive(), // Unix milliseconds. The site checks it against its own clock.
  command: z.unknown(), // checked by the site itself, so one it does not know is refused and not a broken batch
});
export type PendingCommand = z.infer<typeof PendingCommand>;
export const PendingCommands = z.object({ commands: z.array(PendingCommand).max(10) });
export type PendingCommands = z.infer<typeof PendingCommands>;

const Value = z.union([z.boolean(), z.string().max(64), z.number()]).nullable(); // null when it could not be read
export const CommandResult = z.object({
  /** `done` only after reading the new state back. `refused`: nothing was changed, or the site changed it back. */
  outcome: z.enum(['done', 'refused', 'failed']),
  reason: z.string().max(300).optional(),
  before: Value,
  after: Value,
});
export type CommandResult = z.infer<typeof CommandResult>;

/** What the controls stand at, as the site reports it. Sent along with samples by a site that can be controlled. */
export const ControlState = z.object({
  /** The site's own switch for remote control. While it is off the site refuses everything. */
  enabled: z.boolean(),
  chargeFull: z.boolean(),
  /** Until when the running or armed charge to 100% holds, null when there is none. */
  chargeFullUntil: z.number().int().positive().nullable(),
  finishBy: clock,
  nightTarget: z.number().min(0).max(100),
  timeZone: z.string().max(64), // IANA name
  /** The hours of cheap energy in which the site charges anyway. */
  nightWindow: z.object({ from: clock, to: clock }),
});
export type ControlState = z.infer<typeof ControlState>;

export interface CommandRecord {
  id: string;
  command: Command;
  by: string; // the name of who sent it
  sentAt: number;
  /** `expired`: never collected, so nothing happened. `unanswered`: collected, but how it ended is not known. */
  status: 'pending' | 'collected' | 'expired' | 'unanswered' | CommandResult['outcome'];
  reason?: string;
  before?: z.infer<typeof Value>;
  after?: z.infer<typeof Value>;
}

/** GET /api/v1/sites/:site/controls, for everyone who may read the site. */
export interface Controls {
  ts: number | null; // when `state` was reported
  state: ControlState | null; // null for a site that cannot be controlled
  /** Whether the reader may send commands at all. */
  allowed: boolean;
  /** Until when the reader may send without signing in again, null when that is needed first. */
  freshUntil: number | null;
  /** Newest first, at most 20. Empty for readers who are not allowed. */
  recent: CommandRecord[];
}

// Routes
//   POST /api/v1/sites/:site/commands          body Command -> 202 { id }
//        404 not readable, 403 { error } not allowed or cross-site, 401 { error: 'sign in again' } sign-in too old,
//        400 invalid, 409 one for the same control is still open, 503 commands are not available
//   GET  /api/v1/auth/login?fresh=1            asks for the password again, then returns to /#controls
//   GET  /api/v1/ingest/commands               site key -> PendingCommands, and marks them collected
//   POST /api/v1/ingest/commands/:id/result    site key, body CommandResult -> 204; the same result again is fine
