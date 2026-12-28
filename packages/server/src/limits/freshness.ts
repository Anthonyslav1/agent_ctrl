/**
 * How old a usage figure may be. Every rule about the age of a figure is set here and nowhere else.
 *
 * A figure is read from the agent's own service. It is read again on the interval below while a cockpit
 * is connected, and before it is relied on when it is older than the limit for that use. When a read is
 * not answered, the last figure is kept for a limited time and shown with the time it was read, marked
 * as an earlier figure. After that the agent has no figure.
 */

/** How often figures are read again while a cockpit is connected. One read starts Codex once, so this is kept modest. */
export const USAGE_REFRESH_INTERVAL_MS = 2 * 60 * 1000;

/** A figure younger than this is not read again when Task info opens, a cockpit connects or a continuation is saved. */
export const USAGE_FRESH_FOR_MS = 30 * 1000;

/** A plan is routed with figures no older than this. */
export const PLAN_FRESH_FOR_MS = 5 * 1000;

/**
 * How long a figure is kept and shown after a read that was not answered, when usage was left. A figure
 * that showed nothing left is kept until its reset time instead, since usage does not come back before then.
 */
export const KEEP_UNANSWERED_FIGURE_MS = 10 * 60 * 1000;
