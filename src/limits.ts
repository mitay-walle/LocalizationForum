// Contribution limits are configurable through environment variables. Zero disables a limit.
// Language moderators and administrators are exempt.
import { env } from './env.js';

const limitEnv = (name: string, def: number) => {
  const n = Number(env(name, String(def)));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : def;
};

export const variantLimits = () => ({
  /** Variants by one contributor per string and language */
  perUserString: limitEnv('VARIANTS_PER_USER_STRING', 3),
  /** All variants per string and language */
  perString: limitEnv('VARIANTS_PER_STRING', 30),
  /** Variants per user across the site in the last hour */
  perHour: limitEnv('VARIANTS_PER_HOUR', 500),
});
