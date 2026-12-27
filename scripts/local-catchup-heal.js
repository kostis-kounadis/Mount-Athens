import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REPO_ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'mount-athens-heal');
const LOCK_FILE = path.join(STATE_DIR, 'heal.lock');
const TRACKED_DATA_FILES = [
  'src/data/events.json',
  'src/data/status.json',
  'src/data/health-baseline.json',
  'src/data/content-hashes.json',
  'src/data/club-health.json',
];

/**
 * Identifies clubs in club-health.json that failed due to an IP/fetch block
 * (both Run 1/2 transient_fallback and Run 2+ critical_fallback or fetch data_loss).
 * Pure HTTP 200 parser errors and event drops are excluded because re-scraping
 * from a residential IP cannot fix a parser/DOM change or real cancellation.
 */
export function findFetchBlockedClubs(clubHealth) {
  const clubs = clubHealth?.clubs;
  if (!clubs || typeof clubs !== 'object') return [];

  const blocked = [];
  for (const [club, info] of Object.entries(clubs)) {
    if (!info || typeof info !== 'object') continue;
    if (
      info.status === 'transient_fallback' ||
      info.status === 'critical_fallback' ||
      (info.status === 'data_loss' && info.recommendedAction === 'local_self_heal')
    ) {
      blocked.push(club);
    }
  }
  return blocked;
}

/**
 * Pure decision function determining whether the local wake/boot/scheduled
 * catch-up healer should pull and run a residential scrape.
 */
export function shouldRunLocalCatchupHeal({
  branch = '',
  trackedPorcelain = '',
  localHead = '',
  mergeBase = '',
  remoteClubHealth = null,
} = {}) {
  if (branch.trim() !== 'main') {
    return {
      shouldHeal: false,
      blockedClubs: [],
      reason: `Current branch is "${branch.trim() || 'unknown'}" (not main)`,
    };
  }

  if (trackedPorcelain.trim().length > 0) {
    return {
      shouldHeal: false,
      blockedClubs: [],
      reason: 'Tracked files have uncommitted changes — skipping to protect local work',
    };
  }

  if (localHead && mergeBase && localHead.trim() !== mergeBase.trim()) {
    return {
      shouldHeal: false,
      blockedClubs: [],
      reason: 'Local main has unpushed commits or diverged from origin/main',
    };
  }

  if (!remoteClubHealth || typeof remoteClubHealth !== 'object') {
    return {
      shouldHeal: false,
      blockedClubs: [],
      reason: 'Could not parse origin/main:src/data/club-health.json',
    };
  }

  const blockedClubs = findFetchBlockedClubs(remoteClubHealth);
  if (blockedClubs.length === 0) {
    const degraded = Array.isArray(remoteClubHealth.degradedClubs) ? remoteClubHealth.degradedClubs : [];
    const reason = degraded.length > 0
      ? `Degraded club(s) (${degraded.join(', ')}) need parser/baseline review, not residential fetch self-heal`
      : 'All 8 clubs healthy on origin/main — nothing to heal';
    return { shouldHeal: false, blockedClubs: [], reason };
  }

  return {
    shouldHeal: true,
    blockedClubs,
    reason: `Fetch-blocked club(s) on origin/main: ${blockedClubs.join(', ')}`,
  };
}

function log(msg) {
  console.log(`[catchup-heal ${new Date().toISOString()}] ${msg}`);
}

function runCmd(bin, args, { cwd = REPO_ROOT, timeout = 180000 } = {}) {
  return execFileSync(bin, args, {
    cwd,
    encoding: 'utf-8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(lockFile = LOCK_FILE) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  if (fs.existsSync(lockFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(lockFile, 'utf-8'));
      const ageMs = Date.now() - Number(existing.startedAtMs || 0);
      if (isPidAlive(Number(existing.pid)) && ageMs < 15 * 60 * 1000) {
        return false;
      }
    } catch {
      // Overwrite corrupt/stale lockfile
    }
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // Ignore
    }
  }
  fs.writeFileSync(
    lockFile,
    JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), startedAt: new Date().toISOString() }),
    { encoding: 'utf-8', flag: 'wx' }
  );
  return true;
}

function releaseLock(lockFile = LOCK_FILE) {
  try {
    if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
  } catch {
    // Ignore
  }
}

function restoreCleanDataDir(repoRoot = REPO_ROOT) {
  try {
    runCmd('git', ['restore', 'src/data/'], { cwd: repoRoot, timeout: 15000 });
  } catch (err) {
    log(`Warning: git restore src/data/ failed: ${err.message}`);
  }
  for (const tempRel of ['src/data/anomaly_report.md', 'src/data/content-hashes-old.json']) {
    const full = path.join(repoRoot, tempRel);
    try {
      if (fs.existsSync(full)) fs.unlinkSync(full);
    } catch {
      // Ignore
    }
  }
}

async function fetchOriginWithWakeRetry(maxAttempts = 6, delayMs = 5000) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      runCmd('git', ['fetch', 'origin', 'main', '--quiet'], { timeout: 30000 });
      return true;
    } catch (err) {
      lastErr = err;
      const stderr = String(err.stderr || err.message || '');
      const isTransientNet = /Could not resolve hostname|Network is unreachable|Operation timed out|Connection reset|Temporary failure/i.test(stderr);
      if (!isTransientNet || attempt === maxAttempts) break;
      log(`Waiting for network after wake/boot (attempt ${attempt}/${maxAttempts})...`);
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
  throw lastErr || new Error('git fetch origin main failed');
}

export async function main(argv = process.argv.slice(2)) {
  const isDryRun = argv.includes('--dry-run');

  if (!acquireLock()) {
    log('Another catch-up heal run is already in progress — exiting.');
    return { status: 'locked' };
  }

  try {
    const branch = runCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 10000 }).trim();
    const trackedPorcelain = runCmd('git', ['status', '--porcelain', '--untracked-files=no'], { timeout: 10000 });

    if (branch !== 'main' || trackedPorcelain.trim().length > 0) {
      const early = shouldRunLocalCatchupHeal({ branch, trackedPorcelain });
      log(`Skip: ${early.reason}`);
      return { status: 'skipped', reason: early.reason };
    }

    await fetchOriginWithWakeRetry();

    const localHead = runCmd('git', ['rev-parse', 'HEAD'], { timeout: 10000 }).trim();
    const mergeBase = runCmd('git', ['merge-base', 'HEAD', 'origin/main'], { timeout: 10000 }).trim();
    const remoteHealthRaw = runCmd('git', ['show', 'origin/main:src/data/club-health.json'], { timeout: 10000 });
    const remoteClubHealth = JSON.parse(remoteHealthRaw);

    const decision = shouldRunLocalCatchupHeal({
      branch,
      trackedPorcelain,
      localHead,
      mergeBase,
      remoteClubHealth,
    });

    if (!decision.shouldHeal) {
      log(`Skip: ${decision.reason}`);
      return { status: 'skipped', reason: decision.reason };
    }

    log(`${isDryRun ? '[DRY RUN] Would heal' : 'Healing'} — ${decision.reason}`);
    if (isDryRun) {
      return { status: 'dry_run', blockedClubs: decision.blockedClubs };
    }

    runCmd('git', ['pull', '--ff-only', 'origin', 'main'], { timeout: 30000 });

    if (!fs.existsSync(path.join(REPO_ROOT, 'node_modules'))) {
      log('node_modules missing; running npm ci...');
      runCmd('npm', ['ci'], { timeout: 180000 });
    }

    try {
      log('Running residential npm run scrape...');
      runCmd('npm', ['run', 'scrape'], { timeout: 240000 });

      const reportPath = path.join(REPO_ROOT, 'src/data/anomaly_report.md');
      const localClubHealth = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'src/data/club-health.json'), 'utf-8')
      );
      const allHealthy =
        !fs.existsSync(reportPath) &&
        localClubHealth.hasCriticalAnomalies === false &&
        Array.isArray(localClubHealth.degradedClubs) &&
        localClubHealth.degradedClubs.length === 0;

      if (!allHealthy) {
        log(
          `Anomaly persisted locally (overallStatus=${localClubHealth.overallStatus}, degraded=${(localClubHealth.degradedClubs || []).join(', ') || 'none'}). Restoring clean src/data/.`
        );
        restoreCleanDataDir();
        return { status: 'unhealed', degradedClubs: localClubHealth.degradedClubs || [] };
      }

      log('Scrape resolved all anomalies cleanly. Verifying Astro build...');
      runCmd('npm', ['run', 'build'], { timeout: 120000 });

      runCmd('git', ['add', ...TRACKED_DATA_FILES], { timeout: 15000 });
      let hasStagedDiff = false;
      try {
        runCmd('git', ['diff', '--cached', '--quiet'], { timeout: 10000 });
        hasStagedDiff = false;
      } catch {
        hasStagedDiff = true;
      }

      if (!hasStagedDiff) {
        log('No tracked data files changed after scrape — nothing to commit.');
        restoreCleanDataDir();
        return { status: 'no_diff' };
      }

      runCmd('git', ['commit', '-m', 'chore(data): self-heal parsed events via local scrape'], { timeout: 15000 });
      const newSha = runCmd('git', ['rev-parse', '--short', 'HEAD'], { timeout: 10000 }).trim();
      runCmd('git', ['push', 'origin', 'main'], { timeout: 45000 });
      restoreCleanDataDir(); // Removes untracked content-hashes-old.json if left behind
      log(`✅ Self-healed (${decision.blockedClubs.join(', ')}) and pushed commit ${newSha} to origin/main.`);
      return { status: 'healed', commit: newSha, healedClubs: decision.blockedClubs };
    } catch (scrapeOrPushErr) {
      log(`Error during scrape/build/push — restoring clean src/data/: ${scrapeOrPushErr.message}`);
      restoreCleanDataDir();
      throw scrapeOrPushErr;
    }
  } finally {
    releaseLock();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch(err => {
    log(`Fatal error: ${err.message}`);
    process.exit(1);
  });
}
