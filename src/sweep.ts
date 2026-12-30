import { sweepExpired, type SiteDeps, type SweepResult } from "./sites.js";

export function createSweepHandler(
  deps: SiteDeps,
  log: (entry: Record<string, unknown>) => void = () => {},
) {
  return async (): Promise<SweepResult> => {
    const result = await sweepExpired(deps);
    log({
      event: "sites_sweep",
      deleted_sites: result.deleted_sites.length,
      deleted_objects: result.deleted_objects,
      deleted_approvals: result.deleted_approvals,
      deleted_records: result.deleted_records,
      failed: result.failed.length,
    });
    return result;
  };
}
