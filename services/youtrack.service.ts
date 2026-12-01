import { z } from "zod";
import type {
  VerifiedEnvironment,
  VerifiedTicket,
  YouTrackSyncResult,
  YouTrackTicket,
} from "@/types/youtrack";

/**
 * A ticket counts as verified on a given environment for a given person
 * when its State field made ANY ONE of that environment's listed
 * transitions TODAY, performed BY THAT PERSON — not based on where it
 * currently sits, not based on the transition ever having happened at
 * any point in its lifetime, and not based on who the ticket is assigned
 * to. A real project can have one person doing the QA verification step
 * on a ticket assigned to someone else entirely — the Activities API's
 * per-transition `author` is the actual source of truth for "who
 * verified this", confirmed against real data (see
 * fetchTodaysVerificationActivities). Today/author are enforced
 * server-side via the Activities API's own `author`/`start`/`end`
 * filters (see getVerifiedTickets) rather than fetched-then-filtered
 * client-side, which is what makes this cheap regardless of project
 * size. A ticket can still end up verified on more than one environment
 * at once (see VerifiedTicket in types/youtrack.ts) — that only requires
 * each of those transitions to have happened today, by the same person,
 * not necessarily the same moment.
 *
 * Each environment has more than one qualifying transition because the
 * real QA workflow performs the check at either end of an environment's
 * stage: e.g. STAGE work can be verified either when a ticket first
 * lands in Stage ("Ready for Stage" -> "Stage") or when it's approved to
 * move on ("Stage" -> "Ready for Prod") — either one, by this person,
 * today, counts as one STAGE verification for that ticket.
 *
 * These exact strings were confirmed against a real project's actual
 * issue activity history (GET /api/issues/{id}/activities?categories=
 * CustomFieldCategory), not guessed — "Dev" (not "In DEV") and "Ready
 * For Prod" (capital F/P, not "Ready for Prod") both came from real
 * transition data. Compared case-insensitively (see getVerifiedTickets)
 * so a future minor casing tweak in YouTrack's workflow config doesn't
 * silently zero this out again the way the original casing mismatch did.
 */
const VERIFICATION_TRANSITIONS: Record<VerifiedEnvironment, ReadonlyArray<{ from: string; to: string }>> = {
  DEV: [{ from: "Dev", to: "Ready for Stage" }],
  STAGE: [
    { from: "Ready for Stage", to: "Stage" },
    { from: "Stage", to: "Ready For Prod" },
    // A ticket can also move directly from "Ready for Stage" straight to
    // "Ready For Prod", skipping "Stage" as an intermediate state —
    // confirmed as a real, frequent pattern against live activity data,
    // not a guess. It represents the same STAGE-verification decision as
    // the two rules above, just without the intermediate state ever
    // being recorded.
    { from: "Ready for Stage", to: "Ready For Prod" },
  ],
  PROD: [
    { from: "Ready For Prod", to: "Prod" },
    { from: "Prod", to: "Verified" },
  ],
};

const VERIFICATION_ENVIRONMENTS = Object.keys(VERIFICATION_TRANSITIONS) as VerifiedEnvironment[];

export class YouTrackServiceError extends Error {
  readonly status: number;

  constructor(message: string, options?: { status?: number; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "YouTrackServiceError";
    this.status = options?.status ?? 502;
  }
}

interface YouTrackConfig {
  readonly baseUrl: string;
  readonly apiToken: string;
  readonly projectId: string;
  readonly stateFieldName: string;
}

function readConfigFromEnv(): Partial<YouTrackConfig> {
  return {
    baseUrl: process.env.YOUTRACK_BASE_URL?.replace(/\/$/, ""),
    apiToken: process.env.YOUTRACK_API_TOKEN,
    projectId: process.env.YOUTRACK_PROJECT,
    stateFieldName: process.env.YOUTRACK_STATE_FIELD || "State",
  };
}

/**
 * True only when the fallback has been explicitly opted into
 * (ENABLE_DEV_YOUTRACK_FALLBACK=true) AND every env var needed for the
 * legacy, whole-project sync path is set. Opt-in on purpose: just having
 * YOUTRACK_* set in .env.local (e.g. left over from before per-user
 * integrations existed) must never silently make every unconnected user
 * see a shared project's tickets — someone has to deliberately turn this
 * on. The sync route uses this as a local-development convenience for
 * when a user has no saved YouTrack integration yet — never as a
 * substitute for a real per-user connection in production.
 */
export function isDevFallbackConfigured(): boolean {
  if (process.env.ENABLE_DEV_YOUTRACK_FALLBACK !== "true") {
    return false;
  }
  const config = readConfigFromEnv();
  return !!(config.baseUrl && config.apiToken && config.projectId);
}

// --- Raw YouTrack REST API response shape (internal only) -----------------

/**
 * A custom field's `value` shape depends entirely on the field's type —
 * an object with `name`/`login`/`fullName` for State/Assignee/enum
 * fields (the ones this app actually reads), but e.g. a raw Unix
 * timestamp NUMBER for a DateIssueCustomField ("Due Date"), confirmed
 * against this project's real data. customFields includes every custom
 * field defined on the project, not just the ones we care about, so this
 * is deliberately unvalidated here — mapApiIssueToTicket only ever reads
 * a string out of it via stringFieldValue, which safely returns
 * undefined for any shape (number, boolean, object without that key,
 * etc.) it doesn't recognize, rather than this schema rejecting the
 * entire issue list because of a field this app never even looks at.
 */
const youTrackCustomFieldSchema = z.object({
  name: z.string(),
  value: z.unknown(),
});

const youTrackApiIssueSchema = z.object({
  idReadable: z.string(),
  summary: z.string(),
  created: z.number(),
  customFields: z.array(youTrackCustomFieldSchema),
});

const youTrackApiIssueListSchema = z.array(youTrackApiIssueSchema);

type YouTrackApiIssue = z.infer<typeof youTrackApiIssueSchema>;

const ISSUE_FIELDS = "idReadable,summary,created,customFields(name,value(name,login,fullName))";
const MAX_RESULTS = 200;

// --- Bulk activity feed (for transition-based verification) ---------------

/**
 * `added`/`removed` are deliberately unvalidated (z.unknown()) — a
 * custom field's activity value shape depends entirely on the field's
 * type. For an enum/state field it's an array of objects with `name`,
 * but confirmed against real data, a DateIssueCustomField ("Due Date")
 * activity has `added`/`removed` as a raw number instead. z.array()
 * fails an entire response if even one element fails, so a strict object
 * schema here means one Due Date change anywhere in the returned page
 * would silently drop every activity in it, State changes included —
 * this happened for real (ARD-2103) and is exactly the kind of silent,
 * hard-to-diagnose failure this app cannot afford in a field it doesn't
 * even care about. firstActivityValueName below reads a `name` out of
 * whatever shape actually comes back, the same pattern as
 * stringFieldValue for issue custom fields.
 */
const activityItemSchema = z.object({
  field: z.object({ name: z.string().optional() }).nullable().optional(),
  added: z.unknown(),
  removed: z.unknown(),
  // Unix milliseconds — confirmed against real activity data (e.g.
  // 1786947207730).
  timestamp: z.number().optional(),
  // Who actually performed this specific transition — confirmed present
  // and reliable against real data: e.g. a ticket assigned to one
  // developer can be moved through "Ready For Prod" -> "Prod" ->
  // "Verified" by a DIFFERENT person (the QA tester who actually did the
  // verifying). This is why verification is scoped by activity author,
  // not by the ticket's Assignee field.
  author: z.object({ login: z.string().optional() }).nullable().optional(),
  // Which issue this activity belongs to — required when querying the
  // bulk /api/activities feed (unlike the per-issue endpoint, a single
  // response here spans many issues). Confirmed shape against real data:
  // target: {idReadable: "ARD-2714", id: "3-6643", $type: "Issue"}.
  target: z.object({ idReadable: z.string().optional() }).nullable().optional(),
});

const activityItemListSchema = z.array(activityItemSchema);

/** Reads a `name` out of an added/removed value of unknown shape — array-of-objects, bare object, or a primitive (e.g. a Due Date's raw number) that simply has no name. */
function firstActivityValueName(value: unknown): string {
  if (Array.isArray(value)) {
    return stringFieldValue(value[0], "name") ?? "";
  }
  return stringFieldValue(value, "name") ?? "";
}

/**
 * Same-UTC-calendar-day comparison. `fetchTodaysVerificationActivities`
 * already restricts the query to today server-side via `start`/`end`, so
 * this is a second, redundant, client-side check on top of that rather
 * than the primary filter — belt-and-suspenders in case any activity
 * were to leak past the server-side range for any reason.
 */
function isToday(timestampMs: number): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const activityDay = new Date(timestampMs).toISOString().slice(0, 10);
  return activityDay === today;
}

/** Whether a single transition is one of the ones VERIFICATION_TRANSITIONS lists for `env`. */
function matchesVerificationTransition(
  t: { from: string; to: string },
  env: VerifiedEnvironment
): boolean {
  return VERIFICATION_TRANSITIONS[env].some(
    (rule) =>
      t.from.toLowerCase() === rule.from.toLowerCase() && t.to.toLowerCase() === rule.to.toLowerCase()
  );
}

const ACTIVITIES_FIELDS = "field(name),added(name),removed(name),timestamp,target(idReadable)";
const ACTIVITIES_PAGE_SIZE = 200;

/** Safely reads a string property out of a custom field's `value`, whatever shape it turns out to actually be. */
function stringFieldValue(value: unknown, key: string): string | undefined {
  if (value && typeof value === "object" && key in value) {
    const raw = (value as Record<string, unknown>)[key];
    return typeof raw === "string" ? raw : undefined;
  }
  return undefined;
}

function mapApiIssueToTicket(issue: YouTrackApiIssue, stateFieldName: string): YouTrackTicket {
  const stateField = issue.customFields.find((field) => field.name === stateFieldName);
  const assigneeField = issue.customFields.find((field) => field.name === "Assignee");

  return {
    id: issue.idReadable,
    summary: issue.summary,
    status: stringFieldValue(stateField?.value, "name") ?? "Unknown",
    assignee:
      stringFieldValue(assigneeField?.value, "fullName") ??
      stringFieldValue(assigneeField?.value, "login") ??
      null,
    createdAt: new Date(issue.created).toISOString(),
  };
}

/**
 * Reusable client for the YouTrack REST API. Reads its configuration from
 * environment variables only — never hardcode a URL or token here.
 *
 * Instantiate this per-request (e.g. inside an API route handler), not as
 * a module-level singleton: constructing it validates configuration
 * immediately, and a module-level instance would throw at import time in
 * any context where the env vars aren't set (build, other routes, tests).
 */
export class YouTrackService {
  private readonly config: YouTrackConfig;

  constructor(configOverride: Partial<YouTrackConfig> = {}) {
    const merged = { ...readConfigFromEnv(), ...configOverride };

    if (!merged.baseUrl || !merged.apiToken || !merged.projectId) {
      throw new YouTrackServiceError(
        "YouTrack is not configured. Set YOUTRACK_BASE_URL, YOUTRACK_API_TOKEN, and YOUTRACK_PROJECT.",
        { status: 500 }
      );
    }

    this.config = {
      baseUrl: merged.baseUrl,
      apiToken: merged.apiToken,
      projectId: merged.projectId,
      stateFieldName: merged.stateFieldName || "State",
    };
  }

  /**
   * Verifies Base URL + API Token + Project + Login together by running
   * the exact same query shape production sync uses (project + for-login
   * scoping), just with $top=1 — so a successful test is a real guarantee
   * the saved credentials will work, not a separate, narrower check.
   */
  async testConnection(login: string): Promise<void> {
    // Reuses fetchIssues rather than duplicating its own fetch/error
    // handling — this was previously a separate inline implementation
    // that silently dropped YouTrack's actual error body instead of
    // logging it (unlike every other query here), which made a failed
    // test undiagnosable. $top=1 keeps this a cheap check.
    await this.fetchIssues(`${this.projectScope()} for: {${login}}`, 1);
  }

  /**
   * Tickets assigned to `login`, in the configured project. `login` is
   * optional only for the legacy whole-project dev-fallback path (see
   * isDevFallbackConfigured) — every real per-user sync always passes it.
   */
  async getAssignedTickets(login?: string): Promise<YouTrackTicket[]> {
    const query = login
      ? `${this.projectScope()} Assignee: {${login}}`
      : this.projectScope();
    return this.fetchIssues(query);
  }

  /** Tickets reported by `login` today, in the configured project. */
  async getCreatedToday(login?: string): Promise<YouTrackTicket[]> {
    const query = login
      ? `${this.projectScope()} reporter: {${login}} created: Today`
      : `${this.projectScope()} created: Today`;
    return this.fetchIssues(query);
  }

  /**
   * Every ticket with at least one of the DEV/STAGE/PROD verification
   * transitions (see VERIFICATION_TRANSITIONS) performed TODAY by `login`
   * specifically. Source of truth is the bulk /api/activities feed,
   * filtered SERVER-SIDE by author/time-range/project (see
   * fetchTodaysVerificationActivities) — this deliberately does not
   * iterate every ticket in the project; the number of requests this
   * makes depends on how many qualifying activities exist today, not on
   * how large the project is. Without a login there's no identity to
   * scope "my verification actions" to, so this returns nothing rather
   * than falling back to counting everyone's.
   */
  async getVerifiedTickets(login?: string): Promise<VerifiedTicket[]> {
    if (!login) {
      return [];
    }

    const activities = await this.fetchTodaysVerificationActivities(login);

    const byTicket = new Map<string, Array<{ from: string; to: string; timestamp: number }>>();
    for (const activity of activities) {
      const list = byTicket.get(activity.ticketId) ?? [];
      list.push(activity);
      byTicket.set(activity.ticketId, list);
    }

    // Explicit per-ticket, per-environment guard: a ticket is only kept
    // if it has at least one transition that is BOTH today AND one of
    // VERIFICATION_TRANSITIONS' listed pairs for that environment — an
    // empty matchedToday means this ticket contributes nothing to this
    // environment, full stop.
    const verifiedByTicket = new Map<string, VerifiedEnvironment[]>();
    for (const [ticketId, ticketActivities] of byTicket) {
      const verifiedEnvironments: VerifiedEnvironment[] = [];

      for (const env of VERIFICATION_ENVIRONMENTS) {
        const matchedToday = ticketActivities.filter(
          (t) => isToday(t.timestamp) && matchesVerificationTransition(t, env)
        );

        if (matchedToday.length === 0) {
          continue;
        }

        verifiedEnvironments.push(env);
      }

      if (verifiedEnvironments.length > 0) {
        verifiedByTicket.set(ticketId, verifiedEnvironments);
      }
    }

    if (verifiedByTicket.size === 0) {
      console.log(`[YouTrack Verify] No qualifying verification activity by "${login}" today.`);
      return [];
    }

    // A second, small, targeted lookup for just the matched tickets'
    // display details (summary/status/assignee) — the activity feed
    // itself doesn't carry these. Fetched individually by id (not a
    // search query joining ids together — that isn't valid YouTrack
    // search syntax and silently matched nothing) in parallel, bounded
    // by how many tickets someone verified today, not by project size.
    const ticketIds = [...verifiedByTicket.keys()];
    const fetchedTickets = await Promise.all(ticketIds.map((id) => this.fetchIssueById(id)));
    const ticketById = new Map(
      fetchedTickets
        .filter((t): t is YouTrackTicket => t !== null)
        .map((t) => [t.id, t])
    );

    const verified: VerifiedTicket[] = ticketIds.map((ticketId) => {
      const ticket = ticketById.get(ticketId);
      return {
        id: ticketId,
        summary: ticket?.summary ?? "",
        status: ticket?.status ?? "Unknown",
        assignee: ticket?.assignee ?? null,
        createdAt: ticket?.createdAt ?? new Date().toISOString(),
        verifiedEnvironments: verifiedByTicket.get(ticketId)!,
      };
    });

    const finalCounts = {
      DEV: verified.filter((t) => t.verifiedEnvironments.includes("DEV")).length,
      STAGE: verified.filter((t) => t.verifiedEnvironments.includes("STAGE")).length,
      PROD: verified.filter((t) => t.verifiedEnvironments.includes("PROD")).length,
    };
    console.log(
      `[YouTrack Verify] "${login}" verified ${verified.length} ticket(s) today — DEV: ${finalCounts.DEV}, STAGE: ${finalCounts.STAGE}, PROD: ${finalCounts.PROD}`
    );

    return verified;
  }

  /**
   * Assigned-tickets and created-today stay scoped to `login` via the
   * query itself (Assignee:/reporter:); verified tickets scope by
   * activity author instead (see getVerifiedTickets) — a QA tester
   * verifying a ticket assigned to a developer is exactly the case this
   * needs to count. All three run independently (Promise.allSettled) so
   * one failing doesn't blank out the others.
   */
  async sync(login?: string): Promise<YouTrackSyncResult> {
    const [assignedResult, createdResult, verifiedResult] = await Promise.allSettled([
      this.getAssignedTickets(login),
      this.getCreatedToday(login),
      this.getVerifiedTickets(login),
    ]);

    const partialErrors: string[] = [];
    const assignedTickets = this.unwrap(assignedResult, "Assigned tickets", partialErrors);
    const createdToday = this.unwrap(createdResult, "Created-today tickets", partialErrors);
    const verifiedTickets = this.unwrap(verifiedResult, "Verified tickets", partialErrors);

    return {
      assignedTickets,
      createdToday,
      verifiedTickets,
      syncedAt: new Date().toISOString(),
      partialErrors: partialErrors.length > 0 ? partialErrors : undefined,
    };
  }

  /**
   * The day's State-field activity performed by `login`, across the
   * whole configured project, fetched directly from YouTrack's bulk
   * /api/activities feed — NOT by iterating issues. `author`, `start`/
   * `end`, and `issueQuery` are all applied server-side (confirmed
   * against real data: passing author=<login> only returns that user's
   * activity, and target.idReadable correctly identifies the issue each
   * activity belongs to), so the number of requests this makes scales
   * with today's activity volume, not with how many tickets exist in the
   * project. `start` is today's UTC midnight; `end` is now — both as
   * Unix milliseconds, per the Activities API's documented format.
   * Paginated via $top/$skip since a single page caps at
   * ACTIVITIES_PAGE_SIZE. A schema or network failure here throws (unlike
   * the old per-issue approach, there's no "other tickets" to preserve —
   * this one call IS the whole computation) and is caught by sync()'s
   * Promise.allSettled.
   */
  private async fetchTodaysVerificationActivities(
    login: string
  ): Promise<Array<{ ticketId: string; from: string; to: string; timestamp: number }>> {
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);

    const all: Array<{ ticketId: string; from: string; to: string; timestamp: number }> = [];
    let skip = 0;

    for (;;) {
      const url = new URL(`${this.config.baseUrl}/api/activities`);
      url.searchParams.set("categories", "CustomFieldCategory");
      url.searchParams.set("author", login);
      url.searchParams.set("issueQuery", this.projectScope());
      url.searchParams.set("start", String(todayStart.getTime()));
      url.searchParams.set("end", String(Date.now()));
      url.searchParams.set("fields", ACTIVITIES_FIELDS);
      url.searchParams.set("$top", String(ACTIVITIES_PAGE_SIZE));
      if (skip) {
        url.searchParams.set("$skip", String(skip));
      }

      const requestUrl = url.toString();

      let response: Response;
      try {
        response = await fetch(requestUrl, {
          headers: {
            Authorization: `Bearer ${this.config.apiToken}`,
            Accept: "application/json",
          },
          cache: "no-store",
        });
      } catch (cause) {
        console.error("YouTrackService: network error fetching today's verification activity", {
          url: requestUrl,
          cause,
        });
        throw new YouTrackServiceError(
          "Could not reach YouTrack to fetch today's verification activity.",
          { cause }
        );
      }

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "<failed to read response body>");
        console.error("YouTrackService: failed to fetch verification activity", {
          url: requestUrl,
          status: response.status,
          body: bodyText,
        });
        throw this.classifyErrorResponse(response.status, bodyText);
      }

      const json: unknown = await response.json();
      const parsed = activityItemListSchema.safeParse(json);
      if (!parsed.success) {
        console.error("YouTrackService: verification activity response failed schema validation", {
          url: requestUrl,
          issues: parsed.error.issues,
        });
        throw new YouTrackServiceError("YouTrack returned an unexpected response shape.", {
          cause: parsed.error,
        });
      }

      const page = parsed.data
        .filter((item) => item.field?.name === this.config.stateFieldName && item.target?.idReadable)
        .map((item) => ({
          ticketId: item.target!.idReadable!,
          from: firstActivityValueName(item.removed),
          to: firstActivityValueName(item.added),
          timestamp: item.timestamp,
        }))
        .filter(
          (
            transition
          ): transition is { ticketId: string; from: string; to: string; timestamp: number } =>
            !!transition.from && !!transition.to && typeof transition.timestamp === "number"
        );
      all.push(...page);

      if (parsed.data.length < ACTIVITIES_PAGE_SIZE) {
        break;
      }
      skip += ACTIVITIES_PAGE_SIZE;
    }

    return all;
  }

  /**
   * A single issue's display details, by its exact id — the direct
   * resource endpoint (/api/issues/{id}), not a search query. Returns
   * null (logged) rather than throwing on any failure, since this is
   * only used to decorate already-confirmed-verified tickets with
   * summary/status/assignee for display — one lookup failing shouldn't
   * drop that ticket out of the verified count entirely.
   */
  private async fetchIssueById(issueId: string): Promise<YouTrackTicket | null> {
    const url = new URL(`${this.config.baseUrl}/api/issues/${issueId}`);
    url.searchParams.set("fields", ISSUE_FIELDS);

    const requestUrl = url.toString();

    let response: Response;
    try {
      response = await fetch(requestUrl, {
        headers: {
          Authorization: `Bearer ${this.config.apiToken}`,
          Accept: "application/json",
        },
        cache: "no-store",
      });
    } catch (cause) {
      console.error("YouTrackService: network error fetching issue by id", {
        url: requestUrl,
        issueId,
        cause,
      });
      return null;
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "<failed to read response body>");
      console.error("YouTrackService: failed to fetch issue by id", {
        url: requestUrl,
        issueId,
        status: response.status,
        body: bodyText,
      });
      return null;
    }

    const json: unknown = await response.json();
    const parsed = youTrackApiIssueSchema.safeParse(json);
    if (!parsed.success) {
      console.error("YouTrackService: issue-by-id response failed schema validation", {
        url: requestUrl,
        issueId,
        issues: parsed.error.issues,
      });
      return null;
    }

    return mapApiIssueToTicket(parsed.data, this.config.stateFieldName);
  }

  /** Extracts a settled query's value, logging + recording a summary if it failed rather than throwing. */
  private unwrap<T>(result: PromiseSettledResult<T[]>, label: string, errors: string[]): T[] {
    if (result.status === "fulfilled") {
      return result.value;
    }
    console.error(`YouTrackService: "${label}" query failed`, result.reason);
    const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
    errors.push(`${label}: ${message}`);
    return [];
  }

  private projectScope(): string {
    return `project: {${this.config.projectId}}`;
  }

  private async fetchIssues(
    query: string,
    topOverride?: number,
    skipOverride?: number
  ): Promise<YouTrackTicket[]> {
    const url = new URL(`${this.config.baseUrl}/api/issues`);
    url.searchParams.set("query", query);
    url.searchParams.set("fields", ISSUE_FIELDS);
    url.searchParams.set("$top", String(topOverride ?? MAX_RESULTS));
    if (skipOverride) {
      url.searchParams.set("$skip", String(skipOverride));
    }

    // The token lives in the Authorization header, never in the URL, so
    // logging the full URL here can't leak it.
    const requestUrl = url.toString();

    let response: Response;
    try {
      response = await fetch(requestUrl, {
        headers: {
          Authorization: `Bearer ${this.config.apiToken}`,
          Accept: "application/json",
        },
        cache: "no-store",
      });
    } catch (cause) {
      console.error("YouTrackService: network error calling YouTrack", {
        url: requestUrl,
        query,
        cause,
      });
      throw new YouTrackServiceError("Could not reach YouTrack. Check your Base URL in Profile.", {
        cause,
      });
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "<failed to read response body>");
      console.error("YouTrackService: YouTrack returned an error response", {
        url: requestUrl,
        query,
        status: response.status,
        statusText: response.statusText,
        body: bodyText,
      });

      throw this.classifyErrorResponse(response.status, bodyText);
    }

    const json: unknown = await response.json();
    const parsed = youTrackApiIssueListSchema.safeParse(json);
    if (!parsed.success) {
      console.error("YouTrackService: response failed schema validation", {
        url: requestUrl,
        query,
        issues: parsed.error.issues,
      });
      throw new YouTrackServiceError("YouTrack returned an unexpected response shape.", {
        cause: parsed.error,
      });
    }

    return parsed.data.map((issue) => mapApiIssueToTicket(issue, this.config.stateFieldName));
  }

  /**
   * Turns a non-OK response into a friendly, differentiated error.
   * Status code covers the clear-cut cases (auth, rate limiting); for a
   * 400 — which YouTrack uses for query errors like an unknown project
   * or login — we fall back to a best-effort keyword scan of the error
   * body, since YouTrack doesn't return a structured error code here.
   * That scan only ever narrows the message shown to the user; it never
   * changes what's logged, so the full detail is always available.
   */
  private classifyErrorResponse(status: number, bodyText: string): YouTrackServiceError {
    if (status === 401 || status === 403) {
      return new YouTrackServiceError(
        "YouTrack rejected your API token. Update it in Profile.",
        { status, cause: bodyText }
      );
    }
    if (status === 429) {
      return new YouTrackServiceError(
        "YouTrack rate limit exceeded. Please wait a moment and try again.",
        { status, cause: bodyText }
      );
    }
    if (status === 400) {
      const reason = extractYouTrackErrorReason(bodyText);
      const suffix = reason ? ` (${reason})` : "";
      const lowerBody = bodyText.toLowerCase();
      if (lowerBody.includes("login") || lowerBody.includes("user")) {
        return new YouTrackServiceError(
          `YouTrack rejected your Login. Check it in Profile.${suffix}`,
          { status, cause: bodyText }
        );
      }
      if (lowerBody.includes("project")) {
        return new YouTrackServiceError(
          `YouTrack rejected your Project. Check it in Profile.${suffix}`,
          { status, cause: bodyText }
        );
      }
      return new YouTrackServiceError(
        `YouTrack rejected the request. Check your Project and Login in Profile.${suffix}`,
        { status, cause: bodyText }
      );
    }
    return new YouTrackServiceError(
      `YouTrack request failed with status ${status}: ${bodyText.slice(0, 500)}`,
      { status, cause: bodyText }
    );
  }
}

/**
 * Best-effort extraction of a short, human-readable reason from a
 * YouTrack error response — YouTrack usually returns JSON with an
 * `error_description` (or similar) field, but this only ever narrows an
 * already-friendly message; if parsing fails or the field is missing,
 * callers just show their own generic message instead.
 */
function extractYouTrackErrorReason(bodyText: string): string | null {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const reason = record.error_description ?? record.error_developer_message ?? record.error;
      if (typeof reason === "string" && reason.trim()) {
        return reason.trim().slice(0, 200);
      }
    }
  } catch {
    // Not JSON — fall through.
  }
  return null;
}
