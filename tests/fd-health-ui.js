const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const { execFileSync } = require('child_process');
const source = fs.readFileSync('ui/xkeen-manager/app.js', 'utf8');
const start = source.indexOf('function fdSeverity(');
const end = source.indexOf('\n}\n', start);
assert(start >= 0 && end > start);
const context = {};
vm.createContext(context);
vm.runInContext(source.slice(start, end + 2), context);
const runtime = fs.readFileSync('ui/xkeen-manager/backend/xkeen-runtime.sh', 'utf8');
const begin = runtime.indexOf('XKEEN_FD_WARN_PERCENT=');
const finish = runtime.indexOf('\n}\n', begin);
assert(begin >= 0 && finish > begin);
const helper = runtime.slice(begin, finish + 2);
for (const [used, limit, expected] of [
  [1335, 4095, 'ok'], [3275, 4095, 'ok'], [3276, 4095, 'warn'],
  [3890, 4095, 'warn'], [3891, 4095, 'critical'], [4095, 4095, 'critical'],
  [500, 512, 'critical'], [800000000, 1000000000, 'warn'],
  [1335, 0, 'ok'], [0, 0, 'ok'], [-1, 512, 'ok'],
]) {
  assert.strictEqual(context.fdSeverity(used, limit), expected, `UI ${used}/${limit}`);
  const actual = execFileSync('sh', [
    '-c', `${helper}\nxkeen_fd_severity "$1" "$2"`, 'sh', String(used), String(limit),
  ], { encoding: 'utf8' }).trim();
  assert.strictEqual(actual, expected, `runtime ${used}/${limit}`);
}
assert.strictEqual(context.fdSeverity(NaN, 4095), 'ok');
assert.strictEqual(context.fdSeverity(1335, Infinity), 'ok');
console.log('PASS: UI and shared shell FD severity agree for reported load, exact thresholds, small and large process limits');
