import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { DevRevSyncConfig } from './devrev-sync.config';

export interface PathwayInfo {
  /** pathways.key: stable, part of the elp_pathway DevRev key. */
  key: string;
  name: string;
}

/**
 * The user service could not say what a pathway's key is. Retryable: it may
 * be down, or the pathway may be fixed later.
 */
export class PathwayKeyError extends Error {
  readonly retryable = true;
  constructor(
    readonly pathwayId: string,
    reason: string,
  ) {
    super(`pathway ${pathwayId}: no pathways.key (${reason})`);
    this.name = 'PathwayKeyError';
  }
}

/**
 * Turns course.params.pathwayId into the pathway's key and name. The
 * elp_pathway record is keyed by pathways.key (ELPP:{userId}:{key}), which
 * only the user service holds. Answers are cached for the life of the
 * process: keys never change.
 *
 * Looks in DEVREV_PATHWAY_KEY_MAP first, then calls
 * GET {USER_SERVICE_URL}/pathway/{id} with USER_SERVICE_ACCESS_TOKEN.
 */
@Injectable()
export class PathwayKeyResolver {
  private readonly logger = new Logger('DevRevSync');
  private readonly cache = new Map<string, PathwayInfo>();

  constructor(private readonly config: DevRevSyncConfig) {}

  async resolve(
    pathwayId: string,
    tenantId: string | null,
  ): Promise<PathwayInfo> {
    const mapped = this.config.pathwayKeyMap[pathwayId];
    if (mapped) return { key: mapped, name: mapped };

    const cached = this.cache.get(pathwayId);
    if (cached) return cached;

    if (!this.config.userServiceUrl) {
      throw new PathwayKeyError(pathwayId, 'USER_SERVICE_URL is not set');
    }

    let pathway: any;
    try {
      const response = await axios.get(
        `${this.config.userServiceUrl}/pathway/${encodeURIComponent(pathwayId)}`,
        {
          headers: {
            Accept: 'application/json',
            ...(this.config.userServiceToken
              ? { Authorization: `Bearer ${this.config.userServiceToken}` }
              : {}),
            ...(tenantId ? { tenantid: tenantId } : {}),
          },
          timeout: this.config.requestTimeoutMs,
        },
      );
      pathway = response.data?.result ?? response.data;
    } catch (error) {
      const status = (error as any)?.response?.status;
      throw new PathwayKeyError(
        pathwayId,
        `user service ${status ?? 'network error'}`,
      );
    }

    const key = typeof pathway?.key === 'string' ? pathway.key.trim() : '';
    if (!key) throw new PathwayKeyError(pathwayId, 'response has no key');

    const info = {
      key,
      name:
        typeof pathway?.name === 'string' && pathway.name.trim()
          ? pathway.name.trim()
          : key,
    };
    this.cache.set(pathwayId, info);
    this.logger.log(`pathway ${pathwayId} is ${key}`);
    return info;
  }
}
