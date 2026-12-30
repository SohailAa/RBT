import * as SecureStore from 'expo-secure-store';
import type { FieldAppointment, FieldClient, FieldIdentity, FieldPage, FieldSession, NativeChallenge, SavedAction, Tokens } from '../../../packages/api-contract/field';

const key = 'eba.field.refresh.v1';
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const configuredOrigin = (process.env.EXPO_PUBLIC_EBA_API_URL || '').trim();

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

function origin() {
  try {
    const url = new URL(configuredOrigin);
    const local = __DEV__ && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '10.0.2.2'].includes(url.hostname);
    if ((!local && url.protocol !== 'https:') || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/') return null;
    return url.origin;
  } catch { return null; }
}

async function request<T>(path: string, body?: object, access?: string, requestId?: string): Promise<T> {
  const base = origin();
  if (!base) throw new ApiError(0, 'This build needs an approved EBA API address.');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(base + '/api/v1' + path, {
      method: body ? 'POST' : 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(access ? { Authorization: 'Bearer ' + access } : {}),
        ...(requestId ? { 'Idempotency-Key': requestId } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new ApiError(response.status, result?.error || 'The service couldn’t complete that request.', result?.code);
    return result as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(0, 'Connection interrupted. Check your connection and try again.');
  } finally { clearTimeout(timeout); }
}

let access = '';
let deadline = 0;
let generation = 0;
let refreshing: Promise<string> | null = null;
let storageQueue = Promise.resolve();

function storage(work: () => Promise<void>) {
  const result = storageQueue.then(work);
  storageQueue = result.catch(() => {});
  return result;
}
async function accept(tokens: Tokens, session: number) {
  const check = () => { if (generation !== session) throw new ApiError(401, 'Sign in to continue.'); };
  await storage(async () => {
    check();
    await SecureStore.setItemAsync(key, tokens.refresh_token, options);
  });
  check();
  access = tokens.access_token;
  deadline = Date.now() + tokens.expires_in * 1000 - 10000;
  return access;
}
async function refresh() {
  if (refreshing) return refreshing;
  const session = generation;
  refreshing = (async () => {
    await storageQueue;
    const credential = await SecureStore.getItemAsync(key, options);
    if (!credential || generation !== session) throw new ApiError(401, 'Sign in to continue.');
    return accept(await request<Tokens>('/native/refresh', { refresh_token: credential }), session);
  })();
  try { return await refreshing; } finally { refreshing = null; }
}
async function field<T>(route: string, body?: object, requestId?: string) {
  const token = access && Date.now() < deadline ? access : await refresh();
  try { return await request<T>(route, body, token, requestId); }
  catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    const next = token !== access && access ? access : await refresh();
    return request<T>(route, body, next, requestId);
  }
}
async function list<T>(route: string) {
  const results: T[] = [];
  let after: number | null = null;
  do {
    const page: FieldPage<T> = await field(route + (route.includes('?') ? '&' : '?') + 'limit=100' + (after ? '&after=' + after : ''));
    results.push(...page.items);
    after = page.next_after;
  } while (after !== null);
  return results;
}
export const api = {
  login: (email: string, password: string) => request<NativeChallenge>('/native/login', { email, password }),
  async verify(challenge: string, code: string) {
    const session = generation;
    await accept(await request<Tokens>('/native/mfa', { mfa_challenge: challenge, code }), session);
    return field<FieldIdentity>('/me');
  },
  me: () => field<FieldIdentity>('/me'),
  clients: () => list<FieldClient>('/clients'),
  appointments: (date: string) => list<FieldAppointment>('/appointments?start=' + date + '&end=' + date),
  active: () => field<{ items: { id: number; client_name: string; start: string }[] }>('/sessions/active'),
  session: (id: number) => field<FieldSession>('/sessions/' + id),
  start: (id: number, requestId: string) => field<{ session_id: number }>('/appointments/' + id + '/start', {}, requestId),
  save: (id: number, action: string, body: object, requestId: string) =>
    field<SavedAction>('/sessions/' + id + '/' + action, body, requestId),
  async signOut() {
    generation++;
    access = '';
    deadline = 0;
    let credential: string | null = null;
    await storage(async () => {
      credential = await SecureStore.getItemAsync(key, options);
      await SecureStore.deleteItemAsync(key, options);
    });
    if (credential) await request('/native/logout', { refresh_token: credential }).catch(() => {});
  }
};
