import { readFileSync, writeFileSync } from 'node:fs';

const [path, id] = process.argv.slice(2);
const previous = readFileSync(path, 'utf8');
process.stdout.write('ready\n');
process.stdin.once('end', () => {
  writeFileSync(path, previous + id + '\n');
});
process.stdin.resume();
