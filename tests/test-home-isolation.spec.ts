/**
 * #1866 — 시험은 개발자의 홈과 실제 DB 를 건드리지 못한다(vitest.test-home.ts).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_HOME_TRIPWIRE } from '../vitest.test-home.js';
import { TEST_HOME_SETUP } from '../vitest.base.js';
import rootConfig from '../vitest.config.js';
import agentIntegrationConfig from '../packages/memento-agent-integration/vitest.config.js';
import assistantConfig from '../packages/memento-assistant/vitest.config.js';
import clientConfig from '../packages/memento-client/vitest.config.js';

describe('test home isolation (#1866)', () => {
  it('runs tests with a temporary HOME whose .memento is a tripwire file', () => {
    const home = homedir();
    expect(home.startsWith(tmpdir())).toBe(true);
    expect(statSync(join(home, '.memento')).isFile()).toBe(true);
    expect(readFileSync(join(home, '.memento'), 'utf8')).toBe(TEST_HOME_TRIPWIRE);
  });

  it('drops data paths inherited from the shell', () => {
    expect(process.env.DB_PATH).toBeUndefined();
    expect(process.env.MEMENTO_BACKUP_DIR).toBeUndefined();
  });

  it('passes the temporary HOME to child processes', () => {
    const childHome = execFileSync(process.execPath, ['-e', 'process.stdout.write(require("os").homedir())']).toString();
    expect(childHome).toBe(homedir());
  });

  it.each([
    ['root', rootConfig],
    ['memento-agent-integration', agentIntegrationConfig],
    ['memento-assistant', assistantConfig],
    ['memento-client', clientConfig],
  ])('%s vitest config installs the test home setup', (_name, config) => {
    expect(config.test?.globalSetup).toContain(TEST_HOME_SETUP);
  });
});
