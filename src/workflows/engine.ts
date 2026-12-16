import type { Ctx } from "../context.js";
import type { EventRecord } from "../events/bus.js";
import { nowIso } from "../db.js";
import { runActionWithRetry, type ExecImpl } from "./actions.js";
import { matchesWhen } from "./match.js";
import { recomputeProcessing } from "../recon/processing.js";
import { dbx } from "../store/repos/dbx.js";
import { insertWorkflowRun, listWorkflowRuns, type WorkflowRunRow } from "../store/repos/runs.js";
import type { Workflow } from "./schema.js";

export interface ActionOutcome {
  action: string;
  ok: boolean;
  dry: boolean;
  attempts: number;
  error?: string;
  detail?: Record<string, unknown>;
}

export interface RunOutcome {
  workflow: string;
  matched: boolean;
  results: ActionOutcome[];
}

/**
 * Rules engine: subscribes to the event bus, matches workflows, runs actions
 * with per-action retry/backoff and appends every action run to workflow_runs
 * (via the runs repo on the async handle, recon P6).
 */
export class WorkflowEngine {
  #stop?: () => void;

  constructor(
    private readonly ctx: Ctx,
    private workflows: Workflow[],
    private exec?: ExecImpl,
  ) {}

  list(): Workflow[] {
    return this.workflows;
  }

  get(name: string): Workflow | undefined {
    return this.workflows.find((w) => w.name === name);
  }

  /** Start reacting to bus events. Returns the stop fn. */
  start(): () => void {
    this.stop();
    this.#stop = this.ctx.bus.on("*", (e) => {
      void this.handle(e, false);
    });
    return () => this.stop();
  }

  stop(): void {
    this.#stop?.();
    this.#stop = undefined;
  }

  /** Matching + execution. `dryRun` forces dry-run actions and no side effects. */
  async handle(event: EventRecord, dryRun: boolean): Promise<RunOutcome[]> {
    const out: RunOutcome[] = [];
    for (const wf of this.workflows) {
      if (!wf.enabled || !wf.on.includes(event.type)) continue;
      if (!matchesWhen(wf.when, event)) {
        out.push({ workflow: wf.name, matched: false, results: [] });
        continue;
      }
      const results = await this.runWorkflow(wf, event, dryRun);
      out.push({ workflow: wf.name, matched: true, results });
    }
    return out;
  }

  async runWorkflow(wf: Workflow, event: EventRecord, dryRun: boolean): Promise<ActionOutcome[]> {
    const results: ActionOutcome[] = [];
    for (const action of wf.actions) {
      const { result, attempts } = await runActionWithRetry(this.ctx, wf, action, event, dryRun, this.exec);
      const outcome: ActionOutcome = {
        action: action.type,
        ok: result.ok,
        dry: result.dry ?? false,
        attempts,
        error: result.error,
        detail: result.detail,
      };
      results.push(outcome);
      await this.record(wf, event, action.type, result, attempts);
    }
    return results;
  }

  private async record(wf: Workflow, event: EventRecord, action: string, result: { ok: boolean; dry?: boolean; error?: string }, attempts: number): Promise<void> {
    const status = result.dry ? "dry-run" : result.ok ? "ok" : "failed";
    try {
      await insertWorkflowRun(dbx(this.ctx), {
        workflow: wf.name,
        event_id: event.id,
        event_type: event.type,
        action,
        status,
        attempts,
        error: result.error ?? null,
        ts: nowIso(),
      });
    } catch (e) {
      this.ctx.log("workflow_runs insert failed", { workflow: wf.name, error: e instanceof Error ? e.message : String(e) });
    }
    if (event.email_id) await recomputeProcessing(this.ctx, event.email_id);
  }

  /** Newest-first page of runs (GET /v1/workflow-runs), ids/ts normalized per repo. */
  async runs(workflow?: string, limit = 50): Promise<WorkflowRunRow[]> {
    return listWorkflowRuns(dbx(this.ctx), workflow, Math.min(limit, 500));
  }
}
