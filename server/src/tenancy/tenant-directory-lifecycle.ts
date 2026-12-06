import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ValkeyTenantDirectory } from 'src/tenancy/tenant-directory.js';

/** PixelUnion: a shared API does not start without its tenant directory, and closes it on the way out. */
@Injectable()
export class TenantDirectoryLifecycle implements OnModuleInit, OnModuleDestroy {
  constructor(private directory: ValkeyTenantDirectory) {}

  onModuleInit() {
    return this.directory.start();
  }

  onModuleDestroy() {
    return this.directory.close();
  }
}
