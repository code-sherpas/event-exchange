#!/usr/bin/env bash
# Builds the package in the current directory twice, as ES modules and as CommonJS,
# because its consumers are both: Next.js and Vitest import it, and identity-web-service
# compiles to CommonJS with `moduleResolution: node`, which reads `main` and `types`
# rather than `exports`.
set -euo pipefail
rm -rf dist
cat > tsconfig.build.json <<'JSON'
{
  "extends": "./tsconfig.json",
  "compilerOptions": { "noEmit": false, "rootDir": "src" },
  "include": ["src"],
  "exclude": ["src/**/*.test.ts", "src/**/*.pg-test.ts", "src/__tests__/**"]
}
JSON
trap 'rm -f tsconfig.build.json' EXIT
npx tsc -p tsconfig.build.json --outDir dist/esm --module nodenext --moduleResolution nodenext
npx tsc -p tsconfig.build.json --outDir dist/cjs --module commonjs --moduleResolution node10 --verbatimModuleSyntax false
echo '{ "type": "module" }' > dist/esm/package.json
echo '{ "type": "commonjs" }' > dist/cjs/package.json
