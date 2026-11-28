import test from 'node:test';
import {helperSkip} from './test-env.mjs';

// The cases hash and import the pinned dsh-ssh-remote helper candidate at
// module load; without it they cannot run, so the whole group is skipped.
if(helperSkip) test('child boundary and helper channel cases',{skip:helperSkip},()=>{});
else await import('./child-boundary.cases.mjs');
