/**
 * Who waits for an on-demand asset job (unit 97). The renderer tags its `assets:ensure*` requests with the
 * player session's demand token (`AssetBuildOptions.demand`); each job such a request waits for is held by
 * that token. A request without a token holds its jobs for good ("pinned": Settings › Assets, warm-up, tools,
 * older callers).
 *
 * `release(token)` (the player closed) returns the jobs nobody holds any more. The asset service then drops the
 * queued ones and lets a running one yield to newer demand (service.ts `releaseDemand` / `preemptAbandoned`).
 * A request whose token was released while it was on its way (main awaits between its check and the submit)
 * holds its job as an already-released holder: when nothing else holds that job, it is abandoned at once.
 */
export class DemandTracker {
  /** jobId → live tokens holding it (an empty set: held by released tokens only). */
  private holders = new Map<string, Set<string>>();
  /** Jobs some untokened request waits for: never abandoned. */
  private pinned = new Set<string>();
  /** token → jobs it holds. */
  private byToken = new Map<string, Set<string>>();
  /** Recently released tokens (insertion order, capped): a late request with one starts no new job. */
  private released = new Set<string>();

  constructor(private readonly keepReleased = 256) {}

  /** A request waits for `jobId` on behalf of `token` (undefined: a holder that never releases). */
  hold(jobId: string, token: string | undefined): void {
    if (!token) {
      this.pinned.add(jobId);
      return;
    }
    const h = this.holders.get(jobId) ?? new Set<string>();
    this.holders.set(jobId, h);
    if (this.released.has(token)) return; // a closed session's request: counts, but as released already
    h.add(token);
    const jobs = this.byToken.get(token) ?? new Set<string>();
    this.byToken.set(token, jobs);
    jobs.add(jobId);
  }

  /** The session `token` closed: the jobs it held that nobody else holds now. */
  release(token: string): string[] {
    this.released.delete(token);
    this.released.add(token);
    while (this.released.size > this.keepReleased) {
      const oldest = this.released.values().next().value as string;
      this.released.delete(oldest);
    }
    const jobs = this.byToken.get(token);
    this.byToken.delete(token);
    const out: string[] = [];
    for (const jobId of jobs ?? []) {
      const h = this.holders.get(jobId);
      h?.delete(token);
      if (this.abandoned(jobId)) out.push(jobId);
    }
    return out;
  }

  /** Release every live token (the renderer reloaded or crashed: its sessions are gone). */
  releaseAll(): string[] {
    const out = new Set<string>();
    for (const token of [...this.byToken.keys()]) for (const jobId of this.release(token)) out.add(jobId);
    return [...out];
  }

  isReleased(token: string | undefined): boolean {
    return !!token && this.released.has(token);
  }

  /** True when the job was held by tokens only and every one of them was released. */
  abandoned(jobId: string): boolean {
    if (this.pinned.has(jobId)) return false;
    const h = this.holders.get(jobId);
    return !!h && h.size === 0;
  }

  /** The job ended: forget it. */
  forget(jobId: string): void {
    this.pinned.delete(jobId);
    const h = this.holders.get(jobId);
    this.holders.delete(jobId);
    for (const t of h ?? []) {
      const jobs = this.byToken.get(t);
      jobs?.delete(jobId);
      if (jobs?.size === 0) this.byToken.delete(t);
    }
  }

  /** Tracked jobs and live tokens (tests). */
  get size(): { jobs: number; tokens: number } {
    return { jobs: new Set([...this.holders.keys(), ...this.pinned]).size, tokens: this.byToken.size };
  }
}
