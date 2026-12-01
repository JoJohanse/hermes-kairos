import { readFileSync, rmSync, existsSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, type HermesConfig } from '../config/config.js';
import { MockProvider } from '../llm/mock.js';
import type { ProactiveDeliveryPayload } from '../builtins/proactive-chat/types.js';
import {
  bootBridge,
  BridgeDisabledError,
  createDeliveryHandler,
  type BridgeBootProcess,
  type BridgeFetch,
} from './main.js';
import { OUTREACH_MARKER_PREFIX, OutreachMarkerLog } from './echo-guard.js';
import { pidFilePath, type PidFileFs } from './pidfile.js';

/** `loadConfig` with no file and no env, so tests are hermetic. */
function hermeticConfig(): HermesConfig {
  return loadConfig({ configPath: join(tmpdir(), `no-such-${randomUUID()}.json`), env: {} });
}

function bootConfig(overrides: Partial<HermesConfig['hermesBridge']> = {}): HermesConfig {
  const config = hermeticConfig();
  return {
    ...config,
    storage: { dataDir: join(tmpdir(), `kairos-boot-${randomUUID()}`) },
    hermesBridge: {
      ...config.hermesBridge,
      enabled: true,
      port: 0,
      ...overrides,
    },
  };
}

class FakeBootProcess implements BridgeBootProcess {
  readonly pid = 4242;
  exitCode: number | null = null;
  readonly signals = new Map<string, Array<() => void>>();

  onSignal(signal: string, handler: () => void): void {
    const handlers = this.signals.get(signal) ?? [];
    handlers.push(handler);
    this.signals.set(signal, handlers);
  }

  setExitCode(code: number): void {
    this.exitCode = code;
  }

  emit(signal: string): void {
    for (const handler of this.signals.get(signal) ?? []) handler();
  }
}

/** In-memory {@link PidFileFs} mirroring the pidfile tests. */
class MemoryPidFs implements PidFileFs {
  readonly files = new Map<string, string>();
  exists(path: string): boolean {
    return this.files.has(path);
  }
  readFile(path: string): string {
    const value = this.files.get(path);
    if (value === undefined) throw new Error(`ENOENT: ${path}`);
    return value;
  }
  writeFile(path: string, data: string): void {
    this.files.set(path, data);
  }
  remove(path: string): void {
    this.files.delete(path);
  }
  mkdir(): void {}
}

function recordingLogger(): {
  lines: Array<{ level: string; message: string }>;
  logger: { info(message: string): void; warn(message: string): void; error(message: string): void };
} {
  const lines: Array<{ level: string; message: string }> = [];
  const record =
    (level: string) =>
    (message: string): void => {
      lines.push({ level, message });
    };
  return { lines, logger: { info: record('info'), warn: record('warn'), error: record('error') } };
}

const okFetch: BridgeFetch = async () => ({ ok: true, status: 200 });

/** A TCP port nothing is listening on right now (for tests that talk to the booted server). */
function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

describe('bootBridge', () => {
  const dataDirs: string[] = [];

  afterEach(() => {
    while (dataDirs.length > 0) {
      const dir = dataDirs.pop() as string;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function trackDataDir(config: HermesConfig): HermesConfig {
    dataDirs.push(config.storage.dataDir);
    return config;
  }

  it('throws BridgeDisabledError and never binds when hermesBridge is disabled', async () => {
    const config = hermeticConfig();
    await expect(
      bootBridge({ config, llm: new MockProvider(), process: new FakeBootProcess() }),
    ).rejects.toBeInstanceOf(BridgeDisabledError);
  });

  it('boots end to end: binds, writes the pidfile, registers shutdown signals', async () => {
    const config = trackDataDir(bootConfig({ deliveryMode: 'turn' }));
    const pidFs = new MemoryPidFs();
    const proc = new FakeBootProcess();
    const { lines, logger } = recordingLogger();

    const handle = await bootBridge({
      argv: ['--nonce', 'boot-nonce'],
      config,
      llm: new MockProvider(),
      fetchImpl: okFetch,
      logger,
      pidFs,
      process: proc,
    });

    // turn → delegate mapping is owned by the boot module.
    expect(handle.deliveryMode).toBe('delegate');
    expect(handle.plugin.config?.delivery.mode).toBe('delegate');
    expect(pidFs.files.get(pidFilePath(config.storage.dataDir))).toBe(
      '{"pid":4242,"nonce":"boot-nonce"}',
    );
    expect(proc.signals.get('SIGINT')?.length).toBe(1);
    expect(lines.some((line) => line.message.includes('listening on http://'))).toBe(true);

    await handle.stop();
    expect(handle.runtime.started).toBe(false);
    expect(pidFs.files.has(pidFilePath(config.storage.dataDir))).toBe(false);
  });

  it('signal-driven stop shuts the server down and removes the pidfile', async () => {
    const config = trackDataDir(bootConfig());
    const pidFs = new MemoryPidFs();
    const proc = new FakeBootProcess();

    const handle = await bootBridge({
      config,
      llm: new MockProvider(),
      fetchImpl: okFetch,
      logger: recordingLogger().logger,
      pidFs,
      process: proc,
    });

    proc.emit('SIGTERM');
    // The handler is fire-and-forget; give the shutdown a tick to settle.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(handle.runtime.started).toBe(false);
    expect(pidFs.files.has(pidFilePath(config.storage.dataDir))).toBe(false);
    expect(proc.exitCode).toBeNull();
  });

  it('stop() is idempotent: a second call does nothing', async () => {
    const config = trackDataDir(bootConfig());
    const pidFs = new MemoryPidFs();
    const proc = new FakeBootProcess();

    const handle = await bootBridge({
      config,
      llm: new MockProvider(),
      fetchImpl: okFetch,
      logger: recordingLogger().logger,
      pidFs,
      process: proc,
    });

    await handle.stop();
    await handle.stop();
    expect(handle.runtime.started).toBe(false);
  });

  it('stops the runtime before rejecting when the port cannot be bound', async () => {
    const config = trackDataDir(bootConfig({ port: 8671, host: '127.0.0.1' }));
    const pidFs = new MemoryPidFs();
    const proc = new FakeBootProcess();
    const { lines, logger } = recordingLogger();

    const first = await bootBridge({
      config,
      llm: new MockProvider(),
      fetchImpl: okFetch,
      logger,
      pidFs,
      process: proc,
    });

    await expect(
      bootBridge({
        config: { ...config, storage: { dataDir: config.storage.dataDir } },
        llm: new MockProvider(),
        fetchImpl: okFetch,
        logger,
        pidFs: new MemoryPidFs(),
        process: new FakeBootProcess(),
      }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });

    // The failed boot must not leave a started runtime behind.
    expect(lines.some((line) => line.message.includes('failed to bind'))).toBe(true);
    await first.stop();
  });

  it('shares one marker log across delivery and inbound events, so our own echoed directive is dropped', async () => {
    // Any wall-clock time qualifies for a send, so the test cannot go quiet at night.
    const config = trackDataDir(bootConfig({ deliveryMode: 'turn', port: await freePort() }));
    config.plugins.proactiveChat = {
      decision: {
        sendThreshold: 0.05,
        holdThreshold: 0.01,
        noSendAfterActivityMinutes: 0,
        cooldownMinutes: 30,
        quietHours: { start: '00:00', end: '00:00' },
        timeWindows: [{ startMinute: 0, endMinute: 1440, fitness: 1 }],
      },
    };
    const posted: string[] = [];
    const handle = await bootBridge({
      config,
      llm: new MockProvider(),
      fetchImpl: async (_url, init) => {
        posted.push(init.body);
        return { ok: true, status: 200 };
      },
      logger: recordingLogger().logger,
      pidFs: new MemoryPidFs(),
      process: new FakeBootProcess(),
    });
    const session = handle.runtime.sessions.create();
    handle.runtime.sessions.appendMessage(session.id, 'user', 'hi');

    await handle.plugin.runOnce();

    // The outreach left through the delivery handler: stamped, with the marker alongside.
    expect(posted).toHaveLength(1);
    const callback = JSON.parse(posted[0] ?? '{}') as { directive: string; marker: string };
    expect(callback.directive.split('\n')[0]).toBe(`${OUTREACH_MARKER_PREFIX}${callback.marker}]`);

    // The host then echoes that directive back as a user turn — over the real socket.
    const events = `http://127.0.0.1:${config.hermesBridge.port}/events`;
    const post = (body: unknown): Promise<Response> =>
      fetch(events, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const echoed = await post({ type: 'user-message', sessionId: session.id, content: callback.directive });
    expect(await echoed.json()).toEqual({ ok: true, dropped: 'echo' });
    expect(session.messages.map((message) => message.role)).toEqual(['user']);

    // A message the user really typed is not touched by the guard.
    const reply = await post({ type: 'user-message', sessionId: session.id, content: 'still here!' });
    expect(reply.status).toBe(202);
    expect(session.messages.map((message) => message.content)).toEqual(['hi', 'still here!']);

    await handle.stop();
  });
});

describe('createDeliveryHandler', () => {
  const injectPayload: ProactiveDeliveryPayload = {
    kind: 'inject',
    sessionId: 's1',
    directive: 'Reach out',
    score: 0.7,
    breakdown: {},
  };

  it('POSTs via the injected transport with the bearer token', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchImpl: BridgeFetch = async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    };

    const handler = createDeliveryHandler({
      callbackUrl: 'http://callback.test/speak',
      token: 'tok',
      fetchImpl,
      logger: recordingLogger().logger,
    });

    await handler(injectPayload);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://callback.test/speak');
    expect(calls[0]?.headers['authorization']).toBe('Bearer tok');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toMatchObject({ kind: 'inject', sessionId: 's1' });
  });

  it('stamps an inject directive with a marker and remembers it for the echo guard', async () => {
    const calls: string[] = [];
    const markers = new OutreachMarkerLog({ now: () => 1000, newMarker: () => 'c0ffee00' });
    const handler = createDeliveryHandler({
      callbackUrl: 'http://callback.test/speak',
      token: '',
      fetchImpl: async (_url, init) => {
        calls.push(init.body);
        return { ok: true, status: 200 };
      },
      logger: recordingLogger().logger,
      markers,
    });

    await handler(injectPayload);

    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0] ?? '{}')).toEqual({
      kind: 'inject',
      sessionId: 's1',
      directive: '[kairos-proactive:c0ffee00]\nReach out',
      score: 0.7,
      marker: 'c0ffee00',
    });
    expect(markers.contains('s1', '[kairos-proactive:c0ffee00]\nReach out')).toBe(true);
  });

  it('leaves a verbatim send untouched: no marker line, nothing tracked', async () => {
    const calls: string[] = [];
    const markers = new OutreachMarkerLog({ now: () => 1000, newMarker: () => 'c0ffee00' });
    const handler = createDeliveryHandler({
      callbackUrl: 'http://callback.test/speak',
      token: '',
      fetchImpl: async (_url, init) => {
        calls.push(init.body);
        return { ok: true, status: 200 };
      },
      logger: recordingLogger().logger,
      markers,
    });

    await handler({ kind: 'send', sessionId: 's1', content: 'long time!', score: 0.7, breakdown: {} });

    expect(JSON.parse(calls[0] ?? '{}')).toEqual({
      kind: 'send',
      sessionId: 's1',
      content: 'long time!',
      score: 0.7,
    });
    expect(markers.contains('s1', 'long time!')).toBe(false);
  });

  it('throws on an unsupported payload instead of POSTing', async () => {
    let called = 0;
    const fetchImpl: BridgeFetch = async () => {
      called += 1;
      return { ok: true, status: 200 };
    };
    const handler = createDeliveryHandler({
      callbackUrl: 'http://callback.test/speak',
      token: '',
      fetchImpl,
      logger: recordingLogger().logger,
    });

    await expect(
      handler({ kind: 'send', sessionId: 's1', score: 0.5, breakdown: {} }),
    ).rejects.toThrow('unsupported delivery payload');
    expect(called).toBe(0);
  });
});
