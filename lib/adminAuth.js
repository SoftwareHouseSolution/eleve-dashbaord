import { NextResponse } from 'next/server';
import { getPublicApiBaseUrl } from './publicEnv';

/**
 * Protects the admin API routes (discounts, settings). The dashboard signs
 * in against GWEB and keeps GWEB's token in the browser; the page sends it
 * as "Authorization: Token <token>". We accept it only if GWEB accepts it
 * on an endpoint that needs login (/Sup/api/fn6/). Valid tokens are
 * remembered for 10 minutes so GWEB isn't asked on every click.
 */

const OK_MS = 10 * 60 * 1000;
const okTokens = (globalThis.__eleveAdminTokens ||= new Map());

export async function requireAdmin(request) {
  const header = request.headers.get('authorization') || '';
  const match = header.match(/^Token\s+(\S+)$/i);
  if (!match) {
    return NextResponse.json({ error: 'Sign in to the dashboard first.' }, { status: 401 });
  }
  const token = match[1];
  const seen = okTokens.get(token);
  if (seen && Date.now() - seen < OK_MS) return null;

  try {
    const res = await fetch(`${getPublicApiBaseUrl()}/Sup/api/fn6/?page_size=1`, {
      headers: { Authorization: `Token ${token}` },
      cache: 'no-store',
    });
    if (res.status === 401 || res.status === 403) {
      okTokens.delete(token);
      return NextResponse.json({ error: 'Your session has expired. Sign in again.' }, { status: 401 });
    }
    if (!res.ok) throw new Error(`GWEB ${res.status}`);
  } catch (err) {
    return NextResponse.json({ error: `Could not check your login with GWEB (${err.message}).` }, { status: 503 });
  }
  okTokens.set(token, Date.now());
  return null;
}
