import { mkdir } from 'node:fs/promises';
import { SafeError } from './errors.mjs';

// Actual Budget through its official Node API. The module is loaded only
// here, so the tests run without it installed. Writes go through
// updateTransaction, createCategoryGroup and createCategory, which refuse to
// run unless write mode is on.
export async function openActual({ serverURL, password, syncId, encryptionPassword, dataDir, write }) {
  if (!serverURL) throw new SafeError('config.actual.serverURL is not set');
  if (!password) throw new SafeError('ACTUAL_PASSWORD is not set');
  if (!syncId) throw new SafeError('ACTUAL_SYNC_ID is not set');
  const api = await import('@actual-app/api');
  // The API scans dataDir on start and fails when it doesn't exist.
  await mkdir(dataDir, { recursive: true });
  await api.init({ serverURL, password, dataDir });
  await api.downloadBudget(syncId, encryptionPassword ? { password: encryptionPassword } : undefined);
  return {
    getCategories: () => api.getCategories(),
    getAccounts: () => api.getAccounts(),
    getPayees: () => api.getPayees(),
    getTransactions: (accountId, start, end) => api.getTransactions(accountId, start, end),
    // Pulls changes made elsewhere since the download, e.g. a category set by
    // hand while the model run waited for answers.
    sync: () => api.sync(),
    getCategoryGroups: () => api.getCategoryGroups(),
    async createCategoryGroup(group) {
      if (!write) throw new SafeError('refusing to write to Actual in a dry run');
      return api.createCategoryGroup(group);
    },
    async createCategory(category) {
      if (!write) throw new SafeError('refusing to write to Actual in a dry run');
      return api.createCategory(category);
    },
    async updateTransaction(id, fields) {
      if (!write) throw new SafeError('refusing to write to Actual in a dry run');
      await api.updateTransaction(id, fields);
    },
    async close() {
      if (write) await api.sync();
      await api.shutdown();
    },
  };
}
