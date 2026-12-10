// Netlify Server entry: runs the existing Express API (server.ts) on Netlify.
// The built React frontend in dist/ is served by Netlify's CDN; every other
// request (/dashboard, /movie/:id, /stream/:id, /api/*, ...) reaches this server.
import { getStore } from '@netlify/blobs';
import { getContext, onStart } from '@netlify/server';
import { createApp, setPlatformOriginResolver } from '../../server.ts';
import { useAdminStorePersistence } from '../../server/admin-store.ts';

const ADMIN_STORE_KEY = 'admin-store';

onStart(async () => {
  // The server filesystem is read-only, so admin panel edits live in Netlify Blobs.
  const blobs = getStore({ name: 'ug-shacks-admin', consistency: 'strong' });
  await useAdminStorePersistence({
    load: async () => {
      try {
        return await blobs.get(ADMIN_STORE_KEY, { type: 'json' });
      } catch (err) {
        console.error('Could not load admin store from Netlify Blobs:', err);
        return null;
      }
    },
    save: (data) => {
      const write = blobs.setJSON(ADMIN_STORE_KEY, data).catch((err) => {
        console.error('Could not save admin store to Netlify Blobs:', err);
      });
      try {
        getContext().waitUntil(write);
      } catch {
        // Outside a request: the write promise still runs on its own.
      }
    },
  });

  // Use the visitor-facing URL (e.g. https://ugshacks.netlify.app) for stream/download links.
  setPlatformOriginResolver(() => getContext().url.origin);

  await createApp('netlify');
});
