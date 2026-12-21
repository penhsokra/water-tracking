/**
 * Create (or update) the cron-job.org job that triggers reminders:
 *
 *   npm run cron:setup
 *
 * Every minute it calls <PUBLIC_URL>api/cron with
 * "Authorization: Bearer <CRON_SECRET>". Running it again updates the
 * existing job instead of creating a second one.
 *
 * Reads from .env: CRONJOB_API_KEY (cron-job.org → Settings → API),
 * PUBLIC_URL and CRON_SECRET. Secrets are never printed.
 */

import { publicUrlFromEnv } from '../server/runtime.js';

const API = 'https://api.cron-job.org';
const apiKey = process.env.CRONJOB_API_KEY?.trim();
const cronSecret = process.env.CRON_SECRET?.trim();
const publicUrl = publicUrlFromEnv();

const problems = [];
if (!apiKey) problems.push('CRONJOB_API_KEY is not set (cron-job.org → Settings → API → create a key).');
if (!cronSecret) problems.push('CRON_SECRET is not set (use the same value as in Vercel).');
if (!publicUrl.startsWith('https://')) problems.push('PUBLIC_URL must be your https:// Vercel address.');
if (problems.length) {
  console.error(problems.map((p) => `✗ ${p}`).join('\n'));
  process.exit(1);
}

const targetUrl = new URL('api/cron', publicUrl).href;

async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const hint = res.status === 401 ? ' (API key wrong or disabled)'
      : res.status === 403 ? ' (API key not allowed from this IP — check its IP restrictions)'
        : res.status === 429 ? ' (rate limited — wait a minute and retry)' : '';
    throw new Error(`cron-job.org ${method} ${path} failed: ${res.status}${hint}`);
  }
  return text ? JSON.parse(text) : {};
}

const job = {
  title: 'Water Tracking reminders',
  url: targetUrl,
  enabled: true,
  saveResponses: true,
  requestMethod: 0, // GET
  requestTimeout: 30,
  schedule: {
    timezone: 'UTC', minutes: [-1], hours: [-1], mdays: [-1], months: [-1], wdays: [-1], expiresAt: 0,
  },
  extendedData: { headers: { Authorization: `Bearer ${cronSecret}` }, body: '' },
  notification: { onFailure: true, onSuccess: false, onDisable: true },
};

try {
  const { jobs = [] } = await call('GET', '/jobs');
  const existing = jobs.find((j) => j.url === targetUrl);
  let jobId;
  if (existing) {
    jobId = existing.jobId;
    await call('PATCH', `/jobs/${jobId}`, { job });
    console.log(`✓ Updated job #${jobId}`);
  } else {
    ({ jobId } = await call('PUT', '/jobs', { job }));
    console.log(`✓ Created job #${jobId}`);
  }
  const { jobDetails } = await call('GET', `/jobs/${jobId}`);
  const everyMinute = ['minutes', 'hours', 'mdays', 'months', 'wdays']
    .every((k) => JSON.stringify(jobDetails.schedule[k]) === '[-1]');
  const hasAuth = jobDetails.extendedData?.headers?.Authorization === `Bearer ${cronSecret}`;
  console.log(`✓ "${jobDetails.title}" → ${jobDetails.url}`);
  console.log(`${jobDetails.enabled ? '✓' : '✗'} enabled · ${everyMinute ? '✓' : '✗'} every minute · ${hasAuth ? '✓' : '✗'} Authorization header set`);
  console.log('  Failure e-mails: on. History: cron-job.org → Cronjobs → Water Tracking reminders → History');
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}
