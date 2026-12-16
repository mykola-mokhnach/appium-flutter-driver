import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {describe, it, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {errors} from 'appium/driver.js';

import {execute, TEXT_INPUT_ACTIONS} from '../../lib/commands/execute.js';
import {executeElementCommand} from '../../lib/commands/flutter-driver.js';
import {FlutterDriver} from '../../lib/driver.js';
import {AndroidSession} from '../../lib/platforms/android.js';
import {deviceTools} from '../../lib/platforms/ios-device.js';
import {IosSession} from '../../lib/platforms/ios.js';
import {nativeDesktopEndpoint} from '../../lib/platforms/native-desktop.js';
import type {PlatformSession} from '../../lib/platforms/platform.js';
import type {LogEntry} from '../../lib/vm/log-monitor.js';
import {connectSocket, startVmServiceLogMonitor} from '../../lib/vm/observatory.js';
import {asHost, FakeVmService, noopLog, socketOf, tcpPort, vmTransport, recordElementCommands} from '../server.js';

async function startVmServer(isolateIds = ['isolates/1']) {
  const server = new FakeVmService({host: '127.0.0.1', port: 0});
  await new Promise<void>((resolve) => server.once('listening', resolve));
  server.register('getVM', () => ({isolates: isolateIds.map((id) => ({name: 'main', id}))}));
  server.register('getIsolate', () => ({extensionRPCs: ['ext.flutter.driver']}));
  return server;
}

describe('Flutter commands over the Dart VM Service', () => {
  describe('native desktop sessions', () => {
    for (const platformName of ['Mac', 'Windows']) {
      it(`attaches to the ${platformName} VM, reconnects, and detaches`, async (t) => {
        const isolateIds = ['isolates/1', 'isolates/2'];
        const server = await startVmServer(isolateIds);
        const uri = `ws://127.0.0.1:${tcpPort(server.wss)}/ws`;
        const driver = new FlutterDriver({}, true);
        t.after(async () => {
          if (driver.sessionId) {
            await driver.deleteSession();
          }
          await server.close();
        });
        await driver.createSession({
          alwaysMatch: {platformName, 'appium:automationName': 'Flutter', 'appium:observatoryWsUri': uri},
          firstMatch: [{}],
        });
        assert.equal(await driver.execute('flutter:getVMServiceUrl', []), uri);
        const socket = socketOf(driver)!;
        assert.equal(socket.isolateId, 'isolates/1');
        await driver.execute('flutter:setIsolateId', ['2']);
        const dispose = t.mock.method(socket, 'dispose');
        await driver.execute('flutter:connectObservatoryWsUrl', []);
        assert.equal(dispose.mock.callCount(), 1);
        assert.notEqual(socketOf(driver), socket);
        assert.equal(socketOf(driver)?.isolateId, 'isolates/2');
        isolateIds.pop();
        await driver.execute('flutter:connectObservatoryWsUrl', []);
        assert.equal(socketOf(driver)?.isolateId, 'isolates/1');
        assert.deepEqual(await driver.getContexts(), ['FLUTTER']);
        await assert.rejects(driver.setContext('NATIVE_APP'), errors.UnsupportedOperationError);
        await assert.rejects(driver.executeCommand('execute', 'mobile:   setClipboard', []), {
          constructor: errors.UnsupportedOperationError,
          message: /mobile:setClipboard.*VM-only native desktop/,
        });
        await assert.rejects(driver.execute('flutter:launchApp', []), errors.UnsupportedOperationError);
        const detach = t.mock.method(socketOf(driver)!, 'dispose');
        await driver.deleteSession();
        assert.equal(detach.mock.callCount(), 1);
        assert.equal(driver._connectedVmServiceUrl, null);
      });
    }

    for (const [input, optIn, expected] of [
      ['ws://localhost:4321/auth/ws', false, 'ws://127.0.0.1:4321/auth/ws'],
      ['ws://127.2.3.4/ws', false, 'ws://127.2.3.4/ws'],
      ['wss://[::1]/ws', false, 'wss://[::1]/ws'],
      ['ws://127.0.0.1.nip.io/ws', false, /remote_vm_service/],
      ['ws://[::ffff:127.0.0.1]/ws', false, /remote_vm_service/],
      ['ws://0.0.0.0/ws', false, /remote_vm_service/],
      ['ws://desktop.invalid/ws', true, 'ws://desktop.invalid/ws'],
      ['https://localhost/ws', true, /ws:\/\//],
      ['invalid URL', true, /ws:\/\//],
    ] as const) {
      it(`validates ${input} with remote access ${optIn ? 'enabled' : 'disabled'}`, () => {
        const driver = new FlutterDriver({}, true);
        driver.opts.automationName = 'Flutter';
        driver.allowInsecure = optIn ? ['flutter:remote_vm_service'] : [];
        const validate = () => nativeDesktopEndpoint(input, driver);
        if (typeof expected === 'string') {
          assert.equal(validate(), expected);
        } else {
          assert.throws(validate, expected);
        }
      });
    }

    it('requires server opt-in for a remote native VM endpoint', async () => {
      const driver = new FlutterDriver({}, true);
      await assert.rejects(
        driver.createSession({
          alwaysMatch: {platformName: 'Mac', 'appium:observatoryWsUri': 'ws://desktop.invalid/ws'},
          firstMatch: [{}],
        }),
        /remote_vm_service/,
      );
    });

    it('disposes a connection when VM discovery never replies', async (t) => {
      const server = new FakeVmService({host: '127.0.0.1', port: 0});
      await new Promise<void>((resolve) => server.once('listening', resolve));
      t.after(() => server.close());
      server.register('getVM', () => new Promise(() => {}));
      const closed = new Promise<void>((resolve) =>
        server.wss.once('connection', (socket) => socket.once('close', resolve)),
      );
      const driver = new FlutterDriver({}, true);
      await assert.rejects(
        connectSocket.call(driver, `ws://127.0.0.1:${tcpPort(server.wss)}/ws`, {}, {setupTimeoutMs: 200}),
        /Cannot connect/,
      );
      await closed;
    });

    it('requests garbage collection and clears the native VM timeline', async (t) => {
      const call = t.mock.fn(async (method: string, _args?: object) => ({
        type: method === 'getAllocationProfile' ? 'AllocationProfile' : 'Success',
      }));
      const driver = {_transport: vmTransport({isolateId: 'isolates/1', call}, 'desktop')};
      await execute.call(asHost(driver), 'flutter:forceGC', []);
      await execute.call(asHost(driver), 'flutter:clearTimeline', []);
      assert.deepEqual(
        call.mock.calls.map((call) => call.arguments),
        [['getAllocationProfile', {isolateId: 'isolates/1', gc: true}], ['clearVMTimeline']],
      );
    });
  });

  describe('Dart VM command responses', () => {
    const EXPECTED_TEXT_INPUT_ACTIONS = [
      'none',
      'unspecified',
      'done',
      'go',
      'search',
      'send',
      'next',
      'previous',
      'continueAction',
      'join',
      'route',
      'emergencyCall',
      'newline',
    ];

    async function createConnectedDriver(
      t: TestContext,
      reply: () => unknown = () => ({isError: false, response: {}}),
    ) {
      const server = await startVmServer();
      const receivedCommands: {command: string}[] = [];
      server.register('ext.flutter.driver', (params) => {
        receivedCommands.push(params);
        return reply();
      });
      const driver = {
        log: noopLog,
        _executeElementCommand: executeElementCommand,
        _transport: vmTransport(),
      };
      t.after(async () => {
        driver._transport.dispose();
        for (const client of server.wss.clients) {
          client.terminate();
        }
        await server.close();
      });
      const url = `ws://127.0.0.1:${tcpPort(server.wss)}/ws`;
      driver._transport.socket = await connectSocket.call(driver, url, {isolateId: 'isolates/1'});
      assert.ok(driver._transport.socket);
      return {driver, receivedCommands};
    }

    it('exports the exact Flutter TextInputAction enum values', () => {
      assert.deepEqual(TEXT_INPUT_ACTIONS, EXPECTED_TEXT_INPUT_ACTIONS);
    });

    const actionCases = EXPECTED_TEXT_INPUT_ACTIONS.map((action) => ({
      label: `sends ${action}`,
      command: 'flutter:sendTextInputAction',
      action,
    }));
    actionCases.push({
      label: 'accepts whitespace around the command',
      command: ' flutter: sendTextInputAction ',
      action: 'search',
    });
    for (const {label, command, action} of actionCases) {
      it(`sendTextInputAction ${label}`, {timeout: 5000}, async (t) => {
        const {driver, receivedCommands} = await createConnectedDriver(t);
        assert.deepEqual(await execute.call(asHost(driver), command, [action]), {});
        assert.deepEqual(receivedCommands, [{command: 'send_text_input_action', action, isolateId: 'isolates/1'}]);
      });
    }

    const circular: {self?: unknown} = {};
    circular.self = circular;
    const invalidCases = [
      {label: 'missing argument', args: []},
      {label: 'undefined', args: [undefined]},
      {label: 'null', args: [null]},
      {label: 'empty string', args: ['']},
      {label: 'unknown action', args: ['submit']},
      {label: 'uppercase', args: ['DONE']},
      {label: 'title case', args: ['Done']},
      {label: 'padded whitespace', args: [' done ']},
      {label: 'enum prefix', args: ['TextInputAction.done']},
      {label: 'number', args: [123]},
      {label: 'boolean', args: [true]},
      {label: 'object', args: [{action: 'done'}]},
      {label: 'symbol', args: [Symbol('done')]},
      {label: 'bigint', args: [123n]},
      {label: 'circular object', args: [circular]},
      {label: 'Object.prototype toString', args: ['toString']},
      {label: 'Object.prototype constructor', args: ['constructor']},
      {label: 'Object.prototype __proto__', args: ['__proto__']},
    ];

    for (const {label, args} of invalidCases) {
      it(`sendTextInputAction rejects ${label} before dispatch`, async () => {
        const {driver, calls} = recordElementCommands({});
        await assert.rejects(execute.call(asHost(driver), 'flutter:sendTextInputAction', args), (err) => {
          assert.ok(err instanceof errors.InvalidArgumentError);
          assert.equal(err.error, 'invalid argument');
          assert.equal(err.w3cStatus, 400);
          assert.match(err.message, /^Invalid text input action: .+/);
          assert.ok(err.message.endsWith(`Valid actions are: ${EXPECTED_TEXT_INPUT_ACTIONS.join(', ')}`));
          return true;
        });
        assert.deepEqual(calls, []);
      });
    }

    it('propagates Flutter Driver extension errors from the Dart VM', {timeout: 5000}, async (t) => {
      const {driver} = await createConnectedDriver(t, () => ({
        isError: true,
        response:
          'Uncaught extension error while executing send_text_input_action: Bad state: Unable to fulfill `FlutterDriver.sendTextInputAction`. Text emulation is disabled.',
      }));

      await assert.rejects(
        execute.call(asHost(driver), 'flutter:sendTextInputAction', ['done']),
        /Cannot execute command send_text_input_action, server response[\s\S]*Text emulation is disabled/,
      );
    });

    it('rejects when the Dart VM returns no response', async () => {
      const driver = {
        log: noopLog,
        _executeElementCommand: executeElementCommand,
        _transport: vmTransport({executeSocketCommand: async () => undefined}),
      };

      await assert.rejects(
        execute.call(asHost(driver), 'flutter:sendTextInputAction', ['done']),
        /Cannot execute command send_text_input_action, no response from the Dart VM/,
      );
    });

    it('reports a Flutter finder deadline as a WebDriver timeout', async (t) => {
      const {driver} = await createConnectedDriver(t, () => ({
        isError: true,
        response: 'Timeout while executing waitFor: TimeoutException',
      }));
      const finder = Buffer.from(JSON.stringify({finderType: 'ByText', text: 'absent'})).toString('base64');
      await assert.rejects(
        execute.call(asHost(driver), 'flutter:scrollUntilVisible', [
          finder,
          {
            item: finder,
            dyScroll: -100,
            durationMilliseconds: 1000,
            waitTimeoutMilliseconds: 500,
          },
        ]),
        errors.TimeoutError,
      );
    });

    it('reports an RPC reply timeout as a TimeoutError', {timeout: 5000}, async (t) => {
      const {driver} = await createConnectedDriver(t, () => new Promise(() => {}));
      await assert.rejects(
        socketOf(driver)!.executeSocketCommand({command: 'waitFor'}, 50),
        (err) => err instanceof errors.TimeoutError && /No Dart VM reply to waitFor within 50 ms/.test(err.message),
      );
      assert.ok(socketOf(driver)!.isConnected);
    });

    it('rejects when the Dart VM answers with an RPC error on a live connection', {timeout: 5000}, async (t) => {
      const {driver} = await createConnectedDriver(t, () => {
        throw new Error('VM exploded');
      });
      await assert.rejects(execute.call(asHost(driver), 'flutter:checkHealth', []), /VM exploded/);
      assert.ok(socketOf(driver)!.isConnected);
    });

    it('expires both unanswered scroll RPCs while the VM socket stays open', {timeout: 5000}, async (t) => {
      const {driver, receivedCommands} = await createConnectedDriver(t, () => new Promise(() => {}));
      const finder = Buffer.from(JSON.stringify({finderType: 'ByText', text: 'no VM reply'})).toString('base64');
      await assert.rejects(
        execute.call(asHost(driver), 'flutter:scrollUntilVisible', [
          finder,
          {
            item: finder,
            dyScroll: -20,
            durationMilliseconds: 1,
            waitTimeoutMilliseconds: 100,
          },
        ]),
        errors.TimeoutError,
      );
      assert.deepEqual(
        receivedCommands.map((entry) => entry.command),
        ['waitFor', 'scroll'],
      );
      // The caller's deadline and the transport timers can expire on successive event-loop turns.
      const socket = socketOf(driver)!;
      const pending = (socket as unknown as {pending: Map<number, unknown>}).pending;
      const deadline = performance.now() + 1000;
      while (pending.size && performance.now() < deadline) {
        await delay(5);
      }
      assert.equal(pending.size, 0);
      assert.ok(socket.isConnected);
    });
  });

  describe('connectObservatoryWsUrl', () => {
    async function fixture(t: TestContext) {
      const server = await startVmServer();
      const port = tcpPort(server.wss);

      const monitor = startVmServiceLogMonitor(new EventEmitter());
      const entry = (pid: number, remotePort: number): LogEntry => ({
        timestamp: Date.now(),
        level: 'I',
        message: `12-01 22:35:16.346  ${pid}  9000 I flutter : The Dart VM service is listening on http://127.0.0.1:${remotePort}/`,
      });
      const adb = {
        listAppProcessIds: async (pkg: string) => {
          assert.equal(pkg, 'com.example.test');
          return [1234];
        },
        forwardPort: async (_local: string, _remote: string) => {},
      };
      const caps = {platformName: 'Android', appPackage: 'com.example.test', maxRetryCount: 1};
      const log = {info() {}, debug() {}, error() {}};
      const session = new AndroidSession({adb} as never, caps, log as never);
      session.logMonitor = monitor;
      const driver = {
        _internalCaps: caps,
        log,
        _proxydriver: session.native,
        _platformSession: session as PlatformSession,
        _transport: session.transport,
        _connectedVmServiceUrl: null as string | null,
      };
      t.after(async () => {
        socketOf(driver)?.dispose();
        await server.close();
      });
      return {driver, monitor, adb, entry, port};
    }

    it('attaches to the running Android app using its buffered VM announcement', async (t) => {
      const {driver, monitor, entry, port} = await fixture(t);
      monitor.restoreLastMatch(entry(1234, port));
      await execute.call(asHost(driver), 'flutter:connectObservatoryWsUrl', []);
      assert.equal(socketOf(driver)?.isolateId, 'isolates/1');
    });

    it('ignores a buffered announcement from a different Android process', async (t) => {
      const {driver, monitor, entry, port} = await fixture(t);
      monitor.restoreLastMatch(entry(4321, port));
      await assert.rejects(
        execute.call(asHost(driver), 'flutter:connectObservatoryWsUrl', []),
        /No Dart VM Service URL/,
      );
      assert.equal(monitor.lastMatch, null);
    });

    it('keeps a new announcement received while trying the cached endpoint', async (t) => {
      const {driver, monitor, adb, entry, port} = await fixture(t);
      monitor.restoreLastMatch(entry(1234, 1));
      adb.forwardPort = async (_local, remote) => {
        if (remote === '1') {
          monitor.clearlastMatch();
          monitor.restoreLastMatch(entry(1234, port));
          throw new Error('Old endpoint unavailable');
        }
      };
      await execute.call(asHost(driver), 'flutter:connectObservatoryWsUrl', []);
      assert.equal(driver._connectedVmServiceUrl, `ws://127.0.0.1:${port}/ws`);
    });
  });

  describe('launchApp', () => {
    it(
      'flutter:launchApp retains the VM service URL emitted during the Instruments launch',
      {timeout: 5000},
      async (t) => {
        const server = await startVmServer();
        const port = tcpPort(server.wss);

        const emitter = new EventEmitter();
        const logmon = startVmServiceLogMonitor(emitter);
        const emitUrl = (url: string) =>
          emitter.emit('output', {
            timestamp: Date.now(),
            level: 'I',
            message: `flutter: The Dart VM service is listening on ${url}`,
          });
        const log = {info() {}, debug() {}, warn() {}, error() {}};
        const caps = {platformName: 'iOS', udid: 'test-udid', maxRetryCount: 1, retryBackoffTime: 1};
        const session = new IosSession({isRealDevice: () => false} as never, caps, log as never);
        session.logMonitor = logmon;
        const driver = {
          log,
          _internalCaps: caps,
          _proxydriver: session.native,
          _platformSession: session as PlatformSession,
          _transport: session.transport,
          _connectedVmServiceUrl: null as string | null,
        };
        const args = ['--verbose-logging'];
        const env = {TEST_MODE: 'true'};
        const launch = t.mock.method(deviceTools, 'launchApp', async () => {
          assert.equal(logmon.lastMatch, null, 'clear the old URL before starting the app');
          emitUrl(`http://127.0.0.1:${port}/`);
        });

        try {
          emitUrl('http://127.0.0.1:1/old=/');

          await execute.call(asHost(driver), 'flutter:launchApp', [
            'com.example.app',
            {arguments: args, environment: env},
          ]);

          assert.deepEqual(launch.mock.calls[0].arguments, ['test-udid', 'com.example.app', args, env]);
          assert.equal(driver._connectedVmServiceUrl, `ws://127.0.0.1:${port}/ws`);
          assert.equal(socketOf(driver)?.isolateId, 'isolates/1');
        } finally {
          logmon.stop();
          socketOf(driver)?.close();
          await server.close();
        }
      },
    );
  });
});
