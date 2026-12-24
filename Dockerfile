FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY web/package.json web/package-lock.json ./web/
RUN npm --prefix web ci

COPY . .

# Pre-built web/dist is included in the repo; rebuild only if missing.
RUN test -f web/dist/index.html || npm run build:web

RUN mkdir -p /app/db

ENV NODE_ENV=production
ENV PORT=3000
ENV TWIGGY_DB_PATH=/app/db/twiggy.sqlite

EXPOSE 3000

CMD ["node", "src/server.js"]
