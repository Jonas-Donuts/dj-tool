// Optional Spotify connection used ONLY to look up album cover art for tracks that have none.
// Uses the PKCE sign-in flow, so only the public Client ID is needed (never a client secret) and nothing is stored server-side.
// No audio is requested or played from Spotify.

const LS_ID = "dj.spotify.clientId";
const LS_TOKEN = "dj.spotify.token";
const LS_VERIFIER = "dj.spotify.verifier";

interface Token { access: string; refresh?: string; expires: number }

export const redirectUri = () => `${location.origin}/`;
export const getClientId = () => localStorage.getItem(LS_ID) ?? "";
export const setClientId = (id: string) => localStorage.setItem(LS_ID, id.trim());

function readToken(): Token | null {
  try { return JSON.parse(localStorage.getItem(LS_TOKEN) ?? "null"); } catch { return null; }
}
export const isConnected = () => readToken() !== null;
export function disconnect() { localStorage.removeItem(LS_TOKEN); localStorage.removeItem(LS_VERIFIER); }

const b64url = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Send the user to Spotify to approve (read-only, no scopes). Comes back to this page with ?code=... */
export async function connect() {
  const id = getClientId();
  if (!id) throw new Error("Enter your Spotify Client ID first");
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)).buffer);
  localStorage.setItem(LS_VERIFIER, verifier);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const q = new URLSearchParams({ client_id: id, response_type: "code", redirect_uri: redirectUri(), code_challenge_method: "S256", code_challenge: challenge });
  location.href = `https://accounts.spotify.com/authorize?${q}`;
}

async function tokenRequest(body: Record<string, string>): Promise<Token> {
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: getClientId(), ...body }),
  });
  if (!r.ok) throw new Error(`Spotify sign-in failed (${r.status})`);
  const j = await r.json();
  const prev = readToken();
  const t: Token = { access: j.access_token, refresh: j.refresh_token ?? prev?.refresh, expires: Date.now() + (j.expires_in - 60) * 1000 };
  localStorage.setItem(LS_TOKEN, JSON.stringify(t));
  return t;
}

/** Call once at start-up: finishes the sign-in if we just came back from Spotify. Returns a message to show, or null. */
export async function handleRedirect(): Promise<string | null> {
  const p = new URLSearchParams(location.search);
  const code = p.get("code"), err = p.get("error");
  if (!code && !err) return null;
  history.replaceState(null, "", location.pathname + (p.has("stems") ? `?stems=${p.get("stems")}` : ""));
  if (err) return `Spotify: ${err}`;
  const verifier = localStorage.getItem(LS_VERIFIER);
  if (!verifier) return "Spotify sign-in could not be completed (missing verifier)";
  try {
    await tokenRequest({ grant_type: "authorization_code", code: code!, redirect_uri: redirectUri(), code_verifier: verifier });
    localStorage.removeItem(LS_VERIFIER);
    return "Spotify connected";
  } catch (e) { return (e as Error).message; }
}

async function accessToken(): Promise<string | null> {
  let t = readToken();
  if (!t) return null;
  if (Date.now() >= t.expires) {
    if (!t.refresh) { disconnect(); return null; }
    try { t = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh }); } catch { return null; }
  }
  return t.access;
}

/** Remove things that confuse search: file extensions, track numbers, "(Official Video)" and similar. */
export function cleanTitle(s: string): string {
  return s.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/^\s*\d{1,3}\s*[-._)]\s*/, "").replace(/[\[(][^\])]*(official|video|audio|lyrics|remaster|hd)[^\])]*[\])]/gi, "").replace(/[_]+/g, " ").trim();
}

/** Look up the album cover for a track. Returns an object URL for the image, or null if not found / not connected. */
export async function findCover(title: string, artist?: string): Promise<string | null> {
  const token = await accessToken();
  if (!token) return null;
  const t = cleanTitle(title);
  const q = artist ? `track:${t} artist:${artist}` : t;
  try {
    const r = await fetch(`https://api.spotify.com/v1/search?${new URLSearchParams({ q, type: "track", limit: "1" })}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return null;
    const j = await r.json();
    const url: string | undefined = j.tracks?.items?.[0]?.album?.images?.[0]?.url;
    if (!url) return null;
    const img = await fetch(url);
    if (!img.ok) return null;
    return URL.createObjectURL(await img.blob());
  } catch { return null; }
}
