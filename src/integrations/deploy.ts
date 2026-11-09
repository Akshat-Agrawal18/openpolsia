import { createZip, type ZipEntry } from './zip.ts';
import type { AppConfig } from '../core/config.ts';

export interface DeployFile {
  path: string;
  data: Buffer;
}

export interface DeployRequest {
  slug: string;
  companyName: string;
  files: DeployFile[];
}

export interface DeployResult {
  provider: string;
  url: string;
  externalId: string | null;
  detail: string;
}

export interface Deployer {
  id: 'local' | 'netlify';
  label: string;
  requires: string;
  ready(): boolean;
  deploy(request: DeployRequest): Promise<DeployResult>;
}

export class DeployError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'DeployError';
    this.status = status;
  }
}

/**
 * Local hosting: the same HTTP server that serves the dashboard also serves
 * each company site at /sites/<slug>/. No credentials, no cost, and it is a
 * real deployment to a real server.
 */
export function createLocalDeployer(config: AppConfig): Deployer {
  return {
    id: 'local',
    label: 'Local host (this app)',
    requires: 'nothing',
    ready: () => true,
    async deploy(request: DeployRequest): Promise<DeployResult> {
      return {
        provider: 'local',
        url: 'http://' + config.server.host + ':' + config.server.port + '/sites/' + request.slug + '/',
        externalId: null,
        detail: 'Served from workspace/sites/' + request.slug + ' by the OpenPolsia server.',
      };
    },
  };
}

interface NetlifyOptions {
  token: string;
  http: typeof fetch;
  baseUrl?: string;
}

/**
 * Netlify Deploy API on the free plan: create (or reuse) a site, then upload a
 * zip. Free tier; a custom domain or overage is a separate, money-gated action.
 */
export function createNetlifyDeployer(options: NetlifyOptions): Deployer {
  const baseUrl = (options.baseUrl ?? 'https://api.netlify.com/api/v1').replace(/\/+$/, '');

  async function call(path: string, init: RequestInit): Promise<any> {
    const response = await options.http(baseUrl + path, {
      ...init,
      headers: {
        authorization: 'Bearer ' + options.token,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new DeployError(
        'Netlify ' + response.status + ': ' + text.slice(0, 400),
        response.status,
      );
    }
    return text ? JSON.parse(text) : {};
  }

  return {
    id: 'netlify',
    label: 'Netlify (free plan)',
    requires: 'NETLIFY_AUTH_TOKEN',
    ready: () => options.token !== '',
    async deploy(request: DeployRequest): Promise<DeployResult> {
      if (!options.token) throw new DeployError('NETLIFY_AUTH_TOKEN is not configured.', 0);
      const siteName = 'openpolsia-' + request.slug;

      let site: any;
      try {
        site = await call('/sites', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: siteName }),
        });
      } catch (error) {
        // A site with that name already exists: find it and reuse it.
        if (error instanceof DeployError && error.status === 422) {
          const sites = await call('/sites?name=' + encodeURIComponent(siteName), { method: 'GET' });
          site = Array.isArray(sites) ? sites.find((entry: any) => entry.name === siteName) : null;
          if (!site) throw error;
        } else {
          throw error;
        }
      }

      const zip: Buffer = createZip(
        request.files.map<ZipEntry>((file) => ({ path: file.path, data: file.data })),
      );
      const deploy = await call('/sites/' + site.id + '/deploys', {
        method: 'POST',
        headers: { 'content-type': 'application/zip' },
        body: zip,
      });
      const url = String(deploy.deploy_ssl_url || deploy.ssl_url || site.ssl_url || '');
      return {
        provider: 'netlify',
        url,
        externalId: String(deploy.id ?? ''),
        detail: 'Netlify deploy ' + (deploy.state ?? 'uploaded') + ' for site ' + site.name + '.',
      };
    },
  };
}

export function resolveDeployer(config: AppConfig, http: typeof fetch, id: string): Deployer | null {
  if (id === 'local') return createLocalDeployer(config);
  if (id === 'netlify') {
    return createNetlifyDeployer({ token: config.integrations.netlifyToken, http });
  }
  return null;
}
