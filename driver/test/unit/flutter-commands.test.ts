import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';

import {assertNotVisible, assertTappable, assertVisible, type FinderInput} from '../../lib/commands/assertions.js';
import {
  driverShouldDoProxyCmd,
  FLUTTER_CONTEXT_NAME,
  getContexts,
  getCurrentContext,
  NATIVE_CONTEXT_NAME,
  setContext,
} from '../../lib/commands/context.js';
import {clear, click, getText, setValue} from '../../lib/commands/element.js';
import {execute} from '../../lib/commands/execute.js';
import {
  longTap as executeLongTap,
  scroll,
  scrollIntoView,
  scrollUntilTapable,
  scrollUntilVisible,
} from '../../lib/commands/execute/scroll.js';
import {executeElementCommand} from '../../lib/commands/flutter-driver.js';
import {getScreenshot} from '../../lib/commands/screen.js';
import {FlutterDriver} from '../../lib/driver.js';
import {FlutterCommandTimeoutError} from '../../lib/vm/errors.js';
import {asHost, browserTransport, noopLog, vmTransport, recordElementCommands} from '../server.js';

describe('Flutter commands', () => {
  describe('element commands', () => {
    const finder = 'item';
    const response = {tree: 'render tree', status: 'ok', id: 42};
    const cases: [command: string, args: unknown[], expectedCall: unknown[], expectedResult?: unknown][] = [
      ['checkHealth', [], ['get_health'], 'ok'],
      ['getRenderTree', [], ['get_render_tree'], 'render tree'],
      ['getSemanticsId', [finder], ['get_semantics_id', finder], 42],
      ['getOffset', [finder, {offsetType: 'center'}], ['get_offset', finder, {offsetType: 'center'}]],
      ['waitForCondition', ['myCondition'], ['waitForCondition', '', {conditionName: 'myCondition'}]],
      ['waitForFirstFrame', [], ['waitForCondition', '', {conditionName: 'FirstFrameRasterizedCondition'}]],
      ['longTap', [finder, {}], ['scroll', finder, {dx: 0, dy: 0, duration: 1000000, frequency: 60}]],
      [
        'scroll',
        [finder, {dx: -5, dy: 10, durationMilliseconds: 25}],
        ['scroll', finder, {dx: -5, dy: 10, duration: 25000, frequency: 60}, undefined],
      ],
      [
        'scrollIntoView',
        [finder, {alignment: 0.5, timeout: 250}],
        ['scrollIntoView', finder, {alignment: 0.5, timeout: 250}, undefined],
      ],
    ];
    for (const [command, args, expectedCall, expectedResult = response] of cases) {
      it(`${command} calls ${expectedCall[0]}`, async () => {
        const {driver, calls} = recordElementCommands(response);
        assert.equal(await execute.call(asHost(driver), `flutter:${command}`, args), expectedResult);
        assert.deepEqual(calls, [expectedCall]);
      });
    }

    it('longTap uses the default duration and frequency when options are omitted', async () => {
      const {driver, calls} = recordElementCommands(response);
      assert.equal(await execute.call(asHost(driver), 'flutter:longTap', [finder]), response);
      assert.deepEqual(calls, [['scroll', finder, {dx: 0, dy: 0, duration: 1_000_000, frequency: 60}]]);
    });

    for (const [label, args, timeout] of [
      ['defaults to 1000 ms', [finder], 1000],
      ['honors a zero timeout', [finder, {timeout: 0}], 0],
    ] as const) {
      it(`clickElement ${label}`, async () => {
        const {driver, calls} = recordElementCommands(response);
        assert.equal(await execute.call(asHost(driver), 'flutter:clickElement', [...args]), response);
        assert.deepEqual(calls, [['tap', finder, {timeout}]]);
      });
    }

    for (const [command, diagnosticsType] of [
      ['getRenderObjectDiagnostics', 'renderObject'],
      ['getWidgetDiagnostics', 'widget'],
    ]) {
      it(`${command} applies defaults and honors explicit options`, async () => {
        const {driver, calls} = recordElementCommands(response);
        for (const args of [[finder], [finder, {includeProperties: false, subtreeDepth: 2}]]) {
          assert.equal(await execute.call(asHost(driver), `flutter:${command}`, args), response);
        }
        assert.deepEqual(calls, [
          ['get_diagnostics_tree', finder, {diagnosticsType, includeProperties: true, subtreeDepth: 0}],
          ['get_diagnostics_tree', finder, {diagnosticsType, includeProperties: false, subtreeDepth: 2}],
        ]);
      });
    }

    for (const command of ['waitFor', 'waitForAbsent', 'waitForTappable']) {
      it(`${command} returns the finder and validates the optional timeout`, async () => {
        const {driver, calls} = recordElementCommands(response);
        for (const args of [[finder], [finder, 0]]) {
          assert.equal(await execute.call(asHost(driver), `flutter:${command}`, args), finder);
        }
        await assert.rejects(
          execute.call(asHost(driver), `flutter:${command}`, [finder, 'slow']),
          errors.InvalidArgumentError,
        );
        assert.deepEqual(calls, [
          [command, finder, {}, undefined],
          [command, finder, {timeout: 0}, undefined],
        ]);
      });
    }

    it('checkCondition returns true on success, false on TimeoutError, and rethrows other errors', async () => {
      const {driver, calls} = recordElementCommands(response);
      for (const [condition, args] of [
        ['waitFor', [finder]],
        ['waitForAbsent', [finder, 0]],
        ['waitForTappable', [finder, 500]],
      ] as const) {
        assert.equal(await execute.call(asHost(driver), 'flutter:checkCondition', [condition, ...args]), true);
      }
      assert.deepEqual(calls, [
        ['waitFor', finder, {timeout: 5000}, undefined],
        ['waitForAbsent', finder, {timeout: 0}, undefined],
        ['waitForTappable', finder, {timeout: 500}, undefined],
      ]);

      const timeoutDriver = {
        _executeElementCommand: async () => {
          throw new FlutterCommandTimeoutError('Timeout while executing waitFor: timed out');
        },
      };
      for (const condition of ['waitFor', 'waitForAbsent', 'waitForTappable']) {
        assert.equal(
          await execute.call(asHost(timeoutDriver), 'flutter:checkCondition', [condition, finder, 100]),
          false,
        );
      }

      for (const err of [
        new errors.TimeoutError('Flutter web driver extension unavailable'),
        new Error('Uncaught extension error'),
      ]) {
        const failingDriver = {
          _executeElementCommand: async () => {
            throw err;
          },
        };
        await assert.rejects(
          execute.call(asHost(failingDriver), 'flutter:checkCondition', ['waitFor', finder, 100]),
          err,
        );
      }

      for (const invalid of [undefined, 'unknown', 'toString', 42]) {
        await assert.rejects(
          execute.call(asHost(driver), 'flutter:checkCondition', [invalid, finder, 100]),
          errors.InvalidArgumentError,
        );
      }
      await assert.rejects(
        execute.call(asHost(driver), 'flutter:checkCondition', ['waitFor', finder, 'slow']),
        errors.InvalidArgumentError,
      );
    });
    for (const [command, wait, options] of [
      ['assertVisible', 'waitFor', {visible: true}],
      ['assertNotVisible', 'waitForAbsent', {}],
      ['assertTappable', 'waitForTappable', {}],
    ] as const) {
      it(`${command} forwards the finder and timeout and preserves the cause of a failure`, async (t) => {
        const cause = new Error('finder timed out');
        const dispatch = t.mock.fn(async (..._args: unknown[]) => {
          throw cause;
        });
        await assert.rejects(
          execute.call(asHost({_executeElementCommand: dispatch}), `flutter:${command}`, [finder, 200]),
          {
            cause,
          },
        );
        assert.deepEqual(dispatch.mock.calls[0].arguments, [wait, finder, {timeout: 200, ...options}]);
      });
    }
  });

  describe('Flutter transport commands', () => {
    const drag = {startX: '1', startY: '2', endX: '3', endY: '4', duration: '50'};
    const cases: [command: string, args: unknown[], payload: object][] = [
      ['setTextEntryEmulation', [false], {command: 'set_text_entry_emulation', enabled: false}],
      ['enterText', ['hello'], {command: 'enter_text', text: 'hello'}],
      ['requestData', ['status'], {command: 'request_data', message: 'status'}],
      ['setFrameSync', [false, 25], {command: 'set_frame_sync', enabled: false, timeout: 25}],
      ['dragAndDropWithCommandExtension', [drag], {command: 'dragAndDropWithCommandExtension', ...drag}],
      ['getTextWithCommandExtension', [{findBy: 'key'}], {command: 'getTextWithCommandExtension', findBy: 'key'}],
    ];
    for (const [command, args, payload] of cases) {
      for (const transport of ['Dart VM', 'Chromium']) {
        it(`${command} sends the expected payload over ${transport} and returns its response`, async (t) => {
          const result = {response: 'received'};
          const send = t.mock.fn(async (_payload: unknown) => result);
          const driver =
            transport === 'Chromium'
              ? {_transport: browserTransport({execute: send})}
              : {_transport: vmTransport({executeSocketCommand: send})};
          assert.equal(await execute.call(asHost(driver), `flutter:${command}`, args), result);
          assert.deepEqual(
            send.mock.calls.map(({arguments: [request]}) => request),
            [payload],
          );
        });
      }
    }
  });

  describe('VM service commands', () => {
    it('getVMServiceUrl returns the current URL or null when disconnected', async () => {
      for (const connectedVmServiceUrl of [null, 'ws://localhost:9876/ws']) {
        assert.equal(
          await execute.call(asHost({_connectedVmServiceUrl: connectedVmServiceUrl}), 'flutter:getVMServiceUrl', []),
          connectedVmServiceUrl,
        );
      }
    });

    it('getVMInfo returns the VM response', async () => {
      const vm = {type: 'VM', isolates: []};
      assert.equal(
        await execute.call(
          asHost({_transport: vmTransport(), _executeGetVMCommand: async () => vm}),
          'flutter:getVMInfo',
          [],
        ),
        vm,
      );
    });

    it('getIsolate uses the requested or current isolate and setIsolateId updates the current isolate', async (t) => {
      const getIsolate = t.mock.fn(async (id: string) => ({id}));
      const socket = {isolateId: 'first', getIsolate};
      const driver = {_transport: vmTransport(socket), _executeGetIsolateCommand: getIsolate};
      assert.deepEqual(await execute.call(asHost(driver), 'flutter:getIsolate', ['other']), {id: 'other'});
      assert.deepEqual(await execute.call(asHost(driver), 'flutter:getIsolate', []), {id: 'first'});
      assert.deepEqual(await execute.call(asHost(driver), 'flutter:setIsolateId', ['second']), {id: 'second'});
      assert.equal(socket.isolateId, 'second');
    });

    it('forceGC collects the active isolate and rejects an unsuccessful response', async (t) => {
      let type = 'Success';
      const call = t.mock.fn(async (..._args: unknown[]) => ({type}));
      const driver = {_transport: vmTransport({isolateId: 'current', call})};
      await execute.call(asHost(driver), 'flutter:forceGC', []);
      assert.deepEqual(call.mock.calls[0].arguments, ['_collectAllGarbage', {isolateId: 'current'}]);
      type = 'Error';
      await assert.rejects(execute.call(asHost(driver), 'flutter:forceGC', []), /Could not forceGC/);
    });

    it('clears the timeline with a single public Dart VM Service call', async (t) => {
      const call = t.mock.fn(async (_method: string) => ({type: 'Success'}));
      await execute.call(asHost({_transport: vmTransport({call})}), 'flutter:clearTimeline', []);
      assert.deepEqual(
        call.mock.calls.map((entry) => entry.arguments),
        [['clearVMTimeline']],
      );
    });

    it('clearTimeline rejects an unsuccessful VM response', async () => {
      await assert.rejects(
        execute.call(
          asHost({_transport: vmTransport({call: async () => ({type: 'Error'})})}),
          'flutter:clearTimeline',
          [],
        ),
        /Could not clear timeline/,
      );
    });
  });

  it('reports unsupported operations for unknown commands and unrecognized prefixes', async () => {
    for (const command of ['flutter:missingCommand', 'checkHealth']) {
      await assert.rejects(execute.call(asHost({}), command, []), {
        constructor: errors.UnsupportedOperationError,
        error: 'unsupported operation',
        message: `Command not supported: "${command}"`,
      });
    }
  });

  describe('desktop Chromium dispatch', () => {
    it('uses the shared render tree handler', async () => {
      const {driver, calls} = recordElementCommands({tree: 'render tree'});
      assert.equal(
        await execute.call(asHost({...driver, _transport: browserTransport({})}), 'flutter:getRenderTree', []),
        'render tree',
      );
      assert.deepEqual(calls, [['get_render_tree']]);
    });

    for (const command of [
      'launchApp',
      'connectObservatoryWsUrl',
      'getVMInfo',
      'setIsolateId',
      'getIsolate',
      'clearTimeline',
    ]) {
      it(`rejects ${command} on Chromium`, async () => {
        await assert.rejects(
          execute.call(asHost({_transport: browserTransport({})}), `flutter:${command}`, []),
          errors.UnsupportedOperationError,
        );
      });
    }
  });

  describe('customCommandExtension', () => {
    it('dispatches the selected extension with its arguments and returns its response', async () => {
      const sent: unknown[] = [];
      const driver = {
        log: {debug() {}},
        _executeElementCommand: executeElementCommand,
        _transport: vmTransport({
          async executeSocketCommand(payload: unknown) {
            sent.push(payload);
            return {isError: false, response: {value: 'ready'}};
          },
        }),
      };
      const command = 'readStatus';
      const result = await execute.call(asHost(driver), 'flutter:customCommandExtension', [
        {command, args: {widget: 'submit', command: 'other'}},
      ]);
      assert.deepEqual(result, {value: 'ready'});
      await execute.call(asHost(driver), 'flutter:customCommandExtension', [{command}]);
      assert.deepEqual(sent, [{command, widget: 'submit'}, {command}]);
    });

    it('propagates errors reported by the extension', async () => {
      const driver = {
        log: {debug() {}},
        _executeElementCommand: executeElementCommand,
        _transport: vmTransport({
          executeSocketCommand: async () => ({isError: true, response: 'Unknown command readStatus'}),
        }),
      };
      await assert.rejects(
        execute.call(asHost(driver), 'flutter:customCommandExtension', [{command: 'readStatus'}]),
        /Unknown command readStatus/,
      );
    });

    it('rejects invalid command names and argument maps before dispatch', async () => {
      for (const params of [
        undefined,
        {},
        {command: ' '},
        {command: 'readStatus', args: []},
        {command: 'readStatus', args: null},
      ]) {
        await assert.rejects(
          execute.call(asHost({}), 'flutter:customCommandExtension', [params]),
          errors.InvalidArgumentError,
        );
      }
    });
  });
  for (const [wait, scrollUntil] of [
    ['waitFor', 'scrollUntilVisible'],
    ['waitForTappable', 'scrollUntilTapable'],
  ] as const) {
    const options = {item: 'target', alignment: 0.5, dxScroll: 0, dyScroll: -60, durationMilliseconds: 50};

    it(`${scrollUntil} rejects invalid gesture options before waiting for the target`, async () => {
      const calls: string[] = [];
      const driver = {
        _transport: vmTransport(),
        _executeElementCommand: async (cmd: string) => calls.push(cmd),
      };
      for (const invalid of [
        {dyScroll: 0},
        {frequency: 'fast'},
        {durationMilliseconds: '50'},
        {waitTimeoutMilliseconds: 2_147_483_648},
      ]) {
        await assert.rejects(
          execute.call(asHost(driver), `flutter:${scrollUntil}`, ['list', {...options, ...invalid}]),
          errors.InvalidArgumentError,
        );
      }
      assert.deepEqual(calls, []);
    });

    it(`${scrollUntil} gives the native desktop finder time to settle before dragging`, async () => {
      const calls: string[] = [];
      const driver = {
        _transport: vmTransport(null, 'desktop'),
        _executeElementCommand: async (cmd: string) => {
          calls.push(cmd);
          if (cmd === wait) {
            await delay(10);
          }
        },
      };
      await execute.call(asHost(driver), `flutter:${scrollUntil}`, ['list', options]);
      assert.deepEqual(calls, [wait, 'scrollIntoView']);
    });

    it(`${scrollUntil} rechecks a native desktop finder after a drag`, async () => {
      const calls: string[] = [];
      const driver = {
        _transport: vmTransport(null, 'desktop'),
        _executeElementCommand: async (cmd: string) => {
          calls.push(cmd);
          if (calls.length === 1) {
            throw new errors.TimeoutError('Finder is not ready');
          }
        },
      };
      await execute.call(asHost(driver), `flutter:${scrollUntil}`, ['list', options]);
      assert.deepEqual(calls, [wait, 'scroll', wait, 'scrollIntoView']);
    });

    it(`${scrollUntil} skips a gesture longer than the remaining timeout`, async () => {
      const calls: string[] = [];
      const driver = {
        _transport: vmTransport(),
        _executeElementCommand: async (cmd: string) => {
          calls.push(cmd);
          await delay(cmd === 'scroll' ? 140 : 70);
        },
      };
      await assert.rejects(
        execute.call(asHost(driver), `flutter:${scrollUntil}`, ['list', {...options, waitTimeoutMilliseconds: 20}]),
        errors.TimeoutError,
      );
      assert.deepEqual(calls, [wait]);
    });

    it(`${scrollUntil} applies the remaining budget to alignment even if the VM stops replying`, async () => {
      const calls: {cmd: string; timeout?: number}[] = [];
      const driver = {
        _transport: vmTransport(),
        _executeElementCommand: async (cmd: string, _finder: string, args: {timeout?: number}) => {
          calls.push({cmd, timeout: args.timeout});
          await delay(cmd === 'scrollIntoView' ? 180 : 10);
        },
      };
      await assert.rejects(
        execute.call(asHost(driver), `flutter:${scrollUntil}`, ['list', {...options, waitTimeoutMilliseconds: 100}]),
        errors.TimeoutError,
      );
      const alignment = calls.find((c) => c.cmd === 'scrollIntoView');
      assert.ok(typeof alignment?.timeout === 'number' && alignment.timeout > 0 && alignment.timeout < 100);
      assert.ok(
        calls.some((c) => c.cmd === 'scroll' && typeof c.timeout === 'number' && c.timeout > 0 && c.timeout <= 100),
      );
    });

    it(`${scrollUntil} leaves the Flutter calls unbounded when the timeout is omitted`, async () => {
      const driver = {
        _transport: vmTransport(),
        _executeElementCommand: async (_cmd: string, _finder: string, args: object) => {
          assert.ok(!Object.hasOwn(args, 'timeout'));
          await delay(1);
        },
      };
      await execute.call(asHost(driver), `flutter:${scrollUntil}`, ['list', options]);
    });
  }

  it('builds the finder of an assertion from its key', async (t) => {
    const driver = new FlutterDriver({}, false);
    const dispatch = t.mock.method(driver, '_executeElementCommand', async () => ({}));
    await execute.call(driver, 'flutter:assertVisible', [{key: 'example'}]);

    const [command, finder, options] = dispatch.mock.calls[0].arguments;
    assert.ok(finder);
    assert.equal(command, 'waitFor');
    assert.deepEqual(JSON.parse(Buffer.from(finder, 'base64url').toString()), {
      finderType: 'ByValueKey',
      keyValueString: 'example',
      keyValueType: 'String',
    });
    assert.deepEqual(options, {timeout: 5000, visible: true});
  });

  describe('additional execute command mappings', () => {
    const finder = 'finder-b64';

    it('maps getLayerTree with optional timeout', async () => {
      const {driver, calls} = recordElementCommands({tree: 'layer-tree'});
      assert.equal(await execute.call(asHost(driver), 'flutter:getLayerTree', []), 'layer-tree');
      assert.equal(await execute.call(asHost(driver), 'flutter:getLayerTree', [1500]), 'layer-tree');
      assert.deepEqual(calls, [
        ['get_layer_tree', '', {timeout: undefined}],
        ['get_layer_tree', '', {timeout: 1500}],
      ]);
    });

    for (const [command, offsetType] of [
      ['getBottomLeft', 'bottomLeft'],
      ['getBottomRight', 'bottomRight'],
      ['getCenter', 'center'],
      ['getTopLeft', 'topLeft'],
      ['getTopRight', 'topRight'],
    ] as const) {
      it(`maps ${command} to get_offset (${offsetType})`, async () => {
        const point = {dx: 12, dy: 34};
        const {driver, calls} = recordElementCommands(point);
        assert.deepEqual(await execute.call(asHost(driver), `flutter:${command}`, [finder]), point);
        assert.deepEqual(calls, [['get_offset', finder, {offsetType}]]);
      });
    }

    it('setSemantics validates boolean input and returns changedState', async () => {
      const {driver, calls} = recordElementCommands({changedState: true});
      assert.equal(await execute.call(asHost(driver), 'flutter:setSemantics', [true, 500]), true);
      assert.equal(await execute.call(asHost(driver), 'flutter:setSemantics', [false]), true);
      assert.deepEqual(calls, [
        ['set_semantics', '', {enabled: true, timeout: 500}],
        ['set_semantics', '', {enabled: false, timeout: undefined}],
      ]);

      for (const invalid of [undefined, null, 'true', 1, {}]) {
        await assert.rejects(
          execute.call(asHost(driver), 'flutter:setSemantics', [invalid]),
          errors.InvalidArgumentError,
        );
      }
      assert.equal(calls.length, 2);
    });

    it('waitUntilNoTransientCallbacks forwards optional timeout', async () => {
      const {driver, calls} = recordElementCommands({ok: true});
      await execute.call(asHost(driver), 'flutter:waitUntilNoTransientCallbacks', []);
      await execute.call(asHost(driver), 'flutter:waitUntilNoTransientCallbacks', [2500]);
      assert.deepEqual(calls, [
        ['waitForCondition', '', {conditionName: 'NoTransientCallbacksCondition', timeout: undefined}],
        ['waitForCondition', '', {conditionName: 'NoTransientCallbacksCondition', timeout: 2500}],
      ]);
    });

    it('dispatches forceGC and clipboard execute commands on desktop Chromium', async (t) => {
      const collectGarbage = t.mock.fn(async () => {});
      const clipboard = t.mock.fn(async (..._args: unknown[]) => 'Y2xpcA==');
      const driver = {_transport: browserTransport({collectGarbage, clipboard})};

      await execute.call(asHost(driver), 'flutter:forceGC', []);
      assert.equal(collectGarbage.mock.callCount(), 1);

      assert.equal(await execute.call(asHost(driver), 'flutter:getClipboard', ['plaintext']), 'Y2xpcA==');
      assert.equal(await execute.call(asHost(driver), 'flutter:setClipboard', ['aGVsbG8=', 'plaintext']), 'Y2xpcA==');
      assert.deepEqual(
        clipboard.mock.calls.map((c) => c.arguments),
        [['plaintext'], ['plaintext', 'aGVsbG8=']],
      );

      await assert.rejects(
        execute.call(asHost(driver), 'flutter:setClipboard', [123, 'plaintext']),
        errors.InvalidArgumentError,
      );
    });
  });

  describe('scroll and assertion helpers', () => {
    const encodeFinder = (payload: Record<string, unknown>) =>
      Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const finder = encodeFinder({finderType: 'ByValueKey', keyValueString: 'list', keyValueType: 'String'});
    const item = encodeFinder({finderType: 'ByText', text: 'Target'});

    it('scroll validates numeric args, rejects zero delta, and forwards explicit timeout/frequency', async () => {
      const {driver, calls} = recordElementCommands({ok: true});
      await scroll(
        driver as unknown as FlutterDriver,
        finder,
        {dx: 0, dy: -120, durationMilliseconds: 40, frequency: 30},
        500,
      );
      assert.deepEqual(calls, [
        ['scroll', finder, {dx: 0, dy: -120, duration: 40_000, frequency: 30, timeout: 500}, 500],
      ]);

      const invalidCases: Array<Parameters<typeof scroll>[2]> = [
        {dx: 0, dy: 0, durationMilliseconds: 10},
        {dx: '10' as unknown as number, dy: 0, durationMilliseconds: 10},
        {dx: 0, dy: '10' as unknown as number, durationMilliseconds: 10},
        {dx: 10, dy: 0, durationMilliseconds: '10' as unknown as number},
        {dx: 10, dy: 0, durationMilliseconds: 10, frequency: '60' as unknown as number},
      ];
      for (const opts of invalidCases) {
        await assert.rejects(scroll(driver as unknown as FlutterDriver, finder, opts), errors.InvalidArgumentError);
      }
      assert.equal(calls.length, 1);
    });

    it('longTap applies defaults and validates numeric options', async () => {
      const {driver, calls} = recordElementCommands({});
      await executeLongTap(driver as unknown as FlutterDriver, finder, {durationMilliseconds: 250, frequency: 45});
      assert.deepEqual(calls, [['scroll', finder, {dx: 0, dy: 0, duration: 250_000, frequency: 45}]]);

      await assert.rejects(
        executeLongTap(driver as unknown as FlutterDriver, finder, {
          durationMilliseconds: '250' as unknown as number,
        }),
        errors.InvalidArgumentError,
      );
      await assert.rejects(
        executeLongTap(driver as unknown as FlutterDriver, finder, {
          durationMilliseconds: 250,
          frequency: '30' as unknown as number,
        }),
        errors.InvalidArgumentError,
      );
    });

    it('scrollIntoView defaults alignment to 0, omits undefined timeout, and validates types', async () => {
      const {driver, calls} = recordElementCommands({});
      await scrollIntoView(driver as unknown as FlutterDriver, finder, {} as {alignment: number});
      await scrollIntoView(driver as unknown as FlutterDriver, finder, {alignment: 0.25, timeout: 300}, 300);
      assert.deepEqual(calls, [
        ['scrollIntoView', finder, {alignment: 0}, undefined],
        ['scrollIntoView', finder, {alignment: 0.25, timeout: 300}, 300],
      ]);

      await assert.rejects(
        scrollIntoView(driver as unknown as FlutterDriver, finder, {alignment: 'top' as unknown as number}),
        errors.InvalidArgumentError,
      );
      await assert.rejects(
        scrollIntoView(driver as unknown as FlutterDriver, finder, {
          alignment: 0,
          timeout: '100' as unknown as number,
        }),
        errors.InvalidArgumentError,
      );
    });

    it('scrollUntilVisible retries transient gesture errors until the finder resolves', async () => {
      let resolveTarget!: () => void;
      let scrollAttempts = 0;
      const cmds: string[] = [];
      const driver = {
        _transport: vmTransport(),
        async _executeElementCommand(cmd: string) {
          cmds.push(cmd);
          if (cmd === 'waitFor') {
            return await new Promise<void>((resolve) => {
              resolveTarget = resolve;
            });
          }
          if (cmd === 'scroll') {
            scrollAttempts += 1;
            if (scrollAttempts === 1) {
              throw new Error('transient scroll failure');
            }
            resolveTarget();
            return {};
          }
          return {aligned: true};
        },
      } as unknown as FlutterDriver;

      const result = await scrollUntilVisible(driver, finder, {
        item,
        alignment: 0.5,
        dyScroll: -80,
        durationMilliseconds: 10,
        waitTimeoutMilliseconds: 1000,
      });
      assert.deepEqual(result, {aligned: true});
      assert.equal(scrollAttempts, 2);
      assert.equal(cmds[0], 'waitFor');
      assert.equal(cmds.at(-1), 'scrollIntoView');
    });

    it('scrollUntilTapable aligns the target and validates gesture options and viewport dimensions on desktop Chromium', async (t) => {
      const elementCalls: unknown[][] = [];
      const desktopChromium = {
        viewportSize: t.mock.fn(async () => [400, 800] as [number, number]),
        execute: t.mock.fn(async (payload: Record<string, unknown>) => {
          assert.equal(payload.command, 'waitForTappable');
          assert.equal(payload.finderType, 'ByText');
          return {isError: false, response: {}};
        }),
      };
      const driver = {
        _transport: browserTransport(desktopChromium),
        async _executeElementCommand(cmd: string, el: string, args: unknown) {
          elementCalls.push([cmd, el, args]);
          if (cmd === 'get_offset') {
            return {dx: 200, dy: 400};
          }
          return {done: true};
        },
      } as unknown as FlutterDriver;

      const res = await scrollUntilTapable(driver, finder, {
        item,
        alignment: 0.2,
        dyScroll: -100,
        durationMilliseconds: 100,
        frequency: 60,
        waitTimeoutMilliseconds: 5000,
      });
      assert.deepEqual(res, {done: true});
      assert.equal(elementCalls.length, 2);
      assert.equal(elementCalls[0][0], 'get_offset');
      assert.equal(elementCalls[1][0], 'scrollIntoView');
      assert.equal(elementCalls[1][1], item);
      assert.equal((elementCalls[1][2] as {alignment: number}).alignment, 0.2);

      await assert.rejects(
        scrollUntilTapable(driver, finder, {item, dyScroll: -50, durationMilliseconds: -1}),
        errors.InvalidArgumentError,
      );
      await assert.rejects(
        scrollUntilTapable(driver, finder, {item, dyScroll: -50, frequency: 0}),
        errors.InvalidArgumentError,
      );

      desktopChromium.viewportSize.mock.mockImplementationOnce(async () => null as unknown as [number, number]);
      await assert.rejects(scrollUntilTapable(driver, finder, {item, dyScroll: -50}), /viewport dimensions/);
    });

    it('assertion helpers serialize object FinderInput variants and reject invalid inputs', async () => {
      const {driver, calls} = recordElementCommands({});
      const flutterDriver = driver as unknown as FlutterDriver;
      const rawFinder = {finderType: 'ByType', type: 'ElevatedButton'} as unknown as FinderInput;

      await assertVisible(flutterDriver, {getRawFinder: () => rawFinder as never}, 200);
      await assertNotVisible(flutterDriver, rawFinder, 300);
      await assertTappable(flutterDriver, {text: 'Submit'}, 500);
      await assertTappable(flutterDriver, {label: 'Help tooltip'}, 600);

      assert.equal(calls.length, 4);
      assert.deepEqual(JSON.parse(Buffer.from(calls[0][1] as string, 'base64url').toString()), rawFinder);
      assert.deepEqual(JSON.parse(Buffer.from(calls[1][1] as string, 'base64url').toString()), rawFinder);
      assert.deepEqual(JSON.parse(Buffer.from(calls[2][1] as string, 'base64url').toString()), {
        finderType: 'ByText',
        text: 'Submit',
      });
      assert.deepEqual(JSON.parse(Buffer.from(calls[3][1] as string, 'base64url').toString()), {
        finderType: 'ByTooltipMessage',
        text: 'Help tooltip',
      });

      for (const invalid of [null, undefined, 42, {}, {unknown: 'x'}]) {
        await assert.rejects(assertVisible(flutterDriver, invalid as never, 100), errors.InvalidArgumentError);
      }
    });
  });

  describe('element clicks', () => {
    for (const transport of ['VM', 'Chromium']) {
      it(`sends tap for encoded finders and W3C references over ${transport}`, async (t) => {
        const send = t.mock.fn(async (_args: unknown) => ({isError: false, response: 'ok'}));
        const driver = {
          log: noopLog,
          _executeElementCommand: executeElementCommand,
          ...(transport === 'Chromium'
            ? {_transport: browserTransport({execute: send})}
            : {_transport: vmTransport({executeSocketCommand: send})}),
        };
        const finder = {finderType: 'ByText', text: 'Next'};
        const encoded = Buffer.from(JSON.stringify(finder)).toString('base64url');
        assert.equal(await click.call(asHost(driver), encoded), 'ok');
        assert.equal(
          await execute.call(asHost(driver), 'flutter:clickElement', [{[util.W3C_WEB_ELEMENT_IDENTIFIER]: encoded}]),
          'ok',
        );
        assert.deepEqual(
          send.mock.calls.map(({arguments: args}) => args[0]),
          [
            {...finder, command: 'tap'},
            {...finder, command: 'tap', timeout: 1000},
          ],
        );
      });
    }

    it('rejects JSONWP and malformed element references before dispatch', async () => {
      const driver = {_executeElementCommand: executeElementCommand};
      for (const ref of [{ELEMENT: 'e30='}, {[util.W3C_WEB_ELEMENT_IDENTIFIER]: 123}]) {
        await assert.rejects(execute.call(asHost(driver), 'flutter:clickElement', [ref]), errors.InvalidArgumentError);
      }
    });
  });

  describe('context switching and proxy routing', () => {
    it('getCurrentContext and getContexts combine native contexts with FLUTTER', async () => {
      const withoutProxy = {
        _currentContext: FLUTTER_CONTEXT_NAME,
        _proxydriver: null,
      } as unknown as FlutterDriver;
      assert.equal(await getCurrentContext.call(withoutProxy), FLUTTER_CONTEXT_NAME);
      assert.deepEqual(await getContexts.call(withoutProxy), [FLUTTER_CONTEXT_NAME]);

      const withProxy = {
        _currentContext: NATIVE_CONTEXT_NAME,
        _proxydriver: {
          getContexts: async () => [NATIVE_CONTEXT_NAME, 'WEBVIEW_1'],
        },
      } as unknown as FlutterDriver;
      assert.equal(await getCurrentContext.call(withProxy), NATIVE_CONTEXT_NAME);
      assert.deepEqual(await getContexts.call(withProxy), [NATIVE_CONTEXT_NAME, 'WEBVIEW_1', FLUTTER_CONTEXT_NAME]);
    });

    it('setContext switches downstream context, manages proxyWebViewActive, and rejects non-FLUTTER on Chromium', async () => {
      const downstreamCalls: string[] = [];
      const driver = {
        log: noopLog,
        _currentContext: FLUTTER_CONTEXT_NAME,
        _proxyWebViewActive: false,
        _proxydriver: {
          async setContext(ctx: string) {
            downstreamCalls.push(ctx);
          },
        },
      } as unknown as FlutterDriver;

      await setContext.call(driver, 'WEBVIEW_1');
      assert.equal(await getCurrentContext.call(driver), 'WEBVIEW_1');
      assert.equal(driver._proxyWebViewActive, true);

      await setContext.call(driver, FLUTTER_CONTEXT_NAME);
      assert.equal(await getCurrentContext.call(driver), FLUTTER_CONTEXT_NAME);
      assert.equal(driver._proxyWebViewActive, false);

      await setContext.call(driver, NATIVE_CONTEXT_NAME);
      assert.equal(await getCurrentContext.call(driver), NATIVE_CONTEXT_NAME);
      assert.equal(driver._proxyWebViewActive, false);

      assert.deepEqual(downstreamCalls, ['WEBVIEW_1', NATIVE_CONTEXT_NAME, NATIVE_CONTEXT_NAME]);

      const desktopDriver = {
        log: noopLog,
        _currentContext: FLUTTER_CONTEXT_NAME,
        _proxyWebViewActive: false,
        _platformSession: {native: null},
        _proxydriver: null,
      } as unknown as FlutterDriver;
      await setContext.call(desktopDriver, FLUTTER_CONTEXT_NAME);
      assert.equal(await getCurrentContext.call(desktopDriver), FLUTTER_CONTEXT_NAME);
      await assert.rejects(setContext.call(desktopDriver, NATIVE_CONTEXT_NAME), errors.UnsupportedOperationError);
      await assert.rejects(setContext.call(desktopDriver, 'WEBVIEW_1'), errors.UnsupportedOperationError);
    });

    it('driverShouldDoProxyCmd only proxies non-context commands outside FLUTTER context', () => {
      const driver = {
        _currentContext: FLUTTER_CONTEXT_NAME,
        _proxydriver: null as unknown,
      } as unknown as FlutterDriver;

      assert.equal(driverShouldDoProxyCmd.call(driver, 'findElement'), false);

      driver._proxydriver = {} as FlutterDriver['_proxydriver'];
      assert.equal(driverShouldDoProxyCmd.call(driver, 'findElement'), false);

      (driver as unknown as {_currentContext: string})._currentContext = NATIVE_CONTEXT_NAME;
      assert.equal(driverShouldDoProxyCmd.call(driver, 'getCurrentContext'), false);
      assert.equal(driverShouldDoProxyCmd.call(driver, 'setContext'), false);
      assert.equal(driverShouldDoProxyCmd.call(driver, 'getContexts'), false);
      assert.equal(driverShouldDoProxyCmd.call(driver, 'findElement'), true);
    });
  });

  describe('element text and screenshot commands', () => {
    it('getText returns text, setValue clicks before entering text, and clear sends empty text', async () => {
      const events: unknown[][] = [];
      const driver = {
        async click(el: string) {
          events.push(['click', el]);
        },
        async _executeElementCommand(cmd: string, el: string, args?: unknown) {
          events.push(['exec', cmd, el, args]);
          if (cmd === 'get_text') {
            return {text: 'hello flutter'};
          }
          return {};
        },
        setValue,
      } as unknown as FlutterDriver;

      assert.equal(await getText.call(driver, 'el-text'), 'hello flutter');
      await setValue.call(driver, 'abc', 'el-input');
      await clear.call(driver, 'el-input');

      assert.deepEqual(events, [
        ['exec', 'get_text', 'el-text', undefined],
        ['click', 'el-input'],
        ['exec', 'enter_text', '', {text: 'abc'}],
        ['click', 'el-input'],
        ['exec', 'enter_text', '', {text: ''}],
      ]);
    });

    it('rejects array and numeric text inputs before clicking', async (t) => {
      const driver = {click: t.mock.fn()};
      for (const input of [['a', 'b'], 123] as unknown[]) {
        await assert.rejects(setValue.call(asHost(driver), input as string, 'el-input'), errors.InvalidArgumentError);
      }
      assert.equal(driver.click.mock.callCount(), 0);
    });

    it('getScreenshot routes to desktop Chromium or the Flutter driver screenshot command', async (t) => {
      const screenshot = t.mock.fn(async () => 'chrome-png-b64');
      const desktopDriver = {_transport: browserTransport({screenshot})} as unknown as FlutterDriver;
      assert.equal(await getScreenshot.call(desktopDriver), 'chrome-png-b64');
      assert.equal(screenshot.mock.callCount(), 1);

      const executeSocketCommand = t.mock.fn(async (args: {command: string}) => {
        assert.equal(args.command, 'screenshot');
        return {isError: false, response: {data: 'vm-png-b64'}};
      });
      const vmDriver = {log: noopLog, _transport: vmTransport({executeSocketCommand})} as unknown as FlutterDriver;
      assert.equal(await getScreenshot.call(vmDriver), 'vm-png-b64');
      assert.equal(executeSocketCommand.mock.callCount(), 1);
    });
  });
});
