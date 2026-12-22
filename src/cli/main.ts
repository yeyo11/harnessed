import { readFileSync } from 'node:fs';

const HELP = `Usage: harnessed <command> [options]

Set up a repository for high-quality AI-assisted work from versioned, per-stack harnesses.

Commands:
  apply <library>/<harness>[@version]   Apply a harness to the repository or one of its packages
  update [<harness>]                    Update applied harnesses with a three-way merge
  remove <harness>                      Remove an applied harness
  status                                Show applied harnesses, drift and available updates
  new <harness> <dir>                   Create a project from a starter harness
  init <harness>                        Create a project from a starter in the current empty directory
  validate <dir>                        Check a harness directory against the format

Options:
  -h, --help       Show this help
  -v, --version    Show the version

Not every command is available yet in this version.
`;

function version(): string {
  // The compiled file sits in dist/cli/, two levels below the package root.
  const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed === 'object' && parsed !== null && 'version' in parsed) {
    return String(parsed.version);
  }
  return 'unknown';
}

export function main(argv: readonly string[]): number {
  const [first] = argv;
  if (first === undefined || first === '-h' || first === '--help' || first === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (first === '-v' || first === '--version') {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  process.stderr.write(`harnessed: unknown command "${first}". Run "harnessed --help".\n`);
  return 2;
}
