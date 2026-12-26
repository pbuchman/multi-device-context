import type { WorkspaceServices } from "./App.js";

// Simple in-memory fixtures have no deletion queue. Retry tests use ContextOperations.
export async function removeFixture(this: WorkspaceServices, ...args: Parameters<WorkspaceServices["remove"]>) {
  const [contextId, itemId, deleteEmptyContext, local] = args;
  if (itemId) {
    await this.outbox.removeItem?.(contextId, itemId);
    await this.cloud.deleteItem(contextId, itemId, deleteEmptyContext);
  } else {
    await this.outbox.removeContext?.(contextId);
    await this.cloud.deleteContext(contextId);
  }
  await local?.afterStage();
  return true;
}
