import { Injectable } from '@nestjs/common';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { OAuthRepository } from 'src/repositories/oauth.repository.js';
import { PixelUnionSessionTokenRepository } from 'src/repositories/pixelunion-session-token.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { tenantSecrets } from 'src/tenancy/secrets/tenant-secrets.js';
import { isSharedApi } from 'src/tenancy/shared-mode.js';
import { currentTenant } from 'src/tenancy/tenant-context.js';
import { getConfig } from 'src/utils/config.js';

export type OidcTokenResult = { accessToken: string; reauth?: never } | { reauth: true; accessToken?: never };

type OidcTokenAuditEvent =
  | 'oidc_token_store'
  | 'oidc_token_refresh'
  | 'oidc_token_refresh_failed'
  | 'oidc_token_revoke'
  | 'oidc_token_revoke_failed';

/** Name of the per-tenant secret that holds the token encryption key on a shared API. */
export const TOKEN_ENCRYPTION_KEY_SECRET = 'token-encryption-key';

@Injectable()
export class PixelUnionAuthService {
  constructor(
    private tokenRepository: PixelUnionSessionTokenRepository,
    private cryptoRepository: CryptoRepository,
    private oauthRepository: OAuthRepository,
    private configRepository: ConfigRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PixelUnionAuthService.name);
  }

  private get configRepos() {
    return { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger };
  }

  private async getEncryptionKey(): Promise<Buffer> {
    // On a shared API the key is the tenant's own, from the secret store; there is no process-wide key.
    const hex = isSharedApi()
      ? await tenantSecrets().get(currentTenant('the token encryption key').name, TOKEN_ENCRYPTION_KEY_SECRET)
      : process.env.IMMICH_KEYCLOAK_TOKEN_ENCRYPTION_KEY;
    if (!hex || hex.length !== 64) {
      throw new Error('IMMICH_KEYCLOAK_TOKEN_ENCRYPTION_KEY must be a 64-char hex string (32 bytes)');
    }
    return Buffer.from(hex, 'hex');
  }

  private async decryptRefreshToken(encrypted: Buffer): Promise<string> {
    return this.cryptoRepository.decryptAesGcm(encrypted, await this.getEncryptionKey());
  }

  private audit(
    event: OidcTokenAuditEvent,
    userId: string,
    sessionId: string,
    details?: Record<string, unknown>,
  ): void {
    this.logger.log(event, { userId, sessionId, ...details });
  }

  async storeRefreshToken(sessionId: string, refreshToken: string, userId: string): Promise<void> {
    const encrypted = this.cryptoRepository.encryptAesGcm(refreshToken, await this.getEncryptionKey());
    await this.tokenRepository.upsert(sessionId, encrypted);
    this.audit('oidc_token_store', userId, sessionId);
  }

  async revokeStoredToken(sessionId: string | undefined, userId: string): Promise<void> {
    if (!sessionId) {
      return;
    }

    const row = await this.tokenRepository.get(sessionId);
    if (!row?.keycloakRefreshToken) {
      return;
    }

    const { oauth } = await getConfig(this.configRepos, { withCache: true });
    if (!oauth.enabled) {
      return;
    }

    try {
      const refreshToken = await this.decryptRefreshToken(row.keycloakRefreshToken);
      await this.oauthRepository.revokeToken(oauth, refreshToken);
      this.audit('oidc_token_revoke', userId, sessionId);
    } catch (error) {
      this.logger.warn(`Failed to revoke Keycloak token for session ${sessionId}: ${error}`);
      this.audit('oidc_token_revoke_failed', userId, sessionId);
    }
  }

  async getOidcToken(sessionId: string, userId: string): Promise<OidcTokenResult> {
    const row = await this.tokenRepository.get(sessionId);
    if (!row?.keycloakRefreshToken) {
      return { reauth: true };
    }

    const { oauth } = await getConfig(this.configRepos, { withCache: true });
    if (!oauth.enabled) {
      return { reauth: true };
    }

    let refreshToken: string;
    try {
      refreshToken = await this.decryptRefreshToken(row.keycloakRefreshToken);
    } catch {
      await this.tokenRepository.delete(sessionId);
      this.audit('oidc_token_refresh_failed', userId, sessionId, { reason: 'decrypt_failed' });
      return { reauth: true };
    }

    try {
      const { accessToken, newRefreshToken } = await this.oauthRepository.refreshAccessToken(oauth, refreshToken);

      if (newRefreshToken) {
        const encrypted = this.cryptoRepository.encryptAesGcm(newRefreshToken, await this.getEncryptionKey());
        await this.tokenRepository.upsert(sessionId, encrypted);
      }

      this.audit('oidc_token_refresh', userId, sessionId, { rotated: !!newRefreshToken });
      return { accessToken };
    } catch (error) {
      this.logger.warn(`Refresh token exchange failed for session ${sessionId}: ${error}`);
      await this.tokenRepository.delete(sessionId);
      this.audit('oidc_token_refresh_failed', userId, sessionId, { reason: 'refresh_exchange_failed' });
      return { reauth: true };
    }
  }
}
