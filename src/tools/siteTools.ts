import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ToolDefinition, ToolRegistry, ToolResult, ToolContext } from './registry.ts';
import { ActionLedger } from '../core/actions.ts';
import { resolveDeployer } from '../integrations/deploy.ts';
import { ACCENT_NAMES, renderSiteFiles, type AccentName, type SiteSection } from '../integrations/siteTemplate.ts';
import { rejectPlaceholders } from '../agents/style.ts';
import { newId, nowIso, slugify } from '../core/util.ts';
import {
  asObjectArray,
  optionalString,
  requireArray,
  requireString,
  ToolInputError,
} from './validate.ts';

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_DEPLOYS_PER_DAY = 10;

function siteSlug(args: Record<string, unknown>, ctx: ToolContext): string {
  const requested = optionalString(args, 'slug', 64);
  if (requested) {
    const slug = slugify(requested);
    if (!SLUG_PATTERN.test(slug)) throw new ToolInputError('Invalid site slug.');
    return slug;
  }
  const company = ctx.store.get(ctx.companyId);
  return slugify(company?.name ?? 'company');
}

function siteDirectory(ctx: ToolContext, slug: string): string {
  if (!SLUG_PATTERN.test(slug)) throw new ToolInputError('Invalid site slug: ' + slug);
  const dir = path.resolve(ctx.config.paths.sitesDir, slug);
  const root = path.resolve(ctx.config.paths.sitesDir);
  if (!dir.startsWith(root + path.sep)) throw new ToolInputError('Refusing to write outside the sites directory.');
  return dir;
}

function readSiteFiles(dir: string): Array<{ path: string; data: Buffer }> {
  if (!fs.existsSync(dir)) throw new ToolInputError('Site not built yet: ' + dir);
  const files: Array<{ path: string; data: Buffer }> = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (!fs.statSync(full).isFile()) continue;
    files.push({ path: name, data: fs.readFileSync(full) });
  }
  return files;
}

export function registerSiteTools(registry: ToolRegistry): void {
  const build: ToolDefinition = {
    name: 'site.build',
    description:
      'Generate the product site as a self-contained static page (HTML + CSS, no scripts). ' +
      'Writes real copy you provide; it does not invent claims or testimonials.',
    roles: ['engineer'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        headline: { type: 'string', description: 'The main promise, one sentence, specific.' },
        subheadline: { type: 'string', description: 'One or two sentences expanding the promise.' },
        sections: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: {
            type: 'object',
            properties: { heading: { type: 'string' }, body: { type: 'string' } },
            required: ['heading', 'body'],
          },
        },
        cta: { type: 'string', description: 'Call to action label, e.g. "Get early access".' },
        ctaHref: { type: 'string', description: 'Optional link target for the CTA.' },
        theme: { type: 'string', enum: ['dark', 'light'] },
        accent: { type: 'string', enum: [...ACCENT_NAMES], description: 'Accent colour that suits the subject.' },
        slug: { type: 'string', description: 'Optional URL slug; defaults to the company name.' },
      },
      required: ['headline', 'subheadline', 'sections', 'cta'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const company = ctx.store.get(ctx.companyId);
      if (!company) throw new ToolInputError('No active company.');
      const headline = requireString(rawArgs, 'headline', { max: 160, min: 10 });
      const subheadline = requireString(rawArgs, 'subheadline', { max: 300, min: 10 });
      const cta = requireString(rawArgs, 'cta', { max: 60, min: 2 });
      const ctaHref = optionalString(rawArgs, 'ctaHref', 300);
      const theme = (optionalString(rawArgs, 'theme', 10) ?? 'dark') === 'light' ? 'light' : 'dark';
      const sectionsRaw = requireArray(rawArgs, 'sections', { min: 1, max: 5 });
      const sections: SiteSection[] = asObjectArray(sectionsRaw, 'sections').map((section) => ({
        heading: requireString(section, 'heading', { max: 90, min: 2 }),
        body: requireString(section, 'body', { max: 600, min: 10 }),
      }));

      rejectPlaceholders(headline, subheadline, cta, ...sections.flatMap((section) => [section.heading, section.body]));
      const accent = optionalString(rawArgs, 'accent', 20) as AccentName | undefined;

      const slug = siteSlug(rawArgs, ctx);
      const dir = siteDirectory(ctx, slug);
      const rendered = renderSiteFiles({
        companyName: company.name,
        headline,
        subheadline,
        sections,
        cta,
        ctaHref: ctaHref ?? undefined,
        theme,
        accent,
      });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), rendered.html, 'utf8');
      fs.writeFileSync(path.join(dir, 'styles.css'), rendered.css, 'utf8');

      const url = 'http://' + ctx.config.server.host + ':' + ctx.config.server.port + '/sites/' + slug + '/';
      ctx.store.recordMetric(ctx.companyId, 'site_built', 1, 'engineer');
      new ActionLedger(ctx.db).record({
        companyId: ctx.companyId,
        kind: 'site.build',
        dedupeKey: 'site.build:' + slug + ':' + createHash('sha256').update(rendered.html).digest('hex').slice(0, 16),
        status: 'done',
      });
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: 'engineer',
        taskId: ctx.taskId,
        type: 'site.built',
        message: 'Built the product site for ' + company.name + ' at /sites/' + slug + '/',
        data: { slug, url, headline, sections: sections.length },
      });
      return {
        ok: true,
        summary:
          'Site written to workspace/sites/' + slug + '/ (index.html, styles.css) and served at ' + url + '. ' +
          'Call site.verify to confirm it is reachable.',
        data: { slug, url, path: dir },
      };
    },
  };

  const verify: ToolDefinition = {
    name: 'site.verify',
    description:
      'Check that the built site exists, has the expected content, and is actually served over HTTP. ' +
      'Reports concrete failures instead of assuming success.',
    roles: ['engineer'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: { slug: { type: 'string' } },
      required: [],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const slug = siteSlug(rawArgs, ctx);
      const dir = siteDirectory(ctx, slug);
      const checks: Array<{ name: string; ok: boolean; detail: string }> = [];

      const indexPath = path.join(dir, 'index.html');
      const cssPath = path.join(dir, 'styles.css');
      checks.push({ name: 'index.html exists', ok: fs.existsSync(indexPath), detail: indexPath });
      checks.push({ name: 'styles.css exists', ok: fs.existsSync(cssPath), detail: cssPath });

      let html = '';
      if (fs.existsSync(indexPath)) {
        html = fs.readFileSync(indexPath, 'utf8');
        checks.push({ name: 'has <title>', ok: /<title>[^<]+<\/title>/i.test(html), detail: '' });
        checks.push({ name: 'no external subresources', ok: !/(src|href)="https?:\/\//i.test(html), detail: 'self-contained' });
        checks.push({ name: 'has a call to action', ok: /class="button"/.test(html), detail: '' });
        checks.push({ name: 'reasonable size', ok: html.length > 800, detail: html.length + ' bytes' });
      }

      let served = false;
      let servedDetail = 'server not reachable';
      const url = 'http://' + ctx.config.server.host + ':' + ctx.config.server.port + '/sites/' + slug + '/';
      try {
        const response = await ctx.http(url, { signal: AbortSignal.timeout(3000) });
        served = response.ok;
        servedDetail = 'HTTP ' + response.status;
      } catch (error) {
        servedDetail = 'server not reachable: ' + (error instanceof Error ? error.message : String(error));
      }
      checks.push({ name: 'served over HTTP', ok: served, detail: servedDetail });

      const failed = checks.filter((check) => !check.ok);
      if (html) ctx.store.recordMetric(ctx.companyId, 'site_live', served ? 1 : 0, 'engineer');
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: 'engineer',
        taskId: ctx.taskId,
        level: failed.length === 0 ? 'info' : 'warn',
        type: 'site.verified',
        message:
          failed.length === 0
            ? 'Site ' + slug + ' verified and served at ' + url
            : 'Site ' + slug + ' has ' + failed.length + ' failing check(s): ' + failed.map((f) => f.name).join(', '),
        data: { slug, url, served, checks },
      });
      return {
        ok: failed.length === 0,
        summary:
          (failed.length === 0 ? 'Site verified at ' + url : 'Verification failed: ' + failed.map((f) => f.name).join(', ')) +
          (served ? ' (served over HTTP)' : ' (files are valid but the local server is not running)'),
        data: { slug, url, served, checks },
      };
    },
  };

  const deploy: ToolDefinition = {
    name: 'site.deploy',
    description:
      'Deploy the built site. Default is the local host (free, no credentials). ' +
      'Netlify uses the free plan when NETLIFY_AUTH_TOKEN is configured. ' +
      'Paid plans, custom domains and add-ons are never bought here: they go through spend.request.',
    roles: ['engineer'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        provider: { type: 'string', enum: ['local', 'netlify'], description: 'Defaults to local.' },
      },
      required: [],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const slug = siteSlug(rawArgs, ctx);
      const providerId = (optionalString(rawArgs, 'provider', 20) ?? 'local').toLowerCase();
      const dir = siteDirectory(ctx, slug);
      const files = readSiteFiles(dir);
      const company = ctx.store.get(ctx.companyId);
      if (!company) throw new ToolInputError('No active company.');

      const ledger = new ActionLedger(ctx.db);
      const hash = createHash('sha256');
      for (const file of files) hash.update(file.path).update(file.data);
      const dedupeKey = 'site.deploy:' + slug + ':' + providerId + ':' + hash.digest('hex').slice(0, 20);
      const existing = ledger.find(dedupeKey);
      if (existing && existing.external_id) {
        return {
          ok: true,
          summary: 'This exact build was already deployed to ' + providerId + ': ' + existing.external_id,
          data: { slug, provider: providerId, url: existing.external_id, reused: true },
        };
      }
      if (ledger.countToday(ctx.companyId, 'site.deploy') >= MAX_DEPLOYS_PER_DAY) {
        return { ok: false, summary: 'Daily deploy cap reached (' + MAX_DEPLOYS_PER_DAY + '). Try again tomorrow.' };
      }

      const deployer = resolveDeployer(ctx.config, ctx.http, providerId);
      if (!deployer) {
        return {
          ok: false,
          summary:
            'Deploy provider "' + providerId + '" is not implemented. Supported: local, netlify. ' +
            'Cloudflare Pages and GitHub Pages are tracked in the README: their upload APIs are not yet verified, ' +
            'and GitHub Pages terms do not allow commercial use.',
        };
      }
      if (!deployer.ready()) {
        return {
          ok: false,
          summary:
            'Netlify needs ' + deployer.requires + ' in .env. Connect it in the dashboard first, or deploy to the local host (provider "local").',
        };
      }

      const result = await deployer.deploy({ slug, companyName: company.name, files });
      ctx.db
        .prepare(
          'INSERT INTO deployments (id, company_id, slug, provider, url, status, external_id, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          newId('dep'),
          ctx.companyId,
          slug,
          result.provider,
          result.url,
          'deployed',
          result.externalId,
          JSON.stringify({ detail: result.detail }),
          nowIso(),
        );
      ledger.record({
        companyId: ctx.companyId,
        kind: 'site.deploy',
        dedupeKey,
        status: 'deployed',
        externalId: result.url,
      });
      ctx.store.recordMetric(ctx.companyId, 'site_deployments', 1, 'engineer');
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: 'engineer',
        taskId: ctx.taskId,
        type: 'site.deployed',
        message: 'Deployed ' + slug + ' with ' + result.provider + ' at ' + result.url,
        data: { slug, provider: result.provider, url: result.url },
      });
      return {
        ok: true,
        summary: 'Deployed with ' + result.provider + ': ' + result.url + '. ' + result.detail,
        data: { slug, provider: result.provider, url: result.url },
      };
    },
  };

  const contentDraft: ToolDefinition = {
    name: 'content.draft',
    description:
      'Write launch copy (landing headline variant, launch post, short thread) to workspace/content/ for review and later publishing.',
    roles: ['marketer'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['launch-post', 'thread', 'landing-copy', 'note'] },
        title: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['title', 'body'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const title = requireString(rawArgs, 'title', { max: 160, min: 5 });
      const body = requireString(rawArgs, 'body', { max: 4000, min: 20 });
      const kind = optionalString(rawArgs, 'kind', 30) ?? 'launch-post';
      const company = ctx.store.get(ctx.companyId);
      const slug = slugify(company?.name ?? 'company');
      const stamp = nowIso().replace(/[:.]/g, '-');
      const file = path.join(ctx.config.paths.contentDir, stamp + '-' + slug + '.md');
      fs.mkdirSync(ctx.config.paths.contentDir, { recursive: true });
      fs.writeFileSync(
        file,
        '---\ntitle: ' + JSON.stringify(title) + '\nkind: ' + kind + '\ncreated: ' + nowIso() + '\n---\n\n' + body + '\n',
        'utf8',
      );
      ctx.store.addNote(ctx.companyId, 'content', kind + ': ' + title);
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: 'marketer',
        taskId: ctx.taskId,
        type: 'content.drafted',
        message: 'Drafted ' + kind + ': ' + title,
        data: { file, kind, title },
      });
      return {
        ok: true,
        summary: 'Drafted ' + kind + ' at ' + file + '. It is not published yet; publishing goes through social.post.',
        data: { file, kind, title },
      };
    },
  };

  for (const tool of [build, verify, deploy, contentDraft]) registry.register(tool);
}
