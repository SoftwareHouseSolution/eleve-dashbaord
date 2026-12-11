/** fetch() for the dashboard's admin API routes: sends the GWEB login token. */
export async function adminFetch(url, { method = 'GET', body } = {}) {
  const token = typeof window !== 'undefined' ? localStorage.getItem('eleve_token') : null;
  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Token ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && typeof window !== 'undefined') {
    localStorage.removeItem('eleve_token');
    localStorage.removeItem('eleve_user');
    window.location.href = '/login';
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
