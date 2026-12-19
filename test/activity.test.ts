import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error The Pi integration is loaded directly as JavaScript.
import { commandActivity } from '../integrations/pi/activity.mjs';

test('Scribe previews commands, paths and ranges without printing inline programs', () => {
  const preview = (command: string) => commandActivity({ command });
  assert.equal(preview("sed -n '380,660p' src/repos/PromoRepo.ts; echo ====; cat other"), "sed -n '380,660p' src/repos/PromoRepo.ts …");
  assert.equal(preview('grep -rn "nth_discount\\|bulk_discount" src | head'), 'grep -rn "nth_discount\\|bulk_discount" src …');
  assert.equal(preview('npm run lint -- src/pricing.ts'), 'npm run lint -- src/pricing.ts');
  assert.equal(preview('ls /workspace > /dev/null && env'), 'ls /workspace …');
  assert.equal(preview("python3 - <<'PY'\nprint('hidden')\nPY"), 'python3 - …');
  assert.equal(preview("node -e 'console.log(123)'"), 'node …');
  assert.equal(preview('cat .env.local'), 'cat [arguments hidden]');
  assert.equal(preview('rg --token=hidden src'), 'rg [arguments hidden]');
  assert.ok(preview('grep -n ' + 'abc '.repeat(60) + 'src').length <= 104);
});
