import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  initSecrets, refetchSecret, requireSecret, secretOrUndefined, secretProvider,
  resolvedSecretNames, __resetSecretsForTest,
} from './secrets';

const saved = { ...process.env };

beforeEach(() => {
  __resetSecretsForTest();
  delete process.env.SECRET_PROVIDER;
  delete process.env.SECRET_DIR;
  delete process.env.SECRET_COMMAND;
  delete process.env.TEST_SIGNING_KEY;
});

afterAll(() => {
  for (const k of ['SECRET_PROVIDER', 'SECRET_DIR', 'SECRET_COMMAND', 'TEST_SIGNING_KEY']) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe('the environment provider', () => {
  it('is the default, so nothing changes until an operator chooses otherwise', async () => {
    expect(secretProvider()).toBe('env');
    process.env.TEST_SIGNING_KEY = 'SABC';
    await initSecrets(['TEST_SIGNING_KEY']);
    expect(requireSecret('TEST_SIGNING_KEY')).toBe('SABC');
  });

  it('rejects an unrecognised provider rather than silently reading the environment', () => {
    process.env.SECRET_PROVIDER = 'vault';
    expect(() => secretProvider()).toThrow(/must be 'env', 'file' or 'command'/);
  });
});

describe('refetchSecret', () => {
  it('asks the provider again for what it did not give at boot, and keeps the answer', async () => {
    const at = mkdtempSync(join(tmpdir(), 'settlx-refetch-'));
    try {
      process.env.SECRET_PROVIDER = 'file';
      process.env.SECRET_DIR = at;
      expect((await initSecrets(['TEST_SIGNING_KEY'])).missing).toEqual(['TEST_SIGNING_KEY']);
      expect(await refetchSecret('TEST_SIGNING_KEY')).toBe(false);
      writeFileSync(join(at, 'TEST_SIGNING_KEY'), 'SABC\n');
      expect(secretOrUndefined('TEST_SIGNING_KEY')).toBeUndefined();
      expect(await refetchSecret('TEST_SIGNING_KEY')).toBe(true);
      expect(secretOrUndefined('TEST_SIGNING_KEY')).toBe('SABC');
    } finally { rmSync(at, { recursive: true, force: true }); }
  });
});

describe('the file provider', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'settlx-secrets-'));
    process.env.SECRET_PROVIDER = 'file';
    process.env.SECRET_DIR = dir;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads one file per secret and never touches the environment', async () => {
    writeFileSync(join(dir, 'TEST_SIGNING_KEY'), 'SFROMFILE');
    process.env.TEST_SIGNING_KEY = 'SFROMENV';

    await initSecrets(['TEST_SIGNING_KEY']);
    expect(requireSecret('TEST_SIGNING_KEY')).toBe('SFROMFILE');
  });

  // `echo 'S...' > SETTLX_SECRET` is how these files get written. A Stellar
  // secret with a trailing newline fails as "invalid checksum" — a wrong answer
  // to a right question, and a long afternoon.
  it('trims the trailing newline a shell redirect leaves behind', async () => {
    writeFileSync(join(dir, 'TEST_SIGNING_KEY'), 'SABC\n');
    await initSecrets(['TEST_SIGNING_KEY']);
    expect(requireSecret('TEST_SIGNING_KEY')).toBe('SABC');
  });

  it('reports a secret with no file as missing rather than throwing at boot', async () => {
    // A host legitimately holds only the keys for its own role, so absence is
    // not a boot failure — it surfaces at the call site, which knows what the
    // secret was for.
    const { loaded, missing } = await initSecrets(['TEST_SIGNING_KEY']);
    expect(loaded).toEqual([]);
    expect(missing).toEqual(['TEST_SIGNING_KEY']);
    expect(() => requireSecret('TEST_SIGNING_KEY')).toThrow(/Missing secret TEST_SIGNING_KEY/);
  });

  it('refuses to run without being told where the files are', async () => {
    delete process.env.SECRET_DIR;
    await expect(initSecrets(['TEST_SIGNING_KEY'])).rejects.toThrow(/SECRET_DIR/);
  });
});

describe('the command provider', () => {
  beforeEach(() => {
    process.env.SECRET_PROVIDER = 'command';
  });

  it('takes the secret from a program stdout, substituting the name', async () => {
    // Stands in for `aws kms decrypt`, `vault kv get`, `op read` — all of which
    // are one command line, which is the point of this provider.
    process.env.SECRET_COMMAND = `${process.execPath} -e console.log("resolved:{name}")`;
    await initSecrets(['TEST_SIGNING_KEY']);
    expect(requireSecret('TEST_SIGNING_KEY')).toBe('resolved:TEST_SIGNING_KEY');
  });

  it('treats a failing command as an absent secret, not a crash', async () => {
    // A vault that does not hold this secret is indistinguishable from one that
    // is unreachable, from here. The call site's own error names the secret.
    process.env.SECRET_COMMAND = `${process.execPath} -e process.exit(1)`;
    const { missing } = await initSecrets(['TEST_SIGNING_KEY']);
    expect(missing).toEqual(['TEST_SIGNING_KEY']);
  });

  // Every caller passes a literal today, but this module exists to be the
  // single funnel for secret access, and a funnel that interpolates unvalidated
  // input into execFile arguments is a worse problem than the one it solves.
  it('refuses a name that is not upper snake case', async () => {
    process.env.SECRET_COMMAND = `${process.execPath} -e console.log("x")`;
    await expect(initSecrets(['../../etc/passwd'])).rejects.toThrow(/upper snake case/);
    await expect(initSecrets(['a; rm -rf /'])).rejects.toThrow(/upper snake case/);
  });
});

describe('reads before and after resolution', () => {
  it('falls back to the environment for a name nobody registered', () => {
    // Seed and maintenance scripts never call initSecrets. Failing here would
    // break them for no security gain, since they run with the environment they
    // were given either way.
    process.env.TEST_SIGNING_KEY = 'SFALLBACK';
    expect(secretOrUndefined('TEST_SIGNING_KEY')).toBe('SFALLBACK');
    expect(resolvedSecretNames()).not.toContain('TEST_SIGNING_KEY');
  });

  it('prefers the resolved value once it has one', async () => {
    process.env.TEST_SIGNING_KEY = 'SFALLBACK';
    await initSecrets(['TEST_SIGNING_KEY']);
    process.env.TEST_SIGNING_KEY = 'SCHANGED_AFTER_BOOT';
    // Resolution happens once. A secret changing underneath a running process
    // must not change what it signs with halfway through.
    expect(secretOrUndefined('TEST_SIGNING_KEY')).toBe('SFALLBACK');
    expect(resolvedSecretNames()).toContain('TEST_SIGNING_KEY');
  });
});

describe('a platform secret read without initSecrets (command-line tools, e2e scripts)', () => {
  // Counts the provider's runs in a file: the command appends one byte per run, then prints or fails. The file's path
  // is written into the command, not passed in the environment: Jest's process.env is a copy children do not inherit.
  let dir: string;
  let count: string;
  const savedRoot = process.env.DATA_ROOT_KEY;
  const runs = () => { try { return require('node:fs').readFileSync(count, 'utf8').length; } catch { return 0; } };
  const command = (then: string) =>
    `${process.execPath} -e require("fs").appendFileSync(${JSON.stringify(count)},"x");${then}`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'secrets-lazy-'));
    count = join(dir, 'runs');
    process.env.SECRET_PROVIDER = 'command';
    delete process.env.DATA_ROOT_KEY;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (savedRoot === undefined) delete process.env.DATA_ROOT_KEY; else process.env.DATA_ROOT_KEY = savedRoot;
  });

  it('is asked of the provider on first read, synchronously, and once', () => {
    process.env.SECRET_COMMAND = command('console.log("lazy:{name}")');
    expect(secretOrUndefined('DATA_ROOT_KEY')).toBe('lazy:DATA_ROOT_KEY');
    expect(secretOrUndefined('DATA_ROOT_KEY')).toBe('lazy:DATA_ROOT_KEY');
    expect(runs()).toBe(1);
    expect(resolvedSecretNames()).toContain('DATA_ROOT_KEY');
  });

  it('is asked once when the provider has none, and then reads as absent', () => {
    process.env.SECRET_COMMAND = command('process.exit(1)');
    expect(secretOrUndefined('DATA_ROOT_KEY')).toBeUndefined();
    expect(secretOrUndefined('DATA_ROOT_KEY')).toBeUndefined();
    expect(runs()).toBe(1);
  });

  it('is not asked again after initSecrets asked for it, found or not (the server reads spawn nothing)', async () => {
    process.env.SECRET_COMMAND = command('process.exit(1)');
    await initSecrets(['DATA_ROOT_KEY']);
    expect(secretOrUndefined('DATA_ROOT_KEY')).toBeUndefined();
    expect(runs()).toBe(1);
  });

  it('never runs the provider for a name that is not a platform secret, nor under the env provider', () => {
    process.env.SECRET_COMMAND = command('console.log("lazy")');
    process.env.TEST_SIGNING_KEY = 'SFALLBACK';
    expect(secretOrUndefined('TEST_SIGNING_KEY')).toBe('SFALLBACK');
    process.env.SECRET_PROVIDER = 'env';
    process.env.DATA_ROOT_KEY = 'FROM_ENV';
    expect(secretOrUndefined('DATA_ROOT_KEY')).toBe('FROM_ENV');
    expect(runs()).toBe(0);
  });
});
