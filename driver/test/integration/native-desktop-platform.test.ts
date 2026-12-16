import assert from 'node:assert/strict';
import {it} from 'node:test';

import {NativeDesktopPlatform} from '../../lib/platforms/native-desktop.js';
import type {VmTransport} from '../../lib/vm/vm-transport.js';
import {FakeVmService, noopLog, tcpPort} from '../server.js';

const host = {log: noopLog, isFeatureEnabled: () => false};
const start = (caps: Record<string, unknown>) => new NativeDesktopPlatform().start(host as never, caps);

it('connects, and disposes the socket when it stops', async () => {
  const server = new FakeVmService({host: '127.0.0.1', port: 0});
  await new Promise<void>((resolve) => server.on('listening', resolve));
  server.register('getVM', () => ({isolates: [{name: 'main', id: 'isolates/1'}]}));
  server.register('getIsolate', () => ({extensionRPCs: ['ext.flutter.driver']}));
  const url = `ws://127.0.0.1:${tcpPort(server.wss)}/ws`;
  try {
    const {session} = await start({platformName: 'Mac', observatoryWsUri: url});
    const socket = (session.transport as VmTransport).socket;
    assert.equal(socket?.isolateId, 'isolates/1');
    assert.equal(session.vmServiceUrl, url);
    assert.equal(session.native, null);
    assert.ok(socket?.isConnected);

    await session.stop();

    assert.equal(socket?.isConnected, false);
  } finally {
    for (const client of server.wss.clients) {
      client.terminate();
    }
    await server.close();
  }
});
