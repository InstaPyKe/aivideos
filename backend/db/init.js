import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig, loadDotEnv } from '../src/config.js';
import { openLocalDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

loadDotEnv();
const config = getConfig(process.env);
const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

const db = await openLocalDatabase(config.databasePath, schemaSql);
await seedDatabase(db, config);
const health = await db.healthCheck();
console.log('Database initialized successfully:', health);
await db.close();
