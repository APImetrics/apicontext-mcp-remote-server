# The hosted copy of the MCP server on Google Cloud Run. See README.md § Hosting on Google Cloud Run.
# Only the code and the workflow sources go in: never .dev.vars, node_modules or the local wrangler state
# (.gcloudignore and .dockerignore keep them out; secrets come from Google's Secret Manager at run time).
#
# Runs the Node build of the server: `npm run build:server` must bundle src/server.ts into dist/server.js, listening
# on $PORT. Both are added by the Node port; today the code only runs on Cloudflare Workers and this build fails at
# that step, which deploy.sh checks for before it starts.
FROM node:24-slim AS build
WORKDIR /app
ENV NODE_ENV=development

# Dependencies first, so a code-only change rebuilds quickly
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.node.json ./
COPY scripts ./scripts
COPY sources ./sources
COPY workflows ./workflows
COPY src ./src
RUN npm run build:workflows && npm run build:server
RUN npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Not root inside the container
USER node
EXPOSE 8080
CMD ["node", "dist/server.js"]
