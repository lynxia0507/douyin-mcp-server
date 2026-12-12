import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request } from 'express';

const SCOPES = ['douyin:read', 'douyin:write'];
const CODE_TTL_MS = 5 * 60 * 1000;

type RegisteredClient = { clientId: string; redirectUris: string[]; clientName?: string };
type AuthorizationCode = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  expiresAt: number;
};

const clients = new Map<string, RegisteredClient>();
const authorizationCodes = new Map<string, AuthorizationCode>();

function baseUrl() {
  const configured = process.env.MCP_PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/mcp\/?$/, '').replace(/\/$/, '');
  return `http://${process.env.MCP_HOST || '127.0.0.1'}:${process.env.MCP_PORT || '18070'}`;
}

function text(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function htmlEscape(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

function validRedirectUri(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  } catch {
    return false;
  }
}

function validatedAuthorizationRequest(req: Request) {
  const clientId = text(req.query.client_id ?? req.body?.client_id);
  const redirectUri = text(req.query.redirect_uri ?? req.body?.redirect_uri);
  const responseType = text(req.query.response_type ?? req.body?.response_type);
  const codeChallenge = text(req.query.code_challenge ?? req.body?.code_challenge);
  const codeChallengeMethod = text(req.query.code_challenge_method ?? req.body?.code_challenge_method);
  const state = text(req.query.state ?? req.body?.state);
  const scope = text(req.query.scope ?? req.body?.scope) || SCOPES.join(' ');
  const client = clients.get(clientId);
  if (!client || !client.redirectUris.includes(redirectUri)) throw new Error('Unknown client or redirect URI');
  if (responseType !== 'code') throw new Error('Only response_type=code is supported');
  if (!codeChallenge || codeChallengeMethod !== 'S256') throw new Error('PKCE with S256 is required');
  if (!scope.split(/\s+/).every((item) => SCOPES.includes(item))) throw new Error('Unsupported scope');
  return { clientId, redirectUri, codeChallenge, state, scope, client };
}

function authorizationPage(req: Request, error = '') {
  const values = validatedAuthorizationRequest(req);
  const hidden = [
    ['client_id', values.clientId], ['redirect_uri', values.redirectUri], ['response_type', 'code'],
    ['code_challenge', values.codeChallenge], ['code_challenge_method', 'S256'], ['state', values.state], ['scope', values.scope]
  ].map(([name, value]) => `<input type="hidden" name="${name}" value="${htmlEscape(value)}">`).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接 Douyin MCP</title><style>
body{font-family:system-ui,-apple-system,sans-serif;background:#f5f5f7;margin:0;display:grid;min-height:100vh;place-items:center;color:#1d1d1f}main{width:min(430px,calc(100% - 40px));background:#fff;border-radius:24px;padding:30px;box-shadow:0 12px 45px #0001}h1{font-size:24px;margin:0 0 10px}p{line-height:1.6;color:#555}label{display:block;margin:22px 0 8px;font-weight:600}input{box-sizing:border-box;width:100%;padding:13px;border:1px solid #ccc;border-radius:12px;font-size:16px}.actions{display:grid;gap:10px;margin-top:22px}button{border:0;border-radius:12px;padding:13px;text-align:center;font-size:16px;background:#111;color:#fff;cursor:pointer}.error{color:#b42318;background:#fef3f2;padding:10px;border-radius:10px}</style></head><body><main><h1>授权连接 Douyin MCP</h1><p>应用：${htmlEscape(values.client.clientName || 'MCP Client')}<br>权限：读取与操作已登录的抖音网页。</p>${error ? `<p class="error">${htmlEscape(error)}</p>` : ''}<form method="post" action="/authorize">${hidden}<label for="password">连接密码</label><input id="password" name="password" type="password" required autocomplete="current-password"><div class="actions"><button type="submit" name="decision" value="allow">授权并返回</button><button type="submit" name="decision" value="deny" style="background:#eee;color:#333">取消并返回</button></div></form></main></body></html>`;
}

export function oauthChallengeHeader() {
  return `Bearer resource_metadata="${baseUrl()}/.well-known/oauth-protected-resource/mcp", scope="${SCOPES.join(' ')}"`;
}

export function registerOAuthRoutes(app: Express) {
  const form = express.urlencoded({ extended: false });
  const protectedResourceMetadata = (_req: Request, res: express.Response) => res.json({
    resource: `${baseUrl()}/mcp`, authorization_servers: [baseUrl()], bearer_methods_supported: ['header'], scopes_supported: SCOPES
  });
  app.get('/.well-known/oauth-protected-resource', protectedResourceMetadata);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata);
  const authorizationServerMetadata = (_req: Request, res: express.Response) => res.json({
    issuer: baseUrl(), authorization_endpoint: `${baseUrl()}/authorize`, token_endpoint: `${baseUrl()}/token`,
    registration_endpoint: `${baseUrl()}/register`, response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: SCOPES
  });
  app.get('/.well-known/oauth-authorization-server', authorizationServerMetadata);
  app.get('/.well-known/oauth-authorization-server/mcp', authorizationServerMetadata);
  app.post('/register', express.json(), (req, res) => {
    const redirectUris = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris.filter((item: unknown): item is string => typeof item === 'string' && validRedirectUri(item)) : [];
    if (!redirectUris.length) { res.status(400).json({ error: 'invalid_redirect_uri' }); return; }
    const clientId = randomBytes(24).toString('base64url');
    const client = { clientId, redirectUris, clientName: text(req.body?.client_name) || undefined };
    clients.set(clientId, client);
    res.status(201).json({ client_id: clientId, client_name: client.clientName, redirect_uris: redirectUris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] });
  });
  app.get('/authorize', (req, res) => {
    try { res.type('html').send(authorizationPage(req)); }
    catch (error) { res.status(400).send(error instanceof Error ? error.message : 'Invalid authorization request'); }
  });
  app.post('/authorize', form, (req, res) => {
    try {
      const values = validatedAuthorizationRequest(req);
      const callback = new URL(values.redirectUri);
      if (values.state) callback.searchParams.set('state', values.state);
      if (req.body?.decision === 'deny') { callback.searchParams.set('error', 'access_denied'); res.redirect(callback.toString()); return; }
      const expectedPassword = process.env.MCP_OAUTH_PASSWORD || '';
      if (!expectedPassword) { res.status(503).send('MCP_OAUTH_PASSWORD is not configured'); return; }
      if (!safeEqual(text(req.body?.password), expectedPassword)) { res.status(401).type('html').send(authorizationPage(req, '连接密码不正确')); return; }
      const code = randomBytes(32).toString('base64url');
      authorizationCodes.set(code, { clientId: values.clientId, redirectUri: values.redirectUri, codeChallenge: values.codeChallenge, scope: values.scope, expiresAt: Date.now() + CODE_TTL_MS });
      callback.searchParams.set('code', code);
      res.redirect(callback.toString());
    } catch (error) { res.status(400).send(error instanceof Error ? error.message : 'Invalid authorization request'); }
  });
  app.post('/token', form, (req, res) => {
    const code = text(req.body?.code);
    const grant = authorizationCodes.get(code);
    authorizationCodes.delete(code);
    if (!grant || grant.expiresAt < Date.now()) { res.status(400).json({ error: 'invalid_grant' }); return; }
    const challenge = createHash('sha256').update(text(req.body?.code_verifier)).digest('base64url');
    if (req.body?.grant_type !== 'authorization_code' || text(req.body?.client_id) !== grant.clientId || text(req.body?.redirect_uri) !== grant.redirectUri || !safeEqual(challenge, grant.codeChallenge)) {
      res.status(400).json({ error: 'invalid_grant' }); return;
    }
    const accessToken = process.env.MCP_BEARER_TOKEN;
    if (!accessToken) { res.status(503).json({ error: 'server_error', error_description: 'MCP_BEARER_TOKEN is not configured' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ access_token: accessToken, token_type: 'Bearer', scope: grant.scope });
  });
}
