# One container: Hono API + the built demo page. SQLite lives on a mounted volume (DB_PATH).
FROM node:24-slim
WORKDIR /app
# better-sqlite3 has no prebuilt binary for this Node/Linux pair, so it compiles: needs python3, make, g++.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# Dev dependencies are needed: tsx runs the server, vite builds the page.
RUN npm ci
COPY . .
RUN npm run build
ENV NODE_ENV=production
EXPOSE 8787
CMD ["npm", "start"]
