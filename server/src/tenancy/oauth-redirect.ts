import { BadRequestException } from '@nestjs/common';
import type { Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: where an OAuth login on a shared API may send the browser back to.

The server puts the `redirectUri` of the caller into the authorization URL as it is, and what
stops a wrong one is the list of redirect URIs registered at the identity provider. On a shared
API a login of one tenant could name the host of another tenant, so the server holds it to the
host of the tenant that is asked: the one in the Host header, and no other. The mobile app's
own scheme stays valid, because that is where the app gets its answer on the device.
*/
const MOBILE_REDIRECT = /^app\.immich:\/+oauth-callback(?:[?#]|$)/;

export const assertOwnRedirectUri = (redirectUri: string, tenant: Tenant): void => {
  if (MOBILE_REDIRECT.test(redirectUri)) {
    return;
  }

  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    throw new BadRequestException('Invalid redirect URI');
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.hostname !== new URL(tenant.externalDomain).hostname
  ) {
    throw new BadRequestException('Invalid redirect URI');
  }
};
