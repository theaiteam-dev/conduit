/**
 * examples/deploy (issue #233): values that must agree between files, and pins.
 * The scripts/test-deploy-*.sh scripts start the examples.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const read = (path: string) => readFileSync(join(REPO_ROOT, 'examples/deploy', path), 'utf8');
const listenerUnit = read('quadlet/conduit/conduit-listener.container');
const number = (text: string, pattern: RegExp) => Number(pattern.exec(text)?.[1]);

describe('examples/deploy', () => {
  it('stops the container 30 seconds or more after shutdown_grace_seconds', () => {
    const engine = parse(read('flow/engine.yaml')) as { shutdown_grace_seconds: number };
    const compose = parse(read('compose.yaml')) as { services: { listener: { stop_grace_period: string } } };
    const wanted = engine.shutdown_grace_seconds + 30;
    const podman = number(listenerUnit, /--stop-timeout=(\d+)/);

    expect(number(compose.services.listener.stop_grace_period, /^(\d+)s$/)).toBeGreaterThanOrEqual(wanted);
    expect(podman).toBeGreaterThanOrEqual(wanted);
    expect(number(listenerUnit, /^TimeoutStopSec=(\d+)$/m)).toBeGreaterThan(podman);
  });

  it('pins every base image by digest, or takes it from the operator', () => {
    const froms = ['proxy/Dockerfile', 'Dockerfile.claude'].flatMap((file) => read(file).match(/^FROM .*$/gm) ?? []);

    expect(froms).toHaveLength(3);
    for (const from of froms) expect(from).toMatch(/@sha256:[0-9a-f]{64}|\$\{CONDUIT_IMAGE\}/);
  });

  it('leaves every secret empty in .env.example', () => {
    const values = Object.fromEntries(
      read('.env.example').split('\n').filter((line) => /^[A-Z]/.test(line)).map((line) => line.split('=')),
    );
    expect(values).toEqual({
      CONDUIT_IMAGE: '',
      EXAMPLE_WEBHOOK_SECRET: '',
      CONDUIT_BASE_URL: 'https://api.example.com/v1',
      CONDUIT_API_KEY: '',
    });
  });
});
