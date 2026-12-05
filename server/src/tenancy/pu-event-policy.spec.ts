import { Reflector } from '@nestjs/core';
import type { EventConfig } from 'src/decorators.js';
import { ImmichWorker, MetadataKey } from 'src/enum.js';
import { services } from 'src/services/index.js';
import {
  SHARED_API_HANDLER_POLICY,
  SHARED_API_REFUSED_EVENTS,
  applySharedApiEventPolicy,
  assertSharedApiEventAllowed,
} from 'src/tenancy/event-policy.js';

vi.setConfig({ testTimeout: 30_000 });

/** Every event handler the API worker would register, found the way EventRepository finds them. */
const apiHandlers = () => {
  const reflector = new Reflector();
  const items: { event: string; label: string; server: boolean }[] = [];
  for (const Service of services) {
    const prototype = Service.prototype as object;
    for (const property of Object.getOwnPropertyNames(prototype)) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
      if (!descriptor || descriptor.get || descriptor.set || typeof descriptor.value !== 'function') {
        continue;
      }
      const event = reflector.get<EventConfig>(MetadataKey.EventConfig, descriptor.value);
      if (!event) {
        continue;
      }
      const workers = event.workers ?? Object.values(ImmichWorker);
      if (workers.includes(ImmichWorker.Api)) {
        items.push({ event: event.name, label: `${Service.name}.${property}`, server: event.server ?? false });
      }
    }
  }
  return items;
};

describe('shared API event policy', () => {
  const handlers = apiHandlers();

  it('finds the handlers', () => {
    expect(handlers.length).toBeGreaterThan(40);
  });

  // When this fails after an upstream merge: a new boot task exists. Decide who does its work
  // on a shared API and add it to src/tenancy/event-policy.ts. Do not make it `run` by default.
  it('classifies every boot and shutdown handler of the API worker', () => {
    expect(() => applySharedApiEventPolicy(handlers)).not.toThrow();
  });

  it('has no policy for a handler that no longer exists', () => {
    const existing = new Set(handlers.map(({ event, label }) => `${event}: ${label}`));
    for (const [event, policy] of Object.entries(SHARED_API_HANDLER_POLICY)) {
      for (const label of Object.keys(policy)) {
        expect(existing, `${event}: ${label}`).toContain(`${event}: ${label}`);
      }
    }
  });

  it('names an owner for every skipped handler', () => {
    for (const policy of Object.values(SHARED_API_HANDLER_POLICY)) {
      for (const { owner } of Object.values(policy)) {
        expect(owner.length).toBeGreaterThan(10);
      }
    }
  });

  it('runs no boot handler that touches a tenant', () => {
    const kept = applySharedApiEventPolicy(handlers)
      .filter(({ event }) => event === 'AppBootstrap' || event === 'ConfigInit')
      .map(({ event, label }) => `${event}: ${label}`);
    expect(kept.toSorted()).toEqual([
      'AppBootstrap: QueueService.onBootstrap',
      'ConfigInit: SystemConfigService.onConfigInit',
    ]);
  });

  it('registers no handler for a refused event', () => {
    const kept = applySharedApiEventPolicy(handlers);
    for (const event of Object.keys(SHARED_API_REFUSED_EVENTS)) {
      expect(handlers.some((item) => item.event === event)).toBe(true);
      expect(kept.some((item) => item.event === event)).toBe(false);
    }
  });

  it('refuses to emit an event that would restart or reconfigure the process', () => {
    for (const event of ['AppRestart', 'ConfigUpdate', 'LibraryCreate', 'LibraryUpdate', 'LibraryDelete']) {
      expect(() => assertSharedApiEventAllowed(event)).toThrow(/refused on a shared API/);
    }
    expect(() => assertSharedApiEventAllowed('AssetCreate')).not.toThrow();
  });

  // The only handler that exits the process. It listens to AppRestart, which must stay refused.
  it('keeps the handler that exits the process out', () => {
    const exits = handlers.filter(({ label }) => label === 'MaintenanceService.onRestart');
    expect(exits).toEqual([{ event: 'AppRestart', label: 'MaintenanceService.onRestart', server: true }]);
    expect(applySharedApiEventPolicy(handlers).some(({ label }) => label === 'MaintenanceService.onRestart')).toBe(
      false,
    );
  });

  it('stops at start-up on an unclassified boot handler', () => {
    expect(() => applySharedApiEventPolicy([{ event: 'AppBootstrap', label: 'NewService.onBootstrap' }])).toThrow(
      /NewService.onBootstrap/,
    );
  });

  it('leaves ordinary events alone', () => {
    const items = [{ event: 'AssetCreate', label: 'UserService.onAssetCreate' }];
    expect(applySharedApiEventPolicy(items)).toEqual(items);
  });
});
