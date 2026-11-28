// Shared test environment for offline suites. Everything the tests read from
// outside the repository is named here, with an override and an explicit skip
// reason, so a clean checkout or CI never fails on a developer-machine path.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const REPO=fileURLToPath(new URL('../../',import.meta.url));

// dsh-ssh-remote is a pinned GitHub release asset (not the unrelated npm
// package of the same name). The historical location is the M1 fixture.
export const HELPER_CANDIDATE=process.env.AGENT_STUDIO_HELPER_CANDIDATE
  ?? join(REPO,'artifacts/m1/t103/fixture-9teakpr5/runtime/node_modules/dsh-ssh-remote');

export const helperSkip=existsSync(join(HELPER_CANDIDATE,'lib/helper/installer.js'))
  ? false
  : `dsh-ssh-remote helper candidate not found at ${HELPER_CANDIDATE}; set AGENT_STUDIO_HELPER_CANDIDATE to an unpacked 0.13.3 release`;
