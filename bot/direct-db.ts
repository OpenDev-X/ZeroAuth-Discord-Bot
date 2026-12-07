import crypto from 'node:crypto';
import { redactSensitiveText } from './config';

export function computeApiKeyHash(rawApiKey: string): string {
  const trimmed = rawApiKey.trim();
  return crypto.createHash('sha256').update(trimmed).digest('hex');
}

export class DirectDbAdapter {
  private static instance: DirectDbAdapter | null = null;
  private pgPool: any = null;
  private pgInitialized = false;

  public static getInstance(): DirectDbAdapter {
    if (!DirectDbAdapter.instance) {
      DirectDbAdapter.instance = new DirectDbAdapter();
    }
    return DirectDbAdapter.instance;
  }

  private async getPgClient(): Promise<any> {
    if (this.pgInitialized) {
      return this.pgPool;
    }
    this.pgInitialized = true;
    const databaseUrl = process.env.DATABASE_URL?.trim();
    if (!databaseUrl) {
      return null;
    }
    try {
      const pgModule = await import('pg').catch(() => null);
      if (pgModule) {
        const Pool = pgModule.default?.Pool || pgModule.Pool;
        if (Pool) {
          this.pgPool = new Pool({ connectionString: databaseUrl });
        }
      }
    } catch {
      this.pgPool = null;
    }
    return this.pgPool;
  }

  public isConfigured(): boolean {
    const hasD1 = Boolean(
      process.env.CF_ACCOUNT_ID?.trim() &&
        process.env.CF_D1_DATABASE_ID?.trim() &&
        process.env.CF_API_TOKEN?.trim(),
    );
    const hasPg = Boolean(process.env.DATABASE_URL?.trim());
    return hasD1 || hasPg;
  }

  public async query(sql: string, params: any[] = []): Promise<any[]> {
    const cfAccountId = process.env.CF_ACCOUNT_ID?.trim();
    const cfD1DatabaseId = process.env.CF_D1_DATABASE_ID?.trim();
    const cfApiToken = process.env.CF_API_TOKEN?.trim();

    if (cfAccountId && cfD1DatabaseId && cfApiToken) {
      try {
        const url = `https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/d1/database/${cfD1DatabaseId}/query`;
        let d1Sql = sql;
        if (sql.includes('$')) {
          d1Sql = sql.replace(/\$\d+/g, () => '?');
        }

        const response = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfApiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            sql: d1Sql,
            params: params ?? [],
          }),
        });

        if (response.ok) {
          const payload = (await response.json().catch(() => null)) as {
            success?: boolean;
            result?: Array<{ results?: any[] }>;
          };
          if (payload?.success && Array.isArray(payload.result) && payload.result[0]?.results) {
            return payload.result[0].results;
          }
        }
      } catch {
        // Fall through
      }
    }

    const pool = await this.getPgClient();
    if (pool) {
      try {
        let pgSql = sql;
        if (sql.includes('?')) {
          let paramIdx = 1;
          pgSql = sql.replace(/\?/g, () => `$${paramIdx++}`);
        }
        const res = await pool.query(pgSql, params);
        return res.rows ?? [];
      } catch {
        // Fall through
      }
    }

    return [];
  }

  private async resolveProject(
    bearer: string,
    body: Record<string, unknown>,
  ): Promise<{ valid: boolean; project?: any; error?: string }> {
    if (!this.isConfigured()) {
      return { valid: false, error: 'Direct database fallback not configured' };
    }

    const guildId = typeof body.guildId === 'string' ? body.guildId.trim() : '';
    const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
    const ownerDiscordId =
      typeof body.ownerDiscordUserId === 'string'
        ? body.ownerDiscordUserId.trim()
        : typeof body.guildOwnerId === 'string'
          ? body.guildOwnerId.trim()
          : '';

    try {
      let project: any = null;

      if (projectId) {
        const rows = await this.query(
          'SELECT * FROM zeroauth_projects WHERE id = ? LIMIT 1',
          [projectId],
        );
        project = rows[0] ?? null;
      }

      if (!project && guildId) {
        const guildRows = await this.query(
          'SELECT project_id FROM zeroauth_discord_guilds WHERE guild_id = ? LIMIT 1',
          [guildId],
        ).catch(() => []);
        const linkedProjectId = guildRows[0]?.project_id;
        if (linkedProjectId) {
          const projRows = await this.query(
            'SELECT * FROM zeroauth_projects WHERE id = ? LIMIT 1',
            [linkedProjectId],
          );
          project = projRows[0] ?? null;
        }
      }

      if (!project && ownerDiscordId) {
        const rows = await this.query(
          'SELECT * FROM zeroauth_projects WHERE owner_discord_user_id = ? LIMIT 1',
          [ownerDiscordId],
        ).catch(() => []);
        project = rows[0] ?? null;
      }

      if (!project && bearer?.trim()) {
        const apiKeyHash = computeApiKeyHash(bearer.trim());
        const rows = await this.query(
          'SELECT * FROM zeroauth_projects WHERE api_key_hash = ? LIMIT 1',
          [apiKeyHash],
        );
        project = rows[0] ?? null;
      }

      if (!project) {
        return { valid: false, error: 'Linked ZeroAuth project not found' };
      }

      const isActive =
        project.is_active === 1 ||
        project.is_active === true ||
        project.isActive === 1 ||
        project.isActive === true;
      if (!isActive) {
        return { valid: false, error: 'Project is inactive' };
      }

      return { valid: true, project };
    } catch (err) {
      const msg = redactSensitiveText(err instanceof Error ? err.message : 'Database query error');
      return { valid: false, error: msg };
    }
  }

  public async executeAction(action: string, body: Record<string, unknown>, bearer: string): Promise<any> {
    if (!this.isConfigured()) {
      return null;
    }

    const verified = await this.resolveProject(bearer, body);
    if (!verified.valid || !verified.project) {
      return null;
    }
    const project = verified.project;
    const projectId = project.id;

    switch (action) {
      case 'status':
      case 'panel_info': {
        const keys = await this.query(
          "SELECT COUNT(*) as total, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active FROM zeroauth_keys WHERE project_id = ?",
          [projectId],
        ).catch(() => [{ total: 0, active: 0 }]);

        const hwids = await this.query(
          "SELECT COUNT(*) as bound FROM zeroauth_hwids h JOIN zeroauth_keys k ON h.key_id = k.id WHERE k.project_id = ? AND h.status = 'bound'",
          [projectId],
        ).catch(() => [{ bound: 0 }]);

        const scripts = await this.query(
          'SELECT id, name, slug, is_active FROM zeroauth_scripts WHERE project_id = ?',
          [projectId],
        ).catch(() => []);

        return {
          ok: true,
          project: {
            id: projectId,
            name: project.name || 'ZeroAuth Script Hub',
            slug: project.slug || 'zeroauth-hub',
            keyMode: project.key_mode || project.keyMode || 'Timed',
            hwidResetCooldownHours: project.hwid_reset_cooldown_hours ?? project.hwidResetCooldownHours ?? 24,
          },
          panel: {
            keyMode: project.key_mode || 'Timed',
            hwidResetCooldownHours: project.hwid_reset_cooldown_hours ?? 24,
            description: project.description || 'Activate your license key or fetch your personalized Roblox loadstring.',
          },
          metrics: {
            totalKeys: Number(keys[0]?.total ?? 0),
            activeKeys: Number(keys[0]?.active ?? 0),
            boundDevices: Number(hwids[0]?.bound ?? 0),
            activeScripts: scripts.filter((s: any) => s.is_active !== 0 && s.is_active !== false).length,
          },
          scripts: scripts.map((s: any) => ({
            id: s.id,
            name: s.name,
            slug: s.slug,
            active: s.is_active !== 0 && s.is_active !== false,
          })),
          activeScripts: scripts
            .filter((s: any) => s.is_active !== 0 && s.is_active !== false)
            .map((s: any) => ({ id: s.id, name: s.name, slug: s.slug, active: true })),
        };
      }

      case 'lookup_key': {
        const discordUserId = typeof body.discordUserId === 'string' ? body.discordUserId : undefined;
        const licenseKey = typeof body.licenseKey === 'string' ? body.licenseKey.toUpperCase() : undefined;

        let rows: any[] = [];
        if (licenseKey) {
          rows = await this.query(
            'SELECT * FROM zeroauth_keys WHERE project_id = ? AND UPPER(key_code) = ? LIMIT 1',
            [projectId, licenseKey],
          ).catch(() => []);
        } else if (discordUserId) {
          rows = await this.query(
            'SELECT k.* FROM zeroauth_keys k JOIN zeroauth_discord_links d ON k.project_id = d.project_id AND k.key_code = d.key_code WHERE d.project_id = ? AND d.discord_user_id = ? LIMIT 1',
            [projectId, discordUserId],
          ).catch(() => []);
        }

        if (rows.length === 0) {
          return {
            ok: true,
            found: false,
            message: 'No matching license key found.',
          };
        }

        const keyRow = rows[0];
        const hwids = await this.query(
          "SELECT hwid, status, bound_at FROM zeroauth_hwids WHERE key_id = ? AND status = 'bound'",
          [keyRow.id],
        ).catch(() => []);

        return {
          ok: true,
          found: true,
          key: {
            ...keyRow,
            boundDevices: hwids,
          },
        };
      }

      default:
        return null;
    }
  }
}

export const directDb = DirectDbAdapter.getInstance();
