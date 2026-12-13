import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

function walkDir(dir: string, baseDir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkDir(full, baseDir));
    } else {
      const rel = '/' + path.relative(baseDir, full).replace(/\\/g, '/');
      if (rel !== '/sw.js' && rel !== '/asset-manifest.json' && !rel.endsWith('.map')) {
        results.push(rel);
      }
    }
  }
  return results;
}

function optilinkAssetManifest(): Plugin {
  return {
    name: 'optilink-asset-manifest',
    configureServer(server) {
      server.middlewares.use('/asset-manifest.json', (_req, res) => {
        const publicDir = path.resolve(__dirname, 'public');
        const publicFiles = walkDir(publicDir, publicDir);
        const assets = Array.from(
          new Set(['/', '/index.html', '/src/main.tsx', ...publicFiles])
        );
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(
          JSON.stringify(
            {
              generatedAt: new Date().toISOString(),
              mode: 'development',
              assets,
            },
            null,
            2
          )
        );
      });
    },
    closeBundle(error?: Error) {
      if (error) return;
      const distDir = path.resolve(__dirname, 'dist');
      if (!fs.existsSync(distDir)) return;
      const distFiles = walkDir(distDir, distDir);
      const assets = Array.from(new Set(['/', ...distFiles]));
      fs.writeFileSync(
        path.join(distDir, 'asset-manifest.json'),
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            mode: 'production',
            assets,
          },
          null,
          2
        )
      );
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      optilinkAssetManifest(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build' as const,
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    worker: {
      format: 'es' as const,
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
