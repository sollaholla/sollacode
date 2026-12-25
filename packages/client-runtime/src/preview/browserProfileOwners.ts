/**
 * Identifies who owns a browser profile in one environment's inventory. Two
 * inventories with the same key need the same profiles, so the second one is
 * not worth reporting or acting on.
 *
 * Thread ids are left out: they change constantly and only matter to the
 * one-time fold. Hosted environments are in, because the desktop learns them
 * only from a report.
 */
export function browserProfileOwnersKey(inventory: {
  readonly projects: ReadonlyArray<{ readonly projectId: string }>;
  readonly agentRootThreadIds: ReadonlyArray<string>;
  readonly hostedEnvironmentIds: ReadonlyArray<string>;
}): string {
  return JSON.stringify([
    inventory.projects.map((project) => project.projectId).toSorted(),
    inventory.agentRootThreadIds.toSorted(),
    inventory.hostedEnvironmentIds.toSorted(),
  ]);
}
