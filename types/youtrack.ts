/**
 * Domain types for the YouTrack integration. These are what the rest of
 * the app (hooks, components) works with — the raw YouTrack API response
 * shape is an internal implementation detail of services/youtrack.service.ts
 * and never leaks past it.
 */

export type VerifiedEnvironment = "DEV" | "STAGE" | "PROD";

export interface YouTrackTicket {
  readonly id: string;
  readonly summary: string;
  /** The ticket's current status name (e.g. "In Progress", "DEV Verified"). */
  readonly status: string;
  readonly assignee: string | null;
  readonly createdAt: string;
}

/**
 * A YouTrackTicket that made a specific QA-verification state transition
 * TODAY, performed BY THE SIGNED-IN USER specifically (not just anyone on
 * the project, and not based on the ticket's Assignee), for one or more
 * environments (e.g. "Dev" -> "Ready for Stage" today, done by them,
 * counts as verified on DEV today) — see getVerifiedTickets in
 * services/youtrack.service.ts. This is a daily, per-person activity
 * signal, not a lifetime or project-wide record: a ticket someone else
 * verified today, or that this user verified on an earlier day, won't
 * appear here. A ticket can still be verified on more than one
 * environment at once — that only requires each transition to have
 * happened today, by this same person, not necessarily the same moment
 * — hence an array here, not a single value.
 */
export interface VerifiedTicket extends YouTrackTicket {
  readonly verifiedEnvironments: readonly VerifiedEnvironment[];
}

export interface YouTrackSyncResult {
  readonly assignedTickets: readonly YouTrackTicket[];
  readonly createdToday: readonly YouTrackTicket[];
  readonly verifiedTickets: readonly VerifiedTicket[];
  readonly syncedAt: string;
  /**
   * Populated when one or more of the three queries above failed but the
   * others still succeeded (e.g. the verified-tickets query rejected
   * because the configured status names don't exist in this YouTrack
   * project's State field, while assigned/created-today are unaffected).
   * The full detail is always logged server-side; this is a short,
   * human-readable summary per failed query.
   */
  readonly partialErrors?: readonly string[];
}
