/**
 * Imported first by main.ts: puts the process in Cerebro's time zone before any
 * other module runs, so nothing ever computes a time in the container's UTC.
 * TimezoneService then swaps in the zone saved in Settings, if there is one,
 * before the @Cron jobs are mounted.
 */
import { applyTimeZone, envTimeZone } from './timezone';

applyTimeZone(envTimeZone().timeZone);
