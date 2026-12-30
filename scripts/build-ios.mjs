import { build } from 'vite';

const api = new URL(process.env.IOS_API_URL || 'https://em-budget.vercel.app');
if (api.protocol !== 'https:' || api.username || api.password || api.pathname !== '/' || api.search || api.hash) {
  throw new Error('IOS_API_URL must be an HTTPS origin without credentials, path, query or fragment.');
}

// Use only public configuration. The app retrieves its Supabase settings from
// /api/config. Google Identity Services on the web requires a browser origin.
process.env.VITE_API_URL = api.origin;
process.env.VITE_GOOGLE_CLIENT_ID = '';
process.env.VITE_SUPABASE_URL = '';
process.env.VITE_SUPABASE_ANON_KEY = '';

await build({
  mode: 'ios',
  envFile: false,
  plugins: [
    {
      name: 'iphone-safe-area',
      // Let WebKit inset the entire app, including fixed dialogs and navigation.
      transformIndexHtml(html) {
        return html.replace('viewport-fit=cover', 'viewport-fit=auto');
      },
    },
  ],
  build: { outDir: 'build/ios-web', emptyOutDir: true },
});
