const fs = require('node:fs');
const path = require('node:path');

const statePath = path.join(__dirname, '..', 'data', 'live-data-state.json');
let enabled = true;

try {
  const stored = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  if (typeof stored.enabled === 'boolean') enabled = stored.enabled;
} catch (error) {
  if (error.code !== 'ENOENT') console.error('Could not read live-data state:', error.message);
}

function setEnabled(value) {
  if (typeof value !== 'boolean') throw new Error('enabled must be true or false.');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const next = { enabled: value, updatedAt: new Date().toISOString() };
  const temporaryPath = `${statePath}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(temporaryPath, statePath);
  enabled = value;
  return { enabled, updatedAt: next.updatedAt };
}

module.exports = { isEnabled: () => enabled, setEnabled };
