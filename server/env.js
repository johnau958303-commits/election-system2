'use strict';

const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

function loadEnv(options = {}) {
  const envPath = options.envPath || path.join(__dirname, '..', '.env');
  const force = Boolean(options.force);
  if (!force && process.env.NODE_ENV === 'test') return false;
  if (!fs.existsSync(envPath)) return false;

  const raw = fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = util.parseEnv(raw);
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  return true;
}

module.exports = { loadEnv };
