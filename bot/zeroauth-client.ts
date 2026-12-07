import type { Guild } from 'discord.js';
import { getBotConfig, redactSensitiveText } from './config';
import { directDb } from './direct-db';
import {
  getGuildRoleConfig,
  loadGuildSettings,
} from './guild-settings';
import { globalRateLimiter } from './rate-limiter';
import type {
  ActorGuildContext,
  BotStatusResponse,
  ClaimBotAttachRequest,
  ClaimBotAttachResponse,
  ConfirmOtpDmRequest,
  ConfirmOtpDmResponse,
  FetchExpiringLicensesRequest,
  FetchExpiringLicensesResponse,
  FetchPendingOtpsResponse,
  GetLoaderRequest,
  GetLoaderResponse,
  GuildFailoverStatusResponse,
  LinkDiscordRequest,
  LinkDiscordResponse,
  LookupKeyRequest,
  LookupKeyResponse,
  MintKeyRequest,
  MintKeyResponse,
  ReportMainGuildDeletedResponse,
  ResetHwidRequest,
  ResetHwidResponse,
  RevokeKeyRequest,
  RevokeKeyResponse,
  SyncGuildRequest,
  SyncGuildResponse,
  UnlinkGuildRequest,
  UnlinkGuildResponse,
  ZeroAuthApiErrorPayload,
  ZeroAuthErrorCode,
} from './types';

export class ZeroAuthApiError extends Error {
  public readonly status: number;
  public readonly code: ZeroAuthErrorCode;
  public readonly retryAfterMinutes?: number;
  public readonly retryAfterHours?: number;
  public readonly getKeyUrl?: string;

  constructor(params: {
    message: string;
    status: number;
    code: ZeroAuthErrorCode;
    retryAfterMinutes?: number;
    retryAfterHours?: number;
    getKeyUrl?: string;
  }) {
    super(params.message);
    this.name = 'ZeroAuthApiError';
    this.status = params.status;
    this.code = params.code;
    this.retryAfterMinutes = params.retryAfterMinutes;
    this.retryAfterHours = params.retryAfterHours;
    this.getKeyUrl = params.getKeyUrl;
  }
}

const CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;

export class ZeroAuthClient {
  private statusCache = new Map<string, { data: BotStatusResponse; expiresAt: number }>();

  private resolveBearerKey(
    _usePlatformKey = false,
    _guildId?: string,
    _apiKeyOverride?: string,
  ): string {
    return (
      process.env.ZEROAUTH_API_KEY?.trim() ||
      getBotConfig().zeroAuthApiKey
    );
  }

  private buildHeaders(
    usePlatformKey = false,
    guildId?: string,
    apiKeyOverride?: string,
  ): { headers: Record<string, string>; bearer: string } {
    const { discordBotApiSecret } = getBotConfig();
    const bearer = this.resolveBearerKey(usePlatformKey, guildId, apiKeyOverride);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${bearer}`,
      'X-ZeroAuth-Key': bearer,
      'X-ZeroAuth-Api-Key': bearer,
      'X-API-Key': bearer,
      'Content-Type': 'application/json',
    };

    if (bearer.startsWith('za_live_')) {
      headers['X-ZeroAuth-Project-Key'] = bearer;
    }

    if (discordBotApiSecret) {
      headers['X-ZeroAuth-Bot-Secret'] = discordBotApiSecret;
      headers['X-Discord-Bot-Secret'] = discordBotApiSecret;
    }

    return { headers, bearer };
  }

  private get endpointUrl(): string {
    return getBotConfig().zeroAuthApiUrl;
  }

  private async request<TResponse>(
    method: 'GET' | 'POST',
    body?: Record<string, unknown>,
    scope: 'interactive' | 'worker' = 'interactive',
    usePlatformKey = false,
    guildId?: string,
    apiKeyOverride?: string,
  ): Promise<TResponse> {
    globalRateLimiter.acquireGatewaySlot(scope);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      if (!usePlatformKey && guildId && !apiKeyOverride) {
        await loadGuildSettings().catch(() => undefined);
      }
      const { headers, bearer } = this.buildHeaders(
        usePlatformKey,
        guildId,
        apiKeyOverride,
      );

      let requestBody = body;
      if (method === 'POST' && body) {
        const enriched: Record<string, unknown> = { ...body };
        if (bearer && enriched.apiKey === undefined) {
          enriched.apiKey = bearer;
        }
        if (
          !usePlatformKey &&
          bearer.startsWith('za_live_') &&
          enriched.projectKey === undefined
        ) {
          enriched.projectKey = bearer;
        }
        if (
          enriched.discordUserId === undefined &&
          typeof enriched.callerDiscordId === 'string'
        ) {
          enriched.discordUserId = enriched.callerDiscordId;
        }
        requestBody = enriched;
      }

      const response = await fetch(this.endpointUrl, {
        method,
        headers,
        body:
          method === 'POST' && requestBody
            ? JSON.stringify(requestBody)
            : undefined,
        redirect: 'error',
        signal: controller.signal,
      });

      const rawText = await response.text();
      let payload: (TResponse & ZeroAuthApiErrorPayload) | null = null;
      if (rawText) {
        try {
          payload = JSON.parse(rawText) as TResponse & ZeroAuthApiErrorPayload;
        } catch {
          payload = null;
        }
      }

      if (!response.ok || (payload && payload.ok === false)) {
        const actionName =
          typeof body?.action === 'string' ? body.action : 'status';
        const inferredCode = this.inferErrorCode(response.status, payload, actionName);

        if (
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404 ||
          inferredCode === 'ZA_INVALID_PROJECT_KEY'
        ) {
          if (usePlatformKey) {
            if (actionName === 'fetch_pending_otps') {
              return { ok: true, pendingOtps: [], pendingServerJoins: [] } as unknown as TResponse;
            }
            if (
              actionName === 'confirm_otp_dm' ||
              actionName === 'sync_guild' ||
              actionName === 'unlink_guild' ||
              actionName === 'report_main_guild_deleted'
            ) {
              return { ok: true, message: 'Deferred via platform fallback' } as unknown as TResponse;
            }
          }

          if (directDb.isConfigured()) {
            try {
              const dbResult = await directDb.executeAction(
                actionName,
                requestBody || body || {},
                bearer,
              );
              if (dbResult) {
                return dbResult as TResponse;
              }
            } catch {
              // Fall through
            }
          }
        }
        const retryHours =
          typeof payload?.retryAfterHours === 'number'
            ? payload.retryAfterHours
            : undefined;
        const retryMinutes =
          typeof payload?.retryAfterMinutes === 'number'
            ? payload.retryAfterMinutes
            : typeof retryHours === 'number'
              ? Math.ceil(retryHours * 60)
              : undefined;
        const message = redactSensitiveText(
          payload?.message ||
            payload?.error ||
            `ZeroAuth API returned HTTP ${response.status}.`,
        );

        if (response.status === 429 && inferredCode === 'ZA_RATE_LIMITED') {
          const retryHeader = response.headers.get('retry-after');
          const parsedHeader = retryHeader ? Number.parseInt(retryHeader, 10) : NaN;
          const backoffSeconds = !Number.isNaN(parsedHeader)
            ? parsedHeader
            : typeof retryMinutes === 'number'
              ? retryMinutes * 60
              : 15;
          globalRateLimiter.recordUpstreamBackoff(backoffSeconds);
        }

        throw new ZeroAuthApiError({
          message,
          status: response.status,
          code: inferredCode,
          retryAfterMinutes: retryMinutes,
          retryAfterHours: retryHours,
          getKeyUrl: payload?.getKeyUrl,
        });
      }

      if (!payload) {
        throw new ZeroAuthApiError({
          message: 'Received an empty or invalid response from ZeroAuth API.',
          status: response.status,
          code: 'ZA_INVALID_RESPONSE',
        });
      }

      return payload;
    } catch (error) {
      if (!(error instanceof ZeroAuthApiError) && directDb.isConfigured()) {
        const actionName = typeof body?.action === 'string' ? body.action : 'status';
        const bearer = this.resolveBearerKey(usePlatformKey, guildId, apiKeyOverride);
        try {
          const dbResult = await directDb.executeAction(
            actionName,
            body || {},
            bearer,
          );
          if (dbResult) {
            return dbResult as TResponse;
          }
        } catch {
          // Fall through
        }
      }

      if (error instanceof ZeroAuthApiError) {
        throw error;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw new ZeroAuthApiError({
          message: 'ZeroAuth API request timed out. Please try again in a moment.',
          status: 504,
          code: 'ZA_TIMEOUT',
        });
      }
      throw new ZeroAuthApiError({
        message: 'Unable to reach the ZeroAuth API right now.',
        status: 503,
        code: 'ZA_NETWORK_ERROR',
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private inferErrorCode(
    status: number,
    payload:
      | (ZeroAuthApiErrorPayload & {
          errorCode?: ZeroAuthErrorCode;
          alreadyRegistered?: boolean;
          alreadyConnected?: boolean;
          alreadyLinked?: boolean;
        })
      | null,
    action?: string,
  ): ZeroAuthErrorCode {
    if (payload?.errorCode) {
      return payload.errorCode;
    }
    if (payload?.code) {
      return payload.code;
    }
    if (payload?.error && payload.error.startsWith('ZA_')) {
      return payload.error;
    }

    if (
      payload?.alreadyRegistered ||
      payload?.alreadyConnected ||
      payload?.alreadyLinked
    ) {
      return 'ZA_DISCORD_ALREADY_REGISTERED';
    }

    const msg = `${payload?.message || ''} ${payload?.error || ''}`.toLowerCase();
    if (
      /already\s*(registered|connected|linked|bound)/i.test(msg) &&
      (action === 'claim_bot_attach' || /discord|account|user/i.test(msg))
    ) {
      return 'ZA_DISCORD_ALREADY_REGISTERED';
    }

    if (status === 401 || status === 403) {
      return 'ZA_INVALID_PROJECT_KEY';
    }
    if (status === 409) {
      if (action === 'claim_bot_attach') {
        return 'ZA_DISCORD_ALREADY_REGISTERED';
      }
      return 'ZA_KEY_ALREADY_LINKED';
    }
    if (status === 429) {
      if (
        typeof payload?.retryAfterMinutes === 'number' ||
        typeof payload?.retryAfterHours === 'number'
      ) {
        return 'ZA_HWID_COOLDOWN';
      }
      return 'ZA_RATE_LIMITED';
    }
    return 'ZA_API_ERROR';
  }

  public async getStatus(
    forceRefresh = false,
    context?: ActorGuildContext,
    apiKeyOverride?: string,
  ): Promise<BotStatusResponse> {
    const now = Date.now();
    const cacheKey = apiKeyOverride ? `override_${apiKeyOverride}` : (context?.guildId || '__default__');
    const cached = this.statusCache.get(cacheKey);
    if (!apiKeyOverride && !forceRefresh && cached && cached.expiresAt > now) {
      return cached.data;
    }

    const data = context
      ? await this.request<BotStatusResponse>(
          'POST',
          {
            action: 'status',
            ...context,
          },
          'interactive',
          false,
          context.guildId,
          apiKeyOverride,
        )
      : await this.request<BotStatusResponse>(
          'POST',
          {
            action: 'status',
          },
          'interactive',
          false,
          undefined,
          apiKeyOverride,
        ).catch(async (err) => {
          if (
            !apiKeyOverride &&
            err instanceof ZeroAuthApiError &&
            (err.status === 400 || err.status === 404 || err.status === 405)
          ) {
            return this.request<BotStatusResponse>('GET');
          }
          throw err;
        });

    if (!apiKeyOverride) {
      this.statusCache.set(cacheKey, {
        data,
        expiresAt: now + CACHE_TTL_MS,
      });
    }
    return data;
  }

  public async getPanelInfo(
    forceRefresh = false,
    context?: ActorGuildContext,
  ): Promise<BotStatusResponse> {
    const now = Date.now();
    const cacheKey = context?.guildId || '__default__';
    const cached = this.statusCache.get(cacheKey);
    if (!forceRefresh && cached && cached.expiresAt > now) {
      return cached.data;
    }

    try {
      const data = await this.request<BotStatusResponse>(
        'POST',
        {
          action: 'panel_info',
          ...(context ?? {}),
        },
        'interactive',
        false,
        context?.guildId,
      );
      this.statusCache.set(cacheKey, {
        data,
        expiresAt: now + CACHE_TTL_MS,
      });
      return data;
    } catch (error) {
      if (
        error instanceof ZeroAuthApiError &&
        (error.status === 400 || error.status === 404 || error.status === 405)
      ) {
        return this.getStatus(forceRefresh, context);
      }
      throw error;
    }
  }

  public invalidateStatusCache(guildId?: string): void {
    if (guildId) {
      this.statusCache.delete(guildId);
      return;
    }
    this.statusCache.clear();
  }

  public async linkDiscord(params: {
    licenseKey: string;
    discordUserId: string;
    discordUsername?: string;
    context?: ActorGuildContext;
  }): Promise<LinkDiscordResponse> {
    const payload: LinkDiscordRequest = {
      action: 'link_discord',
      licenseKey: params.licenseKey,
      discordUserId: params.discordUserId,
      ...(params.discordUsername ? { discordUsername: params.discordUsername } : {}),
      ...(params.context ?? {}),
    };
    const res = await this.request<LinkDiscordResponse>(
      'POST',
      { ...payload },
      'interactive',
      false,
      params.context?.guildId,
    );
    this.invalidateStatusCache(params.context?.guildId);
    return res;
  }

  public async getLoader(params: {
    discordUserId: string;
    scriptId?: string;
    context?: ActorGuildContext;
  }): Promise<GetLoaderResponse> {
    const payload: GetLoaderRequest = {
      action: 'get_loader',
      discordUserId: params.discordUserId,
      ...(params.scriptId ? { scriptId: params.scriptId } : {}),
      ...(params.context ?? {}),
    };
    return this.request<GetLoaderResponse>(
      'POST',
      { ...payload },
      'interactive',
      false,
      params.context?.guildId,
    );
  }

  public async resetHwid(params: {
    discordUserId?: string;
    licenseKey?: string;
    bypassCooldown: boolean;
    context?: ActorGuildContext;
  }): Promise<ResetHwidResponse> {
    const payload: ResetHwidRequest = {
      action: 'reset_hwid',
      ...(params.discordUserId ? { discordUserId: params.discordUserId } : {}),
      ...(params.licenseKey ? { licenseKey: params.licenseKey } : {}),
      bypassCooldown: params.bypassCooldown,
      ...(params.context ?? {}),
    };
    return this.request<ResetHwidResponse>(
      'POST',
      { ...payload },
      'interactive',
      false,
      params.context?.guildId,
    );
  }

  public async lookupKey(
    params: {
      discordUserId?: string;
      licenseKey?: string;
      context?: ActorGuildContext;
    },
    scope: 'interactive' | 'worker' = 'interactive',
  ): Promise<LookupKeyResponse> {
    const payload: LookupKeyRequest = {
      action: 'lookup_key',
      ...(params.discordUserId ? { discordUserId: params.discordUserId } : {}),
      ...(params.licenseKey ? { licenseKey: params.licenseKey } : {}),
      ...(params.context ?? {}),
    };
    return this.request<LookupKeyResponse>(
      'POST',
      { ...payload },
      scope,
      false,
      params.context?.guildId,
    );
  }

  public async mintKey(
    params: Omit<MintKeyRequest, 'action' | keyof ActorGuildContext> & {
      context?: ActorGuildContext;
    },
  ): Promise<MintKeyResponse> {
    const payload: MintKeyRequest = {
      action: 'mint_key',
      count: params.count,
      amount: params.amount ?? params.count,
      type: params.type,
      maxDevices: params.maxDevices,
      prefix: params.prefix,
      ...(params.type !== 'permanent' && typeof params.durationHours === 'number'
        ? {
            durationHours: params.durationHours,
            hours: params.durationHours,
          }
        : {}),
      ...(params.type !== 'permanent' && typeof params.durationDays === 'number'
        ? { durationDays: params.durationDays }
        : {}),
      ...(params.discordUserId ? { discordUserId: params.discordUserId } : {}),
      ...(params.context ?? {}),
    };
    const res = await this.request<MintKeyResponse>(
      'POST',
      { ...payload },
      'interactive',
      false,
      params.context?.guildId,
    );
    this.invalidateStatusCache(params.context?.guildId);
    return res;
  }

  public async revokeKey(
    licenseKey: string,
    context?: ActorGuildContext,
  ): Promise<RevokeKeyResponse> {
    const payload: RevokeKeyRequest = {
      action: 'revoke_key',
      licenseKey,
      ...(context ?? {}),
    };
    const res = await this.request<RevokeKeyResponse>(
      'POST',
      { ...payload },
      'interactive',
      false,
      context?.guildId,
    );
    this.invalidateStatusCache(context?.guildId);
    return res;
  }

  public async fetchPendingOtps(limit = 20): Promise<FetchPendingOtpsResponse> {
    return this.request<FetchPendingOtpsResponse>(
      'POST',
      {
        action: 'fetch_pending_otps',
        limit,
      },
      'worker',
      true,
    );
  }

  public async confirmOtpDm(
    params: Omit<ConfirmOtpDmRequest, 'action'>,
  ): Promise<ConfirmOtpDmResponse> {
    const payload: ConfirmOtpDmRequest = {
      action: 'confirm_otp_dm',
      ...(params.requestId ? { requestId: params.requestId } : {}),
      ...(params.taskId ? { taskId: params.taskId } : {}),
      ...(params.discordUserId ? { discordUserId: params.discordUserId } : {}),
      success: params.success,
      ...(params.errorCode ? { errorCode: params.errorCode } : {}),
      ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
    };
    return this.request<ConfirmOtpDmResponse>('POST', { ...payload }, 'worker', true);
  }

  public async claimBotAttach(params: {
    pairCode: string;
    discordUserId: string;
    discordUsername?: string;
    displayName?: string;
  }): Promise<ClaimBotAttachResponse> {
    const payload: ClaimBotAttachRequest = {
      action: 'claim_bot_attach',
      pairCode: params.pairCode,
      discordUserId: params.discordUserId,
      ...(params.discordUsername ? { discordUsername: params.discordUsername } : {}),
      ...(params.displayName ? { displayName: params.displayName } : {}),
    };
    return this.request<ClaimBotAttachResponse>(
      'POST',
      { ...payload },
      'interactive',
      true,
    );
  }

  public async reportMainGuildDeleted(
    reason = 'Main server deleted or bot removed',
  ): Promise<ReportMainGuildDeletedResponse> {
    return this.request<ReportMainGuildDeletedResponse>(
      'POST',
      {
        action: 'report_main_guild_deleted',
        reason,
      },
      'worker',
      true,
    );
  }

  public async fetchExpiringLicenses(
    withinHours = 48,
    limit = 100,
  ): Promise<FetchExpiringLicensesResponse> {
    const payload: FetchExpiringLicensesRequest = {
      action: 'fetch_expiring_licenses',
      withinHours,
      limit,
    };
    return this.request<FetchExpiringLicensesResponse>(
      'POST',
      { ...payload },
      'worker',
      true,
    );
  }

  public async getGuildFailoverStatus(
    forceProbe = true,
    context?: ActorGuildContext,
  ): Promise<GuildFailoverStatusResponse> {
    return this.request<GuildFailoverStatusResponse>(
      'POST',
      {
        action: 'guild_failover_status',
        forceProbe,
        ...(context ?? {}),
      },
      'interactive',
      true,
    );
  }

  public async syncGuild(
    guild: Guild,
    _apiKeyOverride?: string,
  ): Promise<SyncGuildResponse> {
    const roleCfg = getGuildRoleConfig(guild.id);
    const iconUrl = guild.iconURL({ size: 128 });
    const payload: Record<string, unknown> = {
      action: 'sync_guild',
      guildId: guild.id,
      guildName: guild.name,
      ...(guild.icon ? { guildIconHash: guild.icon } : {}),
      ...(iconUrl ? { guildIconUrl: iconUrl } : {}),
      ownerDiscordUserId: guild.ownerId,
      actorDiscordId: guild.ownerId,
      memberCount: guild.memberCount ?? 0,
      ...(roleCfg.buyerRoleId ? { buyerRoleId: roleCfg.buyerRoleId } : {}),
      ...(roleCfg.panelChannelId ? { panelChannelId: roleCfg.panelChannelId } : {}),
      botPresent: true,
    };

    try {
      return await this.request<SyncGuildResponse>(
        'POST',
        payload,
        'interactive',
        true,
        guild.id,
      );
    } catch (error) {
      if (error instanceof ZeroAuthApiError && error.status === 404) {
        return {
          ok: true,
          synced: false,
          message: 'Server is not linked to a ZeroAuth project yet',
        } as unknown as SyncGuildResponse;
      }
      throw error;
    }
  }

  public async unlinkGuild(guildId: string): Promise<UnlinkGuildResponse> {
    const payload: UnlinkGuildRequest = {
      action: 'unlink_guild',
      guildId,
    };
    try {
      return await this.request<UnlinkGuildResponse>(
        'POST',
        { ...payload },
        'interactive',
        true,
        guildId,
      );
    } catch (error) {
      if (error instanceof ZeroAuthApiError && error.status === 404) {
        return { ok: true, unlinked: false } as unknown as UnlinkGuildResponse;
      }
      throw error;
    }
  }
}

export const zeroAuthClient = new ZeroAuthClient();
