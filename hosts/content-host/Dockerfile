# The content host. Build from the repository root:
#   docker build --file hosts/content-host/Dockerfile --tag subzerodev-content-host .

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY ts/packages/contracts/package.json ts/packages/contracts/
COPY ts/packages/server/package.json ts/packages/server/
COPY ts/packages/content/package.json ts/packages/content/
COPY ts/packages/client/package.json ts/packages/client/
COPY ts/packages/docusaurus-plugin/package.json ts/packages/docusaurus-plugin/
COPY hosts/content-host/package.json hosts/content-host/

FROM manifests AS build
RUN npm ci --ignore-scripts
COPY . .
RUN npx tsc -b hosts/content-host

# Only what the host runs on: no compiler, no client, no plugin.
FROM manifests AS modules
RUN npm ci --omit=dev --ignore-scripts \
  --workspace ts/packages/contracts --workspace ts/packages/server \
  --workspace ts/packages/content --workspace hosts/content-host

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
ENV NODE_ENV=production
WORKDIR /app
COPY --from=modules /app ./
COPY --from=build /app/ts/packages/contracts/dist ts/packages/contracts/dist
COPY --from=build /app/ts/packages/server/dist ts/packages/server/dist
COPY --from=build /app/ts/packages/content/dist ts/packages/content/dist
COPY --from=build /app/hosts/content-host/dist hosts/content-host/dist
# The user `node`, by number so that a runner can tell it is not root.
USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["node", "/app/hosts/content-host/dist/main.js"]
# Every address of the container; what reaches it from outside is what is published.
CMD ["--config", "/config/host.json", "--listen", "0.0.0.0:3000"]
