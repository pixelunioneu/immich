/**
PixelUnion: state that a single-tenant process keeps once, and a shared API must keep per
tenant.

Services hold maps, caches and locks as plain fields. In a shared process one such field
would be read and written by every tenant: a cache hit could come from another tenant, a
lock of one tenant would hold up the others. `perTenant(factory)` gives the field one
instance per tenant and sends every use to the instance of the tenant in context. Without a
tenant in context it throws, like everything else in shared mode.

Outside shared mode it returns `factory()` itself, so nothing changes there.
*/
import { isSharedApi, sharedApiSettings } from 'src/tenancy/shared-mode.js';
import { currentTenant } from 'src/tenancy/tenant-context.js';

export interface PerTenantOptions {
  /** Used in the error when there is no tenant in context. */
  what?: string;
  /**
  Decide on every use whether the process is shared, instead of once when created. For state
  at module level, which can be created before the settings are known.
  */
  lazy?: boolean;
  /** Most tenants to keep an instance for; the least recently used one goes first. */
  max?: number;
}

class TenantInstances<T> {
  private instances = new Map<string, T>();

  constructor(
    private factory: () => T,
    private options: PerTenantOptions,
  ) {}

  current(): T {
    const { name } = currentTenant(this.options.what ?? 'per-tenant state');
    let instance = this.instances.get(name);
    if (instance === undefined) {
      instance = this.factory();
    } else {
      this.instances.delete(name);
    }
    // A Map keeps insertion order, so re-inserting makes this tenant the most recently used.
    this.instances.set(name, instance);

    const max = this.options.max ?? sharedApiSettings().maxActiveTenants;
    while (this.instances.size > max) {
      const oldest = this.instances.keys().next().value as string;
      this.instances.delete(oldest);
    }
    return instance;
  }
}

export const perTenant = <T extends object>(factory: () => T, options: PerTenantOptions = {}): T => {
  if (!options.lazy && !isSharedApi()) {
    return factory();
  }

  const instances = new TenantInstances(factory, options);
  let single: T | undefined;
  const target = (): T => {
    if (isSharedApi()) {
      return instances.current();
    }
    single ??= factory();
    return single;
  };

  return new Proxy({} as T, {
    get: (_proxy, property) => {
      const instance = target();
      const value = Reflect.get(instance, property, instance);
      // Methods run on the real instance, so classes with private fields keep working.
      return typeof value === 'function' ? value.bind(instance) : value;
    },
    set: (_proxy, property, value) => {
      const instance = target();
      return Reflect.set(instance, property, value, instance);
    },
    has: (_proxy, property) => Reflect.has(target(), property),
    deleteProperty: (_proxy, property) => Reflect.deleteProperty(target(), property),
    ownKeys: () => Reflect.ownKeys(target()),
    getOwnPropertyDescriptor: (_proxy, property) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(target(), property);
      // A proxy may only report a property as non-configurable if its own target has it.
      return descriptor ? { ...descriptor, configurable: true } : undefined;
    },
  });
};
