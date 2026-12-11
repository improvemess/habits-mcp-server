import { config } from './config.js';
import { createApp } from './app.js';
import { startCleanup } from './vault/cleanup.js';
import { FileVaultStore } from './vault/file-vault-store.js';

const vaultStore = new FileVaultStore(config.dataDir);
const app = createApp({ vaultStore });
startCleanup({
  store: vaultStore,
  retentionDays: config.blobRetentionDays,
  intervalHours: config.cleanupIntervalHours,
});
app.listen(config.port, () => {
  console.log(`Server running on port ${config.port}`);
});
