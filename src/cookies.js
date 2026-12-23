// Tiny JSON cookie jar. Not HttpOnly (JS must read it); this site only.
export function jar(name, maxAgeSeconds) {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  return {
    get() {
      const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
      try { return m ? JSON.parse(decodeURIComponent(m[1])) : null; } catch { return null; }
    },
    set(value) {
      const v = encodeURIComponent(JSON.stringify(value));
      if (v.length > 3800) return false; // browsers drop cookies over ~4 KB
      document.cookie = `${name}=${v}; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${secure}`;
      return true;
    },
    clear() { document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax`; },
  };
}
